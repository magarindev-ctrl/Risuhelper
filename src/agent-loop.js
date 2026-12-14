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
  reconcileFullTextUnlocks,
} from './llm.js';
import {
  executeReadToolBatch,
  describeToolCall,
  inferSkillsFromToolBatch,
  inferReadToolBindingScope,
} from './read-tools.js';
import {
  getOwnerSkillForAction,
  loadSkillPack,
  formatCompactSkillAttachment,
} from './skills.js';
import {
  runStagedPipeline,
} from './staged-pipeline.js';

const DEFAULT_AGENT_CALLS = 6;
const MAX_AGENT_CALLS = 6;

function normalizeMaxCalls(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_AGENT_CALLS;
  return Math.max(1, Math.min(MAX_AGENT_CALLS, Math.round(n)));
}

function mergeUnlockEvidence(base, incoming) {
  const out = {
    fields: { ...(base?.fields || {}) },
    greetings: { ...(base?.greetings || {}) },
    items: { ...(base?.items || {}) },
  };
  if (!incoming || typeof incoming !== 'object') return out;
  for (const bucket of ['fields', 'greetings', 'items']) {
    const src = incoming[bucket];
    if (!src || typeof src !== 'object') continue;
    for (const [k, specs] of Object.entries(src)) {
      if (!Array.isArray(specs) || specs.length === 0) continue;
      out[bucket][k] = [...(out[bucket][k] || []), ...specs];
    }
  }
  return out;
}

function sameLorePinIdentity(a, b) {
  if (!a || !b) return false;
  if (a.targetKind !== b.targetKind) return false;
  if (a.targetKind === 'module_lorebook') {
    if (a.moduleId && b.moduleId && a.moduleId !== b.moduleId) return false;
    if ((!a.moduleId || !b.moduleId) && a.moduleIndex !== b.moduleIndex) return false;
  } else {
    if (a.charId && b.charId && a.charId !== b.charId) return false;
    if ((!a.charId || !b.charId) && a.charIndex !== b.charIndex) return false;
    if (a.targetKind === 'chat_lorebook') {
      if (a.chatId && b.chatId && a.chatId !== b.chatId) return false;
      if ((!a.chatId || !b.chatId) && a.chatIndex !== b.chatIndex) return false;
    }
  }
  const pa = a.pinnedLore;
  const pb = b.pinnedLore;
  if (!pa || !pb) return false;
  if (pa.id || pb.id) {
    if (pa.id !== pb.id) return false;
  } else {
    const fa = pa.fingerprint || {};
    const fb = pb.fingerprint || {};
    if (
      fa.mode !== fb.mode ||
      fa.comment !== fb.comment ||
      fa.key !== fb.key ||
      fa.secondkey !== fb.secondkey ||
      fa.folder !== fb.folder ||
      fa.contentHash !== fb.contentHash
    ) {
      return false;
    }
  }
  return Boolean(a.contentHash && b.contentHash && a.contentHash === b.contentHash);
}

function applyLoreReadPins(existingPins, incomingPins, itemsShownFullSet, unlockEvidenceObj) {
  const nextPins = Array.isArray(existingPins) ? [...existingPins] : [];
  for (const pin of incomingPins || []) {
    if (!pin || typeof pin !== 'object') continue;
    const keys = Array.isArray(pin.unlockKeys) ? pin.unlockKeys : [];
    const matchingEarlierFull = nextPins.some(prev => prev && prev.isFull && sameLorePinIdentity(prev, pin));
    if (!pin.isFull) {
      if (matchingEarlierFull) {
        nextPins.push({ ...pin, isFull: true });
      } else {
        for (const k of keys) {
          itemsShownFullSet?.delete?.(k);
          if (unlockEvidenceObj?.items) delete unlockEvidenceObj.items[String(k)];
        }
        nextPins.push(pin);
      }
    } else {
      // A fresh full read at this index supersedes any earlier evidence for a different entry/content at the same index.
      const hadDifferentAtKeys = nextPins.some(prev =>
        prev &&
        Array.isArray(prev.unlockKeys) &&
        keys.some(k => prev.unlockKeys.includes(k)) &&
        !sameLorePinIdentity(prev, pin)
      );
      if (hadDifferentAtKeys && unlockEvidenceObj?.items) {
        for (const k of keys) {
          delete unlockEvidenceObj.items[String(k)];
        }
      }
      nextPins.push(pin);
    }
  }
  return nextPins.slice(-32);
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
  if (kind === 'config' || kind === 'persona' || kind === 'general' || !kind) return 'none';
  if (kind.startsWith('module_')) return binding.moduleId ? 'module' : 'none';
  if (kind === 'chat_note' || kind === 'chat_input' || kind === 'chat_message' || kind === 'chat_lorebook') {
    return (binding.crossChat || (Number.isInteger(pinnedCtx?.targetChatIndex) && pinnedCtx.targetChatIndex >= 0))
      ? 'character'
      : 'chat';
  }
  return 'character';
}

async function assertInFlightBinding(adapter, pinnedCtx, scope, actionVerb) {
  const binding = pinnedCtx?.requestBinding || null;
  if (!binding || scope === 'none' || typeof adapter?.validateRequestBinding !== 'function') return;
  const check = await adapter.validateRequestBinding(binding, scope, actionVerb);
  if (!check?.ok) {
    const err = new Error(check?.error || `요청 처리 중 대상이 변경되어 ${actionVerb}을(를) 중단했습니다.`);
    err.code = check?.code || 'TARGET_CHANGED';
    throw err;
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

/**
 * Runs a single user request through a strictly bounded 1..6 call LLM loop (default 3), with:
 * - Automatic Read-Only tool execution + compact domain skill schema attachment
 * - Optional 2-Tier submodel discovery -> main model final synthesis (with auto-fallback)
 * - Optional handoff to the dynamic 3-stage planned pipeline (`risuhelper-plan`)
 * - Continuation snapshot when call cap is hit with pending tools or unresolved repair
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
  const fieldsShownFull = new Set(Array.isArray(livePinnedCtx.fieldsShownFull) ? livePinnedCtx.fieldsShownFull : []);
  const greetingsShownFull = new Set(Array.isArray(livePinnedCtx.greetingsShownFull) ? livePinnedCtx.greetingsShownFull : []);
  const itemsShownFull = new Set(Array.isArray(livePinnedCtx.itemsShownFull) ? livePinnedCtx.itemsShownFull : []);
  let liveUnlockEvidence = mergeUnlockEvidence(null, unlockEvidence);
  let liveReadLorePins = Array.isArray(_resumeMeta?.readLorePins) ? [..._resumeMeta.readLorePins] : [];

  let totalPromptChars = Number(_resumeMeta?.totalPromptChars) || 0;
  let budgetTrimmedNotes = Array.isArray(_resumeMeta?.budgetTrimmedNotes) ? [..._resumeMeta.budgetTrimmedNotes] : [];
  const steps = Array.isArray(_resumeMeta?.steps) ? [..._resumeMeta.steps] : [];
  const toolRuns = Array.isArray(_resumeMeta?.toolRuns) ? [..._resumeMeta.toolRuns] : [];
  const repairHistory = Array.isArray(_resumeMeta?.repairHistory) ? [..._resumeMeta.repairHistory] : [];
  let repairedCount = Number(_resumeMeta?.repairedCount) || 0;
  let prevToolSig = _resumeMeta?.prevToolSig ?? null;
  let prevFailedRawReply = null;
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

  for (let localCall = 1; localCall <= budget; localCall++) {
    const displayCall = callOffset + localCall;
    throwIfCancelled(job);

    const budgeted = enforceRequestCharBudget(currentMessages, maxRequestChars);
    currentMessages = budgeted.messages;
    if (budgeted.trimmed) {
      budgetTrimmedNotes = budgeted.trimmedNotes;
    }
    if ((budgeted.trimmed || (localCall === 1 && unlockEvidence)) && livePinnedCtx) {
      const reconciled = reconcileFullTextUnlocks(currentMessages, {
        fieldsShownFull: [...fieldsShownFull],
        greetingsShownFull: [...greetingsShownFull],
        itemsShownFull: [...itemsShownFull],
        unlockEvidence: liveUnlockEvidence,
        activeSnapshotText: typeof currentSourceExcerpt === 'string' ? currentSourceExcerpt : '',
        activeUnlock: livePinnedCtx._activeUnlock || null,
        contentTruncated: Boolean(livePinnedCtx.contentTruncated),
      });
      fieldsShownFull.clear();
      for (const f of reconciled.fieldsShownFull) fieldsShownFull.add(f);
      greetingsShownFull.clear();
      for (const g of reconciled.greetingsShownFull) greetingsShownFull.add(g);
      itemsShownFull.clear();
      for (const it of reconciled.itemsShownFull) itemsShownFull.add(it);
      livePinnedCtx.fieldsShownFull = [...fieldsShownFull];
      livePinnedCtx.greetingsShownFull = [...greetingsShownFull];
      livePinnedCtx.itemsShownFull = [...itemsShownFull];
      livePinnedCtx.contentTruncated = reconciled.contentTruncated;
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
          ? `${displayCall}/${displayMaxCalls} · 제안 오류 자동 수정 중...`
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
      await assertInFlightBinding(adapter, livePinnedCtx, inferPinnedTargetBindingScope(livePinnedCtx), '다단계 계획 실행');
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
        maxRequestChars,
        pipelineLimits,
        confirmLargePlan,
        onConfirmPlan,
        onProgress,
      });
      // Prepend any pre-plan steps/tools (e.g. if Call 1 ran search_workspace and Call 2 emitted plan)
      pipeRes.steps = [...steps, ...pipeRes.steps];
      pipeRes.toolRuns = [...toolRuns, ...pipeRes.toolRuns];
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
        inferReadToolBindingScope(parsed.toolCalls, livePinnedCtx?.requestBinding),
        '읽기 도구 조회'
      );
      const batch = await executeReadToolBatch(adapter, parsed.toolCalls, loopToolContext);
      throwIfCancelled(job);

      for (const id of batch.loadedSkillIds || []) {
        knownSkillIds.add(id);
        loadedSkillIds.add(id);
      }
      if (Array.isArray(batch.loreReadPins) && batch.loreReadPins.length > 0) {
        liveReadLorePins = applyLoreReadPins(liveReadLorePins, batch.loreReadPins, itemsShownFull, liveUnlockEvidence);
      }
      for (const f of batch.fieldsShownFull || []) fieldsShownFull.add(f);
      for (const g of batch.greetingsShownFull || []) greetingsShownFull.add(g);
      for (const k of batch.itemsShownFull || []) itemsShownFull.add(k);
      if (batch.unlockEvidence) {
        liveUnlockEvidence = mergeUnlockEvidence(liveUnlockEvidence, batch.unlockEvidence);
      }
      livePinnedCtx.fieldsShownFull = [...fieldsShownFull];
      livePinnedCtx.greetingsShownFull = [...greetingsShownFull];
      livePinnedCtx.itemsShownFull = [...itemsShownFull];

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
      ...(liveReadLorePins.length > 0 ? { readLorePins: liveReadLorePins } : {}),
    };
    for (const prop of parsed.proposals) {
      throwIfCancelled(job);
      const preview = await adapter.previewProposal(prop, livePinnedCtx, previewOpts);
      previewedProposals.push({ proposal: prop, preview });
    }

    const failedProposals = previewedProposals.filter(item => !item.preview?.ok);
    const repairableFailedProposals = failedProposals.filter(item => item.preview?.code !== 'TARGET_CHANGED');
    const hasParseErrors = parsed.errors.length > 0 || (parsed.planErrors?.length > 0 && parsed.proposals.length === 0);
    const hasPreviewFailures = repairableFailedProposals.length > 0;
    const hasBlockingToolErrors = parsed.toolErrors.length > 0 && parsed.proposals.length === 0 && !parsed.prose;
    const needsRepair = hasParseErrors || hasPreviewFailures || hasBlockingToolErrors;

    // Branch B: Auto-repair parse / validation / preview failures while local budget remains
    if (needsRepair && localCall < budget) {
      // Zero-progress guard: avoid burning extra calls when a model/mock repeats the exact same failing reply
      if (prevFailedRawReply !== null && String(rawReply || '').trim() === prevFailedRawReply.trim()) {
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
          maxCalls: displayMaxCalls,
          totalPromptChars,
          budgetTrimmedNotes,
          steps,
          toolRuns,
          repairedCount,
          repairHistory,
          loadedSkillIds: [...loadedSkillIds],
          autoAttachedSkillIds: [...autoAttachedSkillIds],
          fieldsShownFull: [...fieldsShownFull],
          greetingsShownFull: [...greetingsShownFull],
          itemsShownFull: [...itemsShownFull],
          twoTier: buildTwoTierSummary(),
          canContinue: false,
          continueReason: null,
          continuation: null,
        };
      }

      prevFailedRawReply = String(rawReply || '');
      repairedCount++;
      const repairReasons = [
        ...(parsed.errors || []).map(e => `파싱 실패: ${e?.error || String(e)}`),
        ...(parsed.planErrors || []).map(e => `계획 블록 오류: ${e?.error || String(e)}`),
        ...(parsed.toolErrors || []).map(e => `도구 오류: ${e?.error || String(e)}`),
        ...repairableFailedProposals.map(item => {
          const act = item?.proposal?.action || 'unknown';
          const ttl = item?.proposal?.title ? ` (${item.proposal.title})` : '';
          return `${act}${ttl}: ${item?.preview?.error || '미리보기 실패'}`;
        }),
      ];
      repairHistory.push({ call: displayCall, reasons: repairReasons });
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
        label: `${displayCall + 1}/${displayMaxCalls} · 제안 오류 자동 수정 중...`,
      });

      const skillHintText = collectMissingRepairSkillHint(adapter, repairableFailedProposals, parsed.errors, knownSkillIds, loadedSkillIds);

      currentMessages.push({ role: 'assistant', content: rawReply });
      currentMessages.push({
        role: 'user',
        content: buildAutoRepairFollowUpMessage({
          parseErrors: [...parsed.errors, ...(parsed.planErrors || []), ...parsed.toolErrors],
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
    const hasPendingTools = localCall === budget && parsed.toolCalls.length > 0;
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
                failedProposals: repairableFailedProposals,
              }
            : null,
          pinnedCtx: JSON.parse(JSON.stringify(livePinnedCtx)),
          initialLoadedSkillIds: [...initialSkillSet],
          loadedSkillIds: [...loadedSkillIds],
          autoAttachedSkillIds: [...autoAttachedSkillIds],
          fieldsShownFull: [...fieldsShownFull],
          greetingsShownFull: [...greetingsShownFull],
          itemsShownFull: [...itemsShownFull],
          unlockEvidence: liveUnlockEvidence,
          readLorePins: [...liveReadLorePins],
          lastSourceExcerpt,
          callsUsed: displayCall,
          maxCalls: displayMaxCalls,
          totalPromptChars,
          budgetTrimmedNotes: [...budgetTrimmedNotes],
          steps: [...steps],
          toolRuns: [...toolRuns],
          repairedCount,
          repairHistory: [...repairHistory],
          prevToolSig,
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
      maxCalls: displayMaxCalls,
      totalPromptChars,
      budgetTrimmedNotes,
      steps,
      toolRuns,
      repairedCount,
      repairHistory,
      loadedSkillIds: [...loadedSkillIds],
      autoAttachedSkillIds: [...autoAttachedSkillIds],
      fieldsShownFull: [...fieldsShownFull],
      greetingsShownFull: [...greetingsShownFull],
      itemsShownFull: [...itemsShownFull],
      readLorePins: [...liveReadLorePins],
      twoTier: buildTwoTierSummary(),
      canContinue,
      continueReason,
      continuation,
    };
  }

  // Unreachable defensive fallback
  throw new Error('LLM 요청 루프가 예기치 않게 종료되었습니다.');
}

/**
 * Resumes a previously capped agent loop run with +extraCalls (default +2) by immediately
 * executing any pending Read-Only tool calls (or feeding unresolved repair diagnostics)
 * without re-running earlier turns.
 */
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
  const fieldsShownFull = new Set(Array.isArray(continuation.fieldsShownFull) ? continuation.fieldsShownFull : []);
  const greetingsShownFull = new Set(Array.isArray(continuation.greetingsShownFull) ? continuation.greetingsShownFull : []);
  const itemsShownFull = new Set(Array.isArray(continuation.itemsShownFull) ? continuation.itemsShownFull : []);
  let contUnlockEvidence = mergeUnlockEvidence(null, continuation.unlockEvidence);
  let contReadLorePins = Array.isArray(continuation.readLorePins) ? [...continuation.readLorePins] : [];
  const steps = Array.isArray(continuation.steps) ? [...continuation.steps] : [];
  const toolRuns = Array.isArray(continuation.toolRuns) ? [...continuation.toolRuns] : [];
  const repairHistory = Array.isArray(continuation.repairHistory) ? [...continuation.repairHistory] : [];
  let repairedCount = Number(continuation.repairedCount) || 0;
  let lastSourceExcerpt = String(continuation.lastSourceExcerpt || '');
  let prevToolSig = continuation.prevToolSig ?? null;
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
      inferReadToolBindingScope(continuation.pendingToolCalls, livePinnedCtx?.requestBinding),
      '이어서 조회'
    );
    const batch = await executeReadToolBatch(adapter, continuation.pendingToolCalls, contToolContext);
    throwIfCancelled(job);

    for (const id of batch.loadedSkillIds || []) {
      knownSkillIds.add(id);
      loadedSkillIds.add(id);
    }
    if (Array.isArray(batch.loreReadPins) && batch.loreReadPins.length > 0) {
      contReadLorePins = applyLoreReadPins(contReadLorePins, batch.loreReadPins, itemsShownFull, contUnlockEvidence);
    }
    for (const f of batch.fieldsShownFull || []) fieldsShownFull.add(f);
    for (const g of batch.greetingsShownFull || []) greetingsShownFull.add(g);
    for (const k of batch.itemsShownFull || []) itemsShownFull.add(k);
    if (batch.unlockEvidence) {
      contUnlockEvidence = mergeUnlockEvidence(contUnlockEvidence, batch.unlockEvidence);
    }
    livePinnedCtx.fieldsShownFull = [...fieldsShownFull];
    livePinnedCtx.greetingsShownFull = [...greetingsShownFull];
    livePinnedCtx.itemsShownFull = [...itemsShownFull];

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
    const parseErrors = continuation.pendingRepair.parseErrors || [];
    const failedProposals = continuation.pendingRepair.failedProposals || [];
    const repairReasons = [
      ...parseErrors.map(e => `파싱/도구 오류: ${e?.error || String(e)}`),
      ...failedProposals.map(item => {
        const act = item?.proposal?.action || 'unknown';
        const ttl = item?.proposal?.title ? ` (${item.proposal.title})` : '';
        return `${act}${ttl}: ${item?.preview?.error || '미리보기 실패'}`;
      }),
    ];
    repairHistory.push({ call: callOffset, reasons: repairReasons });

    const skillHintText = collectMissingRepairSkillHint(adapter, failedProposals, parseErrors, knownSkillIds, loadedSkillIds);
    messages.push({ role: 'assistant', content: String(continuation.lastRawReply || '') });
    messages.push({
      role: 'user',
      content: buildAutoRepairFollowUpMessage({
        parseErrors,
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
    unlockEvidence: contUnlockEvidence,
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
      displayMaxCalls: nextDisplayMax,
      totalPromptChars: Number(continuation.totalPromptChars) || 0,
      budgetTrimmedNotes: continuation.budgetTrimmedNotes || [],
      steps,
      toolRuns,
      repairHistory,
      repairedCount,
      prevToolSig,
      loadedSkillIds: [...loadedSkillIds],
      autoAttachedSkillIds: [...autoAttachedSkillIds],
      initialPhase,
      twoTierFallbackReason: continuation.twoTierFallbackReason || '',
      discoveryCallsUsed: Number(continuation.discoveryCallsUsed) || 0,
      readLorePins: contReadLorePins,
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
