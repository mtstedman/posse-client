import fs from "node:fs";
import path from "node:path";
import { getWorkItem } from "../../queue/functions/index.js";
import { disposeWorkItemAtlasGraph } from "../../integrations/functions/atlas.js";
import { isAbortError } from "../../runtime/functions/yield.js";
import { checkoutKeepReason } from "./checkout-ownership.js";
import { gitProjectPrefix } from "./project-paths.js";
import { isSubRepositoryCheckout, listSubRepositories, listSubRepositoriesAsync } from "./sub-repositories.js";
import { archiveSubRepositoryMerge, subRepositoryMergeJournal } from "./sub-repository-merge.js";
import { mountClaim, SUB_REPOSITORY_MOUNT_KEPT } from "./sub-repository-worktrees.js";
import { deleteBranchPreservingTipAsync } from "./worktree-branch-ops.js";
import { gitExecAsync } from "./utils.js";

/** As unmountSubRepositoriesAsync, with a synchronous Git executor. */
export function unmountSubRepositoriesForCleanup(git, projectDir, worktreePath, claim = {}) {
  const prefix = gitProjectPrefix(git, projectDir);
  const mounts = listSubRepositories(projectDir, git)
    .map((repository) => ({ repository: repository.path, mount: path.join(worktreePath, prefix, repository.path), primary: path.join(projectDir, repository.path) }))
    .filter(({ mount }) => fs.existsSync(path.join(mount, ".git")));
  const kept = (message) => Object.assign(new Error(message), { code: SUB_REPOSITORY_MOUNT_KEPT });
  const assertRemovable = ({ repository, mount, primary }) => {
    const commonDir = cwd => fs.realpathSync(path.resolve(cwd, git(["rev-parse", "--git-common-dir"], cwd)));
    if (!isSubRepositoryCheckout(projectDir, repository) || commonDir(mount) !== commonDir(primary)) {
      throw kept(`Sub-repository worktree ${mount} does not belong to ${primary}`);
    }
    if (git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], mount)) {
      throw kept(`Sub-repository worktree ${mount} has uncommitted changes`);
    }
    const keep = checkoutKeepReason(git, primary, mount, mountClaim(claim));
    if (keep) throw kept(`Sub-repository worktree ${mount} must stay: ${keep}`);
  };
  if (mounts.length > 1) mounts.forEach(assertRemovable);
  for (const entry of mounts) {
    assertRemovable(entry);
    git(["worktree", "remove", entry.mount], entry.primary);
  }
}

export function cleanupMergedSubRepositoryBranches({ projectDir, workItemId, branch, deleteBranch }) {
  const journal = subRepositoryMergeJournal(workItemId).filter(entry => entry.branch === branch && entry.landed);
  for (const entry of journal) {
    const cwd = path.join(projectDir, entry.path);
    if (!isSubRepositoryCheckout(projectDir, entry.path)) return false;
    const result = deleteBranch(cwd, branch, {
      targetBranch: entry.target, wiId: workItemId, reason: "sub-repository-merge-cleanup",
      ...(entry.source ? { expectedTip: entry.source } : {}),
    });
    if (!result.ok) return false;
    // The branch is gone; a later branch of the same name starts a new record.
    archiveSubRepositoryMerge(workItemId, entry.path, branch);
    disposeWorkItemAtlasGraph({ projectDir: cwd, workItemId });
  }
  return true;
}

export async function gcSubRepositoryBranchesAsync(projectDir, onMsg, signal) {
  const git = (args, cwd, options) => gitExecAsync(args, cwd, { ...options, signal });
  const repositories = await listSubRepositoriesAsync(projectDir, git);
  for (const repository of repositories) {
    const cwd = path.join(projectDir, repository.path);
    if (!isSubRepositoryCheckout(projectDir, repository.path)) continue;
    try {
      await git(["worktree", "prune"], cwd);
      // The full ref: the short one of a branch a tag shares its name with
      // starts with `heads/` (19a0a31 expanded review C11).
      const refs = await git(["for-each-ref", "--format=%(refname)%09%(worktreepath)", "refs/heads/posse/"], cwd);
      for (const record of refs.split("\n")) {
        const [ref, worktree] = record.split("\t");
        const branch = ref.replace(/^refs\/heads\//u, "");
        const match = /^posse\/wi-(\d+)(?:-|$)/u.exec(branch);
        if (!match || worktree) continue;
        const wiId = Number(match[1]);
        const wi = getWorkItem(wiId);
        if (wi && wi.merge_state !== "merged") continue;
        const entry = subRepositoryMergeJournal(wiId)
          .find(row => row.path === repository.path && row.branch === branch && row.landed);
        if (wi && !entry) continue;
        const targetBranch = entry?.target || await git(["branch", "--show-current"], cwd);
        if (!targetBranch || targetBranch === branch) continue;
        // Only at the commit the nested merge took: a later commit keeps
        // the branch (19a0a31 branch deletion review).
        const result = await deleteBranchPreservingTipAsync(cwd, branch, {
          targetBranch, wiId, reason: "sub-repository-gc", signal, onMsg,
          ...(entry?.source ? { expectedTip: entry.source } : {}),
        });
        if (result.ok) {
          if (entry) archiveSubRepositoryMerge(wiId, repository.path, branch);
          disposeWorkItemAtlasGraph({ projectDir: cwd, workItemId: wiId });
        }
        else onMsg(`GC: could not clean ${repository.path} branch ${branch}: ${result.error || result.reason}`);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      onMsg(`GC: could not clean ${repository.path}: ${error.message}`);
    }
  }
}
