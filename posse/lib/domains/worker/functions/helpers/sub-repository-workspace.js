import path from "node:path";
import { ensureSubRepositoryAtlasWarm } from "./sub-repository-atlas.js";
// lib/domains/worker/functions/helpers/sub-repository-workspace.js
//
// Each dev job works in exactly one repository (planning/functions/
// repository-split.js). Job setup mounts the work item's sub-repository
// worktrees inside its main worktree (git/functions/sub-repository-
// worktrees.js): a main-repository job reads them there, and a job whose
// payload names a sub-repository works in that repository's mount.

import { C } from "../../../../shared/format/functions/colors.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../../catalog/event.js";
import { logEvent } from "../../../queue/functions/index.js";
import { isAbortError } from "../../../runtime/functions/yield.js";
import { listProjectSubRepositoriesForWorkspaceAsync, normalizeRepositoryPath } from "../../../git/functions/sub-repositories.js";
import {
  attachDetachedSubRepositoryAsync,
  ensureSubRepositoryMountAsync,
  recordSubRepositoryPointerAsync,
  subRepositoryMountPath,
} from "../../../git/functions/sub-repository-worktrees.js";
import { withWorktreeLockAsync } from "../../../git/functions/worktree-locks.js";
import { resolveSharedTrunkConfig, SharedTrunkConfigError } from "../../../git/functions/shared-trunk-config.js";

function firstLine(error) {
  return String(error?.message || error).split("\n")[0];
}

// Record any gitlink whose mount moved without its pointer (a commit whose
// record was interrupted). The record commit takes the main worktree's lock.
async function recordMovedPointersAsync(worker, job, { workItemId, mainWorktree, subRepositories, signal }) {
  for (const subRepository of subRepositories) {
    try {
      const record = await recordSubRepositoryPointerAsync({ projectDir: worker.projectDir, mainWorktree, subRepository, wiId: workItemId, signal });
      if (record.recorded) {
        worker.emit(job.id, `${C.dim}[system] WI#${workItemId} recorded ${subRepository.path} at ${String(record.pointer).slice(0, 8)} on the work item branch${C.reset}`);
      } else if (record.diverged) {
        worker.emit(job.id, `${C.yellow}[system] WI#${workItemId} ${subRepository.path} on the work item branch does not build on the commit the main branch records; left for the merge to reconcile${C.reset}`);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      worker.emit(job.id, `${C.yellow}[system] WI#${workItemId} could not record ${subRepository.path}'s commit on the work item branch: ${firstLine(error)}${C.reset}`);
    }
  }
}

/**
 * Whether the project's merges publish through a shared trunk. A setting that
 * is on but invalid still counts: the merge would go that way once repaired.
 */
export function sharedTrunkPublishesProject(projectDir, options = {}) {
  try {
    return resolveSharedTrunkConfig(projectDir, options).enabled === true;
  } catch (error) {
    return error instanceof SharedTrunkConfigError;
  }
}

/**
 * Mount the project's sub-repositories in a work item's main worktree and
 * return the job's own mount when its payload names a sub-repository (null
 * for a main-repository job, or a project without sub-repositories).
 *
 * @param {object} worker
 * @param {object} job
 * @param {{ workItemId: number, mainWorktree: string, branchName: string, payload: object, signal?: AbortSignal | null }} options
 * @returns {Promise<null | { mountPath: string, branch: string | null, created: boolean, subRepository: { path: string, kind: string } }>}
 */
export async function mountJobSubRepositoriesAsync(worker, job, { workItemId, mainWorktree, branchName, payload, signal = null }) {
  const repository = normalizeRepositoryPath(payload?.repository);
  let subRepositories;
  try {
    subRepositories = await listProjectSubRepositoriesForWorkspaceAsync(worker.projectDir, { signal });
  } catch (error) {
    // Only a job that works in a sub-repository needs the listing; any other
    // job runs without mounts rather than fail on it.
    if (isAbortError(error) || repository) throw error;
    worker.emit(job.id, `${C.yellow}[system] WI#${workItemId} sub-repositories not mounted: ${firstLine(error)}${C.reset}`);
    return null;
  }
  const ownRepository = repository ? subRepositories.find((entry) => entry.path === repository) : null;
  if (repository && !ownRepository) {
    throw Object.assign(new Error(`This job works in the ${repository} sub-repository, which is no longer a git repository in the project`), {
      code: "SUB_REPOSITORY_MISSING",
    });
  }
  // Shared-trunk publication lands one repository; a merge with nested
  // repository work is refused there. Say so before the job runs.
  if (ownRepository && sharedTrunkPublishesProject(worker.projectDir)) {
    throw Object.assign(new Error(`This job works in the ${repository} sub-repository, and this project publishes through a shared trunk, which cannot land nested repositories. Turn shared-trunk publication off for this project, or make the change in ${repository} outside this work item`), {
      code: "SUB_REPOSITORY_SHARED_TRUNK",
    });
  }
  if (subRepositories.length === 0) return null;
  let own = null;
  for (const subRepository of subRepositories) {
    const isOwn = subRepository === ownRepository;
    try {
      if (isOwn) {
        const attached = await attachDetachedSubRepositoryAsync(path.join(worker.projectDir, subRepository.path), { signal });
        if (attached) worker.emit(job.id, `${C.yellow}[system] WI#${workItemId} ${subRepository.path} had a detached HEAD; checked out ${attached}, which names the same commit, so its work has a branch to land on${C.reset}`);
      }
      const mount = await withWorktreeLockAsync(subRepositoryMountPath(mainWorktree, subRepository.path), worker.projectDir, () =>
        ensureSubRepositoryMountAsync({
          projectDir: worker.projectDir, mainWorktree, subRepository, branchName, createBranch: isOwn, signal,
        }));
      if (isOwn) own = { ...mount, subRepository };
      try {
        const atlasBaselineBranch = await ensureSubRepositoryAtlasWarm({ projectDir: worker.projectDir, repository: subRepository.path, signal });
        if (isOwn) own.atlasBaselineBranch = atlasBaselineBranch;
      } catch (error) {
        if (isAbortError(error)) throw error;
        worker.emit(job.id, `[atlas] Could not warm ${subRepository.path}: ${firstLine(error)}`);
      }
      if (mount.created) {
        logEvent({
          work_item_id: workItemId,
          job_id: job.id,
          event_type: EVENT_TYPES.WORKTREE_SUB_REPOSITORY_BRANCH_CREATED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Created ${branchName} in sub-repository ${subRepository.path}`,
          event_json: JSON.stringify({ repository: subRepository.path, branch: branchName, mount: mount.mountPath }),
        });
      }
    } catch (error) {
      if (isAbortError(error) || isOwn) throw error;
      // A main-repository job only reads the other repositories; one that
      // cannot be mounted is left out of its workspace.
      worker.emit(job.id, `${C.yellow}[system] WI#${workItemId} sub-repository ${subRepository.path} not mounted: ${firstLine(error)}${C.reset}`);
    }
  }
  await recordMovedPointersAsync(worker, job, { workItemId, mainWorktree, subRepositories, signal });
  return own;
}

/**
 * After a sub-repository job commits, record its repository's new commit on
 * the main worktree's branch (gitlink sub-repositories). A failure only
 * warns: the next job setup in the work item records it.
 *
 * @param {object} worker
 * @param {object} job  with `_mainWorktreePath` and `_subRepository` from setup
 * @param {{ signal?: AbortSignal | null }} [options]
 */
export async function recordJobSubRepositoryPointerAsync(worker, job, { signal = null } = {}) {
  if (!job?._mainWorktreePath || !job?._subRepository) return;
  await recordMovedPointersAsync(worker, job, {
    workItemId: job.work_item_id, mainWorktree: job._mainWorktreePath, subRepositories: [job._subRepository], signal,
  });
}
