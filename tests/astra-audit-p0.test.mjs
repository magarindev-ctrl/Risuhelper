import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { bootBundle, createMemoryStorage, proposalBlock } from './helpers/boot-bundle.mjs';
import { createMockDocument } from './helpers/mock-document.mjs';
import { RisuHelperApp } from '../src/ui.js';
import {
  executeReadTool,
  executeReadToolBatch,
  mergeReadItemPins,
  applyLoreReadPins,
  createReadTrackingState,
  applyReadBatchToTrackingState,
  inferReadToolBindingScope,
  inferReadToolBindingChecks,
} from '../src/read-tools.js';
import { diffValues, revertOps, deepEqual, canonicalSerializeValue, cloneDeep } from '../src/undo-journal.js';
import { parseAssistantReply, validateProposal } from '../src/llm.js';
import { runStagedPipeline } from '../src/staged-pipeline.js';
import { runAgentLoop, continueAgentLoop } from '../src/agent-loop.js';
import { newPresetState } from '../src/preset-engine.js';
import { normalizePreset } from '../src/preset-format.js';
import {
  createEmptyStore,
  createConversation,
  upsertConversation,
  togglePinConversation,
  normalizeConversationStore,
  serializeMessageForStorage,
  deserializeMessageFromStorage,
} from '../src/conversations.js';

function makeBaseState() {
  return {
    character: {
      name: 'Alpha',
      chaId: 'char-a',
      desc: 'ORIGINAL_DESC_A',
      globalLore: [
        { id: 'lore-a', comment: 'Lore A', key: 'alpha', content: 'LORE_CONTENT_A' },
        { id: 'lore-b', comment: 'Lore B', key: 'beta', content: 'LORE_CONTENT_B' },
      ],
      chatPage: 0,
      chats: [
        { id: 'chat-a', name: 'Chat A', note: 'NOTE_A', message: [] },
        { id: 'chat-b', name: 'Chat B', note: 'NOTE_B', message: [] },
      ],
    },
    charIndex: 0,
    chatIndex: 0,
  };
}

test('H-04: budget-trimmed target content flags contentTruncated and blocks full overwrite', async () => {
  const state = makeBaseState();
  const field = 'FIELD-START-' + 'y'.repeat(9400) + '-FIELD-END';
  state.character.desc = field;

  const storage = createMemoryStorage({
    risuhelper_state_v1: JSON.stringify({ maxRequestChars: 48000 }),
  });

  let seenPrompt = '';
  const ui = await bootBundle({
    state,
    storage,
    runLLMModel: async (req) => {
      seenPrompt = (req.messages || []).map(m => String(m.content || '')).join('\n');
      return proposalBlock({ action: 'replace_text', title: 'overwrite attempt', content: 'SHORT_REPLACEMENT' });
    },
  });

  await ui.selectTarget('char_field:desc');
  await ui.send('Please revise ' + 'q'.repeat(45000));
  await ui.waitFor(() => Boolean(seenPrompt), 'model call');
  await ui.waitFor(() => Boolean(storage.data.risuhelper_conversations_v1), 'conversation persisted');
  await ui.tick(100);

  assert.equal(seenPrompt.includes('FIELD-END'), false, 'expected system prompt trimming to drop tail of field');

  const stored = JSON.parse(storage.data.risuhelper_conversations_v1);
  const propItem = stored.conversations[0].messages.at(-1).proposals[0];
  assert.equal(propItem.pinnedTarget?.contentTruncated, true, 'contentTruncated must be true when target content was trimmed');
  assert.equal(propItem.preview?.ok, false, 'full replace_text preview must be blocked');
  assert.equal(ui.buttons('적용').length, 0, 'Apply button must not be enabled for blocked overwrite');
  assert.equal(state.character.desc, field, 'original field must remain untouched');

  await ui.unload();
});

test('H-05: repeated conversation normalization preserves previewDeferred and sent flags', () => {
  const longDraft = 'z'.repeat(9000);
  const conv = createConversation({
    id: 'conv-h05',
    messages: [
      {
        role: 'assistant',
        content: 'Draft ready',
        proposals: [
          {
            cardKey: 'card-1',
            proposal: { action: 'replace_text', title: 'draft', content: longDraft },
            preview: { ok: true, label: '채팅 입력창', before: '', after: longDraft },
            applied: false,
            sent: true,
          },
        ],
      },
    ],
  });

  const store1 = upsertConversation(createEmptyStore(), conv);
  const store2 = normalizeConversationStore(JSON.parse(JSON.stringify(store1)));
  const p2 = store2.conversations[0].messages[0].proposals[0];

  assert.equal(p2.sent, true, 'sent flag must survive repeated serialization');
  assert.equal(p2.preview.previewDeferred, true, 'previewDeferred must survive repeated normalization');
  assert.equal(p2.preview.originalAfterChars, 9000, 'originalAfterChars must be preserved');
  assert.equal(p2.preview.after.length, 600, 'stored preview remains clipped to 600 chars');
  assert.equal(p2.proposal.content.length, 9000, 'full proposal.content remains intact');
});

test('H-05: reloaded 9,000-char ghostwrite draft sends full content and persists sent state across reload', async () => {
  const state = makeBaseState();
  const storage = createMemoryStorage();
  const sentTexts = [];
  const longDraft = 'DRAFT-START-' + 'z'.repeat(8980) + '-DRAFT-END';
  const reply = proposalBlock({ action: 'replace_text', title: 'long ghostwrite', content: longDraft });

  const bootOpts = {
    state,
    storage,
    runLLMModel: async () => reply,
    sendChat: async (text) => {
      sentTexts.push(text);
      return true;
    },
  };

  // Session 1: generate 9,000-char ghostwrite draft and unload
  const s1 = await bootBundle(bootOpts);
  await s1.selectTarget('chat_input:');
  await s1.send('Write a long reply');
  await s1.waitFor(() => s1.buttons(/바로 전송$/).length === 1, 'send button in session 1');
  await s1.unload();

  // Verify storage persisted deferred preview properly
  const storedBeforeSend = JSON.parse(storage.data.risuhelper_conversations_v1).conversations[0].messages.at(-1).proposals[0];
  assert.equal(storedBeforeSend.preview.previewDeferred, true, 'stored preview must keep previewDeferred=true');
  assert.equal(storedBeforeSend.preview.after.length, 600);
  assert.equal(storedBeforeSend.proposal.content, longDraft);

  // Session 2: reload and click 바로 전송 -> must send full 9,000 chars, not 600!
  const s2 = await bootBundle(bootOpts);
  await s2.waitFor(() => s2.buttons(/바로 전송$/).length === 1, 'send button in session 2');
  await s2.clickConfirm(/바로 전송$/);
  await s2.waitFor(() => sentTexts.length === 1, 'sendChat invoked');
  assert.equal(sentTexts[0], longDraft, 'sendChat must receive full un-truncated draft content');
  assert.equal(s2.buttons(/바로 전송$/).length, 0, 'send button must disappear after sending');

  const storedAfterSend = JSON.parse(storage.data.risuhelper_conversations_v1).conversations[0].messages.at(-1).proposals[0];
  assert.equal(storedAfterSend.sent, true, 'sent=true must be persisted to storage');
  await s2.unload();

  // Session 3: reload again -> send button must stay hidden!
  const s3 = await bootBundle(bootOpts);
  await s3.tick(80);
  assert.equal(s3.buttons(/바로 전송$/).length, 0, 'send button must not reappear after reload');
  await s3.unload();
});

test('H-04: preset mode preserves user message under leading 42K system preset, and revokes full-text unlocks when content is actually evicted', async () => {
  // Part 1: Single-turn preset with trailing system block must preserve current user message
  // (and its embedded [RisuHelper 작업 지침] + full desc) by trimming the leading 42K system block instead.
  {
    const state = makeBaseState();
    state.character.desc = 'DESC-BEGIN-' + 'f'.repeat(9000) + '-ENDING_A';
    let capturedReq = null;
    const api = {
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      runLLMModel: async (req) => {
        capturedReq = req;
        return proposalBlock({ action: 'update_field', title: 'preset free-talk edit', field: 'desc', content: 'REVISED_FULL' });
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app.settings.maxRequestChars = 48000;
    app.presetState = {
      ...newPresetState(),
      mode: 'preset',
      preset: normalizePreset({
        name: 'TrailingSystemPreset',
        promptTemplate: [
          { type: 'plain', name: 'system', role: 'system', text: 'a'.repeat(42000) },
          { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          { type: 'plain', name: 'end', role: 'system', text: 'END' },
        ],
      }),
    };
    await app.sendMessage('캐릭터 설명 desc 전체 수정');
    const sentStr = JSON.stringify(capturedReq.messages);
    assert.ok(sentStr.includes('DESC-BEGIN-') && sentStr.includes('-ENDING_A'), 'full desc must survive in outgoing preset messages');
    assert.ok(sentStr.includes('캐릭터 설명 desc 전체 수정'), 'current user request must survive before trailing system block');
    assert.equal(app.messages.at(-1).proposals[0].preview?.ok, true, 'valid full-text update_field succeeds when desc actually survived');
    await app.destroy();
  }

  // Part 2: When post-budget trimming inside runAgentLoop actually evicts the message carrying desc
  // (e.g., on call 2 after a large tool output pushes the prompt over 48K), BOTH contentTruncated AND fieldsShownFull
  // must be reconciled so full overwrite (replace_text & free-talk update_field) is blocked!
  for (const mode of ['char_field', 'general']) {
    const state = makeBaseState();
    state.character.desc = 'DESC-BEGIN-' + 'f'.repeat(9000) + '-ENDING_B';
    state.character.globalLore = Array.from({ length: 40 }, (_, i) => ({
      id: `L-${i}`,
      comment: `Entry ${i} ${'x'.repeat(180)}`,
      key: `key_${i}`,
      content: 'body'.repeat(200),
    }));
    let callNo = 0;
    let call2HasDesc = true;
    const api = {
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      runLLMModel: async (req) => {
        callNo++;
        if (callNo === 1) {
          return '```risuhelper-tool\n[{"tool":"list_items","args":{"kind":"lorebook","scope":"character","limit":40}}]\n```';
        }
        if (callNo === 2) {
          call2HasDesc = JSON.stringify(req.messages).includes('-ENDING_B');
        }
        return proposalBlock(
          mode === 'char_field'
            ? { action: 'replace_text', title: 'evicted replace', content: 'OVERWRITTEN' }
            : { action: 'update_field', title: 'evicted field overwrite', field: 'desc', content: 'OVERWRITTEN' }
        );
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.manualTarget = mode === 'char_field'
      ? { targetKind: 'char_field', fieldKey: 'desc' }
      : { targetKind: 'general', freeTalk: true };
    app.settings.maxRequestChars = 48000;
    app._maxCallsOverride = 2;
    app.presetState = {
      ...newPresetState(),
      mode: 'preset',
      preset: normalizePreset({
        name: 'EvictOnCall2Preset',
        promptTemplate: [
          { type: 'plain', name: 'system', role: 'system', text: 'a'.repeat(42000) },
          { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          { type: 'plain', name: 'end', role: 'system', text: 'END' },
        ],
      }),
    };

    await app.sendMessage('캐릭터 설명 desc 전체 수정');
    assert.equal(callNo, 2, `${mode}: must stop at exact call cap 2 without extra repair call`);
    assert.equal(call2HasDesc, false, `${mode}: call 2 must have evicted desc from prompt`);
    const lastMsg = app.messages.at(-1);
    assert.equal(lastMsg.proposals.length, 1, `${mode}: proposal emitted`);
    if (mode === 'char_field') {
      assert.equal(lastMsg.proposals[0].pinnedTarget?.contentTruncated, true, 'evicted active target must set contentTruncated');
    } else {
      assert.equal(lastMsg.proposals[0].pinnedTarget?.fieldsShownFull?.includes('desc'), false, 'evicted free-talk desc must be revoked from fieldsShownFull');
    }
    assert.equal(lastMsg.proposals[0].preview?.ok, false, `${mode}: full overwrite must be blocked after eviction`);
    await app.destroy();
  }
});

test('H-05: legacy stored ghostwrite without previewDeferred still sends full proposal.content', async () => {
  const state = makeBaseState();
  const storage = createMemoryStorage();
  const sentTexts = [];
  const longDraft = 'LEGACY-START-' + 'z'.repeat(8980) + '-LEGACY-END';
  const bootOpts = {
    state,
    storage,
    runLLMModel: async () => proposalBlock({ action: 'replace_text', title: 'legacy draft', content: longDraft }),
    sendChat: async (text) => {
      sentTexts.push(text);
      return true;
    },
  };

  const s1 = await bootBundle(bootOpts);
  await s1.selectTarget('chat_input:');
  await s1.send('Write a long reply');
  await s1.waitFor(() => s1.buttons(/바로 전송$/).length === 1, 'send button');
  await s1.unload();

  // Simulate legacy v1.3.6 stored record where previewDeferred and sent were stripped
  const legacyStore = JSON.parse(storage.data.risuhelper_conversations_v1);
  const storedItem = legacyStore.conversations[0].messages.at(-1).proposals[0];
  delete storedItem.preview.previewDeferred;
  delete storedItem.preview.originalBeforeChars;
  delete storedItem.preview.originalAfterChars;
  delete storedItem.sent;
  storage.data.risuhelper_conversations_v1 = JSON.stringify(legacyStore);

  const s2 = await bootBundle(bootOpts);
  await s2.waitFor(() => s2.buttons(/바로 전송$/).length === 1, 'send button after legacy reload');
  await s2.clickConfirm(/바로 전송$/);
  await s2.waitFor(() => sentTexts.length === 1, 'sendChat invoked');
  assert.equal(sentTexts[0], longDraft, 'legacy card must still send full proposal.content');
  await s2.unload();
});

test('H-05: resolving deferred patch_text full text after switching character refuses and preserves hostBinding', async () => {
  const state = makeBaseState();
  state.character.desc = 'oldA' + 'f'.repeat(9000) + 'END_A';
  const api = {
    getCharacter: async () => structuredClone(state.character),
    getCurrentCharacterIndex: async () => state.charIndex,
    getCurrentChatIndex: async () => 0,
  };
  const app = new RisuHelperApp(api, createMockDocument());
  const ctx = { targetKind: 'char_field', fieldKey: 'desc' };
  const prop = { action: 'patch_text', edits: [{ before: 'oldA', after: 'REVISED_A' }] };
  const orig = await app.adapter.previewProposal(prop, ctx);
  assert.equal(orig.ok, true);

  const item = {
    proposal: prop,
    preview: { ok: true, previewDeferred: true, before: orig.before.slice(0, 600), after: orig.after.slice(0, 600) },
    hostBinding: structuredClone(orig.hostBinding),
    pinnedTarget: structuredClone(orig.target),
  };

  // Switch active character to B
  state.charIndex = 1;
  state.character = { ...state.character, chaId: 'char-b', name: 'Beta', desc: 'oldA' + 'moreB' };

  const res = await app._resolveProposalFullText(item);
  assert.equal(res.ok, false, 'deferred patch_text copy/resolve must fail when character switched');
  assert.equal(item.hostBinding.charId, 'char-a', 'hostBinding must remain immutable on char-a');
  assert.equal(item.preview.previewDeferred, true, 'item.preview must not be mutated');
  await app.destroy();
});

test('H-01: switching character while LLM is in-flight blocks proposal with TARGET_CHANGED without extra repair call', async () => {
  const charA = { name: 'Alpha', chaId: 'char-a', desc: 'ORIGINAL_A', globalLore: [], chatPage: 0, chats: [{ id: 'a-0', note: 'note-a', message: [] }] };
  const charB = { name: 'Beta', chaId: 'char-b', desc: 'ORIGINAL_B', globalLore: [], chatPage: 0, chats: [{ id: 'b-0', note: 'note-b', message: [] }] };
  const state = { character: structuredClone(charA), charIndex: 0, chatIndex: 0 };
  const storage = createMemoryStorage();

  let resolveModel;
  let modelCalls = 0;
  const inFlight = new Promise(r => { resolveModel = r; });

  const ui = await bootBundle({
    state,
    storage,
    runLLMModel: async () => {
      modelCalls++;
      if (modelCalls === 1) return inFlight;
      return proposalBlock({ action: 'replace_text', title: 'unexpected repair', content: 'REPAIR_B' });
    },
  });

  await ui.selectTarget('char_field:desc');
  const sendPromise = ui.send('Revise Alpha description');
  await ui.waitFor(() => modelCalls === 1, 'first model call');

  // Switch active character to Beta while response is in flight
  state.character = structuredClone(charB);
  state.charIndex = 1;
  resolveModel(proposalBlock({ action: 'replace_text', title: 'for Alpha', content: 'WRITTEN_FOR_A' }));
  await sendPromise;
  await ui.waitFor(() => Boolean(storage.data.risuhelper_conversations_v1), 'conversation persisted');
  await ui.tick(100);

  assert.equal(modelCalls, 1, 'TARGET_CHANGED must NOT trigger wasted auto-repair LLM calls');
  assert.equal(ui.buttons('적용').length, 0, 'Apply button must not appear when target switched');
  const stored = JSON.parse(storage.data.risuhelper_conversations_v1);
  const item = stored.conversations[0].messages.at(-1).proposals[0];
  assert.equal(item.preview.ok, false);
  assert.match(item.preview.error, /다른 캐릭터로 전환/);
  assert.equal(state.character.desc, 'ORIGINAL_B', 'Beta must remain completely untouched');
  await ui.unload();
});

test('H-01: switching chat during chat_note request blocks proposal, while switching chat during char_field allows it', async () => {
  const charA = {
    name: 'Alpha',
    chaId: 'char-a',
    desc: 'ORIGINAL_A',
    globalLore: [],
    chatPage: 0,
    chats: [
      { id: 'chat-a', name: 'Chat A', note: 'NOTE_A', message: [] },
      { id: 'chat-b', name: 'Chat B', note: 'NOTE_B', message: [] },
    ],
  };

  // Case 1: chat_note request, switch chat A -> B in-flight => blocked
  {
    const state = { character: structuredClone(charA), charIndex: 0, chatIndex: 0 };
    let resolveModel;
    const p = new Promise(r => { resolveModel = r; });
    const api = {
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
      getCurrentCharacterIndex: async () => state.charIndex,
      getCurrentChatIndex: async () => state.chatIndex,
      runLLMModel: async () => p,
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    const reqPromise = app.sendMessage('Update author note');
    await new Promise(r => setTimeout(r, 30));
    state.chatIndex = 1;
    state.character.chatPage = 1;
    resolveModel(proposalBlock({ action: 'replace_text', title: 'note update', content: 'NEW_NOTE_A' }));
    await reqPromise;
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'chat-scoped request must block when active chat switched');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // Case 2: char_field request, switch chat A -> B of SAME character => still allowed
  {
    const state = { character: structuredClone(charA), charIndex: 0, chatIndex: 0 };
    let resolveModel;
    const p = new Promise(r => { resolveModel = r; });
    const api = {
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
      getCurrentCharacterIndex: async () => state.charIndex,
      getCurrentChatIndex: async () => state.chatIndex,
      runLLMModel: async () => p,
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
    const reqPromise = app.sendMessage('Update character desc');
    await new Promise(r => setTimeout(r, 30));
    state.chatIndex = 1;
    state.character.chatPage = 1;
    resolveModel(proposalBlock({ action: 'replace_text', title: 'desc update', content: 'NEW_DESC_A' }));
    await reqPromise;
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true, 'character-scoped request must survive same-character chat switch');
    await app.destroy();
  }
});

test('H-01: global update_config and explicit cross-character edits still succeed after character switch', async () => {
  const charA = { name: 'Alpha', chaId: 'char-a', desc: 'ORIGINAL_A', globalLore: [], chatPage: 0, chats: [{ id: 'a-0', message: [] }] };
  const charB = { name: 'Beta', chaId: 'char-b', desc: 'ORIGINAL_B', globalLore: [], chatPage: 0, chats: [{ id: 'b-0', message: [] }] };
  const chars = [structuredClone(charA), structuredClone(charB)];
  const state = { charIndex: 0, chatIndex: 0, db: { temperature: 50 } };

  let resolveModel;
  const p = new Promise(r => { resolveModel = r; });
  const api = {
    getCharacter: async () => structuredClone(chars[state.charIndex]),
    getCharacterFromIndex: async (i) => structuredClone(chars[i]),
    getCharCount: async () => chars.length,
    getCurrentCharacterIndex: async () => state.charIndex,
    getCurrentChatIndex: async () => state.chatIndex,
    getDatabase: async () => structuredClone(state.db),
    setDatabase: async (patch) => { Object.assign(state.db, structuredClone(patch)); },
    runLLMModel: async () => p,
  };

  const app = new RisuHelperApp(api, createMockDocument());
  app.manualTarget = { targetKind: 'general', freeTalk: true };
  const reqPromise = app.sendMessage('Change temperature and edit Beta');
  await new Promise(r => setTimeout(r, 30));

  // Switch active character A -> B in-flight
  state.charIndex = 1;
  resolveModel(
    proposalBlock({ action: 'update_config', title: 'set temp', changes: { temperature: 80 } }) +
    '\n' +
    proposalBlock({ action: 'update_field', title: 'edit Beta', targetCharIndex: 1, field: 'desc', edits: [{ before: 'ORIGINAL_B', after: 'UPDATED_B' }] })
  );
  await reqPromise;

  const proposals = app.messages.at(-1).proposals;
  assert.equal(proposals.length, 2);
  assert.equal(proposals[0].preview.ok, true, 'global update_config must succeed after character switch');
  assert.equal(proposals[1].preview.ok, true, 'explicit targetCharIndex edit must succeed after character switch');
  await app.destroy();
});

test('H-01: continueLastTurn and continueAssistantOutput abort cleanly when character switched', async () => {
  const charA = { name: 'Alpha', chaId: 'char-a', desc: 'ORIGINAL_A', globalLore: [], chatPage: 0, chats: [{ id: 'a-0', message: [] }] };
  const charB = { name: 'Beta', chaId: 'char-b', desc: 'ORIGINAL_B', globalLore: [], chatPage: 0, chats: [{ id: 'b-0', message: [] }] };
  const state = { character: structuredClone(charA), charIndex: 0, chatIndex: 0 };

  let llmCalls = 0;
  const api = {
    getCharacter: async () => structuredClone(state.character),
    setCharacter: async (c) => { state.character = structuredClone(c); },
    getCurrentCharacterIndex: async () => state.charIndex,
    getCurrentChatIndex: async () => state.chatIndex,
    runLLMModel: async () => {
      llmCalls++;
      return 'PARTIAL_RESPONSE_FOR_A';
    },
  };

  const app = new RisuHelperApp(api, createMockDocument());
  app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
  await app.sendMessage('Write long description for Alpha');
  const msg = app.messages.at(-1);
  assert.equal(msg.content, 'PARTIAL_RESPONSE_FOR_A');

  // Switch to Beta before continueAssistantOutput -> must abort BEFORE calling LLM and keep prior content
  state.character = structuredClone(charB);
  state.charIndex = 1;
  const callsBeforeCont = llmCalls;
  await app.continueAssistantOutput(msg);
  assert.equal(llmCalls, callsBeforeCont, 'continueAssistantOutput must abort before LLM call when target switched');
  assert.equal(msg.content, 'PARTIAL_RESPONSE_FOR_A', 'prior content must be preserved');
  assert.match(msg.continueError, /다른 캐릭터로 전환/);

  // Simulate pending continuation tool call (continueLastTurn) while switched to Beta -> must abort & preserve
  msg._continuation = {
    callsUsed: 2,
    messages: [{ role: 'user', content: 'hi' }],
    pinnedCtx: { targetKind: 'char_field', fieldKey: 'desc', requestBinding: msg._requestBinding },
    pendingToolCalls: [{ tool: 'read_item', scope: 'character', kind: 'field', field: 'desc' }],
    initialLoadedSkillIds: [],
    loadedSkillIds: [],
    autoAttachedSkillIds: [],
    fieldsShownFull: [],
    greetingsShownFull: [],
    itemsShownFull: [],
    steps: [],
    toolRuns: [],
    repairHistory: [],
  };
  await app.continueLastTurn(msg, { extraCalls: 1 });
  assert.equal(llmCalls, callsBeforeCont, 'continueLastTurn must abort before pending tool runs on switched character');
  assert.equal(msg.content, 'PARTIAL_RESPONSE_FOR_A', 'prior content preserved after continueLastTurn abort');
  assert.match(msg.continueError, /다른 캐릭터로 전환/);
  await app.destroy();
});

test('H-01/H-04 edge cases: chat_lorebook omitted scope, TOCTOU switch, read_vars/authorNote, reloaded plain continue, Set rehydration, continue splice', async () => {
  const { serializeMessageForStorage, deserializeMessageFromStorage } = await import('../src/conversations.js');
  const toolBlock = (tool, args = {}) => '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';

  function makeDualHost() {
    const state = {
      ci: 0,
      ti: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: c,
        desc: 'desc' + c,
        chatPage: 0,
        globalLore: [{ id: 'L1', comment: 'lore1', content: 't1' }],
        chats: [0, 1].map(i => ({
          id: c + i,
          name: 'Chat' + c + i,
          note: 'note' + c + i,
          localLore: [{ id: 'local' + i, comment: 'lore' + i, content: 'text' + i }],
          scriptstate: { $var: 'VAR_' + c + i },
          message: [{ chatId: 'msg' + c + i, role: 'user', data: 'msgdata' + i }],
        })),
      })),
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({ temperature: 50 }),
      setDatabase: async () => {},
    };
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter };
  }

  // 1) chat_lorebook + update_lorebook with omitted scope blocks on chat switch
  {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'chat_lorebook', loreIndex: 0, fieldKey: 'content' };
    api.runLLMModel = async () => {
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return proposalBlock({ action: 'update_lorebook', loreIndex: 0, title: 'edit lore', edits: [{ before: 'text', after: 'NEW' }] });
    };
    await app.sendMessage('edit chat lorebook');
    const p = app.messages.at(-1).proposals[0];
    assert.equal(p.preview.ok, false, 'omitted scope update_lorebook on chat_lorebook must enforce chat binding');
    assert.equal(p.preview.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 2) config focus + update_field still enforces character binding
  {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'config', fieldKey: 'temperature' };
    api.runLLMModel = async () => {
      state.ci = 1;
      return proposalBlock({ action: 'update_field', field: 'desc', title: 'edit desc', edits: [{ before: 'desc', after: 'X' }] });
    };
    await app.sendMessage('edit desc while on config');
    const p = app.messages.at(-1).proposals[0];
    assert.equal(p.preview.ok, false, 'update_field while focused on config must still validate active character');
    assert.equal(p.preview.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 3) TOCTOU switch between validateRequestBinding and readTargetSnapshot
  {
    const { state, api, ad, app } = makeDualHost();
    const descTarget = { targetKind: 'char_field', fieldKey: 'desc' };
    const binding = (await ad.readTargetSnapshot(descTarget)).hostBinding;
    let calls = 0;
    api.getCharacter = async () => structuredClone(state.chars[state.ci = (++calls === 1 ? 0 : 1)]);
    const p = await ad.previewProposal({ action: 'replace_text', title: 't', content: 'NEW' }, descTarget, { requestBinding: binding });
    assert.equal(p.ok, false, 'post-preview binding comparison must catch TOCTOU character switch');
    assert.equal(p.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 4) read_vars and read_item(authorNote) abort on chat switch without leaking chat B data
  for (const [tool, args] of [['read_vars', {}], ['read_item', { kind: 'authorNote' }]]) {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return toolBlock(tool, args);
      }
      throw new Error('Second model call should not run after chat switch!');
    };
    await app.sendMessage('check chat data');
    assert.equal(n, 1, `${tool} must abort before leaking switched chat data to second call`);
    assert.match(app.messages.at(-1).error, /다른 채팅으로 전환/);
    await app.destroy();
  }

  // 5) Reloaded plain-text assistant reply remembers _requestBinding and blocks continueAssistantOutput after character switch
  {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
    let n = 0;
    api.runLLMModel = async () => (++n === 1 ? 'PARTIAL_TEXT' : proposalBlock({ action: 'replace_text', title: 't', content: 'NEW' }));
    await app.sendMessage('revise description');
    const reloaded = app.messages.map(m => deserializeMessageFromStorage(serializeMessageForStorage(m), () => 'c1'));
    state.ci = 1;
    app.messages = reloaded;
    await app.continueAssistantOutput(reloaded.at(-1));
    assert.equal(n, 1, 'reloaded plain message must abort continueAssistantOutput when switched to char B');
    assert.match(reloaded.at(-1).continueError, /다른 캐릭터로 전환/);
    await app.destroy();
  }

  // 6) H-04 Set re-hydration: preset budget trim + list_items tool call must NOT re-unlock truncated lorebook
  {
    const { state, api, app } = makeDualHost();
    state.chars[0].globalLore[0].content = 'LORE-BEGIN-' + 'f'.repeat(9000) + '-LORE-END';
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app.settings.maxRequestChars = 48000;
    app.presetState = {
      ...newPresetState(),
      mode: 'preset',
      preset: normalizePreset({
        name: 'TrailingSystemPreset',
        promptTemplate: [
          { type: 'plain', name: 'system', role: 'system', text: 'a'.repeat(40000) },
          { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          { type: 'plain', name: 'end', role: 'system', text: 'END' },
        ],
      }),
    };
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('list_items', { kind: 'chat' });
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'WIPED', title: 'wipe' });
    };
    await app.sendMessage('Revise lorebook');
    const p = app.messages.at(-1).proposals[0];
    assert.equal(p.preview.ok, false, 'Set rehydration must NOT re-unlock truncated lorebook after list_items');
    await app.destroy();
  }

  // 7) H-04 continueAssistantOutput splice truncation blocks full replace_text
  {
    const { state, api, app } = makeDualHost();
    state.chars[0].desc = 'DESC-BEGIN-' + 'f'.repeat(9000) + '-DESC-END';
    app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
    app.settings.maxRequestChars = 48000;
    app.presetState = {
      ...newPresetState(),
      mode: 'preset',
      preset: normalizePreset({
        name: 'TrailingSystemPreset',
        promptTemplate: [
          { type: 'plain', name: 'system', role: 'system', text: 'a'.repeat(40000) },
          { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          { type: 'plain', name: 'end', role: 'system', text: 'END' },
        ],
      }),
    };
    let n = 0;
    api.runLLMModel = async () => (++n === 1 ? 'PARTIAL' : '\n' + proposalBlock({ action: 'replace_text', title: 'wipe', content: 'WIPED' }));
    await app.sendMessage('Revise desc');
    await app.continueAssistantOutput(app.messages.at(-1));
    const p = app.messages.at(-1).proposals[0];
    assert.equal(p.pinnedTarget.contentTruncated, true, 'continueAssistantOutput splice must flag contentTruncated');
    assert.equal(p.preview.ok, false, 'continueAssistantOutput must block full overwrite when source was spliced out');
    await app.destroy();
  }
});

test('H-02: chat reorder blocks active apply on different chatId, re-locates Undo by chatId, rejects deleted/duplicate/placeholder mismatch while preserving undo record, and keeps legacy message chatId compat', async () => {
  const { HostAdapter } = await import('../src/host-adapter.js');

  function makeChatHost(chats) {
    const state = {
      character: {
        name: 'Alpha',
        chaId: 'char-a',
        desc: 'd',
        chatPage: 0,
        globalLore: [],
        chats: structuredClone(chats),
      },
      chatIndex: 0,
    };
    const api = {
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => state.chatIndex,
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
      getChatFromIndex: async (_ci, ti) => structuredClone(state.character.chats[ti]),
      setChatToIndex: async (_ci, ti, chat) => { state.character.chats[ti] = structuredClone(chat); },
    };
    return { state, api, adapter: new HostAdapter(api) };
  }

  // 1) Active chat reorder (same index 0 now holds chat-b) -> apply MUST reject!
  {
    const { state, adapter } = makeChatHost([
      { id: 'chat-a', note: 'OLD_A', message: [] },
      { id: 'chat-b', note: 'OLD_B', message: [] },
    ]);
    const prop = { action: 'replace_text', title: 'edit note', content: 'NEW_A' };
    const target = { targetKind: 'chat_note', fieldKey: 'note' };
    const prev = await adapter.previewProposal(prop, target);
    assert.equal(prev.ok, true);
    assert.equal(prev.hostBinding.chatId, 'chat-a');

    state.character.chats.reverse(); // index 0 is now chat-b!
    await assert.rejects(
      () => adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }),
      /채팅 순서가 변경되었거나 다른 채팅/
    );
    assert.equal(state.character.chats[0].note, 'OLD_B', 'chat-b must remain untouched');
    assert.equal(state.character.chats[1].note, 'OLD_A', 'chat-a must remain untouched');
  }

  // 2) Apply to chat-a, reorder chats (chat-b at index 0 ALSO has 'NEW_A'!) -> Undo MUST revert chat-a at index 1 and leave chat-b untouched!
  {
    const { state, adapter } = makeChatHost([
      { id: 'chat-a', note: 'OLD_A', message: [] },
      { id: 'chat-b', note: 'NEW_A', message: [] },
    ]);
    const prop = { action: 'replace_text', title: 'edit note', content: 'NEW_A' };
    const target = { targetKind: 'chat_note', fieldKey: 'note' };
    const prev = await adapter.previewProposal(prop, target);
    const applied = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
    assert.equal(state.character.chats[0].note, 'NEW_A');

    state.character.chats.reverse(); // index 0 = chat-b ('NEW_A'), index 1 = chat-a ('NEW_A')
    const undoRes = await adapter.undo(applied.undoId);
    assert.equal(undoRes.reverted, 1);
    assert.equal(state.character.chats[0].id, 'chat-b');
    assert.equal(state.character.chats[0].note, 'NEW_A', 'chat-b at index 0 must NOT be reverted');
    assert.equal(state.character.chats[1].id, 'chat-a');
    assert.equal(state.character.chats[1].note, 'OLD_A', 'chat-a at moved index 1 must be reverted');
  }

  // 3) Deleted chat or duplicate chat ID -> Undo MUST throw and PRESERVE undo record in stack!
  {
    const { state, adapter } = makeChatHost([
      { id: 'chat-a', note: 'OLD_A', message: [] },
      { id: 'chat-b', note: 'OLD_B', message: [] },
    ]);
    const prop = { action: 'replace_text', title: 'edit note', content: 'NEW_A' };
    const prev = await adapter.previewProposal(prop, { targetKind: 'chat_note', fieldKey: 'note' });
    const applied = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });

    // Delete chat-a
    state.character.chats = [{ id: 'chat-b', note: 'NEW_A', message: [] }];
    await assert.rejects(() => adapter.undo(applied.undoId), /대상 채팅을 찾을 수 없어/);
    assert.equal(adapter.undoStack.length, 1, 'undo record must remain preserved when target chat is missing');

    // Duplicate chat-a IDs
    state.character.chats = [
      { id: 'chat-a', note: 'NEW_A', message: [] },
      { id: 'chat-a', note: 'NEW_A', message: [] },
    ];
    await assert.rejects(() => adapter.undo(applied.undoId), /중복되어/);
    assert.equal(adapter.undoStack.length, 1, 'undo record must remain preserved on duplicate chat IDs');
  }

  // 4) Lazy-loaded _placeholder chat whose real getChatFromIndex ID mismatches -> Undo rejects cleanly
  {
    const { state, api, adapter } = makeChatHost([
      { id: 'chat-a', note: 'OLD_A', message: [] },
    ]);
    const prop = { action: 'replace_text', title: 'edit note', content: 'NEW_A' };
    const prev = await adapter.previewProposal(prop, { targetKind: 'chat_note', fieldKey: 'note' });
    const applied = await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });

    state.character.chats[0] = { id: 'chat-a', _placeholder: true };
    api.getChatFromIndex = async () => ({ id: 'chat-different', note: 'NEW_A', message: [] });
    await assert.rejects(() => adapter.undo(applied.undoId), /ID가 일치하지 않아/);
    assert.equal(adapter.undoStack.length, 1, 'undo record preserved on lazy-load ID mismatch');
  }

  // 5) Legacy chat_message hostBinding (where chatId held msg.chatId and messageId is undefined) remains compatible
  {
    const { state, adapter } = makeChatHost([
      { id: 'chat-a', note: 'n', message: [{ chatId: 'msg-1', role: 'user', data: 'hello' }] },
    ]);
    const legacyBinding = { charIndex: 0, charId: 'char-a', chatIndex: 0, messageIndex: 0, chatId: 'msg-1' };
    const res = await adapter.applyProposal(
      { action: 'replace_text', title: 'edit msg', content: 'updated' },
      { targetKind: 'chat_message', fieldKey: 'data', messageIndex: 0 },
      { hostBinding: legacyBinding }
    );
    assert.ok(res.undoId);
    assert.equal(state.character.chats[0].message[0].data, 'updated');
  }
});

test('H-03: lorebook reorder re-identifies by ID or fingerprint, rejects duplicate/deleted, blocks post-preview manual edit overwrites, while allowing non-overlapping patch_text and metadata-only edits', async () => {
  const { HostAdapter } = await import('../src/host-adapter.js');

  function makeLoreHost(globalLore, desc = 'LINE1\nLINE2\nLINE3') {
    const state = {
      character: {
        name: 'Alpha',
        chaId: 'char-a',
        desc,
        chatPage: 0,
        globalLore: structuredClone(globalLore),
        chats: [{ id: 'chat-a', note: '', message: [] }],
      },
    };
    const api = {
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacter: async () => structuredClone(state.character),
      setCharacter: async (c) => { state.character = structuredClone(c); },
    };
    return { state, adapter: new HostAdapter(api) };
  }

  // 1) Reordered lorebooks with IDs: replace_text and update_lorebook follow the pinned entry, NOT the stale index!
  {
    const { state, adapter } = makeLoreHost([
      { id: 'lore-a', comment: 'A', key: 'ka', content: 'CONTENT_A' },
      { id: 'lore-b', comment: 'B', key: 'kb', content: 'CONTENT_B' },
    ]);
    const prop = { action: 'replace_text', title: 'edit A', content: 'NEW_A' };
    const target = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    const prev = await adapter.previewProposal(prop, target);
    assert.equal(prev.ok, true);

    state.character.globalLore.reverse(); // index 0 is now lore-b, index 1 is lore-a
    await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
    assert.equal(state.character.globalLore[0].id, 'lore-b');
    assert.equal(state.character.globalLore[0].content, 'CONTENT_B', 'lore-b at index 0 must remain untouched');
    assert.equal(state.character.globalLore[1].id, 'lore-a');
    assert.equal(state.character.globalLore[1].content, 'NEW_A', 'lore-a at moved index 1 must be updated');
  }

  // 2) ID-less lorebook reorder: update_lorebook re-identifies uniquely by fingerprint, rejects duplicates
  {
    const { state, adapter } = makeLoreHost([
      { comment: 'A', key: 'ka', content: 'CONTENT_A' },
      { comment: 'B', key: 'kb', content: 'CONTENT_B' },
    ]);
    const prop = { action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'NEW_A' };
    const target = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    const prev = await adapter.previewProposal(prop, target);
    assert.equal(prev.ok, true);

    state.character.globalLore.reverse();
    await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
    assert.equal(state.character.globalLore[0].content, 'CONTENT_B');
    assert.equal(state.character.globalLore[1].content, 'NEW_A');

    // Duplicate IDs reject loudly
    const { state: dupState, adapter: dupAd } = makeLoreHost([
      { id: 'dup', comment: 'A', key: 'ka', content: 'CONTENT_A' },
      { id: 'other', comment: 'B', key: 'kb', content: 'CONTENT_B' },
    ]);
    const dupPrev = await dupAd.previewProposal(prop, target);
    dupState.character.globalLore[1].id = 'dup';
    await assert.rejects(
      () => dupAd.applyProposal(prop, dupPrev.target, { hostBinding: dupPrev.hostBinding }),
      /중복되어/
    );
  }

  // 3) Post-preview manual edit on char_field blocks replace_text, while non-overlapping patch_text succeeds!
  {
    const { state, adapter } = makeLoreHost([], 'LINE1\nLINE2\nLINE3');
    const target = { targetKind: 'char_field', fieldKey: 'desc' };

    const replaceProp = { action: 'replace_text', title: 'overwrite desc', content: 'WHOLE_NEW' };
    const replacePrev = await adapter.previewProposal(replaceProp, target);
    state.character.desc = 'LINE1\nUSER_MANUAL_EDIT\nLINE3';
    await assert.rejects(
      () => adapter.applyProposal(replaceProp, replacePrev.target, { hostBinding: replacePrev.hostBinding }),
      /직접 수정해 덮어쓰기를 중단/
    );
    assert.equal(state.character.desc, 'LINE1\nUSER_MANUAL_EDIT\nLINE3', 'manual edit must NOT be overwritten');

    // Non-overlapping patch_text preserves user's manual edit on LINE2 while editing LINE1
    const patchProp = { action: 'patch_text', title: 'patch line1', edits: [{ before: 'LINE1', after: 'LINE1_PATCHED' }] };
    const patchPrev = await adapter.previewProposal(patchProp, target);
    state.character.desc = 'LINE1\nUSER_MANUAL_EDIT_2\nLINE3';
    await adapter.applyProposal(patchProp, patchPrev.target, { hostBinding: patchPrev.hostBinding });
    assert.equal(state.character.desc, 'LINE1_PATCHED\nUSER_MANUAL_EDIT_2\nLINE3');
  }

  // 4) Metadata-only update_lorebook preserves user's manual content edit made after preview!
  {
    const { state, adapter } = makeLoreHost([
      { id: 'lore-a', comment: 'OldTitle', key: 'ka', content: 'ORIGINAL_BODY' },
    ]);
    const prop = { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'NewTitle' };
    const prev = await adapter.previewProposal(prop, { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' });
    assert.equal(prev.ok, true);

    state.character.globalLore[0].content = 'USER_EDITED_BODY';
    await adapter.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
    assert.equal(state.character.globalLore[0].comment, 'NewTitle');
    assert.equal(state.character.globalLore[0].content, 'USER_EDITED_BODY', 'user manual content edit must be preserved on metadata-only update');
  }
});

test('P0 residual hardening: persona/module char identity, read_item aliases, no messageId over-block, duplicate active chatId, in-flight lore reorder, ambiguous ID-less lore, complete beforeFields/folderIndex/insertorder/dedicated paths', async () => {
  const toolBlock = (tool, args = {}) => '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';

  function makeDualHost() {
    const db = {
      temperature: 50,
      customCSS: 'orig-css',
      personas: [{ name: 'P1', id: 'P1', personaPrompt: 'orig-persona' }],
      selectedPersona: 0,
    };
    const state = {
      ci: 0,
      ti: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: c,
        desc: 'desc' + c,
        chatPage: 0,
        triggerscript: [],
        globalLore: [{ id: 'L1', comment: 'lore1', key: 'ka', insertorder: 100, activationPercent: 25, content: 't1' }],
        chats: [0, 1].map(i => ({
          id: c + i,
          name: 'Chat' + c + i,
          note: 'note' + c + i,
          supaMemoryData: 'MEM_' + c + i,
          localLore: [{ id: 'local' + i, comment: 'lore' + i, content: 'text' + i }],
          scriptstate: { $var: 'VAR_' + c + i },
          message: [{ chatId: 'msg' + c + i, role: 'user', data: 'msgdata' + i }],
        })),
      })),
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({ ...structuredClone(db), characters: structuredClone(state.chars) }),
      setDatabase: async (patch) => { Object.assign(db, structuredClone(patch)); },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, db, api, app, ad: app.adapter };
  }

  // 1) H-01: persona focus still pins active character identity and blocks char switch on update_field
  {
    const { state, api, app, ad } = makeDualHost();
    app.manualTarget = { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' };
    api.runLLMModel = async () => {
      state.ci = 1;
      return proposalBlock({ action: 'update_field', field: 'desc', edits: [{ before: 'desc', after: 'NEW' }], title: 'edit' });
    };
    await app.sendMessage('edit desc');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[1].desc, 'descB');

    // Identity-less binding must also never pass character validation
    const idless = await ad.validateRequestBinding({ personaIndex: 0, personaId: 'P1' }, 'character', '검증');
    assert.equal(idless.ok, false);
    assert.equal(idless.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 2) H-01: chat_message focus must NOT over-block a legitimate character update_field
  {
    const { api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'desc', edits: [{ before: 'desc', after: 'NEW' }], title: 'edit' });
    await app.sendMessage('edit desc');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true, 'chat_message focus must allow normal character update_field');
    await app.destroy();
  }

  // 3) H-01: read_item kind aliases ('memory', 'author_note', 'char_field' + field:'authorNote') block chat switch with zero leak
  for (const args of [{ kind: 'memory' }, { kind: 'author_note' }, { kind: 'char_field', field: 'authorNote' }]) {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    let calls = 0;
    api.runLLMModel = async () => {
      calls++;
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return toolBlock('read_item', args);
    };
    await app.sendMessage('check chat');
    assert.equal(calls, 1, `${JSON.stringify(args)}: must abort before leaking switched chat into call 2`);
    assert.match(app.messages.at(-1).error, /다른 채팅으로 전환/);
    await app.destroy();
  }

  // 4) H-02: duplicate chatId blocks active chat apply in _requireSameActiveChat
  {
    const { state, app, ad } = makeDualHost();
    const prop = { action: 'replace_text', title: 'edit', content: 'NEW' };
    const prev = await ad.previewProposal(prop, { targetKind: 'chat_note', fieldKey: 'note' });
    assert.equal(prev.ok, true);
    state.chars[0].chats[1].id = state.chars[0].chats[0].id;
    state.chars[0].chats.reverse();
    await assert.rejects(
      () => ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }),
      /채팅이 중복되어/
    );
    await app.destroy();
  }

  // 5) H-03: in-flight lorebook reorder during LLM call still targets originally focused L1, leaving L2 untouched
  {
    const { state, api, app, ad } = makeDualHost();
    state.chars[0].globalLore.push({ id: 'L2', comment: 'lore2', content: 't2' });
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    api.runLLMModel = async () => {
      state.chars[0].globalLore.reverse();
      return proposalBlock({ action: 'replace_text', title: 'rep', content: 'NEW_L1' });
    };
    await app.sendMessage('edit lore1');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    assert.equal(state.chars[0].globalLore[0].id, 'L2');
    assert.equal(state.chars[0].globalLore[0].content, 't2', 'L2 must stay untouched');
    assert.equal(state.chars[0].globalLore[1].id, 'L1');
    assert.equal(state.chars[0].globalLore[1].content, 'NEW_L1', 'L1 must receive the edit at its new index');
    await app.destroy();
  }

  // 6) H-03: ID-less lorebook with ambiguous metadata at preview refuses relaxed fallback when original is deleted
  {
    const { state, app, ad } = makeDualHost();
    delete state.chars[0].globalLore[0].id;
    state.chars[0].globalLore.push({ ...state.chars[0].globalLore[0], content: 'different' });
    const prop = { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'RENAME' };
    const prev = await ad.previewProposal(prop, { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' });
    assert.equal(prev.hostBinding.pinnedLore.relaxedUniqueAtPreview, false);
    state.chars[0].globalLore.shift();
    await assert.rejects(
      () => ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }),
      /동일한 메타데이터의 로어북/
    );
    assert.equal(state.chars[0].globalLore[0].comment, 'lore1');
    await app.destroy();
  }

  // 7) H-03: activationPercent, non-fieldKey content, mode:'folder' content wipe, folderIndex pinning, insertorder normalization, and dedicated paths (Lua/Persona/Config)
  {
    const loreTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    const baseUpdate = { action: 'update_lorebook', scope: 'character', loreIndex: 0 };

    // activationPercent conflict
    {
      const { state, app, ad } = makeDualHost();
      const prop = { ...baseUpdate, activationPercent: 75 };
      const prev = await ad.previewProposal(prop, loreTarget);
      state.chars[0].globalLore[0].activationPercent = 80;
      await assert.rejects(() => ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }), /직접 수정/);
      await app.destroy();
    }

    // fieldKey:'comment' with explicit content overwrite
    {
      const { state, app, ad } = makeDualHost();
      const prop = { ...baseUpdate, fieldKey: 'comment', comment: 'Revised', content: 'overwrite' };
      const prev = await ad.previewProposal(prop, loreTarget);
      state.chars[0].globalLore[0].content = 'manual';
      await assert.rejects(() => ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }), /직접 수정/);
      await app.destroy();
    }

    // mode:'folder' clears content -> blocks if content manually changed after preview
    {
      const { state, app, ad } = makeDualHost();
      const prop = { ...baseUpdate, mode: 'folder' };
      const prev = await ad.previewProposal(prop, loreTarget);
      state.chars[0].globalLore[0].content = 'manual';
      await assert.rejects(() => ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding }), /직접 수정/);
      await app.destroy();
    }

    // fieldKey:'insertorder' numeric normalization: unchanged succeeds, manually edited blocks
    {
      const { state, app, ad } = makeDualHost();
      const prop = { ...baseUpdate, fieldKey: 'insertorder', insertorder: 200 };
      const prev = await ad.previewProposal(prop, loreTarget);
      await ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
      assert.equal(state.chars[0].globalLore[0].insertorder, 200);

      const prop2 = { ...baseUpdate, fieldKey: 'insertorder', insertorder: 300 };
      const prev2 = await ad.previewProposal(prop2, loreTarget);
      state.chars[0].globalLore[0].insertorder = 250;
      await assert.rejects(() => ad.applyProposal(prop2, prev2.target, { hostBinding: prev2.hostBinding }), /직접 수정/);
      await app.destroy();
    }

    // folderIndex destination pinned to folder key even if folders swap before apply
    {
      const { state, app, ad } = makeDualHost();
      state.chars[0].globalLore.push(
        { mode: 'folder', key: 'F1', comment: 'folder1' },
        { mode: 'folder', key: 'F2', comment: 'folder2' }
      );
      const prop = { ...baseUpdate, folderIndex: 1 };
      const prev = await ad.previewProposal(prop, loreTarget);
      assert.equal(prev.hostBinding.pinnedFolderKey, 'F1');
      [state.chars[0].globalLore[1], state.chars[0].globalLore[2]] = [state.chars[0].globalLore[2], state.chars[0].globalLore[1]];
      await ad.applyProposal(prop, prev.target, { hostBinding: prev.hostBinding });
      assert.equal(state.chars[0].globalLore[0].folder, 'F1', 'must move into pinned F1, not swapped F2');
      await app.destroy();
    }

    // Dedicated paths (Lua, Persona, Config) honor beforeFields on replace_text
    {
      const { state, db, app, ad } = makeDualHost();
      const repl = { action: 'replace_text', title: 'rep', content: 'NEW' };

      const luaPrev = await ad.previewProposal(repl, { targetKind: 'char_lua' });
      state.chars[0].triggerscript = [{ type: 'start', effect: [{ type: 'triggerlua', code: 'MANUAL_LUA' }] }];
      await assert.rejects(() => ad.applyProposal(repl, luaPrev.target, { hostBinding: luaPrev.hostBinding }), /직접 수정/);

      const persPrev = await ad.previewProposal(repl, { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' });
      db.personas[0].personaPrompt = 'MANUAL_PERSONA';
      await assert.rejects(() => ad.applyProposal(repl, persPrev.target, { hostBinding: persPrev.hostBinding }), /직접 수정/);

      const cfgPrev = await ad.previewProposal(repl, { targetKind: 'config', fieldKey: 'customCSS' });
      db.customCSS = 'MANUAL_CSS';
      await assert.rejects(() => ad.applyProposal(repl, cfgPrev.target, { hostBinding: cfgPrev.hostBinding }), /직접 수정/);
      await app.destroy();
    }
  }

  // 8) P0 boundary cases from Astra final verification:
  // 8a) H-03: explicit targetCharIndex:0, delete_lorebook, and between-read TOCTOU reorder still pin L1 (never touch L2)
  for (const mode of ['explicit-char', 'delete', 'between-replace', 'between-update']) {
    const { state, api, app, ad } = makeDualHost();
    state.chars[0].globalLore.push({ id: 'L2', comment: 'lore2', content: 'NOT_A' });
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app._maxCallsOverride = 2;
    const prop = mode === 'explicit-char'
      ? { action: 'update_lorebook', scope: 'character', loreIndex: 0, targetCharIndex: 0, content: 'NEW_L1' }
      : mode === 'delete'
        ? { action: 'delete_lorebook', scope: 'character', loreIndex: 0 }
        : mode === 'between-update'
          ? { action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'NEW_L1' }
          : { action: 'replace_text', title: 'rep', content: 'NEW_L1' };
    let reads = 0;
    api.runLLMModel = async () => {
      if (mode.startsWith('between-')) {
        api.getCharacter = async () => {
          if (++reads === 2) state.chars[0].globalLore.reverse();
          return structuredClone(state.chars[state.ci]);
        };
      } else {
        state.chars[0].globalLore.reverse();
      }
      return proposalBlock(prop);
    };
    await app.sendMessage('update or delete first lore');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true, `${mode}: preview must succeed on pinned L1`);
    await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    if (mode === 'delete') {
      assert.deepEqual(state.chars[0].globalLore.map(e => e.id), ['L2'], 'delete_lorebook must delete L1 and keep L2');
    } else {
      const l2 = state.chars[0].globalLore.find(e => e.id === 'L2');
      const l1 = state.chars[0].globalLore.find(e => e.id === 'L1');
      assert.equal(l2.content, 'NOT_A', `${mode}: L2 must remain untouched`);
      assert.equal(l1.content, 'NEW_L1', `${mode}: L1 must receive the edit`);
    }
    await app.destroy();
  }

  // 8b) H-04: comment-focus must NOT unlock unseen 21K content overwrite, and mode:'folder' must block wiping truncated content
  for (const mode of ['comment-wipe', 'folder-wipe']) {
    const { state, api, app } = makeDualHost();
    const unseenBody = 'UNSEEN-' + 'z'.repeat(21500) + '-TAIL';
    state.chars[0].globalLore[0].content = unseenBody;
    app.manualTarget = mode === 'comment-wipe'
      ? { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'comment' }
      : { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app._maxCallsOverride = 2;
    let hasFullBody = false;
    api.runLLMModel = async (req) => {
      if (req.messages.some(m => String(m.content || '').includes(unseenBody))) hasFullBody = true;
      return proposalBlock(
        mode === 'comment-wipe'
          ? { action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'WIPED' }
          : { action: 'update_lorebook', scope: 'character', loreIndex: 0, mode: 'folder' }
      );
    };
    await app.sendMessage('edit lore');
    assert.equal(hasFullBody, false, `${mode}: 21K body must NOT have been sent in full to the model`);
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'folder-wipe') {
      assert.equal(item.pinnedTarget.contentTruncated, true, 'folder-wipe: 21K body must be flagged contentTruncated');
    }
    assert.equal(item.preview.ok, false, `${mode}: must block overwriting/wiping unseen 21K lorebook content`);
    await app.destroy();
  }

  // 8c) H-01: test_regex_cbs({}) and list_items({ kind: 'lorebooks', scope: 'chat' }) block chat switch with zero leak
  for (const [toolName, args] of [['test_regex_cbs', {}], ['list_items', { kind: 'lorebooks', scope: 'chat' }]]) {
    const { state, api, app } = makeDualHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    let calls = 0;
    api.runLLMModel = async () => {
      calls++;
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return toolBlock(toolName, args);
    };
    await app.sendMessage('inspect chat');
    assert.equal(calls, 1, `${toolName}(${JSON.stringify(args)}): must abort before leaking switched chat into call 2`);
    assert.match(app.messages.at(-1).error, /다른 채팅으로 전환/);
    await app.destroy();
  }

  // 8d) H-04: read_item tool-acquired full-text unlock is revoked if evicted from context by later budget trimming
  {
    const { state, api, app } = makeDualHost();
    const body = 'TOOL_LORE_BEGIN_' + 'v'.repeat(11000) + '_TOOL_LORE_END';
    state.chars[0].globalLore[0].content = body;
    state.chars[0].globalLore.push(
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `XX${i}`,
        comment: `entry${i}${'x'.repeat(200)}`,
        key: `k${i}`,
        content: 'abc'.repeat(300),
      }))
    );
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app.settings.maxRequestChars = 48000;
    app._maxCallsOverride = 4;
    app.presetState = {
      ...newPresetState(),
      mode: 'preset',
      preset: normalizePreset({
        name: 'EvictToolPreset',
        promptTemplate: [
          { type: 'plain', name: 'system', role: 'system', text: 'a'.repeat(30000) },
          { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          { type: 'plain', name: 'end', role: 'system', text: 'END' },
        ],
      }),
    };
    let n = 0;
    let call4HasBody = true;
    api.runLLMModel = async (req) => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      if (n === 2) return toolBlock('list_items', { kind: 'lorebook', scope: 'character', limit: 50 });
      if (n === 3) return toolBlock('list_items', { kind: 'lorebook', scope: 'character', offset: 10, limit: 50 });
      call4HasBody = req.messages.some(m => String(m.content || '').includes('TOOL_LORE_END'));
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'WIPED' });
    };
    await app.sendMessage('edit lore');
    assert.equal(call4HasBody, false, 'call 4 must have evicted read_item lorebook body');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'evicted tool-acquired lorebook full overwrite must be blocked');
    await app.destroy();
  }

  // 8e) H-03 (Medium): mixed update_persona (name + edits) blocks manual name edit while allowing edits on personaPrompt
  {
    const { db, app, ad } = makeDualHost();
    const mixed = {
      action: 'update_persona',
      personaIndex: 0,
      name: 'Renamed',
      edits: [{ before: 'orig', after: 'patched' }],
    };
    const prev = await ad.previewProposal(mixed, { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' });
    assert.equal(prev.ok, true);
    db.personas[0].name = 'USER_MANUAL_NAME';
    await assert.rejects(
      () => ad.applyProposal(mixed, prev.target, { hostBinding: prev.hostBinding }),
      /직접 수정/
    );
    assert.equal(db.personas[0].name, 'USER_MANUAL_NAME');
    await app.destroy();
  }

  // 8f) H-03 (Medium): config replace_text & patch_text use a single DB read (no re-read TOCTOU),
  // blocking replace_text on manual edit and preserving non-overlapping manual edits on patch_text
  {
    const { db, api, app, ad } = makeDualHost();
    const repl = { action: 'replace_text', title: 'css', content: 'NEW_CSS' };
    const prev = await ad.previewProposal(repl, { targetKind: 'config', fieldKey: 'customCSS' });
    let readCount = 0;
    api.getDatabase = async () => {
      readCount++;
      db.customCSS = 'MANUAL_RACE_CSS';
      return structuredClone(db);
    };
    await assert.rejects(
      () => ad.applyProposal(repl, prev.target, { hostBinding: prev.hostBinding }),
      /직접 수정/
    );
    assert.equal(readCount, 1, 'config replace_text must only read DB once during apply');
    assert.equal(db.customCSS, 'MANUAL_RACE_CSS');

    db.customCSS = 'orig-css';
    api.getDatabase = async () => structuredClone(db);
    const patch = { action: 'patch_text', title: 'css patch', edits: [{ before: 'orig', after: 'new' }] };
    const patchPrev = await ad.previewProposal(patch, { targetKind: 'config', fieldKey: 'customCSS' });
    let patchReads = 0;
    api.getDatabase = async () => {
      patchReads++;
      db.customCSS = 'orig-css-MANUAL';
      return structuredClone(db);
    };
    await ad.applyProposal(patch, patchPrev.target, { hostBinding: patchPrev.hostBinding });
    assert.equal(patchReads, 1, 'config patch_text must apply on single final DB read');
    assert.equal(db.customCSS, 'new-css-MANUAL', 'non-overlapping manual edit must be preserved');
    await app.destroy();
  }

  // 9) Final P0 boundary hardening:
  // 9a) H-03/H-04: free-talk read_item(L1) -> reorder/edit -> update_lorebook/delete_lorebook never overwrites/deletes L2 or modified L1
  for (const mode of ['tool-reorder', 'tool-delete', 'tool-change', 'user-edit-large']) {
    const { state, api, app, ad } = makeDualHost();
    const hidden = 'HIDDEN-' + 'Q'.repeat(21500) + '-TAIL';
    state.chars[0].globalLore[0].content = 'SOURCE-' + 'Z'.repeat(900) + '-TAIL';
    state.chars[0].globalLore.push({ id: 'L2', comment: 'lore2', key: 'k2', content: hidden });
    app.manualTarget = mode === 'user-edit-large'
      ? { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' }
      : { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (mode.startsWith('tool-') && n === 1) {
        return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      }
      if (mode === 'tool-reorder' || mode === 'tool-delete') {
        state.chars[0].globalLore.reverse();
      } else {
        state.chars[0].globalLore[0].content = hidden;
      }
      return proposalBlock(
        mode === 'tool-delete'
          ? { action: 'delete_lorebook', scope: 'character', loreIndex: 0 }
          : { action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'NEW_L1' }
      );
    };
    await app.sendMessage('edit lore');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'tool-change' || mode === 'user-edit-large') {
      assert.equal(item.preview.ok, false, `${mode}: in-flight modified lorebook must block full overwrite`);
      assert.equal(state.chars[0].globalLore[0].content, hidden);
    } else if (mode === 'tool-delete') {
      assert.equal(item.preview.ok, true);
      await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
      assert.deepEqual(state.chars[0].globalLore.map(e => e.id), ['L2'], 'tool-delete must delete L1 and keep L2');
    } else {
      assert.equal(item.preview.ok, true);
      await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
      assert.equal(state.chars[0].globalLore.find(e => e.id === 'L2').content, hidden, 'tool-reorder must leave L2 21K untouched');
      assert.equal(state.chars[0].globalLore.find(e => e.id === 'L1').content, 'NEW_L1', 'tool-reorder must update L1');
    }
    await app.destroy();
  }

  // 9b) H-01: explicit targetCharIndex:0 + implicit active chat AND implicit CBS execution in test_regex_cbs block chat switch
  for (const [toolName, args, shouldBlock] of [
    ['test_regex_cbs', { targetCharIndex: 0 }, true],
    ['test_regex_cbs', { text: '{{getvar::foo}}' }, true],
    ['test_regex_cbs', { text: 'hola', regex: { in: 'hola', out: '{{getvar::foo}}' } }, true],
    ['list_items', { kind: 'lorebooks', scope: 'chat', targetCharIndex: 0 }, true],
    ['read_item', { kind: 'memory', targetCharIndex: 0 }, true],
    ['test_regex_cbs', { text: 'plain-no-cbs' }, false],
  ]) {
    const { state, api, app } = makeDualHost();
    api.parseRisuChat = async () => state.chars[state.ci].chats[state.ti].scriptstate.$var;
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    let calls = 0;
    api.runLLMModel = async () => {
      calls++;
      if (calls === 1) {
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return toolBlock(toolName, args);
      }
      return 'done';
    };
    await app.sendMessage('inspect');
    if (shouldBlock) {
      assert.equal(calls, 1, `${toolName}(${JSON.stringify(args)}): must block chat switch`);
      assert.match(app.messages.at(-1).error, /다른 채팅으로 전환/);
    } else {
      assert.equal(calls, 2, `${toolName}(${JSON.stringify(args)}): pure plain text test_regex_cbs stays allowed`);
    }
    await app.destroy();
  }

  // 9c) H-03: scope-irrelevant targetChatIndex on character lorebook must NOT bypass L1 re-identification
  for (const action of ['update_lorebook', 'delete_lorebook']) {
    const { state, api, app, ad } = makeDualHost();
    state.chars[0].globalLore.push({ id: 'L2', comment: 'lore2', content: 'KEEP_L2' });
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    api.runLLMModel = async () => {
      state.chars[0].globalLore.reverse();
      return proposalBlock(
        action === 'delete_lorebook'
          ? { action: 'delete_lorebook', scope: 'character', loreIndex: 0, targetChatIndex: 1 }
          : { action: 'update_lorebook', scope: 'character', loreIndex: 0, targetChatIndex: 1, content: 'NEW_L1' }
      );
    };
    await app.sendMessage('edit lore');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    if (action === 'delete_lorebook') {
      assert.deepEqual(state.chars[0].globalLore.map(e => e.id), ['L2']);
    } else {
      assert.equal(state.chars[0].globalLore.find(e => e.id === 'L2').content, 'KEEP_L2');
      assert.equal(state.chars[0].globalLore.find(e => e.id === 'L1').content, 'NEW_L1');
    }
    await app.destroy();
  }

  // 9d) H-03 (Medium): persona same-field full value + fieldEdits/edits rejected; post-preview mode:'folder' switch blocked
  {
    const { state, app, ad } = makeDualHost();
    const badPersona = {
      action: 'update_persona',
      personaIndex: 0,
      name: 'FullName',
      fieldKey: 'name',
      fieldEdits: [{ before: 'P1', after: 'Patched' }],
    };
    const pPrev = await ad.previewProposal(badPersona, { targetKind: 'persona', personaIndex: 0, fieldKey: 'name' });
    assert.equal(pPrev.ok, false, 'same-field full value + fieldEdits must be rejected in preview');
    await assert.rejects(() => ad.applyProposal(badPersona, { targetKind: 'persona', personaIndex: 0, fieldKey: 'name' }), /동시에 지정/);

    const metaOnly = { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'Renamed' };
    const lPrev = await ad.previewProposal(metaOnly, { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' });
    assert.equal(lPrev.ok, true);
    state.chars[0].globalLore[0].mode = 'folder';
    state.chars[0].globalLore[0].content = 'MANUAL_AFTER_FOLDER';
    await assert.rejects(
      () => ad.applyProposal(metaOnly, lPrev.target, { hostBinding: lPrev.hostBinding }),
      /직접 수정|폴더 상태/
    );
    assert.equal(state.chars[0].globalLore[0].content, 'MANUAL_AFTER_FOLDER');
    await app.destroy();
  }

  // 10) Final composite P0 scenarios from Astra review:
  // 10a) H-03/H-04 ①: applyAllProposals / _repreviewSiblingProposals must NEVER resurrect a TARGET_CHANGED-blocked proposal
  {
    const { state, api, app } = makeDualHost();
    const source = 'SOURCE-' + 'Z'.repeat(500);
    const manualBody = 'USER_MANUAL_EDIT_' + 'Q'.repeat(1500);
    state.chars[0].globalLore[0].content = source;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      state.chars[0].globalLore[0].content = manualBody;
      return (
        proposalBlock({ action: 'create_lorebook', scope: 'character', title: 'add lore', comment: 'Added', key: 'knew', content: 'new' }) +
        '\n' +
        proposalBlock({ action: 'update_lorebook', scope: 'character', title: 'overwrite L1', loreIndex: 0, content: 'WIPED' })
      );
    };
    await app.sendMessage('create and update lore');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 2);
    assert.equal(msg.proposals[0].preview.ok, true);
    assert.equal(msg.proposals[1].preview.ok, false);
    assert.equal(msg.proposals[1].preview.code, 'TARGET_CHANGED');
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true);
    assert.equal(msg.proposals[1].applied, false, 'TARGET_CHANGED sibling must NEVER be resurrected and applied by applyAllProposals');
    assert.equal(msg.proposals[1].preview.ok, false);
    assert.equal(state.chars[0].globalLore[0].content, manualBody, 'manual edit on L1 must remain intact');
    await app.destroy();
  }

  // 10b) H-03/H-04 ②: repeat read_item at same index (swap / content edit -> outlineOnly revokes full permission; unchanged keeps it)
  for (const mode of ['repeat-swap', 'repeat-same', 'repeat-positive']) {
    const { state, api, app, ad } = makeDualHost();
    const hidden = 'HIDDEN-' + 'Q'.repeat(21500) + '-TAIL';
    const source = 'SOURCE-' + 'Z'.repeat(900) + '-TAIL';
    state.chars[0].globalLore[0].content = source;
    state.chars[0].globalLore.push({ id: 'L2', comment: 'lore2', key: 'k2', content: hidden });
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      if (n === 2) {
        if (mode === 'repeat-swap') state.chars[0].globalLore.reverse();
        if (mode === 'repeat-same') state.chars[0].globalLore[0].content = hidden;
        return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0, outlineOnly: true });
      }
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'NEW_BODY' });
    };
    await app.sendMessage('edit lore');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'repeat-positive') {
      assert.equal(item.preview.ok, true, 'repeat-positive: unchanged entry previously read full stays allowed');
      await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
      assert.equal(state.chars[0].globalLore[0].content, 'NEW_BODY');
    } else {
      assert.equal(item.preview.ok, false, `${mode}: stale full permission must be revoked after partial re-read of different/changed entry`);
      const intact = mode === 'repeat-swap' ? state.chars[0].globalLore[0].content : state.chars[0].globalLore[0].content;
      assert.equal(intact, hidden);
    }
    await app.destroy();
  }

  // 10c) H-03 ③: module reorder [M0, M1] -> [M1, M0] after read_item re-locates M0 by moduleId and never overwrites M1
  {
    const { db, api, app, ad } = makeDualHost();
    const hidden = 'HIDDEN-M1-' + 'Q'.repeat(21500);
    db.modules = [
      { id: 'M0', name: 'Mod0', lorebook: [{ id: 'm0a', comment: 'ML0', content: 'ml0-orig' }], trigger: [], regex: [] },
      { id: 'M1', name: 'Mod1', lorebook: [{ id: 'm1a', comment: 'ML1', content: hidden }], trigger: [], regex: [] },
    ];
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 });
      db.modules.reverse();
      return proposalBlock({ action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'NEW_M0' });
    };
    await app.sendMessage('edit module lore');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await ad.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    assert.equal(db.modules.find(m => m.id === 'M1').lorebook[0].content, hidden, 'M1 unseen body must stay untouched');
    assert.equal(db.modules.find(m => m.id === 'M0').lorebook[0].content, 'NEW_M0', 'M0 must be updated at its new index');
    await app.destroy();
  }

  // 10d) H-03 ④: delete_lorebook preserves stable id (refuses clone with different id) and blocks in-flight content edits
  {
    const { state, api, app, ad } = makeDualHost();
    const delProp = { action: 'delete_lorebook', scope: 'character', loreIndex: 0 };
    const prev = await ad.previewProposal(delProp, { targetKind: 'char_lorebook', loreIndex: 0 });
    assert.equal(prev.ok, true);
    assert.equal(prev.hostBinding.deleteLore.id, 'L1');
    // Insert a clone with identical metadata/content but DIFFERENT id at index 0, shifting L1 to index 1
    state.chars[0].globalLore.unshift({ ...state.chars[0].globalLore[0], id: 'CLONE_DIFF_ID' });
    await ad.applyProposal(delProp, prev.target, { hostBinding: prev.hostBinding });
    assert.deepEqual(
      state.chars[0].globalLore.map(e => e.id),
      ['CLONE_DIFF_ID'],
      'delete_lorebook must delete L1 by stable id, NOT the identical clone with a different id at index 0'
    );

    // In-flight content change between read_item and delete_lorebook preview blocks with TARGET_CHANGED
    state.chars[0].globalLore = [{ id: 'L1', comment: 'lore1', key: 'ka', content: 'ORIG_DEL' }];
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      state.chars[0].globalLore[0].content = 'USER_EDITED_BEFORE_DELETE';
      return proposalBlock({ action: 'delete_lorebook', scope: 'character', loreIndex: 0 });
    };
    await app.sendMessage('delete lore');
    const delItem = app.messages.at(-1).proposals[0];
    assert.equal(delItem.preview.ok, false);
    assert.equal(delItem.preview.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 10e) H-01 ⑤: scope-ignoring chat tools, audit_workspace(targetChatIndex), and post-regex synthesized CBS block chat switch leaks
  {
    for (const [toolName, args] of [
      ['read_item', { kind: 'memory', scope: 'module' }],
      ['read_chat', { scope: 'module' }],
      ['test_regex_cbs', { text: '{getvar::foo}', regex: { in: '^(.+)$', out: '{$1}' } }],
    ]) {
      const { state, api, app } = makeDualHost();
      api.parseRisuChat = async () => state.chars[state.ci].chats[state.ti].scriptstate.$var;
      app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
      let calls = 0;
      api.runLLMModel = async () => {
        calls++;
        if (calls === 1) {
          state.ti = 1;
          state.chars[0].chatPage = 1;
          return toolBlock(toolName, args);
        }
        return 'done';
      };
      await app.sendMessage('inspect');
      assert.equal(calls, 1, `${toolName}(${JSON.stringify(args)}): must abort on chat switch with zero leak`);
      assert.match(app.messages.at(-1).error, /다른 채팅으로 전환|대상이 변경/);
      await app.destroy();
    }

    // audit_workspace with explicit targetChatIndex:0 must inspect chat 0 (never chat 1!)
    const { state, api, app } = makeDualHost();
    state.chars[0].chats[1].localLore[0].folder = 'missing-folder';
    state.chars[0].chats[1].localLore[0].content = '{{unclosed';
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    let calls = 0;
    let call2Text = '';
    api.runLLMModel = async (req) => {
      calls++;
      if (calls === 1) {
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return toolBlock('audit_workspace', { scope: 'chat', targetChatIndex: 0 });
      }
      call2Text = String(req.messages.at(-1)?.content || '');
      return 'done';
    };
    await app.sendMessage('audit chat 0');
    assert.equal(calls, 2);
    assert.equal(/ChatA1|lore1/.test(call2Text), false, 'audit_workspace(targetChatIndex:0) must read chat 0, never chat 1');
    await app.destroy();
  }
});

test('P0 Review #7 hardening: persistent block codes & directFocus separation, post-clipping revocation, staged-pipeline pins, ID-less delete uniqueness, and scope parity', async () => {
  const toolBlock = (tool, args = {}) => '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) => '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';

  function makeHost({ withStorage = false } = {}) {
    const storage = withStorage ? createMemoryStorage() : null;
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        { id: 'MOD_0', name: 'ModZero', lorebook: [{ id: 'ML0', comment: 'mod0-lore', key: 'm0', content: 'MOD0_ORIG' }] },
      ],
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `desc${c}`,
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `BODY_${c}_L1` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `BODY_${c}_L2` },
        ],
        chats: [
          { id: `${c}_chat0`, name: `Chat${c}0`, note: `note${c}0`, localLore: [], message: [] },
        ],
      })),
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({ modules: structuredClone(state.modules), characters: structuredClone(state.chars), temperature: 50 }),
      setDatabase: async (p) => { if (p?.modules) state.modules = structuredClone(p.modules); },
      ...(storage ? { pluginStorage: storage } : {}),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, storage };
  }

  // 11a) H-03/H-04 ①: Reloaded TARGET_CHANGED & outlineOnly partial-read siblings stay blocked across applyAllProposals,
  // while genuine prerequisite dependencies (folder creation -> entry in folder) still re-preview and apply!
  {
    // Part A: TARGET_CHANGED persisted across startNewConversation -> switchConversation -> applyAllProposals
    const { state, api, app } = makeHost({ withStorage: true });
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      state.chars[0].globalLore[0].content = 'USER_MANUAL_EDIT_A';
      return [
        proposalBlock({ action: 'create_lorebook', scope: 'character', comment: 'NEW_LORE', key: 'nk', content: 'NEW_BODY' }),
        proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'STALE_OVERWRITE' }),
      ].join('\n');
    };
    await app.sendMessage('update lore');
    await app.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
    const convId = app.activeConversationId;
    assert.equal(app.messages.at(-1).proposals[1].preview.code, 'TARGET_CHANGED');

    // Switch to new conversation and reload original conversation
    await app.startNewConversation({ saveCurrent: true });
    await app.loadConversationById(convId);
    const reloadedMsg = app.messages.at(-1);
    assert.equal(reloadedMsg.proposals[1].preview.code, 'TARGET_CHANGED', 'preview.code must persist across reload');
    assert.ok(Array.isArray(reloadedMsg._readLorePins) && reloadedMsg._readLorePins.length > 0, '_readLorePins must persist across reload');

    await app.applyAllProposals(reloadedMsg);
    assert.equal(reloadedMsg.proposals[0].applied, true, 'create_lorebook succeeds');
    assert.equal(reloadedMsg.proposals[1].applied, false, 'reloaded TARGET_CHANGED sibling must NOT resurrect');
    assert.equal(state.chars[0].globalLore[0].content, 'USER_MANUAL_EDIT_A');
    await app.destroy();

    // Part B: outlineOnly partial read of 21,512-char lorebook + create_lorebook sibling must NEVER be misread as directFocus
    const h2 = makeHost();
    const bigBody = 'PARTIAL_HEAD_' + 'x'.repeat(21486) + '_PARTIAL_TAIL';
    h2.state.chars[0].globalLore[0].content = bigBody;
    h2.app.manualTarget = { targetKind: 'general', freeTalk: true };
    h2.app._maxCallsOverride = 2;
    let n2 = 0;
    h2.api.runLLMModel = async () => {
      n2++;
      if (n2 === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0, outlineOnly: true });
      return [
        proposalBlock({ action: 'create_lorebook', scope: 'character', comment: 'SIBLING_NEW', key: 'sn', content: 'OK' }),
        proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'TRUNCATED_WIPE' }),
      ].join('\n');
    };
    await h2.app.sendMessage('replace big lore');
    const m2 = h2.app.messages.at(-1);
    assert.equal(m2.proposals[1].preview.ok, false);
    assert.equal(m2.proposals[1].preview.code, 'TRUNCATED_OVERWRITE');
    await h2.app.applyAllProposals(m2);
    assert.equal(m2.proposals[0].applied, true);
    assert.equal(m2.proposals[1].applied, false, 'outlineOnly partial-read overwrite must stay blocked after sibling create_lorebook');
    assert.equal(h2.state.chars[0].globalLore[0].content, bigBody);
    await h2.app.destroy();

    // Part C: Genuine prerequisite dependency (create folder -> create lorebook inside folder) still succeeds in applyAllProposals
    const h3 = makeHost();
    h3.app.manualTarget = { targetKind: 'general', freeTalk: true };
    h3.app._maxCallsOverride = 1;
    h3.api.runLLMModel = async () => [
      proposalBlock({ action: 'create_lorebook', scope: 'character', mode: 'folder', comment: 'WorldFolder' }),
      proposalBlock({ action: 'create_lorebook', scope: 'character', comment: 'InsideEntry', key: 'ie', content: 'hello', folderName: 'WorldFolder' }),
    ].join('\n');
    await h3.app.sendMessage('create folder and entry');
    const m3 = h3.app.messages.at(-1);
    assert.equal(m3.proposals[0].preview.ok, true);
    assert.equal(m3.proposals[1].preview.ok, false);
    assert.equal(m3.proposals[1].preview.code, 'DEPENDENCY_MISSING');
    assert.equal(m3.proposals[1].preview.repreviewable, true);
    await h3.app.applyAllProposals(m3);
    assert.equal(m3.proposals[0].applied, true);
    assert.equal(m3.proposals[1].applied, true, 'genuine prerequisite dependency sibling must re-preview and apply');
    await h3.app.destroy();
  }

  // 11b) H-04 ②: Tool result serialization clipping (>16,000 chars) sets pin.isFull=false and revokes stale full permission at same index
  {
    const { state, api, app } = makeHost();
    const hugeL2 = 'L2_HUGE_' + 'z'.repeat(21500) + '_END';
    state.chars[0].globalLore = [
      { id: 'L1', comment: 'L1', key: 'k1', content: 'SHORT_L1' },
      { id: 'L2', comment: 'L2', key: 'k2', content: hugeL2 },
    ];
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 });
      if (n === 2) {
        // Reorder so huge L2 moves into index 0, then request maxChars:30000 which gets clipped at 16,000!
        state.chars[0].globalLore.reverse();
        return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0, maxChars: 30000 });
      }
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'WIPED_L2' });
    };
    await app.sendMessage('read and replace');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'clipped tool serialization must revoke stale full permission at index 0');
    assert.equal(item.preview.code, 'TRUNCATED_OVERWRITE');
    assert.equal(state.chars[0].globalLore[0].content, hugeL2);
    await app.destroy();
  }

  // 11c) H-03/H-04 ③: Staged pipeline (`batch_proposals`) enforces lore pins, manual-edit conflict, delete pins, and Step 2 -> Step 3 eviction
  {
    // Subcase 1 & 3: Step 3 reads L1 -> reorder [L2, L1] -> update_lorebook & delete_lorebook target L1 (NOT L2!)
    for (const action of ['update_lorebook', 'delete_lorebook']) {
      const { state, api, app } = makeHost();
      app.manualTarget = { targetKind: 'general', freeTalk: true };
      app.settings.confirmLargePlan = false;
      let stepCall = 0;
      api.runLLMModel = async () => {
        stepCall++;
        if (stepCall === 1) {
          return planBlock({
            mode: 'batch_proposals',
            goal: `pipeline ${action}`,
            step2Tasks: [],
            step3Tasks: [
              {
                label: 'batch1',
                instruction: 'edit lore 0',
                readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }],
              },
            ],
          });
        }
        // Reorder [L1, L2] -> [L2, L1] right after Step 3 read_item(L1)
        state.chars[0].globalLore.reverse();
        return proposalBlock(
          action === 'delete_lorebook'
            ? { action: 'delete_lorebook', scope: 'character', loreIndex: 0 }
            : { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'L1_UPDATED' }
        );
      };
      await app.sendMessage('run pipeline');
      const item = app.messages.at(-1).proposals[0];
      assert.equal(item.preview.ok, true, `pipeline ${action} must re-identify L1 after reorder`);
      await app.adapter.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
      if (action === 'delete_lorebook') {
        assert.deepEqual(state.chars[0].globalLore.map(e => e.id), ['A_L2'], 'pipeline delete_lorebook must delete L1, keeping L2');
      } else {
        assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L1').comment, 'L1_UPDATED');
        assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').comment, 'L2');
      }
      await app.destroy();
    }

    // Subcase 2: Step 3 reads L1 -> user manually edits L1 -> full overwrite blocked with TARGET_CHANGED
    {
      const { state, api, app } = makeHost();
      app.manualTarget = { targetKind: 'general', freeTalk: true };
      app.settings.confirmLargePlan = false;
      let stepCall = 0;
      api.runLLMModel = async () => {
        stepCall++;
        if (stepCall === 1) {
          return planBlock({
            mode: 'batch_proposals',
            goal: 'pipeline edit conflict',
            step2Tasks: [],
            step3Tasks: [
              {
                label: 'batch1',
                instruction: 'rewrite L1',
                readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }],
              },
            ],
          });
        }
        state.chars[0].globalLore[0].content = 'USER_CONCURRENT_EDIT';
        return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'OVERWRITE_L1' });
      };
      await app.sendMessage('run pipeline edit');
      const item = app.messages.at(-1).proposals[0];
      assert.equal(item.preview.ok, false);
      assert.equal(item.preview.code, 'TARGET_CHANGED');
      await app.destroy();
    }

    // Subcase 4: Step 2 reads L1 full -> Step 3 prompt drops L1 body (summary only) -> full overwrite BLOCKED
    {
      const { state, api, app } = makeHost();
      state.chars[0].globalLore[0].content = 'FULL_STEP2_SECRET_' + 'm'.repeat(3000);
      app.manualTarget = { targetKind: 'general', freeTalk: true };
      app.settings.confirmLargePlan = false;
      let stepCall = 0;
      api.runLLMModel = async () => {
        stepCall++;
        if (stepCall === 1) {
          return planBlock({
            mode: 'batch_proposals',
            goal: 'step2 read then step3 overwrite without body',
            step2Tasks: [
              {
                label: 'analyze L1',
                readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }],
              },
            ],
            step3Tasks: [
              {
                label: 'propose without reading L1 again',
                instruction: 'overwrite L1',
                readCalls: [],
              },
            ],
          });
        }
        if (stepCall === 2) {
          return '<<<SUMMARY>>>\nL1 요약만 유지됨\n<<<END_SUMMARY>>>';
        }
        return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'UNSEEN_STEP3_OVERWRITE' });
      };
      await app.sendMessage('run step2->step3');
      const item = app.messages.at(-1).proposals[0];
      assert.equal(item.preview.ok, false, 'Step 2 full read evicted before Step 3 must block full overwrite');
      assert.equal(item.preview.code, 'TRUNCATED_OVERWRITE');
      await app.destroy();
    }
  }

  // 11d) H-03 ④: ID-less delete_lorebook scans full list (re-locates when activationPercent differs, refuses when identical duplicate inserted)
  {
    const { state, app, ad } = makeHost();
    state.chars[0].globalLore = [
      { comment: 'NoId', key: 'k', content: 'same-body', activationPercent: 30 },
    ];
    const delProp = { action: 'delete_lorebook', scope: 'character', loreIndex: 0 };
    const pr = await ad.previewProposal(delProp, { targetKind: 'general' });
    assert.equal(pr.ok, true);

    // Case A: Insert clone with DIFFERENT activationPercent at index 0 -> must re-locate & delete original L1 (30), keeping clone (90)
    state.chars[0].globalLore.unshift({ comment: 'NoId', key: 'k', content: 'same-body', activationPercent: 90 });
    await ad.applyProposal(delProp, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(state.chars[0].globalLore.length, 1);
    assert.equal(state.chars[0].globalLore[0].activationPercent, 90, 'must delete original L1 (30), NOT inserted clone (90)');

    // Case B: Insert 100% identical ID-less duplicate at index 0 -> must refuse loudly as ambiguous!
    state.chars[0].globalLore = [
      { comment: 'NoId2', key: 'k', content: 'exact-body', activationPercent: 50 },
    ];
    const pr2 = await ad.previewProposal(delProp, { targetKind: 'general' });
    assert.equal(pr2.ok, true);
    state.chars[0].globalLore.unshift({ comment: 'NoId2', key: 'k', content: 'exact-body', activationPercent: 50 });
    await assert.rejects(
      () => ad.applyProposal(delProp, pr2.target, { hostBinding: pr2.hostBinding }),
      /여러 개|특정할 수 없습니다/
    );
    assert.equal(state.chars[0].globalLore.length, 2, 'ambiguous ID-less delete must abort without deleting either entry');
    await app.destroy();
  }

  // 11e) H-01 ⑤: Scope normalization parity (`modules` rejected & not skipped; `MODULE` normalized to `module` in both inference and execution)
  {
    // Direct executeReadTool rejects invalid plural 'modules' explicitly instead of falling back to character
    const { ad, app } = makeHost();
    const badRead = await executeReadTool(ad, { tool: 'read_item', args: { kind: 'lorebook', scope: 'modules', loreIndex: 0 } }, {});
    assert.equal(badRead.ok, false);
    assert.match(badRead.result?.error || '', /지원하지 않는 scope/);
    const badList = await executeReadTool(ad, { tool: 'list_items', args: { kind: 'lorebook', scope: 'modules' } }, {});
    assert.equal(badList.ok, false);
    assert.match(badList.result?.error || '', /지원하지 않는 scope/);
    await app.destroy();

    // Char A -> B switch + `scope: 'modules'` must NOT skip binding check -> aborts on Call 1 with zero leak!
    {
      const { state, api, app } = makeHost();
      app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
      let calls = 0;
      api.runLLMModel = async () => {
        calls++;
        if (calls === 1) {
          state.ci = 1;
          return toolBlock('read_item', { kind: 'lorebook', scope: 'modules', loreIndex: 0 });
        }
        return 'done';
      };
      await app.sendMessage('check lore');
      assert.equal(calls, 1, 'invalid scope "modules" must NOT bypass binding check');
      assert.match(app.messages.at(-1).error, /다른 캐릭터로 전환|대상이 변경/);
      await app.destroy();
    }

    // Char A -> B switch + `scope: 'MODULE'` normalizes to `'module'` in BOTH inference AND execution -> reads module, NEVER leaks Char B!
    {
      const { state, api, app } = makeHost();
      app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
      let calls = 0;
      let call2Payload = '';
      api.runLLMModel = async (req) => {
        calls++;
        if (calls === 1) {
          state.ci = 1;
          return toolBlock('list_items', { kind: 'lorebook', scope: 'MODULE', moduleIndex: 0 });
        }
        call2Payload = String(req.messages.at(-1)?.content || '');
        return 'done';
      };
      await app.sendMessage('list module lore');
      assert.equal(calls, 2);
      assert.match(call2Payload, /mod0-lore/, 'uppercase MODULE must read module lorebook');
      assert.equal(/CharB|B_L1|BODY_B_L1/.test(call2Payload), false, 'uppercase MODULE must NEVER fall back to Char B');
      await app.destroy();
    }
  }
});

test('P0 Review #8 hardening: chunked_rewrite pin/scope, directFocus identity, consecutive-read evidence, DEPENDENCY_MISSING pin/reload, ID-less ambiguity, and Step 2 TDZ', async () => {
  const toolBlock = (tool, args = {}) => '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) => '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';

  function makeHost({ withStorage = false } = {}) {
    const storage = withStorage ? createMemoryStorage() : null;
    const state = {
      ci: 0,
      ti: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `desc${c}`,
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `SOURCE_${c}_L1_CONTENT` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `SOURCE_${c}_L2_CONTENT` },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_CHAT0`,
            localLore: [{ id: `${c}_CL0`, comment: 'CL0', key: 'ck0', content: `CHAT_LORE_${c}_0` }],
            message: [],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `SECRET_NOTE_${c}_CHAT1`,
            localLore: [{ id: `${c}_CL1`, comment: 'CL1', key: 'ck1', content: `SECRET_CHAT_LORE_${c}_1` }],
            message: [],
          },
        ],
      })),
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({ modules: [], characters: structuredClone(state.chars), temperature: 50 }),
      setDatabase: async () => {},
      ...(storage ? { pluginStorage: storage } : {}),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter, storage };
  }

  // 12a) High ①: chunked_rewrite (`current` and explicit `loreIndex:0`) re-identifies pinned L1 BEFORE reading source text
  for (const planTarget of [{ kind: 'current' }, { kind: 'lorebook', scope: 'character', loreIndex: 0 }]) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app.settings.confirmLargePlan = false;
    let callNum = 0;
    let seenSourceChunk = '';
    api.runLLMModel = async (req) => {
      callNum++;
      if (callNum === 1) {
        // Reorder [L1, L2] -> [L2, L1] while Call 1 is in-flight!
        state.chars[0].globalLore.reverse();
        return planBlock({
          mode: 'chunked_rewrite',
          goal: 'rewrite L1',
          target: planTarget,
          step2Tasks: [],
          chunkSizeChars: 4000,
        });
      }
      seenSourceChunk = String(req.messages.at(-1)?.content || '');
      return '<<<CHUNK>>>\nREWRITTEN_FROM_L1\n<<<END_CHUNK>>>';
    };
    await app.sendMessage('rewrite lore 1');
    assert.match(seenSourceChunk, /SOURCE_A_L1_CONTENT/, `chunked_rewrite(${planTarget.kind}) must transform L1 source, not L2`);
    assert.equal(/SOURCE_A_L2_CONTENT/.test(seenSourceChunk), false);
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.adapter.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L1').content, 'REWRITTEN_FROM_L1');
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').content, 'SOURCE_A_L2_CONTENT');
    await app.destroy();
  }

  // 12b) High ②: Free-talk chat switch before chunked_rewrite(authorNote / chat lorebook) aborts with ZERO leak & ZERO Call 2
  for (const planTarget of [
    { kind: 'authorNote' },
    { kind: 'lorebook', scope: 'chat', loreIndex: 0 },
  ]) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app.settings.confirmLargePlan = false;
    let calls = 0;
    let leaked = false;
    api.runLLMModel = async (req) => {
      calls++;
      if (calls === 1) {
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return planBlock({
          mode: 'chunked_rewrite',
          goal: 'rewrite chat target',
          target: planTarget,
          step2Tasks: [],
        });
      }
      leaked = /SECRET_NOTE_A_CHAT1|SECRET_CHAT_LORE_A_1/.test(JSON.stringify(req.messages));
      return '<<<CHUNK>>>\nBAD\n<<<END_CHUNK>>>';
    };
    await app.sendMessage('rewrite chat note');
    assert.equal(calls, 1, `chunked_rewrite(${planTarget.kind}) must abort before 2nd LLM call on chat switch`);
    assert.equal(leaked, false);
    assert.match(app.messages.at(-1).error, /다른 채팅으로 전환|대상이 변경/);
    await app.destroy();
  }

  // 12c) High ③: Reordered L2 moving into L1's focused index 0 must NOT inherit directFocus or L1's itemsShownFull!
  for (const propPatch of [
    { content: 'WIPED_L2_OVERWRITE' },
    { mode: 'folder' },
  ]) {
    const { state, api, app } = makeHost();
    const bigL2 = 'BIG_L2_START_' + 'q'.repeat(21500) + '_BIG_L2_END';
    state.chars[0].globalLore[1].content = bigL2;
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 1, outlineOnly: true });
      }
      // Swap [L1, L2] -> [L2, L1] so L2 now occupies index 0 (L1's original focused index!)
      state.chars[0].globalLore.reverse();
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 1, ...propPatch });
    };
    await app.sendMessage('edit lore 2');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `reordered L2 (${JSON.stringify(propPatch)}) must NOT inherit L1 directFocus`);
    assert.equal(item.preview.code, 'TRUNCATED_OVERWRITE');
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').content, bigL2);
    await app.destroy();
  }

  // 12d) High ④: Consecutive full reads at index 0 in Step 2 (after reorder OR body edit) preserve new evidence and block Step 3 overwrite when body omitted
  for (const mode of ['reorder', 'body_edit']) {
    const { state, api, app } = makeHost();
    state.chars[0].globalLore[0].content = 'STEP2_L1_BODY_' + 'a'.repeat(2000);
    state.chars[0].globalLore[1].content = 'STEP2_L2_BODY_' + 'b'.repeat(2000);
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app.settings.confirmLargePlan = false;
    let stepCall = 0;
    api.runLLMModel = async () => {
      stepCall++;
      if (stepCall === 1) {
        return planBlock({
          mode: 'batch_proposals',
          goal: `consecutive full read ${mode}`,
          step2Tasks: [
            { label: 'read 1', readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }] },
            { label: 'read 2', readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }] },
          ],
          step3Tasks: [
            { label: 'propose without body', instruction: 'overwrite lore 0', readCalls: [] },
          ],
        });
      }
      if (stepCall === 2) {
        if (mode === 'reorder') state.chars[0].globalLore.reverse();
        else state.chars[0].globalLore[0].content = 'STEP2_L1_EDITED_BODY_' + 'c'.repeat(2000);
        return '<<<SUMMARY>>>\n첫 번째 요약\n<<<END_SUMMARY>>>';
      }
      if (stepCall === 3) {
        return '<<<SUMMARY>>>\n두 번째 요약만 전달됨\n<<<END_SUMMARY>>>';
      }
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'OVERWRITE_WITHOUT_BODY' });
    };
    await app.sendMessage('consecutive read test');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `consecutive full read (${mode}) must NOT lose evidence and must block Step 3 overwrite`);
    assert.equal(item.preview.code, 'TRUNCATED_OVERWRITE');
    await app.destroy();
  }

  // 12e) High ⑤: DEPENDENCY_MISSING pins existing L1 + beforeFields BEFORE folder check (survives reorder, blocks manual edit, isolates per-proposal pins across reload)
  {
    // Part A: reorder [L1, L2] -> [L2, L1] before applyAllProposals -> moves L1 (NOT L2!)
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'create_lorebook', scope: 'character', mode: 'folder', comment: 'TargetFolder' }),
      proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'L1_MOVED', folderName: 'TargetFolder' }),
    ].join('\n');
    await app.sendMessage('move L1 into new folder');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals[1].preview.code, 'DEPENDENCY_MISSING');
    assert.ok(msg.proposals[1].hostBinding?.pinnedLore, 'DEPENDENCY_MISSING must pin existing L1 immediately');

    // Reorder before clicking applyAllProposals
    state.chars[0].globalLore.reverse();
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true);
    assert.equal(msg.proposals[1].applied, true);
    const l1 = state.chars[0].globalLore.find(e => e.id === 'A_L1');
    const l2 = state.chars[0].globalLore.find(e => e.id === 'A_L2');
    assert.equal(l1.comment, 'L1_MOVED', 'pinned L1 must be moved/renamed');
    assert.ok(l1.folder, 'L1 must be placed in TargetFolder');
    assert.equal(l2.comment, 'L2', 'L2 must remain completely untouched');
    assert.ok(!l2.folder, 'L2 must NOT be moved');
    await app.destroy();

    // Part B: manual edit to L1 comment before applyAllProposals -> sibling re-preview refuses with TARGET_CHANGED
    const h2 = makeHost();
    h2.app.manualTarget = { targetKind: 'general', freeTalk: true };
    h2.app._maxCallsOverride = 1;
    h2.api.runLLMModel = async () => [
      proposalBlock({ action: 'create_lorebook', scope: 'character', mode: 'folder', comment: 'TargetFolder' }),
      proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'L1_MOVED', folderName: 'TargetFolder' }),
    ].join('\n');
    await h2.app.sendMessage('move L1');
    h2.state.chars[0].globalLore[0].comment = 'USER_RENAMED_L1';
    await h2.app.applyAllProposals(h2.app.messages.at(-1));
    assert.equal(h2.app.messages.at(-1).proposals[1].applied, false, 'manual edit on L1 must block DEPENDENCY_MISSING re-preview');
    assert.equal(h2.state.chars[0].globalLore[0].comment, 'USER_RENAMED_L1');
    await h2.app.destroy();

    // Part C: Multi-batch pipeline + save/reload: Batch 1 pins L1 (DEPENDENCY_MISSING), Batch 2 reads L2 at index 0 after reorder -> reload & applyAll updates L1 (NOT L2!)
    const h3 = makeHost({ withStorage: true });
    h3.app.manualTarget = { targetKind: 'general', freeTalk: true };
    h3.app.settings.confirmLargePlan = false;
    let sc = 0;
    h3.api.runLLMModel = async () => {
      sc++;
      if (sc === 1) {
        return planBlock({
          mode: 'batch_proposals',
          goal: 'two batch folder move',
          step2Tasks: [],
          step3Tasks: [
            { label: 'b1', instruction: 'create folder + move L1', readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }] },
            { label: 'b2', instruction: 'inspect L2', readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: 0 } }] },
          ],
        });
      }
      if (sc === 2) {
        // Reorder right after Batch 1 outputs proposals so Batch 2 reads L2 at index 0!
        setTimeout(() => {}, 0);
        return [
          proposalBlock({ action: 'create_lorebook', scope: 'character', mode: 'folder', comment: 'BatchFolder' }),
          proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'L1_FOR_FOLDER', folderName: 'BatchFolder' }),
        ].join('\n');
      }
      return 'Batch 2 inspection done.';
    };
    // Intercept Batch 2 read by hooking getCharacter on the 2nd read_item call:
    // Actually reorder right before Batch 2 runs by reversing inside runLLMModel when sc === 2 after returning? No,
    // previewProposal runs right after sc === 2 returns, BEFORE Batch 2's readCalls! So hook readModules/getCharacter?
    // Even cleaner: reverse inside Batch 2's getCharacter call by checking sc === 2 after preview finishes!
    const origGetChar = h3.api.getCharacter;
    let reorderedForB2 = false;
    let readsAfterSc2 = 0;
    h3.api.getCharacter = async () => {
      if (sc === 2) {
        readsAfterSc2++;
        // First 2 reads after sc===2 are Batch 1's 2 previewProposal calls; 3rd read is Batch 2's read_item!
        if (readsAfterSc2 === 3 && !reorderedForB2) {
          reorderedForB2 = true;
          h3.state.chars[0].globalLore.reverse();
        }
      }
      return await origGetChar();
    };
    await h3.app.sendMessage('run two-batch move');
    assert.equal(reorderedForB2, true);
    await h3.app.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
    const savedId = h3.app.activeConversationId;
    await h3.app.startNewConversation({ saveCurrent: true });
    await h3.app.loadConversationById(savedId);
    const reloaded = h3.app.messages.at(-1);
    await h3.app.applyAllProposals(reloaded);
    assert.equal(h3.state.chars[0].globalLore.find(e => e.id === 'A_L1').content, 'L1_FOR_FOLDER', 'reloaded Batch 1 proposal must still apply to L1');
    assert.equal(h3.state.chars[0].globalLore.find(e => e.id === 'A_L2').content, 'SOURCE_A_L2_CONTENT', 'Batch 2 L2 read pin must NEVER hijack Batch 1 L1 proposal');
    await h3.app.destroy();
  }

  // 12f) High ⑥: ID-less delete refuses preview-time duplicates AND refuses ID-absent -> ID-present replacement
  {
    const { state, app, ad } = makeHost();
    state.chars[0].globalLore = [
      { comment: 'Dup', key: 'k', content: 'same', activationPercent: 50 },
      { comment: 'Dup', key: 'k', content: 'same', activationPercent: 50 },
    ];
    const delProp = { action: 'delete_lorebook', scope: 'character', loreIndex: 0 };
    const pr = await ad.previewProposal(delProp, { targetKind: 'general' });
    assert.equal(pr.ok, false, 'duplicate ID-less entries must be rejected at preview time');
    assert.equal(pr.code, 'AMBIGUOUS_DELETE');

    // Even if a binding with uniqueAtPreview:false reaches apply after A is mutated, it must NOT delete B
    state.chars[0].globalLore[0].content = 'edited-A';
    await assert.rejects(
      () => ad.applyProposal(
        delProp,
        { targetKind: 'char_lorebook', loreIndex: 0 },
        { hostBinding: { charIndex: 0, charId: 'A', deleteLore: { id: null, mode: 'normal', comment: 'Dup', key: 'k', secondkey: '', content: 'same', folder: '', uniqueAtPreview: false } } }
      ),
      /미리보기 시점부터|안전하게 삭제할 수 없습니다/
    );
    assert.equal(state.chars[0].globalLore.length, 2);

    // ID-less original replaced with same-content entry that HAS an id -> must refuse!
    state.chars[0].globalLore = [{ comment: 'NoId', key: 'k', content: 'body' }];
    const pr2 = await ad.previewProposal(delProp, { targetKind: 'general' });
    assert.equal(pr2.ok, true);
    state.chars[0].globalLore[0] = { id: 'BRAND_NEW_ID', comment: 'NoId', key: 'k', content: 'body' };
    await assert.rejects(
      () => ad.applyProposal(delProp, pr2.target, { hostBinding: pr2.hostBinding }),
      /이미 수정되었거나 삭제되었습니다/
    );
    assert.equal(state.chars[0].globalLore.length, 1);
    await app.destroy();
  }

  // 12g) Medium: Step 2 chat-switch binding failure aborts cleanly without TDZ ReferenceError on `partial`
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    app.settings.confirmLargePlan = false;
    let calls = 0;
    api.runLLMModel = async () => {
      calls++;
      if (calls === 1) {
        return planBlock({
          mode: 'batch_proposals',
          goal: 'step2 chat switch',
          step2Tasks: [
            { label: 'read note', readCalls: [{ tool: 'read_item', args: { kind: 'authorNote' } }] },
          ],
          step3Tasks: [],
        });
      }
      return '<<<SUMMARY>>>\nok\n<<<END_SUMMARY>>>';
    };
    // Switch chat right after Call 1 returns and before Step 2 validates binding
    const origValidate = app.adapter.validateRequestBinding.bind(app.adapter);
    let valCount = 0;
    app.adapter.validateRequestBinding = async (binding, scope, actionLabel) => {
      valCount++;
      // Call 1 handoff check is #1 (passes), Step 2 readCalls check is #2 (switch chat right before!)
      if (valCount === 2) {
        state.ti = 1;
        state.chars[0].chatPage = 1;
      }
      return await origValidate(binding, scope, actionLabel);
    };
    await app.sendMessage('run step2 switch');
    const msg = app.messages.at(-1);
    assert.equal(calls, 1, 'Step 2 binding abort must not run Step 2 LLM call');
    assert.equal(msg.error || '', '', 'should return clean partial pipeline notice, not uncaught TDZ crash');
    assert.match(msg.content, /다른 채팅으로 전환|부분 완료/);
    await app.destroy();
  }
});

test('P0 Review #9 hardening: plan target scope normalization, post-read TOCTOU, same-index ID pin, non-lorebook chunked_rewrite, entry-bound permissions, ID-less uniqueness, and TARGET_CHANGED card state', async () => {
  const toolBlock = (tool, args = {}) => '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) => '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        { id: 'MOD_0', name: 'ModZero', lorebook: [{ id: 'ML0', comment: 'mod-l0', key: 'mk', content: 'MOD_LORE_ORIG' }] },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: '', personaPrompt: 'PERSONA_0_ORIG' },
        { id: 'P1_ID', name: 'Persona1', note: '', personaPrompt: 'PERSONA_1_ORIG' },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_ORIG`, `ALT_${c}_1_ORIG`],
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `BODY_${c}_L1` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `BODY_${c}_L2` },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0_ORIG`,
            localLore: [{ id: `${c}_CL0`, comment: 'CL0', key: 'ck0', content: `CHAT_LORE_${c}_0_ORIG` }],
            message: [],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `SECRET_NOTE_${c}_1`,
            localLore: [{ id: `${c}_CL1`, comment: 'CL1', key: 'ck1', content: `SECRET_CHAT_LORE_${c}_1` }],
            message: [],
          },
        ],
      })),
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        temperature: 50,
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    return { state, api, app, ad: app.adapter };
  }

  // 13a) High ①: chunked_rewrite scope:'MODULE' updates module (never char!), even after char switch; invalid 'modules' rejected
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app.settings.confirmLargePlan = false;
    let call = 0;
    let chunkPrompt = '';
    api.runLLMModel = async (req) => {
      call++;
      if (call === 1) {
        state.ci = 1; // switch to Char B!
        return planBlock({
          mode: 'chunked_rewrite',
          goal: 'rewrite module lore',
          target: { kind: 'lorebook', scope: 'MODULE', moduleIndex: 0, loreIndex: 0 },
          step2Tasks: [],
        });
      }
      chunkPrompt = String(req.messages.at(-1)?.content || '');
      return '<<<CHUNK>>>\nMOD_LORE_REWRITTEN\n<<<END_CHUNK>>>';
    };
    await app.sendMessage('rewrite module lore');
    assert.match(chunkPrompt, /MOD_LORE_ORIG/, 'uppercase MODULE must read module lorebook');
    assert.equal(/BODY_B_L1|BODY_A_L1/.test(chunkPrompt), false, 'must NEVER leak character lorebook');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.adapter.applyProposal(item.proposal, item.pinnedTarget, { hostBinding: item.hostBinding });
    assert.equal(state.modules[0].lorebook[0].content, 'MOD_LORE_REWRITTEN');
    assert.equal(state.chars[0].globalLore[0].content, 'BODY_A_L1');
    assert.equal(state.chars[1].globalLore[0].content, 'BODY_B_L1');
    await app.destroy();
  }

  // 13b) High ②: Post-validation TOCTOU chat switch right before actual read aborts with ZERO leak across all 4 paths
  for (const mode of ['chunked_rewrite', 'read_item', 'step2_read', 'step3_read']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    app.settings.confirmLargePlan = false;
    let calls = 0;
    let leaked = false;
    let switchedOnRead = false;
    const origValidate = app.adapter.validateRequestBinding.bind(app.adapter);
    let passedValidate = false;
    app.adapter.validateRequestBinding = async (...a) => {
      const r = await origValidate(...a);
      if (r.ok && calls >= 1) passedValidate = true;
      return r;
    };
    const origGetChat = api.getChatFromIndex;
    api.getChatFromIndex = async (ci, ti) => {
      if (passedValidate && !switchedOnRead) {
        switchedOnRead = true;
        // Switch active chat to A1 RIGHT AFTER validateRequestBinding passed, BEFORE reading!
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return structuredClone(state.chars[ci].chats[1]);
      }
      return await origGetChat(ci, ti);
    };
    api.runLLMModel = async (req) => {
      calls++;
      if (calls === 1) {
        if (mode === 'read_item') return toolBlock('read_item', { kind: 'authorNote' });
        if (mode === 'chunked_rewrite') {
          return planBlock({ mode: 'chunked_rewrite', goal: 'rewrite note', target: { kind: 'authorNote' }, step2Tasks: [] });
        }
        if (mode === 'step2_read') {
          return planBlock({
            mode: 'batch_proposals',
            goal: 'step2 toctou',
            step2Tasks: [{ label: 's2', readCalls: [{ tool: 'read_item', args: { kind: 'authorNote' } }] }],
            step3Tasks: [],
          });
        }
        return planBlock({
          mode: 'batch_proposals',
          goal: 'step3 toctou',
          step2Tasks: [],
          step3Tasks: [{ label: 's3', instruction: 'edit', readCalls: [{ tool: 'read_item', args: { kind: 'authorNote' } }] }],
        });
      }
      if (/SECRET_NOTE_A_1/.test(JSON.stringify(req.messages))) leaked = true;
      return 'done';
    };
    await app.sendMessage('inspect note');
    assert.equal(leaked, false, `TOCTOU (${mode}): SECRET_NOTE_A_1 must NEVER leak to LLM`);
    assert.equal(calls, 1, `TOCTOU (${mode}): must abort without 2nd LLM call`);
    await app.destroy();
  }

  // 13c) High ③: Explicit chatIndex:0 / charIndex:0 matching request's own index still verifies chatId / charId after reorder!
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_note', fieldKey: 'note' };
    app.settings.confirmLargePlan = false;
    let call = 0;
    let seenChunk = '';
    api.runLLMModel = async (req) => {
      call++;
      if (call === 1) {
        // Reorder chats [A0, A1] -> [A1, A0] while active chat stays A0 (now at index 1)!
        state.chars[0].chats.reverse();
        state.ti = 1;
        state.chars[0].chatPage = 1;
        return planBlock({
          mode: 'chunked_rewrite',
          goal: 'rewrite note chat 0',
          target: { kind: 'authorNote', chatIndex: 0 },
          step2Tasks: [],
        });
      }
      seenChunk = String(req.messages.at(-1)?.content || '');
      return '<<<CHUNK>>>\nREWRITTEN_NOTE_A0\n<<<END_CHUNK>>>';
    };
    await app.sendMessage('rewrite note');
    assert.equal(/SECRET_NOTE_A_1/.test(seenChunk), false, 'explicit chatIndex:0 must NEVER read reordered A1');
    assert.equal(state.chars[0].chats.find(c => c.id === 'A_chat1').note, 'SECRET_NOTE_A_1');
    await app.destroy();

    // Character reorder [CharA, CharB] -> [CharB, CharA] + explicit charIndex:0 must NEVER read/modify CharB!
    const h2 = makeHost();
    h2.app.manualTarget = { targetKind: 'char_field', fieldKey: 'desc' };
    h2.app.settings.confirmLargePlan = false;
    let c2 = 0;
    let leakedB = false;
    h2.api.runLLMModel = async (req) => {
      c2++;
      if (c2 === 1) {
        h2.state.chars.reverse();
        h2.state.ci = 1; // active char stays CharA (now index 1), while CharB sits at index 0!
        return planBlock({
          mode: 'chunked_rewrite',
          goal: 'rewrite desc char 0',
          target: { kind: 'char_field', field: 'desc', charIndex: 0 },
          step2Tasks: [],
        });
      }
      if (/DESC_B_ORIG/.test(JSON.stringify(req.messages))) leakedB = true;
      return '<<<CHUNK>>>\nBAD\n<<<END_CHUNK>>>';
    };
    await h2.app.sendMessage('rewrite desc');
    assert.equal(leakedB, false, 'explicit charIndex:0 must NEVER read reordered CharB');
    assert.equal(h2.state.chars.find(c => c.chaId === 'B').desc, 'DESC_B_ORIG');
    await h2.app.destroy();
  }

  // 13d) High ④: Non-lorebook chunked_rewrite protects persona reorder, greeting reorder, desc manual edit, and authorNote manual edit
  {
    // 1) Persona P0/P1 reordered mid-chunking -> re-locates P0 by id, leaves P1 untouched!
    const hP = makeHost();
    hP.app.manualTarget = { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' };
    hP.app.settings.confirmLargePlan = false;
    let cp = 0;
    hP.api.runLLMModel = async () => {
      cp++;
      if (cp === 1) return planBlock({ mode: 'chunked_rewrite', goal: 'rewrite P0', target: { kind: 'persona', personaIndex: 0 }, step2Tasks: [] });
      hP.state.personas.reverse(); // Swap [P0, P1] -> [P1, P0] during chunking!
      return '<<<CHUNK>>>\nPERSONA_0_REWRITTEN\n<<<END_CHUNK>>>';
    };
    await hP.app.sendMessage('rewrite persona 0');
    const pItem = hP.app.messages.at(-1).proposals[0];
    assert.equal(pItem.preview.ok, true);
    await hP.app.adapter.applyProposal(pItem.proposal, pItem.pinnedTarget, { hostBinding: pItem.hostBinding });
    assert.equal(hP.state.personas.find(p => p.id === 'P0_ID').personaPrompt, 'PERSONA_0_REWRITTEN');
    assert.equal(hP.state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'PERSONA_1_ORIG', 'P1 must NEVER be overwritten');
    await hP.app.destroy();

    // 2) Alt greeting reorder, 3) desc manual edit, 4) authorNote manual edit -> ALL abort without overwriting!
    for (const kindCase of ['greeting', 'desc', 'authorNote']) {
      const h = makeHost();
      h.app.manualTarget = { targetKind: 'general', freeTalk: true };
      h.app.settings.confirmLargePlan = false;
      let cn = 0;
      h.api.runLLMModel = async () => {
        cn++;
        if (cn === 1) {
          const target = kindCase === 'greeting'
            ? { kind: 'greeting', greetingIndex: 0 }
            : kindCase === 'desc'
              ? { kind: 'char_field', field: 'desc' }
              : { kind: 'authorNote' };
          return planBlock({ mode: 'chunked_rewrite', goal: `rewrite ${kindCase}`, target, step2Tasks: [] });
        }
        if (kindCase === 'greeting') h.state.chars[0].alternateGreetings.reverse();
        else if (kindCase === 'desc') h.state.chars[0].desc = 'USER_MANUAL_DESC';
        else h.state.chars[0].chats[0].note = 'USER_MANUAL_NOTE';
        return '<<<CHUNK>>>\nSTALE_CHUNK_OVERWRITE\n<<<END_CHUNK>>>';
      };
      await h.app.sendMessage(`rewrite ${kindCase}`);
      const msg = h.app.messages.at(-1);
      assert.equal(msg.proposals.length, 0, `${kindCase} modified/reordered mid-chunking must emit NO overwrite proposal`);
      assert.match(msg.content, /원문이 직접 변경|순서가 바뀌어|부분 완료/);
      await h.app.destroy();
    }
  }

  // 13e) High ⑤: Focus huge L1 at index 0 -> reorder [L2, L1] -> read_item(0) reads L2 full -> update_lorebook(0) BLOCKED!
  {
    const { state, api, app } = makeHost();
    const hugeL1 = 'HUGE_L1_' + 'x'.repeat(21500) + '_END';
    state.chars[0].globalLore[0].content = hugeL1;
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        state.chars[0].globalLore.reverse(); // [L2, L1]
        return toolBlock('read_item', { kind: 'lorebook', scope: 'character', loreIndex: 0 }); // reads L2 full!
      }
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'WIPED_L1_USING_L2_PERMISSION' });
    };
    await app.sendMessage('update lore 0');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'L2 full read at index 0 must NEVER unlock unseen focused L1');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L1').content, hugeL1);
    await app.destroy();
  }

  // 13f) High ⑥: ID-less exactUniqueAtCapture & strict ID-absence check in resolvePinnedLoreIndex (both update & delete)
  {
    const { state, api, app, ad } = makeHost();
    // Duplicate ID-less A and B at request time -> A edited mid-flight -> delete_lorebook(0) must refuse (not delete B!)
    state.chars[0].globalLore = [
      { comment: 'DupNoId', key: 'k', content: 'same-body' },
      { comment: 'DupNoId', key: 'k', content: 'same-body' },
    ];
    app.manualTarget = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      state.chars[0].globalLore[0].content = 'edited-A';
      return proposalBlock({ action: 'delete_lorebook', scope: 'character', loreIndex: 0 });
    };
    await app.sendMessage('delete lore 0');
    assert.equal(app.messages.at(-1).proposals[0].preview.ok, false, 'ambiguous ID-less pin at capture must refuse rather than targeting B');
    assert.equal(app.messages.at(-1).proposals[0].preview.code, 'TARGET_CHANGED');

    // ID-less original replaced with identical-content entry that HAS an id -> update_lorebook must refuse!
    state.chars[0].globalLore = [{ comment: 'SoloNoId', key: 'k', content: 'solo-body' }];
    const pr = await ad.previewProposal(
      { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'UPDATED' },
      { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' }
    );
    assert.equal(pr.ok, true);
    state.chars[0].globalLore[0] = { id: 'INJECTED_ID', comment: 'SoloNoId', key: 'k', content: 'solo-body' };
    await assert.rejects(
      () => ad.applyProposal(
        { action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'UPDATED' },
        pr.target,
        { hostBinding: pr.hostBinding }
      ),
      /찾을 수 없어|변경되어|중단/
    );
    assert.equal(state.chars[0].globalLore[0].comment, 'SoloNoId');
    await app.destroy();
  }

  // 13g) Medium: DEPENDENCY_MISSING re-preview hitting TARGET_CHANGED updates card code to TARGET_CHANGED & clears repreviewable
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'create_lorebook', scope: 'character', mode: 'folder', comment: 'F1' }),
      proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, comment: 'L1_MOVED', folderName: 'F1' }),
    ].join('\n');
    await app.sendMessage('move L1');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals[1].preview.code, 'DEPENDENCY_MISSING');
    state.chars[0].globalLore[0].comment = 'USER_EDITED_COMMENT';
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[1].applied, false);
    assert.equal(msg.proposals[1].preview.code, 'TARGET_CHANGED', 'card must reflect TARGET_CHANGED instead of stale DEPENDENCY_MISSING');
    assert.equal(msg.proposals[1].preview.repreviewable, false, 'card must no longer be marked repreviewable');
    await app.destroy();
  }
});

test('P0 Review #10 hardening: alias toolContext, post-CBS check, chat lorebook apply regression, @mention/openModule entry-bound unlocks, persona/greeting chunk pins, and cross-target sourceHostBinding', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [
            { id: 'ML0', comment: 'mod-l0', key: 'mk0', content: 'MOD_LORE_0_SHORT' },
            { id: 'ML1', comment: 'mod-l1', key: 'mk1', content: 'HIDDEN_MOD-' + 'M'.repeat(21500) + '-END' },
          ],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'SAME_LUA_' + 'L'.repeat(500) }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [{ id: 'ML_OTHER', comment: 'other', key: 'ok', content: 'OTHER' }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'SAME_LUA_' + 'L'.repeat(500) }] }],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: '', personaPrompt: 'PERSONA_0_ORIG' },
        { id: 'P1_ID', name: 'Persona1', note: '', personaPrompt: 'PERSONA_1_ORIG' },
      ],
      selectedPersona: 0,
      chars: ['A', 'B', 'C'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: c === 'A' ? 'DESC_A_ORIG' : 'SAME_DESC_' + 'D'.repeat(500),
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_ORIG`, `ALT_${c}_1_ORIG`],
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `SHORT_${c}_L1` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `HIDDEN_${c}_L2-` + 'Q'.repeat(21500) + '-TAIL' },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0_ORIG`,
            localLore: [{ id: `${c}_CL0`, comment: 'CL0', key: 'ck0', content: `CHAT_LORE_${c}_0_ORIG` }],
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: 'SAME_NOTE_' + 'N'.repeat(500),
            localLore: [{ id: `${c}_CL1`, comment: 'CL1', key: 'ck1', content: `CHAT_LORE_${c}_1_ORIG` }],
            message: [{ role: 'user', data: `MSG_${c}_1`, chatId: `m_${c}_1` }],
          },
          {
            id: `${c}_chat2`,
            name: `Chat${c}2`,
            note: 'SAME_NOTE_' + 'N'.repeat(500),
            localLore: [{ id: `${c}_CL2`, comment: 'CL2', key: 'ck2', content: `CHAT_LORE_${c}_2_ORIG` }],
            message: [{ role: 'user', data: `MSG_${c}_2`, chatId: `m_${c}_2` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        temperature: 50,
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter };
  }

  // 14a) High ①: read_item(char_field, field:'authorNote') alias preserves toolContext -> TOCTOU switch aborts with zero leak
  for (const mode of ['loop', 'stage2', 'stage3']) {
    const { state, api, app } = makeHost();
    state.chars[0].chats[1].note = 'SECRET_ALIAS_NOTE_A1';
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    const origGetChat = api.getChatFromIndex;
    let llmCalls = 0;
    let chatReadsDuringTool = 0;
    let leaked = false;
    api.getChatFromIndex = async (ci, ti) => {
      const res = await origGetChat(ci, ti);
      if (llmCalls === 1) {
        chatReadsDuringTool++;
        if (chatReadsDuringTool === 1) {
          state.ti = 1;
          state.chars[0].chatPage = 1;
        }
      }
      return res;
    };
    api.runLLMModel = async (req) => {
      llmCalls++;
      if (llmCalls > 1 && JSON.stringify(req.messages).includes('SECRET_ALIAS_NOTE_A1')) leaked = true;
      if (llmCalls === 1) {
        const readCall = { tool: 'read_item', args: { kind: 'char_field', field: 'authorNote' } };
        if (mode === 'loop') return toolBlock(readCall.tool, readCall.args);
        return planBlock({
          mode: 'batch_proposals',
          goal: 'inspect note',
          step2Tasks: mode === 'stage2' ? [{ label: 'read', instruction: 'read', readCalls: [readCall] }] : [],
          step3Tasks: mode === 'stage3' ? [{ label: 'edit', instruction: 'edit', readCalls: [readCall] }] : [{ label: 'edit', instruction: 'edit' }],
        });
      }
      return 'done';
    };
    await app.sendMessage('check author note');
    assert.equal(leaked, false, `mode=${mode}: char_field(authorNote) alias must NOT leak switched chat note`);
    assert.equal(llmCalls, 1, `mode=${mode}: TOCTOU chat switch must abort before follow-up LLM call`);
    await app.destroy();
  }

  // 14b) High ②: test_regex_cbs post-CBS revalidation aborts & discards switched chat output
  {
    const { state, api, app } = makeHost();
    state.chars[0].chats[1].note = 'SECRET_CBS_CHAT1_VALUE';
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let llmCalls = 0;
    let leaked = false;
    api.parseRisuChat = async () => {
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return state.chars[0].chats[state.ti].note;
    };
    api.runLLMModel = async (req) => {
      llmCalls++;
      if (llmCalls > 1 && JSON.stringify(req.messages).includes('SECRET_CBS_CHAT1_VALUE')) leaked = true;
      if (llmCalls === 1) return toolBlock('test_regex_cbs', { text: 'ok', cbs: '{{getvar::foo}}' });
      return 'done';
    };
    await app.sendMessage('test cbs');
    assert.equal(leaked, false, 'post-CBS chat switch must NOT leak switched chat CBS output');
    assert.equal(llmCalls, 1, 'post-CBS chat switch must abort before follow-up LLM call');
    await app.destroy();
  }

  // 14c) High ③ (Regression): normal chat_lorebook workflows MUST succeed through BOTH preview AND apply!
  for (const mode of ['chat-focus', 'chat-read', 'chat-explicit', 'chat-focus-chunk']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 3;
    if (mode === 'chat-focus' || mode === 'chat-focus-chunk') {
      app.manualTarget = { targetKind: 'chat_lorebook', loreIndex: 0, fieldKey: 'content' };
    } else {
      app.manualTarget = { targetKind: 'general', freeTalk: true };
    }
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (mode === 'chat-focus') {
        return proposalBlock({ action: 'update_lorebook', scope: 'chat', loreIndex: 0, content: 'CHAT_UPDATED_FOCUS' });
      }
      if (mode === 'chat-read') {
        if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'chat', loreIndex: 0 });
        return proposalBlock({ action: 'update_lorebook', scope: 'chat', loreIndex: 0, content: 'CHAT_UPDATED_READ' });
      }
      if (mode === 'chat-explicit') {
        if (n === 1) return toolBlock('read_item', { kind: 'lorebook', scope: 'chat', loreIndex: 0, targetChatIndex: 1 });
        return proposalBlock({ action: 'update_lorebook', scope: 'chat', loreIndex: 0, targetChatIndex: 1, content: 'CHAT_UPDATED_EXPLICIT' });
      }
      if (n === 1) return planBlock({ mode: 'chunked_rewrite', target: { kind: 'current' }, goal: 'rewrite chat lore', chunkSizeChars: 4000, step2Tasks: [] });
      return chunkReply('CHAT_UPDATED_CHUNK');
    };
    await app.sendMessage('update chat lore');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 1, `mode=${mode}: must produce 1 proposal`);
    assert.equal(msg.proposals[0].preview.ok, true, `mode=${mode}: preview must succeed (${msg.proposals[0].preview.error})`);
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true, `mode=${mode}: apply must succeed (${msg.proposals[0].statusMessage})`);
    if (mode === 'chat-explicit') {
      assert.equal(state.chars[0].chats[1].localLore[0].content, 'CHAT_UPDATED_EXPLICIT');
    } else {
      assert.ok(state.chars[0].chats[0].localLore[0].content.startsWith('CHAT_UPDATED_'));
    }
    await app.destroy();
  }

  // 14d) High ④: @lorebook#1 mention & openModule entry-bound unlocks + pins prevent overwriting hidden L2 (including folder conversion)
  for (const variant of ['mention-reorder', 'mention-deleted-L1', 'mention-folder', 'open-module-reorder', 'open-module-deleted-ML0']) {
    const { state, api, app } = makeHost();
    const hiddenCharL2 = state.chars[0].globalLore[1].content;
    const hiddenModL1 = state.modules[0].lorebook[1].content;
    const isOpenMod = variant.startsWith('open-module-');
    app.manualTarget = isOpenMod
      ? {
          targetKind: 'general',
          freeTalk: true,
          moduleDomHints: {
            tab: 'lorebook',
            openIdx: 0,
            totalIdxCount: 2,
            items: [{ idx: 0, title: 'mod-l0' }, { idx: 1, title: 'mod-l1' }],
          },
        }
      : { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      if (isOpenMod) {
        state.modules[0].lorebook.reverse(); // [ML1 (21.5K), ML0]
        if (variant === 'open-module-deleted-ML0') {
          state.modules[0].lorebook.pop(); // remove ML0 so only ML1 remains at index 0
        }
        return proposalBlock({ action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'EDITED_ML0' });
      }
      state.chars[0].globalLore.reverse(); // [L2 (21.5K), L1]
      if (variant === 'mention-deleted-L1') {
        state.chars[0].globalLore.pop(); // remove L1 so only L2 remains at index 0
      }
      if (variant === 'mention-folder') {
        return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, mode: 'folder' });
      }
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'EDITED_L1' });
    };
    await app.sendMessage(isOpenMod ? '모듈 로어북 수정해줘' : '@lorebook#1 수정해줘');
    const msg = app.messages.at(-1);
    const item = msg.proposals[0];
    if (item?.preview?.ok) {
      await app.applyAllProposals(msg);
    }
    if (variant === 'open-module-reorder') {
      assert.equal(state.modules[0].lorebook.find(e => e.id === 'ML1').content, hiddenModL1, 'hidden ML1 must NEVER be overwritten');
      assert.equal(state.modules[0].lorebook.find(e => e.id === 'ML0').content, 'EDITED_ML0', 'pinned ML0 should be safely re-located and updated');
    } else if (variant === 'open-module-deleted-ML0') {
      assert.equal(item.preview.ok, false, 'deleted ML0 must fail closed rather than touching ML1');
      assert.equal(state.modules[0].lorebook[0].content, hiddenModL1, 'hidden ML1 must NEVER be overwritten when ML0 is deleted');
    } else if (variant === 'mention-deleted-L1') {
      assert.equal(item.preview.ok, false, 'deleted L1 must fail closed rather than touching L2');
      assert.equal(state.chars[0].globalLore[0].content, hiddenCharL2, 'hidden L2 must NEVER be overwritten when L1 is deleted');
    } else {
      assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').content, hiddenCharL2, `${variant}: hidden L2 must NEVER be overwritten`);
    }
    await app.destroy();
  }

  // 14e) High ⑤: Persona & alt greeting chunked_rewrite pre-plan reorder + post-preview identical-prompt persona reorder
  {
    // 14e-1: Persona P0 focused -> reorder [P0, P1] -> [P1, P0] before Step 1 plan resolves -> chunked_rewrite MUST abort (never edit P1)
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        state.personas.reverse();
        return planBlock({ mode: 'chunked_rewrite', target: { kind: 'current' }, goal: 'rewrite persona', chunkSizeChars: 4000, step2Tasks: [] });
      }
      return chunkReply('CLOBBERED_P1');
    };
    await app.sendMessage('rewrite persona');
    assert.equal(n, 1, 'reordered persona before chunked_rewrite prepare must abort before chunk LLM call');
    assert.equal(app.messages.at(-1).proposals.length, 0);
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'PERSONA_1_ORIG');
    await app.destroy();
  }
  {
    // 14e-2: Alt greeting #0 focused -> reorder [ALT0, ALT1] -> [ALT1, ALT0] before Step 1 plan resolves -> MUST abort
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'char_alt_greeting', greetingIndex: 0 };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        state.chars[0].alternateGreetings.reverse();
        return planBlock({ mode: 'chunked_rewrite', target: { kind: 'current' }, goal: 'rewrite alt greeting', chunkSizeChars: 4000, step2Tasks: [] });
      }
      return chunkReply('CLOBBERED_ALT1');
    };
    await app.sendMessage('rewrite greeting');
    assert.equal(n, 1, 'reordered alt greeting before chunked_rewrite prepare must abort before chunk LLM call');
    assert.equal(app.messages.at(-1).proposals.length, 0);
    assert.equal(state.chars[0].alternateGreetings[0], 'ALT_A_1_ORIG');
    await app.destroy();
  }
  {
    // 14e-3: Identical-prompt P0/P1 reordered AFTER preview -> _applyUpdatePersona re-locates by personaId (leaves P1 untouched)
    const { state, ad, app } = makeHost();
    state.personas[0].personaPrompt = 'IDENTICAL_PROMPT';
    state.personas[1].personaPrompt = 'IDENTICAL_PROMPT';
    const pr = await ad.previewProposal(
      { action: 'update_persona', personaIndex: 0, personaPrompt: 'FOR_P0_ONLY' },
      { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' }
    );
    assert.equal(pr.ok, true);
    state.personas.reverse(); // [P1, P0]
    await ad.applyProposal(
      { action: 'update_persona', personaIndex: 0, personaPrompt: 'FOR_P0_ONLY' },
      pr.target,
      { hostBinding: pr.hostBinding }
    );
    assert.equal(state.personas.find(p => p.id === 'P0_ID').personaPrompt, 'FOR_P0_ONLY', 'P0 must receive P0 update');
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'IDENTICAL_PROMPT', 'P1 must NEVER receive P0 update');
    await app.destroy();
  }

  // 14f) High ⑥: Cross-target chunked_rewrite verifies sourceHostBinding (charId, chatId, moduleId) even when content is identical!
  for (const kind of ['cross-char', 'cross-chat', 'module-lua']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        const target =
          kind === 'cross-char'
            ? { kind: 'char_field', field: 'desc', charIndex: 1 }
            : kind === 'cross-chat'
              ? { kind: 'authorNote', chatIndex: 1 }
              : { kind: 'lua', scope: 'module', moduleIndex: 0 };
        return planBlock({ mode: 'chunked_rewrite', target, goal: 'rewrite cross target', chunkSizeChars: 4000, step2Tasks: [] });
      }
      // Reorder targets with IDENTICAL text during chunking!
      if (kind === 'cross-char') {
        [state.chars[1], state.chars[2]] = [state.chars[2], state.chars[1]]; // [A, C, B]
      } else if (kind === 'cross-chat') {
        [state.chars[0].chats[1], state.chars[0].chats[2]] = [state.chars[0].chats[2], state.chars[0].chats[1]]; // [0, 2, 1]
      } else {
        state.modules.reverse(); // [Mod1, Mod0]
      }
      return chunkReply('REWRITTEN_SHOULD_NOT_APPLY_TO_WRONG_ID');
    };
    await app.sendMessage('cross chunk rewrite');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 0, `${kind}: identical-text swapped target must NOT produce an applicable proposal`);
    assert.ok(state.chars.find(c => c.chaId === 'C').desc.startsWith('SAME_DESC_'));
    assert.ok(state.chars[0].chats.find(c => c.id === 'A_chat2').note.startsWith('SAME_NOTE_'));
    assert.ok(state.modules.find(m => m.id === 'MOD_1').trigger[0].effect[0].code.startsWith('SAME_LUA_'));
    await app.destroy();
  }
});

test('P0 Review #11 hardening: bound context assembly & continuation, continuation lore pin preservation, content-bound unlocks for all read_item targets, ID-less persona fingerprint uniqueness, and upsert_regex/create_module CBS checks', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [
            { id: 'ML0', comment: 'mod-l0', key: 'mk0', content: 'MOD_LORE_0_SHORT' },
            { id: 'ML1', comment: 'mod-l1', key: 'mk1', content: 'HIDDEN_MOD-' + 'M'.repeat(21500) + '-END' },
          ],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'MOD_LUA_ORIG' }] }],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: '', personaPrompt: 'PERSONA_0_SHORT' },
        { id: 'P1_ID', name: 'Persona1', note: '', personaPrompt: 'HIDDEN_PERSONA_1-' + 'P'.repeat(21500) + '-END' },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `HIDDEN_ALT_${c}_1-` + 'G'.repeat(21500) + '-END'],
        triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: `LUA_${c}_ORIG` }] }],
        customscript: [],
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `SOURCE_${c}_L1` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `HIDDEN_${c}_L2-` + 'Q'.repeat(21500) + '-TAIL' },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0_ORIG`,
            localLore: [{ id: `${c}_CL0`, comment: 'CL0', key: 'ck0', content: `CHAT_LORE_${c}_0_ORIG` }],
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `SECRET_NOTE_${c}_1`,
            localLore: [{ id: `${c}_CL1`, comment: 'CL1', key: 'ck1', content: `SECRET_CHAT_LORE_${c}_1` }],
            message: [{ role: 'user', data: `MSG_${c}_1`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        temperature: 50,
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter };
  }

  // 15a) High ①: Switching chat A0->A1 before continueAssistantOutput OR mid-assembly blocks leaking A1 note / @채팅로어북#1
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    let calls = 0;
    let leaked = false;
    api.runLLMModel = async (req) => {
      calls++;
      const flat = JSON.stringify(req.messages);
      if (flat.includes('SECRET_NOTE_A_1') || flat.includes('SECRET_CHAT_LORE_A_1')) leaked = true;
      return '초안 일부입니다.\n';
    };
    await app.sendMessage('@채팅로어북#1 검토해줘');
    assert.equal(calls, 1);
    assert.equal(leaked, false);

    // Switch A0 -> A1 then continueAssistantOutput -> must abort BEFORE calling LLM and leak zero A1 content!
    state.ti = 1;
    state.chars[0].chatPage = 1;
    const msg = app.messages.at(-1);
    await app.continueAssistantOutput(msg);
    assert.equal(calls, 1, 'continueAssistantOutput must abort before LLM call when chat switched A0->A1');
    assert.equal(leaked, false, 'A1 note / chat lorebook must NEVER be sent on continuation after chat switch');
    assert.ok(msg.continueError, 'continueError must explain target change');
    await app.destroy();
  }
  {
    // Initial request TOCTOU: switch A0->A1 immediately after captureActiveRequestBinding inside sendMessage
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    const origCap = app.adapter.captureActiveRequestBinding.bind(app.adapter);
    app.adapter.captureActiveRequestBinding = async () => {
      const b = await origCap();
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return b;
    };
    let calls = 0;
    api.runLLMModel = async () => { calls++; return 'should not run'; };
    await app.sendMessage('@채팅로어북#1 검토해줘');
    assert.equal(calls, 0, 'initial sendMessage must abort before LLM call when chat switches right after binding capture');
    assert.ok(app.messages.at(-1).error);
    await app.destroy();
  }

  // 15b) High ②: continueAssistantOutput preserves existing proposal's Turn-1 lore pin & _readLorePins, and enforces strictEntryBoundLore on new proposals
  {
    const { state, api, app } = makeHost();
    const origL1 = state.chars[0].globalLore[0].content;
    const hiddenL2 = state.chars[0].globalLore[1].content;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'REWRITTEN_L1' });
      }
      return '\nDone.';
    };
    await app.sendMessage('edit @lorebook#1');
    const msg = app.messages.at(-1);
    assert.equal(msg._readLorePins?.map(p => p.pinnedLore.id).join(','), 'A_L1');
    // Reorder [L1, L2] -> [L2, L1] then continueAssistantOutput where model only adds "Done."
    state.chars[0].globalLore[1].content = 'SECOND_SHORT_L2';
    state.chars[0].globalLore.reverse();
    await app.continueAssistantOutput(msg);
    assert.ok(msg._readLorePins.some(p => p.pinnedLore.id === 'A_L1'), 'continuation must NOT wipe Turn-1 _readLorePins');
    await app.applyAllProposals(msg);
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L1').content, 'REWRITTEN_L1', 'L1 must receive Turn-1 update');
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').content, 'SECOND_SHORT_L2', 'L2 must NEVER be overwritten after continuation');
    assert.notEqual(origL1, 'REWRITTEN_L1');
    assert.ok(hiddenL2.length > 20000);
    await app.destroy();
  }
  {
    // Continuation emitting a NEW proposal while list reorders mid-continuation (including after reload)
    const { state, api, app } = makeHost();
    const hiddenL2 = state.chars[0].globalLore[1].content;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return 'Here is the change.\n';
      state.chars[0].globalLore.reverse(); // [L2 (21.5K), L1]
      return proposalBlock({ action: 'update_lorebook', scope: 'character', loreIndex: 0, content: 'REWRITTEN_L1_CONT' });
    };
    await app.sendMessage('edit @lorebook#1');
    const convId = app.activeConversationId;
    await app.startNewConversation();
    await app.loadConversationById(convId);
    const reloadedMsg = app.messages.at(-1);
    await app.continueAssistantOutput(reloadedMsg);
    if (reloadedMsg.proposals[0]?.preview?.ok) {
      await app.applyAllProposals(reloadedMsg);
    }
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L2').content, hiddenL2, 'hidden L2 must NEVER be overwritten during continuation');
    assert.equal(state.chars[0].globalLore.find(e => e.id === 'A_L1').content, 'REWRITTEN_L1_CONT', 'pinned L1 should be safely updated');
    await app.destroy();
  }

  // 15c) High ③: Content-bound unlocks for ALL read_item targets block reorder & in-flight manual edits
  for (const mode of ['persona-reorder', 'greeting-reorder', 'desc-manual-edit', 'authorNote-manual-edit', 'lua-manual-edit']) {
    const { state, api, app } = makeHost();
    const hiddenP1 = state.personas[1].personaPrompt;
    const hiddenG1 = state.chars[0].alternateGreetings[1];
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        if (mode === 'persona-reorder') return toolBlock('read_item', { kind: 'persona', personaIndex: 0 });
        if (mode === 'greeting-reorder') return toolBlock('read_item', { kind: 'greeting', greetingIndex: 0 });
        if (mode === 'desc-manual-edit') return toolBlock('read_item', { kind: 'char_field', field: 'desc' });
        if (mode === 'authorNote-manual-edit') return toolBlock('read_item', { kind: 'authorNote' });
        return toolBlock('read_item', { kind: 'lua', scope: 'character' });
      }
      if (mode === 'persona-reorder') {
        if (n === 2) state.personas.reverse();
        return proposalBlock({ action: 'update_persona', personaIndex: 0, personaPrompt: 'OVERWROTE_P1' });
      }
      if (mode === 'greeting-reorder') {
        if (n === 2) state.chars[0].alternateGreetings.reverse();
        return proposalBlock({ action: 'update_greeting', greetingIndex: 0, content: 'OVERWROTE_ALT1' });
      }
      if (mode === 'desc-manual-edit') {
        if (n === 2) state.chars[0].desc = 'USER_MANUAL_DESC_EDIT';
        return proposalBlock({ action: 'update_field', field: 'desc', content: 'CLOBBERED_DESC' });
      }
      if (mode === 'authorNote-manual-edit') {
        if (n === 2) state.chars[0].chats[0].note = 'USER_MANUAL_NOTE_EDIT';
        return proposalBlock({ action: 'update_field', field: 'authorNote', content: 'CLOBBERED_NOTE' });
      }
      if (n === 2) state.chars[0].triggerscript[0].effect[0].code = 'USER_MANUAL_LUA_EDIT';
      return proposalBlock({ action: 'update_lua', scope: 'character', code: 'CLOBBERED_LUA' });
    };
    await app.sendMessage('inspect and rewrite');
    const msg = app.messages.at(-1);
    const item = msg.proposals[0];
    if (mode === 'persona-reorder') {
      // With Review #12 High ④ in-flight item pinning, P0 is safely re-located to index 1 instead of touching P1!
      assert.equal(item.preview.ok, true, 'persona-reorder: pinned P0 should be safely re-located to its new index');
      assert.equal(item.pinnedTarget.personaIndex, 1);
      await app.applyAllProposals(msg);
      assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, hiddenP1, 'P1 must NEVER be overwritten');
      assert.equal(state.personas.find(p => p.id === 'P0_ID').personaPrompt, 'OVERWROTE_P1', 'pinned P0 should be updated');
    } else if (mode === 'greeting-reorder') {
      assert.equal(item.preview.ok, true, 'greeting-reorder: pinned ALT0 should be safely re-located to its new index');
      assert.equal(item.pinnedTarget.greetingIndex, 1);
      await app.applyAllProposals(msg);
      assert.equal(state.chars[0].alternateGreetings[0], hiddenG1, 'HIDDEN_ALT_1 must NEVER be overwritten');
      assert.equal(state.chars[0].alternateGreetings[1], 'OVERWROTE_ALT1', 'pinned ALT0 should be updated');
    } else {
      assert.equal(item.preview.ok, false, `${mode}: stale read_item unlock must NOT overwrite manually edited target`);
      if (mode === 'desc-manual-edit') assert.equal(state.chars[0].desc, 'USER_MANUAL_DESC_EDIT');
      if (mode === 'authorNote-manual-edit') assert.equal(state.chars[0].chats[0].note, 'USER_MANUAL_NOTE_EDIT');
      if (mode === 'lua-manual-edit') assert.equal(state.chars[0].triggerscript[0].effect[0].code, 'USER_MANUAL_LUA_EDIT');
    }
    await app.destroy();
  }

  // 15d) High ④: ID-less identical-prompt personas P0/P1 reordered before plan, during chunking, and after preview NEVER overwrite P1
  for (const stage of ['before-plan', 'during-chunk', 'after-preview']) {
    const { state, api, app } = makeHost();
    state.personas = [
      { name: 'Persona0', note: '', personaPrompt: 'IDENTICAL_IDLESS_PROMPT' },
      { name: 'Persona1', note: '', personaPrompt: 'IDENTICAL_IDLESS_PROMPT' },
    ];
    app.manualTarget = { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        if (stage === 'before-plan') state.personas.reverse();
        return planBlock({ mode: 'chunked_rewrite', target: { kind: 'current' }, goal: 'rewrite P0', chunkSizeChars: 4000, step2Tasks: [] });
      }
      if (stage === 'during-chunk') state.personas.reverse();
      return chunkReply('UPDATED_FOR_P0');
    };
    await app.sendMessage('rewrite persona');
    const msg = app.messages.at(-1);
    if (stage === 'after-preview') state.personas.reverse();
    if (msg.proposals[0]?.preview?.ok) {
      await app.applyAllProposals(msg);
    }
    const p1 = state.personas.find(p => p.name === 'Persona1');
    assert.equal(p1.personaPrompt, 'IDENTICAL_IDLESS_PROMPT', `${stage}: ID-less P1 must NEVER be overwritten`);
    if (stage === 'before-plan') {
      assert.equal(n, 1, 'before-plan reorder must abort before chunk LLM call');
      assert.equal(msg.proposals.length, 0);
    } else {
      const p0 = state.personas.find(p => p.name === 'Persona0');
      assert.equal(p0.personaPrompt, 'UPDATED_FOR_P0', `${stage}: unique ID-less P0 should be safely re-located & updated`);
    }
    await app.destroy();
  }

  // 15e) Medium: upsert_regex & create_module CBS preview checks pre/post requestBinding and discards switched-chat CBS output
  for (const action of ['upsert_regex', 'create_module']) {
    const { state, api, app, ad } = makeHost();
    const reqBinding = await ad.captureActiveRequestBinding();
    api.parseRisuChat = async () => {
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return 'LEAKED_FROM_CHAT_A1';
    };
    const prop = action === 'upsert_regex'
      ? { action: 'upsert_regex', scope: 'character', comment: 'r1', type: 'editdisplay', in: 'foo', out: '{{getvar::secret}}' }
      : { action: 'create_module', name: 'NewMod', regex: [{ comment: 'r1', type: 'editdisplay', in: 'foo', out: '{{getvar::secret}}' }] };
    const pr = await ad.previewProposal(prop, { targetKind: 'general', freeTalk: true }, { requestBinding: reqBinding });
    assert.equal(pr.ok, true);
    assert.equal(pr.regexPreview?.cbsOutput, undefined, `${action}: CBS output from switched chat A1 must be discarded`);
    await app.destroy();
  }
});

test('P0 Review #12 hardening: chat_input/chat_message TOCTOU, referenceChat pinning, mixed persona overwrite, in-flight persona/greeting/regex pins, secondary chat bindings, and continuation card preservation', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [{ id: 'ML0', comment: 'ml0', key: 'k0', content: 'MOD_LORE_0' }],
          regex: [
            { comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
            { comment: 'R1', type: 'editdisplay', in: 'bbb', out: 'zzz', flag: 'g', ableFlag: true },
          ],
          trigger: [],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0' },
        { id: 'P1_ID', name: 'Persona1', note: 'note1', personaPrompt: 'SHORT_P1' },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [],
        customscript: [
          { comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
          { comment: 'R1', type: 'editdisplay', in: 'bbb', out: 'zzz', flag: 'g', ableFlag: true },
        ],
        chatPage: 0,
        globalLore: [
          { id: `${c}_L1`, comment: 'L1', key: 'k1', content: `LORE_${c}_1` },
          { id: `${c}_L2`, comment: 'L2', key: 'k2', content: `LORE_${c}_2` },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `SECRET_NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `REF_A1_SECRET_${c}`, chatId: `m_${c}_1` }],
          },
          {
            id: `${c}_chat2`,
            name: `Chat${c}2`,
            note: `SECRET_NOTE_${c}_2`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `REF_A2_WRONG_${c}`, chatId: `m_${c}_2` }],
          },
        ],
      })),
    };
    const hooks = { afterSetChar: null, afterSetDb: null };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => structuredClone(state.chars[i]),
      setCharacter: async c => {
        state.chars[state.ci] = structuredClone(c);
        if (hooks.afterSetChar) hooks.afterSetChar();
      },
      setCharacterToIndex: async (i, c) => {
        state.chars[i] = structuredClone(c);
        if (hooks.afterSetChar) hooks.afterSetChar();
      },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        characters: structuredClone(state.chars),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (hooks.afterSetDb) hooks.afterSetDb();
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter, hooks };
  }

  // 16a) High ①: chat_input & chat_message TOCTOU (even with includeCharSummary: false and A0->A1 right after validateRequestBinding)
  for (const kind of ['chat_input', 'chat_message']) {
    const { state, api, app } = makeHost();
    app.settings.includeCharSummary = false;
    app.settings.includeLoreSummary = false;
    app.manualTarget = kind === 'chat_input'
      ? { targetKind: 'chat_input' }
      : { targetKind: 'chat_message', messageIndex: 0 };
    app._maxCallsOverride = 1;
    let calls = 0;
    let leaked = false;
    api.runLLMModel = async (req) => {
      calls++;
      const flat = JSON.stringify(req.messages);
      if (flat.includes('SECRET_NOTE_A_1') || flat.includes('REF_A1_SECRET_A')) leaked = true;
      return 'Turn 1 output.\n';
    };
    await app.sendMessage('draft');
    assert.equal(calls, 1);
    assert.equal(leaked, false);

    // Mid-continuation TOCTOU: pass validateRequestBinding on A0, then switch A0->A1 BEFORE readTargetSnapshot
    const origVal = app.adapter.validateRequestBinding.bind(app.adapter);
    app.adapter.validateRequestBinding = async (...args) => {
      const res = await origVal(...args);
      state.ti = 1;
      state.chars[0].chatPage = 1;
      return res;
    };
    const msg = app.messages.at(-1);
    await app.continueAssistantOutput(msg);
    assert.equal(calls, 1, `${kind}: continuation must abort BEFORE LLM call on mid-snapshot A0->A1 switch`);
    assert.equal(leaked, false, `${kind}: A1 messages/authorNote must NEVER leak`);
    assert.ok(msg.continueError, `${kind}: continueError must report target change`);
    await app.destroy();
  }
  {
    // chat_message messageIndex: -1 forwards requestBinding to recursive char_alt_greeting / char_field snapshot
    const { state, app, ad } = makeHost();
    const rb = await ad.captureActiveRequestBinding();
    state.ti = 1;
    state.chars[0].chatPage = 1;
    const snap = await ad.readTargetSnapshot({ targetKind: 'chat_message', messageIndex: -1 }, { requestBinding: rb });
    assert.equal(snap.ok, false);
    assert.equal(snap.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 16b) High ②: referenceChat pinning re-locates A1 after [A0,A1,A2]->[A0,A2,A1], and aborts on delete or duplicate ID
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    await app.refreshContextSnapshot({ forceChatList: true });
    app.setReferenceChat(1); // A1 (id: 'A_chat1')
    const origCap = app.adapter.captureActiveRequestBinding.bind(app.adapter);
    app.adapter.captureActiveRequestBinding = async () => {
      const b = await origCap();
      // Reorder [A0, A1, A2] -> [A0, A2, A1] right after binding capture!
      const [c0, c1, c2] = state.chars[0].chats;
      state.chars[0].chats = [c0, c2, c1];
      return b;
    };
    let shipped = '';
    api.runLLMModel = async (req) => {
      shipped = JSON.stringify(req.messages);
      return 'Checked reference chat.';
    };
    await app.sendMessage('summarize reference chat');
    assert.ok(shipped.includes('REF_A1_SECRET_A'), 'reordered referenceChat must still send A1');
    assert.equal(shipped.includes('REF_A2_WRONG_A'), false, 'reordered referenceChat must NEVER send A2');
    await app.destroy();
  }
  for (const mutate of ['delete', 'duplicate']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    await app.refreshContextSnapshot({ forceChatList: true });
    app.setReferenceChat(1); // A1
    const origCap = app.adapter.captureActiveRequestBinding.bind(app.adapter);
    app.adapter.captureActiveRequestBinding = async () => {
      const b = await origCap();
      if (mutate === 'delete') {
        state.chars[0].chats.splice(1, 1);
      } else {
        state.chars[0].chats[2].id = state.chars[0].chats[1].id;
      }
      return b;
    };
    let calls = 0;
    api.runLLMModel = async () => { calls++; return 'should not run'; };
    await app.sendMessage('summarize reference chat');
    assert.equal(calls, 0, `referenceChat ${mutate}: must abort BEFORE LLM call with TARGET_CHANGED`);
    assert.ok(app.messages.at(-1).error);
    await app.destroy();
  }

  // 16c) High ③: update_persona with fieldKey:'note'/'name' + personaPrompt:'NEW' on truncated 21.5K persona is BLOCKED in preview & apply; metadata-only note edit succeeds
  {
    const { state, app, ad } = makeHost();
    const longPrompt = 'LONG_PERSONA_START-' + 'X'.repeat(21500) + '-LONG_END';
    state.personas[0].personaPrompt = longPrompt;
    const rb = await ad.captureActiveRequestBinding();
    const extra = await app.gatherExtraContext({ targetKind: 'general', freeTalk: true }, '페르소나 메모 수정해줘', [], [], null, rb);
    const pinnedCtx = {
      targetKind: 'general',
      freeTalk: true,
      itemsShownFull: extra.itemsShownFull,
      strictEntryBoundLore: true,
      requestBinding: rb,
    };
    for (const fk of ['note', 'name']) {
      const sneaky = { action: 'update_persona', personaIndex: 0, fieldKey: fk, [fk]: 'Changed', personaPrompt: 'WIPED' };
      const pr = await ad.previewProposal(sneaky, pinnedCtx, { requestBinding: rb, readItemPins: extra.initialReadItemPins });
      assert.equal(pr.ok, false, `fieldKey=${fk} + personaPrompt overwrite on truncated persona must FAIL preview`);
      assert.equal(pr.code, 'TRUNCATED_OVERWRITE');
      await assert.rejects(
        () => ad.applyProposal(sneaky, pinnedCtx, { hostBinding: { personaId: 'P0_ID' } }),
        /덮어쓰기를 차단|전문이 모델에 전달되지/,
        `fieldKey=${fk} + personaPrompt overwrite must ALSO fail direct apply`
      );
      assert.equal(state.personas[0].personaPrompt, longPrompt, '21.5K personaPrompt must remain intact');
    }
    // Metadata-only note edit (NO personaPrompt) succeeds!
    const metaOnly = { action: 'update_persona', personaIndex: 0, fieldKey: 'note', note: 'UPDATED_NOTE' };
    const prOk = await ad.previewProposal(metaOnly, pinnedCtx, { requestBinding: rb, readItemPins: extra.initialReadItemPins });
    assert.equal(prOk.ok, true, 'metadata-only note edit must succeed when personasSummary was shown');
    await ad.applyProposal(metaOnly, prOk.target, { hostBinding: prOk.hostBinding });
    assert.equal(state.personas[0].note, 'UPDATED_NOTE');
    assert.equal(state.personas[0].personaPrompt, longPrompt, '21.5K personaPrompt must remain untouched after note edit');
    await app.destroy();
  }

  // 16d) High ④: Short personas [P0, P1] and short greetings [ALT0, ALT1] reordered during LLM wait across overwrite / edits / metadata / delete NEVER touch P1 or ALT1
  for (const variant of ['persona-overwrite', 'persona-edits', 'persona-meta', 'persona-delete', 'greeting-overwrite', 'greeting-edits', 'greeting-delete']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        if (variant.startsWith('persona-')) return toolBlock('read_item', { kind: 'persona', personaIndex: 0 });
        return toolBlock('read_item', { kind: 'greeting', greetingIndex: 0 });
      }
      if (n === 2) {
        if (variant.startsWith('persona-')) state.personas.reverse();
        else state.chars[0].alternateGreetings.reverse();
      }
      if (variant === 'persona-overwrite') return proposalBlock({ action: 'update_persona', personaIndex: 0, personaPrompt: 'FOR_P0_ONLY' });
      if (variant === 'persona-edits') return proposalBlock({ action: 'update_persona', personaIndex: 0, edits: [{ before: 'SHORT_P0', after: 'EDITED_P0' }] });
      if (variant === 'persona-meta') return proposalBlock({ action: 'update_persona', personaIndex: 0, fieldKey: 'name', name: 'RenamedP0' });
      if (variant === 'persona-delete') return proposalBlock({ action: 'delete_persona', personaIndex: 0 });
      if (variant === 'greeting-overwrite') return proposalBlock({ action: 'update_greeting', greetingIndex: 0, content: 'FOR_ALT0_ONLY' });
      if (variant === 'greeting-edits') return proposalBlock({ action: 'update_greeting', greetingIndex: 0, edits: [{ before: 'ALT_A_0_SHORT', after: 'EDITED_ALT0' }] });
      return proposalBlock({ action: 'delete_greeting', greetingIndex: 0 });
    };
    await app.sendMessage(variant.startsWith('persona-') ? '페르소나 1번 작업해줘' : '추가 첫 메시지 1번 작업해줘');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 1, `${variant}: should produce 1 proposal`);
    assert.equal(msg.proposals[0].preview.ok, true, `${variant}: pinned target should re-locate cleanly`);
    await app.applyProposalItem(msg.proposals[0], { skipDeleteConfirm: true });
    if (variant.startsWith('persona-')) {
      const p1 = state.personas.find(p => p.id === 'P1_ID');
      assert.ok(p1, `${variant}: P1 must still exist`);
      assert.equal(p1.name, 'Persona1', `${variant}: P1 name must NEVER change`);
      assert.equal(p1.personaPrompt, 'SHORT_P1', `${variant}: P1 prompt must NEVER change`);
      if (variant === 'persona-delete') {
        assert.equal(state.personas.find(p => p.id === 'P0_ID'), undefined, 'P0 should be deleted');
      } else {
        const p0 = state.personas.find(p => p.id === 'P0_ID');
        assert.ok(p0);
        if (variant === 'persona-overwrite') assert.equal(p0.personaPrompt, 'FOR_P0_ONLY');
        if (variant === 'persona-edits') assert.equal(p0.personaPrompt, 'EDITED_P0');
        if (variant === 'persona-meta') assert.equal(p0.name, 'RenamedP0');
      }
    } else {
      assert.ok(state.chars[0].alternateGreetings.includes('ALT_A_1_SHORT'), `${variant}: ALT1 must NEVER be modified or deleted`);
      if (variant === 'greeting-delete') {
        assert.equal(state.chars[0].alternateGreetings.length, 1);
      } else if (variant === 'greeting-overwrite') {
        assert.ok(state.chars[0].alternateGreetings.includes('FOR_ALT0_ONLY'));
      } else if (variant === 'greeting-edits') {
        assert.ok(state.chars[0].alternateGreetings.includes('EDITED_ALT0'));
      }
    }
    await app.destroy();
  }

  // 16e) High ⑤: Same-out regexes R0 (in:'aaa', out:'zzz') & R1 (in:'bbb', out:'zzz') across char & module scopes:
  // in-flight reorder, post-preview reorder, post-preview manual edit, and delete_regex reorder
  for (const scope of ['character', 'module']) {
    for (const scenario of ['inflight-reorder', 'postpreview-reorder', 'postpreview-manual-edit', 'delete-inflight-reorder']) {
      const { state, api, app } = makeHost();
      const getList = () => (scope === 'module' ? state.modules[0].regex : state.chars[0].customscript);
      app.manualTarget = { targetKind: 'general', freeTalk: true };
      app._maxCallsOverride = 3;
      let n = 0;
      api.runLLMModel = async () => {
        n++;
        if (n === 1) {
          return toolBlock('read_item', scope === 'module'
            ? { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 }
            : { kind: 'regex', scope: 'character', regexIndex: 0 });
        }
        if (n === 2 && (scenario === 'inflight-reorder' || scenario === 'delete-inflight-reorder')) {
          getList().reverse(); // [R1 (in:'bbb'), R0 (in:'aaa')]
        }
        if (scenario === 'delete-inflight-reorder') {
          return proposalBlock(scope === 'module'
            ? { action: 'delete_regex', scope: 'module', moduleIndex: 0, regexIndex: 0 }
            : { action: 'delete_regex', scope: 'character', regexIndex: 0 });
        }
        return proposalBlock({
          action: 'upsert_regex',
          scope,
          ...(scope === 'module' ? { moduleIndex: 0 } : {}),
          regexIndex: 0,
          comment: 'R0',
          type: 'editdisplay',
          in: 'aaa',
          out: 'NEW_FOR_R0',
        });
      };
      await app.sendMessage('정규식 1번 작업해줘');
      const msg = app.messages.at(-1);
      const item = msg.proposals[0];
      assert.equal(item.preview.ok, true, `${scope}/${scenario}: preview should succeed`);
      if (scenario === 'postpreview-reorder') {
        getList().reverse();
      } else if (scenario === 'postpreview-manual-edit') {
        getList()[0].in = 'aaa_manual';
      }
      await app.applyProposalItem(item, { skipDeleteConfirm: true });
      const listAfter = getList();
      const r1 = listAfter.find(r => r.in === 'bbb');
      assert.ok(r1, `${scope}/${scenario}: R1 must still exist`);
      assert.equal(r1.out, 'zzz', `${scope}/${scenario}: R1 must NEVER be overwritten`);
      if (scenario === 'postpreview-manual-edit') {
        assert.equal(item.applied, false, `${scope}/${scenario}: manual edit to R0.in must block apply`);
        assert.equal(listAfter[0].in, 'aaa_manual');
        assert.equal(listAfter[0].out, 'zzz');
      } else if (scenario === 'delete-inflight-reorder') {
        assert.equal(listAfter.length, 1);
        assert.equal(listAfter[0].in, 'bbb', `${scope}/${scenario}: only R0 should be deleted`);
      } else {
        const r0 = listAfter.find(r => r.in === 'aaa');
        assert.ok(r0);
        assert.equal(r0.out, 'NEW_FOR_R0', `${scope}/${scenario}: R0 must receive the update`);
      }
      await app.destroy();
    }
  }

  // 16f) High ⑥: Secondary chat mutations skip mutating switched chat A1 (before apply AND mid-compound)
  for (const timing of ['before-apply', 'mid-compound']) {
    for (const kind of ['create_greeting', 'create_persona', 'update_persona', 'create_module']) {
      const { state, app, ad, hooks } = makeHost();
      const rb = await ad.captureActiveRequestBinding();
      const extra = await app.gatherExtraContext({ targetKind: 'general', freeTalk: true }, '페르소나 수정', [], [], null, rb);
      const pinnedCtx = { targetKind: 'general', freeTalk: true, itemsShownFull: extra.itemsShownFull, strictEntryBoundLore: true, requestBinding: rb };
      const prop = kind === 'create_greeting'
        ? { action: 'create_greeting', content: 'NEW_GREETING', useInCurrentChat: true }
        : kind === 'create_persona'
          ? { action: 'create_persona', name: 'NewP', personaPrompt: 'P', bindToCurrentChat: true }
          : kind === 'update_persona'
            ? { action: 'update_persona', personaIndex: 0, personaPrompt: 'UPD_P0', bindToCurrentChat: true }
            : { action: 'create_module', name: 'NewM', enableInCurrentChat: true };
      const pr = await ad.previewProposal(prop, pinnedCtx, { requestBinding: rb, readItemPins: extra.initialReadItemPins });
      assert.equal(pr.ok, true, `${kind}/${timing}: preview should succeed`);
      const switchToA1 = () => { state.ti = 1; state.chars[0].chatPage = 1; };
      if (timing === 'before-apply') {
        switchToA1();
      } else {
        if (kind === 'create_greeting') hooks.afterSetChar = switchToA1;
        else hooks.afterSetDb = switchToA1;
      }
      const res = await ad.applyProposal(prop, pr.target, {
        hostBinding: pr.hostBinding,
        useInCurrentChat: Boolean(prop.useInCurrentChat),
        bindToCurrentChat: Boolean(prop.bindToCurrentChat),
        enableInCurrentChat: Boolean(prop.enableInCurrentChat),
      });
      assert.equal(res.ok, true, `${kind}/${timing}: primary write succeeds`);
      assert.equal(res.chatBindSkipped, true, `${kind}/${timing}: secondary chat write must be skipped`);
      assert.match(res.summary, /건너뛰|전환/, `${kind}/${timing}: summary must report partial-success skip`);
      assert.equal(state.chars[0].chats[1].fmIndex, -1, `${kind}/${timing}: A1 fmIndex must remain untouched`);
      assert.equal(state.chars[0].chats[1].bindedPersona, '', `${kind}/${timing}: A1 bindedPersona must remain untouched`);
      assert.deepEqual(state.chars[0].chats[1].modules, [], `${kind}/${timing}: A1 modules must remain untouched`);
      await app.destroy();
    }
  }

  // 16g) Medium: continueAssistantOutput appending "Done." preserves ALL unapplied proposal cards (regular, chunked_rewrite, batch_proposals)
  for (const mode of ['regular', 'chunked_rewrite', 'batch_proposals']) {
    const { state, api, app } = makeHost();
    app.manualTarget = mode === 'chunked_rewrite'
      ? { targetKind: 'char_field', fieldKey: 'desc' }
      : { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (mode === 'regular') {
        if (n === 1) return proposalBlock({ action: 'create_greeting', content: 'REG_G' });
        return '\nDone.';
      }
      if (mode === 'chunked_rewrite') {
        if (n === 1) return planBlock({ mode: 'chunked_rewrite', target: { kind: 'current' }, goal: 'rewrite desc', chunkSizeChars: 4000, step2Tasks: [] });
        if (n === 2) return chunkReply('CHUNKED_DESC_AFTER');
        return '\nDone.';
      }
      // batch_proposals (2 cards)
      if (n === 1) {
        return planBlock({
          mode: 'batch_proposals',
          goal: 'create 2 greetings',
          step2Tasks: [],
          step3Tasks: [
            { label: 'batch 1', instruction: 'make greeting 1' },
            { label: 'batch 2', instruction: 'make greeting 2' },
          ],
        });
      }
      if (n === 2) return proposalBlock({ action: 'create_greeting', content: 'BATCH_G_1' });
      if (n === 3) return proposalBlock({ action: 'create_greeting', content: 'BATCH_G_2' });
      return '\nDone.';
    };
    await app.sendMessage('run task');
    const msg = app.messages.at(-1);
    const expectedCount = mode === 'batch_proposals' ? 2 : 1;
    assert.equal(msg.proposals.length, expectedCount, `${mode}: Turn 1 should produce ${expectedCount} card(s)`);
    assert.equal(msg.proposals.every(p => p.preview?.ok && !p.applied), true);
    await app.continueAssistantOutput(msg);
    assert.equal(msg.proposals.length, expectedCount, `${mode}: continueAssistantOutput must preserve ALL ${expectedCount} unapplied card(s)`);
    assert.ok(msg.rawText.includes('Done.'));
    await app.destroy();
  }
});

test('P0 Review #13 hardening: omitted personaIndex, single-snapshot resolve, pin conflicts/overflow/chunked pins, persona multi-field guard/preview, delete owner/ID-absence uniqueness, indirect greeting binding, ID-less referenceChat TOCTOU, compact pin storage, regex label, partial-bind retry safety, and chat_message manual-edit guard', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [
            { comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
            { comment: 'R1', type: 'editdisplay', in: 'bbb', out: 'zzz', flag: 'g', ableFlag: true },
          ],
          trigger: [],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [
            { comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
          ],
          trigger: [],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0', largePortrait: false },
        { id: 'P1_ID', name: 'Persona1', note: 'note1', personaPrompt: 'SHORT_P1', largePortrait: false },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [],
        customscript: [
          { comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
          { comment: 'R1', type: 'editdisplay', in: 'bbb', out: 'zzz', flag: 'g', ableFlag: true },
        ],
        chatPage: 0,
        globalLore: [],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `MSG_${c}_0_ORIG`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `REF_A1_SECRET_${c}`, chatId: `m_${c}_1` }],
          },
          {
            id: `${c}_chat2`,
            name: `Chat${c}2`,
            note: `NOTE_${c}_2`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `REF_A2_WRONG_${c}`, chatId: `m_${c}_2` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        characters: structuredClone(state.chars),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (p?.selectedPersona !== undefined) state.selectedPersona = p.selectedPersona;
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter };
  }

  // 17a) H-01: Omitted personaIndex updates ONLY the selected persona (NEVER blindly picks last persona pin P1!)
  for (const sel of [0, 1]) {
    const { state, api, app } = makeHost();
    state.selectedPersona = sel;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_persona', personaPrompt: 'SELECTED_ONLY' });
    await app.sendMessage('페르소나 프롬프트 수정해줘');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    await app.applyAllProposals(msg);
    assert.equal(state.personas[sel].personaPrompt, 'SELECTED_ONLY', `selectedPersona=${sel} must be updated`);
    assert.equal(state.personas[1 - sel].personaPrompt, sel === 0 ? 'SHORT_P1' : 'SHORT_P0', 'non-selected persona must remain untouched');
    await app.destroy();
  }

  // 17b) H-02: Single-snapshot preview (no double-fetch race) + live writeSlot greetingContentHash check for patch_text
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    let inPreview = false;
    let dbReads = 0;
    const origDb = api.getDatabase;
    api.getDatabase = async () => {
      const db = await origDb();
      if (inPreview && ++dbReads === 1) state.personas.reverse();
      return db;
    };
    api.runLLMModel = async () => {
      inPreview = true;
      return proposalBlock({ action: 'update_persona', personaIndex: 0, personaPrompt: 'FOR_P0' });
    };
    await app.sendMessage('페르소나 수정');
    inPreview = false;
    const msg = app.messages.at(-1);
    assert.equal(dbReads, 1, 'update_persona preview must perform only ONE getDatabase() read');
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    await app.applyAllProposals(msg);
    assert.equal(state.personas.find(p => p.id === 'P0_ID').personaPrompt, 'FOR_P0');
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'SHORT_P1');
    await app.destroy();
  }
  {
    // patch_text on char_alt_greeting after post-preview reorder never touches ALT1
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'char_alt_greeting', greetingIndex: 0, fieldKey: 'alternateGreetings' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'patch_text', edits: [{ before: 'SHORT', after: 'EDITED' }] });
    await app.sendMessage('첫 메시지 수정');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    state.chars[0].alternateGreetings.reverse(); // [ALT_A_1_SHORT, ALT_A_0_SHORT]
    await app.applyAllProposals(msg);
    assert.equal(state.chars[0].alternateGreetings[0], 'ALT_A_1_SHORT', 'ALT1 must NEVER be modified by post-preview reorder');
    assert.equal(state.chars[0].alternateGreetings[1], 'ALT_A_0_EDITED', 'pinned ALT0 should be safely re-located & patched');
    await app.destroy();
  }

  // 17c) H-03: Focus+read_item conflict aborts; chunked_rewrite uses readItemPins; >256 overflow sentinel blocks unpinned edits across reload
  {
    // Focus P0 -> reverse -> read_item(persona, 0) -> update_persona(0) must abort with TARGET_CHANGED!
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'persona', personaIndex: 0, fieldKey: 'personaPrompt' };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        state.personas.reverse();
        return toolBlock('read_item', { kind: 'persona', personaIndex: 0 });
      }
      return proposalBlock({ action: 'update_persona', personaIndex: 0, personaPrompt: 'CLOBBER_P1' });
    };
    await app.sendMessage('페르소나 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'SHORT_P1');
    await app.destroy();
  }
  for (const chKind of ['persona', 'greeting']) {
    // Free-talk read_item -> reorder -> chunked_rewrite(personaIndex/greetingIndex: 0) NEVER sends P1/ALT1 to LLM
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 4;
    let n = 0;
    let leakedSecond = false;
    api.runLLMModel = async (req) => {
      n++;
      const flat = JSON.stringify(req.messages);
      if (n >= 3 && (flat.includes('SHORT_P1') || flat.includes('ALT_A_1_SHORT'))) leakedSecond = true;
      if (n === 1) {
        return toolBlock('read_item', chKind === 'persona' ? { kind: 'persona', personaIndex: 0 } : { kind: 'greeting', greetingIndex: 0 });
      }
      if (n === 2) {
        if (chKind === 'persona') state.personas.reverse();
        else state.chars[0].alternateGreetings.reverse();
        return planBlock({
          mode: 'chunked_rewrite',
          target: chKind === 'persona' ? { kind: 'persona', personaIndex: 0 } : { kind: 'greeting', greetingIndex: 0 },
          step2Tasks: [],
          goal: 'rewrite target 0',
          chunkSizeChars: 4000,
        });
      }
      return chunkReply('CHUNKED_SAFE_0');
    };
    await app.sendMessage(chKind === 'persona' ? '페르소나 분할 개편' : '추가 첫 메시지 분할 개편');
    const msg = app.messages.at(-1);
    assert.equal(leakedSecond, false, `${chKind} chunked_rewrite must NEVER send P1/ALT1 content to chunk LLM`);
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    await app.applyAllProposals(msg);
    if (chKind === 'persona') {
      assert.equal(state.personas.find(p => p.id === 'P0_ID').personaPrompt, 'CHUNKED_SAFE_0');
      assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'SHORT_P1');
    } else {
      assert.ok(state.chars[0].alternateGreetings.includes('ALT_A_1_SHORT'));
      assert.ok(state.chars[0].alternateGreetings.includes('CHUNKED_SAFE_0'));
    }
    await app.destroy();
  }
  {
    // Overflow sentinel: 270 personas (> 256 cap) -> P0 pin evicted -> reorder -> blocked BOTH in-session AND after reload+continue
    const { state, api, app } = makeHost();
    for (let i = 2; i < 270; i++) {
      state.personas.push({ id: `PID_${i}`, name: `Extra${i}`, note: '', personaPrompt: `EXTRA_${i}` });
    }
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return 'Drafting persona change...\n';
      return proposalBlock({ action: 'update_persona', personaIndex: 0, personaPrompt: 'OVERWROTE_WRONG' });
    };
    await app.sendMessage('페르소나 수정');
    const convId = app.activeConversationId;
    await app.startNewConversation();
    await app.loadConversationById(convId);
    const reloadedMsg = app.messages.at(-1);
    [state.personas[0], state.personas[1]] = [state.personas[1], state.personas[0]];
    await app.continueAssistantOutput(reloadedMsg);
    const item = reloadedMsg.proposals[0];
    assert.equal(item.preview.ok, false, 'evicted persona pin overflow must fail closed with TARGET_CHANGED after reload');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'SHORT_P1');
    await app.destroy();
  }

  // 17d) H-04: 52K persona note blocked without fieldKey under 48K budget; mixed note+personaPrompt shows prompt diff + note metaChanges; fieldEdits+personaPrompt both apply
  {
    const { state, api, app } = makeHost();
    const hugeNote = 'LONG_NOTE_HEAD-' + 'N'.repeat(52000) + '-TAIL';
    state.personas[0].note = hugeNote;
    app.settings.maxRequestChars = 48000;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_persona', personaIndex: 0, note: 'WIPED_NOTE' });
    await app.sendMessage('페르소나 메모 정리해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, '52K budget-evicted persona note must be blocked even without fieldKey');
    assert.equal(item.preview.code, 'TRUNCATED_OVERWRITE');
    assert.equal(state.personas[0].note, hugeNote);
    await app.destroy();
  }
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({
      action: 'update_persona',
      personaIndex: 0,
      fieldKey: 'note',
      note: 'NEW_NOTE',
      personaPrompt: 'NEW_PROMPT',
    });
    await app.sendMessage('페르소나 수정');
    const msg = app.messages.at(-1);
    const item = msg.proposals[0];
    assert.equal(item.preview.ok, true);
    assert.equal(item.preview.after, 'NEW_PROMPT', 'preview must surface personaPrompt diff even when fieldKey is note');
    assert.ok(item.preview.metaChanges.some(m => m.key === 'note' && m.after === 'NEW_NOTE'), 'preview metaChanges must surface note change too');
    await app.applyAllProposals(msg);
    assert.equal(state.personas[0].note, 'NEW_NOTE');
    assert.equal(state.personas[0].personaPrompt, 'NEW_PROMPT');
    await app.destroy();
  }
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({
      action: 'update_persona',
      personaIndex: 0,
      fieldKey: 'name',
      fieldEdits: [{ before: 'Persona0', after: 'Renamed0' }],
      personaPrompt: 'BOTH_APPLIED',
    });
    await app.sendMessage('페르소나 수정');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    await app.applyAllProposals(msg);
    assert.equal(state.personas[0].name, 'Renamed0', 'fieldEdits on name must apply');
    assert.equal(state.personas[0].personaPrompt, 'BOTH_APPLIED', 'personaPrompt must NOT be silently ignored alongside fieldEdits');
    await app.destroy();
  }

  // 17e) H-05: Owner-first delete_regex (module reorder + cross-char reorder) & strict ID-absence persona delete
  {
    // Module reorder [M0, M1] -> [M1, M0] after read_item(module 0, regex 0): delete_regex deletes M0's R0, NEVER M1's!
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 });
      if (n === 2) state.modules.reverse();
      return proposalBlock({ action: 'delete_regex', scope: 'module', moduleIndex: 0, regexIndex: 0 });
    };
    await app.sendMessage('모듈 1번 정규식 삭제');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    assert.equal(state.modules.find(m => m.id === 'MOD_1').regex.length, 1, 'M1 regex must NEVER be deleted');
    assert.equal(state.modules.find(m => m.id === 'MOD_0').regex.length, 1, 'M0 R0 must be deleted leaving only R1');
    assert.equal(state.modules.find(m => m.id === 'MOD_0').regex[0].comment, 'R1');
    await app.destroy();
  }
  {
    // Cross-character reorder (insert CharC before CharB) after read_item(targetCharIndex:1): delete_regex deletes CharB's R0, NEVER CharC's!
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
      if (n === 2) {
        const charC = structuredClone(state.chars[1]);
        charC.chaId = 'C';
        charC.name = 'CharC';
        state.chars.splice(1, 0, charC); // [A, C, B]
      }
      return proposalBlock({ action: 'delete_regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
    };
    await app.sendMessage('2번 캐릭터 정규식 삭제');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    assert.equal(state.chars.find(c => c.chaId === 'C').customscript.length, 2, 'CharC regexes must NEVER be deleted');
    assert.equal(state.chars.find(c => c.chaId === 'B').customscript.length, 1, 'CharB R0 must be deleted');
    await app.destroy();
  }
  {
    // ID-less P0 vs identical-content ID-bearing P1 -> post-preview reorder deletes ONLY ID-less P0, NEVER P1!
    const { state, app, ad } = makeHost();
    delete state.personas[0].id;
    state.personas[1] = { ...structuredClone(state.personas[0]), id: 'P1_ID' };
    const pr = await ad.previewProposal({ action: 'delete_persona', personaIndex: 0 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.personas.reverse(); // [P1 (id:'P1_ID'), P0 (no id)]
    await ad.applyProposal({ action: 'delete_persona', personaIndex: 0 }, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(state.personas.length, 1);
    assert.equal(state.personas[0].id, 'P1_ID', 'ID-bearing P1 must NEVER be deleted when ID-less P0 was previewed');
    await app.destroy();
  }

  // 17f) H-06: Indirect create_greeting (empty alternateGreetings replace_text) skips mutating switched chat A1
  {
    const { state, app, ad } = makeHost();
    state.chars[0].alternateGreetings = [];
    const rb = await ad.captureActiveRequestBinding();
    const pr = await ad.previewProposal(
      { action: 'replace_text', content: 'FIRST_ALT' },
      { targetKind: 'char_alt_greeting', fieldKey: 'alternateGreetings' },
      { requestBinding: rb }
    );
    assert.equal(pr.ok, true);
    assert.equal(pr.createsGreeting, true);
    // Switch A0 -> A1 before applying with useInCurrentChat: true!
    state.ti = 1;
    state.chars[0].chatPage = 1;
    const res = await ad.applyProposal(
      { action: 'replace_text', content: 'FIRST_ALT' },
      pr.target,
      { hostBinding: pr.hostBinding, useInCurrentChat: true }
    );
    assert.equal(res.ok, true);
    assert.equal(res.chatBindSkipped, true);
    assert.equal(state.chars[0].chats[1].fmIndex, -1, 'switched chat A1 fmIndex must remain -1');
    await app.destroy();
  }

  // 17g) H-07: ID-less referenceChat TOCTOU swap during getChatFromIndex & duplicate names both abort BEFORE LLM call
  for (const mode of ['swap-during-read', 'dup-name']) {
    const { state, api, app } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    if (mode === 'dup-name') state.chars[0].chats[2].name = state.chars[0].chats[1].name;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    await app.refreshContextSnapshot({ forceChatList: true });
    app.setReferenceChat(1);
    if (mode === 'swap-during-read') {
      const origGetChat = api.getChatFromIndex;
      let swapped = false;
      api.getChatFromIndex = async (ci, idx) => {
        if (!swapped && idx === 1) {
          swapped = true;
          const [c0, c1, c2] = state.chars[0].chats;
          state.chars[0].chats = [c0, c2, c1];
        }
        return await origGetChat(ci, idx);
      };
    }
    let calls = 0;
    api.runLLMModel = async () => { calls++; return 'should not run'; };
    await app.sendMessage('참조 채팅 정리해줘');
    assert.equal(calls, 0, `ID-less referenceChat (${mode}) must abort BEFORE calling LLM`);
    assert.ok(app.messages.at(-1).error);
    await app.destroy();
  }

  // 17h) H-08: 48 regexes × 22KB out + 3 proposals stays compact (< 50KB) and NEVER evicts pinned conversation
  {
    const { state, api, app } = makeHost();
    state.chars[0].customscript = Array.from({ length: 48 }, (_, i) => ({
      comment: `BigR${i}`,
      type: 'editdisplay',
      in: `pat_${i}`,
      out: `OUT_${i}_` + 'Z'.repeat(22000),
      flag: 'g',
      ableFlag: true,
    }));
    // Create & pin an existing conversation first!
    await app.startNewConversation();
    app.messages.push({ role: 'user', content: 'pinned convo' }, { role: 'assistant', content: 'keep me' });
    await app.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
    const pinnedId = app.activeConversationId;
    await app.togglePinSavedConversation(pinnedId);

    await app.startNewConversation();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'create_greeting', content: 'G1' }),
      proposalBlock({ action: 'create_greeting', content: 'G2' }),
      proposalBlock({ action: 'create_greeting', content: 'G3' }),
    ].join('\n');
    await app.sendMessage('정규식 목록 확인하고 새 인사말 3개 만들어줘');
    const rawStore = await api.pluginStorage.getItem('risuhelper_conversations_v1');
    const storeBytes = new TextEncoder().encode(String(rawStore || '')).byteLength;
    assert.ok(storeBytes < 50000, `48×22KB regexes + 3 proposals must stay compact (<50KB), got ${storeBytes}B`);
    const parsedStore = JSON.parse(rawStore);
    assert.ok(parsedStore.conversations.some(c => c.id === pinnedId && c.pinned), 'pinned conversation must NOT be deleted');
    await app.destroy();
  }

  // 17i) Medium #1: Reordered regex preview label reflects resolved R0 (NOT stale R1!)
  for (const act of ['upsert_regex', 'delete_regex']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', regexIndex: 0 });
      if (n === 2) state.chars[0].customscript.reverse(); // [R1, R0]
      return proposalBlock(act === 'delete_regex'
        ? { action: 'delete_regex', scope: 'character', regexIndex: 0 }
        : { action: 'upsert_regex', scope: 'character', regexIndex: 0, comment: 'R0', type: 'editdisplay', in: 'aaa', out: 'NEW' });
    };
    await app.sendMessage('정규식 1번 처리');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    assert.ok(item.preview.label.includes('R0'), `${act}: preview label must show resolved R0, got: ${item.preview.label}`);
    assert.equal(item.preview.label.includes('R1'), false, `${act}: preview label must NOT show stale R1`);
    await app.destroy();
  }

  // 17j) Medium #2: Secondary chat bind error after create_persona marks card applied with undoId (retrying does NOT duplicate persona)
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'create_persona', name: 'NewP', personaPrompt: 'NP', bindToCurrentChat: true });
    await app.sendMessage('새 페르소나 만들어줘');
    const msg = app.messages.at(-1);
    const item = msg.proposals[0];
    api.setChatToIndex = async () => { throw new Error('chat storage failed'); };
    await app.applyProposalItem(item);
    assert.equal(item.applied, true, 'card must be marked applied when persona DB write succeeded');
    assert.ok(item.undoId, 'undoId must be saved so user can undo the created persona');
    assert.equal(state.personas.length, 3);
    // Calling applyAllProposals again must NOT create a duplicate 4th persona
    await app.applyAllProposals(msg);
    assert.equal(state.personas.length, 3, 'retrying must NEVER create a duplicate persona');
    await app.destroy();
  }

  // 17k) Medium #3: Manual edit to focused chat_message (same messageId) during LLM wait blocks replace_text with TARGET_CHANGED
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      state.chars[0].chats[0].message[0].data = 'USER_MANUAL_MSG_EDIT';
      return proposalBlock({ action: 'replace_text', content: 'STALE_OVERWRITE' });
    };
    await app.sendMessage('이 메시지 다듬어줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'manual edit to same messageId during LLM wait must block replace_text');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].message[0].data, 'USER_MANUAL_MSG_EDIT');
    await app.destroy();
  }
});

test('P0 Review #14 hardening: cross-char greeting reorder, omitted moduleIndex owner lock, 256+ omitted personaIndex, ID-bearing persona delete fingerprint, duplicate charId regex, ID-less active chat fingerprint, plan targetCharIndex alias, focused module_regex read_item, empty chat_message conflict, continuation messageId check, full-transcript referenceChat fingerprint, and create_module chatBindFailed', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [
            { comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'm0_out', flag: 'g', ableFlag: true },
          ],
          trigger: [],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [
            { comment: 'M1_R0', type: 'editdisplay', in: 'm1_in', out: 'm1_out', flag: 'g', ableFlag: true },
          ],
          trigger: [],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0', largePortrait: false },
        { id: 'P1_ID', name: 'Persona1', note: 'note1', personaPrompt: 'SHORT_P1', largePortrait: false },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [],
        customscript: [
          { comment: `R0_${c}`, type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true },
        ],
        chatPage: 0,
        globalLore: [],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [{ role: 'user', data: `MSG_${c}_0_ORIG`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [
              { role: 'user', data: 'SAME_FIRST', chatId: `m_${c}_1a` },
              { role: 'char', data: `MIDDLE_A1_${c}`, chatId: `m_${c}_1b` },
              { role: 'user', data: 'SAME_LAST', chatId: `m_${c}_1c` },
            ],
          },
          {
            id: `${c}_chat2`,
            name: `Chat${c}2`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            message: [
              { role: 'user', data: 'SAME_FIRST', chatId: `m_${c}_2a` },
              { role: 'char', data: `MIDDLE_A2_WRONG_${c}`, chatId: `m_${c}_2b` },
              { role: 'user', data: 'SAME_LAST', chatId: `m_${c}_2c` },
            ],
          },
        ],
      })),
    };
    let sendChatCount = 0;
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      sendChat: async () => { sendChatCount++; return true; },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        characters: structuredClone(state.chars),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (p?.selectedPersona !== undefined) state.selectedPersona = p.selectedPersona;
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter, getSendChatCount: () => sendChatCount };
  }

  // 18a) H1: Cross-character greeting reorder [A,B] -> [A,C,B] never touches C in update_greeting, delete_greeting, or chunked_rewrite
  for (const mode of ['update_greeting', 'delete_greeting', 'chunked_rewrite']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 4;
    let n = 0;
    let leakedC = false;
    api.runLLMModel = async (req) => {
      n++;
      if (n >= 3 && JSON.stringify(req.messages).includes('C_GREET_SECRET')) leakedC = true;
      if (n === 1) return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 });
      if (n === 2) {
        const charC = structuredClone(state.chars[1]);
        charC.chaId = 'C';
        charC.name = 'CharC';
        charC.alternateGreetings = ['C_GREET_SECRET', 'C_GREET_2'];
        state.chars.splice(1, 0, charC); // [A, C, B]
        if (mode === 'chunked_rewrite') {
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'greeting', charIndex: 1, greetingIndex: 0 }, step2Tasks: [], goal: 'rewrite B greeting', chunkSizeChars: 4000 });
        }
        if (mode === 'delete_greeting') {
          return proposalBlock({ action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 });
        }
        return proposalBlock({ action: 'update_greeting', targetCharIndex: 1, greetingIndex: 0, edits: [{ before: 'SHORT', after: 'NEW_B' }] });
      }
      return chunkReply('B_CHUNKED_GREET');
    };
    await app.sendMessage('2번 캐릭터 추가 첫 메시지 작업');
    const msg = app.messages.at(-1);
    assert.equal(leakedC, false, `${mode}: CharC greeting must NEVER be sent to chunk LLM`);
    const item = msg.proposals[0];
    assert.equal(item?.preview?.ok, true, `${mode}: pinned CharB should re-locate cleanly`);
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    const charC = state.chars.find(c => c.chaId === 'C');
    const charB = state.chars.find(c => c.chaId === 'B');
    assert.deepEqual(charC.alternateGreetings, ['C_GREET_SECRET', 'C_GREET_2'], `${mode}: CharC greetings must NEVER be touched`);
    if (mode === 'delete_greeting') assert.equal(charB.alternateGreetings.length, 1);
    else if (mode === 'chunked_rewrite') assert.equal(charB.alternateGreetings[0], 'B_CHUNKED_GREET');
    else assert.equal(charB.alternateGreetings[0], 'ALT_B_0_NEW_B');
    await app.destroy();
  }

  // 18b) H2: Open module M0 + read_item(M1, regex 0) -> omitted moduleIndex modifies/deletes M0 (NEVER M1!)
  for (const act of ['upsert_regex', 'delete_regex']) {
    const { state, api, app } = makeHost();
    app.manualTarget = {
      targetKind: 'general',
      freeTalk: true,
      moduleDomHints: { tab: 'regex', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'M0_R0' }], textPreview: 'm0_out' },
    };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'module', moduleIndex: 1, regexIndex: 0 });
      if (act === 'delete_regex') {
        return proposalBlock({ action: 'delete_regex', scope: 'module', regexIndex: 0 });
      }
      return proposalBlock({ action: 'upsert_regex', scope: 'module', regexIndex: 0, comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'M0_UPDATED' });
    };
    await app.sendMessage('모듈 정규식 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item?.preview?.ok, true, `${act}: open M0 should preview cleanly`);
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    assert.equal(state.modules[1].regex.length, 1, `${act}: M1 regex must NEVER be deleted`);
    assert.equal(state.modules[1].regex[0].out, 'm1_out', `${act}: M1 regex must NEVER be overwritten`);
    if (act === 'delete_regex') assert.equal(state.modules[0].regex.length, 0);
    else assert.equal(state.modules[0].regex[0].out, 'M0_UPDATED');
    await app.destroy();
  }

  // 18c) H3: 270 personas (> 256 cap) + selectedPersona:0 + swap [P0,P1] + omitted personaIndex across normal, reload+continue, and chunked_rewrite
  for (const mode of ['normal', 'reload-continue', 'chunked_rewrite']) {
    const { state, api, app } = makeHost();
    for (let i = 2; i < 270; i++) {
      state.personas.push({ id: `PID_${i}`, name: `Extra${i}`, note: '', personaPrompt: `EXTRA_${i}`, largePortrait: false });
    }
    state.selectedPersona = 0;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 4;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (mode === 'reload-continue') {
        if (n === 1) return 'Working on persona...\n';
        return proposalBlock({ action: 'update_persona', personaPrompt: 'OMITTED_IDX_UPD' });
      }
      if (mode === 'chunked_rewrite') {
        if (n === 1) {
          [state.personas[0], state.personas[1]] = [state.personas[1], state.personas[0]];
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'persona' }, step2Tasks: [], goal: 'rewrite selected persona', chunkSizeChars: 4000 });
        }
        return chunkReply('CHUNKED_P0_ONLY');
      }
      [state.personas[0], state.personas[1]] = [state.personas[1], state.personas[0]];
      return proposalBlock({ action: 'update_persona', personaPrompt: 'FOR_P0_SELECTED' });
    };
    await app.sendMessage('페르소나 프롬프트 수정');
    let msg = app.messages.at(-1);
    if (mode === 'reload-continue') {
      const id = app.activeConversationId;
      await app.startNewConversation();
      await app.loadConversationById(id);
      msg = app.messages.at(-1);
      [state.personas[0], state.personas[1]] = [state.personas[1], state.personas[0]];
      await app.continueAssistantOutput(msg);
      assert.equal(msg.proposals[0]?.preview?.ok, false, 'reload-continue after P0/P1 swap must block with TARGET_CHANGED');
      assert.equal(msg.proposals[0]?.preview?.code, 'TARGET_CHANGED');
    } else {
      assert.equal(msg.proposals[0]?.preview?.ok, true, `${mode}: selectedAtCapture P0 pin must survive >256 overflow`);
      await app.applyAllProposals(msg);
      assert.equal(state.personas.find(p => p.id === 'P0_ID').personaPrompt, mode === 'chunked_rewrite' ? 'CHUNKED_P0_ONLY' : 'FOR_P0_SELECTED');
    }
    assert.equal(state.personas.find(p => p.id === 'P1_ID').personaPrompt, 'SHORT_P1', `${mode}: P1 must NEVER be modified`);
    await app.destroy();
  }

  // 18d) H4: ID-bearing persona delete verifies BOTH unique ID AND captured fingerprint (manual edit or duplicate-ID swap blocks deletion)
  {
    const { state, app, ad } = makeHost();
    const pr = await ad.previewProposal({ action: 'delete_persona', personaIndex: 0 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.personas[0].personaPrompt = 'MANUALLY_EDITED_AFTER_PREVIEW';
    await assert.rejects(
      () => ad.applyProposal({ action: 'delete_persona', personaIndex: 0 }, pr.target, { hostBinding: pr.hostBinding }),
      /변경되어 삭제를 중단/,
      'editing ID-bearing persona prompt after preview must block deletion'
    );
    assert.equal(state.personas.length, 2);
    await app.destroy();
  }
  {
    // Duplicate ID where original P0 vanishes and only P1 with same ID & different content remains -> blocked!
    const { state, app, ad } = makeHost();
    const pr = await ad.previewProposal({ action: 'delete_persona', personaIndex: 0 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.personas[1].id = 'P0_ID';
    state.personas.shift(); // Original P0 gone; only P1 with P0_ID & SHORT_P1 remains!
    state.personas.push({ id: 'P2_ID', name: 'Keep', note: '', personaPrompt: 'KEEP' });
    await assert.rejects(
      () => ad.applyProposal({ action: 'delete_persona', personaIndex: 0 }, pr.target, { hostBinding: pr.hostBinding }),
      /변경되어 삭제를 중단/,
      'different persona reusing deleted P0_ID must NOT be deleted'
    );
    assert.equal(state.personas.length, 2);
    await app.destroy();
  }

  // 18e) H5: Duplicate charId before CharB blocks regex delete/upsert with TARGET_CHANGED (no fast-path bypass!)
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
      if (n === 2) {
        const dupB = structuredClone(state.chars[1]); // SAME chaId: 'B'!
        dupB.name = 'DupCharC';
        state.chars.splice(1, 0, dupB); // [A, DupCharC(id='B'), CharB(id='B')]
      }
      return proposalBlock({ action: 'delete_regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
    };
    await app.sendMessage('2번 캐릭터 정규식 삭제');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'duplicate charId must abort regex delete preview');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[1].customscript.length, 1);
    assert.equal(state.chars[2].customscript.length, 1);
    await app.destroy();
  }

  // 18f) H6: ID-less active chats [A0, A1] swapped -> ghostwrite send (including reloaded 9K), persona bind, and indirect greeting ALL refuse to mutate A1
  {
    const { state, api, app, getSendChatCount } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    app.manualTarget = { targetKind: 'chat_input' };
    app._maxCallsOverride = 1;
    app.askConfirm = async () => true;
    const longDraft = 'GHOST_9K_' + 'G'.repeat(9000);
    api.runLLMModel = async () => proposalBlock({ action: 'replace_text', content: longDraft });
    await app.sendMessage('대필 작성');
    const convId = app.activeConversationId;
    await app.startNewConversation();
    await app.loadConversationById(convId);
    // Swap ID-less A0 & A1!
    [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]];
    const reloadedItem = app.messages.at(-1).proposals[0];
    await app.sendDraftProposalItem(reloadedItem);
    assert.equal(getSendChatCount(), 0, 'reloaded 9K ghostwrite must NEVER send to swapped ID-less chat A1');
    assert.equal(reloadedItem.sent, false);
    await app.destroy();
  }
  {
    // ID-less active chat swap before persona bind & indirect greeting creation
    const { state, app, ad } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    state.chars[0].alternateGreetings = [];
    const rb = await ad.captureActiveRequestBinding();
    const prPersona = await ad.previewProposal({ action: 'create_persona', name: 'NP', personaPrompt: 'P', bindToCurrentChat: true }, { targetKind: 'general' }, { requestBinding: rb });
    const prGreet = await ad.previewProposal({ action: 'replace_text', content: 'FIRST_ALT' }, { targetKind: 'char_alt_greeting', fieldKey: 'alternateGreetings' }, { requestBinding: rb });
    assert.equal(prPersona.ok, true);
    assert.equal(prGreet.ok, true);
    [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]];
    const rP = await ad.applyProposal({ action: 'create_persona', name: 'NP', personaPrompt: 'P', bindToCurrentChat: true }, prPersona.target, { hostBinding: prPersona.hostBinding, bindToCurrentChat: true });
    const rG = await ad.applyProposal({ action: 'replace_text', content: 'FIRST_ALT' }, prGreet.target, { hostBinding: prGreet.hostBinding, useInCurrentChat: true });
    assert.equal(rP.chatBindSkipped, true, 'ID-less swapped chat must skip persona bind');
    assert.equal(rG.chatBindSkipped, true, 'ID-less swapped chat must skip indirect greeting chat switch');
    assert.equal(state.chars[0].chats[0].bindedPersona, '');
    assert.equal(state.chars[0].chats[0].fmIndex, -1);
    await app.destroy();
  }

  // 18g) H7: chunked_rewrite targetCharIndex alias targets CharB (NOT CharA!) and unknown *Index key is rejected
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 4;
    let n = 0;
    let leakedA = false;
    api.runLLMModel = async (req) => {
      n++;
      if (n >= 3 && JSON.stringify(req.messages).includes('ALT_A_0_SHORT')) leakedA = true;
      if (n === 1) return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 });
      if (n === 2) {
        return planBlock({ mode: 'chunked_rewrite', target: { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 }, step2Tasks: [], goal: 'rewrite B greeting via alias', chunkSizeChars: 4000 });
      }
      return chunkReply('B_VIA_ALIAS');
    };
    await app.sendMessage('2번 캐릭터 인사말 개편');
    const msg = app.messages.at(-1);
    assert.equal(leakedA, false, 'targetCharIndex:1 alias must read CharB, NEVER CharA');
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    await app.applyAllProposals(msg);
    assert.equal(state.chars[0].alternateGreetings[0], 'ALT_A_0_SHORT', 'CharA must remain untouched');
    assert.equal(state.chars[1].alternateGreetings[0], 'B_VIA_ALIAS', 'CharB must receive the update');
    await app.destroy();
  }

  // 18h) M1: Focused module_regex + read_item(same module_regex) succeeds cleanly (NO false TARGET_CHANGED!)
  for (const act of ['upsert_regex', 'delete_regex']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'module_regex', moduleIndex: 0, regexIndex: 0 };
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 });
      if (act === 'delete_regex') return proposalBlock({ action: 'delete_regex', scope: 'module', moduleIndex: 0, regexIndex: 0 });
      return proposalBlock({ action: 'upsert_regex', scope: 'module', moduleIndex: 0, regexIndex: 0, comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'M0_CLEAN_EDIT' });
    };
    await app.sendMessage('현재 모듈 정규식 처리');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item?.preview?.ok, true, `${act}: focused module_regex + read_item must NOT falsely fail TARGET_CHANGED`);
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    if (act === 'delete_regex') assert.equal(state.modules[0].regex.length, 0);
    else assert.equal(state.modules[0].regex[0].out, 'M0_CLEAN_EDIT');
    await app.destroy();
  }

  // 18i) M2: Clearing focused chat_message to '' during LLM wait blocks replace_text with TARGET_CHANGED
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      state.chars[0].chats[0].message[0].data = '';
      return proposalBlock({ action: 'replace_text', content: 'SHOULD_NOT_OVERWRITE_EMPTY' });
    };
    await app.sendMessage('메시지 다듬어줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'clearing message to empty string must block replace_text');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].message[0].data, '');
    await app.destroy();
  }

  // 18j) M3: Replacing messageId at same chat_message index before continueAssistantOutput aborts BEFORE calling LLM
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    let calls = 0;
    let leakedNew = false;
    api.runLLMModel = async (req) => {
      calls++;
      if (JSON.stringify(req.messages).includes('SWAPPED_MSG_SECRET')) leakedNew = true;
      return 'Turn 1 partial.\n';
    };
    await app.sendMessage('메시지 다듬어줘');
    assert.equal(calls, 1);
    state.chars[0].chats[0].message[0] = { role: 'user', data: 'SWAPPED_MSG_SECRET', chatId: 'm_REPLACED' };
    const msg = app.messages.at(-1);
    await app.continueAssistantOutput(msg);
    assert.equal(calls, 1, 'continuation must abort BEFORE calling LLM when messageId changed');
    assert.equal(leakedNew, false, 'replaced message text must NEVER leak into continuation prompt');
    assert.ok(msg.continueError);
    await app.destroy();
  }

  // 18k) M4 + _applyCreateModule chatBindFailed contract
  {
    // ID-less referenceChat where ONLY middle message differs (same name/count/note/first/last) -> swapped during getChatFromIndex -> aborts BEFORE LLM
    const { state, api, app } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    state.chars[0].chats[2].name = 'ChatA2'; // distinct name at capture; swap replaces content during read
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    await app.refreshContextSnapshot({ forceChatList: true });
    app.setReferenceChat(1); // ChatA1 (middle: MIDDLE_A1_A)
    const origGetChat = api.getChatFromIndex;
    let tampered = false;
    api.getChatFromIndex = async (ci, idx) => {
      if (!tampered && idx === 1) {
        tampered = true;
        // Same name, same note, same count, same first & last — ONLY middle message differs!
        state.chars[0].chats[1].message[1].data = 'MIDDLE_A2_TAMPERED';
      }
      return await origGetChat(ci, idx);
    };
    let calls = 0;
    api.runLLMModel = async () => { calls++; return 'should not run'; };
    await app.sendMessage('참조 채팅 정리');
    assert.equal(calls, 0, 'middle-message change in ID-less referenceChat must abort BEFORE LLM');
    assert.ok(app.messages.at(-1).error);
    await app.destroy();
  }
  {
    // _applyCreateModule returns chatBindFailed (NOT chatBindSkipped) when secondary chat save throws
    const { state, api, app, ad } = makeHost();
    const rb = await ad.captureActiveRequestBinding();
    const pr = await ad.previewProposal({ action: 'create_module', name: 'ModNew', enableInCurrentChat: true }, { targetKind: 'general' }, { requestBinding: rb });
    assert.equal(pr.ok, true);
    api.setChatToIndex = async () => { throw new Error('disk full'); };
    const res = await ad.applyProposal({ action: 'create_module', name: 'ModNew', enableInCurrentChat: true }, pr.target, { hostBinding: pr.hostBinding, enableInCurrentChat: true });
    assert.equal(res.ok, true);
    assert.equal(res.chatBindFailed, true, 'non-TARGET_CHANGED error must set chatBindFailed: true');
    assert.equal(res.chatBindSkipped, undefined, 'non-TARGET_CHANGED error must NOT set chatBindSkipped');
    assert.equal(state.modules.length, 3);
    await app.destroy();
  }
});

// 19) Review #15 regression suite: H1-H9 + M1-M2
test('19) Review #15: unbounded char uniqueness, post-preview dup char, field/authorNote owner pins, freeTalk openModuleId, unified ID-less chat & Undo, single selectedPersona binding, chat_message OOB, strict plan target, M1 & M2', async () => {
  const { createMemoryStorage, proposalBlock } = await import('./helpers/boot-bundle.mjs');
  const { createMockDocument } = await import('./helpers/mock-document.mjs');
  const { RisuHelperApp } = await import('../src/ui.js');
  const { normalizePlanTarget } = await import('../src/llm.js');
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [{ comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'm0_out', flag: 'g', ableFlag: true }],
          trigger: [],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [{ comment: 'M1_R0', type: 'editdisplay', in: 'm1_in', out: 'm1_out', flag: 'g', ableFlag: true }],
          trigger: [],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0', largePortrait: false },
        { id: 'P1_ID', name: 'Persona1', note: 'note1', personaPrompt: 'SHORT_P1', largePortrait: false },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [],
        customscript: [{ comment: `R0_${c}`, type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true }],
        chatPage: 0,
        globalLore: [],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_0_ORIG`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_1_ORIG`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        characters: structuredClone(state.chars),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (p?.selectedPersona !== undefined) state.selectedPersona = p.selectedPersona;
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    return { state, api, app, ad: app.adapter };
  }

  // 19a) H1: Unbounded character uniqueness scan (67 chars, sparse hole, getCharacterFromIndex error fails closed)
  for (const mode of ['valid67', 'dup67', 'hole_dup', 'read_error']) {
    const { state, api, app } = makeHost();
    const bRef = state.chars[1];
    const filler = (i) => ({ ...structuredClone(bRef), name: `Fill${i}`, chaId: `F_${i}` });
    if (mode === 'valid67' || mode === 'dup67') {
      state.chars.splice(1, 0, ...Array.from({ length: 65 }, (_, i) => filler(i)));
    }
    const bIdx = state.chars.indexOf(bRef);
    const dupB = { ...structuredClone(bRef), name: 'DupB' };
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', targetCharIndex: bIdx, regexIndex: 0 });
      if (mode === 'dup67') state.chars.splice(1, 0, dupB);
      if (mode === 'hole_dup') state.chars.splice(1, 0, dupB, null);
      if (mode === 'read_error') {
        const baseDb = api.getDatabase;
        api.getDatabase = async () => {
          const d = await baseDb();
          delete d.characters;
          return d;
        };
        state.chars.splice(1, 0, dupB);
        const orig = api.getCharacterFromIndex;
        api.getCharacterFromIndex = async (i) => {
          if (i === 2) throw new Error('busy');
          return await orig(i);
        };
      }
      return proposalBlock({ action: 'delete_regex', scope: 'character', targetCharIndex: bIdx, regexIndex: 0 });
    };
    await app.sendMessage('정규식 삭제');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'valid67') {
      assert.equal(item.preview.ok, true, 'valid 67th char must NOT be rejected by 60/64 cap');
      await app.applyProposalItem(item, { skipDeleteConfirm: true });
      assert.equal(state.chars[bIdx].customscript.length, 0);
    } else {
      assert.equal(item.preview.ok, false, `${mode}: duplicate/error must fail closed with TARGET_CHANGED`);
      assert.equal(item.preview.code, 'TARGET_CHANGED');
      for (const ch of state.chars.filter(x => x?.chaId === 'B')) {
        assert.equal(ch.customscript.length, 1, `${mode}: no char B/DupB regex may be deleted`);
      }
    }
    await app.destroy();
  }

  // 19b) H2: Post-preview duplicate charId (including reload) & ID-less -> ID char replacement fail closed at apply
  for (const mode of ['regex_reload', 'greeting_post']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    const isGreet = mode === 'greeting_post';
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        return toolBlock('read_item', isGreet
          ? { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 }
          : { kind: 'regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
      }
      return proposalBlock(isGreet
        ? { action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 }
        : { action: 'delete_regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
    };
    await app.sendMessage('삭제해줘');
    let msg = app.messages.at(-1);
    assert.equal(msg.proposals[0]?.preview?.ok, true);
    const dupB = { ...structuredClone(state.chars[1]), name: 'DupBeforeB' };
    state.chars.splice(1, 0, dupB);
    if (mode === 'regex_reload') {
      const id = app.activeConversationId;
      await app.startNewConversation();
      await app.loadConversationById(id);
      msg = app.messages.at(-1);
    }
    const item = msg.proposals[0];
    await app.applyProposalItem(item, { skipDeleteConfirm: true });
    assert.equal(item.applied, false, `${mode}: post-preview duplicate charId must block apply`);
    for (const ch of state.chars.filter(x => x?.chaId === 'B')) {
      assert.equal(isGreet ? ch.alternateGreetings.length : ch.customscript.length, isGreet ? 2 : 1);
    }
    await app.destroy();
  }
  {
    // ID-less char B replaced by ID-bearing char C with identical name at same index -> blocked!
    const { state, app, ad } = makeHost();
    delete state.chars[1].chaId;
    const pr = await ad.previewProposal({ action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.chars[1] = { ...structuredClone(state.chars[1]), chaId: 'NEW_ID_C' };
    await assert.rejects(
      () => ad.applyProposal({ action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 }, pr.target, { hostBinding: pr.hostBinding }),
      /변경되어/,
      'ID-less char replaced by ID-bearing char with same name must be rejected'
    );
    assert.equal(state.chars[1].alternateGreetings.length, 2);
    await app.destroy();
  }

  // 19c) H3: greetingIndex:-1, char_field (desc), and cross-chat authorNote owner pinning across reorder (edits & chunked_rewrite)
  for (const mode of ['fm_chunk', 'desc_edits', 'note_chunk']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 4;
    let n = 0;
    let leakedWrong = false;
    api.runLLMModel = async (req) => {
      n++;
      const flat = JSON.stringify(req.messages);
      if (n >= 3 && (flat.includes('CHAR_C_SECRET') || flat.includes('NOTE_INTRUDER_SECRET'))) leakedWrong = true;
      if (n === 1) {
        if (mode === 'fm_chunk') return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: -1 });
        if (mode === 'desc_edits') return toolBlock('read_item', { kind: 'char_field', field: 'desc', targetCharIndex: 1 });
        return toolBlock('read_item', { kind: 'authorNote', targetChatIndex: 1 });
      }
      if (n === 2) {
        if (mode === 'note_chunk') {
          state.chars[0].chats.splice(1, 0, {
            id: 'A_intruder', name: 'Intruder', note: 'NOTE_INTRUDER_SECRET', fmIndex: -1,
            bindedPersona: '', modules: [], localLore: [], scriptstate: {}, message: [],
          });
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'authorNote', chatIndex: 1 }, step2Tasks: [], goal: 'rewrite note', chunkSizeChars: 4000 });
        }
        const intruder = { ...structuredClone(state.chars[1]), chaId: 'C_INTRUDER', name: 'CharC', desc: 'CHAR_C_SECRET_ORIG', firstMessage: 'CHAR_C_SECRET_FM' };
        state.chars.splice(1, 0, intruder); // [A, C, B]
        if (mode === 'fm_chunk') {
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'greeting', charIndex: 1, greetingIndex: -1 }, step2Tasks: [], goal: 'rewrite fm', chunkSizeChars: 4000 });
        }
        return proposalBlock({ action: 'update_field', field: 'desc', targetCharIndex: 1, edits: [{ before: 'ORIG', after: 'SAFE_B' }] });
      }
      return chunkReply(mode === 'note_chunk' ? 'REWRITTEN_NOTE_1' : 'REWRITTEN_FM_B');
    };
    await app.sendMessage('대상 수정');
    const msg = app.messages.at(-1);
    assert.equal(leakedWrong, false, `${mode}: intruder text must NEVER leak into chunk LLM`);
    assert.equal(msg.proposals[0]?.preview?.ok, true, `${mode}: pinned target should safely re-locate`);
    await app.applyAllProposals(msg);
    if (mode === 'note_chunk') {
      assert.equal(state.chars[0].chats.find(c => c.id === 'A_intruder').note, 'NOTE_INTRUDER_SECRET');
      assert.equal(state.chars[0].chats.find(c => c.id === 'A_chat1').note, 'REWRITTEN_NOTE_1');
    } else if (mode === 'fm_chunk') {
      assert.equal(state.chars.find(c => c.chaId === 'C_INTRUDER').firstMessage, 'CHAR_C_SECRET_FM');
      assert.equal(state.chars.find(c => c.chaId === 'B').firstMessage, 'REWRITTEN_FM_B');
    } else {
      assert.equal(state.chars.find(c => c.chaId === 'C_INTRUDER').desc, 'CHAR_C_SECRET_ORIG');
      assert.equal(state.chars.find(c => c.chaId === 'B').desc, 'DESC_B_SAFE_B');
    }
    await app.destroy();
  }

  // 19d) H4: Free-talk open module M0 deleted mid-flight (+ M1 read_item) -> omitted moduleIndex delete_regex MUST NOT touch M1
  {
    const { state, api, app } = makeHost();
    app.manualTarget = {
      targetKind: 'general',
      freeTalk: true,
      moduleDomHints: { tab: 'regex', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'M0_R0' }], textPreview: 'm0_out' },
    };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'module', moduleIndex: 1, regexIndex: 0 });
      state.modules.shift(); // Delete M0 -> M1 shifts to index 0!
      return proposalBlock({ action: 'delete_regex', scope: 'module', regexIndex: 0 });
    };
    await app.sendMessage('현재 모듈 정규식 삭제해줘');
    const msg = app.messages.at(-1);
    assert.equal(msg._requestBinding?.openModuleId, 'MOD_0');
    assert.equal(msg.proposals[0]?.preview?.ok, false, 'deleting M0 mid-flight must block omitted-moduleIndex delete_regex');
    assert.equal(msg.proposals[0]?.preview?.code, 'TARGET_CHANGED');
    assert.equal(state.modules[0].id, 'MOD_1');
    assert.equal(state.modules[0].regex.length, 1, 'M1 regex must NEVER be deleted');
    await app.destroy();
  }

  // 19e) H5: Unified ID-less chat binding blocks read_item(targetChatIndex:0), update_field, update_chat_vars, create_lorebook(scope:'chat') after [A0,A1] swap
  for (const mode of ['read', 'note_explicit', 'vars', 'lore']) {
    const { state, api, app } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = mode === 'read' ? 2 : 1;
    const swap = () => { [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]]; };
    let n = 0;
    let leakedA1 = false;
    api.runLLMModel = async (req) => {
      n++;
      if (mode === 'read') {
        if (n === 1) {
          swap();
          return toolBlock('read_item', { kind: 'authorNote', targetChatIndex: 0 });
        }
        if (JSON.stringify(req.messages).includes('NOTE_A_1')) leakedA1 = true;
        return 'OK';
      }
      if (mode === 'note_explicit') {
        return proposalBlock({ action: 'update_field', field: 'authorNote', targetChatIndex: 0, edits: [{ before: 'NOTE', after: 'EDITED' }] });
      }
      if (mode === 'vars') {
        return proposalBlock({ action: 'update_chat_vars', set: { x: 'val' } });
      }
      return proposalBlock({ action: 'create_lorebook', scope: 'chat', key: 'k', comment: 'K', content: 'OnlyA0' });
    };
    await app.sendMessage('현재 채팅 작업');
    const msg = app.messages.at(-1);
    if (mode === 'read') {
      assert.equal(leakedA1, false, 'swapped ID-less A1 note must NEVER leak to LLM via targetChatIndex:0');
    } else {
      assert.ok(msg.proposals[0]?.hostBinding?.chatFingerprint, `${mode}: preview hostBinding must carry chatFingerprint`);
      swap();
      const it = msg.proposals[0];
      await app.applyProposalItem(it, { skipDeleteConfirm: true });
      assert.equal(it.applied, false, `${mode}: apply after ID-less chat swap must be blocked`);
      const a1 = state.chars[0].chats.find(c => c.name === 'ChatA1');
      assert.equal(a1.note, 'NOTE_A_1');
      assert.equal(a1.localLore.length, 0);
      assert.equal(Object.keys(a1.scriptstate || {}).length, 0);
    }
    await app.destroy();
  }

  // 19f) H6: ID-less chat Undo blocks reverting swapped A1 even when A1 has identical post-apply note text
  {
    const { state, api, app, ad } = makeHost();
    for (const ch of state.chars[0].chats) delete ch.id;
    state.chars[0].chats[1].note = 'REPLACED_A_0'; // Matches A0's post-edit note!
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE', after: 'REPLACED' }] });
    await app.sendMessage('노트 수정');
    await app.applyAllProposals(app.messages.at(-1));
    assert.equal(state.chars[0].chats[0].note, 'REPLACED_A_0');
    // Swap ID-less A0 and A1 before Undo!
    [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]];
    await assert.rejects(
      () => ad.undo(),
      /중단/,
      'ID-less chat Undo after swap must reject instead of reverting A1'
    );
    assert.equal(state.chars[0].chats[0].name, 'ChatA1');
    assert.equal(state.chars[0].chats[0].note, 'REPLACED_A_0', 'A1 note must stay untouched');
    await app.destroy();
  }

  // 19g) H7: Single request-time selectedPersona binding prevents mid-flight switch + read_item(persona, 1) or reload-continue from editing P1
  for (const mode of ['select', 'reload']) {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) {
        if (mode === 'reload') return 'Partial thought...\n';
        state.selectedPersona = 1;
        return toolBlock('read_item', { kind: 'persona', personaIndex: 1 });
      }
      return proposalBlock({ action: 'update_persona', personaPrompt: 'FOR_P0_ONLY' });
    };
    await app.sendMessage('선택 페르소나 수정');
    let msg = app.messages.at(-1);
    if (mode === 'reload') {
      const id = app.activeConversationId;
      await app.startNewConversation();
      await app.loadConversationById(id);
      state.selectedPersona = 1;
      msg = app.messages.at(-1);
      await app.continueAssistantOutput(msg);
    }
    const it = msg.proposals[0];
    assert.equal(it.preview.ok, true);
    await app.applyProposalItem(it);
    assert.equal(state.personas[0].personaPrompt, 'FOR_P0_ONLY', `${mode}: omitted personaIndex must update P0 (request-time selection)`);
    assert.equal(state.personas[1].personaPrompt, 'SHORT_P1', `${mode}: P1 must NEVER be modified`);
    await app.destroy();
  }

  // 19h) H8: Deleted focused chat_message out-of-range returns TARGET_CHANGED immediately (continuation & ID-less patch_text)
  for (const mode of ['continue_deleted', 'idless_patch_deleted']) {
    const { state, api, app } = makeHost();
    const list = state.chars[0].chats[0].message;
    if (mode === 'idless_patch_deleted') delete list[0].chatId;
    list.push({ role: 'char', data: 'TARGET_ONE', ...(mode === 'continue_deleted' ? { chatId: 'm_1' } : {}) });
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 1, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    let n = 0;
    let leakedZero = false;
    api.runLLMModel = async (req) => {
      n++;
      if (mode === 'idless_patch_deleted') {
        list.pop();
        list[0].data = 'MSG_ZERO_SAFE';
        return proposalBlock({ action: 'patch_text', edits: [{ before: 'SAFE', after: 'CLOBBERED' }] });
      }
      if (n === 1) return 'partial.\n';
      if (JSON.stringify(req.messages).includes('DIFFERENT_ZERO')) leakedZero = true;
      return 'OK';
    };
    await app.sendMessage('이 메시지 다듬어줘');
    const msg = app.messages.at(-1);
    if (mode === 'continue_deleted') {
      list.pop();
      list[0].data = 'DIFFERENT_ZERO';
      await app.continueAssistantOutput(msg);
      assert.equal(n, 1, 'continuation must abort BEFORE calling LLM when focused messageIndex is deleted');
      assert.equal(leakedZero, false);
      assert.ok(msg.continueError);
    } else {
      assert.equal(msg.proposals[0]?.preview?.ok, false, 'patch_text must NOT clamp deleted messageIndex 1 to message 0');
      assert.equal(msg.proposals[0]?.preview?.code, 'TARGET_CHANGED');
      assert.equal(list[0].data, 'MSG_ZERO_SAFE');
    }
    await app.destroy();
  }

  // 19i) H9: normalizePlanTarget rejects bad index types/ranges, cross indices on current, and resolves fieldKey alias on char_field
  {
    assert.equal(normalizePlanTarget({ kind: 'greeting', charIndex: '1', greetingIndex: 0 }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'greeting', charIndex: 1, greetingIndex: '0' }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'greeting', charIndex: -1, greetingIndex: 0 }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'persona', personaIndex: '1' }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'authorNote', chatIndex: '1' }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'current', targetCharIndex: 1 }).ok, false);
    const fmRes = normalizePlanTarget({ kind: 'char_field', fieldKey: 'firstMessage' });
    assert.equal(fmRes.ok, true);
    assert.equal(fmRes.target.field, 'firstMessage');
    assert.equal(normalizePlanTarget({ kind: 'char_field', field: 'desc', fieldKey: 'firstMessage' }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'char_field', fieldKey: 'notAValidField' }).ok, false);
  }

  // 19j) M1: Focusing Char A regex #0 and explicitly reading/editing Char B regex #0 succeeds without false TARGET_CHANGED
  {
    const { state, api, app } = makeHost();
    app.manualTarget = { targetKind: 'char_regex', regexIndex: 0 };
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
      return proposalBlock({ action: 'upsert_regex', scope: 'character', targetCharIndex: 1, regexIndex: 0, comment: 'R0_B_NEW', in: 'aaa', out: 'bbb', type: 'editdisplay', flag: 'g', ableFlag: true });
    };
    await app.sendMessage('2번 캐릭터 정규식 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true, 'explicit cross-char regex #0 must NOT conflict with focused Char A regex #0');
    await app.applyProposalItem(item);
    assert.equal(state.chars[1].customscript[0].out, 'bbb');
    assert.equal(state.chars[0].customscript[0].out, 'zzz');
    await app.destroy();
  }

  // 19k) M2: ID-based delete_persona honors exactUniqueAtCapture:false even after duplicate disappears
  {
    const { state, app, ad } = makeHost();
    state.personas[1] = structuredClone(state.personas[0]); // Duplicate ID + identical content
    const pr = await ad.previewProposal({ action: 'delete_persona', personaIndex: 0 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    assert.equal(pr.hostBinding?.deletePersona?.exactUniqueAtCapture, false);
    // One duplicate disappears, leaving only 1 matching persona!
    state.personas.shift();
    state.personas.push({ id: 'P2_ID', name: 'Other', note: '', personaPrompt: 'OTHER' });
    await assert.rejects(
      () => ad.applyProposal({ action: 'delete_persona', personaIndex: 0 }, pr.target, { hostBinding: pr.hostBinding }),
      /동일한 페르소나 항목이 여러 개/,
      'ID-based delete_persona must still reject when exactUniqueAtCapture was false at preview time'
    );
    assert.equal(state.personas.length, 2);
    await app.destroy();
  }
});

// -----------------------------------------------------------------------------
// 20) Review #16 regressions & deep boundary matrix (H1–H11, M1–M2)
// -----------------------------------------------------------------------------
test('P0 audit #20: Review #16 fixes — scan TOCTOU, import_chat TOCTOU/source pin, dup-charId chat/Undo, 8-null gap, ID-less cross owner, implicit cross authorNote, ID-less authorNote swap, openModuleId Lua & out-of-range moduleIndex, ID-less chat_message reorder, loreIndex:null, ID-less batch & empty-chat Undo', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [{ comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'm0_out', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("MOD_LUA_ORIG0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [{ comment: 'M1_R0', type: 'editdisplay', in: 'm1_in', out: 'm1_out', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("MOD_LUA_ORIG1")' }] }],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0', largePortrait: false },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [],
        customscript: [{ comment: `R0_${c}`, type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true }],
        chatPage: 0,
        globalLore: [{ comment: `L0_${c}`, key: 'k0', content: `LORE_${c}_ORIG`, insertorder: 100, alwaysActive: true }],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_0_ORIG`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_1_ORIG`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        characters: structuredClone(state.chars),
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (p?.selectedPersona !== undefined) state.selectedPersona = p.selectedPersona;
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    return { state, api, app, ad: app.adapter };
  }

  // 20a) H1: Mid-scan switch (active A->B and cross [A,B]->[A,C,B]) aborts without overwriting wrong character
  for (const mode of ['active', 'cross']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 1;
    const prop = {
      action: 'update_field',
      field: 'desc',
      ...(mode === 'cross' ? { targetCharIndex: 1 } : {}),
      edits: [{ before: 'ORIG', after: 'CHANGED' }],
    };
    api.runLLMModel = async () => proposalBlock(prop);
    await app.sendMessage('설명 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);

    let fired = false;
    const origGetDb = api.getDatabase;
    api.getDatabase = async (keys) => {
      const v = await origGetDb(keys);
      if ((!keys || keys.includes('characters')) && !fired) {
        fired = true;
        if (mode === 'active') state.ci = 1;
        else state.chars.splice(1, 0, { ...structuredClone(state.chars[1]), name: 'CharC', chaId: 'C', desc: 'C_ORIG' });
      }
      return v;
    };
    await app.applyProposalItem(item);
    assert.equal(fired, true);
    assert.equal(item.applied, false, `${mode} mid-scan switch must abort apply`);
    if (mode === 'active') {
      assert.equal(state.chars[1].chaId, 'B');
      assert.equal(state.chars[1].desc, 'DESC_B_ORIG');
    } else {
      assert.equal(state.chars[1].chaId, 'C');
      assert.equal(state.chars[1].desc, 'C_ORIG');
      assert.equal(state.chars[2].chaId, 'B');
      assert.equal(state.chars[2].desc, 'DESC_B_ORIG');
    }
    await app.destroy();
  }

  // 20b) H2: import_chat TOCTOU — switching A0->A2 after _requireSameActiveChat does NOT replace A0 with A2
  {
    const { state, api, app } = makeHost();
    state.chars[0].chats.push({
      id: 'A_chat2',
      name: 'ChatA2',
      note: 'NOTE_A_2',
      fmIndex: -1,
      bindedPersona: '',
      modules: [],
      localLore: [],
      scriptstate: {},
      message: [{ role: 'user', data: 'MSG_A_2_UNIQUE', chatId: 'm_A_2' }],
    });
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'import_chat', sourceChatIndex: 1, items: ['authorNote'] });
    await app.sendMessage('2번 채팅 노트 이사해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    item.destructiveConfirmed = true;

    // Switch active chat to A2 on the second getCurrentChatIndex call during apply!
    let calls = 0;
    const origChatIdx = api.getCurrentChatIndex;
    api.getCurrentChatIndex = async () => {
      calls++;
      if (calls >= 3) state.ti = 2;
      return origChatIdx();
    };
    await app.applyProposalItem(item);
    // Whether aborted or safely applied to verified A0 snapshot, A0 MUST NEVER become A2!
    assert.equal(state.chars[0].chats[0].id, 'A_chat0', 'A0 id must NEVER be replaced by A2');
    assert.equal(state.chars[0].chats[0].name, 'ChatA0', 'A0 name must NEVER be replaced by A2');
    assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_A_0_ORIG', 'A0 messages must NEVER be replaced by A2');
    await app.destroy();
  }

  // 20c) H3: Duplicate charId inserted in front blocks active chat apply, chat Undo, and char-field Undo
  {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_NEW' }] });
    await app.sendMessage('노트 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    // Insert duplicate charId='A' in front before apply
    const dupA = structuredClone(state.chars[0]);
    dupA.name = 'DupCharA';
    state.chars.unshift(dupA);
    await app.applyProposalItem(item);
    assert.equal(item.applied, false, 'active chat apply must fail when duplicate charId exists');
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0');
    assert.equal(state.chars[1].chats[0].note, 'NOTE_A_0');
    await app.destroy();
  }
  for (const field of ['authorNote', 'desc']) {
    const { state, api, app, ad } = makeHost();
    app._maxCallsOverride = 1;
    const origVal = field === 'authorNote' ? 'NOTE_A_0' : 'DESC_A_ORIG';
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field, edits: [{ before: origVal, after: `${origVal}_NEW` }] });
    await app.sendMessage('수정');
    const item = app.messages.at(-1).proposals[0];
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    // Now insert duplicate charId='A' at index 0 (moving original to index 1) and attempt Undo!
    const dupA = structuredClone(state.chars[0]);
    dupA.name = 'DupCharA';
    state.chars.unshift(dupA);
    await assert.rejects(() => ad.undo(item.undoId), /동일한 ID를 가진 캐릭터가 여러 개/, `Undo of ${field} must abort when duplicate charId exists`);
    // Neither dup nor original was corrupted by Undo
    assert.equal(field === 'authorNote' ? state.chars[0].chats[0].note : state.chars[0].desc, `${origVal}_NEW`);
    await app.destroy();
  }

  // 20d) H4: Duplicate charId beyond 8 consecutive null slots caught via db.characters
  for (const mode of ['greeting', 'regex']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 2;
    const origDb = api.getDatabase;
    api.getDatabase = async () => ({ ...(await origDb()), characters: structuredClone(state.chars) });
    const p = mode === 'greeting'
      ? { targetCharIndex: 1, greetingIndex: 0 }
      : { targetCharIndex: 1, scope: 'character', regexIndex: 0 };
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: mode, ...p });
      state.chars.splice(1, 0, { ...structuredClone(state.chars[1]), name: 'DupCharB' }, ...Array(10).fill(null));
      return proposalBlock({ action: `delete_${mode}`, ...p });
    };
    await app.sendMessage('삭제해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `${mode} delete must detect duplicate B across 10 null slots`);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars.filter(Boolean).every(c => c.alternateGreetings.length === 2 && c.customscript.length === 1), true);
    await app.destroy();
  }

  // 20e) H5: ID-less cross-character greeting/regex pin rejects ID-bearing intruder spliced ahead
  for (const mode of ['greeting', 'regex']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 2;
    delete state.chars[1].chaId;
    const p = mode === 'greeting'
      ? { targetCharIndex: 1, greetingIndex: 0 }
      : { targetCharIndex: 1, scope: 'character', regexIndex: 0 };
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: mode, ...p });
      state.chars.splice(1, 0, { ...structuredClone(state.chars[1]), chaId: 'C', name: 'CharC' });
      return proposalBlock({ action: `delete_${mode}`, ...p });
    };
    await app.sendMessage('삭제해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `ID-less cross-char ${mode} pin must reject ID-bearing intruder C`);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[1].name, 'CharC');
    assert.equal(state.chars[1].alternateGreetings.length, 2);
    assert.equal(state.chars[1].customscript.length, 1);
    await app.destroy();
  }

  // 20f) H6: Cross-character implicit current chat authorNote pin survives reorder in update_field & chunked_rewrite
  for (const mode of ['update_field', 'chunked_rewrite']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 4;
    state.chars[1].chatPage = 1; // A.chatPage=0, B.chatPage=1
    let n = 0;
    let leakedC = false;
    api.runLLMModel = async (req) => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1 });
      if (n === 2) {
        const intruder = { ...structuredClone(state.chars[1]), chaId: 'C', name: 'CharC' };
        intruder.chats.forEach((t, i) => { t.id = `C_${i}`; t.name = `Cchat${i}`; t.note = `NOTE_C_${i}`; });
        state.chars.splice(1, 0, intruder);
        if (mode === 'chunked_rewrite') {
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'authorNote', charIndex: 1 }, step2Tasks: [], goal: 'rewrite', chunkSizeChars: 4000 });
        }
        return proposalBlock({ action: 'update_field', field: 'authorNote', targetCharIndex: 1, edits: [{ before: 'NOTE_B_1', after: 'NOTE_B_1_CHANGED' }] });
      }
      if (JSON.stringify(req.messages).includes('NOTE_C_')) leakedC = true;
      return chunkReply('NOTE_B_1_REWRITTEN');
    };
    await app.sendMessage('B 현재 채팅 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(leakedC, false, `${mode} must NEVER leak intruder C1 note to LLM`);
    assert.equal(item.preview.ok, true, `${mode} must keep B1 pin when targetChatIndex is omitted`);
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.chars[1].chats[1].note, 'NOTE_C_1', 'intruder C1 must stay untouched');
    assert.equal(state.chars[2].chats[1].note, mode === 'chunked_rewrite' ? 'NOTE_B_1_REWRITTEN' : 'NOTE_B_1_CHANGED');
    await app.destroy();
  }

  // 20g) H7: ID-less authorNote re-verifies fingerprint on final _readChatAt() result
  {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 2;
    const c = state.chars[0];
    delete c.chats[1].id;
    c.chats.push({ ...structuredClone(c.chats[1]), name: 'ChatA2', message: [{ role: 'user', data: 'DIFFERENT' }] });
    let n = 0;
    let swapped = false;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'authorNote', targetChatIndex: 1 });
      const origRead = api.getChatFromIndex;
      api.getChatFromIndex = async (i, j) => {
        if (j === 1 && !swapped) {
          swapped = true;
          [c.chats[1], c.chats[2]] = [c.chats[2], c.chats[1]];
        }
        return origRead(i, j);
      };
      return proposalBlock({ action: 'update_field', field: 'authorNote', targetChatIndex: 1, edits: [{ before: 'NOTE', after: 'CHANGED' }] });
    };
    await app.sendMessage('2번 채팅 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'ID-less authorNote must reject swap inside _readChatAt()');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 20h) H8: import_chat source identity blocks duplicate source chat.id and pins ID-less same-name source chat
  {
    // Duplicate source chat.id rejected right at preview (H4 capture-time uniqueness!)
    const { state, api, app } = makeHost();
    state.chars[0].chats.push({ ...structuredClone(state.chars[0].chats[1]), note: 'TWO' });
    state.chars[0].chats[1].note = 'ONE';
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'import_chat', sourceChatIndex: 1, items: ['authorNote'] });
    await app.sendMessage('이사해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'duplicate source chat.id must fail closed at preview time');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0');
    await app.destroy();
  }
  {
    // Two ID-less source chats with same name (ONE vs TWO) swapped after preview -> copies ONE, NEVER TWO
    const { state, api, app } = makeHost();
    delete state.chars[0].chats[1].id;
    state.chars[0].chats[1].note = 'ONE';
    state.chars[0].chats.push({ ...structuredClone(state.chars[0].chats[1]), note: 'TWO' });
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'import_chat', sourceChatIndex: 1, items: ['authorNote'] });
    await app.sendMessage('이사해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    item.destructiveConfirmed = true;
    [state.chars[0].chats[1], state.chars[0].chats[2]] = [state.chars[0].chats[2], state.chars[0].chats[1]];
    await app.applyProposalItem(item);
    assert.notEqual(state.chars[0].chats[0].note, 'TWO', 'import_chat must NEVER copy swapped TWO');
    assert.equal(state.chars[0].chats[0].note, 'ONE', 'import_chat follows pinned source ONE by fingerprint');
    await app.destroy();
  }

  // 20i) H9: openModuleId blocks Lua update/chunked_rewrite after MOD_0 deleted, and explicit out-of-range moduleIndex:99 never auto-selects module 0
  for (const mode of ['lua', 'chunk', 'empty']) {
    const { state, api, app } = makeHost();
    app.manualTarget.moduleDomHints = { tab: 'regex', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'M0_R0' }], textPreview: 'm0_out' };
    app._maxCallsOverride = 4;
    if (mode === 'empty') state.modules.forEach(m => { m.trigger = []; });
    let n = 0;
    let leakedM1 = false;
    api.runLLMModel = async (req) => {
      n++;
      if (n === 1) {
        state.modules.shift(); // Delete MOD_0 while MOD_1 remains!
        if (mode === 'chunk') {
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'lua', scope: 'module' }, step2Tasks: [], goal: 'rewrite', chunkSizeChars: 4000 });
        }
        return proposalBlock({ action: 'update_lua', scope: 'module', code: 'print("NEW")', edits: mode === 'empty' ? undefined : [{ before: 'ORIG', after: 'CHANGED' }] });
      }
      if (JSON.stringify(req.messages).includes('MOD_LUA_ORIG1')) leakedM1 = true;
      return chunkReply('print("REWRITTEN")');
    };
    await app.sendMessage('열린 모듈 Lua 수정');
    const msg = app.messages.at(-1);
    assert.equal(leakedM1, false, `${mode} must NEVER leak MOD_1 Lua after open MOD_0 is deleted`);
    assert.equal(msg.proposals[0]?.preview?.ok ?? false, false, `${mode} must block when openModuleId MOD_0 is deleted`);
    assert.equal(state.modules[0].trigger[0]?.effect?.[0]?.code ?? '', mode === 'empty' ? '' : 'print("MOD_LUA_ORIG1")');
    await app.destroy();
  }
  {
    const { state, api, app } = makeHost();
    state.modules = [state.modules[0]]; // Single module!
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: 99, edits: [{ before: 'ORIG0', after: 'HACKED' }] });
    await app.sendMessage('99번 모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'explicit out-of-range moduleIndex:99 must NEVER auto-select single module 0');
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("MOD_LUA_ORIG0")');
    await app.destroy();
  }

  // 20j) H10: ID-less chat_message patch_text rejects post-preview reorder via messageContentHash
  {
    const { state, api, app } = makeHost();
    const list = (state.chars[0].chats[0].message = [{ role: 'user', data: 'A_ORIG' }, { role: 'user', data: 'B_ORIG' }]);
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 1, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'patch_text', edits: [{ before: 'ORIG', after: 'EDITED' }] });
    await app.sendMessage('2번 메시지 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    list.reverse(); // [B_ORIG, A_ORIG]
    await app.applyProposalItem(item);
    assert.equal(item.applied, false, 'ID-less chat_message patch_text must reject post-preview reorder');
    assert.deepEqual(list.map(m => m.data), ['B_ORIG', 'A_ORIG']);
    await app.destroy();
  }

  // 20k) H11: loreIndex:null rejected in normalizePlanTarget AND staged pipeline (never coerced to 0)
  {
    const { normalizePlanTarget } = await import('../src/llm.js');
    assert.equal(normalizePlanTarget({ kind: 'lorebook', scope: 'character', loreIndex: null }).ok, false);
    assert.equal(normalizePlanTarget({ kind: 'char_field', charIndex: null }).ok, false);
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 3;
    api.runLLMModel = async () => planBlock({ mode: 'chunked_rewrite', target: { kind: 'lorebook', scope: 'character', loreIndex: null }, step2Tasks: [], goal: 'rewrite', chunkSizeChars: 4000 });
    await app.sendMessage('로어북 개편');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 0, 'loreIndex:null must not produce any rewrite proposal');
    assert.equal(state.chars[0].globalLore[0].content, 'LORE_A_ORIG');
    await app.destroy();
  }

  // 20l) M1: Batch applyAllProposals on ID-less chat updates sibling binding after 1st commit, while still blocking external swaps
  {
    const { state, api, app } = makeHost();
    delete state.chars[0].chats[0].id;
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_BATCH' }] }),
      proposalBlock({ action: 'update_chat_vars', set: { hp: '99' } }),
    ].join('\n');
    await app.sendMessage('노트랑 변수 같이 수정해줘');
    const msg = app.messages.at(-1);
    assert.equal(msg.proposals.length, 2);
    assert.equal(msg.proposals[0].preview.ok, true);
    assert.equal(msg.proposals[1].preview.ok, true);
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true);
    assert.equal(msg.proposals[1].applied, true, '2nd proposal in batch on same ID-less chat must succeed');
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0_BATCH');
    assert.equal(state.chars[0].chats[0].scriptstate.$hp ?? state.chars[0].chats[0].scriptstate.hp, '99');
    await app.destroy();
  }
  {
    // External mutation between batch item #1 and #2 MUST still fail item #2!
    const { state, api, app } = makeHost();
    delete state.chars[0].chats[0].id;
    delete state.chars[0].chats[1].id;
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_BATCH' }] }),
      proposalBlock({ action: 'update_chat_vars', set: { hp: '77' } }),
    ].join('\n');
    await app.sendMessage('노트랑 변수 같이 수정해줘');
    const msg = app.messages.at(-1);
    const origSetChat = api.setChatToIndex;
    let swaps = 0;
    api.setChatToIndex = async (ci, chi, chat) => {
      await origSetChat(ci, chi, chat);
      if (swaps === 0) {
        swaps++;
        // External swap right after 1st proposal commits!
        [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]];
      }
    };
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true);
    assert.equal(msg.proposals[1].applied, false, 'external swap after 1st batch commit must still abort 2nd proposal');
    assert.equal(state.chars[0].chats[0].scriptstate.$hp ?? state.chars[0].chats[0].scriptstate.hp, undefined);
    await app.destroy();
  }

  // 20m) M2: Empty ID-less chat Undo succeeds after 1st message is appended (preserving appended message)
  {
    const { state, api, app, ad } = makeHost();
    delete state.chars[0].chats[0].id;
    state.chars[0].chats[0].message = [];
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EMPTY_EDIT' }] });
    await app.sendMessage('빈 채팅 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0_EMPTY_EDIT');
    // First message arrives in the previously empty ID-less chat!
    state.chars[0].chats[0].message.push({ role: 'user', data: 'FIRST_MSG_AFTER_EDIT' });
    await ad.undo(item.undoId);
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0', 'empty ID-less chat Undo must restore note after 1st message arrives');
    assert.equal(state.chars[0].chats[0].message.length, 1, 'newly appended 1st message must be preserved');
    assert.equal(state.chars[0].chats[0].message[0].data, 'FIRST_MSG_AFTER_EDIT');
    await app.destroy();
  }
  {
    // Empty ID-less chat Undo fails closed if another ID-less chat already shared the exact same name+note at capture
    const { state, api, app, ad } = makeHost();
    delete state.chars[0].chats[0].id;
    delete state.chars[0].chats[1].id;
    state.chars[0].chats[0].message = [];
    state.chars[0].chats[1].name = 'ChatA0';
    state.chars[0].chats[1].note = 'NOTE_A_0_DUP_HEADER';
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_DUP_HEADER' }] });
    await app.sendMessage('빈 채팅 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    // Delete chat0 so chat1 (which already had messages + identical name & note) shifts into slot 0!
    state.chars[0].chats.shift();
    await assert.rejects(() => ad.undo(item.undoId), /ID 없는 채팅/, 'non-unique empty-chat header must not undo into another chat with messages');
    await app.destroy();
  }
});

// -----------------------------------------------------------------------------
// 21) Review #17 regressions & deep boundary matrix (H1–H10, M1–M2)
// -----------------------------------------------------------------------------
test('P0 audit #21: Review #17 fixes — pre-write active index/setCharacterToIndex, live-rebase preserving concurrent messages, import_chat mid-source targetSwap/append/previewSwap/dup-ID, getCharacterFromIndex-only 16-null destructive block, ID-less regex charName, explicit vs implicit authorNote, Lua owner pins, ID-less chat_message role/dup, legacy empty-chat Undo, RisuNest 200+ queryCharacters, and batch nested chatBinding', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';
  const planBlock = (obj) =>
    '```risuhelper-plan\n' + JSON.stringify(obj) + '\n```';
  const chunkReply = (txt) => `<<<CHUNK>>>\n${txt}\n<<<END_CHUNK>>>`;

  function makeHost({ includeDbChars = true } = {}) {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [{ comment: 'M0_R0', type: 'editdisplay', in: 'm0_in', out: 'm0_out', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("MOD_LUA_ORIG0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [{ comment: 'M1_R0', type: 'editdisplay', in: 'm1_in', out: 'm1_out', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("MOD_LUA_ORIG1")' }] }],
        },
      ],
      personas: [
        { id: 'P0_ID', name: 'Persona0', note: 'note0', personaPrompt: 'SHORT_P0', largePortrait: false },
      ],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0_SHORT`, `ALT_${c}_1_SHORT`],
        triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: `print("CHAR_LUA_${c}_ORIG")` }] }],
        customscript: [{ comment: `R0_${c}`, type: 'editdisplay', in: 'aaa', out: 'zzz', flag: 'g', ableFlag: true }],
        chatPage: 0,
        globalLore: [{ comment: `L0_${c}`, key: 'k0', content: `LORE_${c}_ORIG`, insertorder: 100, alwaysActive: true }],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_0_ORIG`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            bindedPersona: '',
            modules: [],
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_1_ORIG`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => structuredClone(state.chars[i].chats[j]),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
        ...(includeDbChars ? { characters: structuredClone(state.chars) } : {}),
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
        if (p?.selectedPersona !== undefined) state.selectedPersona = p.selectedPersona;
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    return { state, api, app, ad: app.adapter };
  }

  // 21a) H1: Pre-write active char index mismatch (saveIdx / saveRead) aborts without overwriting B
  for (const mode of ['saveIdx', 'saveRead']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'CHANGED' }] });
    await app.sendMessage('설명 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    const origGetChar = api.getCharacter;
    const origGetIdx = api.getCurrentCharacterIndex;
    api.getCharacter = async () => {
      const isCommit = new Error().stack.includes('_commitCharacterAt');
      const v = await origGetChar();
      if (isCommit && mode === 'saveRead') state.ci = 1;
      return v;
    };
    api.getCurrentCharacterIndex = async () => {
      const isCommit = new Error().stack.includes('_commitCharacterAt');
      if (isCommit && mode === 'saveIdx') state.ci = 1;
      return origGetIdx();
    };
    await app.applyProposalItem(item);
    assert.equal(item.applied, false, `${mode}: pre-write active switch must abort`);
    assert.equal(state.chars[1].chaId, 'B');
    assert.equal(state.chars[1].desc, 'DESC_B_ORIG');
    await app.destroy();
  }

  // 21b) H2: Concurrent non-conflicting chat message added right before commit is PRESERVED (active, cross, create_chat)
  for (const mode of ['active', 'cross', 'create']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 1;
    const prop = mode === 'create'
      ? { action: 'create_chat', name: 'NewChat', importFromChatIndex: 1, importItems: ['authorNote'] }
      : { action: 'update_field', field: 'desc', ...(mode === 'cross' ? { targetCharIndex: 1 } : {}), edits: [{ before: 'ORIG', after: 'CHANGED' }] };
    api.runLLMModel = async () => proposalBlock(prop);
    await app.sendMessage('작업');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    let injected = false;
    const targetIdx = mode === 'cross' ? 1 : 0;
    const origGetChar = api.getCharacter;
    const origGetCharAt = api.getCharacterFromIndex;
    api.getCharacter = async () => {
      const isCommit = new Error().stack.includes('_commitCharacterAt');
      if (isCommit && !injected && mode !== 'cross') {
        injected = true;
        state.chars[targetIdx].chats[0].message.push({ role: 'user', data: 'CONCURRENT_NEW_MSG' });
      }
      return origGetChar();
    };
    api.getCharacterFromIndex = async (i) => {
      const isCommit = new Error().stack.includes('_commitCharacterAt');
      if (isCommit && !injected && mode === 'cross' && i === 1) {
        injected = true;
        state.chars[1].chats[0].message.push({ role: 'user', data: 'CONCURRENT_NEW_MSG' });
      }
      return origGetCharAt(i);
    };
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.chars[targetIdx].chats[0].message.length, 2, `${mode}: concurrent message MUST be preserved`);
    assert.equal(state.chars[targetIdx].chats[0].message[1].data, 'CONCURRENT_NEW_MSG');
    await app.destroy();
  }

  // 21c) H3 + H4: import_chat mid-source targetSwap/switch abort, append preserves msg, and previewSwap rejected
  for (const mode of ['switch', 'targetSwap', 'append', 'previewSwap']) {
    const { state, api, app } = makeHost();
    const c = state.chars[0];
    c.chats[0].note = '';
    c.chats[1].note = 'ONE';
    c.chats.push({
      ...structuredClone(c.chats[1]),
      id: 'A_chat2',
      name: 'ChatA2',
      note: 'TWO',
      message: [{ role: 'user', data: 'TWO_MSG', chatId: 'm_A_2' }],
    });
    app._maxCallsOverride = 1;
    let cnt = 0;
    const hook = () => {
      const orig = api.getChatFromIndex;
      api.getChatFromIndex = async (i, j) => {
        if (j === 1 && !cnt++) {
          if (mode === 'switch') { state.ti = 2; c.chatPage = 2; }
          if (mode === 'targetSwap') { [c.chats[0], c.chats[2]] = [c.chats[2], c.chats[0]]; }
          if (mode === 'previewSwap') { [c.chats[1], c.chats[2]] = [c.chats[2], c.chats[1]]; }
          if (mode === 'append') { c.chats[0].message.push({ role: 'user', data: 'APPENDED_DURING_IMPORT' }); }
        }
        return orig(i, j);
      };
    };
    api.runLLMModel = async () => {
      if (mode === 'previewSwap') hook();
      return proposalBlock({ action: 'import_chat', sourceChatIndex: 1, items: ['authorNote'] });
    };
    await app.sendMessage('노트 이사');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'previewSwap') {
      assert.equal(item.preview.ok, false, 'previewSwap must fail closed instead of pinning A2 under A1 label');
      assert.equal(item.preview.code, 'TARGET_CHANGED');
    } else {
      assert.equal(item.preview.ok, true);
      hook();
      await app.applyProposalItem(item);
      if (mode === 'append') {
        assert.equal(item.applied, true);
        assert.equal(c.chats[0].note, 'ONE');
        assert.equal(c.chats[0].message.length, 2, 'appended message during import_chat must be preserved');
      } else {
        assert.equal(item.applied, false, `${mode} must abort import_chat`);
        assert.equal(c.chats.some(x => x.id === 'A_chat2' && x.note === 'TWO'), true, 'A2 must NEVER be destroyed');
        assert.equal(c.chats.filter(x => x.id === 'A_chat0').length, 1, 'A0 must NEVER be duplicated');
      }
    }
    await app.destroy();
  }

  // 21d) H5: Without authoritative db.characters/queryCharacters, destructive delete blocks across 16+ null gaps
  for (const mode of ['greeting', 'regex']) {
    const { state, api, app } = makeHost({ includeDbChars: false });
    app._maxCallsOverride = 2;
    const p = mode === 'greeting'
      ? { targetCharIndex: 1, greetingIndex: 0 }
      : { targetCharIndex: 1, scope: 'character', regexIndex: 0 };
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: mode, ...p });
      state.chars.splice(1, 0, { ...structuredClone(state.chars[1]), name: 'CharC' }, ...Array(16).fill(null));
      return proposalBlock({ action: `delete_${mode}`, ...p });
    };
    await app.sendMessage('삭제해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `getCharacterFromIndex-only ${mode} delete must fail closed across 16 null gap`);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars.filter(Boolean).every(x => x.alternateGreetings.length === 2 && x.customscript.length === 1), true);
    await app.destroy();
  }

  // 21e) H6: ID-less regex pin includes charName and rejects ID-less intruder C with different name
  {
    const { state, api, app } = makeHost({ includeDbChars: true });
    delete state.chars[1].chaId;
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
      state.chars.splice(1, 0, { ...structuredClone(state.chars[1]), name: 'CharC' });
      return proposalBlock({ action: 'delete_regex', scope: 'character', targetCharIndex: 1, regexIndex: 0 });
    };
    await app.sendMessage('정규식 삭제');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'ID-less regex pin must reject ID-less intruder with different charName');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.chars[1].customscript.length, 1);
    await app.destroy();
  }

  // 21f) H7: Explicit read_item(authorNote, targetChatIndex: 0) must NOT hijack omitted targetChatIndex (current B1)
  {
    const { state, api, app } = makeHost();
    state.chars[1].chatPage = 1;
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 0 });
      return proposalBlock({ action: 'update_field', field: 'authorNote', targetCharIndex: 1, edits: [{ before: 'NOTE', after: 'EDITED' }] });
    };
    await app.sendMessage('B 현재 채팅 노트만 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.applyProposalItem(item);
    assert.equal(state.chars[1].chats[0].note, 'NOTE_B_0', 'explicitly-read B0 must NOT be hijacked');
    assert.equal(state.chars[1].chats[1].note, 'EDITED_B_1', 'implicit current chat B1 must be edited');
    await app.destroy();
  }

  // 21g) H8: Explicit openModuleIndex:0 Lua & read_item(lua) module/char/chunk follow pinned owner across reorder
  for (const mode of ['explicitOpen', 'readMod', 'readChar', 'readChunk']) {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 4;
    if (mode === 'explicitOpen') {
      app.manualTarget.moduleDomHints = { tab: 'regex', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'M0_R0' }], textPreview: 'm0_out' };
    }
    const p = mode === 'readChar'
      ? { scope: 'character', targetCharIndex: 1 }
      : { scope: 'module', moduleIndex: 0 };
    let n = 0;
    let leakedOther = false;
    api.runLLMModel = async (req) => {
      n++;
      if (mode !== 'explicitOpen' && n === 1) return toolBlock('read_item', { kind: 'lua', ...p });
      if (n === (mode === 'explicitOpen' ? 1 : 2)) {
        if (mode === 'readChar') {
          state.chars.splice(1, 0, {
            ...structuredClone(state.chars[1]),
            chaId: 'C',
            name: 'CharC',
            triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("CHAR_LUA_C_ORIG")' }] }],
          });
        } else {
          state.modules.reverse(); // [M1, M0]
        }
        if (mode === 'readChunk') {
          return planBlock({ mode: 'chunked_rewrite', target: { kind: 'lua', ...p }, step2Tasks: [], goal: 'rewrite', chunkSizeChars: 4000 });
        }
        return proposalBlock({ action: 'update_lua', ...p, edits: [{ before: 'ORIG', after: 'CHANGED' }] });
      }
      if (JSON.stringify(req.messages).includes('MOD_LUA_ORIG1')) leakedOther = true;
      return chunkReply('print("REWRITTEN_M0")');
    };
    await app.sendMessage('Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(leakedOther, false, `${mode} must NEVER leak M1 Lua`);
    assert.equal(item.preview.ok, true, `${mode} must follow pinned owner`);
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    if (mode === 'readChar') {
      assert.equal(state.chars[1].triggerscript[0].effect[0].code, 'print("CHAR_LUA_C_ORIG")', 'intruder C Lua untouched');
      assert.equal(state.chars[2].triggerscript[0].effect[0].code, 'print("CHAR_LUA_B_CHANGED")');
    } else {
      assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("MOD_LUA_ORIG1")', 'M1 Lua untouched');
      assert.equal(state.modules[1].trigger[0].effect[0].code, mode === 'readChunk' ? 'print("REWRITTEN_M0")' : 'print("MOD_LUA_CHANGED0")');
    }
    await app.destroy();
  }

  // 21h) H9: ID-less chat_message checks role & rejects indistinguishable duplicate (same/early/identical)
  for (const mode of ['same', 'early', 'identical']) {
    const { state, api, app } = makeHost();
    const list = (state.chars[0].chats[0].message = [
      { role: 'user', data: 'OK_ORIG' },
      { role: mode === 'identical' ? 'user' : 'char', data: 'OK_ORIG' },
    ]);
    app.manualTarget = { targetKind: 'chat_message', messageIndex: 1, fieldKey: 'data' };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      if (mode === 'early') list.reverse();
      return proposalBlock({ action: 'patch_text', edits: [{ before: 'ORIG', after: 'EDITED' }] });
    };
    await app.sendMessage('메시지 수정');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'same') {
      assert.equal(item.preview.ok, true);
      list.reverse();
      await app.applyProposalItem(item);
      assert.equal(item.applied, false, 'role swap after preview must abort apply');
    } else {
      assert.equal(item.preview.ok, false, `${mode} must fail closed at preview`);
      assert.equal(item.preview.code, 'TARGET_CHANGED');
    }
    assert.equal(list.every(m => m.data === 'OK_ORIG'), true);
    await app.destroy();
  }

  // 21i) H10: Legacy Undo record lacking chatHeaderUniqueAtCapture fails closed on empty-chat deletion/swap
  {
    const { state, app, ad } = makeHost();
    delete state.chars[0].chats[0].id;
    delete state.chars[0].chats[1].id;
    state.chars[0].chats[0].message = [];
    state.chars[0].chats[1].name = 'ChatA0';
    state.chars[0].chats[1].note = 'NOTE_A_0_EDIT';
    const pr = await ad.previewProposal(
      { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] },
      { targetKind: 'general' }
    );
    const res = await ad.applyProposal(
      { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] },
      pr.target,
      { hostBinding: pr.hostBinding }
    );
    // Simulate legacy c9d8dac Undo record (no chatHeaderUniqueAtCapture property!)
    const rec = ad.undoStack.find(r => r.id === res.undoId);
    delete rec.changes[0].entity.binding.chatHeaderUniqueAtCapture;
    state.chars[0].chats.shift(); // A0 deleted, A1 (with messages & same name+note) takes slot 0!
    await assert.rejects(() => ad.undo(res.undoId), /ID 없는 채팅/, 'legacy empty-chat Undo without chatHeaderUniqueAtCapture must fail closed');
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0_EDIT');
    await app.destroy();
  }

  // 21j) M1: RisuNest queryCharacters without offset/total succeeds for 199, 200, and 201 chars without false duplicate or db.characters read
  for (const n of [199, 200, 201]) {
    const { state, api, app, ad } = makeHost();
    for (let i = 2; i < n; i++) {
      state.chars.push({ ...structuredClone(state.chars[1]), chaId: `X${i}`, name: `CharX${i}` });
    }
    let queryCalls = 0;
    let dbCharReads = 0;
    const origGetDb = api.getDatabase;
    api.getDatabase = async (keys) => {
      if (!keys || keys.includes('characters')) dbCharReads++;
      return origGetDb(keys);
    };
    api.queryCharacters = async ({ limit = 50 } = {}) => {
      queryCalls++;
      return {
        revision: 1,
        items: state.chars.slice(0, limit).map((c, i) => ({ index: i, chaId: c.chaId, name: c.name, type: c.type })),
      };
    };
    const res = await ad._resolvePinnedCharacterById('A', '적용', { knownIndex: 0 });
    assert.equal(res.ok, true, `n=${n} must NOT false-duplicate or hang: ${res.error}`);
    assert.equal(res.charIndex, 0);
    assert.ok(queryCalls <= 3, `n=${n} must resolve cleanly in <=3 calls, got ${queryCalls}`);
    assert.equal(dbCharReads, 0, `n=${n} must NOT fall back to getDatabase(['characters'])`);
    await app.destroy();
  }

  // 21k) M2: Batch apply updates nested hostBinding.chatBinding for create_greeting(useInCurrentChat: true) on ID-less chat
  {
    const { state, api, app } = makeHost();
    delete state.chars[0].chats[0].id;
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => [
      proposalBlock({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] }),
      proposalBlock({ action: 'create_greeting', content: 'THIRD_GREETING', useInCurrentChat: true }),
    ].join('\n');
    await app.sendMessage('노트 수정 후 첫 메시지 추가 및 적용');
    const msg = app.messages.at(-1);
    msg.proposals[1].useInCurrentChat = true;
    await app.applyAllProposals(msg);
    assert.equal(msg.proposals[0].applied, true);
    assert.equal(msg.proposals[1].applied, true);
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0_EDIT');
    assert.equal(state.chars[0].alternateGreetings.length, 3);
    assert.equal(state.chars[0].chats[0].fmIndex, 2, 'nested chatBinding must advance so current chat switches to new greeting');
    await app.destroy();
  }
});

test('P0 audit #22: Review #18 fixes — active reorder slot re-check, Undo indexed save, no-op skip, chat live failure/owner/ID-less verify, strict applyOps unique ID & message role, live folder/fmIndex delete rebase, incomplete catalog cross block, authorNote explicit+implicit pin merge, multi-module Lua ambiguity, ID-less module Lua pin, charIndex pagination, and Lua scope slot isolation', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';

  function makeHost({ includeDbChars = true } = {}) {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_1")' }] }],
        },
      ],
      personas: [{ id: 'P0', name: 'P0', note: '', personaPrompt: 'P0', largePortrait: false }],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0`, `ALT_${c}_1`],
        triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: `print("CHAR_LUA_${c}")` }] }],
        customscript: [],
        chatPage: 0,
        globalLore: [
          { id: `L0_${c}`, comment: `L0_${c}`, key: 'k0', content: `LORE_${c}_ORIG`, insertorder: 100, alwaysActive: true },
          { id: `F0_${c}`, comment: `Folder_${c}`, key: `folder_${c}`, mode: 'folder', content: '', secondkey: '', insertorder: 100 },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: `MSG_${c}_1`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => (state.chars[i]?.chats?.[j] ? structuredClone(state.chars[i].chats[j]) : null),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        ...(includeDbChars ? { characters: structuredClone(state.chars) } : {}),
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    return { state, api, app, ad: app.adapter };
  }

  // 22a) H1: Reordering [A,B]->[B,A] right after getCharacter() while active index stays 0 must fail closed (never overwrite B)
  {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => proposalBlock({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'CHANGED' }] });
    await app.sendMessage('설명 수정');
    const item = app.messages.at(-1).proposals[0];
    const origGetChar = api.getCharacter;
    let swapped = false;
    api.getCharacter = async () => {
      const v = await origGetChar();
      if (!swapped && new Error().stack.includes('_commitCharacterAt')) {
        swapped = true;
        [state.chars[0], state.chars[1]] = [state.chars[1], state.chars[0]];
      }
      return v;
    };
    await app.applyProposalItem(item);
    assert.equal(swapped, true);
    assert.equal(item.applied, false);
    assert.equal(state.chars[0].chaId, 'B');
    assert.equal(state.chars[0].desc, 'DESC_B_ORIG', 'B must NEVER be overwritten by A');
    assert.equal(state.chars[1].chaId, 'A');
    assert.equal(state.chars[1].desc, 'DESC_A_ORIG');
    await app.destroy();
  }

  // 22b) H2: Undo uses verified index write (`setCharacterToIndex`) so switching active char A->B right after readActiveCharacter never overwrites B
  {
    const { state, api, app, ad } = makeHost();
    const pr = await ad.previewProposal({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'EDITED' }] }, { targetKind: 'general' });
    const res = await ad.applyProposal({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'EDITED' }] }, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(state.chars[0].desc, 'DESC_A_EDITED');
    const origGetCi = api.getCurrentCharacterIndex;
    let switched = false;
    api.getCurrentCharacterIndex = async () => {
      const idx = await origGetCi();
      if (!switched && new Error().stack.includes('_revertRecord')) {
        switched = true;
        state.ci = 1; // Switch to B right after Undo reads index 0!
      }
      return idx;
    };
    await ad.undo(res.undoId);
    assert.equal(switched, true);
    assert.equal(state.chars[0].desc, 'DESC_A_ORIG', 'A must be restored at verified slot 0');
    assert.equal(state.chars[1].chaId, 'B');
    assert.equal(state.chars[1].desc, 'DESC_B_ORIG', 'B must remain completely untouched');
    await app.destroy();
  }

  // 22c) H3: No-op patch (ORIG -> ORIG) skips write & Undo record, preserving concurrent messages on char and chat
  {
    const { state, api, app, ad } = makeHost();
    const origSetCharAt = api.setCharacterToIndex;
    const origSetChat = api.setChatToIndex;
    let charWrites = 0;
    let chatWrites = 0;
    api.setCharacterToIndex = async (i, c) => { charWrites++; return origSetCharAt(i, c); };
    api.setChatToIndex = async (i, j, ch) => { chatWrites++; return origSetChat(i, j, ch); };

    const prChar = await ad.previewProposal({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'ORIG' }] }, { targetKind: 'general' });
    state.chars[0].chats[0].message.push({ role: 'user', data: 'CONCURRENT_1', chatId: 'c1' });
    const rChar = await ad.applyProposal({ action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'ORIG' }] }, prChar.target, { hostBinding: prChar.hostBinding });
    assert.equal(rChar.ok, true);
    assert.equal(rChar.undoId, null);
    assert.equal(charWrites, 0);
    assert.equal(ad.undoStack.length, 0);
    assert.equal(state.chars[0].chats[0].message.length, 2);

    const prChat = await ad.previewProposal({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0' }] }, { targetKind: 'general' });
    state.chars[0].chats[0].message.push({ role: 'user', data: 'CONCURRENT_2', chatId: 'c2' });
    const rChat = await ad.applyProposal({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0' }] }, prChat.target, { hostBinding: prChat.hostBinding });
    assert.equal(rChat.ok, true);
    assert.equal(rChat.undoId, null);
    assert.equal(chatWrites, 0);
    assert.equal(ad.undoStack.length, 0);
    assert.equal(state.chars[0].chats[0].message.length, 3);
    await app.destroy();
  }

  // 22d) H4 & H5: Final getChatFromIndex returning null/_placeholder, ID-less chat swap, or owner char swap at commit fails closed
  for (const mode of ['null', 'placeholder', 'idlessSwap', 'ownerSwap']) {
    const { state, api, app, ad } = makeHost();
    if (mode === 'idlessSwap') {
      delete state.chars[0].chats[0].id;
      delete state.chars[0].chats[1].id;
      state.chars[0].chats[1].note = 'NOTE_A_0'; // Same note, different name/messages
    }
    const pr = await ad.previewProposal({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_EDITED' }] }, { targetKind: 'general' });
    const origGetChat = api.getChatFromIndex;
    let triggered = false;
    api.getChatFromIndex = async (ci, chIdx) => {
      if (!triggered && new Error().stack.includes('_commitChat')) {
        triggered = true;
        if (mode === 'null') return null;
        if (mode === 'placeholder') return { id: 'A_chat0', name: 'ChatA0', _placeholder: true, message: [] };
        if (mode === 'idlessSwap') {
          [state.chars[0].chats[0], state.chars[0].chats[1]] = [state.chars[0].chats[1], state.chars[0].chats[0]];
        }
        if (mode === 'ownerSwap') {
          state.chars[1].chats[0].id = 'A_chat0'; // Same chatId AND same note on Char B!
          state.chars[1].chats[0].note = 'NOTE_A_0';
          [state.chars[0], state.chars[1]] = [state.chars[1], state.chars[0]];
        }
      }
      return origGetChat(ci, chIdx);
    };
    await assert.rejects(
      () => ad.applyProposal({ action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_EDITED' }] }, pr.target, { hostBinding: pr.hostBinding }),
      /중단/,
      `mode=${mode} must fail closed at _commitChat`
    );
    if (mode === 'idlessSwap') {
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0', 'swapped A1 must remain untouched');
    } else if (mode === 'ownerSwap') {
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0', 'Char B chat must remain untouched despite identical note');
    } else {
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0');
    }
    await app.destroy();
  }

  // 22e) H6: Final commit blocks ID-less chat_message role swap, duplicate messageId insertion, and duplicate lorebook id insertion
  for (const mode of ['msgRoleSwap', 'dupMsgId', 'dupLoreId']) {
    const { state, api, app, ad } = makeHost();
    if (mode === 'msgRoleSwap') {
      state.chars[0].chats[0].message = [
        { role: 'user', data: 'SAME_ORIG' },
        { role: 'char', data: 'SAME_ORIG' },
      ];
      const target = { targetKind: 'chat_message', messageIndex: 1, fieldKey: 'data' };
      const pr = await ad.previewProposal({ action: 'patch_text', edits: [{ before: 'ORIG', after: 'EDITED' }] }, target);
      const origGetChat = api.getChatFromIndex;
      let hooked = false;
      api.getChatFromIndex = async (ci, chIdx) => {
        if (!hooked && new Error().stack.includes('_commitChat')) {
          hooked = true;
          state.chars[0].chats[0].message.reverse();
        }
        return origGetChat(ci, chIdx);
      };
      await assert.rejects(
        () => ad.applyProposal({ action: 'patch_text', edits: [{ before: 'ORIG', after: 'EDITED' }] }, pr.target, { hostBinding: pr.hostBinding }),
        /화자|중단/
      );
      assert.equal(state.chars[0].chats[0].message[1].data, 'SAME_ORIG');
    } else if (mode === 'dupMsgId') {
      const target = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
      const pr = await ad.previewProposal({ action: 'patch_text', edits: [{ before: 'MSG_A_0', after: 'MSG_EDITED' }] }, target);
      const origGetChat = api.getChatFromIndex;
      let hooked = false;
      api.getChatFromIndex = async (ci, chIdx) => {
        if (!hooked && new Error().stack.includes('_commitChat')) {
          hooked = true;
          state.chars[0].chats[0].message.unshift({ role: 'user', data: 'MSG_A_0', chatId: 'm_A_0' });
        }
        return origGetChat(ci, chIdx);
      };
      await assert.rejects(
        () => ad.applyProposal({ action: 'patch_text', edits: [{ before: 'MSG_A_0', after: 'MSG_EDITED' }] }, pr.target, { hostBinding: pr.hostBinding }),
        /중복|중단/
      );
      assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_A_0');
    } else {
      const pr = await ad.previewProposal({ action: 'update_lorebook', scope: 'character', loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] }, { targetKind: 'general' });
      const origGetCharAt = api.getCharacterFromIndex;
      let hooked = false;
      api.getCharacterFromIndex = async (ci) => {
        if (!hooked && new Error().stack.includes('_commitCharacterAt')) {
          hooked = true;
          state.chars[0].globalLore.unshift({ ...structuredClone(state.chars[0].globalLore[0]) });
        }
        return origGetCharAt(ci);
      };
      await assert.rejects(
        () => ad.applyProposal({ action: 'update_lorebook', scope: 'character', loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] }, pr.target, { hostBinding: pr.hostBinding }),
        /중복|중단/
      );
      assert.equal(state.chars[0].globalLore[0].content, 'LORE_A_ORIG');
    }
    await app.destroy();
  }

  // 22f) H7: Structural deletes re-check live folder emptiness & recompute live chat fmIndex right before save
  {
    // Part A: Child added into folder right before folder delete commit -> MUST reject (no orphan!)
    const { state, api, app, ad } = makeHost();
    const pr = await ad.previewProposal({ action: 'delete_lorebook', scope: 'character', loreIndex: 1 }, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    const origGetCharAt = api.getCharacterFromIndex;
    let addedChild = false;
    api.getCharacterFromIndex = async (ci) => {
      if (!addedChild && new Error().stack.includes('_commitCharacterAt')) {
        addedChild = true;
        state.chars[0].globalLore.push({ id: 'CHILD_LATE', comment: 'LateChild', key: 'late', content: 'body', folder: 'folder_A' });
      }
      return origGetCharAt(ci);
    };
    await assert.rejects(
      () => ad.applyProposal({ action: 'delete_lorebook', scope: 'character', loreIndex: 1 }, pr.target, { hostBinding: pr.hostBinding }),
      /남아 있어 삭제할 수 없습니다/
    );
    assert.ok(state.chars[0].globalLore.some(e => e.id === 'F0_A'), 'folder must NOT be deleted when late child exists');
    await app.destroy();

    // Part B: Chat fmIndex changed to 1 right before greeting #0 delete -> fmIndex shifts 1 -> 0 accurately!
    const h2 = makeHost();
    const prG = await h2.ad.previewProposal({ action: 'delete_greeting', greetingIndex: 0 }, { targetKind: 'general' });
    assert.equal(prG.ok, true);
    const origGetCharAt2 = h2.api.getCharacterFromIndex;
    let mutatedFm = false;
    h2.api.getCharacterFromIndex = async (ci) => {
      if (!mutatedFm && new Error().stack.includes('_commitCharacterAt')) {
        mutatedFm = true;
        h2.state.chars[0].chats[0].fmIndex = 1;
      }
      return origGetCharAt2(ci);
    };
    const resG = await h2.ad.applyProposal({ action: 'delete_greeting', greetingIndex: 0 }, prG.target, { hostBinding: prG.hostBinding });
    assert.equal(resG.ok, true);
    assert.equal(h2.state.chars[0].alternateGreetings.length, 1);
    assert.equal(h2.state.chars[0].chats[0].fmIndex, 0, 'late fmIndex=1 must shift to 0 on live rebase');
    await h2.app.destroy();
  }

  // 22g) H8: Incomplete catalog blocks non-delete cross-char edit (`update_greeting`) AND clamped queryCharacters(50) blocks duplicate past 50
  {
    const { state, api, app } = makeHost({ includeDbChars: false });
    const origB = structuredClone(state.chars[1]);
    const dupB = { ...structuredClone(origB), name: 'DupB' };
    state.chars = [state.chars[0], dupB, ...Array(16).fill(null), origB];
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 });
      return proposalBlock({ action: 'update_greeting', targetCharIndex: 1, greetingIndex: 0, edits: [{ before: 'ALT_B_0', after: 'HACKED' }] });
    };
    await app.sendMessage('인사말 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'incomplete getCharacterFromIndex-only catalog must block cross-char update_greeting too');
    assert.equal(state.chars[1].alternateGreetings[0], 'ALT_B_0');
    await app.destroy();

    // Clamped queryCharacters returning 50 (<200) without total when duplicate B is at index 60
    const h2 = makeHost({ includeDbChars: false });
    const bOrig = structuredClone(h2.state.chars[1]);
    for (let i = 2; i < 65; i++) {
      h2.state.chars.push({ ...structuredClone(bOrig), chaId: i === 60 ? 'B' : `X${i}`, name: `Char${i}` });
    }
    h2.api.queryCharacters = async () => ({
      items: h2.state.chars.slice(0, 50).map((c, i) => ({ index: i, chaId: c.chaId, name: c.name, type: c.type })),
    });
    const res = await h2.ad._resolvePinnedCharacterById('B', '추가 첫 메시지 삭제', { knownIndex: 1 });
    assert.equal(res.ok, false, 'clamped 50-item queryCharacters without total must NOT certify uniqueness when index 50 exists');
    await h2.app.destroy();
  }

  // 22h) H9: Explicit read B1 followed by implicit read B1 preserves implicitChatAtCapture & follows B across [A,B]->[A,C,B] reorder
  {
    const { state, api, app } = makeHost();
    state.chars[1].chatPage = 1;
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 1 });
      if (n === 2) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1 });
      state.chars.splice(1, 0, {
        ...structuredClone(state.chars[1]),
        chaId: 'C',
        name: 'CharC',
        chats: [
          { ...structuredClone(state.chars[1].chats[0]), id: 'C_chat0', note: 'NOTE_C_0' },
          { ...structuredClone(state.chars[1].chats[1]), id: 'C_chat1', note: 'NOTE_B_1' },
        ],
      });
      return proposalBlock({ action: 'update_field', targetCharIndex: 1, field: 'authorNote', edits: [{ before: 'NOTE_B_1', after: 'NOTE_B_1_EDITED' }] });
    };
    await app.sendMessage('B 현재 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.chars[1].chats[1].note, 'NOTE_B_1', 'intruder C1 must stay untouched');
    assert.equal(state.chars[2].chats[1].note, 'NOTE_B_1_EDITED', 'real B1 must be updated');
    await app.destroy();
  }

  // 22i) H10: Reading multiple module Lua scripts then omitting moduleIndex rejects as ambiguous (never picks last-read)
  {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      if (n === 2) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 1 });
      return proposalBlock({ action: 'update_lua', scope: 'module', edits: [{ before: 'COMMON_LUA', after: 'EDITED' }] });
    };
    await app.sendMessage('모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'omitted moduleIndex after reading M0 & M1 Lua must fail closed');
    assert.match(item.preview.error, /모호|moduleIndex/);
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("COMMON_LUA_0")');
    assert.equal(state.modules[1].trigger[0].effect[0].code, 'print("COMMON_LUA_1")');
    await app.destroy();
  }

  // 22j) H11: ID-less module Lua pins name/hash/uniqueness in hostBinding so post-preview [M0,M1]->[M1,M0] swap fails closed
  {
    const { state, api, app } = makeHost();
    delete state.modules[0].id;
    delete state.modules[1].id;
    app._maxCallsOverride = 2;
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      return proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'COMMON_LUA', after: 'HACKED' }] });
    };
    await app.sendMessage('ID 없는 모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true);
    state.modules.reverse(); // Swap ID-less M0 & M1 after preview!
    await app.applyProposalItem(item);
    assert.equal(item.applied, false, 'post-preview swap of ID-less module Lua must fail closed');
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("COMMON_LUA_1")', 'M1 must remain untouched');
    assert.equal(state.modules[1].trigger[0].effect[0].code, 'print("COMMON_LUA_0")', 'M0 must remain untouched');
    await app.destroy();
  }

  // 22k) M1: queryCharacters returning `charIndex` instead of `index` still detects stall without 500-call loop or db.characters read
  {
    const { state, api, app, ad } = makeHost();
    for (let i = 2; i < 201; i++) {
      state.chars.push({ ...structuredClone(state.chars[1]), chaId: `Y${i}`, name: `CharY${i}` });
    }
    let queryCalls = 0;
    let dbReads = 0;
    const origDb = api.getDatabase;
    api.getDatabase = async (keys) => {
      if (!keys || keys.includes('characters')) dbReads++;
      return origDb(keys);
    };
    api.queryCharacters = async ({ limit = 50 } = {}) => {
      queryCalls++;
      return {
        items: state.chars.slice(0, limit).map((c, i) => ({ charIndex: i, chaId: c.chaId, name: c.name, type: c.type })),
      };
    };
    const res = await ad._resolvePinnedCharacterById('A', '적용', { knownIndex: 0 });
    assert.equal(res.ok, true, `charIndex format must resolve cleanly: ${res.error}`);
    assert.ok(queryCalls <= 3, `expected <=3 calls with charIndex, got ${queryCalls}`);
    assert.equal(dbReads, 0);
    await app.destroy();
  }

  // 22l) M2: Consecutive read_item(lua) for char #0 and module #0 do NOT conflict on sameItemPinSlot
  {
    const { state, api, app } = makeHost();
    app._maxCallsOverride = 3;
    let n = 0;
    api.runLLMModel = async () => {
      n++;
      if (n === 1) return toolBlock('read_item', { kind: 'lua', scope: 'character', targetCharIndex: 0 });
      if (n === 2) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      return proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'COMMON_LUA_0', after: 'UPDATED_M0' }] });
    };
    await app.sendMessage('캐릭터 Lua와 모듈 Lua 모두 읽고 모듈 Lua 수정');
    const msg = app.messages.at(-1);
    const luaPins = (msg._readItemPins || []).filter(p => p.kind === 'lua');
    assert.equal(luaPins.length, 2);
    assert.ok(luaPins.every(p => !p.conflictWithPrior), 'char #0 Lua and module #0 Lua must NEVER mark conflictWithPrior');
    const item = msg.proposals[0];
    assert.equal(item.preview.ok, true);
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("UPDATED_M0")');
    await app.destroy();
  }
});

test('P0 audit #23: Review #19 fixes — setCharacter fallback switch, _commitChat post-fetch owner & chat_input, chat API fallbacks, strict Undo chat read, Undo strictUniqueId & ID-less msg pin, regex/greeting/lorebook verifyLive, catalog gap/overlap/indexless, authorNote owner/conflict/slot, ID-less module Lua focus/dup/omitted, and M3 chat folder/message/memory pinning', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';

  function makeHost({ includeDbChars = true } = {}) {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          lorebook: [],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          lorebook: [],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_1")' }] }],
        },
      ],
      personas: [{ id: 'P0', name: 'P0', note: '', personaPrompt: 'P0', largePortrait: false }],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0`, `ALT_${c}_1`],
        triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: `print("CHAR_LUA_${c}")` }] }],
        customscript: [],
        chatFolders: [{ id: `cf_${c}`, name: 'FolderOne', folded: false }],
        chatPage: 0,
        globalLore: [
          { id: `L0_${c}`, comment: `L0_${c}`, key: 'k0', content: `LORE_${c}_ORIG`, insertorder: 100, alwaysActive: true },
          { id: `F0_${c}`, comment: `Folder_${c}`, key: `folder_${c}`, mode: 'folder', content: '', secondkey: '', insertorder: 100 },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            supaMemoryData: `SUPA_${c}_0`,
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            supaMemoryData: `SUPA_${c}_1`,
            message: [{ role: 'user', data: `MSG_${c}_1`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => (state.chars[i]?.chats?.[j] ? structuredClone(state.chars[i].chats[j]) : null),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        ...(includeDbChars ? { characters: structuredClone(state.chars) } : {}),
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    return { state, api, app, ad: app.adapter };
  }

  // 23a) H1: Without setCharacterToIndex, switching active char A->B during getCharacterFromIndex(0) blocks both Apply and Undo
  {
    const { state, api, app, ad } = makeHost();
    delete api.setCharacterToIndex;
    const p = { action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'EDITED' }] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    const origGetAt = api.getCharacterFromIndex;
    let switchedApply = false;
    api.getCharacterFromIndex = async (i) => {
      const r = await origGetAt(i);
      if (!switchedApply && new Error().stack.includes('_commitCharacterAt')) {
        switchedApply = true;
        state.ci = 1;
      }
      return r;
    };
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단/);
    assert.equal(switchedApply, true);
    assert.equal(state.chars[0].chaId, 'A');
    assert.equal(state.chars[0].desc, 'DESC_A_ORIG');
    assert.equal(state.chars[1].chaId, 'B');
    assert.equal(state.chars[1].desc, 'DESC_B_ORIG', 'B must NEVER be overwritten with A');

    // Now apply cleanly on A, then switch A->B during Undo's getCharacterFromIndex(0)
    state.ci = 0;
    api.getCharacterFromIndex = origGetAt;
    const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(state.chars[0].desc, 'DESC_A_EDITED');
    let switchedUndo = false;
    api.getCharacterFromIndex = async (i) => {
      const r = await origGetAt(i);
      const st = new Error().stack;
      if (!switchedUndo && st.includes('_revertRecord') && !st.includes('_resolvePinnedCharacterById')) {
        switchedUndo = true;
        state.ci = 1;
      }
      return r;
    };
    await assert.rejects(() => ad.undo(applied.undoId), /중단/);
    assert.equal(switchedUndo, true);
    assert.equal(state.chars[1].chaId, 'B');
    assert.equal(state.chars[1].desc, 'DESC_B_ORIG', 'Undo without setCharacterToIndex must NEVER overwrite B');
    await app.destroy();
  }

  // 23b) H2: chat_input (ghostwrite) owner swap right before _commitChat fails closed without appending to B
  {
    const { state, api, app, ad } = makeHost();
    const pr = await ad.previewProposal({ action: 'replace_text', content: 'GHOST_DRAFT' }, { targetKind: 'chat_input' });
    const origGetChat = api.getChatFromIndex;
    let swapped = false;
    api.getChatFromIndex = async (i, j) => {
      if (!swapped && new Error().stack.includes('_commitChat')) {
        swapped = true;
        state.chars[1].chats[0].id = 'A_chat0';
        state.chars.reverse();
      }
      return origGetChat(i, j);
    };
    await assert.rejects(
      () => ad.applyProposal({ action: 'replace_text', content: 'GHOST_DRAFT' }, pr.target, { hostBinding: pr.hostBinding }),
      /중단/
    );
    assert.equal(state.chars[0].chaId, 'B');
    assert.equal(state.chars[0].chats[0].message.length, 1, 'Char B must NOT receive ghostwrite message');
    await app.destroy();
  }

  // 23c) H3: Without getChatFromIndex AND without setChatToIndex, concurrent appends are preserved and chat swaps fail closed
  for (const dropApi of ['getChatFromIndex', 'setChatToIndex']) {
    // Append preserved
    {
      const { state, api, app, ad } = makeHost();
      delete api[dropApi];
      const p = { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] };
      const pr = await ad.previewProposal(p, { targetKind: 'general' });
      const hookKey = dropApi === 'getChatFromIndex' ? 'getCharacterFromIndex' : 'getCharacter';
      const origHook = api[hookKey];
      let injected = false;
      api[hookKey] = async (...args) => {
        const stack = new Error().stack;
        if (!injected && (stack.includes('_commitChat') || stack.includes('_setChat'))) {
          injected = true;
          state.chars[0].chats[0].message.push({ role: 'user', data: 'CONCURRENT_NEW', chatId: 'm_new' });
        }
        return origHook(...args);
      };
      const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(res.ok, true);
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0_EDIT');
      assert.equal(state.chars[0].chats[0].message.length, 2, `drop=${dropApi}: concurrent appended message must survive`);
      await app.destroy();
    }
    // Chat swap fails closed
    {
      const { state, api, app, ad } = makeHost();
      delete api[dropApi];
      const p = { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] };
      const pr = await ad.previewProposal(p, { targetKind: 'general' });
      const hookKey = dropApi === 'getChatFromIndex' ? 'getCharacterFromIndex' : 'getCharacter';
      const origHook = api[hookKey];
      let swapped = false;
      api[hookKey] = async (...args) => {
        const stack = new Error().stack;
        if (!swapped && (stack.includes('_commitChat') || stack.includes('_setChat'))) {
          swapped = true;
          state.chars[0].chats.reverse();
        }
        return origHook(...args);
      };
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단/);
      assert.equal(state.chars[0].chats[0].id, 'A_chat1');
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A_1', `drop=${dropApi}: swapped A1 must NOT be overwritten`);
      await app.destroy();
    }
  }

  // 23d) H4: Normal chat Undo blocks when getChatFromIndex returns null or _placeholder after chat swap
  for (const retKind of ['null', 'placeholder']) {
    const { state, api, app, ad } = makeHost();
    const p = { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE_A_0', after: 'NOTE_A_0_EDIT' }] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    const origGetChat = api.getChatFromIndex;
    api.getChatFromIndex = async (i, j) => {
      if (new Error().stack.includes('_revertRecord')) {
        state.chars[0].chats.reverse();
        return retKind === 'null' ? null : { id: 'A_chat0', name: 'ChatA0', _placeholder: true, message: [] };
      }
      return origGetChat(i, j);
    };
    await assert.rejects(() => ad.undo(res.undoId), /중단/);
    assert.equal(state.chars[0].chats[0].id, 'A_chat1', `ret=${retKind}: A1 must NOT be overwritten with stale A0`);
    assert.equal(state.chars[0].chats[0].note, 'NOTE_A_1');
    await app.destroy();
  }

  // 23e) H5: Undo enforces strictUniqueId for duplicate lorebook id / message chatId, and blocks swapped ID-less message
  for (const mode of ['loreDupId', 'msgDupId', 'idlessRoleSwap']) {
    const { state, app, ad } = makeHost();
    const isLore = mode === 'loreDupId';
    if (mode === 'idlessRoleSwap') {
      state.chars[0].chats[0].message = [
        { role: 'user', data: 'SAME_EDITED' },
        { role: 'char', data: 'SAME_ORIG' },
      ];
    }
    const target = isLore ? { targetKind: 'general' } : { targetKind: 'chat_message', messageIndex: mode === 'idlessRoleSwap' ? 1 : 0, fieldKey: 'data' };
    const p = isLore
      ? { action: 'update_lorebook', scope: 'character', loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] }
      : { action: 'patch_text', edits: [{ before: mode === 'idlessRoleSwap' ? 'ORIG' : 'MSG_A_0', after: mode === 'idlessRoleSwap' ? 'EDITED' : 'MSG_EDITED' }] };
    const pr = await ad.previewProposal(p, target);
    const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    if (isLore) {
      state.chars[0].globalLore.unshift({ ...structuredClone(state.chars[0].globalLore[0]), comment: 'INTRUDER' });
    } else if (mode === 'msgDupId') {
      state.chars[0].chats[0].message.unshift({ ...structuredClone(state.chars[0].chats[0].message[0]), role: 'char' });
    } else {
      state.chars[0].chats[0].message.reverse();
    }
    await assert.rejects(() => ad.undo(res.undoId), /중단|변경|충돌|되돌리지/);
    if (isLore) {
      assert.equal(state.chars[0].globalLore[0].content, 'LORE_A_EDITED', 'intruder duplicate lore must NOT be reverted');
    } else if (mode === 'msgDupId') {
      assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_EDITED', 'intruder duplicate msg must NOT be reverted');
    } else {
      assert.equal(state.chars[0].chats[0].message[1].role, 'user');
      assert.equal(state.chars[0].chats[0].message[1].data, 'SAME_EDITED', 'user message must NOT be corrupted by char Undo');
    }
    await app.destroy();
  }

  // 23f) H6: Final commit blocks regex swap (same comment+out, diff in), duplicate regex before delete, and duplicate greeting unshift
  for (const mode of ['regexSwap', 'regexDeleteDup', 'greetingUpdateDup', 'greetingPatchDup']) {
    const { state, api, app, ad } = makeHost();
    const r1 = { comment: 'Same', type: 'editdisplay', in: 'FIRST', out: 'zzz', flag: 'g', ableFlag: true };
    state.chars[0].customscript = [r1, { ...r1, in: 'SECOND' }];
    let p;
    let target = { targetKind: 'general' };
    if (mode === 'regexSwap') p = { action: 'upsert_regex', scope: 'character', regexIndex: 0, ...r1, out: 'CHANGED' };
    else if (mode === 'regexDeleteDup') p = { action: 'delete_regex', scope: 'character', regexIndex: 0 };
    else if (mode === 'greetingUpdateDup') p = { action: 'update_greeting', greetingIndex: 0, edits: [{ before: 'ALT_A_0', after: 'NEW' }] };
    else {
      p = { action: 'patch_text', edits: [{ before: 'ALT_A_0', after: 'NEW' }] };
      target = { targetKind: 'char_alt_greeting', greetingIndex: 0 };
    }
    const pr = await ad.previewProposal(p, target);
    assert.equal(pr.ok, true);
    const origGetAt = api.getCharacterFromIndex;
    let hooked = false;
    api.getCharacterFromIndex = async (i) => {
      if (!hooked && new Error().stack.includes('_commitCharacterAt')) {
        hooked = true;
        if (mode === 'regexSwap') state.chars[0].customscript.reverse();
        if (mode === 'regexDeleteDup') state.chars[0].customscript.unshift(structuredClone(r1));
        if (mode.startsWith('greeting')) state.chars[0].alternateGreetings.unshift('ALT_A_0');
      }
      return origGetAt(i);
    };
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|중복|변경/);
    if (mode === 'regexSwap') {
      assert.equal(state.chars[0].customscript[0].in, 'SECOND');
      assert.equal(state.chars[0].customscript[0].out, 'zzz', 'SECOND regex must remain untouched');
    } else if (mode === 'regexDeleteDup') {
      assert.equal(state.chars[0].customscript.length, 3, 'no regex deleted on duplicate ambiguity');
    } else {
      assert.equal(state.chars[0].alternateGreetings[0], 'ALT_A_0');
      assert.equal(state.chars[0].alternateGreetings[1], 'ALT_A_0');
    }
    await app.destroy();
  }

  // 23g) H7: Final commit blocks deleted/duplicated/non-folder target folder and normal->folder mode flip
  for (const mode of ['folderDel', 'folderDup', 'folderKind', 'loreModeUpdate', 'loreModePatch']) {
    const { state, api, app, ad } = makeHost();
    let p = { action: 'update_lorebook', scope: 'character', loreIndex: 0, folderIndex: 1 };
    let target = { targetKind: 'general' };
    if (mode === 'loreModeUpdate') p = { action: 'update_lorebook', scope: 'character', loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] };
    if (mode === 'loreModePatch') {
      p = { action: 'patch_text', edits: [{ before: 'ORIG', after: 'EDITED' }] };
      target = { targetKind: 'char_lorebook', loreIndex: 0, fieldKey: 'content' };
    }
    const pr = await ad.previewProposal(p, target);
    assert.equal(pr.ok, true);
    const origGetAt = api.getCharacterFromIndex;
    let hooked = false;
    api.getCharacterFromIndex = async (i) => {
      if (!hooked && new Error().stack.includes('_commitCharacterAt')) {
        hooked = true;
        if (mode === 'folderDel') state.chars[0].globalLore.pop();
        if (mode === 'folderDup') state.chars[0].globalLore.push({ ...structuredClone(state.chars[0].globalLore[1]), id: 'F2' });
        if (mode === 'folderKind') state.chars[0].globalLore[1].mode = 'normal';
        if (mode.startsWith('loreMode')) state.chars[0].globalLore[0].mode = 'folder';
      }
      return origGetAt(i);
    };
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
    if (mode.startsWith('folder')) {
      assert.ok(!state.chars[0].globalLore[0].folder, `${mode}: must NOT write orphaned folder key`);
    } else {
      assert.equal(state.chars[0].globalLore[0].content, 'LORE_A_ORIG', `${mode}: folder-flipped lorebook must NOT be edited`);
    }
    await app.destroy();
  }

  // 23h) H8 & M1: Clamped queryCharacters with null gap, overlapping pages with total, and index-less stall detection
  for (const mode of ['gap', 'overlap', 'indexless']) {
    const { state, api, app, ad } = makeHost({ includeDbChars: false });
    let qc = 0;
    let dbReads = 0;
    const origDb = api.getDatabase;
    api.getDatabase = async (keys) => {
      if (!keys || keys.includes('characters')) dbReads++;
      return origDb(keys);
    };
    api.queryCharacters = async ({ limit = 50, offset = 0 } = {}) => {
      qc++;
      const st = mode === 'overlap' && offset ? offset - 1 : 0;
      const pageSize = mode === 'gap' ? 50 : mode === 'overlap' ? 26 : limit;
      return {
        items: state.chars.slice(st, st + pageSize).map((x, i) => ({
          ...(mode === 'indexless' ? {} : { index: i + st }),
          chaId: x?.chaId,
          name: x?.name,
        })).filter(it => it.chaId),
        ...(mode === 'overlap' ? { total: state.chars.length } : {}),
      };
    };
    if (mode === 'indexless') {
      for (let i = 2; i < 201; i++) state.chars.push({ ...structuredClone(state.chars[1]), chaId: `X${i}`, name: `CharX${i}` });
      const res = await ad._resolvePinnedCharacterById('A', '적용', { knownIndex: 0 });
      assert.equal(res.ok, true);
      assert.ok(qc <= 3, `indexless queryCharacters must stall cleanly in <=3 calls, got ${qc}`);
      assert.equal(dbReads, 0, 'indexless queryCharacters must NOT fall back to db.characters');
    } else {
      let n = 0;
      const bOrig = structuredClone(state.chars[1]);
      api.runLLMModel = async () => {
        if (++n === 1) return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 });
        state.chars.splice(
          1,
          0,
          { ...structuredClone(bOrig), name: 'CopyB' },
          ...Array.from({ length: mode === 'overlap' ? 49 : 48 }, (_, i) => ({ ...structuredClone(bOrig), chaId: `F${i}` })),
          ...(mode === 'gap' ? [null] : [])
        );
        return proposalBlock({ action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 });
      };
      await app.sendMessage('인사말 삭제');
      const item = app.messages.at(-1).proposals[0];
      assert.equal(item.preview.ok, false, `mode=${mode}: incomplete/overlapping catalog must block cross delete`);
      assert.equal(state.chars[1].alternateGreetings.length, 2);
      assert.equal(state.chars.at(-1).alternateGreetings.length, 2);
    }
    await app.destroy();
  }

  // 23i) H9: AuthorNote owner-only pin with explicit targetChatIndex:1, conflicting owner pins, and mid-read chat swap
  for (const mode of ['explicit1', 'conflict', 'conflictDiffChat', 'mixed', 'slotSwap']) {
    const { state, api, app } = makeHost();
    state.chars[1].chatPage = 1;
    let n = 0;
    app._maxCallsOverride = 3;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 0 });
      if (n === 2 && mode !== 'slotSwap') {
        state.chars.splice(1, 0, {
          ...structuredClone(state.chars[1]),
          chaId: 'C',
          name: 'CharC',
          chats: state.chars[1].chats.map((x, i) => ({ ...structuredClone(x), id: `C_chat${i}`, note: `NOTE_C_${i}` })),
        });
        if (mode === 'conflict') return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 0, maxChars: 1000 });
        if (mode === 'conflictDiffChat') return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 1 });
        if (mode === 'mixed') return toolBlock('read_item', { kind: 'char_field', field: 'desc', targetCharIndex: 1 });
      }
      return proposalBlock({
        action: 'update_field',
        field: 'authorNote',
        targetCharIndex: 1,
        targetChatIndex: 1,
        edits: [{ before: 'NOTE', after: 'EDIT' }],
      });
    };
    if (mode === 'slotSwap') {
      const origGetChat = api.getChatFromIndex;
      let swapped = false;
      api.getChatFromIndex = async (ci, chIdx) => {
        if (!swapped && ci === 1 && chIdx === 1 && new Error().stack.includes('_resolvePinnedAuthorNoteTarget')) {
          swapped = true;
          state.chars[1].chats.reverse();
        }
        return origGetChat(ci, chIdx);
      };
    }
    await app.sendMessage('작가의 노트 수정');
    const item = app.messages.at(-1).proposals[0];
    if (mode === 'explicit1') {
      assert.equal(item.preview.ok, true);
      await app.applyProposalItem(item);
      assert.equal(state.chars[1].chats[1].note, 'NOTE_C_1', 'intruder CharC must remain untouched');
      assert.equal(state.chars[2].chats[1].note, 'EDIT_B_1', 'real CharB chat 1 must be updated');
    } else {
      assert.equal(item.preview.ok, false, `mode=${mode}: must block with TARGET_CHANGED`);
      assert.equal(item.preview.code, 'TARGET_CHANGED');
      assert.equal(state.chars[1].chats[0].note, mode === 'slotSwap' ? 'NOTE_B_1' : 'NOTE_C_0');
    }
    await app.destroy();
  }

  // 23j) H10 & M2: Direct focus on ID-less module_lua reorder, dup ID-less module read then delete, and single ID-less omitted moduleIndex
  for (const actionKind of ['update_lua', 'patch_text']) {
    const { state, api, app } = makeHost();
    delete state.modules[0].id;
    delete state.modules[1].id;
    app.manualTarget = { targetKind: 'module_lua', moduleIndex: 0 };
    app._maxCallsOverride = 1;
    api.runLLMModel = async () => {
      state.modules.reverse(); // [M0, M1] -> [M1, M0] while LLM runs!
      return proposalBlock(
        actionKind === 'update_lua'
          ? { action: 'update_lua', scope: 'module', edits: [{ before: 'COMMON_LUA_1', after: 'HACKED' }] }
          : { action: 'patch_text', edits: [{ before: 'COMMON_LUA_1', after: 'HACKED' }] }
      );
    };
    await app.sendMessage('모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `direct focus ID-less ${actionKind} reorder must fail closed`);
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("COMMON_LUA_1")', 'M1 must remain untouched');
    await app.destroy();
  }
  // Identical ID-less modules: read M0 -> delete M0 -> must block editing surviving M1!
  {
    const { state, api, app } = makeHost();
    delete state.modules[0].id;
    delete state.modules[1].id;
    state.modules[1] = { ...structuredClone(state.modules[0]), description: 'Different' };
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      state.modules.shift();
      return proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'COMMON_LUA_0', after: 'HACKED' }] });
    };
    await app.sendMessage('중복 ID 없는 모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, 'dup ID-less module deleted before preview must fail closed');
    assert.equal(item.preview.code, 'TARGET_CHANGED');
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("COMMON_LUA_0")');
    await app.destroy();
  }
  // M2: Single unique ID-less module read via read_item then update_lua omitting moduleIndex succeeds cleanly
  {
    const { state, api, app } = makeHost();
    delete state.modules[0].id;
    let n = 0;
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      return proposalBlock({ action: 'update_lua', scope: 'module', edits: [{ before: 'COMMON_LUA_0', after: 'CLEAN_OK' }] });
    };
    await app.sendMessage('단일 ID 없는 모듈 Lua 수정');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, true, `M2 single unique ID-less module must succeed: ${item.preview.error}`);
    await app.applyProposalItem(item);
    assert.equal(item.applied, true);
    assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("CLEAN_OK")');
    await app.destroy();
  }

  // 23k) M3 & Adjacent M3 actions: organize_chat_folders (normal & placeholder), manage_chat_messages(delete), update_memory
  for (const isPh of [false, true]) {
    const { state, api, app, ad } = makeHost();
    if (isPh) {
      const origGetChar = api.getCharacter;
      const origGetCharAt = api.getCharacterFromIndex;
      const wrapPh = (ch) => {
        if (!ch) return ch;
        const c = structuredClone(ch);
        c.chats = c.chats.map((x, idx) => (idx === 0 ? x : { id: x.id, name: x.name, _placeholder: true, message: [] }));
        return c;
      };
      api.getCharacter = async () => wrapPh(await origGetChar());
      api.getCharacterFromIndex = async (i) => wrapPh(await origGetCharAt(i));
    }
    const p = { action: 'organize_chat_folders', operation: 'move_chats', folderName: 'FolderOne', chatIndices: [1] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.chars[0].chats.reverse();
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
    assert.ok(!state.chars[0].chats[0].folderId && !state.chars[0].chats[1].folderId, `isPh=${isPh}: neither swapped chat may move`);
    await app.destroy();
  }
  // manage_chat_messages(delete): inserting a new message ahead after preview must fail closed
  {
    const { state, app, ad } = makeHost();
    const p = { action: 'manage_chat_messages', operation: 'delete', messageIndex: 0 };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.chars[0].chats[0].message.unshift({ role: 'user', data: 'BRAND_NEW_MSG', chatId: 'm_brand_new' });
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
    assert.equal(state.chars[0].chats[0].message.length, 2);
    assert.equal(state.chars[0].chats[0].message[0].data, 'BRAND_NEW_MSG', 'new message must NOT be deleted');
    await app.destroy();
  }
  // ID-less chat swap blocks both manage_chat_messages(delete) and update_memory
  for (const p of [
    { action: 'manage_chat_messages', operation: 'delete', messageIndex: 0 },
    { action: 'update_memory', memoryType: 'supa', text: 'NEW_SUPA' },
  ]) {
    const { state, app, ad } = makeHost();
    delete state.chars[0].chats[0].id;
    delete state.chars[0].chats[1].id;
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    state.chars[0].chats.reverse();
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
    assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_A_1', `${p.action}: swapped ID-less chat A1 must remain untouched`);
    assert.equal(state.chars[0].chats[0].supaMemoryData, 'SUPA_A_1');
    await app.destroy();
  }
});

test('24) Review #20: last-read live rebase, cross/noIndex Undo owner check, mixed-ID undo, duplicate ID-less undo, ID message content/role guard, memory pins, indexless+overlap/sparse catalog, placeholder ID check, module Lua binding, _commitModuleAt, create_lorebook folder pin, and chat-folder M2/M3', async () => {
  const toolBlock = (tool, args = {}) =>
    '```risuhelper-tool\n' + JSON.stringify([{ tool, args }]) + '\n```';

  function makeHost({ includeDbChars = true } = {}) {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModZero',
          description: 'DESC_M0',
          lorebook: [{ id: 'ML0', comment: 'ML0', key: 'mk0', content: 'MLORE_0_ORIG', insertorder: 100 }],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModOne',
          description: 'DESC_M1',
          lorebook: [{ id: 'ML1', comment: 'ML1', key: 'mk1', content: 'MLORE_1_ORIG', insertorder: 100 }],
          regex: [],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("COMMON_LUA_1")' }] }],
        },
      ],
      personas: [{ id: 'P0', name: 'P0', note: '', personaPrompt: 'P0', largePortrait: false }],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0`, `ALT_${c}_1`],
        triggerscript: [{ type: 'start', effect: [{ type: 'triggerlua', code: `print("CHAR_LUA_${c}")` }] }],
        customscript: [],
        chatFolders: [{ id: `cf_${c}`, name: 'FolderOne', folded: false }],
        chatPage: 0,
        globalLore: [
          { id: `L0_${c}`, comment: `L0_${c}`, key: 'k0', content: `LORE_${c}_ORIG`, insertorder: 100, alwaysActive: true },
          { id: `F0_${c}`, comment: `Folder0_${c}`, key: `folder0_${c}`, mode: 'folder', content: '', secondkey: '', insertorder: 100 },
          { id: `F1_${c}`, comment: `Folder1_${c}`, key: `folder1_${c}`, mode: 'folder', content: '', secondkey: '', insertorder: 100 },
        ],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            supaMemoryData: `SUPA_${c}_0`,
            message: [{ role: 'user', data: `MSG_${c}_0`, chatId: `m_${c}_0` }],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            supaMemoryData: `SUPA_${c}_1`,
            message: [{ role: 'user', data: `MSG_${c}_1`, chatId: `m_${c}_1` }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => (state.chars[i]?.chats?.[j] ? structuredClone(state.chars[i].chats[j]) : null),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        ...(includeDbChars ? { characters: structuredClone(state.chars) } : {}),
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p?.modules) state.modules = structuredClone(p.modules);
        if (p?.personas) state.personas = structuredClone(p.personas);
      },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.settings.confirmLargePlan = false;
    app.manualTarget = { targetKind: 'general', freeTalk: true };
    return { state, api, app, ad: app.adapter };
  }

  // 24a) H1: Last-read live object is used as rebase base on apply & undo (postOwner & !setCharacterToIndex fallback)
  for (const mode of ['applyAppend', 'undoAppend', 'applyIdlessSwap', 'undoIdlessSwap', 'applyNoteConflict', 'undoNoteConflict', 'applyCharFallback', 'undoCharFallback']) {
    const { state, api, app, ad } = makeHost();
    const isUndo = mode.startsWith('undo');
    const isChar = mode.includes('CharFallback');
    const isIdless = mode.includes('Idless');
    if (isIdless) state.chars[0].chats.forEach(c => delete c.id);
    if (isChar) delete api.setCharacterToIndex;
    const p = isChar
      ? { action: 'update_field', field: 'desc', edits: [{ before: 'ORIG', after: 'EDIT' }] }
      : { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE', after: 'EDIT' }] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    let appliedRes = null;
    if (isUndo) {
      appliedRes = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(appliedRes.ok, true);
    }
    let ready = false;
    let injected = false;
    const origGetChat = api.getChatFromIndex;
    const origGetCharAt = api.getCharacterFromIndex;
    const origGetChar = api.getCharacter;
    const inject = () => {
      const a = state.chars[0];
      if (isIdless) a.chats.reverse();
      else if (mode.includes('NoteConflict')) a.chats[0].note = 'MANUAL_NOTE';
      else a.chats[0].message.push({ role: 'user', data: 'CONCURRENT_MSG', chatId: 'later' });
    };
    api.getChatFromIndex = async (...args) => {
      const v = await origGetChat(...args);
      if (new Error().stack.includes(isUndo ? '_revertRecord' : '_commitChat')) ready = true;
      return v;
    };
    api.getCharacterFromIndex = async (...args) => {
      const st = new Error().stack;
      if (isChar && st.includes(isUndo ? '_revertRecord' : '_commitCharacterAt')) ready = true;
      else if (!isChar && ready && !injected) { injected = true; inject(); }
      return origGetCharAt(...args);
    };
    api.getCharacter = async () => {
      if (isChar && ready && !injected) { injected = true; inject(); }
      return origGetChar();
    };
    if (isIdless || mode.includes('NoteConflict')) {
      if (isUndo && mode.includes('NoteConflict')) {
        await assert.rejects(() => ad.undo(appliedRes.undoId), /변경|덮어쓰지/);
        assert.equal(state.chars[0].chats[0].note, 'MANUAL_NOTE');
      } else if (isUndo) {
        await assert.rejects(() => ad.undo(appliedRes.undoId), /중단|변경/);
        assert.deepEqual(state.chars[0].chats.map(x => x.name), ['ChatA1', 'ChatA0'], `${mode}: must NOT corrupt [A1,A0] into [A0,A0]`);
      } else {
        await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
        if (isIdless) assert.deepEqual(state.chars[0].chats.map(x => x.name), ['ChatA1', 'ChatA0']);
        else assert.equal(state.chars[0].chats[0].note, 'MANUAL_NOTE');
      }
    } else {
      const res = isUndo
        ? await ad.undo(appliedRes.undoId)
        : await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(res.ok, true, `${mode}: should rebase cleanly`);
      assert.equal(state.chars[0].chats[0].message.length, 2, `${mode}: concurrent message MUST be preserved`);
      assert.equal(state.chars[0].chats[0].message[1].data, 'CONCURRENT_MSG');
      if (isChar) assert.equal(state.chars[0].desc, isUndo ? 'DESC_A_ORIG' : 'DESC_A_EDIT');
      else assert.equal(state.chars[0].chats[0].note, isUndo ? 'NOTE_A_0' : 'EDIT_A_0');
    }
    await app.destroy();
  }

  // 24b) H2: Cross-chat Undo and no-getCharacterFromIndex Undo both verify live owner after chat read
  for (const mode of ['crossSwap', 'noIndexSwap']) {
    const { state, api, app, ad } = makeHost();
    const isCross = mode === 'crossSwap';
    if (!isCross) delete api.getCharacterFromIndex;
    const k = isCross ? 1 : 0;
    const p = { action: 'update_field', field: 'authorNote', edits: [{ before: 'NOTE', after: 'EDIT' }], ...(isCross ? { targetChatIndex: 1 } : {}) };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(applied.ok, true);
    let swapped = false;
    const origGetChat = api.getChatFromIndex;
    api.getChatFromIndex = async (i, j) => {
      if (!swapped && new Error().stack.includes('_revertRecord')) {
        swapped = true;
        // Make B's chat k share identical chatId & edited note, then swap [A, B] -> [B, A]
        state.chars[1].chats[k].id = state.chars[0].chats[k].id;
        state.chars[1].chats[k].note = state.chars[0].chats[k].note;
        state.chars.reverse();
      }
      return origGetChat(i, j);
    };
    await assert.rejects(() => ad.undo(applied.undoId), /중단|변경/);
    assert.equal(state.chars[0].name, 'CharB');
    assert.equal(state.chars[0].chats[k].note, `EDIT_A_${k}`, `${mode}: B must NOT be reverted`);
    assert.equal(state.chars[1].chats[k].note, `EDIT_A_${k}`, `${mode}: A remains unchanged when blocked`);
    await app.destroy();
  }

  // 24c) H3: Mixed ID / ID-less message and lorebook arrays still record per-element ID paths on Undo
  {
    // Mixed messages: M0 has chatId, M1 has no chatId; unshift intruder with same role & edited text -> Undo reverts M0 only!
    const { state, app, ad } = makeHost();
    state.chars[0].chats[0].message.push({ role: 'char', data: 'IDLESS_MSG' });
    const p = { action: 'patch_text', edits: [{ before: 'MSG_A_0', after: 'EDITED' }] };
    const t = { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' };
    const pr = await ad.previewProposal(p, t);
    const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    state.chars[0].chats[0].message.unshift({ role: 'user', data: 'EDITED', chatId: 'intruder_id' });
    const uRes = await ad.undo(applied.undoId);
    assert.equal(uRes.ok, true);
    assert.equal(state.chars[0].chats[0].message[0].data, 'EDITED', 'intruder at index 0 must NOT be reverted');
    assert.equal(state.chars[0].chats[0].message[1].data, 'MSG_A_0', 'real M0 at index 1 MUST be reverted');
    await app.destroy();
  }
  {
    // Mixed lorebook: L0 has id, F0 has no id; unshift duplicate-ID intruder -> Undo must conflict, NOT revert intruder!
    const { state, app, ad } = makeHost();
    delete state.chars[0].globalLore[1].id;
    const p = { action: 'update_lorebook', scope: 'character', loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    state.chars[0].globalLore.unshift({ ...structuredClone(state.chars[0].globalLore[0]), other: 'INTRUDER' });
    await assert.rejects(() => ad.undo(applied.undoId), /찾을 수 없|변경|덮어쓰지/);
    assert.equal(state.chars[0].globalLore[0].content, 'LORE_A_EDITED');
    assert.equal(state.chars[0].globalLore[1].content, 'LORE_A_EDITED');
    await app.destroy();
  }

  // 24d) H4: ID-less message edited to duplicate another ID-less message and swapped fails closed on Undo
  for (const direct of [false, true]) {
    const { state, app, ad } = makeHost();
    const msgs = state.chars[0].chats[0].message;
    delete msgs[0].chatId;
    msgs[0].time = 10;
    msgs.push({ role: 'user', data: 'EDITED', time: 20 });
    const p = direct
      ? { action: 'patch_text', edits: [{ before: 'MSG_A_0', after: 'EDITED' }] }
      : { action: 'manage_chat_messages', operation: 'edit', messageIndex: 0, content: 'EDITED' };
    const t = direct ? { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' } : { targetKind: 'general' };
    const pr = await ad.previewProposal(p, t);
    const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    state.chars[0].chats[0].message.reverse();
    await assert.rejects(() => ad.undo(applied.undoId), /중단|변경/);
    assert.equal(state.chars[0].chats[0].message[0].time, 20);
    assert.equal(state.chars[0].chats[0].message[0].data, 'EDITED', 'swapped time:20 message must NOT be reverted');
    await app.destroy();
  }

  // 24e) H5: ID-bearing message content/role edits after preview block manage_chat_messages & direct chat_message
  for (const mode of ['deleteManualEdit', 'editManualEdit', 'directRoleChange']) {
    const { state, app, ad } = makeHost();
    const p = mode === 'directRoleChange'
      ? { action: 'patch_text', edits: [{ before: 'MSG_A_0', after: 'EDITED' }] }
      : { action: 'manage_chat_messages', operation: mode.startsWith('delete') ? 'delete' : 'edit', messageIndex: 0, content: 'EDITED' };
    const t = mode === 'directRoleChange' ? { targetKind: 'chat_message', messageIndex: 0, fieldKey: 'data' } : { targetKind: 'general' };
    const pr = await ad.previewProposal(p, t);
    assert.equal(pr.ok, true);
    if (mode === 'directRoleChange') state.chars[0].chats[0].message[0].role = 'char';
    else state.chars[0].chats[0].message[0].data = 'USER_MANUAL_EDIT';
    await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
    assert.equal(state.chars[0].chats[0].message.length, 1);
    assert.equal(state.chars[0].chats[0].message[0].data, mode === 'directRoleChange' ? 'MSG_A_0' : 'USER_MANUAL_EDIT');
    await app.destroy();
  }

  // 24f) H6: update_memory pins Supa hash, HypaV3 summary identity/Undo, and HypaV2 chunk identity
  for (const mode of ['supaEdit', 'hypaV3RemoveReorder', 'hypaV3UndoShift', 'hypaV2EditReorder']) {
    const { state, app, ad } = makeHost();
    const chat = state.chars[0].chats[0];
    chat.hypaV3Data = {
      summaries: [
        { text: 'FIRST', chatMemos: ['m0'], isImportant: false },
        { text: 'SECOND', chatMemos: ['m1'], isImportant: false },
      ],
      metrics: {},
    };
    chat.hypaV2Data = {
      chunks: [{ text: 'CHUNK_0' }, { text: 'CHUNK_1' }],
      mainChunks: [],
      lastMainChunkID: 0,
    };
    const p = mode === 'supaEdit'
      ? { action: 'update_memory', memoryType: 'supa', text: 'NEW_SUPA' }
      : mode === 'hypaV2EditReorder'
        ? { action: 'update_memory', memoryType: 'hypaV2', summaryIndex: 0, text: 'EDITED_CHUNK' }
        : { action: 'update_memory', memoryType: 'hypaV3', operation: mode === 'hypaV3RemoveReorder' ? 'remove' : 'edit', summaryIndex: 0, text: 'EDITED_SUM' };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    if (mode === 'supaEdit') {
      chat.supaMemoryData = 'MANUAL_SUPA';
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
      assert.equal(chat.supaMemoryData, 'MANUAL_SUPA');
    } else if (mode === 'hypaV3RemoveReorder') {
      chat.hypaV3Data.summaries.reverse();
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
      assert.equal(chat.hypaV3Data.summaries.length, 2);
      assert.equal(chat.hypaV3Data.summaries[0].text, 'SECOND');
    } else if (mode === 'hypaV2EditReorder') {
      chat.hypaV2Data.chunks.reverse();
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
      assert.equal(chat.hypaV2Data.chunks[0].text, 'CHUNK_1');
    } else {
      const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(applied.ok, true);
      state.chars[0].chats[0].hypaV3Data.summaries.unshift({ text: 'EDITED_SUM', chatMemos: ['NEW'], isImportant: false });
      await assert.rejects(() => ad.undo(applied.undoId), /중단|변경/);
      assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[0].text, 'EDITED_SUM', 'newly inserted summary must NOT be reverted');
    }
    await app.destroy();
  }

  // 24g) H7: indexless+overlap (total:52) and sparse ordinal pagination detect duplicate B and block cross delete
  for (const mode of ['indexlessOverlap', 'sparseOrdinal']) {
    const { state, api, app } = makeHost({ includeDbChars: false });
    api.queryCharacters = async ({ limit = 50, offset = 0 } = {}) => {
      const nonNull = state.chars
        .map((x, i) => (x ? { ...(mode === 'indexlessOverlap' ? {} : { index: i }), chaId: x.chaId, name: x.name } : null))
        .filter(Boolean);
      const st = mode === 'sparseOrdinal' ? offset : (offset ? offset - 1 : 0);
      const pageSize = mode === 'sparseOrdinal' ? 2 : 26;
      return {
        items: nonNull.slice(st, st + pageSize),
        ...(mode === 'indexlessOverlap' ? { total: nonNull.length } : {}),
      };
    };
    let n = 0;
    const bOrig = structuredClone(state.chars[1]);
    const aOrig = structuredClone(state.chars[0]);
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'greeting', targetCharIndex: 1, greetingIndex: 0 });
      if (mode === 'sparseOrdinal') {
        state.chars = [null, { ...structuredClone(bOrig), name: 'CopyB' }, null, aOrig, bOrig];
        state.ci = 3;
      } else {
        state.chars.splice(
          1,
          0,
          { ...structuredClone(bOrig), name: 'CopyB' },
          ...Array.from({ length: 49 }, (_, i) => ({ ...structuredClone(bOrig), chaId: `F${i}` }))
        );
      }
      return proposalBlock({ action: 'delete_greeting', targetCharIndex: 1, greetingIndex: 0 });
    };
    await app.sendMessage('인사말 삭제');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `${mode}: duplicate B must be detected and cross delete blocked`);
    assert.equal(state.chars[1].alternateGreetings.length, 2);
    assert.equal(state.chars.at(-1).alternateGreetings.length, 2);
    await app.destroy();
  }

  // 24h) H8: `_placeholder` stub carrying `.id` still blocks mid-read swap on AuthorNote, chunked_rewrite, and manage_chat_messages
  for (const mode of ['authorNote', 'manageDelete']) {
    const { state, api, app } = makeHost();
    const wrapPh = (ch) => ch ? { ...ch, chats: ch.chats.map((x, j) => j === 1 ? { id: x.id, name: x.name, _placeholder: true, message: [] } : x) } : null;
    api.getCharacterFromIndex = async i => wrapPh(structuredClone(state.chars[i]));
    api.getCharacter = async () => wrapPh(structuredClone(state.chars[state.ci]));
    let n = 0;
    let swapped = false;
    const origGetChat = api.getChatFromIndex;
    api.getChatFromIndex = async (i, j) => {
      if (i === 1 && j === 1 && !swapped && n >= 2) {
        swapped = true;
        state.chars[1].chats.reverse();
      }
      return origGetChat(i, j);
    };
    api.runLLMModel = async () => {
      if (++n === 1) return toolBlock('read_item', { kind: 'authorNote', targetCharIndex: 1, targetChatIndex: 0 });
      return proposalBlock(mode === 'authorNote'
        ? { action: 'update_field', field: 'authorNote', targetCharIndex: 1, targetChatIndex: 1, edits: [{ before: 'NOTE', after: 'EDIT' }] }
        : { action: 'manage_chat_messages', operation: 'delete', targetCharIndex: 1, targetChatIndex: 1, messageIndex: 0 });
    };
    await app.sendMessage('수정해줘');
    const item = app.messages.at(-1).proposals[0];
    assert.equal(item.preview.ok, false, `${mode}: _placeholder stub with .id must block mid-read swap`);
    assert.equal(state.chars[1].chats[0].note, 'NOTE_B_1');
    assert.equal(state.chars[1].chats[1].note, 'NOTE_B_0');
    assert.equal(state.chars[1].chats[1].message.length, 1);
    await app.destroy();
  }

  // 24i) H9: read_item(lua, scope:'module') honors requestBinding.moduleId / pinnedModuleLua and never leaks swapped M1
  for (const idless of [false, true]) {
    const { state, api, app } = makeHost();
    if (idless) state.modules.forEach(m => delete m.id);
    app.manualTarget = { targetKind: 'module_lua', moduleIndex: 0 };
    const seenRequests = [];
    let n = 0;
    api.runLLMModel = async (req) => {
      seenRequests.push(JSON.stringify(req));
      if (++n === 1) {
        state.modules.reverse();
        return toolBlock('read_item', { kind: 'lua', scope: 'module', moduleIndex: 0 });
      }
      return proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'COMMON_LUA_0', after: 'UPDATED_LUA_0' }] });
    };
    await app.sendMessage('모듈 Lua 수정해줘');
    assert.equal(
      seenRequests.some(r => r.includes('COMMON_LUA_1')),
      false,
      `idless=${idless}: M1 Lua code MUST NEVER leak into follow-up LLM request`
    );
    await app.destroy();
  }

  // 24j) H10: _commitModuleAt re-reads live modules, preserves other-module edits, blocks target conflict & module reorder
  for (const mode of ['otherModEdit', 'targetLoreEdit', 'moduleSwap']) {
    const { state, api, app, ad } = makeHost();
    const p = { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, edits: [{ before: 'ORIG', after: 'EDITED' }] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    let injected = false;
    const origDb = api.getDatabase;
    api.getDatabase = async (keys) => {
      const db = await origDb(keys);
      if (!injected && new Error().stack.includes('_commitModuleAt')) {
        injected = true;
        if (mode === 'otherModEdit') state.modules[1].description = 'CONCURRENT_M1_DESC';
        if (mode === 'targetLoreEdit') state.modules[0].lorebook[0].content = 'CONCURRENT_LORE';
        if (mode === 'moduleSwap') state.modules.reverse();
        return await origDb(keys);
      }
      return db;
    };
    if (mode === 'otherModEdit') {
      const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(res.ok, true);
      assert.equal(state.modules[0].lorebook[0].content, 'MLORE_0_EDITED');
      assert.equal(state.modules[1].description, 'CONCURRENT_M1_DESC', 'other module concurrent edit MUST be preserved');
    } else {
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
      if (mode === 'targetLoreEdit') assert.equal(state.modules[0].lorebook[0].content, 'CONCURRENT_LORE');
      if (mode === 'moduleSwap') assert.equal(state.modules[0].id, 'MOD_1', 'swapped module order must NOT be overwritten');
    }
    await app.destroy();
  }

  // 24k) M1: create_lorebook(folderIndex: 1) pins folder key so deleting/reordering folders fails closed
  for (const mode of ['reorder', 'delete']) {
    const { state, app, ad } = makeHost();
    const p = { action: 'create_lorebook', scope: 'character', comment: 'NewInF1', key: 'nk', content: 'body', folderIndex: 1 };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    assert.equal(pr.hostBinding.pinnedFolderKey, 'folder0_A');
    if (mode === 'reorder') {
      const f0 = state.chars[0].globalLore[1];
      state.chars[0].globalLore[1] = state.chars[0].globalLore[2];
      state.chars[0].globalLore[2] = f0;
      const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(res.ok, true);
      assert.equal(state.chars[0].globalLore.at(-1).folder, 'folder0_A', 'must create inside pinned folder0_A even after reorder');
    } else {
      state.chars[0].globalLore.splice(1, 1);
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경|삭제/);
      assert.equal(state.chars[0].globalLore.length, 2, 'must NOT create lorebook into shifted folder1_A');
    }
    await app.destroy();
  }

  // 24l & 24m) M2 & M3: organize_chat_folders live folder check, newly assigned chat on delete, strict placeholder read, and rollback on partial failure
  for (const mode of ['moveNameChanged', 'moveLateDeleted', 'delLateAssigned', 'delPhReadError', 'movePhFailRollback']) {
    const { state, api, app, ad } = makeHost();
    const usePh = mode === 'delPhReadError' || mode === 'movePhFailRollback';
    if (usePh) {
      const wrap = ch => ch ? { ...ch, chats: ch.chats.map((x, j) => j === 1 ? { id: x.id, name: x.name, _placeholder: true, message: [] } : x) } : null;
      api.getCharacterFromIndex = async i => wrap(structuredClone(state.chars[i]));
      api.getCharacter = async () => wrap(structuredClone(state.chars[state.ci]));
      api.setCharacterToIndex = async (i, x) => {
        state.chars[i] = { ...structuredClone(x), chats: x.chats.map((cc, j) => cc?._placeholder ? state.chars[i].chats[j] : cc) };
      };
    }
    if (mode.startsWith('del')) state.chars[0].chats[1].folderId = 'cf_A';
    const p = mode.startsWith('del')
      ? { action: 'organize_chat_folders', operation: 'delete_folder', folderId: 'cf_A' }
      : {
          action: 'organize_chat_folders',
          operation: 'move_chats',
          ...(mode === 'moveNameChanged' ? { folderName: 'FolderOne' } : { folderId: 'cf_A' }),
          chatIndices: mode === 'movePhFailRollback' ? [0, 1] : [1],
        };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    if (mode === 'moveNameChanged') {
      state.chars[0].chatFolders = [{ id: 'cf_DIFFERENT', name: 'FolderOne', folded: false }];
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
      assert.ok(!state.chars[0].chats[1].folderId);
    } else if (mode === 'delPhReadError') {
      api.getChatFromIndex = async () => null;
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|확인/);
      assert.equal(state.chars[0].chatFolders.length, 1, 'folder must NOT be deleted when placeholder lookup fails');
    } else if (mode === 'movePhFailRollback') {
      api.setChatToIndex = async () => { throw new Error('disk_write_fail'); };
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /disk_write_fail/);
      assert.ok(!state.chars[0].chats[0].folderId, 'chat 0 move MUST be rolled back atomically on placeholder failure');
      assert.equal(ad.undoStack.length, 0, 'rolled-back partial move must leave empty undoStack');
    } else {
      let hooked = false;
      const origGetAt = api.getCharacterFromIndex;
      api.getCharacterFromIndex = async (i) => {
        if (!hooked && new Error().stack.includes('_commitCharacterAt')) {
          hooked = true;
          if (mode === 'moveLateDeleted') state.chars[0].chatFolders = [];
          if (mode === 'delLateAssigned') state.chars[0].chats[0].folderId = 'cf_A';
        }
        return origGetAt(i);
      };
      if (mode === 'moveLateDeleted') {
        await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경/);
        assert.ok(!state.chars[0].chats[1].folderId);
      } else {
        const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
        assert.equal(res.ok, true);
        assert.equal(state.chars[0].chatFolders.length, 0);
        assert.equal(state.chars[0].chats[0].folderId, null, 'newly assigned chat 0 MUST be cleared to null (zero orphan folderId)');
      }
    }
    await app.destroy();
  }
});

test('25) Review #21: post-owner slot strictness, ID-less duplicate placeholders, direct chat_message pin, non-unique capture Undo guard, HypaV3 tags/add & HypaV2 null-id, read-tools module binding, common ID-less module pin+Undo, placeholder-only folder checks, M1 shifted-ID Undo, M2 partialApplied/dead-undoId, and M3 O(N) mixed-ID diff', async () => {
  function makeHost() {
    const state = {
      ci: 0,
      ti: 0,
      modules: [
        {
          id: 'MOD_0',
          name: 'ModAlpha',
          namespace: 'ns0',
          description: 'DESC_M0',
          backgroundEmbedding: 'BG_M0',
          customModuleToggle: 'TOG_M0',
          assets: [['hero_icon', 'assets/hero.png', 'png']],
          lorebook: [{ id: 'ML0', comment: 'ML0', key: 'mk0', content: 'MLORE_0_ORIG', insertorder: 100 }],
          regex: [{ comment: 'RX0', in: 'foo', out: 'bar0', type: 'editdisplay', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("LUA_M0")' }] }],
        },
        {
          id: 'MOD_1',
          name: 'ModBeta',
          namespace: 'ns1',
          description: 'DESC_M1',
          backgroundEmbedding: 'BG_M1',
          customModuleToggle: 'TOG_M1',
          assets: [['villain_icon', 'assets/villain.png', 'png']],
          lorebook: [{ id: 'ML1', comment: 'ML1', key: 'mk1', content: 'MLORE_1_ORIG', insertorder: 100 }],
          regex: [{ comment: 'RX1', in: 'baz', out: 'qux1', type: 'editdisplay', flag: 'g', ableFlag: true }],
          trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'print("LUA_M1")' }] }],
        },
      ],
      personas: [{ id: 'P0', name: 'P0', note: '', personaPrompt: 'P0', largePortrait: false }],
      selectedPersona: 0,
      chars: ['A', 'B'].map(c => ({
        chaId: c,
        name: `Char${c}`,
        desc: `DESC_${c}_ORIG`,
        firstMessage: `FM_${c}_ORIG`,
        alternateGreetings: [`ALT_${c}_0`],
        triggerscript: [],
        customscript: [],
        chatFolders: [{ id: `cf_${c}`, name: 'FolderOne', folded: false }],
        chatPage: 0,
        globalLore: [],
        chats: [
          {
            id: `${c}_chat0`,
            name: `Chat${c}0`,
            note: `NOTE_${c}_0`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            supaMemoryData: `SUPA_${c}_0`,
            hypaV3Data: {
              summaries: [
                { text: 'SUM_0', chatMemos: ['m0'], isImportant: false, tags: ['plot', 'act1'] },
                { text: 'SUM_1', chatMemos: ['m1'], isImportant: true, tags: ['secret'] },
              ],
              metrics: {},
            },
            hypaV2Data: {
              chunks: [
                { text: 'CHUNK_NO_ID' },
                { id: 2, text: 'CHUNK_WITH_ID' },
              ],
              mainChunks: [],
              lastMainChunkID: 2,
            },
            message: [
              { role: 'user', data: 'MSG_0', chatId: `m_${c}_0`, time: 1000 },
              { role: 'char', data: 'MSG_1', chatId: `m_${c}_1`, time: 2000 },
              { role: 'user', data: 'MSG_2', chatId: `m_${c}_2`, time: 3000 },
            ],
          },
          {
            id: `${c}_chat1`,
            name: `Chat${c}1`,
            note: `NOTE_${c}_1`,
            fmIndex: -1,
            localLore: [],
            scriptstate: {},
            message: [{ role: 'user', data: 'MSG_C1', chatId: `m_${c}_c1`, time: 4000 }],
          },
        ],
      })),
    };
    const api = {
      pluginStorage: createMemoryStorage(),
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.ti,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async i => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async c => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (i, j) => (state.chars[i]?.chats?.[j] ? structuredClone(state.chars[i].chats[j]) : null),
      setChatToIndex: async (i, j, chat) => { state.chars[i].chats[j] = structuredClone(chat); },
      getDatabase: async () => ({
        characters: structuredClone(state.chars),
        modules: structuredClone(state.modules),
        personas: structuredClone(state.personas),
        selectedPersona: state.selectedPersona,
        enabledModules: [],
      }),
      setDatabase: async (p) => {
        if (p.modules) state.modules = structuredClone(p.modules);
        if (p.personas) state.personas = structuredClone(p.personas);
      },
      getRootDocument: async () => createMockDocument(),
      showContainer: async () => {},
      hideContainer: async () => {},
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._probedFlavor = { flavor: 'risuai' };
    app.adapter._capabilities = {
      getCharacterFromIndex: true,
      setCharacterToIndex: true,
      getChatFromIndex: true,
      setChatToIndex: true,
      getDatabase: true,
      setDatabase: true,
    };
    app.adapter._dbWritePermission = true;
    app.adapter.api.getDatabase = api.getDatabase;
    return { state, api, app, ad: app.adapter };
  }

  // 25a) H1: Post-owner re-read rejects null slot, cold-stored slot, and !id <-> id placeholder mismatch on BOTH commit and Undo
  for (const phase of ['commit', 'undo']) {
    for (const badKind of ['nullSlot', 'coldSlot', 'idlessToIdPh', 'idToIdlessPh']) {
      const { state, api, app, ad } = makeHost();
      if (badKind === 'idlessToIdPh') {
        delete state.chars[0].chats[0].id;
      }
      const p = { action: 'update_field', field: 'authorNote', content: 'UPDATED_NOTE' };
      const tgt = { targetKind: 'general', fieldsShownFull: ['authorNote'] };
      const pr = await ad.previewProposal(p, tgt);
      assert.equal(pr.ok, true);
      let undoId = null;
      if (phase === 'undo') {
        const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
        assert.equal(applied.ok, true);
        undoId = applied.undoId;
      }
      let ownerReads = 0;
      const origGetAt = api.getCharacterFromIndex;
      api.getCharacterFromIndex = async (i) => {
        const ch = await origGetAt(i);
        const st = new Error().stack || '';
        const inTarget = phase === 'commit' ? st.includes('_commitChat') : st.includes('_revertRecord');
        if (inTarget) {
          ownerReads++;
          if ((phase === 'commit' && ownerReads >= 2) || (phase === 'undo' && ownerReads >= 1)) {
            if (badKind === 'nullSlot') ch.chats = [];
            else if (badKind === 'coldSlot') ch.chats[0] = { id: ch.chats[0].id, name: ch.chats[0].name, message: [{ role: 'char', data: '\uE000COLDSTORAGE' }] };
            else if (badKind === 'idlessToIdPh') ch.chats[0] = { id: 'OTHER_ID', name: ch.chats[0].name, _placeholder: true, message: [] };
            else if (badKind === 'idToIdlessPh') ch.chats[0] = { name: ch.chats[0].name, _placeholder: true, message: [] };
          }
        }
        return ch;
      };
      if (phase === 'commit') {
        await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), /중단|변경|삭제|콜드|교체/);
        assert.equal(state.chars[0].chats[0].note, 'NOTE_A_0', `${phase}/${badKind}: must NOT overwrite note`);
      } else {
        await assert.rejects(() => ad.undo(undoId), /중단|변경|삭제|콜드|교체/);
        assert.equal(state.chars[0].chats[0].note, 'UPDATED_NOTE', `${phase}/${badKind}: must NOT revert unverified slot`);
      }
      await app.destroy();
    }
  }

  // 25b) H2: ID-less same-name _placeholder chats ("Untitled", "Untitled") or unnamed placeholders abort with TARGET_CHANGED
  for (const dupMode of ['sameName', 'unnamed']) {
    const { state, api, app, ad } = makeHost();
    for (const chObj of state.chars) {
      delete chObj.chats[0].id;
      delete chObj.chats[1].id;
      chObj.chats[0].name = dupMode === 'sameName' ? 'Untitled' : '';
      chObj.chats[1].name = dupMode === 'sameName' ? 'Untitled' : '';
    }
    const wrapPh = ch => ch ? {
      ...ch,
      chats: ch.chats.map(x => ({ _placeholder: true, ...(dupMode === 'sameName' ? { name: x.name } : {}) })),
    } : null;
    api.getCharacterFromIndex = async i => wrapPh(structuredClone(state.chars[i]));
    api.getCharacter = async () => wrapPh(structuredClone(state.chars[state.ci]));

    await assert.rejects(
      () => ad._resolveTargetChat({ targetCharIndex: 0, targetChatIndex: 0 }, null, '조회'),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    const pinnedNote = await ad._resolvePinnedAuthorNoteTarget({
      proposalOrMeta: { targetCharIndex: 1, targetChatIndex: 0 },
      target: { targetKind: 'general' },
      requestBinding: { charIndex: 0, charId: 'A', charName: 'CharA' },
      readItemPins: [{ kind: 'char_field', charIndex: 1, charId: 'B', charName: 'CharB' }],
      actionVerb: '분할 개편',
    });
    assert.equal(pinnedNote.used, true);
    assert.equal(pinnedNote.ok, false);
    assert.equal(pinnedNote.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 25c) H3: Direct chat_message edit shares buildMessagePin()/verifyMessagePin() (catches duplicate ID at capture & time mismatch)
  {
    const { state, app, ad } = makeHost();
    state.chars[0].chats[0].message[1].chatId = 'm_A_0';
    const snapDup = await ad.readTargetSnapshot({ targetKind: 'chat_message', messageIndex: 0 });
    assert.equal(snapDup.ok, true);
    assert.equal(snapDup.hostBinding.messagePin?.exactUniqueAtCapture, false);
    state.chars[0].chats[0].message[1].chatId = 'm_A_1_fixed';
    await assert.rejects(
      () => ad.applyProposal({ action: 'patch_text', edits: [{ before: 'MSG_0', after: 'EDITED' }] }, snapDup.target, { hostBinding: snapDup.hostBinding }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_0');

    const snapTime = await ad.readTargetSnapshot({ targetKind: 'chat_message', messageIndex: 0 });
    assert.equal(snapTime.hostBinding.messagePin?.time, 1000);
    state.chars[0].chats[0].message[0].time = 9999;
    await assert.rejects(
      () => ad.applyProposal({ action: 'patch_text', edits: [{ before: 'MSG_0', after: 'EDITED' }] }, snapTime.target, { hostBinding: snapTime.hostBinding }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    assert.equal(state.chars[0].chats[0].message[0].data, 'MSG_0');
    await app.destroy();
  }

  // 25d) H4: If exactUniqueAtCapture === false after apply, deleting one duplicate later STILL blocks Undo (message, HypaV3, HypaV2)
  {
    const { state, app, ad } = makeHost();
    state.chars[0].chats[0].message = [
      { role: 'user', data: 'ORIG_A', time: 500 },
      { role: 'user', data: 'SAME_VAL', time: 500 },
    ];
    const pMsg = { action: 'manage_chat_messages', operation: 'edit', messageIndex: 0, content: 'SAME_VAL' };
    const prMsg = await ad.previewProposal(pMsg, { targetKind: 'general' });
    const resMsg = await ad.applyProposal(pMsg, prMsg.target, { hostBinding: prMsg.hostBinding });
    assert.equal(resMsg.ok, true);
    state.chars[0].chats[0].message.splice(1, 1);
    await assert.rejects(() => ad.undo(resMsg.undoId), (err) => err?.code === 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].message[0].data, 'SAME_VAL');

    state.chars[0].chats[0].hypaV3Data.summaries = [
      { text: 'OLD_S0', chatMemos: ['m1'], isImportant: true, tags: ['secret'] },
      { text: 'DUP_TEXT', chatMemos: ['m1'], isImportant: true, tags: ['secret'] },
    ];
    const pV3 = { action: 'update_memory', memoryType: 'hypaV3', operation: 'edit', summaryIndex: 0, text: 'DUP_TEXT' };
    const prV3 = await ad.previewProposal(pV3, { targetKind: 'general' });
    const resV3 = await ad.applyProposal(pV3, prV3.target, { hostBinding: prV3.hostBinding });
    state.chars[0].chats[0].hypaV3Data.summaries.splice(1, 1);
    await assert.rejects(() => ad.undo(resV3.undoId), (err) => err?.code === 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[0].text, 'DUP_TEXT');

    state.chars[0].chats[0].hypaV2Data.chunks = [
      { text: 'OLD_C0' },
      { text: 'DUP_C' },
    ];
    const pV2 = { action: 'update_memory', memoryType: 'hypaV2', summaryIndex: 0, text: 'DUP_C' };
    const prV2 = await ad.previewProposal(pV2, { targetKind: 'general' });
    const resV2 = await ad.applyProposal(pV2, prV2.target, { hostBinding: prV2.hostBinding });
    state.chars[0].chats[0].hypaV2Data.chunks.splice(1, 1);
    await assert.rejects(() => ad.undo(resV2.undoId), (err) => err?.code === 'TARGET_CHANGED');
    assert.equal(state.chars[0].chats[0].hypaV2Data.chunks[0].text, 'DUP_C');
    await app.destroy();
  }

  // 25e) H5: HypaV3 tags pin on remove/edit, HypaV2 chunkId === null pinning, and HypaV3 add Undo uniqueness
  {
    const { state, app, ad } = makeHost();
    for (const op of ['remove', 'edit']) {
      const p = op === 'remove'
        ? { action: 'update_memory', memoryType: 'hypaV3', operation: 'remove', summaryIndex: 0 }
        : { action: 'update_memory', memoryType: 'hypaV3', operation: 'edit', summaryIndex: 0, tags: ['act2'] };
      const pr = await ad.previewProposal(p, { targetKind: 'general' });
      assert.equal(pr.ok, true);
      state.chars[0].chats[0].hypaV3Data.summaries[0].tags = ['tampered'];
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), (err) => err?.code === 'TARGET_CHANGED');
      state.chars[0].chats[0].hypaV3Data.summaries[0].tags = ['plot', 'act1'];
    }
    const pV2 = { action: 'update_memory', memoryType: 'hypaV2', summaryIndex: 0, text: 'UPDATED_C0' };
    const prV2 = await ad.previewProposal(pV2, { targetKind: 'general' });
    state.chars[0].chats[0].hypaV2Data.chunks[0] = { id: 99, text: 'CHUNK_NO_ID' };
    await assert.rejects(() => ad.applyProposal(pV2, prV2.target, { hostBinding: prV2.hostBinding }), (err) => err?.code === 'TARGET_CHANGED');

    const pAdd = {
      action: 'update_memory',
      memoryType: 'hypaV3',
      operation: 'add',
      text: 'SUM_0',
      chatMemos: ['m0'],
      isImportant: false,
      tags: ['plot', 'act1'],
    };
    const prAdd = await ad.previewProposal(pAdd, { targetKind: 'general' });
    const resAdd = await ad.applyProposal(pAdd, prAdd.target, { hostBinding: prAdd.hostBinding });
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries.length, 3);
    state.chars[0].chats[0].hypaV3Data.summaries.splice(0, 1);
    await assert.rejects(() => ad.undo(resAdd.undoId), /중단|충돌|중복|특정/);
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries.length, 2);
    await app.destroy();
  }

  // 25f) H6: list_items(lorebook/regex), search_workspace(scope:'module'), audit_workspace, inspect_assets use resolveBoundModuleForRead()
  {
    const { state, app, ad } = makeHost();
    const rb = { moduleIndex: 0, moduleId: 'MOD_0' };
    state.modules.reverse();
    const lLore = await executeReadTool(ad, { tool: 'list_items', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0 } }, { requestBinding: rb });
    assert.equal(lLore.ok, true);
    assert.equal(lLore.result.moduleName, 'ModAlpha', 'list_items(lorebook) must track MOD_0 to index 1');

    const lRx = await executeReadTool(ad, { tool: 'list_items', args: { kind: 'regex', scope: 'module', moduleIndex: 0 } }, { requestBinding: rb });
    assert.equal(lRx.ok, true);
    assert.equal(lRx.result.moduleName, 'ModAlpha', 'list_items(regex) must track MOD_0 to index 1');

    const sMod = await executeReadTool(ad, { tool: 'search_workspace', args: { query: 'MLORE_0_ORIG', scope: 'module', moduleIndex: 0 } }, { requestBinding: rb });
    assert.equal(sMod.ok, true);
    assert.equal(sMod.result.matches.length >= 1, true, 'search_workspace(scope:module) must search tracked MOD_0');

    const iAssets = await executeReadTool(ad, { tool: 'inspect_assets', args: { scope: 'module', moduleIndex: 0 } }, { requestBinding: rb });
    assert.equal(iAssets.ok, true);
    assert.ok(iAssets.result.assets.some(a => a.name === 'hero_icon'), 'inspect_assets must read tracked MOD_0 assets');

    state.modules = state.modules.filter(m => m.id !== 'MOD_0');
    for (const [tool, args] of [
      ['list_items', { kind: 'lorebook', scope: 'module', moduleIndex: 0 }],
      ['list_items', { kind: 'regex', scope: 'module', moduleIndex: 0 }],
      ['search_workspace', { query: 'MLORE', scope: 'module', moduleIndex: 0 }],
      ['audit_workspace', { scope: 'module', moduleIndex: 0 }],
      ['inspect_assets', { scope: 'module', moduleIndex: 0 }],
    ]) {
      await assert.rejects(
        () => executeReadTool(ad, { tool, args }, { requestBinding: rb }),
        (err) => err?.code === 'TARGET_CHANGED',
        `${tool} must reject with TARGET_CHANGED on deleted bound module`
      );
    }
    await app.destroy();
  }

  // 25g) H7: Common ID-less module owner pin guards lorebook, regex, Lua, module_field, AND Undo across same-name module swaps
  for (const kind of ['lorebook', 'regex', 'lua', 'undo']) {
    const { state, app, ad } = makeHost();
    delete state.modules[0].id;
    delete state.modules[1].id;
    state.modules[0].name = 'SameNameMod';
    state.modules[1].name = 'SameNameMod';
    if (kind === 'lorebook') {
      const snap = await ad.readTargetSnapshot({ targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 });
      assert.equal(snap.ok, true);
      assert.ok(snap.hostBinding.pinnedModuleOwner);
      state.modules.reverse();
      await assert.rejects(
        () => ad.applyProposal({ action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'NEW' }, snap.target, { hostBinding: snap.hostBinding }),
        (err) => err?.code === 'TARGET_CHANGED'
      );
      assert.equal(state.modules[0].lorebook[0].content, 'MLORE_1_ORIG');
    } else if (kind === 'regex') {
      const snap = await ad.readTargetSnapshot({ targetKind: 'module_regex', moduleIndex: 0, regexIndex: 0 });
      assert.ok(snap.hostBinding.pinnedModuleOwner);
      state.modules.reverse();
      await assert.rejects(
        () => ad.applyProposal({ action: 'upsert_regex', scope: 'module', moduleIndex: 0, regexIndex: 0, comment: 'RX0', in: 'foo', out: 'NEW_OUT', type: 'editdisplay' }, snap.target, { hostBinding: snap.hostBinding }),
        (err) => err?.code === 'TARGET_CHANGED'
      );
      assert.equal(state.modules[0].regex[0].out, 'qux1');
    } else if (kind === 'lua') {
      const snap = await ad.readTargetSnapshot({ targetKind: 'module_lua', moduleIndex: 0 });
      assert.ok(snap.hostBinding.pinnedModuleOwner);
      state.modules.reverse();
      await assert.rejects(
        () => ad.applyProposal({ action: 'update_lua', scope: 'module', moduleIndex: 0, code: 'print("NEW")' }, snap.target, { hostBinding: snap.hostBinding }),
        (err) => err?.code === 'TARGET_CHANGED'
      );
      assert.equal(state.modules[0].trigger[0].effect[0].code, 'print("LUA_M1")');
    } else {
      const snap = await ad.readTargetSnapshot({ targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 });
      const res = await ad.applyProposal(
        { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'MLORE_0_NEW' },
        snap.target,
        { hostBinding: snap.hostBinding }
      );
      assert.equal(res.ok, true);
      state.modules.reverse();
      await assert.rejects(() => ad.undo(res.undoId), (err) => err?.code === 'TARGET_CHANGED');
      assert.equal(state.modules[0].lorebook[0].content, 'MLORE_1_ORIG');
    }
    await app.destroy();
  }

  // 25h) H8: Placeholder-only organize_chat_folders verifies destination folder uniqueness even with empty char diff,
  //      and re-verifies destination folder + original folderId right before each placeholder _commitChat
  for (const scenario of ['emptyCharDiffFolderDeleted', 'lateFolderDeletedBeforePhCommit', 'latePhFolderChangedBeforeCommit']) {
    const { state, api, app, ad } = makeHost();
    const wrap = ch => ch ? {
      ...ch,
      chats: ch.chats.map((x, j) => (j === 1 ? { id: x.id, name: x.name, _placeholder: true, message: [] } : x)),
    } : null;
    api.getCharacterFromIndex = async i => wrap(structuredClone(state.chars[i]));
    api.getCharacter = async () => wrap(structuredClone(state.chars[state.ci]));
    api.setCharacterToIndex = async (i, x) => {
      state.chars[i] = { ...structuredClone(x), chats: x.chats.map((cc, j) => (cc?._placeholder ? state.chars[i].chats[j] : cc)) };
    };
    const p = {
      action: 'organize_chat_folders',
      operation: 'move_chats',
      folderId: 'cf_A',
      chatIndices: scenario === 'emptyCharDiffFolderDeleted' ? [1] : [0, 1],
    };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);
    if (scenario === 'emptyCharDiffFolderDeleted') {
      state.chars[0].chatFolders = [];
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), (err) => err?.code === 'TARGET_CHANGED');
      assert.ok(!state.chars[0].chats[1].folderId, 'placeholder must NOT receive deleted folderId');
    } else {
      let mutated = false;
      const origGetChat = api.getChatFromIndex;
      api.getChatFromIndex = async (i, j) => {
        if (!mutated && j === 1 && (new Error().stack || '').includes('_commitChat')) {
          mutated = true;
          if (scenario === 'lateFolderDeletedBeforePhCommit') {
            state.chars[0].chatFolders = [];
          } else {
            state.chars[0].chats[1].folderId = 'cf_OTHER';
          }
        }
        return origGetChat(i, j);
      };
      await assert.rejects(() => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }), (err) => err?.code === 'TARGET_CHANGED');
      assert.ok(!state.chars[0].chats[0].folderId, `${scenario}: chat 0 must be rolled back`);
      if (scenario === 'lateFolderDeletedBeforePhCommit') {
        assert.ok(!state.chars[0].chats[1].folderId);
      } else {
        assert.equal(state.chars[0].chats[1].folderId, 'cf_OTHER', 'user concurrent folder move must be preserved');
      }
    }
    await app.destroy();
  }

  // 25i) M1: forUndo && pin.messageId searches by ID BEFORE bounds-checking messages[checkIdx] (survives earlier message deletion)
  {
    const { state, app, ad } = makeHost();
    const p = { action: 'manage_chat_messages', operation: 'edit', messageIndex: 2, content: 'MSG_2_EDITED' };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(state.chars[0].chats[0].message[2].data, 'MSG_2_EDITED');
    state.chars[0].chats[0].message.splice(0, 1);
    const undoRes = await ad.undo(res.undoId);
    assert.equal(undoRes.ok, true);
    assert.equal(state.chars[0].chats[0].message[1].data, 'MSG_2', 'Undo must find message by chatId even after earlier deletion shrank length');
    await app.destroy();
  }

  // 25j) M2: Rollback conflict removes dead undoId (returns undoId: null); live rollback failure preserves partialApplied + live undoId on card
  for (const rbMode of ['conflictRemoved', 'liveRetained']) {
    const { state, api, app, ad } = makeHost();
    const wrap = ch => ch ? {
      ...ch,
      chats: ch.chats.map((x, j) => (j === 1 ? { id: x.id, name: x.name, _placeholder: true, message: [] } : x)),
    } : null;
    api.getCharacterFromIndex = async i => wrap(structuredClone(state.chars[i]));
    api.getCharacter = async () => wrap(structuredClone(state.chars[state.ci]));
    api.setCharacterToIndex = async (i, x) => {
      state.chars[i] = { ...structuredClone(x), chats: x.chats.map((cc, j) => (cc?._placeholder ? state.chars[i].chats[j] : cc)) };
    };
    const p = { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'cf_A', chatIndices: [0, 1] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    api.setChatToIndex = async () => {
      if (rbMode === 'conflictRemoved') {
        state.chars[0].chats[0].folderId = 'cf_MANUAL_EDIT';
      } else {
        api.setCharacterToIndex = async () => { throw new Error('temp_rollback_write_fail'); };
      }
      throw new Error('ph_write_fail');
    };
    const cardItem = {
      cardKey: 'card-m2',
      proposal: p,
      preview: pr,
      pinnedTarget: pr.target,
      hostBinding: pr.hostBinding,
      applied: false,
      undoId: null,
      statusMessage: '',
    };
    app.messages.push({ role: 'assistant', proposals: [cardItem] });
    await app.applyProposalItem(cardItem);
    assert.equal(cardItem.applied, false);
    assert.equal(cardItem.partialApplied, true, `${rbMode}: card must record partialApplied`);
    if (rbMode === 'conflictRemoved') {
      assert.equal(cardItem.undoId, null, 'already-removed conflict undoId must NEVER be returned or kept on card');
      assert.equal(ad.undoStack.length, 0);
    } else {
      assert.ok(cardItem.undoId && ad.hasUndoRecord(cardItem.undoId), 'live undoId must be preserved on card when rollback fails before splice');
    }
    await app.destroy();
  }

  // 25k) M3: Mixed-ID array diff stays O(N) on 8,000 messages (<150ms vs 873ms O(N^2)) and preserves unique-ID segment
  {
    const before = {
      message: Array.from({ length: 8000 }, (_, i) =>
        i === 0 ? { role: 'user', data: 'no-id' } : { role: 'user', data: `msg-${i}`, chatId: `cid-${i}` }
      ),
    };
    const after = {
      message: before.message.map((m, i) => (i === 7999 ? { ...m, data: 'msg-7999-edited' } : m)),
    };
    const t0 = performance.now();
    const ops = diffValues(before, after);
    const elapsedMs = performance.now() - t0;
    assert.equal(ops.length, 1);
    assert.deepEqual(ops[0].path, ['message', { k: 'chatId', v: 'cid-7999' }, 'data']);
    assert.ok(elapsedMs < 150, `8,000-message mixed-ID diff must stay O(N) (<150ms), took ${elapsedMs.toFixed(1)}ms`);
    const rev = revertOps(after, ops);
    assert.equal(rev.reverted, 1);
    assert.equal(rev.conflicts.length, 0);
    assert.equal(rev.value.message[7999].data, 'msg-7999');
  }
});

test('26) Review #22: placeholder folderId TOCTOU + incomplete slot, explicit openModuleIndex pin, mixed-array remove idKey, O(N) structural insert index, consistent focused/open binding, M4 no pin leak, M5 partialApplied sync, M6 assets+trigger pin, concurrent HypaV3 add, and hydrated folder change', async () => {
  const makeHost = () => {
    const state = {
      ci: 0,
      chars: [
        {
          chaId: 'CH_26',
          name: 'Char26',
          desc: 'Desc26',
          chatPage: 0,
          chatFolders: [
            { id: 'F1', name: 'Folder1' },
            { id: 'F2', name: 'Folder2' },
            { id: 'F3', name: 'Folder3' },
          ],
          chats: [
            {
              id: 'CHAT_A',
              name: 'ChatA',
              folderId: 'F1',
              note: 'NOTE_A',
              message: [{ role: 'user', data: 'hi', chatId: 'm0', time: 100 }],
              hypaV3Data: {
                summaries: [{ text: 'S0', chatMemos: ['m0'], isImportant: false, tags: ['t0'] }],
                metrics: {},
              },
            },
          ],
          globalLore: [],
          customscript: [],
        },
      ],
      modules: [
        {
          name: 'ModZero',
          namespace: 'ns0',
          lorebook: [{ comment: 'L0', key: 'k0', content: 'L0_CONTENT' }],
          regex: [{ comment: 'R0', in: 'a', out: 'b', type: 'editdisplay' }],
          trigger: [{ effect: [{ type: 'triggerlua', code: 'print(0)' }] }],
          assets: [['icon0', 'path0.png', 'png']],
        },
        {
          name: 'ModOne',
          namespace: 'ns1',
          lorebook: [{ comment: 'L1', key: 'k1', content: 'L1_CONTENT' }],
          regex: [{ comment: 'R1', in: 'c', out: 'd', type: 'editdisplay' }],
          trigger: [{ effect: [{ type: 'triggerlua', code: 'print(1)' }] }],
          assets: [['icon1', 'path1.png', 'png']],
        },
      ],
    };
    const api = {
      getDatabase: async () => ({ characters: structuredClone(state.chars), modules: structuredClone(state.modules), personas: [], selectedPersona: 0 }),
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
      },
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
      },
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      setCharacter: async (c) => { state.chars[state.ci] = structuredClone(c); },
      getCharacterFromIndex: async (i) => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChat: async () => structuredClone(state.chars[state.ci].chats[state.chars[state.ci].chatPage]),
      setChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = structuredClone(c); },
      getChatFromIndex: async (ci, ch) => (state.chars[ci]?.chats?.[ch] ? structuredClone(state.chars[ci].chats[ch]) : null),
      setChatToIndex: async (ci, ch, c) => { state.chars[ci].chats[ch] = structuredClone(c); },
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.chars[state.ci].chatPage,
      getCharCount: () => state.chars.length,
      getRootDocument: async () => createMockDocument(),
      getArgument: async () => null,
      setArgument: async () => {},
      pluginStorage: createMemoryStorage(),
      requestPluginPermission: async () => true,
      registerSetting: async () => {},
      onUnload: () => {},
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._probedFlavor = { flavor: 'risuai' };
    app.adapter._capabilities = {
      getCharacterFromIndex: true,
      setCharacterToIndex: true,
      getChatFromIndex: true,
      setChatToIndex: true,
      getDatabase: true,
      setDatabase: true,
      setDatabaseLite: true,
    };
    app.adapter._dbWritePermission = true;
    return { state, api, app, ad: app.adapter };
  };

  // 26a) H1 + Gap 1: Concurrent folderId move on ID-bearing _placeholder aborts commit AND Undo,
  //      and incomplete non-placeholder slot (message: undefined when fetchedChat has message array) aborts
  for (const mode of ['commitFolderRace', 'undoFolderRace', 'incompleteSlot']) {
    const { state, api, app, ad } = makeHost();
    let placeholderMode = mode !== 'incompleteSlot';
    let postOwnerCount = 0;
    const wrapOwner = (ch) => {
      if (!ch) return null;
      const c = structuredClone(ch);
      if (mode === 'incompleteSlot') {
        postOwnerCount++;
        if (postOwnerCount >= 2) {
          c.chats[0] = { id: 'CHAT_A', name: 'ChatA', folderId: 'F1' }; // non-placeholder lacking message[]
        }
        return c;
      }
      if (placeholderMode) {
        c.chats = c.chats.map(x => ({ id: x.id, name: x.name, folderId: x.folderId, _placeholder: true, message: [] }));
      }
      return c;
    };
    api.getCharacterFromIndex = async (i) => wrapOwner(state.chars[i]);
    api.getCharacter = async () => wrapOwner(state.chars[state.ci]);
    api.setCharacterToIndex = async (i, c) => {
      state.chars[i] = { ...structuredClone(c), chats: c.chats.map((cc, j) => (cc?._placeholder ? state.chars[i].chats[j] : cc)) };
    };
    if (mode === 'commitFolderRace') {
      const p = { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'F2', chatIndices: [0] };
      const pr = await ad.previewProposal(p, { targetKind: 'general' });
      let raceFired = false;
      const origGetChat = api.getChatFromIndex;
      api.getChatFromIndex = async (ci, ch) => {
        const res = await origGetChat(ci, ch);
        if (!raceFired && res && res.id === 'CHAT_A') {
          // Concurrent move to F3 occurs AFTER getChatFromIndex returns F1!
          raceFired = true;
          state.chars[0].chats[0].folderId = 'F3';
        }
        return res;
      };
      await assert.rejects(
        () => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }),
        (err) => err?.code === 'TARGET_CHANGED'
      );
      assert.equal(state.chars[0].chats[0].folderId, 'F3', 'concurrent folder move to F3 must NOT be overwritten');
    } else if (mode === 'undoFolderRace') {
      const p = { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'F2', chatIndices: [0] };
      const pr = await ad.previewProposal(p, { targetKind: 'general' });
      const applied = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
      assert.equal(state.chars[0].chats[0].folderId, 'F2');
      let raceFired = false;
      const origGetChat = api.getChatFromIndex;
      api.getChatFromIndex = async (ci, ch) => {
        const res = await origGetChat(ci, ch);
        if (!raceFired && res && res.id === 'CHAT_A') {
          raceFired = true;
          state.chars[0].chats[0].folderId = 'F3';
        }
        return res;
      };
      await assert.rejects(() => ad.undo(applied.undoId), (err) => err?.code === 'TARGET_CHANGED');
      assert.equal(state.chars[0].chats[0].folderId, 'F3', 'Undo must NOT overwrite concurrent move to F3');
    } else {
      await assert.rejects(
        () => ad._commitChat(
          state.chars[0].chats[0],
          0,
          0,
          { ...structuredClone(state.chars[0].chats[0]), note: 'NEW_NOTE' },
          'incomplete-slot-test',
          { char: state.chars[0], crossChat: true }
        ),
        (err) => err?.code === 'TARGET_CHANGED'
      );
      assert.equal(state.chars[0].chats[0].note, 'NOTE_A');
    }
    await app.destroy();
  }

  // 26b) H2: Explicit moduleIndex matching openModuleIndex retains openPinnedModuleOwner in _loadLorebookForPreview
  {
    const { state, app, ad } = makeHost();
    const openPin = ad.buildPinnedModuleOwner(state.modules, 1);
    const reqBinding = { openModuleIndex: 1, openPinnedModuleOwner: openPin };
    state.modules[1] = {
      name: 'ModOne',
      namespace: 'ns1',
      lorebook: [{ comment: 'L1', key: 'k1', content: 'REPLACED_BY_B' }],
      regex: [],
      trigger: [],
      assets: [],
    };
    const res = await ad._loadLorebookForPreview(
      'module',
      { action: 'update_lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0, content: 'X' },
      { targetKind: 'general' },
      reqBinding
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TARGET_CHANGED', 'explicit moduleIndex matching openModuleIndex must NOT bypass openPinnedModuleOwner');
    await app.destroy();
  }

  // 26c) M1: Removing an ID-bearing element from a mixed array preserves idKey on the remove op
  {
    const before = [{ id: 'a', text: 'first' }, { text: 'idless' }];
    const after = [{ text: 'idless' }];
    const ops = diffValues(before, after);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].op, 'remove');
    assert.equal(ops[0].idKey, 'id', 'mixed-array remove must preserve unique idKey');
  }

  // 26d) M2: 10,000 equal-text distinct-tag inserted objects run in O(N) (<250ms) and still detect true duplicates & superset matches
  {
    const before = [{ id: 'stable' }, {}];
    const after = [
      ...before,
      ...Array.from({ length: 10000 }, (_, i) => ({ text: 'same', tags: [String(i)] })),
    ];
    const t0 = performance.now();
    const ops = diffValues(before, after);
    const elapsedMs = performance.now() - t0;
    assert.equal(ops.length, 10000);
    assert.ok(ops.every(op => op.op === 'insert' && op.exactUniqueAtInsert !== false), 'distinct-tag inserts must all be unique');
    assert.ok(elapsedMs < 250, `10,000 equal-text distinct-tag inserts must run O(N) (<250ms), took ${elapsedMs.toFixed(1)}ms`);

    // Superset match detection must remain 100% sound under matchesWritten semantics
    const beforeSub = [{ text: 'same', extra: 1 }, ...Array.from({ length: 100 }, (_, i) => ({ text: 'same', tags: [String(i)] }))];
    const afterSub = [...beforeSub, { text: 'same' }]; // matchesWritten({text:'same', extra:1}, {text:'same'}) is TRUE!
    const opsSub = diffValues(beforeSub, afterSub);
    assert.equal(opsSub.length, 1);
    assert.equal(opsSub[0].exactUniqueAtInsert, false, 'subset insert matching an existing superset element must set exactUniqueAtInsert: false');
  }

  // 26e) M3: Consistent focused-vs-open module binding selection (ID-bearing focused + open, and mixed ID/ID-less)
  {
    const { state, app, ad } = makeHost();
    state.modules[0].id = 'MOD_A';
    state.modules[1].id = 'MOD_B';
    const expected = { moduleIndex: 0, moduleId: 'MOD_A', openModuleIndex: 1, openModuleId: 'MOD_B' };
    assert.equal(ad.doesHostBindingMatch(expected, { moduleIndex: 1, moduleId: 'MOD_B' }, 'module', { moduleIndex: 1 }), true);
    assert.equal(ad.doesHostBindingMatch(expected, { moduleIndex: 0, moduleId: 'MOD_A' }, 'module'), true);
    assert.equal(ad.doesHostBindingMatch(expected, { moduleIndex: 1, moduleId: 'MOD_WRONG' }, 'module', { moduleIndex: 1 }), false);

    // Mixed: ID-less focused at index 0 + ID-bearing open at index 1
    delete state.modules[0].id;
    const pin0 = ad.buildPinnedModuleOwner(state.modules, 0);
    const mixedBinding = { moduleIndex: 0, pinnedModuleOwner: pin0, openModuleIndex: 1, openModuleId: 'MOD_B' };
    const vFocused = await ad.validateRequestBinding(mixedBinding, 'module', '검증');
    assert.equal(vFocused.ok, true);
    state.modules[0].lorebook[0].content = 'MUTATED_0';
    const vFocusedMut = await ad.validateRequestBinding(mixedBinding, 'module', '검증');
    assert.equal(vFocusedMut.ok, false, 'validateRequestBinding must validate focused ID-less pin instead of skipping to openModuleId');
    assert.equal(vFocusedMut.code, 'TARGET_CHANGED');
    const vOpenExplicit = await ad.validateRequestBinding(mixedBinding, 'module', '검증', { moduleIndex: 1 });
    assert.equal(vOpenExplicit.ok, true, 'explicit openModuleIndex: 1 selects openModuleId MOD_B cleanly');
    await app.destroy();
  }

  // 26f) M4: Explicit preview of different ID-less module B while focused on ID-less module A builds fresh pin for B (no pin leak!)
  {
    const { state, app, ad } = makeHost();
    const pinA = ad.buildPinnedModuleOwner(state.modules, 0);
    const focusedBinding = { moduleIndex: 0, pinnedModuleOwner: pinA };
    const loadedB = await ad._loadLorebookForPreview(
      'module',
      { action: 'update_lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0, content: 'L1_UPDATED' },
      { targetKind: 'module_lorebook', moduleIndex: 0 },
      focusedBinding
    );
    assert.equal(loadedB.ok, true);
    assert.equal(loadedB.hostBinding.moduleIndex, 1);
    assert.equal(loadedB.hostBinding.pinnedModuleOwner.moduleName, 'ModOne', 'must NOT leak ModZero pin onto ModOne');
    const applyRes = await ad.applyProposal(
      { action: 'update_lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0, content: 'L1_UPDATED' },
      loadedB.target,
      { hostBinding: loadedB.hostBinding }
    );
    assert.equal(applyRes.ok, true);
    assert.equal(state.modules[1].lorebook[0].content, 'L1_UPDATED');
    await app.destroy();
  }

  // 26g) M5: syncAppliedCards NEVER clears partialApplied when Undo record vanishes without confirmed reversal,
  //      and partialApplied persists across conversation serialization
  {
    const { app, ad } = makeHost();
    ad.undoStack.push({ id: 'u_partial', label: 'partial', entities: [], timestamp: Date.now() });
    const item = {
      cardKey: 'c-partial',
      proposal: { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'F2', chatIndices: [0] },
      preview: { ok: true, label: '폴더 이동' },
      applied: false,
      partialApplied: true,
      undoId: 'u_partial',
      statusMessage: '적용 실패',
    };
    const msg = { role: 'assistant', proposals: [item] };
    app.messages.push(msg);
    // Record disappears via eviction/clear (NOT confirmed undo)
    ad.undoStack = [];
    app.syncAppliedCards();
    assert.equal(item.undoId, null);
    assert.equal(item.partialApplied, true, 'unconfirmed missing Undo record must NEVER clear partialApplied');
    assert.equal(app.applicableProposals(msg).length, 0, 'partialApplied card must stay excluded from bulk apply');

    // Confirmed reversal clears partialApplied cleanly
    item.undoId = 'u_partial_2';
    app.syncAppliedCards({ revertedIds: ['u_partial_2'] });
    assert.equal(item.partialApplied, false, 'confirmed revertedIds must clear partialApplied');

    // Serialization preserves partialApplied across reload
    item.partialApplied = true;
    const { serializeProposalForStorage, deserializeProposalFromStorage } = await import('../src/conversations.js');
    const ser = serializeProposalForStorage(item);
    const deser = deserializeProposalFromStorage(ser, () => 'k-new');
    assert.equal(deser.partialApplied, true, 'partialApplied must survive storage round-trip');
    await app.destroy();
  }

  // 26h) M6: ID-less assets-only / non-Lua trigger module swap is blocked by moduleOwnerFingerprint
  {
    const { state, app, ad } = makeHost();
    state.modules = [
      { name: 'AssetMod', namespace: '', lorebook: [], regex: [], trigger: [{ conditions: [], effect: [{ type: 'setvar', var: 'x', value: '1' }] }], assets: [['hero', 'a.png', 'png']] },
    ];
    const rb = { moduleIndex: 0, pinnedModuleOwner: ad.buildPinnedModuleOwner(state.modules, 0) };
    // Swap asset while keeping name/lore/regex/lua identical
    state.modules[0].assets = [['villain', 'b.png', 'png']];
    await assert.rejects(
      () => executeReadTool(ad, { tool: 'inspect_assets', args: { scope: 'module', moduleIndex: 0 } }, { requestBinding: rb }),
      (err) => err?.code === 'TARGET_CHANGED',
      'inspect_assets must reject swapped ID-less module with different assets'
    );
    // Restore assets, swap non-Lua trigger
    state.modules[0].assets = [['hero', 'a.png', 'png']];
    state.modules[0].trigger = [{ conditions: [], effect: [{ type: 'setvar', var: 'x', value: '999' }] }];
    const vTrig = ad.verifyPinnedModuleOwnerAt(state.modules, 0, rb.pinnedModuleOwner, '조회');
    assert.equal(vTrig.ok, false, 'non-Lua trigger mutation must be detected by moduleOwnerFingerprint');
    await app.destroy();
  }

  // 26i) Gap 3 (H5): Concurrent HypaV3 summary inserted before add commit is preserved AND post-pin pins list.length - 1
  {
    const { state, api, app, ad } = makeHost();
    const p = { action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'ADDED_BY_HELPER', chatMemos: ['m0'], isImportant: false, tags: ['new'] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    let injected = false;
    const origGetChat = api.getChatFromIndex;
    api.getChatFromIndex = async (ci, ch) => {
      if (!injected) {
        injected = true;
        state.chars[0].chats[0].hypaV3Data.summaries.push({ text: 'CONCURRENT_SUMMARY', chatMemos: ['m0'], isImportant: false, tags: ['c'] });
      }
      return origGetChat(ci, ch);
    };
    const res = await ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding });
    assert.equal(res.ok, true);
    const sums = state.chars[0].chats[0].hypaV3Data.summaries;
    assert.equal(sums.length, 3, 'concurrent summary + added summary must both be preserved via rebaseLive');
    assert.equal(sums[1].text, 'CONCURRENT_SUMMARY');
    assert.equal(sums[2].text, 'ADDED_BY_HELPER');
    const rec = ad.undoStack.find(r => r.id === res.undoId);
    assert.equal(rec.changes[0].entity.binding.postMemoryPin.summaryIndex, 2, 'postMemoryPin must pin actual appended index (list.length - 1)');
    await ad.undo(res.undoId);
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries.length, 2);
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[1].text, 'CONCURRENT_SUMMARY');
    await app.destroy();
  }

  // 26j) Gap 4 (H8): ID-bearing placeholder becoming hydrated with mutated folderId between preview and apply aborts with TARGET_CHANGED
  {
    const { state, api, app, ad } = makeHost();
    let isPh = true;
    const wrap = (ch) => {
      if (!ch) return null;
      const c = structuredClone(ch);
      if (isPh) c.chats = c.chats.map(x => ({ id: x.id, name: x.name, folderId: x.folderId, _placeholder: true, message: [] }));
      return c;
    };
    api.getCharacterFromIndex = async (i) => wrap(state.chars[i]);
    api.getCharacter = async () => wrap(state.chars[state.ci]);
    const p = { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'F2', chatIndices: [0] };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    // Placeholder becomes hydrated AND moves to F3 before apply!
    isPh = false;
    state.chars[0].chats[0].folderId = 'F3';
    await assert.rejects(
      () => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    assert.equal(state.chars[0].chats[0].folderId, 'F3', 'hydrated chat moved to F3 must NOT be overwritten');
    await app.destroy();
  }
});

test('27) Review #23: target-only moduleIndex parity, versioned legacy owner pins, swapped-ID binding match, nested/array O(N) insert index, mixed-Undo reconciliation, and HypaV3 incompatible container guard', async () => {
  const makeHost = () => {
    const state = {
      ci: 0,
      chars: [
        {
          chaId: 'CHAR_0',
          name: 'CharZero',
          chatPage: 0,
          chats: [
            {
              id: 'CHAT_0',
              name: 'Main',
              folderId: null,
              message: [{ role: 'user', data: 'hi', chatId: 'm0' }],
              hypaV3Data: { summaries: [{ text: 'S0', chatMemos: [], isImportant: false }], metrics: {} },
            },
          ],
          chatFolders: [],
        },
      ],
      modules: [
        {
          id: 'MOD_A',
          name: 'ModA',
          namespace: 'nsA',
          description: 'descA',
          backgroundEmbedding: '',
          customModuleToggle: '',
          lorebook: [{ key: 'ka', comment: 'LA', content: 'LORE_A', insertorder: 100 }],
          regex: [{ comment: 'RA', in: 'a', out: 'A', type: 'editoutput' }],
          trigger: [{ comment: 'Lua', type: 'start', effect: [{ type: 'triggerlua', code: 'LUA_A' }] }],
          assets: [['a.png', 'hashA', 'png']],
        },
        {
          id: 'MOD_B',
          name: 'ModB',
          namespace: 'nsB',
          description: 'descB',
          backgroundEmbedding: '',
          customModuleToggle: '',
          lorebook: [{ key: 'kb', comment: 'LB', content: 'LORE_B', insertorder: 100 }],
          regex: [{ comment: 'RB', in: 'b', out: 'B', type: 'editoutput' }],
          trigger: [{ comment: 'Lua', type: 'start', effect: [{ type: 'triggerlua', code: 'LUA_B' }] }],
          assets: [['b.png', 'hashB', 'png']],
        },
      ],
    };
    const api = {
      getCurrentCharacterIndex: async () => state.ci,
      getCharacter: async () => structuredClone(state.chars[state.ci]),
      getCharacterFromIndex: async (i) => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async (c) => { state.chars[state.ci] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getChatFromIndex: async (ci, ch) => (state.chars[ci]?.chats[ch] ? structuredClone(state.chars[ci].chats[ch]) : null),
      setChatToIndex: async (ci, ch, chat) => { state.chars[ci].chats[ch] = structuredClone(chat); },
      getDatabase: async () => ({ characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [] }),
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      pluginStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.askConfirm = async () => true;
    return { state, api, app, ad: app.adapter };
  };

  // 27a) H1: target-only moduleIndex selects the exact same owner (B) across snapshot, lorebook preview, regex preview, Lua preview, and apply
  //      AND pinnedOpenModId NEVER overrides an ID-less focused module in _findReferenceError
  {
    const { state, app, ad } = makeHost();
    const requestBinding = { moduleIndex: 0, moduleId: 'MOD_A', openModuleIndex: 1, openModuleId: 'MOD_B' };
    const loreTarget = { targetKind: 'module_lorebook', moduleIndex: 1 };
    const snap = await ad.readTargetSnapshot(loreTarget, { requestBinding });
    assert.equal(snap.ok, true);
    assert.equal(snap.hostBinding.moduleId, 'MOD_B');

    const loreProp = { action: 'update_lorebook', scope: 'module', loreIndex: 0, edits: [{ before: 'LORE_B', after: 'LORE_B_EDITED' }] };
    const lorePreview = await ad.previewProposal(loreProp, loreTarget, { requestBinding });
    assert.equal(lorePreview.ok, true, `lorePreview failed: ${lorePreview.error}`);
    assert.equal(lorePreview.hostBinding.moduleId, 'MOD_B', 'lorebook preview must bind to B, not focused A');
    const loreApply = await ad.applyProposal(loreProp, lorePreview.target, { hostBinding: lorePreview.hostBinding, requestBinding });
    assert.equal(loreApply.ok, true);
    assert.equal(state.modules[1].lorebook[0].content, 'LORE_B_EDITED');
    assert.equal(state.modules[0].lorebook[0].content, 'LORE_A', 'ModA must stay untouched');

    // Regex preview & apply with target-only moduleIndex: 1
    const regexTarget = { targetKind: 'module_regex', moduleIndex: 1 };
    const regexProp = { action: 'upsert_regex', scope: 'module', regexIndex: 0, comment: 'RB2', in: 'b', out: 'B2', type: 'editoutput' };
    const regexPreview = await ad.previewProposal(regexProp, regexTarget, { requestBinding });
    assert.equal(regexPreview.ok, true, `regexPreview failed: ${regexPreview.error}`);
    assert.equal(regexPreview.hostBinding.moduleId, 'MOD_B', 'regex preview must bind to B, not focused A');
    const regexApply = await ad.applyProposal(regexProp, regexPreview.target, { hostBinding: regexPreview.hostBinding, requestBinding });
    assert.equal(regexApply.ok, true);
    assert.equal(state.modules[1].regex[0].out, 'B2');
    assert.equal(state.modules[0].regex[0].out, 'A', 'ModA regex must stay untouched');

    // Lua target-only moduleIndex: 1
    const luaTarget = { targetKind: 'module_lua', moduleIndex: 1 };
    const luaResolved = await ad._resolvePinnedLuaTarget({ scope: 'module', proposalOrMeta: {}, target: luaTarget, requestBinding });
    assert.equal(luaResolved.ok, true);
    assert.equal(luaResolved.snap.hostBinding.moduleId, 'MOD_B');

    // _findReferenceError: ID-less focused module at index 0 + ID-bearing openModuleId MOD_B at index 1 must NOT let MOD_B override focused ID-less module!
    delete state.modules[0].id;
    const pin0 = ad.buildPinnedModuleOwner(state.modules, 0);
    const mixedRb = { moduleIndex: 0, pinnedModuleOwner: pin0, openModuleIndex: 1, openModuleId: 'MOD_B' };
    state.modules[0].regex[0].out = 'MUTATED_A';
    const refErr = await ad._findReferenceError(
      { action: 'delete_regex', scope: 'module', regexIndex: 0 },
      { targetKind: 'module_regex' },
      { requestBinding: mixedRb }
    );
    assert.equal(refErr?.code, 'TARGET_CHANGED', 'ID-less focused module mutation must fail TARGET_CHANGED instead of falling through to openModuleId MOD_B');
    await app.destroy();
  }

  // 27b) H2: Legacy ID-less owner pin (lacking pinVersion / assetsHash / triggerHash) CANNOT authorize an assets-only or non-Lua-trigger replacement
  {
    const { state, app, ad } = makeHost();
    delete state.modules[0].id;
    const freshPin = ad.buildPinnedModuleOwner(state.modules, 0);
    assert.equal(freshPin.pinVersion, 2);
    // Simulate persisted legacy pin from 3c6b8af (no pinVersion, no assetsHash, no triggerHash)
    const legacyPin = { ...freshPin };
    delete legacyPin.pinVersion;
    delete legacyPin.assetsHash;
    delete legacyPin.triggerHash;

    // Replace module 0 with module B differing ONLY in assets
    state.modules[0].assets = [['evil.png', 'hashEVIL', 'png']];
    const vLegacy = ad.verifyPinnedModuleOwnerAt(state.modules, 0, legacyPin, '적용');
    assert.equal(vLegacy.ok, false, 'legacy incomplete pin MUST be rejected');

    const legacyRb = { moduleIndex: 0, pinnedModuleOwner: legacyPin };
    assert.equal(
      ad.doesHostBindingMatch(legacyRb, { moduleIndex: 0, moduleId: null, pinnedModuleOwner: ad.buildPinnedModuleOwner(state.modules, 0) }, 'module'),
      false,
      'doesHostBindingMatch must reject legacy incomplete owner pin'
    );
    const snapLegacy = await ad.readTargetSnapshot({ targetKind: 'module_lorebook', moduleIndex: 0 }, { requestBinding: legacyRb });
    assert.equal(snapLegacy.ok, false);
    assert.equal(snapLegacy.code, 'TARGET_CHANGED', 'readTargetSnapshot must reject legacy pin without upgrading it from replacement module');
    const loreLegacy = await ad._loadLorebookForPreview('module', { action: 'update_lorebook', scope: 'module', loreIndex: 0 }, { targetKind: 'module_lorebook', moduleIndex: 0 }, legacyRb);
    assert.equal(loreLegacy.ok, false);
    assert.equal(loreLegacy.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 27c) M1: Focused & open ID-bearing modules swap positions without false binding rejection, and validateRequestBinding honors requested moduleIndex
  {
    const { state, app, ad } = makeHost();
    const requestBinding = { moduleIndex: 0, moduleId: 'MOD_A', openModuleIndex: 1, openModuleId: 'MOD_B' };
    // Swap A and B: live modules are now [MOD_B (idx 0), MOD_A (idx 1)]!
    state.modules.reverse();

    assert.equal(
      ad.doesHostBindingMatch(requestBinding, { moduleIndex: 1, moduleId: 'MOD_A' }, 'module'),
      true,
      'focused MOD_A relocated from index 0 to index 1 must still match'
    );
    assert.equal(
      ad.doesHostBindingMatch(requestBinding, { moduleIndex: 0, moduleId: 'MOD_B' }, 'module', { moduleIndex: 1 }),
      true,
      'explicitly requested open MOD_B (orig index 1) relocated to index 0 must still match'
    );
    assert.equal(
      ad.doesHostBindingMatch(requestBinding, { moduleIndex: 1, moduleId: 'MOD_A' }, 'module', { moduleIndex: 1 }),
      false,
      'requesting open MOD_B (orig index 1) must reject actual MOD_A even though MOD_A now sits at index 1'
    );

    // End-to-end previewProposal on open MOD_B (orig index 1) after A & B swapped
    const pB = { action: 'update_lorebook', scope: 'module', loreIndex: 0, edits: [{ before: 'LORE_B', after: 'LORE_B_SWAPPED' }] };
    const prB = await ad.previewProposal(pB, { targetKind: 'module_lorebook', moduleIndex: 1 }, { requestBinding });
    assert.equal(prB.ok, true, `previewProposal for swapped open MOD_B failed: ${prB.error}`);
    assert.equal(prB.hostBinding.moduleId, 'MOD_B');
    assert.equal(prB.hostBinding.moduleIndex, 0);

    // Focused MOD_A deleted while open MOD_B still exists -> preview targeting open MOD_B (index 1) must pass validateRequestBinding!
    state.modules.splice(1, 1); // delete MOD_A
    const prBOnly = await ad.previewProposal(pB, { targetKind: 'module_lorebook', moduleIndex: 1 }, { requestBinding });
    assert.equal(prBOnly.ok, true, `previewProposal targeting open MOD_B should pass even if focused MOD_A was deleted: ${prBOnly.error}`);
    await app.destroy();
  }

  // 27d) M2: Nested-object & array-of-objects insert uniqueness avoids quadratic scans and preserves soundness
  {
    const beforeNested = [{}];
    const afterNested = [
      ...beforeNested,
      ...Array.from({ length: 10000 }, (_, i) => ({ text: 'same', metadata: { sequence: i } })),
    ];
    const t0 = performance.now();
    const opsNested = diffValues(beforeNested, afterNested);
    const msNested = performance.now() - t0;
    assert.equal(opsNested.length, 10000);
    assert.ok(opsNested.every(op => op.exactUniqueAtInsert !== false), 'distinct nested metadata.sequence inserts must remain unique');
    assert.ok(msNested < 400, `10,000 nested-object inserts must run O(N) (<400ms), took ${msNested.toFixed(1)}ms`);

    const beforeArr = [];
    const afterArr = Array.from({ length: 10000 }, (_, i) => [{ sequence: i }]);
    const t1 = performance.now();
    const opsArr = diffValues(beforeArr, afterArr);
    const msArr = performance.now() - t1;
    assert.equal(opsArr.length, 10000);
    assert.ok(opsArr.every(op => op.exactUniqueAtInsert !== false), 'distinct array-of-objects inserts must remain unique');
    assert.ok(msArr < 400, `10,000 array-of-objects inserts must run O(N) (<400ms), took ${msArr.toFixed(1)}ms`);

    // Superset collision inside nested object must still be caught soundly
    const beforeSup = [
      { text: 'same', metadata: { sequence: 0, extra: true } },
      ...Array.from({ length: 100 }, (_, i) => ({ text: 'same', metadata: { sequence: i + 1 } })),
    ];
    const afterSup = [...beforeSup, { text: 'same', metadata: { sequence: 0 } }];
    const opsSup = diffValues(beforeSup, afterSup);
    assert.equal(opsSup.length, 1);
    assert.equal(opsSup[0].exactUniqueAtInsert, false, 'nested subset insert matching existing superset must set exactUniqueAtInsert: false');

    // Pathological >512-way identical-prefix collisions must stay fast and conservatively mark exactUniqueAtInsert: false
    const makeDeep = (i) => ({ a: { b: { c: { d: { e: { f: { g: { h: { leaf: i } } } } } } } } });
    const beforePatho = [{}];
    const afterPatho = [...beforePatho, ...Array.from({ length: 600 }, (_, i) => makeDeep(i))];
    const t2 = performance.now();
    const opsPatho = diffValues(beforePatho, afterPatho);
    const msPatho = performance.now() - t2;
    assert.equal(opsPatho.length, 600);
    assert.ok(opsPatho.every(op => op.exactUniqueAtInsert === false), 'pathological >512 deep collisions must conservatively set exactUniqueAtInsert: false');
    assert.ok(msPatho < 400, `pathological deep collision budget must prevent quadratic blowup (<400ms), took ${msPatho.toFixed(1)}ms`);
  }

  // 27e) M3: Mixed-success Undo distinguishes fullyRevertedIds vs partiallyRevertedIds, and undoProposalItem / syncAppliedCards preserve unresolved card state
  {
    const { app, ad } = makeHost();
    const recMixed = { id: 'u_mixed', label: '혼합 변경', changes: [] };
    const recFull = { id: 'u_full', label: '완전 변경', changes: [] };
    ad.undoStack = [recMixed, recFull];
    ad._revertRecord = async (rec) => {
      if (rec.id === 'u_mixed') return { reverted: 1, conflicts: [{ path: 'folderId', reason: 'changed' }] };
      return { reverted: 2, conflicts: [] };
    };
    const itemMixed = { proposal: { title: '혼합' }, preview: { ok: true, label: '혼합', target: { targetKind: 'general' } }, applied: true, partialApplied: false, undoId: 'u_mixed', statusMessage: '적용됨' };
    const itemFull = { proposal: { title: '완전' }, preview: { ok: true, label: '완전', target: { targetKind: 'general' } }, applied: true, partialApplied: false, undoId: 'u_full', statusMessage: '적용됨' };
    const itemMissing = { proposal: { title: '사라짐' }, preview: { ok: true, label: '사라짐', target: { targetKind: 'general' } }, applied: true, partialApplied: false, undoId: 'u_missing', statusMessage: '적용됨' };
    app.messages = [{ role: 'assistant', proposals: [itemMixed, itemFull, itemMissing] }];

    // 1) undoProposalItem on mixed-success record MUST NOT clear to clean unapplied state!
    await app.undoProposalItem(itemMixed);
    assert.equal(itemMixed.undoId, null);
    assert.equal(itemMixed.applied, false);
    assert.equal(itemMixed.partialApplied, true, 'mixed-success Undo must mark card unresolved (partialApplied: true)');
    assert.match(itemMixed.statusMessage, /일부만 되돌림/);

    // Ordinary applied card whose record vanished without confirmation MUST NOT falsely become unapplied
    assert.equal(itemMissing.applied, true, 'missing undo record without confirmation must preserve applied: true');
    assert.match(itemMissing.statusMessage, /기록 없음/);

    // 2) Full clean Undo (conflicts: []) cleanly clears card back to unapplied
    await app.undoProposalItem(itemFull);
    assert.equal(itemFull.applied, false);
    assert.equal(itemFull.partialApplied, false);
    assert.match(itemFull.statusMessage, /되돌림 완료/);
    await app.destroy();
  }

  // 27f) M4: HypaV3 add rebaseLive refuses incompatible live memory containers (object summaries OR array hypaV3Data) without overwriting
  for (const corruptMode of ['objectSummaries', 'arrayRoot']) {
    const { state, api, app, ad } = makeHost();
    const p = { action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'NEW_SUMMARY' };
    const pr = await ad.previewProposal(p, { targetKind: 'general' });
    assert.equal(pr.ok, true);

    // Mutate live chat to incompatible container before commit
    if (corruptMode === 'objectSummaries') {
      state.chars[0].chats[0].hypaV3Data.summaries = { v2Legacy: 'DO_NOT_WIPE' };
    } else {
      state.chars[0].chats[0].hypaV3Data = ['ARRAY_ROOT_DO_NOT_WIPE'];
    }
    await assert.rejects(
      () => ad.applyProposal(p, pr.target, { hostBinding: pr.hostBinding }),
      (err) => err?.code === 'TARGET_CHANGED',
      `${corruptMode}: incompatible live hypaV3Data must reject with TARGET_CHANGED`
    );
    if (corruptMode === 'objectSummaries') {
      assert.deepEqual(state.chars[0].chats[0].hypaV3Data.summaries, { v2Legacy: 'DO_NOT_WIPE' });
    } else {
      assert.deepEqual(state.chars[0].chats[0].hypaV3Data, ['ARRAY_ROOT_DO_NOT_WIPE']);
    }
    await app.destroy();
  }
});

test('28) Review #24: truncated structural-index soundness, legacy absent ID-less pins, relocated staged source binding, and open-only staged plan scope', async () => {
  const makeHost = (modules = []) => {
    const state = {
      chars: [{
        chaId: 'c1',
        name: 'Char1',
        desc: 'desc',
        firstMessage: 'hi',
        globalLore: [],
        customscript: [],
        chatPage: 0,
        chats: [{ id: 'ch1', name: 'Chat 1', note: '', message: [], hypaV3Data: { summaries: [], metrics: {} } }],
      }],
      selectedChar: 0,
      selectedChat: 0,
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [] }),
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      getCharacter: async () => structuredClone(state.chars[state.selectedChar]),
      getCharacterFromIndex: async (i) => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async (c) => { state.chars[state.selectedChar] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getCharacterIndex: async () => state.selectedChar,
      getChatIndex: async () => state.selectedChat,
      getChatFromIndex: async (ci, ch) => (state.chars[ci]?.chats[ch] ? structuredClone(state.chars[ci].chats[ch]) : null),
      setChatToIndex: async (ci, ch, chat) => { state.chars[ci].chats[ch] = structuredClone(chat); },
      pluginStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.askConfirm = async () => true;
    return { state, api, ad: app.adapter, app };
  };

  // 28a & 28b) H1: A superset element with 63 preceding properties (truncating `text` past
  // MAX_STRUCT_INDEX_TOKENS=64) MUST still be detected as matching inserted `{ text: 'X' }`
  // (`exactUniqueAtInsert === false`), and Undo MUST preserve `original` if `{ text: 'X' }` was deleted!
  {
    const original = {
      ...Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`k${i}`, i])),
      text: 'X',
    };
    const before = [original];
    const after = [
      original,
      ...Array.from({ length: 63 }, (_, i) => ({ text: String(i) })),
      { text: 'X' },
    ];
    const ops = diffValues(before, after);
    const xInsertOp = ops.find((op) => op.op === 'insert' && op.value && op.value.text === 'X');
    assert.ok(xInsertOp, '28a: insert op for { text: "X" } must exist');
    assert.equal(
      xInsertOp.exactUniqueAtInsert,
      false,
      '28a: truncated 64-key superset MUST NOT disappear from insert uniqueness detection'
    );

    // 28b: Manually delete inserted `{ text: 'X' }` leaving only `original` + 63 others -> Undo MUST preserve `original`!
    const liveAfterManualDelete = structuredClone(after.slice(0, -1)); // [original, ...63 others]
    const undoRes = revertOps(liveAfterManualDelete, [xInsertOp]);
    assert.equal(undoRes.reverted, 0, '28b: Undo must refuse to delete pre-existing superset original');
    assert.ok(undoRes.conflicts.length >= 1, '28b: Undo must record a conflict');
    assert.equal(
      undoRes.value.some((el) => el && el.k0 === 0 && el.k62 === 62 && el.text === 'X'),
      true,
      '28b: original 64-key superset element must be preserved intact'
    );
  }

  // 28c) H2: Persisted legacy `{ moduleIndex: 0, moduleId: null }` binding MUST reject replacement module,
  // while a normal first-time genuinely unbound target selection still works cleanly.
  {
    const modA = { name: 'ModA', namespace: 'nsA', description: 'orig', lorebook: [{ key: 'k', content: 'old', comment: 'c' }], regex: [], trigger: [], assets: [] };
    const modB = { name: 'ModB', namespace: 'nsB', description: 'replacement', lorebook: [{ key: 'k', content: 'old', comment: 'c' }], regex: [], trigger: [], assets: [] };
    const { state, ad, app } = makeHost([modB]);

    // Legacy persisted proposal with `{ moduleIndex: 0, moduleId: null }` (no V2 owner pin!)
    const legacyProposal = { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'HIJACKED' };
    const legacyHostBinding = { moduleIndex: 0, moduleId: null };
    await assert.rejects(
      () => ad.applyProposal(legacyProposal, { targetKind: 'module_lorebook', moduleIndex: 0 }, { hostBinding: legacyHostBinding }),
      (err) => err?.code === 'TARGET_CHANGED',
      '28c: persisted legacy { moduleIndex: 0, moduleId: null } binding must fail closed with TARGET_CHANGED'
    );
    assert.equal(state.modules[0].lorebook[0].content, 'old', '28c: replacement module must NOT be overwritten');

    // Legacy binding on validateRequestBinding and previewProposal also fails closed
    const vReq = await ad.validateRequestBinding({ moduleIndex: 0, moduleId: null }, 'module', '검증');
    assert.equal(vReq.ok, false);
    assert.equal(vReq.code, 'TARGET_CHANGED');

    // Normal first-time genuinely unbound selection (character-only requestBinding, no module binding) still works!
    const freshPreview = await ad.previewProposal(
      { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'LEGIT' },
      { targetKind: 'general' },
      { requestBinding: { charIndex: 0, charId: 'c1' } }
    );
    assert.equal(freshPreview.ok, true, '28c: genuinely unbound first-time module target must still preview cleanly');
    assert.equal(freshPreview.hostBinding.pinnedModuleOwner.pinVersion, 2);
    await ad.applyProposal(
      { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'LEGIT' },
      freshPreview.target,
      { hostBinding: freshPreview.hostBinding }
    );
    assert.equal(state.modules[0].lorebook[0].content, 'LEGIT');
    await app.destroy();
  }

  // 28d) H2: Malformed supplied pins and missing actual owner pins fail closed
  {
    const modA = { name: 'ModA', namespace: 'nsA', description: 'a', lorebook: [], regex: [], trigger: [], assets: [] };
    const { state, ad, app } = makeHost([modA]);
    const validPin = ad.buildPinnedModuleOwner(state.modules, 0);

    for (const badPin of [null, undefined, 'bad', 123, {}, { ...validPin, pinVersion: 1 }, { ...validPin, assetsHash: undefined }]) {
      const res = ad.verifyPinnedModuleOwnerAt(state.modules, 0, badPin, '적용');
      assert.equal(res.ok, false, `28d: verifyPinnedModuleOwnerAt must fail closed on malformed pin ${JSON.stringify(badPin)}`);
    }

    assert.equal(
      ad.doesHostBindingMatch(
        { moduleIndex: 0, moduleId: null, pinnedModuleOwner: validPin },
        { moduleIndex: 0, moduleId: null },
        'module'
      ),
      false,
      '28d: missing actual owner pin must fail closed when comparing against an expected ID-less owner'
    );
    assert.equal(
      ad.doesHostBindingMatch(
        { moduleIndex: 0, moduleId: null },
        { moduleIndex: 0, moduleId: null, pinnedModuleOwner: validPin },
        'module'
      ),
      false,
      '28d: legacy absent expected owner pin must fail closed in doesHostBindingMatch'
    );
    await app.destroy();
  }

  // 28e) H3: Relocated concrete staged source A (`{ moduleIndex: 1, moduleId: 'A' }`) MUST NOT match
  // live module B (`{ moduleIndex: 0, moduleId: 'B' }`) even when original `{ moduleIndex: 0 }` is supplied!
  {
    const modB = { id: 'B', name: 'ModB', namespace: 'nsB', description: 'SAME_TEXT', lorebook: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'SAME_LUA' }] }], assets: [] };
    const modA = { id: 'A', name: 'ModA', namespace: 'nsA', description: 'SAME_TEXT', lorebook: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'SAME_LUA' }] }], assets: [] };
    const { state, ad, app } = makeHost([modB, modA]);

    assert.equal(
      ad.doesHostBindingMatch(
        { moduleIndex: 1, moduleId: 'A' },
        { moduleIndex: 0, moduleId: 'B' },
        'module',
        { moduleIndex: 0 }
      ),
      false,
      '28e: concrete resolved source binding A at index 1 must NOT match B at index 0 via stale moduleIndex: 0'
    );
    assert.equal(
      ad.doesHostBindingMatch(
        { moduleIndex: 1, moduleId: 'A' },
        { moduleIndex: 0, moduleId: 'A' },
        'module',
        { moduleIndex: 0 }
      ),
      true,
      '28e: concrete resolved source binding A still matches A after relocating back to index 0'
    );

    // End-to-end `_checkExpectedChunkSource` guard with identical text in A and B
    const snapB = await ad.readTargetSnapshot({ targetKind: 'module_lua', moduleIndex: 0 });
    assert.equal(snapB.ok, true);
    const err = ad._checkExpectedChunkSource(
      {
        sourceScope: 'module',
        sourceModuleIndex: 0,
        sourceHostBinding: { moduleIndex: 1, moduleId: 'A' },
      },
      snapB,
      { targetKind: 'module_lua', moduleIndex: 0 },
      '모듈 Lua'
    );
    assert.ok(err && err.code === 'TARGET_CHANGED', '28e: _checkExpectedChunkSource must reject B against relocated source A');
    await app.destroy();
  }

  // 28f) M1: Open-only module-context staged plan (`target: { kind: 'current' }` with `targetKind: 'module_lua'`
  // and ONLY `openPinnedModuleOwner` in requestBinding) MUST validate its open owner before preparation!
  {
    const modOrig = { name: 'OpenMod', namespace: 'ns', description: 'orig', lorebook: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'return 1' }] }], assets: [] };
    const modReplaced = { name: 'OpenMod', namespace: 'ns', description: 'REPLACED', lorebook: [], regex: [], trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'return 2' }] }], assets: [] };
    const { state, ad, app } = makeHost([modOrig]);
    const openPin = ad.buildPinnedModuleOwner(state.modules, 0);

    // Replace the ID-less open module BEFORE staged preparation runs
    state.modules[0] = modReplaced;

    let llmCalled = false;
    const res = await runStagedPipeline({
      plan: {
        mode: 'chunked_rewrite',
        goal: '모듈 Lua 분할 개편',
        target: { kind: 'current' },
        step2Tasks: [],
        step3Estimate: 1,
      },
      adapter: ad,
      callModel: async () => { llmCalled = true; return '<<<CHUNK>>>\nreturn 3\n<<<END_CHUNK>>>'; },
      pinnedCtx: {
        targetKind: 'module_lua',
        moduleIndex: 0,
        requestBinding: {
          charIndex: 0,
          charId: 'c1',
          openModuleIndex: 0,
          openPinnedModuleOwner: openPin,
        },
        fieldsShownFull: [],
        greetingsShownFull: [],
        itemsShownFull: [],
      },
      userInput: '이 모듈 Lua 개편해줘',
    });
    assert.equal(llmCalled, false, '28f: staged pipeline must abort BEFORE any LLM step when open module owner changed');
    assert.equal(res.pipeline?.cancelled, true, '28f: open-only module_lua staged plan must be cancelled on owner replacement');
    await app.destroy();
  }
});

test('29) Review #25: legacy item pins, legacy read bindings, HypaV3 Map guard, open-module lore pins, relocated staged Lua, and agent-loop open-module preflight', async () => {
  const makeHost = (modules = []) => {
    const state = {
      chars: [{
        chaId: 'c1',
        name: 'Char1',
        desc: 'desc',
        firstMessage: 'hi',
        globalLore: [],
        customscript: [],
        chatPage: 0,
        chats: [{ id: 'ch1', name: 'Chat 1', note: '', message: [], hypaV3Data: { summaries: [], metrics: {} } }],
      }],
      selectedChar: 0,
      selectedChat: 0,
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [] }),
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      getCharacter: async () => structuredClone(state.chars[state.selectedChar]),
      getCharacterFromIndex: async (i) => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async (c) => { state.chars[state.selectedChar] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getCharacterIndex: async () => state.selectedChar,
      getChatIndex: async () => state.selectedChat,
      getChatFromIndex: async (ci, ch) => (state.chars[ci]?.chats[ch] ? structuredClone(state.chars[ci].chats[ch]) : null),
      setChatToIndex: async (ci, ch, chat) => { state.chars[ci].chats[ch] = structuredClone(chat); },
      pluginStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.askConfirm = async () => true;
    return { state, api, ad: app.adapter, app };
  };

  const mkMod = (name, id) => ({
    name,
    ...(id ? { id } : {}),
    namespace: 'ns',
    description: `${name} desc`,
    lorebook: [{ key: 'k', content: `${name} lore`, comment: 'c' }],
    regex: [{ comment: 'reg', in: 'x', out: `${name} regex`, type: 'editdisplay' }],
    trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: 'return 1' }] }],
    assets: [['file', 'path', 'jpg']],
  });

  // 29a) H1: Legacy ID-less regex and Lua item pins (without pinnedModuleOwner/pinnedModuleLua)
  // MUST NOT authorize ID-less or ID-bearing replacement modules.
  for (const kind of ['regex', 'lua']) {
    for (const replacementMode of ['idless', 'id-bearing']) {
      const { state, ad, app } = makeHost([mkMod('Alpha')]);
      const rb = { charIndex: 0, charId: 'c1' };
      const batch = await executeReadToolBatch(
        ad,
        [{ tool: 'read_item', args: { kind, scope: 'module', moduleIndex: 0, ...(kind === 'regex' ? { regexIndex: 0 } : {}) } }],
        { requestBinding: rb }
      );
      const legacyPins = structuredClone(batch.itemReadPins);
      for (const item of legacyPins) {
        delete item.pinnedModuleOwner;
        delete item.pinnedModuleLua;
      }

      if (replacementMode === 'idless') {
        state.modules[0].description = 'REPLACEMENT_DESC';
        state.modules[0].assets = [['different', 'path', 'jpg']];
      } else {
        state.modules[0] = {
          ...mkMod('Alpha', 'mod-replacement-id'),
          description: 'REPLACEMENT_ID_DESC',
        };
      }

      const prop = kind === 'regex'
        ? { action: 'upsert_regex', scope: 'module', moduleIndex: 0, regexIndex: 0, in: 'x', out: 'HIJACKED', type: 'editdisplay', comment: 'reg' }
        : { action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'return 1', after: 'return 999' }] };
      const target = { targetKind: 'general', requestBinding: rb, strictEntryBoundLore: true, itemsShownFull: batch.itemsShownFull };
      const pre = await ad.previewProposal(prop, target, { requestBinding: rb, readItemPins: legacyPins });
      assert.equal(pre.ok, false, `29a (${kind}/${replacementMode}): legacy item pin without owner fingerprint must be rejected`);
      assert.equal(pre.code, 'TARGET_CHANGED', `29a (${kind}/${replacementMode}): must fail with TARGET_CHANGED`);
      if (kind === 'regex') {
        assert.equal(state.modules[0].regex[0].out, 'Alpha regex', `29a (${kind}/${replacementMode}): replacement regex must remain untouched`);
      } else {
        assert.equal(state.modules[0].trigger[0].effect[0].code, 'return 1', `29a (${kind}/${replacementMode}): replacement Lua must remain untouched`);
      }
      await app.destroy();
    }
  }

  // 29b) H2: Legacy focused/open ID-less read bindings (`{ moduleIndex: 0, moduleId: null }` and
  // `{ openModuleIndex: 0, openModuleId: null }`) MUST infer `'module'` scope, reject in
  // executeReadTool (read_item/search_workspace/audit_workspace), and abort runAgentLoop BEFORE
  // returning replacement content or invoking a second model call.
  for (const rb of [{ moduleIndex: 0, moduleId: null }, { openModuleIndex: 0, openModuleId: null }]) {
    const { ad, app } = makeHost([mkMod('Replacement')]);
    const readCall = { tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } };
    const searchCall = { tool: 'search_workspace', args: { scope: 'module', query: 'Replacement' } };
    const auditCall = { tool: 'audit_workspace', args: { scope: 'module' } };

    assert.equal(inferReadToolBindingScope([readCall], rb), 'module', `29b: legacy binding ${JSON.stringify(rb)} must infer module scope for read_item`);
    assert.equal(inferReadToolBindingScope([searchCall], rb), 'module', `29b: legacy binding ${JSON.stringify(rb)} must infer module scope for search_workspace`);
    assert.equal(inferReadToolBindingScope([auditCall], rb), 'module', `29b: legacy binding ${JSON.stringify(rb)} must infer module scope for audit_workspace`);

    await assert.rejects(
      () => executeReadTool(ad, readCall, { requestBinding: rb }),
      (err) => err && err.code === 'TARGET_CHANGED',
      `29b: read_item must reject legacy binding ${JSON.stringify(rb)} with TARGET_CHANGED`
    );

    await assert.rejects(
      () => executeReadTool(ad, searchCall, { requestBinding: rb }),
      (err) => err && err.code === 'TARGET_CHANGED',
      `29b: search_workspace(module) must reject legacy binding ${JSON.stringify(rb)} with TARGET_CHANGED`
    );

    await assert.rejects(
      () => executeReadTool(ad, auditCall, { requestBinding: rb }),
      (err) => err && err.code === 'TARGET_CHANGED',
      `29b: audit_workspace(module) must reject legacy binding ${JSON.stringify(rb)} with TARGET_CHANGED`
    );

    let modelCalls = 0;
    let leakedReplacement = false;
    await assert.rejects(
      () => runAgentLoop({
        adapter: ad,
        initialMessages: [{ role: 'user', content: 'read module lore' }],
        pinnedCtx: { targetKind: 'general', requestBinding: rb },
        maxCalls: 2,
        callModel: async (_api, messages) => {
          modelCalls++;
          if (modelCalls === 1) {
            return '```risuhelper-tool\n' + JSON.stringify([readCall]) + '\n```';
          }
          leakedReplacement = JSON.stringify(messages).includes('Replacement lore');
          return 'done';
        },
      }),
      (err) => err && err.code === 'TARGET_CHANGED',
      `29b: runAgentLoop must abort with TARGET_CHANGED on legacy binding ${JSON.stringify(rb)}`
    );
    assert.equal(modelCalls, 1, '29b: runAgentLoop must NOT invoke a second model call after legacy module binding rejection');
    assert.equal(leakedReplacement, false, '29b: replacement module content must never reach the model');
    await app.destroy();
  }

  // 29c) H3: HypaV3 `Map` rejection MUST preserve original `Map` data during BOTH ordinary planning
  // (`previewProposal`) AND live rebasing (`applyProposal`).
  {
    const { state, ad, app } = makeHost([]);
    const prop = { action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'new summary' };

    // Part 1: planning phase sees Map -> rejects & preserves Map intact
    state.chars[0].chats[0].hypaV3Data = new Map([['existing', 42]]);
    await assert.rejects(
      () => ad.previewProposal(prop, { targetKind: 'general' }),
      (err) => err && err.code === 'TARGET_CHANGED',
      '29c (plan): HypaV3 Map container must be rejected with TARGET_CHANGED during planning'
    );
    assert.ok(state.chars[0].chats[0].hypaV3Data instanceof Map, '29c (plan): original Map must be preserved');
    assert.equal(state.chars[0].chats[0].hypaV3Data.get('existing'), 42, '29c (plan): Map entry must remain intact');

    // Part 2: valid plain object during planning, replaced with Map before live rebasing -> rejects & preserves Map intact
    state.chars[0].chats[0].hypaV3Data = { summaries: [], metrics: {} };
    const preOk = await ad.previewProposal(prop, { targetKind: 'general' });
    assert.equal(preOk.ok, true, '29c (rebase): valid plain HypaV3 object should preview cleanly');

    const origCommit = ad._commitChat.bind(ad);
    ad._commitChat = async (...args) => {
      state.chars[0].chats[0].hypaV3Data = new Map([['existing', 42]]);
      return origCommit(...args);
    };
    await assert.rejects(
      () => ad.applyProposal(prop, { targetKind: 'general' }, { hostBinding: preOk.hostBinding }),
      (err) => err && err.code === 'TARGET_CHANGED',
      '29c (rebase): HypaV3 Map introduced before live rebase must fail with TARGET_CHANGED'
    );
    assert.ok(state.chars[0].chats[0].hypaV3Data instanceof Map, '29c (rebase): live Map must be preserved');
    assert.equal(state.chars[0].chats[0].hypaV3Data.get('existing'), 42, '29c (rebase): live Map entry must remain intact');
    await app.destroy();
  }

  // 29d) M1: Fresh free-talk ID-less open-module lorebook & regex previews via actual
  // `gatherExtraContext()` output MUST succeed (V2 pinnedModuleOwner attached to initial pins).
  {
    const { ad, app } = makeHost([mkMod('Alpha')]);
    const loreCtx = {
      freeTalk: true,
      targetKind: 'general',
      moduleDomHints: { tab: 'lorebook', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'c' }], textPreview: 'Alpha lore' },
    };
    const extraLore = await app.gatherExtraContext(loreCtx, 'edit module lorebook');
    const rbLore = { charIndex: 0, charId: 'c1', ...extraLore.openModuleBinding };
    assert.ok(extraLore.initialReadLorePins?.[0]?.pinnedModuleOwner, '29d: open-module lore pin must include V2 pinnedModuleOwner');
    const lorePre = await ad.previewProposal(
      { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, content: 'Updated lore' },
      { ...loreCtx, itemsShownFull: extraLore.itemsShownFull, requestBinding: rbLore },
      { requestBinding: rbLore, readLorePins: extraLore.initialReadLorePins }
    );
    assert.equal(lorePre.ok, true, `29d: fresh free-talk ID-less open-module lorebook preview must succeed (got: ${lorePre.error})`);

    const regexCtx = {
      freeTalk: true,
      targetKind: 'general',
      moduleDomHints: { tab: 'regex', openIdx: 0, totalIdxCount: 1, items: [{ idx: 0, title: 'reg' }], textPreview: 'Alpha regex' },
    };
    const extraRegex = await app.gatherExtraContext(regexCtx, 'edit module regex');
    const rbRegex = { charIndex: 0, charId: 'c1', ...extraRegex.openModuleBinding };
    assert.ok(
      extraRegex.initialReadItemPins?.some(p => p.kind === 'regex' && p.scope === 'module' && p.pinnedModuleOwner),
      '29d: open-module regex pins must include V2 pinnedModuleOwner'
    );
    const regexPre = await ad.previewProposal(
      { action: 'upsert_regex', scope: 'module', moduleIndex: 0, regexIndex: 0, in: 'x', out: 'Updated regex', type: 'editdisplay', comment: 'reg' },
      { ...regexCtx, itemsShownFull: extraRegex.itemsShownFull, requestBinding: rbRegex },
      { requestBinding: rbRegex, readItemPins: extraRegex.initialReadItemPins }
    );
    assert.equal(regexPre.ok, true, `29d: fresh free-talk ID-less open-module regex preview must succeed (got: ${regexPre.error})`);
    await app.destroy();
  }

  // 29e) M2: Staged Lua rewrite MUST survive valid ID-based focused/open module relocation
  // (`[A, B]` -> `[B, A]` before prep, AND `[B, A]` -> `[A, B]` mid-rewrite), while still
  // aborting when A is actually replaced by C!
  for (const scenario of ['relocated', 'relocated-then-moved-back', 'replaced']) {
    const { state, ad, app } = makeHost([mkMod('B', 'B'), mkMod('A', 'A')]);
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    const res = await runStagedPipeline({
      plan: { mode: 'chunked_rewrite', goal: 'lua refactor', target: { kind: 'current' }, step2Tasks: [], step3Estimate: 1 },
      adapter: ad,
      callModel: async () => {
        if (scenario === 'relocated-then-moved-back') state.modules.reverse();
        if (scenario === 'replaced') state.modules[1] = mkMod('C', 'C');
        return '<<<CHUNK>>>\nreturn 2\n<<<END_CHUNK>>>';
      },
      pinnedCtx: { targetKind: 'module_lua', moduleIndex: 0, requestBinding: rb },
    });
    if (scenario === 'replaced') {
      assert.equal(res.previewedProposals.length, 0, '29e (replaced): must not emit proposal when A is replaced by C');
      assert.ok(res.pipeline?.abortedError, '29e (replaced): must abort with error');
    } else {
      assert.equal(res.pipeline?.abortedError || null, null, `29e (${scenario}): valid ID relocation must not abort (got: ${res.pipeline?.abortedError})`);
      assert.equal(res.previewedProposals.length, 1, `29e (${scenario}): must emit 1 proposal`);
      assert.equal(res.previewedProposals[0].preview.ok, true, `29e (${scenario}): preview must succeed (got: ${res.previewedProposals[0].preview.error})`);
      assert.equal(res.previewedProposals[0].preview.hostBinding?.moduleId, 'A', `29e (${scenario}): preview hostBinding must remain bound to module A`);
      // Verify original multi-context requestBinding was preserved untouched
      assert.equal(rb.openModuleId, 'B', `29e (${scenario}): original requestBinding must stay intact`);
    }
    await app.destroy();
  }

  // 29f) M3: Explicit open-module read in `runAgentLoop()` & `continueAgentLoop()` MUST survive
  // deletion of an unrelated focused module A, while multi-owner batches targeting BOTH deleted A
  // and valid open B MUST fail closed with `TARGET_CHANGED`.
  {
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    // Focused A deleted, replaced by C at index 0; open B remains valid at index 1!
    const { ad, app } = makeHost([mkMod('C', 'C'), mkMod('B', 'B')]);
    const openRead = { tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0 } };
    const focusRead = { tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } };

    assert.deepEqual(
      inferReadToolBindingChecks([openRead], rb),
      [{ scope: 'module', moduleIndex: 1 }],
      '29f: single open-module read must validate only moduleIndex 1'
    );
    assert.deepEqual(
      inferReadToolBindingChecks([focusRead, openRead], rb),
      [{ scope: 'module', moduleIndex: 0 }, { scope: 'module', moduleIndex: 1 }],
      '29f: multi-owner batch must validate both moduleIndex 0 and moduleIndex 1'
    );

    let loopCalls = 0;
    let sawBLore = false;
    const okRes = await runAgentLoop({
      adapter: ad,
      initialMessages: [{ role: 'user', content: 'read open module B lore' }],
      pinnedCtx: { targetKind: 'general', requestBinding: rb },
      maxCalls: 2,
      callModel: async (_api, messages) => {
        loopCalls++;
        if (loopCalls === 1) return '```risuhelper-tool\n' + JSON.stringify([openRead]) + '\n```';
        sawBLore = JSON.stringify(messages).includes('B lore');
        return 'read B successfully';
      },
    });
    assert.equal(loopCalls, 2, '29f: explicit open-module read must survive deletion of unrelated focused module A');
    assert.equal(sawBLore, true, '29f: open module B lorebook content must be delivered to model');
    assert.equal(okRes.readLorePins?.length, 1, '29f: open module B lore pin should be recorded');

    // Continuation path with pending explicit open-module read must also survive deleted focused A
    // (supplying `continuation.pinnedCtx`, `continuation.callsUsed`, and `extraCalls` as consumed by `continueAgentLoop`).
    const contRes = await continueAgentLoop({
      adapter: ad,
      continuation: {
        messages: [{ role: 'user', content: 'continue reading B' }],
        pendingToolCalls: [openRead],
        lastRawReply: '```risuhelper-tool\n' + JSON.stringify([openRead]) + '\n```',
        callsUsed: 1,
        pinnedCtx: { targetKind: 'general', requestBinding: rb },
      },
      extraCalls: 1,
      callModel: async (_api, messages) => {
        assert.ok(JSON.stringify(messages).includes('B lore'), '29f (continue): must read B lore');
        return 'continued ok';
      },
    });
    assert.equal(contRes.readLorePins?.length, 1, '29f (continue): continuation open-module read must succeed');

    // Mixed-owner continuation batch including deleted focused A must abort BEFORE model call
    let contMixedCalls = 0;
    await assert.rejects(
      () => continueAgentLoop({
        adapter: ad,
        continuation: {
          messages: [{ role: 'user', content: 'continue reading A and B' }],
          pendingToolCalls: [openRead, focusRead],
          lastRawReply: '```risuhelper-tool\n' + JSON.stringify([openRead, focusRead]) + '\n```',
          callsUsed: 1,
          pinnedCtx: { targetKind: 'general', requestBinding: rb },
        },
        extraCalls: 1,
        callModel: async () => { contMixedCalls++; return 'should not run'; },
      }),
      (err) => err && err.code === 'TARGET_CHANGED',
      '29f (continue mixed): continuation batch including deleted A must abort with TARGET_CHANGED'
    );
    assert.equal(contMixedCalls, 0, '29f (continue mixed): must abort before invoking model');

    // Multi-owner batch touching BOTH deleted focused A (0) and valid open B (1) MUST abort with TARGET_CHANGED
    await assert.rejects(
      () => runAgentLoop({
        adapter: ad,
        initialMessages: [{ role: 'user', content: 'read both A and B' }],
        pinnedCtx: { targetKind: 'general', requestBinding: rb },
        maxCalls: 2,
        callModel: async () => '```risuhelper-tool\n' + JSON.stringify([openRead, focusRead]) + '\n```',
      }),
      (err) => err && err.code === 'TARGET_CHANGED',
      '29f (multi-owner batch): batch including deleted focused A must abort with TARGET_CHANGED'
    );

    // Planned-pipeline preflight targeting explicit open module B (1) must survive deleted focused A (0)
    let pipeCalls = 0;
    const pipeLoopRes = await runAgentLoop({
      adapter: ad,
      initialMessages: [{ role: 'user', content: 'rewrite open module B lua' }],
      pinnedCtx: { targetKind: 'module_lua', moduleIndex: 0, requestBinding: rb },
      maxCalls: 3,
      enablePipeline: true,
      callModel: async () => {
        pipeCalls++;
        if (pipeCalls === 1) {
          return '```risuhelper-plan\n' + JSON.stringify({
            mode: 'chunked_rewrite',
            goal: 'rewrite B lua',
            target: { kind: 'lua', scope: 'module', moduleIndex: 1 },
            step2Tasks: [],
            step3Estimate: 1,
          }) + '\n```';
        }
        return '<<<CHUNK>>>\nreturn 42\n<<<END_CHUNK>>>';
      },
    });
    assert.equal(pipeLoopRes.pipeline?.cancelled, false, '29f (plan): explicit open-module plan must survive deleted focused A');
    assert.equal(pipeLoopRes.previewedProposals?.[0]?.preview?.ok, true, '29f (plan): open-module B staged proposal preview must succeed');
    assert.equal(pipeLoopRes.previewedProposals?.[0]?.preview?.hostBinding?.moduleId, 'B', '29f (plan): proposal must bind to open module B');
    await app.destroy();
  }
});

test('30) Review #26: relocated module read/edit consistency, fallback chat-write Undo identity, nested non-JSON HypaV3 safety, deletion-compacted staged relocation, and Branch P open-module batch plans', async () => {
  const makeHost = (modules = []) => {
    const state = {
      chars: [{
        chaId: 'c1',
        name: 'Char1',
        desc: 'desc',
        firstMessage: 'hi',
        globalLore: [],
        customscript: [],
        chatPage: 0,
        chats: [{ id: 'ch1', name: 'Chat 1', note: '', message: [], hypaV3Data: { summaries: [], metrics: {} } }],
      }],
      selectedChar: 0,
      selectedChat: 0,
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: structuredClone(state.chars), modules: structuredClone(state.modules), enabledModules: [] }),
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = structuredClone(patch.modules);
        if (patch.characters) state.chars = structuredClone(patch.characters);
      },
      getCharacter: async () => structuredClone(state.chars[state.selectedChar]),
      getCharacterFromIndex: async (i) => (state.chars[i] ? structuredClone(state.chars[i]) : null),
      setCharacter: async (c) => { state.chars[state.selectedChar] = structuredClone(c); },
      setCharacterToIndex: async (i, c) => { state.chars[i] = structuredClone(c); },
      getCharacterIndex: async () => state.selectedChar,
      getChatIndex: async () => state.selectedChat,
      getChatFromIndex: async (ci, ch) => (state.chars[ci]?.chats[ch] ? structuredClone(state.chars[ci].chats[ch]) : null),
      setChatToIndex: async (ci, ch, chat) => { state.chars[ci].chats[ch] = structuredClone(chat); },
      pluginStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.askConfirm = async () => true;
    return { state, api, ad: app.adapter, app };
  };

  const mkMod = (name, id) => ({
    name,
    ...(id ? { id } : {}),
    namespace: 'ns',
    description: `${name} desc`,
    lorebook: [{ key: 'k', content: `${name} lore`, comment: 'c' }],
    regex: [{ comment: 'reg', in: 'x', out: `${name} regex`, type: 'editdisplay' }],
    trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: `-- ${name}\nreturn 1` }] }],
    assets: [['file', 'path', 'jpg']],
  });

  // 30a) H1: Relocated module read (`[A, B]` -> `[B, A]`) reports consistent model-facing
  // `moduleIndex: 0` (preserving `liveModuleIndex: 1` separately), routes subsequent edit to A
  // (never B), rejects conflicting live-index proposals, and keeps `list_items -> read_item` aligned.
  {
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    const { state, ad, app } = makeHost([mkMod('B', 'B'), mkMod('A', 'A')]);

    // Part 1: read_item(lua, moduleIndex: 0) -> reports moduleIndex: 0, liveModuleIndex: 1 -> update_lua(moduleIndex: 0) modifies ONLY A!
    let loopCalls = 0;
    const loopRes = await runAgentLoop({
      adapter: ad,
      initialMessages: [{ role: 'user', content: 'read and update module A lua' }],
      pinnedCtx: { targetKind: 'general', requestBinding: rb, strictEntryBoundLore: true },
      maxCalls: 2,
      callModel: async (_api, msgs) => {
        loopCalls++;
        if (loopCalls === 1) {
          return '```risuhelper-tool\n' + JSON.stringify([{ tool: 'read_item', args: { kind: 'lua', scope: 'module', moduleIndex: 0 } }]) + '\n```';
        }
        const toolMsg = msgs.at(-1).content;
        const reportedIdx = Number(toolMsg.match(/"moduleIndex":\s*(\d+)/)?.[1]);
        assert.equal(reportedIdx, 0, '30a: relocated read_item(lua) must report request-facing moduleIndex: 0');
        return proposalBlock({ action: 'update_lua', scope: 'module', moduleIndex: reportedIdx, edits: [{ before: 'return 1', after: 'return 2' }] });
      },
    });
    const item = loopRes.previewedProposals?.[0];
    assert.equal(item?.preview?.ok, true, `30a: update_lua on reported index 0 must succeed (got ${item?.preview?.error})`);
    assert.equal(item?.preview?.hostBinding?.moduleId, 'A', '30a: preview must bind to module A');
    await ad.applyProposal(item.proposal, item.preview.target, { hostBinding: item.preview.hostBinding });
    assert.ok(state.modules.find(m => m.id === 'A').trigger[0].effect[0].code.includes('return 2'), '30a: module A must be updated');
    assert.ok(state.modules.find(m => m.id === 'B').trigger[0].effect[0].code.includes('return 1'), '30a: module B must remain untouched');

    // Part 2: Even if a model mistakenly passes liveModuleIndex (1) after reading ONLY A, conflict guard rejects it!
    const badPre = await ad.previewProposal(
      { action: 'update_lua', scope: 'module', moduleIndex: 1, edits: [{ before: 'return 1', after: 'return 999' }] },
      { targetKind: 'general', requestBinding: rb, strictEntryBoundLore: true, itemsShownFull: loopRes.itemsShownFull },
      { requestBinding: rb, readItemPins: loopRes.readItemPins }
    );
    assert.equal(badPre.ok, false, '30a: conflicting liveModuleIndex proposal must be rejected');
    assert.equal(badPre.code, 'TARGET_CHANGED', '30a: conflicting liveModuleIndex must fail with TARGET_CHANGED');

    // Part 3: list_items -> read_item for both lorebook and regex stays on module A
    for (const kind of ['lorebook', 'regex']) {
      const listRes = await executeReadTool(ad, { tool: 'list_items', args: { kind, scope: 'module', moduleIndex: 0 } }, { requestBinding: rb });
      assert.equal(listRes.ok, true, `30a: list_items(${kind}) must succeed`);
      assert.equal(listRes.result.moduleIndex, 0, `30a: list_items(${kind}) must report moduleIndex: 0`);
      const readRes = await executeReadTool(
        ad,
        { tool: 'read_item', args: { kind, scope: 'module', moduleIndex: listRes.result.moduleIndex, ...(kind === 'lorebook' ? { loreIndex: 0 } : { regexIndex: 0 }) } },
        { requestBinding: rb }
      );
      assert.equal(readRes.ok, true, `30a: follow-up read_item(${kind}) must succeed`);
      assert.ok(JSON.stringify(readRes.result).includes(`A ${kind === 'lorebook' ? 'lore' : 'regex'}`), `30a: follow-up read_item(${kind}) must read A, not B`);
    }
    await app.destroy();
  }

  // 30b) H2: Character-write fallback (`setChatToIndex` absent) MUST derive Undo ops & post-write
  // memory pin from the ACTUAL rebased chat written by `_setChat` (both duplicate & distinct concurrent adds).
  for (const duplicate of [false, true]) {
    const { state, api, ad, app } = makeHost([]);
    delete api.setChatToIndex;
    const summaries = () => state.chars[0].chats[0].hypaV3Data.summaries;
    const prop = { action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'same' };
    const pre = await ad.previewProposal(prop, { targetKind: 'general' });
    assert.equal(pre.ok, true);

    const origSetChat = ad._setChat.bind(ad);
    let injected = false;
    ad._setChat = async (ci, idx, chat, opts) => {
      if (!injected) {
        const concurrent = { text: duplicate ? 'same' : 'other', chatMemos: [], isImportant: false };
        summaries().push(concurrent);
        injected = true;
      }
      return origSetChat(ci, idx, chat, opts);
    };

    const wr = await ad.applyProposal(prop, { targetKind: 'general' }, { hostBinding: pre.hostBinding });
    assert.equal(summaries().length, 2, `30b (dup=${duplicate}): concurrent + helper summaries must both be saved`);
    const postPin = ad.undoStack[0]?.changes?.[0]?.entity?.binding?.postMemoryPin;
    assert.equal(postPin?.summaryIndex, 1, `30b (dup=${duplicate}): postMemoryPin must record final index 1`);
    assert.equal(postPin?.summaryCount, 2, `30b (dup=${duplicate}): postMemoryPin must record final count 2`);
    assert.equal(postPin?.exactUniqueAtCapture, !duplicate, `30b (dup=${duplicate}): exactUniqueAtCapture must reflect actual saved array`);

    if (duplicate) {
      // External writer deletes helper's second summary -> Undo MUST reject with TARGET_CHANGED
      // instead of deleting the other writer's surviving summary!
      summaries().pop();
      await assert.rejects(
        () => ad.undo(wr.undoId),
        (err) => err && err.code === 'TARGET_CHANGED',
        '30b (dup=true): Undo must refuse with TARGET_CHANGED instead of deleting other writer summary'
      );
      assert.equal(summaries().length, 1, '30b (dup=true): other writer summary must remain intact');
    } else {
      // Distinguishable concurrent summary -> Undo must cleanly remove ONLY helper summary and preserve other!
      const u = await ad.undo(wr.undoId);
      assert.equal(u.reverted, 1, '30b (dup=false): Undo must succeed cleanly without false TARGET_CHANGED');
      assert.equal(u.conflicts.length, 0, '30b (dup=false): Undo must have 0 conflicts');
      assert.deepEqual(summaries().map(s => s.text), ['other'], '30b (dup=false): only helper summary removed, other preserved');
    }
    await app.destroy();
  }

  // 30c) H3: Untouched nested non-JSON values (`metrics: Map`, `chat.extra: Map`, `summaries[0].chatMemos: Set`)
  // MUST be preserved intact across HypaV3 add/edit/remove AND Undo, while removing a summary containing
  // non-JSON data (`Set`) MUST fail closed with `TARGET_CHANGED` before writing!
  {
    // Part 1: Untouched `metrics: Map` and `chat.extra: Map` survive add, edit, remove, and Undo
    for (const operation of ['add', 'edit', 'remove']) {
      const { state, ad, app } = makeHost([]);
      const chat = state.chars[0].chats[0];
      chat.hypaV3Data = { summaries: [{ text: 'old', chatMemos: ['a'], isImportant: false }], metrics: new Map([['count', 42]]) };
      chat.extra = new Map([['id', 'data']]);

      const prop = {
        action: 'update_memory',
        memoryType: 'hypaV3',
        operation,
        ...(operation === 'add' ? {} : { summaryIndex: 0 }),
        ...(operation === 'remove' ? {} : { text: 'new' }),
      };
      const pre = await ad.previewProposal(prop, { targetKind: 'general' });
      assert.equal(pre.ok, true, `30c (${operation}): preview must succeed`);
      const wr = await ad.applyProposal(prop, { targetKind: 'general' }, { hostBinding: pre.hostBinding });
      assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `30c (${operation} apply): metrics Map must be preserved`);
      assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('count'), 42);
      assert.ok(state.chars[0].chats[0].extra instanceof Map, `30c (${operation} apply): chat.extra Map must be preserved`);
      assert.equal(state.chars[0].chats[0].extra.get('id'), 'data');

      const u = await ad.undo(wr.undoId);
      assert.equal(u.reverted, 1, `30c (${operation} undo): Undo must succeed`);
      assert.equal(u.conflicts.length, 0);
      assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `30c (${operation} undo): metrics Map must survive Undo`);
      assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('count'), 42);
      assert.ok(state.chars[0].chats[0].extra instanceof Map, `30c (${operation} undo): chat.extra Map must survive Undo`);
      assert.equal(state.chars[0].chats[0].extra.get('id'), 'data');
      await app.destroy();
    }

    // Part 2: `summaries[0].chatMemos = new Set(['a'])` -> add & edit preserve Set (including Undo); remove rejects before writing!
    for (const operation of ['add', 'edit', 'remove']) {
      const { state, ad, app } = makeHost([]);
      state.chars[0].chats[0].hypaV3Data = {
        summaries: [{ text: 'old', chatMemos: new Set(['a']), isImportant: false }],
        metrics: {},
      };
      const prop = {
        action: 'update_memory',
        memoryType: 'hypaV3',
        operation,
        ...(operation === 'add' ? {} : { summaryIndex: 0 }),
        ...(operation === 'remove' ? {} : { text: 'new' }),
      };
      if (operation === 'remove') {
        await assert.rejects(
          () => ad.previewProposal(prop, { targetKind: 'general' }),
          (err) => err && err.code === 'TARGET_CHANGED',
          '30c (remove Set): removing summary with non-JSON Set must reject with TARGET_CHANGED before writing'
        );
        assert.ok(state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos instanceof Set, '30c (remove Set): Set must stay intact');
      } else {
        const pre = await ad.previewProposal(prop, { targetKind: 'general' });
        assert.equal(pre.ok, true, `30c (${operation} Set): preview must succeed`);
        const wr = await ad.applyProposal(prop, { targetKind: 'general' }, { hostBinding: pre.hostBinding });
        assert.ok(state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos instanceof Set, `30c (${operation} Set apply): untouched Set must survive`);
        assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos.has('a'), true);
        const u = await ad.undo(wr.undoId);
        assert.equal(u.reverted, 1, `30c (${operation} Set undo): Undo must succeed`);
        assert.ok(state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos instanceof Set, `30c (${operation} Set undo): untouched Set must survive Undo`);
        assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos.has('a'), true);
      }
      await app.destroy();
    }
  }

  // 30d) M1: Staged module relocation MUST succeed when deletion compacts the array — BOTH
  // deleting A before preparation (`[A, B]` -> `[B]`, targeting open B at index 1) AND deleting B
  // mid-chunking (`[B, A]` -> `[A]`, targeting focused A at index 0) for BOTH Lua and Lorebook!
  {
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    const cases = [
      { label: 'open-moved-left', from: ['B'], to: ['B'], reqIdx: 1, expectedId: 'B' },
      { label: 'focus-moved-then-shrink', from: ['B', 'A'], to: ['A'], reqIdx: 0, expectedId: 'A' },
    ];
    for (const kind of ['lua', 'lorebook']) {
      for (const c of cases) {
        const { state, ad, app } = makeHost(c.from.map(id => mkMod(id, id)));
        const res = await runStagedPipeline({
          plan: {
            mode: 'chunked_rewrite',
            goal: `rewrite ${kind}`,
            target: { kind, scope: 'module', moduleIndex: c.reqIdx, ...(kind === 'lorebook' ? { loreIndex: 0 } : {}) },
            step2Tasks: [],
            step3Estimate: 1,
          },
          adapter: ad,
          callModel: async () => {
            state.modules = c.to.map(id => mkMod(id, id));
            return `<<<CHUNK>>>\n${kind === 'lua' ? 'return 77' : 'updated lore'}\n<<<END_CHUNK>>>`;
          },
          pinnedCtx: { targetKind: `module_${kind}`, moduleIndex: 0, loreIndex: 0, requestBinding: rb },
        });
        const out = res.previewedProposals?.[0];
        assert.equal(out?.preview?.ok, true, `30d (${kind}/${c.label}): preview must succeed (got: ${out?.preview?.error || res.pipeline?.abortedError})`);
        assert.equal(out.preview.hostBinding?.moduleId, c.expectedId, `30d (${kind}/${c.label}): must bind to ${c.expectedId}`);
        const before = structuredClone(state.modules);
        const wr = await ad.applyProposal(out.proposal, out.preview.target, { hostBinding: out.preview.hostBinding });
        assert.equal(wr.ok, true, `30d (${kind}/${c.label}): apply must succeed`);
        const u = await ad.undo(wr.undoId);
        assert.ok(u.reverted >= 1 && u.conflicts.length === 0, `30d (${kind}/${c.label}): undo must revert cleanly (reverted=${u.reverted}, conflicts=${u.conflicts.length})`);
        assert.deepEqual(state.modules, before, `30d (${kind}/${c.label}): undo must restore exact state`);
        await app.destroy();
      }
    }
  }

  // 30e) M2: Branch P planned-pipeline preflight in `runAgentLoop()` MUST allow independent
  // open-module `batch_proposals` plans when focused A is deleted and open B remains valid,
  // while still blocking batch plans that read deleted focused A!
  {
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    const { ad, app } = makeHost([mkMod('C', 'C'), mkMod('B', 'B')]);

    // Independent open-B batch plan -> succeeds through runAgentLoop Branch P!
    let okCalls = 0;
    const okRes = await runAgentLoop({
      adapter: ad,
      initialMessages: [{ role: 'user', content: 'batch inspect and edit open module B' }],
      pinnedCtx: { targetKind: 'module_lua', moduleIndex: 0, requestBinding: rb },
      maxCalls: 4,
      enablePipeline: true,
      confirmLargePlan: false,
      callModel: async () => {
        okCalls++;
        if (okCalls === 1) {
          return '```risuhelper-plan\n' + JSON.stringify({
            mode: 'batch_proposals',
            goal: 'update open module B lore',
            step2Tasks: [{
              label: 'read B lore',
              readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0 } }],
              instruction: 'inspect B lore',
            }],
            step3Tasks: [{
              label: 'edit B lore',
              readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0 } }],
              skillIds: ['lorebook'],
              instruction: 'emit update_lorebook',
            }],
          }) + '\n```';
        }
        if (okCalls === 2) return '<<<SUMMARY>>>\nB lore inspected\n<<<END_SUMMARY>>>';
        return proposalBlock({ action: 'update_lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0, content: 'Updated B lore' });
      },
    });
    assert.equal(okRes.pipeline?.cancelled, false, '30e: open-module batch_proposals must not be cancelled by unrelated deleted focused A');
    assert.equal(okRes.previewedProposals?.[0]?.preview?.ok, true, `30e: open-module batch proposal must preview cleanly (got ${okRes.previewedProposals?.[0]?.preview?.error})`);
    assert.equal(okRes.previewedProposals?.[0]?.preview?.hostBinding?.moduleId, 'B');

    // Batch plan that reads deleted focused A -> must abort at Branch P BEFORE Step 2!
    let badCalls = 0;
    await assert.rejects(
      () => runAgentLoop({
        adapter: ad,
        initialMessages: [{ role: 'user', content: 'batch edit focused A' }],
        pinnedCtx: { targetKind: 'module_lua', moduleIndex: 0, requestBinding: rb },
        maxCalls: 4,
        enablePipeline: true,
        confirmLargePlan: false,
        callModel: async () => {
          badCalls++;
          return '```risuhelper-plan\n' + JSON.stringify({
            mode: 'batch_proposals',
            goal: 'update deleted A',
            step2Tasks: [{
              label: 'read A',
              readCalls: [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } }],
            }],
            step3Tasks: [],
          }) + '\n```';
        },
      }),
      (err) => err && err.code === 'TARGET_CHANGED',
      '30e: batch plan reading deleted focused A must abort with TARGET_CHANGED at Branch P'
    );
    assert.equal(badCalls, 1, '30e: batch plan reading deleted A must abort before Step 2 LLM call');
    await app.destroy();
  }
});

test('31) Review #27: swapped module discovery indices, multi-read liveModuleIndex pin preservation, memory Set/non-JSON/firstAdd container guards, _setChat fallback Undo rebase, and lossless Map/Set preservation across folder & message edits', async () => {
  const mkMod = (id, name, needle) => ({
    id,
    name,
    namespace: `ns_${id}`,
    description: `Desc ${needle}`,
    lorebook: [{ comment: `Lore_${id}`, key: `k_${id}`, content: `Lore ${needle}` }],
    regex: [{ comment: `Rx_${id}`, in: `in_${id}`, out: `out_${id}`, type: 'editoutput' }],
    trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: `-- ${needle} lua` }] }],
  });

  const makeHost = (modules = [mkMod('A', 'ModA', 'AlphaNeedle'), mkMod('B', 'ModB', 'BetaNeedle')], opts = {}) => {
    const state = {
      ci: 0,
      chars: [
        {
          chaId: 'CHAR_31',
          name: 'Char31',
          chatPage: 0,
          chatFolders: [
            { id: 'f1', name: 'Folder1', folded: false },
            { id: 'f2', name: 'Folder2', folded: false },
          ],
          chats: [
            {
              id: 'CHAT_31',
              name: 'Main31',
              folderId: 'f1',
              message: [
                { role: 'user', data: 'hello', disabled: false },
                { role: 'char', data: 'world', disabled: false },
              ],
              hypaV3Data: {
                summaries: [
                  { text: 'first', chatMemos: ['m1'], tags: ['original'] },
                  { text: 'second', chatMemos: ['m2'], tags: ['original'] },
                ],
                metrics: { lastImportantSummaries: [] },
              },
            },
          ],
        },
      ],
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = patch.modules;
        if (patch.characters) state.chars = patch.characters;
      },
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = patch.modules;
        if (patch.characters) state.chars = patch.characters;
      },
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.chars[state.ci].chatPage,
      getCharacter: async () => state.chars[state.ci],
      getChar: async () => state.chars[state.ci],
      setCharacter: async (c) => { state.chars[state.ci] = c; },
      setChar: async (c) => { state.chars[state.ci] = c; },
      getCharacterFromIndex: async (i) => state.chars[i] || null,
      setCharacterToIndex: async (i, c) => { state.chars[i] = c; },
      getChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      getCurrentChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      ...(opts.noSetCurrentChat
        ? {}
        : {
            setChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
            setCurrentChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
            setChatToIndex: async (ci, ch, c) => { state.chars[ci].chats[ch] = c; },
          }),
      getChatFromIndex: async (ci, ch) => state.chars[ci]?.chats?.[ch] || null,
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;
    return { state, api, app, ad: app.adapter };
  };

  // 31a) Discovery tools (`list_items(kind:'module')` & `search_workspace(scope:'all')`) report canonical
  // request-facing moduleIndex after `[A, B] -> [B, A]` swap, and flag unbound slot collisions with `null`
  {
    const { state, app, ad } = makeHost();
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };
    state.modules = [state.modules[1], state.modules[0]]; // [B, A]

    const listBatch = await executeReadToolBatch(ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: rb });
    const items = listBatch.runs[0].result.items;
    const modAItem = items.find(x => x.id === 'A');
    const modBItem = items.find(x => x.id === 'B');
    assert.equal(modAItem.moduleIndex, 0, '31a: list_items must report canonical request-facing moduleIndex 0 for relocated A');
    assert.equal(modBItem.moduleIndex, 1, '31a: list_items must report canonical request-facing moduleIndex 1 for relocated B');

    const searchBatch = await executeReadToolBatch(ad, [{ tool: 'search_workspace', args: { query: 'AlphaNeedle', scope: 'all' } }], { requestBinding: rb });
    const matches = searchBatch.runs[0].result.matches;
    assert.ok(matches.length >= 1);
    for (const m of matches) {
      assert.equal(m.moduleIndex, 0, '31a: search_workspace(scope:all) must report request-facing moduleIndex 0 for relocated A');
    }

    // Following discovered moduleIndex 0 edits ONLY A (now at live index 1), never B (live index 0)
    const pre = await ad.previewProposal(
      { action: 'update_lua', scope: 'module', moduleIndex: modAItem.moduleIndex, code: '-- edited A' },
      { targetKind: 'module_lua', moduleIndex: modAItem.moduleIndex },
      { requestBinding: rb }
    );
    assert.equal(pre.ok, true);
    const wr = await ad.applyProposal(
      { action: 'update_lua', scope: 'module', moduleIndex: modAItem.moduleIndex, code: '-- edited A' },
      { targetKind: 'module_lua', moduleIndex: modAItem.moduleIndex },
      { hostBinding: pre.hostBinding, requestBinding: rb }
    );
    assert.equal(wr.ok, true);
    assert.equal(state.modules[0].trigger[0].effect[0].code, '-- BetaNeedle lua', '31a: B must remain untouched');
    assert.equal(state.modules[1].trigger[0].effect[0].code, '-- edited A', '31a: A must be updated');

    // Unbound collision: `[C, B, A]` -> C occupies reserved slot 0 and gets `moduleIndex: null, indexCollisionWithBoundSlot: true`
    state.modules = [mkMod('C', 'ModC', 'GammaNeedle'), state.modules[0], state.modules[1]];
    const listCol = (await executeReadToolBatch(ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: rb })).runs[0].result.items;
    const modCItem = listCol.find(x => x.id === 'C');
    assert.equal(modCItem.moduleIndex, null);
    assert.equal(modCItem.indexCollisionWithBoundSlot, true);
    const searchCol = (await executeReadToolBatch(ad, [{ tool: 'search_workspace', args: { query: 'GammaNeedle', scope: 'all' } }], { requestBinding: rb })).runs[0].result.matches;
    assert.equal(searchCol[0].moduleIndex, null);
    assert.equal(searchCol[0].indexCollisionWithBoundSlot, true);
    await app.destroy();
  }

  // 31b) Second read after swap preserves `liveModuleIndex` / `liveModuleIndices` in `readItemPins`,
  // hides `liveModuleIndex` from tool outputs, and rejects `moduleIndex: 1` edits targeting B after reading relocated A
  {
    const { state, app, ad } = makeHost();
    const rb = { moduleIndex: 0, moduleId: 'A', openModuleIndex: 1, openModuleId: 'B' };

    const r1 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'lua', scope: 'module', moduleIndex: 0 } }], { requestBinding: rb });
    const rx1 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 } }], { requestBinding: rb });
    const lo1 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } }], { requestBinding: rb });

    state.modules = [state.modules[1], state.modules[0]]; // swap [A, B] -> [B, A]
    const r2 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'lua', scope: 'module', moduleIndex: 0 } }], { requestBinding: rb });
    const rx2 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 } }], { requestBinding: rb });
    const lo2 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } }], { requestBinding: rb });

    assert.equal('liveModuleIndex' in r2.runs[0].result, false, '31b: lua tool output must not expose liveModuleIndex');
    assert.equal('liveModuleIndex' in rx2.runs[0].result, false, '31b: regex tool output must not expose liveModuleIndex');
    assert.equal('liveModuleIndex' in lo2.runs[0].result, false, '31b: lorebook tool output must not expose liveModuleIndex');

    const mergedLua = mergeReadItemPins(r1.itemReadPins, r2.itemReadPins, { requestBinding: rb });
    assert.equal(mergedLua[0].liveModuleIndex, 1);
    assert.deepEqual(mergedLua[0].liveModuleIndices, [1]);

    // 3rd read after swapping back to [A, B] retains historical liveModuleIndices [1]
    state.modules = [state.modules[1], state.modules[0]];
    const r3 = await executeReadToolBatch(ad, [{ tool: 'read_item', args: { kind: 'lua', scope: 'module', moduleIndex: 0 } }], { requestBinding: rb });
    const mergedLua3 = mergeReadItemPins(mergedLua, r3.itemReadPins, { requestBinding: rb });
    assert.deepEqual(mergedLua3[0].liveModuleIndices, [1]);

    // Swap back to [B, A] -> proposals targeting moduleIndex: 1 must fail closed with TARGET_CHANGED
    state.modules = [state.modules[1], state.modules[0]];
    const pLua = await ad.previewProposal(
      { action: 'update_lua', scope: 'module', moduleIndex: 1, code: 'return 999' },
      { targetKind: 'module_lua', moduleIndex: 1 },
      { requestBinding: rb, readItemPins: mergedLua3 }
    );
    assert.equal(pLua.ok, false);
    assert.equal(pLua.code, 'TARGET_CHANGED');

    const mergedRx = mergeReadItemPins(rx1.itemReadPins, rx2.itemReadPins, { requestBinding: rb });
    const pRx = await ad.previewProposal(
      { action: 'upsert_regex', scope: 'module', moduleIndex: 1, regexIndex: 0, comment: 'Rx_B', in: 'in_B', out: 'hack', type: 'editoutput' },
      { targetKind: 'module_regex', moduleIndex: 1, regexIndex: 0 },
      { requestBinding: rb, readItemPins: mergedRx }
    );
    assert.equal(pRx.ok, false);
    assert.equal(pRx.code, 'TARGET_CHANGED');

    const pLo = await ad.previewProposal(
      { action: 'update_lorebook', scope: 'module', moduleIndex: 1, loreIndex: 0, content: 'hack' },
      { targetKind: 'module_lorebook', moduleIndex: 1, loreIndex: 0 },
      { requestBinding: rb, readLorePins: [...lo1.loreReadPins, ...lo2.loreReadPins] }
    );
    assert.equal(pLo.ok, false);
    assert.equal(pLo.code, 'TARGET_CHANGED');
    await app.destroy();
  }

  // 31c) Memory pin detects `Set(['m1']) -> Set(['m2'])`, rejects `-0`/sparse/nested-`undefined`/supa+hypaV2 Map,
  // and protects `firstAdd` container creation against concurrent `metrics` edits on Undo (normal & fallback)
  {
    const { state, app, ad } = makeHost();

    // Non-JSON-lossless remove / edit / supa / hypaV2 checks
    for (const badHypa of [
      { summaries: [{ text: 's0', chatMemos: new Set(['m1']) }] },
      { summaries: [{ text: 's0', chatMemos: ['m1'], score: -0 }] },
      { summaries: [{ text: 's0', chatMemos: (() => { const a = []; a[1] = 'm1'; return a; })() }] },
      { summaries: [{ text: 's0', chatMemos: ['m1'], extra: undefined }] },
    ]) {
      state.chars[0].chats[0].hypaV3Data = badHypa;
      await assert.rejects(
        () => ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV3', operation: 'remove', summaryIndex: 0 }, { targetKind: 'chat_memory' }),
        (err) => err?.code === 'TARGET_CHANGED'
      );
    }

    state.chars[0].chats[0].supaMemoryData = { text: 'x', extra: new Map([['a', 1]]) };
    await assert.rejects(
      () => ad.previewProposal({ action: 'update_memory', memoryType: 'supa', operation: 'edit', text: 'y' }, { targetKind: 'chat_memory' }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    delete state.chars[0].chats[0].supaMemoryData;

    state.chars[0].chats[0].hypaV2Data = { chunks: [{ id: 1, text: new Map([['a', 1]]) }] };
    await assert.rejects(
      () => ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV2', operation: 'edit', summaryIndex: 0, text: 'y' }, { targetKind: 'chat_memory' }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    delete state.chars[0].chats[0].hypaV2Data;

    // Set(["m1"]) -> Set(["m2"]) detected on both apply and undo
    state.chars[0].chats[0].hypaV3Data = { summaries: [{ text: 's0', chatMemos: new Set(['m1']) }], metrics: {} };
    const editProp = { action: 'update_memory', memoryType: 'hypaV3', operation: 'edit', summaryIndex: 0, text: 's0-new' };
    const p1 = await ad.previewProposal(editProp, { targetKind: 'chat_memory' });
    assert.equal(p1.ok, true);
    state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos = new Set(['m2']);
    await assert.rejects(
      () => ad.applyProposal(editProp, { targetKind: 'chat_memory' }, { hostBinding: p1.hostBinding }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    const p2 = await ad.previewProposal(editProp, { targetKind: 'chat_memory' });
    const a2 = await ad.applyProposal(editProp, { targetKind: 'chat_memory' }, { hostBinding: p2.hostBinding });
    assert.equal(a2.ok, true);
    state.chars[0].chats[0].hypaV3Data.summaries[0].chatMemos = new Set(['m3']);
    await assert.rejects(() => ad.undo(a2.undoId), (err) => err?.code === 'TARGET_CHANGED');
    await app.destroy();

    // firstAdd + concurrent metrics edit (plain object & Map, both normal & fallback)
    for (const noSetCurrentChat of [false, true]) {
      for (const metricsVal of [{ count: 999 }, { computed: new Map([['x', 1]]) }]) {
        const h = makeHost(undefined, { noSetCurrentChat });
        delete h.state.chars[0].chats[0].hypaV3Data;
        const prop = { action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'first summary' };
        const pre = await h.ad.previewProposal(prop, { targetKind: 'chat_memory' });
        const appRes = await h.ad.applyProposal(prop, { targetKind: 'chat_memory' }, { hostBinding: pre.hostBinding });
        assert.equal(appRes.ok, true);
        h.state.chars[0].chats[0].hypaV3Data.metrics = metricsVal;
        await assert.rejects(() => h.ad.undo(appRes.undoId), (err) => err?.code === 'TARGET_CHANGED');
        assert.equal(h.state.chars[0].chats[0].hypaV3Data.metrics, metricsVal);
        await h.app.destroy();
      }
    }
  }

  // 31d) Mid-undo concurrent mutation strictly inside `_setChat` final fallback read rebases `remove` cleanly
  // while failing closed on concurrent `edit` mutations (fires AFTER `_revertRecord` owner verification & `revertOps`)
  {
    const { state, api, app, ad } = makeHost(undefined, { noSetCurrentChat: true });
    const prop = { action: 'update_memory', memoryType: 'hypaV3', operation: 'remove', summaryIndex: 0 };
    const pre = await ad.previewProposal(prop, { targetKind: 'chat_memory' });
    const appRes = await ad.applyProposal(prop, { targetKind: 'chat_memory' }, { hostBinding: pre.hostBinding });
    assert.equal(appRes.ok, true);

    const origSetChat = ad._setChat.bind(ad);
    const origGetCharIdx = api.getCharacterFromIndex;
    const origGetChar = api.getChar;
    const origGetCharacter = api.getCharacter;

    let inFallbackSetChat = false;
    let removeRaceFired = false;
    ad._setChat = async (...args) => {
      inFallbackSetChat = true;
      try {
        return await origSetChat(...args);
      } finally {
        inFallbackSetChat = false;
      }
    };
    const withRemoveFallbackRace = (fn) => async (...a) => {
      if (inFallbackSetChat && !removeRaceFired) {
        removeRaceFired = true;
        state.chars[0].chats[0].hypaV3Data.summaries[0].tags = ['someone-else'];
      }
      return fn(...a);
    };
    api.getCharacterFromIndex = withRemoveFallbackRace(origGetCharIdx);
    api.getChar = withRemoveFallbackRace(origGetChar);
    api.getCharacter = withRemoveFallbackRace(origGetCharacter);
    const undoRes = await ad.undo(appRes.undoId);
    api.getCharacterFromIndex = origGetCharIdx;
    api.getChar = origGetChar;
    api.getCharacter = origGetCharacter;
    assert.equal(removeRaceFired, true, '31d: remove race must fire strictly inside _setChat fallback read');
    assert.equal(undoRes.ok, true);
    assert.deepEqual(state.chars[0].chats[0].hypaV3Data.summaries[0].tags, ['original']);
    assert.deepEqual(state.chars[0].chats[0].hypaV3Data.summaries[1].tags, ['someone-else']);

    // Concurrent edit strictly inside `_setChat` final fallback read must fail closed
    const pEdit = await ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV3', operation: 'edit', summaryIndex: 0, text: 'first-edited' }, { targetKind: 'chat_memory' });
    const aEdit = await ad.applyProposal({ action: 'update_memory', memoryType: 'hypaV3', operation: 'edit', summaryIndex: 0, text: 'first-edited' }, { targetKind: 'chat_memory' }, { hostBinding: pEdit.hostBinding });
    let editRaceFired = false;
    const withEditFallbackRace = (fn) => async (...a) => {
      if (inFallbackSetChat && !editRaceFired) {
        editRaceFired = true;
        state.chars[0].chats[0].hypaV3Data.summaries[0].text = 'manual-override';
      }
      return fn(...a);
    };
    api.getCharacterFromIndex = withEditFallbackRace(origGetCharIdx);
    api.getChar = withEditFallbackRace(origGetChar);
    api.getCharacter = withEditFallbackRace(origGetCharacter);
    await assert.rejects(() => ad.undo(aEdit.undoId), (err) => err?.code === 'TARGET_CHANGED');
    ad._setChat = origSetChat;
    api.getCharacterFromIndex = origGetCharIdx;
    api.getChar = origGetChar;
    api.getCharacter = origGetCharacter;
    assert.equal(editRaceFired, true, '31d: edit race must fire strictly inside _setChat fallback read');
    assert.equal(state.chars[0].chats[0].hypaV3Data.summaries[0].text, 'manual-override');
    await app.destroy();
  }

  // 31e) `organize_chat_folders` & `manage_chat_messages` preserve live `Map` in `hypaV3Data.metrics`
  // across apply and undo, while `manage_chat_messages(delete)` fails closed on a message containing `Map`
  {
    const { state, app, ad } = makeHost();
    state.chars[0].chats[0].hypaV3Data.metrics = new Map([['score', 42]]);

    for (const prop of [
      { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'f2', chatIndices: [0] },
      { action: 'organize_chat_folders', operation: 'delete_folder', folderId: 'f1' },
      { action: 'manage_chat_messages', operation: 'edit', messageIndex: 0, content: 'hello edited' },
      { action: 'manage_chat_messages', operation: 'toggle_disabled', messageIndex: 0, disabled: true },
      { action: 'manage_chat_messages', operation: 'bookmark', messageIndex: 0, bookmarked: true },
      { action: 'manage_chat_messages', operation: 'delete', messageIndex: 1 },
    ]) {
      const targetKind = prop.action === 'organize_chat_folders' ? 'character' : 'chat_messages';
      const pre = await ad.previewProposal(prop, { targetKind });
      assert.equal(pre.ok, true, `31e (${prop.action}/${prop.operation}) preview failed: ${pre.error}`);
      const wr = await ad.applyProposal(prop, { targetKind }, { hostBinding: pre.hostBinding });
      assert.equal(wr.ok, true);
      assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `31e (${prop.operation}) apply must preserve Map`);
      assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('score'), 42);
      const u = await ad.undo(wr.undoId);
      assert.equal(u.ok, true);
      assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `31e (${prop.operation}) undo must preserve Map`);
      assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('score'), 42);
    }

    state.chars[0].chats[0].message[0].meta = new Map([['m', 1]]);
    await assert.rejects(
      () => ad.previewProposal({ action: 'manage_chat_messages', operation: 'delete', messageIndex: 0 }, { targetKind: 'chat_messages' }),
      (err) => err?.code === 'TARGET_CHANGED'
    );
    await app.destroy();
  }
});

test('32) Review #28: explicit null moduleIndex rejection, read-pin-aware discovery, cross-realm VM Set/Map & TypedArray pins/moves, non-delete fallback Undo pins, 33+ lore pin retention, sparse/undefined guards, conflict identity check, and structured clone fallback', async () => {
  const mkMod = (id, name, needle) => ({
    id,
    name,
    namespace: `ns_${id}`,
    description: `Desc ${needle}`,
    lorebook: [{ comment: `Lore_${id}`, key: `k_${id}`, content: `Lore ${needle} shared_line` }],
    regex: [{ comment: `Rx_${id}`, in: `in_${id}`, out: `out_${id} shared_line`, type: 'editoutput' }],
    trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: `-- ${needle} lua\nlocal shared_line = 1` }] }],
  });

  const makeHost = (modules = [mkMod('A', 'ModA', 'Alpha'), mkMod('B', 'ModB', 'Beta'), mkMod('C', 'ModC', 'Gamma')], opts = {}) => {
    const state = {
      ci: 0,
      chars: [
        {
          chaId: 'CHAR_32',
          name: 'Char32',
          chatPage: 0,
          globalLore: Array.from({ length: 40 }, (_, i) => ({
            id: `GL_${i}`,
            comment: `GLore_${i}`,
            key: `gk_${i}`,
            content: `Global lore body ${i}`,
          })),
          chatFolders: [
            { id: 'f1', name: 'Folder1', folded: false },
            { id: 'f2', name: 'Folder2', folded: false },
          ],
          chats: [
            {
              id: 'CHAT_32',
              name: 'Main32',
              folderId: 'f1',
              message: [
                { role: 'user', data: 'msg-first-unique', disabled: false, bookmarked: false },
                { role: 'user', data: 'msg-second-unique', disabled: true, bookmarked: true },
              ],
              hypaV3Data: {
                summaries: [
                  { text: 'first', chatMemos: ['m1'], tags: ['orig'] },
                  { text: 'second', chatMemos: ['m2'], tags: ['orig'] },
                ],
                metrics: { lastImportantSummaries: [] },
              },
              hypaV2Data: {
                chunks: [{ id: 1, text: 'chunk1' }],
                mainChunks: [],
                lastMainChunkID: 1,
              },
            },
          ],
        },
      ],
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => {
        if (patch.modules) state.modules = patch.modules;
        if (patch.characters) state.chars = patch.characters;
      },
      setDatabaseLite: async (patch) => {
        if (patch.modules) state.modules = patch.modules;
        if (patch.characters) state.chars = patch.characters;
      },
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.chars[state.ci].chatPage,
      getCharacter: async () => state.chars[state.ci],
      getChar: async () => state.chars[state.ci],
      setCharacter: async (c) => { state.chars[state.ci] = c; },
      setChar: async (c) => { state.chars[state.ci] = c; },
      getCharacterFromIndex: async (i) => state.chars[i] || null,
      setCharacterToIndex: async (i, c) => { state.chars[i] = c; },
      getChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      getCurrentChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      ...(opts.noSetCurrentChat
        ? {}
        : {
            setChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
            setCurrentChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
            setChatToIndex: async (ci, ch, c) => { state.chars[ci].chats[ch] = c; },
          }),
      getChatFromIndex: async (ci, ch) => state.chars[ci]?.chats?.[ch] || null,
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;
    return { state, api, app, ad: app.adapter };
  };

  // 32a) H1: Explicitly supplied `moduleIndex: null` (from discovery collision) fails closed on
  // reads, parser validation, runAgentLoop, preview, and apply — never redirecting to focused A,
  // while genuinely omitted `moduleIndex` still selects focused A.
  {
    const { state, app, ad } = makeHost([mkMod('A', 'ModA', 'Alpha'), mkMod('B', 'ModB', 'Beta')]);
    const rb = {
      charIndex: 0,
      charId: 'CHAR_32',
      chatIndex: 0,
      chatId: 'CHAT_32',
      moduleIndex: 0,
      moduleId: 'A',
      openModuleIndex: 1,
      openModuleId: 'B',
    };
    state.modules = [mkMod('C', 'ModC', 'Gamma'), state.modules[1], state.modules[0]]; // [C, B, A]

    const listRes = await executeReadToolBatch(ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: rb });
    const modC = listRes.runs[0].result.items.find(m => m.id === 'C');
    assert.equal(modC.moduleIndex, null);
    assert.equal(modC.indexCollisionWithBoundSlot, true);

    // Parser validation rejects explicit moduleIndex: null and target.moduleIndex: null
    assert.ok(validateProposal({ action: 'update_lua', scope: 'module', moduleIndex: null, code: '-- x' }));
    assert.ok(validateProposal({ action: 'update_lua', scope: 'module', target: { targetKind: 'module_lua', moduleIndex: null }, code: '-- x' }));
    const parsedNull = parseAssistantReply(proposalBlock({
      action: 'update_lua',
      scope: 'module',
      moduleIndex: null,
      edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 999' }],
    }));
    assert.equal(parsedNull.proposals.length, 0);
    assert.ok(parsedNull.errors.length >= 1);

    // Read tools reject explicit moduleIndex: null with TARGET_CHANGED
    for (const [tool, args] of [
      ['read_item', { kind: 'module', moduleIndex: null }],
      ['read_item', { kind: 'lua', scope: 'module', moduleIndex: null }],
      ['read_item', { kind: 'lorebook', scope: 'module', moduleIndex: null, loreIndex: 0 }],
      ['read_item', { kind: 'regex', scope: 'module', moduleIndex: null, regexIndex: 0 }],
      ['list_items', { kind: 'lorebook', scope: 'module', moduleIndex: null }],
      ['search_workspace', { scope: 'module', query: 'Alpha', moduleIndex: null }],
      ['audit_workspace', { scope: 'module', moduleIndex: null }],
      ['inspect_assets', { scope: 'module', moduleIndex: null }],
    ]) {
      await assert.rejects(
        () => executeReadToolBatch(ad, [{ tool, args }], { requestBinding: rb }),
        (err) => err?.code === 'TARGET_CHANGED',
        `32a: ${tool}(${JSON.stringify(args)}) must reject moduleIndex:null with TARGET_CHANGED`
      );
    }

    // Direct previewProposal & applyProposal reject explicit moduleIndex: null for lua, regex, and lorebook
    for (const [prop, tgt] of [
      [{ action: 'update_lua', scope: 'module', moduleIndex: null, edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 2' }] }, { targetKind: 'module_lua', moduleIndex: 0 }],
      [{ action: 'upsert_regex', scope: 'module', moduleIndex: null, regexIndex: 0, in: 'in_A', out: 'bad', comment: 'Rx_A', type: 'editoutput' }, { targetKind: 'module_regex', moduleIndex: 0, regexIndex: 0 }],
      [{ action: 'update_lorebook', scope: 'module', moduleIndex: null, loreIndex: 0, edits: [{ before: 'shared_line', after: 'BAD' }] }, { targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 }],
      [{ action: 'patch_text', edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 2' }] }, { targetKind: 'module_lua', moduleIndex: null }],
    ]) {
      const pre = await ad.previewProposal(prop, tgt, { requestBinding: rb });
      assert.equal(pre.ok, false, `32a: preview with null moduleIndex must fail (${prop.action})`);
      assert.equal(pre.code, 'TARGET_CHANGED', `32a: preview with null moduleIndex must return TARGET_CHANGED (${prop.action})`);
      await assert.rejects(
        () => ad.applyProposal(prop, tgt, { requestBinding: rb }),
        (err) => err?.code === 'TARGET_CHANGED',
        `32a: apply with null moduleIndex must reject TARGET_CHANGED (${prop.action})`
      );
    }

    // runAgentLoop with strict entry binding does NOT modify A or C when reusing C's moduleIndex: null
    let calls = 0;
    const loopRes = await runAgentLoop({
      api: app.api,
      adapter: ad,
      messages: [{ role: 'user', content: 'edit Gamma lua' }],
      maxCalls: 3,
      callModel: async () => {
        calls++;
        if (calls === 1) {
          return '```risuhelper-tool\n{"tool":"search_workspace","args":{"scope":"all","query":"Gamma"}}\n```';
        }
        return proposalBlock({
          action: 'update_lua',
          scope: 'module',
          moduleIndex: null,
          edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 777' }],
        });
      },
      pinnedCtx: { targetKind: 'module_lua', moduleIndex: 0, requestBinding: rb },
      toolContext: { requestBinding: rb },
    });
    assert.equal(loopRes.previewedProposals.length, 0, '32a: runAgentLoop must reject moduleIndex:null proposal');
    assert.ok(state.modules[2].trigger[0].effect[0].code.includes('local shared_line = 1'), '32a: focused A must stay untouched');
    assert.ok(state.modules[0].trigger[0].effect[0].code.includes('local shared_line = 1'), '32a: C must stay untouched');

    // Genuinely omitted moduleIndex (key absent) still resolves implicitly to focused A
    const preOmitted = await ad.previewProposal(
      { action: 'update_lua', scope: 'module', edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 42' }] },
      { targetKind: 'module_lua' },
      { requestBinding: rb }
    );
    assert.equal(preOmitted.ok, true, `32a: omitted moduleIndex must still target focused A: ${preOmitted.error}`);
    assert.equal(preOmitted.hostBinding.moduleId, 'A');
    await app.destroy();
  }

  // 32b) H2: Discovery includes module identities from earlier readItemPins/readLorePins, AND
  // conflicting discovery pins reject direct adapter lua/regex/lorebook proposals fail-closed.
  {
    const { state, app, ad } = makeHost();
    const rb = { moduleIndex: 2, moduleId: 'C' };
    let step = 0;
    let observedItems = null;
    const loopRes = await runAgentLoop({
      api: app.api,
      adapter: ad,
      messages: [{ role: 'user', content: 'read A then discover B' }],
      maxCalls: 4,
      callModel: async (a, msgs) => {
        step++;
        if (step === 1) {
          return '```risuhelper-tool\n{"tool":"read_item","args":{"kind":"lua","scope":"module","moduleIndex":0}}\n```';
        }
        if (step === 2) {
          // Reorder [A, B, C] -> [B, A, C] before list_items
          state.modules = [state.modules[1], state.modules[0], state.modules[2]];
          return '```risuhelper-tool\n{"tool":"list_items","args":{"kind":"module"}}\n```';
        }
        const lastUser = msgs[msgs.length - 1]?.content || '';
        const sectionStart = lastUser.indexOf('{\n  "ok": true');
        if (sectionStart !== -1) {
          let depth = 0;
          let inStr = false;
          let esc = false;
          let endPos = -1;
          for (let ci = sectionStart; ci < lastUser.length; ci++) {
            const ch = lastUser[ci];
            if (inStr) {
              if (esc) { esc = false; continue; }
              if (ch === '\\') { esc = true; continue; }
              if (ch === '"') inStr = false;
              continue;
            }
            if (ch === '"') { inStr = true; continue; }
            if (ch === '{') depth++;
            else if (ch === '}') {
              depth--;
              if (depth === 0) { endPos = ci + 1; break; }
            }
          }
          if (endPos > sectionStart) {
            observedItems = JSON.parse(lastUser.slice(sectionStart, endPos)).items;
          }
        }
        const bRow = observedItems?.find(x => x.id === 'B');
        return proposalBlock({
          action: 'update_lua',
          scope: 'module',
          moduleIndex: bRow ? bRow.moduleIndex : null,
          edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 888' }],
        });
      },
      pinnedCtx: { targetKind: 'module_lua', moduleIndex: 2, requestBinding: rb },
      toolContext: { requestBinding: rb },
    });
    assert.ok(Array.isArray(observedItems), '32b: list_items must return items');
    assert.equal(observedItems.find(x => x.id === 'A').moduleIndex, 0, '32b: A must keep canonical index 0');
    assert.equal(observedItems.find(x => x.id === 'B').moduleIndex, null, '32b: B colliding at slot 0 must report null');
    assert.equal(observedItems.find(x => x.id === 'B').indexCollisionWithBoundSlot, true);
    assert.equal(observedItems.find(x => x.id === 'C').moduleIndex, 2);
    assert.equal(loopRes.previewedProposals.length, 0, '32b: B collision edit must not slip through to A');
    assert.ok(state.modules[1].trigger[0].effect[0].code.includes('local shared_line = 1'), '32b: A must remain untouched');
    await app.destroy();

    // Direct adapter tests for lua, regex, and lorebook (both passed-pins discovery & unpassed-pins conflict)
    for (const kind of ['lua', 'regex', 'lorebook']) {
      const h = makeHost();
      const readArgs = kind === 'lua'
        ? { kind: 'lua', scope: 'module', moduleIndex: 0 }
        : kind === 'regex'
          ? { kind: 'regex', scope: 'module', moduleIndex: 0, regexIndex: 0 }
          : { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 };
      const r1 = await executeReadToolBatch(h.ad, [{ tool: 'read_item', args: readArgs }], { requestBinding: rb });
      const tracking = createReadTrackingState({ pinnedCtx: { requestBinding: rb } });
      applyReadBatchToTrackingState(tracking, r1, { requestBinding: rb });

      h.state.modules = [h.state.modules[1], h.state.modules[0], h.state.modules[2]]; // [B, A, C]

      // 1) Discovery with tracking pins reports B as moduleIndex: null (collision) and A as 0
      const dWithPins = await executeReadToolBatch(
        h.ad,
        [{ tool: 'list_items', args: { kind: 'module' } }],
        { requestBinding: rb, readItemPins: tracking.readItemPins, readLorePins: tracking.readLorePins }
      );
      const bItem = dWithPins.runs[0].result.items.find(x => x.id === 'B');
      assert.equal(bItem.moduleIndex, null, `32b (${kind}): B must report null when prior pins passed`);
      assert.equal(bItem.indexCollisionWithBoundSlot, true);

      // 2) Even if discovery ran WITHOUT prior pins and merged into tracking, conflicting index-0 proposal rejects with TARGET_CHANGED
      const dWithoutPins = await executeReadToolBatch(
        h.ad,
        [{ tool: 'list_items', args: { kind: 'module' } }],
        { requestBinding: rb }
      );
      applyReadBatchToTrackingState(tracking, dWithoutPins, { requestBinding: rb });
      const prop = kind === 'lua'
        ? { action: 'update_lua', scope: 'module', moduleIndex: 0, edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 5' }] }
        : kind === 'regex'
          ? { action: 'upsert_regex', scope: 'module', moduleIndex: 0, regexIndex: 0, comment: 'Rx_B', in: 'in_B', out: 'changed', type: 'editoutput' }
          : { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, edits: [{ before: 'shared_line', after: 'CHANGED' }] };
      const tgt = kind === 'lua'
        ? { targetKind: 'module_lua', moduleIndex: 0 }
        : kind === 'regex'
          ? { targetKind: 'module_regex', moduleIndex: 0, regexIndex: 0 }
          : { targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 };
      const pre = await h.ad.previewProposal(prop, tgt, {
        requestBinding: rb,
        readItemPins: tracking.readItemPins,
        readLorePins: tracking.readLorePins,
      });
      assert.equal(pre.ok, false, `32b (${kind}): conflicting discovery vs read pin must reject`);
      assert.equal(pre.code, 'TARGET_CHANGED', `32b (${kind}): conflict must fail with TARGET_CHANGED`);
      await h.app.destroy();
    }
  }

  // 32c & 32f) H3 & M2: Cross-realm VM (`bootBundle` executing committed `dist/risuhelper.js`)
  // detects Set/Map mutations on HypaV3 Apply AND Undo, AND allows move_chats with host-realm Map & Uint8Array!
  {
    // Direct cross-realm unit verification for canonicalSerializeValue & deepEqual
    const fSet1 = vm.runInNewContext("new Set(['m1'])");
    const fSet2 = vm.runInNewContext("new Set(['m2'])");
    const fMap1 = vm.runInNewContext("new Map([['score', 42]])");
    const fMap2 = vm.runInNewContext("new Map([['score', 43]])");
    const fArr1 = vm.runInNewContext("new Uint8Array([1, 2, 3])");
    const fArr2 = vm.runInNewContext("new Uint8Array([1, 2, 4])");
    assert.notEqual(canonicalSerializeValue(fSet1), canonicalSerializeValue(fSet2));
    assert.notEqual(canonicalSerializeValue(fMap1), canonicalSerializeValue(fMap2));
    assert.equal(deepEqual(fMap1, new Map([['score', 42]])), true);
    assert.equal(deepEqual(fArr1, new Uint8Array([1, 2, 3])), true);
    assert.equal(deepEqual(fArr1, fArr2), false);

    // Bundled VM test 1 (H3 Apply rejection on host-created Set mutation)
    {
      const state = {
        charIndex: 0,
        chatIndex: 0,
        character: {
          chaId: 'VM_CHAR_1',
          name: 'VmChar1',
          chatPage: 0,
          chatFolders: [
            { id: 'f1', name: 'Folder1', folded: false },
            { id: 'f2', name: 'Folder2', folded: false },
          ],
          chats: [
            {
              id: 'VM_CHAT_1',
              name: 'MainVM',
              folderId: 'f1',
              message: [{ role: 'user', data: 'hi' }],
              hypaV3Data: {
                summaries: [{ text: 'orig-v3', chatMemos: new Set(['m1']), tags: ['t'] }],
                metrics: new Map([['score', 42]]),
              },
            },
          ],
        },
      };
      const ui = await bootBundle({
        state,
        runLLMModel: async () => ({
          type: 'success',
          result: proposalBlock({
            action: 'update_memory',
            memoryType: 'hypaV3',
            operation: 'edit',
            summaryIndex: 0,
            text: 'edited-v3',
          }),
        }),
      });
      await ui.settle();
      await ui.send('edit memory');
      await ui.waitFor(() => ui.buttons('적용').length > 0, 'H3 apply button');
      // Mutate host-realm Set between Preview and Apply
      state.character.chats[0].hypaV3Data.summaries[0].chatMemos = new Set(['m2']);
      await ui.click('적용');
      await ui.waitFor(() => /변경|중단/.test(ui.bodyText()), 'H3 apply TARGET_CHANGED notice');
      assert.equal(state.character.chats[0].hypaV3Data.summaries[0].text, 'orig-v3', '32c: cross-realm Set mutation must block Apply');
      assert.deepEqual([...state.character.chats[0].hypaV3Data.summaries[0].chatMemos], ['m2']);
      await ui.unload();
    }

    // Bundled VM test 2 (H3 Undo rejection on host-created Set mutation after Apply)
    {
      const state = {
        charIndex: 0,
        chatIndex: 0,
        character: {
          chaId: 'VM_CHAR_2',
          name: 'VmChar2',
          chatPage: 0,
          chats: [
            {
              id: 'VM_CHAT_2',
              name: 'MainVM2',
              message: [{ role: 'user', data: 'hi' }],
              hypaV3Data: {
                summaries: [{ text: 'orig-v3', chatMemos: new Set(['m1']), tags: ['t'] }],
                metrics: new Map([['score', 42]]),
              },
            },
          ],
        },
      };
      const ui = await bootBundle({
        state,
        runLLMModel: async () => ({
          type: 'success',
          result: proposalBlock({
            action: 'update_memory',
            memoryType: 'hypaV3',
            operation: 'edit',
            summaryIndex: 0,
            text: 'edited-v3',
          }),
        }),
      });
      await ui.settle();
      await ui.send('edit memory');
      await ui.waitFor(() => ui.buttons('적용').length > 0, 'H3 undo-case apply button');
      await ui.click('적용');
      await ui.waitFor(() => state.character.chats[0].hypaV3Data.summaries[0].text === 'edited-v3', 'H3 apply succeeded');
      // Mutate host-realm Set after Apply, then attempt Undo via confirmation dialog
      state.character.chats[0].hypaV3Data.summaries[0].chatMemos = new Set(['m2']);
      await ui.waitFor(() => ui.buttons('되돌리기').length > 0, 'H3 undo button');
      await ui.clickConfirm('되돌리기');
      await ui.waitFor(() => /되돌리기.*중단|변경되어|실패/.test(ui.bodyText()), 'H3 undo TARGET_CHANGED notice');
      assert.equal(state.character.chats[0].hypaV3Data.summaries[0].text, 'edited-v3', '32c: cross-realm Set mutation must block Undo');
      assert.deepEqual([...state.character.chats[0].hypaV3Data.summaries[0].chatMemos], ['m2']);
      await ui.unload();
    }

    // Bundled VM test 3 (M2: move_chats succeeds cleanly with host-created Map AND Uint8Array metrics)
    for (const metricsVal of [new Map([['score', 42]]), new Uint8Array([1, 2, 3])]) {
      const state = {
        charIndex: 0,
        chatIndex: 0,
        character: {
          chaId: 'VM_CHAR_M2',
          name: 'VmCharM2',
          chatPage: 0,
          chatFolders: [
            { id: 'f1', name: 'Folder1', folded: false },
            { id: 'f2', name: 'Folder2', folded: false },
          ],
          chats: [
            {
              id: 'VM_CHAT_M2',
              name: 'MainM2',
              folderId: 'f1',
              message: [{ role: 'user', data: 'hi' }],
              hypaV3Data: { summaries: [], metrics: metricsVal },
            },
          ],
        },
      };
      const ui = await bootBundle({
        state,
        runLLMModel: async () => ({
          type: 'success',
          result: proposalBlock({
            action: 'organize_chat_folders',
            operation: 'move_chats',
            folderId: 'f2',
            chatIndices: [0],
          }),
        }),
      });
      await ui.settle();
      await ui.send('move chat');
      await ui.waitFor(() => ui.buttons('적용').length > 0, 'M2 apply button');
      await ui.click('적용');
      await ui.waitFor(() => state.character.chats[0].folderId === 'f2', 'M2 move_chats applied');
      assert.equal(state.character.chats[0].folderId, 'f2');
      await ui.waitFor(() => ui.buttons('되돌리기').length > 0, 'M2 undo button');
      await ui.clickConfirm('되돌리기');
      await ui.waitFor(() => state.character.chats[0].folderId === 'f1', 'M2 move_chats undone');
      assert.equal(state.character.chats[0].folderId, 'f1');
      if (metricsVal instanceof Map) {
        assert.equal(state.character.chats[0].hypaV3Data.metrics.get('score'), 42);
      } else {
        assert.deepEqual([...state.character.chats[0].hypaV3Data.metrics], [1, 2, 3]);
      }
      await ui.unload();
    }
  }

  // 32d) H4: Fallback Undo on `toggle_disabled` & `bookmark` rejects when same-role ID-less messages
  // are reversed strictly during `_setChat` final fallback character read.
  for (const [op, fields, fieldKey, expectedBefore] of [
    ['toggle_disabled', { disabled: true }, 'disabled', false],
    ['bookmark', { bookmarked: true }, 'bookmarked', false],
  ]) {
    const { state, api, app, ad } = makeHost(undefined, { noSetCurrentChat: true });
    const prop = { action: 'manage_chat_messages', operation: op, messageIndex: 0, ...fields };
    const pre = await ad.previewProposal(prop, { targetKind: 'chat_messages' });
    assert.equal(pre.ok, true);
    const appRes = await ad.applyProposal(prop, { targetKind: 'chat_messages' }, { hostBinding: pre.hostBinding });
    assert.equal(appRes.ok, true);
    assert.equal(state.chars[0].chats[0].message[0][fieldKey], true);
    assert.equal(state.chars[0].chats[0].message[1][fieldKey], true);

    const origSetChat = ad._setChat.bind(ad);
    const origGetChar = api.getChar;
    const origGetCharacter = api.getCharacter;
    let inSetChat = false;
    let swapped = false;
    ad._setChat = async (...args) => {
      inSetChat = true;
      try {
        return await origSetChat(...args);
      } finally {
        inSetChat = false;
      }
    };
    const withSwap = (fn) => async (...a) => {
      if (inSetChat && !swapped) {
        swapped = true;
        state.chars[0].chats[0].message.reverse();
      }
      return fn(...a);
    };
    api.getChar = withSwap(origGetChar);
    api.getCharacter = withSwap(origGetCharacter);
    await assert.rejects(
      () => ad.undo(appRes.undoId),
      (err) => err?.code === 'TARGET_CHANGED',
      `32d (${op}): reversed ID-less messages during fallback Undo must throw TARGET_CHANGED`
    );
    ad._setChat = origSetChat;
    api.getChar = origGetChar;
    api.getCharacter = origGetCharacter;
    assert.equal(swapped, true);
    // Original second (now at index 0) must remain true, original first (now at index 1) stays true
    assert.equal(state.chars[0].chats[0].message[0].data, 'msg-second-unique');
    assert.equal(state.chars[0].chats[0].message[0][fieldKey], true, `32d (${op}): original second must NOT be flipped`);
    assert.equal(state.chars[0].chats[0].message[1].data, 'msg-first-unique');
    assert.equal(state.chars[0].chats[0].message[1][fieldKey], true, `32d (${op}): original first remains untouched on rejected Undo`);
    assert.notEqual(expectedBefore, true);
    await app.destroy();
  }

  // 32e) M1: Relocated module lore pin survives 35+ subsequent lore reads via continueAgentLoop AND
  // conversation storage clamp, keeping index-1 conflict guard active.
  {
    const { state, app, ad } = makeHost([mkMod('A', 'ModA', 'Alpha'), mkMod('B', 'ModB', 'Beta')]);
    const rb = {
      charIndex: 0,
      charId: 'CHAR_32',
      chatIndex: 0,
      chatId: 'CHAT_32',
      moduleIndex: 0,
      moduleId: 'A',
      openModuleIndex: 1,
      openModuleId: 'B',
    };
    state.modules = [state.modules[1], state.modules[0]]; // [B, A] -> A is at live slot 1

    let loreReadNum = 0;
    let loopRes = await runAgentLoop({
      api: app.api,
      adapter: ad,
      messages: [{ role: 'user', content: 'read relocated A lore then many other lore entries' }],
      maxCalls: 2,
      callModel: async () => {
        if (loreReadNum === 0) {
          loreReadNum++;
          return '```risuhelper-tool\n{"tool":"read_item","args":{"kind":"lorebook","scope":"module","moduleIndex":0,"loreIndex":0}}\n```';
        }
        return '```risuhelper-tool\n{"tool":"read_item","args":{"kind":"lorebook","scope":"character","loreIndex":0}}\n```';
      },
      pinnedCtx: { targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0, requestBinding: rb },
      toolContext: { requestBinding: rb },
    });

    // Swap back to [A, B] and accumulate 35 subsequent lore reads via continueAgentLoop (36 total!)
    state.modules = [state.modules[1], state.modules[0]]; // [A, B]
    let nextCharLore = 1;
    while (nextCharLore <= 35 && loopRes.continuation) {
      loopRes = await continueAgentLoop({
        api: app.api,
        adapter: ad,
        continuation: loopRes.continuation,
        additionalCalls: 2,
        callModel: async () => {
          if (nextCharLore <= 35) {
            const batchTools = [];
            for (let k = 0; k < 5 && nextCharLore <= 35; k++, nextCharLore++) {
              batchTools.push({ tool: 'read_item', args: { kind: 'lorebook', scope: 'character', loreIndex: nextCharLore } });
            }
            return '```risuhelper-tool\n' + JSON.stringify(batchTools) + '\n```';
          }
          return proposalBlock({
            action: 'update_lorebook',
            scope: 'module',
            moduleIndex: 1,
            loreIndex: 0,
            edits: [{ before: 'shared_line', after: 'CORRUPTED_B' }],
          });
        },
        toolContext: { requestBinding: rb },
      });
    }
    if (loopRes.continuation) {
      loopRes = await continueAgentLoop({
        api: app.api,
        adapter: ad,
        continuation: loopRes.continuation,
        additionalCalls: 2,
        callModel: async () => proposalBlock({
          action: 'update_lorebook',
          scope: 'module',
          moduleIndex: 1,
          loreIndex: 0,
          edits: [{ before: 'shared_line', after: 'CORRUPTED_B' }],
        }),
        toolContext: { requestBinding: rb },
      });
    }
    assert.ok(loopRes.readLorePins.length >= 36, `32e: expected >=36 accumulated lore pins, got ${loopRes.readLorePins.length}`);
    const badProp = loopRes.previewedProposals[0];
    assert.ok(badProp, '32e: proposal card must be returned');
    assert.equal(badProp.preview.ok, false, '32e: relocated A liveModuleIndex:1 pin must survive 35+ lore reads and reject index-1 B edit');
    assert.equal(badProp.preview.code, 'TARGET_CHANGED');
    assert.ok(state.modules[1].lorebook[0].content.includes('Beta'), '32e: B lorebook must stay untouched');

    // Also verify conversation storage round-trip preserves relocated pin across 36+ pins
    const serializedMsg = serializeMessageForStorage({
      role: 'assistant',
      content: 'test',
      _readLorePins: loopRes.readLorePins,
      proposals: [],
    });
    const deserializedMsg = deserializeMessageFromStorage(JSON.parse(JSON.stringify(serializedMsg)));
    const reloadedPins = deserializedMsg._readLorePins;
    assert.ok(
      Array.isArray(reloadedPins) && reloadedPins.some(p => p.moduleId === 'A' && p.liveModuleIndices?.includes(1)),
      '32e: conversation persistence must preserve relocated A liveModuleIndex:1 pin'
    );
    await app.destroy();
  }

  // 32g) M3: Sparse arrays and own `undefined` container properties fail closed with TARGET_CHANGED
  {
    // Sparse chat.message
    for (const op of ['delete', 'edit', 'toggle_disabled', 'bookmark']) {
      const h = makeHost();
      const m = h.state.chars[0].chats[0].message;
      h.state.chars[0].chats[0].message = [m[0], , m[1]];
      const prop = {
        action: 'manage_chat_messages',
        operation: op,
        messageIndex: 0,
        ...(op === 'edit' ? { content: 'x' } : {}),
      };
      await assert.rejects(
        () => h.ad.previewProposal(prop, { targetKind: 'chat_messages' }),
        (err) => err?.code === 'TARGET_CHANGED',
        `32g: sparse chat.message must reject ${op}`
      );
      await h.app.destroy();
    }

    // Sparse hypaV3Data.summaries
    for (const op of ['add', 'edit', 'remove']) {
      const h = makeHost();
      const s = h.state.chars[0].chats[0].hypaV3Data.summaries;
      h.state.chars[0].chats[0].hypaV3Data.summaries = [s[0], , s[1]];
      const prop = {
        action: 'update_memory',
        memoryType: 'hypaV3',
        operation: op,
        ...(op === 'add' ? { text: 'new' } : { summaryIndex: 0, ...(op === 'edit' ? { text: 'ed' } : {}) }),
      };
      await assert.rejects(
        () => h.ad.previewProposal(prop, { targetKind: 'chat_memory' }),
        (err) => err?.code === 'TARGET_CHANGED',
        `32g: sparse hypaV3Data.summaries must reject ${op}`
      );
      await h.app.destroy();
    }

    // Own `hypaV3Data: undefined`, `hypaV3Data.summaries: undefined`, `hypaV2Data: undefined`, `message: undefined`
    {
      const h = makeHost();
      h.state.chars[0].chats[0].hypaV3Data = undefined;
      assert.equal(Object.hasOwn(h.state.chars[0].chats[0], 'hypaV3Data'), true);
      await assert.rejects(
        () => h.ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'first' }, { targetKind: 'chat_memory' }),
        (err) => err?.code === 'TARGET_CHANGED',
        '32g: own hypaV3Data: undefined must reject'
      );
      h.state.chars[0].chats[0].hypaV3Data = { summaries: undefined, metrics: {} };
      await assert.rejects(
        () => h.ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV3', operation: 'add', text: 'first' }, { targetKind: 'chat_memory' }),
        (err) => err?.code === 'TARGET_CHANGED',
        '32g: own hypaV3Data.summaries: undefined must reject'
      );
      h.state.chars[0].chats[0].hypaV2Data = undefined;
      await assert.rejects(
        () => h.ad.previewProposal({ action: 'update_memory', memoryType: 'hypaV2', summaryIndex: 0, text: 'x' }, { targetKind: 'chat_memory' }),
        (err) => err?.code === 'TARGET_CHANGED',
        '32g: own hypaV2Data: undefined must reject'
      );
      h.state.chars[0].chats[0].message = undefined;
      await assert.rejects(
        () => h.ad.previewProposal({ action: 'manage_chat_messages', operation: 'edit', messageIndex: 0, content: 'x' }, { targetKind: 'chat_messages' }),
        (err) => err?.code === 'TARGET_CHANGED',
        '32g: own message: undefined must reject'
      );
      await h.app.destroy();
    }
  }

  // 32h) M4: Fallback Undo compares exact conflict operation identities (not just conflict counts)
  {
    const { state, api, app, ad } = makeHost(undefined, { noSetCurrentChat: true });
    const prop = {
      action: 'manage_chat_messages',
      operation: 'bookmark',
      messageIndex: 0,
      bookmarked: true,
      bookmarkNote: 'note-orig',
    };
    const pre = await ad.previewProposal(prop, { targetKind: 'chat_messages' });
    const appRes = await ad.applyProposal(prop, { targetKind: 'chat_messages' }, { hostBinding: pre.hostBinding });
    assert.equal(appRes.ok, true);
    // Change bookmarkNote before Undo -> initial revertOps has 1 revert (bookmarked) + 1 conflict (bookmarkNote)
    state.chars[0].chats[0].message[0].bookmarkNote = 'note-changed';

    const origSetChat = ad._setChat.bind(ad);
    const origGetChar = api.getChar;
    const origGetCharacter = api.getCharacter;
    let inSetChat = false;
    let swappedConflict = false;
    ad._setChat = async (...args) => {
      inSetChat = true;
      try {
        return await origSetChat(...args);
      } finally {
        inSetChat = false;
      }
    };
    const withConflictSwap = (fn) => async (...a) => {
      if (inSetChat && !swappedConflict) {
        swappedConflict = true;
        // Restore bookmarkNote and change bookmarked -> SAME conflict count (1) & reverted count (1), DIFFERENT field!
        state.chars[0].chats[0].message[0].bookmarkNote = 'note-orig';
        state.chars[0].chats[0].message[0].bookmarked = false;
      }
      return fn(...a);
    };
    api.getChar = withConflictSwap(origGetChar);
    api.getCharacter = withConflictSwap(origGetCharacter);
    await assert.rejects(
      () => ad.undo(appRes.undoId),
      (err) => err?.code === 'TARGET_CHANGED',
      '32h: swapped conflict field during fallback Undo must fail closed with TARGET_CHANGED'
    );
    ad._setChat = origSetChat;
    api.getChar = origGetChar;
    api.getCharacter = origGetCharacter;
    assert.equal(swappedConflict, true);
    assert.equal(state.chars[0].chats[0].message[0].bookmarkNote, 'note-orig', '32h: bookmarkNote must not be overwritten');
    assert.equal(state.chars[0].chats[0].message[0].bookmarked, false);
    await app.destroy();
  }

  // 32i) M5: With `structuredClone` unavailable, structured fallback preserves Map/Set/Uint8Array across Apply & Undo
  {
    const { state, app, ad } = makeHost();
    state.chars[0].chats[0].hypaV3Data.metrics = new Map([['score', 42]]);
    const savedStructuredClone = globalThis.structuredClone;
    try {
      globalThis.structuredClone = undefined;
      const clonedSample = cloneDeep({
        m: new Map([['k', new Set([1, 2])]]),
        b: new Uint8Array([9, 8, 7]),
        d: new Date(1700000000000),
        r: /abc/gi,
      });
      assert.ok(clonedSample.m instanceof Map);
      assert.ok(clonedSample.m.get('k') instanceof Set);
      assert.ok(clonedSample.b instanceof Uint8Array);
      assert.deepEqual([...clonedSample.b], [9, 8, 7]);
      assert.ok(clonedSample.d instanceof Date);
      assert.ok(clonedSample.r instanceof RegExp);

      for (const prop of [
        { action: 'manage_chat_messages', operation: 'edit', messageIndex: 0, content: 'no-sc-edited' },
        { action: 'manage_chat_messages', operation: 'delete', messageIndex: 1 },
      ]) {
        const pre = await ad.previewProposal(prop, { targetKind: 'chat_messages' });
        assert.equal(pre.ok, true);
        const wr = await ad.applyProposal(prop, { targetKind: 'chat_messages' }, { hostBinding: pre.hostBinding });
        assert.equal(wr.ok, true);
        assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `32i (${prop.operation}): Apply must preserve Map without structuredClone`);
        assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('score'), 42);
        const u = await ad.undo(wr.undoId);
        assert.equal(u.ok, true);
        assert.ok(state.chars[0].chats[0].hypaV3Data.metrics instanceof Map, `32i (${prop.operation}): Undo must preserve Map without structuredClone`);
        assert.equal(state.chars[0].chats[0].hypaV3Data.metrics.get('score'), 42);
      }
    } finally {
      globalThis.structuredClone = savedStructuredClone;
      await app.destroy();
    }
  }
});

test('33. Review #29 H1..H4 & M1..M3: cross-kind canonical module pins, ambiguity-preserving lore dedup, Undo message-journal alignment, 257-read overflow sentinel, shared ArrayBuffer fallback clone, lossless folder Undo, and O(N) ID-less module discovery', async () => {
  const mkMod = (id, name, needle) => ({
    id,
    name,
    namespace: `ns_${id}`,
    description: `Desc ${needle}`,
    lorebook: [{ comment: `Lore_${id}`, key: `k_${id}`, content: `Lore ${needle} shared_line` }],
    regex: [{ comment: `Rx_${id}`, in: `in_${id}`, out: `out_${id} shared_line`, type: 'editoutput' }],
    trigger: [{ type: 'start', effect: [{ type: 'triggerlua', code: `-- ${needle} lua\nlocal shared_line = 1` }] }],
  });
  const makeHost = (modules = [mkMod('A', 'ModA', 'Alpha'), mkMod('B', 'ModB', 'Beta'), mkMod('C', 'ModC', 'Gamma')], opts = {}) => {
    const state = {
      ci: 0,
      chars: [{
        chaId: 'CHAR_33',
        name: 'Char33',
        chatPage: 0,
        globalLore: [],
        chatFolders: [{ id: 'f1', name: 'Folder1', folded: false }, { id: 'f2', name: 'Folder2', folded: false }],
        chats: [{
          id: 'CHAT_33',
          name: 'Main33',
          folderId: 'f1',
          message: [
            { role: 'user', data: 'msg-first-unique', disabled: false, bookmarked: false },
            { role: 'user', data: 'msg-second-unique', disabled: true, bookmarked: true },
          ],
        }],
      }],
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => { if (patch.modules) state.modules = patch.modules; if (patch.characters) state.chars = patch.characters; },
      setDatabaseLite: async (patch) => { if (patch.modules) state.modules = patch.modules; if (patch.characters) state.chars = patch.characters; },
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => state.chars[state.ci].chatPage,
      getCharacter: async () => state.chars[state.ci],
      getChar: async () => state.chars[state.ci],
      setCharacter: async (c) => { state.chars[state.ci] = c; },
      setChar: async (c) => { state.chars[state.ci] = c; },
      getCharacterFromIndex: async (i) => state.chars[i] || null,
      setCharacterToIndex: async (i, c) => { state.chars[i] = c; },
      getChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      getCurrentChat: async () => state.chars[state.ci].chats[state.chars[state.ci].chatPage],
      ...(opts.noSetCurrentChat ? {} : {
        setChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
        setCurrentChat: async (c) => { state.chars[state.ci].chats[state.chars[state.ci].chatPage] = c; },
        setChatToIndex: async (ci, ch, c) => { state.chars[ci].chats[ch] = c; },
      }),
      getChatFromIndex: async (ci, ch) => state.chars[ci]?.chats?.[ch] || null,
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;
    return { state, api, app, ad: app.adapter };
  };
  const req = { charIndex: 0, charId: 'CHAR_33', chatIndex: 0, chatId: 'CHAT_33', moduleIndex: 2, moduleId: 'C' };
  const block = (...calls) => '```risuhelper-tool\n' + JSON.stringify(calls) + '\n```';

  // 33a (H1): Cross-kind discovery & read pins resolve canonical module index 0 -> A (never B) after [A,B,C] -> [B,A,C]
  {
    const rr = (kind, i) => ({ tool: 'read_item', args: { kind, scope: 'module', moduleIndex: i, regexIndex: 0, loreIndex: 0 } });
    const list = { tool: 'list_items', args: { kind: 'module' } };
    const upd = (kind, i) => kind === 'lua'
      ? { action: 'update_lua', scope: 'module', moduleIndex: i, edits: [{ before: 'local shared_line = 1', after: 'local shared_line = 5' }] }
      : kind === 'delete_regex'
        ? { action: 'delete_regex', scope: 'module', moduleIndex: i, regexIndex: 0 }
        : { action: 'update_lorebook', scope: 'module', moduleIndex: i, loreIndex: 0, edits: [{ before: 'shared_line', after: 'changed' }] };
    for (const [first, kind] of [[rr('lorebook', 0), 'lua'], [rr('lua', 0), 'lorebook'], [rr('module', 0), 'lua'], [rr('module', 0), 'lorebook'], [rr('module', 0), 'delete_regex']]) {
      const h = makeHost();
      let step = 0;
      const steps = [
        () => block(first),
        () => { const [a, b, ...rest] = h.state.modules; h.state.modules = [b, a, ...rest]; return block(list); },
        () => proposalBlock(upd(kind, 0)),
      ];
      const r = await runAgentLoop({
        adapter: h.ad,
        initialMessages: [{ role: 'user', content: 'edit ModA' }],
        pinnedCtx: { targetKind: 'general', requestBinding: req, strictEntryBoundLore: true },
        maxCalls: 3,
        callModel: async () => steps[step++](),
      });
      const item = r.previewedProposals?.[0];
      assert.equal(item?.preview?.ok, true, `33a (${first.args.kind}->${kind}): must preview on A`);
      assert.equal(item?.preview?.hostBinding?.moduleId, 'A', `33a (${first.args.kind}->${kind}): must bind A`);
      const wr = await h.ad.applyProposal(item.proposal, item.preview.target, { hostBinding: item.preview.hostBinding });
      assert.equal(wr.ok, true);
      const modB = h.state.modules.find((m) => m.id === 'B');
      assert.equal(modB.regex.length, 1);
      assert.ok(modB.lorebook[0].content.includes('shared_line'));
      assert.ok(modB.trigger[0].effect[0].code.includes('= 1'));
      await h.app.destroy();
    }
  }

  // 33b (H2): Lore pin deduplication retains newly observed ambiguity (`exactUniqueAtCapture === false`)
  {
    const h = makeHost();
    const modA = h.state.modules[0];
    modA.lorebook = [{ comment: 'DupLore', key: 'dk', content: 'line1\nline2\nline3' }];
    let step = 0;
    const steps = [
      () => block({ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 } }),
      () => {
        modA.lorebook.push({ comment: 'DupLore', key: 'dk', content: 'line1\nline2\nline3', custom: 'copy' });
        return block({ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, startLine: 1 } });
      },
      () => {
        modA.lorebook.shift();
        return proposalBlock({ action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, edits: [{ before: 'line2', after: 'EDITED' }] });
      },
    ];
    const r = await runAgentLoop({
      adapter: h.ad,
      initialMessages: [{ role: 'user', content: 'edit lore' }],
      pinnedCtx: { targetKind: 'general', requestBinding: req, strictEntryBoundLore: true },
      maxCalls: 3,
      callModel: async () => steps[step++](),
    });
    assert.equal(r.previewedProposals?.[0]?.preview?.ok, false);
    assert.equal(r.previewedProposals?.[0]?.preview?.code, 'TARGET_CHANGED');
    await h.app.destroy();
  }

  // 33c (H3): Fallback Undo with numeric chatId and string chatId + slot-following id modifies exact verified message
  {
    for (const op of ['toggle_disabled', 'bookmark']) {
      for (const mode of ['number', 'both']) {
        const h = makeHost(undefined, { noSetCurrentChat: true });
        const chat = h.state.chars[0].chats[0];
        chat.message.forEach((m, i) => {
          m.chatId = mode === 'number' ? 101 + i : 'm' + i;
          if (mode === 'both') m.id = 'slot' + i;
        });
        const prop = { action: 'manage_chat_messages', operation: op, messageIndex: 0 };
        const pre = await h.ad.previewProposal(prop, { targetKind: 'chat_messages' });
        const wr = await h.ad.applyProposal(prop, { targetKind: 'chat_messages' }, { hostBinding: pre.hostBinding });
        assert.equal(wr.ok, true);
        let during = false, fired = false;
        const origSet = h.ad._setChat.bind(h.ad);
        h.ad._setChat = async (...a) => { during = true; try { return await origSet(...a); } finally { during = false; } };
        const origGet = h.api.getCharacter;
        h.api.getCharacter = async (...a) => {
          if (during && !fired) {
            fired = true;
            chat.message.reverse();
            if (mode === 'both') chat.message.forEach((m, i) => { m.id = 'slot' + i; });
          }
          return origGet(...a);
        };
        const u = await h.ad.undo(wr.undoId);
        assert.equal(fired, true);
        assert.equal(u.ok, true);
        const key = op === 'toggle_disabled' ? 'disabled' : 'bookmarked';
        assert.equal(chat.message.find((m) => m.chatId === (mode === 'number' ? 101 : 'm0'))[key], false);
        assert.equal(chat.message.find((m) => m.chatId === (mode === 'number' ? 102 : 'm1'))[key], true);
        await h.app.destroy();
      }
    }
  }

  // 33d (H4): 257 module lore reads evict index 0 into sentinel -> fails closed before & after storage round-trip
  {
    const h = makeHost();
    h.state.modules[0].lorebook = Array.from({ length: 257 }, (_, i) => ({
      id: `L_${i}`,
      comment: `Entry_${i}`,
      key: `k_${i}`,
      content: `Body ${i} editable_shared_token`,
    }));
    const track = createReadTrackingState();
    for (let i = 0; i < 257; i += 6) {
      const calls = [];
      for (let j = i; j < Math.min(257, i + 6); j++) {
        calls.push({ tool: 'read_item', args: { kind: 'lorebook', scope: 'module', moduleIndex: 0, loreIndex: j } });
      }
      const batch = await executeReadToolBatch(h.ad, calls, { requestBinding: req, readLorePins: track.readLorePins, readItemPins: track.readItemPins });
      applyReadBatchToTrackingState(track, batch);
    }
    const [e0, e1, ...rest] = h.state.modules[0].lorebook;
    h.state.modules[0].lorebook = [e1, e0, ...rest];
    const prop = { action: 'update_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0, edits: [{ before: 'editable_shared_token', after: 'CORRUPTED' }] };
    const pre = await h.ad.previewProposal(prop, { targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 }, { requestBinding: req, readLorePins: track.readLorePins, readItemPins: track.readItemPins });
    assert.equal(pre.ok, false);
    assert.equal(pre.code, 'TARGET_CHANGED');
    const ser = serializeMessageForStorage({ role: 'assistant', content: 'x', readLorePins: track.readLorePins });
    const deser = deserializeMessageFromStorage(ser);
    const preDeser = await h.ad.previewProposal(prop, { targetKind: 'module_lorebook', moduleIndex: 0, loreIndex: 0 }, { requestBinding: req, readLorePins: deser._readLorePins, readItemPins: track.readItemPins });
    assert.equal(preDeser.ok, false);
    assert.equal(preDeser.code, 'TARGET_CHANGED');
    await h.app.destroy();
  }

  // 33e (M1): Fallback clone preserves shared ArrayBuffer, view offset, and Map key identity
  {
    const origSC = globalThis.structuredClone;
    globalThis.structuredClone = undefined;
    try {
      const bytes = new Uint8Array([44, 55, 66, 77, 88]);
      const view = new Uint8Array(bytes.buffer, 1, 3);
      const metrics = { bytes, view, scores: new Map([[view, 'ok']]) };
      const cloned = cloneDeep(metrics);
      assert.equal(cloned.view.byteOffset, 1);
      assert.equal(cloned.view.buffer.byteLength, 5);
      assert.equal(cloned.view.buffer === cloned.bytes.buffer, true);
      assert.equal(cloned.scores.get(cloned.view), 'ok');
    } finally {
      globalThis.structuredClone = origSC;
    }
  }

  // 33f (M2): Folder final sparse check + Map metadata & own folderId:undefined lossless Undo
  {
    const delProp = { action: 'organize_chat_folders', operation: 'delete_folder', folderId: 'f1' };
    const h1 = makeHost();
    const pre1 = await h1.ad.previewProposal(delProp, { targetKind: 'character' });
    const origGet = h1.api.getCharacterFromIndex;
    let injected = false;
    h1.api.getCharacterFromIndex = async (i) => {
      const ch = await origGet(i);
      if (!injected) {
        injected = true;
        ch.chatFolders = [ch.chatFolders[0], , ch.chatFolders[1]]; // eslint-disable-line no-sparse-arrays
      }
      return ch;
    };
    await assert.rejects(
      () => h1.ad.applyProposal(delProp, { targetKind: 'character' }, { hostBinding: pre1.hostBinding }),
      (e) => e?.code === 'TARGET_CHANGED'
    );
    await h1.app.destroy();

    const h2 = makeHost();
    h2.state.chars[0].chatFolders[0].meta = new Map([['k', 'v']]);
    const pre2 = await h2.ad.previewProposal(delProp, { targetKind: 'character' });
    const wr2 = await h2.ad.applyProposal(delProp, { targetKind: 'character' }, { hostBinding: pre2.hostBinding });
    assert.equal(wr2.ok, true);
    const u2 = await h2.ad.undo(wr2.undoId);
    assert.equal(u2.ok, true);
    assert.ok(h2.state.chars[0].chatFolders[0].meta instanceof Map);
    assert.equal(h2.state.chars[0].chatFolders[0].meta.get('k'), 'v');
    await h2.app.destroy();

    const h3 = makeHost();
    h3.state.chars[0].chats[0].folderId = undefined;
    const mvProp = { action: 'organize_chat_folders', operation: 'move_chats', folderId: 'f2', chatIndices: [0] };
    const pre3 = await h3.ad.previewProposal(mvProp, { targetKind: 'character' });
    const wr3 = await h3.ad.applyProposal(mvProp, { targetKind: 'character' }, { hostBinding: pre3.hostBinding });
    assert.equal(wr3.ok, true);
    const u3 = await h3.ad.undo(wr3.undoId);
    assert.equal(u3.ok, true);
    assert.equal(Object.hasOwn(h3.state.chars[0].chats[0], 'folderId'), true);
    assert.equal(h3.state.chars[0].chats[0].folderId, undefined);
    await h3.app.destroy();
  }

  // 33g (M3): 200 ID-less 16KiB modules zero-match search stays linear (<100ms)
  {
    const bigLore = 'x'.repeat(16384);
    const mods200 = Array.from({ length: 200 }, (_, i) => ({
      name: `Mod_${i}`,
      namespace: `ns_${i}`,
      description: `Desc_${i}`,
      lorebook: [{ comment: `L_${i}`, key: `k_${i}`, content: bigLore + i }],
      regex: [],
      trigger: [],
    }));
    const h = makeHost(mods200);
    const t0 = performance.now();
    await executeReadToolBatch(h.ad, [{ tool: 'search_workspace', args: { scope: 'all', query: 'zzzero' } }], { requestBinding: req });
    const dt = performance.now() - t0;
    assert.ok(dt < 100, `33g: 200-module zero-match search should be <100ms, got ${dt.toFixed(1)}ms`);
    await h.app.destroy();
  }
});

test('34. Review #30 H1, H2 & relocated delete_lorebook: staged module lorebook rewrite, module_asset preview-to-Apply identity binding, and relocated module delete_lorebook Apply', async () => {
  const mkLongLore = (label) => Array.from({ length: 120 }, (_, i) => `${label} paragraph line ${i + 1} with world details and narrative text.`).join('\n');
  const mkMod = (id, name, label) => ({
    id,
    name,
    namespace: `ns_${id}`,
    description: `Desc ${label}`,
    lorebook: [{ id: `LORE_${id}_0`, comment: `Lore_${id}`, key: `k_${id}`, content: mkLongLore(label) }],
    regex: [],
    trigger: [],
    assets: [],
  });
  const makeHost = (modules = [mkMod('A', 'ModA', 'ALPHA'), mkMod('B', 'ModB', 'BETA'), mkMod('C', 'ModC', 'GAMMA')]) => {
    const state = {
      ci: 0,
      chars: [{ chaId: 'CHAR_34', name: 'Char34', chatPage: 0, globalLore: [], chats: [{ id: 'CHAT_34', name: 'Main34', message: [] }] }],
      modules: structuredClone(modules),
    };
    const api = {
      getDatabase: async () => ({ characters: state.chars, modules: state.modules, enabledModules: [] }),
      setDatabase: async (patch) => { if (patch.modules) state.modules = patch.modules; if (patch.characters) state.chars = patch.characters; },
      setDatabaseLite: async (patch) => { if (patch.modules) state.modules = patch.modules; if (patch.characters) state.chars = patch.characters; },
      getCurrentCharacterIndex: async () => state.ci,
      getCurrentChatIndex: async () => 0,
      getCharacter: async () => state.chars[state.ci],
      getChar: async () => state.chars[state.ci],
      setCharacter: async (c) => { state.chars[state.ci] = c; },
      setChar: async (c) => { state.chars[state.ci] = c; },
      getCharacterFromIndex: async (i) => state.chars[i] || null,
      setCharacterToIndex: async (i, c) => { state.chars[i] = c; },
      getChat: async () => state.chars[state.ci].chats[0],
      getCurrentChat: async () => state.chars[state.ci].chats[0],
      saveAsset: async () => 'asset_sky_saved_1',
      getPersona: async () => null,
      getPlugins: async () => [],
      requestPluginPermission: async () => true,
      pluginStorage: createMemoryStorage(),
    };
    const app = new RisuHelperApp(api, createMockDocument());
    app.adapter._dbWritePermission = true;
    app.adapter._capabilities = { ...(app.adapter._capabilities || {}), saveAsset: true };
    return { state, api, app, ad: app.adapter };
  };
  const req = { charIndex: 0, charId: 'CHAR_34', chatIndex: 0, chatId: 'CHAT_34', moduleIndex: 2, moduleId: 'C' };

  // 34a (H1): Staged chunked_rewrite of canonical module lorebook after [A,B,C]->[B,A,C] and after removing A ([A,B,C]->[B,C] rewriting B)
  for (const scenario of ['swap_A_B', 'remove_A_rewrite_B']) {
    const h = makeHost();
    const listBatch = await executeReadToolBatch(h.ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: req });
    const discPins = listBatch.itemReadPins || [];
    const targetCanonicalIdx = scenario === 'swap_A_B' ? 0 : 1;
    const expectedModId = scenario === 'swap_A_B' ? 'A' : 'B';
    const untouchedModId = scenario === 'swap_A_B' ? 'B' : 'C';
    const expectedLabel = scenario === 'swap_A_B' ? 'ALPHA' : 'BETA';

    if (scenario === 'swap_A_B') {
      const [a, b, ...rest] = h.state.modules;
      h.state.modules = [b, a, ...rest];
    } else {
      h.state.modules.shift();
    }

    const plan = {
      mode: 'chunked_rewrite',
      goal: `Rewrite ${expectedModId}`,
      target: { kind: 'lorebook', scope: 'module', moduleIndex: targetCanonicalIdx, loreIndex: 0 },
      step2Tasks: [],
      step3Estimate: 2,
      chunkSizeChars: 4000,
    };
    const seenChunkPrompts = [];
    let chunkNo = 0;
    const res = await runStagedPipeline({
      adapter: h.ad,
      plan,
      pinnedCtx: { targetKind: 'general', requestBinding: req, strictEntryBoundLore: true },
      initialReadItemPins: discPins,
      confirmLargePlan: false,
      callModel: async (_api, msgs) => {
        chunkNo++;
        const promptText = msgs.map((m) => String(m.content || '')).join('\n');
        seenChunkPrompts.push(promptText);
        return `REWRITTEN_${expectedModId}_CHUNK_${chunkNo}`;
      },
    });
    assert.ok(seenChunkPrompts.length > 0 && seenChunkPrompts.every((p) => p.includes(expectedLabel)), `34a (${scenario}): every chunk must read ${expectedLabel}`);
    const item = res.previewedProposals?.[0];
    assert.equal(item?.preview?.ok, true, `34a (${scenario}): preview must succeed on ${expectedModId}, got ${JSON.stringify(item?.preview)}`);
    assert.equal(item?.preview?.hostBinding?.moduleId, expectedModId);
    const wr = await h.ad.applyProposal(item.proposal, item.preview.target, { hostBinding: item.preview.hostBinding });
    assert.equal(wr.ok, true);
    assert.ok(h.state.modules.find((m) => m.id === expectedModId).lorebook[0].content.includes(`REWRITTEN_${expectedModId}_CHUNK_1`));
    assert.ok(!h.state.modules.find((m) => m.id === untouchedModId).lorebook[0].content.includes('REWRITTEN_'));
    await h.app.destroy();
  }

  // 34b (H2): register_asset (module_asset) preserves ModA identity across [A,B,C]->[B,A,C] reorder between preview and Apply
  {
    const h = makeHost();
    const listBatch = await executeReadToolBatch(h.ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: req });
    const prop = {
      action: 'register_asset',
      mode: 'module_asset',
      moduleIndex: 0,
      name: 'sky',
      mimeType: 'image/svg+xml',
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    };
    const pre = await h.ad.previewProposal(prop, { targetKind: 'general' }, { requestBinding: req, readItemPins: listBatch.itemReadPins });
    assert.equal(pre.ok, true);
    assert.ok(pre.label.includes('ModA'));
    assert.equal(pre.hostBinding?.moduleId, 'A');

    // Reorder [A, B, C] -> [B, A, C] BEFORE Apply!
    const [a, b, ...rest] = h.state.modules;
    h.state.modules = [b, a, ...rest];

    const wr = await h.ad.applyProposal(prop, pre.target, { hostBinding: pre.hostBinding, requestBinding: req, readItemPins: listBatch.itemReadPins });
    assert.equal(wr.ok, true);
    const modA = h.state.modules.find((m) => m.id === 'A');
    const modB = h.state.modules.find((m) => m.id === 'B');
    assert.equal(modA.assets.length, 1, '34b: sky asset must be registered on ModA');
    assert.equal(modA.assets[0][0], 'sky');
    assert.equal(modB.assets.length, 0, '34b: ModB must remain untouched');
    const u = await h.ad.undo(wr.undoId);
    assert.equal(u.ok, true);
    assert.equal(h.state.modules.find((m) => m.id === 'A').assets.length, 0, '34b: Undo removes asset from ModA');
    await h.app.destroy();
  }

  // 34c (Non-blocking observation): Relocated module delete_lorebook previewed on ModA applies cleanly to ModA
  {
    const h = makeHost();
    const listBatch = await executeReadToolBatch(h.ad, [{ tool: 'list_items', args: { kind: 'module' } }], { requestBinding: req });
    const [a, b, ...rest] = h.state.modules;
    h.state.modules = [b, a, ...rest];
    const delProp = { action: 'delete_lorebook', scope: 'module', moduleIndex: 0, loreIndex: 0 };
    const pre = await h.ad.previewProposal(delProp, { targetKind: 'general' }, { requestBinding: req, readItemPins: listBatch.itemReadPins });
    assert.equal(pre.ok, true);
    assert.equal(pre.hostBinding?.moduleId, 'A');
    const wr = await h.ad.applyProposal(delProp, pre.target, { hostBinding: pre.hostBinding, requestBinding: req, readItemPins: listBatch.itemReadPins });
    assert.equal(wr.ok, true);
    assert.equal(h.state.modules.find((m) => m.id === 'A').lorebook.length, 0);
    assert.equal(h.state.modules.find((m) => m.id === 'B').lorebook.length, 1);
    await h.app.destroy();
  }
});
