// SPDX-License-Identifier: GPL-3.0-only
// Regression suite for RapidCBS (@panpka/rapidcbs) & CBS parser compatibility:
// - B-01: Extended regex host directives (<cbs>, <move_top>, <order N>) preserved across preview/repair/create
// - M-01/M-02/M-03: Host-profile multi-pass ordering, raw CBS input selection, truncation metadata, bound interactive preview
// - M-04/N-06: Live CBS behavior probe matrix & non-Proxy Hardened flavor identification
// - M-05/N-01/N-02/N-03: Linear O(N) structural CBS scanner, compat diagnostics, JSON/CSS false-positive removal, audit coverage
// - M-06: Local preset engine comment short-circuiting & angle-bracket/bot/chat_index aliases
// - Knowledge/routing/privacy/markdown: .cbs hint, chat_input privacy, cbs_compat triggers, nested CBS tokenization

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hasCbsSyntax,
  parseRisuRegexFlags,
  scanCbsStructure,
  checkCbsStructure,
  inspectCbsCompatRisks,
  previewRegexApplication,
} from '../src/runtime-tools.js';
import { HostAdapter } from '../src/host-adapter.js';
import { probeHostCapabilities } from '../src/host-capabilities.js';
import { executeReadTool } from '../src/read-tools.js';
import { applyM3Proposal } from '../src/m3-actions.js';
import { renderPresetText, newPresetState, assembleRisuHelperMessages } from '../src/preset-engine.js';
import { normalizePreset } from '../src/preset-format.js';
import { extractAttachmentRoutingHints, createTextAttachmentFromBytes } from '../src/attachments.js';
import { shouldIncludeGhostwriteContext, buildConversationMessages } from '../src/llm.js';
import { buildSkillPromptSections, loadSkillPack } from '../src/skills.js';
import { tokenizeCode } from '../src/markdown.js';
import { serializeProposalForStorage, deserializeProposalFromStorage } from '../src/conversations.js';
import { RisuHelperApp } from '../src/ui.js';
import { createMockDocument } from './helpers/mock-document.mjs';

const CBS_PROBE_TEMPLATE =
  '{{#when::1}}{{settempvar::_rh_p::L}}{{:else}}{{settempvar::_rh_p::E}}{{/when}}{{tempvar::_rh_p}}|{{date::YYYY::1700000000000}}|{{// _rh_c}}|{{metadata::version}}';

function makeCharHost({
  title = 'RisuAI',
  parseImpl = null,
  customscript = [],
  globalLore = [],
  modules = [],
  alternateGreetings = [],
} = {}) {
  const chars = [
    {
      chaId: 'c-a',
      type: 'character',
      name: 'Alice',
      desc: 'desc',
      firstMessage: 'hi',
      alternateGreetings,
      customscript,
      globalLore,
      triggerscript: [],
      chatPage: 0,
      chats: [
        { id: 't-1', name: 'Chat 1', note: '', scriptstate: { $hp: '80', $secret: 'CHAT_A_SECRET' }, localLore: [], message: [{ role: 'char', data: 'Hello {{char}}' }] },
        { id: 't-2', name: 'Chat 2', name2: '', note: '', scriptstate: { $hp: '10', $secret: 'CHAT_B_SECRET' }, localLore: [], message: [{ role: 'char', data: 'Other' }] },
      ],
    },
  ];
  const state = { chars, modules, ci: 0, parseCalls: [] };
  const titleDoc = {
    async querySelector(sel) {
      return sel === 'title' ? { async textContent() { return title; } } : null;
    },
  };
  const api = {
    async getCurrentCharacterIndex() { return state.ci; },
    async getCurrentChatIndex() { return state.chars[state.ci].chatPage; },
    async getCharacter() { return structuredClone(state.chars[state.ci]); },
    async getCharacterFromIndex(i) { return state.chars[i] ? structuredClone(state.chars[i]) : null; },
    async setCharacter(c) { state.chars[state.ci] = structuredClone(c); },
    async setCharacterToIndex(i, c) { state.chars[i] = structuredClone(c); },
    async getDatabase(keys) {
      const full = { characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [] };
      const out = {};
      for (const k of Array.isArray(keys) ? keys : Object.keys(full)) {
        if (Object.hasOwn(full, k)) out[k] = full[k];
      }
      return out;
    },
    async setDatabase(patch) {
      if (Array.isArray(patch?.characters)) state.chars = structuredClone(patch.characters);
      if (Array.isArray(patch?.modules)) state.modules = structuredClone(patch.modules);
    },
    async parseRisuChat(text, opts) {
      state.parseCalls.push({ text, opts });
      if (parseImpl) return await parseImpl(text, opts, state);
      if (text === CBS_PROBE_TEMPLATE) return 'L|2023|{{// _rh_c}}';
      return String(text ?? '')
        .replaceAll('{{char}}', state.chars[state.ci].name)
        .replaceAll('{{getvar::secret}}', state.chars[state.ci].chats[state.chars[state.ci].chatPage].scriptstate.$secret);
    },
  };
  return { state, api, titleDoc };
}

test('B-01: parseRisuRegexFlags preserves extended host directives across preview and repair_workspace', async () => {
  const parsed = parseRisuRegexFlags('g<cbs><move_top><order 2>');
  assert.equal(parsed.jsFlags, 'g');
  assert.deepEqual(parsed.directives, ['<cbs>', '<move_top>', '<order 2>']);
  assert.equal(parsed.hasCbsPattern, true);
  assert.equal(parsed.hasInvalidFlags, false);
  assert.equal(parsed.normalizedFlag, 'g<cbs><move_top><order 2>');

  const dirty = parseRisuRegexFlags('gzg<cbs>x<move_bottom>');
  assert.equal(dirty.hasInvalidFlags, true);
  assert.equal(dirty.normalizedFlag, 'g<cbs><move_bottom>');

  const rx = { comment: 'dyn', in: '{{char}}', out: 'NEW', type: 'editdisplay', flag: 'g<cbs>', ableFlag: true };
  const prev = previewRegexApplication(rx, 'Alice here');
  assert.equal(prev.ok, true);
  assert.equal(prev.flags, 'g');
  assert.deepEqual(prev.directives, ['<cbs>']);
  assert.equal(prev.hasCbsPattern, true);

  // Dynamic <cbs> pattern with `u` flag does not fail static preview
  const dynU = previewRegexApplication({ ...rx, flag: 'gu<cbs>', in: '{{char}}' }, 'Alice');
  assert.equal(dynU.ok, true);
  assert.equal(dynU.dynamicCbsPattern, true);

  // repair_workspace preserves valid `g<cbs>` untouched, and keeps directives when cleaning bad flags
  const { state, api, titleDoc } = makeCharHost({
    customscript: [
      { comment: 'keep', in: '{{char}}', out: 'X', type: 'editdisplay', flag: 'g<cbs>', ableFlag: true },
      { comment: 'clean', in: 'foo', out: 'bar', type: 'editdisplay', flag: 'gz<move_top>', ableFlag: true },
    ],
  });
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor(titleDoc);
  const repair = await applyM3Proposal(adapter, { action: 'repair_workspace', fixRegexFlags: true }, null);
  assert.equal(repair.ok, true);
  assert.equal(state.chars[0].customscript[0].flag, 'g<cbs>');
  assert.equal(state.chars[0].customscript[1].flag, 'g<move_top>');
  await adapter.undo(repair.undoId);
  assert.equal(state.chars[0].customscript[1].flag, 'gz<move_top>');
});

test('M-01/M-02/M-03: pre-regex & post-regex multi-pass, 5-pass cap, raw CBS selection, truncation, and TOCTOU safety', async () => {
  // 1. Pre-regex CBS resolves {{char}} -> Alice so regex matching `Alice` succeeds
  const h1 = makeCharHost({
    parseImpl: async (text) => {
      if (text === CBS_PROBE_TEMPLATE) return 'L|2023|{{// _rh_c}}';
      if (text.includes('{{outer}}')) return text.replaceAll('{{outer}}', '{{inner}}');
      if (text.includes('{{inner}}')) return text.replaceAll('{{inner}}', 'RESOLVED');
      return text.replaceAll('{{char}}', 'Alice');
    },
  });
  const ad1 = new HostAdapter(h1.api);
  await ad1.probeHostFlavor(h1.titleDoc);
  const r1 = await executeReadTool(ad1, {
    tool: 'test_regex_cbs',
    args: { text: 'Hello {{char}}', regex: { in: 'Alice', out: '{{outer}}', flag: 'g', ableFlag: true } },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.result.regex.matched, true);
  assert.equal(r1.result.cbs.output, 'Hello RESOLVED');
  assert.equal(r1.result.cbs.passes, 2);
  assert.equal(r1.result.cbsParser.mode, 'rapidcbs-panpka');
  assert.ok(h1.state.parseCalls.every(c => c.opts.runVar === false && c.opts.processRegex === false));

  // 2. Non-converging multi-pass caps at 5
  let n = 0;
  const hCap = makeCharHost({
    parseImpl: async (text) => text === CBS_PROBE_TEMPLATE ? 'L|2023|{{// _rh_c}}' : text.replaceAll('{{loop}}', `{{loop}}-${++n}`),
  });
  const adCap = new HostAdapter(hCap.api);
  await adCap.probeHostFlavor(hCap.titleDoc);
  const capRes = await adCap.simulateRisuChat('{{loop}}', { multiPass: true, maxPasses: 5 });
  assert.equal(capRes.passes, 5);
  assert.equal(capRes.stopReason, 'max_passes');

  // 3. Plain sample + unmatched regex with CBS out previews replacement template
  const rUnmatched = await executeReadTool(ad1, {
    tool: 'test_regex_cbs',
    args: { text: 'plain', regex: { in: 'nomatch', out: '{{char}}' } },
  });
  assert.equal(rUnmatched.result.cbs.ok, true);
  assert.equal(rUnmatched.result.cbs.source, 'replacement_template');
  assert.equal(rUnmatched.result.cbs.output, 'Alice');

  // 4. CBS sample + unmatched plain regex keeps sample CBS result (never evaluates unrelated plain out)
  const rSampleKept = await executeReadTool(ad1, {
    tool: 'test_regex_cbs',
    args: { text: 'Hi {{char}}', regex: { in: 'nomatch', out: 'UNRELATED' } },
  });
  assert.equal(rSampleKept.result.cbs.source, 'sample');
  assert.equal(rSampleKept.result.cbs.output, 'Hi Alice');

  // 5. Truncation flag surfaced when input > 2000 chars
  const rLong = await executeReadTool(ad1, {
    tool: 'test_regex_cbs',
    args: { text: 'a'.repeat(2050) + '{{char}}' },
  });
  assert.equal(rLong.result.cbs.truncated, true);
  assert.equal(rLong.result.cbs.stopReason, 'limit');

  // 6. runCbs: false executes 0 parseRisuChat calls & 0 probes
  h1.state.parseCalls.length = 0;
  await executeReadTool(ad1, { tool: 'test_regex_cbs', args: { text: '{{char}}', runCbs: false } });
  assert.equal(h1.state.parseCalls.length, 0);

  // 7. Chat switch during pass 2 discards switched-chat output
  let passIdx = 0;
  const hSwitch = makeCharHost({
    parseImpl: async (text, _opts, st) => {
      if (text === CBS_PROBE_TEMPLATE) return 'L|2023|{{// _rh_c}}';
      passIdx++;
      if (passIdx === 1) {
        st.chars[0].chatPage = 1; // user switches to Chat 2 mid-flight!
        return '{{getvar::secret}}';
      }
      return st.chars[0].chats[st.chars[0].chatPage].scriptstate.$secret;
    },
  });
  const adSwitch = new HostAdapter(hSwitch.api);
  await adSwitch.probeHostFlavor(hSwitch.titleDoc);
  const rb = await adSwitch.captureActiveRequestBinding();
  const switched = await adSwitch._simulateRisuChatBound('{{outer}}', { multiPass: true, maxPasses: 5 }, rb, { abortOnChange: false });
  assert.equal(switched.targetChanged, true);
  assert.equal(switched.output, undefined);

  // 8. Interactive UI regex tester uses bound execution and does NOT leak Chat B secret
  const hUi = makeCharHost();
  const adUi = new HostAdapter(hUi.api);
  await adUi.probeHostFlavor(hUi.titleDoc);
  const uiBinding = await adUi.captureActiveRequestBinding();
  const app = new RisuHelperApp(hUi.api, createMockDocument());
  app.adapter = adUi;
  const card = app.renderProposalCard({
    cardKey: 'rx-1',
    proposal: { action: 'upsert_regex', title: 't' },
    pinnedTarget: { targetKind: 'char_regex', requestBinding: uiBinding },
    hostBinding: uiBinding,
    preview: {
      ok: true,
      label: 'regex',
      before: '',
      after: '',
      regexPreview: {
        ok: true,
        matched: false,
        matchCount: 0,
        before: 'hi',
        after: 'hi',
        flags: 'g',
        entry: { in: 'hi', out: '{{getvar::secret}}', flag: 'g', ableFlag: true, type: 'editdisplay' },
      },
    },
  });
  hUi.state.chars[0].chatPage = 1;
  const findAll = (n, out = []) => { if (!n || typeof n === 'string') return out; out.push(n); for (const c of n.children || []) findAll(c, out); return out; };
  const btn = findAll(card).find(n => n.tagName === 'BUTTON' && n.textContent === '실행 테스트');
  assert.ok(btn);
  await btn.listeners.get('click')[0]({ target: btn });
  const pre = findAll(card).find(n => n.tagName === 'PRE');
  assert.equal(pre.textContent.includes('CHAT_B_SECRET'), false);
  assert.match(pre.textContent, /생략했습니다/);
});

test('M-04/N-06: CBS probe signature matrix and non-Proxy Hardened detection', async () => {
  const cases = [
    ['L|2023|{{// _rh_c}}|2026.12.242', { probed: true, mode: 'rapidcbs-panpka', lazyWhen: true, msTimestamp: true, stripsLineComment: false, hostVersion: '2026.12.242' }],
    ['L|2023|{{// _rh_c}}', { probed: true, mode: 'rapidcbs-panpka', lazyWhen: true, msTimestamp: true, stripsLineComment: false, hostVersion: null }],
    ['E|1970|{{// _rh_c}}|2026.10.1', { probed: true, mode: 'legacy-or-compat', lazyWhen: false, msTimestamp: false, stripsLineComment: false, hostVersion: '2026.10.1' }],
    ['L|1970|', { probed: true, mode: 'mixed', lazyWhen: true, msTimestamp: false, stripsLineComment: true, hostVersion: null }],
    ['unexpected output', { probed: false, mode: 'unknown', lazyWhen: null, msTimestamp: null, stripsLineComment: null, hostVersion: null }],
    [CBS_PROBE_TEMPLATE, { probed: false, mode: 'unknown', lazyWhen: null, msTimestamp: null, stripsLineComment: null, hostVersion: null }],
  ];
  for (const [reply, expected] of cases) {
    const { api, titleDoc } = makeCharHost({ parseImpl: async () => reply });
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor(titleDoc);
    assert.deepEqual(await adapter.probeCbsParserBehavior(), expected);
  }
  const { api: throwingApi, titleDoc: td } = makeCharHost({ parseImpl: async () => { throw new Error('No character selected'); } });
  const adErr = new HostAdapter(throwingApi);
  await adErr.probeHostFlavor(td);
  assert.equal((await adErr.probeCbsParserBehavior()).mode, 'unknown');

  // N-06: non-Proxy Hardened build with generic <title>RisuAI</title> resolves to RisuAI-Hardened
  const hardenedApi = {
    async getCharacterFromIndex() { return null; },
    async getDatabase() { return {}; },
  };
  const hardenedProbe = await probeHostCapabilities(hardenedApi, td);
  assert.equal(hardenedProbe.name, 'RisuAI-Hardened');
  assert.equal(hardenedProbe.defaultCbsParser, 'legacy-js');
  assert.equal(hardenedProbe.capabilities.parseRisuChat, false);
});

test('M-05/N-01/N-02/N-03: structural scanner, compat warnings, audit coverage, and 100k linear perf', async () => {
  assert.equal(hasCbsSyntax('<user>'), true);
  assert.equal(hasCbsSyntax('{#if 1#}'), true);
  assert.equal(hasCbsSyntax('plain text'), false);

  // Ordinary JSON / CSS double braces do NOT trigger false balance errors
  assert.equal(checkCbsStructure('{"hero":{"name":"A"}}'), null);
  assert.equal(checkCbsStructure('.a { color: red; } }'), null);
  assert.ok(checkCbsStructure('{{#when::1}}hello'));
  assert.equal(checkCbsStructure('{{#when::1}}hello{{/}}'), null);
  assert.ok(checkCbsStructure('{{/when}}'));

  // Compat risks: 15+ digit ts, {{//}} with inner macro, eager #when, #pure exclusion, MMM info-only
  const panpkaProfile = { lazyWhen: true, msTimestamp: true, stripsLineComment: false };
  const legacyProfile = { lazyWhen: false, msTimestamp: false, stripsLineComment: false };
  const sample = [
    '{{date::YYYY::1700000000000000}}',
    '{{// {{setvar::x::1}}}}',
    '{{#when::1}}\n{{settempvar::a::b}}\n{{/}}',
    '{{#pure}}{{date::YYYY::1700000000000000}}{{// hidden}}{{/pure}}',
    '{{date::MMMM::1776243600000}}',
  ].join('\n');

  const pRisks = inspectCbsCompatRisks(sample, panpkaProfile, { includeInfo: true });
  assert.equal(pRisks.find(r => r.code === 'legacy_timestamp_mul1000')?.severity, 'warn');
  assert.match(pRisks.find(r => r.code === 'line_comment_active')?.message || '', /내부 CBS/);
  assert.equal(pRisks.some(r => r.code === 'eager_when_var_write'), false, 'panpka must not warn on lazy #when');
  assert.equal(pRisks.find(r => r.code === 'month_a_collision')?.severity, 'info');

  const lRisks = inspectCbsCompatRisks(sample, legacyProfile, { includeInfo: false });
  assert.equal(lRisks.find(r => r.code === 'eager_when_var_write')?.severity, 'warn');
  assert.equal(lRisks.some(r => r.code === 'month_a_collision'), false, 'MMM quirk is info-only');

  // Module lore/regex & alternateGreetings audited statically
  const { api, titleDoc } = makeCharHost({
    alternateGreetings: ['{{#when::1}}unclosed'],
    modules: [{
      id: 'm1',
      name: 'Mod1',
      lorebook: [{ comment: 'ml', content: '{{#if 1}}unclosed' }],
      regex: [{ comment: 'mr', in: 'a', out: '{{// leak}}', flag: 'g', ableFlag: true }],
      trigger: [],
    }],
  });
  const ad = new HostAdapter(api);
  await ad.probeHostFlavor(titleDoc);
  const audit = await executeReadTool(ad, { tool: 'audit_workspace', args: { scope: 'all', moduleIndex: 0 } });
  const labels = audit.result.findings.map(f => f.location).join(' | ');
  assert.match(labels, /추가 첫 메시지 #1/);
  assert.match(labels, /모듈 "Mod1" 로어북 #1/);
  assert.match(labels, /모듈 "Mod1" 정규식/);

  // 100k linear performance check
  const big = 'text {{char}} {{#when::1}}ok{{/}} '.repeat(3500);
  const t0 = Date.now();
  scanCbsStructure(big, { collectRisks: true, cbsProfile: panpkaProfile, includeInfo: true });
  assert.ok(Date.now() - t0 < 300, 'structural scanner must stay fast on 100k chars');
});

test('M-06: preset-engine discards comments before evaluating nested args and supports aliases', () => {
  const loreUsage = { used: false };
  const ctx = {
    globals: {},
    variables: {},
    fields: { user: 'Alice', char: 'Bob', lorebook: 'LORE' },
    chatIndex: 4,
    loreUsage,
  };
  assert.equal(renderPresetText('A{{// {{lorebook}}}}B', ctx), 'AB');
  assert.equal(loreUsage.used, false, 'commented {{lorebook}} must not mark loreUsage.used');
  assert.equal(renderPresetText('A{{comment::{{date::YYYY}}}}B', ctx), 'AB');
  assert.equal(renderPresetText('<UsEr>/<bot>/{{chat_index}}', ctx), 'Alice/Bob/4');
});

test('Knowledge, routing, .cbs hint, chat_input privacy, and nested Markdown CBS highlighting', () => {
  assert.match(extractAttachmentRoutingHints([{ kind: 'text', name: 'macro.cbs', ext: 'cbs' }]), /rapidcbs/i);
  assert.equal(shouldIncludeGhostwriteContext('{{#when::1}} 문법 설명해 줘'), false);
  assert.equal(shouldIncludeGhostwriteContext('useLegacyJsCbsParser 어디서 켜?'), false);

  const compatPack = buildSkillPromptSections({ userInput: 'RapidCBS panpka compat 차이가 뭐야?' });
  assert.match(compatPack.knowledgeText, /eager_when/);
  assert.match(compatPack.knowledgeText, /AMpril/);

  const ordinaryDate = buildSkillPromptSections({ userInput: 'date 관련 설정 알려 줘' });
  assert.equal(ordinaryDate.knowledgeText.includes('eager_when'), false, 'bare date must not trigger cbs_compat');

  const l2Pack = loadSkillPack(['cbs_compat']);
  assert.match(l2Pack.text, /eager_when/);

  const tokens = tokenizeCode('{{date::YYYY::{{getvar::ts}}}}', 'cbs');
  assert.deepEqual(tokens, [{ type: 'op', text: '{{date::YYYY::{{getvar::ts}}}}' }]);
});

test('Astra Review B-01: combined/long directives preserved & case-sensitive <cbs> parsing', async () => {
  const longFlag = 'g<cbs, move_bottom, no_end_nl, repeat_back, order 2>';
  const parsed = parseRisuRegexFlags(longFlag);
  assert.deepEqual(parsed.directives, ['<cbs, move_bottom, no_end_nl, repeat_back, order 2>']);
  assert.deepEqual(parsed.actions, ['cbs', 'move_bottom', 'no_end_nl', 'repeat_back']);
  assert.equal(parsed.order, 2);
  assert.equal(parsed.hasCbsPattern, true);
  assert.equal(parsed.hasInvalidFlags, false);
  assert.equal(parsed.normalizedFlag, longFlag);

  const shortCombined = parseRisuRegexFlags('g<cbs, order 2>');
  assert.equal(shortCombined.hasCbsPattern, true);
  assert.equal(shortCombined.order, 2);

  const upperCbs = parseRisuRegexFlags('g<CBS>');
  assert.equal(upperCbs.hasCbsPattern, false, 'upstream directive actions are case-sensitive');

  const { state, api, titleDoc } = makeCharHost({
    customscript: [
      { comment: 'combined', in: '{{char}}', out: '$&', type: 'editdisplay', flag: longFlag, ableFlag: true },
      { comment: 'dirty', in: 'foo', out: 'bar', type: 'editdisplay', flag: 'gz<move_top>', ableFlag: true },
    ],
  });
  const ad = new HostAdapter(api);
  await ad.probeHostFlavor(titleDoc);
  const repair = await applyM3Proposal(ad, { action: 'repair_workspace', fixRegexFlags: true }, null);
  assert.equal(repair.ok, true);
  assert.equal(state.chars[0].customscript[0].flag, longFlag);
  assert.equal(state.chars[0].customscript[1].flag, 'g<move_top>');
});

test('Astra Review B-02: production card paths preserve cbsChatBinding across chat switch and storage roundtrip', async () => {
  const rx = { in: 'Hello', out: '{{getvar::secret}}', flag: 'g', ableFlag: true, type: 'editdisplay', comment: 'sec' };
  const cases = [
    { action: 'upsert_regex', scope: 'character', ...rx },
    { action: 'upsert_regex', scope: 'module', moduleIndex: 0, ...rx },
    { action: 'create_module', name: 'NewMod', regex: [rx] },
  ];
  const findAll = (n, out = []) => {
    if (!n || typeof n === 'string') return out;
    out.push(n);
    for (const c of n.children || []) findAll(c, out);
    return out;
  };
  for (const proposal of cases) {
    const { api, state, titleDoc } = makeCharHost({ modules: [{ name: 'M', id: 'm1', regex: [] }] });
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor(titleDoc);
    const requestBinding = await adapter.captureActiveRequestBinding();
    const pinnedCtx = { targetKind: 'general', requestBinding };
    const preview = await adapter.previewProposal(proposal, pinnedCtx, { requestBinding });
    assert.equal(preview.ok, true, `${proposal.action}/${proposal.scope}: ${preview.error}`);
    assert.ok(preview.cbsChatBinding, `${proposal.action}/${proposal.scope}: must attach cbsChatBinding`);

    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter = adapter;
    const msg = {};
    app._applyLoopResultToMessage(msg, {
      parsed: { proposals: [proposal], errors: [] },
      previewedProposals: [{ proposal, preview }],
      pinnedCtx,
    });
    const item = msg.proposals[0];
    assert.ok(item.cbsChatBinding);

    // Storage roundtrip retains cbsChatBinding
    const stored = serializeProposalForStorage(item);
    const restored = deserializeProposalFromStorage(stored);
    assert.equal(restored.cbsChatBinding.chatId, 't-1');

    const card = app.renderProposalCard(item);
    const btn = findAll(card).find(n => n.tagName === 'BUTTON' && n.textContent === '실행 테스트');
    assert.ok(btn);

    // Same chat -> CHAT_A_SECRET Alice
    await btn.listeners.get('click')[0]({ target: btn });
    assert.equal(item._regexLive.cbsOutput, 'CHAT_A_SECRET Alice');

    // Switched chat -> blocked, never CHAT_B_SECRET
    state.chars[0].chatPage = 1;
    await btn.listeners.get('click')[0]({ target: btn });
    assert.equal(item._regexLive.cbsOutput, undefined);
    assert.match(item._regexLive.cbsNotice, /생략했습니다/);
  }
});

test('Astra Review M-01/M-02: disguised Haejeok Proxy, .240 vs .241+ pass counts, and live-probed audit_workspace', async () => {
  // Disguised HaejeokRisuai with <title>Risuai</title> and catch-all Proxy
  const hHaejeok = makeCharHost({
    title: 'Risuai',
    parseImpl: async (t) => t === CBS_PROBE_TEMPLATE ? 'E|1970|{{// _rh_c}}|2026.10.1' : t.replaceAll('{{outer}}', '{{inner}}').replaceAll('{{inner}}', 'DONE'),
  });
  hHaejeok.api.getRuntimeInfo = async () => ({ apiVersion: '3.0', platform: 'web', saveMethod: 'local' });
  const proxyApi = new Proxy(hHaejeok.api, { get: (o, k) => o[k] || (async () => { throw new Error('Not found'); }) });
  const adH = new HostAdapter(proxyApi);
  await adH.probeHostFlavor(hHaejeok.titleDoc);
  const infoH = (await executeReadTool(adH, { tool: 'host_info', args: {} })).result;
  assert.equal(infoH.hostDefaultCbsParser, 'legacy-js');
  assert.equal(infoH.scriptCbsMaxPasses, 1);
  assert.equal(infoH.legacyToggleSetting, undefined);

  // RisuAI v2026.12.240 (1-pass) vs v2026.12.241 (5-pass)
  for (const [ver, expectedPasses] of [['2026.12.240', 1], ['2026.12.241', 5]]) {
    const hv = makeCharHost({
      title: 'RisuAI',
      parseImpl: async (t) => t === CBS_PROBE_TEMPLATE ? `L|2023|{{// _rh_c}}|${ver}` : t,
    });
    hv.api.getRuntimeInfo = async () => ({ apiVersion: '3.0', platform: 'web', saveMethod: 'local' });
    const adv = new HostAdapter(new Proxy(hv.api, { get: (o, k) => o[k] || (async () => { throw new Error('Not found'); }) }));
    await adv.probeHostFlavor(hv.titleDoc);
    const infoV = (await executeReadTool(adv, { tool: 'host_info', args: {} })).result;
    assert.equal(infoV.scriptCbsMaxPasses, expectedPasses);
  }

  // M-02: audit_workspace uses live probe when useLegacyCBS is toggled on
  const hToggle = makeCharHost({
    title: 'RisuAI',
    parseImpl: async () => 'E|1970|{{// _rh_c}}|2026.12.242',
    globalLore: [{ comment: 'w', content: '{{#when::1}}{{setvar::x::1}}{{:else}}{{setvar::x::0}}{{/when}}' }],
  });
  const adT = new HostAdapter(hToggle.api);
  await adT.probeHostFlavor(hToggle.titleDoc);
  const auditT = (await executeReadTool(adT, { tool: 'audit_workspace', args: { scope: 'character' } })).result;
  assert.equal(auditT.cbsParserProfile.source, 'live_probe');
  assert.equal(auditT.cbsParserProfile.mode, 'legacy-or-compat');
  assert.equal(auditT.healthy, false);
  assert.ok(auditT.findings.some(f => /양쪽 분기/.test(f.message)));
});

test('Astra Review M-03/M-04/M-05: invalid flags rejected, move_top/move_bottom/$n/no_end_nl, unresolved <cbs> pattern, and explicit cbs alongside regex', async () => {
  const { api, titleDoc } = makeCharHost();
  const ad = new HostAdapter(api);
  await ad.probeHostFlavor(titleDoc);

  // M-03: invalid `guv` rejected on preview & apply
  const badFlagProp = { action: 'upsert_regex', scope: 'character', in: 'Hello', out: 'A', flag: 'guv', ableFlag: true };
  const badPrev = await ad.previewProposal(badFlagProp, { targetKind: 'general' });
  assert.equal(badPrev.ok, false);
  await assert.rejects(() => ad.applyProposal(badFlagProp, { targetKind: 'general' }, {}), /유효하지 않은 정규식 플래그/);

  // M-03: create_module propagates invalid resolved dynamic <cbs> pattern
  const badMod = await ad.previewProposal(
    { action: 'create_module', name: 'Bad', regex: [{ in: '({{char}}', out: 'X', flag: 'gu<cbs>', ableFlag: true }] },
    { targetKind: 'general' }
  );
  assert.equal(badMod.ok, false);
  assert.match(badMod.error, /정규식 문법 오류/);

  // M-04: move_top strips `g` and moves first match to top; $n and no_end_nl respected
  const mvTop = previewRegexApplication({ in: 'Alice', out: 'X', flag: 'g<move_top>', ableFlag: true }, 'Hi Alice Alice');
  assert.equal(mvTop.matchCount, 1);
  assert.equal(mvTop.after, 'X\nHi  Alice');
  const mvBot = previewRegexApplication({ in: 'Alice', out: 'X', flag: 'g<move_bottom>', ableFlag: true }, 'Hi Alice Alice');
  assert.equal(mvBot.after, 'Hi  Alice\nX');
  const nlOut = previewRegexApplication({ in: 'a', out: '<b>$n</b>', flag: 'g', ableFlag: true }, 'a');
  assert.equal(nlOut.after, '<b>\n</b>\n');
  const noEndNl = previewRegexApplication({ in: 'a', out: '<b>', flag: 'g<no_end_nl>', ableFlag: true }, 'a');
  assert.equal(noEndNl.after, '<b>');

  // M-05: throwing parseRisuChat on <cbs> pattern returns unresolvedPattern: true, matched: null
  const hFail = makeCharHost({ parseImpl: async () => { throw new Error('No active chat'); } });
  const adFail = new HostAdapter(hFail.api);
  await adFail.probeHostFlavor(hFail.titleDoc);
  const unres = (await executeReadTool(adFail, {
    tool: 'test_regex_cbs',
    args: { text: 'Alice', regex: { in: '{{char}}', out: 'X', flag: 'g<cbs>', ableFlag: true } },
  })).result;
  assert.equal(unres.regex.unresolvedPattern, true);
  assert.equal(unres.regex.matched, null);

  // M-05: explicit args.cbs alongside <cbs> regex still resolves regex pattern
  const withExplicit = (await executeReadTool(ad, {
    tool: 'test_regex_cbs',
    args: { text: 'Hi Alice', regex: { in: '{{char}}', out: 'X', flag: 'g<cbs>', ableFlag: true }, cbs: '{{char}}' },
  })).result;
  assert.equal(withExplicit.regex.matched, true);
  assert.equal(withExplicit.regex.after, 'Hi X');
  assert.equal(withExplicit.cbs.source, 'explicit');
  assert.equal(withExplicit.cbs.output, 'Alice');
});

test('Astra Review M-06/N-01/N-02/N-03/N-04/S-01: privacy, chat_index assembly, truncation accumulation, literal #when, cbsSource labels, and linear asset audit', async () => {
  // M-06: CBS troubleshooting & .cbs attachment skip chat transcript; genuine transcript summary keeps it
  const att = createTextAttachmentFromBytes({ name: 'logic.cbs', bytes: new TextEncoder().encode('{{#when::1}}ok{{/when}}') });
  const snap = {
    target: { targetKind: 'chat_input' },
    chatContext: { charName: 'A', chatName: 'Chat 1', messageCount: 1, transcript: [{ role: 'char', text: 'private-history' }] },
  };
  for (const [q, files, shouldLeak] of [
    ['{{settempvar::x::1}} 문법 설명해 줘', [], false],
    ['RapidCBS 버그 정리해 줘', [], false],
    ['How does RapidCBS work?', [], false],
    ['첨부파일 문법 설명해 줘', [att.attachment || att], false],
    ['지금까지 대화 내용 정리해 줘', [], true],
  ]) {
    const msgs = buildConversationMessages({ snapshot: snap, context: { targetKind: 'chat_input' }, userInput: q, history: [], userAttachments: files });
    assert.equal(JSON.stringify(msgs).includes('private-history'), shouldLeak, q);
  }
  assert.equal(shouldIncludeGhostwriteContext('RapidCBS 버그 정리해 줘'), false);

  // N-01: {{chat_index}} matches {{chatindex}} through assembleRisuHelperMessages
  const preset = normalizePreset({ name: 'counter', promptTemplate: [{ type: 'plain', text: '{{chatindex}} / {{chat_index}}' }, { type: 'chat', rangeStart: 0, rangeEnd: 'end' }] });
  const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
  const assembled = assembleRisuHelperMessages({
    presetState: { ...newPresetState(), mode: 'preset', preset },
    history,
    directMessages: [{ role: 'system', content: 'guide' }, ...history, { role: 'user', content: 'hey' }],
  });
  assert.equal(assembled.issues.length, 0);
  assert.equal(assembled.messages[0].content, '2 / 2');

  // N-02: truncated <cbs> pattern -> unresolved, truncated pre-regex preserved across post-regex, single-pass output clipped
  const hTrunc = makeCharHost({
    parseImpl: async (t) => {
      if (t === CBS_PROBE_TEMPLATE) return 'L|2023|{{// _rh_c}}|2026.12.242';
      if (t === '{{big}}') return 'a'.repeat(3500);
      if (t.includes('Hello')) return 'Hello {{char}}';
      return 'SHORT';
    },
  });
  const adTrunc = new HostAdapter(hTrunc.api);
  await adTrunc.probeHostFlavor(hTrunc.titleDoc);
  const truncPat = (await executeReadTool(adTrunc, {
    tool: 'test_regex_cbs',
    args: { text: 'Alice', regex: { in: '{{char}}' + 'a'.repeat(2100), out: 'X', flag: 'g<cbs>', ableFlag: true } },
  })).result;
  assert.equal(truncPat.regex.unresolvedPattern, true);

  const truncSample = (await executeReadTool(adTrunc, {
    tool: 'test_regex_cbs',
    args: { text: 'Hello {{char}}' + 'a'.repeat(2100), regex: { in: 'Hello.*', out: '{{char}}', flag: 'g', ableFlag: true } },
  })).result;
  assert.equal(truncSample.cbs.truncated, true);
  assert.equal(truncSample.cbs.stopReason, 'limit');

  const truncOut = (await executeReadTool(adTrunc, {
    tool: 'test_regex_cbs',
    args: { cbs: '{{big}}' },
  })).result;
  assert.equal(truncOut.cbs.truncated, true);
  assert.equal(truncOut.cbs.stopReason, 'limit');

  // N-03: nested dummy #when inside #pure does NOT corrupt outer whenDepth
  const nestedRisks = inspectCbsCompatRisks('{{#when::1}}{{#pure}}{{#when::0}}X{{/when}}{{/pure}}{{settempvar::x::y}}{{/when}}', { lazyWhen: false });
  assert.equal(nestedRisks.some(r => r.code === 'eager_when_var_write'), true);

  // N-04: _formatRegexPreviewLines labels cbsSource clearly
  const app = new RisuHelperApp(hTrunc.api, createMockDocument());
  assert.match(app._formatRegexPreviewLines({ ok: true, flags: 'g', matchCount: 1, before: 'a', after: 'b', cbsOutput: 'x', cbsSource: 'sample' }), /입력 CBS 전개\(정규식 적용 전\)/);
  assert.match(app._formatRegexPreviewLines({ ok: true, flags: 'g', matchCount: 0, before: 'a', after: 'a', cbsOutput: 'x', cbsSource: 'replacement_template' }), /치환 템플릿 CBS 테스트\(미매칭\)/);
  assert.match(app._formatRegexPreviewLines({ ok: true, flags: 'g', unresolvedPattern: true, unresolvedReason: '불가', before: 'a', after: 'a' }), /매칭: 미판정/);

  // S-01: linear 100K literal-range + asset audit
  const bigAssetDoc = ('{{#pure}}{{img::fake}}{{/pure}} ' + '{{img::ok}} ').repeat(2500);
  const hAsset = makeCharHost({ globalLore: [{ comment: 'big', content: bigAssetDoc }] });
  const adAsset = new HostAdapter(hAsset.api);
  await adAsset.probeHostFlavor(hAsset.titleDoc);
  const t0 = Date.now();
  await executeReadTool(adAsset, { tool: 'audit_workspace', args: { scope: 'character' } });
  assert.ok(Date.now() - t0 < 500, 'asset literal-range audit must stay linear on ~100K doc');
});

test('Astra Re-verification #2: deferred refresh chat-isolation, ID-less chat cloning, directive-only default g flag, and CBS privacy edge cases', async () => {
  const findAll = (n, out = []) => {
    if (!n || typeof n === 'string') return out;
    out.push(n);
    for (const c of n.children || []) findAll(c, out);
    return out;
  };

  // 1. B-02 (Deferred preview refresh): reloaded >8K upsert_regex switched to Chat B must NOT leak Chat B sample or secret
  {
    const { api, state, titleDoc } = makeCharHost();
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor(titleDoc);
    const requestBinding = await ad.captureActiveRequestBinding();
    const pinnedCtx = { targetKind: 'general', requestBinding };
    const proposal = {
      action: 'upsert_regex',
      scope: 'character',
      in: 'Hello|Other',
      out: '{{getvar::secret}}' + '<span>test</span>'.repeat(500),
      flag: 'g',
      ableFlag: true,
      type: 'editdisplay',
      comment: 'sec-deferred',
    };
    const preview = await ad.previewProposal(proposal, pinnedCtx, { requestBinding });
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter = ad;
    app.render = () => {};
    app.showToast = () => {};
    const msg = {};
    app._applyLoopResultToMessage(msg, { parsed: { proposals: [proposal], errors: [] }, previewedProposals: [{ proposal, preview }], pinnedCtx });
    const restored = deserializeProposalFromStorage(serializeProposalForStorage(msg.proposals[0]));
    assert.equal(restored.preview.previewDeferred, true);
    assert.equal(restored.cbsChatBinding.chatId, 't-1');

    state.chars[0].chatPage = 1;
    const card = app.renderProposalCard(restored);
    const refreshBtn = findAll(card).find(n => n.tagName === 'BUTTON' && n.textContent.includes('다시 계산'));
    assert.ok(refreshBtn);
    await refreshBtn.listeners.get('click')[0]({ target: refreshBtn });
    assert.equal(restored.preview.regexPreview.before, '');
    assert.equal(restored.preview.regexPreview.cbsOutput, undefined);
    assert.equal(app._formatRegexPreviewLines(restored.preview.regexPreview).includes('CHAT_B_SECRET'), false);
    assert.match(restored.preview.regexPreview.cbsNotice, /생략했습니다/);
    assert.equal(restored.cbsChatBinding.chatId, 't-1');
  }

  // 2. B-02 (ID-less chats): all 3 production paths keep structured chatFingerprint & uniqueness metadata
  for (const kind of ['char', 'module', 'create']) {
    const { api, state, titleDoc } = makeCharHost({ modules: [{ name: 'M', id: 'm1', regex: [] }] });
    delete state.chars[0].chats[0].id;
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor(titleDoc);
    const requestBinding = await ad.captureActiveRequestBinding();
    const pinnedCtx = { targetKind: 'general', requestBinding };
    const rx = { in: 'Hello|Other', out: '{{getvar::secret}}', flag: 'g', ableFlag: true, type: 'editdisplay', comment: 'idless' };
    const proposal = kind === 'create'
      ? { action: 'create_module', name: 'NewMod', regex: [rx] }
      : { action: 'upsert_regex', scope: kind === 'char' ? 'character' : 'module', ...(kind === 'module' ? { moduleIndex: 0 } : {}), ...rx };
    const preview = await ad.previewProposal(proposal, pinnedCtx, { requestBinding });
    assert.equal(preview.ok, true, `${kind}: ${preview.error}`);

    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter = ad;
    const msg = {};
    app._applyLoopResultToMessage(msg, { parsed: { proposals: [proposal], errors: [] }, previewedProposals: [{ proposal, preview }], pinnedCtx });
    const item = msg.proposals[0];
    assert.equal(typeof item.cbsChatBinding.chatFingerprint, 'object');
    assert.equal(item.cbsChatBinding.chatExactUniqueAtCapture, true);
    assert.equal(item.cbsChatBinding.chatId, null);

    const card = app.renderProposalCard(item);
    const testBtn = findAll(card).find(n => n.tagName === 'BUTTON' && n.textContent === '실행 테스트');
    assert.ok(testBtn);

    // Unchanged ID-less chat succeeds
    await testBtn.listeners.get('click')[0]({ target: testBtn });
    assert.equal(item._regexLive.cbsOutput, 'CHAT_A_SECRET Alice');
    assert.equal(item._regexLive.cbsNotice, undefined);

    // Switched chat is blocked
    state.chars[0].chatPage = 1;
    await testBtn.listeners.get('click')[0]({ target: testBtn });
    assert.equal(item._regexLive.cbsOutput, undefined);
    assert.match(item._regexLive.cbsNotice, /생략했습니다/);
  }

  // 3. M-04 (Directive-only flags default to 'g', matching upstream scripts.ts)
  {
    const { api, titleDoc } = makeCharHost();
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor(titleDoc);

    const cbsOnly = (await executeReadTool(ad, {
      tool: 'test_regex_cbs',
      args: { text: 'Alice Alice', regex: { in: '{{char}}', out: 'X', flag: '<cbs>', ableFlag: true } },
    })).result;
    assert.equal(cbsOnly.regex.flags, 'g');
    assert.equal(cbsOnly.regex.matchCount, 2);
    assert.equal(cbsOnly.regex.after, 'X X');

    const req = await ad.captureActiveRequestBinding();
    const target = { targetKind: 'general', requestBinding: req };
    const noEndNlProp = { action: 'upsert_regex', scope: 'character', in: '{{img::portrait}}', out: '<span>X</span>', flag: '<no_end_nl>', ableFlag: true, type: 'editdisplay' };
    const pv = await ad.previewProposal(noEndNlProp, target, { requestBinding: req });
    assert.equal(pv.ok, true, pv.error);
    assert.equal(pv.regexPreview.flags, 'g');
    const applied = await ad.applyProposal(noEndNlProp, target, { requestBinding: req });
    assert.equal(applied.ok, true);
  }

  // 4. M-06 (CBS privacy edge cases: empty .cbs attachment, 흐름 false positive, multiline technical query)
  {
    const att = createTextAttachmentFromBytes({ name: 'logic.cbs', bytes: new TextEncoder().encode('{{#when::1}}ok{{/when}}') }).attachment;
    const snapshot = {
      target: { targetKind: 'chat_input' },
      chatContext: {
        charName: 'A',
        chatName: 'Chat 1',
        messageCount: 1,
        transcript: [{ role: 'char', text: 'private-history' }],
        variables: [{ name: 'hp', value: 'variable-secret' }],
      },
    };
    for (const [q, files, expectPrivate] of [
      ['', [att], false],
      ['첨부한 CBS 처리 흐름 설명해 줘', [att], false],
      ['RapidCBS 파싱 흐름 설명해 줘', [], false],
      ['이 코드 문법 설명해 줘\n{{#when::1}}ok{{/when}}', [], false],
      ['이 코드 문법 설명해 줘\n```cbs\n{{getvar::reply}}\n```', [], false],
      ['이 코드 문법 설명해 줘\n{{getvar::reply}}', [], false],
      ['이 코드 문법 설명해 줘\n{{#when::1}}대사{{/when}}', [], false],
      ['지금까지 대화 내용 정리해 줘', [], true],
      ['대화 흐름 이어 써 줘', [], true],
    ]) {
      const assembled = JSON.stringify(buildConversationMessages({
        snapshot,
        context: { targetKind: 'chat_input' },
        userInput: q,
        history: [],
        userAttachments: files,
      }));
      assert.equal(assembled.includes('private-history'), expectPrivate, `history leak mismatch for: ${q}`);
      assert.equal(assembled.includes('variable-secret'), expectPrivate, `variable leak mismatch for: ${q}`);
    }
  }
});

test('no-active-character (selectedCharID === -1): module regex inspect -> apply -> re-inspect works, mid-flight character open aborts, legacy binding fails closed', async () => {
  const FENCE = '```';
  const toolBlock = (calls) => `${FENCE}risuhelper-tool\n${JSON.stringify(calls)}\n${FENCE}`;
  const proposalBlock = (prop) => `${FENCE}risuhelper-proposal\n${JSON.stringify(prop)}\n${FENCE}`;

  const state = {
    ci: -1,
    ti: 0,
    chars: [
      {
        chaId: 'c-opened',
        type: 'character',
        name: 'OpenedChar',
        desc: 'secret char',
        firstMessage: 'hi',
        alternateGreetings: [],
        globalLore: [],
        customscript: [],
        triggerscript: [],
        chatPage: 0,
        chats: [{ id: 't-opened', name: 'Chat 1', note: '', scriptstate: {}, localLore: [], message: [{ role: 'char', data: 'Opened' }] }],
      },
    ],
    modules: [
      {
        id: 'mod-1',
        name: 'TestModule',
        description: '모듈 설명',
        regex: [{ comment: 'rx1', in: 'foo', out: 'bar', type: 'editdisplay', flag: 'g', ableFlag: true }],
        lorebook: [],
        trigger: [],
      },
    ],
    personas: [{ id: 'p-1', name: '기본 페르소나', personaPrompt: '유저', note: '', largePortrait: false }],
    selectedPersona: 0,
  };

  const titleDoc = {
    async querySelector(sel) {
      return sel === 'title' ? { async textContent() { return 'RisuAI'; } } : null;
    },
  };
  const api = {
    async getCurrentCharacterIndex() { return state.ci; },
    async getCurrentChatIndex() {
      if (state.ci < 0) throw new TypeError("Cannot read properties of undefined (reading 'chatPage')");
      return state.chars[state.ci].chatPage;
    },
    async getCharacter() { return state.ci >= 0 ? structuredClone(state.chars[state.ci]) : undefined; },
    async getCharacterFromIndex(i) { return state.chars[i] ? structuredClone(state.chars[i]) : null; },
    async setCharacter(c) { if (state.ci >= 0) state.chars[state.ci] = structuredClone(c); },
    async getDatabase(keys) {
      const full = { characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [], personas: structuredClone(state.personas), selectedPersona: state.selectedPersona };
      const out = {};
      for (const k of Array.isArray(keys) ? keys : Object.keys(full)) {
        if (Object.hasOwn(full, k)) out[k] = full[k];
      }
      return out;
    },
    async setDatabase(patch) {
      if (Array.isArray(patch?.modules)) state.modules = structuredClone(patch.modules);
    },
    async parseRisuChat(text) {
      if (state.ci < 0) throw new Error('No character selected');
      return String(text ?? '');
    },
    pluginStorage: {
      _m: new Map(),
      async getItem(k) { return this._m.get(k) ?? null; },
      async setItem(k, v) { this._m.set(k, v); },
      async removeItem(k) { this._m.delete(k); },
    },
  };

  const app = new RisuHelperApp(api, createMockDocument());
  app.adapter = new HostAdapter(api);
  await app.adapter.probeHostFlavor(titleDoc);

  try {
    // 1. Both module_regex and general targets with selectedCharID === -1 + default persona present
    for (const manualTarget of [
      { targetKind: 'module_regex', moduleIndex: 0, regexIndex: 0 },
      { targetKind: 'general', freeTalk: true },
    ]) {
      app.manualTarget = manualTarget;
      let calls = 0;
      api.runLLMModel = async () => {
        calls++;
        if (calls === 1) {
          return toolBlock([
            { tool: 'read_item', args: { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 } },
            { tool: 'test_regex_cbs', args: { regex: { in: 'foo', out: '{{char}}', flag: 'g', ableFlag: true }, text: 'foo' } },
            { tool: 'audit_workspace', args: { scope: 'all', moduleIndex: 0 } },
            { tool: 'search_workspace', args: { query: 'foo' } },
          ]);
        }
        return proposalBlock({
          action: 'upsert_regex',
          scope: 'module',
          moduleIndex: 0,
          regexIndex: 0,
          comment: 'rx1',
          in: 'foo',
          out: manualTarget.targetKind === 'module_regex' ? 'baz' : 'qux',
          type: 'editdisplay',
          flag: 'g',
          ableFlag: true,
        });
      };

      await app.sendMessage('모듈 정규식 점검하고 고쳐줘');
      const reply = app.messages.at(-1);
      assert.equal(reply.error || '', '', `${manualTarget.targetKind}: unexpected error ${reply.error}`);
      assert.equal(calls, 2, 'read tools must execute without TARGET_CHANGED abort');
      assert.equal(reply.proposals.length, 1);
      assert.equal(reply.proposals[0].preview.ok, true, reply.proposals[0].preview.error);

      const applied = await app.adapter.applyProposal(
        reply.proposals[0].proposal,
        reply.proposals[0].pinnedTarget,
        { hostBinding: reply.proposals[0].hostBinding }
      );
      assert.equal(applied.ok, true);
      assert.equal(state.modules[0].regex[0].out, manualTarget.targetKind === 'module_regex' ? 'baz' : 'qux');

      // Simulate clearing conversation and re-inspecting immediately with no character open
      app.messages = [];
      let reCalls = 0;
      api.runLLMModel = async () => {
        reCalls++;
        if (reCalls === 1) {
          return toolBlock([
            { tool: 'test_regex_cbs', args: { regex: { in: 'foo', out: '{{char}}', flag: 'g', ableFlag: true }, text: 'foo' } },
            { tool: 'audit_workspace', args: { scope: 'all', moduleIndex: 0 } },
          ]);
        }
        return '재점검 완료했습니다.';
      };
      await app.sendMessage('다시 점검해 줘');
      const reReply = app.messages.at(-1);
      assert.equal(reReply.error || '', '', `${manualTarget.targetKind} re-inspect: ${reReply.error}`);
      assert.equal(reCalls, 2);
      assert.match(reReply.content, /재점검 완료/);
    }

    // 2. Mid-flight TOCTOU: started with no character open, then character 0 opens -> must abort with TARGET_CHANGED
    const noCharBinding = await app.adapter.captureActiveRequestBinding();
    assert.equal(noCharBinding.noActiveCharacterAtRequest, true);
    assert.equal((await app.adapter.validateRequestBinding(noCharBinding, 'character', '조회')).ok, true);
    assert.equal((await app.adapter.validateRequestBinding(noCharBinding, 'chat', '조회')).ok, true);

    state.ci = 0;
    const charOpenedCheck = await app.adapter.validateRequestBinding(noCharBinding, 'character', '조회');
    assert.equal(charOpenedCheck.ok, false);
    assert.equal(charOpenedCheck.code, 'TARGET_CHANGED');
    const chatOpenedCheck = await app.adapter.validateRequestBinding(noCharBinding, 'chat', '조회');
    assert.equal(chatOpenedCheck.ok, false);
    assert.equal(chatOpenedCheck.code, 'TARGET_CHANGED');
    await assert.rejects(
      () => app.adapter._requireSameActiveCharacter(noCharBinding, '조회'),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    await assert.rejects(
      () => app.adapter._requireSameActiveChat(noCharBinding, '조회'),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    assert.equal(
      app.adapter.doesHostBindingMatch(noCharBinding, { charIndex: 0, charId: 'c-opened', charName: 'OpenedChar' }, 'character'),
      false
    );
    assert.equal(
      app.adapter.doesHostBindingMatch(noCharBinding, { moduleIndex: 0, moduleId: 'mod-1' }, 'character'),
      true
    );

    // 3. Legacy identity-less binding (without noActiveCharacterAtRequest) still fails closed
    const legacyCheck = await app.adapter.validateRequestBinding({ personaIndex: 0, personaId: 'P1' }, 'character', '검증');
    assert.equal(legacyCheck.ok, false);
    assert.equal(legacyCheck.code, 'TARGET_CHANGED');
  } finally {
    await app.destroy();
  }
});
