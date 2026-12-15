// The operator's "merge it now" from inside a gate on the work item (a merge
// recovery answer): the locked merge `posse merge` performs, honoring a
// recorded deterministic conflict the operator chose to retry. Unlike the
// bridge approval it does not settle the work item's review rows, which
// would retire the very gate whose answer is running; that gate completes
// itself. A merge that fails again marks the work item merge_failed, which
// reuses the gate while it is still resolving.

import {
  getWorkItem,
  latestWorkItemReopen,
  logEvent,
  markWorkItemMergeFailed,
  setMergeState,
} from "../../queue/functions/index.js";
import { logDurableEvent } from "../../queue/functions/events.js";
import { withMergeLock } from "../../queue/functions/locks.js";
import { createGitWorkflowHelpers } from "./workflows.js";
import { resolveTargetBranchForAdmin } from "./target-branch.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { mergeFailureDiagnostics } from "./merge-failure-diagnostics.js";
import { localBranchCommitAsync as localBranchCommit, recordMergedSource } from "./merged-source.js";
import { isStillMergeWork, logSupersededMerge, settleMergeWork } from "./merge-work.js";
export { mergeFailureDiagnostics } from "./merge-failure-diagnostics.js";

/**
 * @param {number} workItemId
 * @param {{ projectDir: string, actor?: string, workflow?: any, testWaiver?: any }} options
 * @returns {Promise<{ ok: boolean, merge_hash?: string | null, already_merged?: boolean, superseded?: boolean, later_work?: { branch: string, tip: string, merged_source: string | null }, reason?: string, message?: string }>}
 */
export async function mergeWorkItemNow(workItemId, { projectDir, actor = "operator", workflow = null, testWaiver = null } = /** @type {any} */ ({})) {
  const targetBranch = resolveTargetBranchForAdmin(projectDir);
  const helpers = workflow || createGitWorkflowHelpers({ projectDir, targetBranch, nonInteractive: true });
  const outcome = await withMergeLock(async () => {
    const workItem = getWorkItem(workItemId);
    if (!workItem) return { ok: false, reason: "no_such_wi", message: "The work item no longer exists" };
    if (workItem.merge_state === "merged") return { ok: true, alreadyMerged: true };
    if (!workItem.branch_name) {
      markWorkItemMergeFailed(workItemId, mergeFailureDiagnostics({ reason: "branch_missing", message: "The work-item branch is no longer available" }, { targetBranch }));
      return { ok: false, reason: "branch_missing", message: "The work-item branch is no longer available" };
    }
    // The work the merge is for: its branch, its generation (the latest
    // reopen) and the commit the branch holds now. The merge itself refuses
    // other work, squashes only that commit (or its own close-out refresh of
    // it) and records it under this generation (73e8177 operator review F2,
    // 85bd754 recheck F1). Git is awaited below; a reopen or a new branch
    // meanwhile makes the work item a follow-up the merge's outcome does not
    // apply to.
    const generation = latestWorkItemReopen(workItemId)?.id ?? null;
    // Nothing is dispatched without the local branch's commit: the merge
    // checks it at every step (19a0a31 review). A branch that is gone is the
    // work item's failure; one Git could not read is not. Either is applied
    // like a merge's own outcome, below, to the work it was asked for only
    // (19a0a31 rollback review 3).
    let sourceHead = null;
    let result = null;
    try {
      sourceHead = await localBranchCommit(projectDir, workItem.branch_name);
    } catch (error) {
      result = { ok: false, deferred: true, reason: "source_unreadable",
        message: `Could not read ${workItem.branch_name} to merge it: ${String(error?.message || error).split("\n")[0]}` };
    }
    if (!result && !sourceHead) {
      result = { ok: false, reason: "branch_missing", message: `The work-item branch ${workItem.branch_name} no longer exists` };
    }
    const expectedWork = { branch: workItem.branch_name, reopenEventId: generation, sourceHead };
    if (!result) {
      try {
        result = await helpers.gitMergeToTargetAsync(workItem.branch_name, projectDir, {
          wiId: workItemId,
          retryDeterministicConflict: true,
          mergeLockAlreadyHeld: true,
          testWaiver,
          expectedWork,
        });
      } catch (error) {
        // A merge that threw (a worker timeout) is routed like one that
        // returned a failure: current work keeps its error handling, stale
        // work is superseded and its follow-up is left alone (85bd754
        // recheck F3).
        if (isStillMergeWork(workItemId, expectedWork)) throw error;
        result = { ok: false, reason: error?.code || "merge_error", message: error?.message || String(error) };
      }
    }
    const mergeHash = result?.ok ? result.mergeHash || null : null;
    // Either outcome is applied only in a transaction that finds the same
    // work (d1958e7 recovery recheck F2, 73e8177 operator review F4). The
    // merge event is written in it, not buffered: another process's reopen
    // after it must be the newer event (operator review F1).
    const owned = settleMergeWork(workItemId, expectedWork, () => {
      if (result?.ok) {
        setMergeState(workItemId, "merged");
        // What the merge took, with the work it was for: later cleanup
        // deletes the branch only at it (19a0a31 branch deletion review).
        recordMergedSource({ workItemId, branch: workItem.branch_name, reopenEventId: generation,
          sourceHead: result.sourceHead || sourceHead, mergeCommit: mergeHash });
        logDurableEvent({
          work_item_id: workItemId,
          event_type: EVENT_TYPES.WORK_ITEM_MERGED,
          actor_type: EVENT_ACTORS.HUMAN,
          actor_id: actor,
          message: `Merged ${workItem.branch_name} into ${targetBranch} at ${mergeHash || "(unknown)"}`,
          event_json: JSON.stringify({ branch: workItem.branch_name, merge_hash: mergeHash, target_branch: targetBranch }),
        });
      } else if (!result?.deferred) {
        markWorkItemMergeFailed(workItemId, mergeFailureDiagnostics(result, { targetBranch }));
      }
    });
    if (!owned) {
      logSupersededMerge({ workItemId, work: expectedWork, targetBranch, result, actorType: EVENT_ACTORS.HUMAN, actorId: actor });
    }
    // The squash took one commit of the branch (its close-out refresh's own,
    // when it ran). A commit after it is not on the target: the branch keeps
    // it, its cleanup leaves the branch, and the operator is told
    // (19a0a31 review).
    const mergedSource = result?.ok ? result.sourceHead || sourceHead : null;
    let laterWork = null;
    if (owned && result?.ok) {
      let tip = null;
      try { tip = await localBranchCommit(projectDir, workItem.branch_name); } catch { tip = null; }
      if (tip && tip !== mergedSource) {
        laterWork = { branch: workItem.branch_name, tip, merged_source: mergedSource };
        logEvent({
          work_item_id: workItemId,
          event_type: EVENT_TYPES.GIT_BRANCH_PRESERVED,
          actor_type: EVENT_ACTORS.HUMAN,
          actor_id: actor,
          message: `${workItem.branch_name} moved to ${tip.slice(0, 12)} after the merge took ${String(mergedSource || "").slice(0, 12)}; the later commits are not on ${targetBranch} and stay on the branch`,
          event_json: JSON.stringify({ ...laterWork, target_branch: targetBranch }),
        });
      }
    }
    return { ...result, branchName: workItem.branch_name, expectedWork: { ...expectedWork, sourceHead: mergedSource || sourceHead },
      workItem, superseded: !owned, laterWork };
  }, { workItemId });
  if (!outcome.acquired) {
    return { ok: false, reason: "merge_in_progress", message: "Another merge is in progress; answer again when it finishes" };
  }
  const result = outcome.result || {};
  if (result.alreadyMerged) return { ok: true, already_merged: true, merge_hash: null };
  if (!result.ok && result.superseded) {
    return { ok: false, reason: "merge_superseded",
      message: `WI#${workItemId} was reopened or moved to another branch while its merge ran; the merge asked for no longer applies` };
  }
  if (!result.ok) {
    // A branch that could not be read before dispatch keeps its own reason.
    const reason = result.reason === "branch_missing" || result.reason === "source_unreadable" ? result.reason
      : result.deferred ? "merge_deferred" : "merge_failed";
    return { ok: false, reason, message: result.message || "Git could not merge the work-item branch" };
  }
  const mergeHash = result.mergeHash || null;
  // Best effort, like the bridge approval: the merge is already durable. Not
  // for a follow-up: its branch is its own work. The cleanup runs later, so
  // it checks again that the branch and generation are still this merge's
  // (73e8177 operator review F3).
  if (!result.superseded) {
    void Promise.resolve()
      .then(() => helpers.cleanupWiBranchAsync?.(result.workItem, { expectedWork: result.expectedWork }))
      .catch(() => {});
  }
  void Promise.resolve()
    .then(() => helpers.refreshPushOfferGate?.(1, { createdBy: "merge_recovery_gate" }))
    .catch(() => {});
  return { ok: true, merge_hash: mergeHash, ...(result.superseded ? { superseded: true } : {}),
    ...(result.laterWork ? { later_work: result.laterWork } : {}) };
}
