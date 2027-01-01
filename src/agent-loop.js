// SPDX-License-Identifier: GPL-3.0-only
// Bounded 6-stage LLM orchestrator (default 6 calls) + 1-click continuation,
// auto-skill schema attachment on tool outputs, optional 2-Tier submodel discovery routing,
// and dynamic 3-stage planned pipeline handoff for RisuHelper 1.3.3+.
// All automatic steps are 100% Read-Only; writes happen ONLY when the user clicks "적용".

import {
  DEFAULT_MAX_REQUEST_CHARS,
} from './version.js';
import {
  callRisuModel,
  parseAssistantReply,
  buildToolResultsFollowUpMessage,
  buildAutoRepairFollowUpMessage,
  enforceRequestCharBudget,
  reconcileTrackingStateForMessages,
} from './llm.js';
import {
  executeReadToolBatch,
  describeToolCall,
  inferSkillsFromToolBatch,
  inferReadToolBindingChecks,
  selectReadModuleBinding,
  createReadTrackingState,
  applyReadBatchToTrackingState,
} from './read-tools.js';
import {
  getOwnerSkillForAction,
  loadSkillPack,
  formatCompactSkillAttachment,
} from './skills.js';
import {
  runStagedPipeline,
  inferPlanBindingScope,
  inferPlanBindingChecks,
} from './staged-pipeline.js';

const DEFAULT_AGENT_CALLS = 6;
const MAX_AGENT_CALLS = 6;

function normalizeMaxCalls(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_AGENT_CALLS;
  return Math.max(1, Math.min(MAX_AGENT_CALLS, Math.round(n)));
}

function measureMessagesChars(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += String(m?.content ?? '').length;
  }
  return total;
}

function inferPinnedTargetBindingScope(pinnedCtx) {
  const binding = pinnedCtx?.requestBinding;
  if (!binding) return 'none';
  if (binding.crossCharacter || (Number.isInteger(pinnedCtx?.targetCharIndex) && pinnedCtx.targetCharIndex >= 0)) {
    return 'none';
  }
  const kind = String(pinnedCtx?.targetKind || '');
  if (kind === 'config' || kind === 'persona' || kind === 'plugin_v3' || kind === 'general' || !kind) return 'none';
  if (kind.startsWith('module_')) {
    const ctxModIdx = Number.isInteger(pinnedCtx?.moduleIndex) && pinnedCtx.moduleIndex >= 0
      ? pinnedCtx.moduleIndex
      : null;
    return selectReadModuleBinding(null, binding, ctxModIdx) ? 'module' : 'none';
  }
  if (kind === 'chat_note' || kind === 'chat_input' || kind === 'chat_message' || kind === 'chat_lorebook') {
    return (binding.crossChat || (Number.isInteger(pinnedCtx?.targetChatIndex) && pinnedCtx.targetChatIndex >= 0))
      ? 'character'
      : 'chat';
  }
  return 'character';
}

async function assertInFlightBinding(adapter, pinnedCtx, scopeOrChecks, actionVerb, options = {}) {
  const binding = pinnedCtx?.requestBinding || null;
  if (!binding || typeof adapter?.validateRequestBinding !== 'function') return;
  const checks = Array.isArray(scopeOrChecks)
    ? scopeOrChecks
    : (scopeOrChecks && scopeOrChecks !== 'none'
        ? [{ scope: scopeOrChecks, ...(Number.isInteger(options?.moduleIndex) ? { moduleIndex: options.moduleIndex } : {}) }]
        : []);
  for (const item of checks) {
    if (!item || !item.scope || item.scope === 'none') continue;
    const opts = Number.isInteger(item.moduleIndex) && item.moduleIndex >= 0
      ? { moduleIndex: item.moduleIndex }
      : {};
    const check = await adapter.validateRequestBinding(binding, item.scope, actionVerb, opts);
    if (!check?.ok) {
      /** @type {CodedError} */
      const err = new Error(check?.error || `요청 처리 중 대상이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
      err.code = check?.code || 'TARGET_CHANGED';
      throw err;
    }
  }
}

function throwIfCancelled(job) {
  if (job?.cancelled) {
    throw new Error(job.cancelReason || '사용자가 요청을 중단했습니다.');
  }
}

function extractReadExcerptFromBatch(batch) {
  for (const run of batch?.runs || []) {
    if (!run?.ok || run.tool !== 'read_item' || !run.result) continue;
    for (const key of ['content', 'code', 'out', 'prompt', 'personaPrompt']) {
      if (typeof run.result[key] === 'string' && run.result[key].trim()) {
        return run.result[key];
      }
    }
  }
  return '';
}

function buildAutoSkillAttachment(batch, adapter, knownSkillIds, loadedSkillIds, autoAttachedSkillIds) {
  const capabilities = adapter?.getCapabilities ? adapter.getCapabilities() : null;
  const inferred = inferSkillsFromToolBatch(batch, capabilities)
    .filter(id => id && !knownSkillIds.has(id));
  if (inferred.length === 0) return { attachedIds: [], text: '' };
  const attached = formatCompactSkillAttachment(inferred, capabilities, {
    maxSkills: 2,
    maxChars: 2800,
  });
  for (const id of attached.attachedIds) {
    knownSkillIds.add(id);
    loadedSkillIds.add(id);
    autoAttachedSkillIds.add(id);
  }
  return attached;
}

function collectMissingRepairSkillHint(adapter, failedProposals, parseErrors, knownSkillIds, loadedSkillIds) {
  const missingSkillIds = [];
  const seenActionSkills = new Set();
  const collectActionSkill = (act) => {
    const sid = getOwnerSkillForAction(act);
    if (!sid || sid === 'core_text' || seenActionSkills.has(sid) || knownSkillIds.has(sid)) return;
    seenActionSkills.add(sid);
    missingSkillIds.push(sid);
  };
  for (const item of failedProposals || []) {
    if (item?.proposal?.action) collectActionSkill(item.proposal.action);
  }
  for (const err of parseErrors || []) {
    const raw = String(err?.raw || err?.error || '');
    for (const m of raw.matchAll(/"action"\s*:\s*"([a-z_]+)"/g)) {
      collectActionSkill(m[1]);
    }
  }
  if (missingSkillIds.length === 0) return '';
  const caps = adapter?.getCapabilities ? adapter.getCapabilities() : null;
  const pack = loadSkillPack(missingSkillIds.slice(0, 2), caps);
  if (pack.ok && pack.text) {
    for (const sid of pack.loaded) {
      knownSkillIds.add(sid);
      loadedSkillIds.add(sid);
    }
    return pack.text;
  }
  return '';
}

function formatRepairReasons({
  proposalErrors = [],
  planErrors = [],
  toolErrors = [],
  failedProposals = [],
} = {}) {
  return [
    ...(proposalErrors || []).map(e => `파싱 실패: ${e?.error || String(e)}`),
    ...(planErrors || []).map(e => `계획 블록 오류: ${e?.error || String(e)}`),
    ...(toolErrors || []).map(e => `도구 오류: ${e?.error || String(e)}`),
    ...(failedProposals || []).map(item => {
      const act = item?.proposal?.action || 'unknown';
      const ttl = item?.proposal?.title ? ` (${item.proposal.title})` : '';
      return `${act}${ttl}: ${item?.preview?.error || '미리보기 실패'}`;
    }),
  ];
}

function buildFailedParseBlockSignature(parsed) {
  if (!parsed || (parsed.proposals || []).length > 0) return null;
  const entries = [
    ...(parsed.errors || []).map(e => ['proposal', String(e?.raw ?? '').trim(), String(e?.error ?? '')]),
    ...(parsed.planErrors || []).map(e => ['plan', String(e?.raw ?? '').trim(), String(e?.error ?? '')]),
    ...(parsed.toolErrors || []).map(e => ['tool', String(e?.raw ?? '').trim(), String(e?.error ?? '')]),
  ];
  if (entries.length === 0 || entries.every(([, raw]) => !raw)) return null;
  return JSON.stringify(entries);
}

/**
 * Runs a single user request through a strictly bounded 1..6 call LLM loop (default 3), with:
 * - Automatic Read-Only tool execution + compact domain skill schema attachment
 * - Optional 2-Tier submodel discovery -> main model final synthesis (with auto-fallback)
 * - Optional handoff to the dynamic 3-stage planned pipeline (`risuhelper-plan`)
 * - Continuation snapshot when call cap is hit with pending tools or unresolved repair
 * @param {Record<string, any>} params
 */
async function runAgentLoop({
  api,
  adapter,
  initialMessages,
  callModel = callRisuModel,
  modelOptions = {},
  discoveryModelOptions = null,
  job = null,
  pinnedCtx = null,
  currentSourceExcerpt = '',
  unlockEvidence = null,
  initialReadLorePins = null,
  initialReadItemPins = null,
  maxCalls = DEFAULT_AGENT_CALLS,
  maxRequestChars = DEFAULT_MAX_REQUEST_CHARS,
  initialLoadedSkillIds = [],
  enablePipeline = true,
  pipelineLimits = {},
  confirmLargePlan = true,
  onConfirmPlan = null,
  toolContext = {},
  onProgress = null,
  _resumeMeta = null,
}) {
  const budget = normalizeMaxCalls(maxCalls);
  const callOffset = Math.max(0, Number(_resumeMeta?.callOffset) || 0);
  const displayMaxCalls = Math.max(callOffset + budget, Number(_resumeMeta?.displayMaxCalls) || (callOffset + budget));

  let currentMessages = Array.isArray(initialMessages) ? initialMessages.map(m => ({ ...m })) : [];
  const livePinnedCtx = pinnedCtx ? JSON.parse(JSON.stringify(pinnedCtx)) : {};
  const initialSkillSet = new Set(Array.isArray(initialLoadedSkillIds) ? initialLoadedSkillIds : []);
  const loadedSkillIds = new Set(Array.isArray(_resumeMeta?.loadedSkillIds) ? _resumeMeta.loadedSkillIds : []);
  const knownSkillIds = new Set([...initialSkillSet, ...loadedSkillIds]);
  const autoAttachedSkillIds = new Set(Array.isArray(_resumeMeta?.autoAttachedSkillIds) ? _resumeMeta.autoAttachedSkillIds : []);
  const tracking = createReadTrackingState({
    pinnedCtx: livePinnedCtx,
    unlockEvidence,
    readLorePins: _resumeMeta?.readLorePins || initialReadLorePins,
    readItemPins: _resumeMeta?.readItemPins || initialReadItemPins,
    loadedSkillIds: [...loadedSkillIds],
  });

  let totalPromptChars = Number(_resumeMeta?.totalPromptChars) || 0;
  let attemptsUsed = Number(_resumeMeta?.attemptsUsed) || callOffset;
  let budgetTrimmedNotes = Array.isArray(_resumeMeta?.budgetTrimmedNotes) ? [..._resumeMeta.budgetTrimmedNotes] : [];
  const steps = Array.isArray(_resumeMeta?.steps) ? [..._resumeMeta.steps] : [];
  const toolRuns = Array.isArray(_resumeMeta?.toolRuns) ? [..._resumeMeta.toolRuns] : [];
  const repairHistory = Array.isArray(_resumeMeta?.repairHistory) ? [..._resumeMeta.repairHistory] : [];
  let repairedCount = Number(_resumeMeta?.repairedCount) || 0;
  let lastRepairKind = _resumeMeta?.lastRepairKind || 'proposal';
  let prevToolSig = _resumeMeta?.prevToolSig ?? null;
  let prevFailedRawReply = _resumeMeta?.prevFailedRawReply ?? null;
  let prevFailedBlockSig = _resumeMeta?.prevFailedBlockSig ?? null;
  let lastSourceExcerpt = String(currentSourceExcerpt || '');
  let nextPhase = _resumeMeta?.initialPhase || 'initial';
  const loopToolContext = {
    ...(toolContext || {}),
    requestBinding: livePinnedCtx?.requestBinding || toolContext?.requestBinding || null,
    _readCache: toolContext?._readCache instanceof Map ? toolContext._readCache : new Map(),
  };

  // Optional 2-Tier routing: run intermediate discovery turns on discoveryModelOptions (e.g. submodel)
  // and synthesize final answer/proposals on main modelOptions, with automatic fallback on error.
  const mainMode = String(modelOptions?.mode || 'model');
  const rawDiscoveryMode = discoveryModelOptions?.mode ? String(discoveryModelOptions.mode) : '';
  const discoveryMode = rawDiscoveryMode && rawDiscoveryMode !== 'same' && rawDiscoveryMode !== mainMode
    ? rawDiscoveryMode
    : '';
  const twoTierActive = Boolean(discoveryMode && displayMaxCalls > 1);
  let twoTierFallbackReason = String(_resumeMeta?.twoTierFallbackReason || '');
  let discoveryCallsUsed = Number(_resumeMeta?.discoveryCallsUsed) || 0;

  // Ensure job.stop cancels both in-flight LLM streams and inter-call tool/preview phases.
  const hasManagedStop = Boolean(job && Object.prototype.hasOwnProperty.call(job, '_activeStop'));
  const origJobStop = job && !hasManagedStop ? job.stop : null;

  const buildTwoTierSummary = () => (
    twoTierActive
      ? {
          discoveryMode,
          finalMode: mainMode,
          discoveryCallsUsed,
          fallbackReason: twoTierFallbackReason || null,
        }
      : null
  );

  try {
  for (let localCall = 1; localCall <= budget; localCall++) {
    const displayCall = callOffset + localCall;
    throwIfCancelled(job);

    const budgeted = enforceRequestCharBudget(currentMessages, maxRequestChars);
    currentMessages = budgeted.messages;
    if (budgeted.trimmed) {
      budgetTrimmedNotes = budgeted.trimmedNotes;
    }
    if ((budgeted.trimmed || (localCall === 1 && (unlockEvidence || tracking.readLorePins.length > 0))) && livePinnedCtx) {
      reconcileTrackingStateForMessages(tracking, livePinnedCtx, currentMessages, {
        activeSnapshotText: typeof currentSourceExcerpt === 'string' ? currentSourceExcerpt : '',
        mutateTracking: true,
      });
    }

    const promptChars = measureMessagesChars(currentMessages);
    totalPromptChars += promptChars;

    let useDiscoveryThisCall = Boolean(
      twoTierActive &&
      !twoTierFallbackReason &&
      localCall < budget &&
      nextPhase !== 'repair' &&
      nextPhase !== 'synthesize'
    );
    let activeModelOptions = useDiscoveryThisCall
      ? { ...modelOptions, ...discoveryModelOptions, mode: discoveryMode }
      : modelOptions;
    let activeMode = String(activeModelOptions?.mode || mainMode);

    const tierTag = useDiscoveryThisCall
      ? ` · 보조 모델 탐색(${discoveryMode})`
      : (twoTierActive && nextPhase === 'synthesize')
        ? ' · 메인 모델 최종 작성'
        : '';

    const llmStageLabel = displayMaxCalls <= 1
      ? '응답 생성 중...'
      : nextPhase === 'analyze'
        ? `${displayCall}/${displayMaxCalls} · 조회한 데이터 분석 중...${tierTag}`
        : nextPhase === 'repair'
          ? `${displayCall}/${displayMaxCalls} · ${lastRepairKind === 'tool' ? '도구 호출 오류' : '제안 오류'} 자동 수정 중...`
          : nextPhase === 'synthesize'
            ? `${displayCall}/${displayMaxCalls} · 메인 모델로 최종 답변·제안 작성 중...`
            : `${displayCall}/${displayMaxCalls} · 요청 분석 및 응답 생성 중...${tierTag}`;

    onProgress?.({
      call: displayCall,
      maxCalls: displayMaxCalls,
      stage: 'llm',
      phase: nextPhase,
      modelMode: activeMode,
      promptChars,
      label: llmStageLabel,
    });

    const invokeModelWithJob = async (opts) => {
      const callJob = {
        cancelled: Boolean(job?.cancelled),
        onChunk: typeof job?.onChunk === 'function'
          ? (partial) => {
              if (!job?.cancelled) {
                job.onChunk(partial, {
                  call: displayCall,
                  maxCalls: displayMaxCalls,
                  phase: nextPhase,
                  modelMode: opts?.mode || mainMode,
                });
              }
            }
          : null,
        stop: null,
      };

      const forwardStop = (reason = '사용자가 요청을 중단했습니다.') => {
        if (job) {
          job.cancelled = true;
          job.cancelReason = reason;
        }
        callJob.cancelled = true;
        if (typeof callJob.stop === 'function') callJob.stop(reason);
      };

      if (job) {
        if (hasManagedStop) {
          job._activeStop = forwardStop;
        } else {
          job.stop = forwardStop;
        }
      }

      try {
        attemptsUsed++;
        return await callModel(api, currentMessages, opts, callJob);
      } finally {
        if (job) {
          if (hasManagedStop) {
            job._activeStop = null;
          } else if (origJobStop !== undefined) {
            job.stop = origJobStop;
          }
        }
      }
    };

    let rawReply;
    try {
      rawReply = await invokeModelWithJob(activeModelOptions);
      if (useDiscoveryThisCall) discoveryCallsUsed++;
    } catch (err) {
      if (useDiscoveryThisCall && !job?.cancelled) {
        // Automatic fallback to main model when submodel/otherAx is unconfigured or fails
        twoTierFallbackReason = err?.message || '보조 모델 호출 실패';
        useDiscoveryThisCall = false;
        activeModelOptions = modelOptions;
        activeMode = mainMode;
        onProgress?.({
          call: displayCall,
          maxCalls: displayMaxCalls,
          stage: 'llm',
          phase: nextPhase,
          modelMode: mainMode,
          promptChars,
          label: `${displayCall}/${displayMaxCalls} · 보조 모델 폴백 → 메인 모델 호출 중...`,
        });
        rawReply = await invokeModelWithJob(modelOptions);
      } else {
        throw err;
      }
    }

    throwIfCancelled(job);

    const parsed = parseAssistantReply(rawReply);

    // Branch P: Dynamic 3-Stage Planned Pipeline (`risuhelper-plan`)
    if (enablePipeline && displayMaxCalls > 1 && parsed.plan) {
      const pinnedScope = inferPinnedTargetBindingScope(livePinnedCtx);
      const { checks: planChecks, hasPlanSpecificRequirements } = inferPlanBindingChecks(parsed.plan, livePinnedCtx);
      const combinedChecks = [...planChecks];
      if (pinnedScope !== 'none' && !hasPlanSpecificRequirements) {
        const alreadyCovered = combinedChecks.some(c =>
          (pinnedScope === 'module' && c.scope === 'module') ||
          c.scope === pinnedScope ||
          (pinnedScope === 'character' && c.scope === 'chat')
        );
        if (!alreadyCovered) {
          const pinnedModIdx = pinnedScope === 'module' && Number.isInteger(livePinnedCtx?.moduleIndex) && livePinnedCtx.moduleIndex >= 0
            ? livePinnedCtx.moduleIndex
            : null;
          combinedChecks.push({
            scope: pinnedScope,
            ...(pinnedModIdx !== null ? { moduleIndex: pinnedModIdx } : {}),
          });
        }
      }
      await assertInFlightBinding(adapter, livePinnedCtx, combinedChecks, '다단계 계획 실행');
      const pipeRes = await runStagedPipeline({
        api,
        adapter,
        plan: parsed.plan,
        step1CallCount: displayCall,
        step1PromptChars: totalPromptChars,
        callModel,
        modelOptions,
        job,
        pinnedCtx: livePinnedCtx,
        toolContext,
        initialUnlockEvidence: tracking.unlockEvidence,
        initialReadLorePins: tracking.readLorePins,
        initialReadItemPins: tracking.readItemPins,
        activeSnapshotText: typeof currentSourceExcerpt === 'string' ? currentSourceExcerpt : '',
        maxRequestChars,
        pipelineLimits,
        confirmLargePlan,
        onConfirmPlan,
        onProgress,
      });
      // Prepend any pre-plan steps/tools (e.g. if Call 1 ran search_workspace and Call 2 emitted plan)
      pipeRes.steps = [...steps, ...pipeRes.steps];
      pipeRes.toolRuns = [...toolRuns, ...pipeRes.toolRuns];
      pipeRes.attemptsUsed = Math.max(
        Number(pipeRes.callsUsed) || displayCall,
        attemptsUsed + Math.max(0, (Number(pipeRes.callsUsed) || displayCall) - displayCall)
      );
      pipeRes.loadedSkillIds = [...new Set([...loadedSkillIds, ...(pipeRes.loadedSkillIds || [])])];
      pipeRes.autoAttachedSkillIds = [...autoAttachedSkillIds];
      pipeRes.budgetTrimmedNotes = budgetTrimmedNotes;
      pipeRes.twoTier = buildTwoTierSummary();
      pipeRes.canContinue = false;
      pipeRes.continueReason = null;
      pipeRes.continuation = null;
      return pipeRes;
    }

    // Branch A: Read-Only tool calls (only allowed while local budget remains)
    if (parsed.toolCalls.length > 0 && localCall < budget) {
      const toolSig = JSON.stringify(parsed.toolCalls);
      if (toolSig === prevToolSig) {
        steps.push({ call: displayCall, phase: 'tools_duplicate', modelMode: activeMode, promptChars, toolCount: 0, tools: [] });
        currentMessages.push({ role: 'assistant', content: rawReply });
        currentMessages.push({
          role: 'user',
          content: `[호출 ${displayCall + 1}/${displayMaxCalls}] 직전과 동일한 읽기 도구를 다시 요청했습니다. 이미 전달된 결과를 바탕으로 추가 도구 호출 없이 최종 답변 또는 \`\`\`risuhelper-proposal 블록을 작성하세요.`,
        });
        nextPhase = twoTierActive && !twoTierFallbackReason ? 'synthesize' : 'analyze';
        continue;
      }
      prevToolSig = toolSig;

      const toolLabels = parsed.toolCalls.map(describeToolCall);
      const summaryLabel = toolLabels.slice(0, 2).join(' · ') + (toolLabels.length > 2 ? ` 외 ${toolLabels.length - 2}건` : '');
      onProgress?.({
        call: displayCall,
        maxCalls: displayMaxCalls,
        nextCall: displayCall + 1,
        stage: 'tools',
        tools: toolLabels,
        label: `${displayCall + 1}/${displayMaxCalls} · ${summaryLabel} 조회 중...`,
      });

      await assertInFlightBinding(
        adapter,
        livePinnedCtx,
        inferReadToolBindingChecks(parsed.toolCalls, livePinnedCtx?.requestBinding),
        '읽기 도구 조회'
      );
      const batch = await executeReadToolBatch(adapter, parsed.toolCalls, {
        ...loopToolContext,
        readItemPins: tracking.readItemPins,
        readLorePins: tracking.readLorePins,
      });
      throwIfCancelled(job);

      for (const id of batch.loadedSkillIds || []) {
        knownSkillIds.add(id);
        loadedSkillIds.add(id);
      }
      applyReadBatchToTrackingState(tracking, batch, livePinnedCtx);

      const freshExcerpt = extractReadExcerptFromBatch(batch);
      if (freshExcerpt) lastSourceExcerpt = freshExcerpt;

      // Auto-attach compact domain skill schemas inferred from tool outputs (eliminates wasted load_skill hop)
      const autoSkill = buildAutoSkillAttachment(batch, adapter, knownSkillIds, loadedSkillIds, autoAttachedSkillIds);

      for (const run of batch.runs || []) {
        toolRuns.push({
          call: displayCall,
          tool: run.tool,
          label: run.label,
          ok: Boolean(run.ok),
          error: run.ok ? '' : String(run.result?.error || ''),
        });
      }
      steps.push({
        call: displayCall,
        phase: 'tools',
        modelMode: activeMode,
        promptChars,
        toolCount: batch.runs.length,
        tools: toolLabels,
        ...(autoSkill.attachedIds.length > 0 ? { autoAttachedSkills: autoSkill.attachedIds } : {}),
      });

      currentMessages.push({ role: 'assistant', content: rawReply });
      currentMessages.push({
        role: 'user',
        content: buildToolResultsFollowUpMessage(batch, {
          callNumber: displayCall + 1,
          maxCalls: displayMaxCalls,
          toolErrors: parsed.toolErrors,
          autoSkillText: autoSkill.text,
        }),
      });
      prevFailedRawReply = null;
      prevFailedBlockSig = null;
      nextPhase = 'analyze';
      continue;
    }

    // Branch T: 2-Tier handoff — whenever the discovery model stops requesting tools,
    // escalate cleanly to the main model so EVERY final answer & proposal is authored by main model.
    if (
      useDiscoveryThisCall &&
      parsed.toolCalls.length === 0 &&
      localCall < budget
    ) {
      steps.push({
        call: displayCall,
        phase: 'two_tier_handoff',
        modelMode: activeMode,
        promptChars,
      });
      nextPhase = 'synthesize';
      continue;
    }

    // Dry-run preview every parsed proposal (strictly Read-Only)
    const previewedProposals = [];
    const reqBinding = livePinnedCtx?.requestBinding || null;
    const previewOpts = {
      ...(reqBinding ? { requestBinding: reqBinding } : {}),
      ...(tracking.readLorePins.length > 0 ? { readLorePins: tracking.readLorePins } : {}),
      ...(tracking.readItemPins.length > 0 ? { readItemPins: tracking.readItemPins } : {}),
    };
    for (const prop of parsed.proposals) {
      throwIfCancelled(job);
      const preview = await adapter.previewProposal(prop, livePinnedCtx, previewOpts);
      previewedProposals.push({
        proposal: prop,
        preview,
        readLorePins: [...tracking.readLorePins],
        readItemPins: [...tracking.readItemPins],
      });
    }

    const failedProposals = previewedProposals.filter(item => !item.preview?.ok);
    const repairableFailedProposals = failedProposals.filter(item => item.preview?.code !== 'TARGET_CHANGED');
    const hasParseErrors = parsed.errors.length > 0 || (parsed.planErrors?.length > 0 && parsed.proposals.length === 0);
    const hasPreviewFailures = repairableFailedProposals.length > 0;
    const hasBlockingToolErrors = parsed.toolErrors.length > 0 && parsed.toolCalls.length === 0 && parsed.proposals.length === 0;
    const needsRepair = hasParseErrors || hasPreviewFailures || hasBlockingToolErrors;

    const hasPendingTools = localCall === budget && parsed.toolCalls.length > 0;
    const currentTrimmedReply = String(rawReply || '').trim();
    const currentFailedBlockSig = buildFailedParseBlockSignature(parsed);
    const isRepeatedRawReply = prevFailedRawReply !== null && currentTrimmedReply === prevFailedRawReply.trim();
    const isRepeatedFailedBlock = Boolean(
      currentFailedBlockSig &&
      prevFailedBlockSig &&
      currentFailedBlockSig === prevFailedBlockSig
    );
    const isNoProgress = Boolean(needsRepair && !hasPendingTools && (isRepeatedRawReply || isRepeatedFailedBlock));

    // Zero-progress guard (applies before both auto-repair and continuation cap):
    // stop immediately when the model repeats the exact same failing reply or exact same failing parse block.
    if (isNoProgress) {
      steps.push({
        call: displayCall,
        phase: 'final_no_progress',
        modelMode: activeMode,
        promptChars,
        proposalCount: previewedProposals.length,
        failedCount: failedProposals.length,
      });
      return {
        rawReply,
        parsed,
        previewedProposals,
        pinnedCtx: livePinnedCtx,
        callsUsed: displayCall,
        attemptsUsed,
        maxCalls: displayMaxCalls,
        totalPromptChars,
        budgetTrimmedNotes,
        steps,
        toolRuns,
        repairedCount,
        repairHistory,
        loadedSkillIds: [...loadedSkillIds],
        autoAttachedSkillIds: [...autoAttachedSkillIds],
        fieldsShownFull: [...tracking.fieldsShownFull],
        greetingsShownFull: [...tracking.greetingsShownFull],
        itemsShownFull: [...tracking.itemsShownFull],
        readLorePins: [...tracking.readLorePins],
        readItemPins: [...tracking.readItemPins],
        twoTier: buildTwoTierSummary(),
        canContinue: false,
        continueReason: null,
        continuation: null,
      };
    }

    // Branch B: Auto-repair parse / validation / preview failures while local budget remains
    if (needsRepair && localCall < budget) {
      prevFailedRawReply = String(rawReply || '');
      prevFailedBlockSig = currentFailedBlockSig;
      repairedCount++;
      const isToolOnlyRepair =
        parsed.toolErrors.length > 0 &&
        parsed.errors.length === 0 &&
        (parsed.planErrors || []).length === 0 &&
        repairableFailedProposals.length === 0;
      lastRepairKind = isToolOnlyRepair ? 'tool' : 'proposal';
      const repairReasons = formatRepairReasons({
        proposalErrors: parsed.errors,
        planErrors: parsed.planErrors,
        toolErrors: parsed.toolErrors,
        failedProposals: repairableFailedProposals,
      });
      repairHistory.push({ call: displayCall, kind: lastRepairKind, reasons: repairReasons });
      steps.push({
        call: displayCall,
        phase: 'repair',
        modelMode: activeMode,
        promptChars,
        errorCount: repairReasons.length,
        reasons: repairReasons,
      });

      onProgress?.({
        call: displayCall,
        maxCalls: displayMaxCalls,
        nextCall: displayCall + 1,
        stage: 'repair',
        label: `${displayCall + 1}/${displayMaxCalls} · ${isToolOnlyRepair ? '도구 호출 오류' : '제안 오류'} 자동 수정 중...`,
      });

      const skillHintText = collectMissingRepairSkillHint(adapter, repairableFailedProposals, parsed.errors, knownSkillIds, loadedSkillIds);

      currentMessages.push({ role: 'assistant', content: rawReply });
      currentMessages.push({
        role: 'user',
        content: buildAutoRepairFollowUpMessage({
          parseErrors: [...parsed.errors, ...(parsed.planErrors || []), ...parsed.toolErrors],
          proposalErrors: parsed.errors,
          planErrors: parsed.planErrors || [],
          toolErrors: parsed.toolErrors || [],
          failedProposals: repairableFailedProposals,
          currentSourceExcerpt: lastSourceExcerpt,
          skillHintText,
          callNumber: displayCall + 1,
          maxCalls: displayMaxCalls,
        }),
      });
      nextPhase = 'repair';
      continue;
    }

    // Branch C: Final result (budget completed or all checks passed)
    const hasUnresolvedRepair = localCall === budget && !hasPendingTools && needsRepair;
    const canContinue = Boolean(hasPendingTools || hasUnresolvedRepair);
    const continueReason = hasPendingTools ? 'pending_tools' : hasUnresolvedRepair ? 'needs_repair' : null;

    if (hasPendingTools && parsed.proposals.length === 0 && !parsed.prose) {
      parsed.prose = `최대 LLM 호출 횟수(${displayMaxCalls}회)에 도달해 추가 읽기 도구를 실행하지 않고 종료했습니다. 아래 "🔍 이어서 더 찾기" 버튼으로 탐색을 이어가거나 대상을 직접 지정해 주세요.`;
    }

    steps.push({
      call: displayCall,
      phase: 'final',
      modelMode: activeMode,
      promptChars,
      proposalCount: previewedProposals.length,
      failedCount: failedProposals.length,
    });

    const continuation = canContinue
      ? {
          reason: continueReason,
          messages: currentMessages.map(m => ({ ...m })),
          lastRawReply: rawReply,
          pendingToolCalls: hasPendingTools ? parsed.toolCalls : [],
          pendingToolErrors: Array.isArray(parsed.toolErrors) ? parsed.toolErrors : [],
          pendingRepair: hasUnresolvedRepair
            ? {
                parseErrors: [...parsed.errors, ...(parsed.planErrors || []), ...parsed.toolErrors],
                proposalErrors: [...parsed.errors],
                planErrors: [...(parsed.planErrors || [])],
                toolErrors: [...parsed.toolErrors],
                failedProposals: repairableFailedProposals,
              }
            : null,
          pinnedCtx: JSON.parse(JSON.stringify(livePinnedCtx)),
          initialLoadedSkillIds: [...initialSkillSet],
          loadedSkillIds: [...loadedSkillIds],
          autoAttachedSkillIds: [...autoAttachedSkillIds],
          fieldsShownFull: [...tracking.fieldsShownFull],
          greetingsShownFull: [...tracking.greetingsShownFull],
          itemsShownFull: [...tracking.itemsShownFull],
          unlockEvidence: tracking.unlockEvidence,
          readLorePins: [...tracking.readLorePins],
          readItemPins: [...tracking.readItemPins],
          lastSourceExcerpt,
          callsUsed: displayCall,
          attemptsUsed,
          maxCalls: displayMaxCalls,
          totalPromptChars,
          budgetTrimmedNotes: [...budgetTrimmedNotes],
          steps: [...steps],
          toolRuns: [...toolRuns],
          repairedCount,
          repairHistory: [...repairHistory],
          prevToolSig,
          prevFailedRawReply: hasUnresolvedRepair ? String(rawReply || '') : null,
          prevFailedBlockSig: hasUnresolvedRepair ? currentFailedBlockSig : null,
          twoTierFallbackReason,
          discoveryCallsUsed,
        }
      : null;

    return {
      rawReply,
      parsed,
      previewedProposals,
      pinnedCtx: livePinnedCtx,
      callsUsed: displayCall,
      attemptsUsed,
      maxCalls: displayMaxCalls,
      totalPromptChars,
      budgetTrimmedNotes,
      steps,
      toolRuns,
      repairedCount,
      repairHistory,
      loadedSkillIds: [...loadedSkillIds],
      autoAttachedSkillIds: [...autoAttachedSkillIds],
      fieldsShownFull: [...tracking.fieldsShownFull],
      greetingsShownFull: [...tracking.greetingsShownFull],
      itemsShownFull: [...tracking.itemsShownFull],
      readLorePins: [...tracking.readLorePins],
      readItemPins: [...tracking.readItemPins],
      twoTier: buildTwoTierSummary(),
      canContinue,
      continueReason,
      continuation,
    };
  }
  } catch (err) {
    if (err && typeof err === 'object' && (toolRuns.length > 0 || repairHistory.length > 0) && !err._partialLoopMeta) {
      err._partialLoopMeta = {
        callsUsed: Math.max(1, steps.length),
        attemptsUsed,
        maxCalls: displayMaxCalls,
        totalPromptChars,
        budgetTrimmedNotes: [...budgetTrimmedNotes],
        pipeline: null,
        toolRuns: [...toolRuns],
        repairedCount,
        repairHistory: [...repairHistory],
        loadedSkillIds: [...loadedSkillIds],
        autoAttachedSkillIds: [...autoAttachedSkillIds],
        twoTier: buildTwoTierSummary(),
        steps: [...steps],
      };
    }
    throw err;
  }

  // Unreachable defensive fallback
  throw new Error('LLM 요청 루프가 예기치 않게 종료되었습니다.');
}

/**
 * Resumes a previously capped agent loop run with +extraCalls (default +2) by immediately
 * executing any pending Read-Only tool calls (or feeding unresolved repair diagnostics)
 * without re-running earlier turns.
 */
/** @param {Record<string, any>} params */
async function continueAgentLoop({
  api,
  adapter,
  continuation,
  extraCalls = 2,
  callModel = callRisuModel,
  modelOptions = {},
  discoveryModelOptions = null,
  job = null,
  maxRequestChars = DEFAULT_MAX_REQUEST_CHARS,
  enablePipeline = true,
  pipelineLimits = {},
  confirmLargePlan = true,
  onConfirmPlan = null,
  toolContext = {},
  onProgress = null,
}) {
  if (!continuation || typeof continuation !== 'object') {
    throw new Error('이어서 탐색할 상태가 없습니다.');
  }
  const extra = Math.max(1, Math.min(MAX_AGENT_CALLS, Math.round(Number(extraCalls) || 2)));
  const callOffset = Math.max(1, Number(continuation.callsUsed) || 1);
  const nextDisplayMax = callOffset + extra;

  const messages = Array.isArray(continuation.messages) ? continuation.messages.map(m => ({ ...m })) : [];
  const livePinnedCtx = continuation.pinnedCtx ? JSON.parse(JSON.stringify(continuation.pinnedCtx)) : {};
  const initialSkillIds = Array.isArray(continuation.initialLoadedSkillIds) ? [...continuation.initialLoadedSkillIds] : [];
  const loadedSkillIds = new Set(Array.isArray(continuation.loadedSkillIds) ? continuation.loadedSkillIds : []);
  const knownSkillIds = new Set([...initialSkillIds, ...loadedSkillIds]);
  const autoAttachedSkillIds = new Set(Array.isArray(continuation.autoAttachedSkillIds) ? continuation.autoAttachedSkillIds : []);
  const contTracking = createReadTrackingState({
    pinnedCtx: {
      ...livePinnedCtx,
      fieldsShownFull: Array.isArray(continuation.fieldsShownFull) ? continuation.fieldsShownFull : livePinnedCtx.fieldsShownFull,
      greetingsShownFull: Array.isArray(continuation.greetingsShownFull) ? continuation.greetingsShownFull : livePinnedCtx.greetingsShownFull,
      itemsShownFull: Array.isArray(continuation.itemsShownFull) ? continuation.itemsShownFull : livePinnedCtx.itemsShownFull,
    },
    unlockEvidence: continuation.unlockEvidence,
    readLorePins: continuation.readLorePins,
    readItemPins: continuation.readItemPins,
    loadedSkillIds: [...loadedSkillIds],
  });
  const steps = Array.isArray(continuation.steps) ? [...continuation.steps] : [];
  const toolRuns = Array.isArray(continuation.toolRuns) ? [...continuation.toolRuns] : [];
  const repairHistory = Array.isArray(continuation.repairHistory) ? [...continuation.repairHistory] : [];
  let repairedCount = Number(continuation.repairedCount) || 0;
  let lastRepairKind = 'proposal';
  let lastSourceExcerpt = String(continuation.lastSourceExcerpt || '');
  let prevToolSig = continuation.prevToolSig ?? null;
  let resumeFailedRawReply = null;
  let resumeFailedBlockSig = null;
  let initialPhase = 'analyze';
  const contToolContext = {
    ...(toolContext || {}),
    requestBinding: livePinnedCtx?.requestBinding || toolContext?.requestBinding || null,
    _readCache: toolContext?._readCache instanceof Map ? toolContext._readCache : new Map(),
  };

  throwIfCancelled(job);

  if (Array.isArray(continuation.pendingToolCalls) && continuation.pendingToolCalls.length > 0) {
    prevToolSig = JSON.stringify(continuation.pendingToolCalls);
    const toolLabels = continuation.pendingToolCalls.map(describeToolCall);
    const summaryLabel = toolLabels.slice(0, 2).join(' · ') + (toolLabels.length > 2 ? ` 외 ${toolLabels.length - 2}건` : '');
    onProgress?.({
      call: callOffset,
      maxCalls: nextDisplayMax,
      nextCall: callOffset + 1,
      stage: 'tools',
      tools: toolLabels,
      label: `${callOffset + 1}/${nextDisplayMax} · ${summaryLabel} 이어서 조회 중...`,
    });

    await assertInFlightBinding(
      adapter,
      livePinnedCtx,
      inferReadToolBindingChecks(continuation.pendingToolCalls, livePinnedCtx?.requestBinding),
      '이어서 조회'
    );
    const batch = await executeReadToolBatch(adapter, continuation.pendingToolCalls, {
      ...contToolContext,
      readItemPins: contTracking.readItemPins,
      readLorePins: contTracking.readLorePins,
    });
    throwIfCancelled(job);

    for (const id of batch.loadedSkillIds || []) {
      knownSkillIds.add(id);
      loadedSkillIds.add(id);
    }
    applyReadBatchToTrackingState(contTracking, batch, livePinnedCtx);

    const freshExcerpt = extractReadExcerptFromBatch(batch);
    if (freshExcerpt) lastSourceExcerpt = freshExcerpt;

    const autoSkill = buildAutoSkillAttachment(batch, adapter, knownSkillIds, loadedSkillIds, autoAttachedSkillIds);

    for (const run of batch.runs || []) {
      toolRuns.push({
        call: callOffset,
        tool: run.tool,
        label: run.label,
        ok: Boolean(run.ok),
        error: run.ok ? '' : String(run.result?.error || ''),
      });
    }
    steps.push({
      call: callOffset,
      phase: 'tools_continued',
      promptChars: 0,
      toolCount: batch.runs.length,
      tools: toolLabels,
      ...(autoSkill.attachedIds.length > 0 ? { autoAttachedSkills: autoSkill.attachedIds } : {}),
    });

    messages.push({ role: 'assistant', content: String(continuation.lastRawReply || '') });
    messages.push({
      role: 'user',
      content: buildToolResultsFollowUpMessage(batch, {
        callNumber: callOffset + 1,
        maxCalls: nextDisplayMax,
        toolErrors: continuation.pendingToolErrors || [],
        autoSkillText: autoSkill.text,
      }),
    });
    initialPhase = 'analyze';
  } else if (continuation.pendingRepair) {
    repairedCount++;
    const pr = continuation.pendingRepair;
    const parseErrors = pr.parseErrors || [];
    const failedProposals = pr.failedProposals || [];
    const hasSplitErrors = Array.isArray(pr.proposalErrors) || Array.isArray(pr.planErrors) || Array.isArray(pr.toolErrors);
    const repairReasons = formatRepairReasons({
      proposalErrors: hasSplitErrors ? (pr.proposalErrors || []) : parseErrors,
      planErrors: hasSplitErrors ? (pr.planErrors || []) : [],
      toolErrors: hasSplitErrors ? (pr.toolErrors || []) : [],
      failedProposals,
    });
    const isToolOnlyRepair =
      hasSplitErrors &&
      (pr.toolErrors || []).length > 0 &&
      (pr.proposalErrors || []).length === 0 &&
      (pr.planErrors || []).length === 0 &&
      failedProposals.length === 0;
    lastRepairKind = isToolOnlyRepair ? 'tool' : 'proposal';
    repairHistory.push({ call: callOffset, kind: lastRepairKind, reasons: repairReasons });

    resumeFailedRawReply = continuation.prevFailedRawReply ?? (continuation.lastRawReply ? String(continuation.lastRawReply) : null);
    resumeFailedBlockSig = continuation.prevFailedBlockSig ?? null;

    const skillHintText = collectMissingRepairSkillHint(adapter, failedProposals, parseErrors, knownSkillIds, loadedSkillIds);
    messages.push({ role: 'assistant', content: String(continuation.lastRawReply || '') });
    messages.push({
      role: 'user',
      content: buildAutoRepairFollowUpMessage({
        parseErrors,
        proposalErrors: hasSplitErrors ? (pr.proposalErrors || []) : parseErrors,
        planErrors: hasSplitErrors ? (pr.planErrors || []) : [],
        toolErrors: hasSplitErrors ? (pr.toolErrors || []) : [],
        failedProposals,
        currentSourceExcerpt: lastSourceExcerpt,
        skillHintText,
        callNumber: callOffset + 1,
        maxCalls: nextDisplayMax,
      }),
    });
    initialPhase = 'repair';
  }

  return await runAgentLoop({
    api,
    adapter,
    initialMessages: messages,
    callModel,
    modelOptions,
    discoveryModelOptions,
    job,
    pinnedCtx: livePinnedCtx,
    currentSourceExcerpt: lastSourceExcerpt,
    unlockEvidence: contTracking.unlockEvidence,
    maxCalls: extra,
    maxRequestChars,
    initialLoadedSkillIds: initialSkillIds,
    enablePipeline,
    pipelineLimits,
    confirmLargePlan,
    onConfirmPlan,
    toolContext: contToolContext,
    onProgress,
    _resumeMeta: {
      callOffset,
      attemptsUsed: Number(continuation.attemptsUsed) || callOffset,
      displayMaxCalls: nextDisplayMax,
      totalPromptChars: Number(continuation.totalPromptChars) || 0,
      budgetTrimmedNotes: continuation.budgetTrimmedNotes || [],
      steps,
      toolRuns,
      repairHistory,
      repairedCount,
      lastRepairKind,
      prevToolSig,
      prevFailedRawReply: resumeFailedRawReply,
      prevFailedBlockSig: resumeFailedBlockSig,
      loadedSkillIds: [...loadedSkillIds],
      autoAttachedSkillIds: [...autoAttachedSkillIds],
      initialPhase,
      twoTierFallbackReason: continuation.twoTierFallbackReason || '',
      discoveryCallsUsed: Number(continuation.discoveryCallsUsed) || 0,
      readLorePins: contTracking.readLorePins,
      readItemPins: contTracking.readItemPins,
    },
  });
}

export {
  DEFAULT_AGENT_CALLS,
  MAX_AGENT_CALLS,
  normalizeMaxCalls,
  measureMessagesChars,
  runAgentLoop,
  continueAgentLoop,
};
