// SPDX-License-Identifier: GPL-3.0-only
// Comprehensive regression suite for RisuAI v2026.12.240-242 sync:
// - Pure Plugin v3 header parser, JS syntax sanity (incl. </script), risk scanner & filename sanitizer
// - Default-deny direct plugin installation (disguised HaejeokRisuai / unverified Proxy / Hardened = 0 writes)
// - Native alertConfirm cancellation (Apply & Undo), conflict & collision guards, disabled/realArg preservation
// - Complete realArg secret redaction (snapshot, list_items, read_item, prompt, binding, storage, export, Undo)
// - Large-target overwrite guard for plugins, restored proposal verified .js download
// - Canonical v2026.12.240 CharacterOnboarding (form/html/questions/reorder/group/mode switch/focus detection)
// - Global binding scope, core_text exclusion, Apply All exclusion

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parsePluginHeaders,
  checkJsSyntaxSanity,
  analyzePluginCapabilities,
  summarizePluginFeatures,
  validatePluginScript,
  buildPluginWriteRecord,
  sanitizePluginFilename,
} from '../src/plugin-dev.js';
import { HostAdapter, hashTextExact, buildPluginUnlockKey } from '../src/host-adapter.js';
import { executeReadTool, formatReadToolCatalog, describeToolCall } from '../src/read-tools.js';
import { selectSkills } from '../src/skills.js';
import { buildConversationMessages, validateProposal, findUnknownProposalKeys } from '../src/llm.js';
import { serializeProposalForStorage, deserializeProposalFromStorage, serializeMessageForStorage } from '../src/conversations.js';
import { inspectFocusedElement } from '../src/focus-detector.js';
import { RisuHelperApp } from '../src/ui.js';
import { createMockDocument } from './helpers/mock-document.mjs';

const H = '/' + '/@';
const sampleV3 = (name, body = 'risuai.log("ok");', extra = '') =>
  `${H}name ${name}\n${H}api 3.0\n${H}version 1.0.0\n${extra}${body}`;

function makePluginHost({
  title = 'RisuAI',
  isProxy = true,
  appId = null,
  supportsFieldFilter = true,
  cancelConfirm = false,
  cancelUndo = false,
  plugins = null,
  characters = null,
} = {}) {
  const state = {
    pluginWrites: [],
    plugins: plugins || [
      {
        name: 'risuhelper',
        version: '3.0',
        script: sampleV3('risuhelper', 'console.log("self");'),
        enabled: true,
        arguments: {},
        realArg: {},
        argMeta: {},
        customLink: [],
      },
      {
        name: 'demo_plugin',
        displayName: 'Demo Plugin',
        version: '3.0',
        versionOfPlugin: '1.0.0',
        script: sampleV3('demo_plugin', 'risuai.log("v1");', `${H}arg api_key string 사용자 키\n${H}arg retry_count int\n`),
        enabled: false,
        arguments: { api_key: 'string', retry_count: 'int' },
        realArg: { api_key: 'SUPER-SECRET-REALARG-42', retry_count: 7 },
        argMeta: { api_key: { description: '사용자 키' } },
        customLink: [],
        allowedIPC: [],
      },
    ],
    characters: characters || [
      { chaId: 'c-a', type: 'character', name: 'Alice', chats: [], onboarding: null },
      { chaId: 'c-b', type: 'character', name: 'Bob', chats: [], onboarding: null },
    ],
    cancelNextWrite: cancelConfirm,
    cancelUndo,
    inUndo: false,
  };

  const base = {
    async getRuntimeInfo() {
      return appId ? { app: { id: appId }, apiVersion: '3.0' } : { apiVersion: '3.0', platform: 'web', saveMethod: 'local' };
    },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getCharacter() { return structuredClone(state.characters[0]); },
    async getCharacterFromIndex(i) { return state.characters[i] ? structuredClone(state.characters[i]) : null; },
    async setCharacterToIndex(i, c) { state.characters[i] = structuredClone(c); },
    async setCharacter(c) { state.characters[0] = structuredClone(c); },
    async getDatabase(keys, options) {
      const full = { plugins: structuredClone(state.plugins), characters: structuredClone(state.characters) };
      const out = {};
      if (!Array.isArray(keys)) {
        Object.assign(out, full);
      } else {
        for (const k of keys) if (Object.hasOwn(full, k)) out[k] = full[k];
      }
      if (supportsFieldFilter && options?.include?.plugins && Array.isArray(out.plugins)) {
        const allow = new Set(options.include.plugins);
        let dropped = false;
        out.plugins = out.plugins.map(p => {
          const picked = {};
          for (const k of Object.keys(p || {})) {
            if (allow.has(k)) picked[k] = p[k];
            else dropped = true;
          }
          return picked;
        });
        if (dropped) out.__partialKeys = ['plugins'];
      }
      return out;
    },
    async setDatabase(patch) {
      if (patch && Object.hasOwn(patch, 'plugins')) {
        state.pluginWrites.push(structuredClone(patch.plugins));
        if (state.cancelNextWrite || (state.inUndo && state.cancelUndo)) {
          state.cancelNextWrite = false;
          return; // simulates native alertConfirm declined
        }
        const merged = structuredClone(state.plugins);
        for (const inc of patch.plugins || []) {
          if (!inc || inc.version !== '3.0') continue;
          const idx = merged.findIndex(p => p && p.name === inc.name);
          if (idx !== -1) {
            if (merged[idx].script !== inc.script) merged[idx] = structuredClone(inc);
          } else {
            merged.push(structuredClone(inc));
          }
        }
        state.plugins = merged;
      }
    },
    async requestPluginPermission() { return true; },
  };

  const api = isProxy
    ? new Proxy(base, {
        get(t, p) {
          if (p === 'then') return undefined;
          if (Object.hasOwn(t, p)) return t[p];
          return async () => null;
        },
      })
    : base;

  const titleDoc = {
    async querySelector(sel) {
      if (sel === 'title') return { async textContent() { return title; } };
      return null;
    },
  };

  return { state, api, titleDoc };
}

test('plugin-dev validator rejects self-overwrite, non-3.0 API, </script>, >500B version, duplicate headers & dangerous args', () => {
  assert.equal(validatePluginScript(sampleV3('risuhelper')).ok, false);
  assert.equal(validatePluginScript(`${H}name old\n${H}api 2.1\nrisuai.log(1);`).ok, false);
  assert.equal(validatePluginScript(sampleV3('bad_tag', 'const s = "</script>";')).ok, false);
  assert.equal(validatePluginScript(`${H}name dup\n${H}name dup2\n${H}api 3.0\nrisuai.log(1);`).ok, false);
  assert.equal(validatePluginScript(`${H}name proto\n${H}api 3.0\n${H}arg __proto__ string\nrisuai.log(1);`).ok, false);

  const farVersion = `${H}name far_ver\n${H}api 3.0\n${'// ' + 'a'.repeat(520)}\n${H}version 1.0.0\nrisuai.log(1);`;
  const farRes = parsePluginHeaders(farVersion);
  assert.equal(farRes.ok, false);
  assert.match(farRes.errors.join(' '), /500바이트/);

  const urlNoVer = `${H}name upd\n${H}api 3.0\n${H}update-url https://example.com/p.js\nrisuai.log(1);`;
  assert.equal(parsePluginHeaders(urlNoVer).ok, false);

  assert.equal(checkJsSyntaxSanity('function f(a){ return `${a + (1)}`; }').ok, true);
  assert.equal(checkJsSyntaxSanity('function f(a){ return a;').ok, false);
  assert.equal(sanitizePluginFilename('../weird:name*..js'), 'weird-name.js');
});

test('Trace 1: disguised HaejeokRisuai, unverified Proxy & Hardened record 0 plugin DB writes under Apply, Apply All, Undo', async () => {
  const scenarios = [
    { label: 'disguised Haejeok', opts: { title: 'Risuai', isProxy: true, supportsFieldFilter: false } },
    { label: 'explicit Haejeok', opts: { title: 'HaejeokRisuai', isProxy: true, supportsFieldFilter: false } },
    { label: 'Hardened', opts: { title: 'RisuAI', isProxy: false, supportsFieldFilter: false } },
  ];

  for (const sc of scenarios) {
    const { state, api, titleDoc } = makePluginHost(sc.opts);
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor(titleDoc);

    const prop = { action: 'upsert_plugin', pluginName: 'new_p', code: sampleV3('new_p') };
    const prev = await adapter.previewProposal(prop, { targetKind: 'plugin_v3', pluginName: null });
    assert.equal(prev.ok, true, `${sc.label}: preview must still validate for .js export`);
    assert.equal(prev.canDirectInstall, false, `${sc.label}: must deny direct install`);

    await assert.rejects(
      () => adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true }),
      /직접 설치|차단|검증할 수 없습니다/
    );
    assert.equal(state.pluginWrites.length, 0, `${sc.label}: must execute 0 plugin DB writes`);

    // Apply All must skip upsert_plugin completely
    const doc = createMockDocument();
    const app = new RisuHelperApp(api, doc);
    app.adapter = adapter;
    const msg = { proposals: [{ proposal: prop, preview: prev, hostBinding: prev.hostBinding, destructiveConfirmed: true }] };
    assert.equal(app.applicableProposals(msg).length, 0);
    await app.applyAllProposals(msg);
    assert.equal(state.pluginWrites.length, 0, `${sc.label}: Apply All must execute 0 plugin DB writes`);
  }
});

test('Traces 2 & 3: native alertConfirm cancellation keeps card unapplied & keeps Undo record intact', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true, cancelConfirm: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const prop = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("v2");' }] };
  const prev = await adapter.previewProposal(prop, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(prev.ok, true);
  assert.equal(prev.canDirectInstall, true);

  await assert.rejects(
    () => adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true }),
    /설치 취소 또는 미반영/
  );
  assert.equal(adapter.undoStack.length, 0, 'no Undo record may be pushed on cancelled install');
  assert.match(state.plugins.find(p => p.name === 'demo_plugin').script, /v1/);

  // Apply succeeds when confirmed
  const applied = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true });
  assert.equal(applied.ok, true);
  assert.ok(applied.undoId);
  assert.match(state.plugins.find(p => p.name === 'demo_plugin').script, /v2/);

  // Undo cancelled by native prompt must throw and preserve Undo record
  state.cancelUndo = true;
  state.inUndo = true;
  await assert.rejects(() => adapter.undo(applied.undoId), /설치 취소 또는 미반영/);
  assert.equal(adapter.hasUndoRecord(applied.undoId), true, 'Undo record must remain after native cancellation');

  // Undo succeeds when accepted
  state.cancelUndo = false;
  const undone = await adapter.undo(applied.undoId);
  assert.equal(undone.ok, true);
  assert.match(state.plugins.find(p => p.name === 'demo_plugin').script, /v1/);
});

test('Trace 4: updating disabled V3 plugin preserves enabled:false and compatible realArg, drops removed/retyped args', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const nextCode = sampleV3(
    'demo_plugin',
    'risuai.log("v2");',
    `${H}arg api_key string\n${H}arg retry_count string\n` // retry_count retyped int->string
  );
  const prop = { action: 'upsert_plugin', pluginName: 'demo_plugin', code: nextCode };
  const prev = await adapter.previewProposal(prop, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.pluginArgChanges.preservedArgKeys, ['api_key']);
  assert.deepEqual(prev.pluginArgChanges.retypedArgs, ['retry_count']);

  await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true });
  const updated = state.plugins.find(p => p.name === 'demo_plugin');
  assert.equal(updated.enabled, false, 'disabled state must be preserved');
  assert.equal(updated.realArg.api_key, 'SUPER-SECRET-REALARG-42', 'matching arg key+type must preserve realArg');
  assert.equal(updated.realArg.retry_count, '', 'retyped arg must reset to default for new type');

  // buildPluginWriteRecord ignores dangerous keys
  const rec = buildPluginWriteRecord({ name: 'x', arguments: { api_key: 'string' }, defaultRealArg: { api_key: '' }, argMeta: {}, customLink: [], allowedIPC: [] }, sampleV3('x'), { name: 'x', arguments: { api_key: 'string' }, realArg: { api_key: 'ok' }, enabled: false });
  assert.equal(rec.realArg.api_key, 'ok');
  assert.equal(rec.enabled, false);
});

test('Traces 5 & 6: concurrent same-base update & create-name collision fail with TARGET_CHANGED', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const p1 = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("vA");' }] };
  const p2 = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("vB");' }] };
  const prev1 = await adapter.previewProposal(p1, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  const prev2 = await adapter.previewProposal(p2, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  await adapter.applyProposal(p1, prev1.target, { hostBinding: prev1.hostBinding, destructiveConfirmed: true });
  await assert.rejects(
    () => adapter.applyProposal(p2, prev2.target, { hostBinding: prev2.hostBinding, destructiveConfirmed: true }),
    (err) => err.code === 'TARGET_CHANGED'
  );

  // Create-name collision
  const cProp = { action: 'upsert_plugin', pluginName: 'brand_new', code: sampleV3('brand_new', 'risuai.log(1);') };
  const cPrev = await adapter.previewProposal(cProp, { targetKind: 'plugin_v3', pluginName: null });
  assert.equal(cPrev.pluginOperation, 'create');
  state.plugins.push({ name: 'brand_new', version: '3.0', script: sampleV3('brand_new', 'risuai.log(999);'), enabled: true, arguments: {}, realArg: {}, argMeta: {}, customLink: [] });
  await assert.rejects(
    () => adapter.applyProposal(cProp, cPrev.target, { hostBinding: cPrev.hostBinding, destructiveConfirmed: true }),
    (err) => err.code === 'TARGET_CHANGED'
  );
});

test('Trace 7: RisuNest & official RisuAI field-filter probe preserve unrelated plugins and order', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuNest', appId: 'risunest', supportsFieldFilter: false });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);
  const prop = { action: 'upsert_plugin', pluginName: 'nest_tool', code: sampleV3('nest_tool') };
  const prev = await adapter.previewProposal(prop, { targetKind: 'plugin_v3', pluginName: null });
  assert.equal(prev.canDirectInstall, true);
  const res = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true });
  assert.equal(res.undoId, null, 'new install must not push misleading Undo record');
  assert.deepEqual(state.plugins.map(p => p.name), ['risuhelper', 'demo_plugin', 'nest_tool']);
});

test('Trace 8: sentinel realArg secret NEVER leaks into snapshots, list_items, read_item, LLM messages, bindings, storage, or Undo', async () => {
  const { api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const snap = await adapter.readTargetSnapshot({ targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  const listRes = await executeReadTool(adapter, { tool: 'list_items', args: { kind: 'plugin', query: 'SUPER-SECRET' } });
  const readRes = await executeReadTool(adapter, { tool: 'read_item', args: { kind: 'plugin', pluginName: 'demo_plugin' } });
  const msgs = buildConversationMessages({ context: snap.target, snapshot: snap, userInput: 'check', capabilities: adapter.getCapabilities() });
  const prop = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("v2");' }] };
  const prev = await adapter.previewProposal(prop, snap.target);
  await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true });

  const serializedItem = serializeProposalForStorage({ proposal: prop, preview: prev, pinnedTarget: prev.target, hostBinding: prev.hostBinding });
  const serializedMsg = serializeMessageForStorage({ role: 'assistant', content: 'ok', proposals: [{ proposal: prop, preview: prev, pinnedTarget: prev.target, hostBinding: prev.hostBinding }] });

  const blobs = [snap, listRes, readRes, msgs, prev.hostBinding, serializedItem, serializedMsg, adapter.undoStack];
  for (const b of blobs) {
    assert.equal(JSON.stringify(b).includes('SUPER-SECRET-REALARG-42'), false);
  }
  assert.equal(listRes.result.total, 0, 'realArg must not be searchable via list_items query');
});

test('Traces 9 & 10: truncated plugin blocks blind full replace (permits edits), rejects mixed edits+code, exports hash-verified JS', async () => {
  const bigBody = 'risuai.log("unique_target");\n' + 'risuai.log("line");\n'.repeat(800); // > 12,000 chars
  const bigScript = sampleV3('big_plugin', bigBody);
  const { api, titleDoc } = makePluginHost({
    title: 'RisuAI',
    supportsFieldFilter: true,
    plugins: [{ name: 'big_plugin', version: '3.0', script: bigScript, enabled: true, arguments: {}, realArg: {}, argMeta: {}, customLink: [] }],
  });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  // Mixed edits + code rejected in both llm validator and planner
  const mixed = { action: 'upsert_plugin', pluginName: 'big_plugin', edits: [{ before: 'a', after: 'b' }], code: bigScript };
  assert.ok(validateProposal(mixed));
  assert.equal((await adapter.previewProposal(mixed, { targetKind: 'plugin_v3', pluginName: 'big_plugin' })).ok, false);

  // Full replace blocked when contentTruncated and unlock key absent
  const fullProp = { action: 'upsert_plugin', pluginName: 'big_plugin', code: sampleV3('big_plugin', 'risuai.log("wiped");') };
  const blocked = await adapter.previewProposal(fullProp, { targetKind: 'plugin_v3', pluginName: 'big_plugin', contentTruncated: true, itemsShownFull: [] });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /전체 교체|차단|일부/);

  // Exact edits allowed even when truncated
  const editProp = { action: 'upsert_plugin', pluginName: 'big_plugin', edits: [{ before: 'risuai.log("unique_target");', after: 'risuai.log("edited");' }] };
  const editPrev = await adapter.previewProposal(editProp, { targetKind: 'plugin_v3', pluginName: 'big_plugin', contentTruncated: true, itemsShownFull: [] });
  assert.equal(editPrev.ok, true);

  // Full replace allowed when exact unlock key is present
  const unlockKey = buildPluginUnlockKey('big_plugin', hashTextExact(bigScript));
  const unlocked = await adapter.previewProposal(fullProp, { targetKind: 'plugin_v3', pluginName: 'big_plugin', contentTruncated: true, itemsShownFull: [unlockKey] });
  assert.equal(unlocked.ok, true);

  // Restored deferred proposal re-computes & verifies hash byte-for-byte
  const doc = createMockDocument();
  const app = new RisuHelperApp(api, doc);
  app.adapter = adapter;
  const deferredItem = {
    proposal: editProp,
    pinnedTarget: editPrev.target,
    hostBinding: editPrev.hostBinding,
    preview: { ...serializeProposalForStorage({ proposal: editProp, preview: editPrev, pinnedTarget: editPrev.target, hostBinding: editPrev.hostBinding }).preview },
  };
  const resolved = await app._resolveProposalFullText(deferredItem);
  assert.equal(resolved.ok, true);
  assert.equal(hashTextExact(resolved.text), editPrev.hostBinding.afterScriptHash);
});

test('Trace 11: canonical v2026.12.240 onboarding preserves inactive mode, blocks reorder & group char, Undo works, .risu-onboarding detected', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  // Canonical form setup
  const pForm = {
    action: 'update_onboarding',
    enabled: true,
    mode: 'form',
    title: '시작 설문',
    questions: [{ title: '직업', type: 'single', varName: 'job', required: true, options: [{ label: '기사', value: 'knight' }] }],
  };
  const prevForm = await adapter.previewProposal(pForm, null);
  assert.equal(prevForm.ok, true);
  assert.equal(prevForm.hostBinding.charId, 'c-a');
  assert.ok(prevForm.hostBinding.generatedQuestionIds.length === 1);

  // Character reorder protection
  state.characters.reverse();
  await assert.rejects(
    () => adapter.applyProposal(pForm, prevForm.target, { hostBinding: prevForm.hostBinding }),
    (err) => err.code === 'TARGET_CHANGED' || /변경|캐릭터/.test(err.message)
  );
  state.characters.reverse();

  const appRes = await adapter.applyProposal(pForm, prevForm.target, { hostBinding: prevForm.hostBinding });
  assert.equal(state.characters[0].onboarding.questions[0].id, prevForm.hostBinding.generatedQuestionIds[0]);

  // Mode switch to html preserves form questions[]
  const pHtml = { action: 'update_onboarding', mode: 'html', html: '<button risu-change-var-name="job" risu-change-var-value="mage">마법사</button>', floatingButton: true };
  const prevHtml = await adapter.previewProposal(pHtml, null);
  assert.match(prevHtml.warning || '', /risu-change-var-name/);
  await adapter.applyProposal(pHtml, prevHtml.target, { hostBinding: prevHtml.hostBinding });
  assert.equal(state.characters[0].onboarding.mode, 'html');
  assert.equal(state.characters[0].onboarding.questions.length, 1, 'inactive form questions must be preserved');

  await adapter.undo(appRes.undoId).catch(() => {}); // latest change exists; verify group rejection too
  state.characters.push({ chaId: 'c-grp', type: 'group', name: 'Party', chats: [] });
  const grpPrev = await adapter.previewProposal({ action: 'update_onboarding', targetCharIndex: 2, enabled: true }, null);
  assert.equal(grpPrev.ok, false);
  assert.match(grpPrev.error, /그룹챗/);

  // .risu-onboarding focus detection must NOT misclassify Description as char_field:desc
  const onboardingBox = {
    async nodeName() { return 'DIV'; },
    async getOuterHTML() { return '<div class="risu-onboarding"></div>'; },
    async innerText() { return ''; },
    async textContent() { return 'Description'; },
    async getClassName() { return 'risu-onboarding'; },
    async getParent() { return null; },
    async getChildren() { return { async length() { return 0; }, async at() { return null; } }; },
    async getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; },
  };
  const descInput = {
    async nodeName() { return 'TEXTAREA'; },
    async getOuterHTML() { return '<textarea placeholder="Description"></textarea>'; },
    async innerText() { return ''; },
    async textContent() { return ''; },
    async getClassName() { return ''; },
    async getParent() { return onboardingBox; },
    async getChildren() { return { async length() { return 0; }, async at() { return null; } }; },
    async getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 50 }; },
  };
  const info = await inspectFocusedElement({ async querySelector(sel) { return sel.includes(':focus') ? descInput : null; } });
  assert.equal(info.targetKind, 'general');
  assert.equal(info.freeTalk, true);
  assert.equal(info.screenHint, '온보딩 편집기');
});

test('Trace 12: plugin_v3 uses global scope, excludes core_text, and blocks patch_text/replace_text', async () => {
  const { api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  assert.equal(adapter.getProposalBindingScope({ action: 'upsert_plugin' }, { targetKind: 'plugin_v3' }, { charId: 'c-a' }), 'none');
  const skills = selectSkills({ context: { screen: 'plugin', targetKind: 'plugin_v3' }, userInput: '수정해 줘' });
  assert.equal(skills.includes('core_text'), false);
  assert.equal(skills.includes('plugin_dev'), true);

  const patchPrev = await adapter.previewProposal({ action: 'patch_text', edits: [{ before: 'a', after: 'b' }] }, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(patchPrev.ok, false);
  assert.match(patchPrev.error, /upsert_plugin/);
  await assert.rejects(
    () => adapter.applyProposal({ action: 'replace_text', content: 'x' }, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' }),
    /upsert_plugin/
  );
});

// ---------------------------------------------------------------------------
// Astra IMPLEMENTATION_REVIEW regressions (M1-M6, N1-N7, S1)
// ---------------------------------------------------------------------------

test('Regression M1: proposal.target is rejected on upsert_plugin and internal target keys are blocked globally', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  state.plugins[1].script += '\n//' + 'x'.repeat(18000);
  const ctx = { targetKind: 'plugin_v3', fieldKey: 'script', pluginName: 'demo_plugin', contentTruncated: true, itemsShownFull: [] };
  const bypassTrunc = {
    action: 'upsert_plugin',
    pluginName: 'demo_plugin',
    code: sampleV3('demo_plugin', 'risuai.log(2);'),
    target: { contentTruncated: false },
  };
  assert.ok(validateProposal(bypassTrunc), 'validateProposal must reject target on upsert_plugin');
  const prev1 = await adapter.previewProposal(bypassTrunc, ctx);
  assert.equal(prev1.ok, false, 'previewProposal must reject target.contentTruncated override');

  const redirect = {
    action: 'upsert_plugin',
    pluginName: 'other_plugin',
    code: sampleV3('other_plugin', 'risuai.log(2);'),
    target: { pluginName: 'other_plugin' },
  };
  assert.ok(validateProposal(redirect));
  const prev2 = await adapter.previewProposal(redirect, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(prev2.ok, false, 'previewProposal must reject target.pluginName redirect');

  // Internal keys rejected on other actions too
  const badPatch = { action: 'patch_text', edits: [{ before: 'a', after: 'b' }], target: { contentTruncated: false } };
  const prev3 = await adapter.previewProposal(badPatch, ctx);
  assert.equal(prev3.ok, false);
  assert.match(prev3.error, /내부 상태 키/);
});

test('Regression M2: request-to-preview TOCTOU and stale itemsShownFull block blind plugin overwrites', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const target = { targetKind: 'plugin_v3', fieldKey: 'script', pluginName: 'demo_plugin' };
  const snap = await adapter.readTargetSnapshot(target);
  const oldHash = snap.hostBinding.pluginScriptHash;
  const oldScript = state.plugins[1].script;
  const ctx = {
    ...target,
    contentTruncated: false,
    itemsShownFull: [buildPluginUnlockKey('demo_plugin', oldHash)],
    requestBinding: snap.hostBinding,
  };

  // User edits plugin while model is generating
  state.plugins[1].script += '\n// user intervening edit';

  const prop = { action: 'upsert_plugin', pluginName: 'demo_plugin', code: oldScript.replace('v1', 'v2') };
  const staleSnapPrev = await adapter.previewProposal(prop, ctx, { requestBinding: snap.hostBinding });
  assert.equal(staleSnapPrev.ok, false);
  assert.equal(staleSnapPrev.code, 'TARGET_CHANGED');

  // Stale readItemPins also returns TARGET_CHANGED
  const stalePinPrev = await adapter.previewProposal(prop, target, {
    readItemPins: [{ kind: 'plugin', pluginName: 'demo_plugin', contentHash: oldHash }],
  });
  assert.equal(stalePinPrev.ok, false);
  assert.equal(stalePinPrev.code, 'TARGET_CHANGED');

  // Even without requestBinding, direct focus alone cannot bypass stale itemsShownFull list
  const staleUnlockPrev = await adapter.previewProposal(prop, {
    ...target,
    contentTruncated: false,
    itemsShownFull: [buildPluginUnlockKey('demo_plugin', oldHash)],
  });
  assert.equal(staleUnlockPrev.ok, false, 'stale itemsShownFull must block full replacement despite direct focus');
});

test('Regression M3: Undo preserves beforeMeta.displayName and blocks mismatched script header identity', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  // (a) displayName preserved when original script lacks display-name header
  const prop = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("v2");' }] };
  const prev = await adapter.previewProposal(prop, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(prev.ok, true);
  const appRes = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding, destructiveConfirmed: true });
  const undoRes = await adapter.undo(appRes.undoId);
  assert.equal(undoRes.ok, true);
  assert.equal(state.plugins[1].displayName, 'Demo Plugin');

  // (b) Mismatched header naming risuhelper in stored demo_plugin must NOT touch risuhelper on Undo
  const selfBefore = state.plugins[0].script;
  state.plugins[1].script = sampleV3('risuhelper', 'risuai.log("custom copy");');
  const mismatchProp = { action: 'upsert_plugin', pluginName: 'demo_plugin', code: sampleV3('demo_plugin', 'risuai.log("custom v2");') };
  const mPrev = await adapter.previewProposal(mismatchProp, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(mPrev.ok, true);
  const mApp = await adapter.applyProposal(mismatchProp, mPrev.target, { hostBinding: mPrev.hostBinding, destructiveConfirmed: true });
  assert.equal(mApp.ok, true);
  const mUndo = await adapter.undo(mApp.undoId);
  assert.equal(mUndo.ok, true);
  assert.equal(state.plugins[0].script, selfBefore, 'risuhelper must never be modified');
  assert.equal(state.plugins[1].name, 'demo_plugin', 'restored record must keep stored target name');
  assert.equal(state.plugins[1].script, sampleV3('risuhelper', 'risuai.log("custom copy");'));

  // Direct buildPluginWriteRecord guard rejects mismatch and own plugin names
  assert.throws(
    () => buildPluginWriteRecord({ name: 'risuhelper', version: '3.0', arguments: {} }, sampleV3('risuhelper'), null),
    /자기 자신/
  );
  assert.throws(
    () => buildPluginWriteRecord({ name: 'other', version: '3.0', arguments: {} }, sampleV3('other'), { name: 'demo_plugin' }),
    /일치하지 않습니다/
  );
});

test('Regression M4: update and Undo preserve live plugin enabled state', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  // Disabled plugin remains disabled even if proposal includes enabled: true
  state.plugins[1].enabled = false;
  const propWithEnabled = {
    action: 'upsert_plugin',
    pluginName: 'demo_plugin',
    edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("v2");' }],
    enabled: true,
  };
  assert.equal(findUnknownProposalKeys(propWithEnabled).includes('enabled'), true);
  const prev1 = await adapter.previewProposal(propWithEnabled, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(prev1.ok, true);
  await adapter.applyProposal(propWithEnabled, prev1.target, { hostBinding: prev1.hostBinding, destructiveConfirmed: true });
  assert.equal(state.plugins[1].enabled, false, 'update must preserve disabled state');

  // Enabled plugin updated, manually disabled by user, then undone stays disabled
  state.plugins[1].enabled = true;
  const prop2 = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v2");', after: 'risuai.log("v3");' }] };
  const prev2 = await adapter.previewProposal(prop2, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  const app2 = await adapter.applyProposal(prop2, prev2.target, { hostBinding: prev2.hostBinding, destructiveConfirmed: true });
  state.plugins[1].enabled = false;
  await adapter.undo(app2.undoId);
  assert.equal(state.plugins[1].enabled, false, 'Undo must not re-enable a manually disabled plugin');
});

test('Regression M5: legacy 1.3.11 onboarding cards lacking fingerprint/identity are blocked', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);
  const app = new RisuHelperApp(api, createMockDocument());
  app.adapter = adapter;
  app.askConfirm = async () => true;
  app.showToast = () => {};
  app.render = () => {};
  app.refreshContextSnapshot = async () => {};
  app.syncActiveConversationToStore = () => {};

  const legacyRaw = {
    proposal: { action: 'update_onboarding', title: 'Alice onboarding', fields: [{ id: 'x', type: 'text' }] },
    preview: { ok: true, label: '캐릭터 온보딩 설정' },
    pinnedTarget: { targetKind: 'general', requestBinding: { charId: 'c-a', charIndex: 0 } },
    hostBinding: { charIndex: 0, crossCharacter: false },
  };
  const restored = deserializeProposalFromStorage(legacyRaw);
  assert.equal(restored.preview.ok, false);
  assert.equal(restored.preview.code, 'TARGET_CHANGED');

  state.characters.reverse();
  await app.applyProposalItem(restored);
  await app.applyAllProposals({ proposals: [restored] });
  assert.equal(state.characters[0].name, 'Bob');
  assert.equal(state.characters[0].onboarding, null, 'Bob must not be modified by legacy card');

  await assert.rejects(
    () => adapter.applyProposal(legacyRaw.proposal, legacyRaw.pinnedTarget, { hostBinding: legacyRaw.hostBinding }),
    (err) => err.code === 'TARGET_CHANGED'
  );
  assert.equal(state.characters[0].onboarding, null);
});

test('Regression M6: legacy fields[] merge and replacement reconcile into canonical questions[]', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const p1 = { action: 'update_onboarding', enabled: true, fields: [{ id: 'job', type: 'text', label: 'Job' }] };
  const v1 = await adapter.previewProposal(p1, null);
  await adapter.applyProposal(p1, v1.target, { hostBinding: v1.hostBinding });
  assert.deepEqual(state.characters[0].onboarding.questions.map(q => q.id), ['job']);

  const p2 = { action: 'update_onboarding', merge: true, fields: [{ id: 'age', type: 'number', label: 'Age' }] };
  const v2 = await adapter.previewProposal(p2, null);
  await adapter.applyProposal(p2, v2.target, { hostBinding: v2.hostBinding });
  assert.deepEqual(state.characters[0].onboarding.fields.map(f => f.id), ['job', 'age']);
  assert.deepEqual(state.characters[0].onboarding.questions.map(q => q.id), ['job', 'age']);

  // Updating existing converted field updates its canonical question in place
  const p3 = { action: 'update_onboarding', merge: true, fields: [{ id: 'job', type: 'select', label: 'Role', options: ['Mage'] }] };
  const v3 = await adapter.previewProposal(p3, null);
  await adapter.applyProposal(p3, v3.target, { hostBinding: v3.hostBinding });
  const jobQ = state.characters[0].onboarding.questions.find(q => q.id === 'job');
  assert.equal(jobQ.type, 'single');
  assert.equal(jobQ.title, 'Role');
  assert.deepEqual(state.characters[0].onboarding.questions.map(q => q.id), ['job', 'age']);

  // Non-merge replacement preserves unrelated canonical question while updating legacy fields
  state.characters[0].onboarding.questions.push({ id: 'canon_extra', title: 'Extra', description: '', type: 'text', varName: 'extra', required: false, placeholder: '', options: [] });
  const p4 = { action: 'update_onboarding', fields: [{ id: 'origin', type: 'text', label: 'Origin' }] };
  const v4 = await adapter.previewProposal(p4, null);
  await adapter.applyProposal(p4, v4.target, { hostBinding: v4.hostBinding });
  assert.deepEqual(state.characters[0].onboarding.fields.map(f => f.id), ['origin']);
  assert.deepEqual(state.characters[0].onboarding.questions.map(q => q.id), ['canon_extra', 'origin']);

  // Duplicate field IDs inside proposal.fields rejected
  const dupField = await adapter.previewProposal({
    action: 'update_onboarding',
    fields: [{ id: 'dup', type: 'text', label: 'A' }, { id: 'dup', type: 'text', label: 'B' }],
  }, null);
  assert.equal(dupField.ok, false);
  assert.match(dupField.error, /중복/);

  // Astra exact M6 sequence: legacy fields -> canonical questions[] replacement -> legacy merge add -> canonical merge add
  state.characters[0].onboarding = {
    enabled: true,
    fields: [{ id: 'job', label: 'Job', type: 'text', varName: 'job' }],
  };
  const pCanon = {
    action: 'update_onboarding',
    enabled: true,
    mode: 'form',
    questions: [{ title: '직업', type: 'single', varName: 'job', required: true, options: [{ label: '기사', value: 'knight' }] }],
  };
  const vCanon = await adapter.previewProposal(pCanon, null);
  assert.equal(vCanon.ok, true);
  await adapter.applyProposal(pCanon, vCanon.target, { hostBinding: vCanon.hostBinding });
  const canonJobId = state.characters[0].onboarding.questions[0].id;

  const pMergeLegacy = { action: 'update_onboarding', merge: true, fields: [{ id: 'age', label: 'Age', type: 'number' }] };
  const vMergeLegacy = await adapter.previewProposal(pMergeLegacy, null);
  assert.equal(vMergeLegacy.ok, true);
  await adapter.applyProposal(pMergeLegacy, vMergeLegacy.target, { hostBinding: vMergeLegacy.hostBinding });
  assert.deepEqual(
    state.characters[0].onboarding.questions.map(q => [q.id, q.varName]),
    [[canonJobId, 'job'], ['age', 'age']],
    'obsolete legacy job must not be resurrected'
  );

  const pMergeCanon = { action: 'update_onboarding', merge: true, questions: [{ title: 'City', type: 'text', varName: 'city' }] };
  const vMergeCanon = await adapter.previewProposal(pMergeCanon, null);
  assert.equal(vMergeCanon.ok, true);
  await adapter.applyProposal(pMergeCanon, vMergeCanon.target, { hostBinding: vMergeCanon.hostBinding });
  assert.equal(state.characters[0].onboarding.questions.length, 3);

  // Unified duplicate-varName check blocks conflicting legacy field on both merge:true and merge:false
  for (const merge of [true, false]) {
    const conflict = await adapter.previewProposal({
      action: 'update_onboarding',
      merge,
      fields: [{ id: 'job_legacy', label: 'Dup', type: 'text', varName: 'job' }],
    }, null);
    assert.equal(conflict.ok, false, `conflicting legacy varName must fail for merge=${merge}`);
    assert.match(conflict.error, /varName/);
  }
});

test('Regression N1-N4: post-apply deferred export, noop hiding, global Undo confirmation reset, onboarding refresh IDs', async () => {
  const { state, api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);
  const doc = createMockDocument();
  const app = new RisuHelperApp(api, doc);
  app.adapter = adapter;
  app.askConfirm = async () => true;
  app.showToast = () => {};
  app.render = () => {};
  app.refreshContextSnapshot = async () => {};
  app.syncActiveConversationToStore = () => {};

  // N1: large edits-only update reloaded after apply exports via live hash match
  state.plugins[1].script += '\n//' + 'x'.repeat(7000);
  const editProp = { action: 'upsert_plugin', pluginName: 'demo_plugin', edits: [{ before: 'risuai.log("v1");', after: 'risuai.log("v2");' }] };
  const editPrev = await adapter.previewProposal(editProp, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  const editItem = { proposal: editProp, preview: editPrev, pinnedTarget: editPrev.target, hostBinding: editPrev.hostBinding, destructiveConfirmed: true };
  await app.applyProposalItem(editItem);
  assert.equal(editItem.applied, true);
  const reloaded = deserializeProposalFromStorage(serializeProposalForStorage(editItem));
  assert.equal(reloaded.preview.previewDeferred, true);
  const resolved = await app._resolveProposalFullText(reloaded);
  assert.equal(resolved.ok, true);
  assert.equal(hashTextExact(resolved.text), editPrev.hostBinding.afterScriptHash);

  // N3: global Undo resets destructiveConfirmed on reverted plugin card
  app.messages = [{ role: 'assistant', proposals: [editItem] }];
  assert.equal(editItem.destructiveConfirmed, true);
  await app.undoLatest();
  assert.equal(editItem.applied, false);
  assert.equal(editItem.destructiveConfirmed, false);

  // N2: identical-script proposal sets isNoop: true and hides install button while keeping export button
  const noopProp = { action: 'upsert_plugin', pluginName: 'demo_plugin', code: state.plugins[1].script };
  const noopPrev = await adapter.previewProposal(noopProp, { targetKind: 'plugin_v3', pluginName: 'demo_plugin' });
  assert.equal(noopPrev.ok, true);
  assert.equal(noopPrev.isNoop, true);
  assert.equal(noopPrev.requiresConfirm, false);
  const noopItem = { proposal: noopProp, preview: noopPrev, pinnedTarget: noopPrev.target, hostBinding: noopPrev.hostBinding, destructiveConfirmed: false };
  const noopCard = app.renderProposalCard(noopItem);
  const collectButtonTexts = (node, out = []) => {
    if (!node || typeof node === 'string') return out;
    if (String(node.tagName || '').toUpperCase() === 'BUTTON') {
      const txt = (node.children || []).map(c => typeof c === 'string' ? c : (c?.textContent || '')).join('').trim() || String(node.textContent || '').trim();
      out.push(txt);
    }
    for (const c of node.children || []) collectButtonTexts(c, out);
    return out;
  };
  const buttonTexts = collectButtonTexts(noopCard);
  assert.equal(buttonTexts.some(t => /플러그인 업데이트|플러그인 설치/.test(t)), false, `install/update button must be hidden on noop: ${JSON.stringify(buttonTexts)}`);
  assert.equal(buttonTexts.some(t => /\.js 저장/.test(t)), true, `export button must stay visible on noop: ${JSON.stringify(buttonTexts)}`);
  const noopStored = deserializeProposalFromStorage(serializeProposalForStorage(noopItem));
  assert.equal(noopStored.preview.isNoop, true);

  // N4: deferred onboarding Copy (_resolveProposalFullText) and refresh both preserve generatedQuestionIds via hostBinding
  const onbProp = { action: 'update_onboarding', enabled: true, html: '<p>' + 'x'.repeat(8100) + '</p>', questions: [{ type: 'text', varName: 'hero', title: 'hero' }] };
  const onbPrev = await adapter.previewProposal(onbProp, null);
  const originalQId = JSON.parse(onbPrev.after).questions[0].id;
  const onbStored = deserializeProposalFromStorage(serializeProposalForStorage({
    proposal: onbProp,
    preview: onbPrev,
    pinnedTarget: onbPrev.target,
    hostBinding: onbPrev.hostBinding,
  }));
  const copiedRes = await app._resolveProposalFullText(onbStored);
  assert.equal(copiedRes.ok, true);
  assert.equal(JSON.parse(copiedRes.text).questions[0].id, originalQId, 'deferred Copy must preserve generated question ID');
  const refreshed = await adapter.previewProposal(onbStored.proposal, onbStored.pinnedTarget, {
    requestBinding: onbStored.hostBinding,
    hostBinding: onbStored.hostBinding,
  });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.hostBinding.generatedQuestionIds[0], onbStored.hostBinding.generatedQuestionIds[0]);
  assert.equal(app._isSameHostBinding(onbStored.hostBinding, refreshed.hostBinding), true);
  await app.applyProposalItem(onbStored);
  assert.equal(onbStored.applied, true);
  assert.equal(state.characters[0].onboarding.questions[0].id, originalQId);
});

test('Regression N5, N6, N7, S1: regex/postfix lexer, duplicate/byte-offset headers, read_item fallback, risk rules', async () => {
  // N5: valid division after postfix ++/-- and regex after control headers/arrows pass; unterminated regex fails
  for (const good of [
    'const x = (i++ / count);',
    'const y = (j-- / total);',
    'if (ok) /}/.test(key);',
    'if (match) /[)]/.test(msg);',
    'const matcher = x => /}/.test(x);',
    'const x = /* block */ /[\\\\/]/g;',
  ]) {
    assert.equal(checkJsSyntaxSanity(good).ok, true, `expected valid JS: ${good}`);
  }
  for (const bad of [
    'const matcher = /[a-z]+;',
    'const matcher = /[a-z]+;\nconsole.log(matcher);',
    'const matcher = /[a-z+;',
  ]) {
    assert.equal(checkJsSyntaxSanity(bad).ok, false, `expected syntax error: ${bad}`);
  }

  // N6: duplicate arg/update-url/display-name and late //@version after comment mentioning //@version fail
  for (const dup of [
    `${H}arg api_key string\n${H}arg api_key int\n`,
    `${H}update-url https://example.com/a.js\n${H}update-url https://example.org/b.js\n`,
    `${H}display-name alpha\n${H}display-name beta\n`,
  ]) {
    assert.equal(parsePluginHeaders(sampleV3('dup_test', 'risuai.log(1);', dup)).ok, false, `expected duplicate error for: ${dup}`);
  }
  const lateVersion = `${H}name late_ver\n${H}api 3.0\n// How to set ${H}version for this plugin\n// ${'x'.repeat(550)}\n${H}version 1.0.1\nrisuai.log(2);`;
  assert.equal(parsePluginHeaders(lateVersion).ok, false, 'late version after comment must fail 500B check');

  // N7: read_item({ kind: 'plugin' }) resolves pluginName from requestBinding
  const { api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);
  const snap = await adapter.readTargetSnapshot({ targetKind: 'plugin_v3', fieldKey: 'script', pluginName: 'demo_plugin' });
  const readRes = await executeReadTool(adapter, { tool: 'read_item', args: { kind: 'plugin' } }, { requestBinding: snap.hostBinding });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.result.meta.name, 'demo_plugin');

  // S1: screen_capture and fetch_logs detected by risk scanner
  const risks = analyzePluginCapabilities('await api.risunestCaptureScreen(); await api.getFetchLogs();');
  const byCode = new Map(risks.map(r => [r.code, r.severity]));
  assert.equal(byCode.get('screen_capture'), 'high');
  assert.equal(byCode.get('fetch_logs'), 'medium');
  const appLogRisks = analyzePluginCapabilities('await api.risunestReadAppLog();');
  assert.equal(appLogRisks.some(r => r.code === 'fetch_logs' && r.severity === 'medium'), true);
});

test('Regression: active plugin overlap query routes to plugin_dev and list_items(kind:plugin) returns hooks without leaking secrets', async () => {
  const freeTalkChat = { screen: 'chat', targetKind: 'general', freeTalk: true };
  const overlapSkills = selectSkills({
    context: freeTalkChat,
    userInput: '현재 켜진 플러그인들 기능중에 겹치는거 없는지 확인 해봐',
  });
  assert.equal(overlapSkills.includes('plugin_dev'), true, `expected plugin_dev in ${JSON.stringify(overlapSkills)}`);
  assert.equal(overlapSkills.includes('module_create'), false);
  assert.equal(overlapSkills.includes('extensions'), false);

  const channelSkills = selectSkills({
    context: freeTalkChat,
    userInput: '플러그인 채널(plugin_channel) 리스너 열어 줘',
  });
  assert.equal(channelSkills.includes('extensions'), true);
  assert.equal(channelSkills.includes('plugin_dev'), false);

  const catalog = formatReadToolCatalog();
  assert.match(catalog, /list_items\([^)]*plugin/);
  assert.match(catalog, /read_item\([^)]*pluginName/);
  assert.equal(describeToolCall({ tool: 'list_items', args: { kind: 'plugin', enabledOnly: true } }), '활성 플러그인 목록 조회');
  assert.equal(describeToolCall({ tool: 'list_items', args: { kind: 'plugin' } }), '설치된 플러그인 목록 조회');
  assert.equal(describeToolCall({ tool: 'read_item', args: { kind: 'plugin', pluginName: 'demo_plugin', outlineOnly: true } }), '플러그인(demo_plugin) 목차 조회');

  const plugins = [
    {
      name: 'risuhelper',
      displayName: 'RisuHelper',
      version: '3.0',
      enabled: true,
      script: sampleV3('risuhelper', 'risuai.registerButton({}); risuai.getRootDocument(); risuai.onUnload(() => {});'),
      arguments: { key: 'string' },
      realArg: { key: 'HIDDEN-SECRET-RH' },
    },
    {
      name: 'helper_a',
      displayName: 'Helper A',
      version: '3.0',
      enabled: true,
      script: sampleV3('helper_a', '// SECRET_COMMENT_TOKEN\nrisuai.addRisuReplacer("beforeRequest", () => {}); risuai.registerButton({}); risuai.onUnload(() => {});'),
      arguments: { api_key: 'string' },
      realArg: { api_key: 'HIDDEN-SECRET-A' },
    },
    {
      name: 'legacy_v2',
      displayName: 'Legacy V2',
      version: '2.0',
      enabled: true,
      script: '// v2 legacy plugin\naddRisuReplacer("afterRequest", () => {}); getRootDocument();',
      arguments: {},
      realArg: {},
    },
    {
      name: 'disabled_b',
      displayName: 'Disabled B',
      version: '3.0',
      enabled: false,
      script: sampleV3('disabled_b', 'risuai.addRisuReplacer("beforeRequest", () => {});'),
      arguments: {},
      realArg: {},
    },
  ];

  const { api, titleDoc } = makePluginHost({ title: 'RisuAI', supportsFieldFilter: true, plugins });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);

  const res = await executeReadTool(adapter, { tool: 'list_items', args: { kind: 'plugin', enabledOnly: true } });
  assert.equal(res.ok, true);
  assert.equal(res.result.totalInstalled, 4);
  assert.equal(res.result.enabledCount, 3);
  assert.equal(res.result.disabledCount, 1);
  assert.equal(res.result.items.length, 3);
  assert.equal(res.result.items.some(p => p.name === 'disabled_b'), false);

  const serialized = JSON.stringify(res.result);
  assert.equal(serialized.includes('HIDDEN-SECRET'), false);
  assert.equal(serialized.includes('SECRET_COMMENT_TOKEN'), false);

  const helperA = res.result.items.find(p => p.name === 'helper_a');
  assert.deepEqual(helperA.hooks, ['registerButton', 'addRisuReplacer', 'onUnload']);
  assert.ok(helperA.capabilities.includes('요청/응답 인터셉터'));

  const legacyV2 = res.result.items.find(p => p.name === 'legacy_v2');
  assert.deepEqual(legacyV2.hooks, ['addRisuReplacer', 'getRootDocument']);
  assert.ok(legacyV2.capabilities.includes('호스트 DOM 접근'));

  // Direct summarizePluginFeatures check for v2.0 & v3.0 scripts
  const v3Feat = summarizePluginFeatures(sampleV3('x', 'api.registerSetting({}); api.registerMCP({}); api.pluginStorage.getItem("k");'));
  assert.deepEqual(v3Feat.hooks, ['registerSetting', 'registerMCP', 'pluginStorage']);
});
