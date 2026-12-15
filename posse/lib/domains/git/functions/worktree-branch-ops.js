// lib/domains/git/functions/worktree-branch-ops.js
//
// Branch deletion that preserves the tip (via a recovery snapshot) when the
// branch is not already an ancestor of the merge target, plus the ancestor
// predicate and the native-result compactor. Deletion is the native method.

import path from "path";
import { isAbortError } from "../../runtime/functions/yield.js";
import { gitExec, gitExecAsync } from "./utils.js";
import { resolveTargetBranch, resolveTargetBranchAsync } from "./target-branch.js";
import { runGitNativeMethod, runGitNativeMethodAsync } from "./native/invoke.js";
import { isExpectedGitPredicateMiss, logSuppressedGitFailure } from "./worktree-internal.js";

export function branchIsAncestorOfTarget(branchName, targetBranch, cwd) {
  if (!branchName || !targetBranch) return false;
  try {
    gitExec(["merge-base", "--is-ancestor", branchName, targetBranch], cwd);
    return true;
  } catch (err) {
    if (!isExpectedGitPredicateMiss(err)) {
      logSuppressedGitFailure("branch ancestor check", err, { cwd, branchName, targetBranch });
    }
    return false;
  }
}

export async function branchIsAncestorOfTargetAsync(branchName, targetBranch, cwd, options = {}) {
  if (!branchName || !targetBranch) return false;
  try {
    await gitExecAsync(["merge-base", "--is-ancestor", branchName, targetBranch], cwd, options);
    return true;
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (!isExpectedGitPredicateMiss(err)) {
      logSuppressedGitFailure("branch ancestor check", err, { cwd, branchName, targetBranch });
    }
    return false;
  }
}

// Both wrappers run the one native method, git.worktree.deleteBranchPreservingTip
// (19a0a31 branch deletion review). It examines, keeps and deletes one commit:
// `expectedTip`, or the commit refs/heads/<branch> holds when it is read. Full
// refs only, so a tag of the branch's or the target's name is never read. It
// refuses the target itself, a symbolic branch and one a worktree has checked
// out, is rebasing or is bisecting, keeps the commit in a snapshot it verifies when the target
// does not contain it, and deletes the ref in one compare-and-swap at that
// commit without following a symbolic ref. Reasons: ancestor_merged,
// snapshot_preserved, branch_missing, branch_moved, branch_in_use,
// branch_symbolic, branch_is_target, snapshot_failed, branch_delete_failed. The operator lane's
// adminDeleteBranchPreservingTip (admin-git.js) keeps the same contract in
// system Git, because that lane must not depend on the native heartbeat.
function deleteBranchRequest(projectDir, branchName, { targetBranch, reason, wiId, expectedTip }) {
  return {
    projectDir: path.resolve(projectDir),
    branchName: String(branchName || ""),
    targetBranch: String(targetBranch || ""),
    reason,
    wiId: wiId == null ? null : String(wiId),
    ...(expectedTip ? { expectedTip: String(expectedTip) } : {}),
  };
}

function deleteBranchOutcome(value, branchName, onMsg) {
  const result = compactNativeDeleteBranchResult(value || {});
  if (result.deleted && result.snapshotRef && typeof onMsg === "function") {
    onMsg(`preserved branch ${branchName} tip at ${result.snapshotRef}`);
  }
  return result;
}

// The method name a binary with this contract answers to. One without it
// (0.1.65 and older) answers "unknown git method" and deletes nothing, where
// the older name would run a deletion that ignores `expectedTip` (19a0a31
// recheck).
export const DELETE_BRANCH_AT_TIP_METHOD = "git.worktree.deleteBranchAtTip";

function deleteBranchFailed(err) {
  // Nothing is known to have been deleted: the branch is kept.
  return { ok: false, existed: true, deleted: false, snapshotRef: null, reason: "branch_delete_failed", error: err?.message || String(err) };
}

export function deleteBranchPreservingTip(
  projectDir,
  branchName,
  { targetBranch = resolveTargetBranch(projectDir), reason = "branch-cleanup", wiId = null, onMsg = null, expectedTip = null, nativeParity = {} } = {},
) {
  let value;
  try {
    value = runGitNativeMethod(DELETE_BRANCH_AT_TIP_METHOD,
      deleteBranchRequest(projectDir, branchName, { targetBranch, reason, wiId, expectedTip }), nativeParity);
  } catch (err) {
    return deleteBranchFailed(err);
  }
  return deleteBranchOutcome(value, branchName, onMsg);
}

export function compactNativeDeleteBranchResult(value = {}) {
  const result = {
    ok: Boolean(value.ok),
    existed: Boolean(value.existed),
    deleted: Boolean(value.deleted),
    snapshotRef: value.snapshotRef || null,
    reason: String(value.reason || ""),
  };
  if (value.error) result.error = String(value.error);
  return result;
}

export async function deleteBranchPreservingTipAsync(
  projectDir,
  branchName,
  { targetBranch = null, reason = "branch-cleanup", wiId = null, onMsg = null, expectedTip = null, signal = null, nativeParity = {} } = {},
) {
  // Resolved in-body via the async twin: a sync default-param resolve would
  // block the async lane (startup GC omits targetBranch) on a native spawn.
  if (targetBranch == null) targetBranch = await resolveTargetBranchAsync(projectDir, { signal });
  let result;
  try {
    result = await runGitNativeMethodAsync(
      DELETE_BRANCH_AT_TIP_METHOD,
      deleteBranchRequest(projectDir, branchName, { targetBranch, reason, wiId, expectedTip }),
      { ...nativeParity, signal },
    );
  } catch (err) {
    if (isAbortError(err)) throw err;
    return deleteBranchFailed(err);
  }
  return deleteBranchOutcome(result, branchName, onMsg);
}
