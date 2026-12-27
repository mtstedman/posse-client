import { REPLAN_CANCELABLE_JOB_TYPES, STALE_CANCELABLE_JOB_STATUSES } from "../../../catalog/job.js";
import { isSequenceAllocationPath } from "../../../catalog/sequence-allocation.js";
import { planAnchorDrift } from "./plan-anchor.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { finalReviewScope } from "../../assessment/functions/final-review-snapshot.js";

// A pin can allocate an output whose name is no longer valid. Never guess
// its successor or silently turn the original requirement into permission.
export async function checkSequenceAllocation(job, payload, cwd, options) {
  if (!payload._plan_base_commit || !payload.files_to_create?.length || payload.repository
    || payload.task_mode && payload.task_mode !== "code") return;
  const pins = (payload.files_to_modify || []).filter(isSequenceAllocationPath);
  if (!pins.length) return;
  const drift = await planAnchorDrift(payload, pins, cwd, job.work_item_id, options);
  const changed = drift?.entries.filter(entry => entry.outside_commits.length || !entry.ancestry_known);
  if (!changed?.length) return;
  const paths = changed.map(entry => entry.path);
  throw Object.assign(new Error(
    `Sequence allocation changed since planning in ${paths.join(", ")}. Re-read the committed allocator, replace stale output names and update dependent references. Preserve independent work.`
  ), { handoffNeedsReplan: true, sequenceDrift: true, path: paths[0] });
}

// Only preserve queued jobs whose exact scope and dependency graph prove
// disjoint. Unknown scopes fall back to the ordinary replan.
export function allocationRepairJobs(job, jobs, dependencies) {
  const affected = new Set([job.id]);
  const scopes = new Map();
  for (const row of jobs) {
    if (row.id !== job.id) {
      if (!REPLAN_CANCELABLE_JOB_TYPES.has(row.job_type) || !STALE_CANCELABLE_JOB_STATUSES.includes(row.status)) continue;
      // A parked gate can itself hold prerequisites of a queued sibling.
      if (row.status !== "queued") return null;
    }
    const payload = parseJobPayload(row);
    const scope = finalReviewScope(payload);
    if (row.job_type !== "dev" || !scope.declared || scope.roots.length || !scope.files.size
      || payload.repository || payload._shared_contracts?.length) return null;
    scopes.set(row.id, scope.files);
  }
  if (!scopes.has(job.id)) return null;
  let previous;
  do {
    previous = affected.size;
    for (const edge of dependencies) {
      if (affected.has(edge.depends_on_job_id) && scopes.has(edge.job_id)) affected.add(edge.job_id);
    }
    const paths = new Set([...affected].flatMap(id => [...scopes.get(id)]));
    for (const [id, files] of scopes) {
      if ([...files].some(file => paths.has(file))) affected.add(id);
    }
  } while (previous !== affected.size);
  return affected;
}
