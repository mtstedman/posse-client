import {
  appendReviewRejectionDescription,
  canCompleteWorkItem,
  finalizeApprovedWorkItemMerge,
  getJob,
  getWorkItem,
  holdWorkItemForPendingMerge,
  latestWorkItemReopen,
  hasUnresolvedSharedTrunkMergeOperation,
  listJobsByWorkItem,
  logEvent,
  markWorkItemMergeFailed,
  requeueWorkItemAfterRejection,
  reviewRejectionReadiness,
  runInTransaction,
  updateWorkItemStatus,
  workItemFailureRecoveryHint,
} from "../../queue/functions/index.js";
import { orphanedReviewIsCurrent, STALE_ORPHANED_REVIEW } from "./orphaned-review.js";
import { logDurableEvent } from "../../queue/functions/events.js";
import { withMergeLock } from "../../queue/functions/locks.js";
import { describePartialWorkJobs, partialWorkToMerge } from "../../queue/functions/partial-work.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { shouldIncludeWorkItemInApprovalQueue } from "../../queue/functions/reviewable.js";
import { createGitWorkflowHelpers } from "../../git/functions/workflows.js";
import { mergeFailureDiagnostics } from "../../git/functions/merge-failure-diagnostics.js";
import { isStillMergeWork, logSupersededMerge, readMergeSource, settleMergeWork } from "../../git/functions/merge-work.js";
import { recordMergedSource } from "../../git/functions/merged-source.js";
import { resolveTargetBranchForAdmin } from "../../git/functions/target-branch.js";
import { redactBridgeValue } from "./redaction.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { OPEN_HUMAN_GATE_JOB_STATUSES, QUEUE_LOCKING_JOB_TYPES } from "../../../catalog/job.js";
import {
  isHumanInputCoordinationPayload,
  isHumanInputReviewPayload,
} from "../../../catalog/human-input.js";

const OPEN_REVIEW_GATE_STATUSES = new Set(OPEN_HUMAN_GATE_JOB_STATUSES);
const MAX_BRIDGE_MERGE_ERROR_CHARS = 2000;

function bridgeMergeError(value) {
  const text = String(value || "").slice(0, MAX_BRIDGE_MERGE_ERROR_CHARS);
  const redacted = redactBridgeValue(text);
  return typeof redacted === "string" ? redacted : text;
}

function rejectionDescription(wi, reason) {
  return appendReviewRejectionDescription(wi.description, reason);
}

export function isReviewGateJob(job, payload = null) {
  if (!job || job.job_type !== "human_input") return false;
  const parsed = payload || parseJobPayload(job);
  if (parsed?.subtype === "plan_approval") return false;
  if (isHumanInputCoordinationPayload(parsed)) return false;
  if (isHumanInputReviewPayload(parsed)) return true;
  return job.status === "waiting_on_review";
}

export function findPendingReviewGate(wiId, jobs = null) {
  const rows = Array.isArray(jobs) ? jobs : listJobsByWorkItem(wiId);
  for (const job of rows) {
    if (!OPEN_REVIEW_GATE_STATUSES.has(job?.status)) continue;
    const payload = parseJobPayload(job);
    if (isReviewGateJob(job, payload)) return job;
  }
  return null;
}

export function resolveReviewGateJob(jobId) {
  const job = getJob(jobId);
  if (!job) return { ok: false, reason: "no_such_job" };
  if (job.job_type !== "human_input") return { ok: false, reason: "not_gate_job" };
  const payload = parseJobPayload(job);
  if (!isReviewGateJob(job, payload)) return { ok: false, reason: "wrong_gate_kind" };
  return { ok: true, job, payload, workItemId: Number(job.work_item_id) || null };
}

function requireReviewableWorkItem(wi) {
  const jobs = listJobsByWorkItem(wi.id);
  const pendingGate = findPendingReviewGate(wi.id, jobs);
  if (pendingGate) return { ok: true, jobs, pendingGate };
  if (wi.status === "waiting_on_review") return { ok: true, jobs, pendingGate: null };
  if (shouldIncludeWorkItemInApprovalQueue(wi, jobs)) return { ok: true, jobs, pendingGate: null };
  // Preserve the explicit bridge recovery waiver for legacy failed write work
  // that has no branch to merge. This is deliberately command-only: failed
  // work remains absent from every review/merge discovery surface.
  if (wi.status === "failed"
    && !wi.branch_name
    && jobs.some((job) => QUEUE_LOCKING_JOB_TYPES.has(job?.job_type))) {
    return { ok: true, jobs, pendingGate: null, recoveryOnly: true };
  }
  return { ok: false, reason: "no_pending_review" };
}

export function preflightReviewApproval(workItemId, {
  projectDir = process.cwd(),
  reviewWorkflow = null,
  mergePartialWork = false,
} = {}) {
  const wi = getWorkItem(workItemId);
  if (!wi) return { ok: false, reason: "no_such_wi" };
  if (wi.status === "failed" && wi.branch_name && wi.merge_state !== "merged") {
    return {
      ok: false,
      reason: "work_item_not_complete",
      message: `Work item ${wi.id} failed; recover it before merging: ${workItemFailureRecoveryHint(wi.id)}.`,
      work_item_id: wi.id,
      review_approved: false,
    };
  }
  const completionReady = canCompleteWorkItem(wi.id, {
    allowTerminalFailureBlockers: true,
    resolvePendingReviews: true,
  });
  if (!completionReady) {
    return {
      ok: false,
      reason: "completion_blocked",
      message: "Approval blocked because unresolved required jobs remain.",
      work_item_id: wi.id,
      review_approved: false,
    };
  }
  if (!wi.branch_name || wi.merge_state === "merged") {
    return { ok: true, work_item_id: wi.id };
  }
  // The TUI asks before merging partial work; a remote approval must say so
  // explicitly instead of merging it on a plain approve.
  const partialWork = partialWorkToMerge(wi, listJobsByWorkItem(wi.id));
  if (partialWork.length > 0 && mergePartialWork !== true) {
    return {
      ok: false,
      reason: "partial_work_unconfirmed",
      message: `Approval blocked: WI#${wi.id} ${describePartialWorkJobs(partialWork)}. Approving merges partial work; resend review.approve with merge_partial_work: true to confirm.`,
      work_item_id: wi.id,
      review_approved: false,
      partial_work_jobs: partialWork.map((job) => ({ job_id: job.id, job_type: job.job_type, status: job.status })),
    };
  }

  const workflow = reviewWorkflow || createBridgeReviewWorkflow(projectDir);
  if (typeof workflow?.sourceWorktreeDirtyState !== "function") {
    return { ok: true, work_item_id: wi.id };
  }

  let dirtyState;
  try {
    dirtyState = workflow.sourceWorktreeDirtyState(wi.id);
  } catch (err) {
    return {
      ok: false,
      reason: "worktree_check_failed",
      message: bridgeMergeError(
        `Approval blocked because the live WI worktree state could not be verified: ${err?.message || String(err)}`,
      ),
      work_item_id: wi.id,
      review_approved: false,
    };
  }
  if (dirtyState?.verificationFailed) {
    return {
      ok: false,
      reason: "worktree_check_failed",
      message: bridgeMergeError(
        `Approval blocked because the live WI worktree state could not be verified: ${dirtyState.error || "unknown Git error"}`,
      ),
      work_item_id: wi.id,
      review_approved: false,
    };
  }

  const trackedFiles = Array.isArray(dirtyState?.trackedFiles)
    ? dirtyState.trackedFiles
    : [];
  if (trackedFiles.length === 0) {
    return { ok: true, work_item_id: wi.id };
  }

  const count = trackedFiles.length;
  return {
    ok: false,
    reason: "worktree_dirty",
    message: `Approval blocked: WI#${wi.id} has ${count} uncommitted tracked worktree file${count === 1 ? "" : "s"}; commit or discard ${count === 1 ? "it" : "them"} before approval and merge.`,
    work_item_id: wi.id,
    review_approved: false,
    worktree: dirtyState.wtDir || null,
    dirty_files: trackedFiles,
  };
}

export function approveReview(workItemId, {
  actor = "bridge",
  projectDir = process.cwd(),
  reviewWorkflow = null,
  mergePartialWork = false,
} = {}) {
  const wi = getWorkItem(workItemId);
  if (!wi) return { ok: false, reason: "no_such_wi" };
  const reviewable = requireReviewableWorkItem(wi);
  if (!reviewable.ok) return reviewable;
  const preflight = preflightReviewApproval(wi.id, { projectDir, reviewWorkflow, mergePartialWork });
  if (!preflight.ok) return preflight;

  if (wi.branch_name) {
    return {
      ok: true,
      work_item_id: wi.id,
      status: wi.status,
      merge_required: true,
      merge_state: wi.merge_state,
      branch_name: wi.branch_name,
      approval_logged: false,
    };
  }

  const completionOk = updateWorkItemStatus(wi.id, "complete", {
    allowTerminalFailureBlockers: true,
    resolvePendingReviews: true,
  });
  if (completionOk === false) return { ok: false, reason: "completion_blocked" };

  const fresh = getWorkItem(wi.id) || wi;
  logEvent({
    work_item_id: wi.id,
    event_type: EVENT_TYPES.WORK_ITEM_APPROVED,
    actor_type: EVENT_ACTORS.HUMAN,
    actor_id: actor,
    message: "Approved via bridge",
    event_json: JSON.stringify({ approval_type: "bridge", merge_required: !!fresh.branch_name }),
  });

  return {
    ok: true,
    work_item_id: wi.id,
    status: fresh.status,
    merge_required: !!fresh.branch_name,
    merge_state: fresh.merge_state,
    branch_name: fresh.branch_name || null,
    approval_logged: true,
  };
}

function createBridgeReviewWorkflow(projectDir) {
  const targetBranch = resolveTargetBranchForAdmin(projectDir);
  return createGitWorkflowHelpers({
    projectDir,
    targetBranch,
    nonInteractive: true,
  });
}

function logDeferredCleanupFailure(wi, error) {
  try {
    logEvent({
      work_item_id: wi.id,
      event_type: EVENT_TYPES.GIT_BRANCH_CLEANUP_FAILED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Approved merge cleanup will be retried by startup GC: ${bridgeMergeError(error)}`,
      event_json: JSON.stringify({
        branch: wi.branch_name || null,
        error: bridgeMergeError(error),
      }),
    });
  } catch {
    // Merge state is already durable. Cleanup telemetry must not affect it.
  }
}

/**
 * A bridge approval that merges leaves fresh unpushed commits, but until now
 * only run boot/wrap-up sweeps created the push-offer gate — so in phone-only
 * operation approved work could never surface a deploy gate until the next
 * run happened to boot. Refresh the singleton offer after every successful
 * bridge merge. Best-effort like branch cleanup: the approval ACK never
 * waits on it, and the next run sweep supersedes it anyway.
 */
function scheduleBridgeReviewPushOffer(workflow, wiId) {
  if (!workflow || typeof workflow.refreshPushOfferGate !== "function") return false;
  void Promise.resolve()
    .then(() => workflow.refreshPushOfferGate(1, { createdBy: "bridge_review_approve" }))
    .catch((err) => {
      try {
        console.warn(
          `[posse][bridge] push-offer refresh after WI#${wiId} approval failed: ${err?.message || err}`,
        );
      } catch { /* observability only */ }
    });
  return true;
}

function scheduleBridgeReviewCleanup(workflow, wi, mergedWork = null) {
  if (!workflow || typeof workflow.cleanupWiBranchAsync !== "function") return false;
  let cleanup;
  try {
    cleanup = workflow.cleanupWiBranchAsync(wi, { expectedWork: mergedWork });
  } catch (err) {
    logDeferredCleanupFailure(wi, err?.message || String(err));
    return false;
  }
  void Promise.resolve(cleanup).then((ok) => {
    if (ok === false) {
      logDeferredCleanupFailure(wi, "branch/worktree cleanup returned false");
    }
  }).catch((err) => {
    logDeferredCleanupFailure(wi, err?.message || String(err));
  });
  return true;
}

/**
 * Finish a bridge approval at the work-item boundary.
 *
 * Answering an assessment gate only resolves that job. Remote-control
 * "approve" promises the stronger operator action: complete the WI, merge its
 * branch, settle every stale review row, and clean up the worktree. Keep this
 * idempotent so a client can safely retry after a timeout or a failed merge.
 */
export async function finalizeApprovedReview(workItemId, {
  orphanedReview = null,
  actor = "bridge",
  projectDir = process.cwd(),
  approvalLogged = false,
  reviewWorkflow = null,
  mergePartialWork = false,
} = {}) {
  const wi = getWorkItem(workItemId);
  if (!wi) return { ok: false, reason: "no_such_wi" };
  const workflow = reviewWorkflow || (wi.branch_name
    ? createBridgeReviewWorkflow(projectDir)
    : null);
  const preflight = preflightReviewApproval(wi.id, {
    projectDir,
    reviewWorkflow: workflow,
    mergePartialWork,
  });
  if (!preflight.ok) return preflight;

  let fresh = getWorkItem(wi.id) || wi;
  if (fresh.status === "failed" && fresh.branch_name && fresh.merge_state !== "merged") {
    return {
      ok: false,
      reason: "work_item_not_complete",
      message: `Work item ${wi.id} failed; recover it before merging: ${workItemFailureRecoveryHint(wi.id)}.`,
      work_item_id: wi.id,
      review_approved: false,
    };
  }
  if (
    fresh.branch_name
    && fresh.merge_state !== "merged"
    && fresh.status === "complete"
  ) {
    if (!holdWorkItemForPendingMerge(wi.id)) {
      return {
        ok: false,
        reason: "queue_settlement_failed",
        message: "Posse could not keep the approved work item reviewable while its merge was pending.",
        work_item_id: wi.id,
        review_approved: true,
      };
    }
    fresh = getWorkItem(wi.id) || fresh;
  }
  if (!fresh.branch_name) {
    const completionOk = updateWorkItemStatus(wi.id, "complete", {
      allowTerminalFailureBlockers: true,
      resolvePendingReviews: true,
    });
    if (completionOk === false) return { ok: false, reason: "completion_blocked" };
    fresh = getWorkItem(wi.id) || fresh;
    if (!approvalLogged) {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.WORK_ITEM_APPROVED,
        actor_type: EVENT_ACTORS.HUMAN,
        actor_id: actor,
        message: "Approved via bridge review gate",
        event_json: JSON.stringify({
          approval_type: "bridge",
          merge_required: false,
        }),
      });
    }
    return {
      ok: true,
      work_item_id: wi.id,
      status: fresh.status,
      merge_required: false,
      merged: false,
      merge_state: fresh.merge_state,
      branch_name: null,
    };
  }

  if (fresh.merge_state === "merged") {
    // Re-run the queue settlement for installations that were interrupted
    // after persisting merge_state but before retiring every review row. Retry
    // cleanup too: the prior process may have died between those two writes.
    const settlement = finalizeApprovedWorkItemMerge(wi.id);
    if (!settlement.ok) {
      return {
        ok: false,
        reason: "queue_settlement_failed",
        message: "The branch is merged, but Posse could not resolve the WI and review rows.",
        work_item_id: wi.id,
        review_approved: true,
        merged: true,
      };
    }
    const cleanupPending = scheduleBridgeReviewCleanup(workflow, fresh);
    scheduleBridgeReviewPushOffer(workflow, wi.id);
    fresh = getWorkItem(wi.id) || fresh;
    return {
      ok: true,
      work_item_id: wi.id,
      status: fresh.status,
      merge_required: true,
      merged: true,
      already_merged: true,
      merge_state: fresh.merge_state,
      branch_name: fresh.branch_name,
      cleanup_pending: cleanupPending,
    };
  }

  // The work approved: its branch and generation as of the approval, and the
  // commit the branch holds when the merge starts. The merge refuses other
  // work, and its outcome is settled on no other (a19aa6899 review D1).
  let work = { branch: fresh.branch_name, reopenEventId: latestWorkItemReopen(wi.id)?.id ?? null, sourceHead: null };
  const supersededRefusal = {
    ok: false,
    reason: "merge_superseded",
    message: "The work item was reopened or moved to another branch since it was approved; its newer work is left as it is and needs its own review.",
    work_item_id: wi.id,
    review_approved: true,
  };
  let mergeOutcome;
  let mergeAttempted = false;
  try {
    mergeOutcome = await withMergeLock(async () => {
      const lockedWi = getWorkItem(wi.id);
      if (!lockedWi) {
        return { ok: false, reason: "no_such_wi", message: "The work item no longer exists." };
      }
      if (orphanedReview && !orphanedReviewIsCurrent(lockedWi, orphanedReview)) return STALE_ORPHANED_REVIEW;
      if (lockedWi.status === "failed" && lockedWi.merge_state !== "merged") {
        return {
          ok: false,
          reason: "work_item_not_complete",
          message: `Work item ${wi.id} failed; recover it before merging: ${workItemFailureRecoveryHint(wi.id)}.`,
        };
      }
      if (lockedWi.merge_state === "merged") {
        return {
          ok: true,
          alreadyMerged: true,
          branchName: lockedWi.branch_name || fresh.branch_name,
          settlement: finalizeApprovedWorkItemMerge(wi.id),
        };
      }
      if (!lockedWi.branch_name) {
        markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics({ reason: "branch_missing", message: "The approved work-item branch is no longer available." },
          { targetBranch: resolveTargetBranchForAdmin(projectDir) }));
        return {
          ok: false,
          reason: "branch_missing",
          message: "The approved work-item branch is no longer available.",
        };
      }

      if (!isStillMergeWork(wi.id, work)) return { ok: false, staleApproval: true };
      const { sourceHead, error: sourceError } = await readMergeSource(projectDir, work.branch);
      if (sourceError) {
        return { ok: false, deferred: true, branchName: work.branch,
          message: `Could not read ${work.branch} to merge it: ${sourceError?.message || sourceError}` };
      }
      work = { ...work, sourceHead };

      mergeAttempted = true;
      const result = await workflow.gitMergeToTargetAsync(
        work.branch,
        projectDir,
        { wiId: wi.id, retryDeterministicConflict: true, mergeLockAlreadyHeld: true, expectedWork: work },
      );
      // A branch that moved as the merge began did not fail: the approval can
      // be given again for the commit it holds now.
      const notStarted = !result?.ok && (result?.deferred || result?.superseded);
      const targetBranch = result?.targetBranch || resolveTargetBranchForAdmin(projectDir);
      const mergedWork = { ...work, sourceHead: result?.sourceHead || sourceHead };
      let settlement = null;
      const owned = settleMergeWork(wi.id, work, () => {
        if (!result?.ok) {
          if (!notStarted) markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics(result, { targetBranch }));
          return;
        }
        settlement = finalizeApprovedWorkItemMerge(wi.id);
        recordMergedSource({ workItemId: wi.id, ...mergedWork, mergeCommit: result.mergeHash || null });
        if (settlement.ok && !approvalLogged) {
          logDurableEvent({
            work_item_id: wi.id,
            event_type: EVENT_TYPES.WORK_ITEM_APPROVED,
            actor_type: EVENT_ACTORS.HUMAN,
            actor_id: actor,
            message: "Approved via bridge review gate",
            event_json: JSON.stringify({
              approval_type: "bridge",
              merge_required: true,
            }),
          });
        }
        const mergeHash = result.mergeHash || "(unknown)";
        logDurableEvent({
          work_item_id: wi.id,
          event_type: EVENT_TYPES.WORK_ITEM_MERGED,
          actor_type: EVENT_ACTORS.HUMAN,
          actor_id: actor,
          message: `Merged ${work.branch} into ${targetBranch} at ${mergeHash}${settlement.ok ? "" : ", but queue settlement failed"}`,
          event_json: JSON.stringify({
            branch: work.branch,
            merge_hash: mergeHash,
            target_branch: targetBranch,
            approval_type: "bridge",
          }),
        });
      });
      if (!owned) logSupersededMerge({ workItemId: wi.id, work, targetBranch, result, actorType: EVENT_ACTORS.HUMAN, actorId: actor });
      return { ...result, deferred: notStarted, branchName: work.branch, targetBranch, mergedWork, settlement, owned };
    });
  } catch (err) {
    const current = getWorkItem(wi.id);
    if (current?.merge_state === "merged") {
      return {
        ok: false,
        reason: "queue_settlement_failed",
        message: "The branch is merged, but Posse could not resolve the WI and review rows.",
        work_item_id: wi.id,
        review_approved: true,
        merged: true,
      };
    }
    if (mergeAttempted) {
      const targetBranch = resolveTargetBranchForAdmin(projectDir);
      const failure = { ok: false, message: err?.message || String(err) };
      const owned = settleMergeWork(wi.id, work, () => markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics(failure, { targetBranch })));
      if (!owned) {
        logSupersededMerge({ workItemId: wi.id, work, targetBranch, result: failure, actorType: EVENT_ACTORS.HUMAN, actorId: actor });
        return supersededRefusal;
      }
    }
    return {
      ok: false,
      reason: mergeAttempted ? "merge_failed" : "merge_lock_failed",
      message: bridgeMergeError(err?.message || String(err)),
      work_item_id: wi.id,
      review_approved: true,
    };
  }

  if (!mergeOutcome.acquired) {
    return {
      ok: false,
      reason: "merge_in_progress",
      message: "Another merge is already in progress; retry this approval.",
      work_item_id: wi.id,
      review_approved: true,
    };
  }

  const result = mergeOutcome.result || {};
  if (result.alreadyMerged) {
    if (!result.settlement?.ok) {
      return {
        ok: false,
        reason: "queue_settlement_failed",
        message: "The branch is merged, but Posse could not resolve the WI and review rows.",
        work_item_id: wi.id,
        review_approved: true,
        merged: true,
      };
    }
    const mergedWi = getWorkItem(wi.id) || fresh;
    const cleanupPending = scheduleBridgeReviewCleanup(workflow, mergedWi);
    scheduleBridgeReviewPushOffer(workflow, wi.id);
    return {
      ok: true,
      work_item_id: wi.id,
      status: mergedWi.status,
      merge_required: true,
      merged: true,
      already_merged: true,
      merge_state: mergedWi.merge_state,
      branch_name: mergedWi.branch_name,
      cleanup_pending: cleanupPending,
    };
  }
  if (result.staleApproval || (!result.ok && result.owned === false)) return supersededRefusal;
  if (!result.ok) {
    const current = getWorkItem(wi.id);
    if (current?.merge_state === "merged") {
      return {
        ok: true,
        work_item_id: wi.id,
        status: current.status,
        merge_required: true,
        merged: true,
        already_merged: true,
        merge_state: current.merge_state,
        branch_name: current.branch_name,
      };
    }
    return {
      ok: false,
      reason: result.deferred ? "merge_deferred" : "merge_failed",
      message: bridgeMergeError(
        result.message || "The approved work-item branch could not be merged.",
      ),
      work_item_id: wi.id,
      review_approved: true,
    };
  }

  const { targetBranch, settlement } = result;
  const mergeHash = result.mergeHash || "(unknown)";
  if (!result.owned) {
    // What was approved is on the target. The work item is a follow-up by
    // now: its state, branch and checkout are its own.
    scheduleBridgeReviewPushOffer(workflow, wi.id);
    const followUp = getWorkItem(wi.id) || fresh;
    return {
      ok: true,
      work_item_id: wi.id,
      status: followUp.status,
      merge_required: true,
      merged: true,
      superseded: true,
      message: "The approved work was merged. The work item was reopened or moved to another branch meanwhile, so its follow-up stays open.",
      merge_state: followUp.merge_state,
      branch_name: followUp.branch_name,
      target_branch: targetBranch,
      merge_hash: mergeHash,
      cleanup_pending: false,
    };
  }
  if (!settlement.ok) {
    return {
      ok: false,
      reason: "queue_settlement_failed",
      message: "The branch was merged, but Posse could not resolve the WI and review rows; cleanup was deferred.",
      work_item_id: wi.id,
      review_approved: true,
      merged: true,
      merge_hash: mergeHash,
      target_branch: targetBranch,
    };
  }
  // The merge and durable queue settlement are authoritative. Branch cleanup
  // is best-effort and can take minutes on Windows when an editor or scanner
  // briefly holds a worktree file. Do not withhold the approval ACK while it
  // runs; startup GC can retry it without reopening human review.
  const cleanupPending = scheduleBridgeReviewCleanup(workflow, fresh, result.mergedWork);
  scheduleBridgeReviewPushOffer(workflow, wi.id);
  fresh = getWorkItem(wi.id) || fresh;
  return {
    ok: true,
    work_item_id: wi.id,
    status: fresh.status,
    merge_required: true,
    merged: true,
    merge_state: fresh.merge_state,
    branch_name: fresh.branch_name,
    target_branch: targetBranch,
    merge_hash: mergeHash,
    cleanup_pending: cleanupPending,
  };
}

export async function rejectReview(workItemId, { actor = "bridge", reason = null, allowBranchWithoutCleanup = false, orphanedReview = null } = {}) {
  const reject = () => {
    const wi = getWorkItem(workItemId);
    if (!wi) return { ok: false, reason: "no_such_wi" };
    if (orphanedReview && !orphanedReviewIsCurrent(wi, orphanedReview)) return STALE_ORPHANED_REVIEW;
    if (hasUnresolvedSharedTrunkMergeOperation(wi.id)) {
      return { ok: false, reason: "shared_trunk_publication_pending" };
    }
    const readiness = reviewRejectionReadiness(wi.id);
    if (!readiness.ok) return { ok: false, reason: readiness.reason };
    const reviewable = requireReviewableWorkItem(wi);
    if (!reviewable.ok) return reviewable;
    if (wi.branch_name && !allowBranchWithoutCleanup) {
      return {
        ok: false,
        reason: "branch_cleanup_required",
        branch_name: wi.branch_name,
      };
    }

    // Without a branch (deleted before this call) the requeue replans the
    // work item: the earlier jobs' commits went with the branch. A kept
    // branch (allow_branch_without_cleanup) reruns the leaf jobs on it and
    // keeps its locks and cross-WI merge dependencies.
    const updated = requeueWorkItemAfterRejection(wi.id, {
      description: rejectionDescription(wi, reason),
      feedback: reason,
    });
    if (!updated) return { ok: false, reason: "requeue_failed" };

    logEvent({
      work_item_id: wi.id,
      event_type: EVENT_TYPES.WORK_ITEM_REJECTED,
      actor_type: EVENT_ACTORS.HUMAN,
      actor_id: actor,
      message: reason || "Rejected via bridge",
      event_json: JSON.stringify({ approval_type: "bridge" }),
    });

    return {
      ok: true,
      work_item_id: wi.id,
      status: getWorkItem(wi.id)?.status || "queued",
      ...(typeof updated === "number" ? { replan_job_id: updated } : {}),
    };
  };
  const outcome = await withMergeLock(() => orphanedReview ? runInTransaction(reject) : reject());
  if (!outcome.acquired) return { ok: false, reason: "merge_in_progress" };
  return outcome.result;
}
