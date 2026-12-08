import { humanGateStateIsActive } from "../../../catalog/human-input.js";
import { createHash } from "node:crypto";
import { ASSESSABLE_JOB_TYPES, PARKED_JOB_STATUSES, TERMINAL_JOB_STATUSES } from "../../../catalog/job.js";
import { TERMINAL_WORK_ITEM_STATUSES } from "../../../catalog/work-item.js";
import { createJobVerdictGate } from "../../queue/functions/job-verdict-gate.js";
import { getHumanGate, getJob, getWorkItem, runInTransaction, listJobsByWorkItem } from "../../queue/functions/index.js";

// A work-item decision is appropriate only when review work is parked and no
// human gate can still own it. Bind the decision to the observed queue revision.
function hasActiveGate(jobs) {
  return jobs.some(job => job.job_type === "human_input" && !TERMINAL_JOB_STATUSES.includes(job.status)
    && humanGateStateIsActive(getHumanGate(job.id)?.gate_state));
}

function workItemReviewRevision(wi, jobs) {
  const versions = jobs.map(job => [job.id, job.status, job.state_version, job.bridge_change_seq])
    .sort((a, b) => a[0] - b[0]);
  return createHash("sha256").update(JSON.stringify([
    wi.id, wi.updated_at, wi.bridge_change_seq, wi.branch_name, wi.merge_state, versions,
  ])).digest("hex");
}

export function orphanedReviewTarget(wi, jobs) {
  if (wi?.status !== "waiting_on_review" || hasActiveGate(jobs)) return null;
  return { work_item_id: wi.id, revision: workItemReviewRevision(wi, jobs) };
}

export function orphanedReviewIsCurrent(wi, target) {
  if (!wi || target?.work_item_id !== wi.id || typeof target.revision !== "string") return false;
  return orphanedReviewTarget(wi, listJobsByWorkItem(wi.id))?.revision === target.revision;
}

export const STALE_ORPHANED_REVIEW = Object.freeze({
  ok: false, reason: "stale_review", message: "The review changed. Check the open gates again.",
});

// Older implementation/assessment jobs can park without ever creating their
// assessment gate. Offer the same gate used by the CLI's operator verdict.
export function parkedJobReviews(wi, jobs) {
  if (!wi || TERMINAL_WORK_ITEM_STATUSES.includes(wi.status) || hasActiveGate(jobs)) return [];
  const parked = jobs.filter(job => PARKED_JOB_STATUSES.includes(job.status)
    && (ASSESSABLE_JOB_TYPES.has(job.job_type) || job.job_type === "assess"));
  if (!parked.length) return [];
  const revision = workItemReviewRevision(wi, jobs);
  return parked.map(job => ({ job_id: job.id, title: job.title, revision }));
}

export function openParkedJobReview({ job_id, revision }) {
  return runInTransaction(() => {
    const job = getJob(job_id);
    if (!job || !job.work_item_id) return STALE_ORPHANED_REVIEW;
    const candidates = parkedJobReviews(getWorkItem(job.work_item_id), listJobsByWorkItem(job.work_item_id));
    if (!candidates.some(target => target.job_id === job.id && target.revision === revision)) return STALE_ORPHANED_REVIEW;
    const gate = createJobVerdictGate(job, "Operator requested a review of this parked job.");
    return { ok: true, gate_job_id: gate.id };
  });
}
