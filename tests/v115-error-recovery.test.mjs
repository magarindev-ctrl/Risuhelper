// Tests for v1.1.5 LLM Error Recovery:
// - Sequential tail deletion from the last message backwards (recoverable until confirmed / 확정 전까지)
// - Protection of committed (확정됨) changes and compacted summary boundary
// - Inline edit & resend (including attachment removal) and 1-click resend when the last message is a user message
// - 1-click immediate retry on a failed LLM response

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootBundle, createMemoryStorage, proposalBlock } from './helpers/boot-bundle.mjs';
import { CONVERSATIONS_STORAGE_KEY } from '../src/version.js';

function freshCharacter() {
  return {
    chaId: 'char-v115-1',
    name: '유나',
    desc: '원본 설명',
    firstMessage: '안녕!',
    globalLore: [],
    customscript: [],
    triggerscript: [],
    chats: [{ id: 'c1', name: '1부', note: '', message: [], localLore: [] }],
  };
}

function makeFakePngBytes(width = 64, height = 48) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ]);
}

function makeFakeFile({ name, type = '', bytes, text }) {
  const data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(text ?? ''));
  return {
    name,
    type,
    size: data.byteLength,
    async arrayBuffer() {
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    },
  };
}

function fireElementEvent(el, type, event = {}) {
  const listeners = el?.listeners?.get(type) || [];
  const ev = { preventDefault() {}, stopPropagation() {}, target: el, ...event };
  for (const fn of listeners) fn(ev);
}

test('v1.1.5: LLM failure enables sequential tail deletion, LIFO restore/restore-all before commit, and persists after commit', async () => {
  const state = { character: freshCharacter() };
  const storage = createMemoryStorage();
  let callCount = 0;

  const booted = await bootBundle({
    state,
    storage,
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async () => {
      callCount++;
      if (callCount === 1) return { type: 'success', result: '첫 번째 정상 응답입니다.' };
      return { type: 'fail', result: 'Upstream 503 Service Unavailable' };
    },
  });

  // Turn 1 succeeds: last normal assistant reply (no applied proposals) offers compact `삭제` right away, with no recovery bar yet
  await booted.send('첫 번째 질문');
  await booted.waitFor(() => booted.bodyText().includes('첫 번째 정상 응답입니다.'), 'turn 1 reply');
  assert.equal(booted.doc.querySelector('.rh-recovery-bar'), null);
  assert.ok(booted.doc.querySelector('.rh-btn-delete-last'), 'normal unapplied last assistant reply can be deleted');
  assert.equal(booted.doc.querySelector('.rh-btn-delete-last').textContent, '삭제');

  // Deleting normal assistant reply works and can be restored cleanly before commit
  booted.doc.querySelector('.rh-btn-delete-last').click();
  await booted.tick(15);
  assert.ok(booted.doc.querySelector('.rh-btn-edit-last-user'), 'deleting normal reply exposes edit+resend on user1');
  booted.doc.querySelector('.rh-btn-restore-one').click();
  await booted.tick(15);
  assert.equal(booted.doc.querySelector('.rh-recovery-bar'), null);
  assert.ok(booted.bodyText().includes('첫 번째 정상 응답입니다.'), 'normal reply restored');

  // Turn 2 fails: error bubble offers immediate retry & sequential tail delete
  await booted.send('두 번째 질문');
  await booted.waitFor(() => booted.bodyText().includes('503 Service Unavailable'), 'turn 2 error');
  assert.ok(booted.doc.querySelector('.rh-btn-retry-failed'), 'immediate retry button shown');
  assert.ok(booted.doc.querySelector('.rh-btn-delete-last'), 'delete last button shown');

  // Step 1: Delete failed assistant message -> last message is now user2 with edit/resend/delete
  booted.doc.querySelector('.rh-btn-delete-last').click();
  await booted.tick(20);
  assert.ok(booted.doc.querySelector('.rh-recovery-bar'), 'recovery bar shown while unconfirmed');
  assert.match(booted.doc.querySelector('.rh-recovery-title').textContent, /1건 삭제 대기/);
  assert.ok(booted.doc.querySelector('.rh-btn-edit-last-user'), 'last user message shows edit+resend');
  assert.ok(booted.doc.querySelector('.rh-btn-resend-last-user'), 'last user message shows resend');

  // Step 2 & 3: Delete user2 and assistant1 sequentially backwards
  booted.doc.querySelector('.rh-btn-delete-last-more').click();
  await booted.tick(15);
  assert.match(booted.doc.querySelector('.rh-recovery-title').textContent, /2건 삭제 대기/);
  assert.ok(!booted.bodyText().includes('두 번째 질문'), 'user2 deleted from view');

  booted.doc.querySelector('.rh-btn-delete-last-more').click();
  await booted.tick(15);
  assert.match(booted.doc.querySelector('.rh-recovery-title').textContent, /3건 삭제 대기/);
  assert.ok(!booted.bodyText().includes('첫 번째 정상 응답입니다.'), 'assistant1 deleted from view');

  // Storage still retains original 4 messages before confirmation (확정 전)
  const storedBeforeCommit = JSON.parse(storage.data[CONVERSATIONS_STORAGE_KEY]);
  assert.equal(storedBeforeCommit.conversations[0].messages.length, 4);

  // Restore 1 step (LIFO) -> assistant1 comes back
  booted.doc.querySelector('.rh-btn-restore-one').click();
  await booted.tick(15);
  assert.match(booted.doc.querySelector('.rh-recovery-title').textContent, /2건 삭제 대기/);
  assert.ok(booted.bodyText().includes('첫 번째 정상 응답입니다.'), 'assistant1 restored');

  // Restore all -> user2 & failed assistant2 come back and recovery bar disappears
  booted.doc.querySelector('.rh-btn-restore-all').click();
  await booted.tick(15);
  assert.equal(booted.doc.querySelector('.rh-recovery-bar'), null);
  assert.ok(booted.bodyText().includes('503 Service Unavailable'), 'failed assistant2 restored');

  // Now delete only the failed assistant2 and click ✓ 삭제 확정 -> persists 3 messages ending with user2
  booted.doc.querySelector('.rh-btn-delete-last').click();
  await booted.tick(15);
  booted.doc.querySelector('.rh-btn-commit-delete').click();
  await booted.waitFor(() => booted.doc.querySelector('.rh-recovery-bar') === null, 'recovery bar closed after commit');

  const storedAfterCommit = JSON.parse(storage.data[CONVERSATIONS_STORAGE_KEY]);
  assert.equal(storedAfterCommit.conversations[0].messages.length, 3);
  assert.equal(storedAfterCommit.conversations[0].messages[2].role, 'user');
  assert.equal(storedAfterCommit.conversations[0].messages[2].content, '두 번째 질문');

  // Reloading panel still shows edit+resend on trailing user2!
  const reloaded = await bootBundle({
    state,
    storage,
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async () => ({ type: 'success', result: 'ok' }),
  });
  await reloaded.waitFor(() => Boolean(reloaded.doc.querySelector('.rh-btn-edit-last-user')), 'reloaded trailing user edit button');
  assert.ok(reloaded.doc.querySelector('.rh-btn-resend-last-user'));
});

test('v1.1.5: editing last user message (with attachment removal) resends cleanly without duplicating user message', async () => {
  const state = { character: freshCharacter() };
  const storage = createMemoryStorage();
  const llmCalls = [];

  const booted = await bootBundle({
    state,
    storage,
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async ({ messages }) => {
      llmCalls.push(messages);
      if (llmCalls.length === 1) return { type: 'success', result: '네, 준비됐습니다.' };
      if (llmCalls.length === 2) return { type: 'fail', result: 'Model does not support image inputs' };
      return { type: 'success', result: '수정된 텍스트 요청을 정상 처리했습니다!' };
    },
  });

  // Turn 1 succeeds
  await booted.send('준비됐어?');
  await booted.waitFor(() => llmCalls.length === 1 && booted.bodyText().includes('네, 준비됐습니다.'), 'turn 1');

  // Turn 2: paste PNG image + send -> fails due to image
  const input = booted.doc.querySelector('.rh-composer-input');
  const pastedPng = makeFakeFile({ name: 'shot.png', type: 'image/png', bytes: makeFakePngBytes() });
  fireElementEvent(input, 'paste', {
    clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedPng }], files: [] },
  });
  await booted.waitFor(() => Boolean(booted.doc.querySelector('.rh-attach-thumb')), 'pasted thumb');
  await booted.send('이 스샷 봐줘');
  await booted.waitFor(() => booted.bodyText().includes('Vision 입력을 지원하는지 확인'), 'turn 2 vision failure');

  // Delete failed assistant response
  booted.doc.querySelector('.rh-btn-delete-last').click();
  await booted.tick(20);

  // Open inline editor on last user message
  booted.doc.querySelector('.rh-btn-edit-last-user').click();
  await booted.tick(20);
  const editArea = booted.doc.querySelector('.rh-user-edit-textarea');
  assert.ok(editArea, 'inline user edit textarea rendered');
  assert.equal(editArea.value, '이 스샷 봐줘');
  const removeAttBtn = booted.doc.querySelector('.rh-user-edit-att-remove');
  assert.ok(removeAttBtn, 'attached image removable in inline editor');

  // Remove the image that caused vision error, edit text, and resend!
  removeAttBtn.click();
  await booted.tick(15);
  assert.equal(booted.doc.querySelector('.rh-user-edit-att-remove'), null, 'attachment removed from edit draft');

  const updatedArea = booted.doc.querySelector('.rh-user-edit-textarea');
  updatedArea.value = '이미지 빼고 텍스트로 질문할게';
  booted.doc.querySelector('.rh-btn-resend-submit').click();
  await booted.waitFor(() => llmCalls.length === 3 && booted.bodyText().includes('수정된 텍스트 요청을 정상 처리했습니다!'), 'resent reply');

  // Verify LLM call #3 has exact clean history: [system, user1, assistant1, edited_user2] with NO multimodals and NO error turn!
  const sent = llmCalls[2];
  assert.equal(sent.length, 4);
  assert.equal(sent[1].content, '준비됐어?');
  assert.equal(sent[2].content, '네, 준비됐습니다.');
  assert.equal(sent[3].content, '이미지 빼고 텍스트로 질문할게');
  assert.equal(sent[3].multimodals, undefined);
  // Staged deletions auto-finalized on resend
  assert.equal(booted.doc.querySelector('.rh-recovery-bar'), null);
});

test('v1.1.5: 1-click immediate retry on failed turn & 1-click resend on last user message work without duplicates', async () => {
  const state = { character: freshCharacter() };
  const llmCalls = [];

  const booted = await bootBundle({
    state,
    storage: createMemoryStorage(),
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async ({ messages }) => {
      llmCalls.push(messages);
      if (llmCalls.length === 1) return { type: 'fail', result: '429 Rate Limit' };
      return { type: 'success', result: '재시도 성공 응답!' };
    },
  });

  await booted.send('짧게 인사해 줘');
  await booted.waitFor(() => booted.bodyText().includes('429 Rate Limit'), 'rate limit error');

  booted.doc.querySelector('.rh-btn-retry-failed').click();
  await booted.waitFor(() => llmCalls.length === 2 && booted.bodyText().includes('재시도 성공 응답!'), 'retry succeeded');

  // No duplicate user message in history
  assert.equal(llmCalls[1].filter(m => m.role === 'user').length, 1);
  assert.equal(llmCalls[1].at(-1).content, '짧게 인사해 줘');
});

test('v1.1.5: applied proposal messages are protected from tail deletion (even before commit), and unlock after Undo', async () => {
  const state = { character: freshCharacter() };
  const storage = createMemoryStorage();
  let callCount = 0;

  const booted = await bootBundle({
    state,
    storage,
    extraApi: {
      getDatabase: async () => ({ characters: [structuredClone(state.character)], personas: [], modules: [], theme: '' }),
    },
    runLLMModel: async () => {
      callCount++;
      if (callCount === 1) {
        return {
          type: 'success',
          result: '설명을 업데이트합니다.\n\n' + proposalBlock({
            action: 'update_field',
            field: 'desc',
            title: '설명 보강',
            content: '보강된 캐릭터 설명',
          }),
        };
      }
      return { type: 'success', result: '추가 안내 응답입니다.' };
    },
  });

  // Turn 1: apply proposal (do NOT commit yet) -> immediately protected from deletion!
  await booted.send('설명 보강해 줘');
  await booted.waitFor(() => booted.buttons('적용').length > 0, 'apply btn');
  assert.ok(booted.doc.querySelector('.rh-btn-delete-last'), 'deletable before clicking Apply');
  await booted.click('적용');
  assert.equal(state.character.desc, '보강된 캐릭터 설명');
  assert.equal(booted.doc.querySelector('.rh-btn-delete-last'), null, 'protected immediately once applied');

  // Turn 2: normal reply -> delete Turn 2 assistant + user -> stops at applied Turn 1 assistant
  await booted.send('추가 안내해 줘');
  await booted.waitFor(() => booted.bodyText().includes('추가 안내 응답입니다.'), 'turn 2 reply');
  booted.doc.querySelector('.rh-btn-delete-last').click();
  await booted.tick(15);
  booted.doc.querySelector('.rh-btn-delete-last-more').click();
  await booted.tick(15);

  assert.equal(booted.doc.querySelector('.rh-btn-delete-last-more'), null, 'cannot delete past applied message');
  assert.ok(booted.doc.querySelector('.rh-msg-locked'), 'locked badge shown on applied message during deletion');
  assert.match(booted.doc.querySelector('.rh-recovery-lock').textContent, /적용한 변경이 포함된 대화는 삭제할 수 없습니다/);

  // Undoing Turn 1's applied change makes Turn 1 deletable again!
  await booted.clickConfirm(/^되돌리기$/);
  assert.equal(state.character.desc, '원본 설명');
  assert.ok(booted.doc.querySelector('.rh-btn-delete-last'), 'deletable again after Undo');
  assert.ok(booted.doc.querySelector('.rh-btn-delete-last-more'), 'can continue deleting after Undo');
});
