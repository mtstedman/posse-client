// @ts-check
//
// ATLAS v2 PipelineHooks — transactional outbox for ATLAS pipeline events.
//
// Each pipeline emission writes one row to the existing `events` table
// (audit / observability) AND enqueues an `atlas_warm` job, both inside the
// same DB transaction. If the host process crashes mid-emission, either
// both rows land or neither does. The warmer is just a posse role, so the
// scheduler picks up the queued job whenever it runs.
//
// Workstream E owns this file (emission side). Workstream F's warmer
// consumes the `atlas_warm` job that this module enqueues; the event row is
// purely for observability and is NOT what drives warming.

import { getDb } from "../../../../shared/storage/functions/index.js";
import {
  ATLAS_EVENTS,
  ATLAS_WARM_JOB_POLICY,
  ATLAS_WARM_JOB_TYPE,
} from "../../functions/v2/contracts/index.js";
import { ledgerBranchForWi } from "../../functions/v2/runtime-paths.js";
import { getAtlasIntegrationConfig } from "../../../integrations/functions/atlas/config.js";
import { normalizeAtlasV2Mode } from "../../../integrations/functions/atlas-v2-mode.js";
import { getLivePairingState } from "../../../pairing/functions/state.js";
import { leasedToSessionHost } from "../../../pairing/functions/compute-lease.js";
import { getRetrievalCache } from "./RetrievalCache.js";
import { TERMINAL_JOB_STATUSES } from "../../../../catalog/job.js";
import {
  WAITING_LANE_ATLAS_PURPOSES,
  WAITING_LANE_ATLAS_PURPOSE_VALUES,
  normalizeWaitingLaneGeneration,
} from "../../../../catalog/waiting-lane.js";
import {
  createJob,
  runImmediateTransaction,
  updateJobPayload,
} from "../../../queue/functions/index.js";

/** @typedef {import("../../functions/v2/contracts/events.js").AtlasEventName} AtlasEventName */
/** @typedef {import("../../functions/v2/contracts/events.js").ResearchCompletePayload} ResearchCompletePayload */
/** @typedef {import("../../functions/v2/contracts/events.js").DevLeasedPayload} DevLeasedPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").DevCommittedPayload} DevCommittedPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").MergedToMainPayload} MergedToMainPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").MainAdvancedPayload} MainAdvancedPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").ScipRestageRequestedPayload} ScipRestageRequestedPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").WiCleanupPayload} WiCleanupPayload */
/** @typedef {import("../../functions/v2/contracts/events.js").EmbeddingsResumePayload} EmbeddingsResumePayload */
/** @typedef {import("../../functions/v2/contracts/jobs.js").AtlasWarmJobPayload} AtlasWarmJobPayload */
/** @typedef {import("../../functions/v2/contracts/jobs.js").AtlasWarmPurpose} AtlasWarmPurpose */

const ATLAS_ACTOR_TYPE = "atlas";
const ATLAS_WARM_TERMINAL_STATUS_SET = new Set(TERMINAL_JOB_STATUSES);
const WAITING_LANE_ATLAS_PURPOSE_SET = new Set(WAITING_LANE_ATLAS_PURPOSE_VALUES);
const WAITING_LANE_PREPARATION_PURPOSE_SET = new Set([
  WAITING_LANE_ATLAS_PURPOSES.SNAPSHOT,
  WAITING_LANE_ATLAS_PURPOSES.CATCHUP,
]);
/** @type {ReadonlySet<AtlasEventName>} */
const CACHE_INVALIDATING_EVENTS = new Set([
  ATLAS_EVENTS.DEV_COMMITTED,
  ATLAS_EVENTS.MERGED_TO_MAIN,
  ATLAS_EVENTS.MAIN_ADVANCED,
  ATLAS_EVENTS.SCIP_RESTAGE_REQUESTED,
  ATLAS_EVENTS.SCIP_STAGED,
  ATLAS_EVENTS.WI_CLEANUP,
]);

function nowIso() {
  return new Date().toISOString();
}

/**
 * Read the exact warm state used by an agent-facing ATLAS handoff fence.
 * Merely enqueueing the warm is insufficient: the scheduler runs ATLAS on a
 * background lane, so a planner/dev/assessor can otherwise bind evidence from
 * the previous ledger head while the warm is still queued.
 */
export function getAtlasWarmJobCompletion(warmJobId) {
  const id = Number(warmJobId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, completed: false, skipped: "missing_warm_job_id", warmJobId: null };
  }
  const row = getDb().prepare(`
    SELECT id, job_type, status, payload_json, result_json, last_error
    FROM jobs
    WHERE id = ?
  `).get(id);
  if (!row || row.job_type !== ATLAS_WARM_JOB_TYPE) {
    return { ok: false, completed: false, skipped: "warm_job_missing", warmJobId: id };
  }
  const completed = ATLAS_WARM_TERMINAL_STATUS_SET.has(row.status);
  let sourceVerified = true;
  try {
    const payload = JSON.parse(row.payload_json || "{}");
    if (payload.purpose === "wi" && payload.commit_sha) {
      sourceVerified = JSON.parse(row.result_json || "{}").wi_source_verified === true;
    }
  } catch { sourceVerified = false; }
  return {
    ok: completed && row.status === "succeeded" && sourceVerified,
    completed,
    status: row.status,
    resultJson: row.result_json || null,
    error: row.last_error || (completed && !sourceVerified ? "WI source refresh was not verified" : null),
    warmJobId: id,
  };
}

export async function waitForAtlasWarmJobCompletion(warmJobId, {
  timeoutMs = 30_000,
  pollMs = 100,
} = {}) {
  const deadline = Date.now() + Math.max(0, Math.min(30_000, Number(timeoutMs) || 0));
  let completion = getAtlasWarmJobCompletion(warmJobId);
  while (!completion.completed && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(pollMs, remaining))));
    completion = getAtlasWarmJobCompletion(warmJobId);
  }
  return completion;
}

function parseJsonObject(value, fallback = {}) {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * @param {AtlasEventName} eventType
 * @returns {string} A human-readable description used as the `title` of the
 *   enqueued atlas_warm job.
 */
function warmJobTitle(eventType) {
  switch (eventType) {
    case ATLAS_EVENTS.RESEARCH_COMPLETE:
      return "ATLAS warm: per-WI prefetch after research";
    case ATLAS_EVENTS.DEV_LEASED:
      return "ATLAS warm: prepare WI view";
    case ATLAS_EVENTS.DEV_COMMITTED:
      return "ATLAS warm: refresh WI view after dev commit";
    case ATLAS_EVENTS.MERGED_TO_MAIN:
      return "ATLAS merge replay: WI partition onto main";
    case ATLAS_EVENTS.MAIN_ADVANCED:
      return "ATLAS reindex: incremental main refresh";
    case ATLAS_EVENTS.SCIP_RESTAGE_REQUESTED:
      return "ATLAS SCIP restage";
    case ATLAS_EVENTS.SCIP_STAGED:
      return "ATLAS SCIP intake: consume freshly staged artifacts";
    case ATLAS_EVENTS.WI_CLEANUP:
      return "ATLAS warm: WI cleanup view disposal";
    case ATLAS_EVENTS.EMBEDDINGS_RESUME:
      return "ATLAS embeddings resume: close vector index gap";
    case ATLAS_EVENTS.SELF_REPAIR:
      return "ATLAS self-repair: rebuild degraded layer";
    default:
      return `ATLAS warm: ${eventType}`;
  }
}

/**
 * @param {AtlasEventName} eventType
 * @returns {AtlasWarmPurpose}
 */
function purposeForEvent(eventType) {
  if (eventType === ATLAS_EVENTS.MAIN_ADVANCED) return "main-incremental";
  if (eventType === ATLAS_EVENTS.SCIP_STAGED) return "main-incremental";
  if (eventType === ATLAS_EVENTS.MERGED_TO_MAIN) return "main-merge";
  if (eventType === ATLAS_EVENTS.SCIP_RESTAGE_REQUESTED) return "scip-restage";
  if (eventType === ATLAS_EVENTS.WI_CLEANUP) return "wi-cleanup";
  if (eventType === ATLAS_EVENTS.EMBEDDINGS_RESUME) return "embeddings";
  // Self-repair emitters always pass an explicit warmJobPayload; this default
  // only labels the event row when one is (incorrectly) omitted.
  if (eventType === ATLAS_EVENTS.SELF_REPAIR) return "main-full";
  return "wi";
}

function isWiScopedPurpose(purpose) {
  return purpose === "wi"
    || purpose === "wi-cleanup"
    || purpose === "main-merge"
    || WAITING_LANE_ATLAS_PURPOSE_SET.has(purpose);
}

function warmJobPriority(eventType) {
  // These warms feed planner/dev freshness gates or newly staged main indexes;
  // they need to run ahead of ordinary low-priority background maintenance.
  if (
    eventType === ATLAS_EVENTS.RESEARCH_COMPLETE
    || eventType === ATLAS_EVENTS.DEV_LEASED
    || eventType === ATLAS_EVENTS.DEV_COMMITTED
    || eventType === ATLAS_EVENTS.MAIN_ADVANCED
    || eventType === ATLAS_EVENTS.SCIP_STAGED
  ) {
    return "high";
  }
  return ATLAS_WARM_JOB_POLICY.defaultPriority;
}

function priorityRank(priority) {
  switch (priority) {
    case "urgent": return 0;
    case "high": return 1;
    case "normal": return 2;
    default: return 3;
  }
}

function strongerPriority(left, right) {
  return priorityRank(left) <= priorityRank(right) ? left : right;
}

function warmTargetKey(payload) {
  const purpose = String(payload?.purpose || "wi");
  if (WAITING_LANE_ATLAS_PURPOSE_SET.has(/** @type {any} */ (purpose))) {
    const workItemId = Number(payload?.work_item_id);
    return Number.isSafeInteger(workItemId) && workItemId > 0
      ? `${purpose}:${workItemId}`
      : null;
  }
  const target = String(
    payload?.branch
    || (payload?.work_item_id != null ? ledgerBranchForWi(payload.work_item_id) : "")
    || payload?.onto_branch
    || payload?.target_branch
    || "main",
  ).trim();
  if (!target) return null;
  return `${purpose}:${target}`;
}

/**
 * Transactionally enqueue (or update) the one queued target-local Atlas child
 * for a preparation. The caller's state commit runs in the same transaction,
 * so a crash cannot leave an Atlas child without the preparation row naming
 * it, or publish a state token without its child.
 *
 * Running children are history and are never rewritten. A newer preparation
 * therefore receives a separate child after the old result settles the row
 * stale; queued children for the same WI/purpose are coalesced to the newest
 * exact generation and CAS token.
 *
 * @param {Object} args
 * @param {number} [args.workItemId]
 * @param {number} [args.parentJobId]
 * @param {"wi-snapshot" | "wi-catchup"} [args.purpose]
 * @param {import("../../../../catalog/waiting-lane.js").WaitingLaneGeneration} [args.generation]
 * @param {number} [args.preparationVersion]
 * @param {"urgent" | "high" | "normal" | "low"} [args.priority]
 * @param {number | null} [args.tailEntryLimit]
 * @param {(input: { atlasJobId: number, preparationVersion: number, payload: any }) => any} [args.commitState]
 * @returns {{ ok: boolean, warmJobId: number | null, coalesced: boolean, stateResult?: any, skipped?: string }}
 */
export function enqueueWaitingLaneAtlasWarm({
  workItemId,
  parentJobId,
  purpose,
  generation,
  preparationVersion,
  priority = "low",
  tailEntryLimit = null,
  commitState,
} = {}) {
  const wiId = Number(workItemId);
  const parentId = Number(parentJobId);
  const version = Number(preparationVersion);
  const normalizedGeneration = normalizeWaitingLaneGeneration(generation);
  if (
    !Number.isSafeInteger(wiId)
    || wiId <= 0
    || !Number.isSafeInteger(parentId)
    || parentId <= 0
    || !Number.isSafeInteger(version)
    || version <= 0
    || !WAITING_LANE_PREPARATION_PURPOSE_SET.has(purpose)
    || !normalizedGeneration
    || typeof commitState !== "function"
  ) {
    return { ok: false, warmJobId: null, coalesced: false, skipped: "invalid_args" };
  }

  const payload = {
    purpose,
    work_item_id: wiId,
    branch: normalizedGeneration.target_branch,
    generation: normalizedGeneration,
    // recordWaitingLaneGitPrepared increments the row exactly once.
    preparation_version: version + 1,
  };
  if (Number.isSafeInteger(tailEntryLimit) && tailEntryLimit >= 0) {
    payload.tail_entry_limit = tailEntryLimit;
  }

  const db = getDb();
  return runImmediateTransaction(db, () => {
    const existing = findCoalescableQueuedWarm(db, payload);
    let warmJobId;
    let coalesced = false;
    if (existing) {
      const mergedPayload = mergeWarmPayload(existing.payload, payload);
      updateJobPayload(existing.row.id, JSON.stringify(mergedPayload));
      db.prepare(`
        UPDATE jobs
        SET priority = ?, parent_job_id = ?, ready_at = MAX(COALESCE(ready_at, ?), ?), updated_at = ?
        WHERE id = ? AND status = 'queued'
      `).run(
        strongerPriority(priority, existing.row.priority),
        parentId,
        nowIso(),
        nowIso(),
        nowIso(),
        existing.row.id,
      );
      warmJobId = Number(existing.row.id);
      coalesced = true;
    } else {
      const job = /** @type {any} */ (createJob)({
        work_item_id: wiId,
        job_type: ATLAS_WARM_JOB_TYPE,
        title: purpose === WAITING_LANE_ATLAS_PURPOSES.SNAPSHOT
          ? `ATLAS waiting lane snapshot: WI#${wiId}`
          : `ATLAS waiting lane catch-up: WI#${wiId}`,
        parent_job_id: parentId,
        priority,
        max_attempts: ATLAS_WARM_JOB_POLICY.maxAttempts,
        payload_json: payload,
      });
      warmJobId = Number(job?.id);
    }
    if (!Number.isSafeInteger(warmJobId) || warmJobId <= 0) {
      throw new Error("Waiting-lane Atlas child could not be enqueued");
    }
    const stateResult = commitState({
      atlasJobId: warmJobId,
      preparationVersion: version,
      payload,
    });
    if (stateResult?.outcome !== "promoted") {
      const error = Object.assign(new Error(
        `Waiting-lane Atlas child state commit failed: ${stateResult?.outcome || "missing_outcome"}`,
      ), {
        code: "WAITING_LANE_STATE_COMMIT_FAILED",
        stateResult,
      });
      throw error;
    }
    return { ok: true, warmJobId, coalesced, stateResult };
  });
}

function mergeWarmPayload(existing, incoming) {
  const merged = { ...existing, ...incoming };
  const paths = [];
  const seen = new Set();
  for (const value of [
    ...(Array.isArray(existing?.paths) ? existing.paths : []),
    ...(Array.isArray(incoming?.paths) ? incoming.paths : []),
  ]) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    paths.push(trimmed);
  }
  const truncated = existing?.paths_truncated === true
    || incoming?.paths_truncated === true
    || paths.length > 200;
  if (truncated) {
    // Never index a silent subset of an over-cap union: drop the hints and
    // mark the payload so the warm falls back to the freshness scan, which
    // covers the dropped tail from ledger staleness.
    merged.paths = [];
    merged.paths_truncated = true;
  } else if (paths.length > 0) {
    merged.paths = paths;
  }
  const eventCount = warmEventCount(existing) + warmEventCount(incoming);
  if (eventCount > 1) merged._atlas_event_count = eventCount;
  const eventTypes = uniqueWarmEventTypes([
    ...(Array.isArray(existing?._atlas_event_types) ? existing._atlas_event_types : []),
    existing?.trigger_event,
    ...(Array.isArray(incoming?._atlas_event_types) ? incoming._atlas_event_types : []),
    incoming?.trigger_event,
  ]);
  if (eventTypes.length > 0) merged._atlas_event_types = eventTypes;
  return merged;
}

function warmEventCount(payload) {
  const parsed = Number(payload?._atlas_event_count || 1);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function uniqueWarmEventTypes(values = []) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out.slice(-8);
}

function annotateWarmPayload(payload, eventType) {
  const eventTypes = uniqueWarmEventTypes([
    ...(Array.isArray(payload?._atlas_event_types) ? payload._atlas_event_types : []),
    payload?.trigger_event,
    eventType,
  ]);
  const annotated = {
    ...payload,
    _atlas_event_count: warmEventCount(payload),
  };
  if (eventTypes.length > 0) annotated._atlas_event_types = eventTypes;
  return annotated;
}

function findCoalescableQueuedWarm(db, effectiveWarmPayload) {
  const key = warmTargetKey(effectiveWarmPayload);
  if (!key) return null;
  const rows = db.prepare(`
    SELECT id, priority, payload_json
    FROM jobs
    WHERE job_type = ?
      AND status = 'queued'
    ORDER BY id ASC
  `).all(ATLAS_WARM_JOB_TYPE);
  for (const row of rows) {
    const payload = parseJsonObject(row.payload_json, {});
    if (payload._atlas_repository === effectiveWarmPayload._atlas_repository
      && warmTargetKey(payload) === key) return { row, payload };
  }
  return null;
}

function shouldRetireQueuedWiWarmJobs(eventType) {
  return eventType === ATLAS_EVENTS.MERGED_TO_MAIN || eventType === ATLAS_EVENTS.WI_CLEANUP;
}

function cancelQueuedWiWarmJobs(db, workItemId, reason) {
  const wiId = Number(workItemId);
  if (!Number.isFinite(wiId) || wiId <= 0) return 0;
  const rows = db.prepare(`
    SELECT id, payload_json
    FROM jobs
    WHERE job_type = ?
      AND status = 'queued'
      AND work_item_id = ?
    ORDER BY id ASC
  `).all(ATLAS_WARM_JOB_TYPE, wiId);

  let canceled = 0;
  const ts = nowIso();
  const update = db.prepare(`
    UPDATE jobs
    SET status = 'canceled',
        lease_owner = NULL,
        lease_token = NULL,
        lease_expires_at = NULL,
        finished_at = ?,
        last_error = NULL,
        result_json = ?,
        updated_at = ?
    WHERE id = ?
      AND status = 'queued'
  `);
  for (const row of rows) {
    const payload = parseJsonObject(row.payload_json, {});
    if (String(payload?.purpose || "wi") !== "wi") continue;
    if (Number(payload?.work_item_id) !== wiId) continue;
    const info = update.run(
      ts,
      JSON.stringify({ skipped: reason || "wi_warm_retired", retired_by_atlas: true }),
      ts,
      row.id,
    );
    if (info.changes > 0) canceled += info.changes;
  }
  return canceled;
}

/**
 * Retire queued main-refresh warms for a branch that no longer exists, such as
 * a pairing session's shared branch after the session ends. The integrated
 * result reaches the target branch through its own main-advanced warm.
 * @returns {number} warm jobs canceled
 */
export function cancelQueuedBranchWarmJobs(branch, reason = "branch_retired") {
  const target = String(branch || "").trim();
  if (!target) return 0;
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, payload_json
    FROM jobs
    WHERE job_type = ?
      AND status = 'queued'
      AND work_item_id IS NULL
    ORDER BY id ASC
  `).all(ATLAS_WARM_JOB_TYPE);
  const ts = nowIso();
  const update = db.prepare(`
    UPDATE jobs
    SET status = 'canceled',
        finished_at = ?,
        last_error = NULL,
        result_json = ?,
        updated_at = ?
    WHERE id = ?
      AND status = 'queued'
  `);
  let canceled = 0;
  for (const row of rows) {
    const payload = parseJsonObject(row.payload_json, {});
    // A sub-repository's branch of the same name is not this branch.
    if (payload._atlas_repository || payload.purpose !== "main-incremental" || String(payload.branch || "") !== target) continue;
    canceled += update.run(
      ts,
      JSON.stringify({ skipped: reason, retired_by_atlas: true }),
      ts,
      row.id,
    ).changes;
  }
  return canceled;
}

/**
 * Write the events-table row + enqueue the atlas_warm job in a single
 * transaction. Designed to be called from any posse code path that wants
 * to emit an ATLAS v2 pipeline event.
 *
 * Failures are swallowed and reported via the optional `onError` callback
 * — pipeline work must never block on the ATLAS outbox.
 *
 * @param {Object} args
 * @param {AtlasEventName} args.eventType
 * @param {Object} args.payload
 * @param {number | null} [args.workItemId]
 * @param {number | null} [args.jobId]
 * @param {AtlasWarmJobPayload} [args.warmJobPayload]
 *   Override the auto-derived warm-job payload. When omitted the hook
 *   constructs one from the event payload + purpose mapping.
 * @param {boolean} [args.enqueueWarmJob]
 *   When false, record the event only. Used for terminal WI commits whose
 *   branch-local warm would be superseded by merge cleanup/main refresh.
 * @param {(err: Error) => void} [args.onError]
 * @returns {{ ok: boolean, eventId: number | null, warmJobId: number | null, skipped?: string, coalesced?: boolean, canceledWarmJobs?: number }}
 */
const OUTBOX_BUSY_RETRY_DELAYS_MS = Object.freeze([250, 750, 1500]);

function isSqliteBusyError(err) {
  const code = String(err?.code || "");
  const message = String(err?.message || "");
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database is locked|database table is locked/i.test(message);
}

function blockFor(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin */ }
  }
}

/**
 * Run the outbox transaction, retrying a bounded number of times when another
 * connection holds the write lock past the busy timeout. A merge that reaches
 * this point has already landed on main; dropping its replay left main's WI
 * partition unreplayed with only a single-shot attempt behind it.
 * @param {() => void} run
 */
export function runOutboxWithBusyRetry(run, { delaysMs = OUTBOX_BUSY_RETRY_DELAYS_MS, onRetry = null } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return run();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= delaysMs.length) throw err;
      const delay = delaysMs[attempt];
      attempt += 1;
      if (typeof onRetry === "function") onRetry({ attempt, delay, error: err });
      blockFor(delay);
    }
  }
}

export function emitAtlasPipelineEvent({
  eventType,
  payload,
  workItemId = null,
  jobId = null,
  warmJobPayload = undefined,
  enqueueWarmJob = true,
  onError = undefined,
}) {
  if (!eventType || !payload || typeof payload !== "object") {
    return { ok: false, eventId: null, warmJobId: null, coalesced: false, canceledWarmJobs: 0, skipped: "invalid_args" };
  }

  const purpose = purposeForEvent(eventType);
  const priority = warmJobPriority(eventType);
  /** @type {AtlasWarmJobPayload} */
  const effectiveWarmPayload = warmJobPayload || (() => {
    /** @type {AtlasWarmJobPayload} */
    const constructed = {
      purpose,
      trigger_event: eventType,
    };
    if (purpose === "wi") {
      if (eventType === ATLAS_EVENTS.DEV_LEASED) {
        const generation = /** @type {DevLeasedPayload} */ (payload).lease_generation;
        if (generation && /^[a-f0-9]{64}$/.test(generation)) constructed.lease_generation = generation;
      }
      if (eventType === ATLAS_EVENTS.DEV_COMMITTED) {
        constructed.worktree_path = /** @type {any} */ (payload).worktree_path;
        constructed.commit_sha = /** @type {any} */ (payload).commit_sha;
      }
      if (workItemId != null) constructed.work_item_id = Number(workItemId);
      if (workItemId != null) {
        constructed.branch = ledgerBranchForWi(workItemId);
      } else if (typeof (/** @type {any} */ (payload).branch) === "string") {
        constructed.branch = /** @type {any} */ (payload).branch;
      }
      if (Array.isArray(/** @type {any} */ (payload).files)) {
        constructed.paths = /** @type {string[]} */ (
          /** @type {any} */ (payload).files
        );
      } else if (Array.isArray(/** @type {any} */ (payload).paths)) {
        constructed.paths = /** @type {string[]} */ (
          /** @type {any} */ (payload).paths
        );
      }
    } else if (purpose === "wi-cleanup") {
      if (workItemId != null) constructed.work_item_id = Number(workItemId);
      if (workItemId != null) {
        constructed.branch = ledgerBranchForWi(workItemId);
      } else if (typeof (/** @type {any} */ (payload).branch) === "string") {
        constructed.branch = /** @type {any} */ (payload).branch;
      }
    } else if (purpose === "main-merge") {
      if (workItemId != null) {
        constructed.work_item_id = Number(workItemId);
        constructed.branch = ledgerBranchForWi(workItemId);
      } else if (typeof (/** @type {any} */ (payload).source_branch) === "string") {
        constructed.branch = /** @type {any} */ (payload).source_branch;
      }
      constructed.onto_branch = typeof (/** @type {any} */ (payload).target_branch) === "string"
        ? /** @type {any} */ (payload).target_branch
        : "main";
    } else {
      // main-incremental / main-full / scip-restage
      constructed.branch = typeof (/** @type {any} */ (payload).target_branch) === "string"
        ? /** @type {any} */ (payload).target_branch
        : "main";
      if (Array.isArray(/** @type {any} */ (payload).paths)) {
        constructed.paths = /** @type {string[]} */ (
          /** @type {any} */ (payload).paths
        );
      }
    }
    return constructed;
  })();

  try {
    const db = getDb();
    const eventJson = JSON.stringify({ type: eventType, ...payload });
    const queuedWarmPayload = enqueueWarmJob ? annotateWarmPayload(effectiveWarmPayload, eventType) : null;
    const warmPayloadJson = queuedWarmPayload ? JSON.stringify(queuedWarmPayload) : null;

    const insertEvent = db.prepare(`
      INSERT INTO events (work_item_id, job_id, event_type, actor_type, actor_id, message, event_json)
      VALUES (?, ?, ?, ?, NULL, NULL, ?)
    `);
    const insertJob = db.prepare(`
      INSERT INTO jobs (
        work_item_id, job_type, title, parent_job_id,
        priority, model_tier, reasoning_effort, provider,
        max_attempts, payload_json, ready_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    `);

    let eventId = null;
    let warmJobId = null;
    let coalesced = false;
    let canceledWarmJobs = 0;
    runOutboxWithBusyRetry(db.transaction(() => {
      if (shouldRetireQueuedWiWarmJobs(eventType)) {
        canceledWarmJobs = cancelQueuedWiWarmJobs(db, workItemId, eventType);
      }
      const eventInfo = insertEvent.run(
        workItemId,
        jobId,
        eventType,
        ATLAS_ACTOR_TYPE,
        eventJson,
      );
      eventId = Number(eventInfo.lastInsertRowid);
      if (!enqueueWarmJob) return;
      // Exact payload comparison excludes path work, combined triggers,
      // changed source generations and other publication destinations.
      if (eventType === ATLAS_EVENTS.DEV_LEASED && queuedWarmPayload?.lease_generation
          && !queuedWarmPayload.paths && !warmJobPayload && workItemId != null) {
        const running = db.prepare(`SELECT id FROM jobs WHERE job_type = ? AND work_item_id = ?
          AND status = 'running' AND payload_json = ? LIMIT 1`).get(ATLAS_WARM_JOB_TYPE, workItemId, warmPayloadJson);
        if (running) {
          warmJobId = Number(running.id);
          coalesced = true;
          return;
        }
      }
      const existingWarm = findCoalescableQueuedWarm(db, queuedWarmPayload);
      if (existingWarm) {
        const mergedPayload = mergeWarmPayload(existingWarm.payload, queuedWarmPayload);
        db.prepare(`
          UPDATE jobs
          SET title = ?,
              priority = ?,
              payload_json = ?,
              ready_at = MAX(COALESCE(ready_at, ?), ?),
              updated_at = ?
          WHERE id = ?
        `).run(
          warmJobTitle(eventType),
          strongerPriority(priority, existingWarm.row.priority),
          JSON.stringify(mergedPayload),
          nowIso(),
          nowIso(),
          nowIso(),
          existingWarm.row.id,
        );
        warmJobId = Number(existingWarm.row.id);
        coalesced = true;
        return;
      }
      const jobInfo = insertJob.run(
        // atlas_warm jobs may have a null work_item_id (main-* purposes have no WI).
        // WI-scoped purposes keep their owning work_item_id and show up in
        // listJobsByWorkItem(wi).
        isWiScopedPurpose(purpose) && workItemId != null ? workItemId : null,
        ATLAS_WARM_JOB_TYPE,
        warmJobTitle(eventType),
        jobId,
        priority,
        ATLAS_WARM_JOB_POLICY.maxAttempts,
        warmPayloadJson,
        nowIso(),
      );
      warmJobId = Number(jobInfo.lastInsertRowid);
    }));
    if (CACHE_INVALIDATING_EVENTS.has(eventType)) {
      getRetrievalCache().invalidateAll();
    }

    return {
      ok: true,
      eventId,
      warmJobId,
      coalesced,
      canceledWarmJobs,
      ...(enqueueWarmJob ? {} : { skipped: "warm_job_suppressed" }),
    };
  } catch (err) {
    if (typeof onError === "function") onError(/** @type {Error} */ (err));
    return {
      ok: false,
      eventId: null,
      warmJobId: null,
      coalesced: false,
      canceledWarmJobs: 0,
      skipped: "outbox_error",
    };
  }
}

/**
 * Convenience wrappers — one per event name. Each accepts the typed
 * payload + identifiers and forwards to `emitAtlasPipelineEvent`.
 */

/**
 * @param {{ payload: ResearchCompletePayload, jobId?: number | null, onError?: (err: Error) => void }} args
 */
export function emitResearchComplete({ payload, jobId = null, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.RESEARCH_COMPLETE,
    payload,
    workItemId: payload?.wi_id ?? null,
    jobId,
    onError,
  });
}

/**
 * @param {{ payload: DevLeasedPayload, onError?: (err: Error) => void }} args
 */
export function emitDevLeased({ payload, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.DEV_LEASED,
    payload,
    workItemId: payload?.wi_id ?? null,
    jobId: payload?.job_id ?? null,
    onError,
  });
}

/**
 * @param {{ payload: DevCommittedPayload, enqueueWarmJob?: boolean, onError?: (err: Error) => void }} args
 */
export function emitDevCommitted({ payload, enqueueWarmJob = true, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.DEV_COMMITTED,
    payload,
    workItemId: payload?.wi_id ?? null,
    jobId: payload?.job_id ?? null,
    enqueueWarmJob,
    onError,
  });
}

/**
 * @param {{ payload: MergedToMainPayload, jobId?: number | null, onError?: (err: Error) => void }} args
 */
export function emitMergedToMain({ payload, jobId = null, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.MERGED_TO_MAIN,
    payload,
    workItemId: payload?.wi_id ?? null,
    jobId,
    onError,
  });
}

/**
 * @param {{ payload: MainAdvancedPayload, jobId?: number | null, onError?: (err: Error) => void }} args
 */
export function emitMainAdvanced({ payload, jobId = null, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.MAIN_ADVANCED,
    payload,
    workItemId: null,
    jobId,
    onError,
  });
}

/**
 * @param {{ payload: ScipRestageRequestedPayload, jobId?: number | null, onError?: (err: Error) => void }} args
 */
export function emitScipRestageRequested({ payload, jobId = null, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.SCIP_RESTAGE_REQUESTED,
    payload,
    workItemId: null,
    jobId,
    onError,
  });
}

/**
 * @param {{ payload: { target_branch: string, reason: string }, jobId?: number | null, onError?: (err: Error) => void }} args
 */
export function emitScipStaged({ payload, jobId = null, onError = undefined }) {
  /** @type {AtlasWarmJobPayload} */
  const warmJobPayload = {
    purpose: "main-incremental",
    branch: typeof payload?.target_branch === "string" && payload.target_branch
      ? payload.target_branch
      : "main",
    trigger_event: ATLAS_EVENTS.SCIP_STAGED,
  };
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.SCIP_STAGED,
    payload,
    workItemId: null,
    jobId,
    warmJobPayload,
    onError,
  });
}

/**
 * @param {{ payload: WiCleanupPayload, jobId?: number | null, enqueueWarmJob?: boolean, onError?: (err: Error) => void }} args
 */
export function emitWiCleanup({ payload, jobId = null, enqueueWarmJob = true, onError = undefined }) {
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.WI_CLEANUP,
    payload,
    workItemId: payload?.wi_id ?? null,
    jobId,
    enqueueWarmJob,
    onError,
  });
}

/**
 * @param {{ payload: EmbeddingsResumePayload, jobId?: number | null, maxSymbols?: number | null, onError?: (err: Error) => void }} args
 */
export function emitEmbeddingsResume({ payload, jobId = null, maxSymbols = null, onError = undefined }) {
  /** @type {AtlasWarmJobPayload} */
  const warmJobPayload = {
    purpose: "embeddings",
    branch: typeof payload?.target_branch === "string" && payload.target_branch
      ? payload.target_branch
      : "main",
    trigger_event: ATLAS_EVENTS.EMBEDDINGS_RESUME,
  };
  if (Number.isInteger(maxSymbols) && Number(maxSymbols) > 0) {
    warmJobPayload.max_symbols = Number(maxSymbols);
  }
  return emitAtlasPipelineEvent({
    eventType: ATLAS_EVENTS.EMBEDDINGS_RESUME,
    payload,
    workItemId: null,
    jobId,
    warmJobPayload,
    onError,
  });
}

/**
 * True when ATLAS v2 emissions should fire. Under §3.1 cutover the admin
 * default is `shadow`, so default DB settings still produce emissions.
 * Operators disable emissions with `atlas_v2=off`.
 *
 * @param {Record<string, unknown> | null} [config]
 * @returns {boolean}
 */
export function isAtlasV2EmissionEnabled(config = null, { pairingState = undefined } = {}) {
  const cfg = config || getAtlasIntegrationConfig();
  if (normalizeAtlasV2Mode(String(cfg?.atlasV2Mode || "")) === "off") return false;
  // A clone whose lease names the session host never runs routable work, so
  // its background ATLAS warms (main refresh, WI views, restage) feed nothing.
  return !localAtlasUnneeded(pairingState);
}

let hostLeaseCache = { at: 0, value: false };
const HOST_LEASE_CACHE_MS = 2_000;
// Sticky from the first live read that names the host until the catch-up watch
// observes the release, so a lease that flips back between two watch ticks
// still gets its catch-up.
let hostLeaseSuppressedAtlas = false;

/**
 * True while this clone's lease names the session host. Read through a short
 * cache: every ATLAS event asks, and the lease only changes on a heartbeat.
 *
 * @param {any} [pairingState] a state to judge instead of the live one (tests)
 */
export function localAtlasUnneeded(pairingState = undefined) {
  if (pairingState !== undefined) return leasedToSessionHost(pairingState);
  const nowMs = Date.now();
  if (nowMs - hostLeaseCache.at < HOST_LEASE_CACHE_MS) return hostLeaseCache.value;
  let value = false;
  try {
    value = leasedToSessionHost(getLivePairingState());
  } catch { /* no readable pairing state means a normal clone */ }
  hostLeaseCache = { at: nowMs, value };
  if (value) hostLeaseSuppressedAtlas = true;
  return value;
}

/**
 * One step of the host-lease catch-up watch. While the lease names the host,
 * ATLAS emission is off and the boot warm is skipped; `released` is true
 * exactly once after such a lease stops naming the host, when the work it
 * suppressed must be caught up.
 *
 * @param {{ pairingState?: any }} [opts] a state to judge instead of the live one (tests)
 * @returns {{ leased: boolean, released: boolean }}
 */
export function observeAtlasHostLease({ pairingState = undefined } = {}) {
  const leased = pairingState !== undefined
    ? leasedToSessionHost(pairingState)
    : localAtlasUnneeded();
  if (leased) {
    hostLeaseSuppressedAtlas = true;
    return { leased: true, released: false };
  }
  const released = hostLeaseSuppressedAtlas;
  hostLeaseSuppressedAtlas = false;
  return { leased: false, released };
}
