// Regression tests for v1.3.1 audit fixes (all 10 findings from v1.3.0 review):
// Important #1: Continuation preserves already-applied proposal cards & deduplicates re-emitted proposals
// Important #2: Continuation failure (timeout/429/network) preserves prior valid answer, cards & retryability
// Important #3: Late-started staged pipeline (call 6 / continuation call 7+) never reports fake completion
// Important #4: Korean particles & trailing punctuation on @mentions and /slash directives resolve cleanly
// Important #5: 2-Tier mode escalates even 0-tool plain Q&A to the main model for final authoring
// Important #6: Turn-scoped _readCache prevents repeated catalog/module/persona/config reads per search_workspace
// Important #7: @mention total budget & post-budget prompt verification keep full-overwrite guard accurate
// Minor #1: Multi-token fallback ranks across all targets BEFORE slicing to maxMatches
// Minor #2: Dusk single-token overlap does not crowd out primary workspace skills in scope='all'
// Minor #3: Conversation storage preserves up to 48 toolRuns & expanded loopMeta traces

import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentLoop, continueAgentLoop } from '../src/agent-loop.js';
import { executeReadTool, executeReadToolBatch, inferSkillsFromToolBatch } from '../src/read-tools.js';
import { extractSlashSkillIds, resolveAtMentions } from '../src/composer-mentions.js';
import {
  createEmptyStore,
  createConversation,
  upsertConversation,
  normalizeConversationStore,
  deserializeMessageFromStorage,
} from '../src/conversations.js';
import { HostAdapter } from '../src/host-adapter.js';
import { attachMockDuskBridge } from './helpers/mock-dusk-bridge.mjs';
import { bootBundle, createMemoryStorage, proposalBlock, tick } from './helpers/boot-bundle.mjs';

function toolBlock(calls) {
  return '```risuhelper-tool\n' + JSON.stringify(calls) + '\n```';
}

function planBlock(plan) {
  return '```risuhelper-plan\n' + JSON.stringify(plan) + '\n```';
}

function makeWorkspace({ withDusk = false, extraLore = [] } = {}) {
  const storage = createMemoryStorage();
  const db = {
    temperature: 80,
    maxContext: 16000,
    maxResponse: 2000,
    customCSS: '.box { color: red; }',
    enabledModules: ['mod-hud'],
    selectedPersona: 0,
    personas: [
      { name: '모험가 카엘', note: '길드장', personaPrompt: '용감한 모험가.' },
    ],
    modules: [
      {
        id: 'mod-hud',
        name: '상태창 HUD 모듈',
        namespace: 'status_hud',
        description: '호감도와 체력을 표시하는 모듈',
        lorebook: [
          { comment: 'HUD 규칙', key: '상태창', content: '호감도 수치를 표시한다.' },
        ],
        regex: [],
        trigger: [],
      },
    ],
    characters: [
      {
        chaId: 'char-0',
        name: '세라',
        nickname: '별빛 마법사',
        tags: ['판타지'],
        desc: '세라는 고대 마법 도서관의 수호자다.',
        systemPrompt: '신비롭고 차분하게 서술한다.',
        firstMessage: '도서관에 오신 것을 환영합니다.',
        alternateGreetings: [],
        globalLore: [
          { comment: '마법 체계', key: '마나,마법', content: '고대 마나는 별빛에서 비롯된다.' },
          { comment: '호감도 기준', key: '호감도', content: '호감도는 0에서 100까지 변한다.' },
          ...extraLore,
        ],
        customscript: [
          { comment: '말줄임 정리', in: '\\.\\.\\.', out: '…', type: 'editoutput', flag: 'g', ableFlag: true },
        ],
        triggerscript: [
          { comment: 'lua', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code: 'function onInput(id)\n  return true\nend' }] },
        ],
        chatPage: 0,
        chats: [
          {
            id: 'chat-0',
            name: '도서관 첫 만남',
            note: '겨울밤 도서관.',
            localLore: [],
            message: [{ role: 'user', data: '안녕' }],
            scriptstate: { $affection: '42' },
          },
        ],
      },
      {
        chaId: 'char-1',
        name: '에밀리아',
        nickname: '은빛 기사',
        tags: ['기사단'],
        desc: '왕국 제1기사단장 에밀리아.',
        globalLore: [],
        chatPage: 0,
        chats: [{ id: 'chat-1', name: '기사단', note: '', message: [] }],
      },
    ],
  };

  let duskBridge = null;
  if (withDusk) duskBridge = attachMockDuskBridge(storage);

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

test('Important #1 & #2 (Bundled E2E): continuation preserves applied cards & Undo, deduplicates re-emitted proposals, and preserves valid message on timeout/error', async () => {
  const storage = createMemoryStorage();
  const state = {
    character: {
      name: '세라',
      desc: '고대 마법 도서관의 수호자.',
      firstMessage: '어서 오세요.',
      alternateGreetings: [],
      globalLore: [
        { comment: '마법 체계', key: '마나', content: '원본 마법 체계 내용' },
        { comment: '호감도 기준', key: '호감도', content: '원본 호감도 내용' },
      ],
      customscript: [],
      triggerscript: [],
      chatPage: 0,
      chats: [{ id: 'c0', name: 'Chat 1', note: '', message: [] }],
    },
  };

  let replyPlan = [];
  const ui = await bootBundle({
    state,
    storage,
    runLLMModel: async () => {
      const next = replyPlan.shift();
      if (typeof next === 'function') return await next();
      return next ?? '기본 응답';
    },
  });

  // Set maxLlmCalls = 1 so an unresolved proposal error immediately surfaces the continue bar
  await ui.click('☰');
  await ui.click(/설정/);
  const maxCallSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'maxLlmCalls')[0];
  maxCallSel.value = '1';
  for (const fn of maxCallSel.listeners.get('change') || []) await fn({ target: maxCallSel });
  await tick(10);

  // Turn 1: emits 1 valid proposal (create_lorebook) + 1 invalid proposal (loreIndex 99 -> needs_repair continuation!)
  replyPlan = [
    '초기 답변: 새 로어북 추가 및 기존 로어북 수정을 제안합니다.\n' +
    proposalBlock({
      action: 'create_lorebook',
      title: '별빛 길드 규칙 추가',
      scope: 'character',
      comment: '별빛 길드',
      key: '길드,별빛',
      content: '별빛 길드의 규약 본문',
    }) + '\n' +
    proposalBlock({
      action: 'update_lorebook',
      title: '잘못된 인덱스 제안',
      scope: 'character',
      loreIndex: 99,
      content: '오류 유발',
    }),
  ];

  await ui.send('로어북 두 건 처리해 줘');
  assert.match(ui.bodyText(), /초기 답변: 새 로어북 추가 및 기존 로어북 수정을 제안합니다/);
  assert.match(ui.bodyText(), /이어서 오류 수정 \(\+2회\)/);

  // User applies Card #1 FIRST!
  await ui.click(/^적용$/);
  await tick(15);
  assert.equal(state.character.globalLore.length, 3);
  assert.equal(state.character.globalLore[2].comment, '별빛 길드');
  assert.match(ui.bodyText(), /되돌리기/, 'Undo button must appear for applied Card #1');

  // Important #2: Trigger a non-cancel failure (timeout/429) during continuation!
  replyPlan = [
    async () => { throw new Error('429 rate limit timeout'); },
  ];
  await ui.click(/이어서 오류 수정/);
  await tick(30);

  // Valid prior answer, applied card, Undo button, and continue button MUST all remain intact!
  const textAfterError = ui.bodyText();
  assert.match(textAfterError, /초기 답변: 새 로어북 추가 및 기존 로어북 수정을 제안합니다/, 'previous valid prose must not be wiped');
  assert.match(textAfterError, /되돌리기/, 'applied card Undo button must survive continuation error');
  assert.match(textAfterError, /이전 이어가기 실패: 429 rate limit timeout/, 'non-destructive warning must display');
  assert.match(textAfterError, /이어서 오류 수정 \(\+2회\)/, 'continue button must stay available for retry');

  // Verify persisted conversation did NOT save msg.error and preserved valid content
  const storedConv = JSON.parse(storage.data.risuhelper_conversations_v1);
  const lastStoredAssistant = storedConv.conversations[0].messages.filter(m => m.role === 'assistant').slice(-1)[0];
  assert.equal(lastStoredAssistant.error, undefined, 'persisted message must not have error set');
  assert.match(lastStoredAssistant.content, /초기 답변/);
  assert.equal(lastStoredAssistant.proposals.some(p => p.applied === true), true);

  // Important #1: Retry continuation -> model re-emits already-applied create_lorebook (with different title!) + fixed Card #2
  replyPlan = [
    '오류를 수정해 두 번째 로어북 제안을 완성했습니다.\n' +
    proposalBlock({
      action: 'create_lorebook',
      title: '별빛 길드 규칙 추가 (재제안)',
      scope: 'character',
      comment: '별빛 길드',
      key: '길드,별빛',
      content: '별빛 길드의 규약 본문',
    }) + '\n' +
    proposalBlock({
      action: 'update_lorebook',
      title: '호감도 기준 업데이트',
      scope: 'character',
      loreIndex: 1,
      edits: [{ before: '원본 호감도 내용', after: '개정된 호감도 내용' }],
    }),
  ];

  await ui.click(/이어서 오류 수정/);
  await tick(40);

  const textAfterRetry = ui.bodyText();
  assert.doesNotMatch(textAfterRetry, /이전 이어가기 실패/, 'continueError must clear after successful retry');
  assert.match(textAfterRetry, /되돌리기/, 'applied Card #1 and its Undo button must be preserved');

  // Only 1 unapplied "적용" button should exist (for Card #2); duplicate create_lorebook Card #1 must NOT be added again!
  const applyBtns = ui.findAll(n => n.tagName === 'BUTTON' && n.textContent.trim() === '적용');
  assert.equal(applyBtns.length, 1, 're-emitted duplicate of already-applied create_lorebook must be deduplicated');

  // Apply Card #2 -> updates lorebook #1
  await ui.click(/^적용$/);
  await tick(15);
  assert.equal(state.character.globalLore[1].content, '개정된 호감도 내용');
  assert.equal(state.character.globalLore.length, 3, 'create_lorebook was never duplicated');

  // Undo Card #1 -> still reverts the created lorebook cleanly!
  const undoBtns = ui.findAll(n => n.tagName === 'BUTTON' && n.textContent.trim() === '되돌리기');
  assert.ok(undoBtns.length >= 2, 'both applied cards should have Undo buttons');
  const undoPromise = Promise.all(
    [...(undoBtns[0].listeners.get('click') || [])].map(fn => fn({ stopPropagation() {}, preventDefault() {} }))
  );
  await tick(10);
  await ui.click(/예, 되돌립니다/);
  await undoPromise;
  await tick(15);
  assert.equal(state.character.globalLore.length, 2, 'Undo on preserved Card #1 cleanly removes created lorebook');
});

test('Important #3: late-started staged pipeline at call 6 or continuation call 7+ returns partial warning instead of fake completion', async () => {
  const { api, adapter } = makeWorkspace();
  const basePinnedCtx = { screen: 'chat', targetKind: 'general', freeTalk: true };
  const initialMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: '대규모 개편' }];

  // Case A: Plan emitted on call 6 when pipelineLimits.maxTotalCalls = 6
  {
    let n = 0;
    let confirmCalled = false;
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 6,
      pipelineLimits: { maxTotalCalls: 6 },
      confirmLargePlan: true,
      onConfirmPlan: async () => { confirmCalled = true; return true; },
      callModel: async () => {
        n++;
        if (n <= 5) {
          return toolBlock([{ tool: 'host_info', args: {} }]);
        }
        return planBlock({
          mode: 'batch_proposals',
          goal: '전체 로어북 일괄 수정',
          step2Tasks: [{ label: '분석', instruction: '로어북 분석' }],
          step3Tasks: [{ label: '작성', instruction: '제안 작성' }],
        });
      },
    });
    assert.equal(n, 6);
    assert.equal(confirmCalled, false, 'must not prompt confirmation when remaining budget is 0');
    assert.equal(res.pipeline.partial, true);
    assert.equal(res.pipeline.step2Executed, 0);
    assert.equal(res.pipeline.step3Executed, 0);
    assert.doesNotMatch(res.parsed.prose, /✅ 계획형 파이프라인 완료/);
    assert.match(res.parsed.prose, /계획형 파이프라인 중단|호출 상한/);
  }

  // Case B: Plan emitted during continuation when callsUsed already exceeds pipeline maxTotalCalls
  {
    let n = 0;
    const first = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 6,
      pipelineLimits: { maxTotalCalls: 6 },
      callModel: async () => {
        n++;
        return toolBlock([{ tool: 'list_items', args: { kind: n % 2 === 1 ? 'lorebook' : 'character' } }]);
      },
    });
    assert.equal(first.canContinue, true);
    assert.equal(first.callsUsed, 6);

    const resumed = await continueAgentLoop({
      api,
      adapter,
      continuation: first.continuation,
      extraCalls: 2,
      pipelineLimits: { maxTotalCalls: 6 },
      callModel: async () => planBlock({
        mode: 'batch_proposals',
        goal: '지연 계획 실행',
        step3Tasks: [{ label: '작성', instruction: '로어북 작성' }],
      }),
    });
    assert.equal(resumed.pipeline.partial, true);
    assert.equal(resumed.pipeline.step2Executed, 0);
    assert.equal(resumed.pipeline.step3Executed, 0);
    assert.doesNotMatch(resumed.parsed.prose, /✅ 계획형 파이프라인 완료/);
    assert.match(resumed.parsed.prose, /계획형 파이프라인 중단|호출 상한/);
  }

  // Case C: Plan emitted with only 1 call left where Step 2 dynamically produces step3Tasks -> 0 calls remain for Step 3 -> honest partial warning!
  {
    let n = 0;
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 6,
      pipelineLimits: { maxTotalCalls: 6 },
      confirmLargePlan: false,
      callModel: async () => {
        n++;
        if (n <= 4) return toolBlock([{ tool: 'host_info', args: {} }]);
        if (n === 5) {
          return planBlock({
            mode: 'batch_proposals',
            goal: '1회 남기고 동적 배치 계획 시작',
            step2Tasks: [{ label: '분석', instruction: '분석 수행' }],
            step3Tasks: [],
          });
        }
        return '<<<SUMMARY>>>분석 완료<<<END_SUMMARY>>>\n```risuhelper-step3\n{"step3Tasks":[{"label":"작성 1","instruction":"제안 작성"}]}\n```';
      },
    });
    assert.equal(res.pipeline.partial, true);
    assert.equal(res.pipeline.step2Executed, 1);
    assert.equal(res.pipeline.step3Executed, 0);
    assert.doesNotMatch(res.parsed.prose, /✅ 계획형 파이프라인 완료/);
    assert.match(res.parsed.prose, /계획형 파이프라인 부분 완료/);
  }
});

test('Important #4: @mentions and /slash directives resolve with Korean particles and trailing punctuation', async () => {
  const { adapter } = makeWorkspace();
  const caps = adapter.getCapabilities();

  assert.deepEqual(
    extractSlashSkillIds('/lorebook으로 정리하고 /scripts. 확인', caps),
    ['lorebook', 'scripts']
  );

  const res1 = await resolveAtMentions(
    '@desc를 고쳐줘 @로어북#1(마법_체계)을 요약해줘 @로어북#2(호감도_기준). @config의 온도를 봐줘',
    adapter,
    { maxTargets: 6 }
  );
  assert.equal(res1.mentions.length, 4);
  assert.ok(res1.mentions.some(m => m.kind === 'char_field' && m.meta.field === 'desc'));
  assert.ok(res1.mentions.some(m => m.kind === 'lorebook' && m.meta.loreIndex === 0));
  assert.ok(res1.mentions.some(m => m.kind === 'lorebook' && m.meta.loreIndex === 1));
  assert.ok(res1.mentions.some(m => m.kind === 'config'));

  const res2 = await resolveAtMentions(
    '@모듈:상태창에서 확인하고 @캐릭터:에밀리아의 설명과 @lua를 점검해 줘',
    adapter,
    { maxTargets: 6 }
  );
  assert.equal(res2.mentions.length, 3);
  assert.ok(res2.mentions.some(m => m.kind === 'module' && m.meta.moduleIndex === 0));
  assert.ok(res2.mentions.some(m => m.kind === 'character' && m.meta.targetCharIndex === 1));
  assert.ok(res2.mentions.some(m => m.kind === 'lua'));
});

test('Important #5: 2-Tier routing escalates even 0-tool plain Q&A to the main model (submodel & otherAx)', async () => {
  const { api, adapter } = makeWorkspace();
  const basePinnedCtx = { screen: 'chat', targetKind: 'general', freeTalk: true };
  const initialMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'temperature 설명해 줘' }];

  for (const discoveryMode of ['submodel', 'otherAx']) {
    const calledModes = [];
    const res = await runAgentLoop({
      api,
      adapter,
      initialMessages,
      pinnedCtx: basePinnedCtx,
      maxCalls: 3,
      modelOptions: { mode: 'model' },
      discoveryModelOptions: { mode: discoveryMode },
      callModel: async (_api, _msgs, opts) => {
        calledModes.push(opts.mode);
        if (opts.mode === discoveryMode) {
          return '보조 모델의 0-tool 초안 답변';
        }
        return '메인 모델이 최종 작성한 정확한 temperature 설명입니다.';
      },
    });
    assert.deepEqual(calledModes, [discoveryMode, 'model'], `${discoveryMode} must escalate 0-tool Q&A to main model`);
    assert.equal(res.twoTier.discoveryMode, discoveryMode);
    assert.equal(res.twoTier.finalMode, 'model');
    assert.equal(res.twoTier.discoveryCallsUsed, 1);
    assert.ok(res.steps.some(s => s.phase === 'two_tier_handoff'), 'must record two_tier_handoff step');
    assert.match(res.parsed.prose, /메인 모델이 최종 작성/);
  }
});

test('Important #6: turn-scoped _readCache deduplicates character catalog, modules, personas, and config reads across search_workspace calls', async () => {
  const { api, adapter } = makeWorkspace();
  const counts = { catalog: 0, modules: 0, personas: 0, config: 0 };

  const origCatalog = adapter.readCharacterCatalog.bind(adapter);
  const origModules = adapter.readModules.bind(adapter);
  const origPersonas = adapter.readPersonas.bind(adapter);
  const origConfig = adapter.readAllowedConfig.bind(adapter);

  adapter.readCharacterCatalog = async (...args) => { counts.catalog++; return origCatalog(...args); };
  adapter.readModules = async (...args) => { counts.modules++; return origModules(...args); };
  adapter.readPersonas = async (...args) => { counts.personas++; return origPersonas(...args); };
  adapter.readAllowedConfig = async (...args) => { counts.config++; return origConfig(...args); };

  let callNum = 0;
  const res = await runAgentLoop({
    api,
    adapter,
    initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '여러 키워드 검색' }],
    pinnedCtx: { screen: 'chat', targetKind: 'general', freeTalk: true },
    maxCalls: 4,
    callModel: async () => {
      callNum++;
      if (callNum === 1) {
        return toolBlock([
          { tool: 'search_workspace', args: { query: '호감도' } },
          { tool: 'search_workspace', args: { query: '마법' } },
          { tool: 'search_workspace', args: { query: '기사단' } },
          { tool: 'search_workspace', args: { query: '길드장' } },
        ]);
      }
      if (callNum === 2) {
        return toolBlock([
          { tool: 'search_workspace', args: { query: '상태창' } },
          { tool: 'search_workspace', args: { query: 'red' } },
        ]);
      }
      return '6건 검색 모두 완료했습니다.';
    },
  });

  assert.equal(res.toolRuns.length, 6);
  assert.equal(counts.catalog, 1, 'readCharacterCatalog must be cached once per turn');
  assert.equal(counts.modules, 1, 'readModules must be cached once per turn');
  assert.equal(counts.personas, 1, 'readPersonas must be cached once per turn');
  assert.equal(counts.config, 1, 'readAllowedConfig must be cached once per turn');
});

test('Important #7: @mention total budget and post-budget prompt reconciliation block full overwrite when mention text is truncated', async () => {
  // Part A: Unit check on resolveAtMentions maxTotalChars budget
  const { adapter, db } = makeWorkspace();
  const big1 = 'A'.repeat(10000);
  const big2 = 'B'.repeat(10000);
  db.characters[0].desc = big1;
  db.characters[0].globalLore[0].content = big2;

  const resolved = await resolveAtMentions('@desc @로어북#1(마법_체계)', adapter, {
    maxCharsPerTarget: 12000,
    maxTotalChars: 14000,
    maxTargets: 4,
  });
  assert.equal(resolved.mentions.length, 2);
  assert.equal(resolved.mentions[0].truncated, false);
  assert.equal(resolved.mentions[1].truncated, true);
  assert.ok(resolved.fieldsShownFull.includes('desc'));
  assert.equal(resolved.itemsShownFull.length, 0, 'budget-truncated lorebook mention must NOT unlock full overwrite');

  // Part B: Bundled E2E with maxRequestChars = 48000 and 4 huge mentions (>48K combined)
  const hugeLore1 = 'L1_HEAD\n' + '가'.repeat(11500) + '\nL1_TAIL';
  const hugeLore2 = 'L2_HEAD\n' + '나'.repeat(11500) + '\nL2_TAIL';
  const hugeLore3 = 'L3_HEAD\n' + '다'.repeat(11500) + '\nL3_TAIL';
  const hugeDesc = 'DESC_HEAD\n' + '라'.repeat(11500) + '\nDESC_TAIL';
  const storage = createMemoryStorage();
  const state = {
    character: {
      name: '세라',
      desc: hugeDesc,
      firstMessage: '안녕',
      alternateGreetings: [],
      globalLore: [
        { comment: '긴로어1', key: 'k1', content: hugeLore1 },
        { comment: '긴로어2', key: 'k2', content: hugeLore2 },
        { comment: '긴로어3', key: 'k3', content: hugeLore3 },
      ],
      customscript: [],
      triggerscript: [],
      chatPage: 0,
      chats: [{ id: 'c0', name: 'Chat 1', note: '', message: [] }],
    },
  };

  let sentSystem = '';
  const ui = await bootBundle({
    state,
    storage,
    runLLMModel: async (req) => {
      sentSystem = req.messages[0].content;
      // Model attempts full overwrite of hugeLore3 (which was truncated by budget!)
      return '전체 덮어쓰기 시도\n' + proposalBlock({
        action: 'update_lorebook',
        title: '긴로어3 전체 덮어쓰기',
        scope: 'character',
        loreIndex: 2,
        content: '짧은 새 본문',
      });
    },
  });

  // Set maxRequestChars = 48000 and maxLlmCalls = 1 so we inspect the initial preview directly
  await ui.click('☰');
  await ui.click(/설정/);
  const reqBudgetSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'maxRequestChars')[0];
  if (reqBudgetSel) {
    reqBudgetSel.value = '48000';
    for (const fn of reqBudgetSel.listeners.get('change') || []) await fn({ target: reqBudgetSel });
  }
  const maxCallSel = ui.findAll(n => n.tagName === 'SELECT' && n.getAttribute('data-setting') === 'maxLlmCalls')[0];
  maxCallSel.value = '1';
  for (const fn of maxCallSel.listeners.get('change') || []) await fn({ target: maxCallSel });
  await tick(10);

  await ui.send('@desc @로어북#1(긴로어1) @로어북#2(긴로어2) @로어북#3(긴로어3) 정리해 줘');
  assert.ok(!sentSystem.includes('L3_TAIL'), 'mention #4 must be truncated under 48K budget');
  assert.match(ui.bodyText(), /전체 덮어쓰기.*차단|원문이 잘려|edits/, 'full overwrite of truncated @mention must be blocked by guard');
  assert.equal(state.character.globalLore[2].content, hugeLore3, 'original hugeLore3 must remain untouched');
});

test('Minor #1: multi-token fallback ranks matches across ALL items before slicing to maxMatches', async () => {
  const fillerLore = [];
  for (let i = 0; i < 18; i++) {
    fillerLore.push({
      comment: `호감도 구간 ${i + 1}`,
      key: `호감도_${i}`,
      content: `여기는 호감도 단일 키워드만 있는 항목 ${i + 1}입니다.`,
    });
  }
  // Place the true 2-token match ("호감도" + "상태창", non-contiguous so exact phrase misses) AFTER 18 single-token items!
  fillerLore.push({
    comment: '진짜 핵심 규칙',
    key: '호감도,상태창',
    content: '호감도 수치를 계산하고 하단에 상태창을 표시하는 핵심 규칙입니다.',
  });

  const { adapter } = makeWorkspace({ extraLore: fillerLore });
  const res = await executeReadTool(adapter, {
    tool: 'search_workspace',
    args: { query: '호감도 상태창', scope: 'character', maxMatches: 15 },
  });
  assert.equal(res.ok, true);
  assert.equal(res.result.matchedByTokens, true);
  assert.equal(res.result.matches.length, 15);
  assert.match(res.result.matches[0].title, /진짜 핵심 규칙/, 'multi-token match past index 15 must rank #1');
});

test('Minor #2: Dusk single-token overlap does not crowd out primary auto-attached skills in scope=all, while explicit Dusk queries still match', async () => {
  const { adapter, duskBridge } = makeWorkspace({ withDusk: true });
  await adapter.refreshDuskCapability();

  // 1. Single-token overlap ("호감도 설정" -> only "설정" overlaps Dusk desc) must produce 0 Dusk hits!
  const batchSingleToken = await executeReadToolBatch(adapter, [
    { tool: 'search_workspace', args: { query: '호감도 설정' } },
  ]);
  const singleSearch = batchSingleToken.runs[0].result;
  assert.equal((singleSearch.matchedDuskMethods || []).length, 0, 'single-token overlap must not trigger noisy Dusk hits');
  const inferredSingle = inferSkillsFromToolBatch(batchSingleToken, adapter.getCapabilities());
  assert.ok(!inferredSingle.includes('dusk_interop'), 'dusk_interop must not be attached on single-token overlap');

  // 2. Non-explicit generic query ("로어북 설정") must prioritize primary skills without crowding from dusk_interop
  const batchGeneric = await executeReadToolBatch(adapter, [
    { tool: 'search_workspace', args: { query: '로어북 설정' } },
  ]);
  const inferredGeneric = inferSkillsFromToolBatch(batchGeneric, adapter.getCapabilities());
  assert.ok(inferredGeneric.includes('lorebook'), 'primary lorebook skill must be inferred');
  assert.ok(!inferredGeneric.includes('dusk_interop'), 'dusk_interop must not crowd out primary skills on non-explicit query');

  // 3. Explicit Dusk query ("memory.people") MUST still match Dusk methods & infer dusk_interop!
  const batchExplicit = await executeReadToolBatch(adapter, [
    { tool: 'search_workspace', args: { query: 'memory.people' } },
  ]);
  assert.ok((batchExplicit.runs[0].result.matchedDuskMethods || []).some(m => m.name === 'memory.people'));
  const inferredExplicit = inferSkillsFromToolBatch(batchExplicit, adapter.getCapabilities());
  assert.ok(inferredExplicit.includes('dusk_interop'));

  duskBridge?.unmount?.();
});

test('Minor #3: serializeMessageForStorage preserves up to 48 toolRuns and expanded loopMeta traces', () => {
  let store = createEmptyStore();
  const conv = createConversation({ title: '긴 탐색 기록' });
  const toolRuns = Array.from({ length: 32 }, (_, i) => ({
    callNumber: Math.floor(i / 6) + 1,
    tool: 'search_workspace',
    ok: true,
    summary: `검색 #${i + 1}`,
  }));
  const repairHistory = Array.from({ length: 10 }, (_, i) => ({
    callNumber: i + 1,
    errorCount: 1,
    summary: `수정 #${i + 1}`,
  }));
  const loadedSkillIds = Array.from({ length: 14 }, (_, i) => `skill_${i}`);
  const autoAttachedSkillIds = Array.from({ length: 12 }, (_, i) => `auto_${i}`);

  conv.messages = [
    { role: 'user', content: '깊게 찾아줘' },
    {
      role: 'assistant',
      content: '완료했습니다.',
      rawText: '완료했습니다.',
      loopMeta: {
        callsUsed: 8,
        maxCalls: 8,
        totalPromptChars: 42000,
        repairedCount: 2,
        toolRuns,
        repairHistory,
        budgetTrimmedNotes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'],
        loadedSkillIds,
        autoAttachedSkillIds,
      },
    },
  ];

  store = upsertConversation(store, conv);
  const roundTripped = normalizeConversationStore(JSON.parse(JSON.stringify(store)));
  const restoredMsg = deserializeMessageFromStorage(roundTripped.conversations[0].messages[1], () => 'c1');

  assert.equal(restoredMsg.loopMeta.toolRuns.length, 32, '32 toolRuns must survive storage round-trip without 20-cap truncation');
  assert.equal(restoredMsg.loopMeta.repairHistory.length, 10);
  assert.equal(restoredMsg.loopMeta.budgetTrimmedNotes.length, 7);
  assert.equal(restoredMsg.loopMeta.loadedSkillIds.length, 14);
  assert.equal(restoredMsg.loopMeta.autoAttachedSkillIds.length, 12);
});
