// lib/domains/git/functions/merge-work.js
//
// The work one merge is for: `{ branch, reopenEventId, sourceHead }`, the
// work item's branch, its generation (the latest reopen) and the commit the
// branch held when the merge was authorized. Git is awaited between that and
// the outcome. A reopen or a new branch meanwhile makes the work item a
// follow-up, which takes neither the merge's success nor its failure
// (73e8177 operator review F2-F4; a19aa6899 review D1).

import { getDb } from "../../../shared/storage/functions/index.js";
import { EVENT_TYPES } from "../../../catalog/event.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { flushEventsNow } from "../../queue/functions/events.js";
import { getWorkItem, latestWorkItemReopen, logEvent } from "../../queue/functions/index.js";
import { isGitCommandFailure } from "./utils.js";
import { localBranchCommitAsync } from "./merged-source.js";
import { mergeFailureDiagnostics } from "./merge-failure-diagnostics.js";

/** Whether the work item still has `work`'s branch and generation. */
export function isStillMergeWork(workItemId, { branch, reopenEventId = null }) {
  const current = getWorkItem(workItemId);
  return !!current && current.branch_name === branch && (latestWorkItemReopen(workItemId)?.id ?? null) === (reopenEventId ?? null);
}

/**
 * The commit a merge is to be authorized for: `{ sourceHead }`, null when
 * the repository has no such branch, which the merge reports; or `{ error }`
 * when Git could not be asked, and nothing can be authorized.
 */
export async function readMergeSource(projectDir, branch) {
  try {
    return { sourceHead: await localBranchCommitAsync(projectDir, branch) };
  } catch (error) {
    return isGitCommandFailure(error) ? { sourceHead: null } : { sourceHead: null, error };
  }
}

/**
 * Run `apply` in one transaction, only while the work item is still `work`;
 * returns whether it was. An event `apply` logs durably is newer than this
 * process's earlier ones and older than another's later reopen.
 */
export function settleMergeWork(workItemId, work, apply) {
  flushEventsNow();
  return runImmediateTransaction(getDb(), () => {
    if (!isStillMergeWork(workItemId, work)) return false;
    apply();
    return true;
  });
}

/** Keep an outcome that no longer applies in the merge's own record, not on the follow-up. */
export function logSupersededMerge({ workItemId, work, targetBranch, result, actorType, actorId = null }) {
  const mergeHash = result?.ok ? result.mergeHash || null : null;
  logEvent({
    work_item_id: workItemId,
    event_type: EVENT_TYPES.GIT_MERGE,
    actor_type: actorType,
    actor_id: actorId,
    message: result?.ok
      ? `Merged ${work.branch} into ${targetBranch} at ${mergeHash || "(unknown)"} for the work it was asked for; WI#${workItemId} was reopened or moved to another branch meanwhile, so its follow-up is left as it is`
      : `The merge of ${work.branch} asked for WI#${workItemId}'s earlier work did not land (${result?.message || result?.reason || "unknown"}); WI#${workItemId} was reopened or moved to another branch meanwhile, so its follow-up is left as it is`,
    event_json: JSON.stringify({ branch: work.branch, merge_hash: mergeHash, target_branch: targetBranch, superseded: true,
      ...(result?.ok ? {} : { failure: mergeFailureDiagnostics(result, { targetBranch }) }) }),
  });
}
