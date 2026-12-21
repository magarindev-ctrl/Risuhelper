import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStorage } from './helpers/boot-bundle.mjs';
import { createMockDocument } from './helpers/mock-document.mjs';
import { RisuHelperApp } from '../src/ui.js';
import { HostAdapter } from '../src/host-adapter.js';
import { enforceRequestCharBudget } from '../src/llm.js';
import { runAgentLoop } from '../src/agent-loop.js';
import {
  createEmptyStore,
  createConversation,
  upsertConversation,
  exportConversationStore,
  compactConversationMessages,
} from '../src/conversations.js';
import { deepEqual } from '../src/undo-journal.js';

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str ?? '')).length;
}

test('P1-1 (Review #31 obs): Staged module Lua rewrite succeeds across module reorder and earlier-module removal', async () => {
  const mkMod = (id, name, marker) => ({
    id,
    name,
    namespace: `ns_${id}`,
    description: `Desc ${name}`,
    lorebook: [],
    regex: [],
    trigger: [
      {
        type: 'start',
        effect: [
          {
            type: 'triggerlua',
            code: `-- ${marker} header\n` + Array.from({ length: 160 }, (_, i) => `local v_${marker}_${i} = ${i}`).join('\n'),
          },
        ],
      },
    ],
    assets: [],
  });

  for (const mode of ['swap', 'removeEarlier']) {
    const modules = [mkMod('A', 'ModA', 'ALPHA'), mkMod('B', 'ModB', 'BETA'), mkMod('C', 'ModC', 'GAMMA')];
    const initial = structuredClone(modules);
    const state = {
      chars: [{ chaId: 'CHAR_P1', name: 'CharP1', chatPage: 0, globalLore: [], chats: [{ id: 'CHAT_P1', name: 'Main', message: [] }] }],
      modules,
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => { if (patch.modules) state.modules = patch.modules; },
      setDatabaseLite: async (patch) => { if (patch.modules) state.modules = patch.modules; },
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacter: async () => state.chars[0],
      getChar: async () => state.chars[0],
      setCharacter: async (c) => { state.chars[0] = c; },
      getChat: async () => state.chars[0].chats[0],
      getCurrentChat: async () => state.chars[0].chats[0],
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;

    const targetIdx = mode === 'removeEarlier' ? 1 : 0;
    const expectedId = state.modules[targetIdx].id;
    const expectedMarker = expectedId === 'A' ? 'ALPHA' : 'BETA';
    const seenMarkers = [];
    let step = 0;

    const res = await runAgentLoop({
      adapter: app.adapter,
      initialMessages: [{ role: 'user', content: `Rewrite Mod${expectedId} Lua` }],
      pinnedCtx: {
        targetKind: 'general',
        requestBinding: { charIndex: 0, charId: 'CHAR_P1', chatIndex: 0, chatId: 'CHAT_P1' },
      },
      maxCalls: 6,
      enablePipeline: true,
      confirmLargePlan: false,
      callModel: async (_api, msgs) => {
        step++;
        if (step === 1) {
          return '```risuhelper-tool\n[{"tool":"list_items","args":{"kind":"module"}}]\n```';
        }
        if (step === 2) {
          if (mode === 'swap') {
            state.modules = [state.modules[1], state.modules[0], state.modules[2]];
          } else {
            state.modules.shift();
          }
          return '```risuhelper-plan\n' + JSON.stringify({
            mode: 'chunked_rewrite',
            goal: `Rewrite Mod${expectedId} Lua`,
            target: { kind: 'lua', scope: 'module', moduleIndex: targetIdx },
            step2Tasks: [],
            step3Estimate: 2,
            chunkSizeChars: 2000,
          }) + '\n```';
        }
        const m = String(msgs.at(-1)?.content || '').match(/v_(ALPHA|BETA|GAMMA)_/);
        if (m) seenMarkers.push(m[1]);
        return `<<<CHUNK>>>\n-- REVISED_${expectedId}_${step}\nreturn ${step}\n<<<END_CHUNK>>>`;
      },
    });

    assert.ok(seenMarkers.length > 0 && seenMarkers.every(m => m === expectedMarker), `P1-1 (${mode}): chunks must read ${expectedMarker}, got ${seenMarkers}`);
    assert.equal(res.previewedProposals.length, 1, `P1-1 (${mode}): must emit 1 proposal`);
    const entry = res.previewedProposals[0];
    assert.equal(entry.preview.ok, true, `P1-1 (${mode}): preview must succeed, got ${entry.preview.error}`);
    assert.equal(entry.preview.hostBinding?.moduleId, expectedId);

    const msg = { role: 'assistant', proposals: [] };
    app._applyLoopResultToMessage(msg, res);
    await app.applyProposalItem(msg.proposals[0], { skipDeleteConfirm: true });
    assert.equal(msg.proposals[0].applied, true, `P1-1 (${mode}): Apply must succeed`);

    const modifiedIds = state.modules
      .filter(m => m.trigger[0].effect[0].code.includes(`REVISED_${expectedId}`))
      .map(m => m.id);
    assert.deepEqual(modifiedIds, [expectedId], `P1-1 (${mode}): only ${expectedId} must be modified`);

    const undoRes = await app.adapter.undo(msg.proposals[0].undoId);
    assert.equal(undoRes.ok, true, `P1-1 (${mode}): Undo must succeed`);
    for (const mod of state.modules) {
      assert.ok(deepEqual(mod, initial.find(x => x.id === mod.id)), `P1-1 (${mode}): Undo must restore ${mod.id}`);
    }
    await app.destroy();
  }
});

test('P1-2 (M-01): Undo of newly added DB setting key clears it on standard hosts and reports conflict if host ignores undefined', async () => {
  // Case A: standard setDatabase host (Object.assign)
  {
    const db = { temperature: 50 };
    const api = {
      getDatabase: async () => structuredClone(db),
      setDatabase: async (patch) => { Object.assign(db, structuredClone(patch)); },
      requestPluginPermission: async () => true,
    };
    const adapter = new HostAdapter(api);
    adapter._dbWritePermission = true;

    const proposal = { action: 'update_config', changes: { maxResponse: 250 } };
    const preview = await adapter.previewProposal(proposal, { targetKind: 'general' });
    assert.equal(preview.ok, true);
    const applied = await adapter.applyProposal(proposal, preview.target, { hostBinding: preview.hostBinding });
    assert.equal(applied.ok, true);
    assert.equal(db.maxResponse, 250);

    const undone = await adapter.undo(applied.undoId);
    assert.equal(undone.ok, true);
    assert.equal(undone.reverted, 1);
    assert.equal(undone.conflicts.length, 0);
    assert.equal(db.maxResponse, undefined, 'M-01: newly added maxResponse must be cleared on Undo');
    assert.equal(db.temperature, 50);
  }

  // Case B: host whose setDatabase strips undefined keys (e.g. JSON transport)
  {
    const db = { temperature: 50 };
    const api = {
      getDatabase: async () => structuredClone(db),
      setDatabase: async (patch) => {
        for (const [k, v] of Object.entries(patch || {})) {
          if (v !== undefined) db[k] = structuredClone(v);
        }
      },
      requestPluginPermission: async () => true,
    };
    const adapter = new HostAdapter(api);
    adapter._dbWritePermission = true;

    const proposal = { action: 'update_config', changes: { maxResponse: 250 } };
    const preview = await adapter.previewProposal(proposal, { targetKind: 'general' });
    const applied = await adapter.applyProposal(proposal, preview.target, { hostBinding: preview.hostBinding });
    assert.equal(db.maxResponse, 250);

    await assert.rejects(
      () => adapter.undo(applied.undoId),
      (err) => err && err.code === 'UNDO_CONFLICT' && String(err.message).includes('maxResponse'),
      'M-01: must reject with UNDO_CONFLICT when host ignores undefined deletion'
    );
  }
});

test('P1-3 (M-02): Compaction advances compactedCount only by actually-included messages and never stalls on 1 huge message', async () => {
  // 20 messages total (keepRecent = 4 -> 16 candidates), each ~2,200 chars -> 28,000-char cap fits ~12 messages
  const msgs = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `MSG_${i}_` + '가'.repeat(2150),
  }));
  let seenPrompt = '';
  const res = await compactConversationMessages({
    api: {},
    callModel: async (_api, promptMsgs) => {
      seenPrompt = promptMsgs[1].content;
      return '## 대화 목표 및 배경\n요약 완료';
    },
    messages: msgs,
    compactedCount: 0,
    keepRecent: 4,
    title: 'Long Chat',
  });

  assert.equal(res.ok, true);
  assert.ok(res.compactedCount > 0 && res.compactedCount < 16, `M-02: expected partial compactedCount < 16, got ${res.compactedCount}`);
  assert.equal(res.newlyCompactedCount, res.compactedCount);
  assert.equal(res.hasMoreToCompact, true);
  // Every message index from res.compactedCount..15 was NOT included in the prompt
  assert.ok(seenPrompt.includes(`MSG_${res.compactedCount - 1}_`), 'Last compacted message must be in prompt');
  assert.ok(!seenPrompt.includes(`MSG_${res.compactedCount}_`), 'First uncompacted message must NOT be marked compacted');

  // Second pass compacts the remaining messages cleanly up to 16
  const res2 = await compactConversationMessages({
    api: {},
    callModel: async () => '## 대화 목표 및 배경\n2차 요약 완료',
    messages: msgs,
    compactedCount: res.compactedCount,
    keepRecent: 4,
    title: 'Long Chat',
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.compactedCount, 16, 'Second pass must finish remaining candidates up to 16');

  // Single oversized message (> 28,000 chars) still makes forward progress by 1
  const hugeMsgs = [
    { role: 'user', content: 'HUGE_' + 'A'.repeat(40000) },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'next' },
  ];
  const resHuge = await compactConversationMessages({
    api: {},
    callModel: async () => '## 대화 목표 및 배경\n단일 대형 요약',
    messages: hugeMsgs,
    compactedCount: 0,
    keepRecent: 2,
  });
  assert.equal(resHuge.ok, true);
  assert.equal(resHuge.compactedCount, 1, 'Oversized first message must still advance compactedCount by 1');
});

test('P1-4 (M-03): enforceRequestCharBudget strictly enforces total request char ceiling across prompt + attachments', () => {
  const sys = {
    role: 'system',
    content: 'System context ' + 'S'.repeat(8000) + '\n[수정·생성 제안 프로토콜]\nprotocol rules',
  };

  // Case 1: 120,000 budget with 80,000 user prompt + 70,000 inline attachment -> strictly <= 120,000, preserving user prompt
  const attachBlock = '\n\n⚠️ [사용자 첨부 파일 — 참고 자료 전용]\n[첨부 파일 1/1 — big.txt]\n```\n' + 'F'.repeat(70000) + '\n```';
  const userWithAttach = {
    role: 'user',
    content: 'USER_PROMPT_START ' + 'U'.repeat(79900) + ' USER_PROMPT_END' + attachBlock,
  };
  const r1 = enforceRequestCharBudget([sys, userWithAttach], 120000);
  assert.equal(r1.trimmed, true);
  assert.ok(r1.finalChars <= 120000, `M-03 case 1: finalChars ${r1.finalChars} exceeded 120,000`);
  assert.ok(r1.messages[1].content.includes('USER_PROMPT_START'), 'User prompt head must survive when attachment is trimmed first');
  assert.ok(r1.messages[1].content.includes('USER_PROMPT_END'), 'User prompt end must survive when attachment is trimmed first');

  // Case 2: 48,000 budget with 70,000 user prompt -> strictly <= 48,000
  const hugeUser = { role: 'user', content: 'HEAD_MARKER ' + 'X'.repeat(70000) + ' TAIL_MARKER' };
  const r2 = enforceRequestCharBudget([sys, hugeUser], 48000);
  assert.equal(r2.trimmed, true);
  assert.ok(r2.finalChars <= 48000, `M-03 case 2: finalChars ${r2.finalChars} exceeded 48,000`);
  assert.ok(r2.messages[1].content.includes('HEAD_MARKER'));
  assert.ok(r2.messages[1].content.includes('TAIL_MARKER'));
});

test('P1-5 (M-04): Single-conversation byte cap enforcement, storage-failure toast, and UTF-8 byte Undo limits', async () => {
  // 5a: Single oversized conversation strictly capped <= maxBytes
  let store = createEmptyStore();
  const bigMessages = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Turn ${i}: ` + '한글메시지'.repeat(2000), // ~30KB UTF-8 each -> ~1.2MB total
  }));
  const conv = createConversation({ id: 'conv-huge', title: 'Huge', messages: bigMessages });
  store = upsertConversation(store, conv);
  const capBytes = 120000;
  const exported = exportConversationStore(store, capBytes);
  assert.ok(utf8Bytes(exported) <= capBytes, `M-04: exported store ${utf8Bytes(exported)}B exceeded cap ${capBytes}B`);
  const parsed = JSON.parse(exported);
  assert.equal(parsed.conversations.length, 1);
  assert.ok(parsed.conversations[0].messages.length >= 1, 'Latest message must be retained');

  // 5b: pluginStorage.setItem failures surface visible toast & lastStorageError
  const toasts = [];
  const failingApi = {
    pluginStorage: {
      getItem: async () => null,
      setItem: async () => { throw new Error('QuotaExceededError'); },
    },
    getCurrentCharacterIndex: async () => 0,
    getCharacter: async () => null,
    getPlugins: async () => [],
  };
  const app = new RisuHelperApp(failingApi, createMockDocument());
  app.showToast = (m) => { toasts.push(m); };
  await app.saveSettings();
  await app.flushUndoState();
  await app.flushConversations();
  assert.equal(toasts.length, 3, `M-04: expected 3 storage failure toasts, got ${toasts.length}`);
  assert.ok(toasts.every(t => t.includes('QuotaExceededError')));
  assert.equal(app.lastStorageError.kind, '대화 기록');
  await app.destroy();

  // 5c: Undo journal uses UTF-8 byte length (3 bytes per Korean char)
  const adapter = new HostAdapter({});
  adapter.maxUndoBytes = 6000;
  // Each Korean record has 1,000 Korean chars = ~3,000+ UTF-8 bytes (only ~1,050 UTF-16 length!)
  adapter._recordChange({ type: 'char', charIndex: 0 }, [{ op: 'set', path: ['desc'], old: '가'.repeat(1000), value: '나'.repeat(1000) }], '한글1');
  const firstSize = adapter.undoStack[0].size;
  assert.ok(firstSize >= 6000, `M-04: UTF-8 byte size of 2,000 Korean chars must be >= 6000, got ${firstSize}`);
  adapter._recordChange({ type: 'char', charIndex: 0 }, [{ op: 'set', path: ['desc'], old: '다'.repeat(1000), value: '라'.repeat(1000) }], '한글2');
  assert.equal(adapter.undoStack.length, 1, 'M-04: UTF-8 byte cap must evict oldest record when 2 Korean records exceed 6000B');
  assert.equal(adapter.undoStack[0].label, '한글2');
});

test('P1-6 (M-05): update_theme rolls back earlier host API mutations when a later step fails', async () => {
  // Case A: colorScheme succeeds, textTheme throws -> colorScheme is cleanly rolled back and 0 Undo records remain
  {
    const themeState = {
      colorSchemeName: 'default',
      colorScheme: { type: 'dark', bgcolor: '#111111' },
      textTheme: 'standard',
      customTextTheme: { FontColorStandard: '#ffffff' },
    };
    const api = {
      getDatabase: async () => ({ colorSchemeName: themeState.colorSchemeName, textTheme: themeState.textTheme }),
      getColorScheme: async () => ({ scheme: structuredClone(themeState.colorScheme) }),
      getTextTheme: async () => ({ theme: structuredClone(themeState.customTextTheme) }),
      changeColorScheme: async (name) => { themeState.colorSchemeName = name; },
      setColorScheme: async (s) => { themeState.colorScheme = structuredClone(s); },
      changeTextTheme: async () => { throw new Error('TextTheme host error'); },
      setCustomTextTheme: async (t) => { themeState.customTextTheme = structuredClone(t); },
      requestPluginPermission: async () => true,
    };
    const adapter = new HostAdapter(api);
    adapter._dbWritePermission = true;
    adapter._capabilities = { ...(adapter._capabilities || {}), colorScheme: true, textTheme: true };

    const prop = { action: 'update_theme', colorSchemeName: 'dark', textThemeName: 'highcontrast' };
    const preview = await adapter.previewProposal(prop, { targetKind: 'general' });
    assert.equal(preview.ok, true);

    await assert.rejects(
      () => adapter.applyProposal(prop, preview.target, { hostBinding: preview.hostBinding }),
      /원복했습니다/
    );
    assert.equal(themeState.colorSchemeName, 'default', 'M-05: colorSchemeName must be rolled back to default');
    assert.equal(adapter.undoStack.length, 0, 'M-05: clean rollback must leave 0 undo records');
  }

  // Case B: rollback itself fails -> partial Undo record is preserved and attached to error
  {
    let colorCalls = 0;
    const themeState = { colorSchemeName: 'default', textTheme: 'standard' };
    const api = {
      getDatabase: async () => ({ colorSchemeName: themeState.colorSchemeName, textTheme: themeState.textTheme }),
      getColorScheme: async () => ({ scheme: { type: 'dark', bgcolor: '#111111' } }),
      getTextTheme: async () => ({ theme: { FontColorStandard: '#ffffff' } }),
      changeColorScheme: async (name) => {
        colorCalls++;
        if (colorCalls === 2) throw new Error('Rollback unavailable');
        themeState.colorSchemeName = name;
      },
      changeTextTheme: async () => { throw new Error('TextTheme write failed'); },
      requestPluginPermission: async () => true,
    };
    const adapter = new HostAdapter(api);
    adapter._dbWritePermission = true;
    adapter._capabilities = { ...(adapter._capabilities || {}), colorScheme: true, textTheme: true };

    const prop = { action: 'update_theme', colorSchemeName: 'dark', textThemeName: 'highcontrast' };
    const preview = await adapter.previewProposal(prop, { targetKind: 'general' });

    let caught = null;
    try {
      await adapter.applyProposal(prop, preview.target, { hostBinding: preview.hostBinding });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, 'Must throw on partial failure');
    assert.equal(caught.partialApplied, true);
    assert.ok(caught.undoId, 'Must attach partial undoId when rollback fails');
    assert.equal(adapter.undoStack.length, 1);
  }
});

test('P1-7 (L-03): Two-tier fallback tracks actual attemptsUsed separately from callsUsed and renders in UI badge', async () => {
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCharacter: async () => null,
    getPlugins: async () => [],
    pluginStorage: createMemoryStorage(),
  };
  const app = new RisuHelperApp(api, createMockDocument());
  const modesCalled = [];
  const res = await runAgentLoop({
    api,
    adapter: app.adapter,
    initialMessages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '간단한 질문입니다.' },
    ],
    modelOptions: { mode: 'model' },
    discoveryModelOptions: { mode: 'submodel' },
    maxCalls: 3,
    callModel: async (_api, _msgs, opts) => {
      modesCalled.push(opts.mode);
      if (opts.mode === 'submodel') throw new Error('submodel not configured');
      return '메인 모델로 정상 응답했습니다.';
    },
  });

  assert.deepEqual(modesCalled, ['submodel', 'model']);
  assert.equal(res.callsUsed, 1);
  assert.equal(res.attemptsUsed, 2, 'L-03: attemptsUsed must reflect both failed submodel and succeeded main model attempts');
  assert.ok(res.twoTier?.fallbackReason);

  const msg = { role: 'assistant', proposals: [] };
  app._applyLoopResultToMessage(msg, res);
  assert.equal(msg.loopMeta.attemptsUsed, 2);
  app.messages = [msg];
  app.render();
  const bodyText = JSON.stringify(app.doc.body);
  assert.ok(bodyText.includes('시도 2회'), 'L-03: UI badge must display actual attempt count when attemptsUsed > callsUsed');
  await app.destroy();
});

test('P1-8 (P1 Review #1 regressions): H1 pruned previewDeferred, H2 full theme preset rollback & missing getter, M1 own-undefined DB Undo, M2 prompt-over-attachment budget, M3 continueOutput ceiling, M4 focused+discovery Lua, and Lows', async () => {
  const { createE2eState, createSimulatedForkApi } = await import('../tools/e2e/hosts.mjs');
  const { deserializeMessageFromStorage } = await import('../src/conversations.js');

  const makeSim = (runLLMModel = async () => ({ type: 'success', result: 'ok' })) => {
    const state = createE2eState();
    const api = createSimulatedForkApi('risuai', state, {
      storage: createMemoryStorage(),
      registeredButtons: [],
      onUnloadRef: {},
      runLLMModel,
    });
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, db: state.db };
  };

  // H1: Oversized conversation pruning sets preview.previewDeferred = true and preserves full executable proposal.code
  {
    const { app, ad, state } = makeSim();
    const luaCode = '-- story event handler\n' + 'local x = "story"\n'.repeat(70) + 'return "END"';
    state.db.modules = [{ id: 'A', name: 'ModA', lorebook: [], assets: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'return 1' }] }] }];
    const proposal = { action: 'update_lua', scope: 'module', moduleIndex: 0, code: luaCode };
    const pre = await ad.previewProposal(proposal, { targetKind: 'general', itemsShownFull: ['lua:module:0'] });
    assert.equal(pre.ok, true);
    const props = [{ proposal, preview: pre, pinnedTarget: pre.target, hostBinding: pre.hostBinding }];
    const messages = Array.from({ length: 80 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: '한국어 시나리오 번역문입니다. '.repeat(1250),
    }));
    messages.push({ role: 'user', content: 'edit' }, { role: 'assistant', content: 'done', proposals: props });
    const store = upsertConversation(createEmptyStore(), createConversation({ messages }));
    const exported = exportConversationStore(store);
    assert.ok(utf8Bytes(exported) <= 4000000);
    const reloadedConv = JSON.parse(exported).conversations[0];
    const reloadedItem = deserializeMessageFromStorage(reloadedConv.messages.at(-1)).proposals[0];
    assert.equal(reloadedItem.preview.previewDeferred, true, 'H1: preview.previewDeferred must be set on preview object');
    assert.equal(reloadedItem.proposal.code.length, luaCode.length, 'H1: executable proposal.code must never be truncated');
    const resolved = await app._resolveProposalFullText(reloadedItem, { allowLivePreview: false });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.text.length, luaCode.length, 'H1: full text resolution must return full untruncated Lua code');
    await app.destroy();
  }

  // H2: Custom color rollback restores named preset (`default`, not `custom`), and failed initial getter reports incomplete rollback with Undo
  {
    // Custom color followed by textTheme failure -> must restore BOTH colors AND colorSchemeName === 'default'
    const { api, ad, db, app, state } = makeSim();
    const origBg = state.hostMeta.colorScheme.scheme.bgcolor;
    api.changeTextTheme = async () => { throw new Error('text failed'); };
    const p = { action: 'update_theme', colorScheme: { bgcolor: '#220044' }, textThemeName: 'highcontrast' };
    const pre = await ad.previewProposal(p, { targetKind: 'general' });
    await assert.rejects(() => ad.applyProposal(p, pre.target, { hostBinding: pre.hostBinding }), /원복했습니다/);
    assert.equal(db.colorSchemeName, 'default', 'H2: preset name must be restored from custom back to default');
    assert.equal(state.hostMeta.colorScheme.scheme.bgcolor, origBg);
    assert.equal(ad.undoStack.length, 0);
    await app.destroy();
  }
  {
    // Initial getColorScheme fails -> rollback cannot prove restoration -> must report partialApplied with NO dead undoId
    const { api, ad, app } = makeSim();
    api.getColorScheme = async () => { throw new Error('read unavailable'); };
    api.changeTextTheme = async () => { throw new Error('text failed'); };
    const p = { action: 'update_theme', colorScheme: { bgcolor: '#220044' }, textThemeName: 'highcontrast' };
    const pre = await ad.previewProposal(p, { targetKind: 'general' });
    let err = null;
    try { await ad.applyProposal(p, pre.target, { hostBinding: pre.hostBinding }); } catch (e) { err = e; }
    assert.ok(err && err.partialApplied === true && err.undoId === null, 'H2: unavailable pre-change state must report partialApplied without creating an un-executable dead Undo record');
    assert.equal(ad.undoStack.length, 0);
    await app.destroy();
  }

  // M1: Host returning own `undefined` property on getDatabase + stripping `undefined` on setDatabase must detect failed Undo
  {
    const db = { temperature: 50 };
    const api = {
      getDatabase: async (keys) => {
        const out = {};
        for (const k of keys || ['temperature', 'maxResponse']) out[k] = db[k]; // own undefined for absent keys!
        return out;
      },
      setDatabase: async (patch) => {
        Object.assign(db, JSON.parse(JSON.stringify(patch))); // strips undefined!
      },
      requestPluginPermission: async () => true,
    };
    const ad = new HostAdapter(api);
    ad._dbWritePermission = true;
    const prop = { action: 'update_config', changes: { maxResponse: 250 } };
    const pre = await ad.previewProposal(prop, { targetKind: 'general' });
    const appRes = await ad.applyProposal(prop, pre.target, { hostBinding: pre.hostBinding });
    assert.equal(db.maxResponse, 250);
    await assert.rejects(
      () => ad.undo(appRes.undoId),
      (e) => e && e.code === 'UNDO_CONFLICT' && String(e.message).includes('maxResponse'),
      'M1: own-undefined key reverted against JSON-stripping setDatabase must reject with UNDO_CONFLICT'
    );
  }

  // M2: Request budgeting keeps complete user prompt intact and drops/trims attachment when prompt fits within userBudget
  {
    const sys = { role: 'system', content: 'S'.repeat(4200) };
    const promptBody = 'USER_START ' + 'P'.repeat(43500) + ' FINAL_USER_INSTRUCTION';
    const attachBlock = '\n\n⚠️ [사용자 첨부 파일 — 참고 자료 전용]\n' + 'A'.repeat(44000);
    const r = enforceRequestCharBudget([sys, { role: 'user', content: promptBody + attachBlock }], 48000);
    assert.ok(r.finalChars <= 48000, `M2: finalChars ${r.finalChars} > 48000`);
    assert.ok(r.messages[1].content.includes('FINAL_USER_INSTRUCTION'), 'M2: user final instruction must survive when prompt fits');
    assert.ok(!r.messages[1].content.includes('A'.repeat(500)), 'M2: oversized attachment must be dropped rather than truncating user prompt');
  }

  // M3 + Low #1: continueAssistantOutput strictly obeys maxRequestChars ceiling and preserves attemptsUsed
  {
    for (const limit of [48000, 80000, 120000]) {
      let outgoingChars = 0;
      const { api, app } = makeSim(async ({ messages }) => {
        outgoingChars = messages.reduce((s, x) => s + String(x?.content || '').length, 0);
        return { type: 'success', result: ' continued_tail' };
      });
      app.settings.maxRequestChars = limit;
      app.settings.maxContentChars = 24000;
      const before = 'Please analyze Lua.\n' + 'local test_line=10\n'.repeat(5000) + ' END_USER';
      const msg = {
        role: 'assistant',
        content: 'some content\n'.repeat(2000),
        rawText: 'some content\n'.repeat(2000),
        proposals: [],
        loopMeta: { callsUsed: 1, attemptsUsed: 2, maxCalls: 6 },
      };
      app.messages = [{ role: 'user', content: before }, msg];
      await app.continueAssistantOutput(msg);
      assert.ok(outgoingChars > 0 && outgoingChars <= limit, `M3 (${limit}): outgoing ${outgoingChars} exceeded ${limit}`);
      assert.equal(msg.loopMeta.callsUsed, 2);
      assert.equal(msg.loopMeta.attemptsUsed, 3, 'Low #1: manual continue must preserve prior attemptsUsed + 1');
      await app.destroy();
    }
  }

  // M4: Staged module Lua relocation succeeds even when BOTH requestBinding (focused/open) AND list_items discovery are present
  {
    const mkMod = (id, name, marker) => ({
      id,
      name,
      namespace: `ns_${id}`,
      description: `Desc ${name}`,
      lorebook: [],
      regex: [],
      trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: `-- ${marker}\n` + Array.from({ length: 160 }, (_, i) => `local v_${marker}_${i} = ${i}`).join('\n') }] }],
      assets: [],
    });
    const modules = [mkMod('A', 'ModA', 'ALPHA'), mkMod('B', 'ModB', 'BETA'), mkMod('C', 'ModC', 'GAMMA')];
    const state = {
      chars: [{ chaId: 'CHAR_M4', name: 'CharM4', chatPage: 0, globalLore: [], chats: [{ id: 'CHAT_M4', name: 'Main', message: [] }] }],
      modules,
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => { if (patch.modules) state.modules = patch.modules; },
      setDatabaseLite: async (patch) => { if (patch.modules) state.modules = patch.modules; },
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacter: async () => state.chars[0],
      getChar: async () => state.chars[0],
      setCharacter: async (c) => { state.chars[0] = c; },
      getChat: async () => state.chars[0].chats[0],
      getCurrentChat: async () => state.chars[0].chats[0],
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;
    let step = 0;
    const res = await runAgentLoop({
      adapter: app.adapter,
      initialMessages: [{ role: 'user', content: 'Rewrite ModA Lua' }],
      pinnedCtx: {
        targetKind: 'module_lua',
        moduleIndex: 0,
        requestBinding: { charIndex: 0, charId: 'CHAR_M4', chatIndex: 0, chatId: 'CHAT_M4', moduleIndex: 0, moduleId: 'A' },
      },
      maxCalls: 6,
      enablePipeline: true,
      confirmLargePlan: false,
      callModel: async () => {
        step++;
        if (step === 1) return '```risuhelper-tool\n[{"tool":"list_items","args":{"kind":"module"}}]\n```';
        if (step === 2) {
          state.modules = [state.modules[1], state.modules[0], state.modules[2]]; // Swap A & B!
          return '```risuhelper-plan\n' + JSON.stringify({
            mode: 'chunked_rewrite',
            goal: 'Rewrite ModA Lua',
            target: { kind: 'lua', scope: 'module', moduleIndex: 0 },
            step2Tasks: [],
            step3Estimate: 2,
            chunkSizeChars: 2000,
          }) + '\n```';
        }
        return `<<<CHUNK>>>\n-- REVISED_M4_${step}\nreturn ${step}\n<<<END_CHUNK>>>`;
      },
    });
    assert.equal(res.previewedProposals.length, 1, 'M4: focused + discovery staged Lua after swap must succeed');
    assert.equal(res.previewedProposals[0].preview.ok, true, `M4: preview must succeed, got ${res.previewedProposals[0].preview.error}`);
    assert.equal(res.previewedProposals[0].preview.hostBinding?.moduleId, 'A');
    await app.destroy();
  }

  // Low #2: Local fallback compaction summary preserves newly compacted items even when existingSummary is already ~3,000 chars
  {
    const longExisting = '## 기존 요약\n' + '기존내용 '.repeat(590); // ~2,960 chars
    const res = await compactConversationMessages({
      api: {},
      callModel: async () => { throw new Error('model offline'); },
      messages: [
        { role: 'user', content: 'NEW_COMPACT_FACT_XYZ' },
        { role: 'assistant', content: 'recent' },
      ],
      compactedCount: 0,
      keepRecent: 1,
      existingSummary: longExisting,
    });
    assert.equal(res.ok, true);
    assert.equal(res.usedFallback, true);
    assert.ok(res.summary.includes('NEW_COMPACT_FACT_XYZ'), 'Low #2: fallback summary must retain newly compacted fact');
    assert.ok(res.summary.length <= 3000);
  }
});

test('P1-9 (P1 Review #2 regressions): H1 deferred partial-edit & unrelated-target editor sync + Undo, H2 preset rollback retry via Undo, Low multi-entry fallback cursor', async () => {
  const { createE2eState, createSimulatedForkApi } = await import('../tools/e2e/hosts.mjs');

  const makeSim = () => {
    const state = createE2eState();
    const api = createSimulatedForkApi('risuai', state, {
      storage: createMemoryStorage(),
      registeredButtons: [],
      onUnloadRef: {},
      runLLMModel: async () => ({ type: 'success', result: 'ok' }),
    });
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, db: state.db };
  };

  // H1: Deferred partial-edit Lua proposal in free-talk AND with unrelated manualTarget char_field syncs full committed Lua on Apply & Undo
  for (const ctxMode of ['general', 'char_field']) {
    const { app, ad, state } = makeSim();
    const luaCode = '-- story event handler\n' + 'local x = "story"\n'.repeat(70) + 'return "END"';
    const original = luaCode.replace('END', 'OLD');
    state.db.modules = [{ id: 'A', name: 'ModA', lorebook: [], assets: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: original }] }] }];
    const proposal = { action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'return "OLD"', after: 'return "END"' }] };
    const pre = await ad.previewProposal(proposal, { targetKind: 'general', itemsShownFull: ['lua:module:0'] });
    assert.equal(pre.ok, true);
    const props = [{ proposal, preview: pre, pinnedTarget: pre.target, hostBinding: pre.hostBinding }];
    const messages = Array.from({ length: 80 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: '한국어 시나리오 번역문입니다. '.repeat(1250),
    }));
    messages.push({ role: 'user', content: 'edit' }, { role: 'assistant', content: 'done', proposals: props });
    const exported = exportConversationStore(upsertConversation(createEmptyStore(), createConversation({ messages })));
    app._hydrateConversationRecord(JSON.parse(exported).conversations[0]);
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.previewDeferred, true);

    const syncedTexts = [];
    app.settings.autoFillModuleEditor = true;
    app.tracker.enabled = true;
    app.tracker.syncModuleEditorDom = async ({ text }) => {
      syncedTexts.push(text);
      return { ok: true, message: 'synced' };
    };
    app.detectedContext = { screen: 'module', targetKind: 'general', freeTalk: true, moduleDomHints: { name: 'ModA' } };
    if (ctxMode === 'char_field') {
      app.manualTarget = { screen: 'character', targetKind: 'char_field', fieldKey: 'desc' };
    }

    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(syncedTexts[0], luaCode, `H1 (${ctxMode}): Apply editor sync must receive exact committed Lua code (${luaCode.length} chars)`);

    app.askConfirm = async () => true;
    await app.undoProposalItem(item);
    assert.equal(syncedTexts[1], original, `H1 (${ctxMode}): Undo editor sync must restore exact original Lua code`);
    await app.destroy();
  }

  // H2: Custom color values roll back cleanly while preset restoration fails once -> Undo retries ONLY preset without UNDO_CONFLICT
  {
    const { api, ad, db, app, state } = makeSim();
    const origBg = state.hostMeta.colorScheme.scheme.bgcolor;
    let presetCalls = 0;
    const origChangeColor = api.changeColorScheme;
    api.changeColorScheme = async (name) => {
      presetCalls++;
      if (presetCalls === 1) throw new Error('preset transiently unavailable');
      return origChangeColor(name);
    };
    api.changeTextTheme = async () => { throw new Error('text failed'); };

    const p = { action: 'update_theme', colorScheme: { bgcolor: '#220044' }, textThemeName: 'highcontrast' };
    const pre = await ad.previewProposal(p, { targetKind: 'general' });
    let caught = null;
    try { await ad.applyProposal(p, pre.target, { hostBinding: pre.hostBinding }); } catch (e) { caught = e; }
    assert.ok(caught && caught.partialApplied === true && caught.undoId, 'H2: transient preset rollback failure must keep recoverable undoId');
    assert.equal(state.hostMeta.colorScheme.scheme.bgcolor, origBg, 'H2: custom colors already restored');
    assert.equal(db.colorSchemeName, 'custom', 'H2: preset still custom before retry');

    const undoRes = await ad.undo(caught.undoId);
    assert.equal(undoRes.ok, true, 'H2: retrying Undo after preset API recovers must succeed without UNDO_CONFLICT');
    assert.equal(undoRes.reverted, 1);
    assert.equal(db.colorSchemeName, 'default', 'H2: preset must be restored back to default');
    await app.destroy();
  }

  // Low: Fallback compaction with 13 long messages and existingSummary near 3,000 chars advances cursor ONLY through represented messages
  {
    const msgs = Array.from({ length: 17 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `MSG_${i}_ ` + '가'.repeat(2050),
    }));
    const r = await compactConversationMessages({
      api: {},
      callModel: async () => { throw new Error('offline'); },
      existingSummary: '이전 요약입니다. '.repeat(295),
      messages: msgs,
      compactedCount: 0,
      keepRecent: 4,
    });
    assert.equal(r.ok, true);
    assert.equal(r.usedFallback, true);
    assert.ok(r.compactedCount >= 1 && r.compactedCount <= 13);
    assert.ok(r.summary.includes(`MSG_${r.compactedCount - 1}_`), 'Low: every message up to compactedCount must be represented in fallback summary');
    if (r.compactedCount < 13) {
      assert.equal(r.hasMoreToCompact, true, 'Low: unrepresented messages must remain pending for next pass');
    }
  }
});

test('P1-10 (Review #3 regressions): module editor sync protects deleted/reordered entries and custom->preset theme Undo/rollback restores custom values', async () => {
  const { createE2eState, createSimulatedForkApi } = await import('../tools/e2e/hosts.mjs');
  const { parseOpeningTagAttrs } = await import('../src/focus-detector.js');
  const makeSim = () => {
    const state = createE2eState();
    const api = createSimulatedForkApi('risuai', state, {
      storage: createMemoryStorage(),
      registeredButtons: [],
      onUnloadRef: {},
      runLLMModel: async () => ({ type: 'success', result: 'ok' }),
    });
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, db: state.db };
  };
  const makeSyncNode = ({ tag, outerHtml = '', text = '', className = '', children = [] }) => {
    const resolvedOuter = outerHtml || `<${tag.toLowerCase()}${className ? ` class="${className}"` : ''}></${tag.toLowerCase()}>`;
    const node = {
      _tag: tag.toLowerCase(),
      _outerHtml: resolvedOuter,
      _className: className,
      _text: text,
      _parent: null,
      _children: children,
      async getOuterHTML() { return node._outerHtml; },
      async nodeName() { return tag.toUpperCase(); },
      async textContent() { return node._text; },
      async innerText() { return node._text; },
      async setTextContent(v) { node._text = String(v); },
      async focus() {},
      async getClassName() { return node._className; },
      async getParent() { return node._parent; },
      async querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const walk = (cur) => {
          for (const c of cur._children) {
            const attrs = parseOpeningTagAttrs(c._outerHtml);
            const hit = parts.some(p => {
              if (p === 'h2') return c._tag === 'h2';
              if (p === '[role="tab"]') return attrs.role === 'tab';
              if (p === '[role="tab"][aria-selected="true"]') return attrs.role === 'tab' && attrs['aria-selected'] === 'true';
              if (p === '[data-risu-idx]') return attrs['data-risu-idx'] !== undefined;
              if (p === '[contenteditable="true"]') return attrs.contenteditable === 'true';
              if (p === '[contenteditable=""]') return attrs.contenteditable === '';
              return false;
            });
            if (hit) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return { async length() { return out.length; }, async at(i) { return out[i] || null; } };
      },
      async querySelector(sel) {
        const list = await node.querySelectorAll(sel);
        return (await list.length()) > 0 ? await list.at(0) : null;
      },
    };
    for (const c of children) c._parent = node;
    return node;
  };
  const walkUi = (n) => [n, ...(n?.children || []).flatMap(walkUi)];

  // H1: delete_lorebook, delete_regex, reordered update_lorebook, reordered upsert_regex must NEVER fill B's text into A's editor
  for (const action of ['delete_lorebook', 'update_lorebook', 'delete_regex', 'upsert_regex']) {
    const { app, ad, db } = makeSim();
    const isRegex = action.endsWith('regex');
    const tab = isRegex ? '정규식 스크립트' : '로어북';
    const kind = isRegex ? 'module_regex' : 'module_lorebook';
    const listKey = isRegex ? 'regex' : 'lorebook';
    const entryA = { id: 'entryA', key: 'aa', comment: 'Alpha', content: 'Text A', in: 'alpha', out: 'Text A', type: 'editoutput' };
    const entryB = { id: 'entryB', key: 'bb', comment: 'Beta', content: 'Text B', in: 'beta', out: 'Text B', type: 'editoutput' };
    db.modules = [{ id: 'A', name: 'ModA', lorebook: [], assets: [], regex: [], trigger: [], [listKey]: [entryA, entryB] }];

    const proposal = {
      action,
      scope: 'module',
      moduleIndex: 0,
      ...(isRegex ? { regexIndex: 0 } : { loreIndex: 0 }),
      ...(action.startsWith('delete') ? {} : isRegex ? { out: 'New A' } : { content: 'New A' }),
    };
    const pre = await ad.previewProposal(proposal, { targetKind: 'general' });
    assert.equal(pre.ok, true, `H1 (${action}): preview must succeed`);
    const item = { proposal, preview: pre, pinnedTarget: pre.target, hostBinding: pre.hostBinding };

    app.settings.autoFillModuleEditor = true;
    app.tracker.enabled = true;
    app.askConfirm = async () => true;
    const editor = makeSyncNode({ tag: 'div', outerHtml: '<div contenteditable="true"></div>', text: 'Text A' });
    const tabBtn = makeSyncNode({ tag: 'button', outerHtml: `<button role="tab" aria-selected="true">${tab}</button>`, text: tab });
    app.tracker.rootDoc = makeSyncNode({
      tag: 'html',
      children: [
        makeSyncNode({
          tag: 'div',
          children: [
            makeSyncNode({ tag: 'h2', text: '모듈 수정' }),
            tabBtn,
            makeSyncNode({ tag: 'div', outerHtml: '<div data-risu-idx="0"></div>', children: [editor] }),
          ],
        }),
      ],
    });
    app.detectedContext = { screen: 'module', targetKind: kind, moduleIndex: 0, fieldKey: isRegex ? 'out' : 'content', loreIndex: 0, regexIndex: 0, moduleDomHints: { tab: listKey, name: 'ModA' } };

    if (!action.startsWith('delete')) {
      db.modules[0][listKey].reverse();
    }
    await app.applyProposalItem(item);
    assert.equal(item.applied, true, `H1 (${action}): DB apply must succeed`);
    assert.equal(item.moduleDomSynced, false, `H1 (${action}): DOM sync must be skipped`);
    assert.equal(editor._text, 'Text A', `H1 (${action}): A's editor must NEVER be overwritten with B's text`);

    const card = app.renderProposalCard(item);
    const refillBtn = walkUi(card).find(x => x?.textContent?.includes('입력칸에 채우기') && x.listeners?.get('click'));
    if (action.startsWith('delete')) {
      assert.equal(refillBtn, undefined, `H1 (${action}): deletion card must NOT render manual refill button`);
    } else if (refillBtn) {
      await refillBtn.listeners.get('click')[0]();
      assert.equal(editor._text, 'Text A', `H1 (${action}): manual refill after reorder must NOT overwrite A's editor with B's text`);
    }
    app.tracker.rootDoc = null;
    await app.destroy();
  }

  // H1 positive + post-apply reorder guard: unmoved update syncs New A cleanly, then post-apply reorder blocks manual refill
  {
    const { app, ad, db } = makeSim();
    const entryA = { id: 'entryA', key: 'aa', comment: 'Alpha', content: 'Text A' };
    const entryB = { id: 'entryB', key: 'bb', comment: 'Beta', content: 'Text B' };
    db.modules = [{ id: 'A', name: 'ModA', lorebook: [entryA, entryB], assets: [], regex: [], trigger: [] }];
    const proposal = { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'New A' };
    const pre = await ad.previewProposal(proposal, { targetKind: 'general' });
    const item = { proposal, preview: pre, pinnedTarget: pre.target, hostBinding: pre.hostBinding };
    app.settings.autoFillModuleEditor = true;
    app.tracker.enabled = true;
    const editor = makeSyncNode({ tag: 'div', outerHtml: '<div contenteditable="true"></div>', text: 'Text A' });
    app.tracker.rootDoc = makeSyncNode({
      tag: 'html',
      children: [
        makeSyncNode({
          tag: 'div',
          children: [
            makeSyncNode({ tag: 'h2', text: '모듈 수정' }),
            makeSyncNode({ tag: 'button', outerHtml: '<button role="tab" aria-selected="true">로어북</button>', text: '로어북' }),
            makeSyncNode({ tag: 'div', outerHtml: '<div data-risu-idx="0"></div>', children: [editor] }),
          ],
        }),
      ],
    });
    app.detectedContext = { screen: 'module', targetKind: 'module_lorebook', moduleIndex: 0, fieldKey: 'content', loreIndex: 0, moduleDomHints: { tab: 'lorebook', name: 'ModA' } };
    await app.applyProposalItem(item);
    assert.equal(item.moduleDomSynced, true, 'H1 (unmoved): Apply must sync New A');
    assert.equal(editor._text, 'New A');

    // Reorder after Apply, then click manual refill -> must refuse to overwrite with Text B
    db.modules[0].lorebook.reverse();
    const card = app.renderProposalCard(item);
    const refillBtn = walkUi(card).find(x => x?.textContent?.includes('다시 채우기') && x.listeners?.get('click'));
    assert.ok(refillBtn, 'H1 (unmoved): refill button should exist for update card');
    await refillBtn.listeners.get('click')[0]();
    assert.equal(editor._text, 'New A', 'H1 (post-apply reorder): manual refill must NOT overwrite editor with Text B');
    app.tracker.rootDoc = null;
    await app.destroy();
  }

  // M1: Custom theme -> named preset -> Undo restores custom values (both colorScheme and customTextTheme)
  for (const isText of [false, true]) {
    const { ad, db, app, state } = makeSim();
    const p1 = isText
      ? { action: 'update_theme', customTextTheme: { FontColorStandard: '#123456' } }
      : { action: 'update_theme', colorScheme: { bgcolor: '#123456' } };
    const p2 = isText
      ? { action: 'update_theme', textThemeName: 'highcontrast' }
      : { action: 'update_theme', colorSchemeName: 'dark' };

    const pre1 = await ad.previewProposal(p1, { targetKind: 'general' });
    const res1 = await ad.applyProposal(p1, pre1.target, { hostBinding: pre1.hostBinding });
    assert.equal(res1.ok, true);
    assert.equal(isText ? db.textTheme : db.colorSchemeName, 'custom');

    const pre2 = await ad.previewProposal(p2, { targetKind: 'general' });
    const res2 = await ad.applyProposal(p2, pre2.target, { hostBinding: pre2.hostBinding });
    assert.equal(res2.ok, true);
    assert.equal(isText ? db.textTheme : db.colorSchemeName, isText ? 'highcontrast' : 'dark');

    const undoRes = await ad.undo(res2.undoId);
    assert.equal(undoRes.ok, true, `M1 (${isText ? 'text' : 'color'}): Undo custom->preset must succeed`);
    assert.equal(undoRes.reverted, 1, `M1 (${isText ? 'text' : 'color'}): must actually revert custom theme`);
    assert.equal(isText ? db.textTheme : db.colorSchemeName, 'custom', `M1 (${isText ? 'text' : 'color'}): must restore custom mode`);
    if (isText) {
      assert.equal(state.hostMeta.textTheme.customTheme.FontColorStandard, '#123456');
    } else {
      assert.equal(state.hostMeta.colorScheme.scheme.bgcolor, '#123456');
    }
    await app.destroy();
  }

  // M1: Custom theme -> named preset when initial getter failed -> Undo must report UNDO_CONFLICT (never silently consume)
  {
    const { api, ad, db, app, state } = makeSim();
    await api.setColorScheme({ ...state.hostMeta.colorScheme.scheme, bgcolor: '#115599' });
    api.getColorScheme = async () => { throw new Error('getter unavailable'); };
    const p = { action: 'update_theme', colorSchemeName: 'dark' };
    const pre = await ad.previewProposal(p, { targetKind: 'general' });
    const res = await ad.applyProposal(p, pre.target, { hostBinding: pre.hostBinding });
    assert.equal(res.ok, true);
    assert.equal(db.colorSchemeName, 'dark');
    await assert.rejects(
      () => ad.undo(res.undoId),
      (err) => err && err.code === 'UNDO_CONFLICT',
      'M1 (missing getter): Undo of custom->preset without captured custom color must report UNDO_CONFLICT'
    );
    await app.destroy();
  }

  // M1: Custom color -> preset rollback on partial failure restores custom color cleanly via setColorScheme
  {
    const { api, ad, db, app, state } = makeSim();
    await api.setColorScheme({ ...state.hostMeta.colorScheme.scheme, bgcolor: '#115599' });
    api.changeTextTheme = async () => { throw new Error('text failed'); };
    const p = { action: 'update_theme', colorSchemeName: 'dark', textThemeName: 'highcontrast' };
    const pre = await ad.previewProposal(p, { targetKind: 'general' });
    let caught = null;
    try { await ad.applyProposal(p, pre.target, { hostBinding: pre.hostBinding }); } catch (e) { caught = e; }
    assert.ok(caught, 'M1 (rollback): must throw on second step failure');
    assert.equal(Boolean(caught.partialApplied), false, 'M1 (rollback): custom color rollback must succeed cleanly');
    assert.equal(db.colorSchemeName, 'custom', 'M1 (rollback): colorSchemeName must be restored to custom');
    assert.equal(state.hostMeta.colorScheme.scheme.bgcolor, '#115599', 'M1 (rollback): custom bgcolor must be restored');
    await app.destroy();
  }
});

test('P1-11 (Review #4 regressions): shared syncOpenModuleEditor boundary blocks context banner and post-delete index-0 updates, and reload preserves moduleDbSaved for Undo/refill', async () => {
  const { createE2eState, createSimulatedForkApi } = await import('../tools/e2e/hosts.mjs');
  const { parseOpeningTagAttrs } = await import('../src/focus-detector.js');
  const makeSim = () => {
    const state = createE2eState();
    const api = createSimulatedForkApi('risuai', state, {
      storage: createMemoryStorage(),
      registeredButtons: [],
      onUnloadRef: {},
      runLLMModel: async () => ({ type: 'success', result: 'ok' }),
    });
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, db: state.db };
  };
  const makeSyncNode = ({ tag, outerHtml = '', text = '', className = '', children = [] }) => {
    const resolvedOuter = outerHtml || `<${tag.toLowerCase()}${className ? ` class="${className}"` : ''}></${tag.toLowerCase()}>`;
    const node = {
      _tag: tag.toLowerCase(),
      _outerHtml: resolvedOuter,
      _className: className,
      _text: text,
      _parent: null,
      _children: children,
      async getOuterHTML() { return node._outerHtml; },
      async nodeName() { return tag.toUpperCase(); },
      async textContent() { return node._text; },
      async innerText() { return node._text; },
      async setTextContent(v) { node._text = String(v); },
      async focus() {},
      async getClassName() { return node._className; },
      async getParent() { return node._parent; },
      async querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const walk = (cur) => {
          for (const c of cur._children) {
            const attrs = parseOpeningTagAttrs(c._outerHtml);
            const hit = parts.some(p => {
              if (p === 'h2') return c._tag === 'h2';
              if (p === '[role="tab"]') return attrs.role === 'tab';
              if (p === '[role="tab"][aria-selected="true"]') return attrs.role === 'tab' && attrs['aria-selected'] === 'true';
              if (p === '[data-risu-idx]') return attrs['data-risu-idx'] !== undefined;
              if (p === '[contenteditable="true"]') return attrs.contenteditable === 'true';
              if (p === '[contenteditable=""]') return attrs.contenteditable === '';
              return false;
            });
            if (hit) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return { async length() { return out.length; }, async at(i) { return out[i] || null; } };
      },
      async querySelector(sel) {
        const list = await node.querySelectorAll(sel);
        return (await list.length()) > 0 ? await list.at(0) : null;
      },
    };
    for (const c of children) c._parent = node;
    return node;
  };
  const walkUi = (n) => [n, ...(n?.children || []).flatMap(walkUi)];

  const makeFixture = async (action, { auto = false, free = false, withIds = true } = {}) => {
    const { app, ad, db } = makeSim();
    const isRegex = action.endsWith('regex');
    const tab = isRegex ? '정규식 스크립트' : '로어북';
    const kind = isRegex ? 'module_regex' : 'module_lorebook';
    const listKey = isRegex ? 'regex' : 'lorebook';
    const entryA = { id: 'entryA', key: 'aa', comment: 'Alpha', content: 'Text A', in: 'alpha', out: 'Text A', type: 'editoutput' };
    const entryB = { id: 'entryB', key: 'bb', comment: 'Beta', content: 'Text B', in: 'beta', out: 'Text B', type: 'editoutput' };
    if (!withIds) { delete entryA.id; delete entryB.id; }
    db.modules = [{ id: 'A', name: 'ModA', lorebook: [], assets: [], regex: [], trigger: [], [listKey]: [entryA, entryB] }];

    const proposal = {
      action,
      scope: 'module',
      moduleIndex: 0,
      ...(isRegex ? { regexIndex: 0 } : { loreIndex: 0 }),
      ...(action.startsWith('delete') ? {} : isRegex ? { out: 'New A' } : { content: 'New A' }),
    };
    const pre = await ad.previewProposal(proposal, { targetKind: 'general' });
    assert.equal(pre.ok, true);
    const item = { proposal, preview: pre, pinnedTarget: pre.target, hostBinding: pre.hostBinding };

    app.settings.autoFillModuleEditor = auto;
    app.tracker.enabled = true;
    app.askConfirm = async () => true;
    const editor = makeSyncNode({ tag: 'div', outerHtml: '<div contenteditable="true"></div>', text: 'Text A' });
    const tabBtn = makeSyncNode({ tag: 'button', outerHtml: `<button role="tab" aria-selected="true">${tab}</button>`, text: tab });
    app.tracker.rootDoc = makeSyncNode({
      tag: 'html',
      children: [
        makeSyncNode({
          tag: 'div',
          children: [
            makeSyncNode({ tag: 'h2', text: '모듈 수정' }),
            tabBtn,
            makeSyncNode({ tag: 'div', outerHtml: '<div data-risu-idx="0"></div>', children: [editor] }),
          ],
        }),
      ],
    });
    app.detectedContext = {
      screen: 'module',
      moduleEditorOpen: true,
      targetKind: free ? 'general' : kind,
      ...(free ? { freeTalk: true } : { moduleIndex: 0, fieldKey: isRegex ? 'out' : 'content', loreIndex: 0, regexIndex: 0 }),
      liveTextPreview: 'Text A',
      moduleDomHints: { tab: listKey, name: 'ModA', openIdx: 0, textPreview: 'Text A' },
    };
    app.messages = [{ role: 'user', content: 'change' }, { role: 'assistant', content: 'done', proposals: [item] }];
    await app.refreshContextSnapshot();
    app.render();

    const findBannerFillBtn = () =>
      walkUi(app.doc.body).find(x => x?.tagName === 'BUTTON' && x?.listeners?.get('click') && x.textContent.includes('DB 최신본을 입력칸에 채우기'));
    const findCardRefillBtn = (it = item) =>
      walkUi(app.renderProposalCard(it)).find(x => x?.tagName === 'BUTTON' && x?.listeners?.get('click') && /다시 채우기|입력칸에 채우기/.test(x.textContent));
    const cleanup = async () => { app.tracker.rootDoc = null; await app.destroy(); };
    return { app, ad, db, item, editor, listKey, kind, findBannerFillBtn, findCardRefillBtn, cleanup };
  };

  // H1 (context banner + shared syncOpenModuleEditor guard across direct/freeTalk and ID/ID-less)
  for (const free of [false, true]) {
    for (const withIds of [true, false]) {
      for (const action of ['delete_lorebook', 'delete_regex', 'update_lorebook', 'upsert_regex']) {
        const { app, db, item, editor, listKey, findBannerFillBtn, cleanup } = await makeFixture(action, { auto: false, free, withIds });
        if (!action.startsWith('delete')) {
          db.modules[0][listKey].reverse();
        }
        await app.applyProposalItem(item);
        assert.equal(item.applied, true);
        assert.equal(findBannerFillBtn(), undefined, `H1 (${action}/free=${free}/id=${withIds}): banner must NOT offer DB fill button after delete/reorder`);

        // Even calling syncOpenModuleEditor directly must be refused at the shared boundary
        const snap = app._moduleSyncSnapshot();
        if (snap) {
          const directRes = await app.syncOpenModuleEditor(snap.target, app._moduleSyncText(snap), {
            moduleId: snap.hostBinding?.moduleId || null,
            hostBinding: snap.hostBinding || null,
          });
          assert.equal(directRes.ok, false, `H1 (${action}/free=${free}/id=${withIds}): direct syncOpenModuleEditor must refuse invalidated editor`);
        }
        assert.equal(editor._text, 'Text A', `H1 (${action}/free=${free}/id=${withIds}): A's editor must never be overwritten with B's text`);
        await cleanup();
      }
    }
  }

  // H1 (delete A, then apply fresh update to B at new index 0 with autofill ON -> must NOT overwrite A's still-open editor)
  for (const isRegex of [false, true]) {
    const deleteAction = isRegex ? 'delete_regex' : 'delete_lorebook';
    const updateAction = isRegex ? 'upsert_regex' : 'update_lorebook';
    const { app, ad, db, item, editor, listKey, cleanup } = await makeFixture(deleteAction, { auto: true, free: false, withIds: true });
    await app.applyProposalItem(item);
    assert.equal(db.modules[0][listKey].length, 1);
    assert.equal(editor._text, 'Text A');

    const pB = {
      action: updateAction,
      scope: 'module',
      moduleIndex: 0,
      ...(isRegex ? { regexIndex: 0, out: 'New B' } : { loreIndex: 0, content: 'New B' }),
    };
    const preB = await ad.previewProposal(pB, { targetKind: 'general' });
    assert.equal(preB.ok, true);
    const itemB = { proposal: pB, preview: preB, pinnedTarget: preB.target, hostBinding: preB.hostBinding };
    await app.applyProposalItem(itemB);
    assert.equal(itemB.applied, true);
    assert.equal(db.modules[0][listKey][0][isRegex ? 'out' : 'content'], 'New B', 'DB B update succeeds');
    assert.equal(itemB.moduleDomSynced, false, 'H1 (delete A -> update B@0): must refuse writing New B into A still-open editor');
    assert.equal(editor._text, 'Text A', 'H1 (delete A -> update B@0): A still-open editor must stay Text A');
    await cleanup();
  }

  // M2 (conversation reload preserves moduleDbSaved so proposal card refill and Undo DOM sync continue to work)
  for (const action of ['update_lorebook', 'upsert_regex']) {
    const isRegex = action === 'upsert_regex';
    const { app, db, item, editor, listKey, findCardRefillBtn, cleanup } = await makeFixture(action, { auto: true, free: false, withIds: true });
    await app.applyProposalItem(item);
    assert.equal(editor._text, 'New A');
    assert.equal(item.moduleDbSaved, true);

    const store = upsertConversation(createEmptyStore(), createConversation({ messages: app.messages }));
    const reloaded = JSON.parse(exportConversationStore(store)).conversations[0];
    app._hydrateConversationRecord(reloaded);
    const hydratedItem = app.messages.at(-1).proposals[0];
    assert.equal(hydratedItem.moduleDbSaved, true, `M2 (${action}): moduleDbSaved must survive conversation reload`);
    assert.ok(findCardRefillBtn(hydratedItem), `M2 (${action}): proposal card refill button must remain available after reload`);

    await app.undoProposalItem(hydratedItem);
    assert.equal(db.modules[0][listKey][0][isRegex ? 'out' : 'content'], 'Text A', `M2 (${action}): DB must restore Text A on Undo`);
    assert.equal(editor._text, 'Text A', `M2 (${action}): open editor must restore Text A on Undo after reload`);
    assert.ok(hydratedItem.moduleSyncNotice, `M2 (${action}): Undo must record moduleSyncNotice after reload`);
    await cleanup();
  }

  // Review #5 H1: Manual target picker (`onSelectTarget('general:')` / `'char_field:desc'`) before OR after deletion
  // must preserve open-editor invalidation and block both autofill and manual refill on fresh index-0 updates.
  for (const timing of ['before_delete', 'after_delete']) {
    for (const pickerTarget of ['general:', 'char_field:desc']) {
      for (const action of ['delete_lorebook', 'delete_regex']) {
        for (const auto of [false, true]) {
          const isRegex = action === 'delete_regex';
          const { app, ad, db, item, editor, listKey, findCardRefillBtn, cleanup } = await makeFixture(action, {
            auto,
            free: false,
            withIds: true,
          });
          if (timing === 'before_delete') {
            await app.onSelectTarget(pickerTarget);
          }
          await app.applyProposalItem(item);
          assert.equal(db.modules[0][listKey].length, 1);
          assert.equal(app._openModuleEditorBinding?.invalidated, true, `H1 (${timing}/${pickerTarget}/${action}/auto=${auto}): deletion must invalidate binding`);
          if (timing === 'after_delete') {
            await app.onSelectTarget(pickerTarget);
            assert.equal(app._openModuleEditorBinding?.invalidated, true, `H1 (${timing}/${pickerTarget}/${action}/auto=${auto}): picker switch must preserve invalidation`);
          }
          const pB = {
            scope: 'module',
            moduleIndex: 0,
            ...(isRegex ? { action: 'upsert_regex', regexIndex: 0, out: 'Edited B' } : { action: 'update_lorebook', loreIndex: 0, content: 'Edited B' }),
          };
          const preB = await ad.previewProposal(pB, app.getEffectiveContext());
          assert.equal(preB.ok, true, preB.error);
          const nextItem = { proposal: pB, preview: preB, pinnedTarget: preB.target, hostBinding: preB.hostBinding };
          app.messages.push({ role: 'user', content: 'Edit B' }, { role: 'assistant', content: 'done', proposals: [nextItem] });
          await app.applyProposalItem(nextItem);
          assert.equal(nextItem.applied, true);
          assert.equal(db.modules[0][listKey][0][isRegex ? 'out' : 'content'], 'Edited B');
          assert.equal(nextItem.moduleDomSynced, false, `H1 (${timing}/${pickerTarget}/${action}/auto=${auto}): autofill must be blocked`);
          assert.equal(editor._text, 'Text A', `H1 (${timing}/${pickerTarget}/${action}/auto=${auto}): A editor must stay Text A after apply`);
          if (!auto) {
            const refillBtn = findCardRefillBtn(nextItem);
            if (refillBtn) {
              await refillBtn.listeners.get('click')[0]();
            }
            assert.equal(editor._text, 'Text A', `H1 (${timing}/${pickerTarget}/${action}/auto=${auto}): manual refill must also keep A editor untouched`);
          }
          await cleanup();
        }
      }
    }
  }
});
