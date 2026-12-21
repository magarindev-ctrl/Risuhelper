// SPDX-License-Identifier: GPL-3.0-only
// Dusk Atelier DA Interop v1 bridge client (① createDuskClient protocol) and optional
// bidirectional registration over pluginStorage and RisuNest's da-interop channel.
//
// Reference: https://github.com/Pyser08/Dusk-Atelier/blob/main/docs/interop/dusk-api.md

const DUSK_SPEC = 1;
const DUSK_BRIDGE_KEY = 'da_interop:dusk';
const DUSK_PERMS_KEY = 'dusk.bridge.perms.v1';
const DUSK_CALL_PREFIX = 'da_interop:call:';
const DUSK_REPLY_PREFIX = 'da_interop:reply:';
const DUSK_REG_PREFIX = 'da_interop:reg:';
const DUSK_PATCH_PREFIX = 'da_interop:patch:';
const DUSK_ACTION_PREFIX = 'da_interop:action:';
const DUSK_CLIENT_ID = 'risuhelper';

const DUSK_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const DUSK_METHOD_NAME_RE = /^[a-z][a-z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const DUSK_KEY_RE = /^(dusk[.\-]|rbm:|risupot\.)/;
const DUSK_SECRET_KEY_RE = /protlink\.links|password|secret|token|apikey|api[._-]?key|cellar\.(auth|key)/i;
// Matches upstream Dusk Atelier `interopSnippet.js` action key rule (no dots).
const DUSK_ACTION_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DUSK_KINDS = new Set(['read', 'write', 'ai', 'ui']);
const BAD_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const DUSK_ACTION_TTL_MS = 15000;
const DUSK_CALL_TTL_MS = 30000;
const DUSK_STALE_CALL_GRACE_MS = 35000;
// Bridge responses allow up to 8 MiB (`duskbridge.js`); registered action results allow 1 MiB (`interopSnippet.js`).
const DUSK_RESULT_MAX = 8 * 1048576;
const DUSK_ACTION_RESULT_MAX = 1048576;
const DEFAULT_CALL_TIMEOUT_MS = 60000;
const DEFAULT_AUTHORIZED_READ_TIMEOUT_MS = 15000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 6500;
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

/**
 * Pure Read-Only inspection of a raw `pluginStorage` value so callers can distinguish:
 * - missing/empty key (`exists: false`)
 * - valid JSON `"null"` (`exists: true, isJsonNull: true`)
 * - raw non-JSON string such as Dusk's `"on"` / `"off"` flags (`exists: true, isRawNonJson: true`)
 */
async function inspectRawStorageKey(api, key) {
  const ps = api?.pluginStorage;
  if (isRisuNestIpcActive(api) || !ps || typeof ps.getItem !== 'function') {
    return { readable: false, exists: false, raw: null, isRawNonJson: false, isJsonNull: false, parsed: null };
  }
  try {
    const raw = await ps.getItem(key);
    if (raw === null || raw === undefined || raw === '') {
      return { readable: true, exists: false, raw: null, isRawNonJson: false, isJsonNull: false, parsed: null };
    }
    if (typeof raw !== 'string') {
      return { readable: true, exists: true, raw: null, isRawNonJson: false, isJsonNull: raw === null, parsed: raw };
    }
    try {
      const parsed = JSON.parse(raw);
      return { readable: true, exists: true, raw, isRawNonJson: false, isJsonNull: parsed === null, parsed };
    } catch {
      return { readable: true, exists: true, raw, isRawNonJson: true, isJsonNull: false, parsed: null };
    }
  } catch {
    return { readable: false, exists: false, raw: null, isRawNonJson: false, isJsonNull: false, parsed: null };
  }
}

const DUSK_CHANNEL = 'da-interop';
const DUSK_PLUGIN = 'dusk_atelier';
const duskIpc = new WeakMap();

function isRisuNestIpcActive(api, clientId = null) {
  const s = duskIpc.get(api);
  return !!s?.active && (clientId === null || s.clientId === clientId);
}

async function ensureRisuNestDuskIpc(api, runtime, { clientId = DUSK_CLIENT_ID, onManifest = null } = {}) {
  if (runtime?.app?.id !== 'risunest' ||
      typeof api?.postPluginChannelMessage !== 'function' ||
      typeof api?.addPluginChannelListener !== 'function' ||
      !api.pluginStorage?.setItem || !DUSK_ID_RE.test(clientId)) return false;

  const prev = duskIpc.get(api);
  if (prev) return prev.clientId === clientId && prev.ready;
  const incoming = new Set([DUSK_BRIDGE_KEY, DUSK_REPLY_PREFIX + clientId,
    DUSK_PATCH_PREFIX + clientId, DUSK_ACTION_PREFIX + clientId]);
  const s = { clientId, active: false, stopped: false };
  s.listener = async (msg, info) => {
    if (s.stopped || info?.sender !== DUSK_PLUGIN) return;
    const { k, v } = msg ?? {};
    if (!incoming.has(k) || typeof v !== 'string' || v.length > DUSK_RESULT_MAX) return;
    if (v.length > DUSK_RESULT_MAX / 3 && new TextEncoder().encode(v).byteLength > DUSK_RESULT_MAX) return;
    try {
      await api.pluginStorage.setItem(k, v);
      if (!s.stopped && k === DUSK_BRIDGE_KEY) await onManifest?.();
    } catch (err) { console.warn('[DA Interop] IPC 수신 실패', err); }
  };
  duskIpc.set(api, s);
  s.ready = (async () => {
    try {
      s.off = await api.addPluginChannelListener(DUSK_CHANNEL, s.listener);
      s.active = !s.stopped;
      return s.active;
    } catch {
      duskIpc.delete(api);
      return false;
    }
  })();
  return s.ready;
}

async function stopRisuNestDuskIpc(api) {
  const s = duskIpc.get(api);
  if (!s || s.stopped) return;
  s.stopped = true;
  s.active = false;
  await s.ready;
  try {
    if (typeof s.off === 'function') await s.off();
    else await api.removePluginChannelListener?.(DUSK_CHANNEL, s.listener);
  } catch {}
  duskIpc.delete(api);
}

async function writeStorageJson(api, key, value) {
  const ps = api?.pluginStorage;
  if (!ps || typeof ps.setItem !== 'function') {
    throw new Error('[DA Interop] pluginStorage.setItem을 찾을 수 없습니다.');
  }
  const v = JSON.stringify(value);
  await ps.setItem(key, v);
  const s = duskIpc.get(api);
  if (!s?.active || (key !== DUSK_REG_PREFIX + s.clientId && key !== DUSK_CALL_PREFIX + s.clientId)) return;
  try {
    await api.postPluginChannelMessage(DUSK_PLUGIN, DUSK_CHANNEL, { k: key, v });
  } catch (err) {
    if (key === DUSK_CALL_PREFIX + s.clientId) throw err;
  }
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
  if (DUSK_SECRET_KEY_RE.test(k) || k === DUSK_PERMS_KEY || k === 'dusk-interop-bind' || k === 'dusk.web.v1') {
    return { ok: false, error: 'Dusk 비밀 키와 연동 내부 키는 조회·변경할 수 없습니다.' };
  }
  return { ok: true, key: k };
}

async function readDuskCurrentChat(adapter, target = {}, options = {}) {
  const cur = await adapter.dusk.call('memory.current', null, options);
  if (!cur || typeof cur !== 'object' || cur.chaId || cur.chatId) return cur;
  if (typeof adapter?.readActiveChat !== 'function') return null;
  let active = null;
  try {
    active = await adapter.readActiveChat();
  } catch {
    return null;
  }
  const { char, chat } = active || {};
  if (!char?.chaId || !chat?.id) return null;
  const chaId = String(char.chaId), chatId = String(chat.id);
  if ((chat.risupotWikiScopeId && String(chat.risupotWikiScopeId) !== chatId) ||
      (target?.chaId && String(target.chaId) !== chaId) ||
      (target?.chatId && String(target.chatId) !== chatId)) return null;
  return { chaId, chatId };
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
 * Pure Read-Only probe of `da_interop:dusk`, `dusk.bridge.perms.v1`, and prior call/reply state
 * in `pluginStorage`. Never writes or prompts.
 *
 * Because Dusk Atelier does not remove `da_interop:dusk` on stop/uninstall, this also detects:
 * - explicit block (`perms[clientId].allow === false`)
 * - persisted unanswered stale call (`call.rev > reply.rev`, older than 35s, and `manifest.at <= call.at`)
 *   which automatically clears once Dusk starts again and publishes a newer `manifest.at`.
 */
async function readDuskManifest(api, { clientId = DUSK_CLIENT_ID } = {}) {
  const empty = {
    available: false,
    present: false,
    authorized: false,
    blocked: false,
    staleUnanswered: false,
    offlineReason: 'missing',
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
  const present = methods.length > 0 || Number(raw.spec) >= 1;
  if (!present) return empty;

  const manifestAt = Number(raw.at) || 0;
  const [perms, lastCall, lastReply] = await Promise.all([
    readStorageJson(api, DUSK_PERMS_KEY, null),
    readStorageJson(api, DUSK_CALL_PREFIX + clientId, null),
    readStorageJson(api, DUSK_REPLY_PREFIX + clientId, null),
  ]);
  const permEntry = perms && typeof perms === 'object' ? perms[clientId] : null;
  const authorized = permEntry?.allow === true;
  const blocked = permEntry?.allow === false;

  const callRev = Number.isInteger(lastCall?.rev) ? lastCall.rev : 0;
  const replyRev = Number.isInteger(lastReply?.rev) ? lastReply.rev : 0;
  const callAt = Number(lastCall?.at) || 0;
  const staleUnanswered = Boolean(
    callRev > replyRev &&
    callAt > 0 &&
    (Date.now() - callAt) > DUSK_STALE_CALL_GRACE_MS &&
    manifestAt <= callAt
  );

  const available = !blocked && !staleUnanswered;
  const offlineReason = blocked ? 'blocked' : (staleUnanswered ? 'stale_unanswered' : null);

  return {
    available,
    present: true,
    authorized,
    blocked,
    staleUnanswered,
    offlineReason,
    spec: Number(raw.spec) || 1,
    version: String(raw.version || ''),
    at: manifestAt,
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
    return `Dusk Atelier 연동 요청(${method || '호출'})이 거절되었습니다. 리스 화면 오른쪽 위 Dusk 허용 알림을 눌러 허용해 주세요. (차단했다면 Dusk 관리 → 플러그인 → 연동 설정 → Dusk 기능 허용에서 허용을 초기화할 수 있습니다.)`;
  }
  if (/^expired$/i.test(msg)) {
    return `Dusk Atelier가 30초 내에 요청(${method || '호출'})을 처리하지 못했습니다. Dusk 플러그인이 활성화되어 있고 현재 화면이 열려 있는지 확인해 주세요.`;
  }
  if (/^timeout/i.test(msg)) {
    return `Dusk Atelier 응답 시간이 초과되었습니다(${method || '호출'}). Dusk 플러그인이 꺼져 있거나 삭제되었을 수 있으며, 처음 연동 시 오른쪽 위 허용 알림을 놓치지 않았는지 확인해 주세요.`;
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
  constructor(api, { clientId = DUSK_CLIENT_ID, stepMs = DEFAULT_POLL_STEP_MS, onUnresponsive = null } = {}) {
    if (!DUSK_ID_RE.test(String(clientId || ''))) {
      throw new Error(`[DA Interop] 잘못된 clientId입니다: ${clientId}`);
    }
    this.api = api;
    this.clientId = clientId;
    this.stepMs = Math.max(5, Number(stepMs) || DEFAULT_POLL_STEP_MS);
    this.onUnresponsive = typeof onUnresponsive === 'function' ? onUnresponsive : null;
    this._chain = Promise.resolve();
    this._lastManifest = null;
    this._unresponsive = false;
    this._unresponsiveManifestAt = 0;
    this._lastAliveAt = 0;
  }

  isMarkedUnresponsive(manifest = this._lastManifest) {
    if (!this._unresponsive) return false;
    const at = Number(manifest?.at) || 0;
    if (at > this._unresponsiveManifestAt) {
      // Dusk republished da_interop:dusk after restart -> recover automatically
      this._unresponsive = false;
      this._unresponsiveManifestAt = 0;
      return false;
    }
    return true;
  }

  resetLiveness() {
    this._unresponsive = false;
    this._unresponsiveManifestAt = 0;
    this._lastAliveAt = 0;
  }

  async getManifest({ force = false } = {}) {
    if (force) this.resetLiveness();
    const manifest = await readDuskManifest(this.api, { clientId: this.clientId });
    if (manifest.present && this.isMarkedUnresponsive(manifest)) {
      manifest.available = false;
      manifest.offlineReason = 'unresponsive';
    }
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

  async probeLiveness({ timeoutMs = undefined, cacheMs = 60000, force = false, allowUnverifiedPing = false } = {}) {
    const manifest = await this.getManifest({ force });
    const manual = force && allowUnverifiedPing && isRisuNestIpcActive(this.api, this.clientId);
    if (!manifest.present && !manual) return { alive: false, reason: 'missing', manifest };
    if (manifest.blocked) return { alive: false, reason: 'blocked', manifest };
    if (!force && !manifest.available) return { alive: false, reason: manifest.offlineReason || 'unresponsive', manifest };
    if (!force && this._lastAliveAt > 0 && (Date.now() - this._lastAliveAt) < cacheMs && !this.isMarkedUnresponsive(manifest)) {
      return { alive: true, cached: true, manifest };
    }
    if (!manifest.authorized && !manual) {
      return { alive: Boolean(manifest.available), verified: false, reason: manifest.offlineReason || null, manifest };
    }
    try {
      const info = await this.call('dusk.info', null, {
        timeoutMs: timeoutMs ?? (manual ? 35000 : DEFAULT_LIVENESS_TIMEOUT_MS),
      });
      let fresh = await this.getManifest();
      if (
        manual &&
        Array.isArray(info?.methods) &&
        info.methods.length &&
        (!fresh.present || fresh.version !== String(info.version ?? '') || fresh.methods.length !== info.methods.length)
      ) {
        await writeStorageJson(this.api, DUSK_BRIDGE_KEY, {
          spec: DUSK_SPEC, version: info.version ?? '', methods: info.methods, at: Date.now(),
        });
        fresh = await this.getManifest();
      }
      return { alive: fresh.available, verified: true, reason: fresh.offlineReason, manifest: fresh };
    } catch (err) {
      const fresh = await this.getManifest();
      if (manual) {
        this._unresponsive = true;
        this._unresponsiveManifestAt = Number(fresh.at) || Date.now();
        return {
          alive: false, verified: true, reason: 'probe_failed', error: String(err),
          manifest: { ...fresh, available: false, offlineReason: 'probe_failed' },
        };
      }
      return { alive: false, verified: true, reason: 'timeout', error: err?.message || String(err), manifest: fresh };
    }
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

    const manifest = this._lastManifest || await readDuskManifest(this.api, { clientId: this.clientId });
    const def = manifest?.methodsByName?.get(method) || null;
    const isAi = method === 'ai.run' || method === 'memory.ask' || def?.kind === 'ai';
    const isAuthorizedNonWrite = Boolean(manifest?.authorized) && def?.kind !== 'write' && !isAi;

    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : (isAi
          ? DEFAULT_AI_TIMEOUT_MS
          : (isAuthorizedNonWrite ? DEFAULT_AUTHORIZED_READ_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS));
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
    // Dusk may retain the last reply after RisuHelper's local storage is reset.
    const floor = !prevCall && !prevReply && isRisuNestIpcActive(this.api, this.clientId) ? Date.now() : 0;
    const rev = Math.max(floor, Number(prevCall?.rev) || 0, Number(prevReply?.rev) || 0) + 1;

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
        // Dusk replied -> bridge is definitely alive
        this._unresponsive = false;
        this._unresponsiveManifestAt = 0;
        this._lastAliveAt = Date.now();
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

    // Zero reply within timeout -> trip unresponsive circuit breaker so subsequent turns don't stall
    this._unresponsive = true;
    this._unresponsiveManifestAt = Number(manifest?.at) || Date.now();
    try { this.onUnresponsive?.({ method, manifest }); } catch {}
    throw new Error(formatDuskBridgeError('timeout', method));
  }
}

/**
 * Bidirectional ② DA Interop host registration (`da_interop:reg:risuhelper`) so Dusk Atelier's
 * plugin settings screen can view/adjust RisuHelper settings and trigger safe actions (e.g. open).
 * RisuNest can register first to obtain da_interop:dusk.
 * `stop()` halts RisuHelper's local polling timers cleanly on plugin unload while preserving
 * `da_interop:reg:risuhelper` per DA Interop v1 convention (Dusk lets users prune stale entries).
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
    const manifest = await readDuskManifest(api, { clientId: id });
    if (!manifest.available && (manifest.present || !isRisuNestIpcActive(api, id))) return null;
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
      actionsActive: validActions.map(a => a.key),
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
      if (!req) return;
      const reqRev = Number(req.rev) || 0;
      // Clear cached actionResult once Dusk writes an ack >= lastAction.actionFor
      if (
        !(reqRev > actionRev) &&
        Number(req.ack) > 0 &&
        Number(lastAction.actionFor) > 0 &&
        Number(req.ack) >= Number(lastAction.actionFor) &&
        lastAction.actionResult !== null &&
        lastAction.actionResult !== undefined
      ) {
        lastAction = { ...lastAction, actionResult: null };
        await publish();
        return;
      }
      if (!(reqRev > actionRev)) return;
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
            rev: reqRev,
            source: 'dusk-atelier',
          });
          actionResult = out === undefined ? null : cloneJson(out);
          if (JSON.stringify(actionResult).length > DUSK_ACTION_RESULT_MAX) {
            actionResult = null;
            actionError = 'result too large';
          }
        } catch (err) {
          actionError = String(err?.message ?? err);
        }
      }
      // Advance actionRev ONLY after execution completes so concurrent publish()/refresh()
      // cannot broadcast actionRev prematurely with a stale actionResult.
      actionRev = reqRev;
      lastAction = { actionKey: req.key, actionFor: reqRev, actionResult, actionError };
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
    lastAction = { actionKey: stale.key ?? null, actionFor: Number(stale.rev), actionResult: null, actionError: 'expired' };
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
  DUSK_PERMS_KEY,
  DUSK_CALL_PREFIX,
  DUSK_REPLY_PREFIX,
  DUSK_REG_PREFIX,
  DUSK_PATCH_PREFIX,
  DUSK_ACTION_PREFIX,
  DUSK_CLIENT_ID,
  DUSK_KEY_RE,
  DUSK_METHOD_NAME_RE,
  DUSK_ACTION_KEY_RE,
  DUSK_KINDS,
  DUSK_RESULT_MAX,
  DUSK_ACTION_RESULT_MAX,
  DUSK_CALL_TTL_MS,
  DUSK_STALE_CALL_GRACE_MS,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_AUTHORIZED_READ_TIMEOUT_MS,
  DEFAULT_LIVENESS_TIMEOUT_MS,
  DEFAULT_AI_TIMEOUT_MS,
  LONG_TERM_MEMORY_METHODS,
  ensureRisuNestDuskIpc,
  stopRisuNestDuskIpc,
  isRisuNestIpcActive,
  readDuskCurrentChat,
  inspectRawStorageKey,
  validateDuskPath,
  validateDuskStorageKey,
  getValueAtPath,
  readDuskManifest,
  formatDuskBridgeError,
  DuskInteropClient,
  startRisuHelperInteropHost,
};
