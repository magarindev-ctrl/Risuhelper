import {
  ALLOWED_CONFIG_KEYS,
  CONFIG_KEY_TYPES,
  CHAR_FIELD_META,
  MODULE_FIELD_META,
  CONFIG_FIELD_META,
  DEFAULT_MAX_CONTENT_CHARS,
  DEFAULT_GHOSTWRITE_CHAT_CHARS,
  DEFAULT_GHOSTWRITE_MAX_MESSAGES,
  ALLOWED_CHAR_FIELDS,
  ALLOWED_MODULE_FIELDS,
  ALLOWED_LORE_TEXT_FIELDS,
  ALLOWED_PERSONA_TEXT_FIELDS,
} from './version.js';
import { applyTextEdits } from './text-edits.js';
import { diffValues, revertOps, applyOps, canonicalSerializeValue, cloneDeep, locate } from './undo-journal.js';
import { FREE_EDIT_FIELDS, AUTHOR_NOTE_FIELD, fieldLabel } from './fields.js';
import { listChats, buildReferenceChat, planChatImport, chatName, isColdStoredChat } from './chat-transfer.js';
import {
  probeHostCapabilities,
  detectHostFlavorSync,
  resolveEffectiveCbsInfo,
} from './host-capabilities.js';
import {
  summarizeChatVariables,
  planChatVarsUpdate,
  hasCbsSyntax,
  parseRisuRegexFlags,
  previewRegexApplication,
  sanitizeFetchLog,
  buildBlankCharacterSkeleton,
  normalizeBiasPair,
  normalizeLoreSettingsInput,
  planCharSettingsUpdate,
  planCharacterPort,
} from './runtime-tools.js';
import { ExtensionRuntime } from './extensions-runtime.js';
import {
  M3_ACTIONS,
  previewM3Proposal,
  applyM3Proposal,
  revertHostApiRecord,
} from './m3-actions.js';
import { DuskInteropClient, ensureRisuNestDuskIpc, stopRisuNestDuskIpc } from './dusk-interop.js';
import {
  isOwnPluginName,
  buildPluginWriteRecord,
  projectPublicPluginMeta,
  summarizePluginFeatures,
  OWN_PLUGIN_NAMES,
} from './plugin-dev.js';

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DB_PERMISSION_ERROR =
  'DB 읽기 권한(db)이 필요합니다. 이전에 권한을 거부(취소)했다면 RisuAI/PocketRisu 설정 → 플러그인에서 권한 초기화 후 다시 허용해 주세요.';
const AMBIGUOUS_PERSONA_ERROR =
  '현재 페르소나 편집 화면의 대상을 자동으로 확정할 수 없습니다(전역/채팅 바인딩/캐릭터 전용 구분 불가). 대상 선택기에서 페르소나를 직접 선택하거나 personaIndex를 지정해 주세요.';

function isAmbiguousPersonaTarget(proposal, target) {
  return Boolean(
    target?.screen === 'persona' &&
    target?.targetKind === 'general' &&
    target?.freeTalk &&
    !Number.isInteger(proposal?.personaIndex) &&
    !Number.isInteger(target?.personaIndex) &&
    !(typeof proposal?.personaId === 'string' && proposal.personaId.trim())
  );
}

const LORE_META_SPECS = [
  ['comment', '이름'],
  ['key', '활성화 키'],
  ['secondkey', '보조 키'],
  ['insertorder', '배치 순서'],
  ['alwaysActive', '항상 활성'],
  ['selective', '보조 키 사용'],
  ['useRegex', '정규식 키'],
  ['activationPercent', '활성 확률'],
  ['mode', '모드'],
  ['folder', '폴더'],
];

const PERSONA_META_SPECS = [
  ['name', '이름'],
  ['note', '메모'],
  ['largePortrait', '큰 초상화'],
];

const REGEX_META_SPECS = [
  ['comment', '이름'],
  ['type', '적용 유형'],
  ['in', 'IN 패턴'],
  ['flag', '플래그'],
  ['ableFlag', '플래그 활성'],
];

function clone(value) {
  return cloneDeep(value);
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'rh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function hashTextExact(value) {
  const s = String(value ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${s.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function snapshotFieldToken(value) {
  if (value === undefined) return 'u:';
  if (value === null) return 'null:';
  if (typeof value === 'boolean') return `b:${value ? '1' : '0'}`;
  if (typeof value === 'number') return `n:${Number.isFinite(value) ? String(value) : 'NaN'}`;
  return `s:${hashTextExact(String(value))}`;
}

/**
 * @param {string} message
 * @returns {CodedError}
 */
function targetChangedError(message) {
  /** @type {CodedError} */
  const err = new Error(message);
  err.code = 'TARGET_CHANGED';
  return err;
}

function buildLoreEntryUnlockKey(scope, ownerBinding, entry, contentText = null) {
  const sc = String(scope || 'character');
  const ownerTag = sc === 'module'
    ? `mod:${ownerBinding?.moduleId || ownerBinding?.moduleIndex || '0'}`
    : sc === 'chat'
      ? `chat:${ownerBinding?.charId || ownerBinding?.charIndex || '0'}:${ownerBinding?.chatId || ownerBinding?.chatIndex || '0'}`
      : `char:${ownerBinding?.charId || ownerBinding?.charIndex || '0'}`;
  const text = contentText !== null && contentText !== undefined
    ? String(contentText)
    : String(entry?.content ?? '');
  const entryTag = entry?.id
    ? `id:${String(entry.id)}`
    : `fp:${hashTextExact(`${String(entry?.mode || 'normal')}\0${String(entry?.comment ?? '')}\0${String(entry?.key ?? '')}\0${String(entry?.secondkey ?? '')}\0${entry?.folder ? String(entry.folder) : ''}`)}`;
  return `lorebook-entry:${sc}:${ownerTag}:${entryTag}:${hashTextExact(text)}`;
}

function buildPluginUnlockKey(pluginName, scriptHash) {
  return `bound:plugin:${String(pluginName ?? '')}:${String(scriptHash ?? '')}`;
}

function buildContentBoundUnlockKey(kind, opts = {}, contentText = '') {
  const hash = hashTextExact(String(contentText ?? ''));
  if (kind === 'plugin') {
    return buildPluginUnlockKey(opts?.pluginName ?? '', hash);
  }
  const charTag = opts?.charId || (opts?.charIndex ?? '0');
  if (kind === 'char_field') {
    return `bound:char_field:${charTag}:${String(opts?.field || 'desc')}:${hash}`;
  }
  if (kind === 'authorNote') {
    const chatTag = opts?.chatId || (opts?.chatIndex ?? '0');
    return `bound:authorNote:${charTag}:${chatTag}:${hash}`;
  }
  if (kind === 'greeting') {
    const idx = Number.isInteger(opts?.greetingIndex) ? opts.greetingIndex : -1;
    return `bound:greeting:${charTag}:${idx}:${hash}`;
  }
  if (kind === 'lua') {
    const sc = opts?.scope === 'module' ? 'module' : 'character';
    const ownerTag = sc === 'module'
      ? `mod:${opts?.moduleId || (opts?.moduleIndex ?? '0')}`
      : `char:${charTag}`;
    return `bound:lua:${sc}:${ownerTag}:${hash}`;
  }
  if (kind === 'persona') {
    const pTag = opts?.personaId
      ? `id:${String(opts.personaId)}`
      : `fp:${hashTextExact(`${String(opts?.name ?? '')}\0${String(opts?.note ?? '')}\0${opts?.largePortrait ? '1' : '0'}`)}`;
    const fk = opts?.fieldKey && opts.fieldKey !== 'personaPrompt' ? `:${String(opts.fieldKey)}` : '';
    return `bound:persona:${pTag}${fk}:${hash}`;
  }
  if (kind === 'regex') {
    const sc = opts?.scope === 'module' ? 'module' : 'character';
    const ownerTag = sc === 'module'
      ? `mod:${opts?.moduleId || (opts?.moduleIndex ?? '0')}`
      : `char:${charTag}`;
    const fpTag = opts?.entry
      ? `fp:${hashTextExact(`${String(opts.entry.comment ?? '')}\0${String(opts.entry.in ?? '')}\0${String(opts.entry.type || 'editdisplay')}\0${String(opts.entry.flag ?? '')}\0${opts.entry.ableFlag ? '1' : '0'}`)}`
      : `idx:${Number.isInteger(opts?.regexIndex) ? opts.regexIndex : 0}`;
    return `bound:regex:${sc}:${ownerTag}:${fpTag}:${hash}`;
  }
  if (kind === 'chat_message') {
    const chatTag = opts?.chatId || (opts?.chatIndex ?? '0');
    const msgTag = opts?.messageId ? `id:${String(opts.messageId)}` : `idx:${Number.isInteger(opts?.messageIndex) ? opts.messageIndex : 0}`;
    return `bound:chat_message:${charTag}:${chatTag}:${msgTag}:${hash}`;
  }
  return '';
}

function buildChatFingerprint(chat, index = 0) {
  if (!chat || typeof chat !== 'object') return null;
  const msgs = Array.isArray(chat.message) ? chat.message : [];
  // Hash EVERY message (role, chatId, data) in linear O(N) so swapping middle messages
  // is always detected (never sampling only first/last messages!).
  let msgAcc = `${msgs.length}:`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const mh = hashTextExact(`${String(m?.role ?? '')}\0${String(m?.chatId ?? '')}\0${String(m?.data ?? '')}`);
    for (let j = 0; j < mh.length; j++) {
      const c = mh.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i + j), 0x85ebca6b);
    }
  }
  msgAcc += `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  return {
    rawName: String(chat.name ?? '').trim(),
    messageCount: msgs.length,
    noteHash: hashTextExact(String(chat.note ?? '')),
    messagesHash: msgAcc,
  };
}

function matchesChatFingerprint(chat, fp, index = 0) {
  if (!chat || !fp) return false;
  const cur = buildChatFingerprint(chat, index);
  const nameOk = fp.rawName !== undefined
    ? cur.rawName === fp.rawName
    : (cur.rawName || `채팅 ${index + 1}`) === fp.name;
  const msgsOk = fp.messagesHash !== undefined
    ? cur.messagesHash === fp.messagesHash
    : true;
  return (
    nameOk &&
    cur.messageCount === fp.messageCount &&
    cur.noteHash === fp.noteHash &&
    msgsOk
  );
}

/**
 * @param {RisuChat | null | undefined} chat
 * @param {number} chatIndex
 * @param {RisuCharacter | null} [char]
 * @returns {HostBinding}
 */
function getChatBindingIdentity(chat, chatIndex, char = null) {
  if (!chat || typeof chat !== 'object') return { chatId: null };
  if (chat.id) return { chatId: chat.id };
  const fp = buildChatFingerprint(chat, chatIndex);
  let exactUniqueAtCapture = true;
  let headerUniqueAtCapture;
  if (Array.isArray(char?.chats) && fp) {
    let count = 0;
    let headerCount = 0;
    for (let i = 0; i < char.chats.length; i++) {
      const c = char.chats[i];
      if (!c || c.id || c._placeholder || isColdStoredChat(c)) continue;
      if (matchesChatFingerprint(c, fp, i)) count++;
      if (
        fp.messageCount === 0 &&
        String(c.name ?? '').trim() === fp.rawName &&
        hashTextExact(String(c.note ?? '')) === fp.noteHash
      ) {
        headerCount++;
      }
    }
    exactUniqueAtCapture = count <= 1;
    if (fp.messageCount === 0) headerUniqueAtCapture = headerCount <= 1;
  }
  return {
    chatId: null,
    ...(fp
      ? {
          chatFingerprint: fp,
          chatExactUniqueAtCapture: exactUniqueAtCapture,
          ...(headerUniqueAtCapture !== undefined ? { chatHeaderUniqueAtCapture: headerUniqueAtCapture } : {}),
        }
      : {}),
  };
}

function verifyIdlessPlaceholderSlot(chats, slotIndex, slotEntry, fetchedChat, actionVerb = '적용') {
  if (!slotEntry || typeof slotEntry !== 'object') return { ok: true };
  if (fetchedChat?.id) {
    return {
      ok: false,
      error: `${actionVerb} 중 ID 없는 대상 채팅이 ID가 있는 채팅으로 교체되어 중단했습니다. 다시 시도해 주세요.`,
    };
  }
  const list = Array.isArray(chats) ? chats : [];
  const rawSlotName = typeof slotEntry.name === 'string' ? slotEntry.name.trim() : '';
  const rawFetchedName = typeof fetchedChat?.name === 'string' ? fetchedChat.name.trim() : '';
  if (rawSlotName) {
    if (rawFetchedName !== rawSlotName) {
      return {
        ok: false,
        error: `${actionVerb} 중 ID 없는 대상 채팅이 다른 채팅으로 변경되어 중단했습니다. 다시 시도해 주세요.`,
      };
    }
    const sameOrUnnamedIdless = list.filter(
      c => c && !c.id && (String(c.name ?? '').trim() === rawSlotName || (c._placeholder && !String(c.name ?? '').trim()))
    ).length;
    if (sameOrUnnamedIdless !== 1) {
      return {
        ok: false,
        error: `동일한 이름("${rawSlotName}")의 ID 없는 _placeholder 채팅이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
  } else {
    const idlessCount = list.filter(c => c && !c.id).length;
    if (idlessCount !== 1) {
      return {
        ok: false,
        error: `식별 근거(ID·고유 이름)가 부족한 ID 없는 _placeholder 채팅이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
  }
  if (
    Object.hasOwn(slotEntry, 'folderId') &&
    (fetchedChat?.folderId ?? null) !== (slotEntry.folderId ?? null)
  ) {
    return {
      ok: false,
      error: `${actionVerb} 중 ID 없는 대상 채팅의 소속 폴더가 변경되어 중단했습니다. 다시 시도해 주세요.`,
    };
  }
  return { ok: true };
}

function validatePostOwnerChatSlot(postOwner, chatIndex, fetchedChat, expectedBinding, actionVerb = '저장') {
  const chats = Array.isArray(postOwner?.chats) ? postOwner.chats : null;
  if (!chats || !Number.isInteger(chatIndex) || chatIndex < 0 || chatIndex >= chats.length || !chats[chatIndex]) {
    throw targetChangedError(`${actionVerb} 직전 대상 채팅 슬롯이 삭제되었거나 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
  }
  const postSlot = chats[chatIndex];
  if (isColdStoredChat(postSlot)) {
    throw targetChangedError(`${actionVerb} 직전 대상 채팅이 콜드 스토리지로 전환되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
  }
  if (!postSlot._placeholder) {
    if (
      typeof postSlot !== 'object' ||
      (postSlot.message !== undefined && !Array.isArray(postSlot.message)) ||
      (Array.isArray(fetchedChat?.message) && !Array.isArray(postSlot.message))
    ) {
      throw targetChangedError(`${actionVerb} 직전 대상 채팅 슬롯 상태를 확인할 수 없어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
    }
    return postSlot;
  }
  const expectedId = expectedBinding?.chatId || fetchedChat?.id || null;
  if (postSlot.id) {
    if (!expectedId || postSlot.id !== expectedId) {
      throw targetChangedError(`${actionVerb} 직전 대상 채팅 슬롯의 ID가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
    }
    if (fetchedChat && !fetchedChat.id) {
      throw targetChangedError(`${actionVerb} 직전 ID 없는 대상 채팅 슬롯이 ID가 있는 채팅으로 교체되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
    }
    const idHits = chats.filter(c => c && c.id === postSlot.id).length;
    if (idHits !== 1) {
      throw targetChangedError(`${actionVerb} 직전 동일한 ID를 가진 채팅 슬롯이 중복되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (
      Object.hasOwn(postSlot, 'folderId') &&
      (fetchedChat?.folderId ?? null) !== (postSlot.folderId ?? null)
    ) {
      throw targetChangedError(`${actionVerb} 직전 대상 채팅의 소속 폴더가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
    }
    return fetchedChat;
  }
  if (expectedId || fetchedChat?.id) {
    throw targetChangedError(`${actionVerb} 직전 대상 채팅 슬롯이 ID 없는 채팅으로 교체되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
  }
  const phCheck = verifyIdlessPlaceholderSlot(chats, chatIndex, postSlot, fetchedChat, actionVerb);
  if (!phCheck.ok) throw targetChangedError(phCheck.error);
  return fetchedChat;
}

const MODULE_OWNER_PIN_VERSION = 2;
const REQUIRED_MODULE_OWNER_PIN_FIELDS = [
  'moduleName',
  'namespace',
  'descriptionHash',
  'backgroundEmbeddingHash',
  'customModuleToggleHash',
  'luaHash',
  'triggerHash',
  'loreHash',
  'regexHash',
  'assetsHash',
];

function isCompleteModuleOwnerPin(pin) {
  if (!pin || typeof pin !== 'object') return false;
  if (pin.pinVersion !== MODULE_OWNER_PIN_VERSION) return false;
  for (const k of REQUIRED_MODULE_OWNER_PIN_FIELDS) {
    if (pin[k] === undefined) return false;
  }
  return true;
}

function moduleOwnerFingerprint(mod) {
  if (!mod || typeof mod !== 'object') return null;
  const loreList = Array.isArray(mod.lorebook) ? mod.lorebook : [];
  const regexList = Array.isArray(mod.regex) ? mod.regex : [];
  const triggerList = Array.isArray(mod.trigger) ? mod.trigger : [];
  const assetList = Array.isArray(mod.assets) ? mod.assets : [];
  const luaCode = extractLuaFromTriggers(mod.trigger).code;
  return {
    pinVersion: MODULE_OWNER_PIN_VERSION,
    moduleName: String(mod.name ?? ''),
    namespace: String(mod.namespace ?? ''),
    descriptionHash: hashTextExact(String(mod.description ?? '')),
    backgroundEmbeddingHash: hashTextExact(String(mod.backgroundEmbedding ?? '')),
    customModuleToggleHash: hashTextExact(String(mod.customModuleToggle ?? '')),
    luaHash: hashTextExact(String(luaCode ?? '')),
    triggerHash: hashTextExact(JSON.stringify(triggerList)),
    loreHash: hashTextExact(JSON.stringify(loreList)),
    regexHash: hashTextExact(JSON.stringify(regexList)),
    assetsHash: hashTextExact(JSON.stringify(assetList)),
  };
}

function matchesModuleOwnerPin(cand, pin) {
  if (!cand || typeof cand !== 'object' || cand.id || !isCompleteModuleOwnerPin(pin)) return false;
  const fp = moduleOwnerFingerprint(cand);
  if (fp.moduleName !== String(pin.moduleName ?? '')) return false;
  if (fp.namespace !== String(pin.namespace ?? '')) return false;
  if (fp.descriptionHash !== pin.descriptionHash) return false;
  if (fp.backgroundEmbeddingHash !== pin.backgroundEmbeddingHash) return false;
  if (fp.customModuleToggleHash !== pin.customModuleToggleHash) return false;
  if (fp.luaHash !== pin.luaHash) return false;
  if (fp.triggerHash !== pin.triggerHash) return false;
  if (fp.loreHash !== pin.loreHash) return false;
  if (fp.regexHash !== pin.regexHash) return false;
  if (fp.assetsHash !== pin.assetsHash) return false;
  return true;
}

function formatInvalidModuleIndex(raw) {
  return Number.isInteger(raw) ? `#${raw + 1}` : `"${String(raw)}"`;
}

/**
 * Canonical explicit module index resolver shared across snapshot, lorebook/regex/Lua previews,
 * scope inference, reference checks, binding validation, and writes (H1, R28 H1).
 * Explicitly supplied `moduleIndex: null` (e.g. from a discovery slot collision) is treated as
 * an invalid explicit index (`hasExplicit: true, valid: false`) rather than an omitted index!
 */
function resolveEffectiveExplicitModuleIndex(proposal = null, target = null) {
  if (proposal && Object.hasOwn(proposal, 'moduleIndex') && proposal.moduleIndex !== undefined) {
    const valid = Number.isInteger(proposal.moduleIndex) && proposal.moduleIndex >= 0;
    return { hasExplicit: true, valid, index: valid ? proposal.moduleIndex : null, raw: proposal.moduleIndex };
  }
  if (target && Object.hasOwn(target, 'moduleIndex') && target.moduleIndex !== undefined) {
    const valid = Number.isInteger(target.moduleIndex) && target.moduleIndex >= 0;
    return { hasExplicit: true, valid, index: valid ? target.moduleIndex : null, raw: target.moduleIndex };
  }
  return { hasExplicit: false, valid: true, index: null, raw: null };
}

/**
 * Detects a previously captured legacy ID-less module binding that explicitly identified a module
 * slot (`moduleIndex` / `moduleId: null` / explicit pin key) while lacking a valid owner pin (R24 H2).
 * Returns `false` for genuinely unbound bindings (e.g. `{}` or character-only bindings).
 */
function isLegacyMissingModuleOwnerPin(binding, source = 'focused') {
  if (!binding || typeof binding !== 'object') return false;
  if (source === 'open') {
    if (binding.openModuleId) return false;
    if (binding.openPinnedModuleOwner || binding.openPinnedModuleLua) return false;
    const hasIdx = Number.isInteger(binding.openModuleIndex) && binding.openModuleIndex >= 0;
    const hasExplicitNullId = Object.hasOwn(binding, 'openModuleId') && binding.openModuleId === null;
    const hasPinProp = Object.hasOwn(binding, 'openPinnedModuleOwner') || Object.hasOwn(binding, 'openPinnedModuleLua');
    return Boolean(hasIdx || hasExplicitNullId || hasPinProp);
  }
  if (binding.moduleId) return false;
  if (binding.pinnedModuleOwner || binding.pinnedModuleLua) return false;
  const hasIdx = Number.isInteger(binding.moduleIndex) && binding.moduleIndex >= 0;
  const hasExplicitNullId = Object.hasOwn(binding, 'moduleId') && binding.moduleId === null;
  const hasPinProp = Object.hasOwn(binding, 'pinnedModuleOwner') || Object.hasOwn(binding, 'pinnedModuleLua');
  return Boolean(hasIdx || hasExplicitNullId || hasPinProp);
}

function isMultiContextRequestBinding(binding) {
  if (!binding || typeof binding !== 'object') return false;
  return Boolean(
    binding.bindingKind === 'request' ||
    Object.hasOwn(binding, 'openModuleId') ||
    Object.hasOwn(binding, 'openModuleIndex') ||
    Object.hasOwn(binding, 'openPinnedModuleOwner') ||
    Object.hasOwn(binding, 'openPinnedModuleLua') ||
    Object.hasOwn(binding, 'charIndex') ||
    Object.hasOwn(binding, 'charId') ||
    Object.hasOwn(binding, 'charName') ||
    Object.hasOwn(binding, 'chatIndex') ||
    Object.hasOwn(binding, 'chatId')
  );
}

/**
 * Canonical focused-vs-open module binding selector shared across preview, read-tools,
 * validation, binding comparison, and writes (H2, M3, M4).
 * Never mixes focused `moduleId` with open `openPinnedModuleOwner`, never drops open-module
 * pins when an explicit `moduleIndex` matches `openModuleIndex`, never leaks a focused/open
 * pin onto a different explicit module index, and preserves legacy absent-pin ID-less bindings
 * so callers fail closed instead of falling through to unverified replacement modules (R24 H2).
 */
function selectEffectiveModuleBinding(binding, explicitModIdx = null) {
  if (!binding || typeof binding !== 'object') return null;
  const hasExplicit = Number.isInteger(explicitModIdx) && explicitModIdx >= 0;
  const hasFocusedLegacy = isLegacyMissingModuleOwnerPin(binding, 'focused');
  const hasOpenLegacy = isLegacyMissingModuleOwnerPin(binding, 'open');
  const hasFocused = Boolean(binding.moduleId || binding.pinnedModuleOwner || binding.pinnedModuleLua || hasFocusedLegacy);
  const hasOpen = Boolean(binding.openModuleId || binding.openPinnedModuleOwner || binding.openPinnedModuleLua || hasOpenLegacy);
  const focusedIdx = Number.isInteger(binding.moduleIndex)
    ? binding.moduleIndex
    : (Number.isInteger(binding.pinnedModuleOwner?.moduleIndex)
        ? binding.pinnedModuleOwner.moduleIndex
        : (Number.isInteger(binding.pinnedModuleLua?.moduleIndex) ? binding.pinnedModuleLua.moduleIndex : null));
  const openIdx = Number.isInteger(binding.openModuleIndex)
    ? binding.openModuleIndex
    : (Number.isInteger(binding.openPinnedModuleOwner?.moduleIndex)
        ? binding.openPinnedModuleOwner.moduleIndex
        : (Number.isInteger(binding.openPinnedModuleLua?.moduleIndex) ? binding.openPinnedModuleLua.moduleIndex : null));
  const makeEntry = (source) => {
    if (source === 'focused') {
      const ownerPin = !binding.moduleId ? (binding.pinnedModuleOwner || binding.pinnedModuleLua || null) : null;
      return {
        source: 'focused',
        moduleId: binding.moduleId || null,
        ownerPin,
        index: focusedIdx,
        legacyMissingOwnerPin: hasFocusedLegacy,
      };
    }
    const ownerPin = !binding.openModuleId ? (binding.openPinnedModuleOwner || binding.openPinnedModuleLua || null) : null;
    return {
      source: 'open',
      moduleId: binding.openModuleId || null,
      ownerPin,
      index: openIdx,
      legacyMissingOwnerPin: hasOpenLegacy,
    };
  };
  if (hasExplicit) {
    if (hasFocused && focusedIdx === explicitModIdx) return makeEntry('focused');
    if (hasOpen && openIdx === explicitModIdx) return makeEntry('open');
    return null;
  }
  if (hasFocused) return makeEntry('focused');
  if (hasOpen) return makeEntry('open');
  return null;
}

function selectEffectiveModuleBindingWithPins(binding, explicitModIdx = null, extraItemPins = null, extraLorePins = null) {
  const baseSel = selectEffectiveModuleBinding(binding, explicitModIdx);
  const hasExplicit = Number.isInteger(explicitModIdx) && explicitModIdx >= 0;
  const itemPins = Array.isArray(extraItemPins) && extraItemPins.length > 0
    ? extraItemPins
    : (Array.isArray(binding?.readItemPins) ? binding.readItemPins : null);
  const lorePins = Array.isArray(extraLorePins) && extraLorePins.length > 0
    ? extraLorePins
    : (Array.isArray(binding?.readLorePins) ? binding.readLorePins : null);
  if (!hasExplicit || (!itemPins?.length && !lorePins?.length)) {
    return baseSel;
  }

  let agreedId = baseSel?.moduleId || null;
  let agreedOwner = !agreedId ? (baseSel?.ownerPin || null) : null;
  let hasKnownOwner = Boolean(agreedId || agreedOwner || baseSel?.legacyMissingOwnerPin);
  let conflict = false;
  let liveSlotOccupiedByOtherSlot = false;

  const mergeIdentity = (candId, candOwner, candConflict = false) => {
    if (candConflict) {
      conflict = true;
      return;
    }
    const normId = candId || null;
    const normOwner = !normId ? (candOwner || null) : null;
    if (!normId && !normOwner) return;
    if (!hasKnownOwner) {
      agreedId = normId;
      agreedOwner = normOwner;
      hasKnownOwner = true;
      return;
    }
    if (agreedId || normId) {
      if (agreedId !== normId) conflict = true;
      return;
    }
    if (isCompleteModuleOwnerPin(agreedOwner) && isCompleteModuleOwnerPin(normOwner)) {
      if (REQUIRED_MODULE_OWNER_PIN_FIELDS.some(k => agreedOwner[k] !== normOwner[k])) {
        conflict = true;
      }
    } else if (!agreedOwner && normOwner) {
      agreedOwner = normOwner;
    }
  };

  if (itemPins) {
    for (const p of itemPins) {
      if (!p || p.truncatedOverflow) continue;
      const isModPin = p.kind === 'module_discovery' || p.kind === 'module' || p.scope === 'module';
      if (!isModPin) continue;
      if (Number.isInteger(p.moduleIndex) && p.moduleIndex === explicitModIdx) {
        mergeIdentity(p.moduleId || null, p.pinnedModuleOwner || p.pinnedModuleLua || null, Boolean(p.conflictWithPrior));
      } else if (Number.isInteger(p.liveModuleIndex) && p.liveModuleIndex === explicitModIdx && p.moduleIndex !== explicitModIdx) {
        liveSlotOccupiedByOtherSlot = true;
      }
    }
  }
  if (lorePins) {
    for (const p of lorePins) {
      if (!p || p.targetKind !== 'module_lorebook') continue;
      if (p.truncatedOverflow) {
        if (Array.isArray(p.evictedLiveModuleIndices) && p.evictedLiveModuleIndices.includes(explicitModIdx)) {
          liveSlotOccupiedByOtherSlot = true;
        }
        continue;
      }
      if (Number.isInteger(p.moduleIndex) && p.moduleIndex === explicitModIdx) {
        mergeIdentity(p.moduleId || null, p.pinnedModuleOwner || null, Boolean(p.conflictWithPrior));
      } else if (
        (Number.isInteger(p.liveModuleIndex) && p.liveModuleIndex === explicitModIdx) ||
        (Array.isArray(p.liveModuleIndices) && p.liveModuleIndices.includes(explicitModIdx))
      ) {
        liveSlotOccupiedByOtherSlot = true;
      }
    }
  }

  if (conflict || (!hasKnownOwner && liveSlotOccupiedByOtherSlot)) {
    return {
      source: 'accumulated_conflict',
      moduleId: null,
      ownerPin: null,
      index: explicitModIdx,
      conflict: true,
    };
  }
  if (!hasKnownOwner) return baseSel;
  return {
    source: baseSel ? baseSel.source : 'accumulated_pin',
    moduleId: agreedId,
    ownerPin: agreedOwner,
    index: explicitModIdx,
    legacyMissingOwnerPin: Boolean(!agreedId && !agreedOwner && baseSel?.legacyMissingOwnerPin),
  };
}

function buildPinnedModuleOwner(modules, modIdx, ownerPinCache = null) {
  const list = Array.isArray(modules) ? modules : [];
  const mod = Number.isInteger(modIdx) && modIdx >= 0 ? list[modIdx] : null;
  if (!mod || mod.id) return null;
  if (ownerPinCache instanceof Map) {
    let snap = ownerPinCache.get(list);
    if (!snap) {
      const fpsByIdx = new Map();
      const countsBySig = new Map();
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.id) continue;
        const mfp = moduleOwnerFingerprint(m);
        const sig = JSON.stringify(mfp);
        fpsByIdx.set(i, { fp: mfp, sig });
        countsBySig.set(sig, (countsBySig.get(sig) || 0) + 1);
      }
      snap = { fpsByIdx, countsBySig };
      ownerPinCache.set(list, snap);
    }
    const rec = snap.fpsByIdx.get(modIdx);
    if (rec) {
      return {
        moduleIndex: modIdx,
        ...rec.fp,
        codeHash: rec.fp.luaHash,
        exactUniqueAtCapture: snap.countsBySig.get(rec.sig) === 1,
      };
    }
  }
  const fp = moduleOwnerFingerprint(mod);
  const exactMatches = list.filter(m => matchesModuleOwnerPin(m, fp)).length;
  return {
    moduleIndex: modIdx,
    ...fp,
    codeHash: fp.luaHash,
    exactUniqueAtCapture: exactMatches === 1,
  };
}

function verifyPinnedModuleOwnerAt(modules, modIdx, pin, actionVerb = '적용') {
  if (!isCompleteModuleOwnerPin(pin)) {
    return {
      ok: false,
      error: `저장된 ID 없는 모듈 식별 정보(구버전 핀)가 불완전해 안전하게 대상을 검증할 수 없어 ${actionVerb}을(를) 중단했습니다. 대상을 다시 선택하거나 새로 미리보기해 주세요.`,
    };
  }
  if (pin.exactUniqueAtCapture === false) {
    return {
      ok: false,
      error: `요청/조회 시점부터 동일한 ID 없는 모듈이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
    };
  }
  if (!Array.isArray(modules) || !Number.isInteger(modIdx) || modIdx < 0 || !modules[modIdx]) {
    return {
      ok: false,
      error: `대상 모듈을 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.`,
    };
  }
  const cand = modules[modIdx];
  if (!matchesModuleOwnerPin(cand, pin)) {
    return {
      ok: false,
      error: `요청/미리보기 이후 ID 없는 대상 모듈의 위치나 원문이 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
    };
  }
  const liveMatches = modules.filter(m => matchesModuleOwnerPin(m, pin)).length;
  if (liveMatches !== 1) {
    return {
      ok: false,
      error: `동일한 ID 없는 모듈이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
    };
  }
  return { ok: true };
}

function verifyPinnedModuleLuaAt(modules, modIdx, pml, actionVerb = '적용') {
  return verifyPinnedModuleOwnerAt(modules, modIdx, pml, actionVerb);
}

function isValidMessageIdValue(v) {
  return (typeof v === 'string' && v.length > 0) || (typeof v === 'number' && Number.isFinite(v));
}

function buildMessagePin(chat, msgIdx) {
  const messages = Array.isArray(chat?.message) ? chat.message : [];
  const msg = Number.isInteger(msgIdx) && msgIdx >= 0 ? messages[msgIdx] : null;
  if (!msg) return null;
  const role = String(msg.role ?? '');
  const dataHash = hashTextExact(String(msg.data ?? ''));
  const time = msg.time !== undefined && msg.time !== null ? msg.time : null;
  if (isValidMessageIdValue(msg.chatId)) {
    const idHits = messages.filter(m => m && m.chatId === msg.chatId).length;
    return {
      messageIndex: msgIdx,
      messageId: msg.chatId,
      role,
      dataHash,
      time,
      exactUniqueAtCapture: idHits === 1,
      messageCount: messages.length,
    };
  }
  const sameRoleData = messages.filter(
    m => m && !isValidMessageIdValue(m.chatId) && String(m.role ?? '') === role && hashTextExact(String(m.data ?? '')) === dataHash
  );
  const timeUniqueAtCapture = time !== null
    ? sameRoleData.filter(m => m.time === time).length === 1
    : false;
  return {
    messageIndex: msgIdx,
    messageId: null,
    role,
    dataHash,
    time,
    exactUniqueAtCapture: sameRoleData.length === 1,
    timeUniqueAtCapture,
    messageCount: messages.length,
  };
}

function verifyMessagePin(chat, msgIdx, pin, actionVerb = '적용', { forUndo = false } = {}) {
  if (!pin || typeof pin !== 'object') return null;
  const messages = Array.isArray(chat?.message) ? chat.message : [];
  const checkIdx = Number.isInteger(msgIdx) ? msgIdx : pin.messageIndex;
  // When `forUndo && pin.messageId` (or any pinned `messageId`), search by ID BEFORE checking
  // `messages[checkIdx]` bounds so deleting earlier messages does not falsely block Undo (M1).
  if (isValidMessageIdValue(pin.messageId)) {
    if (pin.exactUniqueAtCapture === false) {
      throw targetChangedError(`동일한 ID를 가진 채팅 메시지가 중복되어 있어 ${actionVerb}을(를) 중단했습니다.`);
    }
    const idIndices = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i] && messages[i].chatId === pin.messageId) idIndices.push(i);
    }
    if (idIndices.length === 0) {
      throw targetChangedError(`대상 채팅 메시지가 삭제되었거나 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (idIndices.length !== 1) {
      throw targetChangedError(`동일한 ID를 가진 채팅 메시지가 중복되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (!forUndo && idIndices[0] !== checkIdx) {
      throw targetChangedError(`대상 채팅 메시지가 변경되거나 순서가 바뀌어 ${actionVerb}을(를) 중단했습니다.`);
    }
    const targetById = messages[idIndices[0]];
    const targetRole = String(targetById.role ?? '');
    const targetHash = hashTextExact(String(targetById.data ?? ''));
    if (pin.role !== undefined && pin.role !== null && targetRole !== String(pin.role ?? '')) {
      throw targetChangedError(`대상 채팅 메시지의 화자(role)가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (pin.dataHash && targetHash !== pin.dataHash) {
      throw targetChangedError(`대상 채팅 메시지의 내용이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (pin.time !== undefined && pin.time !== null && targetById.time !== pin.time) {
      throw targetChangedError(`대상 채팅 메시지의 시각/순서가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    return { index: idIndices[0] };
  }
  const msg = Number.isInteger(checkIdx) && checkIdx >= 0 ? messages[checkIdx] : null;
  if (!msg) {
    throw targetChangedError(`대상 채팅 메시지 #${Number(checkIdx) + 1}을(를) 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.`);
  }
  const liveRole = String(msg.role ?? '');
  const liveHash = hashTextExact(String(msg.data ?? ''));
  if (isValidMessageIdValue(msg.chatId)) {
    throw targetChangedError(`ID 없는 대상 채팅 메시지가 다른 메시지로 교체되어 ${actionVerb}을(를) 중단했습니다.`);
  }
  if (
    (pin.role !== undefined && pin.role !== null && liveRole !== String(pin.role ?? '')) ||
    (pin.dataHash && liveHash !== pin.dataHash)
  ) {
    throw targetChangedError(`대상 채팅 메시지의 화자나 내용이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
  }
  if (pin.time !== undefined && pin.time !== null && msg.time !== pin.time) {
    throw targetChangedError(`대상 채팅 메시지의 시각/순서가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
  }
    const sameHits = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m && !isValidMessageIdValue(m.chatId) && String(m.role ?? '') === liveRole && hashTextExact(String(m.data ?? '')) === liveHash) {
      sameHits.push(i);
    }
  }
  if (forUndo) {
    // If duplicates already existed immediately after apply (`exactUniqueAtCapture === false`),
    // refuse Undo even if one duplicate was later deleted unless a unique `time` pin disambiguates it (H4).
    if (pin.exactUniqueAtCapture === false) {
      if (
        pin.time !== undefined &&
        pin.time !== null &&
        pin.timeUniqueAtCapture === true
      ) {
        const timeHits = sameHits.filter(i => messages[i]?.time === pin.time);
        if (timeHits.length === 1 && timeHits[0] === checkIdx) return { index: checkIdx };
      }
      throw targetChangedError(`적용 직후 동일한 ID 없는 채팅 메시지가 여러 개 존재해 유일한 식별 근거 없이는 ${actionVerb}을(를) 중단합니다.`);
    }
    if (sameHits.length === 1 && sameHits[0] === checkIdx) return { index: checkIdx };
    if (
      sameHits.length > 1 &&
      pin.time !== undefined &&
      pin.time !== null &&
      pin.timeUniqueAtCapture === true
    ) {
      const timeHits = sameHits.filter(i => messages[i]?.time === pin.time);
      if (timeHits.length === 1 && timeHits[0] === checkIdx) return { index: checkIdx };
    }
    throw targetChangedError(`되돌릴 ID 없는 채팅 메시지가 중복되거나 위치가 변경되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`);
  }
  if (pin.exactUniqueAtCapture === false) {
    throw targetChangedError(`미리보기 시점부터 동일한 ID 없는 채팅 메시지가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`);
  }
  if (sameHits.length !== 1 || sameHits[0] !== checkIdx) {
    throw targetChangedError(`동일한 ID 없는 채팅 메시지가 중복되거나 위치가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
  }
  return { index: checkIdx };
}

function normalizeHypaV3Tags(tags) {
  return Array.isArray(tags) ? tags.map(String) : null;
}

function normalizeHypaV2ChunkId(chunk) {
  return chunk && chunk.id !== undefined && chunk.id !== null ? chunk.id : null;
}

function buildMemoryPin(chat, memoryType, summaryIndex = null, opts = {}) {
  if (!chat || typeof chat !== 'object') return null;
  if (memoryType === 'supa') {
    return {
      memoryType: 'supa',
      textHash: hashTextExact(String(chat.supaMemoryData ?? '')),
      valueHash: hashTextExact(canonicalSerializeValue(chat.supaMemoryData)),
    };
  }
  if (memoryType === 'hypaV3' && Number.isInteger(summaryIndex) && summaryIndex >= 0) {
    const list = Array.isArray(chat.hypaV3Data?.summaries) ? chat.hypaV3Data.summaries : [];
    const item = list[summaryIndex];
    if (!item) return null;
    const textHash = hashTextExact(String(item.text ?? ''));
    const entryHash = hashTextExact(canonicalSerializeValue(item));
    const chatMemos = Array.isArray(item.chatMemos) ? item.chatMemos.map(String) : [];
    const isImportant = Boolean(item.isImportant);
    const tags = normalizeHypaV3Tags(item.tags);
    const exactMatches = list.filter(
      s => s && hashTextExact(canonicalSerializeValue(s)) === entryHash
    ).length;
    const createdContainer = Boolean(opts?.createdContainer);
    return {
      memoryType: 'hypaV3',
      summaryIndex,
      textHash,
      entryHash,
      chatMemos,
      isImportant,
      tags,
      exactUniqueAtCapture: exactMatches === 1,
      summaryCount: list.length,
      ...(createdContainer
        ? {
            createdContainer: true,
            containerHash: hashTextExact(canonicalSerializeValue(chat.hypaV3Data)),
          }
        : {}),
    };
  }
  if (memoryType === 'hypaV2' && Number.isInteger(summaryIndex) && summaryIndex >= 0) {
    const list = Array.isArray(chat.hypaV2Data?.chunks) ? chat.hypaV2Data.chunks : [];
    const item = list[summaryIndex];
    if (!item) return null;
    const textHash = hashTextExact(String(item.text ?? ''));
    const entryHash = hashTextExact(canonicalSerializeValue(item));
    const chunkId = normalizeHypaV2ChunkId(item);
    const exactMatches = list.filter(
      c => c && normalizeHypaV2ChunkId(c) === chunkId && hashTextExact(canonicalSerializeValue(c)) === entryHash
    ).length;
    return {
      memoryType: 'hypaV2',
      summaryIndex,
      chunkId,
      textHash,
      entryHash,
      exactUniqueAtCapture: exactMatches === 1,
      chunkCount: list.length,
    };
  }
  return null;
}

function verifyMemoryPin(chat, pin, actionVerb = '적용', { forUndo = false } = {}) {
  if (!pin || typeof pin !== 'object') return;
  if (pin.memoryType === 'supa') {
    const liveHash = hashTextExact(String(chat?.supaMemoryData ?? ''));
    const liveValHash = pin.valueHash ? hashTextExact(canonicalSerializeValue(chat?.supaMemoryData)) : null;
    if (liveHash !== pin.textHash || (pin.valueHash && liveValHash !== pin.valueHash)) {
      throw targetChangedError(`Supa 메모리 원문이 직접 변경되어 ${actionVerb}을(를) 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.`);
    }
    return;
  }
  if (pin.memoryType === 'hypaV3') {
    if (forUndo && pin.createdContainer && pin.containerHash) {
      const liveContainerHash = hashTextExact(canonicalSerializeValue(chat?.hypaV3Data));
      if (liveContainerHash !== pin.containerHash) {
        throw targetChangedError(`적용 이후 HypaV3 메모리 데이터(metrics 등)가 동시에 변경되어 ${actionVerb}을(를) 중단했습니다.`);
      }
    }
    const list = Array.isArray(chat?.hypaV3Data?.summaries) ? chat.hypaV3Data.summaries : [];
    const idx = pin.summaryIndex;
    const item = Number.isInteger(idx) && idx >= 0 ? list[idx] : null;
    if (!item) {
      throw targetChangedError(`대상 HypaV3 요약 #${Number(idx) + 1}을(를) 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.`);
    }
    const memosKey = JSON.stringify(Array.isArray(pin.chatMemos) ? pin.chatMemos.map(String) : []);
    const liveMemosKey = JSON.stringify(Array.isArray(item.chatMemos) ? item.chatMemos.map(String) : []);
    const liveHash = hashTextExact(String(item.text ?? ''));
    const liveEntryHash = pin.entryHash ? hashTextExact(canonicalSerializeValue(item)) : null;
    const liveImp = Boolean(item.isImportant);
    const hasPinnedTags = Object.hasOwn(pin, 'tags');
    const tagsKey = hasPinnedTags ? JSON.stringify(normalizeHypaV3Tags(pin.tags)) : null;
    const liveTagsKey = hasPinnedTags ? JSON.stringify(normalizeHypaV3Tags(item.tags)) : null;
    if (
      liveHash !== pin.textHash ||
      (pin.entryHash && liveEntryHash !== pin.entryHash) ||
      liveMemosKey !== memosKey ||
      liveImp !== Boolean(pin.isImportant) ||
      (hasPinnedTags && liveTagsKey !== tagsKey)
    ) {
      throw targetChangedError(`대상 HypaV3 요약의 순서나 내용(태그·속성 포함)이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (pin.exactUniqueAtCapture === false) {
      throw targetChangedError(
        forUndo
          ? `적용 직후 동일한 HypaV3 요약이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `미리보기 시점부터 동일한 HypaV3 요약이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
      );
    }
    const hits = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s) continue;
      if (pin.entryHash) {
        if (hashTextExact(canonicalSerializeValue(s)) === pin.entryHash) hits.push(i);
      } else if (
        hashTextExact(String(s.text ?? '')) === pin.textHash &&
        JSON.stringify(Array.isArray(s.chatMemos) ? s.chatMemos.map(String) : []) === memosKey &&
        Boolean(s.isImportant) === Boolean(pin.isImportant) &&
        (!hasPinnedTags || JSON.stringify(normalizeHypaV3Tags(s.tags)) === tagsKey)
      ) {
        hits.push(i);
      }
    }
    if (hits.length !== 1 || hits[0] !== idx) {
      throw targetChangedError(`대상 HypaV3 요약이 중복되거나 위치가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    return;
  }
  if (pin.memoryType === 'hypaV2') {
    const list = Array.isArray(chat?.hypaV2Data?.chunks) ? chat.hypaV2Data.chunks : [];
    const idx = pin.summaryIndex;
    const item = Number.isInteger(idx) && idx >= 0 ? list[idx] : null;
    if (!item) {
      throw targetChangedError(`대상 HypaV2 청크 #${Number(idx) + 1}을(를) 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.`);
    }
    const liveHash = hashTextExact(String(item.text ?? ''));
    const liveEntryHash = pin.entryHash ? hashTextExact(canonicalSerializeValue(item)) : null;
    const liveId = normalizeHypaV2ChunkId(item);
    const expectedChunkId = pin.chunkId !== undefined && pin.chunkId !== null ? pin.chunkId : null;
    if (liveId !== expectedChunkId || liveHash !== pin.textHash || (pin.entryHash && liveEntryHash !== pin.entryHash)) {
      throw targetChangedError(`대상 HypaV2 청크의 순서나 내용(ID 포함)이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
    if (pin.exactUniqueAtCapture === false) {
      throw targetChangedError(
        forUndo
          ? `적용 직후 동일한 HypaV2 청크가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `미리보기 시점부터 동일한 HypaV2 청크가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
      );
    }
    const hits = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c) continue;
      if (pin.entryHash) {
        if (normalizeHypaV2ChunkId(c) === expectedChunkId && hashTextExact(canonicalSerializeValue(c)) === pin.entryHash) {
          hits.push(i);
        }
      } else if (normalizeHypaV2ChunkId(c) === expectedChunkId && hashTextExact(String(c.text ?? '')) === pin.textHash) {
        hits.push(i);
      }
    }
    if (hits.length !== 1 || hits[0] !== idx) {
      throw targetChangedError(`대상 HypaV2 청크가 중복되거나 위치가 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    }
  }
}

function personaEditFingerprint(entry) {
  return {
    name: String(entry?.name ?? ''),
    noteHash: hashTextExact(String(entry?.note ?? '')),
    largePortrait: Boolean(entry?.largePortrait),
    promptHash: hashTextExact(String(entry?.personaPrompt ?? '')),
  };
}

function matchesPersonaEditIdentity(entry, fp) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  if (entry.id) return false;
  const noteOk = fp.noteHash !== undefined
    ? hashTextExact(String(entry.note ?? '')) === fp.noteHash
    : String(entry.note ?? '') === String(fp.note ?? '');
  return (
    String(entry.name ?? '') === fp.name &&
    noteOk &&
    Boolean(entry.largePortrait) === fp.largePortrait &&
    hashTextExact(String(entry.personaPrompt ?? '')) === fp.promptHash
  );
}

function buildPinnedPersonaIdentity(entry, originalIndex, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fingerprint = personaEditFingerprint(entry);
  let exactUniqueAtCapture = true;
  if (!entry.id && Array.isArray(list)) {
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (matchesPersonaEditIdentity(list[i], fingerprint)) count++;
      if (count > 1) break;
    }
    exactUniqueAtCapture = count === 1;
  }
  return {
    id: entry.id ? String(entry.id) : null,
    originalIndex: Number.isInteger(originalIndex) ? originalIndex : null,
    fingerprint,
    exactUniqueAtCapture,
  };
}

function sameLorePinEntry(a, b) {
  if (!a || !b) return false;
  if (a.id || b.id) return Boolean(a.id && b.id && a.id === b.id);
  const fa = a.fingerprint || {};
  const fb = b.fingerprint || {};
  return (
    fa.mode === fb.mode &&
    fa.comment === fb.comment &&
    fa.key === fb.key &&
    fa.secondkey === fb.secondkey &&
    fa.folder === fb.folder &&
    fa.contentHash === fb.contentHash
  );
}

function sameItemPinEntry(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'persona') {
    const idA = a.personaId || a.pinnedPersona?.id || null;
    const idB = b.personaId || b.pinnedPersona?.id || null;
    if (idA || idB) return Boolean(idA && idB && idA === idB);
    const fa = a.pinnedPersona?.fingerprint || {};
    const fb = b.pinnedPersona?.fingerprint || {};
    const noteA = fa.noteHash !== undefined ? fa.noteHash : hashTextExact(String(fa.note ?? ''));
    const noteB = fb.noteHash !== undefined ? fb.noteHash : hashTextExact(String(fb.note ?? ''));
    return (
      fa.name === fb.name &&
      noteA === noteB &&
      fa.largePortrait === fb.largePortrait &&
      fa.promptHash === fb.promptHash
    );
  }
  if (a.kind === 'greeting') {
    if ((a.charId || b.charId) && a.charId !== b.charId) return false;
    if (!a.charId && !b.charId && a.charName !== undefined && b.charName !== undefined && a.charName !== b.charName) return false;
    return Boolean(a.contentHash && b.contentHash && a.contentHash === b.contentHash);
  }
  if (a.kind === 'char_field') {
    if (a.field !== b.field) return false;
    if ((a.charId || b.charId) && a.charId !== b.charId) return false;
    if (!a.charId && !b.charId && a.charName !== undefined && b.charName !== undefined && a.charName !== b.charName) return false;
    return Boolean(a.contentHash && b.contentHash && a.contentHash === b.contentHash);
  }
  if (a.kind === 'authorNote') {
    if ((a.charId || b.charId) && a.charId !== b.charId) return false;
    if (!a.charId && !b.charId && a.charName !== undefined && b.charName !== undefined && a.charName !== b.charName) return false;
    if (a.chatId || b.chatId) {
      if (a.chatId !== b.chatId) return false;
    } else if (a.chatFingerprint && b.chatFingerprint) {
      if (JSON.stringify(a.chatFingerprint) !== JSON.stringify(b.chatFingerprint)) return false;
    }
    return Boolean(a.contentHash && b.contentHash && a.contentHash === b.contentHash);
  }
  if (a.kind === 'regex') {
    if (a.targetKind !== b.targetKind) return false;
    const isMod = a.scope === 'module' || a.targetKind === 'module_regex' || b.scope === 'module' || b.targetKind === 'module_regex';
    if (isMod) {
      if ((a.moduleId || b.moduleId) && a.moduleId !== b.moduleId) return false;
    } else {
      if ((a.charId || b.charId) && a.charId !== b.charId) return false;
      if (!a.charId && !b.charId && a.charName !== undefined && b.charName !== undefined && a.charName !== b.charName) return false;
    }
    const fa = a.pinnedRegex?.fingerprint || {};
    const fb = b.pinnedRegex?.fingerprint || {};
    const inA = fa.inHash !== undefined ? fa.inHash : hashTextExact(String(fa.in ?? ''));
    const inB = fb.inHash !== undefined ? fb.inHash : hashTextExact(String(fb.in ?? ''));
    const outA = fa.outHash !== undefined ? fa.outHash : hashTextExact(String(fa.out ?? ''));
    const outB = fb.outHash !== undefined ? fb.outHash : hashTextExact(String(fb.out ?? ''));
    return (
      fa.comment === fb.comment &&
      fa.type === fb.type &&
      inA === inB &&
      fa.flag === fb.flag &&
      fa.ableFlag === fb.ableFlag &&
      outA === outB
    );
  }
  if (a.kind === 'lua') {
    if (a.scope !== b.scope) return false;
    if (a.scope === 'module') {
      if ((a.moduleId || b.moduleId) && a.moduleId !== b.moduleId) return false;
      if (!a.moduleId && !b.moduleId && a.moduleName !== undefined && b.moduleName !== undefined && a.moduleName !== b.moduleName) return false;
    } else {
      if ((a.charId || b.charId) && a.charId !== b.charId) return false;
      if (!a.charId && !b.charId && a.charName !== undefined && b.charName !== undefined && a.charName !== b.charName) return false;
    }
    return Boolean(a.contentHash !== undefined && b.contentHash !== undefined && a.contentHash === b.contentHash);
  }
  if (a.kind === 'module_discovery') {
    if (a.moduleId || b.moduleId) return Boolean(a.moduleId && b.moduleId && a.moduleId === b.moduleId);
    const pa = a.pinnedModuleOwner || null;
    const pb = b.pinnedModuleOwner || null;
    if (pa && pb) {
      return REQUIRED_MODULE_OWNER_PIN_FIELDS.every(k => pa[k] === pb[k]);
    }
    return a.moduleName === b.moduleName;
  }
  if (a.kind === 'plugin') {
    return Boolean(a.pluginName && b.pluginName && a.pluginName === b.pluginName && a.contentHash === b.contentHash);
  }
  return false;
}

function buildPinnedLoreIdentity(entry, originalIndex, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fingerprint = {
    mode: String(entry.mode || 'normal'),
    comment: String(entry.comment ?? ''),
    key: String(entry.key ?? ''),
    secondkey: String(entry.secondkey ?? ''),
    folder: entry.folder ? String(entry.folder) : '',
    contentHash: hashTextExact(entry.content ?? ''),
  };
  let exactUniqueAtCapture = true;
  let relaxedUniqueAtPreview = true;
  if (!entry.id && Array.isArray(list)) {
    let exactCount = 0;
    let relaxedCount = 0;
    for (let i = 0; i < list.length; i++) {
      if (matchesLoreEditIdentity(list[i], fingerprint, { includeContent: true })) {
        exactCount++;
      }
      if (matchesLoreEditIdentity(list[i], fingerprint, { includeContent: false })) {
        relaxedCount++;
      }
      if (exactCount > 1 && relaxedCount > 1) break;
    }
    exactUniqueAtCapture = exactCount === 1;
    relaxedUniqueAtPreview = relaxedCount === 1;
  }
  return {
    id: entry.id ? String(entry.id) : null,
    originalIndex: Number.isInteger(originalIndex) ? originalIndex : null,
    exactUniqueAtCapture,
    relaxedUniqueAtPreview,
    fingerprint,
  };
}

function matchesLoreEditIdentity(entry, fp, { includeContent = true, ignoreFields = null } = {}) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  // Fingerprint identity only represents ID-less entries; never match an entry that has an ID.
  if (entry.id) return false;
  const skip = ignoreFields instanceof Set ? ignoreFields : new Set();
  if (!skip.has('mode') && String(entry.mode || 'normal') !== fp.mode) return false;
  if (!skip.has('comment') && String(entry.comment ?? '') !== fp.comment) return false;
  if (!skip.has('key') && String(entry.key ?? '') !== fp.key) return false;
  if (!skip.has('secondkey') && String(entry.secondkey ?? '') !== fp.secondkey) return false;
  if (!skip.has('folder') && (entry.folder ? String(entry.folder) : '') !== fp.folder) return false;
  if (includeContent && !skip.has('content') && hashTextExact(entry.content ?? '') !== fp.contentHash) return false;
  return true;
}

/**
 * Resolves the live index of a pinned lorebook entry before updating it.
 * Checks uniqueness across the entire list (never short-circuiting on rawIndex) so duplicates
 * and reordered/deleted entries never silently write to the wrong lorebook item.
 */
function resolvePinnedLoreIndex(list, rawIndex, pinnedLore, { actionVerb = '수정', ignoreFields = null } = {}) {
  const arr = Array.isArray(list) ? list : [];
  if (!pinnedLore || typeof pinnedLore !== 'object') {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= arr.length || !arr[rawIndex]) {
      return { ok: false, error: `수정할 로어북 항목(#${Number(rawIndex) + 1})을 찾을 수 없습니다. (현재 ${arr.length}개)` };
    }
    return { ok: true, index: rawIndex };
  }

  if (pinnedLore.id) {
    const idHits = [];
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] && String(arr[i].id || '') === pinnedLore.id) idHits.push(i);
    }
    if (idHits.length === 1) return { ok: true, index: idHits[0] };
    if (idHits.length > 1) {
      return {
        ok: false,
        error: `동일한 ID를 가진 로어북 항목이 중복되어 ${actionVerb}을(를) 중단했습니다. (중복 ${idHits.length}건)`,
      };
    }
    return {
      ok: false,
      error: `대상 로어북 항목이 삭제되었거나 찾을 수 없어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
    };
  }

  const fp = pinnedLore.fingerprint;
  if (!fp) {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= arr.length || !arr[rawIndex]) {
      return { ok: false, error: `수정할 로어북 항목(#${Number(rawIndex) + 1})을 찾을 수 없습니다.` };
    }
    return { ok: true, index: rawIndex };
  }
  if (pinnedLore.exactUniqueAtCapture === false) {
    return {
      ok: false,
      error: `요청/미리보기 시점부터 동일한 ID 없는 로어북 항목이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.`,
    };
  }

  const exactHits = [];
  for (let i = 0; i < arr.length; i++) {
    if (matchesLoreEditIdentity(arr[i], fp, { includeContent: true })) exactHits.push(i);
  }
  if (exactHits.length === 1) return { ok: true, index: exactHits[0] };
  if (exactHits.length > 1) {
    return {
      ok: false,
      error: `동일한 로어북 항목이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
    };
  }

  // Fallback for ID-less entry whose unrelated field (e.g., content during metadata-only edit,
  // or text edited non-overlappingly before patch_text) changed since preview.
  // Refuse relaxed fallback when metadata was already ambiguous (non-unique) at preview time.
  if (pinnedLore.relaxedUniqueAtPreview === false) {
    return {
      ok: false,
      error: `동일한 메타데이터의 로어북 항목이 여러 개였고 원본 본문이 일치하지 않아 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
    };
  }
  const relaxedHits = [];
  for (let i = 0; i < arr.length; i++) {
    if (matchesLoreEditIdentity(arr[i], fp, { includeContent: false, ignoreFields })) relaxedHits.push(i);
  }
  if (relaxedHits.length === 1) return { ok: true, index: relaxedHits[0] };
  if (relaxedHits.length > 1) {
    return {
      ok: false,
      error: `로어북 목록이 변경되었고 유사 항목이 여러 개여서 안전하게 특정할 수 없습니다. 다시 요청해 주세요.`,
    };
  }
  return {
    ok: false,
    error: `대상 로어북 항목이 삭제되었거나 크게 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
  };
}

const LORE_STRING_FIELDS = new Set(['comment', 'key', 'secondkey', 'content', 'mode']);
const LORE_BOOL_FIELDS = new Set(['alwaysActive', 'selective', 'useRegex']);
const LORE_NUMBER_FIELDS = new Set(['insertorder', 'activationPercent']);

function canonicalLoreFieldValue(entry, key) {
  const raw = entry ? entry[key] : undefined;
  if (key === 'folder') return raw ? String(raw) : '';
  if (LORE_NUMBER_FIELDS.has(key)) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = Number(raw);
    return Number.isFinite(num) ? num : String(raw);
  }
  if (LORE_BOOL_FIELDS.has(key)) return Boolean(raw);
  if (key === 'mode') return String(raw || 'normal');
  if (LORE_STRING_FIELDS.has(key)) return String(raw ?? '');
  return raw;
}

function collectLoreBeforeFields(proposal, entry, fieldKey) {
  const beforeFields = {};
  if (!entry || typeof entry !== 'object') return beforeFields;
  const keysToRecord = new Set();
  const isFullFieldOverwrite = !proposal.edits &&
    (proposal[fieldKey] !== undefined || (fieldKey === 'content' && proposal.content !== undefined));
  if (isFullFieldOverwrite) {
    keysToRecord.add(fieldKey);
  }
  if (proposal.content !== undefined && !(fieldKey === 'content' && proposal.edits)) {
    keysToRecord.add('content');
  }
  const metaKeys = [
    'comment', 'key', 'secondkey', 'insertorder',
    'alwaysActive', 'selective', 'useRegex', 'activationPercent', 'mode',
  ];
  for (const k of metaKeys) {
    if (k === fieldKey && proposal.edits) continue;
    if (proposal[k] !== undefined) {
      keysToRecord.add(k);
    }
  }
  if (
    proposal.folder !== undefined ||
    proposal.folderName !== undefined ||
    proposal.folderIndex !== undefined ||
    proposal.removeFolder
  ) {
    keysToRecord.add('folder');
  }
  const nextMode = proposal.mode && ['normal', 'constant', 'multiple', 'child', 'folder'].includes(proposal.mode)
    ? proposal.mode
    : String(entry.mode || 'normal');
  // Always pin `mode` so a user switching an entry between 'normal' and 'folder' after preview
  // cannot cause normalizeLorebookEntry() to silently wipe content/secondkey/folder on apply.
  keysToRecord.add('mode');
  if (nextMode === 'folder') {
    keysToRecord.add('key');
    keysToRecord.add('content');
    keysToRecord.add('secondkey');
    keysToRecord.add('selective');
    keysToRecord.add('folder');
  }
  for (const k of keysToRecord) {
    beforeFields[k] = snapshotFieldToken(canonicalLoreFieldValue(entry, k));
  }
  return beforeFields;
}

function assertBeforeFieldsUnchanged(holder, beforeFields, label, { stringKeys = null, canonicalizer = null } = {}) {
  if (!beforeFields || typeof beforeFields !== 'object') return;
  const strSet = stringKeys instanceof Set ? stringKeys : new Set();
  for (const [k, expectedToken] of Object.entries(beforeFields)) {
    if (expectedToken === undefined || expectedToken === null) continue;
    let currentVal;
    if (typeof canonicalizer === 'function') {
      currentVal = canonicalizer(holder, k);
    } else {
      currentVal = holder ? holder[k] : undefined;
      if (k === 'folder') {
        currentVal = currentVal ? String(currentVal) : '';
      } else if (strSet.has(k)) {
        currentVal = String(currentVal ?? '');
      }
    }
    const actualToken = snapshotFieldToken(currentVal);
    if (actualToken !== expectedToken) {
      throw new Error(
        `미리보기 이후 사용자가 "${label}"의 "${k}" 내용을 직접 수정해 덮어쓰기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`
      );
    }
  }
}

function matchesPinnedLoreEntry(entry, pinnedLore) {
  if (!entry || typeof entry !== 'object' || !pinnedLore || typeof pinnedLore !== 'object') return false;
  if (pinnedLore.id) {
    return String(entry.id || '') === pinnedLore.id;
  }
  if (entry.id) return false;
  if (!pinnedLore.fingerprint) return false;
  return matchesLoreEditIdentity(entry, pinnedLore.fingerprint, { includeContent: true });
}

function loreDeleteFingerprint(entry, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fp = {
    id: entry.id ? String(entry.id) : null,
    mode: String(entry.mode || 'normal'),
    comment: String(entry.comment ?? ''),
    key: String(entry.key ?? ''),
    secondkey: String(entry.secondkey ?? ''),
    content: String(entry.content ?? ''),
    folder: entry.folder ? String(entry.folder) : '',
    insertorder: canonicalLoreFieldValue(entry, 'insertorder'),
    alwaysActive: canonicalLoreFieldValue(entry, 'alwaysActive'),
    selective: canonicalLoreFieldValue(entry, 'selective'),
    useRegex: canonicalLoreFieldValue(entry, 'useRegex'),
    activationPercent: canonicalLoreFieldValue(entry, 'activationPercent'),
  };
  if (Array.isArray(list) && !fp.id) {
    let matches = 0;
    for (const item of list) {
      if (matchesLoreFingerprint(item, fp)) matches++;
    }
    fp.uniqueAtPreview = matches === 1;
  }
  return fp;
}

function matchesLoreFingerprint(entry, fp) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  if ('id' in fp) {
    const entryId = entry.id ? String(entry.id) : null;
    if ((fp.id || null) !== entryId) return false;
  }
  if (
    String(entry.mode || 'normal') !== fp.mode ||
    String(entry.comment ?? '') !== fp.comment ||
    String(entry.key ?? '') !== fp.key ||
    String(entry.secondkey ?? '') !== fp.secondkey ||
    String(entry.content ?? '') !== fp.content ||
    (entry.folder ? String(entry.folder) : '') !== fp.folder
  ) {
    return false;
  }
  if ('insertorder' in fp && canonicalLoreFieldValue(entry, 'insertorder') !== fp.insertorder) return false;
  if ('alwaysActive' in fp && canonicalLoreFieldValue(entry, 'alwaysActive') !== fp.alwaysActive) return false;
  if ('selective' in fp && canonicalLoreFieldValue(entry, 'selective') !== fp.selective) return false;
  if ('useRegex' in fp && canonicalLoreFieldValue(entry, 'useRegex') !== fp.useRegex) return false;
  if ('activationPercent' in fp && canonicalLoreFieldValue(entry, 'activationPercent') !== fp.activationPercent) return false;
  return true;
}

function resolvePinnedLoreDeleteIndex(list, rawIndex, deleteLore, itemLabel) {
  const arr = Array.isArray(list) ? list : [];
  if (deleteLore && typeof deleteLore === 'object' && deleteLore.id) {
    const idHits = [];
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] && String(arr[i].id || '') === deleteLore.id) idHits.push(i);
    }
    if (idHits.length > 1) {
      return { ok: false, error: `동일한 ID를 가진 ${itemLabel} 항목이 중복되어 삭제를 중단했습니다. (중복 ${idHits.length}건)` };
    }
    if (idHits.length === 0) {
      return { ok: false, error: `삭제할 ${itemLabel} 항목이 이미 삭제되었거나 변경되어 삭제를 중단했습니다.` };
    }
    const idx = idHits[0];
    if (!matchesLoreFingerprint(arr[idx], deleteLore)) {
      return { ok: false, error: `미리보기 이후 삭제 대상 ${itemLabel} 항목 내용이 변경되어 삭제를 중단했습니다. 다시 확인해 주세요.` };
    }
    return { ok: true, index: idx };
  }
  if (deleteLore && typeof deleteLore === 'object') {
    if (deleteLore.uniqueAtPreview === false) {
      return {
        ok: false,
        error: `미리보기 시점부터 동일한 ID 없는 ${itemLabel} 항목이 여러 개 존재해 안전하게 삭제할 수 없습니다. 항목을 구분한 뒤 다시 요청해 주세요.`,
      };
    }
    // Even without an ID, always scan the full list rather than blindly trusting rawIndex
    // so an identical clone inserted at rawIndex cannot be deleted in place of the original entry.
    const hits = [];
    for (let i = 0; i < arr.length; i++) {
      if (matchesLoreFingerprint(arr[i], deleteLore)) hits.push(i);
    }
    if (hits.length === 1) {
      return { ok: true, index: hits[0] };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        error: `삭제 대상과 동일한 ${itemLabel} 항목이 여러 개(${hits.length}건) 존재해 안전하게 특정할 수 없습니다. 다시 확인해 주세요.`,
      };
    }
    return {
      ok: false,
      error: `삭제하려는 ${itemLabel} 항목이 이미 수정되었거나 삭제되었습니다. 다시 요청해 주세요.`,
    };
  }
  return resolvePinnedDeleteIndex(arr, rawIndex, deleteLore, matchesLoreFingerprint, itemLabel);
}

function regexDeleteFingerprint(entry, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fp = {
    comment: String(entry.comment ?? ''),
    inHash: hashTextExact(String(entry.in ?? '')),
    outHash: hashTextExact(String(entry.out ?? '')),
    type: String(entry.type || 'editdisplay'),
    flag: String(entry.flag ?? ''),
    ableFlag: Boolean(entry.ableFlag),
  };
  if (Array.isArray(list)) {
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (matchesRegexFingerprint(list[i], fp)) count++;
      if (count > 1) break;
    }
    fp.exactUniqueAtCapture = count === 1;
  }
  return fp;
}

function matchesRegexFingerprint(entry, fp) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  const inOk = fp.inHash !== undefined
    ? hashTextExact(String(entry.in ?? '')) === fp.inHash
    : String(entry.in ?? '') === String(fp.in ?? '');
  const outOk = fp.outHash !== undefined
    ? hashTextExact(String(entry.out ?? '')) === fp.outHash
    : String(entry.out ?? '') === String(fp.out ?? '');
  return (
    String(entry.comment ?? '') === fp.comment &&
    inOk &&
    outOk &&
    String(entry.type || 'editdisplay') === fp.type &&
    String(entry.flag ?? '') === fp.flag &&
    Boolean(entry.ableFlag) === fp.ableFlag
  );
}

function buildPinnedRegexIdentity(entry, originalIndex, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fingerprint = regexDeleteFingerprint(entry);
  let exactUniqueAtCapture = true;
  if (Array.isArray(list)) {
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (matchesRegexFingerprint(list[i], fingerprint)) count++;
      if (count > 1) break;
    }
    exactUniqueAtCapture = count === 1;
  }
  return {
    originalIndex: Number.isInteger(originalIndex) ? originalIndex : null,
    fingerprint,
    exactUniqueAtCapture,
  };
}

function resolvePinnedRegexIndex(list, rawIndex, pinnedRegex, { actionVerb = '수정' } = {}) {
  const arr = Array.isArray(list) ? list : [];
  if (!pinnedRegex || !pinnedRegex.fingerprint) {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= arr.length || !arr[rawIndex]) {
      return { ok: false, error: `정규식 항목(#${Number(rawIndex) + 1})을 찾을 수 없습니다.` };
    }
    return { ok: true, index: rawIndex };
  }
  if (pinnedRegex.exactUniqueAtCapture === false) {
    return {
      ok: false,
      error: `요청/미리보기 시점부터 동일한 정규식 항목이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.`,
    };
  }
  const hits = [];
  for (let i = 0; i < arr.length; i++) {
    if (matchesRegexFingerprint(arr[i], pinnedRegex.fingerprint)) hits.push(i);
  }
  if (hits.length === 1) return { ok: true, index: hits[0] };
  if (hits.length > 1) {
    return {
      ok: false,
      error: `동일한 정규식 항목이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
    };
  }
  return {
    ok: false,
    error: `대상 정규식 항목이 삭제되었거나 직접 변경되어 ${actionVerb}을(를) 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.`,
  };
}

function personaDeleteFingerprint(entry, list = null) {
  if (!entry || typeof entry !== 'object') return null;
  const fp = {
    hasId: Boolean(entry.id),
    id: entry.id ? String(entry.id) : null,
    name: String(entry.name ?? ''),
    noteHash: hashTextExact(String(entry.note ?? '')),
    promptHash: hashTextExact(String(entry.personaPrompt ?? '')),
    largePortrait: Boolean(entry.largePortrait),
  };
  if (Array.isArray(list)) {
    let count = 0;
    for (let i = 0; i < list.length; i++) {
      if (matchesPersonaFingerprint(list[i], fp)) count++;
      if (count > 1) break;
    }
    fp.exactUniqueAtCapture = count === 1;
  }
  return fp;
}

function matchesPersonaFingerprint(entry, fp) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  if (fp.hasId === false && entry.id) return false;
  if (fp.hasId === true && String(entry.id || '') !== String(fp.id || '')) return false;
  const noteOk = fp.noteHash !== undefined
    ? hashTextExact(String(entry.note ?? '')) === fp.noteHash
    : String(entry.note ?? '') === String(fp.note ?? '');
  const promptOk = fp.promptHash !== undefined
    ? hashTextExact(String(entry.personaPrompt ?? '')) === fp.promptHash
    : String(entry.personaPrompt ?? '') === String(fp.personaPrompt ?? '');
  const portraitOk = fp.largePortrait !== undefined
    ? Boolean(entry.largePortrait) === Boolean(fp.largePortrait)
    : true;
  return (
    String(entry.name ?? '') === fp.name &&
    noteOk &&
    promptOk &&
    portraitOk
  );
}

/**
 * Resolves the live index of an item pinned at preview time before deleting it.
 * Scans the entire list for uniqueness so duplicates or reordered lookalikes can NEVER
 * delete the wrong item. Refuses loudly if the item vanished or is ambiguous.
 */
function resolvePinnedDeleteIndex(list, rawIndex, pinned, matchesFn, itemLabel) {
  const arr = Array.isArray(list) ? list : [];
  const hasPinned = pinned !== undefined && pinned !== null;
  const idxValid = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < arr.length;

  if (!hasPinned) {
    if (!idxValid) {
      const idxText = Number.isInteger(rawIndex) ? `#${rawIndex + 1}` : `"${String(rawIndex)}"`;
      return { ok: false, error: `삭제할 ${itemLabel} ${idxText}을(를) 찾을 수 없습니다. (현재 ${arr.length}개)` };
    }
    return { ok: true, index: rawIndex };
  }

  if (typeof pinned === 'object' && pinned.exactUniqueAtCapture === false) {
    return {
      ok: false,
      error: `미리보기 시점부터 동일한 ${itemLabel} 항목이 여러 개 존재해 안전하게 특정할 수 없어 삭제를 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.`,
    };
  }

  const hits = [];
  for (let i = 0; i < arr.length; i++) {
    if (matchesFn(arr[i], pinned)) hits.push(i);
  }
  if (hits.length === 1) {
    return { ok: true, index: hits[0] };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      error: `삭제 대상과 동일한 ${itemLabel} 항목이 여러 개(${hits.length}건) 존재해 안전하게 특정할 수 없어 삭제를 중단했습니다. 다시 요청해 주세요.`,
    };
  }
  return {
    ok: false,
    error: `삭제하려는 ${itemLabel} 항목이 이미 수정되었거나 삭제되었습니다. 다시 요청해 주세요.`,
  };
}

function formatMetaValue(val) {
  if (val === undefined || val === null || val === '') return '(비어 있음)';
  if (typeof val === 'boolean') return val ? '예' : '아니오';
  return String(val);
}

function computeMetaChanges(beforeObj, afterObj, specs, skipKey = null) {
  const changes = [];
  for (const [key, label] of specs) {
    if (key === skipKey) continue;
    const prev = beforeObj ? beforeObj[key] : undefined;
    const next = afterObj ? afterObj[key] : undefined;
    if (prev !== next) {
      changes.push({
        key,
        label,
        before: formatMetaValue(prev),
        after: formatMetaValue(next),
      });
    }
  }
  return changes;
}

function validateAllowedFieldKey(kind, fieldKey) {
  if (fieldKey === undefined || fieldKey === null || fieldKey === '') return null;
  if (typeof fieldKey !== 'string' || BAD_KEYS.has(fieldKey)) {
    return `허용되지 않는 필드 키입니다: ${String(fieldKey)}`;
  }
  if (kind === 'char_field' && !ALLOWED_CHAR_FIELDS.includes(fieldKey)) {
    return `허용되지 않는 캐릭터 필드입니다: ${fieldKey}`;
  }
  if (kind === 'char_alt_greeting' && fieldKey !== 'alternateGreetings') {
    return `허용되지 않는 추가 첫 메시지 필드입니다: ${fieldKey}`;
  }
  if (
    (kind === 'char_lorebook' || kind === 'chat_lorebook' || kind === 'module_lorebook') &&
    !ALLOWED_LORE_TEXT_FIELDS.includes(fieldKey)
  ) {
    return `허용되지 않는 로어북 필드입니다: ${fieldKey}`;
  }
  if (kind === 'module_field' && !ALLOWED_MODULE_FIELDS.includes(fieldKey)) {
    return `허용되지 않는 모듈 필드입니다: ${fieldKey}`;
  }
  if (kind === 'persona' && !ALLOWED_PERSONA_TEXT_FIELDS.includes(fieldKey)) {
    return `허용되지 않는 페르소나 필드입니다: ${fieldKey}`;
  }
  if (kind === 'chat_note' && fieldKey !== 'note') {
    return `허용되지 않는 작가의 노트 필드입니다: ${fieldKey}`;
  }
  if (kind === 'chat_message' && fieldKey !== 'data') {
    return `허용되지 않는 채팅 메시지 필드입니다: ${fieldKey}`;
  }
  if (kind === 'chat_input' && fieldKey !== 'input') {
    return `허용되지 않는 채팅 입력창 필드입니다: ${fieldKey}`;
  }
  if (kind === 'config' && !ALLOWED_CONFIG_KEYS.includes(fieldKey)) {
    return `허용되지 않는 설정 키입니다: ${fieldKey}`;
  }
  if (kind === 'plugin_v3' && fieldKey !== 'script') {
    return `허용되지 않는 플러그인 필드입니다: ${fieldKey}`;
  }
  return null;
}

function assertAllowedFieldKey(kind, fieldKey) {
  const err = validateAllowedFieldKey(kind, fieldKey);
  if (err) throw new Error(err);
}

const UNSHOWN_DIRECT_GUARD_CHARS = 500;

function checkTruncationGuard(beforeText, actionLabel, limit = DEFAULT_MAX_CONTENT_CHARS) {
  if (typeof beforeText === 'string' && beforeText.length > limit) {
    return (
      `현재 원문(${beforeText.length.toLocaleString()}자)이 모델 입력 한도(${limit.toLocaleString()}자)를 초과해 앞부분만 전달되었습니다. ` +
      `뒷부분 유실을 방지하기 위해 ${actionLabel}은(는) 차단됩니다. 부분 편집(patch_text / edits)을 사용하거나, 설정에서 "모델에 보내는 원문 길이"를 늘려 주세요.`
    );
  }
  return null;
}

/**
 * Canonical key identifying an editable entity whose full text was actually delivered to the model
 * (or verified by the staged chunked-rewrite pipeline). Shared by host-adapter, read-tools, ui, and staged-pipeline.
 */
function buildShownItemKey(kind, opts = {}) {
  const scope = opts.scope || 'character';
  const charPart = Number.isInteger(opts.charIndex) ? String(opts.charIndex) : 'cur';
  const chatPart = Number.isInteger(opts.chatIndex) ? String(opts.chatIndex) : 'cur';
  const modPart = Number.isInteger(opts.moduleIndex) ? String(opts.moduleIndex) : '0';
  switch (kind) {
    case 'lorebook':
      if (scope === 'module') return `lore:module:${modPart}:${opts.loreIndex}`;
      if (scope === 'chat') return `lore:chat:${charPart}:${chatPart}:${opts.loreIndex}`;
      return `lore:character:${charPart}:${opts.loreIndex}`;
    case 'lua':
      return scope === 'module' ? `lua:module:${modPart}` : `lua:character:${charPart}`;
    case 'regex':
      return scope === 'module'
        ? `regex:module:${modPart}:${opts.regexIndex}`
        : `regex:character:${charPart}:${opts.regexIndex}`;
    case 'persona':
      return `persona:${opts.personaIndex}`;
    case 'char_field':
      return `field:${charPart}:${opts.field}`;
    case 'authorNote':
      return `authorNote:${charPart}:${chatPart}`;
    case 'greeting':
      return `greeting:${charPart}:${opts.greetingIndex}`;
    default:
      return `${kind}:${opts.id ?? '0'}`;
  }
}

function getCharIdentity(char) {
  if (!char) return { charId: null, charName: null };
  return {
    charId: char.chaId ?? char.id ?? null,
    charName: char.name ?? null,
  };
}

function hasCharacterIdentity(binding) {
  if (!binding || typeof binding !== 'object') return false;
  return Boolean(
    binding.charId ||
    (Number.isInteger(binding.charIndex) && binding.charIndex >= 0) ||
    (binding.charName !== null && binding.charName !== undefined)
  );
}

function isSameCharacter(char, charIndex, binding) {
  if (!binding) return true;
  if (!char) return false;
  if (!hasCharacterIdentity(binding)) return false;
  const cur = getCharIdentity(char);
  if (binding.charId) {
    return Boolean(cur.charId && binding.charId === cur.charId);
  }
  if (Object.hasOwn(binding, 'charId') && binding.charId === null && cur.charId) {
    return false;
  }
  if (
    Number.isInteger(binding.charIndex) &&
    Number.isInteger(charIndex) &&
    binding.charIndex !== charIndex
  ) {
    return false;
  }
  if (binding.charName !== null && binding.charName !== undefined && cur.charName !== binding.charName) {
    return false;
  }
  return true;
}

/**
 * Extracts Lua code from RisuAI's triggerscript array (both character.triggerscript and module.trigger).
 */
function extractLuaFromTriggers(triggers) {
  if (!Array.isArray(triggers) || triggers.length === 0) {
    return { isLua: false, code: '', hasOtherTriggers: false, otherTriggerCount: 0 };
  }
  const firstEffect = triggers[0]?.effect?.[0];
  if (firstEffect && firstEffect.type === 'triggerlua') {
    return { isLua: true, code: String(firstEffect.code ?? ''), hasOtherTriggers: false, otherTriggerCount: 0 };
  }
  return { isLua: false, code: '', hasOtherTriggers: true, otherTriggerCount: triggers.length };
}

/**
 * Builds the canonical RisuAI Lua triggerscript array expected by TriggerList.svelte.
 */
function buildLuaTriggers(code) {
  return [
    {
      comment: '',
      type: 'start',
      conditions: [],
      effect: [
        {
          type: 'triggerlua',
          code: String(code ?? ''),
        },
      ],
    },
  ];
}

function buildLuaDestructiveWarning(otherTriggerCount) {
  const countText = otherTriggerCount > 0 ? `${otherTriggerCount}개의 ` : '';
  return (
    `⚠️ 기존 V1/V2 트리거(${countText}항목)가 설정되어 있습니다. ` +
    'Lua 트리거를 적용하면 기존 트리거와 병합되지 않고 모두 삭제된 뒤 새 Lua 스크립트로 통째로 대체됩니다. ' +
    '(적용 직후 되돌리기로 기존 트리거를 복구할 수 있습니다.)'
  );
}

const LORE_FOLDER_PREFIX = '\uf000folder:';
const MAX_LORE_SUMMARY_ITEMS = 120;

/**
 * Ensures a lorebook folder key uses RisuAI's canonical `\uf000folder:<id>` format.
 * Repairs literal double-escaped `\\uf000folder:...`, stripped `folder:...`, bare IDs, or empty keys.
 */
function canonicalizeFolderKey(rawKey) {
  const s = String(rawKey ?? '').trim();
  if (!s) return LORE_FOLDER_PREFIX + makeUuid();
  if (s.startsWith(LORE_FOLDER_PREFIX)) {
    const suffix = s.slice(LORE_FOLDER_PREFIX.length).trim();
    return LORE_FOLDER_PREFIX + (suffix || makeUuid());
  }
  const literalEscaped = s.match(/^\\+u[fF]000folder:(.*)$/);
  if (literalEscaped) {
    const suffix = literalEscaped[1].trim();
    return LORE_FOLDER_PREFIX + (suffix || makeUuid());
  }
  const barePrefix = s.match(/^folder:(.*)$/i);
  if (barePrefix) {
    const suffix = barePrefix[1].trim();
    return LORE_FOLDER_PREFIX + (suffix || makeUuid());
  }
  return LORE_FOLDER_PREFIX + s;
}

function getReachableFolderKeys(list) {
  if (!Array.isArray(list)) return new Set();
  const folderByKey = new Map();
  for (const e of list) {
    if (e && e.mode === 'folder' && typeof e.key === 'string' && e.key.length > 0) {
      folderByKey.set(e.key, e);
    }
  }
  const reachable = new Set();
  for (const [key, folder] of folderByKey.entries()) {
    const seen = new Set([key]);
    let cur = folder;
    let ok = true;
    while (cur && cur.folder) {
      if (seen.has(cur.folder) || !folderByKey.has(cur.folder)) {
        ok = false;
        break;
      }
      seen.add(cur.folder);
      cur = folderByKey.get(cur.folder);
    }
    if (ok) reachable.add(key);
  }
  return reachable;
}

/**
 * Returns indices of lorebook entries whose `folder` property points to a missing/unreachable folder key.
 * In RisuAI's LoreBookList.svelte (`(!showFolder && !item.folder) || (showFolder === item.folder)`),
 * these entries remain in DB but disappear from both the root list and every folder view.
 */
function findOrphanedLorebooks(list) {
  if (!Array.isArray(list)) return [];
  const reachable = getReachableFolderKeys(list);
  const orphaned = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    if (e.folder && !reachable.has(e.folder)) {
      orphaned.push(i);
    }
  }
  return orphaned;
}

function buildFolderNameMap(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const e of list) {
    if (e && e.mode === 'folder' && typeof e.key === 'string' && e.key.length > 0) {
      map.set(e.key, String(e.comment || '').trim() || '(무제 폴더)');
    }
  }
  return map;
}

function formatFolderDisplay(val, folderNameMap) {
  if (val === undefined || val === null || val === '') return '(최상위)';
  const str = String(val);
  if (folderNameMap && folderNameMap.has(str)) {
    return `📁 ${folderNameMap.get(str)}`;
  }
  return `⚠️ 알 수 없는 폴더 (${str.replace(/\uf000/g, '')})`;
}

function computeLoreMetaChanges(beforeObj, afterObj, list, skipKey = null) {
  const folderNameMap = buildFolderNameMap(list);
  const raw = computeMetaChanges(beforeObj, afterObj, LORE_META_SPECS, skipKey);
  return raw.map(ch => {
    if (ch.key === 'folder') {
      return {
        ...ch,
        before: formatFolderDisplay(beforeObj?.folder, folderNameMap),
        after: formatFolderDisplay(afterObj?.folder, folderNameMap),
      };
    }
    return ch;
  });
}

/**
 * Resolves a folder reference (`folderIndex`, `folder` key/canonical key/name, or `folderName`)
 * against the real `mode === 'folder'` entries in `list`, blocking writes to nonexistent folder keys.
 * @param {any[]} list
 * @param {{ folder?: any, folderName?: any, folderIndex?: any }} [ref]
 */
function resolveFolderRef(list, { folder = undefined, folderName = undefined, folderIndex = undefined } = {}) {
  const folders = [];
  if (Array.isArray(list)) {
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e && e.mode === 'folder' && typeof e.key === 'string' && e.key.length > 0) {
        folders.push({
          index: i,
          entry: e,
          key: e.key,
          name: String(e.comment || '').trim(),
        });
      }
    }
  }

  const hasFolderIndex = folderIndex !== undefined && folderIndex !== null;
  const hasFolderName = typeof folderName === 'string' && folderName.trim().length > 0;

  if ((folder === '' || folder === null) && !hasFolderName && !hasFolderIndex) {
    return { ok: true, folderKey: '', folderName: '', folderIndex: null, isRoot: true };
  }

  if (hasFolderIndex) {
    if (!Number.isInteger(folderIndex) || folderIndex < 0 || !Array.isArray(list) || !list[folderIndex]) {
      return { ok: false, error: `폴더 인덱스(#${Number(folderIndex) + 1})를 찾을 수 없습니다.` };
    }
    const targetEntry = list[folderIndex];
    if (targetEntry.mode !== 'folder' || typeof targetEntry.key !== 'string' || !targetEntry.key.length) {
      return { ok: false, error: `항목 #${folderIndex + 1}은(는) 유효한 로어북 폴더가 아닙니다.` };
    }
    return {
      ok: true,
      folderKey: targetEntry.key,
      folderName: String(targetEntry.comment || '').trim() || '(무제 폴더)',
      folderIndex,
      isRoot: false,
    };
  }

  const findByName = (rawName) => {
    const norm = String(rawName || '').trim().toLowerCase();
    if (!norm) return null;
    const matches = folders.filter(f => f.name.toLowerCase() === norm);
    if (matches.length === 1) {
      return {
        ok: true,
        folderKey: matches[0].key,
        folderName: matches[0].name || '(무제 폴더)',
        folderIndex: matches[0].index,
        isRoot: false,
      };
    }
    if (matches.length > 1) {
      const idxList = matches.map(m => `#${m.index + 1}`).join(', ');
      return {
        ok: false,
        ambiguous: true,
        error: `이름이 "${rawName}"인 폴더가 ${matches.length}개(${idxList}) 있어 대상 폴더를 특정할 수 없습니다. folderIndex를 지정해 주세요.`,
      };
    }
    return null;
  };

  if (folder !== undefined && folder !== null && String(folder).trim() !== '') {
    const raw = String(folder).trim();
    const exact = folders.find(f => f.key === raw);
    if (exact) {
      return {
        ok: true,
        folderKey: exact.key,
        folderName: exact.name || '(무제 폴더)',
        folderIndex: exact.index,
        isRoot: false,
      };
    }
    const canon = canonicalizeFolderKey(raw);
    const byCanon = folders.find(f => f.key === canon);
    if (byCanon) {
      return {
        ok: true,
        folderKey: byCanon.key,
        folderName: byCanon.name || '(무제 폴더)',
        folderIndex: byCanon.index,
        isRoot: false,
      };
    }
    const byName = findByName(raw);
    if (byName) return byName;
  }

  if (hasFolderName) {
    const rawName = folderName.trim();
    const exact = folders.find(f => f.key === rawName);
    if (exact) {
      return {
        ok: true,
        folderKey: exact.key,
        folderName: exact.name || '(무제 폴더)',
        folderIndex: exact.index,
        isRoot: false,
      };
    }
    const byName = findByName(rawName);
    if (byName) return byName;
  }

  const requested = String(folderName ?? folder ?? '').trim().replace(/\uf000/g, '');
  const existingHint = folders.length > 0
    ? ` (현재 폴더: ${folders.slice(0, 12).map(f => `"${f.name || '무제'}"(#${f.index + 1})`).join(', ')})`
    : ' (현재 생성된 폴더가 없습니다)';
  return {
    ok: false,
    notFound: true,
    error: `대상 폴더("${requested}")를 찾을 수 없습니다. 존재하지 않는 폴더 키를 지정하면 로어북이 화면에서 숨겨지므로 차단되었습니다. 폴더 생성과 이동을 함께 하려면 organize_lorebook 액션을 사용해 주세요.${existingHint}`,
  };
}

/**
 * Summarizes a lorebook array for both UI pickers and LLM context.
 * Always includes EVERY `mode === 'folder'` entry regardless of list position, plus up to `maxItems`
 * regular entries, with human-readable `folderName` instead of raw `\uf000folder:` keys.
 */
function summarizeLoreList(list, maxItems = MAX_LORE_SUMMARY_ITEMS) {
  if (!Array.isArray(list)) {
    return { loreSummary: [], foldersSummary: [], orphanedLoreIndices: [], orphanedLoreCount: 0 };
  }

  const folderNameByKey = buildFolderNameMap(list);
  const childCountByKey = new Map();
  const orphanedLoreIndices = findOrphanedLorebooks(list);
  const orphanedSet = new Set(orphanedLoreIndices);

  for (const e of list) {
    if (e && e.folder && folderNameByKey.has(e.folder)) {
      childCountByKey.set(e.folder, (childCountByKey.get(e.folder) || 0) + 1);
    }
  }

  const foldersSummary = [];
  const selectedIndices = new Set();
  let regularCount = 0;

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    if (e.mode === 'folder') {
      selectedIndices.add(i);
      if (typeof e.key === 'string' && e.key.length > 0) {
        foldersSummary.push({
          index: i,
          name: String(e.comment || '').trim() || '(무제 폴더)',
          childCount: childCountByKey.get(e.key) || 0,
        });
      }
    } else if (regularCount < maxItems) {
      selectedIndices.add(i);
      regularCount++;
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b);
  const loreSummary = ordered.map(i => {
    const e = list[i];
    const isFolder = e.mode === 'folder';
    const item = {
      index: i,
      comment: e.comment || '',
      key: isFolder ? '' : (e.key || ''),
      alwaysActive: Boolean(e.alwaysActive),
      insertorder: e.insertorder ?? 100,
      mode: e.mode || 'normal',
    };
    if (e.folder) {
      if (folderNameByKey.has(e.folder)) {
        item.folderName = folderNameByKey.get(e.folder);
      } else if (orphanedSet.has(i)) {
        item.orphaned = true;
      }
    }
    return item;
  });

  return {
    loreSummary,
    foldersSummary,
    orphanedLoreIndices,
    orphanedLoreCount: orphanedLoreIndices.length,
  };
}

function resolveLorebookFolderProposal(list, proposal, existingEntry = null) {
  const hasFolderSpec =
    proposal.folder !== undefined ||
    proposal.folderName !== undefined ||
    proposal.folderIndex !== undefined;
  const nextMode =
    proposal.mode && ['normal', 'constant', 'multiple', 'child', 'folder'].includes(proposal.mode)
      ? proposal.mode
      : (existingEntry?.mode || 'normal');

  if (nextMode === 'folder') {
    const wantsNested =
      (proposal.folder !== undefined && proposal.folder !== null && String(proposal.folder).trim() !== '') ||
      (typeof proposal.folderName === 'string' && proposal.folderName.trim() !== '') ||
      (proposal.folderIndex !== undefined && proposal.folderIndex !== null);
    if (wantsNested) {
      return { ok: false, error: '폴더 항목은 다른 폴더 안으로 중첩할 수 없습니다.' };
    }
    return { ok: true, resolvedFolder: undefined };
  }

  if (!hasFolderSpec) {
    return { ok: true, resolvedFolder: undefined };
  }

  const ref = resolveFolderRef(list, {
    folder: proposal.folder,
    folderName: proposal.folderName,
    folderIndex: proposal.folderIndex,
  });
  if (!ref.ok) return { ok: false, error: ref.error };
  return {
    ok: true,
    resolvedFolder: ref.isRoot ? '' : ref.folderKey,
    folderName: ref.folderName,
    folderIndex: ref.folderIndex,
  };
}

function planOrganizeLorebook(list, proposal) {
  if (!Array.isArray(list)) {
    return { ok: false, error: '대상 로어북 목록을 읽을 수 없습니다.' };
  }
  if (!Array.isArray(proposal.loreIndices) || proposal.loreIndices.length === 0) {
    return { ok: false, error: '이동할 로어북 인덱스(loreIndices)를 1개 이상 지정해야 합니다.' };
  }

  const uniqueIndices = [];
  const seen = new Set();
  for (const rawIdx of proposal.loreIndices) {
    if (!Number.isInteger(rawIdx) || rawIdx < 0 || rawIdx >= list.length) {
      return { ok: false, error: `유효하지 않은 로어북 인덱스(#${Number(rawIdx) + 1})가 포함되어 있습니다. (전체 ${list.length}개)` };
    }
    if (!seen.has(rawIdx)) {
      seen.add(rawIdx);
      uniqueIndices.push(rawIdx);
    }
  }

  const isRoot =
    proposal.moveToRoot === true ||
    ((proposal.folder === '' || proposal.folder === null) &&
      proposal.folderName === undefined &&
      proposal.folderIndex === undefined);

  let willCreateFolder = false;
  let newFolderName = '';
  let folderKey = '';
  let folderLabel = '(최상위)';
  let folderIndex = null;

  if (!isRoot) {
    const ref = resolveFolderRef(list, {
      folder: proposal.folder,
      folderName: proposal.folderName,
      folderIndex: proposal.folderIndex,
    });
    if (ref.ok && !ref.isRoot) {
      folderKey = ref.folderKey;
      folderLabel = ref.folderName || '(무제 폴더)';
      folderIndex = ref.folderIndex;
    } else if (
      ref.notFound &&
      proposal.createFolderIfMissing !== false &&
      proposal.folderIndex === undefined
    ) {
      const explicitName = typeof proposal.folderName === 'string' ? proposal.folderName.trim() : '';
      const rawFolder = typeof proposal.folder === 'string' ? proposal.folder.trim() : '';
      const rawLooksLikeKey = /^(\uf000|\\+u[fF]000)?folder:/i.test(rawFolder);
      newFolderName = explicitName || (!rawLooksLikeKey ? rawFolder : '');
      if (!newFolderName) {
        return { ok: false, error: '새로 만들 폴더 이름(folderName)이 필요합니다.' };
      }
      willCreateFolder = true;
      folderLabel = newFolderName;
    } else {
      return { ok: false, error: ref.error };
    }
  }

  const movableIndices = [];
  const skippedFolderIndices = [];
  for (const idx of uniqueIndices) {
    const entry = list[idx];
    if (!isRoot && entry?.mode === 'folder') {
      skippedFolderIndices.push(idx);
    } else {
      movableIndices.push(idx);
    }
  }

  if (movableIndices.length === 0) {
    return { ok: false, error: '이동할 일반 로어북 항목이 없습니다. 폴더 자체는 다른 폴더 안으로 넣을 수 없습니다.' };
  }

  const folderNameMap = buildFolderNameMap(list);
  const destDisplay = isRoot ? '(최상위)' : `📁 ${folderLabel}`;

  const beforeLines = movableIndices.map(idx => {
    const e = list[idx];
    const title = String(e?.comment || e?.key || '(무제)').trim();
    const curLoc = formatFolderDisplay(e?.folder, folderNameMap);
    return `#${idx + 1} ${title}  [${curLoc}]`;
  });

  const afterLines = [];
  if (willCreateFolder) {
    afterLines.push(`📁 새 폴더 생성: "${newFolderName}"`);
  }
  for (const idx of movableIndices) {
    const e = list[idx];
    const title = String(e?.comment || e?.key || '(무제)').trim();
    afterLines.push(`#${idx + 1} ${title}  [${destDisplay}]`);
  }

  const metaChanges = [
    {
      key: 'folder',
      label: '대상 폴더',
      before: willCreateFolder ? '(신규 폴더 생성)' : (isRoot ? '(기존 위치)' : `📁 ${folderLabel} (#${folderIndex + 1})`),
      after: destDisplay,
    },
    {
      key: 'count',
      label: '이동 항목 수',
      before: `${movableIndices.length}개`,
      after: `${movableIndices.length}개`,
    },
  ];

  const warning = skippedFolderIndices.length > 0
    ? `⚠️ 폴더 항목(${skippedFolderIndices.map(i => `#${i + 1} "${list[i]?.comment || '무제'}"`).join(', ')})은 중첩할 수 없어 이동 대상에서 제외되었습니다.`
    : null;

  return {
    ok: true,
    isRoot,
    willCreateFolder,
    newFolderName,
    folderKey,
    folderLabel,
    folderIndex,
    movableIndices,
    skippedFolderIndices,
    before: beforeLines.join('\n'),
    after: afterLines.join('\n'),
    metaChanges,
    warning,
  };
}

function normalizeLorebookEntry(input, existing = null) {
  const base = existing ? clone(existing) : {
    key: '',
    secondkey: '',
    insertorder: 100,
    comment: 'New Lore',
    content: '',
    mode: 'normal',
    alwaysActive: false,
    selective: false,
    useRegex: false,
  };
  if (input.comment !== undefined) base.comment = String(input.comment);
  if (input.key !== undefined) base.key = String(input.key);
  if (input.secondkey !== undefined) base.secondkey = String(input.secondkey);
  if (input.content !== undefined) base.content = String(input.content);
  if (input.insertorder !== undefined && Number.isFinite(Number(input.insertorder))) {
    base.insertorder = Number(input.insertorder);
  }
  if (input.alwaysActive !== undefined) base.alwaysActive = Boolean(input.alwaysActive);
  if (input.selective !== undefined) base.selective = Boolean(input.selective);
  if (input.useRegex !== undefined) base.useRegex = Boolean(input.useRegex);
  if (input.activationPercent !== undefined && Number.isFinite(Number(input.activationPercent))) {
    base.activationPercent = Math.max(0, Math.min(100, Number(input.activationPercent)));
  }
  if (input.mode && ['normal', 'constant', 'multiple', 'child', 'folder'].includes(input.mode)) {
    base.mode = input.mode;
  }
  if (input.folder !== undefined) {
    if (input.folder === '' || input.folder === null) {
      delete base.folder;
    } else {
      base.folder = String(input.folder);
    }
  }
  if (base.mode === 'folder') {
    if (existing?.mode === 'folder' && existing.key && (!input.key || !String(input.key).trim())) {
      base.key = canonicalizeFolderKey(existing.key);
    } else {
      base.key = canonicalizeFolderKey(base.key);
    }
    base.content = '';
    base.secondkey = '';
    base.selective = false;
    delete base.folder;
  }
  return base;
}

function normalizeRegexEntry(input, existing = null) {
  const validTypes = ['editinput', 'editoutput', 'editprocess', 'editdisplay'];
  const base = existing ? clone(existing) : {
    comment: 'New Regex',
    in: '',
    out: '',
    type: 'editdisplay',
    flag: 'g',
    ableFlag: false,
  };
  if (input.comment !== undefined) base.comment = String(input.comment);
  if (input.in !== undefined) base.in = String(input.in);
  if (input.out !== undefined) base.out = String(input.out);
  if (input.type !== undefined && validTypes.includes(input.type)) base.type = input.type;
  if (input.flag !== undefined) base.flag = String(input.flag);
  if (input.ableFlag !== undefined) base.ableFlag = Boolean(input.ableFlag);
  return base;
}

function isMissingMethodError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('not found') || msg.includes('not a function') || msg.includes('undefined');
}

const GENERIC_ITEM_TITLES = new Set(['unnamed lore', 'unnamed folder', 'unnamed script', '']);

function normalizeMatchText(str) {
  return String(str || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

function expectedLoreDisplayTitle(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.mode === 'folder') {
    return String(entry.comment || '').trim() || 'Unnamed Folder';
  }
  return String(entry.comment || '').trim() || String(entry.key || '').trim() || 'Unnamed Lore';
}

function expectedRegexDisplayTitle(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.comment || '').trim() || 'Unnamed Script';
}

function scorePreviewMatch(candidateText, normPreview) {
  if (!normPreview || normPreview.length < 4) return 0;
  const normCandidate = normalizeMatchText(candidateText);
  if (!normCandidate) return 0;
  if (normCandidate === normPreview) return 1500;
  if (normCandidate.startsWith(normPreview)) return 1000;
  if (normCandidate.length >= 4 && normPreview.startsWith(normCandidate)) return 900;
  if (normPreview.length >= 12 && normCandidate.includes(normPreview)) return 600;
  return 0;
}

/**
 * Resolves the index of the currently edited module in `db.modules`.
 * Priority:
 *  1. Explicit `target.moduleIndex` (manual user selection or pinned proposal)
 *  2. DOM fingerprint matching via `target.moduleDomHints` (lorebook/regex titles, expanded text preview, assets)
 *  3. Last matched module ID (`preferredModuleId`) when switching tabs inside the same module
 *  4. Fallback to 0 (first installed module)
 */
function resolveModuleIndex(modules, target, preferredModuleId = null) {
  if (!Array.isArray(modules) || modules.length === 0) return { index: null, matchedBy: 'none' };

  if (target?.moduleIndex !== undefined && target?.moduleIndex !== null) {
    if (Number.isInteger(target.moduleIndex) && target.moduleIndex >= 0 && target.moduleIndex < modules.length) {
      return { index: target.moduleIndex, matchedBy: 'explicit' };
    }
    return { index: null, matchedBy: 'out_of_range' };
  }

  const hints = target?.moduleDomHints;
  if (hints && typeof hints === 'object') {
    const tab = hints.tab || (
      target.targetKind === 'module_lorebook' ? 'lorebook' :
      target.targetKind === 'module_regex' ? 'regex' :
      target.targetKind === 'module_lua' ? 'trigger' : null
    );
    const items = Array.isArray(hints.items) ? hints.items : [];
    const totalIdxCount = Number.isInteger(hints.totalIdxCount) ? hints.totalIdxCount : 0;
    const rawPreview = String(hints.textPreview || target?.liveTextPreview || '');
    const normPreview = normalizeMatchText(rawPreview).slice(0, 240);
    const openIdx = Number.isInteger(target?.loreIndex)
      ? target.loreIndex
      : Number.isInteger(target?.regexIndex)
        ? target.regexIndex
        : (Number.isInteger(hints.openIdx) ? hints.openIdx : null);
    const assetNames = Array.isArray(hints.assetNames) ? hints.assetNames : [];

    let bestIdx = -1;
    let bestScore = 0;
    let tiedWithBest = false;

    for (let i = 0; i < modules.length; i++) {
      const m = modules[i];
      if (!m || typeof m !== 'object') continue;
      let score = 0;

      if (tab === 'lorebook' || (tab === null && target.targetKind === 'module_lorebook')) {
        const list = Array.isArray(m.lorebook) ? m.lorebook : [];
        if (totalIdxCount > 0) {
          if (list.length === 0) score -= 20;
          else if (list.length === totalIdxCount) score += 10;
        }
        const allTitleSet = new Set(list.map(e => normalizeMatchText(expectedLoreDisplayTitle(e)).toLowerCase()));
        for (const item of items) {
          const normTitle = normalizeMatchText(item.title).toLowerCase();
          const isGeneric = GENERIC_ITEM_TITLES.has(normTitle);
          const atIdx = list[item.idx];
          if (atIdx) {
            const expected = normalizeMatchText(expectedLoreDisplayTitle(atIdx)).toLowerCase();
            if (expected === normTitle) {
              score += isGeneric ? 2 : 30;
              continue;
            }
          }
          if (!isGeneric && allTitleSet.has(normTitle)) {
            score += 8;
          }
        }
        if (normPreview.length >= 4) {
          if (openIdx !== null && list[openIdx]) {
            const openHit = scorePreviewMatch(list[openIdx].content, normPreview);
            if (openHit > 0) score += openHit;
          } else {
            let maxHit = 0;
            for (const e of list) {
              const hit = scorePreviewMatch(e?.content, normPreview);
              if (hit > maxHit) maxHit = hit;
            }
            score += maxHit;
          }
        }
      } else if (tab === 'regex' || (tab === null && target.targetKind === 'module_regex')) {
        const list = Array.isArray(m.regex) ? m.regex : [];
        if (totalIdxCount > 0) {
          if (list.length === 0) score -= 20;
          else if (list.length === totalIdxCount) score += 10;
        }
        const allTitleSet = new Set(list.map(e => normalizeMatchText(expectedRegexDisplayTitle(e)).toLowerCase()));
        for (const item of items) {
          const normTitle = normalizeMatchText(item.title).toLowerCase();
          const isGeneric = GENERIC_ITEM_TITLES.has(normTitle);
          const atIdx = list[item.idx];
          if (atIdx) {
            const expected = normalizeMatchText(expectedRegexDisplayTitle(atIdx)).toLowerCase();
            if (expected === normTitle) {
              score += isGeneric ? 2 : 30;
              continue;
            }
          }
          if (!isGeneric && allTitleSet.has(normTitle)) {
            score += 8;
          }
        }
        if (normPreview.length >= 4) {
          if (target.targetKind === 'module_field' && target.fieldKey === 'backgroundEmbedding') {
            score += scorePreviewMatch(m.backgroundEmbedding, normPreview);
          } else if (openIdx !== null && list[openIdx]) {
            score += scorePreviewMatch(list[openIdx].out, normPreview);
          } else {
            const bgHit = scorePreviewMatch(m.backgroundEmbedding, normPreview);
            let maxRegexHit = 0;
            for (const e of list) {
              const hit = scorePreviewMatch(e?.out, normPreview);
              if (hit > maxRegexHit) maxRegexHit = hit;
            }
            score += Math.max(bgHit, maxRegexHit);
          }
        }
      } else if (tab === 'trigger' || target.targetKind === 'module_lua') {
        if (normPreview.length >= 4) {
          const lua = extractLuaFromTriggers(m.trigger);
          score += scorePreviewMatch(lua.code, normPreview);
        }
      } else if (tab === 'assets' && assetNames.length > 0) {
        const modAssets = Array.isArray(m.assets) ? m.assets : [];
        const assetSet = new Set(modAssets.map(a => String(a?.[0] || '').trim()));
        for (const name of assetNames) {
          if (assetSet.has(name)) score += 20;
        }
      } else if (target.targetKind === 'module_field' && normPreview.length >= 4) {
        const fk = target.fieldKey || 'description';
        score += scorePreviewMatch(m[fk], normPreview);
      }

      if (score > 0 && preferredModuleId && m.id === preferredModuleId) {
        score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
        tiedWithBest = false;
      } else if (score === bestScore && score > 0) {
        tiedWithBest = true;
      }
    }

    if (bestIdx !== -1 && bestScore > 0) {
      // Two modules that look identical in the DOM (e.g. a duplicated module) cannot be told apart.
      return { index: bestIdx, matchedBy: tiedWithBest ? 'ambiguous' : 'dom_hints', score: bestScore };
    }
  }

  if (preferredModuleId) {
    const prefIdx = modules.findIndex(m => m && m.id === preferredModuleId);
    if (prefIdx !== -1) {
      return { index: prefIdx, matchedBy: 'preferred' };
    }
  }

  // Nothing identified the module. With a single installed module index 0 is certain;
  // otherwise it is only a guess that callers must not write to.
  return { index: 0, matchedBy: modules.length === 1 ? 'single' : 'fallback' };
}

const MODULE_UNCERTAIN_ERROR =
  '어느 모듈을 편집 중인지 자동으로 확정하지 못했습니다. 상단의 모듈 선택기에서 대상 모듈을 직접 선택한 뒤 다시 요청해 주세요.';

const DB_WRITE_DENIED_ERROR =
  '데이터 저장 권한(dbWrite)이 거부되어 변경 사항을 적용할 수 없습니다. 호스트의 플러그인 권한 설정에서 쓰기 권한을 허용한 뒤 다시 시도해 주세요.';

function isUncertainModuleMatch(matchedBy) {
  return matchedBy === 'fallback' || matchedBy === 'ambiguous';
}

function isPocketRisuDbWriteWaitedError(err) {
  return Boolean(err && /dbWrite permission was just granted/i.test(String(err.message || err)));
}

function isUnsupportedPermissionError(err) {
  if (!err) return false;
  if (isMissingMethodError(err) || err instanceof TypeError) return true;
  return /cannot read propert|undefined.*replace|not a function/i.test(String(err.message || err));
}

function proposalRequiresDbWrite(proposal) {
  if (!proposal || typeof proposal !== 'object') return false;
  switch (proposal.action) {
    case 'set_chat_panel':
    case 'manage_extensions':
    case 'manage_bard_wiki':
    case 'control_dusk':
    case 'upsert_plugin':
      return false;
    case 'register_asset':
      return String(proposal.mode || 'character_asset').trim() !== 'inlay';
    case 'update_theme':
      return proposal.customCSS !== undefined || proposal.guiHTML !== undefined;
    case 'repair_workspace':
      return Boolean(proposal.fixOrphanLore || proposal.fixMissingChatIds || proposal.fixRegexFlags);
    default:
      return true;
  }
}

function recordRequiresDbWrite(record) {
  if (!record || !Array.isArray(record.changes)) return false;
  return record.changes.some(c => {
    const t = c?.entity?.type;
    return t === 'char' || t === 'chat' || t === 'db' || (t === 'host_api' && (c?.entity?.kind === 'risunest_patch' || c?.entity?.kind === 'plugin_v3'));
  });
}

/**
 * Cross-fork safe adapter for RisuAI Plugin API v3.
 * Works with kwaroran/Risuai, PocketRisu, RisuBard, HaejeokRisuai, RisuNest, and RisuAI-Hardened.
 */
function isRisuNestCharacterSummary(item) {
  return Boolean(
    item &&
    typeof item === 'object' &&
    !Number.isInteger(item.index) &&
    !Number.isInteger(item.charIndex) &&
    Number.isInteger(item.configuredIndex)
  );
}

/**
 * Mirrors RisuNest `iterateUnarchivedPinnedCharacterSummaries`: merges active & trashed summaries
 * ordered by `configuredIndex` ascending (active wins ties), drops archived items (which have no
 * readable detail slot in `getCharacterFromIndex`), and assigns sequential 0-based `charIndex`.
 */
function buildRisuNestIndexedCharacters(activeItems = [], trashItems = []) {
  const active = Array.isArray(activeItems) ? activeItems.filter(Boolean) : [];
  const trash = Array.isArray(trashItems) ? trashItems.filter(Boolean) : [];
  const out = [];
  let ai = 0;
  let ti = 0;
  let charIndex = 0;
  while (ai < active.length || ti < trash.length) {
    let pickActive;
    if (ti >= trash.length) {
      pickActive = true;
    } else if (ai >= active.length) {
      pickActive = false;
    } else {
      const aOrd = Number.isInteger(active[ai].configuredIndex) ? active[ai].configuredIndex : Number.MAX_SAFE_INTEGER;
      const tOrd = Number.isInteger(trash[ti].configuredIndex) ? trash[ti].configuredIndex : Number.MAX_SAFE_INTEGER;
      pickActive = aOrd <= tOrd;
    }
    const item = pickActive ? active[ai++] : trash[ti++];
    if (item.archived) continue;
    out.push({ item, charIndex: charIndex++, trashed: !pickActive });
  }
  return out;
}

class HostAdapter {
  constructor(api) {
    this.api = api;
    this.undoStack = [];
    this.maxUndoUnits = 200;
    this.maxUndoBytes = 1_000_000;
    this.onUndoChange = null;
    this.maxContentChars = DEFAULT_MAX_CONTENT_CHARS;
    this._activeGroup = null;
    this._dbWriteVerifiedDepth = 0;
    this._probedFlavor = null;
    this._capabilities = null;
    this._runtimeInfo = null;
    this._lastMatchedModuleId = null;
    this._chatPanelState = null;
    this._duskManifest = null;
    this._pluginWriteInFlight = false;
    this._verifiedOfficialRisuaiPluginMerge = false;
    this.onDuskManifest = null;
    this.dusk = new DuskInteropClient(api, {
      onUnresponsive: () => {
        if (this._duskManifest) {
          this._duskManifest = { ...this._duskManifest, available: false, offlineReason: 'unresponsive' };
        }
        this._setDuskInteropCapability(false);
      },
    });
    this.extensionRuntime = new ExtensionRuntime(api, { adapter: this });
  }

  _setDuskInteropCapability(available) {
    const flag = Boolean(available);
    if (this._capabilities) {
      this._capabilities.duskInterop = flag;
    } else if (this._probedFlavor?.capabilities) {
      this._probedFlavor.capabilities.duskInterop = flag;
    } else if (flag) {
      const syncFlavor = detectHostFlavorSync(this.api);
      this._capabilities = { ...syncFlavor.capabilities, duskInterop: true };
    }
  }

  getCharIdentity(char) {
    return getCharIdentity(char);
  }

  getChatBindingIdentity(chat, chatIndex, char = null) {
    return getChatBindingIdentity(chat, chatIndex, char);
  }

  buildMessagePin(chat, msgIdx) {
    return buildMessagePin(chat, msgIdx);
  }

  verifyMessagePin(chat, msgIdx, pin, actionVerb = '적용', opts = {}) {
    return verifyMessagePin(chat, msgIdx, pin, actionVerb, opts);
  }

  buildMemoryPin(chat, memoryType, summaryIndex = null, opts = {}) {
    return buildMemoryPin(chat, memoryType, summaryIndex, opts);
  }

  verifyMemoryPin(chat, pin, actionVerb = '적용', opts = {}) {
    return verifyMemoryPin(chat, pin, actionVerb, opts);
  }

  buildPinnedModuleOwner(modules, modIdx, ownerPinCache = null) {
    return buildPinnedModuleOwner(modules, modIdx, ownerPinCache);
  }

  selectEffectiveModuleBinding(binding, explicitModIdx = null) {
    return selectEffectiveModuleBinding(binding, explicitModIdx);
  }

  verifyPinnedModuleOwnerAt(modules, modIdx, pin, actionVerb = '적용') {
    return verifyPinnedModuleOwnerAt(modules, modIdx, pin, actionVerb);
  }

  verifyPinnedModuleLuaAt(modules, modIdx, pml, actionVerb = '적용') {
    return verifyPinnedModuleOwnerAt(modules, modIdx, pml, actionVerb);
  }

  hasUndoRecord(undoId) {
    return Boolean(undoId && Array.isArray(this.undoStack) && this.undoStack.some(r => r && r.id === undoId));
  }

  targetChangedError(message) {
    return targetChangedError(message);
  }

  _extractModuleOwnerPin(options = {}, target = null, { hasExplicitProposalMod = false, explicitModIdx = null } = {}) {
    const hb = options?.hostBinding || null;
    if (hb?.pinnedModuleOwner || hb?.pinnedModuleLua) {
      const pin = hb.pinnedModuleOwner || hb.pinnedModuleLua;
      return {
        pin,
        index: Number.isInteger(hb.moduleIndex) ? hb.moduleIndex : (Number.isInteger(pin.moduleIndex) ? pin.moduleIndex : null),
      };
    }
    const reqB = options?.requestBinding || target?.requestBinding || null;
    if (!reqB) return null;
    const rawEffIdx = hasExplicitProposalMod ? explicitModIdx : target?.moduleIndex;
    const effIdx = Number.isInteger(rawEffIdx) && rawEffIdx >= 0 ? rawEffIdx : null;
    const sel = selectEffectiveModuleBinding(reqB, effIdx);
    if (!sel?.ownerPin) return null;
    return { pin: sel.ownerPin, index: sel.index };
  }

  _resolveWriteModuleIndex(modules, proposal, target, options = {}) {
    const hasExplicitProposalMod = Boolean(proposal && Object.hasOwn(proposal, 'moduleIndex') && proposal.moduleIndex !== undefined);
    const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
    if (effMod.hasExplicit && !effMod.valid) {
      if (effMod.raw === null) {
        throw targetChangedError('제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 적용을 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)');
      }
      throw new Error(`대상 모듈 ${formatInvalidModuleIndex(effMod.raw)}을(를) 찾을 수 없습니다. (설치된 모듈 ${modules.length}개)`);
    }
    const reqB = options?.requestBinding || target?.requestBinding || null;
    const hbSel = selectEffectiveModuleBinding(options?.hostBinding || null, null);
    const reqSel = !hbSel
      ? selectEffectiveModuleBindingWithPins(reqB, effMod.index, options?.readItemPins || null, options?.readLorePins || null)
      : null;
    if (reqSel?.conflict) {
      throw targetChangedError('요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 적용을 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.');
    }
    const activeSel = hbSel || reqSel;
    const pinnedId = activeSel?.moduleId || null;
    if (pinnedId) {
      const hits = [];
      for (let i = 0; i < modules.length; i++) {
        if (modules[i] && modules[i].id === pinnedId) hits.push(i);
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        throw targetChangedError(`동일한 ID를 가진 모듈이 중복되어 적용을 중단했습니다. (중복 ${hits.length}건)`);
      }
      throw targetChangedError('대상 모듈이 삭제되었거나 변경되어 적용을 중단했습니다. 다시 요청해 주세요.');
    }
    const ownerPin = activeSel?.ownerPin || null;
    const ownerPinIdx = activeSel?.index ?? null;
    if (activeSel?.legacyMissingOwnerPin) {
      const v = verifyPinnedModuleOwnerAt(modules, ownerPinIdx, ownerPin, '적용');
      if (!v.ok) throw targetChangedError(v.error);
    }
    if (hasExplicitProposalMod) {
      if (!Number.isInteger(proposal.moduleIndex) || proposal.moduleIndex < 0 || !modules[proposal.moduleIndex]) {
        throw new Error(`대상 모듈 #${Number(proposal.moduleIndex) + 1}을(를) 찾을 수 없습니다. (설치된 모듈 ${modules.length}개)`);
      }
      const modIdx = proposal.moduleIndex;
      if (ownerPin) {
        const v = verifyPinnedModuleOwnerAt(modules, modIdx, ownerPin, '적용');
        if (!v.ok) throw targetChangedError(v.error);
      }
      return modIdx;
    }
    if (ownerPin && Number.isInteger(ownerPinIdx)) {
      const modIdx = ownerPinIdx;
      const v = verifyPinnedModuleOwnerAt(modules, modIdx, ownerPin, '적용');
      if (!v.ok) throw targetChangedError(v.error);
      return modIdx;
    }
    if (effMod.hasExplicit && effMod.valid) {
      if (!modules[effMod.index]) {
        throw new Error(`대상 모듈 #${Number(effMod.index) + 1}을(를) 찾을 수 없습니다. (설치된 모듈 ${modules.length}개)`);
      }
      return effMod.index;
    }
    const res = resolveModuleIndex(modules, target, this._lastMatchedModuleId);
    if (isUncertainModuleMatch(res.matchedBy)) {
      throw new Error(MODULE_UNCERTAIN_ERROR);
    }
    if (res.matchedBy === 'out_of_range' || !Number.isInteger(res.index) || !modules[res.index]) {
      throw new Error('대상 모듈을 찾을 수 없습니다.');
    }
    if (ownerPin) {
      const v = verifyPinnedModuleOwnerAt(modules, res.index, ownerPin, '적용');
      if (!v.ok) throw targetChangedError(v.error);
    }
    return res.index;
  }

  /**
   * Probes the real host flavor and API capability matrix safely (working around RisuAI
   * Plugin v3's catch-all `window.risuai` Proxy via `getRuntimeInfo()` + `<title>`).
   */
  async probeHostFlavor(rootDoc = null) {
    if (this._probedFlavor) return this._probedFlavor;
    const probed = await probeHostCapabilities(this.api, rootDoc);
    this._probedFlavor = probed;
    this._capabilities = probed.capabilities;
    this._runtimeInfo = probed.runtime;
    this._duskManifest = probed.duskManifest || null;
    return this._probedFlavor;
  }

  async startDuskIpc() {
    if (!this._probedFlavor) await this.probeHostFlavor().catch(() => {});
    return ensureRisuNestDuskIpc(this.api, this._runtimeInfo, {
      clientId: this.dusk.clientId,
      onManifest: async () => {
        const manifest = await this.refreshDuskCapability();
        this.onDuskManifest?.(manifest);
      },
    });
  }

  stopDuskIpc() {
    this.onDuskManifest = null;
    return stopRisuNestDuskIpc(this.api);
  }

  /**
   * Re-checks `da_interop:dusk` in `pluginStorage` dynamically (handles Dusk Atelier starting
   * after RisuHelper, turning off/uninstalling, or toggling long-term memory / custom addons).
   * @param {{ forceProbe?: boolean, verifyLiveness?: boolean, allowUnverifiedPing?: boolean, timeoutMs?: number }} [options]
   */
  async refreshDuskCapability({ forceProbe = false, verifyLiveness = false, allowUnverifiedPing = false, timeoutMs = undefined } = {}) {
    const manifest = verifyLiveness
      ? (await this.dusk.probeLiveness({ force: forceProbe, allowUnverifiedPing, timeoutMs })).manifest
      : await this.dusk.getManifest({ force: forceProbe });
    this._duskManifest = manifest;
    this._setDuskInteropCapability(Boolean(manifest?.available));
    return manifest;
  }

  getDuskManifest() {
    return this._duskManifest;
  }

  detectHostFlavor() {
    if (this._probedFlavor) return this._probedFlavor;
    return detectHostFlavorSync(this.api);
  }

  getCapabilities() {
    if (this._capabilities) return this._capabilities;
    return this.detectHostFlavor().capabilities;
  }

  hasCapability(cap) {
    return Boolean(this.getCapabilities()?.[cap]);
  }

  getRuntimeInfo() {
    return this._runtimeInfo;
  }

  /**
   * Pre-requests the `dbWrite` permission on hosts that enforce it (upstream RisuAI,
   * PocketRisu v1.18+, RisuNest) BEFORE reading live snapshots and committing writes.
   * Prevents PocketRisu v1.18's stale-write rejection on first Apply and avoids
   * treating a silently skipped `withDbWrite` denial as a fake success.
   */
  async ensureDbWritePermission() {
    if (this._dbWriteVerifiedDepth > 0) return true;
    if (!this.hasCapability('dbWritePermission')) return true;
    if (typeof this.api?.requestPluginPermission !== 'function') return true;
    let granted;
    try {
      granted = await this.api.requestPluginPermission('dbWrite');
    } catch (err) {
      if (isUnsupportedPermissionError(err)) return true;
      throw err;
    }
    if (granted === false) {
      throw new Error(DB_WRITE_DENIED_ERROR);
    }
    return true;
  }

  async _getCharacter() {
    if (typeof this.api.getCharacter === 'function') {
      try {
        return await this.api.getCharacter();
      } catch (err) {
        if (!isMissingMethodError(err) || typeof this.api.getChar !== 'function') throw err;
      }
    }
    if (typeof this.api.getChar === 'function') return await this.api.getChar();
    return null;
  }

  async _setCharacter(char) {
    await this.ensureDbWritePermission();
    if (typeof this.api.setCharacter === 'function') {
      try {
        return await this.api.setCharacter(char);
      } catch (err) {
        if (!isMissingMethodError(err) || typeof this.api.setChar !== 'function') throw err;
      }
    }
    if (typeof this.api.setChar === 'function') return await this.api.setChar(char);
    throw new Error('캐릭터 저장 API를 찾을 수 없습니다.');
  }

  /**
   * Reads any character by index using `getCharacterFromIndex(index)` (present on all 6 hosts),
   * avoiding full `db.characters` reads. Falls back cleanly when absent in older mocks/hosts.
   */
  async _getCharacterAt(charIndex) {
    if (charIndex === null || charIndex === undefined) {
      return await this._getCharacter();
    }
    if (!Number.isInteger(charIndex) || charIndex < 0) return null;

    if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
      try {
        const fetched = await this.api.getCharacterFromIndex(charIndex);
        return fetched ?? null;
      } catch (err) {
        if (!isMissingMethodError(err)) throw err;
      }
    }

    const { charIndex: activeIdx } = await this._getActiveIndices();
    if (Number.isInteger(activeIdx) && activeIdx === charIndex) {
      return await this._getCharacter();
    }
    const db = await this.readDbSubset(['characters']);
    return Array.isArray(db?.characters) ? (db.characters[charIndex] ?? null) : null;
  }

  /**
   * Writes any character by index using `setCharacterToIndex(index, char)` (present on all 6 hosts).
   * Falls back to `_setCharacter` only when `charIndex` matches the active character.
   */
  async _setCharacterAt(charIndex, nextChar) {
    await this.ensureDbWritePermission();
    if (
      Number.isInteger(charIndex) &&
      charIndex >= 0 &&
      this.hasCapability('setCharacterToIndex') &&
      typeof this.api.setCharacterToIndex === 'function'
    ) {
      try {
        return await this.api.setCharacterToIndex(charIndex, nextChar);
      } catch (err) {
        if (!isMissingMethodError(err)) throw err;
      }
    }
    const { charIndex: activeIdx } = await this._getActiveIndices();
    if (Number.isInteger(activeIdx) && activeIdx === charIndex) {
      return await this._setCharacter(nextChar);
    }
    throw new Error('이 호스트는 다른 캐릭터 직접 저장 API(setCharacterToIndex)를 지원하지 않습니다. 해당 캐릭터로 이동한 뒤 다시 시도해 주세요.');
  }

  async _getActiveIndices() {
    let charIndex = null;
    let chatIndex = null;
    if (typeof this.api.getCurrentCharacterIndex === 'function') {
      try { charIndex = await this.api.getCurrentCharacterIndex(); } catch {}
    }
    if (typeof this.api.getCurrentChatIndex === 'function') {
      try { chatIndex = await this.api.getCurrentChatIndex(); } catch {}
    }
    return { charIndex, chatIndex };
  }

  async readActiveCharacter() {
    const char = await this._getCharacter();
    const { charIndex, chatIndex } = await this._getActiveIndices();
    return { char, charIndex, chatIndex };
  }

  /**
   * Reads a specific chat by index (preferring getChatFromIndex for PocketRisu _placeholder safety).
   */
  async _readChatAt(charIndex, chatIndex, fallbackChar = null, { strict = false } = {}) {
    if (
      Number.isInteger(charIndex) &&
      charIndex >= 0 &&
      typeof this.api.getChatFromIndex === 'function'
    ) {
      let hasApi = true;
      let fetched = null;
      try {
        fetched = await this.api.getChatFromIndex(charIndex, chatIndex);
      } catch (err) {
        if (isMissingMethodError(err)) {
          hasApi = false;
        } else if (strict) {
          throw err;
        }
      }
      if (hasApi) {
        if (fetched && !fetched._placeholder) {
          return fetched;
        }
        if (strict) {
          throw targetChangedError('대상 채팅을 확인할 수 없거나(삭제·미로드·재정렬) 변경되어 중단했습니다. 채팅을 확인한 뒤 다시 시도해 주세요.');
        }
      }
    }
    const char = fallbackChar || (await this._getCharacter());
    const fallback = char?.chats?.[chatIndex] ?? null;
    if (fallback?._placeholder) {
      throw new Error('채팅 본문이 아직 서버에서 로드되지 않았습니다(_placeholder). 채팅을 연 뒤 다시 시도해 주세요.');
    }
    return fallback;
  }

  /**
   * Reads active chat via getChatFromIndex first (required by PocketRisu for unopened _placeholder chats),
   * falling back to char.chats[chatPage].
   */
  async readActiveChat() {
    const { char, charIndex, chatIndex } = await this.readActiveCharacter();
    if (!char) return { chat: null, char, charIndex, chatIndex };
    const resolvedChatIdx = Number.isInteger(chatIndex) ? chatIndex : (char.chatPage ?? 0);
    const chat = await this._readChatAt(charIndex, resolvedChatIdx, char);
    return { chat, char, charIndex, chatIndex: resolvedChatIdx };
  }

  /** Summarizes the active chat's scriptstate variables without touching cold-stored chats. */
  async readActiveChatVariables() {
    try {
      const { chat } = await this.readActiveChat();
      if (!chat || isColdStoredChat(chat)) return { variables: [], total: 0, omitted: 0 };
      return summarizeChatVariables(chat);
    } catch {
      return { variables: [], total: 0, omitted: 0 };
    }
  }

  /**
   * Simulates RisuAI CBS (and optional regex) evaluation via `risuai.parseRisuChat` with
   * `runVar: false` so previewing never mutates live chat variables.
   */
  async probeCbsParserBehavior() {
    const unknown = {
      probed: false,
      mode: 'unknown',
      lazyWhen: null,
      msTimestamp: null,
      stripsLineComment: null,
      hostVersion: null,
    };
    if (!this.hasCapability('parseRisuChat') || typeof this.api?.parseRisuChat !== 'function') {
      return unknown;
    }
    const probeTemplate = '{{#when::1}}{{settempvar::_rh_p::L}}{{:else}}{{settempvar::_rh_p::E}}{{/when}}{{tempvar::_rh_p}}|{{date::YYYY::1700000000000}}|{{// _rh_c}}|{{metadata::version}}';
    try {
      const raw = await this.api.parseRisuChat(probeTemplate, {
        messageIndex: -1,
        role: 'char',
        processRegex: false,
        runVar: false,
      });
      if (typeof raw !== 'string') return unknown;
      const m = /^([LE])\|(2023|1970)\|(\{\{\/\/ _rh_c\}\}|)(?:\|(.*))?$/.exec(raw.trim());
      if (!m) return unknown;
      const lazyWhen = m[1] === 'L';
      const msTimestamp = m[2] === '2023';
      const stripsLineComment = m[3] === '';
      const rawVer = typeof m[4] === 'string' ? m[4].trim() : '';
      const hostVersion = rawVer && !rawVer.includes('{{') && /^v?\d+\.\d+\.\d+/i.test(rawVer)
        ? rawVer.replace(/^v/i, '')
        : null;
      const mode = lazyWhen && msTimestamp
        ? 'rapidcbs-panpka'
        : (!lazyWhen && !msTimestamp ? 'legacy-or-compat' : 'mixed');
      return {
        probed: true,
        mode,
        lazyWhen,
        msTimestamp,
        stripsLineComment,
        hostVersion,
      };
    } catch {
      return unknown;
    }
  }

  /**
   * Simulates RisuAI CBS (and optional regex) evaluation via `risuai.parseRisuChat` with
   * `runVar: false` so previewing never mutates live chat variables.
   */
  async simulateRisuChat(text, { processRegex = false, role = 'char', multiPass = false, maxPasses = 5 } = {}) {
    if (!this.hasCapability('parseRisuChat') || typeof this.api?.parseRisuChat !== 'function') {
      return { ok: false, unsupported: true, reason: '이 호스트는 parseRisuChat API를 지원하지 않습니다.' };
    }
    const MAX_SIM_CHARS = 2000;
    const rawInput = String(text ?? '');
    let truncated = rawInput.length > MAX_SIM_CHARS;
    let current = rawInput.slice(0, MAX_SIM_CHARS);
    if (!multiPass) {
      try {
        const output = await this.api.parseRisuChat(current, {
          messageIndex: -1,
          role,
          processRegex: Boolean(processRegex),
          runVar: false,
        });
        let outStr = String(output ?? '');
        if (outStr.length > MAX_SIM_CHARS) {
          outStr = outStr.slice(0, MAX_SIM_CHARS);
          truncated = true;
        }
        return {
          ok: true,
          input: current,
          output: outStr,
          truncated,
          passes: 1,
          stopReason: truncated ? 'limit' : 'single',
        };
      } catch (err) {
        return { ok: false, unsupported: false, reason: err?.message || String(err) };
      }
    }

    const passLimit = Math.max(1, Math.min(5, Number(maxPasses) || 5));
    let passes = 0;
    let stopReason = 'max_passes';
    try {
      while (passes < passLimit) {
        passes++;
        const nextRaw = await this.api.parseRisuChat(current, {
          messageIndex: -1,
          role,
          processRegex: false,
          runVar: false,
        });
        const next = String(nextRaw ?? '');
        if (next.length > MAX_SIM_CHARS) {
          current = next.slice(0, MAX_SIM_CHARS);
          truncated = true;
          stopReason = 'limit';
          break;
        }
        if (next === current) {
          stopReason = 'converged';
          break;
        }
        current = next;
        if (!hasCbsSyntax(current)) {
          stopReason = 'no_cbs';
          break;
        }
      }
      return {
        ok: true,
        input: rawInput.slice(0, MAX_SIM_CHARS),
        output: current,
        truncated,
        passes,
        stopReason: truncated ? 'limit' : stopReason,
      };
    } catch (err) {
      return { ok: false, unsupported: false, reason: err?.message || String(err) };
    }
  }

  /**
   * Reads and sanitizes the newest request log entry from `risuai.getFetchLogs()`.
   * Must ONLY be called when the user explicitly clicks the attach button (never automatically).
   */
  async readLatestFetchLog({ index = 0 } = {}) {
    if (typeof this.api?.getFetchLogs !== 'function') {
      return { ok: false, reason: '이 RisuAI 버전은 요청 로그(getFetchLogs) API를 지원하지 않습니다.' };
    }
    try {
      const logs = await this.api.getFetchLogs();
      if (logs === null || logs === undefined) {
        return { ok: false, permissionDenied: true, reason: '요청 로그 읽기 권한(fetchLogs)이 거부되었습니다.' };
      }
      if (!Array.isArray(logs) || logs.length === 0) {
        return { ok: false, reason: '기록된 최근 요청 로그가 없습니다. RisuAI에서 대화를 한 번 보낸 뒤 다시 시도해 주세요.' };
      }
      const targetIdx = Number.isInteger(index) && logs[index] ? index : 0;
      const sanitized = sanitizeFetchLog(logs[targetIdx]);
      if (!sanitized) {
        return { ok: false, reason: '요청 로그를 해석할 수 없습니다.' };
      }
      return { ok: true, log: sanitized, total: logs.length, index: targetIdx };
    } catch (err) {
      return { ok: false, reason: `요청 로그 조회 실패: ${err?.message || String(err)}` };
    }
  }

  /** Chats of the active character (for naming a migration source) and which one is open. */
  async listActiveChats() {
    const { char, charIndex, chatIndex } = await this.readActiveCharacter();
    if (!char) return { chats: [], activeIndex: null, charIndex, char: null };
    const activeIndex = Number.isInteger(chatIndex) ? chatIndex : (char.chatPage ?? 0);
    return { chats: listChats(char, activeIndex), activeIndex, charIndex, char };
  }

  /**
   * Reads another chat of the active character as reference material for the model: its note,
   * variables, lorebook names and as much of the transcript as fits `budget`. Read-only.
   * @param {number} index
   * @param {{
   *   budget?: number,
   *   requestBinding?: HostBinding | null,
   *   expectedChatId?: string | null,
   *   expectedChatName?: string | null,
   *   expectedChatFingerprint?: Record<string, any> | null,
   * }} [options]
   * @returns {Promise<HostActionResult>}
   */
  async readReferenceChat(index, { budget = undefined, requestBinding = null, expectedChatId = null, expectedChatName = null, expectedChatFingerprint = null } = {}) {
    let char, charIndex, chatIndex;
    if (requestBinding) {
      const bound = await this._requireSameActiveCharacter(requestBinding, '참조 채팅 조회');
      char = bound.char;
      charIndex = bound.charIndex;
      chatIndex = bound.chatIndex;
    } else {
      const active = await this.readActiveCharacter();
      char = active.char;
      charIndex = active.charIndex;
      chatIndex = active.chatIndex;
    }
    if (!char) return { ok: false, reason: '선택된 캐릭터가 없습니다.' };
    const activeIndex = Number.isInteger(chatIndex) ? chatIndex : (char.chatPage ?? 0);
    const chats = listChats(char, activeIndex);
    let resolvedIndex = index;
    if (expectedChatId) {
      resolvedIndex = this._resolvePinnedChatIndex(char.chats, index, expectedChatId, '참조 채팅 조회');
    } else if (expectedChatName) {
      const rawChat = char.chats?.[index];
      const nameMatches = chats.filter(c => c.name === expectedChatName && !c.id);
      if (nameMatches.length > 1) {
        throw targetChangedError('동일한 이름의 ID 없는 참조 채팅이 여러 개 존재해 안전하게 특정할 수 없어 참조 채팅 조회를 중단했습니다.');
      }
      if (!chats[index] || chats[index].id || chats[index].name !== expectedChatName) {
        if (nameMatches.length === 1 && !rawChat?.id) {
          resolvedIndex = nameMatches[0].index;
        } else {
          throw targetChangedError('참조 채팅 목록이 변경되어 참조 채팅 조회를 중단했습니다.');
        }
      }
    }
    const entry = Number.isInteger(resolvedIndex) ? chats[resolvedIndex] : null;
    if (!entry) return { ok: false, reason: `${Number(resolvedIndex) + 1}번 채팅이 없습니다. (이 캐릭터의 채팅 ${chats.length}개)` };
    if (resolvedIndex === activeIndex) {
      if (expectedChatId || expectedChatName) {
        throw targetChangedError('참조 채팅이 현재 활성 채팅과 같아져 참조 채팅 조회를 중단했습니다.');
      }
      return { ok: false, reason: '현재 채팅은 참조 채팅으로 고를 수 없습니다.' };
    }
    try {
      const chat = await this._readChatAt(charIndex, resolvedIndex, char);
      if (!chat) return { ok: false, reason: `${resolvedIndex + 1}번 채팅을 읽지 못했습니다.` };
      if (expectedChatId) {
        if (chat.id !== expectedChatId) {
          throw targetChangedError('참조 채팅 ID가 일치하지 않아 조회를 중단했습니다. (채팅 목록이 변경되었습니다)');
        }
      } else if (expectedChatName || expectedChatFingerprint) {
        if (chat.id) {
          throw targetChangedError('참조 채팅 식별 정보가 변경되어 조회를 중단했습니다.');
        }
        const liveName = String(chat.name ?? '').trim() || `채팅 ${resolvedIndex + 1}`;
        if (expectedChatName && liveName !== expectedChatName) {
          throw targetChangedError('참조 채팅 조회 중 대상 채팅이 변경되어 중단했습니다.');
        }
        if (expectedChatFingerprint && !matchesChatFingerprint(chat, expectedChatFingerprint, resolvedIndex)) {
          throw targetChangedError('ID 없는 참조 채팅의 내용이 조회 시점과 달라져 중단했습니다.');
        }
      }
      if (requestBinding) {
        const afterBound = await this._requireSameActiveCharacter(requestBinding, '참조 채팅 조회');
        if (!expectedChatId && expectedChatName && afterBound?.char) {
          const afterChats = listChats(afterBound.char, Number.isInteger(afterBound.chatIndex) ? afterBound.chatIndex : (afterBound.char.chatPage ?? 0));
          const afterMatches = afterChats.filter(c => c.name === expectedChatName && !c.id);
          if (afterMatches.length !== 1 || afterMatches[0].index !== resolvedIndex) {
            throw targetChangedError('참조 채팅 조회 중 채팅 목록이 변경되어 중단했습니다.');
          }
          const rawAfter = afterBound.char.chats?.[resolvedIndex];
          if (rawAfter && !rawAfter._placeholder && !isColdStoredChat(rawAfter)) {
            const fpNow = buildChatFingerprint(chat, resolvedIndex);
            if (!matchesChatFingerprint(rawAfter, fpNow, resolvedIndex)) {
              throw targetChangedError('참조 채팅 조회 중 대상 채팅 본문이 변경되어 중단했습니다.');
            }
          }
        }
      }
      if (isColdStoredChat(chat)) {
        return {
          ok: false,
          reason: `${resolvedIndex + 1}번 채팅 "${entry.name}"은(는) RisuAI 콜드 스토리지에 보관 중이라 내용을 읽을 수 없습니다. RisuAI에서 그 채팅을 한 번 열어 복원한 뒤, 다시 옮겨 받을 채팅으로 돌아와 시도해 주세요.`,
        };
      }
      const ref = buildReferenceChat(chat, { index: resolvedIndex, budget });
      ref.name = entry.name;
      return { ok: true, chat: ref, id: entry.id, charIndex, ...getCharIdentity(char) };
    } catch (err) {
      if (err?.code === 'TARGET_CHANGED') throw err;
      return { ok: false, reason: err.message };
    }
  }

  /**
   * Resolves the chat an import_chat proposal copies from and plans the copy into the open chat.
   * Once previewed, the source is pinned by chat id (`binding.sourceChatId`): if the chat list
   * changed it is found again by id, and the import stops rather than read a different chat.
   */
  async _planImportChat(proposal, binding = null, opts = {}) {
    let chats;
    let activeIndex;
    let charIndex;
    let char;
    let preloadedCurrent = null;
    if (opts?.resolvedCurrent) {
      ({ chat: preloadedCurrent, char, charIndex, chatIndex: activeIndex } = opts.resolvedCurrent);
      chats = char ? listChats(char, activeIndex) : [];
    } else {
      ({ chats, activeIndex, charIndex, char } = await this.listActiveChats());
    }
    if (!char) throw new Error('선택된 캐릭터가 없습니다.');

    const rawChats = Array.isArray(char.chats) ? char.chats : [];
    let sourceIndex = proposal.sourceChatIndex;
    const hasSourcePin = Boolean(
      binding &&
      (binding.sourceChatId || binding.sourceChatFingerprint || Object.hasOwn(binding, 'sourceChatId'))
    );
    if (binding?.sourceChatId) {
      sourceIndex = this._resolvePinnedChatIndex(rawChats, sourceIndex, binding.sourceChatId, '채팅 이사', '원본 채팅');
    } else if (binding?.sourceChatFingerprint) {
      if (binding.sourceChatExactUniqueAtCapture === false) {
        throw targetChangedError('미리보기 시점부터 동일한 ID 없는 원본 채팅이 여러 개 존재해 안전하게 특정할 수 없어 채팅 이사를 중단했습니다.');
      }
      const atOrig = Number.isInteger(sourceIndex) ? rawChats[sourceIndex] : null;
      if (!atOrig || !atOrig._placeholder) {
        const hits = [];
        for (let ci = 0; ci < rawChats.length; ci++) {
          const c = rawChats[ci];
          if (c && !c.id && !c._placeholder && !isColdStoredChat(c) && matchesChatFingerprint(c, binding.sourceChatFingerprint, ci)) {
            hits.push(ci);
          }
        }
        if (hits.length !== 1) {
          throw targetChangedError('원본 채팅이 변경되었거나 중복되어 채팅 이사를 중단했습니다. 다시 요청해 주세요.');
        }
        sourceIndex = hits[0];
      }
    } else if (binding?.sourceChatName && chats[sourceIndex]?.name !== binding.sourceChatName) {
      throw new Error('원본 채팅을 확인할 수 없습니다. (채팅 목록이 바뀌었습니다) 다시 요청해 주세요.');
    }

    const entry = Number.isInteger(sourceIndex) ? chats[sourceIndex] : null;
    if (!entry) {
      throw new Error(`가져올 ${Number(sourceIndex) + 1}번 채팅이 없습니다. (이 캐릭터의 채팅 ${chats.length}개)`);
    }
    if (sourceIndex === activeIndex) {
      throw new Error('원본으로 지정된 채팅이 현재 채팅입니다. 이사는 다른 채팅에서 현재 채팅으로만 가능합니다. 옮겨 받을 채팅을 연 뒤 다시 요청해 주세요.');
    }

    const source = await this._readChatAt(charIndex, sourceIndex, char);
    if (!source) throw new Error(`${sourceIndex + 1}번 채팅을 읽지 못했습니다.`);
    if (isColdStoredChat(source)) {
      throw new Error(
        `${sourceIndex + 1}번 채팅 "${entry.name}"은(는) RisuAI 콜드 스토리지에 보관 중이라 변수·로어북이 비어 있습니다. ` +
        'RisuAI에서 그 채팅을 한 번 열어 복원한 뒤, 다시 옮겨 받을 채팅으로 돌아와 이사해 주세요.'
      );
    }
    // Verify the live chat returned by `_readChatAt()` still matches the listing entry (blocks previewSwap TOCTOU!)
    if (entry.id) {
      if (source.id !== entry.id) {
        throw targetChangedError('조회 도중 원본 채팅 목록이 변경되어 채팅 이사를 중단했습니다. 다시 요청해 주세요.');
      }
    } else if (source.id) {
      throw targetChangedError('조회 도중 ID 없는 원본 채팅이 다른 채팅으로 교체되어 채팅 이사를 중단했습니다. 다시 요청해 주세요.');
    } else {
      const listedRaw = rawChats[sourceIndex];
      if (listedRaw && !listedRaw._placeholder && !isColdStoredChat(listedRaw)) {
        const listedFp = buildChatFingerprint(listedRaw, sourceIndex);
        if (listedFp && !matchesChatFingerprint(source, listedFp, sourceIndex)) {
          throw targetChangedError('조회 도중 ID 없는 원본 채팅이 변경되어 채팅 이사를 중단했습니다. 다시 요청해 주세요.');
        }
      }
    }
    // Enforce source chat.id uniqueness at BOTH capture/preview and apply time!
    if (source.id) {
      let idHits = 0;
      for (let ci = 0; ci < rawChats.length; ci++) {
        if (rawChats[ci] && rawChats[ci].id === source.id) idHits++;
      }
      if (idHits > 1) {
        throw targetChangedError(`동일한 ID를 가진 원본 채팅이 중복되어 채팅 이사를 중단했습니다. (중복 ${idHits}건)`);
      }
    }
    if (hasSourcePin) {
      if (binding.sourceChatIdUniqueAtCapture === false) {
        throw targetChangedError('미리보기 시점부터 동일한 ID의 원본 채팅이 여러 개 존재해 안전하게 특정할 수 없어 채팅 이사를 중단했습니다.');
      }
      this._verifyPinnedChatIdentity(
        source,
        sourceIndex,
        char,
        {
          chatId: binding.sourceChatId ?? null,
          ...(binding.sourceChatFingerprint ? { chatFingerprint: binding.sourceChatFingerprint } : {}),
          ...(binding.sourceChatExactUniqueAtCapture !== undefined
            ? { chatExactUniqueAtCapture: binding.sourceChatExactUniqueAtCapture }
            : {}),
        },
        '채팅 이사'
      );
    }
    const sourceIdentity = getChatBindingIdentity(source, sourceIndex, char);
    const current = preloadedCurrent || await this._readChatAt(charIndex, activeIndex, char);
    if (!current) throw new Error('활성 채팅을 찾을 수 없습니다.');

    // Persona / module names for the preview. Reading them needs DB access (a host permission
    // prompt), so it only happens when those items are actually being moved; a host that denies
    // it still gets the copy, shown by id.
    const items = Array.isArray(proposal.items) ? proposal.items : [];
    let personas = null;
    let modules = null;
    if (items.includes('persona') && source.bindedPersona) {
      try {
        const p = await this.readPersonas();
        if (!p.permissionDenied) personas = p.personas;
      } catch {}
    }
    if (items.includes('modules') && Array.isArray(source.modules) && source.modules.length > 0) {
      try {
        const m = await this.readModules();
        if (!m.permissionDenied) modules = m.modules;
      } catch {}
    }

    const plan = planChatImport(source, current, {
      items: proposal.items,
      variableKeys: proposal.variableKeys,
      personas,
      modules,
      isGroup: char.type === 'group',
      alternateGreetingCount: Array.isArray(char.alternateGreetings) ? char.alternateGreetings.length : null,
    });
    const resolvedSourceName = chatName(source, sourceIndex);
    return {
      plan,
      current,
      charIndex,
      chatIndex: activeIndex,
      char,
      sourceChat: source,
      personas,
      modules,
      source: {
        index: sourceIndex,
        id: source.id || entry.id || null,
        name: resolvedSourceName,
        ...sourceIdentity,
        ...(source.id ? { chatIdUniqueAtCapture: true } : {}),
      },
      currentName: chatName(current, activeIndex),
    };
  }

  /**
   * Saves a modified chat via setChatToIndex() when supported (required by PocketRisu / RisuNest),
   * falling back to updating char.chats[chatIndex] via _setCharacter() only for the active character.
   */
  async _setChat(charIndex, chatIndex, nextChat, opts = {}) {
    await this.ensureDbWritePermission();
    if (
      typeof this.api.setChatToIndex === 'function' &&
      Number.isInteger(charIndex) &&
      charIndex >= 0
    ) {
      try {
        await this.api.setChatToIndex(charIndex, chatIndex, nextChat);
        return {
          baseChat: opts?.baseChat ?? null,
          committedChat: nextChat,
          ownerChar: opts?.ownerChar ?? null,
          rebasedInFallback: false,
        };
      } catch (err) {
        if (!isMissingMethodError(err)) throw err;
      }
    }
    const { char, charIndex: activeCharIndex } = await this.readActiveCharacter();
    if (Number.isInteger(charIndex) && Number.isInteger(activeCharIndex) && charIndex !== activeCharIndex) {
      throw new Error('다른 캐릭터의 채팅을 저장하려면 setChatToIndex API 지원이 필요합니다.');
    }
    if (
      opts?.expectedCharIdentity &&
      (opts.expectedCharIdentity.charId || opts.expectedCharIdentity.charName !== undefined) &&
      (!char || !isSameCharacter(char, activeCharIndex, { charIndex, ...opts.expectedCharIdentity }))
    ) {
      throw targetChangedError('저장 직전 활성 캐릭터가 변경되어 채팅 저장을 중단했습니다. 다시 시도해 주세요.');
    }
    if (!char || !Array.isArray(char.chats) || !char.chats[chatIndex]) {
      throw new Error('채팅 저장 API(setChatToIndex)를 사용할 수 없습니다.');
    }
    const liveSlotChat = char.chats[chatIndex];
    if (liveSlotChat._placeholder || isColdStoredChat(liveSlotChat)) {
      throw new Error('채팅 본문이 아직 로드되지 않았습니다(_placeholder). setChatToIndex 지원 호스트가 필요합니다.');
    }
    if (opts?.expectedChatBinding) {
      this._verifyPinnedChatIdentity(liveSlotChat, chatIndex, char, opts.expectedChatBinding, '저장', {
        allowAppendedMessages: true,
      });
    }
    let chatForWrite = nextChat;
    if (opts?.verifyLive && typeof opts.verifyLive === 'function') {
      opts.verifyLive(liveSlotChat, char);
    }
    if (opts?.rebaseLive && typeof opts.rebaseLive === 'function') {
      chatForWrite = opts.rebaseLive(liveSlotChat);
    } else if (opts?.baseChat) {
      const forwardOps = diffValues(opts.baseChat, nextChat, [], [], { anchorFrom: 'before' });
      if (forwardOps.length > 0) {
        const rebased = applyOps(liveSlotChat, forwardOps);
        if (!rebased.ok) {
          throw targetChangedError('저장 직전 대상 채팅 내용이 동시에 변경되어 저장을 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.');
        }
        chatForWrite = rebased.value;
      }
    }
    // Preserve untouched structured values (`Map`/`Set` in other chats or untouched fields)
    // instead of running lossy `JSON.parse(JSON.stringify(...))` over the entire character (R26 H3).
    const nextChar = {
      ...char,
      chats: char.chats.map((c, i) => (i === chatIndex ? chatForWrite : c)),
    };
    await this._setCharacter(nextChar);
    return {
      baseChat: liveSlotChat,
      committedChat: chatForWrite,
      ownerChar: nextChar,
      rebasedInFallback: true,
    };
  }

  /**
   * @param {{ includePersona?: boolean }} [options]
   * @returns {Promise<HostBinding | null>}
   */
  async captureActiveRequestBinding({ includePersona = true } = {}) {
    try {
      const { char, charIndex, chatIndex } = await this.readActiveCharacter();
      let selectedPersonaAtRequest = null;
      if (includePersona && typeof this.api?.getDatabase === 'function') {
        try {
          const pRes = await this.readPersonas();
          if (
            pRes &&
            !pRes.permissionDenied &&
            Array.isArray(pRes.personas) &&
            Number.isInteger(pRes.selectedPersona) &&
            pRes.personas[pRes.selectedPersona]
          ) {
            const selP = pRes.personas[pRes.selectedPersona];
            selectedPersonaAtRequest = {
              personaIndex: pRes.selectedPersona,
              personaId: selP.id || null,
              pinnedPersona: buildPinnedPersonaIdentity(selP, pRes.selectedPersona, pRes.personas),
              contentHash: hashTextExact(String(selP.personaPrompt ?? '')),
            };
          }
        } catch {}
      }
      if (!char) {
        return {
          noActiveCharacterAtRequest: true,
          ...(selectedPersonaAtRequest ? { selectedPersonaAtRequest } : {}),
        };
      }
      let chatBind = {};
      try {
        const chatRes = await this.readActiveChat();
        if (chatRes?.chat) {
          chatBind = getChatBindingIdentity(chatRes.chat, chatRes.chatIndex ?? chatIndex ?? 0, char);
        }
      } catch {}
      return {
        charIndex,
        ...(Number.isInteger(chatIndex) ? { chatIndex } : {}),
        ...(Object.hasOwn(chatBind, 'chatId') ? { chatId: chatBind.chatId } : {}),
        ...(chatBind.chatFingerprint ? { chatFingerprint: chatBind.chatFingerprint, chatExactUniqueAtCapture: chatBind.chatExactUniqueAtCapture } : {}),
        ...(selectedPersonaAtRequest ? { selectedPersonaAtRequest } : {}),
        ...getCharIdentity(char),
      };
    } catch {
      return null;
    }
  }

  getProposalBindingScope(proposal, target, requestBinding = null, { forActiveCheck = false } = {}) {
    const action = String(proposal?.action || '');
    const kind = String(target?.targetKind || '');
    const isDirectTextAction = action === 'patch_text' || action === 'replace_text';
    const explicitCharIdx = Number.isInteger(proposal?.targetCharIndex) && proposal.targetCharIndex >= 0
      ? proposal.targetCharIndex
      : (Number.isInteger(target?.targetCharIndex) && target.targetCharIndex >= 0 ? target.targetCharIndex : null);
    const skipCharForActive = forActiveCheck && explicitCharIdx !== null;
    const targetsDifferentChar =
      Boolean(requestBinding?.crossCharacter) ||
      skipCharForActive ||
      (explicitCharIdx !== null && (!Number.isInteger(requestBinding?.charIndex) || explicitCharIdx !== requestBinding.charIndex));
    if (targetsDifferentChar) return 'none';

    const globalActions = new Set([
      'update_config',
      'create_character',
      'create_module',
      'create_persona',
      'update_persona',
      'delete_persona',
      'update_theme',
      'set_chat_panel',
      'repair_workspace',
      'manage_extensions',
      'manage_bard_wiki',
      'control_dusk',
      'upsert_plugin',
    ]);
    if (globalActions.has(action)) return 'none';

    const explicitChatIdx = Number.isInteger(proposal?.targetChatIndex) && proposal.targetChatIndex >= 0
      ? proposal.targetChatIndex
      : (Number.isInteger(target?.targetChatIndex) && target.targetChatIndex >= 0 ? target.targetChatIndex : null);
    const skipChatForActive = forActiveCheck && explicitChatIdx !== null;
    const hasExplicitChat =
      Boolean(requestBinding?.crossChat) ||
      skipChatForActive ||
      (explicitChatIdx !== null && (!Number.isInteger(requestBinding?.chatIndex) || explicitChatIdx !== requestBinding.chatIndex));

    const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
    const modPinApplies = !(effMod.hasExplicit && !effMod.valid) && Boolean(selectEffectiveModuleBinding(requestBinding, effMod.index));

    // Lorebook actions resolve effective scope via _loreScopeOf (so omitted scope on chat_lorebook => 'chat')
    if (
      action === 'create_lorebook' ||
      action === 'update_lorebook' ||
      action === 'organize_lorebook' ||
      action === 'delete_lorebook'
    ) {
      const loreScope = this._loreScopeOf(proposal, target);
      if (loreScope === 'module') return modPinApplies ? 'module' : 'none';
      if (loreScope === 'chat') return hasExplicitChat ? 'character' : 'chat';
      return 'character';
    }

    // Script actions resolve effective scope from proposal.scope or focused module target
    if (action === 'update_lua' || action === 'upsert_regex' || action === 'delete_regex') {
      const scriptScope = proposal?.scope || (kind.startsWith('module_') ? 'module' : 'character');
      if (scriptScope === 'module') {
        return modPinApplies ? 'module' : 'none';
      }
      return 'character';
    }

    if (action === 'register_asset') {
      if (proposal?.mode === 'inlay') return 'none';
      if (proposal?.mode === 'module_asset') return modPinApplies ? 'module' : 'none';
      return 'character';
    }

    // Only treat config/persona/module/general targetKind as non-character scope for direct text edits!
    // Explicit actions like update_field invoked while focused on config/persona still target the active character.
    if (isDirectTextAction) {
      if (kind.startsWith('module_')) {
        return modPinApplies ? 'module' : 'none';
      }
      if (kind === 'config' || kind === 'persona' || kind === 'general' || !kind) return 'none';
      if (kind === 'chat_note' || kind === 'chat_input' || kind === 'chat_message' || kind === 'chat_lorebook') {
        return hasExplicitChat ? 'character' : 'chat';
      }
      return 'character';
    }

    const chatActions = new Set([
      'update_chat_vars',
      'import_chat',
      'manage_chat_messages',
      'update_memory',
      'patch_risunest_conversation',
    ]);
    const isChatScoped =
      chatActions.has(action) ||
      (action === 'update_field' && proposal?.field === AUTHOR_NOTE_FIELD) ||
      proposal?.scope === 'chat';

    if (isChatScoped) {
      return hasExplicitChat ? 'character' : 'chat';
    }
    if (proposal?.scope === 'module') {
      return modPinApplies ? 'module' : 'none';
    }
    return 'character';
  }

  doesHostBindingMatch(expected, actual, scope = 'character', { checkMessageId = false, moduleIndex = null, concreteExpected = false } = {}) {
    if (!expected || typeof expected !== 'object' || scope === 'none') return true;
    if (!actual || typeof actual !== 'object') return true;
    if (scope === 'module') {
      // Distinguish concrete resolved source bindings (e.g. `{ moduleIndex: 1, moduleId: 'A' }`
      // after ID-based relocation) from multi-owner request bindings: concrete source bindings
      // MUST always enforce their captured identity directly rather than dropping it when a stale
      // pre-relocation `moduleIndex` is supplied (R24 H3).
      const reqModIdx = Number.isInteger(moduleIndex) && moduleIndex >= 0 ? moduleIndex : null;
      const useConcrete = Boolean(concreteExpected || !isMultiContextRequestBinding(expected));
      const expSel = useConcrete
        ? selectEffectiveModuleBinding(expected, null)
        : selectEffectiveModuleBinding(expected, reqModIdx);
      if (!expSel) return true;
      if (expSel.legacyMissingOwnerPin) return false;
      if (expSel.moduleId) {
        if (Object.hasOwn(actual, 'moduleId')) return expSel.moduleId === actual.moduleId;
        if (actual.moduleId) return expSel.moduleId === actual.moduleId;
        if (actual.pinnedModuleOwner || actual.pinnedModuleLua) return false;
        return true;
      }
      if (actual.moduleId) return false;
      const actIdx = Number.isInteger(actual.moduleIndex) && actual.moduleIndex >= 0 ? actual.moduleIndex : null;
      if (expSel.index !== null && actIdx !== null && expSel.index !== actIdx) return false;
      const actPin = actual.pinnedModuleOwner || actual.pinnedModuleLua || null;
      if (!isCompleteModuleOwnerPin(expSel.ownerPin)) return false;
      if (!actPin || !isCompleteModuleOwnerPin(actPin)) return false;
      for (const k of REQUIRED_MODULE_OWNER_PIN_FIELDS) {
        if (expSel.ownerPin[k] !== actPin[k]) return false;
      }
      return true;
    }
    if (expected.noActiveCharacterAtRequest && !hasCharacterIdentity(expected)) {
      return !hasCharacterIdentity(actual);
    }
    if (!hasCharacterIdentity(expected) || !hasCharacterIdentity(actual)) return false;
    if (expected.charId && actual.charId) {
      if (expected.charId !== actual.charId) return false;
    } else if (expected.charId && Object.hasOwn(actual, 'charId')) {
      return false;
    } else if (Object.hasOwn(expected, 'charId') && expected.charId === null && actual.charId) {
      return false;
    } else {
      if (Number.isInteger(expected.charIndex) && Number.isInteger(actual.charIndex) && expected.charIndex !== actual.charIndex) {
        return false;
      }
      if (expected.charName != null && actual.charName != null && expected.charName !== actual.charName) {
        return false;
      }
    }
    if (scope === 'chat') {
      if (expected.chatId) {
        if (Object.hasOwn(actual, 'chatId')) {
          if (actual.chatId !== expected.chatId) return false;
        } else if (Number.isInteger(expected.chatIndex) && Number.isInteger(actual.chatIndex) && expected.chatIndex !== actual.chatIndex) {
          return false;
        }
      } else if (Object.hasOwn(expected, 'chatId') && expected.chatId === null && actual.chatId) {
        return false;
      } else {
        if (Number.isInteger(expected.chatIndex) && Number.isInteger(actual.chatIndex) && expected.chatIndex !== actual.chatIndex) {
          return false;
        }
        if (expected.chatFingerprint && actual.chatFingerprint) {
          if (JSON.stringify(expected.chatFingerprint) !== JSON.stringify(actual.chatFingerprint)) {
            return false;
          }
        }
      }
    }
    if (checkMessageId && expected.messageId && actual.messageId !== expected.messageId) {
      return false;
    }
    return true;
  }

  async validateRequestBinding(binding, scope = 'character', actionVerb = '작업', options = {}) {
    if (!binding || typeof binding !== 'object' || scope === 'none') {
      return { ok: true };
    }
    if (scope === 'module') {
      const explicitIdx = Number.isInteger(options?.moduleIndex) && options.moduleIndex >= 0 ? options.moduleIndex : null;
      const sel = selectEffectiveModuleBinding(binding, explicitIdx);
      if (!sel) return { ok: true };
      const { modules, permissionDenied } = await this.readModules();
      if (permissionDenied) return { ok: true };
      if (sel.moduleId) {
        const hits = Array.isArray(modules) ? modules.filter(m => m && m.id === sel.moduleId).length : 0;
        if (hits !== 1) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: hits > 1
              ? `동일한 ID를 가진 모듈이 중복되어 ${actionVerb}을(를) 중단했습니다. (중복 ${hits}건)`
              : `대상 모듈이 변경되거나 삭제되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
          };
        }
        return { ok: true };
      }
      if (sel.ownerPin || sel.legacyMissingOwnerPin) {
        const v = verifyPinnedModuleOwnerAt(modules, sel.index, sel.ownerPin, actionVerb);
        if (!v.ok) {
          return { ok: false, code: 'TARGET_CHANGED', error: v.error };
        }
      }
      return { ok: true };
    }
    if (scope === 'chat') {
      if (binding.noActiveCharacterAtRequest && !hasCharacterIdentity(binding)) {
        const { char: liveChar } = await this.readActiveCharacter();
        if (!liveChar) return { ok: true };
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청 시작 시 열려 있는 캐릭터가 없었으나 처리 중 캐릭터("${liveChar.name || '무제'}")가 열려 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
        };
      }
      const { chat, char, charIndex, chatIndex } = await this.readActiveChat();
      if (!char || !isSameCharacter(char, charIndex, binding)) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청 처리 중 다른 캐릭터로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.`,
        };
      }
      if (!chat) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `활성 채팅을 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }
      if (binding.chatId) {
        if (chat.id !== binding.chatId) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청 처리 중 다른 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅으로 돌아온 뒤 다시 시도해 주세요.`,
          };
        }
        if (Array.isArray(char?.chats) && char.chats.length > 0) {
          try {
            const pinnedIdx = this._resolvePinnedChatIndex(char.chats, chatIndex, binding.chatId, actionVerb);
            if (pinnedIdx !== chatIndex) {
              return {
                ok: false,
                code: 'TARGET_CHANGED',
                error: `요청 처리 중 채팅 순서가 변경되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`,
              };
            }
          } catch (err) {
            return { ok: false, code: 'TARGET_CHANGED', error: err.message };
          }
        }
      } else {
        if (Number.isInteger(binding.chatIndex) && binding.chatIndex !== chatIndex) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청 처리 중 다른 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅으로 돌아온 뒤 다시 시도해 주세요.`,
          };
        }
        if (binding.chatFingerprint) {
          if (chat.id || binding.chatExactUniqueAtCapture === false || !matchesChatFingerprint(chat, binding.chatFingerprint, chatIndex)) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              error: `요청 처리 중 ID 없는 채팅의 순서나 내용이 변경되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`,
            };
          }
        }
      }
      return { ok: true };
    }
    // Default: 'character'
    if (binding.noActiveCharacterAtRequest && !hasCharacterIdentity(binding)) {
      const { char: liveChar } = await this.readActiveCharacter();
      if (!liveChar) return { ok: true };
      return {
        ok: false,
        code: 'TARGET_CHANGED',
        error: `요청 시작 시 열려 있는 캐릭터가 없었으나 처리 중 캐릭터("${liveChar.name || '무제'}")가 열려 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`,
      };
    }
    const { char, charIndex } = await this.readActiveCharacter();
    if (!char || !isSameCharacter(char, charIndex, binding)) {
      return {
        ok: false,
        code: 'TARGET_CHANGED',
        error: `요청 처리 중 다른 캐릭터로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.`,
      };
    }
    return { ok: true };
  }

  _effectiveReadBinding(hintOrProposal, requestBinding, { isChat = false } = {}) {
    if (!requestBinding || typeof requestBinding !== 'object') return null;
    const expChar = Number.isInteger(hintOrProposal?.targetCharIndex) && hintOrProposal.targetCharIndex >= 0
      ? hintOrProposal.targetCharIndex
      : null;
    const expChat = Number.isInteger(hintOrProposal?.targetChatIndex) && hintOrProposal.targetChatIndex >= 0
      ? hintOrProposal.targetChatIndex
      : null;
    const differentChar = expChar !== null && (!Number.isInteger(requestBinding.charIndex) || expChar !== requestBinding.charIndex);
    if (differentChar) return null;
    if (requestBinding.noActiveCharacterAtRequest && !hasCharacterIdentity(requestBinding)) {
      return { noActiveCharacterAtRequest: true };
    }
    const charPart = {
      ...(Number.isInteger(requestBinding.charIndex) ? { charIndex: requestBinding.charIndex } : {}),
      ...(Object.hasOwn(requestBinding, 'charId') ? { charId: requestBinding.charId } : {}),
      ...(requestBinding.charName != null ? { charName: requestBinding.charName } : {}),
    };
    if (!isChat) return hasCharacterIdentity(charPart) ? charPart : null;
    const differentChat = expChat !== null && (!Number.isInteger(requestBinding.chatIndex) || expChat !== requestBinding.chatIndex);
    if (differentChat) return hasCharacterIdentity(charPart) ? charPart : null;
    const out = {
      ...charPart,
      ...(Number.isInteger(requestBinding.chatIndex) ? { chatIndex: requestBinding.chatIndex } : {}),
      ...(Object.hasOwn(requestBinding, 'chatId') ? { chatId: requestBinding.chatId } : {}),
      ...(requestBinding.chatFingerprint ? { chatFingerprint: requestBinding.chatFingerprint, chatExactUniqueAtCapture: requestBinding.chatExactUniqueAtCapture } : {}),
    };
    return (hasCharacterIdentity(out) || out.chatId || out.chatFingerprint || Number.isInteger(out.chatIndex)) ? out : null;
  }

  _verifyPinnedChatIdentity(chat, chatIndex, char, binding, actionVerb = '적용', { allowAppendedMessages = false } = {}) {
    if (!binding || typeof binding !== 'object') return;
    if (binding.chatId) {
      const isLegacyMessageIdPin =
        binding.messageId === undefined &&
        Number.isInteger(binding.messageIndex) &&
        chat.id !== binding.chatId &&
        chat.message?.[binding.messageIndex]?.chatId === binding.chatId;
      if (!isLegacyMessageIdPin) {
        if (chat.id !== binding.chatId) {
          throw targetChangedError(`대상 채팅 ID가 일치하지 않아(채팅 순서가 변경되었거나 다른 채팅으로 전환됨) ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`);
        }
        if (Array.isArray(char?.chats) && char.chats.length > 0) {
          const pinnedIdx = this._resolvePinnedChatIndex(char.chats, chatIndex, binding.chatId, actionVerb);
          if (pinnedIdx !== chatIndex) {
            throw targetChangedError(`채팅 순서가 변경되었거나 다른 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`);
          }
        }
      }
      return;
    }
    if (binding.chatFingerprint) {
      if (binding.chatExactUniqueAtCapture === false) {
        throw targetChangedError(`요청/미리보기 시점부터 동일한 ID 없는 채팅이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`);
      }
      const matchesOne = (c, idx) => {
        if (!c || c.id) return false;
        if (matchesChatFingerprint(c, binding.chatFingerprint, idx)) return true;
        if (
          allowAppendedMessages &&
          Array.isArray(c.message) &&
          c.message.length > binding.chatFingerprint.messageCount
        ) {
          if (binding.chatFingerprint.messageCount > 0) {
            return matchesChatFingerprint(
              { ...c, message: c.message.slice(0, binding.chatFingerprint.messageCount) },
              binding.chatFingerprint,
              idx
            );
          }
          if (binding.chatHeaderUniqueAtCapture === true) {
            return matchesChatFingerprint(
              { ...c, message: [] },
              binding.chatFingerprint,
              idx
            );
          }
        }
        return false;
      };
      if (!matchesOne(chat, chatIndex)) {
        throw targetChangedError(`ID 없는 채팅의 순서가 변경되었거나 다른 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`);
      }
      if (Array.isArray(char?.chats) && char.chats.length > 1) {
        let matches = 0;
        for (let ci = 0; ci < char.chats.length; ci++) {
          const c = char.chats[ci];
          if (c && !c.id && !c._placeholder && !isColdStoredChat(c) && matchesOne(c, ci)) {
            matches++;
          }
        }
        if (matches > 1) {
          throw targetChangedError(`동일한 ID 없는 채팅이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`);
        }
      }
      return;
    }
    if (Object.hasOwn(binding, 'chatId') && binding.chatId === null && chat.id) {
      throw targetChangedError(`ID 없는 채팅이 다른 채팅으로 교체되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅을 확인한 뒤 다시 시도해 주세요.`);
    }
  }

  async _requireSameActiveCharacter(binding, actionVerb = '적용') {
    const { char, charIndex, chatIndex } = await this.readActiveCharacter();
    if (!char) throw new Error('선택된 캐릭터가 없습니다.');
    if (binding?.noActiveCharacterAtRequest && !hasCharacterIdentity(binding)) {
      throw targetChangedError(`요청 시작 시 열려 있는 캐릭터가 없었으나 처리 중 캐릭터("${char.name || '무제'}")가 열려 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
    }
    if (binding && !isSameCharacter(char, charIndex, binding)) {
      throw targetChangedError(`다른 캐릭터로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.`);
    }
    const isReadOnlyVerb = actionVerb === '조회' || actionVerb === '컨텍스트 수집';
    if (binding?.charId && (!isReadOnlyVerb || typeof this.api.getCharacterFromIndex === 'function')) {
      const uniq = await this._resolvePinnedCharacterById(binding.charId, actionVerb, { knownIndex: charIndex });
      if (!uniq.ok) throw targetChangedError(uniq.error);
      const post = await this.readActiveCharacter();
      if (
        !post.char ||
        !isSameCharacter(post.char, post.charIndex, binding) ||
        (post.char.chaId ?? post.char.id ?? null) !== binding.charId ||
        (Number.isInteger(post.charIndex) && post.charIndex !== uniq.charIndex)
      ) {
        throw targetChangedError(`검증 도중 다른 캐릭터로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.`);
      }
      return { char: post.char, charIndex: post.charIndex, chatIndex: post.chatIndex };
    }
    return { char, charIndex, chatIndex };
  }

  _resolvePinnedChatIndex(chats, preferredIndex, pinnedChatId, actionVerb = '적용', chatLabel = '대상 채팅') {
    const list = Array.isArray(chats) ? chats : [];
    if (pinnedChatId) {
      const matches = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === pinnedChatId) matches.push(i);
      }
      if (matches.length === 0) {
        throw targetChangedError(`${chatLabel}을 찾을 수 없어 ${actionVerb}을(를) 중단했습니다. (삭제되었거나 채팅 목록이 바뀌었습니다)`);
      }
      if (matches.length > 1) {
        throw targetChangedError(`동일한 ID를 가진 ${chatLabel}이 중복되어 ${actionVerb}을(를) 중단했습니다. (중복 ${matches.length}건)`);
      }
      return matches[0];
    }
    if (!Number.isInteger(preferredIndex) || preferredIndex < 0 || preferredIndex >= list.length) {
      throw new Error(`${chatLabel} #${Number(preferredIndex) + 1}을(를) 찾을 수 없습니다. (총 ${list.length}개)`);
    }
    return preferredIndex;
  }

  async _requireSameActiveChat(binding, actionVerb = '적용') {
    const { chat, char, charIndex, chatIndex } = await this.readActiveChat();
    if (!chat) throw new Error('활성 채팅을 찾을 수 없습니다.');
    if (binding?.noActiveCharacterAtRequest && !hasCharacterIdentity(binding)) {
      throw targetChangedError(`요청 시작 시 열려 있는 캐릭터가 없었으나 처리 중 캐릭터("${char?.name || '무제'}")가 열려 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
    }
    const allowAppended = actionVerb === '되돌리기';
    if (binding) {
      if (!isSameCharacter(char, charIndex, binding)) {
        throw targetChangedError(`다른 캐릭터로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.`);
      }
      if (Number.isInteger(binding.chatIndex) && binding.chatIndex !== chatIndex) {
        throw targetChangedError(`다른 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅으로 돌아온 뒤 다시 시도해 주세요.`);
      }
      this._verifyPinnedChatIdentity(chat, chatIndex, char, binding, actionVerb, { allowAppendedMessages: allowAppended });
      const isReadOnlyVerb = actionVerb === '조회' || actionVerb === '컨텍스트 수집';
      if (binding.charId && (!isReadOnlyVerb || typeof this.api.getCharacterFromIndex === 'function')) {
        const uniq = await this._resolvePinnedCharacterById(binding.charId, actionVerb, { knownIndex: charIndex });
        if (!uniq.ok) throw targetChangedError(uniq.error);
        const post = await this.readActiveChat();
        if (
          !post.chat ||
          !post.char ||
          !isSameCharacter(post.char, post.charIndex, binding) ||
          (post.char.chaId ?? post.char.id ?? null) !== binding.charId ||
          (Number.isInteger(post.charIndex) && post.charIndex !== uniq.charIndex) ||
          (Number.isInteger(binding.chatIndex) && binding.chatIndex !== post.chatIndex)
        ) {
          throw targetChangedError(`검증 도중 다른 캐릭터나 채팅으로 전환되어 ${actionVerb}을(를) 중단했습니다. 원래 채팅으로 돌아온 뒤 다시 시도해 주세요.`);
        }
        this._verifyPinnedChatIdentity(post.chat, post.chatIndex, post.char, binding, actionVerb, { allowAppendedMessages: allowAppended });
        return post;
      }
    }
    return { chat, char, charIndex, chatIndex };
  }

  /**
   * @param {{
   *   char?: RisuCharacter | null,
   *   charIndex?: number | null,
   *   chat?: RisuChat | null,
   *   chatIndex?: number | null,
   *   crossCharacter?: boolean,
   *   crossChat?: boolean,
   * }} [params]
   */
  _formatCrossPrefix({ char = null, charIndex = null, chat = null, chatIndex = null, crossCharacter = false, crossChat = false } = {}) {
    const charLabel = char?.name || (Number.isInteger(charIndex) ? `#${charIndex + 1}` : '무제');
    if (crossCharacter && chat) {
      return `[다른 캐릭터: ${charLabel} · 채팅: ${chatName(chat, chatIndex ?? 0)}] `;
    }
    if (crossCharacter) {
      return `[다른 캐릭터: ${charLabel}] `;
    }
    if (crossChat && chat) {
      return `[다른 채팅: ${chatName(chat, chatIndex ?? 0)}] `;
    }
    return '';
  }

  /**
   * Resolves a target character: active character by default, or any character when `targetCharIndex`
   * (or a cross-character `binding`) is explicitly specified.
   */
  async _resolveTargetCharacter(proposalOrTarget = {}, binding = null, actionVerb = '적용') {
    const boundCrossIdx = binding?.crossCharacter && Number.isInteger(binding?.targetCharIndex) && binding.targetCharIndex >= 0
      ? binding.targetCharIndex
      : null;
    const rawIdx = boundCrossIdx !== null
      ? boundCrossIdx
      : (proposalOrTarget?.targetCharIndex ?? binding?.targetCharIndex);
    const isExplicit = Number.isInteger(rawIdx) && rawIdx >= 0;

    if (!isExplicit && !binding?.crossCharacter) {
      const { char, charIndex, chatIndex } = await this._requireSameActiveCharacter(binding, actionVerb);
      return {
        char,
        charIndex,
        activeCharIndex: charIndex,
        activeChatIndex: chatIndex,
        crossCharacter: false,
      };
    }

    const { charIndex: activeCharIndex, chatIndex: activeChatIndex } = await this._getActiveIndices();
    const targetIdx = isExplicit ? rawIdx : binding?.charIndex;
    if (!Number.isInteger(targetIdx) || targetIdx < 0) {
      throw new Error(`대상 캐릭터 인덱스(${String(targetIdx)})가 올바르지 않습니다.`);
    }
    const isSameAsActive = Number.isInteger(activeCharIndex) && targetIdx === activeCharIndex;
    const char = isSameAsActive ? await this._getCharacter() : await this._getCharacterAt(targetIdx);
    if (!char) {
      throw new Error(`대상 캐릭터 #${targetIdx + 1}을(를) 찾을 수 없습니다.`);
    }
    if (binding && !isSameCharacter(char, targetIdx, binding)) {
      throw targetChangedError(`대상 캐릭터(#${targetIdx + 1})가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
    }
    const isReadOnlyVerb = actionVerb === '조회' || actionVerb === '컨텍스트 수집';
    if (binding?.charId && (!isReadOnlyVerb || typeof this.api.getCharacterFromIndex === 'function')) {
      const uniq = await this._resolvePinnedCharacterById(binding.charId, actionVerb, { knownIndex: targetIdx });
      if (!uniq.ok) throw targetChangedError(uniq.error);
      if (uniq.charIndex !== targetIdx) {
        throw targetChangedError(`검증 도중 대상 캐릭터(#${targetIdx + 1})의 위치가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
      }
      const postActive = await this._getActiveIndices();
      const postIsSameAsActive = Number.isInteger(postActive.charIndex) && targetIdx === postActive.charIndex;
      const postChar = postIsSameAsActive ? await this._getCharacter() : await this._getCharacterAt(targetIdx);
      if (
        !postChar ||
        !isSameCharacter(postChar, targetIdx, binding) ||
        (postChar.chaId ?? postChar.id ?? null) !== binding.charId
      ) {
        throw targetChangedError(`검증 도중 대상 캐릭터(#${targetIdx + 1})가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
      }
      return {
        char: postChar,
        charIndex: targetIdx,
        activeCharIndex: postActive.charIndex,
        activeChatIndex: postActive.chatIndex,
        crossCharacter: !postIsSameAsActive,
      };
    }
    return {
      char,
      charIndex: targetIdx,
      activeCharIndex,
      activeChatIndex,
      crossCharacter: !isSameAsActive,
    };
  }

  /**
   * Resolves a target chat: active chat by default, or any character's chat when `targetCharIndex`
   * / `targetChatIndex` (or a cross-chat `binding`) is explicitly specified.
   */
  async _resolveTargetChat(proposalOrTarget = {}, binding = null, actionVerb = '적용') {
    const hasTargetChar = Number.isInteger(proposalOrTarget?.targetCharIndex) && proposalOrTarget.targetCharIndex >= 0;
    const hasTargetChat = Number.isInteger(proposalOrTarget?.targetChatIndex) && proposalOrTarget.targetChatIndex >= 0;

    if (!hasTargetChar && !hasTargetChat && !binding?.crossCharacter && !binding?.crossChat) {
      const { chat, char, charIndex, chatIndex } = await this._requireSameActiveChat(binding, actionVerb);
      return { chat, char, charIndex, chatIndex, crossCharacter: false, crossChat: false };
    }

    const { char, charIndex, activeChatIndex, crossCharacter } = await this._resolveTargetCharacter(
      proposalOrTarget,
      binding,
      actionVerb
    );
    const chats = Array.isArray(char.chats) ? char.chats : [];
    let chatIndex = hasTargetChat
      ? proposalOrTarget.targetChatIndex
      : (Number.isInteger(binding?.chatIndex)
          ? binding.chatIndex
          : (!crossCharacter && Number.isInteger(activeChatIndex) ? activeChatIndex : (char.chatPage ?? 0)));

    // Re-locate by pinned chatId (enforcing uniqueness; never fall back to stale index)
    if (binding?.chatId) {
      chatIndex = this._resolvePinnedChatIndex(chats, chatIndex, binding.chatId, actionVerb);
    }

    if (!Number.isInteger(chatIndex) || chatIndex < 0 || chatIndex >= chats.length) {
      throw new Error(`대상 채팅 #${Number(chatIndex) + 1}을(를) 찾을 수 없습니다. (총 ${chats.length}개)`);
    }

    const chat = await this._readChatAt(charIndex, chatIndex, char, {
      strict: actionVerb === '되돌리기' || actionVerb === '적용',
    });
    if (!chat) throw new Error(`대상 채팅 #${chatIndex + 1}을(를) 읽지 못했습니다.`);
    if (
      !binding?.chatId &&
      !binding?.chatFingerprint &&
      chats[chatIndex] &&
      !isColdStoredChat(chats[chatIndex])
    ) {
      const slotEntry = chats[chatIndex];
      if (slotEntry.id) {
        if (chat.id !== slotEntry.id) {
          throw targetChangedError(`채팅 조회 중 대상 채팅이 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
        }
      } else if (slotEntry._placeholder) {
        const phRes = verifyIdlessPlaceholderSlot(chats, chatIndex, slotEntry, chat, actionVerb);
        if (!phRes.ok) {
          throw targetChangedError(phRes.error);
        }
      } else if (chat.id || !matchesChatFingerprint(chat, buildChatFingerprint(slotEntry, chatIndex), chatIndex)) {
        throw targetChangedError(`채팅 조회 중 ID 없는 대상 채팅이 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`);
      }
    }
    this._verifyPinnedChatIdentity(chat, chatIndex, char, binding, actionVerb, {
      allowAppendedMessages: actionVerb === '되돌리기',
    });
    if (isColdStoredChat(chat)) {
      throw new Error(
        `대상 채팅 #${chatIndex + 1}("${chatName(chat, chatIndex)}")은(는) 콜드 스토리지에 보관 중이라 읽거나 수정할 수 없습니다. RisuAI에서 먼저 열어 복원해 주세요.`
      );
    }

    const currentChatIdx = Number.isInteger(activeChatIndex)
      ? activeChatIndex
      : (Number.isInteger(char.chatPage) ? char.chatPage : null);
    const crossChat = crossCharacter || (Number.isInteger(currentChatIdx) && chatIndex !== currentChatIdx);
    return { chat, char, charIndex, chatIndex, crossCharacter, crossChat };
  }

  /**
   * Resolves the effective target while blocking prompt-injected target/fieldKey overrides.
   */
  _resolveSafeTarget(proposal, activeTarget) {
    const base = { ...(activeTarget || {}) };
    const pt = proposal?.target;

    if (pt !== undefined) {
      if (!pt || typeof pt !== 'object' || Array.isArray(pt)) {
        throw new Error('제안의 target 형식이 올바르지 않습니다.');
      }
      const TRUSTED_ONLY_TARGET_KEYS = new Set([
        'contentTruncated', 'itemsShownFull', 'directFocus', 'requestBinding',
        'hostBinding', 'verifiedRewriteKeys', 'readItemPins', 'readLorePins',
        'fieldsShownFull', 'greetingsShownFull', '_activeUnlock', '_unlockEvidence',
      ]);
      for (const k of Object.keys(pt)) {
        if (BAD_KEYS.has(k)) throw new Error(`허용되지 않는 target 키입니다: ${k}`);
        if (TRUSTED_ONLY_TARGET_KEYS.has(k)) {
          throw new Error(`보안상 제안 블록의 target에 내부 상태 키(${k})를 지정할 수 없습니다.`);
        }
      }
    }

    if (proposal?.action === 'upsert_plugin') {
      if (pt !== undefined) {
        throw new Error('보안상 upsert_plugin에서는 제안 블록의 target으로 선택 대상이나 덮어쓰기 보호 상태를 변경할 수 없습니다.');
      }
      assertAllowedFieldKey(base.targetKind, base.fieldKey);
      return base;
    }

    if (proposal?.action === 'patch_text' || proposal?.action === 'replace_text') {
      // Never allow LLM proposal.target or targetCharIndex/targetChatIndex to redirect a direct text edit
      if (proposal.targetCharIndex !== undefined && proposal.targetCharIndex !== null && proposal.targetCharIndex !== base.targetCharIndex) {
        throw new Error('보안상 patch_text/replace_text에서는 targetCharIndex로 대상을 전환할 수 없습니다. 전용 동작(update_field 등)을 사용해 주세요.');
      }
      if (proposal.targetChatIndex !== undefined && proposal.targetChatIndex !== null && proposal.targetChatIndex !== base.targetChatIndex) {
        throw new Error('보안상 patch_text/replace_text에서는 targetChatIndex로 대상을 전환할 수 없습니다. 전용 동작(update_field 등)을 사용해 주세요.');
      }
      if (pt) {
        const guardedKeys = [
          'targetKind', 'fieldKey', 'loreIndex', 'loreScope',
          'personaIndex', 'moduleIndex', 'regexIndex', 'greetingIndex', 'messageIndex',
          'targetCharIndex', 'targetChatIndex', 'pluginName',
        ];
        for (const k of guardedKeys) {
          if (pt[k] !== undefined && pt[k] !== null && pt[k] !== base[k]) {
            throw new Error(`보안상 제안 블록의 target.${k}(${String(pt[k])})로 현재 선택 대상을 덮어쓸 수 없습니다.`);
          }
        }
      }
      assertAllowedFieldKey(base.targetKind, base.fieldKey);
      return base;
    }

    const merged = pt ? { ...base, ...pt } : base;
    assertAllowedFieldKey(merged.targetKind, merged.fieldKey);
    return merged;
  }

  async readDbSubset(keys) {
    if (typeof this.api.getDatabase !== 'function') return null;
    const safeKeys = keys.filter(k => k !== 'plugins');
    return await this.api.getDatabase(safeKeys);
  }

  /**
   * Always uses async setDatabase() and never passes `plugins` or `characters` to setDatabaseLite().
   */
  async writeDbSubset(partial) {
    await this.ensureDbWritePermission();
    const safe = {};
    for (const [k, v] of Object.entries(partial)) {
      if (k === 'plugins') continue;
      safe[k] = v;
    }
    if (typeof this.api.setDatabase === 'function') {
      await this.api.setDatabase(safe);
      return;
    }
    if (typeof this.api.setDatabaseLite === 'function' && !Object.hasOwn(safe, 'characters')) {
      await this.api.setDatabaseLite(safe);
      return;
    }
    throw new Error('데이터베이스 저장 API를 사용할 수 없습니다.');
  }

  async readAllowedConfig() {
    const db = await this.readDbSubset(ALLOWED_CONFIG_KEYS);
    if (!db) return null;
    const out = {};
    for (const key of ALLOWED_CONFIG_KEYS) {
      if (Object.hasOwn(db, key)) out[key] = db[key];
    }
    return out;
  }

  async readPersonas() {
    const db = await this.readDbSubset(['personas', 'selectedPersona']);
    if (!db) return { personas: [], selectedPersona: 0, permissionDenied: true };
    return {
      personas: Array.isArray(db.personas) ? db.personas : [],
      selectedPersona: Number.isInteger(db.selectedPersona) ? db.selectedPersona : 0,
      permissionDenied: false,
    };
  }

  /**
   * Default-deny direct plugin installation eligibility check.
   * Positively identified merge-capable forks (PocketRisu, RisuBard, RisuNest) are allowed.
   * HaejeokRisuai & RisuAI-Hardened are blocked. Generic/fallback `RisuAI` stays denied unless
   * a read-only field-filter probe proves upstream v2026.12.240+ (`__partialKeys` + omitted `script`).
   */
  async verifyDirectPluginInstallEligibility() {
    const flavor = this.detectHostFlavor();
    const name = flavor?.name || 'RisuAI';

    if (name === 'HaejeokRisuai') {
      return {
        allowed: false,
        verifiedBy: null,
        reason: 'HaejeokRisuai(해적리스)는 setDatabase({ plugins }) 처리 시 기존 플러그인 목록이 손실되는 업스트림 버그가 있어 직접 설치가 차단되어 있습니다. 아래 ".js 파일 저장"으로 다운로드한 뒤 설정 → 플러그인에서 직접 추가하세요.',
      };
    }
    if (name === 'RisuAI-Hardened') {
      return {
        allowed: false,
        verifiedBy: null,
        reason: 'RisuAI-Hardened에서는 안전한 플러그인 직접 설치를 지원하지 않습니다. 아래 ".js 파일 저장"으로 다운로드해 사용하세요.',
      };
    }
    if (typeof this.api?.getDatabase !== 'function' || typeof this.api?.setDatabase !== 'function') {
      return {
        allowed: false,
        verifiedBy: null,
        reason: '이 호스트는 getDatabase/setDatabase API를 제공하지 않습니다. ".js 파일 저장"으로 다운로드해 직접 추가하세요.',
      };
    }
    if (flavor?.capabilities?.pluginInstallDirect === true) {
      return { allowed: true, verifiedBy: name, reason: '' };
    }
    if (name === 'RisuAI') {
      if (this._verifiedOfficialRisuaiPluginMerge) {
        return { allowed: true, verifiedBy: 'RisuAI(fieldFilter)', reason: '' };
      }
      try {
        const probe = await this.api.getDatabase(['plugins'], { include: { plugins: ['name'] } });
        const hasPartialTag = Boolean(probe && Array.isArray(probe.__partialKeys) && probe.__partialKeys.includes('plugins'));
        const list = Array.isArray(probe?.plugins) ? probe.plugins : [];
        const scriptStripped = list.length > 0 && list.every(p => p && typeof p.name === 'string' && !Object.hasOwn(p, 'script'));
        if (hasPartialTag && scriptStripped) {
          this._verifiedOfficialRisuaiPluginMerge = true;
          if (this._capabilities) {
            this._capabilities.pluginInstallDirect = true;
            this._capabilities.dbFieldFilter = true;
          }
          if (this._probedFlavor?.capabilities) {
            this._probedFlavor.capabilities.pluginInstallDirect = true;
            this._probedFlavor.capabilities.dbFieldFilter = true;
          }
          return { allowed: true, verifiedBy: 'RisuAI(fieldFilter)', reason: '' };
        }
      } catch {}
    }
    return {
      allowed: false,
      verifiedBy: null,
      reason: '이 호스트에서는 안전한 플러그인 직접 설치(병합 저장)를 검증할 수 없습니다(해적리스 위장/구버전 RisuAI/미확인 Proxy 등). 아래 ".js 파일 저장"으로 다운로드한 뒤 RisuAI 설정 → 플러그인에서 직접 추가하세요.',
    };
  }

  /**
   * Dedicated read-only plugin catalog loader. Keeps generic readDbSubset() strictly excluding
   * `plugins` and NEVER exposes `realArg` secret values.
   */
  async readPluginsCatalog({ includeScripts = false, includeFeatures = false } = {}) {
    if (typeof this.api?.getDatabase !== 'function') {
      return { plugins: [], permissionDenied: true };
    }
    const db = await this.api.getDatabase(['plugins']);
    if (!db) {
      return { plugins: [], permissionDenied: true };
    }
    const list = Array.isArray(db.plugins) ? db.plugins : [];
    const plugins = list.map((p, i) => {
      const meta = projectPublicPluginMeta(p, i, { ownNames: OWN_PLUGIN_NAMES });
      const scriptStr = typeof p?.script === 'string' ? p.script : '';
      const out = includeFeatures ? { ...meta, ...summarizePluginFeatures(scriptStr) } : meta;
      if (includeScripts) {
        return { ...out, script: scriptStr };
      }
      return out;
    });
    return { plugins, permissionDenied: false };
  }

  /**
   * Reads a single installed plugin by exact name (NEVER returns `realArg`).
   */
  async readPluginByName(pluginName) {
    const targetName = String(pluginName ?? '').trim();
    if (!targetName) {
      return { ok: false, notFound: true, error: '조회할 플러그인 이름이 비어 있습니다.' };
    }
    if (typeof this.api?.getDatabase !== 'function') {
      return { ok: false, permissionDenied: true, error: DB_PERMISSION_ERROR };
    }
    const db = await this.api.getDatabase(['plugins']);
    if (!db) {
      return { ok: false, permissionDenied: true, error: DB_PERMISSION_ERROR };
    }
    const list = Array.isArray(db.plugins) ? db.plugins : [];
    const hits = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].name ?? '') === targetName) {
        hits.push({ index: i, raw: list[i] });
      }
    }
    if (hits.length === 0) {
      return { ok: false, notFound: true, error: `플러그인 "${targetName}"을(를) 찾을 수 없습니다.` };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        duplicate: true,
        error: `동일한 이름("${targetName}")의 플러그인이 ${hits.length}개 중복 설치되어 있어 안전하게 선택할 수 없습니다.`,
      };
    }
    const { index, raw } = hits[0];
    const script = typeof raw.script === 'string' ? raw.script : '';
    const meta = projectPublicPluginMeta(raw, index, { ownNames: OWN_PLUGIN_NAMES });
    return {
      ok: true,
      pluginIndex: index,
      meta,
      script,
      scriptHash: hashTextExact(script),
    };
  }

  /**
   * Centralized, serialized V3 plugin write transaction for BOTH Apply and Undo.
   * Enforces default-deny eligibility, explicit confirmation, self-overwrite block,
   * fresh unfiltered baseline read, duplicate/conflict checks, compatible realArg
   * preservation, verbatim unrelated records, and post-write readback confirmation.
   */
  async _writeV3PluginTransaction({
    mode = 'apply', // 'apply' | 'undo'
    operation, // 'create' | 'update'
    pluginName,
    meta,
    normalizedScript,
    expectedBeforeScriptHash = null,
    enabledOverride = undefined,
    destructiveConfirmed = false,
  }) {
    if (this._pluginWriteInFlight) {
      throw new Error('다른 플러그인 설치/되돌리기 작업이 진행 중입니다. RisuAI 확인 창을 먼저 완료한 뒤 다시 시도해 주세요.');
    }
    this._pluginWriteInFlight = true;
    try {
      const eligibility = await this.verifyDirectPluginInstallEligibility();
      if (!eligibility.allowed) {
        throw new Error(eligibility.reason);
      }
      if (mode === 'apply' && !destructiveConfirmed) {
        throw new Error('플러그인 설치/업데이트 확인 체크박스를 먼저 선택해 주세요.');
      }
      const targetName = String(pluginName ?? meta?.name ?? '').trim();
      if (!targetName) {
        throw new Error('플러그인 이름이 비어 있습니다.');
      }
      if (isOwnPluginName(targetName, OWN_PLUGIN_NAMES)) {
        throw new Error(`보안상 RisuHelper 자기 자신("${targetName}")을 덮어쓰는 작업은 차단됩니다.`);
      }
      const metaName = String(meta?.name ?? '').trim();
      if (!metaName || metaName !== targetName) {
        throw new Error(`플러그인 메타데이터 이름("${metaName}")이 대상 이름("${targetName}")과 일치하지 않아 저장을 중단했습니다.`);
      }

      await this.ensureDbWritePermission();

      const freshDb = await this.api.getDatabase(['plugins']);
      if (!freshDb) {
        throw new Error(DB_PERMISSION_ERROR);
      }
      if (Array.isArray(freshDb.__partialKeys) && freshDb.__partialKeys.includes('plugins')) {
        throw new Error('부분 필터링된 plugins DB 객체로는 저장할 수 없습니다. 다시 시도해 주세요.');
      }
      const liveList = Array.isArray(freshDb.plugins) ? freshDb.plugins : [];
      const matchingIndices = [];
      for (let i = 0; i < liveList.length; i++) {
        if (liveList[i] && String(liveList[i].name ?? '') === targetName) {
          matchingIndices.push(i);
        }
      }
      if (matchingIndices.length > 1) {
        throw targetChangedError(`동일한 이름("${targetName}")의 플러그인이 ${matchingIndices.length}개 중복되어 안전하게 저장할 수 없습니다.`);
      }
      const existingIdx = matchingIndices.length === 1 ? matchingIndices[0] : -1;
      const existing = existingIdx !== -1 ? liveList[existingIdx] : null;

      if (operation === 'create') {
        if (existing) {
          throw targetChangedError(`저장 직전 동일한 이름("${targetName}")의 플러그인이 이미 설치되어 신규 설치를 중단했습니다. 목록을 새로고침한 뒤 업데이트로 다시 요청해 주세요.`);
        }
      } else {
        if (!existing) {
          throw targetChangedError(`대상 플러그인("${targetName}")이 삭제되었거나 이름이 변경되어 중단했습니다.`);
        }
        if (String(existing.version ?? '') !== '3.0') {
          throw new Error(`대상 플러그인("${targetName}")은 API v3.0이 아니어서 수정할 수 없습니다.`);
        }
        const liveHash = hashTextExact(typeof existing.script === 'string' ? existing.script : '');
        if (expectedBeforeScriptHash && liveHash !== expectedBeforeScriptHash) {
          throw targetChangedError(`"${targetName}" 플러그인 코드가 미리보기(또는 직전 저장) 이후 변경되어 덮어쓰기를 중단했습니다. 변경된 코드를 기준으로 다시 요청해 주세요.`);
        }
      }

      const nextScript = String(normalizedScript ?? '');
      const existingScript = existing && typeof existing.script === 'string' ? existing.script : '';
      if (existing && existingScript === nextScript) {
        return { ok: true, noop: true, message: '변경된 코드가 없어 저장을 건너뛰었습니다.' };
      }

      const prevPublicMeta = existing ? projectPublicPluginMeta(existing, existingIdx, { ownNames: OWN_PLUGIN_NAMES }) : null;
      const prevScript = existingScript;
      const candidate = buildPluginWriteRecord(meta, nextScript, existing, { enabledOverride });
      if (candidate.name !== targetName || isOwnPluginName(candidate.name, OWN_PLUGIN_NAMES)) {
        throw new Error(`보안상 대상 이름("${targetName}")과 다르거나 보호된 플러그인("${candidate.name}")에는 저장할 수 없습니다.`);
      }
      const nextPlugins = liveList.map(p => cloneDeep(p));
      if (existingIdx !== -1) {
        nextPlugins[existingIdx] = candidate;
      } else {
        nextPlugins.push(candidate);
      }

      await this.api.setDatabase({ plugins: nextPlugins });

      const afterDb = await this.api.getDatabase(['plugins']);
      if (!afterDb || !Array.isArray(afterDb.plugins)) {
        throw new Error('플러그인 저장 결과를 다시 확인할 수 없습니다. RisuAI 설정 → 플러그인 목록을 직접 확인해 주세요.');
      }
      const savedMatches = afterDb.plugins.filter(p => p && String(p.name ?? '') === targetName);
      if (savedMatches.length === 1 && String(savedMatches[0].script ?? '') === nextScript) {
        return {
          ok: true,
          confirmed: true,
          noop: false,
          prevPublicMeta,
          prevScript,
          beforeScriptHash: existing ? hashTextExact(prevScript) : null,
          afterScriptHash: hashTextExact(nextScript),
          verifiedBy: eligibility.verifiedBy,
        };
      }
      if (
        (operation === 'create' && savedMatches.length === 0) ||
        (operation === 'update' && savedMatches.length === 1 && hashTextExact(String(savedMatches[0].script ?? '')) === hashTextExact(prevScript))
      ) {
        throw new Error('설치 취소 또는 미반영: 사용자가 RisuAI 플러그인 설치 확인을 취소했거나 호스트가 변경을 적용하지 않았습니다.');
      }
      throw new Error(`저장 직후 "${targetName}" 플러그인에서 예상과 다른 코드가 감지되었습니다. RisuAI 설정 → 플러그인에서 상태를 직접 확인해 주세요.`);
    } finally {
      this._pluginWriteInFlight = false;
    }
  }

  async readModules() {
    const db = await this.readDbSubset(['modules', 'enabledModules', 'moduleIntergration']);
    if (!db) return { modules: [], enabledModules: [], moduleIntergration: '', permissionDenied: true };
    return {
      modules: Array.isArray(db.modules) ? db.modules : [],
      enabledModules: Array.isArray(db.enabledModules) ? db.enabledModules : [],
      moduleIntergration: typeof db.moduleIntergration === 'string' ? db.moduleIntergration : '',
      permissionDenied: false,
    };
  }

  _summarizeCatalogCharacter(c, charIndex, activeIndex, { summaryOnly = false } = {}) {
    if (summaryOnly) {
      return {
        charIndex,
        name: String(c.name || '(이름 없음)'),
        type: c.type === 'group' ? 'group' : 'character',
        current: charIndex === activeIndex,
        summaryOnly: true,
        ...(Number.isInteger(c.conversationCount) ? { conversationCount: c.conversationCount } : {}),
      };
    }
    const lore = Array.isArray(c.globalLore) ? c.globalLore : [];
    const regex = Array.isArray(c.customscript) ? c.customscript : [];
    const lua = extractLuaFromTriggers(c.triggerscript);
    return {
      charIndex,
      name: String(c.name || '(이름 없음)'),
      type: c.type === 'group' ? 'group' : 'character',
      current: charIndex === activeIndex,
      loreCount: lore.length,
      loreNames: lore.slice(0, 25).map((e, idx) => `#${idx} ${e?.mode === 'folder' ? '📁 ' : ''}${e?.comment || '(무제)'}`),
      regexCount: regex.length,
      regexNames: regex.slice(0, 25).map((r, idx) => `#${idx} ${r?.comment || '(무제)'}`),
      hasLua: Boolean(lua.isLua && lua.code.trim()),
      tags: Array.isArray(c.tags) ? c.tags.slice(0, 12) : [],
    };
  }

  /**
   * Fetches paginated RisuNest `queryCharacters` summaries using `nextCursor` (up to 100/page).
   */
  async _fetchRisuNestCharacterPages({ trash = false, firstPage = null, pageLimit = 100, maxPages = 200, maxItemsNeeded = Infinity } = {}) {
    const items = [];
    let pagesFetched = 0;
    let cursor = undefined;
    let prevCursor = null;
    let nextRes = firstPage;
    let sawFirst = Boolean(firstPage);
    let expectedRevision = null;
    let expectedTotal = null;

    while (pagesFetched < maxPages) {
      let res;
      if (sawFirst) {
        res = nextRes;
        sawFirst = false;
      } else {
        const query = { order: 'configured', trash, limit: Math.min(100, Math.max(1, pageLimit)) };
        if (cursor) query.cursor = cursor;
        res = await this.api.queryCharacters(query);
      }
      if (res === null) {
        return { complete: false, permissionDenied: true, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
      }
      const pageItems = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : null);
      if (!pageItems) {
        return { complete: false, permissionDenied: false, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
      }
      if (res?.revision !== undefined && res?.revision !== null) {
        if (expectedRevision === null) expectedRevision = res.revision;
        else if (res.revision !== expectedRevision) {
          return { complete: false, permissionDenied: false, revisionMismatch: true, items, pagesFetched, revision: res.revision, total: expectedTotal };
        }
      }
      if (Number.isInteger(res?.total) && res.total >= 0) expectedTotal = res.total;
      pagesFetched++;
      for (const it of pageItems) {
        if (it) items.push(it);
      }
      const nextCursor = typeof res?.nextCursor === 'string' && res.nextCursor.length > 0 ? res.nextCursor : null;
      if (!nextCursor) {
        let complete = true;
        if (expectedTotal !== null) {
          const explicitIndices = new Set();
          let allExplicitIndex = items.length > 0;
          const summaryKeys = new Set();
          let allSummary = items.length > 0;
          for (const it of items) {
            if (Number.isInteger(it?.index)) {
              explicitIndices.add(it.index);
            } else if (Number.isInteger(it?.charIndex)) {
              explicitIndices.add(it.charIndex);
            } else {
              allExplicitIndex = false;
            }
            if (isRisuNestCharacterSummary(it)) {
              summaryKeys.add(`${it.configuredIndex}:${it.chaId ?? it.id ?? ''}`);
            } else {
              allSummary = false;
            }
          }
          if (allExplicitIndex) {
            complete = explicitIndices.size >= expectedTotal;
          } else if (allSummary) {
            complete = summaryKeys.size >= expectedTotal;
          } else {
            complete = pagesFetched === 1 && items.length >= expectedTotal;
          }
        }
        return { complete, permissionDenied: false, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
      }
      if (items.filter(it => !it.archived).length >= maxItemsNeeded) {
        return { complete: false, capped: true, permissionDenied: false, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
      }
      if (nextCursor === prevCursor) {
        return { complete: false, permissionDenied: false, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
      }
      prevCursor = nextCursor;
      cursor = nextCursor;
    }
    return { complete: false, permissionDenied: false, revisionMismatch: false, items, pagesFetched, revision: expectedRevision, total: expectedTotal };
  }

  async readCharacterCatalog({ maxItems = 60 } = {}) {
    const cap = Math.max(1, Math.min(1000, Number(maxItems) || 60));
    const { charIndex } = await this._getActiveIndices();
    const activeIndex = Number.isInteger(charIndex) ? charIndex : null;

    if (this.hasCapability('risunestQuery') && typeof this.api.queryCharacters === 'function') {
      try {
        const page = await this.api.queryCharacters({ trash: false, order: 'configured', limit: cap });
        const rawItems = Array.isArray(page) ? page : (Array.isArray(page?.items) ? page.items : null);
        if (rawItems) {
          const isSummaryMode = rawItems.some(isRisuNestCharacterSummary);
          const hasCursor = typeof page?.nextCursor === 'string' && page.nextCursor.length > 0;
          if (isSummaryMode || hasCursor) {
            const FULL_ENRICH_LIMIT = 60;
            if (isSummaryMode) {
              for (let attempt = 0; attempt < 2; attempt++) {
                const activePages = await this._fetchRisuNestCharacterPages({
                  trash: false,
                  firstPage: attempt === 0 ? page : null,
                  pageLimit: 100,
                  maxPages: 50,
                  maxItemsNeeded: cap,
                });
                if (activePages.permissionDenied) {
                  return { characters: [], catalog: [], activeIndex: null, permissionDenied: true, usedQueryCharacters: true };
                }
                if (!activePages.complete && !activePages.capped) {
                  if (attempt === 0 && activePages.revisionMismatch) continue;
                  break;
                }
                const trashPages = await this._fetchRisuNestCharacterPages({
                  trash: true,
                  pageLimit: 100,
                  maxPages: 50,
                });
                if (trashPages.permissionDenied) {
                  return { characters: [], catalog: [], activeIndex: null, permissionDenied: true, usedQueryCharacters: true };
                }
                const revisionConflict =
                  activePages.revisionMismatch ||
                  trashPages.revisionMismatch ||
                  (activePages.revision !== null && trashPages.revision !== null && activePages.revision !== trashPages.revision);
                if (!trashPages.complete || revisionConflict) {
                  if (attempt === 0) continue;
                  break;
                }
                const indexed = buildRisuNestIndexedCharacters(activePages.items, trashPages.items);
                const visible = indexed.filter(entry =>
                  !entry.trashed &&
                  entry.item &&
                  !entry.item.trashTime &&
                  entry.item.chaId !== '§temp' &&
                  entry.item.id !== '§temp' &&
                  entry.item.chaId !== '§playground' &&
                  entry.item.id !== '§playground'
                );
                const catalog = [];
                let staleMismatch = false;
                const canGetByIndex = this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function';
                for (let i = 0; i < visible.length && catalog.length < cap; i++) {
                  const { item, charIndex: cIdx } = visible[i];
                  const itemId = item.chaId ?? item.id ?? null;
                  if (catalog.length < FULL_ENRICH_LIMIT && canGetByIndex) {
                    let full = null;
                    try { full = await this.api.getCharacterFromIndex(cIdx); } catch {}
                    const fullId = full ? (full.chaId ?? full.id ?? null) : null;
                    if (itemId && (!full || fullId !== itemId)) {
                      staleMismatch = true;
                      break;
                    }
                    if (full) {
                      if (full.trashTime || full.chaId === '§temp' || full.chaId === '§playground') continue;
                      catalog.push(this._summarizeCatalogCharacter(full, cIdx, activeIndex));
                      continue;
                    }
                  }
                  const partialSrc = { ...item, chaId: itemId, desc: item.desc ?? item.creatorNotes ?? '' };
                  catalog.push(this._summarizeCatalogCharacter(partialSrc, cIdx, activeIndex, { summaryOnly: true }));
                }
                if (staleMismatch) {
                  if (attempt === 0) continue;
                  break;
                }
                return { characters: [], catalog, activeIndex, permissionDenied: false, usedQueryCharacters: true };
              }
            } else {
              const activePages = await this._fetchRisuNestCharacterPages({
                trash: false,
                firstPage: page,
                pageLimit: 100,
                maxPages: 50,
                maxItemsNeeded: cap,
              });
              if (activePages.permissionDenied) {
                return { characters: [], catalog: [], activeIndex: null, permissionDenied: true, usedQueryCharacters: true };
              }
              if ((activePages.complete || activePages.capped) && !activePages.revisionMismatch) {
                const catalog = [];
                const canGetByIndex = this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function';
                for (let i = 0; i < activePages.items.length && catalog.length < cap; i++) {
                  const item = activePages.items[i];
                  if (!item || item.trashTime) continue;
                  const cIdx = Number.isInteger(item.index)
                    ? item.index
                    : (Number.isInteger(item.charIndex) ? item.charIndex : i);
                  let src = item;
                  if (catalog.length < FULL_ENRICH_LIMIT && canGetByIndex) {
                    try {
                      const full = await this.api.getCharacterFromIndex(cIdx);
                      if (full) src = full;
                    } catch {}
                  }
                  if (!src || src.trashTime || src.chaId === '§temp' || src.chaId === '§playground') continue;
                  catalog.push(this._summarizeCatalogCharacter(src, cIdx, activeIndex));
                }
                return { characters: [], catalog, activeIndex, permissionDenied: false, usedQueryCharacters: true };
              }
            }
          } else {
            const catalog = [];
            for (let i = 0; i < rawItems.length && catalog.length < cap; i++) {
              const item = rawItems[i];
              if (!item || item.trashTime) continue;
              const cIdx = Number.isInteger(item.index)
                ? item.index
                : (Number.isInteger(item.charIndex) ? item.charIndex : i);
              let full = null;
              if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
                try { full = await this.api.getCharacterFromIndex(cIdx); } catch {}
              }
              const src = full || item;
              if (!src || src.trashTime || src.chaId === '§temp' || src.chaId === '§playground') continue;
              catalog.push(this._summarizeCatalogCharacter(src, cIdx, activeIndex));
            }
            return { characters: [], catalog, activeIndex, permissionDenied: false, usedQueryCharacters: true };
          }
        }
      } catch {}
    }

    const db = await this.readDbSubset(['characters']);
    if (!db) return { characters: [], catalog: [], activeIndex: null, permissionDenied: true };
    const characters = Array.isArray(db.characters) ? db.characters : [];
    const catalog = [];
    for (let i = 0; i < characters.length; i++) {
      const c = characters[i];
      if (!c || c.trashTime || c.chaId === '§temp' || c.chaId === '§playground') continue;
      catalog.push(this._summarizeCatalogCharacter(c, i, activeIndex));
      if (catalog.length >= cap) break;
    }
    return { characters, catalog, activeIndex, permissionDenied: false, usedQueryCharacters: false };
  }

  /**
   * Builds and validates a complete RisuModule object from a `create_module` proposal.
   */
  _buildNewModuleFromProposal(proposal, id) {
    const name = String(proposal.name ?? '').trim();
    if (!name) return { ok: false, error: '모듈 이름(name)이 비어 있습니다.' };

    const lorebook = Array.isArray(proposal.lorebook)
      ? proposal.lorebook.map(e => normalizeLorebookEntry(e || {}))
      : [];
    const regex = Array.isArray(proposal.regex)
      ? proposal.regex.map(r => normalizeRegexEntry(r || {}))
      : [];

    for (let i = 0; i < regex.length; i++) {
      const check = previewRegexApplication(regex[i], '');
      if (!check.ok) {
        return { ok: false, error: `모듈 정규식 #${i + 1} (${regex[i].comment}): ${check.error}` };
      }
    }

    const rawLua = String(proposal.luaCode ?? proposal.code ?? '');
    const trigger = rawLua.trim() ? buildLuaTriggers(rawLua) : [];

    const mod = {
      id: String(id || makeUuid()),
      name,
      description: String(proposal.description ?? ''),
      namespace: String(proposal.namespace ?? ''),
      lorebook,
      regex,
      trigger,
      lowLevelAccess: Boolean(proposal.lowLevelAccess),
      hideIcon: Boolean(proposal.hideIcon),
      backgroundEmbedding: String(proposal.backgroundEmbedding ?? ''),
      customModuleToggle: String(proposal.customModuleToggle ?? ''),
    };

    const metaChanges = [
      { key: 'name', label: '모듈 이름', before: '(신규)', after: mod.name },
    ];
    if (mod.description) metaChanges.push({ key: 'description', label: '설명', before: '(신규)', after: formatMetaValue(mod.description) });
    if (mod.namespace) metaChanges.push({ key: 'namespace', label: '네임스페이스', before: '(신규)', after: mod.namespace });
    metaChanges.push({
      key: 'contents',
      label: '포함 구성',
      before: '(신규)',
      after: [
        `로어북 ${lorebook.length}개`,
        `정규식 ${regex.length}개`,
        `Lua ${rawLua.trim() ? `${rawLua.length}자` : '없음'}`,
        mod.customModuleToggle ? '커스텀 토글' : null,
        mod.backgroundEmbedding ? '백그라운드 임베딩' : null,
      ].filter(Boolean).join(' · '),
    });
    if (mod.lowLevelAccess) {
      metaChanges.push({ key: 'lowLevelAccess', label: '저수준 접근', before: '(신규)', after: '켜짐 (주의)' });
    }

    const sections = [];
    if (mod.customModuleToggle) sections.push(`[커스텀 토글]\n${mod.customModuleToggle}`);
    if (mod.backgroundEmbedding) sections.push(`[백그라운드 임베딩]\n${mod.backgroundEmbedding}`);
    if (rawLua.trim()) sections.push(`[Lua 트리거]\n${rawLua}`);
    if (regex.length > 0) {
      sections.push(
        `[정규식 ${regex.length}개]\n` +
        regex.map((r, i) => `#${i + 1} ${r.comment} (${r.type})\nIN: ${r.in}\nOUT: ${r.out}`).join('\n\n')
      );
    }
    if (lorebook.length > 0) {
      sections.push(
        `[로어북 ${lorebook.length}개]\n` +
        lorebook.map((l, i) => `#${i + 1} ${l.comment}${l.key ? ` [${l.key}]` : l.alwaysActive ? ' [항상 활성]' : ''}\n${l.content}`).join('\n\n')
      );
    }

    return {
      ok: true,
      module: mod,
      metaChanges,
      summaryText: sections.join('\n\n') || `(빈 모듈 "${mod.name}")`,
      firstRegex: regex[0] || null,
    };
  }

  /**
   * Builds and validates a complete RisuAI character object from a `create_character` proposal.
   */
  _buildNewCharacterFromProposal(proposal, chaId) {
    const name = String(proposal.name ?? '').trim();
    if (!name) return { ok: false, error: '캐릭터 이름(name)이 비어 있습니다.' };

    const char = buildBlankCharacterSkeleton(chaId || makeUuid(), makeUuid());
    char.name = name;
    const strFields = [
      'desc', 'firstMessage', 'personality', 'scenario', 'exampleMessage',
      'systemPrompt', 'replaceGlobalNote', 'creatorNotes', 'nickname',
      'additionalText', 'defaultVariables', 'customModuleToggle', 'backgroundHTML',
      'creator', 'characterVersion',
    ];
    for (const f of strFields) {
      if (proposal[f] !== undefined && proposal[f] !== null) {
        char[f] = String(proposal[f]);
      }
    }
    if (Array.isArray(proposal.alternateGreetings)) {
      char.alternateGreetings = proposal.alternateGreetings.map(g => String(g ?? ''));
    }
    if (Array.isArray(proposal.tags)) {
      char.tags = [...new Set(proposal.tags.map(t => String(t ?? '').trim()).filter(Boolean))];
    }
    if (proposal.loreSettings !== undefined) {
      const norm = normalizeLoreSettingsInput(proposal.loreSettings, null);
      if (!norm.ok) return norm;
      char.loreSettings = norm.value;
    }
    if (Array.isArray(proposal.bias)) {
      const normBias = [];
      for (const pair of proposal.bias) {
        const norm = normalizeBiasPair(pair);
        if (!norm) return { ok: false, error: `올바르지 않은 bias 항목입니다: ${JSON.stringify(pair)}` };
        normBias.push(norm);
      }
      char.bias = normBias;
    }
    if (Array.isArray(proposal.globalLore)) {
      char.globalLore = proposal.globalLore.map(e => normalizeLorebookEntry(e || {}));
    }
    if (Array.isArray(proposal.customscript)) {
      char.customscript = proposal.customscript.map(r => normalizeRegexEntry(r || {}));
      for (let i = 0; i < char.customscript.length; i++) {
        const check = previewRegexApplication(char.customscript[i], '');
        if (!check.ok) {
          return { ok: false, error: `캐릭터 정규식 #${i + 1} (${char.customscript[i].comment}): ${check.error}` };
        }
      }
    }
    const rawLua = String(proposal.luaCode ?? proposal.code ?? '');
    if (rawLua.trim()) {
      char.triggerscript = buildLuaTriggers(rawLua);
    }

    const metaChanges = [
      { key: 'name', label: '캐릭터 이름', before: '(신규)', after: char.name },
    ];
    if (char.tags.length > 0) metaChanges.push({ key: 'tags', label: '태그', before: '(신규)', after: char.tags.join(', ') });
    if (char.loreSettings) {
      metaChanges.push({
        key: 'loreSettings',
        label: '로어북 설정',
        before: '(신규)',
        after: `예산 ${char.loreSettings.tokenBudget} · 깊이 ${char.loreSettings.scanDepth}`,
      });
    }
    const extras = [
      char.alternateGreetings.length > 0 ? `추가 첫 메시지 ${char.alternateGreetings.length}개` : null,
      char.globalLore.length > 0 ? `로어북 ${char.globalLore.length}개` : null,
      char.customscript.length > 0 ? `정규식 ${char.customscript.length}개` : null,
      rawLua.trim() ? `Lua ${rawLua.length}자` : null,
      char.bias.length > 0 ? `바이어스 ${char.bias.length}개` : null,
    ].filter(Boolean);
    if (extras.length > 0) {
      metaChanges.push({ key: 'extras', label: '포함 항목', before: '(신규)', after: extras.join(' · ') });
    }

    const parts = [];
    if (char.desc) parts.push(`[설명 (Description)]\n${char.desc}`);
    if (char.firstMessage) parts.push(`[첫 메시지]\n${char.firstMessage}`);
    if (char.personality) parts.push(`[성격]\n${char.personality}`);
    if (char.scenario) parts.push(`[시나리오]\n${char.scenario}`);
    if (char.systemPrompt) parts.push(`[시스템 프롬프트]\n${char.systemPrompt}`);
    if (char.defaultVariables) parts.push(`[기본 변수]\n${char.defaultVariables}`);
    if (char.globalLore.length > 0) {
      parts.push(`[로어북 ${char.globalLore.length}개]\n` + char.globalLore.map(l => `- ${l.comment} (${l.key || '항상 활성'})`).join('\n'));
    }

    return {
      ok: true,
      character: char,
      metaChanges,
      summaryText: parts.join('\n\n') || `(새 캐릭터 "${char.name}")`,
    };
  }

  /**
   * Resolves the current source content, host identity binding, and rich metadata for any target descriptor.
   */
  async readTargetSnapshot(target, options = {}) {
    const t = target || { targetKind: 'general' };
    const reqBinding = options?.requestBinding || t?.requestBinding || null;

    /** @returns {Promise<HostActionResult>} */
    const resolveCharSnap = async () => {
      try {
        const effBinding = this._effectiveReadBinding(t, reqBinding, { isChat: false });
        return { ok: true, ...(await this._resolveTargetCharacter(t, effBinding, '조회')) };
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), reason: err.message };
      }
    };
    /** @returns {Promise<HostActionResult>} */
    const resolveChatSnap = async () => {
      try {
        const effBinding = this._effectiveReadBinding(t, reqBinding, { isChat: true });
        return { ok: true, ...(await this._resolveTargetChat(t, effBinding, '조회')) };
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), reason: err.message };
      }
    };

    if (t.targetKind === 'char_field') {
      const resolved = await resolveCharSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { char, charIndex, crossCharacter } = resolved;
      const fieldKey = t.fieldKey || 'desc';
      const fieldErr = validateAllowedFieldKey('char_field', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      const content = fieldKey === 'depthPrompt'
        ? String(char.depth_prompt?.prompt ?? '')
        : String(char[fieldKey] ?? '');
      const orphanedCharLore = findOrphanedLorebooks(char.globalLore);
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        target: { ...t, fieldKey, ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: { charIndex, ...getCharIdentity(char), ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}) },
        label: `${prefix}${CHAR_FIELD_META[fieldKey]?.label || fieldKey}`,
        content,
        charName: char.name || '(이름 없음)',
        ...(orphanedCharLore.length > 0 && !crossCharacter ? {
          orphanedLoreCount: orphanedCharLore.length,
          orphanedLoreIndices: orphanedCharLore,
          orphanedLoreScopeLabel: '캐릭터 로어북',
          orphanedLoreTarget: { targetKind: 'char_lorebook', loreScope: 'character' },
        } : {}),
      };
    }

    if (t.targetKind === 'char_alt_greeting') {
      const resolved = await resolveCharSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { char, charIndex, crossCharacter } = resolved;
      const list = Array.isArray(char.alternateGreetings) ? char.alternateGreetings : [];
      // No guessing: without a valid index nothing is selected. Falling back to the first
      // greeting would turn "write a new one" into overwriting an existing greeting.
      const idx =
        Number.isInteger(t.greetingIndex) && t.greetingIndex >= 0 && t.greetingIndex < list.length
          ? t.greetingIndex
          : null;
      const greetingContent = idx !== null ? String(list[idx] ?? '') : '';
      const greetingContentHash = idx !== null ? hashTextExact(greetingContent) : null;
      const greetingExactUniqueAtCapture = idx !== null
        ? list.filter(g => hashTextExact(String(g ?? '')) === greetingContentHash).length === 1
        : null;
      if (
        options?.requestBinding &&
        !crossCharacter &&
        options.requestBinding.greetingContentHash &&
        Number.isInteger(options.requestBinding.greetingIndex) &&
        (t.greetingIndex === undefined || idx === options.requestBinding.greetingIndex)
      ) {
        if (idx === null || greetingContentHash !== options.requestBinding.greetingContentHash) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            reason: '요청 처리 중 추가 첫 메시지 목록이나 원문이 변경되어 중단했습니다. 대상 첫 메시지를 다시 확인한 뒤 요청해 주세요.',
            content: '',
          };
        }
      }
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        target: { ...t, fieldKey: 'alternateGreetings', greetingIndex: idx, ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          greetingIndex: idx,
          ...(greetingContentHash ? { greetingContentHash, greetingExactUniqueAtCapture } : {}),
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        label: idx !== null
          ? `${prefix}캐릭터 · 추가 첫 메시지 #${idx + 1} (${char.name || '무제'})`
          : `${prefix}캐릭터 · 추가 첫 메시지 (항목 미선택 · 현재 ${list.length}개 · ${char.name || '무제'})`,
        content: greetingContent,
        greetingCount: list.length,
        altGreetingsSummary: list.slice(0, 40).map((g, i) => ({
          index: i,
          preview: String(g ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
        })),
        charName: char.name || '(이름 없음)',
      };
    }

    if (t.targetKind === 'chat_note') {
      const resolved = await resolveChatSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { chat, char, charIndex, chatIndex, crossCharacter, crossChat } = resolved;
      const fieldKey = t.fieldKey || 'note';
      const fieldErr = validateAllowedFieldKey('chat_note', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
      return {
        ok: true,
        target: {
          ...t,
          fieldKey: 'note',
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex } : {}),
        },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(chat, chatIndex, char),
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
        },
        label: crossCharacter || crossChat ? `${prefix}작가의 노트` : '작가의 노트 (현재 채팅)',
        content: String(chat.note ?? ''),
        charName: char?.name || '(이름 없음)',
      };
    }

    if (t.targetKind === 'chat_input') {
      const resolved = await resolveChatSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { chat, char, charIndex, chatIndex } = resolved;
      if (!chat) return { ok: false, reason: '활성 채팅을 찾을 수 없습니다.', content: '' };
      if (isColdStoredChat(chat)) {
        return { ok: false, reason: '현재 채팅이 콜드 스토리지에 보관 중입니다. 채팅을 다시 열어 주세요.', content: '' };
      }
      const fmIndex = Number.isInteger(chat.fmIndex) ? chat.fmIndex : -1;
      const activeGreeting = (fmIndex >= 0 && Array.isArray(char?.alternateGreetings) && char.alternateGreetings[fmIndex] !== undefined)
        ? String(char.alternateGreetings[fmIndex] ?? '')
        : String(char?.firstMessage ?? '');
      const ghostBudget = Math.min(this.maxContentChars, DEFAULT_GHOSTWRITE_CHAT_CHARS);
      const ref = buildReferenceChat(chat, {
        index: chatIndex,
        budget: ghostBudget,
        maxMessages: DEFAULT_GHOSTWRITE_MAX_MESSAGES,
      });
      return {
        ok: true,
        target: { ...t, targetKind: 'chat_input', fieldKey: 'input' },
        hostBinding: { charIndex, chatIndex, ...getChatBindingIdentity(chat, chatIndex, char), ...getCharIdentity(char) },
        label: `채팅 입력창 (${ref.name})`,
        content: '',
        charName: char?.name || '(이름 없음)',
        chatContext: {
          chatName: ref.name,
          messageCount: ref.messageCount,
          activeGreeting: activeGreeting.slice(0, 2500),
          authorNote: ref.authorNote,
          variables: ref.variables,
          variablesOmitted: ref.variablesOmitted,
          memorySummaries: ref.memorySummaries,
          memoryTruncated: ref.memoryTruncated,
          transcript: ref.transcript,
          omittedMessages: ref.omittedMessages,
          transcriptChars: ref.transcriptChars,
        },
      };
    }

    if (t.targetKind === 'chat_message') {
      const resolved = await resolveChatSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { chat, char, charIndex, chatIndex } = resolved;
      if (!chat) return { ok: false, reason: '활성 채팅을 찾을 수 없습니다.', content: '' };
      // In Chat.svelte, data-chat-index="-1" represents the active greeting (firstMessage or alternateGreetings[fmIndex])
      if (t.messageIndex === -1 && char) {
        const fmIndex = Number.isInteger(chat.fmIndex) ? chat.fmIndex : -1;
        if (fmIndex >= 0 && Array.isArray(char.alternateGreetings) && char.alternateGreetings[fmIndex] !== undefined) {
          return await this.readTargetSnapshot({
            ...t,
            screen: 'character',
            targetKind: 'char_alt_greeting',
            fieldKey: 'alternateGreetings',
            greetingIndex: fmIndex,
            messageIndex: undefined,
          }, options);
        }
        return await this.readTargetSnapshot({
          ...t,
          screen: 'character',
          targetKind: 'char_field',
          fieldKey: 'firstMessage',
          messageIndex: undefined,
        }, options);
      }
      const list = Array.isArray(chat.message) ? chat.message : [];
      const mReq = options?.requestBinding || null;
      const hasExplicitMsgIdx = Number.isInteger(t.messageIndex) && t.messageIndex >= 0;
      if (hasExplicitMsgIdx && t.messageIndex >= list.length) {
        return {
          ok: false,
          ...(mReq ? { code: 'TARGET_CHANGED' } : {}),
          reason: mReq
            ? '요청 처리 중 대상 채팅 메시지가 삭제되어 중단했습니다. 채팅을 다시 확인한 뒤 요청해 주세요.'
            : `대상 채팅 메시지 #${t.messageIndex + 1}을(를) 찾을 수 없습니다. (현재 ${list.length}개)`,
          content: '',
        };
      }
      const idx = hasExplicitMsgIdx
        ? t.messageIndex
        : (list.length > 0 ? list.length - 1 : null);
      const msg = idx !== null ? list[idx] : null;
      if (
        mReq &&
        Number.isInteger(mReq.messageIndex) &&
        (t.messageIndex === undefined || t.messageIndex === mReq.messageIndex)
      ) {
        if (!msg || idx !== mReq.messageIndex) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            reason: '요청 처리 중 대상 채팅 메시지가 삭제되었거나 순서가 변경되어 중단했습니다. 메시지를 다시 확인한 뒤 요청해 주세요.',
            content: '',
          };
        }
        const reqMsgPin = mReq.messagePin || {
          messageIndex: mReq.messageIndex,
          messageId: Object.hasOwn(mReq, 'messageId') ? mReq.messageId : null,
          ...(mReq.messageRole !== undefined ? { role: mReq.messageRole } : {}),
          ...(mReq.messageContentHash ? { dataHash: mReq.messageContentHash } : {}),
          ...(mReq.messageTime !== undefined ? { time: mReq.messageTime } : {}),
          ...(mReq.messageExactUniqueAtCapture !== undefined ? { exactUniqueAtCapture: mReq.messageExactUniqueAtCapture } : {}),
        };
        try {
          verifyMessagePin(chat, idx, reqMsgPin, '조회');
        } catch (err) {
          return {
            ok: false,
            code: err?.code || 'TARGET_CHANGED',
            reason: err.message,
            content: '',
          };
        }
      }
      const roleLabel = msg?.role === 'user' ? '유저' : '캐릭터';
      const startOffset = Math.max(0, list.length - 30);
      const messagePin = msg ? buildMessagePin(chat, idx) : null;
      return {
        ok: true,
        target: { ...t, fieldKey: 'data', messageIndex: idx },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(chat, chatIndex, char),
          messageIndex: idx,
          messageId: msg?.chatId || null,
          ...(messagePin
            ? {
                messagePin,
                messageRole: messagePin.role,
                messageContentHash: messagePin.dataHash,
                messageTime: messagePin.time,
                messageExactUniqueAtCapture: messagePin.exactUniqueAtCapture,
              }
            : {}),
          ...getCharIdentity(char),
        },
        label: msg ? `채팅 메시지 #${idx + 1} (${roleLabel})` : '채팅 메시지 (없음)',
        content: msg ? String(msg.data ?? '') : '',
        messageCount: list.length,
        messagesSummary: list.slice(startOffset).map((m, i) => ({
          index: startOffset + i,
          role: m?.role === 'user' ? '유저' : '캐릭터',
          preview: String(m?.data ?? '').replace(/\s+/g, ' ').trim().slice(0, 36),
        })),
        charName: char?.name || '(이름 없음)',
      };
    }

    if (t.targetKind === 'char_lorebook') {
      const resolved = await resolveCharSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { char, charIndex, crossCharacter } = resolved;
      const list = Array.isArray(char.globalLore) ? char.globalLore : [];
      const idx = Number.isInteger(t.loreIndex) ? t.loreIndex : null;
      const entry = idx !== null && list[idx] ? list[idx] : null;
      const fieldKey = t.fieldKey || 'content';
      const fieldErr = validateAllowedFieldKey('char_lorebook', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      const { loreSummary, foldersSummary, orphanedLoreIndices, orphanedLoreCount } = summarizeLoreList(list);
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        target: { ...t, loreIndex: idx, fieldKey, ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(entry ? { pinnedLore: buildPinnedLoreIdentity(entry, idx, list), pinnedLoreKind: 'char_lorebook' } : {}),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        label: entry ? `${prefix}캐릭터 로어북 #${idx + 1} (${entry.comment || '무제'})` : `${prefix}캐릭터 로어북 (${list.length}개)`,
        content: entry ? String(entry[fieldKey] ?? '') : '',
        entry,
        loreCount: list.length,
        loreSummary,
        foldersSummary,
        orphanedLoreIndices,
        orphanedLoreCount,
        ...(orphanedLoreCount > 0 && !crossCharacter ? {
          orphanedLoreScopeLabel: '캐릭터 로어북',
          orphanedLoreTarget: { targetKind: 'char_lorebook', loreScope: 'character' },
        } : {}),
      };
    }

    if (t.targetKind === 'chat_lorebook') {
      const resolved = await resolveChatSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { chat, char, charIndex, chatIndex, crossCharacter, crossChat } = resolved;
      const list = Array.isArray(chat.localLore) ? chat.localLore : [];
      const idx = Number.isInteger(t.loreIndex) ? t.loreIndex : null;
      const entry = idx !== null && list[idx] ? list[idx] : null;
      const fieldKey = t.fieldKey || 'content';
      const fieldErr = validateAllowedFieldKey('chat_lorebook', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      const { loreSummary, foldersSummary, orphanedLoreIndices, orphanedLoreCount } = summarizeLoreList(list);
      const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
      return {
        ok: true,
        target: {
          ...t,
          loreIndex: idx,
          fieldKey,
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex } : {}),
        },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(chat, chatIndex, char),
          ...getCharIdentity(char),
          ...(entry ? { pinnedLore: buildPinnedLoreIdentity(entry, idx, list), pinnedLoreKind: 'chat_lorebook' } : {}),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
        },
        label: entry ? `${prefix}채팅 로어북 #${idx + 1} (${entry.comment || '무제'})` : `${prefix}채팅 로어북 (${list.length}개)`,
        content: entry ? String(entry[fieldKey] ?? '') : '',
        entry,
        loreCount: list.length,
        loreSummary,
        foldersSummary,
        orphanedLoreIndices,
        orphanedLoreCount,
        ...(orphanedLoreCount > 0 && !crossCharacter && !crossChat ? {
          orphanedLoreScopeLabel: '채팅 로어북',
          orphanedLoreTarget: { targetKind: 'chat_lorebook', loreScope: 'chat' },
        } : {}),
      };
    }

    if (t.targetKind === 'char_lua') {
      const resolved = await resolveCharSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { char, charIndex, crossCharacter } = resolved;
      const lua = extractLuaFromTriggers(char.triggerscript);
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        target: { ...t, fieldKey: 'code', ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: { charIndex, ...getCharIdentity(char), ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}) },
        label: `${prefix}캐릭터 Lua 트리거 (${char.name || '무제'})`,
        content: lua.code,
        isLua: lua.isLua,
        hasOtherTriggers: lua.hasOtherTriggers,
        otherTriggerCount: lua.otherTriggerCount,
      };
    }

    if (t.targetKind === 'char_regex') {
      const resolved = await resolveCharSnap();
      if (!resolved.ok) return { ok: false, ...(resolved.code ? { code: resolved.code } : {}), reason: resolved.reason, content: '' };
      const { char, charIndex, crossCharacter } = resolved;
      const list = Array.isArray(char.customscript) ? char.customscript : [];
      const idx = Number.isInteger(t.regexIndex) ? t.regexIndex : null;
      const entry = idx !== null && list[idx] ? list[idx] : null;
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        target: { ...t, regexIndex: idx, ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(entry ? { pinnedRegex: buildPinnedRegexIdentity(entry, idx, list), pinnedRegexKind: 'char_regex' } : {}),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        label: entry ? `${prefix}캐릭터 정규식 #${idx + 1} (${entry.comment || '무제'})` : `${prefix}캐릭터 정규식 (${list.length}개)`,
        content: entry ? JSON.stringify(entry, null, 2) : '',
        entry,
        regexList: list.slice(0, 30),
        fullRegexList: list,
      };
    }

    if (t.targetKind === 'persona') {
      const { personas, selectedPersona, permissionDenied } = await this.readPersonas();
      if (permissionDenied) return { ok: false, reason: DB_PERMISSION_ERROR, content: '' };
      const idx = Number.isInteger(t.personaIndex) ? t.personaIndex : selectedPersona;
      const entry = personas[idx] ?? null;
      const fieldKey = t.fieldKey || 'personaPrompt';
      const fieldErr = validateAllowedFieldKey('persona', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      const pReq = options?.requestBinding || null;
      if (
        pReq &&
        (pReq.personaId || pReq.pinnedPersona || pReq.personaPromptHash) &&
        (t.personaIndex === undefined || idx === pReq.personaIndex)
      ) {
        if (pReq.personaId) {
          const idHits = personas.filter(p => p && String(p.id || '') === String(pReq.personaId)).length;
          if (!entry || String(entry.id || '') !== String(pReq.personaId) || idHits !== 1) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              reason: '요청 처리 중 페르소나 목록이 변경되어 중단했습니다. 대상 페르소나를 다시 확인한 뒤 요청해 주세요.',
              content: '',
            };
          }
        } else if (pReq.pinnedPersona && !pReq.pinnedPersona.id) {
          const fpHits = personas.filter(p => matchesPersonaEditIdentity(p, pReq.pinnedPersona.fingerprint)).length;
          if (
            pReq.pinnedPersona.exactUniqueAtCapture === false ||
            !entry ||
            !matchesPersonaEditIdentity(entry, pReq.pinnedPersona.fingerprint) ||
            fpHits !== 1
          ) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              reason: '요청 처리 중 ID 없는 페르소나 목록이나 원문이 변경되어 중단했습니다. 대상 페르소나를 다시 확인한 뒤 요청해 주세요.',
              content: '',
            };
          }
        } else if (pReq.personaPromptHash) {
          if (!entry || entry.id || hashTextExact(String(entry.personaPrompt ?? '')) !== pReq.personaPromptHash) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              reason: '요청 처리 중 페르소나 목록이나 원문이 변경되어 중단했습니다. 대상 페르소나를 다시 확인한 뒤 요청해 주세요.',
              content: '',
            };
          }
        }
      }
      return {
        ok: true,
        target: { ...t, personaIndex: idx, fieldKey },
        hostBinding: {
          personaIndex: idx,
          personaId: entry?.id || null,
          ...(entry ? {
            personaPromptHash: hashTextExact(String(entry.personaPrompt ?? '')),
            pinnedPersona: buildPinnedPersonaIdentity(entry, idx, personas),
          } : {}),
        },
        label: entry ? `페르소나 #${idx + 1} (${entry.name || '무제'})` : '페르소나 목록',
        content: entry ? String(entry[fieldKey] ?? '') : '',
        entry,
        personasSummary: personas.map((p, i) => ({
          index: i,
          id: p.id || '',
          name: p.name || '',
          note: p.note || '',
          selected: i === selectedPersona,
        })),
        selectedPersona,
      };
    }

    if (
      t.targetKind === 'module_field' ||
      t.targetKind === 'module_lorebook' ||
      t.targetKind === 'module_lua' ||
      t.targetKind === 'module_regex'
    ) {
      const { modules, enabledModules, permissionDenied } = await this.readModules();
      if (permissionDenied) return { ok: false, reason: DB_PERMISSION_ERROR, content: '' };
      const reqBinding = options?.requestBinding || null;
      const effMod = resolveEffectiveExplicitModuleIndex(null, t);
      if (effMod.hasExplicit && !effMod.valid) {
        return {
          ok: false,
          ...(effMod.raw === null ? { code: 'TARGET_CHANGED' } : {}),
          reason: effMod.raw === null
            ? '대상 모듈 인덱스(moduleIndex)가 null이어서 안전하게 특정할 수 없어 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)'
            : `대상 모듈 ${formatInvalidModuleIndex(effMod.raw)}을(를) 찾을 수 없습니다. (설치된 모듈 ${modules.length}개)`,
          content: '',
        };
      }
      const reqModSel = selectEffectiveModuleBindingWithPins(
        reqBinding,
        effMod.index,
        options?.readItemPins || null,
        options?.readLorePins || null
      );
      if (reqModSel?.conflict) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          reason: '요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 중단했습니다. 모듈을 다시 확인한 뒤 요청해 주세요.',
          content: '',
        };
      }
      let resolvedMod;
      let verifiedOwnerPin = null;
      if (reqModSel?.moduleId) {
        const hits = [];
        for (let mi = 0; mi < modules.length; mi++) {
          if (modules[mi] && modules[mi].id === reqModSel.moduleId) hits.push(mi);
        }
        if (hits.length !== 1) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            reason: hits.length > 1
              ? `동일한 ID를 가진 모듈이 중복되어 중단했습니다. (중복 ${hits.length}건)`
              : '요청/조회 이후 대상 모듈이 삭제되었거나 변경되어 중단했습니다. 모듈을 다시 확인한 뒤 요청해 주세요.',
            content: '',
          };
        }
        resolvedMod = { index: hits[0], matchedBy: 'pinned' };
      } else if (reqModSel?.ownerPin || reqModSel?.legacyMissingOwnerPin) {
        const checkIdx = Number.isInteger(reqModSel.index)
          ? reqModSel.index
          : (effMod.hasExplicit ? effMod.index : null);
        const v = verifyPinnedModuleOwnerAt(modules, checkIdx, reqModSel.ownerPin, '미리보기');
        if (!v.ok) {
          return { ok: false, code: 'TARGET_CHANGED', reason: v.error, content: '' };
        }
        resolvedMod = { index: checkIdx, matchedBy: 'pinned' };
        verifiedOwnerPin = reqModSel.ownerPin;
      } else {
        resolvedMod = resolveModuleIndex(modules, t, this._lastMatchedModuleId);
        if (resolvedMod.matchedBy === 'out_of_range') {
          return {
            ok: false,
            reason: `대상 모듈 #${Number(t.moduleIndex) + 1}을(를) 찾을 수 없습니다. (설치된 모듈 ${modules.length}개)`,
            content: '',
          };
        }
      }
      const modIdx = resolvedMod.index;
      const mod = modIdx !== null ? modules[modIdx] : null;
      if (!mod) return { ok: true, target: t, label: '설치된 모듈 없음', content: '', modulesSummary: [] };
      if (mod.id && (resolvedMod.matchedBy === 'explicit' || resolvedMod.matchedBy === 'dom_hints' || resolvedMod.matchedBy === 'pinned')) {
        this._lastMatchedModuleId = mod.id;
      }

      let content = '';
      let label = `모듈: ${mod.name}`;
      let entry = null;
      let isLua = false;
      let hasOtherTriggers = false;
      let otherTriggerCount = 0;
      let resolvedFieldKey = t.fieldKey;
      let resolvedLoreIdx = t.loreIndex;
      let resolvedRegexIdx = t.regexIndex;
      let loreCount;
      let loreSummary;
      let foldersSummary;
      let orphanedLoreIndices;
      let orphanedLoreCount;
      let regexList;

      if (t.targetKind === 'module_field') {
        const fieldKey = t.fieldKey || 'backgroundEmbedding';
        const fieldErr = validateAllowedFieldKey('module_field', fieldKey);
        if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
        resolvedFieldKey = fieldKey;
        content = String(mod[fieldKey] ?? '');
        const metaLabel = MODULE_FIELD_META[fieldKey]?.label || `모듈 · ${fieldKey}`;
        label = `${metaLabel} (${mod.name || '무제'})`;
      } else if (t.targetKind === 'module_lua') {
        const lua = extractLuaFromTriggers(mod.trigger);
        content = lua.code;
        isLua = lua.isLua;
        hasOtherTriggers = lua.hasOtherTriggers;
        otherTriggerCount = lua.otherTriggerCount;
        label = `모듈 Lua (${mod.name})`;
      } else if (t.targetKind === 'module_regex') {
        const list = Array.isArray(mod.regex) ? mod.regex : [];
        const rIdx = Number.isInteger(t.regexIndex) && list[t.regexIndex] ? t.regexIndex : null;
        resolvedRegexIdx = rIdx;
        entry = rIdx !== null ? list[rIdx] : null;
        content = entry ? JSON.stringify(entry, null, 2) : '';
        label = entry ? `모듈 정규식 (${mod.name} #${rIdx + 1})` : `모듈 정규식 (${mod.name}, ${list.length}개)`;
        regexList = list.slice(0, 30);
      } else {
        const list = Array.isArray(mod.lorebook) ? mod.lorebook : [];
        const lIdx = Number.isInteger(t.loreIndex) && list[t.loreIndex] ? t.loreIndex : null;
        resolvedLoreIdx = lIdx;
        entry = lIdx !== null ? list[lIdx] : null;
        const fieldKey = t.fieldKey || 'content';
        const fieldErr = validateAllowedFieldKey('module_lorebook', fieldKey);
        if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
        resolvedFieldKey = fieldKey;
        content = entry ? String(entry[fieldKey] ?? '') : '';
        const entryTitle = entry?.comment ? ` · ${entry.comment}` : '';
        label = entry ? `모듈 로어북 (${mod.name} #${lIdx + 1}${entryTitle})` : `모듈 로어북 (${mod.name}, ${list.length}개)`;
        loreCount = list.length;
        const summarized = summarizeLoreList(list);
        loreSummary = summarized.loreSummary;
        foldersSummary = summarized.foldersSummary;
        orphanedLoreIndices = summarized.orphanedLoreIndices;
        orphanedLoreCount = summarized.orphanedLoreCount;
      }

      const moduleUncertain = isUncertainModuleMatch(resolvedMod.matchedBy);
      if (!moduleUncertain && orphanedLoreCount === undefined) {
        const modOrphaned = findOrphanedLorebooks(mod.lorebook);
        if (modOrphaned.length > 0) {
          orphanedLoreIndices = modOrphaned;
          orphanedLoreCount = modOrphaned.length;
        }
      }

      const pinnedModuleOwner = !mod.id
        ? (isCompleteModuleOwnerPin(verifiedOwnerPin)
            ? { ...verifiedOwnerPin }
            : buildPinnedModuleOwner(modules, modIdx))
        : null;

      return {
        ok: true,
        target: {
          ...t,
          moduleIndex: modIdx,
          fieldKey: resolvedFieldKey,
          ...(t.targetKind === 'module_lorebook' ? { loreIndex: resolvedLoreIdx } : {}),
          ...(t.targetKind === 'module_regex' ? { regexIndex: resolvedRegexIdx } : {}),
        },
        hostBinding: {
          moduleIndex: modIdx,
          moduleId: mod.id || null,
          ...(pinnedModuleOwner ? { pinnedModuleOwner } : {}),
          ...(t.targetKind === 'module_lua' && pinnedModuleOwner
            ? { pinnedModuleLua: { ...pinnedModuleOwner } }
            : {}),
          ...(t.targetKind === 'module_lorebook' && entry
            ? { pinnedLore: buildPinnedLoreIdentity(entry, resolvedLoreIdx, mod.lorebook), pinnedLoreKind: 'module_lorebook' }
            : {}),
          ...(t.targetKind === 'module_regex' && entry
            ? { pinnedRegex: buildPinnedRegexIdentity(entry, resolvedRegexIdx, mod.regex), pinnedRegexKind: 'module_regex' }
            : {}),
        },
        moduleMatchedBy: resolvedMod.matchedBy,
        moduleUncertain,
        label,
        content,
        entry,
        isLua,
        hasOtherTriggers,
        otherTriggerCount,
        ...(loreSummary !== undefined ? { loreCount, loreSummary, foldersSummary } : {}),
        ...(orphanedLoreCount !== undefined ? { orphanedLoreIndices, orphanedLoreCount } : {}),
        ...(!moduleUncertain && orphanedLoreCount > 0 ? {
          orphanedLoreScopeLabel: `모듈 "${mod.name || '무제'}" 로어북`,
          orphanedLoreTarget: { targetKind: 'module_lorebook', loreScope: 'module', moduleIndex: modIdx },
        } : {}),
        ...(regexList !== undefined ? { regexList, fullRegexList: Array.isArray(mod.regex) ? mod.regex : [] } : {}),
        module: mod,
        modulesSummary: modules.map((m, i) => ({
          index: i,
          id: m.id,
          name: m.name,
          enabled: enabledModules.includes(m.id),
          loreCount: m.lorebook?.length ?? 0,
        })),
      };
    }

    if (t.targetKind === 'config') {
      const cfg = await this.readAllowedConfig();
      if (!cfg) return { ok: false, reason: DB_PERMISSION_ERROR, content: '' };
      const fieldKey = t.fieldKey || null;
      const fieldErr = validateAllowedFieldKey('config', fieldKey);
      if (fieldErr) return { ok: false, reason: fieldErr, content: '' };
      return {
        ok: true,
        target: { ...t, fieldKey },
        label: fieldKey ? (CONFIG_FIELD_META[fieldKey]?.label || `설정 · ${fieldKey}`) : 'RisuAI 설정 (허용 키)',
        content: fieldKey ? String(cfg[fieldKey] ?? '') : JSON.stringify(cfg, null, 2),
        config: cfg,
      };
    }

    if (t.targetKind === 'plugin_v3') {
      const catalog = await this.readPluginsCatalog({ includeScripts: false });
      const eligibility = catalog.permissionDenied
        ? { allowed: false, verifiedBy: null, reason: DB_PERMISSION_ERROR }
        : await this.verifyDirectPluginInstallEligibility();
      const selName = typeof t.pluginName === 'string' && t.pluginName.trim() ? t.pluginName.trim() : null;
      if (selName) {
        const loaded = await this.readPluginByName(selName);
        if (!loaded.ok) {
          return {
            ok: false,
            ...(loaded.permissionDenied ? { permissionDenied: true } : {}),
            reason: loaded.error,
            content: '',
            pluginsSummary: catalog.plugins,
            canDirectInstall: eligibility.allowed,
            directInstallReason: eligibility.reason || '',
          };
        }
        return {
          ok: true,
          target: { ...t, targetKind: 'plugin_v3', fieldKey: 'script', pluginName: loaded.meta.name },
          hostBinding: {
            pluginName: loaded.meta.name,
            pluginApiVersion: loaded.meta.version || null,
            pluginScriptHash: loaded.scriptHash,
          },
          label: `플러그인 개발 · ${loaded.meta.displayName || loaded.meta.name}${loaded.meta.isSelf ? ' (🔒 보호됨)' : ''}`,
          content: loaded.script,
          pluginMeta: loaded.meta,
          pluginsSummary: catalog.plugins,
          canDirectInstall: eligibility.allowed,
          directInstallReason: eligibility.reason || '',
        };
      }
      return {
        ok: true,
        target: { ...t, targetKind: 'plugin_v3', fieldKey: 'script', pluginName: null },
        hostBinding: null,
        label: '플러그인 개발 · 새 API v3 플러그인 (또는 목록에서 선택)',
        content: '',
        pluginsSummary: catalog.plugins,
        permissionDenied: catalog.permissionDenied,
        canDirectInstall: eligibility.allowed,
        directInstallReason: eligibility.reason || '',
      };
    }

    if (t.screen === 'chat') {
      try {
        const { char, charIndex } = await this.readActiveCharacter();
        if (char) {
          const orphanedCharLore = findOrphanedLorebooks(char.globalLore);
          return {
            ok: true,
            target: t,
            hostBinding: { charIndex, ...getCharIdentity(char) },
            label: `자유대화 · 채팅 화면 (${char.name || '이름 없음'})`,
            content: '',
            charName: char.name || '',
            ...(orphanedCharLore.length > 0 ? {
              orphanedLoreCount: orphanedCharLore.length,
              orphanedLoreIndices: orphanedCharLore,
              orphanedLoreScopeLabel: '캐릭터 로어북',
              orphanedLoreTarget: { targetKind: 'char_lorebook', loreScope: 'character' },
            } : {}),
          };
        }
      } catch {}
      return { ok: true, target: t, label: '자유대화 · 채팅 화면', content: '' };
    }

    return { ok: true, target: t, label: t.screenHint ? `자유대화 · ${t.screenHint}` : '자유대화', content: '' };
  }

  /**
   * Checks whether a live module lorebook/regex entry represents the same logical entry as a captured pin
   * (allowing content/out text drift on the same entry while rejecting different entries after delete/reorder).
   */
  matchesModuleEntryIdentity(entry, pin, targetKind) {
    if (!entry || typeof entry !== 'object' || !pin || typeof pin !== 'object') return false;
    if (targetKind === 'module_lorebook') {
      if (pin.id || entry.id) {
        return Boolean(pin.id && entry.id && String(entry.id) === String(pin.id));
      }
      if (!pin.fingerprint) return false;
      return matchesLoreEditIdentity(entry, pin.fingerprint, { includeContent: false });
    }
    if (targetKind === 'module_regex') {
      const fp = pin.fingerprint;
      if (!fp) return false;
      const inOk = fp.inHash !== undefined
        ? hashTextExact(String(entry.in ?? '')) === fp.inHash
        : String(entry.in ?? '') === String(fp.in ?? '');
      return (
        String(entry.comment ?? '') === fp.comment &&
        inOk &&
        String(entry.type || 'editdisplay') === fp.type &&
        String(entry.flag ?? '') === fp.flag &&
        Boolean(entry.ableFlag) === fp.ableFlag
      );
    }
    return true;
  }

  /**
   * Resolves and identity-verifies the exact committed text for open module editor DOM sync
   * (Apply, Undo, and manual refill). Refuses to sync whenever an entry moved, was deleted,
   * or no longer matches the pinned entry at the original `[data-risu-idx]` editor slot.
   */
  async readCommittedModuleSyncText(pinnedTarget, { requestBinding = null, syncMeta = null, forUndo = false } = {}) {
    if (!pinnedTarget || typeof pinnedTarget !== 'object') {
      return { ok: false, text: '', reason: '모듈 대상을 확인할 수 없어 입력칸 자동 채우기를 건너뛰었습니다.' };
    }
    const kind = pinnedTarget.targetKind;
    if (kind === 'module_lorebook') {
      if (!Number.isInteger(pinnedTarget.loreIndex) || pinnedTarget.loreIndex < 0) {
        return { ok: false, text: '', reason: '대상 로어북 인덱스를 확인할 수 없어 입력칸 채우기를 건너뛰었습니다.' };
      }
      if (syncMeta && Number.isInteger(syncMeta.resolvedIndex) && syncMeta.resolvedIndex !== pinnedTarget.loreIndex) {
        return {
          ok: false,
          text: '',
          reason: '대상 로어북 항목의 순서가 변경되어 열려 있는 입력칸 위치를 안전하게 특정할 수 없어 채우기를 건너뛰었습니다.',
        };
      }
    } else if (kind === 'module_regex') {
      if (!Number.isInteger(pinnedTarget.regexIndex) || pinnedTarget.regexIndex < 0) {
        return { ok: false, text: '', reason: '대상 정규식 인덱스를 확인할 수 없어 입력칸 채우기를 건너뛰었습니다.' };
      }
      if (syncMeta && syncMeta.isUpdate === false) {
        return { ok: false, text: '', reason: '새로 추가한 정규식은 열려 있는 기존 입력칸에 자동 채우지 않습니다.' };
      }
      if (syncMeta && Number.isInteger(syncMeta.resolvedIndex) && syncMeta.resolvedIndex !== pinnedTarget.regexIndex) {
        return {
          ok: false,
          text: '',
          reason: '대상 정규식 항목의 순서가 변경되어 열려 있는 입력칸 위치를 안전하게 특정할 수 없어 채우기를 건너뛰었습니다.',
        };
      }
    }

    const snap = await this.readTargetSnapshot(
      pinnedTarget,
      requestBinding ? { requestBinding } : {}
    );
    if (!snap?.ok) {
      return {
        ok: false,
        text: '',
        reason: snap?.reason || '모듈 최신 본문을 불러오지 못해 입력칸 자동 채우기를 건너뛰었습니다.',
      };
    }

    if (kind === 'module_lorebook') {
      if (!snap.entry || snap.target?.loreIndex !== pinnedTarget.loreIndex) {
        return {
          ok: false,
          text: '',
          reason: '대상 로어북 항목이 삭제되었거나 위치가 변경되어 입력칸 채우기를 건너뛰었습니다.',
        };
      }
      const expectedPin = forUndo
        ? (requestBinding?.pinnedLore || null)
        : (syncMeta?.committedPin || null);
      if (expectedPin) {
        if (!matchesPinnedLoreEntry(snap.entry, expectedPin)) {
          return {
            ok: false,
            text: '',
            reason: '현재 위치의 로어북 항목이 대상 항목과 달라 다른 항목 덮어쓰기를 막기 위해 입력칸 채우기를 건너뛰었습니다.',
          };
        }
      } else if (!forUndo && requestBinding?.pinnedLore) {
        const prePin = requestBinding.pinnedLore;
        const idOk = prePin.id
          ? String(snap.entry.id || '') === prePin.id
          : (!snap.entry.id && prePin.fingerprint && matchesLoreEditIdentity(snap.entry, prePin.fingerprint, { includeContent: false }));
        if (!idOk) {
          return {
            ok: false,
            text: '',
            reason: '현재 위치의 로어북 항목이 대상 항목과 달라 다른 항목 덮어쓰기를 막기 위해 입력칸 채우기를 건너뛰었습니다.',
          };
        }
      }
      return { ok: true, text: String(snap.content ?? '') };
    }

    if (kind === 'module_regex') {
      if (!snap.entry || snap.target?.regexIndex !== pinnedTarget.regexIndex) {
        return {
          ok: false,
          text: '',
          reason: '대상 정규식 항목이 삭제되었거나 위치가 변경되어 입력칸 채우기를 건너뛰었습니다.',
        };
      }
      const expectedPin = forUndo
        ? (requestBinding?.pinnedRegex || null)
        : (syncMeta?.committedPin || null);
      if (expectedPin?.fingerprint) {
        if (!matchesRegexFingerprint(snap.entry, expectedPin.fingerprint)) {
          return {
            ok: false,
            text: '',
            reason: '현재 위치의 정규식 항목이 대상 항목과 달라 다른 항목 덮어쓰기를 막기 위해 입력칸 채우기를 건너뛰었습니다.',
          };
        }
      } else if (!forUndo && requestBinding?.pinnedRegex?.fingerprint) {
        const fp = requestBinding.pinnedRegex.fingerprint;
        const inOk = fp.inHash !== undefined
          ? hashTextExact(String(snap.entry.in ?? '')) === fp.inHash
          : String(snap.entry.in ?? '') === String(fp.in ?? '');
        const nonOutOk =
          String(snap.entry.comment ?? '') === fp.comment &&
          inOk &&
          String(snap.entry.type || 'editdisplay') === fp.type &&
          String(snap.entry.flag ?? '') === fp.flag &&
          Boolean(snap.entry.ableFlag) === fp.ableFlag;
        if (!nonOutOk) {
          return {
            ok: false,
            text: '',
            reason: '현재 위치의 정규식 항목이 대상 항목과 달라 다른 항목 덮어쓰기를 막기 위해 입력칸 채우기를 건너뛰었습니다.',
          };
        }
      }
      return { ok: true, text: String(snap.entry?.out ?? '') };
    }

    return { ok: true, text: String(snap.content ?? '') };
  }

  // ---------------------------------------------------------------------------------------------
  // Undo journal. Every write goes through a _commit* helper, which stores the JSON operations
  // (src/undo-journal.js) that turn the previous entity state into the written one. Records are
  // serialisable (exportUndoState / importUndoState), can be grouped, and revert with guards.
  // ---------------------------------------------------------------------------------------------

  get maxUndo() { return this.maxUndoUnits; }
  set maxUndo(n) { this.maxUndoUnits = n; }

  /** Undo units in stack order: a group of records counts as one unit. */
  _undoUnits() {
    const units = [];
    for (const rec of this.undoStack) {
      const last = units[units.length - 1];
      if (rec.groupId && last && last.groupId === rec.groupId) last.records.push(rec);
      else units.push({ groupId: rec.groupId || null, records: [rec] });
    }
    return units;
  }

  undoUnitCount() {
    return this._undoUnits().length;
  }

  /** Label of what the next global undo would revert (for the UI). */
  peekUndoLabel() {
    const units = this._undoUnits();
    const top = units[units.length - 1];
    if (!top) return '';
    if (top.groupId && top.records.length > 1) {
      return `${top.records[0].groupLabel || '묶음 적용'} (${top.records.length}건)`;
    }
    return top.records[0].label;
  }

  _emitUndoChange(info = {}) {
    if (typeof this.onUndoChange === 'function') {
      try { this.onUndoChange(info); } catch {}
    }
  }

  _enforceUndoLimits() {
    const labels = [];
    const ids = [];
    const totalSize = () => this.undoStack.reduce((sum, r) => sum + (r.size || 0), 0);
    let units = this._undoUnits();
    while (units.length > 1 && (units.length > this.maxUndoUnits || totalSize() > this.maxUndoBytes)) {
      const oldest = units.shift();
      for (const rec of oldest.records) {
        const at = this.undoStack.indexOf(rec);
        if (at !== -1) this.undoStack.splice(at, 1);
        labels.push(rec.label);
        ids.push(rec.id);
      }
    }
    return { labels, ids };
  }

  _utf8ByteLength(str) {
    const text = String(str ?? '');
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text).length;
    }
    return text.length * 2;
  }

  _recordChange(entity, ops, label, opts = {}) {
    const change = { entity, ops };
    const size = this._utf8ByteLength(JSON.stringify(change));
    if (opts.appendTo) {
      const existing = this.undoStack.find(r => r.id === opts.appendTo);
      if (existing) {
        existing.changes.push(change);
        existing.size = (existing.size || 0) + size;
        this._emitUndoChange({});
        return existing.id;
      }
    }
    const record = {
      id: makeUuid(),
      timestamp: Date.now(),
      label: String(label || '변경'),
      groupId: this._activeGroup?.id || null,
      groupLabel: this._activeGroup?.label || null,
      changes: [change],
      size,
    };
    this.undoStack.push(record);
    const { labels: evicted, ids: evictedIds } = this._enforceUndoLimits();
    this._emitUndoChange({ evicted, evictedIds });
    return record.id;
  }

  async _commitCharacterAt(char, charIndex, nextChar, label, opts = {}) {
    let ops = diffValues(char, nextChar);
    if (ops.length === 0 && typeof opts.rebaseLive !== 'function' && !(opts.verifyEvenIfEmpty && typeof opts.verifyLive === 'function')) {
      return null;
    }
    const isCross = Boolean(opts.crossCharacter);
    const expectedIdentity = {
      ...(Number.isInteger(charIndex) ? { charIndex } : {}),
      ...getCharIdentity(char),
    };
    let liveChar = null;
    let verifiedWriteIndex = Number.isInteger(charIndex) && charIndex >= 0 ? charIndex : null;
    if (isCross) {
      if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
        const live = await this._getCharacterAt(charIndex);
        if (!live || !isSameCharacter(live, charIndex, expectedIdentity)) {
          throw targetChangedError('저장 직전 대상 캐릭터가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
        liveChar = live;
      }
    } else {
      const live = await this.readActiveCharacter();
      if (
        !live.char ||
        !isSameCharacter(live.char, live.charIndex, expectedIdentity) ||
        (Number.isInteger(charIndex) && Number.isInteger(live.charIndex) && live.charIndex !== charIndex)
      ) {
        throw targetChangedError('저장 직전 활성 캐릭터가 변경되어 저장을 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.');
      }
      liveChar = live.char;
      if (Number.isInteger(live.charIndex) && live.charIndex >= 0) {
        verifiedWriteIndex = live.charIndex;
      }
      // Re-read the exact slot at verifiedWriteIndex so a `[A, B] -> [B, A]` reorder while
      // active index stays 0 cannot overwrite B with A (H1).
      if (
        verifiedWriteIndex !== null &&
        this.hasCapability('getCharacterFromIndex') &&
        typeof this.api.getCharacterFromIndex === 'function'
      ) {
        let liveAtSlot;
        let hasGetAt = true;
        try {
          liveAtSlot = await this.api.getCharacterFromIndex(verifiedWriteIndex);
        } catch (err) {
          if (isMissingMethodError(err)) hasGetAt = false;
          else throw err;
        }
        if (hasGetAt) {
          if (!liveAtSlot || !isSameCharacter(liveAtSlot, verifiedWriteIndex, expectedIdentity)) {
            throw targetChangedError('저장 직전 활성 캐릭터 슬롯의 소유자가 변경되어 저장을 중단했습니다. 원래 캐릭터를 확인한 뒤 다시 시도해 주세요.');
          }
          liveChar = liveAtSlot;
        }
      }
    }
    const applyRebaseOnLive = (targetLive) => {
      if (typeof opts.verifyLive === 'function') {
        opts.verifyLive(targetLive);
      }
      if (typeof opts.rebaseLive === 'function') {
        const nextRebased = opts.rebaseLive(targetLive);
        return { value: nextRebased, ops: diffValues(targetLive, nextRebased) };
      }
      if (ops.length > 0) {
        const forwardOps = diffValues(char, nextChar, [], [], { anchorFrom: 'before' });
        const rebased = applyOps(targetLive, forwardOps);
        if (!rebased.ok) {
          throw targetChangedError('저장 직전 대상 캐릭터 내용이 동시에 변경되어 저장을 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.');
        }
        return { value: rebased.value, ops: diffValues(targetLive, rebased.value) };
      }
      return { value: nextChar, ops };
    };
    let charToWrite = nextChar;
    const useIndexWrite =
      verifiedWriteIndex !== null &&
      this.hasCapability('setCharacterToIndex') &&
      typeof this.api.setCharacterToIndex === 'function';
    if (useIndexWrite || isCross) {
      if (liveChar) {
        const rebased = applyRebaseOnLive(liveChar);
        charToWrite = rebased.value;
        ops = rebased.ops;
        if (ops.length === 0) return null;
      }
      if (ops.length === 0) return null;
      await this._setCharacterAt(useIndexWrite ? verifiedWriteIndex : charIndex, charToWrite);
    } else {
      // Re-verify active character & slot right before `_setCharacter()` fallback AND rebase onto
      // this final snapshot so concurrent edits during `getCharacterFromIndex` are preserved (H1).
      const preWriteActive = await this.readActiveCharacter();
      if (
        !preWriteActive.char ||
        !isSameCharacter(preWriteActive.char, preWriteActive.charIndex, expectedIdentity) ||
        (verifiedWriteIndex !== null && Number.isInteger(preWriteActive.charIndex) && preWriteActive.charIndex !== verifiedWriteIndex)
      ) {
        throw targetChangedError('저장 직전 활성 캐릭터가 변경되어 저장을 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.');
      }
      const rebased = applyRebaseOnLive(preWriteActive.char);
      charToWrite = rebased.value;
      ops = rebased.ops;
      if (ops.length === 0) return null;
      await this._setCharacter(charToWrite);
    }
    return this._recordChange(
      {
        type: 'char',
        binding: {
          charIndex: verifiedWriteIndex !== null ? verifiedWriteIndex : charIndex,
          ...getCharIdentity(char),
          ...(isCross ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
      },
      ops,
      label,
      opts
    );
  }

  async _commitCharacter(char, charIndex, nextChar, label, opts = {}) {
    return await this._commitCharacterAt(char, charIndex, nextChar, label, opts);
  }

  async _commitChat(chat, charIndex, chatIndex, nextChat, label, opts = {}) {
    let ops = diffValues(chat, nextChat);
    if (ops.length === 0 && typeof opts.rebaseLive !== 'function') {
      return null;
    }
    const isCrossChar = Boolean(opts.crossCharacter);
    const isCrossChat = Boolean(opts.crossChat || isCrossChar);
    const ownerCharBefore = opts.char || null;
    let ownerChar = ownerCharBefore;
    let identity = ownerChar ? getCharIdentity(ownerChar) : { charId: null, charName: null };
    if (!ownerChar || (!identity.charId && !identity.charName)) {
      try {
        ownerChar = isCrossChar ? await this._getCharacterAt(charIndex) : await this._getCharacter();
        identity = getCharIdentity(ownerChar);
      } catch {}
    }
    const verifyLiveOwner = async () => {
      if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
        let liveOwner;
        let hasGetAt = true;
        try {
          liveOwner = await this.api.getCharacterFromIndex(charIndex);
        } catch (err) {
          if (isMissingMethodError(err)) hasGetAt = false;
          else throw err;
        }
        if (hasGetAt) {
          if (
            !liveOwner ||
            ((identity.charId || identity.charName) && !isSameCharacter(liveOwner, charIndex, { charIndex, ...identity }))
          ) {
            throw targetChangedError('저장 직전 대상 채팅의 소유 캐릭터가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
          }
          return liveOwner;
        }
      }
      if (!isCrossChar) {
        const liveAct = await this.readActiveCharacter();
        if (
          !liveAct.char ||
          (Number.isInteger(liveAct.charIndex) && liveAct.charIndex !== charIndex) ||
          ((identity.charId || identity.charName) && !isSameCharacter(liveAct.char, liveAct.charIndex, { charIndex, ...identity }))
        ) {
          throw targetChangedError('저장 직전 대상 채팅의 소유 캐릭터가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
        return liveAct.char;
      }
      return null;
    };
    let chatToWrite = nextChat;
    let liveChat = null;
    const liveVerifyBinding = opts.expectedChatBinding || (
      chat?.id
        ? { chatId: chat.id }
        : getChatBindingIdentity(chat, chatIndex, ownerCharBefore || ownerChar)
    );
    if (Number.isInteger(charIndex) && charIndex >= 0 && Number.isInteger(chatIndex) && chatIndex >= 0) {
      const preOwner = await verifyLiveOwner();
      if (preOwner) ownerChar = preOwner;

      let hasGetChatApi = false;
      if (typeof this.api.getChatFromIndex === 'function') {
        hasGetChatApi = true;
        try {
          liveChat = await this.api.getChatFromIndex(charIndex, chatIndex);
        } catch (err) {
          if (isMissingMethodError(err)) hasGetChatApi = false;
          else throw err;
        }
      }
      if (hasGetChatApi) {
        if (!liveChat || liveChat._placeholder || isColdStoredChat(liveChat)) {
          throw targetChangedError('저장 직전 대상 채팅을 확인할 수 없거나(삭제·미로드·재정렬) 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
        // Re-verify owning character AFTER `getChatFromIndex` returns so a character swap during
        // chat fetch cannot silently write into another character's same-ID/same-content chat (H2),
        // and strictly validate `postOwner.chats[chatIndex]` (rejecting null, cold-stored, ID
        // presence/absence mismatch, and duplicate ID-less placeholders, H1/H2).
        const postOwner = await verifyLiveOwner();
        if (postOwner) {
          ownerChar = postOwner;
          liveChat = validatePostOwnerChatSlot(postOwner, chatIndex, liveChat, liveVerifyBinding, '저장');
        }
      } else {
        // Host lacks `getChatFromIndex`: use the freshly read `ownerChar.chats[chatIndex]` with
        // the exact same identity verification, `verifyLive`, `rebaseLive`, and `applyOps` (H3).
        liveChat = ownerChar?.chats?.[chatIndex] ?? null;
        if (!liveChat || liveChat._placeholder || isColdStoredChat(liveChat)) {
          throw targetChangedError('저장 직전 대상 채팅을 확인할 수 없거나(삭제·미로드·재정렬) 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
      }
      this._verifyPinnedChatIdentity(liveChat, chatIndex, ownerChar, liveVerifyBinding, '저장', { allowAppendedMessages: true });
      if (typeof opts.verifyLive === 'function') {
        opts.verifyLive(liveChat, ownerChar);
      }
      if (typeof opts.rebaseLive === 'function') {
        chatToWrite = opts.rebaseLive(liveChat);
        ops = diffValues(liveChat, chatToWrite);
        if (ops.length === 0) return null;
      } else {
        const forwardOps = diffValues(chat, nextChat, [], [], { anchorFrom: 'before' });
        const rebased = applyOps(liveChat, forwardOps);
        if (!rebased.ok) {
          throw targetChangedError('저장 직전 대상 채팅 내용이 동시에 변경되어 저장을 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.');
        }
        chatToWrite = rebased.value;
      }
    }
    if (ops.length === 0) return null;
    const setRes = await this._setChat(charIndex, chatIndex, chatToWrite, {
      expectedCharIdentity: identity,
      expectedChatBinding: liveVerifyBinding,
      baseChat: liveChat || chat,
      ownerChar,
      verifyLive: opts.verifyLive,
      rebaseLive: opts.rebaseLive,
    });
    // Derive final Undo ops, post-write pins, and chat identity transitions from the ACTUAL
    // base & committed chat saved by `_setChat` (handles fallback character-write rebasing, R26 H2).
    const finalBaseChat = setRes?.baseChat || liveChat || chat;
    const finalCommittedChat = setRes?.committedChat || chatToWrite;
    const finalOwnerChar = setRes?.ownerChar || ownerChar;
    if (setRes?.rebasedInFallback) {
      ops = diffValues(finalBaseChat, finalCommittedChat);
      if (ops.length === 0) return null;
    }
    const postMessagePin = typeof opts.buildPostMessagePin === 'function'
      ? opts.buildPostMessagePin(finalCommittedChat)
      : null;
    const postMemoryPin = typeof opts.buildPostMemoryPin === 'function'
      ? opts.buildPostMemoryPin(finalCommittedChat, finalBaseChat)
      : null;
    let postChatIdentity;
    if (finalCommittedChat?.id || finalBaseChat?.id || chat?.id) {
      postChatIdentity = { chatId: finalCommittedChat?.id || finalBaseChat?.id || chat?.id };
    } else {
      const postOwnerForUniq = finalOwnerChar && Array.isArray(finalOwnerChar.chats)
        ? { ...finalOwnerChar, chats: finalOwnerChar.chats.map((c, i) => (i === chatIndex ? finalCommittedChat : c)) }
        : finalOwnerChar;
      postChatIdentity = getChatBindingIdentity(finalCommittedChat, chatIndex, postOwnerForUniq);
      if (this._trackChatTransition) {
        this._lastChatTransition = {
          charIndex,
          chatIndex,
          charId: identity.charId ?? null,
          charName: identity.charName ?? null,
          beforeFingerprint: buildChatFingerprint(finalBaseChat, chatIndex),
          afterIdentity: postChatIdentity,
        };
      }
    }
    return this._recordChange(
      {
        type: 'chat',
        chatIndex,
        binding: {
          charIndex,
          chatIndex,
          ...postChatIdentity,
          ...identity,
          ...(postMessagePin ? { postMessagePin } : {}),
          ...(postMemoryPin ? { postMemoryPin } : {}),
          ...(isCrossChar ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(isCrossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
        },
      },
      ops,
      label,
      opts
    );
  }

  async _commitDb(before, next, label, opts = {}) {
    const ops = diffValues(before, next);
    await this.writeDbSubset(next);
    return this._recordChange({ type: 'db', keys: Object.keys(next) }, ops, label, opts);
  }

  async _commitModuleAt(prevModules, modIdx, nextMod, label, opts = {}) {
    const prevMod = Array.isArray(prevModules) ? prevModules[modIdx] : null;
    if (!prevMod) throw new Error('대상 모듈을 찾을 수 없습니다.');
    let ops = diffValues(prevMod, nextMod);
    if (ops.length === 0 && typeof opts.rebaseLive !== 'function') {
      return null;
    }
    const { modules: liveModules, permissionDenied } = await this.readModules();
    if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
    const liveMod = Array.isArray(liveModules) ? liveModules[modIdx] : null;
    if (!liveMod) {
      throw targetChangedError('저장 직전 대상 모듈이 삭제되었거나 순서가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
    }
    if (prevMod.id) {
      if (liveMod.id !== prevMod.id) {
        throw targetChangedError('저장 직전 대상 모듈의 순서가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
      }
      const idHits = liveModules.filter(m => m && m.id === prevMod.id).length;
      if (idHits !== 1) {
        throw targetChangedError(`저장 직전 동일한 ID를 가진 모듈이 중복되어 저장을 중단했습니다. (중복 ${idHits}건)`);
      }
    } else {
      if (liveMod.id) {
        throw targetChangedError('저장 직전 ID 없는 대상 모듈이 다른 모듈로 교체되어 저장을 중단했습니다. 다시 시도해 주세요.');
      }
      const ownerPin = opts.pinnedModuleOwner || opts.pinnedModuleLua || buildPinnedModuleOwner(prevModules, modIdx);
      const v = verifyPinnedModuleOwnerAt(liveModules, modIdx, ownerPin, '저장');
      if (!v.ok) throw targetChangedError(v.error);
    }
    if (typeof opts.verifyLive === 'function') {
      opts.verifyLive(liveMod);
    }
    let modToWrite = nextMod;
    if (typeof opts.rebaseLive === 'function') {
      modToWrite = opts.rebaseLive(liveMod);
      ops = diffValues(liveMod, modToWrite);
      if (ops.length === 0) return null;
    } else {
      const forwardOps = diffValues(prevMod, nextMod, [], [], { anchorFrom: 'before' });
      const rebased = applyOps(liveMod, forwardOps);
      if (!rebased.ok) {
        throw targetChangedError('저장 직전 대상 모듈 내용이 동시에 변경되어 저장을 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.');
      }
      modToWrite = rebased.value;
      ops = diffValues(liveMod, modToWrite);
      if (ops.length === 0) return null;
    }
    const updatedModules = clone(liveModules);
    updatedModules[modIdx] = modToWrite;
    const postModuleOwnerPin = !modToWrite.id ? buildPinnedModuleOwner(updatedModules, modIdx) : null;
    if (this._trackChatTransition && !modToWrite.id && postModuleOwnerPin) {
      this._lastModuleTransition = {
        moduleIndex: modIdx,
        beforePin: opts.pinnedModuleOwner || opts.pinnedModuleLua || buildPinnedModuleOwner(prevModules, modIdx),
        afterPin: postModuleOwnerPin,
      };
    }
    const dbOps = diffValues({ modules: liveModules }, { modules: updatedModules });
    await this.writeDbSubset({ modules: updatedModules });
    return this._recordChange(
      {
        type: 'db',
        keys: ['modules'],
        moduleIndex: modIdx,
        moduleId: modToWrite.id || null,
        ...(postModuleOwnerPin ? { postModuleOwnerPin } : {}),
      },
      dbOps,
      label,
      opts
    );
  }

  /** Applies several proposals as one undo unit. */
  async runGroup(label, fn) {
    if (this._activeGroup) {
      const result = await fn();
      return { groupId: this._activeGroup.id, result };
    }
    this._activeGroup = { id: makeUuid(), label: String(label || '묶음 적용') };
    const groupId = this._activeGroup.id;
    try {
      const result = await fn();
      return { groupId, result };
    } finally {
      this._activeGroup = null;
    }
  }

  async _revertRecord(record) {
    let reverted = 0;
    const conflicts = [];
    for (let n = record.changes.length - 1; n >= 0; n--) {
      const { entity, ops } = record.changes[n];
      if (!Array.isArray(ops) || ops.length === 0) continue;

      if (entity.type === 'char') {
        let latest = null;
        let resolvedCharIdx = null;
        let saveCrossIndex = null;
        if (entity.binding?.crossCharacter) {
          const resolved = await this._resolveTargetCharacter({}, entity.binding, '되돌리기');
          latest = resolved.char;
          resolvedCharIdx = resolved.charIndex;
          if (resolved.crossCharacter) saveCrossIndex = resolved.charIndex;
        } else {
          const { char: activeChar, charIndex: activeIdx } = await this.readActiveCharacter();
          if (activeChar && (!entity.binding || isSameCharacter(activeChar, activeIdx, entity.binding))) {
            latest = activeChar;
            resolvedCharIdx = activeIdx;
          } else if (
            entity.binding &&
            Number.isInteger(entity.binding.charIndex) &&
            this.hasCapability('getCharacterFromIndex') &&
            this.hasCapability('setCharacterToIndex')
          ) {
            const byIdx = await this._getCharacterAt(entity.binding.charIndex);
            if (byIdx && isSameCharacter(byIdx, entity.binding.charIndex, entity.binding)) {
              latest = byIdx;
              resolvedCharIdx = entity.binding.charIndex;
              saveCrossIndex = entity.binding.charIndex;
            }
          }
          if (!latest) {
            const fallback = await this._requireSameActiveCharacter(entity.binding, '되돌리기');
            latest = fallback.char;
            resolvedCharIdx = fallback.charIndex;
          } else if (entity.binding?.charId) {
            const uniq = await this._resolvePinnedCharacterById(entity.binding.charId, '되돌리기', { knownIndex: resolvedCharIdx });
            if (!uniq.ok) throw targetChangedError(uniq.error);
            if (saveCrossIndex !== null || uniq.crossCharacter) {
              const postChar = await this._getCharacterAt(uniq.charIndex);
              if (!postChar || (postChar.chaId ?? postChar.id ?? null) !== entity.binding.charId) {
                throw targetChangedError('되돌리기 검증 도중 대상 캐릭터가 변경되어 중단했습니다.');
              }
              latest = postChar;
              saveCrossIndex = uniq.charIndex;
            } else {
              const postActive = await this.readActiveCharacter();
              if (
                !postActive.char ||
                (postActive.char.chaId ?? postActive.char.id ?? null) !== entity.binding.charId ||
                (Number.isInteger(postActive.charIndex) && postActive.charIndex !== uniq.charIndex)
              ) {
                throw targetChangedError('되돌리기 검증 도중 다른 캐릭터로 전환되어 중단했습니다.');
              }
              latest = postActive.char;
              if (Number.isInteger(postActive.charIndex) && postActive.charIndex >= 0) {
                resolvedCharIdx = postActive.charIndex;
              }
            }
          }
        }
        const verifiedUndoIdx = saveCrossIndex !== null
          ? saveCrossIndex
          : (Number.isInteger(resolvedCharIdx) && resolvedCharIdx >= 0 ? resolvedCharIdx : null);
        if (
          verifiedUndoIdx !== null &&
          this.hasCapability('getCharacterFromIndex') &&
          typeof this.api.getCharacterFromIndex === 'function'
        ) {
          let liveSlot;
          let hasGetAt = true;
          try {
            liveSlot = await this.api.getCharacterFromIndex(verifiedUndoIdx);
          } catch (err) {
            if (isMissingMethodError(err)) hasGetAt = false;
            else throw err;
          }
          if (hasGetAt) {
            if (
              !liveSlot ||
              (entity.binding && !isSameCharacter(liveSlot, verifiedUndoIdx, entity.binding)) ||
              (entity.binding?.charId && (liveSlot.chaId ?? liveSlot.id ?? null) !== entity.binding.charId)
            ) {
              throw targetChangedError('되돌리기 직전 대상 캐릭터 슬롯이 변경되어 중단했습니다.');
            }
            latest = liveSlot;
          }
        }
        const useIndexUndo =
          verifiedUndoIdx !== null &&
          this.hasCapability('setCharacterToIndex') &&
          typeof this.api.setCharacterToIndex === 'function';
        let res;
        if (useIndexUndo || saveCrossIndex !== null) {
          res = revertOps(latest, ops);
          if (res.reverted > 0) {
            await this._setCharacterAt(useIndexUndo ? verifiedUndoIdx : saveCrossIndex, res.value);
          }
        } else {
          const preUndoActive = await this.readActiveCharacter();
          if (
            !preUndoActive.char ||
            (entity.binding && !isSameCharacter(preUndoActive.char, preUndoActive.charIndex, entity.binding)) ||
            (entity.binding?.charId && (preUndoActive.char.chaId ?? preUndoActive.char.id ?? null) !== entity.binding.charId) ||
            (verifiedUndoIdx !== null && Number.isInteger(preUndoActive.charIndex) && preUndoActive.charIndex !== verifiedUndoIdx)
          ) {
            throw targetChangedError('되돌리기 직전 활성 캐릭터가 변경되어 중단했습니다.');
          }
          res = revertOps(preUndoActive.char, ops);
          if (res.reverted > 0) {
            await this._setCharacter(res.value);
          }
        }
        reverted += res.reverted;
        conflicts.push(...res.conflicts);
      } else if (entity.type === 'chat') {
        let targetCharIndex;
        let targetChatIndex = entity.chatIndex;
        let latestChat = null;
        let ownerChar = null;
        if (entity.binding?.crossCharacter || entity.binding?.crossChat) {
          const resolved = await this._resolveTargetChat(
            { targetCharIndex: entity.binding.charIndex, targetChatIndex: entity.chatIndex },
            entity.binding,
            '되돌리기'
          );
          targetCharIndex = resolved.charIndex;
          targetChatIndex = resolved.chatIndex;
          latestChat = resolved.chat;
          ownerChar = resolved.char;
        } else {
          const { char: activeChar, charIndex: activeIdx } = await this.readActiveCharacter();
          if (activeChar && (!entity.binding || isSameCharacter(activeChar, activeIdx, entity.binding))) {
            targetCharIndex = activeIdx;
            ownerChar = activeChar;
          } else if (
            entity.binding &&
            Number.isInteger(entity.binding.charIndex) &&
            this.hasCapability('getCharacterFromIndex') &&
            this.hasCapability('setChatToIndex')
          ) {
            const byIdx = await this._getCharacterAt(entity.binding.charIndex);
            if (byIdx && isSameCharacter(byIdx, entity.binding.charIndex, entity.binding)) {
              targetCharIndex = entity.binding.charIndex;
              ownerChar = byIdx;
            }
          }
          if (!ownerChar) {
            const fallback = await this._requireSameActiveCharacter(entity.binding, '되돌리기');
            targetCharIndex = fallback.charIndex;
            ownerChar = fallback.char;
          } else if (entity.binding?.charId) {
            const uniq = await this._resolvePinnedCharacterById(entity.binding.charId, '되돌리기', { knownIndex: targetCharIndex });
            if (!uniq.ok) throw targetChangedError(uniq.error);
            const postOwner = uniq.crossCharacter
              ? await this._getCharacterAt(uniq.charIndex)
              : (await this.readActiveCharacter()).char;
            if (!postOwner || (postOwner.chaId ?? postOwner.id ?? null) !== entity.binding.charId) {
              throw targetChangedError('되돌리기 검증 도중 대상 캐릭터가 변경되어 중단했습니다.');
            }
            targetCharIndex = uniq.charIndex;
            ownerChar = postOwner;
          }
          const pinnedChatId = entity.binding?.chatId || null;
          targetChatIndex = this._resolvePinnedChatIndex(
            ownerChar.chats,
            entity.chatIndex,
            pinnedChatId,
            '되돌리기'
          );
          latestChat = await this._readChatAt(targetCharIndex, targetChatIndex, ownerChar, { strict: true });
          if (!latestChat) throw new Error('되돌릴 채팅을 찾을 수 없습니다.');
          if (isColdStoredChat(latestChat)) {
            throw new Error(
              `되돌릴 채팅 #${targetChatIndex + 1}("${chatName(latestChat, targetChatIndex)}")은(는) 콜드 스토리지에 보관 중이라 되돌릴 수 없습니다. 먼저 채팅을 열어 복원해 주세요.`
            );
          }
        }
        if (!latestChat) throw new Error('되돌릴 채팅을 찾을 수 없습니다.');
        // Re-verify owning character AFTER chat fetch for BOTH normal and cross-chat Undo (H2),
        // falling back to `readActiveCharacter()` when `getCharacterFromIndex` is absent, and
        // adopt the fresher non-placeholder chat slot so concurrent appends/swaps are never lost (H1).
        let liveOwner = null;
        let hasGetAt = false;
        if (
          Number.isInteger(targetCharIndex) &&
          targetCharIndex >= 0 &&
          this.hasCapability('getCharacterFromIndex') &&
          typeof this.api.getCharacterFromIndex === 'function'
        ) {
          hasGetAt = true;
          try {
            liveOwner = await this.api.getCharacterFromIndex(targetCharIndex);
          } catch (err) {
            if (isMissingMethodError(err)) hasGetAt = false;
            else throw err;
          }
        }
        if (hasGetAt) {
          if (
            !liveOwner ||
            (entity.binding && !isSameCharacter(liveOwner, targetCharIndex, entity.binding)) ||
            (entity.binding?.charId && (liveOwner.chaId ?? liveOwner.id ?? null) !== entity.binding.charId)
          ) {
            throw targetChangedError('되돌리기 직전 대상 채팅의 소유 캐릭터가 변경되어 중단했습니다.');
          }
          ownerChar = liveOwner;
        } else if (!entity.binding?.crossCharacter) {
          const liveAct = await this.readActiveCharacter();
          if (
            !liveAct.char ||
            (Number.isInteger(targetCharIndex) && Number.isInteger(liveAct.charIndex) && liveAct.charIndex !== targetCharIndex) ||
            (entity.binding && !isSameCharacter(liveAct.char, liveAct.charIndex, entity.binding)) ||
            (entity.binding?.charId && (liveAct.char.chaId ?? liveAct.char.id ?? null) !== entity.binding.charId)
          ) {
            throw targetChangedError('되돌리기 직전 대상 채팅의 소유 캐릭터가 변경되어 중단했습니다.');
          }
          ownerChar = liveAct.char;
          liveOwner = liveAct.char;
        }
        if (liveOwner) {
          latestChat = validatePostOwnerChatSlot(liveOwner, targetChatIndex, latestChat, entity.binding, '되돌리기');
        }
        this._verifyPinnedChatIdentity(latestChat, targetChatIndex, ownerChar, entity.binding, '되돌리기', {
          allowAppendedMessages: true,
        });
        const assertJournalMessagePinAlignment = (chatSnap, verifiedMsgRes) => {
          if (!verifiedMsgRes || !Number.isInteger(verifiedMsgRes.index)) return;
          for (const op of ops) {
            if (!op || !Array.isArray(op.path) || op.path[0] !== 'message' || op.path.length < 2) continue;
            const slot = locate(chatSnap, ['message', op.path[1]], null, { strictUniqueId: true });
            if (!slot || slot.key !== verifiedMsgRes.index) {
              throw targetChangedError('되돌릴 대상 채팅 메시지의 위치/식별자가 저널 경로와 일치하지 않아 되돌리기를 중단했습니다.');
            }
          }
        };
        if (entity.binding?.postMessagePin) {
          const verifiedBaseMsg = verifyMessagePin(latestChat, entity.binding.postMessagePin.messageIndex, entity.binding.postMessagePin, '되돌리기', {
            forUndo: true,
          });
          assertJournalMessagePinAlignment(latestChat, verifiedBaseMsg);
        }
        if (entity.binding?.postMemoryPin) {
          verifyMemoryPin(latestChat, entity.binding.postMemoryPin, '되돌리기', { forUndo: true });
        }
        const res = revertOps(latestChat, ops);
        if (res.reverted > 0) {
          await this._setChat(targetCharIndex, targetChatIndex, res.value, {
            expectedCharIdentity: entity.binding || null,
            expectedChatBinding: entity.binding || null,
            baseChat: latestChat,
            verifyLive: (liveSlotChat) => {
              if (entity.binding?.postMessagePin) {
                const verifiedLiveMsg = verifyMessagePin(liveSlotChat, entity.binding.postMessagePin.messageIndex, entity.binding.postMessagePin, '되돌리기', {
                  forUndo: true,
                });
                assertJournalMessagePinAlignment(liveSlotChat, verifiedLiveMsg);
              }
              if (entity.binding?.postMemoryPin) {
                verifyMemoryPin(liveSlotChat, entity.binding.postMemoryPin, '되돌리기', { forUndo: true });
              }
            },
            rebaseLive: (liveSlotChat) => {
              if (entity.binding?.postMessagePin) {
                const verifiedLiveMsg = verifyMessagePin(liveSlotChat, entity.binding.postMessagePin.messageIndex, entity.binding.postMessagePin, '되돌리기', {
                  forUndo: true,
                });
                assertJournalMessagePinAlignment(liveSlotChat, verifiedLiveMsg);
              }
              const liveRes = revertOps(liveSlotChat, ops);
              const baseConflictIds = Array.isArray(res.conflictIdentities)
                ? res.conflictIdentities
                : res.conflicts.map(c => JSON.stringify([c?.path ?? '', c?.reason ?? '']));
              const liveConflictIds = Array.isArray(liveRes.conflictIdentities)
                ? liveRes.conflictIdentities
                : liveRes.conflicts.map(c => JSON.stringify([c?.path ?? '', c?.reason ?? '']));
              const conflictSetChanged =
                liveConflictIds.length !== baseConflictIds.length ||
                liveConflictIds.some((id, idx) => id !== baseConflictIds[idx]);
              if (liveRes.reverted !== res.reverted || conflictSetChanged) {
                throw targetChangedError('되돌리기 직전 대상 채팅 내용이 동시에 변경되어 되돌리기를 중단했습니다. 변경된 내용을 확인한 뒤 다시 시도해 주세요.');
              }
              return liveRes.value;
            },
          });
        }
        reverted += res.reverted;
        conflicts.push(...res.conflicts);
      } else if (entity.type === 'db') {
        const current = (await this.readDbSubset(entity.keys)) || {};
        if (entity.postModuleOwnerPin && Array.isArray(current.modules)) {
          const v = verifyPinnedModuleOwnerAt(current.modules, entity.moduleIndex, entity.postModuleOwnerPin, '되돌리기');
          if (!v.ok) throw targetChangedError(v.error);
        } else if (entity.moduleId && Array.isArray(current.modules)) {
          const idHits = current.modules.filter(m => m && m.id === entity.moduleId).length;
          if (idHits !== 1) {
            throw targetChangedError(
              idHits > 1
                ? `되돌리기 직전 동일한 ID를 가진 모듈이 중복되어 중단했습니다. (중복 ${idHits}건)`
                : '되돌릴 대상 모듈이 삭제되었거나 변경되어 중단했습니다.'
            );
          }
        }
        const scoped = {};
        for (const k of entity.keys) {
          if (Object.hasOwn(current, k)) scoped[k] = current[k];
        }
        const res = revertOps(scoped, ops);
        if (res.reverted > 0) {
          const partial = {};
          const clearedKeys = [];
          for (const k of entity.keys) {
            if (Object.hasOwn(res.value, k)) {
              partial[k] = res.value[k];
              if (res.value[k] === undefined && Object.hasOwn(scoped, k) && scoped[k] !== undefined) {
                clearedKeys.push(k);
              }
            } else if (Object.hasOwn(scoped, k)) {
              partial[k] = undefined;
              clearedKeys.push(k);
            }
          }
          if (Object.keys(partial).length > 0) {
            await this.writeDbSubset(partial);
            if (clearedKeys.length > 0) {
              const afterCheck = (await this.readDbSubset(clearedKeys)) || {};
              for (const rk of clearedKeys) {
                if (Object.hasOwn(afterCheck, rk) && afterCheck[rk] !== undefined) {
                  res.reverted = Math.max(0, res.reverted - 1);
                  res.conflicts.push({
                    path: rk,
                    reason: '호스트 setDatabase가 새로 추가된 설정 키의 삭제(undefined)를 반영하지 않아 복원을 완료할 수 없습니다.',
                  });
                }
              }
            }
          }
        }
        reverted += res.reverted;
        conflicts.push(...res.conflicts);
      } else if (entity.type === 'host_api') {
        const res = await revertHostApiRecord(this, entity, ops);
        reverted += res.reverted;
        conflicts.push(...res.conflicts);
      }
    }
    return { reverted, conflicts };
  }

  /**
   * Undoes one record (`undoId`), or — without an id — the most recent unit (a whole group if the
   * last change was applied as a group). Values the user changed afterwards are left alone and
   * reported in `conflicts`.
   */
  async undo(undoId = null) {
    if (this.undoStack.length === 0) throw new Error('되돌릴 내역이 없습니다.');
    let records;
    if (undoId) {
      const rec = this.undoStack.find(item => item.id === undoId);
      if (!rec) throw new Error('되돌릴 내역이 없습니다. (기록이 정리되었거나 이미 되돌렸습니다)');
      records = [rec];
    } else {
      const units = this._undoUnits();
      records = [...units[units.length - 1].records].reverse();
    }
    return this._undoRecords(records);
  }

  async undoGroup(groupId) {
    const records = this.undoStack.filter(r => r.groupId === groupId).reverse();
    if (records.length === 0) throw new Error('되돌릴 내역이 없습니다. (기록이 정리되었거나 이미 되돌렸습니다)');
    return this._undoRecords(records);
  }

  async _undoRecords(records) {
    const needsDbWrite = records.some(recordRequiresDbWrite);
    if (needsDbWrite) await this.ensureDbWritePermission();
    let undone = 0;
    let reverted = 0;
    let removedAny = false;
    const conflicts = [];
    const labels = [];
    const fullyRevertedIds = [];
    const partiallyRevertedIds = [];
    const conflictedIds = [];
    if (needsDbWrite) this._dbWriteVerifiedDepth++;
    try {
      for (const rec of records) {
        let res;
        try {
          res = await this._revertRecord(rec);
        } catch (err) {
          if (isPocketRisuDbWriteWaitedError(err)) {
            // Permission was just granted during the write; re-read fresh state and retry once.
            res = await this._revertRecord(rec);
          } else {
            throw err;
          }
        }
        const at = this.undoStack.indexOf(rec);
        if (at !== -1) {
          this.undoStack.splice(at, 1);
          removedAny = true;
        }
        reverted += res.reverted;
        conflicts.push(...res.conflicts);
        if (res.reverted > 0) {
          undone++;
          if (rec.id) {
            if (res.conflicts.length === 0) fullyRevertedIds.push(rec.id);
            else partiallyRevertedIds.push(rec.id);
          }
        } else if (res.conflicts.length > 0 && rec.id) {
          conflictedIds.push(rec.id);
        }
        labels.push(rec.label);
      }
    } finally {
      if (needsDbWrite) this._dbWriteVerifiedDepth--;
      if (removedAny) this._emitUndoChange({});
    }
    if (reverted === 0 && conflicts.length > 0) {
      /** @type {CodedError} */
      const err = new Error(
        `되돌리지 않았습니다: 적용 이후 값이 다시 변경되어 덮어쓰지 않았습니다 (${conflicts.slice(0, 3).map(c => c.path).join(', ')}). 이 기록은 목록에서 제거했습니다.`
      );
      err.code = 'UNDO_CONFLICT';
      err.undoRecordRemoved = true;
      err.conflictedIds = conflictedIds;
      throw err;
    }
    const label = records.length > 1 ? `${records[records.length - 1].groupLabel || '묶음 적용'} (${records.length}건)` : labels[0];
    return {
      ok: true,
      label,
      undone,
      reverted,
      conflicts,
      revertedIds: [...fullyRevertedIds],
      fullyRevertedIds,
      partiallyRevertedIds,
      conflictedIds,
    };
  }

  /**
   * Commits applied changes by clearing their undo records without modifying host data.
   * With no options, clears the entire undo history; pass `undoId` or `groupId` to commit a subset.
   */
  clearUndoHistory({ undoId = null, groupId = null } = {}) {
    if (this.undoStack.length === 0) {
      return { ok: true, clearedUnits: 0, clearedRecords: 0, clearedIds: [] };
    }
    const unitsBefore = this.undoUnitCount();
    let removed;
    if (undoId) {
      removed = this.undoStack.filter(r => r.id === undoId);
      this.undoStack = this.undoStack.filter(r => r.id !== undoId);
    } else if (groupId) {
      removed = this.undoStack.filter(r => r.groupId === groupId);
      this.undoStack = this.undoStack.filter(r => r.groupId !== groupId);
    } else {
      removed = this.undoStack;
      this.undoStack = [];
    }
    const clearedIds = removed.map(r => r.id);
    if (clearedIds.length === 0) {
      return { ok: true, clearedUnits: 0, clearedRecords: 0, clearedIds: [] };
    }
    const clearedUnits = Math.max(1, unitsBefore - this.undoUnitCount());
    this._emitUndoChange({ clearedIds, clearedUnits });
    return { ok: true, clearedUnits, clearedRecords: clearedIds.length, clearedIds };
  }

  exportUndoState() {
    return { version: 1, records: this.undoStack.map(r => ({ ...r })) };
  }

  importUndoState(state) {
    if (!state || state.version !== 1 || !Array.isArray(state.records)) return 0;
    const valid = state.records.filter(r =>
      r && typeof r.id === 'string' && typeof r.label === 'string' && Array.isArray(r.changes) &&
      r.changes.every(c => c && c.entity && typeof c.entity.type === 'string' && Array.isArray(c.ops))
    );
    this.undoStack = valid.map(r => ({
      ...r,
      size: this._utf8ByteLength(JSON.stringify(r.changes)),
    }));
    this._enforceUndoLimits();
    return this.undoStack.length;
  }

  /** @returns {Promise<HostActionResult>} */
  async _loadLorebookForPreview(scope, proposal, target, binding = null, pinOpts = null) {
    const crossHint = {
      targetCharIndex: proposal?.targetCharIndex ?? target?.targetCharIndex,
      targetChatIndex: proposal?.targetChatIndex ?? target?.targetChatIndex,
    };

    if (scope === 'chat') {
      let resolved;
      try {
        resolved = await this._resolveTargetChat(crossHint, binding, '미리보기');
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message };
      }
      const { chat, char, charIndex, chatIndex, crossCharacter, crossChat } = resolved;
      const list = Array.isArray(chat.localLore) ? chat.localLore : [];
      const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
      return {
        ok: true,
        list,
        scopeLabel: `${prefix}채팅 로어북`,
        target: {
          ...target,
          targetKind: 'chat_lorebook',
          loreScope: 'chat',
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex } : {}),
        },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(chat, chatIndex, char),
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
        },
      };
    }

    if (scope === 'module') {
      const { modules, permissionDenied } = await this.readModules();
      if (permissionDenied) return { ok: false, permissionDenied: true, error: DB_PERMISSION_ERROR };
      const hasExplicitPropMod = Boolean(proposal && Object.hasOwn(proposal, 'moduleIndex') && proposal.moduleIndex !== undefined);
      const modTarget = {
        ...target,
        targetKind: 'module_lorebook',
        moduleIndex: hasExplicitPropMod ? proposal.moduleIndex : target.moduleIndex,
        moduleDomHints: !hasExplicitPropMod ? target.moduleDomHints : undefined,
      };
      let modIdx = null;
      const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
      if (effMod.hasExplicit && !effMod.valid) {
        return {
          ok: false,
          ...(effMod.raw === null ? { code: 'TARGET_CHANGED' } : {}),
          error: effMod.raw === null
            ? '제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 미리보기를 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)'
            : `제안이 가리키는 모듈(${formatInvalidModuleIndex(effMod.raw)})이 올바르지 않습니다.`,
          target: modTarget,
        };
      }
      const modSel = pinOpts?.useConcreteBinding
        ? selectEffectiveModuleBinding(binding, null)
        : selectEffectiveModuleBindingWithPins(
            binding,
            effMod.index,
            pinOpts?.readItemPins || null,
            pinOpts?.readLorePins || null
          );
      if (modSel?.conflict) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: '요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 미리보기를 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
          target: modTarget,
        };
      }
      let verifiedOwnerPin = null;
      if (modSel?.moduleId) {
        const modHits = [];
        for (let i = 0; i < modules.length; i++) {
          if (modules[i] && modules[i].id === modSel.moduleId) modHits.push(i);
        }
        if (modHits.length === 1) {
          modIdx = modHits[0];
        } else if (modHits.length > 1) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `동일한 ID를 가진 모듈이 중복되어 미리보기를 중단했습니다. (중복 ${modHits.length}건)`,
            target: modTarget,
          };
        } else {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: '대상 모듈이 삭제되었거나 변경되어 미리보기를 중단했습니다. 다시 요청해 주세요.',
            target: modTarget,
          };
        }
      } else if (modSel?.ownerPin || modSel?.legacyMissingOwnerPin) {
        const checkIdx = effMod.hasExplicit ? effMod.index : modSel.index;
        const v = verifyPinnedModuleOwnerAt(modules, checkIdx, modSel.ownerPin, '미리보기');
        if (!v.ok) {
          return { ok: false, code: 'TARGET_CHANGED', error: v.error, target: modTarget };
        }
        modIdx = checkIdx;
        verifiedOwnerPin = modSel.ownerPin;
      }
      if (modIdx === null) {
        const resolvedMod = resolveModuleIndex(modules, modTarget, this._lastMatchedModuleId);
        modIdx = resolvedMod.index;
        if (isUncertainModuleMatch(resolvedMod.matchedBy)) {
          const mod = modIdx !== null ? modules[modIdx] : null;
          return {
            ok: false,
            moduleUncertain: true,
            error: MODULE_UNCERTAIN_ERROR,
            label: `모듈 로어북 (${mod?.name || '무제'})`,
            target: { ...modTarget, moduleIndex: modIdx, loreScope: 'module' },
          };
        }
      }
      const mod = modIdx !== null ? modules[modIdx] : null;
      if (!mod) return { ok: false, code: 'DEPENDENCY_MISSING', repreviewable: true, error: '대상 모듈을 찾을 수 없습니다.' };
      const list = Array.isArray(mod.lorebook) ? mod.lorebook : [];
      const resolvedOwnerPin = !mod.id
        ? (isCompleteModuleOwnerPin(verifiedOwnerPin)
            ? { ...verifiedOwnerPin }
            : buildPinnedModuleOwner(modules, modIdx))
        : null;
      return {
        ok: true,
        list,
        scopeLabel: `모듈 "${mod.name || '무제'}" 로어북`,
        target: { ...modTarget, moduleIndex: modIdx, loreScope: 'module' },
        hostBinding: {
          moduleIndex: modIdx,
          moduleId: mod.id || null,
          ...(resolvedOwnerPin ? { pinnedModuleOwner: resolvedOwnerPin } : {}),
        },
      };
    }

    let resolved;
    try {
      resolved = await this._resolveTargetCharacter(crossHint, binding, '미리보기');
    } catch (err) {
      return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message };
    }
    const { char, charIndex, crossCharacter } = resolved;
    const list = Array.isArray(char.globalLore) ? char.globalLore : [];
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    return {
      ok: true,
      list,
      scopeLabel: `${prefix}캐릭터 로어북`,
      target: {
        ...target,
        targetKind: 'char_lorebook',
        loreScope: 'character',
        ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
      },
      hostBinding: {
        charIndex,
        ...getCharIdentity(char),
        ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
      },
    };
  }

  /**
   * Every index or id a proposal names must exist before anything is previewed or written.
   * Kept in one place so that a new action cannot forget the check: a reference that does not
   * resolve must fail loudly, never be redirected to another item or stored as-is.
   */
  async _findReferenceError(proposal, target, options = {}) {
    const formatBadIndex = (raw) => (Number.isInteger(raw) ? `#${raw + 1}` : `"${String(raw)}"`);
    let modulesCache = null;
    const loadModules = async () => {
      if (!modulesCache) modulesCache = await this.readModules();
      return modulesCache;
    };

    /** @returns {Promise<HostActionResult>} */
    const loadTargetChar = async () => {
      try {
        const res = await this._resolveTargetCharacter(
          { targetCharIndex: proposal.targetCharIndex ?? target?.targetCharIndex },
          options?.hostBinding || null,
          '검증'
        );
        return { ok: true, ...res };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };

    const reqB = options?.requestBinding || target?.requestBinding || null;
    const itemPinsArg = options?.readItemPins || null;
    const lorePinsArg = options?.readLorePins || null;
    const hasInFlightCharPin = (rawCharIdx) => {
      if (options?.hostBinding || !Number.isInteger(rawCharIdx)) return false;
      if (proposal.action === 'delete_regex' || proposal.action === 'upsert_regex') {
        const sc = proposal.scope || (target?.targetKind === 'module_regex' ? 'module' : 'character');
        if (sc === 'character' && Number.isInteger(proposal.regexIndex)) {
          return Boolean(this._findInFlightItemPin('regex', proposal.regexIndex, { targetKind: 'char_regex', scope: 'character', charIndex: rawCharIdx }, reqB, itemPinsArg));
        }
      }
      if ((proposal.action === 'delete_greeting' || proposal.action === 'update_greeting') && Number.isInteger(proposal.greetingIndex)) {
        return Boolean(this._findInFlightItemPin('greeting', proposal.greetingIndex, { charIndex: rawCharIdx }, reqB, itemPinsArg));
      }
      if (proposal.action === 'update_field' && typeof proposal.field === 'string') {
        if (proposal.field === AUTHOR_NOTE_FIELD) {
          const rawChatIdx = proposal.targetChatIndex ?? target?.targetChatIndex ?? reqB?.chatIndex;
          return Boolean(this._findInFlightItemPin('authorNote', rawChatIdx, { charIndex: rawCharIdx }, reqB, itemPinsArg));
        }
        return Boolean(
          this._findInFlightItemPin('char_field', rawCharIdx, { field: proposal.field, charIndex: rawCharIdx }, reqB, itemPinsArg) ||
          (proposal.field === 'firstMessage' && this._findInFlightItemPin('greeting', -1, { charIndex: rawCharIdx }, reqB, itemPinsArg))
        );
      }
      return false;
    };
    const hasInFlightModPin = (rawModIdx) => {
      if (options?.hostBinding || !Number.isInteger(rawModIdx)) return false;
      if (proposal.action === 'update_lua') {
        const sc = proposal.scope || (target?.targetKind === 'module_lua' ? 'module' : 'character');
        if (sc === 'module') {
          return Boolean(this._findInFlightItemPin('lua', rawModIdx, { scope: 'module', moduleIndex: rawModIdx }, reqB, itemPinsArg));
        }
      }
      if ((proposal.action === 'delete_regex' || proposal.action === 'upsert_regex') && Number.isInteger(proposal.regexIndex)) {
        return Boolean(this._findInFlightItemPin('regex', proposal.regexIndex, { targetKind: 'module_regex', scope: 'module', moduleIndex: rawModIdx }, reqB, itemPinsArg));
      }
      const lp = Array.isArray(lorePinsArg) && lorePinsArg.length > 0 ? lorePinsArg : reqB?.readLorePins;
      if (Array.isArray(lp) && lp.some(p => p && p.scope === 'module' && (p.moduleIndex === rawModIdx || p.liveModuleIndex === rawModIdx || (Array.isArray(p.liveModuleIndices) && p.liveModuleIndices.includes(rawModIdx))) && p.moduleId)) {
        return true;
      }
      return false;
    };

    if (proposal.targetCharIndex !== undefined && proposal.targetCharIndex !== null) {
      if (!Number.isInteger(proposal.targetCharIndex) || proposal.targetCharIndex < 0) {
        return `제안이 가리키는 대상 캐릭터 인덱스(${formatBadIndex(proposal.targetCharIndex)})가 올바르지 않습니다.`;
      }
      if (!hasInFlightCharPin(proposal.targetCharIndex)) {
        const checked = await loadTargetChar();
        if (!checked.ok) return checked.error;
      }
    }

    if (proposal.targetChatIndex !== undefined && proposal.targetChatIndex !== null) {
      if (!Number.isInteger(proposal.targetChatIndex) || proposal.targetChatIndex < 0) {
        return `제안이 가리키는 대상 채팅 인덱스(${formatBadIndex(proposal.targetChatIndex)})가 올바르지 않습니다.`;
      }
      const rawCharForChat = proposal.targetCharIndex ?? target?.targetCharIndex ?? reqB?.charIndex;
      const hasInFlightChatPin = !options?.hostBinding && (
        proposal.action === 'update_field' && proposal.field === AUTHOR_NOTE_FIELD &&
        Boolean(this._findInFlightItemPin('authorNote', proposal.targetChatIndex, { charIndex: rawCharForChat }, reqB, itemPinsArg))
      );
      if (!hasInFlightChatPin) {
        try {
          const effChatBind = options?.hostBinding || this._effectiveReadBinding(proposal, reqB, { isChat: true });
          await this._resolveTargetChat(
            {
              targetCharIndex: proposal.targetCharIndex ?? target?.targetCharIndex,
              targetChatIndex: proposal.targetChatIndex,
            },
            effChatBind,
            '검증'
          );
        } catch (err) {
          return err?.code ? { code: err.code, error: err.message } : err.message;
        }
      }
    }

    if (Object.hasOwn(proposal, 'moduleIndex') && proposal.moduleIndex !== undefined) {
      if (!Number.isInteger(proposal.moduleIndex) || proposal.moduleIndex < 0) {
        if (proposal.moduleIndex === null) {
          return {
            code: 'TARGET_CHANGED',
            error: '제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)',
          };
        }
        return `제안이 가리키는 모듈 인덱스(${formatBadIndex(proposal.moduleIndex)})가 올바르지 않습니다.`;
      }
      const { modules, permissionDenied } = await loadModules();
      if (permissionDenied) return DB_PERMISSION_ERROR;
      const { hasChunkModuleSource, chunkSrcModIdx } = this._resolvePreviewModuleContext(options);
      const effectiveRefModIdx = hasChunkModuleSource ? chunkSrcModIdx : proposal.moduleIndex;
      const reqBoundModId = selectEffectiveModuleBinding(reqB, effectiveRefModIdx)?.moduleId || null;
      const chunkBoundModId = options?.expectedChunkSource?.sourceWasRequestBound
        ? (options?.expectedChunkSource?.sourceHostBinding?.moduleId || null)
        : null;
      const pinnedModId = options?.hostBinding?.moduleId || chunkBoundModId || reqBoundModId || null;
      if (pinnedModId) {
        const modHits = modules.filter(m => m && m.id === pinnedModId);
        if (modHits.length !== 1) {
          return { code: 'TARGET_CHANGED', error: '대상 모듈이 삭제되었거나 중복되어 작업을 중단했습니다. 다시 요청해 주세요.' };
        }
      } else if (!hasInFlightModPin(effectiveRefModIdx) && !hasInFlightModPin(proposal.moduleIndex) && !modules[proposal.moduleIndex]) {
        return `제안이 가리키는 모듈(${formatBadIndex(proposal.moduleIndex)})이 없습니다. (설치된 모듈 ${modules.length}개)`;
      }
    }

    if (proposal.action === 'update_config' && proposal.changes && typeof proposal.changes === 'object') {
      const changes = proposal.changes;
      if (Object.hasOwn(changes, 'selectedPersona')) {
        const { personas, permissionDenied } = await this.readPersonas();
        if (permissionDenied) return DB_PERMISSION_ERROR;
        if (!Number.isInteger(changes.selectedPersona) || !personas[changes.selectedPersona]) {
          return `선택하려는 페르소나(${formatBadIndex(changes.selectedPersona)})가 없습니다. (등록된 페르소나 ${personas.length}개)`;
        }
      }
      if (Array.isArray(changes.enabledModules)) {
        const { modules, permissionDenied } = await loadModules();
        if (permissionDenied) return DB_PERMISSION_ERROR;
        const knownIds = new Set(modules.map(m => m?.id).filter(Boolean));
        const unknown = changes.enabledModules.filter(id => !knownIds.has(id));
        if (unknown.length > 0) {
          return `활성화하려는 모듈 ID가 설치된 모듈에 없습니다: ${unknown.map(String).join(', ')}`;
        }
      }
    }

    if (proposal.action === 'update_field') {
      if (typeof proposal.field !== 'string' || !FREE_EDIT_FIELDS.includes(proposal.field)) {
        return `수정할 수 없는 필드입니다: ${String(proposal.field)}. (가능: ${FREE_EDIT_FIELDS.join(', ')})`;
      }
      if (proposal.field !== AUTHOR_NOTE_FIELD && !hasInFlightCharPin(proposal.targetCharIndex ?? target?.targetCharIndex)) {
        const resolved = await loadTargetChar();
        if (!resolved.ok) return resolved.error;
        if (resolved.char.type === 'group') {
          return '그룹 채팅에는 캐릭터 필드가 없어 update_field로 수정할 수 없습니다. (작가의 노트는 가능)';
        }
      }
    }

    if (proposal.action === 'update_greeting' || proposal.action === 'create_greeting') {
      if (!(proposal.action === 'update_greeting' && hasInFlightCharPin(proposal.targetCharIndex ?? target?.targetCharIndex))) {
        const resolved = await loadTargetChar();
        if (!resolved.ok) return resolved.error;
        if (resolved.char.type === 'group') {
          return '그룹 채팅에는 첫 메시지(firstMessage / alternateGreetings) 구조가 없어 첫 메시지 수정·추가를 지원하지 않습니다.';
        }
      }
    }

    if (proposal.action === 'update_greeting' && proposal.greetingIndex !== -1) {
      if (!hasInFlightCharPin(proposal.targetCharIndex ?? target?.targetCharIndex)) {
        const resolved = await loadTargetChar();
        if (!resolved.ok) return resolved.error;
        const list = Array.isArray(resolved.char?.alternateGreetings) ? resolved.char.alternateGreetings : [];
        const hasGreetingPin = Boolean(
          options?.hostBinding?.greetingContentHash ||
          this._findInFlightItemPin(
            'greeting',
            proposal.greetingIndex,
            { charIndex: resolved.charIndex },
            options?.requestBinding || target?.requestBinding || null,
            options?.readItemPins || null
          )
        );
        if (!hasGreetingPin && (!Number.isInteger(proposal.greetingIndex) || proposal.greetingIndex < 0 || proposal.greetingIndex >= list.length)) {
          return `수정할 추가 첫 메시지 #${Number(proposal.greetingIndex) + 1}을(를) 찾을 수 없습니다. (현재 ${list.length}개) 새로 만들려면 create_greeting을 사용해 주세요.`;
        }
      }
    }

    if (proposal.action === 'delete_greeting') {
      const pinnedHash = options?.hostBinding?.deleteGreetingHash || null;
      const pinnedText = options?.hostBinding?.deleteGreetingText;
      const rawCharForGreet = proposal.targetCharIndex ?? target?.targetCharIndex ?? reqB?.charIndex;
      const inFlightGreetingPin = !pinnedHash && (pinnedText === undefined || pinnedText === null)
        ? this._findInFlightItemPin('greeting', proposal.greetingIndex, { charIndex: rawCharForGreet }, reqB, itemPinsArg)
        : null;
      if (!inFlightGreetingPin) {
        const resolved = await loadTargetChar();
        if (!resolved.ok) return resolved.error;
        const char = resolved.char;
        if (char.type === 'group') {
          return '그룹 채팅에는 첫 메시지 구조가 없어 삭제할 수 없습니다.';
        }
        const list = Array.isArray(char.alternateGreetings) ? char.alternateGreetings : [];
        if (pinnedHash) {
          const pinObj = { hash: pinnedHash, exactUniqueAtCapture: options.hostBinding.deleteGreetingExactUniqueAtCapture };
          const res = resolvePinnedDeleteIndex(list, proposal.greetingIndex, pinObj, (el, fp) => hashTextExact(String(el ?? '')) === fp.hash, '추가 첫 메시지');
          if (!res.ok) return res.error;
        } else if (pinnedText !== undefined && pinnedText !== null) {
          const res = resolvePinnedDeleteIndex(list, proposal.greetingIndex, pinnedText, (el, fp) => String(el ?? '') === fp, '추가 첫 메시지');
          if (!res.ok) return res.error;
        } else if (!Number.isInteger(proposal.greetingIndex) || proposal.greetingIndex < 0 || proposal.greetingIndex >= list.length) {
          return `삭제할 추가 첫 메시지 ${formatBadIndex(proposal.greetingIndex)}을(를) 찾을 수 없습니다. (현재 ${list.length}개 · 기본 첫 메시지는 삭제 불가)`;
        }
      }
    }

    if (proposal.action === 'delete_persona') {
      const { personas, permissionDenied } = await this.readPersonas();
      if (permissionDenied) return DB_PERMISSION_ERROR;
      if (personas.length <= 1) {
        return '마지막 남은 페르소나는 삭제할 수 없습니다. (최소 1개 유지 필요)';
      }
      const pinnedId = options?.hostBinding?.personaId || null;
      const pinnedFp = options?.hostBinding?.deletePersona || null;
      const inFlightPersonaPin = !pinnedId && !pinnedFp
        ? this._findInFlightItemPin(
            'persona',
            proposal.personaIndex,
            {},
            options?.requestBinding || target?.requestBinding || null,
            options?.readItemPins || null
          )
        : null;
      if (pinnedFp && typeof pinnedFp === 'object' && pinnedFp.exactUniqueAtCapture === false) {
        return {
          code: 'TARGET_CHANGED',
          error: '미리보기 시점부터 동일한 페르소나 항목이 여러 개 존재해 안전하게 특정할 수 없어 삭제를 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.',
        };
      }
      if (pinnedId && pinnedFp) {
        const idRes = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedId, (p, id) => Boolean(p && p.id === id), '페르소나');
        if (!idRes.ok) return idRes.error;
        if (!matchesPersonaFingerprint(personas[idRes.index], pinnedFp)) {
          return '삭제하려는 페르소나의 내용이 미리보기 이후 변경되어 삭제를 중단했습니다. 다시 요청해 주세요.';
        }
      } else if (pinnedId) {
        const res = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedId, (p, id) => Boolean(p && p.id === id), '페르소나');
        if (!res.ok) return res.error;
      } else if (pinnedFp) {
        const res = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedFp, matchesPersonaFingerprint, '페르소나');
        if (!res.ok) return res.error;
      } else if (!inFlightPersonaPin && (!Number.isInteger(proposal.personaIndex) || !personas[proposal.personaIndex])) {
        return `삭제할 페르소나 ${formatBadIndex(proposal.personaIndex)}을(를) 찾을 수 없습니다. (등록된 페르소나 ${personas.length}개)`;
      }
    }

    if ((proposal.action === 'upsert_regex' && proposal.regexIndex !== undefined && proposal.regexIndex !== null) || proposal.action === 'delete_regex') {
      const scope = proposal.scope || (target?.targetKind === 'module_regex' ? 'module' : 'character');
      const targetKind = scope === 'module' ? 'module_regex' : 'char_regex';
      const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
      if (scope === 'module' && effMod.hasExplicit && !effMod.valid) {
        if (effMod.raw === null) {
          return {
            code: 'TARGET_CHANGED',
            error: '제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)',
          };
        }
        return `제안이 가리키는 모듈 인덱스(${formatBadIndex(effMod.raw)})가 올바르지 않습니다.`;
      }
      const reqModSelForPin = scope === 'module'
        ? selectEffectiveModuleBindingWithPins(reqB, effMod.index, options?.readItemPins || null, options?.readLorePins || null)
        : null;
      if (reqModSelForPin?.conflict) {
        return {
          code: 'TARGET_CHANGED',
          error: '요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 작업을 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
        };
      }
      let list = [];
      let regexOwnerOpts = { targetKind, scope };
      const prePin = !options?.hostBinding?.deleteRegex && !options?.hostBinding?.pinnedRegex
        ? this._findInFlightItemPin(
            'regex',
            proposal.regexIndex,
            {
              targetKind,
              scope,
              ...(scope === 'module'
                ? {
                    ...(Number.isInteger(effMod.index)
                      ? { moduleIndex: effMod.index }
                      : (Number.isInteger(reqModSelForPin?.index) ? { moduleIndex: reqModSelForPin.index } : {})),
                    ...(reqModSelForPin?.moduleId ? { moduleId: reqModSelForPin.moduleId } : {}),
                  }
                : { charIndex: proposal.targetCharIndex ?? target?.targetCharIndex ?? options?.requestBinding?.charIndex }),
            },
            options?.requestBinding || target?.requestBinding || null,
            options?.readItemPins || null
          )
        : null;
      if (!prePin) {
        if (scope === 'module') {
          const { modules, permissionDenied } = await loadModules();
          if (permissionDenied) return DB_PERMISSION_ERROR;
          let modIdx = null;
          const hbSel = selectEffectiveModuleBinding(options?.hostBinding || null, null);
          const reqSel = !hbSel
            ? selectEffectiveModuleBindingWithPins(
                options?.requestBinding || target?.requestBinding || null,
                effMod.index,
                options?.readItemPins || null,
                options?.readLorePins || null
              )
            : null;
          if (reqSel?.conflict) {
            return {
              code: 'TARGET_CHANGED',
              error: '요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 작업을 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
            };
          }
          const activeSel = hbSel || reqSel;
          const strictModId = activeSel?.moduleId || null;
          const ownerPinInfo = !strictModId && (activeSel?.ownerPin || activeSel?.legacyMissingOwnerPin)
            ? { pin: activeSel.ownerPin, index: activeSel.index, legacyMissingOwnerPin: Boolean(activeSel.legacyMissingOwnerPin) }
            : null;
          if (strictModId) {
            const hits = [];
            for (let mi = 0; mi < modules.length; mi++) {
              if (modules[mi] && modules[mi].id === strictModId) hits.push(mi);
            }
            if (hits.length === 1) modIdx = hits[0];
            else return { code: 'TARGET_CHANGED', error: '대상 모듈이 삭제되었거나 중복되어 작업을 중단했습니다. 다시 요청해 주세요.' };
          } else if (ownerPinInfo?.pin || ownerPinInfo?.legacyMissingOwnerPin) {
            const checkIdx = effMod.hasExplicit ? effMod.index : ownerPinInfo.index;
            const v = verifyPinnedModuleOwnerAt(modules, checkIdx, ownerPinInfo.pin, '적용');
            if (!v.ok) return { code: 'TARGET_CHANGED', error: v.error };
            modIdx = checkIdx;
          } else if (effMod.hasExplicit && modules[effMod.index]) {
            modIdx = effMod.index;
          }
          if (modIdx === null) {
            const resolved = resolveModuleIndex(modules, target, this._lastMatchedModuleId);
            if (isUncertainModuleMatch(resolved.matchedBy)) return MODULE_UNCERTAIN_ERROR;
            modIdx = resolved.index;
          }
          regexOwnerOpts.moduleIndex = modIdx;
          list = Array.isArray(modules[modIdx]?.regex) ? modules[modIdx].regex : [];
        } else {
          const resolved = await loadTargetChar();
          if (!resolved.ok) return resolved.error;
          regexOwnerOpts.charIndex = resolved.charIndex;
          list = Array.isArray(resolved.char?.customscript) ? resolved.char.customscript : [];
        }
        if (proposal.action === 'delete_regex' && options?.hostBinding?.deleteRegex) {
          const res = resolvePinnedDeleteIndex(list, proposal.regexIndex, options.hostBinding.deleteRegex, matchesRegexFingerprint, '정규식 스크립트');
          if (!res.ok) return res.error;
        } else if (proposal.action === 'upsert_regex' && options?.hostBinding?.pinnedRegex) {
          const res = resolvePinnedRegexIndex(list, proposal.regexIndex, options.hostBinding.pinnedRegex, { actionVerb: '적용' });
          if (!res.ok) return { code: 'TARGET_CHANGED', error: res.error };
        } else if (!Number.isInteger(proposal.regexIndex) || !list[proposal.regexIndex]) {
          const verb = proposal.action === 'delete_regex' ? '삭제할' : '수정할';
          const suffix = proposal.action === 'delete_regex' ? '' : ' 새로 만들려면 regexIndex를 빼 주세요.';
          return `${verb} 정규식 스크립트 ${formatBadIndex(proposal.regexIndex)}을(를) 찾을 수 없습니다. (현재 ${list.length}개)${suffix}`;
        }
      }
    }

    if (proposal.action === 'delete_lorebook') {
      const scope = this._loreScopeOf(proposal, target);
      const targetKind = scope === 'chat' ? 'chat_lorebook' : scope === 'module' ? 'module_lorebook' : 'char_lorebook';
      const reqBinding = options?.requestBinding || target?.requestBinding || null;
      let loaded;
      let resolvedIdx;
      if (!options?.hostBinding?.deleteLore && (reqBinding?.pinnedLore || options?.readLorePins?.length || reqBinding?.readLorePins?.length)) {
        const inFlight = await this._resolveInFlightPinnedLore(targetKind, proposal.loreIndex, proposal, target, reqBinding, options?.readLorePins || null, options?.readItemPins || null);
        if (inFlight.used) {
          if (!inFlight.ok) return { code: inFlight.code || 'TARGET_CHANGED', error: inFlight.error };
          loaded = inFlight.loaded;
          resolvedIdx = inFlight.index;
        }
      }
      if (!loaded) {
        const hasConcreteHostMod = Boolean(options?.hostBinding && (options.hostBinding.moduleId || options.hostBinding.pinnedModuleOwner));
        loaded = await this._loadLorebookForPreview(
          scope,
          proposal,
          target,
          options?.hostBinding || options?.requestBinding || null,
          {
            useConcreteBinding: hasConcreteHostMod,
            readItemPins: options?.readItemPins || null,
            readLorePins: options?.readLorePins || null,
          }
        );
        if (!loaded.ok) return loaded.error;
        const pinnedLore = options?.hostBinding?.deleteLore || null;
        const resolved = resolvePinnedLoreDeleteIndex(loaded.list, proposal.loreIndex, pinnedLore, loaded.scopeLabel);
        if (!resolved.ok) return resolved.error;
        resolvedIdx = resolved.index;
      }
      const entry = loaded.list[resolvedIdx];
      if (entry.mode === 'folder' && entry.key) {
        const childCount = loaded.list.filter(e => e && e !== entry && e.folder === entry.key).length;
        if (childCount > 0) {
          return `폴더 "${entry.comment || '(이름 없음)'}" 안에 로어북 ${childCount}개가 남아 있어 바로 삭제할 수 없습니다. 먼저 항목을 최상위나 다른 폴더로 옮겨 주세요.`;
        }
      }
    }

    return null;
  }

  _resolvePreviewModuleContext(options = {}) {
    const hasChunkModuleSource =
      options?.expectedChunkSource?.sourceScope === 'module' ||
      Object.hasOwn(options || {}, 'chunkSourceModuleIndex');
    const rawChunkModIdx = Object.hasOwn(options || {}, 'chunkSourceModuleIndex')
      ? options.chunkSourceModuleIndex
      : options?.expectedChunkSource?.sourceModuleIndex;
    const chunkSrcModIdx = hasChunkModuleSource
      ? (Number.isInteger(rawChunkModIdx) && rawChunkModIdx >= 0 ? rawChunkModIdx : null)
      : undefined;
    return { hasChunkModuleSource, chunkSrcModIdx };
  }

  /**
   * Computes the preview for a proposal. The returned `target` is what the card pins and later
   * passes back to applyProposal, so it must describe the item the proposal changes — not carry
   * over the field of whatever was under the cursor (e.g. `fieldKey: 'desc'` on a lorebook target).
   * @param {Record<string, any>} proposal
   * @param {Record<string, any>} activeTarget
   * @param {Record<string, any>} [options]
   * @returns {Promise<HostActionResult>}
   */
  async previewProposal(proposal, activeTarget, options = {}) {
    const res = await this._previewProposalInner(proposal, activeTarget, options);
    const requestBinding = options?.requestBinding || activeTarget?.requestBinding || null;
    if (res?.ok && requestBinding && res.hostBinding) {
      const effectiveTarget = res.target || activeTarget;
      const { hasChunkModuleSource, chunkSrcModIdx } = this._resolvePreviewModuleContext(options);
      const scopeProposal = hasChunkModuleSource
        ? { ...proposal, moduleIndex: chunkSrcModIdx }
        : proposal;
      const scopeTarget = hasChunkModuleSource
        ? { ...effectiveTarget, moduleIndex: chunkSrcModIdx }
        : effectiveTarget;
      const scope = this.getProposalBindingScope(scopeProposal, scopeTarget, requestBinding);
      const isMessageEdit = effectiveTarget?.targetKind === 'chat_message' &&
        (proposal?.action === 'replace_text' || proposal?.action === 'patch_text');
      const requestedModIdx = hasChunkModuleSource
        ? chunkSrcModIdx
        : resolveEffectiveExplicitModuleIndex(proposal, activeTarget).index;
      if (scope !== 'none' && !this.doesHostBindingMatch(requestBinding, res.hostBinding, scope, { checkMessageId: isMessageEdit, moduleIndex: requestedModIdx })) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: scope === 'chat'
            ? '요청 처리 중 다른 채팅으로 전환되어 미리보기를 중단했습니다. 원래 채팅으로 돌아온 뒤 다시 시도해 주세요.'
            : scope === 'module'
              ? '요청 처리 중 대상 모듈이 변경되어 미리보기를 중단했습니다. 다시 요청해 주세요.'
              : '요청 처리 중 다른 캐릭터로 전환되어 미리보기를 중단했습니다. 원래 캐릭터로 돌아온 뒤 다시 시도해 주세요.',
          target: effectiveTarget,
          hostBinding: requestBinding,
        };
      }
    }
    if (res && res.target && validateAllowedFieldKey(res.target.targetKind, res.target.fieldKey)) {
      const { fieldKey: _stale, ...rest } = res.target;
      res.target = rest;
    }
    const skipAutoCbs = new Set(['upsert_regex', 'create_module', 'create_character', 'port_from_character', 'create_chat', 'upsert_plugin', 'update_onboarding']);
    if (
      res?.ok &&
      typeof res.after === 'string' &&
      !skipAutoCbs.has(proposal?.action) &&
      !proposal?.action?.startsWith('delete_') &&
      hasCbsSyntax(res.after) &&
      typeof this.api?.parseRisuChat === 'function'
    ) {
      const sim = await this._simulateRisuChatBound(res.after, { processRegex: false }, requestBinding);
      if (sim.ok) {
        res.cbsPreview = sim;
      }
    }
    return res;
  }

  _findInFlightItemPin(kind, rawIndex, matchOpts = {}, requestBinding = null, extraReadItemPins = null) {
    const pins = Array.isArray(extraReadItemPins) && extraReadItemPins.length > 0
      ? extraReadItemPins
      : (Array.isArray(requestBinding?.readItemPins) ? requestBinding.readItemPins : null);

    let focusPin = null;
    if (requestBinding && typeof requestBinding === 'object') {
      if (kind === 'persona') {
        if ((requestBinding.personaId || requestBinding.pinnedPersona) && (!Number.isInteger(rawIndex) || requestBinding.personaIndex === rawIndex)) {
          focusPin = {
            kind: 'persona',
            originalIndex: requestBinding.personaIndex,
            personaId: requestBinding.personaId || null,
            pinnedPersona: requestBinding.pinnedPersona || null,
            contentHash: requestBinding.personaPromptHash || null,
            source: 'focus',
          };
        } else if (!Number.isInteger(rawIndex) && requestBinding.selectedPersonaAtRequest) {
          const sel = requestBinding.selectedPersonaAtRequest;
          focusPin = {
            kind: 'persona',
            originalIndex: sel.personaIndex,
            personaId: sel.personaId || null,
            pinnedPersona: sel.pinnedPersona || null,
            contentHash: sel.contentHash || null,
            selectedAtCapture: true,
            source: 'request_selected',
          };
        }
      } else if (kind === 'greeting' && requestBinding.greetingContentHash && Number.isInteger(requestBinding.greetingIndex) && Number.isInteger(rawIndex) && requestBinding.greetingIndex === rawIndex) {
        if (!Number.isInteger(matchOpts.charIndex) || !Number.isInteger(requestBinding.charIndex) || matchOpts.charIndex === requestBinding.charIndex) {
          focusPin = {
            kind: 'greeting',
            originalIndex: requestBinding.greetingIndex,
            charIndex: requestBinding.charIndex,
            charId: requestBinding.charId || null,
            charName: requestBinding.charName ?? null,
            contentHash: requestBinding.greetingContentHash,
            exactUniqueAtCapture: requestBinding.greetingExactUniqueAtCapture !== false,
            source: 'focus',
          };
        }
      } else if (kind === 'regex' && requestBinding.pinnedRegex && requestBinding.pinnedRegexKind === matchOpts.targetKind) {
        if (Number.isInteger(rawIndex) && requestBinding.pinnedRegex.originalIndex === rawIndex) {
          const modMatch = matchOpts.scope !== 'module' || !Number.isInteger(matchOpts.moduleIndex) || !Number.isInteger(requestBinding.moduleIndex) || requestBinding.moduleIndex === matchOpts.moduleIndex;
          const charMatch = matchOpts.scope === 'module' || !Number.isInteger(matchOpts.charIndex) || !Number.isInteger(requestBinding.charIndex) || requestBinding.charIndex === matchOpts.charIndex;
          if (modMatch && charMatch) {
            focusPin = {
              kind: 'regex',
              targetKind: matchOpts.targetKind,
              scope: matchOpts.scope || (matchOpts.targetKind === 'module_regex' ? 'module' : 'character'),
              originalIndex: rawIndex,
              ...(matchOpts.scope === 'module' || matchOpts.targetKind === 'module_regex'
                ? {
                    moduleId: requestBinding.moduleId || null,
                    ...(Number.isInteger(requestBinding.moduleIndex) ? { moduleIndex: requestBinding.moduleIndex } : {}),
                    ...(requestBinding.pinnedModuleOwner ? { pinnedModuleOwner: requestBinding.pinnedModuleOwner } : {}),
                  }
                : { charId: requestBinding.charId || null, charName: requestBinding.charName ?? null, charIndex: requestBinding.charIndex }),
              pinnedRegex: requestBinding.pinnedRegex,
              source: 'focus',
            };
          }
        }
      }
    }

    let matchedPin = null;
    let liveModuleSlotConflictPin = null;
    let hasOverflowForKind = false;
    let conflictingSelectedPin = false;
    const implicitAuthorNotePins = [];
    const omittedModuleLuaPins = [];
    if (pins && pins.length > 0) {
      for (let i = pins.length - 1; i >= 0; i--) {
        const p = pins[i];
        if (!p || p.kind !== kind) continue;
        if (p.truncatedOverflow && !p.conflictWithPrior) {
          hasOverflowForKind = true;
          continue;
        }
        if (kind === 'persona' && !Number.isInteger(rawIndex)) {
          const matchesRequestSelSlot = Boolean(
            requestBinding?.selectedPersonaAtRequest &&
            p.conflictWithPrior &&
            p.originalIndex === requestBinding.selectedPersonaAtRequest.personaIndex
          );
          if (!p.selectedAtCapture && !matchesRequestSelSlot) continue;
          if (matchesRequestSelSlot) {
            matchedPin = p;
            break;
          }
          if (matchedPin && !sameItemPinEntry(matchedPin, p)) {
            conflictingSelectedPin = true;
          }
          if (!matchedPin) matchedPin = p;
          continue;
        } else if (kind === 'char_field') {
          if (matchOpts.field && p.field !== matchOpts.field) continue;
          if (matchOpts.charId && p.charId) {
            if (p.charId !== matchOpts.charId) continue;
          } else if (Number.isInteger(matchOpts.charIndex) && Number.isInteger(p.charIndex) && p.charIndex !== matchOpts.charIndex) {
            continue;
          }
        } else if (kind === 'authorNote') {
          if (matchOpts.charId && p.charId) {
            if (p.charId !== matchOpts.charId) continue;
          } else if (Number.isInteger(matchOpts.charIndex) && Number.isInteger(p.charIndex) && p.charIndex !== matchOpts.charIndex) {
            continue;
          }
          if (Number.isInteger(rawIndex)) {
            if (Number.isInteger(p.chatIndex) && p.chatIndex !== rawIndex) continue;
          } else {
            if (p.implicitChatAtCapture) implicitAuthorNotePins.push(p);
            continue;
          }
        } else if (kind === 'lua') {
          if (matchOpts.scope && p.scope !== matchOpts.scope) continue;
          if (matchOpts.scope === 'module') {
            if (!matchOpts.moduleId && !Number.isInteger(matchOpts.moduleIndex)) {
              omittedModuleLuaPins.push(p);
              continue;
            }
            if (matchOpts.moduleId && p.moduleId) {
              if (p.moduleId !== matchOpts.moduleId) {
                if (
                  !liveModuleSlotConflictPin &&
                  Number.isInteger(matchOpts.moduleIndex) &&
                  ((Number.isInteger(p.liveModuleIndex) && p.liveModuleIndex === matchOpts.moduleIndex) ||
                    (Array.isArray(p.liveModuleIndices) && p.liveModuleIndices.includes(matchOpts.moduleIndex)))
                ) {
                  liveModuleSlotConflictPin = p;
                }
                continue;
              }
            } else if (Number.isInteger(matchOpts.moduleIndex) && Number.isInteger(p.moduleIndex) && p.moduleIndex !== matchOpts.moduleIndex) {
              continue;
            }
          } else {
            if (matchOpts.charId && p.charId) {
              if (p.charId !== matchOpts.charId) continue;
            } else if (Number.isInteger(matchOpts.charIndex) && Number.isInteger(p.charIndex) && p.charIndex !== matchOpts.charIndex) {
              continue;
            }
          }
        } else {
          if (!Number.isInteger(rawIndex) || p.originalIndex !== rawIndex) continue;
        }
        if (kind === 'regex') {
          if (matchOpts.targetKind && p.targetKind !== matchOpts.targetKind) continue;
          if (matchOpts.scope === 'module') {
            if (!matchOpts.moduleId && !Number.isInteger(matchOpts.moduleIndex)) continue;
            if (matchOpts.moduleId && p.moduleId) {
              if (p.moduleId !== matchOpts.moduleId) {
                if (
                  !liveModuleSlotConflictPin &&
                  Number.isInteger(matchOpts.moduleIndex) &&
                  ((Number.isInteger(p.liveModuleIndex) && p.liveModuleIndex === matchOpts.moduleIndex) ||
                    (Array.isArray(p.liveModuleIndices) && p.liveModuleIndices.includes(matchOpts.moduleIndex)))
                ) {
                  liveModuleSlotConflictPin = p;
                }
                continue;
              }
            } else if (Number.isInteger(matchOpts.moduleIndex) && Number.isInteger(p.moduleIndex) && p.moduleIndex !== matchOpts.moduleIndex) {
              continue;
            }
          } else {
            if (matchOpts.charId && p.charId) {
              if (p.charId !== matchOpts.charId) continue;
            } else if (Number.isInteger(matchOpts.charIndex) && Number.isInteger(p.charIndex) && p.charIndex !== matchOpts.charIndex) {
              continue;
            }
          }
        }
        if (kind === 'greeting') {
          if (matchOpts.charId && p.charId) {
            if (p.charId !== matchOpts.charId) continue;
          } else if (Number.isInteger(matchOpts.charIndex) && Number.isInteger(p.charIndex) && p.charIndex !== matchOpts.charIndex) {
            continue;
          }
        }
        matchedPin = p;
        break;
      }
    }

    if (!matchedPin && kind === 'authorNote' && !Number.isInteger(rawIndex)) {
      if (implicitAuthorNotePins.length > 0) {
        matchedPin = implicitAuthorNotePins[0];
        for (let k = 1; k < implicitAuthorNotePins.length; k++) {
          if (implicitAuthorNotePins[k].conflictWithPrior || !sameItemPinEntry(matchedPin, implicitAuthorNotePins[k])) {
            conflictingSelectedPin = true;
            break;
          }
        }
      }
    }

    if (!matchedPin && kind === 'lua' && matchOpts.scope === 'module' && !matchOpts.moduleId && !Number.isInteger(matchOpts.moduleIndex)) {
      if (omittedModuleLuaPins.length > 0) {
        matchedPin = omittedModuleLuaPins[0];
        for (let k = 1; k < omittedModuleLuaPins.length; k++) {
          if (omittedModuleLuaPins[k].conflictWithPrior || !sameItemPinEntry(matchedPin, omittedModuleLuaPins[k])) {
            return { kind: 'lua', scope: 'module', conflictWithPrior: true, ambiguousMultiplePins: true };
          }
        }
      }
    }

    if (conflictingSelectedPin && matchedPin) return { ...matchedPin, conflictWithPrior: true };
    if (matchedPin?.conflictWithPrior) return matchedPin;
    if (focusPin && matchedPin && !sameItemPinEntry(focusPin, matchedPin)) {
      return { ...matchedPin, conflictWithPrior: true };
    }
    if (
      (kind === 'lua' || kind === 'regex') &&
      matchOpts.scope === 'module' &&
      Array.isArray(pins) &&
      pins.length > 0
    ) {
      const checkSlot = Number.isInteger(matchedPin?.moduleIndex)
        ? matchedPin.moduleIndex
        : (Number.isInteger(matchOpts.moduleIndex) ? matchOpts.moduleIndex : null);
      if (Number.isInteger(checkSlot)) {
        const expectedId = matchedPin ? (matchedPin.moduleId || null) : (matchOpts.moduleId || null);
        const expectedOwner = matchedPin ? (matchedPin.pinnedModuleOwner || matchedPin.pinnedModuleLua || null) : null;
        const hasDiscConflict = this._hasConflictingModuleDiscoveryPin(pins, checkSlot, expectedId, expectedOwner);
        if (hasDiscConflict && (matchedPin || expectedId)) {
          return matchedPin
            ? { ...matchedPin, conflictWithPrior: true }
            : { kind, scope: 'module', moduleIndex: checkSlot, conflictWithPrior: true };
        }
      }
    }
    if (matchedPin) return matchedPin;
    if (liveModuleSlotConflictPin && !focusPin) {
      return { ...liveModuleSlotConflictPin, conflictWithPrior: true };
    }
    if (focusPin) return focusPin;
    if (hasOverflowForKind && (Number.isInteger(rawIndex) || kind === 'persona' || kind === 'char_field' || kind === 'authorNote' || kind === 'lua')) {
      return { kind, originalIndex: Number.isInteger(rawIndex) ? rawIndex : null, conflictWithPrior: true, truncatedOverflow: true };
    }
    return null;
  }

  /**
   * Single shared validator & field mutation planner for `update_persona`, ensuring overwrite
   * guards, preview diffs, and final writes agree on every single changed field.
   */
  _planPersonaUpdate(proposal, entry) {
    const fieldKey = proposal.fieldKey || 'personaPrompt';
    const fieldErr = validateAllowedFieldKey('persona', fieldKey);
    if (fieldErr) return { ok: false, error: fieldErr };
    if (proposal.edits && proposal.personaPrompt !== undefined) {
      return { ok: false, error: '페르소나 "personaPrompt" 필드에 전체 값과 부분 편집(edits)을 동시에 지정할 수 없습니다.' };
    }
    if (proposal.fieldEdits && !proposal.fieldKey) {
      return { ok: false, error: '페르소나 부분 편집(fieldEdits)에는 fieldKey 지정이 필요합니다.' };
    }
    if (proposal.fieldEdits && proposal.fieldKey && proposal[proposal.fieldKey] !== undefined) {
      return { ok: false, error: `페르소나 "${proposal.fieldKey}" 필드에 전체 값과 부분 편집(fieldEdits)을 동시에 지정할 수 없습니다.` };
    }
    if (proposal.edits && proposal.fieldEdits && proposal.fieldKey === 'personaPrompt') {
      return { ok: false, error: '페르소나 "personaPrompt" 필드에 edits와 fieldEdits를 동시에 지정할 수 없습니다.' };
    }

    const patchedFields = new Set();
    const wholeReplacedFields = new Set();
    if (proposal.edits) patchedFields.add('personaPrompt');
    if (proposal.fieldEdits && proposal.fieldKey) patchedFields.add(proposal.fieldKey);
    if (proposal.personaPrompt !== undefined && !patchedFields.has('personaPrompt')) wholeReplacedFields.add('personaPrompt');
    if (proposal.name !== undefined && !patchedFields.has('name')) wholeReplacedFields.add('name');
    if (proposal.note !== undefined && !patchedFields.has('note')) wholeReplacedFields.add('note');
    if (proposal.largePortrait !== undefined) wholeReplacedFields.add('largePortrait');

    const nextEntry = clone(entry);
    if (wholeReplacedFields.has('name')) nextEntry.name = String(proposal.name);
    if (wholeReplacedFields.has('note')) nextEntry.note = String(proposal.note);
    if (wholeReplacedFields.has('largePortrait')) nextEntry.largePortrait = Boolean(proposal.largePortrait);
    if (wholeReplacedFields.has('personaPrompt')) nextEntry.personaPrompt = String(proposal.personaPrompt);
    if (proposal.edits) {
      try {
        nextEntry.personaPrompt = applyTextEdits(String(entry.personaPrompt ?? ''), proposal.edits, '페르소나 프롬프트');
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
    if (proposal.fieldEdits && proposal.fieldKey) {
      try {
        nextEntry[proposal.fieldKey] = applyTextEdits(String(entry[proposal.fieldKey] ?? ''), proposal.fieldEdits, `페르소나 ${proposal.fieldKey}`);
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    const promptModified = wholeReplacedFields.has('personaPrompt') || patchedFields.has('personaPrompt');
    const displayFieldKey = promptModified ? 'personaPrompt' : fieldKey;
    return {
      ok: true,
      fieldKey,
      displayFieldKey,
      patchedFields,
      wholeReplacedFields,
      nextEntry,
    };
  }

  _personaFieldsOverwriteError(proposal, entry, idx, target, { requestBinding = null, guardIdx = idx, plan = null } = {}) {
    const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
    const strictBound = Boolean(
      target?.strictEntryBoundLore ||
      requestBinding ||
      target?.requestBinding ||
      shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
    );
    const rawPersonaKeys = [...new Set([
      ...this._candidateItemKeys('persona', { personaIndex: idx }),
      ...this._candidateItemKeys('persona', { personaIndex: guardIdx }),
    ])];
    const focus = target?.directFocus || target;
    const focusPersonaOk = !focus.personaId || String(entry?.id || '') === String(focus.personaId);
    const isDirectFocusBase = !strictBound &&
      focus.targetKind === 'persona' &&
      focusPersonaOk &&
      (focus.personaIndex === undefined || focus.personaIndex === guardIdx);
    const entryMeta = {
      personaId: entry?.id || null,
      name: entry?.name,
      note: entry?.note,
      largePortrait: entry?.largePortrait,
    };

    const wholeFields = plan?.wholeReplacedFields || new Set([
      ...(proposal.personaPrompt !== undefined && !proposal.edits && !(proposal.fieldEdits && proposal.fieldKey === 'personaPrompt') ? ['personaPrompt'] : []),
      ...(proposal.name !== undefined && !(proposal.fieldEdits && proposal.fieldKey === 'name') ? ['name'] : []),
      ...(proposal.note !== undefined && !(proposal.fieldEdits && proposal.fieldKey === 'note') ? ['note'] : []),
    ]);

    for (const fk of ['personaPrompt', 'note', 'name']) {
      if (!wholeFields.has(fk)) continue;
      const beforeVal = String(entry?.[fk] ?? '');
      if (beforeVal.length === 0) continue;
      const liveBoundKey = buildContentBoundUnlockKey(
        'persona',
        fk === 'personaPrompt' ? entryMeta : { ...entryMeta, fieldKey: fk },
        beforeVal
      );
      const keys = strictBound ? [liveBoundKey] : [...rawPersonaKeys, liveBoundKey];
      const label = fk === 'personaPrompt'
        ? '페르소나 프롬프트 전체 덮어쓰기'
        : `페르소나 ${fk} 전체 덮어쓰기`;
      const isDirectFocus = fk === 'personaPrompt'
        ? isDirectFocusBase && (!focus.fieldKey || focus.fieldKey === 'personaPrompt')
        : isDirectFocusBase && focus.fieldKey === fk;
      const err = this._itemOverwriteError(keys, beforeVal, target, label, { isDirectFocus });
      if (err) return err;
    }
    return null;
  }

  /**
   * Uniquely resolves a character by `charId` across ALL characters (preferring authoritative full
   * list length from `db.characters` / `queryCharacters` when available so sparse `null` gaps never
   * truncate the scan, proving scan completion before certifying uniqueness, and re-verifying live
   * post-scan state to prevent mid-scan TOCTOU switches).
   */
  async _resolvePinnedCharacterById(charId, actionVerb = '미리보기', { knownIndex = null, readOnly = false } = {}) {
    const activeRes = await this.readActiveCharacter();
    if (!charId) {
      return { ok: false, code: 'TARGET_CHANGED', error: `대상 캐릭터 식별 정보가 없어 ${actionVerb}을(를) 중단했습니다.` };
    }
    const matches = [];
    const seenIdx = new Set();
    const minEnd = Math.max(
      Number.isInteger(activeRes?.charIndex) ? activeRes.charIndex : -1,
      Number.isInteger(knownIndex) ? knownIndex : -1
    );
    const isReadOnlyVerb = Boolean(readOnly) || actionVerb === '조회' || actionVerb === '컨텍스트 수집';
    let completedScan = false;
    let usedAuthoritativeList = false;

    // 1. Prefer RisuNest `queryCharacters` exact-total pagination when available (avoids full db.characters reads).
    // Detects offset-ignoring hosts using host-supplied fields (independent of synthetic indices, M1),
    // enforces unique-index coverage against `total` (never `offset >= total`), and never certifies
    // cross-character mutating writes from a total-less single-null probe (H8).
    if (!usedAuthoritativeList && typeof this.api.queryCharacters === 'function') {
      matches.length = 0;
      seenIdx.clear();
      try {
        const PAGE = 200;
        const BUMP_LIMIT = 10000;
        let offset = 0;
        let total = null;
        let queryOk = false;
        let maxSeenIdx = -1;
        let lastRequestedLimit = PAGE;
        let prevRawPageSig = null;
        let anyIndexless = false;
        let pagesFetched = 0;
        const seenQueryIndices = new Set();
        const buildRawPageSig = (items) =>
          items
            .map((item) => {
              const rawIdx = Number.isInteger(item?.index)
                ? item.index
                : (Number.isInteger(item?.charIndex) ? item.charIndex : '');
              const id = item?.chaId ?? item?.id ?? '';
              const name = item?.name ?? '';
              return `${rawIdx}:${id}:${name}`;
            })
            .join('|');
        const ingestQueryItems = (items, baseOffset) => {
          let newCount = 0;
          let explicitIndexCount = 0;
          for (let k = 0; k < items.length; k++) {
            const item = items[k];
            const hasExp = Number.isInteger(item?.index) || Number.isInteger(item?.charIndex);
            if (hasExp) explicitIndexCount++;
            else anyIndexless = true;
            const ci = Number.isInteger(item?.index)
              ? item.index
              : (Number.isInteger(item?.charIndex) ? item.charIndex : baseOffset + k);
            const id = item?.chaId ?? item?.id ?? null;
            if (ci > maxSeenIdx) maxSeenIdx = ci;
            if (!seenQueryIndices.has(ci)) {
              seenQueryIndices.add(ci);
              newCount++;
            }
            if (id === charId && !seenIdx.has(ci)) {
              matches.push({ char: item, charIndex: ci });
              seenIdx.add(ci);
            }
          }
          return { newCount, hasExplicitIndex: explicitIndexCount === items.length && items.length > 0 };
        };
        const isCrossWriteLookupNow = () =>
          !isReadOnlyVerb &&
          (
            (Number.isInteger(knownIndex) && knownIndex !== activeRes?.charIndex) ||
            (matches.length === 1 && Number.isInteger(activeRes?.charIndex) && matches[0].charIndex !== activeRes.charIndex)
          );

        let stalled = false;
        let handledByCursorOrSummary = false;
        for (let pageGuard = 0; pageGuard < 500; pageGuard++) {
          lastRequestedLimit = PAGE;
          const res = await this.api.queryCharacters({ offset, limit: PAGE });
          const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : null);
          if (!items) break;
          if (pageGuard === 0) {
            const isCursorMode = typeof res?.nextCursor === 'string' && res.nextCursor.length > 0;
            const isRisuNestSummaryMode = items.some(isRisuNestCharacterSummary);
            const pageTotal = Number.isInteger(res?.total) && res.total >= 0 ? res.total : null;
            if (isCursorMode || (isRisuNestSummaryMode && (pageTotal === null || items.length >= pageTotal))) {
              handledByCursorOrSummary = true;
              const activePages = await this._fetchRisuNestCharacterPages({
                trash: false,
                firstPage: res,
                pageLimit: 100,
              });
              if (isRisuNestSummaryMode) {
                const trashPages = activePages.complete && !activePages.revisionMismatch
                  ? await this._fetchRisuNestCharacterPages({ trash: true, pageLimit: 100 })
                  : { complete: false, revisionMismatch: false, revision: null, items: [] };
                const revisionConflict =
                  activePages.revisionMismatch ||
                  trashPages.revisionMismatch ||
                  (activePages.revision !== null && trashPages.revision !== null && activePages.revision !== trashPages.revision);
                if (activePages.complete && trashPages.complete && !revisionConflict) {
                  const indexed = buildRisuNestIndexedCharacters(activePages.items, trashPages.items);
                  for (const { item, charIndex: ci } of indexed) {
                    const id = item?.chaId ?? item?.id ?? null;
                    if (id === charId && !seenIdx.has(ci)) {
                      matches.push({ char: item, charIndex: ci });
                      seenIdx.add(ci);
                    }
                  }
                  if (matches.length > 1) {
                    queryOk = true;
                  } else if (activePages.total !== null || !isCrossWriteLookupNow()) {
                    let clampedPastEnd = false;
                    if (!isCursorMode && typeof this.api.getCharacterFromIndex === 'function') {
                      try {
                        const probeAfter = await this.api.getCharacterFromIndex(indexed.length);
                        if (probeAfter) clampedPastEnd = true;
                      } catch (err) {
                        if (!isMissingMethodError(err)) clampedPastEnd = true;
                      }
                    }
                    if (!clampedPastEnd) queryOk = true;
                  }
                  // Ambiguous total-less summary catalogs must NOT certify cross-character mutating writes
                  // from a single-null probe (H8 / B1); fall through to authoritative `db.characters` or fail closed.
                }
              } else if (!activePages.revisionMismatch) {
                ingestQueryItems(activePages.items, 0);
                if (matches.length > 1) {
                  queryOk = true;
                } else if (activePages.complete) {
                  if (activePages.total !== null) {
                    queryOk = (!anyIndexless || activePages.pagesFetched === 1) && seenQueryIndices.size >= activePages.total;
                  } else {
                    queryOk = !isCrossWriteLookupNow();
                  }
                }
              }
              break;
            }
          }
          if (Number.isInteger(res?.total) && res.total >= 0) total = res.total;
          if (items.length === 0) {
            if (matches.length > 1) {
              queryOk = true;
            } else if (anyIndexless && pagesFetched > 1 && isCrossWriteLookupNow()) {
              queryOk = false;
            } else {
              queryOk = total !== null ? seenQueryIndices.size >= total : true;
            }
            break;
          }
          const rawPageSig = buildRawPageSig(items);
          if (prevRawPageSig !== null && rawPageSig === prevRawPageSig) {
            stalled = true;
            break;
          }
          prevRawPageSig = rawPageSig;
          pagesFetched++;
          const { newCount } = ingestQueryItems(items, offset);
          if (matches.length > 1) {
            // Already observed a duplicate ID; report duplicate immediately.
            queryOk = true;
            break;
          }
          if (newCount === 0) {
            stalled = true;
            break;
          }
          // Always advance page cursor by `items.length` (never jump to `maxSeenIdx + 1` which skips
          // ordinal entries on sparse `[null, ...]` lists — H7).
          offset += items.length;
          // Synthetic indices on multi-page indexless catalogs can inflate `seenQueryIndices` on
          // overlapping pages, so only stop early on `total` when indices are explicit or single-page (H7).
          if (total !== null && (!anyIndexless || pagesFetched === 1) && seenQueryIndices.size >= total) {
            queryOk = true;
            break;
          }
        }

        if (!handledByCursorOrSummary && !queryOk && stalled && total === null) {
          if (seenQueryIndices.size >= PAGE) {
            lastRequestedLimit = BUMP_LIMIT;
            const resBump = await this.api.queryCharacters({ offset: 0, limit: BUMP_LIMIT });
            const bumpItems = Array.isArray(resBump?.items) ? resBump.items : (Array.isArray(resBump) ? resBump : null);
            if (bumpItems) {
              if (Number.isInteger(resBump?.total) && resBump.total >= 0) total = resBump.total;
              ingestQueryItems(bumpItems, 0);
            }
          }
          if (matches.length > 1) {
            queryOk = true;
          } else if (total !== null) {
            queryOk = (!anyIndexless || pagesFetched <= 1 || !isCrossWriteLookupNow()) && seenQueryIndices.size >= total;
          } else if (seenQueryIndices.size < lastRequestedLimit) {
            const isCrossWriteLookup = isCrossWriteLookupNow();
            if (!isCrossWriteLookup) {
              let clamped = false;
              if (typeof this.api.getCharacterFromIndex === 'function') {
                try {
                  const probeAfter = await this.api.getCharacterFromIndex(maxSeenIdx + 1);
                  if (probeAfter) clamped = true;
                } catch (err) {
                  if (!isMissingMethodError(err)) clamped = true;
                }
              }
              if (!clamped) queryOk = true;
            }
          }
        }

        if (queryOk) {
          usedAuthoritativeList = true;
          completedScan = true;
        } else {
          matches.length = 0;
          seenIdx.clear();
          usedAuthoritativeList = false;
          completedScan = false;
        }
      } catch {
        matches.length = 0;
        seenIdx.clear();
        usedAuthoritativeList = false;
        completedScan = false;
      }
    }

    // 2. Authoritative `db.characters` array when available (exact length, immune to null gaps)
    if (!usedAuthoritativeList && !isReadOnlyVerb && typeof this.api.getDatabase === 'function') {
      matches.length = 0;
      seenIdx.clear();
      try {
        const db = await this.readDbSubset(['characters']);
        if (db && Array.isArray(db.characters) && db.characters.length > 0) {
          usedAuthoritativeList = true;
          for (let ci = 0; ci < db.characters.length; ci++) {
            const c = db.characters[ci];
            if (c && (c.chaId ?? c.id ?? null) === charId) {
              matches.push({ char: c, charIndex: ci });
              seenIdx.add(ci);
            }
          }
          // If active/known index extends past db.characters (e.g. partial stub), verify remaining slots via getCharacterFromIndex
          if (minEnd >= db.characters.length && typeof this.api.getCharacterFromIndex === 'function') {
            for (let ci = db.characters.length; ci <= minEnd; ci++) {
              let c;
              try {
                c = await this.api.getCharacterFromIndex(ci);
              } catch (err) {
                if (isMissingMethodError(err)) break;
                return {
                  ok: false,
                  code: 'TARGET_CHANGED',
                  error: `캐릭터 목록을 끝까지 확인하지 못해 안전하게 대상을 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
                };
              }
              if (c && (c.chaId ?? c.id ?? null) === charId && !seenIdx.has(ci)) {
                matches.push({ char: c, charIndex: ci });
                seenIdx.add(ci);
              }
            }
          }
          completedScan = true;
        }
      } catch {}
    }

    // 3. Index-based host scan via `getCharacterFromIndex` (cannot prove list end across arbitrary null gaps!)
    if (!usedAuthoritativeList && typeof this.api.getCharacterFromIndex === 'function') {
      matches.length = 0;
      seenIdx.clear();
      const HARD_CEILING = 10000;
      const MAX_CONSECUTIVE_NULLS = 16;
      let consecutiveNulls = 0;
      let methodMissing = false;
      for (let ci = 0; ci < HARD_CEILING; ci++) {
        let c;
        try {
          c = await this.api.getCharacterFromIndex(ci);
        } catch (err) {
          if (isMissingMethodError(err)) {
            methodMissing = true;
            break;
          }
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `캐릭터 목록을 끝까지 확인하지 못해 안전하게 대상을 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        if (!c) {
          consecutiveNulls++;
          if (ci > minEnd && consecutiveNulls >= MAX_CONSECUTIVE_NULLS) {
            completedScan = true;
            break;
          }
          continue;
        }
        consecutiveNulls = 0;
        if ((c.chaId ?? c.id ?? null) === charId && !seenIdx.has(ci)) {
          matches.push({ char: c, charIndex: ci });
          seenIdx.add(ci);
        }
      }
      if (methodMissing && activeRes?.char && (activeRes.char.chaId ?? activeRes.char.id ?? null) === charId) {
        matches.push({ char: activeRes.char, charIndex: activeRes.charIndex });
        completedScan = true;
      }
      // Without an authoritative total/full list from the host, consecutive `null`s cannot prove
      // no duplicate ID exists past a null gap — fail closed on mutating/cross-character targets (H8)!
      const isCrossOrAmbiguousTarget =
        matches.length === 1 &&
        Number.isInteger(activeRes?.charIndex) &&
        matches[0].charIndex !== activeRes.charIndex;
      if (!methodMissing && !isReadOnlyVerb && (isCrossOrAmbiguousTarget || (Number.isInteger(knownIndex) && knownIndex !== activeRes?.charIndex))) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `호스트가 전체 캐릭터 목록 길이를 제공하지 않아 교차 대상의 중복 ID 여부를 끝까지 증명할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }
    } else if (!usedAuthoritativeList) {
      if (activeRes?.char && (activeRes.char.chaId ?? activeRes.char.id ?? null) === charId) {
        matches.push({ char: activeRes.char, charIndex: activeRes.charIndex });
        completedScan = true;
      }
    }

    if (!completedScan) {
      return {
        ok: false,
        code: 'TARGET_CHANGED',
        error: `캐릭터 목록 끝까지 유일성을 확인하지 못해 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
    if (matches.length !== 1) {
      return {
        ok: false,
        code: 'TARGET_CHANGED',
        error: matches.length > 1
          ? `동일한 ID를 가진 캐릭터가 여러 개(${matches.length}건) 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `요청/조회 이후 대상 캐릭터 목록이 변경되어 ${actionVerb}을(를) 중단했습니다. 대상 캐릭터를 다시 확인해 주세요.`,
      };
    }

    const hit = matches[0];
    // Post-scan live verification: catch mid-scan splice/reorder (`[A,B] -> [A,C,B]`) or read failure!
    if (typeof this.api.getCharacterFromIndex === 'function' && Number.isInteger(hit.charIndex) && hit.charIndex >= 0) {
      let liveAtHit;
      try {
        liveAtHit = await this.api.getCharacterFromIndex(hit.charIndex);
      } catch (err) {
        if (!isMissingMethodError(err)) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `캐릭터 목록 재검증에 실패해 안전하게 대상을 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
      }
      if (liveAtHit !== undefined) {
        if (!liveAtHit || (liveAtHit.chaId ?? liveAtHit.id ?? null) !== charId) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `검증 도중 대상 캐릭터 목록이 변경되어 ${actionVerb}을(를) 중단했습니다. 대상 캐릭터를 다시 확인해 주세요.`,
          };
        }
        hit.char = liveAtHit;
      }
    }
    const postActive = await this.readActiveCharacter();
    return {
      ok: true,
      char: hit.char,
      charIndex: hit.charIndex,
      activeCharIndex: postActive.charIndex,
      activeChatIndex: postActive.chatIndex,
      crossCharacter: Number.isInteger(postActive.charIndex) && Number.isInteger(hit.charIndex) && hit.charIndex !== postActive.charIndex,
    };
  }

  /**
   * Unified owner resolver for all character-owned in-flight pins (`char_field`, `authorNote`,
   * `greeting`, `regex`). Enforces BOTH ID-bearing uniqueness AND ID-less absence/name identity
   * so inserting an ID-bearing intruder ahead of an ID-less character can never hijack any pin.
   * @param {any} pin
   * @param {{ hasExplicitCrossChar?: boolean, proposalOrMeta?: Record<string, any>, requestBinding?: HostBinding | null, actionVerb?: string }} [options]
   */
  async _resolvePinnedCharacterOwner(pin, { hasExplicitCrossChar = false, proposalOrMeta = {}, requestBinding = null, actionVerb = '미리보기' } = {}) {
    if (hasExplicitCrossChar && pin?.charId) {
      const byId = await this._resolvePinnedCharacterById(pin.charId, actionVerb, {
        knownIndex: proposalOrMeta?.targetCharIndex,
      });
      if (!byId.ok) return { ok: false, code: byId.code || 'TARGET_CHANGED', error: byId.error };
      return byId;
    }
    const charHint = hasExplicitCrossChar ? { targetCharIndex: proposalOrMeta.targetCharIndex } : {};
    let charResolved;
    try {
      charResolved = await this._resolveTargetCharacter(
        charHint,
        this._effectiveReadBinding(charHint, requestBinding, { isChat: false }),
        actionVerb
      );
    } catch (err) {
      return { ok: false, code: err?.code || 'TARGET_CHANGED', error: err.message };
    }
    if (pin) {
      const liveCharId = charResolved.char?.chaId ?? charResolved.char?.id ?? null;
      if (pin.charId) {
        if (liveCharId !== pin.charId) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청/조회 이후 대상 캐릭터가 변경되어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        const uniq = await this._resolvePinnedCharacterById(pin.charId, actionVerb, { knownIndex: charResolved.charIndex });
        if (!uniq.ok) return { ok: false, code: uniq.code || 'TARGET_CHANGED', error: uniq.error };
        if (Number.isInteger(charResolved.charIndex) && Number.isInteger(uniq.charIndex) && uniq.charIndex !== charResolved.charIndex) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `검증 도중 대상 캐릭터 위치가 변경되어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        charResolved = uniq;
      } else {
        if (liveCharId || (pin.charName !== null && pin.charName !== undefined && charResolved.char?.name !== pin.charName)) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청/조회 이후 ID 없는 대상 캐릭터가 변경되어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
      }
    }
    return { ok: true, ...charResolved };
  }

  /**
   * Resolves a `char_field` (including `firstMessage` / `greetingIndex: -1`) through its in-flight
   * read_item pin so cross-character reorders (`[A,B] -> [A,C,B]`) or deletions never silently
   * read or overwrite the wrong character in `update_field`, `update_greeting(-1)`, or `chunked_rewrite`.
   * @param {Record<string, any>} params
   */
  async _resolvePinnedCharFieldTarget({ field, proposalOrMeta = {}, target = {}, requestBinding = null, readItemPins = null, actionVerb = '미리보기' }) {
    const hasExplicitCrossChar = Number.isInteger(proposalOrMeta?.targetCharIndex) && proposalOrMeta.targetCharIndex >= 0;
    const rawCharIdx = hasExplicitCrossChar
      ? proposalOrMeta.targetCharIndex
      : (Number.isInteger(target?.targetCharIndex) ? target.targetCharIndex : requestBinding?.charIndex);
    let pin = this._findInFlightItemPin('char_field', rawCharIdx, { field, charIndex: rawCharIdx }, requestBinding, readItemPins);
    if (!pin && field === 'firstMessage') {
      pin = this._findInFlightItemPin('greeting', -1, { charIndex: rawCharIdx }, requestBinding, readItemPins);
    }
    if (!pin) return { used: false };
    if (pin.conflictWithPrior) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: pin.truncatedOverflow
          ? `필드 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `요청/조회 사이에 캐릭터 목록이나 "${field}" 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
    const charResolved = await this._resolvePinnedCharacterOwner(pin, {
      hasExplicitCrossChar,
      proposalOrMeta,
      requestBinding,
      actionVerb,
    });
    if (!charResolved.ok) {
      return { used: true, ok: false, code: charResolved.code || 'TARGET_CHANGED', error: charResolved.error };
    }
    const { char, charIndex, crossCharacter } = charResolved;
    if (char.type === 'group') {
      return { used: true, ok: false, error: '그룹 채팅에는 캐릭터 필드가 없습니다.' };
    }
    const liveContent = field === 'depthPrompt'
      ? String(char.depth_prompt?.prompt ?? '')
      : String(char[field] ?? '');
    if (pin.contentHash && hashTextExact(liveContent) !== pin.contentHash) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: `요청/조회 이후 "${field}" 원문이 변경되어 ${actionVerb}을(를) 중단했습니다. 변경된 원문을 다시 확인해 주세요.`,
      };
    }
    const meta = CHAR_FIELD_META[field] || { label: field };
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    return {
      used: true,
      ok: true,
      char,
      charIndex,
      crossCharacter,
      snap: {
        ok: true,
        target: {
          targetKind: 'char_field',
          fieldKey: field,
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
        },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        label: `${prefix}캐릭터 · ${meta.label} (${char.name || '무제'})`,
        content: liveContent,
        charName: char.name || '(이름 없음)',
      },
    };
  }

  /**
   * Resolves an `authorNote` target through its in-flight read_item pin so chat/character reorders
   * never read or overwrite another chat's note in `update_field(authorNote)` or `chunked_rewrite`.
   * @param {Record<string, any>} params
   */
  async _resolvePinnedAuthorNoteTarget({ proposalOrMeta = {}, target = {}, requestBinding = null, readItemPins = null, actionVerb = '미리보기' }) {
    const hasExplicitCrossChar = Number.isInteger(proposalOrMeta?.targetCharIndex) && proposalOrMeta.targetCharIndex >= 0;
    const hasExplicitCrossChat = Number.isInteger(proposalOrMeta?.targetChatIndex) && proposalOrMeta.targetChatIndex >= 0;
    const rawCharIdx = hasExplicitCrossChar
      ? proposalOrMeta.targetCharIndex
      : (Number.isInteger(target?.targetCharIndex) ? target.targetCharIndex : requestBinding?.charIndex);
    // NEVER inherit active character's `requestBinding.chatIndex` for a different (cross) character!
    const isDifferentCharFromActive =
      Number.isInteger(rawCharIdx) &&
      Number.isInteger(requestBinding?.charIndex) &&
      rawCharIdx !== requestBinding.charIndex;
    const rawChatIdx = hasExplicitCrossChat
      ? proposalOrMeta.targetChatIndex
      : (Number.isInteger(target?.targetChatIndex)
          ? target.targetChatIndex
          : (isDifferentCharFromActive ? null : requestBinding?.chatIndex));
    const pin = this._findInFlightItemPin('authorNote', rawChatIdx, { charIndex: rawCharIdx }, requestBinding, readItemPins);
    // Separate character-owner resolution from chat-index matching: ALWAYS inspect all character-owner
    // pins captured for `rawCharIdx` regardless of whether `rawChatIdx` is explicit or implicit, and
    // fail closed with `TARGET_CHANGED` whenever conflicting owners were observed at that slot (H9).
    let charOwnerOnlyPin = null;
    if (Number.isInteger(rawCharIdx) && Array.isArray(readItemPins)) {
      const ownerCandidates = readItemPins.filter(
        p => p && !p.truncatedOverflow && Number.isInteger(p.charIndex) && p.charIndex === rawCharIdx && (p.charId || p.charName !== undefined)
      );
      if (ownerCandidates.length > 0) {
        const firstOwner = ownerCandidates[0];
        const allSameOwner = ownerCandidates.every(p =>
          !p.conflictWithPrior &&
          (firstOwner.charId && p.charId
            ? firstOwner.charId === p.charId
            : (!firstOwner.charId && !p.charId && firstOwner.charName === p.charName))
        );
        if (!allSameOwner) {
          return {
            used: true,
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청/조회 사이에 캐릭터 슬롯 #${rawCharIdx + 1}의 소유 캐릭터가 변경되거나 충돌해 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        charOwnerOnlyPin = { charId: firstOwner.charId || null, charName: firstOwner.charName, charIndex: rawCharIdx };
      }
    }
    if (!pin && !charOwnerOnlyPin) return { used: false };
    const matchesRequestChatSlot =
      !isDifferentCharFromActive &&
      Boolean(requestBinding) &&
      (!Number.isInteger(rawChatIdx) || (Number.isInteger(requestBinding.chatIndex) && rawChatIdx === requestBinding.chatIndex));
    const reqChatPin = !pin && matchesRequestChatSlot && (requestBinding?.chatId || requestBinding?.chatFingerprint)
      ? requestBinding
      : null;
    if (pin?.conflictWithPrior) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: pin.truncatedOverflow
          ? `작가의 노트 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `요청/조회 사이에 대상 채팅이나 작가의 노트 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
    const charResolved = await this._resolvePinnedCharacterOwner(pin || charOwnerOnlyPin, {
      hasExplicitCrossChar,
      proposalOrMeta,
      requestBinding,
      actionVerb,
    });
    if (!charResolved.ok) {
      return { used: true, ok: false, code: charResolved.code || 'TARGET_CHANGED', error: charResolved.error };
    }
    const { char, charIndex, activeChatIndex, crossCharacter } = charResolved;
    const chats = Array.isArray(char.chats) ? char.chats : [];
    const fallbackChatIdx = Number.isInteger(rawChatIdx)
      ? rawChatIdx
      : (pin && Number.isInteger(pin.chatIndex) ? pin.chatIndex : (Number.isInteger(char.chatPage) ? char.chatPage : 0));
    let resolvedChatIdx;
    if (pin?.chatId) {
      try {
        resolvedChatIdx = this._resolvePinnedChatIndex(chats, fallbackChatIdx, pin.chatId, actionVerb);
      } catch (err) {
        return { used: true, ok: false, code: err?.code || 'TARGET_CHANGED', error: err.message };
      }
    } else if (pin?.chatFingerprint) {
      if (pin.chatExactUniqueAtCapture === false) {
        return { used: true, ok: false, code: 'TARGET_CHANGED', error: `요청/조회 시점부터 동일한 ID 없는 채팅이 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.` };
      }
      const hits = [];
      for (let ci = 0; ci < chats.length; ci++) {
        const c = chats[ci];
        if (c && !c.id && !c._placeholder && !isColdStoredChat(c) && matchesChatFingerprint(c, pin.chatFingerprint, ci)) {
          hits.push(ci);
        }
      }
      if (hits.length !== 1) {
        return { used: true, ok: false, code: 'TARGET_CHANGED', error: `요청/조회 이후 ID 없는 대상 채팅이 변경되거나 중복되어 ${actionVerb}을(를) 중단했습니다.` };
      }
      resolvedChatIdx = hits[0];
    } else {
      resolvedChatIdx = fallbackChatIdx;
    }
    if (!Number.isInteger(resolvedChatIdx) || resolvedChatIdx < 0 || resolvedChatIdx >= chats.length) {
      return { used: true, ok: false, code: 'TARGET_CHANGED', error: `대상 채팅을 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.` };
    }
    const expectedSlotEntry = chats[resolvedChatIdx];
    let chat;
    try {
      chat = await this._readChatAt(charIndex, resolvedChatIdx, char, { strict: true });
    } catch (err) {
      return { used: true, ok: false, code: err?.code || 'TARGET_CHANGED', error: err.message };
    }
    if (!chat) return { used: true, ok: false, code: 'TARGET_CHANGED', error: `대상 채팅 #${resolvedChatIdx + 1}을(를) 읽지 못했습니다.` };
    if (isColdStoredChat(chat)) {
      return { used: true, ok: false, error: `대상 채팅 #${resolvedChatIdx + 1}은(는) 콜드 스토리지에 보관 중이라 읽거나 수정할 수 없습니다.` };
    }
    if (pin || reqChatPin) {
      try {
        this._verifyPinnedChatIdentity(chat, resolvedChatIdx, char, pin || reqChatPin, actionVerb);
      } catch (err) {
        return { used: true, ok: false, code: err?.code || 'TARGET_CHANGED', error: err.message };
      }
    } else if (expectedSlotEntry && !isColdStoredChat(expectedSlotEntry)) {
      // Even with owner-only pin (no chat pin) and even on `_placeholder` stubs with `.id`,
      // compare fetched chat against pre-read list slot (H8/H9).
      if (expectedSlotEntry.id) {
        if (chat.id !== expectedSlotEntry.id) {
          return {
            used: true,
            ok: false,
            code: 'TARGET_CHANGED',
            error: `채팅 조회 도중 대상 채팅 순서가 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`,
          };
        }
      } else if (expectedSlotEntry._placeholder) {
        const phRes = verifyIdlessPlaceholderSlot(chats, resolvedChatIdx, expectedSlotEntry, chat, actionVerb);
        if (!phRes.ok) {
          return {
            used: true,
            ok: false,
            code: 'TARGET_CHANGED',
            error: phRes.error,
          };
        }
      } else if (chat.id || !matchesChatFingerprint(chat, buildChatFingerprint(expectedSlotEntry, resolvedChatIdx), resolvedChatIdx)) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: `채팅 조회 도중 ID 없는 대상 채팅이 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 시도해 주세요.`,
        };
      }
    }
    const liveNote = String(chat.note ?? '');
    if (pin?.contentHash && hashTextExact(liveNote) !== pin.contentHash) {
      return { used: true, ok: false, code: 'TARGET_CHANGED', error: `요청/조회 이후 작가의 노트 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.` };
    }
    const currentChatIdx = Number.isInteger(activeChatIndex)
      ? activeChatIndex
      : (Number.isInteger(char.chatPage) ? char.chatPage : null);
    const crossChat = crossCharacter || (Number.isInteger(currentChatIdx) && resolvedChatIdx !== currentChatIdx);
    const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex: resolvedChatIdx, crossCharacter, crossChat });
    return {
      used: true,
      ok: true,
      chat,
      char,
      charIndex,
      chatIndex: resolvedChatIdx,
      crossCharacter,
      crossChat,
      snap: {
        ok: true,
        target: {
          targetKind: 'chat_note',
          fieldKey: 'note',
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          ...(crossChat ? { targetChatIndex: resolvedChatIdx } : {}),
        },
        hostBinding: {
          charIndex,
          chatIndex: resolvedChatIdx,
          ...getChatBindingIdentity(chat, resolvedChatIdx, char),
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(crossChat ? { targetChatIndex: resolvedChatIdx, crossChat: true } : {}),
        },
        label: crossCharacter || crossChat ? `${prefix}작가의 노트` : '작가의 노트 (현재 채팅)',
        content: liveNote,
        charName: char?.name || '(이름 없음)',
      },
    };
  }

  _hasConflictingModuleDiscoveryPin(itemPins, slotIndex, expectedModuleId, expectedOwnerPin = null, liveMod = null) {
    if (!Array.isArray(itemPins) || itemPins.length === 0 || !Number.isInteger(slotIndex) || slotIndex < 0) {
      return false;
    }
    for (const p of itemPins) {
      if (!p || p.kind !== 'module_discovery' || p.truncatedOverflow) continue;
      if (p.moduleIndex !== slotIndex) continue;
      if (p.conflictWithPrior) return true;
      if (expectedModuleId || p.moduleId) {
        if (p.moduleId !== expectedModuleId) return true;
        continue;
      }
      if (p.pinnedModuleOwner) {
        if (expectedOwnerPin && isCompleteModuleOwnerPin(expectedOwnerPin)) {
          if (REQUIRED_MODULE_OWNER_PIN_FIELDS.some(k => p.pinnedModuleOwner[k] !== expectedOwnerPin[k])) {
            return true;
          }
        } else if (liveMod && !matchesModuleOwnerPin(liveMod, p.pinnedModuleOwner)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Resolves a `lua` target (`scope: 'module' | 'character'`) through its in-flight `read_item(lua)`
   * pin or pinned `openModuleId` / `moduleId` slot so reordering modules or cross-characters never
   * reads or overwrites the wrong Lua script in `update_lua` or `chunked_rewrite(lua)`.
   * @param {Record<string, any>} params
   */
  async _resolvePinnedLuaTarget({ scope = 'character', proposalOrMeta = {}, target = {}, requestBinding = null, readItemPins = null, readLorePins = null, actionVerb = '미리보기' }) {
    if (scope === 'module') {
      const effMod = resolveEffectiveExplicitModuleIndex(proposalOrMeta, target);
      if (effMod.hasExplicit && !effMod.valid) {
        return {
          used: true,
          ok: false,
          ...(effMod.raw === null ? { code: 'TARGET_CHANGED' } : {}),
          error: effMod.raw === null
            ? `제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)`
            : `제안이 가리키는 모듈 인덱스(${formatInvalidModuleIndex(effMod.raw)})가 올바르지 않습니다.`,
        };
      }
      const reqModSel = selectEffectiveModuleBindingWithPins(requestBinding, effMod.index, readItemPins, readLorePins);
      if (reqModSel?.conflict) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 ${actionVerb}을(를) 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.`,
        };
      }
      const rawModIdx = effMod.hasExplicit
        ? effMod.index
        : (Number.isInteger(reqModSel?.index) ? reqModSel.index : undefined);
      const lookupModId = reqModSel?.moduleId || null;
      const lookupPinnedModOwner = (reqModSel?.ownerPin || reqModSel?.legacyMissingOwnerPin)
        ? { pin: reqModSel.ownerPin, modIdx: reqModSel.index, legacyMissingOwnerPin: Boolean(reqModSel.legacyMissingOwnerPin) }
        : null;

      const pin = this._findInFlightItemPin(
        'lua',
        rawModIdx,
        {
          scope: 'module',
          ...(Number.isInteger(rawModIdx) ? { moduleIndex: rawModIdx } : {}),
          ...(lookupModId ? { moduleId: lookupModId } : {}),
        },
        requestBinding,
        readItemPins
      );
      if (pin?.conflictWithPrior) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: pin.ambiguousMultiplePins
            ? `여러 모듈의 Lua를 조회해 대상 모듈이 모호합니다. 수정할 모듈 번호(moduleIndex)를 명시해 주세요.`
            : (pin.truncatedOverflow
                ? `모듈 Lua 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
                : `요청/조회 사이에 대상 모듈이나 Lua 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`),
        };
      }
      if (
        (pin?.moduleId && lookupModId && pin.moduleId !== lookupModId) ||
        (pin?.moduleId && !lookupModId && (lookupPinnedModOwner?.pin || lookupPinnedModOwner?.legacyMissingOwnerPin)) ||
        (pin && !pin.moduleId && lookupModId)
      ) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청/조회 사이에 대상 모듈 식별자가 변경되어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }
      const pinnedModId = pin?.moduleId || lookupModId || null;
      const pinOwnerPin = !pinnedModId && pin ? (pin.pinnedModuleOwner || pin.pinnedModuleLua || null) : null;
      const reqOwnerPin = !pinnedModId ? (lookupPinnedModOwner?.pin || null) : null;
      const hasLegacyPinWithoutOwner = Boolean(pin && !pinnedModId && !isCompleteModuleOwnerPin(pinOwnerPin));
      const missingLegacyReqOwnerPin = Boolean(!pinnedModId && !reqOwnerPin && lookupPinnedModOwner?.legacyMissingOwnerPin);
      if (!pin && !pinnedModId && !reqOwnerPin && !missingLegacyReqOwnerPin) return { used: false };

      const { modules, permissionDenied } = await this.readModules();
      if (permissionDenied) return { used: true, ok: false, permissionDenied: true, error: DB_PERMISSION_ERROR };
      let modIdx = null;
      let verifiedOwnerPin = null;
      if (pinnedModId) {
        const hits = [];
        for (let mi = 0; mi < modules.length; mi++) {
          if (modules[mi] && modules[mi].id === pinnedModId) hits.push(mi);
        }
        if (hits.length !== 1) {
          return {
            used: true,
            ok: false,
            code: 'TARGET_CHANGED',
            error: hits.length > 1
              ? `동일한 ID를 가진 모듈이 중복되어 ${actionVerb}을(를) 중단했습니다. (중복 ${hits.length}건)`
              : `요청/조회 이후 대상 모듈이 삭제되었거나 변경되어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        modIdx = hits[0];
      } else {
        const effModIdx = Number.isInteger(rawModIdx)
          ? rawModIdx
          : (Number.isInteger(pin?.moduleIndex)
              ? pin.moduleIndex
              : (Number.isInteger(lookupPinnedModOwner?.modIdx) ? lookupPinnedModOwner.modIdx : null));
        if (!Number.isInteger(effModIdx) || !modules[effModIdx]) {
          return { used: true, ok: false, code: 'TARGET_CHANGED', error: `대상 모듈을 찾을 수 없어 ${actionVerb}을(를) 중단했습니다.` };
        }
        if (pin) {
          if (isCompleteModuleOwnerPin(pinOwnerPin)) {
            const vPin = verifyPinnedModuleOwnerAt(modules, effModIdx, pinOwnerPin, actionVerb);
            if (!vPin.ok) return { used: true, ok: false, code: 'TARGET_CHANGED', error: vPin.error };
            if (reqOwnerPin || missingLegacyReqOwnerPin) {
              const vReq = verifyPinnedModuleOwnerAt(modules, effModIdx, reqOwnerPin, actionVerb);
              if (!vReq.ok) return { used: true, ok: false, code: 'TARGET_CHANGED', error: vReq.error };
            }
            verifiedOwnerPin = pinOwnerPin;
          } else if (hasLegacyPinWithoutOwner) {
            // Legacy ID-less Lua read pin without a complete V2 owner pin: reject unless an
            // independently verified V2 requestBinding establishes the exact same intended owner (R25 H1).
            const partialConflict = Boolean(
              pinOwnerPin && typeof pinOwnerPin === 'object' && reqOwnerPin &&
              REQUIRED_MODULE_OWNER_PIN_FIELDS.some(k => pinOwnerPin[k] !== undefined && pinOwnerPin[k] !== reqOwnerPin[k])
            );
            const nameConflict = pin.moduleName !== null && pin.moduleName !== undefined && modules[effModIdx].name !== pin.moduleName;
            if (!isCompleteModuleOwnerPin(reqOwnerPin) || partialConflict || nameConflict) {
              const vFail = verifyPinnedModuleOwnerAt(modules, effModIdx, pinOwnerPin, actionVerb);
              return { used: true, ok: false, code: 'TARGET_CHANGED', error: vFail.error };
            }
            const vReq = verifyPinnedModuleOwnerAt(modules, effModIdx, reqOwnerPin, actionVerb);
            if (!vReq.ok) return { used: true, ok: false, code: 'TARGET_CHANGED', error: vReq.error };
            verifiedOwnerPin = reqOwnerPin;
          }
        } else {
          const v = verifyPinnedModuleOwnerAt(modules, effModIdx, reqOwnerPin, actionVerb);
          if (!v.ok) return { used: true, ok: false, code: 'TARGET_CHANGED', error: v.error };
          verifiedOwnerPin = reqOwnerPin;
        }
        modIdx = effModIdx;
      }
      const mod = modules[modIdx];
      const lua = extractLuaFromTriggers(mod.trigger);
      if (pin && pin.contentHash !== undefined && hashTextExact(lua.code) !== pin.contentHash) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청/조회 이후 모듈 "${mod.name || '무제'}" Lua 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }
      if (mod.id) this._lastMatchedModuleId = mod.id;
      const pinnedModuleOwner = !mod.id
        ? (isCompleteModuleOwnerPin(verifiedOwnerPin)
            ? { ...verifiedOwnerPin }
            : buildPinnedModuleOwner(modules, modIdx))
        : null;
      return {
        used: true,
        ok: true,
        moduleIndex: modIdx,
        snap: {
          ok: true,
          target: { targetKind: 'module_lua', moduleIndex: modIdx },
          hostBinding: {
            moduleIndex: modIdx,
            moduleId: mod.id || null,
            ...(pinnedModuleOwner ? { pinnedModuleOwner, pinnedModuleLua: { ...pinnedModuleOwner } } : {}),
          },
          moduleMatchedBy: 'pinned',
          moduleUncertain: false,
          label: `모듈 Lua (${mod.name})`,
          content: lua.code,
          isLua: lua.isLua,
          hasOtherTriggers: lua.hasOtherTriggers,
          otherTriggerCount: lua.otherTriggerCount,
          module: mod,
        },
      };
    }

    const hasExplicitCrossChar = Number.isInteger(proposalOrMeta?.targetCharIndex) && proposalOrMeta.targetCharIndex >= 0;
    const rawCharIdx = hasExplicitCrossChar
      ? proposalOrMeta.targetCharIndex
      : (Number.isInteger(target?.targetCharIndex) ? target.targetCharIndex : requestBinding?.charIndex);
    const pin = this._findInFlightItemPin('lua', rawCharIdx, { scope: 'character', charIndex: rawCharIdx }, requestBinding, readItemPins);
    if (!pin) return { used: false };
    if (pin.conflictWithPrior) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: pin.truncatedOverflow
          ? `캐릭터 Lua 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
          : `요청/조회 사이에 캐릭터 목록이나 Lua 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
    const charResolved = await this._resolvePinnedCharacterOwner(pin, {
      hasExplicitCrossChar,
      proposalOrMeta,
      requestBinding,
      actionVerb,
    });
    if (!charResolved.ok) {
      return { used: true, ok: false, code: charResolved.code || 'TARGET_CHANGED', error: charResolved.error };
    }
    const { char, charIndex, crossCharacter } = charResolved;
    const lua = extractLuaFromTriggers(char.triggerscript);
    if (pin.contentHash !== undefined && hashTextExact(lua.code) !== pin.contentHash) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: `요청/조회 이후 캐릭터 Lua 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
      };
    }
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    return {
      used: true,
      ok: true,
      char,
      charIndex,
      crossCharacter,
      snap: {
        ok: true,
        target: { targetKind: 'char_lua', ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        label: `${prefix}캐릭터 Lua (${char.name || '무제'})`,
        content: lua.code,
        isLua: lua.isLua,
        hasOtherTriggers: lua.hasOtherTriggers,
        otherTriggerCount: lua.otherTriggerCount,
        charName: char.name || '(이름 없음)',
      },
    };
  }

  /**
   * Owner-first single-snapshot loader for `upsert_regex` and `delete_regex`.
   * Resolves any in-flight regex pin's owner (`moduleId` or `charId`) BEFORE resolving `regexIndex`
   * inside that single snapshot, preventing cross-module / cross-character mis-deletes on reorder,
   * and always regenerates the preview label from the resolved entry.
   */
  /**
   * @param {Record<string, any>} params
   * @returns {Promise<HostActionResult>}
   */
  async _loadPinnedRegexTarget({
    scope,
    targetKind,
    rawIdx,
    proposal,
    target,
    requestBinding = null,
    readItemPins = null,
    readLorePins = null,
    actionVerb = '미리보기',
  }) {
    /** @type {HostActionResult} */
    let snap;
    let fullList = [];
    let prefix = '';
    let ownerBaseLabel = '';
    let inFlightRegexPin = null;

    if (scope === 'module') {
      const { modules, permissionDenied } = await this.readModules();
      if (permissionDenied) return { ok: false, permissionDenied: true, error: DB_PERMISSION_ERROR };

      const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
      if (effMod.hasExplicit && !effMod.valid) {
        return {
          ok: false,
          ...(effMod.raw === null ? { code: 'TARGET_CHANGED' } : {}),
          error: effMod.raw === null
            ? `제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)`
            : `제안이 가리키는 모듈 인덱스(${formatInvalidModuleIndex(effMod.raw)})가 올바르지 않습니다.`,
        };
      }
      const reqModSel = selectEffectiveModuleBindingWithPins(requestBinding, effMod.index, readItemPins, readLorePins);
      if (reqModSel?.conflict) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청/조회 사이에 대상 모듈 인덱스가 서로 다른 모듈을 가리켜 ${actionVerb}을(를) 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.`,
        };
      }
      let lookupModIdx = effMod.hasExplicit
        ? effMod.index
        : (Number.isInteger(reqModSel?.index) ? reqModSel.index : undefined);
      let lookupModId = reqModSel?.moduleId || null;

      if (reqModSel?.legacyMissingOwnerPin) {
        const v = verifyPinnedModuleOwnerAt(modules, reqModSel.index, reqModSel.ownerPin, actionVerb);
        if (!v.ok) return { ok: false, code: 'TARGET_CHANGED', error: v.error };
      }
      const reqBoundModId = lookupModId;
      const reqBoundOwnerPin = !reqBoundModId ? (reqModSel?.ownerPin || null) : null;
      if (!effMod.hasExplicit && !reqBoundModId && !reqBoundOwnerPin) {
        // Determine the intended request-time module slot (e.g., open module editor in free-talk mode)
        // BEFORE looking up regex pins so reading another module's regex #0 never hijacks it.
        // Keep reqBoundModId separate from any live module's `.id` so an ID-bearing replacement at
        // the same slot can never mask a legacy ID-less regex pin (R25 H1).
        const preMod = resolveModuleIndex(
          modules,
          {
            moduleIndex: lookupModIdx,
            moduleDomHints: target?.moduleDomHints,
          },
          this._lastMatchedModuleId
        );
        if (isUncertainModuleMatch(preMod.matchedBy)) {
          return { ok: false, moduleUncertain: true, error: MODULE_UNCERTAIN_ERROR };
        }
        if (Number.isInteger(preMod.index) && modules[preMod.index]) {
          lookupModIdx = preMod.index;
        }
      }

      if (rawIdx !== null && Number.isInteger(rawIdx)) {
        inFlightRegexPin = this._findInFlightItemPin(
          'regex',
          rawIdx,
          {
            targetKind,
            scope: 'module',
            ...(Number.isInteger(lookupModIdx) ? { moduleIndex: lookupModIdx } : {}),
            ...(reqBoundModId ? { moduleId: reqBoundModId } : {}),
          },
          requestBinding,
          readItemPins
        );
      }

      if (inFlightRegexPin?.conflictWithPrior) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: inFlightRegexPin.truncatedOverflow
            ? `정규식 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
            : `요청과 이어서 출력/조회 사이에 정규식 목록이나 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }

      if (
        (inFlightRegexPin?.moduleId && reqBoundModId && inFlightRegexPin.moduleId !== reqBoundModId) ||
        (inFlightRegexPin?.moduleId && !reqBoundModId && (reqBoundOwnerPin || reqModSel?.legacyMissingOwnerPin)) ||
        (inFlightRegexPin && !inFlightRegexPin.moduleId && reqBoundModId)
      ) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청/조회 사이에 대상 모듈 식별자가 변경되어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }

      let modIdx = null;
      const pinnedModId = inFlightRegexPin?.moduleId || reqBoundModId || null;
      let verifiedRegexOwnerPin = null;
      if (pinnedModId) {
        const modHits = [];
        for (let mi = 0; mi < modules.length; mi++) {
          if (modules[mi] && modules[mi].id === pinnedModId) modHits.push(mi);
        }
        if (modHits.length !== 1) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: `요청/조회 이후 대상 모듈이 삭제되었거나 중복되어 ${actionVerb}을(를) 중단했습니다.`,
          };
        }
        modIdx = modHits[0];
      } else if (inFlightRegexPin) {
        const pinOwnerPin = inFlightRegexPin.pinnedModuleOwner || inFlightRegexPin.pinnedModuleLua || null;
        const checkIdx = Number.isInteger(lookupModIdx)
          ? lookupModIdx
          : (Number.isInteger(inFlightRegexPin.moduleIndex)
              ? inFlightRegexPin.moduleIndex
              : (Number.isInteger(reqModSel?.index) ? reqModSel.index : pinOwnerPin?.moduleIndex));
        if (isCompleteModuleOwnerPin(pinOwnerPin)) {
          const vPin = verifyPinnedModuleOwnerAt(modules, checkIdx, pinOwnerPin, actionVerb);
          if (!vPin.ok) return { ok: false, code: 'TARGET_CHANGED', error: vPin.error };
          if (reqBoundOwnerPin) {
            const vReq = verifyPinnedModuleOwnerAt(modules, checkIdx, reqBoundOwnerPin, actionVerb);
            if (!vReq.ok) return { ok: false, code: 'TARGET_CHANGED', error: vReq.error };
          }
          modIdx = checkIdx;
          verifiedRegexOwnerPin = pinOwnerPin;
        } else {
          // Legacy ID-less regex read pin without a complete V2 owner pin: reject unless an
          // independently verified V2 requestBinding establishes the exact same intended owner (R25 H1).
          const partialConflict = Boolean(
            pinOwnerPin && typeof pinOwnerPin === 'object' && reqBoundOwnerPin &&
            REQUIRED_MODULE_OWNER_PIN_FIELDS.some(k => pinOwnerPin[k] !== undefined && pinOwnerPin[k] !== reqBoundOwnerPin[k])
          );
          const nameConflict = inFlightRegexPin.moduleName !== null && inFlightRegexPin.moduleName !== undefined &&
            modules[checkIdx]?.name !== inFlightRegexPin.moduleName;
          if (!isCompleteModuleOwnerPin(reqBoundOwnerPin) || partialConflict || nameConflict) {
            const vFail = verifyPinnedModuleOwnerAt(modules, checkIdx, pinOwnerPin, actionVerb);
            return { ok: false, code: 'TARGET_CHANGED', error: vFail.error };
          }
          const vReq = verifyPinnedModuleOwnerAt(modules, checkIdx, reqBoundOwnerPin, actionVerb);
          if (!vReq.ok) return { ok: false, code: 'TARGET_CHANGED', error: vReq.error };
          modIdx = checkIdx;
          verifiedRegexOwnerPin = reqBoundOwnerPin;
        }
      } else if (reqBoundOwnerPin) {
        const checkIdx = Number.isInteger(lookupModIdx)
          ? lookupModIdx
          : (Number.isInteger(reqModSel?.index) ? reqModSel.index : reqBoundOwnerPin.moduleIndex);
        const v = verifyPinnedModuleOwnerAt(modules, checkIdx, reqBoundOwnerPin, actionVerb);
        if (!v.ok) return { ok: false, code: 'TARGET_CHANGED', error: v.error };
        modIdx = checkIdx;
        verifiedRegexOwnerPin = reqBoundOwnerPin;
      } else {
        const resolvedMod = resolveModuleIndex(
          modules,
          {
            moduleIndex: lookupModIdx,
            moduleDomHints: !effMod.hasExplicit ? target?.moduleDomHints : undefined,
          },
          this._lastMatchedModuleId
        );
        if (isUncertainModuleMatch(resolvedMod.matchedBy)) {
          return { ok: false, moduleUncertain: true, error: MODULE_UNCERTAIN_ERROR };
        }
        modIdx = resolvedMod.index;
      }
      const mod = Number.isInteger(modIdx) ? modules[modIdx] : null;
      if (!mod) return { ok: false, error: '설치된 대상 모듈을 찾을 수 없습니다.' };
      if (mod.id) this._lastMatchedModuleId = mod.id;
      fullList = Array.isArray(mod.regex) ? mod.regex : [];
      ownerBaseLabel = `모듈 "${mod.name || '무제'}" 정규식`;
      const resolvedOwnerPin = !mod.id
        ? (isCompleteModuleOwnerPin(verifiedRegexOwnerPin)
            ? { ...verifiedRegexOwnerPin }
            : buildPinnedModuleOwner(modules, modIdx))
        : null;
      snap = {
        ok: true,
        target: { targetKind: 'module_regex', moduleIndex: modIdx, regexIndex: rawIdx },
        hostBinding: {
          moduleId: mod.id || null,
          moduleIndex: modIdx,
          ...(resolvedOwnerPin ? { pinnedModuleOwner: resolvedOwnerPin } : {}),
        },
        module: mod,
        fullRegexList: fullList,
      };
    } else {
      const rawCharIdx = proposal.targetCharIndex ?? target?.targetCharIndex ?? requestBinding?.charIndex;
      if (rawIdx !== null && Number.isInteger(rawIdx)) {
        inFlightRegexPin = this._findInFlightItemPin(
          'regex',
          rawIdx,
          { targetKind, scope: 'character', charIndex: rawCharIdx },
          requestBinding,
          readItemPins
        );
      }
      if (inFlightRegexPin?.conflictWithPrior) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: inFlightRegexPin.truncatedOverflow
            ? `정규식 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다.`
            : `요청과 이어서 출력/조회 사이에 정규식 목록이나 원문이 변경되어 ${actionVerb}을(를) 중단했습니다.`,
        };
      }

      const hasExplicitCrossChar = Number.isInteger(proposal.targetCharIndex) && proposal.targetCharIndex >= 0;
      const charResolved = await this._resolvePinnedCharacterOwner(inFlightRegexPin, {
        hasExplicitCrossChar,
        proposalOrMeta: proposal,
        requestBinding,
        actionVerb,
      });
      if (!charResolved.ok) return charResolved;
      const { char, charIndex, crossCharacter } = charResolved;
      fullList = Array.isArray(char.customscript) ? char.customscript : [];
      prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      ownerBaseLabel = `${prefix}캐릭터 정규식`;
      snap = {
        ok: true,
        target: {
          targetKind: 'char_regex',
          regexIndex: rawIdx,
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
        },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
        },
        fullRegexList: fullList,
      };
    }

    let idx = rawIdx;
    let existing = rawIdx !== null && fullList[rawIdx] ? fullList[rawIdx] : null;
    if (inFlightRegexPin?.pinnedRegex) {
      const resPin = resolvePinnedRegexIndex(fullList, rawIdx, inFlightRegexPin.pinnedRegex, { actionVerb });
      if (!resPin.ok) {
        return { ok: false, code: 'TARGET_CHANGED', error: resPin.error, label: ownerBaseLabel, target: snap.target };
      }
      idx = resPin.index;
      existing = fullList[idx] || null;
    }

    const baseLabel = existing
      ? `${ownerBaseLabel} #${idx + 1} (${existing.comment || '무제'})`
      : `${ownerBaseLabel} (${fullList.length}개)`;
    snap.target.regexIndex = idx;
    snap.entry = existing;
    snap.label = baseLabel;
    return { ok: true, snap, fullList, idx, existing, baseLabel };
  }

  async _resolveInFlightPinnedLore(targetKind, rawLoreIndex, proposal, target, requestBinding, extraReadLorePins = null, extraReadItemPins = null) {
    const readLorePins = Array.isArray(extraReadLorePins) && extraReadLorePins.length > 0
      ? extraReadLorePins
      : (Array.isArray(requestBinding?.readLorePins) ? requestBinding.readLorePins : null);
    const readItemPins = Array.isArray(extraReadItemPins) && extraReadItemPins.length > 0
      ? extraReadItemPins
      : (Array.isArray(requestBinding?.readItemPins) ? requestBinding.readItemPins : null);
    if ((!requestBinding || typeof requestBinding !== 'object') && !readLorePins?.length) {
      return { used: false };
    }
    const isCharOrChat = targetKind === 'char_lorebook' || targetKind === 'chat_lorebook';
    const isChatOnly = targetKind === 'chat_lorebook';
    const isModuleOnly = targetKind === 'module_lorebook';
    if (isModuleOnly) {
      const effMod = resolveEffectiveExplicitModuleIndex(proposal, target);
      if (effMod.hasExplicit && !effMod.valid) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: effMod.raw === null
            ? '제안의 moduleIndex가 null이어서 대상 모듈을 안전하게 특정할 수 없어 미리보기를 중단했습니다. (목록 재정렬로 인한 슬롯 충돌)'
            : `제안이 가리키는 모듈 인덱스(${formatInvalidModuleIndex(effMod.raw)})가 올바르지 않습니다.`,
        };
      }
    }

    const matchesOwnerHints = (pinOwner) => {
      if (isCharOrChat && proposal?.targetCharIndex !== undefined && proposal?.targetCharIndex !== null) {
        if (!Number.isInteger(pinOwner?.charIndex) || proposal.targetCharIndex !== pinOwner.charIndex) {
          return false;
        }
      }
      if (isChatOnly && proposal?.targetChatIndex !== undefined && proposal?.targetChatIndex !== null) {
        if (!Number.isInteger(pinOwner?.chatIndex) || proposal.targetChatIndex !== pinOwner.chatIndex) {
          return false;
        }
      }
      if (isModuleOnly && proposal?.moduleIndex !== undefined && proposal?.moduleIndex !== null) {
        if (Number.isInteger(pinOwner?.moduleIndex) && proposal.moduleIndex !== pinOwner.moduleIndex) {
          return false;
        }
      }
      return true;
    };

    // 1) Proposal-level pin (e.g., from a DEPENDENCY_MISSING sibling re-preview) ALWAYS wins;
    // 2) Priority read pin (e.g., chunked_rewrite captured source pin);
    // 3) Focused lorebook pin on requestBinding; 4) Tool-read lorebook pins
    let selectedPinnedLore = null;
    let selectedOwnerBinding = requestBinding || null;
    let selectedContentHash = null;
    let selectedSource = 'focus';
    let selectedIsFull = true;
    let selectedBeforeFields = null;

    if (requestBinding?.fromProposalPin && requestBinding?.pinnedLore && requestBinding.pinnedLoreKind === targetKind) {
      selectedPinnedLore = requestBinding.pinnedLore;
      selectedOwnerBinding = requestBinding;
      selectedContentHash = requestBinding.pinnedLore.fingerprint?.contentHash || null;
      selectedSource = 'proposal_pin';
      selectedIsFull = true;
      selectedBeforeFields = requestBinding.beforeFields || null;
    }

    if (!selectedPinnedLore && readLorePins && readLorePins.length > 0) {
      for (let i = readLorePins.length - 1; i >= 0; i--) {
        const pin = readLorePins[i];
        if (!pin || !pin.priority || pin.targetKind !== targetKind || !pin.pinnedLore) continue;
        if (!matchesOwnerHints(pin)) continue;
        selectedPinnedLore = pin.pinnedLore;
        selectedOwnerBinding = pin;
        selectedContentHash = pin.contentHash || pin.pinnedLore.fingerprint?.contentHash || null;
        selectedSource = pin.source || 'read_item';
        selectedIsFull = Boolean(pin.isFull);
        break;
      }
    }

    if (!selectedPinnedLore) {
      let focusMatch = null;
      if (requestBinding?.pinnedLore && requestBinding.pinnedLoreKind === targetKind) {
        const origIdx = requestBinding.pinnedLore.originalIndex;
        const idxMatches = !Number.isInteger(rawLoreIndex) || !Number.isInteger(origIdx) || rawLoreIndex === origIdx;
        if (idxMatches && matchesOwnerHints(requestBinding)) {
          focusMatch = {
            pinnedLore: requestBinding.pinnedLore,
            ownerBinding: requestBinding,
            contentHash: requestBinding.pinnedLore.fingerprint?.contentHash || null,
            source: 'focus',
            isFull: true,
          };
        }
      }

      let readMatch = null;
      let conflictingReadPins = false;
      let liveModuleSlotLoreConflict = false;
      let evictedLoreSlotConflict = false;
      const reqModIdForLore = isModuleOnly && Number.isInteger(proposal?.moduleIndex)
        ? (selectEffectiveModuleBindingWithPins(requestBinding, proposal.moduleIndex, readItemPins, readLorePins)?.moduleId || null)
        : null;
      const expectedLoreSlotKey = (() => {
        if (!Number.isInteger(rawLoreIndex)) return null;
        if (isModuleOnly) {
          const mi = Number.isInteger(proposal?.moduleIndex)
            ? proposal.moduleIndex
            : (Number.isInteger(target?.moduleIndex)
                ? target.moduleIndex
                : (Number.isInteger(requestBinding?.moduleIndex) ? requestBinding.moduleIndex : ''));
          return `m:${mi}:${rawLoreIndex}`;
        }
        const ci = Number.isInteger(proposal?.targetCharIndex)
          ? proposal.targetCharIndex
          : (Number.isInteger(target?.targetCharIndex)
              ? target.targetCharIndex
              : (Number.isInteger(requestBinding?.charIndex) ? requestBinding.charIndex : ''));
        if (isChatOnly) {
          const chi = Number.isInteger(proposal?.targetChatIndex)
            ? proposal.targetChatIndex
            : (Number.isInteger(target?.targetChatIndex)
                ? target.targetChatIndex
                : (Number.isInteger(requestBinding?.chatIndex) ? requestBinding.chatIndex : ''));
          return `c:${ci}:${chi}:${rawLoreIndex}`;
        }
        return `g:${ci}:${rawLoreIndex}`;
      })();
      if (readLorePins && readLorePins.length > 0) {
        for (let i = readLorePins.length - 1; i >= 0; i--) {
          const pin = readLorePins[i];
          if (!pin || pin.targetKind !== targetKind) continue;
          if (pin.truncatedOverflow) {
            if (
              isModuleOnly &&
              Number.isInteger(proposal?.moduleIndex) &&
              Array.isArray(pin.evictedLiveModuleIndices) &&
              pin.evictedLiveModuleIndices.includes(proposal.moduleIndex)
            ) {
              liveModuleSlotLoreConflict = true;
            }
            if (
              pin.evictedAll === true ||
              (expectedLoreSlotKey && Array.isArray(pin.evictedSlotKeys) && pin.evictedSlotKeys.includes(expectedLoreSlotKey))
            ) {
              evictedLoreSlotConflict = true;
            }
            continue;
          }
          if (!pin.pinnedLore) continue;
          const origIdx = pin.pinnedLore.originalIndex;
          const idxMatches = Number.isInteger(rawLoreIndex) && Number.isInteger(origIdx) && rawLoreIndex === origIdx;
          if (!idxMatches) continue;
          if (!matchesOwnerHints(pin)) {
            if (
              isModuleOnly &&
              reqModIdForLore &&
              pin.moduleId &&
              pin.moduleId !== reqModIdForLore &&
              ((Number.isInteger(pin.liveModuleIndex) && pin.liveModuleIndex === proposal.moduleIndex) ||
                (Array.isArray(pin.liveModuleIndices) && pin.liveModuleIndices.includes(proposal.moduleIndex)))
            ) {
              liveModuleSlotLoreConflict = true;
            }
            continue;
          }
          if (pin.conflictWithPrior) {
            conflictingReadPins = true;
            break;
          }
          readMatch = {
            pinnedLore: pin.pinnedLore,
            ownerBinding: pin,
            contentHash: pin.contentHash || pin.pinnedLore.fingerprint?.contentHash || null,
            source: pin.source || 'read_item',
            isFull: Boolean(pin.isFull),
          };
          break;
        }
      }

      if (conflictingReadPins || (!focusMatch && !readMatch && (liveModuleSlotLoreConflict || evictedLoreSlotConflict))) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: evictedLoreSlotConflict && !conflictingReadPins && !liveModuleSlotLoreConflict
            ? '로어북 핀 이력이 용량 제한으로 일부 생략되어 대상 항목을 안전하게 특정할 수 없어 미리보기를 중단했습니다. 해당 항목을 다시 조회한 뒤 요청해 주세요.'
            : '이전 시점과 이후 시점에 같은 인덱스로 조회한 로어북이 목록 재정렬로 인해 서로 다른 항목을 가리켜 미리보기를 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
        };
      }

      // If focus pin and read_item pin both match the same index but point to DIFFERENT entries
      // (e.g., list reordered between initial focus and read_item), fail closed instead of mixing permissions!
      if (focusMatch && readMatch && !sameLorePinEntry(focusMatch.pinnedLore, readMatch.pinnedLore)) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: '요청 시점의 포커스 로어북과 이후 조회한 로어북이 목록 재정렬로 인해 같은 인덱스에서 서로 다른 항목을 가리켜 미리보기를 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
        };
      }

      const chosen = focusMatch || readMatch;
      if (chosen) {
        selectedPinnedLore = chosen.pinnedLore;
        selectedOwnerBinding = chosen.ownerBinding;
        selectedContentHash = chosen.contentHash;
        selectedSource = chosen.source;
        selectedIsFull = chosen.isFull;
      }
    }

    if (!selectedPinnedLore) {
      return { used: false };
    }

    if (isModuleOnly && readItemPins && readItemPins.length > 0) {
      const checkSlot = Number.isInteger(selectedOwnerBinding?.moduleIndex)
        ? selectedOwnerBinding.moduleIndex
        : resolveEffectiveExplicitModuleIndex(proposal, target).index;
      if (
        Number.isInteger(checkSlot) &&
        this._hasConflictingModuleDiscoveryPin(
          readItemPins,
          checkSlot,
          selectedOwnerBinding?.moduleId || null,
          selectedOwnerBinding?.pinnedModuleOwner || null
        )
      ) {
        return {
          used: true,
          ok: false,
          code: 'TARGET_CHANGED',
          error: '이전 로어북 조회와 이후 목록 탐색 사이에 같은 모듈 인덱스가 서로 다른 모듈을 가리켜 미리보기를 중단했습니다. 목록 상태를 다시 확인한 뒤 요청해 주세요.',
        };
      }
    }

    const scope = isChatOnly ? 'chat' : isModuleOnly ? 'module' : 'character';
    // Ignore scope-irrelevant cross indices (e.g., targetChatIndex on a character lorebook)
    const scopedProposal = {
      ...proposal,
      ...(!isCharOrChat ? { targetCharIndex: undefined } : {}),
      ...(!isChatOnly ? { targetChatIndex: undefined } : {}),
      ...(!isModuleOnly ? { moduleIndex: undefined } : {}),
    };
    const loaded = await this._loadLorebookForPreview(scope, scopedProposal, target, selectedOwnerBinding);
    if (!loaded.ok) {
      return { used: true, ok: false, code: loaded.code || 'TARGET_CHANGED', error: loaded.error };
    }
    const bindingScope = isModuleOnly ? 'module' : isChatOnly ? 'chat' : 'character';
    const loreModIdx = isModuleOnly ? resolveEffectiveExplicitModuleIndex(scopedProposal, target).index : null;
    if (loaded.hostBinding && !this.doesHostBindingMatch(selectedOwnerBinding, loaded.hostBinding, bindingScope, { moduleIndex: loreModIdx })) {
      return {
        used: true,
        ok: false,
        code: 'TARGET_CHANGED',
        error: '요청/조회 대상 소유자(캐릭터·채팅·모듈)가 변경되어 미리보기를 중단했습니다. 다시 요청해 주세요.',
      };
    }
    const resolved = resolvePinnedLoreIndex(loaded.list, rawLoreIndex, selectedPinnedLore, { actionVerb: '미리보기' });
    if (!resolved.ok) {
      return { used: true, ok: false, code: 'TARGET_CHANGED', error: resolved.error };
    }
    if (selectedBeforeFields && loaded.list[resolved.index]) {
      try {
        assertBeforeFieldsUnchanged(
          loaded.list[resolved.index],
          selectedBeforeFields,
          `${loaded.scopeLabel} #${resolved.index + 1}`,
          { canonicalizer: canonicalLoreFieldValue }
        );
      } catch (err) {
        return { used: true, ok: false, code: 'TARGET_CHANGED', error: err.message };
      }
    }
    const origIdx = selectedPinnedLore.originalIndex;
    return {
      used: true,
      ok: true,
      index: resolved.index,
      originalIndex: Number.isInteger(origIdx) ? origIdx : resolved.index,
      originalModuleIndex: Number.isInteger(selectedOwnerBinding?.moduleIndex) ? selectedOwnerBinding.moduleIndex : null,
      list: loaded.list,
      entry: loaded.list[resolved.index] || null,
      loaded,
      pinnedLore: selectedPinnedLore,
      contentHash: selectedContentHash,
      source: selectedSource,
      isFull: selectedIsFull,
      beforeFields: selectedBeforeFields,
    };
  }

  /**
   * @param {Record<string, any>} proposal
   * @param {Record<string, any>} activeTarget
   * @param {Record<string, any>} [options]
   * @returns {Promise<HostActionResult>}
   */
  async _previewProposalInner(proposal, activeTarget, options = {}) {
    let target;
    try {
      target = this._resolveSafeTarget(proposal, activeTarget);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const requestBinding = options?.requestBinding || activeTarget?.requestBinding || null;
    if (requestBinding) {
      const { hasChunkModuleSource, chunkSrcModIdx } = this._resolvePreviewModuleContext(options);
      const scopeProposal = hasChunkModuleSource
        ? { ...proposal, moduleIndex: chunkSrcModIdx }
        : proposal;
      const scopeTarget = hasChunkModuleSource
        ? { ...target, moduleIndex: chunkSrcModIdx }
        : target;
      const bindingScope = this.getProposalBindingScope(scopeProposal, scopeTarget, requestBinding, { forActiveCheck: true });
      if (bindingScope !== 'none') {
        const requestedModIdx = bindingScope === 'module'
          ? (hasChunkModuleSource ? chunkSrcModIdx : resolveEffectiveExplicitModuleIndex(proposal, target).index)
          : null;
        const bindingCheck = await this.validateRequestBinding(
          requestBinding,
          bindingScope,
          '미리보기',
          requestedModIdx !== null ? { moduleIndex: requestedModIdx } : {}
        );
        if (!bindingCheck.ok) {
          return {
            ok: false,
            code: bindingCheck.code || 'TARGET_CHANGED',
            error: bindingCheck.error,
            target,
            hostBinding: requestBinding,
          };
        }
      }
    }
    const referenceError = await this._findReferenceError(proposal, target, options);
    if (referenceError) {
      return typeof referenceError === 'object'
        ? { ok: false, ...(referenceError.code ? { code: referenceError.code } : {}), error: referenceError.error }
        : { ok: false, error: referenceError };
    }

    if (proposal.action === 'patch_text' || proposal.action === 'replace_text') {
      let inFlightLore = { used: false };
      let snap;
      if (
        (target.targetKind === 'char_lorebook' || target.targetKind === 'chat_lorebook' || target.targetKind === 'module_lorebook') &&
        (requestBinding?.pinnedLore || options?.readLorePins?.length || requestBinding?.readLorePins?.length)
      ) {
        inFlightLore = await this._resolveInFlightPinnedLore(target.targetKind, target.loreIndex, proposal, target, requestBinding, options?.readLorePins || null, options?.readItemPins || null);
        if (inFlightLore.used && !inFlightLore.ok) {
          return {
            ok: false,
            code: inFlightLore.code || 'TARGET_CHANGED',
            error: inFlightLore.error,
            target,
            hostBinding: requestBinding,
          };
        }
      }
      if (inFlightLore.used && inFlightLore.ok) {
        const fk = target.fieldKey || 'content';
        const fieldErr = validateAllowedFieldKey(target.targetKind, fk);
        if (fieldErr) return { ok: false, error: fieldErr };
        const entry = inFlightLore.entry;
        snap = {
          ok: true,
          moduleUncertain: false,
          target: { ...inFlightLore.loaded.target, loreIndex: inFlightLore.index, fieldKey: fk },
          hostBinding: {
            ...(inFlightLore.loaded.hostBinding || {}),
            ...(entry ? { pinnedLore: buildPinnedLoreIdentity(entry, inFlightLore.originalIndex, inFlightLore.list), pinnedLoreKind: target.targetKind } : {}),
          },
          label: entry
            ? `${inFlightLore.loaded.scopeLabel} #${inFlightLore.index + 1} (${entry.comment || '무제'})`
            : `${inFlightLore.loaded.scopeLabel} (${inFlightLore.list.length}개)`,
          content: entry ? String(entry[fk] ?? '') : '',
          entry,
        };
      } else {
        snap = await this.readTargetSnapshot(
          target,
          (requestBinding || options?.readItemPins || options?.readLorePins)
            ? {
                ...(requestBinding ? { requestBinding } : {}),
                ...(options?.readItemPins ? { readItemPins: options.readItemPins } : {}),
                ...(options?.readLorePins ? { readLorePins: options.readLorePins } : {}),
              }
            : {}
        );
      }
      if (!snap.ok) return { ok: false, ...(snap.code ? { code: snap.code } : {}), error: snap.reason };
      if (snap.moduleUncertain) return { ok: false, error: MODULE_UNCERTAIN_ERROR, label: snap.label, target: snap.target };
      const kind = snap.target?.targetKind || target.targetKind;
      const nonEditableTextKinds = new Set(['general', 'char_regex', 'module_regex', 'plugin_v3']);
      if (!kind || nonEditableTextKinds.has(kind)) {
        return {
          ok: false,
          error: kind === 'plugin_v3'
            ? '플러그인(plugin_v3)은 직접 텍스트 편집(patch_text/replace_text)을 지원하지 않습니다. 검증·이중 확인을 거치는 upsert_plugin 액션을 사용해 주세요.'
            : `현재 대상(${kind || '없음'})에는 직접 텍스트 적용을 지원하지 않습니다. 상단에서 편집할 대상을 선택해 주세요. ` +
              '자유대화에서는 전용 동작을 쓰면 대상 선택 없이 됩니다: 캐릭터 필드·작가의 노트는 update_field, 첫 메시지는 update_greeting / create_greeting (자동 재요청).',
          label: snap.label,
          target: snap.target,
        };
      }
      if (kind === 'config' && (!snap.target?.fieldKey || !ALLOWED_CONFIG_KEYS.includes(snap.target.fieldKey))) {
        return {
          ok: false,
          error: '특정 설정 필드가 선택되지 않았습니다. 설정 변경에는 update_config를 사용하거나 상단에서 설정 필드를 선택하세요.',
          label: snap.label,
          target: snap.target,
        };
      }
      if (
        (kind === 'char_lorebook' || kind === 'chat_lorebook' || kind === 'module_lorebook') &&
        (!Number.isInteger(snap.target?.loreIndex) || !snap.entry)
      ) {
        return {
          ok: false,
          error: '수정할 로어북 항목이 선택되지 않았습니다. 상단에서 로어북 항목을 선택하거나 create_lorebook을 사용하세요.',
          label: snap.label,
          target: snap.target,
        };
      }
      if (
        kind === 'char_alt_greeting' &&
        !Number.isInteger(snap.target?.greetingIndex) &&
        snap.greetingCount === 0 &&
        proposal.action === 'replace_text'
      ) {
        // Nothing exists to overwrite, so "fill this empty field" can only mean: add the first one.
        const emptyGreetBinding = snap.hostBinding ? { ...snap.hostBinding } : {};
        const chatBind = requestBinding || await this.captureActiveRequestBinding();
        if (chatBind) emptyGreetBinding.chatBinding = JSON.parse(JSON.stringify(chatBind));
        return {
          ok: true,
          createsGreeting: true,
          before: '',
          after: String(proposal.content ?? ''),
          label: `캐릭터 · 추가 첫 메시지 #1 (새로 추가 · ${snap.charName || '무제'})`,
          target: snap.target,
          hostBinding: Object.keys(emptyGreetBinding).length > 0 ? emptyGreetBinding : null,
          warning: '추가 첫 메시지가 아직 없어 새 항목으로 추가합니다. 기존 첫 메시지와 기존 채팅은 바뀌지 않습니다.',
        };
      }
      if (kind === 'char_alt_greeting' && !Number.isInteger(snap.target?.greetingIndex)) {
        return {
          ok: false,
          error: '수정할 추가 첫 메시지 항목이 선택되지 않았습니다. 상단에서 고칠 항목을 고르거나, 새 항목을 만들려면 "추가 첫 메시지를 새로 만들어줘"라고 요청해 주세요(create_greeting).',
          label: snap.label,
          target: snap.target,
        };
      }
      if (kind === 'chat_input') {
        if (proposal.action === 'patch_text') {
          return {
            ok: false,
            error: '채팅 입력창(유저 대필)에는 replace_text로 완성된 대필 문장 전체를 제안해 주세요.',
            label: snap.label,
            target: snap.target,
          };
        }
        const draft = String(proposal.content ?? '');
        if (!draft.trim()) {
          return { ok: false, error: '대필할 메시지가 비어 있습니다.', label: snap.label, target: snap.target };
        }
        return {
          ok: true,
          before: '',
          after: draft,
          label: snap.label,
          target: snap.target,
          hostBinding: snap.hostBinding,
          warning: 'Plugin v3 보안 제한으로 본체 입력칸에 초안을 직접 채울 수는 없습니다. 아래 "복사", "💬 채팅에 추가"(되돌리기 가능), 또는 "🚀 바로 전송"을 이용해 주세요.',
        };
      }
      if (kind === 'chat_message' && !Number.isInteger(snap.target?.messageIndex)) {
        return {
          ok: false,
          error: '수정할 채팅 메시지가 없습니다. 채팅 대화가 있는 상태에서 메시지를 선택해 주세요.',
          label: snap.label,
          target: snap.target,
        };
      }
      if (kind === 'module_field' && !snap.module) {
        return {
          ok: false,
          error: '수정할 설치 모듈이 없습니다.',
          label: snap.label,
          target: snap.target,
        };
      }
      const before = snap.content;
      const keyBindingHint = inFlightLore.used
        ? { ...(snap.hostBinding || {}), pinnedLore: { ...(snap.hostBinding?.pinnedLore || {}), originalIndex: inFlightLore.originalIndex } }
        : snap.hostBinding;
      const replaceKeys = this._keysForTextTarget(snap.target, keyBindingHint);
      if (proposal.action === 'replace_text') {
        const fkCheck = snap.target?.fieldKey || 'content';
        if (inFlightLore.used && snap.entry && inFlightLore.pinnedLore?.fingerprint) {
          const fp = inFlightLore.pinnedLore.fingerprint;
          const fieldChangedInFlight = fkCheck === 'content'
            ? (inFlightLore.contentHash && hashTextExact(snap.entry.content ?? '') !== inFlightLore.contentHash)
            : ((fkCheck === 'comment' || fkCheck === 'key' || fkCheck === 'secondkey') && String(snap.entry[fkCheck] ?? '') !== fp[fkCheck]);
          if (fieldChangedInFlight) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              error: `요청/조회 이후 로어북 "${fkCheck}" 원문이 직접 변경되어 전체 덮어쓰기를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.`,
              before,
              label: snap.label,
              target: this._propagateTargetGuards(snap.target, target),
            };
          }
        }
        const truncErr = this._checkReplaceTargetGuard(before, target, '전체 덮어쓰기(replace_text)', replaceKeys);
        if (truncErr) {
          return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
        }
        const strictReplaceBound = Boolean(
          target?.strictEntryBoundLore ||
          requestBinding ||
          target?.requestBinding
        );
        // Check chat_message content hash EVEN when `before` was emptied to '' during LLM wait!
        if (
          kind === 'chat_message' &&
          Number.isInteger(snap.target?.messageIndex) &&
          requestBinding?.messageContentHash &&
          hashTextExact(String(before ?? '')) !== requestBinding.messageContentHash
        ) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: '요청 이후 대상 채팅 메시지 원문이 직접 변경되어 전체 덮어쓰기(replace_text)를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.',
            before,
            label: snap.label,
            target: this._propagateTargetGuards(snap.target, target),
          };
        }
        if (strictReplaceBound && typeof before === 'string' && before.length > 0) {
          let replaceBoundKey = '';
          if (kind === 'char_field' && snap.target?.fieldKey) {
            replaceBoundKey = buildContentBoundUnlockKey('char_field', {
              charId: snap.hostBinding?.charId,
              charIndex: snap.hostBinding?.charIndex,
              field: snap.target.fieldKey,
            }, before);
          } else if (kind === 'chat_note') {
            replaceBoundKey = buildContentBoundUnlockKey('authorNote', {
              charId: snap.hostBinding?.charId,
              charIndex: snap.hostBinding?.charIndex,
              chatId: snap.hostBinding?.chatId,
              chatIndex: snap.hostBinding?.chatIndex,
            }, before);
          } else if (kind === 'char_alt_greeting' && Number.isInteger(snap.target?.greetingIndex)) {
            replaceBoundKey = buildContentBoundUnlockKey('greeting', {
              charId: snap.hostBinding?.charId,
              charIndex: snap.hostBinding?.charIndex,
              greetingIndex: snap.target.greetingIndex,
            }, before);
          } else if (kind === 'char_lua' || kind === 'module_lua') {
            replaceBoundKey = buildContentBoundUnlockKey('lua', {
              scope: kind === 'module_lua' ? 'module' : 'character',
              charId: snap.hostBinding?.charId,
              charIndex: snap.hostBinding?.charIndex,
              moduleId: snap.hostBinding?.moduleId,
              moduleIndex: snap.target?.moduleIndex,
            }, before);
          } else if (kind === 'persona' && snap.entry) {
            replaceBoundKey = buildContentBoundUnlockKey('persona', {
              personaId: snap.entry.id || null,
              name: snap.entry.name,
              note: snap.entry.note,
              largePortrait: snap.entry.largePortrait,
              fieldKey: snap.target?.fieldKey || 'personaPrompt',
            }, before);
          } else if (kind === 'chat_message' && Number.isInteger(snap.target?.messageIndex)) {
            if (
              requestBinding?.messageContentHash &&
              hashTextExact(before) !== requestBinding.messageContentHash
            ) {
              return {
                ok: false,
                code: 'TARGET_CHANGED',
                error: '요청 이후 대상 채팅 메시지 원문이 직접 변경되어 전체 덮어쓰기(replace_text)를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.',
                before,
                label: snap.label,
                target: this._propagateTargetGuards(snap.target, target),
              };
            }
            replaceBoundKey = buildContentBoundUnlockKey('chat_message', {
              charId: snap.hostBinding?.charId,
              charIndex: snap.hostBinding?.charIndex,
              chatId: snap.hostBinding?.chatId,
              chatIndex: snap.hostBinding?.chatIndex,
              messageIndex: snap.target.messageIndex,
              messageId: snap.hostBinding?.messageId || null,
            }, before);
          }
          if (replaceBoundKey) {
            const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
            const boundAllowed =
              this._hasVerifiedRewrite([replaceBoundKey, ...replaceKeys], target) ||
              shownItems.includes(replaceBoundKey);
            if (!boundAllowed) {
              return {
                ok: false,
                code: 'TARGET_CHANGED',
                error: '요청 이후 대상 원문이 직접 변경되었거나 현재 원문의 전문이 전달되지 않아 전체 덮어쓰기(replace_text)를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.',
                before,
                label: snap.label,
                target: this._propagateTargetGuards(snap.target, target),
              };
            }
          }
        }
      }
      try {
        const after = proposal.action === 'patch_text'
          ? applyTextEdits(before, proposal.edits, proposal.title || snap.label)
          : String(proposal.content ?? '');
        const isLuaTarget = kind === 'char_lua' || kind === 'module_lua';
        const destructiveWarning = isLuaTarget && snap.hasOtherTriggers
          ? buildLuaDestructiveWarning(snap.otherTriggerCount)
          : null;
        const isLoreTarget = kind === 'char_lorebook' || kind === 'chat_lorebook' || kind === 'module_lorebook';
        const bindingOut = snap.hostBinding ? { ...snap.hostBinding } : {};
        if (isLoreTarget && snap.entry) {
          const origIdx = inFlightLore.used ? inFlightLore.originalIndex : snap.target?.loreIndex;
          bindingOut.pinnedLore = snap.hostBinding?.pinnedLore
            ? { ...snap.hostBinding.pinnedLore, originalIndex: origIdx }
            : buildPinnedLoreIdentity(snap.entry, origIdx, inFlightLore.list || null);
          bindingOut.pinnedLoreKind = kind;
        }
        if (proposal.action === 'replace_text') {
          const fk = snap.target?.fieldKey || 'content';
          const beforeVal = isLoreTarget && snap.entry
            ? canonicalLoreFieldValue(snap.entry, fk)
            : String(before ?? '');
          bindingOut.beforeFields = { [fk]: snapshotFieldToken(beforeVal) };
        }
        return {
          ok: true,
          before,
          after,
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
          hostBinding: Object.keys(bindingOut).length > 0 ? bindingOut : null,
          destructiveWarning,
          requiresConfirm: Boolean(destructiveWarning),
          confirmLabel: destructiveWarning ? '기존 V1/V2 트리거가 삭제되고 Lua로 대체됨을 확인했습니다' : null,
        };
      } catch (err) {
        return { ok: false, error: err.message, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
      }
    }

    if (proposal.action === 'update_lua') {
      const scope = proposal.scope === 'module' ? 'module_lua' : 'char_lua';
      let snap = null;
      if (!options?.expectedChunkSource) {
        const pinnedLua = await this._resolvePinnedLuaTarget({
          scope: proposal.scope === 'module' ? 'module' : 'character',
          proposalOrMeta: proposal,
          target,
          requestBinding,
          readItemPins: options?.readItemPins || null,
          readLorePins: options?.readLorePins || null,
          actionVerb: '미리보기',
        });
        if (pinnedLua.used) {
          if (!pinnedLua.ok) {
            return {
              ok: false,
              code: pinnedLua.code || 'TARGET_CHANGED',
              repreviewable: false,
              error: pinnedLua.error,
              target: this._propagateTargetGuards(target, target),
            };
          }
          snap = pinnedLua.snap;
        }
      }
      if (!snap) {
        const luaSnapBinding = (
          scope === 'module_lua' &&
          options?.expectedChunkSource?.sourceWasRequestBound &&
          options?.expectedChunkSource?.sourceHostBinding
        )
          ? options.expectedChunkSource.sourceHostBinding
          : requestBinding;
        const hasExplicitLuaMod = Boolean(proposal && Object.hasOwn(proposal, 'moduleIndex') && proposal.moduleIndex !== undefined);
        snap = await this.readTargetSnapshot({
          targetKind: scope,
          moduleIndex: hasExplicitLuaMod ? proposal.moduleIndex : target.moduleIndex,
          moduleDomHints: !hasExplicitLuaMod ? target.moduleDomHints : undefined,
          ...(proposal.targetCharIndex !== undefined ? { targetCharIndex: proposal.targetCharIndex } : {}),
        }, (luaSnapBinding || options?.readItemPins || options?.readLorePins)
          ? {
              ...(luaSnapBinding ? { requestBinding: luaSnapBinding } : {}),
              ...(options?.readItemPins ? { readItemPins: options.readItemPins } : {}),
              ...(options?.readLorePins ? { readLorePins: options.readLorePins } : {}),
            }
          : {});
      }
      if (!snap.ok) {
        const isDep = scope === 'module_lua' && !snap.permissionDenied && snap.code !== 'TARGET_CHANGED';
        return {
          ok: false,
          ...(snap.code ? { code: snap.code } : (isDep ? { code: 'DEPENDENCY_MISSING', repreviewable: true } : {})),
          error: snap.reason,
          target: this._propagateTargetGuards(target, target),
        };
      }
      if (snap.moduleUncertain) return { ok: false, error: MODULE_UNCERTAIN_ERROR, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
      const before = snap.content;
      const chunkErr = this._checkExpectedChunkSource(options?.expectedChunkSource, snap, target, 'Lua');
      if (chunkErr) return chunkErr;
      if (!proposal.edits) {
        const luaScope = scope === 'module_lua' ? 'module' : 'character';
        const rawLuaKeys = this._candidateItemKeys('lua', {
          scope: luaScope,
          moduleIndex: snap.target?.moduleIndex,
          charIndex: snap.hostBinding?.charIndex,
          crossCharacter: Boolean(snap.hostBinding?.crossCharacter),
        });
        const liveBoundLuaKey = buildContentBoundUnlockKey('lua', {
          scope: luaScope,
          charId: snap.hostBinding?.charId,
          charIndex: snap.hostBinding?.charIndex,
          moduleId: snap.hostBinding?.moduleId,
          moduleIndex: snap.target?.moduleIndex,
        }, before);
        const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
        const strictBound = Boolean(
          target?.strictEntryBoundLore ||
          requestBinding ||
          target?.requestBinding ||
          shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
        );
        const luaKeys = strictBound ? [liveBoundLuaKey] : [...rawLuaKeys, liveBoundLuaKey];
        const focus = target?.directFocus || target;
        const isDirectFocus = !strictBound &&
          focus.targetKind === scope &&
          !snap.hostBinding?.crossCharacter &&
          (luaScope !== 'module' || focus.moduleIndex === snap.target?.moduleIndex);
        const truncErr = this._itemOverwriteError(luaKeys, before, target, 'Lua 전체 교체', { isDirectFocus });
        if (truncErr) {
          return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
        }
      }
      try {
        const after = proposal.edits
          ? applyTextEdits(before, proposal.edits, 'Lua 스크립트')
          : String(proposal.code ?? proposal.content ?? '');
        const destructiveWarning = snap.hasOtherTriggers
          ? buildLuaDestructiveWarning(snap.otherTriggerCount)
          : null;
        const luaBinding = snap.hostBinding ? { ...snap.hostBinding } : {};
        if (!proposal.edits) {
          luaBinding.beforeFields = { code: snapshotFieldToken(String(before ?? '')) };
        }
        return {
          ok: true,
          before,
          after,
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
          hostBinding: Object.keys(luaBinding).length > 0 ? luaBinding : null,
          warning: destructiveWarning,
          destructiveWarning,
          requiresConfirm: Boolean(destructiveWarning),
          confirmLabel: destructiveWarning ? '기존 V1/V2 트리거가 삭제되고 Lua로 대체됨을 확인했습니다' : null,
        };
      } catch (err) {
        return { ok: false, error: err.message, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
      }
    }

    if (proposal.action === 'update_lorebook') {
      const scope = proposal.scope || target.loreScope || (target.targetKind?.startsWith('module_') ? 'module' : target.targetKind === 'chat_lorebook' ? 'chat' : 'character');
      const targetKind = scope === 'chat' ? 'chat_lorebook' : scope === 'module' ? 'module_lorebook' : 'char_lorebook';
      const rawLoreIndex = Number.isInteger(proposal.loreIndex) ? proposal.loreIndex : target.loreIndex;
      const fieldKey = proposal.fieldKey || 'content';
      const fieldErr = validateAllowedFieldKey(targetKind, fieldKey);
      if (fieldErr) return { ok: false, error: fieldErr };
      const inFlightLore = await this._resolveInFlightPinnedLore(targetKind, rawLoreIndex, proposal, target, requestBinding, options?.readLorePins || null, options?.readItemPins || null);
      if (inFlightLore.used && !inFlightLore.ok) {
        return {
          ok: false,
          code: inFlightLore.code || 'TARGET_CHANGED',
          error: inFlightLore.error,
          target,
          hostBinding: requestBinding,
        };
      }
      let loaded;
      let loreIndex;
      let originalLoreIndex;
      if (inFlightLore.used && inFlightLore.ok) {
        loaded = inFlightLore.loaded;
        loreIndex = inFlightLore.index;
        originalLoreIndex = inFlightLore.originalIndex;
      } else {
        const effLoreBind = scope === 'module'
          ? requestBinding
          : this._effectiveReadBinding(proposal, requestBinding, { isChat: scope === 'chat' });
        loaded = await this._loadLorebookForPreview(scope, proposal, target, effLoreBind, {
          readItemPins: options?.readItemPins || null,
          readLorePins: options?.readLorePins || null,
        });
        if (!loaded.ok) {
          const isDep = Boolean(loaded.repreviewable) || (scope === 'module' && !loaded.permissionDenied && !loaded.moduleUncertain && loaded.code !== 'TARGET_CHANGED');
          return {
            ok: false,
            ...(loaded.code ? { code: loaded.code } : (isDep ? { code: 'DEPENDENCY_MISSING', repreviewable: true } : {})),
            error: loaded.error,
            label: loaded.label,
            target: this._propagateTargetGuards(loaded.target || target, target),
          };
        }
        loreIndex = rawLoreIndex;
        originalLoreIndex = rawLoreIndex;
      }
      const entry = Number.isInteger(loreIndex) ? loaded.list[loreIndex] : null;
      /** @type {Record<string, any>} */
      const snapTarget = {
        ...loaded.target,
        loreIndex: Number.isInteger(loreIndex) ? loreIndex : null,
        fieldKey,
      };
      const snapLabel = entry
        ? `${loaded.scopeLabel} #${loreIndex + 1} (${entry.comment || '무제'})`
        : `${loaded.scopeLabel} (${loaded.list.length}개)`;
      if (!entry) {
        return {
          ok: false,
          code: 'DEPENDENCY_MISSING',
          repreviewable: true,
          error: `수정할 로어북 항목(#${loreIndex})을 찾을 수 없습니다.`,
          target: this._propagateTargetGuards(snapTarget, target),
        };
      }

      const before = String(entry[fieldKey] ?? '');
      const originalModuleIndex = inFlightLore.used && Number.isInteger(inFlightLore.originalModuleIndex)
        ? inFlightLore.originalModuleIndex
        : snapTarget.moduleIndex;
      const buildLoreKeys = (idxVal, modIdxVal = snapTarget.moduleIndex) => this._candidateItemKeys('lorebook', {
        scope,
        loreIndex: idxVal,
        moduleIndex: modIdxVal,
        charIndex: loaded.hostBinding?.charIndex,
        chatIndex: loaded.hostBinding?.chatIndex,
        crossCharacter: Boolean(loaded.hostBinding?.crossCharacter),
        crossChat: Boolean(loaded.hostBinding?.crossChat),
      });
      // Use ONLY the read/focus-time index (originalLoreIndex / originalModuleIndex) for full-text unlock keys
      // AND bind full-text permissions to (owner, entry identity, contentHash) whenever entry-bound keys exist
      // so a different entry at the same index can NEVER borrow full-text permission!
      const rawIndexLoreKeys = buildLoreKeys(originalLoreIndex, originalModuleIndex);
      const liveEntryUnlockKey = buildLoreEntryUnlockKey(scope, loaded.hostBinding, entry, String(entry.content ?? ''));
      const shownList = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
      const hasAnyEntryBoundKey = shownList.some(k => typeof k === 'string' && k.startsWith('lorebook-entry:'));
      const hasConflictingReadPin = Array.isArray(options?.readLorePins) && options.readLorePins.some(p =>
        p &&
        p.targetKind === targetKind &&
        Array.isArray(p.unlockKeys) &&
        p.unlockKeys.some(k => rawIndexLoreKeys.includes(k)) &&
        (!matchesPinnedLoreEntry(entry, p.pinnedLore) || (p.contentHash && p.contentHash !== hashTextExact(entry.content ?? '')))
      );
      const strictEntryBoundLore = Boolean(
        hasAnyEntryBoundKey ||
        hasConflictingReadPin ||
        target?.strictEntryBoundLore ||
        requestBinding ||
        target?.requestBinding
      );
      const loreKeys = strictEntryBoundLore
        ? [liveEntryUnlockKey]
        : [...rawIndexLoreKeys, liveEntryUnlockKey];
      const focus = target?.directFocus || target;
      const focusedFieldKey = focus.fieldKey || 'content';
      const focusPinnedLore =
        (focus.pinnedLore && focus.pinnedLoreKind === targetKind ? focus.pinnedLore : null) ||
        (!requestBinding?.fromProposalPin && requestBinding?.pinnedLore && requestBinding.pinnedLoreKind === targetKind ? requestBinding.pinnedLore : null);
      const focusOwnerMatches = () => {
        if (scope === 'module') {
          if (focus.moduleId && loaded.hostBinding?.moduleId) return focus.moduleId === loaded.hostBinding.moduleId;
          return focus.moduleIndex === originalModuleIndex;
        }
        if (focus.charId && loaded.hostBinding?.charId && focus.charId !== loaded.hostBinding.charId) return false;
        if (scope === 'chat' && focus.chatId && loaded.hostBinding?.chatId && focus.chatId !== loaded.hostBinding.chatId) return false;
        return true;
      };
      const isDirectFocusEntry = focus.targetKind === targetKind &&
        !loaded.hostBinding?.crossCharacter &&
        !loaded.hostBinding?.crossChat &&
        focusOwnerMatches() &&
        (focusPinnedLore
          ? matchesPinnedLoreEntry(entry, focusPinnedLore)
          : (focus.loreIndex === originalLoreIndex && (!inFlightLore.used || inFlightLore.source !== 'read_item' || originalLoreIndex === focus.loreIndex)));
      const isDirectFocusFor = (fk) => isDirectFocusEntry && focusedFieldKey === fk;
      const nextMode = proposal.mode && ['normal', 'constant', 'multiple', 'child', 'folder'].includes(proposal.mode)
        ? proposal.mode
        : String(entry.mode || 'normal');
      const fullContentWrite =
        (!proposal.edits && fieldKey === 'content' && proposal.content !== undefined) ||
        (fieldKey !== 'content' && proposal.content !== undefined) ||
        (nextMode === 'folder' && String(entry.content ?? '').length > 0);
      if (fullContentWrite && inFlightLore.used && inFlightLore.contentHash) {
        if (hashTextExact(entry.content ?? '') !== inFlightLore.contentHash) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: '요청/조회 이후 로어북 본문이 직접 변경되어 전체 덮어쓰기를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.',
            before,
            label: snapLabel,
            target: this._propagateTargetGuards(snapTarget, target),
          };
        }
      }
      if (!proposal.edits && (proposal[fieldKey] !== undefined || (fieldKey === 'content' && proposal.content !== undefined))) {
        const truncErr = this._itemOverwriteError(loreKeys, before, target, '로어북 본문 전체 덮어쓰기', {
          isDirectFocus: isDirectFocusFor(fieldKey),
        });
        if (truncErr) return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before, label: snapLabel, target: this._propagateTargetGuards(snapTarget, target) };
      }
      if (fieldKey !== 'content' && proposal.content !== undefined) {
        const truncErr = this._itemOverwriteError(loreKeys, String(entry.content ?? ''), target, '로어북 본문 전체 덮어쓰기', {
          isDirectFocus: isDirectFocusFor('content'),
        });
        if (truncErr) return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before, label: snapLabel, target: this._propagateTargetGuards(snapTarget, target) };
      }
      if (fullContentWrite && inFlightLore.used && inFlightLore.source !== 'focus' && inFlightLore.source !== 'proposal_pin' && !inFlightLore.isFull) {
        const directFocusFull = isDirectFocusFor('content') && !target?.contentTruncated && String(entry.content ?? '').length <= this.maxContentChars;
        if (!directFocusFull && String(entry.content ?? '').length > 0) {
          return {
            ok: false,
            code: 'TRUNCATED_OVERWRITE',
            error: `로어북 본문(${String(entry.content ?? '').length.toLocaleString()}자)은 일부/목차만 조회된 상태라 전체 덮어쓰기를 차단했습니다. 부분 편집(edits)을 쓰거나 read_item으로 전문을 확인한 뒤 제안해 주세요.`,
            before,
            label: snapLabel,
            target: this._propagateTargetGuards(snapTarget, target),
          };
        }
      }
      if (nextMode === 'folder' && String(entry.content ?? '').length > 0) {
        const truncErr = this._itemOverwriteError(loreKeys, String(entry.content ?? ''), target, '폴더 변환에 따른 로어북 본문 삭제', {
          isDirectFocus: isDirectFocusFor('content'),
        });
        if (truncErr) return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before, label: snapLabel, target: this._propagateTargetGuards(snapTarget, target) };
      }

      // Pin the existing lorebook entry & its beforeFields BEFORE checking folder dependency
      // so a DEPENDENCY_MISSING sibling re-preview can never lose identity or divert to a reordered entry!
      const baseLoreBinding = {
        ...(loaded.hostBinding || {}),
        fromProposalPin: true,
        pinnedLore: {
          ...(inFlightLore.used && inFlightLore.source === 'proposal_pin' && inFlightLore.pinnedLore
            ? inFlightLore.pinnedLore
            : buildPinnedLoreIdentity(entry, originalLoreIndex, loaded.list)),
          ...(scope === 'module' && Number.isInteger(originalModuleIndex) ? { originalModuleIndex } : {}),
        },
        pinnedLoreKind: targetKind,
        beforeFields: (inFlightLore.used && inFlightLore.source === 'proposal_pin' && inFlightLore.beforeFields)
          ? inFlightLore.beforeFields
          : collectLoreBeforeFields(proposal, entry, fieldKey),
      };

      const folderRes = resolveLorebookFolderProposal(loaded.list, proposal, entry);
      if (!folderRes.ok) {
        return {
          ok: false,
          code: 'DEPENDENCY_MISSING',
          repreviewable: true,
          error: folderRes.error,
          before,
          label: snapLabel,
          target: this._propagateTargetGuards(snapTarget, target),
          hostBinding: baseLoreBinding,
        };
      }

      const resolvedInput = folderRes.resolvedFolder !== undefined
        ? { ...proposal, folder: folderRes.resolvedFolder }
        : proposal;
      const nextEntry = normalizeLorebookEntry(resolvedInput, entry);
      if (proposal.edits) {
        try {
          nextEntry[fieldKey] = applyTextEdits(before, proposal.edits, '로어북');
        } catch (err) {
          return { ok: false, error: err.message, before, label: snapLabel, target: this._propagateTargetGuards(snapTarget, target) };
        }
      }
      const after = String(nextEntry[fieldKey] ?? '');
      const metaChanges = computeLoreMetaChanges(entry, nextEntry, loaded.list, fieldKey);
      const loreBinding = {
        ...baseLoreBinding,
        ...(folderRes.resolvedFolder !== undefined ? { pinnedFolderKey: folderRes.resolvedFolder } : {}),
      };
      return {
        ok: true,
        before,
        after,
        metaChanges,
        label: snapLabel,
        target: this._propagateTargetGuards(snapTarget, target),
        hostBinding: loreBinding,
      };
    }

    if (proposal.action === 'organize_lorebook') {
      const scope = proposal.scope || target.loreScope || (target.targetKind?.startsWith('module_') ? 'module' : target.targetKind === 'chat_lorebook' ? 'chat' : 'character');
      const effLoreBind = scope === 'module'
        ? requestBinding
        : this._effectiveReadBinding(proposal, requestBinding, { isChat: scope === 'chat' });
      const loaded = await this._loadLorebookForPreview(scope, proposal, target, effLoreBind, {
        readItemPins: options?.readItemPins || null,
        readLorePins: options?.readLorePins || null,
      });
      if (!loaded.ok) {
        const isDep = Boolean(loaded.repreviewable) || (scope === 'module' && !loaded.permissionDenied && !loaded.moduleUncertain && loaded.code !== 'TARGET_CHANGED');
        return {
          ok: false,
          ...(loaded.code ? { code: loaded.code } : (isDep ? { code: 'DEPENDENCY_MISSING', repreviewable: true } : {})),
          error: loaded.error,
          label: loaded.label,
          target: this._propagateTargetGuards(loaded.target || target, target),
        };
      }
      const plan = planOrganizeLorebook(loaded.list, proposal);
      if (!plan.ok) {
        return {
          ok: false,
          code: 'DEPENDENCY_MISSING',
          repreviewable: true,
          error: plan.error,
          label: loaded.scopeLabel,
          target: this._propagateTargetGuards(loaded.target, target),
        };
      }
      const defaultTitle = plan.isRoot
        ? `${loaded.scopeLabel} · ${plan.movableIndices.length}개 항목 최상위로 이동`
        : plan.willCreateFolder
          ? `${loaded.scopeLabel} · "${plan.newFolderName}" 폴더 생성 및 ${plan.movableIndices.length}개 이동`
          : `${loaded.scopeLabel} · "${plan.folderLabel}" 폴더로 ${plan.movableIndices.length}개 이동`;
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        metaChanges: plan.metaChanges,
        warning: plan.warning,
        label: defaultTitle,
        target: loaded.target,
        hostBinding: loaded.hostBinding || null,
      };
    }

    if (proposal.action === 'update_persona') {
      if (isAmbiguousPersonaTarget(proposal, target)) {
        return { ok: false, error: AMBIGUOUS_PERSONA_ERROR };
      }
      const fieldKey = proposal.fieldKey || 'personaPrompt';
      const fieldErr = validateAllowedFieldKey('persona', fieldKey);
      if (fieldErr) return { ok: false, error: fieldErr };
      // Read personas ONCE and perform pin resolution, overwrite checks, and preview on this EXACT snapshot!
      const { personas, selectedPersona, permissionDenied } = await this.readPersonas();
      if (permissionDenied) return { ok: false, error: DB_PERMISSION_ERROR };

      const explicitIdx = Number.isInteger(proposal.personaIndex)
        ? proposal.personaIndex
        : (Number.isInteger(target.personaIndex) ? target.personaIndex : null);
      const inFlightPersonaPin = !options?.expectedChunkSource
        ? this._findInFlightItemPin('persona', explicitIdx, {}, requestBinding, options?.readItemPins || null)
        : null;
      let resolvedPersonaIdx = explicitIdx !== null ? explicitIdx : selectedPersona;
      if (inFlightPersonaPin) {
        if (inFlightPersonaPin.conflictWithPrior) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: inFlightPersonaPin.truncatedOverflow
              ? '페르소나 핀 이력이 용량 제한으로 일부 생략되어 안전하게 대상을 특정할 수 없어 미리보기를 중단했습니다. 대상 페르소나를 다시 조회해 주세요.'
              : '요청과 이어서 출력/조회 사이에 페르소나 목록이나 원문이 변경되어 미리보기를 중단했습니다.',
            target: this._propagateTargetGuards(target, target),
          };
        }
        const baseIdx = explicitIdx !== null
          ? explicitIdx
          : (Number.isInteger(inFlightPersonaPin.originalIndex) ? inFlightPersonaPin.originalIndex : selectedPersona);
        try {
          resolvedPersonaIdx = this._resolvePinnedPersonaIndex(personas, baseIdx, inFlightPersonaPin, '미리보기');
        } catch (err) {
          return {
            ok: false,
            code: err?.code || 'TARGET_CHANGED',
            error: err.message,
            target: this._propagateTargetGuards(target, target),
          };
        }
      }
      const entry = Number.isInteger(resolvedPersonaIdx) ? (personas[resolvedPersonaIdx] ?? null) : null;
      if (!entry) {
        return {
          ok: false,
          code: 'DEPENDENCY_MISSING',
          repreviewable: true,
          error: '수정할 페르소나를 찾을 수 없습니다.',
          target: this._propagateTargetGuards({ targetKind: 'persona', personaIndex: resolvedPersonaIdx, fieldKey }, target),
        };
      }
      const snap = {
        ok: true,
        target: { targetKind: 'persona', personaIndex: resolvedPersonaIdx, fieldKey },
        hostBinding: {
          personaIndex: resolvedPersonaIdx,
          personaId: entry.id || null,
          personaPromptHash: hashTextExact(String(entry.personaPrompt ?? '')),
          pinnedPersona: buildPinnedPersonaIdentity(entry, resolvedPersonaIdx, personas),
        },
        label: `페르소나 #${resolvedPersonaIdx + 1} (${entry.name || '무제'})`,
        content: String(entry[fieldKey] ?? ''),
        entry,
        selectedPersona,
      };

      const plan = this._planPersonaUpdate(proposal, entry);
      if (!plan.ok) {
        return {
          ok: false,
          error: plan.error,
          before: String(entry[fieldKey] ?? ''),
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
        };
      }

      const displayFieldKey = plan.displayFieldKey;
      const before = String(entry[displayFieldKey] ?? '');
      const chunkErr = this._checkExpectedChunkSource(options?.expectedChunkSource, snap, target, '페르소나');
      if (chunkErr) return chunkErr;
      const pIdx = resolvedPersonaIdx;
      const personaGuardErr = this._personaFieldsOverwriteError(proposal, entry, pIdx, target, {
        requestBinding,
        guardIdx: inFlightPersonaPin && Number.isInteger(inFlightPersonaPin.originalIndex) ? inFlightPersonaPin.originalIndex : pIdx,
        plan,
      });
      if (personaGuardErr) {
        return {
          ok: false,
          code: 'TRUNCATED_OVERWRITE',
          error: personaGuardErr,
          before,
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
        };
      }

      const nextEntry = plan.nextEntry;
      const after = String(nextEntry[displayFieldKey] ?? '');
      const metaChanges = computeMetaChanges(entry, nextEntry, PERSONA_META_SPECS, displayFieldKey);
      const flavor = this.detectHostFlavor();
      const isSelected = pIdx === selectedPersona;
      const warning = isSelected && !flavor.activePersonaAutoSyncs && !proposal.bindToCurrentChat
        ? '원본 RisuAI/PocketRisu/RisuBard에서는 현재 선택된 전역 페르소나 UI가 즉시 갱신되지 않을 수 있습니다. "현재 채팅에 바인딩"을 체크하면 즉시 반영됩니다.'
        : null;
      /** @type {HostBinding} */
      const personaBinding = { ...snap.hostBinding };
      const chatBind = requestBinding || await this.captureActiveRequestBinding({ includePersona: false });
      if (chatBind) personaBinding.chatBinding = JSON.parse(JSON.stringify(chatBind));
      const personaBefore = {};
      for (const fk of plan.wholeReplacedFields) {
        personaBefore[fk] = snapshotFieldToken(fk === 'largePortrait' ? Boolean(entry.largePortrait) : String(entry[fk] ?? ''));
      }
      if (Object.keys(personaBefore).length > 0) {
        personaBinding.beforeFields = personaBefore;
      }
      return {
        ok: true,
        before,
        after,
        metaChanges,
        label: snap.label,
        target: this._propagateTargetGuards(snap.target, target),
        hostBinding: personaBinding,
        warning,
      };
    }

    if (proposal.action === 'upsert_regex') {
      const scope = proposal.scope || (target.targetKind === 'module_regex' ? 'module' : 'character');
      const targetKind = scope === 'module' ? 'module_regex' : 'char_regex';
      const rawIdx = Number.isInteger(proposal.regexIndex) ? proposal.regexIndex : null;
      const loadedRegex = await this._loadPinnedRegexTarget({
        scope,
        targetKind,
        rawIdx,
        proposal,
        target,
        requestBinding,
        readItemPins: options?.readItemPins || null,
        readLorePins: options?.readLorePins || null,
        actionVerb: '미리보기',
      });
      if (!loadedRegex.ok) {
        const isDep = scope === 'module' && !loadedRegex.permissionDenied && !loadedRegex.moduleUncertain && loadedRegex.code !== 'TARGET_CHANGED';
        return {
          ok: false,
          ...(loadedRegex.code ? { code: loadedRegex.code } : (isDep ? { code: 'DEPENDENCY_MISSING', repreviewable: true } : {})),
          error: loadedRegex.error,
          ...(loadedRegex.label ? { label: loadedRegex.label } : {}),
          target: this._propagateTargetGuards(loadedRegex.target || target, target),
        };
      }
      const { snap, fullList, idx, existing, baseLabel } = loadedRegex;
      const nextEntry = normalizeRegexEntry(proposal, existing);

      if (existing) {
        const beforeOut = String(existing.out ?? '');
        if (beforeOut.length > 0 && proposal.out !== undefined && String(nextEntry.out ?? '') !== beforeOut) {
          const rawRegexKeys = this._candidateItemKeys('regex', {
            scope,
            regexIndex: rawIdx,
            moduleIndex: snap.target?.moduleIndex,
            charIndex: snap.hostBinding?.charIndex,
            crossCharacter: Boolean(snap.hostBinding?.crossCharacter),
          });
          const boundRegexOpts = {
            scope,
            charId: snap.hostBinding?.charId,
            charIndex: snap.hostBinding?.charIndex,
            moduleId: snap.hostBinding?.moduleId,
            moduleIndex: snap.target?.moduleIndex,
            entry: existing,
          };
          const liveBoundRegexKeys = [...new Set([
            buildContentBoundUnlockKey('regex', { ...boundRegexOpts, regexIndex: idx }, beforeOut),
            ...(Number.isInteger(rawIdx) && rawIdx !== idx
              ? [buildContentBoundUnlockKey('regex', { ...boundRegexOpts, regexIndex: rawIdx }, beforeOut)]
              : []),
          ].filter(Boolean))];
          const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
          const strictBound = Boolean(
            target?.strictEntryBoundLore ||
            requestBinding ||
            target?.requestBinding ||
            shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
          );
          const regexKeys = strictBound ? liveBoundRegexKeys : [...rawRegexKeys, ...liveBoundRegexKeys];
          const focus = target?.directFocus || target;
          const isDirectFocus = !strictBound &&
            focus.targetKind === targetKind &&
            (focus.regexIndex === undefined || focus.regexIndex === idx) &&
            !snap.hostBinding?.crossCharacter &&
            (scope !== 'module' || focus.moduleIndex === snap.target?.moduleIndex);
          const truncErr = this._itemOverwriteError(regexKeys, beforeOut, target, '정규식 출력(out) 전체 덮어쓰기', { isDirectFocus });
          if (truncErr) {
            return { ok: false, code: 'TRUNCATED_OVERWRITE', error: truncErr, before: beforeOut, label: baseLabel, target: this._propagateTargetGuards(snap.target, target) };
          }
        }
      }

      // Pick the newest matching (or newest non-empty) active chat message as default test sample
      const effectiveCbsBinding = options?.cbsChatBinding || requestBinding || await this.captureActiveRequestBinding();
      let sampleText = '';
      let sampleSource = '';
      try {
        const { chat } = effectiveCbsBinding
          ? await this._requireSameActiveChat(effectiveCbsBinding, '정규식 미리보기')
          : await this.readActiveChat();
        if (chat && !isColdStoredChat(chat) && Array.isArray(chat.message)) {
          const msgs = chat.message.filter(m => typeof m?.data === 'string' && m.data.trim());
          const syntaxCheck = previewRegexApplication(nextEntry, '');
          if (syntaxCheck.ok) {
            for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 12); i--) {
              const probe = previewRegexApplication(nextEntry, msgs[i].data);
              if (probe.ok && probe.matched) {
                sampleText = msgs[i].data;
                sampleSource = '최근 채팅 일치 메시지';
                break;
              }
            }
            if (!sampleText && msgs.length > 0) {
              sampleText = msgs[msgs.length - 1].data;
              sampleSource = '최근 채팅 마지막 메시지';
            }
          }
        }
      } catch {}

      // Evaluate regex + CBS using shared host-aware, binding-safe pipeline (supports <cbs> & multi-pass)
      const simRes = await this._simulateRegexWithCbsBound(nextEntry, sampleText, effectiveCbsBinding, { abortOnChange: false });
      const regexPreview = simRes.regexPreview;
      if (!regexPreview.ok) {
        return { ok: false, error: regexPreview.error, label: snap.label, target: snap.target };
      }
      regexPreview.sampleSource = sampleSource;
      regexPreview.entry = { in: nextEntry.in, out: nextEntry.out, flag: nextEntry.flag, ableFlag: nextEntry.ableFlag, type: nextEntry.type };
      if (simRes.targetChanged) {
        regexPreview.cbsNotice = '다른 캐릭터/채팅으로 전환되어 CBS 미리보기를 생략했습니다.';
      } else if (simRes.cbs?.ok) {
        regexPreview.cbsOutput = simRes.cbs.output;
        if (simRes.cbsSource) regexPreview.cbsSource = simRes.cbsSource;
        if (simRes.cbs.truncated) regexPreview.cbsTruncated = true;
        if (simRes.cbs.passes > 1) regexPreview.cbsPasses = simRes.cbs.passes;
        if (simRes.cbs.stopReason) regexPreview.cbsStopReason = simRes.cbs.stopReason;
      }

      const metaChanges = existing
        ? computeMetaChanges(existing, nextEntry, REGEX_META_SPECS)
        : REGEX_META_SPECS.map(([key, label]) => ({
            key,
            label,
            before: '(신규)',
            after: formatMetaValue(nextEntry[key]),
          }));
      const regexBinding = snap.hostBinding ? { ...snap.hostBinding } : {};
      if (existing) {
        regexBinding.pinnedRegex = buildPinnedRegexIdentity(existing, idx, fullList);
        regexBinding.pinnedRegexKind = targetKind;
        regexBinding.beforeFields = {
          comment: snapshotFieldToken(String(existing.comment ?? '')),
          in: snapshotFieldToken(String(existing.in ?? '')),
          out: snapshotFieldToken(String(existing.out ?? '')),
          type: snapshotFieldToken(String(existing.type || 'editdisplay')),
          flag: snapshotFieldToken(String(existing.flag ?? '')),
          ableFlag: snapshotFieldToken(Boolean(existing.ableFlag)),
        };
      }
      const cbsChatBinding = this._extractCbsChatBinding(effectiveCbsBinding);
      return {
        ok: true,
        before: existing ? String(existing.out ?? '') : '',
        after: String(nextEntry.out ?? ''),
        metaChanges,
        regexPreview,
        label: existing ? `${baseLabel} 수정` : `${baseLabel} · 새 정규식 (${nextEntry.comment})`,
        target: this._propagateTargetGuards({ ...(snap.target || {}), regexIndex: idx }, target),
        hostBinding: Object.keys(regexBinding).length > 0 ? regexBinding : null,
        ...(cbsChatBinding ? { cbsChatBinding } : {}),
      };
    }

    if (proposal.action === 'create_lorebook') {
      const scope = proposal.scope || target.loreScope || (target.targetKind?.startsWith('module_') ? 'module' : target.targetKind === 'chat_lorebook' ? 'chat' : 'character');
      const effLoreBind = scope === 'module'
        ? requestBinding
        : this._effectiveReadBinding(proposal, requestBinding, { isChat: scope === 'chat' });
      const loaded = await this._loadLorebookForPreview(scope, proposal, target, effLoreBind, {
        readItemPins: options?.readItemPins || null,
        readLorePins: options?.readLorePins || null,
      });
      if (!loaded.ok) {
        const isDep = Boolean(loaded.repreviewable) || (scope === 'module' && !loaded.permissionDenied && !loaded.moduleUncertain && loaded.code !== 'TARGET_CHANGED');
        return {
          ok: false,
          ...(loaded.code ? { code: loaded.code } : (isDep ? { code: 'DEPENDENCY_MISSING', repreviewable: true } : {})),
          error: loaded.error,
          label: loaded.label,
          target: this._propagateTargetGuards(loaded.target || target, target),
        };
      }
      const folderRes = resolveLorebookFolderProposal(loaded.list, proposal, null);
      if (!folderRes.ok) {
        return {
          ok: false,
          code: 'DEPENDENCY_MISSING',
          repreviewable: true,
          error: folderRes.error,
          label: loaded.scopeLabel,
          target: this._propagateTargetGuards(loaded.target, target),
        };
      }
      const resolvedInput = folderRes.resolvedFolder !== undefined
        ? { ...proposal, folder: folderRes.resolvedFolder }
        : proposal;
      const nextEntry = normalizeLorebookEntry(resolvedInput);
      const folderNameMap = buildFolderNameMap(loaded.list);
      const hasFolderArg =
        proposal.folder !== undefined ||
        proposal.folderIndex !== undefined ||
        proposal.folderName !== undefined;
      const pinnedFolderKey = hasFolderArg ? (folderRes.resolvedFolder ?? '') : undefined;
      const metaChanges = LORE_META_SPECS
        .filter(([k]) => {
          if (nextEntry.mode === 'folder' && k === 'key') return false;
          return nextEntry[k] !== undefined && nextEntry[k] !== '' && nextEntry[k] !== false;
        })
        .map(([key, label]) => ({
          key,
          label,
          before: '(신규)',
          after: key === 'folder' ? formatFolderDisplay(nextEntry[key], folderNameMap) : formatMetaValue(nextEntry[key]),
        }));
      const defaultLabel = nextEntry.mode === 'folder'
        ? `새 로어북 폴더 (${nextEntry.comment})`
        : `새 로어북 (${nextEntry.comment})`;
      const createHostBinding = loaded.hostBinding || pinnedFolderKey !== undefined
        ? {
            ...(loaded.hostBinding || {}),
            ...(pinnedFolderKey !== undefined ? { pinnedFolderKey } : {}),
          }
        : null;
      return {
        ok: true,
        before: '',
        after: String(nextEntry.content ?? ''),
        metaChanges,
        label: `${loaded.scopeLabel} · ${defaultLabel}`,
        target: loaded.target,
        hostBinding: createHostBinding,
      };
    }

    if (proposal.action === 'create_persona') {
      const metaChanges = [
        { key: 'name', label: '이름', before: '(신규)', after: formatMetaValue(proposal.name || 'New Persona') },
      ];
      if (proposal.note) metaChanges.push({ key: 'note', label: '메모', before: '(신규)', after: formatMetaValue(proposal.note) });
      if (proposal.largePortrait) metaChanges.push({ key: 'largePortrait', label: '큰 초상화', before: '(신규)', after: '예' });
      const chatBind = requestBinding || await this.captureActiveRequestBinding({ includePersona: false });
      return {
        ok: true,
        before: '',
        after: String(proposal.personaPrompt ?? proposal.content ?? ''),
        metaChanges,
        label: proposal.title || `새 페르소나 (${proposal.name || 'New Persona'})`,
        target,
        hostBinding: chatBind ? { chatBinding: JSON.parse(JSON.stringify(chatBind)) } : null,
      };
    }

    if (proposal.action === 'update_field') {
      const fTarget = this._fieldTarget(proposal.field, proposal);
      let snap = null;
      if (!options?.expectedChunkSource) {
        const pinnedRes = proposal.field === AUTHOR_NOTE_FIELD
          ? await this._resolvePinnedAuthorNoteTarget({
              proposalOrMeta: proposal,
              target,
              requestBinding,
              readItemPins: options?.readItemPins || null,
              actionVerb: '미리보기',
            })
          : await this._resolvePinnedCharFieldTarget({
              field: proposal.field,
              proposalOrMeta: proposal,
              target,
              requestBinding,
              readItemPins: options?.readItemPins || null,
              actionVerb: '미리보기',
            });
        if (pinnedRes.used) {
          if (!pinnedRes.ok) {
            return {
              ok: false,
              code: pinnedRes.code || 'TARGET_CHANGED',
              repreviewable: false,
              error: pinnedRes.error,
              target: this._propagateTargetGuards(fTarget, target),
            };
          }
          snap = pinnedRes.snap;
        }
      }
      if (!snap) {
        snap = await this.readTargetSnapshot(
          fTarget,
          (requestBinding || options?.readItemPins || options?.readLorePins)
            ? {
                ...(requestBinding ? { requestBinding } : {}),
                ...(options?.readItemPins ? { readItemPins: options.readItemPins } : {}),
                ...(options?.readLorePins ? { readLorePins: options.readLorePins } : {}),
              }
            : {}
        );
      }
      if (!snap.ok) return { ok: false, ...(snap.code ? { code: snap.code } : {}), error: snap.reason };
      const before = String(snap.content ?? '');
      const chunkErr = this._checkExpectedChunkSource(options?.expectedChunkSource, snap, target, '원문');
      if (chunkErr) return chunkErr;
      const guardError = this._fieldOverwriteError(proposal, target, before, snap.hostBinding);
      if (guardError) return { ok: false, code: 'TRUNCATED_OVERWRITE', error: guardError, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
      try {
        const after = Array.isArray(proposal.edits) && proposal.edits.length > 0
          ? applyTextEdits(before, proposal.edits, snap.label)
          : String(proposal.content ?? '');
        const isFullOverwrite = !(Array.isArray(proposal.edits) && proposal.edits.length > 0);
        const fieldBinding = snap.hostBinding ? { ...snap.hostBinding } : {};
        if (isFullOverwrite) {
          const fk = snap.target?.fieldKey || proposal.field;
          fieldBinding.beforeFields = { [fk]: snapshotFieldToken(before) };
        }
        return {
          ok: true,
          before,
          after,
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
          hostBinding: Object.keys(fieldBinding).length > 0 ? fieldBinding : null,
          warning: proposal.field === 'firstMessage' && !snap.hostBinding?.crossCharacter ? await this._greetingScopeNotice(-1) : null,
        };
      } catch (err) {
        return { ok: false, error: err.message, before, label: snap.label };
      }
    }

    if (proposal.action === 'update_greeting') {
      let effGreetingIdx = proposal.greetingIndex;
      let inFlightGreetingPin = null;
      let snap = null;
      if (proposal.greetingIndex >= 0) {
        // Owner-first pin lookup BEFORE resolving target character so cross-char reorder
        // (`[A,B] -> [A,C,B]`) never discards B's pin due to C's mismatched charId!
        const rawCharIdx = proposal.targetCharIndex ?? target?.targetCharIndex ?? requestBinding?.charIndex;
        if (!options?.expectedChunkSource) {
          inFlightGreetingPin = this._findInFlightItemPin(
            'greeting',
            proposal.greetingIndex,
            { charIndex: rawCharIdx },
            requestBinding,
            options?.readItemPins || null
          );
          if (inFlightGreetingPin?.conflictWithPrior) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              repreviewable: false,
              error: inFlightGreetingPin.truncatedOverflow
                ? '추가 첫 메시지 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 미리보기를 중단했습니다. 다시 조회해 주세요.'
                : '요청과 이어서 출력/조회 사이에 추가 첫 메시지 목록이나 원문이 변경되어 미리보기를 중단했습니다.',
              target: this._propagateTargetGuards(this._greetingTarget(proposal), target),
            };
          }
        }
        const hasExplicitCrossChar = Number.isInteger(proposal.targetCharIndex) && proposal.targetCharIndex >= 0;
        const charResolved = await this._resolvePinnedCharacterOwner(inFlightGreetingPin, {
          hasExplicitCrossChar,
          proposalOrMeta: proposal,
          requestBinding,
          actionVerb: '미리보기',
        });
        if (!charResolved.ok) {
          return {
            ok: false,
            code: charResolved.code || 'TARGET_CHANGED',
            repreviewable: false,
            error: charResolved.error,
            target: this._propagateTargetGuards(this._greetingTarget(proposal), target),
          };
        }
        const { char, charIndex, crossCharacter } = charResolved;
        const altList = Array.isArray(char?.alternateGreetings) ? char.alternateGreetings : [];
        if (inFlightGreetingPin?.contentHash) {
          if (inFlightGreetingPin.exactUniqueAtCapture === false) {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              repreviewable: false,
              error: '요청/조회 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 미리보기를 중단했습니다.',
              target: this._propagateTargetGuards(this._greetingTarget(proposal), target),
            };
          }
          const gHits = [];
          for (let gi = 0; gi < altList.length; gi++) {
            if (hashTextExact(String(altList[gi] ?? '')) === inFlightGreetingPin.contentHash) gHits.push(gi);
          }
          if (gHits.length === 1) {
            effGreetingIdx = gHits[0];
          } else {
            return {
              ok: false,
              code: 'TARGET_CHANGED',
              repreviewable: false,
              error: '요청/조회 이후 추가 첫 메시지 목록이나 원문이 변경되어 미리보기를 중단했습니다. 대상 첫 메시지를 다시 확인한 뒤 요청해 주세요.',
              target: this._propagateTargetGuards(this._greetingTarget(proposal), target),
            };
          }
        }
        if (effGreetingIdx < 0 || effGreetingIdx >= altList.length) {
          return {
            ok: false,
            code: 'DEPENDENCY_MISSING',
            repreviewable: true,
            error: `수정할 추가 첫 메시지 #${effGreetingIdx + 1}을(를) 찾을 수 없습니다. (현재 ${altList.length}개)`,
            target: this._propagateTargetGuards(this._greetingTarget({ ...proposal, greetingIndex: effGreetingIdx }), target),
          };
        }
        // Build snapshot directly from the EXACT single `charResolved.char` snapshot (zero second getCharacter TOCTOU!).
        const liveContent = String(altList[effGreetingIdx] ?? '');
        const liveHash = hashTextExact(liveContent);
        const exactUnique = altList.filter(g => hashTextExact(String(g ?? '')) === liveHash).length === 1;
        const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
        snap = {
          ok: true,
          target: {
            targetKind: 'char_alt_greeting',
            fieldKey: 'alternateGreetings',
            greetingIndex: effGreetingIdx,
            ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          },
          hostBinding: {
            charIndex,
            greetingIndex: effGreetingIdx,
            greetingContentHash: liveHash,
            greetingExactUniqueAtCapture: exactUnique,
            ...getCharIdentity(char),
            ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          },
          label: `${prefix}캐릭터 · 추가 첫 메시지 #${effGreetingIdx + 1} (${char.name || '무제'})`,
          content: liveContent,
        };
      } else {
        const gTarget = this._greetingTarget({ ...proposal, greetingIndex: effGreetingIdx });
        if (!options?.expectedChunkSource) {
          const pinnedFm = await this._resolvePinnedCharFieldTarget({
            field: 'firstMessage',
            proposalOrMeta: proposal,
            target,
            requestBinding,
            readItemPins: options?.readItemPins || null,
            actionVerb: '미리보기',
          });
          if (pinnedFm.used) {
            if (!pinnedFm.ok) {
              return {
                ok: false,
                code: pinnedFm.code || 'TARGET_CHANGED',
                repreviewable: false,
                error: pinnedFm.error,
                target: this._propagateTargetGuards(gTarget, target),
              };
            }
            snap = pinnedFm.snap;
          }
        }
        if (!snap) {
          snap = await this.readTargetSnapshot(gTarget, requestBinding ? { requestBinding } : {});
          if (!snap.ok) {
            return {
              ok: false,
              code: snap.code || 'DEPENDENCY_MISSING',
              repreviewable: snap.code !== 'TARGET_CHANGED',
              error: snap.reason,
              target: this._propagateTargetGuards(gTarget, target),
            };
          }
        }
      }
      const before = String(snap.content ?? '');
      const chunkErr = this._checkExpectedChunkSource(options?.expectedChunkSource, snap, target, '첫 메시지');
      if (chunkErr) return chunkErr;
      const guardError = this._greetingOverwriteError(
        { ...proposal, greetingIndex: inFlightGreetingPin ? inFlightGreetingPin.originalIndex : effGreetingIdx },
        target,
        before,
        snap.hostBinding
      );
      if (guardError) return { ok: false, code: 'TRUNCATED_OVERWRITE', error: guardError, before, label: snap.label, target: this._propagateTargetGuards(snap.target, target) };
      try {
        const after = Array.isArray(proposal.edits) && proposal.edits.length > 0
          ? applyTextEdits(before, proposal.edits, snap.label)
          : String(proposal.content ?? '');
        const isFullOverwrite = !(Array.isArray(proposal.edits) && proposal.edits.length > 0);
        const greetingBinding = snap.hostBinding ? { ...snap.hostBinding } : {};
        greetingBinding.greetingIndex = effGreetingIdx;
        if (effGreetingIdx >= 0) {
          greetingBinding.greetingContentHash = hashTextExact(before);
        }
        if (isFullOverwrite) {
          const fk = effGreetingIdx === -1 ? 'firstMessage' : 'alternateGreetings';
          greetingBinding.beforeFields = { [fk]: snapshotFieldToken(before) };
        }
        return {
          ok: true,
          before,
          after,
          label: snap.label,
          target: this._propagateTargetGuards(snap.target, target),
          hostBinding: Object.keys(greetingBinding).length > 0 ? greetingBinding : null,
          warning: !snap.hostBinding?.crossCharacter ? await this._greetingScopeNotice(effGreetingIdx) : null,
        };
      } catch (err) {
        return { ok: false, error: err.message, before, label: snap.label };
      }
    }

    if (proposal.action === 'create_greeting') {
      let resolved;
      try {
        resolved = await this._resolveTargetCharacter(proposal, this._effectiveReadBinding(proposal, requestBinding, { isChat: false }), '미리보기');
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message };
      }
      const { char, charIndex, crossCharacter } = resolved;
      const count = Array.isArray(char.alternateGreetings) ? char.alternateGreetings.length : 0;
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      const chatBind = !crossCharacter ? (requestBinding || await this.captureActiveRequestBinding({ includePersona: false })) : null;
      return {
        ok: true,
        before: '',
        after: String(proposal.content ?? ''),
        createsGreeting: !crossCharacter,
        label: `${prefix}캐릭터 · 추가 첫 메시지 #${count + 1} (새로 추가 · ${char.name || '무제'})`,
        target: { targetKind: 'char_alt_greeting', fieldKey: 'alternateGreetings', ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(chatBind ? { chatBinding: JSON.parse(JSON.stringify(chatBind)) } : {}),
        },
        warning: '새 항목은 맨 뒤에 추가되며 기존 첫 메시지와 기존 채팅은 바뀌지 않습니다.',
      };
    }

    if (proposal.action === 'import_chat') {
      let planned;
      try {
        const resolvedCurrent = requestBinding
          ? await this._requireSameActiveChat(requestBinding, '미리보기')
          : null;
        planned = await this._planImportChat(proposal, null, resolvedCurrent ? { resolvedCurrent } : {});
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message };
      }
      const { plan, source, currentName, charIndex, chatIndex, char } = planned;
      const label = `${source.index + 1}번 채팅 "${source.name}" → 현재 채팅 "${currentName}"`;
      if (!plan.changed) {
        const reasons = plan.skipped.map(s => s.reason);
        return {
          ok: false,
          label,
          error: `옮길 내용이 없습니다. ${reasons.length > 0 ? reasons.join(' ') : '현재 채팅이 이미 같은 값을 갖고 있습니다.'}`,
        };
      }
      const notes = [
        ...plan.skipped.map(s => s.reason),
        ...(plan.missingVariables.length > 0 ? [`원본 채팅에 없는 변수는 건너뜁니다: ${plan.missingVariables.join(', ')}`] : []),
      ];
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        metaChanges: plan.metaChanges,
        label,
        target: { targetKind: 'general' },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(planned.current || char?.chats?.[chatIndex] || null, chatIndex, char),
          ...getCharIdentity(char),
          sourceChatIndex: source.index,
          sourceChatId: source.id || null,
          sourceChatName: source.name,
          ...(source.chatIdUniqueAtCapture !== undefined ? { sourceChatIdUniqueAtCapture: source.chatIdUniqueAtCapture } : {}),
          ...(source.chatFingerprint ? { sourceChatFingerprint: source.chatFingerprint } : {}),
          ...(source.chatExactUniqueAtCapture !== undefined ? { sourceChatExactUniqueAtCapture: source.chatExactUniqueAtCapture } : {}),
        },
        warning: [`값은 원본 그대로 복사합니다 (${plan.copied.join(', ')}). 대화 메시지는 옮기지 않으며 원본 채팅은 바뀌지 않습니다.`, ...notes].join(' '),
        ...(plan.overwrites > 0
          ? {
              requiresConfirm: true,
              destructiveWarning: `현재 채팅에 이미 있는 값 ${plan.overwrites}개(변수·작가의 노트)를 원본 채팅의 값으로 덮어씁니다. 아래 변경 내용을 확인해 주세요.`,
              confirmLabel: `현재 채팅의 기존 값 ${plan.overwrites}개를 덮어쓰는 것을 확인했습니다`,
            }
          : {}),
      };
    }

    if (proposal.action === 'create_chat') {
      let planned;
      try {
        planned = await this._planCreateChat(proposal);
      } catch (err) {
        return { ok: false, error: err.message };
      }
      const {
        char, charIndex, crossCharacter, newChat, switchToNewChat,
        sourceMeta, importPlan, summaryEntry, metaChanges, afterText, notes,
      } = planned;
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      const defaultLabel = sourceMeta
        ? `${prefix}새 채팅 생성 + 이사 ("${sourceMeta.name}" → "${newChat.name}")`
        : `${prefix}새 채팅 생성 ("${newChat.name}")`;
      const warnParts = [
        switchToNewChat
          ? `새 채팅 "${newChat.name}"을(를) 추가하고 해당 채팅으로 전환합니다. 기존 채팅은 변경되지 않으며 되돌리기로 새 채팅을 제거할 수 있습니다.`
          : `새 채팅 "${newChat.name}"을(를) 추가합니다(현재 열린 채팅 유지). 되돌리기로 새 채팅을 제거할 수 있습니다.`,
      ];
      if (importPlan?.copied?.length > 0) {
        warnParts.push(`원본 채팅에서 그대로 복사: ${importPlan.copied.join(', ')}.`);
      }
      if (summaryEntry) {
        warnParts.push(`요약 로어북("${summaryEntry.comment}")을 새 채팅 로어북에 포함합니다.`);
      }
      warnParts.push(...notes);
      return {
        ok: true,
        before: '',
        after: afterText,
        metaChanges,
        label: defaultLabel,
        target: { targetKind: 'general', ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(sourceMeta
            ? {
                sourceChatIndex: sourceMeta.index,
                sourceChatId: sourceMeta.id || null,
                sourceChatName: sourceMeta.name,
                ...(sourceMeta.chatIdUniqueAtCapture !== undefined
                  ? { sourceChatIdUniqueAtCapture: sourceMeta.chatIdUniqueAtCapture }
                  : {}),
                ...(sourceMeta.chatFingerprint ? { sourceChatFingerprint: sourceMeta.chatFingerprint } : {}),
                ...(sourceMeta.chatExactUniqueAtCapture !== undefined
                  ? { sourceChatExactUniqueAtCapture: sourceMeta.chatExactUniqueAtCapture }
                  : {}),
              }
            : {}),
        },
        warning: warnParts.join(' '),
      };
    }

    if (proposal.action === 'update_chat_vars') {
      let resolved;
      try {
        resolved = await this._resolveTargetChat(
          proposal,
          this._effectiveReadBinding(proposal, requestBinding, { isChat: true }),
          '미리보기'
        );
      } catch (err) {
        return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message };
      }
      const { chat, char, charIndex, chatIndex, crossCharacter, crossChat } = resolved;
      const plan = planChatVarsUpdate(chat.scriptstate, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      const labelName = chatName(chat, chatIndex ?? 0);
      const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        metaChanges: plan.metaChanges,
        label: `${prefix}채팅 변수 편집 (${labelName} · ${plan.changedCount}건)`,
        target: {
          targetKind: 'chat_note',
          fieldKey: 'note',
          ...(crossCharacter ? { targetCharIndex: charIndex } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex } : {}),
        },
        hostBinding: {
          charIndex,
          chatIndex,
          ...getChatBindingIdentity(chat, chatIndex, char),
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
        },
        ...(plan.removedCount > 0 ? { warning: `기존 채팅 변수 ${plan.removedCount}개를 삭제합니다. 적용 후에도 되돌리기로 복구할 수 있습니다.` } : {}),
      };
    }

    if (proposal.action === 'delete_lorebook') {
      const scope = this._loreScopeOf(proposal, target);
      const targetKind = scope === 'chat' ? 'chat_lorebook' : scope === 'module' ? 'module_lorebook' : 'char_lorebook';
      const inFlightLore = await this._resolveInFlightPinnedLore(targetKind, proposal.loreIndex, proposal, target, requestBinding, options?.readLorePins || null, options?.readItemPins || null);
      if (inFlightLore.used && !inFlightLore.ok) {
        return {
          ok: false,
          code: inFlightLore.code || 'TARGET_CHANGED',
          error: inFlightLore.error,
          target,
          hostBinding: requestBinding,
        };
      }
      const effLoreBind = scope === 'module'
        ? requestBinding
        : this._effectiveReadBinding(proposal, requestBinding, { isChat: scope === 'chat' });
      const loaded = inFlightLore.used
        ? inFlightLore.loaded
        : await this._loadLorebookForPreview(scope, proposal, target, effLoreBind, {
            readItemPins: options?.readItemPins || null,
            readLorePins: options?.readLorePins || null,
          });
      if (!loaded.ok) return { ok: false, ...(loaded.code ? { code: loaded.code } : {}), error: loaded.error, label: loaded.label, target: loaded.target };
      const idx = inFlightLore.used ? inFlightLore.index : proposal.loreIndex;
      const entry = loaded.list[idx];
      if (!entry) return { ok: false, error: `삭제할 ${loaded.scopeLabel} #${idx + 1}을(를) 찾을 수 없습니다.` };
      if (inFlightLore.used && inFlightLore.contentHash && hashTextExact(entry.content ?? '') !== inFlightLore.contentHash) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: '요청/조회 이후 로어북 본문이 직접 변경되어 삭제를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.',
          target: { ...loaded.target, loreIndex: idx },
          hostBinding: loaded.hostBinding || requestBinding,
        };
      }
      const deleteFp = loreDeleteFingerprint(entry, loaded.list);
      if (!deleteFp.id && deleteFp.uniqueAtPreview === false) {
        return {
          ok: false,
          code: 'AMBIGUOUS_DELETE',
          error: `동일한 내용의 ID 없는 ${loaded.scopeLabel} 항목이 여러 개 존재해 삭제 대상을 안전하게 특정할 수 없습니다. 항목 이름이나 키를 구분한 뒤 다시 요청해 주세요.`,
          target: { ...loaded.target, loreIndex: idx },
          hostBinding: loaded.hostBinding || requestBinding,
        };
      }
      const entryTitle = entry.comment || `#${idx + 1}`;
      return {
        ok: true,
        isDelete: true,
        before: String(entry.content ?? ''),
        after: '',
        metaChanges: [
          { key: 'comment', label: '삭제 항목', before: `${entryTitle}${entry.mode === 'folder' ? ' (빈 폴더)' : ''}`, after: '(삭제됨)' },
          ...(entry.key ? [{ key: 'key', label: '활성화 키', before: String(entry.key), after: '(삭제됨)' }] : []),
        ],
        label: `${loaded.scopeLabel} 삭제 (#${idx + 1} · ${entryTitle})`,
        target: { ...loaded.target, loreIndex: idx },
        hostBinding: { ...(loaded.hostBinding || {}), deleteLore: deleteFp },
        warning: `이 작업은 ${loaded.scopeLabel} "${entryTitle}" 항목을 삭제합니다. 적용 시 확인 창이 뜨며, 적용 후에도 되돌리기로 복구할 수 있습니다.`,
      };
    }

    if (proposal.action === 'delete_regex') {
      const scope = proposal.scope || (target.targetKind === 'module_regex' ? 'module' : 'character');
      const targetKind = scope === 'module' ? 'module_regex' : 'char_regex';
      const rawIdx = proposal.regexIndex;
      const loadedRegex = await this._loadPinnedRegexTarget({
        scope,
        targetKind,
        rawIdx,
        proposal,
        target,
        requestBinding,
        readItemPins: options?.readItemPins || null,
        readLorePins: options?.readLorePins || null,
        actionVerb: '삭제 미리보기',
      });
      if (!loadedRegex.ok) {
        return {
          ok: false,
          ...(loadedRegex.code ? { code: loadedRegex.code } : {}),
          error: loadedRegex.error,
          ...(loadedRegex.label ? { label: loadedRegex.label } : {}),
          target: loadedRegex.target || target,
        };
      }
      const { snap, fullList, idx, existing, baseLabel } = loadedRegex;
      if (!existing) return { ok: false, error: `삭제할 정규식 #${idx + 1}을(를) 찾을 수 없습니다.` };
      const name = existing.comment || `#${idx + 1}`;
      return {
        ok: true,
        isDelete: true,
        before: String(existing.out ?? ''),
        after: '',
        metaChanges: [
          { key: 'comment', label: '삭제 정규식', before: name, after: '(삭제됨)' },
          { key: 'type', label: '실행 시점', before: String(existing.type || 'editdisplay'), after: '(삭제됨)' },
          { key: 'in', label: 'IN 패턴', before: String(existing.in || ''), after: '(삭제됨)' },
        ],
        label: `${baseLabel} 삭제 (${name})`,
        target: { ...(snap.target || {}), regexIndex: idx },
        hostBinding: { ...(snap.hostBinding || {}), deleteRegex: regexDeleteFingerprint(existing, fullList) },
        warning: `이 작업은 정규식 스크립트 "${name}"을(를) 삭제합니다. 적용 시 확인 창이 뜨며, 적용 후에도 되돌리기로 복구할 수 있습니다.`,
      };
    }

    if (proposal.action === 'delete_persona') {
      const { personas, selectedPersona, permissionDenied } = await this.readPersonas();
      if (permissionDenied) return { ok: false, error: DB_PERMISSION_ERROR };
      let idx = proposal.personaIndex;
      const inFlightPersonaPin = this._findInFlightItemPin('persona', idx, {}, requestBinding, options?.readItemPins || null);
      if (inFlightPersonaPin) {
        if (inFlightPersonaPin.conflictWithPrior) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: inFlightPersonaPin.truncatedOverflow
              ? '페르소나 핀 이력이 용량 제한으로 일부 생략되어 안전하게 대상을 특정할 수 없어 삭제 미리보기를 중단했습니다.'
              : '요청과 이어서 출력/조회 사이에 페르소나 목록이나 원문이 변경되어 삭제 미리보기를 중단했습니다.',
          };
        }
        try {
          idx = this._resolvePinnedPersonaIndex(personas, idx, inFlightPersonaPin, '삭제 미리보기');
        } catch (err) {
          return { ok: false, code: err?.code || 'TARGET_CHANGED', error: err.message };
        }
      }
      const existing = personas[idx];
      if (!existing) return { ok: false, error: `삭제할 페르소나 #${idx + 1}을(를) 찾을 수 없습니다.` };
      const name = existing.name || `#${idx + 1}`;
      const notes = [`페르소나 "${name}"을(를) 삭제합니다. 적용 시 확인 창이 뜨며, 적용 후에도 되돌리기로 복구할 수 있습니다.`];
      if (idx === selectedPersona) {
        notes.push('현재 선택된 전역 페르소나이므로 삭제 시 다른 페르소나가 대신 선택됩니다.');
      }
      return {
        ok: true,
        isDelete: true,
        before: String(existing.personaPrompt ?? ''),
        after: '',
        metaChanges: [
          { key: 'name', label: '삭제 페르소나', before: name, after: '(삭제됨)' },
          ...(existing.note ? [{ key: 'note', label: '메모', before: String(existing.note), after: '(삭제됨)' }] : []),
        ],
        label: `페르소나 삭제 (#${idx + 1} · ${name})`,
        target: { targetKind: 'persona', personaIndex: idx },
        hostBinding: { personaId: existing.id || null, deletePersona: personaDeleteFingerprint(existing, personas) },
        warning: notes.join(' '),
      };
    }

    if (proposal.action === 'delete_greeting') {
      let idx = proposal.greetingIndex;
      const rawCharIdx = proposal.targetCharIndex ?? target?.targetCharIndex ?? requestBinding?.charIndex;
      const inFlightGreetingPin = this._findInFlightItemPin('greeting', idx, { charIndex: rawCharIdx }, requestBinding, options?.readItemPins || null);
      if (inFlightGreetingPin?.conflictWithPrior) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: inFlightGreetingPin.truncatedOverflow
            ? '추가 첫 메시지 핀 이력이 용량 제한으로 일부 생략되어 안전하게 특정할 수 없어 삭제 미리보기를 중단했습니다.'
            : '요청과 이어서 출력/조회 사이에 추가 첫 메시지 목록이나 원문이 변경되어 삭제 미리보기를 중단했습니다.',
        };
      }
      const hasExplicitCrossChar = Number.isInteger(proposal.targetCharIndex) && proposal.targetCharIndex >= 0;
      const resolved = await this._resolvePinnedCharacterOwner(inFlightGreetingPin, {
        hasExplicitCrossChar,
        proposalOrMeta: proposal,
        requestBinding,
        actionVerb: '삭제 미리보기',
      });
      if (!resolved.ok) return resolved;
      const { char, charIndex, activeChatIndex, crossCharacter } = resolved;
      const list = Array.isArray(char.alternateGreetings) ? char.alternateGreetings : [];
      if (inFlightGreetingPin?.contentHash) {
        if (inFlightGreetingPin.exactUniqueAtCapture === false) {
          return { ok: false, code: 'TARGET_CHANGED', error: '요청/조회 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 삭제 미리보기를 중단했습니다.' };
        }
        const gHits = [];
        for (let gi = 0; gi < list.length; gi++) {
          if (hashTextExact(String(list[gi] ?? '')) === inFlightGreetingPin.contentHash) gHits.push(gi);
        }
        if (gHits.length === 1) {
          idx = gHits[0];
        } else {
          return { ok: false, code: 'TARGET_CHANGED', error: '요청/조회 이후 추가 첫 메시지 목록이나 원문이 변경되어 삭제 미리보기를 중단했습니다.' };
        }
      }
      if (idx < 0 || idx >= list.length) {
        return { ok: false, error: `삭제할 추가 첫 메시지 #${idx + 1}을(를) 찾을 수 없습니다.` };
      }
      const rawGreetText = String(list[idx] ?? '');
      const greetHash = hashTextExact(rawGreetText);
      const greetUnique = list.filter(g => hashTextExact(String(g ?? '')) === greetHash).length === 1;
      const affectedChats = (Array.isArray(char.chats) ? char.chats : []).filter(c => c?.fmIndex === idx).length;
      const notes = [`추가 첫 메시지 #${idx + 1}을(를) 삭제합니다. 적용 시 확인 창이 뜨며, 적용 후에도 되돌리기로 복구할 수 있습니다.`];
      if (affectedChats > 0) {
        notes.push(`이 추가 첫 메시지를 사용 중인 채팅 ${affectedChats}개는 기본 첫 메시지로 안전하게 전환됩니다.`);
      }
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        isDelete: true,
        before: rawGreetText,
        after: '',
        metaChanges: [
          { key: 'greetingIndex', label: '삭제 대상', before: `추가 첫 메시지 #${idx + 1}`, after: '(삭제됨)' },
        ],
        label: `${prefix}추가 첫 메시지 #${idx + 1} 삭제`,
        target: { targetKind: 'char_alt_greeting', greetingIndex: idx, ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: {
          charIndex,
          chatIndex: activeChatIndex,
          ...getCharIdentity(char),
          ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
          deleteGreetingHash: greetHash,
          deleteGreetingExactUniqueAtCapture: greetUnique,
        },
        warning: notes.join(' '),
      };
    }

    if (proposal.action === 'create_module') {
      const { permissionDenied } = await this.readModules();
      if (permissionDenied) return { ok: false, error: DB_PERMISSION_ERROR };
      const built = this._buildNewModuleFromProposal(proposal);
      if (!built.ok) return { ok: false, error: built.error };

      const effectiveCbsBinding = options?.cbsChatBinding || requestBinding || await this.captureActiveRequestBinding();
      let regexPreview = null;
      if (built.firstRegex) {
        let sampleText = '';
        let sampleSource = '샘플 없음';
        try {
          const { chat, char } = effectiveCbsBinding
            ? await this._requireSameActiveChat(effectiveCbsBinding, '모듈 미리보기')
            : await this.readActiveChat();
          if (chat && !isColdStoredChat(chat)) {
            const msgs = Array.isArray(chat.message) ? chat.message : [];
            for (let i = msgs.length - 1; i >= 0; i--) {
              const d = String(msgs[i]?.data ?? '');
              if (!d.trim()) continue;
              const probe = previewRegexApplication(built.firstRegex, d);
              if (probe.ok && probe.matched) {
                sampleText = d;
                sampleSource = `현재 채팅 메시지 #${i + 1}`;
                break;
              }
              if (!sampleText) {
                sampleText = d;
                sampleSource = `현재 채팅 최근 메시지 #${i + 1}`;
              }
            }
            if (!sampleText && char?.firstMessage) {
              sampleText = String(char.firstMessage);
              sampleSource = '현재 캐릭터 첫 메시지';
            }
          }
        } catch {}
        const simRes = await this._simulateRegexWithCbsBound(built.firstRegex, sampleText, effectiveCbsBinding, { abortOnChange: false });
        const rp = simRes.regexPreview;
        if (!rp.ok) {
          return { ok: false, error: `모듈 정규식 #1 (${built.firstRegex.comment}): ${rp.error}` };
        }
        rp.sampleSource = sampleSource;
        rp.entry = {
          in: built.firstRegex.in,
          out: built.firstRegex.out,
          flag: built.firstRegex.flag,
          ableFlag: built.firstRegex.ableFlag,
          type: built.firstRegex.type,
        };
        if (simRes.targetChanged) {
          rp.cbsNotice = '다른 캐릭터/채팅으로 전환되어 CBS 미리보기를 생략했습니다.';
        } else if (simRes.cbs?.ok) {
          rp.cbsOutput = simRes.cbs.output;
          if (simRes.cbsSource) rp.cbsSource = simRes.cbsSource;
          if (simRes.cbs.truncated) rp.cbsTruncated = true;
          if (simRes.cbs.passes > 1) rp.cbsPasses = simRes.cbs.passes;
          if (simRes.cbs.stopReason) rp.cbsStopReason = simRes.cbs.stopReason;
        }
        regexPreview = rp;
      }

      // Also validate resolved dynamic <cbs> patterns on any additional regex entries in the module.
      for (let i = 1; i < built.module.regex.length; i++) {
        const extraRx = built.module.regex[i];
        const parsedExtra = parseRisuRegexFlags(extraRx?.flag, { ableFlag: Boolean(extraRx?.ableFlag) });
        if (!parsedExtra.hasCbsPattern || !hasCbsSyntax(extraRx?.in)) continue;
        const extraSim = await this._simulateRegexWithCbsBound(extraRx, '', effectiveCbsBinding, { abortOnChange: false });
        if (!extraSim.regexPreview.ok) {
          return { ok: false, error: `모듈 정규식 #${i + 1} (${extraRx.comment}): ${extraSim.regexPreview.error}` };
        }
      }

      const warnings = [];
      if (built.module.lowLevelAccess) {
        warnings.push('⚠️ 저수준 접근(lowLevelAccess)이 켜져 있습니다. 신뢰할 수 있는 Lua 코드인지 반드시 확인하세요.');
      }
      warnings.push('새 모듈이 DB에 생성됩니다. 아래 체크박스로 현재 채팅 또는 전역에 바로 활성화할 수 있습니다.');

      const chatBind = effectiveCbsBinding;
      const cbsChatBinding = this._extractCbsChatBinding(chatBind);
      return {
        ok: true,
        createsModule: true,
        before: '',
        after: built.summaryText,
        metaChanges: built.metaChanges,
        ...(regexPreview ? { regexPreview } : {}),
        label: proposal.title || `새 모듈 생성 (${built.module.name})`,
        target: { targetKind: 'general' },
        hostBinding: chatBind ? { chatBinding: JSON.parse(JSON.stringify(chatBind)) } : null,
        ...(cbsChatBinding ? { cbsChatBinding } : {}),
        warning: warnings.join(' '),
      };
    }

    if (proposal.action === 'create_character') {
      // Check DB permission with a lightweight key instead of pulling every character & chat transcript
      const db = await this.readDbSubset(['characterOrder']);
      if (!db) return { ok: false, error: DB_PERMISSION_ERROR };
      const built = this._buildNewCharacterFromProposal(proposal);
      if (!built.ok) return { ok: false, error: built.error };
      return {
        ok: true,
        before: '',
        after: built.summaryText,
        metaChanges: built.metaChanges,
        label: proposal.title || `새 캐릭터 생성 (${built.character.name})`,
        target: { targetKind: 'general' },
        hostBinding: null,
        warning: '현재 캐릭터는 바뀌지 않으며, 새 캐릭터 카드가 캐릭터 목록 끝에 추가됩니다. RisuAI 왼쪽 캐릭터 목록에서 새 캐릭터를 클릭해 대화를 시작할 수 있습니다.',
      };
    }

    if (proposal.action === 'update_char_settings') {
      let resolved;
      try {
        resolved = await this._resolveTargetCharacter(proposal, null, '미리보기');
      } catch (err) {
        return { ok: false, error: err.message };
      }
      const { char, charIndex, crossCharacter } = resolved;
      const plan = planCharSettingsUpdate(char, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        metaChanges: plan.metaChanges,
        label: `${prefix}캐릭터 고급 설정 (${char.name || '무제'})`,
        target: { targetKind: 'char_field', fieldKey: 'desc', ...(crossCharacter ? { targetCharIndex: charIndex } : {}) },
        hostBinding: { charIndex, ...getCharIdentity(char), ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}) },
      };
    }

    if (proposal.action === 'port_from_character') {
      const { char: currentChar, charIndex: activeIndex } = await this.readActiveCharacter();
      if (!currentChar) return { ok: false, error: '현재 선택된 캐릭터가 없습니다.' };
      const srcIdx = proposal.sourceCharIndex;
      let sourceChar = null;
      if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
        sourceChar = await this._getCharacterAt(srcIdx);
      } else {
        const { characters, permissionDenied } = await this.readCharacterCatalog();
        if (permissionDenied) return { ok: false, error: DB_PERMISSION_ERROR };
        sourceChar = Number.isInteger(srcIdx) ? characters[srcIdx] : null;
      }
      if (!sourceChar) {
        return { ok: false, error: `원본 캐릭터 #${Number(srcIdx) + 1}을(를) 찾을 수 없습니다.` };
      }
      if (srcIdx === activeIndex || (sourceChar.chaId && sourceChar.chaId === currentChar.chaId)) {
        return { ok: false, error: '원본 캐릭터가 현재 캐릭터와 같습니다. 다른 캐릭터를 sourceCharIndex로 지정해 주세요.' };
      }
      const plan = planCharacterPort(sourceChar, currentChar, {
        items: proposal.items,
        loreIndices: proposal.loreIndices,
        regexIndices: proposal.regexIndices,
        extractLua: extractLuaFromTriggers,
        buildLuaTriggers,
      });
      if (!plan.ok) return { ok: false, error: plan.error };
      const label = `캐릭터 "${sourceChar.name || `#${srcIdx + 1}`}" → 현재 캐릭터 "${currentChar.name || '무제'}" 포팅`;
      if (!plan.changed) {
        return {
          ok: false,
          label,
          error: `포팅할 내용이 없습니다. ${plan.skipped.join(' ')}`,
        };
      }
      const notes = [`원본 캐릭터는 바뀌지 않으며, 현재 캐릭터로 그대로 복사됩니다 (${plan.copied.join(', ')}).`, ...plan.skipped];
      const destructiveWarning = plan.overwritesOtherTriggers
        ? buildLuaDestructiveWarning(plan.otherTriggerCount)
        : (plan.overwritesLua ? '현재 캐릭터에 이미 있는 Lua 트리거 스크립트를 원본 캐릭터의 Lua로 덮어씁니다.' : null);
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        metaChanges: plan.metaChanges,
        label,
        target: { targetKind: 'general' },
        hostBinding: {
          charIndex: activeIndex,
          ...getCharIdentity(currentChar),
          sourceCharIndex: srcIdx,
          sourceChaId: sourceChar.chaId || null,
          sourceCharName: sourceChar.name || '',
        },
        warning: notes.join(' '),
        ...(destructiveWarning ? {
          destructiveWarning,
          requiresConfirm: true,
          confirmLabel: plan.overwritesOtherTriggers
            ? '기존 V1/V2 트리거가 삭제되고 포팅된 Lua로 대체됨을 확인했습니다'
            : '현재 캐릭터의 기존 Lua 스크립트를 덮어쓰는 것을 확인했습니다',
        } : {}),
      };
    }

    if (proposal.action === 'update_config') {
      const cfg = await this.readAllowedConfig();
      if (!cfg) return { ok: false, error: DB_PERMISSION_ERROR };
      const changes = proposal.changes || {};
      const invalidKeys = Object.keys(changes).filter(k => !ALLOWED_CONFIG_KEYS.includes(k));
      if (invalidKeys.length > 0) {
        return { ok: false, error: `허용되지 않는 설정 키입니다: ${invalidKeys.join(', ')}` };
      }
      const beforeObj = {};
      const afterObj = {};
      for (const [k, v] of Object.entries(changes)) {
        beforeObj[k] = cfg[k];
        afterObj[k] = v;
      }
      return {
        ok: true,
        before: JSON.stringify(beforeObj, null, 2),
        after: JSON.stringify(afterObj, null, 2),
        label: `설정 변경 (${Object.keys(changes).join(', ')})`,
        target,
        hostBinding: null,
      };
    }

    if (M3_ACTIONS.has(proposal.action)) {
      return await previewM3Proposal(this, proposal, target, options);
    }

    return { ok: false, error: `지원하지 않는 작업 종류입니다: ${proposal.action}` };
  }

  /**
   * Applies a validated proposal to RisuAI using the pinned target and pushes a surgical Undo record.
   */
  async applyProposal(proposal, activeTarget, options = {}) {
    const target = this._resolveSafeTarget(proposal, activeTarget);
    const referenceError = await this._findReferenceError(proposal, target, options);
    if (referenceError) {
      /** @type {CodedError} */
      const err = new Error(typeof referenceError === 'object' ? referenceError.error : referenceError);
      if (typeof referenceError === 'object' && referenceError.code) err.code = referenceError.code;
      throw err;
    }

    const needsDbWrite = proposalRequiresDbWrite(proposal);
    if (needsDbWrite) await this.ensureDbWritePermission();

    const prevTrack = Boolean(this._trackChatTransition);
    const prevTransition = this._lastChatTransition || null;
    const prevModTransition = this._lastModuleTransition || null;
    this._trackChatTransition = true;
    this._lastChatTransition = null;
    this._lastModuleTransition = null;
    if (needsDbWrite) this._dbWriteVerifiedDepth++;
    try {
      let result;
      try {
        result = await this._executeProposal(proposal, target, options);
      } catch (err) {
        if (needsDbWrite && isPocketRisuDbWriteWaitedError(err)) {
          // Permission was just granted during the write; re-read fresh post-dialog state and retry once.
          this._lastChatTransition = null;
          this._lastModuleTransition = null;
          result = await this._executeProposal(proposal, target, options);
        } else {
          throw err;
        }
      }
      if (result && typeof result === 'object' && this._lastChatTransition) {
        result._chatBindingTransition = this._lastChatTransition;
      }
      if (result && typeof result === 'object' && this._lastModuleTransition) {
        result._moduleBindingTransition = this._lastModuleTransition;
      }
      return result;
    } finally {
      this._trackChatTransition = prevTrack;
      this._lastChatTransition = prevTransition;
      this._lastModuleTransition = prevModTransition;
      if (needsDbWrite) this._dbWriteVerifiedDepth--;
    }
  }

  async _executeProposal(proposal, target, options = {}) {
    if (M3_ACTIONS.has(proposal.action)) {
      return await applyM3Proposal(this, proposal, target, options);
    }

    switch (proposal.action) {
      case 'patch_text':
      case 'replace_text':
        return await this._applyTextTarget(proposal, target, options);
      case 'create_lorebook':
        return await this._applyCreateLorebook(proposal, target, options);
      case 'update_lorebook':
        return await this._applyUpdateLorebook(proposal, target, options);
      case 'organize_lorebook':
        return await this._applyOrganizeLorebook(proposal, target, options);
      case 'delete_lorebook':
        return await this._applyDeleteLorebook(proposal, target, options);
      case 'update_lua':
        return await this._applyUpdateLua(proposal, target, options);
      case 'upsert_regex':
        return await this._applyUpsertRegex(proposal, target, options);
      case 'delete_regex':
        return await this._applyDeleteRegex(proposal, target, options);
      case 'create_module':
        return await this._applyCreateModule(proposal, options);
      case 'create_persona':
        return await this._applyCreatePersona(proposal, options);
      case 'update_persona':
        return await this._applyUpdatePersona(proposal, target, options);
      case 'delete_persona':
        return await this._applyDeletePersona(proposal, options);
      case 'create_character':
        return await this._applyCreateCharacter(proposal);
      case 'update_char_settings':
        return await this._applyUpdateCharSettings(proposal, options);
      case 'port_from_character':
        return await this._applyPortFromCharacter(proposal, options);
      case 'update_config':
        return await this._applyUpdateConfig(proposal, options);
      case 'update_field':
        return await this._applyUpdateField(proposal, target, options);
      case 'update_greeting':
        return await this._applyUpdateGreeting(proposal, target, options);
      case 'create_greeting':
        return await this._applyCreateGreeting(proposal, target, options);
      case 'delete_greeting':
        return await this._applyDeleteGreeting(proposal, options);
      case 'import_chat':
        return await this._applyImportChat(proposal, options);
      case 'create_chat':
        return await this._applyCreateChat(proposal, options);
      case 'update_chat_vars':
        return await this._applyUpdateChatVars(proposal, options);
      default:
        throw new Error(`지원하지 않는 작업 종류입니다: ${proposal.action}`);
    }
  }

  async _applyTextTarget(proposal, target, options = {}) {
    const kind = target.targetKind;
    if (kind === 'plugin_v3') {
      throw new Error('플러그인(plugin_v3)은 직접 텍스트 편집(patch_text/replace_text)을 지원하지 않습니다. upsert_plugin 액션을 사용해 주세요.');
    }
    const editsOf = () => (proposal.action === 'patch_text' ? proposal.edits : undefined);
    const fullTextOf = () => (proposal.action === 'replace_text' ? proposal.content : undefined);

    // --- kinds handled by a dedicated operation ---
    if (kind === 'char_lua' || kind === 'module_lua') {
      return await this._applyUpdateLua({
        scope: kind === 'module_lua' ? 'module' : 'character',
        moduleIndex: target.moduleIndex,
        edits: editsOf(),
        code: fullTextOf(),
      }, target, options);
    }
    if (kind === 'persona') {
      const fieldKey = target.fieldKey || 'personaPrompt';
      assertAllowedFieldKey('persona', fieldKey);
      return await this._applyUpdatePersona({
        personaIndex: target.personaIndex,
        [fieldKey]: fullTextOf(),
        edits: fieldKey === 'personaPrompt' ? editsOf() : undefined,
        fieldKey,
        fieldEdits: editsOf(),
      }, target, options);
    }
    if (kind === 'module_lorebook') {
      const fieldKey = target.fieldKey || 'content';
      assertAllowedFieldKey('module_lorebook', fieldKey);
      return await this._applyUpdateLorebook({
        scope: 'module',
        moduleIndex: target.moduleIndex,
        loreIndex: target.loreIndex,
        fieldKey,
        edits: editsOf(),
        [fieldKey]: fullTextOf(),
      }, target, options);
    }

    const replaceKeys = this._keysForTextTarget(target, options.hostBinding);
    const compute = (before, label) => {
      if (proposal.action === 'replace_text') {
        const truncErr = this._checkReplaceTargetGuard(before, target, '전체 덮어쓰기(replace_text)', replaceKeys);
        if (truncErr) throw new Error(truncErr);
        return String(proposal.content ?? '');
      }
      return applyTextEdits(before, proposal.edits, label);
    };

    if (kind === 'config' && target.fieldKey && ALLOWED_CONFIG_KEYS.includes(target.fieldKey)) {
      return await this._applyUpdateConfig(
        { changes: { [target.fieldKey]: null } },
        {
          ...options,
          _keyTransforms: {
            [target.fieldKey]: (liveVal) => compute(String(liveVal ?? ''), target.fieldKey),
          },
        }
      );
    }

    // --- kinds that rewrite exactly one text slot of the character, the chat or a module ---
    // `locate(root)` returns where the text lives on the cloned entity: { holder, key, label,
    // summary, numeric?, after?, beforeFieldKey?, canonicalValue? }. Reading, writing and undo are shared by every kind.
    const writeSlot = async (scope, locate) => {
      const opened = await this._openScope(scope, proposal, target, options);
      const slot = locate(opened.root, opened);
      const currentStr = String(slot.holder[slot.key] ?? '');
      if (proposal.action === 'replace_text' && options.hostBinding?.beforeFields) {
        const checkKey = slot.beforeFieldKey || target.fieldKey || String(slot.key);
        const expectedTok = options.hostBinding.beforeFields[checkKey];
        const currentCheckVal = typeof slot.canonicalValue === 'function' ? slot.canonicalValue() : currentStr;
        if (expectedTok !== undefined && snapshotFieldToken(currentCheckVal) !== expectedTok) {
          throw new Error(
            `미리보기 이후 사용자가 "${slot.label}" 내용을 직접 수정해 덮어쓰기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`
          );
        }
      }
      const nextStr = compute(currentStr, slot.label);
      if (slot.numeric) {
        const num = Number(nextStr.trim());
        if (!Number.isFinite(num)) throw new Error('배치 순서(insertorder)는 유한한 숫자여야 합니다.');
        slot.holder[slot.key] = num;
      } else {
        slot.holder[slot.key] = nextStr;
      }
      if (slot.after) slot.after(nextStr);
      const commitOpts = {};
      if (slot.verifyLive) commitOpts.verifyLive = slot.verifyLive;
      if (slot.buildPostMessagePin) commitOpts.buildPostMessagePin = slot.buildPostMessagePin;
      const undoId = await opened.commit(`${slot.label} 수정`, commitOpts);
      return { ok: true, undoId, summary: slot.summary };
    };

    const loreSlot = (scopeName, listKey) => (root) => {
      const fieldKey = target.fieldKey || 'content';
      const validateLore = (r) => {
        const res = resolvePinnedLoreIndex(
          r?.[listKey],
          target.loreIndex,
          options.hostBinding?.pinnedLore || null,
          { actionVerb: '수정' }
        );
        if (!res.ok) throw new Error(res.error);
        return res;
      };
      const resolvedLore = validateLore(root);
      const idx = resolvedLore.index;
      const origMode = String(root[listKey][idx]?.mode || 'normal');
      return {
        holder: root[listKey][idx],
        key: fieldKey,
        beforeFieldKey: fieldKey,
        canonicalValue: () => canonicalLoreFieldValue(root[listKey][idx], fieldKey),
        numeric: fieldKey === 'insertorder',
        label: `${scopeName} 로어북 #${idx + 1}`,
        summary: `${scopeName} 로어북 #${idx + 1}의 ${fieldKey}을(를) 수정했습니다.`,
        verifyLive: (liveRoot) => {
          const liveRes = validateLore(liveRoot);
          if (liveRes.index !== idx) {
            throw targetChangedError('저장 직전 대상 로어북 위치가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
          }
          const liveEntry = liveRoot?.[listKey]?.[idx];
          if (String(liveEntry?.mode || 'normal') !== origMode) {
            throw targetChangedError('저장 직전 대상 로어북의 모드(mode)가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
          }
          if (options.hostBinding?.beforeFields?.mode !== undefined) {
            assertBeforeFieldsUnchanged(liveEntry, { mode: options.hostBinding.beforeFields.mode }, `${scopeName} 로어북 #${idx + 1}`, {
              canonicalizer: canonicalLoreFieldValue,
            });
          }
        },
      };
    };

    if (kind === 'char_field') {
      const fieldKey = target.fieldKey || 'desc';
      assertAllowedFieldKey('char_field', fieldKey);
      if (fieldKey === 'depthPrompt') {
        return await writeSlot('character', (root) => {
          const depth = Number.isFinite(Number(root.depth_prompt?.depth)) ? Number(root.depth_prompt.depth) : 0;
          root.depth_prompt = { ...(root.depth_prompt || {}), depth };
          return { holder: root.depth_prompt, key: 'prompt', label: '캐릭터 깊이 프롬프트', summary: '캐릭터 깊이 프롬프트에 적용했습니다.' };
        });
      }
      return await writeSlot('character', (root) => ({
        holder: root,
        key: fieldKey,
        label: `캐릭터 ${fieldKey}`,
        summary: `${String(CHAR_FIELD_META[fieldKey]?.label || fieldKey).replace(/^(?!캐릭터)/, '캐릭터 ')}에 적용했습니다.`,
      }));
    }

    if (kind === 'char_alt_greeting' && !Number.isInteger(target.greetingIndex) && proposal.action === 'replace_text') {
      const resolved = await this._resolveTargetCharacter(proposal, options.hostBinding || null, '추가 첫 메시지 생성');
      if (resolved?.char && (!Array.isArray(resolved.char.alternateGreetings) || resolved.char.alternateGreetings.length === 0)) {
        return await this._applyCreateGreeting({ content: proposal.content }, target, options);
      }
    }

    if (kind === 'char_alt_greeting') {
      return await writeSlot('character', (root) => {
        const list = Array.isArray(root.alternateGreetings) ? root.alternateGreetings : [];
        let idx = target.greetingIndex;
        const pinnedHash = options?.hostBinding?.greetingContentHash || null;
        if (pinnedHash) {
          if (options.hostBinding.greetingExactUniqueAtCapture === false) {
            throw targetChangedError('미리보기 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 적용을 중단했습니다.');
          }
          const gHits = [];
          for (let gi = 0; gi < list.length; gi++) {
            if (hashTextExact(String(list[gi] ?? '')) === pinnedHash) gHits.push(gi);
          }
          if (gHits.length === 1) {
            idx = gHits[0];
          } else {
            throw targetChangedError('미리보기 이후 추가 첫 메시지 목록이나 원문이 변경되어 적용을 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.');
          }
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          throw new Error('수정할 추가 첫 메시지 인덱스가 올바르지 않습니다.');
        }
        const expectedGreetingHash = pinnedHash || hashTextExact(String(list[idx] ?? ''));
        return {
          holder: root.alternateGreetings,
          key: idx,
          label: `추가 첫 메시지 #${idx + 1}`,
          summary: `캐릭터 추가 첫 메시지 #${idx + 1}에 적용했습니다.`,
          verifyLive: (liveRoot) => {
            const liveList = Array.isArray(liveRoot?.alternateGreetings) ? liveRoot.alternateGreetings : [];
            if (options?.hostBinding?.greetingExactUniqueAtCapture === false) {
              throw targetChangedError('미리보기 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 저장을 중단했습니다.');
            }
            const liveHits = [];
            for (let gi = 0; gi < liveList.length; gi++) {
              if (hashTextExact(String(liveList[gi] ?? '')) === expectedGreetingHash) liveHits.push(gi);
            }
            if (liveHits.length !== 1 || liveHits[0] !== idx) {
              throw targetChangedError('저장 직전 추가 첫 메시지 목록이나 원문이 변경(중복·재정렬)되어 저장을 중단했습니다. 다시 시도해 주세요.');
            }
          },
        };
      });
    }

    if (kind === 'chat_input') {
      if (proposal.action !== 'replace_text') {
        throw new Error('채팅 입력창(유저 대필)에는 replace_text로 완성된 대필 문장을 제안해 주세요.');
      }
      const draft = String(proposal.content ?? '');
      if (!draft.trim()) throw new Error('추가할 대필 메시지가 비어 있습니다.');
      const { chat, char, charIndex, chatIndex } = await this._requireSameActiveChat(options.hostBinding);
      const nextChat = clone(chat);
      if (!Array.isArray(nextChat.message)) nextChat.message = [];
      nextChat.message.push({
        role: 'user',
        data: draft,
        time: Date.now(),
        chatId: makeUuid(),
      });
      const undoId = await this._commitChat(chat, charIndex, chatIndex, nextChat, '유저 대필 메시지 추가', { char });
      return {
        ok: true,
        undoId,
        summary: '대필 내용을 현재 채팅의 유저 메시지로 추가했습니다. (되돌리기 가능 · RisuAI에서 수정하거나 이어서 응답을 생성할 수 있습니다)',
      };
    }

    if (kind === 'chat_note') {
      assertAllowedFieldKey('chat_note', target.fieldKey || 'note');
      return await writeSlot('chat', (root) => ({
        holder: root, key: 'note', label: '작가의 노트', summary: '현재 채팅의 작가의 노트에 적용했습니다.',
      }));
    }

    if (kind === 'chat_message') {
      return await writeSlot('chat', (root) => {
        const idx = target.messageIndex;
        const hb = options.hostBinding || null;
        const hasLegacyPinFields = Boolean(
          hb && (
            Object.hasOwn(hb, 'messageId') ||
            hb.messageRole !== undefined ||
            hb.messageContentHash ||
            hb.messageTime !== undefined ||
            hb.messageExactUniqueAtCapture !== undefined ||
            (hb.chatId && hb.chatId !== root?.id)
          )
        );
        const buildEffectivePin = (r) => {
          if (hb?.messagePin) return hb.messagePin;
          if (hasLegacyPinFields) {
            const pinnedMessageId = hb.messageId !== undefined
              ? hb.messageId
              : (hb.chatId && hb.chatId !== r?.id ? hb.chatId : null);
            return {
              messageIndex: idx,
              messageId: pinnedMessageId,
              ...(hb.messageRole !== undefined ? { role: hb.messageRole } : {}),
              ...(hb.messageContentHash ? { dataHash: hb.messageContentHash } : {}),
              ...(hb.messageTime !== undefined ? { time: hb.messageTime } : {}),
              ...(hb.messageExactUniqueAtCapture !== undefined ? { exactUniqueAtCapture: hb.messageExactUniqueAtCapture } : {}),
            };
          }
          return buildMessagePin(r, idx);
        };
        const initialPin = buildEffectivePin(root);
        const validateLiveMessage = (r, verb = '적용') => {
          const message = Number.isInteger(idx) && idx >= 0 ? r?.message?.[idx] : null;
          if (!message) throw new Error('수정할 채팅 메시지 인덱스가 올바르지 않습니다.');
          if (initialPin) {
            verifyMessagePin(r, idx, initialPin, verb);
          }
          return message;
        };
        const message = validateLiveMessage(root, '적용');
        const hasSwipe = Array.isArray(message.swipes) && Number.isInteger(message.swipeId);
        return {
          holder: message,
          key: 'data',
          label: `채팅 메시지 #${idx + 1}`,
          summary: `채팅 메시지 #${idx + 1}에 적용했습니다.`,
          after: (text) => { if (hasSwipe) message.swipes[message.swipeId] = text; },
          verifyLive: (liveRoot) => validateLiveMessage(liveRoot, '저장'),
          buildPostMessagePin: (savedChat) => buildMessagePin(savedChat, idx),
        };
      });
    }

    if (kind === 'char_lorebook') {
      assertAllowedFieldKey('char_lorebook', target.fieldKey || 'content');
      return await writeSlot('character', loreSlot('캐릭터', 'globalLore'));
    }

    if (kind === 'chat_lorebook') {
      assertAllowedFieldKey('chat_lorebook', target.fieldKey || 'content');
      return await writeSlot('chat', loreSlot('채팅', 'localLore'));
    }

    if (kind === 'module_field') {
      const fieldKey = target.fieldKey || 'backgroundEmbedding';
      assertAllowedFieldKey('module_field', fieldKey);
      return await writeSlot('module', (root) => ({
        holder: root,
        key: fieldKey,
        label: `모듈 "${root.name || '무제'}" ${fieldKey}`,
        summary: `${MODULE_FIELD_META[fieldKey]?.label || `모듈 ${fieldKey}`} (${root.name || '무제'})에 적용했습니다.`,
      }));
    }

    throw new Error(`현재 대상(${kind || '없음'})에는 직접 텍스트 적용을 지원하지 않습니다. 상단에서 대상을 선택해 주세요.`);
  }

  /** Where a free-talk field lives: the author note is on the chat, everything else on the character. */
  _fieldTarget(field, proposal = {}) {
    const crossChar = Number.isInteger(proposal?.targetCharIndex) ? { targetCharIndex: proposal.targetCharIndex } : {};
    const crossChat = Number.isInteger(proposal?.targetChatIndex) ? { targetChatIndex: proposal.targetChatIndex } : {};
    return field === AUTHOR_NOTE_FIELD
      ? { targetKind: 'chat_note', fieldKey: 'note', ...crossChar, ...crossChat }
      : { targetKind: 'char_field', fieldKey: field, ...crossChar };
  }

  /**
   * A whole-text replacement is only safe when the model was shown the whole field
   * (`target.fieldsShownFull`, see src/fields.js) or the staged pipeline verified full coverage.
   * Partial edits are exact-match and always safe.
   */
  _fieldOverwriteError(proposal, target, before, hostBinding = null) {
    const isOverwrite = !(Array.isArray(proposal.edits) && proposal.edits.length > 0);
    if (!isOverwrite || before.length === 0) return null;
    const isAuthorNote = proposal.field === AUTHOR_NOTE_FIELD;
    const itemKeys = isAuthorNote
      ? this._candidateItemKeys('authorNote', {
          charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
          chatIndex: hostBinding?.chatIndex ?? proposal.targetChatIndex,
          crossCharacter: Boolean(hostBinding?.crossCharacter),
          crossChat: Boolean(hostBinding?.crossChat),
        })
      : this._candidateItemKeys('char_field', {
          field: proposal.field,
          charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
          crossCharacter: Boolean(hostBinding?.crossCharacter),
        });
    const liveBoundKey = isAuthorNote
      ? buildContentBoundUnlockKey('authorNote', {
          charId: hostBinding?.charId,
          charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
          chatId: hostBinding?.chatId,
          chatIndex: hostBinding?.chatIndex ?? proposal.targetChatIndex,
        }, before)
      : buildContentBoundUnlockKey('char_field', {
          charId: hostBinding?.charId,
          charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
          field: proposal.field,
        }, before);
    const checkKeys = liveBoundKey ? [...itemKeys, liveBoundKey] : itemKeys;
    if (this._hasVerifiedRewrite(checkKeys, target)) return null;
    const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
    const strictBound = Boolean(
      target?.strictEntryBoundLore ||
      target?.requestBinding ||
      shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
    );
    if (strictBound) {
      if (!liveBoundKey || !shownItems.includes(liveBoundKey)) {
        return `"${fieldLabel(proposal.field)}"은(는) 현재 원문의 전문이 모델에 전달되지 않은 상태(일부만 전달되었거나 조회 이후 원문이 변경됨)라, 뒷부분 유실을 막기 위해 전체 덮어쓰기를 차단했습니다. ` +
          '보이는 구간의 부분 편집(edits)을 쓰거나, 최신 원문을 다시 확인한 뒤 요청해 주세요.';
      }
      return this._checkTruncationGuard(before, '필드 전체 덮어쓰기');
    }
    const shownFields = Array.isArray(target?.fieldsShownFull) ? target.fieldsShownFull : [];
    const shownGreetings = Array.isArray(target?.greetingsShownFull) ? target.greetingsShownFull : [];
    const wasShown =
      itemKeys.some(k => shownItems.includes(k)) ||
      (proposal.field === 'firstMessage'
        ? shownGreetings.includes(-1) || shownFields.includes('firstMessage')
        : shownFields.includes(proposal.field));
    if (!wasShown) {
      return `"${fieldLabel(proposal.field)}"은(는) 전문이 모델에 전달되지 않은 상태(앞부분 미리보기만 전달)라, 뒷부분 유실을 막기 위해 전체 덮어쓰기를 차단했습니다. ` +
        '보이는 구간의 부분 편집(edits)을 쓰거나, 요청에 그 필드 이름을 넣어 다시 요청하거나, 해당 입력칸을 클릭한 뒤 요청해 주세요.';
    }
    return this._checkTruncationGuard(before, '필드 전체 덮어쓰기');
  }

  async _applyUpdateField(proposal, target, options = {}) {
    const fTarget = this._propagateTargetGuards(this._fieldTarget(proposal.field, proposal), target);
    const snap = await this.readTargetSnapshot(fTarget);
    if (!snap.ok) throw new Error(snap.reason);
    const guardError = this._fieldOverwriteError(proposal, target, String(snap.content ?? ''), snap.hostBinding);
    if (guardError) throw new Error(guardError);
    const hasEdits = Array.isArray(proposal.edits) && proposal.edits.length > 0;
    return await this._applyTextTarget(
      hasEdits ? { action: 'patch_text', edits: proposal.edits } : { action: 'replace_text', content: proposal.content },
      fTarget,
      { ...options, hostBinding: options.hostBinding || snap.hostBinding }
    );
  }

  /** Where a greeting lives: index -1 is the default first message, n >= 0 an alternate greeting. */
  _greetingTarget(proposal) {
    const crossChar = Number.isInteger(proposal?.targetCharIndex) ? { targetCharIndex: proposal.targetCharIndex } : {};
    return proposal.greetingIndex === -1
      ? { targetKind: 'char_field', fieldKey: 'firstMessage', ...crossChar }
      : { targetKind: 'char_alt_greeting', fieldKey: 'alternateGreetings', greetingIndex: proposal.greetingIndex, ...crossChar };
  }

  /**
   * A whole-text replacement is only safe when the model was shown the whole greeting.
   * `target.greetingsShownFull` lists the greeting indices that were sent in full for this
   * request (src/greetings.js); partial edits are exact-match and therefore always safe.
   */
  _greetingOverwriteError(proposal, target, before, hostBinding = null) {
    const isOverwrite = !(Array.isArray(proposal.edits) && proposal.edits.length > 0);
    if (!isOverwrite || before.length === 0) return null;
    const itemKeys = this._candidateItemKeys('greeting', {
      greetingIndex: proposal.greetingIndex,
      charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
      crossCharacter: Boolean(hostBinding?.crossCharacter),
    });
    const liveBoundKey = buildContentBoundUnlockKey('greeting', {
      charId: hostBinding?.charId,
      charIndex: hostBinding?.charIndex ?? proposal.targetCharIndex,
      greetingIndex: proposal.greetingIndex,
    }, before);
    const checkKeys = liveBoundKey ? [...itemKeys, liveBoundKey] : itemKeys;
    if (this._hasVerifiedRewrite(checkKeys, target)) return null;
    const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
    const strictBound = Boolean(
      target?.strictEntryBoundLore ||
      target?.requestBinding ||
      shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
    );
    if (strictBound) {
      if (!liveBoundKey || !shownItems.includes(liveBoundKey)) {
        return '이 첫 메시지는 현재 원문의 전문이 모델에 전달되지 않은 상태(일부만 전달되었거나 조회 이후 목록·원문이 변경됨)라, 뒷부분 유실을 막기 위해 전체 덮어쓰기를 차단했습니다. ' +
          '보이는 구간의 부분 편집(edits)을 쓰거나, 최신 첫 메시지를 다시 확인한 뒤 요청해 주세요.';
      }
      return this._checkTruncationGuard(before, '첫 메시지 전체 덮어쓰기');
    }
    const shown = Array.isArray(target?.greetingsShownFull) ? target.greetingsShownFull : [];
    if (!shown.includes(proposal.greetingIndex) && !itemKeys.some(k => shownItems.includes(k))) {
      return '이 첫 메시지는 전문이 모델에 전달되지 않은 상태(앞부분 미리보기만 전달)라, 뒷부분 유실을 막기 위해 전체 덮어쓰기를 차단했습니다. ' +
        '보이는 구간의 부분 편집(edits)을 쓰거나, 상단 대상을 해당 첫 메시지로 고른 뒤 다시 요청해 주세요.';
    }
    return this._checkTruncationGuard(before, '첫 메시지 전체 덮어쓰기');
  }

  async _applyUpdateGreeting(proposal, target, options = {}) {
    const effIdx = Number.isInteger(options?.hostBinding?.greetingIndex)
      ? options.hostBinding.greetingIndex
      : (Number.isInteger(target?.greetingIndex) ? target.greetingIndex : proposal.greetingIndex);
    const gTarget = this._propagateTargetGuards(this._greetingTarget({ ...proposal, greetingIndex: effIdx }), target);
    const hasEdits = Array.isArray(proposal.edits) && proposal.edits.length > 0;
    if (effIdx >= 0) {
      // Single-snapshot atomic check + edit inside _openScope('character') so no list reorder
      // can slip between hash verification and final write!
      const opened = await this._openScope('character', proposal, gTarget, options, '추가 첫 메시지 수정');
      const list = Array.isArray(opened.root.alternateGreetings) ? opened.root.alternateGreetings : [];
      let idx = effIdx;
      const pinnedHash = options?.hostBinding?.greetingContentHash || null;
      if (pinnedHash) {
        if (options.hostBinding.greetingExactUniqueAtCapture === false) {
          throw targetChangedError('미리보기 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 적용을 중단했습니다.');
        }
        const gHits = [];
        for (let gi = 0; gi < list.length; gi++) {
          if (hashTextExact(String(list[gi] ?? '')) === pinnedHash) gHits.push(gi);
        }
        if (gHits.length === 1) {
          idx = gHits[0];
        } else {
          throw targetChangedError('미리보기 이후 추가 첫 메시지 목록이나 원문이 변경되어 적용을 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.');
        }
      }
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
        throw new Error(`수정할 추가 첫 메시지 #${Number(idx) + 1}을(를) 찾을 수 없습니다.`);
      }
      const liveStr = String(list[idx] ?? '');
      const liveBinding = {
        charIndex: opened.charIndex,
        greetingIndex: idx,
        ...getCharIdentity(opened.root),
        ...(opened.crossCharacter ? { targetCharIndex: opened.charIndex, crossCharacter: true } : {}),
      };
      const guardError = this._greetingOverwriteError(
        { ...proposal, greetingIndex: proposal.greetingIndex },
        target,
        liveStr,
        liveBinding
      );
      if (guardError) throw new Error(guardError);
      if (!hasEdits && options?.hostBinding?.beforeFields) {
        const expectedTok = options.hostBinding.beforeFields.alternateGreetings ?? options.hostBinding.beforeFields[String(idx)];
        if (expectedTok !== undefined && snapshotFieldToken(liveStr) !== expectedTok) {
          throw new Error('미리보기 이후 사용자가 추가 첫 메시지 내용을 직접 수정해 덮어쓰기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.');
        }
      }
      const nextStr = hasEdits
        ? applyTextEdits(liveStr, proposal.edits, `추가 첫 메시지 #${idx + 1}`)
        : String(proposal.content ?? '');
      opened.root.alternateGreetings[idx] = nextStr;
      const expectedGreetingHash = pinnedHash || hashTextExact(liveStr);
      const undoId = await opened.commit(`추가 첫 메시지 #${idx + 1} 수정`, {
        verifyLive: (liveRoot) => {
          const liveList = Array.isArray(liveRoot?.alternateGreetings) ? liveRoot.alternateGreetings : [];
          if (options?.hostBinding?.greetingExactUniqueAtCapture === false) {
            throw targetChangedError('미리보기 시점부터 동일한 추가 첫 메시지가 여러 개 존재해 안전하게 특정할 수 없어 저장을 중단했습니다.');
          }
          const liveHits = [];
          for (let gi = 0; gi < liveList.length; gi++) {
            if (hashTextExact(String(liveList[gi] ?? '')) === expectedGreetingHash) liveHits.push(gi);
          }
          if (liveHits.length !== 1 || liveHits[0] !== idx) {
            throw targetChangedError('저장 직전 추가 첫 메시지 목록이나 원문이 변경(중복·재정렬)되어 저장을 중단했습니다. 다시 시도해 주세요.');
          }
        },
      });
      return { ok: true, undoId, summary: `캐릭터 추가 첫 메시지 #${idx + 1}에 적용했습니다.` };
    }
    const snap = await this.readTargetSnapshot(gTarget);
    if (!snap.ok) throw new Error(snap.reason);
    const liveStr = String(snap.content ?? '');
    const guardError = this._greetingOverwriteError(
      { ...proposal, greetingIndex: proposal.greetingIndex },
      target,
      liveStr,
      snap.hostBinding
    );
    if (guardError) throw new Error(guardError);
    return await this._applyTextTarget(
      hasEdits ? { action: 'patch_text', edits: proposal.edits } : { action: 'replace_text', content: proposal.content },
      gTarget,
      { ...options, hostBinding: options.hostBinding || snap.hostBinding }
    );
  }

  /**
   * First messages belong to the character, not to one chat: an edit shows up in every chat that
   * uses that greeting. Says so, and whether the chat on screen is one of them.
   */
  async _greetingScopeNotice(greetingIndex) {
    let activeIndex = -1;
    try {
      const { chat, char } = await this.readActiveChat();
      const fm = Number.isInteger(chat?.fmIndex) ? chat.fmIndex : -1;
      activeIndex = fm >= 0 && Array.isArray(char?.alternateGreetings) && char.alternateGreetings[fm] !== undefined ? fm : -1;
    } catch {}
    const here = greetingIndex === activeIndex
      ? '현재 채팅이 사용 중인 첫 메시지라 화면에 바로 반영됩니다.'
      : '현재 채팅은 다른 첫 메시지를 사용 중이라 지금 화면에는 변화가 없습니다.';
    return `첫 메시지는 채팅별이 아닌 캐릭터 단위 데이터라, 이 수정은 이 첫 메시지를 쓰는 모든 채팅에 공통으로 반영됩니다. ${here}`;
  }

  async _applyCreateGreeting(proposal, target, options = {}) {
    const opened = await this._openScope('character', proposal, target, options);
    if (opened.root.type === 'group') {
      throw new Error('그룹 채팅에는 첫 메시지(firstMessage / alternateGreetings) 구조가 없어 첫 메시지 수정·추가를 지원하지 않습니다.');
    }
    if (!Array.isArray(opened.root.alternateGreetings)) opened.root.alternateGreetings = [];
    opened.root.alternateGreetings.push(String(proposal.content ?? ''));
    const number = opened.root.alternateGreetings.length;
    const shouldSwitchChat = Boolean(!opened.crossCharacter && (options.useInCurrentChat ?? proposal.useInCurrentChat));
    const chatBind = shouldSwitchChat
      ? (options?.hostBinding?.chatBinding || await this.captureActiveRequestBinding())
      : null;
    const undoId = await opened.commit(`${opened.name} 추가 첫 메시지 #${number} 생성`);

    // Optionally make the chat on screen use the new greeting (active character only); recorded in the same undo entry.
    let switched = false;
    let chatBindSkipped = false;
    let chatBindError = '';
    if (shouldSwitchChat) {
      try {
        const { chat, char, charIndex, chatIndex } = chatBind
          ? await this._requireSameActiveChat(chatBind, '현재 채팅 첫 메시지 전환')
          : await this.readActiveChat();
        if (chat) {
          const nextChat = clone(chat);
          nextChat.fmIndex = number - 1;
          await this._commitChat(chat, charIndex, chatIndex, nextChat, '', { char, appendTo: undoId });
          switched = true;
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') chatBindSkipped = true;
        else chatBindError = err?.message || String(err);
      }
    }
    return {
      ok: true,
      undoId,
      greetingIndex: number - 1,
      switchedCurrentChat: switched,
      ...(chatBindSkipped ? { chatBindSkipped: true } : {}),
      ...(chatBindError ? { chatBindFailed: true, chatBindError } : {}),
      summary: switched
        ? `추가 첫 메시지 #${number}을(를) 새로 만들고 현재 채팅의 첫 메시지로 전환했습니다.`
        : chatBindSkipped
          ? `추가 첫 메시지 #${number}은(는) 생성했지만, 적용 중 다른 채팅으로 전환되어 현재 채팅 자동 전환은 건너뛰었습니다.`
          : chatBindError
            ? `추가 첫 메시지 #${number}은(는) 생성했지만, 현재 채팅 첫 메시지 전환 저장에 실패했습니다 (${chatBindError}).`
            : `${opened.name}에 추가 첫 메시지 #${number}을(를) 새로 만들었습니다. 채팅 화면의 첫 메시지 좌우 화살표로 전환할 수 있습니다.`,
    };
  }

  async _applyImportChat(proposal, options = {}) {
    const initialCurrent = await this._requireSameActiveChat(options.hostBinding);
    const { source, sourceChat, personas, modules } = await this._planImportChat(proposal, options.hostBinding, {
      resolvedCurrent: initialCurrent,
    });
    // Re-verify live destination AFTER reading source chat so mid-import target switches,
    // target swaps (`A0 <-> A2`), or appended messages are never silently lost or mis-saved!
    const liveCurrent = await this._requireSameActiveChat(options.hostBinding, '채팅 이사');
    const { chat, char, charIndex, chatIndex } = liveCurrent;
    const finalPlan = planChatImport(sourceChat, chat, {
      items: proposal.items,
      variableKeys: proposal.variableKeys,
      personas,
      modules,
      isGroup: char.type === 'group',
      alternateGreetingCount: Array.isArray(char.alternateGreetings) ? char.alternateGreetings.length : null,
    });
    if (!finalPlan.changed) throw new Error('옮길 내용이 없습니다. 현재 채팅이 이미 같은 값을 갖고 있습니다.');
    if (finalPlan.overwrites > 0 && !options.destructiveConfirmed) {
      throw new Error(
        `현재 채팅에 이미 있는 값 ${finalPlan.overwrites}개를 덮어쓰게 되어 확인 체크가 필요합니다. ` +
        '카드에 확인란이 없다면 미리보기 이후 현재 채팅이 바뀐 것이니 다시 요청해 주세요.'
      );
    }
    const from = `${source.index + 1}번 채팅 "${source.name}"`;
    const undoId = await this._commitChat(chat, charIndex, chatIndex, finalPlan.next, `채팅 이사 (${from} → 현재 채팅)`, { char });
    return {
      ok: true,
      undoId,
      summary: `${from}에서 현재 채팅으로 옮겼습니다: ${finalPlan.copied.join(', ')}.`,
    };
  }

  /**
   * Plans creating a brand-new fork-safe chat (guaranteed UUID `id` + `message: []`), optionally
   * migrating state from `'current'` or a specific chat index and attaching a summary lorebook
   * in a single one-click card.
   */
  async _planCreateChat(proposal, binding = null) {
    const resolved = await this._resolveTargetCharacter(proposal, binding, '새 채팅 생성');
    const { char, charIndex, activeChatIndex, crossCharacter } = resolved;
    const existingChats = Array.isArray(char.chats) ? char.chats : [];
    const refActiveChatIdx = !crossCharacter && Number.isInteger(activeChatIndex)
      ? activeChatIndex
      : (Number.isInteger(char.chatPage) ? char.chatPage : 0);
    const chatsMeta = listChats(char, refActiveChatIdx);

    const name = typeof proposal.name === 'string' && proposal.name.trim()
      ? proposal.name.trim()
      : `Chat ${existingChats.length + 1}`;
    const hasExplicitFm = Number.isInteger(proposal.fmIndex);
    if (hasExplicitFm) {
      if (proposal.fmIndex < -1) {
        throw new Error('fmIndex는 -1(기본 첫 메시지) 또는 0 이상의 정수여야 합니다.');
      }
      if (proposal.fmIndex >= 0) {
        if (char.type === 'group') {
          throw new Error('그룹 채팅에는 추가 첫 메시지 번호(fmIndex)를 지정할 수 없습니다.');
        }
        const altCount = Array.isArray(char.alternateGreetings) ? char.alternateGreetings.length : 0;
        if (proposal.fmIndex >= altCount) {
          throw new Error(`지정한 추가 첫 메시지 #${proposal.fmIndex + 1}이(가) 없습니다. (현재 ${altCount}개)`);
        }
      }
    }

    let newChat = {
      id: makeUuid(),
      name,
      message: [],
      note: '',
      localLore: [],
      ...(hasExplicitFm ? { fmIndex: proposal.fmIndex } : {}),
    };

    /** @type {Array<{ key?: string, label: string, before: any, after: any }>} */
    const metaChanges = [
      { key: 'name', label: '새 채팅 이름', before: '(신규)', after: name },
    ];
    const switchToNewChat = proposal.switchToNewChat !== false;
    metaChanges.push({
      key: 'switchToNewChat',
      label: '채팅 전환',
      before: `현재 채팅 #${refActiveChatIdx + 1}`,
      after: switchToNewChat ? `새 채팅 #${existingChats.length + 1}로 전환` : '현재 채팅 유지',
    });

    let sourceMeta = null;
    let importPlan = null;
    const notes = [];
    const afterSections = [];

    if (proposal.importFromChatIndex !== undefined && proposal.importFromChatIndex !== null) {
      let srcIdx = proposal.importFromChatIndex === 'current'
        ? refActiveChatIdx
        : proposal.importFromChatIndex;
      const hasSourcePin = Boolean(
        binding &&
        (binding.sourceChatId || binding.sourceChatFingerprint || Object.hasOwn(binding, 'sourceChatId'))
      );
      if (binding?.sourceChatId) {
        srcIdx = this._resolvePinnedChatIndex(existingChats, srcIdx, binding.sourceChatId, '채팅 이관', '이관 원본 채팅');
      } else if (binding?.sourceChatFingerprint) {
        if (binding.sourceChatExactUniqueAtCapture === false) {
          throw targetChangedError('미리보기 시점부터 동일한 ID 없는 이관 원본 채팅이 여러 개 존재해 안전하게 특정할 수 없어 중단했습니다.');
        }
        const atOrig = Number.isInteger(srcIdx) ? existingChats[srcIdx] : null;
        if (!atOrig || !atOrig._placeholder) {
          const hits = [];
          for (let ci = 0; ci < existingChats.length; ci++) {
            const c = existingChats[ci];
            if (c && !c.id && !c._placeholder && !isColdStoredChat(c) && matchesChatFingerprint(c, binding.sourceChatFingerprint, ci)) {
              hits.push(ci);
            }
          }
          if (hits.length !== 1) {
            throw targetChangedError('이관 원본 채팅이 변경되었거나 중복되어 중단했습니다. 다시 요청해 주세요.');
          }
          srcIdx = hits[0];
        }
      }
      const entry = Number.isInteger(srcIdx) ? chatsMeta[srcIdx] : null;
      if (!entry) {
        throw new Error(`이관 원본 ${Number(srcIdx) + 1}번 채팅이 없습니다. (이 캐릭터의 채팅 ${chatsMeta.length}개)`);
      }
      const source = await this._readChatAt(charIndex, srcIdx, char);
      if (!source) throw new Error(`이관 원본 ${srcIdx + 1}번 채팅을 읽지 못했습니다.`);
      if (isColdStoredChat(source)) {
        throw new Error(
          `이관 원본 ${srcIdx + 1}번 채팅 "${entry.name}"은(는) 콜드 스토리지에 보관 중이라 변수·로어북을 읽을 수 없습니다. RisuAI에서 한 번 열어 복원한 뒤 다시 시도해 주세요.`
        );
      }
      if (entry.id) {
        if (source.id !== entry.id) {
          throw targetChangedError('조회 도중 이관 원본 채팅 목록이 변경되어 중단했습니다. 다시 요청해 주세요.');
        }
      } else if (source.id) {
        throw targetChangedError('조회 도중 ID 없는 이관 원본 채팅이 다른 채팅으로 교체되어 중단했습니다. 다시 요청해 주세요.');
      } else {
        const listedRaw = existingChats[srcIdx];
        if (listedRaw && !listedRaw._placeholder && !isColdStoredChat(listedRaw)) {
          const listedFp = buildChatFingerprint(listedRaw, srcIdx);
          if (listedFp && !matchesChatFingerprint(source, listedFp, srcIdx)) {
            throw targetChangedError('조회 도중 ID 없는 이관 원본 채팅이 변경되어 중단했습니다. 다시 요청해 주세요.');
          }
        }
      }
      if (source.id) {
        let idHits = 0;
        for (let ci = 0; ci < existingChats.length; ci++) {
          if (existingChats[ci] && existingChats[ci].id === source.id) idHits++;
        }
        if (idHits > 1) {
          throw targetChangedError(`동일한 ID를 가진 이관 원본 채팅이 중복되어 중단했습니다. (중복 ${idHits}건)`);
        }
      }
      if (hasSourcePin) {
        if (binding.sourceChatIdUniqueAtCapture === false) {
          throw targetChangedError('미리보기 시점부터 동일한 ID의 이관 원본 채팅이 여러 개 존재해 안전하게 특정할 수 없어 중단했습니다.');
        }
        this._verifyPinnedChatIdentity(
          source,
          srcIdx,
          char,
          {
            chatId: binding.sourceChatId ?? null,
            ...(binding.sourceChatFingerprint ? { chatFingerprint: binding.sourceChatFingerprint } : {}),
            ...(binding.sourceChatExactUniqueAtCapture !== undefined
              ? { chatExactUniqueAtCapture: binding.sourceChatExactUniqueAtCapture }
              : {}),
          },
          '채팅 이관'
        );
      }
      const sourceIdentity = getChatBindingIdentity(source, srcIdx, char);
      const items = Array.isArray(proposal.importItems) && proposal.importItems.length > 0
        ? proposal.importItems
        : ['variables', 'authorNote', 'localLore', 'persona', 'modules', 'greeting'];

      let personas = null;
      let modules = null;
      if (items.includes('persona') && source.bindedPersona) {
        try {
          const p = await this.readPersonas();
          if (!p.permissionDenied) personas = p.personas;
        } catch {}
      }
      if (items.includes('modules') && Array.isArray(source.modules) && source.modules.length > 0) {
        try {
          const m = await this.readModules();
          if (!m.permissionDenied) modules = m.modules;
        } catch {}
      }

      importPlan = planChatImport(source, newChat, {
        items,
        variableKeys: proposal.variableKeys,
        personas,
        modules,
        isGroup: char.type === 'group',
        alternateGreetingCount: Array.isArray(char.alternateGreetings) ? char.alternateGreetings.length : null,
      });
      newChat = importPlan.next;
      if (hasExplicitFm) newChat.fmIndex = proposal.fmIndex;
      sourceMeta = {
        index: srcIdx,
        id: source.id || entry.id || null,
        name: chatName(source, srcIdx),
        ...sourceIdentity,
        ...(source.id ? { chatIdUniqueAtCapture: true } : {}),
      };

      metaChanges.push({
        key: 'importFrom',
        label: '원클릭 이사 원본',
        before: '(없음)',
        after: `#${srcIdx + 1} "${entry.name}" (${importPlan.copied.join(', ') || '복사할 항목 없음'})`,
      });
      metaChanges.push(...importPlan.metaChanges);
      if (importPlan.after) afterSections.push(importPlan.after);
      notes.push(...importPlan.skipped.map(s => s.reason));
      if (importPlan.missingVariables.length > 0) {
        notes.push(`원본 채팅에 없는 변수는 건너뜁니다: ${importPlan.missingVariables.join(', ')}`);
      }
    }

    let summaryEntry = null;
    if (proposal.summaryLorebook && typeof proposal.summaryLorebook === 'object') {
      summaryEntry = normalizeLorebookEntry({
        comment: '이전 채팅 요약',
        key: '',
        alwaysActive: true,
        insertorder: 100,
        ...proposal.summaryLorebook,
      });
      if (!Array.isArray(newChat.localLore)) newChat.localLore = [];
      newChat.localLore.push(summaryEntry);
      metaChanges.push({
        key: 'summaryLorebook',
        label: '요약 로어북 추가',
        before: '(신규)',
        after: `${summaryEntry.comment}${summaryEntry.alwaysActive ? ' (항상 활성)' : ''}`,
      });
      afterSections.push(`[요약 로어북: ${summaryEntry.comment}]\n${summaryEntry.content}`);
    }

    const afterText = afterSections.join('\n\n') || `(빈 새 채팅 "${name}")`;
    return {
      char,
      charIndex,
      crossCharacter,
      existingChats,
      newChat,
      switchToNewChat,
      sourceMeta,
      importPlan,
      summaryEntry,
      metaChanges,
      afterText,
      notes,
    };
  }

  async _applyCreateChat(proposal, options = {}) {
    const planned = await this._planCreateChat(proposal, options.hostBinding);
    const {
      char, charIndex, crossCharacter, existingChats, newChat,
      switchToNewChat, sourceMeta, importPlan, summaryEntry,
    } = planned;

    // Shallow-copy existing chats so diffValues() short-circuits via `a === b` instead of
    // deep-comparing long existing chat transcripts, and preserves PocketRisu _placeholder chats.
    const nextChats = [...existingChats, newChat];
    const newChatIndex = nextChats.length - 1;
    const nextChar = {
      ...char,
      chats: nextChats,
      ...(switchToNewChat ? { chatPage: newChatIndex } : {}),
    };

    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    const label = sourceMeta
      ? `${prefix}새 채팅 생성 + 이사 ("${sourceMeta.name}" → "${newChat.name}")`
      : `${prefix}새 채팅 생성 ("${newChat.name}")`;
    const undoId = await this._commitCharacterAt(char, charIndex, nextChar, label, { crossCharacter });

    const details = [];
    if (importPlan?.copied?.length > 0) details.push(`이관: ${importPlan.copied.join(', ')}`);
    if (summaryEntry) details.push(`요약 로어북 "${summaryEntry.comment}" 추가`);
    if (switchToNewChat) details.push('새 채팅으로 전환됨');
    const detailSuffix = details.length > 0 ? ` (${details.join(' · ')})` : '';
    return {
      ok: true,
      undoId,
      chatId: newChat.id,
      chatIndex: newChatIndex,
      switchedToNewChat: switchToNewChat,
      summary: `${prefix}새 채팅 "${newChat.name}"을(를) 생성했습니다${detailSuffix}.`,
    };
  }

  /** Sends a drafted user reply directly via RisuAI's Plugin v3 sendChat() (appends user turn + triggers AI reply). */
  async sendUserChatMessage(text, options = {}) {
    if (typeof this.api?.sendChat !== 'function') {
      throw new Error('이 RisuAI 버전은 바로 전송(sendChat)을 지원하지 않습니다. "복사" 또는 "💬 채팅에 추가"를 이용해 주세요.');
    }
    const draft = String(text ?? '').trim();
    if (!draft) throw new Error('전송할 대필 메시지가 비어 있습니다.');
    await this._requireSameActiveChat(options.hostBinding, '전송');
    const ok = await this.api.sendChat(draft);
    if (ok === false) {
      throw new Error('전송 권한(sendChat)이 거부되었습니다. "복사" 또는 "💬 채팅에 추가"를 이용해 주세요.');
    }
    return { ok: true, summary: '대필 내용을 채팅으로 전송하고 캐릭터 응답 생성을 시작했습니다.' };
  }

  /**
   * Opens the entity a scoped operation works on — any character, any chat, or one
   * installed module — and returns a cloned `root` to mutate plus `commit(label)`, which writes
   * it and records the undo entry. One implementation serves all three scopes and borderless targets.
   */
  async _openScope(scope, proposal, target, options = {}, verb = '적용') {
    const crossHint = {
      targetCharIndex: proposal?.targetCharIndex ?? target?.targetCharIndex,
      targetChatIndex: proposal?.targetChatIndex ?? target?.targetChatIndex,
    };

    if (scope === 'chat') {
      const { chat, char, charIndex, chatIndex, crossCharacter, crossChat } = await this._resolveTargetChat(
        crossHint,
        options.hostBinding,
        verb
      );
      const next = clone(chat);
      const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
      return {
        scope: 'chat',
        name: prefix ? `${prefix}채팅` : '채팅',
        char,
        chat,
        charIndex,
        chatIndex,
        crossCharacter,
        crossChat,
        root: next,
        listKeys: { lore: 'localLore' },
        commit: (label, commitOpts = {}) => this._commitChat(chat, charIndex, chatIndex, next, label, { char, crossCharacter, crossChat, ...commitOpts }),
      };
    }
    if (scope === 'module') {
      const { modules, permissionDenied } = await this.readModules();
      if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
      const modIdx = this._resolveWriteModuleIndex(modules, proposal, target, options);
      if (!modules[modIdx]) throw new Error('대상 모듈을 찾을 수 없습니다.');
      const nextModules = clone(modules);
      const hasExplicitProposalMod = proposal?.moduleIndex !== undefined && proposal?.moduleIndex !== null;
      const ownerPinInfo = this._extractModuleOwnerPin(options, target, {
        hasExplicitProposalMod,
        explicitModIdx: hasExplicitProposalMod ? proposal.moduleIndex : null,
      });
      const effectiveModuleOwnerPin = !modules[modIdx].id
        ? (ownerPinInfo?.pin || buildPinnedModuleOwner(modules, modIdx))
        : null;
      return {
        scope: 'module',
        name: `모듈 "${modules[modIdx].name}"`,
        moduleIndex: modIdx,
        crossCharacter: false,
        crossChat: false,
        root: nextModules[modIdx],
        listKeys: { lore: 'lorebook', regex: 'regex', trigger: 'trigger' },
        commit: (label, commitOpts = {}) =>
          this._commitModuleAt(modules, modIdx, nextModules[modIdx], label, {
            ...(effectiveModuleOwnerPin ? { pinnedModuleOwner: effectiveModuleOwnerPin } : {}),
            ...commitOpts,
          }),
      };
    }
    const { char, charIndex, crossCharacter } = await this._resolveTargetCharacter(crossHint, options.hostBinding, verb);
    const next = clone(char);
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    return {
      scope: 'character',
      name: prefix ? `${prefix}캐릭터` : '캐릭터',
      char,
      charIndex,
      crossCharacter,
      crossChat: false,
      root: next,
      listKeys: { lore: 'globalLore', regex: 'customscript', trigger: 'triggerscript' },
      commit: (label, commitOpts = {}) => this._commitCharacterAt(char, charIndex, next, label, { crossCharacter, ...commitOpts }),
    };
  }

  _checkTruncationGuard(beforeText, actionLabel) {
    return checkTruncationGuard(beforeText, actionLabel, this.maxContentChars);
  }

  _propagateTargetGuards(nextTarget, sourceTarget) {
    const out = { ...(nextTarget || {}) };
    if (!sourceTarget || typeof sourceTarget !== 'object') return out;
    for (const k of ['fieldsShownFull', 'greetingsShownFull', 'itemsShownFull', 'verifiedRewriteKeys', 'contentTruncated', 'strictEntryBoundLore']) {
      if (sourceTarget[k] !== undefined) out[k] = sourceTarget[k];
    }
    if (sourceTarget.requestBinding) out.strictEntryBoundLore = true;
    if (sourceTarget.directFocus && typeof sourceTarget.directFocus === 'object') {
      out.directFocus = { ...sourceTarget.directFocus };
    } else if (sourceTarget.targetKind) {
      const rb = sourceTarget.requestBinding || null;
      out.directFocus = {
        targetKind: sourceTarget.targetKind,
        fieldKey: sourceTarget.fieldKey ?? null,
        loreIndex: sourceTarget.loreIndex ?? null,
        loreScope: sourceTarget.loreScope ?? null,
        moduleIndex: sourceTarget.moduleIndex ?? null,
        regexIndex: sourceTarget.regexIndex ?? null,
        personaIndex: sourceTarget.personaIndex ?? null,
        greetingIndex: sourceTarget.greetingIndex ?? null,
        ...(rb?.charId ? { charId: rb.charId } : {}),
        ...(Number.isInteger(rb?.charIndex) ? { charIndex: rb.charIndex } : {}),
        ...(rb?.chatId ? { chatId: rb.chatId } : {}),
        ...(Number.isInteger(rb?.chatIndex) ? { chatIndex: rb.chatIndex } : {}),
        ...(rb?.moduleId ? { moduleId: rb.moduleId } : {}),
        ...(rb?.personaId ? { personaId: rb.personaId } : {}),
        ...(rb?.pinnedLore && rb.pinnedLoreKind === sourceTarget.targetKind
          ? { pinnedLore: JSON.parse(JSON.stringify(rb.pinnedLore)), pinnedLoreKind: rb.pinnedLoreKind }
          : {}),
      };
    }
    return out;
  }

  _candidateItemKeys(kind, opts = {}) {
    const keys = new Set();
    keys.add(buildShownItemKey(kind, opts));
    if (!opts.crossCharacter && opts.scope !== 'module') {
      keys.add(buildShownItemKey(kind, { ...opts, charIndex: undefined }));
      if (!opts.crossChat && (opts.scope === 'chat' || kind === 'authorNote')) {
        keys.add(buildShownItemKey(kind, { ...opts, charIndex: undefined, chatIndex: undefined }));
      }
    }
    return [...keys];
  }

  _hasVerifiedRewrite(itemKeys, target) {
    const verified = Array.isArray(target?.verifiedRewriteKeys) ? target.verifiedRewriteKeys : [];
    if (verified.length === 0) return false;
    return itemKeys.some(k => verified.includes(k));
  }

  _extractCbsChatBinding(rb) {
    if (!rb || typeof rb !== 'object') return null;
    const src = rb.chatBinding && typeof rb.chatBinding === 'object' ? rb.chatBinding : rb;
    const hasChar = Boolean(src.charId || Number.isInteger(src.charIndex) || src.charFingerprint);
    const hasChat = Boolean(src.chatId || Number.isInteger(src.chatIndex) || src.chatFingerprint);
    if (!hasChar && !hasChat) return null;
    const out = { isCbsChatBinding: true };
    if (Number.isInteger(src.charIndex)) out.charIndex = src.charIndex;
    if (src.charId) out.charId = String(src.charId);
    if (src.charName) out.charName = String(src.charName);
    if (src.charFingerprint) out.charFingerprint = clone(src.charFingerprint);
    if (Number.isInteger(src.chatIndex)) out.chatIndex = src.chatIndex;
    if (Object.hasOwn(src, 'chatId')) out.chatId = src.chatId === null ? null : String(src.chatId);
    if (src.chatName) out.chatName = String(src.chatName);
    if (src.chatFingerprint) out.chatFingerprint = clone(src.chatFingerprint);
    if (typeof src.chatExactUniqueAtCapture === 'boolean') out.chatExactUniqueAtCapture = src.chatExactUniqueAtCapture;
    if (typeof src.chatHeaderUniqueAtCapture === 'boolean') out.chatHeaderUniqueAtCapture = src.chatHeaderUniqueAtCapture;
    return out;
  }

  async _simulateRisuChatBound(text, simOpts = {}, requestBinding = null, { abortOnChange = false } = {}) {
    const cbsScope = requestBinding
      ? ((requestBinding.chatId || Number.isInteger(requestBinding.chatIndex)) ? 'chat' : 'character')
      : 'none';
    const checkBinding = async () => {
      if (!requestBinding) return true;
      const check = await this.validateRequestBinding(requestBinding, cbsScope, 'CBS 미리보기');
      if (!check.ok) {
        if (abortOnChange) {
          throw targetChangedError(check.error || '요청 처리 중 대상이 변경되어 CBS 미리보기를 중단했습니다.');
        }
        return false;
      }
      return true;
    };
    if (!(await checkBinding())) return { ok: false, targetChanged: true };

    const multiPass = Boolean(simOpts?.multiPass);
    const ambiguousProxy = Boolean(simOpts?.ambiguousProxy);
    if (!multiPass && !ambiguousProxy) {
      const sim = await this.simulateRisuChat(text, simOpts);
      if (!(await checkBinding())) return { ok: false, targetChanged: true };
      return sim;
    }

    const MAX_SIM_CHARS = 2000;
    const role = simOpts?.role || 'char';
    let passLimit = Math.max(1, Math.min(5, Number(simOpts?.maxPasses) || 5));
    let probedPassInfo = null;
    const rawInput = String(text ?? '');
    let truncated = rawInput.length > MAX_SIM_CHARS;
    let current = rawInput.slice(0, MAX_SIM_CHARS);
    let passes = 0;
    let stopReason = 'max_passes';
    while (passes < passLimit) {
      const step = await this.simulateRisuChat(current, { processRegex: false, role, multiPass: false });
      if (!(await checkBinding())) return { ok: false, targetChanged: true };
      if (!step.ok) return step;
      passes++;
      const next = String(step.output ?? '');
      if (step.truncated || next.length > MAX_SIM_CHARS) {
        current = next.slice(0, MAX_SIM_CHARS);
        truncated = true;
        stopReason = 'limit';
        break;
      }
      if (next === current) {
        stopReason = 'converged';
        break;
      }
      current = next;
      if (!hasCbsSyntax(current)) {
        stopReason = 'no_cbs';
        break;
      }
      // On ambiguous generic RisuAI Proxy hosts (e.g. HaejeokRisuai with <title>Risuai</title>),
      // confirm `.241+` live AFTER pass 1 before running passes 2..5.
      if (passes === 1 && ambiguousProxy && !probedPassInfo && typeof this.probeCbsParserBehavior === 'function') {
        probedPassInfo = await this.probeCbsParserBehavior();
        if (!(await checkBinding())) return { ok: false, targetChanged: true };
        const resolved = resolveEffectiveCbsInfo(this.detectHostFlavor(), probedPassInfo);
        passLimit = Math.max(1, Math.min(5, Number(resolved.scriptCbsMaxPasses) || 1));
      }
    }
    return {
      ok: true,
      input: rawInput.slice(0, MAX_SIM_CHARS),
      output: current,
      truncated,
      passes,
      stopReason: truncated ? 'limit' : stopReason,
      ...(probedPassInfo ? { cbsProbe: probedPassInfo } : {}),
    };
  }

  /**
   * Shared binding-safe regex + CBS simulation matching upstream RisuAI ordering:
   *  1. Resolve `<cbs>` pattern (if directive present).
   *  2. Resolve initial sample CBS before regex matching.
   *  3. Apply proposed regex once.
   *  4. Re-parse raw result only when changed & containing CBS (up to host `scriptCbsMaxPasses`).
   */
  async _simulateRegexWithCbsBound(regexEntry, sampleText, requestBinding = null, { role = 'char', abortOnChange = false } = {}) {
    const flavor = this.detectHostFlavor();
    const effInfo = resolveEffectiveCbsInfo(flavor, null);
    const maxPasses = Math.max(1, Math.min(5, Number(effInfo.scriptCbsMaxPasses) || 1));
    const ambiguousProxy = Boolean(flavor?.ambiguousGenericRisuaiProxy);
    const parsedFlags = parseRisuRegexFlags(regexEntry?.flag, { ableFlag: Boolean(regexEntry?.ableFlag) });
    const canParse = this.hasCapability('parseRisuChat') && typeof this.api?.parseRisuChat === 'function';

    let resolvedPattern;
    let patternUnavailable = false;
    let patternUnavailableReason = '';
    let anyTruncated = false;
    let targetChanged = false;
    let cbsProbe = null;

    if (parsedFlags.hasCbsPattern && hasCbsSyntax(regexEntry?.in)) {
      if (!canParse) {
        patternUnavailable = true;
        patternUnavailableReason = '이 호스트는 parseRisuChat을 지원하지 않아 동적 <cbs> 패턴을 전개할 수 없습니다.';
      } else {
        const patSim = await this._simulateRisuChatBound(
          String(regexEntry.in),
          { processRegex: false, role, multiPass: false },
          requestBinding,
          { abortOnChange }
        );
        if (patSim.targetChanged) {
          return {
            regexPreview: previewRegexApplication(regexEntry, sampleText, { patternUnavailable: true, patternUnavailableReason: '대상 전환으로 동적 <cbs> 패턴을 전개하지 못했습니다.' }),
            cbs: null,
            cbsSource: null,
            rawCbsInput: '',
            cbsProbe: null,
            targetChanged: true,
          };
        }
        if (!patSim.ok) {
          patternUnavailable = true;
          patternUnavailableReason = `동적 <cbs> 패턴 전개 실패: ${patSim.reason || '오류'}`;
        } else if (patSim.truncated) {
          anyTruncated = true;
          patternUnavailable = true;
          patternUnavailableReason = '동적 <cbs> 패턴이 2,000자 제한으로 잘려 완전한 정규식으로 검증할 수 없습니다.';
        } else {
          resolvedPattern = patSim.output;
        }
      }
    }

    const rawSample = String(sampleText ?? '');
    let effectiveSample = rawSample;
    let sampleSim = null;
    if (canParse && hasCbsSyntax(rawSample)) {
      const preSim = await this._simulateRisuChatBound(
        rawSample,
        { processRegex: false, role, multiPass: maxPasses > 1, maxPasses, ambiguousProxy },
        requestBinding,
        { abortOnChange }
      );
      if (preSim.targetChanged) {
        return {
          regexPreview: previewRegexApplication(regexEntry, sampleText, { resolvedPattern, patternUnavailable, patternUnavailableReason }),
          cbs: null,
          cbsSource: null,
          rawCbsInput: '',
          cbsProbe: preSim.cbsProbe || null,
          targetChanged: true,
        };
      }
      if (preSim.cbsProbe) cbsProbe = preSim.cbsProbe;
      if (preSim.ok) {
        if (preSim.truncated) anyTruncated = true;
        sampleSim = preSim;
        effectiveSample = preSim.output;
      }
    }

    const regexPreview = previewRegexApplication(regexEntry, effectiveSample, {
      resolvedPattern,
      patternUnavailable,
      patternUnavailableReason,
    });
    if (!regexPreview.ok || !canParse) {
      return { regexPreview, cbs: null, cbsSource: null, rawCbsInput: '', cbsProbe, targetChanged };
    }

    const withAccumulatedTrunc = (sim) => {
      if (!sim || !sim.ok) return sim;
      if (anyTruncated && !sim.truncated) {
        return { ...sim, truncated: true, stopReason: 'limit' };
      }
      return sim;
    };

    if (regexPreview.matched && regexPreview.after !== regexPreview.before && hasCbsSyntax(regexPreview.after)) {
      const postSim = await this._simulateRisuChatBound(
        regexPreview.after,
        { processRegex: false, role, multiPass: maxPasses > 1, maxPasses, ambiguousProxy },
        requestBinding,
        { abortOnChange }
      );
      if (postSim.targetChanged) {
        return { regexPreview, cbs: null, cbsSource: null, rawCbsInput: regexPreview.after, cbsProbe: postSim.cbsProbe || cbsProbe, targetChanged: true };
      }
      if (postSim.cbsProbe) cbsProbe = postSim.cbsProbe;
      return { regexPreview, cbs: withAccumulatedTrunc(postSim), cbsSource: 'regex_output', rawCbsInput: regexPreview.after, cbsProbe, targetChanged: false };
    }

    if (regexPreview.matched === false && hasCbsSyntax(regexEntry?.out)) {
      const rawOut = String(regexEntry.out);
      const outSim = await this._simulateRisuChatBound(
        rawOut,
        { processRegex: false, role, multiPass: false },
        requestBinding,
        { abortOnChange }
      );
      if (outSim.targetChanged) {
        return { regexPreview, cbs: null, cbsSource: null, rawCbsInput: rawOut, cbsProbe, targetChanged: true };
      }
      return { regexPreview, cbs: withAccumulatedTrunc(outSim), cbsSource: 'replacement_template', rawCbsInput: rawOut, cbsProbe, targetChanged: false };
    }

    if (sampleSim) {
      return { regexPreview, cbs: withAccumulatedTrunc(sampleSim), cbsSource: 'sample', rawCbsInput: rawSample, cbsProbe, targetChanged: false };
    }

    return { regexPreview, cbs: null, cbsSource: null, rawCbsInput: '', cbsProbe, targetChanged: false };
  }

  _checkExpectedChunkSource(exp, snap, target, label = '원문') {
    if (!exp || typeof exp !== 'object') return null;
    const before = String(snap?.content ?? '');
    if (exp.kindType === 'persona') {
      const livePid = snap?.entry?.id ? String(snap.entry.id) : null;
      if (exp.personaId) {
        if (livePid !== exp.personaId) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: '분할 개편 진행 중 페르소나 목록이 변경되어 덮어쓰기를 중단했습니다. 변경된 목록을 확인한 뒤 다시 요청해 주세요.',
            before,
            label: snap?.label,
            target: this._propagateTargetGuards(snap?.target, target),
          };
        }
      } else if (exp.pinnedPersona) {
        if (exp.pinnedPersona.exactUniqueAtCapture === false || !matchesPersonaEditIdentity(snap?.entry, exp.pinnedPersona.fingerprint)) {
          return {
            ok: false,
            code: 'TARGET_CHANGED',
            error: '분할 개편 진행 중 ID 없는 페르소나 목록이나 식별 정보가 변경되어 덮어쓰기를 중단했습니다. 변경된 목록을 확인한 뒤 다시 요청해 주세요.',
            before,
            label: snap?.label,
            target: this._propagateTargetGuards(snap?.target, target),
          };
        }
      } else if (livePid) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: '분할 개편 진행 중 페르소나 목록이 변경되어 덮어쓰기를 중단했습니다. 변경된 목록을 확인한 뒤 다시 요청해 주세요.',
          before,
          label: snap?.label,
          target: this._propagateTargetGuards(snap?.target, target),
        };
      }
    } else if (exp.sourceHostBinding && exp.sourceScope && exp.sourceScope !== 'none') {
      if (!this.doesHostBindingMatch(exp.sourceHostBinding, snap?.hostBinding, exp.sourceScope, { concreteExpected: true })) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `분할 개편 진행 중 ${label} 대상(캐릭터·채팅·모듈)의 순서나 식별자가 변경되어 덮어쓰기를 중단했습니다. 대상을 다시 확인한 뒤 요청해 주세요.`,
          before,
          label: snap?.label,
          target: this._propagateTargetGuards(snap?.target, target),
        };
      }
    }
    if (exp.sourceHash && hashTextExact(before) !== exp.sourceHash) {
      return {
        ok: false,
        code: 'TARGET_CHANGED',
        error: `분할 개편 진행 중 ${label} 원문이 직접 변경되어 덮어쓰기를 중단했습니다. 변경된 원문을 다시 확인한 뒤 요청해 주세요.`,
        before,
        label: snap?.label,
        target: this._propagateTargetGuards(snap?.target, target),
      };
    }
    return null;
  }

  _resolvePinnedPersonaIndex(personas, rawIdx, hostBinding, actionVerb = '적용') {
    const list = Array.isArray(personas) ? personas : [];
    const pinnedId = hostBinding?.personaId;
    if (pinnedId) {
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i] && String(list[i].id || '') === String(pinnedId)) hits.push(i);
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        throw targetChangedError(`동일한 ID의 페르소나가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. (중복 ${hits.length}건)`);
      }
      throw targetChangedError(`미리보기 이후 대상 페르소나가 삭제되거나 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
    }
    const pinnedPersona = hostBinding?.pinnedPersona;
    if (pinnedPersona && !pinnedPersona.id) {
      if (pinnedPersona.exactUniqueAtCapture === false) {
        throw targetChangedError(`미리보기 시점부터 동일한 ID 없는 페르소나가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.`);
      }
      const fpHits = [];
      for (let i = 0; i < list.length; i++) {
        if (matchesPersonaEditIdentity(list[i], pinnedPersona.fingerprint)) fpHits.push(i);
      }
      if (fpHits.length === 1) return fpHits[0];
      if (fpHits.length > 1) {
        throw targetChangedError(`동일한 ID 없는 페르소나가 여러 개 존재해 안전하게 특정할 수 없어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
      }
      throw targetChangedError(`미리보기 이후 ID 없는 대상 페르소나가 삭제되거나 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
    }
    if (hostBinding && Object.hasOwn(hostBinding, 'personaId') && hostBinding.personaId === null) {
      if (!list[rawIdx] || list[rawIdx].id) {
        throw targetChangedError(`미리보기 이후 페르소나 목록이 변경되어 ${actionVerb}을(를) 중단했습니다. 다시 요청해 주세요.`);
      }
    }
    return rawIdx;
  }

  _checkReplaceTargetGuard(beforeText, target, actionLabel, itemKeys = []) {
    if (this._hasVerifiedRewrite(itemKeys, target)) return null;
    if (typeof beforeText === 'string' && beforeText.length > 0 && target?.contentTruncated) {
      return (
        `현재 대상 원문(${beforeText.length.toLocaleString()}자)은 대용량 자동 목차/일부 구간 모드로 전문이 전달되지 않았습니다. ` +
        `뒷부분 유실을 막기 위해 ${actionLabel}은(는) 차단됩니다. 부분 편집(patch_text / edits)이나 대용량 계획형 파이프라인(risuhelper-plan)을 사용해 주세요.`
      );
    }
    return this._checkTruncationGuard(beforeText, actionLabel);
  }

  _itemOverwriteError(itemKeys, beforeText, target, actionLabel, { isDirectFocus = false } = {}) {
    const before = String(beforeText ?? '');
    if (before.length === 0) return null;
    if (this._hasVerifiedRewrite(itemKeys, target)) return null;

    const hasExplicitList = Array.isArray(target?.itemsShownFull);
    const shownInList = hasExplicitList && itemKeys.some(k => target.itemsShownFull.includes(k));
    const focusedFull = Boolean(isDirectFocus && !target?.contentTruncated && before.length <= this.maxContentChars);

    if (hasExplicitList) {
      if (!shownInList && !focusedFull) {
        return (
          `"${actionLabel}" 원문(${before.length.toLocaleString()}자)의 전문이 모델에 전달되지 않은 상태(요약 또는 일부 구간만 조회)라, ` +
          '뒷부분 유실을 막기 위해 전체 덮어쓰기를 차단했습니다. 부분 편집(edits)을 쓰거나, read_item으로 전문을 읽거나, ' +
          '대용량 전체 개편은 계획형 파이프라인(risuhelper-plan)을 사용해 주세요.'
        );
      }
    } else if (target?.contentTruncated) {
      return (
        `"${actionLabel}" 원문(${before.length.toLocaleString()}자)은 일부만 전달된 상태라 전체 덮어쓰기를 차단했습니다. ` +
        '부분 편집(edits) 또는 계획형 파이프라인(risuhelper-plan)을 사용해 주세요.'
      );
    } else if (!focusedFull && before.length > UNSHOWN_DIRECT_GUARD_CHARS) {
      return (
        `"${actionLabel}" 원문(${before.length.toLocaleString()}자)의 전문 확인 기록 없이 전체 덮어쓰기를 시도해 차단했습니다. ` +
        '부분 편집(edits)을 쓰거나, read_item으로 전문을 확인한 뒤 제안해 주세요.'
      );
    }
    return this._checkTruncationGuard(before, actionLabel);
  }

  _keysForTextTarget(target, hostBinding = null) {
    const kind = target?.targetKind;
    const charIndex = hostBinding?.charIndex ?? target?.targetCharIndex;
    const chatIndex = hostBinding?.chatIndex ?? target?.targetChatIndex;
    const crossCharacter = Boolean(hostBinding?.crossCharacter);
    const crossChat = Boolean(hostBinding?.crossChat);
    if (kind === 'char_field' && target.fieldKey) {
      return this._candidateItemKeys('char_field', { field: target.fieldKey, charIndex, crossCharacter });
    }
    if (kind === 'chat_note') {
      return this._candidateItemKeys('authorNote', { charIndex, chatIndex, crossCharacter, crossChat });
    }
    if (kind === 'char_alt_greeting' && Number.isInteger(target.greetingIndex)) {
      return this._candidateItemKeys('greeting', { greetingIndex: target.greetingIndex, charIndex, crossCharacter });
    }
    if (kind === 'char_lorebook' && Number.isInteger(target.loreIndex)) {
      const orig = hostBinding?.pinnedLore?.originalIndex;
      const idx = Number.isInteger(orig) ? orig : target.loreIndex;
      return this._candidateItemKeys('lorebook', { scope: 'character', loreIndex: idx, charIndex, crossCharacter });
    }
    if (kind === 'chat_lorebook' && Number.isInteger(target.loreIndex)) {
      const orig = hostBinding?.pinnedLore?.originalIndex;
      const idx = Number.isInteger(orig) ? orig : target.loreIndex;
      return this._candidateItemKeys('lorebook', { scope: 'chat', loreIndex: idx, charIndex, chatIndex, crossCharacter, crossChat });
    }
    if (kind === 'module_lorebook' && Number.isInteger(target.loreIndex)) {
      const orig = hostBinding?.pinnedLore?.originalIndex;
      const origMod = hostBinding?.pinnedLore?.originalModuleIndex;
      const idx = Number.isInteger(orig) ? orig : target.loreIndex;
      const modIdx = Number.isInteger(origMod) ? origMod : target.moduleIndex;
      return this._candidateItemKeys('lorebook', { scope: 'module', moduleIndex: modIdx, loreIndex: idx });
    }
    if (kind === 'char_lua') {
      return this._candidateItemKeys('lua', { scope: 'character', charIndex, crossCharacter });
    }
    if (kind === 'module_lua') {
      return this._candidateItemKeys('lua', { scope: 'module', moduleIndex: target.moduleIndex });
    }
    if (kind === 'char_regex' && Number.isInteger(target.regexIndex)) {
      return this._candidateItemKeys('regex', { scope: 'character', regexIndex: target.regexIndex, charIndex, crossCharacter });
    }
    if (kind === 'module_regex' && Number.isInteger(target.regexIndex)) {
      return this._candidateItemKeys('regex', { scope: 'module', moduleIndex: target.moduleIndex, regexIndex: target.regexIndex });
    }
    if (kind === 'persona' && Number.isInteger(target.personaIndex)) {
      return this._candidateItemKeys('persona', { personaIndex: target.personaIndex });
    }
    if (kind === 'plugin_v3' && target.pluginName) {
      return [buildPluginUnlockKey(target.pluginName, hostBinding?.pluginScriptHash || hostBinding?.beforeScriptHash || '')];
    }
    return [];
  }

  _loreScopeOf(proposal, target) {
    return proposal?.scope || target?.loreScope ||
      (target?.targetKind?.startsWith('module_') ? 'module' : target?.targetKind === 'chat_lorebook' ? 'chat' : 'character');
  }

  /** Returns the scope's list for `kind` ('lore' | 'regex'), creating it on the clone if missing. */
  _scopeList(opened, kind) {
    const key = opened.listKeys[kind];
    if (!Array.isArray(opened.root[key])) opened.root[key] = [];
    return opened.root[key];
  }

  async _applyCreateLorebook(proposal, target, options = {}) {
    const opened = await this._openScope(this._loreScopeOf(proposal, target), proposal, target, options);
    const list = this._scopeList(opened, 'lore');

    let folderRes;
    if (options.hostBinding?.pinnedFolderKey !== undefined) {
      const pinnedKey = options.hostBinding.pinnedFolderKey;
      if (pinnedKey === '') {
        folderRes = resolveLorebookFolderProposal(
          list,
          { ...proposal, folder: '', folderIndex: undefined, folderName: undefined },
          null
        );
      } else {
        const folderMatches = list.filter(e => e && e.mode === 'folder' && e.key === pinnedKey);
        if (folderMatches.length === 0) {
          throw targetChangedError('미리보기에서 지정한 대상 폴더가 삭제되었거나 변경되어 생성할 수 없습니다. 다시 요청해 주세요.');
        }
        if (folderMatches.length > 1) {
          throw targetChangedError('동일한 키를 가진 대상 폴더가 중복되어 생성할 수 없습니다. 다시 요청해 주세요.');
        }
        folderRes = resolveLorebookFolderProposal(
          list,
          { ...proposal, folder: pinnedKey, folderIndex: undefined, folderName: undefined },
          null
        );
      }
    } else {
      folderRes = resolveLorebookFolderProposal(list, proposal, null);
    }
    if (!folderRes.ok) throw new Error(folderRes.error);
    const entry = normalizeLorebookEntry(
      folderRes.resolvedFolder !== undefined ? { ...proposal, folder: folderRes.resolvedFolder } : proposal
    );
    list.push(entry);

    const loreListKey = opened.listKeys.lore;
    const expectedFolderKey = folderRes.resolvedFolder || '';
    const undoId = await opened.commit(`${opened.name} 로어북 생성 (${entry.comment})`, expectedFolderKey
      ? {
          verifyLive: (liveRoot) => {
            const liveList = Array.isArray(liveRoot?.[loreListKey]) ? liveRoot[loreListKey] : [];
            const liveFolderMatches = liveList.filter(e => e && e.mode === 'folder' && e.key === expectedFolderKey);
            if (liveFolderMatches.length !== 1) {
              throw targetChangedError('저장 직전 지정한 대상 로어북 폴더가 삭제되었거나 중복·변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
            }
          },
        }
      : {});
    return { ok: true, undoId, summary: `${opened.name}에 새 로어북 "${entry.comment}"을(를) 추가했습니다.` };
  }

  async _applyUpdateLorebook(proposal, target, options = {}) {
    const loreIndex = Number.isInteger(proposal.loreIndex) ? proposal.loreIndex : target.loreIndex;
    if (!Number.isInteger(loreIndex) || loreIndex < 0) {
      throw new Error('수정할 로어북 인덱스(loreIndex)가 필요합니다.');
    }
    const fieldKey = proposal.fieldKey || 'content';
    assertAllowedFieldKey('char_lorebook', fieldKey);

    const opened = await this._openScope(this._loreScopeOf(proposal, target), proposal, target, options);
    const list = this._scopeList(opened, 'lore');
    const resolvedLore = resolvePinnedLoreIndex(
      list,
      loreIndex,
      options.hostBinding?.pinnedLore || null,
      { actionVerb: '수정' }
    );
    if (!resolvedLore.ok) throw new Error(resolvedLore.error);
    const resolvedIndex = resolvedLore.index;
    const existing = list[resolvedIndex];
    if (!existing) throw new Error(`${opened.name} 로어북 #${resolvedIndex + 1}을(를) 찾을 수 없습니다.`);

    if (options.hostBinding?.beforeFields) {
      assertBeforeFieldsUnchanged(
        existing,
        options.hostBinding.beforeFields,
        `${opened.name} 로어북 #${resolvedIndex + 1}`,
        { canonicalizer: canonicalLoreFieldValue }
      );
    }

    const targetKind = opened.scope === 'chat' ? 'chat_lorebook' : opened.scope === 'module' ? 'module_lorebook' : 'char_lorebook';
    const guardLoreIndex = options.hostBinding?.pinnedLore && Number.isInteger(options.hostBinding.pinnedLore.originalIndex)
      ? options.hostBinding.pinnedLore.originalIndex
      : resolvedIndex;
    const guardModuleIndex = options.hostBinding?.pinnedLore && Number.isInteger(options.hostBinding.pinnedLore.originalModuleIndex)
      ? options.hostBinding.pinnedLore.originalModuleIndex
      : opened.moduleIndex;
    const rawIndexLoreKeys = this._candidateItemKeys('lorebook', {
      scope: opened.scope,
      loreIndex: guardLoreIndex,
      moduleIndex: guardModuleIndex,
      charIndex: opened.charIndex,
      chatIndex: opened.chatIndex,
      crossCharacter: opened.crossCharacter,
      crossChat: opened.crossChat,
    });
    const applyOwnerBinding = {
      charIndex: opened.charIndex,
      charId: opened.scope === 'module' ? null : (opened.char?.chaId ?? opened.char?.id ?? null),
      chatIndex: opened.chatIndex,
      chatId: opened.scope === 'chat' ? (opened.chat?.id ?? null) : null,
      moduleIndex: opened.moduleIndex,
      moduleId: opened.scope === 'module' ? (opened.root?.id ?? null) : null,
    };
    const liveEntryUnlockKey = buildLoreEntryUnlockKey(opened.scope, applyOwnerBinding, existing, String(existing.content ?? ''));
    const shownList = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
    const hasAnyEntryBoundKey = shownList.some(k => typeof k === 'string' && k.startsWith('lorebook-entry:'));
    const strictEntryBoundLore = Boolean(
      hasAnyEntryBoundKey ||
      target?.strictEntryBoundLore ||
      target?.requestBinding
    );
    const loreKeys = strictEntryBoundLore
      ? [liveEntryUnlockKey]
      : [...rawIndexLoreKeys, liveEntryUnlockKey];
    const focus = target?.directFocus || target;
    const focusedFieldKey = focus.fieldKey || 'content';
    const focusPinnedLore = focus.pinnedLore && focus.pinnedLoreKind === targetKind ? focus.pinnedLore : null;
    const focusOwnerMatches = () => {
      if (opened.scope === 'module') {
        if (focus.moduleId && opened.root?.id) return focus.moduleId === opened.root.id;
        return focus.moduleIndex === guardModuleIndex;
      }
      const liveCharId = opened.char?.chaId ?? opened.char?.id ?? opened.root?.chaId ?? opened.root?.id ?? null;
      if (focus.charId && liveCharId && focus.charId !== liveCharId) return false;
      if (opened.scope === 'chat' && focus.chatId && opened.chat?.id && focus.chatId !== opened.chat.id) return false;
      return true;
    };
    const isDirectFocusEntry = focus.targetKind === targetKind &&
      !opened.crossCharacter &&
      !opened.crossChat &&
      focusOwnerMatches() &&
      (focusPinnedLore
        ? matchesPinnedLoreEntry(existing, focusPinnedLore)
        : focus.loreIndex === guardLoreIndex);
    const isDirectFocusFor = (fk) => isDirectFocusEntry && focusedFieldKey === fk;
    if (!proposal.edits && (proposal[fieldKey] !== undefined || (fieldKey === 'content' && proposal.content !== undefined))) {
      const truncErr = this._itemOverwriteError(loreKeys, String(existing[fieldKey] ?? ''), target, '로어북 전체 덮어쓰기', {
        isDirectFocus: isDirectFocusFor(fieldKey),
      });
      if (truncErr) throw new Error(truncErr);
    }
    if (fieldKey !== 'content' && proposal.content !== undefined) {
      const truncErr = this._itemOverwriteError(loreKeys, String(existing.content ?? ''), target, '로어북 전체 덮어쓰기', {
        isDirectFocus: isDirectFocusFor('content'),
      });
      if (truncErr) throw new Error(truncErr);
    }
    const nextMode = proposal.mode && ['normal', 'constant', 'multiple', 'child', 'folder'].includes(proposal.mode)
      ? proposal.mode
      : String(existing.mode || 'normal');
    if (nextMode === 'folder' && String(existing.content ?? '').length > 0) {
      const truncErr = this._itemOverwriteError(loreKeys, String(existing.content ?? ''), target, '폴더 변환에 따른 로어북 본문 삭제', {
        isDirectFocus: isDirectFocusFor('content'),
      });
      if (truncErr) throw new Error(truncErr);
    }
    let folderRes;
    if (options.hostBinding?.pinnedFolderKey !== undefined) {
      const pinnedKey = options.hostBinding.pinnedFolderKey;
      if (pinnedKey === '') {
        folderRes = resolveLorebookFolderProposal(
          list,
          { ...proposal, folder: '', folderIndex: undefined, folderName: undefined },
          existing
        );
      } else {
        const folderMatches = list.filter(e => e && e.mode === 'folder' && e.key === pinnedKey);
        if (folderMatches.length === 0) {
          throw new Error('미리보기에서 지정한 대상 폴더가 삭제되었거나 변경되어 수정할 수 없습니다. 다시 요청해 주세요.');
        }
        if (folderMatches.length > 1) {
          throw new Error('동일한 키를 가진 대상 폴더가 중복되어 수정할 수 없습니다. 다시 요청해 주세요.');
        }
        folderRes = resolveLorebookFolderProposal(
          list,
          { ...proposal, folder: pinnedKey, folderIndex: undefined, folderName: undefined },
          existing
        );
      }
    } else {
      folderRes = resolveLorebookFolderProposal(list, proposal, existing);
    }
    if (!folderRes.ok) throw new Error(folderRes.error);
    const next = normalizeLorebookEntry(
      folderRes.resolvedFolder !== undefined ? { ...proposal, folder: folderRes.resolvedFolder } : proposal,
      existing
    );
    if (next.mode === 'folder' && proposal.mode !== 'folder') {
      const implicitWipe =
        (String(existing.content ?? '') !== '' && next.content === '') ||
        (String(existing.secondkey ?? '') !== '' && next.secondkey === '');
      if (implicitWipe) {
        throw new Error(
          `대상 로어북 #${resolvedIndex + 1}이(가) 폴더 상태여서 정규화 시 기존 본문/보조키가 삭제되므로 수정할 수 없습니다. 다시 요청해 주세요.`
        );
      }
    }
    if (proposal.edits) {
      const nextStr = applyTextEdits(String(existing[fieldKey] ?? ''), proposal.edits, '로어북');
      if (fieldKey === 'insertorder') {
        const num = Number(nextStr.trim());
        if (!Number.isFinite(num)) throw new Error('배치 순서(insertorder)는 유한한 숫자여야 합니다.');
        next[fieldKey] = num;
      } else {
        next[fieldKey] = nextStr;
      }
    }
    list[resolvedIndex] = next;

    const loreListKey = opened.listKeys.lore;
    const origLoreMode = String(existing.mode || 'normal');
    const expectedFolderKey = folderRes.resolvedFolder || '';
    const undoId = await opened.commit(`${opened.name} 로어북 #${resolvedIndex + 1} 수정`, {
      verifyLive: (liveRoot) => {
        const liveList = Array.isArray(liveRoot?.[loreListKey]) ? liveRoot[loreListKey] : [];
        const liveRes = resolvePinnedLoreIndex(
          liveList,
          loreIndex,
          options.hostBinding?.pinnedLore || null,
          { actionVerb: '수정' }
        );
        if (!liveRes.ok) throw new Error(liveRes.error);
        if (liveRes.index !== resolvedIndex) {
          throw targetChangedError('저장 직전 대상 로어북 위치가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
        const liveEntry = liveList[resolvedIndex];
        if (String(liveEntry?.mode || 'normal') !== origLoreMode) {
          throw targetChangedError('저장 직전 대상 로어북의 모드(mode)가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
        }
        if (options.hostBinding?.beforeFields) {
          assertBeforeFieldsUnchanged(
            liveEntry,
            options.hostBinding.beforeFields,
            `${opened.name} 로어북 #${resolvedIndex + 1}`,
            { canonicalizer: canonicalLoreFieldValue }
          );
        }
        if (expectedFolderKey) {
          const liveFolderMatches = liveList.filter(e => e && e.mode === 'folder' && e.key === expectedFolderKey);
          if (liveFolderMatches.length !== 1) {
            throw targetChangedError('저장 직전 지정한 대상 로어북 폴더가 삭제되었거나 중복·변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
          }
        }
      },
    });
    const _moduleSyncMeta = opened.scope === 'module'
      ? {
          targetKind: 'module_lorebook',
          resolvedIndex,
          originalIndex: Number.isInteger(options.hostBinding?.pinnedLore?.originalIndex)
            ? options.hostBinding.pinnedLore.originalIndex
            : loreIndex,
          committedPin: buildPinnedLoreIdentity(next, resolvedIndex, list),
        }
      : null;
    return {
      ok: true,
      undoId,
      summary: `${opened.name} 로어북 #${resolvedIndex + 1}을(를) 수정했습니다.`,
      ...(_moduleSyncMeta ? { _moduleSyncMeta } : {}),
    };
  }

  async _applyOrganizeLorebook(proposal, target, options = {}) {
    const opened = await this._openScope(this._loreScopeOf(proposal, target), proposal, target, options);
    const list = this._scopeList(opened, 'lore');

    const plan = planOrganizeLorebook(list, proposal);
    if (!plan.ok) throw new Error(plan.error);

    let createdFolder = null;
    let targetFolderKey = plan.folderKey;
    if (plan.willCreateFolder) {
      createdFolder = normalizeLorebookEntry({ mode: 'folder', comment: plan.newFolderName, key: '' });
      list.push(createdFolder);
      targetFolderKey = createdFolder.key;
    }
    for (const idx of plan.movableIndices) {
      if (plan.isRoot) delete list[idx].folder;
      else list[idx].folder = targetFolderKey;
    }

    const count = plan.movableIndices.length;
    const undoId = await opened.commit(`${opened.name} 로어북 폴더 정리 (${count}개)`);
    let summary;
    if (plan.isRoot) summary = `${opened.name} 로어북 ${count}개를 최상위 목록으로 이동했습니다.`;
    else if (createdFolder) summary = `${opened.name}에 새 폴더 "${createdFolder.comment}"을(를) 만들고 로어북 ${count}개를 이동했습니다.`;
    else summary = `${opened.name} 로어북 ${count}개를 "${plan.folderLabel}" 폴더로 이동했습니다.`;
    return { ok: true, undoId, folderKey: targetFolderKey, movedCount: count, createdFolder: Boolean(createdFolder), summary };
  }

  /**
   * Rescues orphaned lorebook entries whose `folder` property points to a nonexistent folder key
   * by clearing `entry.folder` (moving them back to root) in one write with a single undo entry.
   */
  async recoverOrphanedLorebooks(target = {}, options = {}) {
    const opened = await this._openScope(this._loreScopeOf({}, target), {}, target, options, '복구');
    const list = this._scopeList(opened, 'lore');
    const orphaned = findOrphanedLorebooks(list);
    if (orphaned.length === 0) {
      return { ok: true, recoveredCount: 0, undoId: null, summary: `복구할 숨겨진 ${opened.name} 로어북이 없습니다.` };
    }
    for (const idx of orphaned) delete list[idx].folder;
    const undoId = await opened.commit(`${opened.name} 숨겨진 로어북 ${orphaned.length}개 복구`);
    return {
      ok: true,
      recoveredCount: orphaned.length,
      undoId,
      summary: `${opened.name}의 숨겨진 로어북 ${orphaned.length}개를 최상위 목록으로 복구했습니다.`,
    };
  }

  async _applyUpdateLua(proposal, target, options = {}) {
    const scope = proposal.scope || (target.targetKind === 'module_lua' ? 'module' : 'character');
    const opened = await this._openScope(scope, proposal, target, options);
    const triggerKey = opened.listKeys.trigger;

    const luaInfo = extractLuaFromTriggers(opened.root[triggerKey]);
    if (luaInfo.hasOtherTriggers && options.requireDestructiveConfirm && !options.destructiveConfirmed) {
      throw new Error('기존 V1/V2 트리거 삭제 확인 체크가 필요합니다.');
    }
    if (!proposal.edits && options.hostBinding?.beforeFields) {
      const expectedTok = options.hostBinding.beforeFields.code ?? options.hostBinding.beforeFields.content;
      if (expectedTok !== undefined && snapshotFieldToken(String(luaInfo.code ?? '')) !== expectedTok) {
        throw new Error(
          `미리보기 이후 사용자가 "${opened.name} Lua" 내용을 직접 수정해 덮어쓰기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`
        );
      }
    }
    if (!proposal.edits) {
      const targetKind = opened.scope === 'module' ? 'module_lua' : 'char_lua';
      const rawLuaKeys = this._candidateItemKeys('lua', {
        scope: opened.scope,
        moduleIndex: opened.moduleIndex,
        charIndex: opened.charIndex,
        crossCharacter: opened.crossCharacter,
      });
      const liveBoundLuaKey = buildContentBoundUnlockKey('lua', {
        scope: opened.scope,
        charId: opened.scope === 'module' ? null : (opened.char?.chaId ?? opened.char?.id ?? null),
        charIndex: opened.charIndex,
        moduleId: opened.scope === 'module' ? (opened.root?.id ?? null) : null,
        moduleIndex: opened.moduleIndex,
      }, luaInfo.code);
      const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
      const strictBound = Boolean(
        target?.strictEntryBoundLore ||
        target?.requestBinding ||
        shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
      );
      const luaKeys = strictBound ? [liveBoundLuaKey] : [...rawLuaKeys, liveBoundLuaKey];
      const focus = target?.directFocus || target;
      const isDirectFocus = !strictBound &&
        focus.targetKind === targetKind &&
        !opened.crossCharacter &&
        (opened.scope !== 'module' || focus.moduleIndex === opened.moduleIndex);
      const truncErr = this._itemOverwriteError(luaKeys, luaInfo.code, target, `${opened.name} Lua 전체 교체`, { isDirectFocus });
      if (truncErr) throw new Error(truncErr);
    }
    const nextCode = proposal.edits
      ? applyTextEdits(luaInfo.code, proposal.edits, `${opened.name} Lua`)
      : String(proposal.code ?? proposal.content ?? '');
    opened.root[triggerKey] = buildLuaTriggers(nextCode);

    const ownerName = opened.scope === 'module' ? opened.name : `캐릭터 "${opened.root.name}"`;
    const undoId = await opened.commit(`${opened.name} Lua 수정`);
    return { ok: true, undoId, summary: `${ownerName} Lua 트리거 스크립트를 저장했습니다.` };
  }

  async _applyUpsertRegex(proposal, target, options = {}) {
    const scope = proposal.scope || (target.targetKind === 'module_regex' ? 'module' : 'character');
    const rawIdx = Number.isInteger(proposal.regexIndex) ? proposal.regexIndex : null;
    const opened = await this._openScope(scope, proposal, target, options);
    const list = this._scopeList(opened, 'regex');

    const pinnedRegex = options?.hostBinding?.pinnedRegex || null;
    let idx = rawIdx;
    if (rawIdx !== null && pinnedRegex) {
      const resolvedPin = resolvePinnedRegexIndex(list, rawIdx, pinnedRegex, { actionVerb: '적용' });
      if (!resolvedPin.ok) throw targetChangedError(resolvedPin.error);
      idx = resolvedPin.index;
    }

    const isUpdate = idx !== null && Boolean(list[idx]);
    if (isUpdate) {
      const existing = list[idx];
      if (options?.hostBinding?.beforeFields) {
        assertBeforeFieldsUnchanged(
          existing,
          options.hostBinding.beforeFields,
          `${opened.name} 정규식 #${idx + 1}`,
          {
            canonicalizer: (holder, k) => (
              k === 'ableFlag'
                ? Boolean(holder?.[k])
                : k === 'type'
                  ? String(holder?.[k] || 'editdisplay')
                  : String(holder?.[k] ?? '')
            ),
          }
        );
      }
      const beforeOut = String(existing.out ?? '');
      const nextEntry = normalizeRegexEntry(proposal, existing);
      const flagCheck = previewRegexApplication(nextEntry, '');
      if (!flagCheck.ok) throw new Error(flagCheck.error);
      if (beforeOut.length > 0 && proposal.out !== undefined && String(nextEntry.out ?? '') !== beforeOut) {
        const targetKind = opened.scope === 'module' ? 'module_regex' : 'char_regex';
        const rawRegexKeys = this._candidateItemKeys('regex', {
          scope: opened.scope,
          regexIndex: rawIdx,
          moduleIndex: opened.moduleIndex,
          charIndex: opened.charIndex,
          crossCharacter: opened.crossCharacter,
        });
        const boundRegexOpts = {
          scope: opened.scope,
          charId: opened.scope === 'module' ? null : (opened.char?.chaId ?? opened.char?.id ?? null),
          charIndex: opened.charIndex,
          moduleId: opened.scope === 'module' ? (opened.root?.id ?? null) : null,
          moduleIndex: opened.moduleIndex,
          entry: existing,
        };
        const liveBoundRegexKeys = [...new Set([
          buildContentBoundUnlockKey('regex', { ...boundRegexOpts, regexIndex: idx }, beforeOut),
          ...(Number.isInteger(rawIdx) && rawIdx !== idx
            ? [buildContentBoundUnlockKey('regex', { ...boundRegexOpts, regexIndex: rawIdx }, beforeOut)]
            : []),
          ...(Number.isInteger(pinnedRegex?.originalIndex) && pinnedRegex.originalIndex !== idx
            ? [buildContentBoundUnlockKey('regex', { ...boundRegexOpts, regexIndex: pinnedRegex.originalIndex }, beforeOut)]
            : []),
        ].filter(Boolean))];
        const shownItems = Array.isArray(target?.itemsShownFull) ? target.itemsShownFull : [];
        const strictBound = Boolean(
          target?.strictEntryBoundLore ||
          target?.requestBinding ||
          shownItems.some(k => typeof k === 'string' && k.startsWith('bound:'))
        );
        const regexKeys = strictBound ? liveBoundRegexKeys : [...rawRegexKeys, ...liveBoundRegexKeys];
        const focus = target?.directFocus || target;
        const isDirectFocus = !strictBound &&
          focus.targetKind === targetKind &&
          (focus.regexIndex === undefined || focus.regexIndex === idx) &&
          !opened.crossCharacter &&
          (opened.scope !== 'module' || focus.moduleIndex === opened.moduleIndex);
        const truncErr = this._itemOverwriteError(regexKeys, beforeOut, target, '정규식 출력(out) 전체 덮어쓰기', { isDirectFocus });
        if (truncErr) throw new Error(truncErr);
      }
      list[idx] = nextEntry;
    } else {
      const nextEntry = normalizeRegexEntry(proposal);
      const flagCheck = previewRegexApplication(nextEntry, '');
      if (!flagCheck.ok) throw new Error(flagCheck.error);
      list.push(nextEntry);
    }

    const regexListKey = opened.listKeys.regex;
    const effectiveRegexPin = isUpdate
      ? (pinnedRegex || buildPinnedRegexIdentity(opened.char?.[regexListKey]?.[idx] ?? null, idx, opened.char?.[regexListKey] ?? []))
      : null;
    const undoId = await opened.commit(`${opened.name} 정규식 저장 (${proposal.comment || 'Regex'})`, isUpdate
      ? {
          verifyLive: (liveRoot) => {
            const liveList = Array.isArray(liveRoot?.[regexListKey]) ? liveRoot[regexListKey] : [];
            const livePinRes = resolvePinnedRegexIndex(liveList, rawIdx, effectiveRegexPin, { actionVerb: '저장' });
            if (!livePinRes.ok) throw targetChangedError(livePinRes.error);
            if (livePinRes.index !== idx) {
              throw targetChangedError('저장 직전 대상 정규식 위치가 변경되어 저장을 중단했습니다. 다시 시도해 주세요.');
            }
            if (options?.hostBinding?.beforeFields) {
              assertBeforeFieldsUnchanged(
                liveList[idx],
                options.hostBinding.beforeFields,
                `${opened.name} 정규식 #${idx + 1}`,
                {
                  canonicalizer: (holder, k) => (
                    k === 'ableFlag'
                      ? Boolean(holder?.[k])
                      : k === 'type'
                        ? String(holder?.[k] || 'editdisplay')
                        : String(holder?.[k] ?? '')
                  ),
                }
              );
            }
          },
        }
      : {});
    const _moduleSyncMeta = opened.scope === 'module'
      ? {
          targetKind: 'module_regex',
          isUpdate,
          resolvedIndex: isUpdate ? idx : list.length - 1,
          originalIndex: isUpdate
            ? (Number.isInteger(pinnedRegex?.originalIndex) ? pinnedRegex.originalIndex : rawIdx)
            : null,
          committedPin: isUpdate ? buildPinnedRegexIdentity(list[idx], idx, list) : null,
        }
      : null;
    return {
      ok: true,
      undoId,
      summary: `${opened.name} 정규식 "${proposal.comment || 'New Regex'}"을(를) 저장했습니다.`,
      ...(_moduleSyncMeta ? { _moduleSyncMeta } : {}),
    };
  }

  /**
   * Binds a persona to the active chat. The chat change is appended to the undo record `appendTo`
   * so persona + binding are undone together. Returns { ok, skipped } when target chat switched.
   */
  async _bindPersonaToActiveChat(personaId, appendTo, chatBinding = null) {
    try {
      const { chat, char, charIndex, chatIndex } = chatBinding
        ? await this._requireSameActiveChat(chatBinding, '페르소나 채팅 바인딩')
        : await this.readActiveChat();
      if (!chat) return { ok: false, skipped: false, bindError: '' };
      const nextChat = clone(chat);
      nextChat.bindedPersona = personaId;
      await this._commitChat(chat, charIndex, chatIndex, nextChat, '', { char, appendTo });
      return { ok: true, skipped: false, bindError: '' };
    } catch (err) {
      if (err?.code === 'TARGET_CHANGED') return { ok: false, skipped: true, bindError: '' };
      return { ok: false, skipped: false, bindError: err?.message || String(err) };
    }
  }

  async _applyCreatePersona(proposal, options) {
    const { personas, permissionDenied } = await this.readPersonas();
    if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
    const shouldBind = Boolean(options?.bindToCurrentChat ?? proposal.bindToCurrentChat);
    const chatBind = shouldBind
      ? (options?.hostBinding?.chatBinding || await this.captureActiveRequestBinding())
      : null;
    const nextPersonas = clone(personas);
    const newPersona = {
      name: String(proposal.name || 'New Persona'),
      personaPrompt: String(proposal.personaPrompt ?? proposal.content ?? ''),
      icon: String(proposal.icon || ''),
      note: String(proposal.note || ''),
      largePortrait: Boolean(proposal.largePortrait),
      id: makeUuid(),
    };
    nextPersonas.push(newPersona);
    const undoId = await this._commitDb({ personas }, { personas: nextPersonas }, `새 페르소나 생성 (${newPersona.name})`);

    let bindRes = { ok: false, skipped: false, bindError: '' };
    if (shouldBind) {
      bindRes = await this._bindPersonaToActiveChat(newPersona.id, undoId, chatBind);
    }

    return {
      ok: true,
      undoId,
      personaId: newPersona.id,
      ...(bindRes.skipped ? { chatBindSkipped: true } : {}),
      ...(bindRes.bindError ? { chatBindFailed: true, chatBindError: bindRes.bindError } : {}),
      summary: shouldBind && bindRes.ok
        ? `새 페르소나 "${newPersona.name}"을(를) 만들고 현재 채팅에 바인딩했습니다.`
        : bindRes.skipped
          ? `새 페르소나 "${newPersona.name}"은(는) 생성했지만, 적용 중 다른 채팅으로 전환되어 채팅 바인딩은 건너뛰었습니다.`
          : bindRes.bindError
            ? `새 페르소나 "${newPersona.name}"은(는) 생성했지만, 채팅 바인딩 저장에 실패했습니다 (${bindRes.bindError}).`
            : `새 페르소나 "${newPersona.name}"을(를) 생성했습니다. 페르소나 설정에서 선택해 사용할 수 있습니다.`,
    };
  }

  async _applyUpdatePersona(proposal, target, options) {
    if (isAmbiguousPersonaTarget(proposal, target)) {
      throw new Error(AMBIGUOUS_PERSONA_ERROR);
    }
    const { personas, selectedPersona, permissionDenied } = await this.readPersonas();
    if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
    const rawIdx = Number.isInteger(proposal.personaIndex)
      ? proposal.personaIndex
      : (Number.isInteger(target.personaIndex) ? target.personaIndex : selectedPersona);
    const idx = this._resolvePinnedPersonaIndex(personas, rawIdx, options?.hostBinding || null, '적용');
    if (!personas[idx]) throw new Error(`페르소나 #${idx + 1}을(를) 찾을 수 없습니다.`);

    const curOrig = personas[idx];
    const plan = this._planPersonaUpdate(proposal, curOrig);
    if (!plan.ok) throw new Error(plan.error);

    if (options.hostBinding?.beforeFields) {
      const filteredBefore = Object.fromEntries(
        Object.entries(options.hostBinding.beforeFields).filter(([k]) => !plan.patchedFields.has(k))
      );
      assertBeforeFieldsUnchanged(
        curOrig,
        filteredBefore,
        `페르소나 "${curOrig.name || `#${idx + 1}`}"`,
        {
          canonicalizer: (holder, k) => (
            k === 'largePortrait' ? Boolean(holder?.[k]) : String(holder?.[k] ?? '')
          ),
        }
      );
    }

    const guardIdx = Number.isInteger(options?.hostBinding?.personaIndex) ? options.hostBinding.personaIndex : idx;
    const personaGuardErr = this._personaFieldsOverwriteError(proposal, curOrig, idx, target, { guardIdx, plan });
    if (personaGuardErr) throw new Error(personaGuardErr);

    const shouldBind = Boolean(options?.bindToCurrentChat ?? proposal.bindToCurrentChat);
    const chatBind = shouldBind
      ? (options?.hostBinding?.chatBinding || await this.captureActiveRequestBinding())
      : null;

    const nextPersonas = clone(personas);
    const cur = clone(plan.nextEntry);
    if (!cur.id) cur.id = makeUuid();
    nextPersonas[idx] = cur;

    const undoId = await this._commitDb({ personas }, { personas: nextPersonas }, `페르소나 수정 (${cur.name})`);

    let bindRes = { ok: false, skipped: false, bindError: '' };
    if (shouldBind) {
      bindRes = await this._bindPersonaToActiveChat(cur.id, undoId, chatBind);
    }

    return {
      ok: true,
      undoId,
      ...(bindRes.skipped ? { chatBindSkipped: true } : {}),
      ...(bindRes.bindError ? { chatBindFailed: true, chatBindError: bindRes.bindError } : {}),
      summary: shouldBind && bindRes.ok
        ? `페르소나 "${cur.name}"을(를) 수정하고 현재 채팅에 바인딩했습니다.`
        : bindRes.skipped
          ? `페르소나 "${cur.name}"은(는) 수정했지만, 적용 중 다른 채팅으로 전환되어 채팅 바인딩은 건너뛰었습니다.`
          : bindRes.bindError
            ? `페르소나 "${cur.name}"은(는) 수정했지만, 채팅 바인딩 저장에 실패했습니다 (${bindRes.bindError}).`
            : `페르소나 "${cur.name}"을(를) 수정했습니다.`,
    };
  }

  async _applyUpdateConfig(proposal, options = {}) {
    const changes = proposal.changes || {};
    const keys = Object.keys(changes);
    if (keys.length === 0) throw new Error('변경할 설정 항목이 없습니다.');

    const cfg = await this.readAllowedConfig();
    if (!cfg) throw new Error(DB_PERMISSION_ERROR);

    if (options.hostBinding?.beforeFields) {
      for (const k of keys) {
        const expectedTok = options.hostBinding.beforeFields[k];
        if (expectedTok !== undefined && snapshotFieldToken(String(cfg[k] ?? '')) !== expectedTok) {
          throw new Error(
            `미리보기 이후 사용자가 "설정(${k})" 내용을 직접 수정해 덮어쓰기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`
          );
        }
      }
    }

    const keyTransforms = options._keyTransforms || null;
    const prev = {};
    const next = {};
    for (const k of keys) {
      if (!ALLOWED_CONFIG_KEYS.includes(k)) {
        throw new Error(`허용되지 않는 설정 키입니다: ${k}`);
      }
      const expectedType = CONFIG_KEY_TYPES[k];
      const val = keyTransforms && typeof keyTransforms[k] === 'function'
        ? keyTransforms[k](cfg[k])
        : changes[k];
      if (expectedType === 'array') {
        if (!Array.isArray(val)) throw new Error(`${k}는 배열이어야 합니다.`);
      } else if (expectedType === 'number') {
        if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error(`${k}는 유한한 숫자여야 합니다.`);
      } else if (expectedType === 'boolean') {
        if (typeof val !== 'boolean') throw new Error(`${k}는 boolean이어야 합니다.`);
      } else if (expectedType === 'string') {
        if (typeof val !== 'string') throw new Error(`${k}는 문자열이어야 합니다.`);
      } else if (expectedType === 'object') {
        if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error(`${k}는 객체여야 합니다.`);
      }
      if (Object.hasOwn(cfg, k)) prev[k] = clone(cfg[k]);
      next[k] = val;
    }

    const undoId = await this._commitDb(prev, next, `설정 변경 (${keys.join(', ')})`);
    return { ok: true, undoId, summary: `설정(${keys.join(', ')})을 적용했습니다.` };
  }

  async _applyUpdateChatVars(proposal, options = {}) {
    const { char, charIndex, chatIndex, chat, crossCharacter, crossChat } = await this._resolveTargetChat(
      proposal,
      options.hostBinding,
      '채팅 변수 편집'
    );
    const plan = planChatVarsUpdate(chat.scriptstate, proposal);
    if (!plan.ok) throw new Error(plan.error);

    const nextChat = clone(chat);
    nextChat.scriptstate = plan.nextState;
    const prefix = this._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
    const undoId = await this._commitChat(
      chat,
      charIndex,
      chatIndex,
      nextChat,
      `${prefix}채팅 변수 편집 (${plan.changedCount}건)`,
      { char, crossCharacter, crossChat }
    );
    return {
      ok: true,
      undoId,
      summary: `${prefix || '현재 '}채팅 변수 ${plan.changedCount}건을 반영했습니다.`,
    };
  }

  async _applyDeleteLorebook(proposal, target, options = {}) {
    const opened = await this._openScope(this._loreScopeOf(proposal, target), proposal, target, options, '로어북 삭제');
    const loreListKey = opened.listKeys.lore;
    const applyDeleteOnList = (rootObj) => {
      if (!Array.isArray(rootObj[loreListKey])) rootObj[loreListKey] = [];
      const curList = rootObj[loreListKey];
      const res = resolvePinnedLoreDeleteIndex(
        curList,
        proposal.loreIndex,
        options?.hostBinding?.deleteLore || null,
        `${opened.name} 로어북`
      );
      if (!res.ok) throw new Error(res.error);
      const idx = res.index;
      const ex = curList[idx];
      if (ex.mode === 'folder' && ex.key) {
        const childCount = curList.filter(e => e && e !== ex && e.folder === ex.key).length;
        if (childCount > 0) {
          throw new Error(`폴더 "${ex.comment || '(이름 없음)'}" 안에 로어북 ${childCount}개가 남아 있어 삭제할 수 없습니다.`);
        }
      }
      const labelName = ex.comment || `#${idx + 1}`;
      curList.splice(idx, 1);
      return labelName;
    };
    const labelName = applyDeleteOnList(opened.root);
    const undoId = await opened.commit(`${opened.name} 로어북 삭제 (${labelName})`, {
      rebaseLive: (liveRoot) => {
        const nextLive = clone(liveRoot);
        applyDeleteOnList(nextLive);
        return nextLive;
      },
    });
    return { ok: true, undoId, summary: `${opened.name} 로어북 "${labelName}"을(를) 삭제했습니다.` };
  }

  async _applyDeleteRegex(proposal, target, options = {}) {
    const scope = proposal.scope || (target.targetKind === 'module_regex' ? 'module' : 'character');
    const opened = await this._openScope(scope, proposal, target, options, '정규식 삭제');
    const regexListKey = opened.listKeys.regex;
    const applyDeleteOnList = (rootObj) => {
      if (!Array.isArray(rootObj[regexListKey])) rootObj[regexListKey] = [];
      const curList = rootObj[regexListKey];
      const resolved = resolvePinnedDeleteIndex(
        curList,
        proposal.regexIndex,
        options?.hostBinding?.deleteRegex || null,
        matchesRegexFingerprint,
        `${opened.name} 정규식`
      );
      if (!resolved.ok) throw new Error(resolved.error);
      const idx = resolved.index;
      const existing = curList[idx];
      const labelName = existing.comment || `#${idx + 1}`;
      curList.splice(idx, 1);
      return labelName;
    };
    const labelName = applyDeleteOnList(opened.root);
    const undoId = await opened.commit(`${opened.name} 정규식 삭제 (${labelName})`, {
      rebaseLive: (liveRoot) => {
        const nextLive = clone(liveRoot);
        applyDeleteOnList(nextLive);
        return nextLive;
      },
    });
    return { ok: true, undoId, summary: `${opened.name} 정규식 "${labelName}"을(를) 삭제했습니다.` };
  }

  async _applyDeletePersona(proposal, options = {}) {
    const { personas, selectedPersona, permissionDenied } = await this.readPersonas();
    if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
    if (personas.length <= 1) throw new Error('마지막 남은 페르소나는 삭제할 수 없습니다.');
    const pinnedId = options?.hostBinding?.personaId || null;
    const pinnedFp = options?.hostBinding?.deletePersona || null;
    if (pinnedFp && typeof pinnedFp === 'object' && pinnedFp.exactUniqueAtCapture === false) {
      throw targetChangedError('미리보기 시점부터 동일한 페르소나 항목이 여러 개 존재해 안전하게 특정할 수 없어 삭제를 중단했습니다. 항목을 구분한 뒤 다시 요청해 주세요.');
    }
    let resolved;
    if (pinnedId && pinnedFp) {
      const idRes = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedId, (p, id) => Boolean(p && p.id === id), '페르소나');
      if (!idRes.ok) throw new Error(idRes.error);
      if (!matchesPersonaFingerprint(personas[idRes.index], pinnedFp)) {
        throw targetChangedError('삭제하려는 페르소나의 내용이 미리보기 이후 변경되어 삭제를 중단했습니다. 다시 요청해 주세요.');
      }
      resolved = idRes;
    } else if (pinnedId) {
      resolved = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedId, (p, id) => Boolean(p && p.id === id), '페르소나');
    } else {
      resolved = resolvePinnedDeleteIndex(personas, proposal.personaIndex, pinnedFp, matchesPersonaFingerprint, '페르소나');
    }
    if (!resolved.ok) throw new Error(resolved.error);
    const idx = resolved.index;
    const existing = personas[idx];

    const name = existing.name || `#${idx + 1}`;
    const nextPersonas = clone(personas);
    nextPersonas.splice(idx, 1);

    let nextSelected = selectedPersona;
    if (nextSelected > idx) nextSelected -= 1;
    else if (nextSelected >= nextPersonas.length) nextSelected = Math.max(0, nextPersonas.length - 1);

    const prevDb = { personas, selectedPersona };
    const nextDb = { personas: nextPersonas, selectedPersona: nextSelected };
    const undoId = await this._commitDb(prevDb, nextDb, `페르소나 삭제 (${name})`);
    return { ok: true, undoId, summary: `페르소나 "${name}"을(를) 삭제했습니다.` };
  }

  async _applyDeleteGreeting(proposal, options = {}) {
    const { char, charIndex, crossCharacter } = await this._resolveTargetCharacter(
      proposal,
      options.hostBinding,
      '추가 첫 메시지 삭제'
    );
    const applyGreetingDeleteOnChar = (baseChar) => {
      if (baseChar.type === 'group') throw new Error('그룹 채팅에는 첫 메시지 구조가 없습니다.');
      const list = Array.isArray(baseChar.alternateGreetings) ? baseChar.alternateGreetings : [];
      const pinnedHash = options?.hostBinding?.deleteGreetingHash || null;
      const pinnedText = options?.hostBinding?.deleteGreetingText;
      const resolved = pinnedHash
        ? resolvePinnedDeleteIndex(
            list,
            proposal.greetingIndex,
            { hash: pinnedHash, exactUniqueAtCapture: options.hostBinding.deleteGreetingExactUniqueAtCapture },
            (el, fp) => hashTextExact(String(el ?? '')) === fp.hash,
            '추가 첫 메시지'
          )
        : resolvePinnedDeleteIndex(
            list,
            proposal.greetingIndex,
            pinnedText !== undefined && pinnedText !== null ? pinnedText : null,
            (el, fp) => String(el ?? '') === fp,
            '추가 첫 메시지'
          );
      if (!resolved.ok) throw new Error(resolved.error);
      const idx = resolved.index;
      const next = clone(baseChar);
      next.alternateGreetings.splice(idx, 1);
      // Keep every chat's fmIndex pointing at the same greeting (or reset to default -1 if deleted)
      if (Array.isArray(next.chats)) {
        for (const c of next.chats) {
          if (!c || !Number.isInteger(c.fmIndex)) continue;
          if (c.fmIndex === idx) c.fmIndex = -1;
          else if (c.fmIndex > idx) c.fmIndex -= 1;
        }
      }
      return { idx, next };
    };
    const { idx, next: nextChar } = applyGreetingDeleteOnChar(char);
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    const undoId = await this._commitCharacterAt(
      char,
      charIndex,
      nextChar,
      `${prefix}추가 첫 메시지 #${idx + 1} 삭제`,
      {
        crossCharacter,
        rebaseLive: (liveChar) => applyGreetingDeleteOnChar(liveChar).next,
      }
    );
    return { ok: true, undoId, summary: `${prefix}추가 첫 메시지 #${idx + 1}을(를) 삭제했습니다.` };
  }

  async _applyCreateModule(proposal, options = {}) {
    const { modules, enabledModules, permissionDenied } = await this.readModules();
    if (permissionDenied) throw new Error(DB_PERMISSION_ERROR);
    const built = this._buildNewModuleFromProposal(proposal, makeUuid());
    if (!built.ok) throw new Error(built.error);

    const mod = built.module;
    const nextModules = clone(modules);
    nextModules.push(mod);

    const enableGlobally = Boolean(options.enableGlobally ?? proposal.enableGlobally);
    const enableInCurrentChat = Boolean(options.enableInCurrentChat ?? proposal.enableInCurrentChat);
    const enableInCurrentChar = Boolean(options.enableInCurrentChar ?? proposal.enableInCurrentChar);

    const prevDb = { modules };
    const nextDb = { modules: nextModules };
    if (enableGlobally) {
      const nextEnabled = Array.isArray(enabledModules) ? [...enabledModules] : [];
      if (!nextEnabled.includes(mod.id)) nextEnabled.push(mod.id);
      prevDb.enabledModules = enabledModules;
      nextDb.enabledModules = nextEnabled;
    }

    const targetBind = (enableInCurrentChat || enableInCurrentChar)
      ? (options?.hostBinding?.chatBinding || await this.captureActiveRequestBinding())
      : null;

    const undoId = await this._commitDb(prevDb, nextDb, `새 모듈 생성 (${mod.name})`);
    const activatedWhere = [];
    const skippedActivations = [];
    const failedActivations = [];
    if (enableGlobally) activatedWhere.push('전역');

    if (enableInCurrentChat) {
      try {
        const { chat, char, charIndex, chatIndex } = targetBind
          ? await this._requireSameActiveChat(targetBind, '모듈 채팅 활성화')
          : await this.readActiveChat();
        if (chat && !isColdStoredChat(chat)) {
          const nextChat = clone(chat);
          if (!Array.isArray(nextChat.modules)) nextChat.modules = [];
          if (!nextChat.modules.includes(mod.id)) {
            nextChat.modules.push(mod.id);
            await this._commitChat(chat, charIndex, chatIndex, nextChat, '', { char, appendTo: undoId });
          }
          activatedWhere.push('현재 채팅');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') skippedActivations.push('현재 채팅(다른 채팅으로 전환됨)');
        else failedActivations.push(`현재 채팅(${err?.message || String(err)})`);
      }
    }

    if (enableInCurrentChar) {
      try {
        const { char, charIndex } = targetBind
          ? await this._requireSameActiveCharacter(targetBind, '모듈 캐릭터 활성화')
          : await this.readActiveCharacter();
        if (char) {
          const nextChar = clone(char);
          if (!Array.isArray(nextChar.modules)) nextChar.modules = [];
          if (!nextChar.modules.includes(mod.id)) {
            nextChar.modules.push(mod.id);
            await this._commitCharacter(char, charIndex, nextChar, '', { appendTo: undoId });
          }
          activatedWhere.push('현재 캐릭터');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') skippedActivations.push('현재 캐릭터(다른 캐릭터로 전환됨)');
        else failedActivations.push(`현재 캐릭터(${err?.message || String(err)})`);
      }
    }

    const suffix = activatedWhere.length > 0 ? ` (${activatedWhere.join(' · ')}에 즉시 활성화됨)` : '';
    const skipNote = skippedActivations.length > 0 ? ` (단, ${skippedActivations.join(' · ')} 활성화는 건너뛰었습니다)` : '';
    const failNote = failedActivations.length > 0 ? ` (활성화 저장 실패: ${failedActivations.join(' · ')})` : '';
    return {
      ok: true,
      undoId,
      moduleId: mod.id,
      ...(skippedActivations.length > 0 ? { chatBindSkipped: true, skippedActivations } : {}),
      ...(failedActivations.length > 0 ? { chatBindFailed: true, chatBindError: failedActivations.join(' · ') } : {}),
      summary: `새 모듈 "${mod.name}"을(를) 생성했습니다${suffix}.${skipNote}${failNote}`,
    };
  }

  async _applyCreateCharacter(proposal) {
    const db = await this.readDbSubset(['characters', 'characterOrder']);
    if (!db) throw new Error(DB_PERMISSION_ERROR);
    const characters = Array.isArray(db.characters) ? db.characters : [];
    const built = this._buildNewCharacterFromProposal(proposal, makeUuid());
    if (!built.ok) throw new Error(built.error);

    const newChar = built.character;
    // Shallow-copy existing character references so diffValues() short-circuits via `a === b`
    // instead of deep-comparing millions of characters of untouched chat transcripts.
    const nextCharacters = [...characters, newChar];

    const prevDb = { characters };
    const nextDb = { characters: nextCharacters };
    if (Array.isArray(db.characterOrder)) {
      const nextOrder = [...db.characterOrder, newChar.chaId];
      prevDb.characterOrder = db.characterOrder;
      nextDb.characterOrder = nextOrder;
    }

    const undoId = await this._commitDb(prevDb, nextDb, `새 캐릭터 생성 (${newChar.name})`);
    return {
      ok: true,
      undoId,
      chaId: newChar.chaId,
      charIndex: nextCharacters.length - 1,
      summary: `새 캐릭터 "${newChar.name}"을(를) 생성했습니다. RisuAI 왼쪽 캐릭터 목록에서 선택해 대화를 시작할 수 있습니다.`,
    };
  }

  async _applyUpdateCharSettings(proposal, options = {}) {
    const { char, charIndex, crossCharacter } = await this._resolveTargetCharacter(
      proposal,
      options.hostBinding,
      '캐릭터 고급 설정 수정'
    );
    const plan = planCharSettingsUpdate(char, proposal);
    if (!plan.ok) throw new Error(plan.error);

    const nextChar = clone(char);
    Object.assign(nextChar, plan.nextPatch);
    const prefix = this._formatCrossPrefix({ char, charIndex, crossCharacter });
    const undoId = await this._commitCharacterAt(
      char,
      charIndex,
      nextChar,
      `${prefix}캐릭터 고급 설정 수정 (${char.name || '무제'})`,
      { crossCharacter }
    );
    return {
      ok: true,
      undoId,
      summary: `${prefix}캐릭터 "${char.name || '무제'}"의 고급 설정(${Object.keys(plan.nextPatch).join(', ')})을 저장했습니다.`,
    };
  }

  async _applyPortFromCharacter(proposal, options = {}) {
    const { char: currentChar, charIndex: activeIndex } = await this._requireSameActiveCharacter(options.hostBinding, '캐릭터 포팅');
    let srcIdx = proposal.sourceCharIndex;
    const binding = options?.hostBinding || null;
    let sourceChar = null;

    if (this.hasCapability('getCharacterFromIndex') && typeof this.api.getCharacterFromIndex === 'function') {
      sourceChar = await this._getCharacterAt(srcIdx);
      if (binding?.sourceChaId && sourceChar?.chaId !== binding.sourceChaId) {
        sourceChar = null;
      }
    }

    if (!sourceChar) {
      const db = await this.readDbSubset(['characters']);
      if (!db) throw new Error(DB_PERMISSION_ERROR);
      const characters = Array.isArray(db.characters) ? db.characters : [];
      if (binding?.sourceChaId && characters[srcIdx]?.chaId !== binding.sourceChaId) {
        const byId = characters.findIndex(c => c && c.chaId === binding.sourceChaId);
        if (byId === -1) throw new Error('원본 캐릭터를 찾을 수 없습니다. (삭제되었거나 목록이 바뀌었습니다)');
        srcIdx = byId;
      }
      sourceChar = Number.isInteger(srcIdx) ? characters[srcIdx] : null;
    }

    if (!sourceChar) throw new Error(`원본 캐릭터 #${Number(srcIdx) + 1}을(를) 찾을 수 없습니다.`);
    if (srcIdx === activeIndex || (sourceChar.chaId && sourceChar.chaId === currentChar.chaId)) {
      throw new Error('원본 캐릭터가 현재 캐릭터와 같습니다.');
    }

    const plan = planCharacterPort(sourceChar, currentChar, {
      items: proposal.items,
      loreIndices: proposal.loreIndices,
      regexIndices: proposal.regexIndices,
      extractLua: extractLuaFromTriggers,
      buildLuaTriggers,
    });
    if (!plan.ok) throw new Error(plan.error);
    if (!plan.changed) throw new Error(`포팅할 내용이 없습니다. ${plan.skipped.join(' ')}`);

    if ((plan.overwritesLua || plan.overwritesOtherTriggers) && options.requireDestructiveConfirm && !options.destructiveConfirmed) {
      throw new Error('기존 Lua/트리거를 덮어쓰는 포팅입니다. 확인 체크 후 다시 적용해 주세요.');
    }

    const undoId = await this._commitCharacter(
      currentChar,
      activeIndex,
      plan.next,
      `캐릭터 포팅 (${sourceChar.name || `#${srcIdx + 1}`} → ${currentChar.name || '무제'})`
    );
    return {
      ok: true,
      undoId,
      summary: `"${sourceChar.name || `#${srcIdx + 1}`}"에서 ${plan.copied.join(', ')}을(를) 현재 캐릭터로 포팅했습니다.`,
    };
  }
}

export {
  LORE_FOLDER_PREFIX,
  canonicalizeFolderKey,
  resolveFolderRef,
  findOrphanedLorebooks,
  summarizeLoreList,
  extractLuaFromTriggers,
  buildLuaTriggers,
  normalizeLorebookEntry,
  normalizeRegexEntry,
  resolveModuleIndex,
  buildShownItemKey,
  buildLoreEntryUnlockKey,
  buildPluginUnlockKey,
  buildContentBoundUnlockKey,
  buildPinnedLoreIdentity,
  buildPinnedPersonaIdentity,
  buildPinnedRegexIdentity,
  buildChatFingerprint,
  getChatBindingIdentity,
  matchesPersonaEditIdentity,
  sameLorePinEntry,
  sameItemPinEntry,
  hashTextExact,
  HostAdapter,
};
