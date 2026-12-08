import { listActiveFileLocks } from "./file-locks.js";
import { isUnderRoot } from "../../../shared/scope/functions/path.js";
import { repositoryPathPrefix } from "../../../shared/scope/functions/repository-scope.js";
import { parseJobPayload } from "./payload.js";

function norm(value) {
  const normalized = String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").trim();
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function activeSiblingWriteLocks(job = {}, locks = null) {
  const allLocks = locks || listActiveFileLocks();
  const jobLocks = Array.isArray(allLocks?.jobs) ? allLocks.jobs : [];
  const wiId = Number(job?.work_item_id);
  const jobId = Number(job?.id);
  if (!Number.isFinite(wiId)) return [];
  const siblings = jobLocks.filter((lock) => {
    if (Number(lock?.work_item_id) !== wiId) return false;
    if (Number.isFinite(jobId) && Number(lock?.job_id) === jobId) return false;
    return true;
  });
  // Callers compare these with paths in the job's own worktree. A job in a
  // sub-repository shares that worktree only with siblings in the same
  // repository; lock rows name paths from the project, so keep those under
  // the repository's folder, relative to it, and the unbounded "*".
  const repository = job?.payload_json ? norm(repositoryPathPrefix(parseJobPayload(job))) : "";
  if (!repository) return siblings;
  const prefix = `${repository}/`;
  return siblings.flatMap((lock) => {
    const lockPath = norm(lock?.path);
    if (lockPath === "*") return [lock];
    return lockPath.startsWith(prefix) ? [{ ...lock, path: lockPath.slice(prefix.length) }] : [];
  });
}

export function activeLiveSiblingWriteLocks(job = {}, locks = null) {
  return activeSiblingWriteLocks(job, locks).filter((lock) => lock?.job_status !== "queued");
}

export function hasActiveSiblingWriteLocks(job = {}, locks = null) {
  return activeSiblingWriteLocks(job, locks).length > 0;
}

export function siblingLockSummary(locks = [], limit = 5) {
  return locks
    .slice(0, limit)
    .map((lock) => `#${lock.job_id}:${lock.path}`)
    .join(", ");
}

export function findActiveSiblingLockForPath(file, job = {}, {
  locks = null,
  includeRootLocks = true,
} = {}) {
  const normalizedFile = norm(file);
  if (!normalizedFile) return null;
  for (const lock of activeSiblingWriteLocks(job, locks)) {
    const lockPath = norm(lock?.path);
    if (!lockPath) continue;
    if (lockPath === "*") return lock;
    if (lock.lock_kind === "file" && normalizedFile === lockPath) return lock;
    if (
      includeRootLocks
      && lock.lock_kind === "root"
      && lockPath !== "."
      && (normalizedFile === lockPath || isUnderRoot(normalizedFile, [lockPath]))
    ) {
      return lock;
    }
  }
  return null;
}
