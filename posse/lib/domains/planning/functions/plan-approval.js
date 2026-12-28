import { REPO_COMMAND_PHASE } from "../../../catalog/tools/repo-command.js";
import { mergedTaskSummary } from "./same-file-work.js";
import { repoCommandApproval } from "./repo-command.js";
// lib/plan-approval.js
//
// Plan-approval gate for the Planner -> Delegator/Dev boundary. Controlled by
// the 'plan_approval_mode' setting: plans can run automatically, pause only for
// critical risk, or always pause. When required,
// the plan compiler creates a human_input gate job, hangs every newly-created
// job off it, and parks the gate at waiting_on_human. An operator then runs
// `posse plan review/approve/reject <wi-id>` to unblock or cancel the cascade.
//
// This module owns the gate creation + state transitions so the plan compiler
// and CLI agree on the semantics. Downstream deps use the standard hard-dep
// mechanism — the scheduler needs no special knowledge.

import {
  PLAN_APPROVAL_MODES,
  PLAN_APPROVAL_MODE_VALUES,
  SETTING_KEYS,
} from "../../../catalog/settings.js";
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../catalog/native-tools.js";
import { TERMINAL_JOB_STATUSES, runImmediateTransaction } from "../../queue/functions/common.js";
import {
  addDependency,
  createJob,
  getJob,
  getSetting,
  getWorkItem,
  listJobsByWorkItem,
  logEvent,
  setJobResult,
  updateJobStatus,
  updateJobPayload,
  updateWorkItemResearchSkip,
} from "../../queue/functions/index.js";
import {
  beginHumanGateResolution,
  completeHumanGateResolution,
  getHumanGate,
  registerHumanGate,
  reviseOpenHumanGateGeneration,
} from "../../queue/functions/human-gates.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import {
  readRunArtifactPayload,
  writeRunArtifactPayload,
} from "../../../shared/telemetry/functions/run-telemetry.js";
import {
  getResearchBudget,
  isResearchBudgetDeep,
} from "../../../shared/policies/functions/role-utils.js";
import { roleExecutionForBudget } from "../../settings/functions/repository-settings.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { operationalCommandApprovalRequest } from "../../verification/functions/planner-test-command.js";
import { WORK_ITEM_PLAN_APPROVAL_STATES } from "../../../catalog/work-item.js";

// work_items.plan_approval_state values; the CHECK constraint is built from
// the same catalog list.
export const PLAN_APPROVAL_STATES = WORK_ITEM_PLAN_APPROVAL_STATES;

let _planApprovalOverride = null;

export function normalizePlanApprovalMode(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (PLAN_APPROVAL_MODE_VALUES.includes(normalized)) return normalized;
  if (/^(1|true|yes|on)$/.test(normalized)) return PLAN_APPROVAL_MODES.ALL_PLANS;
  return PLAN_APPROVAL_MODES.AUTO_APPROVE;
}

export function getPlanApprovalMode() {
  if (_planApprovalOverride != null) return _planApprovalOverride;
  try {
    return normalizePlanApprovalMode(getSetting(SETTING_KEYS.PLAN_APPROVAL_MODE));
  } catch {
    return PLAN_APPROVAL_MODES.AUTO_APPROVE;
  }
}

/**
 * Is any plan-approval policy currently enabled? One-shot routing uses this to
 * ensure critical-risk mode cannot bypass the planner's risk classification.
 */
export function isPlanApprovalEnabled() {
  return getPlanApprovalMode() !== PLAN_APPROVAL_MODES.AUTO_APPROVE;
}

export function setPlanApprovalOverrideForRun(value = null) {
  if (typeof value === "boolean") {
    _planApprovalOverride = value
      ? PLAN_APPROVAL_MODES.ALL_PLANS
      : PLAN_APPROVAL_MODES.AUTO_APPROVE;
    return;
  }
  const normalized = String(value ?? "").trim().toLowerCase();
  _planApprovalOverride = PLAN_APPROVAL_MODE_VALUES.includes(normalized) ? normalized : null;
}

export function isPlanApprovalSuppressedForRun() {
  return _planApprovalOverride === PLAN_APPROVAL_MODES.AUTO_APPROVE;
}

export function planApprovalRequirement({
  hasCriticalRisk = false,
  hasMergedTasks = false,
  hasOperationalCommands = false,
} = {}) {
  // Operational commands are never covered by auto-approve or a per-run plan
  // approval override. They require an actual person to authorize the exact
  // direct-spawn command before any dependent implementation can run.
  if (hasOperationalCommands) {
    return { required: true, reason: "operational_command" };
  }
  if (hasMergedTasks) return { required: true, reason: "same_file_work" };
  const mode = getPlanApprovalMode();
  if (mode === PLAN_APPROVAL_MODES.ALL_PLANS) {
    return { required: true, reason: "configured" };
  }
  if (mode === PLAN_APPROVAL_MODES.CRITICAL_RISK && hasCriticalRisk) {
    return { required: true, reason: "critical_risk" };
  }
  return { required: false, reason: null };
}

function setWorkItemApproval(wiId, state, feedback = null) {
  if (!PLAN_APPROVAL_STATES.includes(state)) {
    throw new Error(`invalid plan_approval_state: ${state}`);
  }
  const db = getDb();
  db.prepare(`
    UPDATE work_items
    SET plan_approval_state = ?, plan_rejection_feedback = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id = ?
  `).run(state, feedback, wiId);
}

function planGateResolutionPayload(action, {
  actor,
  actorType,
  feedback = null,
} = {}) {
  return {
    action,
    answer: action,
    feedback: feedback || null,
    unattended: actorType !== EVENT_ACTORS.HUMAN,
    source: actor || (actorType === EVENT_ACTORS.HUMAN ? "human" : "system"),
  };
}

function beginPlanGateResolution(gate, action) {
  return beginHumanGateResolution({
    gateJobId: gate.id,
    action,
    requireLease: false,
  });
}

function completePlanGateResolution(gate, resolution) {
  const completed = completeHumanGateResolution({
    gateJobId: gate.id,
    resolution,
  });
  if (!completed.ok) {
    throw new Error(`plan gate #${gate.id} audit completion failed: ${completed.reason}`);
  }
}

function safeJsonObject(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw_content_json: String(value) };
  }
}

function markRejectedArtificerArtifacts(wiId, gatedJobIds, { feedback = null, gateJobId = null } = {}) {
  const jobs = (gatedJobIds || [])
    .map((id) => getJob(id))
    .filter((job) => job && job.job_type === "artificer" && job.status === "succeeded")
    .map((job) => job.id);
  if (jobs.length === 0) return [];
  const placeholders = jobs.map(() => "?").join(",");
  const db = getDb();
  const rejectedAt = new Date().toISOString();
  return db.transaction(() => {
    const rows = db.prepare(`
      SELECT id, job_id, attempt_id, artifact_type, storage_kind, file_path, content_json
      FROM artifacts
      WHERE work_item_id = ?
        AND job_id IN (${placeholders})
    `).all(wiId, ...jobs);
    const updateInline = db.prepare(`UPDATE artifacts SET content_json = ? WHERE id = ?`);
    const updateFileBacked = db.prepare(`UPDATE artifacts SET file_path = ?, sha256 = ?, byte_size = ? WHERE id = ?`);
    const marked = [];
    for (const row of rows) {
      const rejectionFlags = {
        plan_rejected: true,
        plan_rejected_at: rejectedAt,
        plan_rejection_gate_job_id: gateJobId,
        plan_rejection_feedback: feedback || null,
      };
      // File-backed artifacts keep content_json NULL in the DB; hydration
      // short-circuits as soon as content_json is set, so writing the flags
      // inline would permanently shadow the payload file. Rewrite the payload
      // with the flags merged instead.
      if (row.storage_kind === "file_path" && row.file_path && row.content_json == null) {
        const payload = readRunArtifactPayload(row.file_path);
        if (payload) {
          try {
            const merged = { ...safeJsonObject(payload.content_json), ...rejectionFlags };
            const stored = writeRunArtifactPayload({
              work_item_id: wiId,
              job_id: row.job_id,
              attempt_id: row.attempt_id ?? null,
              artifact_type: row.artifact_type || "other",
              content_long: payload.content_long,
              content_json: JSON.stringify(merged),
            });
            updateFileBacked.run(stored.file_path, stored.sha256, stored.byte_size, row.id);
            marked.push(row.id);
            continue;
          } catch {
            // Payload rewrite unavailable — skip rather than shadow the content.
            continue;
          }
        }
        // Payload missing or unreadable: nothing to shadow, fall through to inline flags.
      }
      const next = { ...safeJsonObject(row.content_json), ...rejectionFlags };
      updateInline.run(JSON.stringify(next), row.id);
      marked.push(row.id);
    }
    return marked;
  })();
}

function countSucceededPromoteJobs(gatedJobIds) {
  return (gatedJobIds || [])
    .map((id) => getJob(id))
    .filter((job) => job && job.job_type === "promote" && job.status === "succeeded")
    .length;
}

function operationalCommandQuestion(operationalCommands = []) {
  if (operationalCommands.length === 0) return "Approve or reject the current plan?";
  const commandLines = operationalCommands.map((item) => {
    const jobId = Number(item?.job_id);
    const title = String(item?.title || "operational task").trim().slice(0, 120);
    const command = String(item?.command || "").trim().slice(0, 500);
    return `Job #${jobId}: ${title}\nCommand: ${command}`;
  });
  return [
    "Approve the following exact operational command(s)?",
    ...(operationalCommands.some(item => item.execution_phase === REPO_COMMAND_PHASE)
      ? ["Generators run read-only during development. The harness saves stdout to the named file."]
      : []),
    ...(operationalCommands.some(item => item.execution_phase !== REPO_COMMAND_PHASE)
      ? ["Direct commands run after implementation and may modify project or local data."]
      : []),
    "Approval permits execution only; it is not test evidence and does not approve correctness.",
    ...commandLines,
  ].join("\n\n");
}

function mergePlanGatePayload(currentPayload, nextPayload) {
  const current = currentPayload && typeof currentPayload === "object" ? currentPayload : {};
  const currentSummary = current.summary && typeof current.summary === "object" ? current.summary : {};
  const nextSummary = nextPayload.summary && typeof nextPayload.summary === "object" ? nextPayload.summary : {};
  const gatedJobIds = [...new Set([
    ...(Array.isArray(current.gated_job_ids) ? current.gated_job_ids : []),
    ...(Array.isArray(nextPayload.gated_job_ids) ? nextPayload.gated_job_ids : []),
  ].map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const criticalRiskJobIds = [...new Set([
    ...(Array.isArray(currentSummary.critical_risk_job_ids) ? currentSummary.critical_risk_job_ids : []),
    ...(Array.isArray(nextSummary.critical_risk_job_ids) ? nextSummary.critical_risk_job_ids : []),
  ].map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const commandsByJob = new Map();
  for (const command of [
    ...(Array.isArray(currentSummary.operational_commands) ? currentSummary.operational_commands : []),
    ...(Array.isArray(nextSummary.operational_commands) ? nextSummary.operational_commands : []),
  ]) {
    const jobId = Number(command?.job_id);
    if (!Number.isSafeInteger(jobId) || jobId <= 0) continue;
    commandsByJob.set(jobId, command);
  }
  const operationalCommands = [...commandsByJob.values()];
  const mergedTasks = [...new Map([...(currentSummary.merged_tasks || []), ...(nextSummary.merged_tasks || [])]
    .map(entry => [entry.job_id, entry])).values()];
  const requiresInteractiveApproval = mergedTasks.length > 0 || current.requires_interactive_approval === true
    || nextPayload.requires_interactive_approval === true
    || operationalCommands.length > 0;
  const summary = {
    ...currentSummary,
    ...nextSummary,
    job_count: gatedJobIds.length,
    ...(criticalRiskJobIds.length > 0 ? { critical_risk_job_ids: criticalRiskJobIds } : {}),
    operational_commands: operationalCommands,
    ...(mergedTasks.length ? { merged_tasks: mergedTasks } : {}),
    ...(requiresInteractiveApproval ? { approval_reason: operationalCommands.length ? "operational_command" : "same_file_work" } : {}),
  };
  return {
    ...current,
    ...nextPayload,
    gated_job_ids: gatedJobIds,
    summary,
    requires_interactive_approval: requiresInteractiveApproval,
    questions: [[operationalCommandQuestion(operationalCommands), ...mergedTasks.map(entry =>
      `Combined job #${entry.job_id}\n` + entry.tasks.map(t => `- ${t.title} (${t.files.join(", ")})`).join("\n"))].join("\n\n")],
    created_at: current.created_at || nextPayload.created_at,
  };
}

/**
 * Create the approval gate and rewire all newly-created jobs to depend on it.
 * Safe to call even when createdJobIds is empty (returns null without writing).
 *
 * @param {object} planJob - the plan job whose tasks just compiled.
 * @param {number[]} createdJobIds - IDs of jobs the compiler just created.
 * @param {object} [summary] - optional structured summary stored on the gate payload.
 * @returns {number|null} gate job id, or null if no gate was created.
 */
export function createPlanApprovalGate(planJob, createdJobIds, summary = null) {
  if (!planJob || !planJob.work_item_id) return null;
  const targets = [...new Set((Array.isArray(createdJobIds) ? createdJobIds : [])
    .map((id) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (targets.length === 0) return null;

  const db = getDb();
  // Queue wakes raised inside are flushed on commit and dropped on rollback
  // only by runImmediateTransaction; a raw db.transaction() strands them.
  return runImmediateTransaction(db, () => {
    const wiId = planJob.work_item_id;
    const operationalCommands = Array.isArray(summary?.operational_commands)
      ? summary.operational_commands
      : [];
    const requiresInteractiveApproval = operationalCommands.length > 0 || Boolean(summary?.merged_tasks?.length);
    const payload = {
      subtype: "plan_approval",
      question_kind: "plan_approval",
      choices: WORK_ITEM_QUESTION_CHOICE_IDS.plan_approval,
      questions: [operationalCommandQuestion(operationalCommands)],
      plan_job_id: planJob.id,
      gated_job_ids: targets.slice(),
      summary: summary || null,
      requires_interactive_approval: requiresInteractiveApproval,
      created_at: new Date().toISOString(),
    };

    const gate = createJob({
      work_item_id: wiId,
      job_type: "human_input",
      title: `Plan approval: ${(getWorkItem(wiId)?.title || planJob.title || "").slice(0, 60)}`,
      parent_job_id: planJob.id,
      priority: "high",
      model_tier: "cheap",
      reasoning_effort: "low",
      max_attempts: 1,
      payload_json: JSON.stringify(payload),
    });
    const reusedGate = gate.status === "waiting_on_human";

    // createJob deduplicates active human gates by original job + gate kind.
    // A retried/overlapping plan compile can therefore receive the existing
    // gate. Never let the older payload silently omit newly gated jobs or a
    // newly discovered operational command: approval policy must only become
    // stricter while a decision is pending.
    const gateContract = getHumanGate(gate.id);
    if (gateContract?.gate_state !== "open") {
      throw new Error(`plan gate #${gate.id} is already ${gateContract?.gate_state || "unavailable"}; refusing to attach a new batch to an in-flight decision`);
    }
    const mergedPayload = mergePlanGatePayload(parseJobPayload(gate), payload);
    const serializedMergedPayload = JSON.stringify(mergedPayload);
    if (gate.payload_json !== serializedMergedPayload) {
      updateJobPayload(gate.id, serializedMergedPayload);
      if (reusedGate) {
        const revision = reviseOpenHumanGateGeneration(gate.id);
        if (!revision.ok) {
          throw new Error(`plan gate #${gate.id} could not invalidate its stale prompt: ${revision.reason}`);
        }
      }
    }

    for (const targetId of targets) {
      addDependency(targetId, gate.id, "hard");
    }
    // Park the gate at waiting_on_human immediately. The human_input handler
    // never runs (no scheduler lease on a waiting_on_human job), so the gate
    // sits until approve/reject.
    if (!updateJobStatus(gate.id, "waiting_on_human")) {
      throw new Error(`plan gate #${gate.id} could not transition to waiting_on_human`);
    }
    setWorkItemApproval(wiId, "pending", null);

    logEvent({
      work_item_id: wiId,
      job_id: gate.id,
      event_type: EVENT_TYPES.PLAN_APPROVAL_GATE_CREATED,
      actor_type: EVENT_ACTORS.PLANNER,
      message: `Plan approval gate created; ${targets.length} downstream job(s) blocked pending review`,
      event_json: JSON.stringify({ gate_job_id: gate.id, gated_job_ids: targets }),
    });
    return gate.id;
  });
}

/**
 * Find the current pending approval gate for a work item, or null.
 */
export function findPendingGate(wiId) {
  const jobs = listJobsByWorkItem(wiId);
  for (const job of jobs) {
    if (job.job_type !== "human_input") continue;
    if (job.status !== "waiting_on_human") continue;
    const payload = parseJobPayload(job);
    if (payload?.subtype !== "plan_approval") continue;
    let contract = getHumanGate(job.id);
    if (!contract) {
      try {
        contract = registerHumanGate({
          gateJobId: job.id,
          payload,
          parentJobId: job.parent_job_id,
        });
      } catch {
        continue;
      }
    }
    if (Number(contract?.gate_job_id) !== Number(job.id) || contract.gate_state !== "open") continue;
    return job;
  }
  return null;
}

/**
 * Approve the pending gate on a WI. Transitions the gate job to succeeded so
 * the standard dependency mechanism releases downstream jobs.
 *
 * @returns {object} { ok, gate_job_id } | { ok: false, reason }
 */
export function approvePlan(wiId, {
  actor = "operator",
  actorType = EVENT_ACTORS.HUMAN,
  gateJobId = null,
  gateGeneration = null,
} = {}) {
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const wi = getWorkItem(wiId);
    if (!wi) return { ok: false, reason: "no_such_wi" };
    const gate = findPendingGate(wiId);
    if (!gate) return { ok: false, reason: "no_pending_gate" };
    const gateContract = getHumanGate(gate.id);
    if (gateJobId != null && Number(gateJobId) !== Number(gate.id)) {
      return { ok: false, reason: "stale_gate_job" };
    }
    if (gateGeneration != null && Number(gateGeneration) !== Number(gateContract?.generation || 1)) {
      return { ok: false, reason: "stale_gate_generation" };
    }
    const gatePayload = parseJobPayload(gate);
    if (gatePayload?.requires_interactive_approval === true && actorType !== EVENT_ACTORS.HUMAN) {
      return { ok: false, reason: "interactive_operator_approval_required" };
    }
    const gatedJobIds = new Set(
      (Array.isArray(gatePayload?.gated_job_ids) ? gatePayload.gated_job_ids : [])
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
    const operationalCommands = Array.isArray(gatePayload?.summary?.operational_commands)
      ? gatePayload.summary.operational_commands
      : [];
    for (const item of gatePayload?.summary?.merged_tasks || []) {
      const jobId = item.job_id;
      const job = getJob(jobId);
      if (!gatedJobIds.has(jobId) || job?.work_item_id !== wiId || job.job_type !== "dev"
        || job.status !== "queued" || mergedTaskSummary(job).digest !== item.digest) {
        return { ok: false, reason: "same_file_contract_changed", jobId };
      }
    }
    const approvals = [];
    for (const item of operationalCommands) {
      const jobId = Number(item?.job_id);
      const job = getJob(jobId);
      const jobPayload = parseJobPayload(job);
      if (item.execution_phase === REPO_COMMAND_PHASE) {
        let request;
        try { request = repoCommandApproval(jobPayload); } catch { /* changed after planning */ }
        if (!request || job?.job_type !== "dev" || job.work_item_id !== wiId || !gatedJobIds.has(jobId)
          || !gatePayload.requires_interactive_approval || request.command !== item.command || request.command_sha256 !== item.command_sha256) {
          return { ok: false, reason: "operational_command_contract_changed", jobId };
        }
        approvals.push({ job, jobPayload, request });
        continue;
      }
      const required = jobPayload?._operational_command_approval_required;
      // Approval has no repository path; the compile-time stamp carries the
      // repository's runner decision for the exact command.
      const request = operationalCommandApprovalRequest(jobPayload?.test_command, { compiledApproval: required });
      if (
        !job
        || job.work_item_id !== wiId
        || !gatedJobIds.has(jobId)
        || !request
        || request.command !== String(item?.command || "").trim()
        || request.command_sha256 !== item?.command_sha256
        || required?.command_sha256 !== request.command_sha256
      ) {
        return { ok: false, reason: "operational_command_contract_changed", jobId };
      }
      approvals.push({ job, jobPayload, request });
    }
    const claimed = beginPlanGateResolution(gate, "approve");
    if (!claimed.ok) return { ok: false, reason: claimed.reason };
    const approvedAt = new Date().toISOString();
    for (const { job, jobPayload, request } of approvals) {
      updateJobPayload(job.id, JSON.stringify({
        ...jobPayload,
        [request.execution_phase === REPO_COMMAND_PHASE ? "_approved_repo_command" : "_operator_approved_command"]: {
          schema_version: 1,
          command_sha256: request.command_sha256,
          gate_job_id: gate.id,
          approved_at: approvedAt,
          approved_by: actor,
          execution_phase: request.execution_phase,
          verification_eligible: false,
        },
      }));
    }
    const resolution = planGateResolutionPayload("approve", { actor, actorType });
    setWorkItemApproval(wiId, "approved", null);
    setJobResult(gate.id, resolution);
    completePlanGateResolution(gate, resolution);
    if (!updateJobStatus(gate.id, "succeeded")) {
      throw new Error(`plan gate #${gate.id} could not transition to succeeded`);
    }
    logEvent({
      work_item_id: wiId,
      job_id: gate.id,
      event_type: EVENT_TYPES.PLAN_APPROVED,
      actor_type: actorType,
      actor_id: actor,
      message: approvals.length > 0
        ? `Plan approved; ${approvals.length} exact operational command(s) authorized and downstream jobs may proceed`
        : `Plan approved; downstream jobs may proceed`,
      event_json: approvals.length > 0
        ? JSON.stringify({
            gate_job_id: gate.id,
            operational_commands: approvals.map(({ job, request }) => ({
              job_id: job.id,
              command: request.command,
              command_sha256: request.command_sha256,
              execution_phase: request.execution_phase,
              verification_eligible: false,
            })),
          })
        : null,
    });
    return { ok: true, gateJobId: gate.id, approvedOperationalCommandCount: approvals.length };
  });
}

/**
 * Reject the pending gate. Cancels the gate and all its dependents (the whole
 * downstream cascade for this plan). Optionally records feedback on the WI.
 * Does NOT itself spawn a replan — the CLI is responsible for that.
 */
export function rejectPlan(wiId, {
  feedback = null,
  actor = "operator",
  actorType = EVENT_ACTORS.HUMAN,
  gateJobId = null,
  gateGeneration = null,
} = {}) {
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const wi = getWorkItem(wiId);
    if (!wi) return { ok: false, reason: "no_such_wi" };
    const gate = findPendingGate(wiId);
    if (!gate) return { ok: false, reason: "no_pending_gate" };
    const gateContract = getHumanGate(gate.id);
    if (gateJobId != null && Number(gateJobId) !== Number(gate.id)) {
      return { ok: false, reason: "stale_gate_job" };
    }
    if (gateGeneration != null && Number(gateGeneration) !== Number(gateContract?.generation || 1)) {
      return { ok: false, reason: "stale_gate_generation" };
    }
    const claimed = beginPlanGateResolution(gate, "reject");
    if (!claimed.ok) return { ok: false, reason: claimed.reason };
    const payload = parseJobPayload(gate);
    const gated = Array.isArray(payload?.gated_job_ids) ? payload.gated_job_ids : [];
    const rejectedArtifactIds = markRejectedArtificerArtifacts(wiId, gated, { feedback, gateJobId: gate.id });
    const promoteAlreadyRanCount = countSucceededPromoteJobs(gated);
    let canceled = 0;
    for (const targetId of gated) {
      const j = getJob(targetId);
      if (!j) continue;
      if (TERMINAL_JOB_STATUSES.includes(j.status)) continue;
      updateJobStatus(j.id, "canceled");
      canceled += 1;
    }
    // Stash the feedback on the gate payload too so `posse plan review` can
    // show it after rejection.
    try {
      updateJobPayload(gate.id, JSON.stringify({
        ...payload,
        rejection_feedback: feedback,
        rejected_at: new Date().toISOString(),
        rejected_artifact_ids: rejectedArtifactIds,
        promote_already_ran_count: promoteAlreadyRanCount,
      }));
    } catch { /* best effort */ }

    const resolution = {
      ...planGateResolutionPayload("reject", { actor, actorType, feedback }),
      canceled_count: canceled,
      rejected_artifact_ids: rejectedArtifactIds,
      promote_already_ran_count: promoteAlreadyRanCount,
    };
    setWorkItemApproval(wiId, "rejected", feedback || null);
    setJobResult(gate.id, resolution);
    completePlanGateResolution(gate, resolution);
    // A rejected gate is a completed human decision even though the job uses
    // `canceled` so hard dependencies cannot run. Because the gate contract is
    // already resolved, updateJobStatus preserves that audit state.
    if (!updateJobStatus(gate.id, "canceled")) {
      throw new Error(`plan gate #${gate.id} could not transition to canceled`);
    }
    logEvent({
      work_item_id: wiId,
      job_id: gate.id,
      event_type: EVENT_TYPES.PLAN_REJECTED,
      actor_type: actorType,
      actor_id: actor,
      message: `Plan rejected; ${canceled} downstream job(s) canceled${rejectedArtifactIds.length ? `; ${rejectedArtifactIds.length} artifact(s) marked rejected` : ""}${promoteAlreadyRanCount ? `; ${promoteAlreadyRanCount} promote job(s) had already run` : ""}`,
      event_json: JSON.stringify({
        gate_job_id: gate.id,
        canceled_count: canceled,
        feedback: feedback || null,
        rejected_artifact_ids: rejectedArtifactIds,
        promote_already_ran_count: promoteAlreadyRanCount,
      }),
    });
    return { ok: true, gateJobId: gate.id, canceledCount: canceled, rejectedArtifactIds, promoteAlreadyRanCount };
  });
}

/**
 * Spawn a fresh research→plan cycle so the planner can re-decompose with the
 * rejection feedback visible in its payload. Caller-decided — see CLI.
 */
export function respawnAfterRejection(wiId, { feedback = null, rejectedArtifactIds = [] } = {}) {
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const wi = getWorkItem(wiId);
    if (!wi) return { ok: false, reason: "no_such_wi" };
    // The rejection remains available as planner feedback, but it is no longer
    // the current approval state once a replacement plan cycle has started.
    setWorkItemApproval(wiId, "not_required", feedback || wi.plan_rejection_feedback || null);
    if (wi.research_skipped) {
      updateWorkItemResearchSkip(wiId, { skipped: false, reason: null });
    }
    const researchBudget = getResearchBudget(wi);
    const researchJob = createJob({
      work_item_id: wiId,
      job_type: "research",
      title: `Research (after plan rejection): ${(wi.title || "").slice(0, 60)}`,
      priority: wi.priority || "normal",
      ...roleExecutionForBudget("research", researchBudget),
      payload_json: JSON.stringify({
        deepthink_budget: researchBudget,
        deepthink: isResearchBudgetDeep(researchBudget),
        replan_after_rejection: true,
        previous_rejection_feedback: feedback || null,
        rejected_artifact_ids: Array.isArray(rejectedArtifactIds) ? rejectedArtifactIds : [],
      }),
    });
    // The planner that follows will see the rejection feedback via the WI row's
    // plan_rejection_feedback column (and the research payload we just built).
    logEvent({
      work_item_id: wiId,
      job_id: researchJob.id,
      event_type: EVENT_TYPES.PLAN_REPLAN_SPAWNED,
      actor_type: EVENT_ACTORS.HUMAN,
      message: `Research job spawned for replan after rejection`,
    });
    return { ok: true, researchJobId: researchJob.id };
  });
}
