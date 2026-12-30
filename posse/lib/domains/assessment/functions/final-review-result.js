// The final review's result and its durable record, and the handoff gate that
// reads that record. The record is the only state the gate trusts: it is read
// by the owner and by the MCP child process alike.

import { getAgentHandoffRecord } from "../../handoff/functions/agent-handoff-records.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { getToolMetadataRegistry } from "../../../shared/tools/functions/tool-suites.js";
import { getToolCatalogEntry } from "../../integrations/functions/deterministic-mcp/tool-descriptors.js";
import { normalizeFailureFingerprintText } from "../../worker/functions/helpers/test-failure-evidence.js";
import { getAgentCallById } from "../../queue/functions/agent-calls.js";
import { AGENT_CALL_CHILD_KINDS } from "../../../catalog/agent-call.js";
import {
  FINAL_REVIEW_MAX_UNRESOLVED_ROUNDS,
  FINAL_REVIEW_MAX_FINDINGS,
  FINAL_REVIEW_MAX_INFRASTRUCTURE_ROUNDS,
  FINAL_REVIEW_MAX_UNCHANGED_DETERMINISTIC_ROUNDS,
  FINAL_REVIEW_OBSERVATIONS,
  FINAL_REVIEW_OUTCOMES,
  FINAL_REVIEW_REVIEW_MODES,
  FINAL_REVIEW_UNCHARGED_REVIEW_MODES,
  FINAL_REVIEW_VERDICTS,
} from "../../../catalog/final-review.js";

const FINDING_LOCATOR_MAX = 8;
const HASH_REF_PATTERN = /^#[0-9A-Za-z]{4,12}$/;

function locatorList(values, accept) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || "").trim())
    .filter((value) => value && accept(value)))]
    .slice(0, FINDING_LOCATOR_MAX);
}

function reportedFinding(finding) {
  const criterion = String(finding?.criterion || "").trim();
  if (!criterion) return null;
  const refs = locatorList(finding.refs, (value) => HASH_REF_PATTERN.test(value));
  const paths = locatorList(finding.paths, (value) => value.length <= 500);
  const symbols = locatorList(finding.symbols, (value) => value.length <= 200);
  return {
    severity: "high",
    criterion: criterion.slice(0, 1000),
    ...(refs.length > 0 ? { refs } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(symbols.length > 0 ? { symbols } : {}),
  };
}

/**
 * Map the reviewer's final_review report to the developer's tool result, or
 * an { error } the reviewer can correct in its next call. Findings keep the
 * hash refs, paths and symbols that locate them, so the developer goes
 * straight to the defect.
 */
export function finalReviewResultFromReport(report = {}) {
  const verdict = String(report?.verdict || "").trim().toLowerCase();
  if (!FINAL_REVIEW_VERDICTS.includes(verdict)) {
    return { error: `Report a verdict: one of ${FINAL_REVIEW_VERDICTS.join(", ")}.` };
  }
  const findings = (Array.isArray(report?.findings) ? report.findings : [])
    .map(reportedFinding)
    .filter(Boolean)
    .slice(0, FINAL_REVIEW_MAX_FINDINGS);
  if (verdict === "pass") {
    return { outcome: FINAL_REVIEW_OUTCOMES.PASS, findings: [], summary: "The change meets the task contract." };
  }
  if (verdict === "fail") {
    if (findings.length === 0) return { error: "A fail verdict needs findings: name each defect and the criterion it misses." };
    return { outcome: FINAL_REVIEW_OUTCOMES.FINDINGS, findings };
  }
  // A blocked verdict is the reviewer's own decision to stop the loop, so it
  // must say what blocks the work; the operator's gate shows that text.
  if (verdict === "blocked" && findings.length === 0) {
    return { error: "A blocked verdict needs the blocker: name it in findings[].criterion." };
  }
  return {
    outcome: FINAL_REVIEW_OUTCOMES.BLOCKED,
    findings,
    reviewer_blocked: true,
    ...(verdict === "blocked" ? { reviewer_verdict: "blocked" } : {}),
    reason: findings.map((finding) => finding.criterion).join("\n") || "the reviewer could not judge the task contract",
  };
}

function claimEvidence(claim) {
  if (!claim || typeof claim !== "object") return null;
  const detail = Array.isArray(claim) ? claim[1] || {} : claim;
  const evidence = [detail.evidence, detail.proof, detail.support].flatMap((lane) => Array.isArray(lane) ? lane : lane ? [lane] : []);
  const rendered = evidence.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).filter(Boolean);
  // The handoff contract already bounds evidence size. Cutting serialized
  // selectors here can remove their ref or line range and leave invalid JSON.
  return rendered.length > 0 ? rendered.join("; ") : null;
}

/**
 * Map the reviewer's assessor verdict to the tool result. pass passes; fail
 * lists one finding per reason; anything else (needs_review, needs_replan, no
 * verdict) is blocked: the review could not judge the work, which never holds
 * the handoff.
 */
export function finalReviewResultFromVerdict(verdict, { claims = [] } = {}) {
  const decision = String(verdict?.verdict || "").trim().toLowerCase();
  const reasons = (Array.isArray(verdict?.reasons) ? verdict.reasons : [])
    .map((reason) => String(reason || "").trim())
    .filter(Boolean);
  if (decision === "pass") {
    return { outcome: FINAL_REVIEW_OUTCOMES.PASS, findings: [], summary: reasons[0] || "The change meets the task contract." };
  }
  if (decision === "fail" && reasons.length > 0) {
    return {
      outcome: FINAL_REVIEW_OUTCOMES.FINDINGS,
      repair: (verdict.spawn_jobs || []).map((spec) => spec.payload?.instructions).filter(Boolean).join("\n"),
      findings: reasons.slice(0, FINAL_REVIEW_MAX_FINDINGS).map((reason, index) => ({
        severity: "high",
        criterion: reason.slice(0, 1000),
        evidence: claimEvidence(claims[index]),
        suggested_verification: null,
      })),
    };
  }
  return {
    outcome: FINAL_REVIEW_OUTCOMES.BLOCKED,
    findings: reasons.map((criterion) => ({ criterion })),
    reviewer_blocked: true,
    reason: reasons.join("\n") || `the reviewer returned ${decision || "no verdict"}`,
  };
}

function parseDetail(row) {
  try {
    const detail = JSON.parse(String(row?.detail_json || "{}"));
    return detail && typeof detail === "object" ? detail : {};
  } catch {
    return {};
  }
}

let mutatingObservationTypes = null;
function mutatingToolObservationTypes() {
  if (!mutatingObservationTypes) {
    mutatingObservationTypes = [...new Set(getToolMetadataRegistry().all()
      .filter((entry) => entry.suite === "tools" && entry.mutatesWorktree)
      .map((entry) => getToolCatalogEntry(entry.name)?.observation?.type)
      .filter(Boolean))];
  }
  return mutatingObservationTypes;
}

/** Final review results recorded for one implementation attempt, oldest first. */
export function finalReviewResultsForAttempt({ jobId, attemptId, db = getDb() }) {
  if (!jobId || !attemptId) return [];
  return db.prepare(`
    SELECT observation_id AS id, detail_json
    FROM final_review_records
    WHERE job_id = ? AND attempt_id = ? AND observation_type = ?
    ORDER BY id ASC
  `).all(jobId, attemptId, FINAL_REVIEW_OBSERVATIONS.RESULT)
    .map((row) => ({ id: Number(row.id), ...parseDetail(row) }));
}

/** A passing review ends its developer and the reviewer that reported it. */
export function finalReviewPassedForCall(agentCallId) {
  return finalReviewTerminalForCall(agentCallId, false);
}

export function finalReviewCompletedForCall(agentCallId) {
  return finalReviewTerminalForCall(agentCallId, true);
}

function finalReviewTerminalForCall(agentCallId, includeBlocked) {
  if (!agentCallId) return false;
  const call = getAgentCallById(agentCallId);
  if (!call) return false;
  const reviewer = call.child_kind === AGENT_CALL_CHILD_KINDS.FINAL_REVIEW;
  if (reviewer && includeBlocked) {
    const receipt = getAgentHandoffRecord(call.id);
    if (receipt?.packet?.outcome === "fail" && ["staged", "committed"].includes(receipt.status)) return true;
  }
  const parentId = reviewer ? call.parent_agent_call_id : call.id;
  return finalReviewResultsForAttempt({ jobId: call.job_id, attemptId: call.attempt_id })
    .some((result) => result.agent_call_id === parentId
      && (result.outcome === FINAL_REVIEW_OUTCOMES.PASS
        || (includeBlocked && result.outcome === FINAL_REVIEW_OUTCOMES.BLOCKED
          && (result.developer_blocked === true || result.verification_blocked === true)))
      && (!reviewer || result.reviewer_agent_call_id === call.id));
}

/** The results that spent one of the attempt's reviews: a reviewer's verdict. */
export function semanticFinalReviewResults(results = []) {
  return results.filter((result) => !FINAL_REVIEW_UNCHARGED_REVIEW_MODES.includes(result.review_mode));
}

// Match the no-progress policy by criterion and path, without emitting the
// review body. This count describes repeats within the same attempt.
export function repeatedFindingCount(prior, findings) {
  const identity = finding => JSON.stringify([normalizeFailureFingerprintText(finding.criterion), [...(finding.paths || [])].sort()]);
  const seen = new Set(prior.flatMap(review => (review.findings || []).map(identity)));
  return (findings || []).filter(finding => seen.has(identity(finding))).length;
}

/** Remaining no-progress rounds, not a cap on productive revisions. */
export function finalReviewReviewsRemaining(results = []) {
  const reviews = semanticFinalReviewResults(results);
  const last = reviews.at(-1);
  if (!last) return FINAL_REVIEW_MAX_UNRESOLVED_ROUNDS;
  const signature = (review) => JSON.stringify((review.findings || []).map((finding) => ({
    criterion: normalizeFailureFingerprintText(finding.criterion),
    paths: [...(finding.paths || [])].sort(),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  const latest = signature(last);
  let repeated = 1;
  if (last.outcome === FINAL_REVIEW_OUTCOMES.FINDINGS) {
    for (let index = reviews.length - 2; index >= 0; index--) {
      if (reviews[index].outcome !== FINAL_REVIEW_OUTCOMES.FINDINGS || signature(reviews[index]) !== latest) break;
      repeated++;
    }
  }
  return Math.max(0, FINAL_REVIEW_MAX_UNRESOLVED_ROUNDS - repeated);
}

/** Rounds that obtained no reviewer verdict, which the handoff may still wait on. */
export function finalReviewInfrastructureRounds(results = []) {
  return results.filter((result) => result.review_mode === FINAL_REVIEW_REVIEW_MODES.INFRASTRUCTURE).length;
}

export function finalReviewInfrastructureRetriesLeft(results = []) {
  const latest = results.at(-1);
  if (latest?.review_mode === FINAL_REVIEW_REVIEW_MODES.INFRASTRUCTURE && latest.provider_unavailable_for_run) return 0;
  return Math.max(0, FINAL_REVIEW_MAX_INFRASTRUCTURE_ROUNDS - finalReviewInfrastructureRounds(results));
}

/**
 * Bound repeated deterministic failures without charging a semantic review.
 * With `reviewIdentity` (the runtime's short-circuit), the rounds must be on
 * that same unchanged candidate. Without it (the handoff hold), the same
 * deterministic fingerprint over the last rounds is enough, so edits that
 * never fix the failure cannot hold the handoff indefinitely.
 */
export function repeatedDeterministicReview(results = [], reviewIdentity = null) {
  const recent = results.slice(-FINAL_REVIEW_MAX_UNCHANGED_DETERMINISTIC_ROUNDS);
  if (recent.length < FINAL_REVIEW_MAX_UNCHANGED_DETERMINISTIC_ROUNDS) return null;
  const signature = (result) => JSON.stringify({
    review_identity: reviewIdentity ? result.review_identity : null,
    findings: (result.findings || []).map((finding) => ({
      criterion: normalizeFailureFingerprintText(finding.criterion), paths: finding.paths || [],
    })),
    // Only the actionable findings identify this failure. Successful suites,
    // runner timing and unrelated diagnostics cannot reset the retry guard.
  });
  const last = recent.at(-1);
  if (!last.review_identity || (reviewIdentity && last.review_identity !== reviewIdentity)
    || recent.some((result) => result.review_mode !== FINAL_REVIEW_REVIEW_MODES.DETERMINISTIC
      || result.outcome !== FINAL_REVIEW_OUTCOMES.FINDINGS
      || signature(result) !== signature(last))) return null;
  return last;
}

export function finalReviewIssuedTo({ jobId, agentCallId, db = getDb() }) {
  if (!jobId || !agentCallId) return false;
  return db.prepare(`
    SELECT detail_json FROM final_review_records WHERE job_id = ? AND observation_type = ?
  `).all(jobId, FINAL_REVIEW_OBSERVATIONS.ISSUED)
    .some((row) => Number(parseDetail(row).agent_call_id) === Number(agentCallId));
}

function editedSince({ jobId, agentCallId, afterObservationId, db }) {
  const types = mutatingToolObservationTypes();
  if (types.length === 0) return false;
  return db.prepare(`
    SELECT detail_json
    FROM job_observations
    WHERE job_id = ? AND id > ? AND observation_type IN (${types.map(() => "?").join(",")})
  `).all(jobId, afterObservationId, ...types).some((row) => {
    const detail = parseDetail(row);
    return Number(detail.agent_call_id) === Number(agentCallId) && detail.ok !== false;
  });
}

/**
 * Why a COMPLETE handoff must wait for the final review, or null when it may
 * proceed: the call was not issued the tool, the latest review passed and the
 * change was not edited since, the latest review could not run and its
 * bounded retries are spent, the reviewer could not judge the work, or the
 * same unresolved findings reach the no-progress limit. Only the latest review decides.
 */
export function finalReviewHandoffHold({ jobId, attemptId, agentCallId, db = getDb() }) {
  if (!finalReviewIssuedTo({ jobId, agentCallId, db })) return null;
  const results = finalReviewResultsForAttempt({ jobId, attemptId, db });
  const latest = results.at(-1);
  if (!latest) {
    return "Call tools_final_review before a COMPLETE handoff: it runs the task's declared tests and an independent review of the change.";
  }
  if (latest.review_mode === FINAL_REVIEW_REVIEW_MODES.INFRASTRUCTURE) {
    // No reviewer verdict was obtained. Once the retries are spent, the
    // ordinary assessment verifies the change after handoff.
    return finalReviewInfrastructureRetriesLeft(results) > 0
      ? "The last final review could not run; call tools_final_review again before the COMPLETE handoff."
      : null;
  }
  if (latest.outcome === FINAL_REVIEW_OUTCOMES.BLOCKED) return null;
  if (finalReviewReviewsRemaining(results) === 0) return null;
  if (repeatedDeterministicReview(results)) return null;
  if (latest.review_mode === FINAL_REVIEW_REVIEW_MODES.UNCHANGED) {
    return editedSince({ jobId, agentCallId, afterObservationId: latest.id, db })
      ? "The change was edited after unchanged findings were returned; call tools_final_review again before the COMPLETE handoff."
      : null;
  }
  if (latest.outcome === FINAL_REVIEW_OUTCOMES.PASS) {
    if (!editedSince({ jobId, agentCallId, afterObservationId: latest.id, db })) return null;
    return "The change was edited after its final review passed; call tools_final_review again before the COMPLETE handoff.";
  }
  return "The last final review returned findings; fix them and call tools_final_review again before the COMPLETE handoff.";
}
