import { BLOCKED_RECOVERY_GATE_KINDS } from "../../../../catalog/human-input.js";
import { APPROVAL_POLICY_FAIL_CLOSED_CODE, approvalPolicyForPayload, flowGroupForGate } from "../../../../catalog/approval-policies.js";
import { getSetting } from "../../../settings/functions/repository-settings.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../../catalog/event.js";
// lib/domains/worker/functions/helpers/human-input.js
//
// Human-input handler for interactive questions surfaced through the display.
// Manages waiting state, timeout behavior, and abort-aware answer collection.

import { ENVIRONMENT_SETUP_REVIEW_TYPE } from "../../../../catalog/tools/environment-setup.js";
import { C } from "../../../../shared/format/functions/colors.js";
import {
  HUMAN_INPUT_BEST_JUDGMENT_ANSWER,
  humanGateStateAllowsAnswer,
  humanInputChoicesForPayload,
  tryHumanGateNameForPayload,
} from "../../../../catalog/human-input.js";
import {
  getHumanGate,
  getJob,
  listJobsByWorkItem,
  logEvent,
  runInTransaction,
  setJobError,
  supersedeHumanGate,
  updateJobStatus,
} from "../../../queue/functions/index.js";
import { resolveGateReviewDiffTarget } from "../../../queue/functions/gate-review-target.js";
import { gateChoiceRecords } from "../../../queue/functions/interaction-contract.js";

export { HUMAN_INPUT_BEST_JUDGMENT_ANSWER };

const HARNESS_REVIEW_ANSWERS = Object.freeze({
  partial_work_recovery: "commit",
  blocked_recovery: "fail",
  dead_letter_recovery: "skip",
  stall_exhausted_recovery: "skip",
  assessment_review: "fail",
  assessment_evidence_missing: "fail",
  assessment_transport_recovery: "fail",
  assessment_retry_limit: "fail",
  pipeline_head_recovery: "fail",
  artifact_routing_admin: "acknowledge",
});


function normalizePromptQuestions(questions, fallback, { collapseForChoices = false } = {}) {
  const normalized = (Array.isArray(questions) ? questions : [questions])
    .map((question) => String(question || "").trim())
    .filter(Boolean);
  const resolved = normalized.length > 0 ? normalized : [fallback];
  return collapseForChoices && resolved.length > 1 ? [resolved.join("\n\n")] : resolved;
}

function isSecuritySensitivePrompt(payload = {}) {
  if (payload.review_type === ENVIRONMENT_SETUP_REVIEW_TYPE) return true;
  if (payload.subtype === "plan_approval" || payload.subtype === "push_offer") return true;
  if (payload.subtype === "one_shot_file_scope" || payload.review_type === "one_shot_file_scope") return true;
  if (payload.review_type === "file_scope_approval") return true;
  return Array.isArray(payload.file_requests)
    && payload.file_requests.length > 0
    && !BLOCKED_RECOVERY_GATE_KINDS.includes(payload.review_type);
}

export function unattendedHarnessAnswerForPayload(payload = {}, {
  autoApprove = false,
} = {}) {
  if (payload.requires_interactive_approval === true) return null;
  if (payload.subtype === "push_offer" || payload.subtype === "plan_approval") return null;
  if (payload.subtype === "one_shot_file_scope" || payload.review_type === "one_shot_file_scope") {
    return "plan";
  }

  const choices = humanInputChoicesForPayload(payload);
  if (payload.review_type === "file_scope_approval") {
    return autoApprove
      ? "approve"
      : "reject";
  }
  if (
    !BLOCKED_RECOVERY_GATE_KINDS.includes(payload.review_type)
    && Array.isArray(payload.file_requests)
    && payload.file_requests.length > 0
  ) {
    return autoApprove ? "approve" : "reject";
  }

  const preferred = HARNESS_REVIEW_ANSWERS[payload.review_type];
  if (preferred && choices.includes(preferred)) return preferred;
  // Unknown choice contracts must fail closed. Selecting the first value made
  // a newly-added ["approve", "reject"] or ["delete", "cancel"] contract
  // silently perform the unsafe action before the harness learned its policy.
  if (choices.length > 0) return null;
  if (payload.review_type && payload.review_type !== "clarification") return "fail";
  if (!isSecuritySensitivePrompt(payload)) return HUMAN_INPUT_BEST_JUDGMENT_ANSWER;
  return null;
}

// fail_closed in an unattended run stops the gated work instead of parking it
// as `ask` would: the gate contract closes, a parked original job fails with
// the policy as its error, and the event names the gate for the operator.
export function failClosedUnattendedGate(gateJob, payload = {}, { message = "" } = {}) {
  const originalId = Number(payload?.original_job_id || gateJob?.parent_job_id) || null;
  const text = String(message || `Approval policy fail_closed: gate #${gateJob?.id} requires an operator.`).slice(0, 2000);
  return runInTransaction(() => {
    supersedeHumanGate(gateJob.id, text);
    const original = originalId ? getJob(originalId) : null;
    let failedOriginalId = null;
    if (original && ["waiting_on_human", "waiting_on_review", "blocked"].includes(original.status)) {
      setJobError(original.id, text);
      if (updateJobStatus(original.id, "failed", { expectedStatuses: [original.status], force: true })) failedOriginalId = original.id;
    }
    logEvent({
      work_item_id: gateJob.work_item_id,
      job_id: gateJob.id,
      event_type: EVENT_TYPES.JOB_APPROVAL_POLICY_FAIL_CLOSED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `${text}${failedOriginalId ? ` Failed parked job #${failedOriginalId}.` : ""}`,
      event_json: JSON.stringify({ original_job_id: originalId, failed_original_job_id: failedOriginalId }),
    });
    return { failedOriginalId };
  });
}

export function resolveHumanInputPrompt(job, payload = {}) {
  const choices = humanInputChoicesForPayload(payload);
  const questions = normalizePromptQuestions(
    payload.questions,
    `Human input needed for: ${job.title}`,
    { collapseForChoices: choices.length > 0 },
  );
  const genericPrompt = payload.review_type === "clarification" || (!payload.review_type && !payload.subtype);
  const securitySensitive = payload.requires_interactive_approval === true || isSecuritySensitivePrompt(payload);
  const allowsBestJudgment = choices.length === 0
    && !securitySensitive
    && (payload.allow_best_judgment === true
      || genericPrompt
      || /^Researcher questions:/i.test(String(job.title || "")));
  return {
    questions,
    context: payload.context || "",
    promptOptions: {
      choices,
      ...(allowsBestJudgment ? {
        escapeAnswer: HUMAN_INPUT_BEST_JUDGMENT_ANSWER,
        escapeLabel: "best judgment",
      } : {}),
    },
  };
}

export function buildHumanPromptIdentity(job, payload = {}, {
  nowMs = Date.now(),
} = {}) {
  const gate = getHumanGate(job.id);
  const originalJobId = Number(
    gate?.original_job_id
    ?? payload.original_job_id
    ?? payload.plan_job_id
    ?? job.parent_job_id
  );
  const lineage = [];
  const seen = new Set();
  let cursor = Number.isInteger(originalJobId) && originalJobId > 0
    ? getJob(originalJobId)
    : null;
  while (cursor && lineage.length < 8 && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    lineage.unshift({
      job_id: cursor.id,
      job_type: cursor.job_type,
      title: String(cursor.title || "").slice(0, 100),
    });
    cursor = cursor.parent_job_id ? getJob(cursor.parent_job_id) : null;
  }
  const createdMs = Date.parse(job.created_at || "");
  return {
    work_item_id: job.work_item_id ?? null,
    original_job_id: Number.isInteger(originalJobId) && originalJobId > 0 ? originalJobId : null,
    gate_job_id: job.id,
    gate_kind: gate?.gate_kind || payload.gate_kind || payload.review_type || payload.subtype || "clarification",
    gate_generation: Number(gate?.generation || 1),
    question_generation: String(gate?.generation || 1),
    age_ms: Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : null,
    retry_chain: lineage,
  };
}

/**
 * Prompt context for an open gate, led by why its last answer was not
 * applied (noteHumanGateAnswerNotApplied) so the re-asked operator sees it.
 */
export function humanInputPromptContext(context, gate = null) {
  const unapplied = gate && humanGateStateAllowsAnswer(gate.gate_state)
    ? String(gate.resolution_error || "").trim()
    : "";
  if (!unapplied) return context;
  const status = `Status: previous answer not applied: ${unapplied}`;
  if (Array.isArray(context)) return [status, ...context];
  return context ? `${status}\n${context}` : status;
}

// The change a verdict gate judges, for the prompt's diff view. A failed
// lookup costs only that view, never the prompt.
function gateReviewDiffTarget(job, payload) {
  try {
    return resolveGateReviewDiffTarget(job, { payload });
  } catch {
    return null;
  }
}

const MAX_AUTOMATIC_GATE_ANSWERS = 2;

// Earlier gates of the same kind for the same original job that a standing
// policy answered; for a gate that belongs to the work item rather than a job
// (work-item failure and cross-WI upstream dispositions, merge failure
// recovery), earlier ones on the same work item. Questions (clarifications)
// are not repairs and never count.
function automaticAnswersForOriginal(job, payload, gate) {
  if (flowGroupForGate(gate) !== "failure_recovery") return 0;
  const originalId = Number(payload?.original_job_id);
  const perJob = Number.isSafeInteger(originalId) && originalId > 0;
  let count = 0;
  for (const other of listJobsByWorkItem(job.work_item_id)) {
    if (other.id === job.id || other.job_type !== "human_input" || other.status !== "succeeded") continue;
    let otherPayload;
    try { otherPayload = JSON.parse(other.payload_json || "{}"); } catch { continue; }
    if ((perJob && Number(otherPayload.original_job_id) !== originalId) || tryHumanGateNameForPayload(otherPayload) !== gate) continue;
    let result;
    try { result = JSON.parse(other.result_json || "{}"); } catch { result = {}; }
    if (result?.unattended === true || result?.source === "approval_policy") count += 1;
  }
  return count;
}

export async function runHumanInputHandler(worker, job, abortSignal = null, { leaseToken = null } = {}) {
  const payload = worker.parsePayload(job);
  const { questions, context: payloadContext, promptOptions } = resolveHumanInputPrompt(job, payload);
  const context = humanInputPromptContext(payloadContext, getHumanGate(job.id));
  const promptIdentity = buildHumanPromptIdentity(job, payload);
  promptOptions.promptIdentity = promptIdentity;

  const policy = worker.display?.hasOperatorAnswer ? {} : approvalPolicyForPayload(payload, { getSetting, scopeMode: worker.scopeMode,
    autoApprove: worker.autoApprove, autoApprovePlan: process.argv.includes("--auto-approve-plan") });
  // An automatic repair that keeps landing on the same gate is not repairing
  // anything: after two automatic answers for one job (or one work item, for
  // its own gates), the operator decides.
  if (policy.answer && policy.source === "approval_policy" && automaticAnswersForOriginal(job, payload, policy.gate) >= MAX_AUTOMATIC_GATE_ANSWERS) {
    worker.emit(job.id, `${C.yellow}[human] ${policy.gate} was already answered automatically ${MAX_AUTOMATIC_GATE_ANSWERS} times for this ${Number(payload?.original_job_id) > 0 ? "job" : "work item"}; asking instead${C.reset}`);
    policy.answer = null;
  }
  // Best judgement answers only a question that offers that escape to an
  // operator; a security-sensitive prompt still waits for one.
  if (policy.answer === HUMAN_INPUT_BEST_JUDGMENT_ANSWER && promptOptions.escapeAnswer !== HUMAN_INPUT_BEST_JUDGMENT_ANSWER) policy.answer = null;
  if (policy.answer) {
    worker.emit(job.id, `${C.cyan}[human] ${policy.gate} resolved with "${policy.answer}" (${policy.source})${C.reset}`);
    return JSON.stringify({ questions, answers: questions.map((question) => ({ question, answer: policy.answer })),
      prompt_identity: promptIdentity, unattended: true, source: policy.source });
  }
  if (worker.nonInteractive && policy.policy === "fail_closed") {
    const error = new Error(`Approval policy fail_closed: ${policy.gate} requires an operator in this unattended run.`);
    error.code = APPROVAL_POLICY_FAIL_CLOSED_CODE;
    throw error;
  }

  if (worker.display && worker.display.askQuestions) {
    // The worker still holds the lease here: pass its token or the guarded
    // UPDATE (lease_token IS NULL) silently no-ops and the job stays
    // "running" for the whole prompt — invisible to and unclaimable by the
    // bridge, and missed by every waiting_on_human sweep.
    updateJobStatus(job.id, "waiting_on_human", { leaseToken });
    // The typed question generation is the durable human-gate generation. It
    // remains stable across lease renewal/recovery, unlike bridge_change_seq.
    promptIdentity.question_generation = String(getHumanGate(job.id)?.generation || 1);
    promptOptions.ownerLeaseToken = leaseToken;
    if (promptOptions.choices.length) promptOptions.choiceDetails = gateChoiceRecords(tryHumanGateNameForPayload(payload), payload);
    promptOptions.reviewDiff = gateReviewDiffTarget(job, payload);
    const DISPLAY_TIMEOUT_MS = 3600 * 1000;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Human input timed out after ${DISPLAY_TIMEOUT_MS / 1000}s - no response from display`)), DISPLAY_TIMEOUT_MS);
    });
    const aborted = worker._abortPromise(job.id, abortSignal);
    try {
      const answers = await Promise.race([
        worker.display.askQuestions(job.id, questions, context, job.work_item_id, promptOptions),
        timeout,
        ...(aborted ? [aborted] : []),
      ]);
      return JSON.stringify({ questions, answers, prompt_identity: promptIdentity, unattended: false });
    } catch (err) {
      // Withdraw the queued TUI prompt: leaving it would let the user
      // "answer" a gate that was already parked, silently dropping the
      // answer into the settled race.
      try { worker.display.cancelQuestionsForJob?.(job.id); } catch { /* display hygiene only */ }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  updateJobStatus(job.id, "waiting_on_human", { leaseToken });
  worker.emit(job.id, `${C.yellow}[human] Needs input: ${questions[0]}${C.reset}`);
  return null;
}
