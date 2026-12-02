// Tests for v1.3.0 multi-hop discovery upgrades:
// 1. Configurable maxLlmCalls (1..6, default 3) + 1-click continueAgentLoop ("이어서 더 찾기 (+2회)")
// 2. Unified 0-token search_workspace (allCharacters, module fields, persona metadata, config, skills, Dusk, multi-token fallback)
// 3. Auto-skill schema attachment on Read-Only tool outputs (eliminating wasted load_skill round-trips)
// 4. Optional 2-Tier submodel discovery -> main model final synthesis (with automatic fallback)
// 5. Composer `/` skill picker & `@` target autocomplete + 0-call pre-loading (Main & Quick-Ask E2E)

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AGENT_CALLS,
  MAX_AGENT_CALLS,
  normalizeMaxCalls,
  runAgentLoop,
  continueAgentLoop,
} from '../src/agent-loop.js';
import {
  executeReadTool,
  executeReadToolBatch,
  inferSkillsFromToolBatch,
} from '../src/read-tools.js';
import { formatCompactSkillAttachment } from '../src/skills.js';
import {
  detectActiveMentionTrigger,
  applyMentionSelection,
  buildSkillPickerItems,
  collectWorkspaceMentionCatalog,
  buildTargetPickerItems,
  extractSlashSkillIds,
  resolveAtMentions,
} from '../src/composer-mentions.js';
import { HostAdapter } from '../src/host-adapter.js';
import { attachMockDuskBridge } from './helpers/mock-dusk-bridge.mjs';
import { bootBundle, createMemoryStorage, proposalBlock, tick } from './helpers/boot-bundle.mjs';

function toolBlock(calls) {
  return '```risuhelper-tool\n' + JSON.stringify(calls) + '\n```';
}

function makeRichWorkspace({ withDusk = false } = {}) {
  const storage = createMemoryStorage();
  const db = {
    temperature: 85,
    maxContext: 16000,
    maxResponse: 2000,
    customCSS: '.chat-box { color: #ffaa00; }',
    guiHTML: '<div>HUD</div>',
    enabledModules: ['mod-hud'],
    selectedPersona: 0,
    personas: [
      { name: '모험가 카엘', note: '길드장 메모', personaPrompt: '검과 마법을 쓰는 모험가.' },
    ],
    modules: [
      {
        id: 'mod-hud',
        name: '상태창 HUD 모듈',
        namespace: 'status_hud',
        description: '호감도와 체력을 표시하는 모듈',
        customModuleToggle: 'hud_theme=테마=select=다크,라이트',
        backgroundEmbedding: '<style>.hud-bar { border-radius: 8px; }</style>',
        lorebook: [
          { comment: 'HUD 규칙', key: '상태창', content: '매 턴 하단에 호감도 수치를 출력한다.' },
        ],
        regex: [
          { comment: '태그 꾸미기', in: '\\[STAT\\]', out: '<b>STAT</b>', type: 'editdisplay', flag: 'g', ableFlag: true },
        ],
        trigger: [{ comment: 'lua', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code: 'function onOutput(id)\n  -- 호감도 계산\nend' }] }],
      },
    ],
    characters: [
      {
        chaId: 'char-0',
        name: '세라',
        nickname: '별빛 마법사',
        tags: ['판타지', '마법'],
        desc: '세라는 고대 마법 도서관의 수호자다.',
        systemPrompt: '항상 신비롭고 차분하게 서술한다.',
        firstMessage: '도서관에 오신 것을 환영합니다.',
        alternateGreetings: ['비 오는 밤, 촛불이 켜진다.'],
        globalLore: [
          { comment: '마법 체계', key: '마나,마법', content: '고대 마나는 별빛에서 비롯된다.' },
          { comment: '호감도 기준', key: '호감도', content: '호감도는 0에서 100까지 변한다.' },
        ],
        customscript: [
          { comment: '말줄임 정리', in: '\\.\\.\\.', out: '…', type: 'editoutput', flag: 'g', ableFlag: true },
        ],
        triggerscript: [{ comment: 'lua', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code: 'function onInput(id)\n  return true\nend' }] }],
        chatPage: 0,
        chats: [
          {
            id: 'chat-0',
            name: '도서관 첫 만남',
            note: '현재 계절은 겨울이다.',
            localLore: [{ comment: '겨울 축제', key: '축제', content: '눈꽃 축제가 열리고 있다.' }],
            message: [
              { role: 'user', data: '안녕, 세라.' },
              { role: 'char', data: '어서 오세요.' },
            ],
            scriptstate: { $affection: '42' },
          },
        ],
      },
      {
        chaId: 'char-1',
        name: '에밀리아',
        nickname: '은빛 기사',
        tags: ['기사단', '중세'],
        desc: '왕국 제1기사단장 에밀리아. 성검 엑스칼리버를 지닌다.',
        systemPrompt: '기사도 정신을 강조한다.',
        firstMessage: '검을 들 준비는 되었는가?',
        globalLore: [
          { comment: '성검 전설', key: '성검,엑스칼리버', content: '천 년 전 용을 벤 전설의 성검.' },
        ],
        chatPage: 0,
        chats: [{ id: 'chat-1', name: '기사단 입단', note: '', message: [] }],
      },
    ],
  };

  let duskBridge = null;
  if (withDusk) {
    duskBridge = attachMockDuskBridge(storage);
  }

  const api = {
    pluginStorage: storage,
    async getDatabase() { return structuredClone(db); },
    async getCharacter() { return structuredClone(db.characters[0]); },
    async setCharacter(c) { db.characters[0] = structuredClone(c); },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
  };
  const adapter = new HostAdapter(api);
  return { api, adapter, db, storage, duskBridge };
}

test('Feature 1: 6-stage default call cap, 5-call multi-hop loop, and 1-click continueAgentLoop (pending_tools & needs_repair)', async () => {
  assert.equal(DEFAULT_AGENT_CALLS, 6);
  assert.equal(MAX_AGENT_CALLS, 6);
  assert.equal(normalizeMaxCalls(undefined), 6);
  assert.equal(normalizeMaxCalls(0), 1);
  assert.equal(normalizeMaxCalls(5), 5);
  assert.equal(normalizeMaxCalls(99), 6);

  const { api, adapter } = makeRichWorkspace();
  const basePinnedCtx = { screen: 'chat', targetKind: 'general', freeTalk: true };
  const initialMessages = [
    { role: 'system', content: 'system' },
    { role: 'user', content: '깊은 탐색 요청' },
  ];

  // A. 5-call deep discovery completes cleanly when maxCalls = 5
  {
    let n = 0;
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 5,
      callModel: async () => {
        n++;
        if (n === 1) return toolBlock([{ tool: 'list_items', args: { kind: 'character' } }]);
        if (n === 2) return toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', charIndex: 1 } }]);
        if (n === 3) return toolBlock([{ tool: 'read_item', args: { kind: 'lorebook', charIndex: 1, loreIndex: 0 } }]);
        if (n === 4) return toolBlock([{ tool: 'host_info', args: {} }]);
        return '5단계 탐색 끝에 찾았습니다: 천 년 전 성검!';
      },
    });
    assert.equal(n, 5);
    assert.equal(res.callsUsed, 5);
    assert.equal(res.maxCalls, 5);
    assert.equal(res.canContinue, false);
    assert.match(res.parsed.prose, /천 년 전 성검/);
  }

  // B. 3-call cap hit with pending tool -> canContinue=true -> continueAgentLoop executes pending tool immediately (0 wasted calls) and finishes!
  {
    let n = 0;
    const seenToolFollowUps = [];
    const first = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 3,
      callModel: async (_api, msgs) => {
        n++;
        if (n === 1) return toolBlock([{ tool: 'list_items', args: { kind: 'character' } }]);
        if (n === 2) return toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', charIndex: 1 } }]);
        // Call 3 still wants to read the lorebook!
        return toolBlock([{ tool: 'read_item', args: { kind: 'lorebook', charIndex: 1, loreIndex: 0 } }]);
      },
    });
    assert.equal(n, 3);
    assert.equal(first.canContinue, true);
    assert.equal(first.continueReason, 'pending_tools');
    assert.equal(first.continuation.pendingToolCalls.length, 1);

    const resumed = await continueAgentLoop({
      api,
      adapter,
      continuation: first.continuation,
      extraCalls: 2,
      callModel: async (_api, msgs) => {
        n++;
        seenToolFollowUps.push(msgs[msgs.length - 1].content);
        return '이어서 확인 완료: 성검 엑스칼리버 전설을 읽었습니다.';
      },
    });
    assert.equal(n, 4, 'pending tool executes immediately and finishes in 1 resumed LLM call');
    assert.equal(resumed.callsUsed, 4);
    assert.equal(resumed.maxCalls, 5);
    assert.equal(resumed.canContinue, false);
    assert.equal(resumed.toolRuns.length, 3);
    assert.match(seenToolFollowUps[0], /천 년 전 용을 벤 전설의 성검/);
    assert.match(resumed.parsed.prose, /성검 엑스칼리버/);
  }

  // C. Cap hit on unresolved preview error -> continueReason='needs_repair' -> continueAgentLoop repairs!
  {
    const first = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 1,
      callModel: async () => proposalBlock({
        action: 'update_lorebook',
        title: '없는 로어북',
        scope: 'character',
        loreIndex: 99,
        content: 'x',
      }),
    });
    assert.equal(first.canContinue, true);
    assert.equal(first.continueReason, 'needs_repair');

    const resumed = await continueAgentLoop({
      api,
      adapter,
      continuation: first.continuation,
      extraCalls: 2,
      callModel: async () => '인덱스 오류를 확인해 올바른 로어북을 안내드립니다.',
    });
    assert.equal(resumed.callsUsed, 2);
    assert.equal(resumed.repairedCount, 1);
    assert.equal(resumed.canContinue, false);
  }
});

test('Feature 2: unified search_workspace discovers allCharacters, module fields, persona metadata, config, skills, Dusk methods, and multi-token fallback', async () => {
  const { adapter, duskBridge } = makeRichWorkspace({ withDusk: true });
  await adapter.refreshDuskCapability();

  // 1. Module customModuleToggle & backgroundEmbedding discovery
  const modRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: 'hud_theme' } });
  assert.equal(modRes.ok, true);
  assert.ok(modRes.result.matches.some(m => m.kind === 'module_field' && m.field === 'customModuleToggle'));

  // 2. Persona metadata (name/note) discovery
  const perRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: '길드장 메모' } });
  assert.equal(perRes.ok, true);
  assert.ok(perRes.result.matches.some(m => m.kind === 'persona' && m.personaIndex === 0));

  // 3. Cross-character catalog & allCharacters deep scan (finds 에밀리아's lorebook in 1 hop!)
  const charCatRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: '은빛 기사' } });
  assert.equal(charCatRes.ok, true);
  assert.ok(charCatRes.result.matches.some(m => m.kind === 'character' && m.charIndex === 1));

  const deepCharRes = await executeReadTool(adapter, {
    tool: 'search_workspace',
    args: { query: '엑스칼리버', allCharacters: true },
  });
  assert.equal(deepCharRes.ok, true);
  assert.ok(deepCharRes.result.matches.some(m => m.charIndex === 1 && m.kind === 'lorebook'));

  // 4. Allowed config discovery
  const cfgRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: 'ffaa00' } });
  assert.equal(cfgRes.ok, true);
  assert.ok(cfgRes.result.matches.some(m => m.kind === 'config' && m.configKey === 'customCSS'));

  // 5. Built-in L1 skills + Dusk methods in 1 hop
  const skillRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: '로어북' } });
  assert.equal(skillRes.ok, true);
  assert.ok(skillRes.result.matchedSkills.some(s => s.id === 'lorebook'));

  const duskRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: 'memory.people' } });
  assert.equal(duskRes.ok, true);
  assert.ok(duskRes.result.matchedDuskMethods.some(m => m.name === 'memory.people'));

  // 6. Multi-token fallback when exact phrase ("호감도 상태창") has 0 literal hits
  const fallbackRes = await executeReadTool(adapter, { tool: 'search_workspace', args: { query: '호감도 상태창' } });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.result.matchedByTokens, true);
  assert.deepEqual(fallbackRes.result.fallbackTokens, ['호감도', '상태창']);
  assert.ok(fallbackRes.result.matches.length > 0);
  // Top match should be the item containing BOTH '호감도' and '상태창'
  assert.match(`${fallbackRes.result.matches[0].title} ${fallbackRes.result.matches[0].snippet}`, /호감도/);

  duskBridge?.unmount?.();
});

test('Feature 3: auto-skill schema attachment appends inferred schemas to tool follow-up without duplicating initialLoadedSkillIds', async () => {
  const { api, adapter } = makeRichWorkspace();

  const batch = await executeReadToolBatch(adapter, [
    { tool: 'read_vars', args: {} },
    { tool: 'list_items', args: { kind: 'character' } },
  ]);
  const inferred = inferSkillsFromToolBatch(batch, adapter.getCapabilities());
  assert.ok(inferred.includes('chat_vars'));
  assert.ok(inferred.includes('char_create_port'));

  const compact = formatCompactSkillAttachment(['chat_vars'], adapter.getCapabilities());
  assert.deepEqual(compact.attachedIds, ['chat_vars']);
  assert.match(compact.text, /update_chat_vars/);

  // Inside runAgentLoop: initialLoadedSkillIds=['chat_vars'] is NOT re-attached, while 'char_create_port' IS auto-attached!
  let followUpMsg = '';
  const res = await runAgentLoop({
    api,
    adapter,
    initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '확인' }],
    pinnedCtx: { screen: 'chat', targetKind: 'general', freeTalk: true },
    initialLoadedSkillIds: ['chat_vars'],
    maxCalls: 3,
    callModel: async (_api, msgs) => {
      if (msgs.length === 2) {
        return toolBlock([
          { tool: 'read_vars', args: {} },
          { tool: 'list_items', args: { kind: 'character' } },
        ]);
      }
      followUpMsg = msgs[msgs.length - 1].content;
      return '스키마를 바로 확인했습니다.';
    },
  });
  assert.deepEqual(res.autoAttachedSkillIds, ['char_create_port']);
  assert.match(followUpMsg, /자동 첨부된 관련 스킬 스키마/);
  assert.match(followUpMsg, /port_from_character|create_character/);
  assert.doesNotMatch(followUpMsg, /#### chat_vars/);
});

test('Feature 4: 2-Tier model routing uses submodel for discovery, escalates final synthesis to main model, and auto-falls back on submodel error', async () => {
  const { api, adapter } = makeRichWorkspace();
  const basePinnedCtx = { screen: 'chat', targetKind: 'general', freeTalk: true };
  const initialMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: '찾아서 수정해 줘' }];

  // A. Call 1 (submodel) calls tool -> Call 2 (submodel) finishes gathering -> Handoff -> Call 3 (main model) writes final answer!
  {
    const calledModes = [];
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 4,
      modelOptions: { mode: 'model' },
      discoveryModelOptions: { mode: 'submodel' },
      callModel: async (_api, _msgs, opts) => {
        calledModes.push(opts.mode);
        if (calledModes.length === 1) {
          return toolBlock([{ tool: 'search_workspace', args: { query: '호감도' } }]);
        }
        if (calledModes.length === 2) {
          // Discovery model stops calling tools -> triggers clean handoff to main model!
          return '보조 모델 초안입니다.';
        }
        return '메인 모델이 최종 작성한 정교한 답변입니다.';
      },
    });
    assert.deepEqual(calledModes, ['submodel', 'submodel', 'model']);
    assert.equal(res.twoTier.discoveryMode, 'submodel');
    assert.equal(res.twoTier.finalMode, 'model');
    assert.equal(res.twoTier.fallbackReason, null);
    assert.match(res.parsed.prose, /메인 모델이 최종 작성/);
  }

  // B. Submodel throws error -> automatic fallback to main model on the very same call (zero failure!)
  {
    const calledModes = [];
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 3,
      modelOptions: { mode: 'model' },
      discoveryModelOptions: { mode: 'submodel' },
      callModel: async (_api, _msgs, opts) => {
        calledModes.push(opts.mode);
        if (opts.mode === 'submodel') {
          throw new Error('submodel not configured');
        }
        return '메인 모델 폴백 성공!';
      },
    });
    assert.deepEqual(calledModes, ['submodel', 'model']);
    assert.match(res.twoTier.fallbackReason, /submodel not configured/);
    assert.match(res.parsed.prose, /메인 모델 폴백 성공/);
  }
});

test('Feature 5: composer-mentions detects / and @ triggers cleanly, builds pickers, and pre-loads skills + verbatim targets at 0 LLM calls', async () => {
  const { adapter } = makeRichWorkspace();

  // Trigger detection (ignores URLs & email addresses)
  assert.equal(detectActiveMentionTrigger('https://example.com/lore', 24), null);
  assert.equal(detectActiveMentionTrigger('user@example.com', 16), null);
  const slashTrig = detectActiveMentionTrigger('이거 /lore', 10);
  assert.deepEqual(slashTrig, { type: 'skill', prefix: '/', query: 'lore', start: 3, end: 8 });
  const atTrig = detectActiveMentionTrigger('수정해줘 @로어', 9);
  assert.deepEqual(atTrig, { type: 'target', prefix: '@', query: '로어', start: 5, end: 8 });

  // Apply selection
  const applied = applyMentionSelection('이거 /lore 부탁', { start: 3, end: 8 }, '/lorebook');
  assert.equal(applied.value, '이거 /lorebook 부탁');

  // Skill picker & extraction
  const skillItems = buildSkillPickerItems(adapter.getCapabilities(), '로어');
  assert.ok(skillItems.some(i => i.id === 'lorebook' && i.insert === '/lorebook'));
  assert.deepEqual(extractSlashSkillIds('/lorebook /scripts 여기 확인', adapter.getCapabilities()), ['lorebook', 'scripts']);

  // Target catalog & picker & 0-call resolution
  const catalog = await collectWorkspaceMentionCatalog(adapter);
  const loreItems = buildTargetPickerItems(catalog, '마법');
  assert.ok(loreItems.some(i => i.kind === 'lorebook' && i.insert.startsWith('@로어북#1')));

  const resolved = await resolveAtMentions(
    '@desc @로어북#1(마법_체계) @모듈:상태창 @캐릭터:에밀리아 비교해 줘',
    adapter
  );
  assert.equal(resolved.mentions.length, 4);
  assert.ok(resolved.mentions.some(m => m.kind === 'char_field' && m.content.includes('고대 마법 도서관')));
  assert.ok(resolved.mentions.some(m => m.kind === 'lorebook' && m.content.includes('별빛에서 비롯된다')));
  assert.ok(resolved.mentions.some(m => m.kind === 'module' && m.content.includes('status_hud')));
  assert.ok(resolved.mentions.some(m => m.kind === 'character' && m.content.includes('엑스칼리버')));
  assert.ok(resolved.fieldsShownFull.includes('desc'));
  assert.ok(resolved.skillIds.includes('lorebook'));
  assert.ok(resolved.skillIds.includes('char_create_port'));
});

test('Bundled dist/risuhelper.js E2E: Settings 1..6 + 2-Tier persist, 1-click continue button completes capped search, and / @ autocomplete pre-loads in 1 call', async () => {
  const storage = createMemoryStorage();
  const state = {
    character: {
      name: '세라',
      desc: '고대 마법 도서관의 수호자.',
      firstMessage: '어서 오세요.',
      alternateGreetings: [],
      globalLore: [
        { comment: '마법 체계', key: '마나', content: '고대 마나는 별빛에서 비롯된다.' },
      ],
      customscript: [],
      triggerscript: [],
      chatPage: 0,
      chats: [{ id: 'c0', name: 'Chat 1', note: '겨울', message: [] }],
    },
  };

  const capturedCalls = [];
  let replyQueue = [];
  // Simulate upgrading from pre-v1.3.3 storage where maxLlmCalls: 2 & maxPipelineCalls: 6 were persisted; both must be ignored & cleared
  storage.data.risuhelper_state_v1 = JSON.stringify({ maxLlmCalls: 2, maxPipelineCalls: 6 });

  const ui = await bootBundle({
    state,
    storage,
    runLLMModel: async (req) => {
      capturedCalls.push({
        mode: req.mode,
        system: req.messages[0].content,
        lastUser: req.messages[req.messages.length - 1].content,
      });
      return replyQueue.shift() || '기본 응답';
    },
  });

  // 1. Settings: verify maxLlmCalls & maxPipelineCalls selectors are removed (fixed 6-stage & 24-call pipeline) and discoveryModelMode persists!
  await ui.click('☰');
  await ui.click(/설정/);
  const maxCallSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'maxLlmCalls')[0];
  const maxPipeSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'maxPipelineCalls')[0];
  const discSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'discoveryModelMode')[0];
  assert.equal(maxCallSel, undefined, 'maxLlmCalls select must be completely removed from settings');
  assert.equal(maxPipeSel, undefined, 'maxPipelineCalls select must be completely removed from settings');
  assert.ok(discSel, 'discoveryModelMode select must exist');

  // Test 2-Tier discoveryModelMode = submodel with fixed 6-stage default
  discSel.value = 'submodel';
  for (const fn of discSel.listeners.get('change') || []) await fn({ target: discSel });
  await tick(10);

  // 2. Hit 6-call cap with pending tool -> shows "🔍 이어서 더 찾기 (+2회)" button -> clicking finishes & applies!
  replyQueue = [
    toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 0 } }]),
    toolBlock([{ tool: 'host_info', args: {} }]),
    toolBlock([{ tool: 'list_items', args: { kind: 'regex' } }]),
    toolBlock([{ tool: 'list_items', args: { kind: 'persona' } }]),
    toolBlock([{ tool: 'read_vars', args: {} }]),
    toolBlock([{ tool: 'read_item', args: { kind: 'lorebook', loreIndex: 0 } }]), // pending on call 6!
    '보조 모델 확인 완료, 메인 모델 작성으로 넘깁니다.', // Call 7 (submodel) -> triggers 2-Tier handoff to main model!
    '이어서 로어북을 읽고 수정 제안합니다.\n' + proposalBlock({
      action: 'update_lorebook',
      title: '마법 체계 보강',
      scope: 'character',
      loreIndex: 0,
      content: '고대 마나는 별빛과 달빛에서 비롯된다.',
    }),
  ];

  await ui.send('마법 로어북 찾아서 보강해 줘');
  assert.equal(capturedCalls.length, 6);
  assert.equal(capturedCalls[0].mode, 'submodel', 'Call 1 uses 2-Tier discovery submodel');
  assert.equal(capturedCalls[1].mode, 'submodel', 'Call 2 uses 2-Tier discovery submodel');
  assert.equal(capturedCalls[2].mode, 'submodel', 'Call 3 uses 2-Tier discovery submodel');
  assert.equal(capturedCalls[3].mode, 'submodel', 'Call 4 uses 2-Tier discovery submodel');
  assert.equal(capturedCalls[4].mode, 'submodel', 'Call 5 uses 2-Tier discovery submodel');
  assert.equal(capturedCalls[5].mode, 'model', 'Call 6 (final budget call) uses main model');
  assert.match(ui.bodyText(), /이어서 더 찾기 \(\+2회\)/);

  // Click the 1-click continue button!
  await ui.click(/이어서 더 찾기/);
  await tick(40);
  assert.equal(capturedCalls.length, 8, 'Call 7 (submodel check) hands off cleanly to Call 8 (main model synthesis)');
  assert.equal(capturedCalls[6].mode, 'submodel');
  assert.equal(capturedCalls[7].mode, 'model');
  assert.match(capturedCalls[7].lastUser, /고대 마나는 별빛에서 비롯된다/);
  await ui.click(/^적용$/);
  assert.equal(state.character.globalLore[0].content, '고대 마나는 별빛과 달빛에서 비롯된다.');

  // Turn off 2-Tier for clean 1-call / @ test
  const discSelNow = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'discoveryModelMode')[0];
  if (discSelNow) {
    discSelNow.value = 'same';
    for (const fn of discSelNow.listeners.get('change') || []) await fn({ target: discSelNow });
  }

  // 3. Composer `/` autocomplete popover opens on input and inserts `/lorebook ` on click
  const textarea = ui.findAll(n => n.tagName === 'TEXTAREA' && (n.className || '').includes('rh-composer-input'))[0];
  assert.ok(textarea, 'main composer textarea must exist');
  textarea.value = '/lore';
  textarea.selectionStart = 5;
  for (const fn of textarea.listeners.get('input') || []) await fn({ target: textarea });
  await tick(10);
  const acBtn = ui.findAll(n => n.tagName === 'BUTTON' && n.getAttribute('data-ac-insert') === '/lorebook')[0];
  assert.ok(acBtn, 'slash autocomplete item /lorebook must render');
  for (const fn of acBtn.listeners.get('click') || []) await fn({ preventDefault() {}, stopPropagation() {} });
  assert.equal(textarea.value, '/lorebook ');

  // 4. Sending `/scripts @로어북#1(마법_체계)` pre-loads both skill schema & verbatim lorebook in Call 1!
  replyQueue = ['사전 로드된 로어북과 스크립트 스키마로 바로 답했습니다.'];
  const callsBefore = capturedCalls.length;
  await ui.send('/scripts @로어북#1(마법_체계) 내용 확인해 줘');
  assert.equal(capturedCalls.length, callsBefore + 1, 'completes in 1 single LLM call');
  const sys1 = capturedCalls[callsBefore].system;
  assert.match(sys1, /사용자가 @로 직접 지정한 대상/);
  assert.match(sys1, /고대 마나는 별빛과 달빛에서 비롯된다/);
  assert.match(sys1, /upsert_regex/);

  // 5. Switch to Quick-Ask widget via ☰ menu and verify `/` autocomplete + continue button there too!
  await ui.click('☰');
  await ui.click(/빠른 질문/);
  await tick(20);
  const qInput = ui.findAll(n => n.tagName === 'INPUT' && (n.className || '').includes('rh-quick-input'))[0];
  assert.ok(qInput, 'Quick-Ask input must exist');
  qInput.value = '/scr';
  qInput.selectionStart = 4;
  for (const fn of qInput.listeners.get('input') || []) await fn({ target: qInput });
  await tick(10);
  const qAcBtn = ui.findAll(n => n.tagName === 'BUTTON' && n.getAttribute('data-ac-insert') === '/scripts')[0];
  assert.ok(qAcBtn, 'Quick-Ask slash autocomplete item /scripts must render');
  for (const fn of qAcBtn.listeners.get('click') || []) await fn({ preventDefault() {}, stopPropagation() {} });
  assert.equal(qInput.value, '/scripts ');

  // Hit 6-call cap inside Quick-Ask widget and verify "🔍 이어서 더 찾기 (+2회)" works inside Quick-Ask!
  replyQueue = [
    toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 0 } }]),
    toolBlock([{ tool: 'host_info', args: {} }]),
    toolBlock([{ tool: 'list_items', args: { kind: 'regex' } }]),
    toolBlock([{ tool: 'list_items', args: { kind: 'persona' } }]),
    toolBlock([{ tool: 'read_vars', args: {} }]),
    toolBlock([{ tool: 'read_item', args: { kind: 'lorebook', loreIndex: 0 } }]),
    '위젯에서 이어서 탐색을 완료했습니다!',
  ];
  qInput.value = '위젯 탐색 테스트';
  for (const fn of qInput.listeners.get('input') || []) await fn({ target: qInput });
  await ui.click(/^전송$/);
  await tick(40);
  assert.match(ui.bodyText(), /이어서 더 찾기 \(\+2회\)/);
  await ui.click(/이어서 더 찾기/);
  await tick(40);
  assert.match(ui.bodyText(), /위젯에서 이어서 탐색을 완료했습니다/);

  // Verify settings saved in storage (maxLlmCalls & maxPipelineCalls are no longer persisted)
  const saved = JSON.parse(storage.data.risuhelper_state_v1);
  assert.equal(saved.maxLlmCalls, undefined);
  assert.equal(saved.maxPipelineCalls, undefined);
  assert.equal(saved.discoveryModelMode, 'same');
});
