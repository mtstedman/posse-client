import { TERMINAL_JOB_STATUSES, DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { UNIT_TEST_SCOPE_REFUSALS } from "../../../catalog/unit-test-runner.js";
import { gitExecAsync } from "../../git/functions/utils.js";
import fs from "node:fs";
import path from "node:path";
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

export function unfinishedTestOwners(job, payload = {}) {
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
  const owners = unfinishedTestOwners(job, payload);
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

function testFileIdentity(target) {
  if (fs.realpathSync(target) !== target) return null;
  const stat = fs.statSync(target, { bigint: true });
  return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : null;
}

// Await the native Git gate and route authorization. A sync probe can fail
// before Git runs, which tells us nothing about the file. Return null when
// verification itself is unavailable and never authorize on that result.
async function isCleanTest(cwd, file, signal) {
  if (!cwd || !file || path.isAbsolute(file) || file === ".." || file.startsWith("../")) return false;
  let target, before;
  try {
    target = path.resolve(fs.realpathSync(cwd), file);
    before = testFileIdentity(target);
    if (!before) return false;
  } catch { return false; }
  try {
    const options = { timeoutMs: 5000, signal };
    // --revs-only omits missing objects without turning an untracked
    // file into a Git error. Both HEAD and the index must resolve.
    const objects = await gitExecAsync(["rev-parse", "--revs-only", "HEAD:./" + file, ":./" + file], cwd, options);
    const [head, staged, extra] = objects.trim().split(/\r?\n/);
    if (!head || !staged) return false;
    const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
    if (!oid.test(head) || !oid.test(staged) || extra !== undefined) return null;
    if (head !== staged) return false;
    // Hash the content even for assume-unchanged and skip-worktree files.
    const actual = await gitExecAsync(["hash-object", "--path=" + file, "--", file], cwd, options);
    if (!oid.test(actual)) return null;
    return actual === head && testFileIdentity(target) === before;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

// Whether the job itself may write the file: its listed files, which include
// approved scope additions, and anything under its create roots.
function inOwnScope(payload, file) {
  if ([...paths(payload.tests_to_run), ...paths(payload.files_to_modify), ...paths(payload.files_to_create)].includes(file)) return true;
  return createRoots(payload).some(root => underRoot(file, root));
}

// A developer may run any committed test in the repository, and any test in
// its own selection or writable scope, committed or not. Refused: a test an unfinished sibling
// job owns, and a test outside the job's own scope that has uncommitted edits
// in the shared worktree, since another job may be halfway through writing it.
export async function jobTestPermission(jobId, requestedPath, { cwd = null, signal } = {}) {
  if (!jobId) return null;
  const job = getDb().prepare("SELECT * FROM jobs WHERE id = ?").get(Number(jobId));
  if (!job || !DEV_ROLE_JOB_TYPES.has(job.job_type)) return null;
  const payload = JSON.parse(job.payload_json || "{}");
  const file = paths([requestedPath])[0];
  const pending = owner => ({
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.PENDING_SIBLING_WRITE,
    reason: `Test is still being written by job #${owner}.`,
  });
  const owner = unfinishedTestOwners(job, payload).get(file);
  if (owner) return pending(owner);
  if (file && inOwnScope(payload, file)) return { allowed: true };
  const clean = await isCleanTest(cwd, file, signal);
  // A sibling can reserve the path while the Git reads are in flight.
  const newOwner = unfinishedTestOwners(job, payload).get(file);
  if (newOwner) return pending(newOwner);
  if (clean === null) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.VERIFICATION_UNAVAILABLE,
    reason: "Git verification was unavailable. Retry once the workspace is ready.",
  };
  if (!clean) return {
    allowed: false, code: UNIT_TEST_SCOPE_REFUSALS.UNCOMMITTED_OUTSIDE_SCOPE,
    reason: "Could not verify this test outside the job's scope as clean and committed.",
  };
  return { allowed: true };
}
