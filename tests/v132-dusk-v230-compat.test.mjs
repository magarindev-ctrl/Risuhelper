// Tests for v1.3.2 Dusk Atelier v2.3.0 (장기기억 1.0.0 · 프로바이더 0.2.12 · 기억카드 0.1.13) compatibility:
// 1. FocusTracker DOM isolation from Dusk Atelier [x-dusk] / [data-dusk] floating overlays & modals
// 2. DA Interop host action handshake: post-run actionRev (no race), actionFor, ack cleanup, actionsActive, 60s default timeout
// 3. read_dusk storage.keys prioritization ahead of Dusk v2.3.0 sharded embedding vector keys
// 4. 장기기억 1.0.0 memory.ask mood formatting + v2.3.0 skill/search routing (zero overhead when Dusk absent)
// 5. Bundled dist/risuhelper.js E2E with Dusk v2.3.0 + chipEdgeSnap bidirectional sync + quickAsk action + ack

import test from 'node:test';
import assert from 'node:assert/strict';
import { VERSION } from '../src/version.js';
import {
  DUSK_REG_PREFIX,
  DUSK_PATCH_PREFIX,
  DUSK_ACTION_PREFIX,
  DEFAULT_CALL_TIMEOUT_MS,
  startRisuHelperInteropHost,
} from '../src/dusk-interop.js';
import { inspectFocusedElement } from '../src/focus-detector.js';
import { executeReadTool } from '../src/read-tools.js';
import { selectSkills } from '../src/skills.js';
import { HostAdapter } from '../src/host-adapter.js';
import { attachMockDuskBridge } from './helpers/mock-dusk-bridge.mjs';
import { bootBundle, createMemoryStorage, tick } from './helpers/boot-bundle.mjs';

function makeSafeEl({ tag = 'div', attrs = {}, text = '', children = [], parent = null } = {}) {
  const attrStr = Object.entries(attrs)
    .map(([k, v]) => (v === '' ? k : `${k}="${String(v).replace(/"/g, '&quot;')}"`))
    .join(' ');
  const outer = `<${tag}${attrStr ? ' ' + attrStr : ''}>${text}</${tag}>`;
  const el = {
    async nodeName() { return tag.toUpperCase(); },
    async getOuterHTML() { return outer; },
    async innerText() { return text; },
    async textContent() { return text; },
    async getClassName() { return String(attrs.class || ''); },
    async getParent() { return parent; },
    async getChildren() {
      return {
        async length() { return children.length; },
        async at(i) { return children[i] || null; },
      };
    },
    async querySelector() { return null; },
  };
  el._setParent = (p) => { parent = p; };
  el._setChildren = (c) => { children = c; };
  return el;
}

test('Dusk v2.3.0 DOM isolation: inspectFocusedElement ignores inputs on or nested inside [x-dusk] and [data-dusk] overlays', async () => {
  // Simulate Dusk Atelier v2.3.0 floating Rune Ask popup / Genre Lore modal with a label "설명"
  const modalRoot = makeSafeEl({ tag: 'div', attrs: { 'x-dusk': 'rune-popup' } });
  const formBox = makeSafeEl({ tag: 'div', attrs: { class: 'modal-body' }, parent: modalRoot });
  const lbl = makeSafeEl({ tag: 'span', text: '설명', parent: formBox });
  const duskTextarea = makeSafeEl({ tag: 'textarea', attrs: { placeholder: '루네에게 묻기...' }, parent: formBox });
  formBox._setChildren([lbl, duskTextarea]);
  modalRoot._setChildren([formBox]);

  const fakeDocDusk = {
    async querySelector() { return duskTextarea; },
  };
  const resDusk = await inspectFocusedElement(fakeDocDusk);
  assert.equal(resDusk, null, 'textarea inside [x-dusk] popup must never be misclassified as a RisuAI edit target');

  // Direct [data-dusk] input must also be ignored
  const dataDuskInput = makeSafeEl({ tag: 'input', attrs: { 'data-dusk': 'genre-key', type: 'text' } });
  const fakeDocDataDusk = { async querySelector() { return dataDuskInput; } };
  assert.equal(await inspectFocusedElement(fakeDocDataDusk), null);

  // Regular RisuAI character description textarea (no x-dusk/data-dusk ancestor) still detects normally!
  const charRoot = makeSafeEl({ tag: 'div', attrs: { class: 'char-config' } });
  const charLbl = makeSafeEl({ tag: 'span', text: '설명', parent: charRoot });
  const charTa = makeSafeEl({ tag: 'textarea', attrs: { class: 'desc-input' }, parent: charRoot });
  charRoot._setChildren([charLbl, charTa]);
  const fakeDocRisu = { async querySelector() { return charTa; } };
  const resRisu = await inspectFocusedElement(fakeDocRisu);
  assert.ok(resRisu && resRisu.fieldKey === 'desc', 'normal RisuAI desc textarea must still detect cleanly');
});

test('DA Interop action handshake: post-run actionRev (no race on concurrent refresh), actionFor, ack cleanup, actionsActive, and 60s default timeout', async () => {
  assert.equal(DEFAULT_CALL_TIMEOUT_MS, 60000, 'default timeout must match official Dusk 60s approval window');

  const storage = createMemoryStorage();
  attachMockDuskBridge(storage, { version: '2.3.0', authorized: true });
  const api = { pluginStorage: storage };

  let resolveAction;
  let hostRef = null;
  let regDuringRun = null;

  hostRef = await startRisuHelperInteropHost(api, {
    id: 'risuhelper',
    version: '1.3.2',
    pollMs: 0,
    actionPollMs: 0,
    actions: [
      {
        key: 'slow_open',
        label: '느린 열기',
        run: async () => {
          // Trigger a concurrent refresh() BEFORE the action completes -> actionRev MUST NOT have advanced yet!
          await hostRef.refresh();
          regDuringRun = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
          await new Promise(r => { resolveAction = r; });
          return { opened: true, payload: 'ok-v230' };
        },
      },
    ],
  });

  try {
    const regInit = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.deepEqual(regInit.actionsActive, ['slow_open']);
    assert.equal(regInit.actionRev, 0);

    // Dusk issues action rev 1
    storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      key: 'slow_open',
      args: null,
      updatedAt: Date.now(),
    });

    const checkPromise = hostRef.checkNow();
    await tick(15);
    assert.ok(regDuringRun, 'concurrent refresh ran while action was in flight');
    assert.equal(regDuringRun.actionRev, 0, 'actionRev must NOT advance before act.run() finishes');

    resolveAction();
    await checkPromise;

    const regAfter = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(regAfter.actionRev, 1);
    assert.equal(regAfter.actionFor, 1);
    assert.deepEqual(regAfter.actionResult, { opened: true, payload: 'ok-v230' });
    assert.equal(regAfter.actionError, null);

    // Dusk writes ack: 1 -> next checkNow() clears cached actionResult from shared pluginStorage
    storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      ack: 1,
      key: 'slow_open',
      updatedAt: Date.now(),
    });
    await hostRef.checkNow();
    const regAcked = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(regAcked.actionRev, 1);
    assert.equal(regAcked.actionFor, 1);
    assert.equal(regAcked.actionResult, null, 'actionResult must be cleared once Dusk writes ack >= actionFor');
  } finally {
    hostRef.stop();
  }
});

test('Dusk v2.3.0 storage.keys ordering keeps config keys ahead of sharded embedding vector keys, and memory.ask renders mood + v2.3.0 routing works', async () => {
  const storage = createMemoryStorage();
  const extraStorage = {};
  // Seed 220 sharded embedding cache keys BEFORE real setting keys
  for (let i = 0; i < 220; i++) {
    extraStorage[`dusk.mem.vec.chat0.shard_${i}`] = [0.1, 0.2];
  }
  extraStorage['dusk.mem.vec.chat0.m'] = { shards: 220 };
  extraStorage['dusk.genre.lore'] = { enabled: true };
  extraStorage['dusk.quirks.cfg'] = { on: true };

  attachMockDuskBridge(storage, {
    version: '2.3.0',
    authorized: true,
    duskStorage: extraStorage,
    memoryAskMood: '장난기',
  });

  const api = {
    pluginStorage: storage,
    async getCharacter() { return { name: '세라', desc: '', globalLore: [], customscript: [], triggerscript: [], chats: [{ id: 'c0', message: [] }], chatPage: 0 }; },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
  };
  const adapter = new HostAdapter(api);
  await adapter.refreshDuskCapability();

  // 1. storage.keys with small maxChars still preserves real setting keys ahead of 220 vector shard keys!
  const keysRes = await executeReadTool(adapter, {
    tool: 'read_dusk',
    args: { method: 'storage.keys', maxChars: 1000 },
  });
  assert.equal(keysRes.ok, true);
  assert.equal(keysRes.result.version, '2.3.0');
  const payloadStr = keysRes.result.resultPreview || JSON.stringify(keysRes.result.result);
  assert.match(payloadStr, /dusk\.genre\.lore/, 'setting key must appear before truncated vector shards');
  assert.match(payloadStr, /dusk\.quirks\.cfg/, 'setting key must appear before truncated vector shards');

  // 2. 장기기억 1.0.0 memory.ask mood is rendered in applyControlDusk message!
  const askRes = await adapter.applyProposal(
    { action: 'control_dusk', method: 'memory.ask', question: '어제 무슨 일 있었어?' },
    { targetKind: 'general' }
  );
  assert.equal(askRes.ok, true);
  assert.match(askRes.message, /루네 응답 \[장난기\] \(출처 1건\):/);

  // 3. Dusk v2.3.0 / 장기기억 1.0.0 routing keywords activate dusk_interop ONLY when Dusk is present
  const duskQueries = [
    '장르 로어 설정 확인해 줘',
    '버릇 교정 켜져 있어?',
    '연애 범위 설정 보고 싶어',
    'Gemini 4 캐시 이어붙이기 상태 알려줘',
    '채팅별 기억 끄기 확인해 줘',
  ];
  for (const q of duskQueries) {
    const withDusk = selectSkills({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      userInput: q,
      capabilities: { duskInterop: true },
    });
    assert.ok(withDusk.includes('dusk_interop'), `with Dusk present, "${q}" must route dusk_interop`);

    const withoutDusk = selectSkills({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      userInput: q,
      capabilities: { duskInterop: false },
    });
    assert.ok(!withoutDusk.includes('dusk_interop'), `without Dusk, "${q}" must keep zero Dusk overhead`);
  }
});

test('Bundled dist/risuhelper.js E2E: Dusk Atelier v2.3.0 status, chipEdgeSnap bidirectional sync, quick_ask action, and ack cleanup', async () => {
  const storage = createMemoryStorage();
  attachMockDuskBridge(storage, {
    version: '2.3.0',
    authorized: true,
    memoryAskMood: '반짝',
  });

  const ui = await bootBundle({
    storage,
    runLLMModel: async () => '확인 완료',
  });

  try {
    await ui.waitFor(() => Boolean(storage.data[`${DUSK_REG_PREFIX}risuhelper`]), 'da_interop:reg:risuhelper registered');
    const reg0 = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(reg0.version, VERSION);
    assert.deepEqual(reg0.actionsActive, ['open', 'quick_ask']);
    assert.ok(reg0.fields.some(f => f.key === 'chipEdgeSnap' && f.type === 'toggle'));
    assert.equal(reg0.values.chipEdgeSnap, false);

    // ☰ menu reflects Dusk Atelier v2.3.0 dynamically
    await ui.click('☰');
    await ui.waitFor(() => ui.bodyText().includes('Dusk Atelier v2.3.0'), 'Dusk v2.3.0 badge shown in menu');

    // Dusk patches chipEdgeSnap: true -> persists floatingChipPos.edge === 'right'
    storage.data[`${DUSK_PATCH_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      values: { chipEdgeSnap: true },
      updatedAt: Date.now(),
    });
    await ui.waitFor(() => {
      const saved = storage.data.risuhelper_state_v1 ? JSON.parse(storage.data.risuhelper_state_v1) : null;
      return saved?.floatingChipPos?.edge === 'right';
    }, 'chipEdgeSnap patch applied from Dusk', 5000);

    const reg1 = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
    assert.equal(reg1.values.chipEdgeSnap, true);

    // Dusk triggers quick_ask action -> receives actionFor: 1 and version: '1.3.2', then ack clears actionResult
    storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      key: 'quick_ask',
      args: null,
      updatedAt: Date.now(),
    });
    await ui.waitFor(() => {
      const r = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
      return r.actionRev === 1 && r.actionFor === 1 && r.actionResult?.quickAsk === true;
    }, 'quick_ask action completed with actionFor', 4000);

    storage.data[`${DUSK_ACTION_PREFIX}risuhelper`] = JSON.stringify({
      rev: 1,
      ack: 1,
      key: 'quick_ask',
      updatedAt: Date.now(),
    });
    await ui.waitFor(() => {
      const r = JSON.parse(storage.data[`${DUSK_REG_PREFIX}risuhelper`]);
      return r.actionFor === 1 && r.actionResult === null;
    }, 'ack cleared actionResult', 4000);
  } finally {
    await ui.unload();
  }
});
