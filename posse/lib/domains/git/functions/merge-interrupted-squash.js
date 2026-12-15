// lib/domains/git/functions/merge-interrupted-squash.js
// Deterministic repair of a merge interrupted while its gate ran.
//
// A merge builds, verifies and commits its squash apart from the target
// checkout, which takes it just before the branch moves. A thread timeout,
// crash or Ctrl-C ends the worker without its finally blocks: temporary
// checkouts stay registered, and one in that last step leaves the squash
// staged. Every later merge is then refused as dirty, and a merge-recovery
// `commit` answer or startup_dirty_tree_policy=commit would commit it. The
// merge writes a marker when it starts and removes it on every exit, so a
// marker on disk means it was interrupted. It records the tree the checkout
// held (`target_tree`), the squash's (`candidate_tree`) and, from just before
// the checkout is touched, the commit it lands (`landing_commit`): recovery
// takes back exactly that move (target-checkout-move.js) unless the commit
// landed, then removes the temporary checkouts.
//
// A marker without `target_tree` is an older merge's, whose gate ran with
// the squash staged by `merge --squash`: recovery unstages everything, after
// a snapshot.

import fs from "fs";
import path from "path";
import { MERGE_IN_PROGRESS_MARKER } from "../../../catalog/verification.js";
import { removeTemporaryMergeWorktrees } from "./merge-temporary-checkouts.js";
import { behindHeadGuidance, pathsBehindHead, takeBackUnfinishedMove } from "./target-checkout-move.js";
import { firstGitLine } from "./workflow-git-utils.js";

function gitPathFor(exec, cwd, name) {
  const relative = exec(["rev-parse", "--git-path", name], cwd);
  return path.isAbsolute(relative) ? relative : path.resolve(cwd, relative);
}

export function mergeInProgressMarkerPath(exec, cwd) {
  try {
    return gitPathFor(exec, cwd, MERGE_IN_PROGRESS_MARKER);
  } catch {
    return null;
  }
}

/**
 * The marker as it is on disk: `absent` only when its path resolved and no
 * file is there; `present` with a marker that names its branch and pre-merge
 * head; otherwise `unreadable` (the path lookup, the read, the JSON or its
 * fields failed). An unreadable marker may be the only record of a squash
 * that landed: it is kept, and merges wait, until it reads or an operator
 * settles it.
 * @returns {{ state: "absent", markerPath: string } | { state: "present", markerPath: string, marker: Record<string, any> } | { state: "unreadable", markerPath: string|null, error: string }}
 */
export function readMergeInProgressMarkerState(exec, cwd) {
  let markerPath;
  try {
    markerPath = gitPathFor(exec, cwd, MERGE_IN_PROGRESS_MARKER);
  } catch (error) {
    return { state: "unreadable", markerPath: null, error: `marker path lookup failed: ${firstGitLine(error)}` };
  }
  let text;
  try {
    text = fs.readFileSync(markerPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "absent", markerPath };
    return { state: "unreadable", markerPath, error: `marker read failed: ${error?.code || error?.message || error}` };
  }
  let marker;
  try {
    marker = JSON.parse(text);
  } catch {
    return { state: "unreadable", markerPath, error: "marker is not valid JSON" };
  }
  if (!marker || typeof marker !== "object" || Array.isArray(marker)
    || typeof marker.branch !== "string" || !marker.branch
    || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(String(marker.pre_merge_head || ""))) {
    return { state: "unreadable", markerPath, error: "marker does not name its branch and pre-merge head" };
  }
  return { state: "present", markerPath, marker };
}

/** The marker, or null when it is confirmed absent. Throws when it cannot be read. */
export function readMergeInProgressMarker(exec, cwd) {
  const found = readMergeInProgressMarkerState(exec, cwd);
  if (found.state === "unreadable") throw new Error(`merge-in-progress marker unreadable: ${found.error}`);
  return found.state === "present" ? found.marker : null;
}

/**
 * Write the marker by rename, so a crash never leaves it half written. A
 * merge's first write refuses when a marker is already there (`replace`
 * false): that marker is another merge's, and writing over it would lose its
 * record. The same merge's later writes (its retry, its commit phase) replace
 * its own.
 */
export function writeMergeInProgressMarker(exec, cwd, record, { replace = false } = {}) {
  const markerPath = gitPathFor(exec, cwd, MERGE_IN_PROGRESS_MARKER);
  const temporary = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ ...record, written_at: new Date().toISOString() })}\n`, "utf8");
  try {
    if (!replace && fs.existsSync(markerPath)) {
      throw new Error(`an interrupted merge marker is already at ${markerPath}; it is repaired before another merge starts`);
    }
    fs.renameSync(temporary, markerPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return markerPath;
}

export function removeMergeInProgressMarker(exec, cwd) {
  const markerPath = mergeInProgressMarkerPath(exec, cwd);
  if (markerPath) fs.rmSync(markerPath, { force: true });
}

function lines(exec, cwd, args) {
  return String(exec(args, cwd) || "").split("\n").map((line) => line.trim()).filter(Boolean);
}

// Git answered "no" (exit status 1): a confirmed negative, not a failed
// lookup.
function gitAnswersNo(exec, cwd, args) {
  try {
    exec(args, cwd);
    return false;
  } catch (error) {
    if (error?.status === 1) return true;
    throw error;
  }
}

// The squash commit an interrupted merge left on the target: the oldest
// first-parent commit after pre_merge_head. A marker that recorded the commit
// it was landing (landing_commit) accepts that commit only: a commit hook may
// have rewritten its subject (19a0a31 rollback review 4). An older marker
// accepts a single-parent commit on pre_merge_head with the marker's subject
// and, when the marker recorded it, the candidate tree.
// Commits that followed it do not hide it; a target reset away from it does.
// null only when Git confirmed there is no such commit (pre_merge_head gone
// or no longer an ancestor, or the commit there differs). A lookup that
// failed throws: the marker is then all that knows the merge may have
// landed, and it must stay (recoverInterruptedSquash reports unidentified).
export function landedSquashCommit(exec, cwd, marker, head = null) {
  const preMergeHead = String(marker?.pre_merge_head || "");
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(preMergeHead)) return null;
  const tip = head || exec(["rev-parse", "HEAD"], cwd);
  if (!tip || tip === preMergeHead) return null;
  const landing = typeof marker?.landing_commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(marker.landing_commit)
    ? marker.landing_commit.toLowerCase() : null;
  // The subject is what tells the squash from a commit that followed it: a
  // marker without one proves nothing either way (dc381d3 review F4).
  if (!landing && (typeof marker?.subject !== "string" || !marker.subject)) {
    throw new Error("the interrupted merge marker does not record its squash subject, so the landed commit cannot be identified");
  }
  if (gitAnswersNo(exec, cwd, ["rev-parse", "--verify", "--quiet", `${preMergeHead}^{commit}`])) return null;
  if (gitAnswersNo(exec, cwd, ["merge-base", "--is-ancestor", preMergeHead, tip])) return null;
  const chain = lines(exec, cwd, ["rev-list", "--first-parent", "--ancestry-path", `${preMergeHead}..${tip}`]);
  const candidate = chain[chain.length - 1];
  if (!candidate) return null;
  if (landing) return candidate.toLowerCase() === landing ? candidate : null;
  const [parents = "", subject = ""] = String(exec(["log", "-1", "--format=%P%n%s", candidate], cwd) || "").split("\n");
  if (parents.trim() !== preMergeHead || subject.trim() !== marker.subject) return null;
  if (marker.candidate_tree && exec(["rev-parse", `${candidate}^{tree}`], cwd) !== marker.candidate_tree) return null;
  return candidate;
}

/**
 * Where the marker's merge was to land: its target branch's commit, and
 * whether `cwd` has that branch checked out. Another checkout's HEAD says
 * nothing about the target (d1958e7 review F1): a branch made at the old
 * target tip looked like a merge that never landed. Only a marker without a
 * target (written before targets were recorded) is read against HEAD.
 *
 * Throws when the target is named but cannot be read: a lookup that failed
 * or a branch that no longer resolves is not the checkout's HEAD either
 * (d1958e7 follow-up F1). Callers keep the marker and say so.
 * @returns {{ head: string, onTarget: boolean }}
 */
export function markerTargetHead(exec, cwd, marker) {
  const target = typeof marker?.target === "string" ? marker.target.trim() : "";
  if (!target) return { head: exec(["rev-parse", "HEAD"], cwd), onTarget: true };
  let current = "";
  try {
    current = exec(["symbolic-ref", "-q", "--short", "HEAD"], cwd);
  } catch (error) {
    // Exit 1: a detached HEAD, which is no branch.
    if (error?.status !== 1) throw error;
  }
  if (current === target) return { head: exec(["rev-parse", "HEAD"], cwd), onTarget: true };
  let tip = "";
  try {
    tip = exec(["rev-parse", "--verify", "--quiet", `refs/heads/${target}^{commit}`], cwd);
  } catch (error) {
    if (error?.status !== 1) throw error;
  }
  if (!tip) throw new Error(`the merge's target branch ${target} does not resolve`);
  return { head: tip, onTarget: false };
}

// Settlement outcomes (landed-merge-settlement.js) after which nothing of the
// marker remains to record: no work item to settle. Any other unsettled
// outcome keeps the marker; a work item on another branch among them, whose
// commit's evidence is still owed (d1958e7 recovery recheck F1).
const NOTHING_TO_SETTLE = new Set(["no_work_item", "no_commit", "work_item_missing"]);
const settledNothingRemains = (settlement) => NOTHING_TO_SETTLE.has(settlement?.reason);

/**
 * An interrupted merge whose marker must stay and whose target must not take
 * another squash yet: its landed commit could not be identified, or it was
 * identified and recording it failed. The next repair (a merge's pre-flight,
 * startup) settles it; until then a new squash would replace its marker.
 */
export function interruptedMergeOutstanding(result) {
  return result?.action === "unidentified" || result?.action === "unreadable"
    || (result?.action === "commit_kept" && !!result.settleError);
}

// The move of the checkout a marker records: null for an older marker, or
// when Git no longer has the trees (they were pruned: nothing in the index
// can be told from them). `begun`: the checkout may have been touched.
function recordedMove(exec, cwd, marker) {
  const gone = (tree) => !tree || gitAnswersNo(exec, cwd, ["rev-parse", "--verify", "--quiet", `${tree}^{tree}`]);
  if (gone(marker.target_tree)) return null;
  if (!marker.landing_commit || !marker.candidate_tree) return { begun: false, from: marker.target_tree };
  if (gone(marker.candidate_tree)) return null;
  return { begun: true, from: marker.target_tree, to: marker.candidate_tree };
}

/**
 * Repair the target checkout after an interrupted merge gate. Returns
 * { action, marker, removedWorktrees, snapshotRef?, error? } where action is
 * none (no marker), unstaged, commit_kept, nothing_staged, not_landed (the
 * target never took the squash, and another branch is checked out), head_moved,
 * kept_staged, or failed (the marker stays so later guards still refuse to
 * commit). An older marker alone cannot prove that what is staged is the
 * interrupted squash rather than an operator's own staging, so `keepStaged`
 * (startup_dirty_tree_policy=block, decision E8) reports staged changes as
 * kept_staged, marker in place, without a snapshot or reset; the caller's
 * dirty-tree check then stops on them. A marker that records its move takes
 * back only that, on whatever branch the checkout is now (19a0a31 isolated
 * squash review 3): other staged changes are left alone, and what cannot be
 * told apart, or a checkout behind a commit that moved its branch meanwhile,
 * is `failed` with `guidance` naming the paths.
 *
 * commit_kept names the landed squash (`landedCommit`), which later commits
 * may have followed. `onLandedCommit(marker, commit)` records it in the queue
 * before the marker goes; if that throws, the marker stays (`settleError`) so
 * the next repair settles it again. unidentified means the head moved and the
 * lookup for the landed squash failed: the marker stays for the next repair.
 * Both are outstanding (interruptedMergeOutstanding).
 */
export function recoverInterruptedSquash({ cwd, exec, preserveSnapshot = null, log = () => {}, keepStaged = false, onLandedCommit = null } = {}) {
  const found = readMergeInProgressMarkerState(exec, cwd);
  const marker = found.state === "present" ? found.marker : null;
  const result = { action: "none", marker, removedWorktrees: [] };
  if (found.state === "unreadable") {
    // Not proof of absence: the marker may record a squash that landed. It
    // stays, and merges wait for it (interruptedMergeOutstanding).
    result.action = "unreadable";
    result.error = found.error;
    result.markerPath = found.markerPath;
    try {
      result.stagedFiles = [...new Set([
        ...lines(exec, cwd, ["diff", "--cached", "--name-only"]),
        ...lines(exec, cwd, ["diff", "--name-only", "--diff-filter=U"]),
      ])].slice(0, 50);
    } catch { result.stagedFiles = null; }
  } else if (marker) {
    try {
      let target = null;
      try {
        target = markerTargetHead(exec, cwd, marker);
      } catch (error) {
        // The target cannot be read: nothing here is known to be the merge's.
        // The marker, the index and the squash message stay.
        result.action = "unidentified";
        result.error = firstGitLine(error);
      }
      const { head, onTarget } = target || {};
      const preMergeHead = String(marker.pre_merge_head || "");
      const squashMessage = target ? gitPathFor(exec, cwd, "SQUASH_MSG") : null;
      if (target && !onTarget) result.otherCheckout = true;
      const move = target ? recordedMove(exec, cwd, marker) : null;
      const takeBack = (otherwise) => {
        result.action = otherwise;
        if (!move.begun) return;
        const taken = takeBackUnfinishedMove(exec, cwd, move, { inspectOnly: keepStaged,
          snapshot: typeof preserveSnapshot === "function" ? () => preserveSnapshot(cwd, marker) : null });
        if (taken.state === "blocked") {
          result.guidance = taken.reason;
          throw new Error(taken.reason);
        }
        if (taken.state === "clean") return;
        result.action = taken.state === "held" ? "kept_staged" : "unstaged";
        result.stagedFiles = taken.paths.slice(0, 50);
        if (taken.snapshotRef) result.snapshotRef = String(taken.snapshotRef.refName || taken.snapshotRef.snapshotPath || taken.snapshotRef);
      };
      if (!target) {
        // Left as it is, above.
      } else if (head === preMergeHead && move) {
        takeBack(onTarget ? "nothing_staged" : "not_landed");
      } else if (head === preMergeHead && !onTarget) {
        // The target never took the squash. This checkout is another
        // branch's: its index and squash message are not the merge's, and
        // are left as they are.
        result.action = "not_landed";
      } else if (head === preMergeHead) {
        const staged = lines(exec, cwd, ["diff", "--cached", "--name-only"]);
        const unmerged = lines(exec, cwd, ["diff", "--name-only", "--diff-filter=U"]);
        if ((staged.length > 0 || unmerged.length > 0) && keepStaged) {
          result.action = "kept_staged";
          result.stagedFiles = [...new Set([...staged, ...unmerged])].slice(0, 50);
        } else if (staged.length > 0 || unmerged.length > 0) {
          // The working tree may hold edits made after the interrupt; keep a
          // copy before resetting the index.
          let snapshotRef = null;
          if (typeof preserveSnapshot === "function") {
            snapshotRef = preserveSnapshot(cwd, marker);
            if (!snapshotRef) throw new Error("snapshot of the interrupted squash was not written");
            result.snapshotRef = String(snapshotRef?.refName || snapshotRef?.snapshotPath || snapshotRef);
          }
          exec(["reset", "--merge"], cwd);
          result.action = "unstaged";
          result.stagedFiles = staged.slice(0, 50);
        } else {
          result.action = "nothing_staged";
        }
        if (result.action !== "kept_staged") fs.rmSync(squashMessage, { force: true });
      } else {
        // The gate passed and its commit landed before the interrupt, possibly
        // followed by other commits.
        let landedCommit = null;
        let lookupError = null;
        try {
          landedCommit = landedSquashCommit(exec, cwd, marker, head);
        } catch (error) {
          lookupError = error;
        }
        if (lookupError) {
          result.action = "unidentified";
          result.error = firstGitLine(lookupError);
        } else if (landedCommit) {
          result.action = "commit_kept";
          result.landedCommit = landedCommit;
          if (onTarget && !move) fs.rmSync(squashMessage, { force: true });
          if (typeof onLandedCommit === "function") {
            try {
              result.settlement = onLandedCommit(marker, landedCommit) || null;
              // The marker goes only once the queue holds the merge, its
              // evidence and its gate, or there is nothing of it to record.
              if (result.settlement?.settled === false && !settledNothingRemains(result.settlement)) {
                result.settleError = result.settlement.reason === "branch_mismatch"
                  ? `WI#${marker.wi_id} is on another branch than ${marker.branch} and was not reopened since the merge began, so whose work the commit completes is not known; it settles once WI#${marker.wi_id} is reopened or back on ${marker.branch}`
                  : `settlement incomplete: ${result.settlement.reason || "unknown"}`;
              }
            } catch (error) {
              result.settleError = firstGitLine(error);
            }
          }
          // Landed, but the checkout went to another branch with it staged.
          if (move && !onTarget) {
            takeBack("commit_kept");
            if (result.action === "unstaged") result.action = "commit_kept";
          }
        } else if (move) {
          takeBack("head_moved");
        } else {
          result.action = "head_moved";
        }
      }
      // With nothing of the merge left, the checkout can still be behind a
      // commit that moved its branch meanwhile. Only the marker tells that
      // from an operator's change, so it stays until the paths are settled.
      if (move && result.action !== "kept_staged") {
        const behind = pathsBehindHead(exec, cwd, move.begun ? [move.from, move.to] : [move.from]);
        if (behind.length > 0) {
          result.guidance = behindHeadGuidance(behind);
          throw new Error(result.guidance);
        }
      }
      if (!["kept_staged", "unidentified"].includes(result.action) && !result.settleError) removeMergeInProgressMarker(exec, cwd);
    } catch (error) {
      result.action = "failed";
      result.error = firstGitLine(error);
    }
  }
  result.removedWorktrees = removeTemporaryMergeWorktrees(exec, cwd);
  if (result.action !== "none" || result.removedWorktrees.length > 0) {
    const what = {
      unstaged: `unstaged the squash of ${marker?.branch || "a work-item branch"} left by an interrupted merge gate`,
      commit_kept: `kept the squash commit${result.landedCommit ? ` ${result.landedCommit.slice(0, 12)}` : ""} of ${marker?.branch || "a work-item branch"} that landed before the interrupt${result.settleError ? `; recording it as merged failed (${result.settleError}), the marker stays for the next repair` : ""}`,
      nothing_staged: "cleared an interrupted merge marker with nothing staged",
      not_landed: `cleared an interrupted merge marker: ${marker?.target || "the target"} never took the squash of ${marker?.branch || "a work-item branch"}; this checkout is another branch's, and its index was left as it is`,
      head_moved: "cleared an interrupted merge marker; the target head has moved since",
      unidentified: `could not tell whether the squash of ${marker?.branch || "a work-item branch"} landed (${result.error}); the marker stays for the next repair`,
      unreadable: `could not read the interrupted merge marker${result.markerPath ? ` at ${result.markerPath}` : ""} (${result.error}); it stays, and merges wait until it is repaired`,
      kept_staged: `left the staged changes under an interrupted merge marker for ${marker?.branch || "a work-item branch"} untouched; review them before starting again`,
      failed: `could not repair an interrupted merge gate (${result.error})`,
      none: "removed temporary merge checkouts",
    }[result.action];
    try {
      log(`Merge recovery ${what}`, {
        json: {
          interrupted_merge_recovery: result.action,
          branch: marker?.branch || null,
          target: marker?.target || null,
          pre_merge_head: marker?.pre_merge_head || null,
          work_item_id: marker?.wi_id ?? null,
          landed_commit: result.landedCommit || null,
          settlement: result.settlement || null,
          settle_error: result.settleError || null,
          snapshot_ref: result.snapshotRef || null,
          staged_files: result.stagedFiles || [],
          removed_worktrees: result.removedWorktrees,
          error: result.error || null,
        },
      });
    } catch { /* logging is observational */ }
  }
  return result;
}
