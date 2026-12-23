// SPDX-License-Identifier: GPL-3.0-only
// Regression tests for v1.3.5 upstream & fork compatibility patches:
//  1. dbWrite pre-request (PocketRisu v1.18+ first-write safety, waited-write retry, denial blocking, pre-dbWrite fork safety)
//  2. RisuNest risunestPatchConversation updated contract (no baseRevision/expected, messageId: null allowed, shifted-index Undo)
//  3. PocketRisu v1.18+ createInlay enablement & non-supporting fork guard
//  4. Upstream RisuAI Aurora theme config & readInlay created timestamp
//  5. RisuBard data-inline-editing focus detection

import test from 'node:test';
import assert from 'node:assert/strict';

import { HostAdapter } from '../src/host-adapter.js';
import { executeReadTool } from '../src/read-tools.js';
import { selectSkills } from '../src/skills.js';
import { inspectFocusedElement } from '../src/focus-detector.js';

function clone(v) {
  return structuredClone(v);
}

function makeTitleDoc(title) {
  return {
    async querySelector(sel) {
      if (sel === 'title') return { async textContent() { return title; } };
      return null;
    },
  };
}

function makeDbWriteHost(flavor, { denyDbWrite = false, throwTypeErrorOnDbWrite = false, simulateWaitedOnce = false } = {}) {
  const events = [];
  const state = {
    charIndex: 0,
    chatIndex: 0,
    characters: [
      {
        type: 'character',
        chaId: 'char-0',
        name: 'Aria',
        desc: '초기 설명',
        firstMessage: '안녕',
        alternateGreetings: [],
        globalLore: [],
        customscript: [],
        triggerscript: [],
        additionalAssets: [],
        chats: [
          {
            id: 'chat-0',
            name: '기본 채팅',
            note: '작노',
            scriptstate: { $hp: 100 },
            localLore: [],
            message: [
              { role: 'user', data: '안녕', chatId: 'm0' },
              { role: 'char', data: '반가워', chatId: 'm1' },
            ],
          },
        ],
      },
    ],
    db: {
      theme: 'waifu',
      colorSchemeName: 'dark',
      textTheme: 'standard',
      customCSS: '',
      guiHTML: '',
      characterOrder: ['char-0'],
    },
  };

  let dbWriteGranted = !(flavor === 'RisuAI' || flavor === 'PocketRisu' || flavor === 'RisuNest');
  let waitedTriggered = false;

  const checkDbWrite = async () => {
    if (!(flavor === 'RisuAI' || flavor === 'PocketRisu' || flavor === 'RisuNest')) return true;
    if (denyDbWrite) return false;
    if (simulateWaitedOnce && !waitedTriggered) {
      waitedTriggered = true;
      // Simulate concurrent state change while permission dialog was open
      state.characters[0].name = 'Aria (동시수정됨)';
      throw new Error('dbWrite permission was just granted, so this write was not applied: the data may have changed while the user was asked. Read the data again and retry, or call requestPluginPermission("dbWrite") before writing.');
    }
    if (!dbWriteGranted) {
      dbWriteGranted = true;
      if (flavor === 'PocketRisu') {
        throw new Error('dbWrite permission was just granted, so this write was not applied: the data may have changed while the user was asked. Read the data again and retry, or call requestPluginPermission("dbWrite") before writing.');
      }
    }
    return true;
  };

  const api = {
    async getRuntimeInfo() {
      if (flavor === 'RisuNest') return { apiVersion: '3.0', app: { id: 'risunest' } };
      return { apiVersion: '3.0', platform: 'web', saveMethod: 'local' };
    },
    async requestPluginPermission(perm) {
      events.push(`perm:${perm}`);
      if (perm === 'dbWrite' && throwTypeErrorOnDbWrite) {
        throw new TypeError("Cannot read properties of undefined (reading 'replace')");
      }
      if (perm === 'dbWrite') {
        if (denyDbWrite) {
          dbWriteGranted = false;
          return false;
        }
        dbWriteGranted = true;
        return true;
      }
      return true;
    },
    async getCurrentCharacterIndex() { return state.charIndex; },
    async getCurrentChatIndex() { return state.chatIndex; },
    async getCharacter() {
      events.push('read:char');
      return clone(state.characters[state.charIndex]);
    },
    async setCharacter(c) {
      events.push('write:char');
      if (!(await checkDbWrite())) return undefined;
      state.characters[state.charIndex] = clone(c);
    },
    async getCharacterFromIndex(i) {
      events.push(`read:char:${i}`);
      return state.characters[i] ? clone(state.characters[i]) : null;
    },
    async setCharacterToIndex(i, c) {
      events.push(`write:char:${i}`);
      if (!(await checkDbWrite())) return undefined;
      state.characters[i] = clone(c);
    },
    async getChatFromIndex(ci, chi) {
      events.push(`read:chat:${ci}:${chi}`);
      return clone(state.characters[ci]?.chats?.[chi] ?? null);
    },
    async setChatToIndex(ci, chi, chat) {
      events.push(`write:chat:${ci}:${chi}`);
      if (!(await checkDbWrite())) return undefined;
      state.characters[ci].chats[chi] = clone(chat);
    },
    async getDatabase(keys) {
      events.push('read:db');
      if (!Array.isArray(keys)) return clone(state.db);
      const out = {};
      for (const k of keys) if (Object.hasOwn(state.db, k)) out[k] = clone(state.db[k]);
      return out;
    },
    async setDatabase(patch) {
      events.push('write:db');
      if (!(await checkDbWrite())) return undefined;
      Object.assign(state.db, clone(patch));
    },
    async setChatPanel() {
      events.push('write:chatPanel');
      return { id: 'p1' };
    },
    async getColorScheme() { return { name: state.db.colorSchemeName, scheme: {} }; },
    async changeColorScheme(name) {
      events.push('write:colorScheme');
      state.db.colorSchemeName = name;
    },
    async getTextTheme() { return { name: state.db.textTheme, customTheme: {} }; },
    async checkCharOrder() {
      events.push('write:checkCharOrder');
    },
    async createInlay(data, opts) {
      events.push('write:inlay');
      return `inlay_${opts?.name || 'ok'}`;
    },
    async readInlay(id) {
      return { id, type: 'image', name: 'hero.png', ext: 'png', width: 512, height: 512, created: 1733500000000 };
    },
  };

  return { api, state, events };
}

test('PocketRisu v1.18+ pre-requests dbWrite BEFORE reading live character so first Apply succeeds without waited error', async () => {
  const { api, state, events } = makeDbWriteHost('PocketRisu');
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(makeTitleDoc('PocketRisu'));

  const res = await adapter.applyProposal({
    action: 'update_field',
    field: 'desc',
    edits: [{ before: '초기 설명', after: '업데이트된 설명' }],
  }, null);

  assert.equal(res.ok, true);
  assert.equal(state.characters[0].desc, '업데이트된 설명');
  const permIdx = events.indexOf('perm:dbWrite');
  const writeIdx = events.findIndex(e => e === 'write:char' || e.startsWith('write:char:'));
  const postPermReadIdx = events.lastIndexOf('read:char');
  assert.ok(permIdx !== -1, 'dbWrite must be pre-requested');
  assert.ok(permIdx < postPermReadIdx, 'a fresh live read must happen AFTER dbWrite is granted');
  assert.ok(postPermReadIdx < writeIdx, 'fresh post-permission read happens before write');
  assert.equal(events.filter(e => e === 'perm:dbWrite').length, 1, 'exactly one dbWrite request per Apply');
});

test('PocketRisu waited-write error triggers single fresh re-read + retry preserving concurrent state changes', async () => {
  const { api, state } = makeDbWriteHost('PocketRisu', { simulateWaitedOnce: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(makeTitleDoc('PocketRisu'));

  const res = await adapter.applyProposal({
    action: 'update_field',
    field: 'desc',
    edits: [{ before: '초기 설명', after: '재시도 적용 설명' }],
  }, null);

  assert.equal(res.ok, true);
  assert.equal(state.characters[0].desc, '재시도 적용 설명');
  assert.equal(state.characters[0].name, 'Aria (동시수정됨)', 'concurrent change during dialog must be preserved on fresh re-read retry');
});

test('Denying dbWrite on RisuAI / PocketRisu / RisuNest rejects clearly without fake success or Undo record', async () => {
  for (const flavor of ['RisuAI', 'PocketRisu', 'RisuNest']) {
    const { api, state } = makeDbWriteHost(flavor, { denyDbWrite: true });
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor(makeTitleDoc(flavor));

    await assert.rejects(
      () => adapter.applyProposal({
        action: 'update_field',
        field: 'desc',
        edits: [{ before: '초기 설명', after: '거부될 변경' }],
      }, null),
      /dbWrite|저장 권한/
    );
    assert.equal(state.characters[0].desc, '초기 설명', `${flavor}: state must remain untouched`);
    assert.equal(adapter.undoStack.length, 0, `${flavor}: no fake Undo record on denial`);
  }
});

test('RisuBard / HaejeokRisuai never call requestPluginPermission(dbWrite) and older hosts throwing TypeError recover gracefully', async () => {
  // RisuBard: must not invoke requestPluginPermission('dbWrite') at all
  const bard = makeDbWriteHost('RisuBard', { throwTypeErrorOnDbWrite: true });
  const bardAdapter = new HostAdapter(bard.api);
  await bardAdapter.probeHostFlavor(makeTitleDoc('RisuBard'));
  const bRes = await bardAdapter.applyProposal({
    action: 'update_field',
    field: 'desc',
    edits: [{ before: '초기 설명', after: '바드 수정' }],
  }, null);
  assert.equal(bRes.ok, true);
  assert.equal(bard.state.characters[0].desc, '바드 수정');
  assert.equal(bard.events.includes('perm:dbWrite'), false);

  // Older PocketRisu (< v1.18) throwing TypeError on unknown 'dbWrite': gracefully ignored
  const oldPocket = makeDbWriteHost('PocketRisu', { throwTypeErrorOnDbWrite: true });
  const oldPocketAdapter = new HostAdapter(oldPocket.api);
  await oldPocketAdapter.probeHostFlavor(makeTitleDoc('PocketRisu'));
  // Ensure checkDbWrite doesn't fail on simulated pre-v1.18 write
  oldPocket.api.setCharacter = async (c) => { oldPocket.state.characters[0] = clone(c); };
  const pRes = await oldPocketAdapter.applyProposal({
    action: 'update_field',
    field: 'desc',
    edits: [{ before: '초기 설명', after: '구버전 포켓' }],
  }, null);
  assert.equal(pRes.ok, true);
  assert.equal(oldPocket.state.characters[0].desc, '구버전 포켓');
});

test('Non-DB actions (set_chat_panel, inlay, colorScheme-only update_theme, checkCharOrder-only repair) skip dbWrite prompt', async () => {
  const { api, events } = makeDbWriteHost('PocketRisu');
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(makeTitleDoc('PocketRisu'));

  await adapter.applyProposal({ action: 'set_chat_panel', title: 'HUD', html: '<div>OK</div>' }, null);
  await adapter.applyProposal({ action: 'register_asset', mode: 'inlay', name: 'badge', content: '<svg/>' }, null);
  await adapter.applyProposal({ action: 'update_theme', colorSchemeName: 'light' }, null);
  await adapter.applyProposal({ action: 'repair_workspace', checkCharOrder: true }, null);

  assert.equal(events.includes('perm:dbWrite'), false, 'non-DB actions must not prompt for dbWrite');
});

test('RisuNest risunestPatchConversation allows messageId: null without baseRevision, omits deprecated fields, and resolves shifted-index Undo via messageId', async () => {
  const seenRequests = [];
  const state = {
    messages: [
      { role: 'user', data: '첫째', chatId: 'msg-0' },
      { role: 'char', data: '둘째', chatId: 'msg-1' },
      { role: 'user', data: '셋째 (ID 없음)' },
    ],
    scriptstate: { $hp: 100 },
  };

  const api = {
    async getRuntimeInfo() { return { apiVersion: '3.0', app: { id: 'risunest' } }; },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getCharacter() {
      return {
        type: 'character',
        chaId: 'char-rn',
        name: 'NestChar',
        chats: [{ id: 'conv-rn', name: '대화', message: clone(state.messages), scriptstate: clone(state.scriptstate) }],
      };
    },
    async risunestReadConversationContext() {
      const vars = {};
      for (const [k, v] of Object.entries(state.scriptstate)) vars[k.replace(/^\$/, '')] = v;
      return {
        // Deliberately omit `revision` to verify messageId: null works without baseRevision
        characterId: 'char-rn',
        conversationId: 'conv-rn',
        messageCount: state.messages.length,
        chatVariables: vars,
        messages: { startIndex: 0, messages: clone(state.messages) },
      };
    },
    async risunestPatchConversation(req) {
      seenRequests.push(clone(req));
      for (const m of req.messages || []) {
        let target = state.messages[m.index];
        if (m.messageId && (!target || target.chatId !== m.messageId)) {
          const hits = state.messages.filter(x => x?.chatId === m.messageId);
          target = hits.length === 1 ? hits[0] : null;
        }
        if (!target) return { status: 'conflict', conflict: { target: 'message', reason: 'not-found', index: m.index } };
        Object.assign(target, clone(m.set));
      }
      for (const v of req.chatVariables || []) {
        if (v.value === null) delete state.scriptstate[`$${v.key}`];
        else state.scriptstate[`$${v.key}`] = v.value;
      }
      return { status: 'applied' };
    },
  };

  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);

  // 1. Patch message #2 (no chatId -> messageId: null) without revision/baseRevision
  const nullIdApply = await adapter.applyProposal({
    action: 'patch_risunest_conversation',
    conversationId: 'conv-rn',
    messages: [{ index: 2, set: { data: '셋째 수정됨' } }],
  }, null);
  assert.equal(nullIdApply.ok, true);
  assert.equal(state.messages[2].data, '셋째 수정됨');
  assert.equal(Object.hasOwn(seenRequests[0], 'baseRevision'), false, 'deprecated baseRevision must be omitted');
  assert.equal(Object.hasOwn(seenRequests[0].messages[0], 'expected'), false, 'deprecated expected must be omitted');
  assert.equal(seenRequests[0].messages[0].messageId, null);

  // 2. Patch message #1 (chatId: 'msg-1'), then delete message #0 so 'msg-1' shifts to index 0, then Undo!
  const shiftApply = await adapter.applyProposal({
    action: 'patch_risunest_conversation',
    conversationId: 'conv-rn',
    messages: [{ index: 1, set: { data: '둘째 수정됨' } }],
  }, null);
  assert.equal(state.messages[1].data, '둘째 수정됨');

  state.messages.shift(); // msg-0 removed; msg-1 is now at index 0!
  const shiftUndo = await adapter.undo(shiftApply.undoId);
  assert.equal(shiftUndo.ok, true);
  assert.equal(shiftUndo.conflicts.length, 0);
  assert.equal(state.messages[0].chatId, 'msg-1');
  assert.equal(state.messages[0].data, '둘째', 'Undo must locate shifted message via messageId and revert it');
  assert.equal(seenRequests.at(-1).messages[0].index, 0, 'inverse patch uses resolved shifted index');
  assert.equal(Object.hasOwn(seenRequests.at(-1).messages[0], 'expected'), false);

  // 3. Patch msg-1 again, then delete msg-1 completely -> Undo detects deletion conflict instead of clobbering another message
  const delApply = await adapter.applyProposal({
    action: 'patch_risunest_conversation',
    conversationId: 'conv-rn',
    messages: [{ index: 0, set: { data: '삭제될 수정' } }],
  }, null);
  state.messages.shift(); // msg-1 deleted; only '셋째 수정됨' remains at index 0
  await assert.rejects(
    () => adapter.undo(delApply.undoId),
    (err) => err?.code === 'UNDO_CONFLICT'
  );
  assert.equal(state.messages[0].data, '셋째 수정됨', 'remaining message must not be clobbered');
});

test('Upstream RisuAI Aurora theme config & readInlay created timestamp work cleanly', async () => {
  const { api, state } = makeDbWriteHost('RisuAI');
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(makeTitleDoc('RisuAI'));

  // Config skill matches Aurora theme requests
  const routed = selectSkills({ userInput: '오로라 테마로 바꿔 줘', context: { screen: 'chat', freeTalk: true } });
  assert.ok(routed.includes('config'), 'aurora/오로라 prompt activates config skill');

  // update_config sets theme: 'aurora' and reverts cleanly
  const apply = await adapter.applyProposal({
    action: 'update_config',
    changes: { theme: 'aurora' },
  }, null);
  assert.equal(apply.ok, true);
  assert.equal(state.db.theme, 'aurora');
  await adapter.undo(apply.undoId);
  assert.equal(state.db.theme, 'waifu');

  // inspect_assets exposes readInlay `created` timestamp
  const assetRes = await executeReadTool(adapter, { tool: 'inspect_assets', args: { checkInlays: ['inlay-1'] } });
  assert.equal(assetRes.ok, true);
  assert.equal(assetRes.result.inlayChecks[0].created, 1733500000000);
});

test('RisuBard data-inline-editing contenteditable element is detected as chat message edit', async () => {
  const makeNode = (tag, outer, { text = '', parent = null } = {}) => ({
    async nodeName() { return tag.toUpperCase(); },
    async getOuterHTML() { return outer; },
    async innerText() { return text; },
    async textContent() { return text; },
    async getParent() { return parent; },
    async getChildren() { return { async length() { return 0; }, async at() { return null; } }; },
    async getBoundingClientRect() { return { left: 10, top: 10, width: 300, height: 60 }; },
  });

  const mainNode = makeNode('main', '<main class="flex-1"></main>');
  const chatWrap = makeNode('div', '<div data-chat-index="2"></div>', { parent: mainNode });
  const editable = makeNode('div', '<div data-inline-editing="true" contenteditable="true">수정 중인 대사</div>', {
    text: '수정 중인 대사',
    parent: chatWrap,
  });

  const info = await inspectFocusedElement({
    async querySelector(sel) {
      if (sel.includes(':focus')) return editable;
      return null;
    },
  });
  assert.ok(info, 'inline editing element should be detected');
  assert.equal(info.screen, 'chat');
  assert.equal(info.targetKind, 'chat_message');
  assert.equal(info.messageIndex, 2);

  // Without ancestor data-chat-index, explicit data-inline-editing identifies chat screen and downgrades safely to freeTalk
  const standaloneEditable = makeNode('div', '<div data-inline-editing="true" contenteditable="true">인라인 편집</div>', {
    text: '인라인 편집',
    parent: mainNode,
  });
  const standaloneInfo = await inspectFocusedElement({
    async querySelector(sel) {
      if (sel.includes(':focus')) return standaloneEditable;
      return null;
    },
  });
  assert.ok(standaloneInfo);
  assert.equal(standaloneInfo.screen, 'chat');
  assert.equal(standaloneInfo.freeTalk, true);
});

test('RisuBard v1.1.5+ & RisuNest v1.6+ enable createInlay while HaejeokRisuai blocks it safely', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  for (const [flavor, content] of [['RisuBard', png], ['RisuNest', '<svg/>']]) {
    const { api } = makeDbWriteHost(flavor);
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor(makeTitleDoc(flavor));
    assert.equal(adapter.getCapabilities().createInlay, true, `${flavor} should enable createInlay`);
    const prev = await adapter.previewProposal({ action: 'register_asset', mode: 'inlay', name: 'ok', content }, null);
    assert.equal(prev.ok, true, `${flavor} should allow createInlay preview`);
  }
  const { api: hjApi } = makeDbWriteHost('HaejeokRisuai');
  const hjAdapter = new HostAdapter(hjApi);
  await hjAdapter.probeHostFlavor(makeTitleDoc('HaejeokRisuai'));
  assert.equal(hjAdapter.getCapabilities().createInlay, false);
  const hjPrev = await hjAdapter.previewProposal({ action: 'register_asset', mode: 'inlay', name: 'blocked', content: '<svg/>' }, null);
  assert.equal(hjPrev.ok, false);
  assert.match(hjPrev.error, /createInlay/);
});
