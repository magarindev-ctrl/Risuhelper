// SPDX-License-Identifier: GPL-3.0-only
// Slash (`/`) skill picker & `@` workspace target autocomplete + 0-call pre-loading
// for RisuHelper's main composer and Quick-Ask widget (v1.3.0+).

import {
  ALLOWED_CHAR_FIELDS,
  CHAR_FIELD_META,
} from './version.js';
import { AUTHOR_NOTE_FIELD } from './fields.js';
import { listChats, chatName, isColdStoredChat } from './chat-transfer.js';
import {
  extractLuaFromTriggers,
  buildShownItemKey,
  buildLoreEntryUnlockKey,
  buildContentBoundUnlockKey,
  buildPinnedLoreIdentity,
  buildPinnedPersonaIdentity,
  buildPinnedRegexIdentity,
  hashTextExact,
} from './host-adapter.js';
import {
  getSkillCatalog,
  resolveDirectSkillId,
  findMatchingSkills,
  getSkillById,
  isSkillSupported,
} from './skills.js';

const QUICK_FIELD_TARGETS = [
  { key: 'desc', insert: '@desc', badge: '필드', subtitle: '캐릭터 설명 (Description)', search: 'desc 설명 디스크립션 description' },
  { key: 'systemPrompt', insert: '@systemPrompt', badge: '필드', subtitle: '시스템 프롬프트 (System Prompt)', search: 'systemPrompt 시스템 프롬프트 시프' },
  { key: 'firstMessage', insert: '@firstMessage', badge: '필드', subtitle: '기본 첫 메시지 (First Message)', search: 'firstMessage 첫 메시지 퍼메 인사말' },
  { key: 'authorNote', insert: '@authorNote', badge: '채팅', subtitle: '현재 채팅 작가의 노트 (Author Note)', search: 'authorNote 작가의 노트 작노' },
  { key: 'lua', insert: '@lua', badge: '스크립트', subtitle: '현재 캐릭터 Lua 트리거 코드', search: 'lua 루아 트리거 스크립트' },
  { key: 'config', insert: '@config', badge: '설정', subtitle: 'RisuAI 허용 전역 설정값', search: 'config 설정 컨피그 temperature customCSS guiHTML' },
  { key: 'replaceGlobalNote', insert: '@replaceGlobalNote', badge: '필드', subtitle: '글로벌 노트 덮어쓰기 (Replace Global Note)', search: 'replaceGlobalNote 글로벌 노트 글노' },
  { key: 'depthPrompt', insert: '@depthPrompt', badge: '필드', subtitle: '깊이 프롬프트 (Depth Prompt)', search: 'depthPrompt 깊이 프롬프트 뎁스' },
  { key: 'backgroundHTML', insert: '@backgroundHTML', badge: '필드', subtitle: '백그라운드 임베딩 (Background HTML)', search: 'backgroundHTML 백그라운드 임베딩 html css' },
];

const FIELD_ALIASES = {
  desc: 'desc',
  설명: 'desc',
  디스크립션: 'desc',
  systemprompt: 'systemPrompt',
  시프: 'systemPrompt',
  시스템프롬프트: 'systemPrompt',
  firstmessage: 'firstMessage',
  첫메시지: 'firstMessage',
  퍼메: 'firstMessage',
  authornote: AUTHOR_NOTE_FIELD,
  작노: AUTHOR_NOTE_FIELD,
  작가의노트: AUTHOR_NOTE_FIELD,
  replaceglobalnote: 'replaceGlobalNote',
  글노: 'replaceGlobalNote',
  글로벌노트: 'replaceGlobalNote',
  depthprompt: 'depthPrompt',
  깊이프롬프트: 'depthPrompt',
  backgroundhtml: 'backgroundHTML',
  백그라운드: 'backgroundHTML',
  personality: 'personality',
  성격: 'personality',
  scenario: 'scenario',
  시나리오: 'scenario',
  examplemessage: 'exampleMessage',
  예시대화: 'exampleMessage',
  creatornotes: 'creatorNotes',
  제작자코멘트: 'creatorNotes',
  posthistoryinstructions: 'postHistoryInstructions',
  defaultvariables: 'defaultVariables',
  custommoduletoggle: 'customModuleToggle',
  translatornote: 'translatorNote',
  additionaltext: 'additionalText',
  virtualscript: 'virtualscript',
  nickname: 'nickname',
  name: 'name',
};

function sanitizeInlineLabel(raw, maxLen = 14) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\s]+/g, '_')
    .replace(/[()[\]{}@/\\,:;"'`]+/g, '');
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function formatIndexedMentionToken(prefix, index0, rawName) {
  const label = sanitizeInlineLabel(rawName, 14);
  return label ? `@${prefix}#${index0 + 1}(${label})` : `@${prefix}#${index0 + 1}`;
}

/**
 * Detects an active `/` (skill) or `@` (target) trigger immediately preceding `cursorPos`.
 * Requires start-of-string or whitespace before `/` or `@` so URLs and emails never trigger.
 */
function detectActiveMentionTrigger(text, cursorPos = null) {
  const raw = String(text ?? '');
  const end = Number.isInteger(cursorPos) && cursorPos >= 0 && cursorPos <= raw.length
    ? cursorPos
    : raw.length;
  let start = end;
  while (start > 0 && !/\s/.test(raw[start - 1])) {
    start--;
    if (end - start > 128) return null;
  }
  if (start >= end) return null;
  const prefix = raw[start];
  if (prefix !== '/' && prefix !== '@') return null;
  const query = raw.slice(start + 1, end);
  return {
    type: prefix === '/' ? 'skill' : 'target',
    prefix,
    query,
    start,
    end,
  };
}

/**
 * Replaces the active trigger span `[trigger.start .. trigger.end]` with `insertToken + ' '`.
 */
function applyMentionSelection(text, trigger, insertToken) {
  const raw = String(text ?? '');
  if (!trigger || !insertToken) {
    return { value: raw, cursorPos: raw.length };
  }
  const head = raw.slice(0, trigger.start);
  const tail = raw.slice(trigger.end);
  const needsTrailingSpace = !tail || !/^\s/.test(tail);
  const inserted = `${insertToken}${needsTrailingSpace ? ' ' : ''}`;
  const value = head + inserted + tail;
  const cursorPos = head.length + inserted.length;
  return { value, cursorPos };
}

/**
 * Builds filtered autocomplete items for `/` built-in skill picker.
 */
function buildSkillPickerItems(capabilities = null, query = '', maxItems = 8) {
  const q = String(query ?? '').trim().toLowerCase();
  const catalog = getSkillCatalog(capabilities, ['core_text', 'chat_input']);
  const scored = [];
  for (const s of catalog) {
    let score = 1;
    if (q) {
      const idL = s.id.toLowerCase();
      const labelL = String(s.label || '').toLowerCase();
      const sumL = String(s.summary || '').toLowerCase();
      const actL = (s.actions || []).join(' ').toLowerCase();
      if (idL === q || labelL === q) score = 100;
      else if (idL.startsWith(q) || labelL.startsWith(q)) score = 60;
      else if (idL.includes(q) || labelL.includes(q)) score = 35;
      else if (actL.includes(q) || sumL.includes(q)) score = 15;
      else score = 0;
    }
    if (score > 0) {
      scored.push({
        score,
        item: {
          type: 'skill',
          id: s.id,
          insert: `/${s.id}`,
          title: `/${s.id}`,
          badge: s.label,
          subtitle: s.summary,
        },
      });
    }
  }
  if (q) scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxItems).map(x => x.item);
}

/**
 * Collects a lightweight 0-token local workspace catalog for `@` target autocomplete.
 * Strictly Read-Only.
 */
async function collectWorkspaceMentionCatalog(adapter) {
  const items = [];
  for (const f of QUICK_FIELD_TARGETS) {
    items.push({
      type: 'target',
      kind: f.key,
      insert: f.insert,
      title: f.insert,
      badge: f.badge,
      subtitle: f.subtitle,
      search: `${f.insert} ${f.subtitle} ${f.search}`.toLowerCase(),
    });
  }
  if (!adapter) return items;

  // Active character lorebooks, regexes, chats
  try {
    const res = await adapter.readActiveCharacter();
    const char = res?.char;
    if (char) {
      if (Array.isArray(char.globalLore)) {
        let count = 0;
        for (let i = 0; i < char.globalLore.length && count < 30; i++) {
          const entry = char.globalLore[i];
          if (!entry || entry.mode === 'folder') continue;
          const name = entry.comment || `로어북 #${i + 1}`;
          const insert = formatIndexedMentionToken('로어북', i, name);
          items.push({
            type: 'target',
            kind: 'lorebook',
            insert,
            title: `로어북 #${i + 1} · ${name}`,
            badge: '로어북',
            subtitle: entry.key ? `키: ${String(entry.key).slice(0, 48)}` : `${String(entry.content || '').length}자`,
            search: `${insert} 로어북 lorebook ${name} ${entry.key || ''}`.toLowerCase(),
          });
          count++;
        }
      }
      if (Array.isArray(char.customscript)) {
        for (let i = 0; i < Math.min(char.customscript.length, 20); i++) {
          const r = char.customscript[i];
          if (!r) continue;
          const name = r.comment || `정규식 #${i + 1}`;
          const insert = formatIndexedMentionToken('정규식', i, name);
          items.push({
            type: 'target',
            kind: 'regex',
            insert,
            title: `정규식 #${i + 1} · ${name}`,
            badge: '정규식',
            subtitle: `${r.type || 'editdisplay'} · ${String(r.in || '').slice(0, 40)}`,
            search: `${insert} 정규식 regex ${name} ${r.type || ''}`.toLowerCase(),
          });
        }
      }
      const chats = listChats(char, res.chatIndex ?? char.chatPage ?? 0);
      for (const c of chats.slice(0, 20)) {
        const insert = formatIndexedMentionToken('채팅', c.index, c.name);
        items.push({
          type: 'target',
          kind: 'chat',
          insert,
          title: `채팅 #${c.index + 1} · ${c.name}`,
          badge: c.current ? '현재 채팅' : '채팅',
          subtitle: c.coldStored ? '콜드 스토리지 보관 중' : `메시지 ${c.messages}개`,
          search: `${insert} 채팅 chat ${c.name}`.toLowerCase(),
        });
      }
    }
  } catch {}

  // Modules
  try {
    const { modules, permissionDenied } = await adapter.readModules();
    if (!permissionDenied && Array.isArray(modules)) {
      for (let i = 0; i < Math.min(modules.length, 25); i++) {
        const m = modules[i];
        if (!m) continue;
        const name = m.name || `모듈 #${i + 1}`;
        const insert = formatIndexedMentionToken('모듈', i, name);
        items.push({
          type: 'target',
          kind: 'module',
          insert,
          title: `모듈 #${i + 1} · ${name}`,
          badge: '모듈',
          subtitle: `로어 ${Array.isArray(m.lorebook) ? m.lorebook.length : 0} · 정규식 ${Array.isArray(m.regex) ? m.regex.length : 0}`,
          search: `${insert} 모듈 module ${name} ${m.namespace || ''} ${m.description || ''}`.toLowerCase(),
        });
      }
    }
  } catch {}

  // Personas
  try {
    const { personas, selectedPersona, permissionDenied } = await adapter.readPersonas();
    if (!permissionDenied && Array.isArray(personas)) {
      for (let i = 0; i < Math.min(personas.length, 20); i++) {
        const p = personas[i];
        if (!p) continue;
        const name = p.name || `페르소나 #${i + 1}`;
        const insert = formatIndexedMentionToken('페르소나', i, name);
        items.push({
          type: 'target',
          kind: 'persona',
          insert,
          title: `페르소나 #${i + 1} · ${name}`,
          badge: i === selectedPersona ? '선택 페르소나' : '페르소나',
          subtitle: p.note || `${String(p.personaPrompt || '').length}자`,
          search: `${insert} 페르소나 persona ${name} ${p.note || ''}`.toLowerCase(),
        });
      }
    }
  } catch {}

  // All characters catalog
  try {
    const cat = await adapter.readCharacterCatalog({ maxItems: 40 });
    if (!cat.permissionDenied && Array.isArray(cat.catalog)) {
      for (const c of cat.catalog) {
        const name = c.name || `캐릭터 #${c.charIndex + 1}`;
        const insert = formatIndexedMentionToken('캐릭터', c.charIndex, name);
        items.push({
          type: 'target',
          kind: 'character',
          insert,
          title: `캐릭터 #${c.charIndex + 1} · ${name}`,
          badge: c.current ? '현재 캐릭터' : '캐릭터',
          subtitle: c.nickname ? `닉네임: ${c.nickname}` : `로어북 ${c.loreCount || 0}개 · 채팅 ${c.chatCount || 0}개`,
          search: `${insert} 캐릭터 character ${name} ${c.nickname || ''} ${(c.tags || []).join(' ')}`.toLowerCase(),
        });
      }
    }
  } catch {}

  return items;
}

/**
 * Filters & ranks `@` workspace target items for the autocomplete popover.
 */
function buildTargetPickerItems(catalog = [], query = '', maxItems = 8) {
  const q = String(query ?? '').trim().toLowerCase();
  const list = Array.isArray(catalog) ? catalog : [];
  if (!q) return list.slice(0, maxItems);

  const scored = [];
  for (const item of list) {
    const insertL = String(item.insert || '').toLowerCase();
    const titleL = String(item.title || '').toLowerCase();
    const searchL = String(item.search || '').toLowerCase();
    let score = 0;
    if (insertL === `@${q}` || titleL === q) score = 100;
    else if (insertL.startsWith(`@${q}`)) score = 70;
    else if (titleL.includes(q)) score = 45;
    else if (searchL.includes(q)) score = 20;
    if (score > 0) scored.push({ score, item });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxItems).map(x => x.item);
}

const KOREAN_PARTICLE_SUFFIX_RE = /(?:에서|으로|이랑|까지|부터|한테|처럼|하고|보다|마저|조차|이나|은|는|이|가|을|를|의|도|만|에|로|와|과|랑)$/;

function stripTrailingPunctuation(raw) {
  let s = String(raw ?? '').trim();
  while (s.length > 0) {
    const ch = s[s.length - 1];
    if ('.,:;!?~"\'”’」』】]'.includes(ch)) {
      s = s.slice(0, -1);
      continue;
    }
    if (ch === ')' && !s.includes('(')) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

function stripKoreanParticle(str) {
  const s = String(str ?? '');
  const stripped = s.replace(KOREAN_PARTICLE_SUFFIX_RE, '');
  return stripped.length > 0 ? stripped : s;
}

function findIndexByNameQuery(list, nameQuery, textFn) {
  const tryMatch = (q) => {
    if (!q) return -1;
    return list.findIndex(item => item && textFn(item).toLowerCase().includes(q));
  };
  const exact = tryMatch(nameQuery);
  if (exact !== -1) return exact;
  const trimmed = stripKoreanParticle(nameQuery);
  if (trimmed && trimmed !== nameQuery) {
    return tryMatch(trimmed);
  }
  return -1;
}

/**
 * Extracts explicitly invoked `/skill_id` (or `/한글라벨`) directives from user input
 * so Call 1 immediately pre-loads those L2 skills with 0 `load_skill` round-trips.
 */
function extractSlashSkillIds(userInput, capabilities = null) {
  const raw = String(userInput ?? '');
  if (!raw.includes('/')) return [];
  const found = [];
  const add = (id) => {
    const def = getSkillById(id);
    if (!def || !isSkillSupported(def, capabilities)) return;
    if (!found.includes(def.id)) found.push(def.id);
  };

  const catalog = getSkillCatalog(capabilities, ['core_text', 'chat_input']);
  const re = /(?:^|\s)\/([A-Za-z0-9_가-힣-]+)/g;
  const seenTokens = new Set();
  let fuzzyChecks = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const rawToken = m[1].trim();
    if (!rawToken || rawToken.length > 40) continue;
    if (seenTokens.has(rawToken)) continue;
    seenTokens.add(rawToken);
    if (seenTokens.size > 128) break;
    const candidates = [rawToken];
    const stripped = stripKoreanParticle(rawToken);
    if (stripped && stripped !== rawToken) candidates.push(stripped);

    let matched = false;
    for (const token of candidates) {
      const direct = resolveDirectSkillId(token);
      if (direct) {
        add(direct);
        matched = true;
        break;
      }
      const norm = token.toLowerCase().replace(/[\s_-]+/g, '');
      const byLabel = catalog.find(s => String(s.label || '').toLowerCase().replace(/[\s·_-]+/g, '') === norm);
      if (byLabel) {
        add(byLabel.id);
        matched = true;
        break;
      }
    }
    if (!matched && stripped.length >= 2 && fuzzyChecks < 32) {
      fuzzyChecks++;
      const fuzzy = findMatchingSkills(stripped, capabilities, 2);
      if (fuzzy.length === 1) add(fuzzy[0].id);
    }
  }
  return found;
}

function clipMentionContent(text, maxChars) {
  const src = String(text ?? '');
  const limit = Math.max(0, Number(maxChars) || 0);
  if (src.length <= limit) {
    return { content: src, truncated: false, totalChars: src.length };
  }
  return {
    content: src.slice(0, limit),
    truncated: true,
    totalChars: src.length,
  };
}

/**
 * Parses `@target` mentions in user input (tolerating Korean particles like `@desc를`,
 * `@로어북#1(세계관)을`, `@로어북#1(세계관).`, `@모듈:상태창에서`) and pre-reads their verbatim
 * content/metadata locally (0 LLM calls, 100% Read-Only) within both per-target and total char caps.
 */
async function resolveAtMentions(
  userInput,
  adapter,
  { maxCharsPerTarget = 8000, maxTotalChars = 24000, maxTargets = 4, requestBinding = null } = {}
) {
  const raw = String(userInput ?? '');
  const result = {
    mentions: [],
    skillIds: [],
    fieldsShownFull: [],
    greetingsShownFull: [],
    itemsShownFull: [],
    readLorePins: [],
    readItemPins: [],
  };
  if (!raw.includes('@') || !adapter) return result;

  const readCharBound = async () => (
    requestBinding && typeof adapter._requireSameActiveCharacter === 'function'
      ? await adapter._requireSameActiveCharacter(requestBinding, '@멘션 조회')
      : await adapter.readActiveCharacter()
  );
  const readChatBound = async () => (
    requestBinding && typeof adapter._requireSameActiveChat === 'function'
      ? await adapter._requireSameActiveChat(requestBinding, '@멘션 조회')
      : await adapter.readActiveChat()
  );

  const addSkill = (id) => {
    if (id && !result.skillIds.includes(id)) result.skillIds.push(id);
  };
  const seenKeys = new Set();
  let remainingTotalChars = Math.max(1000, Number(maxTotalChars) || 24000);

  const clipWithinBudget = (text) => {
    const cap = Math.min(maxCharsPerTarget, remainingTotalChars);
    const clipped = clipMentionContent(text, cap);
    remainingTotalChars = Math.max(0, remainingTotalChars - clipped.content.length);
    return clipped;
  };

  const tokenRe = /(?:^|\s)(@[^\s,;!?]+)/g;
  let m;
  while ((m = tokenRe.exec(raw)) !== null && result.mentions.length < maxTargets && remainingTotalChars >= 200) {
    const cleanedToken = stripTrailingPunctuation(m[1]);
    const body = cleanedToken.slice(1);
    if (!body) continue;

    // 1. Direct field / lua / config shortcuts (tolerating trailing Korean particles like @desc를, @config의)
    const bodyStripped = stripKoreanParticle(body);
    const shortcutCandidates = bodyStripped !== body ? [body, bodyStripped] : [body];

    const matchedConfig = shortcutCandidates.some(c => {
      const l = c.toLowerCase();
      return l === 'config' || l === '설정';
    });
    if (matchedConfig) {
      const dedupeKey = 'config';
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      try {
        const cfg = await adapter.readAllowedConfig();
        if (cfg) {
          const clipped = clipWithinBudget(JSON.stringify(cfg, null, 2));
          result.mentions.push({
            token: `@${bodyStripped}`,
            kind: 'config',
            label: 'RisuAI 허용 설정값 (@config)',
            meta: {},
            ...clipped,
          });
          addSkill('config');
        }
      } catch {}
      continue;
    }

    const matchedLua = shortcutCandidates.some(c => {
      const l = c.toLowerCase();
      return l === 'lua' || l === '루아';
    });
    if (matchedLua) {
      const dedupeKey = 'char_lua';
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      try {
        const { char, charIndex } = await readCharBound();
        if (char) {
          const lua = extractLuaFromTriggers(char.triggerscript);
          const rawCode = lua.code || '';
          const clipped = clipWithinBudget(rawCode);
          const indexKey = buildShownItemKey('lua', { scope: 'character', charIndex });
          const boundKey = buildContentBoundUnlockKey('lua', { scope: 'character', charId: char.chaId ?? char.id ?? null, charIndex }, rawCode);
          const unlockItemKeys = !clipped.truncated ? [indexKey, boundKey] : [];
          result.mentions.push({
            token: `@${bodyStripped}`,
            kind: 'lua',
            label: `현재 캐릭터 Lua 트리거 (${char.name || '(무제)'})`,
            meta: { scope: 'character', charIndex },
            ...clipped,
            ...(!clipped.truncated ? { _unlock: { itemKey: boundKey, itemKeys: unlockItemKeys } } : {}),
          });
          for (const k of unlockItemKeys) {
            if (!result.itemsShownFull.includes(k)) result.itemsShownFull.push(k);
          }
          addSkill('scripts');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      continue;
    }

    let mappedField = null;
    for (const c of shortcutCandidates) {
      mappedField = FIELD_ALIASES[c.toLowerCase()] || (ALLOWED_CHAR_FIELDS.includes(c) ? c : null);
      if (mappedField) break;
    }
    if (mappedField) {
      const dedupeKey = `field:${mappedField}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      try {
        if (mappedField === AUTHOR_NOTE_FIELD) {
          const { chat, char, charIndex, chatIndex } = await readChatBound();
          if (chat) {
            const rawNote = chat.note || '';
            const clipped = clipWithinBudget(rawNote);
            const unlockField = !clipped.truncated ? AUTHOR_NOTE_FIELD : null;
            const boundKey = !clipped.truncated
              ? buildContentBoundUnlockKey('authorNote', { charId: char?.chaId ?? char?.id ?? null, charIndex, chatId: chat.id || null, chatIndex }, rawNote)
              : null;
            result.mentions.push({
              token: `@${mappedField}`,
              kind: 'authorNote',
              label: `작가의 노트 (${chatName(chat, chatIndex)})`,
              meta: { field: AUTHOR_NOTE_FIELD, charIndex, chatIndex },
              ...clipped,
              ...(unlockField ? { _unlock: { field: unlockField, itemKey: boundKey, itemKeys: [boundKey] } } : {}),
            });
            if (unlockField) result.fieldsShownFull.push(unlockField);
            addSkill('char_fields');
          }
        } else {
          const { char, charIndex } = await readCharBound();
          if (char) {
            const val = mappedField === 'depthPrompt' ? (char.depth_prompt?.prompt || '') : (char[mappedField] || '');
            const clipped = clipWithinBudget(val);
            const metaLabel = CHAR_FIELD_META[mappedField]?.label || mappedField;
            const charId = char.chaId ?? char.id ?? null;
            const boundKeys = [];
            if (!clipped.truncated) {
              boundKeys.push(buildContentBoundUnlockKey('char_field', { charId, charIndex, field: mappedField }, val));
              if (mappedField === 'firstMessage') {
                boundKeys.push(buildContentBoundUnlockKey('greeting', { charId, charIndex, greetingIndex: -1 }, val));
              }
            }
            const unlock = !clipped.truncated
              ? (mappedField === 'firstMessage'
                  ? { greetingIndex: -1, field: 'firstMessage', itemKeys: boundKeys }
                  : { field: mappedField, itemKeys: boundKeys })
              : null;
            result.mentions.push({
              token: `@${mappedField}`,
              kind: mappedField === 'firstMessage' ? 'greeting' : 'char_field',
              label: `${metaLabel} (${char.name || '(무제)'})`,
              meta: { field: mappedField, charIndex },
              ...clipped,
              ...(unlock ? { _unlock: unlock } : {}),
            });
            if (unlock?.greetingIndex === -1) result.greetingsShownFull.push(-1);
            if (unlock?.field) result.fieldsShownFull.push(unlock.field);
            addSkill(mappedField === 'firstMessage' ? 'greetings' : 'char_fields');
          }
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      continue;
    }

    // 2. Indexed or named category mentions:
    //    - `@로어북#1(제목)을`, `@로어북#1(제목).`, `@모듈#2에서`, `@캐릭터:에밀리아의`
    let catMatch = body.match(/^(로어북|lorebook|채팅로어북|정규식|regex|모듈|module|페르소나|persona|채팅|chat|캐릭터|character)#(\d+)(\([^)]*\))?(?:[가-힣.,:;!?~"'”’」』】\]]*)?$/i);
    let namedMatch = null;
    if (!catMatch) {
      namedMatch = body.match(/^(로어북|lorebook|채팅로어북|정규식|regex|모듈|module|페르소나|persona|채팅|chat|캐릭터|character):(.+)$/i);
    }
    if (!catMatch && !namedMatch) continue;

    const rawCat = (catMatch ? catMatch[1] : namedMatch[1]).toLowerCase();
    const index1 = catMatch ? Number(catMatch[2]) : null;
    const nameQuery = namedMatch ? String(namedMatch[2]).trim().toLowerCase() : '';
    const idx0 = Number.isInteger(index1) && index1 >= 1 ? index1 - 1 : null;
    const canonicalToken = catMatch
      ? `@${catMatch[1]}#${catMatch[2]}${catMatch[3] || ''}`
      : cleanedToken;

    if (rawCat === '로어북' || rawCat === 'lorebook' || rawCat === '채팅로어북') {
      const isChatLore = rawCat === '채팅로어북';
      try {
        let list = [];
        let ownerMeta = {};
        let ownerBinding = {};
        if (isChatLore) {
          const { chat, char, charIndex, chatIndex } = await readChatBound();
          list = Array.isArray(chat?.localLore) ? chat.localLore : [];
          ownerMeta = { scope: 'chat', charIndex, chatIndex };
          ownerBinding = {
            targetKind: 'chat_lorebook',
            charIndex,
            charId: char?.chaId ?? char?.id ?? null,
            charName: char?.name ?? null,
            chatIndex,
            chatId: chat?.id || null,
          };
        } else {
          const { char, charIndex } = await readCharBound();
          list = Array.isArray(char?.globalLore) ? char.globalLore : [];
          ownerMeta = { scope: 'character', charIndex };
          ownerBinding = {
            targetKind: 'char_lorebook',
            charIndex,
            charId: char?.chaId ?? char?.id ?? null,
            charName: char?.name ?? null,
          };
        }
        let targetIdx = idx0;
        if (targetIdx === null && nameQuery) {
          targetIdx = findIndexByNameQuery(list, nameQuery, e => (e.mode === 'folder' ? '' : `${e.comment || ''} ${e.key || ''}`));
        }
        if (targetIdx !== null && targetIdx >= 0 && list[targetIdx] && list[targetIdx].mode !== 'folder') {
          const dedupeKey = `lore:${ownerMeta.scope}:${targetIdx}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          const entry = list[targetIdx];
          const rawContent = String(entry.content ?? '');
          const clipped = clipWithinBudget(rawContent);
          const indexKey = buildShownItemKey('lorebook', { ...ownerMeta, loreIndex: targetIdx });
          const shortIndexKey = buildShownItemKey('lorebook', { scope: ownerMeta.scope, loreIndex: targetIdx });
          const entryUnlockKey = buildLoreEntryUnlockKey(ownerMeta.scope, ownerBinding, entry, rawContent);
          const unlockItemKeys = !clipped.truncated
            ? [...new Set([indexKey, shortIndexKey, entryUnlockKey])]
            : [];
          const pinnedLore = buildPinnedLoreIdentity(entry, targetIdx, list);
          if (pinnedLore) {
            result.readLorePins.push({
              ...ownerBinding,
              scope: ownerMeta.scope,
              pinnedLore,
              contentHash: hashTextExact(rawContent),
              isFull: !clipped.truncated,
              entryUnlockKey: !clipped.truncated ? entryUnlockKey : null,
              source: 'mention',
              unlockKeys: unlockItemKeys,
            });
          }
          result.mentions.push({
            token: canonicalToken,
            kind: 'lorebook',
            label: `${isChatLore ? '채팅 ' : ''}로어북 #${targetIdx + 1} "${entry.comment || '(무제)'}"`,
            meta: { ...ownerMeta, loreIndex: targetIdx, key: entry.key || '', alwaysActive: Boolean(entry.alwaysActive) },
            ...clipped,
            ...(!clipped.truncated ? { _unlock: { itemKey: entryUnlockKey, itemKeys: unlockItemKeys } } : {}),
          });
          for (const k of unlockItemKeys) {
            if (!result.itemsShownFull.includes(k)) result.itemsShownFull.push(k);
          }
          addSkill('lorebook');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      continue;
    }

    if (rawCat === '정규식' || rawCat === 'regex') {
      try {
        const { char, charIndex } = await readCharBound();
        const list = Array.isArray(char?.customscript) ? char.customscript : [];
        let targetIdx = idx0;
        if (targetIdx === null && nameQuery) {
          targetIdx = findIndexByNameQuery(list, nameQuery, r => `${r.comment || ''} ${r.in || ''}`);
        }
        if (targetIdx !== null && targetIdx >= 0 && list[targetIdx]) {
          const dedupeKey = `regex:${targetIdx}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          const r = list[targetIdx];
          const text = `comment: ${r.comment || ''}\ntype: ${r.type || 'editdisplay'}\nflag: ${r.flag || ''}\nIN:\n${r.in || ''}\nOUT:\n${r.out || ''}`;
          const clipped = clipWithinBudget(text);
          const indexKey = buildShownItemKey('regex', { scope: 'character', charIndex, regexIndex: targetIdx });
          const boundKey = buildContentBoundUnlockKey('regex', { scope: 'character', charId: char?.chaId ?? char?.id ?? null, charIndex, regexIndex: targetIdx, entry: r }, String(r.out ?? ''));
          const unlockItemKeys = !clipped.truncated ? [indexKey, boundKey] : [];
          const pinnedRegex = buildPinnedRegexIdentity(r, targetIdx, list);
          if (pinnedRegex) {
            result.readItemPins.push({
              kind: 'regex',
              targetKind: 'char_regex',
              scope: 'character',
              originalIndex: targetIdx,
              charIndex,
              charId: char?.chaId ?? char?.id ?? null,
              pinnedRegex,
              contentHash: hashTextExact(String(r.out ?? '')),
              isFull: !clipped.truncated,
              source: 'mention',
            });
          }
          result.mentions.push({
            token: canonicalToken,
            kind: 'regex',
            label: `캐릭터 정규식 #${targetIdx + 1} "${r.comment || '(무제)'}"`,
            meta: { scope: 'character', charIndex, regexIndex: targetIdx },
            ...clipped,
            ...(!clipped.truncated ? { _unlock: { itemKey: boundKey, itemKeys: unlockItemKeys } } : {}),
          });
          for (const k of unlockItemKeys) {
            if (!result.itemsShownFull.includes(k)) result.itemsShownFull.push(k);
          }
          addSkill('scripts');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      continue;
    }

    if (rawCat === '모듈' || rawCat === 'module') {
      try {
        const { modules, permissionDenied } = await adapter.readModules();
        if (!permissionDenied && Array.isArray(modules)) {
          let targetIdx = idx0;
          if (targetIdx === null && nameQuery) {
            targetIdx = findIndexByNameQuery(modules, nameQuery, mod => `${mod.name || ''} ${mod.namespace || ''}`);
          }
          if (targetIdx !== null && targetIdx >= 0 && modules[targetIdx]) {
            const dedupeKey = `module:${targetIdx}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            const mod = modules[targetIdx];
            const lua = extractLuaFromTriggers(mod.trigger);
            const summaryObj = {
              moduleIndex: targetIdx,
              id: mod.id || '',
              name: mod.name || '(무제)',
              namespace: mod.namespace || '',
              description: mod.description || '',
              customModuleToggle: mod.customModuleToggle || '',
              loreCount: Array.isArray(mod.lorebook) ? mod.lorebook.length : 0,
              loreTitles: (mod.lorebook || []).slice(0, 15).map((e, i) => ({ loreIndex: i, comment: e?.comment || '', key: e?.key || '' })),
              regexCount: Array.isArray(mod.regex) ? mod.regex.length : 0,
              regexTitles: (mod.regex || []).slice(0, 15).map((r, i) => ({ regexIndex: i, comment: r?.comment || '', type: r?.type || '' })),
              hasLua: Boolean(lua.code),
              ...(lua.code ? { luaPreview: lua.code.slice(0, 1600) } : {}),
            };
            const clipped = clipWithinBudget(JSON.stringify(summaryObj, null, 2));
            result.mentions.push({
              token: canonicalToken,
              kind: 'module',
              label: `모듈 #${targetIdx + 1} "${mod.name || '(무제)'}"`,
              meta: { scope: 'module', moduleIndex: targetIdx },
              ...clipped,
            });
            addSkill('scripts');
            addSkill('lorebook');
          }
        }
      } catch {}
      continue;
    }

    if (rawCat === '페르소나' || rawCat === 'persona') {
      try {
        const { personas, permissionDenied } = await adapter.readPersonas();
        if (!permissionDenied && Array.isArray(personas)) {
          let targetIdx = idx0;
          if (targetIdx === null && nameQuery) {
            targetIdx = findIndexByNameQuery(personas, nameQuery, p => `${p.name || ''} ${p.note || ''}`);
          }
          if (targetIdx !== null && targetIdx >= 0 && personas[targetIdx]) {
            const dedupeKey = `persona:${targetIdx}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            const p = personas[targetIdx];
            const rawPrompt = p.personaPrompt || '';
            const clipped = clipWithinBudget(rawPrompt);
            const pMeta = { personaId: p.id || null, name: p.name, note: p.note, largePortrait: p.largePortrait };
            const indexKey = buildShownItemKey('persona', { personaIndex: targetIdx });
            const boundKey = buildContentBoundUnlockKey('persona', pMeta, rawPrompt);
            const unlockItemKeys = !clipped.truncated ? [indexKey, boundKey] : [];
            const pinnedPersona = buildPinnedPersonaIdentity(p, targetIdx, personas);
            if (pinnedPersona) {
              result.readItemPins.push({
                kind: 'persona',
                originalIndex: targetIdx,
                personaId: p.id || null,
                pinnedPersona,
                contentHash: hashTextExact(rawPrompt),
                isFull: !clipped.truncated,
                source: 'mention',
              });
            }
            result.mentions.push({
              token: canonicalToken,
              kind: 'persona',
              label: `페르소나 #${targetIdx + 1} "${p.name || '(무제)'}"`,
              meta: { personaIndex: targetIdx, note: p.note || '' },
              ...clipped,
              ...(!clipped.truncated ? { _unlock: { itemKey: boundKey, itemKeys: unlockItemKeys } } : {}),
            });
            for (const k of unlockItemKeys) {
              if (!result.itemsShownFull.includes(k)) result.itemsShownFull.push(k);
            }
            addSkill('persona');
          }
        }
      } catch {}
      continue;
    }

    if (rawCat === '채팅' || rawCat === 'chat') {
      try {
        const { char, charIndex, chatIndex: curIdx } = await readCharBound();
        const chats = char ? listChats(char, curIdx ?? char.chatPage ?? 0) : [];
        let targetChat = idx0 !== null ? chats.find(c => c.index === idx0) : null;
        if (!targetChat && nameQuery) {
          const ci = findIndexByNameQuery(chats, nameQuery, c => String(c.name || ''));
          if (ci !== -1) targetChat = chats[ci];
        }
        if (targetChat) {
          const dedupeKey = `chat:${targetChat.index}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          const rawChat = char.chats?.[targetChat.index];
          let bodyText = '';
          if (isColdStoredChat(rawChat)) {
            bodyText = '(콜드 스토리지 보관 중인 채팅 — RisuAI에서 먼저 열어야 내용을 읽을 수 있습니다.)';
          } else {
            const tailMsgs = (rawChat?.message || []).slice(-8).map((msg) => `[${msg.role || 'unknown'}] ${String(msg.data || '').slice(0, 600)}`);
            bodyText = [
              rawChat?.note ? `작가의 노트: ${rawChat.note.slice(0, 800)}` : '',
              tailMsgs.length ? `최근 메시지 (${tailMsgs.length}건):\n${tailMsgs.join('\n---\n')}` : '(메시지 없음)',
            ].filter(Boolean).join('\n\n');
          }
          const clipped = clipWithinBudget(bodyText);
          result.mentions.push({
            token: canonicalToken,
            kind: 'chat',
            label: `채팅 #${targetChat.index + 1} "${targetChat.name}"`,
            meta: { charIndex, chatIndex: targetChat.index, messages: targetChat.messages },
            ...clipped,
          });
          addSkill('chat_manage');
        }
      } catch (err) {
        if (err?.code === 'TARGET_CHANGED') throw err;
      }
      continue;
    }

    if (rawCat === '캐릭터' || rawCat === 'character') {
      try {
        const cat = await adapter.readCharacterCatalog({ maxItems: 500 });
        if (!cat.permissionDenied && Array.isArray(cat.catalog)) {
          let entry = idx0 !== null ? cat.catalog.find(c => c.charIndex === idx0) : null;
          if (!entry && nameQuery) {
            const ci = findIndexByNameQuery(cat.catalog, nameQuery, c => `${c.name || ''} ${c.nickname || ''}`);
            if (ci !== -1) entry = cat.catalog[ci];
          }
          if (entry) {
            const dedupeKey = `character:${entry.charIndex}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            let detailText = JSON.stringify(entry, null, 2);
            try {
              const { char } = await adapter._resolveTargetCharacter({ targetCharIndex: entry.charIndex }, null, '대상 조회');
              if (char) {
                detailText = JSON.stringify({
                  charIndex: entry.charIndex,
                  name: char.name || '',
                  nickname: char.nickname || '',
                  tags: char.tags || [],
                  desc: String(char.desc || '').slice(0, 3000),
                  systemPrompt: String(char.systemPrompt || '').slice(0, 1200),
                  loreCount: Array.isArray(char.globalLore) ? char.globalLore.length : 0,
                  regexCount: Array.isArray(char.customscript) ? char.customscript.length : 0,
                  hasLua: Boolean(extractLuaFromTriggers(char.triggerscript).code),
                }, null, 2);
              }
            } catch {}
            const clipped = clipWithinBudget(detailText);
            result.mentions.push({
              token: canonicalToken,
              kind: 'character',
              label: `캐릭터 #${entry.charIndex + 1} "${entry.name || '(무제)'}"`,
              meta: { targetCharIndex: entry.charIndex, current: Boolean(entry.current) },
              ...clipped,
            });
            addSkill('char_create_port');
          }
        }
      } catch {}
    }
  }

  return result;
}

export {
  detectActiveMentionTrigger,
  applyMentionSelection,
  buildSkillPickerItems,
  collectWorkspaceMentionCatalog,
  buildTargetPickerItems,
  extractSlashSkillIds,
  resolveAtMentions,
};
