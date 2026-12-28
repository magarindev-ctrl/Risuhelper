// Type definitions for RisuHelper (checkJs static type checking; zero runtime footprint)

interface RisuStorageDriver {
  getItem(key: string): Promise<any> | any;
  setItem(key: string, value: any): Promise<void> | void;
  removeItem?(key: string): Promise<void> | void;
}

interface RisuSafeElementList {
  length(): Promise<number>;
  at(index: number): Promise<RisuSafeElement | null>;
}

interface RisuSafeElement {
  getOuterHTML?(): Promise<string>;
  getInnerHTML?(): Promise<string>;
  nodeName?(): Promise<string>;
  textContent?(): Promise<string>;
  innerText?(): Promise<string>;
  getClassName?(): Promise<string>;
  getAttribute?(name: string): Promise<string | null>;
  setAttribute?(name: string, value: string): Promise<void>;
  getStyle?(name: string): Promise<string>;
  setStyle?(name: string, value: string): Promise<void>;
  setStyleAttribute?(css: string): Promise<void>;
  setTextContent?(text: string): Promise<void>;
  getParent?(): Promise<RisuSafeElement | null>;
  getChildren?(): Promise<RisuSafeElementList>;
  querySelector?(selector: string): Promise<RisuSafeElement | null>;
  querySelectorAll?(selector: string): Promise<RisuSafeElementList>;
  getBoundingClientRect?(): Promise<{ left: number; top: number; width: number; height: number; right?: number; bottom?: number }>;
  addEventListener?(type: string, fn: (...args: any[]) => any): Promise<any>;
  removeEventListener?(type: string, id: any): Promise<any>;
  appendChild?(child: RisuSafeElement): Promise<any>;
  remove?(): Promise<void>;
  [key: string]: any;
}

interface RisuRootDocument extends RisuSafeElement {
  createElement?(tag: string): Promise<RisuSafeElement>;
  [key: string]: any;
}

interface RisuLorebookEntry {
  key?: string;
  secondkey?: string;
  insertorder?: number;
  comment?: string;
  content?: string;
  mode?: string;
  alwaysActive?: boolean;
  selective?: boolean;
  useRegex?: boolean;
  bookVersion?: number;
  id?: string;
  folder?: string;
  extentions?: Record<string, any>;
  [key: string]: any;
}

interface RisuRegexScript {
  comment?: string;
  in?: string;
  out?: string;
  type?: string;
  flag?: string;
  ableFlag?: boolean;
  [key: string]: any;
}

interface RisuTriggerEffect {
  type: string;
  code?: string;
  indent?: number;
  [key: string]: any;
}

interface RisuTriggerScript {
  comment?: string;
  type?: string;
  conditions?: any[];
  effect?: RisuTriggerEffect[];
  lowLevelAccess?: boolean;
  [key: string]: any;
}

interface RisuChatMessage {
  role?: string;
  data?: string;
  chatId?: string;
  time?: number;
  saying?: string;
  name?: string;
  [key: string]: any;
}

interface RisuChat {
  id?: string;
  name?: string;
  note?: string;
  fmIndex?: number;
  message?: RisuChatMessage[];
  localLore?: RisuLorebookEntry[];
  scriptstate?: Record<string, any>;
  bindedPersona?: string;
  modules?: string[];
  hypaV3Data?: Record<string, any>;
  hypaV2Data?: Record<string, any>;
  supaMemoryData?: string;
  [key: string]: any;
}

interface OnboardingOption {
  label: string;
  value: string;
}

interface OnboardingQuestion {
  id: string;
  title: string;
  description?: string;
  type: 'single' | 'multiple' | 'text';
  varName: string;
  required?: boolean;
  placeholder?: string;
  options?: OnboardingOption[];
}

interface CharacterOnboarding {
  enabled: boolean;
  mode?: 'form' | 'html';
  title?: string;
  description?: string;
  html?: string;
  fullCustomHTML?: boolean;
  floatingButton?: boolean;
  floatingButtonHTML?: string;
  questions?: OnboardingQuestion[];
  fields?: Array<Record<string, any>>;
}

interface RisuPluginRecord {
  name: string;
  displayName?: string;
  script: string;
  arguments: Record<string, 'int' | 'string' | string[]>;
  realArg: Record<string, number | string>;
  version?: 1 | 2 | '2.1' | '3.0';
  customLink: Array<{ link: string; hoverText?: string }>;
  argMeta: Record<string, Record<string, string>>;
  versionOfPlugin?: string;
  updateURL?: string;
  enabled?: boolean;
  allowedIPC?: string[];
}

interface RisuCharacter {
  chaId?: string;
  type?: string;
  name?: string;
  desc?: string;
  firstMessage?: string;
  alternateGreetings?: string[];
  personality?: string;
  scenario?: string;
  systemPrompt?: string;
  replaceGlobalNote?: string;
  exampleMessage?: string;
  creatorNotes?: string;
  additionalText?: string;
  backgroundHTML?: string;
  tags?: string[];
  bias?: Array<Array<string | number>>;
  globalLore?: RisuLorebookEntry[];
  customscript?: RisuRegexScript[];
  triggerscript?: RisuTriggerScript[];
  chats?: RisuChat[];
  chatPage?: number;
  loreSettings?: Record<string, any>;
  onboarding?: CharacterOnboarding;
  [key: string]: any;
}

interface RisuModule {
  id?: string;
  name?: string;
  description?: string;
  namespace?: string;
  lorebook?: RisuLorebookEntry[];
  regex?: RisuRegexScript[];
  trigger?: RisuTriggerScript[];
  backgroundEmbedding?: string;
  lowLevelAccess?: boolean;
  hideIcon?: boolean;
  [key: string]: any;
}

interface RisuPersona {
  id?: string;
  name?: string;
  personaPrompt?: string;
  note?: string;
  largePortrait?: boolean;
  [key: string]: any;
}

interface RisuDatabase {
  characters?: RisuCharacter[];
  modules?: RisuModule[];
  enabledModules?: string[];
  personas?: RisuPersona[];
  selectedPersona?: number;
  plugins?: RisuPluginRecord[];
  __partialKeys?: string[];
  botPresets?: Array<Record<string, any>>;
  botPresetsId?: number;
  [key: string]: any;
}

interface GetDatabaseOptions {
  /** Optional host-specific read options for upstream getDatabase(includeOnly, options). */
  [key: string]: any;
}

interface RunLLMModelOptions {
  mode: string;
  messages: any[];
  allowPlugins?: boolean;
  abortSignal?: AbortSignal;
  staticModel?: string;
  [key: string]: any;
}

interface CreateInlayOptions {
  name?: string;
  ext?: string;
  [key: string]: any;
}

interface RisuaiApi {
  pluginStorage?: RisuStorageDriver;
  safeLocalStorage?: RisuStorageDriver;
  getLocalPluginStorage?(): Promise<RisuStorageDriver | null>;
  getColorScheme?(): Promise<any>;
  registerButton?(meta: Record<string, any>, callback: () => any): Promise<any>;
  registerSetting?(name: string, callback: () => any, icon?: string, iconType?: string, id?: string): Promise<any>;
  unregisterUIPart?(id: any): Promise<any>;
  onUnload?(fn: () => any): Promise<any>;
  showContainer?(mode?: string): Promise<any>;
  hideContainer?(): Promise<any>;
  getRootDocument?(): Promise<RisuRootDocument | null>;
  getCharacter?(): Promise<RisuCharacter | null>;
  setCharacter?(char: RisuCharacter): Promise<any>;
  getCurrentCharacterIndex?(): Promise<number>;
  getCurrentChatIndex?(): Promise<number>;
  getChatFromIndex?(charIdx: number, chatIdx?: number): Promise<RisuChat | null>;
  setChatToIndex?(charIdx: number, chatIdx: number, chat: RisuChat): Promise<any>;
  getDatabase?(includeOnly?: string[] | 'all', options?: GetDatabaseOptions): Promise<RisuDatabase | null>;
  patchDatabase?(operations: Array<Record<string, any>>): Promise<any>;
  setDatabase?(db: Partial<RisuDatabase>): Promise<any>;
  setDatabaseLite?(db: Partial<RisuDatabase>): Promise<any>;
  runLLMModel?(args: RunLLMModelOptions): Promise<any>;
  requestPluginLLM?(args: Record<string, any>): Promise<any>;
  similaritySearchScored?(...args: any[]): Promise<any>;
  createEmbeddingIndex?(...args: any[]): Promise<any>;
  nativeFetch?(url: string, options?: Record<string, any>): Promise<any>;
  risuFetch?(url: string, options?: Record<string, any>): Promise<any>;
  getAsset?(path: string): Promise<any>;
  saveAsset?(bytes: Uint8Array, name?: string, ext?: string): Promise<any>;
  createInlay?(data: Uint8Array | string, options?: CreateInlayOptions): Promise<string | null>;
  [key: string]: any;
}

interface CodedError extends Error {
  code?: string;
  undoId?: string | null;
  partialApplied?: boolean;
  undoRecordRemoved?: boolean;
  conflictedIds?: string[];
  [key: string]: any;
}

interface HostBinding {
  charId?: string | null;
  charName?: string | null;
  charIndex?: number | null;
  noActiveCharacterAtRequest?: boolean;
  chatId?: string | null;
  chatIndex?: number | null;
  chatName?: string | null;
  chatFingerprint?: Record<string, any> | null;
  chatExactUniqueAtCapture?: boolean;
  chatHeaderUniqueAtCapture?: boolean;
  chatIdUniqueAtCapture?: boolean;
  targetCharIndex?: number | null;
  targetChatIndex?: number | null;
  crossCharacter?: boolean;
  crossChat?: boolean;
  moduleId?: string | null;
  moduleIndex?: number | null;
  pinnedModuleOwner?: Record<string, any> | null;
  personaIndex?: number | null;
  personaId?: string | null;
  personaPromptHash?: string;
  pinnedPersona?: Record<string, any> | null;
  selectedPersonaAtRequest?: Record<string, any> | null;
  chatBinding?: Record<string, any> | null;
  beforeFields?: Record<string, any>;
  fromProposalPin?: boolean;
  pinnedLore?: Record<string, any> | null;
  pinnedLoreKind?: string | null;
  pluginName?: string | null;
  pluginOperation?: 'create' | 'update' | null;
  pluginApiVersion?: string | null;
  pluginScriptHash?: string | null;
  beforeScriptHash?: string | null;
  afterScriptHash?: string | null;
  beforeOnboardingHash?: string | null;
  generatedQuestionIds?: string[];
  [key: string]: any;
}

interface HostActionResult {
  ok: boolean;
  code?: string;
  error?: string;
  reason?: string;
  repreviewable?: boolean;
  permissionDenied?: boolean;
  moduleUncertain?: boolean;
  before?: any;
  after?: any;
  label?: string;
  baseLabel?: string;
  target?: Record<string, any>;
  hostBinding?: HostBinding;
  metaChanges?: Array<{ key?: string; label: string; before: any; after: any }>;
  warning?: string | null;
  cbsPreview?: any;
  requiresConfirm?: boolean;
  destructiveWarning?: string;
  confirmLabel?: string;
  char?: RisuCharacter | null;
  charIndex?: number;
  activeCharIndex?: number;
  activeChatIndex?: number;
  chat?: RisuChat | null;
  chatIndex?: number;
  nextChat?: RisuChat | null;
  crossCharacter?: boolean;
  crossChat?: boolean;
  snap?: Record<string, any>;
  fullList?: any[];
  idx?: number;
  existing?: any;
  entry?: any;
  canDirectInstall?: boolean;
  directInstallReason?: string;
  pluginName?: string;
  pluginOperation?: 'create' | 'update';
  pluginRisks?: Array<{ severity: string; code: string; label: string; detail: string }>;
  pluginArgChanges?: { addedArgs: string[]; removedArgs: string[]; retypedArgs: string[]; preservedArgKeys: string[] };
  validatedScript?: string;
  module?: RisuModule;
  fullRegexList?: RisuRegexScript[];
  mode?: string;
  name?: string;
  decoded?: { bytes: Uint8Array; mimeType: any };
  notice?: string;
  pinnedMemory?: Record<string, any>;
  memoryType?: string;
  op?: string;
  summaryIndex?: number;
  addedEntry?: any;
  [key: string]: any;
}

interface ConversationMessage {
  role: string;
  content: string;
  rawText?: string;
  error?: string | boolean;
  groupId?: string | null;
  attachments?: any[];
  parseErrors?: any[];
  loopMeta?: Record<string, any>;
  proposals?: any[];
  requestBinding?: HostBinding | null;
  readLorePins?: any[];
  readItemPins?: any[];
  requestCtx?: Record<string, any>;
  [key: string]: any;
}

interface AttachmentRecord {
  id: string;
  kind: string;
  name: string;
  ext?: string;
  lang?: any;
  mimeType?: string;
  sizeBytes?: number;
  chars?: number;
  originalChars?: number;
  lines?: number;
  truncated?: boolean;
  resized?: boolean;
  width?: number;
  height?: number;
  content?: string;
  base64?: string;
  thumbDataUrl?: string;
  source?: string;
  [key: string]: any;
}

interface ExtensionRule {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  mode?: string;
  pattern?: string;
  flags?: string;
  replacement?: string;
  stage?: string;
  find?: string;
  replace?: string;
  useRegex?: boolean;
  requirePatterns?: any;
  forbidPatterns?: any;
  watchVars?: any;
  notifyLabel?: string;
  exposedTools?: any;
  channel?: string;
  targetPlugin?: string;
  allowReadOnlyQueries?: boolean;
  [key: string]: any;
}

interface FocusDiagnostics {
  [key: string]: any;
}

interface RisuHelperSettings {
  modelMode: string;
  discoveryModelMode: string;
  timeoutSeconds: number;
  maxHistoryTurns: number;
  maxContentChars: number;
  maxRequestChars: number;
  confirmLargePlan: boolean;
  autoCompactChat: boolean;
  maxLlmCalls?: number;
  maxPipelineCalls?: number;
  dockMode?: boolean;
  wideMode?: boolean;
  notifySound?: boolean;
  [key: string]: any;
}

interface PresetToggleItem {
  key: string;
  rawKey: string;
  label: string;
  group: string;
  value: string;
  type: string;
  options?: string[];
  sources?: string[];
  [key: string]: any;
}

interface PresetPromptMessage {
  role: string;
  content: string;
  multimodals?: any[];
  [key: string]: any;
}

interface PipelineLogEvent {
  call: number;
  phase: string;
  promptChars: number;
  mode?: any;
  goal?: any;
  stepIndex?: number;
  label?: any;
  outputChars?: number;
  proposalCount?: number;
  summaryChars?: number;
  [key: string]: any;
}

interface Window {
  risuai?: RisuaiApi;
  Risuai?: RisuaiApi;
}

declare var risuai: RisuaiApi | undefined;
declare var Risuai: RisuaiApi | undefined;
