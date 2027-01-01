import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readModelResponse,
  parseAssistantReply,
  buildConversationMessages,
  buildAutoRepairFollowUpMessage,
  enforceRequestCharBudget,
} from '../src/llm.js';
import { runAgentLoop } from '../src/agent-loop.js';
import { HostAdapter } from '../src/host-adapter.js';
import { executeReadTool } from '../src/read-tools.js';
import { assembleRisuHelperMessages, newPresetState } from '../src/preset-engine.js';
import { bootBundle } from './helpers/boot-bundle.mjs';

const TICK = '```';
const TILDE = '~~~';

test('readToolsBlock includes explicit JSON array example and non-native code-block clarification', () => {
  const withTools = buildConversationMessages({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    snapshot: { target: { targetKind: 'general' }, content: '' },
    extraContext: {},
    history: [],
    userInput: '환경 확인해줘',
    capabilities: { risunestHostTools: true },
    enableTools: true,
    maxCalls: 6,
  });
  const sys = withTools[0].content;
  assert.match(sys, /네이티브 툴 호출 대신/);
  assert.match(sys, /\[\{"tool":"도구명","args":\{\}\}\]/);
  assert.match(sys, /```risuhelper-tool/);

  const withoutTools = buildConversationMessages({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    snapshot: { target: { targetKind: 'general' }, content: '' },
    extraContext: {},
    history: [],
    userInput: '안녕',
    enableTools: false,
  });
  assert.doesNotMatch(withoutTools[0].content, /risuhelper-tool/);
});

test('extractToolBlocks/parseToolCalls handle flexible fences, reasoning isolation, and unclosed fences', () => {
  const cases = [
    ['uppercase', `${TICK}RisuHelper-Tool\n[{"tool":"host_info","args":{}}]\n${TICK}`],
    ['space after backticks', `${TICK} risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`],
    ['tilde fence', `${TILDE}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TILDE}`],
    ['json info token', `${TICK}risuhelper-tool json\n[{"tool":"host_info","args":{}}]\n${TICK}`],
    ['json inline', `${TICK}risuhelper-tool json [{"tool":"host_info","args":{}}]${TICK}`],
    ['inline after </think>', `</think>${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`],
  ];
  for (const [label, raw] of cases) {
    const parsed = parseAssistantReply(raw);
    assert.equal(parsed.toolErrors.length, 0, `${label}: unexpected toolErrors ${JSON.stringify(parsed.toolErrors)}`);
    assert.deepEqual(parsed.toolCalls, [{ tool: 'host_info', args: {} }], `${label}: tool call mismatch`);
  }

  // Unclosed fence must report toolErrors (unclosed: true) rather than silently disappearing into prose
  const unclosed = parseAssistantReply(`확인해 볼게요.\n${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}`);
  assert.equal(unclosed.toolCalls.length, 0);
  assert.equal(unclosed.toolErrors.length, 1);
  assert.equal(unclosed.toolErrors[0].unclosed, true);
  assert.match(unclosed.toolErrors[0].error, /닫히지 않았습니다/);
  assert.doesNotMatch(unclosed.prose, /risuhelper-tool/);

  // Closed <Thoughts> / <think> / <thinking> blocks ignore fake fences inside reasoning,
  // while executing real fences emitted right after </Thoughts>
  for (const tag of ['Thoughts', 'think', 'thinking']) {
    const insideOnly = parseAssistantReply(`<${tag}>\n${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}\n</${tag}>\n설명입니다.`);
    assert.equal(insideOnly.toolCalls.length, 0, `<${tag}> internal fence must be ignored`);
    assert.equal(insideOnly.toolErrors.length, 0);

    const afterTag = parseAssistantReply(`<${tag}>\n${TICK}risuhelper-tool\n[{"tool":"read_vars","args":{}}]\n${TICK}\n</${tag}>\n${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`);
    assert.deepEqual(afterTag.toolCalls, [{ tool: 'host_info', args: {} }], `<${tag}> external fence must execute`);

    const propInside = parseAssistantReply(`<${tag}>\n${TICK}risuhelper-proposal\n{"action":"replace_text","content":"bad"}\n${TICK}\n</${tag}>\n설명`);
    assert.equal(propInside.proposals.length, 0, `<${tag}> internal proposal must be ignored`);
  }

  // Unclosed <Thoughts> must NOT swallow real tool call after it
  const unclosedTag = parseAssistantReply(`<Thoughts>생각 중\n${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`);
  assert.deepEqual(unclosedTag.toolCalls, [{ tool: 'host_info', args: {} }]);
});

test('normalizeToolCall handles arguments/params/parameters/input, stringified args, function wrappers, and dynamic unknown-tool errors', () => {
  const variants = [
    { name: 'list_items', arguments: { kind: 'chat' } },
    { tool_name: 'list_items', params: { kind: 'chat' } },
    { toolName: 'list_items', parameters: { kind: 'chat' } },
    { tool: 'list_items', input: { kind: 'chat' } },
    { tool: 'list_items', arguments: '{"kind":"chat"}' },
    { type: 'function', function: { name: 'list_items', arguments: '{"kind":"chat"}' } },
  ];
  for (const v of variants) {
    const parsed = parseAssistantReply(`${TICK}risuhelper-tool\n${JSON.stringify([v])}\n${TICK}`);
    assert.equal(parsed.toolErrors.length, 0, JSON.stringify(v));
    assert.deepEqual(parsed.toolCalls, [{ tool: 'list_items', args: { kind: 'chat' } }], JSON.stringify(v));
  }

  // Dynamic tool list in unknown tool error includes inspect_host_tools and read_dusk
  const unknown = parseAssistantReply(`${TICK}risuhelper-tool\n[{"tool":"nonexistent_tool","args":{}}]\n${TICK}`);
  assert.equal(unknown.toolCalls.length, 0);
  assert.equal(unknown.toolErrors.length, 1);
  assert.match(unknown.toolErrors[0].error, /inspect_host_tools/);
  assert.match(unknown.toolErrors[0].error, /read_dusk/);

  // BAD_KEYS rejection remains intact across function wrapper & stringified args
  const badKeys = parseAssistantReply(`${TICK}risuhelper-tool\n[{"type":"function","function":{"name":"read_item","arguments":"{\\"__proto__\\":{}}"}}]\n${TICK}`);
  assert.equal(badKeys.toolCalls.length, 0);
  assert.equal(badKeys.toolErrors.length, 1);
  assert.match(badKeys.toolErrors[0].error, /허용되지 않는 도구 인자 키/);
});

test('readModelResponse supports RisuAI/RisuNest multiline GPT response shape', async () => {
  assert.equal(await readModelResponse({ type: 'multiline', result: [['char', '첫 응답'], ['char', '둘째']] }), '첫 응답');
  assert.equal(await readModelResponse({ type: 'multiline', result: ['직접 문자열'] }), '직접 문자열');
  assert.equal(await readModelResponse({ type: 'multiline', result: [] }), '');
});

test('prose or <Thoughts> + malformed tool call triggers tool-specific auto-repair and recovers', async () => {
  const api = {
    getRuntimeInfo: () => ({ app: { id: 'risunest' } }),
    getCharacter: () => null,
    getCurrentCharacterIndex: () => -1,
    getCurrentChatIndex: () => null,
  };
  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor();
  const seen = [];
  const res = await runAgentLoop({
    api,
    adapter,
    initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '호스트 확인' }],
    pinnedCtx: { targetKind: 'general' },
    maxCalls: 4,
    callModel: async (_api, msgs) => {
      seen.push(msgs.map(m => m.content));
      if (seen.length === 1) {
        return `<Thoughts>\n확인해보자\n</Thoughts>\n확인해 볼게요.\n${TICK}risuhelper-tool\n[{"tool":"host_info",oops}]\n${TICK}`;
      }
      if (seen.length === 2) {
        return `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`;
      }
      return '호스트는 RisuNest입니다.';
    },
  });

  assert.equal(seen.length, 3);
  assert.equal(res.repairedCount, 1);
  assert.equal(res.toolRuns.length, 1);
  assert.equal(res.toolRuns[0].ok, true);
  assert.equal(res.parsed.prose, '호스트는 RisuNest입니다.');
  // Tool-only auto-repair prompt asks for risuhelper-tool, NOT risuhelper-proposal
  const repairPrompt = seen[1].at(-1);
  assert.match(repairPrompt, /`risuhelper-tool` 읽기 도구 블록/);
  assert.match(repairPrompt, /\[\{"tool":"도구명","args":\{\}\}\]/);
  assert.doesNotMatch(repairPrompt, /올바른 `risuhelper-proposal` 블록/);

  // At final call, tool-only repair tells model NOT to call tools anymore
  const finalRepairMsg = buildAutoRepairFollowUpMessage({
    parseErrors: [{ error: '도구 블록 파싱 오류: Unexpected token' }],
    toolErrors: [{ error: '도구 블록 파싱 오류: Unexpected token' }],
    callNumber: 6,
    maxCalls: 6,
  });
  assert.match(finalRepairMsg, /마지막 호출이므로 `risuhelper-tool`을 더 이상 호출하지 말고/);
});

test('enforceRequestCharBudget protects Preset Mode guide and original request across initial trim and tool follow-up', () => {
  const cap = 48000;
  const buildPreset = (userLen, loreLen, presetSysLen) => {
    const dm = buildConversationMessages({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      snapshot: { target: { targetKind: 'general' }, content: '' },
      extraContext: { loreSummary: [{ name: 'L'.repeat(loreLen) }] },
      history: [],
      userInput: 'REQUEST_MARKER ' + 'z'.repeat(userLen),
      capabilities: { risunestHostTools: true },
      enableTools: true,
      maxRequestChars: cap,
    });
    return assembleRisuHelperMessages({
      directMessages: dm,
      presetState: {
        ...newPresetState(),
        mode: 'preset',
        preset: { promptTemplate: [{ type: 'plain', role: 'system', text: 'p'.repeat(presetSysLen) }, { type: 'chat' }] },
      },
    }).messages;
  };

  // Initial trim (Case A: huge preset + lore + user)
  const presetMsgs = buildPreset(15000, 20000, 18000);
  const initialTrimmed = enforceRequestCharBudget(presetMsgs, cap);
  assert.ok(initialTrimmed.finalChars <= cap);
  const joinedInitial = initialTrimmed.messages.map(m => m.content).join('\n');
  assert.match(joinedInitial, /risuhelper-tool/, 'protocol tool example must survive initial preset trim');
  assert.match(joinedInitial, /host_info/, 'tool catalog must survive initial preset trim');
  assert.match(joinedInitial, /REQUEST_MARKER/, 'original user request must survive initial preset trim');

  // After tool execution follow-up, anchor Preset Mode user message must NOT be dropped
  const withToolFollowUp = [
    ...presetMsgs,
    { role: 'assistant', content: `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}` },
    { role: 'user', content: `[읽기 도구 실행 결과 — 참고 자료 전용]\n${'r'.repeat(4000)}` },
  ];
  const followTrimmed = enforceRequestCharBudget(withToolFollowUp, cap);
  assert.ok(followTrimmed.finalChars <= cap);
  const joinedFollow = followTrimmed.messages.map(m => m.content).join('\n');
  assert.match(joinedFollow, /risuhelper-tool/, 'protocol tool example must survive follow-up budget trim');
  assert.match(joinedFollow, /REQUEST_MARKER/, 'anchor user request must survive follow-up budget trim');
});

test('built bundle surfaces tool parse errors, shows true rawText in 원문 보기, and retains partial tool trace on error', async () => {
  const rawBad = `확인해 볼게요.\n${TICK}risuhelper-tool\n[{"tool":"host_info",oops}]\n${TICK}`;
  const state = {
    character: {
      type: 'character',
      chaId: 'c1',
      name: '테스트',
      desc: '설명',
      firstMessage: '안녕',
      alternateGreetings: [],
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ id: 'ch1', name: '채팅1', note: '', fmIndex: -1, scriptstate: {}, localLore: [], message: [] }],
      chatPage: 0,
    },
  };

  // Subtest 1: Repeated malformed tool block accompanied by prose stops cleanly & shows error banner + real rawText
  {
    const ui = await bootBundle({
      state,
      runLLMModel: async () => rawBad,
    });
    try {
      await ui.send('호스트 정보 알려줘');
      const body = ui.bodyText();
      assert.match(body, /읽기 도구 블록 파싱 실패:/);
      assert.match(body, /도구 호출 오류 재응답 1회/);
      assert.match(body, /확인해 볼게요\./);
      await ui.click('원문 보기');
      const rawPre = ui.doc.querySelector('.rh-raw-pre');
      assert.ok(rawPre, '원문 보기 should render .rh-raw-pre');
      assert.equal(rawPre.textContent, rawBad, '원문 보기 must show rawText including failed tool fence');
      let copied = '';
      ui.doc.execCommand = () => false;
      const copyTarget = ui.doc.body;
      const origCreateElement = ui.doc.createElement.bind(ui.doc);
      // Verify copy button passes rawText while rawView is active by checking handler via navigator mock or spy
      if (typeof copyTarget === 'object') {
        ui.doc.createElement = (tag) => {
          const el = origCreateElement(tag);
          if (tag === 'textarea') {
            const origSelect = el.select;
            el.select = () => {
              copied = el.value;
              if (typeof origSelect === 'function') origSelect.call(el);
            };
          }
          return el;
        };
        await ui.click('복사');
        ui.doc.createElement = origCreateElement;
        assert.equal(copied, rawBad, '복사 while rawView is active must copy rawText');
      }
    } finally {
      await ui.unload();
    }
  }

  // Subtest 2: Call 1 runs host_info successfully, Call 2 throws -> UI displays error AND keeps tool trace
  {
    let n = 0;
    const ui = await bootBundle({
      state,
      runLLMModel: async () => {
        if (++n === 1) return `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`;
        throw new Error('503 Service Unavailable');
      },
    });
    try {
      await ui.send('환경 점검해 줘');
      const body = ui.bodyText();
      assert.match(body, /503 Service Unavailable/);
      assert.match(body, /읽기 도구 1건 조회/);
      assert.match(body, /호스트 환경 확인/);
    } finally {
      await ui.unload();
    }
  }
});

test('RisuNest archived + trashed character index mapping resolves active character without false TARGET_CHANGED abort', async () => {
  const archivedA = { id: 'arch-a', name: 'Archived A', configuredIndex: 0, trashed: false, archived: { summary: true } };
  const trashedT = { id: 'trash-t', name: 'Trashed T', configuredIndex: 1, trashed: true, trashTime: 12345 };
  const activeB = { id: 'act-b', chaId: 'act-b', name: 'Active B', configuredIndex: 2, desc: '본문 B', chatPage: 0, chats: [{ id: 'cb0', name: '채팅B', message: [] }] };
  const activeC = { id: 'act-c', chaId: 'act-c', name: 'Active C', configuredIndex: 3, desc: '본문 C', chatPage: 0, chats: [{ id: 'cc0', name: '채팅C', message: [] }] };

  // RisuNest unarchived pinned sequence: [trashedT (idx 0), activeB (idx 1), activeC (idx 2)]
  const indexedSeq = [trashedT, activeB, activeC];
  let dbCharReads = 0;

  const api = {
    getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
    getCurrentCharacterIndex: () => 1,
    getCurrentChatIndex: () => 0,
    getCharacter: () => structuredClone(activeB),
    getCharacterFromIndex: (idx) => (indexedSeq[idx] ? structuredClone(indexedSeq[idx]) : null),
    getDatabase: (keys) => {
      if (!keys || keys.includes('characters')) dbCharReads++;
      return { characters: [], modules: [] };
    },
    queryCharacters: ({ trash = false } = {}) => ({
      items: trash
        ? [trashedT]
        : [
            { id: archivedA.id, name: archivedA.name, configuredIndex: 0, trashed: false, archived: archivedA.archived },
            { id: activeB.id, name: activeB.name, configuredIndex: 2, trashed: false },
            { id: activeC.id, name: activeC.name, configuredIndex: 3, trashed: false },
          ],
    }),
  };

  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor();
  const binding = await adapter.captureActiveRequestBinding({ includePersona: false });
  assert.equal(binding.charId, 'act-b');

  // Verify read_item on active character succeeds with zero false TARGET_CHANGED abort
  const readRes = await executeReadTool(adapter, { tool: 'read_item', args: { kind: 'char_field', field: 'desc' } }, { requestBinding: binding });
  assert.equal(readRes.ok, true, `read_item failed: ${readRes.result?.error}`);
  assert.equal(readRes.result.content, '본문 B');
  assert.equal(dbCharReads, 0, 'must resolve via RisuNest queryCharacters without reading db.characters');

  // Verify readCharacterCatalog maps exact getCharacterFromIndex indices (activeB -> 1, activeC -> 2)
  const cat = await adapter.readCharacterCatalog({ maxItems: 60 });
  assert.equal(cat.usedQueryCharacters, true);
  assert.deepEqual(cat.catalog.map(c => ({ name: c.name, charIndex: c.charIndex })), [
    { name: 'Active B', charIndex: 1 },
    { name: 'Active C', charIndex: 2 },
  ]);
});

test('RisuNest cursor pagination works for characters (115), chats (43), and _resolvePinnedCharacterById (150)', async () => {
  const chars = Array.from({ length: 115 }, (_, i) => ({
    chaId: `c${i}`,
    id: `c${i}`,
    name: `char${i}`,
    configuredIndex: i,
    desc: `desc${i}`,
    chatPage: 0,
    chats: i === 0
      ? Array.from({ length: 43 }, (_, j) => ({
          id: `t${j}`,
          name: `chat${j}`,
          message: Array.from({ length: 36 }, (_, k) => ({ role: 'char', data: `data${k}` })),
        }))
      : [],
  }));

  const makeCursorPage = (items, { cursor, limit = 50 }) => {
    const start = Number(cursor) || 0;
    const size = Math.min(100, Math.max(1, limit));
    const end = start + size;
    return {
      items: items.slice(start, end),
      ...(end < items.length ? { nextCursor: String(end) } : {}),
    };
  };

  let dbCharReads = 0;
  let getByIndexCalls = 0;
  const api = {
    getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
    getCurrentCharacterIndex: () => 0,
    getCurrentChatIndex: () => 0,
    getCharacter: () => structuredClone(chars[0]),
    getCharacterFromIndex: (idx) => {
      getByIndexCalls++;
      return chars[idx] ? structuredClone(chars[idx]) : null;
    },
    getChatFromIndex: (ci, ti) => structuredClone(chars[ci].chats[ti]),
    getDatabase: (keys) => {
      if (!keys || keys.includes('characters')) dbCharReads++;
      return { characters: [], modules: [] };
    },
    queryCharacters: (q = {}) => {
      if (q.trash) return { items: [] };
      const summaries = chars.map(c => ({ id: c.id, name: c.name, configuredIndex: c.configuredIndex, trashed: false }));
      return makeCursorPage(summaries, q);
    },
    queryConversations: (q = {}) => {
      const ch = chars.find(c => c.id === q.characterId);
      const rows = (ch?.chats || []).map((t, i) => ({ id: t.id, configuredIndex: i, name: t.name, messageCount: t.message.length }));
      return makeCursorPage(rows, q);
    },
  };

  const adapter = new HostAdapter(api);
  await adapter.probeHostFlavor();
  const binding = await adapter.captureActiveRequestBinding({ includePersona: false });

  // 43 chats: offset 40 returns chats 40..42
  const chatPage = await executeReadTool(adapter, { tool: 'list_items', args: { kind: 'chat', offset: 40, limit: 40 } }, { requestBinding: binding });
  assert.equal(chatPage.ok, true);
  assert.equal(chatPage.result.items.length, 3);
  assert.deepEqual(chatPage.result.items.map(x => x.name), ['chat40', 'chat41', 'chat42']);

  // 43 chats: query chat42 finds it across cursor page boundary
  const chatSearch = await executeReadTool(adapter, { tool: 'list_items', args: { kind: 'chat', query: 'chat42' } }, { requestBinding: binding });
  assert.equal(chatSearch.ok, true);
  assert.equal(chatSearch.result.items.length, 1);
  assert.equal(chatSearch.result.items[0].name, 'chat42');

  // 115 characters: query char113 finds it via nextCursor AND avoids loading full objects past 60
  getByIndexCalls = 0;
  const charSearch = await executeReadTool(adapter, { tool: 'list_items', args: { kind: 'character', query: 'char113' } }, { requestBinding: binding });
  assert.equal(charSearch.ok, true);
  assert.equal(charSearch.result.items.length, 1);
  assert.equal(charSearch.result.items[0].name, 'char113');
  assert.equal(charSearch.result.items[0].charIndex, 113);
  assert.ok(getByIndexCalls <= 60, `expected <=60 getCharacterFromIndex enrich calls, got ${getByIndexCalls}`);
  assert.equal(dbCharReads, 0);

  // _resolvePinnedCharacterById resolves character #114 across cursor pages with zero db.characters read
  const resolved = await adapter._resolvePinnedCharacterById('c114', '조회', { knownIndex: 114 });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.charIndex, 114);
  assert.equal(dbCharReads, 0);
});

test('RisuNest read_chat windowed messages, numeric string args, and search_workspace permission denial feedback', async () => {
  const char = {
    chaId: 'char0',
    id: 'char0',
    name: '캐릭터0',
    globalLore: [{ comment: '로어0', key: 'k0', content: '본문0' }],
    customscript: [],
    triggerscript: [],
    chatPage: 0,
    chats: [{ id: 'conv0', name: '채팅0', note: '', message: [] }],
  };
  const modules = [
    { id: 'mod0', name: '모듈0', lorebook: [], regex: [], trigger: [] },
  ];

  // Subtest 1: Windowed queryConversationMessages (startIndex: 30, totalMessages: 36, 5 messages)
  {
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(char),
      getCharacterFromIndex: (i) => (i === 0 ? structuredClone(char) : null),
      getChatFromIndex: () => structuredClone(char.chats[0]),
      getDatabase: (keys) => {
        if (keys?.includes('modules')) return { modules: structuredClone(modules), enabledModules: [] };
        return null; // DB denied for characters/other keys
      },
      queryCharacters: ({ trash = false } = {}) => ({ items: trash ? [] : [{ id: 'char0', name: '캐릭터0', configuredIndex: 0, trashed: false }] }),
      queryConversationMessages: (q) => {
        const start = q.startIndex ?? 31;
        const limit = Math.min(q.limit ?? 5, 36 - start);
        return {
          startIndex: start,
          totalMessages: 36,
          messages: Array.from({ length: limit }, (_, idx) => ({ role: 'char', data: `msg-${start + idx}` })),
        };
      },
    };

    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor();
    const binding = await adapter.captureActiveRequestBinding({ includePersona: false });

    const r = await executeReadTool(adapter, { tool: 'read_chat', args: { from: '30', to: '35' } }, { requestBinding: binding });
    assert.equal(r.ok, true);
    assert.equal(r.result.usedQueryMessages, true);
    assert.equal(r.result.totalMessages, 36);
    assert.equal(r.result.messages.length, 5);
    assert.equal(r.result.messages[0].messageIndex, 30);
    assert.equal(r.result.messages[0].text, 'msg-30');
    assert.equal(r.result.messages[4].messageIndex, 34);
    assert.equal(r.result.messages[4].text, 'msg-34');

    // Numeric string args ("0") succeed for loreIndex and moduleIndex, while invalid strings fail closed
    const loreOk = await executeReadTool(adapter, { tool: 'read_item', args: { kind: 'lorebook', loreIndex: '0' } }, { requestBinding: binding });
    assert.equal(loreOk.ok, true);
    assert.equal(loreOk.result.content, '본문0');

    const modOk = await executeReadTool(adapter, { tool: 'read_item', args: { kind: 'module', moduleIndex: '0' } }, { requestBinding: binding });
    assert.equal(modOk.ok, true);
    assert.equal(modOk.result.name, '모듈0');

    for (const badIdx of [null, 'bad', '-1']) {
      await assert.rejects(
        () => executeReadTool(adapter, { tool: 'read_item', args: { kind: 'module', moduleIndex: badIdx } }, { requestBinding: binding }),
        /유효하지 않은 모듈 인덱스/,
        `moduleIndex=${String(badIdx)} must fail closed`
      );
    }
  }

  // Subtest 2: search_workspace reports DB permission denial explicitly
  {
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(char),
      getDatabase: () => null, // db permission denied
      queryCharacters: () => null,
    };
    const adapter = new HostAdapter(api);
    await adapter.probeHostFlavor();
    const binding = await adapter.captureActiveRequestBinding({ includePersona: false });

    const modSearch = await executeReadTool(adapter, { tool: 'search_workspace', args: { scope: 'module', query: 'abc' } }, { requestBinding: binding });
    assert.equal(modSearch.ok, false);
    assert.equal(modSearch.result.permissionDenied, true);
    assert.match(modSearch.result.error, /DB 읽기 권한/);

    const allSearch = await executeReadTool(adapter, { tool: 'search_workspace', args: { scope: 'all', query: 'abc' } }, { requestBinding: binding });
    assert.equal(allSearch.ok, true);
    assert.ok(allSearch.result.permissionDeniedSources.includes('module'));
    assert.ok(allSearch.result.permissionDeniedSources.includes('persona'));
    assert.ok(allSearch.result.permissionDeniedSources.includes('characters'));
    assert.match(allSearch.result.warning, /DB 읽기 권한 거부/);
  }
});

test('Astra review remediation: B1 uniqueness, M1-M6, N1-N7, S1 regression coverage', async () => {
  // B1: clamped 50-of-65 configuredIndex summaries (with total:65 and without total) + incomplete cursor-with-total reject duplicate B
  {
    const makeChar = (chaId, i) => ({
      chaId,
      id: chaId,
      name: chaId,
      configuredIndex: i,
      desc: `${chaId}-desc`,
      chatPage: 0,
      chats: [{ id: `${chaId}-chat`, name: '채팅', message: [] }],
      alternateGreetings: ['hello'],
    });
    for (const variant of ['summary-with-total', 'summary-no-total', 'cursor-with-total']) {
      const chars = Array.from({ length: 65 }, (_, i) => makeChar(i === 1 || i === 60 ? 'B' : `c${i}`, i));
      const api = {
        getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
        getCurrentCharacterIndex: () => 0,
        getCurrentChatIndex: () => 0,
        getCharacter: () => structuredClone(chars[0]),
        getCharacterFromIndex: (idx) => (chars[idx] ? structuredClone(chars[idx]) : null),
        getDatabase: () => null,
        queryCharacters: ({ offset = 0, limit = 50, cursor, trash = false } = {}) => {
          if (trash) return { items: [], revision: 1 };
          if (variant === 'summary-with-total') {
            return {
              items: chars.slice(offset, offset + Math.min(limit, 50)).map(c => ({ id: c.id, name: c.name, configuredIndex: c.configuredIndex, trashed: false })),
              total: chars.length,
            };
          }
          if (variant === 'summary-no-total') {
            return {
              items: chars.slice(0, Math.min(limit, 50)).map(c => ({ id: c.id, name: c.name, configuredIndex: c.configuredIndex, trashed: false })),
            };
          }
          return {
            items: chars.slice(...(cursor ? [25, 50] : [0, 25])).map((c, i) => ({ index: i + (cursor ? 25 : 0), chaId: c.chaId })),
            total: chars.length,
            ...(cursor ? {} : { nextCursor: 'second' }),
          };
        },
      };
      const ad = new HostAdapter(api);
      await ad.probeHostFlavor();
      const res = await ad._resolvePinnedCharacterById('B', '적용', { knownIndex: 1 });
      assert.equal(res.ok, false, `B1 variant=${variant} must reject duplicate/incomplete catalog`);
    }
  }

  // M1 + S1: 135 conversations with deleted configuredIndex gap -> cursor actually requested & chatIndex is ordinal 0,1,2...;
  //          empty end-of-conversation window reports totalMessages: 36
  {
    const convs = Array.from({ length: 135 }, (_, i) => ({
      id: `conv-${i}`,
      name: `대화${i}`,
      configuredIndex: i === 0 ? 0 : i + 1, // gap at 1 after deletion
      messageCount: 36,
    }));
    const cursorSeen = [];
    const char = {
      chaId: 'c0',
      id: 'c0',
      name: 'C0',
      chatPage: 1,
      chats: [{ id: 'conv-0', name: '대화0', message: [] }, { id: 'conv-1', name: '대화1', message: [] }],
    };
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 1,
      getCharacter: () => structuredClone(char),
      getCharacterFromIndex: (i) => (i === 0 ? structuredClone(char) : null),
      getChatFromIndex: (_ci, ti) => structuredClone(char.chats[ti] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ items: trash ? [] : [{ id: 'c0', name: 'C0', configuredIndex: 0, trashed: false }] }),
      queryConversations: ({ cursor, limit = 50 }) => {
        if (cursor) cursorSeen.push(cursor);
        const start = Number(cursor) || 0;
        const size = Math.min(100, limit);
        const end = start + size;
        return {
          items: convs.slice(start, end),
          ...(end < convs.length ? { nextCursor: String(end) } : {}),
        };
      },
      queryConversationMessages: ({ conversationId, startIndex = 0 }) => ({
        conversationId,
        startIndex,
        totalMessages: 36,
        messages: [],
      }),
    };
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor();
    const binding = await ad.captureActiveRequestBinding({ includePersona: false });
    const listRes = await executeReadTool(ad, { tool: 'list_items', args: { kind: 'chat', offset: 120, limit: 20 } }, { requestBinding: binding });
    assert.equal(listRes.ok, true);
    assert.ok(cursorSeen.includes('100'), `expected cursor "100" request, got ${JSON.stringify(cursorSeen)}`);
    assert.equal(listRes.result.items[0].chatIndex, 120, 'chatIndex must use sequential ordinal, not configuredIndex gap');
    assert.equal(listRes.result.items[0].name, '대화120');

    const emptyWin = await executeReadTool(ad, { tool: 'read_chat', args: { from: 36, to: 40 } }, { requestBinding: binding });
    assert.equal(emptyWin.ok, true);
    assert.equal(emptyWin.result.usedQueryMessages, true);
    assert.equal(emptyWin.result.totalMessages, 36);
    assert.equal(emptyWin.result.messages.length, 0);

    // M3: conflicting args.conversationId must be rejected instead of reading another conversation
    const conflict = await executeReadTool(ad, { tool: 'read_chat', args: { conversationId: 'conv-other', from: 0, to: 5 } }, { requestBinding: binding });
    assert.equal(conflict.ok, false);
    assert.match(conflict.result.error, /conversationId가 조회 대상 채팅 ID와 일치하지 않습니다/);
  }

  // M2: readCharacterCatalog handles trash permission denial, revision mismatch, and live ID mismatch without publishing stale indices
  {
    const mk = (chaId, i) => ({ chaId, id: chaId, name: chaId, configuredIndex: i, desc: `${chaId}-desc`, chats: [], globalLore: [{ comment: 'L', content: 'x' }] });
    const sum = (c, i) => ({ id: c.id, name: c.name, configuredIndex: i, trashed: Boolean(c.trashTime), ...(c.trashTime ? { trashTime: c.trashTime } : {}) });
    const baseChars = ['A', 'B', 'C', 'D'].map(mk);
    baseChars[1].trashTime = 999;

    // Trash denied -> permissionDenied: true (never silent empty trash!)
    const deniedAd = new HostAdapter({
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(baseChars[0]),
      getCharacterFromIndex: (i) => structuredClone(baseChars[i] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => trash ? null : { revision: 1, items: baseChars.map(sum).filter(x => !x.trashed) },
    });
    await deniedAd.probeHostFlavor();
    const deniedCat = await deniedAd.readCharacterCatalog();
    assert.equal(deniedCat.permissionDenied, true);
    assert.equal(deniedCat.catalog.length, 0);

    // Persistent revision mismatch -> fails closed instead of publishing stale indices
    const revAd = new HostAdapter({
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(baseChars[0]),
      getCharacterFromIndex: (i) => structuredClone(baseChars[i] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ revision: trash ? 2 : 1, items: baseChars.map(sum).filter(x => Boolean(x.trashed) === trash) }),
    });
    await revAd.probeHostFlavor();
    const revCat = await revAd.readCharacterCatalog();
    assert.equal(revCat.permissionDenied, true);
    assert.equal(revCat.catalog.length, 0);

    // Persistent getCharacterFromIndex ID mismatch -> fails closed instead of publishing wrong index
    const swapped = [baseChars[0], baseChars[1], baseChars[3], baseChars[2]];
    const idAd = new HostAdapter({
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(baseChars[0]),
      getCharacterFromIndex: (i) => structuredClone(swapped[i] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ revision: 1, items: baseChars.map(sum).filter(x => Boolean(x.trashed) === trash) }),
    });
    await idAd.probeHostFlavor();
    const idCat = await idAd.readCharacterCatalog();
    assert.equal(idCat.permissionDenied, true);
    assert.equal(idCat.catalog.length, 0);
  }

  // N3 + N4: legacy limit-only queryCharacters returns 115 chars; 61st RisuNest summary item marks summaryOnly: true without false loreCount/hasLua
  {
    const cs = Array.from({ length: 115 }, (_, i) => ({
      chaId: `char${i}`,
      id: `char${i}`,
      name: `char${i}`,
      globalLore: [{ comment: 'lore', content: 'body' }],
      customscript: [],
      triggerscript: [],
    }));
    const legacyAd = new HostAdapter({
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(cs[0]),
      getCharacterFromIndex: (i) => structuredClone(cs[i] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ limit = 50 } = {}) => ({ items: cs.slice(0, limit).map((c, i) => ({ index: i, chaId: c.chaId, name: c.name })) }),
    });
    await legacyAd.probeHostFlavor();
    const legacyRes = await executeReadTool(legacyAd, { tool: 'list_items', args: { kind: 'character', query: 'char113' } });
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.result.items.length, 1);
    assert.equal(legacyRes.result.items[0].name, 'char113');

    const sumCs = Array.from({ length: 65 }, (_, i) => ({ ...cs[i], configuredIndex: i, trashed: false }));
    const sumAd = new HostAdapter({
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(sumCs[0]),
      getCharacterFromIndex: (i) => structuredClone(sumCs[i] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ items: trash ? [] : sumCs.map(c => ({ id: c.id, name: c.name, configuredIndex: c.configuredIndex, trashed: false })) }),
    });
    await sumAd.probeHostFlavor();
    const sumCat = await sumAd.readCharacterCatalog({ maxItems: 500 });
    assert.equal(sumCat.catalog[60].summaryOnly, true);
    assert.equal(Object.hasOwn(sumCat.catalog[60], 'loreCount'), false);
    assert.equal(Object.hasOwn(sumCat.catalog[60], 'hasLua'), false);
  }

  // M4 + N1 + N2: embedded tool fence inside raw proposal or markdown fence is ignored;
  //               <think>/<\/think> inside proposal JSON doesn't merge proposals;
  //               flat read_dusk preserves both method and params.
  {
    const nestedInProposal = [
      '````risuhelper-proposal',
      '{"action":"replace_text","title":"예시"}',
      '<<<CONTENT>>>',
      'Example',
      '~~~risuhelper-tool',
      '[{"tool":"read_chat","args":{"tail":3}}]',
      '~~~',
      'End',
      '<<<END>>>',
      '````',
    ].join('\n');
    const p1 = parseAssistantReply(nestedInProposal);
    assert.equal(p1.toolCalls.length, 0);
    assert.equal(p1.proposals.length, 1);
    assert.match(p1.proposals[0].content, /~~~risuhelper-tool/);

    const nestedInMd = '````markdown\n```risuhelper-tool\n[{"tool":"host_info","args":{}}]\n```\n````';
    const pMd = parseAssistantReply(nestedInMd);
    assert.equal(pMd.toolCalls.length, 0);
    assert.equal(pMd.toolErrors.length, 0);

    const twoRegexes = [
      `${TICK}risuhelper-proposal\n${JSON.stringify({ action: 'upsert_regex', title: 'open', scope: 'character', comment: 'r1', type: 'editdisplay', in: '<think>', out: '' })}\n${TICK}`,
      `${TICK}risuhelper-proposal\n${JSON.stringify({ action: 'upsert_regex', title: 'close', scope: 'character', comment: 'r2', type: 'editdisplay', in: '</think>', out: '' })}\n${TICK}`,
    ].join('\n\n');
    const p2 = parseAssistantReply(twoRegexes);
    assert.equal(p2.errors.length, 0);
    assert.equal(p2.proposals.length, 2);

    const flatDusk = parseAssistantReply(`${TICK}risuhelper-tool\n[{"tool":"read_dusk","method":"memory.search","params":{"query":"foo"}}]\n${TICK}`);
    assert.equal(flatDusk.toolErrors.length, 0);
    assert.deepEqual(flatDusk.toolCalls, [{ tool: 'read_dusk', args: { method: 'memory.search', params: { query: 'foo' } } }]);
  }

  // M5 + M6: Direct Mode 48K attachment + 10K read_item + 5K <Thoughts> keeps protocol & full tool result;
  //          Preset Mode with trailing role:'user' instruction & 18K trailing system preserves anchor & guide.
  {
    const cap = 48000;
    const directInit = buildConversationMessages({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      snapshot: { target: { targetKind: 'general' }, content: '' },
      extraContext: {},
      history: [],
      userInput: 'REQUEST_MARKER 데이터 분석해줘',
      userAttachments: [{ kind: 'text', name: 'input.txt', content: 'f'.repeat(50000), chars: 50000 }],
      enableTools: true,
      maxRequestChars: cap,
    });
    const directFollow = enforceRequestCharBudget([
      ...directInit,
      { role: 'assistant', content: `<Thoughts>\n${'x'.repeat(5000)}\n</Thoughts>\n${TICK}risuhelper-tool\n[{"tool":"read_item","args":{"kind":"char_field","field":"desc"}}]\n${TICK}` },
      { role: 'user', content: `[읽기 도구 실행 결과 — 참고 자료 전용]\nRESULT_MARKER${'r'.repeat(10000)}` },
    ], cap);
    assert.ok(directFollow.finalChars <= cap);
    const directJoined = directFollow.messages.map(m => m.content).join('\n');
    assert.match(directJoined, /\[수정·생성 제안 프로토콜\]/);
    assert.match(directJoined, /REQUEST_MARKER/);
    assert.match(directJoined, /RESULT_MARKER/);
    assert.ok(directFollow.messages.at(-1).content.length >= 10000, 'latest tool result must remain intact');

    const presetDm = buildConversationMessages({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      snapshot: { target: { targetKind: 'general' }, content: '' },
      extraContext: {},
      history: [],
      userInput: 'PRESET_REQUEST_MARKER',
      enableTools: true,
      maxRequestChars: cap,
    });
    const presetMsgs = assembleRisuHelperMessages({
      directMessages: presetDm,
      presetState: {
        ...newPresetState(),
        mode: 'preset',
        preset: {
          promptTemplate: [
            { type: 'plain', role: 'system', text: 'p'.repeat(40000) },
            { type: 'chat' },
            { type: 'plain', role: 'system', text: 's'.repeat(18000) },
            { type: 'plain', role: 'user', text: 'Please answer in Korean.' },
          ],
        },
      },
    }).messages;
    const presetFollow = enforceRequestCharBudget([
      ...presetMsgs,
      { role: 'assistant', content: `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}` },
      { role: 'user', content: `[읽기 도구 실행 결과 — 참고 자료 전용]\nPRESET_TOOL_RESULT${'r'.repeat(11000)}` },
    ], cap);
    assert.ok(presetFollow.finalChars <= cap);
    const presetJoined = presetFollow.messages.map(m => m.content).join('\n');
    assert.match(presetJoined, /PRESET_REQUEST_MARKER/, 'preset anchor request must survive trailing user/system blocks');
    assert.match(presetJoined, /\[수정·생성 제안 프로토콜\]/, 'preset protocol guide must survive');
    assert.match(presetJoined, /PRESET_TOOL_RESULT/, 'latest tool result must survive');
  }

  // N5 + N6 + N7: audit_workspace string moduleIndex "0", invalid personaIndex -1 / greetingIndex -2,
  //               search_workspace config/settings DB denial
  {
    const char = {
      chaId: 'c0',
      name: 'C0',
      firstMessage: 'hi',
      alternateGreetings: ['alt0'],
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chatPage: 0,
      chats: [{ id: 'ch0', name: '채팅0', message: [] }],
    };
    const mods = [{ id: 'm0', name: 'M0', lorebook: [], regex: [{ comment: 'bad', in: '(', out: '', flag: 'g' }], trigger: [] }];
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(char),
      getDatabase: (keys) => {
        if (keys?.includes('modules')) return { modules: structuredClone(mods), enabledModules: [] };
        if (keys?.includes('personas')) return { personas: [{ id: 'p0', name: 'P0', personaPrompt: 'me' }], selectedPersona: 0 };
        return null;
      },
      queryCharacters: () => null,
    };
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor();
    const binding = await ad.captureActiveRequestBinding({ includePersona: false });

    const auditStr = await executeReadTool(ad, { tool: 'audit_workspace', args: { scope: 'all', moduleIndex: '0' } }, { requestBinding: binding });
    assert.equal(auditStr.ok, true);
    assert.equal(auditStr.result.healthy, false, 'N5: moduleIndex "0" must audit module regex in scope="all"');

    const badPersona = await executeReadTool(ad, { tool: 'read_item', args: { kind: 'persona', personaIndex: -1 } }, { requestBinding: binding });
    assert.equal(badPersona.ok, false);
    const badGreeting = await executeReadTool(ad, { tool: 'read_item', args: { kind: 'greeting', greetingIndex: -2 } }, { requestBinding: binding });
    assert.equal(badGreeting.ok, false);

    for (const sc of ['config', 'settings']) {
      const cfgSearch = await executeReadTool(ad, { tool: 'search_workspace', args: { scope: sc, query: 'abc' } }, { requestBinding: binding });
      assert.equal(cfgSearch.ok, false, `N7: scope="${sc}" must report permissionDenied`);
      assert.equal(cfgSearch.result.permissionDenied, true);
    }
  }
});

test('Astra round-2 remediation: B1 gap/overlap cross-char guards, M6 initial preset loop, and Step 2c-iii plain user input', async () => {
  const makeChar = (chaId, i) => ({
    chaId,
    name: chaId,
    chatPage: 0,
    desc: `${chaId}-private`,
    chats: [{ id: `${chaId}-chat`, message: [], note: `${chaId} note` }],
    globalLore: [{ comment: `lore${i}`, content: 'data' }],
    alternateGreetings: ['hello'],
  });
  const makeSummary = (c, i) => ({
    id: c.chaId,
    name: c.name,
    configuredIndex: i,
    trashed: Boolean(c.trashTime),
    ...(c.trashTime ? { trashTime: c.trashTime } : {}),
  });

  // 1) B1: gap (clamped 50-item total-less summary catalog with null at 50, duplicate B at 51)
  //    and overlap (cursor pages 0..25 & 25..50 with total:52, duplicate B at 51)
  for (const mode of ['gap', 'overlap']) {
    const cs = [makeChar('A', 0), makeChar('B', 1)];
    let setterCalls = 0;
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(cs[0]),
      getCharacterFromIndex: (i) => structuredClone(cs[i] ?? null),
      getChatFromIndex: (i, j) => structuredClone(cs[i]?.chats?.[j] ?? null),
      getDatabase: () => null,
      requestPluginPermission: () => true,
      setCharacterToIndex: () => {
        setterCalls++;
      },
      queryCharacters: ({ cursor, trash = false } = {}) => {
        if (trash) return { items: [] };
        if (mode === 'overlap') {
          const start = cursor ? 25 : 0;
          const end = cursor ? 51 : 26;
          return {
            items: cs.slice(start, end).map((c, i) => ({ index: i + start, chaId: c.chaId, name: c.name })),
            total: cs.length,
            ...(cs.length > 26 && !cursor ? { nextCursor: '26' } : {}),
          };
        }
        return { items: cs.slice(0, 50).map(makeSummary) };
      },
    };
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor();
    const rb = await ad.captureActiveRequestBinding({ includePersona: false });
    const read = await executeReadTool(ad, { tool: 'read_item', args: { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 } }, { requestBinding: rb });
    assert.equal(read.ok, true);

    if (mode === 'gap') {
      cs.splice(1, 0, { ...structuredClone(cs[1]), name: 'CopyB' }, ...Array.from({ length: 48 }, (_, i) => makeChar(`F${i}`, i)), null);
      const res = await ad._resolvePinnedCharacterById('B', '적용', { knownIndex: 1 });
      assert.equal(res.ok, false, 'gap total-less summary catalog must NOT certify uniqueness for cross-char writes');
      const p = await ad.previewProposal(
        { action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 },
        { targetKind: 'general', requestBinding: rb },
        { requestBinding: rb, readItemPins: read._pendingUnlocks.itemPins }
      );
      assert.equal(p.ok, false, 'gap previewProposal must block cross-char delete_greeting');
      assert.equal(setterCalls, 0);
    } else {
      const p = await ad.previewProposal(
        { action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 },
        { targetKind: 'general', requestBinding: rb },
        { requestBinding: rb, readItemPins: read._pendingUnlocks.itemPins }
      );
      assert.equal(p.ok, true, 'overlap preview should succeed before duplicate is inserted');
      cs.splice(1, 0, { ...structuredClone(cs[1]), name: 'CopyB' }, ...Array.from({ length: 49 }, (_, i) => makeChar(`F${i}`, i)));
      assert.equal(cs.length, 52);
      await assert.rejects(
        () => ad.applyProposal(
          { action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 },
          { targetKind: 'general', requestBinding: rb },
          { hostBinding: p.hostBinding, requestBinding: rb, readItemPins: read._pendingUnlocks.itemPins }
        ),
        /중단|변경|중복|목록/
      );
      assert.equal(setterCalls, 0, 'overlap applyProposal must NOT invoke setCharacterToIndex on CopyB');
    }
  }

  // 2) M6: consecutive budget passes through runAgentLoop for Preset Mode with 40K leading system,
  //    18K trailing system, and trailing user instruction "Please answer in Korean." at 48K budget
  {
    const cap = 48000;
    const cs = [makeChar('A', 0)];
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(cs[0]),
      getCharacterFromIndex: (i) => structuredClone(cs[i] ?? null),
      getChatFromIndex: (i, j) => structuredClone(cs[i]?.chats?.[j] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ revision: 1, items: trash ? [] : cs.map(makeSummary) }),
    };
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor();
    const dm = buildConversationMessages({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      snapshot: { target: { targetKind: 'general' }, content: '' },
      extraContext: {},
      history: [],
      userInput: 'PRESET_REQUEST_MARKER',
      enableTools: true,
      maxRequestChars: cap,
    });
    const initialMessages = assembleRisuHelperMessages({
      directMessages: dm,
      presetState: {
        ...newPresetState(),
        mode: 'preset',
        preset: {
          promptTemplate: [
            { type: 'plain', role: 'system', text: 'p'.repeat(40000) },
            { type: 'chat' },
            { type: 'plain', role: 'system', text: 'e'.repeat(18000) },
            { type: 'plain', role: 'user', text: 'Please answer in Korean.' },
          ],
        },
      },
    }).messages;

    const seenCalls = [];
    await runAgentLoop({
      api,
      adapter: ad,
      initialMessages,
      pinnedCtx: { targetKind: 'general' },
      maxRequestChars: cap,
      maxCalls: 3,
      callModel: async (_api, msgs) => {
        seenCalls.push(msgs.map(m => ({ role: m.role, content: m.content })));
        if (seenCalls.length === 1) {
          return `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}`;
        }
        return 'done';
      },
    });
    assert.equal(seenCalls.length, 2);
    for (let idx = 0; idx < seenCalls.length; idx++) {
      const msgs = seenCalls[idx];
      const total = msgs.reduce((s, m) => s + m.content.length, 0);
      const joined = msgs.map(m => m.content).join('\n');
      assert.ok(total <= cap, `Preset Call ${idx + 1} total chars ${total} exceeded ${cap}`);
      assert.match(joined, /PRESET_REQUEST_MARKER/, `Preset Call ${idx + 1} must retain original request`);
      assert.match(joined, /\[수정·생성 제안 프로토콜\]/, `Preset Call ${idx + 1} must retain protocol guide`);
      assert.match(joined, /Please answer in Korean\./, `Preset Call ${idx + 1} must retain trailing user instruction`);
    }

    // Consecutive enforceRequestCharBudget passes with an 11K tool result
    const pass1 = enforceRequestCharBudget(initialMessages, cap);
    assert.ok(pass1.finalChars <= cap);
    const toolPayload = `PRESET_TOOL_RESULT_${'r'.repeat(11000)}`;
    const pass2 = enforceRequestCharBudget([
      ...pass1.messages,
      { role: 'assistant', content: `${TICK}risuhelper-tool\n[{"tool":"host_info","args":{}}]\n${TICK}` },
      { role: 'user', content: `[읽기 도구 실행 결과 — 참고 자료 전용]\n${toolPayload}` },
    ], cap);
    assert.ok(pass2.finalChars <= cap);
    const pass2Joined = pass2.messages.map(m => m.content).join('\n');
    assert.match(pass2Joined, /PRESET_REQUEST_MARKER/);
    assert.match(pass2Joined, /\[수정·생성 제안 프로토콜\]/);
    assert.ok(pass2.messages.at(-1).content.includes(toolPayload), '11K tool result must survive consecutive budget passes');
  }

  // 3) Step 2c-iii: Direct Mode plain user input (no attachments) + 26K reference chat + 11,037-char prompt + 10K read_item
  {
    const cap = 48000;
    const cs = [{ ...makeChar('A', 0), desc: 'D'.repeat(10000) }];
    const api = {
      getRuntimeInfo: () => ({ app: { id: 'risunest', version: '1.8.0' } }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacter: () => structuredClone(cs[0]),
      getCharacterFromIndex: (i) => structuredClone(cs[i] ?? null),
      getChatFromIndex: (i, j) => structuredClone(cs[i]?.chats?.[j] ?? null),
      getDatabase: () => null,
      queryCharacters: ({ trash = false } = {}) => ({ revision: 1, items: trash ? [] : cs.map(makeSummary) }),
    };
    const ad = new HostAdapter(api);
    await ad.probeHostFlavor();
    const rb = await ad.captureActiveRequestBinding({ includePersona: false });
    const extraContext = {
      referenceChat: {
        name: 'ref',
        messageCount: 30,
        index: 1,
        transcript: Array.from({ length: 30 }, (_, i) => ({ n: i, role: 'char', text: 'm'.repeat(860) })),
      },
    };
    const userInput = `Analyze this text. ${'q'.repeat(5500)}CRITICAL_USER_TEXT${'z'.repeat(5500)}`;
    assert.equal(userInput.length, 11037);
    const initialMessages = buildConversationMessages({
      context: { screen: 'chat', targetKind: 'general', freeTalk: true },
      snapshot: { target: { targetKind: 'general' }, content: '' },
      extraContext,
      history: [],
      userInput,
      enableTools: true,
      maxRequestChars: cap,
    });
    const initialSysLen = initialMessages[0].content.length;

    const seenCalls = [];
    await runAgentLoop({
      api,
      adapter: ad,
      initialMessages,
      pinnedCtx: { targetKind: 'general', requestBinding: rb },
      maxRequestChars: cap,
      maxCalls: 3,
      callModel: async (_api, msgs) => {
        seenCalls.push(msgs.map(m => ({ role: m.role, content: m.content })));
        if (seenCalls.length === 1) {
          return `${TICK}risuhelper-tool\n[{"tool":"read_item","args":{"kind":"char_field","field":"desc","maxChars":12000}}]\n${TICK}`;
        }
        return 'done';
      },
    });
    assert.equal(seenCalls.length, 2);
    const call2 = seenCalls[1];
    const total = call2.reduce((s, m) => s + m.content.length, 0);
    assert.ok(total <= cap, `Direct Call 2 total chars ${total} exceeded ${cap}`);
    assert.ok(call2[0].content.length < initialSysLen, 'disposable reference chat context in system prompt must be trimmed first');
    assert.match(call2[0].content, /\[수정·생성 제안 프로토콜\]/);
    assert.ok(call2[1].content.includes('CRITICAL_USER_TEXT'), 'plain user prompt middle marker must remain intact');
    assert.ok(call2[1].content.length >= 11000, `plain user prompt must remain intact, got ${call2[1].content.length}`);
    assert.ok(call2.at(-1).content.includes('D'.repeat(10000)), '10K read_item result must survive');
  }
});
