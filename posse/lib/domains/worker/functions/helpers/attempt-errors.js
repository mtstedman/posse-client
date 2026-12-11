import { preserveWorkForResume } from "./preserved-work-resume.js";
import { BUDGET_PAUSED } from "../../../../catalog/admission-budget.js";
import { isBudgetPaused } from "../../../queue/functions/admission-budget.js";
import { linkFailedAttemptSnapshot } from "./failed-attempt-recovery.js";
// lib/domains/worker/functions/helpers/attempt-errors.js
//
// Execute-attempt error taxonomy extracted from worker.js:
// deterministic interruptions, retryable interruptions, and catastrophic errors.

import { abandonJobScopeExpansionRequest, completeAttempt, decrementAttemptCount, flagStallResume, getAttempts, getJob, getWorkItem, incrementAndCreateAttempt, incrementAttemptCount, logEvent, listJobsByWorkItem, setJobError, settleJobScopeExpansionAttempt, storeArtifact, updateJobPayload, updateJobProvider } from "../../../queue/functions/index.js";
import { parseJobPayload } from "../../../queue/functions/payload.js";
import { C } from "../../../../shared/format/functions/colors.js";
import { getProviderBackoff, getProviderName, getProviderRateLimitState, pauseProvider } from "../../../providers/functions/provider.js";
import { providerRoleForJobType } from "../../../providers/functions/roles.js";
import { providerErrorSource } from "../../../providers/functions/shared/api-resilience.js";
import { runtimeKillCanEscalate } from "../../../scheduler/functions/runtime-escalation.js";
import { log } from "../../../../shared/telemetry/functions/logging/logger.js";
import { isAbortError } from "../../../runtime/functions/yield.js";
import { buildFailureDiagnosticsArtifact, currentExecutionProvider, getErrorDetails, isPermanentProviderConfigError, providerFailureDiagnosticText, retryingAttemptWording } from "./diagnostics.js";
import { refreshAndExtractInsights } from "./insights.js";
import { gitHasChangesAsync } from "../../../git/functions/utils.js";
import { stashDirtyWorktreeAsync } from "../../../git/functions/worktree.js";
import { activeSiblingWriteLocks, siblingLockSummary } from "../../../queue/functions/sibling-locks.js";
import { siblingJobScopePaths } from "../../../queue/functions/file-locks.js";
import { unfinishedSiblingDirtOwners } from "./worktree-dirty-classification.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { ONESHOT_DEMOTED_TO_PLAN_CODE } from "../../../../catalog/research-routing.js";
import { resolvePendingWholeTaskOneshotScope } from "../../../research/functions/intake-routing.js";
import { PLANNER_CLARIFICATION_REVIEW_TYPE } from "../../../../catalog/tools/planner-clarification.js";
import { ENVIRONMENT_SETUP_REVIEW_TYPE } from "../../../../catalog/tools/environment-setup.js";
import { planCompileIncompleteInAttempt } from "../../../planning/functions/plan-compiler.js";
import { processVerdict } from "./process-verdict.js";
import { linkSiblingDirtyRecoverySnapshot } from "./sibling-dirty-recovery.js";
import { snapshotAndResetSharedWorktreeAsync } from "./shared-worktree-reset.js";
import { harnessSetupFaultCode, settleHarnessSetupFault } from "./harness-setup-fault.js";
import { isLongProviderPause, isProviderQuotaBackoff, MAX_PROVIDER_ERROR_REQUEUES, MAX_PROVIDER_PAUSED_BOUNCES, MAX_PROVIDER_QUOTA_PAUSES, planProviderPausedRequeue, planProviderQuotaPause, PROVIDER_ERROR_PREFIX, PROVIDER_PAUSED_PREFIX, PROVIDER_QUOTA_PAUSE_PREFIX, providerInterruptionStreak } from "./provider-quota-pause.js";

export const MAX_LIVE_SCOPE_WAIT_INTERRUPTIONS = 3;

export function liveScopeWaitInterruptionDisposition(payload = {}) {
  const count = Math.max(0, Number.parseInt(payload?._scope_wait_interruptions, 10) || 0) + 1;
  return {
    count,
    exhausted: count >= MAX_LIVE_SCOPE_WAIT_INTERRUPTIONS,
    backoffMs: 30_000 * count,
  };
}

function deferInterruptedCleanupIfSiblingLocks(job, label) {
  const siblingLocks = activeSiblingWriteLocks(job);
  if (siblingLocks.length === 0) return false;
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
    actor_type: EVENT_ACTORS.WORKER,
    message: `Deferred ${label} dirty cleanup; ${siblingLocks.length} same-WI job lock(s) still active`,
    event_json: JSON.stringify({ locks: siblingLocks.slice(0, 20) }),
  });
  log.info("worker", `Deferred dirty cleanup for job #${job.id}; active sibling locks: ${siblingLockSummary(siblingLocks)}`);
  return true;
}

// Sibling jobs of the work item share this worktree. Their placeholders,
// locked files and declared scope stay out of this job's stash, so its resume
// cannot collide with them (WI 154 job 2028, 2026-10-01: a shutdown stash
// took a sibling's staged placeholders). null stashes everything.
function ownInterruptedStashPaths(job, dirtyPaths = []) {
  // The shared-reset rule (sweep 5 W1) decides ownership here too: an
  // unfinished sibling that has run owns the dirt in its scope, and one that
  // has run with unknown scope may own any of it, so nothing is stashed.
  const { siblingLocks, unknownScopeIds } = unfinishedSiblingDirtOwners(job, dirtyPaths);
  if (unknownScopeIds.length > 0) return [];
  const siblingPaths = siblingJobScopePaths(job.id, dirtyPaths);
  for (const lock of siblingLocks) siblingPaths.add(lock.path);
  if (siblingPaths.size === 0) return null;
  return dirtyPaths.filter((file) => !siblingPaths.has(file));
}

async function stashInterruptedWork(job, wtPath, label, projectDir = null) {
  if (!wtPath) return false;
  try {
    if (!(await gitHasChangesAsync(wtPath))) return false;
    const mainCwd = projectDir || wtPath;
    if (deferInterruptedCleanupIfSiblingLocks(job, label)) return false;
    try {
      const stashed = await stashDirtyWorktreeAsync(wtPath, mainCwd, `posse: stash from ${label} job #${job.id}`, {
        shouldDefer: () => deferInterruptedCleanupIfSiblingLocks(job, label),
        selectPaths: (dirtyPaths) => ownInterruptedStashPaths(job, dirtyPaths),
      });
      if (stashed) flagStallResume(job.id);
      return stashed;
    } catch (stashErr) {
      // Stash failed (lock timeout, index.lock from the killed child) — the
      // dirty tree is the only copy of the interrupted work. Leave it for the
      // next attempt's setup recovery; never answer a failed capture with an
      // unsnapshotted wipe.
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Left ${label} dirty state in place; stash failed: ${stashErr?.message || String(stashErr)}`,
        event_json: JSON.stringify({ label }),
      });
      return false;
    }
  } catch {
    return false;
  }
}

async function stashWorktreeForFailure(job, wtPath, projectDir) {
  if (!wtPath) return;
  try {
    // Preserve the failed attempt's dirty state to .recovery/ for forensics
    // and reset the worktree clean. Using snapshot-and-reset instead of
    // git stash avoids accumulating orphan stashes across failed jobs.
    // Sibling-owned dirt stays; see snapshotAndResetSharedWorktreeAsync.
    try {
      const { snapshotDir } = await snapshotAndResetSharedWorktreeAsync(job, wtPath, projectDir || wtPath, {
        reason: `failed-job-${job.id}`,
        label: "failed-attempt",
        onMsg: (msg) => {
          logEvent({
            work_item_id: job.work_item_id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_SNAPSHOT_WARNING,
            actor_type: EVENT_ACTORS.WORKER,
            message: msg,
          });
        },
        onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", snapshotDir = null, operationErrors = [] }) => {
          logEvent({
            work_item_id: job.work_item_id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Failed-attempt reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)`,
            event_json: JSON.stringify({
              remaining_paths: remainingPaths,
              operation_errors: operationErrors,
              porcelain: postResetPorcelain,
              snapshot_dir: snapshotDir,
            }),
          });
        },
      });
      linkFailedAttemptSnapshot(job, snapshotDir);
      linkSiblingDirtyRecoverySnapshot({
        workItemId: job.work_item_id,
        snapshotDir,
        jobId: job.id,
        reason: `failed-job-${job.id}`,
        ownerJobIds: [job.id],
      });
    } catch (resetErr) {
      if (resetErr?.snapshotDir) {
        linkFailedAttemptSnapshot(job, resetErr.snapshotDir);
        linkSiblingDirtyRecoverySnapshot({
          workItemId: job.work_item_id,
          snapshotDir: resetErr.snapshotDir,
          jobId: job.id,
          reason: `failed-job-${job.id}-reset-incomplete`,
          ownerJobIds: [job.id],
        });
      }
      // Snapshot refused or failed — leave the dirt for the next attempt's
      // setup recovery rather than wiping the only copy.
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Left failed-attempt dirty state in place; snapshot/reset failed: ${resetErr?.message || String(resetErr)}`,
        event_json: JSON.stringify({ reason: `failed-job-${job.id}` }),
      });
    }
  } catch {
    // ignore
  }
}

function killReasonForPreAttemptError(worker, job, err) {
  if (err?._killReason) return err._killReason;
  if (!isAbortError(err) || job?.id == null) return null;
  const killReason = worker._killReasons?.get?.(job.id) || null;
  if (killReason && err) err._killReason = killReason;
  return killReason;
}

function isNudgeKillReason(reason) {
  return reason === "operator_nudge" || reason === "user_nudge";
}

function isLeaseInterruption(reason) {
  return ["lease_expired", "lease_renew_failed", "session_lease_expired", "session_lease_renew_failed"].includes(reason);
}

function interruptionLabel(reason) {
  return reason === "shutdown" ? "Graceful shutdown" : reason.replaceAll("_", " ");
}

function isOtherAbortInterruption(err) {
  const reason = err?._killReason;
  return Boolean(reason && isAbortError(err)
    && !["user_canceled", "work_item_canceled", "operator_nudge", "user_nudge",
      "runtime_exceeded", "post_merge_closeout_budget"].includes(reason));
}

export const LEASE_LOST_BEFORE_FINALIZATION = "lease lost before finalization";

// Closes this attempt as interrupted only while its row is still `running`;
// a row the normal path already finalized is left untouched. Returns whether
// this call closed it.
function closeRunningAttemptAsLeaseLost(job, attempt, startTime) {
  if (attempt?.id == null) return false;
  const row = getAttempts(job.id).find((candidate) => Number(candidate.id) === Number(attempt.id));
  if (row?.status !== "running") return false;
  completeAttempt(attempt.id, {
    status: "interrupted",
    duration_ms: Date.now() - startTime,
    error_text: LEASE_LOST_BEFORE_FINALIZATION,
  });
  return true;
}

// Binding the paused candidate is an optimisation for the resume. If it
// cannot be bound (git failure, unnamed branch, a scoped path that is not a
// workspace file), the pause must still settle: with no receipt, setup falls
// back to the ordinary dirty-worktree recovery.
async function preserveWorkForResumeBestEffort(job, attempt, wtPath) {
  try {
    await preserveWorkForResume(job, attempt.id, wtPath);
  } catch (error) {
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt?.id || null,
      event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Scope-approval pause left dirty state for setup recovery: ${error?.message || String(error)}`,
    });
  }
}

/**
 * A whole-task one-shot developer whose start-time discovery found no file it
 * may write has already handed its work item to the planner. End its job as
 * canceled, superseded by that plan, before any provider ran: never a failed
 * attempt, a retry or a dead letter.
 */
export function handleOneshotDemotedToPlan(worker, {
  attempt,
  err,
  job,
  leaseToken,
  startTime,
} = {}) {
  if (err?.code !== ONESHOT_DEMOTED_TO_PLAN_CODE) return false;
  if (attempt?.id) {
    completeAttempt(attempt.id, {
      status: "canceled",
      duration_ms: Date.now() - startTime,
      error_text: err.message,
    });
  }
  worker._releaseLease(job, leaseToken, "canceled");
  worker.emit(job.id, `${C.yellow}[oneshot] WI#${job.work_item_id} job #${job.id}: ${err.message}${C.reset}`);
  refreshAndExtractInsights(job.work_item_id);
  worker._cleanupWorktreeIfDone?.(job.work_item_id);
  return true;
}

/**
 * Resolve a whole-task one-shot's pending scope before its job takes a
 * worktree, runs the pre-dev typecheck or freezes a test baseline. When the
 * work item goes to the planner instead, the job ends canceled here, with no
 * attempt: `{ ok: false }` tells the caller to stop.
 */
export async function gatePendingWholeTaskOneshotScope(worker, job, leaseToken, {
  resolve = resolvePendingWholeTaskOneshotScope,
} = {}) {
  if (job?.job_type !== "dev" || parseJobPayload(job)._oneshot_scope_pending !== true) return { ok: true };
  const pending = await resolve(job, { workItem: getWorkItem(job.work_item_id), projectDir: worker.projectDir });
  if (!pending?.demoted) return { ok: true };
  const message = `One-shot demoted to planning (${pending.reason}); plan job #${pending.plan_job_id} owns the work item`;
  worker._releaseLease(job, leaseToken, "canceled");
  worker.emit(job.id, `${C.yellow}[oneshot] WI#${job.work_item_id} job #${job.id}: ${message}${C.reset}`);
  refreshAndExtractInsights(job.work_item_id);
  return { ok: false, demoted: true, plan_job_id: pending.plan_job_id, reason: pending.reason };
}

export async function handlePendingScopeApprovalPause(worker, {
  attempt,
  job,
  startTime,
  wtPath = null,
} = {}) {
  const currentJob = getJob(job?.id);
  const payload = currentJob ? parseJobPayload(currentJob) : {};
  const pending = payload?._pending_scope_request;
  if (
    currentJob?.status !== "waiting_on_human"
    || !pending
    || (pending.attempt_id && Number(pending.attempt_id) !== Number(attempt?.id))
  ) return false;

  if (wtPath && attempt?.id) await preserveWorkForResumeBestEffort(job, attempt, wtPath);

  if (attempt?.id) {
    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: `Paused for scope approval: ${pending.path}`,
    });
  }
  const settled = settleJobScopeExpansionAttempt({
    jobId: job.id,
    attemptId: attempt?.id || null,
  });
  worker?.emit?.(
    job.id,
    `${C.yellow}[scope] WI#${job.work_item_id} job #${job.id}: provider exited after requesting ${pending.path}${settled.finalized ? `; human decision ${settled.decision}` : "; awaiting human decision"}${C.reset}`,
  );
  refreshAndExtractInsights(job.work_item_id);
  worker?._cleanupWorktreeIfDone?.(job.work_item_id);
  return true;
}

function handlePreAttemptInterruption(worker, { job, leaseToken, outerErr }) {
  const killReason = killReasonForPreAttemptError(worker, job, outerErr);
  if (!killReason) return false;

  if (killReason === "user_canceled" || killReason === "work_item_canceled") {
    const cancelMsg = killReason === "work_item_canceled" ? "Canceled with work item" : "Canceled by user";
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: null,
      event_type: killReason === "work_item_canceled" ? EVENT_TYPES.JOB_CANCELED_WITH_WORK_ITEM : EVENT_TYPES.JOB_CANCELED_BY_USER,
      actor_type: EVENT_ACTORS.HUMAN,
      message: `${cancelMsg} during setup`,
    });
    worker._releaseLease(job, leaseToken, "canceled");
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${cancelMsg.toLowerCase()} during setup${C.reset}`);
    refreshAndExtractInsights(job.work_item_id);
    worker._cleanupWorktreeIfDone(job.work_item_id);
    return true;
  }

  if (killReason === "runtime_exceeded") {
    // A setup that repeatedly exceeds its runtime allowance is a harness
    // failure. Unlike shutdown/lease handoff, repeating it is not progress.
    const created = incrementAndCreateAttempt(job.id, leaseToken, "system", "worktree-setup", null, { setupOnly: true });
    if (created) settleHarnessSetupFault(worker, { job, leaseToken, attempt: created.attempt,
      err: outerErr, faultCode: killReason, startTime: Date.now() });
    return true;
  }

  if (killReason === "shutdown" || isLeaseInterruption(killReason) || isOtherAbortInterruption(outerErr)) {
    const reason = interruptionLabel(killReason);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: null,
      event_type: killReason === "shutdown" ? EVENT_TYPES.JOB_SHUTDOWN_INTERRUPTED : EVENT_TYPES.JOB_LEASE_EXPIRED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `${reason} during setup - requeuing`,
    });
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${reason.toLowerCase()} during setup - requeuing${C.reset}`);
    return true;
  }

  if (isNudgeKillReason(killReason)) {
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: null,
      event_type: EVENT_TYPES.OPERATOR_NUDGE_REQUEUED,
      actor_type: EVENT_ACTORS.HUMAN,
      message: "Operator nudged job during setup - requeuing immediately",
    });
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.cyan}[worker] WI#${job.work_item_id} job #${job.id} nudged by operator during setup - requeuing${C.reset}`);
    return true;
  }

  return false;
}

export function handleDeterministicInterruption(worker, job, attemptId, startTime, leaseToken, err) {
  if (!err?._killReason) return false;

  if (err._killReason === "shutdown" || isLeaseInterruption(err._killReason) || isOtherAbortInterruption(err)) {
    const reason = interruptionLabel(err._killReason);
    completeAttempt(attemptId, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: reason,
    });
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attemptId,
      event_type: err._killReason === "shutdown" ? EVENT_TYPES.JOB_SHUTDOWN_INTERRUPTED : EVENT_TYPES.JOB_LEASE_EXPIRED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `${reason} — requeuing`,
    });
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attemptId, readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${reason.toLowerCase()} — requeuing${C.reset}`);
    return true;
  }

  if (err._killReason === "post_merge_closeout_budget") {
    // The closeout drain's budget expired mid-warm. The warm itself is fine —
    // requeue it (slightly deferred so this closeout does not re-pick it) for
    // the next scheduler run instead of burning the single warm attempt.
    completeAttempt(attemptId, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: "Post-merge closeout budget exhausted",
    });
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attemptId,
      event_type: EVENT_TYPES.JOB_RUNTIME_EXCEEDED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: "Post-merge closeout budget exhausted — requeuing",
    });
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attemptId,
      readyAt: new Date(Date.now() + 60_000).toISOString(),
    });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} closeout budget exhausted — requeuing${C.reset}`);
    return true;
  }

  if (err._killReason === "user_canceled" || err._killReason === "work_item_canceled") {
    const cancelMsg = err._killReason === "work_item_canceled" ? "Canceled with work item" : "Canceled by user";
    completeAttempt(attemptId, {
      status: "canceled",
      duration_ms: Date.now() - startTime,
      error_text: cancelMsg,
    });
    worker._releaseLease(job, leaseToken, "canceled");
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${cancelMsg.toLowerCase()}${C.reset}`);
    refreshAndExtractInsights(job.work_item_id);
    worker._cleanupWorktreeIfDone(job.work_item_id);
    return true;
  }

  return false;
}

export async function handleExecuteAttemptError(worker, {
  attempt,
  attemptCount,
  err,
  job,
  leaseToken,
  startTime,
  wtPath,
}, {
  isProviderError,
} = {}) {
  const currentJob = getJob(job.id);

  if (err._killReason === "user_canceled" || err._killReason === "work_item_canceled" || currentJob?.status === "canceled") {
    const canceledByWi = err._killReason === "work_item_canceled" || currentJob?.status === "canceled";
    const cancelMsg = canceledByWi ? "Canceled with work item" : "Canceled by user";

    completeAttempt(attempt.id, {
      status: "canceled",
      duration_ms: Date.now() - startTime,
      error_text: cancelMsg,
    });

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: canceledByWi ? EVENT_TYPES.JOB_CANCELED_WITH_WORK_ITEM : EVENT_TYPES.JOB_CANCELED_BY_USER,
      actor_type: EVENT_ACTORS.HUMAN,
      message: cancelMsg,
    });

    if (currentJob?.status !== "canceled") worker._releaseLease(job, leaseToken, "canceled");
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${cancelMsg.toLowerCase()}${C.reset}`);
    refreshAndExtractInsights(job.work_item_id);
    worker._cleanupWorktreeIfDone(job.work_item_id);
    return;
  }

  // A release is the durable boundary. Cleanup errors after it must not
  // rewrite the attempt or repeat retry/dead-letter side effects.
  if (currentJob?.lease_token !== leaseToken) {
    // The lease can also be reclaimed under a live attempt
    // (requeueExpiredLeases nulls the token but never touches job_attempts).
    // Then the attempt row is still `running` and only boot's orphan sweep
    // would close it, as `failed`. Close it here as interrupted — only while
    // it is still running, so a finalized row is never rewritten — and keep
    // the dirty worktree for the next attempt when nobody else owns the job.
    // No lease release: that boundary is already behind us.
    if (closeRunningAttemptAsLeaseLost(job, attempt, startTime)) {
      const queuedAndUnowned = currentJob?.status === "queued" && currentJob?.lease_owner == null;
      if (queuedAndUnowned) await stashInterruptedWork(job, wtPath, "lease-lost", worker?.projectDir);
    }
    worker.emit(job.id, `${C.yellow}[worker] job #${job.id} lease already released; finalization failed: ${err?.message || err}${C.reset}`);
    return;
  }

  // Compiled children are the planner's durable commit point. A later artifact
  // or settlement failure must not replay the plan and create another wave.
  // Not a commit point: a batch the compiler canceled on its own fail path,
  // and a clarification or environment-setup gate the running attempt asked
  // (the attempt parks on it and continues; nothing was compiled).
  // Nor is a batch whose compile threw part-way: the compiler stamps the plan
  // job when a compile starts and when it completes, and cancels what it had
  // created; a child it could not cancel must not turn the failure into a
  // success. A plan job with no stamp for this attempt keeps the child rule.
  if (["plan", "research", "preflight"].includes(job.job_type) && attempt?.started_at
    && !(job.job_type === "plan" && planCompileIncompleteInAttempt(currentJob || job, attempt))
    && listJobsByWorkItem(job.work_item_id).some((candidate) => (
    Number(candidate.parent_job_id) === Number(job.id)
    && ["plan", "research", "dev", "artificer", "promote", "human_input"].includes(candidate.job_type)
    && String(candidate.created_at || "") >= String(attempt.started_at)
    && candidate.status !== "canceled"
    && !(candidate.job_type === "human_input"
      && [PLANNER_CLARIFICATION_REVIEW_TYPE, ENVIRONMENT_SETUP_REVIEW_TYPE].includes(parseJobPayload(candidate).review_type))
  ))) {
    completeAttempt(attempt.id, {
      status: "succeeded",
      duration_ms: Date.now() - startTime,
    });
    worker._releaseLease(job, leaseToken, "succeeded");
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} planner settlement recovered; existing child jobs will not be replayed${C.reset}`);
    return;
  }

  if (err?.code === BUDGET_PAUSED || isBudgetPaused(job.work_item_id)) {
    completeAttempt(attempt.id, { status: "interrupted", duration_ms: Date.now() - startTime, error_text: "Work-item budget paused" });
    await stashInterruptedWork(job, wtPath, "budget-paused", worker?.projectDir);
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt.id, readyAt: new Date().toISOString() });
    worker.emit(job.id, `WI#${job.work_item_id} budget paused; partial work preserved and attempt not consumed. Use posse budget show ${job.work_item_id}.`);
    return;
  }

  if (await handlePendingScopeApprovalPause(worker, {
    attempt,
    job,
    startTime,
    wtPath,
  })) return;

  let scopeWaitInterruptionExhausted = false;

  // A live scope wait has no provider process left to receive its decision
  // once execution unwinds here. Retire the gate and refund a bounded number
  // of attempts so a late approval cannot mutate a future run, while a
  // deterministically crashing provider still reaches normal failure policy.
  // Entry checks the raw pending rather than jobHasLivePendingScopeRequest:
  // that helper reports false once a decision is recorded, which previously
  // skipped this whole block when the human answered during the provider
  // unwind — leaving a decided pending permanently stuck in the payload.
  const scopeWaitPayload = parseJobPayload(currentJob);
  const scopeWaitPending = scopeWaitPayload?._pending_scope_request;
  if (scopeWaitPending?.live_wait === true && scopeWaitPending.abandoned !== true) {
    const currentPayload = scopeWaitPayload;
    const pending = scopeWaitPending;
    const interruption = liveScopeWaitInterruptionDisposition(currentPayload);
    // A recorded decision must be settled, never abandoned; skip straight to
    // the settle branch instead of asking abandon to reject it.
    const abandoned = pending.decision
      ? { ok: false, code: "scope_request_decided" }
      : abandonJobScopeExpansionRequest({
        jobId: job.id,
        requestId: pending?.id || null,
        attemptId: attempt?.id || null,
        // This attempt is dead: clear the request and gate even when the
        // pending belongs to an older attempt, so no gate is orphaned.
        force: true,
        code: "scope_wait_interrupted",
        message: interruption.exhausted
          ? `The active provider repeatedly exited while waiting for scope approval; job #${job.id} will continue through normal failure accounting.`
          : `The active provider exited while waiting for scope approval; job #${job.id} will retry without an attempt penalty.`,
      });
    if (abandoned?.code === "scope_request_decided") {
      const settled = settleJobScopeExpansionAttempt({
        jobId: job.id,
        attemptId: attempt?.id || null,
      });
      // Whatever the settle outcome, a decided pending must not survive this
      // attempt: nothing later can clear it (abandon refuses decided
      // requests) and every future scope request would bounce off it.
      const residual = parseJobPayload(getJob(job.id));
      if (residual?._pending_scope_request?.decision) {
        const cleared = { ...residual };
        delete cleared._pending_scope_request;
        cleared._scope_request_abandonments = [
          ...(Array.isArray(residual._scope_request_abandonments) ? residual._scope_request_abandonments : []),
          {
            ...residual._pending_scope_request,
            abandoned: true,
            abandon_code: "scope_decided_orphaned",
          },
        ].slice(-20);
        updateJobPayload(job.id, JSON.stringify(cleared));
      }
      if (settled?.decision === "approved" || residual?._pending_scope_request?.decision === "approved") {
        if (wtPath && attempt?.id) await preserveWorkForResumeBestEffort(job, attempt, wtPath);
        completeAttempt(attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          error_text: "Provider exited as live scope approval arrived",
        });
        worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id,
          readyAt: new Date().toISOString(),
        });
        worker.emit(
          job.id,
          `${C.yellow}[scope] WI#${job.work_item_id} job #${job.id}: scope approval arrived as the provider exited; requeuing with the approved grant${C.reset}`,
        );
        return;
      }
      scopeWaitInterruptionExhausted = true;
    } else if (!abandoned?.ok && !["scope_request_stale", "scope_request_job_missing"].includes(abandoned?.code)) {
      scopeWaitInterruptionExhausted = true;
    } else {
      const latest = getJob(job.id);
      updateJobPayload(job.id, JSON.stringify({
        ...parseJobPayload(latest),
        _scope_wait_interruptions: interruption.count,
      }));
    }
    if (scopeWaitInterruptionExhausted || interruption.exhausted) {
      scopeWaitInterruptionExhausted = true;
      worker.emit(
        job.id,
        `${C.red}[scope] WI#${job.work_item_id} job #${job.id}: active scope wait was interrupted ${interruption.count} times; applying normal failure accounting${C.reset}`,
      );
    } else {
      if (attempt?.id) {
        completeAttempt(attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          error_text: "Active scope approval wait interrupted",
        });
      }
      const hasStash = await stashInterruptedWork(job, wtPath, "scope-wait-interrupted", worker?.projectDir);
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id,
        readyAt: new Date(Date.now() + interruption.backoffMs).toISOString(),
      });
      worker.emit(
        job.id,
        `${C.yellow}[scope] WI#${job.work_item_id} job #${job.id}: active scope wait ended before a decision; gate canceled and attempt refunded with ${Math.ceil(interruption.backoffMs / 1000)}s backoff${hasStash ? " (partial work stashed for resume)" : ""}${C.reset}`,
      );
      return;
    }
  }

  if (err?.handoffNeedsReplan === true || err?.code === "HANDOFF_FILE_MATERIALIZATION_FAILED") {
    const message = String(err?.message || "Writing scope could not be materialized");
    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: message,
    });
    setJobError(job.id, message);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: EVENT_TYPES.JOB_ATTEMPT_FAILED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Writing handoff rejected before provider start: ${message}`,
      event_json: JSON.stringify({
        code: err.code,
        path: err.path || null,
        create_roots: err.create_roots || null,
      }),
    });
    processVerdict(currentJob || job, {
      verdict: "needs_replan",
      confidence: "high",
      reasons: [
        `The writing scope is not executable and must be corrected before another provider starts: ${message}`,
      ],
      spawn_jobs: [],
      human_questions: [],
      suggestions: [],
    }, {
      emit: (line) => worker.emit(job.id, line),
      autoApprove: worker.autoApprove,
      leaseToken,
    });
    const replanned = getJob(job.id);
    if (["waiting_on_human", "waiting_on_review"].includes(replanned?.status)) {
      worker._releaseLease(job, leaseToken, replanned.status);
    }
    decrementAttemptCount(job.id);
    worker.emit(
      job.id,
      `${C.yellow}[handoff] WI#${job.work_item_id} job #${job.id}: rejected unsatisfiable scope before provider execution; routed to deterministic replan${C.reset}`,
    );
    refreshAndExtractInsights(job.work_item_id);
    worker._cleanupWorktreeIfDone(job.work_item_id);
    return;
  }

  // Worker was killed because the user hit Ctrl+C or the lease expired.
  // Stash any partial work, requeue without consuming an attempt.
  if (err._killReason === "shutdown" || isLeaseInterruption(err._killReason) || isOtherAbortInterruption(err)) {
    const reason = interruptionLabel(err._killReason);

    if (attempt?.id) {
      completeAttempt(attempt.id, {
        status: "interrupted",
        duration_ms: Date.now() - startTime,
        error_text: reason,
      });
    }

    const hasStash = await stashInterruptedWork(job, wtPath, err._killReason, worker?.projectDir);

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt?.id || null,
      event_type: err._killReason === "shutdown" ? EVENT_TYPES.JOB_SHUTDOWN_INTERRUPTED : EVENT_TYPES.JOB_LEASE_EXPIRED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `${reason} — requeuing${hasStash ? " (partial work stashed for resume)" : ""}`,
    });

    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${reason.toLowerCase()} — requeuing${hasStash ? " (will resume from stash)" : ""}${C.reset}`);
    return;
  }

  // When the stall detector kills a healthy process (no output != no progress),
  // treat it as an interruption, not a failure.
  if (isNudgeKillReason(err._killReason)) {
    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: "Nudged by operator",
    });

    const hasStash = await stashInterruptedWork(job, wtPath, "nudged", worker?.projectDir);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: EVENT_TYPES.OPERATOR_NUDGE_REQUEUED,
      actor_type: EVENT_ACTORS.HUMAN,
      message: `Operator nudged job - requeuing immediately${hasStash ? " (partial work stashed for resume)" : ""}`,
    });

    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.cyan}[worker] WI#${job.work_item_id} job #${job.id} nudged by operator - requeuing${hasStash ? " (will resume from stash)" : ""}${C.reset}`);
    return;
  }

  if (err.stallKill) {
    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: err.message,
    });

    // Cap stall retries — if this job keeps stalling, stop burning tokens.
    const MAX_STALL_RETRIES = 3;
    const allAttempts = getAttempts(job.id);
    const stallCount = allAttempts.filter((a) => a.status === "interrupted" && a.error_text && a.error_text.includes("stall")).length;
    if (stallCount >= MAX_STALL_RETRIES) {
      worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} job #${job.id} stalled ${stallCount} times — treating as failure${C.reset}`);
      setJobError(job.id, `Stalled ${stallCount} times — task may be too complex for the current timeout`);
      worker._retryOrFail(job, leaseToken, `Stalled ${stallCount} times`, { stallExhausted: true, attemptId: attempt.id });
      return;
    }

    const hasStash = await stashInterruptedWork(job, wtPath, "stall-killed", worker?.projectDir);

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: EVENT_TYPES.JOB_STALL_KILLED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Stall detector killed process (${stallCount}/${MAX_STALL_RETRIES}) — requeuing${hasStash ? " (partial work stashed for resume)" : ""}`,
    });

    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt: new Date().toISOString() });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} stalled (${stallCount}/${MAX_STALL_RETRIES}) — requeuing${hasStash ? " (will resume from stash)" : ""}${C.reset}`);
    return;
  }

  // Runtime exceeded: consume attempt so next run escalates tier. When the
  // next attempt runs the same model, the scheduler only kills at its runaway
  // backstop, so say that instead of promising an escalation.
  if (err._killReason === "runtime_exceeded") {
    const escalates = runtimeKillCanEscalate(currentJob || job, { leasedJob: job });
    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      error_text: escalates
        ? `Runtime exceeded — killed by scheduler for model escalation`
        : `Runtime backstop exceeded — killed by scheduler as a runaway (no stronger model to escalate to)`,
    });

    const hasStash = await stashInterruptedWork(job, wtPath, "runtime-exceeded", worker?.projectDir);

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: EVENT_TYPES.JOB_RUNTIME_EXCEEDED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: escalates
        ? `Runtime exceeded — requeuing with escalated model${hasStash ? " (partial work stashed for resume)" : ""}`
        : `Runtime backstop exceeded — runaway attempt killed; requeuing on the same model${hasStash ? " (partial work stashed for resume)" : ""}`,
    });

    if (job.job_type === "preflight") {
      const researchJob = worker._spawnResearchAfterPreflight(job, null, { fallbackReason: "preflight runtime exceeded" });
      worker.emit(job.id, `${C.yellow}[preflight]${C.reset} WI#${job.work_item_id}: runtime exceeded; fallback research job #${researchJob.id} queued`);
      worker._releaseLease(job, leaseToken, "dead_letter");
      refreshAndExtractInsights(job.work_item_id);
      worker._cleanupWorktreeIfDone(job.work_item_id);
      return;
    }

    worker._releaseLease(job, leaseToken, "queued", { readyAt: new Date().toISOString() });
    worker.emit(job.id, escalates
      ? `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} runtime exceeded — requeuing with model escalation${hasStash ? " (will resume from stash)" : ""}${C.reset}`
      : `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} runtime backstop exceeded — runaway attempt killed; requeuing on the same model${hasStash ? " (will resume from stash)" : ""}${C.reset}`);
    return;
  }

  // Posse's own provider setup was rejected before a model turn ran. Charging
  // it would dead-letter the job on the same-error rule after two tries.
  const harnessFaultCode = harnessSetupFaultCode(err);
  if (harnessFaultCode) {
    const outcome = settleHarnessSetupFault(worker, { attempt, err, faultCode: harnessFaultCode, job, leaseToken, startTime });
    if (outcome === "failed") await worker._cleanupWorktreeIfDone(job.work_item_id);
    return;
  }

  // Rate limit / transient provider error. Permanent provider/config errors
  // (invalid key, unknown model, missing binary) are excluded here — they never
  // recover on retry, so they fall through to the handler-error path below which
  // consumes an attempt and eventually dead-letters instead of looping with no
  // penalty. (B7)
  if (
    !scopeWaitInterruptionExhausted
    && typeof isProviderError === "function"
    && isProviderError(err)
    && !isPermanentProviderConfigError(err)
  ) {
    const providerRole = typeof worker._roleFor === "function"
      ? worker._roleFor(job.job_type)
      : (providerRoleForJobType(job.job_type) || "dev");
    const jobProvider = job.provider || job._executionProvider || getProviderName(providerRole);
    // The provider that produced the error. A preflight fallback's own quota
    // must pause that fallback, not the provider the job was assigned.
    const errorProvider = providerErrorSource(err) || jobProvider;
    const providerPauseRemainingSec = (name) => {
      try { return Number(getProviderRateLimitState(name)?.retryInSec) || 0; } catch { return 0; }
    };
    const interruptions = providerInterruptionStreak(getAttempts(job.id), { excludeAttemptId: attempt.id });

    // The provider client refused to launch because the provider is paused
    // (a quota or rate limit tripped by an earlier call) and no unpaused
    // fallback was available. Wait out that pause. Re-classifying the
    // synthetic "rate-limited (usage_reset)" text would misread the pause
    // reason as a fresh quota failure and dead-letter a job that never ran.
    if (err?._rateLimitPreFlight) {
      const pausedProvider = err.provider || jobProvider;
      let retryInSec = Number(err.retryInSec);
      if (!Number.isFinite(retryInSec)) retryInSec = providerPauseRemainingSec(pausedProvider);

      // A pause longer than any wait worth holding a job (a dated weekly
      // limit) makes the provider unavailable: move the job to a free
      // provider in its pool, or stop it now with the durable-capacity
      // recovery instead of bouncing it every 12h.
      if (isLongProviderPause(retryInSec)) {
        const pausedUntil = new Date(Date.now() + retryInSec * 1000).toISOString();
        const reroute = !job._explicitRecoveryProvider && typeof worker._selectHealthyProviderFromPool === "function"
          ? worker._selectHealthyProviderFromPool(job._allowedProviders || [], pausedProvider)
          : null;
        if (reroute) {
          completeAttempt(attempt.id, {
            status: "interrupted",
            duration_ms: Date.now() - startTime,
            error_text: `${PROVIDER_PAUSED_PREFIX} ${pausedProvider} paused until ${pausedUntil}; rerouted to ${reroute}`,
          });
          updateJobProvider(job.id, reroute, null);
          job.provider = reroute;
          job.model_name = null;
          logEvent({
            work_item_id: job.work_item_id,
            job_id: job.id,
            attempt_id: attempt.id,
            event_type: EVENT_TYPES.JOB_PROVIDER_REROUTED,
            actor_type: EVENT_ACTORS.WORKER,
            message: `${pausedProvider} is paused until ${pausedUntil} (${err.rateLimitReason || "rate limit"}); rerouting to ${reroute}`,
            event_json: JSON.stringify({
              reason: "provider_long_pause",
              from: pausedProvider,
              to: reroute,
              paused_until: pausedUntil,
              pause_reason: err.rateLimitReason || null,
              provider_pool: job._allowedProviders || [],
            }),
          });
          worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt: new Date().toISOString() });
          worker.emit(job.id, `${C.yellow}[provider] WI#${job.work_item_id} job #${job.id}: ${pausedProvider} paused until ${pausedUntil} — rerouting to ${reroute}${C.reset}`);
          return;
        }
        const unavailable = `Provider unavailable: ${pausedProvider} is paused until ${pausedUntil} (${err.rateLimitReason || "rate limit"}) and no unpaused fallback provider was available`;
        completeAttempt(attempt.id, {
          status: "failed",
          duration_ms: Date.now() - startTime,
          error_text: unavailable,
        });
        setJobError(job.id, unavailable);
        await stashWorktreeForFailure(job, wtPath, worker?.projectDir);
        worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} job #${job.id}: ${pausedProvider} paused until ${pausedUntil} with no fallback provider — stopping automatic retries${C.reset}`);
        worker._retryOrFail(job, leaseToken, unavailable, {
          durableProviderCapacity: true,
          attemptId: attempt.id,
        });
        return;
      }

      // Each bounce waits for the pause to end, but a job that never gets
      // its turn must still reach the normal fail path.
      if (interruptions.pausedBounces >= MAX_PROVIDER_PAUSED_BOUNCES) {
        completeAttempt(attempt.id, {
          status: "failed",
          duration_ms: Date.now() - startTime,
          error_text: `Provider stayed paused through ${interruptions.pausedBounces} penalty-free requeues: ${err.message}`,
        });
        setJobError(job.id, `Provider stayed paused through ${interruptions.pausedBounces} requeues`);
        worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} job #${job.id} ${pausedProvider} stayed paused through ${interruptions.pausedBounces} requeues — failing instead of waiting again${C.reset}`);
        worker._retryOrFail(job, leaseToken, `Provider stayed paused: ${err.message}`, { providerErrorExhausted: true, attemptId: attempt.id });
        return;
      }

      const pausedPlan = planProviderPausedRequeue({
        providerName: pausedProvider,
        retryInSec,
        reason: err.rateLimitReason || "",
      });
      completeAttempt(attempt.id, {
        status: "interrupted",
        duration_ms: Date.now() - startTime,
        // "Provider paused:" prefix is load-bearing — the quota pause cap skips these.
        error_text: `${PROVIDER_PAUSED_PREFIX} ${err.message}`,
      });
      const hasStash = await stashInterruptedWork(job, wtPath, "provider-paused", worker?.projectDir);
      const readyAt = new Date(pausedPlan.readyAtMs).toISOString();
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: attempt.id,
        event_type: EVENT_TYPES.JOB_RATE_LIMITED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `${pausedPlan.summary} (attempt not consumed)`,
        event_json: JSON.stringify({
          provider: pausedProvider,
          reason: err.rateLimitReason || null,
          wait_sec: pausedPlan.waitSec,
          jitter_sec: pausedPlan.jitterSec,
          ready_at: readyAt,
        }),
      });
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt });
      worker.emit(job.id, `${C.yellow}[provider] WI#${job.work_item_id} job #${job.id}: ${pausedPlan.summary} (attempt not consumed)${hasStash ? " (partial work stashed for resume)" : ""}${C.reset}`);
      return;
    }

    const providerBackoff = getProviderBackoff(errorProvider, err);
    if (isProviderQuotaBackoff(providerBackoff)) {
      // A session/usage limit resets on a clock: pause the job until the
      // reported reset (or a bounded default) without consuming an attempt.
      // The runtime fallback already ran inside the provider client, and the
      // provider-wide pause tripped by getProviderBackoff sends other jobs to
      // an unpaused fallback or makes them wait instead of failing in turn.
      const quotaPlan = planProviderQuotaPause({
        providerName: errorProvider,
        backoff: providerBackoff,
        priorPauses: interruptions.quotaPauses,
        providerPauseSec: providerPauseRemainingSec(errorProvider),
        homeProviderName: jobProvider,
        homeProviderPauseSec: errorProvider !== jobProvider ? providerPauseRemainingSec(jobProvider) : 0,
      });
      if (quotaPlan.action === "pause") {
        // Keep the provider-wide pause in step with an escalated default wait.
        // A zero pause would clear the provider's pause, so skip it.
        if (quotaPlan.waitSec > 0) {
          try { pauseProvider(errorProvider, quotaPlan.waitSec, providerBackoff.source); } catch { /* best effort */ }
        }
        completeAttempt(attempt.id, {
          status: "interrupted",
          duration_ms: Date.now() - startTime,
          // "Provider quota pause:" prefix is load-bearing — the pause cap counts these.
          error_text: `${PROVIDER_QUOTA_PAUSE_PREFIX} ${err.message}`,
        });
        const hasStash = await stashInterruptedWork(job, wtPath, "provider-quota", worker?.projectDir);
        const readyAt = new Date(quotaPlan.readyAtMs).toISOString();
        const resetAt = quotaPlan.resetAtMs != null ? new Date(quotaPlan.resetAtMs).toISOString() : null;
        log.warn("worker", `Provider quota pause: ${errorProvider} ${quotaPlan.limitName}`, {
          jobId: job.id,
          pause: quotaPlan.pauseNumber,
          provider: errorProvider,
          readyAt,
          resetAt,
          wiId: job.work_item_id,
        });
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.id,
          event_type: EVENT_TYPES.JOB_RATE_LIMITED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `${quotaPlan.summary} (attempt not consumed; quota pause ${quotaPlan.pauseNumber}/${MAX_PROVIDER_QUOTA_PAUSES})`,
          event_json: JSON.stringify({
            provider: errorProvider,
            job_provider: jobProvider,
            limit: quotaPlan.limitName,
            reset_at: resetAt,
            reset_label: quotaPlan.resetLabel,
            reset_zone_source: providerBackoff.quota?.reset?.zoneSource || null,
            wait_sec: quotaPlan.waitSec,
            job_wait_sec: quotaPlan.jobWaitSec,
            jitter_sec: quotaPlan.jitterSec,
            ready_at: readyAt,
            pause_number: quotaPlan.pauseNumber,
            max_pauses: MAX_PROVIDER_QUOTA_PAUSES,
          }),
        });
        worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt });
        worker.emit(job.id, `${C.yellow}[provider] WI#${job.work_item_id} job #${job.id}: ${quotaPlan.summary} (attempt not consumed)${hasStash ? " (partial work stashed for resume)" : ""}${C.reset}`);
        return;
      }
      // Model-scoped or billing quotas, weekly resets beyond the pause
      // window, and repeated pauses are durable capacity: stop and ask.
      completeAttempt(attempt.id, {
        status: "failed",
        duration_ms: Date.now() - startTime,
        error_text: err.message,
      });
      setJobError(job.id, err.message);
      await stashWorktreeForFailure(job, wtPath, worker?.projectDir);
      worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} job #${job.id} ${errorProvider} subscription capacity exhausted (${quotaPlan.detail}) — stopping automatic retries${C.reset}`);
      worker._retryOrFail(job, leaseToken, err.message, {
        durableProviderCapacity: true,
        attemptId: attempt.id,
      });
      return;
    }
    // Cap consecutive penalty-free provider-error requeues. Without an attempt
    // penalty, a persistently failing provider (common with a single configured
    // provider and no working fallback) loops forever — no scheduler/queue-side
    // bound exists. Past the cap, force the normal fail path. Paused-provider
    // bounces and quota pauses in between neither count nor reset the streak:
    // a persistent 429 that pauses the provider for its other jobs would
    // otherwise alternate errors with bounces and never reach the cap. (B7)
    const priorProviderErrorRequeues = interruptions.providerErrors;
    if (priorProviderErrorRequeues >= MAX_PROVIDER_ERROR_REQUEUES) {
      completeAttempt(attempt.id, {
        status: "failed",
        duration_ms: Date.now() - startTime,
        error_text: `Persistent provider error after ${priorProviderErrorRequeues} penalty-free retries: ${err.message}`,
      });
      setJobError(job.id, `Persistent provider error after ${priorProviderErrorRequeues} retries`);
      worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} job #${job.id} provider error persisted ${priorProviderErrorRequeues}x — failing instead of looping${C.reset}`);
      worker._retryOrFail(job, leaseToken, `Persistent provider error: ${err.message}`, { providerErrorExhausted: true, attemptId: attempt.id });
      return;
    }

    completeAttempt(attempt.id, {
      status: "interrupted",
      duration_ms: Date.now() - startTime,
      // "Provider error:" prefix is load-bearing — the cap above counts these. (B7)
      error_text: `${PROVIDER_ERROR_PREFIX} ${err.message}`,
    });

    if (await stashInterruptedWork(job, wtPath, "rate-limited", worker?.projectDir)) {
      // already flagged for resume in helper
    }

    const { backoffSec, isRateLimit, source } = providerBackoff;
    const transientSummary = getErrorDetails(err).summary;
    const firstErrorLine = String(err?.message || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "no error details";
    log.warn("worker", `Provider error: ${source}`, {
      backoffSec,
      error: transientSummary.slice(0, 200),
      isRateLimit,
      jobId: job.id,
      provider: errorProvider,
      wiId: job.work_item_id,
    });

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      event_type: isRateLimit ? EVENT_TYPES.JOB_RATE_LIMITED : EVENT_TYPES.JOB_PROVIDER_ERROR,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `${errorProvider} ${source} — requeuing in ${backoffSec}s (attempt not consumed): ${firstErrorLine.slice(0, 200)}`,
    });

    const readyAt = new Date(Date.now() + backoffSec * 1000).toISOString();
    worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId: attempt?.id, readyAt });
    worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id} ${errorProvider} ${source} — requeuing in ${backoffSec}s (attempt not consumed): ${firstErrorLine.slice(0, 160)}${C.reset}`);
    return;
  }

  // Handler error.
  const failureDetails = getErrorDetails(err);
  const retryWording = retryingAttemptWording(failureDetails);
  const softBudgetExhausted = retryWording?.kind === "turn_budget"
    && failureDetails
    && attemptCount > 0
    && attemptCount <= 2
    && attemptCount < (Number(job?.max_attempts || 3) || 3);
  // The attempt row feeds the dead-letter gate's ATTEMPT HISTORY and the
  // repeat-failure key, so it carries the adapter's contract reason the same
  // way the job error and the agent-call row already do; the thrown message
  // itself stays generic for the retry classifiers.
  const recordedErrorText = providerFailureDiagnosticText(err);
  completeAttempt(attempt.id, {
    status: softBudgetExhausted ? "interrupted" : "failed",
    duration_ms: Date.now() - startTime,
    error_text: recordedErrorText,
  });
  setJobError(job.id, recordedErrorText);

  await stashWorktreeForFailure(job, wtPath, worker?.projectDir);

  const attemptMessage = retryWording
    ? `Attempt ${attemptCount} ${retryWording.eventVerb}: ${err.message}`
    : `Attempt ${attemptCount} failed: ${err.message}`;

  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    attempt_id: attempt.id,
    event_type: EVENT_TYPES.JOB_ATTEMPT_FAILED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: err.providerDiagnostic ? `${attemptMessage} (${err.providerDiagnostic})` : attemptMessage,
    ...(err.providerDiagnostic ? { event_json: JSON.stringify({ provider_diagnostic: err.providerDiagnostic }) } : {}),
  });

  if (failureDetails.stderr || failureDetails.partialOutput || failureDetails.toolUses.length > 0 || failureDetails.stats) {
    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      artifact_type: "log",
      content_long: buildFailureDiagnosticsArtifact(err, attemptCount, { providerName: currentExecutionProvider(job) }),
    });
  }
  if (failureDetails.partialOutput) {
    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.id,
      artifact_type: "response",
      content_long: failureDetails.partialOutput,
    });
  }

  worker._retryOrFail(job, leaseToken, err, { attemptId: attempt.id, recordedErrorText });
}

const SQLITE_CONTENTION_MAX_REQUEUES = 4;
const SQLITE_CONTENTION_BACKOFF_BASE_MS = 20_000;

function isSqliteContentionError(err) {
  const code = String(err?.code || err?.errno || "").toUpperCase();
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is (?:busy|locked)|sqlite_(?:busy|locked)/i.test(String(err?.message || err || ""));
}

export function handleCatastrophicExecuteError(worker, { job, leaseToken, outerErr, attemptId = null }) {
  // Lease release, rather than attempt completion, is the recovery boundary.
  // Late finalization errors must not mutate a released job or a newer owner.
  try {
    if (!leaseToken || getJob(job.id)?.lease_token !== leaseToken) return;
  } catch {
    // Ownership could not be established; leave recovery to lease expiry.
    return;
  }
  if (attemptId == null && handlePreAttemptInterruption(worker, { job, leaseToken, outerErr })) {
    return;
  }

  worker.emit(job.id, `${C.red}[worker] WI#${job.work_item_id} catastrophic error on job #${job.id}: ${outerErr.message}${C.reset}`);
  try {
    setJobError(job.id, outerErr.message);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.JOB_CATASTROPHIC_ERROR,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Catastrophic error: ${outerErr.message}`,
    });
  } catch {
    // best effort
  }
  // Planner compilation happens before the generic post-execution success
  // settlement. If that settlement loses a transient SQLite lock after the
  // attempt and child jobs are already durable, replaying the provider creates
  // a second plan wave. Treat those durable side effects as the commit point
  // and settle the existing lease instead.
  const sqliteContention = isSqliteContentionError(outerErr);
  if (job.job_type === "plan") {
    try {
      const attempts = getAttempts(job.id);
      const latestAttempt = attempts.at(-1);
      const hasChildren = listJobsByWorkItem(job.work_item_id)
        .some((candidate) => (
          Number(candidate.parent_job_id) === Number(job.id)
          && String(candidate.created_at || "") >= String(latestAttempt?.started_at || "~")
        ));
      if (latestAttempt?.status === "succeeded" && hasChildren) {
        let released = false;
        try {
          released = worker._releaseLease(job, leaseToken, "succeeded");
        } catch {
          // The lease-expiry reconciler applies the same durable-side-effect
          // rule, so leaving this lease in place is safer than provider replay.
        }
        worker.emit(
          job.id,
          `${C.yellow}[worker] WI#${job.work_item_id} planner post-success error ${released ? "recovered" : "deferred to lease recovery"}; existing child jobs will not be replayed${C.reset}`,
        );
        return;
      }
    } catch {
      if (sqliteContention) {
        worker.emit(
          job.id,
          `${C.yellow}[worker] WI#${job.work_item_id} planner recovery proof deferred after SQLite contention; lease expiry will reconcile before any replay${C.reset}`,
        );
        return;
      }
      // Non-SQLite proof failures retain ordinary catastrophic handling.
    }
  }
  // SQLite contention is environmental, not a property of this job: the
  // orchestrator DB writer was busy (tree compression, checkpoint, another
  // worker). Burning attempt counts on it dead-letters healthy jobs (run
  // 2026-08-13 plan #237 died 3/3 on "database is locked"). Requeue with a
  // growing delay and no attempt penalty, bounded so a genuinely wedged
  // database still surfaces through the normal retry/dead-letter path.
  if (sqliteContention && !worker.shuttingDown) {
    try {
      const payload = parseJobPayload(job) || {};
      const priorRequeues = Number(payload._sqlite_contention_requeues || 0) || 0;
      if (priorRequeues < SQLITE_CONTENTION_MAX_REQUEUES) {
        payload._sqlite_contention_requeues = priorRequeues + 1;
        updateJobPayload(job.id, JSON.stringify(payload));
        const delayMs = SQLITE_CONTENTION_BACKOFF_BASE_MS * (priorRequeues + 1);
        const readyAt = new Date(Date.now() + delayMs).toISOString();
        if (worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId, readyAt })) {
          if (attemptId != null) {
            completeAttempt(attemptId, { status: "interrupted", error_text: "Transient SQLite contention" });
          }
          worker.emit(
            job.id,
            `${C.yellow}[worker] WI#${job.work_item_id} job #${job.id}: transient SQLite contention (${priorRequeues + 1}/${SQLITE_CONTENTION_MAX_REQUEUES}) — requeued without attempt penalty, retrying in ${Math.round(delayMs / 1000)}s${C.reset}`,
          );
          return;
        }
      }
    } catch {
      // Fall through to the standard catastrophic path below.
    }
  }
  try {
    if (worker.shuttingDown) {
      if (worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId, readyAt: new Date().toISOString() })
        && attemptId != null) {
        completeAttempt(attemptId, { status: "interrupted", error_text: "Graceful shutdown" });
      }
    } else {
      // Cap catastrophic retries so persistent failures dead-letter eventually.
      if (attemptId == null) {
        incrementAttemptCount(job.id);
      } else {
        const attempt = getAttempts(job.id).find((row) => row.id === attemptId);
        if (attempt?.status === "running") {
          completeAttempt(attemptId, { status: "failed", error_text: outerErr.message });
        }
      }
      worker._retryOrFail(job, leaseToken, `Catastrophic error: ${outerErr.message}`, { attemptId });
    }
  } catch {
    // lease will expire naturally
  }
}
