import { promptFromGatePayload } from "../functions/gate-prompt.js";
import { isReadyOneshotScopeSelection } from "../functions/gate-readiness.js";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";

import Database from "better-sqlite3";

import { BRIDGE_EVENT_KINDS, BRIDGE_FRAME_TYPES, BRIDGE_PROTOCOL_VERSION } from "../../../catalog/bridge.js";
import { BACKGROUND_JOB_TYPES, FAILED_JOB_STATUSES_SQL, TERMINAL_JOB_STATUSES } from "../../../catalog/job.js";
import { humanGateStateAllowsAnswer } from "../../../catalog/human-input.js";
import { AGENT_ACTIVITY_KINDS, AGENT_ACTIVITY_LIMITS, AGENT_ACTIVITY_PROTOCOL, AGENT_ACTIVITY_STATUSES, EVENT_TYPES } from "../../../catalog/event.js";
import { getRuntimeDbPath } from "../../runtime/functions/paths.js";
import { composeInstanceStatus } from "../functions/instance-status.js";
import { bridgeGateAnswerContract, bridgeGateKindForJob, bridgeGateStatusAllowsAnswer } from "../functions/gate-contract.js";
import { buildReviewBrief } from "../functions/review-brief.js";
import { projectBridgeGateDetail, projectBridgeJobState, projectBridgeWorkItemFromJobs } from "../functions/state-snapshot.js";
import { workItemCost } from "../../billing/functions/cost.js";
import { WORK_ITEM_BOUNDS, createStreamFeedPayload, projectFeedEvent } from "../functions/work-item-feed.js";
import { AGENT_CALL_LIFECYCLE_PHASE, agentCallLifecycleSummary, isAgentCallLifecycleActivity } from "../functions/agent-activity-privacy.js";
import { ConversationStreamPoller } from "../../conversation/classes/ConversationStreamPoller.js";

const DEFAULT_REPLAY_LIMIT = 1000;
const DEFAULT_TAIL_LIMIT = 100;
const MAX_TAIL_LIMIT = 500;
const TERMINAL_JOB_STATUS_SET = new Set(TERMINAL_JOB_STATUSES);
const NONTERMINAL_GATE_CLOSE_STATUSES = new Set(["waiting_on_review"]);
// The one failed member of TERMINAL_WORK_ITEM_STATUSES (catalog/work-item.js).
const FAILED_WORK_ITEM_STATUS = "failed";
// The relay rejects a `failed` frame whose summary is empty or over 500
// characters and shows at most 180 in a push; stay inside the shorter one.
const FAILED_SUMMARY_CHARS = 180;
const PLAN_GATE_EVENT_TYPES = new Set([
  EVENT_TYPES.PLAN_APPROVAL_GATE_CREATED,
  EVENT_TYPES.PLAN_APPROVED,
  EVENT_TYPES.PLAN_REJECTED,
]);
const AGENT_ACTIVITY_KIND_SET = new Set(AGENT_ACTIVITY_KINDS);
const AGENT_ACTIVITY_STATUS_SET = new Set(AGENT_ACTIVITY_STATUSES);

function jobIsBridgeVisible(job) {
  return !BACKGROUND_JOB_TYPES.has(job?.job_type);
}

function boundedLimit(value, fallback = DEFAULT_TAIL_LIMIT) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(MAX_TAIL_LIMIT, parsed));
}

function parseJsonField(text) {
  if (text == null || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function eventKindForEventType(eventType) {
  if (eventType === EVENT_TYPES.AGENT_ACTIVITY) return BRIDGE_EVENT_KINDS.AGENT_ACTIVITY;
  if (eventType === EVENT_TYPES.PLAN_APPROVAL_GATE_CREATED) return BRIDGE_EVENT_KINDS.GATE_OPENED;
  if (eventType === EVENT_TYPES.PLAN_APPROVED || eventType === EVENT_TYPES.PLAN_REJECTED) {
    return BRIDGE_EVENT_KINDS.GATE_CLOSED;
  }
  return null;
}

function resolutionForEventType(eventType) {
  if (eventType === EVENT_TYPES.PLAN_APPROVED) return "approved";
  if (eventType === EVENT_TYPES.PLAN_REJECTED) return "rejected";
  return "answered";
}

function resolutionForJob(job, payload = {}) {
  if (payload?.subtype === "plan_approval") {
    if (job.status === "succeeded") return "approved";
    if (job.status === "failed" || job.status === "canceled") return "rejected";
    if (job.status === "dead_letter") return "abandoned";
  }
  if (job.status === "succeeded") return "answered";
  if (job.status === "failed") return "rejected";
  if (job.status === "canceled" || job.status === "dead_letter") return "abandoned";
  return "answered";
}


function isOpenGateJob(job, payload = {}) {
  const contractAllowsOpen = humanGateStateAllowsAnswer(job?.human_gate_state);
  return bridgeGateStatusAllowsAnswer(job?.status, payload)
    && contractAllowsOpen
    && isReadyOneshotScopeSelection(payload);
}


function gatePayloadForJob(job) {
  const payload = parseJsonField(job.payload_json) || {};
  const kind = bridgeGateKindForJob(job, payload);
  // Live gate_opened frames carry the same review brief as snapshot
  // projections so a freshly opened review gate is judgeable on the phone
  // without waiting for the next reconcile. Best-effort, like the snapshot.
  let reviewBrief = null;
  if (kind === "review") {
    try {
      reviewBrief = buildReviewBrief(job);
    } catch { /* advisory only */ }
  }
  return {
    job_id: Number(job.id),
    work_item_id: job.work_item_id == null ? null : Number(job.work_item_id),
    kind,
    title: job.title || "",
    prompt: promptFromGatePayload(payload),
    opened_at: job.updated_at || job.created_at || null,
    status: job.status,
    ...(reviewBrief ? { review_brief: reviewBrief } : {}),
    ...(job.gate_generation != null ? { identity: {
      gate_job_id: Number(job.id),
      original_job_id: job.original_job_id ?? null,
      gate_generation: Number(job.gate_generation),
      work_item_id: job.work_item_id ?? null,
    } } : {}),
    ...bridgeGateAnswerContract(payload),
    payload: projectBridgeGateDetail(payload),
  };
}

function gateClosedPayloadForJob(job) {
  const payload = parseJsonField(job.payload_json) || {};
  return {
    job_id: Number(job.id),
    work_item_id: job.work_item_id == null ? null : Number(job.work_item_id),
    resolution: resolutionForJob(job, payload),
    closed_at: job.updated_at || new Date().toISOString(),
  };
}

function eventGateJobId(row) {
  const event = parseJsonField(row.event_json);
  return Number(event?.gate_job_id || row.job_id || 0) || null;
}

function payloadForDbEvent(row) {
  const event = parseJsonField(row.event_json);
  const kind = eventKindForEventType(row.event_type);
  if (kind === BRIDGE_EVENT_KINDS.AGENT_ACTIVITY) {
    const isCanonical = (
      event?.protocol !== AGENT_ACTIVITY_PROTOCOL ||
      !AGENT_ACTIVITY_KIND_SET.has(event?.kind) ||
      !AGENT_ACTIVITY_STATUS_SET.has(event?.status) ||
      typeof event?.summary !== "string" ||
      !event.summary.trim() ||
      row.work_item_id == null
    ) === false;
    // Before agent_feedback emitted the versioned activity envelope, its
    // durable interaction event used `{ kind: "activity", interaction_id }`.
    // Bossy could join/read that row directly, but the bridge rejected it and
    // the phone app showed an empty Agent feedback panel. Project that exact
    // legacy shape from its durable message so tail replay repairs old runs too.
    const isLegacyAgentFeedback = !isCanonical
      && event?.kind === "activity"
      && event?.direction === "agent_to_user"
      && Number(event?.interaction_id) > 0
      && typeof row.message === "string"
      && row.message.trim()
      && row.work_item_id != null;
    if (!isCanonical && !isLegacyAgentFeedback) return null;
    // Agent-call lifecycle frames name the call, never its activity text: for
    // a delegated web-research child that text is the delegated question.
    const callLifecycle = isCanonical && isAgentCallLifecycleActivity(row, event);
    const summary = callLifecycle
      ? agentCallLifecycleSummary(row.actor_type, event.status)
      : isCanonical
        ? event.summary
        : row.message.trim().replace(/\s+/g, " ").slice(0, AGENT_ACTIVITY_LIMITS.SUMMARY_CHARS);
    return {
      protocol: isCanonical ? event.protocol : AGENT_ACTIVITY_PROTOCOL,
      kind: isCanonical ? event.kind : "progress",
      status: isCanonical ? event.status : "running",
      phase: callLifecycle ? AGENT_CALL_LIFECYCLE_PHASE : isCanonical ? event.phase ?? null : null,
      summary,
      detail: isCanonical && !callLifecycle ? event.detail ?? null : null,
      agent_call_id: isCanonical ? event.agent_call_id ?? null : null,
      provider: isCanonical ? event.provider ?? null : null,
      model: isCanonical ? event.model ?? null : null,
      input_tokens: isCanonical ? event.input_tokens ?? null : null,
      output_tokens: isCanonical ? event.output_tokens ?? null : null,
      duration_ms: isCanonical ? event.duration_ms ?? null : null,
      cost_usd: isCanonical ? event.cost_usd ?? null : null,
      work_item_id: row.work_item_id == null ? null : Number(row.work_item_id),
      job_id: row.job_id == null ? null : Number(row.job_id),
      attempt_id: row.attempt_id == null ? null : Number(row.attempt_id),
      role: row.actor_type || null,
      actor_id: row.actor_id ?? (isLegacyAgentFeedback ? String(event.interaction_id) : null),
      at: row.created_at || null,
    };
  }
  if (kind === BRIDGE_EVENT_KINDS.GATE_OPENED) {
    return {
      job_id: Number(event?.gate_job_id || row.job_id || 0) || null,
      work_item_id: row.work_item_id == null ? null : Number(row.work_item_id),
      kind: "plan",
      title: row.message || "Plan approval",
      prompt: null,
      opened_at: row.created_at || null,
    };
  }
  if (kind === BRIDGE_EVENT_KINDS.GATE_CLOSED) {
    return {
      job_id: row.job_id == null ? null : Number(row.job_id),
      work_item_id: row.work_item_id == null ? null : Number(row.work_item_id),
      resolution: resolutionForEventType(row.event_type),
      closed_at: row.created_at || null,
    };
  }
  return null;
}

function stripBridgeFrame(frame) {
  const { v, type, ...rest } = frame;
  return rest;
}

export function createBridgeEventFrame(kind, payload, {
  instanceId = null,
  eventId = 0,
  bridgeEpoch = null,
  ts = new Date().toISOString(),
} = {}) {
  return {
    v: BRIDGE_PROTOCOL_VERSION,
    type: BRIDGE_FRAME_TYPES.EVENT,
    instance_id: instanceId,
    event_id: Number(eventId || 0),
    ...(bridgeEpoch ? { bridge_epoch: String(bridgeEpoch) } : {}),
    kind,
    payload,
    ts,
  };
}

export class ChangeStream extends EventEmitter {
  constructor({
    dbPath = getRuntimeDbPath(),
    pollMs = 500,
    instanceId = null,
    bridgeEpoch = crypto.randomUUID(),
    replayLimit = DEFAULT_REPLAY_LIMIT,
    instanceStatusMinIntervalMs = 2_000,
    jobProgressScanIntervalMs = 5_000,
    costScanIntervalMs = 30_000,
    readProviderUsage = null,
    providerUsageScanIntervalMs = 5_000,
  } = {}) {
    super();
    this.dbPath = dbPath;
    this.pollMs = Math.max(50, Number(pollMs) || 500);
    this.instanceId = String(instanceId || crypto.randomUUID());
    this.bridgeEpochId = String(bridgeEpoch || crypto.randomUUID());
    this.replayLimit = Math.max(1, Number(replayLimit) || DEFAULT_REPLAY_LIMIT);
    this.db = null;
    this.timer = null;
    this.eventId = 0;
    this.dbEventCursor = 0;
    this.workItemCursor = { updatedAt: "", id: 0 };
    this.jobCursor = { updatedAt: "", id: 0 };
    this.useBridgeChangeSeq = false;
    this.gateStatusByJobId = new Map();
    this.gateAnnouncedByJobId = new Map();
    this.failedWorkItemIds = new Set();
    this.replay = [];
    // instance_status: emit on change, min interval apart.
    this.instanceStatusMinIntervalMs = Math.max(250, Number(instanceStatusMinIntervalMs) || 2_000);
    this.instanceStatusLastCheckAt = 0;
    this.instanceStatusLastJson = "";
    // job_progress: periodic scan of non-terminal jobs, per-job dedupe.
    this.jobProgressScanIntervalMs = Math.max(500, Number(jobProgressScanIntervalMs) || 5_000);
    this.jobProgressLastScanAt = 0;
    this.jobProgressLastByJobId = new Map();
    // cost_updated cadence: periodic recompute for active WIs + forced
    // recompute when a job lands in a terminal status.
    this.costScanIntervalMs = Math.max(1_000, Number(costScanIntervalMs) || 30_000);
    this.costLastScanAt = 0;
    this.costTotalsByWiId = new Map();
    this.costDirtyWiIds = new Set();
    this.readProviderUsage = readProviderUsage;
    this.providerUsageScanIntervalMs = Math.max(1_000, Number(providerUsageScanIntervalMs) || 5_000);
    this.providerUsageLastScanAt = -Infinity;
    this.providerUsageInFlight = null;
    this.latestProviderUsage = null;
    this.providerUsageLastJson = "";
    this.conversation = null;
  }

  start() {
    if (this.timer) return;
    this.db = new Database(this.dbPath, { readonly: true, fileMustExist: true });
    this.db.pragma("query_only = ON");
    this.db.pragma("busy_timeout = 10000");
    this.dbEventCursor = Number(this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM events`).get()?.id || 0);
    this.useBridgeChangeSeq = this.hasBridgeChangeTracking();
    this.workItemCursor = this.useBridgeChangeSeq
      ? { seq: this.readBridgeChangeCursor("work_items") }
      : this.readUpdatedCursor("work_items");
    this.jobCursor = this.useBridgeChangeSeq
      ? { seq: this.readBridgeChangeCursor("jobs") }
      : this.readUpdatedCursor("jobs");
    this.seedGateStatuses();
    this.seedFailedWorkItems();
    this.conversation = new ConversationStreamPoller({ db: this.db });
    this.conversation.seed();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  tableHasColumn(tableName, columnName) {
    const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return rows.some((row) => row.name === columnName);
  }

  hasBridgeChangeTracking() {
    return (
      this.tableHasColumn("work_items", "bridge_change_seq") &&
      this.tableHasColumn("jobs", "bridge_change_seq")
    );
  }

  readBridgeChangeCursor(tableName) {
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(bridge_change_seq), 0) AS seq
      FROM ${tableName}
    `).get();
    return Number(row?.seq || 0);
  }

  readUpdatedCursor(tableName) {
    const row = this.db.prepare(`
      SELECT id, updated_at
      FROM ${tableName}
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get();
    return {
      updatedAt: row?.updated_at || "",
      id: Number(row?.id || 0),
    };
  }

  seedGateStatuses() {
    this.gateStatusByJobId.clear();
    this.gateAnnouncedByJobId.clear();
    // Terminal gates are not seeded: they can never reopen, so tracking them
    // would only grow the map for the daemon's lifetime. An untracked terminal
    // job that gets touched again emits nothing (gate_closed requires a known
    // previous status), which is the desired behavior.
    const rows = this.db.prepare(`
      SELECT j.id, j.status, j.payload_json, hg.gate_state AS human_gate_state
      FROM jobs j
      LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
      WHERE j.job_type = 'human_input'
    `).all();
    for (const row of rows) {
      if (TERMINAL_JOB_STATUS_SET.has(row.status)) continue;
      const jobId = Number(row.id);
      const payload = parseJsonField(row.payload_json) || {};
      this.gateStatusByJobId.set(jobId, row.status);
      this.gateAnnouncedByJobId.set(jobId, isOpenGateJob(row, payload));
    }
  }

  /**
   * `gate_opened` frames for every gate this stream has announced that is
   * still open in the ledger, for a transport that missed the original
   * announcement. They stay out of the live stream and the replay window and
   * carry event_id 0 like a snapshot, so no client cursor moves. A gate the
   * poll has not announced yet is left to its normal transition, which keeps
   * this to one announcement per gate per caller.
   */
  openGateFrames() {
    if (!this.db) return [];
    const readGate = this.db.prepare(`
      SELECT j.*, hg.gate_state AS human_gate_state, hg.generation AS gate_generation, hg.original_job_id
      FROM jobs j
      LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
      WHERE j.id = ? AND j.job_type = 'human_input'
    `);
    const frames = [];
    for (const [jobId, announced] of this.gateAnnouncedByJobId) {
      if (!announced) continue;
      const row = readGate.get(jobId);
      if (!row || !isOpenGateJob(row, parseJsonField(row.payload_json) || {})) continue;
      frames.push(createBridgeEventFrame(BRIDGE_EVENT_KINDS.GATE_OPENED, gatePayloadForJob(row), {
        instanceId: this.instanceId,
        eventId: 0,
        bridgeEpoch: this.bridgeEpochId,
      }));
    }
    return frames;
  }

  /**
   * Work items that are already failed when the bridge starts are old news;
   * only a transition observed afterwards is announced.
   */
  seedFailedWorkItems() {
    this.failedWorkItemIds.clear();
    const rows = this.db.prepare(`SELECT id FROM work_items WHERE status = ?`).all(FAILED_WORK_ITEM_STATUS);
    for (const row of rows) this.failedWorkItemIds.add(Number(row.id));
  }

  /**
   * One `failed` event per entry into the failed state: the relay pushes
   * "Posse run failed" for this kind, and `work_item_updated` alone never
   * reaches a locked phone. A failed row that is merely touched again stays
   * quiet; leaving failed re-arms the item so a later failure is announced.
   */
  emitWorkItemFailure(row) {
    const workItemId = Number(row.id);
    if (row.status !== FAILED_WORK_ITEM_STATUS) {
      this.failedWorkItemIds.delete(workItemId);
      return;
    }
    if (this.failedWorkItemIds.has(workItemId)) return;
    this.failedWorkItemIds.add(workItemId);
    // The phone routes on work_item_id; job_id names the job that sank the
    // item when there is one, so the failure can be opened directly.
    const failedJob = this.db.prepare(`
      SELECT id
      FROM jobs
      WHERE work_item_id = ? AND status IN (${FAILED_JOB_STATUSES_SQL})
      ORDER BY updated_at DESC, id DESC
      LIMIT 1
    `).get(workItemId);
    const title = String(row.title || "").trim().replace(/\s+/g, " ");
    const summary = title ? `Work item failed: ${title}` : `Work item ${workItemId} failed`;
    this.emitBridgeEvent(BRIDGE_EVENT_KINDS.FAILED, {
      job_id: failedJob ? Number(failedJob.id) : null,
      work_item_id: workItemId,
      // Cut by code point: half a surrogate pair is not valid relay JSON.
      summary: Array.from(summary).slice(0, FAILED_SUMMARY_CHARS).join(""),
    });
  }

  emitBridgeEvent(kind, payload) {
    this.eventId += 1;
    const frame = createBridgeEventFrame(kind, payload, {
      instanceId: this.instanceId,
      eventId: this.eventId,
      bridgeEpoch: this.bridgeEpochId,
    });
    this.replay.push(frame);
    if (this.replay.length > this.replayLimit) {
      this.replay.splice(0, this.replay.length - this.replayLimit);
    }
    this.emit("frame", frame);
    return frame;
  }

  publishFeedEvent(event, { durable = false, durableEventId = null } = {}) {
    const payload = createStreamFeedPayload(event, {
      producerEpoch: this.instanceId,
      durable,
      durableEventId,
    });
    if (!payload) return null;
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > WORK_ITEM_BOUNDS.STREAM_PAYLOAD_BYTES) return null;
    return this.emitBridgeEvent(BRIDGE_EVENT_KINDS.FEED_EVENT, payload);
  }

  snapshotFrame(payload) {
    return createBridgeEventFrame(BRIDGE_EVENT_KINDS.SNAPSHOT, {
      ...payload,
      bridge_epoch: this.bridgeEpochId,
    }, {
      instanceId: this.instanceId,
      eventId: 0,
      bridgeEpoch: this.bridgeEpochId,
    });
  }

  headEventId() {
    return this.eventId;
  }

  bridgeEpoch() {
    return this.bridgeEpochId;
  }

  tailFrames({
    sinceEventId = 0,
    headEventId = null,
    bridgeEpoch = null,
    limit = DEFAULT_TAIL_LIMIT,
  } = {}) {
    if (bridgeEpoch != null && String(bridgeEpoch) !== this.bridgeEpochId) {
      return {
        ok: false,
        reason: "bridge_epoch_changed",
        bridge_epoch: this.bridgeEpochId,
        head_event_id: this.headEventId(),
      };
    }
    const since = Math.max(0, Number(sinceEventId) || 0);
    const capped = boundedLimit(limit);
    const liveHead = this.headEventId();
    const requestedHead = headEventId == null || headEventId === ""
      ? liveHead
      : Math.max(0, Number(headEventId) || 0);
    const fixedHead = Math.min(liveHead, requestedHead);
    const firstReplayId = Number(this.replay[0]?.event_id || liveHead + 1);
    const eligible = this.replay.filter((frame) => {
      const eventId = Number(frame.event_id);
      return eventId > since && eventId <= fixedHead;
    });
    const events = eligible.slice(0, capped).map(stripBridgeFrame);
    const nextEventId = Number(events.at(-1)?.event_id ?? since);
    const hasMore = eligible.length > events.length;
    const retainedFromCursor = since >= fixedHead || since >= firstReplayId - 1;
    return {
      events,
      bridge_epoch: this.bridgeEpochId,
      head_event_id: fixedHead,
      live_head_event_id: liveHead,
      next_event_id: nextEventId,
      has_more: hasMore,
      replay_start_event_id: firstReplayId,
      replay_complete: retainedFromCursor && !hasMore && nextEventId >= fixedHead,
    };
  }

  poll() {
    if (!this.db) return;
    try {
      this.pollEvents();
      this.pollWorkItems();
      this.pollJobs();
      this.pollInstanceStatus();
      this.pollJobProgress();
      this.pollCosts();
      this.pollConversation();
      void this.pollProviderUsage();
    } catch (err) {
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.FAILED, {
        summary: err?.message || String(err),
      });
    }
  }

  providerUsageSnapshot() {
    return this.latestProviderUsage;
  }

  async pollProviderUsage(nowMs = Date.now()) {
    if (!this.db || typeof this.readProviderUsage !== "function") return;
    if (this.providerUsageInFlight) return this.providerUsageInFlight;
    if (nowMs - this.providerUsageLastScanAt < this.providerUsageScanIntervalMs) return;
    this.providerUsageLastScanAt = nowMs;
    const db = this.db;
    const pending = (async () => {
      let payload;
      try {
        payload = await this.readProviderUsage();
      } catch {
        // Preserve last-known percentages while marking a failed collector stale.
        if (!this.latestProviderUsage) return;
        payload = {
          ...this.latestProviderUsage,
          providers: this.latestProviderUsage.providers.map((provider) => ({ ...provider, stale: true })),
        };
      }
      if (this.db !== db || !payload) return;
      this.latestProviderUsage = payload;
      // Ignore timestamps; unchanged percentages must not flood the stream.
      const comparable = JSON.stringify(payload.providers);
      if (comparable === this.providerUsageLastJson) return;
      this.providerUsageLastJson = comparable;
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.PROVIDER_USAGE, payload);
    })();
    this.providerUsageInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.providerUsageInFlight === pending) this.providerUsageInFlight = null;
    }
  }

  pollInstanceStatus(nowMs = Date.now()) {
    if (nowMs - this.instanceStatusLastCheckAt < this.instanceStatusMinIntervalMs) return;
    this.instanceStatusLastCheckAt = nowMs;
    let status;
    try {
      status = composeInstanceStatus(this.db, { nowMs });
    } catch {
      return; // older DB without runtime_status — degrade silently
    }
    // Emit on change only; updated_at is excluded from the comparison so a
    // quiet instance doesn't re-emit an identical status every interval.
    const { updated_at: _ignored, ...comparable } = status;
    const json = JSON.stringify(comparable);
    if (json === this.instanceStatusLastJson) return;
    this.instanceStatusLastJson = json;
    this.emitBridgeEvent(BRIDGE_EVENT_KINDS.INSTANCE_STATUS, status);
  }

  pollJobProgress(nowMs = Date.now()) {
    if (nowMs - this.jobProgressLastScanAt < this.jobProgressScanIntervalMs) return;
    this.jobProgressLastScanAt = nowMs;
    const jobs = this.db.prepare(`
      SELECT id, work_item_id, job_type, status, title, provider, model_name,
             attempt_count, created_at, started_at, updated_at
      FROM jobs
      WHERE status IN ('running', 'leased', 'awaiting_assessment')
      LIMIT 100
    `).all();

    const liveIds = new Set();
    for (const job of jobs) {
      if (!jobIsBridgeVisible(job)) continue;
      const jobId = Number(job.id);
      liveIds.add(jobId);
      let tokens = { tokens_in: null, tokens_out: null, last_activity_at: null };
      try {
        const row = this.db.prepare(`
          SELECT SUM(input_tokens) AS tokens_in,
                 SUM(output_tokens) AS tokens_out,
                 MAX(created_at) AS last_activity_at
          FROM agent_calls
          WHERE job_id = ?
        `).get(jobId);
        tokens = {
          tokens_in: row?.tokens_in == null ? null : Number(row.tokens_in),
          tokens_out: row?.tokens_out == null ? null : Number(row.tokens_out),
          last_activity_at: row?.last_activity_at || null,
        };
      } catch { /* agent_calls may be absent in minimal fixtures */ }

      const startedAtMs = Date.parse(job.started_at || job.created_at || "") || nowMs;
      // Progress is also a freshness heartbeat. Include the scan bucket so a
      // client that reconnects after the previous frame still receives ATLAS
      // elapsed/token telemetry even when the underlying counters are quiet.
      const freshnessBucket = Math.floor(nowMs / this.jobProgressScanIntervalMs);
      const dedupeKey = [freshnessBucket, job.status, job.attempt_count, tokens.tokens_in, tokens.tokens_out, tokens.last_activity_at].join("|");
      if (this.jobProgressLastByJobId.get(jobId) === dedupeKey) continue;
      this.jobProgressLastByJobId.set(jobId, dedupeKey);

      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.JOB_PROGRESS, {
        job_id: jobId,
        work_item_id: job.work_item_id == null ? null : Number(job.work_item_id),
        job_type: job.job_type,
        status: job.status,
        attempt_count: Number(job.attempt_count) || 0,
        provider: job.provider || null,
        model_name: job.model_name || null,
        started_at: job.started_at || job.created_at || null,
        elapsed_ms: Math.max(0, nowMs - startedAtMs),
        last_activity_at: tokens.last_activity_at,
        tokens_in: tokens.tokens_in,
        tokens_out: tokens.tokens_out,
      });
    }
    // Evict throttle entries for jobs that left the live set.
    for (const jobId of this.jobProgressLastByJobId.keys()) {
      if (!liveIds.has(jobId)) this.jobProgressLastByJobId.delete(jobId);
    }
  }

  pollCosts(nowMs = Date.now()) {
    const due = nowMs - this.costLastScanAt >= this.costScanIntervalMs;
    if (!due && this.costDirtyWiIds.size === 0) return;

    let wiIds;
    if (due) {
      this.costLastScanAt = nowMs;
      const rows = this.db.prepare(`
        SELECT DISTINCT work_item_id AS id
        FROM jobs
        WHERE status IN ('running', 'leased', 'awaiting_assessment', 'queued')
        LIMIT 100
      `).all();
      wiIds = new Set(rows.map((row) => Number(row.id)).filter(Boolean));
      for (const id of this.costDirtyWiIds) wiIds.add(id);
    } else {
      wiIds = new Set(this.costDirtyWiIds);
    }
    this.costDirtyWiIds.clear();

    for (const wiId of wiIds) {
      let cost;
      try {
        cost = workItemCost(wiId, { db: this.db });
      } catch {
        continue;
      }
      const total = Number(cost?.totalCostUsd ?? 0);
      if (!Number.isFinite(total)) continue;
      const previous = this.costTotalsByWiId.get(wiId) ?? 0;
      const delta = total - previous;
      if (Math.abs(delta) <= 0.001) continue;
      this.costTotalsByWiId.set(wiId, total);
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.COST_UPDATED, {
        work_item_id: wiId,
        usd_total: total,
        usd_delta: delta,
      });
    }
  }

  pollEvents() {
    const rows = this.db.prepare(`
      SELECT *
      FROM events
      WHERE id > ?
      ORDER BY id ASC
      LIMIT 250
    `).all(this.dbEventCursor);
    for (const row of rows) {
      this.dbEventCursor = Math.max(this.dbEventCursor, Number(row.id));
      const kind = eventKindForEventType(row.event_type);
      if (kind && !this.shouldSuppressDbGateEvent(row)) {
        const payload = payloadForDbEvent(row);
        if (payload) this.emitBridgeEvent(kind, payload);
      }
      const feedEvent = projectFeedEvent(row, { db: this.db });
      if (feedEvent && feedEvent.event_kind !== "unknown") {
        this.publishFeedEvent(feedEvent, { durable: true, durableEventId: feedEvent.event_id });
      }
    }
  }

  // conversation_entry hints from the durable conversation tables.
  pollConversation(nowMs = Date.now()) {
    if (!this.conversation) return;
    for (const payload of this.conversation.poll(nowMs)) {
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.CONVERSATION_ENTRY, payload);
    }
  }

  shouldSuppressDbGateEvent(row) {
    if (!PLAN_GATE_EVENT_TYPES.has(row?.event_type)) return false;
    const gateJobId = eventGateJobId(row);
    if (!gateJobId) return false;
    try {
      const job = this.db.prepare(`SELECT job_type, payload_json FROM jobs WHERE id = ?`).get(gateJobId);
      const payload = parseJsonField(job?.payload_json) || {};
      return job?.job_type === "human_input" && payload?.subtype === "plan_approval";
    } catch {
      return false;
    }
  }

  pollWorkItems() {
    if (this.useBridgeChangeSeq) {
      this.pollWorkItemsByChangeSeq();
      return;
    }
    const rows = this.db.prepare(`
      SELECT *
      FROM work_items
      WHERE updated_at > ?
         OR (updated_at = ? AND id > ?)
      ORDER BY updated_at ASC, id ASC
      LIMIT 250
    `).all(this.workItemCursor.updatedAt, this.workItemCursor.updatedAt, this.workItemCursor.id);
    for (const row of rows) {
      this.workItemCursor = { updatedAt: row.updated_at || this.workItemCursor.updatedAt, id: Number(row.id) };
      this.emitBridgeEvent(
        BRIDGE_EVENT_KINDS.WORK_ITEM_UPDATED,
        this.projectWorkItem(row),
      );
      this.emitWorkItemFailure(row);
    }
  }

  pollWorkItemsByChangeSeq() {
    const rows = this.db.prepare(`
      SELECT *
      FROM work_items
      WHERE bridge_change_seq > ?
      ORDER BY bridge_change_seq ASC, id ASC
      LIMIT 250
    `).all(this.workItemCursor.seq);
    for (const row of rows) {
      this.workItemCursor = { seq: Math.max(Number(this.workItemCursor.seq || 0), Number(row.bridge_change_seq || 0)) };
      this.emitBridgeEvent(
        BRIDGE_EVENT_KINDS.WORK_ITEM_UPDATED,
        this.projectWorkItem(row),
      );
      this.emitWorkItemFailure(row);
    }
  }

  projectWorkItem(workItem) {
    const jobs = this.db.prepare(`
      SELECT j.id, j.job_type, j.status, j.payload_json,
             hg.gate_state AS human_gate_state
      FROM jobs j
      LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
      WHERE j.work_item_id = ?
    `).all(workItem.id);
    return projectBridgeWorkItemFromJobs(workItem, jobs);
  }

  pollJobs() {
    if (this.useBridgeChangeSeq) {
      this.pollJobsByChangeSeq();
      return;
    }
    const rows = this.db.prepare(`
      SELECT j.*, hg.gate_state AS human_gate_state, hg.generation AS gate_generation, hg.original_job_id
      FROM jobs j
      LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
      WHERE j.updated_at > ?
         OR (j.updated_at = ? AND j.id > ?)
      ORDER BY j.updated_at ASC, j.id ASC
      LIMIT 250
    `).all(this.jobCursor.updatedAt, this.jobCursor.updatedAt, this.jobCursor.id);
    for (const row of rows) {
      this.jobCursor = { updatedAt: row.updated_at || this.jobCursor.updatedAt, id: Number(row.id) };
      if (!jobIsBridgeVisible(row)) continue;
      const jobPayload = projectBridgeJobState(row);
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.JOB_UPDATED, jobPayload);
      this.emitGateTransition(row);
      this.markCostDirtyOnTerminal(row);
    }
  }

  pollJobsByChangeSeq() {
    const rows = this.db.prepare(`
      SELECT j.*, hg.gate_state AS human_gate_state, hg.generation AS gate_generation, hg.original_job_id
      FROM jobs j
      LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
      WHERE j.bridge_change_seq > ?
      ORDER BY j.bridge_change_seq ASC, j.id ASC
      LIMIT 250
    `).all(this.jobCursor.seq);
    for (const row of rows) {
      this.jobCursor = { seq: Math.max(Number(this.jobCursor.seq || 0), Number(row.bridge_change_seq || 0)) };
      if (!jobIsBridgeVisible(row)) continue;
      const jobPayload = projectBridgeJobState(row);
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.JOB_UPDATED, jobPayload);
      this.emitGateTransition(row);
      this.markCostDirtyOnTerminal(row);
    }
  }

  markCostDirtyOnTerminal(row) {
    if (!TERMINAL_JOB_STATUS_SET.has(row.status)) return;
    const wiId = Number(row.work_item_id);
    if (Number.isInteger(wiId) && wiId > 0) this.costDirtyWiIds.add(wiId);
  }

  emitGateTransition(row) {
    if (row.job_type !== "human_input") return;
    const jobId = Number(row.id);
    const payload = parseJsonField(row.payload_json) || {};
    const previousStatus = this.gateStatusByJobId.get(jobId);
    const wasAnnounced = this.gateAnnouncedByJobId.get(jobId) === true;
    const isOpen = isOpenGateJob(row, payload);
    const wasTerminal = TERMINAL_JOB_STATUS_SET.has(previousStatus);
    const isTerminal = TERMINAL_JOB_STATUS_SET.has(row.status);
    const closedByNonterminalStatus = wasAnnounced
      && !isOpen
      && NONTERMINAL_GATE_CLOSE_STATUSES.has(row.status);

    if (isOpen && !wasAnnounced) {
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.GATE_OPENED, gatePayloadForJob(row));
    } else if ((isTerminal && wasAnnounced && !wasTerminal) || closedByNonterminalStatus) {
      this.emitBridgeEvent(BRIDGE_EVENT_KINDS.GATE_CLOSED, gateClosedPayloadForJob(row));
    }
    // Evict terminal gates instead of tracking them forever — human-input
    // jobs never leave a terminal status, and this map lives as long as the
    // daemon does.
    if (isTerminal || closedByNonterminalStatus) {
      this.gateStatusByJobId.delete(jobId);
      this.gateAnnouncedByJobId.delete(jobId);
    } else {
      this.gateStatusByJobId.set(jobId, row.status);
      this.gateAnnouncedByJobId.set(jobId, wasAnnounced || isOpen);
    }
  }

  close() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.conversation = null;
  }
}
