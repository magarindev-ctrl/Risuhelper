// Tests for Dusk Atelier v2.4.73 compatibility:
// 1. Plugin v3 header //@allowed-ipc dusk_atelier (<= 500B) & RisuNest da-interop IPC bridge
// 2. RisuNest local storage loss recovery (manual dusk.info ping, rev floor, manifest reconstruction)
// 3. Secret & internal key filtering (validateDuskStorageKey + storage.keys) & RisuNest null/raw protection
// 4. memory.current Promise-bug fallback (readDuskCurrentChat + risupotWikiScopeId safety)
// 5. Dusk v2.4.73 DOM isolation (extra overlays + body[x-dusk-st][x-dusk-fold] Stealth safety)
// 6. Local read_dusk({ method: 'ui.guide', query }) accurate v2.4.73 menu map, choseong, 6 addon states, 0 bridge calls
// 7. Bundled dist/risuhelper.js RisuNest IPC E2E (bootstrap, INFO push, manual reconnect, clean unload)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DUSK_BRIDGE_KEY,
  DUSK_CALL_PREFIX,
  DUSK_REPLY_PREFIX,
  DUSK_REG_PREFIX,
  DUSK_PATCH_PREFIX,
  DUSK_ACTION_PREFIX,
  DUSK_PERMS_KEY,
  ensureRisuNestDuskIpc,
  stopRisuNestDuskIpc,
  isRisuNestIpcActive,
  validateDuskStorageKey,
  startRisuHelperInteropHost,
} from '../src/dusk-interop.js';
import {
  DUSK_UI_VERSION,
  DUSK_ADDONS,
  DUSK_TABS,
  describeDuskTab,
  searchDuskUiGuide,
} from '../src/dusk-ui-guide.js';
import { inspectFocusedElement } from '../src/focus-detector.js';
import { executeReadTool, inferSkillsFromToolBatch } from '../src/read-tools.js';
import { selectSkills } from '../src/skills.js';
import { HostAdapter } from '../src/host-adapter.js';
import { attachMockDuskBridge } from './helpers/mock-dusk-bridge.mjs';
import { bootBundle, createMemoryStorage, tick } from './helpers/boot-bundle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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

/**
 * Simulates RisuNest isolated pluginStorage + `da-interop` channel IPC between
 * `dusk_atelier` (using v2.4.73 interopbridge semantics) and `risuhelper`.
 */
function createRisuNestPair({ duskVersion = '2.4.73', preBound = false, initialReplyRev = 0, rawStorageKeys = {} } = {}) {
  const listeners = new Map();
  const duskStorage = createMemoryStorage();
  const helperStorage = createMemoryStorage();
  const bind = preBound ? { risuhelper: 'risuhelper' } : {};
  const methods = [
    { name: 'dusk.info', kind: 'read', desc: 'Dusk 버전과 메서드 목록' },
    { name: 'dusk.addons', kind: 'read', desc: '설치된 Dusk 애드온' },
    { name: 'memory.current', kind: 'read', desc: '지금 채팅' },
    { name: 'memory.folder', kind: 'read', desc: '기억 폴더' },
    { name: 'memory.patch', kind: 'write', desc: '기억 폴더 수정' },
    { name: 'storage.keys', kind: 'read', desc: 'Dusk 저장 키 목록' },
    { name: 'storage.get', kind: 'read', desc: 'Dusk 저장 값 읽기' },
    { name: 'storage.set', kind: 'write', desc: 'Dusk 저장 값 쓰기' },
    { name: 'ui.open', kind: 'ui', desc: 'Dusk 화면 열기' },
  ];
  const manifestObj = { spec: 1, version: duskVersion, methods, at: Date.now() };
  duskStorage.data[DUSK_BRIDGE_KEY] = JSON.stringify(manifestObj);
  for (const [k, v] of Object.entries(rawStorageKeys)) {
    duskStorage.data[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  if (initialReplyRev > 0) {
    duskStorage.data[`${DUSK_REPLY_PREFIX}risuhelper`] = JSON.stringify({
      rev: initialReplyRev, ok: true, result: null, error: null, at: Date.now(),
    });
  }

  let doneRev = initialReplyRev;
  const duskState = { postedToHelper: [], receivedCalls: [], receivedRegs: [] };

  const deliver = (from, to, ch, msg) => {
    const fn = listeners.get(`${to}|${ch}`);
    if (fn) {
      setTimeout(() => fn(JSON.parse(JSON.stringify(msg)), { sender: from }), 1);
    }
  };

  // Dusk's `da-interop` channel listener (matches Dusk `src/data/interopbridge.js` + `duskbridge.js`)
  listeners.set('dusk_atelier|da-interop', async (msg, info) => {
    const sender = String(info?.sender ?? '');
    const k = String(msg?.k ?? '');
    const v = msg?.v;
    const match = /^da_interop:(reg|call):([a-z0-9][a-z0-9._-]{1,63})$/.exec(k);
    if (!sender || !match || typeof v !== 'string') return;
    const [, kind, id] = match;
    if (bind[id] && bind[id] !== sender) return;
    if (!bind[id]) {
      bind[id] = sender;
      // Only pushes INFO automatically on first-time bind (matching Dusk interopbridge.js)
      const infoRaw = duskStorage.data[DUSK_BRIDGE_KEY];
      if (infoRaw != null) {
        duskState.postedToHelper.push({ k: DUSK_BRIDGE_KEY });
        deliver('dusk_atelier', sender, 'da-interop', { k: DUSK_BRIDGE_KEY, v: infoRaw });
      }
    }
    duskStorage.data[k] = v;
    if (kind === 'reg') {
      duskState.receivedRegs.push(JSON.parse(v));
      return;
    }
    if (kind === 'call') {
      const req = JSON.parse(v);
      duskState.receivedCalls.push(req);
      if (!Number.isInteger(req.rev) || req.rev <= doneRev) return;
      doneRev = req.rev;
      let ok = true;
      let result = null;
      let error = null;
      try {
        if (req.method === 'dusk.info') {
          result = { version: duskVersion, methods };
        } else if (req.method === 'dusk.addons') {
          result = [
            { id: 'memory', version: '1.5.5', on: true },
            { id: 'autoscroll', version: '0.3.1', on: false },
          ];
        } else if (req.method === 'memory.folder') {
          result = { cursor: { at: 10 }, wiki: { people: [] } };
        } else if (req.method === 'memory.patch') {
          result = true;
        } else if (req.method === 'storage.keys') {
          result = Object.keys(duskStorage.data).filter(key => /^(dusk[.\-]|rbm:|risupot\.)/.test(key));
        } else if (req.method === 'storage.get') {
          const raw = duskStorage.data[req.params?.key];
          if (raw == null || raw === '') result = null;
          else {
            try { result = JSON.parse(raw); } catch { result = null; }
          }
        } else if (req.method === 'storage.set') {
          const key = req.params?.key;
          if (req.params?.value === undefined) delete duskStorage.data[key];
          else duskStorage.data[key] = JSON.stringify(req.params.value);
          result = true;
        } else if (req.method === 'ui.open') {
          result = true;
        } else {
          ok = false;
          error = `unknown method: ${req.method}`;
        }
      } catch (err) {
        ok = false;
        error = String(err?.message || err);
      }
      const replyStr = JSON.stringify({ rev: req.rev, ok, result, error, at: Date.now() });
      const replyKey = `${DUSK_REPLY_PREFIX}${id}`;
      duskStorage.data[replyKey] = replyStr;
      duskState.postedToHelper.push({ k: replyKey });
      deliver('dusk_atelier', sender, 'da-interop', { k: replyKey, v: replyStr });
    }
  });

  const helperApi = {
    pluginStorage: helperStorage,
    async getRuntimeInfo() {
      return { app: { id: 'risunest', version: '1.6.0' } };
    },
    async addPluginChannelListener(ch, fn) {
      listeners.set(`risuhelper|${ch}`, fn);
      return () => {
        if (listeners.get(`risuhelper|${ch}`) === fn) listeners.delete(`risuhelper|${ch}`);
      };
    },
    async postPluginChannelMessage(to, ch, msg) {
      deliver('risuhelper', to, ch, msg);
    },
    async getChar() {
      return { chaId: 'char-nest-1', name: '네스트', chatPage: 0, chats: [{ id: 'chat-nest-1', name: '1화', message: [] }] };
    },
  };

  return {
    helperApi,
    helperStorage,
    duskStorage,
    duskState,
    listeners,
    sendFromDusk(k, obj, sender = 'dusk_atelier') {
      const v = typeof obj === 'string' ? obj : JSON.stringify(obj);
      deliver(sender, 'risuhelper', 'da-interop', { k, v });
    },
  };
}

test('Build header includes //@allowed-ipc dusk_atelier within RisuAI 500-byte limit', () => {
  const bundlePath = path.join(ROOT, 'dist', 'risuhelper.js');
  const head = fs.readFileSync(bundlePath, 'utf8').split('\n').slice(0, 12);
  const headerLines = head.filter(l => l.startsWith('//@'));
  assert.ok(headerLines.includes('//@allowed-ipc dusk_atelier'), 'dist/risuhelper.js must declare //@allowed-ipc dusk_atelier');
  const headerBytes = Buffer.byteLength(headerLines.join('\n') + '\n', 'utf8');
  assert.ok(headerBytes <= 500, `header exceeds 500B: ${headerBytes}`);
});

test('RisuNest da-interop IPC: bootstrap reg -> INFO push, call/reply, sender guard, non-RisuNest no-op, and clean stop', async () => {
  // Non-RisuNest host must never activate IPC
  let nonNestListenerCalls = 0;
  const risuApi = {
    pluginStorage: createMemoryStorage(),
    async addPluginChannelListener() { nonNestListenerCalls++; },
    async postPluginChannelMessage() {},
  };
  assert.equal(await ensureRisuNestDuskIpc(risuApi, { app: { id: 'risuai' } }), false);
  assert.equal(isRisuNestIpcActive(risuApi), false);
  assert.equal(nonNestListenerCalls, 0);

  // RisuNest host with isolated storages
  const pair = createRisuNestPair({ duskVersion: '2.4.73', preBound: false });
  const adapter = new HostAdapter(pair.helperApi);
  let manifestEvents = 0;
  adapter.onDuskManifest = (m) => { if (m?.available) manifestEvents++; };

  // probeHostFlavor itself stays pure read-only (does NOT register IPC listener)
  await adapter.probeHostFlavor(null);
  assert.equal(isRisuNestIpcActive(pair.helperApi), false);

  // Explicit startDuskIpc activates channel listener
  assert.equal(await adapter.startDuskIpc(), true);
  assert.equal(isRisuNestIpcActive(pair.helperApi), true);

  // Bootstrapping host registration sends da_interop:reg:risuhelper -> Dusk pushes da_interop:dusk
  const host = await startRisuHelperInteropHost(pair.helperApi, {
    id: 'risuhelper',
    version: '1.3.9',
    pollMs: 0,
    actionPollMs: 0,
    actions: [{ key: 'ping', label: 'Ping', run: async () => ({ pong: true }) }],
  });
  assert.ok(host, 'RisuNest bootstrap should register even before local da_interop:dusk exists');
  await tick(30);

  assert.ok(manifestEvents >= 1, 'onDuskManifest should fire when Dusk pushes da_interop:dusk');
  assert.equal(adapter.getCapabilities().duskInterop, true);
  assert.equal(adapter.getDuskManifest().version, '2.4.73');

  // Spoofed sender must be ignored
  pair.sendFromDusk(DUSK_BRIDGE_KEY, { spec: 1, version: '9.9.9-evil', methods: [], at: Date.now() + 9999 }, 'evil_plugin');
  await tick(20);
  assert.equal(adapter.getDuskManifest().version, '2.4.73');

  // Call/reply works across isolated storages
  const addons = await adapter.dusk.call('dusk.addons', null);
  assert.equal(addons.length, 2);
  assert.equal(addons[0].id, 'memory');

  // Patch & action pushed from Dusk over IPC are handled by RisuHelper host
  pair.sendFromDusk(`${DUSK_ACTION_PREFIX}risuhelper`, { rev: 1, key: 'ping', args: null, updatedAt: Date.now() });
  await tick(20);
  await host.checkNow();
  const reg = JSON.parse(pair.helperStorage.data[`${DUSK_REG_PREFIX}risuhelper`]);
  assert.deepEqual(reg.actionResult, { pong: true });

  host.stop();
  await adapter.stopDuskIpc();
  assert.equal(isRisuNestIpcActive(pair.helperApi), false);
  assert.equal(pair.listeners.has('risuhelper|da-interop'), false);
});

test('RisuNest recovery: manual reconnect reconstructs missing local da_interop:dusk with Date.now() rev floor', async () => {
  // Dusk already bound risuhelper previously and retains reply.rev = 500; helper storage was wiped.
  const pair = createRisuNestPair({ duskVersion: '2.4.73', preBound: true, initialReplyRev: 500 });
  const adapter = new HostAdapter(pair.helperApi);
  await adapter.probeHostFlavor(null);
  await adapter.startDuskIpc();

  try {
    // Automatic liveness probe must NOT send an unverified ping (no permission popup spam)
    const autoManifest = await adapter.refreshDuskCapability({ forceProbe: true, verifyLiveness: true, allowUnverifiedPing: false });
    assert.equal(autoManifest.present, false);
    assert.equal(pair.duskState.receivedCalls.length, 0);

    // Manual reconnect (allowUnverifiedPing: true) calls dusk.info with rev > 500 and reconstructs da_interop:dusk
    const manualManifest = await adapter.refreshDuskCapability({
      forceProbe: true,
      verifyLiveness: true,
      allowUnverifiedPing: true,
      timeoutMs: 2000,
    });
    assert.equal(manualManifest.available, true);
    assert.equal(manualManifest.present, true);
    assert.equal(manualManifest.version, '2.4.73');
    assert.equal(pair.duskState.receivedCalls.length, 1);
    assert.ok(pair.duskState.receivedCalls[0].rev > 500, 'rev floor must exceed Dusk retained reply.rev');
    assert.ok(pair.helperStorage.data[DUSK_BRIDGE_KEY], 'local da_interop:dusk must be reconstructed');
  } finally {
    await adapter.stopDuskIpc();
  }
});

test('Secret & internal keys are blocked in validateDuskStorageKey and filtered from storage.keys; RisuNest blocks ambiguous null/raw storage edits & Undo', async () => {
  const blockedKeys = [
    'dusk.protlink.links',
    'dusk.cellar.auth',
    'dusk.cellar.key',
    'dusk.api_key',
    'dusk.apiKey',
    'dusk.token',
    'dusk.password',
    'dusk.secret.v1',
    'dusk.web.v1',
    DUSK_PERMS_KEY,
    'dusk-interop-bind',
  ];
  for (const k of blockedKeys) {
    assert.equal(validateDuskStorageKey(k).ok, false, `must block secret/internal key: ${k}`);
  }
  assert.equal(validateDuskStorageKey('dusk.ui.theme').ok, true);
  assert.equal(validateDuskStorageKey('rbm:ui:v1').ok, true);

  // Single secret key returned by storage.keys (length === 1, no shard keys) must still be filtered out!
  const sharedStorage = createMemoryStorage();
  attachMockDuskBridge(sharedStorage, {
    version: '2.4.73',
    authorized: true,
    extraStorage: {
      'dusk.cellar.auth': { secret: 'nope' },
      'dusk.safe.flag': { ok: true },
    },
  });
  const sharedApi = {
    pluginStorage: sharedStorage,
    async getChar() { return { chaId: 'c1', chats: [{ id: 'ch1', message: [] }], chatPage: 0 }; },
  };
  const sharedAdapter = new HostAdapter(sharedApi);
  await sharedAdapter.probeHostFlavor(null);
  // Override call directly to verify filtering even when Dusk returns a 1-element array containing only a secret key
  const origCall = sharedAdapter.dusk.call.bind(sharedAdapter.dusk);
  sharedAdapter.dusk.call = async (m, p, o) => (m === 'storage.keys' ? ['dusk.cellar.auth'] : origCall(m, p, o));
  const keysSingle = await executeReadTool(sharedAdapter, { tool: 'read_dusk', args: { method: 'storage.keys' } });
  assert.equal(keysSingle.ok, true);
  assert.deepEqual(keysSingle.result.result, [], '1-item secret key list must be filtered completely');

  // RisuNest null/raw protection: raw string "on" returns null from storage.get while present in storage.keys -> blocked!
  const pair = createRisuNestPair({
    duskVersion: '2.4.73',
    preBound: true,
    rawStorageKeys: {
      'dusk.protlink.on': 'on', // raw non-JSON string!
      'dusk.json.cfg': { mode: 'safe' },
    },
  });
  const nestAdapter = new HostAdapter(pair.helperApi);
  await nestAdapter.probeHostFlavor(null);
  await nestAdapter.startDuskIpc();
  try {
    await nestAdapter.refreshDuskCapability({ forceProbe: true, verifyLiveness: true, allowUnverifiedPing: true, timeoutMs: 2000 });

    // Existing raw non-JSON key -> blocked in planControlDusk
    const rawPrev = await nestAdapter.previewProposal({
      action: 'control_dusk',
      method: 'storage.set',
      key: 'dusk.protlink.on',
      value: 'off',
    }, null);
    assert.equal(rawPrev.ok, false);
    assert.match(rawPrev.error, /RisuNest|원문 문자열/);

    // Non-existent key (null from storage.get AND absent from storage.keys) -> allowed
    const newPrev = await nestAdapter.previewProposal({
      action: 'control_dusk',
      method: 'storage.set',
      key: 'dusk.new.pref',
      value: { enabled: true },
    }, null);
    assert.equal(newPrev.ok, true);

    // Saving JSON null on RisuNest is blocked because post-write Undo cannot distinguish null vs raw string
    const nullSavePrev = await nestAdapter.previewProposal({
      action: 'control_dusk',
      method: 'storage.set',
      key: 'dusk.json.cfg',
      value: null,
    }, null);
    assert.equal(nullSavePrev.ok, false);
    assert.match(nullSavePrev.error, /JSON null/);

    // memory.patch with value: null MUST still be allowed on RisuNest
    const memNullPrev = await nestAdapter.previewProposal({
      action: 'control_dusk',
      method: 'memory.patch',
      chaId: 'char-nest-1',
      chatId: 'chat-nest-1',
      path: ['cursor'],
      value: null,
    }, null);
    assert.equal(memNullPrev.ok, true, 'memory.patch({ value: null }) must remain allowed on RisuNest');

    // Existing JSON key -> apply works, then transient bridge error preserves Undo record while raw string triggers UNDO_CONFLICT
    const applyRes = await nestAdapter.applyProposal({
      action: 'control_dusk',
      method: 'storage.set',
      key: 'dusk.json.cfg',
      value: { mode: 'updated' },
    }, null);
    assert.equal(applyRes.ok, true);
    assert.deepEqual(JSON.parse(pair.duskStorage.data['dusk.json.cfg']), { mode: 'updated' });

    // Transient Dusk error during Undo must throw without deleting the Undo entry
    const origNestCall = nestAdapter.dusk.call.bind(nestAdapter.dusk);
    nestAdapter.dusk.call = async (m, p, o) => {
      if (m === 'storage.get') throw new Error('[Dusk Atelier] denied');
      return origNestCall(m, p, o);
    };
    await assert.rejects(() => nestAdapter.undo(), /denied/);
    assert.equal(nestAdapter.undoUnitCount(), 1, 'transient bridge failure must preserve Undo record');
    nestAdapter.dusk.call = origNestCall;

    // Simulate external change turning key into raw non-JSON string -> Undo refuses to overwrite with UNDO_CONFLICT
    pair.duskStorage.data['dusk.json.cfg'] = 'raw_external_string';
    await assert.rejects(() => nestAdapter.undo(), err => err?.code === 'UNDO_CONFLICT');
    assert.equal(pair.duskStorage.data['dusk.json.cfg'], 'raw_external_string', 'Undo must not overwrite external raw non-JSON string');

    // Manual reconnect failure on RisuNest keeps Dusk unresponsive on subsequent refreshDuskCapability()
    nestAdapter.dusk.call = async (m, p, o) => {
      if (m === 'dusk.info') throw new Error('[Dusk Atelier] denied');
      return origNestCall(m, p, o);
    };
    const failedManual = await nestAdapter.refreshDuskCapability({
      forceProbe: true, verifyLiveness: true, allowUnverifiedPing: true, timeoutMs: 500,
    });
    assert.equal(failedManual.available, false);
    const nextCheck = await nestAdapter.refreshDuskCapability();
    assert.equal(nextCheck.available, false, 'failed manual reconnect must stay unavailable until Dusk restarts or user retries');
    nestAdapter.dusk.call = origNestCall;
  } finally {
    await nestAdapter.stopDuskIpc();
  }
});

test('memory.current Promise-bug fallback resolves active RisuAI chat and skips mismatched risupotWikiScopeId', async () => {
  const storage = createMemoryStorage();
  attachMockDuskBridge(storage, { version: '2.4.73', authorized: true });
  let activeChat = { id: 'chat-real-1', name: '현재 채팅', message: [] };
  const api = {
    pluginStorage: storage,
    async getChar() { return { chaId: 'char-real-1', name: '아리아', chatPage: 0, chats: [activeChat] }; },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
  };
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(null);

  // Simulate Dusk v2.4.73 unawaited Promise bug: memory.current returns {}
  const origCall = adapter.dusk.call.bind(adapter.dusk);
  let lastFolderParams = null;
  adapter.dusk.call = async (method, params, opts) => {
    if (method === 'memory.current') return {};
    if (method === 'memory.folder') {
      lastFolderParams = params;
      return { wiki: { people: [] } };
    }
    return origCall(method, params, opts);
  };

  // Direct read_dusk({ method: 'memory.current' }) falls back to active char/chat
  const curRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'memory.current' } });
  assert.equal(curRes.ok, true);
  assert.deepEqual(curRes.result.result, { chaId: 'char-real-1', chatId: 'chat-real-1' });

  // read_dusk({ method: 'memory.folder' }) auto-fills chaId/chatId via fallback
  const folderRes = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'memory.folder' } });
  assert.equal(folderRes.ok, true);
  assert.deepEqual(lastFolderParams, { chaId: 'char-real-1', chatId: 'chat-real-1' });

  // Branched/copied chat with mismatched risupotWikiScopeId must refuse fallback & block unbound candidate/mergeSplits
  activeChat = { id: 'chat-branch-2', risupotWikiScopeId: 'chat-origin-1', name: '분기 채팅', message: [] };
  const scopedCur = await executeReadTool(adapter, { tool: 'read_dusk', args: { method: 'memory.current' } });
  assert.equal(scopedCur.ok, true);
  assert.equal(scopedCur.result.result, null, 'must skip fallback when risupotWikiScopeId !== chat.id');

  const candBlocked = await adapter.previewProposal({
    action: 'control_dusk', method: 'memory.candidate', k: '아린', candidateAction: 'ignore',
  }, null);
  assert.equal(candBlocked.ok, false);
  const mergeBlocked = await adapter.previewProposal({
    action: 'control_dusk', method: 'memory.mergeSplits',
  }, null);
  assert.equal(mergeBlocked.ok, false);

  // memory.retry blocks if active chat switches between preview and apply
  activeChat = { id: 'chat-a', name: '채팅 A', message: [] };
  const retryPrev = await adapter.previewProposal({ action: 'control_dusk', method: 'memory.retry' }, null);
  assert.equal(retryPrev.ok, true);
  assert.match(retryPrev.warning, /승인 시점에 열린 채팅/);
  activeChat = { id: 'chat-b', name: '채팅 B', message: [] };
  await assert.rejects(
    () => adapter.applyProposal(
      { action: 'control_dusk', method: 'memory.retry' },
      null,
      { hostBinding: retryPrev.hostBinding }
    ),
    /재기록 대상 채팅/
  );
});

test('Dusk v2.4.73 DOM isolation ignores new overlay attributes while preserving detection under Stealth body[x-dusk-st][x-dusk-fold]', async () => {
  // All new Dusk v2.4.73 overlay containers must be ignored
  const overlayAttrs = [
    { 'x-dusk-ai-stop': '' },
    { 'x-dusk-as': 'bar' },
    { 'x-dusk-update-toast': '' },
    { 'x-dusk-retry-toast': '' },
    { 'data-dusk-widgethome': '1' },
    { 'x-dusk': 'stealth-pop' },
  ];
  for (const attrs of overlayAttrs) {
    const root = makeSafeEl({ tag: 'div', attrs });
    const ta = makeSafeEl({ tag: 'textarea', attrs: { class: 'text-input-area' }, parent: root });
    root._setChildren([ta]);
    const res = await inspectFocusedElement({ async querySelector() { return ta; } });
    assert.equal(res, null, `must ignore input inside ${JSON.stringify(attrs)}`);
  }

  // CRITICAL: Dusk Stealth sets x-dusk-st & x-dusk-fold directly on <body>!
  // Normal RisuAI chat_input & char desc inside <body x-dusk-st="1" x-dusk-fold="1"> MUST STILL DETECT!
  const htmlEl = makeSafeEl({ tag: 'html', attrs: { 'x-dusk': 'theme' } });
  const stealthBody = makeSafeEl({
    tag: 'body',
    attrs: { 'x-dusk-st': '1', 'x-dusk-fold': '1', 'x-dusk': 'body-flag' },
    parent: htmlEl,
  });
  const chatWrap = makeSafeEl({ tag: 'div', attrs: { class: 'chat-input' }, parent: stealthBody });
  const chatTa = makeSafeEl({ tag: 'textarea', attrs: { class: 'text-input-area' }, parent: chatWrap });
  chatWrap._setChildren([chatTa]);
  stealthBody._setChildren([chatWrap]);

  const chatRes = await inspectFocusedElement({ async querySelector() { return chatTa; } });
  assert.ok(chatRes && chatRes.targetKind === 'chat_input', 'chat_input under Stealth body[x-dusk-st][x-dusk-fold] must still detect!');
});

test('read_dusk({ method: "ui.guide", query }): 0 bridge calls, verified v2.4.73 menu paths, choseong, 6 addon states, search_workspace & ui.open preview', async () => {
  // Verify exact counts from Dusk v2.4.73 source
  assert.equal(DUSK_UI_VERSION, '2.4.73');
  assert.equal(Object.keys(DUSK_ADDONS).length, 14);
  assert.equal(Object.keys(DUSK_TABS).length, 25);

  // Build mock adapter that THROWS if refreshDuskCapability() or dusk.call() is ever touched!
  let bridgeCalls = 0;
  let refreshCalls = 0;
  const mockAdapter = {
    hasCapability: (c) => c === 'duskInterop',
    getCapabilities: () => ({ duskInterop: true }),
    getDuskManifest: () => ({ available: true, version: '2.4.73', methods: [] }),
    async refreshDuskCapability() { refreshCalls++; throw new Error('ui.guide must NOT call refreshDuskCapability'); },
    dusk: {
      async call() { bridgeCalls++; throw new Error('ui.guide must NOT call dusk bridge'); },
    },
  };

  const readCache = new Map();
  const guideCall = (query, extra = {}) => executeReadTool(
    mockAdapter,
    { tool: 'read_dusk', args: { method: 'ui.guide', query, ...extra } },
    { _readCache: readCache }
  );

  // Empty query -> section overview, 0 bridge calls
  const overview = await guideCall('');
  assert.equal(overview.ok, true);
  assert.ok(overview.result.sections['홈'] && overview.result.sections['작업실']);

  // Verified v2.4.73 menu paths (including stale featurefind corrections & Korean particles/choseong)
  const expectations = [
    ['캐싱만 쓰기', '홈 › 장기 기억 (모든 채팅)', 'home'],
    ['Gemini 3 PDF', '홈 › 캐시·PDF › Gemini 3 PDF 모드', 'home'],
    ['보조 PDF', '홈 › 캐시·PDF › 장기기억 PDF (보조 모델)', 'home'],
    ['자동 맞춤', '홈 › 캐시·PDF › 하나씩 정하기 (문제 확인용) › 자동 맞춤', 'home'],
    ['학습식 유동 지침', '홈 › 캐시·PDF › 하나씩 정하기 (문제 확인용) › 학습식 유동 지침', 'home'],
    ['ㅋㅅ ㅇㅈ', '홈 › 캐시·PDF › 캐시 유지 (Gemini)', 'home'],
    ['더스크에서 캐시 유지가 어디 있어?', '홈 › 캐시·PDF › 캐시 유지 (Gemini)', 'home'],
    ['옛 대화 자르기', '기억 › 장기 기억 › 설정 › 기록 › 옛 대화 자르기', 'memory'],
    ['대화 기록 한도', '기억 › 장기 기억 › 설정 › 비용·속도 › 대화 기록 한도', 'memory'],
    ['세계 탭', '기억 › 장기 기억 › 설정 › 목표·전개 › 세계 탭 (장소·물건·세력·목표·소문)', 'memory'],
    ['인물 위키 프롬프트', '기억 › 장기 기억 › 설정 › 목표·전개 › 기억·인물 위키 프롬프트', 'memory'],
    ['인물 위키 고급', '기억 › 장기 기억 › 설정 › 기록 › 인물 위키 설정 › 고급', 'memory'],
    ['봇 맞춤 페르소나', '홈 › 빠른 설정 › 플로팅 버튼 페르소나 칸', 'home'],
    ['ㅇㅌㅅㅋㄹ', '홈 › 빠른 설정 › 오토 스크롤', 'addon-autoscroll'],
    ['오토 스크롤이 어디서 켜?', '홈 › 빠른 설정 › 오토 스크롤', 'addon-autoscroll'],
    ['인물 속마음 보기', '홈 › 빠른 설정 › 인물 속마음 보기', 'addon-innerthought'],
    ['모듈 호환', '홈 › 애드온 › 관리 › 모듈 호환 › 열기 › 설정할 봇 › 이 봇에서 모듈 호환 쓰기', 'addon-modcompat'],
    ['루네 점검', '기억 › 장기 기억 › 한눈에 › 도구 › 루네 점검', 'memory'],
    ['이름 겹침', '관리 › 폴더 관리/쉬운 로어북 › 책(봇) 펼치기 › 봇 › 이름 겹침 막기', 'easylore'],
    ['링크 추가', '관리 › ProtLink+ › 사용 › 링크 추가', 'protlink'],
    ['더스크 열기', '리스 메뉴 › Dusk Atelier', 'home'],
    ['Dusk 열기', '리스 메뉴 › Dusk Atelier', 'home'],
    ['장기 기억 켜기', '홈 › 장기 기억 (모든 채팅)', 'home'],
    ['세계 탭이 어디 있어?', '기억 › 장기 기억 › 설정 › 목표·전개 › 세계 탭 (장소·물건·세력·목표·소문)', 'memory'],
    ['위젯 홈을 어디서 켜?', '작업실 › 설정 › 위젯 홈', 'settings'],
    ['장기 기억이 어디 있어?', '기억 › 장기 기억', 'memory'],
    ['루네에게 묻기', '채팅 › 플로팅 막대 › 기억 묻기 (루네)', null],
    ['리수폿 데이터 가져오기', '기억 › 장기 기억 › 설정 › 기록 › 인물 위키 설정 › 설정 › 가져오기 › 리수폿 데이터 가져오기', 'memory'],
  ];

  for (const [q, expectedPath, expectedTab] of expectations) {
    const r = await guideCall(q);
    assert.equal(r.ok, true, `ui.guide failed for "${q}"`);
    assert.ok(r.result.matches.length >= 1, `no match for "${q}"`);
    assert.equal(r.result.matches[0].path, expectedPath, `wrong path for "${q}"`);
    assert.equal(r.result.matches[0].tab, expectedTab, `wrong tab for "${q}"`);
  }
  assert.equal(bridgeCalls, 0);
  assert.equal(refreshCalls, 0);

  // Person wiki 고급 tab is independent of global advanced mode; 봇 맞춤 페르소나 is core (requires: [])
  const potAdv = (await guideCall('인물 위키 고급')).result.matches[0];
  assert.equal(potAdv.advanced, false);
  const botPersona = (await guideCall('봇 맞춤 페르소나')).result.matches[0];
  assert.deepEqual(botPersona.requires, []);

  // All 6 addon states: unknown, on, off, missing, blocked, retired
  assert.equal((await guideCall('오토 스크롤')).result.matches[0].addonState, 'unknown');
  readCache.set('duskAddonsSnapshot', [
    { id: 'memory', version: '1.5.5', on: false },
    { id: 'cards', version: '0.1.21', on: true },
    { id: 'autoscroll', version: '0.3.1', on: false },
    { id: 'stealth', version: '0.3.61', on: true },
  ]);
  assert.equal((await guideCall('더스크 스텔스')).result.matches[0].addonState, 'on');
  const offRes = (await guideCall('오토 스크롤')).result.matches[0];
  assert.equal(offRes.addonState, 'off');
  assert.equal(offRes.available, false);
  assert.match(offRes.fix, /스위치 켜기/);
  const missingRes = (await guideCall('인물 속마음 보기')).result.matches[0];
  assert.equal(missingRes.addonState, 'missing');
  assert.match(missingRes.fix, /받기/);
  const blockedRes = (await guideCall('기억 카드')).result.matches[0];
  assert.equal(blockedRes.addonState, 'blocked');
  assert.match(blockedRes.fix, /장기기억·관계도/);
  const retiredRes = (await guideCall('프로바이더')).result.matches[0];
  assert.equal(retiredRes.addonState, 'retired');
  assert.equal(retiredRes.retired, true);

  // Version mismatch notice
  const oldVerGuide = searchDuskUiGuide('캐싱 켜기', { manifest: { version: '2.3.0' } });
  assert.ok(oldVerGuide.guideVersionNote);

  // Real HostAdapter: discover includes localMethods without inflating totalMethods; dusk.addons populates _readCache
  const storage = createMemoryStorage();
  attachMockDuskBridge(storage, { version: '2.4.73', authorized: true });
  const realAdapter = new HostAdapter({
    pluginStorage: storage,
    async getChar() { return { chaId: 'c1', name: '테스트', desc: '', chatPage: 0, chats: [{ id: 'ch1', name: '1화', message: [] }] }; },
  });
  await realAdapter.probeHostFlavor(null);
  const disc = await executeReadTool(realAdapter, { tool: 'read_dusk', args: {} });
  assert.equal(disc.ok, true);
  assert.equal(disc.result.localMethods[0].name, 'ui.guide');
  assert.equal(disc.result.totalMethods, realAdapter.getDuskManifest().methods.length);

  // search_workspace integrates matchedDuskUi & infers dusk_interop skill
  const wsSearch = await executeReadTool(realAdapter, { tool: 'search_workspace', args: { query: '학습식 유동 지침', scope: 'all' } });
  assert.equal(wsSearch.ok, true);
  assert.equal(wsSearch.result.matchedDuskUi?.[0]?.name, '학습식 유동 지침');
  const inferred = inferSkillsFromToolBatch({ runs: [{ ok: true, tool: 'search_workspace', result: wsSearch.result }] }, realAdapter.getCapabilities());
  assert.ok(inferred.includes('dusk_interop'));

  // Routing works when Dusk active, and stays zero-overhead when Dusk absent
  const routedOn = selectSkills({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    userInput: '학습식 유동 지침 어디 있어?',
    capabilities: { duskInterop: true },
  });
  assert.ok(routedOn.includes('dusk_interop'));
  const routedOff = selectSkills({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    userInput: '학습식 유동 지침 어디 있어?',
    capabilities: { duskInterop: false },
  });
  assert.ok(!routedOff.includes('dusk_interop'));
  // RisuHelper's own floating button query must NOT trigger dusk_interop even when Dusk is active
  const helperFloat = selectSkills({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    userInput: 'RisuHelper 플로팅 버튼 숨기고 싶어',
    capabilities: { duskInterop: true },
  });
  assert.ok(!helperFloat.includes('dusk_interop'));

  // control_dusk ui.open preview uses describeDuskTab
  assert.equal(describeDuskTab('memory'), '기억 › 장기 기억');
  assert.equal(describeDuskTab('addon-autoscroll'), '홈 › 애드온 › 관리 › 오토 스크롤 › 열기');
  const openPrev = await realAdapter.previewProposal({ action: 'control_dusk', method: 'ui.open', tab: 'addon-autoscroll' }, null);
  assert.equal(openPrev.ok, true);
  assert.match(openPrev.label, /오토 스크롤/);
  assert.match(openPrev.after, /addon-autoscroll/);
});

test('Bundled dist/risuhelper.js E2E on RisuNest: da-interop IPC bootstrap, ☰ Dusk status, manual reconnect, and clean unload', async () => {
  const pair = createRisuNestPair({ duskVersion: '2.4.73', preBound: false });
  const ui = await bootBundle({
    state: {
      character: { chaId: 'char-nest-1', name: '네스트', desc: '', globalLore: [], customscript: [], triggerscript: [], chats: [{ id: 'chat-nest-1', name: '1화', message: [] }], chatPage: 0 },
    },
    storage: pair.helperStorage,
    runLLMModel: async () => '확인 완료',
    extraApi: {
      getRuntimeInfo: pair.helperApi.getRuntimeInfo,
      addPluginChannelListener: pair.helperApi.addPluginChannelListener,
      postPluginChannelMessage: pair.helperApi.postPluginChannelMessage,
    },
  });

  try {
    // Wait for startup IPC bootstrap -> Dusk pushes da_interop:dusk
    await ui.waitFor(
      () => Boolean(pair.helperStorage.data[DUSK_BRIDGE_KEY]),
      'RisuNest IPC da_interop:dusk bootstrap'
    );
    assert.ok(pair.duskState.receivedRegs.length >= 1, 'Dusk should receive da_interop:reg:risuhelper over IPC');

    // Open ☰ menu -> displays Dusk Atelier v2.4.73 pill
    await ui.click('☰');
    await ui.waitFor(() => ui.bodyText().includes('Dusk Atelier v2.4.73'), 'Dusk v2.4.73 pill shown in ☰ menu');

    // Wipe local da_interop:dusk & click manual ↻ button -> recovers via dusk.info IPC ping
    delete pair.helperStorage.data[DUSK_BRIDGE_KEY];
    await ui.click('↻');
    await ui.waitFor(
      () => Boolean(pair.helperStorage.data[DUSK_BRIDGE_KEY]),
      'manual reconnect reconstructs da_interop:dusk'
    );
    assert.ok(pair.duskState.receivedCalls.some(c => c.method === 'dusk.info'));
  } finally {
    await ui.unload();
  }
  assert.equal(pair.listeners.has('risuhelper|da-interop'), false, 'unload must remove da-interop listener');
});
