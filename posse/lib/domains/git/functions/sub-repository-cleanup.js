import fs from "node:fs";
import path from "node:path";
import { getWorkItem } from "../../queue/functions/index.js";
import { disposeWorkItemAtlasGraph } from "../../integrations/functions/atlas.js";
import { isAbortError } from "../../runtime/functions/yield.js";
import { gitProjectPrefix } from "./project-paths.js";
import { isSubRepositoryCheckout, listSubRepositories, listSubRepositoriesAsync } from "./sub-repositories.js";
import { archiveSubRepositoryMerge, subRepositoryMergeJournal } from "./sub-repository-merge.js";
import { deleteBranchPreservingTipAsync } from "./worktree-branch-ops.js";
import { gitExecAsync } from "./utils.js";

/** A mount holds work, or is not this project's: its worktree must stay. */
export const SUB_REPOSITORY_MOUNT_KEPT = "SUB_REPOSITORY_MOUNT_KEPT";

export function unmountSubRepositoriesForCleanup(git, projectDir, worktreePath) {
  const prefix = gitProjectPrefix(git, projectDir);
  const mounts = listSubRepositories(projectDir, git).flatMap(repository => {
    const mount = path.join(worktreePath, prefix, repository.path);
    if (!fs.existsSync(path.join(mount, ".git"))) return [];
    const primary = path.join(projectDir, repository.path);
    const commonDir = cwd => fs.realpathSync(path.resolve(cwd, git(["rev-parse", "--git-common-dir"], cwd)));
    if (!isSubRepositoryCheckout(projectDir, repository.path) || commonDir(mount) !== commonDir(primary)) {
      throw Object.assign(new Error(`Sub-repository worktree ${mount} does not belong to ${primary}`), { code: SUB_REPOSITORY_MOUNT_KEPT });
    }
    if (git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], mount)) {
      throw Object.assign(new Error(`Sub-repository worktree ${mount} has uncommitted changes`), { code: SUB_REPOSITORY_MOUNT_KEPT });
    }
    return [{ mount, primary }];
  });
  for (const { mount, primary } of mounts) git(["worktree", "remove", mount], primary);
}

export function cleanupMergedSubRepositoryBranches({ projectDir, workItemId, branch, deleteBranch }) {
  const journal = subRepositoryMergeJournal(workItemId).filter(entry => entry.branch === branch && entry.landed);
  for (const entry of journal) {
    const cwd = path.join(projectDir, entry.path);
    if (!isSubRepositoryCheckout(projectDir, entry.path)) return false;
    const result = deleteBranch(cwd, branch, {
      targetBranch: entry.target, wiId: workItemId, reason: "sub-repository-merge-cleanup",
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
      const refs = await git(["for-each-ref", "--format=%(refname:short)%09%(worktreepath)", "refs/heads/posse/"], cwd);
      for (const record of refs.split("\n")) {
        const [branch, worktree] = record.split("\t");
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
        const result = await deleteBranchPreservingTipAsync(cwd, branch, {
          targetBranch, wiId, reason: "sub-repository-gc", signal, onMsg,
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
