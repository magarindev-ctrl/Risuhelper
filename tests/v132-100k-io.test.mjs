// Tests for v1.3.2 100,000-character single-request & 100,000-character response support:
// 1. 100,000-char Korean prompt & 100,000-char text attachment pass verbatim under default 120K request budget
// 2. 4 MiB stream/response limit & idle-reset streaming timeout support 100,000+ Korean chars (>1 MiB UTF-8)
// 3. O(N) Markdown renderer handles 100,000-char prose + huge code blocks rapidly without freezing
// 4. Conversation storage persists full 100,000-char prompts & 100,000-char replies verbatim without clipping
// 5. Bundled dist/risuhelper.js E2E: 100,001-char guard, 100,000-char send, & "이어서 출력" to 100,000 chars

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_USER_INPUT_CHARS,
  MAX_ASSISTANT_RESPONSE_CHARS,
  DEFAULT_MAX_CONTENT_CHARS,
  DEFAULT_MAX_REQUEST_CHARS,
  MAX_CONTENT_CHAR_OPTIONS,
  MAX_REQUEST_CHAR_OPTIONS,
} from '../src/version.js';
import {
  MAX_RESPONSE_BYTES,
  readModelResponse,
  buildConversationMessages,
  shouldIncludeGhostwriteContext,
  enforceRequestCharBudget,
  parseAssistantReply,
} from '../src/llm.js';
import { selectSkills, wantsCharacterCatalog } from '../src/skills.js';
import { extractSlashSkillIds, detectActiveMentionTrigger } from '../src/composer-mentions.js';
import { mentionedChatIndex } from '../src/chat-transfer.js';
import { formatAttachmentsForPrompt } from '../src/attachments.js';
import { renderMarkdown } from '../src/markdown.js';
import {
  MAX_CONVERSATION_STORAGE_BYTES,
  MAX_PERSISTED_MSG_CHARS,
  createEmptyStore,
  createConversation,
  upsertConversation,
  exportConversationStore,
  normalizeConversationStore,
  deserializeMessageFromStorage,
  buildCompactionPromptMessages,
} from '../src/conversations.js';
import { bootBundle, createMemoryStorage, tick } from './helpers/boot-bundle.mjs';

function makeTinyDomDoc() {
  const mkNode = (tag, text = '') => {
    const node = {
      tagName: tag ? tag.toUpperCase() : '#text',
      className: '',
      textContent: text,
      children: [],
      attrs: {},
      style: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      appendChild(child) {
        if (child) this.children.push(child);
        return child;
      },
      addEventListener() {},
    };
    return node;
  };
  return {
    createElement: (tag) => mkNode(tag),
    createTextNode: (t) => mkNode(null, String(t)),
  };
}

function collectText(node) {
  if (!node) return '';
  if (!node.children || node.children.length === 0) return String(node.textContent || '');
  return node.children.map(collectText).join('');
}

test('100K I/O constants, 100,000-char request & attachment verbatim pass-through, and >1 MiB UTF-8 streaming response', async () => {
  assert.equal(MAX_USER_INPUT_CHARS, 100000);
  assert.equal(MAX_ASSISTANT_RESPONSE_CHARS, 100000);
  assert.equal(DEFAULT_MAX_CONTENT_CHARS, 100000);
  assert.equal(DEFAULT_MAX_REQUEST_CHARS, 120000);
  assert.ok(MAX_CONTENT_CHAR_OPTIONS.includes(100000));
  assert.ok(MAX_CONTENT_CHAR_OPTIONS.includes(120000), 'legacy 120,000 option remains supported');
  assert.ok(MAX_REQUEST_CHAR_OPTIONS.includes(120000));
  assert.equal(MAX_RESPONSE_BYTES, 4 * 1024 * 1024);

  // 1. Exact 100,000-char Korean user prompt passes verbatim under DEFAULT_MAX_REQUEST_CHARS (120,000)
  const prompt100k = '가'.repeat(99988) + 'END_OF_100K!';
  assert.equal(prompt100k.length, 100000);
  const msgs = buildConversationMessages({
    context: { screen: 'chat', targetKind: 'general', freeTalk: true },
    snapshot: { label: '자유대화', content: '', target: { targetKind: 'general' } },
    extraContext: {},
    history: [],
    userInput: prompt100k,
  });
  const sentUser = msgs[msgs.length - 1].content;
  assert.equal(sentUser.length, 100000);
  assert.ok(sentUser.endsWith('END_OF_100K!'));

  // 2. 100,000-char text attachment formats inline verbatim without 24K/60K clipping
  const file100k = 'A'.repeat(99990) + 'TAIL_100K!';
  const formattedAtt = formatAttachmentsForPrompt([
    { kind: 'text', name: 'big_lore.txt', chars: 100000, originalChars: 100000, lines: 1, content: file100k },
  ]);
  assert.ok(formattedAtt.includes('TAIL_100K!'), '100,000-char attached text file must not be clipped at 24K/60K');

  // 3. Streaming response > 1.2 MiB UTF-8 (e.g. 420,000 Korean bytes / 140,000+ Korean chars = ~1.26 MiB) succeeds & touches idle activity!
  const encoder = new TextEncoder();
  const chunkText = '한'.repeat(10000); // 30,000 UTF-8 bytes per chunk
  const totalChunks = 42; // 420,000 Korean chars = 1,260,000 bytes (> old 1 MiB limit, < new 4 MiB limit)
  let sentIdx = 0;
  const fakeStream = {
    getReader() {
      return {
        async read() {
          if (sentIdx >= totalChunks) return { done: true, value: undefined };
          sentIdx++;
          return { done: false, value: encoder.encode(chunkText) };
        },
        cancel() {},
      };
    },
  };
  let activityTouches = 0;
  const fullReply = await readModelResponse(
    { type: 'streaming', result: fakeStream },
    { _touchActivity: () => { activityTouches++; } }
  );
  assert.equal(fullReply.length, 420000);
  assert.equal(activityTouches, totalChunks, 'idle activity timer must reset on every streamed chunk');
});

test('O(N) Markdown renderer handles a 100,000-char document + 30,000-char code block swiftly without freezing', () => {
  const doc = makeTinyDomDoc();
  const root = doc.createElement('div');
  const para = '이것은 **굵은 글씨**와 `인라인코드`와 {{getvar::hp}}가 포함된 긴 문단입니다. '.repeat(1400);
  const bigCode = '```lua\n' + 'local x = 1 -- line\n'.repeat(1500) + '```';
  const md = `# 대용량 응답 테스트\n\n${para}\n\n${bigCode}\n\n끝마커_100K`;
  assert.ok(md.length >= 100000, `markdown fixture should be >=100K chars (got ${md.length})`);

  const t0 = Date.now();
  renderMarkdown(doc, root, md);
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 1500, `100K markdown render must stay fast (took ${elapsedMs}ms)`);
  const renderedText = collectText(root);
  assert.ok(renderedText.includes('끝마커_100K'), 'end of 100K markdown must render intact');
});

test('Conversation storage persists full 100,000-char user prompts & 100,000-char assistant replies verbatim without clipping', () => {
  assert.ok(MAX_CONVERSATION_STORAGE_BYTES >= 4000000);
  assert.ok(MAX_PERSISTED_MSG_CHARS >= 100000);

  const user100k = '질'.repeat(99990) + 'USER_TAIL!';
  const reply100k = '답'.repeat(99990) + 'ASST_TAIL!';
  let store = createEmptyStore();
  const conv = createConversation({
    title: '10만 글자 테스트',
    messages: [
      { role: 'user', content: user100k, rawText: user100k },
      { role: 'assistant', content: reply100k, rawText: reply100k },
    ],
  });
  store = upsertConversation(store, conv);
  const exportedJson = exportConversationStore(store);
  const parsedRaw = JSON.parse(exportedJson);
  // Deduplication check: identical rawText is omitted so storage footprint is halved
  assert.equal(parsedRaw.conversations[0].messages[0].rawText, undefined);
  assert.equal(parsedRaw.conversations[0].messages[1].rawText, undefined);

  const restored = normalizeConversationStore(parsedRaw);
  const uRestored = deserializeMessageFromStorage(restored.conversations[0].messages[0], () => 'c1');
  const aRestored = deserializeMessageFromStorage(restored.conversations[0].messages[1], () => 'c2');
  assert.equal(uRestored.content.length, 100000);
  assert.ok(uRestored.content.endsWith('USER_TAIL!'));
  assert.equal(aRestored.content.length, 100000);
  assert.equal(aRestored.rawText.length, 100000);
  assert.ok(aRestored.content.endsWith('ASST_TAIL!'));
});

test('Bundled dist/risuhelper.js E2E: blocks >100,000 chars, sends exact 100,000 chars, and continues output to 100,000 chars in the same bubble', async () => {
  const storage = createMemoryStorage();
  const receivedPrompts = [];
  let replyPlan = [];

  const ui = await bootBundle({
    storage,
    runLLMModel: async (req) => {
      receivedPrompts.push(req.messages.map(m => ({ role: m.role, len: String(m.content || '').length, content: String(m.content || '') })));
      const next = replyPlan.shift();
      if (typeof next === 'function') return await next();
      return next ?? '';
    },
  });

  try {
    // 1. >100,000 chars is blocked cleanly with toast & 0 LLM calls
    await ui.send('초'.repeat(100001));
    assert.equal(receivedPrompts.length, 0, 'requests > 100,000 chars must be blocked before calling runLLMModel');
    assert.match(ui.bodyText(), /최대 100,000자/);

    // 2. Exact 100,000-char request sends verbatim & receives 50,000-char first part
    const exact100kPrompt = '요'.repeat(99990) + 'REQ_100K!!';
    const part1 = '첫'.repeat(49990) + 'PART1_END!';
    const part2 = '둘'.repeat(49990) + 'PART2_END!';
    replyPlan = [part1];

    await ui.send(exact100kPrompt);
    assert.equal(receivedPrompts.length, 1);
    const lastUserInCall1 = receivedPrompts[0][receivedPrompts[0].length - 1];
    assert.equal(lastUserInCall1.len, 100000);
    assert.ok(lastUserInCall1.content.endsWith('REQ_100K!!'));

    // "이어서 출력" button must be visible on the 50,000-char assistant bubble
    const contBtnsBefore = ui.findAll(n => n.tagName === 'BUTTON' && n.textContent.trim() === '이어서 출력');
    assert.equal(contBtnsBefore.length, 1, '"이어서 출력" button must appear when response < 100,000 chars');

    // 3. Failure during "이어서 출력" preserves the 50,000-char prior answer intact!
    replyPlan = [async () => { throw new Error('temporary network drop'); }];
    await ui.click(/^이어서 출력$/);
    await tick(30);
    assert.ok(ui.bodyText().includes('PART1_END!'), 'prior 50K answer must remain intact after continuation error');

    // 4. Successful "이어서 출력" appends part2 into the SAME bubble (total 100,000 chars!) and hides button at 100K cap
    replyPlan = [part2];
    await ui.click(/^이어서 출력$/);
    await tick(40);
    assert.equal(receivedPrompts.length, 3);
    const contPromptTail = receivedPrompts[2][receivedPrompts[2].length - 2].content;
    assert.ok(contPromptTail.includes('PART1_END!'), 'continuation prompt must include tail of part1');
    assert.ok(ui.bodyText().includes('PART1_END!'));
    assert.ok(ui.bodyText().includes('PART2_END!'));

    const contBtnsAfter = ui.findAll(n => n.tagName === 'BUTTON' && n.textContent.trim() === '이어서 출력');
    assert.equal(contBtnsAfter.length, 0, '"이어서 출력" button hides once bubble reaches 100,000 chars');

    // 5. Persisted storage keeps both 100,000-char user prompt and 100,000-char combined assistant reply verbatim!
    const savedStore = JSON.parse(storage.data.risuhelper_conversations_v1);
    const savedMsgs = savedStore.conversations[0].messages;
    assert.equal(savedMsgs[0].content.length, 100000);
    assert.equal(savedMsgs[1].content.length, 100000);
    assert.ok(savedMsgs[1].content.endsWith('PART2_END!'));
  } finally {
    await ui.unload();
  }
});

test('100,000-char pathological inputs stay strictly linear O(N) (<300ms each) with zero regex backtracking hangs', () => {
  const doc = makeTinyDomDoc();
  const chats = [
    { index: 0, name: '채팅 1', current: true },
    { index: 1, name: '채팅 2', current: false },
  ];
  const cases = [
    ['wantsCharacterCatalog(korean_100k)', () => wantsCharacterCatalog('가'.repeat(100000))],
    ['wantsCharacterCatalog(korean_suffix_100k)', () => wantsCharacterCatalog('가'.repeat(99990) + '캐릭터에서')],
    ['selectSkills(korean_100k)', () => selectSkills({ context: { screen: 'chat', freeTalk: true }, userInput: '가'.repeat(100000) })],
    ['selectSkills(digits_beon_100k)', () => selectSkills({ context: { screen: 'chat', freeTalk: true }, userInput: '1'.repeat(99999) + '번' })],
    ['mentionedChatIndex(digits_beon_100k)', () => mentionedChatIndex('1'.repeat(99999) + '번', chats)],
    ['shouldIncludeGhostwriteContext(lore_100k)', () => shouldIncludeGhostwriteContext('로어북'.repeat(33333))],
    ['shouldIncludeGhostwriteContext(lore_nl_100k)', () => shouldIncludeGhostwriteContext('로어북'.repeat(33333) + '\n설명')],
    ['extractSlashSkillIds(20k_slash_tokens)', () => extractSlashSkillIds('/foo '.repeat(20000))],
    ['detectActiveMentionTrigger(100k_cursor)', () => detectActiveMentionTrigger('가'.repeat(99995) + ' @desc', 100001)],
    ['enforceRequestCharBudget(ticks_100k)', () => enforceRequestCharBudget([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '```'.repeat(33333) },
      { role: 'user', content: 'hi' },
    ], 8000)],
    ['buildCompactionPromptMessages(ticks_100k)', () => buildCompactionPromptMessages({
      messagesToCompact: [{ role: 'user', content: '```'.repeat(33333) }],
    })],
    ['parseAssistantReply(100k_plain)', () => parseAssistantReply('답'.repeat(100000))],
    ['renderMarkdown(unclosed_brackets_100k)', () => renderMarkdown(doc, doc.createElement('div'), '[a'.repeat(49998) + ']()')],
    ['renderMarkdown(unclosed_link_paren_100k)', () => renderMarkdown(doc, doc.createElement('div'), '[a]('.repeat(25000))],
    ['renderMarkdown(unclosed_backticks_100k)', () => renderMarkdown(doc, doc.createElement('div'), '`'.repeat(100000))],
  ];

  for (const [label, fn] of cases) {
    const t0 = Date.now();
    fn();
    const dt = Date.now() - t0;
    assert.ok(dt < 300, `${label} must stay strictly O(N) (<300ms, took ${dt}ms)`);
  }
});

