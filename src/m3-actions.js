// SPDX-License-Identifier: GPL-3.0-only
// M3 Approval-Gated Write Actions & Surgical Undo (v0.9.9 / 1.0.0 RC).
// Covers:
// - Theme & Chat HUD (`update_theme`, `set_chat_panel`)
// - Assets & Inlays & Workspace Repair (`register_asset`, `repair_workspace`)
// - Chat Messages, Hypa/Supa Memory, Chat Folders (`manage_chat_messages`, `update_memory`, `organize_chat_folders`)
// - Group Chats & Onboarding (`update_group_chat`, `update_onboarding`)
// - Declarative Resident Extensions (`manage_extensions`)
// - Fork-Specific APIs: RisuBard BardWiki (`manage_bard_wiki`) & RisuNest Native Patch (`patch_risunest_conversation`)

import {
  validateExtensionRule,
  dryRunExtensionRule,
  EXTENSION_TYPE_LABELS,
} from './extensions-runtime.js';
import {
  DUSK_METHOD_NAME_RE,
  isRisuNestIpcActive,
  readDuskCurrentChat,
  inspectRawStorageKey,
  validateDuskPath,
  validateDuskStorageKey,
  getValueAtPath,
} from './dusk-interop.js';
import { describeDuskTab } from './dusk-ui-guide.js';
import { cloneDeep } from './undo-journal.js';
import { bytesToBase64 } from './attachments.js';
import { applyTextEdits } from './text-edits.js';
import {
  isOwnPluginName,
  OWN_PLUGIN_NAMES,
  parsePluginHeaders,
  validatePluginScript,
} from './plugin-dev.js';

function hashTextExactLocal(value) {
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

function makeStableId(prefix = 'q') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const M3_ACTIONS = new Set([
  'update_theme',
  'set_chat_panel',
  'register_asset',
  'repair_workspace',
  'manage_chat_messages',
  'update_memory',
  'update_onboarding',
  'update_group_chat',
  'organize_chat_folders',
  'manage_extensions',
  'manage_bard_wiki',
  'patch_risunest_conversation',
  'control_dusk',
  'upsert_plugin',
]);

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Upstream kwaroran/Risuai ColorScheme requires all 10 keys (risuai.d.ts:431-442, v3.svelte.ts:849-876)
const COLOR_SCHEME_REQUIRED_KEYS = [
  'bgcolor', 'darkbg', 'borderc', 'selected', 'draculared',
  'textcolor', 'textcolor2', 'darkBorderc', 'darkbutton', 'type',
];
const ALLOWED_COLOR_SCHEME_KEYS = new Set(COLOR_SCHEME_REQUIRED_KEYS);
const ALLOWED_COLOR_SCHEME_PRESETS = new Set([
  'default', 'dark', 'light', 'cherry', 'galaxy', 'nature', 'realblack', 'monokai-light', 'monokai-black',
]);
const DEFAULT_DARK_COLOR_SCHEME = {
  bgcolor: '#282a36',
  darkbg: '#21222c',
  borderc: '#6272a4',
  selected: '#44475a',
  draculared: '#ff5555',
  textcolor: '#f8f8f2',
  textcolor2: '#64748b',
  darkBorderc: '#4b5563',
  darkbutton: '#374151',
  type: 'dark',
};

// Upstream kwaroran/Risuai CustomTextTheme requires all 6 keys (risuai.d.ts:447-454, v3.svelte.ts:887-907)
const TEXT_THEME_REQUIRED_KEYS = [
  'FontColorStandard', 'FontColorBold', 'FontColorItalic',
  'FontColorItalicBold', 'FontColorQuote1', 'FontColorQuote2',
];
const ALLOWED_TEXT_THEME_KEYS = new Set(TEXT_THEME_REQUIRED_KEYS);
const ALLOWED_TEXT_THEME_PRESETS = new Set(['standard', 'highcontrast']);
const DEFAULT_CUSTOM_TEXT_THEME = {
  FontColorStandard: '#f8f8f2',
  FontColorBold: '#f8f8f2',
  FontColorItalic: '#8c8d93',
  FontColorItalicBold: '#8c8d93',
  FontColorQuote1: '#8be9fd',
  FontColorQuote2: '#ffb86c',
};

const ALLOWED_ONBOARDING_FIELD_TYPES = new Set(['text', 'textarea', 'select', 'checkbox', 'radio', 'number']);
const ALLOWED_ONBOARDING_MODES = new Set(['form', 'html']);
const ALLOWED_ONBOARDING_QUESTION_TYPES = new Set(['single', 'multiple', 'text']);
const BARD_WIKI_DOC_TYPES = new Set([
  'event', 'character', 'location', 'scene', 'faction', 'creature', 'item', 'concept', 'other',
]);
const BARD_WIKI_CONTEXT_MODES = new Set(['always', 'auto', 'never']);
const BARD_WIKI_GRADE_ALIASES = {
  EX: 9, S: 8, A: 7, B: 6, C: 5, D: 3, NONE: 0,
};
// Upstream rsyumi/RisuNest ConversationPatchRequest supports atomic `messages` + `chatVariables` patches
const ALLOWED_RISUNEST_PATCH_KEYS = new Set(['messages', 'chatVariables']);

function unwrapColorScheme(raw) {
  const src = raw && typeof raw === 'object' && raw.scheme && typeof raw.scheme === 'object'
    ? raw.scheme
    : (raw && typeof raw === 'object' ? raw : {});
  const out = {};
  for (const k of COLOR_SCHEME_REQUIRED_KEYS) {
    if (k === 'type') {
      out.type = src.type === 'light' ? 'light' : 'dark';
    } else {
      out[k] = typeof src[k] === 'string' && src[k] ? src[k] : DEFAULT_DARK_COLOR_SCHEME[k];
    }
  }
  return out;
}

function unwrapTextTheme(raw) {
  const src = raw && typeof raw === 'object' && raw.customTheme && typeof raw.customTheme === 'object'
    ? raw.customTheme
    : (raw && typeof raw === 'object' ? raw : {});
  const out = {};
  for (const k of TEXT_THEME_REQUIRED_KEYS) {
    out[k] = typeof src[k] === 'string' && src[k] ? src[k] : DEFAULT_CUSTOM_TEXT_THEME[k];
  }
  return out;
}

function normalizeBardWikiGrade(raw) {
  if (raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 0 && raw <= 9) return { ok: true, value: raw };
    return { ok: false, error: 'BardWiki grade는 0~9 정수, null, 또는 EX/S/A/B/C/D 등급이어야 합니다.' };
  }
  const s = String(raw).trim().toUpperCase();
  if (!s) return { ok: true, value: null };
  if (/^[0-9]$/.test(s)) return { ok: true, value: Number(s) };
  if (Object.hasOwn(BARD_WIKI_GRADE_ALIASES, s)) {
    return { ok: true, value: BARD_WIKI_GRADE_ALIASES[s] };
  }
  return { ok: false, error: `유효하지 않은 BardWiki grade입니다: ${raw} (0~9 정수, null, 또는 EX/S/A/B/C/D 허용)` };
}

function clone(v) {
  return cloneDeep(v);
}

function hasSparseHole(arr) {
  if (!Array.isArray(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    if (!(i in arr)) return true;
  }
  return false;
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Strips executable markup (<script>, <iframe>, <object>, <embed>, on*= handlers, javascript: URLs)
 * from Chat HUD HTML or inline SVG assets while preserving safe HTML/CSS/CBS markup.
 */
function sanitizeChatPanelHtml(rawHtml) {
  let s = String(rawHtml ?? '');
  s = s.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<(?:iframe|object|embed|applet|meta|base|link)\b[^>]*>[\s\S]*?<\/(?:iframe|object|embed|applet)>/gi, '');
  s = s.replace(/<(?:iframe|object|embed|applet|meta|base|link|script)\b[^>]*\/?>/gi, '');
  s = s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(href|src|xlink:href|action|formaction)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"']*\2/gi, '$1=$2#$2');
  s = s.replace(/url\(\s*(["']?)\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*\)/gi, 'url()');
  return s.trim();
}

function hasInvalidRegexFlags(flagStr) {
  if (flagStr === undefined || flagStr === null || flagStr === '') return false;
  const s = String(flagStr);
  if (/[^gimsuydv]/.test(s)) return true;
  if (new Set(s.split('')).size !== s.length) return true;
  try {
    new RegExp('a', s);
    return false;
  } catch {
    return true;
  }
}

function cleanRegexFlags(flagStr) {
  const s = String(flagStr ?? '').replace(/[^gimsuy]/g, '');
  return [...new Set(s.split(''))].join('');
}

function findOrphanLoreIndices(loreList) {
  if (!Array.isArray(loreList)) return [];
  const folderIds = new Set(
    loreList
      .filter(e => e && e.mode === 'folder' && typeof e.key === 'string' && e.key)
      .map(e => e.key)
  );
  const orphans = [];
  for (let i = 0; i < loreList.length; i++) {
    const e = loreList[i];
    if (e && e.mode !== 'folder' && typeof e.folder === 'string' && e.folder && !folderIds.has(e.folder)) {
      orphans.push(i);
    }
  }
  return orphans;
}

function getBardWikiApi(api) {
  if (!api || typeof api !== 'object') return null;
  const bw = api.bardWiki && typeof api.bardWiki === 'object' ? api.bardWiki : {};
  const getContext = typeof bw.getContext === 'function'
    ? (opts) => bw.getContext(opts)
    : (typeof api._getBardWikiContext === 'function' ? (opts) => api._getBardWikiContext(opts) : null);
  const getDocuments = typeof bw.getDocuments === 'function'
    ? (opts) => bw.getDocuments(opts)
    : (typeof api._getBardWikiDocuments === 'function' ? (opts) => api._getBardWikiDocuments(opts) : null);
  const saveDocument = typeof bw.saveDocument === 'function'
    ? (doc) => bw.saveDocument(doc)
    : (typeof api._saveBardWikiDocument === 'function' ? (doc) => api._saveBardWikiDocument(doc) : null);
  // Upstream RisuBard takes a single object `{ documentId, contextMode, expectedContentHash }`
  const setContextMode = typeof bw.setContextMode === 'function'
    ? (input) => bw.setContextMode(input)
    : (typeof api._setBardWikiContextMode === 'function' ? (input) => api._setBardWikiContextMode(input) : null);
  // Upstream RisuBard takes a single object `{ documentId, grade, gradeBy?, expectedContentHash }`
  const setGrade = typeof bw.setGrade === 'function'
    ? (input) => bw.setGrade(input)
    : (typeof api._setBardWikiGrade === 'function' ? (input) => api._setBardWikiGrade(input) : null);
  const trashDocument = typeof bw.trashDocument === 'function'
    ? (id) => bw.trashDocument(id)
    : (typeof api._trashBardWikiDocument === 'function' ? (id) => api._trashBardWikiDocument(id) : null);
  if (!getContext && !getDocuments && !saveDocument && !setContextMode && !setGrade && !trashDocument) {
    return null;
  }
  return { getContext, getDocuments, saveDocument, setContextMode, setGrade, trashDocument };
}

function snippetOf(text, max = 60) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function decodeTextAssetBytes(content, mimeType) {
  const raw = String(content ?? '');
  if (raw.startsWith('data:')) {
    const m = raw.match(/^data:([^;,]+)?(?:;base64)?,([\s\S]*)$/);
    if (!m) throw new Error('올바른 data URL 형식이 아닙니다.');
    const isBase64 = /^data:[^,]*;base64,/i.test(raw);
    const detectedMime = m[1] || mimeType || 'application/octet-stream';
    if (/text\/html/i.test(detectedMime)) {
      const decoded = isBase64 ? atob(m[2]) : decodeURIComponent(m[2]);
      return { bytes: new TextEncoder().encode(sanitizeChatPanelHtml(decoded)), mimeType: detectedMime };
    }
    if (isBase64) {
      const bin = atob(m[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { bytes, mimeType: detectedMime };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(m[2])), mimeType: detectedMime };
  }
  const clean = /svg|html/i.test(String(mimeType || '')) || /<svg\b/i.test(raw)
    ? sanitizeChatPanelHtml(raw)
    : raw;
  return {
    bytes: new TextEncoder().encode(clean),
    mimeType: mimeType || (/<svg\b/i.test(clean) ? 'image/svg+xml' : 'text/plain'),
  };
}

// ---------------------------------------------------------------------------
// 1. update_theme
// ---------------------------------------------------------------------------

async function planThemeUpdate(adapter, proposal) {
  const api = adapter.api;
  const wantsColor = proposal.colorSchemeName !== undefined || (proposal.colorScheme && typeof proposal.colorScheme === 'object');
  const wantsText = proposal.textThemeName !== undefined || (proposal.customTextTheme && typeof proposal.customTextTheme === 'object');
  const wantsDbStyle = proposal.customCSS !== undefined || proposal.guiHTML !== undefined;

  if (!wantsColor && !wantsText && !wantsDbStyle) {
    return { ok: false, error: 'update_theme에는 colorSchemeName, colorScheme, textThemeName, customTextTheme, customCSS, guiHTML 중 하나 이상이 필요합니다.' };
  }
  if (wantsColor && !adapter.hasCapability('colorScheme')) {
    return { ok: false, error: '현재 호스트는 ColorScheme 테마 API를 지원하지 않습니다.' };
  }
  if (wantsText && !adapter.hasCapability('textTheme')) {
    return { ok: false, error: '현재 호스트는 TextTheme API를 지원하지 않습니다.' };
  }

  if (proposal.colorSchemeName !== undefined) {
    const preset = String(proposal.colorSchemeName).trim();
    if (!ALLOWED_COLOR_SCHEME_PRESETS.has(preset)) {
      return {
        ok: false,
        error: `허용되지 않는 colorSchemeName 프리셋입니다: ${preset}. 허용값: ${[...ALLOWED_COLOR_SCHEME_PRESETS].join(', ')}`,
      };
    }
  }
  if (proposal.textThemeName !== undefined) {
    const preset = String(proposal.textThemeName).trim();
    if (!ALLOWED_TEXT_THEME_PRESETS.has(preset)) {
      return {
        ok: false,
        error: `허용되지 않는 textThemeName 프리셋입니다: ${preset}. 허용값: standard, highcontrast`,
      };
    }
  }

  let cleanColorScheme = null;
  if (proposal.colorScheme && typeof proposal.colorScheme === 'object') {
    cleanColorScheme = {};
    for (const [k, v] of Object.entries(proposal.colorScheme)) {
      if (BAD_KEYS.has(k) || !ALLOWED_COLOR_SCHEME_KEYS.has(k)) {
        return { ok: false, error: `허용되지 않는 colorScheme 키입니다: ${k}` };
      }
      if (k === 'type' && v !== 'light' && v !== 'dark') {
        return { ok: false, error: 'colorScheme.type은 "light" 또는 "dark"여야 합니다.' };
      }
      cleanColorScheme[k] = String(v);
    }
  }
  let cleanTextTheme = null;
  if (proposal.customTextTheme && typeof proposal.customTextTheme === 'object') {
    cleanTextTheme = {};
    for (const [k, v] of Object.entries(proposal.customTextTheme)) {
      if (BAD_KEYS.has(k) || !ALLOWED_TEXT_THEME_KEYS.has(k)) {
        return { ok: false, error: `허용되지 않는 customTextTheme 키입니다: ${k}` };
      }
      cleanTextTheme[k] = String(v);
    }
  }

  let currentColorMeta = null;
  let currentColorScheme = null;
  if (wantsColor && typeof api?.getColorScheme === 'function') {
    try {
      currentColorMeta = clone(await api.getColorScheme());
      currentColorScheme = unwrapColorScheme(currentColorMeta);
    } catch {}
  }
  let currentTextMeta = null;
  let currentTextTheme = null;
  if (wantsText && typeof api?.getTextTheme === 'function') {
    try {
      currentTextMeta = clone(await api.getTextTheme());
      currentTextTheme = unwrapTextTheme(currentTextMeta);
    } catch {}
  }
  const dbKeys = ['colorSchemeName', 'textTheme'];
  if (proposal.customCSS !== undefined) dbKeys.push('customCSS');
  if (proposal.guiHTML !== undefined) dbKeys.push('guiHTML');
  const currentDb = (await adapter.readDbSubset(dbKeys)) || {};

  const mergedColorScheme = cleanColorScheme
    ? unwrapColorScheme({ ...(currentColorScheme || DEFAULT_DARK_COLOR_SCHEME), ...cleanColorScheme })
    : null;
  const mergedTextTheme = cleanTextTheme
    ? unwrapTextTheme({ ...(currentTextTheme || DEFAULT_CUSTOM_TEXT_THEME), ...cleanTextTheme })
    : null;

  const beforeSummary = {};
  const afterSummary = {};
  if (proposal.colorSchemeName !== undefined) {
    beforeSummary.colorSchemeName = currentDb.colorSchemeName ?? currentColorMeta?.name ?? '(현재)';
    afterSummary.colorSchemeName = String(proposal.colorSchemeName).trim();
  }
  if (mergedColorScheme) {
    beforeSummary.colorScheme = currentColorScheme || DEFAULT_DARK_COLOR_SCHEME;
    afterSummary.colorScheme = mergedColorScheme;
  }
  if (proposal.textThemeName !== undefined) {
    beforeSummary.textThemeName = currentDb.textTheme ?? currentTextMeta?.name ?? '(현재)';
    afterSummary.textThemeName = String(proposal.textThemeName).trim();
  }
  if (mergedTextTheme) {
    beforeSummary.customTextTheme = currentTextTheme || DEFAULT_CUSTOM_TEXT_THEME;
    afterSummary.customTextTheme = mergedTextTheme;
  }
  if (proposal.customCSS !== undefined) {
    beforeSummary.customCSS = currentDb.customCSS ?? '';
    afterSummary.customCSS = String(proposal.customCSS);
  }
  if (proposal.guiHTML !== undefined) {
    beforeSummary.guiHTML = currentDb.guiHTML ?? '';
    afterSummary.guiHTML = String(proposal.guiHTML);
  }

  return {
    ok: true,
    cleanColorScheme,
    cleanTextTheme,
    mergedColorScheme,
    mergedTextTheme,
    currentColorMeta,
    currentTextMeta,
    currentColorScheme,
    currentTextTheme,
    currentDb,
    beforeSummary,
    afterSummary,
  };
}

// ---------------------------------------------------------------------------
// 2. set_chat_panel
// ---------------------------------------------------------------------------

function planChatPanel(adapter, proposal) {
  if (!adapter.hasCapability('setChatPanel') || typeof adapter.api?.setChatPanel !== 'function') {
    return { ok: false, error: '현재 호스트는 setChatPanel HUD API를 지원하지 않습니다.' };
  }
  const clear = proposal.clear === true || proposal.visible === false;
  const beforeHtml = adapter._chatPanelState?.html ?? '';
  if (clear) {
    return {
      ok: true,
      clear: true,
      title: String(proposal.title || '채팅 HUD 닫기'),
      beforeHtml,
      afterHtml: '',
    };
  }
  if (typeof proposal.html !== 'string' || !proposal.html.trim()) {
    return { ok: false, error: 'set_chat_panel에는 html 문자열 또는 clear: true가 필요합니다.' };
  }
  const sanitized = sanitizeChatPanelHtml(proposal.html);
  if (!sanitized) {
    return { ok: false, error: '보안 정화 후 표시할 안전한 HTML 내용이 남지 않았습니다.' };
  }
  return {
    ok: true,
    clear: false,
    title: String(proposal.title || '채팅 HUD 패널'),
    beforeHtml,
    afterHtml: sanitized,
  };
}

// ---------------------------------------------------------------------------
// 3. register_asset
// ---------------------------------------------------------------------------

/** @returns {Promise<HostActionResult>} */
async function planRegisterAsset(adapter, proposal, target, binding = null, options = {}) {
  const mode = String(proposal.mode || 'character_asset').trim();
  const name = String(proposal.name || '').trim();
  if (!name && mode !== 'inlay') {
    return { ok: false, error: 'register_asset에는 에셋 name이 필요합니다.' };
  }

  if (mode === 'inlay') {
    if (!adapter.hasCapability('createInlay') || typeof adapter.api?.createInlay !== 'function') {
      return { ok: false, error: '현재 호스트는 createInlay API를 지원하지 않습니다(원본 RisuAI · PocketRisu v1.18+ · RisuBard v1.1.5+ · RisuNest v1.6+ 지원).' };
    }
    if (typeof proposal.content !== 'string' || !proposal.content.trim()) {
      return { ok: false, error: 'inlay 등록에는 content(SVG/텍스트/data URL)가 필요합니다.' };
    }
    const decoded = decodeTextAssetBytes(proposal.content, proposal.mimeType || 'image/svg+xml');
    const hostFlavor = adapter.detectHostFlavor?.()?.name || '';
    if (hostFlavor === 'RisuBard' && /^image\/svg\+xml\b/i.test(String(decoded.mimeType || ''))) {
      return {
        ok: false,
        error: 'RisuBard의 createInlay는 래스터 이미지(PNG/JPEG/WEBP/GIF/AVIF)만 지원합니다. SVG는 character_asset/module_asset으로 등록하세요.',
      };
    }
    return {
      ok: true,
      mode,
      name: name || 'inlay-asset',
      decoded,
      label: `인레이 등록: ${name || 'inlay-asset'}`,
      before: '(새 인레이)',
      after: `{{inlay::<생성됨>}} (${decoded.mimeType}, ${decoded.bytes.length}B)\n⚠️ 안내: 호스트에 저장된 인레이 파일은 Plugin v3 제한으로 되돌리기 시 자동 삭제할 수 없습니다.`,
      hostBinding: null,
    };
  }

  if (mode === 'module_asset') {
    if (!adapter.hasCapability('saveAsset') || typeof adapter.api?.saveAsset !== 'function') {
      return { ok: false, error: '현재 호스트는 saveAsset API를 지원하지 않습니다.' };
    }
    if (typeof proposal.content !== 'string' || !proposal.content.trim()) {
      return { ok: false, error: 'module_asset 등록에는 content 문자열이 필요합니다.' };
    }
    const db = await adapter.readDbSubset(['modules']);
    const modules = Array.isArray(db?.modules) ? db.modules : [];
    let idx;
    try {
      idx = adapter._resolveWriteModuleIndex(modules, proposal, target, {
        hostBinding: binding || options?.hostBinding || null,
        requestBinding: options?.requestBinding || target?.requestBinding || null,
        readItemPins: options?.readItemPins || null,
        readLorePins: options?.readLorePins || null,
      });
    } catch (err) {
      return {
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || '에셋을 등록할 모듈을 찾을 수 없습니다(moduleIndex를 지정하세요).',
      };
    }
    if (idx < 0 || !modules[idx]) {
      return { ok: false, error: '에셋을 등록할 모듈을 찾을 수 없습니다(moduleIndex를 지정하세요).' };
    }
    const mod = modules[idx];
    const pinnedModuleOwner = !mod.id
      ? (binding?.pinnedModuleOwner || adapter.buildPinnedModuleOwner(modules, idx))
      : null;
    const hostBinding = {
      moduleIndex: idx,
      moduleId: mod.id || null,
      ...(pinnedModuleOwner ? { pinnedModuleOwner } : {}),
    };
    const decoded = decodeTextAssetBytes(proposal.content, proposal.mimeType || 'image/svg+xml');
    const ext = String(proposal.ext || (decoded.mimeType.includes('svg') ? 'svg' : 'txt')).replace(/[^a-z0-9]/gi, '') || 'svg';
    return {
      ok: true,
      mode,
      name,
      ext,
      decoded,
      moduleIndex: idx,
      moduleName: mod.name || `모듈 #${idx + 1}`,
      modules,
      target: { ...(target || {}), targetKind: 'module_field', moduleIndex: idx },
      label: `모듈 에셋 등록: ${mod.name || `#${idx + 1}`} / ${name}.${ext}`,
      before: JSON.stringify((mod.assets || []).map(a => a[0]), null, 2),
      after: JSON.stringify([...(mod.assets || []).map(a => a[0]), name], null, 2),
      hostBinding,
    };
  }

  // character_asset / bind_asset / rename_asset
  const resolved = await adapter._resolveTargetCharacter(proposal, binding, '적용');
  const { char, charIndex, crossCharacter } = resolved;
  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, crossCharacter });
  const targetField = proposal.targetField === 'emotionImages' ? 'emotionImages' : 'additionalAssets';

  if (mode === 'rename_asset') {
    const oldName = String(proposal.oldName || '').trim();
    if (!oldName) return { ok: false, error: 'rename_asset에는 oldName과 새 name이 필요합니다.' };
    const list = Array.isArray(char[targetField]) ? char[targetField] : [];
    const idx = list.findIndex(item => Array.isArray(item) && item[0] === oldName);
    if (idx < 0) return { ok: false, error: `${targetField}에서 "${oldName}" 에셋을 찾을 수 없습니다.` };
    return {
      ok: true,
      mode,
      name,
      oldName,
      assetIdx: idx,
      targetField,
      char,
      charIndex,
      crossCharacter,
      label: `${crossPrefix}에셋 이름 변경: ${oldName} → ${name}`,
      before: JSON.stringify(list[idx]),
      after: JSON.stringify([name, ...list[idx].slice(1)]),
      hostBinding: { charIndex, crossCharacter },
    };
  }

  if (mode === 'bind_asset') {
    const assetId = String(proposal.assetId || '').trim();
    if (!assetId) return { ok: false, error: 'bind_asset에는 연결할 기존 assetId가 필요합니다.' };
    const ext = String(proposal.ext || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
    const entry = targetField === 'emotionImages' ? [name, assetId] : [name, assetId, ext];
    const list = Array.isArray(char[targetField]) ? char[targetField] : [];
    return {
      ok: true,
      mode,
      name,
      ext,
      assetId,
      entry,
      targetField,
      char,
      charIndex,
      crossCharacter,
      label: `${crossPrefix}에셋 연결 (${targetField}): ${name}`,
      before: JSON.stringify(list.map(a => a?.[0]), null, 2),
      after: JSON.stringify([...list.map(a => a?.[0]), name], null, 2),
      hostBinding: { charIndex, crossCharacter },
    };
  }

  if (mode === 'character_asset') {
    if (!adapter.hasCapability('saveAsset') || typeof adapter.api?.saveAsset !== 'function') {
      return { ok: false, error: '현재 호스트는 saveAsset API를 지원하지 않습니다.' };
    }
    if (typeof proposal.content !== 'string' || !proposal.content.trim()) {
      return { ok: false, error: 'character_asset 등록에는 content(SVG/텍스트/data URL)가 필요합니다.' };
    }
    const decoded = decodeTextAssetBytes(proposal.content, proposal.mimeType || 'image/svg+xml');
    const ext = String(proposal.ext || (decoded.mimeType.includes('svg') ? 'svg' : 'txt')).replace(/[^a-z0-9]/gi, '') || 'svg';
    const list = Array.isArray(char[targetField]) ? char[targetField] : [];
    return {
      ok: true,
      mode,
      name,
      ext,
      decoded,
      targetField,
      char,
      charIndex,
      crossCharacter,
      label: `${crossPrefix}에셋 등록 (${targetField}): ${name}.${ext}`,
      before: JSON.stringify(list.map(a => a?.[0]), null, 2),
      after: JSON.stringify([...list.map(a => a?.[0]), name], null, 2),
      hostBinding: { charIndex, crossCharacter },
    };
  }

  return { ok: false, error: `지원하지 않는 register_asset mode입니다: ${mode}` };
}

// ---------------------------------------------------------------------------
// 4. repair_workspace
// ---------------------------------------------------------------------------

async function planWorkspaceRepair(adapter, proposal, binding = null) {
  const doCharOrder = Boolean(proposal.checkCharOrder);
  const doOrphanLore = Boolean(proposal.fixOrphanLore);
  const doChatIds = Boolean(proposal.fixMissingChatIds);
  const doRegexFlags = Boolean(proposal.fixRegexFlags);
  if (!doCharOrder && !doOrphanLore && !doChatIds && !doRegexFlags) {
    return { ok: false, error: 'repair_workspace에는 checkCharOrder, fixOrphanLore, fixMissingChatIds, fixRegexFlags 중 하나 이상을 true로 지정해야 합니다.' };
  }
  if (doCharOrder && (!adapter.hasCapability('checkCharOrder') || typeof adapter.api?.checkCharOrder !== 'function')) {
    return { ok: false, error: '현재 호스트는 checkCharOrder API를 지원하지 않습니다.' };
  }

  const actions = [];
  const beforeLines = [];
  const afterLines = [];
  let charBundle = null;
  let chatBundle = null;
  let beforeCharOrder = null;

  if (doCharOrder) {
    const db = (await adapter.readDbSubset(['characterOrder'])) || {};
    beforeCharOrder = Array.isArray(db.characterOrder) ? clone(db.characterOrder) : null;
    actions.push('checkCharOrder');
    beforeLines.push(`characterOrder: ${beforeCharOrder ? `${beforeCharOrder.length}개 항목` : '(조회 불가)'}`);
    afterLines.push('characterOrder: 호스트 checkCharOrder()로 정합성 복구');
  }

  if (doOrphanLore || doChatIds || doRegexFlags) {
    const resolved = await adapter._resolveTargetCharacter(proposal, binding, '적용');
    const { char, charIndex, crossCharacter } = resolved;
    const nextChar = clone(char);
    let charChanged = false;

    if (doOrphanLore) {
      const orphans = findOrphanLoreIndices(nextChar.globalLore);
      if (orphans.length > 0) {
        for (const i of orphans) nextChar.globalLore[i].folder = '';
        charChanged = true;
        actions.push(`charOrphanLore(${orphans.length})`);
        beforeLines.push(`캐릭터 고아 로어북 ${orphans.length}건 (깨진 folder 참조)`);
        afterLines.push(`캐릭터 고아 로어북 ${orphans.length}건 → 루트로 복구`);
      }
      // Also check target chat localLore if available
      try {
        const chatRes = await adapter._resolveTargetChat(proposal, binding, '적용');
        if (chatRes?.chat && Array.isArray(chatRes.chat.localLore)) {
          const chatOrphans = findOrphanLoreIndices(chatRes.chat.localLore);
          if (chatOrphans.length > 0) {
            const nextChat = clone(chatRes.chat);
            for (const i of chatOrphans) nextChat.localLore[i].folder = '';
            chatBundle = { ...chatRes, nextChat, chatOrphans };
            actions.push(`chatOrphanLore(${chatOrphans.length})`);
            beforeLines.push(`채팅 고아 로어북 ${chatOrphans.length}건 (깨진 folder 참조)`);
            afterLines.push(`채팅 고아 로어북 ${chatOrphans.length}건 → 루트로 복구`);
          }
        }
      } catch {}
    }

    if (doChatIds && Array.isArray(nextChar.chats)) {
      let fixed = 0;
      for (const c of nextChar.chats) {
        if (c && !c._placeholder && (!c.id || typeof c.id !== 'string')) {
          c.id = makeUuid();
          fixed++;
        }
      }
      if (fixed > 0) {
        charChanged = true;
        actions.push(`missingChatIds(${fixed})`);
        beforeLines.push(`chat.id 누락 채팅 ${fixed}건`);
        afterLines.push(`채팅 ${fixed}건에 UUID chat.id 부여`);
      }
    }

    if (doRegexFlags && Array.isArray(nextChar.customscript)) {
      let fixed = 0;
      for (const rx of nextChar.customscript) {
        if (rx && hasInvalidRegexFlags(rx.flag)) {
          rx.flag = cleanRegexFlags(rx.flag);
          fixed++;
        }
      }
      if (fixed > 0) {
        charChanged = true;
        actions.push(`invalidRegexFlags(${fixed})`);
        beforeLines.push(`잘못된 정규식 플래그 ${fixed}건`);
        afterLines.push(`정규식 플래그 ${fixed}건 정화 완료`);
      }
    }

    if (charChanged) {
      charBundle = { char, charIndex, crossCharacter, nextChar };
    }
  }

  if (actions.length === 0) {
    return { ok: false, error: '수리가 필요한 워크스페이스 이상 항목이 발견되지 않았습니다.' };
  }

  const crossPrefix = charBundle
    ? adapter._formatCrossPrefix({ char: charBundle.char, charIndex: charBundle.charIndex, crossCharacter: charBundle.crossCharacter })
    : '';
  return {
    ok: true,
    doCharOrder,
    beforeCharOrder,
    charBundle,
    chatBundle,
    actions,
    label: `${crossPrefix}워크스페이스 수리 (${actions.join(', ')})`,
    before: beforeLines.join('\n'),
    after: afterLines.join('\n'),
    hostBinding: charBundle ? { charIndex: charBundle.charIndex, crossCharacter: charBundle.crossCharacter } : null,
  };
}

// ---------------------------------------------------------------------------
// 5. manage_chat_messages
// ---------------------------------------------------------------------------

async function planManageChatMessages(adapter, proposal, binding = null) {
  const op = String(proposal.operation || '').trim();
  if (!['edit', 'toggle_disabled', 'bookmark', 'delete'].includes(op)) {
    return { ok: false, error: 'manage_chat_messages의 operation은 edit, toggle_disabled, bookmark, delete 중 하나여야 합니다.' };
  }
  const msgIdx = proposal.messageIndex;
  if (!Number.isInteger(msgIdx) || msgIdx < 0) {
    return { ok: false, error: 'manage_chat_messages에는 0 이상의 정수 messageIndex가 필요합니다.' };
  }
  const resolved = await adapter._resolveTargetChat(proposal, binding, '적용');
  const { char, charIndex, chat, chatIndex, crossCharacter, crossChat } = resolved;
  if (chat?._placeholder || (Array.isArray(chat?.message) && chat.message.length === 1 && chat.message[0]?.data === '[Cold Storage]')) {
    return { ok: false, error: '콜드 스토리지에 보관된 채팅 메시지는 RisuAI에서 먼저 해당 채팅을 연 뒤 수정하세요.' };
  }
  if (chat && Object.hasOwn(chat, 'message') && chat.message === undefined) {
    throw adapter.targetChangedError('채팅 메시지 목록이 JSON으로 무손실 복원할 수 없는 undefined 속성이라 작업을 중단했습니다.');
  }
  if (hasSparseHole(chat?.message)) {
    throw adapter.targetChangedError('채팅 메시지 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.');
  }
  const messages = Array.isArray(chat?.message) ? chat.message : [];
  if (msgIdx >= messages.length) {
    return { ok: false, error: `메시지 #${msgIdx + 1}을(를) 찾을 수 없습니다(총 ${messages.length}개).` };
  }
  const targetMsg = messages[msgIdx];
  if (!targetMsg || typeof targetMsg !== 'object') {
    throw adapter.targetChangedError(`메시지 #${msgIdx + 1} 항목 형식이 호환되지 않아 작업을 중단했습니다.`);
  }
  if (binding?.pinnedMessage) {
    adapter.verifyMessagePin(chat, msgIdx, binding.pinnedMessage, '적용');
  }
  const pinnedMessage = binding?.pinnedMessage || adapter.buildMessagePin(chat, msgIdx);
  if (typeof proposal.expectedSnippet === 'string' && proposal.expectedSnippet.trim()) {
    if (!String(targetMsg?.data ?? '').includes(proposal.expectedSnippet.trim())) {
      return { ok: false, error: `메시지 #${msgIdx + 1}의 내용이 지정된 expectedSnippet과 일치하지 않아 중단했습니다.` };
    }
  }

  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
  let nextChat;
  let label;
  let before;
  let after;

  if (op === 'edit') {
    if (typeof proposal.content !== 'string') {
      return { ok: false, error: '메시지 편집(edit)에는 content 문자열이 필요합니다.' };
    }
    if (hasOwnNonJsonLosslessField(targetMsg, 'data')) {
      throw adapter.targetChangedError('메시지 본문 형식이 JSON으로 무손실 복원할 수 없어 편집을 중단했습니다.');
    }
    before = String(targetMsg.data ?? '');
    after = proposal.content;
    const nextMessages = messages.map((m, i) => (i === msgIdx ? { ...m, data: proposal.content } : m));
    nextChat = { ...chat, message: nextMessages };
    label = `${crossPrefix}메시지 #${msgIdx + 1} (${targetMsg.role || 'char'}) 편집`;
  } else if (op === 'toggle_disabled') {
    if (hasOwnNonJsonLosslessField(targetMsg, 'disabled')) {
      throw adapter.targetChangedError('메시지 비활성화 속성 형식이 JSON으로 무손실 복원할 수 없어 수정을 중단했습니다.');
    }
    const nextDisabled = proposal.disabled === 'allBefore'
      ? 'allBefore'
      : (proposal.disabled !== undefined ? Boolean(proposal.disabled) : !Boolean(targetMsg.disabled));
    before = `disabled: ${JSON.stringify(targetMsg.disabled ?? false)}\n내용: ${snippetOf(targetMsg.data)}`;
    after = `disabled: ${JSON.stringify(nextDisabled)}\n내용: ${snippetOf(targetMsg.data)}`;
    const nextMessages = messages.map((m, i) => (i === msgIdx ? { ...m, disabled: nextDisabled } : m));
    nextChat = { ...chat, message: nextMessages };
    label = `${crossPrefix}메시지 #${msgIdx + 1} ${nextDisabled ? '비활성화' : '활성화'}`;
  } else if (op === 'bookmark') {
    if (
      hasOwnNonJsonLosslessField(targetMsg, 'bookmarked') ||
      (typeof proposal.bookmarkNote === 'string' && hasOwnNonJsonLosslessField(targetMsg, 'bookmarkNote'))
    ) {
      throw adapter.targetChangedError('메시지 북마크 속성 형식이 JSON으로 무손실 복원할 수 없어 수정을 중단했습니다.');
    }
    const currentBm = Boolean(targetMsg.isComment || targetMsg.bookmarked);
    const nextBm = proposal.bookmarked !== undefined ? Boolean(proposal.bookmarked) : !currentBm;
    before = `bookmarked: ${currentBm}\n내용: ${snippetOf(targetMsg.data)}`;
    after = `bookmarked: ${nextBm}\n내용: ${snippetOf(targetMsg.data)}`;
    const nextMessages = messages.map((m, i) =>
      i === msgIdx
        ? {
            ...m,
            bookmarked: nextBm,
            ...(typeof proposal.bookmarkNote === 'string' ? { bookmarkNote: proposal.bookmarkNote } : {}),
          }
        : m
    );
    nextChat = { ...chat, message: nextMessages };
    label = `${crossPrefix}메시지 #${msgIdx + 1} 북마크 ${nextBm ? '설정' : '해제'}`;
  } else if (op === 'delete') {
    if (hasNonJsonLosslessValue(targetMsg)) {
      throw adapter.targetChangedError('메시지 항목에 JSON으로 무손실 복원할 수 없는 특수 데이터가 포함되어 있어 삭제를 중단했습니다.');
    }
    before = `[#${msgIdx + 1} · ${targetMsg.role || 'char'}${targetMsg.chatId ? ` · id:${targetMsg.chatId}` : ''}]\n${String(targetMsg.data ?? '')}`;
    after = '(메시지 삭제됨 — 되돌리기로 정확히 복원 가능)';
    const nextMessages = messages.filter((_, i) => i !== msgIdx);
    nextChat = { ...chat, message: nextMessages };
    label = `${crossPrefix}메시지 #${msgIdx + 1} 삭제 (${snippetOf(targetMsg.data, 24)})`;
  }

  return {
    ok: true,
    op,
    msgIdx,
    pinnedMessage,
    char,
    charIndex,
    chat,
    chatIndex,
    crossCharacter,
    crossChat,
    nextChat,
    label,
    before,
    after,
    hostBinding: {
      charIndex,
      chatIndex,
      ...adapter.getChatBindingIdentity(chat, chatIndex, char),
      ...adapter.getCharIdentity(char),
      ...(pinnedMessage ? { pinnedMessage } : {}),
      ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
      ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 6. update_memory (HypaV3 / HypaV2 / Supa)
// ---------------------------------------------------------------------------

function isPlainMemoryObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return true;
  // Accept cross-realm plain objects (e.g. VM/iframe host `{}` whose prototype is the host
  // realm's `Object.prototype`) while still rejecting `Map`, `Set`, `Date`, `RegExp`, custom classes, etc.
  return (
    Object.getPrototypeOf(proto) === null &&
    typeof proto.constructor === 'function' &&
    proto.constructor.name === 'Object' &&
    proto.constructor.prototype === proto &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

/**
 * Returns `true` when `value` contains any non-JSON-lossless value (`Map`, `Set`, `Date`,
 * `RegExp`, `BigInt`, `Symbol`, `Function`, `NaN`/`Infinity`/`-0`, nested `undefined` properties
 * or array elements, sparse array holes, custom class instances, or circular references) that the
 * JSON-serialisable Undo journal cannot losslessly restore (R26 H3, R27).
 */
function hasNonJsonLosslessValue(value, seen = new Set(), isRoot = true) {
  if (value === null) return false;
  if (value === undefined) return !isRoot;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return false;
  if (t === 'number') return !Number.isFinite(value) || Object.is(value, -0);
  if (t !== 'object') return true;
  if (seen.has(value)) return true;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) return true;
        if (hasNonJsonLosslessValue(value[i], seen, false)) return true;
      }
      return false;
    }
    if (!isPlainMemoryObject(value)) return true;
    for (const k of Object.keys(value)) {
      if (hasNonJsonLosslessValue(value[k], seen, false)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function hasOwnNonJsonLosslessField(obj, key) {
  if (!obj || typeof obj !== 'object') return false;
  if (!Object.hasOwn(obj, key)) return false;
  return hasNonJsonLosslessValue(obj[key], new Set(), false);
}

/**
 * Validates raw (pre-clone) HypaV3 container shape so non-plain containers like `Map` / `Set`
 * are rejected with `TARGET_CHANGED` before any cloning or mutation can erase them (R25 H3).
 */
function assertValidHypaV3Container(chatObj, adapter, contextLabel = '') {
  if (chatObj && Object.hasOwn(chatObj, 'hypaV3Data') && chatObj.hypaV3Data === undefined) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV3 메모리 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV3 메모리 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
  const data = chatObj?.hypaV3Data;
  if (data === undefined || data === null) return;
  if (!isPlainMemoryObject(data)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV3 메모리 데이터 형식이 변경되거나 호환되지 않아 작업을 중단했습니다. 다시 시도해 주세요.`
        : 'HypaV3 메모리 데이터 형식이 호환되지 않아 작업을 중단했습니다.'
    );
  }
  if (Object.hasOwn(data, 'summaries') && data.summaries === undefined) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV3 요약 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV3 요약 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
  const summaries = data.summaries;
  if (summaries !== undefined && summaries !== null && !Array.isArray(summaries)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV3 요약 목록 형식이 변경되거나 호환되지 않아 작업을 중단했습니다. 다시 시도해 주세요.`
        : 'HypaV3 요약 목록 형식이 호환되지 않아 작업을 중단했습니다.'
    );
  }
  if (Array.isArray(summaries) && hasSparseHole(summaries)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV3 요약 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV3 요약 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
}

function assertValidHypaV2Container(chatObj, adapter, contextLabel = '') {
  if (chatObj && Object.hasOwn(chatObj, 'hypaV2Data') && chatObj.hypaV2Data === undefined) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV2 메모리 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV2 메모리 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
  const rawV2 = chatObj?.hypaV2Data;
  if (rawV2 === undefined || rawV2 === null) return;
  if (!isPlainMemoryObject(rawV2)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV2 메모리 데이터 형식이 변경되거나 호환되지 않아 작업을 중단했습니다.`
        : 'HypaV2 메모리 데이터 형식이 호환되지 않아 작업을 중단했습니다.'
    );
  }
  if (Object.hasOwn(rawV2, 'chunks') && rawV2.chunks === undefined) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV2 청크 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV2 청크 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
  if (rawV2.chunks !== undefined && rawV2.chunks !== null && !Array.isArray(rawV2.chunks)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV2 청크 목록 형식이 변경되거나 호환되지 않아 작업을 중단했습니다.`
        : 'HypaV2 청크 목록 형식이 호환되지 않아 작업을 중단했습니다.'
    );
  }
  if (Array.isArray(rawV2.chunks) && hasSparseHole(rawV2.chunks)) {
    throw adapter.targetChangedError(
      contextLabel
        ? `${contextLabel} HypaV2 청크 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.`
        : 'HypaV2 청크 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.'
    );
  }
}

/** @returns {Promise<HostActionResult>} */
async function planUpdateMemory(adapter, proposal, binding = null) {
  const memoryType = String(proposal.memoryType || 'supa').trim();
  if (!['supa', 'hypaV3', 'hypaV2'].includes(memoryType)) {
    return { ok: false, error: 'update_memory의 memoryType은 supa, hypaV3, hypaV2 중 하나여야 합니다.' };
  }
  const resolved = await adapter._resolveTargetChat(proposal, binding, '적용');
  const { char, charIndex, chat, chatIndex, crossCharacter, crossChat } = resolved;
  if (memoryType === 'hypaV3') {
    assertValidHypaV3Container(chat, adapter);
  }
  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, chat, chatIndex, crossCharacter, crossChat });
  // Use targeted spine copying instead of `JSON.parse(JSON.stringify(chat))` so untouched
  // structured values (`Map`/`Set` in `metrics`, other summaries, or unrelated chat fields)
  // are preserved verbatim without silent data loss (R26 H3).
  let nextChat;
  let label;
  let before;
  let after;
  let notice = '';
  let memOp = 'edit';
  let targetSummaryIndex = null;
  let pinnedMemory = null;
  let addedEntry = null;

  if (memoryType === 'supa') {
    if (typeof proposal.text !== 'string') {
      return { ok: false, error: 'supa 메모리 수정에는 text 문자열이 필요합니다.' };
    }
    if (hasOwnNonJsonLosslessField(chat, 'supaMemoryData')) {
      throw adapter.targetChangedError('Supa 메모리 데이터에 JSON으로 무손실 복원할 수 없는 특수 데이터(Map/Set 등)가 포함되어 있어 수정을 중단했습니다.');
    }
    if (binding?.pinnedMemory) {
      adapter.verifyMemoryPin(chat, binding.pinnedMemory, '적용');
    }
    pinnedMemory = binding?.pinnedMemory || adapter.buildMemoryPin(chat, 'supa');
    before = String(chat.supaMemoryData ?? '');
    after = proposal.text;
    nextChat = { ...chat, supaMemoryData: proposal.text };
    label = `${crossPrefix}Supa 메모리 요약 수정`;
  } else if (memoryType === 'hypaV3') {
    notice = '⚠️ HypaV3 임베딩 안내: 요약 본문·중요도만 수정되며 기존 검색 임베딩 벡터는 플러그인이 재계산하지 않아 일시적으로 어긋날 수 있습니다.';
    const baseHypa = chat.hypaV3Data === undefined || chat.hypaV3Data === null
      ? { summaries: [], metrics: {} }
      : chat.hypaV3Data;
    const baseSummaries = Array.isArray(baseHypa.summaries) ? baseHypa.summaries : [];
    const op = String(proposal.operation || (Number.isInteger(proposal.summaryIndex) ? 'edit' : 'add')).trim();
    memOp = op;

    if (op === 'add') {
      if (typeof proposal.text !== 'string' || !proposal.text.trim()) {
        return { ok: false, error: 'HypaV3 요약 추가에는 text 문자열이 필요합니다.' };
      }
      const entry = {
        text: proposal.text,
        chatMemos: Array.isArray(proposal.chatMemos) ? proposal.chatMemos.map(String) : [],
        isImportant: Boolean(proposal.isImportant),
        ...(Array.isArray(proposal.tags) ? { tags: proposal.tags.map(String) } : {}),
      };
      before = `(기존 요약 ${baseSummaries.length}개)`;
      after = `${JSON.stringify(entry, null, 2)}\n\n${notice}`;
      const nextSummaries = [...baseSummaries, entry];
      nextChat = { ...chat, hypaV3Data: { ...baseHypa, summaries: nextSummaries } };
      addedEntry = entry;
      targetSummaryIndex = nextSummaries.length - 1;
      label = `${crossPrefix}HypaV3 요약 추가 (#${nextSummaries.length})`;
    } else {
      const idx = proposal.summaryIndex;
      if (!Number.isInteger(idx) || idx < 0 || idx >= baseSummaries.length) {
        return { ok: false, error: `HypaV3 요약 #${Number.isInteger(idx) ? idx + 1 : '?'}을(를) 찾을 수 없습니다(총 ${baseSummaries.length}개).` };
      }
      targetSummaryIndex = idx;
      if (binding?.pinnedMemory) {
        adapter.verifyMemoryPin(chat, binding.pinnedMemory, '적용');
      }
      pinnedMemory = binding?.pinnedMemory || adapter.buildMemoryPin(chat, 'hypaV3', idx);
      const cur = baseSummaries[idx];
      if (!isPlainMemoryObject(cur)) {
        throw adapter.targetChangedError('HypaV3 요약 항목 형식이 호환되지 않아 작업을 중단했습니다.');
      }
      if (op === 'remove') {
        if (hasNonJsonLosslessValue(cur)) {
          throw adapter.targetChangedError('HypaV3 요약 항목에 JSON으로 무손실 복원할 수 없는 특수 데이터(Map/Set 등)가 포함되어 있어 삭제를 중단했습니다.');
        }
        before = JSON.stringify(cur, null, 2);
        const nextSummaries = baseSummaries.filter((_, i) => i !== idx);
        nextChat = { ...chat, hypaV3Data: { ...baseHypa, summaries: nextSummaries } };
        after = `(요약 #${idx + 1} 삭제됨)\n\n${notice}`;
        label = `${crossPrefix}HypaV3 요약 #${idx + 1} 삭제`;
      } else {
        if (typeof proposal.text === 'string' && hasOwnNonJsonLosslessField(cur, 'text')) {
          throw adapter.targetChangedError('HypaV3 요약 본문 형식이 JSON으로 무손실 복원할 수 없어 수정을 중단했습니다.');
        }
        if (proposal.isImportant !== undefined && hasOwnNonJsonLosslessField(cur, 'isImportant')) {
          throw adapter.targetChangedError('HypaV3 요약 중요도 형식이 JSON으로 무손실 복원할 수 없어 수정을 중단했습니다.');
        }
        if (Array.isArray(proposal.tags) && hasOwnNonJsonLosslessField(cur, 'tags')) {
          throw adapter.targetChangedError('HypaV3 요약 태그 형식이 JSON으로 무손실 복원할 수 없어 수정을 중단했습니다.');
        }
        before = JSON.stringify(cur, null, 2);
        const nextEntry = {
          ...cur,
          ...(typeof proposal.text === 'string' ? { text: proposal.text } : {}),
          ...(proposal.isImportant !== undefined ? { isImportant: Boolean(proposal.isImportant) } : {}),
          ...(Array.isArray(proposal.tags) ? { tags: proposal.tags.map(String) } : {}),
        };
        const nextSummaries = baseSummaries.map((s, i) => (i === idx ? nextEntry : s));
        nextChat = { ...chat, hypaV3Data: { ...baseHypa, summaries: nextSummaries } };
        after = `${JSON.stringify(nextEntry, null, 2)}\n\n${notice}`;
        label = `${crossPrefix}HypaV3 요약 #${idx + 1} 수정`;
      }
    }
  } else if (memoryType === 'hypaV2') {
    notice = '⚠️ HypaV2 임베딩 안내: 청크 본문만 수정되며 임베딩 벡터는 재계산되지 않아 검색 결과와 일시적으로 어긋날 수 있습니다.';
    assertValidHypaV2Container(chat, adapter);
    const rawV2 = chat.hypaV2Data;
    const baseV2 = rawV2 ?? { chunks: [], mainChunks: [], lastMainChunkID: 0 };
    const baseChunks = Array.isArray(baseV2.chunks) ? baseV2.chunks : [];
    const idx = proposal.summaryIndex;
    if (!Number.isInteger(idx) || idx < 0 || idx >= baseChunks.length) {
      return { ok: false, error: `HypaV2 청크 #${Number.isInteger(idx) ? idx + 1 : '?'}을(를) 찾을 수 없습니다(총 ${baseChunks.length}개).` };
    }
    if (typeof proposal.text !== 'string') {
      return { ok: false, error: 'HypaV2 청크 수정에는 text 문자열이 필요합니다.' };
    }
    targetSummaryIndex = idx;
    if (binding?.pinnedMemory) {
      adapter.verifyMemoryPin(chat, binding.pinnedMemory, '적용');
    }
    pinnedMemory = binding?.pinnedMemory || adapter.buildMemoryPin(chat, 'hypaV2', idx);
    const curChunk = baseChunks[idx];
    if (!isPlainMemoryObject(curChunk) || hasOwnNonJsonLosslessField(curChunk, 'text')) {
      throw adapter.targetChangedError('HypaV2 청크 본문에 JSON으로 무손실 복원할 수 없는 특수 데이터(Map/Set 등)가 포함되어 있어 수정을 중단했습니다.');
    }
    before = String(curChunk?.text ?? '');
    const nextChunks = baseChunks.map((c, i) => (i === idx ? { ...c, text: proposal.text } : c));
    nextChat = { ...chat, hypaV2Data: { ...baseV2, chunks: nextChunks } };
    after = `${proposal.text}\n\n${notice}`;
    label = `${crossPrefix}HypaV2 요약 청크 #${idx + 1} 수정`;
  }

  return {
    ok: true,
    memoryType,
    op: memOp,
    summaryIndex: targetSummaryIndex,
    pinnedMemory,
    ...(addedEntry ? { addedEntry } : {}),
    char,
    charIndex,
    chat,
    chatIndex,
    crossCharacter,
    crossChat,
    nextChat,
    label,
    before,
    after,
    notice,
    hostBinding: {
      charIndex,
      chatIndex,
      ...adapter.getChatBindingIdentity(chat, chatIndex, char),
      ...adapter.getCharIdentity(char),
      ...(pinnedMemory ? { pinnedMemory } : {}),
      ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
      ...(crossChat ? { targetChatIndex: chatIndex, crossChat: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 7. update_onboarding (canonical v2026.12.240 CharacterOnboarding + legacy fields[])
// ---------------------------------------------------------------------------

function mapLegacyFieldToQuestion(field, id) {
  const fType = String(field.type || 'text').trim();
  const qType = (fType === 'select' || fType === 'radio')
    ? 'single'
    : fType === 'checkbox'
      ? 'multiple'
      : 'text';
  const rawOpts = Array.isArray(field.options) ? field.options : [];
  const options = rawOpts.map(o => (
    o && typeof o === 'object'
      ? { label: String(o.label ?? o.value ?? ''), value: String(o.value ?? o.label ?? '') }
      : { label: String(o), value: String(o) }
  ));
  return {
    id,
    title: String(field.label || field.title || field.id || id).trim(),
    description: typeof field.description === 'string' ? field.description : '',
    type: qType,
    varName: typeof field.varName === 'string' && field.varName.trim() ? field.varName.trim() : String(field.id || '').trim(),
    required: Boolean(field.required),
    placeholder: typeof field.placeholder === 'string' ? field.placeholder : (field.defaultValue !== undefined ? String(field.defaultValue) : ''),
    options: qType === 'text' ? [] : options,
  };
}

function normalizeOnboardingQuestionInput(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'onboarding questions 항목은 JSON 객체여야 합니다.' };
  }
  const qType = String(raw.type || 'single').trim();
  if (!ALLOWED_ONBOARDING_QUESTION_TYPES.has(qType)) {
    return { ok: false, error: `지원하지 않는 온보딩 질문 type입니다: "${qType}" (허용: single, multiple, text)` };
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fallbackId;
  const rawOpts = Array.isArray(raw.options) ? raw.options : [];
  const options = rawOpts
    .filter(o => o !== null && o !== undefined)
    .map(o => (
      o && typeof o === 'object'
        ? { label: String(o.label ?? o.value ?? ''), value: String(o.value ?? '') }
        : { label: String(o), value: String(o) }
    ));
  return {
    ok: true,
    question: {
      id,
      title: String(raw.title ?? raw.label ?? '').trim(),
      description: typeof raw.description === 'string' ? raw.description : '',
      type: qType,
      varName: typeof raw.varName === 'string' ? raw.varName.trim() : '',
      required: raw.required === true,
      placeholder: typeof raw.placeholder === 'string' ? raw.placeholder : '',
      options,
    },
  };
}

function canonicalOnboardingFingerprint(onb) {
  return hashTextExactLocal(JSON.stringify(onb && typeof onb === 'object' ? onb : null));
}

function detectOnboardingHtmlWarning(htmlText, label) {
  const s = String(htmlText || '');
  if (!s.trim()) return null;
  const flags = [];
  if (/<script\b|\bon[a-z]+\s*=|javascript:/i.test(s)) flags.push('활성 스크립트/이벤트 속성');
  if (/(?:src|href|url\s*\()\s*(?:=\s*["']?)?https?:\/\//i.test(s)) flags.push('외부 http(s) 리소스');
  if (/risu-change-var-name/i.test(s)) flags.push('채팅 변수 직접 변경 속성(risu-change-var-name)');
  if (flags.length === 0) return null;
  return `${label}에 ${flags.join(', ')}이(가) 포함되어 있습니다. 적용 전 HTML 내용을 확인하세요.`;
}

/** @returns {Promise<any>} */
async function planUpdateOnboarding(adapter, proposal, binding = null) {
  const resolved = await adapter._resolveTargetCharacter(proposal, binding, '적용');
  const { char, charIndex, crossCharacter } = resolved;
  if (char?.type === 'group') {
    return { ok: false, error: 'update_onboarding은 일반 단일 캐릭터에만 사용할 수 있습니다(그룹챗 미지원).' };
  }
  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, crossCharacter });

  const hasRawPrev = Boolean(char.onboarding && typeof char.onboarding === 'object');
  const prevFingerprint = canonicalOnboardingFingerprint(char.onboarding ?? null);
  if (binding?.beforeOnboardingHash && prevFingerprint !== binding.beforeOnboardingHash) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      error: '미리보기 이후 캐릭터의 온보딩 설정이 변경되어 덮어쓰기를 중단했습니다. 다시 요청해 주세요.',
    };
  }

  const prev = hasRawPrev
    ? clone(char.onboarding)
    : {
        enabled: false,
        mode: 'form',
        title: '',
        description: '',
        questions: [],
        html: '',
        fullCustomHTML: false,
        floatingButton: false,
        floatingButtonHTML: '',
      };
  const next = clone(prev);

  if (proposal.mode !== undefined) {
    const mode = String(proposal.mode).trim();
    if (!ALLOWED_ONBOARDING_MODES.has(mode)) {
      return { ok: false, error: `지원하지 않는 온보딩 mode입니다: "${mode}" (허용: form, html)` };
    }
    next.mode = mode;
  }
  if (proposal.enabled !== undefined) next.enabled = Boolean(proposal.enabled);
  if (typeof proposal.title === 'string') next.title = proposal.title;
  if (typeof proposal.description === 'string') next.description = proposal.description;
  if (typeof proposal.html === 'string') next.html = proposal.html;
  if (proposal.fullCustomHTML !== undefined) next.fullCustomHTML = Boolean(proposal.fullCustomHTML);
  if (proposal.floatingButton !== undefined) next.floatingButton = Boolean(proposal.floatingButton);
  if (typeof proposal.floatingButtonHTML === 'string') next.floatingButtonHTML = proposal.floatingButtonHTML;

  const generatedQuestionIds = Array.isArray(binding?.generatedQuestionIds)
    ? [...binding.generatedQuestionIds]
    : [];
  let genCursor = 0;
  const allocQuestionId = (hintPrefix = 'q') => {
    if (genCursor < generatedQuestionIds.length && generatedQuestionIds[genCursor]) {
      return generatedQuestionIds[genCursor++];
    }
    const fresh = makeStableId(hintPrefix);
    generatedQuestionIds.push(fresh);
    genCursor++;
    return fresh;
  };

  if (Array.isArray(proposal.questions)) {
    const normalized = [];
    const seenIds = new Set();
    for (const q of proposal.questions) {
      const qRes = normalizeOnboardingQuestionInput(q, allocQuestionId('onb-q'));
      if (!qRes.ok) return qRes;
      if (seenIds.has(qRes.question.id)) {
        return { ok: false, error: `온보딩 질문 ID가 중복되었습니다: "${qRes.question.id}"` };
      }
      seenIds.add(qRes.question.id);
      normalized.push(qRes.question);
    }
    if (proposal.merge === true && Array.isArray(next.questions)) {
      const merged = next.questions.map(item => clone(item));
      const idxById = new Map(merged.map((item, idx) => [item?.id, idx]));
      for (const nq of normalized) {
        if (idxById.has(nq.id)) {
          merged[idxById.get(nq.id)] = nq;
        } else {
          idxById.set(nq.id, merged.length);
          merged.push(nq);
        }
      }
      next.questions = merged;
    } else {
      next.questions = normalized;
    }
  }

  if (Array.isArray(proposal.fields)) {
    const normalizedFields = [];
    const seenFieldIds = new Set();
    for (const f of proposal.fields) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) {
        return { ok: false, error: 'onboarding fields 항목은 JSON 객체여야 합니다.' };
      }
      const fType = String(f.type || 'text').trim();
      if (!ALLOWED_ONBOARDING_FIELD_TYPES.has(fType)) {
        return { ok: false, error: `지원하지 않는 온보딩 필드 타입입니다: ${fType}` };
      }
      const id = String(f.id || f.varName || `field_${normalizedFields.length + 1}`).trim();
      if (seenFieldIds.has(id)) {
        return { ok: false, error: `온보딩 필드 ID가 중복되었습니다: "${id}"` };
      }
      seenFieldIds.add(id);
      const label = String(f.label || id).trim();
      normalizedFields.push({
        id,
        label,
        type: fType,
        ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
        ...(Array.isArray(f.options) ? { options: f.options.map(String) } : {}),
        ...(typeof f.varName === 'string' && f.varName.trim() ? { varName: f.varName.trim() } : {}),
        ...(typeof f.promptTemplate === 'string' ? { promptTemplate: f.promptTemplate } : {}),
      });
    }
    if (proposal.merge === true && Array.isArray(next.fields)) {
      const byId = new Map(next.fields.map(item => [item.id, item]));
      for (const nf of normalizedFields) byId.set(nf.id, nf);
      next.fields = [...byId.values()];
    } else {
      next.fields = normalizedFields;
    }
    // Reconcile legacy fields[] into canonical v2026.12.240 questions[] by stable ID
    if (!Array.isArray(proposal.questions)) {
      if (proposal.merge === true) {
        const hadCanonicalQuestions = Array.isArray(prev.questions) && prev.questions.length > 0;
        const sourceFields = hadCanonicalQuestions ? normalizedFields : next.fields;
        const existingQuestions = Array.isArray(next.questions) ? next.questions.map(item => clone(item)) : [];
        const updatedIds = new Set(normalizedFields.map(f => f.id));
        const qIdxById = new Map(existingQuestions.map((q, idx) => [q?.id, idx]));
        for (const f of sourceFields) {
          const qId = f.id || allocQuestionId('onb-q');
          const mapped = mapLegacyFieldToQuestion(f, qId);
          if (qIdxById.has(mapped.id)) {
            if (updatedIds.has(f.id)) {
              existingQuestions[qIdxById.get(mapped.id)] = mapped;
            }
          } else {
            qIdxById.set(mapped.id, existingQuestions.length);
            existingQuestions.push(mapped);
          }
        }
        next.questions = existingQuestions;
      } else {
        const prevLegacyIds = new Set((Array.isArray(prev.fields) ? prev.fields : []).map(f => f?.id).filter(Boolean));
        const mappedFields = next.fields.map(f => mapLegacyFieldToQuestion(f, f.id || allocQuestionId('onb-q')));
        const mappedIds = new Set(mappedFields.map(q => q.id));
        const preservedCanonical = (Array.isArray(prev.questions) ? prev.questions : [])
          .filter(q => q && !prevLegacyIds.has(q.id) && !mappedIds.has(q.id))
          .map(clone);
        next.questions = [...preservedCanonical, ...mappedFields];
      }
    }
  }

  // Unified ID & varName uniqueness check across both canonical questions[] and legacy fields[] paths
  if ((Array.isArray(proposal.questions) || Array.isArray(proposal.fields)) && Array.isArray(next.questions)) {
    const finalIds = new Set();
    const varOwners = new Map();
    for (const q of next.questions) {
      if (!q || typeof q !== 'object') continue;
      if (q.id) {
        if (finalIds.has(q.id)) {
          return { ok: false, error: `온보딩 질문 ID가 중복되었습니다: "${q.id}"` };
        }
        finalIds.add(q.id);
      }
      if (!q.varName) continue;
      if (varOwners.has(q.varName) && varOwners.get(q.varName) !== q.id) {
        return { ok: false, error: `서로 다른 온보딩 질문이 동일한 varName("${q.varName}")을 사용하고 있습니다.` };
      }
      varOwners.set(q.varName, q.id);
    }
  }

  const warnings = [];
  const htmlWarn = detectOnboardingHtmlWarning(next.html, '온보딩 HTML');
  if (htmlWarn) warnings.push(htmlWarn);
  const floatWarn = detectOnboardingHtmlWarning(next.floatingButtonHTML, '온보딩 플로팅 버튼 HTML');
  if (floatWarn) warnings.push(floatWarn);
  const count = Array.isArray(next.questions) && next.questions.length > 0
    ? next.questions.length
    : (Array.isArray(next.fields) ? next.fields.length : 0);
  const modeLabel = next.mode === 'html' ? 'HTML' : `폼 · 질문 ${count}개`;

  const nextChar = clone(char);
  nextChar.onboarding = next;
  return {
    ok: true,
    char,
    charIndex,
    crossCharacter,
    nextChar,
    beforeOnboardingHash: prevFingerprint,
    label: `${crossPrefix}캐릭터 온보딩 설정 (${modeLabel})`,
    before: JSON.stringify(prev, null, 2),
    after: JSON.stringify(next, null, 2),
    ...(warnings.length > 0 ? { warning: warnings.join('\n') } : {}),
    hostBinding: {
      charIndex,
      crossCharacter,
      ...(typeof adapter.getCharIdentity === 'function' ? adapter.getCharIdentity(char) : {}),
      beforeOnboardingHash: prevFingerprint,
      ...(generatedQuestionIds.length > 0 ? { generatedQuestionIds } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 7b. upsert_plugin (API v3 Plugin authoring, validation, export & safe install)
// ---------------------------------------------------------------------------

/** @returns {Promise<any>} */
async function planUpsertPlugin(adapter, proposal, target = null, binding = null, options = {}) {
  if (
    Object.hasOwn(proposal, 'hostBinding') ||
    Object.hasOwn(proposal, 'beforeScriptHash') ||
    Object.hasOwn(proposal, 'afterScriptHash') ||
    Object.hasOwn(proposal, 'realArg')
  ) {
    return { ok: false, error: '보안상 제안에서 hostBinding·해시·realArg 값을 직접 지정할 수 없습니다.' };
  }

  const hasEdits = proposal.edits !== undefined;
  const hasFull = proposal.code !== undefined || proposal.content !== undefined;
  if (hasEdits && hasFull) {
    return { ok: false, error: 'upsert_plugin에서 edits(부분 편집)와 code/content(전체 교체)를 동시에 지정할 수 없습니다.' };
  }
  if (!hasEdits && !hasFull) {
    return { ok: false, error: 'upsert_plugin에는 code(또는 content) 문자열이나 edits 배열이 필요합니다.' };
  }
  const rawFull = hasFull
    ? (typeof proposal.code === 'string' ? proposal.code : proposal.content)
    : '';
  if (hasFull && typeof rawFull !== 'string') {
    return { ok: false, error: 'upsert_plugin의 code/content는 문자열이어야 합니다.' };
  }

  // Collect explicit target names and reject any disagreement
  const explicitBindingName = typeof binding?.pluginName === 'string' && binding.pluginName.trim() ? binding.pluginName.trim() : null;
  const explicitProposalName = typeof proposal.pluginName === 'string' && proposal.pluginName.trim() ? proposal.pluginName.trim() : null;
  const explicitTargetName = typeof target?.pluginName === 'string' && target.pluginName.trim() ? target.pluginName.trim() : null;
  const distinctNames = new Set([explicitBindingName, explicitProposalName, explicitTargetName].filter(Boolean));
  if (distinctNames.size > 1) {
    return {
      ok: false,
      error: `대상 플러그인 이름이 서로 일치하지 않습니다: ${[...distinctNames].join(' vs ')}`,
    };
  }
  let targetName = explicitBindingName || explicitProposalName || explicitTargetName || null;
  if (!targetName && hasFull) {
    const preParsed = parsePluginHeaders(rawFull);
    targetName = preParsed.meta?.name ? preParsed.meta.name.trim() : null;
  }
  if (!targetName) {
    return { ok: false, error: '대상 플러그인 이름을 확인할 수 없습니다. 코드 상단에 이름 헤더(// + @name)를 포함하거나 pluginName을 지정하세요.' };
  }
  if (isOwnPluginName(targetName, OWN_PLUGIN_NAMES)) {
    return {
      ok: false,
      error: `보안상 RisuHelper 자기 자신("${targetName}")을 덮어쓰는 플러그인 작업은 차단됩니다.`,
    };
  }

  const loaded = await adapter.readPluginByName(targetName);
  if (loaded.duplicate) {
    return { ok: false, error: loaded.error };
  }
  const exists = Boolean(loaded.ok);
  let operation = binding?.pluginOperation || (exists ? 'update' : 'create');

  if (operation === 'create' && exists) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      error: `신규 설치하려는 이름("${targetName}")의 플러그인이 이미 설치되어 있습니다. 덮어쓰려면 목록에서 선택해 업데이트로 다시 요청하세요.`,
    };
  }
  if (operation === 'update' && !exists) {
    if (loaded.permissionDenied) {
      return { ok: false, error: loaded.error };
    }
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      error: `수정 대상 플러그인("${targetName}")이 삭제되었거나 찾을 수 없습니다. 다시 요청해 주세요.`,
    };
  }
  if (operation === 'update' && loaded.meta && !loaded.meta.isV3) {
    return {
      ok: false,
      error: `플러그인("${targetName}")은 API v${loaded.meta.version || '?'}이라 수정/설치할 수 없습니다. API v3.0 플러그인만 지원합니다.`,
    };
  }

  const beforeScript = exists ? loaded.script : '';
  const beforeScriptHash = exists ? loaded.scriptHash : null;
  if (binding?.beforeScriptHash && beforeScriptHash !== binding.beforeScriptHash) {
    return {
      ok: false,
      code: 'TARGET_CHANGED',
      error: `미리보기 이후 "${targetName}" 플러그인 코드가 변경되어 작업을 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`,
    };
  }
  if (!binding) {
    const reqBinding = options?.requestBinding || target?.requestBinding || null;
    if (reqBinding?.pluginName === targetName && reqBinding?.pluginScriptHash) {
      if (!exists || beforeScriptHash !== reqBinding.pluginScriptHash) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `요청 시점 이후 "${targetName}" 플러그인 코드가 변경되어 미리보기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`,
        };
      }
    }
    const itemPins = Array.isArray(options?.readItemPins)
      ? options.readItemPins
      : (Array.isArray(reqBinding?.readItemPins) ? reqBinding.readItemPins : []);
    const matchingPins = itemPins.filter(p => p && p.kind === 'plugin' && p.pluginName === targetName && p.contentHash);
    if (matchingPins.length > 0) {
      const latestPin = matchingPins[matchingPins.length - 1];
      if (!exists || beforeScriptHash !== latestPin.contentHash) {
        return {
          ok: false,
          code: 'TARGET_CHANGED',
          error: `조회(read_item) 이후 "${targetName}" 플러그인 코드가 변경되어 미리보기를 중단했습니다. 변경된 원문을 기준으로 다시 요청해 주세요.`,
        };
      }
    }
  }

  let candidateScript = '';
  if (hasEdits) {
    if (operation !== 'update') {
      return { ok: false, error: '신규 플러그인 생성에는 edits가 아닌 전체 code/content가 필요합니다.' };
    }
    try {
      candidateScript = applyTextEdits(beforeScript, proposal.edits, `플러그인 "${targetName}"`);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  } else {
    if (operation === 'update' && beforeScript.length > 0 && typeof adapter._itemOverwriteError === 'function') {
      const unlockKey = `bound:plugin:${targetName}:${beforeScriptHash}`;
      const hasExplicitShownList = Array.isArray(target?.itemsShownFull);
      const isDirectFocus = !hasExplicitShownList && target?.targetKind === 'plugin_v3' && target?.pluginName === targetName;
      const overwriteErr = adapter._itemOverwriteError(
        [unlockKey],
        beforeScript,
        target,
        `플러그인 "${targetName}" 전체 교체`,
        { isDirectFocus }
      );
      if (overwriteErr) return { ok: false, error: overwriteErr };
    }
    candidateScript = rawFull;
  }

  const validation = validatePluginScript(candidateScript, {
    existingPlugin: exists ? { arguments: loaded.meta.arguments } : null,
    ownNames: OWN_PLUGIN_NAMES,
  });
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }
  if (validation.meta.name !== targetName) {
    return {
      ok: false,
      error: `대상 플러그인 이름("${targetName}")과 코드의 이름 헤더("${validation.meta.name}")가 일치하지 않습니다.`,
    };
  }

  const afterScriptHash = hashTextExactLocal(validation.normalizedScript);
  const eligibility = typeof adapter.verifyDirectPluginInstallEligibility === 'function'
    ? await adapter.verifyDirectPluginInstallEligibility()
    : { allowed: false, reason: '이 호스트에서는 안전한 플러그인 직접 설치를 검증할 수 없습니다.' };

  const metaChanges = [];
  if (operation === 'create') {
    metaChanges.push({ key: 'op', label: '작업', before: '(없음)', after: `신규 설치 (${targetName})` });
  } else {
    metaChanges.push({ key: 'op', label: '작업', before: `v${loaded.meta.versionOfPlugin || '0.0.0'} (${beforeScript.length.toLocaleString()}자)`, after: `업데이트 v${validation.meta.versionOfPlugin || '0.0.0'} (${validation.normalizedScript.length.toLocaleString()}자)` });
  }
  if (validation.argChanges.addedArgs.length > 0) {
    metaChanges.push({ key: 'args_add', label: '추가 인자', before: '-', after: validation.argChanges.addedArgs.join(', ') });
  }
  if (validation.argChanges.removedArgs.length > 0) {
    metaChanges.push({ key: 'args_rm', label: '제거 인자(저장값 미유지)', before: validation.argChanges.removedArgs.join(', '), after: '(제거됨)' });
  }
  if (validation.argChanges.retypedArgs.length > 0) {
    metaChanges.push({ key: 'args_retype', label: '타입 변경 인자(초기화됨)', before: validation.argChanges.retypedArgs.join(', '), after: '(초기화)' });
  }
  if (validation.argChanges.preservedArgKeys.length > 0) {
    metaChanges.push({ key: 'args_keep', label: '유지 인자(realArg 보존)', before: validation.argChanges.preservedArgKeys.join(', '), after: '유지됨' });
  }
  if (validation.risks.length > 0) {
    metaChanges.push({
      key: 'risks',
      label: '감지된 권한/위험',
      before: '-',
      after: validation.risks.map(r => `${r.severity === 'high' ? '고위험' : r.severity === 'medium' ? '주의' : '정보'}: ${r.label}`).join(' · '),
    });
  }

  const warnParts = [];
  if (!eligibility.allowed && eligibility.reason) {
    warnParts.push(eligibility.reason);
  }
  if (validation.risks.some(r => r.severity === 'high')) {
    warnParts.push('⚠️ 고위험 권한 패턴이 감지되었습니다(정적 검사는 완전한 안전을 보장하지 않습니다). 실행 전 코드를 반드시 직접 확인하세요.');
  }
  if (operation === 'create') {
    warnParts.push('신규 설치는 RisuAI 정책상 자동 되돌리기로 삭제할 수 없습니다(제거는 설정 → 플러그인에서 직접).');
  } else {
    warnParts.push('업데이트 후 RisuAI 설정 → 플러그인에서 재로딩해야 반영됩니다(기존 설정값 realArg 및 활성/비활성 상태는 호환되는 범위 내에서 유지).');
  }
  if (validation.warnings.length > 0) {
    warnParts.push(...validation.warnings);
  }

  const isNoop = exists && beforeScript === validation.normalizedScript;
  if (isNoop) {
    warnParts.unshift('기존 설치 코드와 동일하여 저장할 변경 사항이 없습니다.');
  }

  return {
    ok: true,
    pluginName: targetName,
    pluginOperation: operation,
    meta: validation.meta,
    validatedScript: validation.normalizedScript,
    beforeScript,
    beforeScriptHash,
    afterScriptHash,
    canDirectInstall: Boolean(eligibility.allowed),
    directInstallReason: eligibility.reason || '',
    pluginRisks: validation.risks,
    pluginArgChanges: validation.argChanges,
    isNoop,
    label: operation === 'create'
      ? `API v3 플러그인 신규 생성: ${validation.meta.displayName || targetName}`
      : `API v3 플러그인 업데이트: ${validation.meta.displayName || targetName}`,
    before: beforeScript,
    after: validation.normalizedScript,
    metaChanges,
    warning: warnParts.join('\n'),
    requiresConfirm: Boolean(eligibility.allowed && !isNoop),
    confirmLabel: operation === 'create'
      ? '코드·권한을 검토했으며 이 V3 플러그인 설치를 확인합니다'
      : '코드·권한 변경을 검토했으며 기존 V3 플러그인 덮어쓰기를 확인합니다',
    hostBinding: {
      pluginName: targetName,
      pluginOperation: operation,
      pluginApiVersion: '3.0',
      beforeScriptHash,
      afterScriptHash,
    },
  };
}

// ---------------------------------------------------------------------------
// 8. update_group_chat
// ---------------------------------------------------------------------------

async function planUpdateGroupChat(adapter, proposal, binding = null) {
  const resolved = await adapter._resolveTargetCharacter(proposal, binding, '적용');
  const { char, charIndex, crossCharacter } = resolved;
  if (char?.type !== 'group') {
    return { ok: false, error: 'update_group_chat은 그룹챗(type: "group") 캐릭터에만 사용할 수 있습니다.' };
  }
  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, crossCharacter });
  const nextChar = clone(char);

  const members = Array.isArray(nextChar.characters) ? [...nextChar.characters] : [];
  const talks = Array.isArray(nextChar.characterTalks) ? [...nextChar.characterTalks] : members.map(() => 1 / Math.max(1, members.length));
  const active = Array.isArray(nextChar.characterActive) ? [...nextChar.characterActive] : members.map(() => true);

  if (Array.isArray(proposal.characters)) {
    const clean = proposal.characters.map(String).filter(Boolean);
    if (clean.length === 0) return { ok: false, error: '그룹챗 멤버 목록은 최소 1명 이상이어야 합니다.' };
    nextChar.characters = clean;
  } else {
    if (Array.isArray(proposal.addMembers)) {
      for (const m of proposal.addMembers.map(String).filter(Boolean)) {
        if (!members.includes(m)) {
          members.push(m);
          talks.push(0.5);
          active.push(true);
        }
      }
    }
    if (Array.isArray(proposal.removeMembers)) {
      const rmSet = new Set(proposal.removeMembers.map(String));
      const keptM = [];
      const keptT = [];
      const keptA = [];
      for (let i = 0; i < members.length; i++) {
        if (!rmSet.has(members[i])) {
          keptM.push(members[i]);
          keptT.push(talks[i] ?? 0.5);
          keptA.push(active[i] ?? true);
        }
      }
      if (keptM.length === 0) return { ok: false, error: '그룹챗의 마지막 멤버는 제거할 수 없습니다.' };
      nextChar.characters = keptM;
      nextChar.characterTalks = keptT;
      nextChar.characterActive = keptA;
    } else {
      nextChar.characters = members;
      nextChar.characterTalks = talks;
      nextChar.characterActive = active;
    }
  }

  // Re-align characterTalks / characterActive length with characters
  const count = nextChar.characters.length;
  if (Array.isArray(proposal.characterTalks)) {
    if (proposal.characterTalks.length !== count) {
      return { ok: false, error: `characterTalks 길이(${proposal.characterTalks.length})가 그룹 멤버 수(${count})와 일치해야 합니다.` };
    }
    nextChar.characterTalks = proposal.characterTalks.map(n => Math.max(0, Math.min(1, Number(n) || 0)));
  } else {
    nextChar.characterTalks = Array.from({ length: count }, (_, i) => Number(nextChar.characterTalks?.[i] ?? 0.5));
  }
  if (Array.isArray(proposal.characterActive)) {
    if (proposal.characterActive.length !== count) {
      return { ok: false, error: `characterActive 길이(${proposal.characterActive.length})가 그룹 멤버 수(${count})와 일치해야 합니다.` };
    }
    nextChar.characterActive = proposal.characterActive.map(Boolean);
  } else {
    nextChar.characterActive = Array.from({ length: count }, (_, i) => nextChar.characterActive?.[i] !== false);
  }

  if (proposal.setMemberActive && typeof proposal.setMemberActive === 'object') {
    for (const [k, v] of Object.entries(proposal.setMemberActive)) {
      const idx = /^\d+$/.test(k) ? Number(k) : nextChar.characters.indexOf(k);
      if (idx < 0 || idx >= count) return { ok: false, error: `그룹 멤버 "${k}"을(를) 찾을 수 없습니다.` };
      nextChar.characterActive[idx] = Boolean(v);
    }
  }
  if (proposal.setMemberTalk && typeof proposal.setMemberTalk === 'object') {
    for (const [k, v] of Object.entries(proposal.setMemberTalk)) {
      const idx = /^\d+$/.test(k) ? Number(k) : nextChar.characters.indexOf(k);
      if (idx < 0 || idx >= count) return { ok: false, error: `그룹 멤버 "${k}"을(를) 찾을 수 없습니다.` };
      nextChar.characterTalks[idx] = Math.max(0, Math.min(1, Number(v) || 0));
    }
  }

  if (typeof proposal.name === 'string' && proposal.name.trim()) nextChar.name = proposal.name.trim();
  if (typeof proposal.firstMessage === 'string') nextChar.firstMessage = proposal.firstMessage;
  if (proposal.orderByOrder !== undefined) nextChar.orderByOrder = Boolean(proposal.orderByOrder);
  if (proposal.useCharacterLore !== undefined) nextChar.useCharacterLore = Boolean(proposal.useCharacterLore);
  if (proposal.autoMode !== undefined) nextChar.autoMode = Boolean(proposal.autoMode);

  const summarizeGroup = (g) => ({
    name: g.name,
    characters: g.characters,
    characterActive: g.characterActive,
    characterTalks: g.characterTalks,
    orderByOrder: Boolean(g.orderByOrder),
    useCharacterLore: Boolean(g.useCharacterLore),
    autoMode: Boolean(g.autoMode),
  });

  return {
    ok: true,
    char,
    charIndex,
    crossCharacter,
    nextChar,
    label: `${crossPrefix}그룹챗 설정 수정 (${nextChar.name || '그룹'})`,
    before: JSON.stringify(summarizeGroup(char), null, 2),
    after: JSON.stringify(summarizeGroup(nextChar), null, 2),
    hostBinding: { charIndex, crossCharacter },
  };
}

// ---------------------------------------------------------------------------
// 9. organize_chat_folders (anti-orphan rules)
// ---------------------------------------------------------------------------

async function planOrganizeChatFolders(adapter, proposal, binding = null) {
  const op = String(proposal.operation || '').trim();
  if (!['create_folder', 'rename_folder', 'delete_folder', 'move_chats', 'toggle_fold'].includes(op)) {
    return { ok: false, error: 'organize_chat_folders의 operation은 create_folder, rename_folder, delete_folder, move_chats, toggle_fold 중 하나여야 합니다.' };
  }
  const resolved = await adapter._resolveTargetCharacter(proposal, binding, '적용');
  const { char, charIndex, crossCharacter } = resolved;
  if (char && Object.hasOwn(char, 'chatFolders') && char.chatFolders === undefined) {
    throw adapter.targetChangedError('채팅 폴더 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.');
  }
  if (char && Object.hasOwn(char, 'chats') && char.chats === undefined) {
    throw adapter.targetChangedError('채팅 목록 속성이 undefined로 설정되어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.');
  }
  if (hasSparseHole(char?.chatFolders) || hasSparseHole(char?.chats)) {
    throw adapter.targetChangedError('채팅 또는 폴더 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 있어 무손실 복원을 보장할 수 없어 작업을 중단했습니다.');
  }
  const crossPrefix = adapter._formatCrossPrefix({ char, charIndex, crossCharacter });
  // Targeted spine copy preserves untouched chat objects and structured values (`Map`/`Set`/`TypedArray`)
  // by exact reference so unrelated fields never trigger false rebase conflicts (R28 M2).
  const nextChar = {
    ...char,
    chatFolders: Array.isArray(char.chatFolders)
      ? char.chatFolders.map(f => (f && typeof f === 'object' ? { ...f } : f))
      : [],
    chats: Array.isArray(char.chats) ? [...char.chats] : [],
  };

  const findFolder = () => {
    if (binding?.pinnedFolderId) {
      const hits = nextChar.chatFolders.filter(f => f && f.id === binding.pinnedFolderId);
      if (hits.length !== 1) {
        throw adapter.targetChangedError(
          hits.length > 1
            ? '동일한 ID를 가진 채팅 폴더가 중복되어 중단했습니다.'
            : '미리보기에서 지정한 대상 채팅 폴더가 삭제되었거나 변경되어 중단했습니다. 다시 요청해 주세요.'
        );
      }
      return hits[0];
    }
    if (typeof proposal.folderId === 'string' && proposal.folderId.trim()) {
      const fid = proposal.folderId.trim();
      const hits = nextChar.chatFolders.filter(f => f && f.id === fid);
      if (hits.length > 1) {
        throw adapter.targetChangedError('동일한 ID를 가진 채팅 폴더가 중복되어 중단했습니다.');
      }
      return hits[0] || null;
    }
    if (typeof proposal.folderName === 'string' && proposal.folderName.trim()) {
      const targetName = proposal.folderName.trim();
      const hits = nextChar.chatFolders.filter(f => f && f.name === targetName);
      if (hits.length > 1) {
        throw adapter.targetChangedError(`같은 이름("${targetName}")의 채팅 폴더가 여러 개 존재해 folderId를 지정해 주세요.`);
      }
      return hits[0] || null;
    }
    return null;
  };

  const placeholderUpdates = [];
  const movedChatPins = [];
  const pinMap = new Map(
    (Array.isArray(binding?.movedChatPins) ? binding.movedChatPins : []).map(p => [p.chatIndex, p])
  );
  const verifiedPinIndices = new Set();
  const captureOrVerifyMovedChat = async (idx, preHydrated = null) => {
    const rawChat = char.chats[idx];
    const existingPin = pinMap.get(idx) || null;
    if (existingPin) {
      verifiedPinIndices.add(idx);
      if (!rawChat) {
        throw adapter.targetChangedError(`이동할 채팅 #${idx + 1}을(를) 찾을 수 없어 적용을 중단했습니다.`);
      }
      if (existingPin.chatId) {
        if (rawChat.id !== existingPin.chatId) {
          throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 순서가 변경되어 폴더 이동을 중단했습니다.`);
        }
        const idHits = char.chats.filter(c => c && c.id === existingPin.chatId).length;
        if (idHits !== 1) {
          throw adapter.targetChangedError(`동일한 ID를 가진 채팅이 중복되어 폴더 이동을 중단했습니다.`);
        }
        if (existingPin.expectedFolderId !== undefined) {
          if (!rawChat._placeholder) {
            if ((rawChat.folderId ?? null) !== existingPin.expectedFolderId) {
              throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
            }
          } else if (preHydrated) {
            if ((preHydrated.folderId ?? null) !== existingPin.expectedFolderId) {
              throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
            }
          } else if (Object.hasOwn(rawChat, 'folderId') && (rawChat.folderId ?? null) !== existingPin.expectedFolderId) {
            throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
          }
        }
      } else if (rawChat._placeholder) {
        const hydrated = preHydrated || await adapter._readChatAt(charIndex, idx, char, { strict: true });
        if (!hydrated) {
          throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}을(를) 확인할 수 없어 폴더 이동을 중단했습니다.`);
        }
        adapter._verifyPinnedChatIdentity(hydrated, idx, char, existingPin, '적용', { allowAppendedMessages: true });
        if (existingPin.expectedFolderId !== undefined && (hydrated.folderId ?? null) !== existingPin.expectedFolderId) {
          throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
        }
      } else {
        adapter._verifyPinnedChatIdentity(rawChat, idx, char, existingPin, '적용', { allowAppendedMessages: true });
        if (existingPin.expectedFolderId !== undefined && (rawChat.folderId ?? null) !== existingPin.expectedFolderId) {
          throw adapter.targetChangedError(`미리보기 이후 채팅 #${idx + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
        }
      }
      movedChatPins.push(existingPin);
      return existingPin;
    }
    let pin;
    if (rawChat?._placeholder) {
      if (rawChat.id) {
        let expectedFolderId;
        if (preHydrated) {
          expectedFolderId = preHydrated.folderId ?? null;
        } else if (Object.hasOwn(rawChat, 'folderId')) {
          expectedFolderId = rawChat.folderId ?? null;
        } else {
          const hydrated = await adapter._readChatAt(charIndex, idx, char, { strict: true });
          if (!hydrated) {
            throw adapter.targetChangedError(`지연 로드된 채팅 #${idx + 1}의 내용을 확인할 수 없어 중단했습니다.`);
          }
          if (hydrated.id !== rawChat.id) {
            throw adapter.targetChangedError(`지연 로드된 채팅 #${idx + 1}의 ID가 일치하지 않아 중단했습니다.`);
          }
          expectedFolderId = hydrated.folderId ?? null;
        }
        pin = { chatIndex: idx, chatId: rawChat.id, expectedFolderId, isPlaceholder: true };
      } else {
        const hydrated = preHydrated || await adapter._readChatAt(charIndex, idx, char, { strict: true });
        if (!hydrated) {
          throw adapter.targetChangedError(`지연 로드된 채팅 #${idx + 1}의 내용을 확인할 수 없어 중단했습니다.`);
        }
        pin = {
          chatIndex: idx,
          ...adapter.getChatBindingIdentity(hydrated, idx, char),
          expectedFolderId: hydrated.folderId ?? null,
          isPlaceholder: true,
        };
      }
    } else {
      pin = {
        chatIndex: idx,
        ...adapter.getChatBindingIdentity(rawChat, idx, char),
        expectedFolderId: rawChat?.folderId ?? null,
        isPlaceholder: false,
      };
    }
    movedChatPins.push(pin);
    return pin;
  };
  const setChatFolder = async (idx, targetFolderId) => {
    const pin = await captureOrVerifyMovedChat(idx);
    if (nextChar.chats[idx]?._placeholder) {
      placeholderUpdates.push({
        chatIndex: idx,
        folderId: targetFolderId,
        ...(pin && Object.hasOwn(pin, 'expectedFolderId') ? { expectedFolderId: pin.expectedFolderId } : {}),
        pin,
      });
    } else {
      nextChar.chats[idx] = { ...nextChar.chats[idx], folderId: targetFolderId };
    }
  };

  let label;
  let pinnedFolderId = null;
  if (op === 'create_folder') {
    const name = String(proposal.folderName || proposal.newName || '').trim();
    if (!name) return { ok: false, error: 'create_folder에는 folderName이 필요합니다.' };
    const existing = nextChar.chatFolders.find(f => f && f.name === name);
    const folder = existing || { id: makeUuid(), name, folded: Boolean(proposal.folded) };
    if (existing) pinnedFolderId = existing.id;
    if (!existing) nextChar.chatFolders.push(folder);
    if (Array.isArray(proposal.chatIndices)) {
      for (const idx of proposal.chatIndices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= nextChar.chats.length) {
          return { ok: false, error: `채팅 #${Number.isInteger(idx) ? idx + 1 : '?'}을(를) 찾을 수 없습니다.` };
        }
        await setChatFolder(idx, folder.id);
      }
    }
    label = `${crossPrefix}채팅 폴더 생성: ${name}`;
  } else if (op === 'rename_folder') {
    const folder = findFolder();
    if (!folder) return { ok: false, error: '이름을 바꿀 채팅 폴더를 찾을 수 없습니다.' };
    pinnedFolderId = folder.id;
    const newName = String(proposal.newName || '').trim();
    if (!newName) return { ok: false, error: 'rename_folder에는 newName이 필요합니다.' };
    const oldName = folder.name;
    folder.name = newName;
    label = `${crossPrefix}채팅 폴더 이름 변경: ${oldName} → ${newName}`;
  } else if (op === 'delete_folder') {
    const folder = findFolder();
    if (!folder) return { ok: false, error: '삭제할 채팅 폴더를 찾을 수 없습니다.' };
    pinnedFolderId = folder.id;
    nextChar.chatFolders = nextChar.chatFolders.filter(f => f.id !== folder.id);
    // Anti-orphan rule: move all chats inside the deleted folder back to root (including lazy placeholders).
    // Never swallow `_readChatAt` errors on placeholders so deleted folders cannot leave orphan `folderId`s (M2).
    for (let idx = 0; idx < nextChar.chats.length; idx++) {
      const c = nextChar.chats[idx];
      if (!c) continue;
      if (c._placeholder) {
        const hydrated = await adapter._readChatAt(charIndex, idx, char, { strict: true });
        if (!hydrated) {
          throw adapter.targetChangedError(`폴더 삭제 전 지연 로드된 채팅 #${idx + 1}의 소속 폴더를 확인할 수 없어 중단했습니다.`);
        }
        if (c.id && hydrated.id !== c.id) {
          throw adapter.targetChangedError(`폴더 삭제 전 채팅 #${idx + 1}이(가) 다른 채팅으로 교체되어 중단했습니다.`);
        }
        if (hydrated.folderId === folder.id) {
          const pin = await captureOrVerifyMovedChat(idx, hydrated);
          placeholderUpdates.push({ chatIndex: idx, folderId: null, expectedFolderId: folder.id, pin });
        }
      } else if (c.folderId === folder.id) {
        await captureOrVerifyMovedChat(idx);
        nextChar.chats[idx] = { ...c, folderId: null };
      }
    }
    // Re-verify any pinned chats from preview even if their slot changed or no longer matched `folder.id` (M2).
    for (const [pinIdx] of pinMap) {
      if (!verifiedPinIndices.has(pinIdx)) {
        await captureOrVerifyMovedChat(pinIdx);
      }
    }
    label = `${crossPrefix}채팅 폴더 삭제 (내부 채팅 루트 이동): ${folder.name}`;
  } else if (op === 'toggle_fold') {
    const folder = findFolder();
    if (!folder) return { ok: false, error: '접기/펼치기할 채팅 폴더를 찾을 수 없습니다.' };
    pinnedFolderId = folder.id;
    folder.folded = proposal.folded !== undefined ? Boolean(proposal.folded) : !Boolean(folder.folded);
    label = `${crossPrefix}채팅 폴더 ${folder.folded ? '접기' : '펼치기'}: ${folder.name}`;
  } else if (op === 'move_chats') {
    if (!Array.isArray(proposal.chatIndices) || proposal.chatIndices.length === 0) {
      return { ok: false, error: 'move_chats에는 1개 이상의 chatIndices 배열이 필요합니다.' };
    }
    let targetFolderId = null;
    let folderLabel = '루트(폴더 해제)';
    if (proposal.moveToRoot !== true) {
      let folder = findFolder();
      if (folder) {
        pinnedFolderId = folder.id;
      } else if (typeof proposal.folderName === 'string' && proposal.folderName.trim()) {
        folder = { id: makeUuid(), name: proposal.folderName.trim(), folded: false };
        nextChar.chatFolders.push(folder);
      }
      if (!folder) return { ok: false, error: '이동할 채팅 폴더를 찾을 수 없습니다(folderId, folderName, 또는 moveToRoot: true 지정).' };
      targetFolderId = folder.id;
      folderLabel = folder.name;
    }
    for (const idx of proposal.chatIndices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= nextChar.chats.length) {
        return { ok: false, error: `채팅 #${Number.isInteger(idx) ? idx + 1 : '?'}을(를) 찾을 수 없습니다.` };
      }
      await setChatFolder(idx, targetFolderId);
    }
    label = `${crossPrefix}채팅 ${proposal.chatIndices.length}건 폴더 이동 → ${folderLabel}`;
  }

  const placeholderMap = new Map(placeholderUpdates.map(u => [u.chatIndex, u.folderId]));
  const snap = (c, applyOverrides = false) => ({
    chatFolders: (c.chatFolders || []).map(f => ({ id: f.id, name: f.name, folded: Boolean(f.folded) })),
    chats: (c.chats || []).map((ch, i) => ({
      chatIndex: i,
      name: ch.name || `채팅 ${i + 1}`,
      folderId: applyOverrides && placeholderMap.has(i) ? placeholderMap.get(i) : (ch.folderId || null),
    })),
  });

  return {
    ok: true,
    op,
    pinnedFolderId,
    char,
    charIndex,
    crossCharacter,
    nextChar,
    placeholderUpdates,
    movedChatPins,
    label,
    before: JSON.stringify(snap(char, false), null, 2),
    after: JSON.stringify(snap(nextChar, true), null, 2),
    hostBinding: {
      charIndex,
      ...adapter.getCharIdentity(char),
      ...(crossCharacter ? { targetCharIndex: charIndex, crossCharacter: true } : {}),
      ...(pinnedFolderId ? { pinnedFolderId } : {}),
      ...(movedChatPins.length > 0 ? { movedChatPins } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 10. manage_extensions (declarative resident extensions)
// ---------------------------------------------------------------------------

function planManageExtensions(adapter, proposal) {
  const runtime = adapter.extensionRuntime;
  if (!runtime) return { ok: false, error: '상주 확장 런타임이 초기화되지 않았습니다.' };
  const op = String(proposal.operation || 'upsert').trim();

  if (op === 'upsert') {
    const checked = validateExtensionRule(proposal.rule);
    if (!checked.ok) return { ok: false, error: checked.error };
    const rule = checked.rule;
    if (!runtime.isTypeSupported(rule.type)) {
      return { ok: false, error: `현재 호스트는 "${EXTENSION_TYPE_LABELS[rule.type] || rule.type}"(${rule.type}) API를 지원하지 않습니다.` };
    }
    const existing = runtime.get(rule.id);
    const dryRun = dryRunExtensionRule(rule, proposal.dryRunSample ?? null);
    return {
      ok: true,
      op,
      rule,
      beforeRule: existing ? clone(existing) : null,
      dryRun,
      label: `상주 확장 ${existing ? '수정' : '추가'}: ${rule.name} (${EXTENSION_TYPE_LABELS[rule.type] || rule.type})`,
      before: existing ? JSON.stringify(existing, null, 2) : '(새 선언형 규칙)',
      after: JSON.stringify(rule, null, 2) + (dryRun.ok ? `\n\n[드라이런 결과]\n${JSON.stringify(dryRun, null, 2)}` : ''),
      hostBinding: null,
    };
  }

  if (op === 'toggle') {
    const ruleId = String(proposal.ruleId || '').trim();
    const existing = runtime.get(ruleId);
    if (!existing) return { ok: false, error: `확장 규칙(${ruleId || '미지정'})을 찾을 수 없습니다.` };
    const nextEnabled = proposal.enabled !== undefined ? Boolean(proposal.enabled) : !existing.enabled;
    return {
      ok: true,
      op,
      ruleId,
      nextEnabled,
      beforeRule: clone(existing),
      label: `상주 확장 ${nextEnabled ? '활성화' : '비활성화'}: ${existing.name}`,
      before: JSON.stringify({ id: existing.id, name: existing.name, enabled: existing.enabled }, null, 2),
      after: JSON.stringify({ id: existing.id, name: existing.name, enabled: nextEnabled }, null, 2),
      hostBinding: null,
    };
  }

  if (op === 'remove') {
    const ruleId = String(proposal.ruleId || '').trim();
    const existing = runtime.get(ruleId);
    if (!existing) return { ok: false, error: `삭제할 확장 규칙(${ruleId || '미지정'})을 찾을 수 없습니다.` };
    return {
      ok: true,
      op,
      ruleId,
      beforeRule: clone(existing),
      label: `상주 확장 삭제: ${existing.name}`,
      before: JSON.stringify(existing, null, 2),
      after: '(규칙 삭제 및 호스트 핸들러 즉시 해제)',
      hostBinding: null,
    };
  }

  return { ok: false, error: `지원하지 않는 manage_extensions operation입니다: ${op}` };
}

// ---------------------------------------------------------------------------
// 11. manage_bard_wiki (RisuBard-only · exact upstream BardWikiAPI contract)
// ---------------------------------------------------------------------------

async function planManageBardWiki(adapter, proposal) {
  if (!adapter.hasCapability('bardWiki')) {
    return { ok: false, error: '현재 호스트는 RisuBard BardWiki API를 지원하지 않습니다.' };
  }
  const bw = getBardWikiApi(adapter.api);
  if (!bw) return { ok: false, error: 'BardWiki 브리지 메서드를 찾을 수 없습니다.' };

  const op = String(proposal.operation || '').trim();
  if (!['save_document', 'set_grade', 'set_context_mode', 'trash_document'].includes(op)) {
    return { ok: false, error: 'manage_bard_wiki의 operation은 save_document, set_grade, set_context_mode, trash_document 중 하나여야 합니다.' };
  }

  let docs = [];
  if (bw.getDocuments) {
    try {
      const rawDocs = await bw.getDocuments();
      docs = Array.isArray(rawDocs) ? rawDocs : (Array.isArray(rawDocs?.documents) ? rawDocs.documents : []);
    } catch {}
  }
  const docId = String(proposal.documentId || proposal.id || '').trim();
  const existingDoc = docId ? (docs.find(d => d && String(d.id) === docId) || null) : null;
  const scopeNote = '(RisuBard 현재 열린 캐릭터·채팅 스코프 기준)';

  if (op === 'save_document') {
    if (!bw.saveDocument) return { ok: false, error: 'bardWiki.saveDocument API를 사용할 수 없습니다.' };
    const title = String(proposal.title || existingDoc?.title || '').trim();
    const markdown = typeof proposal.markdown === 'string'
      ? proposal.markdown
      : (typeof proposal.content === 'string' ? proposal.content : existingDoc?.content);
    if (!title || typeof markdown !== 'string') {
      return { ok: false, error: 'save_document에는 title과 markdown(또는 content) 문자열이 필요합니다.' };
    }
    const docType = String(proposal.type || existingDoc?.type || 'other').trim();
    if (!BARD_WIKI_DOC_TYPES.has(docType)) {
      return {
        ok: false,
        error: `허용되지 않는 BardWiki 문서 type입니다: ${docType}. 허용값: ${[...BARD_WIKI_DOC_TYPES].join(', ')}`,
      };
    }
    let followUpGrade = undefined;
    if (proposal.grade !== undefined) {
      const parsedGrade = normalizeBardWikiGrade(proposal.grade);
      if (!parsedGrade.ok) return parsedGrade;
      followUpGrade = parsedGrade.value;
    }
    const aliases = Array.isArray(proposal.aliases)
      ? proposal.aliases.map(String).filter(Boolean)
      : (Array.isArray(existingDoc?.aliases) ? existingDoc.aliases : undefined);

    // Exact upstream BardWikiDocumentWrite shape (risubard.d.ts:1284-1293)
    const docWrite = {
      ...(existingDoc ? { documentId: existingDoc.id, expectedContentHash: existingDoc.contentHash } : {}),
      type: docType,
      title,
      ...(aliases ? { aliases } : {}),
      markdown,
    };
    return {
      ok: true,
      op,
      bw,
      docWrite,
      followUpGrade,
      existingDoc: existingDoc ? clone(existingDoc) : null,
      label: `BardWiki 문서 ${existingDoc ? '수정' : '생성'}: ${title}`,
      before: existingDoc ? JSON.stringify(existingDoc, null, 2) : `(새 BardWiki 문서) ${scopeNote}`,
      after: `${JSON.stringify({ ...docWrite, ...(followUpGrade !== undefined ? { grade: followUpGrade } : {}) }, null, 2)}\n${scopeNote}`,
      hostBinding: null,
    };
  }

  if (op === 'set_grade') {
    if (!bw.setGrade) return { ok: false, error: 'bardWiki.setGrade API를 사용할 수 없습니다.' };
    if (!docId || proposal.grade === undefined) {
      return { ok: false, error: 'set_grade에는 documentId와 grade가 필요합니다.' };
    }
    if (!existingDoc) {
      return { ok: false, error: `BardWiki 문서(${docId})를 찾을 수 없습니다(contentHash 확인 필요).` };
    }
    const parsedGrade = normalizeBardWikiGrade(proposal.grade);
    if (!parsedGrade.ok) return parsedGrade;
    const gradeInput = {
      documentId: existingDoc.id,
      grade: parsedGrade.value,
      gradeBy: 'user',
      expectedContentHash: existingDoc.contentHash || '',
    };
    return {
      ok: true,
      op,
      bw,
      docId: existingDoc.id,
      gradeInput,
      grade: parsedGrade.value,
      beforeGrade: existingDoc.grade ?? null,
      existingDoc: clone(existingDoc),
      label: `BardWiki 등급 변경: ${existingDoc.title || docId} → ${parsedGrade.value === null ? '해제' : parsedGrade.value}`,
      before: `grade: ${existingDoc.grade ?? '(없음)'}`,
      after: `grade: ${parsedGrade.value === null ? 'null' : parsedGrade.value}\n${scopeNote}`,
      hostBinding: null,
    };
  }

  if (op === 'set_context_mode') {
    if (!bw.setContextMode) return { ok: false, error: 'bardWiki.setContextMode API를 사용할 수 없습니다.' };
    const mode = String(proposal.contextMode || proposal.mode || '').trim();
    if (!BARD_WIKI_CONTEXT_MODES.has(mode)) {
      return {
        ok: false,
        error: `BardWiki contextMode는 always, auto, never 중 하나여야 합니다(입력: ${mode || '없음'}).`,
      };
    }
    if (!docId) {
      return { ok: false, error: 'RisuBard setContextMode는 문서별 API이므로 대상 documentId가 필요합니다.' };
    }
    if (!existingDoc) {
      return { ok: false, error: `BardWiki 문서(${docId})를 찾을 수 없습니다(contentHash 확인 필요).` };
    }
    const modeInput = {
      documentId: existingDoc.id,
      contextMode: mode,
      expectedContentHash: existingDoc.contentHash || '',
    };
    const beforeMode = existingDoc.contextMode ?? 'auto';
    return {
      ok: true,
      op,
      bw,
      docId: existingDoc.id,
      modeInput,
      contextMode: mode,
      beforeMode,
      existingDoc: clone(existingDoc),
      label: `BardWiki 컨텍스트 모드 변경: ${existingDoc.title || docId} → ${mode}`,
      before: `contextMode: ${beforeMode}`,
      after: `contextMode: ${mode}\n${scopeNote}`,
      hostBinding: null,
    };
  }

  if (op === 'trash_document') {
    if (!bw.trashDocument) return { ok: false, error: 'bardWiki.trashDocument API를 사용할 수 없습니다.' };
    if (!docId) return { ok: false, error: 'trash_document에는 documentId가 필요합니다.' };
    return {
      ok: true,
      op,
      bw,
      docId,
      existingDoc: existingDoc ? clone(existingDoc) : null,
      label: `BardWiki 문서 휴지통 이동: ${existingDoc?.title || docId}`,
      before: existingDoc ? JSON.stringify(existingDoc, null, 2) : `documentId: ${docId}`,
      after: `(휴지통으로 이동됨 — 되돌리기로 복원 가능)\n${scopeNote}`,
      hostBinding: null,
    };
  }

  return { ok: false, error: `지원하지 않는 manage_bard_wiki operation입니다: ${op}` };
}

// ---------------------------------------------------------------------------
// 12. patch_risunest_conversation (RisuNest-only · exact ConversationPatchRequest)
// ---------------------------------------------------------------------------

async function planPatchRisuNestConversation(adapter, proposal) {
  if (!adapter.hasCapability('risunestPatch') || typeof adapter.api?.risunestPatchConversation !== 'function') {
    return { ok: false, error: '현재 호스트는 RisuNest risunestPatchConversation API를 지원하지 않습니다.' };
  }

  // Reject legacy/unsupported metadata keys clearly with actionable alternatives
  if (proposal.patch && typeof proposal.patch === 'object' && !Array.isArray(proposal.patch)) {
    const unsupported = Object.keys(proposal.patch).filter(
      k => !['messages', 'chatVariables', 'scriptstate'].includes(k)
    );
    if (unsupported.length > 0) {
      return {
        ok: false,
        error: `RisuNest risunestPatchConversation은 messages와 chatVariables 정밀 패치 전용입니다(미지원 키: ${unsupported.join(', ')}). 작가의 노트·메모리·채팅 제목 수정에는 update_field(authorNote)/update_memory를 사용하세요.`,
      };
    }
  }

  // Resolve target characterId & conversationId (either explicit or from active/target chat)
  let characterId = typeof proposal.characterId === 'string' && proposal.characterId.trim()
    ? proposal.characterId.trim()
    : '';
  let conversationId = typeof proposal.conversationId === 'string' && proposal.conversationId.trim()
    ? proposal.conversationId.trim()
    : '';
  let resolvedChat = null;

  if (!characterId || !conversationId) {
    try {
      const res = await adapter._resolveTargetChat(proposal, null, '조회');
      if (!characterId && res?.char?.chaId) characterId = String(res.char.chaId);
      if (!conversationId && res?.chat?.id) conversationId = String(res.chat.id);
      resolvedChat = res?.chat || null;
    } catch {}
  }

  // Normalize `messages` entries into ConversationPatchMessage[]
  const rawMessages = Array.isArray(proposal.messages)
    ? proposal.messages
    : (Array.isArray(proposal.patch?.messages) ? proposal.patch.messages : []);
  const normMessages = [];
  for (let i = 0; i < rawMessages.length; i++) {
    const entry = rawMessages[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `messages[${i}]는 객체여야 합니다.` };
    }
    if (!Number.isInteger(entry.index) || entry.index < 0) {
      return { ok: false, error: `messages[${i}].index는 0 이상의 정수여야 합니다.` };
    }
    const rawSet = entry.set && typeof entry.set === 'object' && !Array.isArray(entry.set)
      ? entry.set
      : (typeof entry.data === 'string' ? { data: entry.data } : null);
    if (!rawSet || Object.keys(rawSet).length === 0) {
      return { ok: false, error: `messages[${i}]에는 set 객체(또는 data 문자열)가 필요합니다.` };
    }
    for (const k of Object.keys(rawSet)) {
      if (BAD_KEYS.has(k)) return { ok: false, error: `허용되지 않는 키입니다: ${k}` };
    }
    normMessages.push({
      index: entry.index,
      messageId: entry.messageId !== undefined ? (entry.messageId === null ? null : String(entry.messageId)) : undefined,
      set: clone(rawSet),
    });
  }

  // Normalize `chatVariables` (supports array `[{ key, value }]` or map `{ hp: 90, gold: null }`)
  const rawVars = proposal.chatVariables !== undefined
    ? proposal.chatVariables
    : (proposal.patch?.chatVariables !== undefined ? proposal.patch.chatVariables : proposal.patch?.scriptstate);
  const normVars = [];
  if (Array.isArray(rawVars)) {
    for (let i = 0; i < rawVars.length; i++) {
      const v = rawVars[i];
      if (!v || typeof v !== 'object' || !String(v.key || '').trim()) {
        return { ok: false, error: `chatVariables[${i}]에는 key가 필요합니다.` };
      }
      const key = String(v.key).replace(/^\$+/, '').trim();
      if (!key || BAD_KEYS.has(key)) return { ok: false, error: `유효하지 않은 변수 키입니다: ${v.key}` };
      const val = v.value;
      if (val !== null && typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        return { ok: false, error: `chatVariables[${i}].value는 문자열·숫자·불리언·null이어야 합니다.` };
      }
      normVars.push({
        key,
        value: val,
      });
    }
  } else if (rawVars && typeof rawVars === 'object') {
    for (const [rawKey, val] of Object.entries(rawVars)) {
      const key = String(rawKey).replace(/^\$+/, '').trim();
      if (!key || BAD_KEYS.has(key)) return { ok: false, error: `유효하지 않은 변수 키입니다: ${rawKey}` };
      if (val !== null && typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        return { ok: false, error: `chatVariables["${key}"]는 문자열·숫자·불리언·null이어야 합니다.` };
      }
      normVars.push({ key, value: val });
    }
  }

  if (normMessages.length === 0 && normVars.length === 0) {
    return {
      ok: false,
      error: 'patch_risunest_conversation에는 1개 이상의 messages 또는 chatVariables 패치가 필요합니다.',
    };
  }

  // Read live ConversationContext via exact upstream 1-object signature
  let currentCtx = null;
  if (typeof adapter.api?.risunestReadConversationContext === 'function') {
    try {
      const ctxReq = {
        ...(characterId && conversationId ? { characterId, conversationId } : {}),
        ...(normVars.length > 0 ? { chatVariables: normVars.map(v => v.key) } : {}),
        ...(normMessages.length > 0 ? {
          messages: {
            startIndex: Math.min(...normMessages.map(m => m.index)),
            limit: Math.min(128, Math.max(...normMessages.map(m => m.index)) - Math.min(...normMessages.map(m => m.index)) + 1),
          },
        } : {}),
      };
      const read = await adapter.api.risunestReadConversationContext(ctxReq);
      if (read && typeof read === 'object') {
        currentCtx = read;
        if (!characterId && read.characterId) characterId = String(read.characterId);
        if (!conversationId && read.conversationId) conversationId = String(read.conversationId);
      }
    } catch {}
  }

  if (!characterId || !conversationId) {
    return {
      ok: false,
      error: 'RisuNest 대화 패치에 필요한 characterId 또는 conversationId를 확인할 수 없습니다.',
    };
  }

  // Hydrate missing `messageId` & capture `before` snapshots for surgical Undo.
  // RisuNest `conversationPatch.ts` accepts `{ index, messageId, set }` (including `messageId: null`)
  // and resolves shifted messages by `messageId` automatically without `baseRevision`/`expected`.
  const ctxMsgStart = Number.isSafeInteger(currentCtx?.messages?.startIndex) ? currentCtx.messages.startIndex : 0;
  const ctxMsgs = Array.isArray(currentCtx?.messages?.messages)
    ? currentCtx.messages.messages
    : (Array.isArray(resolvedChat?.message) ? resolvedChat.message : []);
  const ctxVars = currentCtx?.chatVariables && typeof currentCtx.chatVariables === 'object'
    ? currentCtx.chatVariables
    : (resolvedChat?.scriptstate && typeof resolvedChat.scriptstate === 'object' ? resolvedChat.scriptstate : {});

  const beforeMessages = [];
  const finalMessages = [];
  for (const m of normMessages) {
    let liveMsg = Array.isArray(currentCtx?.messages?.messages)
      ? ctxMsgs[m.index - ctxMsgStart]
      : ctxMsgs[m.index];
    if (m.messageId && (!liveMsg || liveMsg.chatId !== m.messageId)) {
      const matched = ctxMsgs.find(msg => msg && msg.chatId === m.messageId);
      if (matched) liveMsg = matched;
    }
    const messageId = m.messageId !== undefined
      ? m.messageId
      : (typeof liveMsg?.chatId === 'string' && liveMsg.chatId ? liveMsg.chatId : null);
    const beforeSet = {};
    for (const field of Object.keys(m.set)) {
      beforeSet[field] = liveMsg && Object.hasOwn(liveMsg, field) ? clone(liveMsg[field]) : undefined;
    }
    beforeMessages.push({ index: m.index, messageId, before: beforeSet, after: clone(m.set) });
    finalMessages.push({
      index: m.index,
      messageId,
      set: m.set,
    });
  }

  const beforeVars = [];
  const finalVars = [];
  for (const v of normVars) {
    const liveVal = Object.hasOwn(ctxVars, v.key)
      ? ctxVars[v.key]
      : (Object.hasOwn(ctxVars, `$${v.key}`) ? ctxVars[`$${v.key}`] : null);
    const normalizedBefore = (liveVal === undefined || liveVal === null) ? null : liveVal;
    beforeVars.push({ key: v.key, before: normalizedBefore, after: v.value });
    finalVars.push({
      key: v.key,
      value: v.value,
    });
  }

  const request = {
    characterId,
    conversationId,
    mutationId: makeUuid(),
    messages: finalMessages,
    chatVariables: finalVars,
  };

  const parts = [];
  if (finalMessages.length > 0) parts.push(`메시지 ${finalMessages.length}건`);
  if (finalVars.length > 0) parts.push(`채팅 변수 ${finalVars.length}건`);

  return {
    ok: true,
    request,
    beforeMessages,
    beforeVars,
    label: `RisuNest 대화 정밀 패치 (${conversationId}: ${parts.join(', ')})`,
    before: JSON.stringify({ messages: beforeMessages, chatVariables: beforeVars }, null, 2),
    after: JSON.stringify({ messages: finalMessages, chatVariables: finalVars }, null, 2),
    hostBinding: null,
  };
}

// ---------------------------------------------------------------------------
// Public entry points wired into HostAdapter
// ---------------------------------------------------------------------------

async function previewM3Proposal(adapter, proposal, target, options = {}) {
  switch (proposal.action) {
    case 'update_theme': {
      const plan = await planThemeUpdate(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: JSON.stringify(plan.beforeSummary, null, 2),
        after: JSON.stringify(plan.afterSummary, null, 2),
        label: proposal.title || `테마 · 스타일 변경 (${Object.keys(plan.afterSummary).join(', ')})`,
        target,
        hostBinding: null,
      };
    }
    case 'set_chat_panel': {
      const plan = planChatPanel(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.beforeHtml || '(열려 있는 HUD 없음)',
        after: plan.clear ? '(채팅 HUD 패널 닫기)' : plan.afterHtml,
        label: plan.title,
        target,
        hostBinding: null,
      };
    }
    case 'register_asset': {
      const plan = await planRegisterAsset(adapter, proposal, target, options?.hostBinding || null, options);
      if (!plan.ok) return { ok: false, ...(plan.code ? { code: plan.code } : {}), error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target: plan.target || target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'repair_workspace': {
      const plan = await planWorkspaceRepair(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'manage_chat_messages': {
      const plan = await planManageChatMessages(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'update_memory': {
      const plan = await planUpdateMemory(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'update_onboarding': {
      const plan = await planUpdateOnboarding(adapter, proposal, options?.hostBinding || null);
      if (!plan.ok) return { ok: false, ...(plan.code ? { code: plan.code } : {}), error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        ...(plan.warning ? { warning: plan.warning } : {}),
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'upsert_plugin': {
      const plan = await planUpsertPlugin(adapter, proposal, target, options?.hostBinding || null, options);
      if (!plan.ok) return { ok: false, ...(plan.code ? { code: plan.code } : {}), error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        metaChanges: plan.metaChanges,
        warning: plan.warning,
        requiresConfirm: plan.requiresConfirm,
        confirmLabel: plan.confirmLabel,
        canDirectInstall: plan.canDirectInstall,
        directInstallReason: plan.directInstallReason,
        pluginName: plan.pluginName,
        pluginOperation: plan.pluginOperation,
        pluginRisks: plan.pluginRisks,
        pluginArgChanges: plan.pluginArgChanges,
        validatedScript: plan.validatedScript,
        isNoop: Boolean(plan.isNoop),
        target: { ...target, targetKind: 'plugin_v3', fieldKey: 'script', pluginName: plan.pluginName },
        hostBinding: plan.hostBinding,
      };
    }
    case 'update_group_chat': {
      const plan = await planUpdateGroupChat(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'organize_chat_folders': {
      const plan = await planOrganizeChatFolders(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: plan.hostBinding,
      };
    }
    case 'manage_extensions': {
      const plan = planManageExtensions(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: null,
      };
    }
    case 'manage_bard_wiki': {
      const plan = await planManageBardWiki(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: null,
      };
    }
    case 'patch_risunest_conversation': {
      const plan = await planPatchRisuNestConversation(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        target,
        hostBinding: null,
      };
    }
    case 'control_dusk': {
      const plan = await planControlDusk(adapter, proposal);
      if (!plan.ok) return { ok: false, error: plan.error };
      return {
        ok: true,
        before: plan.before,
        after: plan.after,
        label: plan.label,
        ...(plan.warning ? { warning: plan.warning } : {}),
        ...(plan.requiresConfirm ? { requiresConfirm: true } : {}),
        ...(plan.destructiveWarning ? { destructiveWarning: plan.destructiveWarning } : {}),
        ...(plan.confirmLabel ? { confirmLabel: plan.confirmLabel } : {}),
        target,
        hostBinding: plan.hostBinding || null,
      };
    }
    default:
      return { ok: false, error: `지원하지 않는 M3 작업입니다: ${proposal.action}` };
  }
}

function formatDuskPreviewValue(val, missingLabel = '(없음)') {
  if (val === undefined) return missingLabel;
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

async function resolveDuskChatBinding(adapter, rawParams, options = {}, { required = false } = {}) {
  const pinned = options?.hostBinding?.duskChat || null;
  let chaId = rawParams.chaId ? String(rawParams.chaId) : (pinned?.chaId ? String(pinned.chaId) : '');
  let chatId = rawParams.chatId ? String(rawParams.chatId) : (pinned?.chatId ? String(pinned.chatId) : '');
  if (!chaId || !chatId) {
    try {
      const cur = await readDuskCurrentChat(adapter, { chaId, chatId });
      if (cur?.chaId && cur?.chatId) {
        chaId = chaId || String(cur.chaId);
        chatId = chatId || String(cur.chatId);
      }
    } catch (err) {
      if (required) {
        return { ok: false, error: `현재 Dusk 채팅 확인 실패: ${err?.message || err}` };
      }
    }
  }
  if (required && (!chaId || !chatId)) {
    return { ok: false, error: '대상 Dusk 채팅의 chaId와 chatId를 확인할 수 없습니다.' };
  }
  const hostBinding = (chaId && chatId) ? { duskChat: { chaId, chatId } } : null;
  return { ok: true, chaId, chatId, hostBinding };
}

async function readDuskValueForChange(adapter, key) {
  const value = await adapter.dusk.call('storage.get', { key });
  if (value === null && isRisuNestIpcActive(adapter.api)) {
    const keys = await adapter.dusk.call('storage.keys', null);
    if (!Array.isArray(keys)) throw new Error('Dusk 저장 키 목록을 확인할 수 없습니다.');
    if (keys.includes(key)) {
      throw Object.assign(
        new Error('RisuNest에서 기존 키의 JSON null과 원문 문자열을 구분할 수 없어 변경·삭제·되돌리기를 중단했습니다.'),
        { code: 'DUSK_AMBIGUOUS_VALUE' }
      );
    }
  }
  return value;
}

async function planControlDusk(adapter, proposal, options = {}) {
  const manifest = await adapter.refreshDuskCapability();
  if (!manifest?.available) {
    return {
      ok: false,
      error: 'Dusk Atelier 연동(da_interop:dusk)을 찾을 수 없거나 응답하지 않습니다. Dusk Atelier 플러그인이 켜져 있는지 확인해 주세요.',
    };
  }

  const method = String(proposal.method || '').trim();
  if (!method || !DUSK_METHOD_NAME_RE.test(method)) {
    return { ok: false, error: `control_dusk에는 유효한 Dusk 메서드 이름이 필요합니다 (예: memory.patch, storage.set, ui.open). 현재: ${method || '(비어 있음)'}` };
  }

  const def = manifest.methodsByName.get(method);
  if (!def) {
    const availControls = manifest.methods.filter(m => m.kind !== 'read').map(m => `${m.name}(${m.kind})`);
    return {
      ok: false,
      error: `Dusk Atelier에 "${method}" 메서드가 없습니다. (장기기억 등 애드온이 꺼져 있을 수 있습니다.) 사용 가능한 제어 메서드: ${availControls.join(', ') || '(없음)'}`,
    };
  }
  if (def.kind === 'read') {
    return {
      ok: false,
      error: `"${method}"은(는) 읽기 전용 메서드입니다. control_dusk 대신 read_dusk 도구로 조회하세요.`,
    };
  }

  const rawParams = proposal.params && typeof proposal.params === 'object' && !Array.isArray(proposal.params)
    ? clone(proposal.params)
    : {};
  for (const key of ['chaId', 'chatId', 'path', 'key', 'k', 'question', 'mode', 'prompt', 'messages', 'tab', 'text']) {
    if (proposal[key] !== undefined && rawParams[key] === undefined) {
      rawParams[key] = clone(proposal[key]);
    }
  }
  if (Object.prototype.hasOwnProperty.call(proposal, 'value') && !Object.prototype.hasOwnProperty.call(rawParams, 'value')) {
    rawParams.value = clone(proposal.value);
  }
  if (method === 'memory.candidate' && proposal.candidateAction !== undefined && rawParams.action === undefined) {
    rawParams.action = String(proposal.candidateAction).trim();
  }

  const writeWarning = def.kind === 'write'
    ? '적용 시 Dusk Atelier 화면 오른쪽 위 허용 알림에서도 승인해야 실제로 반영됩니다.'
    : null;
  const joinWarnings = (...items) => {
    const list = items.filter(Boolean);
    return list.length > 0 ? list.join(' ') : null;
  };
  const label = proposal.title || `Dusk Atelier · ${method}`;

  if (method === 'memory.patch') {
    const pathCheck = validateDuskPath(rawParams.path);
    if (!pathCheck.ok) return { ok: false, error: pathCheck.error };
    const chatRes = await resolveDuskChatBinding(adapter, rawParams, options, { required: true });
    if (!chatRes.ok) return { ok: false, error: chatRes.error };
    const { chaId, chatId, hostBinding } = chatRes;

    const isDelete = Boolean(proposal.delete) || !Object.prototype.hasOwnProperty.call(rawParams, 'value') || rawParams.value === undefined;
    let beforeReadOk = false;
    let beforeReadError = null;
    let beforeExists = false;
    let beforeValue;
    let folder = null;
    try {
      folder = await adapter.dusk.call('memory.folder', { chaId, chatId });
      beforeReadOk = true;
      const curAtPath = getValueAtPath(folder, pathCheck.path);
      beforeExists = curAtPath.exists;
      beforeValue = curAtPath.value;
    } catch (err) {
      beforeReadError = err?.message || String(err);
    }

    let undoMeta = null;
    if (beforeReadOk) {
      const parentPath = pathCheck.path.slice(0, -1);
      const lastKey = pathCheck.path[pathCheck.path.length - 1];
      const parentAt = parentPath.length > 0
        ? getValueAtPath(folder, parentPath)
        : { exists: Boolean(folder && typeof folder === 'object'), value: folder };
      const isArrayLengthMutation = Array.isArray(parentAt.value) && Number.isInteger(lastKey) && (isDelete || !beforeExists);

      if (isArrayLengthMutation) {
        const beforeParent = clone(parentAt.value);
        const afterParent = clone(parentAt.value);
        if (isDelete) {
          if (lastKey >= 0 && lastKey < afterParent.length) afterParent.splice(lastKey, 1);
        } else {
          afterParent[lastKey] = clone(rawParams.value);
        }
        undoMeta = {
          duskMethod: 'memory.patch',
          chaId,
          chatId,
          path: pathCheck.path,
          restoreParentArray: true,
          parentPath,
          beforeParent,
          afterParent,
        };
      } else {
        undoMeta = {
          duskMethod: 'memory.patch',
          chaId,
          chatId,
          path: pathCheck.path,
          beforeExists,
          beforeValue: beforeExists ? clone(beforeValue) : undefined,
          afterExists: !isDelete,
          afterValue: isDelete ? undefined : clone(rawParams.value),
        };
      }
    }

    const callParams = {
      chaId,
      chatId,
      path: pathCheck.path,
      ...(isDelete ? {} : { value: clone(rawParams.value) }),
    };
    const pathText = pathCheck.path.join('.');
    const beforeDisplay = beforeReadOk
      ? formatDuskPreviewValue(beforeExists ? beforeValue : undefined)
      : `(현재 값 조회 실패: ${beforeReadError})`;
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      hostBinding,
      label: proposal.title || `Dusk 기억 패치 (${pathText})`,
      before: `대상 채팅: ${chaId} / ${chatId}\n경로: ${pathText}\n현재 값:\n${beforeDisplay}`,
      after: `대상 채팅: ${chaId} / ${chatId}\n경로: ${pathText}\n변경 후:\n${isDelete ? '(항목 삭제)' : formatDuskPreviewValue(rawParams.value)}`,
      warning: joinWarnings(
        writeWarning,
        !beforeReadOk ? '사전 상태 조회에 실패해 적용 후 자동 되돌리기가 비활성화됩니다.' : null
      ),
      requiresConfirm: isDelete,
      destructiveWarning: isDelete
        ? (beforeReadOk
            ? `Dusk 장기기억 경로 "${pathText}" 항목을 삭제합니다. 적용 후 되돌리기로 복원할 수 있습니다.`
            : `Dusk 장기기억 경로 "${pathText}" 항목을 삭제합니다. (사전 상태 조회 실패로 자동 되돌리기 불가)`)
        : null,
      confirmLabel: isDelete ? '기억 항목 삭제 이해함' : null,
      undoMeta,
    };
  }

  if (method === 'storage.set') {
    const keyCheck = validateDuskStorageKey(rawParams.key);
    if (!keyCheck.ok) return { ok: false, error: keyCheck.error };
    const isDelete = Boolean(proposal.delete) || !Object.prototype.hasOwnProperty.call(rawParams, 'value') || rawParams.value === undefined;
    if (!isDelete && rawParams.value === null && isRisuNestIpcActive(adapter.api)) {
      return {
        ok: false,
        error: 'RisuNest에서는 JSON null 값을 저장하면 원문 문자열과 구분할 수 없어 되돌리기가 불가능하므로 저장을 차단했습니다.',
      };
    }

    // Inspect raw pluginStorage value read-only to prevent corrupting Dusk's raw non-JSON string keys
    // (such as `dusk.protlink.on = "on"|"off"`), which Dusk's JSON-only storage.set would re-wrap in quotes.
    const rawInfo = await inspectRawStorageKey(adapter.api, keyCheck.key);
    if (rawInfo.isRawNonJson) {
      const sample = String(rawInfo.raw || '').slice(0, 40);
      return {
        ok: false,
        error: `Dusk 키 "${keyCheck.key}"는 JSON이 아닌 원문 문자열("${sample}")로 저장된 키입니다. Dusk의 storage.set은 값을 JSON으로 직렬화하므로 포맷 손상을 막기 위해 수정을 차단했습니다.`,
      };
    }

    let beforeReadOk = false;
    let beforeReadError = null;
    let beforeValue = null;
    try {
      beforeValue = await readDuskValueForChange(adapter, keyCheck.key);
      beforeReadOk = true;
    } catch (err) {
      beforeReadError = err?.message || String(err);
      if (isRisuNestIpcActive(adapter.api)) return { ok: false, error: beforeReadError };
    }
    const beforeExists = beforeReadOk && ((beforeValue !== null && beforeValue !== undefined) || Boolean(rawInfo.isJsonNull));
    const callParams = {
      key: keyCheck.key,
      ...(isDelete ? {} : { value: clone(rawParams.value) }),
    };
    const beforeDisplay = beforeReadOk
      ? formatDuskPreviewValue(beforeExists ? beforeValue : undefined)
      : `(현재 값 조회 실패: ${beforeReadError})`;
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      hostBinding: null,
      label: proposal.title || `Dusk 저장소 ${isDelete ? '삭제' : '수정'} (${keyCheck.key})`,
      before: `키: ${keyCheck.key}\n현재 값:\n${beforeDisplay}`,
      after: `키: ${keyCheck.key}\n변경 후:\n${isDelete ? '(키 삭제)' : formatDuskPreviewValue(rawParams.value)}`,
      warning: joinWarnings(
        writeWarning,
        !beforeReadOk ? '사전 상태 조회에 실패해 적용 후 자동 되돌리기가 비활성화됩니다.' : null
      ),
      requiresConfirm: isDelete,
      destructiveWarning: isDelete ? `Dusk 저장 키 "${keyCheck.key}"를 삭제합니다.` : null,
      confirmLabel: isDelete ? '저장 키 삭제 이해함' : null,
      undoMeta: beforeReadOk
        ? {
            duskMethod: 'storage.set',
            key: keyCheck.key,
            beforeExists,
            beforeValue: beforeExists ? clone(beforeValue) : undefined,
            afterExists: !isDelete,
            afterValue: isDelete ? undefined : clone(rawParams.value),
          }
        : null,
    };
  }

  if (method === 'lore.saveSettings') {
    const nextVal = Object.prototype.hasOwnProperty.call(rawParams, 'value') ? rawParams.value : rawParams;
    if (!nextVal || typeof nextVal !== 'object' || Array.isArray(nextVal)) {
      return { ok: false, error: 'lore.saveSettings에는 설정 객체 value가 필요합니다.' };
    }
    let beforeReadOk = false;
    let beforeReadError = null;
    let beforeValue = null;
    try {
      beforeValue = await adapter.dusk.call('lore.settings', null);
      beforeReadOk = true;
    } catch (err) {
      beforeReadError = err?.message || String(err);
    }
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams: { value: clone(nextVal) },
      hostBinding: null,
      label: proposal.title || 'Dusk 로어북 규칙 설정 저장',
      before: beforeReadOk
        ? formatDuskPreviewValue(beforeValue ?? undefined)
        : `(현재 설정 조회 실패: ${beforeReadError})`,
      after: formatDuskPreviewValue(nextVal),
      warning: joinWarnings(
        writeWarning,
        !beforeReadOk ? '사전 설정 조회에 실패해 적용 후 자동 되돌리기가 비활성화됩니다.' : null
      ),
      undoMeta: beforeReadOk && beforeValue && typeof beforeValue === 'object'
        ? { duskMethod: 'lore.saveSettings', beforeValue: clone(beforeValue), afterValue: clone(nextVal) }
        : null,
    };
  }

  if (method === 'memory.candidate') {
    const k = String(rawParams.k || '').trim();
    const candAction = String(rawParams.action || '').trim();
    if (!k) return { ok: false, error: 'memory.candidate에는 후보 키 k가 필요합니다.' };
    if (!['make', 'ignore', 'unignore'].includes(candAction)) {
      return { ok: false, error: 'memory.candidate의 action은 make, ignore, unignore 중 하나여야 합니다.' };
    }
    const chatRes = await resolveDuskChatBinding(adapter, rawParams, options, { required: true });
    if (!chatRes.ok) return chatRes;
    const callParams = {
      chaId: chatRes.chaId,
      chatId: chatRes.chatId,
      k,
      action: candAction,
    };
    const actionKo = candAction === 'make' ? '인물 문서 생성' : candAction === 'ignore' ? '후보 무시' : '무시 해제';
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      hostBinding: chatRes.hostBinding,
      label: proposal.title || `Dusk 인물 후보 처리 (${k} · ${actionKo})`,
      before: `${chatRes.chaId && chatRes.chatId ? `대상 채팅: ${chatRes.chaId} / ${chatRes.chatId}\n` : ''}후보 키: ${k}`,
      after: `동작: ${candAction} (${actionKo})`,
      warning: writeWarning,
      undoMeta: (candAction === 'ignore' || candAction === 'unignore')
        ? {
            duskMethod: 'memory.candidate',
            ...(callParams.chaId ? { chaId: callParams.chaId } : {}),
            ...(callParams.chatId ? { chatId: callParams.chatId } : {}),
            k,
            inverseAction: candAction === 'ignore' ? 'unignore' : 'ignore',
            expectedIgnored: candAction === 'ignore',
          }
        : null,
    };
  }

  if (method === 'memory.mergeSplits') {
    const chatRes = await resolveDuskChatBinding(adapter, rawParams, options, { required: true });
    if (!chatRes.ok) return chatRes;
    const callParams = { chaId: chatRes.chaId, chatId: chatRes.chatId };
    let splitSummary = '같은 인물로 분산된 기억 묶음을 하나로 병합합니다.';
    if (manifest.methodsByName.has('memory.health')) {
      try {
        const health = await adapter.dusk.call('memory.health', Object.keys(callParams).length ? callParams : null);
        if (Array.isArray(health?.splits)) {
          splitSummary = `감지된 분산 묶음 ${health.splits.length}건을 병합합니다.`;
        }
      } catch {}
    }
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams: Object.keys(callParams).length ? callParams : null,
      hostBinding: chatRes.hostBinding,
      label: proposal.title || 'Dusk 분산 인물 기억 병합',
      before: chatRes.chaId && chatRes.chatId ? `대상 채팅: ${chatRes.chaId} / ${chatRes.chatId}` : '병합 전 상태',
      after: splitSummary,
      warning: writeWarning,
      requiresConfirm: true,
      destructiveWarning: '분산된 인물 기록 병합은 자동 되돌리기를 지원하지 않습니다.',
      confirmLabel: '기억 병합 실행 이해함',
      undoMeta: null,
    };
  }

  if (method === 'memory.retry') {
    const chatRes = await resolveDuskChatBinding(adapter, rawParams, options, { required: true });
    if (!chatRes.ok) return chatRes;
    if (options?.hostBinding?.duskChat || rawParams.chaId || rawParams.chatId) {
      let cur = null;
      try {
        cur = await readDuskCurrentChat(adapter);
      } catch {
        cur = null;
      }
      if (!cur || String(cur.chaId) !== chatRes.chaId || String(cur.chatId) !== chatRes.chatId) {
        return { ok: false, error: '재기록 대상 채팅을 다시 열어 주세요.' };
      }
    }
    const callParams = { chaId: chatRes.chaId, chatId: chatRes.chatId };
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      hostBinding: chatRes.hostBinding,
      label: proposal.title || 'Dusk 실패 기억 재기록',
      before: `대상 채팅: ${chatRes.chaId} / ${chatRes.chatId}`,
      after: 'Dusk 장기기억에 누락된 응답 재기록을 요청합니다.',
      warning: joinWarnings(writeWarning, 'Dusk 승인 시점에 열린 채팅에서 실행됩니다.'),
      undoMeta: null,
    };
  }

  if (method === 'memory.ask') {
    const question = String(rawParams.question || '').trim();
    if (!question) return { ok: false, error: 'memory.ask에는 질문(question) 문자열이 필요합니다.' };
    const mode = rawParams.mode === 'free' ? 'free' : 'memory';
    const chatRes = await resolveDuskChatBinding(adapter, rawParams, options, { required: false });
    const callParams = {
      ...(chatRes.chaId ? { chaId: chatRes.chaId } : {}),
      ...(chatRes.chatId ? { chatId: chatRes.chatId } : {}),
      question,
      mode,
    };
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      hostBinding: chatRes.hostBinding,
      label: proposal.title || `Dusk 루네에게 묻기 (${mode})`,
      before: `${chatRes.chaId && chatRes.chatId ? `대상 채팅: ${chatRes.chaId} / ${chatRes.chatId}\n` : ''}모드: ${mode}`,
      after: `질문: ${question}`,
      warning: 'Dusk AI 모델을 호출합니다(최대 3분 대기).',
      undoMeta: null,
    };
  }

  if (method === 'ai.run') {
    const hasMsgs = Array.isArray(rawParams.messages) && rawParams.messages.length > 0;
    const hasPrompt = typeof rawParams.prompt === 'string' && rawParams.prompt.trim().length > 0;
    if (!hasMsgs && !hasPrompt) {
      return { ok: false, error: 'ai.run에는 prompt 문자열 또는 messages 배열이 필요합니다.' };
    }
    const mode = rawParams.mode === 'model' ? 'model' : 'submodel';
    const callParams = hasMsgs
      ? { messages: clone(rawParams.messages), mode }
      : { prompt: String(rawParams.prompt), mode };
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams,
      label: proposal.title || `Dusk AI 요청 (${mode})`,
      before: `모델 모드: ${mode}`,
      after: hasMsgs ? `메시지 ${rawParams.messages.length}건 전송` : `프롬프트:\n${String(rawParams.prompt).slice(0, 800)}`,
      warning: 'Dusk 프로바이더·대체 모델 설정으로 AI를 호출합니다(최대 3분 대기).',
      undoMeta: null,
    };
  }

  if (method === 'ui.open') {
    const tab = typeof rawParams.tab === 'string' && rawParams.tab.trim() ? rawParams.tab.trim() : null;
    const destination = describeDuskTab(tab);
    const display = tab && destination !== tab ? `${destination} (${tab})` : destination;
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams: tab ? { tab } : null,
      label: proposal.title || `Dusk Atelier 열기 · ${destination}`,
      before: 'Dusk 화면 열기 요청',
      after: tab
        ? `${display} 화면을 엽니다. 세부 메뉴는 직접 선택하세요.`
        : 'Dusk Atelier의 기본 화면을 엽니다.',
      undoMeta: null,
    };
  }

  if (method === 'ui.toast') {
    const text = String(rawParams.text || '').trim().slice(0, 300);
    if (!text) return { ok: false, error: 'ui.toast에는 표시할 text가 필요합니다.' };
    return {
      ok: true,
      method,
      kind: def.kind,
      callParams: { text },
      label: proposal.title || 'Dusk 알림 표시',
      before: 'Dusk 알림 토스트',
      after: text,
      undoMeta: null,
    };
  }

  // Generic custom Dusk addon method (registered via globalThis.__duskBridge.addMethod)
  const callParams = Object.keys(rawParams).length > 0 ? rawParams : null;
  return {
    ok: true,
    method,
    kind: def.kind,
    callParams,
    label,
    before: `${method} (${def.kind})${def.desc ? ` — ${def.desc}` : ''}`,
    after: callParams ? formatDuskPreviewValue(callParams) : '(인자 없음)',
    warning: writeWarning || (def.kind === 'ai' ? 'Dusk AI 애드온 메서드를 호출합니다(최대 3분 대기).' : null),
    undoMeta: null,
  };
}

async function applyM3Proposal(adapter, proposal, target, options = {}) {
  const api = adapter.api;
  const binding = options.hostBinding || null;

  switch (proposal.action) {
    case 'update_theme': {
      const plan = await planThemeUpdate(adapter, proposal);
      if (!plan.ok) throw new Error(plan.error);
      const label = proposal.title || `테마 · 스타일 변경 (${Object.keys(plan.afterSummary).join(', ')})`;

      const applied = {
        colorSchemeName: false,
        colorScheme: false,
        textThemeName: false,
        customTextTheme: false,
      };
      const undoBefore = {
        colorSchemeName: plan.currentDb.colorSchemeName ?? plan.currentColorMeta?.name ?? null,
        colorScheme: plan.currentColorScheme,
        textThemeName: plan.currentDb.textTheme ?? plan.currentTextMeta?.name ?? null,
        customTextTheme: plan.currentTextTheme,
      };
      const undoAfter = {
        colorSchemeName: proposal.colorSchemeName !== undefined ? String(proposal.colorSchemeName).trim() : null,
        colorScheme: plan.mergedColorScheme,
        textThemeName: proposal.textThemeName !== undefined ? String(proposal.textThemeName).trim() : null,
        customTextTheme: plan.mergedTextTheme,
      };

      const rollbackThemeSteps = async () => {
        const failedRollbacks = [];
        const remainingBefore = {
          colorSchemeName: null,
          colorScheme: null,
          textThemeName: null,
          customTextTheme: null,
        };
        const remainingAfter = {
          colorSchemeName: null,
          colorScheme: null,
          textThemeName: null,
          customTextTheme: null,
        };
        let textPresetRestored = false;
        if (applied.customTextTheme) {
          if (!undoBefore.customTextTheme || typeof api?.setCustomTextTheme !== 'function') {
            failedRollbacks.push('customTextTheme(이전 텍스트 테마 미확보)');
            remainingBefore.customTextTheme = undoBefore.customTextTheme;
            remainingAfter.customTextTheme = undoAfter.customTextTheme;
          } else {
            let customTextValueRestored = false;
            try {
              await api.setCustomTextTheme(unwrapTextTheme(undoBefore.customTextTheme));
              customTextValueRestored = true;
            } catch (rbErr) {
              failedRollbacks.push(`customTextTheme(${rbErr?.message || rbErr})`);
              remainingBefore.customTextTheme = undoBefore.customTextTheme;
              remainingAfter.customTextTheme = undoAfter.customTextTheme;
              remainingBefore.textThemeName = undoBefore.textThemeName;
              remainingAfter.textThemeName = undoAfter.textThemeName ?? 'custom';
            }
            if (customTextValueRestored) {
              if (undoBefore.textThemeName && ALLOWED_TEXT_THEME_PRESETS.has(undoBefore.textThemeName)) {
                if (typeof api?.changeTextTheme === 'function') {
                  try {
                    await api.changeTextTheme(undoBefore.textThemeName);
                    textPresetRestored = true;
                  } catch (presetErr) {
                    failedRollbacks.push(`textThemeName(${presetErr?.message || presetErr})`);
                    remainingBefore.textThemeName = undoBefore.textThemeName;
                    remainingAfter.textThemeName = 'custom';
                  }
                } else {
                  failedRollbacks.push('textThemeName(복구 API 없음)');
                  remainingBefore.textThemeName = undoBefore.textThemeName;
                  remainingAfter.textThemeName = 'custom';
                }
              } else if (undoBefore.textThemeName !== 'custom') {
                failedRollbacks.push('textThemeName(이전 프리셋 미확보)');
                remainingBefore.textThemeName = undoBefore.textThemeName;
                remainingAfter.textThemeName = 'custom';
              }
            }
          }
        }
        if (applied.textThemeName && !textPresetRestored) {
          if (undoBefore.textThemeName === 'custom') {
            if (!undoBefore.customTextTheme || typeof api?.setCustomTextTheme !== 'function') {
              failedRollbacks.push('textThemeName(이전 커스텀 텍스트 테마 미확보)');
              remainingBefore.textThemeName = undoBefore.textThemeName;
              remainingAfter.textThemeName = undoAfter.textThemeName;
            } else {
              try {
                await api.setCustomTextTheme(unwrapTextTheme(undoBefore.customTextTheme));
              } catch (rbErr) {
                failedRollbacks.push(`textThemeName(${rbErr?.message || rbErr})`);
                remainingBefore.textThemeName = undoBefore.textThemeName;
                remainingBefore.customTextTheme = undoBefore.customTextTheme;
                remainingAfter.textThemeName = undoAfter.textThemeName;
              }
            }
          } else if (!undoBefore.textThemeName || !ALLOWED_TEXT_THEME_PRESETS.has(undoBefore.textThemeName) || typeof api?.changeTextTheme !== 'function') {
            failedRollbacks.push('textThemeName(이전 텍스트 프리셋 미확보)');
            remainingBefore.textThemeName = undoBefore.textThemeName;
            remainingAfter.textThemeName = undoAfter.textThemeName;
          } else {
            try {
              await api.changeTextTheme(undoBefore.textThemeName);
            } catch (rbErr) {
              failedRollbacks.push(`textThemeName(${rbErr?.message || rbErr})`);
              remainingBefore.textThemeName = undoBefore.textThemeName;
              remainingAfter.textThemeName = undoAfter.textThemeName;
            }
          }
        }
        let colorPresetRestored = false;
        if (applied.colorScheme) {
          if (!undoBefore.colorScheme || typeof api?.setColorScheme !== 'function') {
            failedRollbacks.push('colorScheme(이전 색상 상태 미확보)');
            remainingBefore.colorScheme = undoBefore.colorScheme;
            remainingAfter.colorScheme = undoAfter.colorScheme;
          } else {
            let colorValueRestored = false;
            try {
              await api.setColorScheme(unwrapColorScheme(undoBefore.colorScheme));
              colorValueRestored = true;
            } catch (rbErr) {
              failedRollbacks.push(`colorScheme(${rbErr?.message || rbErr})`);
              remainingBefore.colorScheme = undoBefore.colorScheme;
              remainingAfter.colorScheme = undoAfter.colorScheme;
              remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
              remainingAfter.colorSchemeName = undoAfter.colorSchemeName ?? 'custom';
            }
            if (colorValueRestored) {
              if (undoBefore.colorSchemeName && ALLOWED_COLOR_SCHEME_PRESETS.has(undoBefore.colorSchemeName)) {
                if (typeof api?.changeColorScheme === 'function') {
                  try {
                    await api.changeColorScheme(undoBefore.colorSchemeName);
                    colorPresetRestored = true;
                  } catch (presetErr) {
                    failedRollbacks.push(`colorSchemeName(${presetErr?.message || presetErr})`);
                    remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
                    remainingAfter.colorSchemeName = 'custom';
                  }
                } else {
                  failedRollbacks.push('colorSchemeName(복구 API 없음)');
                  remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
                  remainingAfter.colorSchemeName = 'custom';
                }
              } else if (undoBefore.colorSchemeName !== 'custom') {
                failedRollbacks.push('colorSchemeName(이전 프리셋 미확보)');
                remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
                remainingAfter.colorSchemeName = 'custom';
              }
            }
          }
        }
        if (applied.colorSchemeName && !colorPresetRestored) {
          if (undoBefore.colorSchemeName === 'custom') {
            if (!undoBefore.colorScheme || typeof api?.setColorScheme !== 'function') {
              failedRollbacks.push('colorSchemeName(이전 커스텀 색상 미확보)');
              remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
              remainingAfter.colorSchemeName = undoAfter.colorSchemeName;
            } else {
              try {
                await api.setColorScheme(unwrapColorScheme(undoBefore.colorScheme));
              } catch (rbErr) {
                failedRollbacks.push(`colorSchemeName(${rbErr?.message || rbErr})`);
                remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
                remainingBefore.colorScheme = undoBefore.colorScheme;
                remainingAfter.colorSchemeName = undoAfter.colorSchemeName;
              }
            }
          } else if (!undoBefore.colorSchemeName || !ALLOWED_COLOR_SCHEME_PRESETS.has(undoBefore.colorSchemeName) || typeof api?.changeColorScheme !== 'function') {
            failedRollbacks.push('colorSchemeName(이전 색상 프리셋 미확보)');
            remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
            remainingAfter.colorSchemeName = undoAfter.colorSchemeName;
          } else {
            try {
              await api.changeColorScheme(undoBefore.colorSchemeName);
            } catch (rbErr) {
              failedRollbacks.push(`colorSchemeName(${rbErr?.message || rbErr})`);
              remainingBefore.colorSchemeName = undoBefore.colorSchemeName;
              remainingAfter.colorSchemeName = undoAfter.colorSchemeName;
            }
          }
        }
        const hasRecoverableInverse = Boolean(
          remainingBefore.colorScheme ||
          (remainingBefore.colorSchemeName && ALLOWED_COLOR_SCHEME_PRESETS.has(remainingBefore.colorSchemeName)) ||
          remainingBefore.customTextTheme ||
          (remainingBefore.textThemeName && ALLOWED_TEXT_THEME_PRESETS.has(remainingBefore.textThemeName))
        );
        return { failedRollbacks, remainingBefore, remainingAfter, hasRecoverableInverse };
      };

      try {
        if (proposal.colorSchemeName !== undefined && typeof api?.changeColorScheme === 'function') {
          await api.changeColorScheme(undoAfter.colorSchemeName);
          applied.colorSchemeName = true;
        }
        if (plan.mergedColorScheme && typeof api?.setColorScheme === 'function') {
          await api.setColorScheme(plan.mergedColorScheme);
          applied.colorScheme = true;
        }
        if (proposal.textThemeName !== undefined && typeof api?.changeTextTheme === 'function') {
          await api.changeTextTheme(undoAfter.textThemeName);
          applied.textThemeName = true;
        }
        if (plan.mergedTextTheme && typeof api?.setCustomTextTheme === 'function') {
          await api.setCustomTextTheme(plan.mergedTextTheme);
          applied.customTextTheme = true;
        }
      } catch (err) {
        const hadAnyApplied = Object.values(applied).some(Boolean);
        if (hadAnyApplied) {
          const rb = await rollbackThemeSteps();
          if (rb.failedRollbacks.length > 0) {
            const partialUndoId = rb.hasRecoverableInverse
              ? adapter._recordChange(
                  { type: 'host_api', kind: 'theme' },
                  [{ op: 'host_api', before: rb.remainingBefore, after: rb.remainingAfter }],
                  `${label} (부분 적용)`
                )
              : null;
            const recoveryHint = partialUndoId
              ? '남은 변경은 되돌리기로 재시도할 수 있습니다.'
              : '적용 전 상태를 확보하지 못해 자동 되돌리기를 생성할 수 없으니 RisuAI 설정에서 수동 복원해 주세요.';
            /** @type {CodedError} */
            const wrapped = new Error(
              `테마 적용 중 오류가 발생했고 일부 자동 복구에 실패했습니다(${rb.failedRollbacks.join(', ')}). ${recoveryHint} 원인: ${err?.message || err}`
            );
            wrapped.undoId = partialUndoId;
            wrapped.partialApplied = true;
            throw wrapped;
          }
          throw new Error(`테마 적용 중 오류가 발생해 이전 변경을 모두 원복했습니다: ${err?.message || err}`);
        }
        throw err;
      }

      const hasHostApiChanges = Object.values(applied).some(Boolean);
      let undoId = null;
      if (hasHostApiChanges) {
        undoId = adapter._recordChange(
          { type: 'host_api', kind: 'theme' },
          [{ op: 'host_api', before: undoBefore, after: undoAfter }],
          label
        );
      }

      if (proposal.customCSS !== undefined || proposal.guiHTML !== undefined) {
        const beforeDb = {};
        const nextDb = {};
        if (proposal.customCSS !== undefined) {
          beforeDb.customCSS = plan.currentDb.customCSS ?? '';
          nextDb.customCSS = String(proposal.customCSS);
        }
        if (proposal.guiHTML !== undefined) {
          beforeDb.guiHTML = plan.currentDb.guiHTML ?? '';
          nextDb.guiHTML = String(proposal.guiHTML);
        }
        try {
          const dbUndoId = await adapter._commitDb(beforeDb, nextDb, label, undoId ? { appendTo: undoId } : {});
          if (!undoId) undoId = dbUndoId;
        } catch (dbErr) {
          if (hasHostApiChanges) {
            const rb = await rollbackThemeSteps();
            if (rb.failedRollbacks.length === 0 && undoId) {
              adapter.clearUndoHistory({ undoId });
              throw new Error(`테마 DB 스타일 저장에 실패해 앞선 테마 변경을 모두 원복했습니다: ${dbErr?.message || dbErr}`);
            }
            if (undoId) {
              adapter.clearUndoHistory({ undoId });
            }
            const partialUndoId = rb.hasRecoverableInverse
              ? adapter._recordChange(
                  { type: 'host_api', kind: 'theme' },
                  [{ op: 'host_api', before: rb.remainingBefore, after: rb.remainingAfter }],
                  `${label} (부분 적용)`
                )
              : null;
            /** @type {CodedError} */
            const wrapped = new Error(
              `테마 DB 스타일 저장에 실패했고 앞선 테마 일부 자동 복구에 실패했습니다(${rb.failedRollbacks.join(', ')}): ${dbErr?.message || dbErr}`
            );
            wrapped.undoId = partialUndoId;
            wrapped.partialApplied = true;
            throw wrapped;
          }
          throw dbErr;
        }
      }
      return { ok: true, message: `${label} 적용 완료`, undoId };
    }

    case 'set_chat_panel': {
      const plan = planChatPanel(adapter, proposal);
      if (!plan.ok) throw new Error(plan.error);
      const nextVal = plan.clear ? null : plan.afterHtml;
      await api.setChatPanel(nextVal);
      adapter._chatPanelState = plan.clear ? null : { html: plan.afterHtml, title: plan.title };
      const undoId = adapter._recordChange(
        { type: 'host_api', kind: 'chat_panel' },
        [{ op: 'host_api', before: plan.beforeHtml || null, after: nextVal }],
        plan.title
      );
      return { ok: true, message: plan.clear ? '채팅 HUD 패널을 닫았습니다.' : `${plan.title} 적용 완료`, undoId };
    }

    case 'register_asset': {
      const plan = await planRegisterAsset(adapter, proposal, target, binding, options);
      if (!plan.ok) {
        if (plan.code === 'TARGET_CHANGED') throw adapter.targetChangedError(plan.error);
        throw new Error(plan.error);
      }

      if (plan.mode === 'inlay') {
        // Upstream signature: createInlay(data: Uint8Array | string, options?: { name?: string }): Promise<string | null>
        // RisuNest preserves SVG MIME only when given a data:image/svg+xml;base64,... URI string.
        // Pass a fresh Uint8Array copy for non-SVG/other hosts because upstream transfers/detaches the ArrayBuffer.
        const hostFlavor = adapter.detectHostFlavor?.()?.name || '';
        const isSvg = /^image\/svg\+xml\b/i.test(String(plan.decoded.mimeType || ''));
        const inlayPayload =
          hostFlavor === 'RisuNest' && isSvg
            ? `data:image/svg+xml;base64,${bytesToBase64(plan.decoded.bytes)}`
            : new Uint8Array(plan.decoded.bytes);
        let inlayRes;
        try {
          inlayRes = await api.createInlay(inlayPayload, { name: plan.name });
        } catch (err) {
          if (/not found|not supported|not a function/i.test(String(err?.message || err || ''))) {
            throw new Error('현재 호스트는 createInlay API를 지원하지 않습니다(예: HaejeokRisuai). 에셋 등록에는 character_asset/module_asset 모드를 사용하세요.');
          }
          throw err;
        }
        if (!inlayRes || (typeof inlayRes !== 'string' && typeof inlayRes?.id !== 'string')) {
          throw new Error('인레이 생성 권한이 거부되었거나 호스트가 이미지 데이터 변환에 실패했습니다.');
        }
        const inlayId = typeof inlayRes === 'string' ? inlayRes : inlayRes.id;
        const undoId = adapter._recordChange(
          { type: 'host_api', kind: 'inlay' },
          [{ op: 'host_api', before: null, after: { inlayId, name: plan.name } }],
          plan.label
        );
        return { ok: true, message: `인레이 등록 완료: {{inlay::${inlayId}}}`, inlayId, undoId };
      }

      if (plan.mode === 'module_asset') {
        // Upstream saveAsset(data: Uint8Array): Promise<string>
        const saved = await api.saveAsset(new Uint8Array(plan.decoded.bytes));
        const savedId = typeof saved === 'string' ? saved : String(saved?.id || saved?.path || `${plan.name}.${plan.ext}`);
        const nextMod = clone(plan.modules[plan.moduleIndex]);
        if (!Array.isArray(nextMod.assets)) nextMod.assets = [];
        nextMod.assets.push([plan.name, savedId, plan.ext]);
        const undoId = await adapter._commitModuleAt(
          plan.modules,
          plan.moduleIndex,
          nextMod,
          plan.label,
          {
            ...(plan.hostBinding?.pinnedModuleOwner ? { pinnedModuleOwner: plan.hostBinding.pinnedModuleOwner } : {}),
          }
        );
        return { ok: true, message: `${plan.label} 완료 (ID: ${savedId})`, assetId: savedId, undoId };
      }

      const nextChar = clone(plan.char);
      if (!Array.isArray(nextChar[plan.targetField])) nextChar[plan.targetField] = [];
      let savedId = plan.assetId || null;

      if (plan.mode === 'rename_asset') {
        nextChar[plan.targetField][plan.assetIdx] = [plan.name, ...nextChar[plan.targetField][plan.assetIdx].slice(1)];
      } else if (plan.mode === 'bind_asset') {
        nextChar[plan.targetField].push(plan.entry);
      } else if (plan.mode === 'character_asset') {
        const saved = await api.saveAsset(new Uint8Array(plan.decoded.bytes));
        savedId = typeof saved === 'string' ? saved : String(saved?.id || saved?.path || `${plan.name}.${plan.ext}`);
        const entry = plan.targetField === 'emotionImages'
          ? [plan.name, savedId]
          : [plan.name, savedId, plan.ext];
        nextChar[plan.targetField].push(entry);
      }

      const undoId = await adapter._commitCharacterAt(plan.char, plan.charIndex, nextChar, plan.label, {
        crossCharacter: plan.crossCharacter,
      });
      return { ok: true, message: `${plan.label} 완료${savedId ? ` (ID: ${savedId})` : ''}`, assetId: savedId, undoId };
    }

    case 'repair_workspace': {
      const plan = await planWorkspaceRepair(adapter, proposal, binding);
      if (!plan.ok) throw new Error(plan.error);
      let undoId = null;
      if (plan.charBundle) {
        undoId = await adapter._commitCharacterAt(
          plan.charBundle.char,
          plan.charBundle.charIndex,
          plan.charBundle.nextChar,
          plan.label,
          { crossCharacter: plan.charBundle.crossCharacter }
        );
      }
      if (plan.chatBundle) {
        undoId = await adapter._commitChat(
          plan.chatBundle.chat,
          plan.chatBundle.charIndex,
          plan.chatBundle.chatIndex,
          plan.chatBundle.nextChat,
          plan.label,
          {
            char: plan.chatBundle.char,
            crossCharacter: plan.chatBundle.crossCharacter,
            crossChat: plan.chatBundle.crossChat,
            ...(undoId ? { appendTo: undoId } : {}),
          }
        );
      }
      if (plan.doCharOrder) {
        await api.checkCharOrder();
        const afterDb = (await adapter.readDbSubset(['characterOrder'])) || {};
        const afterOrder = Array.isArray(afterDb.characterOrder) ? clone(afterDb.characterOrder) : null;
        undoId = adapter._recordChange(
          { type: 'host_api', kind: 'char_order' },
          [{ op: 'host_api', before: plan.beforeCharOrder, after: afterOrder }],
          plan.label,
          undoId ? { appendTo: undoId } : {}
        );
      }
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'manage_chat_messages': {
      const plan = await planManageChatMessages(adapter, proposal, binding);
      if (!plan.ok) throw new Error(plan.error);
      const msgPin = plan.pinnedMessage;
      const undoId = await adapter._commitChat(
        plan.chat,
        plan.charIndex,
        plan.chatIndex,
        plan.nextChat,
        plan.label,
        {
          char: plan.char,
          crossCharacter: plan.crossCharacter,
          crossChat: plan.crossChat,
          expectedChatBinding: plan.hostBinding,
          verifyLive: (liveChat) => {
            if (liveChat && Object.hasOwn(liveChat, 'message') && liveChat.message === undefined) {
              throw adapter.targetChangedError('저장 직전 채팅 메시지 목록이 undefined 속성으로 변경되어 중단했습니다.');
            }
            if (hasSparseHole(liveChat?.message)) {
              throw adapter.targetChangedError('저장 직전 채팅 메시지 목록에 희소 배열 빈 슬롯이 포함되어 중단했습니다.');
            }
            if (msgPin) adapter.verifyMessagePin(liveChat, plan.msgIdx, msgPin, '저장');
          },
          rebaseLive: plan.op === 'delete' && msgPin
            ? (liveChat) => {
                if (liveChat && Object.hasOwn(liveChat, 'message') && liveChat.message === undefined) {
                  throw adapter.targetChangedError('저장 직전 채팅 메시지 목록이 undefined 속성으로 변경되어 삭제를 중단했습니다.');
                }
                if (hasSparseHole(liveChat?.message)) {
                  throw adapter.targetChangedError('저장 직전 채팅 메시지 목록에 희소 배열 빈 슬롯이 포함되어 삭제를 중단했습니다.');
                }
                adapter.verifyMessagePin(liveChat, plan.msgIdx, msgPin, '삭제');
                const liveMsgs = Array.isArray(liveChat?.message) ? liveChat.message : [];
                if (hasNonJsonLosslessValue(liveMsgs[plan.msgIdx])) {
                  throw adapter.targetChangedError('저장 직전 메시지 항목에 JSON으로 무손실 복원할 수 없는 특수 데이터가 포함되어 있어 삭제를 중단했습니다.');
                }
                return { ...liveChat, message: liveMsgs.filter((_, i) => i !== plan.msgIdx) };
              }
            : null,
          buildPostMessagePin: plan.op !== 'delete' && msgPin
            ? (savedChat) => adapter.buildMessagePin(savedChat, plan.msgIdx)
            : null,
        }
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'update_memory': {
      const plan = await planUpdateMemory(adapter, proposal, binding);
      if (!plan.ok) throw new Error(plan.error);
      const memPin = plan.pinnedMemory;
      const undoId = await adapter._commitChat(
        plan.chat,
        plan.charIndex,
        plan.chatIndex,
        plan.nextChat,
        plan.label,
        {
          char: plan.char,
          crossCharacter: plan.crossCharacter,
          crossChat: plan.crossChat,
          expectedChatBinding: plan.hostBinding,
          verifyLive: (liveChat) => {
            if (plan.memoryType === 'hypaV3') {
              assertValidHypaV3Container(liveChat, adapter, '저장 직전');
            } else if (plan.memoryType === 'hypaV2') {
              assertValidHypaV2Container(liveChat, adapter, '저장 직전');
            }
            if (memPin) {
              adapter.verifyMemoryPin(liveChat, memPin, '저장');
            }
          },
          rebaseLive: plan.memoryType === 'hypaV3' && plan.op === 'remove' && memPin
            ? (liveChat) => {
                assertValidHypaV3Container(liveChat, adapter, '저장 직전');
                adapter.verifyMemoryPin(liveChat, memPin, '삭제');
                const liveHypa = liveChat.hypaV3Data;
                const liveSummaries = Array.isArray(liveHypa?.summaries) ? liveHypa.summaries : [];
                const liveEntry = liveSummaries[plan.summaryIndex];
                if (!isPlainMemoryObject(liveEntry) || hasNonJsonLosslessValue(liveEntry)) {
                  throw adapter.targetChangedError('저장 직전 HypaV3 요약 항목에 JSON으로 무손실 복원할 수 없는 특수 데이터(Map/Set 등)가 포함되어 있어 삭제를 중단했습니다.');
                }
                const nextSummaries = liveSummaries.filter((_, i) => i !== plan.summaryIndex);
                return { ...liveChat, hypaV3Data: { ...liveHypa, summaries: nextSummaries } };
              }
            : (plan.memoryType === 'hypaV3' && plan.op === 'add' && plan.addedEntry
                ? (liveChat) => {
                    assertValidHypaV3Container(liveChat, adapter, '저장 직전');
                    const liveHypa = liveChat.hypaV3Data === undefined || liveChat.hypaV3Data === null
                      ? { summaries: [], metrics: {} }
                      : liveChat.hypaV3Data;
                    const liveSummaries = Array.isArray(liveHypa.summaries) ? liveHypa.summaries : [];
                    const nextSummaries = [...liveSummaries, clone(plan.addedEntry)];
                    return { ...liveChat, hypaV3Data: { ...liveHypa, summaries: nextSummaries } };
                  }
                : null),
          buildPostMemoryPin: plan.op !== 'remove' && (memPin || (plan.memoryType === 'hypaV3' && plan.op === 'add'))
            ? (savedChat, baseChat) => {
                if (plan.memoryType === 'hypaV3' && plan.op === 'add') {
                  const list = Array.isArray(savedChat?.hypaV3Data?.summaries) ? savedChat.hypaV3Data.summaries : [];
                  const addedIdx = list.length - 1;
                  const createdContainer = baseChat?.hypaV3Data === undefined || baseChat?.hypaV3Data === null;
                  return addedIdx >= 0 ? adapter.buildMemoryPin(savedChat, 'hypaV3', addedIdx, { createdContainer }) : null;
                }
                return adapter.buildMemoryPin(savedChat, plan.memoryType, plan.summaryIndex);
              }
            : null,
        }
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'update_onboarding': {
      if (binding && typeof binding === 'object' && (!binding.beforeOnboardingHash || (!binding.charId && !binding.charName))) {
        throw adapter.targetChangedError('구버전에서 저장되어 캐릭터 식별자 또는 온보딩 지문 검증 정보가 없는 제안입니다. 대상 캐릭터를 확인한 뒤 다시 요청해 주세요.');
      }
      const plan = await planUpdateOnboarding(adapter, proposal, binding);
      if (!plan.ok) {
        /** @type {CodedError} */
        const err = new Error(plan.error);
        if (plan.code) err.code = plan.code;
        throw err;
      }
      const undoId = await adapter._commitCharacterAt(
        plan.char,
        plan.charIndex,
        plan.nextChar,
        plan.label,
        {
          crossCharacter: plan.crossCharacter,
          verifyLive: (liveChar) => {
            if (binding?.beforeOnboardingHash && canonicalOnboardingFingerprint(liveChar?.onboarding ?? null) !== binding.beforeOnboardingHash) {
              throw adapter.targetChangedError('저장 직전 캐릭터 온보딩 설정이 변경되어 덮어쓰기를 중단했습니다. 다시 요청해 주세요.');
            }
          },
        }
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }
    case 'upsert_plugin': {
      if (!binding || !binding.pluginName || !binding.pluginOperation || !binding.afterScriptHash) {
        throw new Error('플러그인 설치/업데이트에는 유효한 미리보기 바인딩이 필요합니다. 다시 미리보기를 생성해 주세요.');
      }
      const plan = await planUpsertPlugin(adapter, proposal, target, binding);
      if (!plan.ok) {
        /** @type {CodedError} */
        const err = new Error(plan.error);
        if (plan.code) err.code = plan.code;
        throw err;
      }
      if (plan.hostBinding.afterScriptHash !== binding.afterScriptHash) {
        throw adapter.targetChangedError('미리보기 이후 플러그인 검증 결과가 변경되어 중단했습니다. 다시 요청해 주세요.');
      }
      const tx = await adapter._writeV3PluginTransaction({
        mode: 'apply',
        operation: plan.pluginOperation,
        pluginName: plan.pluginName,
        meta: plan.meta,
        normalizedScript: plan.validatedScript,
        expectedBeforeScriptHash: plan.beforeScriptHash,
        destructiveConfirmed: Boolean(options?.destructiveConfirmed),
      });
      if (tx.noop) {
        return { ok: true, noop: true, message: tx.message, undoId: null };
      }
      if (plan.pluginOperation === 'create') {
        return {
          ok: true,
          message: '신규 설치 저장 완료 · 재시작(재로딩) 후 적용 · 자동 되돌리기 불가',
          undoId: null,
        };
      }
      const undoId = adapter._recordChange(
        { type: 'host_api', kind: 'plugin_v3', pluginName: plan.pluginName },
        [{
          op: 'host_api',
          beforeScript: tx.prevScript,
          beforeMeta: tx.prevPublicMeta,
          afterScriptHash: tx.afterScriptHash,
        }],
        `API v3 플러그인 업데이트 (${plan.pluginName})`
      );
      return {
        ok: true,
        message: '업데이트 저장 완료 · 재시작(재로딩) 후 적용 · 이전 코드로 되돌리기 가능',
        undoId,
      };
    }

    case 'update_group_chat': {
      const plan = await planUpdateGroupChat(adapter, proposal, binding);
      if (!plan.ok) throw new Error(plan.error);
      const undoId = await adapter._commitCharacterAt(
        plan.char,
        plan.charIndex,
        plan.nextChar,
        plan.label,
        { crossCharacter: plan.crossCharacter }
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'organize_chat_folders': {
      const plan = await planOrganizeChatFolders(adapter, proposal, binding);
      if (!plan.ok) throw new Error(plan.error);
      const movedPins = Array.isArray(plan.movedChatPins) ? plan.movedChatPins : [];
      const pinnedFolderId = plan.pinnedFolderId || null;
      const plannedPlaceholderIndices = new Set((plan.placeholderUpdates || []).map(u => u.chatIndex));
      const assertValidFolderContainers = (liveChar) => {
        if (liveChar && Object.hasOwn(liveChar, 'chatFolders') && liveChar.chatFolders === undefined) {
          throw adapter.targetChangedError('저장 직전 채팅 폴더 목록 속성이 undefined로 변경되어 무손실 복원을 보장할 수 없어 중단했습니다.');
        }
        if (liveChar && Object.hasOwn(liveChar, 'chats') && liveChar.chats === undefined) {
          throw adapter.targetChangedError('저장 직전 채팅 목록 속성이 undefined로 변경되어 무손실 복원을 보장할 수 없어 중단했습니다.');
        }
        if (hasSparseHole(liveChar?.chatFolders) || hasSparseHole(liveChar?.chats)) {
          throw adapter.targetChangedError('저장 직전 채팅 또는 폴더 목록에 희소 배열 빈 슬롯(sparse hole)이 포함되어 무손실 복원을 보장할 수 없어 중단했습니다.');
        }
      };
      const verifyFolderAndPins = (liveChar) => {
        assertValidFolderContainers(liveChar);
        if (pinnedFolderId) {
          const liveFolders = Array.isArray(liveChar?.chatFolders) ? liveChar.chatFolders : [];
          const folderHits = liveFolders.filter(f => f && f.id === pinnedFolderId).length;
          if (folderHits !== 1) {
            throw adapter.targetChangedError(
              folderHits > 1
                ? '저장 직전 동일한 ID를 가진 채팅 폴더가 중복되어 중단했습니다.'
                : '저장 직전 지정한 대상 채팅 폴더가 삭제되었거나 변경되어 중단했습니다. 다시 시도해 주세요.'
            );
          }
        }
        if (movedPins.length > 0) {
          const liveChats = Array.isArray(liveChar?.chats) ? liveChar.chats : [];
          for (const pin of movedPins) {
            const lc = liveChats[pin.chatIndex];
            if (!lc) {
              throw adapter.targetChangedError(`저장 직전 이동할 채팅 #${pin.chatIndex + 1}이(가) 사라져 중단했습니다.`);
            }
            if (pin.chatId) {
              if (lc.id !== pin.chatId) {
                throw adapter.targetChangedError(`저장 직전 채팅 #${pin.chatIndex + 1}의 순서가 변경되어 폴더 이동을 중단했습니다.`);
              }
              if (liveChats.filter(c => c && c.id === pin.chatId).length !== 1) {
                throw adapter.targetChangedError('저장 직전 동일한 ID의 채팅이 중복되어 폴더 이동을 중단했습니다.');
              }
            } else if (!lc._placeholder) {
              adapter._verifyPinnedChatIdentity(lc, pin.chatIndex, liveChar, pin, '저장', { allowAppendedMessages: true });
            }
            if (pin.expectedFolderId !== undefined && (!lc._placeholder || Object.hasOwn(lc, 'folderId'))) {
              if ((lc.folderId ?? null) !== pin.expectedFolderId) {
                throw adapter.targetChangedError(`저장 직전 채팅 #${pin.chatIndex + 1}의 원래 소속 폴더가 변경되어 중단했습니다.`);
              }
            }
          }
        }
      };
      let undoId = await adapter._commitCharacterAt(
        plan.char,
        plan.charIndex,
        plan.nextChar,
        plan.label,
        {
          crossCharacter: plan.crossCharacter,
          verifyLive: verifyFolderAndPins,
          verifyEvenIfEmpty: true,
          rebaseLive: plan.op === 'delete_folder' && pinnedFolderId
            ? (liveChar) => {
                verifyFolderAndPins(liveChar);
                const liveFolders = Array.isArray(liveChar?.chatFolders) ? liveChar.chatFolders : [];
                const liveChats = Array.isArray(liveChar?.chats) ? liveChar.chats : [];
                const nextFolders = liveFolders.filter(f => f && f.id !== pinnedFolderId);
                const nextChats = liveChats.map((lc, idx) => {
                  if (!lc) return lc;
                  if (lc._placeholder) {
                    if (lc.folderId === pinnedFolderId && !plannedPlaceholderIndices.has(idx)) {
                      throw adapter.targetChangedError(`저장 직전 지연 로드된 채팅 #${idx + 1}이(가) 삭제 대상 폴더에 새로 배치되어 중단했습니다. 다시 시도해 주세요.`);
                    }
                    return lc;
                  }
                  if (lc.folderId === pinnedFolderId) {
                    return { ...lc, folderId: null };
                  }
                  return lc;
                });
                return { ...liveChar, chatFolders: nextFolders, chats: nextChats };
              }
            : null,
        }
      );
      const verifyDestFolderUnique = (ownerObj, destFolderId) => {
        if (!destFolderId) return;
        const liveFolders = Array.isArray(ownerObj?.chatFolders) ? ownerObj.chatFolders : [];
        const folderHits = liveFolders.filter(f => f && f.id === destFolderId).length;
        if (folderHits !== 1) {
          throw adapter.targetChangedError(
            folderHits > 1
              ? '저장 직전 동일한 ID를 가진 목적 채팅 폴더가 중복되어 중단했습니다.'
              : '저장 직전 목적 채팅 폴더가 삭제되었거나 변경되어 중단했습니다. 다시 시도해 주세요.'
          );
        }
      };
      const expectedCharIdentity = {
        charIndex: plan.charIndex,
        ...adapter.getCharIdentity(plan.char),
      };
      const readLatestOwnerForPlaceholder = async () => {
        if (plan.crossCharacter) {
          const live = await adapter._getCharacterAt(plan.charIndex);
          if (!live) throw adapter.targetChangedError('저장 직전 대상 캐릭터를 확인할 수 없어 중단했습니다.');
          const liveId = live.chaId ?? live.id ?? null;
          if (expectedCharIdentity.charId && liveId !== expectedCharIdentity.charId) {
            throw adapter.targetChangedError('저장 직전 대상 캐릭터가 변경되어 중단했습니다.');
          }
          if (!expectedCharIdentity.charId && expectedCharIdentity.charName !== undefined && live.name !== expectedCharIdentity.charName) {
            throw adapter.targetChangedError('저장 직전 대상 캐릭터가 변경되어 중단했습니다.');
          }
          return live;
        }
        const liveAct = await adapter.readActiveCharacter();
        if (
          !liveAct?.char ||
          (Number.isInteger(liveAct.charIndex) && liveAct.charIndex !== plan.charIndex) ||
          (expectedCharIdentity.charId && (liveAct.char.chaId ?? liveAct.char.id ?? null) !== expectedCharIdentity.charId) ||
          (!expectedCharIdentity.charId && expectedCharIdentity.charName !== undefined && liveAct.char.name !== expectedCharIdentity.charName)
        ) {
          throw adapter.targetChangedError('저장 직전 활성 캐릭터가 변경되어 중단했습니다.');
        }
        return liveAct.char;
      };
      try {
        for (const upd of plan.placeholderUpdates || []) {
          const latestOwner = await readLatestOwnerForPlaceholder();
          verifyDestFolderUnique(latestOwner, upd.folderId);
          const realChat = await adapter._readChatAt(plan.charIndex, upd.chatIndex, latestOwner, { strict: true });
          if (!realChat) throw adapter.targetChangedError(`이동할 채팅 #${upd.chatIndex + 1}을(를) 확인할 수 없어 중단했습니다.`);
          if (upd.pin) {
            adapter._verifyPinnedChatIdentity(realChat, upd.chatIndex, latestOwner, upd.pin, '적용', { allowAppendedMessages: true });
          }
          if (upd.expectedFolderId !== undefined && (realChat.folderId ?? null) !== upd.expectedFolderId) {
            throw adapter.targetChangedError(`저장 직전 채팅 #${upd.chatIndex + 1}의 원래 소속 폴더가 변경되어 중단했습니다. 다시 시도해 주세요.`);
          }
          const nextChat = clone(realChat);
          nextChat.folderId = upd.folderId;
          const chatUndoId = await adapter._commitChat(
            realChat,
            plan.charIndex,
            upd.chatIndex,
            nextChat,
            plan.label,
            {
              char: latestOwner,
              crossCharacter: plan.crossCharacter,
              crossChat: true,
              expectedChatBinding: upd.pin || null,
              verifyLive: (liveChat, liveOwner) => {
                verifyDestFolderUnique(liveOwner || latestOwner, upd.folderId);
                if (upd.expectedFolderId !== undefined && (liveChat?.folderId ?? null) !== upd.expectedFolderId) {
                  throw adapter.targetChangedError(`저장 직전 채팅 #${upd.chatIndex + 1}의 원래 소속 폴더가 변경되어 중단했습니다. 다시 시도해 주세요.`);
                }
              },
              appendTo: undoId,
            }
          );
          if (!undoId && chatUndoId) undoId = chatUndoId;
        }
      } catch (err) {
        if (undoId) {
          const checkLiveUndoId = () =>
            (typeof adapter.hasUndoRecord === 'function'
              ? adapter.hasUndoRecord(undoId)
              : Boolean(Array.isArray(adapter.undoStack) && adapter.undoStack.some(r => r && r.id === undoId)))
              ? undoId
              : null;
          try {
            const rb = await adapter.undo(undoId);
            if (rb?.ok && (!rb.conflicts || rb.conflicts.length === 0)) {
              throw err;
            }
            const remainingUndoId = checkLiveUndoId();
            /** @type {CodedError} */
            const partialErr = new Error(
              remainingUndoId
                ? `${err?.message || '채팅 폴더 저장 실패'} (선행 변경이 먼저 적용되었으나 자동 롤백에 충돌이 발생했습니다. Undo ID: ${remainingUndoId})`
                : `${err?.message || '채팅 폴더 저장 실패'} (선행 변경이 먼저 적용되었으나 자동 롤백 충돌로 Undo 기록이 제거되었습니다. 현재 폴더 상태를 직접 확인해 주세요.)`
            );
            partialErr.undoId = remainingUndoId;
            partialErr.partialApplied = true;
            throw partialErr;
          } catch (rbErr) {
            if (rbErr === err || rbErr?.partialApplied) throw rbErr;
            const remainingUndoId = checkLiveUndoId();
            /** @type {CodedError} */
            const partialErr = new Error(
              remainingUndoId
                ? `${err?.message || '채팅 폴더 저장 실패'} (선행 변경 자동 롤백 실패: ${rbErr?.message || rbErr}. Undo ID: ${remainingUndoId})`
                : `${err?.message || '채팅 폴더 저장 실패'} (선행 변경 자동 롤백 실패로 Undo 기록이 제거되었습니다: ${rbErr?.message || rbErr})`
            );
            partialErr.undoId = remainingUndoId;
            partialErr.partialApplied = true;
            throw partialErr;
          }
        }
        throw err;
      }
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'manage_extensions': {
      const plan = planManageExtensions(adapter, proposal);
      if (!plan.ok) throw new Error(plan.error);
      let afterRule = null;
      if (plan.op === 'upsert') {
        afterRule = clone(await adapter.extensionRuntime.upsert(plan.rule));
      } else if (plan.op === 'toggle') {
        afterRule = clone(await adapter.extensionRuntime.toggle(plan.ruleId, plan.nextEnabled));
      } else if (plan.op === 'remove') {
        await adapter.extensionRuntime.remove(plan.ruleId);
        afterRule = null;
      }
      const undoId = adapter._recordChange(
        { type: 'host_api', kind: 'extensions' },
        [{ op: 'host_api', ruleId: afterRule?.id || plan.beforeRule?.id, before: plan.beforeRule, after: afterRule }],
        plan.label
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'manage_bard_wiki': {
      const plan = await planManageBardWiki(adapter, proposal);
      if (!plan.ok) throw new Error(plan.error);
      let undoPayload;
      if (plan.op === 'save_document') {
        const saved = await plan.bw.saveDocument(plan.docWrite);
        if (!saved) throw new Error('BardWiki 문서 저장 권한이 거부되었거나 저장에 실패했습니다.');
        let finalDoc = saved;
        if (plan.followUpGrade !== undefined && plan.bw.setGrade && saved.id) {
          const graded = await plan.bw.setGrade({
            documentId: saved.id,
            grade: plan.followUpGrade,
            gradeBy: 'user',
            expectedContentHash: saved.contentHash || '',
          });
          if (graded) finalDoc = graded;
        }
        const savedId = String(finalDoc?.id || saved.id || '');
        undoPayload = {
          bwOp: 'save_document',
          docId: savedId,
          before: plan.existingDoc,
          after: {
            id: savedId,
            type: finalDoc.type || plan.docWrite.type,
            title: finalDoc.title || plan.docWrite.title,
            content: finalDoc.content ?? plan.docWrite.markdown,
            grade: finalDoc.grade ?? plan.followUpGrade ?? null,
            contentHash: finalDoc.contentHash || '',
          },
        };
      } else if (plan.op === 'set_grade') {
        const res = await plan.bw.setGrade(plan.gradeInput);
        if (!res) throw new Error('BardWiki 등급 변경 권한이 거부되었거나 문서 해시가 충돌했습니다.');
        undoPayload = { bwOp: 'set_grade', docId: plan.docId, before: plan.beforeGrade, after: plan.grade };
      } else if (plan.op === 'set_context_mode') {
        const res = await plan.bw.setContextMode(plan.modeInput);
        if (!res) throw new Error('BardWiki 컨텍스트 모드 변경 권한이 거부되었거나 문서 해시가 충돌했습니다.');
        undoPayload = { bwOp: 'set_context_mode', docId: plan.docId, before: plan.beforeMode, after: plan.contextMode };
      } else if (plan.op === 'trash_document') {
        const res = await plan.bw.trashDocument(plan.docId);
        if (!res) throw new Error('BardWiki 문서 휴지통 이동 권한이 거부되었거나 실패했습니다.');
        undoPayload = { bwOp: 'trash_document', docId: plan.docId, before: plan.existingDoc, after: null };
      }
      const undoId = adapter._recordChange(
        { type: 'host_api', kind: 'bard_wiki' },
        [{ op: 'host_api', ...undoPayload }],
        plan.label
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'patch_risunest_conversation': {
      const plan = await planPatchRisuNestConversation(adapter, proposal);
      if (!plan.ok) throw new Error(plan.error);
      // Upstream RisuNest takes a single ConversationPatchRequest object and returns ConversationPatchResult
      const res = await api.risunestPatchConversation(plan.request);
      if (res && typeof res === 'object' && res.status && res.status !== 'applied' && res.status !== 'already-applied') {
        const reason = res.conflict
          ? `${res.conflict.target}/${res.conflict.reason}`
          : res.status;
        throw new Error(`RisuNest 대화 패치가 호스트에서 거부되었습니다(${reason}).`);
      }
      const undoId = adapter._recordChange(
        { type: 'host_api', kind: 'risunest_patch' },
        [{
          op: 'host_api',
          characterId: plan.request.characterId,
          conversationId: plan.request.conversationId,
          messages: plan.beforeMessages,
          chatVariables: plan.beforeVars,
          revisionAfter: Number.isSafeInteger(res?.revision) ? res.revision : undefined,
        }],
        plan.label
      );
      return { ok: true, message: `${plan.label} 완료`, undoId };
    }

    case 'control_dusk': {
      const plan = await planControlDusk(adapter, proposal, options);
      if (!plan.ok) throw new Error(plan.error);
      const callOpts = plan.kind === 'ai' ? { timeoutMs: 180000 } : {};
      const result = await adapter.dusk.call(plan.method, plan.callParams, callOpts);
      let undoId = null;
      if (plan.undoMeta) {
        undoId = adapter._recordChange(
          { type: 'host_api', kind: 'dusk_interop' },
          [{ op: 'host_api', ...plan.undoMeta }],
          plan.label
        );
      }
      let message = `${plan.label} 완료`;
      if (plan.method === 'memory.mergeSplits') {
        const count = typeof result === 'number' ? result : Number(result?.merged ?? result?.count ?? 0);
        message = `${plan.label} 완료 (병합 ${Number.isFinite(count) ? count : 0}묶음)`;
      } else if (plan.method === 'memory.retry') {
        const count = typeof result === 'number' ? result : Number(result?.retried ?? result?.count ?? 0);
        message = `${plan.label} 완료 (재기록 ${Number.isFinite(count) ? count : 0}건)`;
      } else if (plan.method === 'memory.ask' && result && typeof result === 'object') {
        const answer = String(result.answer ?? '').trim();
        const mood = typeof result.mood === 'string' && result.mood.trim() ? result.mood.trim() : '';
        const srcCount = Array.isArray(result.sources) ? result.sources.length : 0;
        const moodTag = mood ? ` [${mood}]` : '';
        message = answer
          ? `루네 응답${moodTag}${srcCount ? ` (출처 ${srcCount}건)` : ''}:\n${answer.slice(0, 1500)}`
          : `${plan.label} 완료`;
      } else if (plan.method === 'ai.run' && typeof result === 'string' && result.trim()) {
        message = `Dusk AI 응답:\n${result.trim().slice(0, 1500)}`;
      }
      return { ok: true, message, undoId, result };
    }

    default:
      throw new Error(`지원하지 않는 M3 작업입니다: ${proposal.action}`);
  }
}

/**
 * Surgical Undo handler for `entity.type === 'host_api'` records with conflict detection.
 */
async function revertHostApiRecord(adapter, entity, ops) {
  const api = adapter.api;
  let reverted = 0;
  const conflicts = [];

  for (const op of ops || []) {
    if (entity.kind === 'plugin_v3') {
      const parsedPrev = parsePluginHeaders(op.beforeScript || '');
      const pm = parsedPrev.ok ? parsedPrev.meta : {};
      const bm = op.beforeMeta && typeof op.beforeMeta === 'object' ? op.beforeMeta : null;
      const undoMeta = {
        name: String(entity.pluginName || ''),
        displayName: bm && Object.hasOwn(bm, 'displayName') ? bm.displayName : pm.displayName,
        version: '3.0',
        versionOfPlugin: bm && Object.hasOwn(bm, 'versionOfPlugin') ? (bm.versionOfPlugin || '') : (pm.versionOfPlugin || ''),
        updateURL: bm && Object.hasOwn(bm, 'updateURL') ? (bm.updateURL || '') : (pm.updateURL || ''),
        arguments: bm && bm.arguments && typeof bm.arguments === 'object' ? bm.arguments : (pm.arguments || {}),
        defaultRealArg: {},
        argMeta: bm && bm.argMeta && typeof bm.argMeta === 'object' ? bm.argMeta : (pm.argMeta || {}),
        customLink: bm && Array.isArray(bm.customLink) ? bm.customLink : (pm.customLink || []),
        allowedIPC: bm && Array.isArray(bm.allowedIPC) ? bm.allowedIPC : (pm.allowedIPC || []),
      };
      const tx = await adapter._writeV3PluginTransaction({
        mode: 'undo',
        operation: 'update',
        pluginName: entity.pluginName,
        meta: undoMeta,
        normalizedScript: String(op.beforeScript ?? ''),
        expectedBeforeScriptHash: op.afterScriptHash || null,
        destructiveConfirmed: true,
      });
      if (tx.confirmed || tx.noop) {
        reverted++;
      } else {
        throw new Error('플러그인 되돌리기가 취소되었거나 반영되지 않았습니다.');
      }
      continue;
    }
    if (entity.kind === 'theme') {
      const { before, after } = op;
      const effectiveAfterColorName = after.colorScheme ? 'custom' : after.colorSchemeName;
      let colorConflict = false;
      if (effectiveAfterColorName !== null && typeof api?.changeColorScheme === 'function') {
        const db = (await adapter.readDbSubset(['colorSchemeName'])) || {};
        if (db.colorSchemeName !== undefined && db.colorSchemeName !== effectiveAfterColorName) {
          conflicts.push({ path: 'theme.colorSchemeName', reason: '적용 이후 색상 스킴이 다시 변경되었습니다.' });
          colorConflict = true;
        }
      }
      let colorCustomRestored = false;
      if (!colorConflict && after.colorScheme && typeof api?.setColorScheme === 'function') {
        let cur = null;
        try {
          const rawCur = await api.getColorScheme?.();
          cur = rawCur ? unwrapColorScheme(rawCur) : null;
        } catch {}
        if (cur && !deepEqual(cur, unwrapColorScheme(after.colorScheme))) {
          conflicts.push({ path: 'theme.colorScheme', reason: '적용 이후 커스텀 색상이 다시 변경되었습니다.' });
          colorConflict = true;
        } else if (before.colorScheme) {
          await api.setColorScheme(unwrapColorScheme(before.colorScheme));
          colorCustomRestored = true;
          reverted++;
        } else {
          conflicts.push({ path: 'theme.colorScheme', reason: '적용 전 커스텀 색상 기록이 없어 자동으로 복원할 수 없습니다.' });
          colorConflict = true;
        }
      }
      if (!colorConflict && effectiveAfterColorName !== null) {
        if (before.colorSchemeName === 'custom') {
          if (!colorCustomRestored) {
            if (before.colorScheme && typeof api?.setColorScheme === 'function') {
              await api.setColorScheme(unwrapColorScheme(before.colorScheme));
              reverted++;
            } else {
              conflicts.push({ path: 'theme.colorScheme', reason: '적용 전 커스텀 색상 기록이 없거나 복원 API가 없어 자동으로 복원할 수 없습니다.' });
              colorConflict = true;
            }
          }
        } else if (before.colorSchemeName && ALLOWED_COLOR_SCHEME_PRESETS.has(before.colorSchemeName)) {
          if (typeof api?.changeColorScheme === 'function') {
            await api.changeColorScheme(before.colorSchemeName);
            reverted++;
          } else {
            conflicts.push({ path: 'theme.colorSchemeName', reason: '색상 스킴 프리셋을 복원할 API가 없어 자동으로 복원할 수 없습니다.' });
            colorConflict = true;
          }
        } else if (!colorCustomRestored) {
          conflicts.push({ path: 'theme.colorSchemeName', reason: '적용 전 색상 스킴 프리셋 기록이 없어 자동으로 복원할 수 없습니다.' });
          colorConflict = true;
        }
      }

      const effectiveAfterTextName = after.customTextTheme ? 'custom' : after.textThemeName;
      let textConflict = false;
      if (effectiveAfterTextName !== null && typeof api?.changeTextTheme === 'function') {
        const db = (await adapter.readDbSubset(['textTheme'])) || {};
        if (db.textTheme !== undefined && db.textTheme !== effectiveAfterTextName) {
          conflicts.push({ path: 'theme.textTheme', reason: '적용 이후 텍스트 테마가 다시 변경되었습니다.' });
          textConflict = true;
        }
      }
      let textCustomRestored = false;
      if (!textConflict && after.customTextTheme && typeof api?.setCustomTextTheme === 'function') {
        let cur = null;
        try {
          const rawCur = await api.getTextTheme?.();
          cur = rawCur ? unwrapTextTheme(rawCur) : null;
        } catch {}
        if (cur && !deepEqual(cur, unwrapTextTheme(after.customTextTheme))) {
          conflicts.push({ path: 'theme.customTextTheme', reason: '적용 이후 커스텀 텍스트 테마가 다시 변경되었습니다.' });
          textConflict = true;
        } else if (before.customTextTheme) {
          await api.setCustomTextTheme(unwrapTextTheme(before.customTextTheme));
          textCustomRestored = true;
          reverted++;
        } else {
          conflicts.push({ path: 'theme.customTextTheme', reason: '적용 전 커스텀 텍스트 테마 기록이 없어 자동으로 복원할 수 없습니다.' });
          textConflict = true;
        }
      }
      if (!textConflict && effectiveAfterTextName !== null) {
        if (before.textThemeName === 'custom') {
          if (!textCustomRestored) {
            if (before.customTextTheme && typeof api?.setCustomTextTheme === 'function') {
              await api.setCustomTextTheme(unwrapTextTheme(before.customTextTheme));
              reverted++;
            } else {
              conflicts.push({ path: 'theme.customTextTheme', reason: '적용 전 커스텀 텍스트 테마 기록이 없거나 복원 API가 없어 자동으로 복원할 수 없습니다.' });
              textConflict = true;
            }
          }
        } else if (before.textThemeName && ALLOWED_TEXT_THEME_PRESETS.has(before.textThemeName)) {
          if (typeof api?.changeTextTheme === 'function') {
            await api.changeTextTheme(before.textThemeName);
            reverted++;
          } else {
            conflicts.push({ path: 'theme.textTheme', reason: '텍스트 테마 프리셋을 복원할 API가 없어 자동으로 복원할 수 없습니다.' });
            textConflict = true;
          }
        } else if (!textCustomRestored) {
          conflicts.push({ path: 'theme.textTheme', reason: '적용 전 텍스트 테마 프리셋 기록이 없어 자동으로 복원할 수 없습니다.' });
          textConflict = true;
        }
      }
      continue;
    }

    if (entity.kind === 'chat_panel') {
      const curHtml = adapter._chatPanelState?.html ?? null;
      if (curHtml !== op.after) {
        conflicts.push({ path: 'chatPanel', reason: '적용 이후 채팅 HUD 패널이 다시 변경되었습니다.' });
      } else if (typeof api?.setChatPanel === 'function') {
        await api.setChatPanel(op.before ?? null);
        adapter._chatPanelState = op.before ? { html: op.before, title: '채팅 HUD 패널' } : null;
        reverted++;
      }
      continue;
    }

    if (entity.kind === 'inlay') {
      conflicts.push({ path: `inlay.${op.after?.inlayId || 'new'}`, reason: '호스트에 저장된 인레이 파일 자체는 Plugin v3에서 삭제할 수 없습니다.' });
      continue;
    }

    if (entity.kind === 'char_order') {
      if (Array.isArray(op.before)) {
        const db = (await adapter.readDbSubset(['characterOrder'])) || {};
        if (op.after && Array.isArray(db.characterOrder) && !deepEqual(db.characterOrder, op.after)) {
          conflicts.push({ path: 'db.characterOrder', reason: '적용 이후 캐릭터 순서가 다시 변경되었습니다.' });
        } else {
          await adapter.writeDbSubset({ characterOrder: op.before });
          reverted++;
        }
      }
      continue;
    }

    if (entity.kind === 'extensions') {
      const rt = adapter.extensionRuntime;
      if (!rt) continue;
      const cur = rt.get(op.ruleId);
      const curClean = cur ? clone(cur) : null;
      if (!deepEqual(curClean, op.after)) {
        conflicts.push({ path: `extension.${op.ruleId}`, reason: '적용 이후 상주 확장 규칙이 다시 변경되었습니다.' });
      } else if (op.before) {
        await rt.upsert(op.before);
        reverted++;
      } else if (cur) {
        await rt.remove(op.ruleId);
        reverted++;
      }
      continue;
    }

    if (entity.kind === 'bard_wiki') {
      const bw = getBardWikiApi(api);
      if (!bw) continue;
      const findLiveDoc = async (id) => {
        if (!bw.getDocuments || !id) return null;
        try {
          const raw = await bw.getDocuments();
          const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.documents) ? raw.documents : []);
          return list.find(d => d && String(d.id) === String(id)) || null;
        } catch {
          return null;
        }
      };

      if (op.bwOp === 'save_document') {
        const curDoc = await findLiveDoc(op.docId);
        if (curDoc && op.after && curDoc.content !== op.after.content) {
          conflicts.push({ path: `bardWiki.${op.docId}`, reason: '적용 이후 BardWiki 문서 내용이 다시 변경되었습니다.' });
        } else if (op.before && bw.saveDocument) {
          await bw.saveDocument({
            ...(curDoc ? { documentId: curDoc.id, expectedContentHash: curDoc.contentHash || '' } : {}),
            type: op.before.type || 'other',
            title: op.before.title,
            ...(Array.isArray(op.before.aliases) ? { aliases: op.before.aliases } : {}),
            markdown: op.before.content ?? '',
          });
          reverted++;
        } else if (!op.before && op.docId && bw.trashDocument) {
          await bw.trashDocument(op.docId);
          reverted++;
        }
      } else if (op.bwOp === 'set_grade' && bw.setGrade) {
        const curDoc = await findLiveDoc(op.docId);
        if (!curDoc) {
          conflicts.push({ path: `bardWiki.${op.docId}`, reason: '되돌릴 BardWiki 문서를 찾을 수 없습니다.' });
        } else if (curDoc.grade !== op.after) {
          conflicts.push({ path: `bardWiki.${op.docId}.grade`, reason: '적용 이후 BardWiki 등급이 다시 변경되었습니다.' });
        } else {
          await bw.setGrade({
            documentId: curDoc.id,
            grade: op.before ?? null,
            gradeBy: 'user',
            expectedContentHash: curDoc.contentHash || '',
          });
          reverted++;
        }
      } else if (op.bwOp === 'set_context_mode' && bw.setContextMode) {
        const curDoc = await findLiveDoc(op.docId);
        if (!curDoc) {
          conflicts.push({ path: `bardWiki.${op.docId}`, reason: '되돌릴 BardWiki 문서를 찾을 수 없습니다.' });
        } else if (curDoc.contextMode !== op.after) {
          conflicts.push({ path: `bardWiki.${op.docId}.contextMode`, reason: '적용 이후 BardWiki 컨텍스트 모드가 다시 변경되었습니다.' });
        } else if (op.before) {
          await bw.setContextMode({
            documentId: curDoc.id,
            contextMode: op.before,
            expectedContentHash: curDoc.contentHash || '',
          });
          reverted++;
        }
      } else if (op.bwOp === 'trash_document' && op.before && bw.saveDocument) {
        await bw.saveDocument({
          type: op.before.type || 'other',
          title: op.before.title,
          ...(Array.isArray(op.before.aliases) ? { aliases: op.before.aliases } : {}),
          markdown: op.before.content ?? '',
        });
        reverted++;
      }
      continue;
    }

    if (entity.kind === 'risunest_patch') {
      if (typeof api?.risunestPatchConversation !== 'function') continue;
      let curCtx = null;
      if (typeof api?.risunestReadConversationContext === 'function') {
        try {
          const varKeys = (op.chatVariables || []).map(v => v.key);
          const msgEntries = op.messages || [];
          const minIdx = msgEntries.length > 0 ? Math.min(...msgEntries.map(m => m.index)) : 0;
          const maxIdx = msgEntries.length > 0 ? Math.max(...msgEntries.map(m => m.index)) : 0;
          const windowStart = Math.max(0, minIdx - 10);
          const windowLimit = Math.min(128, (maxIdx - windowStart) + 21);
          curCtx = await api.risunestReadConversationContext({
            characterId: op.characterId,
            conversationId: op.conversationId,
            ...(varKeys.length > 0 ? { chatVariables: varKeys } : {}),
            ...(msgEntries.length > 0 ? {
              messages: {
                startIndex: windowStart,
                limit: windowLimit,
              },
            } : {}),
          });
        } catch {}
      }

      const curVars = curCtx?.chatVariables && typeof curCtx.chatVariables === 'object' ? curCtx.chatVariables : null;
      const curMsgStart = Number.isSafeInteger(curCtx?.messages?.startIndex) ? curCtx.messages.startIndex : 0;
      const curMsgs = Array.isArray(curCtx?.messages?.messages) ? curCtx.messages.messages : null;
      const totalMsgs = Number.isSafeInteger(curCtx?.messageCount) ? curCtx.messageCount : null;
      const windowCoversAll = curMsgs !== null && curMsgStart === 0 && totalMsgs !== null && curMsgs.length >= totalMsgs;

      const inverseMessages = [];
      for (const m of op.messages || []) {
        let resolvedIndex = m.index;
        let liveMsg = null;
        if (curMsgs) {
          const atOriginal = curMsgs[m.index - curMsgStart];
          if (atOriginal && (!m.messageId || atOriginal.chatId === m.messageId)) {
            liveMsg = atOriginal;
          } else if (m.messageId) {
            const matches = [];
            for (let j = 0; j < curMsgs.length; j++) {
              if (curMsgs[j]?.chatId === m.messageId) matches.push(j);
            }
            if (matches.length === 1) {
              liveMsg = curMsgs[matches[0]];
              resolvedIndex = curMsgStart + matches[0];
            } else if (matches.length > 1) {
              conflicts.push({ path: `risunest.messages[${m.index}]`, reason: `메시지 ID(${m.messageId})가 중복되어 안전하게 되돌릴 수 없습니다.` });
              continue;
            } else if (windowCoversAll) {
              conflicts.push({ path: `risunest.messages[${m.index}]`, reason: `적용 이후 메시지 #${m.index + 1}이(가) 삭제되어 되돌릴 수 없습니다.` });
              continue;
            }
          }
        }
        let conflicted = false;
        if (liveMsg) {
          for (const [field, afterVal] of Object.entries(m.after || {})) {
            if (!deepEqual(liveMsg[field], afterVal)) {
              conflicts.push({ path: `risunest.messages[${resolvedIndex}].${field}`, reason: `적용 이후 메시지 #${resolvedIndex + 1}의 "${field}" 값이 다시 변경되었습니다.` });
              conflicted = true;
            }
          }
        }
        if (!conflicted) {
          inverseMessages.push({
            index: resolvedIndex,
            messageId: m.messageId ?? null,
            set: clone(m.before),
          });
        }
      }

      const inverseVars = [];
      for (const v of op.chatVariables || []) {
        if (curVars) {
          const liveVal = Object.hasOwn(curVars, v.key)
            ? curVars[v.key]
            : (Object.hasOwn(curVars, `$${v.key}`) ? curVars[`$${v.key}`] : null);
          const normLive = (liveVal === undefined || liveVal === null) ? null : liveVal;
          if (!deepEqual(normLive, v.after)) {
            conflicts.push({ path: `risunest.chatVariables.${v.key}`, reason: `적용 이후 변수 "${v.key}" 값이 다시 변경되었습니다.` });
            continue;
          }
        }
        inverseVars.push({
          key: v.key,
          value: v.before,
        });
      }

      if (inverseMessages.length > 0 || inverseVars.length > 0) {
        const invReq = {
          characterId: op.characterId,
          conversationId: op.conversationId,
          mutationId: makeUuid(),
          messages: inverseMessages,
          chatVariables: inverseVars,
        };
        const res = await api.risunestPatchConversation(invReq);
        if (res && typeof res === 'object' && res.status === 'conflict') {
          conflicts.push({ path: `risunest.${res.conflict?.target || 'conversation'}`, reason: `호스트 충돌(${res.conflict?.reason || 'conflict'})로 되돌리기가 거부되었습니다.` });
        } else {
          reverted++;
        }
      }
      continue;
    }

    if (entity.kind === 'dusk_interop') {
      if (!adapter.dusk) continue;
      if (op.duskMethod === 'memory.patch') {
        let liveFolder = null;
        let readOk = false;
        try {
          liveFolder = await adapter.dusk.call('memory.folder', { chaId: op.chaId, chatId: op.chatId });
          readOk = true;
        } catch {}

        if (op.restoreParentArray && Array.isArray(op.parentPath)) {
          if (readOk) {
            const curParent = getValueAtPath(liveFolder, op.parentPath);
            if (!curParent.exists || !deepEqual(curParent.value, op.afterParent)) {
              conflicts.push({
                path: `dusk.memory.${op.parentPath.join('.')}`,
                reason: '적용 이후 Dusk 기억 배열이 다시 변경되었습니다.',
              });
              continue;
            }
          }
          await adapter.dusk.call('memory.patch', {
            chaId: op.chaId,
            chatId: op.chatId,
            path: op.parentPath,
            value: clone(op.beforeParent),
          });
          reverted++;
        } else {
          if (readOk && op.afterExists !== undefined) {
            const curAt = getValueAtPath(liveFolder, op.path);
            const matchesExpected = op.afterExists
              ? (curAt.exists && deepEqual(curAt.value, op.afterValue))
              : !curAt.exists;
            if (!matchesExpected) {
              conflicts.push({
                path: `dusk.memory.${(op.path || []).join('.')}`,
                reason: '적용 이후 Dusk 기억 값이 다시 변경되었습니다.',
              });
              continue;
            }
          }
          await adapter.dusk.call('memory.patch', {
            chaId: op.chaId,
            chatId: op.chatId,
            path: op.path,
            ...(op.beforeExists ? { value: clone(op.beforeValue) } : {}),
          });
          reverted++;
        }
      } else if (op.duskMethod === 'storage.set') {
        const check = validateDuskStorageKey(op.key);
        if (!check.ok) {
          conflicts.push({ path: 'dusk.storage', reason: check.error });
          continue;
        }
        const rawInfo = await inspectRawStorageKey(adapter.api, op.key);
        if (rawInfo.isRawNonJson) {
          conflicts.push({
            path: `dusk.storage.${op.key}`,
            reason: '적용 이후 키가 JSON이 아닌 원문 문자열로 변경되어 되돌릴 수 없습니다.',
          });
          continue;
        }
        let curVal = null;
        try {
          curVal = await readDuskValueForChange(adapter, op.key);
        } catch (err) {
          if (err?.code !== 'DUSK_AMBIGUOUS_VALUE') throw err;
          conflicts.push({ path: `dusk.storage.${op.key}`, reason: err?.message || String(err) });
          continue;
        }
        if (op.afterExists !== undefined) {
          const curExists = (curVal !== null && curVal !== undefined) || Boolean(rawInfo.isJsonNull);
          const matchesExpected = op.afterExists
            ? (curExists && deepEqual(curVal, op.afterValue))
            : !curExists;
          if (!matchesExpected) {
            conflicts.push({
              path: `dusk.storage.${op.key}`,
              reason: '적용 이후 Dusk 저장 값이 다시 변경되었습니다.',
            });
            continue;
          }
        }
        await adapter.dusk.call('storage.set', {
          key: op.key,
          ...(op.beforeExists ? { value: clone(op.beforeValue) } : {}),
        });
        reverted++;
      } else if (op.duskMethod === 'lore.saveSettings' && op.beforeValue && typeof op.beforeValue === 'object') {
        let curSettings = null;
        let readOk = false;
        try {
          curSettings = await adapter.dusk.call('lore.settings', null);
          readOk = true;
        } catch {}
        if (readOk && op.afterValue && curSettings && !deepEqual(curSettings, op.afterValue)) {
          conflicts.push({
            path: 'dusk.lore.settings',
            reason: '적용 이후 Dusk 로어북 설정이 다시 변경되었습니다.',
          });
          continue;
        }
        await adapter.dusk.call('lore.saveSettings', { value: clone(op.beforeValue) });
        reverted++;
      } else if (op.duskMethod === 'memory.candidate' && op.inverseAction) {
        if (op.expectedIgnored !== undefined) {
          try {
            const candParams = {
              ...(op.chaId ? { chaId: op.chaId } : {}),
              ...(op.chatId ? { chatId: op.chatId } : {}),
            };
            const list = await adapter.dusk.call('memory.candidates', Object.keys(candParams).length ? candParams : null);
            if (Array.isArray(list)) {
              const live = list.find(c => c && (c.k === op.k || c.name === op.k));
              if (!live || Boolean(live.ignored) !== Boolean(op.expectedIgnored)) {
                conflicts.push({
                  path: `dusk.memory.candidate.${op.k}`,
                  reason: '적용 이후 Dusk 인물 후보 상태가 다시 변경되었습니다.',
                });
                continue;
              }
            }
          } catch {}
        }
        await adapter.dusk.call('memory.candidate', {
          ...(op.chaId ? { chaId: op.chaId } : {}),
          ...(op.chatId ? { chatId: op.chatId } : {}),
          k: op.k,
          action: op.inverseAction,
        });
        reverted++;
      }
      continue;
    }
  }

  return { reverted, conflicts };
}

export {
  M3_ACTIONS,
  COLOR_SCHEME_REQUIRED_KEYS,
  TEXT_THEME_REQUIRED_KEYS,
  ALLOWED_COLOR_SCHEME_KEYS,
  ALLOWED_COLOR_SCHEME_PRESETS,
  ALLOWED_TEXT_THEME_KEYS,
  ALLOWED_TEXT_THEME_PRESETS,
  ALLOWED_ONBOARDING_FIELD_TYPES,
  ALLOWED_RISUNEST_PATCH_KEYS,
  BARD_WIKI_DOC_TYPES,
  BARD_WIKI_CONTEXT_MODES,
  unwrapColorScheme,
  unwrapTextTheme,
  normalizeBardWikiGrade,
  sanitizeChatPanelHtml,
  getBardWikiApi,
  previewM3Proposal,
  applyM3Proposal,
  revertHostApiRecord,
};
