// SPDX-License-Identifier: GPL-3.0-only
// Dusk Atelier DA Interop v1 bridge client (① createDuskClient protocol) and optional
// bidirectional host registration (② registerInterop protocol), using only RisuAI Plugin v3
// `pluginStorage` API (no sandbox bypass, no eval/Function, zero external dependencies).
//
// Reference: https://github.com/Pyser08/Dusk-Atelier/blob/main/docs/interop/dusk-api.md

const DUSK_SPEC = 1;
const DUSK_BRIDGE_KEY = 'da_interop:dusk';
const DUSK_CALL_PREFIX = 'da_interop:call:';
const DUSK_REPLY_PREFIX = 'da_interop:reply:';
const DUSK_REG_PREFIX = 'da_interop:reg:';
const DUSK_PATCH_PREFIX = 'da_interop:patch:';
const DUSK_ACTION_PREFIX = 'da_interop:action:';
const DUSK_CLIENT_ID = 'risuhelper';

const DUSK_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const DUSK_METHOD_NAME_RE = /^[a-z][a-z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const DUSK_KEY_RE = /^(dusk[.\-]|rbm:|risupot\.)/;
const DUSK_ACTION_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DUSK_KINDS = new Set(['read', 'write', 'ai', 'ui']);
const BAD_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const DUSK_ACTION_TTL_MS = 15000;
const DUSK_RESULT_MAX = 8 * 1048576;
const DEFAULT_CALL_TIMEOUT_MS = 60000;
const DEFAULT_AI_TIMEOUT_MS = 180000;
const DEFAULT_POLL_STEP_MS = 250;

const LONG_TERM_MEMORY_METHODS = new Set([
  'memory.chats',
  'memory.people',
  'memory.person',
  'memory.wiki',
  'memory.scenes',
  'memory.relations',
  'memory.feelings',
  'memory.adult',
  'memory.world',
  'memory.gauges',
  'memory.personas',
  'memory.search',
  'memory.ask',
  'memory.block',
  'memory.health',
  'memory.candidates',
  'memory.candidate',
  'memory.mergeSplits',
  'memory.retry',
  'memory.fails',
  'memory.events',
  'memory.settings',
  'memory.status',
]);

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v ?? null));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function readStorageJson(api, key, fallback = null) {
  const ps = api?.pluginStorage;
  if (!ps || typeof ps.getItem !== 'function') return fallback;
  try {
    const raw = await ps.getItem(key);
    if (raw == null || raw === '') return fallback;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return fallback;
  }
}

async function writeStorageJson(api, key, value) {
  const ps = api?.pluginStorage;
  if (!ps || typeof ps.setItem !== 'function') {
    throw new Error('[DA Interop] pluginStorage.setItem을 찾을 수 없습니다.');
  }
  await ps.setItem(key, JSON.stringify(value));
}

/**
 * Validates a Dusk memory.patch path segment array (matches Dusk `duskbridge.js` `setPath`).
 */
function validateDuskPath(path) {
  if (!Array.isArray(path) || path.length === 0) {
    return { ok: false, error: 'memory.patch에는 비어 있지 않은 path 배열이 필요합니다 (예: ["wiki", "note"]).' };
  }
  if (path.length > 16) {
    return { ok: false, error: 'memory.patch path 깊이는 최대 16단계까지 허용됩니다.' };
  }
  const normalized = [];
  for (const seg of path) {
    if (!(typeof seg === 'string' || Number.isInteger(seg))) {
      return { ok: false, error: `path 항목은 문자열 또는 정수여야 합니다: ${String(seg)}` };
    }
    if (typeof seg === 'string' && !seg.length) {
      return { ok: false, error: 'path 항목에 빈 문자열을 넣을 수 없습니다.' };
    }
    if (BAD_PATH_SEGMENTS.has(String(seg))) {
      return { ok: false, error: `허용되지 않는 path 키입니다: ${String(seg)}` };
    }
    if (typeof seg === 'number' && seg < 0) {
      return { ok: false, error: `배열 인덱스는 0 이상의 정수여야 합니다: ${seg}` };
    }
    normalized.push(seg);
  }
  return { ok: true, path: normalized };
}

/**
 * Validates Dusk storage key prefixes (`dusk.*`, `dusk-*`, `rbm:*`, `risupot.*`).
 */
function validateDuskStorageKey(key) {
  const k = String(key ?? '').trim();
  if (!k) return { ok: false, error: 'Dusk 저장 키(key)가 필요합니다.' };
  if (!DUSK_KEY_RE.test(k)) {
    return { ok: false, error: `Dusk 전용 키(dusk.*, rbm:*, risupot.*)만 접근할 수 있습니다: ${k}` };
  }
  return { ok: true, key: k };
}

/**
 * Traverses an object along a Dusk `memory.patch` path without mutating it.
 * Returns `{ exists: boolean, value: any }`.
 */
function getValueAtPath(obj, path) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(path) || path.length === 0) {
    return { exists: false, value: undefined };
  }
  let cur = obj;
  for (let i = 0; i < path.length; i++) {
    const k = path[i];
    if (cur == null || typeof cur !== 'object') return { exists: false, value: undefined };
    if (Array.isArray(cur)) {
      if (!Number.isInteger(k) || k < 0 || k >= cur.length) return { exists: false, value: undefined };
      cur = cur[k];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, k)) return { exists: false, value: undefined };
      cur = cur[k];
    }
  }
  return { exists: true, value: cur };
}

/**
 * Pure Read-Only probe of `da_interop:dusk` in `pluginStorage`. Never writes or prompts.
 */
async function readDuskManifest(api) {
  const empty = {
    available: false,
    spec: 0,
    version: '',
    at: 0,
    methods: [],
    methodsByName: new Map(),
    hasLongTermMemory: false,
  };
  const raw = await readStorageJson(api, DUSK_BRIDGE_KEY, null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.methods)) {
    return empty;
  }
  const methods = [];
  const methodsByName = new Map();
  let hasLongTermMemory = false;
  for (const item of raw.methods) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    const kind = String(item.kind || '').trim();
    if (!name || !DUSK_KINDS.has(kind)) continue;
    const entry = {
      name,
      kind,
      desc: String(item.desc || ''),
      ...(item.params ? { params: String(item.params) } : {}),
      ...(item.returns ? { returns: String(item.returns) } : {}),
    };
    methods.push(entry);
    methodsByName.set(name, entry);
    if (LONG_TERM_MEMORY_METHODS.has(name)) hasLongTermMemory = true;
  }
  return {
    available: methods.length > 0 || Number(raw.spec) >= 1,
    spec: Number(raw.spec) || 1,
    version: String(raw.version || ''),
    at: Number(raw.at) || 0,
    methods,
    methodsByName,
    hasLongTermMemory,
  };
}

/**
 * Translates raw `[DA Interop]` bridge error strings into actionable Korean guidance.
 */
function formatDuskBridgeError(rawError, method = '') {
  const msg = String(rawError || '알 수 없는 오류').replace(/^\[DA Interop\]\s*/i, '').trim();
  if (/^denied$/i.test(msg)) {
    return `Dusk Atelier 연동 요청(${method || '호출'})이 거절되었습니다. 리스 화면 오른쪽 위 Dusk 허용 알림을 눌러 허용해 주세요. (차단했다면 Dusk 설정 → 플러그인 연동에서 허용을 초기화할 수 있습니다.)`;
  }
  if (/^expired$/i.test(msg)) {
    return `Dusk Atelier가 30초 내에 요청(${method || '호출'})을 처리하지 못했습니다. Dusk 플러그인이 활성화되어 있고 현재 화면이 열려 있는지 확인해 주세요.`;
  }
  if (/^timeout/i.test(msg)) {
    return `Dusk Atelier 응답 시간이 초과되었습니다(${method || '호출'}). Dusk가 켜져 있는지 또는 오른쪽 위 허용 알림을 놓치지 않았는지 확인해 주세요.`;
  }
  if (/^unknown method:/i.test(msg)) {
    return `Dusk Atelier에 해당 메서드가 없습니다(${msg}). Dusk 버전이 낮거나 장기기억 등 필요한 애드온이 꺼져 있을 수 있습니다.`;
  }
  if (/^result too large$/i.test(msg)) {
    return `Dusk 응답 크기가 8MiB 상한을 초과했습니다(${method || '호출'}). limit 옵션을 줄이거나 특정 항목(memory.person, memory.search 등)으로 범위를 좁혀 주세요.`;
  }
  if (/^superseded$/i.test(msg)) {
    return `다른 Dusk 요청이 덮어써져 요청(${method || '호출'})이 취소되었습니다. 잠시 후 다시 시도해 주세요.`;
  }
  return `[Dusk Atelier] ${msg}`;
}

/**
 * Serialized DA Interop v1 client compatible with `Pyser08/Dusk-Atelier` (`src/data/duskbridge.js`).
 */
class DuskInteropClient {
  constructor(api, { clientId = DUSK_CLIENT_ID, stepMs = DEFAULT_POLL_STEP_MS } = {}) {
    if (!DUSK_ID_RE.test(String(clientId || ''))) {
      throw new Error(`[DA Interop] 잘못된 clientId입니다: ${clientId}`);
    }
    this.api = api;
    this.clientId = clientId;
    this.stepMs = Math.max(5, Number(stepMs) || DEFAULT_POLL_STEP_MS);
    this._chain = Promise.resolve();
    this._lastManifest = null;
  }

  async getManifest() {
    const manifest = await readDuskManifest(this.api);
    this._lastManifest = manifest;
    return manifest;
  }

  getCachedManifest() {
    return this._lastManifest;
  }

  async isAvailable() {
    const m = await this.getManifest();
    return Boolean(m.available);
  }

  async listMethods({ kind = null } = {}) {
    const m = await this.getManifest();
    if (!m.available) return [];
    return kind ? m.methods.filter(item => item.kind === kind) : m.methods;
  }

  call(method, params = null, options = {}) {
    const job = this._chain.then(() => this._callOnce(String(method || '').trim(), params, options));
    this._chain = job.catch(() => {});
    return job;
  }

  async _callOnce(method, params, options = {}) {
    if (!this.api?.pluginStorage?.getItem || !this.api?.pluginStorage?.setItem) {
      throw new Error('[Dusk Atelier] 이 호스트에서는 pluginStorage API를 사용할 수 없습니다.');
    }
    if (!method || !DUSK_METHOD_NAME_RE.test(method)) {
      throw new Error(`[Dusk Atelier] 올바르지 않은 메서드 이름입니다: ${method || '(비어 있음)'}`);
    }

    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : (method === 'ai.run' || method === 'memory.ask' ? DEFAULT_AI_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS);
    const stepMs = Number.isFinite(Number(options.stepMs)) && Number(options.stepMs) > 0
      ? Number(options.stepMs)
      : this.stepMs;
    const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : null;

    const callKey = DUSK_CALL_PREFIX + this.clientId;
    const replyKey = DUSK_REPLY_PREFIX + this.clientId;
    const [prevCall, prevReply] = await Promise.all([
      readStorageJson(this.api, callKey, null),
      readStorageJson(this.api, replyKey, null),
    ]);
    const rev = Math.max(Number(prevCall?.rev) || 0, Number(prevReply?.rev) || 0) + 1;

    await writeStorageJson(this.api, callKey, {
      rev,
      method,
      params: params === undefined ? null : cloneJson(params),
      at: Date.now(),
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isCancelled && isCancelled()) {
        throw new Error('[Dusk Atelier] 사용자가 요청을 중단했습니다.');
      }
      const reply = await readStorageJson(this.api, replyKey, null);
      if (reply && Number(reply.rev) >= rev) {
        if (Number(reply.rev) !== rev) {
          throw new Error(formatDuskBridgeError('superseded', method));
        }
        if (!reply.ok) {
          throw new Error(formatDuskBridgeError(reply.error || 'error', method));
        }
        return reply.result;
      }
      await sleep(stepMs);
    }

    throw new Error(formatDuskBridgeError('timeout', method));
  }
}

/**
 * Bidirectional ② DA Interop host registration (`da_interop:reg:risuhelper`) so Dusk Atelier's
 * plugin settings screen can view/adjust RisuHelper settings and trigger safe actions (e.g. open).
 * Only registers when `da_interop:dusk` already exists in `pluginStorage`, and cleans up 100% on `stop()`.
 */
async function startRisuHelperInteropHost(api, {
  id = DUSK_CLIENT_ID,
  name = 'RisuHelper',
  version = '',
  pluginName = 'risuhelper',
  description = 'RisuAI 컨텍스트 인식 편집·진단 어시스턴트 (Dusk Atelier 연동 지원)',
  fields = [],
  presets = [],
  getValues = null,
  apply = null,
  actions = [],
  pollMs = 3000,
  actionPollMs = 1000,
  doc = null,
  requireDuskPresent = true,
} = {}) {
  if (!api?.pluginStorage?.getItem || !api?.pluginStorage?.setItem) return null;
  if (!DUSK_ID_RE.test(String(id || ''))) return null;
  if (requireDuskPresent) {
    const manifest = await readDuskManifest(api);
    if (!manifest.available) return null;
  }

  const validActions = (Array.isArray(actions) ? actions : []).filter(
    a => a && DUSK_ACTION_KEY_RE.test(String(a.key || '')) && typeof a.run === 'function'
  );
  const applyFn = typeof apply === 'function' ? apply : async () => {};
  const regKey = DUSK_REG_PREFIX + id;
  const patchKey = DUSK_PATCH_PREFIX + id;
  const actionKey = DUSK_ACTION_PREFIX + id;

  let appliedRev = 0;
  let actionRev = 0;
  let busy = false;
  let stopped = false;
  let lastError = null;
  let lastAction = {};

  const currentValues = async () => {
    if (typeof getValues === 'function') {
      try {
        return cloneJson(await getValues());
      } catch {}
    }
    return Object.fromEntries((fields || []).map(f => [f.key, f.default ?? null]));
  };

  const publish = async (extra = {}) => {
    if (stopped) return;
    const prev = await readStorageJson(api, regKey, null);
    if (prev?.appliedRev) appliedRev = Math.max(appliedRev, Number(prev.appliedRev) || 0);
    if (prev?.actionRev) actionRev = Math.max(actionRev, Number(prev.actionRev) || 0);
    await writeStorageJson(api, regKey, {
      spec: DUSK_SPEC,
      id,
      name,
      version: String(version || ''),
      pluginName,
      description,
      fields: cloneJson(fields),
      presets: cloneJson(presets),
      actions: validActions.map(a => ({
        key: a.key,
        label: a.label ?? a.key,
        description: a.description ?? '',
      })),
      values: await currentValues(),
      appliedRev,
      actionRev,
      lastError,
      ...lastAction,
      ...extra,
      updatedAt: Date.now(),
    });
  };

  const checkPatch = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const patch = await readStorageJson(api, patchKey, null);
      if (!patch || !(Number(patch.rev) > appliedRev)) return;
      lastError = null;
      try {
        await applyFn(cloneJson(patch.values ?? {}), {
          preset: patch.preset ?? null,
          rev: Number(patch.rev),
          source: 'dusk-atelier',
        });
      } catch (err) {
        lastError = String(err?.message ?? err);
      }
      appliedRev = Number(patch.rev);
      await publish();
    } finally {
      busy = false;
    }
  };

  const checkAction = async () => {
    if (busy || stopped || validActions.length === 0) return;
    busy = true;
    try {
      const req = await readStorageJson(api, actionKey, null);
      if (!req || !(Number(req.rev) > actionRev)) return;
      actionRev = Number(req.rev);
      const act = validActions.find(a => a.key === req.key);
      let actionResult = null;
      let actionError = null;
      if (!act) {
        actionError = `unknown action: ${req.key}`;
      } else if (!(Date.now() - (Number(req.updatedAt) || 0) <= DUSK_ACTION_TTL_MS)) {
        actionError = 'expired';
      } else {
        try {
          const out = await act.run(cloneJson(req.args ?? null), {
            rev: Number(req.rev),
            source: 'dusk-atelier',
          });
          actionResult = out === undefined ? null : cloneJson(out);
          if (JSON.stringify(actionResult).length > DUSK_RESULT_MAX) {
            actionResult = null;
            actionError = 'result too large';
          }
        } catch (err) {
          actionError = String(err?.message ?? err);
        }
      }
      lastAction = { actionKey: req.key, actionResult, actionError };
      await publish();
    } finally {
      busy = false;
    }
  };

  await publish();
  // Skip stale action left over before boot
  const stale = await readStorageJson(api, actionKey, null);
  if (stale && Number(stale.rev) > actionRev && !(Date.now() - (Number(stale.updatedAt) || 0) <= DUSK_ACTION_TTL_MS)) {
    actionRev = Number(stale.rev);
    lastAction = { actionKey: stale.key ?? null, actionResult: null, actionError: 'expired' };
    await publish();
  }
  await checkPatch();
  await checkAction();

  const isVisible = () => {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    return !d || d.visibilityState !== 'hidden';
  };

  let patchTimer = null;
  let actionTimer = null;
  const schedulePatch = () => {
    if (stopped || !(pollMs > 0)) return;
    patchTimer = setTimeout(async () => {
      patchTimer = null;
      if (stopped) return;
      if (isVisible()) {
        try { await checkPatch(); } catch {}
      }
      schedulePatch();
    }, pollMs);
  };
  const scheduleAction = () => {
    if (stopped || !(actionPollMs > 0) || validActions.length === 0) return;
    actionTimer = setTimeout(async () => {
      actionTimer = null;
      if (stopped) return;
      if (isVisible()) {
        try { await checkAction(); } catch {}
      }
      scheduleAction();
    }, actionPollMs);
  };
  schedulePatch();
  scheduleAction();

  return {
    refresh: () => publish(),
    checkNow: async () => {
      await checkPatch();
      await checkAction();
    },
    stop() {
      stopped = true;
      if (patchTimer) { clearTimeout(patchTimer); patchTimer = null; }
      if (actionTimer) { clearTimeout(actionTimer); actionTimer = null; }
    },
  };
}

export {
  DUSK_SPEC,
  DUSK_BRIDGE_KEY,
  DUSK_CALL_PREFIX,
  DUSK_REPLY_PREFIX,
  DUSK_REG_PREFIX,
  DUSK_PATCH_PREFIX,
  DUSK_ACTION_PREFIX,
  DUSK_CLIENT_ID,
  DUSK_KEY_RE,
  DUSK_METHOD_NAME_RE,
  DUSK_KINDS,
  LONG_TERM_MEMORY_METHODS,
  validateDuskPath,
  validateDuskStorageKey,
  getValueAtPath,
  readDuskManifest,
  formatDuskBridgeError,
  DuskInteropClient,
  startRisuHelperInteropHost,
};
