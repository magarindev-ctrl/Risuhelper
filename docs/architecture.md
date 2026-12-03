# RisuHelper 아키텍처 및 RisuAI 포크 호환성 분석

> 버전: `0.9.9` (1.0.0 RC) · 라이선스: `GPL-3.0-only` · 외부 런타임 의존성: 0개 · API 전수표: [`docs/api-coverage.md`](api-coverage.md)

---

## 1. RisuAI 및 공개 포크 Plugin API v3 호환성 매트릭스

원본 [`kwaroran/Risuai`](https://github.com/kwaroran/Risuai)와 주요 공개 포크 소스를 분석한 결과, **모든 주요 버전에서 Plugin API v3를 통한 페르소나 및 로어북 생성·수정·삭제가 가능**합니다. 전용 CRUD 함수 대신 `allowedDbKeys` 기반의 DB/캐릭터/채팅 API를 조합해 사용합니다.

| 저장소 | 페르소나 · 로어북 CRUD | `dbWrite` 권한 | 현재 선택 전역 페르소나 즉시 반영 | 핵심 주의점 |
|---|---|---|---|---|
| [`kwaroran/Risuai`](https://github.com/kwaroran/Risuai) (원본) | 가능 | 예 (3일 주기) | ❌ 미러 미동기화 (`bindedPersona` 우회) | `username`/`userIcon`/`personaPrompt`/`userNote`가 `allowedDbKeys`에 없음 |
| [`PocketRisu/PocketRisu`](https://github.com/PocketRisu/PocketRisu) | 가능 | 아니오 | ❌ 원본과 동일 | 미열람 채팅은 `_placeholder`이므로 `getChatFromIndex()` 선조회 후 `setChatToIndex()` 필수 |
| [`rpaddict/RisuBard`](https://github.com/rpaddict/RisuBard) | 가능 | 아니오 | ❌ 원본과 동일 | 일반 로어북 외에 자체 서사 메모리 **BardWiki v3 API**(`bardWikiWrite`) 추가 제공 |
| [`nevaeh5379/HaejeokRisuai`](https://github.com/nevaeh5379/HaejeokRisuai) | 가능 | 아니오 | ✅ 즉시 반영 | `personaStore` 도메인 스토어 구조로 미러 불일치 없음 |
| [`rsyumi/RisuNest`](https://github.com/rsyumi/RisuNest) | 가능 | 아니오 | ✅ 즉시 반영 | `setDatabaseLite({ characters })` 호출 시 에러 → 반드시 `setCharacter`/`setChatToIndex`/async `setDatabase` 사용 |
| [`devforai-creator/RisuAI-Hardened`](https://github.com/devforai-creator/RisuAI-Hardened) | 가능 | 아니오 | ❌ 원본과 동일 | 일부 최신 편의 API 미포함 → `setChatToIndex` 미존재 시 캐릭터 경유 폴백으로 보호 |

### 본체 UI 주의사항 2가지

1. **모듈 편집 화면 (`ModuleSettings.svelte`, `mode === 2`)**
   - 본체가 로컬 참조 `tempModule`을 보관하다가 하단 저장 버튼 클릭 시 `DBState.db.modules[editModuleIndex] = tempModule`로 덮어씁니다.
   - RisuHelper는 모듈 편집 화면이 감지되면 사전 경고 배너를 표시합니다.
2. **현재 선택된 전역 페르소나 (`PersonaSettings.svelte`)**
   - 원본 / PocketRisu / RisuBard에서는 `db.personas[db.selectedPersona]`만 수정하면 UI에 즉시 반영되지 않고, 다른 페르소나 클릭 시 `saveUserPersona()`가 기존 값으로 덮어씁니다.
   - **페르소나에 UUID를 부여하고 `chat.bindedPersona = persona.id`로 바인딩**하면 모든 호스트에서 즉시 반영됩니다.

---

## 2. Plugin v3 샌드박스 제약과 해결 아키텍처

### 샌드박스 제약
- `SafeElement`에는 `.value`, `setValue()`, `dispatchEvent()`, `selectionStart`/`selectionEnd`가 없습니다.
- `getAttribute()`는 `x-*` 속성만 허용합니다.
- `focus` / `focusin` / `input` / `change` 리스너가 차단되며 `event.target`도 제거됩니다.

### RisuHelper 돌파 아키텍처
1. **사전 포커스 캐싱 (`src/focus-detector.js`)**: `rootDoc = await Risuai.getRootDocument()`(`mainDom` 권한)에서 허용 이벤트(`pointerup`, `click`, `keyup`) 시마다 `rootDoc.querySelector('textarea:focus, input:focus, [contenteditable]:focus')`를 조회해 마지막 포커스 컨텍스트를 사전 캐싱합니다(플러그인 버튼 클릭 시 포커스가 풀리는 문제 해결).
2. **역매핑 분류**: `getOuterHTML()`의 여는 태그 속성(`placeholder`, `data-risu-idx`, `contenteditable`)과 상위 노드(`getParent`)의 인접 라벨(한국어/영어)·제목(`<h2>`)·활성 탭을 파싱해 실제 RisuAI DB 경로로 역매핑합니다.
3. **크로스-포크 DB/캐릭터/채팅 쓰기 (`src/host-adapter.js`)**: 읽기와 쓰기는 모두 Plugin v3 DB/캐릭터/채팅 API로 수행해 Svelte 5 `$state` 반응성으로 실제 웹·모바일 화면에 즉시 반영되도록 합니다. `plugins` 키는 어떤 경우에도 읽거나 쓰지 않습니다.
4. **PC 도킹/위젯 & 모바일 반응형 UI (`src/ui.js`, `src/style.js`)**: PC(`960px` 이상)에서는 오른쪽 상시 도킹과 이동형 플로팅 빠른 질문 위젯 2가지만 제공하며, 모바일(`960px` 미만)에서는 하단 시트(`visualViewport` 대응)와 플로팅 위젯으로 렌더링합니다.

---

## 3. 모듈 구성 및 핵심 파이프라인

```text
User Input + Detected/Manual Target
        │
        ▼
[focus-detector.js] ──▶ [host-adapter.js] (Target Snapshot + Extra Context + Host Capabilities)
                                │
                                ▼
                   [skills.js] (L0 자동 로드 + L1 내장 카탈로그 + L2 동적 로드)
                                │
                                ▼
                    [llm.js] / [preset-engine.js]
                    (direct mode ↔ preset mode: .risup/.risupreset/.json + CBS + Modules)
                                │
                                ▼
        ┌────────── [agent-loop.js] (요청당 1~6회 호출 · 기본 3회 · 자동 단계 100% Read-Only) ──────┐
        │  Call 1..N-1: 직접 답변/제안 OR `risuhelper-tool` 조회 + 관련 스킬 스키마 자동 첨부        │
        │               (선택형 2-Tier 설정 시 탐색 단계는 보조 모델 → 최종 작성은 메인 모델)       │
        │  Call N: 최종 답변/제안 + 자동 수정 · 상한 도달 시 원클릭 `이어서 더 찾기 (+2회)` 지원    │
        └──────────────────────────────────────────────────────────────────────────────────────────┘
                                │
                                ▼
             [text-edits.js] Diff Preview Card → User Review
                                │
                                ▼
             [host-adapter.js] + [m3-actions.js] + [extensions-runtime.js]
             (37종 승인형 동작 · 선언형 상주 확장 · 1-Click Surgical Undo Stack)
```

### 주요 설계 원칙 및 안전장치
- **무의존성(Zero Runtime Dependencies)**: 순수 표준 Web API(`WebCrypto` AES-256-GCM, `DecompressionStream`, `TextEncoder`/`TextDecoder`)와 자체 MessagePack/RPack/CBS 구현만으로 단일 파일 `dist/risuhelper.js`를 빌드합니다.
- **검토 후 적용 및 대상 고정(Pinned Target)**: 일반 질문에는 데이터를 절대 수정하지 않으며, 제안 생성 시점의 대상(`pinnedTarget`)과 캐릭터/채팅 식별자(`hostBinding`)를 카드에 고정합니다. 본문 Diff뿐 아니라 로어북·페르소나·정규식의 메타데이터 변경(`metaChanges`)도 모두 카드에 표시합니다.
- **정밀 필드 단위 되돌리기(Surgical Undo)**: Undo 시 객체 전체 스냅샷을 덮어쓰지 않고 최신 캐릭터·채팅·모듈·페르소나·호스트 API 상태(`host_api`: 테마·HUD·확장·BardWiki·RisuNest 패치·캐릭터 순서)를 다시 읽어 변경된 필드/항목만 복원·제거하며, 적용 이후 사용자가 바꾼 값은 충돌로 보존합니다.
- **프롬프트 인젝션 및 데이터 유실 방어**:
  - 캐릭터(`ALLOWED_CHAR_FIELDS`), 로어북(`ALLOWED_LORE_TEXT_FIELDS`), 페르소나(`ALLOWED_PERSONA_TEXT_FIELDS`), 설정(`ALLOWED_CONFIG_KEYS`) 필드 화이트리스트를 강제하며, `patch_text`/`replace_text`에서 `proposal.target`으로 대상을 탈취하는 시도를 차단합니다.
  - 모델 입력 상한(`24,000자`)을 초과해 잘린 원문에는 전체 덮어쓰기(`replace_text` / Lua 전체 `code` 교체)를 차단하고 부분 편집(`patch_text` / `edits`)만 허용합니다.
  - 기존 V1/V2 트리거가 있는 상태에서 Lua로 전환할 때는 삭제·대체 경고와 명시적 확인 체크박스를 요구합니다.
- **되돌리기 기록(Undo Journal)**: 모든 쓰기는 `_commitCharacter` / `_commitChat` / `_commitDb` / `host_api`를 거치며, 이전 상태를 쓴 상태로 바꾸는 연산 목록(`src/undo-journal.js`의 `diffValues`)을 기록합니다. 기록은 순수 JSON이라 `pluginStorage`에 저장되어 새로고침 뒤에도 복원됩니다.
- **선언형 상주 확장 (`src/extensions-runtime.js`)**: 임의 JS 코드(`eval`/`new Function`)를 절대 실행하지 않고, 사용자가 승인한 선언형 JSON 규칙(`script_handler`, `replacer`, `chat_listener`, `body_intercepter`, `mcp_server`, `tts_processor`, `plugin_channel` — Plugin v3 확장 API 14종 전원)만 실행합니다. 패널 `🧩 상주 확장` 드로어에서 즉시 켜기/끄기·드라이런 테스트·삭제할 수 있으며, `onUnload` 시 100% 해제됩니다.
- **범위 공통 쓰기 경로**: 캐릭터·채팅·모듈 세 범위는 `_openScope`가 복제본(`root`)과 `commit(label)`을 돌려주는 하나의 경로를 씁니다.
- **확인 창(`askConfirm`)**: 되돌리기, 확정, 삭제(`requiresConfirmation`: 로어북/정규식/페르소나/첫 메시지/채팅 메시지/채팅 폴더 삭제, BardWiki 휴지통, 상주 확장 제거)는 모두 패널 내부 `.rh-modal` 확인 창을 거칩니다.
- **요청당 1~6회 LLM 루프(기본 3회) · 원클릭 이어가기 · 16종 Read-Only 도구 · 2-Tier 모델 라우팅 · `/스킬`·`@대상` 자동완성 (`src/agent-loop.js`, `src/read-tools.js`, `src/skills.js`, `src/composer-mentions.js`)**:
  - 요청당 호출 예산을 설정(`1~6`, 기본 `3`)으로 제어하며(`DEFAULT_AGENT_CALLS = 3`, `MAX_AGENT_CALLS = 6`), 상한 도달 시 대기 중인 읽기 도구나 제안 오류 수정이 남아 있으면 원클릭 `🔍 이어서 더 찾기 (+2회)`(`continueAgentLoop`)로 이전 문맥을 유지한 채 즉시 이어갑니다.
  - 단순 요청은 1회 호출로 즉시 종료하고, 추가 탐색이 필요할 때만 `risuhelper-tool` JSON 배열(1회 최대 6개 병렬 실행)로 16종 읽기 전용 도구(`search_workspace` 통합 로컬 검색 + 멀티 토큰 폴백 포함)를 실행하며, 도구 출력에서 추론된 도메인 스킬 스키마를 자동 첨부해 불필요한 `load_skill` 왕복을 제거합니다. 선택형 2-Tier 설정(`discoveryModelMode`) 활성화 시 중간 탐색 단계는 보조 모델로 수행하고 최종 답변·제안은 메인 모델로 자동 전환(오류 시 메인 모델 폴백)합니다. 입력창의 `/스킬`·`@대상` 자동완성은 전송 시 해당 스킬과 원문을 0회 추가 호출로 사전 로드합니다.
  - **데이터화된 내장 스킬 라우터 (`src/skills.js`)**: 외부 `SKILL.md` 없이 `SKILL_DEFS` 한 곳에 21개 스킬(기본 14 + M3 7: `theme_hud`, `assets_repair`, `chat_advanced`, `group_onboarding`, `extensions`, `bard_wiki`, `risunest_native`)의 `triggers`·`tools`·`requiresCapabilities`·`maxChars`·배타적 `actions`(36개 전체 100% 분할)를 선언합니다. 채팅 자유대화에서는 핵심 액션 스키마만 경량 기본 탑재해 21개 스킬·14개 도구 환경에서도 시스템 프롬프트 평균을 `v0.5.1`(9,232자) 이하로 유지합니다.
  - **평가 & 포크 E2E 하네스 (`tools/eval-scenarios.mjs`, `tools/e2e/`)**: 71문항 실모델 평가 하네스(21개 스킬별 최소 3문항: 정상 2+·거부 1+, M0~M3 전 영역), 336개 발화 라우팅 말뭉치(L0 재현율 ≥95%, L0+L2 100%), 6개 호스트 시뮬레이션/Playwright E2E 러너(`npm run e2e:sim`)를 제공합니다.
- **채팅 생성·이사(`create_chat`, `import_chat`, `src/chat-transfer.js`)**: `import_chat`은 같은 캐릭터의 다른 채팅에서 지금 열린 채팅으로 상태를 옮기며, `create_chat`은 포크 안전 UUID `id`와 빈 `message: []`를 갖춘 새 채팅을 생성하고 선택적으로 `importFromChatIndex`("current" 또는 원본 `chatIndex`), `importItems`, `summaryLorebook`, `switchToNewChat`까지 원클릭으로 처리합니다(기존 채팅 배열을 얕은 복사로 유지해 긴 대화 비교 비용과 PocketRisu `_placeholder` 충돌을 회피하며, 되돌리기 시 새 채팅만 제거하고 `chatPage`를 복구). RisuAI 콜드 스토리지(`\uEF01COLDSTORAGE\uEF01`) 보관 채팅은 목록에 표시하고 읽기·이사 시 복원 안내를 돌려줍니다.
- **경계 없는 타 캐릭터·타 채팅 제어 (`targetCharIndex` · `targetChatIndex`)**: `patch_text`/`replace_text`(프롬프트 인젝션 방어)를 제외한 전용 동작은 `targetCharIndex` / `targetChatIndex`로 현재 열려 있지 않은 캐릭터나 채팅도 `getCharacterFromIndex` / `setCharacterToIndex` / `getChatFromIndex` / `setChatToIndex`를 통해 안전하게 미리보기·적용·되돌리기할 수 있습니다. 카드 제목에 `[다른 캐릭터: ...]` / `[다른 채팅: ...]` 접두를 명시하고 `chaId`/`chatId`를 고정합니다. RisuNest에서는 `queryCharacters` 고속 경로로 전체 `db.characters` 직렬화를 피합니다.
- **런타임 기능 탐지 (`src/host-capabilities.js`)**: Plugin v3 iframe의 catch-all Proxy(`typeof api.foo === 'function'`이 항상 참)를 우회해 `getRuntimeInfo()` → `<title>` → (비-Proxy 한정) 메서드 시그니처 순서로 6대 호스트(원본·PocketRisu·RisuBard·RisuNest·해적리스·Hardened)와 지원 API 매트릭스를 탐지합니다.
- **채팅 입력창 · 유저 대필(`chat_input`)**: RisuAI 채팅 하단 입력칸(`textarea.text-input-area`, `#messageInputTranslate`) 및 PocketRisu·RisuBard 전체화면 입력창에 커서가 있으면 `targetKind: 'chat_input'`으로 자동감지합니다. `readTargetSnapshot`은 최근 12개 메시지·최대 10,000자 슬라이딩 윈도우(초과 시 기존 메모리 요약 보충)로 경량화하고, 일반 질문·설정 변경 요청(`shouldIncludeGhostwriteContext`)에서는 대화 전문을 생략해 프롬프트 비대화를 막습니다. `replace_text`로 제안된 유저 대필 카드는 **복사**, **💬 채팅에 추가**(`_commitChat`으로 유저 메시지 추가 · Undo 지원), 또는 **🚀 바로 전송**(`risuai.sendChat` 지원 호스트, 확인 팝업 후 전송·응답 생성)을 제공합니다.
- **자유대화(Free Talk)**: `classifyDomSignals`는 편집 가능한 입력칸에 커서가 있고(`signals.tag`) 그 칸이 하나의 구체적인 위치로 매핑될 때만(`isWritableTarget`) 필드 컨텍스트를 돌려줍니다. 그 외에는 모두 `toFreeTalk`로 `targetKind: 'general'`, `freeTalk: true`가 되며, 화면에서 읽은 정보(`screen`, `screenHint`, `loreScope`, `moduleDomHints`, 경고)는 힌트로만 남습니다. `FocusTracker.scanNow`는 커서가 다른 입력으로 옮겨가면 즉시, 커서가 사라지면 `freeTalkGraceMs`(5초) 뒤에 자유대화로 전환합니다. 패널을 여는 클릭이 커서를 빼앗기 때문에 유예가 필요하며, `onPanelOpen`이 유예 중인 필드를 확정합니다. 도킹 상태(`panelMode === 'docked'`)에서는 유예 없이 전환하고, 오버레이가 호스트를 덮고 있는 동안은 대상을 바꾸지 않습니다.
- **대상 없는 필드 수정(`update_field`)**: 허용된 캐릭터 텍스트 필드와 작가의 노트(`authorNote`)를 현재 대상과 무관하게 고칩니다. `src/fields.js`의 `planFieldContext`가 요청에 언급된 필드만 전문으로 보내고(`mentionedFields`), 전문으로 보낸 필드 목록(`fieldsShownFull`)을 고정 대상에 남깁니다. 목록에 없는 필드의 전체 덮어쓰기는 어댑터가 거부합니다.
- **첫 메시지 전용 동작**: `patch_text`/`replace_text`는 현재 대상 한 곳만 고칠 수 있고 대상 변경은 프롬프트 인젝션 방지를 위해 차단되므로, 대상과 무관하게 쓸 수 있는 `update_greeting`(번호 -1 = `firstMessage`, n = `alternateGreetings[n]`, RisuAI의 `chat.fmIndex`와 같은 규칙)과 `create_greeting`(배열 끝에 추가)을 둡니다. `src/greetings.js`의 `planGreetingContext`가 요청마다 어떤 첫 메시지를 전문으로 보낼지 정하고 그 번호 목록(`greetingsShownFull`)을 제안의 고정 대상에 남기며, 목록에 없는 번호의 전체 덮어쓰기는 어댑터가 거부합니다. `char_alt_greeting` 대상은 번호가 없거나 범위를 벗어나면 1번으로 떨어지지 않고 "항목 미선택"으로 남습니다. 목록이 비어 있을 때 그 대상에 온 `replace_text`만은 덮어쓸 항목이 없어 뜻이 하나뿐이므로 첫 항목 추가로 처리합니다. `create_greeting`은 선택적으로 현재 채팅의 `fmIndex`를 새 번호로 바꾸며, 이 변경은 같은 되돌리기 기록에 붙습니다. 그룹 채팅(`type === 'group'`)은 공통 참조 검증에서 거부합니다.
- **참조 검증(`_findReferenceError`)**: 제안이 이름으로 지정한 인덱스·ID는 미리보기와 적용 양쪽에서 같은 함수로 검사합니다. 존재하지 않으면 다른 항목으로 넘기거나 그대로 저장하지 않고 오류로 끝냅니다. 스키마에 없는 속성은 `findUnknownProposalKeys`로 찾아 카드에 표시합니다.
- **감지 진단**: 감지기는 호스트마다 지원이 다른 `SafeElement` 호출의 오류를 의도적으로 삼키지만, 진단을 켜면 삼킨 오류와 최종 신호를 `ctx.diagnostics`에 남겨 패널에서 볼 수 있습니다.
- **추측하지 않는 대상 판정**:
  - 필드 라벨·placeholder는 전체 일치(`labelIs`)로만 매칭합니다. 부분 일치는 `캐릭터 설명 Prefix`(전역 설정)나 `Additional Description`을 캐릭터 설명으로 오인해 엉뚱한 데이터를 덮어쓰게 만듭니다.
  - 알 수 없는 라벨, 목록 검색창, 매핑이 없는 PocketRisu `data-setting-id` 항목은 편집 가능한 대상이 아닌 `general` / `config(fieldKey 없음)`으로 분류합니다.
  - 로어북 범위(캐릭터/챗)는 항목에서 가장 가까운 조상이 포함하는 활성 탭(`button.bg-selected`, `[role="tab"][aria-selected="true"]`)의 라벨로 결정합니다. 탭 버튼은 목록의 형제 컨테이너 안에 있어 조상의 직계 자식만 봐서는 찾을 수 없습니다.
  - 열려 있는 모듈을 DOM 단서로 특정하지 못했거나(`fallback`) 동점인 모듈이 있으면(`ambiguous`) 미리보기와 적용을 모두 차단하고 모듈 선택기를 안내합니다. 모듈이 하나뿐이면(`single`) 그대로 진행합니다.
- **실제 호스트 DOM 회귀 테스트**: `tools/capture-host-fixtures.cjs`가 실제 호스트 화면의 DOM과 각 입력칸에 바인딩된 값을 기록하고, `tests/host-fixtures.test.mjs`가 그 스냅샷 위에서 감지기를 실행합니다. 기대 대상은 호스트가 바인딩한 값에서 유도되므로 감지 휴리스틱과 독립적입니다.
- **원문 구분자 프로토콜(Raw Delimiter Sections)**: 표준 JSON 외에 `<<<CODE>>>`, `<<<CONTENT>>>`, `<<<BEFORE>>>`/`<<<AFTER>>>`, `<<<IN>>>`/`<<<OUT>>>`, `<<<END>>>` 구분자를 지원해 따옴표·백슬래시가 많은 Lua/정규식/HTML 생성 시 JSON 이스케이프 오류를 방지합니다.
- **본체 프리셋 불변**: 프리셋 적용 모드의 `.risup` / `.risupreset` / `.json` 상태는 `pluginStorage`에 독립 저장되며 RisuAI 본체의 활성 프리셋이나 모듈 활성 상태를 변경하지 않습니다.
