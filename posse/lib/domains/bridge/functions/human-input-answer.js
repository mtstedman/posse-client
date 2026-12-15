import crypto from "node:crypto";

import { Worker } from "../../worker/classes/Worker.js";
import { JobLease } from "../../worker/classes/JobLease.js";
import { runHumanInputJob } from "../../worker/functions/execution/human-input-job.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { getHumanGate, getJob, getLatestAttempt, supersedeLegacyHumanGate, isMergeFailureRecoveryPayload, mergeVerificationReviewGateState } from "../../queue/functions/index.js";
import { now } from "../../queue/functions/common.js";
import { jobHasLiveLeaseAt } from "../../queue/functions/lease-state.js";
import {
  answerWorkItemQuestionChoice,
  answerWorkItemQuestionText,
} from "../../queue/functions/interaction-contract.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { bridgeGateStatusAllowsAnswer } from "./gate-contract.js";
import { isReviewGateJob } from "./review-decision.js";
import {
  exactHumanInputChoiceFromAnswer,
  humanInputChoiceFromAnswer,
  humanInputChoicesForPayload,
  tryHumanGateNameForPayload,
} from "../../../catalog/human-input.js";

const DEFAULT_BRIDGE_LEASE_SECONDS = 300;

function normalizeAnswers(questions, args = {}) {
  if (Array.isArray(args.answers)) return args.answers;
  if (args.answers && typeof args.answers === "object") {
    return questions.map((question, index) => ({
      question,
      answer: String(args.answers[question] ?? args.answers[index] ?? args.answers[String(index)] ?? ""),
    }));
  }
  const answer = String(args.answer ?? args.response ?? "").trim();
  const metadata = args.answer_metadata && typeof args.answer_metadata === "object" && !Array.isArray(args.answer_metadata)
    ? args.answer_metadata
    : null;
  return questions.map((question) => ({
    question,
    answer,
    ...(metadata ? { metadata } : {}),
  }));
}

function bridgeLeaseSeconds(seconds = DEFAULT_BRIDGE_LEASE_SECONDS) {
  return Math.max(1, Number(seconds) || DEFAULT_BRIDGE_LEASE_SECONDS);
}

function leaseExpiry(seconds = DEFAULT_BRIDGE_LEASE_SECONDS) {
  return new Date(Date.now() + bridgeLeaseSeconds(seconds) * 1000).toISOString();
}

function answerText(answer) {
  if (typeof answer === "string") return answer.trim();
  return String(answer?.answer ?? "").trim();
}

function latestAnswerText(answers = []) {
  for (let index = answers.length - 1; index >= 0; index--) {
    const text = answerText(answers[index]);
    if (text && text.toLowerCase() !== "(skipped)") return text;
  }
  return "";
}

/**
 * Undo a bridge claim that never reached a settled outcome. Guarded on our
 * own token and the still-parked status so the normal resolution paths
 * (which release the lease themselves with a terminal status) are never
 * clobbered. Without this, a throw between claim and resolution leaves the
 * gate lease held for the full 300s and every retry acks job_not_claimable.
 */
function releaseBridgeClaim(jobId, leaseToken) {
  try {
    getDb().prepare(`
      UPDATE jobs
      SET lease_owner = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = ?,
          state_version = state_version + 1
      WHERE id = ?
        AND lease_token = ?
        AND status = 'waiting_on_human'
    `).run(now(), jobId, leaseToken);
  } catch {
    // Best-effort: the lease self-expires in 300s either way.
  }
}

function claimHumanInputJob(jobId, status, { leaseSeconds = DEFAULT_BRIDGE_LEASE_SECONDS } = {}) {
  const db = getDb();
  const leaseToken = crypto.randomUUID();
  const owner = `bridge:${process.pid}`;
  const ts = now();
  const expires = leaseExpiry(leaseSeconds);
  const result = db.prepare(`
    UPDATE jobs
    SET status = 'waiting_on_human',
        lease_owner = ?,
        lease_token = ?,
        lease_expires_at = ?,
        updated_at = ?,
        state_version = state_version + 1
    WHERE id = ?
      AND job_type = 'human_input'
      AND status = ?
      AND (
        lease_token IS NULL
        OR lease_expires_at IS NULL
        OR julianday(lease_expires_at) IS NULL
        OR julianday(lease_expires_at) < julianday(?)
      )
      AND EXISTS (
        SELECT 1 FROM human_gates hg
        WHERE hg.gate_job_id = jobs.id AND hg.gate_state = 'open'
      )
  `).run(owner, leaseToken, expires, ts, jobId, status, ts);
  if (result.changes === 0) return null;
  return { leaseToken, job: getJob(jobId) };
}

// A timed-out clarification can be reissued while its answer is in flight.
// Transfer only an exactly equivalent question for the same owner. Authority
// gates (scope, review, publication) always require their own current answer.
function equivalentClarificationReplacement(current, contract, payload) {
  if (contract.gate_kind !== "clarification" || humanInputChoicesForPayload(payload).length
    || !/timed out|timeout/i.test(String(contract.resolution_error || ""))) return null;
  const stable = value => JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
  const expected = stable(payload);
  const candidates = getDb().prepare(`
    SELECT j.* FROM jobs j JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.work_item_id = ? AND j.id != ? AND hg.gate_kind = ?
      AND hg.original_job_id IS ? AND hg.gate_state = 'open'
      AND j.status IN ('queued', 'waiting_on_human', 'leased', 'running')
  `).all(current.work_item_id, current.id, contract.gate_kind, contract.original_job_id ?? null)
    .filter(row => row.parent_job_id === current.parent_job_id && stable(parseJobPayload(row)) === expected);
  return candidates.length === 1 ? candidates[0] : null;
}

export async function answerHumanInput(jobId, args = {}, {
  projectDir = process.cwd(),
  allowReviewGateAnswer = false,
  allowChoiceFeedback = false,
  runJob = runHumanInputJob,
} = {}) {
  const id = Number(jobId ?? args.job_id ?? args.jobId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, reason: "invalid_job_id" };

  const current = getJob(id);
  if (!current) return { ok: false, reason: "no_such_job" };
  if (current.job_type !== "human_input") return { ok: false, reason: "not_human_input" };

  const payload = parseJobPayload(current);
  const contract = getHumanGate(id);
  if (contract?.gate_state === "resolved") {
    return {
      ok: false,
      reason: "gate_already_resolved",
      job_id: id,
      status: current.status,
      gate_state: contract.gate_state,
      work_item_id: current.work_item_id,
    };
  }
  if (contract?.gate_state === "superseded") {
    if (args.gate_generation != null && Number(args.gate_generation) !== Number(contract.generation || 1)) {
      return { ok: false, reason: "stale_gate_generation" };
    }
    const replacement = equivalentClarificationReplacement(current, contract, payload);
    if (replacement) {
      const nextContract = getHumanGate(replacement.id);
      const result = await answerHumanInput(replacement.id, {
        ...args, gate_generation: nextContract.generation,
        answer_metadata: { ...args.answer_metadata, superseded_gate_job_id: id },
      }, { projectDir, allowReviewGateAnswer, allowChoiceFeedback, runJob });
      return { ...result, redirected_from_job_id: id, replacement_job_id: replacement.id };
    }
    return {
      ok: false,
      reason: "gate_no_longer_applicable",
      job_id: id,
      status: current.status,
      gate_state: contract.gate_state,
      work_item_id: current.work_item_id,
    };
  }
  if (
    args.gate_generation != null
    && Number(args.gate_generation) !== Number(contract?.generation || 1)
  ) {
    return { ok: false, reason: "stale_gate_generation" };
  }
  if (
    args.original_job_id != null
    && Number(args.original_job_id) !== Number(contract?.original_job_id)
  ) {
    return { ok: false, reason: "original_job_mismatch" };
  }
  // A legacy row the identity migration left non-canonical has no answer
  // contract; `posse gate answer <id> supersede` is its only resolution.
  if (!tryHumanGateNameForPayload(payload)) {
    if (args.response === "supersede") {
      return supersedeLegacyHumanGate(id)
        ? { ok: true, job_id: id, work_item_id: current.work_item_id, status: "canceled" }
        : { ok: false, job_id: id, reason: "gate_not_supersedable" };
    }
    return {
      ok: false,
      reason: "legacy_gate_requires_supersede",
      job_id: id,
      work_item_id: current.work_item_id,
      message: `Gate #${id} is a legacy gate with no answer contract; clear it with: posse gate answer ${id} supersede`,
    };
  }
  if (payload?.subtype === "plan_approval") {
    return { ok: false, reason: "use_plan_approve_or_reject" };
  }
  if (payload?.subtype === "push_offer") {
    return { ok: false, reason: "use_git_push" };
  }
  const choices = humanInputChoicesForPayload(payload);
  if (!allowReviewGateAnswer && isReviewGateJob(current, payload) && choices.length === 0) {
    return { ok: false, reason: "use_review_approve_or_reject" };
  }
  const questions = Array.isArray(payload?.questions) && payload.questions.length > 0
    ? payload.questions
    : [`Human input needed for: ${current.title}`];
  let answers = normalizeAnswers(questions, args);
  if (answers.length === 0 || answers.every((answer) => String(answer?.answer ?? answer ?? "").trim() === "")) {
    return { ok: false, reason: "empty_answer" };
  }
  // A caller that already resolved the action (the CLI's validated command)
  // names it in answer_metadata.selected_action. It is honored only when the
  // gate offers it and the answer text does not name a different choice;
  // metadata never widens what the text alone could select.
  const typedChoice = String(args.answer_metadata?.selected_action ?? "").trim() || null;
  if (typedChoice && choices.length > 0) {
    const exactText = exactHumanInputChoiceFromAnswer(latestAnswerText(answers), choices);
    if (!choices.includes(typedChoice) || (exactText && exactText !== typedChoice)) {
      return {
        ok: false,
        reason: "invalid_choice",
        choices,
        message: `Selected action must be one of: ${choices.join(", ")}`,
      };
    }
  }
  const selectedChoice = typedChoice && choices.includes(typedChoice)
    ? typedChoice
    : allowChoiceFeedback
      ? humanInputChoiceFromAnswer(latestAnswerText(answers), choices)
      : exactHumanInputChoiceFromAnswer(latestAnswerText(answers), choices);
  if (choices.length > 0 && !selectedChoice) {
    return {
      ok: false,
      reason: "invalid_choice",
      choices,
      message: `Answer must select one of: ${choices.join(", ")}`,
    };
  }
  if (selectedChoice) {
    // Normalized once here: the worker's resolver takes the selection as typed.
    answers = answers.map((answer, index) => (typeof answer === "string"
      ? { question: questions[index] ?? questions[0], answer, metadata: { selected_action: selectedChoice } }
      : { ...answer, metadata: { ...(answer?.metadata || {}), selected_action: selectedChoice } }));
  }

  const claim = bridgeGateStatusAllowsAnswer(current.status, payload)
    ? claimHumanInputJob(id, current.status, { leaseSeconds: args.lease_seconds })
    : null;
  if (!claim) {
    const fresh = getJob(id);
    const freshContract = getHumanGate(id);
    if (fresh?.status === "waiting_on_human" && jobHasLiveLeaseAt(fresh, now())) {
      const generation = String(freshContract?.generation || 1);
      const target = {
        work_item_id: String(fresh.work_item_id || current.work_item_id),
        job_id: String(id),
        question_id: `gate:${id}:0`,
        question_generation: generation,
        source: args.source || "terminal",
        author: args.author || "operator",
      };
      let actionId;
      let reserved;
      if (choices.length === 0) {
        // A choice-less gate (a clarification) takes the text itself, reserved
        // for the owning run's prompt like a choice.
        const text = latestAnswerText(answers);
        actionId = String(args.action_id || `gate-answer:${crypto.createHash("sha256")
          .update(`${id}:${generation}:text:${text}`)
          .digest("hex")}`);
        reserved = answerWorkItemQuestionText({ ...target, action_id: actionId, answer_text: text });
      } else {
        const choiceId = selectedChoice || latestAnswerText(answers);
        actionId = String(args.action_id || `gate-answer:${crypto.createHash("sha256")
          .update(`${id}:${generation}:${choiceId}`)
          .digest("hex")}`);
        reserved = await answerWorkItemQuestionChoice({ ...target, action_id: actionId, choice_id: choiceId }, {
          // The live-owner branch returns before executing this callback. If the
          // lease disappears during validation, fail closed instead of claiming
          // or resolving from the secondary process.
          executeTransition: async () => ({ ok: false, reason: "owner_lease_changed" }),
        });
      }
      if (reserved.outcome === "pending" || reserved.outcome === "accepted") {
        return {
          ok: true,
          pending: reserved.outcome === "pending",
          reason: reserved.safe_reason || null,
          message: reserved.outcome === "pending"
            ? "Answer reserved for the active run; the owning worker will apply it."
            : "The owning run already applied this answer.",
          retryable: reserved.retryable === true,
          action_id: actionId,
          job_id: id,
          status: fresh.status,
          gate_state: freshContract?.gate_state || "unknown",
          work_item_id: fresh.work_item_id || current.work_item_id,
        };
      }
      return {
        ok: false,
        reason: reserved.safe_reason || reserved.outcome || "answer_reservation_failed",
        message: "The active run could not reserve this answer.",
        retryable: reserved.outcome === "stale_generation",
        job_id: id,
        status: fresh.status,
        gate_state: freshContract?.gate_state || "unknown",
        work_item_id: fresh.work_item_id || current.work_item_id,
      };
    }
    return {
      ok: false,
      reason: "job_not_claimable",
      job_id: id,
      status: fresh?.status || "unknown",
      gate_state: freshContract?.gate_state || "unknown",
      work_item_id: fresh?.work_item_id || current.work_item_id,
    };
  }

  const display = {
    hasOperatorAnswer: true,
    askQuestions: async () => answers,
    workerLine: () => {},
    addEvent: () => {},
    requestRender: () => {},
    setRunPhase: () => {},
  };
  let claimLease = null;
  try {
    const worker = new Worker({
      projectDir,
      display,
      silent: true,
      autoApprove: false,
    });
    // Renew the claim while the answer applies: a merge recovery answer can
    // merge for longer than the claim lasts, and the scheduler reopens a
    // resolving gate whose lease has expired, mid-merge.
    claimLease = new JobLease({
      worker,
      job: claim.job,
      leaseToken: claim.leaseToken,
      leaseSec: bridgeLeaseSeconds(args.lease_seconds),
    }).start();
    await runJob(worker, claim.job, { leaseToken: claim.leaseToken });
  } catch (err) {
    releaseBridgeClaim(id, claim.leaseToken);
    throw err;
  } finally {
    claimLease?.stop();
  }

  const fresh = getJob(id);
  const freshContract = getHumanGate(id);
  const resolved = fresh?.status === "succeeded" && freshContract?.gate_state === "resolved";
  if (!resolved) {
    // If the job is still parked with our claim (attempt refused, answer not
    // applied), free the lease so the operator's retry isn't locked out for
    // the remaining lease window.
    releaseBridgeClaim(id, claim.leaseToken);
    const status = fresh?.status || "unknown";
    const reason = status === "canceled"
      ? "gate_no_longer_applicable"
      : status === "failed" || status === "dead_letter"
        ? "resolution_failed"
        : "answer_not_applied";
    // A gate that kept itself open records why on its last attempt: an
    // interrupted one (e.g. a recovery gate refusing "accept" for an
    // execution failure) or a failed one whose action could not be applied
    // (e.g. a scope approval refused by another job's write lock).
    const latestAttempt = reason === "answer_not_applied" ? getLatestAttempt(id) : null;
    const message = ["interrupted", "failed"].includes(latestAttempt?.status) && latestAttempt.error_text
      ? String(latestAttempt.error_text).slice(0, 1000)
      : null;
    return {
      ok: false,
      reason,
      ...(message ? { message } : {}),
      job_id: id,
      status,
      gate_state: freshContract?.gate_state || "unknown",
      work_item_id: fresh?.work_item_id || current.work_item_id,
    };
  }
  const nextReview = isMergeFailureRecoveryPayload(payload)
    ? mergeVerificationReviewGateState(current.work_item_id)
    : null;
  return {
    ok: true,
    job_id: id,
    status: fresh?.status || "unknown",
    work_item_id: fresh?.work_item_id || current.work_item_id,
    ...(nextReview?.open ? { next_gate_job_id: nextReview.gate_job_id } : {}),
  };
}
