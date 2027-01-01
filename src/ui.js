import {
  VERSION,
  STORAGE_KEY,
  PRESET_STORAGE_KEY,
  UNDO_STORAGE_KEY,
  CONVERSATIONS_STORAGE_KEY,
  DEFAULT_MAX_CONTENT_CHARS,
  MAX_CONTENT_CHAR_OPTIONS,
  LARGE_TARGET_OUTLINE_THRESHOLD,
  DEFAULT_MAX_REQUEST_CHARS,
  MAX_REQUEST_CHAR_OPTIONS,
  MAX_USER_INPUT_CHARS,
  MAX_ASSISTANT_RESPONSE_CHARS,
  DEFAULT_PIPELINE_LIMITS,
  DEFAULT_AUTO_COMPACT,
  DEFAULT_COMPACT_THRESHOLD_CHARS,
  COMPACT_THRESHOLD_CHAR_OPTIONS,
  DEFAULT_COMPACT_THRESHOLD_MESSAGES,
  DEFAULT_COMPACT_KEEP_RECENT,
  CHAR_FIELD_META,
  MODULE_FIELD_META,
  CONFIG_FIELD_META,
  SCREEN_LABELS,
} from './version.js';
import { STYLES } from './style.js';
import {
  FocusTracker,
  normalizeChipPos,
  normalizeQuickWidgetPos,
  clampQuickWidgetRect,
  MIN_DOCK_VIEWPORT_PX,
} from './focus-detector.js';
import {
  HostAdapter,
  resolveModuleIndex,
  summarizeLoreList,
  buildShownItemKey,
  buildLoreEntryUnlockKey,
  buildContentBoundUnlockKey,
  buildPinnedLoreIdentity,
  buildPinnedPersonaIdentity,
  buildPinnedRegexIdentity,
  buildChatFingerprint,
  sameLorePinEntry,
  sameItemPinEntry,
  hashTextExact,
} from './host-adapter.js';
import { callRisuModel, buildConversationMessages, enforceRequestCharBudget, reconcileFullTextUnlocks, reconcileTrackingStateForMessages, parseAssistantReply, findUnknownProposalKeys, DELETE_ACTIONS, requiresConfirmation } from './llm.js';
import {
  DEFAULT_AGENT_CALLS,
  runAgentLoop,
  continueAgentLoop,
  normalizeMaxCalls,
} from './agent-loop.js';
import { executeReadTool, createReadTrackingState, mergeReadItemPins } from './read-tools.js';
import { sanitizePluginFilename } from './plugin-dev.js';
import { dryRunExtensionRule } from './extensions-runtime.js';
import { buildDiffPreview } from './text-edits.js';
import { getQuickPromptsForContext } from './knowledge.js';
import { newPresetState, validatePresetState, assembleRisuHelperMessages } from './preset-engine.js';
import { renderPresetPanel } from './preset-ui.js';
import { renderMarkdown } from './markdown.js';
import { planGreetingContext, wantsGreetingText } from './greetings.js';
import { planFieldContext, mentionedFields, AUTHOR_NOTE_FIELD } from './fields.js';
import { summarizeChatList, mentionedChatIndex, isColdStoredChat } from './chat-transfer.js';
import { summarizeChatVariables, previewRegexApplication, hasCbsSyntax } from './runtime-tools.js';
import { collectRoutingText, wantsCharacterCatalog, extractRecentAssistantSkillIds, selectSkills } from './skills.js';
import {
  detectActiveMentionTrigger,
  applyMentionSelection,
  buildSkillPickerItems,
  collectWorkspaceMentionCatalog,
  buildTargetPickerItems,
  extractSlashSkillIds,
  resolveAtMentions,
} from './composer-mentions.js';
import {
  createEmptyStore,
  normalizeConversationStore,
  createConversation,
  upsertConversation,
  renameConversation,
  togglePinConversation,
  deleteConversation,
  exportConversationStore,
  filterAndSortConversations,
  deserializeMessageFromStorage,
  deriveConversationTitle,
  normalizeTitle,
  clampSummaryText,
  formatRelativeTime,
  formatConversationAsMarkdown,
  measureUncompactedMessages,
  shouldAutoCompact,
  compactConversationMessages,
} from './conversations.js';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGES_PER_MESSAGE,
  FILE_ACCEPT_ATTR,
  formatFileSize,
  attachmentIcon,
  processFileLike,
  extractFilesFromClipboardEvent,
  pickLocalFiles,
  buildDefaultUserPromptForAttachments,
  formatAttachmentsForPrompt,
  extractAttachmentRoutingHints,
} from './attachments.js';
import { startRisuHelperInteropHost, isRisuNestIpcActive } from './dusk-interop.js';
import { CompletionNotifier, buildCompletionNoticeText } from './notifier.js';

const DEFAULT_SETTINGS = {
  modelMode: 'model',
  discoveryModelMode: 'same',
  timeoutSeconds: 120,
  maxHistoryTurns: 12,
  maxContentChars: DEFAULT_MAX_CONTENT_CHARS,
  maxRequestChars: DEFAULT_MAX_REQUEST_CHARS,
  confirmLargePlan: true,
  autoCompactChat: DEFAULT_AUTO_COMPACT,
  compactThresholdChars: DEFAULT_COMPACT_THRESHOLD_CHARS,
  showFloatingChip: true,
  showDetectDiagnostics: false,
  autoFillModuleEditor: false,
  floatingChipPos: null,
  quickAskPos: null,
  autoOpenDocked: false,
  dockPushLayout: true,
  dockWidth: 420,
  includeCharSummary: true,
  includeLoreSummary: true,
  includeConfigSummary: false,
  autoRestoreExtensions: true,
  notifyOnComplete: false,
  notifySound: true,
};

const ACTION_LABELS = {
  patch_text: '부분 편집',
  replace_text: '전체 덮어쓰기',
  create_lorebook: '새 로어북 생성',
  update_lorebook: '로어북 수정',
  organize_lorebook: '로어북 폴더 정리',
  delete_lorebook: '로어북 삭제',
  update_lua: 'Lua 스크립트 수정',
  upsert_regex: '정규식 저장',
  delete_regex: '정규식 삭제',
  create_persona: '새 페르소나 생성',
  update_persona: '페르소나 수정',
  delete_persona: '페르소나 삭제',
  update_config: '설정 변경',
  update_field: '캐릭터 필드 수정',
  update_greeting: '첫 메시지 수정',
  create_greeting: '추가 첫 메시지 생성',
  delete_greeting: '추가 첫 메시지 삭제',
  import_chat: '채팅 이사',
  create_chat: '새 채팅 생성',
  update_chat_vars: '채팅 변수 편집',
  create_module: '새 모듈 생성',
  create_character: '새 캐릭터 생성',
  update_char_settings: '캐릭터 고급 설정',
  port_from_character: '캐릭터 교차 포팅',
  update_theme: '테마 · 스타일 변경',
  set_chat_panel: '채팅 HUD 패널',
  register_asset: '에셋 · 인레이 등록',
  repair_workspace: '워크스페이스 수리',
  manage_chat_messages: '채팅 메시지 관리',
  update_memory: '메모리 요약 편집',
  update_onboarding: '온보딩 설정',
  update_group_chat: '그룹챗 설정',
  organize_chat_folders: '채팅 폴더 정리',
  manage_extensions: '상주 확장 규칙',
  manage_bard_wiki: 'BardWiki 문서 관리',
  patch_risunest_conversation: 'RisuNest 대화 패치',
  control_dusk: 'Dusk Atelier 제어',
  upsert_plugin: 'API v3 플러그인',
};

function h(doc, tag, props = {}, ...children) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected' || k === 'open') el[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      el.appendChild(doc.createTextNode(String(child)));
    } else {
      el.appendChild(child);
    }
  }
  return el;
}

function toggleElementClass(el, cls, on) {
  if (!el) return;
  if (el.classList && typeof el.classList.add === 'function' && typeof el.classList.remove === 'function') {
    if (on) el.classList.add(cls);
    else el.classList.remove(cls);
    return;
  }
  const parts = String(el.className || '').split(/\s+/).filter(Boolean);
  const idx = parts.indexOf(cls);
  if (on && idx === -1) parts.push(cls);
  if (!on && idx !== -1) parts.splice(idx, 1);
  el.className = parts.join(' ');
}

function formatModelModeLabel(mode) {
  if (mode === 'submodel') return '보조 모델';
  if (mode === 'otherAx') return '기타 보조 모델';
  return '메인 모델';
}

class RisuHelperApp {
  constructor(api, doc) {
    this.api = api;
    this.doc = doc;
    this.adapter = new HostAdapter(api);
    this.notifier = new CompletionNotifier({ win: doc?.defaultView || null });
    /** @type {RisuHelperSettings} */
    this.settings = { ...DEFAULT_SETTINGS };
    /** @type {number | null} */
    this._maxCallsOverride = null;
    this.tracker = new FocusTracker(api, {
      showFloatingChip: this.settings.showFloatingChip,
      chipPos: this.settings.floatingChipPos,
      onChange: (ctx) => {
        this._handleLiveFocusChange(ctx);
      },
      onChipClick: () => {
        this.open();
      },
      onChipDoubleClick: () => {
        this.openQuickAsk();
      },
      onChipMove: (pos) => {
        this.settings.floatingChipPos = pos;
        this.saveSettings();
      },
    });

    this.isOpen = false;
    this.isDocked = false;
    this.isQuickFloating = false;
    this.isPcViewport = false;
    this.quickAskOpen = false;
    this.quickAskInput = '';
    this.quickAskTurnIndex = null;
    this._quickAskKeyHandler = null;
    this._quickDrag = null;
    this.syncPanelMode();
    this.menuOpen = false;
    this.settingsOpen = false;
    this.presetPanelOpen = false;
    this.extensionsPanelOpen = false;
    this.lastAuditResult = null;
    this._risunestCleanups = [];
    this._duskInteropHost = null;
    this._duskInteropHostPromise = null;
    this._applyingDuskPatch = false;
    this._destroyed = false;
    this.presetState = newPresetState();
    this.hostModuleCatalog = [];
    this.lastPresetPreview = null;
    this.busy = false;
    this.applyingGroup = false;
    this._applyingCount = 0;
    this._attachEpoch = 0;
    this.currentJob = null;
    this.detectedContext = null;
    this.manualTarget = null;
    this.activeSnapshot = null;
    this.messages = [];
    // Pending file/image attachments for the next composer message
    this.pendingAttachments = [];
    this.lightboxImage = null;
    this._dragDepth = 0;
    // Sequential tail deletion (recoverable until confirmed) & last-user edit/resend (v1.1.5)
    this.deletedTailStash = [];
    this.editingLastUser = false;
    this.editingLastUserText = '';
    this.editingLastUserAttachments = [];
    // Persistent saved conversations & Antigravity-style long-chat compaction state
    this.conversationStore = createEmptyStore();
    this.activeConversationId = null;
    this.conversationTitle = '';
    this.conversationCustomTitle = false;
    this.conversationSummary = '';
    this.conversationCompactedCount = 0;
    this.conversationCompactedAt = null;
    this.conversationsPanelOpen = false;
    this.conversationSearchQuery = '';
    this.editingTitle = false;
    this._editingTitleDraft = null;
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    this._deferredFocusRender = false;
    this._pendingMainComposerDraft = null;
    this._attachingCount = 0;
    this._mainEscapeHandler = null;
    this._confirmPrevFocus = null;
    this._confirmPrevFocusMeta = null;
    this._convSaveTimer = null;
    this._activeCharName = '';
    this.toastTimer = null;
    this._undoSaveTimer = null;
    this.toastText = '';
    this.confirmDialog = null;
    // Chat migration: the active character's chats, and the other chat attached as reference.
    this.chatList = [];
    this.referenceChat = null;
    this.referenceInfo = null;
    // Manual opt-in 1-shot fetch log diagnostic attachment (never populated automatically).
    this.attachedFetchLog = null;
    this.registeredIds = [];
    this.viewportHandler = null;
    this._lastLiveFocusSig = '';
    this._liveRefreshSeq = 0;
    this._cardSeq = 0;
    // Slash (/) skill picker & @ workspace target autocomplete state (v1.3.0)
    this._acState = { open: false, surface: null, trigger: null, items: [], selectedIndex: 0 };
    this._mentionCatalog = null;
    this._mentionCatalogAt = 0;
    this._mentionCatalogPromise = null;
  }

  _focusSignature(ctx) {
    if (!ctx) return '';
    return [
      ctx.screen || '',
      ctx.targetKind || '',
      ctx.fieldKey || '',
      ctx.loreIndex ?? '',
      ctx.loreScope || '',
      ctx.regexIndex ?? '',
      ctx.greetingIndex ?? '',
      ctx.messageIndex ?? '',
      ctx.moduleIndex ?? '',
      ctx.moduleDomHints?.fingerprint || '',
      ctx.freeTalk ? '1' : '0',
      ctx.screenHint || '',
      ctx.labelText || '',
    ].join('|');
  }

  _hasActiveEditOrBusy() {
    return Boolean(
      this.busy ||
      this.editingTitle ||
      this.editingSummary ||
      this.editingListTitleId ||
      this.editingLastUser
    );
  }

  _flushDeferredFocusRender() {
    if (!this._deferredFocusRender || this._destroyed || !this.isOpen) return;
    if (this._hasActiveEditOrBusy()) return;
    this._deferredFocusRender = false;
    const ctx = this.detectedContext;
    const nextSig = this._focusSignature(ctx);
    this._lastLiveFocusSig = nextSig;
    if (this.manualTarget) {
      this.render();
      return;
    }
    const seq = ++this._liveRefreshSeq;
    this.refreshContextSnapshot({ expectedLiveSeq: seq }).then((applied) => {
      if (!applied || seq !== this._liveRefreshSeq || !this.isOpen) return;
      if (this._hasActiveEditOrBusy()) {
        this._deferredFocusRender = true;
        return;
      }
      this.render();
    }).catch(() => {});
  }

  async _handleLiveFocusChange(ctx) {
    this.detectedContext = ctx;
    if (!this.isOpen) return;

    if (this._hasActiveEditOrBusy()) {
      this._deferredFocusRender = true;
      return;
    }

    const nextSig = this._focusSignature(ctx);
    if (nextSig === this._lastLiveFocusSig) return;
    this._lastLiveFocusSig = nextSig;

    if (this.manualTarget) {
      this.render();
      return;
    }

    const seq = ++this._liveRefreshSeq;
    const applied = await this.refreshContextSnapshot({ expectedLiveSeq: seq });
    if (!applied || seq !== this._liveRefreshSeq || !this.isOpen) return;
    if (this._hasActiveEditOrBusy()) {
      this._deferredFocusRender = true;
      return;
    }
    this.render();
  }

  async init() {
    await this.loadSettings();
    this.applyContentLimit();
    await this.loadPresetState();
    await this.loadUndoState();
    await this.loadConversations();
    this.adapter.onUndoChange = (info) => {
      this.scheduleSaveUndoState();
      if (info?.evictedIds?.length) {
        this.markEvictedCards(info.evictedIds);
      }
      if (info?.evicted?.length) {
        if (this.isOpen && !this._hasActiveEditOrBusy()) this.render();
        this.showToast(`되돌리기 기록이 가득 차 가장 오래된 ${info.evicted.length}건을 정리했습니다. (정리된 변경은 더 이상 되돌릴 수 없습니다)`);
      }
    };
    this.mountBaseStyles();
    this.syncHostTheme();
    this.bindVisualViewport();

    const openHandler = () => { this.open(); };

    if (typeof this.api.registerButton === 'function') {
      const ham = await this.api.registerButton(
        { name: 'RisuHelper', icon: '✨', iconType: 'html', location: 'hamburger', id: 'risuhelper-ham' },
        openHandler
      );
      if (ham?.id) this.registeredIds.push(ham.id);
    }

    if (typeof this.api.registerSetting === 'function') {
      const setting = await this.api.registerSetting('RisuHelper', openHandler, '✨', 'html', 'risuhelper-setting');
      if (setting?.id) this.registeredIds.push(setting.id);
    }

    if (typeof this.api.onUnload === 'function') {
      await this.api.onUnload(() => this.destroy());
    }

    // Start cursor focus tracker asynchronously (gracefully continues in manual mode if mainDom is declined)
    this.tracker.showFloatingChip = this.settings.showFloatingChip;
    this.tracker.diagnostics = Boolean(this.settings.showDetectDiagnostics);
    this.tracker.chipPos = normalizeChipPos(this.settings.floatingChipPos);
    const trackerStarted = await this.tracker.start().catch(() => false);
    this.adapter.onDuskManifest = (manifest) => {
      if (this._destroyed) return;
      if (manifest?.available && !this._duskInteropHost) this._ensureDuskInteropHost().catch(() => {});
      if (this.isOpen && this.menuOpen) this.render();
    };
    await this.adapter.probeHostFlavor(this.tracker.rootDoc).catch(() => {});
    if (!this._destroyed) {
      await this.adapter.startDuskIpc().catch(() => {});
      await this._ensureDuskInteropHost().catch(() => {});
    }

    // Wire & restore user-approved declarative resident extensions (zero arbitrary JS; respects Safe Mode setting)
    this.adapter.extensionRuntime.onAlert = (alert) => {
      const msg = `[${alert.label}] ${(alert.warnings || []).join(' · ')}`;
      if (this.isOpen && (this.extensionsPanelOpen || this.menuOpen) && !this._hasActiveEditOrBusy()) {
        this.render();
      }
      this.showToast(msg);
    };
    this.adapter.extensionRuntime.readToolRunner = async (toolId, args) => {
      const res = await executeReadTool(this.adapter, { tool: toolId, args });
      return res.result;
    };
    await this.adapter.extensionRuntime
      .load({ autoRestore: this.settings.autoRestoreExtensions !== false })
      .catch(() => {});

    // RisuNest-specific lifecycle & message quick-edit button hooks (strictly capability-gated)
    // Upstream RisuNest risunestOnChatView / risunestOnGenerationEnd return `{ id: string }` unregistered via `unregisterUIPart(id)`
    const registerRisunestCleanup = (res) => {
      if (typeof res === 'function') {
        this._risunestCleanups.push(res);
      } else if (res && typeof res.id === 'string' && typeof this.api.unregisterUIPart === 'function') {
        const partId = res.id;
        this._risunestCleanups.push(() => this.api.unregisterUIPart(partId));
      }
    };
    if (this.adapter.hasCapability('risunestEvents')) {
      if (typeof this.api.risunestOnChatView === 'function') {
        try {
          const handle = await this.api.risunestOnChatView(() => {
            if (this.isOpen && !this.busy) this.refreshContextSnapshot().catch(() => {});
          });
          registerRisunestCleanup(handle);
        } catch {}
      }
      if (typeof this.api.risunestOnGenerationEnd === 'function') {
        try {
          const handle = await this.api.risunestOnGenerationEnd(() => {
            if (this.isOpen && !this.busy) this.refreshContextSnapshot().catch(() => {});
          });
          registerRisunestCleanup(handle);
        } catch {}
      }
      if (typeof this.api.registerButton === 'function') {
        try {
          const msgBtn = await this.api.registerButton(
            { name: 'RisuHelper 메시지 편집', icon: '✨', iconType: 'html', location: 'message', id: 'risuhelper-msg-btn' },
            async (ctxInfo) => {
              const msgIdx = Number.isInteger(ctxInfo?.messageIndex) ? ctxInfo.messageIndex : null;
              await this.open();
              if (msgIdx !== null) {
                this.manualTarget = { targetKind: 'chat_message', messageIndex: msgIdx };
                await this.refreshContextSnapshot();
              }
            }
          );
          if (msgBtn?.id) this.registeredIds.push(msgBtn.id);
        } catch {}
      }
    }

    // Optional PC auto-dock on startup (strictly opt-in via user settings)
    if (trackerStarted && this.settings.autoOpenDocked) {
      try {
        const view = await this.tracker.getHostViewportSize();
        if (view && view.width >= MIN_DOCK_VIEWPORT_PX) {
          await this.open();
          return;
        }
      } catch {}
    }

    this.render();
  }

  mountBaseStyles() {
    const existing = this.doc.getElementById('risuhelper-styles');
    if (existing) return;
    const style = this.doc.createElement('style');
    style.id = 'risuhelper-styles';
    style.textContent = STYLES;
    this.doc.head.appendChild(style);
  }

  async syncHostTheme() {
    if (typeof this.api.getColorScheme !== 'function') return;
    try {
      const res = await this.api.getColorScheme();
      const type = res?.scheme?.type === 'light' ? 'light' : 'dark';
      this.doc.documentElement.setAttribute('data-theme', type);
    } catch {}
  }

  bindVisualViewport() {
    const win = this.doc.defaultView;
    if (!win?.visualViewport) return;
    this.viewportHandler = () => {
      if (this.isQuickFloating || this.isDocked) return;
      const shell = this.doc.querySelector('.rh-shell');
      if (!shell) return;
      shell.style.height = `${win.visualViewport.height}px`;
      shell.style.top = `${win.visualViewport.offsetTop}px`;
    };
    win.visualViewport.addEventListener('resize', this.viewportHandler);
    win.visualViewport.addEventListener('scroll', this.viewportHandler);
  }

  async loadSettings() {
    if (!this.api.pluginStorage?.getItem) return;
    try {
      const raw = await this.api.pluginStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === 'object') {
          this.settings = { ...DEFAULT_SETTINGS, ...parsed };
          delete this.settings.maxLlmCalls;
          delete this.settings.maxPipelineCalls;
          delete this.settings.dockMode;
          delete this.settings.wideMode;
          const dm = String(this.settings.discoveryModelMode || 'same');
          this.settings.discoveryModelMode = (dm === 'submodel' || dm === 'otherAx') ? dm : 'same';
        }
      }
    } catch {}
  }

  _reportStorageSaveError(kindLabel, err) {
    const reason = err?.message || String(err || '알 수 없는 오류');
    this.lastStorageError = { kind: kindLabel, message: reason, at: Date.now() };
    const now = Date.now();
    this._lastStorageToastAt = this._lastStorageToastAt || {};
    if (!this._lastStorageToastAt[kindLabel] || now - this._lastStorageToastAt[kindLabel] > 10000) {
      this._lastStorageToastAt[kindLabel] = now;
      this.showToast(`⚠️ ${kindLabel} 저장에 실패했습니다 (저장 공간 한도 또는 권한 문제): ${reason}`);
    }
  }

  async saveSettings() {
    if (!this.api.pluginStorage?.setItem) return;
    try {
      await this.api.pluginStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch (err) {
      this._reportStorageSaveError('설정', err);
    }
    if (!this._applyingDuskPatch && this._duskInteropHost?.refresh) {
      this._duskInteropHost.refresh().catch(() => {});
    }
  }

  /** Fixed 6-stage LLM call budget by default (allows internal eval harness override via `_maxCallsOverride`). */
  getEffectiveMaxCalls() {
    return this._maxCallsOverride != null ? normalizeMaxCalls(this._maxCallsOverride) : DEFAULT_AGENT_CALLS;
  }

  /** Sends the configured "original text length" limit to the adapter (overwrite guard). */
  applyContentLimit() {
    const n = Number(this.settings.maxContentChars);
    this.settings.maxContentChars = MAX_CONTENT_CHAR_OPTIONS.includes(n) ? n : DEFAULT_MAX_CONTENT_CHARS;
    const reqN = Number(this.settings.maxRequestChars);
    this.settings.maxRequestChars = MAX_REQUEST_CHAR_OPTIONS.includes(reqN) ? reqN : DEFAULT_MAX_REQUEST_CHARS;
    this.settings.confirmLargePlan = this.settings.confirmLargePlan !== false;
    this.settings.autoCompactChat = this.settings.autoCompactChat !== false;
    this.settings.notifyOnComplete = Boolean(this.settings.notifyOnComplete);
    this.settings.notifySound = this.settings.notifySound !== false;
    const compactN = Number(this.settings.compactThresholdChars);
    this.settings.compactThresholdChars = COMPACT_THRESHOLD_CHAR_OPTIONS.includes(compactN)
      ? compactN
      : DEFAULT_COMPACT_THRESHOLD_CHARS;
    this.adapter.maxContentChars = this.settings.maxContentChars;
  }

  // Undo history is kept in pluginStorage so it survives a reload of the page or the plugin.
  async loadUndoState() {
    if (!this.api.pluginStorage?.getItem) return;
    try {
      const raw = await this.api.pluginStorage.getItem(UNDO_STORAGE_KEY);
      if (raw) this.adapter.importUndoState(typeof raw === 'string' ? JSON.parse(raw) : raw);
    } catch {}
  }

  async flushUndoState() {
    if (this._undoSaveTimer) {
      clearTimeout(this._undoSaveTimer);
      this._undoSaveTimer = null;
    }
    if (!this.api.pluginStorage?.setItem) return;
    try {
      await this.api.pluginStorage.setItem(UNDO_STORAGE_KEY, JSON.stringify(this.adapter.exportUndoState()));
    } catch (err) {
      this._reportStorageSaveError('되돌리기 기록', err);
    }
  }

  scheduleSaveUndoState() {
    if (!this.api.pluginStorage?.setItem) return;
    clearTimeout(this._undoSaveTimer);
    this._undoSaveTimer = setTimeout(() => {
      this._undoSaveTimer = null;
      this.flushUndoState();
    }, 120);
  }

  // --- Saved Conversations & Antigravity-Style Compaction (pluginStorage only) ---

  _reconcileLoadedUndoIds() {
    const liveIds = new Set((this.adapter.undoStack || []).map(r => r.id));
    for (const msg of this.messages) {
      for (const item of msg.proposals || []) {
        if ((item.applied || item.partialApplied) && item.undoId && !liveIds.has(item.undoId)) {
          item.undoId = null;
        }
      }
      if (msg.groupId && !(this.adapter.undoStack || []).some(r => r.groupId === msg.groupId)) {
        msg.groupId = null;
      }
    }
  }

  _hydrateConversationRecord(record) {
    if (!record) return;
    this.activeConversationId = record.id;
    this.conversationTitle = record.title || deriveConversationTitle(record.messages, '새 대화');
    this.conversationCustomTitle = Boolean(record.customTitle);
    this.conversationSummary = record.summary || '';
    this.conversationCompactedCount = record.summary ? Math.max(0, Number(record.compactedCount) || 0) : 0;
    this.conversationCompactedAt = record.compactedAt || null;
    this.messages = (record.messages || [])
      .map(m => deserializeMessageFromStorage(m, () => `card-${++this._cardSeq}`))
      .filter(Boolean);
    this._reconcileLoadedUndoIds();
  }

  async loadConversations() {
    if (!this.api.pluginStorage?.getItem) return;
    try {
      const raw = await this.api.pluginStorage.getItem(CONVERSATIONS_STORAGE_KEY);
      if (!raw) return;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      this.conversationStore = normalizeConversationStore(parsed);
      if (this.conversationStore.activeId) {
        const active = this.conversationStore.conversations.find(c => c.id === this.conversationStore.activeId);
        if (active) {
          this._hydrateConversationRecord(active);
        }
      }
    } catch {
      this.conversationStore = createEmptyStore();
    }
  }

  async flushConversations() {
    if (this._convSaveTimer) {
      clearTimeout(this._convSaveTimer);
      this._convSaveTimer = null;
    }
    if (!this.api.pluginStorage?.setItem) return;
    try {
      await this.api.pluginStorage.setItem(CONVERSATIONS_STORAGE_KEY, exportConversationStore(this.conversationStore));
    } catch (err) {
      this._reportStorageSaveError('대화 기록', err);
    }
  }

  scheduleSaveConversations() {
    if (!this.api.pluginStorage?.setItem) return;
    clearTimeout(this._convSaveTimer);
    this._convSaveTimer = setTimeout(() => {
      this._convSaveTimer = null;
      this.flushConversations();
    }, 150);
  }

  async syncActiveConversationToStore({ touchTimestamp = true, persistNow = false } = {}) {
    const hasContent = this.messages.length > 0 || Boolean(this.conversationSummary) || Boolean(this.conversationCustomTitle);
    if (!hasContent && !this.activeConversationId) return;

    const existing = this.activeConversationId
      ? this.conversationStore.conversations.find(c => c.id === this.activeConversationId)
      : null;

    const derived = deriveConversationTitle(this.messages, '새 대화');
    const title = this.conversationCustomTitle && this.conversationTitle.trim()
      ? normalizeTitle(this.conversationTitle)
      : normalizeTitle(derived);
    this.conversationTitle = title;

    const charHint = this._activeCharName || this.activeSnapshot?.charName || existing?.charHint || '';
    const now = Date.now();
    const record = createConversation({
      id: this.activeConversationId,
      title,
      customTitle: this.conversationCustomTitle,
      pinned: Boolean(existing?.pinned),
      charHint,
      messages: this.messages,
      summary: this.conversationSummary,
      compactedCount: this.conversationCompactedCount,
      compactedAt: this.conversationCompactedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: touchTimestamp ? now : (existing?.updatedAt || now),
    });

    this.activeConversationId = record.id;
    this.conversationStore = upsertConversation(this.conversationStore, record);
    if (persistNow) {
      await this.flushConversations();
    } else {
      this.scheduleSaveConversations();
    }
  }

  async startNewConversation({ saveCurrent = true, toast = '' } = {}) {
    if (this.busy || this.applyingGroup || this._applyingCount > 0) {
      this.showToast(this.applyingGroup || this._applyingCount > 0 ? '제안 적용 중에는 새 대화를 시작할 수 없습니다.' : '응답 생성 중에는 새 대화를 시작할 수 없습니다.');
      return;
    }
    if (saveCurrent && this.deletedTailStash.length > 0) {
      this._clearTailRecoveryState({ restore: true });
    }
    if (saveCurrent && (this.messages.length > 0 || this.conversationSummary || this.conversationCustomTitle)) {
      await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
    }
    this._attachEpoch++;
    this.activeConversationId = null;
    this.messages = [];
    this.quickAskTurnIndex = null;
    this.pendingAttachments = [];
    this._clearTailRecoveryState({ restore: false });
    this.closeImageLightbox({ render: false });
    this.conversationTitle = '';
    this.conversationCustomTitle = false;
    this.conversationSummary = '';
    this.conversationCompactedCount = 0;
    this.conversationCompactedAt = null;
    this.editingTitle = false;
    this._editingTitleDraft = null;
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    this.conversationsPanelOpen = false;
    this.conversationStore = { ...this.conversationStore, activeId: null };
    this.scheduleSaveConversations();
    this.render();
    if (toast) {
      this.showToast(toast);
    }
    this._flushDeferredFocusRender();
    if (this.quickAskOpen) {
      this._focusQuickAskInput();
    }
  }

  async loadConversationById(id) {
    if (this.busy || this.applyingGroup || this._applyingCount > 0) {
      this.showToast(this.applyingGroup || this._applyingCount > 0 ? '제안 적용 중에는 다른 대화를 불러올 수 없습니다.' : '응답 생성 중에는 다른 대화를 불러올 수 없습니다.');
      return;
    }
    if (!id) return;
    if (this.activeConversationId !== id && this.deletedTailStash.length > 0) {
      this._clearTailRecoveryState({ restore: true });
    }
    if (this.activeConversationId !== id && (this.messages.length > 0 || this.conversationSummary || this.conversationCustomTitle)) {
      await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: false });
    }
    const target = this.conversationStore.conversations.find(c => c.id === id);
    if (!target) {
      this.showToast('저장된 대화를 찾을 수 없습니다.');
      return;
    }
    this._attachEpoch++;
    this._hydrateConversationRecord(target);
    this.pendingAttachments = [];
    this._clearTailRecoveryState({ restore: false });
    this.closeImageLightbox({ render: false });
    this.conversationStore = { ...this.conversationStore, activeId: target.id };
    this.conversationsPanelOpen = false;
    this.editingTitle = false;
    this._editingTitleDraft = null;
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    await this.flushConversations();
    this.render();
    this.showToast(`불러옴: ${target.title}`);
    this.scrollChatToBottom({ force: true });
    this._flushDeferredFocusRender();
  }

  async setCurrentConversationTitle(rawTitle) {
    const trimmed = String(rawTitle ?? '').trim();
    if (trimmed) {
      this.conversationTitle = normalizeTitle(trimmed);
      this.conversationCustomTitle = true;
    } else {
      this.conversationCustomTitle = false;
      this.conversationTitle = deriveConversationTitle(this.messages, '새 대화');
    }
    this.editingTitle = false;
    this._editingTitleDraft = null;
    await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
    this.render();
    this.showToast(`대화 제목 저장: ${this.conversationTitle}`);
    this._flushDeferredFocusRender();
  }

  async renameSavedConversation(id, rawTitle) {
    this.conversationStore = renameConversation(this.conversationStore, id, rawTitle);
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    if (this.activeConversationId === id) {
      const updated = this.conversationStore.conversations.find(c => c.id === id);
      if (updated) {
        this.conversationTitle = updated.title;
        this.conversationCustomTitle = Boolean(updated.customTitle);
      }
    }
    await this.flushConversations();
    this.render();
    this._flushDeferredFocusRender();
  }

  async togglePinSavedConversation(id) {
    this.conversationStore = togglePinConversation(this.conversationStore, id);
    await this.flushConversations();
    this.render();
  }

  async deleteSavedConversation(id) {
    const target = this.conversationStore.conversations.find(c => c.id === id);
    if (!target) return;
    if (this.applyingGroup || this._applyingCount > 0 || (this.activeConversationId === id && this.busy)) {
      this.showToast('작업 진행 중(응답 생성·요약·적용)에는 현재 대화를 삭제할 수 없습니다.');
      return;
    }
    const confirmed = await this.askConfirm({
      title: '저장된 대화를 삭제할까요?',
      message: `${this._quoteLabel(target.title)} 대화를 목록에서 삭제합니다.`,
      detail: '대화 기록과 누적 요약만 삭제되며, 이미 RisuAI에 적용한 변경 사항은 그대로 유지됩니다.',
      confirmLabel: '예, 삭제합니다',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (this.applyingGroup || this._applyingCount > 0 || (this.activeConversationId === id && this.busy)) {
      this.showToast('작업 진행 중(응답 생성·요약·적용)에는 현재 대화를 삭제할 수 없습니다.');
      return;
    }
    this.conversationStore = deleteConversation(this.conversationStore, id);
    const wasActive = this.activeConversationId === id;
    if (wasActive) {
      this._attachEpoch++;
      this._clearTailRecoveryState({ restore: false });
      this.activeConversationId = null;
      this.messages = [];
      this.pendingAttachments = [];
      this.quickAskTurnIndex = null;
      this.closeImageLightbox({ render: false });
      this.conversationTitle = '';
      this.conversationCustomTitle = false;
      this.conversationSummary = '';
      this.conversationCompactedCount = 0;
      this.conversationCompactedAt = null;
      this.editingTitle = false;
      this._editingTitleDraft = null;
      this.editingListTitleId = null;
      this._editingListTitleDraft = null;
      this.editingSummary = false;
      this._editingSummaryDraft = null;
    } else if (this.editingListTitleId === id) {
      this.editingListTitleId = null;
      this._editingListTitleDraft = null;
    }
    await this.flushConversations();
    this.render();
    this.showToast(`삭제됨: ${target.title}`);
    if (wasActive || !this._hasActiveEditOrBusy()) this._flushDeferredFocusRender();
  }

  async exportSavedConversation(id = null) {
    const target = id
      ? this.conversationStore.conversations.find(c => c.id === id)
      : createConversation({
          id: this.activeConversationId,
          title: this.conversationTitle || deriveConversationTitle(this.messages, '새 대화'),
          customTitle: this.conversationCustomTitle,
          charHint: this._activeCharName || '',
          messages: this.messages,
          summary: this.conversationSummary,
          compactedCount: this.conversationCompactedCount,
          compactedAt: this.conversationCompactedAt,
        });
    if (!target) return;
    const md = formatConversationAsMarkdown(target);
    const safeName = String(target.title || 'conversation')
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'conversation';
    const fileName = `risuhelper-chat-${safeName}.md`;
    try {
      const bytes = new TextEncoder().encode(md);
      const isProxyApi = Boolean(this.adapter?.detectHostFlavor?.()?.isProxy);
      if (!isProxyApi && typeof this.api?.save === 'function') {
        await this.api.save(fileName, bytes);
        this.showToast(`대화를 저장했습니다 (${fileName})`);
        return;
      }
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && this.doc?.body) {
        const blob = new Blob([bytes], { type: 'text/markdown;charset=utf-8' });
        const href = URL.createObjectURL(blob);
        const a = this.doc.createElement('a');
        a.href = href;
        a.download = fileName;
        a.style.display = 'none';
        this.doc.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(href); } catch {} }, 1000);
        this.showToast(`대화를 저장했습니다 (${fileName})`);
        return;
      }
      await this.copyText(md);
      this.showToast('마크다운 대화를 클립보드에 복사했습니다.');
    } catch {
      await this.copyText(md);
    }
  }

  async compactCurrentConversation({ manual = true, keepRecent = DEFAULT_COMPACT_KEEP_RECENT, silent = false } = {}) {
    if (manual && this.busy) return { ok: false, error: '응답 생성 중에는 요약할 수 없습니다.' };
    const stats = measureUncompactedMessages(this.messages, this.conversationCompactedCount);
    const effectiveKeep = manual
      ? Math.min(keepRecent, Math.max(2, stats.count - 2))
      : keepRecent;
    if (stats.count < 4 || (this.messages.length - effectiveKeep) <= this.conversationCompactedCount) {
      if (!silent) this.showToast('요약할 이전 대화가 아직 충분하지 않습니다. (미요약 4건 이상 필요)');
      return { ok: false, error: '요약할 이전 대화가 충분하지 않습니다.' };
    }

    const prevBusy = this.busy;
    let manualJob = null;
    if (manual) {
      manualJob = {
        cancelled: false,
        cancelReason: '',
        _activeStop: null,
        stop(reason = '사용자가 요약을 중단했습니다.') {
          this.cancelled = true;
          this.cancelReason = reason;
          if (typeof this._activeStop === 'function') this._activeStop(reason);
        },
      };
      this.currentJob = manualJob;
      this.busy = true;
      this.render();
      this.showToast('🗜️ 이전 대화를 요약하는 중...');
    }
    const callJob = {
      cancelled: false,
      stop: null,
      reader: null,
      _touchActivity: null,
    };
    if (manualJob) {
      manualJob._activeStop = (reason) => {
        callJob.cancelled = true;
        callJob.stop?.(reason);
      };
    }
    try {
      const res = await compactConversationMessages({
        api: this.api,
        callModel: callRisuModel,
        modelOptions: { mode: this.settings.modelMode, timeoutSeconds: this.settings.timeoutSeconds },
        job: callJob,
        isUserCancelled: manualJob ? () => Boolean(manualJob.cancelled) : null,
        messages: this.messages,
        compactedCount: this.conversationCompactedCount,
        existingSummary: this.conversationSummary,
        keepRecent: effectiveKeep,
        title: this.conversationTitle || deriveConversationTitle(this.messages),
      });
      if (manualJob?.cancelled || res.cancelled) {
        if (!silent) this.showToast('요약을 중단했습니다.');
        return { ...res, ok: false, cancelled: true };
      }
      if (res.ok) {
        this.conversationSummary = res.summary;
        this.conversationCompactedCount = res.compactedCount;
        this.conversationCompactedAt = Date.now();
        await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
        if (!silent) {
          const kept = Math.max(0, this.messages.length - res.compactedCount);
          this.showToast(res.usedFallback
            ? `🗜️ 이전 대화 ${res.newlyCompactedCount}건을 로컬 정리로 요약했습니다. (최근 ${kept}건 원문 유지)`
            : `🗜️ 이전 대화 ${res.newlyCompactedCount}건을 요약했습니다. (최근 ${kept}건 원문 유지)`);
        }
      } else if (!silent) {
        this.showToast(res.error || '대화를 요약하지 못했습니다.');
      }
      return res;
    } finally {
      if (manualJob) manualJob._activeStop = null;
      if (manual) {
        if (this.currentJob === manualJob) this.currentJob = null;
        this.busy = prevBusy;
        this.render();
        this._flushDeferredFocusRender();
      }
    }
  }

  async updateCurrentConversationSummary(rawText) {
    const cleaned = clampSummaryText(rawText);
    if (!cleaned) {
      await this.clearCurrentConversationSummary();
      return;
    }
    this.conversationSummary = cleaned;
    this.conversationCompactedAt = Date.now();
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
    this.render();
    this.showToast('누적 요약을 수정했습니다.');
    this._flushDeferredFocusRender();
  }

  async clearCurrentConversationSummary() {
    this.conversationSummary = '';
    this.conversationCompactedCount = 0;
    this.conversationCompactedAt = null;
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
    this.render();
    this.showToast('누적 요약을 해제했습니다. (다음 요청부터 전체 대화 기록 기준)');
    this._flushDeferredFocusRender();
  }

  /** Marks cards whose undo records were evicted so they stay applied without a dead Undo button. */
  markEvictedCards(evictedIds) {
    const expired = new Set(evictedIds || []);
    if (expired.size === 0) return;
    for (const msg of this.messages) {
      for (const item of msg.proposals || []) {
        if ((item.applied || item.partialApplied) && item.undoId && expired.has(item.undoId)) {
          item.undoId = null;
          item.statusMessage = item.partialApplied
            ? '부분 적용됨 (되돌리기 기록 만료)'
            : '적용됨 (되돌리기 기록 만료)';
        }
      }
      if (msg.groupId && !this.adapter.undoStack.some(r => r.groupId === msg.groupId)) {
        msg.groupId = null;
      }
    }
  }

  /** Marks cards whose undo records were explicitly committed so they stay applied without Undo/Commit buttons. */
  markCommittedCards(clearedIds) {
    const committed = new Set(clearedIds || []);
    if (committed.size === 0) return;
    for (const msg of this.messages) {
      for (const item of msg.proposals || []) {
        if ((item.applied || item.partialApplied) && item.undoId && committed.has(item.undoId)) {
          item.undoId = null;
          item.statusMessage = item.partialApplied
            ? '부분 적용 확정됨 (되돌리기 기록 비움)'
            : '확정됨 (되돌리기 기록 비움)';
        }
      }
      if (msg.groupId && !this.adapter.undoStack.some(r => r.groupId === msg.groupId)) {
        msg.groupId = null;
      }
    }
  }

  /** Commits applied changes by clearing Undo records (all, one group, or one card) without touching host data. */
  async commitUndoHistory({ undoId = null, groupId = null, label = '' } = {}) {
    if (this.applyingGroup) return;
    const records = this.adapter.undoStack.filter(r => (undoId ? r.id === undoId : groupId ? r.groupId === groupId : true));
    if (records.length === 0) return;
    const what = undoId
      ? `${this._quoteLabel(label || records[0].label)} 변경을 확정합니다.`
      : groupId
        ? `이 답변에서 적용한 변경 ${records.length}건을 확정합니다.`
        : `적용한 변경 ${this.adapter.undoUnitCount()}건을 모두 확정합니다.`;
    const confirmed = await this.askConfirm({
      title: '변경을 확정할까요?',
      message: what,
      detail: '확정하면 되돌리기 기록이 지워져 더 이상 되돌릴 수 없습니다. 적용된 내용은 그대로 유지됩니다.',
      confirmLabel: '예, 확정합니다',
      tone: 'ok',
    });
    if (!confirmed || this.applyingGroup) return;
    const res = this.adapter.clearUndoHistory({ undoId, groupId });
    if (!res.clearedIds.length) return;
    this.markCommittedCards(res.clearedIds);
    await this.flushUndoState();
    this.syncActiveConversationToStore({ touchTimestamp: false });
    const toast = undoId
      ? '✓ 변경을 확정했습니다. (되돌리기 기록에서 제거됨)'
      : groupId
        ? '✓ 묶음 변경을 확정하고 되돌리기 기록을 비웠습니다.'
        : `✓ 변경 ${res.clearedUnits}건을 확정하고 되돌리기 기록을 비웠습니다.`;
    this.render();
    this.showToast(toast);
  }

  /** Reconciles applied cards whose undo record was removed (fully undone, partially undone, or conflicted). */
  syncAppliedCards({
    conflict = false,
    revertedIds = null,
    fullyRevertedIds = null,
    partiallyRevertedIds = null,
    conflictedIds = null,
  } = {}) {
    const liveIds = new Set(this.adapter.undoStack.map(r => r.id));
    const confirmedFull = Array.isArray(fullyRevertedIds)
      ? new Set(fullyRevertedIds)
      : (Array.isArray(revertedIds) ? new Set(revertedIds) : null);
    const partialSet = Array.isArray(partiallyRevertedIds) ? new Set(partiallyRevertedIds) : null;
    const conflictSet = Array.isArray(conflictedIds) ? new Set(conflictedIds) : null;
    for (const msg of this.messages) {
      for (const item of msg.proposals || []) {
        if ((item.applied || item.partialApplied) && item.undoId && !liveIds.has(item.undoId)) {
          const prevUndoId = item.undoId;
          item.undoId = null;
          if (confirmedFull && confirmedFull.has(prevUndoId)) {
            item.applied = false;
            item.partialApplied = false;
            if (item.proposal?.action === 'upsert_plugin') {
              item.destructiveConfirmed = false;
            }
            item.statusMessage = '되돌림 완료';
          } else if (partialSet && partialSet.has(prevUndoId)) {
            item.applied = false;
            item.partialApplied = true;
            if (item.proposal?.action === 'upsert_plugin') {
              item.destructiveConfirmed = false;
            }
            item.statusMessage = '일부만 되돌림 (이후 직접 수정된 항목은 그대로 둠 — 현재 상태를 확인해 주세요)';
          } else if (conflict || (conflictSet && conflictSet.has(prevUndoId))) {
            item.statusMessage = item.partialApplied
              ? '부분 적용됨 (이후 직접 수정되어 되돌리지 않음)'
              : '적용됨 (이후 직접 수정되어 되돌리지 않음)';
          } else {
            item.statusMessage = item.partialApplied
              ? '부분 적용됨 (되돌리기 기록 없음 — 현재 상태를 직접 확인해 주세요)'
              : '적용됨 (되돌리기 기록 없음 — 현재 상태를 직접 확인해 주세요)';
          }
        }
      }
      if (msg.groupId && !this.adapter.undoStack.some(r => r.groupId === msg.groupId)) {
        msg.groupId = null;
      }
    }
  }

  describeUndoResult(res) {
    const skipped = res.conflicts?.length || 0;
    return skipped > 0
      ? `되돌림: ${res.label} — 단, 이후 직접 수정된 ${skipped}곳은 덮어쓰지 않고 그대로 두었습니다.`
      : `되돌림: ${res.label}`;
  }

  applicableProposals(msg) {
    return (msg.proposals || []).filter(item =>
      item.preview?.ok &&
      item.proposal?.action !== 'upsert_plugin' &&
      !item.applied &&
      !item.partialApplied &&
      !item.sent &&
      (!item.preview.requiresConfirm || item.destructiveConfirmed)
    );
  }

  pendingDependencyTargets(msg) {
    return (msg.proposals || []).filter(
      item =>
        !item.applied &&
        !item.partialApplied &&
        !item.sent &&
        item.preview?.code === 'DEPENDENCY_MISSING' &&
        item.preview?.repreviewable === true
    );
  }

  _hasLiveUndoGroup(groupId) {
    if (!groupId) return false;
    return Array.isArray(this.adapter?.undoStack) && this.adapter.undoStack.some(r => r && r.groupId === groupId);
  }

  _collectRevertedModuleItems(res, explicitIds = null) {
    const ids = explicitIds
      ? new Set(explicitIds)
      : new Set(
          Array.isArray(res?.fullyRevertedIds)
            ? res.fullyRevertedIds
            : (Array.isArray(res?.revertedIds) ? res.revertedIds : [])
        );
    const matched = [];
    if (ids.size === 0) return matched;
    for (const msg of this.messages) {
      for (const item of msg.proposals || []) {
        if (item?.undoId && ids.has(item.undoId) && item.moduleDbSaved) {
          matched.push(item);
        }
      }
    }
    return matched;
  }

  _recordRevertedModuleMutations(items) {
    for (const item of items || []) {
      const undoPinnedTarget = item.pinnedTarget || item.preview?.target;
      const undoHostBinding = item.hostBinding || item.preview?.hostBinding || null;
      this._recordModuleEditorMutation(undoPinnedTarget, item.proposal, undoHostBinding, item.moduleSyncMeta || null, { forUndo: true });
    }
  }

  async _syncRevertedModuleItems(items) {
    const editorOpen = this._isModuleEditorOpen();
    for (const item of items || []) {
      item.moduleDbSaved = false;
      item.moduleDomSynced = false;
      const pinnedTarget = item.pinnedTarget || item.preview?.target;
      const hostBinding = item.hostBinding || item.preview?.hostBinding || null;
      if (this.settings.autoFillModuleEditor && this.tracker?.enabled && this._isModuleDomFillable(pinnedTarget, item.proposal)) {
        const restoredRes = await this._resolveCommittedModuleSyncText(pinnedTarget, hostBinding, {
          syncMeta: item.moduleSyncMeta || null,
          forUndo: true,
        });
        if (restoredRes.ok) {
          const syncRes = await this.syncOpenModuleEditor(pinnedTarget, restoredRes.text, {
            moduleId: hostBinding?.moduleId || this.activeSnapshot?.hostBinding?.moduleId || null,
            hostBinding,
            expectedEntryPin: this._moduleEditorPinFromBinding(pinnedTarget?.targetKind, hostBinding),
          });
          item.moduleSyncNotice = syncRes.ok
            ? syncRes.message
            : (editorOpen ? '⚠️ DB에서 되돌렸습니다. 열려 있는 편집 화면(임시 본문 · tempModule)에 이전 내용이 남아 있으면 하단 "모듈 수정"을 누르지 말고 다른 설정 탭을 다녀오세요.' : '');
        } else {
          item.moduleSyncNotice = editorOpen ? `⚠️ DB에서 되돌렸습니다. (${restoredRes.reason}) 다른 설정 탭을 다녀와 다시 여세요.` : '';
        }
      } else {
        item.moduleSyncNotice = editorOpen ? '⚠️ DB에서 되돌렸습니다. 열려 있는 편집 화면(임시 본문 · tempModule)에 이전 내용이 남아 있으면 하단 "모듈 수정"을 누르지 말고 다른 설정 탭을 다녀오세요.' : '';
      }
    }
  }

  /** Applies every applicable proposal of one reply as a single undo unit (fixed to click-time targets). */
  async applyAllProposals(msg) {
    if (this.busy || this.applyingGroup || this._applyingCount > 0) return;
    const initialTargets = this.applicableProposals(msg);
    if (initialTargets.length === 0) return;
    const confirmTargets = initialTargets.filter(item => requiresConfirmation(item.proposal));
    const mergeTargets = confirmTargets.filter(item => item.proposal?.action === 'control_dusk' && item.proposal?.method === 'memory.mergeSplits');
    const deleteTargets = confirmTargets.filter(item => !mergeTargets.includes(item));
    const confirmedDeletes = new Set();
    if (confirmTargets.length > 0) {
      const names = confirmTargets.slice(0, 3).map(i => i.proposal?.title || i.preview?.label || i.proposal?.action).join(', ');
      const suffix = confirmTargets.length > 3 ? ` 외 ${confirmTargets.length - 3}건` : '';
      let title = '삭제가 포함된 묶음을 적용할까요?';
      let message = `선택된 ${initialTargets.length}건 중 삭제 작업 ${deleteTargets.length}건(${names}${suffix})이 포함되어 있습니다.`;
      let detail = '실제 RisuAI 데이터에서 항목이 제거됩니다. 적용 직후에는 "묶음 되돌리기"로 복구할 수 있습니다.';
      if (mergeTargets.length > 0 && deleteTargets.length > 0) {
        title = '삭제·기억 병합이 포함된 묶음을 적용할까요?';
        message = `선택된 ${initialTargets.length}건 중 삭제 ${deleteTargets.length}건, 기억 병합 ${mergeTargets.length}건(${names}${suffix})이 포함되어 있습니다.`;
        detail = '삭제는 적용 직후 "묶음 되돌리기"로 복구할 수 있으나, 기억 병합은 자동 되돌리기로 복구할 수 없습니다.';
      } else if (mergeTargets.length > 0) {
        title = '기억 병합이 포함된 묶음을 적용할까요?';
        message = `선택된 ${initialTargets.length}건 중 기억 병합 ${mergeTargets.length}건(${names}${suffix})이 포함되어 있습니다.`;
        detail = '기억 병합은 실행 후 자동 되돌리기로 복구할 수 없습니다.';
      }
      const confirmed = await this.askConfirm({
        title,
        message,
        detail,
        confirmLabel: '예, 모두 적용합니다',
        tone: 'danger',
      });
      if (!confirmed || this.busy || this.applyingGroup || this._applyingCount > 0) return;
      for (const item of confirmTargets) confirmedDeletes.add(item);
    }

    const dependencyTargets = this.pendingDependencyTargets(msg);
    const allowedSet = new Set([...initialTargets, ...dependencyTargets]);
    this.applyingGroup = true;
    const attempted = new Set();
    try {
      const { groupId } = await this.adapter.runGroup(`묶음 적용`, async () => {
        for (let guard = 0; guard < 200; guard++) {
          const next = this.applicableProposals(msg).find(item => allowedSet.has(item) && !attempted.has(item));
          if (!next) break;
          attempted.add(next);
          await this.applyProposalItem(next, {
            skipDeleteConfirm: confirmedDeletes.has(next),
            advanceGroupBindings: true,
            fromGroup: true,
          });
        }
      });
      const appliedCount = [...attempted].filter(item => item.applied).length;
      const undoableCount = [...attempted].filter(item => item.applied && item.undoId).length;
      const failedCount = [...attempted].filter(item => !item.applied && !item.sent).length;
      const newlyAvailable = this.applicableProposals(msg).filter(item => !attempted.has(item)).length;
      const hasGroupUndo = undoableCount > 0 || this._hasLiveUndoGroup(groupId);
      if (appliedCount > 0) {
        if (hasGroupUndo) msg.groupId = groupId;
        await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
        const parts = [`${appliedCount}건 적용`];
        if (hasGroupUndo) parts.push('"묶음 되돌리기" 가능');
        else parts.push('자동 되돌리기 불가 항목만 적용됨');
        if (newlyAvailable > 0) parts.push(`추가 검토 가능 ${newlyAvailable}건`);
        if (failedCount > 0) parts.push(`실패 ${failedCount}건`);
        this.showToast(parts.join(' · '));
      } else {
        this.showToast('적용된 제안이 없습니다. 각 카드의 오류 또는 확인 체크를 확인해 주세요.');
      }
    } finally {
      this.applyingGroup = false;
    }
    this.render();
  }

  /**
   * In-panel confirmation popup. Host dialogs can open behind the plugin's fullscreen frame and
   * native confirm() is unreliable in app shells, so the question is asked inside the panel.
   * Resolves true only when the confirm button is pressed.
   */
  askConfirm({ title, message, detail = '', confirmLabel = '확인', tone = 'danger' }) {
    this._closeConfirm(false);
    const prev = this.doc?.activeElement || null;
    this._confirmPrevFocus = prev;
    this._confirmPrevFocusMeta = prev?.tagName
      ? {
          tagName: String(prev.tagName).toUpperCase(),
          className: String(prev.className || ''),
          ariaLabel: String(prev.getAttribute?.('aria-label') ?? ''),
          textContent: String(prev.textContent || ''),
        }
      : null;
    return new Promise(resolve => {
      let onKeyDown = null;
      if (typeof this.doc.addEventListener === 'function') {
        onKeyDown = (e) => {
          if (e?.key === 'Escape') {
            e.preventDefault?.();
            e.stopPropagation?.();
            this._closeConfirm(false);
          }
        };
        this.doc.addEventListener('keydown', onKeyDown);
      }
      this.confirmDialog = { title, message, detail, confirmLabel, tone, resolve, onKeyDown };
      this.render();
      if (tone === 'danger') {
        try { this.doc.querySelector('.rh-modal-cancel')?.focus?.(); } catch {}
      }
    });
  }

  _isElementConnected(el) {
    if (!el || typeof el.focus !== 'function') return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    const root = this.doc?.body;
    if (!root) return false;
    if (typeof root.contains === 'function') {
      try { return Boolean(root.contains(el)); } catch {}
    }
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === el) return true;
      const kids = node?.children;
      if (Array.isArray(kids)) {
        for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
      }
    }
    return false;
  }

  _findUniqueFocusMatch(meta) {
    const root = this.doc?.body;
    if (!root || !meta?.tagName) return null;
    if (!meta.ariaLabel && !meta.className && !meta.textContent) return null;
    const matches = [];
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node && typeof node.focus === 'function' && String(node.tagName || '').toUpperCase() === meta.tagName) {
        const isMatch = meta.ariaLabel
          ? String(node.getAttribute?.('aria-label') ?? '') === meta.ariaLabel
          : (String(node.className || '') === meta.className && String(node.textContent || '') === meta.textContent);
        if (isMatch) {
          matches.push(node);
          if (matches.length > 1) return null;
        }
      }
      const kids = node?.children;
      if (Array.isArray(kids)) {
        for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }

  _closeConfirm(result, { render = true } = {}) {
    const dialog = this.confirmDialog;
    if (!dialog) return;
    this.confirmDialog = null;
    if (dialog.onKeyDown && typeof this.doc.removeEventListener === 'function') {
      this.doc.removeEventListener('keydown', dialog.onKeyDown);
    }
    const prevFocus = this._confirmPrevFocus;
    const prevMeta = this._confirmPrevFocusMeta;
    this._confirmPrevFocus = null;
    this._confirmPrevFocusMeta = null;
    if (render) this.render();
    const target = this._isElementConnected(prevFocus)
      ? prevFocus
      : (prevMeta ? this._findUniqueFocusMatch(prevMeta) : null);
    if (target) {
      try { target.focus(); } catch {}
    }
    dialog.resolve(Boolean(result));
  }

  _quoteLabel(label) {
    const text = String(label || '').trim();
    if (!text) return '이';
    return `"${text.length > 60 ? `${text.slice(0, 60)}…` : text}"`;
  }

  renderConfirmDialog() {
    const doc = this.doc;
    const dialog = this.confirmDialog;
    return h(doc, 'div', {
      class: 'rh-modal-backdrop',
      onclick: (e) => { e.stopPropagation(); this._closeConfirm(false); },
    },
      h(doc, 'div', { class: 'rh-modal', role: 'alertdialog', onclick: (e) => e.stopPropagation() },
        h(doc, 'div', { class: 'rh-modal-title' }, dialog.title),
        h(doc, 'div', { class: 'rh-modal-message' }, dialog.message),
        dialog.detail && h(doc, 'div', { class: 'rh-modal-detail' }, dialog.detail),
        h(doc, 'div', { class: 'rh-modal-actions' },
          h(doc, 'button', { class: 'rh-btn rh-modal-cancel', onclick: () => this._closeConfirm(false) }, '취소'),
          h(doc, 'button', {
            class: `rh-btn ${dialog.tone === 'ok' ? 'ok' : 'danger'} rh-modal-confirm`,
            onclick: () => this._closeConfirm(true),
          }, dialog.confirmLabel)
        )
      )
    );
  }

  /** Global undo (header button): reverts the most recent change or group after confirmation. */
  async undoLatest() {
    if (this.applyingGroup || this.adapter.undoUnitCount() === 0) return;
    const confirmed = await this.askConfirm({
      title: '변경을 되돌릴까요?',
      message: `가장 최근 변경을 되돌립니다: ${this.adapter.peekUndoLabel()}`,
      detail: '적용 전 상태로 돌아갑니다. 적용 이후 직접 고친 부분은 덮어쓰지 않습니다.',
      confirmLabel: '예, 되돌립니다',
    });
    if (!confirmed || this.applyingGroup || this.adapter.undoUnitCount() === 0) return;
    try {
      const res = await this.adapter.undo();
      const revertedModuleItems = this._collectRevertedModuleItems(res);
      this.syncAppliedCards(res);
      if (revertedModuleItems.length > 0) this._recordRevertedModuleMutations(revertedModuleItems);
      await this.refreshContextSnapshot();
      if (revertedModuleItems.length > 0) await this._syncRevertedModuleItems(revertedModuleItems);
      this.syncActiveConversationToStore({ touchTimestamp: false });
      this.showToast(this.describeUndoResult(res));
    } catch (err) {
      this.syncAppliedCards({ conflict: err?.code === 'UNDO_CONFLICT', conflictedIds: err?.conflictedIds });
      this.showToast(err.message);
    }
    this.render();
  }

  async undoProposalGroup(msg) {
    if (!msg.groupId || this.applyingGroup) return;
    const count = this.adapter.undoStack.filter(r => r.groupId === msg.groupId).length;
    if (count === 0) {
      msg.groupId = null;
      this.render();
      return;
    }
    const confirmed = await this.askConfirm({
      title: '묶음 변경을 되돌릴까요?',
      message: `이 답변에서 적용한 변경 ${count}건을 한꺼번에 되돌립니다.`,
      detail: '적용 전 상태로 돌아갑니다. 적용 이후 직접 고친 부분은 덮어쓰지 않습니다.',
      confirmLabel: '예, 되돌립니다',
    });
    if (!confirmed || !msg.groupId || this.applyingGroup) return;
    try {
      const res = await this.adapter.undoGroup(msg.groupId);
      const revertedModuleItems = this._collectRevertedModuleItems(res);
      this.syncAppliedCards(res);
      if (revertedModuleItems.length > 0) this._recordRevertedModuleMutations(revertedModuleItems);
      await this.refreshContextSnapshot();
      if (revertedModuleItems.length > 0) await this._syncRevertedModuleItems(revertedModuleItems);
      this.syncActiveConversationToStore({ touchTimestamp: false });
      this.showToast(this.describeUndoResult(res));
    } catch (err) {
      this.syncAppliedCards({ conflict: err?.code === 'UNDO_CONFLICT', conflictedIds: err?.conflictedIds });
      this.showToast(`되돌리기 실패: ${err.message}`);
    }
    this.render();
  }

  _streamThrottleMs(len) {
    if (len > 40000) return 250;
    if (len > 12000) return 120;
    return 45;
  }

  /** Re-renders only the streaming reply's body; the composer and pickers stay as they are. */
  updateStreamingBody(msg) {
    const slot = this._streamingBody;
    if (!slot || slot.msg !== msg || !slot.el) return false;
    try {
      const text = String(msg.content ?? '');
      if (msg.streaming && text.length > 25000) {
        const existingPre = slot.el.firstChild;
        if (existingPre && existingPre.className === 'rh-stream-pre') {
          existingPre.textContent = text;
        } else {
          slot.el.textContent = '';
          slot.el.appendChild(h(this.doc, 'pre', { class: 'rh-stream-pre' }, text));
        }
        return true;
      }
      slot.el.textContent = '';
      renderMarkdown(this.doc, slot.el, text, { onCopy: (codeText) => this.copyText(codeText) });
      return true;
    } catch {
      return false;
    }
  }

  async loadPresetState() {
    if (!this.api.pluginStorage?.getItem) return;
    try {
      const raw = await this.api.pluginStorage.getItem(PRESET_STORAGE_KEY);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        this.presetState = validatePresetState(parsed);
      }
    } catch {
      this.presetState = newPresetState();
    }
  }

  async savePresetState() {
    this.presetState = validatePresetState(this.presetState);
    if (!this.api.pluginStorage?.setItem) return true;
    try {
      await this.api.pluginStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(this.presetState));
      return true;
    } catch (err) {
      this._reportStorageSaveError('프리셋', err);
      return false;
    }
  }

  getEffectiveContext() {
    if (this.manualTarget) return this.manualTarget;
    if (this.detectedContext) return this.detectedContext;
    return {
      screen: 'unknown',
      targetKind: 'general',
      fieldKey: null,
      loreIndex: null,
      loreScope: null,
      freeTalk: true,
      labelText: '자유대화',
      screenHint: '',
      warnings: [],
    };
  }

  async _ensureDuskInteropHost() {
    if (this._destroyed) return null;
    if (this._duskInteropHost) return this._duskInteropHost;
    if (this._duskInteropHostPromise) return this._duskInteropHostPromise;
    this._duskInteropHostPromise = (async () => {
      try {
        const manifest = await this.adapter.refreshDuskCapability();
        const bootstrap = !manifest?.present && isRisuNestIpcActive(this.api);
        if (this._destroyed || (!manifest?.available && !bootstrap)) return null;
        const host = await startRisuHelperInteropHost(this.api, {
          version: VERSION,
          doc: this.doc,
          fields: [
            { key: 'modelMode', label: '모델 모드', type: 'select', options: ['model', 'submodel', 'otherAx'], default: 'model' },
            { key: 'discoveryModelMode', label: '2-Tier 탐색 모델', type: 'select', options: ['same', 'submodel', 'otherAx'], default: 'same' },
            { key: 'showFloatingChip', label: '플로팅 버튼 표시', type: 'toggle', default: true },
            { key: 'chipEdgeSnap', label: '플로팅 버튼 오른쪽 벽 붙이기', type: 'toggle', default: false },
          ],
          getValues: () => ({
            modelMode: this.settings.modelMode,
            discoveryModelMode: this.settings.discoveryModelMode || 'same',
            showFloatingChip: Boolean(this.settings.showFloatingChip),
            chipEdgeSnap: Boolean(this.settings.floatingChipPos?.edge === 'right'),
          }),
          apply: async (values) => {
            this._applyingDuskPatch = true;
            try {
              if (values.modelMode === 'model' || values.modelMode === 'submodel' || values.modelMode === 'otherAx') {
                this.settings.modelMode = values.modelMode;
              }
              if (values.discoveryModelMode === 'same' || values.discoveryModelMode === 'submodel' || values.discoveryModelMode === 'otherAx') {
                this.settings.discoveryModelMode = values.discoveryModelMode;
              }
              if (typeof values.showFloatingChip === 'boolean' && values.showFloatingChip !== Boolean(this.settings.showFloatingChip)) {
                this.settings.showFloatingChip = values.showFloatingChip;
                if (typeof this.tracker?.setChipVisible === 'function') {
                  await this.tracker.setChipVisible(values.showFloatingChip);
                } else if (this.tracker) {
                  this.tracker.showFloatingChip = values.showFloatingChip;
                }
              }
              if (typeof values.chipEdgeSnap === 'boolean') {
                const curEdgeSnap = Boolean(this.settings.floatingChipPos?.edge === 'right');
                if (values.chipEdgeSnap !== curEdgeSnap) {
                  this.settings.floatingChipPos = values.chipEdgeSnap ? { edge: 'right', top: null } : null;
                  if (typeof this.tracker?.setChipPosition === 'function') {
                    await this.tracker.setChipPosition(this.settings.floatingChipPos);
                  }
                }
              }
              await this.saveSettings();
              if (this.isOpen) this.render();
            } finally {
              this._applyingDuskPatch = false;
            }
          },
          actions: [
            {
              key: 'open',
              label: 'RisuHelper 열기',
              description: 'RisuHelper 어시스턴트 패널을 엽니다 (PC: 오른쪽 도킹)',
              run: async () => {
                await this.open();
                return { opened: true, version: VERSION };
              },
            },
            {
              key: 'quick_ask',
              label: 'RisuHelper 빠른 질문 위젯',
              description: 'RisuAI 화면을 흐리지 않는 이동형 빠른 AI 질문 위젯을 엽니다',
              run: async () => {
                await this.openQuickAsk();
                return { opened: true, quickAsk: true, version: VERSION };
              },
            },
          ],
        });
        if (this._destroyed) {
          try { host?.stop?.(); } catch {}
          return null;
        }
        this._duskInteropHost = host;
        return host;
      } finally {
        this._duskInteropHostPromise = null;
      }
    })();
    return this._duskInteropHostPromise;
  }

  _stopDuskInteropHost() {
    try { this._duskInteropHost?.stop?.(); } catch {}
    this._duskInteropHost = null;
  }

  async _reconnectDusk() {
    const ipc = isRisuNestIpcActive(this.api);
    const manifest = await this.adapter.refreshDuskCapability({
      forceProbe: true, verifyLiveness: true, allowUnverifiedPing: ipc,
    });
    if (ipc && manifest?.available && this._duskInteropHost) {
      await this._duskInteropHost.refresh().catch(() => {});
    }
    return manifest;
  }

  _bindQuickAskKeys() {
    this._unbindQuickAskKeys();
    if (typeof this.doc.addEventListener !== 'function') return;
    this._quickAskKeyHandler = (e) => {
      if (!this.quickAskOpen || !this.isOpen) return;
      if (this.confirmDialog || this.lightboxImage) return;
      if (e?.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        if (this._acState?.open) {
          this._closeAutocomplete({ syncSize: true });
          return;
        }
        this.close();
      }
    };
    this.doc.addEventListener('keydown', this._quickAskKeyHandler);
  }

  _unbindQuickAskKeys() {
    if (this._quickAskKeyHandler && typeof this.doc.removeEventListener === 'function') {
      this.doc.removeEventListener('keydown', this._quickAskKeyHandler);
    }
    this._quickAskKeyHandler = null;
  }

  _bindMainEscapeKey() {
    this._unbindMainEscapeKey();
    if (typeof this.doc.addEventListener !== 'function') return;
    this._mainEscapeHandler = (e) => {
      if (!this.isOpen || this.quickAskOpen) return;
      if (e?.key !== 'Escape') return;
      if (this.confirmDialog || this.lightboxImage) return;
      if (this._acState?.open) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this._closeAutocomplete({ surface: 'main', syncSize: false });
        return;
      }
      if (this.editingTitle) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.editingTitle = false;
        this._editingTitleDraft = null;
        this.render();
        this._flushDeferredFocusRender();
        return;
      }
      if (this.editingListTitleId) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.editingListTitleId = null;
        this._editingListTitleDraft = null;
        this.render();
        this._flushDeferredFocusRender();
        return;
      }
      if (this.editingSummary) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.editingSummary = false;
        this._editingSummaryDraft = null;
        this.render();
        this._flushDeferredFocusRender();
        return;
      }
      if (this.editingLastUser) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.cancelEditLastUserMessage();
        return;
      }
      if (
        this.menuOpen ||
        this.settingsOpen ||
        this.conversationsPanelOpen ||
        this.presetPanelOpen ||
        this.extensionsPanelOpen
      ) {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.menuOpen = false;
        this.settingsOpen = false;
        this.conversationsPanelOpen = false;
        this.editingListTitleId = null;
        this._editingListTitleDraft = null;
        this.presetPanelOpen = false;
        this.extensionsPanelOpen = false;
        this.render();
        this._flushDeferredFocusRender();
      }
    };
    this.doc.addEventListener('keydown', this._mainEscapeHandler);
  }

  _unbindMainEscapeKey() {
    if (this._mainEscapeHandler && typeof this.doc.removeEventListener === 'function') {
      this.doc.removeEventListener('keydown', this._mainEscapeHandler);
    }
    this._mainEscapeHandler = null;
  }

  _focusQuickAskInput() {
    try {
      const input = this.doc.querySelector('.rh-quick-input');
      if (input && typeof input.focus === 'function') input.focus();
    } catch {}
  }

  _computeDesiredQuickAskHeight() {
    const sessionMsgs = (this.quickAskTurnIndex !== null && this.quickAskTurnIndex < this.messages.length)
      ? this.messages.slice(this.quickAskTurnIndex)
      : [];
    const hasResults = sessionMsgs.length > 0;
    const hasProposals = sessionMsgs.some(m => (m.proposals || []).length > 0);
    const hasSuggestions = !hasResults && getQuickPromptsForContext(this.getEffectiveContext()).length > 0;

    let desired;
    if (hasResults) {
      desired = hasProposals ? 440 : 360;
      try {
        const card = this.doc.querySelector('.rh-quick-card');
        const results = this.doc.querySelector('.rh-quick-results');
        if (card && results && Number.isFinite(results.scrollHeight) && results.scrollHeight > 0) {
          const measured = 96 + results.scrollHeight + 18;
          desired = Math.max(220, Math.min(480, measured));
        }
      } catch {}
    } else {
      desired = hasSuggestions ? 168 : 108;
      try {
        const card = this.doc.querySelector('.rh-quick-card');
        if (card && Number.isFinite(card.scrollHeight) && card.scrollHeight >= 80 && card.scrollHeight <= 240) {
          desired = card.scrollHeight + 4;
        }
      } catch {}
    }
    if (this._acState?.open && this._acState.surface === 'quick') {
      desired = Math.max(desired, 310);
    }
    if (this.confirmDialog) {
      desired = Math.max(desired, 280);
    }
    return Math.round(desired);
  }

  _syncQuickAskFrameSize() {
    if (!this.quickAskOpen || !this.isQuickFloating) return;
    const targetH = this._computeDesiredQuickAskHeight();
    this.tracker.resizeFloatingWidget(targetH).catch(() => {});
  }

  _startQuickWidgetDrag(e) {
    if (!this.quickAskOpen) return;
    if (e?.button === 1 || e?.button === 2) return;
    if (this._quickDrag?.active) return;

    const src = e?.touches?.[0] ?? e?.changedTouches?.[0] ?? e;
    const clientX = Number(src?.clientX);
    const clientY = Number(src?.clientY);
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;

    const startScreenX = Number.isFinite(src?.screenX) ? Number(src.screenX) : null;
    const startScreenY = Number.isFinite(src?.screenY) ? Number(src.screenY) : null;

    const win = this.doc.defaultView;
    const card = this.doc.querySelector('.rh-quick-card');
    let originLeft = 16;
    let originTop = 16;
    let width = 500;
    let height = 172;
    let viewW = Number(win?.innerWidth) > 0 ? win.innerWidth : 1024;
    let viewH = Number(win?.innerHeight) > 0 ? win.innerHeight : 768;

    if (this.isQuickFloating && this.tracker._floatingRect) {
      originLeft = this.tracker._floatingRect.left;
      originTop = this.tracker._floatingRect.top;
      width = this.tracker._floatingRect.width;
      height = this.tracker._floatingRect.height;
      viewW = this.tracker._floatingRect.viewW || viewW;
      viewH = this.tracker._floatingRect.viewH || viewH;
    } else {
      const cardRect = typeof card?.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : null;
      const fallback = clampQuickWidgetRect({
        pos: this.settings.quickAskPos,
        width: cardRect?.width > 0 ? cardRect.width : null,
        height: cardRect?.height > 0 ? cardRect.height : this._computeDesiredQuickAskHeight(),
        viewW,
        viewH,
      });
      originLeft = Number.isFinite(cardRect?.left) && cardRect.width > 0 ? Math.round(cardRect.left) : fallback.left;
      originTop = Number.isFinite(cardRect?.top) && cardRect.height > 0 ? Math.round(cardRect.top) : fallback.top;
      width = fallback.width;
      height = fallback.height;
    }

    try {
      if (e?.pointerId !== undefined && typeof e?.currentTarget?.setPointerCapture === 'function') {
        e.currentTarget.setPointerCapture(e.pointerId);
      }
    } catch {}
    if (card) toggleElementClass(card, 'dragging', true);

    const drag = {
      active: true,
      moved: false,
      originLeft,
      originTop,
      lastLeft: originLeft,
      lastTop: originTop,
      width,
      height,
      viewW,
      viewH,
      startClientX: clientX,
      startClientY: clientY,
      startScreenX,
      startScreenY,
      startHostX: originLeft + clientX,
      startHostY: originTop + clientY,
      listeners: [],
    };
    this._quickDrag = drag;

    const applyMove = (nextLeft, nextTop) => {
      if (Math.hypot(nextLeft - drag.originLeft, nextTop - drag.originTop) < 3 && !drag.moved) return;
      drag.moved = true;
      if (this.isQuickFloating) {
        const clamped = this.tracker.queueFloatingWidgetRect({ left: nextLeft, top: nextTop });
        if (clamped) {
          drag.lastLeft = clamped.left;
          drag.lastTop = clamped.top;
        }
      } else {
        const clamped = clampQuickWidgetRect({
          pos: { left: nextLeft, top: nextTop },
          width: drag.width,
          height: drag.height,
          viewW: drag.viewW,
          viewH: drag.viewH,
        });
        drag.lastLeft = clamped.left;
        drag.lastTop = clamped.top;
        const curCard = this.doc.querySelector('.rh-quick-card');
        if (curCard) {
          toggleElementClass(curCard, 'positioned', true);
          curCard.style.left = `${clamped.left}px`;
          curCard.style.top = `${clamped.top}px`;
        }
      }
    };

    const onLocalMove = (ev) => {
      if (!drag.active || this._quickDrag !== drag) return;
      if ((ev?.type === 'mousemove' || ev?.type === 'pointermove') && typeof ev?.buttons === 'number' && ev.buttons === 0) {
        this._endQuickWidgetDrag({ commit: true });
        return;
      }
      const s = ev?.touches?.[0] ?? ev?.changedTouches?.[0] ?? ev;
      let dx;
      let dy;
      if (
        this.isQuickFloating &&
        drag.startScreenX !== null &&
        drag.startScreenY !== null &&
        Number.isFinite(s?.screenX) &&
        Number.isFinite(s?.screenY)
      ) {
        dx = Number(s.screenX) - drag.startScreenX;
        dy = Number(s.screenY) - drag.startScreenY;
      } else {
        const cx = Number(s?.clientX);
        const cy = Number(s?.clientY);
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
        dx = cx - drag.startClientX;
        dy = cy - drag.startClientY;
      }
      applyMove(drag.originLeft + dx, drag.originTop + dy);
    };

    const onLocalEnd = () => {
      if (!drag.active || this._quickDrag !== drag) return;
      this._endQuickWidgetDrag({ commit: true });
    };

    const target = win && typeof win.addEventListener === 'function' ? win : this.doc;
    if (typeof target?.addEventListener === 'function') {
      for (const evt of ['pointermove', 'touchmove', 'mousemove']) {
        target.addEventListener(evt, onLocalMove);
        drag.listeners.push({ target, evt, fn: onLocalMove });
      }
      for (const evt of ['pointerup', 'touchend', 'mouseup', 'pointercancel', 'touchcancel']) {
        target.addEventListener(evt, onLocalEnd);
        drag.listeners.push({ target, evt, fn: onLocalEnd });
      }
    }

    if (this.isQuickFloating && typeof this.tracker?.setExternalWidgetDrag === 'function') {
      this.tracker.setExternalWidgetDrag({
        onHostMove: (ev, moveEvt) => {
          if (!drag.active || this._quickDrag !== drag) return;
          if ((moveEvt === 'mousemove' || moveEvt === 'pointermove') && typeof ev?.buttons === 'number' && ev.buttons === 0) {
            this._endQuickWidgetDrag({ commit: true });
            return;
          }
          const s = ev?.touches?.[0] ?? ev?.changedTouches?.[0] ?? ev;
          const hx = Number(s?.clientX);
          const hy = Number(s?.clientY);
          if (!Number.isFinite(hx) || !Number.isFinite(hy)) return;
          applyMove(drag.originLeft + (hx - drag.startHostX), drag.originTop + (hy - drag.startHostY));
        },
        onHostEnd: () => {
          if (!drag.active || this._quickDrag !== drag) return;
          this._endQuickWidgetDrag({ commit: true });
        },
      });
    }
  }

  async _endQuickWidgetDrag({ commit = true } = {}) {
    const drag = this._quickDrag;
    if (!drag) return;
    drag.active = false;
    this._quickDrag = null;
    for (const { target, evt, fn } of drag.listeners || []) {
      try { target?.removeEventListener?.(evt, fn); } catch {}
    }
    if (typeof this.tracker?.setExternalWidgetDrag === 'function') {
      this.tracker.setExternalWidgetDrag(null);
    }
    const card = this.doc.querySelector('.rh-quick-card');
    if (card) toggleElementClass(card, 'dragging', false);

    if (commit && drag.moved) {
      let finalPos = { left: Math.round(drag.lastLeft), top: Math.round(drag.lastTop) };
      if (this.isQuickFloating) {
        const committed = await this.tracker.commitFloatingWidgetRect(finalPos);
        if (committed) finalPos = { left: committed.left, top: committed.top };
      }
      this.settings.quickAskPos = normalizeQuickWidgetPos(finalPos);
      await this.saveSettings();
    }
  }

  async openQuickAsk() {
    if (!this.quickAskOpen) {
      const curMainVal = String(this.doc.querySelector('.rh-composer-input')?.value ?? '');
      if (curMainVal && !this._pendingMainComposerDraft) {
        this._pendingMainComposerDraft = curMainVal;
      }
    }
    await this._endQuickWidgetDrag({ commit: false });
    if (this.isDocked) {
      await this.tracker.releaseDock({ restoreChip: true });
      this.isDocked = false;
    }
    this.isOpen = true;
    this.quickAskOpen = true;
    this.quickAskTurnIndex = (this.busy && this.messages.length >= 2)
      ? Math.max(0, this.messages.length - 2)
      : null;
    this.menuOpen = false;
    this.settingsOpen = false;
    this.presetPanelOpen = false;
    this.conversationsPanelOpen = false;
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    this.extensionsPanelOpen = false;
    await this.syncHostTheme();
    await this._ensureDuskInteropHost().catch(() => {});
    if (!this.tracker.enabled) {
      await this.tracker.start().catch(() => false);
    }
    const beforeVisible = await this.tracker.snapshotVisibleIframes();
    if (typeof this.api.showContainer === 'function') {
      await this.api.showContainer('fullscreen');
    }
    const initHeight = this._computeDesiredQuickAskHeight();
    const floatRes = await this.tracker.applyFloatingWidget({
      pos: this.settings.quickAskPos,
      height: initHeight,
      beforeVisibleIndices: beforeVisible,
      localWin: this.doc.defaultView,
    });
    this.isQuickFloating = Boolean(floatRes.ok);
    this.isPcViewport = Boolean(floatRes.ok && floatRes.rect?.viewW >= MIN_DOCK_VIEWPORT_PX);
    this.syncPanelMode();
    if (this.tracker.enabled) {
      await this.tracker.onPanelOpen(this.isQuickFloating ? 'docked' : 'overlay');
    }
    this._lastLiveFocusSig = this._focusSignature(this.detectedContext);
    this._bindQuickAskKeys();
    await this.refreshContextSnapshot({ forceChatList: true });
    this.render();
    this._focusQuickAskInput();
  }

  async switchQuickAskToMain() {
    const liveQuickDraft = String(this.doc.querySelector('.rh-quick-input')?.value ?? this.quickAskInput ?? '');
    if (liveQuickDraft.trim()) {
      this._pendingMainComposerDraft = liveQuickDraft;
    }
    await this._endQuickWidgetDrag({ commit: false });
    this._unbindQuickAskKeys();
    if (this.isQuickFloating) {
      await this.tracker.releaseFloatingWidget();
      this.isQuickFloating = false;
    }
    this.quickAskOpen = false;
    this.quickAskInput = '';
    this.quickAskTurnIndex = null;
    await this.open();
  }

  async submitQuickAsk(rawText, { preserveDraft = false } = {}) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed || this.busy) return;
    if (trimmed.length > MAX_USER_INPUT_CHARS) {
      this.showToast(`한 요청은 최대 ${MAX_USER_INPUT_CHARS.toLocaleString()}자까지 전송할 수 있습니다 (현재 ${trimmed.length.toLocaleString()}자).`);
      return;
    }
    if (this.quickAskTurnIndex === null || this.quickAskTurnIndex > this.messages.length) {
      this.quickAskTurnIndex = this.messages.length;
    }
    if (!preserveDraft) {
      this.quickAskInput = '';
      const inputEl = this.doc.querySelector('.rh-quick-input');
      if (inputEl) inputEl.value = '';
    }
    await this.sendMessage(trimmed, { skipPendingAttachments: true, skipFetchLog: true });
  }

  async open() {
    await this._endQuickWidgetDrag({ commit: false });
    this._unbindQuickAskKeys();
    if (this.isQuickFloating) {
      await this.tracker.releaseFloatingWidget();
      this.isQuickFloating = false;
    }
    this.quickAskOpen = false;
    this.quickAskInput = '';
    this.quickAskTurnIndex = null;
    this.isOpen = true;
    this._bindMainEscapeKey();
    await this.syncHostTheme();
    await this._ensureDuskInteropHost().catch(() => {});
    // Non-blocking silent liveness verification when Dusk was previously authorized (never prompts user)
    if (this.adapter.getDuskManifest()?.authorized && !this._destroyed) {
      this.adapter.refreshDuskCapability({ verifyLiveness: true }).then((m) => {
        if (this._destroyed) return;
        if (!m?.available) {
          this._stopDuskInteropHost();
          if (this.isOpen && this.menuOpen) this.render();
        }
      }).catch(() => {});
    }
    if (!this.tracker.enabled) {
      await this.tracker.start().catch(() => false);
    }
    let isPcViewport = false;
    if (this.tracker.enabled) {
      try {
        const view = await this.tracker.getHostViewportSize();
        isPcViewport = Boolean(view && view.width >= MIN_DOCK_VIEWPORT_PX);
      } catch {}
      this.isPcViewport = isPcViewport;
      // Opening the panel confirms a field that just lost the cursor to this very click;
      // with nothing selected it refreshes the free-talk screen hint.
      await this.tracker.onPanelOpen(isPcViewport ? 'docked' : 'overlay');
    } else {
      this.isPcViewport = false;
    }
    this._lastLiveFocusSig = this._focusSignature(this.detectedContext);

    if (isPcViewport) {
      const beforeVisible = await this.tracker.snapshotVisibleIframes();
      if (typeof this.api.showContainer === 'function') {
        await this.api.showContainer('fullscreen');
      }
      const dockRes = await this.tracker.applyDock({
        width: this.settings.dockWidth,
        pushLayout: this.settings.dockPushLayout,
        beforeVisibleIndices: beforeVisible,
        localWin: this.doc.defaultView,
      });
      this.isDocked = Boolean(dockRes.ok);
      this.syncPanelMode();
    } else {
      if (this.isDocked) {
        await this.tracker.releaseDock({ restoreChip: false });
        this.isDocked = false;
      }
      this.syncPanelMode();
      if (typeof this.api.showContainer === 'function') {
        await this.api.showContainer('fullscreen');
      }
    }

    await this.refreshContextSnapshot({ forceChatList: true });
    this.render();
  }

  /** Tells the tracker whether the host is covered (overlay), usable beside us (docked) or alone. */
  syncPanelMode() {
    if (!this.tracker) return;
    this.tracker.panelMode = !this.isOpen
      ? 'closed'
      : ((this.isDocked || this.isQuickFloating) ? 'docked' : 'overlay');
  }

  async close() {
    await this._endQuickWidgetDrag({ commit: false });
    this._closeAutocomplete({ syncSize: false });
    this._unbindQuickAskKeys();
    this._closeConfirm(false, { render: false });
    this.closeImageLightbox({ render: false });
    this.attachedFetchLog = null;
    this.quickAskOpen = false;
    this.quickAskInput = '';
    this.quickAskTurnIndex = null;
    this.menuOpen = false;
    this.settingsOpen = false;
    this.presetPanelOpen = false;
    this.extensionsPanelOpen = false;
    this.conversationsPanelOpen = false;
    this.editingTitle = false;
    this._editingTitleDraft = null;
    this.editingListTitleId = null;
    this._editingListTitleDraft = null;
    this.editingSummary = false;
    this._editingSummaryDraft = null;
    this._unbindMainEscapeKey();
    this.isOpen = false;
    this.tracker.onPanelClose();
    if (this.isQuickFloating) {
      await this.tracker.releaseFloatingWidget();
      this.isQuickFloating = false;
      this.syncPanelMode();
    }
    if (this.isDocked) {
      await this.tracker.releaseDock({ restoreChip: true });
      this.isDocked = false;
      this.syncPanelMode();
    }
    if (typeof this.api.hideContainer === 'function') {
      await this.api.hideContainer();
    }
  }

  async _applyLiveDockSettings() {
    if (!this.isOpen || !this.isDocked) return;
    await this.tracker.applyDock({
      width: this.settings.dockWidth,
      pushLayout: this.settings.dockPushLayout,
      localWin: this.doc.defaultView,
    });
  }

  async refreshContextSnapshot({ forceChatList = false, expectedLiveSeq = null } = {}) {
    const seq = expectedLiveSeq ?? ++this._liveRefreshSeq;
    const ctx = this.getEffectiveContext();
    let nextSnapshot;
    try {
      nextSnapshot = await this.adapter.readTargetSnapshot(ctx);
    } catch (err) {
      nextSnapshot = { ok: false, reason: err.message, content: '' };
    }
    if (seq !== this._liveRefreshSeq) return false;
    this.activeSnapshot = nextSnapshot;
    const nextHint = await this._readModuleHintSnapshot(ctx);
    if (seq !== this._liveRefreshSeq) return false;
    this.moduleHintSnapshot = nextHint;
    this._syncOpenModuleEditorBinding();
    this._mentionCatalogAt = 0;
    await this.refreshChatList({ force: forceChatList });
    return seq === this._liveRefreshSeq;
  }

  /** Reloads the active character's chat list and drops a reference chat that no longer exists. */
  async refreshChatList({ force = false } = {}) {
    // The host hands over the whole character for this, so focus-driven refreshes are throttled.
    const now = Date.now();
    if (!force && this._chatListAt && now - this._chatListAt < 2000) return;
    this._chatListAt = now;
    try {
      const listed = await this.adapter.listActiveChats();
      const rawChats = Array.isArray(listed.char?.chats) ? listed.char.chats : [];
      this.chatList = listed.chats.map(c => {
        const raw = rawChats[c.index];
        const fp = !c.id && raw && !raw._placeholder && !isColdStoredChat(raw)
          ? buildChatFingerprint(raw, c.index)
          : null;
        return fp ? { ...c, fingerprint: fp } : c;
      });
      this._chatListCharKey = listed.char ? `${listed.charIndex}:${listed.char.chaId || listed.char.name || ''}` : null;
    } catch {
      this.chatList = [];
      this._chatListCharKey = null;
    }
    const ref = this.referenceChat;
    if (!ref) return;
    let entry = ref.charKey === this._chatListCharKey ? this.chatList[ref.index] : null;
    if (entry && (ref.id ? entry.id !== ref.id : entry.name !== ref.name)) {
      entry = ref.id ? this.chatList.find(c => c.id === ref.id) || null : null;
    }
    if (!entry || entry.current) {
      this.referenceChat = null;
      this.referenceInfo = null;
    } else if (entry.index !== ref.index) {
      this.referenceChat = { ...ref, index: entry.index, name: entry.name, ...(entry.fingerprint ? { fingerprint: entry.fingerprint } : {}) };
      this.referenceInfo = null;
    }
  }

  /** Attaches another chat of this character as reference material (null clears it). */
  setReferenceChat(index) {
    const entry = Number.isInteger(index) ? this.chatList[index] : null;
    this.referenceInfo = null;
    this.referenceChat = entry && !entry.current
      ? {
          index: entry.index,
          id: entry.id,
          name: entry.name,
          charKey: this._chatListCharKey,
          ...(entry.fingerprint ? { fingerprint: entry.fingerprint } : {}),
        }
      : null;
  }

  /**
   * Explicitly reads and attaches the newest sanitized LLM fetch log (1-shot).
   * Must ONLY be triggered by user click — never called automatically.
   */
  async attachLatestFetchLog() {
    const res = await this.adapter.readLatestFetchLog({ index: 0 });
    if (!res.ok) {
      this.showToast(res.reason || '최근 요청 로그를 불러오지 못했습니다.');
      return false;
    }
    this.attachedFetchLog = res.log;
    this.menuOpen = false;
    this.render();
    this.showToast(`🔍 최근 요청 로그(HTTP ${res.log.status ?? '?'})를 첨부했습니다. 다음 1회 전송 후 자동 해제됩니다.`);
    return true;
  }

  /**
   * In free talk the expanded item of an open module editor is not a target, but the stale
   * tempModule warning still has to work: read what the DB holds for that item so it can be
   * compared with what the editor shows.
   */
  async _readModuleHintSnapshot(ctx) {
    const useDetectedHints = Boolean(
      (ctx?.freeTalk || this.manualTarget) &&
      this.detectedContext?.screen === 'module' &&
      this.detectedContext.moduleDomHints
    );
    const hints = (ctx?.freeTalk && ctx.moduleDomHints)
      ? ctx.moduleDomHints
      : (useDetectedHints ? this.detectedContext.moduleDomHints : null);
    if (!hints) return null;
    const openIdx = Number.isInteger(hints.openIdx) ? hints.openIdx : null;
    let hintTarget = null;
    if (hints.tab === 'lorebook' && openIdx !== null) {
      hintTarget = { targetKind: 'module_lorebook', loreScope: 'module', loreIndex: openIdx, fieldKey: 'content' };
    } else if (hints.tab === 'regex' && openIdx !== null) {
      hintTarget = { targetKind: 'module_regex', regexIndex: openIdx };
    } else if (hints.tab === 'trigger') {
      hintTarget = { targetKind: 'module_lua', fieldKey: 'code' };
    }
    if (!hintTarget) return null;
    try {
      const snap = await this.adapter.readTargetSnapshot({ ...hintTarget, screen: 'module', moduleDomHints: hints });
      return snap.ok && !snap.moduleUncertain ? snap : null;
    } catch {
      return null;
    }
  }

  /** The module item to compare against the open editor: the selected target, or the free-talk hint. */
  _moduleSyncSnapshot() {
    if (this.activeSnapshot?.ok && !this.activeSnapshot.moduleUncertain && this._isModuleDomFillable(this.activeSnapshot.target)) {
      return this.activeSnapshot;
    }
    return this.moduleHintSnapshot || null;
  }

  _moduleEditorScopeKey(target, hostBinding = null, moduleIdOverride = null) {
    const kind = target?.targetKind || '';
    const modId = moduleIdOverride || hostBinding?.moduleId || null;
    const modKey = modId
      ? `id:${modId}`
      : Number.isInteger(target?.moduleIndex)
        ? `idx:${target.moduleIndex}`
        : Number.isInteger(hostBinding?.moduleIndex)
          ? `idx:${hostBinding.moduleIndex}`
          : '';
    return `${modKey}|${kind}`;
  }

  _moduleEditorSlotIndex(target) {
    if (target?.targetKind === 'module_lorebook' && Number.isInteger(target.loreIndex)) return target.loreIndex;
    if (target?.targetKind === 'module_regex' && Number.isInteger(target.regexIndex)) return target.regexIndex;
    return null;
  }

  _moduleEditorListLength(snap) {
    if (!snap?.module) return null;
    if (snap.target?.targetKind === 'module_lorebook') {
      return Array.isArray(snap.module.lorebook) ? snap.module.lorebook.length : 0;
    }
    if (snap.target?.targetKind === 'module_regex') {
      return Array.isArray(snap.module.regex) ? snap.module.regex.length : 0;
    }
    return null;
  }

  _moduleEditorPinFromBinding(targetKind, hostBinding) {
    if (!hostBinding || typeof hostBinding !== 'object') return null;
    if (targetKind === 'module_lorebook') return hostBinding.pinnedLore || null;
    if (targetKind === 'module_regex') return hostBinding.pinnedRegex || null;
    return null;
  }

  _isModulePreviewConsistentWithDb(dbText) {
    const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim();
    const livePreview = norm(this.detectedContext?.liveTextPreview || this.detectedContext?.moduleDomHints?.textPreview || '');
    const dbContent = norm(dbText);
    if (!livePreview) return true;
    const dbPrefix = dbContent.slice(0, Math.min(dbContent.length, 600)).trim();
    const livePrefix = livePreview.slice(0, Math.min(livePreview.length, 600)).trim();
    return dbPrefix.startsWith(livePrefix) || livePrefix.startsWith(dbPrefix);
  }

  /**
   * Tracks the logical entry currently open in RisuAI's tempModule DOM editor independently of
   * subsequent DB mutations so deletes/reorders invalidate DOM fill across EVERY caller (proposal
   * card, autofill, context mismatch banner, and fresh updates at shifted indices).
   */
  _syncOpenModuleEditorBinding() {
    if (!this.detectedContext || this.detectedContext.screen !== 'module') {
      this._openModuleEditorBinding = null;
      return;
    }
    const liveTab = this.detectedContext.moduleDomHints?.tab || null;
    const liveKindFromDom = liveTab === 'lorebook'
      ? 'module_lorebook'
      : liveTab === 'regex'
        ? 'module_regex'
        : liveTab === 'trigger'
          ? 'module_lua'
          : (this.detectedContext.targetKind?.startsWith('module_') ? this.detectedContext.targetKind : null);
    const snap = this._moduleSyncSnapshot();
    const kind = snap?.target?.targetKind || '';
    if (!snap || (kind !== 'module_lorebook' && kind !== 'module_regex')) {
      // Preserve open-editor binding & invalidation across manual target switches (`general:`, `char_field:desc`, etc.)
      // while the RisuAI module editor remains open; only clear if the live module DOM genuinely switched tabs.
      if (
        this._openModuleEditorBinding &&
        liveKindFromDom &&
        this._openModuleEditorBinding.targetKind !== liveKindFromDom
      ) {
        this._openModuleEditorBinding = null;
      }
      return;
    }

    const scopeKey = this._moduleEditorScopeKey(snap.target, snap.hostBinding);
    const slotIndex = this._moduleEditorSlotIndex(snap.target);
    const livePin = this._moduleEditorPinFromBinding(kind, snap.hostBinding);
    const listLength = this._moduleEditorListLength(snap);
    const cur = this._openModuleEditorBinding;

    if (!cur || cur.scopeKey !== scopeKey) {
      const previewMatches = this._isModulePreviewConsistentWithDb(this._moduleSyncText(snap));
      this._openModuleEditorBinding = {
        scopeKey,
        moduleId: snap.hostBinding?.moduleId || null,
        targetKind: kind,
        slotIndex,
        entryPin: livePin,
        listLength,
        invalidated: !previewMatches || !snap.entry,
        invalidReason: !previewMatches || !snap.entry
          ? '열려 있는 모듈 입력칸의 항목과 현재 DB 항목이 일치하지 않아 다른 항목 덮어쓰기를 막기 위해 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.'
          : null,
      };
      return;
    }

    if (cur.invalidated) {
      return;
    }

    // If list length shrank (deletion), indices in tempModule no longer match DB
    if (cur.listLength !== null && listLength !== null && listLength < cur.listLength) {
      cur.invalidated = true;
      cur.invalidReason = '모듈 항목이 삭제되어 열려 있는 입력칸 위치가 DB와 일치하지 않습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.';
      return;
    }

    // User expanded a different entry slot in the same valid tab
    if (cur.slotIndex !== slotIndex) {
      const previewMatches = this._isModulePreviewConsistentWithDb(this._moduleSyncText(snap));
      this._openModuleEditorBinding = {
        scopeKey,
        moduleId: snap.hostBinding?.moduleId || null,
        targetKind: kind,
        slotIndex,
        entryPin: livePin,
        listLength,
        invalidated: !previewMatches || !snap.entry,
        invalidReason: !previewMatches || !snap.entry
          ? '열려 있는 모듈 입력칸의 항목과 현재 DB 항목이 일치하지 않아 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.'
          : null,
      };
      return;
    }

    if (!snap.entry || (cur.entryPin && typeof this.adapter?.matchesModuleEntryIdentity === 'function' && !this.adapter.matchesModuleEntryIdentity(snap.entry, cur.entryPin, kind))) {
      cur.invalidated = true;
      cur.invalidReason = '열려 있는 모듈 입력칸의 대상 항목이 삭제되었거나 순서가 변경되어 다른 항목 덮어쓰기를 막기 위해 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.';
      return;
    }
    if (listLength !== null) cur.listLength = listLength;
    if (livePin) cur.entryPin = livePin;
  }

  _invalidateOpenModuleEditor(target, hostBinding, reason) {
    const kind = target?.targetKind || '';
    if (kind !== 'module_lorebook' && kind !== 'module_regex') return;
    const scopeKey = this._moduleEditorScopeKey(target, hostBinding);
    const cur = this._openModuleEditorBinding;
    if (cur && cur.scopeKey === scopeKey) {
      cur.invalidated = true;
      cur.invalidReason = reason;
    } else {
      this._openModuleEditorBinding = {
        scopeKey,
        moduleId: hostBinding?.moduleId || null,
        targetKind: kind,
        slotIndex: this._moduleEditorSlotIndex(target),
        entryPin: this._moduleEditorPinFromBinding(kind, hostBinding),
        listLength: null,
        invalidated: true,
        invalidReason: reason,
      };
    }
  }

  _recordModuleEditorMutation(target, proposal, hostBinding, syncMeta = null, { forUndo = false } = {}) {
    const kind = target?.targetKind || '';
    if (kind !== 'module_lorebook' && kind !== 'module_regex') return;
    const action = proposal?.action || '';
    const isStructural =
      action === 'delete_lorebook' ||
      action === 'delete_regex' ||
      action === 'create_lorebook' ||
      action === 'organize_lorebook' ||
      (action === 'upsert_regex' && syncMeta?.isUpdate === false);
    if (isStructural) {
      this._invalidateOpenModuleEditor(
        target,
        hostBinding,
        '모듈 항목 구성이 변경(삭제/추가/정리)되어 열려 있는 입력칸 위치가 DB와 일치하지 않습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.'
      );
      return;
    }
    const slotIndex = this._moduleEditorSlotIndex(target);
    if (syncMeta && Number.isInteger(syncMeta.resolvedIndex) && slotIndex !== null && syncMeta.resolvedIndex !== slotIndex) {
      this._invalidateOpenModuleEditor(
        target,
        hostBinding,
        '대상 모듈 항목의 순서가 변경되어 열려 있는 입력칸 위치를 안전하게 특정할 수 없습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.'
      );
      return;
    }
    const scopeKey = this._moduleEditorScopeKey(target, hostBinding);
    const cur = this._openModuleEditorBinding;
    const prevPin = forUndo
      ? (syncMeta?.committedPin || null)
      : this._moduleEditorPinFromBinding(kind, hostBinding);
    const nextPin = forUndo
      ? this._moduleEditorPinFromBinding(kind, hostBinding)
      : (syncMeta?.committedPin || null);
    if (cur && cur.scopeKey === scopeKey) {
      if (cur.invalidated) return;
      if (cur.slotIndex === slotIndex) {
        // Verify this mutation actually targets the same entry open in this slot
        if (cur.entryPin && prevPin && cur.entryPin.id && prevPin.id && cur.entryPin.id !== prevPin.id) {
          cur.invalidated = true;
          cur.invalidReason = '열려 있는 모듈 입력칸의 항목과 수정한 항목이 달라 입력칸 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.';
          return;
        }
        if (nextPin) cur.entryPin = nextPin;
      }
    } else if (!cur && nextPin && this.detectedContext?.screen === 'module') {
      this._openModuleEditorBinding = {
        scopeKey,
        moduleId: hostBinding?.moduleId || null,
        targetKind: kind,
        slotIndex,
        entryPin: nextPin,
        listLength: null,
        invalidated: false,
        invalidReason: null,
      };
    }
  }

  _isOpenModuleEditorInvalidated(target = null, hostBinding = null, moduleIdOverride = null) {
    const cur = this._openModuleEditorBinding;
    if (!cur || !cur.invalidated) return false;
    if (!target) {
      const snap = this._moduleSyncSnapshot();
      if (!snap) return true;
      return cur.scopeKey === this._moduleEditorScopeKey(snap.target, snap.hostBinding);
    }
    return cur.scopeKey === this._moduleEditorScopeKey(target, hostBinding, moduleIdOverride);
  }

  /** Resolves and verifies the exact committed text from the concrete proposal-bound module target (never unrelated entries or activeSnapshot). */
  async _resolveCommittedModuleSyncText(pinnedTarget, hostBinding = null, { syncMeta = null, forUndo = false } = {}) {
    if (!pinnedTarget || typeof pinnedTarget !== 'object') {
      return { ok: false, text: '', reason: '모듈 대상을 확인할 수 없어 입력칸 자동 채우기를 건너뛰었습니다.' };
    }
    try {
      if (typeof this.adapter?.readCommittedModuleSyncText === 'function') {
        return await this.adapter.readCommittedModuleSyncText(pinnedTarget, {
          requestBinding: hostBinding,
          syncMeta,
          forUndo,
        });
      }
      const snap = await this.adapter.readTargetSnapshot(
        pinnedTarget,
        hostBinding ? { requestBinding: hostBinding } : {}
      );
      if (snap?.ok) {
        return { ok: true, text: this._moduleSyncText(snap) };
      }
      return {
        ok: false,
        text: '',
        reason: snap?.reason || '모듈 최신 본문을 불러오지 못해 입력칸 자동 채우기를 건너뛰었습니다.',
      };
    } catch (err) {
      return {
        ok: false,
        text: '',
        reason: err?.message || '모듈 최신 본문을 불러오지 못해 입력칸 자동 채우기를 건너뛰었습니다.',
      };
    }
  }

  /** Text that belongs in the open module editor's contenteditable box (regex uses entry.out, not JSON). */
  _moduleSyncText(snap) {
    if (!snap) return '';
    if (snap.target?.targetKind === 'module_regex') {
      return String(snap.entry?.out ?? '');
    }
    return String(snap.content ?? '');
  }

  _syncToastDom() {
    const doc = this.doc;
    if (!doc?.body) return;
    const existing = typeof doc.querySelector === 'function' ? doc.querySelector('.rh-toast') : null;
    if (!this.toastText) {
      if (existing) {
        existing.textContent = '';
        existing.remove?.();
        if (existing.style) existing.style.display = 'none';
      }
      return;
    }
    if (existing) {
      if (existing.style) existing.style.display = '';
      existing.textContent = this.toastText;
      return;
    }
    doc.body.appendChild(h(doc, 'div', { class: 'rh-toast' }, this.toastText));
  }

  showToast(message) {
    this.toastText = message;
    clearTimeout(this.toastTimer);
    this._syncToastDom();
    this.toastTimer = setTimeout(() => {
      this.toastText = '';
      this._syncToastDom();
    }, 2800);
  }

  _unlockNotificationAudio() {
    if (this._destroyed || !this.settings.notifyOnComplete || this.settings.notifySound === false) return;
    this.notifier?.unlockAudio?.();
  }

  async _notifyLlmComplete(msg, { kind = 'reply', skipPanelToast = false } = {}) {
    if (this._destroyed || !this.settings.notifyOnComplete) return;
    const { title, body, toastText } = buildCompletionNoticeText(msg, { kind });
    if (this.settings.notifySound !== false) {
      await this.notifier?.playChime?.();
    }
    this.notifier?.showBrowserNotification?.({
      title,
      body,
      silent: true,
      onClick: () => {
        if (!this._destroyed) this.open().catch(() => {});
      },
    });
    if (!this.isOpen) {
      await this.tracker?.showHostToast?.(toastText, {
        onClick: () => {
          if (!this._destroyed) this.open().catch(() => {});
        },
      });
    } else if (!skipPanelToast) {
      this.showToast(toastText);
    }
  }

  async testCompletionNotification() {
    this.notifier?.unlockAudio?.();
    let soundRes = { played: false };
    if (this.settings.notifySound !== false) {
      soundRes = (await this.notifier?.playChime?.()) || { played: false };
    }
    let perm = this.notifier?.getBrowserPermissionState?.() || 'unsupported';
    if (perm === 'default') {
      perm = await this.notifier.requestBrowserPermission();
    }
    const browserRes = perm === 'granted'
      ? this.notifier.showBrowserNotification({
          title: 'RisuHelper · 알림 테스트',
          body: 'LLM 응답이 완료되면 이렇게 알려 드립니다.',
          silent: true,
          autoCloseMs: 4000,
        })
      : { shown: false };

    const parts = [];
    parts.push(browserRes?.shown ? '브라우저 알림 전송' : '화면 배너 알림');
    if (this.settings.notifySound !== false) {
      parts.push(soundRes.played ? '알림음 재생됨' : '오디오 재생 불가');
    } else {
      parts.push('무음');
    }
    this.showToast(`🔔 테스트 완료 (${parts.join(' · ')})`);
  }

  openImageLightbox(att) {
    const src = att?.base64 || att?.thumbDataUrl || '';
    if (!src) return;
    this.closeImageLightbox({ render: false });
    let onKeyDown = null;
    if (typeof this.doc.addEventListener === 'function') {
      onKeyDown = (e) => {
        if (e?.key === 'Escape') {
          e.preventDefault?.();
          e.stopPropagation?.();
          this.closeImageLightbox();
        }
      };
      this.doc.addEventListener('keydown', onKeyDown);
    }
    this.lightboxImage = {
      src,
      name: att.name || 'image',
      width: att.width || 0,
      height: att.height || 0,
      sizeBytes: att.sizeBytes || 0,
      isThumbOnly: !att.base64 && Boolean(att.thumbDataUrl),
      onKeyDown,
    };
    this.render();
  }

  closeImageLightbox({ render = true } = {}) {
    const lb = this.lightboxImage;
    if (!lb) return;
    this.lightboxImage = null;
    if (lb.onKeyDown && typeof this.doc.removeEventListener === 'function') {
      this.doc.removeEventListener('keydown', lb.onKeyDown);
    }
    if (render) this.render();
  }

  _appendPendingAttachment(att) {
    if (!att) return { ok: false, error: '유효하지 않은 첨부 항목입니다.' };
    if (this.pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      return { ok: false, error: `메시지당 최대 ${MAX_ATTACHMENTS_PER_MESSAGE}개까지만 첨부할 수 있습니다.` };
    }
    if (att.kind === 'image') {
      const currentImages = this.pendingAttachments.filter(a => a.kind === 'image').length;
      if (currentImages >= MAX_IMAGES_PER_MESSAGE) {
        return { ok: false, error: `이미지는 메시지당 최대 ${MAX_IMAGES_PER_MESSAGE}장까지만 첨부할 수 있습니다.` };
      }
    }
    this.pendingAttachments.push(att);
    return { ok: true };
  }

  async addAttachmentsFromFiles(fileList, source = 'file') {
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return { added: 0, errors: [] };
    const epoch = this._attachEpoch;
    this._attachingCount = (this._attachingCount || 0) + 1;
    if (this.isOpen) this.render();
    let added = 0;
    let discarded = false;
    const errors = [];
    const notes = [];
    try {
      for (const f of files) {
        if (epoch !== this._attachEpoch) {
          discarded = true;
          break;
        }
        if (this.pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          errors.push(`메시지당 최대 ${MAX_ATTACHMENTS_PER_MESSAGE}개까지 첨부 가능해 나머지 파일은 건너뛰었습니다.`);
          break;
        }
        const res = await processFileLike(f, { doc: this.doc, source });
        if (epoch !== this._attachEpoch) {
          discarded = true;
          break;
        }
        if (!res.ok) {
          errors.push(res.error || '파일 첨부에 실패했습니다.');
          continue;
        }
        const pushRes = this._appendPendingAttachment(res.attachment);
        if (!pushRes.ok) {
          errors.push(pushRes.error);
          continue;
        }
        added++;
        if (res.attachment.truncated) {
          notes.push(`${res.attachment.name} 앞부분만 로드됨`);
        } else if (res.attachment.resized) {
          notes.push(`${res.attachment.name} 자동 리사이즈(${res.attachment.width}×${res.attachment.height})`);
        }
      }
    } finally {
      this._attachingCount = Math.max(0, (this._attachingCount || 1) - 1);
      if (this.isOpen) this.render();
    }
    if (discarded) return { added: 0, errors: [] };
    if (added > 0 && errors.length === 0) {
      const noteText = notes.length > 0 ? ` (${notes[0]})` : '';
      this.showToast(`첨부됨: ${added}건${noteText}`);
    } else if (added > 0 && errors.length > 0) {
      this.showToast(`${added}건 첨부됨 · 일부 실패: ${errors[0]}`);
    } else if (errors.length > 0) {
      this.showToast(errors[0]);
    }
    return { added, errors };
  }

  removePendingAttachment(id) {
    this.pendingAttachments = this.pendingAttachments.filter(a => a.id !== id);
    this.render();
  }

  clearPendingAttachments() {
    this.pendingAttachments = [];
    this.render();
  }

  async pickAttachmentsUi() {
    if (this.busy) return;
    const files = await pickLocalFiles(this.doc, FILE_ACCEPT_ATTR, true);
    if (files.length > 0) {
      await this.addAttachmentsFromFiles(files, 'file');
    }
  }

  async handleComposerPaste(event) {
    if (this.busy) return;
    const { files, hasAttachments } = extractFilesFromClipboardEvent(event);
    if (!hasAttachments) return;
    event.preventDefault?.();
    await this.addAttachmentsFromFiles(files, 'paste');
  }

  async handleDropFiles(event) {
    event.preventDefault?.();
    event.stopPropagation?.();
    if (this.busy) return;
    const rawFiles = event?.dataTransfer?.files;
    if (rawFiles && rawFiles.length > 0) {
      await this.addAttachmentsFromFiles(Array.from(rawFiles), 'drop');
    }
  }

  collectRecentAttachedTextFiles(historyMessages = [], currentAttachments = []) {
    const out = [];
    const seen = new Set();
    const pushIfText = (att) => {
      if (!att || att.kind !== 'text' || !att.content) return;
      const key = att.id || `${att.name}:${att.sizeBytes || 0}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(att);
    };
    for (const att of Array.isArray(currentAttachments) ? currentAttachments : []) {
      pushIfText(att);
    }
    const hist = Array.isArray(historyMessages) ? historyMessages : [];
    for (let i = hist.length - 1; i >= 0 && out.length < 12; i--) {
      const m = hist[i];
      if (!Array.isArray(m?.attachments)) continue;
      for (let j = m.attachments.length - 1; j >= 0 && out.length < 12; j--) {
        pushIfText(m.attachments[j]);
      }
    }
    return out;
  }

  async gatherExtraContext(ctx, userInput = '', historyMessages = [], userAttachments = [], snapshotOverride = null, requestBinding = null, opts = {}) {
    const snap = snapshotOverride ?? this.activeSnapshot;
    const extra = {};
    extra.itemsShownFull = [];
    extra.initialReadItemPins = [];
    extra.contentTruncated = false;
    const activeUnlock = { fields: [], greetings: [], items: [] };
    const attachHints = Array.isArray(userAttachments) && userAttachments.length > 0
      ? extractAttachmentRoutingHints(userAttachments)
      : '';
    const routingInput = attachHints ? `${String(userInput ?? '')}\n${attachHints}`.trim() : userInput;
    const routingText = collectRoutingText(routingInput, historyMessages);
    // Chat migration: the list of this character's chats (short), and the attached reference
    // chat's state and transcript (as much as the content limit allows, newest first).
    if (this.chatList.length > 1) {
      extra.chatList = summarizeChatList(this.chatList);
      if (this.referenceChat) {
        try {
          const ref = await this.adapter.readReferenceChat(this.referenceChat.index, {
            budget: this.settings.maxContentChars,
            requestBinding,
            expectedChatId: this.referenceChat.id || null,
            expectedChatName: this.referenceChat.name || null,
            expectedChatFingerprint: this.referenceChat.fingerprint || null,
          });
          if (ref.ok) {
            extra.referenceChat = ref.chat;
            this.referenceInfo = {
              index: ref.chat.index,
              messageCount: ref.chat.messageCount,
              sent: ref.chat.transcript.length,
              omitted: ref.chat.omittedMessages,
              chars: ref.chat.transcriptChars,
              hasMemory: ref.chat.memorySummaries.length > 0,
            };
          } else {
            this.referenceInfo = { index: this.referenceChat.index, error: ref.reason };
          }
        } catch (err) {
          if (err?.code === 'TARGET_CHANGED') throw err;
          this.referenceInfo = { index: this.referenceChat.index, error: err?.message || String(err) };
        }
      }
    }
    // First messages & character fields: full text when the request mentions them (or on the
    // chat/greeting screen for first messages), otherwise short previews when char summary is on.
    const unlockEvidence = { fields: {}, greetings: {}, items: {} };
    const recordEvidence = (bucket, key, spec) => {
      if (key === undefined || key === null || key === '') return;
      const k = String(key);
      if (!unlockEvidence[bucket][k]) unlockEvidence[bucket][k] = [];
      unlockEvidence[bucket][k].push(spec);
    };
    const addFullItem = (key, spec = null, { fromActiveSnapshot = false } = {}) => {
      if (key && !extra.itemsShownFull.includes(key)) extra.itemsShownFull.push(key);
      if (fromActiveSnapshot && key && !activeUnlock.items.includes(key)) activeUnlock.items.push(key);
      if (key && spec) recordEvidence('items', key, fromActiveSnapshot ? { ...spec, fromActiveSnapshot: true } : spec);
    };
    const recentSkillIds = extractRecentAssistantSkillIds(historyMessages);
    const wantGreetingText = wantsGreetingText(ctx, userInput);
    const wantFields = mentionedFields(userInput);
    const wantChatVars =
      recentSkillIds.has('chat_vars') ||
      /변수|scriptstate|호감도|신뢰도|친밀도|진행도|affection|\bhp\b|\bmp\b|스탯|상태값|플래그|카운터|\bvar\b|getvar|setvar|초기화/i.test(routingText);
    const wantCharRegex =
      ctx.screen === 'scripts' ||
      ctx.targetKind === 'char_regex' ||
      recentSkillIds.has('scripts') ||
      /정규\s*식|regex|customscript|상태창|hud|스크립트|꾸며|치환/i.test(routingText);
    const wantCharSettings =
      recentSkillIds.has('char_settings') ||
      /로어(?:북)?\s*(?:설정|예산|토큰|깊이)|loreSettings|토큰\s*예산|tokenBudget|스캔\s*(?:깊이|범위)|scanDepth|재귀\s*스캔|recursiveScanning|전체\s*단어|fullWordMatching|바이어스|로짓|bias|단어\s*(?:억제|감점|가중치|금지)|금지어|태그|tags/i.test(routingText);
    if (this.settings.includeCharSummary || this.settings.includeLoreSummary || wantGreetingText || wantFields.length > 0 || wantChatVars || wantCharRegex || wantCharSettings) {
      try {
        const charRes = requestBinding && typeof this.adapter._requireSameActiveCharacter === 'function'
          ? await this.adapter._requireSameActiveCharacter(requestBinding, '컨텍스트 수집')
          : await this.adapter.readActiveCharacter();
        const { char, charIndex } = charRes || {};
        if (char) {
          const charId = char.chaId ?? char.id ?? null;
          if (char.name) this._activeCharName = String(char.name).slice(0, 48);
          let cachedChatRes;
          const getActiveChatRes = async () => {
            if (cachedChatRes === undefined) {
              try {
                cachedChatRes = requestBinding && typeof this.adapter._requireSameActiveChat === 'function'
                  ? await this.adapter._requireSameActiveChat(requestBinding, '컨텍스트 수집')
                  : await this.adapter.readActiveChat();
              } catch (err) {
                if (err?.code === 'TARGET_CHANGED') throw err;
                cachedChatRes = { chat: null, chatIndex: null };
              }
            }
            return cachedChatRes;
          };
          const getActiveChat = async () => (await getActiveChatRes())?.chat || null;

          if (wantGreetingText || this.settings.includeCharSummary) {
            const plan = planGreetingContext(char, await getActiveChat(), { includeFullText: wantGreetingText });
            extra.greetings = { activeIndex: plan.activeIndex, greetings: plan.greetings };
            extra.greetingsShownFull = plan.shownFull;
            const altGreetings = Array.isArray(char.alternateGreetings) ? char.alternateGreetings : [];
            const altHashCounts = new Map();
            for (const rawG of altGreetings) {
              const h = hashTextExact(String(rawG ?? ''));
              altHashCounts.set(h, (altHashCounts.get(h) || 0) + 1);
            }
            for (const g of plan.greetings || []) {
              if (g.index >= 0 && g.index < altGreetings.length) {
                const rawAlt = String(altGreetings[g.index] ?? '');
                const rawHash = hashTextExact(rawAlt);
                extra.initialReadItemPins.push({
                  kind: 'greeting',
                  originalIndex: g.index,
                  charIndex,
                  charId,
                  charName: char.name ?? null,
                  contentHash: rawHash,
                  exactUniqueAtCapture: (altHashCounts.get(rawHash) || 0) === 1,
                  isFull: !g.truncated,
                  source: 'summary',
                });
              }
              if (!g.truncated) {
                const spec = { text: g.text, format: 'json' };
                recordEvidence('greetings', g.index, spec);
                addFullItem(buildContentBoundUnlockKey('greeting', { charId, charIndex, greetingIndex: g.index }, g.text), spec);
                if (g.index === -1) {
                  addFullItem(buildContentBoundUnlockKey('char_field', { charId, charIndex, field: 'firstMessage' }, g.text), spec);
                }
              }
            }
          }
          if (this.settings.includeCharSummary || wantFields.length > 0) {
            // Character text fields + author note: previews, and the full text of whichever
            // field the request mentions (src/fields.js).
            const chatBundle = await getActiveChatRes();
            const activeChatObj = chatBundle?.chat || null;
            const fieldPlan = planFieldContext(char, activeChatObj, {
              userInput,
              onlyMentioned: !this.settings.includeCharSummary,
            });
            if (fieldPlan.fields.length > 0) extra.fields = fieldPlan.fields;
            extra.fieldsShownFull = fieldPlan.shownFull;
            for (const f of fieldPlan.fields || []) {
              if (!f.truncated) {
                const spec = { text: f.text, format: 'json' };
                recordEvidence('fields', f.field, spec);
                if (f.field === AUTHOR_NOTE_FIELD) {
                  addFullItem(
                    buildContentBoundUnlockKey('authorNote', {
                      charId,
                      charIndex,
                      chatId: activeChatObj?.id || null,
                      chatIndex: chatBundle?.chatIndex,
                    }, f.text),
                    spec
                  );
                } else {
                  addFullItem(buildContentBoundUnlockKey('char_field', { charId, charIndex, field: f.field }, f.text), spec);
                  if (f.field === 'firstMessage') {
                    addFullItem(buildContentBoundUnlockKey('greeting', { charId, charIndex, greetingIndex: -1 }, f.text), spec);
                  }
                }
              }
            }
          }
          if (this.settings.includeCharSummary || wantChatVars) {
            const chat = await getActiveChat();
            if (chat && !isColdStoredChat(chat)) {
              const cv = summarizeChatVariables(chat);
              if (cv.variables.length > 0 || wantChatVars) {
                extra.chatVariables = { ...cv, includeEmpty: wantChatVars };
              }
            }
          }
          if (this.settings.includeCharSummary) {
            extra.charSummary = {
              name: char.name || '',
              globalLoreCount: char.globalLore?.length ?? 0,
              regexCount: char.customscript?.length ?? 0,
              hasLua: char.triggerscript?.[0]?.effect?.[0]?.type === 'triggerlua',
            };
          }
          if (wantCharSettings) {
            extra.charSettings = {
              loreSettings: char.loreSettings || null,
              bias: Array.isArray(char.bias) ? char.bias.slice(0, 60) : [],
              tags: Array.isArray(char.tags) ? char.tags.slice(0, 40) : [],
            };
          }
          if (wantCharRegex && Array.isArray(char.customscript) && char.customscript.length > 0) {
            extra.charRegexSummary = char.customscript.slice(0, 60).map((r, i) => {
              const pinnedRegex = buildPinnedRegexIdentity(r, i, char.customscript);
              if (pinnedRegex) {
                extra.initialReadItemPins.push({
                  kind: 'regex',
                  targetKind: 'char_regex',
                  scope: 'character',
                  originalIndex: i,
                  charIndex,
                  charId,
                  pinnedRegex,
                  contentHash: hashTextExact(String(r?.out ?? '')),
                  isFull: false,
                  source: 'summary',
                });
              }
              return {
                index: i,
                comment: r?.comment || '',
                type: r?.type || 'editdisplay',
                in: String(r?.in ?? '').slice(0, 80),
              };
            });
          }
          if (this.settings.includeLoreSummary && Array.isArray(char.globalLore)) {
            const summarized = summarizeLoreList(char.globalLore);
            extra.loreSummary = summarized.loreSummary;
            if (summarized.foldersSummary.length > 0) {
              extra.foldersSummary = summarized.foldersSummary;
            }
          }
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
    }

    // Record items whose full text actually fits inside the prompt so overwrite guards never falsely
    // reject full-shown targets, while strictly flagging auto-outlined / truncated targets!
    const toolsEnabledNow = this.getEffectiveMaxCalls() > 1;
    const effectiveInlineLimit = toolsEnabledNow
      ? Math.min(this.settings.maxContentChars, LARGE_TARGET_OUTLINE_THRESHOLD)
      : this.settings.maxContentChars;

    if (snap?.ok) {
      const snapText = String(snap.content ?? '');
      if (snapText.length > effectiveInlineLimit) {
        extra.contentTruncated = true;
      } else {
        const st = snap.target;
        const activeSnapSpec = { text: snapText, format: 'raw', fromActiveSnapshot: true };
        const addFullField = (field) => {
          if (!Array.isArray(extra.fieldsShownFull)) extra.fieldsShownFull = [];
          if (!extra.fieldsShownFull.includes(field)) extra.fieldsShownFull.push(field);
          if (field && !activeUnlock.fields.includes(field)) activeUnlock.fields.push(field);
          if (field) recordEvidence('fields', field, activeSnapSpec);
        };
        const addFullGreeting = (idx) => {
          if (!Array.isArray(extra.greetingsShownFull)) extra.greetingsShownFull = [];
          if (!extra.greetingsShownFull.includes(idx)) extra.greetingsShownFull.push(idx);
          if (Number.isInteger(idx) && !activeUnlock.greetings.includes(idx)) activeUnlock.greetings.push(idx);
          if (Number.isInteger(idx)) recordEvidence('greetings', idx, activeSnapSpec);
        };
        const addActiveItem = (key) => addFullItem(key, activeSnapSpec, { fromActiveSnapshot: true });
        const snapHb = snap.hostBinding || {};
        if (st?.targetKind === 'char_field' && st.fieldKey) {
          addFullField(st.fieldKey);
          addActiveItem(buildShownItemKey('char_field', { field: st.fieldKey }));
          addActiveItem(buildContentBoundUnlockKey('char_field', { charId: snapHb.charId, charIndex: snapHb.charIndex, field: st.fieldKey }, snapText));
          if (st.fieldKey === 'firstMessage') {
            addFullGreeting(-1);
            addActiveItem(buildContentBoundUnlockKey('greeting', { charId: snapHb.charId, charIndex: snapHb.charIndex, greetingIndex: -1 }, snapText));
          }
        } else if (st?.targetKind === 'chat_note') {
          addFullField(AUTHOR_NOTE_FIELD);
          addActiveItem(buildShownItemKey('authorNote', {}));
          addActiveItem(buildContentBoundUnlockKey('authorNote', { charId: snapHb.charId, charIndex: snapHb.charIndex, chatId: snapHb.chatId, chatIndex: snapHb.chatIndex }, snapText));
        } else if (st?.targetKind === 'char_alt_greeting' && Number.isInteger(st.greetingIndex)) {
          addFullGreeting(st.greetingIndex);
          addActiveItem(buildShownItemKey('greeting', { greetingIndex: st.greetingIndex }));
          addActiveItem(buildContentBoundUnlockKey('greeting', { charId: snapHb.charId, charIndex: snapHb.charIndex, greetingIndex: st.greetingIndex }, snapText));
        } else if (st?.targetKind === 'char_lorebook' && Number.isInteger(st.loreIndex)) {
          if (!st.fieldKey || st.fieldKey === 'content') {
            addActiveItem(buildShownItemKey('lorebook', { scope: 'character', loreIndex: st.loreIndex }));
            if (snap.entry) {
              addActiveItem(buildLoreEntryUnlockKey('character', snap.hostBinding, snap.entry, snapText));
            }
          }
        } else if (st?.targetKind === 'chat_lorebook' && Number.isInteger(st.loreIndex)) {
          if (!st.fieldKey || st.fieldKey === 'content') {
            addActiveItem(buildShownItemKey('lorebook', { scope: 'chat', loreIndex: st.loreIndex }));
            if (snap.entry) {
              addActiveItem(buildLoreEntryUnlockKey('chat', snap.hostBinding, snap.entry, snapText));
            }
          }
        } else if (st?.targetKind === 'module_lorebook' && Number.isInteger(st.loreIndex)) {
          if (!st.fieldKey || st.fieldKey === 'content') {
            addActiveItem(buildShownItemKey('lorebook', { scope: 'module', moduleIndex: st.moduleIndex, loreIndex: st.loreIndex }));
            if (snap.entry) {
              addActiveItem(buildLoreEntryUnlockKey('module', snap.hostBinding, snap.entry, snapText));
            }
          }
        } else if (st?.targetKind === 'char_lua') {
          addActiveItem(buildShownItemKey('lua', { scope: 'character' }));
          addActiveItem(buildContentBoundUnlockKey('lua', { scope: 'character', charId: snapHb.charId, charIndex: snapHb.charIndex }, snapText));
        } else if (st?.targetKind === 'module_lua') {
          addActiveItem(buildShownItemKey('lua', { scope: 'module', moduleIndex: st.moduleIndex }));
          addActiveItem(buildContentBoundUnlockKey('lua', { scope: 'module', moduleId: snapHb.moduleId, moduleIndex: st.moduleIndex }, snapText));
        } else if (st?.targetKind === 'char_regex' && Number.isInteger(st.regexIndex)) {
          addActiveItem(buildShownItemKey('regex', { scope: 'character', regexIndex: st.regexIndex }));
          if (snap.entry) {
            const rawOut = String(snap.entry.out ?? '');
            addFullItem(
              buildContentBoundUnlockKey('regex', { scope: 'character', charId: snapHb.charId, charIndex: snapHb.charIndex, regexIndex: st.regexIndex, entry: snap.entry }, rawOut),
              { text: rawOut, format: 'json', fromActiveSnapshot: true },
              { fromActiveSnapshot: true }
            );
          }
        } else if (st?.targetKind === 'module_regex' && Number.isInteger(st.regexIndex)) {
          addActiveItem(buildShownItemKey('regex', { scope: 'module', moduleIndex: st.moduleIndex, regexIndex: st.regexIndex }));
          if (snap.entry) {
            const rawOut = String(snap.entry.out ?? '');
            addFullItem(
              buildContentBoundUnlockKey('regex', { scope: 'module', moduleId: snapHb.moduleId, moduleIndex: st.moduleIndex, regexIndex: st.regexIndex, entry: snap.entry }, rawOut),
              { text: rawOut, format: 'json', fromActiveSnapshot: true },
              { fromActiveSnapshot: true }
            );
          }
        } else if (st?.targetKind === 'persona' && Number.isInteger(st.personaIndex)) {
          addActiveItem(buildShownItemKey('persona', { personaIndex: st.personaIndex }));
          if (snap.entry) {
            addActiveItem(
              buildContentBoundUnlockKey('persona', {
                personaId: snap.entry.id || null,
                name: snap.entry.name,
                note: snap.entry.note,
                largePortrait: snap.entry.largePortrait,
                fieldKey: st.fieldKey || 'personaPrompt',
              }, snapText)
            );
          }
        } else if (st?.targetKind === 'chat_message' && Number.isInteger(st.messageIndex)) {
          addActiveItem(
            buildContentBoundUnlockKey('chat_message', {
              charId: snapHb.charId,
              charIndex: snapHb.charIndex,
              chatId: snapHb.chatId,
              chatIndex: snapHb.chatIndex,
              messageIndex: st.messageIndex,
              messageId: snapHb.messageId || null,
            }, snapText)
          );
        } else if (st?.targetKind === 'plugin_v3' && st.pluginName) {
          addActiveItem(buildContentBoundUnlockKey('plugin', { pluginName: st.pluginName }, snapText));
        }
      }
    }
    extra._activeUnlock = activeUnlock;
    extra._unlockEvidence = unlockEvidence;

    if (
      this.settings.includeLoreSummary &&
      this.activeSnapshot?.ok &&
      this.activeSnapshot.target?.targetKind === 'chat_lorebook' &&
      Array.isArray(this.activeSnapshot.loreSummary)
    ) {
      extra.chatLoreSummary = this.activeSnapshot.loreSummary;
      if (this.activeSnapshot.foldersSummary?.length > 0) {
        extra.chatFoldersSummary = this.activeSnapshot.foldersSummary;
      }
    }

    if (
      this.settings.includeLoreSummary &&
      this.activeSnapshot?.ok &&
      this.activeSnapshot.target?.targetKind === 'module_lorebook' &&
      Array.isArray(this.activeSnapshot.loreSummary)
    ) {
      extra.moduleLoreSummary = this.activeSnapshot.loreSummary;
      if (this.activeSnapshot.foldersSummary?.length > 0) {
        extra.moduleFoldersSummary = this.activeSnapshot.foldersSummary;
      }
    }

    // Free talk hints: what the screen shows is context for the model, not a target.
    if (ctx.freeTalk) {
      // The chat tab of the lorebook is open: list the chat lorebook too.
      if (this.settings.includeLoreSummary && ctx.loreScope === 'chat' && !extra.chatLoreSummary) {
        try {
          const snap = await this.adapter.readTargetSnapshot(
            { targetKind: 'chat_lorebook', loreScope: 'chat' },
            requestBinding ? { requestBinding } : {}
          );
          if (!snap.ok && snap.code === 'TARGET_CHANGED') {
            /** @type {CodedError} */
            const err = new Error(snap.reason || '요청 처리 중 대상 채팅이 변경되어 중단했습니다.');
            err.code = 'TARGET_CHANGED';
            throw err;
          }
          if (snap.ok && Array.isArray(snap.loreSummary)) {
            extra.chatLoreSummary = snap.loreSummary;
            if (snap.foldersSummary?.length > 0) extra.chatFoldersSummary = snap.foldersSummary;
          }
        } catch (err) {
          if (err?.code === 'TARGET_CHANGED') throw err;
        }
      }
      // A module editor is open: identify the module and pass the active tab's context
      // (lorebook list + expanded entry, Lua trigger code, or regex list + expanded entry)
      // so module-scoped proposals can name moduleIndex / loreIndex / regexIndex accurately.
      if (ctx.moduleDomHints) {
        try {
          const hints = ctx.moduleDomHints;
          const openIdx = Number.isInteger(hints.openIdx) ? hints.openIdx : null;
          const tab = hints.tab || 'lorebook';
          const probeKind =
            tab === 'trigger' ? 'module_lua' :
            tab === 'regex' ? 'module_regex' :
            'module_lorebook';
          const snap = await this.adapter.readTargetSnapshot({
            targetKind: probeKind,
            ...(probeKind === 'module_lorebook' ? { loreScope: 'module', ...(openIdx !== null ? { loreIndex: openIdx } : {}) } : {}),
            ...(probeKind === 'module_regex' && openIdx !== null ? { regexIndex: openIdx } : {}),
            moduleDomHints: hints,
          });
          if (snap.ok && !snap.moduleUncertain && snap.module) {
            if (this.settings.includeLoreSummary && !extra.moduleLoreSummary) {
              if (Array.isArray(snap.loreSummary)) {
                extra.moduleLoreSummary = snap.loreSummary;
                if (snap.foldersSummary?.length > 0) extra.moduleFoldersSummary = snap.foldersSummary;
              } else if (Array.isArray(snap.module.lorebook) && snap.module.lorebook.length > 0) {
                const summarized = summarizeLoreList(snap.module.lorebook);
                extra.moduleLoreSummary = summarized.loreSummary;
                if (summarized.foldersSummary.length > 0) extra.moduleFoldersSummary = summarized.foldersSummary;
              }
            }
            const om = {
              moduleIndex: snap.target?.moduleIndex ?? null,
              name: snap.module.name || '',
              tab: hints.tab || null,
            };
            const openOwnerPin = snap.hostBinding?.pinnedModuleOwner || snap.hostBinding?.pinnedModuleLua || null;
            const cloneOpenOwnerPin = () => (openOwnerPin ? JSON.parse(JSON.stringify(openOwnerPin)) : null);
            if (probeKind === 'module_lorebook' && snap.entry && Number.isInteger(snap.target?.loreIndex)) {
              const rawLore = String(snap.entry.content ?? '');
              const modLoreIndexKey = buildShownItemKey('lorebook', { scope: 'module', moduleIndex: snap.target?.moduleIndex, loreIndex: snap.target.loreIndex });
              const modLoreEntryKey = buildLoreEntryUnlockKey('module', snap.hostBinding, snap.entry, rawLore);
              const isFullModLore = rawLore.length <= effectiveInlineLimit;
              om.expandedLoreIndex = snap.target.loreIndex;
              om.expandedLoreTitle = snap.entry.comment || '';
              om.expandedLoreContent = rawLore.slice(0, effectiveInlineLimit);
              const modLorePin = snap.hostBinding?.pinnedLore || buildPinnedLoreIdentity(snap.entry, snap.target.loreIndex, snap.module?.lorebook || null);
              if (modLorePin) {
                if (!Array.isArray(extra.initialReadLorePins)) extra.initialReadLorePins = [];
                const clonedOwner = cloneOpenOwnerPin();
                extra.initialReadLorePins.push({
                  targetKind: 'module_lorebook',
                  scope: 'module',
                  moduleIndex: snap.target?.moduleIndex,
                  moduleId: snap.hostBinding?.moduleId ?? snap.module?.id ?? null,
                  ...(clonedOwner ? { pinnedModuleOwner: clonedOwner } : {}),
                  pinnedLore: modLorePin,
                  contentHash: hashTextExact(rawLore),
                  isFull: isFullModLore,
                  entryUnlockKey: isFullModLore ? modLoreEntryKey : null,
                  source: 'open_module',
                  unlockKeys: isFullModLore ? [modLoreIndexKey, modLoreEntryKey] : [],
                });
              }
              if (isFullModLore) {
                addFullItem(modLoreIndexKey, { text: rawLore, format: 'raw' });
                addFullItem(modLoreEntryKey, { text: rawLore, format: 'raw' });
              }
            } else if (probeKind === 'module_lua') {
              const rawLua = String(snap.content ?? '');
              om.luaCode = rawLua.slice(0, effectiveInlineLimit);
              om.hasOtherTriggers = Boolean(snap.hasOtherTriggers);
              if (rawLua.length <= effectiveInlineLimit) {
                addFullItem(
                  buildShownItemKey('lua', { scope: 'module', moduleIndex: snap.target?.moduleIndex }),
                  { text: rawLua, format: 'raw' }
                );
                addFullItem(
                  buildContentBoundUnlockKey('lua', { scope: 'module', moduleId: snap.hostBinding?.moduleId ?? snap.module?.id ?? null, moduleIndex: snap.target?.moduleIndex }, rawLua),
                  { text: rawLua, format: 'raw' }
                );
              }
            } else if (probeKind === 'module_regex') {
              const modRegexFull = Array.isArray(snap.fullRegexList)
                ? snap.fullRegexList
                : (Array.isArray(snap.module?.regex) ? snap.module.regex : []);
              const modIdVal = snap.hostBinding?.moduleId ?? snap.module?.id ?? null;
              if (Array.isArray(snap.regexList) && snap.regexList.length > 0) {
                om.regexList = snap.regexList.map((r, i) => {
                  const fullItem = modRegexFull[i] || r;
                  const pinnedRegex = buildPinnedRegexIdentity(fullItem, i, modRegexFull.length > 0 ? modRegexFull : null);
                  if (pinnedRegex) {
                    const clonedOwner = cloneOpenOwnerPin();
                    extra.initialReadItemPins.push({
                      kind: 'regex',
                      targetKind: 'module_regex',
                      scope: 'module',
                      originalIndex: i,
                      moduleIndex: snap.target?.moduleIndex,
                      moduleId: modIdVal,
                      ...(clonedOwner ? { pinnedModuleOwner: clonedOwner } : {}),
                      pinnedRegex,
                      contentHash: hashTextExact(String(fullItem?.out ?? '')),
                      isFull: false,
                      source: 'open_module',
                    });
                  }
                  return {
                    index: i,
                    comment: r?.comment || '',
                    type: r?.type || 'editdisplay',
                    in: r?.in || '',
                  };
                });
              }
              if (snap.entry && Number.isInteger(snap.target?.regexIndex)) {
                om.expandedRegexIndex = snap.target.regexIndex;
                om.expandedRegex = snap.entry;
                const rawOut = String(snap.entry.out ?? '');
                const isFullModRegex = rawOut.length <= effectiveInlineLimit;
                const pinnedExpRegex = snap.hostBinding?.pinnedRegex || buildPinnedRegexIdentity(snap.entry, snap.target.regexIndex, modRegexFull.length > 0 ? modRegexFull : null);
                if (pinnedExpRegex) {
                  const clonedOwner = cloneOpenOwnerPin();
                  extra.initialReadItemPins.push({
                    kind: 'regex',
                    targetKind: 'module_regex',
                    scope: 'module',
                    originalIndex: snap.target.regexIndex,
                    moduleIndex: snap.target?.moduleIndex,
                    moduleId: modIdVal,
                    ...(clonedOwner ? { pinnedModuleOwner: clonedOwner } : {}),
                    pinnedRegex: pinnedExpRegex,
                    contentHash: hashTextExact(rawOut),
                    isFull: isFullModRegex,
                    source: 'open_module',
                  });
                }
                if (isFullModRegex) {
                  addFullItem(
                    buildShownItemKey('regex', { scope: 'module', moduleIndex: snap.target?.moduleIndex, regexIndex: snap.target.regexIndex }),
                    { text: rawOut, format: 'json' }
                  );
                  addFullItem(
                    buildContentBoundUnlockKey('regex', { scope: 'module', moduleId: modIdVal, moduleIndex: snap.target?.moduleIndex, regexIndex: snap.target.regexIndex, entry: snap.entry }, rawOut),
                    { text: rawOut, format: 'json' }
                  );
                }
              }
            }
            extra.openModule = om;
            const resolvedOpenModId = snap.hostBinding?.moduleId ?? snap.module?.id ?? null;
            const openModIdx = Number.isInteger(snap.target?.moduleIndex) ? snap.target.moduleIndex : null;
            if (resolvedOpenModId || openOwnerPin) {
              extra.openModuleBinding = {
                ...(resolvedOpenModId ? { openModuleId: resolvedOpenModId } : {}),
                ...(openOwnerPin ? { openPinnedModuleOwner: JSON.parse(JSON.stringify(openOwnerPin)) } : {}),
                ...(snap.hostBinding?.pinnedModuleLua ? { openPinnedModuleLua: JSON.parse(JSON.stringify(snap.hostBinding.pinnedModuleLua)) } : {}),
                openModuleIndex: openModIdx,
              };
            }
          }
        } catch {}
      }
    }

    const wantPersonaSummary =
      ctx.targetKind === 'persona' ||
      ctx.screen === 'persona' ||
      recentSkillIds.has('persona') ||
      /페르소나|(?<![가-힣])페르(?:[을를은는이가의도만에]|에서|랑|이랑|(?![가-힣]))|persona|바인딩|bindedPersona|유저\s*(?:설정|프로필|정보|소개|캐릭터|이름)|(?:내|플레이어|주인공)\s*(?:캐릭터\s*)?(?:프로필|설정|정보|소개|이름)/i.test(routingText);
    if (wantPersonaSummary) {
      try {
        const p = await this.adapter.readPersonas();
        if (!p.permissionDenied) {
          extra.personasSummary = p.personas.map((item, i) => {
            const promptText = String(item.personaPrompt ?? '');
            const fitInline = promptText.length <= 300;
            const pMeta = { personaId: item.id || null, name: item.name, note: item.note, largePortrait: item.largePortrait };
            const pinnedPersona = buildPinnedPersonaIdentity(item, i, p.personas);
            if (pinnedPersona) {
              const hasPinnedReqPersona = Boolean(requestBinding?.selectedPersonaAtRequest);
              extra.initialReadItemPins.push({
                kind: 'persona',
                originalIndex: i,
                personaId: item.id || null,
                selectedAtCapture: !hasPinnedReqPersona && i === p.selectedPersona,
                pinnedPersona,
                contentHash: hashTextExact(promptText),
                isFull: fitInline,
                source: 'summary',
              });
            }
            addFullItem(
              buildContentBoundUnlockKey('persona', { ...pMeta, fieldKey: 'name' }, String(item.name ?? '')),
              { text: String(item.name ?? ''), format: 'json' }
            );
            addFullItem(
              buildContentBoundUnlockKey('persona', { ...pMeta, fieldKey: 'note' }, String(item.note ?? '')),
              { text: String(item.note ?? ''), format: 'json' }
            );
            if (fitInline) {
              addFullItem(buildShownItemKey('persona', { personaIndex: i }), { text: promptText, format: 'json' });
              addFullItem(
                buildContentBoundUnlockKey('persona', pMeta, promptText),
                { text: promptText, format: 'json' }
              );
            }
            return {
              index: i,
              name: item.name,
              note: item.note || '',
              selected: i === p.selectedPersona,
              ...(fitInline ? { personaPrompt: promptText } : { promptChars: promptText.length, truncated: true }),
            };
          });
        }
      } catch {}
    }

    if (this.settings.includeConfigSummary || ctx.targetKind === 'config' || ctx.screen === 'settings' || recentSkillIds.has('config')) {
      try {
        const cfg = await this.adapter.readAllowedConfig();
        if (cfg) extra.configSummary = cfg;
      } catch {}
    }

    if (wantsCharacterCatalog(routingText) || recentSkillIds.has('char_create_port')) {
      try {
        const res = await this.adapter.readCharacterCatalog();
        if (!res.permissionDenied && res.catalog.length > 0) {
          extra.characterCatalog = res.catalog;
        }
      } catch {}
    }

    if (!opts.skipFetchLog && this.attachedFetchLog) {
      extra.attachedFetchLog = this.attachedFetchLog;
    }
    if (this.conversationSummary) {
      extra.conversationSummary = {
        text: this.conversationSummary,
        compactedCount: this.conversationCompactedCount,
      };
    }
    return extra;
  }

  async assembleRequestPayload(ctx, historyMessages, userInput, opts = {}) {
    const snap = opts.snapshot ?? this.activeSnapshot;
    const compactedOffset = this.conversationSummary && this.conversationCompactedCount > 0
      ? Math.min((historyMessages || []).length, this.conversationCompactedCount)
      : 0;
    const effectiveHistory = compactedOffset > 0 ? historyMessages.slice(compactedOffset) : historyMessages;
    const userAttachments = Array.isArray(opts.userAttachments) ? opts.userAttachments : [];
    const reqBinding = opts.requestBinding || null;
    const skipFetchLog = Boolean(opts.skipFetchLog || opts.allowFetchLog === false);
    const extraContext = await this.gatherExtraContext(ctx, userInput, effectiveHistory, userAttachments, snap, reqBinding, { skipFetchLog });
    const maxCalls = this.getEffectiveMaxCalls();
    const enableTools = opts.enableTools !== undefined ? Boolean(opts.enableTools) : maxCalls > 1;
    const allowFetchLog = opts.allowFetchLog !== undefined ? Boolean(opts.allowFetchLog) : (!skipFetchLog && Boolean(this.attachedFetchLog));
    await this.adapter.refreshDuskCapability().catch(() => {});
    const capabilities = this.adapter.getCapabilities();

    // Feature ⑤: Pre-load explicit `/skill` directives and `@target` workspace mentions (0 LLM calls)
    const reqBudget = Number(this.settings.maxRequestChars) || DEFAULT_MAX_REQUEST_CHARS;
    const mentionTotalBudget = Math.min(24000, Math.max(4000, Math.floor(reqBudget * 0.35)));
    const slashSkillIds = extractSlashSkillIds(userInput, capabilities);
    const atResolved = await resolveAtMentions(userInput, this.adapter, {
      maxCharsPerTarget: Math.min(this.settings.maxContentChars || 12000, 12000),
      maxTotalChars: mentionTotalBudget,
      maxTargets: 4,
      requestBinding: reqBinding,
    }).catch((err) => {
      if (err?.code === 'TARGET_CHANGED') throw err;
      return { mentions: [], skillIds: [], fieldsShownFull: [], greetingsShownFull: [], itemsShownFull: [], readLorePins: [], readItemPins: [] };
    });

    if (atResolved.mentions.length > 0) {
      extraContext.pinnedMentions = atResolved.mentions;
    }
    const extraSkillIds = [...new Set([...slashSkillIds, ...(atResolved.skillIds || [])])];

    const attachHints = userAttachments.length > 0 ? extractAttachmentRoutingHints(userAttachments) : '';
    const routingInput = attachHints ? `${String(userInput ?? '')}\n${attachHints}`.trim() : userInput;
    const initialSkillIds = selectSkills({
      context: ctx,
      snapshot: snap,
      userInput: routingInput,
      history: effectiveHistory,
      extraContext,
      extraSkillIds,
      capabilities,
    });

    const directMessages = buildConversationMessages({
      context: ctx,
      snapshot: snap,
      extraContext,
      history: effectiveHistory,
      userInput,
      userAttachments,
      maxHistoryTurns: this.settings.maxHistoryTurns,
      maxContentChars: this.settings.maxContentChars,
      maxRequestChars: this.settings.maxRequestChars,
      extraSkillIds,
      capabilities,
      enableTools,
      maxCalls,
      allowFetchLog,
    });

    let activeChar = null;
    let activePersona = null;
    let loreEntries = [];
    if (this.presetState.mode === 'preset') {
      try {
        const res = reqBinding && typeof this.adapter._requireSameActiveCharacter === 'function'
          ? await this.adapter._requireSameActiveCharacter(reqBinding, '프리셋 조립')
          : await this.adapter.readActiveCharacter();
        activeChar = res?.char || null;
        if (Array.isArray(activeChar?.globalLore)) loreEntries = activeChar.globalLore;
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      try {
        const p = await this.adapter.readPersonas();
        if (!p.permissionDenied && p.personas[p.selectedPersona]) {
          activePersona = p.personas[p.selectedPersona];
        }
      } catch {}
    }

    const assembled = assembleRisuHelperMessages({
      presetState: this.presetState,
      directMessages,
      activeChar,
      activePersona,
      loreEntries,
      history: effectiveHistory,
      maxHistoryTurns: this.settings.maxHistoryTurns,
    });

    // Reconcile full-text overwrite-guard unlocks against the FINAL outgoing prompt text.
    // Merge mention evidence into unlockEvidence and verify every field/greeting/item/active target
    // so full overwrite remains blocked whenever verbatim content did not survive assembly/budgeting.
    const finalOutgoingMessages = Array.isArray(assembled.messages) && assembled.messages.length > 0
      ? assembled.messages
      : directMessages;
    const budgetTrimmedSystem = String(directMessages?.[0]?.content ?? '').includes('어시스턴트 요청 한도');
    const unlockEvidence = {
      fields: { ...(extraContext._unlockEvidence?.fields || {}) },
      greetings: { ...(extraContext._unlockEvidence?.greetings || {}) },
      items: { ...(extraContext._unlockEvidence?.items || {}) },
    };
    const pushMentionEvidence = (bucket, key, spec) => {
      const k = String(key);
      unlockEvidence[bucket][k] = [...(unlockEvidence[bucket][k] || []), spec];
    };
    const candidateFields = [...(extraContext.fieldsShownFull || [])];
    const candidateGreetings = [...(extraContext.greetingsShownFull || [])];
    const candidateItems = [...(extraContext.itemsShownFull || [])];

    for (const mention of atResolved.mentions || []) {
      if (!mention || mention.truncated || !mention._unlock) continue;
      const spec = {
        text: String(mention.content ?? ''),
        format: 'raw',
        marker: String(mention.label || mention.token || ''),
      };
      if (mention._unlock.field) {
        if (!candidateFields.includes(mention._unlock.field)) candidateFields.push(mention._unlock.field);
        pushMentionEvidence('fields', mention._unlock.field, spec);
      }
      if (Number.isInteger(mention._unlock.greetingIndex)) {
        if (!candidateGreetings.includes(mention._unlock.greetingIndex)) candidateGreetings.push(mention._unlock.greetingIndex);
        pushMentionEvidence('greetings', mention._unlock.greetingIndex, spec);
      }
      if (Array.isArray(mention._unlock.itemKeys) && mention._unlock.itemKeys.length > 0) {
        for (const ik of mention._unlock.itemKeys) {
          if (!candidateItems.includes(ik)) candidateItems.push(ik);
          pushMentionEvidence('items', ik, spec);
        }
      } else if (mention._unlock.itemKey) {
        if (!candidateItems.includes(mention._unlock.itemKey)) candidateItems.push(mention._unlock.itemKey);
        pushMentionEvidence('items', mention._unlock.itemKey, spec);
      }
    }

    const activeUnlock = extraContext._activeUnlock || { fields: [], greetings: [], items: [] };
    const reconciled = reconcileFullTextUnlocks(finalOutgoingMessages, {
      fieldsShownFull: candidateFields,
      greetingsShownFull: candidateGreetings,
      itemsShownFull: candidateItems,
      unlockEvidence,
      activeSnapshotText: snap?.ok ? String(snap.content ?? '') : '',
      activeUnlock,
      contentTruncated: Boolean(extraContext.contentTruncated),
      dropUnverified: budgetTrimmedSystem,
    });

    assembled.greetingsShownFull = reconciled.greetingsShownFull;
    assembled.fieldsShownFull = reconciled.fieldsShownFull;
    assembled.itemsShownFull = reconciled.itemsShownFull;
    assembled.contentTruncated = reconciled.contentTruncated;
    assembled._activeUnlock = activeUnlock;
    assembled._unlockEvidence = unlockEvidence;
    assembled.initialReadLorePins = [
      ...(Array.isArray(extraContext.initialReadLorePins) ? extraContext.initialReadLorePins : []),
      ...(Array.isArray(atResolved.readLorePins) ? atResolved.readLorePins : []),
    ];
    assembled.initialReadItemPins = [
      ...(Array.isArray(extraContext.initialReadItemPins) ? extraContext.initialReadItemPins : []),
      ...(Array.isArray(atResolved.readItemPins) ? atResolved.readItemPins : []),
    ];
    assembled.initialSkillIds = initialSkillIds;
    if (extraContext.openModuleBinding?.openModuleId || extraContext.openModuleBinding?.openPinnedModuleOwner || extraContext.openModuleBinding?.openPinnedModuleLua) {
      assembled.openModuleBinding = extraContext.openModuleBinding;
      if (reqBinding && !reqBinding.openModuleId && !reqBinding.openPinnedModuleOwner && !reqBinding.openPinnedModuleLua) {
        if (extraContext.openModuleBinding.openModuleId) reqBinding.openModuleId = extraContext.openModuleBinding.openModuleId;
        if (extraContext.openModuleBinding.openPinnedModuleOwner) reqBinding.openPinnedModuleOwner = extraContext.openModuleBinding.openPinnedModuleOwner;
        if (extraContext.openModuleBinding.openPinnedModuleLua) reqBinding.openPinnedModuleLua = extraContext.openModuleBinding.openPinnedModuleLua;
        reqBinding.openModuleIndex = extraContext.openModuleBinding.openModuleIndex;
      }
    }
    return assembled;
  }

  async refreshPresetPreview() {
    await this.refreshContextSnapshot();
    const ctx = this.getEffectiveContext();
    const draftInput = this.doc.querySelector('.rh-composer-input')?.value?.trim()
      || (this.pendingAttachments.length > 0 ? '' : '(미리보기용 샘플 요청)');
    try {
      this.lastPresetPreview = await this.assembleRequestPayload(ctx, this.messages, draftInput, {
        userAttachments: this.pendingAttachments,
      });
    } catch (err) {
      this.lastPresetPreview = {
        mode: this.presetState.mode,
        messages: [],
        issues: [err.message || String(err)],
        notes: [],
      };
    }
  }

  hasAppliedProposal(msg) {
    if (!msg || msg.role !== 'assistant') return false;
    return Array.isArray(msg.proposals) && msg.proposals.some(p => Boolean(p?.applied || p?.sent));
  }

  canDeleteLastMessage() {
    if (this.busy || this.applyingGroup) {
      return { ok: false, reason: '작업 진행 중에는 삭제할 수 없습니다.' };
    }
    if (!this.messages || this.messages.length === 0) {
      return { ok: false, reason: '삭제할 대화가 없습니다.' };
    }
    const lastIdx = this.messages.length - 1;
    const hasCompaction = Boolean(this.conversationSummary && this.conversationCompactedCount > 0);
    if (hasCompaction && lastIdx < this.conversationCompactedCount) {
      return { ok: false, reason: '이미 요약된 이전 대화는 삭제할 수 없습니다.' };
    }
    const lastMsg = this.messages[lastIdx];
    if (this.hasAppliedProposal(lastMsg)) {
      const hasUndoable = Array.isArray(lastMsg.proposals) && lastMsg.proposals.some(p => p?.applied && p?.undoId);
      return {
        ok: false,
        reason: hasUndoable
          ? '적용한 변경이 포함된 대화는 삭제할 수 없습니다. (되돌리기 후 삭제 가능)'
          : '이미 적용된 변경이 포함된 대화 전까지만 삭제할 수 있습니다.',
      };
    }
    return { ok: true, index: lastIdx, message: lastMsg };
  }

  _clearTailRecoveryState({ restore = false } = {}) {
    if (restore && this.deletedTailStash.length > 0) {
      while (this.deletedTailStash.length > 0) {
        const entry = this.deletedTailStash.pop();
        if (entry?.msg) this.messages.push(entry.msg);
      }
    }
    this.deletedTailStash = [];
    this.editingLastUser = false;
    this.editingLastUserText = '';
    this.editingLastUserAttachments = [];
  }

  deleteLastMessage() {
    const check = this.canDeleteLastMessage();
    if (!check.ok) {
      this.showToast(check.reason);
      return false;
    }
    const removed = this.messages.pop();
    this.deletedTailStash.push({ msg: removed });
    this.editingLastUser = false;
    this.editingLastUserText = '';
    this.editingLastUserAttachments = [];
    const who = removed.role === 'user'
      ? '사용자 메시지'
      : removed.error
        ? '실패한 응답'
        : 'RisuHelper 응답';
    this.render();
    this.showToast(`${who} 삭제됨 (확정 전 — 복구 가능 · ${this.deletedTailStash.length}건 대기)`);
    this._flushDeferredFocusRender();
    return true;
  }

  restoreLastDeletedMessage() {
    if (this.busy || this.deletedTailStash.length === 0) return false;
    const entry = this.deletedTailStash.pop();
    if (entry?.msg) this.messages.push(entry.msg);
    this.editingLastUser = false;
    this.editingLastUserText = '';
    this.editingLastUserAttachments = [];
    this.render();
    this.showToast('마지막 삭제를 복구했습니다.');
    this.scrollChatToBottom({ force: true });
    this._flushDeferredFocusRender();
    return true;
  }

  restoreAllDeletedMessages() {
    if (this.busy || this.deletedTailStash.length === 0) return false;
    const count = this.deletedTailStash.length;
    this._clearTailRecoveryState({ restore: true });
    this.render();
    this.showToast(`삭제 대기 ${count}건을 모두 복구했습니다.`);
    this.scrollChatToBottom({ force: true });
    this._flushDeferredFocusRender();
    return true;
  }

  async commitDeletedMessages() {
    if (this.busy) return false;
    const count = this.deletedTailStash.length;
    this._clearTailRecoveryState({ restore: false });
    await this.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
    this.render();
    this.showToast(count > 0 ? `✓ 대화 ${count}건 삭제를 확정했습니다.` : '삭제를 확정했습니다.');
    this._flushDeferredFocusRender();
    return true;
  }

  startEditLastUserMessage() {
    if (this.busy || this.messages.length === 0) return false;
    const lastIdx = this.messages.length - 1;
    const hasCompaction = Boolean(this.conversationSummary && this.conversationCompactedCount > 0);
    if (hasCompaction && lastIdx < this.conversationCompactedCount) {
      this.showToast('이미 요약된 메시지는 수정할 수 없습니다.');
      return false;
    }
    const lastMsg = this.messages[lastIdx];
    if (!lastMsg || lastMsg.role !== 'user') return false;
    this.editingLastUser = true;
    this.editingLastUserText = String(lastMsg.content ?? '');
    this.editingLastUserAttachments = Array.isArray(lastMsg.attachments) ? [...lastMsg.attachments] : [];
    this.render();
    this.scrollChatToBottom({ force: true });
    try { this.doc.querySelector('.rh-user-edit-textarea')?.focus?.(); } catch {}
    return true;
  }

  cancelEditLastUserMessage() {
    if (!this.editingLastUser) return;
    this.editingLastUser = false;
    this.editingLastUserText = '';
    this.editingLastUserAttachments = [];
    this.render();
    this._flushDeferredFocusRender();
  }

  removeEditingLastUserAttachment(id) {
    if (!this.editingLastUser) return;
    this.editingLastUserAttachments = this.editingLastUserAttachments.filter(a => a.id !== id);
    this.render();
  }

  _prepareResendAttachments(text, attachments) {
    const rawList = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const usable = [];
    let missingImages = 0;
    let hasTruncatedText = false;
    for (const att of rawList) {
      if (att.kind === 'image' && !att.base64) {
        missingImages++;
        continue;
      }
      if (att.kind === 'text' && att.truncated) {
        hasTruncatedText = true;
      }
      usable.push(att);
    }
    const trimmed = String(text ?? '').trim();
    if (!trimmed && usable.length === 0) {
      return {
        ok: false,
        error: missingImages > 0
          ? '새로고침 후 이미지 원본이 저장소에서 제외되어 재송신할 수 없습니다. 이미지를 다시 첨부해 주세요.'
          : '재송신할 메시지 내용이나 첨부 파일이 필요합니다.',
      };
    }
    const notices = [];
    if (missingImages > 0) {
      notices.push(`원본이 제외된 이미지 ${missingImages}장은 생략`);
    }
    if (hasTruncatedText) {
      notices.push('잘린 텍스트 첨부는 앞 24,000자 기준 전송');
    }
    return {
      ok: true,
      attachments: usable,
      notice: notices.length > 0 ? `ℹ️ 재송신 안내: ${notices.join(' · ')}` : '',
    };
  }

  async submitEditedLastUserMessage(nextText = null) {
    if (this.busy || this.messages.length === 0) return;
    const lastMsg = this.messages[this.messages.length - 1];
    if (!lastMsg || lastMsg.role !== 'user') return;
    const rawText = nextText !== null
      ? String(nextText)
      : String(this.doc.querySelector('.rh-user-edit-textarea')?.value ?? this.editingLastUserText ?? '');
    const trimmed = rawText.trim();
    if (trimmed.length > MAX_USER_INPUT_CHARS) {
      this.showToast(`한 요청은 최대 ${MAX_USER_INPUT_CHARS.toLocaleString()}자까지 전송할 수 있습니다 (현재 ${trimmed.length.toLocaleString()}자).`);
      return;
    }
    const prep = this._prepareResendAttachments(trimmed, this.editingLastUserAttachments);
    if (!prep.ok) {
      this.showToast(prep.error);
      return;
    }
    this._clearTailRecoveryState({ restore: false });
    this.messages.pop();
    if (prep.notice) this.showToast(prep.notice);
    await this.sendMessage(trimmed, { attachments: prep.attachments });
  }

  async resendLastUserMessage() {
    if (this.busy || this.messages.length === 0) return;
    const lastMsg = this.messages[this.messages.length - 1];
    if (!lastMsg || lastMsg.role !== 'user') return;
    const text = String(lastMsg.content ?? '');
    const prep = this._prepareResendAttachments(text, lastMsg.attachments);
    if (!prep.ok) {
      this.showToast(prep.error);
      return;
    }
    this._clearTailRecoveryState({ restore: false });
    this.messages.pop();
    if (prep.notice) this.showToast(prep.notice);
    await this.sendMessage(text, { attachments: prep.attachments });
  }

  async retryFailedLastTurn() {
    if (this.busy || this.messages.length < 2) return;
    const lastMsg = this.messages[this.messages.length - 1];
    const prevMsg = this.messages[this.messages.length - 2];
    if (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.error) return;
    if (!prevMsg || prevMsg.role !== 'user') return;
    const prep = this._prepareResendAttachments(prevMsg.content, prevMsg.attachments);
    if (!prep.ok) {
      this.showToast(prep.error);
      return;
    }
    this._clearTailRecoveryState({ restore: false });
    this.messages.pop();
    await this.resendLastUserMessage();
  }

  async sendMessage(text, opts = {}) {
    const trimmed = String(text || '').trim();
    const skipPendingAttachments = Boolean(opts.skipPendingAttachments);
    const skipFetchLog = Boolean(opts.skipFetchLog);
    const turnAttachments = Array.isArray(opts.attachments)
      ? opts.attachments.filter(Boolean)
      : (skipPendingAttachments ? [] : [...this.pendingAttachments]);
    if ((!trimmed && turnAttachments.length === 0) || this.busy) return;
    if (trimmed.length > MAX_USER_INPUT_CHARS) {
      this.showToast(`한 요청은 최대 ${MAX_USER_INPUT_CHARS.toLocaleString()}자까지 전송할 수 있습니다 (현재 ${trimmed.length.toLocaleString()}자).`);
      return;
    }
    this._unlockNotificationAudio();
    this.busy = true;
    if (!opts.attachments && !skipPendingAttachments) this.pendingAttachments = [];
    // Sending a new or resent message finalizes any pending tail deletions and closes edit mode.
    this._clearTailRecoveryState({ restore: false });

    let ctx;
    let targetSnapshot;
    let requestBinding = null;
    try {
      await this.refreshContextSnapshot({ forceChatList: true });
      // A chat named in the request ("2번 채팅", its exact name) becomes the reference chat and
      // stays attached for follow-ups until the picker is cleared.
      const namedChat = trimmed ? mentionedChatIndex(trimmed, this.chatList) : null;
      if (namedChat !== null && namedChat !== this.referenceChat?.index) this.setReferenceChat(namedChat);
      ctx = JSON.parse(JSON.stringify(this.getEffectiveContext()));
      targetSnapshot = this.activeSnapshot
        ? JSON.parse(JSON.stringify(this.activeSnapshot))
        : await this.adapter.readTargetSnapshot(ctx);
      requestBinding = targetSnapshot?.hostBinding
        ? JSON.parse(JSON.stringify(targetSnapshot.hostBinding))
        : null;
      const activeIdentity = await this.adapter.captureActiveRequestBinding();
      if (!requestBinding) {
        requestBinding = activeIdentity;
      } else if (activeIdentity && !requestBinding.crossCharacter && !requestBinding.crossChat) {
        if (!requestBinding.charId && activeIdentity.charId) requestBinding.charId = activeIdentity.charId;
        if (requestBinding.charName === undefined && activeIdentity.charName !== undefined) {
          requestBinding.charName = activeIdentity.charName;
        }
        if (!Number.isInteger(requestBinding.charIndex) && Number.isInteger(activeIdentity.charIndex)) {
          requestBinding.charIndex = activeIdentity.charIndex;
        }
        if (!requestBinding.chatId && activeIdentity.chatId) requestBinding.chatId = activeIdentity.chatId;
        if (!requestBinding.chatId && !requestBinding.chatFingerprint && activeIdentity.chatFingerprint) {
          requestBinding.chatFingerprint = JSON.parse(JSON.stringify(activeIdentity.chatFingerprint));
          requestBinding.chatExactUniqueAtCapture = activeIdentity.chatExactUniqueAtCapture;
        }
        if (!Number.isInteger(requestBinding.chatIndex) && Number.isInteger(activeIdentity.chatIndex)) {
          requestBinding.chatIndex = activeIdentity.chatIndex;
        }
        if (!requestBinding.selectedPersonaAtRequest && activeIdentity.selectedPersonaAtRequest) {
          requestBinding.selectedPersonaAtRequest = JSON.parse(JSON.stringify(activeIdentity.selectedPersonaAtRequest));
        }
        if (
          activeIdentity.noActiveCharacterAtRequest &&
          !requestBinding.charId &&
          !(Number.isInteger(requestBinding.charIndex) && requestBinding.charIndex >= 0) &&
          requestBinding.charName === undefined
        ) {
          requestBinding.noActiveCharacterAtRequest = true;
        }
      }
    } catch (initErr) {
      this.busy = false;
      this._flushDeferredFocusRender();
      throw initErr;
    }

    const maxCalls = this.getEffectiveMaxCalls();
    const promptHead = trimmed || buildDefaultUserPromptForAttachments(turnAttachments);
    const historyAttachText = turnAttachments.length > 0
      ? formatAttachmentsForPrompt(turnAttachments, {
          maxPerFileChars: Math.min(this.settings.maxContentChars || 100000, 100000),
          maxTotalChars: 100000,
        })
      : '';
    const userMsg = {
      role: 'user',
      content: trimmed,
      rawText: historyAttachText ? `${promptHead}\n\n${historyAttachText}` : promptHead,
      ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
    };
    const assistantMsg = {
      role: 'assistant',
      content: '생각 중...',
      rawText: '',
      proposals: [],
      parseErrors: [],
      streaming: true,
      progressLabel: maxCalls > 1 ? `1/${maxCalls} · 요청 분석 및 응답 생성 중...` : '응답 생성 중...',
      loopMeta: null,
      _requestBinding: requestBinding ? JSON.parse(JSON.stringify(requestBinding)) : null,
      _requestCtx: JSON.parse(JSON.stringify(ctx)),
    };

    this.messages.push(userMsg, assistantMsg);
    this.render();
    this.scrollChatToBottom({ force: true });

    let lastChunkRenderAt = 0;
    let chunkRenderTimer = null;
    const flushChunkRender = () => {
      chunkRenderTimer = null;
      lastChunkRenderAt = Date.now();
      const wasNearBottom = this._isChatNearBottom();
      if (!this.updateStreamingBody(assistantMsg)) this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
    };

    const job = {
      cancelled: false,
      cancelReason: '',
      _activeStop: null,
      stop(reason = '사용자가 요청을 중단했습니다.') {
        this.cancelled = true;
        this.cancelReason = reason;
        if (typeof this._activeStop === 'function') this._activeStop(reason);
      },
      onChunk: (partial) => {
        assistantMsg.content = partial;
        assistantMsg.rawText = partial;
        const throttleMs = this._streamThrottleMs(partial.length);
        const elapsed = Date.now() - lastChunkRenderAt;
        if (elapsed >= throttleMs) {
          if (chunkRenderTimer) {
            clearTimeout(chunkRenderTimer);
            chunkRenderTimer = null;
          }
          flushChunkRender();
        } else if (!chunkRenderTimer) {
          chunkRenderTimer = setTimeout(flushChunkRender, throttleMs - elapsed);
        }
      },
    };
    this.currentJob = job;

    try {
      const hadOptInFetchLog = !skipFetchLog && Boolean(this.attachedFetchLog);
      const optInLogSnapshot = hadOptInFetchLog ? { ...this.attachedFetchLog } : null;
      const priorMessages = this.messages.slice(0, -2);

      // Antigravity-style automatic compaction: when uncompacted conversation grows past threshold,
      // fold older turns into a rolling summary while keeping the newest turns verbatim.
      const compactCheck = shouldAutoCompact({
        messages: priorMessages,
        compactedCount: this.conversationCompactedCount,
        enabled: this.settings.autoCompactChat !== false,
        thresholdChars: this.settings.compactThresholdChars,
        thresholdMessages: DEFAULT_COMPACT_THRESHOLD_MESSAGES,
        keepRecent: DEFAULT_COMPACT_KEEP_RECENT,
      });
      if (compactCheck.shouldCompact && !job.cancelled) {
        assistantMsg.progressLabel = '🗜️ 대화가 길어져 이전 대화를 자동 요약하는 중...';
        assistantMsg.content = assistantMsg.progressLabel;
        this.render();
        this.scrollChatToBottom();
        const callJob = {
          cancelled: false,
          stop: null,
          reader: null,
          _touchActivity: null,
        };
        job._activeStop = (reason) => {
          callJob.cancelled = true;
          callJob.stop?.(reason);
        };
        let compactRes;
        try {
          compactRes = await compactConversationMessages({
            api: this.api,
            callModel: callRisuModel,
            modelOptions: { mode: this.settings.modelMode, timeoutSeconds: this.settings.timeoutSeconds },
            job: callJob,
            isUserCancelled: () => Boolean(job.cancelled),
            messages: priorMessages,
            compactedCount: this.conversationCompactedCount,
            existingSummary: this.conversationSummary,
            keepRecent: DEFAULT_COMPACT_KEEP_RECENT,
            title: this.conversationTitle || deriveConversationTitle(priorMessages),
          });
        } finally {
          job._activeStop = null;
        }
        if (job.cancelled || compactRes?.cancelled) {
          throw new Error(job.cancelReason || '사용자가 요청을 중단했습니다.');
        }
        if (compactRes.ok) {
          this.conversationSummary = compactRes.summary;
          this.conversationCompactedCount = compactRes.compactedCount;
          this.conversationCompactedAt = Date.now();
          await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: false });
        }
        assistantMsg.progressLabel = maxCalls > 1 ? `1/${maxCalls} · 요청 분석 및 응답 생성 중...` : '응답 생성 중...';
        assistantMsg.content = '생각 중...';
        this.render();
      }

      const assembled = await this.assembleRequestPayload(ctx, priorMessages, trimmed, {
        enableTools: maxCalls > 1,
        skipFetchLog,
        allowFetchLog: hadOptInFetchLog,
        userAttachments: turnAttachments,
        snapshot: targetSnapshot,
        requestBinding,
      });
      this.lastPresetPreview = assembled;
      if (assembled.issues && assembled.issues.length > 0) {
        throw new Error('프리셋 요청 점검에서 중단되었습니다:\n- ' + assembled.issues.join('\n- '));
      }
      // 1-shot diagnostic log attachment: consume immediately once the request is actually sent
      if (!skipFetchLog && this.attachedFetchLog) {
        this.attachedFetchLog = null;
      }

      // Pin the target + requestBinding + full-text visibility flags at generation time; read_item may unlock more in-loop
      const pinnedCtx = JSON.parse(JSON.stringify(targetSnapshot?.target ? { ...ctx, ...targetSnapshot.target } : ctx));
      pinnedCtx.greetingsShownFull = assembled.greetingsShownFull || [];
      pinnedCtx.fieldsShownFull = assembled.fieldsShownFull || [];
      pinnedCtx.itemsShownFull = assembled.itemsShownFull || [];
      pinnedCtx.contentTruncated = Boolean(assembled.contentTruncated);
      pinnedCtx.strictEntryBoundLore = true;
      pinnedCtx._activeUnlock = assembled._activeUnlock || { fields: [], greetings: [], items: [] };
      if (assembled.openModuleBinding?.openModuleId || assembled.openModuleBinding?.openPinnedModuleOwner || assembled.openModuleBinding?.openPinnedModuleLua) {
        if (!requestBinding) requestBinding = {};
        if (!requestBinding.openModuleId && !requestBinding.openPinnedModuleOwner && !requestBinding.openPinnedModuleLua) {
          if (assembled.openModuleBinding.openModuleId) requestBinding.openModuleId = assembled.openModuleBinding.openModuleId;
          if (assembled.openModuleBinding.openPinnedModuleOwner) requestBinding.openPinnedModuleOwner = assembled.openModuleBinding.openPinnedModuleOwner;
          if (assembled.openModuleBinding.openPinnedModuleLua) requestBinding.openPinnedModuleLua = assembled.openModuleBinding.openPinnedModuleLua;
          requestBinding.openModuleIndex = assembled.openModuleBinding.openModuleIndex;
        }
        if (!assistantMsg._requestBinding) assistantMsg._requestBinding = {};
        if (!assistantMsg._requestBinding.openModuleId && !assistantMsg._requestBinding.openPinnedModuleOwner && !assistantMsg._requestBinding.openPinnedModuleLua) {
          if (requestBinding.openModuleId) assistantMsg._requestBinding.openModuleId = requestBinding.openModuleId;
          if (requestBinding.openPinnedModuleOwner) assistantMsg._requestBinding.openPinnedModuleOwner = requestBinding.openPinnedModuleOwner;
          if (requestBinding.openPinnedModuleLua) assistantMsg._requestBinding.openPinnedModuleLua = requestBinding.openPinnedModuleLua;
          assistantMsg._requestBinding.openModuleIndex = requestBinding.openModuleIndex;
        }
      }
      if (requestBinding) {
        pinnedCtx.requestBinding = JSON.parse(JSON.stringify(requestBinding));
      }
      const attachedTextFiles = this.collectRecentAttachedTextFiles(priorMessages, turnAttachments);
      this._closeAutocomplete({ syncSize: false });

      const loopResult = await runAgentLoop({
        api: this.api,
        adapter: this.adapter,
        initialMessages: assembled.messages,
        callModel: callRisuModel,
        modelOptions: { mode: this.settings.modelMode, timeoutSeconds: this.settings.timeoutSeconds },
        discoveryModelOptions: this._getDiscoveryModelOptions(),
        job,
        pinnedCtx,
        currentSourceExcerpt: targetSnapshot?.content || '',
        unlockEvidence: assembled._unlockEvidence || null,
        initialReadLorePins: assembled.initialReadLorePins || null,
        initialReadItemPins: assembled.initialReadItemPins || null,
        maxCalls,
        maxRequestChars: this.settings.maxRequestChars,
        initialLoadedSkillIds: assembled.initialSkillIds || [],
        pipelineLimits: { maxTotalCalls: DEFAULT_PIPELINE_LIMITS.maxTotalCalls },
        confirmLargePlan: this.settings.confirmLargePlan !== false,
        onConfirmPlan: async (overview) => {
          if (chunkRenderTimer) {
            clearTimeout(chunkRenderTimer);
            chunkRenderTimer = null;
          }
          const targetLine = overview.targetLabel
            ? `\n대상: ${overview.targetLabel} (${overview.targetChars.toLocaleString()}자)`
            : '';
          return await this.askConfirm({
            title: overview.isReconfirm ? '다단계 작업 단계 변경 확인' : '대용량 다단계 작업 진행 확인',
            message: `${overview.modeLabel}: "${overview.goal}"\n${overview.stageBreakdownText}${targetLine}`,
            detail: `${overview.reason ? `${overview.reason}\n` : ''}${overview.safetyNote}`,
            confirmLabel: `진행 (${overview.plannedTotalCalls}회 호출)`,
            tone: 'ok',
          });
        },
        toolContext: {
          allowFetchLog: hadOptInFetchLog,
          attachedFetchLog: optInLogSnapshot,
          attachedFiles: attachedTextFiles,
          isCancelled: () => Boolean(job.cancelled),
        },
        onProgress: (info) => {
          assistantMsg.progressLabel = info?.label || '응답 생성 중...';
          const statusStages = new Set([
            'tools', 'repair', 'confirm_plan',
            'pipeline_step2', 'pipeline_step2_tools',
            'pipeline_step3', 'pipeline_step3_tools',
          ]);
          if (statusStages.has(info?.stage)) {
            if (chunkRenderTimer) {
              clearTimeout(chunkRenderTimer);
              chunkRenderTimer = null;
            }
            assistantMsg.content = info.label;
          }
          const wasNearBottom = this._isChatNearBottom();
          this.render();
          this.scrollChatToBottom({ force: false, wasNearBottom });
        },
      });

      this._applyLoopResultToMessage(assistantMsg, loopResult);
      assistantMsg._notifyPending = !job.cancelled;
    } catch (err) {
      assistantMsg.streaming = false;
      assistantMsg.progressLabel = '';
      assistantMsg.content = '';
      assistantMsg._continuation = null;
      if (err?._partialLoopMeta && (err._partialLoopMeta.toolRuns?.length > 0 || err._partialLoopMeta.repairedCount > 0)) {
        assistantMsg.loopMeta = err._partialLoopMeta;
      }
      const rawErr = err.message || String(err);
      const hasImages = turnAttachments.some(a => a.kind === 'image');
      if (hasImages && !job.cancelled && !/중단|취소|프리셋 요청 점검/.test(rawErr)) {
        const modelLabel = formatModelModeLabel(this.settings.modelMode);
        assistantMsg.error = `${rawErr}\n(이미지 첨부 요청 실패: 현재 RisuAI에서 선택된 ${modelLabel}이 이미지/Vision 입력을 지원하는지 확인해 주세요.)`;
      } else {
        assistantMsg.error = rawErr;
      }
    } finally {
      const shouldNotify = Boolean(assistantMsg._notifyPending);
      delete assistantMsg._notifyPending;
      if (chunkRenderTimer) clearTimeout(chunkRenderTimer);
      this.busy = false;
      this.currentJob = null;
      await this.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
      const wasNearBottom = this._isChatNearBottom();
      this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
      this._flushDeferredFocusRender();
      if (shouldNotify) {
        await this._notifyLlmComplete(assistantMsg, { kind: 'reply' });
      }
    }
  }

  _getDiscoveryModelOptions() {
    const dm = String(this.settings.discoveryModelMode || 'same');
    if (dm === 'same' || dm === this.settings.modelMode) return null;
    if (dm !== 'submodel' && dm !== 'otherAx') return null;
    return { mode: dm, timeoutSeconds: this.settings.timeoutSeconds };
  }

  _proposalDedupSignature(prop) {
    if (!prop || typeof prop !== 'object') return '';
    const normalize = (val, depth = 0) => {
      if (val === null || typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map(v => normalize(v, depth + 1));
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (depth === 0 && (k === 'title' || k === 'reason')) continue;
        const v = val[k];
        if (v === undefined) continue;
        out[k] = normalize(v, depth + 1);
      }
      return out;
    };
    try {
      return JSON.stringify(normalize(prop, 0));
    } catch {
      return '';
    }
  }

  _applyLoopResultToMessage(assistantMsg, loopResult, { preserveApplied = false } = {}) {
    const { rawReply, parsed, previewedProposals, pinnedCtx: finalPinnedCtx } = loopResult;
    const preservedCards = preserveApplied
      ? (assistantMsg.proposals || []).filter(item => Boolean(item?.applied || item?.sent))
      : [];
    const appliedSigs = new Set(
      preservedCards
        .map(item => this._proposalDedupSignature(item?.proposal))
        .filter(Boolean)
    );

    assistantMsg.streaming = false;
    assistantMsg.progressLabel = '';
    assistantMsg.error = '';
    assistantMsg.continueError = '';
    assistantMsg.rawText = rawReply;
    assistantMsg.content = parsed.prose || (parsed.proposals.length > 0 ? '아래 수정·생성 제안을 확인한 뒤 적용해 주세요.' : rawReply);
    assistantMsg.parseErrors = [
      ...(parsed.errors || []).map(e => ({ ...e, kind: 'proposal' })),
      ...(parsed.toolErrors || []).map(e => ({ ...e, kind: 'tool' })),
      ...(parsed.planErrors || []).map(e => ({ ...e, kind: 'plan' })),
    ];
    assistantMsg._continuation = loopResult.canContinue ? loopResult.continuation : null;
    assistantMsg._readLorePins = Array.isArray(loopResult.readLorePins) ? [...loopResult.readLorePins] : [];
    assistantMsg._readItemPins = Array.isArray(loopResult.readItemPins) ? [...loopResult.readItemPins] : [];
    assistantMsg.loopMeta = {
      callsUsed: loopResult.callsUsed,
      attemptsUsed: Number(loopResult.attemptsUsed) || Number(loopResult.callsUsed) || 1,
      maxCalls: loopResult.maxCalls,
      totalPromptChars: loopResult.totalPromptChars,
      budgetTrimmedNotes: loopResult.budgetTrimmedNotes || [],
      pipeline: loopResult.pipeline || null,
      toolRuns: loopResult.toolRuns,
      repairedCount: loopResult.repairedCount,
      repairHistory: loopResult.repairHistory || [],
      loadedSkillIds: loopResult.loadedSkillIds,
      autoAttachedSkillIds: loopResult.autoAttachedSkillIds || [],
      twoTier: loopResult.twoTier || null,
      steps: loopResult.steps,
    };

    assistantMsg.proposals = [...preservedCards];
    for (const entry of previewedProposals) {
      if (entry && entry.existingItem) {
        if (!assistantMsg.proposals.includes(entry.existingItem)) {
          assistantMsg.proposals.push(entry.existingItem);
        }
        continue;
      }
      const { proposal: prop, preview } = entry;
      if (preserveApplied) {
        const sig = this._proposalDedupSignature(prop);
        if (sig && appliedSigs.has(sig)) continue;
      }
      const resolvedPinnedTarget = preview.target ? JSON.parse(JSON.stringify(preview.target)) : finalPinnedCtx;
      if (resolvedPinnedTarget && !resolvedPinnedTarget.directFocus && finalPinnedCtx && typeof finalPinnedCtx === 'object') {
        const rb = finalPinnedCtx.requestBinding || null;
        resolvedPinnedTarget.directFocus = finalPinnedCtx.directFocus
          ? { ...finalPinnedCtx.directFocus }
          : (finalPinnedCtx.targetKind
              ? {
                  targetKind: finalPinnedCtx.targetKind,
                  fieldKey: finalPinnedCtx.fieldKey ?? null,
                  loreIndex: finalPinnedCtx.loreIndex ?? null,
                  loreScope: finalPinnedCtx.loreScope ?? null,
                  moduleIndex: finalPinnedCtx.moduleIndex ?? null,
                  regexIndex: finalPinnedCtx.regexIndex ?? null,
                  personaIndex: finalPinnedCtx.personaIndex ?? null,
                  greetingIndex: finalPinnedCtx.greetingIndex ?? null,
                  ...(rb?.charId ? { charId: rb.charId } : {}),
                  ...(Number.isInteger(rb?.charIndex) ? { charIndex: rb.charIndex } : {}),
                  ...(rb?.chatId ? { chatId: rb.chatId } : {}),
                  ...(Number.isInteger(rb?.chatIndex) ? { chatIndex: rb.chatIndex } : {}),
                  ...(rb?.moduleId ? { moduleId: rb.moduleId } : {}),
                  ...(rb?.pinnedLore && rb.pinnedLoreKind === finalPinnedCtx.targetKind
                    ? { pinnedLore: JSON.parse(JSON.stringify(rb.pinnedLore)), pinnedLoreKind: rb.pinnedLoreKind }
                    : {}),
                }
              : undefined);
      }
      assistantMsg.proposals.push({
        cardKey: `card-${++this._cardSeq}`,
        proposal: prop,
        preview,
        pinnedTarget: resolvedPinnedTarget,
        hostBinding: preview.hostBinding ? JSON.parse(JSON.stringify(preview.hostBinding)) : null,
        ...(preview.cbsChatBinding ? { cbsChatBinding: JSON.parse(JSON.stringify(preview.cbsChatBinding)) } : {}),
        applied: false,
        undoId: null,
        bindToCurrentChat: Boolean(prop.bindToCurrentChat),
        useInCurrentChat: Boolean(prop.useInCurrentChat),
        enableInCurrentChat: Boolean(prop.enableInCurrentChat),
        enableGlobally: Boolean(prop.enableGlobally),
        destructiveConfirmed: false,
        statusMessage: '',
        unknownKeys: findUnknownProposalKeys(prop),
      });
    }
  }

  async continueLastTurn(msg, { extraCalls = 2 } = {}) {
    if (this.busy || !msg || !msg._continuation) return;
    this._unlockNotificationAudio();
    const continuation = msg._continuation;
    const nextMax = (Number(continuation.callsUsed) || 1) + extraCalls;
    const prevSnapshot = {
      content: msg.content,
      rawText: msg.rawText,
      proposals: Array.isArray(msg.proposals) ? [...msg.proposals] : [],
      readLorePins: Array.isArray(msg._readLorePins) ? JSON.parse(JSON.stringify(msg._readLorePins)) : [],
      readItemPins: Array.isArray(msg._readItemPins) ? JSON.parse(JSON.stringify(msg._readItemPins)) : [],
      parseErrors: msg.parseErrors,
      loopMeta: msg.loopMeta,
    };

    msg.streaming = true;
    msg.error = '';
    msg.continueError = '';
    msg.progressLabel = `${(Number(continuation.callsUsed) || 1) + 1}/${nextMax} · 이어서 탐색 중...`;
    this.busy = true;
    const initNearBottom = this._isChatNearBottom();
    this.render();
    this.scrollChatToBottom({ force: false, wasNearBottom: initNearBottom });

    let lastChunkRenderAt = 0;
    let chunkRenderTimer = null;
    const flushChunkRender = () => {
      chunkRenderTimer = null;
      lastChunkRenderAt = Date.now();
      const wasNearBottom = this._isChatNearBottom();
      if (!this.updateStreamingBody(msg)) this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
    };

    const job = {
      cancelled: false,
      cancelReason: '',
      _activeStop: null,
      stop(reason = '사용자가 요청을 중단했습니다.') {
        this.cancelled = true;
        this.cancelReason = reason;
        if (typeof this._activeStop === 'function') this._activeStop(reason);
      },
      onChunk: (partial) => {
        msg.content = partial;
        msg.rawText = partial;
        const throttleMs = this._streamThrottleMs(partial.length);
        const elapsed = Date.now() - lastChunkRenderAt;
        if (elapsed >= throttleMs) {
          if (chunkRenderTimer) {
            clearTimeout(chunkRenderTimer);
            chunkRenderTimer = null;
          }
          flushChunkRender();
        } else if (!chunkRenderTimer) {
          chunkRenderTimer = setTimeout(flushChunkRender, throttleMs - elapsed);
        }
      },
    };
    this.currentJob = job;

    try {
      const attachedTextFiles = this.collectRecentAttachedTextFiles(this.messages, []);
      const loopResult = await continueAgentLoop({
        api: this.api,
        adapter: this.adapter,
        continuation,
        extraCalls,
        callModel: callRisuModel,
        modelOptions: { mode: this.settings.modelMode, timeoutSeconds: this.settings.timeoutSeconds },
        discoveryModelOptions: this._getDiscoveryModelOptions(),
        job,
        maxRequestChars: this.settings.maxRequestChars,
        pipelineLimits: { maxTotalCalls: DEFAULT_PIPELINE_LIMITS.maxTotalCalls },
        confirmLargePlan: this.settings.confirmLargePlan !== false,
        onConfirmPlan: async (overview) => {
          if (chunkRenderTimer) {
            clearTimeout(chunkRenderTimer);
            chunkRenderTimer = null;
          }
          const targetLine = overview.targetLabel
            ? `\n대상: ${overview.targetLabel} (${overview.targetChars.toLocaleString()}자)`
            : '';
          return await this.askConfirm({
            title: overview.isReconfirm ? '다단계 작업 단계 변경 확인' : '대용량 다단계 작업 진행 확인',
            message: `${overview.modeLabel}: "${overview.goal}"\n${overview.stageBreakdownText}${targetLine}`,
            detail: `${overview.reason ? `${overview.reason}\n` : ''}${overview.safetyNote}`,
            confirmLabel: `진행 (${overview.plannedTotalCalls}회 호출)`,
            tone: 'ok',
          });
        },
        toolContext: {
          allowFetchLog: false,
          attachedFetchLog: null,
          attachedFiles: attachedTextFiles,
          isCancelled: () => Boolean(job.cancelled),
        },
        onProgress: (info) => {
          msg.progressLabel = info?.label || '이어서 탐색 중...';
          const statusStages = new Set(['tools', 'repair', 'confirm_plan']);
          if (statusStages.has(info?.stage)) {
            if (chunkRenderTimer) {
              clearTimeout(chunkRenderTimer);
              chunkRenderTimer = null;
            }
            msg.content = info.label;
          }
          const wasNearBottom = this._isChatNearBottom();
          this.render();
          this.scrollChatToBottom({ force: false, wasNearBottom });
        },
      });
      this._applyLoopResultToMessage(msg, loopResult, { preserveApplied: true });
      msg._notifyPending = !job.cancelled;
    } catch (err) {
      msg.streaming = false;
      msg.progressLabel = '';
      msg.content = prevSnapshot.content;
      msg.rawText = prevSnapshot.rawText;
      msg.proposals = prevSnapshot.proposals;
      msg._readLorePins = prevSnapshot.readLorePins;
      msg._readItemPins = prevSnapshot.readItemPins;
      msg.parseErrors = prevSnapshot.parseErrors;
      msg.loopMeta = prevSnapshot.loopMeta;
      msg._continuation = continuation;
      msg.error = '';
      if (job.cancelled) {
        msg.continueError = '';
        this.showToast('이어서 탐색을 중단했습니다.');
      } else {
        msg.continueError = err?.message || String(err);
        this.showToast('이어서 탐색 실패 (기존 답변과 적용 카드를 보존했습니다)');
      }
    } finally {
      const shouldNotify = Boolean(msg._notifyPending);
      delete msg._notifyPending;
      if (chunkRenderTimer) clearTimeout(chunkRenderTimer);
      this.busy = false;
      this.currentJob = null;
      await this.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
      const wasNearBottom = this._isChatNearBottom();
      this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
      this._flushDeferredFocusRender();
      if (shouldNotify) {
        await this._notifyLlmComplete(msg, { kind: 'continue_search' });
      }
    }
  }

  /**
   * Seamlessly continues a long assistant response inside the SAME message bubble up to
   * MAX_ASSISTANT_RESPONSE_CHARS (100,000 chars), even if a single provider call or RisuAI's
   * db.maxResponse stopped early. Preserves prior output and applied cards on error/cancel.
   */
  async continueAssistantOutput(msg) {
    if (this.busy || !msg || msg.role !== 'assistant' || msg.streaming || msg.error) return;
    this._unlockNotificationAudio();
    const baseRaw = String(msg.rawText || msg.content || '');
    const baseContent = String(msg.content || '');
    if (!baseRaw.trim()) return;
    if (baseRaw.length >= MAX_ASSISTANT_RESPONSE_CHARS) {
      this.showToast(`이미 최대 답변 길이(${MAX_ASSISTANT_RESPONSE_CHARS.toLocaleString()}자)에 도달했습니다.`);
      return;
    }

    const msgIdx = this.messages.indexOf(msg);
    if (msgIdx === -1) return;
    const prevUserMsg = msgIdx > 0 && this.messages[msgIdx - 1]?.role === 'user'
      ? this.messages[msgIdx - 1]
      : null;
    const priorBeforeTurn = prevUserMsg ? this.messages.slice(0, msgIdx - 1) : this.messages.slice(0, msgIdx);
    const prevUserText = String(prevUserMsg?.rawText || prevUserMsg?.content || '이전 요청에 이어서 답변해 주세요.');

    const prevSnapshot = {
      content: msg.content,
      rawText: msg.rawText,
      proposals: Array.isArray(msg.proposals) ? [...msg.proposals] : [],
      readLorePins: Array.isArray(msg._readLorePins) ? JSON.parse(JSON.stringify(msg._readLorePins)) : [],
      readItemPins: Array.isArray(msg._readItemPins) ? JSON.parse(JSON.stringify(msg._readItemPins)) : [],
      parseErrors: msg.parseErrors,
      loopMeta: msg.loopMeta,
      continueError: msg.continueError,
    };

    msg.streaming = true;
    msg.error = '';
    msg.continueError = '';
    msg.progressLabel = `이어서 출력 중... (현재 ${baseContent.length.toLocaleString()}자)`;
    this.busy = true;
    const initNearBottom = this._isChatNearBottom();
    this.render();
    this.scrollChatToBottom({ force: false, wasNearBottom: initNearBottom });

    let lastChunkRenderAt = 0;
    let chunkRenderTimer = null;
    const flushChunkRender = () => {
      chunkRenderTimer = null;
      lastChunkRenderAt = Date.now();
      const wasNearBottom = this._isChatNearBottom();
      if (!this.updateStreamingBody(msg)) this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
    };

    const job = {
      cancelled: false,
      cancelReason: '',
      _activeStop: null,
      stop(reason = '사용자가 요청을 중단했습니다.') {
        this.cancelled = true;
        this.cancelReason = reason;
        if (typeof this._activeStop === 'function') this._activeStop(reason);
      },
      onChunk: (partial) => {
        const nextText = baseContent + partial;
        msg.content = nextText;
        msg.rawText = baseRaw + partial;
        msg.progressLabel = `이어서 출력 중... (${nextText.length.toLocaleString()}자)`;
        const throttleMs = this._streamThrottleMs(nextText.length);
        const elapsed = Date.now() - lastChunkRenderAt;
        if (elapsed >= throttleMs) {
          if (chunkRenderTimer) {
            clearTimeout(chunkRenderTimer);
            chunkRenderTimer = null;
          }
          flushChunkRender();
        } else if (!chunkRenderTimer) {
          chunkRenderTimer = setTimeout(flushChunkRender, throttleMs - elapsed);
        }
      },
    };
    this.currentJob = job;

    try {
      const savedBinding = msg._requestBinding || msg.proposals?.[0]?.hostBinding || null;
      const savedCtx = msg._requestCtx ? JSON.parse(JSON.stringify(msg._requestCtx)) : null;
      let ctx;
      let targetSnapshot;
      if (savedBinding && savedCtx) {
        const contKind = String(savedCtx.targetKind || '');
        const contModIdx = Number.isInteger(savedCtx.moduleIndex) && savedCtx.moduleIndex >= 0 ? savedCtx.moduleIndex : null;
        const contScope = (contKind === 'chat_note' || contKind === 'chat_input' || contKind === 'chat_message' || contKind === 'chat_lorebook')
          ? 'chat'
          : contKind.startsWith('module_')
            ? (this.adapter.selectEffectiveModuleBinding(savedBinding, contModIdx) ? 'module' : 'none')
            : (contKind === 'config' || contKind === 'persona' || contKind === 'plugin_v3')
              ? 'none'
              : 'character';
        if (contScope !== 'none') {
          const check = await this.adapter.validateRequestBinding(
            savedBinding,
            contScope,
            '이어서 출력',
            contScope === 'module' && contModIdx !== null ? { moduleIndex: contModIdx } : {}
          );
          if (!check.ok) throw new Error(check.error);
        }
        ctx = savedCtx;
        targetSnapshot = await this.adapter.readTargetSnapshot(ctx, { requestBinding: savedBinding });
        if (!targetSnapshot.ok && targetSnapshot.code === 'TARGET_CHANGED') {
          throw new Error(targetSnapshot.reason || '요청 처리 중 대상이 변경되어 이어서 출력을 중단했습니다.');
        }
      } else {
        await this.refreshContextSnapshot({ forceChatList: false });
        ctx = JSON.parse(JSON.stringify(this.getEffectiveContext()));
        targetSnapshot = this.activeSnapshot
          ? JSON.parse(JSON.stringify(this.activeSnapshot))
          : await this.adapter.readTargetSnapshot(ctx);
      }
      let effectiveBinding = savedBinding
        ? JSON.parse(JSON.stringify(savedBinding))
        : (targetSnapshot?.hostBinding ? JSON.parse(JSON.stringify(targetSnapshot.hostBinding)) : null);
      if (!savedBinding) {
        const contActiveIdentity = await this.adapter.captureActiveRequestBinding();
        if (!effectiveBinding) {
          effectiveBinding = contActiveIdentity;
        } else if (contActiveIdentity && !effectiveBinding.crossCharacter && !effectiveBinding.crossChat) {
          if (!effectiveBinding.charId && contActiveIdentity.charId) effectiveBinding.charId = contActiveIdentity.charId;
          if (effectiveBinding.charName === undefined && contActiveIdentity.charName !== undefined) {
            effectiveBinding.charName = contActiveIdentity.charName;
          }
          if (!Number.isInteger(effectiveBinding.charIndex) && Number.isInteger(contActiveIdentity.charIndex)) {
            effectiveBinding.charIndex = contActiveIdentity.charIndex;
          }
          if (!effectiveBinding.chatId && contActiveIdentity.chatId) effectiveBinding.chatId = contActiveIdentity.chatId;
          if (!effectiveBinding.chatId && !effectiveBinding.chatFingerprint && contActiveIdentity.chatFingerprint) {
            effectiveBinding.chatFingerprint = JSON.parse(JSON.stringify(contActiveIdentity.chatFingerprint));
            effectiveBinding.chatExactUniqueAtCapture = contActiveIdentity.chatExactUniqueAtCapture;
          }
          if (!Number.isInteger(effectiveBinding.chatIndex) && Number.isInteger(contActiveIdentity.chatIndex)) {
            effectiveBinding.chatIndex = contActiveIdentity.chatIndex;
          }
          if (!effectiveBinding.selectedPersonaAtRequest && contActiveIdentity.selectedPersonaAtRequest) {
            effectiveBinding.selectedPersonaAtRequest = JSON.parse(JSON.stringify(contActiveIdentity.selectedPersonaAtRequest));
          }
          if (
            contActiveIdentity.noActiveCharacterAtRequest &&
            !effectiveBinding.charId &&
            !(Number.isInteger(effectiveBinding.charIndex) && effectiveBinding.charIndex >= 0) &&
            effectiveBinding.charName === undefined
          ) {
            effectiveBinding.noActiveCharacterAtRequest = true;
          }
        }
      }
      const budget = Math.max(Number(this.settings.maxRequestChars) || DEFAULT_MAX_REQUEST_CHARS, 48000);
      const tailBudget = Math.min(24000, Math.floor(budget * 0.35));
      const assistantTail = baseRaw.length > tailBudget
        ? `[직전 응답 앞부분 ${(baseRaw.length - tailBudget).toLocaleString()}자 생략 — 아래 마지막 내용에 이어서 출력하세요]\n${baseRaw.slice(-tailBudget)}`
        : baseRaw;
      const contInstruction =
        '직전 응답이 길어서 아직 끝나지 않았습니다. 바로 위 마지막 문장·코드 바로 뒤부터 앞부분을 반복하지 말고 자연스럽게 이어서 출력해 주세요.';

      const userBudget = Math.max(4000, budget - assistantTail.length - contInstruction.length - 10000);
      let effectiveUserText = prevUserText;
      if (prevUserText.length > userBudget) {
        const headLen = Math.floor(userBudget * 0.65);
        const tailLen = Math.max(800, userBudget - headLen - 64);
        effectiveUserText =
          `${prevUserText.slice(0, headLen)}\n... (원본 요청 중간 ${(prevUserText.length - headLen - tailLen).toLocaleString()}자 생략) ...\n${prevUserText.slice(-tailLen)}`;
      }

      const assembled = await this.assembleRequestPayload(ctx, priorBeforeTurn, effectiveUserText, {
        enableTools: false,
        allowFetchLog: false,
        userAttachments: [],
        snapshot: targetSnapshot,
        requestBinding: effectiveBinding,
      });
      if (assembled.issues && assembled.issues.length > 0) {
        throw new Error('프리셋 요청 점검에서 중단되었습니다:\n- ' + assembled.issues.join('\n- '));
      }

      let contMessages = [
        ...assembled.messages,
        { role: 'assistant', content: assistantTail },
        { role: 'user', content: contInstruction },
      ];
      const measureMsgs = (arr) => arr.reduce((sum, m) => sum + String(m?.content || '').length, 0);
      let contTrimmed = false;
      while (measureMsgs(contMessages) > budget && contMessages.length > 4) {
        const dropAt = contMessages[0]?.role === 'system' ? 1 : 0;
        if (dropAt >= contMessages.length - 3) break;
        contMessages.splice(dropAt, 1);
        contTrimmed = true;
      }
      // M3: Enforce the exact `maxRequestChars` ceiling across the complete continuation payload
      // while strictly keeping the trailing continuation instruction intact.
      if (measureMsgs(contMessages) > budget) {
        const tailMsg = contMessages[contMessages.length - 2];
        const instrMsg = contMessages[contMessages.length - 1];
        const baseMsgs = contMessages.slice(0, -2);
        const reservedTail = String(tailMsg?.content || '').length + String(instrMsg?.content || '').length;
        const baseBudget = Math.max(8000, budget - reservedTail);
        const budgetedBase = enforceRequestCharBudget(baseMsgs, baseBudget);
        contMessages = [...budgetedBase.messages, tailMsg, instrMsg];
        if (budgetedBase.trimmed) contTrimmed = true;
        if (measureMsgs(contMessages) > budget) {
          const excess = measureMsgs(contMessages) - budget;
          const tailStr = String(tailMsg?.content || '');
          const nextTailLen = Math.max(1200, tailStr.length - excess);
          if (nextTailLen < tailStr.length) {
            const prefix = '[직전 응답 앞부분 생략 — 아래 마지막 내용에 이어서 출력하세요]\n';
            const keepSlice = Math.max(200, nextTailLen - prefix.length);
            contMessages[contMessages.length - 2] = {
              ...tailMsg,
              content: `${prefix}${tailStr.slice(-keepSlice)}`.slice(0, nextTailLen),
            };
            contTrimmed = true;
          }
        }
        if (measureMsgs(contMessages) > budget) {
          const finalBudgeted = enforceRequestCharBudget(contMessages, budget);
          contMessages = finalBudgeted.messages;
          if (finalBudgeted.trimmed) contTrimmed = true;
        }
      }

      const addition = await callRisuModel(
        this.api,
        contMessages,
        { mode: this.settings.modelMode, timeoutSeconds: this.settings.timeoutSeconds },
        job
      );
      if (job.cancelled) {
        throw new Error(job.cancelReason || '사용자가 요청을 중단했습니다.');
      }
      const addStr = String(addition ?? '');
      if (!addStr) {
        msg.streaming = false;
        msg.progressLabel = '';
        msg.content = prevSnapshot.content;
        msg.rawText = prevSnapshot.rawText;
        msg.proposals = prevSnapshot.proposals;
        msg._readLorePins = prevSnapshot.readLorePins;
        msg._readItemPins = prevSnapshot.readItemPins;
        msg.parseErrors = prevSnapshot.parseErrors;
        msg.loopMeta = prevSnapshot.loopMeta;
        this.showToast('이어서 출력할 추가 내용이 없습니다.');
        return;
      }

      const combinedRaw = baseRaw + addStr;
      const parsed = parseAssistantReply(combinedRaw);
      const pinnedCtx = JSON.parse(JSON.stringify(targetSnapshot?.target ? { ...ctx, ...targetSnapshot.target } : ctx));
      pinnedCtx.greetingsShownFull = assembled.greetingsShownFull || [];
      pinnedCtx.fieldsShownFull = assembled.fieldsShownFull || [];
      pinnedCtx.itemsShownFull = assembled.itemsShownFull || [];
      pinnedCtx.contentTruncated = Boolean(assembled.contentTruncated);
      pinnedCtx.strictEntryBoundLore = true;
      pinnedCtx._activeUnlock = assembled._activeUnlock || { fields: [], greetings: [], items: [] };
      if (effectiveBinding) {
        pinnedCtx.requestBinding = JSON.parse(JSON.stringify(effectiveBinding));
      }

      const contTracking = createReadTrackingState({
        pinnedCtx,
        unlockEvidence: assembled._unlockEvidence || null,
        readLorePins: assembled.initialReadLorePins || [],
        readItemPins: assembled.initialReadItemPins || [],
      });
      const contTracked = reconcileTrackingStateForMessages(contTracking, pinnedCtx, contMessages, {
        activeSnapshotText: targetSnapshot?.ok ? String(targetSnapshot.content ?? '') : '',
        mutateTracking: true,
      });
      if (contTrimmed) {
        const dropUnverifiedRec = reconcileFullTextUnlocks(contMessages, {
          fieldsShownFull: pinnedCtx.fieldsShownFull,
          greetingsShownFull: pinnedCtx.greetingsShownFull,
          itemsShownFull: pinnedCtx.itemsShownFull,
          unlockEvidence: assembled._unlockEvidence || null,
          activeSnapshotText: targetSnapshot?.ok ? String(targetSnapshot.content ?? '') : '',
          activeUnlock: assembled._activeUnlock || null,
          contentTruncated: Boolean(pinnedCtx.contentTruncated),
          dropUnverified: true,
        });
        pinnedCtx.greetingsShownFull = dropUnverifiedRec.greetingsShownFull;
        pinnedCtx.fieldsShownFull = dropUnverifiedRec.fieldsShownFull;
        pinnedCtx.itemsShownFull = dropUnverifiedRec.itemsShownFull;
        pinnedCtx.contentTruncated = dropUnverifiedRec.contentTruncated;
      }

      // Merge Turn-1 pins with continuation pins (flagging same-index divergence so
      // _resolveInFlightPinnedLore fails closed with TARGET_CHANGED on any newly emitted proposal!)
      const mergedContPins = [...prevSnapshot.readLorePins];
      for (const np of contTracked.effectiveReadLorePins || []) {
        if (!np || typeof np !== 'object') continue;
        const sameSlotPrev = mergedContPins.filter(ep =>
          ep &&
          ep.targetKind === np.targetKind &&
          ep.pinnedLore?.originalIndex === np.pinnedLore?.originalIndex
        );
        const alreadySame = sameSlotPrev.some(ep => sameLorePinEntry(ep.pinnedLore, np.pinnedLore));
        if (alreadySame) continue;
        const conflictsPrior = sameSlotPrev.some(ep => !sameLorePinEntry(ep.pinnedLore, np.pinnedLore));
        mergedContPins.push(conflictsPrior ? { ...np, conflictWithPrior: true } : np);
      }

      // Merge Turn-1 item pins with continuation item pins via shared mergeReadItemPins
      // (preserving overflow sentinels and flagging same-slot divergence as conflictWithPrior).
      const mergedContItemPins = mergeReadItemPins(
        prevSnapshot.readItemPins,
        assembled.initialReadItemPins || [],
        { requestBinding: effectiveBinding }
      );

      // Preserve ALL existing Turn-1 proposals (regular, chunked_rewrite, batch_proposals — applied
      // or unapplied) along with their original hostBinding / pins, and only preview genuinely new
      // proposals that appeared in the continuation output.
      const existingSigCounts = new Map();
      const previewedProposals = [];
      for (const existingItem of prevSnapshot.proposals || []) {
        previewedProposals.push({ existingItem });
        const sig = this._proposalDedupSignature(existingItem?.proposal);
        if (sig) existingSigCounts.set(sig, (existingSigCounts.get(sig) || 0) + 1);
      }

      for (const prop of parsed.proposals) {
        const sig = this._proposalDedupSignature(prop);
        const remaining = sig ? (existingSigCounts.get(sig) || 0) : 0;
        if (remaining > 0) {
          existingSigCounts.set(sig, remaining - 1);
          continue;
        }
        let preview;
        try {
          preview = await this.adapter.previewProposal(
            prop,
            pinnedCtx,
            {
              ...(effectiveBinding ? { requestBinding: effectiveBinding } : {}),
              ...(mergedContPins.length > 0 ? { readLorePins: mergedContPins } : {}),
              ...(mergedContItemPins.length > 0 ? { readItemPins: mergedContItemPins } : {}),
            }
          );
        } catch (err) {
          preview = { ok: false, error: err?.message || String(err), target: pinnedCtx };
        }
        previewedProposals.push({ proposal: prop, preview, readLorePins: mergedContPins, readItemPins: mergedContItemPins });
      }

      const prevMeta = prevSnapshot.loopMeta || { callsUsed: 1, maxCalls: this.getEffectiveMaxCalls() };
      this._applyLoopResultToMessage(msg, {
        rawReply: combinedRaw,
        parsed,
        previewedProposals,
        pinnedCtx,
        readLorePins: mergedContPins,
        readItemPins: mergedContItemPins,
        canContinue: false,
        continuation: null,
        callsUsed: (Number(prevMeta.callsUsed) || 1) + 1,
        attemptsUsed: (Number(prevMeta.attemptsUsed) || Number(prevMeta.callsUsed) || 1) + 1,
        maxCalls: Math.max((Number(prevMeta.callsUsed) || 1) + 1, Number(prevMeta.maxCalls) || 1),
        totalPromptChars: measureMsgs(contMessages),
        budgetTrimmedNotes: prevMeta.budgetTrimmedNotes || [],
        pipeline: prevMeta.pipeline || null,
        toolRuns: prevMeta.toolRuns || [],
        repairedCount: prevMeta.repairedCount || 0,
        repairHistory: prevMeta.repairHistory || [],
        loadedSkillIds: prevMeta.loadedSkillIds || [],
        autoAttachedSkillIds: prevMeta.autoAttachedSkillIds || [],
        twoTier: prevMeta.twoTier || null,
        steps: prevMeta.steps || [],
      }, { preserveApplied: true });
      this.showToast(`이어서 ${addStr.length.toLocaleString()}자를 추가했습니다 (총 ${msg.content.length.toLocaleString()}자).`);
      msg._notifyPending = !job.cancelled;
    } catch (err) {
      msg.streaming = false;
      msg.progressLabel = '';
      msg.content = prevSnapshot.content;
      msg.rawText = prevSnapshot.rawText;
      msg.proposals = prevSnapshot.proposals;
      msg._readLorePins = prevSnapshot.readLorePins;
      msg._readItemPins = prevSnapshot.readItemPins;
      msg.parseErrors = prevSnapshot.parseErrors;
      msg.loopMeta = prevSnapshot.loopMeta;
      msg.error = '';
      if (job.cancelled) {
        msg.continueError = prevSnapshot.continueError || '';
        this.showToast('이어서 출력을 중단했습니다 (기존 답변을 보존했습니다).');
      } else {
        msg.continueError = err?.message || String(err);
        this.showToast(`이어서 출력 실패 (기존 답변을 보존했습니다): ${msg.continueError}`);
      }
    } finally {
      const shouldNotify = Boolean(msg._notifyPending);
      delete msg._notifyPending;
      if (chunkRenderTimer) clearTimeout(chunkRenderTimer);
      this.busy = false;
      this.currentJob = null;
      await this.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
      const wasNearBottom = this._isChatNearBottom();
      this.render();
      this.scrollChatToBottom({ force: false, wasNearBottom });
      this._flushDeferredFocusRender();
      if (shouldNotify) {
        await this._notifyLlmComplete(msg, { kind: 'continue_reply', skipPanelToast: true });
      }
    }
  }

  _renderContinueBar(msg) {
    if (!msg?._continuation || msg.streaming || msg.error || this.busy) return null;
    const cont = msg._continuation;
    const isRepair = cont.reason === 'needs_repair';
    const pendingCount = Array.isArray(cont.pendingToolCalls) ? cont.pendingToolCalls.length : 0;
    const hintText = isRepair
      ? '호출 상한에 도달해 제안 오류 수정을 마무리하지 못했습니다.'
      : pendingCount > 0
        ? `대기 중인 읽기 도구 ${pendingCount}건을 즉시 실행해 탐색을 이어갑니다.`
        : '추가 탐색이 가능합니다.';
    const btnLabel = isRepair ? '🔧 이어서 오류 수정 (+2회)' : '🔍 이어서 더 찾기 (+2회)';
    return h(this.doc, 'div', { class: 'rh-continue-bar' },
      msg.continueError && h(this.doc, 'div', { class: 'rh-continue-error' }, `⚠️ 이전 이어가기 실패: ${msg.continueError}`),
      h(this.doc, 'span', { class: 'rh-continue-hint' }, hintText),
      h(this.doc, 'button', {
        type: 'button',
        class: 'rh-btn primary rh-btn-continue-loop',
        onclick: () => this.continueLastTurn(msg, { extraCalls: 2 }),
      }, btnLabel)
    );
  }

  async _getMentionCatalog({ force = false } = {}) {
    const now = Date.now();
    if (!force && Array.isArray(this._mentionCatalog) && now - this._mentionCatalogAt < 5000) {
      return this._mentionCatalog;
    }
    if (!force && this._mentionCatalogPromise) return await this._mentionCatalogPromise;
    this._mentionCatalogPromise = collectWorkspaceMentionCatalog(this.adapter)
      .then((items) => {
        this._mentionCatalog = items;
        this._mentionCatalogAt = Date.now();
        return items;
      })
      .catch(() => this._mentionCatalog || [])
      .finally(() => {
        this._mentionCatalogPromise = null;
      });
    return await this._mentionCatalogPromise;
  }

  _closeAutocomplete({ surface = null, syncSize = true } = {}) {
    const wasOpen = Boolean(this._acState?.open);
    const prevSurface = this._acState?.surface || null;
    if (surface && prevSurface && prevSurface !== surface) return;
    this._acState = { open: false, surface: null, trigger: null, items: [], selectedIndex: 0 };
    const slot = this.doc.querySelector(
      prevSurface === 'quick' ? '.rh-quick-ac-slot' : '.rh-composer-ac-slot'
    ) || this.doc.querySelector('.rh-ac-slot');
    if (slot) slot.textContent = '';
    if (wasOpen && syncSize && prevSurface === 'quick') {
      this._syncQuickAskFrameSize();
    }
  }

  _updateAutocompleteFromInput(surface, inputEl) {
    if (!inputEl) return;
    const val = String(inputEl.value ?? '');
    const cursorPos = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : val.length;
    const trigger = detectActiveMentionTrigger(val, cursorPos);
    if (!trigger) {
      this._closeAutocomplete({ surface, syncSize: true });
      return;
    }

    if (trigger.type === 'skill') {
      const items = buildSkillPickerItems(this.adapter?.getCapabilities?.() || null, trigger.query, 8);
      this._acState = {
        open: items.length > 0,
        surface,
        trigger,
        items,
        selectedIndex: 0,
      };
      this._renderAutocompletePopover(surface, inputEl);
      return;
    }

    // Target (@) autocomplete: render immediately from cache if present, and refresh async
    if (Array.isArray(this._mentionCatalog)) {
      const items = buildTargetPickerItems(this._mentionCatalog, trigger.query, 8);
      this._acState = {
        open: items.length > 0,
        surface,
        trigger,
        items,
        selectedIndex: 0,
      };
      this._renderAutocompletePopover(surface, inputEl);
    }

    this._getMentionCatalog().then((catalog) => {
      if (this._destroyed || !this.isOpen) return;
      const curVal = String(inputEl.value ?? '');
      const curPos = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : curVal.length;
      const liveTrigger = detectActiveMentionTrigger(curVal, curPos);
      if (!liveTrigger || liveTrigger.type !== 'target') return;
      const items = buildTargetPickerItems(catalog, liveTrigger.query, 8);
      this._acState = {
        open: items.length > 0,
        surface,
        trigger: liveTrigger,
        items,
        selectedIndex: Math.min(this._acState?.selectedIndex || 0, Math.max(0, items.length - 1)),
      };
      this._renderAutocompletePopover(surface, inputEl);
    }).catch(() => {});
  }

  _renderAutocompletePopover(surface, inputEl) {
    const slotSelector = surface === 'quick' ? '.rh-quick-ac-slot' : '.rh-composer-ac-slot';
    const slot = this.doc.querySelector(slotSelector);
    if (!slot) return;
    slot.textContent = '';

    const st = this._acState;
    if (!st?.open || st.surface !== surface || !Array.isArray(st.items) || st.items.length === 0) {
      if (surface === 'quick') this._syncQuickAskFrameSize();
      return;
    }

    const doc = this.doc;
    const isSkill = st.trigger?.type === 'skill';
    const pop = h(doc, 'div', {
      class: 'rh-ac-popover',
      role: 'listbox',
      'aria-label': isSkill ? '내장 스킬 자동완성' : '워크스페이스 대상 자동완성',
    },
      h(doc, 'div', { class: 'rh-ac-head' },
        h(doc, 'span', {}, isSkill ? '⚡ 스킬 지정 · 바로 양식 첨부 (/)' : '🎯 @ 자료 첨부 · 추가 모델 호출 없이 조회'),
        h(doc, 'span', {}, '↑↓ · Enter/Tab')
      ),
      h(doc, 'div', { class: 'rh-ac-list' },
        ...st.items.map((item, idx) =>
          h(doc, 'button', {
            type: 'button',
            class: `rh-ac-item${idx === st.selectedIndex ? ' active' : ''}`,
            'data-ac-insert': item.insert,
            onmousedown: (ev) => {
              ev.preventDefault?.();
            },
            onclick: (ev) => {
              ev.preventDefault?.();
              ev.stopPropagation?.();
              this._selectAutocompleteItem(surface, inputEl, item);
            },
          },
            h(doc, 'div', { class: 'rh-ac-row' },
              h(doc, 'span', { class: 'rh-ac-title' }, item.title),
              item.badge && h(doc, 'span', { class: 'rh-ac-badge' }, item.badge)
            ),
            item.subtitle && h(doc, 'div', { class: 'rh-ac-sub' }, item.subtitle)
          )
        )
      )
    );
    slot.appendChild(pop);
    try { pop.querySelector?.('.rh-ac-item.active')?.scrollIntoView?.({ block: 'nearest' }); } catch {}
    if (surface === 'quick') this._syncQuickAskFrameSize();
  }

  _selectAutocompleteItem(surface, inputEl, item) {
    if (!inputEl || !item) return;
    const trigger = this._acState?.trigger || detectActiveMentionTrigger(
      inputEl.value,
      typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : undefined
    );
    const applied = applyMentionSelection(inputEl.value, trigger, item.insert);
    inputEl.value = applied.value;
    if (surface === 'quick') {
      this.quickAskInput = applied.value;
    }
    try {
      if (typeof inputEl.setSelectionRange === 'function') {
        inputEl.setSelectionRange(applied.cursorPos, applied.cursorPos);
      }
      inputEl.focus?.();
    } catch {}
    this._closeAutocomplete({ surface, syncSize: true });
  }

  _handleAutocompleteKeydown(e, surface, inputEl) {
    const st = this._acState;
    if (!st?.open || st.surface !== surface || !Array.isArray(st.items) || st.items.length === 0) {
      return false;
    }
    if (e.isComposing || e.keyCode === 229) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault?.();
      st.selectedIndex = (st.selectedIndex + 1) % st.items.length;
      this._renderAutocompletePopover(surface, inputEl);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault?.();
      st.selectedIndex = (st.selectedIndex - 1 + st.items.length) % st.items.length;
      this._renderAutocompletePopover(surface, inputEl);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) return false;
      e.preventDefault?.();
      e.stopPropagation?.();
      const chosen = st.items[st.selectedIndex] || st.items[0];
      if (chosen) this._selectAutocompleteItem(surface, inputEl, chosen);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      this._closeAutocomplete({ surface, syncSize: true });
      return true;
    }
    return false;
  }

  _isModuleTarget(target, proposal = null) {
    const kind = target?.targetKind || '';
    if (kind.startsWith('module_')) return true;
    if (proposal?.scope === 'module') return true;
    return false;
  }

  _isModuleDomFillable(target, proposal = null) {
    if (!target) return false;
    if (
      proposal?.action === 'organize_lorebook' ||
      proposal?.action === 'create_lorebook' ||
      proposal?.action === 'delete_lorebook' ||
      proposal?.action === 'delete_regex' ||
      proposal?.action === 'create_module'
    ) {
      return false;
    }
    if (proposal?.action === 'upsert_regex' && (!Number.isInteger(proposal.regexIndex) || proposal.regexIndex < 0)) {
      return false;
    }
    if (target.targetKind === 'module_lorebook') {
      return (target.fieldKey || 'content') === 'content' && Number.isInteger(target.loreIndex) && target.loreIndex >= 0;
    }
    if (target.targetKind === 'module_lua') {
      return (target.fieldKey || 'code') === 'code';
    }
    if (target.targetKind === 'module_regex') {
      return (target.fieldKey || 'out') === 'out' && Number.isInteger(target.regexIndex) && target.regexIndex >= 0;
    }
    return false;
  }

  _hasModuleDomMismatch() {
    if (!this.tracker?.enabled) return false;
    const syncSnap = this._moduleSyncSnapshot();
    if (!syncSnap) return false;
    const snapTarget = syncSnap.target;
    if (!this._isModuleDomFillable(snapTarget)) return false;
    if (!this.detectedContext || this.detectedContext.screen !== 'module') return false;
    if (!this.detectedContext.freeTalk) {
      if (this.detectedContext.targetKind !== snapTarget.targetKind) return false;
      if (snapTarget.targetKind === 'module_lorebook' && this.detectedContext.loreIndex !== snapTarget.loreIndex) return false;
      if (snapTarget.targetKind === 'module_regex' && this.detectedContext.regexIndex !== snapTarget.regexIndex) return false;
    }

    const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim();
    const livePreview = norm(this.detectedContext.liveTextPreview || this.detectedContext.moduleDomHints?.textPreview || '');
    const dbContent = norm(this._moduleSyncText(syncSnap));
    if (!livePreview && !dbContent) return false;
    const dbPrefix = dbContent.slice(0, Math.min(dbContent.length, 600)).trim();
    const livePrefix = livePreview.slice(0, Math.min(livePreview.length, 600)).trim();
    if (!livePrefix) return false;
    return !dbPrefix.startsWith(livePrefix) && !livePrefix.startsWith(dbPrefix);
  }

  async syncOpenModuleEditor(target, text, { moduleId = null, hostBinding = null, expectedEntryPin = null } = {}) {
    if (!this.tracker?.enabled) {
      return { ok: false, reason: 'mainDom 권한이 없어 화면 입력칸에 채울 수 없습니다.' };
    }
    if (!this._isModuleDomFillable(target)) {
      return {
        ok: false,
        reason: '이 필드는 <input>/<textarea> 형식이라 Plugin v3 권한으로 직접 채울 수 없습니다. 하단 "모듈 수정" 버튼을 누르지 말고 다른 설정 탭을 다녀와 다시 열어 주세요.',
      };
    }

    // Shared open-editor safety boundary: refuse DOM writes whenever the open module list editor
    // was invalidated by deletion/reordering or belongs to a different entry than `expectedEntryPin`.
    const kind = target.targetKind;
    if (kind === 'module_lorebook' || kind === 'module_regex') {
      const scopeKey = this._moduleEditorScopeKey(target, hostBinding, moduleId);
      const bound = this._openModuleEditorBinding;
      if (bound && bound.scopeKey === scopeKey) {
        if (bound.invalidated) {
          return {
            ok: false,
            reason: bound.invalidReason || '모듈 항목이 삭제되었거나 순서가 변경되어 다른 항목 덮어쓰기를 막기 위해 입력칸 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.',
          };
        }
        const slotIndex = this._moduleEditorSlotIndex(target);
        if (expectedEntryPin && bound.entryPin && bound.slotIndex === slotIndex) {
          const sameId = bound.entryPin.id || expectedEntryPin.id
            ? Boolean(bound.entryPin.id && expectedEntryPin.id && String(bound.entryPin.id) === String(expectedEntryPin.id))
            : true;
          const sameFp = !bound.entryPin.id && !expectedEntryPin.id && bound.entryPin.fingerprint && expectedEntryPin.fingerprint
            ? (kind === 'module_lorebook'
                ? (bound.entryPin.fingerprint.comment === expectedEntryPin.fingerprint.comment &&
                   bound.entryPin.fingerprint.key === expectedEntryPin.fingerprint.key &&
                   bound.entryPin.fingerprint.mode === expectedEntryPin.fingerprint.mode)
                : (bound.entryPin.fingerprint.comment === expectedEntryPin.fingerprint.comment &&
                   bound.entryPin.fingerprint.inHash === expectedEntryPin.fingerprint.inHash &&
                   bound.entryPin.fingerprint.type === expectedEntryPin.fingerprint.type))
            : true;
          if (!sameId || !sameFp) {
            return {
              ok: false,
              reason: '열려 있는 모듈 입력칸의 항목과 채우려는 대상 항목이 달라 입력칸 채우기를 중단했습니다. 다른 설정 탭을 다녀와 모듈을 다시 열어 주세요.',
            };
          }
        }
      }
    }

    // Prevent filling into a different module if the user manually picked another module
    if (moduleId && this.detectedContext?.moduleDomHints) {
      try {
        const { modules, permissionDenied } = await this.adapter.readModules();
        if (!permissionDenied && Array.isArray(modules) && modules.length > 0) {
          const domMatch = resolveModuleIndex(modules, {
            targetKind: this.detectedContext.targetKind,
            fieldKey: this.detectedContext.fieldKey,
            loreIndex: this.detectedContext.loreIndex,
            regexIndex: this.detectedContext.regexIndex,
            liveTextPreview: this.detectedContext.liveTextPreview,
            moduleDomHints: this.detectedContext.moduleDomHints,
          });
          if (domMatch.matchedBy === 'dom_hints' && modules[domMatch.index]?.id && modules[domMatch.index].id !== moduleId) {
            return {
              ok: false,
              reason: '현재 RisuAI 화면에 열려 있는 모듈과 수정한 모듈이 달라 입력칸 채우기를 중단했습니다.',
            };
          }
        }
      } catch {}
    }

    const res = await this.tracker.syncModuleEditorDom({
      targetKind: target.targetKind,
      fieldKey: target.fieldKey,
      loreIndex: target.loreIndex,
      regexIndex: target.regexIndex,
      text: String(text ?? ''),
    });

    if (res.ok && this.detectedContext && this.detectedContext.screen === 'module') {
      const nextPreview = String(text ?? '').slice(0, 600);
      this.detectedContext.liveTextPreview = nextPreview;
      if (this.detectedContext.moduleDomHints) {
        this.detectedContext.moduleDomHints.textPreview = nextPreview;
      }
    }
    return res;
  }

  async _repreviewSiblingProposals(appliedItem) {
    const ownerMsg = this.messages.find(m => Array.isArray(m.proposals) && m.proposals.includes(appliedItem));
    if (!ownerMsg) return;
    const readLorePins = Array.isArray(ownerMsg._readLorePins) && ownerMsg._readLorePins.length > 0
      ? ownerMsg._readLorePins
      : null;
    const readItemPins = Array.isArray(ownerMsg._readItemPins) && ownerMsg._readItemPins.length > 0
      ? ownerMsg._readItemPins
      : null;
    for (const sibling of ownerMsg.proposals) {
      if (sibling === appliedItem || sibling.applied || sibling.preview?.ok) continue;
      // Strictly limit automatic sibling re-preview to prerequisite-missing dependency errors.
      // Never resurrect TARGET_CHANGED, TRUNCATED_OVERWRITE, conflict, or legacy failed proposals.
      if (sibling.preview?.repreviewable !== true || sibling.preview?.code !== 'DEPENDENCY_MISSING') continue;
      try {
        const expectedBinding = sibling.hostBinding || ownerMsg._requestBinding || null;
        const previewTarget = sibling.pinnedTarget || ownerMsg._requestCtx || {};
        const siblingReadPins = Array.isArray(sibling.readLorePins) && sibling.readLorePins.length > 0
          ? sibling.readLorePins
          : readLorePins;
        const siblingReadItemPins = Array.isArray(sibling.readItemPins) && sibling.readItemPins.length > 0
          ? sibling.readItemPins
          : readItemPins;
        const nextPreview = await this.adapter.previewProposal(
          sibling.proposal,
          previewTarget,
          {
            ...(expectedBinding ? { requestBinding: expectedBinding } : {}),
            ...(siblingReadPins ? { readLorePins: siblingReadPins } : {}),
            ...(siblingReadItemPins ? { readItemPins: siblingReadItemPins } : {}),
          }
        );
        if (nextPreview?.code === 'TARGET_CHANGED' || (expectedBinding && nextPreview?.hostBinding && !this._isSameHostBinding(expectedBinding, nextPreview.hostBinding))) {
          sibling.preview = {
            ...(nextPreview || {}),
            ok: false,
            code: 'TARGET_CHANGED',
            repreviewable: false,
            error: nextPreview?.error || '대상 항목이 변경되어 미리보기를 중단했습니다. 다시 요청해 주세요.',
          };
          continue;
        }
        sibling.preview = nextPreview;
        if (nextPreview.target) {
          sibling.pinnedTarget = JSON.parse(JSON.stringify(nextPreview.target));
        }
        if (nextPreview.hostBinding) {
          if (!expectedBinding || expectedBinding.fromProposalPin) {
            sibling.hostBinding = JSON.parse(JSON.stringify(nextPreview.hostBinding));
          }
        }
      } catch {}
    }
  }

  _advanceBatchChatBindings(appliedItem, transition) {
    if (!transition || !transition.beforeFingerprint || !transition.afterIdentity?.chatFingerprint) return;
    const ownerMsg = this.messages.find(m => Array.isArray(m.proposals) && m.proposals.includes(appliedItem));
    if (!ownerMsg) return;
    const beforeStr = JSON.stringify(transition.beforeFingerprint);
    const updateBinding = (b) => {
      if (!b || b.chatId || !b.chatFingerprint) return false;
      if (b.chatExactUniqueAtCapture === false) return false;
      if (b.charIndex !== transition.charIndex || b.chatIndex !== transition.chatIndex) return false;
      if ((b.charId ?? null) !== (transition.charId ?? null)) return false;
      if (!transition.charId && b.charName !== undefined && transition.charName !== undefined && b.charName !== transition.charName) {
        return false;
      }
      if (JSON.stringify(b.chatFingerprint) !== beforeStr) return false;
      b.chatFingerprint = JSON.parse(JSON.stringify(transition.afterIdentity.chatFingerprint));
      b.chatExactUniqueAtCapture = transition.afterIdentity.chatExactUniqueAtCapture;
      if (transition.afterIdentity.chatHeaderUniqueAtCapture !== undefined) {
        b.chatHeaderUniqueAtCapture = transition.afterIdentity.chatHeaderUniqueAtCapture;
      } else {
        delete b.chatHeaderUniqueAtCapture;
      }
      return true;
    };
    for (const sibling of ownerMsg.proposals) {
      if (sibling === appliedItem || sibling.applied) continue;
      if (sibling.hostBinding) {
        updateBinding(sibling.hostBinding);
        if (sibling.hostBinding.chatBinding) updateBinding(sibling.hostBinding.chatBinding);
      }
      if (sibling.preview?.hostBinding && sibling.preview.hostBinding !== sibling.hostBinding) {
        updateBinding(sibling.preview.hostBinding);
        if (sibling.preview.hostBinding.chatBinding) updateBinding(sibling.preview.hostBinding.chatBinding);
      }
    }
  }

  _advanceBatchModuleBindings(appliedItem, transition) {
    if (!transition || !transition.beforePin || !transition.afterPin) return;
    const ownerMsg = this.messages.find(m => Array.isArray(m.proposals) && m.proposals.includes(appliedItem));
    if (!ownerMsg) return;
    const beforeStr = JSON.stringify(transition.beforePin);
    const updateBinding = (b) => {
      if (!b || b.moduleId) return false;
      const curPin = b.pinnedModuleOwner || b.pinnedModuleLua;
      if (!curPin || curPin.exactUniqueAtCapture === false) return false;
      if (Number.isInteger(b.moduleIndex) && b.moduleIndex !== transition.moduleIndex) return false;
      if (JSON.stringify(curPin) !== beforeStr) return false;
      if (b.pinnedModuleOwner) b.pinnedModuleOwner = JSON.parse(JSON.stringify(transition.afterPin));
      if (b.pinnedModuleLua) b.pinnedModuleLua = JSON.parse(JSON.stringify(transition.afterPin));
      return true;
    };
    for (const sibling of ownerMsg.proposals) {
      if (sibling === appliedItem || sibling.applied) continue;
      if (sibling.hostBinding) updateBinding(sibling.hostBinding);
      if (sibling.preview?.hostBinding && sibling.preview.hostBinding !== sibling.hostBinding) {
        updateBinding(sibling.preview.hostBinding);
      }
    }
  }

  _isModuleEditorOpen() {
    return Boolean(this.detectedContext?.moduleEditorOpen || this.detectedContext?.moduleDomHints?.tab);
  }

  async applyProposalItem(item, { skipDeleteConfirm = false, advanceGroupBindings = false, fromGroup = false } = {}) {
    if (item._applying || item.applied || item.sent || (!fromGroup && this.applyingGroup)) return;
    const isPluginInstall = item.proposal?.action === 'upsert_plugin';
    const isMergeSplits = item.proposal?.action === 'control_dusk' && item.proposal?.method === 'memory.mergeSplits';
    if (isPluginInstall && fromGroup) return;
    if (item.proposal?.action === 'update_onboarding' && item.preview?.ok === false && item.preview?.code === 'TARGET_CHANGED') {
      item.statusMessage = `적용 실패: ${item.preview.error || '대상 캐릭터 검증 정보가 없습니다.'}`;
      this.showToast(item.statusMessage);
      this.render();
      return;
    }
    if (isPluginInstall && item.preview?.isNoop) {
      this.showToast('기존 설치 코드와 동일하여 저장할 변경 사항이 없습니다.');
      return;
    }
    if (isPluginInstall && item.preview?.canDirectInstall === false) {
      this.showToast(item.preview.directInstallReason || '이 호스트에서는 직접 설치를 지원하지 않습니다. ".js 저장"을 사용해 주세요.');
      return;
    }
    if (requiresConfirmation(item.proposal) && !skipDeleteConfirm) {
      let confirmOpts;
      if (isPluginInstall) {
        const op = item.preview?.pluginOperation || item.hostBinding?.pluginOperation || 'create';
        const pName = item.preview?.pluginName || item.hostBinding?.pluginName || item.proposal?.pluginName || '(미지정)';
        const riskText = Array.isArray(item.preview?.pluginRisks) && item.preview.pluginRisks.length > 0
          ? item.preview.pluginRisks.map(r => r.label).join(', ')
          : '감지된 고위험 API 없음(정적 검사는 완전한 안전을 보장하지 않음)';
        confirmOpts = {
          title: op === 'update' ? '기존 API v3 플러그인을 덮어쓸까요?' : 'API v3 플러그인을 설치할까요?',
          message: `${this._quoteLabel(pName)} 플러그인을 ${op === 'update' ? '업데이트' : '신규 설치'}합니다.`,
          detail: `감지 권한: ${riskText}\n저장 후 RisuAI 설정 → 플러그인에서 재로딩해야 반영됩니다.${op === 'create' ? '\n신규 설치는 자동 되돌리기로 삭제할 수 없습니다.' : '\n기존 설정값(realArg) 및 활성 상태는 호환되는 범위에서 유지됩니다.'}`,
          confirmLabel: op === 'update' ? '예, 덮어씁니다' : '예, 설치합니다',
          tone: 'danger',
        };
      } else if (isMergeSplits) {
        confirmOpts = {
          title: '기억 병합을 실행할까요?',
          message: `${this._quoteLabel(item.proposal?.title || item.preview?.label)} 기억 병합을 실행합니다.`,
          detail: '실행 후에는 자동 되돌리기로 복구할 수 없습니다.',
          confirmLabel: '예, 병합합니다',
          tone: 'danger',
        };
      } else {
        confirmOpts = {
          title: '항목을 삭제할까요?',
          message: `${this._quoteLabel(item.proposal?.title || item.preview?.label)} 삭제 제안을 적용합니다.`,
          detail: '실제 RisuAI 데이터에서 항목이 제거됩니다. 적용 직후에는 "되돌리기"로 복구할 수 있습니다.',
          confirmLabel: '예, 삭제합니다',
          tone: 'danger',
        };
      }
      const confirmed = await this.askConfirm(confirmOpts);
      if (!confirmed || item._applying || item.applied || item.sent || (!fromGroup && this.applyingGroup)) return;
    }

    item._applying = true;
    this._applyingCount++;
    this.render();
    const pinnedTarget = item.pinnedTarget || item.preview?.target;
    const hostBinding = item.hostBinding || item.preview?.hostBinding || null;
    try {
      const res = await this.adapter.applyProposal(item.proposal, pinnedTarget, {
        bindToCurrentChat: item.bindToCurrentChat,
        useInCurrentChat: item.useInCurrentChat,
        enableInCurrentChat: item.enableInCurrentChat,
        enableGlobally: item.enableGlobally,
        hostBinding,
        requireDestructiveConfirm: Boolean(item.preview?.requiresConfirm),
        destructiveConfirmed: Boolean(item.destructiveConfirmed),
      });
      if (res && res.ok === false) {
        throw new Error(res.error || res.message || '변경 사항이 적용되지 않았습니다.');
      }
      const summaryText = String(res.summary || res.message || '적용 완료');
      const summaryLines = summaryText.split('\n');
      const toastSummary = summaryLines[0].slice(0, 140);
      const duskResultBody =
        item.proposal?.action === 'control_dusk' && (item.proposal?.method === 'ai.run' || item.proposal?.method === 'memory.ask')
          ? (typeof res.result === 'string' && res.result.trim()
              ? res.result.trim()
              : (res.result && typeof res.result === 'object' && typeof res.result.answer === 'string' && res.result.answer.trim()
                  ? res.result.answer.trim()
                  : null))
          : null;
      const rawResultBody = duskResultBody
        ?? res.resultText
        ?? (typeof res.reply === 'string' ? res.reply : null)
        ?? (typeof res.text === 'string' ? res.text : null)
        ?? (item.proposal?.action === 'control_dusk' && (item.proposal?.method === 'ai.run' || item.proposal?.method === 'memory.ask') && res.data !== undefined
          ? (typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2))
          : null)
        ?? (summaryLines.length > 1 ? summaryText : null);
      if (rawResultBody) {
        const strBody = String(rawResultBody);
        item.resultText = strBody.length > 20000 ? `${strBody.slice(0, 20000)}\n... (일부 생략)` : strBody;
      }
      item.applied = true;
      item.partialApplied = false;
      item.undoId = res.undoId;
      item.statusMessage = summaryLines.length > 1 ? toastSummary : summaryText;
      if (advanceGroupBindings && res?._chatBindingTransition) {
        this._advanceBatchChatBindings(item, res._chatBindingTransition);
      }
      if (advanceGroupBindings && res?._moduleBindingTransition) {
        this._advanceBatchModuleBindings(item, res._moduleBindingTransition);
      }
      if (item.proposal?.action === 'create_lorebook' || item.proposal?.action === 'organize_lorebook') {
        await this._repreviewSiblingProposals(item);
      }
      if (isPluginInstall) {
        const appliedName = item.preview?.pluginName || item.hostBinding?.pluginName || item.proposal?.pluginName;
        const ownerMsg = this.messages.find(m => Array.isArray(m.proposals) && m.proposals.includes(item));
        if (ownerMsg && appliedName) {
          for (const sib of ownerMsg.proposals) {
            if (sib === item || sib.applied || sib.proposal?.action !== 'upsert_plugin') continue;
            const sibName = sib.preview?.pluginName || sib.hostBinding?.pluginName || sib.proposal?.pluginName;
            if (sibName === appliedName) {
              sib.destructiveConfirmed = false;
              sib.preview = {
                ...sib.preview,
                ok: false,
                code: 'TARGET_CHANGED',
                error: `같은 플러그인("${appliedName}")의 다른 제안이 먼저 저장되어 이 미리보기가 만료되었습니다. 최신 코드 기준으로 다시 요청해 주세요.`,
              };
            }
          }
        }
      }
      const isModuleEdit = this._isModuleTarget(pinnedTarget, item.proposal);
      if (isModuleEdit) {
        this._recordModuleEditorMutation(pinnedTarget, item.proposal, hostBinding, res?._moduleSyncMeta || null, { forUndo: false });
      }
      await this.refreshContextSnapshot();

      if (isModuleEdit) {
        item.moduleDbSaved = true;
        item.moduleDomSynced = false;
        item.moduleSyncMeta = res?._moduleSyncMeta || null;
        const editorOpen = this._isModuleEditorOpen();
        const canFillDom = this.tracker?.enabled && this._isModuleDomFillable(pinnedTarget, item.proposal);
        if (this.settings.autoFillModuleEditor && canFillDom) {
          const syncTextRes = await this._resolveCommittedModuleSyncText(pinnedTarget, hostBinding, {
            syncMeta: item.moduleSyncMeta,
            forUndo: false,
          });
          if (syncTextRes.ok) {
            const syncRes = await this.syncOpenModuleEditor(pinnedTarget, syncTextRes.text, {
              moduleId: hostBinding?.moduleId || this.activeSnapshot?.hostBinding?.moduleId || null,
              hostBinding,
              expectedEntryPin: item.moduleSyncMeta?.committedPin || this._moduleEditorPinFromBinding(pinnedTarget?.targetKind, hostBinding),
            });
            if (syncRes.ok) {
              item.moduleDomSynced = true;
              item.moduleSyncNotice = syncRes.message;
              this.showToast('✅ DB 저장 + 입력칸 채우기 완료! tempModule 반영은 스페이스→백스페이스 1회 또는 창 닫기');
            } else if (editorOpen) {
              item.moduleSyncNotice = '⚠️ DB에 저장 완료! 열려 있는 편집 화면(임시 본문 · tempModule)에는 이전 내용이 남아 있습니다. 하단 "모듈 수정" 버튼을 누르면 되돌아가니 누르지 말고 다른 설정 탭을 다녀와 다시 여세요.';
              this.showToast(`${toastSummary} — ⚠️ 하단 "모듈 수정" 버튼을 누르지 마세요!`);
            } else {
              item.moduleSyncNotice = '';
              this.showToast(toastSummary);
            }
          } else if (editorOpen) {
            item.moduleSyncNotice = `⚠️ DB에 저장 완료! (${syncTextRes.reason}) 하단 "모듈 수정" 버튼을 누르지 말고 다른 설정 탭을 다녀와 다시 여세요.`;
            this.showToast(`${toastSummary} — ⚠️ 입력칸 자동 채우기 건너뜀 (다른 탭을 다녀와 다시 여세요)`);
          } else {
            item.moduleSyncNotice = '';
            this.showToast(toastSummary);
          }
        } else if (editorOpen) {
          item.moduleSyncNotice = '⚠️ DB에 저장 완료! 열려 있는 편집 화면(임시 본문 · tempModule)에는 이전 내용이 남아 있습니다. 하단 "모듈 수정" 버튼을 누르면 이전 값으로 덮어써지니 누르지 말고 다른 설정 탭을 다녀와 다시 여세요.';
          this.showToast(`${toastSummary} — ⚠️ 하단 "모듈 수정" 버튼을 누르지 마세요!`);
        } else {
          item.moduleSyncNotice = '';
          this.showToast(toastSummary);
        }
      } else {
        this.showToast(toastSummary);
      }
      this.syncActiveConversationToStore({ touchTimestamp: false });
    } catch (err) {
      if (err?.partialApplied) {
        item.partialApplied = true;
        const liveUndoId =
          err.undoId &&
          (typeof this.adapter?.hasUndoRecord === 'function'
            ? this.adapter.hasUndoRecord(err.undoId)
            : Boolean(Array.isArray(this.adapter?.undoStack) && this.adapter.undoStack.some(r => r && r.id === err.undoId)))
            ? err.undoId
            : null;
        item.undoId = liveUndoId;
        this.syncAppliedCards();
        this.syncActiveConversationToStore({ touchTimestamp: false });
      }
      item.statusMessage = `적용 실패: ${err.message}`;
      this.showToast(`적용 실패: ${err.message}`);
    } finally {
      item._applying = false;
      this._applyingCount = Math.max(0, (this._applyingCount || 1) - 1);
    }
    this.render();
  }

  async undoProposalItem(item) {
    if (!item.undoId || this.applyingGroup) return;
    const confirmed = await this.askConfirm({
      title: '변경을 되돌릴까요?',
      message: `${this._quoteLabel(item.proposal?.title || item.preview?.label)} 변경을 되돌립니다.`,
      detail: '적용 전 상태로 돌아갑니다. 적용 이후 직접 고친 부분은 덮어쓰지 않습니다.',
      confirmLabel: '예, 되돌립니다',
    });
    if (!confirmed || !item.undoId || this.applyingGroup) return;
    const targetUndoId = item.undoId;
    try {
      const res = await this.adapter.undo(targetUndoId);
      const fullyReverted = Array.isArray(res?.fullyRevertedIds)
        ? res.fullyRevertedIds.includes(targetUndoId)
        : Array.isArray(res?.revertedIds) && res.revertedIds.includes(targetUndoId);
      const revertedModuleItems = fullyReverted && item.moduleDbSaved ? [item] : [];
      this.syncAppliedCards(res);
      if (fullyReverted) {
        item.statusMessage = `되돌림 완료 (${res.label})`;
        if (item.proposal?.action === 'upsert_plugin') {
          item.destructiveConfirmed = false;
        }
      }
      if (revertedModuleItems.length > 0) this._recordRevertedModuleMutations(revertedModuleItems);
      await this.refreshContextSnapshot();
      if (revertedModuleItems.length > 0) await this._syncRevertedModuleItems(revertedModuleItems);
      this.syncActiveConversationToStore({ touchTimestamp: false });
      this.showToast(this.describeUndoResult(res));
    } catch (err) {
      this.syncAppliedCards({ conflict: err?.code === 'UNDO_CONFLICT', conflictedIds: err?.conflictedIds });
      this.showToast(`되돌리기 실패: ${err.message}`);
    }
    this.render();
  }

  _isSameHostBinding(expected, actual) {
    if (!expected || typeof expected !== 'object') return true;
    if (!actual || typeof actual !== 'object') return false;
    if (expected.charId && actual.charId) {
      if (expected.charId !== actual.charId) return false;
    } else if (expected.charName && actual.charName) {
      if (expected.charName !== actual.charName) return false;
    } else if (Number.isInteger(expected.charIndex) && Number.isInteger(actual.charIndex)) {
      if (expected.charIndex !== actual.charIndex) return false;
    }
    if (expected.chatId && actual.chatId && expected.chatId !== actual.chatId) return false;
    if (expected.moduleId && actual.moduleId && expected.moduleId !== actual.moduleId) return false;
    if (expected.messageId && actual.messageId !== expected.messageId) return false;
    if (expected.pluginName || actual.pluginName) {
      if (expected.pluginName !== actual.pluginName) return false;
    }
    if (expected.pluginOperation && actual.pluginOperation && expected.pluginOperation !== actual.pluginOperation) return false;
    if (expected.beforeScriptHash !== undefined && actual.beforeScriptHash !== undefined && expected.beforeScriptHash !== actual.beforeScriptHash) return false;
    if (expected.afterScriptHash && actual.afterScriptHash && expected.afterScriptHash !== actual.afterScriptHash) return false;
    return true;
  }

  /** Resolves the full un-truncated output text of a proposal without mutating the card or its hostBinding. */
  async _resolveProposalFullText(item, { allowLivePreview = true } = {}) {
    if (!item || typeof item !== 'object') return { ok: false, text: '', error: '제안 정보가 없습니다.' };
    const preview = item.preview && typeof item.preview === 'object' ? item.preview : null;
    const prop = item.proposal;
    const targetKind = item.pinnedTarget?.targetKind || preview?.target?.targetKind || '';

    if (prop?.action === 'upsert_plugin') {
      const expectedAfterHash = item.hostBinding?.afterScriptHash || preview?.hostBinding?.afterScriptHash || null;
      const directCandidate = typeof preview?.validatedScript === 'string'
        ? preview.validatedScript
        : (!preview?.previewDeferred && typeof preview?.after === 'string'
            ? preview.after
            : (typeof prop.code === 'string' ? prop.code : (typeof prop.content === 'string' ? prop.content : null)));
      if (typeof directCandidate === 'string' && (!expectedAfterHash || hashTextExact(directCandidate) === expectedAfterHash)) {
        return { ok: true, text: directCandidate };
      }
      if (expectedAfterHash && typeof this.adapter?.readPluginByName === 'function') {
        const pName = item.hostBinding?.pluginName || preview?.pluginName || prop.pluginName || item.pinnedTarget?.pluginName || '';
        if (pName) {
          try {
            const live = await this.adapter.readPluginByName(pName);
            if (live?.ok && typeof live.script === 'string' && hashTextExact(live.script) === expectedAfterHash) {
              return { ok: true, text: live.script };
            }
          } catch {}
        }
      }
      if (allowLivePreview) {
        try {
          const expectedBinding = item.hostBinding || preview?.hostBinding || null;
          const fresh = await this.adapter.previewProposal(
            prop,
            item.pinnedTarget,
            expectedBinding ? { hostBinding: expectedBinding } : {}
          );
          if (fresh?.ok && typeof fresh.validatedScript === 'string') {
            if (!expectedAfterHash || hashTextExact(fresh.validatedScript) === expectedAfterHash) {
              return { ok: true, text: fresh.validatedScript };
            }
            return { ok: false, text: '', error: '검증된 플러그인 코드 해시가 미리보기와 일치하지 않아 내보내기를 중단했습니다.' };
          }
          return { ok: false, text: '', error: fresh?.error || '플러그인 전체 소스를 다시 계산하지 못했습니다.' };
        } catch (err) {
          return { ok: false, text: '', error: err?.message || String(err) };
        }
      }
      return { ok: false, text: '', error: '저장 시 축약된 플러그인 코드여서 원문을 확인할 수 없습니다.' };
    }

    // Legacy compatibility + direct full-content actions: always prefer full proposal.content
    // for chat_input replace_text or when stored preview.after is shorter than proposal.content.
    if (
      prop?.action === 'replace_text' &&
      typeof prop.content === 'string' &&
      (targetKind === 'chat_input' || (typeof preview?.after === 'string' && preview.after.length < prop.content.length))
    ) {
      return { ok: true, text: prop.content };
    }
    if (!preview?.previewDeferred) {
      return { ok: true, text: String(preview?.after ?? '') };
    }
    if (prop && typeof prop.content === 'string') {
      return { ok: true, text: prop.content };
    }
    if (prop && typeof prop.code === 'string') {
      return { ok: true, text: prop.code };
    }
    if (allowLivePreview && prop) {
      try {
        const expectedBinding = item.hostBinding || preview?.hostBinding || null;
        const fresh = await this.adapter.previewProposal(
          prop,
          item.pinnedTarget,
          expectedBinding ? { requestBinding: expectedBinding, hostBinding: expectedBinding } : {}
        );
        if (fresh?.code === 'TARGET_CHANGED' || (expectedBinding && fresh?.hostBinding && !this._isSameHostBinding(expectedBinding, fresh.hostBinding))) {
          return {
            ok: false,
            text: '',
            error: '다른 대상으로 전환되어 축약된 미리보기의 원문을 다시 계산할 수 없습니다. 원래 대상으로 돌아온 뒤 다시 시도해 주세요.',
          };
        }
        if (fresh?.ok && typeof fresh.after === 'string') {
          return { ok: true, text: fresh.after };
        }
        return { ok: false, text: '', error: fresh?.error || '축약된 미리보기의 원문을 다시 계산하지 못했습니다.' };
      } catch (err) {
        return { ok: false, text: '', error: err?.message || String(err) };
      }
    }
    return { ok: false, text: '', error: '저장 시 축약된 미리보기여서 전체 원문을 확인할 수 없습니다.' };
  }

  /** Sends a chat_input ghostwrite draft via Plugin v3 sendChat() after in-panel confirmation. */
  async sendDraftProposalItem(item) {
    if (!item?.preview?.ok || item.applied || item.sent) return;
    const resolved = await this._resolveProposalFullText(item);
    if (!resolved.ok) {
      item.statusMessage = `전송 실패: ${resolved.error}`;
      this.showToast(`전송 실패: ${resolved.error}`);
      this.render();
      return;
    }
    const text = String(resolved.text || '').trim();
    if (!text) return;
    const confirmed = await this.askConfirm({
      title: '대필 내용을 바로 전송할까요?',
      message: '현재 채팅에 유저 메시지로 전송하고 캐릭터의 다음 응답을 생성합니다.',
      detail: '바로 전송 대신 먼저 확인·수정하고 싶다면 취소 후 "💬 채팅에 추가" 또는 "복사"를 사용해 주세요.',
      confirmLabel: '예, 바로 전송합니다',
      tone: 'ok',
    });
    if (!confirmed || item.applied || item.sent) return;
    try {
      const hostBinding = item.hostBinding || item.preview?.hostBinding || null;
      const res = await this.adapter.sendUserChatMessage(text, { hostBinding });
      item.sent = true;
      item.statusMessage = res.summary;
      await this.refreshContextSnapshot({ forceChatList: true });
      await this.syncActiveConversationToStore({ touchTimestamp: false, persistNow: true });
      this.showToast(res.summary);
    } catch (err) {
      item.statusMessage = `전송 실패: ${err.message}`;
      this.showToast(`전송 실패: ${err.message}`);
    }
    this.render();
  }

  async copyText(text) {
    try {
      if (this.doc.defaultView?.navigator?.clipboard?.writeText) {
        await this.doc.defaultView.navigator.clipboard.writeText(String(text || ''));
        this.showToast('클립보드에 복사했습니다.');
        return;
      }
    } catch {}
    try {
      const ta = this.doc.createElement('textarea');
      ta.value = String(text || '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      this.doc.body.appendChild(ta);
      ta.select();
      this.doc.execCommand('copy');
      ta.remove();
      this.showToast('클립보드에 복사했습니다.');
    } catch {
      this.showToast('복사에 실패했습니다.');
    }
  }

  _isChatNearBottom(el = null, threshold = 80) {
    const chat = el || this.doc.querySelector('.rh-chat') || this.doc.querySelector('.rh-quick-results');
    if (!chat || !chat.clientHeight) return true;
    return (chat.scrollHeight - chat.scrollTop - chat.clientHeight) <= threshold;
  }

  scrollChatToBottom({ force = false, wasNearBottom = true } = {}) {
    if (!force && !wasNearBottom) return;
    const chat = this.doc.querySelector('.rh-chat') || this.doc.querySelector('.rh-quick-results');
    if (chat) chat.scrollTop = chat.scrollHeight;
  }

  buildTargetPickerOptions() {
    const autoLabel = this.detectedContext
      ? (this.detectedContext.freeTalk && this.detectedContext.screenHint
          ? `${this.detectedContext.labelText} · ${this.detectedContext.screenHint}`
          : this.detectedContext.labelText)
      : '자유대화';
    const opts = [
      { group: '자동 · 자유', value: 'auto', label: `📍 자동감지: ${autoLabel}` },
      { group: '자동 · 자유', value: 'general:', label: '자유대화 (대상 지정 없음)' },
      { group: '채팅', value: 'chat_input:', label: '채팅 · 입력창 (유저 대필)' },
      { group: '채팅', value: 'chat_note:', label: "채팅 · 작가의 노트 (Author's Note)" },
      { group: '채팅', value: 'chat_message:', label: '채팅 · 메시지 수정 (말풍선)' },
      { group: '캐릭터', value: 'char_field:desc', label: '캐릭터 · 설명 (Description)' },
      { group: '캐릭터', value: 'char_field:additionalText', label: '캐릭터 · 추가 디스크립션' },
      { group: '캐릭터', value: 'char_field:firstMessage', label: '캐릭터 · 첫 메시지 (First Message)' },
      { group: '캐릭터', value: 'char_alt_greeting:', label: '캐릭터 · 추가 첫 메시지 (Alternate Greetings)' },
      { group: '캐릭터', value: 'char_field:systemPrompt', label: '캐릭터 · 시스템 프롬프트' },
      { group: '캐릭터', value: 'char_field:replaceGlobalNote', label: '캐릭터 · 글로벌 노트 덮어쓰기' },
      { group: '캐릭터', value: 'char_field:depthPrompt', label: '캐릭터 · 깊이 프롬프트 (Depth Prompt)' },
      { group: '캐릭터', value: 'char_field:defaultVariables', label: '캐릭터 · 기본 변수 (Default Variables)' },
      { group: '캐릭터', value: 'char_field:customModuleToggle', label: '캐릭터 · 커스텀 토글' },
      { group: '캐릭터', value: 'char_field:translatorNote', label: '캐릭터 · 번역가의 노트' },
      { group: '캐릭터', value: 'char_field:creatorNotes', label: '캐릭터 · 제작자 코멘트' },
      { group: '캐릭터', value: 'char_field:nickname', label: '캐릭터 · 닉네임' },
      { group: '캐릭터', value: 'char_field:backgroundHTML', label: '캐릭터 · 백그라운드 임베딩 (HTML)' },
      { group: '로어북 · 스크립트 · 페르소나', value: 'char_lorebook:', label: '캐릭터 로어북 (목록 / 생성)' },
      { group: '로어북 · 스크립트 · 페르소나', value: 'chat_lorebook:', label: '채팅 로컬 로어북 (목록 / 생성)' },
      { group: '로어북 · 스크립트 · 페르소나', value: 'char_lua:', label: '캐릭터 Lua 트리거 스크립트' },
      { group: '로어북 · 스크립트 · 페르소나', value: 'char_regex:', label: '캐릭터 정규식 스크립트' },
      { group: '로어북 · 스크립트 · 페르소나', value: 'persona:', label: '페르소나 (목록 / 생성 · 수정)' },
      { group: '모듈 · 설정', value: 'module_field:backgroundEmbedding', label: '모듈 · 백그라운드 임베딩 (HTML)' },
      { group: '모듈 · 설정', value: 'module_field:customModuleToggle', label: '모듈 · 커스텀 토글' },
      { group: '모듈 · 설정', value: 'module_field:description', label: '모듈 · 설명' },
      { group: '모듈 · 설정', value: 'module_lorebook:', label: '모듈 로어북' },
      { group: '모듈 · 설정', value: 'module_lua:', label: '모듈 Lua 트리거 스크립트' },
      { group: '모듈 · 설정', value: 'module_regex:', label: '모듈 정규식 스크립트' },
      { group: '모듈 · 설정', value: 'config:', label: 'RisuAI 설정 / 컨피그 진단' },
      { group: '모듈 · 설정', value: 'config:customCSS', label: '설정 · 커스텀 CSS (customCSS)' },
      { group: '모듈 · 설정', value: 'config:guiHTML', label: '설정 · 채팅 HTML (guiHTML)' },
      { group: '플러그인 개발', value: 'plugin_v3:', label: '플러그인 · API v3 플러그인 개발 (생성 · 편집 · 설치)' },
    ];
    return opts;
  }

  currentPickerValue() {
    if (!this.manualTarget) return 'auto';
    const k = this.manualTarget.targetKind;
    const f = this.manualTarget.fieldKey || '';
    if (k === 'char_field') return `char_field:${f}`;
    if (k === 'module_field') return `module_field:${f || 'backgroundEmbedding'}`;
    if (k === 'config' && (f === 'customCSS' || f === 'guiHTML')) return `config:${f}`;
    return `${k}:`;
  }

  async onSelectTarget(val) {
    if (val === 'auto') {
      this.manualTarget = null;
    } else {
      const [kind, field] = val.split(':');
      const screenMap = {
        char_field: 'character',
        char_alt_greeting: 'character',
        chat_note: 'character',
        chat_input: 'chat',
        chat_message: 'chat',
        char_lorebook: 'lorebook',
        chat_lorebook: 'lorebook',
        char_lua: 'scripts',
        char_regex: 'scripts',
        persona: 'persona',
        module_field: 'module',
        module_lorebook: 'module',
        module_lua: 'module',
        module_regex: 'module',
        plugin_v3: 'plugin',
        config: 'settings',
        general: 'unknown',
      };
      this.manualTarget = {
        screen: screenMap[kind] || 'unknown',
        targetKind: kind,
        fieldKey: field || (
          kind === 'chat_note' ? 'note' :
          kind === 'chat_input' ? 'input' :
          kind === 'chat_message' ? 'data' :
          kind === 'char_alt_greeting' ? 'alternateGreetings' :
          kind === 'module_field' ? 'backgroundEmbedding' :
          kind === 'char_lorebook' || kind === 'chat_lorebook' || kind === 'module_lorebook' ? 'content' :
          kind === 'persona' ? 'personaPrompt' :
          kind === 'plugin_v3' ? 'script' :
          null
        ),
        ...(kind === 'plugin_v3' ? { pluginName: null } : {}),
        loreIndex: null,
        loreScope: kind === 'chat_lorebook' ? 'chat' : kind === 'module_lorebook' ? 'module' : kind === 'char_lorebook' ? 'character' : null,
        ...(kind === 'general' ? { freeTalk: true, screenHint: '' } : {}),
        labelText: kind === 'general'
          ? '자유대화'
          : kind === 'chat_input'
            ? '채팅 입력창 (유저 대필)'
            : kind === 'char_field'
              ? (CHAR_FIELD_META[field]?.label || field)
              : kind === 'char_alt_greeting'
                ? '캐릭터 · 추가 첫 메시지'
                : kind === 'chat_note'
                  ? '작가의 노트 (현재 채팅)'
                  : kind === 'chat_message'
                    ? '채팅 · 메시지 수정'
                    : kind === 'module_field'
                      ? (MODULE_FIELD_META[field]?.label || `모듈 · ${field}`)
                      : kind === 'plugin_v3'
                        ? '플러그인 개발 (API v3)'
                        : kind === 'config' && field
                        ? (CONFIG_FIELD_META[field]?.label || `설정 · ${field}`)
                        : (SCREEN_LABELS[screenMap[kind]] || kind),
        warnings: [],
      };
    }
    await this.refreshContextSnapshot();
    this.render();
  }

  _formatRegexPreviewLines(rp) {
    if (!rp) return '';
    if (!rp.ok) return `오류: ${rp.error || '실행 실패'}`;
    const dirText = Array.isArray(rp.directives) && rp.directives.length > 0 ? ` (${rp.directives.join(' ')})` : '';
    const matchText = rp.unresolvedPattern ? '미판정' : `${rp.matchCount || 0}건`;
    const lines = [`플래그: /${rp.flags || 'g'}${dirText} · 매칭: ${matchText}${rp.sampleSource ? ` (${rp.sampleSource})` : ''}`];
    if (rp.unresolvedPattern) {
      lines.push(`(${rp.unresolvedReason || '동적 <cbs> 패턴을 전개하지 못해 매칭 여부를 확정할 수 없습니다.'})`);
    } else if (rp.dynamicCbsPattern) {
      lines.push('(동적 <cbs> 패턴은 현재 호스트 평가 결과 기준으로 매칭됩니다.)');
    }
    if (rp.approximatePreview) {
      lines.push(`(${rp.approximateNote || '일부 확장 디렉티브는 근사 미리보기입니다.'})`);
    }
    if (rp.before) {
      lines.push(`[입력 샘플]\n${rp.before}`);
      lines.push(`[치환 결과]\n${rp.after}`);
    } else {
      lines.push('위 입력칸에 테스트 문장을 넣고 "실행 테스트"를 눌러 보세요.');
    }
    if (rp.cbsOutput !== undefined) {
      const sourceLabel = rp.cbsSource === 'sample'
        ? '입력 CBS 전개(정규식 적용 전)'
        : rp.cbsSource === 'replacement_template'
          ? '치환 템플릿 CBS 테스트(미매칭)'
          : 'CBS 실행 결과';
      const meta = [
        '변수 미변경',
        rp.cbsPasses > 1 ? `${rp.cbsPasses}패스` : null,
        rp.cbsTruncated ? '앞 2,000자 제한' : null,
      ].filter(Boolean).join(' · ');
      lines.push(`[${sourceLabel} · ${meta}]\n${rp.cbsOutput}`);
    } else if (rp.cbsNotice) {
      lines.push(`[CBS 실행 미리보기]\n${rp.cbsNotice}`);
    }
    return lines.join('\n\n');
  }

  async downloadPluginScript(item) {
    const resolved = await this._resolveProposalFullText(item);
    if (!resolved.ok) {
      this.showToast(`파일 저장 실패: ${resolved.error}`);
      return { ok: false, error: resolved.error };
    }
    const rawName = item.preview?.pluginName || item.hostBinding?.pluginName || item.proposal?.pluginName || 'risu-plugin';
    const fileName = sanitizePluginFilename(rawName);
    const note = '수동 .js 가져오기 시 기존 설정값(realArg) 초기화 · 활성 전환 · 전체 플러그인 재로딩이 일어날 수 있습니다.';
    try {
      const bytes = new TextEncoder().encode(resolved.text);
      const isProxyApi = Boolean(this.adapter?.detectHostFlavor?.()?.isProxy);
      if (!isProxyApi && typeof this.api?.save === 'function') {
        await this.api.save(fileName, bytes);
        this.showToast(`저장 완료 (${fileName}) · ${note}`);
        return { ok: true, fileName };
      }
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && this.doc?.body) {
        const blob = new Blob([bytes], { type: 'text/javascript;charset=utf-8' });
        const href = URL.createObjectURL(blob);
        const a = this.doc.createElement('a');
        a.href = href;
        a.download = fileName;
        a.style.display = 'none';
        this.doc.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(href); } catch {} }, 1000);
        this.showToast(`저장 완료 (${fileName}) · ${note}`);
        return { ok: true, fileName };
      }
      await this.copyText(resolved.text);
      this.showToast(`클립보드에 복사했습니다 (${fileName}). ${note}`);
      return { ok: true, fileName, copied: true };
    } catch (err) {
      this.showToast(`파일 저장 실패: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  renderProposalCard(item) {
    const doc = this.doc;
    const { proposal, preview } = item;
    const isChatInputDraft = (item.pinnedTarget?.targetKind || preview.target?.targetKind) === 'chat_input' && proposal.action === 'replace_text';
    const isPluginInstall = proposal.action === 'upsert_plugin';
    const isMergeSplits = proposal.action === 'control_dusk' && proposal.method === 'memory.mergeSplits';
    const isDelete = !isMergeSplits && !isPluginInstall && (requiresConfirmation(proposal) || Boolean(preview.isDelete));
    const isDuskWriteOrAi = proposal.action === 'control_dusk';
    const actionLabel = isChatInputDraft
      ? '유저 대필'
      : isMergeSplits
        ? '기억 병합'
        : (ACTION_LABELS[proposal.action] || proposal.action);
    const cardKey = item.cardKey || `card-${proposal.action}`;
    const bodyChildren = [];

    if (preview.label) {
      bodyChildren.push(
        h(doc, 'div', { style: 'font-size:11.5px;color:var(--rh-muted);' }, `적용 대상(고정): ${preview.label}`)
      );
    }
    if (item.unknownKeys?.length) {
      bodyChildren.push(
        h(doc, 'div', { class: 'rh-banner' },
          `지원하지 않는 속성이 제안에 들어 있어 무시됩니다: ${item.unknownKeys.join(', ')}. 이 속성이 꼭 필요한 변경이라면 결과가 요청과 다를 수 있습니다.`)
      );
    }

    if (!preview.ok) {
      bodyChildren.push(h(doc, 'div', { class: 'rh-banner error' }, preview.error));
    } else {
      if (preview.destructiveWarning) {
        bodyChildren.push(h(doc, 'div', { class: 'rh-banner error' }, preview.destructiveWarning));
      }
      if (preview.warning && preview.warning !== preview.destructiveWarning) {
        bodyChildren.push(h(doc, 'div', { class: 'rh-banner' }, preview.warning));
      }
      if (isPluginInstall && preview.canDirectInstall === false) {
        bodyChildren.push(
          h(doc, 'div', { class: 'rh-banner' },
            '설치 파일 생성 완료 · 직접 설치 미지원 — 아래 "💾 .js 저장"으로 내보낸 뒤 RisuAI 설정 → 플러그인에서 직접 추가하세요.')
        );
      }

      const metaChanges = Array.isArray(preview.metaChanges) ? preview.metaChanges : [];
      if (metaChanges.length > 0) {
        bodyChildren.push(
          h(doc, 'div', { class: 'rh-meta-diff' },
            ...metaChanges.map(mc =>
              h(doc, 'div', { class: 'rh-meta-diff-row' },
                h(doc, 'span', { class: 'rh-meta-key' }, `${mc.label}:`),
                h(doc, 'span', { class: 'rh-meta-old' }, mc.before),
                h(doc, 'span', {}, '→'),
                h(doc, 'span', { class: 'rh-meta-new' }, mc.after)
              )
            )
          )
        );
      }

      if (preview.previewDeferred) {
        bodyChildren.push(
          h(doc, 'div', { class: 'rh-banner', style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;' },
            h(doc, 'span', {}, '💾 저장 용량 절약을 위해 대용량 미리보기 일부만 보관되었습니다. 적용 시 현재 데이터에 정확히 반영됩니다.'),
            !item.applied && h(doc, 'button', {
              class: 'rh-btn',
              onclick: async () => {
                try {
                  const expectedBinding = item.hostBinding || item.preview?.hostBinding || null;
                  const expectedCbsBinding = item.cbsChatBinding || item.preview?.cbsChatBinding || null;
                  const refreshOpts = {
                    ...(expectedBinding ? { requestBinding: expectedBinding, hostBinding: expectedBinding } : {}),
                    ...(expectedCbsBinding ? { cbsChatBinding: expectedCbsBinding } : {}),
                  };
                  const fresh = await this.adapter.previewProposal(
                    item.proposal,
                    item.pinnedTarget,
                    refreshOpts
                  );
                  if (fresh?.code === 'TARGET_CHANGED' || (expectedBinding && fresh?.hostBinding && !this._isSameHostBinding(expectedBinding, fresh.hostBinding))) {
                    this.showToast('미리보기 새로고침 중단: 다른 대상으로 전환되었습니다. 원래 대상으로 돌아온 뒤 다시 시도해 주세요.');
                    return;
                  }
                  item.preview = fresh;
                  if (fresh.target) item.pinnedTarget = JSON.parse(JSON.stringify(fresh.target));
                  if (fresh.hostBinding && !expectedBinding) item.hostBinding = JSON.parse(JSON.stringify(fresh.hostBinding));
                  if (fresh.cbsChatBinding && !expectedCbsBinding) item.cbsChatBinding = JSON.parse(JSON.stringify(fresh.cbsChatBinding));
                  this.render();
                } catch (err) {
                  this.showToast(`미리보기 새로고침 실패: ${err.message}`);
                }
              },
            }, '🔄 미리보기 다시 계산')
          )
        );
      }

      const diffMaxLines = item._diffExpanded ? 5000 : 140;
      const diff = buildDiffPreview(preview.before, preview.after, diffMaxLines);
      const compactDiff = item._diffExpanded ? buildDiffPreview(preview.before, preview.after, 140) : diff;
      const diffEl = h(doc, 'div', { class: `rh-diff${item._diffExpanded ? ' expanded' : ''}` });
      if (diff.added > 0 || diff.removed > 0) {
        diffEl.appendChild(
          h(doc, 'div', { class: 'rh-diff-summary' },
            h(doc, 'span', {},
              h(doc, 'span', { class: 'rh-diff-summary-add' }, `+${diff.added}`),
              ' / ',
              h(doc, 'span', { class: 'rh-diff-summary-del' }, `−${diff.removed}`)
            ),
            (compactDiff.truncated || item._diffExpanded) && h(doc, 'button', {
              type: 'button',
              class: 'rh-btn ghost rh-diff-toggle',
              style: 'padding:1px 6px;font-size:11px;',
              onclick: () => {
                item._diffExpanded = !item._diffExpanded;
                this.render();
              },
            }, item._diffExpanded ? '접기' : '전체 Diff 보기')
          )
        );
      }
      if (diff.lines.length === 0) {
        diffEl.appendChild(
          h(doc, 'div', { class: 'rh-diff-line meta' },
            metaChanges.length > 0 ? '(본문 변경 없음 · 위 메타데이터 변경만 적용됨)' : '(변경 사항 없음)'
          )
        );
      } else {
        for (const line of diff.lines) {
          const prefix = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : line.type === 'meta' ? '' : '  ';
          diffEl.appendChild(h(doc, 'div', { class: `rh-diff-line ${line.type}` }, prefix + line.text));
        }
        if (diff.truncated) {
          diffEl.appendChild(h(doc, 'div', { class: 'rh-diff-line meta' }, '... (긴 Diff 일부 생략)'));
        }
      }
      bodyChildren.push(diffEl);

      if (typeof preview.after === 'string' && preview.after.length > 1200) {
        bodyChildren.push(
          h(doc, 'details', { class: 'rh-preview-details', 'data-rh-details-key': `${cardKey}-after-full` },
            h(doc, 'summary', {}, `변경 후 전체 보기 (${preview.after.length.toLocaleString()}자)`),
            h(doc, 'pre', { class: 'rh-preview-pre' }, preview.after)
          )
        );
      }

      if (preview.regexPreview && preview.regexPreview.entry) {
        const liveRp = item._regexLive || preview.regexPreview;
        const summaryText = liveRp.before
          ? `🧪 정규식 실행 결과 미리보기 (${liveRp.unresolvedPattern ? '동적 패턴 미판정' : liveRp.matched ? `매칭 ${liveRp.matchCount}건` : '현재 샘플 미매칭'} · ${liveRp.sampleSource || '샘플'})`
          : '🧪 정규식 실행 결과 미리보기 (샘플 문장을 넣어 직접 테스트)';
        const summaryEl = h(doc, 'summary', {}, summaryText);
        const preEl = h(doc, 'pre', { class: 'rh-preview-pre' }, this._formatRegexPreviewLines(liveRp));
        const sampleInput = h(doc, 'input', {
          class: 'rh-input',
          type: 'text',
          style: 'flex:1;min-width:140px;',
          placeholder: '테스트할 채팅 문장을 입력하세요',
          value: liveRp.before || '',
        });
        const runRegexTest = async () => {
          const seq = (item._regexTestSeq = (item._regexTestSeq || 0) + 1);
          const sample = String(sampleInput.value ?? '');
          const binding = item.cbsChatBinding || item.preview?.cbsChatBinding || item.hostBinding?.chatBinding || item.pinnedTarget?.requestBinding || null;
          let nextRp;
          if (!binding) {
            nextRp = previewRegexApplication(preview.regexPreview.entry, sample);
            nextRp.cbsNotice = '원래 채팅 바인딩 정보가 없어 CBS 미리보기를 생략했습니다.';
          } else if (typeof this.adapter?._simulateRegexWithCbsBound === 'function') {
            const simRes = await this.adapter._simulateRegexWithCbsBound(
              preview.regexPreview.entry,
              sample,
              binding,
              { abortOnChange: false }
            );
            if (item._regexTestSeq !== seq) return;
            nextRp = simRes.regexPreview;
            if (simRes.targetChanged) {
              nextRp.cbsNotice = '다른 캐릭터/채팅으로 전환되어 CBS 미리보기를 생략했습니다.';
            } else if (simRes.cbs?.ok) {
              nextRp.cbsOutput = simRes.cbs.output;
              if (simRes.cbsSource) nextRp.cbsSource = simRes.cbsSource;
              if (simRes.cbs.truncated) nextRp.cbsTruncated = true;
              if (simRes.cbs.passes > 1) nextRp.cbsPasses = simRes.cbs.passes;
              if (simRes.cbs.stopReason) nextRp.cbsStopReason = simRes.cbs.stopReason;
            }
          } else {
            nextRp = previewRegexApplication(preview.regexPreview.entry, sample);
          }
          nextRp.sampleSource = '직접 입력';
          nextRp.entry = preview.regexPreview.entry;
          item._regexLive = nextRp;
          summaryEl.textContent = nextRp.before
            ? `🧪 정규식 실행 결과 미리보기 (${nextRp.unresolvedPattern ? '동적 패턴 미판정' : nextRp.matched ? `매칭 ${nextRp.matchCount}건` : '현재 샘플 미매칭'} · 직접 입력)`
            : '🧪 정규식 실행 결과 미리보기 (샘플 문장을 넣어 직접 테스트)';
          preEl.textContent = this._formatRegexPreviewLines(nextRp);
        };
        sampleInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            runRegexTest();
          }
        });
        bodyChildren.push(
          h(doc, 'details', { class: 'rh-preview-details', 'data-rh-details-key': `${cardKey}-regex` },
            summaryEl,
            h(doc, 'div', { class: 'rh-row', style: 'margin-top:6px;' },
              sampleInput,
              h(doc, 'button', { class: 'rh-btn', type: 'button', onclick: () => runRegexTest() }, '실행 테스트')
            ),
            preEl
          )
        );
      }

      if (preview.cbsPreview && preview.cbsPreview.ok) {
        const cbsBody = preview.cbsPreview.output +
          (preview.cbsPreview.truncated ? '\n\n... (앞 2,000자까지만 시뮬레이션됨)' : '');
        bodyChildren.push(
          h(doc, 'details', { class: 'rh-preview-details', 'data-rh-details-key': `${cardKey}-cbs` },
            h(doc, 'summary', {}, '🧪 CBS 실행 결과 미리보기 (현재 채팅 기준 · 변수 미변경)'),
            h(doc, 'pre', { class: 'rh-preview-pre' }, cbsBody || '(빈 출력)')
          )
        );
      }
    }

    if (item.statusMessage) {
      const isFailure = item.statusMessage.startsWith('적용 실패') || item.statusMessage.startsWith('전송 실패');
      bodyChildren.push(
        h(doc, 'div', {
          style: `font-size:11.5px;color:${isFailure ? 'var(--rh-err-text)' : 'var(--rh-ok)'};font-weight:600;`,
        }, item.statusMessage)
      );
    }

    if (item.applied && item.undoId && !item.sent) {
      bodyChildren.push(
        h(doc, 'div', { class: 'rh-field-help', title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.' },
          '적용 완료 · 되돌리기 가능 (이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.)')
      );
    }

    if (item.resultText) {
      bodyChildren.push(
        h(doc, 'div', { style: 'display:flex;flex-direction:column;gap:4px;' },
          h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;align-items:center;' },
            h(doc, 'span', { class: 'rh-field-help' }, '실행 결과'),
            h(doc, 'button', {
              type: 'button',
              class: 'rh-btn ghost',
              style: 'padding:2px 6px;font-size:11px;',
              onclick: () => this.copyText(item.resultText),
            }, '결과 복사')
          ),
          h(doc, 'pre', { class: 'rh-preview-pre' }, item.resultText)
        )
      );
    }

    if (item.moduleSyncNotice && (this._isModuleEditorOpen() || (!item.moduleSyncNotice.includes('모듈 수정') && !item.moduleSyncNotice.includes('tempModule')))) {
      bodyChildren.push(
        h(doc, 'div', { class: 'rh-banner' }, item.moduleSyncNotice)
      );
    }

    const leftControls = [];
    if (proposal.action === 'create_persona' || proposal.action === 'update_persona') {
      leftControls.push(
        h(doc, 'label', { style: 'font-size:11.5px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;' },
          h(doc, 'input', {
            type: 'checkbox',
            checked: item.bindToCurrentChat,
            onchange: (e) => { item.bindToCurrentChat = Boolean(e.target.checked); },
          }),
          '현재 채팅에 바인딩(즉시 반영)'
        )
      );
    }
    if (preview.ok && preview.createsGreeting && !item.applied) {
      leftControls.push(
        h(doc, 'label', { style: 'font-size:11.5px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;' },
          h(doc, 'input', {
            type: 'checkbox',
            checked: item.useInCurrentChat,
            onchange: (e) => { item.useInCurrentChat = Boolean(e.target.checked); },
          }),
          '현재 채팅에서 바로 사용 (이 채팅의 첫 메시지를 새 항목으로 전환)'
        )
      );
    }
    if (preview.ok && preview.createsModule && !item.applied) {
      leftControls.push(
        h(doc, 'label', { style: 'font-size:11.5px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;' },
          h(doc, 'input', {
            type: 'checkbox',
            checked: item.enableInCurrentChat,
            onchange: (e) => { item.enableInCurrentChat = Boolean(e.target.checked); },
          }),
          '현재 채팅에 바로 켜기'
        ),
        h(doc, 'label', { style: 'font-size:11.5px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;' },
          h(doc, 'input', {
            type: 'checkbox',
            checked: item.enableGlobally,
            onchange: (e) => { item.enableGlobally = Boolean(e.target.checked); },
          }),
          '전역 활성화'
        )
      );
    }
    if (preview.ok && preview.requiresConfirm && !item.applied) {
      leftControls.push(
        h(doc, 'label', { style: 'font-size:11.5px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;color:var(--rh-err-text);font-weight:600;' },
          h(doc, 'input', {
            type: 'checkbox',
            checked: item.destructiveConfirmed,
            onchange: (e) => {
              item.destructiveConfirmed = Boolean(e.target.checked);
              this.render();
            },
          }),
          preview.confirmLabel || '파괴적 변경 내용을 확인했습니다'
        )
      );
    }

    const rightControls = [];
    if (preview.ok && isPluginInstall) {
      rightControls.push(
        h(doc, 'button', {
          class: 'rh-btn',
          onclick: () => this.downloadPluginScript(item),
        }, '💾 .js 저장')
      );
    }
    if (preview.ok && (preview.after || typeof proposal?.content === 'string' || typeof proposal?.code === 'string')) {
      rightControls.push(
        h(doc, 'button', {
          class: 'rh-btn',
          onclick: async () => {
            const resolved = await this._resolveProposalFullText(item);
            if (!resolved.ok) {
              this.showToast(`복사 실패: ${resolved.error}`);
              return;
            }
            this.copyText(resolved.text);
          },
        }, '복사')
      );
    }
    if (!preview.ok) {
      rightControls.push(
        h(doc, 'button', {
          class: 'rh-btn',
          disabled: this.busy,
          onclick: () => {
            const retryPrompt = `방금 제안한 "${proposal.title || actionLabel}" 적용 검증에서 다음 오류가 발생했어:\n${preview.error}\n현재 원문을 기준으로 정확한 수정안을 다시 제안해 줘.`;
            if (this.quickAskOpen) {
              const qaInput = this.doc.querySelector('.rh-quick-input');
              if (qaInput && qaInput.value !== undefined) this.quickAskInput = String(qaInput.value);
              this.submitQuickAsk(retryPrompt, { preserveDraft: true });
            } else {
              this.sendMessage(retryPrompt);
            }
          },
        }, '자동 재요청')
      );
    } else if (item.sent) {
      // Already sent via sendChat; copy button remains available.
    } else if (item.applied) {
      const syncTarget = item.pinnedTarget || preview.target;
      if (item.moduleDbSaved && this.tracker?.enabled && this._isModuleDomFillable(syncTarget, proposal)) {
        rightControls.push(
          h(doc, 'button', {
            class: 'rh-btn',
            onclick: async () => {
              const refillBinding = item.hostBinding || preview.hostBinding || null;
              const refillRes = await this._resolveCommittedModuleSyncText(syncTarget, refillBinding, {
                syncMeta: item.moduleSyncMeta || null,
                forUndo: false,
              });
              if (!refillRes.ok) {
                item.moduleSyncNotice = `⚠️ ${refillRes.reason}`;
                this.showToast(refillRes.reason);
                this.render();
                return;
              }
              const syncRes = await this.syncOpenModuleEditor(
                syncTarget,
                refillRes.text,
                {
                  moduleId: refillBinding?.moduleId || null,
                  hostBinding: refillBinding,
                  expectedEntryPin: item.moduleSyncMeta?.committedPin || this._moduleEditorPinFromBinding(syncTarget?.targetKind, refillBinding),
                }
              );
              if (syncRes.ok) {
                item.moduleDomSynced = true;
                item.moduleSyncNotice = syncRes.message;
                this.showToast('📝 입력칸 채우기 완료! tempModule 반영은 스페이스→백스페이스 1회');
              } else {
                item.moduleSyncNotice = syncRes.reason;
                this.showToast(syncRes.reason);
              }
              this.render();
            },
          }, item.moduleDomSynced ? '📝 다시 채우기' : '📝 입력칸에 채우기')
        );
      }
      if (item.undoId) {
        rightControls.push(
          h(doc, 'button', {
            class: 'rh-btn ghost',
            title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.',
            onclick: () => this.commitUndoHistory({ undoId: item.undoId, label: item.proposal?.title || item.preview?.label }),
          }, '✓ 확정'),
          h(doc, 'button', {
            class: 'rh-btn danger',
            onclick: () => this.undoProposalItem(item),
          }, '되돌리기')
        );
      }
    } else {
      const canInstallPlugin = !isPluginInstall || (preview.canDirectInstall !== false && !preview.isNoop);
      const pluginOp = preview.pluginOperation || item.hostBinding?.pluginOperation || 'create';
      const applyLabel = item._applying
        ? (isDuskWriteOrAi ? 'Dusk 승인/실행 중…' : isPluginInstall ? '설치 확인 중…' : '적용 중…')
        : isChatInputDraft
          ? '💬 채팅에 추가'
          : isMergeSplits
            ? '기억 병합 실행'
            : isPluginInstall
              ? (pluginOp === 'update' ? '플러그인 업데이트' : '플러그인 설치')
              : (isDelete ? '삭제 적용' : '적용');
      if (canInstallPlugin) {
        rightControls.push(
          h(doc, 'button', {
            class: (isDelete || isMergeSplits) ? 'rh-btn danger' : 'rh-btn primary',
            disabled: Boolean((preview.requiresConfirm && !item.destructiveConfirmed) || item._applying || this.applyingGroup),
            onclick: () => this.applyProposalItem(item),
          }, applyLabel)
        );
      }
      if (isChatInputDraft && typeof this.api.sendChat === 'function') {
        rightControls.push(
          h(doc, 'button', {
            class: 'rh-btn ok',
            disabled: Boolean(item._applying || this.applyingGroup),
            title: '대필 내용을 현재 채팅에 유저 메시지로 전송하고 캐릭터의 다음 응답을 생성합니다',
            onclick: () => this.sendDraftProposalItem(item),
          }, '🚀 바로 전송')
        );
      }
      if (item.partialApplied && item.undoId) {
        rightControls.push(
          h(doc, 'button', {
            class: 'rh-btn ghost',
            title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.',
            onclick: () => this.commitUndoHistory({ undoId: item.undoId, label: item.proposal?.title || item.preview?.label }),
          }, '✓ 확정'),
          h(doc, 'button', {
            class: 'rh-btn danger',
            onclick: () => this.undoProposalItem(item),
          }, '부분 변경 되돌리기')
        );
      }
    }

    const status = item.partialApplied
      ? 'partial'
      : !preview.ok || /^(적용|전송) 실패/.test(item.statusMessage || '')
        ? 'error'
        : item.sent
          ? 'sent'
          : item.applied
            ? 'applied'
            : 'pending';

    return h(doc, 'div', { class: 'rh-proposal', 'data-state': status },
      h(doc, 'div', { class: 'rh-proposal-head' },
        h(doc, 'span', { class: 'rh-proposal-title' }, proposal.title || preview.label || actionLabel),
        h(doc, 'span', { class: `rh-pill${isDelete ? ' danger' : ''}` }, actionLabel)
      ),
      h(doc, 'div', { class: 'rh-proposal-body' }, ...bodyChildren),
      h(doc, 'div', { class: 'rh-proposal-foot' },
        h(doc, 'div', { class: 'rh-row' }, ...leftControls),
        h(doc, 'div', { class: 'rh-row' }, ...rightControls)
      )
    );
  }

  _formatLoreOptionLabel(item) {
    if (item.mode === 'folder') {
      return `#${item.index + 1} 📁 ${item.comment || '(무제 폴더)'}`;
    }
    const prefix = item.orphaned
      ? '⚠️(숨겨짐) '
      : (item.folderName ? `[${item.folderName}] ` : '');
    const keyPart = item.key ? ` [${item.key.slice(0, 24)}]` : '';
    return `#${item.index + 1} ${prefix}${item.comment || '(무제)'}${keyPart}`;
  }

  renderSubItemPicker(ctx) {
    const doc = this.doc;
    if (!this.activeSnapshot?.ok) return null;

    if ((ctx.targetKind === 'char_lorebook' || ctx.targetKind === 'chat_lorebook') && Array.isArray(this.activeSnapshot.loreSummary)) {
      const sel = h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const val = e.target.value;
          const base = this.manualTarget || { ...ctx };
          base.loreIndex = val === '' ? null : Number(val);
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        h(doc, 'option', { value: '', selected: ctx.loreIndex === null || ctx.loreIndex === undefined }, '로어북 항목 선택 (미선택 시 전체/신규 생성)'),
        ...this.activeSnapshot.loreSummary.map(item =>
          h(doc, 'option', {
            value: String(item.index),
            selected: ctx.loreIndex === item.index,
          }, this._formatLoreOptionLabel(item))
        )
      );
      return sel;
    }

    if (ctx.targetKind === 'persona' && Array.isArray(this.activeSnapshot.personasSummary)) {
      return h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const base = this.manualTarget || { ...ctx };
          base.personaIndex = Number(e.target.value);
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        ...this.activeSnapshot.personasSummary.map(item =>
          h(doc, 'option', {
            value: String(item.index),
            selected: (ctx.personaIndex ?? this.activeSnapshot.selectedPersona) === item.index,
          }, `#${item.index + 1} ${item.name || '(무제)'}${item.selected ? ' (현재 선택됨)' : ''}`)
        )
      );
    }

    if (ctx.targetKind === 'char_alt_greeting' && Array.isArray(this.activeSnapshot.altGreetingsSummary) && this.activeSnapshot.altGreetingsSummary.length > 0) {
      // Nothing is selected until the user picks an item: a missing index must not look like #1.
      const snapIdx = this.activeSnapshot.target?.greetingIndex;
      const selectedIdx = Number.isInteger(ctx.greetingIndex) ? ctx.greetingIndex : (Number.isInteger(snapIdx) ? snapIdx : null);
      return h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const base = this.manualTarget || { ...ctx };
          base.greetingIndex = e.target.value === '' ? null : Number(e.target.value);
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        h(doc, 'option', { value: '', selected: selectedIdx === null },
          '고칠 항목 선택 (새로 만들려면 선택하지 말고 "새로 만들어줘"라고 요청)'),
        ...this.activeSnapshot.altGreetingsSummary.map(item =>
          h(doc, 'option', {
            value: String(item.index),
            selected: selectedIdx === item.index,
          }, `추가 첫 메시지 #${item.index + 1}${item.preview ? ` · ${item.preview}` : ' (비어 있음)'}`)
        )
      );
    }

    if (ctx.targetKind === 'chat_message' && Array.isArray(this.activeSnapshot.messagesSummary) && this.activeSnapshot.messagesSummary.length > 0) {
      const selectedIdx = ctx.messageIndex ?? this.activeSnapshot.target?.messageIndex;
      return h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const base = this.manualTarget || { ...ctx };
          base.messageIndex = Number(e.target.value);
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        ...this.activeSnapshot.messagesSummary.map(item =>
          h(doc, 'option', {
            value: String(item.index),
            selected: selectedIdx === item.index,
          }, `#${item.index + 1} [${item.role}] ${item.preview || '(비어 있음)'}`)
        )
      );
    }

    if (ctx.targetKind === 'char_regex') {
      const regexList = this.activeSnapshot.fullRegexList || this.activeSnapshot.regexList;
      if (Array.isArray(regexList)) {
        const selectedRegexIdx = ctx.regexIndex ?? this.activeSnapshot.target?.regexIndex ?? null;
        return h(doc, 'select', {
          class: 'rh-select',
          onchange: async (e) => {
            const val = e.target.value;
            const base = this.manualTarget || { ...ctx };
            base.regexIndex = val === '' ? null : Number(val);
            this.manualTarget = base;
            await this.refreshContextSnapshot();
            this.render();
          },
        },
          h(doc, 'option', { value: '', selected: selectedRegexIdx === null || selectedRegexIdx === undefined }, '정규식 항목 선택 (미선택 시 전체/신규 생성)'),
          ...regexList.map((r, i) =>
            h(doc, 'option', {
              value: String(i),
              selected: selectedRegexIdx === i,
            }, `#${i + 1} ${r?.comment || '(무제)'}${r?.type ? ` · ${r.type}` : ''}`)
          )
        );
      }
    }

    if (
      (ctx.targetKind === 'module_field' || ctx.targetKind === 'module_lorebook' || ctx.targetKind === 'module_lua' || ctx.targetKind === 'module_regex') &&
      Array.isArray(this.activeSnapshot.modulesSummary)
    ) {
      const uncertain = Boolean(this.activeSnapshot.moduleUncertain);
      const selectedModIdx = uncertain ? null : (ctx.moduleIndex ?? this.activeSnapshot.target?.moduleIndex ?? 0);
      const modSel = h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const val = e.target.value;
          if (val === '') return;
          const base = this.manualTarget || { ...ctx };
          base.moduleIndex = Number(val);
          if (ctx.targetKind === 'module_lorebook') base.loreIndex = null;
          if (ctx.targetKind === 'module_regex') base.regexIndex = null;
          delete base.moduleDomHints;
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        uncertain && h(doc, 'option', { value: '', selected: true }, '편집할 모듈을 선택하세요'),
        ...this.activeSnapshot.modulesSummary.map(item =>
          h(doc, 'option', {
            value: String(item.index),
            selected: selectedModIdx === item.index,
          }, `${item.name || '(무제)'} (로어북 ${item.loreCount}개${item.enabled ? ', 활성' : ''})`)
        )
      );

      if (ctx.targetKind === 'module_lorebook' && Array.isArray(this.activeSnapshot.loreSummary)) {
        const selectedLoreIdx = ctx.loreIndex ?? this.activeSnapshot.target?.loreIndex ?? null;
        const loreSel = h(doc, 'select', {
          class: 'rh-select',
          onchange: async (e) => {
            const val = e.target.value;
            const base = this.manualTarget || { ...ctx };
            base.moduleIndex = selectedModIdx;
            base.loreIndex = val === '' ? null : Number(val);
            delete base.moduleDomHints;
            this.manualTarget = base;
            await this.refreshContextSnapshot();
            this.render();
          },
        },
          h(doc, 'option', { value: '', selected: selectedLoreIdx === null || selectedLoreIdx === undefined }, '모듈 로어북 항목 선택 (미선택 시 전체/신규 생성)'),
          ...this.activeSnapshot.loreSummary.map(item =>
            h(doc, 'option', {
              value: String(item.index),
              selected: selectedLoreIdx === item.index,
            }, this._formatLoreOptionLabel(item))
          )
        );
        return [modSel, loreSel];
      }

      if (ctx.targetKind === 'module_regex' && Array.isArray(this.activeSnapshot.regexList)) {
        const selectedRegexIdx = ctx.regexIndex ?? this.activeSnapshot.target?.regexIndex ?? null;
        const regexSel = h(doc, 'select', {
          class: 'rh-select',
          onchange: async (e) => {
            const val = e.target.value;
            const base = this.manualTarget || { ...ctx };
            base.moduleIndex = selectedModIdx;
            base.regexIndex = val === '' ? null : Number(val);
            delete base.moduleDomHints;
            this.manualTarget = base;
            await this.refreshContextSnapshot();
            this.render();
          },
        },
          h(doc, 'option', { value: '', selected: selectedRegexIdx === null || selectedRegexIdx === undefined }, '정규식 항목 선택 (미선택 시 전체/신규 생성)'),
          ...this.activeSnapshot.regexList.map((r, i) =>
            h(doc, 'option', {
              value: String(i),
              selected: selectedRegexIdx === i,
            }, `#${i + 1} ${r?.comment || '(무제)'}${r?.type ? ` · ${r.type}` : ''}`)
          )
        );
        return [modSel, regexSel];
      }

      return modSel;
    }

    if (ctx.targetKind === 'plugin_v3' && Array.isArray(this.activeSnapshot?.pluginsSummary)) {
      const selectedName = typeof ctx.pluginName === 'string' ? ctx.pluginName : '';
      const sel = h(doc, 'select', {
        class: 'rh-select',
        onchange: async (e) => {
          const val = String(e.target.value || '');
          const base = this.manualTarget || { ...ctx };
          base.targetKind = 'plugin_v3';
          base.fieldKey = 'script';
          base.pluginName = val || null;
          this.manualTarget = base;
          await this.refreshContextSnapshot();
          this.render();
        },
      },
        h(doc, 'option', { value: '', selected: !selectedName }, '새 V3 플러그인 작성 (미선택 시 신규 생성)'),
        ...this.activeSnapshot.pluginsSummary.map((p, i) =>
          h(doc, 'option', {
            value: p.name,
            selected: selectedName === p.name,
          }, `#${i + 1} ${p.displayName || p.name} (API ${p.version || '?'}, ${p.enabled ? '활성' : '비활성'}${p.isSelf ? ' · 🔒 보호됨' : ''})`)
        )
      );
      if (selectedName) {
        return [
          sel,
          h(doc, 'div', { class: 'rh-field-help' }, '선택한 플러그인 소스 코드(realArg 비밀값 제외)가 설정된 모델에 전달됩니다.'),
        ];
      }
      return sel;
    }
    return null;
  }

  renderSettingsPanel() {
    const doc = this.doc;
    return h(doc, 'div', { class: 'rh-settings-panel' },
      h(doc, 'div', { class: 'rh-settings-section' },
        h(doc, 'div', { class: 'rh-settings-section-title' }, '모델 · 예산'),
        h(doc, 'div', { class: 'rh-settings-grid' },
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '사용 모델'),
            h(doc, 'span', { class: 'rh-field-help' }, 'RisuAI에 등록된 모델을 사용합니다.'),
            h(doc, 'select', {
              class: 'rh-select',
              onchange: async (e) => {
                this.settings.modelMode = e.target.value;
                await this.saveSettings();
              },
            },
              h(doc, 'option', { value: 'model', selected: this.settings.modelMode === 'model' }, '메인 모델 (model)'),
              h(doc, 'option', { value: 'submodel', selected: this.settings.modelMode === 'submodel' }, '보조 모델 (submodel)'),
              h(doc, 'option', { value: 'otherAx', selected: this.settings.modelMode === 'otherAx' }, '기타 보조 모델 (otherAx)')
            )
          ),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '응답 대기 제한 (초)'),
            h(doc, 'span', { class: 'rh-field-help' }, '스트리밍 중에는 자동으로 연장됩니다.'),
            h(doc, 'input', {
              class: 'rh-input',
              type: 'number',
              value: String(this.settings.timeoutSeconds),
              onchange: async (e) => {
                const raw = Number(e.target.value) || 120;
                const v = Math.max(15, Math.min(1800, raw));
                this.settings.timeoutSeconds = v;
                if (e.target) e.target.value = String(v);
                await this.saveSettings();
                if (v !== raw) {
                  this.showToast(`응답 대기 제한은 15~1800초 범위로 보정되었습니다 (${v}초).`);
                }
              },
            })
          ),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '2-Tier 탐색 모델'),
            h(doc, 'span', { class: 'rh-field-help' }, '도구 탐색에만 보조 모델을 사용합니다.'),
            h(doc, 'select', {
              class: 'rh-select',
              'data-setting': 'discoveryModelMode',
              onchange: async (e) => {
                const v = e.target.value;
                this.settings.discoveryModelMode = (v === 'submodel' || v === 'otherAx') ? v : 'same';
                await this.saveSettings();
                this.render();
              },
            },
              h(doc, 'option', { value: 'same', selected: (this.settings.discoveryModelMode || 'same') === 'same' }, '사용 안 함 (기본 · 모든 단계 메인 모델)'),
              h(doc, 'option', { value: 'submodel', selected: this.settings.discoveryModelMode === 'submodel' }, '보조 모델로 탐색 → 메인 모델 최종 작성 (submodel)'),
              h(doc, 'option', { value: 'otherAx', selected: this.settings.discoveryModelMode === 'otherAx' }, '기타 보조 모델로 탐색 → 메인 모델 최종 작성 (otherAx)')
            )
          ),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '모델에 보내는 원문 길이'),
            h(doc, 'span', { class: 'rh-field-help' }, '한도 초과 시 전체 덮어쓰기가 차단됩니다.'),
            h(doc, 'select', {
              class: 'rh-select',
              onchange: async (e) => {
                this.settings.maxContentChars = Number(e.target.value);
                this.applyContentLimit();
                await this.saveSettings();
                await this.refreshContextSnapshot();
                this.render();
              },
            },
              ...MAX_CONTENT_CHAR_OPTIONS.map(n =>
                h(doc, 'option', { value: String(n), selected: this.settings.maxContentChars === n },
                  `${n.toLocaleString()}자${n === DEFAULT_MAX_CONTENT_CHARS ? ' (기본)' : n === MAX_CONTENT_CHAR_OPTIONS[0] ? ' (컨텍스트가 작은 모델용)' : ''}`)
              )
            )
          ),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '어시스턴트 총 요청 예산'),
            h(doc, 'span', { class: 'rh-field-help' }, '요청과 답변은 각각 최대 100,000자입니다.'),
            h(doc, 'select', {
              class: 'rh-select',
              'data-setting': 'maxRequestChars',
              onchange: async (e) => {
                this.settings.maxRequestChars = Number(e.target.value);
                this.applyContentLimit();
                await this.saveSettings();
                this.render();
              },
            },
              ...MAX_REQUEST_CHAR_OPTIONS.map(n =>
                h(doc, 'option', { value: String(n), selected: this.settings.maxRequestChars === n },
                  `${n.toLocaleString()}자${n === DEFAULT_MAX_REQUEST_CHARS ? ' (기본)' : ''}`)
              )
            ),
            h(doc, 'span', { class: 'rh-field-help' },
              '단일 답변 길이는 RisuAI 본체의 최대 응답 토큰(maxResponse)에도 영향받으며, 중간에 끊기면 말풍선의 "이어서 출력"으로 최대 100,000자까지 이어 쓸 수 있습니다.')
          ),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, '긴 대화 자동 요약 기준'),
            h(doc, 'span', { class: 'rh-field-help' }, '기준을 넘으면 이전 대화를 요약합니다.'),
            h(doc, 'select', {
              class: 'rh-select',
              'data-setting': 'compactThresholdChars',
              onchange: async (e) => {
                this.settings.compactThresholdChars = Number(e.target.value);
                this.applyContentLimit();
                await this.saveSettings();
                this.render();
              },
            },
              ...COMPACT_THRESHOLD_CHAR_OPTIONS.map(n =>
                h(doc, 'option', { value: String(n), selected: this.settings.compactThresholdChars === n },
                  `${n.toLocaleString()}자${n === DEFAULT_COMPACT_THRESHOLD_CHARS ? ' (기본)' : ''}`)
              )
            )
          )
        ),
        h(doc, 'div', { class: 'rh-checks' },
          h(doc, 'label', {},
            h(doc, 'input', {
              type: 'checkbox',
              'data-setting': 'confirmLargePlan',
              checked: this.settings.confirmLargePlan !== false,
              onchange: async (e) => {
                this.settings.confirmLargePlan = Boolean(e.target.checked);
                await this.saveSettings();
                this.render();
              },
            }),
            '4회 이상 대용량 다단계 작업 시작 전 확인창 표시 (권장)'
          ),
          h(doc, 'label', {},
            h(doc, 'input', {
              type: 'checkbox',
              'data-setting': 'autoCompactChat',
              checked: this.settings.autoCompactChat !== false,
              onchange: async (e) => {
                this.settings.autoCompactChat = Boolean(e.target.checked);
                await this.saveSettings();
                this.render();
              },
            }),
            '대화가 길어지면 이전 대화 자동 요약 (최근 4건 원문 유지)'
          )
        )
      ),
      (() => {
        const notifyOn = Boolean(this.settings.notifyOnComplete);
        const soundOn = this.settings.notifySound !== false;
        const perm = this.notifier?.getBrowserPermissionState?.() || 'unsupported';
        const permLabel = perm === 'granted'
          ? '브라우저 알림 허용됨 · 닫힘 시 화면 배너 병행'
          : perm === 'denied'
            ? '브라우저 알림 차단됨 · 화면 배너로 표시'
            : perm === 'default'
              ? '켜면 브라우저 알림 권한 요청 (미허용 시 화면 배너로 표시)'
              : '화면 배너 · 패널 토스트로 알림 표시';
        return h(doc, 'div', { class: 'rh-settings-section' },
          h(doc, 'div', { class: 'rh-settings-section-title' }, '응답 완료 알림'),
          h(doc, 'div', { class: 'rh-field' },
            h(doc, 'span', {}, 'LLM 응답 완료 알림 (기본 꺼짐)'),
            h(doc, 'div', { class: 'rh-checks' },
              h(doc, 'label', {},
                h(doc, 'input', {
                  type: 'checkbox',
                  'data-setting': 'notifyOnComplete',
                  checked: notifyOn,
                  onchange: async (e) => {
                    const next = Boolean(e.target.checked);
                    this.settings.notifyOnComplete = next;
                    await this.saveSettings();
                    if (next) {
                      if (this.settings.notifySound !== false) this.notifier?.unlockAudio?.();
                      if (this.notifier?.getBrowserPermissionState?.() === 'default') {
                        await this.notifier.requestBrowserPermission();
                      }
                      this.showToast(
                        this.settings.notifySound !== false
                          ? '🔔 LLM 응답 완료 알림(알림 + 소리)을 켰습니다.'
                          : '🔔 LLM 응답 완료 알림(무음)을 켰습니다.'
                      );
                    } else {
                      this.showToast('LLM 응답 완료 알림을 껐습니다.');
                    }
                    this.render();
                  },
                }),
                'LLM 응답 완료 시 알림 받기 (알림 + 소리)'
              ),
              h(doc, 'label', { style: notifyOn ? 'padding-left:18px;' : 'padding-left:18px;opacity:0.55;' },
                h(doc, 'input', {
                  type: 'checkbox',
                  'data-setting': 'notifySound',
                  checked: soundOn,
                  disabled: !notifyOn,
                  onchange: async (e) => {
                    this.settings.notifySound = Boolean(e.target.checked);
                    if (this.settings.notifySound) this.notifier?.unlockAudio?.();
                    await this.saveSettings();
                    this.render();
                  },
                }),
                '응답 완료 시 알림 소리(차임벨) 함께 재생'
              )
            ),
            h(doc, 'div', { class: 'rh-row', style: 'flex-wrap:wrap;gap:8px;margin-top:4px;align-items:center;' },
              h(doc, 'button', {
                class: 'rh-btn',
                'data-action': 'test-notify',
                onclick: async () => {
                  await this.testCompletionNotification();
                },
              }, '🔔 알림 · 소리 테스트'),
              h(doc, 'span', { style: 'font-size:11px;color:var(--rh-muted);' }, permLabel)
            )
          )
        );
      })(),
      h(doc, 'div', { class: 'rh-settings-section' },
        h(doc, 'div', { class: 'rh-settings-section-title' }, 'PC 오른쪽 도킹'),
        h(doc, 'div', { class: 'rh-field' },
          h(doc, 'span', {}, 'PC 오른쪽 도킹 설정 (PC 기본 화면 · RisuAI 동시 조작 + 실시간 커서 추적 · mainDom 필요)'),
          h(doc, 'div', { class: 'rh-checks' },
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.autoOpenDocked,
                onchange: async (e) => {
                  this.settings.autoOpenDocked = Boolean(e.target.checked);
                  await this.saveSettings();
                  this.render();
                },
              }),
              'PC에서 시작 시 오른쪽에 자동으로 띄우기'
            ),
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.dockPushLayout,
                onchange: async (e) => {
                  this.settings.dockPushLayout = Boolean(e.target.checked);
                  await this.saveSettings();
                  await this._applyLiveDockSettings();
                  this.render();
                },
              }),
              'RisuAI 화면 자동 분할 (오른쪽 사이드바가 가려지지 않게 폭 조정)'
            )
          ),
          h(doc, 'div', { class: 'rh-row', style: 'flex-wrap:wrap;gap:6px;margin-top:4px;' },
            ...[
              { label: '좁게 (360px)', w: 360 },
              { label: '표준 (420px)', w: 420 },
              { label: '넓게 (500px)', w: 500 },
            ].map(opt => h(doc, 'button', {
              class: `rh-btn${Number(this.settings.dockWidth) === opt.w ? ' primary' : ''}`,
              onclick: async () => {
                this.settings.dockWidth = opt.w;
                await this.saveSettings();
                await this._applyLiveDockSettings();
                this.render();
                this.showToast(`도킹 패널 폭을 ${opt.w}px로 변경했습니다.`);
              },
            }, opt.label))
          )
        )
      ),
      h(doc, 'div', { class: 'rh-settings-section' },
        h(doc, 'div', { class: 'rh-settings-section-title' }, '플로팅 버튼 · 기타'),
        h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;' },
          h(doc, 'div', { class: 'rh-checks' },
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.showFloatingChip,
                onchange: async (e) => {
                  this.settings.showFloatingChip = Boolean(e.target.checked);
                  await this.saveSettings();
                  await this.tracker.setChipVisible(this.settings.showFloatingChip);
                  this.render();
                },
              }),
              '화면에 플로팅 버튼 표시 (드래그·오른쪽 벽 붙이기 · 클릭: 도킹(PC)/메인 · 더블클릭: 빠른 질문 위젯 · mainDom 필요)'
            ),
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.showDetectDiagnostics,
                onchange: async (e) => {
                  this.settings.showDetectDiagnostics = Boolean(e.target.checked);
                  this.tracker.diagnostics = this.settings.showDetectDiagnostics;
                  await this.saveSettings();
                  if (this.tracker.enabled) await this.tracker.scanNow({ force: true });
                  this.render();
                },
              }),
              '감지 근거 표시 (대상이 잘못 잡힐 때 원인 확인용)'
            ),
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.autoFillModuleEditor,
                onchange: async (e) => {
                  this.settings.autoFillModuleEditor = Boolean(e.target.checked);
                  await this.saveSettings();
                  this.render();
                },
              }),
              '모듈 적용/되돌리기 시 열려 있는 본문 입력칸에 자동 채우기 (반영 후 스페이스→백스페이스 1회 필요)'
            ),
            h(doc, 'label', {},
              h(doc, 'input', {
                type: 'checkbox',
                checked: this.settings.autoRestoreExtensions !== false,
                onchange: async (e) => {
                  this.settings.autoRestoreExtensions = Boolean(e.target.checked);
                  await this.saveSettings();
                  this.showToast(this.settings.autoRestoreExtensions
                    ? '시작 시 승인된 상주 확장을 자동 복원합니다.'
                    : '안전 모드: 다음 시작 시 상주 확장을 자동 복원하지 않습니다.');
                  this.render();
                },
              }),
              '시작 시 승인된 상주 확장 자동 복원 (끄면 안전 모드)'
            )
          )
        ),
        this.settings.showFloatingChip && h(doc, 'div', { class: 'rh-field' },
          h(doc, 'span', {}, '플로팅 버튼 빠른 위치 이동 · 오른쪽 벽 붙이기/떼기 (PC·모바일 직접 드래그 지원)'),
          h(doc, 'div', { class: 'rh-row', style: 'flex-wrap:wrap;gap:6px;' },
            ...[
              { label: '⇥ 오른쪽 벽 붙이기', pos: { edge: 'right', top: null } },
              { label: '↖ 좌상', pos: { anchor: 'tl' } },
              { label: '↗ 우상', pos: { anchor: 'tr' } },
              { label: '← 좌중앙', pos: { anchor: 'ml' } },
              { label: '→ 우중앙', pos: { anchor: 'mr' } },
              { label: '↙ 좌하', pos: { anchor: 'bl' } },
              { label: '↘ 우하 (기본)', pos: null },
            ].map(preset => {
              const cur = this.settings.floatingChipPos;
              const isActive = preset.pos === null
                ? (!cur || cur.anchor === 'br')
                : preset.pos.edge === 'right'
                  ? (cur?.edge === 'right')
                  : (cur?.anchor === preset.pos.anchor);
              return h(doc, 'button', {
                class: `rh-btn${isActive ? ' primary' : ''}`,
                onclick: async () => {
                  this.settings.floatingChipPos = preset.pos;
                  await this.saveSettings();
                  await this.tracker.setChipPosition(preset.pos);
                  this.render();
                  this.showToast(
                    preset.pos?.edge === 'right'
                      ? '플로팅 버튼을 오른쪽 벽에 붙였습니다. (왼쪽으로 끌어내면 떨어집니다)'
                      : `플로팅 버튼을 ${preset.label} 위치로 옮겼습니다.`
                  );
                },
              }, preset.label);
            })
          ),
          h(doc, 'span', { style: 'font-size:11px;color:var(--rh-muted);margin-top:2px;' },
            '오른쪽 가장자리로 드래그하면 슬림 탭으로 착 붙고, 왼쪽으로 끌어내면 다시 떨어집니다. · 한 번 클릭: PC 도킹 / 모바일 메인 · 두 번 빠르게 클릭: 빠른 질문 위젯'
          )
        )
      )
    );
  }

  renderMenuPanel(ctx, flavor) {
    const doc = this.doc;
    const otherChats = this.chatList.filter(c => !c.current);
    const refIndex = this.referenceChat?.index ?? null;
    const statusText = this.isDocked
      ? `RisuHelper v${VERSION} · PC 오른쪽 도킹 · ${flavor.name}`
      : `RisuHelper v${VERSION} · ${flavor.name} · ${this.tracker.enabled ? '커서 자동감지 활성' : '수동 대상 모드'}`;

    const children = [
      h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;' },
        h(doc, 'div', { class: 'rh-subtitle', style: 'display:flex;align-items:center;' },
          this.isDocked && h(doc, 'span', { class: 'rh-live-dot' }),
          statusText
        ),
        h(doc, 'span', { class: 'rh-pill' },
          this.presetState.mode === 'preset'
            ? (this.presetState.preset ? `프리셋: ${this.presetState.preset.name}` : '프리셋 미설정')
            : `모델: ${formatModelModeLabel(this.settings.modelMode)}`
        )
      ),
      h(doc, 'div', { class: 'rh-actions' },
        h(doc, 'div', { class: 'rh-menu-section-label' }, '빠른 작업'),
        h(doc, 'button', {
          class: 'rh-btn',
          title: '독립 플로팅 빠른 질문 위젯으로 전환합니다 (플로팅 버튼 더블클릭)',
          onclick: () => this.openQuickAsk(),
        }, '⚡ 빠른 질문'),
        h(doc, 'button', {
          class: `rh-btn${this.conversationsPanelOpen ? ' primary' : ''}`,
          onclick: () => {
            this.conversationsPanelOpen = !this.conversationsPanelOpen;
            if (this.conversationsPanelOpen) {
              this.menuOpen = false;
              this.settingsOpen = false;
              this.presetPanelOpen = false;
              this.extensionsPanelOpen = false;
            }
            this.render();
          },
        }, `📚 저장된 대화 (${this.conversationStore.conversations.length})`),
        h(doc, 'button', {
          class: `rh-btn${this.presetPanelOpen ? ' primary' : ''}`,
          onclick: async () => {
            this.presetPanelOpen = !this.presetPanelOpen;
            if (this.presetPanelOpen) {
              this.menuOpen = false;
              this.settingsOpen = false;
              this.conversationsPanelOpen = false;
              this.editingListTitleId = null;
              this._editingListTitleDraft = null;
              this.extensionsPanelOpen = false;
              if (this.presetState.pane === 'preview') await this.refreshPresetPreview();
            }
            this.render();
            this._flushDeferredFocusRender();
          },
        }, this.presetState.mode === 'preset' ? '프리셋 · 적용' : '프리셋 · 직접'),
        h(doc, 'button', {
          class: 'rh-btn',
          onclick: async () => {
            if (!this.tracker.enabled) await this.tracker.start();
            await this.tracker.scanNow({ force: true });
            this.manualTarget = null;
            await this.refreshContextSnapshot({ forceChatList: true });
            this.render();
            this.showToast(this.detectedContext ? `감지됨: ${this.detectedContext.labelText}` : '현재 포커스된 입력칸이 없습니다.');
          },
        }, '커서 재감지'),
        h(doc, 'div', { class: 'rh-menu-section-label' }, '도구 · 진단'),
        typeof this.api?.getFetchLogs === 'function' && h(doc, 'button', {
          class: `rh-btn${this.attachedFetchLog ? ' primary' : ''}`,
          title: 'RisuAI의 가장 최근 LLM 요청/응답 로그 1건을 민감정보 마스킹 후 다음 질문에 1회만 첨부합니다 (자동 전송 안 함)',
          onclick: async () => {
            if (this.attachedFetchLog) {
              this.attachedFetchLog = null;
              this.render();
              this.showToast('첨부된 요청 로그를 해제했습니다.');
            } else {
              await this.attachLatestFetchLog();
            }
          },
        }, this.attachedFetchLog ? '🔍 요청 로그 해제' : '🔍 최근 요청 로그 첨부'),
        h(doc, 'button', {
          class: `rh-btn${this.extensionsPanelOpen ? ' primary' : ''}`,
          title: '사용자가 승인한 선언형 상주 확장 규칙을 켜고 끄거나 드라이런으로 점검합니다',
          onclick: () => {
            this.extensionsPanelOpen = !this.extensionsPanelOpen;
            if (this.extensionsPanelOpen) {
              this.menuOpen = false;
              this.presetPanelOpen = false;
              this.settingsOpen = false;
              this.conversationsPanelOpen = false;
              this.editingListTitleId = null;
              this._editingListTitleDraft = null;
            }
            this.render();
            this._flushDeferredFocusRender();
          },
        }, `🧩 상주 확장 (${this.adapter.extensionRuntime?.list?.().filter(r => r.enabled).length || 0})`),
        h(doc, 'button', {
          class: 'rh-btn',
          title: '고아 로어북·깨진 정규식·Lua·CBS·누락 에셋·채팅 폴더를 읽기 전용으로 일괄 점검합니다',
          onclick: async () => {
            await this.runWorkspaceAuditUi();
          },
        }, '🩺 건강검진'),
        this.adapter._chatPanelState && h(doc, 'button', {
          class: 'rh-btn danger',
          onclick: async () => {
            try {
              await this.adapter.applyProposal({ action: 'set_chat_panel', clear: true, title: '채팅 HUD 닫기' }, null);
              this.showToast('채팅 HUD 패널을 닫았습니다.');
              this.render();
            } catch (err) {
              this.showToast(err?.message || 'HUD 닫기 실패');
            }
          },
        }, '✕ HUD 닫기'),
        h(doc, 'button', {
          class: 'rh-btn',
          title: '현재 워크스페이스 진단 리포트를 마크다운 파일로 저장합니다',
          onclick: async () => {
            await this.exportAuditReport();
          },
        }, '💾 진단 리포트 저장')
      ),
      (this.adapter.getDuskManifest()?.present || isRisuNestIpcActive(this.api)) && (() => {
        const dm = this.adapter.getDuskManifest();
        if (dm?.available) {
          return h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;gap:6px;flex-wrap:wrap;' },
            h(doc, 'span', { class: 'rh-pill rh-dusk-pill' },
              `🌙 Dusk Atelier${dm.version ? ` v${dm.version}` : ''} · 메서드 ${dm.methods.length}개${dm.hasLongTermMemory ? ' · 장기기억' : ''}`
            ),
            h(doc, 'div', { class: 'rh-row', style: 'gap:4px;' },
              h(doc, 'button', {
                type: 'button',
                class: 'rh-btn ghost rh-btn-dusk-open',
                onclick: async () => {
                  try {
                    await this.adapter.dusk.call('ui.open', null);
                    this.showToast('Dusk Atelier 화면을 열었습니다.');
                  } catch (err) {
                    if (!this.adapter.getDuskManifest()?.available) {
                      this._stopDuskInteropHost();
                      this.render();
                    }
                    this.showToast(err?.message || 'Dusk 열기 실패');
                  }
                },
              }, 'Dusk 열기'),
              h(doc, 'button', {
                type: 'button',
                class: 'rh-btn ghost',
                title: 'Dusk Atelier 응답 및 메서드 목록 다시 확인',
                onclick: async () => {
                  const m = await this._reconnectDusk();
                  if (m?.available) {
                    await this._ensureDuskInteropHost().catch(() => {});
                    this.showToast(`Dusk v${m.version || '?'} 연동 확인 (${m.methods.length}개 메서드)`);
                  } else {
                    this._stopDuskInteropHost();
                    this.showToast(m?.blocked
                      ? 'Dusk Atelier 설정에서 RisuHelper 연동이 차단되어 있습니다.'
                      : 'Dusk Atelier가 응답하지 않습니다(꺼져 있거나 삭제됨).');
                  }
                  this.render();
                },
              }, '↻')
            )
          );
        }
        const statusText = !dm?.present
          ? '🌙 Dusk Atelier · 미연결'
          : dm.blocked
            ? '🌙 Dusk Atelier · 연동 차단됨'
            : '🌙 Dusk Atelier · 비활성(응답 없음)';
        return h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;gap:6px;flex-wrap:wrap;' },
          h(doc, 'span', { class: 'rh-pill rh-dusk-pill', style: 'opacity:0.7;' }, statusText),
          h(doc, 'button', {
            type: 'button',
            class: 'rh-btn ghost',
            title: 'Dusk Atelier 재연결 확인',
            onclick: async () => {
              const m = await this._reconnectDusk();
              if (m?.available) {
                await this._ensureDuskInteropHost().catch(() => {});
                this.showToast(`Dusk v${m.version || '?'} 다시 연결됨 (${m.methods.length}개 메서드)`);
              } else {
                this.showToast(m?.blocked
                  ? 'Dusk 관리 → 플러그인 → 연동 설정 → Dusk 기능 허용에서 차단을 해제해 주세요.'
                  : 'Dusk Atelier가 아직 응답하지 않습니다.');
              }
              this.render();
            },
          }, '↻ 재확인')
        );
      })(),
      h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;' },
        h(doc, 'span', { class: 'rh-menu-section-label' }, '전송 모드'),
        h(doc, 'div', { class: 'rh-seg' },
          h(doc, 'button', {
            class: `rh-seg-btn${this.presetState.mode === 'direct' ? ' active' : ''}`,
            onclick: async () => {
              this.presetState.mode = 'direct';
              const ok = await this.savePresetState();
              this.render();
              if (ok) this.showToast('직접 보내기 모드');
            },
          }, '직접 보내기'),
          h(doc, 'button', {
            class: `rh-seg-btn${this.presetState.mode === 'preset' ? ' active' : ''}`,
            onclick: async () => {
              if (!this.presetState.preset) {
                this.presetState.mode = 'direct';
                this.menuOpen = false;
                this.presetPanelOpen = true;
                this.render();
                this.showToast('프리셋 파일을 먼저 가져오세요.');
              } else {
                this.presetState.mode = 'preset';
                const ok = await this.savePresetState();
                this.render();
                if (ok) this.showToast(`프리셋 적용 모드 (${this.presetState.preset.name})`);
              }
            },
          }, '프리셋 적용')
        )
      ),
      h(doc, 'div', { class: 'rh-checks' },
        h(doc, 'label', {},
          h(doc, 'input', {
            type: 'checkbox',
            checked: this.settings.includeCharSummary,
            onchange: async (e) => { this.settings.includeCharSummary = Boolean(e.target.checked); await this.saveSettings(); },
          }),
          '캐릭터 요약 참고'
        ),
        h(doc, 'label', {},
          h(doc, 'input', {
            type: 'checkbox',
            checked: this.settings.includeLoreSummary,
            onchange: async (e) => { this.settings.includeLoreSummary = Boolean(e.target.checked); await this.saveSettings(); },
          }),
          '로어북 목록 참고'
        ),
        h(doc, 'label', {},
          h(doc, 'input', {
            type: 'checkbox',
            checked: this.settings.includeConfigSummary,
            onchange: async (e) => { this.settings.includeConfigSummary = Boolean(e.target.checked); await this.saveSettings(); },
          }),
          '현재 설정값 참고'
        )
      ),
    ];

    if (this.chatList.length > 1 && otherChats.length > 0) {
      children.push(
        h(doc, 'div', { class: 'rh-row' },
          h(doc, 'select', {
            class: 'rh-select rh-ref-chat',
            title: '같은 캐릭터의 다른 채팅을 참고 자료로 붙입니다 (요약·이사용). 변경은 항상 지금 열려 있는 채팅에만 적용됩니다.',
            onchange: (e) => {
              this.setReferenceChat(e.target.value === '' ? null : Number(e.target.value));
              this.render();
            },
          },
            h(doc, 'option', { value: '', selected: refIndex === null }, '참조 채팅: 없음 (다른 채팅에서 요약·이사할 때 선택)'),
            ...otherChats.map(c =>
              h(doc, 'option', { value: String(c.index), selected: c.index === refIndex },
                `참조 채팅: ${c.index + 1}번 · ${c.name}${c.coldStored ? ' (콜드 스토리지 보관 중)' : c.messages !== null ? ` (메시지 ${c.messages}개)` : ''}`)
            )
          )
        )
      );
      if (refIndex !== null) {
        const info = this.referenceInfo?.index === refIndex ? this.referenceInfo : null;
        let line = `${refIndex + 1}번 채팅의 작가의 노트·변수·대화 내용을 요청마다 함께 보냅니다 (대화는 원문 입력 한도 ${this.settings.maxContentChars.toLocaleString()}자까지, 최근 메시지 우선). 다 쓰면 "없음"으로 되돌리세요.`;
        if (info?.error) {
          line = `참조 채팅을 읽지 못했습니다: ${info.error}`;
        } else if (info) {
          line = `최근 요청에 ${refIndex + 1}번 채팅의 메시지 ${info.messageCount}개 중 ${info.sent}개(${info.chars.toLocaleString()}자)를 보냈습니다.` +
            (info.omitted > 0
              ? ` 앞쪽 ${info.omitted}개는 한도를 넘어 빠졌습니다${info.hasMemory ? '(RisuAI가 만들어 둔 메모리 요약으로 대신함)' : ''}. 더 보내려면 설정에서 원문 입력 한도를 올리세요.`
              : '') +
            ' 다 쓰면 "없음"으로 되돌리세요.';
        }
        children.push(
          h(doc, 'div', { class: info?.error || info?.omitted > 0 ? 'rh-banner' : '', style: info?.error || info?.omitted > 0 ? '' : 'font-size:11.5px;color:var(--rh-muted);' }, line)
        );
      }
    }

    if (ctx.freeTalk) {
      children.push(
        h(doc, 'div', { style: 'font-size:11px;color:var(--rh-muted);line-height:1.4;' },
          '자유대화 — 입력칸을 선택하지 않은 상태입니다. 무엇을 고칠지 말로 요청하거나, 특정 칸을 클릭·선택해 편집하세요.' +
          (ctx.screenHint ? ` (화면 힌트: ${ctx.screenHint})` : ''))
      );
    } else if (ctx.targetKind === 'chat_input' && this.activeSnapshot?.ok && this.activeSnapshot.chatContext) {
      const cc = this.activeSnapshot.chatContext;
      const turnSummary = cc.messageCount > 0
        ? `현재 채팅 최근 ${cc.transcript.length}/${cc.messageCount}개 메시지(${cc.transcriptChars.toLocaleString()}자)${cc.omittedMessages > 0 ? (cc.memorySummaries.length > 0 ? ' + 기존 메모리 요약' : ' · 앞부분 생략') : ''}`
        : '현재 채팅 첫 메시지 기준';
      children.push(
        h(doc, 'div', { style: 'font-size:11px;color:var(--rh-muted);line-height:1.4;' },
          `💬 유저 대필 모드 — ${turnSummary}를 참고해 다음 유저 응답을 작성합니다. (미전송 초안은 여기에 붙여넣어 다듬기를 요청하세요)`)
      );
    }

    return h(doc, 'div', { class: 'rh-menu-panel' }, ...children);
  }

  renderConversationBar() {
    const doc = this.doc;
    const savedCount = this.conversationStore.conversations.length;
    const displayTitle = this.conversationTitle || deriveConversationTitle(this.messages, '새 대화');
    const uncompacted = measureUncompactedMessages(this.messages, this.conversationCompactedCount);
    const canCompact = uncompacted.count >= 4;

    let titleArea;
    if (this.editingTitle) {
      const titleInput = h(doc, 'input', {
        class: 'rh-conv-title-input',
        type: 'text',
        placeholder: '대화 제목 입력 (비우면 자동 제목)',
        value: this._editingTitleDraft !== null
          ? this._editingTitleDraft
          : (this.conversationCustomTitle ? this.conversationTitle : displayTitle),
        oninput: (e) => {
          this._editingTitleDraft = e?.target?.value ?? titleInput.value;
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            this.setCurrentConversationTitle(titleInput.value);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            this.editingTitle = false;
            this._editingTitleDraft = null;
            this.render();
            this._flushDeferredFocusRender();
          }
        },
      });
      titleArea = h(doc, 'div', { class: 'rh-conv-title-area', 'data-editing': '1' },
        titleInput,
        h(doc, 'button', {
          class: 'rh-btn primary',
          onclick: () => this.setCurrentConversationTitle(titleInput.value),
        }, '저장'),
        h(doc, 'button', {
          class: 'rh-btn ghost',
          onclick: () => {
            this.editingTitle = false;
            this._editingTitleDraft = null;
            this.render();
            this._flushDeferredFocusRender();
          },
        }, '취소')
      );
    } else {
      titleArea = h(doc, 'div', { class: 'rh-conv-title-area' },
        h(doc, 'button', {
          class: 'rh-conv-title-btn',
          title: '클릭하여 대화 제목 설정·변경',
          onclick: () => {
            this.editingTitle = true;
            this._editingTitleDraft = this.conversationCustomTitle ? this.conversationTitle : displayTitle;
            this.render();
            const inp = this.doc.querySelector('.rh-conv-title-input');
            inp?.focus?.();
            inp?.select?.();
          },
        }, `${displayTitle} ✏️`)
      );
    }

    return h(doc, 'div', { class: 'rh-conv-bar' },
      h(doc, 'button', {
        class: `rh-btn rh-conv-list-btn${this.conversationsPanelOpen ? ' primary' : ' ghost'}`,
        title: '저장된 대화 목록 열기 / 불러오기',
        onclick: () => {
          this.conversationsPanelOpen = !this.conversationsPanelOpen;
          if (this.conversationsPanelOpen) {
            this.menuOpen = false;
            this.settingsOpen = false;
            this.presetPanelOpen = false;
            this.extensionsPanelOpen = false;
          } else {
            this.editingListTitleId = null;
            this._editingListTitleDraft = null;
          }
          this.render();
          this._flushDeferredFocusRender();
        },
      }, `📚 대화 (${savedCount})`),
      titleArea,
      canCompact && h(doc, 'button', {
        class: 'rh-btn ghost rh-compact-btn',
        disabled: this.busy,
        title: `이전 대화를 요약하고 최신 턴만 원문 유지 (현재 미요약 ${uncompacted.count}건 · ${uncompacted.chars.toLocaleString()}자)`,
        onclick: () => this.compactCurrentConversation({ manual: true }),
      }, '🗜️ 요약'),
      h(doc, 'button', {
        class: 'rh-btn ghost rh-new-conv-btn',
        disabled: this.busy,
        title: '현재 대화를 저장하고 새 대화를 시작합니다',
        onclick: () => this.startNewConversation({ saveCurrent: true, toast: '새 대화를 시작했습니다.' }),
      }, '+ 새 대화')
    );
  }

  renderConversationsPanel() {
    const doc = this.doc;
    const total = this.conversationStore.conversations.length;
    const listEl = h(doc, 'div', { class: 'rh-conv-list' });

    const populateList = () => {
      listEl.textContent = '';
      const filtered = filterAndSortConversations(this.conversationStore, this.conversationSearchQuery);
      if (filtered.length === 0) {
        listEl.appendChild(
          h(doc, 'div', { style: 'font-size:12px;color:var(--rh-muted);padding:10px 4px;text-align:center;' },
            total === 0
              ? '저장된 대화가 아직 없습니다. 메시지를 보내면 자동으로 저장됩니다.'
              : '검색 결과와 일치하는 대화가 없습니다.'
          )
        );
        return;
      }

      for (const conv of filtered) {
        const isActive = conv.id === this.activeConversationId;
        if (this.editingListTitleId === conv.id) {
          const inp = h(doc, 'input', {
            class: 'rh-conv-title-input',
            type: 'text',
            'data-conv-id': conv.id,
            value: (this._editingListTitleDraft && this._editingListTitleDraft.id === conv.id)
              ? this._editingListTitleDraft.text
              : conv.title,
            placeholder: '대화 제목 입력',
            onclick: (e) => e.stopPropagation(),
            oninput: (e) => {
              this._editingListTitleDraft = { id: conv.id, text: e?.target?.value ?? inp.value };
            },
            onkeydown: (e) => {
              if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                this.renameSavedConversation(conv.id, inp.value);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                this.editingListTitleId = null;
                this._editingListTitleDraft = null;
                this.render();
                this._flushDeferredFocusRender();
              }
            },
          });
          listEl.appendChild(
            h(doc, 'div', { class: `rh-conv-item${isActive ? ' active' : ''}`, 'data-conv-id': conv.id },
              inp,
              h(doc, 'button', {
                class: 'rh-btn primary',
                onclick: (e) => { e.stopPropagation(); this.renameSavedConversation(conv.id, inp.value); },
              }, '저장'),
              h(doc, 'button', {
                class: 'rh-btn ghost',
                onclick: (e) => {
                  e.stopPropagation();
                  this.editingListTitleId = null;
                  this._editingListTitleDraft = null;
                  this.render();
                  this._flushDeferredFocusRender();
                },
              }, '취소')
            )
          );
          continue;
        }

        const metaParts = [`메시지 ${(conv.messages || []).length}개`];
        if (conv.compactedCount > 0 && conv.summary) metaParts.push(`🗜️ 요약(${conv.compactedCount})`);
        if (conv.charHint) metaParts.push(conv.charHint);
        const rel = formatRelativeTime(conv.updatedAt);
        if (rel) metaParts.push(rel);

        listEl.appendChild(
          h(doc, 'div', {
            class: `rh-conv-item${isActive ? ' active' : ''}`,
            'data-conv-id': conv.id,
            onclick: () => this.loadConversationById(conv.id),
          },
            h(doc, 'div', { class: 'rh-conv-item-main' },
              h(doc, 'div', { class: 'rh-conv-item-title' }, `${conv.pinned ? '📌 ' : ''}${conv.title}`),
              h(doc, 'div', { class: 'rh-conv-item-meta' }, metaParts.join(' · '))
            ),
            h(doc, 'div', { class: 'rh-conv-item-actions' },
              h(doc, 'button', {
                class: 'rh-conv-icon-btn',
                'data-conv-action': 'pin',
                title: conv.pinned ? '상단 고정 해제' : '상단 고정',
                onclick: (e) => { e.stopPropagation(); this.togglePinSavedConversation(conv.id); },
              }, conv.pinned ? '📌' : '📍'),
              h(doc, 'button', {
                class: 'rh-conv-icon-btn',
                'data-conv-action': 'rename',
                title: '제목 변경',
                onclick: (e) => {
                  e.stopPropagation();
                  this.editingListTitleId = conv.id;
                  this._editingListTitleDraft = { id: conv.id, text: conv.title };
                  this.render();
                  try {
                    const el = this.doc.querySelector('.rh-conv-panel')?.querySelector?.('.rh-conv-title-input');
                    el?.focus?.();
                    el?.select?.();
                  } catch {}
                },
              }, '✏️'),
              h(doc, 'button', {
                class: 'rh-conv-icon-btn',
                'data-conv-action': 'export',
                title: '마크다운(.md)으로 내보내기',
                onclick: (e) => { e.stopPropagation(); this.exportSavedConversation(conv.id); },
              }, '📤'),
              h(doc, 'button', {
                class: 'rh-conv-icon-btn danger',
                'data-conv-action': 'delete',
                title: '대화 삭제',
                onclick: (e) => { e.stopPropagation(); this.deleteSavedConversation(conv.id); },
              }, '🗑️')
            )
          )
        );
      }
    };

    populateList();

    return h(doc, 'div', { class: 'rh-conv-panel' },
      h(doc, 'div', { class: 'rh-conv-panel-head' },
        h(doc, 'strong', { style: 'font-size:12.5px;' }, `📚 저장된 대화 (${total}개)`),
        h(doc, 'div', { class: 'rh-row', style: 'gap:6px;' },
          h(doc, 'button', {
            class: 'rh-btn primary',
            disabled: this.busy,
            onclick: () => this.startNewConversation({ saveCurrent: true, toast: '새 대화를 시작했습니다.' }),
          }, '+ 새 대화'),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            onclick: () => {
              this.conversationsPanelOpen = false;
              this.editingListTitleId = null;
              this._editingListTitleDraft = null;
              this.render();
              this._flushDeferredFocusRender();
            },
          }, '닫기')
        )
      ),
      h(doc, 'input', {
        class: 'rh-conv-search',
        type: 'search',
        placeholder: '대화 제목 · 내용 · 요약 · 캐릭터 검색...',
        value: this.conversationSearchQuery,
        oninput: (e) => {
          this.conversationSearchQuery = e.target.value;
          populateList();
        },
      }),
      listEl
    );
  }

  renderCompactionCard() {
    const doc = this.doc;
    const uncompacted = measureUncompactedMessages(this.messages, this.conversationCompactedCount);
    const body = h(doc, 'div', { class: 'rh-compaction-body' });

    if (this.editingSummary) {
      const ta = h(doc, 'textarea', {
        class: 'rh-compaction-textarea',
        value: this._editingSummaryDraft !== null ? this._editingSummaryDraft : this.conversationSummary,
        oninput: (e) => {
          this._editingSummaryDraft = e?.target?.value ?? ta.value;
        },
        onkeydown: (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            this.editingSummary = false;
            this._editingSummaryDraft = null;
            this.render();
            this._flushDeferredFocusRender();
          } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            this.updateCurrentConversationSummary(ta.value);
          }
        },
      });
      body.appendChild(ta);
      body.appendChild(
        h(doc, 'div', { class: 'rh-row', style: 'gap:6px;justify-content:flex-end;' },
          h(doc, 'button', {
            class: 'rh-btn ghost',
            onclick: () => {
              this.editingSummary = false;
              this._editingSummaryDraft = null;
              this.render();
              this._flushDeferredFocusRender();
            },
          }, '취소'),
          h(doc, 'button', {
            class: 'rh-btn primary',
            onclick: () => this.updateCurrentConversationSummary(ta.value),
          }, '요약 저장')
        )
      );
    } else {
      const summaryBox = h(doc, 'div', { class: 'rh-msg-body' });
      renderMarkdown(doc, summaryBox, this.conversationSummary, {
        onCopy: (codeText) => this.copyText(codeText),
      });
      body.appendChild(summaryBox);
      body.appendChild(
        h(doc, 'div', { class: 'rh-row', style: 'gap:6px;flex-wrap:wrap;' },
          h(doc, 'button', {
            class: 'rh-btn',
            onclick: () => {
              this.editingSummary = true;
              this._editingSummaryDraft = this.conversationSummary;
              this.render();
              try { this.doc.querySelector('.rh-compaction-textarea')?.focus?.(); } catch {}
            },
          }, '✏️ 요약 편집'),
          uncompacted.count >= 4 && h(doc, 'button', {
            class: 'rh-btn',
            disabled: this.busy,
            onclick: () => this.compactCurrentConversation({ manual: true }),
          }, '↻ 추가 요약'),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            onclick: () => this.copyText(this.conversationSummary),
          }, '복사'),
          h(doc, 'button', {
            class: 'rh-btn danger',
            onclick: () => this.clearCurrentConversationSummary(),
          }, '✕ 요약 해제')
        )
      );
    }

    const timeText = this.conversationCompactedAt ? formatRelativeTime(this.conversationCompactedAt) : '';
    return h(doc, 'details', {
      class: 'rh-compaction-card',
      'data-rh-details-key': 'compaction-summary',
      open: this.editingSummary ? true : undefined,
    },
      h(doc, 'summary', {},
        h(doc, 'span', {}, `🗜️ 이전 대화 ${this.conversationCompactedCount}건 요약됨 · 후속 요청은 이 요약 + 최근 원문 사용`),
        timeText && h(doc, 'span', { style: 'font-size:10.5px;color:var(--rh-muted);font-weight:400;' }, timeText)
      ),
      body
    );
  }

  renderUserMessageAttachments(attachments) {
    const list = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    if (list.length === 0) return null;
    const doc = this.doc;
    const images = list.filter(a => a.kind === 'image');
    const files = list.filter(a => a.kind !== 'image');

    const children = [];
    if (images.length > 0) {
      children.push(
        h(doc, 'div', { class: 'rh-msg-img-grid' },
          ...images.map(img => {
            const src = img.base64 || img.thumbDataUrl || '';
            const dims = img.width && img.height ? `${img.width}×${img.height}` : '';
            const metaText = [dims, img.sizeBytes ? formatFileSize(img.sizeBytes) : '', (!img.base64 && img.imageOmittedFromStorage) ? '저장 썸네일' : '']
              .filter(Boolean)
              .join(' · ');
            if (src) {
              return h(doc, 'button', {
                type: 'button',
                class: 'rh-msg-img-card',
                title: `${img.name || 'image'}${metaText ? ` (${metaText})` : ''} — 클릭해 크게 보기`,
                onclick: (e) => {
                  e.stopPropagation();
                  this.openImageLightbox(img);
                },
              },
                h(doc, 'img', { class: 'rh-msg-img', src, alt: img.name || 'attached image' }),
                h(doc, 'span', { class: 'rh-msg-img-cap' }, img.name || 'image')
              );
            }
            return h(doc, 'div', { class: 'rh-msg-file-chip' },
              h(doc, 'span', {}, '🖼️'),
              h(doc, 'span', { class: 'rh-msg-file-name' }, img.name || 'image'),
              h(doc, 'span', { class: 'rh-msg-file-meta' }, metaText || '이전 세션 이미지')
            );
          })
        )
      );
    }

    if (files.length > 0) {
      children.push(
        h(doc, 'div', { class: 'rh-msg-file-list' },
          ...files.map(file => {
            const meta = [
              file.lines ? `${file.lines.toLocaleString()}줄` : '',
              file.sizeBytes ? formatFileSize(file.sizeBytes) : '',
              file.truncated ? '일부' : '',
            ].filter(Boolean).join(' · ');
            if (file.content) {
              const previewText = file.content.length > 4000
                ? `${file.content.slice(0, 4000)}\n... (총 ${file.content.length.toLocaleString()}자 중 앞 4,000자 미리보기)`
                : file.content;
              return h(doc, 'details', {
                class: 'rh-msg-file-details',
                'data-rh-details-key': `att-${file.id || file.name}`,
              },
                h(doc, 'summary', { class: 'rh-msg-file-chip' },
                  h(doc, 'span', {}, attachmentIcon(file)),
                  h(doc, 'span', { class: 'rh-msg-file-name' }, file.name || 'file'),
                  meta && h(doc, 'span', { class: 'rh-msg-file-meta' }, meta)
                ),
                h(doc, 'pre', { class: 'rh-msg-file-pre' }, previewText)
              );
            }
            return h(doc, 'div', { class: 'rh-msg-file-chip' },
              h(doc, 'span', {}, attachmentIcon(file)),
              h(doc, 'span', { class: 'rh-msg-file-name' }, file.name || 'file'),
              meta && h(doc, 'span', { class: 'rh-msg-file-meta' }, meta)
            );
          })
        )
      );
    }

    return h(doc, 'div', { class: 'rh-msg-attachments' }, ...children);
  }

  renderPendingAttachmentsTray() {
    const hasPending = this.pendingAttachments && this.pendingAttachments.length > 0;
    const isAttaching = (this._attachingCount || 0) > 0;
    if (!hasPending && !isAttaching) return null;
    const doc = this.doc;
    const attachingChip = isAttaching
      ? h(doc, 'div', { class: 'rh-attach-chip rh-attaching-chip' },
          h(doc, 'span', { class: 'rh-attach-icon' }, '⏳'),
          h(doc, 'div', { class: 'rh-attach-info' },
            h(doc, 'span', { class: 'rh-attach-name' }, '첨부 준비 중…')
          )
        )
      : null;
    if (!hasPending) return attachingChip;
    return h(doc, 'div', { class: 'rh-attach-tray' },
      attachingChip,
      ...(this.pendingAttachments || []).map(att => {
        const isImg = att.kind === 'image';
        const thumbSrc = isImg ? (att.thumbDataUrl || att.base64 || '') : '';
        const meta = isImg
          ? [att.width && att.height ? `${att.width}×${att.height}` : '', att.sizeBytes ? formatFileSize(att.sizeBytes) : ''].filter(Boolean).join(' · ')
          : [att.lines ? `${att.lines.toLocaleString()}줄` : '', att.sizeBytes ? formatFileSize(att.sizeBytes) : ''].filter(Boolean).join(' · ');
        return h(doc, 'div', {
          class: `rh-attach-chip${isImg ? ' is-image' : ''}`,
          title: `${att.name || '첨부'}${meta ? ` (${meta})` : ''}`,
        },
          isImg && thumbSrc
            ? h(doc, 'button', {
                type: 'button',
                class: 'rh-attach-thumb-btn',
                title: '클릭해 이미지 미리보기',
                onclick: () => this.openImageLightbox(att),
              }, h(doc, 'img', { class: 'rh-attach-thumb', src: thumbSrc, alt: att.name || 'image' }))
            : h(doc, 'span', { class: 'rh-attach-icon' }, attachmentIcon(att)),
          h(doc, 'div', { class: 'rh-attach-info' },
            h(doc, 'span', { class: 'rh-attach-name' }, att.name || '첨부 파일'),
            meta && h(doc, 'span', { class: 'rh-attach-meta' }, meta)
          ),
          h(doc, 'button', {
            type: 'button',
            class: 'rh-attach-remove',
            title: '첨부 제거',
            disabled: this.busy,
            onclick: () => this.removePendingAttachment(att.id),
          }, '×')
        );
      }),
      this.pendingAttachments.length >= 2 && h(doc, 'button', {
        type: 'button',
        class: 'rh-attach-clear',
        disabled: this.busy,
        onclick: () => this.clearPendingAttachments(),
      }, '모두 비우기')
    );
  }

  renderImageLightbox() {
    const lb = this.lightboxImage;
    if (!lb) return null;
    const doc = this.doc;
    const metaParts = [];
    if (lb.width && lb.height) metaParts.push(`${lb.width}×${lb.height}`);
    if (lb.sizeBytes) metaParts.push(formatFileSize(lb.sizeBytes));
    if (lb.isThumbOnly) metaParts.push('저장 썸네일');
    return h(doc, 'div', {
      class: 'rh-lightbox-backdrop',
      onclick: (e) => {
        e.stopPropagation();
        this.closeImageLightbox();
      },
    },
      h(doc, 'div', {
        class: 'rh-lightbox',
        onclick: (e) => e.stopPropagation(),
      },
        h(doc, 'div', { class: 'rh-lightbox-bar' },
          h(doc, 'span', { class: 'rh-lightbox-title' },
            lb.name,
            metaParts.length > 0 && h(doc, 'span', { class: 'rh-lightbox-meta' }, ` · ${metaParts.join(' · ')}`)
          ),
          h(doc, 'button', {
            type: 'button',
            class: 'rh-btn ghost',
            onclick: () => this.closeImageLightbox(),
          }, '✕ 닫기')
        ),
        h(doc, 'div', { class: 'rh-lightbox-body' },
          h(doc, 'img', { class: 'rh-lightbox-img', src: lb.src, alt: lb.name || 'image' })
        )
      )
    );
  }

  renderLastUserEditor() {
    const doc = this.doc;
    const atts = Array.isArray(this.editingLastUserAttachments) ? this.editingLastUserAttachments : [];
    const editArea = h(doc, 'textarea', {
      class: 'rh-user-edit-textarea',
      placeholder: '메시지를 수정한 뒤 재송신하세요 (Ctrl+Enter 재송신 · Esc 취소)',
      value: this.editingLastUserText,
      oninput: (e) => {
        this.editingLastUserText = e?.target?.value ?? editArea.value;
      },
      onkeydown: (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          this.submitEditedLastUserMessage(editArea.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this.cancelEditLastUserMessage();
        }
      },
    });
    return h(doc, 'div', { class: 'rh-user-edit-box' },
      atts.length > 0 && h(doc, 'div', { class: 'rh-user-edit-atts' },
        ...atts.map(att => h(doc, 'span', {
          class: 'rh-user-edit-att-chip',
          title: att.name || '첨부',
        },
          h(doc, 'span', {}, `${attachmentIcon(att)} ${att.name || '첨부'}${att.kind === 'image' && !att.base64 ? ' (원본 없음)' : ''}`),
          h(doc, 'button', {
            type: 'button',
            class: 'rh-user-edit-att-remove',
            title: '이 첨부 제외',
            onclick: () => this.removeEditingLastUserAttachment(att.id),
          }, '×')
        ))
      ),
      editArea,
      h(doc, 'div', { class: 'rh-user-edit-actions' },
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn primary rh-btn-resend-submit',
          disabled: this.busy,
          onclick: () => this.submitEditedLastUserMessage(editArea.value),
        }, '🚀 수정 후 재송신'),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ghost rh-btn-resend-cancel',
          disabled: this.busy,
          onclick: () => this.cancelEditLastUserMessage(),
        }, '취소')
      )
    );
  }

  renderTailRecoveryBar() {
    if (!this.deletedTailStash || this.deletedTailStash.length === 0) return null;
    const doc = this.doc;
    const delCheck = this.canDeleteLastMessage();
    const count = this.deletedTailStash.length;
    return h(doc, 'div', { class: 'rh-recovery-bar' },
      h(doc, 'div', { class: 'rh-recovery-info' },
        h(doc, 'span', { class: 'rh-recovery-title' }, `🗑️ 대화 ${count}건 삭제 대기 (확정 전 · 복구 가능)`),
        !delCheck.ok && this.messages.length > 0 && h(doc, 'span', { class: 'rh-recovery-lock' }, `🔒 ${delCheck.reason}`)
      ),
      h(doc, 'div', { class: 'rh-recovery-actions' },
        delCheck.ok && h(doc, 'button', {
          type: 'button',
          class: 'rh-btn danger rh-btn-delete-last-more',
          disabled: this.busy,
          onclick: () => this.deleteLastMessage(),
        }, '🗑️ 이전 대화 더 삭제'),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ghost rh-btn-restore-one',
          disabled: this.busy,
          onclick: () => this.restoreLastDeletedMessage(),
        }, '↩ 1건 복구'),
        count >= 2 && h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ghost rh-btn-restore-all',
          disabled: this.busy,
          onclick: () => this.restoreAllDeletedMessages(),
        }, '전체 복구'),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ok rh-btn-commit-delete',
          disabled: this.busy,
          onclick: () => this.commitDeletedMessages(),
        }, '✓ 삭제 확정')
      )
    );
  }

  renderQuickAskWidget() {
    const doc = this.doc;
    this._streamingBody = null;
    this._acState = { open: false, surface: null, trigger: null, items: [], selectedIndex: 0 };
    const prevQuickInput = doc.querySelector('.rh-quick-input')?.value ?? this.quickAskInput ?? '';
    this.quickAskInput = prevQuickInput;
    const prevQuickScroll = doc.querySelector('.rh-quick-results')?.scrollTop ?? null;
    doc.body.textContent = '';

    const ctx = this.getEffectiveContext();
    const quickPrompts = getQuickPromptsForContext(ctx).slice(0, 4);
    const sessionMsgs = (this.quickAskTurnIndex !== null && this.quickAskTurnIndex < this.messages.length)
      ? this.messages.slice(this.quickAskTurnIndex)
      : [];
    const hasResults = sessionMsgs.length > 0;
    const hasUndo = this.adapter.undoUnitCount() > 0;
    const targetLabel = this.activeSnapshot?.label || ctx.labelText || '자유대화';
    const modelLabel = this.presetState.mode === 'preset'
      ? (this.presetState.preset ? `프리셋: ${this.presetState.preset.name}` : '프리셋')
      : formatModelModeLabel(this.settings.modelMode);

    const triggerQuickSubmit = () => {
      const val = String(inputEl.value || '').trim();
      if (!val || this.busy) return;
      if (val.length > MAX_USER_INPUT_CHARS) {
        this.showToast(`한 요청은 최대 ${MAX_USER_INPUT_CHARS.toLocaleString()}자까지 전송할 수 있습니다 (현재 ${val.length.toLocaleString()}자).`);
        return;
      }
      this._closeAutocomplete({ surface: 'quick', syncSize: false });
      inputEl.value = '';
      this.quickAskInput = '';
      this.submitQuickAsk(val);
    };

    const inputEl = h(doc, 'input', {
      type: 'text',
      class: 'rh-quick-input',
      enterkeyhint: 'send',
      autocomplete: 'off',
      placeholder: hasResults
        ? '이어서 질문 · /스킬 · @대상 입력... (Enter 전송)'
        : '빠르게 질문·요청 · /스킬 · @대상 자동완성 (Enter 전송)',
      value: prevQuickInput,
      oninput: (e) => {
        this.quickAskInput = e.target.value;
        this._updateAutocompleteFromInput('quick', inputEl);
      },
      onkeydown: (e) => {
        if (this._handleAutocompleteKeydown(e, 'quick', inputEl)) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          triggerQuickSubmit();
        } else if (e.key === 'Escape' && !this.confirmDialog && !this.lightboxImage) {
          e.preventDefault();
          e.stopPropagation();
          this.close();
        }
      },
    });

    const actionBtn = this.busy
      ? h(doc, 'button', {
          type: 'button',
          class: 'rh-btn danger rh-quick-submit',
          onclick: () => { this.currentJob?.stop?.('사용자가 요청을 중단했습니다.'); },
        }, '중단')
      : h(doc, 'button', {
          type: 'button',
          class: 'rh-btn primary rh-quick-submit',
          onclick: triggerQuickSubmit,
        }, '전송');

    const stopDragBubble = (e) => e.stopPropagation();
    const isPcQuick = Boolean(this.isQuickFloating && this.isPcViewport);

    const dragBar = h(doc, 'div', {
      class: 'rh-quick-drag-bar',
      title: '드래그하여 위젯 위치를 이동할 수 있습니다',
      onpointerdown: (e) => this._startQuickWidgetDrag(e),
      ontouchstart: (e) => this._startQuickWidgetDrag(e),
      onmousedown: (e) => this._startQuickWidgetDrag(e),
    },
      h(doc, 'div', { class: 'rh-quick-drag-left' },
        h(doc, 'span', { class: 'rh-quick-grip', 'aria-hidden': 'true' }, '⋮⋮'),
        this.isQuickFloating && h(doc, 'span', { class: 'rh-live-dot', style: 'margin-right:0;', title: 'RisuAI 화면과 동시 사용 · 실시간 감지 활성' }),
        h(doc, 'span', { class: 'rh-pill detected rh-quick-target', title: `현재 대상: ${targetLabel}` }, `📍 ${targetLabel}`),
        h(doc, 'span', { class: 'rh-pill rh-hide-mobile' }, modelLabel)
      ),
      h(doc, 'div', {
        class: 'rh-quick-drag-actions',
        onpointerdown: stopDragBubble,
        ontouchstart: stopDragBubble,
        onmousedown: stopDragBubble,
      },
        hasUndo && h(doc, 'button', {
          type: 'button',
          class: 'rh-btn',
          onclick: () => this.undoLatest(),
        }, `되돌리기 (${this.adapter.undoUnitCount()})`),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ghost rh-quick-clear',
          title: '빠른 질문 화면만 비웁니다 (메인 대화 기록은 유지됩니다)',
          disabled: this.busy,
          onclick: () => {
            if (this.busy) return;
            this.quickAskTurnIndex = this.messages.length;
            this.quickAskInput = '';
            this.render();
            this.showToast('빠른 질문 화면을 비웠습니다.');
            this._focusQuickAskInput();
          },
        }, '대화 비우기'),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn rh-quick-to-main',
          title: isPcQuick ? 'PC 오른쪽 도킹 화면으로 전환합니다 (현재 대화 유지)' : '전체 메인 패널로 전환합니다 (현재 대화 유지)',
          onclick: () => this.switchQuickAskToMain(),
        }, isPcQuick ? '도킹 화면 ↗' : '메인 화면 ↗'),
        h(doc, 'button', {
          type: 'button',
          class: 'rh-btn ghost rh-quick-close',
          'aria-label': '닫기',
          onclick: () => this.close(),
        }, '✕')
      )
    );

    const topBar = h(doc, 'div', { class: 'rh-quick-bar' },
      h(doc, 'div', { class: 'rh-quick-icon', 'aria-hidden': 'true' }, '✨'),
      inputEl,
      actionBtn
    );

    const quickStatusParts = [];
    if (this.quickAskTurnIndex > 0) quickStatusParts.push('기존 대화 이어서');
    if (this.referenceChat) quickStatusParts.push('참조 채팅 포함');
    if (this.pendingAttachments?.length > 0) quickStatusParts.push(`메인 대기 첨부 ${this.pendingAttachments.length}개 미전송`);
    if (this.attachedFetchLog) quickStatusParts.push('메인 요청 로그 미전송');
    const quickStatusEl = quickStatusParts.length > 0
      ? h(doc, 'div', { class: 'rh-quick-status' }, quickStatusParts.join(' · '))
      : null;

    const quickAcSlot = h(doc, 'div', { class: 'rh-ac-slot rh-quick-ac-slot' });

    let bodyEl;
    if (!hasResults) {
      bodyEl = quickPrompts.length > 0
        ? h(doc, 'div', { class: 'rh-quick-suggestions' },
            ...quickPrompts.map(q =>
              h(doc, 'button', {
                type: 'button',
                class: 'rh-chip',
                onclick: () => this.submitQuickAsk(q.prompt),
              }, q.label)
            )
          )
        : null;
    } else {
      const resultsEl = h(doc, 'div', { class: 'rh-quick-results' });
      for (let i = 0; i < sessionMsgs.length; i++) {
        const msg = sessionMsgs[i];
        const isLastMsg = i === sessionMsgs.length - 1;
        const msgWrap = h(doc, 'div', { class: `rh-msg ${msg.role}` });
        if (msg.role === 'user') {
          msgWrap.appendChild(
            h(doc, 'div', { class: 'rh-bubble' },
              h(doc, 'div', { class: 'rh-user-text' }, msg.content)
            )
          );
        } else {
          const bubble = h(doc, 'div', { class: 'rh-bubble' });
          let barLeft;
          if (msg.streaming) {
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' }, h(doc, 'span', { class: 'rh-streaming-dot' }), msg.progressLabel || '응답 생성 중...');
          } else if (msg.error) {
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' }, '오류');
          } else {
            const baseLabel = msg.rawView ? 'RisuHelper · 원문' : 'RisuHelper';
            let metaSpan = null;
            if (msg.loopMeta) {
              const m = msg.loopMeta;
              const attemptsSuffix = Number(m.attemptsUsed) > Number(m.callsUsed) ? ` (시도 ${m.attemptsUsed}회)` : '';
              const parts = [`호출 ${m.callsUsed}/${m.maxCalls}${attemptsSuffix}`];
              if (m.toolRuns?.length > 0) parts.push(`읽기 도구 ${m.toolRuns.length}건`);
              if (m.twoTier && !m.twoTier.fallbackReason) parts.push('2-Tier');
              metaSpan = h(doc, 'span', { class: 'rh-msg-meta' }, ` · ${parts.join(' · ')}`);
            }
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' }, baseLabel, metaSpan);
          }

          const barActionButtons = [];
          if (!msg.error && !msg.streaming && (msg.content || msg.rawText)) {
            barActionButtons.push(
              h(doc, 'button', {
                class: `rh-msg-act${msg.rawView ? ' active' : ''}`,
                type: 'button',
                onclick: () => {
                  msg.rawView = !msg.rawView;
                  this.render();
                },
              }, msg.rawView ? '서식 보기' : '원문 보기'),
              h(doc, 'button', {
                class: 'rh-msg-act',
                type: 'button',
                onclick: () => this.copyText(msg.rawView ? (msg.rawText || msg.content) : (msg.content || msg.rawText)),
              }, '복사')
            );
            if (isLastMsg && !this.busy && !msg._continuation && String(msg.rawText || msg.content).length < MAX_ASSISTANT_RESPONSE_CHARS) {
              barActionButtons.push(
                h(doc, 'button', {
                  class: 'rh-msg-act rh-btn-continue-output',
                  type: 'button',
                  title: '답변이 중간에 끊겼을 때 같은 말풍선에 최대 100,000자까지 이어서 출력합니다',
                  onclick: () => this.continueAssistantOutput(msg),
                }, '이어서 출력')
              );
            }
          }
          if (!msg.streaming && isLastMsg) {
            barActionButtons.push(
              h(doc, 'button', {
                class: 'rh-msg-act',
                type: 'button',
                onclick: () => this.switchQuickAskToMain(),
              }, isPcQuick ? '도킹에서 이어가기 ↗' : '메인에서 이어가기 ↗')
            );
          }

          bubble.appendChild(
            h(doc, 'div', { class: 'rh-msg-bar' },
              barLeft,
              barActionButtons.length > 0 ? h(doc, 'div', { class: 'rh-msg-actions' }, ...barActionButtons) : null
            )
          );

          const body = h(doc, 'div', { class: 'rh-msg-body' });
          if (msg.streaming) this._streamingBody = { msg, el: body };
          if (msg.error) {
            body.appendChild(h(doc, 'div', { class: 'rh-banner error' }, `오류: ${msg.error}`));
            if (isLastMsg && !this.busy) {
              body.appendChild(
                h(doc, 'div', { class: 'rh-error-actions' },
                  h(doc, 'button', {
                    type: 'button',
                    class: 'rh-btn primary rh-btn-retry-failed',
                    onclick: () => this.retryFailedLastTurn(),
                  }, '↻ 바로 재시도')
                )
              );
            }
          } else if (msg.rawView) {
            body.appendChild(h(doc, 'pre', { class: 'rh-raw-pre' }, msg.rawText || msg.content));
          } else if (msg.streaming && String(msg.content || '').length > 25000) {
            body.appendChild(h(doc, 'pre', { class: 'rh-stream-pre' }, msg.content));
          } else {
            renderMarkdown(doc, body, msg.content, {
              onCopy: (codeText) => this.copyText(codeText),
            });
          }
          bubble.appendChild(body);
          if (isLastMsg) {
            const contBar = this._renderContinueBar(msg);
            if (contBar) bubble.appendChild(contBar);
          }
          msgWrap.appendChild(bubble);

          for (const err of msg.parseErrors || []) {
            const prefix = err?.kind === 'tool'
              ? '읽기 도구 블록 파싱 실패'
              : err?.kind === 'plan'
                ? '작업 계획 블록 파싱 실패'
                : '제안 블록 파싱 실패';
            msgWrap.appendChild(h(doc, 'div', { class: 'rh-banner error' }, `${prefix}: ${err.error}`));
          }
          const applicable = this.applicableProposals(msg);
          const showApplyAll = applicable.length >= 2 &&
            !applicable.every(item => (item.pinnedTarget?.targetKind || item.preview?.target?.targetKind) === 'chat_input');
          const depCount = showApplyAll ? this.pendingDependencyTargets(msg).length : 0;
          const applyAllLabel = depCount > 0
            ? `모두 적용 (${applicable.length} + 연계 ${depCount})`
            : `모두 적용 (${applicable.length})`;
          const hasGroupUndo = this._hasLiveUndoGroup(msg.groupId);
          if (showApplyAll || hasGroupUndo) {
            msgWrap.appendChild(
              h(doc, 'div', { class: 'rh-row', style: 'gap:6px;flex-wrap:wrap;' },
                showApplyAll && h(doc, 'button', {
                  class: 'rh-btn primary',
                  disabled: this.busy || this.applyingGroup || this._applyingCount > 0,
                  onclick: () => this.applyAllProposals(msg),
                }, applyAllLabel),
                hasGroupUndo && h(doc, 'button', {
                  class: 'rh-btn ghost',
                  title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.',
                  onclick: () => this.commitUndoHistory({ groupId: msg.groupId }),
                }, '✓ 묶음 확정'),
                hasGroupUndo && h(doc, 'button', {
                  class: 'rh-btn danger',
                  onclick: () => this.undoProposalGroup(msg),
                }, '묶음 되돌리기')
              )
            );
          }
          for (const item of msg.proposals || []) {
            msgWrap.appendChild(this.renderProposalCard(item));
          }
        }
        resultsEl.appendChild(msgWrap);
      }
      bodyEl = resultsEl;
    }

    const fallbackPos = !this.isQuickFloating ? normalizeQuickWidgetPos(this.settings.quickAskPos) : null;
    const cardClass = [
      'rh-quick-card',
      this.isQuickFloating ? 'floating' : '',
      fallbackPos ? 'positioned' : '',
      this._quickDrag?.active ? 'dragging' : '',
    ].filter(Boolean).join(' ');

    const card = h(doc, 'section', {
      class: cardClass,
      'data-pc-quick': isPcQuick ? '1' : null,
      style: fallbackPos ? `left:${fallbackPos.left}px;top:${fallbackPos.top}px;` : null,
      role: 'dialog',
      'aria-label': 'RisuHelper 빠른 질문 위젯',
      onclick: (e) => e.stopPropagation(),
    },
      dragBar,
      quickStatusEl,
      topBar,
      quickAcSlot,
      bodyEl
    );

    const shell = h(doc, 'div', {
      class: `rh-shell rh-quick-shell${this.isQuickFloating ? ' floating' : ''}`,
      onclick: this.isQuickFloating ? null : () => this.close(),
    },
      card,
      this.confirmDialog && this.renderConfirmDialog()
    );

    doc.body.appendChild(shell);

    this._syncToastDom();

    if (prevQuickScroll !== null) {
      const nextResults = doc.querySelector('.rh-quick-results');
      if (nextResults) nextResults.scrollTop = prevQuickScroll;
    }

    this._syncQuickAskFrameSize();
    this.viewportHandler?.();
  }

  render() {
    if (this.quickAskOpen) {
      this.renderQuickAskWidget();
      return;
    }
    const doc = this.doc;
    this._streamingBody = null;
    this._acState = { open: false, surface: null, trigger: null, items: [], selectedIndex: 0 };
    const handedOffDraft = this._pendingMainComposerDraft;
    this._pendingMainComposerDraft = null;
    const prevInput = handedOffDraft !== null ? handedOffDraft : (doc.querySelector('.rh-composer-input')?.value ?? '');
    const prevEditUserInput = doc.querySelector('.rh-user-edit-textarea')?.value;
    if (this.editingLastUser && prevEditUserInput !== undefined) {
      this.editingLastUserText = prevEditUserInput;
    }
    const prevTitleInput = this.editingTitle
      ? doc.querySelector('.rh-conv-bar')?.querySelector?.('.rh-conv-title-input')
      : null;
    if (this.editingTitle && prevTitleInput?.value !== undefined) {
      this._editingTitleDraft = prevTitleInput.value;
    }
    const prevListTitleInput = this.editingListTitleId
      ? doc.querySelector('.rh-conv-panel')?.querySelector?.('.rh-conv-title-input')
      : null;
    if (
      this.editingListTitleId &&
      prevListTitleInput?.value !== undefined &&
      prevListTitleInput.getAttribute?.('data-conv-id') === this.editingListTitleId
    ) {
      this._editingListTitleDraft = { id: this.editingListTitleId, text: prevListTitleInput.value };
    }
    const prevSummaryDraft = this.editingSummary
      ? doc.querySelector('.rh-compaction-textarea')?.value
      : undefined;
    if (this.editingSummary && prevSummaryDraft !== undefined) {
      this._editingSummaryDraft = prevSummaryDraft;
    }
    const findSettingsPanelEl = () => {
      if (typeof doc.querySelectorAll === 'function') {
        for (const el of doc.querySelectorAll('.rh-settings-panel')) {
          if (el?.getAttribute?.('data-panel') !== 'preset') return el;
        }
        return null;
      }
      const single = doc.querySelector('.rh-settings-panel');
      return single && single.getAttribute?.('data-panel') !== 'preset' ? single : null;
    };
    const prevSettingsScroll = findSettingsPanelEl()?.scrollTop ?? null;
    const prevConvScroll = doc.querySelector('.rh-conv-panel')?.scrollTop ?? null;
    const prevPresetScroll = doc.querySelector('.rh-preset-body')?.scrollTop ?? null;
    const prevChatScroll = doc.querySelector('.rh-chat')?.scrollTop ?? null;
    const prevDetailsOpen = new Map();
    if (typeof doc.querySelectorAll === 'function') {
      for (const el of doc.querySelectorAll('details[data-rh-details-key]')) {
        const key = el.getAttribute('data-rh-details-key');
        if (key) prevDetailsOpen.set(key, Boolean(el.open));
      }
    }
    doc.body.textContent = '';

    const ctx = this.getEffectiveContext();
    const flavor = this.adapter.detectHostFlavor();
    const pickerOpts = this.buildTargetPickerOptions();
    const subPicker = this.renderSubItemPicker(ctx);
    const quickPrompts = getQuickPromptsForContext(ctx);

    const statusTooltip = this.isDocked
      ? `RisuHelper v${VERSION} · PC 오른쪽 도킹 · ${flavor.name}`
      : `RisuHelper v${VERSION} · ${flavor.name} · ${this.tracker.enabled ? '커서 자동감지 활성' : '수동 대상 모드'}`;
    const hasUndo = this.adapter.undoUnitCount() > 0;

    const header = h(doc, 'header', { class: 'rh-header' },
      h(doc, 'div', { class: 'rh-header-top' },
        h(doc, 'div', { class: 'rh-brand', title: statusTooltip },
          h(doc, 'button', {
            class: `rh-btn rh-menu-btn${this.menuOpen ? ' primary' : ' ghost'}`,
            'aria-label': '메뉴',
            title: '메뉴 (빠른 질문 위젯 · 대화 · 프리셋 · 커서 재감지 · 참고 옵션 · 참조 채팅)',
            onclick: () => {
              this.menuOpen = !this.menuOpen;
              if (this.menuOpen) {
                this.settingsOpen = false;
                this.presetPanelOpen = false;
                this.conversationsPanelOpen = false;
                this.editingListTitleId = null;
                this._editingListTitleDraft = null;
                this.extensionsPanelOpen = false;
              }
              this.render();
              this._flushDeferredFocusRender();
            },
          }, '☰'),
          h(doc, 'div', { class: 'rh-logo' }, 'RH'),
          h(doc, 'div', { class: 'rh-title-wrap' },
            this.isDocked && h(doc, 'span', { class: 'rh-live-dot', style: 'margin-right:0;' }),
            h(doc, 'div', { class: 'rh-title' }, 'RisuHelper')
          )
        ),
        h(doc, 'div', { class: 'rh-header-controls' },
          h(doc, 'button', {
            class: `rh-btn${this.settingsOpen ? ' primary' : ' ghost'}`,
            onclick: () => {
              this.settingsOpen = !this.settingsOpen;
              if (this.settingsOpen) {
                this.menuOpen = false;
                this.presetPanelOpen = false;
                this.conversationsPanelOpen = false;
                this.editingListTitleId = null;
                this._editingListTitleDraft = null;
                this.extensionsPanelOpen = false;
              }
              this.render();
              this._flushDeferredFocusRender();
            },
          }, '설정'),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            disabled: this.busy,
            title: '현재 화면을 비우고 새 대화를 시작합니다 (저장된 대화 목록은 유지됩니다)',
            onclick: () => {
              this.startNewConversation({
                saveCurrent: false,
                toast: '화면을 비웠습니다. 이전 대화는 📚 대화에서 다시 열 수 있습니다.',
              });
            },
          }, '대화 비우기'),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            onclick: () => this.close(),
          }, '닫기')
        )
      ),
      hasUndo && h(doc, 'div', { class: 'rh-actions' },
        h(doc, 'button', {
          class: 'rh-btn',
          title: `다음에 되돌릴 변경: ${this.adapter.peekUndoLabel()}`,
          onclick: () => this.undoLatest(),
        }, `되돌리기 (${this.adapter.undoUnitCount()})`),
        h(doc, 'button', {
          class: 'rh-btn ghost',
          title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.',
          onclick: () => this.commitUndoHistory(),
        }, '✓ 변경 확정')
      )
    );

    const topLevelOpts = [];
    const pickerGroups = [];
    const groupMap = new Map();
    for (const o of pickerOpts) {
      if (o.value === 'auto' || o.value === 'general:') {
        topLevelOpts.push(o);
        continue;
      }
      const gName = o.group || '기타';
      if (!groupMap.has(gName)) {
        const arr = [];
        groupMap.set(gName, arr);
        pickerGroups.push({ label: gName, options: arr });
      }
      groupMap.get(gName).push(o);
    }

    const contextBarChildren = [
      h(doc, 'div', { class: 'rh-row' },
        h(doc, 'select', {
          class: 'rh-select rh-target-select',
          onchange: (e) => this.onSelectTarget(e.target.value),
        },
          ...topLevelOpts.map(o => h(doc, 'option', { value: o.value, selected: o.value === this.currentPickerValue() }, o.label)),
          ...pickerGroups.map(g =>
            h(doc, 'optgroup', { label: g.label },
              ...g.options.map(o => h(doc, 'option', { value: o.value, selected: o.value === this.currentPickerValue() }, o.label))
            )
          )
        )
      ),
    ];

    if (this.manualTarget) {
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-ref-bar' },
          h(doc, 'span', {}, '📌 수동 고정 중'),
          h(doc, 'button', {
            type: 'button',
            class: 'rh-btn ghost',
            onclick: () => this.onSelectTarget('auto'),
          }, '자동감지로 복귀')
        )
      );
    }

    const isNonDefaultModelOrMode =
      this.presetState.mode === 'preset' ||
      this.settings.modelMode !== 'model' ||
      Boolean(this.settings.discoveryModelMode && this.settings.discoveryModelMode !== 'same');
    if (isNonDefaultModelOrMode) {
      const infoParts = [];
      if (this.presetState.mode === 'preset') {
        infoParts.push(this.presetState.preset ? `프리셋 적용 (${this.presetState.preset.name})` : '프리셋 모드');
      }
      if (this.settings.modelMode !== 'model') {
        infoParts.push(`모델: ${formatModelModeLabel(this.settings.modelMode)}`);
      }
      if (this.settings.discoveryModelMode && this.settings.discoveryModelMode !== 'same') {
        infoParts.push(`탐색: ${formatModelModeLabel(this.settings.discoveryModelMode)}`);
      }
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-ref-bar rh-mode-info-bar' },
          h(doc, 'span', {}, infoParts.join(' · '))
        )
      );
    }

    if (subPicker) {
      const rows = Array.isArray(subPicker) ? subPicker : [subPicker];
      for (const pickerEl of rows) {
        if (pickerEl) contextBarChildren.push(h(doc, 'div', { class: 'rh-row' }, pickerEl));
      }
    }

    // When a reference chat is attached, show a slim 1-line dismissible indicator even while the menu is closed.
    if (this.referenceChat) {
      const refIdx = this.referenceChat.index;
      const info = this.referenceInfo?.index === refIdx ? this.referenceInfo : null;
      const refDetail = info?.error
        ? `오류: ${info.error}`
        : info
          ? `메시지 ${info.sent}/${info.messageCount}개${info.omitted > 0 ? (info.hasMemory ? ' · 메모리 보충' : ' · 일부 생략') : ''}`
          : '요청 시 함께 전송';
      contextBarChildren.push(
        h(doc, 'div', { class: info?.error ? 'rh-banner error' : 'rh-ref-bar' },
          h(doc, 'span', {}, `📎 참조 채팅: ${refIdx + 1}번 · ${this.referenceChat.name} (${refDetail})`),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            title: '참조 채팅 연결을 해제합니다',
            onclick: () => {
              this.setReferenceChat(null);
              this.render();
            },
          }, '해제')
        )
      );
    }

    if (this.attachedFetchLog) {
      const log = this.attachedFetchLog;
      const logLabel = `HTTP ${log.status ?? '?'}${log.url ? ` · ${log.url}` : ''}`;
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-ref-bar' },
          h(doc, 'span', {}, `🔍 요청 로그 첨부됨 (1회 전송 후 자동 해제): ${logLabel}`),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            title: '첨부된 요청 로그를 해제합니다',
            onclick: () => {
              this.attachedFetchLog = null;
              this.render();
            },
          }, '해제')
        )
      );
    }

    if (ctx.warnings?.length) {
      for (const w of ctx.warnings) {
        contextBarChildren.push(h(doc, 'div', { class: 'rh-banner' }, w));
      }
    }

    if (this.settings.showDetectDiagnostics && ctx.diagnostics) {
      const sig = ctx.diagnostics.signals || {};
      const lines = [
        `판정: ${ctx.targetKind}${ctx.fieldKey ? ` / ${ctx.fieldKey}` : ''} (화면: ${ctx.screen})`,
        `옆 라벨: "${sig.nearbyLabel || ''}"  placeholder: "${sig.placeholder || ''}"  태그: ${sig.tag || ''}${sig.inputType ? `[${sig.inputType}]` : ''}`,
        `제목: ${(sig.headings || []).join(' | ') || '(없음)'}`,
        `활성 탭: ${(sig.activeTabs || []).join(' | ') || '(없음)'}  로어북 탭: "${sig.loreTabLabel || ''}"`,
        `항목 번호: ${sig.loreIdx ?? '(없음)'}  설정 ID: ${sig.settingId || '(없음)'}`,
        ...(ctx.diagnostics.errors || []).map(e => `무시된 오류: ${e.message}${e.at ? ` (${e.at})` : ''}`),
      ];
      contextBarChildren.push(
        h(doc, 'details', { class: 'rh-preview-details' },
          h(doc, 'summary', {}, `🔎 감지 근거 보기${ctx.diagnostics.errors?.length ? ` · 무시된 오류 ${ctx.diagnostics.errors.length}건` : ''}`),
          h(doc, 'pre', { class: 'rh-preview-pre' }, lines.join('\n'))
        )
      );
    }

    if (this.activeSnapshot?.ok && this.activeSnapshot.moduleUncertain) {
      contextBarChildren.push(h(doc, 'div', { class: 'rh-banner error' },
        '열려 있는 모듈을 자동으로 확정하지 못했습니다. 아래 모듈 선택기에서 편집할 모듈을 직접 선택해 주세요. 선택 전에는 모듈 편집 제안을 적용할 수 없습니다.'));
    }

    if (this.activeSnapshot?.ok && !this.activeSnapshot.moduleUncertain && this.activeSnapshot.orphanedLoreCount > 0) {
      const orphanCount = this.activeSnapshot.orphanedLoreCount;
      const scopeLabel = this.activeSnapshot.orphanedLoreScopeLabel || '로어북';
      const rescueTarget = this.activeSnapshot.orphanedLoreTarget || this.activeSnapshot.target;
      const rescueHostBinding = this.activeSnapshot.hostBinding || null;
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-banner error', style: 'display:flex;flex-direction:column;gap:6px;' },
          h(doc, 'div', {}, `🛟 ${scopeLabel}에서 잘못된 폴더 연결로 화면에 숨겨진 로어북 ${orphanCount}개를 발견했습니다. 삭제된 것이 아니라 DB에 그대로 남아 있으며, 아래 버튼으로 최상위 목록에 바로 복구할 수 있습니다.`),
          h(doc, 'div', { class: 'rh-row' },
            h(doc, 'button', {
              class: 'rh-btn primary',
              onclick: async () => {
                try {
                  const res = await this.adapter.recoverOrphanedLorebooks(rescueTarget, { hostBinding: rescueHostBinding });
                  await this.refreshContextSnapshot();
                  const isMod = rescueTarget?.loreScope === 'module' || rescueTarget?.targetKind === 'module_lorebook';
                  this.render();
                  this.showToast(
                    isMod
                      ? `${res.summary} — ⚠️ 하단 "모듈 수정"을 누르지 말고 다른 설정 탭을 다녀와 다시 여세요!`
                      : res.summary
                  );
                } catch (err) {
                  this.showToast(`복구 실패: ${err.message}`);
                }
              },
            }, `🛟 숨겨진 로어북 ${orphanCount}개 최상위로 복구`)
          )
        )
      );
    }

    const originalLength = this.activeSnapshot?.ok ? String(this.activeSnapshot.content || '').length : 0;
    if (originalLength > this.settings.maxContentChars) {
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-banner' },
          `✂️ 원문 ${originalLength.toLocaleString()}자 중 앞 ${this.settings.maxContentChars.toLocaleString()}자만 모델에 전달됩니다. ` +
          '뒷부분 유실을 막기 위해 전체 덮어쓰기는 차단되고 부분 편집만 적용할 수 있습니다. 설정 › "모델에 보내는 원문 길이"에서 늘릴 수 있습니다.')
      );
    }

    if (this._hasModuleDomMismatch()) {
      const editorInvalid = this._isOpenModuleEditorInvalidated();
      contextBarChildren.push(
        h(doc, 'div', { class: 'rh-banner', style: 'display:flex;flex-direction:column;gap:6px;' },
          h(doc, 'div', {}, editorInvalid
            ? '⚠️ 모듈 항목이 삭제되었거나 순서가 변경되어 열려 있는 "모듈 수정" 화면(tempModule)과 DB 항목 위치가 일치하지 않습니다. 다른 항목 덮어쓰기를 막기 위해 자동 채우기가 중단되었습니다. 하단 "모듈 수정" 버튼을 누르지 말고 다른 탭을 다녀와 모듈을 다시 열어 주세요.'
            : '⚠️ DB와 열려 있는 "모듈 수정" 화면(tempModule) 내용이 다릅니다. 하단 "모듈 수정" 버튼을 누르면 이전 값으로 덮어써지니 누르지 말고 다른 탭을 다녀오거나 아래 버튼으로 입력칸을 채워 주세요.'),
          ...(editorInvalid ? [] : [
            h(doc, 'div', { class: 'rh-row' },
              h(doc, 'button', {
                class: 'rh-btn',
                onclick: async () => {
                  const syncSnap = this._moduleSyncSnapshot();
                  if (!syncSnap) return;
                  const syncRes = await this.syncOpenModuleEditor(
                    syncSnap.target,
                    this._moduleSyncText(syncSnap),
                    {
                      moduleId: syncSnap.hostBinding?.moduleId || null,
                      hostBinding: syncSnap.hostBinding || null,
                      expectedEntryPin: this._moduleEditorPinFromBinding(syncSnap.target?.targetKind, syncSnap.hostBinding),
                    }
                  );
                  this.showToast(syncRes.ok ? syncRes.message : syncRes.reason);
                  this.render();
                },
              }, '📝 DB 최신본을 입력칸에 채우기')
            ),
          ])
        )
      );
    }

    if (this.activeSnapshot && !this.activeSnapshot.ok) {
      contextBarChildren.push(h(doc, 'div', { class: 'rh-banner error' }, this.activeSnapshot.reason));
    } else if (this.activeSnapshot?.content) {
      const content = this.activeSnapshot.content;
      const lineCount = content.split('\n').length;
      const previewHeading = this._isModuleTarget(this.activeSnapshot.target) ? '현재 DB 원문 보기' : '현재 원문 보기';
      const outlineSuffix = content.length > LARGE_TARGET_OUTLINE_THRESHOLD ? ' · 목차 우선 전달' : '';
      contextBarChildren.push(
        h(doc, 'details', { class: 'rh-preview-details', 'data-rh-details-key': 'active-source-preview' },
          h(doc, 'summary', {}, `${previewHeading} (${this.activeSnapshot.label} · ${content.length.toLocaleString()}자 / ${lineCount}줄${outlineSuffix})`),
          h(doc, 'pre', { class: 'rh-preview-pre' }, content.slice(0, 4000) + (content.length > 4000 ? '\n... (일부 생략)' : ''))
        )
      );
    }

    const chatEl = h(doc, 'div', { class: 'rh-chat' });
    if (this.messages.length === 0) {
      if (this.conversationSummary) {
        chatEl.appendChild(this.renderCompactionCard());
      }
      chatEl.appendChild(
        h(doc, 'div', { class: 'rh-empty' },
          h(doc, 'div', { class: 'rh-empty-badge', 'aria-hidden': 'true' }, 'RH'),
          h(doc, 'div', { style: 'font-size:15px;font-weight:700;color:var(--rh-text);' }, `현재 대상: ${this.activeSnapshot?.label || ctx.labelText}`),
          h(doc, 'div', { style: 'max-width:360px;font-size:12.5px;' }, '사용법·설정을 질문하거나, 현재 커서가 위치한 설명·로어북·Lua·정규식·페르소나의 부분 편집, 덮어쓰기, 새로 생성을 요청해 보세요.'),
          h(doc, 'div', { class: 'rh-quick-chips' },
            ...quickPrompts.map(q =>
              h(doc, 'button', {
                class: 'rh-chip',
                onclick: () => {
                  if (this.busy) {
                    this.showToast('현재 응답이 끝난 뒤 전송할 수 있습니다.');
                    return;
                  }
                  if ((this._attachingCount || 0) > 0) {
                    this.showToast('첨부 파일을 준비하는 중입니다. 잠시 후 다시 전송해 주세요.');
                    return;
                  }
                  this.sendMessage(q.prompt);
                },
              }, q.label)
            )
          ),
          h(doc, 'div', { class: 'rh-empty-hint' },
            "'/' 스킬 · '@' 자료 첨부",
            h(doc, 'span', { class: 'rh-hide-mobile' }, ' · Ctrl+Enter 전송'),
            ' · 플로팅 버튼 더블클릭: 빠른 질문'
          )
        )
      );
    } else {
      const hasCompaction = Boolean(this.conversationSummary && this.conversationCompactedCount > 0);
      const compactSplit = hasCompaction
        ? Math.min(this.messages.length, this.conversationCompactedCount)
        : -1;
      for (let msgIdx = 0; msgIdx < this.messages.length; msgIdx++) {
        if (hasCompaction && msgIdx === compactSplit) {
          chatEl.appendChild(this.renderCompactionCard());
        }
        const msg = this.messages[msgIdx];
        const isLastMsg = msgIdx === this.messages.length - 1;
        const isCompacted = hasCompaction && msgIdx < compactSplit;
        const msgWrap = h(doc, 'div', { class: `rh-msg ${msg.role}${isCompacted ? ' compacted' : ''}` });
        if (msg.role === 'user') {
          if (isLastMsg && this.editingLastUser && !isCompacted) {
            msgWrap.appendChild(
              h(doc, 'div', { class: 'rh-bubble editing' }, this.renderLastUserEditor())
            );
          } else {
            const attEl = this.renderUserMessageAttachments(msg.attachments);
            msgWrap.appendChild(
              h(doc, 'div', { class: `rh-bubble${attEl ? ' has-attachments' : ''}` },
                attEl,
                msg.content && h(doc, 'div', { class: 'rh-user-text' }, msg.content),
                isCompacted && h(doc, 'span', { class: 'rh-compacted-tag' }, '요약됨')
              )
            );
            if (isLastMsg && !isCompacted && !this.busy) {
              const delCheck = this.canDeleteLastMessage();
              msgWrap.appendChild(
                h(doc, 'div', { class: 'rh-user-actions' },
                  h(doc, 'button', {
                    type: 'button',
                    class: 'rh-user-act rh-btn-edit-last-user',
                    onclick: () => this.startEditLastUserMessage(),
                  }, '✏️ 수정 후 재송신'),
                  h(doc, 'button', {
                    type: 'button',
                    class: 'rh-user-act rh-btn-resend-last-user',
                    onclick: () => this.resendLastUserMessage(),
                  }, '↻ 재송신'),
                  delCheck.ok && h(doc, 'button', {
                    type: 'button',
                    class: 'rh-user-act danger rh-btn-delete-last',
                    onclick: () => this.deleteLastMessage(),
                  }, '🗑️ 삭제')
                )
              );
            }
          }
        } else {
          const bubble = h(doc, 'div', { class: 'rh-bubble' });
          let barLeft;
          if (msg.streaming) {
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' }, h(doc, 'span', { class: 'rh-streaming-dot' }), msg.progressLabel || '응답 생성 중...');
          } else if (msg.error) {
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' }, '오류');
          } else {
            const baseLabel = msg.rawView ? 'RisuHelper · 원문' : 'RisuHelper';
            let metaSpan = null;
            if (msg.loopMeta) {
              const m = msg.loopMeta;
              const attemptsSuffix = Number(m.attemptsUsed) > Number(m.callsUsed) ? ` (시도 ${m.attemptsUsed}회)` : '';
              const metaParts = m.pipeline?.used
                ? [
                    `계획형 ${m.callsUsed}회 (탐색 ${m.pipeline.step2Executed}·실행 ${m.pipeline.step3Executed})${attemptsSuffix}`,
                    ...(m.pipeline.cancelled ? ['취소됨'] : m.pipeline.partial ? ['부분 완료'] : []),
                  ]
                : [`호출 ${m.callsUsed}/${m.maxCalls}${attemptsSuffix}`];
              if (Number.isFinite(m.totalPromptChars) && m.totalPromptChars > 0) {
                metaParts.push(`${m.totalPromptChars.toLocaleString()}자`);
              }
              if (m.toolRuns?.length > 0) metaParts.push(`읽기 도구 ${m.toolRuns.length}건`);
              if (m.repairedCount > 0) metaParts.push(`자동 수정 ${m.repairedCount}회`);
              if (m.twoTier) {
                metaParts.push(m.twoTier.fallbackReason ? '2-Tier 폴백' : `2-Tier(${m.twoTier.discoveryMode}→${m.twoTier.finalMode})`);
              }
              if (m.budgetTrimmedNotes?.length > 0) metaParts.push('예산 축약');
              metaSpan = h(doc, 'span', { class: 'rh-msg-meta' }, ` · ${metaParts.join(' · ')}`);
            }
            barLeft = h(doc, 'span', { class: 'rh-msg-badge' },
              baseLabel,
              metaSpan,
              isCompacted && h(doc, 'span', { class: 'rh-compacted-tag' }, '요약됨')
            );
          }
          const barActionButtons = [];
          if (!msg.error && !msg.streaming && (msg.content || msg.rawText)) {
            barActionButtons.push(
              h(doc, 'button', {
                class: `rh-msg-act${msg.rawView ? ' active' : ''}`,
                type: 'button',
                onclick: () => {
                  msg.rawView = !msg.rawView;
                  this.render();
                },
              }, msg.rawView ? '서식 보기' : '원문 보기'),
              h(doc, 'button', {
                class: 'rh-msg-act',
                type: 'button',
                onclick: () => this.copyText(msg.rawView ? (msg.rawText || msg.content) : (msg.content || msg.rawText)),
              }, '복사')
            );
            if (isLastMsg && !this.busy && !msg._continuation && String(msg.rawText || msg.content).length < MAX_ASSISTANT_RESPONSE_CHARS) {
              barActionButtons.push(
                h(doc, 'button', {
                  class: 'rh-msg-act rh-btn-continue-output',
                  type: 'button',
                  title: '답변이 중간에 끊겼을 때 같은 말풍선에 최대 100,000자까지 이어서 출력합니다',
                  onclick: () => this.continueAssistantOutput(msg),
                }, '이어서 출력')
              );
            }
          }
          if (isLastMsg && !msg.streaming && !this.busy && !msg.error) {
            const delCheck = this.canDeleteLastMessage();
            if (delCheck.ok) {
              barActionButtons.push(
                h(doc, 'button', {
                  class: 'rh-msg-act danger rh-btn-delete-last',
                  type: 'button',
                  title: '마지막 대화 삭제 (확정 전 복구 가능)',
                  onclick: () => this.deleteLastMessage(),
                }, '삭제')
              );
            } else if (this.deletedTailStash.length > 0 && this.hasAppliedProposal(msg)) {
              barActionButtons.push(
                h(doc, 'span', { class: 'rh-msg-locked', title: delCheck.reason }, '🔒 적용됨')
              );
            }
          }
          const barActions = barActionButtons.length > 0
            ? h(doc, 'div', { class: 'rh-msg-actions' }, ...barActionButtons)
            : null;
          bubble.appendChild(h(doc, 'div', { class: 'rh-msg-bar' }, barLeft, barActions));

          const body = h(doc, 'div', { class: 'rh-msg-body' });
          if (msg.streaming) this._streamingBody = { msg, el: body };
          if (msg.error) {
            body.appendChild(h(doc, 'div', { class: 'rh-banner error' }, `오류: ${msg.error}`));
            if (isLastMsg && !this.busy) {
              const hasPrevUser = msgIdx > 0 && this.messages[msgIdx - 1]?.role === 'user';
              const delCheck = this.canDeleteLastMessage();
              body.appendChild(
                h(doc, 'div', { class: 'rh-error-actions' },
                  hasPrevUser && h(doc, 'button', {
                    type: 'button',
                    class: 'rh-btn primary rh-btn-retry-failed',
                    onclick: () => this.retryFailedLastTurn(),
                  }, '↻ 바로 재시도'),
                  hasPrevUser && delCheck.ok && h(doc, 'button', {
                    type: 'button',
                    class: 'rh-btn rh-btn-edit-retry',
                    onclick: () => {
                      if (this.deleteLastMessage()) {
                        this.startEditLastUserMessage();
                      }
                    },
                  }, '✏️ 질문 수정'),
                  delCheck.ok && h(doc, 'button', {
                    type: 'button',
                    class: 'rh-btn danger rh-btn-delete-last',
                    title: '실패한 응답을 삭제해 직전 사용자 메시지를 수정·재송신하거나 이전 대화를 순차 삭제합니다',
                    onclick: () => this.deleteLastMessage(),
                  }, '🗑️ 마지막 삭제')
                )
              );
            }
          } else if (msg.rawView) {
            body.appendChild(h(doc, 'pre', { class: 'rh-raw-pre' }, msg.rawText || msg.content));
          } else if (msg.streaming && String(msg.content || '').length > 25000) {
            body.appendChild(h(doc, 'pre', { class: 'rh-stream-pre' }, msg.content));
          } else {
            renderMarkdown(doc, body, msg.content, {
              onCopy: (codeText) => this.copyText(codeText),
            });
          }
          bubble.appendChild(body);
          if (isLastMsg) {
            const contBar = this._renderContinueBar(msg);
            if (contBar) bubble.appendChild(contBar);
          }
          if (!msg.streaming && msg.loopMeta && (msg.loopMeta.toolRuns?.length > 0 || msg.loopMeta.repairedCount > 0)) {
            const m = msg.loopMeta;
            const repairEntries = Array.isArray(m.repairHistory) ? m.repairHistory : [];
            const autoSkills = Array.isArray(m.autoAttachedSkillIds) ? m.autoAttachedSkillIds : [];
            const repairEndedWithoutProposal = m.repairedCount > 0 && (msg.proposals || []).length === 0;
            const summaryParts = [];
            if (m.toolRuns?.length > 0) summaryParts.push(`읽기 도구 ${m.toolRuns.length}건 조회`);
            if (autoSkills.length > 0) summaryParts.push(`스킬 자동 첨부 ${autoSkills.length}건`);
            if (m.repairedCount > 0) {
              const allToolOnlyRepairs = repairEntries.length > 0 && repairEntries.every(e => e?.kind === 'tool');
              if (allToolOnlyRepairs) {
                summaryParts.push(repairEndedWithoutProposal
                  ? `도구 호출 오류 재응답 ${m.repairedCount}회`
                  : `도구 호출 오류 자동 수정 ${m.repairedCount}회`);
              } else {
                summaryParts.push(repairEndedWithoutProposal
                  ? `이전 제안 거부 후 재응답 ${m.repairedCount}회`
                  : `제안 오류 자동 수정 ${m.repairedCount}회`);
              }
            }
            bubble.appendChild(
              h(doc, 'details', { class: 'rh-preview-details rh-loop-trace', open: repairEndedWithoutProposal },
                h(doc, 'summary', {}, `${summaryParts.join(' · ')} (자동 단계는 읽기 전용)`),
                h(doc, 'ul', { class: 'rh-loop-trace-list' },
                  ...(m.toolRuns || []).map(run =>
                    h(doc, 'li', { class: `rh-loop-trace-item ${run.ok ? 'ok' : 'fail'}` },
                      `${run.ok ? '✓' : '✗'} [호출 ${run.call}] ${run.label}${!run.ok && run.error ? ` — ${run.error}` : ''}`
                    )
                  ),
                  autoSkills.length > 0 && h(doc, 'li', { class: 'rh-loop-trace-item ok' },
                    `⚡ 도구 결과 기반 스킬 스키마 자동 첨부: ${autoSkills.join(', ')}`
                  ),
                  m.twoTier && h(doc, 'li', { class: `rh-loop-trace-item ${m.twoTier.fallbackReason ? 'fail' : 'ok'}` },
                    m.twoTier.fallbackReason
                      ? `↪ 2-Tier 보조 모델 폴백 (${m.twoTier.fallbackReason}) → 메인 모델(${m.twoTier.finalMode}) 사용`
                      : `⚡ 2-Tier 라우팅: 탐색(${m.twoTier.discoveryMode}) → 최종 작성(${m.twoTier.finalMode})`
                  ),
                  ...repairEntries.flatMap(entry =>
                    (entry.reasons || []).map(reason =>
                      h(doc, 'li', { class: 'rh-loop-trace-item fail' },
                        `↻ [호출 ${entry.call} 거부 사유] ${reason}`
                      )
                    )
                  ),
                  m.repairedCount > 0 && repairEntries.length === 0 && h(doc, 'li', { class: 'rh-loop-trace-item ok' },
                    `↻ 파싱·미리보기 오류를 감지해 ${m.repairedCount}회 자동 수정했습니다.`
                  )
                )
              )
            );
          }
          msgWrap.appendChild(bubble);

          for (const err of msg.parseErrors || []) {
            const prefix = err?.kind === 'tool'
              ? '읽기 도구 블록 파싱 실패'
              : err?.kind === 'plan'
                ? '작업 계획 블록 파싱 실패'
                : '제안 블록 파싱 실패';
            msgWrap.appendChild(h(doc, 'div', { class: 'rh-banner error' }, `${prefix}: ${err.error}`));
          }
          const applicable = this.applicableProposals(msg);
          const showApplyAll = applicable.length >= 2 &&
            !applicable.every(i => (i.pinnedTarget?.targetKind || i.preview?.target?.targetKind) === 'chat_input');
          const depCount = showApplyAll ? this.pendingDependencyTargets(msg).length : 0;
          const applyAllLabel = depCount > 0
            ? `모두 적용 (${applicable.length} + 연계 ${depCount})`
            : `모두 적용 (${applicable.length})`;
          const hasGroupUndo = this._hasLiveUndoGroup(msg.groupId);
          if (showApplyAll || hasGroupUndo) {
            msgWrap.appendChild(
              h(doc, 'div', { class: 'rh-row', style: 'gap:6px;flex-wrap:wrap;' },
                showApplyAll && h(doc, 'button', {
                  class: 'rh-btn primary',
                  disabled: this.busy || this.applyingGroup || this._applyingCount > 0,
                  onclick: () => this.applyAllProposals(msg),
                }, applyAllLabel),
                hasGroupUndo && h(doc, 'button', {
                  class: 'rh-btn ghost',
                  title: '이미 저장되었습니다. 확정하면 되돌리기 기록만 정리됩니다.',
                  onclick: () => this.commitUndoHistory({ groupId: msg.groupId }),
                }, '✓ 묶음 확정'),
                hasGroupUndo && h(doc, 'button', {
                  class: 'rh-btn danger',
                  onclick: () => this.undoProposalGroup(msg),
                }, '묶음 되돌리기')
              )
            );
          }
          for (const item of msg.proposals || []) {
            msgWrap.appendChild(this.renderProposalCard(item));
          }
        }
        chatEl.appendChild(msgWrap);
      }
      if (hasCompaction && compactSplit >= this.messages.length) {
        chatEl.appendChild(this.renderCompactionCard());
      }
    }

    const composerCounter = h(doc, 'div', { class: 'rh-composer-counter' });
    const syncComposerCounter = (rawVal) => {
      const len = String(rawVal || '').length;
      if (len < 2000) {
        if (composerCounter.style) composerCounter.style.display = 'none';
        composerCounter.textContent = '';
        toggleElementClass(composerCounter, 'over', false);
        return;
      }
      if (composerCounter.style) composerCounter.style.display = '';
      const over = len > MAX_USER_INPUT_CHARS;
      composerCounter.textContent = over
        ? `${len.toLocaleString()} / ${MAX_USER_INPUT_CHARS.toLocaleString()}자 (한도 초과)`
        : `${len.toLocaleString()} / ${MAX_USER_INPUT_CHARS.toLocaleString()}자`;
      toggleElementClass(composerCounter, 'over', over);
    };

    const triggerSend = () => {
      if (this.busy) {
        this.showToast('현재 응답이 끝난 뒤 전송할 수 있습니다.');
        return;
      }
      if ((this._attachingCount || 0) > 0) {
        this.showToast('첨부 파일을 준비하는 중입니다. 잠시 후 다시 전송해 주세요.');
        return;
      }
      const val = textarea.value;
      const trimmedVal = String(val || '').trim();
      if (!trimmedVal && this.pendingAttachments.length === 0) return;
      if (trimmedVal.length > MAX_USER_INPUT_CHARS) {
        this.showToast(`한 요청은 최대 ${MAX_USER_INPUT_CHARS.toLocaleString()}자까지 전송할 수 있습니다 (현재 ${trimmedVal.length.toLocaleString()}자).`);
        return;
      }
      this._closeAutocomplete({ surface: 'main', syncSize: false });
      textarea.value = '';
      syncComposerCounter('');
      this.sendMessage(val);
    };

    const textarea = h(doc, 'textarea', {
      class: 'rh-textarea rh-composer-input',
      placeholder: '질문·편집 요청  /스킬  @대상',
      value: prevInput,
      onpaste: (e) => {
        this.handleComposerPaste(e);
      },
      oninput: () => {
        syncComposerCounter(textarea.value);
        this._updateAutocompleteFromInput('main', textarea);
      },
      onkeydown: (e) => {
        if (this._handleAutocompleteKeydown(e, 'main', textarea)) return;
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          triggerSend();
        }
      },
    });
    syncComposerCounter(prevInput);

    const attachBtn = h(doc, 'button', {
      type: 'button',
      class: 'rh-btn rh-btn-attach-file',
      title: '파일·이미지 첨부 (.js, .lua, .txt, .log, .json, .md, .css, .html, .svg, PNG/JPG/WebP/GIF · 입력창 Ctrl+V 붙여넣기 및 드래그 지원)',
      disabled: this.busy,
      onclick: () => this.pickAttachmentsUi(),
    }, '첨부');

    const sendBtn = this.busy
      ? h(doc, 'button', {
          class: 'rh-btn danger',
          onclick: () => { this.currentJob?.stop?.('사용자가 요청을 중단했습니다.'); },
        }, '중단')
      : h(doc, 'button', {
          class: 'rh-btn primary',
          title: '전송 (Ctrl+Enter)',
          onclick: triggerSend,
        }, '전송');

    const pendingTray = this.renderPendingAttachmentsTray();
    const composerAcSlot = h(doc, 'div', { class: 'rh-ac-slot rh-composer-ac-slot' });

    const composer = h(doc, 'div', { class: 'rh-composer' },
      composerAcSlot,
      pendingTray,
      h(doc, 'div', { class: 'rh-composer-row' },
        textarea,
        h(doc, 'div', { class: 'rh-composer-actions' }, attachBtn, sendBtn)
      ),
      composerCounter
    );

    const dropOverlay = h(doc, 'div', { class: 'rh-drop-overlay' },
      h(doc, 'div', { class: 'rh-drop-box' },
        h(doc, 'div', { style: 'font-size:24px;' }, '📎'),
        h(doc, 'div', { style: 'font-weight:700;font-size:14px;' }, '파일 또는 이미지를 여기에 놓으세요'),
        h(doc, 'div', { style: 'font-size:12px;color:var(--rh-muted);' }, '.js, .lua, .txt, .log, .json, .md, .css, .html, .svg · PNG/JPG/WebP/GIF')
      )
    );

    const hasDragFiles = (e) => {
      const types = e?.dataTransfer?.types;
      if (!types) return Boolean(e?.dataTransfer?.files?.length);
      return Array.from(types).includes('Files');
    };

    const drawer = h(doc, 'section', {
      class: `rh-drawer${this.isDocked ? ' docked' : ''}`,
      onclick: (e) => e.stopPropagation(),
      ondragenter: (e) => {
        if (!hasDragFiles(e)) return;
        e.preventDefault?.();
        this._dragDepth = (this._dragDepth || 0) + 1;
        toggleElementClass(drawer, 'rh-drag-over', true);
      },
      ondragover: (e) => {
        if (!hasDragFiles(e)) return;
        e.preventDefault?.();
        try { if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; } catch {}
        toggleElementClass(drawer, 'rh-drag-over', true);
      },
      ondragleave: () => {
        this._dragDepth = Math.max(0, (this._dragDepth || 1) - 1);
        if (this._dragDepth === 0) toggleElementClass(drawer, 'rh-drag-over', false);
      },
      ondrop: (e) => {
        this._dragDepth = 0;
        toggleElementClass(drawer, 'rh-drag-over', false);
        this.handleDropFiles(e);
      },
    },
      header,
      this.renderConversationBar(),
      this.conversationsPanelOpen && this.renderConversationsPanel(),
      h(doc, 'div', { class: 'rh-context-bar' }, ...contextBarChildren),
      this.menuOpen && this.renderMenuPanel(ctx, flavor),
      this.presetPanelOpen && renderPresetPanel(this),
      this.extensionsPanelOpen && this.renderExtensionsPanel(),
      this.settingsOpen && this.renderSettingsPanel(),
      chatEl,
      this.renderTailRecoveryBar(),
      composer,
      dropOverlay,
      this.confirmDialog && this.renderConfirmDialog(),
      this.lightboxImage && this.renderImageLightbox()
    );

    const shell = h(doc, 'div', {
      class: `rh-shell${this.isDocked ? ' docked' : ''}`,
      onclick: this.isDocked ? null : () => this.close(),
    }, drawer);

    doc.body.appendChild(shell);

    this._syncToastDom();

    // Restore collapsible details states and scroll positions so toggles/toasts never jump to top
    if (prevDetailsOpen.size > 0 && typeof doc.querySelectorAll === 'function') {
      for (const el of doc.querySelectorAll('details[data-rh-details-key]')) {
        const key = el.getAttribute('data-rh-details-key');
        if (key === 'compaction-summary' && this.editingSummary) {
          el.open = true;
        } else if (key && prevDetailsOpen.has(key)) {
          el.open = prevDetailsOpen.get(key);
        }
      }
    }
    if (prevSettingsScroll !== null) {
      const settingsPanel = findSettingsPanelEl();
      if (settingsPanel) settingsPanel.scrollTop = prevSettingsScroll;
    }
    if (prevConvScroll !== null) {
      const convPanel = doc.querySelector('.rh-conv-panel');
      if (convPanel) convPanel.scrollTop = prevConvScroll;
    }
    if (prevPresetScroll !== null) {
      const presetBody = doc.querySelector('.rh-preset-body');
      if (presetBody) presetBody.scrollTop = prevPresetScroll;
    }
    if (prevChatScroll !== null) {
      const nextChat = doc.querySelector('.rh-chat');
      if (nextChat) nextChat.scrollTop = prevChatScroll;
    }
    if (handedOffDraft !== null) {
      try { doc.querySelector('.rh-composer-input')?.focus?.(); } catch {}
    }
    this.viewportHandler?.();
  }

  async runWorkspaceAuditUi() {
    try {
      const res = await executeReadTool(this.adapter, { tool: 'audit_workspace', args: { scope: 'all' } });
      this.lastAuditResult = res.result;
      this.menuOpen = false;
      const r = res.result || {};
      if (!r.ok) {
        this.render();
        this.showToast(r.error || '건강검진 실행 실패');
        return;
      }
      if (r.healthy) {
        this.messages.push({
          role: 'assistant',
          content: '🩺 **워크스페이스 건강검진 완료**: 이상 항목이 발견되지 않았습니다(오류 0건 · 경고 0건).',
          proposals: [],
        });
        this.showToast('건강검진 완료: 이상 없음');
      } else {
        const lines = (r.findings || []).map(f => `- [${f.severity === 'error' ? '오류' : '경고'}] **${f.location ?? f.where ?? '항목'}**: ${f.message ?? f.detail ?? ''}`);
        this.messages.push({
          role: 'assistant',
          content:
            `🩺 **워크스페이스 건강검진 결과** (오류 ${r.errorCount || 0}건 · 경고 ${r.warnCount || 0}건)\n\n` +
            lines.join('\n') +
            '\n\n수리가 필요하면 `"방금 건강검진에서 나온 문제들을 워크스페이스 수리 카드로 고쳐 줘"`라고 요청하세요.',
          proposals: [],
        });
        this.showToast(`건강검진 완료: 오류 ${r.errorCount || 0} · 경고 ${r.warnCount || 0}`);
      }
      await this.syncActiveConversationToStore({ touchTimestamp: true, persistNow: true });
      this.render();
      this.scrollChatToBottom({ force: true });
    } catch (err) {
      this.showToast(err?.message || '건강검진 중 오류 발생');
    }
  }

  async exportAuditReport() {
    try {
      const res = await executeReadTool(this.adapter, { tool: 'audit_workspace', args: { scope: 'all' } });
      const host = await executeReadTool(this.adapter, { tool: 'host_info', args: {} });
      const lines = [
        `# RisuHelper 워크스페이스 진단 리포트 (v${VERSION})`,
        `- 호스트: ${host.result?.host || 'unknown'}`,
        `- 시각: ${new Date().toISOString()}`,
        `- 오류: ${res.result?.errorCount || 0}건 · 경고: ${res.result?.warnCount || 0}건`,
        '',
        ...(res.result?.findings || []).map(f => `- [${f.severity}] ${f.location ?? f.where ?? '항목'}: ${f.message ?? f.detail ?? ''}`),
      ];
      const text = lines.join('\n') + '\n';
      const bytes = new TextEncoder().encode(text);
      const isProxyApi = Boolean(this.adapter?.detectHostFlavor?.()?.isProxy);
      if (!isProxyApi && typeof this.api?.save === 'function') {
        await this.api.save('risuhelper-audit.md', bytes);
      } else if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && this.doc?.body) {
        // Works universally across browsers and triggers RisuNest Tauri's SandboxHost download handler
        const blob = new Blob([bytes], { type: 'text/markdown;charset=utf-8' });
        const href = URL.createObjectURL(blob);
        const a = this.doc.createElement('a');
        a.href = href;
        a.download = 'risuhelper-audit.md';
        a.style.display = 'none';
        this.doc.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(href); } catch {} }, 1000);
      } else {
        throw new Error('이 환경에서는 파일 다운로드를 지원하지 않습니다.');
      }
      this.showToast('진단 리포트를 저장했습니다 (risuhelper-audit.md)');
    } catch (err) {
      this.showToast(err?.message || '진단 리포트 저장 실패');
    }
  }

  renderExtensionsPanel() {
    const doc = this.doc;
    const rt = this.adapter.extensionRuntime;
    const rules = rt ? rt.list() : [];
    const activeCount = rules.filter(r => r.enabled).length;
    const alerts = rt ? rt.recentAlerts.slice(-5).reverse() : [];

    return h(doc, 'div', { class: 'rh-settings rh-ext-panel' },
      h(doc, 'div', { class: 'rh-row', style: 'justify-content:space-between;align-items:center;' },
        h(doc, 'strong', {}, `🧩 선언형 상주 확장 (${rules.length}개)`),
        h(doc, 'div', { class: 'rh-row', style: 'gap:6px;' },
          activeCount > 0 && h(doc, 'button', {
            class: 'rh-btn danger',
            title: '실행 중인 모든 상주 확장을 즉시 비활성화하고 호스트 훅을 해제합니다',
            onclick: async () => {
              try {
                const stopped = await rt.disableAll();
                this.showToast(`모든 상주 확장 ${stopped}개를 즉시 중지했습니다.`);
                this.render();
              } catch (err) {
                this.showToast(err?.message || '일괄 중지 실패');
              }
            },
          }, '모두 중지'),
          h(doc, 'button', {
            class: 'rh-btn ghost',
            onclick: () => { this.extensionsPanelOpen = false; this.render(); },
          }, '닫기')
        )
      ),
      h(doc, 'div', { style: 'font-size:11.5px;color:var(--rh-muted);margin:4px 0 8px;' },
        '임의 JS 실행 없이 사용자가 승인한 선언형 규칙만 동작합니다. 지연·오류 시 자동 중지되며 끄거나 언로드하면 호스트 훅이 즉시 해제됩니다.'
      ),
      rules.length === 0
        ? h(doc, 'div', { style: 'font-size:12px;color:var(--rh-muted);padding:8px 0;' },
            '등록된 상주 확장 규칙이 없습니다. 채팅에서 "TTS에서 별표 지문 제거 규칙 추가해 줘"처럼 요청해 승인 카드로 추가할 수 있습니다.'
          )
        : h(doc, 'div', { style: 'display:flex;flex-direction:column;gap:6px;' },
            ...rules.map(r => h(doc, 'div', {
              class: 'rh-ext-item',
              style: 'border:1px solid var(--rh-border);border-radius:8px;padding:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;',
            },
              h(doc, 'div', { style: 'min-width:0;' },
                h(doc, 'div', { style: 'font-size:12.5px;font-weight:600;' },
                  `${r.name} `,
                  h(doc, 'span', { style: 'font-size:11px;color:var(--rh-muted);font-weight:400;' }, `(${r.typeLabel})`)
                ),
                h(doc, 'div', { style: `font-size:11px;color:${r.trippedReason ? 'var(--rh-err-text)' : 'var(--rh-muted)'};` },
                  r.trippedReason
                    ? `⚠️ ${r.trippedReason}`
                    : (r.supported ? (r.enabled ? '활성 · 호스트 훅 연결됨' : '비활성') : '현재 호스트 미지원')
                )
              ),
              h(doc, 'div', { class: 'rh-row', style: 'gap:4px;' },
                h(doc, 'button', {
                  class: `rh-btn${r.enabled ? ' primary' : ''}`,
                  disabled: !r.supported,
                  onclick: async () => {
                    try {
                      await rt.toggle(r.id, !r.enabled);
                      this.showToast(`${r.name}: ${!r.enabled ? '활성화' : '비활성화'}`);
                      this.render();
                    } catch (err) {
                      this.showToast(err?.message || '상태 변경 실패');
                    }
                  },
                }, r.enabled ? '켜짐' : '꺼짐'),
                h(doc, 'button', {
                  class: 'rh-btn',
                  onclick: () => {
                    const dr = dryRunExtensionRule(r);
                    this.showToast(dr.ok ? `드라이런 OK (${dr.type}${dr.changed ? ' · 변경 감지' : ''})` : (dr.error || '드라이런 오류'));
                  },
                }, '테스트'),
                h(doc, 'button', {
                  class: 'rh-btn danger',
                  onclick: async () => {
                    const ok = await this.askConfirm({
                      title: '상주 확장 규칙을 삭제할까요?',
                      message: `${this._quoteLabel(r.name)} 상주 확장 규칙을 삭제합니다.`,
                      detail: '연결된 호스트 훅이 즉시 해제됩니다.',
                      confirmLabel: '예, 삭제합니다',
                      tone: 'danger',
                    });
                    if (!ok) return;
                    try {
                      await rt.remove(r.id);
                      this.showToast(`${r.name} 규칙 삭제 완료`);
                      this.render();
                    } catch (err) {
                      this.showToast(err?.message || '삭제 실패');
                    }
                  },
                }, '삭제')
              )
            ))
          ),
      alerts.length > 0 && h(doc, 'div', { style: 'margin-top:8px;font-size:11.5px;color:var(--rh-muted);' },
        h(doc, 'strong', {}, '최근 응답 점검 알림'),
        ...alerts.map(a => h(doc, 'div', {}, `• [${a.label}] ${(a.warnings || []).join(', ')}`))
      )
    );
  }

  async destroy() {
    this._destroyed = true;
    await this._endQuickWidgetDrag({ commit: false });
    this._unbindQuickAskKeys();
    this._unbindMainEscapeKey();
    this._closeConfirm(false, { render: false });
    clearTimeout(this.toastTimer);
    this.notifier?.dispose?.();
    if (this._undoSaveTimer) {
      await this.flushUndoState();
    }
    if (this._convSaveTimer) {
      await this.flushConversations();
    }
    this.currentJob?.stop?.('플러그인이 언로드되었습니다.');
    this._stopDuskInteropHost();
    await this.adapter.stopDuskIpc();
    try { await this.adapter.extensionRuntime?.dispose?.(); } catch {}
    for (const unsub of this._risunestCleanups || []) {
      try { await unsub(); } catch {}
    }
    this._risunestCleanups = [];
    await this.tracker.stop();
    const win = this.doc.defaultView;
    if (win?.visualViewport && this.viewportHandler) {
      win.visualViewport.removeEventListener('resize', this.viewportHandler);
      win.visualViewport.removeEventListener('scroll', this.viewportHandler);
    }
    if (typeof this.api.unregisterUIPart === 'function') {
      for (const id of this.registeredIds) {
        try { await this.api.unregisterUIPart(id); } catch {}
      }
    }
    this.registeredIds = [];
  }
}

export { RisuHelperApp };
