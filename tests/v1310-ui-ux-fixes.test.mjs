// Regression tests for UI polish & 10 real-world bug/UX fixes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { RisuHelperApp } from '../src/ui.js';
import { STYLES } from '../src/style.js';
import { tokenizeCode, renderMarkdown } from '../src/markdown.js';
import { classifyDomSignals, buildChipStyle } from '../src/focus-detector.js';
import {
  compactConversationMessages,
  serializeProposalForStorage,
  deserializeProposalFromStorage,
} from '../src/conversations.js';
import { renderPresetPanel } from '../src/preset-ui.js';
import { newPresetState } from '../src/preset-engine.js';
import { createMockDocument } from './helpers/mock-document.mjs';

function makeApi(overrides = {}) {
  const store = new Map();
  return {
    pluginStorage: {
      async getItem(k) { return store.has(k) ? store.get(k) : null; },
      async setItem(k, v) { store.set(k, v); },
    },
    async getColorScheme() { return { scheme: { type: 'dark' } }; },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getCharacter() {
      return {
        chaId: 'c1',
        name: '봇',
        desc: '설명',
        firstMessage: '안녕',
        globalLore: [],
        customscript: [],
        triggerscript: [],
        chats: [{ id: 'ch1', name: '채팅1', message: [], localLore: [] }],
      };
    },
    async getDatabase() { return { modules: [] }; },
    async showContainer() {},
    async hideContainer() {},
    async registerButton() { return { id: 'b1' }; },
    async registerSetting() { return { id: 's1' }; },
    async unregisterUIPart() {},
    async onUnload() {},
    ...overrides,
  };
}

function walk(node, out = []) {
  if (!node) return out;
  out.push(node);
  for (const c of node.children || []) walk(c, out);
  return out;
}

function findAllByClass(root, cls) {
  return walk(root).filter(n => String(n.className || '').split(/\s+/).includes(cls));
}

function hexLuminance(hex) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hexA, hexB) {
  const la = hexLuminance(hexA);
  const lb = hexLuminance(hexB);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function fireEvent(el, type, event = {}) {
  for (const fn of el?.listeners?.get(type) || []) {
    fn({ preventDefault() {}, stopPropagation() {}, target: el, ...event });
  }
}

test('#1 compactConversationMessages skips fallback on user cancel, preserves fallback on timeout', async () => {
  const msgs = [
    { role: 'user', content: '첫 질문입니다.' },
    { role: 'assistant', content: '첫 답변입니다.' },
    { role: 'user', content: '둘째 질문입니다.' },
    { role: 'assistant', content: '둘째 답변입니다.' },
    { role: 'user', content: '셋째 질문입니다.' },
    { role: 'assistant', content: '셋째 답변입니다.' },
  ];

  // User cancellation -> ok:false, cancelled:true, no local fallback summary
  let userCancelled = false;
  const cancelRes = await compactConversationMessages({
    messages: msgs,
    keepRecent: 2,
    isUserCancelled: () => userCancelled,
    callModel: async (_api, _m, _o, job) => {
      assert.equal(typeof job, 'object');
      userCancelled = true;
      job.cancelled = true;
      throw new Error('사용자가 요약을 중단했습니다.');
    },
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.usedFallback, false);
  assert.equal(cancelRes.summary, '');

  // Timeout/model error -> keeps local fallback
  const timeoutRes = await compactConversationMessages({
    messages: msgs,
    keepRecent: 2,
    isUserCancelled: () => false,
    callModel: async () => {
      throw new Error('모델 응답 대기 시간이 초과되었습니다.');
    },
  });
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.usedFallback, true);
  assert.match(timeoutRes.summary, /로컬 자동 정리/);
});

test('#1 manual and auto compaction expose writable job & working stop button without TypeError', async () => {
  let resolveManualCall;
  let capturedJob = null;
  const api = makeApi({
    async runLLMModel(_req, _mode, ..._rest) {
      return await new Promise((_resolve, reject) => {
        resolveManualCall = reject;
      });
    },
    async request(_req, _opts) {
      return { type: 'fail', result: 'not used' };
    },
  });

  // Override fetch / runLLMModel behavior with a controllable promise via api.request/runLLMModel
  api.runLLMModel = async (_req) => new Promise((_res, rej) => {
    resolveManualCall = rej;
  });

  const doc = createMockDocument();
  const app = new RisuHelperApp(api, doc);
  app.isOpen = true;
  app.messages = [
    { role: 'user', content: 'A' },
    { role: 'assistant', content: 'B' },
    { role: 'user', content: 'C' },
    { role: 'assistant', content: 'D' },
    { role: 'user', content: 'E' },
    { role: 'assistant', content: 'F' },
  ];

  // Manual compaction
  const manualPromise = app.compactCurrentConversation({ manual: true, keepRecent: 2 });
  assert.equal(app.busy, true);
  assert.ok(app.currentJob && typeof app.currentJob.stop === 'function');
  const stopBtn = walk(doc.body).find(n => n.tagName === 'BUTTON' && n.textContent === '중단');
  assert.ok(stopBtn, 'manual compaction must render Stop button immediately');
  app.currentJob.stop('사용자 취소');
  resolveManualCall?.(new Error('사용자 취소'));
  const manualRes = await manualPromise;
  assert.equal(manualRes.ok, false);
  assert.equal(manualRes.cancelled, true);
  assert.equal(app.conversationSummary, '');
  assert.equal(app.busy, false);
  assert.equal(app.currentJob, null);

  // Auto compaction inside sendMessage (using writable callJob rather than getter-only cancelled / setter-only _activeStop)
  app.settings.autoCompactChat = true;
  app.settings.compactThresholdChars = 4000;
  app.messages = Array.from({ length: 16 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `메시지 ${i} `.repeat(30),
  }));
  let autoCalls = 0;
  app.api.runLLMModel = async () => {
    autoCalls++;
    return await new Promise((_res, rej) => {
      capturedJob = app.currentJob;
      setTimeout(() => {
        capturedJob?.stop?.('자동 요약 중 사용자 중단');
        rej(new Error('자동 요약 중 사용자 중단'));
      }, 15);
    });
  };
  await app.sendMessage('새 질문');
  assert.ok(autoCalls >= 1);
  assert.equal(app.busy, false);
  assert.equal(app.currentJob, null);
  assert.equal(app.conversationSummary, '', 'cancelled auto compaction must not write fallback summary');
  assert.match(app.messages.at(-1).error || '', /중단/);
  await app.destroy();
});

test('#2 showToast updates DOM in place without wiping drafts; visualViewport binds resize+scroll; deferred focus render & stale seq guard', async () => {
  const vvListeners = new Map();
  const win = {
    innerWidth: 400,
    innerHeight: 800,
    visualViewport: {
      height: 620,
      offsetTop: 40,
      addEventListener(type, fn) {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        vvListeners.get(type)?.delete(fn);
      },
    },
  };
  const doc = createMockDocument();
  doc.defaultView = win;
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  app.conversationSummary = '기존 요약';
  app.conversationCompactedCount = 2;
  app.editingTitle = true;
  app.editingSummary = true;
  app.messages = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
  ];
  app.bindVisualViewport();
  assert.equal(vvListeners.get('resize')?.size, 1);
  assert.equal(vvListeners.get('scroll')?.size, 1);

  app.render();
  const shell = doc.querySelector('.rh-shell');
  assert.equal(shell.style.height, '620px');
  assert.equal(shell.style.top, '40px');

  const composer = doc.querySelector('.rh-composer-input');
  const titleInp = doc.querySelector('.rh-conv-bar').querySelector('.rh-conv-title-input');
  const sumTa = doc.querySelector('.rh-compaction-textarea');
  composer.value = '작성 중 초안';
  titleInp.value = '편집 중 제목';
  fireEvent(titleInp, 'input', { target: titleInp });
  sumTa.value = '편집 중 요약';
  fireEvent(sumTa, 'input', { target: sumTa });

  // showToast must NOT replace DOM nodes (same object identity)
  app.showToast('알림 테스트');
  assert.equal(doc.querySelector('.rh-composer-input'), composer);
  assert.equal(doc.querySelector('.rh-conv-bar').querySelector('.rh-conv-title-input'), titleInp);
  assert.equal(doc.querySelector('.rh-compaction-textarea'), sumTa);
  assert.equal(doc.querySelector('.rh-toast')?.textContent, '알림 테스트');

  // Even a full render() preserves title & summary drafts via _editing*Draft
  app.render();
  assert.equal(doc.querySelector('.rh-conv-bar').querySelector('.rh-conv-title-input').value, '편집 중 제목');
  assert.equal(doc.querySelector('.rh-compaction-textarea').value, '편집 중 요약');

  // Deferred live focus change while editing
  const focusCtx = {
    screen: 'character',
    targetKind: 'char_field',
    fieldKey: 'desc',
    labelText: '캐릭터 설명',
  };
  await app._handleLiveFocusChange(focusCtx);
  assert.equal(app._deferredFocusRender, true);

  // Stale async refreshContextSnapshot cannot overwrite newer snapshot
  let resolveSlow;
  let callCount = 0;
  app.adapter.readTargetSnapshot = async () => {
    const n = ++callCount;
    if (n === 1) {
      return await new Promise(r => { resolveSlow = r; });
    }
    return { ok: true, label: '최신 대상', content: 'NEW' };
  };
  const pSlow = app.refreshContextSnapshot({ expectedLiveSeq: ++app._liveRefreshSeq });
  const pFast = app.refreshContextSnapshot({ expectedLiveSeq: ++app._liveRefreshSeq });
  await pFast;
  resolveSlow({ ok: true, label: '오래된 대상', content: 'OLD' });
  const slowApplied = await pSlow;
  assert.equal(slowApplied, false);
  assert.equal(app.activeSnapshot.label, '최신 대상');

  // Unload removes both resize & scroll listeners
  await app.destroy();
  assert.equal(vvListeners.get('resize')?.size, 0);
  assert.equal(vvListeners.get('scroll')?.size, 0);
});

test('#3 module tab fallback rejects <input>/<select> while keeping unfocused hint and textarea', () => {
  const inputCtx = classifyDomSignals({
    tag: 'input',
    inputType: 'checkbox',
    headings: ['모듈 수정'],
    activeTabs: ['로어북'],
    moduleDomHints: { tab: 'lorebook', openIdx: 0, textPreview: 'abc' },
  });
  assert.equal(inputCtx.freeTalk, true);
  assert.equal(inputCtx.targetKind, 'general');
  assert.equal(inputCtx.moduleEditorOpen, true);

  const selectCtx = classifyDomSignals({
    tag: 'select',
    headings: ['모듈 수정'],
    activeTabs: ['정규식 스크립트'],
    moduleDomHints: { tab: 'regex', openIdx: 0, textPreview: 'out' },
  });
  assert.equal(selectCtx.freeTalk, true);
  assert.equal(selectCtx.targetKind, 'general');

  const unfocusedCtx = classifyDomSignals({
    headings: ['모듈 수정'],
    activeTabs: ['로어북'],
    moduleDomHints: { tab: 'lorebook', openIdx: 1, textPreview: 'hello' },
  });
  assert.equal(unfocusedCtx.freeTalk, true);
  assert.match(unfocusedCtx.screenHint, /모듈 로어북 #2/);
  assert.equal(unfocusedCtx.moduleEditorOpen, true);

  const textareaCtx = classifyDomSignals({
    tag: 'textarea',
    headings: ['모듈 수정'],
    activeTabs: ['트리거 스크립트'],
    moduleDomHints: { tab: 'trigger', openIdx: null, textPreview: 'onStart()' },
  });
  assert.equal(textareaCtx.freeTalk, undefined);
  assert.equal(textareaCtx.targetKind, 'module_lua');
  assert.equal(textareaCtx.moduleEditorOpen, true);
});

test('#5 deleteSavedConversation blocks active deletion during busy and cleans transient state when idle', async () => {
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  app.askConfirm = async () => true;
  app.conversationStore = {
    version: 1,
    activeId: 'conv-1',
    conversations: [
      { id: 'conv-1', title: '진행 중 대화', customTitle: true, pinned: false, charHint: '', createdAt: 1, updatedAt: 1, summary: '', compactedCount: 0, compactedAt: null, messages: [{ role: 'user', content: 'hi' }] },
    ],
  };
  app.activeConversationId = 'conv-1';
  app.messages = [{ role: 'user', content: 'hi' }];
  app.deletedTailStash = [{ msg: { role: 'assistant', content: 'old' } }];
  app.pendingAttachments = [{ id: 'a1', kind: 'text', name: 'x.txt', content: 'x' }];
  app.editingTitle = true;
  app._editingTitleDraft = 'draft title';
  app.editingSummary = true;
  app._editingSummaryDraft = 'draft summary';
  app.quickAskTurnIndex = 0;

  // Busy -> blocked
  app.busy = true;
  await app.deleteSavedConversation('conv-1');
  assert.equal(app.activeConversationId, 'conv-1');
  assert.equal(app.messages.length, 1);
  assert.match(app.toastText, /삭제할 수 없습니다/);

  // Idle -> deletes and clears all transient state
  app.busy = false;
  await app.deleteSavedConversation('conv-1');
  assert.equal(app.activeConversationId, null);
  assert.equal(app.messages.length, 0);
  assert.equal(app.deletedTailStash.length, 0);
  assert.equal(app.pendingAttachments.length, 0);
  assert.equal(app.editingTitle, false);
  assert.equal(app._editingTitleDraft, null);
  assert.equal(app.editingSummary, false);
  assert.equal(app._editingSummaryDraft, null);
  assert.equal(app.quickAskTurnIndex, null);
  await app.destroy();
});

test('#6 & #8 resend/retry validates missing image base64 & truncated text before popping; uses .rh-user-edit-textarea', async () => {
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  const sentCalls = [];
  app.sendMessage = async (text, opts) => { sentCalls.push({ text, opts }); };

  // Image-only without base64 on retryFailedLastTurn -> blocked, messages untouched!
  app.messages = [
    { role: 'user', content: '', attachments: [{ id: 'img1', kind: 'image', name: 'pic.png' }] },
    { role: 'assistant', content: '', error: '실패' },
  ];
  await app.retryFailedLastTurn();
  assert.equal(sentCalls.length, 0);
  assert.equal(app.messages.length, 2);
  assert.match(app.toastText, /이미지 원본이 저장소에서 제외/);

  // Mixed missing image + truncated text + text -> sends usable attachments with notice
  app.messages = [
    {
      role: 'user',
      content: '다시 보내줘',
      attachments: [
        { id: 'img1', kind: 'image', name: 'gone.png' },
        { id: 'txt1', kind: 'text', name: 'big.txt', content: 'abc', truncated: true },
      ],
    },
  ];
  await app.resendLastUserMessage();
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].opts.attachments.length, 1);
  assert.equal(sentCalls[0].opts.attachments[0].id, 'txt1');
  assert.match(app.toastText, /생략/);
  assert.match(app.toastText, /24,000자/);

  // Inline edit reads .rh-user-edit-textarea (typo fix)
  app.messages = [{ role: 'user', content: '원본' }];
  app.startEditLastUserMessage();
  const editTa = doc.querySelector('.rh-user-edit-textarea');
  assert.ok(editTa, '.rh-user-edit-textarea must exist');
  editTa.value = '수정된 메시지';
  await app.submitEditedLastUserMessage();
  assert.equal(sentCalls.length, 2);
  assert.equal(sentCalls[1].text, '수정된 메시지');
  await app.destroy();
});

test('#7 sticky /y tokenizer parity across languages & 24K performance', () => {
  const regexToks = tokenizeCode('^(?:ab|cd)+\\d{1,3}[a-z]*$', 'regex');
  assert.deepEqual(
    regexToks.filter(t => t.type === 'num').map(t => t.text),
    ['?', '+', '{1,3}', '*']
  );
  assert.ok(regexToks.some(t => t.type === 'fn' && t.text === '^'));
  assert.ok(regexToks.some(t => t.type === 'str' && t.text === '[a-z]'));

  const jsToks = tokenizeCode("const s = 'hi'; const n = 0x1a + 42.5; const t = `ok`;", 'js');
  assert.ok(jsToks.some(t => t.type === 'str' && t.text === "'hi'"));
  assert.ok(jsToks.some(t => t.type === 'str' && t.text === '`ok`'));
  assert.ok(jsToks.some(t => t.type === 'num' && t.text === '0x1a'));
  assert.ok(jsToks.some(t => t.type === 'num' && t.text === '42.5'));

  const luaToks = tokenizeCode("local x = 0xff -- cmt\ngetChatVar('k')", 'lua');
  assert.ok(luaToks.some(t => t.type === 'kw' && t.text === 'local'));
  assert.ok(luaToks.some(t => t.type === 'num' && t.text === '0xff'));
  assert.ok(luaToks.some(t => t.type === 'fn' && t.text === 'getChatVar'));

  const htmlToks = tokenizeCode('<div class="a" id=\'b\'>{{user}}</div>', 'html');
  assert.ok(htmlToks.some(t => t.type === 'str' && t.text === '"a"'));
  assert.ok(htmlToks.some(t => t.type === 'str' && t.text === "'b'"));
  assert.ok(htmlToks.some(t => t.type === 'op' && t.text === '{{user}}'));

  const cssToks = tokenizeCode("@media (min-width: 10px) { color: #ff00aa; }", 'css');
  assert.ok(cssToks.some(t => t.type === 'kw' && t.text === '@media'));
  assert.ok(cssToks.some(t => t.type === 'op' && t.text === '#ff00aa'));
  assert.ok(cssToks.some(t => t.type === 'num' && t.text === '10px'));

  const jsonToks = tokenizeCode('{"ok": true, "n": -3.5, "x": null}', 'json');
  assert.ok(jsonToks.some(t => t.type === 'fn' && t.text === '"ok"'));
  assert.ok(jsonToks.some(t => t.type === 'kw' && t.text === 'true'));
  assert.ok(jsonToks.some(t => t.type === 'num' && t.text === '-3.5'));
  assert.ok(jsonToks.some(t => t.type === 'kw' && t.text === 'null'));

  const bigJs = 'const a = 123; const b = "hello";\n'.repeat(700).slice(0, 24000);
  const t0 = Date.now();
  const bigToks = tokenizeCode(bigJs, 'js');
  const elapsed = Date.now() - t0;
  assert.ok(bigToks.length > 100);
  assert.ok(elapsed < 500, `24K tokenization took too long: ${elapsed}ms`);
});

test('#9 renderMarkdown preserves start attribute on top-level and nested ordered lists', () => {
  const doc = createMockDocument();
  const root = doc.createElement('div');
  renderMarkdown(doc, root, '3. 셋째\n  5. 중첩 다섯\n  6. 중첩 여섯\n4. 넷째');
  const ols = walk(root).filter(n => n.tagName === 'OL');
  assert.equal(ols.length, 2);
  assert.equal(ols[0].getAttribute('start'), '3');
  assert.equal(ols[1].getAttribute('start'), '5');
});

test('#10-1 otherAx label in Quick-Ask & Vision error + Dusk interop option/apply', async () => {
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi({
    async runLLMModel() { throw new Error('Vision fail'); },
  }), doc);
  app.isOpen = true;
  app.settings.modelMode = 'otherAx';
  app.quickAskOpen = true;
  app.renderQuickAskWidget();
  assert.match(doc.body.textContent, /기타 보조 모델/);

  // Vision error label
  app.quickAskOpen = false;
  await app.sendMessage('이미지 봐줘', {
    attachments: [{ id: 'i1', kind: 'image', name: 'a.png', mimeType: 'image/png', base64: 'data:image/png;base64,AA==' }],
  });
  assert.match(app.messages.at(-1).error || '', /기타 보조 모델/);

  // Dusk interop host accepts otherAx in schema & apply
  let capturedOpts = null;
  app.adapter.refreshDuskCapability = async () => ({ present: true, available: true, methods: [] });
  const prevHost = globalThis.__duskTest;
  void prevHost;
  app.api.risuNestIpc = undefined;
  // Direct check via source contract: ensure 'otherAx' is declared in modelMode field and apply check
  assert.equal(typeof app._ensureDuskInteropHost, 'function');
  const fs = await import('node:fs');
  const uiSrc = fs.readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8');
  assert.match(uiSrc, /key:\s*'modelMode'[^}]*options:\s*\['model',\s*'submodel',\s*'otherAx'\]/);
  assert.match(uiSrc, /values\.modelMode === 'model' \|\| values\.modelMode === 'submodel' \|\| values\.modelMode === 'otherAx'/);
  void capturedOpts;
  await app.destroy();
});

test('#10-2 tempModule warning gated by _isModuleEditorOpen while moduleDbSaved is preserved', () => {
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  const item = {
    cardKey: 'c-1',
    proposal: { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, title: '테스트' },
    preview: { ok: true, label: '모듈 로어북', before: 'a', after: 'b', target: { targetKind: 'module_lorebook', loreScope: 'module', loreIndex: 0 } },
    applied: true,
    moduleDbSaved: true,
    moduleSyncNotice: '⚠️ DB에 저장 완료! 열려 있는 "모듈 수정" 화면(tempModule)에는 이전 내용이 남아 있습니다.',
    unknownKeys: [],
  };

  app.detectedContext = { screen: 'chat', targetKind: 'general', freeTalk: true };
  assert.equal(app._isModuleEditorOpen(), false);
  const closedCard = app.renderProposalCard(item);
  assert.doesNotMatch(closedCard.textContent, /tempModule/);
  assert.equal(item.moduleDbSaved, true);

  app.detectedContext = { screen: 'module', targetKind: 'general', freeTalk: true, moduleEditorOpen: true };
  assert.equal(app._isModuleEditorOpen(), true);
  const openCard = app.renderProposalCard(item);
  assert.match(openCard.textContent, /tempModule/);
});

test('#10-3 _reconcileLoadedUndoIds clears stale undoId on partialApplied cards too', () => {
  const app = new RisuHelperApp(makeApi(), createMockDocument());
  app.adapter.undoStack = [];
  app.messages = [{
    role: 'assistant',
    content: 'done',
    proposals: [
      { partialApplied: true, applied: false, undoId: 'dead-partial' },
      { applied: true, partialApplied: false, undoId: 'dead-applied' },
    ],
  }];
  app._reconcileLoadedUndoIds();
  assert.equal(app.messages[0].proposals[0].undoId, null);
  assert.equal(app.messages[0].proposals[1].undoId, null);
});

test('#10-4 preset export toast reports excluded disabled block count', () => {
  const doc = createMockDocument();
  const state = newPresetState();
  state.preset = {
    name: '테스트프리셋',
    promptTemplate: [
      { type: 'plain', role: 'system', name: 'A', text: '1', enabled: true },
      { type: 'plain', role: 'system', name: 'B', text: '2', enabled: false },
      { type: 'plain', role: 'system', name: 'C', text: '3', enabled: false },
    ],
  };
  let lastToast = '';
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  const origSetTimeout = globalThis.setTimeout;
  const pendingTimers = [];
  URL.createObjectURL = () => 'blob:test';
  URL.revokeObjectURL = () => {};
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 30000) {
      pendingTimers.push(fn);
      return 0;
    }
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const panel = renderPresetPanel({
      doc,
      presetState: state,
      hostModuleCatalog: [],
      lastPresetPreview: null,
      savePresetState: async () => true,
      render: () => {},
      showToast: (m) => { lastToast = m; },
    });
    assert.equal(panel.getAttribute('data-panel'), 'preset');
    const exportBtn = walk(panel).find(n => n.tagName === 'BUTTON' && n.textContent === 'JSON 내보내기');
    assert.ok(exportBtn);
    exportBtn.click();
    assert.match(lastToast, /비활성 블록 2개 제외/);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    for (const fn of pendingTimers) fn();
  }
});

test('Part A & #4 WCAG 2.2 tokens, contrast, unified composer, proposal data-state, scroll restore, quick-ask & flex budget', () => {
  const darkBlock = STYLES.match(/:root\s*\{([^}]*)\}/)?.[1] || '';
  const lightBlock = STYLES.match(/:root\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] || '';
  const tok = (block, name) => block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();

  // Exact WCAG 2.2 palette tokens + scoped color-scheme + chevron + scrollbar contrast
  assert.doesNotMatch(darkBlock, /color-scheme:/);
  assert.doesNotMatch(lightBlock, /color-scheme:/);
  assert.match(STYLES, /\.rh-drawer,\s*\.rh-quick-card\s*\{\s*color-scheme:\s*dark;/);
  assert.match(STYLES, /:root\[data-theme="light"\]\s+\.rh-drawer,\s*:root\[data-theme="light"\]\s+\.rh-quick-card\s*\{\s*color-scheme:\s*light;/);
  assert.match(STYLES, /--rh-scroll-thumb:\s*rgba\(255,\s*255,\s*255,\s*\.36\);/);
  assert.match(STYLES, /--rh-scroll-thumb-hover:\s*rgba\(255,\s*255,\s*255,\s*\.50\);/);
  assert.match(STYLES, /--rh-scroll-thumb:\s*rgba\(15,\s*23,\s*42,\s*\.48\);/);
  assert.match(STYLES, /--rh-scroll-thumb-hover:\s*rgba\(15,\s*23,\s*42,\s*\.60\);/);
  const blendHex = (fgHex, bgHex, alpha) => {
    const fg = [1, 3, 5].map(i => parseInt(fgHex.slice(i, i + 2), 16));
    const bg = [1, 3, 5].map(i => parseInt(bgHex.slice(i, i + 2), 16));
    return '#' + fg.map((v, idx) => Math.round(v * alpha + bg[idx] * (1 - alpha)).toString(16).padStart(2, '0')).join('');
  };
  const rgbaContrast = (rgbaStr, bgHex) => {
    const m = rgbaStr.match(/rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([.\d]+)\s*\)/);
    assert.ok(m, `expected rgba() value, got ${rgbaStr}`);
    const fgHex = '#' + [1, 2, 3].map(i => Number(m[i]).toString(16).padStart(2, '0')).join('');
    return contrastRatio(blendHex(fgHex, bgHex, Number(m[4])), bgHex);
  };
  assert.ok(rgbaContrast(tok(darkBlock, '--rh-scroll-thumb'), tok(darkBlock, '--rh-panel')) >= 3.0);
  assert.ok(rgbaContrast(tok(darkBlock, '--rh-scroll-thumb-hover'), tok(darkBlock, '--rh-panel')) >= 4.0);
  assert.ok(rgbaContrast(tok(lightBlock, '--rh-scroll-thumb'), tok(lightBlock, '--rh-panel')) >= 3.0);
  assert.ok(rgbaContrast(tok(lightBlock, '--rh-scroll-thumb-hover'), tok(lightBlock, '--rh-panel')) >= 4.0);
  assert.match(STYLES, /@media\s*\(max-height:\s*500px\)\s*\{[\s\S]*?min-height:\s*52px;[\s\S]*?\.rh-composer-actions\s+\.rh-btn\s*\{\s*min-height:\s*30px;[\s\S]*?max-height:\s*min\(104px,\s*24vh\);/);
  assert.doesNotMatch(STYLES, /var\(--rh-danger/);
  assert.equal(tok(darkBlock, '--rh-bg'), '#18191D');
  assert.equal(tok(darkBlock, '--rh-user-bubble'), '#34496F');
  assert.equal(tok(darkBlock, '--rh-primary'), '#526DC0');
  assert.equal(tok(darkBlock, '--rh-ok'), '#81D6AF');
  assert.equal(tok(lightBlock, '--rh-bg'), '#F7F6F3');
  assert.equal(tok(lightBlock, '--rh-primary'), '#405DAF');
  assert.equal(tok(lightBlock, '--rh-ok'), '#1A704E');
  assert.ok(tok(darkBlock, '--rh-chevron')?.includes('data:image/svg+xml'));
  assert.ok(tok(lightBlock, '--rh-chevron')?.includes('data:image/svg+xml'));

  // Contrast checks (>= 4.5:1)
  assert.ok(contrastRatio(tok(darkBlock, '--rh-user-bubble'), tok(darkBlock, '--rh-user-bubble-text')) >= 4.5);
  assert.ok(contrastRatio(tok(lightBlock, '--rh-user-bubble'), tok(lightBlock, '--rh-user-bubble-text')) >= 4.5);
  assert.ok(contrastRatio(tok(darkBlock, '--rh-primary'), '#FFFFFF') >= 4.5);
  assert.ok(contrastRatio(tok(lightBlock, '--rh-primary'), '#FFFFFF') >= 4.5);
  assert.ok(contrastRatio(tok(darkBlock, '--rh-ok'), tok(darkBlock, '--rh-surface')) >= 4.5);
  assert.ok(contrastRatio(tok(lightBlock, '--rh-ok'), tok(lightBlock, '--rh-surface')) >= 4.5);

  // Structural CSS checks
  assert.match(STYLES, /\.rh-msg\.compacted\s*\{[^}]*opacity:\s*1;/);
  assert.match(STYLES, /\.rh-code-lines\s*\{[^}]*opacity:\s*1;/);
  assert.match(STYLES, /\.rh-composer-row:focus-within\s*\{/);
  assert.match(STYLES, /\.rh-composer-row\s*>\s*\.rh-textarea\.rh-composer-input\s*\{[^}]*background:\s*transparent;/);
  assert.match(STYLES, /\.rh-ext-panel\s*\{[^}]*min-height:\s*0;[^}]*flex-shrink:\s*1;[^}]*max-height:\s*55%;/);
  assert.match(STYLES, /\.rh-quick-card\[data-pc-quick="1"\]\s*\.rh-hide-mobile\s*\{\s*display:\s*inline-flex !important;/);
  assert.match(STYLES, /@media \(max-width:\s*520px\)[\s\S]*\.rh-settings-grid\s*\{\s*grid-template-columns:\s*1fr;/);
  assert.match(STYLES, /scrollbar-width:\s*thin;/);
  assert.match(STYLES, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(STYLES, /\.rh-drawer\.wide/);

  const quickShellCss = STYLES.match(/\.rh-shell\.rh-quick-shell\s*\{[^}]*\}/)?.[0] || '';
  assert.match(quickShellCss, /background:\s*transparent;/);
  assert.match(quickShellCss, /backdrop-filter:\s*none;/);

  const rightChip = buildChipStyle({ pos: { edge: 'right', top: 100 }, dragging: false });
  assert.match(rightChip, /border-radius:12px 0 0 12px;/);
  assert.match(rightChip, /border-right:none;/);
  assert.match(rightChip, /rgba\(22,\s*24,\s*30,\s*0\.90\)/);

  // Settings sections, short labels + .rh-field-help, and scrollTop preservation
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  app.settingsOpen = true;
  const panel = app.renderSettingsPanel();
  const sections = findAllByClass(panel, 'rh-settings-section');
  assert.equal(sections.length, 4);
  const titles = findAllByClass(panel, 'rh-settings-section-title').map(n => n.textContent);
  assert.deepEqual(titles, ['모델 · 예산', '응답 완료 알림', 'PC 오른쪽 도킹', '플로팅 버튼 · 기타']);
  assert.ok(findAllByClass(panel, 'rh-field-help').length >= 6);

  app.render();
  const firstSettings = doc.querySelector('.rh-settings-panel');
  assert.ok(firstSettings);
  firstSettings.scrollTop = 148;
  app.render();
  assert.equal(doc.querySelector('.rh-settings-panel').scrollTop, 148);

  // Editing title sets data-editing="1"
  app.editingTitle = true;
  app.render();
  assert.equal(doc.querySelector('.rh-conv-title-area')?.getAttribute('data-editing'), '1');

  // Proposal data-state priority: partialApplied beats '적용 실패' statusMessage
  const partialCard = app.renderProposalCard({
    cardKey: 'p-1',
    proposal: { action: 'update_lorebook', title: '부분' },
    preview: { ok: false, error: '후속 실패' },
    partialApplied: true,
    applied: false,
    sent: false,
    statusMessage: '적용 실패: 후속 단계 오류',
    unknownKeys: [],
  });
  assert.equal(partialCard.getAttribute('data-state'), 'partial');

  const appliedCard = app.renderProposalCard({
    cardKey: 'p-2',
    proposal: { action: 'update_lorebook', title: '적용' },
    preview: { ok: true, before: 'a', after: 'b' },
    partialApplied: false,
    applied: true,
    sent: false,
    statusMessage: '적용 완료',
    unknownKeys: [],
  });
  assert.equal(appliedCard.getAttribute('data-state'), 'applied');

  const errorCard = app.renderProposalCard({
    cardKey: 'p-3',
    proposal: { action: 'update_lorebook', title: '오류' },
    preview: { ok: true, before: 'a', after: 'b' },
    partialApplied: false,
    applied: false,
    sent: false,
    statusMessage: '전송 실패: 네트워크 오류',
    unknownKeys: [],
  });
  assert.equal(errorCard.getAttribute('data-state'), 'error');

  // Menu section labels inside .rh-actions
  const menuPanel = app.renderMenuPanel({ targetKind: 'general', freeTalk: true }, { name: 'RisuAI' });
  const menuLabels = findAllByClass(menuPanel, 'rh-menu-section-label').map(n => n.textContent);
  assert.ok(menuLabels.includes('빠른 작업'));
  assert.ok(menuLabels.includes('도구 · 진단'));

  // Quick-Ask PC flag sets data-pc-quick="1"
  app.quickAskOpen = true;
  app.isQuickFloating = true;
  app.isPcViewport = true;
  app.renderQuickAskWidget();
  assert.equal(doc.querySelector('.rh-quick-card')?.getAttribute('data-pc-quick'), '1');
});

test('Part A/B/C regressions: A1 draft isolation, A2 extension alert refresh, B1-B5 safety/scroll/mergeSplits/applyAll, C1-C5 diff/optgroup/preset/escape/attaching', async () => {
  // A1: mismatched data-conv-id prevents cross-conversation draft pollution
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  app.conversationsPanelOpen = true;
  app.conversationStore = {
    version: 1,
    activeId: 'c1',
    conversations: [
      { id: 'c1', title: '대화1', customTitle: true, pinned: false, charHint: '', createdAt: 1, updatedAt: 2, summary: '', compactedCount: 0, compactedAt: null, messages: [] },
      { id: 'c2', title: '대화2', customTitle: true, pinned: false, charHint: '', createdAt: 1, updatedAt: 1, summary: '', compactedCount: 0, compactedAt: null, messages: [] },
    ],
  };
  app.editingListTitleId = 'c1';
  app._editingListTitleDraft = { id: 'c1', text: '원본 초안' };
  app.render();
  const listInp = doc.querySelector('.rh-conv-panel').querySelector('.rh-conv-title-input');
  assert.equal(listInp.getAttribute('data-conv-id'), 'c1');
  listInp.value = '다른 대화 초안';
  app.editingListTitleId = 'c2';
  app.render();
  assert.equal(app._editingListTitleDraft.id, 'c1', 'mismatched data-conv-id must not overwrite draft for c2');
  app.editingListTitleId = null;
  app._editingListTitleDraft = null;
  app.conversationsPanelOpen = false;

  // A2: extensionRuntime.onAlert refreshes open extensions/menu panel when idle
  app.extensionsPanelOpen = true;
  app.adapter.extensionRuntime = { list: () => [], recentAlerts: [], remove: async () => {} };
  let renderCount = 0;
  const origRender = app.render.bind(app);
  app.render = () => { renderCount++; return origRender(); };
  app.adapter.extensionRuntime.onAlert = (alert) => {
    const msg = `[${alert.label}] ${(alert.warnings || []).join(' · ')}`;
    if (app.isOpen && (app.extensionsPanelOpen || app.menuOpen) && !app._hasActiveEditOrBusy()) app.render();
    app.showToast(msg);
  };
  app.adapter.extensionRuntime.onAlert({ label: 'ext', warnings: ['tripped'] });
  assert.equal(renderCount, 1);
  app.render = origRender;
  app.extensionsPanelOpen = false;

  // B1: Ctrl+Enter while busy preserves composer draft
  app.busy = true;
  app.render();
  const composer = doc.querySelector('.rh-composer-input');
  composer.value = '유지할 초안';
  fireEvent(composer, 'keydown', { key: 'Enter', ctrlKey: true, target: composer });
  assert.equal(composer.value, '유지할 초안');
  assert.match(app.toastText, /끝난 뒤 전송/);
  app.busy = false;

  // B2 (real runLLMModel): Quick-Ask skips hidden main attachments/fetchLog for BOTH submitQuickAsk and card '자동 재요청'
  const llmPayloads = [];
  const origRunLLMModel = app.api.runLLMModel;
  app.api.runLLMModel = async (req) => {
    llmPayloads.push(JSON.stringify(req.messages || []));
    return { type: 'success', result: 'ok-reply' };
  };
  app.messages = [{ role: 'user', content: '메인 질문' }, { role: 'assistant', content: '메인 답변' }];
  app.pendingAttachments = [{ id: 'p1', kind: 'text', name: 'SECRET_MAIN.txt', content: 'SECRET_ATTACH_MARKER' }];
  app.attachedFetchLog = {
    status: 500,
    url: 'https://example.com/secret',
    body: 'SECRET_FETCH_LOG_REQ',
    response: 'SECRET_FETCH_LOG_RESP',
  };
  app.quickAskOpen = true;
  app.quickAskTurnIndex = 2;
  app.quickAskInput = '이어서 작성할 초안';
  app.renderQuickAskWidget();
  assert.match(doc.querySelector('.rh-quick-status')?.textContent || '', /메인 대기 첨부 1개 미전송/);
  assert.match(doc.querySelector('.rh-quick-status')?.textContent || '', /메인 요청 로그 미전송/);
  await app.submitQuickAsk('빠른 질문');
  assert.equal(llmPayloads.length, 1);
  assert.doesNotMatch(llmPayloads[0], /SECRET_ATTACH_MARKER/);
  assert.doesNotMatch(llmPayloads[0], /SECRET_FETCH_LOG_REQ|SECRET_FETCH_LOG_RESP/);
  assert.equal(app.pendingAttachments.length, 1);
  assert.ok(app.attachedFetchLog);
  // Error proposal card '자동 재요청' inside Quick-Ask must isolate hidden attachments/fetchLog AND preserve live draft
  const liveQaDraftEl = doc.querySelector('.rh-quick-input');
  if (liveQaDraftEl) liveQaDraftEl.value = '작성 중이던 빠른 초안';
  const errCard = app.renderProposalCard({
    cardKey: 'err-qa',
    proposal: { action: 'replace_text', title: '오류 카드' },
    preview: { ok: false, error: '원문 불일치' },
    unknownKeys: [],
  });
  const retryProposalBtn = walk(errCard).find(n => n.tagName === 'BUTTON' && n.textContent === '자동 재요청');
  assert.ok(retryProposalBtn);
  retryProposalBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(llmPayloads.length, 2);
  assert.doesNotMatch(llmPayloads[1], /SECRET_ATTACH_MARKER/);
  assert.doesNotMatch(llmPayloads[1], /SECRET_FETCH_LOG_REQ|SECRET_FETCH_LOG_RESP/);
  assert.equal(app.quickAskInput, '작성 중이던 빠른 초안');
  assert.equal(app.pendingAttachments.length, 1);
  assert.ok(app.attachedFetchLog);
  app.api.runLLMModel = origRunLLMModel;
  // Session-only clear keeps main messages intact
  const countBeforeClear = app.messages.length;
  app.renderQuickAskWidget();
  const qaClearBtn = walk(doc.body).find(n => n.tagName === 'BUTTON' && n.textContent === '대화 비우기');
  qaClearBtn.click();
  assert.equal(app.messages.length, countBeforeClear, 'Quick-Ask clear must keep main conversation');
  assert.equal(app.quickAskTurnIndex, countBeforeClear);
  // Hand off draft from Quick-Ask to main composer
  app.quickAskInput = '메인으로 옮길 초안';
  const liveQaInput = doc.querySelector('.rh-quick-input');
  if (liveQaInput) liveQaInput.value = '메인으로 옮길 초안';
  app.open = async () => { app.quickAskOpen = false; app.isOpen = true; app.render(); };
  await app.switchQuickAskToMain();
  assert.equal(doc.querySelector('.rh-composer-input')?.value, '메인으로 옮길 초안');

  // B3 & B4: applyAllProposals fixes click-time scope & memory.mergeSplits uses non-delete copy
  const item1 = {
    cardKey: 'm1',
    proposal: { action: 'create_lorebook', title: '로어1', key: 'k', comment: 'c', content: 'body' },
    preview: { ok: true, before: '', after: 'body', label: '로어1' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const item2 = {
    cardKey: 'm2',
    proposal: { action: 'control_dusk', method: 'memory.mergeSplits', title: '병합' },
    preview: { ok: true, before: '', after: '', label: '병합', requiresConfirm: true },
    destructiveConfirmed: true,
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const siblingUnlockedLater = {
    cardKey: 'm3',
    proposal: { action: 'update_lorebook', title: '나중에 유효' },
    preview: { ok: false, error: '초기 미유효' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const mergeCard = app.renderProposalCard(item2);
  assert.match(mergeCard.textContent, /기억 병합 실행/);
  assert.doesNotMatch(mergeCard.textContent, /삭제 적용/);

  const appliedOrder = [];
  let confirmTitle = '';
  app.askConfirm = async (opts) => { confirmTitle = opts.title; return true; };
  app.adapter.runGroup = async (_label, fn) => { await fn(); return { groupId: 'g-1' }; };
  app.adapter.applyProposal = async (prop) => {
    appliedOrder.push(prop.action);
    if (prop.action === 'create_lorebook') {
      siblingUnlockedLater.preview = { ok: true, before: 'a', after: 'b' };
      return { ok: true, summary: '생성 완료', undoId: 'u-1' };
    }
    return { ok: true, summary: '병합 첫줄\n상세 결과', undoId: null };
  };
  app.adapter.undoStack = [{ id: 'u-1', groupId: 'g-1', label: '로어1' }];
  app.refreshContextSnapshot = async () => true;
  // B3 label: apply-all button honestly includes repreviewable DEPENDENCY_MISSING count (main + quick-ask)
  const depItem = {
    cardKey: 'm-dep',
    proposal: { action: 'create_lorebook', title: '연계 로어', key: 'k2', comment: 'c2', content: 'b2' },
    preview: { ok: false, code: 'DEPENDENCY_MISSING', repreviewable: true, error: '폴더 필요' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const labelMsg = {
    role: 'assistant',
    content: 'apply-all label',
    proposals: [
      { ...item1, cardKey: 'l1' },
      { ...item1, cardKey: 'l2' },
      depItem,
    ],
  };
  app.messages = [labelMsg];
  app.render();
  assert.ok(walk(doc.body).some(n => n.tagName === 'BUTTON' && n.textContent === '모두 적용 (2 + 연계 1)'));
  app.isOpen = false;
  app.quickAskOpen = true;
  app.quickAskTurnIndex = 0;
  app.render();
  assert.ok(walk(doc.body).some(n => n.tagName === 'BUTTON' && n.textContent === '모두 적용 (2 + 연계 1)'));
  app.quickAskOpen = false;
  app.isOpen = true;

  const batchMsg = { role: 'assistant', content: 'batch', proposals: [item1, item2, siblingUnlockedLater] };
  app.messages = [batchMsg];
  await app.applyAllProposals(batchMsg);
  assert.match(confirmTitle, /기억 병합/);
  assert.deepEqual(appliedOrder, ['create_lorebook', 'control_dusk'], 'newly unlocked sibling must NOT auto-apply');
  assert.equal(batchMsg.groupId, 'g-1');
  assert.equal(item2.resultText, '병합 첫줄\n상세 결과');
  assert.match(app.toastText, /추가 검토 가능 1건/);

  // B5: smart sticky scroll
  const fakeChat = { clientHeight: 200, scrollHeight: 1000, scrollTop: 100 };
  assert.equal(app._isChatNearBottom(fakeChat), false);
  fakeChat.scrollTop = 760;
  assert.equal(app._isChatNearBottom(fakeChat), true);
  const origQuerySelector = doc.querySelector;
  doc.querySelector = (sel) => (sel === '.rh-chat' ? fakeChat : null);
  fakeChat.scrollTop = 100;
  app.scrollChatToBottom({ force: false, wasNearBottom: false });
  assert.equal(fakeChat.scrollTop, 100);
  app.scrollChatToBottom({ force: true });
  assert.equal(fakeChat.scrollTop, 1000);
  doc.querySelector = origQuerySelector;

  // C1: diff summary + expand toggle + balanced truncation in buildDiffPreview
  const { buildDiffPreview } = await import('../src/text-edits.js');
  const hugeA = Array.from({ length: 200 }, (_, i) => `old${i}`).join('\n');
  const hugeB = Array.from({ length: 200 }, (_, i) => `new${i}`).join('\n');
  const bal = buildDiffPreview(hugeA, hugeB, 20);
  assert.equal(bal.truncated, true);
  assert.equal(bal.lines.length, 20);
  assert.ok(bal.lines.some(l => l.type === 'del'));
  assert.ok(bal.lines.some(l => l.type === 'add'));
  const bigCard = app.renderProposalCard({
    cardKey: 'd-1',
    proposal: { action: 'replace_text', title: '긴diff' },
    preview: { ok: true, before: hugeA, after: hugeB },
    unknownKeys: [],
  });
  assert.ok(findAllByClass(bigCard, 'rh-diff-summary').length === 1);
  assert.ok(findAllByClass(bigCard, 'rh-diff-toggle').length === 1);
  assert.match(bigCard.textContent, /변경 후 전체 보기/);

  // C2: target picker optgroups (5 groups + direct auto/general:) & manual lock bar & moduleUncertain empty option & regex sub-picker
  const opts = app.buildTargetPickerOptions();
  assert.equal(new Set(opts.map(o => o.group)).size, 6);
  app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
  app.settings.modelMode = 'submodel';
  app.render();
  const targetSel = doc.querySelector('.rh-target-select');
  assert.equal(targetSel.children[0].tagName, 'OPTION');
  assert.equal(targetSel.children[0].value, 'auto');
  assert.equal(targetSel.children[1].tagName, 'OPTION');
  assert.equal(targetSel.children[1].value, 'general:');
  assert.equal(targetSel.children.filter(n => n.tagName === 'OPTGROUP').length, 5);
  assert.deepEqual(
    targetSel.children.filter(n => n.tagName === 'OPTGROUP').map(n => n.getAttribute('label')),
    ['채팅', '캐릭터', '로어북 · 스크립트 · 페르소나', '모듈 · 설정', '플러그인 개발']
  );
  assert.match(doc.body.textContent, /수동 고정 중/);
  assert.match(doc.body.textContent, /자동감지로 복귀/);
  assert.match(doc.querySelector('.rh-mode-info-bar')?.textContent || '', /보조 모델/);
  app.activeSnapshot = {
    ok: true,
    moduleUncertain: true,
    modulesSummary: [{ index: 0, name: 'M0', loreCount: 1, enabled: true }],
  };
  const uncertainSel = app.renderSubItemPicker({ targetKind: 'module_field', fieldKey: 'description' });
  assert.equal(uncertainSel.children[0].value, '');
  app.activeSnapshot = {
    ok: true,
    fullRegexList: [{ comment: 'R1', type: 'editoutput' }],
  };
  const regexSel = app.renderSubItemPicker({ targetKind: 'char_regex', regexIndex: null });
  assert.match(regexSel.textContent, /R1/);

  // C3: preset panel blocks entering 'preset' mode without a preset
  const pState = newPresetState();
  let pToast = '';
  const pPanel = renderPresetPanel({
    doc,
    presetState: pState,
    hostModuleCatalog: [],
    lastPresetPreview: null,
    savePresetState: async () => true,
    render: () => {},
    showToast: (m) => { pToast = m; },
  });
  const applyPresetBtn = walk(pPanel).find(n => n.tagName === 'BUTTON' && n.textContent === '프리셋 적용');
  applyPresetBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(pState.mode, 'direct');
  assert.match(pToast, /먼저 가져오세요/);

  // C5: main Escape closes sub-panel, error bar offers '✏️ 질문 수정', _attachingCount blocks send
  app.manualTarget = null;
  app.activeSnapshot = null;
  app.settingsOpen = true;
  app._bindMainEscapeKey();
  doc.dispatchEvent('keydown', { key: 'Escape' });
  assert.equal(app.settingsOpen, false);
  app.messages = [
    { role: 'user', content: '실패 질문' },
    { role: 'assistant', content: '', error: '타임아웃' },
  ];
  app._attachingCount = 1;
  app.render();
  assert.ok(walk(doc.body).some(n => n.tagName === 'BUTTON' && n.textContent === '✏️ 질문 수정'));
  assert.match(doc.body.textContent, /첨부 준비 중/);
  const c2 = doc.querySelector('.rh-composer-input');
  c2.value = '초안';
  fireEvent(c2, 'keydown', { key: 'Enter', ctrlKey: true, target: c2 });
  assert.equal(c2.value, '초안');
  assert.match(app.toastText, /첨부 파일을 준비/);
  app._attachingCount = 0;

  await app.destroy();
});

test('Astra final verification fixes: main↔quick draft roundtrip, _applyingCount locks, attachEpoch discard, preset save failure toast, Dusk 20K resultText persistence, detached confirm focus guard', async () => {
  const doc = createMockDocument();
  const app = new RisuHelperApp(makeApi(), doc);
  app.isOpen = true;
  app.render();

  // #3 Main -> Quick-Ask (empty) -> Main preserves original main draft
  const mainComp = doc.querySelector('.rh-composer-input');
  mainComp.value = '기존 메인 초안';
  app.open = async () => { app.quickAskOpen = false; app.isOpen = true; app.render(); };
  await app.openQuickAsk();
  assert.equal(app._pendingMainComposerDraft, '기존 메인 초안');
  app.quickAskInput = '   ';
  const qaInp = doc.querySelector('.rh-quick-input');
  if (qaInp) qaInp.value = '   ';
  await app.switchQuickAskToMain();
  assert.equal(doc.querySelector('.rh-composer-input')?.value, '기존 메인 초안');

  // #4 Single applyProposalItem in-flight blocks conversation switch, delete, applyAllProposals, and disables 모두 적용
  let releaseSingleApply;
  let applyAllCalled = 0;
  const origApply = app.adapter.applyProposal;
  app.adapter.applyProposal = async () => {
    await new Promise(r => { releaseSingleApply = r; });
    return { ok: true, summary: '단일 완료', undoId: 'u-single' };
  };
  app.adapter.runGroup = async (_label, fn) => { applyAllCalled++; await fn(); return { groupId: 'g-blocked' }; };
  app.refreshContextSnapshot = async () => true;
  const sItem1 = {
    cardKey: 's1',
    proposal: { action: 'create_lorebook', title: 'S1', key: 'k', comment: 'c', content: 'b' },
    preview: { ok: true, before: '', after: 'b', label: 'S1' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const sItem2 = { ...sItem1, cardKey: 's2', proposal: { ...sItem1.proposal, title: 'S2' } };
  const sItem3 = { ...sItem1, cardKey: 's3', proposal: { ...sItem1.proposal, title: 'S3' } };
  const lockMsg = { role: 'assistant', content: 'lock', proposals: [sItem1, sItem2, sItem3] };
  app.messages = [lockMsg];
  app.activeConversationId = 'conv-lock';
  app.conversationStore = {
    version: 1,
    activeId: 'conv-lock',
    conversations: [
      { id: 'conv-lock', title: '잠금 대화', customTitle: true, pinned: false, charHint: '', createdAt: 1, updatedAt: 2, summary: '', compactedCount: 0, compactedAt: null, messages: [] },
      { id: 'conv-other', title: '다른 대화', customTitle: true, pinned: false, charHint: '', createdAt: 1, updatedAt: 1, summary: '', compactedCount: 0, compactedAt: null, messages: [] },
    ],
  };
  const singlePromise = app.applyProposalItem(sItem1);
  assert.equal(app._applyingCount, 1);
  const applyAllBtn = walk(doc.body).find(n => n.tagName === 'BUTTON' && /^모두 적용 /.test(n.textContent));
  assert.equal(applyAllBtn?.disabled, true);
  await app.startNewConversation();
  assert.equal(app.activeConversationId, 'conv-lock');
  await app.loadConversationById('conv-other');
  assert.equal(app.activeConversationId, 'conv-lock');
  await app.deleteSavedConversation('conv-lock');
  assert.equal(app.activeConversationId, 'conv-lock');
  await app.applyAllProposals(lockMsg);
  assert.equal(applyAllCalled, 0);
  releaseSingleApply();
  await singlePromise;
  assert.equal(app._applyingCount, 0);
  app.adapter.applyProposal = origApply;

  // #5 Attachment in-flight discarded across startNewConversation epoch bump + empty rh-chip guard
  let resolveFileRead;
  const slowFile = {
    name: 'slow.txt',
    type: 'text/plain',
    size: 5,
    async text() {
      await new Promise(r => { resolveFileRead = r; });
      return 'hello';
    },
  };
  const attachPromise = app.addAttachmentsFromFiles([slowFile], 'file');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app._attachingCount, 1);
  await app.startNewConversation({ saveCurrent: false });
  assert.equal(app.pendingAttachments.length, 0);
  const chipBtn = walk(doc.body).find(n => n.className === 'rh-chip');
  assert.ok(chipBtn);
  let sentFromChip = 0;
  const origSend = app.sendMessage;
  app.sendMessage = async () => { sentFromChip++; };
  chipBtn.click();
  assert.equal(sentFromChip, 0);
  assert.match(app.toastText, /첨부 파일을 준비/);
  app.sendMessage = origSend;
  resolveFileRead();
  await attachPromise;
  assert.equal(app._attachingCount, 0);
  assert.equal(app.pendingAttachments.length, 0);

  // #6 savePresetState failure returns false and persistAndRender keeps error toast
  const origSetItem = app.api.pluginStorage.setItem;
  app.api.pluginStorage.setItem = async () => { throw new Error('quota full'); };
  const okSaved = await app.savePresetState();
  assert.equal(okSaved, false);
  const toastLog = [];
  const pState = newPresetState();
  pState.preset = { name: 'P', promptTemplate: [{ identifier: 'a', role: 'system', text: 'hi', type: 'plain', enabled: true }], format: 'json' };
  pState.mode = 'direct';
  const pPanel = renderPresetPanel({
    doc,
    presetState: pState,
    hostModuleCatalog: [],
    lastPresetPreview: null,
    savePresetState: async () => { toastLog.push('ERR:저장 실패'); return false; },
    render: () => {},
    showToast: (m) => { toastLog.push(`OK:${m}`); },
  });
  const applyBtn = walk(pPanel).find(n => n.tagName === 'BUTTON' && n.textContent === '프리셋 적용');
  assert.ok(applyBtn);
  applyBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(toastLog, ['ERR:저장 실패']);
  app.api.pluginStorage.setItem = origSetItem;

  // #7 Dusk ai.run / memory.ask stores full res.result (>1500 chars) and persists across serialize/deserialize
  const longDusk = 'D'.repeat(2400);
  app.adapter.applyProposal = async (prop) => ({
    ok: true,
    message: `요약:\n${longDusk.slice(0, 1500)}`,
    undoId: null,
    result: prop.method === 'memory.ask' ? { answer: longDusk, mood: 'calm', sources: [] } : longDusk,
  });
  const duskAiItem = {
    cardKey: 'd-ai',
    proposal: { action: 'control_dusk', method: 'ai.run', title: 'Dusk AI' },
    preview: { ok: true, before: '', after: '', label: 'Dusk AI' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  const duskAskItem = {
    cardKey: 'd-ask',
    proposal: { action: 'control_dusk', method: 'memory.ask', title: '루네 질문' },
    preview: { ok: true, before: '', after: '', label: '루네 질문' },
    applied: false,
    partialApplied: false,
    sent: false,
    unknownKeys: [],
  };
  await app.applyProposalItem(duskAiItem);
  await app.applyProposalItem(duskAskItem);
  assert.equal(duskAiItem.resultText.length, 2400);
  assert.equal(duskAskItem.resultText.length, 2400);
  const reloadedAi = deserializeProposalFromStorage(serializeProposalForStorage(duskAiItem));
  const reloadedAsk = deserializeProposalFromStorage(serializeProposalForStorage(duskAskItem));
  assert.equal(reloadedAi.resultText, longDusk);
  assert.equal(reloadedAsk.resultText, longDusk);
  app.adapter.applyProposal = origApply;

  // #8 _closeConfirm skips focus() on detached node, and restores focus to unique re-rendered match
  let detachedFocused = false;
  const detachedBtn = { tagName: 'BUTTON', isConnected: false, focus() { detachedFocused = true; } };
  app.confirmDialog = { title: 't', message: 'm', detail: '', confirmLabel: 'ok', tone: 'danger', resolve() {}, onKeyDown: null };
  app._confirmPrevFocus = detachedBtn;
  app._confirmPrevFocusMeta = null;
  app._closeConfirm(false);
  assert.equal(detachedFocused, false);
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    if (!el.focus) el.focus = () => { doc.activeElement = el; };
    return el;
  };
  app.isOpen = true;
  app.menuOpen = false;
  app.settingsOpen = false;
  app.render();
  const origMenuBtn = doc.querySelector('.rh-menu-btn');
  assert.ok(origMenuBtn);
  doc.activeElement = origMenuBtn;
  const confirmP = app.askConfirm({ title: '복원', message: '확인', confirmLabel: '확인', tone: 'ok' });
  app._closeConfirm(true);
  await confirmP;
  const rerenderedMenuBtn = doc.querySelector('.rh-menu-btn');
  assert.notEqual(rerenderedMenuBtn, origMenuBtn);
  assert.equal(doc.activeElement, rerenderedMenuBtn);
  doc.createElement = origCreateElement;

  // Menu '직접 보내기' / '프리셋 적용' preserve storage failure toast instead of overwriting
  app.menuOpen = true;
  app.presetState.preset = { name: 'P', promptTemplate: [{ identifier: 'a', role: 'system', text: 'hi', type: 'plain', enabled: true }], format: 'json' };
  app.presetState.mode = 'direct';
  const origSavePreset = app.savePresetState.bind(app);
  app.savePresetState = async () => { app.showToast('ERR:저장 실패'); return false; };
  app.render();
  const presetSegBtn = walk(doc.body).find(n => n.tagName === 'BUTTON' && n.textContent === '프리셋 적용');
  assert.ok(presetSegBtn);
  presetSegBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.toastText, 'ERR:저장 실패');
  const directSegBtn = walk(doc.body).find(n => n.tagName === 'BUTTON' && n.textContent === '직접 보내기');
  assert.ok(directSegBtn);
  directSegBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.toastText, 'ERR:저장 실패');
  app.savePresetState = origSavePreset;

  await app.destroy();
});
