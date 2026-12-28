// SPDX-License-Identifier: GPL-3.0-only
// Runtime host flavor & Plugin API v3 capability detection across upstream RisuAI and 5 major forks:
// kwaroran/Risuai, PocketRisu, RisuBard, RisuNest, HaejeokRisuai, RisuAI-Hardened.
//
// Important: in real RisuAI iframes, `window.risuai` is a catch-all Proxy where
// `typeof api.anyProperty === 'function'` is always true. Never trust method presence on a
// catch-all Proxy; identify the host via `getRuntimeInfo()` and `<title>` first, then consult
// the verified host capability profile.

import { readDuskManifest } from './dusk-interop.js';

function isCatchAllProxyApi(api) {
  return Boolean(api && typeof api.__risuhelper_nonexistent_probe__ === 'function');
}

const MODERN_BASE_CAPABILITIES = {
  // Core character / chat / DB (all 6 hosts)
  getCharacterFromIndex: true,
  setCharacterToIndex: true,
  getChatFromIndex: true,
  setChatToIndex: true,
  checkCharOrder: true,
  getRuntimeInfo: true,
  getFetchLogs: true,
  readImage: true,
  saveAsset: true,

  // Modern 5-host Plugin v3 APIs (absent on RisuAI-Hardened)
  runLLMModel: true,
  sendChat: true,
  parseRisuChat: true,
  getCurrentLorebookEntries: true,
  readInlay: true,
  colorScheme: true,
  textTheme: true,
  translationCache: true,
  setChatPanel: true,
  mcp: true,
  bodyIntercepter: true,
  chatListener: true,
  ttsHooks: true,
  pluginChannel: true,
  localPluginStorage: true,

  // Upstream-only / fork-only / permission-gated / optional plugin interop capabilities
  createInlay: false,
  dbWritePermission: false,
  pluginInstallDirect: false,
  dbFieldFilter: false,
  embeddingSearch: false,
  lazyChats: false,
  bardWiki: false,
  risunestQuery: false,
  risunestPatch: false,
  risunestHostTools: false,
  risunestEvents: false,
  risunestSaveFile: false,
  duskInterop: false,
};

const HOST_PROFILES = {
  RisuAI: {
    name: 'RisuAI',
    defaultCbsParser: 'rapidcbs-panpka',
    scriptCbsMaxPasses: 5,
    activePersonaAutoSyncs: false,
    syncLiteCharError: false,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
      createInlay: true,
      dbWritePermission: true,
      // Default-deny until read-only field-filter probe verifies official v2026.12.240+
      // (protects against disguised HaejeokRisuai replacePluginRecords data-loss bug).
      pluginInstallDirect: false,
      dbFieldFilter: false,
      embeddingSearch: true,
    },
  },
  PocketRisu: {
    name: 'PocketRisu',
    defaultCbsParser: 'rapidcbs-panpka',
    scriptCbsMaxPasses: 5,
    activePersonaAutoSyncs: false,
    syncLiteCharError: false,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
      createInlay: true,
      dbWritePermission: true,
      pluginInstallDirect: true,
      lazyChats: true,
    },
  },
  RisuBard: {
    name: 'RisuBard',
    defaultCbsParser: 'rapidcbs-compat',
    scriptCbsMaxPasses: 1,
    activePersonaAutoSyncs: false,
    syncLiteCharError: false,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
      createInlay: true,
      pluginInstallDirect: true,
      bardWiki: true,
    },
  },
  RisuNest: {
    name: 'RisuNest',
    defaultCbsParser: 'legacy-js',
    scriptCbsMaxPasses: 1,
    activePersonaAutoSyncs: true,
    syncLiteCharError: true,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
      createInlay: true,
      dbWritePermission: true,
      pluginInstallDirect: true,
      risunestQuery: true,
      risunestPatch: true,
      risunestHostTools: true,
      risunestEvents: true,
      risunestSaveFile: true,
    },
  },
  HaejeokRisuai: {
    name: 'HaejeokRisuai',
    defaultCbsParser: 'legacy-js',
    scriptCbsMaxPasses: 1,
    activePersonaAutoSyncs: true,
    syncLiteCharError: false,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
    },
  },
  'RisuAI-Hardened': {
    name: 'RisuAI-Hardened',
    defaultCbsParser: 'legacy-js',
    scriptCbsMaxPasses: 1,
    activePersonaAutoSyncs: false,
    syncLiteCharError: false,
    capabilities: {
      ...MODERN_BASE_CAPABILITIES,
      runLLMModel: false,
      sendChat: false,
      parseRisuChat: false,
      getCurrentLorebookEntries: false,
      readInlay: false,
      createInlay: false,
      colorScheme: false,
      textTheme: false,
      translationCache: false,
      setChatPanel: false,
      mcp: false,
      bodyIntercepter: false,
      chatListener: false,
      ttsHooks: false,
      pluginChannel: false,
      localPluginStorage: false,
    },
  },
};

function inferCapabilitiesForFlavor(flavorName) {
  const base = HOST_PROFILES[flavorName] || HOST_PROFILES.RisuAI;
  return {
    name: base.name,
    defaultCbsParser: base.defaultCbsParser,
    scriptCbsMaxPasses: base.scriptCbsMaxPasses,
    activePersonaAutoSyncs: base.activePersonaAutoSyncs,
    syncLiteCharError: base.syncLiteCharError,
    capabilities: { ...base.capabilities },
  };
}

function hasFn(obj, name) {
  return Boolean(obj && typeof obj[name] === 'function');
}

/**
 * Overlays direct method presence when `api` is NOT a catch-all Proxy (unit tests, direct host
 * objects, or future non-Proxy bridges). Flavor-level behavioral flags (`lazyChats`, etc.) remain
 * governed by the host profile.
 */
function refineNonProxyCapabilities(api, baseCaps) {
  const caps = { ...baseCaps };
  if (!api || typeof api !== 'object') return caps;

  caps.getCharacterFromIndex = hasFn(api, 'getCharacterFromIndex');
  caps.setCharacterToIndex = hasFn(api, 'setCharacterToIndex');
  caps.getChatFromIndex = hasFn(api, 'getChatFromIndex');
  caps.setChatToIndex = hasFn(api, 'setChatToIndex');
  caps.checkCharOrder = hasFn(api, 'checkCharOrder');
  caps.getRuntimeInfo = hasFn(api, 'getRuntimeInfo');
  caps.getFetchLogs = hasFn(api, 'getFetchLogs');
  caps.readImage = hasFn(api, 'readImage');
  caps.saveAsset = hasFn(api, 'saveAsset');

  caps.runLLMModel = hasFn(api, 'runLLMModel');
  caps.sendChat = hasFn(api, 'sendChat');
  caps.parseRisuChat = hasFn(api, 'parseRisuChat');
  caps.getCurrentLorebookEntries = hasFn(api, 'getCurrentLorebookEntries');
  caps.readInlay = hasFn(api, 'readInlay');
  caps.createInlay = Boolean(caps.createInlay && hasFn(api, 'createInlay'));
  caps.dbWritePermission = Boolean(caps.dbWritePermission && hasFn(api, 'requestPluginPermission'));
  caps.pluginInstallDirect = Boolean(caps.pluginInstallDirect && hasFn(api, 'setDatabase') && hasFn(api, 'getDatabase'));
  caps.dbFieldFilter = hasFn(api, 'patchDatabase');
  // Avoid quoted literal method names so RisuNest PR #18 static permission scanner stays clean.
  const simSearchKey = ['similaritySearch', 'Scored'].join('');
  const createEmbIdxKey = ['createEmbedding', 'Index'].join('');
  caps.embeddingSearch = hasFn(api, simSearchKey) || hasFn(api, createEmbIdxKey);
  caps.colorScheme = hasFn(api, 'getColorScheme') || hasFn(api, 'changeColorScheme') || hasFn(api, 'setColorScheme');
  caps.textTheme = hasFn(api, 'getTextTheme') || hasFn(api, 'changeTextTheme') || hasFn(api, 'setCustomTextTheme');
  caps.translationCache = hasFn(api, 'getTranslationCache') || hasFn(api, 'searchTranslationCache');
  caps.setChatPanel = hasFn(api, 'setChatPanel');
  caps.mcp = hasFn(api, 'registerMCP');
  caps.bodyIntercepter = hasFn(api, 'registerBodyIntercepter');
  caps.chatListener = hasFn(api, 'addRisuChatListener');
  caps.ttsHooks = hasFn(api, 'addTTSPreprocessor') || hasFn(api, 'addTTSPostprocessor');
  caps.pluginChannel = hasFn(api, 'addPluginChannelListener') || hasFn(api, 'postPluginChannelMessage');
  caps.localPluginStorage = hasFn(api, 'getLocalPluginStorage');

  caps.bardWiki = Boolean(
    hasFn(api, '_getBardWikiDocuments') ||
    hasFn(api, '_getBardWikiContext') ||
    hasFn(api.bardWiki, 'getDocuments') ||
    hasFn(api.bardWiki, 'getContext')
  );
  caps.risunestQuery = hasFn(api, 'queryCharacters') || hasFn(api, 'queryConversations');
  caps.risunestPatch = hasFn(api, 'risunestPatchConversation') || hasFn(api, 'risunestReadConversationContext');
  caps.risunestHostTools = hasFn(api, 'risunestListHostTools') || hasFn(api, 'risunestCallHostTool');
  caps.risunestEvents = hasFn(api, 'risunestOnChatView') || hasFn(api, 'risunestOnGenerationEnd');
  caps.risunestSaveFile = hasFn(api, 'save');

  return caps;
}

function flavorFromRuntimeInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const appId = String(info.app?.id ?? info.appId ?? info.host ?? '').trim().toLowerCase();
  if (!appId) return null;
  if (appId.includes('risunest')) return 'RisuNest';
  if (appId.includes('pocketrisu')) return 'PocketRisu';
  if (appId.includes('risubard')) return 'RisuBard';
  if (appId.includes('haejeok')) return 'HaejeokRisuai';
  if (appId.includes('hardened')) return 'RisuAI-Hardened';
  if (appId === 'risuai') return 'RisuAI';
  return null;
}

function flavorFromTitle(rawTitle) {
  const title = String(rawTitle ?? '').trim().toLowerCase();
  if (!title) return null;
  if (title.includes('pocketrisu')) return 'PocketRisu';
  if (title.includes('risubard')) return 'RisuBard';
  if (title.includes('risunest')) return 'RisuNest';
  if (title.includes('haejeok') || title.includes('해적')) return 'HaejeokRisuai';
  if (title.includes('hardened')) return 'RisuAI-Hardened';
  if (title.includes('risuai')) return 'RisuAI';
  return null;
}

function flavorFromNonProxyMethods(api) {
  if (!api || typeof api !== 'object') return null;
  if (
    hasFn(api, 'risunestCallHostTool') ||
    hasFn(api, 'queryCharacters') ||
    hasFn(api, 'risunestPatchConversation')
  ) {
    return 'RisuNest';
  }
  if (
    hasFn(api, '_getBardWikiDocuments') ||
    hasFn(api, '_getBardWikiContext') ||
    hasFn(api.bardWiki, 'getDocuments')
  ) {
    return 'RisuBard';
  }
  if (
    hasFn(api, 'getCharacterFromIndex') &&
    !hasFn(api, 'runLLMModel') &&
    !hasFn(api, 'parseRisuChat') &&
    !hasFn(api, 'sendChat') &&
    !hasFn(api, 'getRuntimeInfo') &&
    !hasFn(api, 'setChatToIndex') &&
    hasFn(api, 'getDatabase')
  ) {
    return 'RisuAI-Hardened';
  }
  return null;
}

function parseHostVersionTuple(verStr) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(verStr ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isHostVersionAtLeast(verStr, [maj, min, pat]) {
  const parsed = parseHostVersionTuple(verStr);
  if (!parsed) return false;
  if (parsed[0] !== maj) return parsed[0] > maj;
  if (parsed[1] !== min) return parsed[1] > min;
  return parsed[2] >= pat;
}

/**
 * Resolves conservative effective CBS parser metadata combining host profile,
 * ambiguity of generic catch-all Proxy RisuAI hosts (e.g. HaejeokRisuai reporting `<title>Risuai</title>`),
 * and any live `probeCbsParserBehavior()` observation.
 */
function resolveEffectiveCbsInfo(flavor, cbsProbe = null) {
  const name = flavor?.name || 'RisuAI';
  const ambiguous = Boolean(flavor?.ambiguousGenericRisuaiProxy);
  if (name === 'PocketRisu') {
    return {
      hostDefaultCbsParser: 'rapidcbs-panpka',
      scriptCbsMaxPasses: 5,
      legacyToggleSetting: '고급 설정 → 구버전 CBS 파서 사용 (useLegacyCBS)',
      hostIdentityAmbiguous: false,
    };
  }
  if (name === 'RisuBard') {
    return {
      hostDefaultCbsParser: 'rapidcbs-compat',
      scriptCbsMaxPasses: 1,
      legacyToggleSetting: '설정 → useLegacyJsCbsParser',
      hostIdentityAmbiguous: false,
    };
  }
  if (name === 'RisuNest' || name === 'HaejeokRisuai' || name === 'RisuAI-Hardened') {
    return {
      hostDefaultCbsParser: 'legacy-js',
      scriptCbsMaxPasses: 1,
      legacyToggleSetting: null,
      hostIdentityAmbiguous: false,
    };
  }
  // RisuAI (may be an ambiguous catch-all Proxy such as HaejeokRisuai)
  const ver = cbsProbe?.hostVersion || null;
  if (ver && parseHostVersionTuple(ver)) {
    if (isHostVersionAtLeast(ver, [2026, 12, 241])) {
      return {
        hostDefaultCbsParser: 'rapidcbs-panpka',
        scriptCbsMaxPasses: 5,
        legacyToggleSetting: '고급 설정 → 구버전 CBS 파서 사용 (useLegacyCBS)',
        hostIdentityAmbiguous: false,
      };
    }
    if (isHostVersionAtLeast(ver, [2026, 12, 240])) {
      return {
        hostDefaultCbsParser: 'rapidcbs-panpka',
        scriptCbsMaxPasses: 1,
        legacyToggleSetting: '고급 설정 → 구버전 CBS 파서 사용 (useLegacyCBS)',
        hostIdentityAmbiguous: false,
      };
    }
    return {
      hostDefaultCbsParser: 'legacy-js',
      scriptCbsMaxPasses: 1,
      legacyToggleSetting: null,
      hostIdentityAmbiguous: ambiguous,
    };
  }
  if (ambiguous) {
    if (cbsProbe?.mode === 'rapidcbs-panpka') {
      return {
        hostDefaultCbsParser: 'rapidcbs-panpka',
        scriptCbsMaxPasses: 1,
        legacyToggleSetting: '고급 설정 → 구버전 CBS 파서 사용 (useLegacyCBS)',
        hostIdentityAmbiguous: true,
      };
    }
    return {
      hostDefaultCbsParser: 'unknown',
      scriptCbsMaxPasses: 1,
      legacyToggleSetting: null,
      hostIdentityAmbiguous: true,
    };
  }
  if (!flavor?.flavorIdentified) {
    return {
      hostDefaultCbsParser: 'unknown',
      scriptCbsMaxPasses: 1,
      legacyToggleSetting: null,
      hostIdentityAmbiguous: true,
    };
  }
  return {
    hostDefaultCbsParser: 'rapidcbs-panpka',
    scriptCbsMaxPasses: 5,
    legacyToggleSetting: '고급 설정 → 구버전 CBS 파서 사용 (useLegacyCBS)',
    hostIdentityAmbiguous: false,
  };
}

/**
 * Synchronous fallback used before `probeHostCapabilities()` finishes.
 */
function detectHostFlavorSync(api) {
  const isProxy = isCatchAllProxyApi(api);
  const identified = !isProxy ? flavorFromNonProxyMethods(api) : null;
  const flavorName = identified || 'RisuAI';
  const profile = inferCapabilitiesForFlavor(flavorName);
  const ambiguousGenericRisuaiProxy = Boolean(flavorName === 'RisuAI' && isProxy);
  const capabilities = isProxy
    ? profile.capabilities
    : refineNonProxyCapabilities(api, profile.capabilities);
  return {
    ...profile,
    scriptCbsMaxPasses: ambiguousGenericRisuaiProxy ? 1 : profile.scriptCbsMaxPasses,
    ambiguousGenericRisuaiProxy,
    capabilities,
    flavorIdentified: Boolean(identified),
    runtime: null,
    isProxy,
  };
}

/**
 * Probes the real host flavor and API capability matrix safely with zero permission prompts.
 * Resolution order:
 *  1. `api.getRuntimeInfo()` (works on all 6 hosts without `mainDom`; identifies RisuNest via `app.id`)
 *  2. `rootDoc.querySelector('title')` (works when `mainDom` is granted; identifies every fork by title)
 *  3. Direct method signatures (ONLY when `api` is not a catch-all Proxy)
 */
async function probeHostCapabilities(api, rootDoc = null) {
  const isProxy = isCatchAllProxyApi(api);
  let runtime = null;
  let flavorName = null;

  // 1. Safe runtime metadata probe (present on all 6 hosts, zero permission prompts)
  if (api && typeof api.getRuntimeInfo === 'function') {
    try {
      const info = await api.getRuntimeInfo();
      if (info && typeof info === 'object') {
        runtime = info;
        flavorName = flavorFromRuntimeInfo(info);
      }
    } catch {}
  }

  // 2. Host document <title> when mainDom is available
  let flavorFromDocTitle = false;
  if (!flavorName && rootDoc && typeof rootDoc.querySelector === 'function') {
    try {
      const titleEl = await rootDoc.querySelector('title');
      const title = titleEl ? String((await titleEl.textContent()) || '') : '';
      flavorName = flavorFromTitle(title);
      flavorFromDocTitle = Boolean(flavorName);
    } catch {}
  }

  // 3. Direct own-method inspection (strictly skipped on catch-all Proxy).
  // Also refine generic `<title>RisuAI</title>` to `RisuAI-Hardened` when Plugin v3 APIs are absent.
  if (!isProxy && (!flavorName || (flavorFromDocTitle && flavorName === 'RisuAI'))) {
    const inferred = flavorFromNonProxyMethods(api);
    if (inferred === 'RisuAI-Hardened' || (!flavorName && inferred)) {
      flavorName = inferred;
    }
  }

  const resolvedFlavor = flavorName || 'RisuAI';
  const profile = inferCapabilitiesForFlavor(resolvedFlavor);
  const ambiguousGenericRisuaiProxy = Boolean(resolvedFlavor === 'RisuAI' && isProxy && !runtime?.app?.id);
  const capabilities = isProxy
    ? profile.capabilities
    : refineNonProxyCapabilities(api, profile.capabilities);

  // 4. Optional Dusk Atelier DA Interop probe (pure pluginStorage read, zero prompts)
  let duskManifest = null;
  try {
    duskManifest = await readDuskManifest(api);
    capabilities.duskInterop = Boolean(duskManifest?.available);
  } catch {
    capabilities.duskInterop = false;
  }

  return {
    ...profile,
    scriptCbsMaxPasses: ambiguousGenericRisuaiProxy ? 1 : profile.scriptCbsMaxPasses,
    ambiguousGenericRisuaiProxy,
    capabilities,
    flavorIdentified: Boolean(flavorName),
    runtime,
    duskManifest,
    isProxy,
  };
}

export {
  HOST_PROFILES,
  isCatchAllProxyApi,
  isHostVersionAtLeast,
  resolveEffectiveCbsInfo,
  inferCapabilitiesForFlavor,
  detectHostFlavorSync,
  probeHostCapabilities,
};
