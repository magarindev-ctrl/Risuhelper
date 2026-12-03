// Tests for v1.2.2 PC & Mobile floating chip right-wall magnetic attach/detach,
// single-click (main panel) vs double-click (Spotlight Quick-Ask widget), and bundled E2E flows.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FocusTracker,
  normalizeChipPos,
  normalizeQuickWidgetPos,
  clampQuickWidgetRect,
  buildChipStyle,
  shouldSnapToRightWall,
} from '../src/focus-detector.js';
import { STYLES } from '../src/style.js';
import { bootBundle, createMemoryStorage, proposalBlock, tick } from './helpers/boot-bundle.mjs';

function createMockRootDoc({ width = 1280, height = 800, initialRect = { left: 600, top: 400, width: 148, height: 36 } } = {}) {
  const docListeners = new Map();
  const chipListeners = new Map();
  let nextId = 1;
  const state = {
    width,
    height,
    chipMounted: false,
    chipText: '',
    chipStyle: '',
    chipRect: { ...initialRect },
    removedCount: 0,
  };

  const chipNode = {
    attrs: {},
    async setAttribute(k, v) { this.attrs[k] = v; },
    async setStyleAttribute(s) { state.chipStyle = s; },
    async setTextContent(t) { state.chipText = t; },
    async getBoundingClientRect() { return { ...state.chipRect }; },
    async addEventListener(evt, fn) {
      const id = `chip-${evt}-${nextId++}`;
      chipListeners.set(evt, fn);
      return id;
    },
    async removeEventListener() {},
    async remove() {
      state.chipMounted = false;
      state.removedCount++;
    },
  };

  const rootDoc = {
    async getBoundingClientRect() { return { width: state.width, height: state.height, top: 0, left: 0 }; },
    async querySelector(sel) {
      if (sel === 'body') {
        return {
          async appendChild() { state.chipMounted = true; },
        };
      }
      return null;
    },
    async querySelectorAll() { return { async length() { return 0; }, async at() { return null; } }; },
    async createElement() { return chipNode; },
    async addEventListener(type, fn) {
      const id = `doc-${type}-${nextId++}`;
      docListeners.set(id, { type, fn });
      return id;
    },
    async removeEventListener(_type, id) { docListeners.delete(id); },
  };

  const fireDoc = (type, ev = {}) => {
    for (const entry of docListeners.values()) {
      if (entry.type === type) entry.fn({ type, ...ev });
    }
  };
  const fireChip = (type, ev = {}) => {
    const fn = chipListeners.get(type);
    if (fn) fn({ type, ...ev });
  };

  return { rootDoc, state, chipNode, chipListeners, docListeners, fireDoc, fireChip };
}

test('normalizeChipPos, buildChipStyle, and shouldSnapToRightWall handle right-wall edge state cleanly', () => {
  assert.deepEqual(normalizeChipPos({ edge: 'right', top: 240.4 }), { edge: 'right', top: 240 });
  assert.deepEqual(normalizeChipPos({ edge: 'right', top: null }), { edge: 'right', top: null });

  const dockedStyle = buildChipStyle({ pos: { edge: 'right', top: 240 }, dragging: false });
  assert.match(dockedStyle, /right:0px;top:240px;/);
  assert.match(dockedStyle, /border-radius:12px 0 0 12px;/);
  assert.match(dockedStyle, /border-right:none;/);

  const centeredDocked = buildChipStyle({ pos: { edge: 'right', top: null }, dragging: false });
  assert.match(centeredDocked, /right:0px;top:50%;transform:translateY\(-50%\);/);

  // Floating drag rightward near right edge snaps; staying mid-screen does not
  assert.equal(shouldSnapToRightWall({ rawLeft: 860, chipW: 148, pointerX: 1005, viewW: 1024, dx: 200 }), true);
  assert.equal(shouldSnapToRightWall({ rawLeft: 400, chipW: 148, pointerX: 470, viewW: 1024, dx: 50 }), false);
  // Dragging straight up from default right:14px does NOT accidentally snap
  assert.equal(shouldSnapToRightWall({ rawLeft: 862, chipW: 148, pointerX: 920, viewW: 1024, dx: 0 }), false);
});

test('FocusTracker supports PC and Mobile right-wall magnetic attach, vertical slide, and pull-left detach', async () => {
  // 1. PC viewport (1280x800)
  const pc = createMockRootDoc({
    width: 1280,
    height: 800,
    initialRect: { left: 600, top: 380, width: 148, height: 36 },
  });
  let lastMove = null;
  const tracker = new FocusTracker(
    { async getRootDocument() { return pc.rootDoc; } },
    {
      showFloatingChip: true,
      onChipMove: (pos) => { lastMove = pos; },
    }
  );
  assert.equal(await tracker.start(), true);
  await tracker.updateChipLabel({ labelText: '캐릭터 설명' });
  assert.equal(pc.state.chipText, '⋮⋮ ✨ 캐릭터 설명');

  // Drag rightward to right wall -> snaps magnetically
  pc.fireChip('pointerdown', { clientX: 660, clientY: 398, button: 0 });
  await tick(10);
  pc.fireDoc('pointermove', { clientX: 1265, clientY: 320, buttons: 1 });
  await tick(20);
  assert.match(pc.state.chipStyle, /right:0px;/, 'live drag should preview snapped right-wall tab');
  assert.equal(pc.state.chipText, '‹\n✨', 'snapped right-wall tab shows slim chevron+sparkle label');

  pc.fireDoc('pointerup', { clientX: 1265, clientY: 320 });
  await tick(20);
  assert.deepEqual(lastMove, { edge: 'right', top: 302 });
  assert.match(pc.state.chipStyle, /right:0px;top:302px;/);
  assert.equal(pc.state.chipText, '‹\n✨');

  // Focus label updates while docked on right wall must NOT widen the slim tab
  await tracker.updateChipLabel({ labelText: '첫 메시지' });
  assert.equal(pc.state.chipText, '‹\n✨');

  // Vertical slide along right wall (small horizontal drift, big vertical move) keeps it attached
  pc.state.chipRect = { left: 1250, top: 302, width: 30, height: 60 };
  lastMove = null;
  pc.fireChip('pointerdown', { clientX: 1265, clientY: 330, button: 0 });
  await tick(10);
  pc.fireDoc('pointermove', { clientX: 1260, clientY: 180, buttons: 1 });
  await tick(20);
  pc.fireDoc('pointerup', { clientX: 1260, clientY: 180 });
  await tick(20);
  assert.deepEqual(lastMove, { edge: 'right', top: 152 });
  assert.equal(pc.state.chipText, '‹\n✨');

  // Pull left >= 36px from right wall -> detaches back to floating pill with latest label!
  pc.state.chipRect = { left: 1250, top: 152, width: 30, height: 60 };
  lastMove = null;
  pc.fireChip('pointerdown', { clientX: 1265, clientY: 180, button: 0 });
  await tick(10);
  pc.fireDoc('pointermove', { clientX: 1020, clientY: 220, buttons: 1 });
  await tick(20);
  assert.match(pc.state.chipStyle, /border-radius:999px;/, 'pulling left immediately morphs back into floating pill');
  assert.equal(pc.state.chipText, '⋮⋮ ✨ 첫 메시지', 'detaching restores the latest focus context label');

  pc.fireDoc('pointerup', { clientX: 1020, clientY: 220 });
  await tick(20);
  assert.ok(lastMove && Number.isFinite(lastMove.left) && Number.isFinite(lastMove.top));
  assert.equal(lastMove.edge, undefined);
  assert.match(pc.state.chipStyle, /left:\d+px;top:\d+px;/);

  await tracker.stop();

  // 2. Mobile viewport (390x640) using touch events + reload height clamping
  const mob = createMockRootDoc({
    width: 390,
    height: 640,
    initialRect: { left: 180, top: 300, width: 148, height: 36 },
  });
  let mobMove = null;
  const mobTracker = new FocusTracker(
    { async getRootDocument() { return mob.rootDoc; } },
    {
      showFloatingChip: true,
      chipPos: { edge: 'right', top: 900 }, // saved on taller PC screen -> must clamp on 640px mobile
      onChipMove: (pos) => { mobMove = pos; },
    }
  );
  assert.equal(await mobTracker.start(), true);
  assert.equal(mobTracker.chipPos.edge, 'right');
  assert.ok(mobTracker.chipPos.top <= 640 - 60 - 8, 'saved right-wall top must clamp to shorter mobile viewport');
  assert.equal(mob.state.chipText, '‹\n✨');

  // Mobile touch pull-left detaches from right wall
  mob.state.chipRect = { left: 360, top: mobTracker.chipPos.top, width: 30, height: 60 };
  mob.fireChip('touchstart', { touches: [{ clientX: 375, clientY: 500 }] });
  await tick(10);
  mob.fireDoc('touchmove', { touches: [{ clientX: 210, clientY: 420 }] });
  await tick(20);
  mob.fireDoc('touchend', { changedTouches: [{ clientX: 210, clientY: 420 }] });
  await tick(20);
  assert.ok(mobMove && Number.isFinite(mobMove.left) && mobMove.edge === undefined, 'mobile touch pull-left detaches chip');
  assert.match(mob.state.chipText, /^⋮⋮ ✨ /, 'detaching restores floating pill label');

  // Mobile touch drag back to right edge re-attaches
  mob.state.chipRect = { left: mobMove.left, top: mobMove.top, width: 148, height: 36 };
  mobMove = null;
  mob.fireChip('touchstart', { touches: [{ clientX: 210, clientY: 420 }] });
  await tick(10);
  mob.fireDoc('touchmove', { touches: [{ clientX: 378, clientY: 360 }] });
  await tick(20);
  mob.fireDoc('touchend', { changedTouches: [{ clientX: 378, clientY: 360 }] });
  await tick(20);
  assert.ok(mobMove && mobMove.edge === 'right', 'mobile touch drag to right wall snaps chip');
  assert.equal(mob.state.chipText, '‹\n✨');

  await mobTracker.stop();
});

test('FocusTracker distinguishes single-click (main) vs double-click (quick ask) cleanly on PC, mobile, and right-wall tab without synthetic mouse false positives', async () => {
  const mock = createMockRootDoc({
    width: 390,
    height: 844,
    initialRect: { left: 360, top: 360, width: 30, height: 60 },
  });
  let singleCount = 0;
  let doubleCount = 0;
  const tracker = new FocusTracker(
    { async getRootDocument() { return mock.rootDoc; } },
    {
      showFloatingChip: true,
      chipPos: { edge: 'right', top: 360 },
      doubleClickMs: 80,
      onChipClick: () => { singleCount++; },
      onChipDoubleClick: () => { doubleCount++; },
    }
  );
  assert.equal(await tracker.start(), true);

  // 1. Mobile single tap + browser synthetic compatibility mousedown/mouseup/click -> MUST fire singleCount ONCE, doubleCount 0!
  mock.fireChip('pointerdown', { clientX: 375, clientY: 390, pointerType: 'touch', button: 0 });
  mock.fireChip('touchstart', { touches: [{ clientX: 375, clientY: 390 }] });
  mock.fireDoc('pointerup', { clientX: 375, clientY: 390 });
  mock.fireDoc('touchend', { changedTouches: [{ clientX: 375, clientY: 390 }] });
  await tick(30);
  // Synthetic mobile compatibility mouse events arrive ~30ms after touchend
  mock.fireChip('mousedown', { clientX: 375, clientY: 390, button: 0 });
  mock.fireDoc('mouseup', { clientX: 375, clientY: 390 });
  mock.fireChip('click');
  await tick(90);
  assert.equal(singleCount, 1, 'single mobile tap with synthetic mouse tail must open main once');
  assert.equal(doubleCount, 0, 'synthetic compatibility mousedown must NOT trigger false double-click');

  // 2. Rapid double-tap on right-wall tab -> fires doubleCount ONCE, singleCount unchanged!
  mock.fireChip('pointerdown', { clientX: 375, clientY: 390, pointerType: 'touch', button: 0 });
  mock.fireDoc('pointerup', { clientX: 375, clientY: 390 });
  await tick(25);
  mock.fireChip('pointerdown', { clientX: 376, clientY: 392, pointerType: 'touch', button: 0 });
  mock.fireDoc('pointerup', { clientX: 376, clientY: 392 });
  await tick(110);
  assert.equal(doubleCount, 1, 'rapid double-tap must trigger Quick-Ask callback');
  assert.equal(singleCount, 1, 'double-tap must suppress single-click main open');

  // 3. Touch cancel aborts cleanly without firing single or double click
  mock.fireChip('touchstart', { touches: [{ clientX: 375, clientY: 390 }] });
  mock.fireDoc('touchcancel');
  await tick(100);
  assert.equal(singleCount, 1);
  assert.equal(doubleCount, 1);

  // 4. Tap 1 followed immediately by a drag cancels the pending single-click
  mock.fireChip('pointerdown', { clientX: 375, clientY: 390, button: 0 });
  mock.fireDoc('pointerup', { clientX: 375, clientY: 390 });
  await tick(20);
  mock.fireChip('pointerdown', { clientX: 375, clientY: 390, button: 0 });
  mock.fireDoc('pointermove', { clientX: 375, clientY: 260, buttons: 1 });
  mock.fireDoc('pointerup', { clientX: 375, clientY: 260 });
  await tick(110);
  assert.equal(singleCount, 1, 'starting a drag must cancel pending single-click');
  assert.equal(doubleCount, 1);

  await tracker.stop();
});

test('Bundled dist/risuhelper.js E2E: double-click opens Spotlight Quick-Ask, IME-safe Enter sends & applies proposal, switches to Main, single-click opens Main', async () => {
  const mock = createMockRootDoc({
    width: 1280,
    height: 800,
    initialRect: { left: 1100, top: 690, width: 148, height: 36 },
  });
  let showCalls = 0;
  let hideCalls = 0;
  const state = {
    character: {
      chaId: 'char-quick-1',
      name: '스포트라이트',
      desc: '기존 설명 텍스트',
      firstMessage: '안녕하세요',
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ message: [] }],
    },
  };
  const replyWithProposal = [
    '빠르게 다듬어 보았습니다!',
    proposalBlock({ action: 'replace_text', title: '설명 개선', content: '개선된 설명 텍스트' }),
  ].join('\n');

  const ui = await bootBundle({
    state,
    runLLMModel: async () => replyWithProposal,
    extraApi: {
      async getRootDocument() { return mock.rootDoc; },
      async showContainer() { showCalls++; },
      async hideContainer() { hideCalls++; },
    },
  });

  // Select a target first, then close the panel so we start from the host screen with the floating chip
  await ui.selectTarget('char_field:desc');
  await ui.click('닫기');
  const hidesAfterClose = hideCalls;
  const showsBeforeDbl = showCalls;

  // 1. Double-click floating chip -> opens Spotlight Quick-Ask widget (NOT full drawer)
  mock.fireChip('pointerdown', { clientX: 1140, clientY: 705, button: 0 });
  mock.fireDoc('pointerup', { clientX: 1140, clientY: 705 });
  await tick(40);
  mock.fireChip('pointerdown', { clientX: 1140, clientY: 705, button: 0 });
  mock.fireDoc('pointerup', { clientX: 1140, clientY: 705 });
  await ui.waitFor(() => Boolean(ui.doc.querySelector('.rh-quick-card')), 'Quick-Ask Spotlight card');

  assert.equal(showCalls, showsBeforeDbl + 1);
  assert.equal(ui.doc.querySelector('.rh-drawer'), null, 'double-click must open Quick-Ask widget without main drawer');
  const quickInput = ui.doc.querySelector('.rh-quick-input');
  assert.ok(quickInput, 'Quick-Ask input bar must be mounted');

  // 2. Korean IME composing Enter must NOT submit
  quickInput.value = '설명 다듬어줘';
  for (const fn of quickInput.listeners.get('keydown') || []) {
    fn({ key: 'Enter', isComposing: true, keyCode: 229, preventDefault() {}, stopPropagation() {} });
  }
  await tick(40);
  assert.equal(ui.doc.querySelector('.rh-quick-results'), null, 'IME composing Enter must not submit prematurely');

  // 3. Regular Enter submits -> streams and renders answer + proposal card right inside Spotlight widget
  for (const fn of quickInput.listeners.get('keydown') || []) {
    fn({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {}, stopPropagation() {} });
  }
  await ui.waitFor(() => /빠르게 다듬어 보았습니다/.test(ui.bodyText()), 'Quick-Ask answer rendered');
  assert.ok(ui.doc.querySelector('.rh-quick-results'), 'answer renders inside compact .rh-quick-results');

  // Apply proposal directly inside Quick-Ask widget
  await ui.click('적용');
  assert.equal(state.character.desc, '개선된 설명 텍스트', 'proposal applied right from Quick-Ask widget');

  // 4. Switch seamlessly from Quick-Ask to Main screen preserving the Q&A
  await ui.click('메인 화면 ↗');
  await ui.waitFor(() => Boolean(ui.doc.querySelector('.rh-drawer')), 'main drawer after switching from Quick-Ask');
  assert.equal(ui.doc.querySelector('.rh-quick-card'), null);
  assert.match(ui.bodyText(), /빠르게 다듬어 보았습니다/, 'conversation continues seamlessly in main drawer');

  // 5. Close main drawer, then SINGLE-CLICK floating chip -> opens Main screen (after doubleClickMs window)
  await ui.click('닫기');
  assert.ok(hideCalls > hidesAfterClose);
  mock.fireChip('pointerdown', { clientX: 1140, clientY: 705, button: 0 });
  mock.fireDoc('pointerup', { clientX: 1140, clientY: 705 });
  await ui.waitFor(() => Boolean(ui.doc.querySelector('.rh-drawer')), 'main drawer on single chip click');
  assert.equal(ui.doc.querySelector('.rh-quick-card'), null, 'single-click must open main drawer, not Quick-Ask');

  await ui.unload();
});

test('Bundled dist/risuhelper.js E2E: Quick-Ask closes via Escape & backdrop, and Settings right-wall attach persists across reload', async () => {
  const storage = createMemoryStorage();
  const mock1 = createMockRootDoc({ width: 1280, height: 800 });
  let hideCalls = 0;
  const state = {
    character: {
      chaId: 'char-quick-2',
      name: '벽고정테스트',
      desc: '설명',
      firstMessage: '안녕',
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ message: [] }],
    },
  };

  const ui1 = await bootBundle({
    state,
    storage,
    runLLMModel: async () => 'ok',
    extraApi: {
      async getRootDocument() { return mock1.rootDoc; },
      async hideContainer() { hideCalls++; },
    },
  });

  // 1. Open Quick-Ask via ☰ menu -> Escape closes it
  await ui1.click('☰');
  await ui1.click('⚡ 빠른 질문');
  await ui1.waitFor(() => Boolean(ui1.doc.querySelector('.rh-quick-card')), 'Quick-Ask from menu');
  const hidesBeforeEsc = hideCalls;
  ui1.doc.dispatchEvent('keydown', { key: 'Escape' });
  await tick(30);
  assert.equal(hideCalls, hidesBeforeEsc + 1, 'Escape closes Quick-Ask widget');

  // 2. Open Quick-Ask via double-click -> clicking backdrop closes it
  mock1.fireChip('pointerdown', { clientX: 1140, clientY: 705, button: 0 });
  mock1.fireDoc('pointerup', { clientX: 1140, clientY: 705 });
  await tick(40);
  mock1.fireChip('pointerdown', { clientX: 1140, clientY: 705, button: 0 });
  mock1.fireDoc('pointerup', { clientX: 1140, clientY: 705 });
  await ui1.waitFor(() => Boolean(ui1.doc.querySelector('.rh-quick-card')), 'Quick-Ask reopened');
  const hidesBeforeBackdrop = hideCalls;
  ui1.doc.querySelector('.rh-quick-shell').click();
  await tick(30);
  assert.equal(hideCalls, hidesBeforeBackdrop + 1, 'clicking backdrop closes Quick-Ask widget');

  // 3. Open main -> Settings -> click '⇥ 오른쪽 벽 붙이기' -> snaps chip & saves to storage
  await ui1.reopen();
  await ui1.click('설정');
  await ui1.click('⇥ 오른쪽 벽 붙이기');
  assert.match(mock1.state.chipStyle, /right:0px;top:50%;transform:translateY\(-50%\);/);
  assert.equal(mock1.state.chipText, '‹\n✨');

  const saved = JSON.parse(storage.data.risuhelper_state_v1);
  assert.deepEqual(saved.floatingChipPos, { edge: 'right', top: null });
  await ui1.unload();

  // 4. Reload plugin with persisted storage -> chip starts mounted on the right wall!
  const mock2 = createMockRootDoc({ width: 390, height: 844 });
  const ui2 = await bootBundle({
    state,
    storage,
    runLLMModel: async () => 'ok',
    extraApi: {
      async getRootDocument() { return mock2.rootDoc; },
    },
  });
  assert.match(mock2.state.chipStyle, /right:0px;top:50%;transform:translateY\(-50%\);/, 'reloaded chip restores right-wall attachment');
  assert.equal(mock2.state.chipText, '‹\n✨');
  await ui2.unload();
});

test('Quick-Ask CSS never blurs or dims RisuAI host, and FocusTracker floating widget iframe sizes, moves, resizes, and restores cleanly on PC & Mobile', async () => {
  // 1. Verify Quick-Ask CSS uses zero dim and zero blur
  const quickShellCss = STYLES.match(/\.rh-shell\.rh-quick-shell\s*\{[^}]*\}/);
  assert.ok(quickShellCss, '.rh-shell.rh-quick-shell rule must exist');
  assert.match(quickShellCss[0], /background:\s*transparent;/);
  assert.match(quickShellCss[0], /backdrop-filter:\s*none;/);

  // 2. Verify clampQuickWidgetRect on PC and Mobile
  const pcRect = clampQuickWidgetRect({ pos: null, height: 168, viewW: 1440, viewH: 900 });
  assert.equal(pcRect.width, 500);
  assert.equal(pcRect.height, 168);
  assert.equal(pcRect.left, 470);
  const mobRect = clampQuickWidgetRect({ pos: { left: 999, top: 999 }, height: 172, viewW: 390, viewH: 844 });
  assert.equal(mobRect.width, 374);
  assert.equal(mobRect.left, 8);
  assert.equal(mobRect.top, 844 - 172 - 8);
  assert.deepEqual(normalizeQuickWidgetPos({ left: 42.6, top: 88.2 }), { left: 43, top: 88 });

  // 3. Verify FocusTracker.applyFloatingWidget isolates own iframe (never touches other iframe or <main>) on BOTH PC & Mobile
  const otherStyles = { display: 'block', width: '100%', height: '100%' };
  const myStyles = { display: 'none', width: '100%', height: '100%' };
  const mainStyles = { width: '', maxWidth: '' };
  const myAttrs = {};
  let viewportW = 1440;
  let viewportH = 900;
  const localWin = { innerWidth: 1440 };

  const otherIframe = {
    async getStyle(k) { return otherStyles[k] || ''; },
    async setStyle(k, v) { otherStyles[k] = v; },
    async setAttribute() {},
  };
  const myIframe = {
    async getStyle(k) { return myStyles[k] || ''; },
    async setStyle(k, v) {
      myStyles[k] = v;
      if (k === 'width') {
        const px = parseInt(v, 10);
        localWin.innerWidth = Number.isFinite(px) && String(v).endsWith('px') ? px : viewportW;
      }
    },
    async setAttribute(k, v) { myAttrs[k] = v; },
  };
  const mainEl = {
    async getStyle(k) { return mainStyles[k] || ''; },
    async setStyle(k, v) { mainStyles[k] = v; },
  };
  const chipEl = {
    async setAttribute() {},
    async setStyleAttribute() {},
    async setTextContent() {},
    async getBoundingClientRect() { return { left: 1200, top: 700, width: 140, height: 36 }; },
    async addEventListener() { return 'id'; },
    async removeEventListener() {},
    async remove() {},
  };
  const rootDoc = {
    async getBoundingClientRect() { return { width: viewportW, height: viewportH, top: 0, left: 0 }; },
    async querySelector(sel) {
      if (sel === 'body') return { async appendChild() {} };
      if (sel === 'main') return mainEl;
      if (sel.includes('x-risuhelper-frame') && myAttrs['x-risuhelper-frame'] === '1') return myIframe;
      return null;
    },
    async querySelectorAll(sel) {
      if (sel === 'iframe') {
        const list = [otherIframe, myIframe];
        return { async length() { return list.length; }, async at(i) { return list[i]; } };
      }
      return { async length() { return 0; }, async at() { return null; } };
    },
    async createElement() { return chipEl; },
    async addEventListener() { return 'l1'; },
    async removeEventListener() {},
  };

  const tracker = new FocusTracker({ async getRootDocument() { return rootDoc; } }, { showFloatingChip: true });
  assert.equal(await tracker.start(), true);

  const beforeVisible = await tracker.snapshotVisibleIframes();
  myStyles.display = 'block';
  const pcFloat = await tracker.applyFloatingWidget({
    pos: { left: 120, top: 80 },
    height: 170,
    beforeVisibleIndices: beforeVisible,
    localWin,
  });
  assert.equal(pcFloat.ok, true);
  assert.equal(myStyles.left, '120px');
  assert.equal(myStyles.top, '80px');
  assert.equal(myStyles.width, '500px');
  assert.equal(myStyles.height, '170px');
  assert.equal(myStyles.borderRadius, '16px');
  assert.equal(otherStyles.width, '100%', 'other plugin iframe untouched');
  assert.equal(mainStyles.width, '', '<main> layout untouched so RisuAI stays unshifted and usable');

  // Move floating widget near bottom, then resize taller -> top auto-clamps inside viewport!
  await tracker.commitFloatingWidgetRect({ left: 200, top: 700 });
  assert.equal(myStyles.left, '200px');
  assert.equal(myStyles.top, '700px');
  await tracker.resizeFloatingWidget(420);
  assert.equal(myStyles.height, '420px');
  assert.equal(parseInt(myStyles.top, 10), 900 - 420 - 8, 'expanding height near bottom shifts top up to stay visible');

  // Works on Mobile viewport (390x844) too!
  viewportW = 390;
  viewportH = 844;
  const mobFloat = await tracker.applyFloatingWidget({ pos: null, height: 168, localWin });
  assert.equal(mobFloat.ok, true);
  assert.equal(myStyles.width, '374px');
  assert.equal(myStyles.top, '12px');

  // Releasing restores full-screen clean iframe geometry
  await tracker.releaseFloatingWidget();
  assert.equal(myStyles.width, '100%');
  assert.equal(myStyles.height, '100%');
  assert.equal(myStyles.left, '0');
  assert.equal(myStyles.top, '0px');
  assert.equal(myStyles.borderRadius, '');
  assert.equal(myStyles.boxShadow, '');

  await tracker.stop();
});

test('Bundled dist/risuhelper.js E2E: Quick-Ask opens as non-blocking movable floating iframe, live-syncs RisuAI focus, drags via bar & host, resizes on reply, and persists position across reload', async () => {
  const storage = createMemoryStorage();
  const state = {
    character: {
      chaId: 'char-float-1',
      name: '동시사용테스트',
      desc: '원본 설명',
      firstMessage: '원본 첫 메시지',
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ message: [] }],
    },
  };

  function createHostEnv({ width = 1280, height = 800 } = {}) {
    const docListeners = new Map();
    const chipListeners = new Map();
    let nextId = 1;
    const myStyles = { display: 'none', width: '100%', height: '100%', left: '0', top: '0px' };
    const otherStyles = { display: 'block', width: '100%', height: '100%' };
    const myAttrs = {};
    let currentFocused = null;

    const myIframe = {
      async getStyle(k) { return myStyles[k] || ''; },
      async setStyle(k, v) { myStyles[k] = v; },
      async setAttribute(k, v) { myAttrs[k] = v; },
    };
    const otherIframe = {
      async getStyle(k) { return otherStyles[k] || ''; },
      async setStyle(k, v) { otherStyles[k] = v; },
      async setAttribute() {},
    };
    const chipNode = {
      attrs: {},
      async setAttribute(k, v) { this.attrs[k] = v; },
      async setStyleAttribute() {},
      async setTextContent() {},
      async getBoundingClientRect() { return { left: 1120, top: 690, width: 140, height: 36 }; },
      async addEventListener(evt, fn) {
        chipListeners.set(evt, fn);
        return `chip-${evt}-${nextId++}`;
      },
      async removeEventListener() {},
      async remove() {},
    };

    const makeFocusedTextarea = (placeholder) => {
      const parentNode = {
        async nodeName() { return 'DIV'; },
        async getOuterHTML() { return '<div></div>'; },
        async textContent() { return ''; },
        async innerText() { return ''; },
        async getClassName() { return ''; },
        async getParent() { return null; },
        async getChildren() { return { async length() { return 1; }, async at() { return ta; } }; },
        async querySelector() { return null; },
      };
      const ta = {
        async nodeName() { return 'TEXTAREA'; },
        async getOuterHTML() { return `<textarea placeholder="${placeholder}"></textarea>`; },
        async textContent() { return ''; },
        async innerText() { return ''; },
        async getClassName() { return ''; },
        async getParent() { return parentNode; },
        async getChildren() { return { async length() { return 0; }, async at() { return null; } }; },
        async querySelector() { return null; },
      };
      return ta;
    };

    const rootDoc = {
      async getBoundingClientRect() { return { width, height, top: 0, left: 0 }; },
      async querySelector(sel) {
        if (sel === 'body') return { async appendChild() {} };
        if (sel.includes('x-risuhelper-frame') && myAttrs['x-risuhelper-frame'] === '1') return myIframe;
        if (sel.includes(':focus')) return currentFocused;
        return null;
      },
      async querySelectorAll(sel) {
        if (sel === 'iframe') {
          const list = [otherIframe, myIframe];
          return { async length() { return list.length; }, async at(i) { return list[i]; } };
        }
        return { async length() { return 0; }, async at() { return null; } };
      },
      async createElement() { return chipNode; },
      async addEventListener(type, fn) {
        const id = `doc-${type}-${nextId++}`;
        docListeners.set(id, { type, fn });
        return id;
      },
      async removeEventListener(_type, id) { docListeners.delete(id); },
    };

    const fireDoc = (type, ev = {}) => {
      for (const entry of docListeners.values()) {
        if (entry.type === type) entry.fn({ type, ...ev });
      }
    };
    const fireChip = (type, ev = {}) => {
      const fn = chipListeners.get(type);
      if (fn) fn({ type, ...ev });
    };

    return {
      rootDoc,
      myStyles,
      otherStyles,
      fireDoc,
      fireChip,
      setFocusedPlaceholder(ph) {
        currentFocused = ph ? makeFocusedTextarea(ph) : null;
      },
      extraApi: {
        async getRootDocument() { return rootDoc; },
        async showContainer() { myStyles.display = 'block'; },
        async hideContainer() { myStyles.display = 'none'; },
      },
    };
  }

  const host1 = createHostEnv();
  host1.setFocusedPlaceholder('First Message');
  const ui1 = await bootBundle({
    state,
    storage,
    runLLMModel: async () => '동시 사용 응답입니다!',
    extraApi: host1.extraApi,
  });

  // On PC (>= 960px), opening RisuHelper automatically opens in right-side docking mode (no overlay drawer)
  assert.equal(host1.myStyles.right, '0px', 'PC initial open must dock to right edge');
  assert.equal(host1.myStyles.width, '420px', 'PC initial open uses dock width');
  assert.ok(String(ui1.doc.querySelector('.rh-drawer')?.className || '').includes('docked'), 'PC drawer has docked class');

  // Close initial docked panel so iframe returns to hidden and floating chip restores before double-clicking chip
  await ui1.click('닫기');
  assert.equal(host1.myStyles.display, 'none');

  // 1. Double-click floating chip -> opens compact floating iframe without covering RisuAI!
  host1.fireChip('pointerdown', { clientX: 1150, clientY: 705, button: 0 });
  host1.fireDoc('pointerup', { clientX: 1150, clientY: 705 });
  await tick(40);
  host1.fireChip('pointerdown', { clientX: 1150, clientY: 705, button: 0 });
  host1.fireDoc('pointerup', { clientX: 1150, clientY: 705 });
  await ui1.waitFor(
    () => String(ui1.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'floating Quick-Ask card'
  );

  assert.equal(host1.myStyles.width, '500px', 'iframe resized to compact widget width');
  assert.ok(parseInt(host1.myStyles.height, 10) <= 220, 'initial iframe height is compact so RisuAI remains open');
  assert.equal(host1.myStyles.borderRadius, '16px');
  assert.equal(host1.otherStyles.width, '100%', 'other plugin iframe untouched');
  assert.ok(ui1.doc.querySelector('.rh-live-dot'), 'shows live RisuAI sync indicator');
  assert.match(ui1.doc.querySelector('.rh-quick-target').textContent, /첫 메시지/);

  // 2. Simultaneously click a different RisuAI field while Quick-Ask is open -> live target updates without closing!
  await tick(90);
  host1.setFocusedPlaceholder('Description');
  host1.fireDoc('click');
  await ui1.waitFor(
    () => /설명/.test(ui1.doc.querySelector('.rh-quick-target')?.textContent || ''),
    'live target update while floating widget is open'
  );
  assert.ok(
    String(ui1.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'widget stays open while using RisuAI'
  );

  // 3. Drag the widget via .rh-quick-drag-bar using screenX/screenY -> moves iframe smoothly & persists quickAskPos!
  const startLeft = parseInt(host1.myStyles.left, 10);
  const startTop = parseInt(host1.myStyles.top, 10);
  const dragBar = ui1.doc.querySelector('.rh-quick-drag-bar');
  assert.ok(dragBar, '.rh-quick-drag-bar must exist');
  for (const fn of dragBar.listeners.get('pointerdown') || []) {
    fn({ type: 'pointerdown', clientX: 40, clientY: 14, screenX: 500, screenY: 200, button: 0, stopPropagation() {} });
  }
  ui1.doc.dispatchEvent('pointermove', { type: 'pointermove', clientX: 40, clientY: 14, screenX: 640, screenY: 310, buttons: 1 });
  await tick(20);
  ui1.doc.dispatchEvent('pointerup', { type: 'pointerup', clientX: 40, clientY: 14, screenX: 640, screenY: 310 });
  await tick(30);

  assert.equal(parseInt(host1.myStyles.left, 10), startLeft + 140);
  assert.equal(parseInt(host1.myStyles.top, 10), startTop + 110);

  // 4. Also verify host-side rootDoc drag continuation (when mouse escapes outside iframe)
  const leftBeforeHostDrag = parseInt(host1.myStyles.left, 10);
  const topBeforeHostDrag = parseInt(host1.myStyles.top, 10);
  for (const fn of dragBar.listeners.get('pointerdown') || []) {
    fn({ type: 'pointerdown', clientX: 50, clientY: 15, screenX: 640, screenY: 310, button: 0, stopPropagation() {} });
  }
  host1.fireDoc('pointermove', { clientX: leftBeforeHostDrag + 50 - 80, clientY: topBeforeHostDrag + 15 + 40, buttons: 1 });
  await tick(20);
  host1.fireDoc('pointerup', { clientX: leftBeforeHostDrag + 50 - 80, clientY: topBeforeHostDrag + 15 + 40 });
  await tick(30);

  const movedLeft = leftBeforeHostDrag - 80;
  const movedTop = topBeforeHostDrag + 40;
  assert.equal(parseInt(host1.myStyles.left, 10), movedLeft);
  assert.equal(parseInt(host1.myStyles.top, 10), movedTop);

  const saved = JSON.parse(storage.data.risuhelper_state_v1);
  assert.deepEqual(saved.quickAskPos, { left: movedLeft, top: movedTop });

  // 5. Submitting a prompt automatically expands the floating iframe height to display the answer!
  const quickInput = ui1.doc.querySelector('.rh-quick-input');
  quickInput.value = '짧게 요약해줘';
  for (const fn of quickInput.listeners.get('keydown') || []) {
    fn({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {}, stopPropagation() {} });
  }
  await ui1.waitFor(() => /동시 사용 응답입니다/.test(ui1.bodyText()), 'floating Quick-Ask reply');
  await tick(20);
  assert.ok(parseInt(host1.myStyles.height, 10) >= 280, 'floating iframe expands when answer renders');

  // 5b. Clicking '대화 비우기' inside Quick-Ask widget clears conversation and collapses widget back to compact height!
  assert.equal(ui1.buttons('대화 비우기').length, 1, 'Quick-Ask widget must show 대화 비우기 button');
  await ui1.click('대화 비우기');
  await tick(30);
  assert.equal(ui1.doc.querySelector('.rh-quick-results'), null, '대화 비우기 clears Quick-Ask results');
  assert.ok(parseInt(host1.myStyles.height, 10) <= 220, '대화 비우기 shrinks floating iframe back to compact height');
  assert.ok(
    String(ui1.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'widget stays open after 대화 비우기'
  );

  // 6. Switching from Quick-Ask widget on PC goes directly to right-side Docking (no PC overlay drawer)
  assert.equal(ui1.buttons('도킹 화면 ↗').length, 1, 'PC floating Quick-Ask shows 도킹 화면 ↗ button');
  await ui1.click('도킹 화면 ↗');
  await ui1.waitFor(() => String(ui1.doc.querySelector('.rh-drawer')?.className || '').includes('docked'), 'PC docked drawer restored');
  assert.equal(host1.myStyles.right, '0px');
  assert.equal(host1.myStyles.left, 'auto');
  assert.equal(host1.myStyles.width, '420px');
  assert.equal(host1.myStyles.height, '100%');
  assert.equal(host1.myStyles.borderRadius, '');
  assert.ok(String(ui1.doc.querySelector('.rh-shell')?.className || '').includes('docked'));

  // 6b. Switching from PC Docking back to Quick-Ask widget via ☰ -> ⚡ 빠른 질문 works seamlessly
  await ui1.click('☰');
  assert.equal(ui1.buttons(/도킹/).length, 0, 'no dock toggle button in ☰ menu on PC');
  assert.equal(ui1.buttons('넓게').length, 0, 'no wideMode button in ☰ menu on PC');
  assert.equal(ui1.buttons('좁게').length, 0, 'no narrow/wide button in ☰ menu on PC');
  await ui1.click('⚡ 빠른 질문');
  await ui1.waitFor(
    () => String(ui1.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'Quick-Ask widget opened from PC docking'
  );
  assert.equal(host1.myStyles.width, '500px');
  assert.equal(host1.myStyles.borderRadius, '16px');
  await ui1.unload();

  // 7. Reloading plugin restores the dragged widget position when opening Quick-Ask again!
  const host2 = createHostEnv();
  const ui2 = await bootBundle({
    state,
    storage,
    runLLMModel: async () => 'ok',
    extraApi: host2.extraApi,
  });
  await ui2.click('닫기');
  host2.fireChip('pointerdown', { clientX: 1150, clientY: 705, button: 0 });
  host2.fireDoc('pointerup', { clientX: 1150, clientY: 705 });
  await tick(40);
  host2.fireChip('pointerdown', { clientX: 1150, clientY: 705, button: 0 });
  host2.fireDoc('pointerup', { clientX: 1150, clientY: 705 });
  await ui2.waitFor(
    () => String(ui2.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'reloaded floating Quick-Ask'
  );

  assert.equal(parseInt(host2.myStyles.left, 10), movedLeft, 'reloaded Quick-Ask restores saved left position');
  assert.equal(parseInt(host2.myStyles.top, 10), movedTop, 'reloaded Quick-Ask restores saved top position');
  await ui2.unload();
});

test('PC version keeps only Docking & Quick-Ask Widget (strips legacy dockMode/wideMode) while Mobile keeps bottom-sheet & Widget', async () => {
  assert.doesNotMatch(STYLES, /\.rh-drawer\.wide\b/, 'wideMode CSS rule must be removed');

  const state = {
    character: {
      chaId: 'char-pc-mob-1',
      name: '화면모드테스트',
      desc: '설명',
      firstMessage: '안녕',
      globalLore: [],
      customscript: [],
      triggerscript: [],
      chats: [{ message: [] }],
    },
  };

  const makeIframeHost = (width, height) => {
    const myStyles = { display: 'none', width: '100%', height: '100%', left: '0', top: '0px' };
    const mainStyles = { width: '', maxWidth: '', boxSizing: '' };
    const myAttrs = {};
    const localWin = { innerWidth: width, innerHeight: height };
    const myIframe = {
      async getStyle(k) { return myStyles[k] || ''; },
      async setStyle(k, v) {
        myStyles[k] = v;
        if (k === 'width') {
          const px = parseInt(v, 10);
          localWin.innerWidth = Number.isFinite(px) && String(v).endsWith('px') ? px : width;
        }
      },
      async setAttribute(k, v) { myAttrs[k] = v; },
    };
    const mainEl = {
      async getStyle(k) { return mainStyles[k] || ''; },
      async setStyle(k, v) { mainStyles[k] = v; },
    };
    const chipNode = {
      async setAttribute() {},
      async setStyleAttribute() {},
      async setTextContent() {},
      async getBoundingClientRect() { return { left: Math.max(8, width - 160), top: height - 90, width: 140, height: 36 }; },
      async addEventListener() { return 'c1'; },
      async removeEventListener() {},
      async remove() {},
    };
    const rootDoc = {
      async getBoundingClientRect() { return { width, height, top: 0, left: 0 }; },
      async querySelector(sel) {
        if (sel === 'body') return { async appendChild() {} };
        if (sel === 'main') return mainEl;
        if (sel.includes('x-risuhelper-frame') && myAttrs['x-risuhelper-frame'] === '1') return myIframe;
        return null;
      },
      async querySelectorAll(sel) {
        if (sel === 'iframe') return { async length() { return 1; }, async at() { return myIframe; } };
        return { async length() { return 0; }, async at() { return null; } };
      },
      async createElement() { return chipNode; },
      async addEventListener() { return 'd1'; },
      async removeEventListener() {},
    };
    return {
      myStyles,
      mainStyles,
      localWin,
      extraApi: {
        async getRootDocument() { return rootDoc; },
        async showContainer() { myStyles.display = 'block'; },
        async hideContainer() { myStyles.display = 'none'; },
      },
    };
  };

  // 1. PC viewport with legacy { dockMode: false, wideMode: true } still opens docked and strips legacy keys
  const pcStorage = createMemoryStorage({
    risuhelper_state_v1: JSON.stringify({ dockMode: false, wideMode: true, dockWidth: 420 }),
  });
  const pcHost = makeIframeHost(1280, 800);
  const pcUi = await bootBundle({ state, storage: pcStorage, runLLMModel: async () => 'ok', extraApi: pcHost.extraApi });
  pcUi.doc.defaultView = pcHost.localWin;
  assert.equal(pcHost.myStyles.right, '0px', 'PC ignores legacy dockMode:false and always docks');
  assert.equal(pcHost.myStyles.width, '420px');
  assert.equal(pcHost.mainStyles.width, 'calc(100% - 420px)');
  assert.ok(String(pcUi.doc.querySelector('.rh-drawer')?.className || '').includes('docked'));
  assert.ok(!String(pcUi.doc.querySelector('.rh-drawer')?.className || '').includes('wide'));

  // Settings directly exposes dock width & layout options without a dockMode on/off checkbox
  await pcUi.click('설정');
  assert.doesNotMatch(pcUi.bodyText(), /오른쪽 도킹 모드 사용/);
  assert.match(pcUi.bodyText(), /PC에서 시작 시 오른쪽에 자동으로 띄우기/);
  assert.match(pcUi.bodyText(), /RisuAI 화면 자동 분할/);
  assert.equal(pcUi.buttons('넓게 (500px)').length, 1);
  await pcUi.click('넓게 (500px)');
  assert.equal(pcHost.myStyles.width, '500px');
  assert.equal(pcHost.mainStyles.width, 'calc(100% - 500px)');

  const persistedPc = JSON.parse(pcStorage.data.risuhelper_state_v1);
  assert.equal('dockMode' in persistedPc, false, 'legacy dockMode must be stripped on save');
  assert.equal('wideMode' in persistedPc, false, 'legacy wideMode must be stripped on save');
  assert.equal(persistedPc.dockWidth, 500);
  await pcUi.unload();

  // 2. Mobile viewport (390x844) keeps non-docked mobile sheet & Quick-Ask widget with 메인 화면 ↗
  const mobHost = makeIframeHost(390, 844);
  const mobUi = await bootBundle({ state, runLLMModel: async () => 'ok', extraApi: mobHost.extraApi });
  mobUi.doc.defaultView = mobHost.localWin;
  assert.equal(mobHost.myStyles.width, '100%', 'Mobile stays fullscreen bottom sheet (never docked)');
  assert.equal(mobHost.mainStyles.width, '', 'Mobile never shrinks host <main>');
  assert.ok(!String(mobUi.doc.querySelector('.rh-drawer')?.className || '').includes('docked'));

  await mobUi.click('☰');
  await mobUi.click('⚡ 빠른 질문');
  await mobUi.waitFor(
    () => String(mobUi.doc.querySelector('.rh-quick-card')?.className || '').includes('floating'),
    'Mobile floating Quick-Ask'
  );
  assert.equal(mobUi.buttons('메인 화면 ↗').length, 1, 'Mobile Quick-Ask keeps 메인 화면 ↗ label');
  await mobUi.click('메인 화면 ↗');
  await mobUi.waitFor(() => Boolean(mobUi.doc.querySelector('.rh-drawer')), 'Mobile main sheet restored');
  assert.equal(mobHost.myStyles.width, '100%');
  assert.ok(!String(mobUi.doc.querySelector('.rh-drawer')?.className || '').includes('docked'));
  await mobUi.unload();
});

