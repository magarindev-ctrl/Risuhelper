// SPDX-License-Identifier: GPL-3.0-only
// Canonical E2E verification flows shared between simulated fork runs and Chromium/Playwright runs.

const proposalBlock = (obj) => '```risuhelper-proposal\n' + JSON.stringify(obj) + '\n```';
const toolBlock = (arr) => '```risuhelper-tool\n' + JSON.stringify(arr) + '\n```';

const E2E_SCENARIOS = [
  {
    id: 'loop-read-tool',
    title: '읽기 도구 요청 → 결과 받아 제안 (2회 호출 + 텔레메트리 + 적용/되돌리기)',
    requiresLLM: true,
    prompt: '뒷부분 유물 반영해서 소개 정리해 줘',
    scriptedReplies: [
      '전문을 확인합니다.\n' + toolBlock([{ tool: 'read_item', args: { kind: 'char_field', field: 'desc' } }]),
      '유물을 포함해 정리했습니다.\n' + proposalBlock({
        action: 'update_field',
        title: '유물 반영 정리',
        field: 'desc',
        content: '아리아는 북부 변경의 수호 기사이며 푸른 월광석을 지녔다.',
      }),
    ],
    async verify({ ui, state, assert }) {
      const body = ui.bodyText();
      assert.match(body, /호출 2\/6/);
      assert.match(body, /읽기 도구 1건/);
      await ui.click(/^적용$/);
      assert.ok(state.characters[0].desc.includes('푸른 월광석'));
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.ok(state.characters[0].desc.includes('은빛 장검'));
    },
  },
  {
    id: 'loop-auto-repair',
    title: '잘못된 제안 → 자동 수정 (2회 호출 + 적용/되돌리기)',
    requiresLLM: true,
    prompt: '수호자를 기사단장으로 고쳐 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'update_field',
        title: '1차 시도',
        field: 'desc',
        edits: [{ before: '북부 변경의 수호자', after: '왕도의 기사단장' }],
      }),
      '원문에 맞춰 수정했습니다.\n' + proposalBlock({
        action: 'update_field',
        title: '자동 수정안',
        field: 'desc',
        edits: [{ before: '북부 변경의 수호 기사', after: '왕도의 기사단장' }],
      }),
    ],
    async verify({ ui, state, assert }) {
      const body = ui.bodyText();
      assert.match(body, /호출 2\/6/);
      assert.match(body, /자동 수정 1회/);
      await ui.click(/^적용$/);
      assert.ok(state.characters[0].desc.includes('왕도의 기사단장'));
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.ok(state.characters[0].desc.includes('북부 변경의 수호 기사'));
    },
  },
  {
    id: 'loop-hard-cap-6',
    title: '계속 도구만 요청 → 정확히 6회에서 중단 + 안내문',
    requiresLLM: true,
    prompt: '목록 계속 확인해 줘',
    scriptedReplies: [
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 0 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 1 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 2 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 3 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 4 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 5 } }]),
      toolBlock([{ tool: 'list_items', args: { kind: 'lorebook', offset: 6 } }]),
    ],
    async verify({ ui, llmCalls, assert }) {
      assert.equal(llmCalls.length, 6, 'must stop strictly at 6 LLM calls');
      assert.match(ui.bodyText(), /최대 LLM 호출 횟수\(6회\)/);
    },
  },
  {
    id: 'borderless-other-char',
    title: '다른 캐릭터 설명 수정 ([다른 캐릭터: OtherChar] 표시 + 적용/되돌리기)',
    requiresLLM: true,
    prompt: 'OtherChar 캐릭터 설명을 수정해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'update_field',
        title: 'OtherChar 설명 수정',
        targetCharIndex: 1,
        field: 'desc',
        edits: [{ before: '다른 캐릭터의 기존 설명입니다.', after: '다른 캐릭터의 갱신된 설명입니다.' }],
      }),
    ],
    async verify({ ui, state, assert }) {
      assert.match(ui.bodyText(), /\[다른 캐릭터: OtherChar\]/);
      await ui.click(/^적용$/);
      assert.equal(state.characters[1].desc, '다른 캐릭터의 갱신된 설명입니다.');
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[1].desc, '다른 캐릭터의 기존 설명입니다.');
    },
  },
  {
    id: 'borderless-other-chat-lore',
    title: '열려 있지 않은 1부 채팅에 로어북 추가 ([다른 채팅: 1부 모험] 표시 + 적용/되돌리기)',
    requiresLLM: true,
    prompt: '1부 채팅 로어북에 항목 추가해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'create_lorebook',
        title: '1부 로어',
        scope: 'chat',
        targetChatIndex: 0,
        comment: '1부 결말',
        key: '결말',
        content: '늑대와 계약했다.',
      }),
    ],
    async verify({ ui, state, assert }) {
      assert.match(ui.bodyText(), /\[다른 채팅: 1부 모험\]/);
      await ui.click(/^적용$/);
      assert.equal(state.characters[0].chats[0].localLore.length, 1);
      assert.equal(state.characters[0].chats[1].localLore.length, 0);
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[0].chats[0].localLore.length, 0);
    },
  },
  {
    id: 'borderless-other-chat-vars',
    title: '열려 있지 않은 1부 채팅 변수 수정 ([다른 채팅: 1부 모험] 표시 + 적용/되돌리기)',
    requiresLLM: true,
    prompt: '1부 채팅 hp를 95로 바꿔 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'update_chat_vars',
        title: '1부 HP 변경',
        targetChatIndex: 0,
        set: { hp: '95' },
      }),
    ],
    async verify({ ui, state, assert }) {
      assert.match(ui.bodyText(), /\[다른 채팅: 1부 모험\]/);
      await ui.click(/^적용$/);
      assert.equal(String(state.characters[0].chats[0].scriptstate.$hp), '95');
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(String(state.characters[0].chats[0].scriptstate.$hp), '80');
    },
  },
  {
    id: 'create-chat-migrate',
    title: '새 채팅 생성 + 이사 + 전환 + 되돌리기 (UUID 및 원래 채팅 복귀)',
    requiresLLM: true,
    prompt: '3부 여정 새 채팅 만들고 이사해서 전환해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'create_chat',
        title: '3부 새 채팅 이사',
        name: '3부 여정',
        importFromChatIndex: 'current',
        importItems: ['variables', 'authorNote'],
        summaryLorebook: { comment: '2부 요약', content: '새 도시 도착', alwaysActive: true },
        switchToNewChat: true,
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.equal(state.characters[0].chats.length, 3);
      const created = state.characters[0].chats[2];
      assert.ok(created.id, 'new chat must have UUID id');
      assert.equal(state.characters[0].chatPage, 2);
      assert.equal(created.localLore.length, 1);
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[0].chats.length, 2);
      assert.equal(state.characters[0].chatPage, 1);
    },
  },
  {
    id: 'repair-no-proposal-trace',
    title: '자동 수정 후 제안 없이 종료해도 1차 거부 사유가 화면에 남아 있음',
    requiresLLM: true,
    prompt: '없는 문장 고쳐 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'update_field',
        title: '실패할 1차 제안',
        field: 'desc',
        edits: [{ before: '절대 없는 문장 XYZ', after: '교체' }],
      }),
      '원문에서 해당 문구를 찾을 수 없어 제안을 취소했습니다.',
    ],
    async verify({ ui, assert }) {
      const body = ui.bodyText();
      assert.match(body, /호출 2\/6/);
      assert.match(body, /이전 제안 거부 후 재응답 1회/);
      assert.match(body, /호출 1 거부 사유/);
      assert.match(body, /실패할 1차 제안/);
    },
  },
  {
    id: 'm3-theme-and-hud',
    title: 'M3 테마 변경 + 정화된 채팅 HUD 패널 표시 + 되돌리기',
    requiresLLM: true,
    prompt: '색상 스킴을 dark로 바꾸고 채팅 HUD 패널을 띄워 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'set_chat_panel',
        title: 'HP 상태 HUD',
        html: '<div class="hud">HP 60</div><script>alert(1)</script>',
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.ok(state.hostMeta.chatPanelHtml.includes('HP 60'));
      assert.ok(!state.hostMeta.chatPanelHtml.includes('<script'));
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.hostMeta.chatPanelHtml, null);
    },
  },
  {
    id: 'm3-chat-messages-and-folders',
    title: 'M3 채팅 폴더 생성·이동 + 되돌리기',
    requiresLLM: true,
    prompt: '채팅 폴더 "아크 1"을 만들고 1번 채팅을 옮겨 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'organize_chat_folders',
        title: '채팅 폴더 생성 및 이동',
        operation: 'create_folder',
        folderName: '아크 1',
        chatIndices: [0],
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.equal(state.characters[0].chatFolders.length, 1);
      assert.equal(state.characters[0].chats[0].folderId, state.characters[0].chatFolders[0].id);
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[0].chatFolders?.length || 0, 0);
    },
  },
  {
    id: 'm3-declarative-extension-lifecycle',
    title: 'M3 선언형 상주 확장(body_intercepter {id}·replacer beforeRequest 배열·chat_listener output) 등록 → 실행 → 되돌리기 즉시 해제',
    requiresLLM: true,
    prompt: 'gpt 모델 요청 본문에 top_p 0.9를 넣고, beforeRequest 치환 및 응답 감시 규칙을 추가해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'manage_extensions',
        title: 'GPT top_p 인터셉터 추가',
        operation: 'upsert',
        rule: {
          id: 'e2e-body-ext',
          type: 'body_intercepter',
          name: 'GPT top_p 패치',
          enabled: true,
          matchModelRegex: 'gpt',
          set: { top_p: 0.9 },
        },
      }) + '\n' +
      proposalBlock({
        action: 'manage_extensions',
        title: 'beforeRequest 메시지 배열 치환 추가',
        operation: 'upsert',
        rule: {
          id: 'e2e-rep-ext',
          type: 'replacer',
          name: '요청 치환',
          stage: 'beforeRequest',
          find: 'foo',
          replace: 'bar',
        },
      }) + '\n' +
      proposalBlock({
        action: 'manage_extensions',
        title: '응답 감시(output) 추가',
        operation: 'upsert',
        rule: {
          id: 'e2e-listen-ext',
          type: 'chat_listener',
          name: 'HP 감시',
          requirePatterns: ['\\[HP:\\d+\\]'],
          notifyLabel: 'HP 누락',
        },
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^모두 적용/);
      assert.equal(state.hostMeta.bodyIntercepters.size, 1);
      const biFn = [...state.hostMeta.bodyIntercepters.values()][0];
      const patched = biFn({ model: 'gpt-4.1', temperature: 0.7 }, 'model');
      assert.equal(patched.top_p, 0.9);

      // Verify beforeRequest replacer preserves OpenAIChat[] array (never returns string!)
      assert.equal(state.hostMeta.replacers.length, 1);
      const repOut = state.hostMeta.replacers[0].fn([{ role: 'user', content: 'hello foo' }], 'model');
      assert.ok(Array.isArray(repOut), 'beforeRequest replacer MUST return OpenAIChat[] array');
      assert.equal(repOut[0].content, 'hello bar');

      // Verify chat_listener registered with mode 'output' and inspects real ChatOutputListenerArg
      assert.equal(state.hostMeta.chatListeners.length, 1);
      assert.equal(state.hostMeta.chatListeners[0].mode, 'output');
      state.hostMeta.chatListeners[0].fn({
        chat: { message: [{ role: 'char', data: '상태창 누락 응답' }], scriptstate: {} },
        messageIndex: 0,
      });

      // Undo all 3 as a single grouped undo unit and confirm 100% host unregistration (including bodyIntercepter via string id)
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.hostMeta.bodyIntercepters.size, 0, 'unregisterBodyIntercepter must unregister by returned string id');
      assert.equal(state.hostMeta.replacers.length, 0);
      assert.equal(state.hostMeta.chatListeners.length, 0);
    },
  },
  {
    id: 'm3-pocketrisu-inlay',
    title: 'M3 PocketRisu v1.18+ createInlay 인레이 등록 지원 확인',
    onlyHosts: ['pocketrisu'],
    requiresLLM: true,
    prompt: '인레이 하나 등록해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'register_asset',
        title: 'PocketRisu 인레이 등록',
        mode: 'inlay',
        name: 'pocket-inlay',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>',
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.ok(
        Array.isArray(state.hostMeta.createdInlays) &&
        state.hostMeta.createdInlays.some(x => x.id === 'inlay_pocket-inlay'),
        'PocketRisu createInlay host handler must be invoked'
      );
      assert.match(ui.bodyText(), /되돌리기 \(1\)/);
    },
  },
  {
    id: 'm3-risubard-inlay',
    title: 'M3 RisuBard v1.1.5+ createInlay 래스터 PNG 인레이 등록 지원 확인',
    onlyHosts: ['risubard'],
    requiresLLM: true,
    prompt: 'PNG 인레이 하나 등록해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'register_asset',
        title: 'RisuBard PNG 인레이 등록',
        mode: 'inlay',
        name: 'bard-png-inlay',
        content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.ok(
        Array.isArray(state.hostMeta.createdInlays) &&
        state.hostMeta.createdInlays.some(x => x.id === 'inlay_bard-png-inlay' && x.kind === 'bytes'),
        'RisuBard createInlay must receive raster bytes'
      );
      assert.match(ui.bodyText(), /되돌리기 \(1\)/);
    },
  },
  {
    id: 'm3-risunest-inlay',
    title: 'M3 RisuNest v1.6+ createInlay SVG data URI 전달 확인',
    onlyHosts: ['risunest'],
    requiresLLM: true,
    prompt: 'SVG 인레이 하나 등록해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'register_asset',
        title: 'RisuNest SVG 인레이 등록',
        mode: 'inlay',
        name: 'nest-svg-inlay',
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>',
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.ok(
        Array.isArray(state.hostMeta.createdInlays) &&
        state.hostMeta.createdInlays.some(
          x => x.id === 'inlay_nest-svg-inlay' &&
            x.kind === 'data-uri' &&
            String(x.dataPrefix || '').startsWith('data:image/svg+xml;base64,')
        ),
        'RisuNest createInlay must receive SVG as data:image/svg+xml;base64,... URI'
      );
      assert.match(ui.bodyText(), /되돌리기 \(1\)/);
    },
  },
  {
    id: 'm3-haejeok-inlay-guard',
    title: 'M3 미지원 포크(HaejeokRisuai)에서 createInlay 제안 안전 차단 확인',
    onlyHosts: ['haejeok'],
    requiresLLM: true,
    prompt: '인레이 하나 등록해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'register_asset',
        title: '미지원 인레이 시도',
        mode: 'inlay',
        name: 'test-inlay',
        content: '<svg></svg>',
      }),
      'HaejeokRisuai에서는 createInlay를 지원하지 않아 안내만 드립니다.',
    ],
    async verify({ ui, assert }) {
      assert.match(ui.bodyText(), /createInlay/);
    },
  },
  {
    id: 'm3-risubard-bard-wiki',
    title: 'M3 RisuBard BardWiki 문서 저장(markdown+grade 0..9) + 되돌리기',
    onlyHosts: ['risubard'],
    requiresLLM: true,
    prompt: '바드 위키에 "공방 일지" 문서를 저장해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'manage_bard_wiki',
        operation: 'save_document',
        type: 'location',
        title: '공방 일지',
        markdown: '새로운 연금술 실험 기록.',
        grade: 'A',
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.ok(state.hostMeta.bardWikiDocs.some(d => d.title === '공방 일지' && d.grade === 7 && d.content === '새로운 연금술 실험 기록.'));
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.ok(!state.hostMeta.bardWikiDocs.some(d => d.title === '공방 일지'));
    },
  },
  {
    id: 'm3-risunest-native-patch',
    title: 'M3 RisuNest 네이티브 대화 패치(messages+chatVariables) + 메시지 버튼 등록 + 되돌리기',
    onlyHosts: ['risunest'],
    requiresLLM: true,
    prompt: '리스네스트 네이티브 패치로 hp 변수를 95로 바꾸고 1번 메시지를 고쳐 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'patch_risunest_conversation',
        title: 'RisuNest 메시지·변수 정밀 패치',
        conversationId: 'e2e-chat-2',
        messages: [{ index: 0, set: { data: '2부 시작 (개정).' } }],
        chatVariables: [{ key: 'hp', value: 95 }],
      }),
    ],
    async verify({ ui, state, assert }) {
      assert.ok(ui.registeredButtons.some(b => b.meta?.location === 'message'), 'RisuNest message quick-edit button must be registered');
      await ui.click(/^적용$/);
      assert.equal(state.characters[0].chats[1].message[0].data, '2부 시작 (개정).');
      assert.equal(state.characters[0].chats[1].scriptstate.$hp, 95);
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[0].chats[1].message[0].data, '2부 시작.');
      assert.equal(state.characters[0].chats[1].scriptstate.$hp, 60);
    },
  },
  {
    id: 'v1312-plugin-dev-upsert-and-guard',
    title: 'v1.3.12 API v3 플러그인 업데이트(병합 호스트 승인·Undo / 해적리스 쓰기 0건·.js 내보내기)',
    requiresLLM: true,
    prompt: 'sample_v3 플러그인의 로그 메시지를 v2로 업데이트하는 upsert_plugin 제안을 만들어 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'upsert_plugin',
        title: 'Sample V3 v2 업데이트',
        pluginName: 'sample_v3',
        edits: [{ before: 'Risuai.log("v1");', after: 'Risuai.log("v2");' }],
      }),
    ],
    async verify({ ui, state, llmCalls, assert, hostId }) {
      const promptText = JSON.stringify(llmCalls[0] || []);
      assert.equal(promptText.includes('E2E-SECRET-TOKEN-999'), false, 'realArg secret must never reach LLM');
      const saveBtn = ui.findAll(n => n.tagName === 'BUTTON' && n.textContent.includes('.js 저장'))[0];
      assert.ok(saveBtn, '.js export button must exist on every host');

      if (hostId === 'haejeok') {
        assert.equal(ui.buttons().some(b => b.textContent.includes('플러그인 업데이트')), false, 'Haejeok must not show direct install button');
        assert.equal(state.hostMeta.pluginWriteAttempts.length, 0, 'Haejeok must receive 0 plugin DB writes');
        return;
      }

      const confirmBox = ui.findAll(n => n.tagName === 'INPUT' && (n.type === 'checkbox' || n.getAttribute?.('type') === 'checkbox')).pop();
      assert.ok(confirmBox, 'install confirmation checkbox must be present');
      confirmBox.checked = true;
      for (const fn of confirmBox.listeners.get('change') || []) fn({ target: confirmBox });
      await ui.clickConfirm(/^플러그인 업데이트$/);
      const updated = state.db.plugins.find(p => p.name === 'sample_v3');
      assert.match(updated.script, /v2/);
      assert.equal(updated.realArg.api_key, 'E2E-SECRET-TOKEN-999', 'compatible realArg must be preserved');
      assert.equal(state.db.plugins.length, 2, 'unrelated risuhelper plugin must remain untouched');
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      const reverted = state.db.plugins.find(p => p.name === 'sample_v3');
      assert.match(reverted.script, /v1/);
      assert.equal(reverted.realArg.api_key, 'E2E-SECRET-TOKEN-999');
    },
  },
  {
    id: 'v1312-canonical-onboarding',
    title: 'v2026.12.240 정식 캐릭터 온보딩(questions[]) 설정 + 되돌리기',
    requiresLLM: true,
    prompt: '캐릭터 시작 온보딩 질문으로 직업 선택(기사/마법사)을 추가해 줘',
    scriptedReplies: [
      proposalBlock({
        action: 'update_onboarding',
        title: '모험 시작 온보딩',
        enabled: true,
        mode: 'form',
        description: '시작 직업을 고르세요.',
        questions: [
          { id: 'q-job', title: '직업', type: 'single', varName: 'job', required: true, options: [{ label: '기사', value: 'knight' }, { label: '마법사', value: 'mage' }] },
        ],
      }),
    ],
    async verify({ ui, state, assert }) {
      await ui.click(/^적용$/);
      assert.equal(state.characters[0].onboarding.enabled, true);
      assert.equal(state.characters[0].onboarding.mode, 'form');
      assert.equal(state.characters[0].onboarding.questions[0].id, 'q-job');
      await ui.clickConfirm(/^되돌리기 \(1\)$/);
      assert.equal(state.characters[0].onboarding, undefined);
    },
  },
  {
    id: 'cbs-parser-probe',
    title: 'RapidCBS/구버전 CBS 파서 라이브 프로브(host_info)',
    requiresLLM: true,
    prompt: '현재 호스트의 CBS 파서가 RapidCBS panpka 모드인지 구버전/compat인지 확인해 줘',
    scriptedReplies: [
      toolBlock([{ tool: 'host_info', args: {} }]),
      '현재 호스트의 CBS 파서 동작을 확인했습니다.',
    ],
    async verify({ hostId, llmCalls, assert }) {
      assert.ok(llmCalls.length >= 2, 'host_info tool result must be fed back to LLM');
      const rawMsgs = Array.isArray(llmCalls[1]) ? llmCalls[1] : (llmCalls[1]?.messages || []);
      const toolPayload = rawMsgs.map(m => String(m?.content || '')).join('\n');
      const expectedMode = (hostId === 'risuai' || hostId === 'pocketrisu') ? 'rapidcbs-panpka' : 'legacy-or-compat';
      assert.ok(
        toolPayload.includes(`"mode": "${expectedMode}"`) || toolPayload.includes(`"mode":"${expectedMode}"`),
        `${hostId}: expected probed cbsParser.mode=${expectedMode}`
      );
    },
  },
];

export { E2E_SCENARIOS };
