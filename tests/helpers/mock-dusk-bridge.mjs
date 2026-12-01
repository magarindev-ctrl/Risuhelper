// SPDX-License-Identifier: GPL-3.0-only
// Faithful in-memory mock of Dusk Atelier DA Interop v1 (`src/data/duskbridge.js`)
// for unit tests, eval scenarios, and bundled UI E2E tests. Zero Node built-in imports.
//
// Matches real Dusk `duskbridge.js` behavior:
// - `storage.get` / `storage.set` / `storage.keys` operate directly on shared `pluginStorage`
//   using `readJson` (returns `null` on raw non-JSON strings) and `writeJson` (`JSON.stringify`).
// - `memory.patch` uses `setPath` (`Array.splice(k, 1)` on delete, direct index assignment on set).
// - `da_interop:dusk` stays in `pluginStorage` even when `dropReplies = true` (simulating Dusk off).

const DUSK_KEY_RE = /^(dusk[.\-]|rbm:|risupot\.)/;
const BAD_SEG = new Set(['__proto__', 'prototype', 'constructor']);

const CORE_METHODS = [
  { name: 'dusk.info', kind: 'read', desc: 'Dusk 버전·스펙·메서드 요약' },
  { name: 'dusk.addons', kind: 'read', desc: '설치된 애드온 목록과 활성 상태' },
  { name: 'memory.current', kind: 'read', desc: '현재 열린 캐릭터/채팅의 chaId·chatId' },
  { name: 'memory.index', kind: 'read', desc: '장기기억 폴더 색인 목록' },
  { name: 'memory.folder', kind: 'read', desc: '지정 (chaId, chatId)의 전체 기억 폴더 JSON' },
  { name: 'memory.patch', kind: 'write', desc: '기억 폴더의 path 경로 값 수정 또는 삭제' },
  { name: 'storage.keys', kind: 'read', desc: 'Dusk 전용 저장소 키 목록' },
  { name: 'storage.get', kind: 'read', desc: 'Dusk 전용 저장소 키 값 조회' },
  { name: 'storage.set', kind: 'write', desc: 'Dusk 전용 저장소 키 값 저장 또는 삭제' },
  { name: 'lore.settings', kind: 'read', desc: '더스크 로어북 설정 조회' },
  { name: 'lore.saveSettings', kind: 'write', desc: '더스크 로어북 설정 저장' },
  { name: 'ai.run', kind: 'ai', desc: '더스크 AI 프로바이더로 프롬프트 실행' },
  { name: 'ui.open', kind: 'ui', desc: '더스크 아틀리에 패널 열기' },
  { name: 'ui.toast', kind: 'ui', desc: '더스크 알림 토스트 표시' },
];

const LTM_METHODS = [
  { name: 'memory.chats', kind: 'read', desc: '기억이 기록된 채팅 목록' },
  { name: 'memory.people', kind: 'read', desc: '인물 위키 요약 목록' },
  { name: 'memory.person', kind: 'read', desc: '특정 인물 상세 프로필' },
  { name: 'memory.wiki', kind: 'read', desc: '위키 전체 데이터' },
  { name: 'memory.scenes', kind: 'read', desc: '최근 장면 기록' },
  { name: 'memory.relations', kind: 'read', desc: '인물 간 관계도' },
  { name: 'memory.feelings', kind: 'read', desc: '감정선 및 호칭 기록' },
  { name: 'memory.adult', kind: 'read', desc: '성인/친밀 기억 기록' },
  { name: 'memory.world', kind: 'read', desc: '세계관 기억 항목' },
  { name: 'memory.gauges', kind: 'read', desc: '게이지 현황' },
  { name: 'memory.personas', kind: 'read', desc: '장기기억 페르소나 기록' },
  { name: 'memory.search', kind: 'read', desc: '장기기억 키워드 검색' },
  { name: 'memory.ask', kind: 'ai', desc: '루네(Rune)에게 기억 질의' },
  { name: 'memory.block', kind: 'read', desc: '주입되는 기억 블록 미리보기' },
  { name: 'memory.health', kind: 'read', desc: '기억 건강 검진(분할/실패)' },
  { name: 'memory.candidates', kind: 'read', desc: '인물 후보 목록' },
  { name: 'memory.candidate', kind: 'write', desc: '인물 후보 승격/무시/무시해제' },
  { name: 'memory.mergeSplits', kind: 'write', desc: '분할된 기억 폴더 병합' },
  { name: 'memory.retry', kind: 'write', desc: '실패한 기억 작업 재시도' },
  { name: 'memory.fails', kind: 'read', desc: '실패한 기억 작업 목록' },
  { name: 'memory.events', kind: 'read', desc: '최근 기억 이벤트 로그' },
  { name: 'memory.settings', kind: 'read', desc: '장기기억 설정 조회' },
  { name: 'memory.status', kind: 'read', desc: '장기기억 상태 요약' },
];

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v ?? null));
}

function readJsonFromMap(data, key, fb = null) {
  try {
    const v = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    return v == null || v === '' ? fb : typeof v === 'string' ? JSON.parse(v) : v;
  } catch {
    return fb;
  }
}

function applyMemoryPatch(folder, path, hasValue, value) {
  if (!Array.isArray(path) || path.length === 0) throw new Error('invalid path');
  let cur = folder;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (BAD_SEG.has(String(seg))) throw new Error('forbidden path segment');
    if (cur[seg] == null || typeof cur[seg] !== 'object') {
      cur[seg] = Number.isInteger(path[i + 1]) ? [] : {};
    }
    cur = cur[seg];
  }
  const last = path[path.length - 1];
  if (BAD_SEG.has(String(last))) throw new Error('forbidden path segment');
  if (!hasValue || value === undefined) {
    if (Array.isArray(cur) && Number.isInteger(last)) {
      if (last >= 0 && last < cur.length) cur.splice(last, 1);
    } else if (cur && typeof cur === 'object') {
      delete cur[last];
    }
  } else {
    cur[last] = cloneJson(value);
  }
  if (path[0] === 'wiki' && folder.wiki && typeof folder.wiki === 'object') {
    folder.wiki.revision = (Number(folder.wiki.revision) || 0) + 1;
  }
}

function defaultFolder() {
  return {
    wiki: {
      revision: 3,
      note: '항구 도시 연금술 공방 기록',
      people: [
        { name: '아리아', role: '연금술사', summary: '은빛 단발의 공방 주인, 고양이 네로를 아낌', tags: ['연금술', '공방'] },
        { name: '리나', role: '정보상', summary: '항구 뒷골목의 소식통', tags: ['항구'] },
      ],
    },
    scenes: [
      { id: 'sc-1', title: '폭풍우 속 재회', summary: '왕립 도서관 앞에서 폭풍우를 피해 공방으로 돌아옴', at: 1700000100000 },
      { id: 'sc-2', title: '은빛 단검의 단서', summary: '리나에게서 왕실 문양에 대한 힌트를 얻음', at: 1700000200000 },
    ],
    relations: [{ from: '아리아', to: '유저', label: '신뢰하는 파트너', score: 72 }],
    feelings: [{ name: '아리아', mood: '안도감', address: '당신' }],
    adult: [],
    world: [{ name: '왕립 도서관', summary: '수도 발렌시아 중앙의 고문서 보관소' }],
    gauges: [{ name: '신뢰도', value: 72, max: 100 }],
    personas: [{ name: '에린', summary: '왕국 변경 출신 여행자' }],
    candidates: [{ k: 'erin', name: '에린', mentions: 5, ignored: false }],
    fails: [{ id: 'fail-1', stage: 'scene', error: 'rate limit' }],
    events: [{ type: 'scene.saved', at: 1700000200000 }],
    splits: [{ name: '리나', ids: ['p-2a', 'p-2b'] }],
    settings: { autoExtract: true, model: 'submodel' },
    status: { running: false, totalScenes: 2, totalPeople: 2 },
  };
}

/**
 * Attaches a Dusk Atelier DA Interop v1 mock server to an in-memory `pluginStorage`.
 * Writes to `da_interop:call:<clientId>` immediately populate `da_interop:reply:<clientId>`.
 */
function attachMockDuskBridge(storage, options = {}) {
  const hasLongTermMemory = options.hasLongTermMemory !== false;
  const version = options.version || '2.2.73';
  const customMethods = Array.isArray(options.customMethods) ? options.customMethods : [];

  const current = {
    chaId: options.chaId || 'eval-char-1',
    chatId: options.chatId || 'eval-chat-0',
    charName: options.charName || '아리아',
    chatName: options.chatName || '기본 채팅',
  };
  const folderKey = (chaId, chatId) => `${chaId || current.chaId}:${chatId || current.chatId}`;
  const folders = {};
  if (options.folders) {
    for (const [k, v] of Object.entries(options.folders)) folders[k] = cloneJson(v);
  } else {
    folders[folderKey(current.chaId, current.chatId)] = defaultFolder();
  }

  // Seed real pluginStorage JSON keys (exact mirror of Dusk's writeJson)
  const initialDuskStorage = {
    'dusk.theme': 'midnight',
    'dusk.panelOpen': false,
    'rbm:memory.enabled': true,
    ...(options.duskStorage ? cloneJson(options.duskStorage) : {}),
  };
  for (const [k, v] of Object.entries(initialDuskStorage)) {
    storage.data[k] = JSON.stringify(v);
  }
  // Optional raw non-JSON string keys (e.g. `{ 'dusk.protlink.on': 'on' }`)
  if (options.rawStorage && typeof options.rawStorage === 'object') {
    for (const [k, v] of Object.entries(options.rawStorage)) {
      storage.data[k] = String(v);
    }
  }
  // Optional authorization state in `dusk.bridge.perms.v1`
  if (options.authorized === true || options.authorized === false) {
    storage.data['dusk.bridge.perms.v1'] = JSON.stringify({
      risuhelper: { allow: options.authorized, at: Date.now() },
    });
  }

  const syncDuskStorageMirror = () => {
    const out = {};
    for (const k of Object.keys(storage.data)) {
      if (!DUSK_KEY_RE.test(k) || k === 'dusk.bridge.perms.v1') continue;
      const val = readJsonFromMap(storage.data, k, undefined);
      if (val !== undefined) out[k] = val;
    }
    return out;
  };

  const loreSettings = options.loreSettings
    ? cloneJson(options.loreSettings)
    : { scanDepth: 6, tokenBudget: 2048, recursive: true };

  const customHandlers = new Map();
  const methodDefs = [
    ...CORE_METHODS,
    ...(hasLongTermMemory ? LTM_METHODS : []),
  ];
  for (const cm of customMethods) {
    methodDefs.push({ name: cm.name, kind: cm.kind || 'read', desc: cm.desc || '커스텀 애드온 메서드' });
    if (typeof cm.handler === 'function') customHandlers.set(cm.name, cm.handler);
  }

  const state = {
    version,
    hasLongTermMemory,
    current,
    folders,
    duskStorage: syncDuskStorageMirror(),
    loreSettings,
    uiCalls: [],
    aiCalls: [],
    callLog: [],
    forceErrorByMethod: { ...(options.forceErrorByMethod || {}) },
    dropReplies: Boolean(options.dropReplies),
    overrideReplyRev: null,
    republishManifest(at = Date.now()) {
      storage.data['da_interop:dusk'] = JSON.stringify({
        spec: 1,
        version,
        methods: methodDefs,
        at,
      });
    },
  };

  state.republishManifest(Number(options.manifestAt) || Date.now());

  const methodMap = new Map(methodDefs.map(m => [m.name, m]));

  function getFolder(p = {}) {
    const k = folderKey(p?.chaId, p?.chatId);
    if (!folders[k]) folders[k] = defaultFolder();
    return folders[k];
  }

  function dispatch(method, params) {
    if (Object.prototype.hasOwnProperty.call(state.forceErrorByMethod, method)) {
      return { ok: false, error: state.forceErrorByMethod[method] };
    }
    if (!methodMap.has(method)) {
      return { ok: false, error: `unknown method: ${method}` };
    }
    if (customHandlers.has(method)) {
      const res = customHandlers.get(method)(params || {}, state);
      return { ok: true, result: res };
    }

    const p = params && typeof params === 'object' ? params : {};
    switch (method) {
      case 'dusk.info':
        return { ok: true, result: { spec: 1, version, methodCount: methodDefs.length, addons: hasLongTermMemory ? ['long-term-memory'] : [] } };
      case 'dusk.addons':
        return {
          ok: true,
          result: [
            { id: 'long-term-memory', name: '장기기억', version: '0.3.75', enabled: hasLongTermMemory },
          ],
        };
      case 'memory.current':
        return { ok: true, result: cloneJson(state.current) };
      case 'memory.index':
        return {
          ok: true,
          result: Object.keys(folders).map(k => {
            const [chaId, chatId] = k.split(':');
            return { chaId, chatId, revision: folders[k]?.wiki?.revision || 0 };
          }),
        };
      case 'memory.folder':
        return { ok: true, result: cloneJson(getFolder(p)) };
      case 'memory.patch': {
        const folder = getFolder(p);
        const hasVal = Object.prototype.hasOwnProperty.call(p, 'value') && p.value !== undefined;
        applyMemoryPatch(folder, p.path, hasVal, p.value);
        return { ok: true, result: true };
      }
      case 'storage.keys':
        return { ok: true, result: Object.keys(storage.data).filter(k => DUSK_KEY_RE.test(k)) };
      case 'storage.get': {
        const k = String(p.key || '');
        if (!DUSK_KEY_RE.test(k)) return { ok: false, error: `Dusk 키만 읽을 수 있어요` };
        // Exact real Dusk behavior: JSON.parse failure (raw string like "on") returns null
        return { ok: true, result: readJsonFromMap(storage.data, k, null) };
      }
      case 'storage.set': {
        const k = String(p.key || '');
        if (!DUSK_KEY_RE.test(k)) return { ok: false, error: `Dusk 키만 쓸 수 있어요` };
        const hasVal = Object.prototype.hasOwnProperty.call(p, 'value') && p.value !== undefined;
        if (!hasVal) delete storage.data[k];
        else storage.data[k] = JSON.stringify(p.value);
        state.duskStorage = syncDuskStorageMirror();
        return { ok: true, result: true };
      }
      case 'lore.settings':
        return { ok: true, result: cloneJson(state.loreSettings) };
      case 'lore.saveSettings': {
        const next = p.value && typeof p.value === 'object' ? p.value : (p.settings && typeof p.settings === 'object' ? p.settings : p);
        state.loreSettings = cloneJson(next);
        return { ok: true, result: true };
      }
      case 'ai.run': {
        state.aiCalls.push({ method: 'ai.run', params: cloneJson(p) });
        return { ok: true, result: `[Dusk AI 응답] ${String(p.prompt || p.messages?.[0]?.content || '').slice(0, 60)}` };
      }
      case 'ui.open': {
        state.uiCalls.push({ method: 'ui.open', params: cloneJson(p) });
        return { ok: true, result: true };
      }
      case 'ui.toast': {
        state.uiCalls.push({ method: 'ui.toast', params: cloneJson(p) });
        return { ok: true, result: true };
      }
      case 'memory.chats':
        return { ok: true, result: [{ chaId: state.current.chaId, chatId: state.current.chatId, name: state.current.chatName }] };
      case 'memory.people':
        return { ok: true, result: cloneJson(getFolder(p).wiki?.people || []) };
      case 'memory.person': {
        const people = getFolder(p).wiki?.people || [];
        const hit = people.find(x => x.name === p.name) || null;
        return { ok: true, result: cloneJson(hit) };
      }
      case 'memory.wiki':
        return { ok: true, result: cloneJson(getFolder(p).wiki || {}) };
      case 'memory.scenes': {
        const list = getFolder(p).scenes || [];
        const lim = Number(p.limit) > 0 ? Number(p.limit) : list.length;
        return { ok: true, result: cloneJson(list.slice(-lim)) };
      }
      case 'memory.relations':
        return { ok: true, result: cloneJson(getFolder(p).relations || []) };
      case 'memory.feelings':
        return { ok: true, result: cloneJson(getFolder(p).feelings || []) };
      case 'memory.adult':
        return { ok: true, result: cloneJson(getFolder(p).adult || []) };
      case 'memory.world':
        return { ok: true, result: cloneJson(getFolder(p).world || []) };
      case 'memory.gauges':
        return { ok: true, result: cloneJson(getFolder(p).gauges || []) };
      case 'memory.personas':
        return { ok: true, result: cloneJson(getFolder(p).personas || []) };
      case 'memory.search': {
        const q = String(p.query || '').toLowerCase();
        const f = getFolder(p);
        const hits = [];
        for (const item of f.wiki?.people || []) {
          if (JSON.stringify(item).toLowerCase().includes(q)) hits.push({ kind: 'person', ...item });
        }
        for (const item of f.scenes || []) {
          if (JSON.stringify(item).toLowerCase().includes(q)) hits.push({ kind: 'scene', ...item });
        }
        for (const item of f.world || []) {
          if (JSON.stringify(item).toLowerCase().includes(q)) hits.push({ kind: 'world', ...item });
        }
        const lim = Number(p.limit) > 0 ? Number(p.limit) : hits.length;
        return { ok: true, result: cloneJson(hits.slice(0, lim)) };
      }
      case 'memory.ask': {
        state.aiCalls.push({ method: 'memory.ask', params: cloneJson(p) });
        return {
          ok: true,
          result: {
            answer: `루네 답변: "${p.question || p.query || ''}"에 대해 폭풍우 속 재회 장면이 기록되어 있습니다.`,
            ...(options.memoryAskMood ? { mood: String(options.memoryAskMood) } : {}),
            sources: [{ kind: 'scene', title: '폭풍우 속 재회' }],
          },
        };
      }
      case 'memory.block':
        return { ok: true, result: { text: '[Dusk Memory] 아리아(연금술사) · 신뢰도 72' } };
      case 'memory.health': {
        const f = getFolder(p);
        const splits = Array.isArray(f.splits) ? f.splits : [];
        return { ok: true, result: { splits: cloneJson(splits), fails: (f.fails || []).length, ok: splits.length === 0 } };
      }
      case 'memory.candidates':
        return { ok: true, result: cloneJson(getFolder(p).candidates || []) };
      case 'memory.candidate': {
        const f = getFolder(p);
        const key = String(p.k || p.name || '').trim();
        const cand = (f.candidates || []).find(c => c.k === key || c.name === key);
        if (!cand) return { ok: false, error: `candidate not found: ${key}` };
        if (p.action === 'ignore') cand.ignored = true;
        else if (p.action === 'unignore') cand.ignored = false;
        else if (p.action === 'make') {
          f.wiki.people = f.wiki.people || [];
          if (!f.wiki.people.some(x => x.name === cand.name)) {
            f.wiki.people.push({ name: cand.name, role: '승격됨', summary: '후보에서 승격된 인물' });
          }
          f.candidates = f.candidates.filter(c => c.k !== cand.k);
        } else {
          return { ok: false, error: `invalid candidate action: ${p.action}` };
        }
        return { ok: true, result: true };
      }
      case 'memory.mergeSplits': {
        const f = getFolder(p);
        const merged = Array.isArray(f.splits) ? f.splits.length : 0;
        f.splits = [];
        return { ok: true, result: merged };
      }
      case 'memory.retry': {
        const f = getFolder(p);
        const retried = (f.fails || []).length;
        f.fails = [];
        return { ok: true, result: retried };
      }
      case 'memory.fails':
        return { ok: true, result: cloneJson(getFolder(p).fails || []) };
      case 'memory.events':
        return { ok: true, result: cloneJson(getFolder(p).events || []) };
      case 'memory.settings':
        return { ok: true, result: cloneJson(getFolder(p).settings || {}) };
      case 'memory.status':
        return { ok: true, result: cloneJson(getFolder(p).status || {}) };
      default:
        return { ok: false, error: `unhandled method: ${method}` };
    }
  }

  const origSetItem = storage.setItem.bind(storage);
  storage.setItem = async (key, value) => {
    await origSetItem(key, value);
    if (typeof key === 'string' && key.startsWith('da_interop:call:')) {
      if (state.dropReplies) return;
      const clientId = key.slice('da_interop:call:'.length);
      let callObj = null;
      try { callObj = JSON.parse(String(value)); } catch { return; }
      if (!callObj || typeof callObj.method !== 'string') return;
      state.callLog.push({ rev: callObj.rev, method: callObj.method, params: cloneJson(callObj.params) });
      const outcome = dispatch(callObj.method, callObj.params);
      const replyRev = state.overrideReplyRev != null ? state.overrideReplyRev : callObj.rev;
      const replyObj = outcome.ok
        ? { rev: replyRev, ok: true, result: outcome.result, at: Date.now() }
        : { rev: replyRev, ok: false, error: outcome.error, at: Date.now() };
      await origSetItem(`da_interop:reply:${clientId}`, JSON.stringify(replyObj));
    }
  };

  return state;
}

export { attachMockDuskBridge, CORE_METHODS, LTM_METHODS };
