// SPDX-License-Identifier: GPL-3.0-only
// Regression tests for LLM completion notification + chime sound settings (default OFF).

import test from 'node:test';
import assert from 'node:assert/strict';

import { CompletionNotifier, buildCompletionNoticeText } from '../src/notifier.js';
import { FocusTracker, inspectFocusedElement } from '../src/focus-detector.js';
import { RisuHelperApp } from '../src/ui.js';
import { createMockDocument } from './helpers/mock-document.mjs';

function makeMockAudioAndNotifWin({ initialPermission = 'default', grantOnRequest = true } = {}) {
  const audioLog = {
    created: 0,
    resumed: 0,
    closed: 0,
    oscillators: [],
  };
  const notifLog = {
    permissionRequests: 0,
    shown: [],
    closed: 0,
  };

  class MockAudioContext {
    constructor() {
      audioLog.created++;
      this.state = 'suspended';
      this.currentTime = 1.0;
      this.destination = { id: 'dest' };
    }
    async resume() {
      audioLog.resumed++;
      this.state = 'running';
    }
    async close() {
      audioLog.closed++;
      this.state = 'closed';
    }
    createOscillator() {
      const rec = { type: 'sine', freq: null, startedAt: null, stoppedAt: null };
      audioLog.oscillators.push(rec);
      return {
        set type(v) { rec.type = v; },
        get type() { return rec.type; },
        frequency: {
          setValueAtTime(val) { rec.freq = val; },
        },
        connect() {},
        start(t) { rec.startedAt = t; },
        stop(t) { rec.stoppedAt = t; },
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }

  let currentPerm = initialPermission;
  class MockNotification {
    constructor(title, opts = {}) {
      this.title = title;
      this.opts = opts;
      this.onclick = null;
      notifLog.shown.push(this);
    }
    close() {
      notifLog.closed++;
    }
    static get permission() { return currentPerm; }
    static async requestPermission() {
      notifLog.permissionRequests++;
      currentPerm = grantOnRequest ? 'granted' : 'denied';
      return currentPerm;
    }
  }

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    focusCalled: 0,
    focus() { this.focusCalled++; },
    AudioContext: MockAudioContext,
    Notification: MockNotification,
  };

  return { win, audioLog, notifLog };
}

function makeMockHostRootDoc() {
  const appended = [];
  let seq = 1;
  const makeEl = (tag) => {
    const el = {
      tag,
      attrs: {},
      style: '',
      text: '',
      listeners: new Map(),
      removed: false,
      async setAttribute(k, v) { this.attrs[k] = String(v); },
      async setStyleAttribute(s) { this.style = String(s); },
      async setTextContent(t) { this.text = String(t); },
      async addEventListener(type, fn) {
        const id = `l_${seq++}`;
        this.listeners.set(id, { type, fn });
        return id;
      },
      async removeEventListener(_type, id) { this.listeners.delete(id); },
      async remove() {
        this.removed = true;
        const idx = appended.indexOf(this);
        if (idx >= 0) appended.splice(idx, 1);
      },
    };
    return el;
  };
  const body = {
    async appendChild(el) { appended.push(el); },
  };
  const rootDoc = {
    appended,
    async querySelector(sel) {
      if (sel === 'body') return body;
      if (sel === 'title') return { async textContent() { return 'RisuAI'; } };
      return null;
    },
    async querySelectorAll(sel) {
      const list = sel.includes('x-risuhelper-toast')
        ? appended.filter(e => e.attrs['x-risuhelper-toast'] !== undefined)
        : [];
      return {
        async length() { return list.length; },
        async at(i) { return list[i] || null; },
      };
    },
    async createElement(tag) { return makeEl(tag); },
    async addEventListener() { return `d_${seq++}`; },
    async removeEventListener() {},
  };
  return rootDoc;
}

function makeTestApp({ win, rootDoc = null, runLLMModel }) {
  const store = new Map();
  const char = {
    type: 'character',
    chaId: 'c0',
    name: 'Aria',
    desc: '설명',
    firstMessage: '안녕',
    alternateGreetings: [],
    globalLore: [],
    customscript: [],
    triggerscript: [],
    chats: [{ id: 'ch0', name: '채팅', note: '', scriptstate: {}, localLore: [], message: [] }],
  };
  const api = {
    pluginStorage: {
      async getItem(k) { return store.has(k) ? store.get(k) : null; },
      async setItem(k, v) { store.set(k, v); },
    },
    async getRuntimeInfo() { return { apiVersion: '3.0', platform: 'web', saveMethod: 'local' }; },
    async getCurrentCharacterIndex() { return 0; },
    async getCurrentChatIndex() { return 0; },
    async getCharacter() { return structuredClone(char); },
    async getChatFromIndex() { return structuredClone(char.chats[0]); },
    async getDatabase() { return { temperature: 80, personas: [], modules: [] }; },
    async getRootDocument() { return rootDoc; },
    async registerButton() { return { id: 'b1' }; },
    async registerSetting() { return { id: 's1' }; },
    async showContainer() {},
    async hideContainer() {},
    async runLLMModel(arg) { return await runLLMModel(arg); },
  };

  const doc = createMockDocument();
  doc.defaultView = win;
  const app = new RisuHelperApp(api, doc);
  return { app, doc, store };
}

test('CompletionNotifier builds clean summary text, plays Web Audio chime, fires silent OS notification, and cleans up on dispose', async () => {
  const { win, audioLog, notifLog } = makeMockAudioAndNotifWin({ initialPermission: 'default', grantOnRequest: true });
  const notifier = new CompletionNotifier({ win });

  const noticeWithProps = buildCompletionNoticeText({
    content: '설명',
    proposals: [{ proposal: { title: '캐릭터 설명 다듬기' } }],
  });
  assert.equal(noticeWithProps.title, 'RisuHelper · 응답 완료');
  assert.match(noticeWithProps.body, /제안 1건.*캐릭터 설명 다듬기/);

  const noticePlain = buildCompletionNoticeText({ content: '```json\n{}\n```\n**테스트** 답변입니다.' }, { kind: 'continue_search' });
  assert.equal(noticePlain.title, 'RisuHelper · 이어서 탐색 완료');
  assert.equal(noticePlain.body, '테스트 답변입니다.');

  assert.equal(notifier.getBrowserPermissionState(), 'default');
  assert.equal(await notifier.requestBrowserPermission(), 'granted');
  assert.equal(notifLog.permissionRequests, 1);

  assert.equal(notifier.unlockAudio(), true);
  const chime = await notifier.playChime();
  assert.equal(chime.played, true);
  assert.deepEqual(audioLog.oscillators.map(o => o.freq), [1046.5, 1318.5, 1568]);

  let clicked = false;
  const shown = notifier.showBrowserNotification({
    title: noticeWithProps.title,
    body: noticeWithProps.body,
    silent: true,
    onClick: () => { clicked = true; },
  });
  assert.equal(shown.shown, true);
  assert.equal(notifLog.shown.length, 1);
  assert.equal(notifLog.shown[0].opts.silent, true);

  notifLog.shown[0].onclick();
  assert.equal(clicked, true);
  assert.equal(win.focusCalled, 1);

  notifier.dispose();
  assert.equal(audioLog.closed, 1);
});

test('RisuHelperApp defaults notifyOnComplete to OFF (no sound/notification on LLM completion until enabled in Settings)', async () => {
  const { win, audioLog, notifLog } = makeMockAudioAndNotifWin({ initialPermission: 'granted' });
  const { app, doc, store } = makeTestApp({
    win,
    runLLMModel: async () => '일반 응답 완료입니다.',
  });
  app.isOpen = true;
  app.render();

  assert.equal(app.settings.notifyOnComplete, false, 'notifyOnComplete must default to OFF');
  assert.equal(app.settings.notifySound, true, 'notifySound sub-option defaults to ON when feature is enabled');

  // 1. With default OFF, LLM completion triggers ZERO chime and ZERO browser notification
  await app.sendMessage('안녕');
  assert.equal(audioLog.oscillators.length, 0, 'default OFF must not play sound');
  assert.equal(notifLog.shown.length, 0, 'default OFF must not fire browser notification');
  assert.equal(app.toastText, '', 'default OFF must not show completion toast');

  // 2. Open Settings and verify controls render with default OFF state
  app.settingsOpen = true;
  app.render();
  const findByAttr = (root, attr, val) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (n.attributes?.[attr] === val) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return out;
  };
  const notifyCb = findByAttr(doc.body, 'data-setting', 'notifyOnComplete')[0];
  const soundCb = findByAttr(doc.body, 'data-setting', 'notifySound')[0];
  const testBtn = findByAttr(doc.body, 'data-action', 'test-notify')[0];
  assert.ok(notifyCb, 'notifyOnComplete checkbox must exist in Settings');
  assert.ok(soundCb, 'notifySound checkbox must exist in Settings');
  assert.ok(testBtn, 'test-notify button must exist in Settings');
  assert.equal(notifyCb.checked, false);
  assert.equal(soundCb.disabled, true, 'sound sub-checkbox is disabled while notifyOnComplete is OFF');

  // 3. Toggle notifyOnComplete ON via Settings checkbox -> saves setting & enables sound sub-checkbox
  notifyCb.checked = true;
  await notifyCb.listeners.get('change')[0]({ target: notifyCb });
  assert.equal(app.settings.notifyOnComplete, true);
  assert.equal(JSON.parse(store.get('risuhelper_state_v1')).notifyOnComplete, true);
  const soundCbAfter = findByAttr(doc.body, 'data-setting', 'notifySound')[0];
  assert.equal(soundCbAfter.disabled, false);

  // 4. Send LLM message with notifyOnComplete ON + notifySound ON -> plays chime + OS notification + panel toast
  await app.sendMessage('두 번째 질문');
  assert.equal(audioLog.oscillators.length, 3, 'chime must play 3 tones on completion');
  assert.equal(notifLog.shown.length, 1, 'browser notification must fire on completion');
  assert.match(app.toastText, /🔔 응답 완료/);

  // 5. Turn off notifySound only -> notification still fires, no extra chime tones played
  const soundCbMute = findByAttr(doc.body, 'data-setting', 'notifySound')[0];
  soundCbMute.checked = false;
  await soundCbMute.listeners.get('change')[0]({ target: soundCbMute });
  assert.equal(app.settings.notifySound, false);
  await app.sendMessage('세 번째 질문');
  assert.equal(audioLog.oscillators.length, 3, 'muted sound must not play additional chimes');
  assert.equal(notifLog.shown.length, 2, 'visual/browser notification still fires when sound is muted');

  // 6. Test button works cleanly
  app.settings.notifySound = true;
  await app.testCompletionNotification();
  assert.equal(audioLog.oscillators.length, 6, 'test button plays chime');
  assert.match(app.toastText, /테스트 완료/);

  await app.destroy();
  assert.equal(audioLog.closed, 1);
});

test('Closed panel shows clickable host-page banner on LLM completion and errors do not trigger completion alert', async () => {
  const { win, audioLog, notifLog } = makeMockAudioAndNotifWin({ initialPermission: 'denied' });
  const rootDoc = makeMockHostRootDoc();
  let shouldFail = false;
  const { app } = makeTestApp({
    win,
    rootDoc,
    runLLMModel: async () => {
      if (shouldFail) throw new Error('API timeout');
      return '백그라운드 응답 도착!';
    },
  });
  app.tracker.rootDoc = rootDoc;
  app.settings.notifyOnComplete = true;
  app.settings.notifySound = true;
  app.isOpen = false; // User closed panel while waiting

  // 1. Successful completion while closed -> chime + host-page banner mounted
  await app.sendMessage('백그라운드 요청');
  assert.equal(audioLog.oscillators.length, 3);
  assert.equal(notifLog.shown.length, 0, 'denied browser notification falls back cleanly');
  assert.equal(rootDoc.appended.length, 1, 'host-page banner mounted when panel is closed');
  const toastEl = rootDoc.appended[0];
  assert.equal(toastEl.attrs['x-risuhelper-toast'], '1');
  assert.match(toastEl.text, /🔔 응답 완료.*백그라운드 응답 도착/);

  // Clicking host toast dismisses it and opens RisuHelper
  let opened = false;
  app.open = async () => { opened = true; };
  const clickListener = [...toastEl.listeners.values()].find(l => l.type === 'click');
  assert.ok(clickListener);
  clickListener.fn();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(opened, true);
  assert.equal(rootDoc.appended.length, 0);

  // 2. Failed LLM request does NOT play chime or show completion banner
  shouldFail = true;
  await app.sendMessage('실패할 요청');
  assert.equal(audioLog.oscillators.length, 3, 'failed response must not play chime');
  assert.equal(rootDoc.appended.length, 0, 'failed response must not show completion banner');

  // 3. inspectFocusedElement ignores [x-risuhelper-toast] elements
  const focusInfo = await inspectFocusedElement({
    async querySelector() {
      return {
        async nodeName() { return 'BUTTON'; },
        async getOuterHTML() { return '<button x-risuhelper-toast="1">🔔 응답 완료</button>'; },
      };
    },
  });
  assert.equal(focusInfo, null);

  await app.destroy();
});
