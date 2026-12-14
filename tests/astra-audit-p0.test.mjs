import test from 'node:test';
import assert from 'node:assert/strict';
import { bootBundle, createMemoryStorage, proposalBlock } from './helpers/boot-bundle.mjs';
import { createMockDocument } from './helpers/mock-document.mjs';
import { RisuHelperApp } from '../src/ui.js';
import { newPresetState } from '../src/preset-engine.js';
import { normalizePreset } from '../src/preset-format.js';
import {
  createEmptyStore,
  createConversation,
  upsertConversation,
  normalizeConversationStore,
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

test('H-04: preset mode post-budget trimming inside runAgentLoop marks contentTruncated and blocks overwrite', async () => {
  const state = makeBaseState();
  state.character.desc = 'DESC-BEGIN-' + 'f'.repeat(9000) + '-ENDING_A';
  const api = {
    getCharacter: async () => structuredClone(state.character),
    setCharacter: async (c) => { state.character = structuredClone(c); },
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    runLLMModel: async () => proposalBlock({ action: 'replace_text', title: 'preset replace', content: 'OVERWRITTEN' }),
  };

  const app = new RisuHelperApp(api, createMockDocument());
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

  await app.sendMessage('Revise the description');
  const lastMsg = app.messages.at(-1);
  assert.equal(lastMsg.proposals.length, 1);
  assert.equal(lastMsg.proposals[0].pinnedTarget?.contentTruncated, true, 'preset post-budget trim must set contentTruncated');
  assert.equal(lastMsg.proposals[0].preview?.ok, false, 'replace_text must be blocked after preset budget trim');
  await app.destroy();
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
