import { orphanedReviewTarget, parkedJobReviews } from "./orphaned-review.js";
import { tryHumanGateNameForPayload } from "../../../catalog/human-input.js";
import { promptFromGatePayload } from "./gate-prompt.js";
import { isReadyOneshotScopeSelection } from "./gate-readiness.js";
import { remoteEventMessage } from "./agent-activity-privacy.js";
import { getEvents, getEventsByWorkItem, getEventsByWorkItemSinceId, getEventsSinceId, getHeadEventId, getHumanGate, getJob, getWorkItem, listJobs, listJobsByWorkItem, listWorkItems } from "../../queue/functions/index.js";
import { isPushOfferJob, TERMINAL_JOB_STATUSES, TERMINAL_WORK_ITEM_STATUSES } from "../../queue/functions/common.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { shouldIncludeWorkItemInApprovalQueue } from "../../queue/functions/reviewable.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { composeInstanceStatus } from "./instance-status.js";
import { BACKGROUND_JOB_TYPES, OPEN_HUMAN_GATE_JOB_STATUSES_SQL, PARKED_JOB_STATUSES, PARKED_JOB_STATUSES_SQL } from "../../../catalog/job.js";
import { humanGateStateAllowsAnswer, humanGateStateIsActive } from "../../../catalog/human-input.js";
import { bridgeGateAnswerContract, bridgeGateKindForJob, bridgeGateStatusAllowsAnswer } from "./gate-contract.js";
import { buildReviewBrief } from "./review-brief.js";
import { pairingSessionSummary } from "../../pairing/functions/work-items.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_GATE_OPTIONS = 20;
const MAX_GATE_OPTION_VALUE_CHARS = 128;
const MAX_GATE_OPTION_LABEL_CHARS = 200;
const MAX_UNMERGED_WORK_ITEMS = 20;
const TERMINAL_JOB_STATUS_SET = new Set(TERMINAL_JOB_STATUSES);
const TERMINAL_WORK_ITEM_STATUS_SET = new Set(TERMINAL_WORK_ITEM_STATUSES);

function boundedLimit(value, fallback = DEFAULT_LIMIT) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_LIMIT, n));
}



function boundedText(value, maxChars = MAX_SUMMARY_CHARS) {
  if (value == null) return null;
  return String(value).slice(0, maxChars);
}

function finiteNumber(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * Project a work-item row onto the public control protocol. Never spread a
 * database row here: columns such as `source`, descriptions, metadata, and
 * future raw fields are intentionally outside the remote-control boundary.
 */
export function projectBridgeWorkItem(row, activeJobs = 0, { hasOpenGate = null } = {}) {
  if (!row) return null;
  const rawStatus = String(row.status || "");
  const status = rawStatus === "waiting_on_human" && hasOpenGate === false
    ? "running"
    : rawStatus;
  return {
    id: finiteNumber(row.id, 0),
    title: boundedText(row.title, MAX_SUMMARY_CHARS) || "",
    status,
    priority: String(row.priority || "normal"),
    active_job_count: Math.max(0, finiteNumber(activeJobs, 0)),
  };
}

/**
 * Project a job row onto the fields understood by Pocket Posse. Payloads,
 * results, logs, and provider output remain local even after redaction because
 * the relay's contract is summaries/ids/status only.
 */
export function projectBridgeJob(row) {
  if (!row) return null;
  return {
    id: finiteNumber(row.id, 0),
    work_item_id: row.work_item_id == null ? null : finiteNumber(row.work_item_id, null),
    job_type: String(row.job_type || ""),
    title: boundedText(row.title, MAX_SUMMARY_CHARS) || "",
    status: String(row.status || ""),
    provider: row.provider == null ? null : boundedText(row.provider, 200),
    model_name: row.model_name == null ? null : boundedText(row.model_name, 300),
  };
}

export function projectBridgeJobState(row) {
  if (!row) return null;
  let status = row.status;
  if (row.job_type === "human_input" && !TERMINAL_JOB_STATUS_SET.has(status)) {
    const gateState = humanGateContractState(row);
    if (gateState === "resolving") status = "running";
    else if (gateState === "resolved") status = "succeeded";
    else if (gateState === "superseded") status = "canceled";
  }
  return projectBridgeJob(status === row.status ? row : { ...row, status });
}

/**
 * Project persisted event rows to audit-style metadata. The nested event JSON
 * is deliberately excluded; even a redacted object can contain prohibited
 * source-shaped keys and is not consumed by the phone.
 */
export function projectBridgeEventRecord(row) {
  if (!row) return null;
  const eventType = String(row.event_type || "");
  return {
    id: finiteNumber(row.id, 0),
    work_item_id: row.work_item_id == null ? null : finiteNumber(row.work_item_id, null),
    job_id: row.job_id == null ? null : finiteNumber(row.job_id, null),
    attempt_id: row.attempt_id == null ? null : finiteNumber(row.attempt_id, null),
    event_type: eventType,
    actor_type: row.actor_type == null ? null : boundedText(row.actor_type, 100),
    actor_id: row.actor_id == null ? null : boundedText(row.actor_id, 200),
    message: boundedText(remoteEventMessage(row), MAX_SUMMARY_CHARS) || "",
    created_at: row.created_at == null ? null : String(row.created_at),
  };
}

function projectSelectorOptions(options) {
  if (!Array.isArray(options)) return [];
  return options
    .slice(0, MAX_GATE_OPTIONS)
    .map((option) => {
      if (!option || typeof option !== "object") return null;
      const value = boundedText(option.value, MAX_GATE_OPTION_VALUE_CHARS);
      const label = boundedText(option.label, MAX_GATE_OPTION_LABEL_CHARS);
      if (!value || !label) return null;
      return { value, label };
    })
    .filter(Boolean);
}

function projectSelector(selector) {
  if (!selector || typeof selector !== "object" || Array.isArray(selector)) return null;
  const projected = {};
  if (selector.status != null) projected.status = boundedText(selector.status, 80);
  const options = projectSelectorOptions(selector.options);
  if (options.length > 0) projected.options = options;
  return Object.keys(projected).length > 0 ? projected : null;
}

function projectUnmergedWorkItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, MAX_UNMERGED_WORK_ITEMS).map((item) => ({
    wi_id: item?.wi_id == null ? null : finiteNumber(item.wi_id, null),
    title: boundedText(item?.title, 240) || "",
    branch: boundedText(item?.branch, 240) || "",
  }));
}

/**
 * Strict allowlist for kind-specific gate details. This keeps push metadata
 * and one-shot selector choices useful without tunnelling arbitrary job
 * payloads through a field named `payload`.
 */
export function projectBridgeGateDetail(payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const detail = {};
  for (const key of ["subtype", "review_type", "remote", "push_branch", "target_branch"]) {
    if (payload[key] != null) detail[key] = boundedText(payload[key], 240);
  }
  if (payload.remote_oid != null) detail.remote_oid = boundedText(payload.remote_oid, 64);
  if (Array.isArray(payload.commits)) {
    detail.commits = payload.commits.slice(0, 32).map((entry) => ({
      commit: boundedText(entry?.commit, 64),
      email: boundedText(entry?.email, 320),
    }));
  }
  for (const key of ["ahead_count", "merged_count"]) {
    if (payload[key] != null) detail[key] = finiteNumber(payload[key], null);
  }
  if (typeof payload.working_tree_dirty === "boolean") {
    detail.working_tree_dirty = payload.working_tree_dirty;
  }
  const unmerged = projectUnmergedWorkItems(payload.unmerged_wis);
  if (unmerged.length > 0) detail.unmerged_wis = unmerged;
  const selector = projectSelector(payload.selector);
  if (selector) detail.selector = selector;
  const oneshotScope = projectSelector(payload.oneshot_scope);
  if (oneshotScope) detail.oneshot_scope = oneshotScope;
  return Object.keys(detail).length > 0 ? detail : null;
}

function hasSinceCursor(value) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function normalizeLatestEvents(rows) {
  return rows
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map(projectBridgeEventRecord);
}

function humanGateContractState(job) {
  if (job?.job_type !== "human_input") return null;
  if (job.human_gate_state != null) return job.human_gate_state;
  return getHumanGate(job.id)?.gate_state ?? null;
}

function isDurablyActiveJob(job) {
  if (TERMINAL_JOB_STATUS_SET.has(job?.status)) return false;
  if (job?.job_type !== "human_input") return true;
  return humanGateStateIsActive(humanGateContractState(job));
}

function isBridgeVisibleJob(job) {
  return !BACKGROUND_JOB_TYPES.has(job?.job_type);
}

function activeJobCount(jobs = []) {
  return jobs.filter((job) => (
    isDurablyActiveJob(job)
    && !isPushOfferJob(job)
    && isBridgeVisibleJob(job)
  )).length;
}

export function projectBridgeWorkItemFromJobs(workItem, jobs = []) {
  const rows = Array.isArray(jobs) ? jobs : [];
  return projectBridgeWorkItem(workItem, activeJobCount(rows), {
    hasOpenGate: rows.some((job) => !isPushOfferJob(job) && isOpenGateJob(job)),
  });
}



function gateRetryChain(originalJobId) {
  const lineage = [];
  const seen = new Set();
  let cursor = originalJobId ? getJob(originalJobId) : null;
  while (cursor && lineage.length < 8 && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    lineage.unshift({
      job_id: Number(cursor.id),
      job_type: cursor.job_type,
      title: boundedText(cursor.title, 100) || "",
    });
    cursor = cursor.parent_job_id ? getJob(cursor.parent_job_id) : null;
  }
  return lineage;
}

export function normalizeGate(job) {
  if (!job || job.job_type !== "human_input") return null;
  const payload = job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)
    ? job.payload
    : parseJobPayload(job);
  const contract = getHumanGate(job.id);
  const originalJobId = contract?.original_job_id == null
    ? null
    : Number(contract.original_job_id);
  const createdMs = Date.parse(job.created_at || job.updated_at || "");
  const kind = bridgeGateKindForJob(job, payload);
  // Review gates carry a bounded files-changed + assessor-verdict brief so
  // an operator can judge the work from the phone without any raw code
  // crossing the relay. Other gate kinds skip the git lookup entirely.
  let reviewBrief = null;
  if (kind === "review") {
    try {
      reviewBrief = buildReviewBrief(job);
    } catch { /* a brief is advisory; never break the gate list */ }
  }
  return {
    job_id: Number(job.id),
    work_item_id: job.work_item_id == null ? null : Number(job.work_item_id),
    kind,
    title: job.title || "",
    prompt: promptFromGatePayload(payload, { responsePrompt: true }),
    opened_at: job.updated_at || job.created_at || null,
    status: job.status,
    ...(reviewBrief ? { review_brief: reviewBrief } : {}),
    identity: {
      work_item_id: job.work_item_id == null ? null : Number(job.work_item_id),
      original_job_id: originalJobId,
      gate_job_id: Number(job.id),
      gate_kind: tryHumanGateNameForPayload(payload) || "legacy_unstructured",
      gate_generation: Number(contract?.generation || 1),
      gate_state: contract?.gate_state || "open",
      age_ms: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : null,
      retry_chain: gateRetryChain(originalJobId),
    },
    ...bridgeGateAnswerContract(payload),
    payload: projectBridgeGateDetail(payload),
  };
}

function isOpenGateJob(job) {
  if (job?.job_type !== "human_input") return false;
  const gateState = humanGateContractState(job);
  if (!humanGateStateAllowsAnswer(gateState)) return false;
  const payload = job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)
    ? job.payload
    : parseJobPayload(job);
  return bridgeGateStatusAllowsAnswer(job.status, payload) && isReadyOneshotScopeSelection(payload);
}

function summarizeWorkItem(wi) {
  const rawJobs = listJobsByWorkItem(wi.id);
  return projectBridgeWorkItemFromJobs(wi, rawJobs);
}

export function listQueueState({ status = null, limit = DEFAULT_LIMIT } = {}) {
  if (Array.isArray(status) && status.length === 0) {
    return { total: 0, shown: 0, work_items: [] };
  }
  const rows = status == null
    ? listWorkItems().filter((wi) => !TERMINAL_WORK_ITEM_STATUS_SET.has(wi.status))
    : listWorkItems(status);
  const capped = rows.slice(0, boundedLimit(limit));
  return {
    total: rows.length,
    shown: capped.length,
    work_items: capped.map(summarizeWorkItem),
  };
}

export function listJobsState({ work_item_id = null, workItemId = null, status = null, limit = DEFAULT_LIMIT } = {}) {
  const wiId = work_item_id ?? workItemId ?? null;
  let rows = wiId == null ? listJobs(status) : listJobsByWorkItem(wiId, status);
  if (status && Array.isArray(status) && status.length === 0) rows = [];
  const capped = rows.filter(isBridgeVisibleJob).slice(0, boundedLimit(limit));
  return {
    jobs: capped.map(projectBridgeJobState),
  };
}

function openGatePage(workItemId, limit, cursor) {
  const size = boundedLimit(limit);
  const query = getDb().prepare(`
    SELECT j.*, hg.gate_state AS human_gate_state
    FROM jobs j LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.job_type = 'human_input' AND j.status IN (${OPEN_HUMAN_GATE_JOB_STATUSES_SQL})
      AND j.id < ? ${workItemId == null ? "" : "AND j.work_item_id = ?"}
    ORDER BY j.id DESC
  `);
  const rows = workItemId == null ? query.iterate(cursor) : query.iterate(cursor, workItemId);
  const gates = [];
  for (const job of rows) {
    if (!isOpenGateJob(job)) continue;
    if (gates.length === size) {
      return { before_job_id: cursor, gates, next_before_job_id: gates.at(-1).job_id };
    }
    gates.push(normalizeGate(job));
  }
  return { before_job_id: cursor, gates };
}

// Jobs and work items have independent numeric IDs. Page the distinct IDs
// and return both rows when their IDs coincide, so neither can be skipped.
function gateWaitPage(cursor, limit) {
  const size = boundedLimit(limit);
  const ids = getDb().prepare(`
    SELECT id FROM jobs WHERE status IN (${PARKED_JOB_STATUSES_SQL}) AND id < ?
    UNION
    SELECT id FROM work_items WHERE status IN (${PARKED_JOB_STATUSES_SQL}) AND id < ?
    ORDER BY id DESC LIMIT ?
  `).all(cursor, cursor, size + 1);
  const page = ids.slice(0, size);
  const jobs = page.map(({ id }) => getJob(id)).filter(job => job && PARKED_JOB_STATUSES.includes(job.status)
    && isBridgeVisibleJob(job) && !isPushOfferJob(job) && isDurablyActiveJob(job)).map(projectBridgeJobState);
  const workItems = page.map(({ id }) => getWorkItem(id)).filter(wi => wi && PARKED_JOB_STATUSES.includes(wi.status));
  return {
    before_wait_id: cursor, jobs, work_items: workItems.map(summarizeWorkItem),
    ...(ids.length > size ? { next_before_wait_id: page.at(-1).id } : {}),
  };
}

export function listGatesState({ before_wait_id = null, work_item_id = null, workItemId = null, before_job_id = null, limit = DEFAULT_LIMIT } = {}) {
  if (before_wait_id != null) return gateWaitPage(before_wait_id, limit);
  const wiId = work_item_id ?? workItemId ?? null;
  if (before_job_id != null) return openGatePage(wiId, limit, before_job_id);
  const rows = wiId == null ? listJobs() : listJobsByWorkItem(wiId);
  return { gates: rows.filter(isOpenGateJob).slice(0, boundedLimit(limit)).map(normalizeGate) };
}

export function getWorkItemState(workItemId, { eventLimit = 50 } = {}) {
  const wi = getWorkItem(workItemId);
  if (!wi) return null;
  const rawJobs = listJobsByWorkItem(workItemId);
  const jobs = rawJobs.filter(isBridgeVisibleJob).map(projectBridgeJobState);
  const reviewTarget = orphanedReviewTarget(wi, rawJobs);
  const parkedReviews = parkedJobReviews(wi, rawJobs);
  return {
    work_item: projectBridgeWorkItemFromJobs(wi, rawJobs),
    jobs,
    open_gates: rawJobs.filter(isOpenGateJob).map(normalizeGate).filter(Boolean),
    events: getEventsByWorkItem(workItemId, boundedLimit(eventLimit, 50)).map(projectBridgeEventRecord),
    reviewable: shouldIncludeWorkItemInApprovalQueue(wi, rawJobs),
    ...(parkedReviews.length ? { parked_job_reviews: parkedReviews } : {}),
    ...(reviewTarget ? { orphaned_review: reviewTarget } : {}),
  };
}

export function getJobState(jobId) {
  const job = getJob(jobId);
  return isBridgeVisibleJob(job) ? projectBridgeJobState(job) : null;
}

export function tailEvents({ workItemId = null, sinceId = null, limit = DEFAULT_LIMIT } = {}) {
  const capped = boundedLimit(limit);
  const hasSince = hasSinceCursor(sinceId);
  if (workItemId != null) {
    if (hasSince) return getEventsByWorkItemSinceId(workItemId, sinceId, capped).map(projectBridgeEventRecord);
    return normalizeLatestEvents(getEventsByWorkItem(workItemId, capped));
  }
  if (hasSince) return getEventsSinceId(sinceId, capped).map(projectBridgeEventRecord);
  return normalizeLatestEvents(getEvents(null, capped));
}

export function tailEventsEnvelope({
  workItemId = null,
  work_item_id = null,
  sinceEventId = null,
  since_event_id = null,
  sinceId = null,
  since_id = null,
  headId = null,
  head_id = null,
  bridgeEpoch = null,
  expectedBridgeEpoch = null,
  limit = DEFAULT_LIMIT,
} = {}) {
  if (
    expectedBridgeEpoch != null &&
    bridgeEpoch != null &&
    String(expectedBridgeEpoch) !== String(bridgeEpoch)
  ) {
    return {
      ok: false,
      reason: "bridge_epoch_changed",
      bridge_epoch: String(bridgeEpoch),
      head_event_id: getHeadEventId(),
    };
  }
  const liveHead = getHeadEventId();
  const requestedHead = headId ?? head_id;
  const fixedHead = requestedHead == null || requestedHead === ""
    ? liveHead
    : Math.min(liveHead, Math.max(0, Number(requestedHead) || 0));
  const since = sinceEventId ?? since_event_id ?? sinceId ?? since_id ?? 0;
  const capped = boundedLimit(limit);
  const candidates = tailEvents({
    workItemId: workItemId ?? work_item_id,
    sinceId: since,
    limit: Math.min(MAX_LIMIT, capped + 1),
  }).filter((event) => Number(event.id) <= fixedHead);
  const events = candidates.slice(0, capped);
  const nextEventId = Number(events.at(-1)?.id ?? since ?? 0) || 0;
  let hasMore = candidates.length > events.length;
  if (!hasMore && events.length === capped && nextEventId < fixedHead) {
    hasMore = tailEvents({
      workItemId: workItemId ?? work_item_id,
      sinceId: nextEventId,
      limit: 1,
    }).some((event) => Number(event.id) <= fixedHead);
  }
  return {
    events,
    ...(bridgeEpoch ? { bridge_epoch: String(bridgeEpoch) } : {}),
    head_event_id: fixedHead,
    live_head_event_id: liveHead,
    next_event_id: nextEventId,
    has_more: hasMore,
    replay_complete: !hasMore,
  };
}

export function collectStateSnapshot({
  providerUsage = null,
  limit = DEFAULT_LIMIT,
  headEventId = 0,
  bridgeEpoch = null,
} = {}) {
  const capped = boundedLimit(limit);
  const allWorkItems = listWorkItems();
  const workItems = allWorkItems.slice(0, capped).map(summarizeWorkItem);
  const durablyActiveJobs = listJobs().filter(isDurablyActiveJob);
  const visibleJobs = durablyActiveJobs
    .filter((job) => !isPushOfferJob(job))
    .filter(isBridgeVisibleJob);
  const jobs = visibleJobs.slice(0, capped).map(projectBridgeJobState);
  const isParked = row => PARKED_JOB_STATUSES.includes(row.status);
  const waitsTruncated = visibleJobs.slice(capped).some(isParked) || allWorkItems.slice(capped).some(isParked);
  const openGates = durablyActiveJobs.filter(isOpenGateJob);
  let instanceStatus = null;
  let session = null;
  try {
    instanceStatus = composeInstanceStatus(getDb());
  } catch {
    // Older DB without runtime_status — snapshot simply omits it.
  }
  try { session = pairingSessionSummary(); } catch { /* older schema/no active session */ }
  return {
    generated_at: new Date().toISOString(),
    head_event_id: Number(headEventId || 0),
    ...(bridgeEpoch ? { bridge_epoch: String(bridgeEpoch) } : {}),
    work_items: workItems,
    jobs,
    open_gates: openGates.slice(0, capped).map(normalizeGate),
    ...(waitsTruncated ? { gate_waits_truncated: true } : {}),
    ...(openGates.length > capped ? { gates_truncated: true } : {}),
    instance_status: instanceStatus,
    provider_usage: providerUsage,
    session,
  };
}
