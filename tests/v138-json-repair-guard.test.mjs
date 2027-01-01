import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseJsonTolerant,
  parseAssistantReply,
  buildConversationMessages,
  buildAutoRepairFollowUpMessage,
} from '../src/llm.js';
import {
  runAgentLoop,
  continueAgentLoop,
} from '../src/agent-loop.js';
import { bootBundle } from './helpers/boot-bundle.mjs';

const FENCE = '```';
const block = (body, kind = 'proposal') => `${FENCE}risuhelper-${kind}\n${body}\n${FENCE}`;

function makeMockAdapter() {
  return {
    getCapabilities: () => ({}),
    async previewProposal(prop) {
      if (prop.action === 'replace_text') {
        return { ok: true, summary: '미리보기 OK', before: 'old', after: prop.content };
      }
      return { ok: false, error: '미리보기 실패' };
    },
  };
}

test('proposal JSON recovery escapes raw LF/CR/TAB and control chars inside string literals without false positives', () => {
  const sample = {
    action: 'create_chat',
    title: '이전 채팅 요약 이사',
    name: '2부 여정',
    fmIndex: -1,
    switchToNewChat: true,
    importFromChatIndex: 'current',
    importItems: ['variables', 'authorNote', 'localLore', 'persona', 'modules', 'greeting'],
    summaryLorebook: {
      comment: '이전 채팅 요약',
      content: '둘은 첫 기차를 타고 해질 무렵 항구에 도착했다.\n다음 날\t다시 출발했다.',
      alwaysActive: true,
    },
  };
  const validJson = JSON.stringify(sample, null, 2);

  // 1. Raw LF + TAB inside nested string literal (same pattern as reported line 18 column 44 failure)
  const rawControlJson = validJson.replace('\\n', '\n').replace('\\t', '\t');
  const parsed = parseAssistantReply(`요약을 준비했습니다.\n${block(rawControlJson)}`);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.proposals.length, 1);
  assert.deepEqual(parsed.proposals[0], sample);

  // 2. Raw LF + trailing comma + escaped quote & backslash sequences stay intact
  const combo = `{
  "action": "replace_text",
  "title": "줄바꿈과 \\"따옴표\\" 및 백슬래시 \\\\",
  "content": "첫 줄
둘째 줄\t탭\u000b수직탭",
}`;
  const parsedCombo = parseAssistantReply(block(combo));
  assert.equal(parsedCombo.errors.length, 0);
  assert.equal(parsedCombo.proposals[0].title, '줄바꿈과 "따옴표" 및 백슬래시 \\');
  assert.equal(parsedCombo.proposals[0].content, '첫 줄\n둘째 줄\t탭\u000b수직탭');

  // 3. Trailing comma repair NEVER mutates `,}` or `,]` inside string literals (e.g. regex quantifiers `[ ]{2,}`)
  const regexWithRawLfAndTrailingComma = `{
  "action": "upsert_regex",
  "title": "연속 공백 줄바꿈",
  "scope": "character",
  "comment": "연속 공백",
  "type": "editdisplay",
  "in": "[ ]{2,}",
  "out": "<br>
<br>",
  "flag": "g",
}`;
  const parsedRegex = parseAssistantReply(block(regexWithRawLfAndTrailingComma));
  assert.equal(parsedRegex.errors.length, 0);
  assert.equal(parsedRegex.proposals[0].in, '[ ]{2,}');
  assert.equal(parsedRegex.proposals[0].out, '<br>\n<br>');
  assert.deepEqual(parseJsonTolerant('{"pattern":"[ ]{2,}","arr":"[1,]",}'), {
    pattern: '[ ]{2,}',
    arr: '[1,]',
  });

  // 4. Raw control character in header before <<<CONTENT>>> delimiter is also recovered
  const headerWithRawLf = `{"action":"replace_text","title":"첫 줄\n둘째 줄"}\n<<<CONTENT>>>\n본문 원문\n<<<END>>>`;
  const parsedDelim = parseAssistantReply(block(headerWithRawLf));
  assert.equal(parsedDelim.errors.length, 0);
  assert.equal(parsedDelim.proposals[0].title, '첫 줄\n둘째 줄');
  assert.equal(parsedDelim.proposals[0].content, '본문 원문');

  // 4. Malformed JSON with broken quotes must still fail (no false positive recovery)
  const brokenQuotes = '{"action":"replace_text","title":"t","content":"hello\n"world"}';
  const parsedBroken = parseAssistantReply(block(brokenQuotes));
  assert.equal(parsedBroken.proposals.length, 0);
  assert.equal(parsedBroken.errors.length, 1);
  assert.match(parsedBroken.errors[0].error, /제안 블록 파싱 오류:/);

  // 5. Strict scope: default parseJsonTolerant and plan blocks keep rejecting raw control chars;
  //    tool blocks recover raw LF/TAB inside strings while still rejecting broken quotes.
  assert.throws(() => parseJsonTolerant(rawControlJson));
  const planWithRawLf = parseAssistantReply(block('{"mode":"batch_proposals","goal":"a\nb"}', 'plan'));
  assert.equal(planWithRawLf.plan, null);
  assert.equal(planWithRawLf.planErrors.length, 1);
  const toolWithRawLf = parseAssistantReply(block('{"tool":"read_chat","args":{"query":"a\nb"}}', 'tool'));
  assert.equal(toolWithRawLf.toolCalls.length, 1);
  assert.equal(toolWithRawLf.toolErrors.length, 0);
  assert.equal(toolWithRawLf.toolCalls[0].args.query, 'a\nb');
  const toolWithBrokenQuotes = parseAssistantReply(block('{"tool":"read_chat","args":{"query":"a\n"b"}}', 'tool'));
  assert.equal(toolWithBrokenQuotes.toolCalls.length, 0);
  assert.equal(toolWithBrokenQuotes.toolErrors.length, 1);
});

test('auto-repair prompt tailors JSON escaping guidance and omits unrelated before-match advice on pure parse errors', () => {
  const parseMsg = buildAutoRepairFollowUpMessage({
    parseErrors: [{ raw: '{"action":', error: '제안 블록 파싱 오류: JSON.parse: bad control character in string literal' }],
    failedProposals: [],
    callNumber: 5,
    maxCalls: 6,
  });
  assert.match(parseMsg, /JSON 형식 교정 안내/);
  assert.match(parseMsg, /\\n/);
  assert.match(parseMsg, /\\t/);
  assert.doesNotMatch(parseMsg, /부분 편집 `before` 문자열/);

  const previewMsg = buildAutoRepairFollowUpMessage({
    parseErrors: [],
    failedProposals: [{ proposal: { action: 'patch_text', title: '부분 수정' }, preview: { error: '원문에서 before를 찾지 못했습니다.' } }],
    callNumber: 2,
    maxCalls: 6,
  });
  assert.doesNotMatch(previewMsg, /JSON 형식 교정 안내/);
  assert.match(previewMsg, /부분 편집 `before` 문자열/);

  const sysMsgs = buildConversationMessages({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    snapshot: { content: '', target: { targetKind: 'general' } },
    history: [],
    userInput: '요약해 줘',
  });
  assert.match(sysMsgs[0].content, /문자열 내 줄바꿈·탭은 `\\n`·`\\t`로 이스케이프/);
});

test('agent loop no-progress guard stops on identical failing parse blocks even when prose changes, at cap, and across continueAgentLoop', async () => {
  const adapter = makeMockAdapter();
  const baseArgs = {
    api: {},
    adapter,
    initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '고쳐줘' }],
    pinnedCtx: { targetKind: 'char_field' },
  };
  const brokenBlockA = '{"action":"replace_text","content":"broken"extra"}';
  const brokenBlockB = '{"action":"replace_text","content":"still-broken"extra2"}';

  // 1. Prose changes between retries, but exact same failing proposal block repeats -> stop on call 2
  {
    let n = 0;
    const res = await runAgentLoop({
      ...baseArgs,
      maxCalls: 6,
      callModel: async () => {
        n++;
        const prose = n === 1 ? '제안합니다.' : '죄송합니다. 수정해서 다시 작성했습니다.';
        return `${prose}\n${block(brokenBlockA)}`;
      },
    });
    assert.equal(res.callsUsed, 2);
    assert.equal(res.repairedCount, 1);
    assert.equal(res.canContinue, false);
    assert.equal(res.steps.at(-1).phase, 'final_no_progress');
  }

  // 2. Different failing block on retry is treated as genuine repair attempt (no false positive stop)
  {
    let n = 0;
    const res = await runAgentLoop({
      ...baseArgs,
      maxCalls: 3,
      callModel: async () => {
        n++;
        if (n === 1) return `1차\n${block(brokenBlockA)}`;
        if (n === 2) return `2차\n${block(brokenBlockB)}`;
        return `3차 수정 완료\n${block(JSON.stringify({ action: 'replace_text', title: '완료', content: '정상 본문' }))}`;
      },
    });
    assert.equal(res.callsUsed, 3);
    assert.equal(res.repairedCount, 2);
    assert.equal(res.parsed.proposals.length, 1);
    assert.equal(res.canContinue, false);
  }

  // 3. Budget cap (maxCalls=2) with repeated failing block on call 2 -> stop with canContinue=false
  {
    let n = 0;
    const res = await runAgentLoop({
      ...baseArgs,
      maxCalls: 2,
      callModel: async () => {
        n++;
        return `시도 ${n}\n${block(brokenBlockA)}`;
      },
    });
    assert.equal(res.callsUsed, 2);
    assert.equal(res.canContinue, false);
    assert.equal(res.steps.at(-1).phase, 'final_no_progress');
  }

  // 4. Across continueAgentLoop: label stays unified ("파싱 실패:") and repeated block stops on first resumed call
  {
    const first = await runAgentLoop({
      ...baseArgs,
      maxCalls: 1,
      callModel: async () => `초기 시도\n${block(brokenBlockA)}`,
    });
    assert.equal(first.canContinue, true);
    assert.equal(first.continueReason, 'needs_repair');

    let resumedCalls = 0;
    const resumed = await continueAgentLoop({
      api: {},
      adapter,
      continuation: first.continuation,
      extraCalls: 2,
      callModel: async () => {
        resumedCalls++;
        return `이어가기 시도 ${resumedCalls}\n${block(brokenBlockA)}`;
      },
    });
    assert.equal(resumedCalls, 1, 'should stop immediately on repeated failing block instead of burning full +2 budget');
    assert.equal(resumed.callsUsed, 2);
    assert.equal(resumed.canContinue, false);
    assert.equal(resumed.steps.at(-1).phase, 'final_no_progress');
    assert.equal(resumed.repairHistory.length, 1);
    assert.match(resumed.repairHistory[0].reasons[0], /^파싱 실패: 제안 블록 파싱 오류:/);
    assert.doesNotMatch(resumed.repairHistory[0].reasons[0], /파싱\/도구 오류:/);
  }
});

test('built bundle recovers reported read_chat x3 + multiline JSON proposal on Call 4 without looping', async () => {
  const sample = {
    action: 'create_chat',
    title: '이전 채팅 요약 이사',
    name: '2부 여정',
    fmIndex: -1,
    switchToNewChat: true,
    importFromChatIndex: 'current',
    importItems: ['variables', 'authorNote', 'localLore', 'persona', 'modules', 'greeting'],
    summaryLorebook: {
      comment: '이전 채팅 요약',
      content: '둘은 첫 기차를 타고 해질 무렵 항구에 도착했다.\n다음 날 다시 출발했다.',
      alwaysActive: true,
    },
  };
  const rawMultilineJson = JSON.stringify(sample, null, 2).replace('\\n', '\n');

  const state = {
    character: {
      type: 'character',
      chaId: 'sample-char',
      name: '예시',
      desc: '',
      firstMessage: '첫 장',
      alternateGreetings: [],
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [
        {
          id: 'chat1',
          name: '1부',
          note: '',
          fmIndex: -1,
          scriptstate: {},
          localLore: [],
          message: [
            { role: 'user', data: '첫 기차를 타자.\n좋은 생각이지?' },
            { role: 'char', data: '그래.\t출발하자.' },
            { role: 'user', data: '항구에 도착했어.' },
          ],
        },
      ],
      chatPage: 0,
    },
  };

  let calls = 0;
  const ui = await bootBundle({
    state,
    runLLMModel: async () => {
      calls++;
      if (calls <= 3) {
        return block(JSON.stringify({ tool: 'read_chat', args: { from: calls - 1, to: calls } }), 'tool');
      }
      return `채팅 요약을 정리해 새 채팅으로 이사하는 제안을 만들었습니다.\n${block(rawMultilineJson)}`;
    },
  });

  try {
    await ui.send('이 채팅 내용을 요약해서 새 채팅으로 이사해 줘');
    const body = ui.bodyText();
    assert.equal(calls, 4, 'should parse recovered JSON immediately on Call 4 with zero repair retries');
    assert.doesNotMatch(body, /제안 블록 파싱 실패/);
    assert.doesNotMatch(body, /이전 제안 거부 후 재응답/);
    assert.match(body, /이전 채팅 요약 이사/);
    assert.match(body, /적용/);
  } finally {
    await ui.unload();
  }
});
