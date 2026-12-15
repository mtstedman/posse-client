import { cleanupMergedSubRepositoryBranches, unmountSubRepositoriesForCleanup } from "./sub-repository-cleanup.js";
import { SUB_REPOSITORY_MOUNT_KEPT } from "./sub-repository-worktrees.js";
// lib/domains/git/functions/workflow-cleanup.js
// Worktree GC, snapshot removal, and WI branch cleanup helpers.

import fs from "fs";
import path from "path";
import { getDb } from "../../../shared/storage/functions/index.js";
import { getWorkItem, latestWorkItemReopen, logEvent, setMergeState } from "../../queue/functions/index.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { disposeWorkItemAtlasGraph } from "../../integrations/functions/atlas.js";
import { emitWiCleanup as emitAtlasV2WiCleanup, isAtlasV2EmissionEnabled } from "../../atlas/classes/v2/PipelineHooks.js";
import { C } from "../../../shared/format/functions/colors.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { throwIfAborted } from "../../runtime/functions/yield.js";
import { getRuntimeRoot } from "../../runtime/functions/paths.js";
import { GIT_OPERATION_TIMEOUT_MS } from "./utils.js";
import { FORCE_REMOVE_OPTIONS, isWorktreeInUseError } from "./worktree-remove-options.js";
import {
  worktreePath as nativeWorktreePath,
  findLegacyWorktreeForWi as nativeFindLegacyWorktreeForWi,
  worktreeRoot as nativeWorktreeRoot,
  preserveDirtyWorktreeSnapshot as nativePreserveDirtyWorktreeSnapshot,
  deleteBranchPreservingTip as nativeDeleteBranchPreservingTip,
  gcWorktreesAsync,
  preserveCorruptWorktreeContents,
  withWorktreeLock as nativeWithWorktreeLock,
} from "./worktree.js";
import { GIT_WORKFLOW_TASK_TIMEOUT_MS } from "./workflow-context.js";
import { mergedSourceState } from "./merged-source.js";
import { isStillMergeWork } from "./merge-work.js";
import { checkoutKeepReason, isRegisteredCheckout } from "./checkout-ownership.js";

export function createCleanupWorkflowHelpers(context, { guardStartupDirtyTreeAsync }) {
  const { projectDir, currentTargetBranch, runGitWorkflowTaskOffMainThread, gitExec } = context;
  const withWorktreeLock = context.withWorktreeLock || nativeWithWorktreeLock;
  const canonicalWorktreePath = context.worktreePath || nativeWorktreePath;
  const findLegacyWorktreeForWi = context.findLegacyWorktree || nativeFindLegacyWorktreeForWi;
  const worktreeRoot = context.worktreeRoot || nativeWorktreeRoot;
  const deleteBranchPreservingTip = context.deleteBranchPreservingTip || nativeDeleteBranchPreservingTip;
  const preserveDirtyWorktreeSnapshot = context.preserveDirtyWorktreeSnapshot || nativePreserveDirtyWorktreeSnapshot;

  async function startupWorktreeCleanup({
    signal = null,
    onMsg = null,
    skipDirtyTreeGuard = false,
    recoveryPruneMinIntervalMs = undefined,
  } = {}) {
    if (!skipDirtyTreeGuard) {
      const guardResult = await guardStartupDirtyTreeAsync({
        reason: "startup cleanup",
        signal,
        onPhase: (event) => {
          if (typeof onMsg === "function" && event?.detail) onMsg(`Git dirty tree: ${event.detail}`);
        },
      });
      if (guardResult?.ok === false) return guardResult;
      throwIfAborted(signal);
    }
    const gcOptions = { signal };
    if (recoveryPruneMinIntervalMs !== undefined) gcOptions.recoveryPruneMinIntervalMs = recoveryPruneMinIntervalMs;
    await gcWorktreesAsync(projectDir, (msg) => {
      if (typeof onMsg === "function") {
        onMsg(msg);
      } else {
        console.log(`  ${C.yellow}${msg}${C.reset}`);
      }
    }, gcOptions);
  }


  function gitBranchExists(branchName, cwd) {
    try {
      gitExec(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], cwd, { timeoutMs: 3000 });
      return true;
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : err?.code;
      if (err?.gitCommandFailed === true && status === 1) return false;
      throw err;
    }
  }

  function sameFsPath(a, b) {
    if (!a || !b) return false;
    const left = path.resolve(a);
    const right = path.resolve(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  }

  function isManagedWiWorktreePath(worktreePath, wiId) {
    if (wiId == null) return false;
    const resolved = path.resolve(worktreePath);
    const root = worktreeRoot(projectDir);
    if (!sameFsPath(path.dirname(resolved), root)) return false;
    const dirName = path.basename(resolved);
    const canonicalName = `wi-${wiId}`;
    return dirName === canonicalName || dirName.startsWith(`${canonicalName}-`);
  }

  function uniqueFsPaths(paths) {
    const result = [];
    for (const candidate of paths) {
      if (!candidate) continue;
      const resolved = path.resolve(candidate);
      if (!result.some((existing) => sameFsPath(existing, resolved))) result.push(resolved);
    }
    return result;
  }

  function gitTopLevelPath(cwd) {
    return path.resolve(gitExec(["rev-parse", "--show-toplevel"], cwd, { timeoutMs: 3000 }).trim());
  }

  function gitWorktreeEntries(cwd) {
    const raw = gitExec(["worktree", "list", "--porcelain"], cwd, { timeoutMs: 10000 });
    const entries = [];
    let current = null;
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        current = { path: line.slice("worktree ".length).trim(), branch: null };
        entries.push(current);
        continue;
      }
      if (current && line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).trim();
      }
      if (line.trim() === "") current = null;
    }
    return entries;
  }

  function gitWorktreePathsForBranch(branchName, cwd) {
    return gitWorktreeEntries(cwd)
      .filter((entry) => entry.branch === `refs/heads/${branchName}`)
      .map((entry) => entry.path);
  }

  /**
   * Remove a checkout Git has registered, or a directory it has not. False
   * when it stays: `onKept` hears why. A checkout Git lists is removed by Git
   * alone, whose refusal stands (19a0a31 expanded review C2).
   * @param {string} worktreePath
   * @param {string} cwd
   * @param {{ claim?: import("./checkout-ownership.js").CheckoutClaim, onKept?: ((reason: string) => void) | null }} [options]
   */
  function gitWorktreeRemove(worktreePath, cwd, { claim = { mergeOk: true }, onKept = null } = {}) {
    const target = path.resolve(worktreePath);
    const projectRoot = path.resolve(cwd);
    const mainRoot = gitTopLevelPath(cwd);
    if (sameFsPath(target, projectRoot) || sameFsPath(target, mainRoot)) {
      return false;
    }

    const kept = (reason) => { onKept?.(reason); return false; };
    const keep = checkoutKeepReason(gitExec, cwd, target, claim);
    if (keep) return kept(keep);
    // A mount that must stay keeps the worktree: the forced removal below
    // would delete it. A failure to look at the mounts is the caller's to
    // see.
    try { unmountSubRepositoriesForCleanup(gitExec, cwd, target, claim); }
    catch (error) {
      if (error?.code === SUB_REPOSITORY_MOUNT_KEPT) return kept(error.message);
      throw error;
    }
    if (isRegisteredCheckout(gitExec, cwd, target)) {
      try {
        gitExec(["worktree", "remove", worktreePath, "--force"], cwd, { timeoutMs: GIT_OPERATION_TIMEOUT_MS });
      } catch (err) {
        const removalFailedOnFilesystem = /failed to delete ['"].+['"]:/i.test(String(err?.message || err || ""));
        if (isWorktreeInUseError(err) || !removalFailedOnFilesystem) throw err;
        try { gitExec(["worktree", "prune"], cwd, { timeoutMs: GIT_OPERATION_TIMEOUT_MS }); } catch { /* retry after filesystem cleanup */ }
        // Git unregisters a checkout it could not delete whole; what it left
        // is then only files. One it still lists, it did not give up.
        if (isRegisteredCheckout(gitExec, cwd, target)) throw err;
        if (fs.existsSync(worktreePath)) {
          try {
            fs.rmSync(worktreePath, FORCE_REMOVE_OPTIONS);
          } catch {
            return false;
          }
        }
      }
    } else if (fs.existsSync(worktreePath)) {
      try {
        fs.rmSync(worktreePath, FORCE_REMOVE_OPTIONS);
      } catch {
        return false;
      }
    }
    gitExec(["worktree", "prune"], cwd, { timeoutMs: GIT_OPERATION_TIMEOUT_MS });
    return !fs.existsSync(worktreePath);
  }

  function gitWorktreePorcelain(worktreePath) {
    return gitExec(["status", "--porcelain"], worktreePath, { timeoutMs: 5000 }).trim();
  }

  function nulSeparatedPaths(raw) {
    return String(raw || "").split("\0").filter(Boolean);
  }

  /**
   * Proof that a stash-shaped snapshot commit (worktree tree W with parents
   * HEAD, index I, untracked U) holds every byte of the worktree's current
   * dirt, so removing the worktree loses nothing a restore cannot bring back.
   * Any doubt answers false: a directory fallback, an unreadable ref, an
   * untracked directory (a nested repository is captured only as a gitlink),
   * a non-regular untracked file, or any content mismatch.
   */
  function snapshotCoversWorktreeDirt(wtDir, snapshotRef) {
    if (typeof snapshotRef === "object" && snapshotRef?.storageType !== "git-ref") return false;
    const refName = String(typeof snapshotRef === "object" ? snapshotRef?.refName || "" : snapshotRef || "");
    if (!refName.startsWith("refs/")) return false;
    const opts = { timeoutMs: GIT_OPERATION_TIMEOUT_MS };
    try {
      const [commit, ...parents] = gitExec(["rev-list", "--parents", "-n", "1", refName, "--"], wtDir, opts).trim().split(/\s+/);
      if (!commit || parents.length !== 3) return false;
      if (gitExec(["rev-parse", "--verify", "HEAD"], wtDir, opts).trim() !== parents[0]) return false;
      // Exit 1 on any difference throws, which answers false below.
      gitExec(["diff", "--quiet", "--no-ext-diff", commit, "--"], wtDir, opts);
      gitExec(["diff", "--quiet", "--no-ext-diff", "--cached", parents[1], "--"], wtDir, opts);
      const untracked = nulSeparatedPaths(gitExec(
        ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"],
        wtDir,
        { ...opts, trim: false },
      ));
      if (untracked.length === 0) return true;
      if (untracked.some((relPath) => relPath.endsWith("/") || relPath.includes("\n"))) return false;
      if (!untracked.every((relPath) => fs.lstatSync(path.join(wtDir, relPath)).isFile())) return false;
      const captured = new Map();
      for (const entry of nulSeparatedPaths(gitExec(
        ["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--full-tree", parents[2]],
        wtDir,
        { ...opts, trim: false },
      ))) {
        const tab = entry.indexOf("\t");
        const [, type, oid] = entry.slice(0, tab).split(" ");
        if (type === "blob") captured.set(entry.slice(tab + 1), oid);
      }
      const hashes = gitExec(["hash-object", "--stdin-paths"], wtDir, { ...opts, input: `${untracked.join("\n")}\n` })
        .trim()
        .split(/\r?\n/);
      return hashes.length === untracked.length
        && untracked.every((relPath, index) => captured.get(relPath) === hashes[index].trim());
    } catch {
      return false;
    }
  }

  function logWorktreeSnapshotCleanupFailure(wi, wtDir, message, extra = {}) {
    logEvent({
      work_item_id: wi?.id ?? null,
      event_type: EVENT_TYPES.WORKTREE_CLEANUP_FAILED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message,
      event_json: JSON.stringify({
        worktree_path: wtDir,
        branch: wi?.branch_name || null,
        ...extra,
      }),
    });
  }

  function logExternalWorktreeCleanupSkipped(wi, branchName, worktreePaths) {
    const paths = uniqueFsPaths(worktreePaths);
    if (paths.length === 0) return;
    logEvent({
      work_item_id: wi?.id ?? null,
      event_type: EVENT_TYPES.WORKTREE_CLEANUP_FAILED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Skipped external worktree cleanup for ${branchName}; keeping branch metadata on WI#${wi?.id ?? "?"}`,
      event_json: JSON.stringify({
        branch: branchName,
        external_worktree_paths: paths,
        managed_root: worktreeRoot(projectDir),
      }),
    });
  }

  function hasPreservableWorktreeContents(wtDir) {
    const pending = [wtDir];
    while (pending.length > 0) {
      const current = pending.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const entry of entries) {
        if (path.resolve(current) === path.resolve(wtDir) && (entry.name === ".git" || entry.name === ".posse")) {
          continue;
        }
        if (entry.isDirectory()) pending.push(path.join(current, entry.name));
        else return true;
      }
    }
    return false;
  }

  function preserveStaleWorktree(wi, wtDir, reason, detail = {}) {
    let recoveryDir = null;
    try {
      recoveryDir = preserveCorruptWorktreeContents(wtDir, projectDir, {
        wiId: wi.id,
        branchName: wi.branch_name || null,
        recoveryRoot: path.join(getRuntimeRoot(projectDir), "recovered-worktrees"),
        reason: "unregistered_worktree",
      });
    } catch (err) {
      logWorktreeSnapshotCleanupFailure(
        wi,
        wtDir,
        `Could not preserve stale worktree contents; leaving worktree on disk: ${err?.message || String(err)}`,
        { reason, ...detail, error: err?.message || String(err) },
      );
      return false;
    }
    if (!recoveryDir && hasPreservableWorktreeContents(wtDir)) {
      logWorktreeSnapshotCleanupFailure(
        wi,
        wtDir,
        "Could not completely preserve stale worktree contents; leaving worktree on disk",
        { reason, ...detail },
      );
      return false;
    }
    if (recoveryDir) {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.WORKTREE_SNAPSHOT_WARNING,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `Preserved stale worktree contents at ${recoveryDir}`,
        event_json: JSON.stringify({
          worktree_path: wtDir,
          recovery_path: recoveryDir,
          branch: wi.branch_name || null,
          reason,
          ...detail,
        }),
      });
    }
    return true;
  }

  /**
   * Snapshot-gated single-worktree removal: snapshot any dirty state, then
   * remove only a worktree that verifies clean or whose remaining dirt the
   * snapshot is proven to hold (the native snapshot leaves the dirt in place;
   * what it cannot capture, e.g. a nested repository, refuses removal). The
   * admin lane may remove after any successful snapshot. Shared by
   * snapshotAndRemoveWorktreeOnly and cleanupWiBranch.
   */
  /**
   * `ownership`, when given, is re-checked under the worktree lock before the
   * checkout is touched, and again just before it is removed: `stillOwned()`
   * re-reads the queue, and Git must have nothing against the claim
   * (checkout-ownership.js): the checkout still on `branch` at `expectedTip`,
   * or detached at a commit some ref holds, not locked, and with no operation
   * unfinished in it (85bd754 operator merge recheck F2; 19a0a31 squash and
   * checkout ownership review 2; expanded review C2-C4). On a mismatch
   * nothing more is done to it and `onSuperseded()` is called; otherwise
   * `beforeRemoval()` runs, under the lock. Without `ownership`, the claim is
   * the work item's own: its branch, or another `posse/wi-<id>` one, while it
   * is still `expectedWork` when that is given.
   */
  function snapshotGateAndRemoveWorktree(wi, wtDir, reason, { requireCleanWorktree = false, ownership = null, expectedWork = null } = {}) {
    let removed = false;
    // Posse leaves an unfinished `git merge` for an agent to resolve, and a
    // discard takes it along (its snapshot holds the files). In a merged work
    // item's checkout it is somebody else's.
    const claim = ownership
      ? { branch: ownership.branch, expectedTip: ownership.expectedTip }
      : { branch: wi.branch_name || null, workItemId: wi.id, mergeOk: true };
    // Why the checkout stays, or null; false when this could not be told.
    const keepReason = () => {
      try {
        if (ownership && !ownership.stillOwned()) return "the work item changed";
        if (expectedWork && !isStillMergeWork(wi.id, expectedWork)) return "the work item was reopened or moved to another branch";
        return checkoutKeepReason(gitExec, projectDir, wtDir, claim);
      } catch (err) {
        logWorktreeSnapshotCleanupFailure(wi, wtDir,
          `Could not confirm the worktree is still this cleanup's; leaving it on disk: ${err?.message || String(err)}`,
          { reason, error: err?.message || String(err) });
        ownership?.onSuperseded({ error: err?.message || String(err) });
        return false;
      }
    };
    const stillThisCleanups = () => {
      const keep = keepReason();
      if (keep === null) return true;
      if (keep === false) return false;
      if (ownership) ownership.onSuperseded({ worktree_path: wtDir, kept_because: keep });
      else logWorktreeSnapshotCleanupFailure(wi, wtDir, `Leaving worktree on disk: ${keep}`, { reason, kept_because: keep });
      return false;
    };
    const onKept = (kept) => logWorktreeSnapshotCleanupFailure(wi, wtDir, `Leaving worktree on disk: ${kept}`, { reason, kept_because: kept });
    withWorktreeLock(wtDir, projectDir, () => {
      if (!stillThisCleanups()) return;
      ownership?.beforeRemoval?.();
      let topLevel = null;
      let topLevelError = null;
      try {
        topLevel = gitTopLevelPath(wtDir);
      } catch (err) {
        topLevelError = err;
      }
      let registered = false;
      try {
        registered = isRegisteredCheckout(gitExec, projectDir, wtDir);
      } catch (err) {
        logWorktreeSnapshotCleanupFailure(
          wi,
          wtDir,
          `Could not inspect Git worktree registration; leaving worktree on disk: ${err?.message || String(err)}`,
          { reason, error: err?.message || String(err) },
        );
        return;
      }
      if (!registered || !topLevel || !sameFsPath(topLevel, wtDir)) {
        const preserved = preserveStaleWorktree(wi, wtDir, reason, {
          registered,
          resolved_top_level: topLevel,
          top_level_error: topLevelError?.message || null,
        });
        if (!preserved) return;
        try {
          removed = gitWorktreeRemove(wtDir, projectDir, { claim, onKept });
        } catch (err) {
          logWorktreeSnapshotCleanupFailure(
            wi,
            wtDir,
            `Could not remove preserved stale worktree; leaving it on disk: ${err?.message || String(err)}`,
            { reason, error: err?.message || String(err), registered },
          );
        }
        return;
      }

      let snapshotSucceeded = false;
      let snapshotFailed = false;
      let snapshotRef = null;
      let status = "";
      try {
        status = gitWorktreePorcelain(wtDir);
        if (status && requireCleanWorktree) {
          logWorktreeSnapshotCleanupFailure(
            wi,
            wtDir,
            "Worktree cleanup refused because it changed after review; refresh and resolve the live dirty state",
            { reason, porcelain: status },
          );
          return;
        }
        if (status) {
          snapshotRef = preserveDirtyWorktreeSnapshot(wtDir, projectDir, {
            reason,
            branchName: wi.branch_name || null,
            wiId: wi.id,
            onMsg: (msg) => logEvent({
              work_item_id: wi.id,
              event_type: EVENT_TYPES.WORKTREE_SNAPSHOT_WARNING,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: msg,
              event_json: JSON.stringify({ worktree_path: wtDir, branch: wi.branch_name || null }),
            }),
          });
          snapshotSucceeded = !!snapshotRef;
        }
      } catch (err) {
        snapshotFailed = true;
        logWorktreeSnapshotCleanupFailure(
          wi,
          wtDir,
          `Could not snapshot worktree before cleanup; leaving worktree on disk: ${err?.message || String(err)}`,
          { reason, error: err?.message || String(err) },
        );
      }

      let verifiedClean = false;
      let verifyRan = false;
      try {
        verifiedClean = gitWorktreePorcelain(wtDir) === "";
        verifyRan = true;
      } catch (err) {
        if (!snapshotSucceeded) {
          logWorktreeSnapshotCleanupFailure(
            wi,
            wtDir,
            `Could not verify worktree cleanliness before cleanup; leaving worktree on disk: ${err?.message || String(err)}`,
            { reason, error: err?.message || String(err), snapshot_failed: snapshotFailed },
          );
        }
      }

      const snapshottedRemovalAllowed = snapshotSucceeded && (
        context.allowSnapshottedWorktreeRemoval === true
        || (verifyRan && !verifiedClean && snapshotCoversWorktreeDirt(wtDir, snapshotRef))
      );
      if (!verifiedClean && !snapshottedRemovalAllowed && (verifyRan || !snapshotSucceeded)) {
        if (!snapshotFailed) {
          logWorktreeSnapshotCleanupFailure(
            wi,
            wtDir,
            snapshotSucceeded
              ? `Worktree cleanup skipped because the snapshot at ${snapshotRef} could not be verified to hold all of the worktree's uncommitted state; leaving worktree on disk`
              : "Worktree cleanup skipped because dirty state was not snapshotted and worktree is not clean",
            { reason, porcelain: status, ...(snapshotSucceeded ? { snapshot_ref: String(snapshotRef) } : {}) },
          );
        }
        return;
      }

      if (!stillThisCleanups()) return;
      try {
        removed = gitWorktreeRemove(wtDir, projectDir, { claim, onKept });
      } catch (err) {
        logWorktreeSnapshotCleanupFailure(
          wi,
          wtDir,
          `Could not remove worktree after cleanup gate passed; leaving it on disk: ${err?.message || String(err)}`,
          { reason, error: err?.message || String(err) },
        );
      }
    });
    return removed;
  }

  /**
   * Snapshot any dirty state and remove the worktree directory only — preserves the
   * branch (and its commits) so the user can retry a failed merge or re-approve.
   * Mirrors boot GC behavior (snapshot-then-remove), without touching the branch.
   */
  function snapshotAndRemoveWorktreeOnly(wi, reason, { expectedWork = null } = {}) {
    if (!wi) return;
    const canonical = canonicalWorktreePath(projectDir, wi.id);
    const legacy = findLegacyWorktreeForWi(projectDir, wi.id);
    const candidates = [canonical];
    if (legacy && legacy !== canonical) candidates.push(legacy);

    for (const wtDir of candidates) {
      if (!fs.existsSync(wtDir)) continue;
      snapshotGateAndRemoveWorktree(wi, wtDir, reason, { expectedWork });
    }
    try { gitExec(["worktree", "prune"], projectDir, { timeoutMs: 10000 }); } catch { /* best effort */ }
  }

  /**
   * Clean up a WI's branch and worktree. Uses canonical wi-{id} path and also
   * reaps any legacy slug-suffixed worktree. `expectedWork` ({ branch,
   * reopenEventId }) names the work a caller that ran earlier cleans up for,
   * such as a merge: a work item reopened or moved to another branch since is
   * a follow-up whose branch, worktree and record are left alone (73e8177
   * operator review F3). Checked before anything is removed, before the
   * branch is deleted, and in the transaction that clears the record.
   *
   * A cleanup after a merge (no `clearMergeState`) that names no work is for
   * the merge the queue records now, and for nothing when there is none: a
   * work item reopened before a delayed cleanup starts no longer says merged,
   * whatever the row its caller kept (19a0a31 expanded review C1). A merge
   * from before records were kept is held to its branch and latest reopen.
   * `clearMergeState` discards the work item's branch, merged or not.
   */
  function cleanupWiBranch(wi, {
    clearMergeState = false,
    requireCleanWorktree = false,
    expectedWork = null,
  } = {}) {
    const targetBranch = currentTargetBranch();
    if (!wi.branch_name) return true;
    const leftAlone = (why, detail) => {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.GIT_BRANCH_PRESERVED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `Left WI#${wi.id}'s branch and checkout as they are: ${why}`,
        event_json: JSON.stringify({ branch: wi.branch_name, kept_because: why, ...detail }),
      });
      return false;
    };
    // A cleanup after any merge, not only the operator's, deletes the branch
    // only at the commit the merge took, as recorded when it landed (19a0a31
    // branch deletion review).
    let namedByQueue = false;
    if (!expectedWork) {
      const current = getWorkItem(wi.id);
      // Cleaned up already.
      if (!clearMergeState && current && !current.branch_name) return true;
      const merged = current?.merge_state === "merged" && current.branch_name === wi.branch_name ? mergedSourceState(current) : null;
      expectedWork = merged?.work || null;
      if (!clearMergeState) {
        if (merged?.state === "missing") {
          expectedWork = { branch: current.branch_name, reopenEventId: latestWorkItemReopen(wi.id)?.id ?? null, sourceHead: null };
        }
        if (!expectedWork) {
          return leftAlone(merged ? `its merge record is not of ${wi.branch_name} as it is now`
            : `WI#${wi.id} is not merged on ${wi.branch_name} now`, { superseded: true });
        }
        namedByQueue = true;
      }
    }
    const stillExpectedWork = () => {
      if (!expectedWork) return true;
      const current = getWorkItem(wi.id);
      return !!current && current.branch_name === expectedWork.branch && wi.branch_name === expectedWork.branch
        && (!namedByQueue || current.merge_state === "merged")
        && (latestWorkItemReopen(wi.id)?.id ?? null) === (expectedWork.reopenEventId ?? null);
    };
    // The commit the merge took: a branch that moved past it holds work not
    // on the target (19a0a31 review). A branch already gone holds none.
    const branchTip = () => {
      const ref = `refs/heads/${expectedWork.branch}`;
      const listing = String(gitExec(["for-each-ref", "--format=%(objectname) %(refname)", ref], projectDir, { timeoutMs: 10000, trim: false }) || "");
      for (const line of listing.split(/\r?\n/u)) {
        const [oid, ...name] = line.trim().split(" ");
        if (name.join(" ") === ref) return oid;
      }
      return null;
    };
    const stillAtMergedCommit = () => {
      if (!expectedWork?.sourceHead) return true;
      const tip = branchTip();
      return tip == null || tip === expectedWork.sourceHead;
    };
    const leftForFollowUp = (detail = null) => {
      const moved = detail?.moved_past_merge === true;
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.GIT_BRANCH_PRESERVED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: moved
          ? `Left WI#${wi.id}'s branch${detail?.worktree_path ? " and checkout" : ""} as it is: ${expectedWork.branch} has commits after the one that merged`
          : detail?.kept_because
            ? `Left WI#${wi.id}'s branch and checkout as they are: ${detail.kept_because}`
            : `Left WI#${wi.id}'s branch${detail?.worktree_path ? " and checkout" : ""} as it is: it was reopened or moved off ${expectedWork.branch} since ${expectedWork.branch} merged`,
        event_json: JSON.stringify({ branch: expectedWork.branch, superseded: true, merged_source: expectedWork.sourceHead || null, ...(detail || {}) }),
      });
      return false;
    };
    // Whether the queue still names the merge's work, and its branch still
    // holds the merged commit, or what changed.
    const stillTheMergedWork = () => {
      if (!stillExpectedWork()) return { owned: false, detail: null };
      if (!stillAtMergedCommit()) return { owned: false, detail: { moved_past_merge: true } };
      return { owned: true };
    };
    const initial = stillTheMergedWork();
    if (!initial.owned) return leftForFollowUp(initial.detail);

    const canonical = canonicalWorktreePath(projectDir, wi.id);
    const legacy = findLegacyWorktreeForWi(projectDir, wi.id);
    const branchName = wi.branch_name;
    const candidates = [];
    const addCandidate = (candidate) => {
      if (!candidate) return;
      const resolved = path.resolve(candidate);
      if (!candidates.some((existing) => sameFsPath(existing, resolved))) candidates.push(resolved);
    };
    const skippedExternalWorktrees = [];
    const addManagedCandidate = (candidate) => {
      if (!candidate) return;
      const resolved = path.resolve(candidate);
      if (!isManagedWiWorktreePath(resolved, wi.id)) {
        if (!skippedExternalWorktrees.some((existing) => sameFsPath(existing, resolved))) {
          skippedExternalWorktrees.push(resolved);
        }
        return;
      }
      addCandidate(resolved);
    };

    // 1. Remove worktree(s) first (branch delete fails if checked out)
    if (fs.existsSync(canonical)) addManagedCandidate(canonical);
    if (legacy && !sameFsPath(legacy, canonical) && fs.existsSync(legacy)) addManagedCandidate(legacy);
    for (const wtPath of gitWorktreePathsForBranch(branchName, projectDir)) addManagedCandidate(wtPath);
    const atlasCleanupResults = [
      disposeWorkItemAtlasGraph({ projectDir: projectDir, workItemId: wi.id }),
    ];
    let managedWorktreeCleanupFailed = false;
    let supersededAt = null;
    for (const wtPath of candidates) {
      const disposeWorktreeGraph = () => atlasCleanupResults.push(
        disposeWorkItemAtlasGraph({ projectDir: projectDir, workItemId: wi.id, worktreePath: wtPath }),
      );
      // A cleanup for a merge disposes of a checkout only once it holds the
      // checkout's lock and has found it still that merge's: the work item
      // can be reopened, and the checkout switched to the follow-up, while
      // the candidates are listed (85bd754 operator merge recheck F2).
      let ownershipDetail = null;
      const ownership = !expectedWork ? null : {
        branch: expectedWork.branch,
        expectedTip: expectedWork.sourceHead || null,
        stillOwned: () => {
          const now = stillTheMergedWork();
          ownershipDetail = now.detail;
          return now.owned;
        },
        onSuperseded: (detail) => { supersededAt = { ...(ownershipDetail || {}), ...detail }; },
        beforeRemoval: disposeWorktreeGraph,
      };
      if (!ownership) disposeWorktreeGraph();
      // Snapshot-gated: reject/kill/requeue paths reach here with worktrees
      // that can hold uncommitted work (reviewer fixes, a just-killed agent's
      // writes) — bare force-removal destroyed it unsnapshotted. A refusal
      // leaves the worktree; the branch delete below then fails closed and
      // keeps the WI's branch metadata.
      const removed = snapshotGateAndRemoveWorktree(
        wi,
        wtPath,
        clearMergeState ? "wi-branch-discard" : "wi-branch-cleanup",
        { requireCleanWorktree, ownership },
      );
      if (supersededAt) return leftForFollowUp(supersededAt);
      if (!removed && fs.existsSync(wtPath)) managedWorktreeCleanupFailed = true;
    }
    try { gitExec(["worktree", "prune"], projectDir, { timeoutMs: 10000 }); } catch (err) {
      logWorktreeSnapshotCleanupFailure(
        wi,
        canonical,
        `Could not prune Git worktree metadata after cleanup: ${err?.message || String(err)}`,
        { branch: branchName, error: err?.message || String(err) },
      );
      return false;
    }
    if (managedWorktreeCleanupFailed) return false;
    const remainingExternalWorktrees = gitWorktreePathsForBranch(branchName, projectDir)
      .filter((wtPath) => !isManagedWiWorktreePath(wtPath, wi.id));
    if (remainingExternalWorktrees.length > 0) {
      logExternalWorktreeCleanupSkipped(wi, branchName, [
        ...skippedExternalWorktrees,
        ...remainingExternalWorktrees,
      ]);
      return false;
    }
    // 2. Delete branch: a merge's, only at the commit that merged.
    const beforeDelete = expectedWork ? stillTheMergedWork() : { owned: true };
    if (!beforeDelete.owned) return leftForFollowUp(beforeDelete.detail);
    const deleteResult = deleteBranchPreservingTip(projectDir, branchName, {
      targetBranch: targetBranch,
      reason: clearMergeState ? "wi-branch-discard" : "wi-branch-cleanup",
      wiId: wi.id,
      ...(expectedWork?.sourceHead ? { expectedTip: expectedWork.sourceHead } : {}),
      onMsg: (msg) => logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.GIT_BRANCH_PRESERVED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: msg,
        event_json: JSON.stringify({ branch: branchName, target_branch: targetBranch }),
      }),
    });
    if (deleteResult.reason === "branch_moved") return leftForFollowUp({ moved_past_merge: true });
    const branchDeleted = deleteResult.ok;
    const branchStillExists = gitBranchExists(branchName, projectDir);
    if (!branchDeleted || branchStillExists) {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.GIT_BRANCH_CLEANUP_FAILED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `Could not delete branch ${branchName}; keeping branch metadata on WI#${wi.id}`,
        event_json: JSON.stringify({ branch: branchName, candidates, delete_result: deleteResult }),
      });
      return false;
    }
    if (!clearMergeState && !cleanupMergedSubRepositoryBranches({
      projectDir, workItemId: wi.id, branch: branchName, deleteBranch: deleteBranchPreservingTip,
    })) return false;
    // 3. Clear branch info from WI record (only reset merge_state on rejection/deletion)
    const db = getDb();
    const cleared = runImmediateTransaction(db, () => {
      if (!stillExpectedWork()) return false;
      db.prepare(`UPDATE work_items SET branch_name = NULL, merge_base_hash = NULL, updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), wi.id);
      if (clearMergeState) setMergeState(wi.id, null);
      return true;
    });
    if (!cleared) return leftForFollowUp();
    if (isAtlasV2EmissionEnabled()) {
      const atlasCleanupNeedsRetry = atlasCleanupResults.some((result) => result?.ok !== true);
      emitAtlasV2WiCleanup({
        payload: {
          wi_id: Number(wi.id),
          branch: String(branchName || ""),
          disposition: clearMergeState ? "abandoned" : "merged",
          cleanup_completed_inline: !atlasCleanupNeedsRetry,
        },
        enqueueWarmJob: atlasCleanupNeedsRetry,
        onError: () => { /* outbox failure must not block cleanup */ },
      });
    }
    return true;
  }

  function cleanupWiBranchAsync(wi, {
    clearMergeState = false,
    requireCleanWorktree = false,
    expectedWork = null,
    signal = null,
    timeoutMs = GIT_WORKFLOW_TASK_TIMEOUT_MS,
  } = {}) {
    return runGitWorkflowTaskOffMainThread(
      "cleanupWiBranch",
      { wi, clearMergeState, requireCleanWorktree, expectedWork },
      { signal, timeoutMs },
    );
  }

  function snapshotAndRemoveWorktreeOnlyAsync(wi, reason, { expectedWork = null, ...workerOptions } = {}) {
    return runGitWorkflowTaskOffMainThread("snapshotAndRemoveWorktreeOnly", { wi, reason, expectedWork }, workerOptions);
  }


  return {
    startupWorktreeCleanup,
    gitBranchExists,
    gitWorktreePathsForBranch,
    gitWorktreeRemove,
    cleanupWiBranch,
    cleanupWiBranchAsync,
    snapshotAndRemoveWorktreeOnly,
    snapshotAndRemoveWorktreeOnlyAsync,
  };
}
