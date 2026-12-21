// SPDX-License-Identifier: GPL-3.0-only
// Dusk Atelier v2.4.73 UI guide. Local lookup only.
// No bridge calls, network requests, storage access or UI mutations.

export const DUSK_UI_VERSION = '2.4.73';

export const DUSK_UI_QUERY_RE = /ui\.guide|캐싱\s*(?:켜기|설정|어떻게|어디|만)|자동\s*맞춤|학습식\s*유동\s*지침|캐시\s*(?:맞춤|이어\s*붙이기|진단|유지|적중\s*이펙트|[·ㆍ]?\s*비용\s*상자)|루네\s*점검|(?:gemini|제미나이)\s*3\s*pdf|(?<!(?:risuhelper|리스헬퍼)\s*)플로팅\s*버튼|봇\s*맞춤\s*페르소나|페르소나\s*[(]?\s*봇\s*맞춤|쉬운\s*로어북|이름\s*겹침|속마음\s*보기|더스크\s*스텔스|오토\s*스크롤|모듈\s*(?:호환|병합)|\bprotlink\b\+?|\bcellar\b|코코아|갈래\s*보기|유저\s*편향\s*없애기|공정한\s*전개|생각\s*풍선|인물\s*일기|옛\s*대화\s*자르|위젯\s*홈|채팅\s*테마\s*빌더|^출력량[?？]?$|출력량.{0,12}(?:어디|메뉴|설정|켜|끄|위치|조절)|(?:어디|켜는\s*법).{0,12}출력량/i;

// Official addons/addons.src.json
/** @type {Record<string,{category:string,name:string,version:string,requires?:string[],retired?:boolean}>} */
export const DUSK_ADDONS = {
  memory: {
    category: '기억', name: '장기기억·관계도', version: '1.5.5',
  },
  cache: {
    category: '기억', name: '캐싱', version: '0.2.17', requires: ['memory'],
  },
  cards: {
    category: '기억', name: '기억카드', version: '0.1.21', requires: ['memory'],
  },
  easylore: {
    category: '관리', name: '폴더 관리/쉬운 로어북', version: '0.1.3',
  },
  innerthought: {
    category: '기억', name: '인물 속마음 보기', version: '0.1.12',
  },
  stealth: {
    category: '꾸미기', name: '더스크 스텔스', version: '0.3.61',
  },
  autoscroll: {
    category: '관리', name: '오토 스크롤', version: '0.3.1',
  },
  modcompat: {
    category: '관리', name: '모듈 호환', version: '0.1.13',
  },
  aibuild: {
    category: '만들기', name: 'AI로 봇·페르소나 만들기', version: '0.1.17',
  },
  protlink: {
    category: '관리', name: 'ProtLink+', version: '0.1.11',
  },
  chattheme: {
    category: '만들기', name: '채팅 테마 만들기', version: '0.1.8',
  },
  widgets: {
    category: '꾸미기', name: '위젯', version: '0.1.5',
  },
  manage: {
    category: '관리', name: '캐릭터·모듈·플러그인 관리', version: '0.1.6',
  },
  provider: {
    category: '실험', name: '프로바이더 (개발 중단)',
    version: '0.2.18', retired: true,
  },
};

// src/ui/tabs.js TABS + SDK addPage() registrations.
// experimental:false means the normal navigation entry moves into Tools.
/** @type {Record<string,{section:string,label:string,addon?:string,mobileOnly?:boolean,experimental?:boolean,dev?:boolean}>} */
export const DUSK_TABS = {
  home: { section: '', label: '홈' },

  'memory-home': { section: '기억', label: '개요', mobileOnly: true },
  memory: { section: '기억', label: '장기 기억', addon: 'memory' },
  relmap: { section: '기억', label: '인물 관계도', addon: 'memory' },
  branches: { section: '기억', label: '갈래 보기', addon: 'memory' },
  cocoa: { section: '기억', label: '코코아' },
  cards: { section: '기억', label: '기억 카드', addon: 'cards' },

  'manage-home': { section: '관리', label: '개요', mobileOnly: true },
  characters: { section: '관리', label: '캐릭터', addon: 'manage' },
  modules: { section: '관리', label: '모듈', addon: 'manage' },
  plugins: { section: '관리', label: '플러그인', addon: 'manage' },
  easylore: { section: '관리', label: '폴더 관리/쉬운 로어북', addon: 'easylore' },
  protlink: { section: '관리', label: 'ProtLink+', addon: 'protlink' },

  'work-home': { section: '작업실', label: '개요', mobileOnly: true },
  provider: {
    section: '작업실', label: '프로바이더',
    addon: 'provider', experimental: true,
  },
  look: {
    section: '작업실', label: '플러그인 꾸미기', experimental: false,
  },
  stealth: { section: '작업실', label: '더스크 스텔스', addon: 'stealth' },
  aibot: { section: '작업실', label: 'AI로 봇 만들기', addon: 'aibuild' },
  personabuilder: {
    section: '작업실', label: 'AI로 페르소나 만들기', addon: 'aibuild',
  },
  tools: { section: '작업실', label: '도구' },
  settings: { section: '작업실', label: '설정' },
  dev: { section: '작업실', label: '개발', dev: true },

  'addon-innerthought': {
    section: '애드온', label: '인물 속마음 보기', addon: 'innerthought',
  },
  'addon-autoscroll': {
    section: '애드온', label: '오토 스크롤', addon: 'autoscroll',
  },
  'addon-modcompat': {
    section: '애드온', label: '모듈 호환', addon: 'modcompat',
  },
};

const SEP = ' › ';

function addonPath(id) {
  const a = DUSK_ADDONS[id];
  return ['홈', '애드온', a.category, a.name].join(SEP);
}

/**
 * Human-readable ui.open destination.
 * Unknown/custom tab IDs are preserved.
 */
export function describeDuskTab(tab) {
  const id = String(tab ?? '').trim();
  if (!Object.hasOwn(DUSK_TABS, id)) return id || '기본 화면';

  const t = DUSK_TABS[id];
  if (id.startsWith('addon-')) return addonPath(t.addon) + SEP + '열기';

  return [t.section, t.label].filter(Boolean).join(SEP);
}

// Korean normalization and initials
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';

function norm(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('제미나이', 'gemini')
    .replace(/[\u1100-\u1112]/g, c => CHO[c.charCodeAt(0) - 0x1100])
    .replace(/[^\p{L}\p{N}+⚡📖💭☰]+/gu, ' ')
    .trim();
}

const compact = s => norm(s).replaceAll(' ', '');

const initials = s => s.replace(
  /[가-힣]/g,
  c => CHO[Math.floor((c.charCodeAt(0) - 44032) / 588)]
);

function question(q) {
  return norm(q)
    .replace(/^(?:더스크(?:\s*아틀리에)?|dusk(?:\s*atelier)?)\s+(?:열기|켜기)$/, '더스크열기')
    .replace(/^(?:더스크(?:\s*아틀리에)?|dusk(?:\s*atelier)?)(?:에서|의|에)?\s+/, '')
    .replace(/\s*(?:(?:설정|상태)?\s*(?:확인해\s*줘|보고\s*싶어)|상태\s*알려\s*줘|켜져\s*있(?:어|나요|어요))$/, '')
    .replace(/\s*(?:어디(?:에|서|에서)?\s*(?:있(?:어|나요|어요|죠|지|을까)?|켜|꺼|끄|열|바꿔|설정해|봐|보|야|인가요|예요|죠)?(?:요|나요|어요|지|죠|을까)?|어떻게\s*(?:켜|꺼|끄|열|써|설정해)(?:요|나요|지|죠|면\s*돼(?:요)?)?|(?:위치|경로|켜는\s*법|끄는\s*법)?\s*(?:알려|찾아|열어)\s*줘(?:요)?|켜는\s*법|끄는\s*법|경로|(?<!메뉴\s?)위치)$/, '')
    .trim()
    .replace(/(.{2,})(?:은|는|을|를)$/, '$1');
}

// Build only on the first non-empty guide lookup.
function buildIndex() {
  const ITEMS = [];

  function add(tab, base, spec, opts = {}) {
    const [suffix, ...aliases] = spec.split('|');
    const path = [base, suffix].filter(Boolean).join(SEP);
    const name = path.split(SEP).at(-1);
    const t = DUSK_TABS[tab];

    const ids = [
      ...(t?.addon ? [t.addon] : []),
      ...(opts.requires ?? []),
    ];

    const requires = [
      ...new Set(ids.flatMap(id => [
        id, ...(DUSK_ADDONS[id].requires ?? []),
      ])),
    ];

    const row = {
      name, path, tab, advanced: false, ...opts, requires,
    };

    const title = compact(name);
    const keys = aliases.map(compact);
    const full = compact(path);

    ITEMS.push({
      row, title, keys, full,
      cho: initials(title),
      alt: keys.map(initials),
      trail: initials(full),
    });
  }

  const M = '기억 › 장기 기억';
  const S = '작업실 › 설정';
  const T = '작업실 › 도구';
  const G = M + ' › 한눈에';
  const W = M + ' › 위키';
  const O = M + ' › 설정';
  const P = O + ' › 기록 › 인물 위키 설정';
  const F = T + ' › 자주 쓰는 도구';
  const H = '홈 › 빠른 설정';
  const C = '홈 › 캐시·PDF';
  const more = '하나씩 정하기 (문제 확인용)';

  const mem = { requires: ['memory'] };
  const chat = { chat: true };
  const adv = { advanced: true };
  const cm = { ...chat, ...mem };
  const theme = { requires: ['chattheme'] };
  const scroll = { requires: ['autoscroll'] };
  const thought = { requires: ['innerthought'] };

  const groups = [
    '기록', '목표·전개', '기억할 것', '보이는 것', '관계·감정',
    '성인', '비용·속도', '찾기·임베딩', '저장·관리',
  ];

  // [ui.open tab, visible path prefix, shared conditions]
  // null tab means a chat-only action with no direct ui.open destination.
  const GROUPS = {
    home: ['home', '홈'],
    quick: ['home', H],
    cache: ['home', C, mem],
    inner: ['addon-innerthought', H + ' › 인물 속마음 보기'],
    scroll: ['addon-autoscroll', H + ' › 오토 스크롤'],

    memory: ['memory', M],
    glance: ['memory', G, chat],
    wiki: ['memory', W, chat],
    mt: ['memory', G + ' › 도구', chat],
    detail: ['memory', G + ' › 도구 › 기록 보기', chat],
    opt: ['memory', O],
    pot: ['memory', P],
    cocoa: ['cocoa', '기억 › 코코아'],
    cards: ['cards', '기억 › 기억 카드'],

    easy: ['easylore', '관리 › 폴더 관리/쉬운 로어북'],
    plugins: ['plugins', '관리 › 플러그인'],
    prot: ['protlink', '관리 › ProtLink+'],
    compat: ['addon-modcompat', describeDuskTab('addon-modcompat')],

    work: ['work-home', '홈 › 작업실'],
    frequent: ['tools', F],
    check: ['tools', T + ' › 확인 · 복구'],
    themes: ['tools', F + ' › 채팅 테마 빌더', theme],
    settings: ['settings', S],
    advanced: ['settings', S, adv],
    cellar: ['settings', S + ' › 서버 › Dusk Cellar'],
    menu: ['settings', S + ' › 로어북 · 채팅 메뉴', adv],
    stealth: ['stealth', '작업실 › 더스크 스텔스'],
    provider: ['provider', '작업실 › 프로바이더', { experimental: true }],

    input: [null, '채팅 › 입력창 옆 ☰', chat],
    fab: [null, '채팅 › 플로팅 막대', chat],
    under: [null, '채팅 › 응답 아래', chat],
    body: [null, '채팅 › 응답 본문', chat],
  };

  // Entry format: 'path suffix|alias|alias' or [spec, options].
  function list(group, ...entries) {
    const [tab, base, defaults] = GROUPS[group];
    for (const e of entries) {
      const [spec, opt] = typeof e === 'string' ? [e] : e;
      add(tab, base, spec, { ...defaults, ...opt });
    }
  }

  // ── 22 navigation tabs ──

  const aliases = {
    easylore: '쉬운 로어북|폴더 관리',
    stealth: '스텔스',
    protlink: '프로트링크|프로톤 드라이브',
    cocoa: '코코아전트|skills',
    relmap: '관계도',
    branches: '분기 비교',
    aibot: 'AI 봇 제작|aibuild',
    personabuilder: 'AI 페르소나 제작',
    provider: '프로바이더 애드온',
  };

  for (const [id, t] of Object.entries(DUSK_TABS)) {
    if (id.startsWith('addon-')) continue;

    const path = t.mobileOnly
      ? '홈' + SEP + t.section
      : describeDuskTab(id);

    const alias = t.mobileOnly ? t.section + ' 개요' : aliases[id];

    add(id, '', [path, id, alias].filter(Boolean).join('|'), {
      ...(t.experimental != null ? { experimental: t.experimental } : {}),
      ...(t.dev ? { dev: true, advanced: true } : {}),
      ...(id === 'look' ? {
        alt: F + ' › 플러그인 꾸미기',
        hint: '실험 기능을 켰으면 도구에서 여세요.',
      } : {}),
      ...(id === 'work-home' ? {
        hint: '만들기(봇·페르소나), 꾸미기(꾸미기·스텔스), 연결(프로바이더·설정), 손보기(도구·개발)로 나뉩니다.',
      } : {}),
      ...(id === 'manage-home' ? {
        hint: '표시할 관리 탭이 있을 때 보입니다.',
      } : {}),
    });
  }

  // ── Home ──

  add('home', '리스 메뉴', 'Dusk Atelier|더스크 열기', {
    hint: '상단 홈 버튼으로 홈에 돌아갑니다.',
  });
  add('memory', '홈', '장기 기억|장기 기억 상태');
  add('look', '상단', '플러그인 꾸미기|팔레트');

  list('home',
    '지금 열린 채팅',
    '홈 꾸미기',
    ['홈 꾸미기 › 숨긴 위젯|위젯 복원', {
      hint: '복구할 위젯의 + 버튼을 누르세요.',
    }],
    '홈 꾸미기 › 기본 배치로',
    ['기능 찾기|기능 검색|검색창', {
      hint: '홈 중앙 또는 다른 탭 오른쪽 위에서 찾으세요. 목록 검색 탭에는 별도 기능 찾기 버튼이 있습니다.',
    }],
    '가져오기|봇 모듈 파일 가져오기',
    '버그 신고 · 기능 건의|버그 신고|기능 건의',
    '버그 신고 · 기능 건의 › 루네가 먼저 분석',
    '추천|기능 맛보기',
    '처음 둘러보기',
    '새로 바뀐 점',
    '빠른 설정',
    ['캐시·PDF|캐시 PDF|캐시 설정', mem],
    '애드온|애드온 설치|애드온 켜기',
    '애드온 › 업데이트',
    '애드온 › 업데이트 확인',
    '애드온 › 모두 받기·업데이트',
    '애드온 › 불러오기|커스텀 애드온',
    '애드온 › 만들기|애드온 만들기',
    ['장기 기억 (모든 채팅)|전체 스위치|전체 장기기억|장기기억 켜기|장기 기억 켜기|장기기억 끄기|캐싱만|캐싱만 쓰기|캐시만', {
      ...mem,
      hint: '캐싱만 쓰려면 장기기억·관계도 애드온을 켜 둔 채 이 스위치만 끄고 홈 › 캐시·PDF › 캐싱 켜기를 켜세요.',
    }],
    ...['저장된 기억', '이번에 넣음', '인물', '확인할 것']
      .map(s => [s, chat]),
    '최근 기록',
    ['최근 기록 › 전체 보기', {
      ...cm, hint: '최근 기록 최대 8건에서 인물 위키로 이동합니다.',
    }],
    '이어서 하기',
    ['이어서 하기 › [인물명] 인물 위키|최근 인물 위키', cm],
    ['이어서 하기 › 지난 대화 분석', {
      ...cm, hint: '장기 기억으로 이동한 뒤 분석하기를 누르세요.',
    }],
    '이어서 하기 › 봇·모듈 가져오기',
    ['이어서 하기 › AI 연결·캐시 설정', {
      requires: ['provider'], experimental: true,
    }]
  );

  // ── Home / Quick settings ──

  list('quick',
    ['출력량|본문 길이|글자 수', {
      hint: '켜기에서 최소·최대 글자 수를 지정하고 저장하세요.',
    }],
    '출력량 › 켜기',
    '출력량 › 최소 글자 수',
    '출력량 › 최대 글자 수',
    '출력량 › 저장',
    '플로팅 버튼 설정|플로팅 버튼',
    ...[
      '보이기', '페르소나 칸 › 열기', '페르소나 칸 › 보이기',
      '크기', '불투명도', '기본값으로',
    ].map(s => '플로팅 버튼 설정 › ' + s),
    ['플로팅 버튼 페르소나 칸|봇 맞춤 페르소나|페르소나 봇 맞춤|페르소나 칸', {
      hint: '켜면 채팅 플로팅 막대에 페르소나(봇 맞춤)가 나타납니다.',
    }],
    '공정한 전개',
    ['유저 편향 없애기|주사위 설정', {
      hint: '사용하기를 켜면 공정한 전개도 켜집니다.',
    }],
    '유저 편향 없애기 › 사용하기',
    '유저 편향 없애기 › 내가 결과까지 적었을 때|재해석|존중',
    '유저 편향 없애기 › 강도',
    '유저 편향 없애기 › 최근 판정 기록',
    ['유저 편향 없애기 › 성공 확률', adv],
    ['유저 편향 없애기 › 주사위 개수', adv],
    '주사위 결과 표시|주사위 표시',
    ['모델 호출 표시', { hint: 'RisuBard에서는 숨겨집니다.' }],
    '이야기 시간 자동 삽입',
    ...['이미지 태그 자동 교정', '이미지 태그 상황 알림']
      .map(s => [s, { hint: '이미지 태그 교정을 지원할 때 표시됩니다.' }]),
    ['캐릭터 상태창', mem],
    ['장면 상태창', mem]
  );

  for (const id of ['innerthought', 'autoscroll']) {
    const name = DUSK_ADDONS[id].name;
    const alias = id === 'autoscroll' ? '자동 스크롤' : '속마음 보기';

    add('addon-' + id, H, [name, id, 'addon-' + id, alias].join('|'), {
      steps: ['사용하기'],
      alt: S + SEP + name,
    });
  }

  list('inner',
    '사용하기', '인물당 최소', '인물당 최대', '감정 이미지 함께'
  );

  list('scroll',
    '사용하기',
    '내려가는 속도|스크롤 속도',
    '떠 있는 버튼|떠 있는 버튼 위치',
    '좌우 스크롤 막기'
  );

  // ── Home / Cache and PDF ──
  // memory supplies built-in caching. The separate cache addon is optional.
  // These shared controls also appear in memory settings / 기록.

  const caching = [
    ['캐싱 켜기|캐시 켜기|캐싱|캐싱 설정|cache', {
      hint: '개별 5개와 옛 대화 자르기를 켭니다. 끌 때 자르기는 유지됩니다. 별도 캐싱 애드온은 선택입니다.',
    }],
    more + '|하나씩 정하기',
    more + ' › Gemini 캐시 맞춤|캐시 맞춤',
    [more + ' › 자동 맞춤|autoFit', {
      hint: '필요한 4개 설정도 함께 켭니다. 하나를 끄면 자동 맞춤도 꺼집니다.',
    }],
    more + ' › Gemini 4 캐시 이어붙이기|캐시 이어붙이기|appendCache',
    [more + ' › 학습식 유동 지침|학습식 지침|유동 지침|fixedFront', {
      hint: 'Gemini 캐시 맞춤과 캐시 이어붙이기가 필요합니다.',
    }],
    more + ' › Gemini 4: 내 말 뒤 바뀌는 글 앞으로|liftPost',
    ['캐시 유지 (Gemini)|캐시 유지|keepalive', {
      hint: '몇 분마다와 쉬면 멈출 때(분)를 정합니다. 주기적인 요청 비용이 발생합니다.',
    }],
    '캐시 유지 (Gemini) › 몇 분마다',
    '캐시 유지 (Gemini) › 쉬면 멈출 때(분)',
    ['응답 아래 ⚡ 캐시·비용 상자|캐시 상자|캐시 비용 상자|⚡', {
      hint: '표시를 꺼도 캐시 맞춤은 유지됩니다.',
    }],
    '캐시 적중 이펙트',
    '캐시 적중 이펙트 › 미리 보기',
  ];

  list('cache',
    ...caching,
    '옛 대화 자르는 한도|옛 대화 한도|trimLimit',
    ['Gemini 3 PDF 모드|Gemini 3 PDF|제미나이3 PDF|메인 PDF', {
      hint: '메인 모델이 PDF를 읽을 때만 켜세요.',
    }],
    ['장기기억 PDF (보조 모델)|장기기억 PDF|보조 PDF|위키 PDF', {
      hint: '리스 보조 모델이 Gemini 3일 때만 켜세요.',
    }]
  );

  // ── Memory home and internal pages ──

  list('memory',
    '한눈에',
    ['위키', chat],
    '설정|장기기억 설정',
    ['지금 채팅 › 이 채팅에서 사용|채팅별 기억|채팅별 기억 끄기', chat],
    ...[
      '인물', '저장된 기록', '이번에 넣음', '미처리',
      '분석하기', '다시 분석', '빈칸 채우기', '빈칸 채우고 분석',
    ].map(s => [s, chat])
  );

  list('glance',
    '인물',
    '인물 관계도',
    '최근 기록',
    '빠른 설정',
    '빠른 설정 › 장면 상태창',
    '빠른 설정 › 캐릭터 상태창'
  );

  add('memory', G, '다른 채팅 보기', {
    hint: '열린 채팅이 없을 때 표시됩니다.',
  });

  add(null, '채팅 › 플로팅 막대', '기억 묻기 (루네)|기억 묻기|루네에게 묻기', cm);

  list('mt',
    ['기록 보기', { hint: '처음에는 상황 구역이 열립니다.' }],
    '기록 고치기',
    '갈래 보기',
    ['카드로 만들기', { requires: ['cards'] }],
    '다른 채팅|봇별 기억',
    '기억 돌보기',
    '루네 점검|루네 진단',
    '기록 로그',
    '기록 로그 › 실패 기록',
    '기록 로그 › 전체 기록 (디버깅)',
    '기록 로그 › 실패 기록 › 루네에게 묻기'
  );

  list('wiki',
    '인물 위키 열기|위키 보기|인물 위키',
    '인물 관계도',
    '나에 대한 기억',
    ['세계', {
      hint: '세계 탭이 꺼져 있으면 인물 위키로 이동합니다.',
    }],
    '상황',
    '시간선'
  );

  // mdetail.js DETAIL_TABS
  list('detail',
    '인물 위키',
    '인물 위키 › 관계',
    '세계',
    '상황',
    '시간선',
    '뒤에서',
    '열린 항목',
    ['이 봇의 세부 설정', adv]
  );

  // ── Memory settings / mhomeset.js SET_GROUPS ──
  // Use actual groupOf() placement, including its fallback to rec.

  list('opt', ...groups);

  function box(i, ...entries) {
    for (const e of entries) {
      const [s, flags] = typeof e === 'string' ? [e] : e;
      add('memory', O + SEP + groups[i], s, flags);
    }
  }

  // rec
  box(0,
    '기록은 한국어로',
    ...caching,
    '분기한 채팅에 기억 이어받기',
    '옛 대화 자르기|trimOld',
    '지난 대화 분석에 함께 기록',
    '지난 대화 분석 속도',
    '인물 프로필 묶음',
    '자동 기록 세부|서사관계 전용',
    ['인물 위키 설정|리수폿', {
      hint: '별도 전체 스위치는 없으며 진입 시 꺼진 위키를 켜려고 합니다.',
    }]
  );

  // goal
  box(1,
    '세계 탭 (장소·물건·세력·목표·소문)|세계 탭|세계 기록',
    '이야기 뒤에서 (뒷이야기)',
    '뒷이야기를 복선으로 넣기',
    '목표대로 행동하기',
    '좌절과 전환점',
    '화면 밖 계획',
    '사건의 여파',
    '인물의 하루',
    '우연한 일',
    '이번 판의 결',
    '목표 주사위',
    '주사위 난이도',
    '이야기 모순 풀기',
    '묘사 지침 (심리학·해부학)',
    '버릇 교정',
    '기억·인물 위키 프롬프트|인물 위키 프롬프트|settings/prompts'
  );

  // mem
  box(2,
    '사람다운 기억',
    '거짓말·오해 추적',
    '나 위키 문서 자동 만들기',
    '바꾼 페르소나를 로어북에',
    '사람다움 더하기',
    '섞인 마음 (겉과 속)',
    '상태이상',
    '옷차림·액세서리',
    '종족'
  );

  // view
  box(3,
    '캐릭터 상태창 (본문 이름 링크)',
    '장면 상태창 (응답 아래)'
  );

  // rel
  box(4,
    '감정이 시간이 지나면 식어요',
    '연애·모순 쓰기|연애 모순',
    '속도|연애 속도',
    '‘하필 그때’ 세계 방해',
    '성인 장면에도 적용',
    '세부 장치 7개',
    '연애 범위',
    '게이지 배수'
  );

  // adult
  box(5,
    '성욕이 가득 찼을 때',
    '월경·임신 기록|생리',
    '처음 등장 때 성인 항목 무작위로',
    '성적 취향 장르 로어|장르 로어'
  );

  // cost
  box(6,
    '기억 넣기 토큰',
    '자동 기록 입력 예산',
    '대화 기록 한도',
    '자른 자리에 줄거리 남기기'
  );

  // find
  box(7,
    '임베딩 (의미 검색)',
    'Jev 재정렬 (선택)'
  );

  // store
  box(8,
    '고급 모드에서 더 보기',
    ['고급: 기록·기억 넣기 세부 설정', adv],
    ['진단 · 기억 데이터 편집', { ...adv, ...chat }],
    ['위험 구역', { ...adv, ...chat }]
  );

  add(null, '', 'NSFW 설정|erosync', {
    available: false,
    hint: 'v2.4.73 공식 구성에는 Erosync 진입점이 없습니다.',
  });

  // Prefer the full settings box when searching for 세계 탭.
  list('glance', '빠른 설정 › 세계 탭');

  // ── Person wiki / potpage.js ──
  // Its internal 고급 tab does not require global advanced mode.

  list('pot',
    '개요',
    '설정',
    ['고급|인물 위키 고급', {
      hint: '전역 고급 모드와 독립된 탭입니다.',
    }],
    ...[
      '위키 보기', '지금 기록', 'AI로 빈칸 채우기', '캐릭터별 사용',
    ].map(s => ['개요 › ' + s, chat]),
    ...[
      '무엇을 기억할까요?|가볍게|기본|전부',
      '호감',
      '관계·호칭',
      '인식',
      '의심',
      '마음 열기',
      '대화 리듬',
      '기억 방식',
      '성인 항목',
      '기억 백업 · 옮기기',
      '가져오기 › 리수폿 데이터 가져오기|가져오기 (리수폿)|리수폿 가져오기',
    ].map(s => '설정 › ' + s),
    ...[
      'AI 모델|위키 모델',
      'AI 모델 › 리스 보조 모델',
      'AI 모델 › 내 API',
      'AI 모델 › 고급: 단계별 모델',
      '무엇을 따라갈까요',
      '실행 기록',
      '리스 기본 메모리 참고|Hypa',
      '캐시 진단',
      '설정 내보내기·가져오기',
    ].map(s => '고급 › ' + s),
    ...[
      '자동 기록 · 인물 추적',
      '저장·기록',
      '롤백 충돌 안내',
      '자동 기록 되돌리기',
    ].map(s => ['고급 › ' + s, chat])
  );

  // ── Cocoa and memory cards ──

  list('cocoa',
    '코코아 기능',
    '내 스킬 › 가져오기|스킬 가져오기',
    '내 스킬 › AI로 만들기',
    '내 스킬 › 스킬 더 보기 › 새 세트 직접 만들기',
    ['내 스킬 › 붙는 곳', adv],
    ...[
      '코코아전트에서 옮겨오기', '웹 도구', '최근 호출 기록',
    ].map(s => ['고급 › ' + s, adv])
  );

  list('cards',
    '만든 카드',
    '새로 만들기',
    ['카드 설정', adv]
  );

  // ── Management ──

  list('easy',
    '자동 정리',
    '모두 이름 겹침 막기',
    ['책(봇) 펼치기 › 봇 › 이름 겹침 막기|이름 겹침', {
      hint: '겹치는 이름이 있을 때 사용합니다.',
    }],
    '책(봇) 펼치기 › 쉬운 로어북 › 너무 자주 켜지는 항목 › 덜 켜지게'
  );

  list('plugins',
    '목록',
    '만들기|플러그인 만들기',
    '저장소',
    '연동 설정|plugins/interop',
    '연동 설정 › Dusk 기능 허용|기능 허용|DA Interop 권한'
  );

  list('prot',
    '사용',
    '사용 › 링크 추가',
    '사용 › 링크 추가 › 링크 열기',
    '사용 › 링크 추가 › 링크 열기 › 연결하기'
  );

  list('compat',
    '설정할 봇',
    '설정할 봇 › 이 봇에서 모듈 호환 쓰기|모듈 호환|modcompat|addon-modcompat'
  );

  add('modules', '관리 › 모듈', '모듈 병합', {
    requires: ['modcompat'],
  });

  // ── Workshop and tools ──

  list('work',
    '만들기', '꾸미기', '연결', '손보기', '최근 연 것', '고정'
  );

  list('frequent',
    ['플러그인 꾸미기', { experimental: true }],
    '프리셋|tools/presets',
    ['에셋 태그 고치기', chat],
    ['채팅 테마 빌더|tools/chattheme|채팅 테마 만들기|chattheme', theme]
  );

  list('themes',
    '내 테마',
    '빌더|테마 빌더|tools/themebuilder',
    '스튜디오|테마 스튜디오|tools/themestudio'
  );

  list('check',
    '로어북 로그|tools/lorelog',
    '용량 측정|tools/sizemeter',
    '.risum 인스펙터|검사기|tools/inspector',
    '전체 백업·복원',
    '전체 백업·복원 › 백업 만들기',
    '전체 백업·복원 › 백업에서 복원',
    '기록·되돌리기|tools/history'
  );

  add('dev', '작업실 › 개발', '패치 만들기|dev/patchmaker', {
    dev: true, advanced: true,
  });

  add('look', '작업실 › 설정 › 화면 › 플러그인 꾸미기',
    '내 채팅 테마 만들기', theme);

  add('look', '작업실 › 설정 › 화면 › 플러그인 꾸미기',
    '테마 스튜디오 열기', { ...theme, ...adv });

  add('characters', '관리 › 캐릭터 › 편집', 'AI로 제작', {
    requires: ['aibuild'],
  });

  // ── Settings ──

  list('settings',
    '화면',
    '화면 › 화면 모드',
    '화면 › 화면 모드 › 간단',
    '화면 › 화면 모드 › 고급|고급 모드',
    '화면 › 메뉴 위치|PC 메뉴 위치',
    '화면 › 플러그인 꾸미기|settings/theme',
    ['인물 속마음 보기', thought],
    ['오토 스크롤', scroll],
    ['위젯 홈|위젯|widgets', {
      requires: ['widgets'],
      hint: '위젯 홈을 켜고 지금 열기를 누르세요. 리스 메뉴에도 위젯 홈이 추가됩니다.',
    }],
    ['위젯 홈 › 지금 열기', { requires: ['widgets'] }],
    ['위젯 홈 › 리스를 켜면 바로 열기', { requires: ['widgets'] }],
    '서버',
    '서버 › Dusk Cellar|Cellar|더스크 셀러',
    '애드온 › 홈에서 보기',
    '백업',
    '백업 › 백업 만들기',
    '백업 › 백업에서 복원',
    '버그 찾기 돕기',
    '버그 찾기 돕기 › 캐시 통계 보내기',
    '버그 찾기 돕기 › 보낼 내용 보기',
    '버그 찾기 돕기 › 깨진 순간의 정보 보내기',
    '버그 찾기 돕기 › 보낼 깨짐 정보 보기',
    '도움말',
    '도움말 › 시작 안내 다시 보기|첫 설정|처음 설정하기',
    '도움말 › 기능 맛보기 다시 켜기',
    '도움말 › 처음 둘러보기',
    '도움말 › 새로 바뀐 점'
  );

  list('frequent',
    ['위젯 홈', {
      requires: ['widgets'],
      hint: '먼저 작업실 › 설정 › 위젯 홈을 켜세요.',
    }]
  );

  list('cellar',
    'Cellar 켜기',
    'Cellar 끄기',
    '다시 확인',
    ['주소 저장', adv],
    ...['업데이트 확인', '세이브 백업…'].map(s => [
      s, { hint: '서버 연결과 해당 기능 지원이 필요합니다.' },
    ])
  );

  list('advanced',
    '이야기 도우미',
    '이야기 도우미 › 캐시 깨짐 알림',
    '이야기 도우미 › 이야기 시간',
    '로어북 · 채팅 메뉴',
    '정리 · 기록',
    '정리 · 기록 › 업데이트 설정|settings/updset',
    '정리 · 기록 › 설정 정리|settings/cleanup',
    '정리 · 기록 › 기록 · 되돌리기|settings/history',
    '정리 · 기록 › 정보 · 라이선스',
    '버그 신고 · 기능 건의 · 사용 통계',
    '버그 신고 · 기능 건의 · 사용 통계 › 버그 신고 · 기능 건의',
    '버그 신고 · 기능 건의 · 사용 통계 › 익명 사용 통계',
    '실험 기능',
    '개발자 모드'
  );

  list('menu',
    '다시 생성(리롤) 때 로어북',
    '이름 경계',
    '로어북 로그',
    '응답 아래 로어북 버튼|로어북 버튼',
    '채팅 메뉴의 [관계도] 버튼',
    '채팅 메뉴의 빠른 설정',
    '리스 화면의 ‘생성 중지’ 막대|생성 중지 막대 설정',
    '채팅 메뉴 순서·숨기기'
  );

  // ── Stealth and retired provider ──

  list('stealth',
    '더스크 스텔스 켜기|스텔스 켜기',
    '홈 화면도 바꾸기',
    '원래 테마로 되돌리기',
    '밝기',
    '세부 설정',
    '진단'
  );

  list('provider',
    'AI 연결',
    'AI 연결 › 캐시 배치',
    ['한눈에', adv],
    ['한눈에 › 캐시 배치', adv],
    ['연결', adv],
    ['프로필', adv]
  );

  // ── Chat surface ──

  add(null, '채팅', '입력창 옆 ☰|☰', chat);
  add(null, '채팅', '플로팅 막대', chat);

  list('input',
    ['Dusk 열기', mem],
    ['장기 기억', mem],
    ['회귀 / 채팅 옮기기|회귀|채팅 옮기기', mem],
    ['인물 일기', mem],
    '공정한 전개',
    '유저 편향 없애기',
    '주사위 결과 표시'
  );

  list('fab',
    ['인물 관계도', mem],
    ['회귀 / 채팅 옮기기', mem],
    ['페르소나(봇 맞춤)', {
      hint: H + ' › 플로팅 버튼 페르소나 칸을 켜세요.',
    }]
  );

  list('under',
    ['⚡ 캐시·비용 상자', mem],
    ['⚡ 캐시·비용 상자 › 루네에게 이유 묻기', mem],
    '📖 로어북|📖|응답 아래 로어북',
    '주사위 결과|주사위',
    '모델 호출 표시',
    ['장면 상태창', mem]
  );

  list('body',
    ['인물 이름 › 캐릭터 상태창', mem],
    ['인물 이름 › 캐릭터 상태창 › 속마음', {
      requires: ['memory', 'innerthought'],
    }],
    ['행동·대사 옆 › 💭 생각 풍선|생각풍선|💭', thought]
  );

  add(null, '채팅 › 마지막 AI 응답 맨 위',
    '▼ 오토 스크롤|오토 스크롤 버튼', { ...scroll, ...chat });

  add(null, '채팅',
    '떠 있는 ▼ 버튼|떠 있는 스크롤', { ...scroll, ...chat });

  add(null, 'Dusk 창 또는 리스 화면 오른쪽 아래',
    '생성 중지 막대|생성 중지', {
      hint: 'Dusk AI 작업 중 표시됩니다. 막대를 숨겨도 작업은 계속됩니다.',
      alt: S + ' › 로어북 · 채팅 메뉴 › 리스 화면의 ‘생성 중지’ 막대 (고급)',
    });

  // ── Official addon management entries ──
  // Register after feature routes so exact feature-name searches prefer
  // their actual settings screen over the installation card.

  for (const [id, a] of Object.entries(DUSK_ADDONS)) {
    const tabs = Object.keys(DUSK_TABS)
      .filter(k => DUSK_TABS[k].addon === id);

    add('home', '', [
      addonPath(id),
      id + ' 애드온',
      a.name + ' 애드온',
      id,
    ].join('|'), {
      requires: [id],
      ...(tabs.length ? { tabs } : {}),
      hint: a.retired
        ? '개발 중단으로 신규 설치할 수 없습니다.'
        : '새 버전은 업데이트 묶음에 표시됩니다. 설치 후 스위치와 지우기를 사용할 수 있습니다.'
          + (tabs.length ? ' 켜면 열기를 사용할 수 있습니다.' : ''),
    });
  }

  return ITEMS;
}

// ── Search ──

function score(x, q, tokens) {
  if (x.full === q) return 110;
  if (x.title === q || x.keys.includes(q)) return 100;
  if (x.cho === q || x.alt.includes(q)) return 90;
  if (x.full.endsWith(q)) return 85;

  let total = 0;

  // Every token must match.
  for (const token of tokens) {
    const points = x.title.includes(token) ? 50
      : x.cho.includes(token) ? 40
      : x.keys.some(k => k.includes(token)) ? 30
      : x.alt.some(k => k.includes(token)) ? 20
      : x.full.includes(token) || x.trail.includes(token) ? 10
      : 0;

    if (!points) return 0;
    total += points;
  }

  return total / tokens.length
    + (x.title.includes(q) ? 20 : x.full.includes(q) ? 5 : 0);
}

// Addon state describes the installed addon, never the feature's own switch.
function withState(row, installed) {
  if (!row.requires.length) return { ...row };

  const retired = row.requires.some(id => DUSK_ADDONS[id].retired);

  const result = {
    ...row,
    addonState: 'unknown',
    ...(retired ? {
      retired: true,
      hint: '개발 중단으로 신규 설치할 수 없습니다. 기존 설치자는 실험 기능을 확인하세요.',
    } : {}),
  };

  // No snapshot means unknown. An explicitly empty snapshot means missing.
  if (!installed) return result;

  const state = id => !installed.has(id)
    ? (DUSK_ADDONS[id].retired ? 'retired' : 'missing')
    : installed.get(id) === true ? 'on'
    : installed.get(id) === false ? 'off'
    : 'unknown';

  const deps = row.requires.flatMap(
    id => DUSK_ADDONS[id].requires ?? []
  );

  const failed = [...new Set([...deps, ...row.requires])]
    .filter(id => state(id) !== 'on');

  if (!failed.length) return { ...result, addonState: 'on' };
  if (state(failed[0]) === 'unknown') return result;

  const addonState = deps.includes(failed[0])
    ? 'blocked'
    : state(failed[0]);

  const fix = failed
    .filter(id => ['off', 'missing'].includes(state(id)))
    .map(id => addonPath(id) + SEP
      + (state(id) === 'off' ? '스위치 켜기' : '받기'))
    .join(' → ');

  return {
    ...result,
    addonState,
    available: false,
    ...(fix ? { fix } : {}),
  };
}

// Lazily initialized. Contains only static UI metadata.
let index;

/**
 * Pure local lookup. Does not call Dusk or inspect storage.
 *
 * @param {string} [query]
 * @param {{
 *   manifest?: {version?:string},
 *   addons?: {id:string,version?:string,on:boolean}[],
 *   limit?: number
 * }} [options]
 */
export function searchDuskUiGuide(
  query = '',
  { manifest, addons, limit } = {}
) {
  const version = String(manifest?.version || '').replace(/^v/i, '');
  const snapshot = Array.isArray(addons) ? addons : null;

  const diff = snapshot?.some(a =>
    a.version &&
    Object.hasOwn(DUSK_ADDONS, a.id) &&
    a.version !== DUSK_ADDONS[a.id].version
  );

  const base = {
    ok: true,
    action: 'ui.guide',
    version: DUSK_UI_VERSION,
    ...((version && version !== DUSK_UI_VERSION) || diff ? {
      guideVersionNote: 'Dusk v2.4.73 기준입니다. 현재 코어 또는 애드온 버전이 달라 경로가 다를 수 있습니다.',
    } : {}),
  };

  // Compact overview without initializing the full search index.
  if (!String(query ?? '').trim()) {
    return {
      ...base,
      matches: [],
      sections: {
        홈: '장기 기억 전체 스위치 · 기능 찾기 · 가져오기 · 빠른 설정 · 캐시·PDF · 애드온 · 버그 신고 · 이어서 하기',
        기억: '장기 기억 · 인물 관계도 · 갈래 보기 · 코코아 · 기억 카드',
        관리: '캐릭터 · 모듈 · 플러그인 · 폴더 관리/쉬운 로어북 · ProtLink+',
        작업실: '플러그인 꾸미기 · 더스크 스텔스 · AI 제작 · 도구 · 설정 · 개발 · 프로바이더(개발 중단)',
        채팅: '입력창 옆 ☰ · 플로팅 막대 · 응답 아래 · 본문 · 마지막 AI 응답 맨 위 · 생성 중지 막대',
      },
    };
  }

  const text = question(query);
  if (!text) return { ...base, matches: [] };

  index ??= buildIndex();

  const installed = snapshot && new Map(
    snapshot.map(a => [a.id, a.on])
  );

  const rank = (t) => {
    const q = compact(t);
    const tokens = t.split(' ');
    return index
      .map(x => ({ row: x.row, points: score(x, q, tokens) }))
      .filter(x => x.points > 0)
      .sort((a, b) => b.points - a.points);
  };

  let hits = rank(text);
  if (!(hits[0]?.points >= 90)) {
    const trimmed = text.replace(/(.{2,})(?:에서|이|가|도|만)$/, '$1').trim();
    if (trimmed && trimmed !== text) {
      const alt = rank(trimmed);
      if (!hits.length || alt[0]?.points >= 90) hits = alt;
    }
  }

  // Exact matches use one canonical route.
  // Partial matches return at most three candidates.
  const count = hits[0]?.points >= 90
    ? 1
    : Math.min(3, Math.max(1, Math.trunc(Number(limit) || 3)));

  const matches = hits.slice(0, count)
    .map(x => withState(x.row, installed));

  return { ...base, matches };
}
