import { TERMINAL_JOB_STATUSES, DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { UNIT_TEST_SCOPE_REFUSALS } from "../../../catalog/unit-test-runner.js";
import { hasActiveJobLease, jobHoldsWriteLockForPath, siblingWriteLocks } from "./file-locks.js";
import { normPath } from "../../../shared/scope/functions/path.js";
import { projectLockScope, projectPathFromRepository, repositoryPathPrefix } from "../../../shared/scope/functions/repository-scope.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { isTestCollateralPath } from "../../../shared/policies/functions/scope-auto-approval.js";

const paths = (values) => (Array.isArray(values) ? values : [])
  .filter((value) => typeof value === "string" && value.trim()).map(normPath);
const createRoots = payload => paths(payload.create_roots).map(root => root.replace(/\/+$/, "")).filter(Boolean);
const underRoot = (file, root) => file === root || file.startsWith(root + "/");

export function jobTestPaths(payload = {}) {
  return [...new Set([...paths(payload.tests_to_run),
    ...paths(payload.files_to_modify).filter(isTestCollateralPath),
    ...paths(payload.files_to_create).filter(isTestCollateralPath)])];
}

// A new scope grant cannot silently take over another task's assignment.
// This is only for scope requests. It never determines who can run a test.
export function plannedTestOwners(job, payload = {}) {
  if (!job?.work_item_id) return new Map();
  const root = Number(payload.root_job_id || payload.original_job_id || job.id);
  const owners = new Map();
  const roots = new Map();
  const prefix = repositoryPathPrefix(payload);
  for (const sibling of getDb().prepare("SELECT id, status, payload_json FROM jobs WHERE work_item_id = ? AND job_type IN ('dev', 'fix')").all(job.work_item_id)) {
    if (sibling.id === Number(job.id) || TERMINAL_JOB_STATUSES.includes(sibling.status)) continue;
    const data = JSON.parse(sibling.payload_json || "{}");
    if (Number(data.root_job_id || data.original_job_id || sibling.id) === root) continue;
    // Discovery can recognize tests outside conventional test directories.
    // Reserve every pending write and deletion for lookups of candidate tests.
    // Payloads are repository-relative. Compare them in the same project
    // namespace as the file locks, including parent/child repository overlaps.
    const scope = projectLockScope(data, {
      files: [...paths(data.files_to_modify), ...paths(data.files_to_create), ...paths(data.files_to_delete)],
      roots: createRoots(data),
    });
    for (const file of scope.files) owners.set(normPath(file), sibling.id);
    for (const root of scope.roots) roots.set(normPath(root), sibling.id);
  }
  const get = requested => {
    const file = normPath(projectPathFromRepository(prefix, normPath(requested)));
    if (owners.has(file)) return owners.get(file);
    for (const [root, id] of roots) if (underRoot(file, root)) return id;
    return undefined;
  };
  return { get, has: file => get(file) !== undefined };
}

// Project only the developer handoff. Assessment and integration retain
// the original obligations and reevaluate ownership on the current tree.
export function developerTestSelection(job, payload) {
  const deferred = [];
  if (!Array.isArray(payload.tests_to_run) || !payload.tests_to_run.length) return { selection: payload, deferred };
  const owners = siblingWriteLocks(job, payload);
  const tests = payload.tests_to_run.filter((file) => {
    const owner = owners.get(paths([file])[0]);
    if (!owner) return true;
    deferred.push("Deferred test " + file + " awaits edits from job #" + owner + ".");
    return false;
  });
  return { selection: deferred.length ? { ...payload, tests_to_run: tests } : payload, deferred };
}

// Whether another lineage's dev or fix job in the work item is still open: its
// edits and tests may be half-written in the shared branch.
export function hasUnfinishedSiblingDevJobs(job, payload = {}) {
  if (!job?.work_item_id) return false;
  const root = Number(payload.root_job_id || payload.original_job_id || job.id);
  return getDb().prepare("SELECT id, status, payload_json FROM jobs WHERE work_item_id = ? AND job_type IN ('dev', 'fix')").all(job.work_item_id)
    .some((sibling) => {
      if (sibling.id === Number(job.id) || TERMINAL_JOB_STATUSES.includes(sibling.status)) return false;
      let data = {};
      try { data = JSON.parse(sibling.payload_json || "{}"); } catch { /* unreadable payload: still a sibling */ }
      return Number(data.root_job_id || data.original_job_id || sibling.id) !== root;
    });
}

// Discovery identifies runnable tests. Only a live assignment grants access.
// A read-only selection never gives the job permission to edit the test.
export function jobTestPermission(jobId, requestedPath) {
  if (jobId == null) return null;
  const job = getDb().prepare("SELECT * FROM jobs WHERE id = ?").get(Number(jobId));
  if (job && !DEV_ROLE_JOB_TYPES.has(job.job_type)) return null;
  if (!hasActiveJobLease(job)) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.INACTIVE_JOB,
    reason: "Running a test requires an active job lease.",
  };
  const payload = JSON.parse(job.payload_json || "{}");
  const file = paths([requestedPath])[0];
  const writable = file && (paths(payload.files_to_modify).includes(file) || paths(payload.files_to_create).includes(file)
    || createRoots(payload).some(root => underRoot(file, root)));
  if (!file || (!writable && !paths(payload.tests_to_run).includes(file))) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.OUTSIDE_SCOPE,
    reason: "This test is outside the job's test selection and writable scope.",
  };
  const owner = siblingWriteLocks(job, payload).get(file);
  if (owner) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.PENDING_SIBLING_WRITE,
    reason: `Test is locked by job #${owner}.`,
  };
  if (!jobHoldsWriteLockForPath(job.id, file)) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.MISSING_LOCK,
    reason: "The job no longer holds the required lock for this test.",
  };
  return { allowed: true };
}
