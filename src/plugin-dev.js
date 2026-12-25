// SPDX-License-Identifier: GPL-3.0-only
// Pure RisuAI Plugin API v3 header parser, static validator, risk scanner,
// safe metadata projector, and write-record builder.
//
// Zero side effects, zero dynamic code execution, and safe against both:
// - upstream importPlugin() physical-line header scanning
// - RisuNest PR #18 static permission scanning

import { PLUGIN_NAME } from './version.js';

const MAX_PLUGIN_SCRIPT_BYTES = 300_000;
const OWN_PLUGIN_NAMES = new Set([PLUGIN_NAME.toLowerCase(), 'risuhelper', 'risuhelper-eval']);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEADER_PREFIX = '/' + '/@';
const SUPPORTED_API_VERSIONS = new Set(['2.0', '2.1', '3.0']);

function utf8ByteLength(str) {
  const s = String(str ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(s).length;
  }
  return s.length * 2;
}

function compareSemver(v1, v2) {
  const p1 = String(v1 || '').split('.').map(Number);
  const p2 = String(v2 || '').split('.').map(Number);
  const len = Math.max(p1.length, p2.length);
  for (let i = 0; i < len; i++) {
    const a = Number.isFinite(p1[i]) ? p1[i] : 0;
    const b = Number.isFinite(p2[i]) ? p2[i] : 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

function normalizePluginScript(rawScript) {
  return String(rawScript ?? '')
    .replace(/^\uFEFF/gm, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

/**
 * @param {string} name
 * @param {Set<string> | string[]} [ownNames]
 */
function isOwnPluginName(name, ownNames = OWN_PLUGIN_NAMES) {
  const norm = String(name ?? '').trim().toLowerCase();
  if (!norm) return false;
  if (ownNames instanceof Set) return ownNames.has(norm);
  if (Array.isArray(ownNames)) return ownNames.some(n => String(n || '').trim().toLowerCase() === norm);
  return OWN_PLUGIN_NAMES.has(norm);
}

function hasExecutableBody(script) {
  const lines = String(script ?? '').split('\n');
  let inBlock = false;
  for (const raw of lines) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/', 2);
      if (end === -1) {
        inBlock = true;
        continue;
      }
      if (!trimmed.slice(end + 2).trim()) continue;
    }
    return true;
  }
  return false;
}

/**
 * Mirrors upstream kwaroran/Risuai plugins.svelte.ts importPlugin() line-by-line header parsing,
 * while rejecting duplicate/conflicting identity or version declarations, dangerous argument keys,
 * and non-3.0 API versions.
 */
function parsePluginHeaders(rawScript) {
  const script = normalizePluginScript(rawScript);
  const lines = script.split('\n');
  const errors = [];
  const warnings = [];

  let name = '';
  let nameCount = 0;
  let apiVersion = '';
  let apiCount = 0;
  let displayName = undefined;
  let displayNameCount = 0;
  let versionOfPlugin = '';
  let versionCount = 0;
  let updateURL = '';
  let updateURLCount = 0;
  const argDefs = {};
  const defaultRealArg = {};
  const argMeta = {};
  const customLink = [];
  const allowedIPC = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(HEADER_PREFIX)) continue;

    if (line.startsWith(HEADER_PREFIX + 'name')) {
      const rest = line.slice((HEADER_PREFIX + 'name').length);
      const val = rest.trim();
      if (!rest || !val) {
        errors.push(`L${i + 1}: 플러그인 이름(${HEADER_PREFIX}name)이 비어 있습니다.`);
        continue;
      }
      nameCount++;
      if (nameCount > 1) {
        if (val !== name) {
          errors.push(`L${i + 1}: 중복/충돌하는 ${HEADER_PREFIX}name 선언입니다 ("${name}" vs "${val}").`);
        } else {
          errors.push(`L${i + 1}: 중복된 ${HEADER_PREFIX}name 선언이 있습니다.`);
        }
        continue;
      }
      name = val;
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'api')) {
      const tokens = line.slice((HEADER_PREFIX + 'api').length).trim().split(/\s+/).filter(Boolean);
      let resolved = '';
      for (const tok of tokens) {
        if (SUPPORTED_API_VERSIONS.has(tok)) {
          resolved = tok;
          break;
        }
        warnings.push(`L${i + 1}: 지원하지 않는 API 버전 토큰 "${tok}"을(를) 건너뜁니다.`);
      }
      apiCount++;
      if (!resolved) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}api 선언에 유효한 버전(3.0)이 없습니다.`);
        continue;
      }
      if (apiCount > 1) {
        errors.push(`L${i + 1}: 중복된 ${HEADER_PREFIX}api 선언이 있습니다.`);
        continue;
      }
      apiVersion = resolved;
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'display-name')) {
      const rest = line.slice((HEADER_PREFIX + 'display-name').length + 1);
      const val = rest.trim();
      if (!val) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}display-name 값이 비어 있습니다.`);
        continue;
      }
      displayNameCount++;
      if (displayNameCount > 1) {
        errors.push(`L${i + 1}: 중복된 ${HEADER_PREFIX}display-name 선언이 있습니다.`);
        continue;
      }
      displayName = val;
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'link')) {
      const parts = line.trim().split(/\s+/);
      const link = parts[1] || '';
      if (!link) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}link URL이 비어 있습니다.`);
        continue;
      }
      try {
        const parsed = new URL(link);
        if (parsed.protocol !== 'https:') {
          errors.push(`L${i + 1}: ${HEADER_PREFIX}link URL은 https:// 로 시작해야 합니다.`);
          continue;
        }
      } catch {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}link URL 형식이 올바르지 않습니다.`);
        continue;
      }
      const hoverText = parts.slice(2).join(' ').trim();
      customLink.push({ link, hoverText: hoverText || undefined });
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'risu-arg') || line.startsWith(HEADER_PREFIX + 'arg')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) {
        errors.push(`L${i + 1}: 플러그인 인자 선언 형식이 올바르지 않습니다 (예: ${HEADER_PREFIX}arg key string).`);
        continue;
      }
      const key = parts[1];
      const type = parts[2];
      if (!key || DANGEROUS_KEYS.has(key)) {
        errors.push(`L${i + 1}: 허용되지 않는 인자 키입니다: "${key}".`);
        continue;
      }
      if (type !== 'int' && type !== 'string') {
        errors.push(`L${i + 1}: 지원하지 않는 인자 타입입니다: "${type}" (int 또는 string만 허용).`);
        continue;
      }
      if (Object.hasOwn(argDefs, key)) {
        errors.push(`L${i + 1}: 중복된 플러그인 인자 선언입니다: "${key}".`);
        continue;
      }
      argDefs[key] = type;
      defaultRealArg[key] = type === 'int' ? 0 : '';
      if (parts.length > 3) {
        const meta = {};
        const metaStr = parts.slice(3).join(' ').replace(
          /\{\{(.+?)(?:::?(.+?))?\}\}/g,
          (_m, g1, g2) => {
            const mk = String(g1 || '').trim();
            if (mk && !DANGEROUS_KEYS.has(mk)) {
              meta[mk] = g2 !== undefined ? String(g2) : '1';
            }
            return '';
          }
        ).trim();
        if (metaStr) meta.description = metaStr;
        argMeta[key] = meta;
      }
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'update-url')) {
      const parts = line.trim().split(/\s+/);
      const urlStr = parts[1] || '';
      updateURLCount++;
      if (updateURLCount > 1) {
        errors.push(`L${i + 1}: 중복된 ${HEADER_PREFIX}update-url 선언이 있습니다.`);
        continue;
      }
      try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:') {
          errors.push(`L${i + 1}: ${HEADER_PREFIX}update-url 은 https:// 로 시작해야 합니다.`);
          continue;
        }
        updateURL = urlStr;
      } catch {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}update-url 형식이 올바르지 않습니다.`);
      }
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'version')) {
      const val = line.trim().split(/\s+/).slice(1).join(' ').trim();
      if (!val) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}version 값이 비어 있습니다.`);
        continue;
      }
      versionCount++;
      if (versionCount > 1) {
        errors.push(`L${i + 1}: 중복된 ${HEADER_PREFIX}version 선언이 있습니다.`);
        continue;
      }
      const bytesBeforeEnd = utf8ByteLength(lines.slice(0, i + 1).join('\n'));
      if (bytesBeforeEnd > 500) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}version 선언은 파일 앞 500바이트(UTF-8 기준) 안에 위치해야 합니다 (${bytesBeforeEnd}바이트).`);
        continue;
      }
      if (!/^\d+(?:\.\d+)*$/.test(val) || compareSemver(val, '0.0.1') === -1) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}version 값은 0.0.1 이상이어야 합니다 ("${val}").`);
        continue;
      }
      versionOfPlugin = val;
      continue;
    }

    if (line.startsWith(HEADER_PREFIX + 'allowed-ipc')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) {
        errors.push(`L${i + 1}: ${HEADER_PREFIX}allowed-ipc 에 허용할 플러그인 이름을 지정하세요.`);
        continue;
      }
      for (const targetName of parts.slice(1)) {
        if (targetName && !allowedIPC.includes(targetName)) {
          allowedIPC.push(targetName);
        }
      }
      continue;
    }
  }

  if (!name) {
    errors.push(`필수 헤더 ${HEADER_PREFIX}name 이 없습니다.`);
  }
  if (!apiVersion) {
    errors.push(`필수 헤더 ${HEADER_PREFIX}api 3.0 이 없습니다.`);
  } else if (apiVersion !== '3.0') {
    errors.push(`Plugin API v${apiVersion} 은(는) 지원되지 않습니다. ${HEADER_PREFIX}api 3.0 만 생성·설치할 수 있습니다.`);
  }
  if (updateURL && !versionOfPlugin) {
    errors.push(`${HEADER_PREFIX}update-url 을 지정한 경우 ${HEADER_PREFIX}version 이 필요합니다.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    meta: {
      name,
      displayName,
      version: apiVersion || '',
      versionOfPlugin: versionOfPlugin || '',
      updateURL: updateURL || '',
      arguments: argDefs,
      defaultRealArg,
      argMeta,
      customLink,
      allowedIPC,
    },
  };
}

const REGEX_BEFORE_TOKENS = new Set([
  '(', '{', '[', '=', ',', ':', ';', '!', '?', '&', '|', '+', '-', '*', '~', '%', '^', '<', '>', '/', '=>', ')ctrl',
]);

function isRegexAllowedAfter(prevToken) {
  if (!prevToken) return true;
  if (REGEX_BEFORE_TOKENS.has(prevToken)) return true;
  return /^(?:return|case|default|throw|delete|void|typeof|yield|await|in|of|instanceof|new|do|else)$/.test(prevToken);
}

/**
 * Pure lexical JS delimiter & inline-script-tag sanity check (zero eval / Function).
 */
function checkJsSyntaxSanity(rawScript) {
  const script = normalizePluginScript(rawScript);
  if (/<\/script\b/i.test(script)) {
    return {
      ok: false,
      error: '코드에 "</script" 닫기 태그 문자열이 포함되어 있어 RisuAI 샌드박스 iframe을 깨뜨릴 수 있습니다. 문자열을 분리해 작성하세요 (예: "<" + "/script>").',
    };
  }

  const stack = [];
  const templateBraceDepths = [];
  let state = 'code'; // code | single | double | template | lineComment | blockComment | regex | regexClass
  let prevToken = '';
  let wordBuf = '';
  let line = 1;
  let col = 0;

  const flushWord = () => {
    if (wordBuf) {
      prevToken = wordBuf;
      wordBuf = '';
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const next = script[i + 1] || '';
    if (ch === '\n') {
      line++;
      col = 0;
    } else {
      col++;
    }

    if (state === 'lineComment') {
      if (ch === '\n') state = 'code';
      continue;
    }
    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i++;
        col++;
      }
      continue;
    }
    if (state === 'single') {
      if (ch === '\\') {
        if (next === '\n') { line++; col = 0; } else { col++; }
        i++;
      } else if (ch === "'") {
        state = 'code';
        prevToken = 'str';
      } else if (ch === '\n') {
        return { ok: false, error: `L${line}:${col} 작은따옴표(') 문자열이 닫히지 않았습니다.` };
      }
      continue;
    }
    if (state === 'double') {
      if (ch === '\\') {
        if (next === '\n') { line++; col = 0; } else { col++; }
        i++;
      } else if (ch === '"') {
        state = 'code';
        prevToken = 'str';
      } else if (ch === '\n') {
        return { ok: false, error: `L${line}:${col} 큰따옴표(") 문자열이 닫히지 않았습니다.` };
      }
      continue;
    }
    if (state === 'template') {
      if (ch === '\\') {
        if (next === '\n') { line++; col = 0; } else { col++; }
        i++;
      } else if (ch === '`') {
        state = 'code';
        prevToken = 'str';
      } else if (ch === '$' && next === '{') {
        templateBraceDepths.push(stack.length);
        stack.push({ ch: '{', line, col, isTemplateExpr: true });
        state = 'code';
        prevToken = '{';
        i++;
        col++;
      }
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\') {
        if (i + 1 >= script.length || next === '\n') {
          return { ok: false, error: `L${line}:${col} 정규식 리터럴이 닫히지 않았습니다.` };
        }
        i++;
        col++;
      } else if (ch === '[') {
        state = 'regexClass';
      } else if (ch === '/') {
        state = 'code';
        prevToken = 'regex';
      } else if (ch === '\n') {
        return { ok: false, error: `L${line}:${col} 정규식 리터럴이 닫히지 않았습니다.` };
      }
      continue;
    }
    if (state === 'regexClass') {
      if (ch === '\\') {
        if (i + 1 >= script.length || next === '\n') {
          return { ok: false, error: `L${line}:${col} 정규식 문자 클래스([...])가 닫히지 않았습니다.` };
        }
        i++;
        col++;
      } else if (ch === ']') {
        state = 'regex';
      } else if (ch === '\n') {
        return { ok: false, error: `L${line}:${col} 정규식 문자 클래스([...])가 닫히지 않았습니다.` };
      }
      continue;
    }

    // state === 'code'
    if (/[A-Za-z0-9_$]/.test(ch)) {
      wordBuf += ch;
      continue;
    }
    flushWord();

    if (/\s/.test(ch)) continue;
    if (ch === '/' && next === '/') {
      state = 'lineComment';
      i++;
      col++;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'blockComment';
      i++;
      col++;
      continue;
    }
    if (ch === "'") {
      state = 'single';
      continue;
    }
    if (ch === '"') {
      state = 'double';
      continue;
    }
    if (ch === '`') {
      state = 'template';
      continue;
    }
    if (ch === '/' && isRegexAllowedAfter(prevToken)) {
      state = 'regex';
      continue;
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      i++;
      col++;
      prevToken = ch + next;
      continue;
    }
    if (ch === '=' && next === '>') {
      i++;
      col++;
      prevToken = '=>';
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      stack.push({
        ch,
        line,
        col,
        isTemplateExpr: false,
        isControlHeader: ch === '(' && /^(?:if|while|for|with)$/.test(prevToken),
      });
      prevToken = ch;
      continue;
    }
    if (ch === ')' || ch === '}' || ch === ']') {
      const expected = ch === ')' ? '(' : ch === '}' ? '{' : '[';
      const top = stack.pop();
      if (!top || top.ch !== expected) {
        return {
          ok: false,
          error: `L${line}:${col} 짝이 맞지 않는 닫는 괄호 "${ch}"가 있습니다.`,
        };
      }
      if (ch === '}' && top.isTemplateExpr) {
        templateBraceDepths.pop();
        state = 'template';
        continue;
      }
      prevToken = ch === ')' && top.isControlHeader ? ')ctrl' : ch;
      continue;
    }
    prevToken = ch;
  }

  flushWord();
  if (state === 'single' || state === 'double' || state === 'template') {
    return { ok: false, error: '닫히지 않은 문자열 리터럴이 있습니다.' };
  }
  if (state === 'regex' || state === 'regexClass') {
    return { ok: false, error: '닫히지 않은 정규식 리터럴(/.../)이 있습니다.' };
  }
  if (state === 'blockComment') {
    return { ok: false, error: '닫히지 않은 블록 주석(/* ... */)이 있습니다.' };
  }
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    return {
      ok: false,
      error: `L${unclosed.line}:${unclosed.col} 여는 괄호 "${unclosed.ch}"가 닫히지 않았습니다.`,
    };
  }
  return { ok: true };
}

// Scanner-safe pattern builders so RisuHelper's own bundle never triggers false RisuNest permission prompts
// or static security audit regex hits.
const RISK_RULES = [
  {
    code: 'secret_header',
    severity: 'high',
    label: '비밀 헤더 저장',
    detail: 'API 키 등 민감 헤더를 저장할 수 있습니다.',
    pattern: new RegExp('\\b' + 'saveSecret' + 'Header\\b'),
  },
  {
    code: 'plugin_mgmt',
    severity: 'high',
    label: '플러그인 설치/재로딩 API',
    detail: '다른 플러그인 설치나 전체 플러그인 재로딩을 호출합니다.',
    pattern: new RegExp('\\b(?:' + 'install' + 'Plugin|' + 'load' + 'Plugins)\\b'),
  },
  {
    code: 'custom_provider',
    severity: 'high',
    label: '커스텀 프로바이더 등록',
    detail: 'LLM 요청을 가로채는 커스텀 프로바이더를 등록합니다.',
    pattern: new RegExp('\\b' + 'add' + 'Provider\\b'),
  },
  {
    code: 'dynamic_code',
    severity: 'high',
    label: '동적 코드 실행',
    detail: '런타임 문자열 코드 실행 패턴이 감지되었습니다.',
    pattern: new RegExp('\\b(?:' + 'ev' + 'al\\s*\\(|new\\s+' + 'Func' + 'tion\\s*\\()'),
  },
  {
    code: 'network',
    severity: 'high',
    label: '외부 네트워크 요청',
    detail: '외부 서버로 데이터를 전송하거나 받을 수 있습니다.',
    pattern: new RegExp('\\b(?:' + 'native' + 'Fetch|' + 'risu' + 'Fetch|\\bfetch\\s*\\()'),
  },
  {
    code: 'db_write',
    severity: 'medium',
    label: 'DB / 캐릭터 쓰기',
    detail: '캐릭터·채팅·설정 데이터를 수정합니다.',
    pattern: new RegExp('\\b(?:' + 'setDatabase|setDatabaseLite|patchDatabase|setCharacter|setCharacterToIndex|setChatToIndex|setChar\\b)'),
  },
  {
    code: 'replacer',
    severity: 'medium',
    label: '요청/응답 인터셉터',
    detail: 'LLM 요청·응답을 가로채거나 변조할 수 있습니다.',
    pattern: new RegExp('\\b(?:' + 'addRisuReplacer|addRisuChatListener|registerBodyIntercepter)\\b'),
  },
  {
    code: 'send_chat',
    severity: 'medium',
    label: '채팅 전송',
    detail: '현재 채팅에 자동으로 메시지를 전송합니다.',
    pattern: new RegExp('\\b' + 'send' + 'Chat\\b'),
  },
  {
    code: 'main_dom',
    severity: 'medium',
    label: '호스트 DOM 접근',
    detail: '메인 화면 DOM을 읽거나 수정합니다.',
    pattern: new RegExp('\\b' + 'getRoot' + 'Document\\b'),
  },
  {
    code: 'llm',
    severity: 'info',
    label: 'LLM 호출',
    detail: '설정한 모델에 추가 요청을 보낼 수 있습니다.',
    pattern: new RegExp('\\b' + 'runLLM' + 'Model\\b'),
  },
  {
    code: 'db_read',
    severity: 'info',
    label: 'DB 읽기',
    detail: '캐릭터·채팅·설정 데이터를 조회합니다.',
    pattern: new RegExp('\\b' + 'get' + 'Database\\b'),
  },
  {
    code: 'embedding',
    severity: 'info',
    label: '임베딩 비교',
    detail: '텍스트 유사도·임베딩 인덱스를 사용합니다.',
    pattern: new RegExp('\\b(?:' + 'similaritySearch' + 'Scored|' + 'createEmbedding' + 'Index)\\b'),
  },
  {
    code: 'inlay',
    severity: 'info',
    label: '인레이 조회/생성',
    detail: '채팅 인레이 이미지를 읽거나 생성합니다.',
    pattern: new RegExp('\\b(?:' + 'read' + 'Inlay|' + 'create' + 'Inlay)\\b'),
  },
  {
    code: 'mcp_ipc',
    severity: 'info',
    label: 'MCP · 플러그인 통신',
    detail: 'MCP 도구 등록 또는 플러그인 간 IPC 메시지를 사용합니다.',
    pattern: new RegExp('\\b(?:' + 'registerMCP|addPluginChannelListener|postPluginChannelMessage)\\b'),
  },
  {
    code: 'screen_capture',
    severity: 'high',
    label: '화면 캡처(RisuNest)',
    detail: '호스트 화면 캡처 API를 호출할 수 있습니다.',
    pattern: new RegExp('\\b' + 'risunest' + 'Capture' + 'Screen\\b'),
  },
  {
    code: 'fetch_logs',
    severity: 'medium',
    label: '네트워크/앱 로그 조회',
    detail: '호스트의 요청 로그 또는 앱 로그를 읽을 수 있습니다.',
    pattern: new RegExp('\\b(?:' + 'getFetch' + 'Logs|' + 'risunestRead' + 'AppLog)\\b'),
  },
];

/**
 * Best-effort static capability & risk summary (never guarantees safety).
 */
function analyzePluginCapabilities(script) {
  const text = normalizePluginScript(script);
  const risks = [];
  for (const rule of RISK_RULES) {
    if (rule.pattern.test(text)) {
      risks.push({
        code: rule.code,
        severity: rule.severity,
        label: rule.label,
        detail: rule.detail,
      });
    }
  }
  return risks;
}

// Scanner-safe static hook allowlist for plugin catalog overlap/conflict comparison.
// Never copies script comments, strings, or `realArg` values.
const PLUGIN_HOOK_RULES = [
  { id: 'registerButton', pattern: new RegExp('\\bregister' + 'Button\\b') },
  { id: 'registerSetting', pattern: new RegExp('\\bregister' + 'Setting\\b') },
  { id: 'showContainer', pattern: new RegExp('\\bshow' + 'Container\\b') },
  { id: 'addRisuReplacer', pattern: new RegExp('\\baddRisu' + 'Replacer\\b') },
  { id: 'addRisuScriptHandler', pattern: new RegExp('\\baddRisu' + 'ScriptHandler\\b') },
  { id: 'addRisuChatListener', pattern: new RegExp('\\baddRisu' + 'ChatListener\\b') },
  { id: 'registerBodyIntercepter', pattern: new RegExp('\\bregisterBody' + 'Intercepter\\b') },
  { id: 'registerTTSProcessor', pattern: new RegExp('\\bregisterTTS' + 'Processor\\b') },
  { id: 'registerMCP', pattern: new RegExp('\\bregister' + 'MCP\\b') },
  { id: 'pluginIPC', pattern: new RegExp('\\b(?:' + 'addPluginChannelListener|' + 'postPluginChannelMessage)\\b') },
  { id: 'getRootDocument', pattern: new RegExp('\\bgetRoot' + 'Document\\b') },
  { id: 'customProvider', pattern: new RegExp('\\b' + 'add' + 'Provider\\b') },
  { id: 'dbWrite', pattern: new RegExp('\\b(?:' + 'setDatabase|setDatabaseLite|patchDatabase|setCharacter|setCharacterToIndex|setChatToIndex)\\b') },
  { id: 'llmCall', pattern: new RegExp('\\b(?:' + 'runLLMModel|risuFetch)\\b') },
  { id: 'pluginStorage', pattern: new RegExp('\\bplugin' + 'Storage\\b') },
  { id: 'onUnload', pattern: new RegExp('\\bon' + 'Unload\\b') },
];

/**
 * Extracts allowlisted hook IDs & capability labels for plugin comparison (no comments or secrets).
 */
function summarizePluginFeatures(script) {
  const text = normalizePluginScript(script);
  const hooks = [];
  for (const rule of PLUGIN_HOOK_RULES) {
    if (rule.pattern.test(text)) hooks.push(rule.id);
  }
  const capabilities = analyzePluginCapabilities(text).map(r => r.label);
  return { hooks, capabilities };
}

function computePluginArgChanges(meta, existingPlugin) {
  const nextArgs = meta?.arguments && typeof meta.arguments === 'object' ? meta.arguments : {};
  const prevArgs = existingPlugin?.arguments && typeof existingPlugin.arguments === 'object' ? existingPlugin.arguments : {};
  const addedArgs = [];
  const removedArgs = [];
  const retypedArgs = [];
  const preservedArgKeys = [];

  for (const key of Object.keys(nextArgs)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!Object.hasOwn(prevArgs, key)) {
      addedArgs.push(key);
    } else if (prevArgs[key] !== nextArgs[key]) {
      retypedArgs.push(key);
    } else {
      preservedArgKeys.push(key);
    }
  }
  for (const key of Object.keys(prevArgs)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!Object.hasOwn(nextArgs, key)) {
      removedArgs.push(key);
    }
  }
  return { addedArgs, removedArgs, retypedArgs, preservedArgKeys };
}

function validatePluginScript(rawScript, { existingPlugin = null, ownNames = OWN_PLUGIN_NAMES } = {}) {
  if (typeof rawScript !== 'string' || !rawScript.trim()) {
    return { ok: false, error: '플러그인 스크립트 코드가 비어 있습니다.' };
  }
  const normalizedScript = normalizePluginScript(rawScript);
  const bytes = utf8ByteLength(normalizedScript);
  if (bytes > MAX_PLUGIN_SCRIPT_BYTES) {
    return {
      ok: false,
      error: `플러그인 코드 크기(${bytes.toLocaleString()}바이트)가 안전 한도(${MAX_PLUGIN_SCRIPT_BYTES.toLocaleString()}바이트)를 초과했습니다.`,
    };
  }

  const parsed = parsePluginHeaders(normalizedScript);
  if (!parsed.ok) {
    return { ok: false, error: parsed.errors.join('\n') };
  }
  if (isOwnPluginName(parsed.meta.name, ownNames)) {
    return {
      ok: false,
      error: `보안상 RisuHelper 자기 자신("${parsed.meta.name}")을 덮어쓰는 플러그인 생성·수정은 차단됩니다.`,
    };
  }
  if (!hasExecutableBody(normalizedScript)) {
    return { ok: false, error: '헤더 주석 외에 실제 실행 가능한 JavaScript 코드 본문이 없습니다.' };
  }
  const syntax = checkJsSyntaxSanity(normalizedScript);
  if (!syntax.ok) {
    return { ok: false, error: `JavaScript 구문 오류: ${syntax.error}` };
  }

  const risks = analyzePluginCapabilities(normalizedScript);
  const argChanges = computePluginArgChanges(parsed.meta, existingPlugin);
  return {
    ok: true,
    meta: parsed.meta,
    warnings: parsed.warnings,
    risks,
    argChanges,
    normalizedScript,
    bytes,
  };
}

/**
 * Builds a complete RisuPlugin write record locally, preserving existing compatible realArg
 * values ONLY when both argument name and declared type match.
 */
function buildPluginWriteRecord(meta, normalizedScript, existingPlugin = null, { enabledOverride = undefined } = {}) {
  const recordName = String(meta?.name ?? '').trim();
  if (!recordName) {
    throw new Error('플러그인 이름이 비어 있습니다.');
  }
  if (isOwnPluginName(recordName, OWN_PLUGIN_NAMES)) {
    throw new Error(`보안상 RisuHelper 자기 자신("${recordName}") 레코드를 생성할 수 없습니다.`);
  }
  if (existingPlugin && String(existingPlugin.name ?? '') !== recordName) {
    throw new Error(`대상 플러그인 이름("${existingPlugin.name}")과 메타데이터 이름("${recordName}")이 일치하지 않습니다.`);
  }
  const argsDef = {};
  const nextRealArg = {};
  const nextArgMeta = {};

  for (const [k, t] of Object.entries(meta?.arguments || {})) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (t !== 'int' && t !== 'string') continue;
    argsDef[k] = t;
    nextRealArg[k] = t === 'int' ? 0 : '';
    if (meta?.argMeta && Object.hasOwn(meta.argMeta, k) && meta.argMeta[k] && typeof meta.argMeta[k] === 'object') {
      const safeMeta = {};
      for (const [mk, mv] of Object.entries(meta.argMeta[k])) {
        if (!DANGEROUS_KEYS.has(mk) && typeof mv === 'string') safeMeta[mk] = mv;
      }
      nextArgMeta[k] = safeMeta;
    }
  }

  if (existingPlugin && existingPlugin.arguments && typeof existingPlugin.arguments === 'object') {
    const prevReal = existingPlugin.realArg && typeof existingPlugin.realArg === 'object' ? existingPlugin.realArg : {};
    for (const [k, t] of Object.entries(argsDef)) {
      if (existingPlugin.arguments[k] === t && Object.hasOwn(prevReal, k)) {
        const val = prevReal[k];
        if (t === 'int' && typeof val === 'number' && Number.isFinite(val)) {
          nextRealArg[k] = val;
        } else if (t === 'string' && typeof val === 'string') {
          nextRealArg[k] = val;
        }
      }
    }
  }

  const enabled = typeof enabledOverride === 'boolean'
    ? enabledOverride
    : (existingPlugin ? existingPlugin.enabled !== false : true);

  return {
    name: String(meta.name),
    ...(meta.displayName ? { displayName: String(meta.displayName) } : {}),
    script: String(normalizedScript),
    arguments: argsDef,
    realArg: nextRealArg,
    version: '3.0',
    customLink: Array.isArray(meta.customLink)
      ? meta.customLink.map(l => ({ link: String(l.link), ...(l.hoverText ? { hoverText: String(l.hoverText) } : {}) }))
      : [],
    argMeta: nextArgMeta,
    ...(meta.versionOfPlugin ? { versionOfPlugin: String(meta.versionOfPlugin) } : { versionOfPlugin: '' }),
    ...(meta.updateURL ? { updateURL: String(meta.updateURL) } : { updateURL: '' }),
    allowedIPC: Array.isArray(meta.allowedIPC) ? meta.allowedIPC.map(String) : [],
    enabled,
  };
}

/**
 * Allowlisted public metadata projection. NEVER exposes `realArg` values!
 */
function projectPublicPluginMeta(plugin, index = 0, { ownNames = OWN_PLUGIN_NAMES } = {}) {
  const p = plugin && typeof plugin === 'object' ? plugin : {};
  const name = String(p.name ?? '');
  const version = p.version !== undefined && p.version !== null ? String(p.version) : '';
  const argDefs = {};
  if (p.arguments && typeof p.arguments === 'object') {
    for (const [k, v] of Object.entries(p.arguments)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      argDefs[k] = Array.isArray(v) ? v.map(String) : String(v);
    }
  }
  const argMeta = {};
  if (p.argMeta && typeof p.argMeta === 'object') {
    for (const [k, v] of Object.entries(p.argMeta)) {
      if (DANGEROUS_KEYS.has(k) || !v || typeof v !== 'object') continue;
      const safeMeta = {};
      for (const [mk, mv] of Object.entries(v)) {
        if (!DANGEROUS_KEYS.has(mk)) safeMeta[mk] = String(mv);
      }
      argMeta[k] = safeMeta;
    }
  }
  const scriptStr = typeof p.script === 'string' ? p.script : '';
  return {
    pluginIndex: index,
    name,
    displayName: typeof p.displayName === 'string' && p.displayName ? p.displayName : undefined,
    version,
    versionOfPlugin: typeof p.versionOfPlugin === 'string' ? p.versionOfPlugin : '',
    enabled: p.enabled !== false,
    scriptChars: scriptStr.length,
    isSelf: isOwnPluginName(name, ownNames),
    isV3: version === '3.0',
    argKeys: Object.keys(argDefs),
    arguments: argDefs,
    argMeta,
    customLink: Array.isArray(p.customLink)
      ? p.customLink.filter(l => l && typeof l.link === 'string').map(l => ({ link: l.link, ...(l.hoverText ? { hoverText: String(l.hoverText) } : {}) }))
      : [],
    updateURL: typeof p.updateURL === 'string' ? p.updateURL : '',
    allowedIPC: Array.isArray(p.allowedIPC) ? p.allowedIPC.map(String) : [],
  };
}

function sanitizePluginFilename(pluginName) {
  let base = String(pluginName || 'plugin')
    .replace(/\.js$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
  if (!base) base = 'risu-plugin';
  return `${base}.js`;
}

export {
  MAX_PLUGIN_SCRIPT_BYTES,
  OWN_PLUGIN_NAMES,
  HEADER_PREFIX,
  normalizePluginScript,
  isOwnPluginName,
  parsePluginHeaders,
  checkJsSyntaxSanity,
  analyzePluginCapabilities,
  summarizePluginFeatures,
  computePluginArgChanges,
  validatePluginScript,
  buildPluginWriteRecord,
  projectPublicPluginMeta,
  sanitizePluginFilename,
};
