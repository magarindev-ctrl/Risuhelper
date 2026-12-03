// SPDX-License-Identifier: GPL-3.0-only
// Comprehensive tests for v1.2.0 Dusk Atelier DA Interop v1 integration:
// - Wire client (rev, serialized queue, errors, cancellation, path/key guards)
// - Capability gating & zero-overhead when Dusk is absent
// - Read-Only `read_dusk` tool (discover, core, LTM, custom addons, strict read guard)
// - Approval-gated `control_dusk` (preview, apply, surgical Undo across all Dusk methods)
// - Bidirectional ② `startRisuHelperInteropHost` registration, patch, action, expiry, teardown
// - Bundled `dist/risuhelper.js` UI E2E flow (☰ Dusk pill, Dusk 열기, read_dusk -> control_dusk -> apply -> undo)

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DUSK_BRIDGE_KEY,
  DUSK_CALL_PREFIX,
  DUSK_REPLY_PREFIX,
  DUSK_REG_PREFIX,
  DUSK_PATCH_PREFIX,
  DUSK_ACTION_PREFIX,
  validateDuskPath,
  validateDuskStorageKey,
  readDuskManifest,
  formatDuskBridgeError,
  DuskInteropClient,
  startRisuHelperInteropHost,
} from '../src/dusk-interop.js';
import { HostAdapter } from '../src/host-adapter.js';
import { executeReadTool, getAvailableReadTools } from '../src/read-tools.js';
import { buildConversationMessages, validateProposal } from '../src/llm.js';
import { selectSkills, getSkillCatalog, loadSkillPack } from '../src/skills.js';
import { attachMockDuskBridge } from './helpers/mock-dusk-bridge.mjs';
import { bootBundle, createMemoryStorage, proposalBlock } from './helpers/boot-bundle.mjs';

function makeBaseHost({ attachDusk = false, duskOptions = {} } = {}) {
  const storage = createMemoryStorage();
  const duskState = attachDusk ? attachMockDuskBridge(storage, duskOptions) : null;
  const char = {
    chaId: 'eval-char-1',
    name: '아리아',
    desc: '항구 도시의 연금술사',
    firstMessage: '안녕하세요.',
    globalLore: [],
    customscript: [],
    triggerscript: [],
    chats: [{ id: 'eval-chat-0', name: '기본 채팅', note: '', message: [], localLore: [] }],
  };
  const api = {
    pluginStorage: storage,
    async getCharacter() { return structuredClone(char); },
    async setCharacter() {},
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getDatabase() { return { characters: [structuredClone(char)], personas: [], modules: [], theme: '' }; },
  };
  return { api, storage, duskState, char };
}

test('DuskInteropClient: monotonic rev, reload continuity, concurrent serialization, errors, and cancellation', async () => {
  const { api, storage, duskState } = makeBaseHost({ attachDusk: true });
  const client = new DuskInteropClient(api, { stepMs: 10 });

  // Concurrent calls serialize cleanly with monotonic rev (1, 2, 3)
  const [r1, r2, r3] = await Promise.all([
    client.call('dusk.info'),
    client.call('memory.current'),
    client.call('storage.keys'),
  ]);
  assert.equal(r1.version, '2.2.73');
  assert.equal(r2.chaId, 'eval-char-1');
  assert.ok(Array.isArray(r3) && r3.includes('dusk.theme'));
  assert.deepEqual(duskState.callLog.map(c => c.rev), [1, 2, 3]);

  // Simulated reload: a fresh DuskInteropClient continues rev > max(prevCall.rev, prevReply.rev)
  const clientAfterReload = new DuskInteropClient(api, { stepMs: 10 });
  const r4 = await clientAfterReload.call('dusk.info');
  assert.equal(r4.spec, 1);
  assert.equal(duskState.callLog[3].rev, 4);

  // Error translation for denied / expired / unknown method / result too large / superseded
  assert.match(formatDuskBridgeError('denied', 'memory.patch'), /거절.*허용 알림/);
  assert.match(formatDuskBridgeError('expired', 'memory.folder'), /30초/);
  assert.match(formatDuskBridgeError('timeout', 'ai.run'), /시간이 초과/);
  assert.match(formatDuskBridgeError('unknown method: foo.bar'), /해당 메서드가 없습니다/);
  assert.match(formatDuskBridgeError('result too large', 'memory.folder'), /8MiB/);
  assert.match(formatDuskBridgeError('superseded', 'memory.patch'), /덮어써져/);

  duskState.forceErrorByMethod['storage.get'] = 'denied';
  await assert.rejects(() => client.call('storage.get', { key: 'dusk.theme' }), /거절/);
  delete duskState.forceErrorByMethod['storage.get'];

  duskState.overrideReplyRev = 999;
  await assert.rejects(() => client.call('dusk.info'), /덮어써져/);
  duskState.overrideReplyRev = null;

  // Cancellation aborts immediately without waiting for timeout
  duskState.dropReplies = true;
  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 15);
  await assert.rejects(
    () => client.call('dusk.info', null, { timeoutMs: 2000, stepMs: 5, isCancelled: () => cancelled }),
    /중단/
  );

  // Timeout works
  await assert.rejects(
    () => client.call('dusk.info', null, { timeoutMs: 25, stepMs: 5 }),
    /시간이 초과/
  );

  // Path & storage key validators
  assert.equal(validateDuskPath(['wiki', 'people', 0, 'name']).ok, true);
  assert.equal(validateDuskPath([]).ok, false);
  assert.equal(validateDuskPath(['wiki', '__proto__']).ok, false);
  assert.equal(validateDuskPath(['wiki', 'constructor']).ok, false);
  assert.equal(validateDuskPath(['wiki', -1]).ok, false);
  assert.equal(validateDuskPath(Array.from({ length: 17 }, (_, i) => `k${i}`)).ok, false);

  assert.equal(validateDuskStorageKey('dusk.theme').ok, true);
  assert.equal(validateDuskStorageKey('dusk-state').ok, true);
  assert.equal(validateDuskStorageKey('rbm:memory').ok, true);
  assert.equal(validateDuskStorageKey('risupot.cfg').ok, true);
  assert.equal(validateDuskStorageKey('risuhelper_state_v1').ok, false);
  assert.equal(validateDuskStorageKey('secret_api_key').ok, false);
  assert.ok(storage.data[`${DUSK_CALL_PREFIX}risuhelper`]);
  assert.ok(storage.data[`${DUSK_REPLY_PREFIX}risuhelper`]);
});

test('Capability gating: zero prompt overhead when Dusk absent; dynamically enables on refreshDuskCapability', async () => {
  const { api, storage } = makeBaseHost({ attachDusk: false });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);

  assert.equal(adapter.hasCapability('duskInterop'), false);
  assert.equal(getAvailableReadTools(adapter.getCapabilities()).some(t => t.id === 'read_dusk'), false);
  assert.equal(getSkillCatalog(adapter.getCapabilities(), []).some(s => s.id === 'dusk_interop'), false);
  assert.equal(selectSkills({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    userInput: '더스크 장기기억 위키 수정해 줘',
    capabilities: adapter.getCapabilities(),
  }).includes('dusk_interop'), false);
  const l2Off = loadSkillPack(['dusk_interop'], adapter.getCapabilities());
  assert.equal(l2Off.ok, false);
  assert.deepEqual(l2Off.unsupported, ['dusk_interop']);

  const msgsWithoutDusk = buildConversationMessages({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    snapshot: { target: { targetKind: 'general' }, content: '' },
    extraContext: {},
    history: [],
    userInput: '더스크 장기기억 위키 확인해 줘',
    capabilities: adapter.getCapabilities(),
    enableTools: true,
  });
  assert.doesNotMatch(msgsWithoutDusk[0].content, /\bread_dusk\b|\bcontrol_dusk\b/);

  // Dusk initializes later at runtime -> refreshDuskCapability detects it immediately
  attachMockDuskBridge(storage);
  const manifest = await adapter.refreshDuskCapability();
  assert.equal(manifest.available, true);
  assert.equal(manifest.hasLongTermMemory, true);
  assert.equal(adapter.hasCapability('duskInterop'), true);
  assert.equal(getAvailableReadTools(adapter.getCapabilities()).some(t => t.id === 'read_dusk'), true);
  assert.equal(selectSkills({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    userInput: '더스크 장기기억 위키 확인해 줘',
    capabilities: adapter.getCapabilities(),
  }).includes('dusk_interop'), true);
});

test('read_dusk tool: discover (0 calls), core + LTM + custom read methods, filtering, and strict read-only guard', async () => {
  const { api, duskState } = makeBaseHost({
    attachDusk: true,
    duskOptions: {
      customMethods: [
        { name: 'custom.echo', kind: 'read', desc: '커스텀 읽기 에코', handler: (p) => ({ echoed: p.msg || 'hi' }) },
        { name: 'custom.mutate', kind: 'write', desc: '커스텀 쓰기', handler: () => ({ ok: true }) },
      ],
    },
  });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);

  // 1. discover / omitted method makes 0 bridge calls
  const disc = await executeReadTool(adapter, { tool: 'read_dusk', args: {} });
  assert.equal(disc.ok, true);
  assert.equal(disc.result.version, '2.2.73');
  assert.equal(disc.result.hasLongTermMemory, true);
  assert.ok(disc.result.readMethods.some(m => m.name === 'custom.echo'));
  assert.ok(disc.result.controlMethods.some(m => m.name === 'custom.mutate'));
  assert.equal(duskState.callLog.length, 0, 'discover must only read da_interop:dusk with 0 bridge calls');

  // 2. Core & LTM reads (including auto chaId/chatId resolution for memory.folder)
  const folderRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'memory.folder' } });
  assert.equal(folderRes.ok, true);
  assert.equal(folderRes.result.result.wiki.people.length, 2);

  const searchRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'memory.search', query: '도서관', limit: 5 } });
  assert.equal(searchRes.ok, true);
  assert.ok(searchRes.result.result.length >= 1);

  const storageRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'storage.get', key: 'dusk.theme' } });
  assert.equal(storageRes.ok, true);
  assert.equal(storageRes.result.result, 'midnight');

  // 3. Invalid storage key rejected before bridge call
  const callsBeforeBadKey = duskState.callLog.length;
  const badKeyRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'storage.get', key: 'risuhelper_state_v1' } });
  assert.equal(badKeyRes.ok, false);
  assert.match(badKeyRes.result.error, /Dusk 전용 키/);
  assert.equal(duskState.callLog.length, callsBeforeBadKey);

  // 4. Custom addon read method works dynamically
  const customRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'custom.echo', params: { msg: 'hello-addon' } } });
  assert.equal(customRes.ok, true);
  assert.equal(customRes.result.result.echoed, 'hello-addon');

  // 5. Strict Read-Only guard: write / ai / ui / custom write methods are REJECTED with 0 bridge calls
  const callsBeforeBlocked = duskState.callLog.length;
  for (const blocked of ['memory.patch', 'storage.set', 'lore.saveSettings', 'memory.ask', 'ai.run', 'ui.open', 'custom.mutate']) {
    const res = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: blocked } });
    assert.equal(res.ok, false, `read_dusk must reject ${blocked}`);
    assert.match(res.result.error, /control_dusk/);
  }
  assert.equal(duskState.callLog.length, callsBeforeBlocked, 'rejected non-read methods must make 0 bridge calls');
});

test('control_dusk: preview, apply, and surgical Undo for memory.patch, storage.set, lore.saveSettings, memory.candidate, mergeSplits, retry, ask, ai.run, ui, custom addon', async () => {
  let customWritten = null;
  const { api, duskState } = makeBaseHost({
    attachDusk: true,
    duskOptions: {
      customMethods: [
        { name: 'custom.setFlag', kind: 'write', desc: '커스텀 플래그 설정', handler: (p) => { customWritten = p.flag; return { ok: true, flag: p.flag }; } },
      ],
    },
  });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  // Validation rejects missing method and accepts valid control_dusk
  assert.match(String(validateProposal({ action: 'control_dusk' }) || ''), /method/);
  assert.equal(validateProposal({ action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'note'], value: 'ok' }), null);
  const readReject = await adapter.previewProposal({ action: 'control_dusk', method: 'memory.people' }, target);
  assert.equal(readReject.ok, false);
  assert.match(readReject.error, /read_dusk/);

  // 1. memory.patch (modify existing) + Undo
  const pPatch = { action: 'control_dusk', title: '위키 메모 수정', method: 'memory.patch', path: ['wiki', 'note'], value: '새 공방 메모' };
  const prevPatch = await adapter.previewProposal(pPatch, target);
  assert.equal(prevPatch.ok, true);
  assert.match(prevPatch.before, /항구 도시 연금술 공방 기록/);
  assert.match(prevPatch.after, /새 공방 메모/);
  assert.ok(!prevPatch.requiresConfirm);
  await adapter.applyProposal(pPatch, target);
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '새 공방 메모');
  const u1 = await adapter.undo();
  assert.equal(u1.conflicts.length, 0);
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '항구 도시 연금술 공방 기록');

  // 2. memory.patch (delete) requires confirmation + Undo restores deleted key
  const pDel = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'note'], delete: true };
  const prevDel = await adapter.previewProposal(pDel, target);
  assert.equal(prevDel.ok, true);
  assert.equal(prevDel.requiresConfirm, true);
  await adapter.applyProposal(pDel, target);
  assert.equal('note' in duskState.folders['eval-char-1:eval-chat-0'].wiki, false);
  await adapter.undo();
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '항구 도시 연금술 공방 기록');

  // 3. storage.set (bad key rejected; valid set + Undo; delete + Undo)
  const badStore = await adapter.previewProposal({ action: 'control_dusk', method: 'storage.set', key: 'evil.key', value: 1 }, target);
  assert.equal(badStore.ok, false);
  const pStore = { action: 'control_dusk', method: 'storage.set', key: 'dusk.theme', value: 'forest' };
  const prevStore = await adapter.previewProposal(pStore, target);
  assert.equal(prevStore.ok, true);
  await adapter.applyProposal(pStore, target);
  assert.equal(duskState.duskStorage['dusk.theme'], 'forest');
  await adapter.undo();
  assert.equal(duskState.duskStorage['dusk.theme'], 'midnight');

  // 4. lore.saveSettings + Undo
  const pLore = { action: 'control_dusk', method: 'lore.saveSettings', value: { scanDepth: 12, tokenBudget: 4096, recursive: false } };
  const prevLore = await adapter.previewProposal(pLore, target);
  assert.equal(prevLore.ok, true);
  await adapter.applyProposal(pLore, target);
  assert.equal(duskState.loreSettings.scanDepth, 12);
  await adapter.undo();
  assert.equal(duskState.loreSettings.scanDepth, 6);

  // 5. memory.candidate (ignore -> Undo unignore, then make -> promoted)
  const pIgn = { action: 'control_dusk', method: 'memory.candidate', k: 'erin', candidateAction: 'ignore' };
  await adapter.applyProposal(pIgn, target);
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].candidates[0].ignored, true);
  await adapter.undo();
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].candidates[0].ignored, false);
  await adapter.applyProposal({ action: 'control_dusk', method: 'memory.candidate', params: { k: 'erin', action: 'make' } }, target);
  assert.ok(duskState.folders['eval-char-1:eval-chat-0'].wiki.people.some(p => p.name === '에린'));

  // 6. memory.mergeSplits (confirm required) & memory.retry
  const prevMerge = await adapter.previewProposal({ action: 'control_dusk', method: 'memory.mergeSplits' }, target);
  assert.equal(prevMerge.ok, true);
  assert.equal(prevMerge.requiresConfirm, true);
  assert.match(prevMerge.after, /1건/);
  const mergeRes = await adapter.applyProposal({ action: 'control_dusk', method: 'memory.mergeSplits' }, target);
  assert.match(mergeRes.message, /병합 1묶음/);

  const retryRes = await adapter.applyProposal({ action: 'control_dusk', method: 'memory.retry' }, target);
  assert.match(retryRes.message, /재기록 1건/);

  // 7. memory.ask & ai.run
  const askRes = await adapter.applyProposal({ action: 'control_dusk', method: 'memory.ask', question: '폭풍우 날 무슨 일이 있었어?' }, target);
  assert.match(askRes.message, /루네 응답 \(출처 1건\)/);
  assert.match(askRes.message, /폭풍우 속 재회/);

  const aiRes = await adapter.applyProposal({ action: 'control_dusk', method: 'ai.run', prompt: '한 줄 요약', mode: 'submodel' }, target);
  assert.match(aiRes.message, /Dusk AI 응답/);

  // 8. ui.open & ui.toast & custom addon write method
  await adapter.applyProposal({ action: 'control_dusk', method: 'ui.open', tab: 'memory' }, target);
  await adapter.applyProposal({ action: 'control_dusk', method: 'ui.toast', text: '동기화 완료' }, target);
  assert.equal(duskState.uiCalls.length, 2);
  assert.equal(duskState.uiCalls[0].params.tab, 'memory');
  assert.equal(duskState.uiCalls[1].params.text, '동기화 완료');

  const customApply = await adapter.applyProposal({ action: 'control_dusk', method: 'custom.setFlag', params: { flag: 'gold' } }, target);
  assert.equal(customApply.ok, true);
  assert.equal(customWritten, 'gold');
});

test('Bidirectional ② startRisuHelperInteropHost: registers reg key, applies patch, runs action, expires stale action, stops cleanly', async () => {
  // Absent Dusk -> does not write reg key when requireDuskPresent is true
  const noDusk = makeBaseHost({ attachDusk: false });
  const skipped = await startRisuHelperInteropHost(noDusk.api, { version: '1.2.0', pollMs: 0, actionPollMs: 0 });
  assert.equal(skipped, null);
  assert.equal(noDusk.storage.data[`${DUSK_REG_PREFIX}risuhelper`], undefined);

  // Present Dusk -> registers, handles patch & actions & stale action expiry
  const { api, storage } = makeBaseHost({ attachDusk: true });
  let modelMode = 'model';
  let openedCount = 0;
  // Seed a stale action from 60s ago before boot
  storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
    rev: 1,
    key: 'open',
    args: null,
    updatedAt: Date.now() - 60000,
  });

  const host = await startRisuHelperInteropHost(api, {
    version: '1.2.0',
    fields: [{ key: 'modelMode', label: '모델', type: 'select', default: 'model' }],
    getValues: () => ({ modelMode }),
    apply: async (vals) => { if (vals.modelMode) modelMode = vals.modelMode; },
    actions: [{ key: 'open', label: '열기', run: () => { openedCount++; return { opened: true }; } }],
    pollMs: 20,
    actionPollMs: 20,
  });

  try {
    const reg1 = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(reg1.spec, 1);
    assert.equal(reg1.id, 'risuhelper');
    assert.equal(reg1.version, '1.2.0');
    assert.equal(reg1.actionRev, 1);
    assert.equal(reg1.actionError, 'expired', 'stale pre-boot action must expire without executing');
    assert.equal(openedCount, 0);

    // Dusk sends a settings patch
    storage.data[`${DUSK_PATCH_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      values: { modelMode: 'submodel' },
      updatedAt: Date.now(),
    });
    // Dusk sends a fresh open action
    storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
      rev: 2,
      key: 'open',
      args: null,
      updatedAt: Date.now(),
    });
    await host.checkNow();

    assert.equal(modelMode, 'submodel');
    assert.equal(openedCount, 1);
    const reg2 = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(reg2.appliedRev, 1);
    assert.equal(reg2.values.modelMode, 'submodel');
    assert.equal(reg2.actionRev, 2);
    assert.deepEqual(reg2.actionResult, { opened: true });
    assert.equal(reg2.actionError, null);
  } finally {
    host.stop();
  }
});

test('Bundled dist/risuhelper.js UI E2E: ☰ Dusk status + Dusk 열기 + read_dusk -> control_dusk -> apply -> undo', async () => {
  const storage = createMemoryStorage();
  const duskState = attachMockDuskBridge(storage);
  const state = {
    character: {
      chaId: 'eval-char-1',
      name: '아리아',
      desc: '항구 도시 연금술사',
      firstMessage: '안녕!',
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ id: 'eval-chat-0', name: '기본 채팅', note: '', message: [], localLore: [] }],
    },
  };

  let llmCall = 0;
  const booted = await bootBundle({
    state,
    storage,
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async () => {
      llmCall++;
      if (llmCall === 1) {
        return {
          type: 'success',
          result: '먼저 Dusk 장기기억 위키를 조회하겠습니다.\n```risuhelper-tool\n[{"tool":"read_dusk","args":{"method":"memory.wiki"}}]\n```',
        };
      }
      return {
        type: 'success',
        result: '리나 메모를 Dusk 위키에 반영하는 승인 카드를 준비했습니다.\n' + proposalBlock({
          action: 'control_dusk',
          title: 'Dusk 위키 리나 메모 추가',
          method: 'memory.patch',
          path: ['wiki', 'note'],
          value: '리나에게서 왕실 문양 단서 확보',
        }),
      };
    },
  });

  try {
    // Bidirectional host registration exists in pluginStorage with exact Dusk `toggle` field types
    await booted.waitFor(() => Boolean(storage.data[`${DUSK_REG_PREFIX}risuhelper`]), 'Dusk reg key');
    const reg = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(reg.id, 'risuhelper');
    const dockField = reg.fields.find(f => f.key === 'dockMode');
    const chipField = reg.fields.find(f => f.key === 'showFloatingChip');
    assert.equal(dockField, undefined, 'dockMode toggle must be removed since PC always uses docking');
    assert.equal(chipField?.type, 'toggle', 'showFloatingChip must use Dusk toggle type');

    // Open ☰ menu -> Dusk status pill & Dusk 열기 button are rendered
    await booted.click('☰');
    await booted.waitFor(() => booted.bodyText().includes('Dusk Atelier v2.2.73'), 'Dusk menu status');
    assert.ok(booted.bodyText().includes('장기기억'), 'LTM badge shown in menu');

    // Click Dusk 열기 -> triggers ui.open through DA Interop bridge
    await booted.click('Dusk 열기');
    await booted.waitFor(() => duskState.uiCalls.some(c => c.method === 'ui.open'), 'ui.open call');

    // Close menu and run full read_dusk -> control_dusk -> apply -> undo conversation
    await booted.click('☰');
    await booted.send('더스크 장기기억 위키에 리나 메모 추가해 줘');
    await booted.waitFor(() => booted.bodyText().includes('Dusk 위키 리나 메모 추가'), 'control_dusk proposal card');
    assert.equal(llmCall, 2, 'LLM ran 2-step loop (read_dusk -> control_dusk)');

    // Apply -> updates Dusk folder
    await booted.click('적용');
    await booted.waitFor(() => duskState.folders['eval-char-1:eval-chat-0'].wiki.note === '리나에게서 왕실 문양 단서 확보', 'Dusk patch applied');

    // Undo -> confirms Undo popup and restores original Dusk folder note
    await booted.clickConfirm(/^되돌리기/);
    await booted.waitFor(() => duskState.folders['eval-char-1:eval-chat-0'].wiki.note === '항구 도시 연금술 공방 기록', 'Dusk patch undone');
    assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '항구 도시 연금술 공방 기록');
    assert.ok(storage.data[DUSK_BRIDGE_KEY]);
  } finally {
    await booted.unload();
  }
});

test('Audit #1: deleting an array element via memory.patch restores the full original array on Undo without losing shifted items', async () => {
  const { api, duskState } = makeBaseHost({ attachDusk: true });
  duskState.folders['eval-char-1:eval-chat-0'].wiki.tags = ['A', 'B', 'C'];
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  const delProp = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'tags', 0], delete: true };
  const prev = await adapter.previewProposal(delProp, target);
  assert.equal(prev.ok, true);
  assert.equal(prev.requiresConfirm, true);

  await adapter.applyProposal(delProp, target, { hostBinding: prev.hostBinding });
  assert.deepEqual(duskState.folders['eval-char-1:eval-chat-0'].wiki.tags, ['B', 'C']);

  const undoRes = await adapter.undo();
  assert.equal(undoRes.conflicts.length, 0);
  assert.deepEqual(duskState.folders['eval-char-1:eval-chat-0'].wiki.tags, ['A', 'B', 'C']);
});

test('Audit #2: pre-read failure never shows "(없음)" and disables auto-Undo so existing Dusk values are never deleted', async () => {
  const { api, duskState } = makeBaseHost({ attachDusk: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  // memory.folder fails during pre-read
  duskState.forceErrorByMethod['memory.folder'] = 'denied';
  const patchProp = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'note'], value: '변경된 메모' };
  const prev1 = await adapter.previewProposal(patchProp, target);
  assert.equal(prev1.ok, true);
  assert.doesNotMatch(prev1.before, /\(없음\)/);
  assert.match(prev1.before, /조회 실패/);
  assert.match(prev1.warning, /자동 되돌리기/);
  const applied1 = await adapter.applyProposal(patchProp, target, { hostBinding: prev1.hostBinding });
  assert.equal(applied1.undoId, null, 'must NOT record destructive undo when prior value could not be read');
  assert.equal(adapter.undoUnitCount(), 0);
  delete duskState.forceErrorByMethod['memory.folder'];

  // storage.get fails during pre-read
  duskState.forceErrorByMethod['storage.get'] = 'denied';
  const storeProp = { action: 'control_dusk', method: 'storage.set', key: 'dusk.theme', value: 'amber' };
  const prev2 = await adapter.previewProposal(storeProp, target);
  assert.equal(prev2.ok, true);
  assert.doesNotMatch(prev2.before, /\(없음\)/);
  assert.match(prev2.before, /조회 실패/);
  const applied2 = await adapter.applyProposal(storeProp, target, { hostBinding: prev2.hostBinding });
  assert.equal(applied2.undoId, null);
  assert.equal(adapter.undoUnitCount(), 0);
});

test('Audit #3: raw non-JSON Dusk string keys (e.g. dusk.protlink.on="on") are surfaced in read_dusk and blocked from JSON-only storage.set', async () => {
  const { api, storage } = makeBaseHost({
    attachDusk: true,
    duskOptions: { rawStorage: { 'dusk.protlink.on': 'on' } },
  });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  // read_dusk sees real Dusk null + rawNonJsonValue warning
  const readRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'storage.get', key: 'dusk.protlink.on' } });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.result.result, null);
  assert.equal(readRes.result.rawNonJsonValue, 'on');
  assert.match(readRes.result.warning, /원문 문자열/);

  // control_dusk(storage.set) refuses to corrupt raw non-JSON key
  const prev = await adapter.previewProposal({ action: 'control_dusk', method: 'storage.set', key: 'dusk.protlink.on', value: 'off' }, target);
  assert.equal(prev.ok, false);
  assert.match(prev.error, /원문 문자열/);
  assert.equal(storage.data['dusk.protlink.on'], 'on', 'raw non-JSON key must remain untouched');
});

test('Audit #4: control_dusk pins target chat in hostBinding so switching chats before apply modifies Chat A, never Chat B', async () => {
  const { api, duskState } = makeBaseHost({ attachDusk: true });
  duskState.folders['char-2:chat-2'] = {
    wiki: { revision: 1, note: '채팅 B 원본 메모', people: [] },
    scenes: [],
    relations: [],
    feelings: [],
    candidates: [],
    fails: [],
    splits: [],
  };
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  // Preview on Chat A (eval-char-1 / eval-chat-0)
  const prop = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'note'], value: '채팅 A 수정' };
  const prev = await adapter.previewProposal(prop, target);
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.hostBinding, { duskChat: { chaId: 'eval-char-1', chatId: 'eval-chat-0' } });

  // User switches active RisuAI/Dusk chat to Chat B BEFORE clicking Apply
  duskState.current = { chaId: 'char-2', chatId: 'chat-2', charName: '다른 캐릭터', chatName: '채팅 B' };

  // Apply with pinned hostBinding -> MUST update Chat A, leaving Chat B untouched
  await adapter.applyProposal(prop, target, { hostBinding: prev.hostBinding });
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '채팅 A 수정');
  assert.equal(duskState.folders['char-2:chat-2'].wiki.note, '채팅 B 원본 메모');

  // Undo restores Chat A without touching Chat B
  await adapter.undo();
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '항구 도시 연금술 공방 기록');
  assert.equal(duskState.folders['char-2:chat-2'].wiki.note, '채팅 B 원본 메모');
});

test('Audit Minor #1: Dusk Undo detects post-apply conflicts and refuses to overwrite external Dusk edits', async () => {
  const { api, duskState, storage } = makeBaseHost({ attachDusk: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);
  const target = { targetKind: 'general' };

  // 1. memory.patch conflict
  const p1 = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'note'], value: '헬퍼 수정' };
  await adapter.applyProposal(p1, target);
  duskState.folders['eval-char-1:eval-chat-0'].wiki.note = '사용자가 더스크에서 직접 고친 내용';
  await assert.rejects(() => adapter.undo(), err => err?.code === 'UNDO_CONFLICT');
  assert.equal(duskState.folders['eval-char-1:eval-chat-0'].wiki.note, '사용자가 더스크에서 직접 고친 내용');

  // 2. memory.patch array-delete conflict
  duskState.folders['eval-char-1:eval-chat-0'].wiki.tags = ['A', 'B', 'C'];
  const pArr = { action: 'control_dusk', method: 'memory.patch', path: ['wiki', 'tags', 0], delete: true };
  await adapter.applyProposal(pArr, target);
  duskState.folders['eval-char-1:eval-chat-0'].wiki.tags.push('D');
  await assert.rejects(() => adapter.undo(), err => err?.code === 'UNDO_CONFLICT');
  assert.deepEqual(duskState.folders['eval-char-1:eval-chat-0'].wiki.tags, ['B', 'C', 'D']);

  // 3. storage.set conflict
  const p2 = { action: 'control_dusk', method: 'storage.set', key: 'dusk.theme', value: 'forest' };
  await adapter.applyProposal(p2, target);
  storage.data['dusk.theme'] = JSON.stringify('obsidian');
  await assert.rejects(() => adapter.undo(), err => err?.code === 'UNDO_CONFLICT');
  assert.equal(JSON.parse(storage.data['dusk.theme']), 'obsidian');

  // 4. lore.saveSettings conflict
  const p3 = { action: 'control_dusk', method: 'lore.saveSettings', value: { scanDepth: 10, tokenBudget: 3000, recursive: true } };
  await adapter.applyProposal(p3, target);
  duskState.loreSettings = { scanDepth: 20, tokenBudget: 5000, recursive: false };
  await assert.rejects(() => adapter.undo(), err => err?.code === 'UNDO_CONFLICT');
  assert.equal(duskState.loreSettings.scanDepth, 20);
});

test('Audit #5, #6 & Minor #2/#3: toggle fields + setChipVisible + saveSettings->refresh() + re-entrancy guard + 1MiB/key spec', async () => {
  const { RisuHelperApp } = await import('../src/ui.js');
  const { createMockDocument } = await import('./helpers/mock-document.mjs');
  const { api, storage } = makeBaseHost({ attachDusk: true });
  const app = new RisuHelperApp(api, createMockDocument());
  const chipCalls = [];
  app.tracker.setChipVisible = async (v) => { chipCalls.push(Boolean(v)); app.tracker.showFloatingChip = Boolean(v); };

  try {
    // Minor #2: concurrent _ensureDuskInteropHost() shares one host instance
    const [h1, h2] = await Promise.all([app._ensureDuskInteropHost(), app._ensureDuskInteropHost()]);
    assert.ok(h1 && h1 === h2, 'concurrent _ensureDuskInteropHost must not spawn duplicate hosts');

    // #5: Dusk patch toggles showFloatingChip=false and calls tracker.setChipVisible(false)
    storage.data[`${DUSK_PATCH_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      values: { showFloatingChip: false, modelMode: 'submodel' },
      updatedAt: Date.now(),
    });
    await h1.checkNow();
    assert.equal(app.settings.showFloatingChip, false);
    assert.deepEqual(chipCalls, [false]);
    assert.equal(app.settings.modelMode, 'submodel');

    // #6: RisuHelper-side setting change + saveSettings() pushes updated values to da_interop:reg:risuhelper
    app.settings.modelMode = 'model';
    app.settings.discoveryModelMode = 'submodel';
    await app.saveSettings();
    await new Promise(r => setTimeout(r, 20));
    const regAfter = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(regAfter.values.modelMode, 'model');
    assert.equal(regAfter.values.discoveryModelMode, 'submodel');
    assert.equal(regAfter.values.maxLlmCalls, undefined, 'maxLlmCalls must not be exposed in Dusk interop settings');
  } finally {
    await app.destroy();
  }

  // Minor #3: dotted action key rejected & action result > 1 MiB rejected
  const hostSpec = await startRisuHelperInteropHost(api, {
    id: 'spec-test',
    version: '1.2.1',
    pollMs: 0,
    actionPollMs: 0,
    actions: [
      { key: 'bad.key', label: 'dotted', run: () => 'nope' },
      { key: 'huge_out', label: 'huge', run: () => 'x'.repeat(1100000) },
    ],
  });
  try {
    const regSpec = JSON.parse(storage.data[`${DUSK_REG_PREFIX}spec-test`]);
    assert.deepEqual(regSpec.actions.map(a => a.key), ['huge_out'], 'dotted action keys must be filtered out');
    storage.data[`${DUSK_ACTION_PREFIX}spec-test`] = JSON.stringify({
      rev: 1,
      key: 'huge_out',
      args: null,
      updatedAt: Date.now(),
    });
    await hostSpec.checkNow();
    const regHuge = JSON.parse(storage.data[`${DUSK_REG_PREFIX}spec-test`]);
    assert.equal(regHuge.actionError, 'result too large');
    assert.equal(regHuge.actionResult, null);
  } finally {
    hostSpec.stop();
  }
});

test('Audit #7: Dusk disabled/uninstalled (stale da_interop:dusk) detected via liveness probe, stale unanswered call, and auto-recovers on Dusk restart', async () => {
  // Case A: authorized Dusk stops replying -> silent verifyLiveness disables duskInterop without hanging 60s
  const { api, storage, duskState } = makeBaseHost({
    attachDusk: true,
    duskOptions: { authorized: true },
  });
  const adapter = new HostAdapter(api);
  adapter.dusk.stepMs = 5;
  await adapter.probeHostFlavor(null);
  assert.equal(adapter.hasCapability('duskInterop'), true);

  // Dusk is turned off (da_interop:dusk remains in pluginStorage, replies stop)
  duskState.dropReplies = true;
  const offlineManifest = await adapter.refreshDuskCapability({ verifyLiveness: true, timeoutMs: 30 });
  assert.equal(offlineManifest.available, false);
  assert.equal(offlineManifest.present, true);
  assert.equal(adapter.hasCapability('duskInterop'), false);

  // Case B: simulated reload after an unanswered stale call (>35s old) -> immediately offline without waiting
  const oldAt = Date.now() - 60000;
  duskState.republishManifest(oldAt - 5000);
  storage.data[`${DUSK_CALL_PREFIX}risuhelper`] = JSON.stringify({ rev: 99, method: 'dusk.info', params: null, at: oldAt });
  storage.data[`${DUSK_REPLY_PREFIX}risuhelper`] = JSON.stringify({ rev: 98, ok: true, result: {}, at: oldAt - 10000 });
  const reloadedManifest = await readDuskManifest(api);
  assert.equal(reloadedManifest.present, true);
  assert.equal(reloadedManifest.staleUnanswered, true);
  assert.equal(reloadedManifest.available, false);

  // Case C: user re-enables Dusk -> Dusk republishes da_interop:dusk with newer `at` -> auto-recovers immediately
  duskState.dropReplies = false;
  duskState.republishManifest(Date.now());
  const recovered = await adapter.refreshDuskCapability({ verifyLiveness: true, timeoutMs: 200 });
  assert.equal(recovered.available, true);
  assert.equal(adapter.hasCapability('duskInterop'), true);
});

