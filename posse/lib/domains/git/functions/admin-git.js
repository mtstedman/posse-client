// Direct system-Git adapter for operator/admin commands and local Git hooks.
//
// Agent work remains behind the native daemon/MCP toolchain. Bossy, other
// operator surfaces, and fresh hook processes are not agent dispatch, so their
// Git probes/workflows must not depend on native heartbeat availability.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { getRuntimeRoot } from "../../runtime/functions/paths.js";
// Pure-fs snapshot writer shared with the domain twins; calling it never
// touches the native daemon (the admin lane supplies its own recoveryRootFn).
import { writeLegacyFallbackSnapshot } from "./worktree-snapshots.js";
import { adminGitExec, adminGitExecAsync } from "./admin-git-exec.js";
// Local file locks; resolving and taking them never calls the native daemon.
import { acquireWorktreeLock, gitStashLockPath } from "./worktree-locks.js";

export { adminGitExec, adminGitExecAsync };

export function adminWorktreeRoot(projectDir) {
  return path.join(path.resolve(projectDir), ".posse-worktrees");
}

export function adminWorktreePath(projectDir, wiId) {
  return path.join(adminWorktreeRoot(projectDir), `wi-${wiId}`);
}

export function findAdminLegacyWorktree(projectDir, wiId) {
  const root = adminWorktreeRoot(projectDir);
  const prefix = `wi-${wiId}-`;
  try {
    const entry = fs.readdirSync(root, { withFileTypes: true })
      .find((candidate) => candidate.isDirectory() && candidate.name.startsWith(prefix));
    return entry ? path.join(root, entry.name) : null;
  } catch {
    return null;
  }
}

function recoveryRefPart(value, fallback) {
  const normalized = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^[-./]+|[-./]+$/g, "");
  return normalized || fallback;
}

/**
 * The operator lane's branch deletion, on system Git: the same contract as the
 * native git.worktree.deleteBranchPreservingTip (worktree-branch-ops.js), which
 * this lane cannot call (19a0a31 branch deletion review). One commit is
 * examined, kept and deleted: `expectedTip`, or the commit refs/heads/<branch>
 * holds now. A symbolic branch and one a worktree has checked out, is
 * rebasing or is bisecting are refused, asked again once the commit is kept,
 * right before the ref goes (19a0a31 expanded review C6); so is the target
 * itself, which would be its own proof of being merged (C7). The ref goes in
 * one compare-and-swap at that commit without following a symbolic ref.
 */
export function adminDeleteBranchPreservingTip(projectDir, branchName, {
  targetBranch = "main",
  reason = "branch-cleanup",
  wiId = null,
  onMsg = null,
  expectedTip = null,
} = {}) {
  const branch = String(branchName || "").trim();
  if (!branch) return { ok: true, existed: false, deleted: false, snapshotRef: null, reason: "missing_branch_name" };
  const kept = (why, error = null, snapshotRef = null) => ({
    ok: false, existed: true, deleted: false, snapshotRef, reason: why, ...(error ? { error } : {}),
  });
  const git = (args) => adminGitExec(args, projectDir, { timeoutMs: 5000 });
  const ref = `refs/heads/${branch}`;
  let symbolic = false;
  try { git(["symbolic-ref", "-q", ref]); symbolic = true; } catch { symbolic = false; }
  if (symbolic) return kept("branch_symbolic", `${branch} is a symbolic reference; it is not deleted`);
  const target = `refs/heads/${targetBranch}`;
  let targetRef = target;
  try { targetRef = git(["symbolic-ref", "-q", target]) || target; } catch { /* not symbolic */ }
  if (target === ref || targetRef === ref) return kept("branch_is_target", `${branch} is the target branch its commits are checked against; it is not deleted`);
  let tip;
  try {
    tip = adminLocalBranchCommit(projectDir, ref);
  } catch (error) {
    return kept("branch_delete_failed", error?.message || String(error));
  }
  if (!tip) return { ok: true, existed: false, deleted: false, snapshotRef: null, reason: "branch_missing" };
  if (expectedTip && String(expectedTip).toLowerCase() !== tip.toLowerCase()) {
    return kept("branch_moved", `${branch} is at ${tip}, not ${expectedTip}`);
  }
  try {
    const inUse = adminBranchInUse(projectDir, ref);
    if (inUse) return kept("branch_in_use", inUse);
  } catch (error) {
    return kept("branch_delete_failed", error?.message || String(error));
  }

  let ancestorSafe = false;
  try {
    git(["merge-base", "--is-ancestor", tip, target]);
    ancestorSafe = true;
  } catch {
    ancestorSafe = false;
  }

  let snapshotRef = null;
  if (!ancestorSafe) {
    const wiPart = wiId == null ? "branch" : `wi-${recoveryRefPart(wiId, "unknown")}`;
    const branchPart = recoveryRefPart(branch, "tip").replace(/\//g, "-");
    const reasonPart = recoveryRefPart(reason, "cleanup").replace(/\//g, "-");
    snapshotRef = `refs/posse/recovery/${wiPart}-${reasonPart}-${branchPart}-${Date.now()}`;
    try {
      git(["update-ref", snapshotRef, tip]);
      if (git(["rev-parse", "--verify", "--quiet", `${snapshotRef}^{commit}`]) !== tip) {
        throw new Error(`${snapshotRef} does not hold ${tip}`);
      }
    } catch (error) {
      return kept("snapshot_failed", error?.message || String(error));
    }
  }

  let refusal = null;
  try {
    const inUse = adminBranchInUse(projectDir, ref);
    if (inUse) refusal = ["branch_in_use", inUse];
    else git(["update-ref", "--no-deref", "-d", ref, tip]);
  } catch (error) {
    let now = null;
    try { now = adminLocalBranchCommit(projectDir, ref); } catch { now = null; }
    refusal = [now && now !== tip ? "branch_moved" : "branch_delete_failed", error?.message || String(error)];
  }
  // Told once the deletion is settled, not between its check and the ref; and
  // however it went, the snapshot being there.
  if (snapshotRef && typeof onMsg === "function") onMsg(`Preserved ${branch} at ${snapshotRef} before branch cleanup`);
  if (refusal) {
    return kept(refusal[0], refusal[1], snapshotRef);
  }
  // The branch's own settings go with it, as `git branch -d` removes them.
  try { git(["config", "--remove-section", `branch.${branch}`]); } catch { /* none of its own */ }
  let gone = false;
  try { gone = adminLocalBranchCommit(projectDir, ref) == null; } catch { gone = false; }
  if (!gone) return kept("branch_still_exists", null, snapshotRef);
  return { ok: true, existed: true, deleted: true, snapshotRef, reason: ancestorSafe ? "ancestor_merged" : "snapshot_preserved" };
}

// The commit a local branch holds, by its exact full ref: null when there is
// no such branch. A Git failure throws.
function adminLocalBranchCommit(projectDir, ref) {
  const listing = adminGitExec(["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ref], projectDir, { timeoutMs: 5000, trim: false });
  for (const line of String(listing || "").split("\n")) {
    const [oid, type, ...name] = line.trim().split(" ");
    if (name.join(" ") !== ref) continue;
    if (type !== "commit") throw new Error(`${ref} does not hold a commit`);
    return oid;
  }
  return null;
}

// Where a worktree uses the branch: checked out, or reserved by a rebase or
// bisect in progress (Git lists a rebasing checkout as detached), including
// a stacked rebase that will move it (`rebase --update-refs`). null if none.
function adminBranchInUse(projectDir, ref) {
  let worktree = "";
  for (const line of String(adminGitExec(["worktree", "list", "--porcelain"], projectDir, { timeoutMs: 5000, trim: false }) || "").split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
    else if (line === `branch ${ref}`) return `checked out at ${worktree}`;
  }
  const common = path.resolve(projectDir, adminGitExec(["rev-parse", "--git-common-dir"], projectDir, { timeoutMs: 5000 }));
  let linked = [];
  try { linked = fs.readdirSync(path.join(common, "worktrees")).map((name) => path.join(common, "worktrees", name)); } catch { linked = []; }
  const short = ref.slice("refs/heads/".length);
  for (const gitDir of [common, ...linked]) {
    for (const [file, what] of [["rebase-merge/head-name", "being rebased"], ["rebase-apply/head-name", "being rebased"], ["BISECT_START", "being bisected"]]) {
      let named = null;
      try { named = fs.readFileSync(path.join(gitDir, file), "utf8").trim(); } catch { continue; }
      if (named === ref || (file === "BISECT_START" && named === short)) return `${what} in ${gitDir}`;
    }
    // Three lines a branch, its ref first, as Git's own branch deletion
    // reads them (19a0a31 recheck 3).
    let updateRefs = "";
    try { updateRefs = fs.readFileSync(path.join(gitDir, "rebase-merge", "update-refs"), "utf8"); } catch { continue; }
    if (updateRefs.split(/\r?\n/u).some((line, index) => index % 3 === 0 && line.trim() === ref)) return `reserved by a rebase in ${gitDir}`;
  }
  return null;
}

// The stash route fails on worktrees whose index holds unmerged entries
// (stale stash-apply/merge residue) — exactly the state the merge pre-flight
// must preserve before healing. Mirror the domain twins' degradation: write
// the dirty state as patches + untracked copies under the runtime recovery
// root instead of failing the operator command.
function adminDirectoryFallbackSnapshot(wtPath, projectDir, { reason, branchName, wiId, onMsg, status }) {
  const diffPatch = adminGitExec(["diff", "--binary"], wtPath, { trim: false });
  const stagedPatch = adminGitExec(["diff", "--binary", "--cached"], wtPath, { trim: false });
  const trackedDirty = [
    ...new Set(
      `${adminGitExec(["-c", "core.quotePath=false", "diff", "--name-only"], wtPath)}\n${adminGitExec(["-c", "core.quotePath=false", "diff", "--name-only", "--cached"], wtPath)}`
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const untracked = adminGitExec(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"], wtPath)
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  let headSha = null;
  try { headSha = adminGitExec(["rev-parse", "HEAD"], wtPath); } catch { headSha = null; }
  return writeLegacyFallbackSnapshot({
    wtPath,
    projectDir,
    reason,
    branchName,
    wiId,
    onMsg,
    status,
    diffPatch,
    stagedPatch,
    trackedDirty,
    untracked,
    dedupHash: null,
    headSha,
    recoveryRootFn: (dir) => path.join(getRuntimeRoot(dir), "recovered-worktrees"),
  });
}

export function adminPreserveDirtyWorktreeSnapshot(wtPath, projectDir, {
  reason = "dirty-worktree",
  branchName = null,
  wiId = null,
  onMsg = null,
} = {}) {
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  const safeReason = recoveryRefPart(reason, "dirty-worktree").replace(/\//g, "-");
  const wiPart = wiId == null ? "worktree" : `wi-${recoveryRefPart(wiId, "unknown")}`;
  const capturedAt = new Date().toISOString().replace(/[:.]/g, "-");
  const refName = `refs/posse/snapshots/${wiPart}-${safeReason}-${capturedAt}-${token}`;
  const message = `posse-snapshot:${reason}:${token}`;
  let stashLock = null;
  try {
    const status = adminGitExec(["status", "--porcelain"], wtPath, { timeoutMs: 5000 });
    if (!String(status || "").trim()) return null;
    // refs/stash is shared by every linked worktree: hold the stash lock from
    // push through drop, as the snapshot machinery does.
    const stashLockPath = gitStashLockPath(wtPath, projectDir);
    stashLock = acquireWorktreeLock(stashLockPath);
    if (!stashLock.acquired) throw new Error(`timed out waiting for the git stash lock: ${stashLockPath}`);
    try {
      adminGitExec(["stash", "push", "--include-untracked", "-m", message], wtPath);
    } catch {
      return adminDirectoryFallbackSnapshot(wtPath, projectDir, { reason, branchName, wiId, onMsg, status });
    }
    const entries = String(adminGitExec(["stash", "list", "--format=%H%x00%gd%x00%s"], wtPath) || "")
      .split(/\r?\n/)
      .map((line) => line.split("\0"))
      .filter((parts) => parts.length >= 3);
    const entry = entries.find((parts) => parts.slice(2).join("\0").includes(token));
    const stashHash = entry?.[0] || "";
    const stashRef = entry?.[1] || "";
    if (!stashHash || !stashRef) return null;
    adminGitExec(["update-ref", refName, stashHash], projectDir);
    try {
      adminGitExec(["stash", "apply", "--index", stashHash], wtPath);
    } catch (error) {
      if (typeof onMsg === "function") {
        onMsg(`snapshot restore failed after pinning ${refName}; restore manually with git stash apply ${refName} (${error?.message || String(error)})`);
      }
      return refName;
    }
    // A positional stash@{N} goes stale when any lane pushes or drops (see
    // utils.js): drop only the slot re-verified against the pinned hash.
    try {
      const dropRef = String(adminGitExec(["stash", "list", "--format=%H %gd"], wtPath) || "")
        .split(/\r?\n/)
        .map((line) => line.trim().split(" "))
        .find(([hash, slot]) => hash === stashHash && slot)?.[1];
      if (dropRef) adminGitExec(["stash", "drop", dropRef], wtPath);
    } catch { /* pinned ref remains authoritative */ }
    return refName;
  } catch (error) {
    if (typeof onMsg === "function") onMsg(`snapshot failed for ${wtPath}: ${error?.message || String(error)}`);
    throw error;
  } finally {
    if (stashLock?.acquired) stashLock.release();
  }
}
