// SPDX-License-Identifier: GPL-3.0-only
// Regression tests for 2026-12-24 upstream RisuAI & 5-fork synchronization (incl. Astra xhigh audit fixes):
//  1. runLLMModel({ abortSignal }) propagation, pre-cancel block, stop/idle-timeout abort, safe reader.cancel() rejection handling,
//     narrowed AbortSignal clone retry & WeakSet memoization (no duplicate call on generic response clone errors)
//  2. HOST_PROFILES & probeHostCapabilities createInlay matrix across all 6 hosts
//  3. PocketRisu v1.19.0 non-Proxy bridge detection (#120)
//  4. m3-actions createInlay: RisuBard SVG rejection, RisuNest SVG data URI delivery, HaejeokRisuai runtime error fallback message
//  5. RisuBard v1.1.5+ embedded PersonaSettings.svelte DOM detection safely downgrades to freeTalk (prevents wrong persona overwrite)
//  6. RisuNest PR #18 pluginPermissionUses.ts findPluginPermissionUses() scan on dist/risuhelper.js & dist/risuhelper-eval.js
//     (0 provider / screenCapture hits + positive control verification)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { callRisuModel } from '../src/llm.js';
import { HOST_PROFILES, probeHostCapabilities } from '../src/host-capabilities.js';
import { HostAdapter } from '../src/host-adapter.js';
import { inspectFocusedElement } from '../src/focus-detector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeTitleDoc(title) {
  return {
    async querySelector(sel) {
      if (sel === 'title') return { async textContent() { return title; } };
      return null;
    },
  };
}

function makeProxyApi(overrides = {}) {
  return new Proxy(overrides, {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (Object.hasOwn(target, prop)) return target[prop];
      return async () => null;
    },
  });
}

function makeDomNode(tag, outerHtml, { text = '', parent = null } = {}) {
  return {
    async nodeName() { return tag.toUpperCase(); },
    async getOuterHTML() { return outerHtml; },
    async innerText() { return text; },
    async textContent() { return text; },
    async getClassName() {
      const m = outerHtml.match(/class="([^"]*)"/);
      return m ? m[1] : '';
    },
    async getParent() { return parent; },
    async getChildren() {
      return {
        async length() { return 0; },
        async at() { return null; },
      };
    },
    async getBoundingClientRect() { return { left: 10, top: 10, width: 240, height: 48 }; },
  };
}

/**
 * Exact RisuNest PR #18 `pluginPermissionUses.ts` regex scanner (`findPluginPermissionUses()`).
 */
const PLUGIN_PERMISSION_METHODS = {
  db: [
    'getDatabase', 'queryCharacters', 'queryConversations', 'queryConversationMessages',
    'risunestReadSettings', 'risunestListPresets', 'risunestReadPreset', 'risunestReadCharacterOrder',
    'risunestReadGlobalVariables', 'risunestListLoadouts',
  ],
  dbWrite: [
    'setDatabase', 'setDatabaseLite', 'patchDatabase', 'setChar', 'setCharacter', 'setCharacterToIndex', 'setChatToIndex',
    'risunestPatchConversation', 'risunestWriteSettings', 'risunestUpdatePreset', 'risunestCreatePreset',
    'risunestDeletePreset', 'risunestSelectPreset', 'risunestCreateCharacter', 'risunestEditCharacterOrder',
    'risunestTrashCharacter', 'risunestRestoreCharacter', 'risunestWriteGlobalVariables',
    'risunestWriteLoadout', 'risunestDeleteLoadout',
  ],
  mainDom: ['getRootDocument', 'risunestInspectElements'],
  replacer: ['addRisuReplacer', 'addRisuChatListener', 'registerBodyIntercepter'],
  provider: ['addProvider'],
  sendChat: ['sendChat'],
  embedding: ['similaritySearchScored', 'createEmbeddingIndex'],
  inlay: ['readInlay', 'createInlay'],
  hostTools: ['risunestListHostTools', 'risunestCallHostTool'],
  screenCapture: ['risunestCaptureScreen'],
  fetchLogs: ['getFetchLogs', 'risunestReadAppLog'],
};
const GLOBAL_METHODS = new Set([
  'getDatabase', 'setDatabase', 'setDatabaseLite', 'setChar',
  'addProvider', 'addRisuReplacer', 'addRisuChatListener',
]);
const PERMISSION_OF_METHOD = new Map();
for (const [permission, methods] of Object.entries(PLUGIN_PERMISSION_METHODS)) {
  for (const method of methods) {
    PERMISSION_OF_METHOD.set(method, permission);
  }
}

function findPluginPermissionUses(script) {
  const leadingComments = /^[ \t]*(?:\/\/.*$|\/\*[\s\S]*?\*\/)/gm;
  const explicitRequests = /\brequestPluginPermission\s*\(\s*(["'`])(\w+)\1/g;
  const methodNames = new RegExp(`(?<![\\w$])(?:${[...PERMISSION_OF_METHOD.keys()].join('|')})(?![\\w$])`, 'g');
  const code = script.replace(leadingComments, '');
  const uses = new Set();
  for (const [, , permission] of code.matchAll(explicitRequests)) {
    if (Object.hasOwn(PLUGIN_PERMISSION_METHODS, permission)) uses.add(permission);
  }
  for (const match of code.matchAll(methodNames)) {
    const method = match[0];
    const before = code.slice(Math.max(0, match.index - 24), match.index);
    const after = code[match.index + method.length];
    const isMember = /\.\s*$/.test(before) && !/(?<![\w$])this\s*\??\.\s*$/.test(before);
    const isQuoted = /["'`]$/.test(before) && before.at(-1) === after;
    const isGlobal = GLOBAL_METHODS.has(method) && !/(?:\.|\bfunction\*?)\s*$/.test(before);
    if (isMember || isQuoted || isGlobal) uses.add(PERMISSION_OF_METHOD.get(method));
  }
  return [...uses].sort();
}

test('callRisuModel blocks pre-cancelled jobs before invoking runLLMModel', async () => {
  let called = 0;
  const api = {
    runLLMModel() {
      called++;
      return { type: 'success', result: 'should-not-run' };
    },
  };
  await assert.rejects(
    () => callRisuModel(api, [{ role: 'user', content: 'hi' }], {}, { cancelled: true, cancelReason: '사전 취소됨' }),
    /사전 취소됨/
  );
  assert.equal(called, 0);
});

test('callRisuModel passes abortSignal, aborts on job.stop(), and swallows async reader.cancel() rejections', async () => {
  let receivedSignal = null;
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);

  try {
    const api = {
      runLLMModel(req) {
        receivedSignal = req.abortSignal;
        return new ReadableStream({
          pull() { return new Promise(() => {}); },
          cancel() { return Promise.reject(new Error('reader cancel boom')); },
        });
      },
    };
    const job = {};
    const promise = callRisuModel(api, [{ role: 'user', content: 'hi' }], { timeoutSeconds: 60 }, job);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(receivedSignal instanceof AbortSignal, 'abortSignal must be passed to runLLMModel');
    assert.equal(receivedSignal.aborted, false);
    assert.ok(job.reader, 'reader should be attached before stopping');

    job.stop('사용자 중단');
    await assert.rejects(() => promise, /사용자 중단/);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(receivedSignal.aborted, true);
    assert.equal(unhandled, null, 'async reader.cancel() rejection must not leak as unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('callRisuModel aborts abortSignal on idle timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let receivedSignal = null;
  const api = {
    runLLMModel(req) {
      receivedSignal = req.abortSignal;
      return new Promise(() => {});
    },
  };
  const job = {};
  const promise = callRisuModel(api, [{ role: 'user', content: 'hi' }], { timeoutSeconds: 10 }, job);
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal.aborted, false);

  t.mock.timers.tick(10_000);
  await assert.rejects(() => promise, /시간이 초과/);
  assert.equal(receivedSignal.aborted, true);
});

test('callRisuModel retries once only for AbortSignal clone errors and memoizes api', async () => {
  const calls = [];
  const api = {
    async runLLMModel(req) {
      calls.push(Object.hasOwn(req, 'abortSignal'));
      if (Object.hasOwn(req, 'abortSignal')) {
        const err = new Error('AbortSignal could not be cloned.');
        err.name = 'DataCloneError';
        throw err;
      }
      return { type: 'success', result: 'ok-fallback' };
    },
  };

  const first = await callRisuModel(api, [{ role: 'user', content: 'one' }], { timeoutSeconds: 30 }, {});
  assert.equal(first, 'ok-fallback');
  assert.deepEqual(calls, [true, false], 'must retry once without abortSignal on AbortSignal DataCloneError');

  const second = await callRisuModel(api, [{ role: 'user', content: 'two' }], { timeoutSeconds: 30 }, {});
  assert.equal(second, 'ok-fallback');
  assert.deepEqual(calls, [true, false, false], 'subsequent call on memoized api must skip abortSignal');

  // Generic response clone error (no AbortSignal mention) must NOT retry or poison NO_ABORT_SIGNAL_APIS
  const respCalls = [];
  const respApi = {
    async runLLMModel(req) {
      respCalls.push(Object.hasOwn(req, 'abortSignal'));
      throw new Error('Failed to post message: object could not be cloned.');
    },
  };
  await assert.rejects(
    () => callRisuModel(respApi, [{ role: 'user', content: 'resp-clone' }], { timeoutSeconds: 30 }, {}),
    /object could not be cloned/
  );
  assert.deepEqual(respCalls, [true], 'generic clone error without AbortSignal must not trigger duplicate call');
  await assert.rejects(
    () => callRisuModel(respApi, [{ role: 'user', content: 'resp-clone-2' }], { timeoutSeconds: 30 }, {}),
    /object could not be cloned/
  );
  assert.deepEqual(respCalls, [true, true], 'api must not be memoized on generic clone error');
});

test('callRisuModel does not retry DataCloneError after job.stop() cancellation', async () => {
  let callCount = 0;
  let rejectFirst = null;
  const job = {};
  const api = {
    runLLMModel() {
      callCount++;
      return new Promise((_, reject) => {
        rejectFirst = reject;
      });
    },
  };

  const promise = callRisuModel(api, [{ role: 'user', content: 'cancel' }], { timeoutSeconds: 30 }, job);
  await new Promise(resolve => setImmediate(resolve));
  job.stop('중단됨');
  const err = new Error('AbortSignal could not be cloned.');
  err.name = 'DataCloneError';
  rejectFirst(err);

  await assert.rejects(() => promise, /중단됨/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(callCount, 1);
});

test('HOST_PROFILES and probeHostCapabilities enforce createInlay matrix across all 6 hosts', async () => {
  assert.equal(HOST_PROFILES.RisuAI.capabilities.createInlay, true);
  assert.equal(HOST_PROFILES.PocketRisu.capabilities.createInlay, true);
  assert.equal(HOST_PROFILES.RisuBard.capabilities.createInlay, true);
  assert.equal(HOST_PROFILES.RisuNest.capabilities.createInlay, true);
  assert.equal(HOST_PROFILES.HaejeokRisuai.capabilities.createInlay, false);
  assert.equal(HOST_PROFILES['RisuAI-Hardened'].capabilities.createInlay, false);

  const proxy = makeProxyApi();
  assert.equal((await probeHostCapabilities(proxy, makeTitleDoc('RisuAI'))).capabilities.createInlay, true);
  assert.equal((await probeHostCapabilities(proxy, makeTitleDoc('RisuBard'))).capabilities.createInlay, true);
  assert.equal((await probeHostCapabilities(proxy, makeTitleDoc('RisuNest'))).capabilities.createInlay, true);
  assert.equal((await probeHostCapabilities(proxy, makeTitleDoc('HaejeokRisuai'))).capabilities.createInlay, false);

  const pocketNonProxy = {
    async getRuntimeInfo() { return { apiVersion: '3.0', platform: 'web', saveMethod: 'server' }; },
    async getLocalPluginStorage() { return null; },
    async readInlay() { return { id: 'i1', created: 1733500000000 }; },
    async createInlay() { return 'inlay_1'; },
    async requestPluginPermission() { return true; },
  };
  const pocketInfo = await probeHostCapabilities(pocketNonProxy, makeTitleDoc('PocketRisu'));
  assert.equal(pocketInfo.isProxy, false);
  assert.equal(pocketInfo.name, 'PocketRisu');
  assert.equal(pocketInfo.capabilities.lazyChats, true);
  assert.equal(pocketInfo.capabilities.createInlay, true);
  assert.equal(pocketInfo.capabilities.dbWritePermission, true);

  const hardenedApi = {
    async getCharacter() { return null; },
    async getCharacterFromIndex() { return null; },
    async getDatabase() { return {}; },
  };
  const hardenedInfo = await probeHostCapabilities(hardenedApi, null);
  assert.equal(hardenedInfo.name, 'RisuAI-Hardened');
  assert.equal(hardenedInfo.capabilities.createInlay, false);
});

test('m3-actions createInlay: RisuBard rejects SVG, RisuNest sends SVG data URI, HaejeokRisuai runtime error gives clear guidance', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';

  // 1. RisuBard rejects SVG in preview
  const bardAdapter = new HostAdapter({
    async getRuntimeInfo() { return { apiVersion: '3.0' }; },
    async createInlay() { throw new Error('must not be called for SVG on RisuBard'); },
  });
  await bardAdapter.probeHostFlavor(makeTitleDoc('RisuBard'));
  const bardSvgPrev = await bardAdapter.previewProposal({
    action: 'register_asset',
    mode: 'inlay',
    name: 'bad-svg',
    content: svg,
  }, null);
  assert.equal(bardSvgPrev.ok, false);
  assert.match(bardSvgPrev.error, /래스터 이미지.*PNG\/JPEG\/WEBP\/GIF\/AVIF/);

  // 2. RisuNest receives data:image/svg+xml;base64,... string for SVG
  let nestReceived = null;
  const nestAdapter = new HostAdapter({
    async getRuntimeInfo() { return { app: { id: 'risunest' }, apiVersion: '3.0' }; },
    async createInlay(payload) {
      nestReceived = payload;
      return 'nest_svg_1';
    },
  });
  await nestAdapter.probeHostFlavor(null);
  const nestRes = await nestAdapter.applyProposal({
    action: 'register_asset',
    mode: 'inlay',
    name: 'nest-svg',
    content: svg,
  }, null);
  assert.equal(nestRes.ok, true);
  assert.equal(typeof nestReceived, 'string');
  assert.match(nestReceived, /^data:image\/svg\+xml;base64,/);

  // 3. HaejeokRisuai disguised as <title>Risuai</title> catch-all Proxy converts runtime not-found error clearly
  const haejeokDisguisedApi = makeProxyApi({
    async getRuntimeInfo() { return { apiVersion: '3.0' }; },
    async createInlay() { throw new Error('Method createInlay not found'); },
  });
  const haejeokAdapter = new HostAdapter(haejeokDisguisedApi);
  await haejeokAdapter.probeHostFlavor(makeTitleDoc('Risuai'));
  await assert.rejects(
    () => haejeokAdapter.applyProposal({
      action: 'register_asset',
      mode: 'inlay',
      name: 'hj-svg',
      content: svg,
    }, null),
    /HaejeokRisuai.*character_asset\/module_asset/
  );
});

test('RisuBard v1.1.5+ embedded PersonaSettings.svelte attrs safely downgrade to freeTalk with warning', async () => {
  const mainNode = makeDomNode('main', '<main class="flex-1"></main>');

  const cases = [
    {
      label: 'textarea[data-persona-description-source]',
      focused: makeDomNode('textarea', '<textarea data-persona-description-source="true"></textarea>', { parent: mainNode }),
    },
    {
      label: 'ancestor [data-persona-description]',
      focused: makeDomNode('textarea', '<textarea></textarea>', {
        parent: makeDomNode('div', '<div data-persona-description="true"></div>', { parent: mainNode }),
      }),
    },
    {
      label: 'ancestor [data-persona-field="name"]',
      focused: makeDomNode('input', '<input type="text" />', {
        parent: makeDomNode('div', '<div data-persona-field="name"></div>', { parent: mainNode }),
      }),
    },
    {
      label: 'ancestor [data-persona-field="note"]',
      focused: makeDomNode('textarea', '<textarea></textarea>', {
        parent: makeDomNode('div', '<div data-persona-field="note"></div>', { parent: mainNode }),
      }),
    },
    {
      label: 'self [data-persona-field="name"]',
      focused: makeDomNode('input', '<input type="text" data-persona-field="name" />', { parent: mainNode }),
    },
  ];

  for (const tc of cases) {
    const info = await inspectFocusedElement({
      async querySelector(sel) {
        if (sel.includes(':focus')) return tc.focused;
        return null;
      },
    });
    assert.ok(info, `${tc.label}: must return persona screen context`);
    assert.equal(info.screen, 'persona', `${tc.label}: screen must be persona`);
    assert.equal(info.targetKind, 'general', `${tc.label}: targetKind must downgrade to general`);
    assert.equal(info.fieldKey, null, `${tc.label}: fieldKey must be null`);
    assert.equal(info.freeTalk, true, `${tc.label}: freeTalk must be true`);
    assert.equal(info.labelText, '페르소나 화면 (편집 중 · 대상 직접 선택)');
    assert.ok(
      Array.isArray(info.warnings) && info.warnings.some(w => /RisuBard.*페르소나.*직접 선택/.test(w)),
      `${tc.label}: must include RisuBard persona disambiguation warning`
    );
  }
});

test('ambiguous RisuBard persona screen blocks update_persona without personaIndex and allows explicit personaIndex', async () => {
  const db = {
    selectedPersona: 0,
    personas: [
      { id: 'p0', name: '전역 페르소나', note: '', personaPrompt: '원본 전역' },
      { id: 'p1', name: '보조 페르소나', note: '', personaPrompt: '원본 보조' },
    ],
  };
  const api = {
    async getRuntimeInfo() { return { apiVersion: '3.0' }; },
    async getDatabase(keys) {
      if (!Array.isArray(keys)) return structuredClone(db);
      const out = {};
      for (const k of keys) if (Object.hasOwn(db, k)) out[k] = structuredClone(db[k]);
      return out;
    },
    async setDatabase(patch) { Object.assign(db, structuredClone(patch)); },
    async setDatabaseLite(patch) { Object.assign(db, structuredClone(patch)); },
  };
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(makeTitleDoc('RisuBard'));

  const ambiguousTarget = {
    screen: 'persona',
    targetKind: 'general',
    fieldKey: null,
    freeTalk: true,
    labelText: '페르소나 화면 (편집 중 · 대상 직접 선택)',
  };

  const prevBlocked = await adapter.previewProposal({
    action: 'update_persona',
    personaPrompt: '오수정 시도',
  }, ambiguousTarget);
  assert.equal(prevBlocked.ok, false);
  assert.match(prevBlocked.error, /personaIndex/);

  await assert.rejects(
    () => adapter.applyProposal({
      action: 'update_persona',
      personaPrompt: '오수정 시도',
    }, ambiguousTarget),
    /personaIndex/
  );
  assert.equal(db.personas[0].personaPrompt, '원본 전역', 'global selectedPersona must stay untouched');
  assert.equal(db.personas[1].personaPrompt, '원본 보조');

  // Explicit personaIndex succeeds on the same ambiguous screen
  const prevOk = await adapter.previewProposal({
    action: 'update_persona',
    personaIndex: 1,
    personaPrompt: '명시 수정됨',
  }, ambiguousTarget);
  assert.equal(prevOk.ok, true);
  const applyOk = await adapter.applyProposal({
    action: 'update_persona',
    personaIndex: 1,
    personaPrompt: '명시 수정됨',
  }, ambiguousTarget);
  assert.equal(applyOk.ok, true);
  assert.equal(db.personas[0].personaPrompt, '원본 전역');
  assert.equal(db.personas[1].personaPrompt, '명시 수정됨');
});

test('RisuNest PR #18 findPluginPermissionUses reports 0 provider/screenCapture/embedding hits on both bundles and detects mid-body and trailing positive controls', () => {
  for (const rel of ['dist/risuhelper.js', 'dist/risuhelper-eval.js']) {
    const bundlePath = path.join(ROOT, rel);
    assert.ok(fs.existsSync(bundlePath), `${rel} must exist before scanning`);
    const code = fs.readFileSync(bundlePath, 'utf8');
    const uses = findPluginPermissionUses(code);
    assert.equal(uses.includes('provider'), false, `${rel}: unexpected provider hit (${uses.join(', ')})`);
    assert.equal(uses.includes('screenCapture'), false, `${rel}: unexpected screenCapture hit (${uses.join(', ')})`);
    assert.equal(uses.includes('embedding'), false, `${rel}: unexpected embedding hit (${uses.join(', ')})`);

    // Positive control right before `api.createInlay` inside the real bundle body
    const inlayIdx = code.indexOf('api.createInlay');
    assert.ok(inlayIdx > 0, `${rel}: must contain api.createInlay`);
    const bodyInjected = `${code.slice(0, inlayIdx)}api.risunestCaptureScreen();api.addProvider();api.similaritySearchScored();${code.slice(inlayIdx)}`;
    const bodyUses = findPluginPermissionUses(bodyInjected);
    assert.ok(bodyUses.includes('screenCapture'), `${rel}: mid-body control must detect screenCapture`);
    assert.ok(bodyUses.includes('provider'), `${rel}: mid-body control must detect provider`);
    assert.ok(bodyUses.includes('embedding'), `${rel}: mid-body control must detect embedding`);

    // Trailing positive control at end of bundle (member call + bare global addProvider + explicit request)
    const endUses = findPluginPermissionUses(`${code}\napi.risunestCaptureScreen();\naddProvider();\nrequestPluginPermission('embedding');`);
    assert.ok(endUses.includes('screenCapture'), `${rel}: trailing control must detect screenCapture`);
    assert.ok(endUses.includes('provider'), `${rel}: trailing global control must detect provider`);
    assert.ok(endUses.includes('embedding'), `${rel}: trailing explicit embedding control must detect embedding`);
  }
});
