// Serialisable undo journal.
//
// A change is recorded as the list of operations that turn the entity's previous state into
// the state RisuHelper wrote. Operations are plain JSON, so the journal can be persisted and
// replayed after a reload. Reverting is guarded: an operation is only undone while the host
// still holds the value RisuHelper wrote, so later edits by the user are reported as conflicts
// instead of being overwritten.

const ID_KEYS = ['chatId', 'id', 'chaId'];
const ANCHOR_KEYS = ['comment', 'key', 'name', 'title', 'role', 'in', 'type'];
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidIdValue(v) {
  return (typeof v === 'string' && v.length > 0) || (typeof v === 'number' && Number.isFinite(v));
}

const toObjectTag = (v) => Object.prototype.toString.call(v);
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get || null;
const sharedArrayBufferByteLengthGetter = typeof SharedArrayBuffer === 'function'
  ? (Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get || null)
  : null;
const regExpSourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get || null;
const regExpFlagsGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags')?.get || null;

function isDateValue(v) {
  if (!v || typeof v !== 'object' || toObjectTag(v) !== '[object Date]') return false;
  try { Date.prototype.getTime.call(v); return true; } catch { return false; }
}

function isRegExpValue(v) {
  if (!v || typeof v !== 'object' || toObjectTag(v) !== '[object RegExp]') return false;
  if (regExpSourceGetter) {
    try { regExpSourceGetter.call(v); return true; } catch { return false; }
  }
  return true;
}

function isSetValue(v) {
  if (!v || typeof v !== 'object' || toObjectTag(v) !== '[object Set]') return false;
  try { Set.prototype.has.call(v, undefined); return true; } catch { return false; }
}

function isMapValue(v) {
  if (!v || typeof v !== 'object' || toObjectTag(v) !== '[object Map]') return false;
  try { Map.prototype.has.call(v, undefined); return true; } catch { return false; }
}

function isArrayBufferValue(v) {
  if (!v || typeof v !== 'object') return false;
  const tag = toObjectTag(v);
  if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
  if (tag === '[object ArrayBuffer]' && arrayBufferByteLengthGetter) {
    try { arrayBufferByteLengthGetter.call(v); return true; } catch { return false; }
  }
  if (tag === '[object SharedArrayBuffer]' && sharedArrayBufferByteLengthGetter) {
    try { sharedArrayBufferByteLengthGetter.call(v); return true; } catch { return false; }
  }
  return true;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cloneStructuredFallback(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (isDateValue(value)) {
    const out = new Date(Date.prototype.getTime.call(value));
    seen.set(value, out);
    return out;
  }
  if (isRegExpValue(value)) {
    const src = regExpSourceGetter ? regExpSourceGetter.call(value) : value.source;
    const flags = regExpFlagsGetter ? regExpFlagsGetter.call(value) : value.flags;
    const re = new RegExp(src, flags);
    re.lastIndex = value.lastIndex;
    seen.set(value, re);
    return re;
  }
  if (isSetValue(value)) {
    const out = new Set();
    seen.set(value, out);
    Set.prototype.forEach.call(value, (el) => {
      out.add(cloneStructuredFallback(el, seen));
    });
    return out;
  }
  if (isMapValue(value)) {
    const out = new Map();
    seen.set(value, out);
    Map.prototype.forEach.call(value, (val, key) => {
      out.set(cloneStructuredFallback(key, seen), cloneStructuredFallback(val, seen));
    });
    return out;
  }
  if (isArrayBufferValue(value)) {
    const bytes = new Uint8Array(value);
    const out = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(out).set(bytes);
    seen.set(value, out);
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    const clonedBuf = cloneStructuredFallback(value.buffer, seen);
    const tag = toObjectTag(value);
    const ctorName = tag.slice(8, -1);
    const LocalCtor = typeof globalThis[ctorName] === 'function' ? globalThis[ctorName] : value.constructor;
    let out;
    if (ctorName === 'DataView') {
      out = new DataView(clonedBuf, value.byteOffset, value.byteLength);
    } else if (typeof LocalCtor === 'function') {
      try {
        out = new LocalCtor(clonedBuf, value.byteOffset, /** @type {any} */ (value).length);
      } catch {
        out = new Uint8Array(clonedBuf, value.byteOffset, value.byteLength);
      }
    } else {
      out = new Uint8Array(clonedBuf, value.byteOffset, value.byteLength);
    }
    seen.set(value, out);
    return out;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      if (i in value) out[i] = cloneStructuredFallback(value[i], seen);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, out);
    for (const k of Object.keys(value)) {
      if (BAD_KEYS.has(k)) continue;
      out[k] = cloneStructuredFallback(value[k], seen);
    }
    return out;
  }
  try {
    const out = Object.create(Object.getPrototypeOf(value));
    seen.set(value, out);
    for (const k of Object.keys(value)) {
      if (BAD_KEYS.has(k)) continue;
      out[k] = cloneStructuredFallback(value[k], seen);
    }
    return out;
  } catch {
    return value;
  }
}

// The live entity is cloned structurally (keeps values JSON cannot represent, including when
// `structuredClone` is unavailable or fails on non-cloneable sibling fields); recorded operation
// values are always JSON.
function cloneDeep(value) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch {}
  }
  return cloneStructuredFallback(value);
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto === null || proto === Object.prototype) return true;
  return (
    Object.getPrototypeOf(proto) === null &&
    typeof proto.constructor === 'function' &&
    proto.constructor.name === 'Object' &&
    proto.constructor.prototype === proto &&
    Object.prototype.toString.call(v) === '[object Object]'
  );
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (isDateValue(a) && isDateValue(b)) {
    return Object.is(Date.prototype.getTime.call(a), Date.prototype.getTime.call(b));
  }
  if (isRegExpValue(a) && isRegExpValue(b)) {
    const srcA = regExpSourceGetter ? regExpSourceGetter.call(a) : a.source;
    const srcB = regExpSourceGetter ? regExpSourceGetter.call(b) : b.source;
    const flA = regExpFlagsGetter ? regExpFlagsGetter.call(a) : a.flags;
    const flB = regExpFlagsGetter ? regExpFlagsGetter.call(b) : b.flags;
    return srcA === srcB && flA === flB;
  }
  if (isSetValue(a) && isSetValue(b)) {
    const arrA = [];
    const arrB = [];
    Set.prototype.forEach.call(a, el => arrA.push(el));
    Set.prototype.forEach.call(b, el => arrB.push(el));
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) if (!deepEqual(arrA[i], arrB[i])) return false;
    return true;
  }
  if (isMapValue(a) && isMapValue(b)) {
    const entA = [];
    const entB = [];
    Map.prototype.forEach.call(a, (v, k) => entA.push([k, v]));
    Map.prototype.forEach.call(b, (v, k) => entB.push([k, v]));
    if (entA.length !== entB.length) return false;
    for (let i = 0; i < entA.length; i++) {
      if (!deepEqual(entA[i][0], entB[i][0]) || !deepEqual(entA[i][1], entB[i][1])) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (toObjectTag(a) !== toObjectTag(b) || a.byteLength !== b.byteLength) return false;
    const ba = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const bb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < ba.length; i++) if (ba[i] !== bb[i]) return false;
    return true;
  }
  if (isArrayBufferValue(a) && isArrayBufferValue(b)) {
    if (toObjectTag(a) !== toObjectTag(b)) return false;
    const ba = new Uint8Array(a);
    const bb = new Uint8Array(b);
    if (ba.length !== bb.length) return false;
    for (let i = 0; i < ba.length; i++) if (ba[i] !== bb[i]) return false;
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const hasA = i in a;
      const hasB = i in b;
      if (hasA !== hasB) return false;
      if (hasA && !deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).filter(k => a[k] !== undefined);
    const kb = Object.keys(b).filter(k => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
    return true;
  }
  return false;
}

/**
 * Deterministic structural serializer that faithfully distinguishes `Map`, `Set`, `Date`, `RegExp`,
 * `undefined`, sparse array holes, `-0`, `NaN`, `Infinity`, `BigInt`, typed arrays, and custom
 * classes across JS realms so content-pin hashes never collide on non-JSON values (R27, R28).
 */
function canonicalSerializeValue(value, seen = new WeakSet()) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t === 'boolean') return `b:${value ? '1' : '0'}`;
  if (t === 'number') {
    if (Object.is(value, -0)) return 'n:-0';
    return `n:${String(value)}`;
  }
  if (t === 'string') return `s:${JSON.stringify(value)}`;
  if (t === 'bigint') return `bi:${value.toString()}`;
  if (t === 'symbol') return `sym:${String(value)}`;
  if (t === 'function') return `fn:${value.name || ''}`;
  if (seen.has(value)) return '<circular>';
  seen.add(value);
  try {
    if (isDateValue(value)) {
      const ms = Date.prototype.getTime.call(value);
      return `date:${Number.isNaN(ms) ? 'NaN' : Date.prototype.toISOString.call(value)}`;
    }
    if (isRegExpValue(value)) {
      const src = regExpSourceGetter ? regExpSourceGetter.call(value) : value.source;
      const fl = regExpFlagsGetter ? regExpFlagsGetter.call(value) : value.flags;
      return `re:${JSON.stringify(src)}/${fl}`;
    }
    if (isSetValue(value)) {
      const parts = [];
      Set.prototype.forEach.call(value, (el) => {
        parts.push(canonicalSerializeValue(el, seen));
      });
      return `set:[${parts.join(',')}]`;
    }
    if (isMapValue(value)) {
      const parts = [];
      Map.prototype.forEach.call(value, (v, k) => {
        parts.push(`${canonicalSerializeValue(k, seen)}=>${canonicalSerializeValue(v, seen)}`);
      });
      return `map:[${parts.join(',')}]`;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      let h1 = 2166136261;
      let h2 = 2166136261 ^ bytes.length;
      for (let i = 0; i < bytes.length; i++) {
        h1 = Math.imul(h1 ^ bytes[i], 16777619) >>> 0;
        h2 = Math.imul(h2 ^ ((bytes[i] + i) & 0xff), 2246822519) >>> 0;
      }
      const viewName = toObjectTag(value).slice(8, -1) || value.constructor?.name || 'View';
      return `bin:${viewName}:${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`;
    }
    if (isArrayBufferValue(value)) {
      const bytes = new Uint8Array(value);
      let h1 = 2166136261;
      let h2 = 2166136261 ^ bytes.length;
      for (let i = 0; i < bytes.length; i++) {
        h1 = Math.imul(h1 ^ bytes[i], 16777619) >>> 0;
        h2 = Math.imul(h2 ^ ((bytes[i] + i) & 0xff), 2246822519) >>> 0;
      }
      const abTag = toObjectTag(value) === '[object SharedArrayBuffer]' ? 'sab' : 'ab';
      return `${abTag}:${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`;
    }
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i++) {
        parts.push(i in value ? canonicalSerializeValue(value[i], seen) : '<hole>');
      }
      return `arr:[${parts.join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const body = keys.map(k => `${JSON.stringify(k)}:${canonicalSerializeValue(value[k], seen)}`).join(',');
    if (isPlainObject(value)) return `obj:{${body}}`;
    return `cls:${value.constructor?.name || 'Object'}{${body}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * True while `current` still holds what was written. Objects may have gained extra properties
 * (hosts normalise saved entries), but every written property must be unchanged.
 */
function matchesWritten(current, written) {
  if (Object.is(current, written)) return true;
  if (
    isDateValue(written) ||
    isRegExpValue(written) ||
    isSetValue(written) ||
    isMapValue(written) ||
    isArrayBufferValue(written) ||
    ArrayBuffer.isView(written)
  ) {
    return deepEqual(current, written);
  }
  if (Array.isArray(written)) {
    if (!Array.isArray(current) || current.length !== written.length) return false;
    for (let i = 0; i < written.length; i++) {
      const hasC = i in current;
      const hasW = i in written;
      if (hasC !== hasW) return false;
      if (hasW && !matchesWritten(current[i], written[i])) return false;
    }
    return true;
  }
  if (isPlainObject(written)) {
    if (!isPlainObject(current)) return false;
    for (const k of Object.keys(written)) {
      if (written[k] === undefined) continue;
      if (!matchesWritten(current[k], written[k])) return false;
    }
    return true;
  }
  return false;
}

function uniqueIdKey(...lists) {
  for (const key of ID_KEYS) {
    const ok = lists.every(list => {
      const seen = new Set();
      for (const el of list) {
        if (!isPlainObject(el) || !isValidIdValue(el[key]) || seen.has(el[key])) return false;
        seen.add(el[key]);
      }
      return true;
    });
    if (ok && lists.some(list => list.length > 0)) return key;
  }
  return null;
}

function buildIdFreqMaps(list) {
  const maps = {};
  for (const key of ID_KEYS) maps[key] = new Map();
  for (const el of list) {
    if (!isPlainObject(el)) continue;
    for (const key of ID_KEYS) {
      const val = el[key];
      if (isValidIdValue(val)) {
        const m = maps[key];
        m.set(val, (m.get(val) || 0) + 1);
      }
    }
  }
  return maps;
}

function elementUniqueIdSegment(beforeEl, afterEl, beforeIdMaps, afterIdMaps) {
  if (!isPlainObject(beforeEl) || !isPlainObject(afterEl)) return null;
  for (const key of ID_KEYS) {
    const bv = beforeEl[key];
    const av = afterEl[key];
    if (!isValidIdValue(bv) || bv !== av) continue;
    if (beforeIdMaps[key].get(bv) === 1 && afterIdMaps[key].get(av) === 1) {
      return { k: key, v: bv };
    }
  }
  return null;
}

function elementUniqueIdKeyInList(el, idMaps) {
  if (!isPlainObject(el)) return null;
  for (const key of ID_KEYS) {
    const val = el[key];
    if (!isValidIdValue(val)) continue;
    if (idMaps[key].get(val) === 1) return key;
  }
  return null;
}

function hasNoPlainObject(v) {
  if (v === null || typeof v !== 'object') return true;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (!hasNoPlainObject(v[i])) return false;
    }
    return true;
  }
  return false;
}

function canonicalValueKey(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'number' || t === 'boolean') return `${t}:${String(v)}`;
  if (t === 'undefined') return 'undef';
  if (Array.isArray(v)) {
    const parts = new Array(v.length);
    for (let i = 0; i < v.length; i++) parts[i] = canonicalValueKey(v[i]);
    return `[${parts.join(',')}]`;
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
    const parts = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      parts[i] = `${JSON.stringify(k)}:${canonicalValueKey(v[k])}`;
    }
    return `{${parts.join(',')}}`;
  }
  return `other:${String(v)}`;
}

const MAX_STRUCT_INDEX_DEPTH = 8;
const MAX_STRUCT_INDEX_TOKENS = 64;
const MAX_STRUCT_CANDIDATE_CHECKS = 512;

function escapePathSegment(seg) {
  return String(seg).replace(/[\\\0/.[\]]/g, ch => `\\${ch}`);
}

/**
 * Extract discriminating structural constraints that ANY `el` satisfying `matchesWritten(el, val)`
 * MUST also possess (sound necessary conditions under superset object matching & exact-length
 * array matching). Indexes nested scalar paths inside plain objects AND arrays of objects so
 * nested-object / array-of-object lists avoid O(N^2) candidate scans (M2).
 */
function collectStructuralTokens(val, prefix, out, depth = 0, state = null) {
  if (out.length >= MAX_STRUCT_INDEX_TOKENS) {
    if (state) state.truncated = true;
    return;
  }
  if (hasNoPlainObject(val)) {
    out.push(`${prefix}\0eq:${canonicalValueKey(val)}`);
    return;
  }
  if (depth >= MAX_STRUCT_INDEX_DEPTH) {
    if (Array.isArray(val)) out.push(`${prefix}\0arr:${val.length}`);
    else if (isPlainObject(val)) out.push(`${prefix}\0obj`);
    return;
  }
  if (Array.isArray(val)) {
    out.push(`${prefix}\0arr:${val.length}`);
    for (let i = 0; i < val.length; i++) {
      if (out.length >= MAX_STRUCT_INDEX_TOKENS) {
        if (state) state.truncated = true;
        return;
      }
      collectStructuralTokens(val[i], `${prefix}/a${val.length}[${i}]`, out, depth + 1, state);
    }
    return;
  }
  if (isPlainObject(val)) {
    out.push(`${prefix}\0obj`);
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = val[k];
      if (v === undefined) continue;
      if (out.length >= MAX_STRUCT_INDEX_TOKENS) {
        if (state) state.truncated = true;
        return;
      }
      collectStructuralTokens(v, `${prefix}/.${escapePathSegment(k)}`, out, depth + 1, state);
    }
  }
}

/**
 * Sound O(N) recursive structural index for `matchesWritten(el, inserted)` uniqueness checks in
 * large arrays:
 * - Object-free values (`hasNoPlainObject`) require exact equality under `matchesWritten` -> O(1).
 * - Plain objects and arrays containing objects extract necessary nested scalar/structure tokens
 *   and scan ONLY the smallest inverted posting list PLUS any elements whose own token collection
 *   was truncated by `MAX_STRUCT_INDEX_TOKENS` (deduplicated by array index, preserving 100%
 *   soundness under superset matching even when an element has >63 preceding properties, H1).
 * - A bounded combined candidate check budget (`MAX_STRUCT_CANDIDATE_CHECKS`) guarantees
 *   worst-case O(N) behavior even on adversarial inputs by conservatively returning `false`
 *   (strict conflict guard on Undo).
 */
function buildInsertUniquenessIndex(list) {
  const exactCount = new Map();
  const tokenIndex = new Map();
  const truncatedIndices = [];
  for (let idx = 0; idx < list.length; idx++) {
    const el = list[idx];
    const ck = canonicalValueKey(el);
    exactCount.set(ck, (exactCount.get(ck) || 0) + 1);
    if (!hasNoPlainObject(el)) {
      const tokens = [];
      const state = { truncated: false };
      collectStructuralTokens(el, '', tokens, 0, state);
      for (let j = 0; j < tokens.length; j++) {
        const tok = tokens[j];
        let arr = tokenIndex.get(tok);
        if (!arr) {
          arr = [];
          tokenIndex.set(tok, arr);
        }
        arr.push(idx);
      }
      if (state.truncated) {
        truncatedIndices.push(idx);
      }
    }
  }
  return {
    isUnique(inserted) {
      const ck = canonicalValueKey(inserted);
      if ((exactCount.get(ck) || 0) > 1) return false;
      if (hasNoPlainObject(inserted)) return true;
      const tokens = [];
      collectStructuralTokens(inserted, '', tokens, 0, null);
      let smallest = null;
      for (let i = 0; i < tokens.length; i++) {
        const cand = tokenIndex.get(tokens[i]) || [];
        if (!smallest || cand.length < smallest.length) {
          smallest = cand;
          if (smallest.length === 0) break;
        }
      }
      if (!smallest) {
        if (list.length > MAX_STRUCT_CANDIDATE_CHECKS) return false;
        let matches = 0;
        for (let i = 0; i < list.length; i++) {
          if (matchesWritten(list[i], inserted)) {
            matches++;
            if (matches > 1) return false;
          }
        }
        return true;
      }
      const seen = new Set();
      let checks = 0;
      let matches = 0;
      const scanIndices = (arr) => {
        for (let i = 0; i < arr.length; i++) {
          const candIdx = arr[i];
          if (seen.has(candIdx)) continue;
          seen.add(candIdx);
          if (checks >= MAX_STRUCT_CANDIDATE_CHECKS) {
            return 'budget_exceeded';
          }
          checks++;
          if (matchesWritten(list[candIdx], inserted)) {
            matches++;
            if (matches > 1) return 'duplicate';
          }
        }
        return 'ok';
      };
      if (scanIndices(smallest) !== 'ok') return false;
      if (truncatedIndices.length > 0 && scanIndices(truncatedIndices) !== 'ok') return false;
      return true;
    },
  };
}

function anchorOf(element) {
  if (!isPlainObject(element)) return null;
  const anchor = {};
  for (const k of ANCHOR_KEYS) {
    if (typeof element[k] === 'string') anchor[k] = element[k];
  }
  return Object.keys(anchor).length > 0 ? anchor : null;
}

function indexSegment(index, element) {
  const anchor = anchorOf(element);
  return anchor ? { i: index, a: anchor } : index;
}

/**
 * For non-id arrays where `after` is strictly shorter than `before`, checks whether `after` is
 * an ordered subsequence of `before` (i.e. a pure deletion of one or more entries).
 * Returns the ascending list of removed indices in `before`, or null if elements were rewritten.
 */
function findRemovedIndices(before, after) {
  if (after.length >= before.length) return null;
  // Match common prefix and suffix first so deleting one of two identical adjacent entries
  // records the exact removed slot.
  let pre = 0;
  while (pre < after.length && deepEqual(before[pre], after[pre])) pre++;
  let suf = 0;
  while (
    suf < after.length - pre &&
    deepEqual(before[before.length - 1 - suf], after[after.length - 1 - suf])
  ) {
    suf++;
  }
  if (pre + suf === after.length) {
    const removed = [];
    for (let i = pre; i < before.length - suf; i++) removed.push(i);
    return removed;
  }
  const removed = [];
  let ai = pre;
  const afterEnd = after.length - suf;
  const beforeEnd = before.length - suf;
  for (let bi = pre; bi < beforeEnd; bi++) {
    if (ai < afterEnd && deepEqual(before[bi], after[ai])) {
      ai++;
    } else {
      removed.push(bi);
    }
  }
  return ai === afterEnd ? removed : null;
}

/**
 * Computes the operations that turn `before` into `after`.
 * Path segments: object key (string), list index (number), `{ k, v }` (list element whose
 * id-like property `k` equals `v`), or `{ i, a }` (list index plus identifying properties).
 */
function diffValues(before, after, path = [], ops = [], opts = null) {
  if (deepEqual(before, after)) return ops;

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (BAD_KEYS.has(key)) continue;
      const ownBefore = Object.hasOwn(before, key);
      const ownAfter = Object.hasOwn(after, key);
      const inBefore = ownBefore && before[key] !== undefined;
      const inAfter = ownAfter && after[key] !== undefined;
      if (inBefore && inAfter) {
        diffValues(before[key], after[key], [...path, key], ops, opts);
      } else if (inAfter) {
        ops.push({
          op: 'set',
          path: [...path, key],
          had: ownBefore,
          ...(ownBefore ? { oldWasUndefined: true } : {}),
          value: cloneDeep(after[key]),
        });
      } else if (inBefore) {
        ops.push({
          op: 'set',
          path: [...path, key],
          had: true,
          old: cloneDeep(before[key]),
          gone: !ownAfter,
          ...(ownAfter ? { valueWasUndefined: true } : {}),
        });
      } else if (ownBefore !== ownAfter) {
        if (ownAfter) {
          ops.push({ op: 'set', path: [...path, key], had: false, valueWasUndefined: true });
        } else {
          ops.push({ op: 'set', path: [...path, key], had: true, oldWasUndefined: true, gone: true });
        }
      }
    }
    return ops;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const idKey = uniqueIdKey(before, after);
    if (idKey) {
      const afterById = new Map(after.map(el => [el[idKey], el]));
      const beforeIds = new Set(before.map(el => el[idKey]));
      const survived = before.filter(el => afterById.has(el[idKey]));
      if (survived.length > 0 || before.length === 0 || after.length === 0) {
        for (const el of survived) {
          diffValues(el, afterById.get(el[idKey]), [...path, { k: idKey, v: el[idKey] }], ops, opts);
        }
        // Emit removals in descending index order so reverse-order revert re-inserts in ascending order.
        for (let i = before.length - 1; i >= 0; i--) {
          if (!afterById.has(before[i][idKey])) {
            ops.push({ op: 'remove', path: [...path], index: i, value: cloneDeep(before[i]), idKey });
          }
        }
        after.forEach((el, index) => {
          if (!beforeIds.has(el[idKey])) ops.push({ op: 'insert', path: [...path], index, value: cloneDeep(el) });
        });
        return ops;
      }
    } else if (after.length >= before.length) {
      const anchorBefore = opts?.anchorFrom === 'before';
      const beforeIdMaps = buildIdFreqMaps(before);
      const afterIdMaps = buildIdFreqMaps(after);
      for (let i = 0; i < before.length; i++) {
        if (before[i] === after[i] || deepEqual(before[i], after[i])) continue;
        const idSeg = elementUniqueIdSegment(before[i], after[i], beforeIdMaps, afterIdMaps);
        const seg = idSeg || indexSegment(i, anchorBefore ? before[i] : after[i]);
        diffValues(before[i], after[i], [...path, seg], ops, opts);
      }
      if (after.length > before.length) {
        const insertCount = after.length - before.length;
        const useIndex = after.length * insertCount > 4096;
        let uniquenessIndex = null;
        for (let i = before.length; i < after.length; i++) {
          const inserted = after[i];
          const insertedIdKey = isPlainObject(inserted)
            ? ID_KEYS.find(k => isValidIdValue(inserted[k]))
            : null;
          let exactUniqueAtInsert;
          if (insertedIdKey) {
            if (afterIdMaps[insertedIdKey].get(inserted[insertedIdKey]) > 1) {
              exactUniqueAtInsert = false;
            }
          } else if (useIndex) {
            if (!uniquenessIndex) uniquenessIndex = buildInsertUniquenessIndex(after);
            if (!uniquenessIndex.isUnique(inserted)) exactUniqueAtInsert = false;
          } else {
            let matches = 0;
            for (const el of after) {
              if (matchesWritten(el, inserted)) {
                matches++;
                if (matches > 1) break;
              }
            }
            if (matches > 1) exactUniqueAtInsert = false;
          }
          ops.push({
            op: 'insert',
            path: [...path],
            index: i,
            value: cloneDeep(inserted),
            ...(exactUniqueAtInsert === false ? { exactUniqueAtInsert: false } : {}),
          });
        }
      }
      return ops;
    } else {
      const removedIndices = findRemovedIndices(before, after);
      if (removedIndices && removedIndices.length > 0) {
        const beforeIdMaps = buildIdFreqMaps(before);
        // Emit in descending order so reverse-order revert restores original positions cleanly.
        for (let i = removedIndices.length - 1; i >= 0; i--) {
          const idx = removedIndices[i];
          const elIdKey = elementUniqueIdKeyInList(before[idx], beforeIdMaps);
          ops.push({
            op: 'remove',
            path: [...path],
            index: idx,
            value: cloneDeep(before[idx]),
            ...(elIdKey ? { idKey: elIdKey } : {}),
          });
        }
        return ops;
      }
    }
  }

  ops.push({ op: 'set', path: [...path], had: true, old: cloneDeep(before), value: cloneDeep(after) });
  return ops;
}

function anchorMatches(element, anchor) {
  if (!isPlainObject(element)) return false;
  return Object.keys(anchor).every(k => element[k] === anchor[k]);
}

function stepInto(container, seg, anchorCache = null, opts = null) {
  if (typeof seg === 'string') {
    if (!isPlainObject(container) || BAD_KEYS.has(seg)) return null;
    return { parent: container, key: seg };
  }
  if (!Array.isArray(container)) return null;
  if (typeof seg === 'number') {
    return seg >= 0 && seg < container.length ? { parent: container, key: seg } : null;
  }
  if (seg && typeof seg === 'object' && 'k' in seg) {
    if (opts?.strictUniqueId) {
      const hits = [];
      for (let idx = 0; idx < container.length; idx++) {
        const el = container[idx];
        if (isPlainObject(el) && el[seg.k] === seg.v) hits.push(idx);
      }
      return hits.length === 1 ? { parent: container, key: hits[0] } : null;
    }
    const idx = container.findIndex(el => isPlainObject(el) && el[seg.k] === seg.v);
    return idx === -1 ? null : { parent: container, key: idx };
  }
  if (seg && typeof seg === 'object' && 'i' in seg) {
    const cacheKey = anchorCache ? JSON.stringify(seg) : null;
    if (anchorCache) {
      const cached = anchorCache.get(container)?.get(cacheKey);
      if (cached !== undefined) {
        const curIdx = container.indexOf(cached);
        return curIdx === -1 ? null : { parent: container, key: curIdx };
      }
    }
    let foundIdx = -1;
    if (seg.i >= 0 && seg.i < container.length && anchorMatches(container[seg.i], seg.a)) {
      foundIdx = seg.i;
    } else {
      const hits = [];
      container.forEach((el, idx) => { if (anchorMatches(el, seg.a)) hits.push(idx); });
      if (hits.length === 1) foundIdx = hits[0];
    }
    if (foundIdx === -1) return null;
    if (anchorCache) {
      let bySeg = anchorCache.get(container);
      if (!bySeg) {
        bySeg = new Map();
        anchorCache.set(container, bySeg);
      }
      bySeg.set(cacheKey, container[foundIdx]);
    }
    return { parent: container, key: foundIdx };
  }
  return null;
}

function locate(root, path, anchorCache = null, opts = null) {
  let container = root;
  let slot = null;
  for (let n = 0; n < path.length; n++) {
    slot = stepInto(container, path[n], anchorCache, opts);
    if (!slot) return null;
    if (n < path.length - 1) container = slot.parent[slot.key];
  }
  return slot;
}

function resolveValue(root, path, anchorCache = null, opts = null) {
  if (path.length === 0) return { found: true, value: root };
  const slot = locate(root, path, anchorCache, opts);
  if (!slot) return { found: false };
  return { found: true, value: slot.parent[slot.key] };
}

function describePath(path) {
  return path.map(seg => {
    if (typeof seg === 'string') return seg;
    if (typeof seg === 'number') return `#${seg + 1}`;
    if ('k' in seg) return String(seg.v);
    return seg.a?.comment || seg.a?.name || seg.a?.title || `#${seg.i + 1}`;
  }).join(' › ');
}

/**
 * Undoes `ops` on `current` (not mutated). Returns the reverted value, how many operations were
 * undone, and the operations that were skipped because the host no longer holds what was written.
 */
function revertOps(current, ops) {
  let root = cloneDeep(current);
  let reverted = 0;
  const conflicts = [];
  const conflictIdentities = [];
  // Keep anchored element identity stable within a single revert pass so reverting an anchor
  // property (e.g. `comment` or `key`) never breaks locating the same element for its sibling ops.
  const anchorCache = new WeakMap();
  const revertOptsCfg = { strictUniqueId: true };

  const pushConflict = (opIdx, op, where, reason) => {
    conflicts.push({ path: where, reason });
    conflictIdentities.push(JSON.stringify([opIdx, op?.op || 'set', op?.path || [], where, reason]));
  };

  for (let n = ops.length - 1; n >= 0; n--) {
    const op = ops[n];
    const where = describePath(op.path);

    if (op.op === 'insert') {
      const target = resolveValue(root, op.path, anchorCache, revertOptsCfg);
      if (!target.found || !Array.isArray(target.value)) {
        pushConflict(n, op, where, '추가했던 항목이 들어 있던 목록을 찾을 수 없습니다.');
        continue;
      }
      const list = target.value;
      const insertedIdKey = isPlainObject(op.value)
        ? ID_KEYS.find(k => isValidIdValue(op.value[k]))
        : null;
      let at = -1;
      if (op.exactUniqueAtInsert !== false && insertedIdKey) {
        const idVal = op.value[insertedIdKey];
        const idHits = [];
        for (let i = 0; i < list.length; i++) {
          if (isPlainObject(list[i]) && list[i][insertedIdKey] === idVal) idHits.push(i);
        }
        if (idHits.length === 1 && matchesWritten(list[idHits[0]], op.value)) {
          at = idHits[0];
        }
      } else if (op.exactUniqueAtInsert !== false) {
        const hits = [];
        for (let i = 0; i < list.length; i++) {
          if (matchesWritten(list[i], op.value)) hits.push(i);
        }
        if (hits.length === 1) at = hits[0];
      }
      if (at === -1) {
        pushConflict(n, op, where, '추가했던 항목이 이후 수정되었거나 삭제·중복되었습니다.');
        continue;
      }
      list.splice(at, 1);
      reverted++;
      continue;
    }

    if (op.op === 'remove') {
      const target = resolveValue(root, op.path, anchorCache, revertOptsCfg);
      if (!target.found || !Array.isArray(target.value)) {
        pushConflict(n, op, where, '삭제했던 항목이 들어 있던 목록을 찾을 수 없습니다.');
        continue;
      }
      const list = target.value;
      if (
        op.idKey &&
        isPlainObject(op.value) &&
        isValidIdValue(op.value[op.idKey]) &&
        list.some(el => isPlainObject(el) && el[op.idKey] === op.value[op.idKey])
      ) {
        pushConflict(n, op, where, '삭제했던 항목과 같은 ID의 항목이 이미 목록에 존재합니다.');
        continue;
      }
      const at = Math.max(0, Math.min(Number.isInteger(op.index) ? op.index : list.length, list.length));
      list.splice(at, 0, cloneDeep(op.value));
      reverted++;
      continue;
    }

    if (op.path.length === 0) {
      if (!matchesWritten(root, op.value)) {
        pushConflict(n, op, '(전체)', '적용 이후 값이 다시 변경되었습니다.');
        continue;
      }
      root = cloneDeep(op.old);
      reverted++;
      continue;
    }

    const slot = locate(root, op.path, anchorCache, revertOptsCfg);
    if (!slot) {
      pushConflict(n, op, where, '대상 항목을 찾을 수 없습니다.');
      continue;
    }
    const hasOwnKey = Array.isArray(slot.parent) ? true : Object.hasOwn(slot.parent, slot.key);
    const exists = Array.isArray(slot.parent)
      ? true
      : hasOwnKey && slot.parent[slot.key] !== undefined;
    const untouched = op.gone
      ? !hasOwnKey
      : op.valueWasUndefined
        ? (hasOwnKey && slot.parent[slot.key] === undefined)
        : (exists && matchesWritten(slot.parent[slot.key], op.value));
    if (!untouched) {
      pushConflict(n, op, where, '적용 이후 값이 다시 변경되었습니다.');
      continue;
    }
    if (op.had) {
      slot.parent[slot.key] = op.oldWasUndefined ? undefined : cloneDeep(op.old);
    } else {
      delete slot.parent[slot.key];
    }
    reverted++;
  }

  return { value: root, reverted, conflicts, conflictIdentities };
}

/**
 * Re-applies forward `ops` (from `diffValues(base, next)`) onto a fresher `live` snapshot of the
 * same entity, preserving concurrent edits to unrelated fields/paths while failing closed with
 * `ok: false` whenever any mutated path or array boundary was concurrently changed.
 */
function applyOps(current, ops) {
  let root = cloneDeep(current);
  const conflicts = [];
  const anchorCache = new WeakMap();
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: true, value: root, applied: 0, conflicts };
  }

  let applied = 0;
  const applyOptsCfg = { strictUniqueId: true };
  for (let n = 0; n < ops.length; n++) {
    const op = ops[n];
    const where = describePath(op.path);

    if (op.op === 'insert') {
      const target = resolveValue(root, op.path, anchorCache, applyOptsCfg);
      if (!target.found || !Array.isArray(target.value)) {
        conflicts.push({ path: where, reason: '항목을 추가할 목록을 찾을 수 없습니다.' });
        return { ok: false, value: root, applied, conflicts };
      }
      const list = target.value;
      if (!Number.isInteger(op.index) || op.index !== list.length) {
        conflicts.push({ path: where, reason: '저장 직전 대상 목록의 길이가 변경되었습니다.' });
        return { ok: false, value: root, applied, conflicts };
      }
      list.splice(op.index, 0, cloneDeep(op.value));
      applied++;
      continue;
    }

    if (op.op === 'remove') {
      const target = resolveValue(root, op.path, anchorCache, applyOptsCfg);
      if (!target.found || !Array.isArray(target.value)) {
        conflicts.push({ path: where, reason: '항목을 삭제할 목록을 찾을 수 없습니다.' });
        return { ok: false, value: root, applied, conflicts };
      }
      const list = target.value;
      if (!Number.isInteger(op.index) || op.index < 0 || op.index >= list.length || !deepEqual(list[op.index], op.value)) {
        conflicts.push({ path: where, reason: '저장 직전 삭제 대상 목록이 변경되었습니다.' });
        return { ok: false, value: root, applied, conflicts };
      }
      list.splice(op.index, 1);
      applied++;
      continue;
    }

    if (op.path.length === 0) {
      if (op.had && !deepEqual(root, op.old)) {
        conflicts.push({ path: '(전체)', reason: '저장 직전 대상 전체가 변경되었습니다.' });
        return { ok: false, value: root, applied, conflicts };
      }
      root = cloneDeep(op.value);
      applied++;
      continue;
    }

    const slot = locate(root, op.path, anchorCache, applyOptsCfg);
    if (!slot) {
      conflicts.push({ path: where, reason: '저장 직전 대상 경로를 찾을 수 없습니다.' });
      return { ok: false, value: root, applied, conflicts };
    }
    const hasOwnKey = Array.isArray(slot.parent)
      ? typeof slot.key === 'number' && slot.key >= 0 && slot.key < slot.parent.length
      : Object.hasOwn(slot.parent, slot.key);
    const exists = Array.isArray(slot.parent)
      ? hasOwnKey
      : hasOwnKey && slot.parent[slot.key] !== undefined;
    const matchesBefore = op.had
      ? (op.oldWasUndefined
          ? (hasOwnKey && slot.parent[slot.key] === undefined)
          : (exists && deepEqual(slot.parent[slot.key], op.old)))
      : !hasOwnKey;
    if (!matchesBefore) {
      conflicts.push({ path: where, reason: '저장 직전 대상 필드 값이 동시에 변경되었습니다.' });
      return { ok: false, value: root, applied, conflicts };
    }
    if (op.gone) delete slot.parent[slot.key];
    else slot.parent[slot.key] = op.valueWasUndefined ? undefined : cloneDeep(op.value);
    applied++;
  }

  return { ok: true, value: root, applied, conflicts };
}

export { diffValues, revertOps, applyOps, deepEqual, matchesWritten, canonicalSerializeValue, cloneDeep, locate };
