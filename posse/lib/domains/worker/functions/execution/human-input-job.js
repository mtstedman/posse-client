import { reinstateProviderForRun } from "../../../providers/functions/provider.js";
import { getAccountSetting } from "../../../settings/functions/account-settings.js";
import { BLOCKED_RECOVERY_GATE_KINDS } from "../../../../catalog/human-input.js";
import { refreshHumanGateContract } from "../../../queue/functions/human-gates.js";
import { PLANNER_CLARIFICATION_REVIEW_TYPE } from "../../../../catalog/tools/planner-clarification.js";
import { ENVIRONMENT_SETUP_REVIEW_TYPE } from "../../../../catalog/tools/environment-setup.js";
import { applyDirtyWorktreeRecovery } from "../helpers/dirty-worktree-recovery.js";
import { finalizeWaivedJobWork, projectWorktreeAsync } from "../helpers/waived-work-finalization.js";
import { APPROVAL_POLICY_FAIL_CLOSED_CODE, approvalResolutionAuthorized } from "../../../../catalog/approval-policies.js";
import { failClosedUnattendedGate } from "../helpers/human-input.js";
import { DIRTY_WORKTREE_RECOVERY_REVIEW_TYPE } from "../../../../catalog/human-input.js";
import { processVerdict } from "../helpers/process-verdict.js";
import { serializeWidenedScopeOverlaps } from "../../../planning/functions/plan-scope-overlap.js";
import { C } from "../../../../shared/format/functions/colors.js";
import { retainBoundedText } from "../../../../shared/format/functions/bounded-text.js";
import { TERMINAL_JOB_STATUSES } from "../../../queue/functions/common.js";
import {
  addDependency,
  beginJobRetryGeneration,
  beginHumanGateResolution,
  cancelPendingReviewGatesForOriginal,
  clearStallResume,
  completeHumanGateEffect,
  completeAttempt,
  completeHumanGateResolution,
  createJob,
  enqueueHumanGateEffect,
  extendAssessmentMaxAttempts,
  getDependents,
  getHumanGate,
  getJob,
  getIntSetting,
  getWorkItem,
  getAttempts,
  hasImplementationAttempts,
  extendJobMaxAttempts,
  incrementAndCreateAttempt,
  logEvent,
  noteHumanGateAnswerNotApplied,
  releasedPostMergeDbPayload,
  resolveJobScopeExpansion,
  rewireDependency,
  reopenHumanGateResolution,
  requestParkedJobResumeAfterGate,
  runInTransaction,
  supersedeHumanGate,
  setJobResult,
  setAssessmentLifecycle,
  setAttemptCommitHash,
  storeArtifact,
  updateJobPayload,
  updateWorkItemStatus,
} from "../../../queue/functions/index.js";
import { getDb } from "../../../../shared/storage/functions/index.js";
import { completeDeliveredHumanAnswerReservation } from "../../../queue/functions/interaction-contract.js";
import { resetJobPayloadForReexecution } from "../../../queue/functions/payload.js";
import { withWorktreeLockAsync } from "../../../git/functions/worktree.js";
import { acquireWorktreeLockAsync, gitStashLockPath } from "../../../git/functions/worktree-locks.js";
import { dropStashByHashAsync, findStallStashEntryAsync } from "../../../git/functions/utils.js";
import {
  applyPartialWorkTurnExtension,
  commitRestoredPartialWorkAsync,
} from "../helpers/partial-work.js";
import {
  createOneshotDevJob,
  createPlanAfterSkippedResearch,
} from "../../../research/functions/intake-routing.js";
import {
  buildOneshotScopeSelector,
  formatOneshotScopeSelection,
  parseOneshotScopeSelection,
  resolveOneshotScopeCandidates,
} from "../../../research/functions/oneshot-scope-selection.js";
import { ONESHOT_SCOPE_SELECTION_SUBTYPE, REPLAN_TRIGGERS, REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES } from "../../../../catalog/job.js";
import { SETTING_KEYS } from "../../../../catalog/settings.js";
import {
  BLOCKED_RECOVERY_RETRY_SCOPES,
  POST_MERGE_DB_TASK_REVIEW_TYPE,
  humanInputChoiceFeedback,
  humanGateContractForPayload,
} from "../../../../catalog/human-input.js";
import {
  blockedRecoveryDecisionForAction,
  resolveHumanGateAction,
} from "./human-gate-action.js";

const TERMINAL_JOB_STATUS_SET = new Set(TERMINAL_JOB_STATUSES);
const DEAD_LETTER_RECOVERY_REVIEW_TYPES = new Set([
  "dead_letter_recovery",
  "stall_exhausted_recovery",
]);
const ASSESSMENT_REVIEW_TYPES = new Set([
  "assessment_review",
  "assessment_evidence_missing",
  "assessment_transport_recovery",
  "assessment_retry_limit",
  "pipeline_head_recovery",
  "unexecuted_replan_recovery",
]);
const TERMINAL_HUMAN_GATE_CLAIM_FAILURES = new Set([
  "gate_already_resolved",
  "original_job_missing",
  "original_state_changed",
]);

import { refreshAndExtractInsights } from "../helpers/insights.js";
import { logAttemptSkippedStaleLease } from "./attempt-logging.js";
import {
  buildDeadLetterRetryPayload,
  collectedHumanAnswerText,
  extractHumanAnswers,
  extractLatestActionableHumanAnswerText,
  incomingDependenciesForRecoveryRetry,
} from "./human-review.js";
import {
  isBogusResearchPlaceholderPayload,
  latestArtifactText,
} from "./job-helpers.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import {
  PROVIDER_AFFINITY_ROUTES,
  providerForAffinityRoute,
} from "../../../../shared/policies/functions/provider-affinity.js";
import { loadAssessmentSource } from "./assessment-source.js";
import {
  applyWorkItemDispositionAnswer,
  emitWorkItemDispositionResult,
  prepareWorkItemDispositionAnswer,
} from "./work-item-disposition.js";
import { isWorkItemDispositionPayload } from "../../../queue/functions/work-item-dispositions.js";
import {
  applyMergeVerificationReviewAnswer,
  isMergeVerificationReviewPayload,
  prepareMergeVerificationReviewAnswer,
} from "./merge-verification-answer.js";

// A blocked-recovery gate's context carries the block reason and the agent's
// completion notes. A replan chosen from the gate must see them, not only the
// operator's one-word answer.
const BLOCKED_RECOVERY_REPLAN_CONTEXT_MAX_CHARS = 4000;

function blockedRecoveryReplanContext(payload) {
  const context = typeof payload?.context === "string" ? payload.context.trim() : "";
  if (!context) return null;
  const bounded = retainBoundedText(context, BLOCKED_RECOVERY_REPLAN_CONTEXT_MAX_CHARS);
  return bounded.retained
    ? bounded.text
    : `${bounded.text}\n[truncated from ${bounded.originalChars} chars]`;
}

function isOneshotScopeSelectionPayload(payload) {
  return payload?.subtype === ONESHOT_SCOPE_SELECTION_SUBTYPE
    || payload?.review_type === ONESHOT_SCOPE_SELECTION_SUBTYPE;
}

function payloadObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return { ...value };
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function existingHumanGateEffectJob(operationKey) {
  return getDb().prepare(`
    SELECT * FROM jobs
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$._human_gate_effect.operation_key')
      ELSE NULL END = ?
    ORDER BY id LIMIT 1
  `).get(String(operationKey)) || null;
}

function createHumanGateEffectJob({
  gateJobId,
  resolutionClaim,
  operationType,
  job,
  configure = null,
}) {
  return runInTransaction(() => {
    const operationKey = `${resolutionClaim.idempotency_key}:${operationType}`;
    enqueueHumanGateEffect({
      gateJobId,
      operationKey,
      operationType,
      payload: { gate_job_id: gateJobId },
    });
    let effectJob = existingHumanGateEffectJob(operationKey);
    let reused = true;
    if (!effectJob) {
      reused = false;
      const effectPayload = payloadObject(job.payload_json);
      effectPayload._human_gate_effect = {
        operation_key: operationKey,
        operation_type: operationType,
        gate_job_id: gateJobId,
        gate_generation: resolutionClaim.gate?.generation || 1,
      };
      effectJob = createJob({ ...job, payload_json: effectPayload });
    }
    if (typeof configure === "function") configure(effectJob, { reused, operationKey });
    completeHumanGateEffect({
      operationKey,
      payload: { gate_job_id: gateJobId, effect_job_id: effectJob.id, reused },
    });
    return { job: effectJob, reused };
  });
}

export const __testCreateHumanGateEffectJob = createHumanGateEffectJob;

function reopenUnappliedHumanGate({ gateJobId, leaseToken, error }) {
  const gate = getHumanGate(gateJobId);
  if (gate?.gate_state !== "resolving" || !gate.original_job_id) return false;
  const original = getJob(gate.original_job_id);
  if (!original || !gate.allowed_source_states.includes(original.status)) return false;
  return reopenHumanGateResolution({ gateJobId, leaseToken, error });
}

async function dropPartialWorkStashAsync(worker, origJob, wtPath) {
  return await withWorktreeLockAsync(wtPath, worker.projectDir, async () => {
    // refs/stash is repo-shared: a bare positional drop can destroy another
    // lane's entry after any concurrent push shifts indices. Resolve the
    // job's entry by hash and drop under the stash lock; if the lock is
    // contended, leave an orphan stash (recoverable) rather than misdrop.
    const entry = await findStallStashEntryAsync(origJob.id, wtPath);
    if (entry) {
      const stashLock = await acquireWorktreeLockAsync(gitStashLockPath(wtPath, worker.projectDir, { disabled: true }));
      if (stashLock.acquired) {
        try {
          await dropStashByHashAsync(wtPath, entry.hash);
        } finally {
          await stashLock.releaseAsync();
        }
      }
    }
    clearStallResume(origJob.id);
    return entry?.ref || null;
  });
}

export async function prepareOneshotScopeSelection(worker, job, payload, {
  resolveCandidates = resolveOneshotScopeCandidates,
} = {}) {
  if (!isOneshotScopeSelectionPayload(payload)) return { job, payload };
  const scope = payload.oneshot_scope && typeof payload.oneshot_scope === "object"
    ? payload.oneshot_scope
    : {};
  let resolution = {
    candidates: Array.isArray(scope.candidates) ? scope.candidates : [],
    atlas_ok: scope.atlas_ok === true,
    atlas_error: scope.atlas_error || null,
  };

  if (scope.status !== "ready") {
    try {
      resolution = await resolveCandidates({
        projectDir: worker.projectDir,
        taskText: scope.task_text || "",
        lexicalCandidates: scope.lexical_candidates || [],
        maxCandidates: scope.max_candidates || 10,
      });
    } catch (err) {
      resolution = {
        candidates: [],
        atlas_ok: false,
        atlas_error: String(err?.message || err).slice(0, 300),
      };
    }
  }

  const candidates = (Array.isArray(resolution.candidates) ? resolution.candidates : [])
    .filter((entry) => entry && typeof entry.file === "string")
    .slice(0, 10);
  const prompt = formatOneshotScopeSelection({
    candidates,
    atlasError: resolution.atlas_error || null,
  });
  const nextPayload = {
    ...payload,
    subtype: ONESHOT_SCOPE_SELECTION_SUBTYPE,
    question_kind: "one_shot_file_scope",
    questions: [prompt.question],
    context: prompt.context,
    selector: buildOneshotScopeSelector(candidates, { status: "ready" }),
    oneshot_scope: {
      ...scope,
      status: "ready",
      candidates,
      atlas_ok: resolution.atlas_ok === true,
      atlas_error: resolution.atlas_error || null,
    },
  };
  runInTransaction(() => {
    updateJobPayload(job.id, JSON.stringify(nextPayload));
    const gate = getHumanGate(job.id);
    const choices = humanGateContractForPayload(nextPayload).allowed_actions;
    if (gate && JSON.stringify(gate.allowed_actions) !== JSON.stringify(choices)) {
      refreshHumanGateContract(job.id, nextPayload);
    }
  });
  const refreshedJob = getJob(job.id) || { ...job, payload_json: JSON.stringify(nextPayload) };

  if (scope.status !== "ready") {
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.ONESHOT_SCOPE_CANDIDATES,
      actor_type: resolution.atlas_ok ? EVENT_ACTORS.ATLAS : EVENT_ACTORS.SYSTEM,
      message: `Prepared ${candidates.length} one-shot file candidate(s) for human selection`,
      event_json: JSON.stringify({
        candidates: candidates.map((entry) => ({ file: entry.file, source: entry.source || null })),
        atlas_ok: resolution.atlas_ok === true,
        atlas_error: resolution.atlas_error || null,
      }),
    });
  }
  return { job: refreshedJob, payload: nextPayload };
}

export async function runHumanInputJob(worker, job, {
  leaseToken,
  abortSignal = null,
  resolveOneshotCandidates = resolveOneshotScopeCandidates,
} = {}) {
  let payload = worker.parsePayload(job);
  let activeJob = job;
  const durableGate = getHumanGate(job.id);
  if (durableGate?.gate_state === "resolved" || durableGate?.gate_state === "superseded") {
    const terminalStatus = durableGate.gate_state === "resolved" ? "succeeded" : "canceled";
    worker.emit(
      job.id,
      `${C.yellow}[human] Skipped closed gate #${job.id} (${durableGate.gate_state}); settling stale job state${C.reset}`,
    );
    worker._releaseLease(job, leaseToken, terminalStatus);
    refreshAndExtractInsights(job.work_item_id);
    worker._cleanupWorktreeIfDone(job.work_item_id);
    return;
  }
  const attempt = incrementAndCreateAttempt(job.id, leaseToken, "human", "human", null);
  if (!attempt) {
    logAttemptSkippedStaleLease(job, "human", "Skipped human_input attempt because the lease was stale or expired");
    worker.emit(job.id, `${C.red}[stale-lease] WI#${job.work_item_id} job #${job.id} - lease lost${C.reset}`);
    return;
  }

  const startTime = Date.now();
  let deliveredAnswerReservation = null;
  let deliveredAnswerApplied = false;
  let deliveredAnswerFailure = null;
  try {
    if (isBogusResearchPlaceholderPayload(payload) && payload.original_job_id) {
      const origJob = getJob(payload.original_job_id);
      const originalResearchOutput = origJob && origJob.job_type === "research"
        ? latestArtifactText(origJob.id, ["response", "summary"])
        : "";
      const dependents = getDependents(job.id);
      for (const dep of dependents) {
        const depJob = getJob(dep.job_id);
        if (!depJob) continue;
        if (TERMINAL_JOB_STATUS_SET.has(depJob.status)) continue;
        await worker._setJobRowStatus(depJob, "canceled");
      }
      const autoNote = JSON.stringify({
        auto_resolved: true,
        reason: "Ignored stale generic researcher placeholder question",
      });
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        artifact_type: "response",
        content_long: autoNote,
      });
      completeAttempt(attempt.attempt.id, {
        status: "succeeded",
        duration_ms: Date.now() - startTime,
        output_chars: autoNote.length,
      });
      worker.emit(job.id, `${C.yellow}[human] Ignored stale placeholder researcher question for job #${payload.original_job_id}${C.reset}`);
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        event_type: EVENT_TYPES.JOB_PLACEHOLDER_QUESTION_IGNORED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Ignored stale generic researcher placeholder; canceled ${dependents.length} dependent(s)`,
      });
      supersedeHumanGate(
        job.id,
        "legacy placeholder human-input job was retired automatically",
      );
      worker._releaseLease(job, leaseToken, "canceled");
      if (origJob && origJob.job_type === "research" && originalResearchOutput) {
        worker._spawnPlanAfterResearch(origJob, originalResearchOutput);
      }
      refreshAndExtractInsights(job.work_item_id);
      worker._cleanupWorktreeIfDone(job.work_item_id);
      return;
    }

    if (isOneshotScopeSelectionPayload(payload)) {
      const prepared = await prepareOneshotScopeSelection(worker, activeJob, payload, {
        resolveCandidates: resolveOneshotCandidates,
      });
      activeJob = prepared.job;
      payload = prepared.payload;
    }

    const output = await worker._humanInputHandler(activeJob, abortSignal, { leaseToken });
    const outputEnvelope = payloadObject(output);
    const unattendedResolution = outputEnvelope.unattended === true;
    const resolutionActorType = unattendedResolution ? EVENT_ACTORS.SYSTEM : EVENT_ACTORS.HUMAN;
    const resolutionActorLabel = unattendedResolution ? "Unattended policy" : "Human";
    const scopeSelectionSource = unattendedResolution
      ? `${String(outputEnvelope.source || "unattended_policy")}_scope_selection`
      : "human_scope_selection";
    const deliveredMetadata = Array.isArray(outputEnvelope.answers)
      ? [...outputEnvelope.answers].reverse().find((answer) => (
          answer && typeof answer === "object"
          && answer.metadata && typeof answer.metadata === "object"
          && Number.isSafeInteger(Number(answer.metadata.reservation_id))
          && Number(answer.metadata.reservation_id) > 0
        ))?.metadata
      : null;
    if (deliveredMetadata) {
      deliveredAnswerReservation = {
        reservation_id: Number(deliveredMetadata.reservation_id),
        job_id: job.id,
        author: "operator",
      };
    }
    worker._throwIfKilled(job.id);

    if (output === null) {
      completeAttempt(attempt.attempt.id, {
        status: "interrupted",
        duration_ms: Date.now() - startTime,
        error_text: "Parked: waiting for human input (no display)",
      });
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "waiting_on_human", { attemptId: attempt.attempt.id });
      refreshAndExtractInsights(job.work_item_id);
      worker._cleanupWorktreeIfDone(job.work_item_id);
      return;
    }
    // An answer that cannot apply (a refused choice, or one that cannot apply
    // yet) keeps the gate open. It used to park the gate silently behind the
    // snooze after the TUI had already said "Answered" (wowiekowie
    // 2026-10-01 22:32, gate #2252): record why on the gate and in an event,
    // and requeue the gate so a live operator is asked again at once, with
    // the reason (human-input.js). Fixed-answer surfaces (bridge, headless,
    // unattended policy) keep it parked and report the reason themselves, and
    // a prompt the operator skipped parks as before.
    const liveOperator = !unattendedResolution
      && worker.display?.asksLiveOperator === true
      && !!extractLatestActionableHumanAnswerText(extractHumanAnswers(output));
    const keepGateOpenForUnappliedAnswer = (message, emitted = message) => {
      completeAttempt(attempt.attempt.id, {
        status: "interrupted",
        duration_ms: Date.now() - startTime,
        error_text: message,
      });
      // Only a gate that is still open is asked again; one another resolver
      // holds (resolving) parks as before.
      const reaskLiveOperator = noteHumanGateAnswerNotApplied(job.id, message) && liveOperator;
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        event_type: EVENT_TYPES.JOB_HUMAN_ANSWER_NOT_APPLIED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Answer to gate #${job.id} was not applied: ${message}`,
        event_json: JSON.stringify({ asked_again: reaskLiveOperator }),
      });
      worker.emit(job.id, `${C.yellow}[human] ${emitted}${reaskLiveOperator ? " Asking again." : ""}${C.reset}`);
      worker._releaseWithoutAttemptPenalty(
        job,
        leaseToken,
        reaskLiveOperator ? "queued" : "waiting_on_human",
        { attemptId: attempt.attempt.id },
      );
      refreshAndExtractInsights(job.work_item_id);
      worker._cleanupWorktreeIfDone(job.work_item_id);
    };
    const resolutionAnswers = extractHumanAnswers(output);
    const resolutionAnswer = extractLatestActionableHumanAnswerText(resolutionAnswers);
    const resolutionMetadata = [...resolutionAnswers].reverse().find((answer) => (
      answer && typeof answer === "object" && answer.metadata && typeof answer.metadata === "object"
    ))?.metadata || null;
    // The gate contract decides the action (human-gate-action.js): a text gate
    // is `respond` whatever its words, a closed gate is one of its choices (the
    // typed selection an input surface carried, or the one the text names).
    // An answer that selects nothing valid keeps the gate open with the reason
    // and no effect; the words of the answer are never read as a verdict.
    const resolution = resolveHumanGateAction({ payload, answers: resolutionAnswers });
    const actionChoices = resolution.choices;
    if (!resolution.ok) {
      keepGateOpenForUnappliedAnswer(resolution.message, `${resolution.message}; keeping the gate open.`);
      return;
    }
    const selectedAction = resolution.action;
    // A valid commit answer cannot repair a rejected Git operation. Keep the
    // gate available for an explicit retry after repair or a different action,
    // instead of immediately presenting the same failing commit prompt again.
    let reaskAfterActionFailure = liveOperator && !(selectedAction === "commit"
      && [DIRTY_WORKTREE_RECOVERY_REVIEW_TYPE, "partial_work_recovery"].includes(payload.review_type));
    if (
      selectedAction === "retry_assessment"
      && (
        payload.review_type === "assessment_evidence_missing"
        || payload.gate_kind === "assessment_evidence_missing"
      )
    ) {
      const assessmentSource = loadAssessmentSource(payload.original_job_id);
      if (!assessmentSource.ok) {
        const message = [
          `Assessment evidence is still unavailable for job #${payload.original_job_id}.`,
          assessmentSource.reason,
          "Restore the matching response/source before retrying assessment; this gate remains open.",
        ].join(" ");
        keepGateOpenForUnappliedAnswer(message);
        return;
      }
    }
    if (isWorkItemDispositionPayload(payload)) {
      // Validation and branch deletion precede the claim, so an answer that
      // cannot apply yet leaves the gate open with the reason.
      const prepared = await prepareWorkItemDispositionAnswer(worker, activeJob, payload, selectedAction);
      if (!prepared.ok) {
        keepGateOpenForUnappliedAnswer(`${String(prepared.message).replace(/[.\s]+$/, "")}; this gate remains open.`);
        return;
      }
    }
    if (isMergeVerificationReviewPayload(payload)) {
      // A fail sends the work item back; one that cannot apply yet (active
      // work, a merge in progress) leaves the gate open with the reason.
      const prepared = prepareMergeVerificationReviewAnswer(activeJob, payload, selectedAction);
      if (!prepared.ok) {
        keepGateOpenForUnappliedAnswer(`${String(prepared.message).replace(/[.\s]+$/, "")}; this gate remains open.`);
        return;
      }
    }
    const resolutionClaim = beginHumanGateResolution({
      gateJobId: job.id,
      leaseToken,
      action: selectedAction,
      idempotencyKey: resolutionMetadata?.idempotency_key || null,
    });
    if (!resolutionClaim.ok) {
      if (TERMINAL_HUMAN_GATE_CLAIM_FAILURES.has(resolutionClaim.reason)) {
        completeAttempt(attempt.attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          error_text: `Human gate resolution rejected: ${resolutionClaim.reason}`,
        });
        const reason = `Human gate is no longer applicable: ${resolutionClaim.reason}`;
        supersedeHumanGate(job.id, reason);
        worker.emit(job.id, `${C.yellow}[human] Answer was not applied (${resolutionClaim.reason}); retired the stale gate${C.reset}`);
        worker._releaseLease(job, leaseToken, "canceled");
        refreshAndExtractInsights(job.work_item_id);
        return;
      }
      // Name the contract that refused, not the answer text.
      const contractDetail = resolutionClaim.reason === "action_not_allowed"
        ? ` (gate kind ${durableGate?.gate_kind || payload.gate_kind || payload.review_type || "clarification"}; action ${selectedAction}; allowed: ${(resolutionClaim.allowed_actions || []).join(", ") || "none"})`
        : "";
      keepGateOpenForUnappliedAnswer(
        `Human gate resolution rejected: ${resolutionClaim.reason}${contractDetail}`,
        `Answer was not applied (${resolutionClaim.reason}${contractDetail}); keeping the gate open.`,
      );
      return;
    }

    let finalHumanStatus = "succeeded";
    let actionFailureMessage = null;
    let handledReviewDecision = false;
    let pendingReviewGatesAlreadyCanceled = false;
    let leaseReleased = false;
    const releaseHumanLease = (status) => {
      const released = worker._releaseLease(job, leaseToken, status);
      if (released !== false) leaseReleased = true;
      return released;
    };
    try {
    if (isOneshotScopeSelectionPayload(payload)) {
      handledReviewDecision = true;
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      const scope = payload.oneshot_scope || {};
      const selection = parseOneshotScopeSelection(lastAnswer, scope.candidates || []);
      const wi = getWorkItem(job.work_item_id);
      let continuation = null;
      let continuationKind = null;

      if (!wi) {
        finalHumanStatus = "failed";
      } else if (selection.action === "select" && selection.file) {
        const routing = {
          ...(scope.routing || {}),
          bucket: "oneshot",
          reason: `human selected one-shot scope: ${selection.file}`,
          candidate_files: [selection.file],
          oneshot_source: "scope",
        };
        const outcome = createOneshotDevJob(wi, {
          routing,
          source: scopeSelectionSource,
          projectDir: worker.projectDir,
          candidateFiles: [selection.file],
          parentJob: job,
          demotionSource: scopeSelectionSource,
          demoteOnGateFailure: false,
        });
        continuation = outcome.job || null;
        continuationKind = outcome.kind || continuation?.job_type || null;
        if (!continuation) finalHumanStatus = "failed";
      } else if (selection.action === "plan") {
        continuation = createPlanAfterSkippedResearch(wi, {
          routing: {
            ...(scope.routing || {}),
            bucket: "no_research",
            reason: unattendedResolution
              ? `${String(outputEnvelope.source || "unattended policy")} selected planning from the one-shot scope gate`
              : "user explicitly selected planning from the one-shot scope gate",
          },
          budget: scope.fallback_budget || "low",
          source: scopeSelectionSource,
          parentJob: job,
        });
        continuationKind = "plan";
      } else if (selection.action === "cancel") {
        continuationKind = "canceled";
        updateWorkItemStatus(job.work_item_id, "canceled");
      } else {
        finalHumanStatus = "failed";
      }

      if (continuation) addDependency(continuation.id, job.id, "hard");
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        event_type: EVENT_TYPES.ONESHOT_SCOPE_SELECTION_RESOLVED,
        actor_type: resolutionActorType,
        message: continuation
          ? `One-shot scope selection spawned ${continuation.job_type} job #${continuation.id}`
          : `One-shot scope selection ended without a continuation (${selection.action})`,
        event_json: JSON.stringify({
          action: selection.action,
          selected_file: selection.file || null,
          continuation_job_id: continuation?.id || null,
          continuation_job_type: continuation?.job_type || continuationKind,
          candidate_files: (scope.candidates || []).map((entry) => entry.file),
        }),
      });
      if (continuation) {
        worker.emit(job.id, `${C.cyan}[human] One-shot scope selected; queued ${continuation.job_type} job #${continuation.id}${C.reset}`);
      } else if (selection.action === "cancel") {
        worker.emit(job.id, `${C.yellow}[human] One-shot scope selection canceled; no plan or dev job was queued${C.reset}`);
      } else {
        worker.emit(job.id, `${C.yellow}[human] One-shot scope answer was not actionable; no plan or dev job was queued${C.reset}`);
      }
    }

    if (payload.review_type === PLANNER_CLARIFICATION_REVIEW_TYPE) {
      handledReviewDecision = true;
      pendingReviewGatesAlreadyCanceled = true;
      worker.emit(job.id, "[human] Clarification answered; returning it to the waiting planner session.");
    }
    if (payload.review_type === ENVIRONMENT_SETUP_REVIEW_TYPE) {
      // The waiting tool consumes the durable resolution. Do not resume/replan
      // the source job or cancel its other human questions.
      handledReviewDecision = true;
      pendingReviewGatesAlreadyCanceled = true;
      if (!approvalResolutionAuthorized(payload, { ...outputEnvelope, source: outputEnvelope.source || "human", action: selectedAction }, getAccountSetting)) {
        throw new Error("Environment installers require human approval or an explicit environment-setup policy.");
      }
      worker.emit(job.id, `[human] Environment setup ${selectedAction === "approve" ? "approved" : "rejected"}; returning the decision to the waiting tool.`);
    }

    if (payload.review_type === "file_scope_approval" && payload.scope_request) {
      handledReviewDecision = true;
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      const approved = selectedAction === "approve";
      const resolved = resolveJobScopeExpansion({
        approvalJobId: job.id,
        approved,
        answer: lastAnswer,
        actorType: resolutionActorType,
      });
      if (!resolved.ok) {
        finalHumanStatus = "failed";
        actionFailureMessage = resolved.code === "scope_write_lock_blocked"
          ? resolved.message || "Another active job owns these files. Wait for it to finish before retrying." : null;
        // Another writer must finish or release its files. Replaying the same
        // approval cannot resolve ownership, and must not spin gate attempts.
        if (resolved.code === "scope_write_lock_blocked") reaskAfterActionFailure = false;
        worker.emit(job.id, `${C.yellow}[human] Scope request could not be resolved (${resolved.code || "unknown"})${C.reset}`);
      } else if (approved) {
        const batchSize = Array.isArray(resolved.request.batch) ? resolved.request.batch.length : 1;
        const continuation = resolved.ownership_deferred
          ? `${resolved.ownership_deferred.path} is held by WI#${resolved.ownership_deferred.work_item_id}; job #${resolved.job.id} stops and requeues without an attempt charge to take it at its next lease`
          : resolved.live
          ? `added to active job #${resolved.job.id}; its provider session is continuing`
          : resolved.requeued
            ? `requeued job #${resolved.job.id}`
            : resolved.remains_failed
              ? `job #${resolved.job.id} remains failed because its attempt budget is exhausted`
              : `job #${resolved.job.id} will requeue as soon as its paused provider call exits`;
        worker.emit(
          job.id,
          `${C.green}[human] Approved ${resolved.request.access} scope for ${resolved.request.path}${batchSize > 1 ? ` (+${batchSize - 1} batched)` : ""}; ${continuation}${C.reset}`,
        );
      } else {
        const batchSize = Array.isArray(resolved.request?.batch) ? resolved.request.batch.length : 1;
        const consequence = resolved.live
          ? `returned the denial to active job #${resolved.job.id}`
          : resolved.finalized
            ? `job #${resolved.job.id} failed out-of-scope`
            : resolved.settled
              ? `left ${resolved.job.status} job #${resolved.job.id} unchanged`
              : `job #${resolved.job.id} will fail as soon as its paused provider call exits`;
        worker.emit(
          job.id,
          `${C.yellow}[human] Denied scope for ${resolved.request.path}${batchSize > 1 ? ` (+${batchSize - 1} batched)` : ""}; ${consequence}${C.reset}`,
        );
      }
    }

    if (
      Array.isArray(payload.file_requests)
      && payload.file_requests.length > 0
      && !BLOCKED_RECOVERY_GATE_KINDS.includes(payload.review_type)
    ) {
      handledReviewDecision = true;
      const decision = selectedAction === "approve"
        ? "approved"
        : selectedAction === "reject" ? "rejected" : "unknown";
      const dependents = getDependents(job.id);

      if (decision === "rejected") {
        for (const dep of dependents) {
          const depJob = getJob(dep.job_id);
          if (!depJob) continue;
          if (TERMINAL_JOB_STATUS_SET.has(depJob.status)) continue;
          await worker._setJobRowStatus(depJob, "canceled");
        }
        worker.emit(job.id, `${C.yellow}[human] File creation rejected - canceled ${dependents.length} gated dependent(s)${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_FILE_REQUEST_REJECTED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Rejected file creation gate for ${payload.file_requests.length} file(s)`,
          event_json: JSON.stringify({ file_requests: payload.file_requests }),
        });
      } else if (decision === "approved") {
        if (payload.proposed_fix && typeof payload.proposed_fix === "object") {
          const proposed = payload.proposed_fix;
          if (proposed.job_type !== "fix" || Number(proposed.work_item_id) !== Number(job.work_item_id)) {
            throw new Error("Scope gate proposed_fix contract is invalid");
          }
          const { job: fixJob, reused: reusedFixJob } = createHumanGateEffectJob({
            gateJobId: job.id,
            resolutionClaim,
            operationType: "scope_expansion_fix",
            job: {
              work_item_id: job.work_item_id,
              job_type: "fix",
              title: String(proposed.title || "Approved fix").slice(0, 180),
              parent_job_id: Number(proposed.parent_job_id) || Number(payload.original_job_id) || null,
              priority: proposed.priority || "high",
              provider: proposed.provider || null,
              model_tier: proposed.model_tier || "standard",
              reasoning_effort: proposed.reasoning_effort || "medium",
              skills: proposed.skills || null,
              payload_json: proposed.payload_json || {},
            },
            configure(createdFixJob) {
              for (const dependency of Array.isArray(proposed.dependencies) ? proposed.dependencies : []) {
                const dependencyId = Number(dependency?.job_id);
                if (Number.isInteger(dependencyId) && dependencyId > 0) {
                  addDependency(createdFixJob.id, dependencyId, dependency?.dependency_kind || "hard");
                }
              }
              for (const dependent of dependents) {
                rewireDependency(dependent.job_id, job.id, createdFixJob.id, dependent.dependency_kind);
              }
              // The approved paths may belong to a live sibling (K1).
              serializeWidenedScopeOverlaps(createdFixJob);
            },
          });
          worker.emit(job.id, `${C.cyan}[human] Approved scope expansion and ${reusedFixJob ? "reused" : "created"} fix job #${fixJob.id}${C.reset}`);
        }
        worker.emit(job.id, `${C.green}[human] Scope request approved - ${dependents.length} gated dependent(s) can proceed${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_FILE_REQUEST_APPROVED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Approved file creation gate for ${payload.file_requests.length} file(s)`,
          event_json: JSON.stringify({ file_requests: payload.file_requests }),
        });
      } else {
        finalHumanStatus = "failed";
        for (const dep of dependents) {
          const depJob = getJob(dep.job_id);
          if (!depJob) continue;
          if (TERMINAL_JOB_STATUS_SET.has(depJob.status)) continue;
          await worker._setJobRowStatus(depJob, "canceled");
        }
        worker.emit(job.id, `${C.yellow}[human] File creation answer was ambiguous - canceled ${dependents.length} gated dependent(s)${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_FILE_REQUEST_REJECTED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `File creation gate did not receive explicit approval for ${payload.file_requests.length} file(s)`,
          event_json: JSON.stringify({ file_requests: payload.file_requests, decision: "unknown" }),
        });
      }
    }

    if (payload.review_type === DIRTY_WORKTREE_RECOVERY_REVIEW_TYPE) {
      handledReviewDecision = true;
      // Choosing an action alone is not a request for another developer turn.
      // Keep explicit empty feedback empty, including replies from the UI.
      await applyDirtyWorktreeRecovery({ worker, job, payload, action: selectedAction,
        feedback: resolutionMetadata?.operator_feedback ?? resolutionMetadata?.feedback
          ?? humanInputChoiceFeedback(resolutionAnswer, actionChoices),
        operationKey: `${resolutionClaim.idempotency_key}:resume_original` });
    }

    if (payload.original_job_id && payload.review_type === "partial_work_recovery") {
      const origJob = getJob(payload.original_job_id);
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      const decision = selectedAction;
      handledReviewDecision = true;

      if (!origJob) {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Partial-work recovery could not find original job #${payload.original_job_id}${C.reset}`);
      } else if (decision === "extend") {
        const extension = applyPartialWorkTurnExtension(origJob, {
          humanAnswer: humanInputChoiceFeedback(lastAnswer, actionChoices),
          maxTurnsOverride: payload.suggested_max_turns || null,
          recoveryJobId: job.id,
        });
        await worker._setJobRowStatus(origJob, "queued");
        worker.emit(job.id, `${C.cyan}[human] Partial work for job #${origJob.id} will resume with maxTurns=${extension.maxTurns}${C.reset}`);
      } else if (decision === "commit") {
        // The job ran, locked and scoped its work in the project directory,
        // a subdirectory of the worktree when the project is nested.
        const { cwd: wtPath } = await projectWorktreeAsync(worker.projectDir, origJob.work_item_id);
        const restored = await worker.applyStallStashAsync(origJob, wtPath);
        if (!restored) {
          finalHumanStatus = "failed";
          worker.emit(job.id, `${C.yellow}[human] Partial-work commit requested but no restorable stash was found for job #${origJob.id}${C.reset}`);
        } else {
          const origAttempts = getAttempts(origJob.id);
          const latestOrigAttempt = origAttempts.length > 0 ? origAttempts[origAttempts.length - 1] : null;
          const partialOutput = [
            `Human chose to commit partial work from recovery job #${job.id}.`,
            "",
            restored,
          ].join("\n");
          const partialCommit = await commitRestoredPartialWorkAsync(worker, origJob, latestOrigAttempt ? { id: latestOrigAttempt.id } : null, wtPath, {
            reason: `human partial-work recovery #${job.id}: commit`,
            output: partialOutput,
          });
          if (!partialCommit.committed) {
            finalHumanStatus = "failed";
            worker.emit(job.id, `${C.yellow}[human] Partial-work commit found no in-scope files to commit for job #${origJob.id}${C.reset}`);
          } else {
            if (latestOrigAttempt?.id) setAttemptCommitHash(latestOrigAttempt.id, partialCommit.committedHash);
            storeArtifact({
              work_item_id: origJob.work_item_id,
              job_id: origJob.id,
              attempt_id: latestOrigAttempt?.id || null,
              artifact_type: "response",
              content_long: partialOutput,
            });
            const freshOrigJob = getJob(origJob.id) || origJob;
            const origPayload = worker.parsePayload(freshOrigJob);
            delete origPayload._stall_resume;
            origPayload._assess_only = true;
            origPayload._partial_work_recovery = {
              ...(origPayload._partial_work_recovery || {}),
              recovery_job_id: job.id,
              action: "commit_for_assessment",
              commit_hash: partialCommit.committedHash,
            };
            updateJobPayload(origJob.id, JSON.stringify(origPayload));
            extendJobMaxAttempts(origJob.id, Number(freshOrigJob.attempt_count || origJob.attempt_count || 0) + 1);
            // The operator committed a new candidate for assessment. Its
            // first assessment must not be rejected by an older candidate's
            // exhausted budget, nor does this grant unlimited retries.
            extendAssessmentMaxAttempts(origJob.id, Number(freshOrigJob.assessment_attempt_count || 0) + 1);
            await worker._setJobRowStatus(origJob, "queued");
            worker.emit(job.id, `${C.cyan}[human] Partial work for job #${origJob.id} committed ${partialCommit.committedHash.slice(0, 8)} and queued for assessment${C.reset}`);
          }
        }
      } else if (decision === "revert") {
        const { cwd: wtPath } = await projectWorktreeAsync(worker.projectDir, origJob.work_item_id);
        let dropped = null;
        try {
          dropped = await dropPartialWorkStashAsync(worker, origJob, wtPath);
        } catch {
          dropped = null;
        }
        await worker._setJobRowStatus(origJob, "dead_letter");
        worker.emit(job.id, `${C.yellow}[human] Partial work for job #${origJob.id} discarded${dropped ? ` (${dropped})` : ""}; job dead-lettered${C.reset}`);
        logEvent({
          work_item_id: origJob.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_PARTIAL_WORK_REVERTED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human discarded partial-work stash via recovery job #${job.id}`,
          event_json: JSON.stringify({ recovery_job_id: job.id, stash_ref: dropped }),
        });
      } else {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Partial-work recovery answer was not actionable; expected extend, commit, or revert${C.reset}`);
      }
    }

    if (payload.original_job_id && payload.review_type === "artifact_routing_admin") {
      const origJob = getJob(payload.original_job_id);
      const decision = selectedAction;
      handledReviewDecision = true;
      if (!origJob) {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Artifact-routing review could not find original job #${payload.original_job_id}${C.reset}`);
      } else if (decision === "acknowledge") {
        worker.emit(job.id, `${C.cyan}[human] Artifact-routing failure for job #${origJob.id} acknowledged; rerun after correcting runtime configuration${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_REVIEW_RESOLVED,
          actor_type: resolutionActorType,
          message: `${resolutionActorLabel} acknowledged artifact-routing failure via admin review job #${job.id}`,
        });
      } else {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Artifact-routing review answer was not actionable; expected acknowledge${C.reset}`);
      }
    }

    // Work-item disposition gates have no original job: the answer acts on
    // the failed or merge-deferred work item itself.
    if (isWorkItemDispositionPayload(payload)) {
      handledReviewDecision = true;
      const applied = applyWorkItemDispositionAnswer({
        job,
        payload,
        action: selectedAction,
        answer: resolutionAnswer,
        actorType: resolutionActorType,
        actorLabel: resolutionActorLabel,
      });
      if (!applied.ok && applied.keepGateOpen) {
        // The work item still waits on this decision, and prepare may have
        // deleted its branch already: retiring the gate would leave it with
        // no gate at all. Reopen it for another answer.
        const message = `${String(applied.message).replace(/[.\s]+$/, "")}; this gate remains open.`;
        worker.emit(job.id, `${C.yellow}[human] ${message}${C.reset}`);
        completeAttempt(attempt.attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          error_text: message,
        });
        reopenHumanGateResolution({ gateJobId: job.id, leaseToken, error: message });
        worker._releaseWithoutAttemptPenalty(job, leaseToken, "waiting_on_human", { attemptId: attempt.attempt.id });
        leaseReleased = true;
        refreshAndExtractInsights(job.work_item_id);
        return;
      }
      emitWorkItemDispositionResult(worker, job, applied);
      if (!applied.ok) finalHumanStatus = "failed";
    }

    // Merge verification review: pass approves the next automatic merge;
    // fail sends the work item back with the operator's feedback. A merge
    // recovery gate's merge merges now; send_back is its fail.
    if (isMergeVerificationReviewPayload(payload)) {
      handledReviewDecision = true;
      const applied = await applyMergeVerificationReviewAnswer({
        job,
        payload,
        action: selectedAction,
        answer: resolutionAnswer,
        metadata: resolutionMetadata,
        actorType: resolutionActorType,
        actorLabel: resolutionActorLabel,
        projectDir: worker.projectDir,
      });
      if (!applied.ok && applied.keepGateOpen) {
        // The merge failed again: the work item still needs this decision.
        const message = `${String(applied.message).replace(/[.\s]+$/, "")}; this gate remains open.`;
        worker.emit(job.id, `${C.yellow}[human] ${message}${C.reset}`);
        completeAttempt(attempt.attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          error_text: message,
        });
        reopenHumanGateResolution({ gateJobId: job.id, leaseToken, error: message });
        worker._releaseWithoutAttemptPenalty(job, leaseToken, "waiting_on_human", { attemptId: attempt.attempt.id });
        leaseReleased = true;
        refreshAndExtractInsights(job.work_item_id);
        return;
      }
      worker.emit(job.id, `${applied.ok ? C.cyan : C.yellow}[human] ${applied.message}${C.reset}`);
      if (!applied.ok) finalHumanStatus = "failed";
    }

    // Post-merge database task: the work item merged while this db job was
    // held. "run" requeues it (it now reads the merged target checkout);
    // "skip" drops it without touching the project database.
    if (payload.original_job_id && payload.review_type === POST_MERGE_DB_TASK_REVIEW_TYPE) {
      handledReviewDecision = true;
      const origJob = getJob(payload.original_job_id);
      if (!origJob) {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Post-merge database gate could not find job #${payload.original_job_id}${C.reset}`);
      } else if (selectedAction === "run") {
        const resume = requestParkedJobResumeAfterGate({
          gateJobId: job.id,
          originalJobId: origJob.id,
          operationKey: `${resolutionClaim.idempotency_key}:resume_original`,
          reason: "post_merge_db_task_run",
        });
        if (!resume.ok) throw new Error(`Post-merge database task resume failed: ${resume.reason}`);
        updateJobPayload(origJob.id, JSON.stringify(releasedPostMergeDbPayload(getJob(origJob.id) || origJob, {
          gateJobId: job.id,
        })));
        worker.emit(job.id, `${C.cyan}[human] Post-merge database task #${origJob.id} released; it runs against the merged checkout${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_POST_MERGE_DB_RELEASED,
          actor_type: resolutionActorType,
          message: `${resolutionActorLabel} released post-merge database task via gate #${job.id}`,
          event_json: JSON.stringify({ gate_job_id: job.id, resume_pending: resume.pending === true }),
        });
      } else if (selectedAction === "skip") {
        const settled = await worker._setJobRowStatus(origJob, "canceled", {
          expectedStatuses: ["waiting_on_human"],
          force: true,
        });
        if (settled === false) {
          finalHumanStatus = "failed";
        } else {
          worker.emit(job.id, `${C.yellow}[human] Post-merge database task #${origJob.id} skipped; the project database was not changed${C.reset}`);
          logEvent({
            work_item_id: job.work_item_id,
            job_id: origJob.id,
            attempt_id: attempt.attempt.id,
            event_type: EVENT_TYPES.JOB_POST_MERGE_DB_SKIPPED,
            actor_type: resolutionActorType,
            message: `${resolutionActorLabel} skipped post-merge database task via gate #${job.id}`,
          });
        }
      } else {
        finalHumanStatus = "failed";
      }
    }

    const reinstate = (provider) => {
      const recovery = payload.provider_reinstatement;
      if (provider && provider === recovery?.provider && reinstateProviderForRun(provider, recovery.failure_id)) {
        worker.emit(job.id, `[human] Reinstated ${provider} for this run`);
      }
    };

    if (payload.original_job_id && BLOCKED_RECOVERY_GATE_KINDS.includes(payload.review_type)) {
      const origJob = getJob(payload.original_job_id);
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      const decision = blockedRecoveryDecisionForAction(selectedAction);
      handledReviewDecision = true;
      const restoreGateDependentsToOriginal = () => {
        if (!origJob) return 0;
        let rewired = 0;
        for (const dep of getDependents(job.id)) {
          if (rewireDependency(dep.job_id, job.id, origJob.id, dep.dependency_kind)) rewired++;
        }
        return rewired;
      };

      if (!origJob) {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Blocked recovery could not find original job #${payload.original_job_id}${C.reset}`);
      } else if (decision === "retry") {
        const restoredDependents = restoreGateDependentsToOriginal();
        const origPayload = worker.parsePayload(origJob);
        const retryingVerification = origPayload._verification_blocked?.type === "verification_blocked";
        // Retry rechecks the blocked phase, including restored source evidence.
        // Restarting development requires the separate replan choice.
        const retryingAssessment = retryingVerification && origPayload._assess_only === true;
        if (retryingVerification) {
          delete origPayload._verification_blocked;
        }
        // A bare choice ("retry") is a decision, not guidance: say so instead
        // of pasting the word into the task as if it were instructions. The
        // guidance is what follows the choice ("retry: fix the import path").
        const guidance = humanInputChoiceFeedback(lastAnswer, actionChoices);
        const bareRetry = !guidance;
        const recoveryNote = [
          `Blocked recovery from human_input job #${job.id}:`,
          bareRetry ? "The operator chose retry without new instructions." : guidance,
        ].join("\n");
        // A restored runner needs a fresh bounded verification attempt, not
        // a rewrite of an implementation task that never started. Operator
        // text on an assessment retry is recorded below, never pasted into
        // the task: code guidance goes through replan.
        if (!retryingVerification || (!bareRetry && !retryingAssessment)) {
          if (typeof origPayload.task_spec === "string" && origPayload.task_spec.trim()) {
            origPayload.task_spec = `${origPayload.task_spec.trim()}\n\nBLOCKED RECOVERY GUIDANCE:\n${recoveryNote}`;
          } else {
            origPayload.task_spec = recoveryNote;
          }
        }
        origPayload._blocked_recovery = {
          ...(origPayload._blocked_recovery || {}),
          recovery_job_id: job.id,
          action: "retry",
          human_answer: String(lastAnswer || ""),
          bare_retry: bareRetry,
          // Which work the retry replays; a failed reassessment of an
          // unchanged candidate still earns its ordinary fix.
          retry_scope: retryingAssessment
            ? BLOCKED_RECOVERY_RETRY_SCOPES.ASSESSMENT
            : BLOCKED_RECOVERY_RETRY_SCOPES.IMPLEMENTATION,
        };
        if (retryingAssessment) {
          reinstate(payload.provider_reinstatement?.provider);
          // Restore the runner/provider and reassess the preserved candidate.
          // An operator-authorized retry needs one fresh assessment slot, but
          // must not replay the implementation or consume its attempt budget.
          extendAssessmentMaxAttempts(origJob.id, Number(origJob.assessment_attempt_count || 0) + 1);
          updateJobPayload(origJob.id, JSON.stringify(origPayload));
        } else {
          // An implementation-scope retry replays the implementation: an
          // earlier phase's assess-only state must not turn it into a
          // reassessment that is then judged as the failed retry.
          beginJobRetryGeneration(origJob.id, {
            payload: resetJobPayloadForReexecution(origPayload),
            attemptBudget: getIntSetting(SETTING_KEYS.DEFAULT_MAX_ATTEMPTS, 3),
          });
        }
        await worker._setJobRowStatus(origJob, "queued");
        worker.emit(job.id, `${C.cyan}[human] Blocked job #${origJob.id} queued for retry with human guidance${restoredDependents ? `; restored ${restoredDependents} dependent(s) to the retried job` : ""}${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_UNBLOCKED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human requested blocked-job retry via job #${job.id}`,
          event_json: JSON.stringify({ recovery_job_id: job.id, answer: lastAnswer }),
        });
      } else if (decision === "replan") {
        restoreGateDependentsToOriginal();
        const emitFn = (msg) => worker.emit(job.id, msg);
        const blockContext = blockedRecoveryReplanContext(payload);
        processVerdict(origJob, {
          verdict: "needs_replan",
          confidence: "high",
          reasons: [`Human requested replan for blocked job via recovery job #${job.id}: ${humanInputChoiceFeedback(lastAnswer, actionChoices) || "(no details)"}`],
          spawn_jobs: [],
          human_questions: [],
          ...(blockContext ? { _replan_block_context: blockContext } : {}),
        }, {
          emit: emitFn,
          autoApprove: worker.autoApprove,
          humanApprovedReplan: true,
          replanTrigger: REPLAN_TRIGGERS.OPERATOR_BLOCKED_RECOVERY,
        });
        worker.emit(job.id, `${C.cyan}[human] Blocked job #${origJob.id} routed to replan${C.reset}`);
      } else if (decision === "skip") {
        await worker._setJobRowStatus(origJob, "canceled");
        worker.emit(job.id, `${C.yellow}[human] Blocked recovery skipped job #${origJob.id}${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_REVIEW_SKIPPED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human skipped blocked job via recovery job #${job.id}`,
        });
      } else if (decision === "waive") {
        // Release dependents only after the accepted candidate is durable.
        // Any Git failure reopens this gate with the candidate intact.
        await finalizeWaivedJobWork(worker, origJob, { gateId: job.id });
        await worker._setJobRowStatus(origJob, "succeeded");
        setAssessmentLifecycle(origJob.id, "assessment_waived", { completed: true });
        const origPayload = worker.parsePayload(origJob);
        worker.emit(job.id, `${C.yellow}[human] Blocked recovery explicitly waived failed verification for job #${origJob.id}${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_REVIEW_SKIPPED,
          actor_type: resolutionActorType,
          message: `${resolutionActorLabel} explicitly waived blocked verification via recovery job #${job.id}`,
          event_json: JSON.stringify({
            human_resolution: "explicit_waiver",
            resolution_job_id: job.id,
            verification_failure_class: payload.verification_failure_class || null,
            verification_plan: origPayload._verification_plan_invalid || null,
            assessor_verdict_preserved: origJob.assessor_verdict,
            assessor_confidence_preserved: origJob.assessor_confidence || null,
          }),
        });
      } else if (decision === "fail") {
        restoreGateDependentsToOriginal();
        await worker._setJobRowStatus(origJob, "failed");
        worker.emit(job.id, `${C.yellow}[human] Blocked recovery failed job #${origJob.id}${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_REVIEW_RESOLVED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human failed blocked job via recovery job #${job.id}`,
        });
      } else {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Blocked recovery answer was not actionable; expected one of: ${actionChoices.join(", ")}${C.reset}`);
      }
    }

    if (payload.original_job_id && DEAD_LETTER_RECOVERY_REVIEW_TYPES.has(payload.review_type)) {
      const origJob = getJob(payload.original_job_id);
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      // The gate's action is the decision; a provider route is its own choice
      // (`retry:claude`), never a word found in the text.
      const decision = selectedAction === "skip" || selectedAction === "fail"
        ? { action: selectedAction, provider: null }
        : { action: "retry", provider: selectedAction.startsWith("retry:") ? selectedAction.slice("retry:".length) : null };
      handledReviewDecision = true;

      if (decision.action === "skip") {
        if (origJob) {
          await worker._setJobRowStatus(origJob, "canceled");
        }
        worker.emit(job.id, `${C.yellow}[human] Dead-letter recovery skipped original job #${payload.original_job_id}; dependent job(s) can proceed${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: payload.original_job_id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_DEAD_LETTER_RECOVERY_SKIP,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human chose to skip dead-lettered job via recovery job #${job.id}`,
        });
      } else if (decision.action === "retry" && origJob) {
        const origPayload = worker.parsePayload(origJob);
        const retryPayload = buildDeadLetterRetryPayload(origJob, origPayload, humanInputChoiceFeedback(lastAnswer, actionChoices), job.id, worker.projectDir, {
          recoveryType: payload.review_type,
          providerOverride: decision.provider || null,
          failureRepeatKey: payload.failure_repeat_key || null,
        });
        const { job: retryJob, reused: reusedRetryJob } = createHumanGateEffectJob({
          gateJobId: job.id,
          resolutionClaim,
          operationType: "dead_letter_retry",
          job: {
            work_item_id: job.work_item_id,
            job_type: origJob.job_type,
            title: `Retry: ${origJob.title.slice(0, 80)}`,
            parent_job_id: origJob.id,
            priority: "urgent",
            model_tier: origJob.model_tier || "standard",
            reasoning_effort: origJob.reasoning_effort || "medium",
            provider: decision.provider || providerForAffinityRoute(
              origJob,
              origJob.job_type,
              PROVIDER_AFFINITY_ROUTES.REPLACEMENT_RETRY,
            ),
            token_budget_input: origJob.token_budget_input || null,
            token_budget_output: origJob.token_budget_output || null,
            context_budget_chars: origJob.context_budget_chars || null,
            max_attempts: origJob.max_attempts || null,
            payload_json: JSON.stringify(retryPayload),
            planner_complexity_score: origJob.planner_complexity_score ?? null,
            planner_risk_score: origJob.planner_risk_score ?? null,
            planner_context_score: origJob.planner_context_score ?? null,
            planner_failure_cost_score: origJob.planner_failure_cost_score ?? null,
          },
          configure(createdRetryJob) {
            for (const dep of incomingDependenciesForRecoveryRetry(origJob, origPayload)) {
              addDependency(createdRetryJob.id, dep.depends_on_job_id, dep.dependency_kind || "hard");
            }
            for (const dep of getDependents(job.id)) {
              rewireDependency(dep.job_id, job.id, createdRetryJob.id, dep.dependency_kind);
            }
          },
        });
        reinstate(decision.provider);
        const dependents = getDependents(retryJob.id);
        // The retry carries the work from here; its dependents were rewired
        // above. Left in dead letter, the original reads as a failed job on
        // every surface (the phone shows "failed") after the retry succeeded.
        if (origJob.status === "dead_letter") {
          await worker._setJobRowStatus(origJob, "canceled");
          getDb().prepare(`UPDATE jobs SET last_error = ?, updated_at = ? WHERE id = ?`)
            .run(`Superseded by retry job #${retryJob.id}`, new Date().toISOString(), origJob.id);
        }
        worker.emit(job.id, `${C.cyan}[human] Dead-letter recovery ${reusedRetryJob ? "reused" : "spawned"} retry job #${retryJob.id}${decision.provider ? ` on ${decision.provider}` : ""}; rewired ${dependents.length} dependent(s)${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: origJob.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_DEAD_LETTER_RETRY_SPAWNED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human recovery job #${job.id} spawned retry job #${retryJob.id}${decision.provider ? ` on ${decision.provider}` : ""}`,
          event_json: JSON.stringify({
            recovery_job_id: job.id,
            retry_job_id: retryJob.id,
            provider: decision.provider || null,
            rewired_dependents: dependents.map((dep) => dep.job_id),
            answer: lastAnswer,
          }),
        });
      } else if (decision.action === "fail") {
        worker.emit(job.id, `${C.yellow}[human] Dead-letter recovery confirmed failure of original job #${payload.original_job_id}; no retry was created${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: payload.original_job_id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_DEAD_LETTER_RECOVERY_FAILED,
          actor_type: resolutionActorType,
          message: `${resolutionActorLabel} confirmed dead-lettered job failure via recovery job #${job.id}`,
        });
      } else {
        finalHumanStatus = "failed";
        worker.emit(job.id, `${C.yellow}[human] Dead-letter recovery did not produce a retry; keeping dependent job(s) blocked${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: payload.original_job_id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_DEAD_LETTER_RECOVERY_FAILED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Human recovery job #${job.id} did not provide an actionable retry`,
        });
      }
    }
    if (!handledReviewDecision && payload.original_job_id && payload.review_type && payload.review_type !== "clarification") {
      const origJob = getJob(payload.original_job_id);
      const answers = extractHumanAnswers(output);
      const lastAnswer = extractLatestActionableHumanAnswerText(answers);
      const exactAction = selectedAction;
      const reviewDecision = exactAction === "retry_assessment"
        ? "retry"
        : (exactAction === "explicit_waiver"
          ? "skip"
          : exactAction);
      const assessmentReview = ASSESSMENT_REVIEW_TYPES.has(payload.review_type);
      if (origJob && !REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES.has(origJob.status)) {
        handledReviewDecision = true;
        cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
        worker.emit(job.id, `${C.yellow}[human] Ignored stale review gate #${job.id}; original job #${origJob.id} is already ${origJob.status}${C.reset}`);
      } else if (origJob) {
        if (reviewDecision === "pass" && !hasImplementationAttempts(origJob.id)) {
          // Older persisted gates may still advertise "pass" for an implementation
          // that failed before creating an attempt. Preserve the operator's ability
          // to unblock the graph, but record it as an explicit execution waiver --
          // never as evidence that unexecuted work passed assessment. Attempt
          // rows are checked (not attempt_count, which scope-parking decrements)
          // so a job that genuinely executed keeps its ordinary pass path.
          handledReviewDecision = true;
          const settled = await worker._setJobRowStatus(origJob, "succeeded", {
            expectedStatuses: [...REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES],
            force: true,
          });
          if (settled !== false) {
            setAssessmentLifecycle(origJob.id, "assessment_waived", { completed: true });
            cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
            worker.emit(job.id, `${C.yellow}[human] Unexecuted job #${origJob.id} was explicitly waived; it was not marked passed${C.reset}`);
            logEvent({
              work_item_id: job.work_item_id,
              job_id: origJob.id,
              attempt_id: attempt.attempt.id,
              event_type: EVENT_TYPES.JOB_REVIEW_SKIPPED,
              actor_type: resolutionActorType,
              message: `${resolutionActorLabel} pass action on unexecuted job was recorded as an explicit waiver via job #${job.id}`,
              event_json: JSON.stringify({
                human_resolution: "explicit_waiver",
                resolution_job_id: job.id,
                assessor_verdict_preserved: origJob.assessor_verdict,
                assessor_confidence_preserved: origJob.assessor_confidence || null,
                assessor_state_version: getJob(origJob.id)?.state_version || origJob.state_version || 0,
              }),
            });
          }
        } else if (reviewDecision === "pass") {
          handledReviewDecision = true;
          const settled = await worker._setJobRowStatus(origJob, "succeeded", {
            expectedStatuses: [...REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES],
            force: true,
          });
          if (settled !== false) {
            if (assessmentReview) {
              setAssessmentLifecycle(origJob.id, "assessment_waived", { completed: true });
            }
            cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
            worker.emit(job.id, `${C.green}[human] Review accepted job #${origJob.id}; assessor verdict preserved as ${origJob.assessor_verdict}${C.reset}`);
            logEvent({
              work_item_id: job.work_item_id,
              job_id: origJob.id,
              attempt_id: attempt.attempt.id,
              event_type: EVENT_TYPES.JOB_REVIEW_RESOLVED,
              actor_type: resolutionActorType,
              message: `${resolutionActorLabel} review accepted original job via job #${job.id}; assessor verdict preserved`,
              event_json: JSON.stringify({
                human_resolution: "pass",
                resolution_job_id: job.id,
                assessor_verdict_preserved: origJob.assessor_verdict,
                assessor_confidence_preserved: origJob.assessor_confidence || null,
                assessor_state_version: getJob(origJob.id)?.state_version || origJob.state_version || 0,
              }),
            });
          }
        } else if (reviewDecision === "fail") {
          handledReviewDecision = true;
          const settled = await worker._setJobRowStatus(origJob, "failed", {
            expectedStatuses: [...REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES],
            force: true,
          });
          if (settled !== false) {
            if (assessmentReview) {
              setAssessmentLifecycle(origJob.id, "assessment_failed", { completed: true });
            }
            cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
            worker.emit(job.id, `${C.yellow}[human] Review failed job #${origJob.id}${C.reset}`);
            logEvent({
              work_item_id: job.work_item_id,
              job_id: origJob.id,
              attempt_id: attempt.attempt.id,
              event_type: EVENT_TYPES.JOB_REVIEW_RESOLVED,
              actor_type: resolutionActorType,
              message: `${resolutionActorLabel} review rejected original job via job #${job.id}; assessor verdict preserved`,
              event_json: JSON.stringify({
                human_resolution: "fail",
                resolution_job_id: job.id,
                assessor_verdict_preserved: origJob.assessor_verdict,
                assessor_confidence_preserved: origJob.assessor_confidence || null,
                assessor_state_version: getJob(origJob.id)?.state_version || origJob.state_version || 0,
              }),
            });
          }
        } else if (assessmentReview && exactAction === "send_back") {
          handledReviewDecision = true;
          const next = resetJobPayloadForReexecution(worker.parsePayload(origJob));
          next.instructions = [next.instructions || next.task_spec || origJob.title,
            `Review gate #${job.id} returned this job for fixes:`, payload.context,
            resolutionMetadata?.operator_feedback || resolutionMetadata?.feedback || humanInputChoiceFeedback(lastAnswer, actionChoices),
          ].filter(Boolean).join("\n\n");
          beginJobRetryGeneration(origJob.id, { payload: next });
          const resumed = requestParkedJobResumeAfterGate({ gateJobId: job.id, originalJobId: origJob.id,
            operationKey: `${resolutionClaim.idempotency_key}:resume_original`, reason: "send_back" });
          if (!resumed.ok) throw new Error(`Developer repair resume failed: ${resumed.reason}`);
          cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
        } else if (assessmentReview && reviewDecision === "retry") {
          cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
          pendingReviewGatesAlreadyCanceled = true;
          const nextAssessmentAttempt = Number(origJob.assessment_attempt_count || 0) + 1;
          extendAssessmentMaxAttempts(origJob.id, nextAssessmentAttempt);
          const origPayload = worker.parsePayload(origJob);
          origPayload._assess_only = true;
          updateJobPayload(origJob.id, JSON.stringify(origPayload));
          setAssessmentLifecycle(origJob.id, "assessment_unavailable", {
            error: `Human requested another assessment via gate #${job.id}`,
          });
          const resume = requestParkedJobResumeAfterGate({
            gateJobId: job.id,
            originalJobId: origJob.id,
            operationKey: `${resolutionClaim.idempotency_key}:resume_original`,
            reason: "retry_assessment",
          });
          if (!resume.ok) throw new Error(`Assessment retry resume failed: ${resume.reason}`);
          handledReviewDecision = true;
          worker.emit(
            job.id,
            resume.pending
              ? `${C.cyan}[human] Recorded assessment-only retry #${nextAssessmentAttempt} for job #${origJob.id}; it will requeue after the old lease settles${C.reset}`
              : `${C.cyan}[human] Queued assessment-only retry #${nextAssessmentAttempt} for job #${origJob.id}${C.reset}`,
          );
          logEvent({
            work_item_id: job.work_item_id,
            job_id: origJob.id,
            attempt_id: attempt.attempt.id,
            event_type: EVENT_TYPES.JOB_REVIEW_RETRY_ASSESSMENT,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Human requested assessment-only retry #${nextAssessmentAttempt} via job #${job.id}`,
          });
        } else if (reviewDecision === "replan") {
          handledReviewDecision = true;
          cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
          const emitFn = (msg) => worker.emit(job.id, msg);
          processVerdict(origJob, {
            verdict: "needs_replan",
            confidence: "high",
            reasons: [`Human requested replan via review job #${job.id}`],
            spawn_jobs: [],
            human_questions: [],
          }, {
            emit: emitFn,
            autoApprove: worker.autoApprove,
            humanApprovedReplan: true,
            replanTrigger: REPLAN_TRIGGERS.OPERATOR_REVIEW,
          });
        } else if (reviewDecision === "skip") {
          handledReviewDecision = true;
          const targetStatus = assessmentReview ? "succeeded" : "canceled";
          const settled = await worker._setJobRowStatus(origJob, targetStatus, {
            expectedStatuses: [...REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES],
            force: true,
          });
          if (settled !== false) {
            if (assessmentReview) {
              setAssessmentLifecycle(origJob.id, "assessment_waived", { completed: true });
            }
            cancelPendingReviewGatesForOriginal(origJob.id, { exceptJobId: job.id });
            worker.emit(job.id, `${C.yellow}[human] Review explicitly waived for job #${origJob.id}${C.reset}`);
            logEvent({
              work_item_id: job.work_item_id,
              job_id: origJob.id,
              attempt_id: attempt.attempt.id,
              event_type: EVENT_TYPES.JOB_REVIEW_SKIPPED,
              actor_type: resolutionActorType,
              message: `${resolutionActorLabel} explicitly waived review via job #${job.id}`,
              event_json: JSON.stringify({
                human_resolution: "explicit_waiver",
                resolution_job_id: job.id,
                assessor_verdict_preserved: origJob.assessor_verdict,
                assessor_confidence_preserved: origJob.assessor_confidence || null,
                assessor_state_version: getJob(origJob.id)?.state_version || origJob.state_version || 0,
              }),
            });
          }
        }
      }
      if (!handledReviewDecision && actionChoices.length > 0) {
        finalHumanStatus = "failed";
        worker.emit(
          job.id,
          `${C.yellow}[human] Review type ${payload.review_type} has no registered action handler; keeping the gate open${C.reset}`,
        );
      }
    }

    // Untyped clarification jobs may resume their origin after collecting
    // free-form input. Typed review/recovery gates must resolve through an
    // explicit action branch above; silently requeueing an unknown action is
    // what turns a malformed or stale review contract into a human-input loop.
    if (payload.original_job_id && !handledReviewDecision && payload.review_type === "clarification") {
      const origJob = getJob(payload.original_job_id);
      const unblockable = new Set(["waiting_on_human", "waiting_on_review", "blocked", "awaiting_assessment"]);
      if (origJob && unblockable.has(origJob.status)) {
        const answers = extractHumanAnswers(output);
        const lastAnswer = extractLatestActionableHumanAnswerText(answers);
        const origPayload = worker.parsePayload(origJob);
        const guidance = {
          human_job_id: job.id,
          answered_at: new Date().toISOString(),
          answer: String(lastAnswer || "").slice(0, 2000),
        };
        origPayload._human_clarifications = [
          ...(Array.isArray(origPayload._human_clarifications) ? origPayload._human_clarifications : []),
          guidance,
        ].slice(-3);
        if (typeof origPayload.task_spec === "string" && origPayload.task_spec.trim()) {
          origPayload.task_spec = [
            origPayload.task_spec.trim(),
            `HUMAN CLARIFICATION (job #${job.id}):`,
            guidance.answer || "(no additional guidance)",
          ].join("\n\n");
        }
        resetJobPayloadForReexecution(origPayload);
        beginJobRetryGeneration(origJob.id, {
          payload: origPayload,
          attemptBudget: getIntSetting(SETTING_KEYS.DEFAULT_MAX_ATTEMPTS, 3),
        });
        const resume = requestParkedJobResumeAfterGate({
          gateJobId: job.id,
          originalJobId: origJob.id,
          operationKey: `${resolutionClaim.idempotency_key}:resume_original`,
          reason: "human_clarification",
        });
        if (!resume.ok) throw new Error(`Human clarification resume failed: ${resume.reason}`);
        worker.emit(
          job.id,
          resume.pending
            ? `${C.cyan}[human] Recorded resume for job #${origJob.id}; it will requeue after the old lease settles${C.reset}`
            : `${C.cyan}[human] Unblocked job #${origJob.id} - requeued${C.reset}`,
        );
      }
    }
    if (
      handledReviewDecision
      && !pendingReviewGatesAlreadyCanceled
      && payload.original_job_id
      && payload.review_type
    ) {
      cancelPendingReviewGatesForOriginal(payload.original_job_id, { exceptJobId: job.id });
    }
    if (finalHumanStatus === "failed") {
      const failureMessage = actionFailureMessage || "The selected action could not be applied.";
      completeAttempt(attempt.attempt.id, {
        status: "failed",
        duration_ms: Date.now() - startTime,
        output_chars: (output || "").length,
        error_text: failureMessage,
      });
      const reopened = handledReviewDecision && reopenUnappliedHumanGate({
        gateJobId: job.id,
        leaseToken,
        error: failureMessage,
      });
      const askedAgain = Boolean(reopened && reaskAfterActionFailure);
      if (reopened) {
        worker.emit(job.id, `${C.yellow}[human] ${failureMessage} The original work is still parked, so the gate remains open.${askedAgain ? " Asking again." : ""}${C.reset}`);
        worker._releaseWithoutAttemptPenalty(job, leaseToken, askedAgain ? "queued" : "waiting_on_human", { attemptId: attempt.attempt.id });
        leaseReleased = true;
      } else {
        supersedeHumanGate(job.id, `${failureMessage} The gate no longer applies safely.`);
        worker._releaseLease(job, leaseToken, "failed");
        leaseReleased = true;
      }
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        event_type: EVENT_TYPES.JOB_HUMAN_RESOLUTION_FAILED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `${failureMessage} ${reopened ? "Gate reopened for retry." : "Gate retired because replay was not safe."}`,
        event_json: JSON.stringify({ gate_reopened: Boolean(reopened), asked_again: askedAgain }),
      });
      refreshAndExtractInsights(job.work_item_id);
      return;
    }
    // Keep the job row self-contained for startup context and other durable
    // consumers. Human-input execution used to persist only an artifact and
    // the typed gate resolution, while those consumers read result_json.
    // Preserve the structured envelope (including unattended provenance) so
    // automatic policy decisions cannot later masquerade as human guidance.
    setJobResult(job.id, Object.keys(outputEnvelope).length > 0
      ? outputEnvelope
      : { answer: String(output || "") });
    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.attempt.id,
      artifact_type: "response",
      content_long: output || "(human input collected)",
    });
    completeAttempt(attempt.attempt.id, {
      status: "succeeded",
      duration_ms: Date.now() - startTime,
      output_chars: (output || "").length,
    });
    const resolutionCompleted = completeHumanGateResolution({
      gateJobId: job.id,
      leaseToken,
      resolution: {
        action: resolutionClaim.action,
        // A text gate's resolution carries every collected answer; a closed
        // gate's carries the answer that selected its action.
        answer: String((selectedAction === "respond" ? collectedHumanAnswerText(resolutionAnswers) : resolutionAnswer) || "").slice(0, 4000),
        attempt_id: attempt.attempt.id,
        unattended: outputEnvelope.unattended === true,
        source: outputEnvelope.source || "human",
      },
    });
    if (!resolutionCompleted.ok) {
      throw new Error(`Human gate completion failed: ${resolutionCompleted.reason}`);
    }
    deliveredAnswerApplied = true;
    const humanLeaseReleased = releaseHumanLease(finalHumanStatus);
    if (humanLeaseReleased === false) {
      worker.emit(job.id, `${C.yellow}[human] Ignored stale answer for review job #${job.id}; its lease was already closed${C.reset}`);
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.attempt.id,
        event_type: EVENT_TYPES.JOB_HUMAN_RESOLUTION_FAILED,
        actor_type: EVENT_ACTORS.WORKER,
        message: "Ignored human-input resolution because the gate lease was already closed",
      });
      refreshAndExtractInsights(job.work_item_id);
      return;
    }
    refreshAndExtractInsights(job.work_item_id);
    } catch (postErr) {
      const message = postErr instanceof Error ? postErr.message : String(postErr);
      deliveredAnswerFailure = message;
      completeAttempt(attempt.attempt.id, {
        status: "failed",
        duration_ms: Date.now() - startTime,
        output_chars: (output || "").length,
        error_text: `Post-answer resolution failed: ${message}`,
      });
      const reopened = reopenUnappliedHumanGate({
        gateJobId: job.id,
        leaseToken,
        error: `Post-answer resolution failed: ${message}`,
      });
      const askedAgain = Boolean(reopened && reaskAfterActionFailure);
      if (reopened) {
        worker.emit(job.id, `${C.yellow}[human] Post-answer resolution failed before the original work changed; the gate remains open for retry: ${message}${askedAgain ? " Asking again." : ""}${C.reset}`);
      } else {
        worker.emit(job.id, `${C.yellow}[human] Post-answer resolution failed after the original work changed; retired the gate to avoid replaying a possibly applied action: ${message}${C.reset}`);
        supersedeHumanGate(job.id, `Post-answer resolution failed after state change: ${message}`);
      }
      try {
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.attempt.id,
          event_type: EVENT_TYPES.JOB_HUMAN_RESOLUTION_FAILED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Post-answer human-input resolution failed after attempt success; ${reopened ? "gate reopened" : "gate retired after original state changed"}: ${message}`,
          event_json: JSON.stringify({ gate_reopened: Boolean(reopened), asked_again: askedAgain }),
        });
      } catch {
        // The original answer is already recorded; audit logging is best-effort.
      }
      if (!leaseReleased) {
        try {
          if (reopened) {
            worker._releaseWithoutAttemptPenalty(job, leaseToken, askedAgain ? "queued" : "waiting_on_human", { attemptId: attempt.attempt.id });
          } else {
            worker._releaseLease(job, leaseToken, "failed");
          }
        } catch { /* best-effort terminal settlement */ }
      }
      try { refreshAndExtractInsights(job.work_item_id); } catch { /* best effort */ }
    }
  } catch (err) {
    deliveredAnswerFailure = err?.message || String(err);
    if (worker._handleDeterministicInterruption(job, attempt.attempt.id, startTime, leaseToken, err)) {
      return;
    }

    completeAttempt(attempt.attempt.id, {
      status: "failed",
      duration_ms: Date.now() - startTime,
      error_text: err.message,
    });
    if (err?.code === APPROVAL_POLICY_FAIL_CLOSED_CODE) {
      let gatePayload = {};
      try { gatePayload = JSON.parse(job.payload_json || "{}"); } catch { /* legacy payload */ }
      const closed = failClosedUnattendedGate(job, gatePayload, { message: err.message });
      worker._releaseLease(job, leaseToken, "failed");
      worker.emit(job.id, `${C.red}[human] ${err.message}${closed.failedOriginalId ? ` Failed parked job #${closed.failedOriginalId}.` : ""}${C.reset}`);
      refreshAndExtractInsights(job.work_item_id);
    } else {
      reopenHumanGateResolution({
        gateJobId: job.id,
        leaseToken,
        error: err.message,
      });
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "waiting_on_human", { attemptId: attempt.attempt.id });
    }
  } finally {
    if (deliveredAnswerReservation) {
      try {
        completeDeliveredHumanAnswerReservation({
          ...deliveredAnswerReservation,
          accepted: deliveredAnswerApplied,
          reason: deliveredAnswerFailure || (deliveredAnswerApplied ? null : "owner_transition_not_applied"),
        });
      } catch {
        // The reservation stays durable for projection/reconciliation; worker
        // completion must not be replaced by relay bookkeeping failure.
      }
    }
  }
}
