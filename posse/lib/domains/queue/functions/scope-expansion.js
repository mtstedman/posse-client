import { ENVIRONMENT_SETUP_APPROVAL_TIMEOUT_MS, ENVIRONMENT_SETUP_RESUME_WAIT_MAX_MS } from "../../../catalog/tools/environment-setup.js";
import { MUTATING_JOB_TYPES, DEV_ROLE_JOB_TYPES, EXECUTING_JOB_STATUSES, AWAITING_ANSWER_GATE_JOB_STATUSES } from "../../../catalog/job.js";
import { normalizeRepoRelativePath } from "../../runtime/functions/protected-paths.js";
import { parseJobPayload } from "./payload.js";

export const LIVE_SCOPE_WAIT_TIMEOUT_MS = ENVIRONMENT_SETUP_APPROVAL_TIMEOUT_MS;
export const LIVE_SCOPE_WAIT_EXEMPTION_SLACK_MS = 40_000;
export const LIVE_SCOPE_WAIT_MAX_EXEMPTION_MS = LIVE_SCOPE_WAIT_TIMEOUT_MS + ENVIRONMENT_SETUP_RESUME_WAIT_MAX_MS + LIVE_SCOPE_WAIT_EXEMPTION_SLACK_MS;

export function scopeRequestBatchEntries(request = {}) {
  const batch = Array.isArray(request?.batch)
    ? request.batch.filter((entry) => entry?.path)
    : [];
  if (batch.length > 0) return batch;
  return request?.path
    ? [{
        path: request.path,
        access: request.access,
        operation: request.operation,
        reason: request.reason,
      }]
    : [];
}

export function jobHasLivePendingScopeRequest(job, {
  nowMs = Date.now(),
  maxAgeMs = LIVE_SCOPE_WAIT_MAX_EXEMPTION_MS,
} = {}) {
  if (!job) return false;
  const payload = parseJobPayload(job);
  const pending = payload?._pending_scope_request;
  if (pending?.live_wait !== true || pending.decision || pending.abandoned === true) return false;
  if (maxAgeMs == null) return true;
  const requestedAtMs = Date.parse(String(pending.requested_at || ""));
  if (!Number.isFinite(requestedAtMs)) return false;
  const ageMs = Number(nowMs) - requestedAtMs;
  return ageMs >= -LIVE_SCOPE_WAIT_EXEMPTION_SLACK_MS
    && ageMs <= Math.max(0, Number(maxAgeMs) || 0);
}

/**
 * Whether an ended provider attempt parks its live scope request instead of
 * finishing: a BLOCKED handoff while the gate is still open keeps the exact
 * approval actionable, and an approval whose path another work item owns
 * (ownership deferred to the next lease) requeues the job without an attempt
 * charge whatever the agent reported.
 */
export function liveScopeRequestParksAttempt(pending, { completionStatus = null, gateStatus = null } = {}) {
  if (pending?.live_wait !== true) return false;
  if (pending.decision === "approved" && pending.ownership_deferred) return true;
  return completionStatus === "BLOCKED" && !pending.decision
    && AWAITING_ANSWER_GATE_JOB_STATUSES.includes(gateStatus);
}

export function grantApprovedScopeEntries(result, scopePredicates) {
  if (result?.approved !== true) return 0;
  let granted = 0;
  for (const entry of scopeRequestBatchEntries(result)) {
    if (!entry?.path) continue;
    if (scopePredicates?.policy?.grantWritePath?.(entry.path) !== false) granted += 1;
  }
  return granted;
}

// Scope grants permit a write but do not transfer responsibility for the
// rest of a sibling's task. Keep this advisory separate from lock admission.
export function plannedCreateOwners(current, requestedPath, jobs) {
  const owners = [];
  for (const sibling of jobs) {
    if (sibling.id === current.id || sibling.work_item_id !== current.work_item_id
        || !DEV_ROLE_JOB_TYPES.has(sibling.job_type) || sibling.status !== "queued") continue;
    const creates = parseJobPayload(sibling).files_to_create;
    if (!Array.isArray(creates) || !creates.some(file => normalizeRepoRelativePath(file) === requestedPath)) continue;
    owners.push({ job_id: sibling.id, title: String(sibling.title || "").replace(/\s+/g, " ").slice(0, 160) });
  }
  return owners;
}

export function plannedCreateNotice(entries) {
  const conflicts = entries.flatMap(entry => (entry.planned_creators || []).map(owner =>
    `${entry.path} is already planned for job #${owner.job_id} (${owner.title}).`));
  return conflicts.length
    ? " " + conflicts.join(" ") + " Coordinate shared files and leave the remaining work to their planned owners."
    : "";
}

// A queued hard dependent cannot run until this requester succeeds. Borrow
// only an exact, already planned path; roots and soft dependencies provide no
// such proof. Every sibling that owns the path must satisfy the same barrier.
export function dependentSiblingScopeApproval(current, requestedPath, access, jobs, dependencies) {
  if (current.status !== "running" || !DEV_ROLE_JOB_TYPES.has(current.job_type)) return null;
  const siblings = jobs.filter((job) => job.id !== current.id && job.work_item_id === current.work_item_id);
  const owners = siblings.filter((job) => {
    const payload = parseJobPayload(job);
    const creates = Array.isArray(payload.files_to_create) ? payload.files_to_create : [];
    const modifies = Array.isArray(payload.files_to_modify) ? payload.files_to_modify : [];
    const paths = access === "create" ? creates : [...modifies, ...creates];
    return paths.includes(requestedPath);
  });
  if (!owners.length) return null;
  if (!owners.every((job) => job.status === "queued" && dependencies.some((dep) =>
    dep.job_id === job.id && dep.depends_on_job_id === current.id && dep.dependency_kind === "hard"))) return null;
  // An active sibling with broad or unknown scope might also write this path.
  // Conservatively retain the gate until every sibling writer is idle.
  if (siblings.some((job) => EXECUTING_JOB_STATUSES.includes(job.status)
    && MUTATING_JOB_TYPES.has(job.job_type))) return null;
  return { reason: "dependent_sibling_scope", sibling_job_ids: owners.map((job) => job.id) };
}

// A timed-out scope wait does not prove that the requested integration became
// unnecessary. Preserve it as assessment evidence without granting any path.
export function unresolvedScopeRequests(payload = {}) {
  const allowed = new Set([...(payload.files_to_modify || []), ...(payload.files_to_create || [])]);
  return [payload._pending_scope_request, ...(payload._scope_request_abandonments || [])]
    .filter((request) => request && !request.decision)
    .flatMap(scopeRequestBatchEntries)
    .filter((entry) => !allowed.has(entry.path))
    .map(({ path, access, reason }) => ({ path, access, reason }));
}

export function renderUnresolvedScopeRequests(payload = {}) {
  const requests = unresolvedScopeRequests(payload);
  return requests.length ? ["Unresolved scope requests (no write authorization):",
    ...requests.map((entry) => `${entry.path} (${entry.access}): ${entry.reason || "reason not recorded"}`),
    "Determine whether each requested integration is still necessary for the task. A timeout or abandoned gate is not evidence that it was implemented; report any required missing integration as remaining work.",
  ].join("\n") : "";
}
