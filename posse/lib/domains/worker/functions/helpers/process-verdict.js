import {
  getJob,
  runInTransaction,
  setAssessorVerdict,
  setJobError,
  logEvent,
  updateJobPayload,
  updateJobStatus,
} from "../../../queue/functions/index.js";
import { testCoverageSummary } from "../../../verification/functions/test-coverage-summary.js";
import { parseJobPayload } from "../../../queue/functions/payload.js";
import {
  normalizeAssessorConfidence,
  prepareVerdictForDispatch,
} from "./verdict-shared.js";
import { handle as handleBlocked } from "./verdicts/blocked.js";
import { acceptPartialImageDeliverable, handle as handleFail } from "./verdicts/fail.js";
import {
  handle as handleNeedsReview,
  handleParseError,
  handleUnknownVerdict,
} from "./verdicts/needs_review.js";
import { handle as handleNeedsReplan } from "./verdicts/needs_replan.js";
import { handle as handlePass } from "./verdicts/pass.js";
import { spawnFromRole } from "../../../queue/functions/spawn-guard.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { ASSESSMENT_FAILURE_CLASSES } from "../../../../catalog/human-input.js";
import { persistReviewedFileCompletion } from "../../../assessment/functions/reviewed-file-completion.js";
import { isAuthoritativeFinalReviewPass } from "../../../assessment/functions/final-review-authority.js";
import { JOB_ASSESSOR_MODEL_VERDICTS } from "../../../../catalog/job.js";

const ASSESSOR_SPAWN_ROLE = Object.freeze({
  role: "assessor",
});

/**
 * Process an assessor verdict: update job status and spawn follow-up jobs.
 *
 * @param {object} job - The assessed job
 * @param {object} verdict - Result from assessResult()
 * @returns {object} { action, spawnedJobs, effectiveVerdict }
 */
export function processVerdict(job, verdict, {
  emit = null,
  autoApprove = false,
  leaseToken = null,
  humanApprovedReplan = false,
  replanTrigger = null,
  assessedCommitHash = undefined,
  assessmentModelTier = null,
  reviewEvidence = null,
  projectDir = null,
  reviewedCompletion = null,
} = {}) {
  const emitLog = emit || ((msg) => console.log(`  ${msg}`));
  const finalReviewAccepted = isAuthoritativeFinalReviewPass(job, verdict);
  const spawnedJobs = [];
  const spawnFromAssessor = (outcome, jobType, payload) =>
    spawnFromRole(ASSESSOR_SPAWN_ROLE, outcome, jobType, payload);

  const prepared = prepareVerdictForDispatch(job, verdict, { assessedCommitHash, projectDir });
  verdict = prepared.verdict;
  const normalizedConfidence = normalizeAssessorConfidence(verdict.confidence, {
    fallback: verdict.verdict === "parse_error" ? null : "medium",
    allowNone: true,
  });
  verdict = {
    ...verdict,
    confidence: normalizedConfidence || "none",
    reasons: Array.isArray(verdict.reasons) ? verdict.reasons : [],
    human_questions: Array.isArray(verdict.human_questions) ? verdict.human_questions : [],
    spawn_jobs: Array.isArray(verdict.spawn_jobs) ? verdict.spawn_jobs : [],
  };

  // Map parse_error (and any other non-model verdict) to a value the
  // jobs.assessor_verdict CHECK constraint accepts.
  const validDbVerdicts = new Set(JOB_ASSESSOR_MODEL_VERDICTS);
  const dbConfidence = normalizedConfidence;

  let verdictRecorded = false;
  const recordAssessorVerdict = () => {
    if (verdictRecorded) return true;
    const changed = setAssessorVerdict(
      job.id,
      validDbVerdicts.has(verdict.verdict) ? verdict.verdict : "needs_review",
      dbConfidence,
      leaseToken != null ? { leaseToken, allowReleasedLease: true } : {},
    );
    if (!changed) return false;
    verdictRecorded = true;
    const receipt = reviewEvidence?.post_change;
    // Wrap-up can borrow the changed plan's source while keeping the
    // declared result (including no_declared_tests) on the outer receipt.
    const changedOnly = receipt?.source === "changed_unit_tests" && !receipt.changed_tests;
    const coverage = testCoverageSummary(changedOnly ? null : receipt,
      changedOnly ? receipt : receipt?.changed_tests, parseJobPayload(job)._pruned_tests);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.JOB_ASSESSED,
      actor_type: EVENT_ACTORS.ASSESSOR,
      message: `Verdict: ${verdict.verdict} (${verdict.confidence}) - ${verdict.reasons.join("; ")}`,
      event_json: JSON.stringify({ ...verdict, test_coverage: coverage }),
    });
    return true;
  };

  const reasonBrief = verdict.reasons.length > 0
    ? ` - ${verdict.reasons[0].slice(0, 120)}`
    : "";

  const isFromSuggestion = !!parseJobPayload(job).from_suggestion;

  let partialStatusClaimed = false;
  const ctx = {
    finalReviewAccepted,
    autoApprove,
    assessmentModelTier,
    desiredOutputs: prepared.desiredOutputs,
    emitLog,
    isFromSuggestion,
    humanApprovedReplan,
    replanTrigger,
    reasonBrief,
    reviewEvidence,
    leaseToken,
    recordAssessorVerdict,
    spawnedJobs,
    spawnFromAssessor,
    // Called inside the dispatch transaction before any partial repair is
    // spawned. Recording waits until the effective partial verdict is known.
    claimPartialDeliverable: () => {
      partialStatusClaimed = updateJobStatus(job.id, "succeeded", leaseToken != null ? { leaseToken } : {});
      return partialStatusClaimed;
    },
    updateJobStatus: (status) => runInTransaction(() => {
      if (status === "succeeded" && verdict.verdict === "pass" && reviewedCompletion) {
        // Publication is part of the same transaction as the lease-guarded
        // success transition. Never emit eligibility at provider completion.
        if (!persistReviewedFileCompletion(job.id, reviewedCompletion, leaseToken)) return false;
      }
      const changed = (partialStatusClaimed && status === "succeeded") || updateJobStatus(
        job.id,
        status,
        leaseToken != null ? { leaseToken } : {},
      );
      if (!changed) return false;
      if (!recordAssessorVerdict()) {
        throw new Error(`Unable to record assessor verdict for job #${job.id} after status ${status}`);
      }
      if (status === "failed" && verdict._assessment_infrastructure_review === true) {
        // A terminal harness verdict failed the assessment, not the completed
        // implementation. Retain the same recovery contract as transport
        // failures so an explicit retry reassesses the preserved candidate.
        const payload = parseJobPayload(getJob(job.id));
        const diagnostic = verdict.reasons.join("; ") || "Assessment infrastructure exhausted";
        payload._assess_only = true;
        payload._verification_blocked = {
          schema_version: 1,
          type: "verification_blocked",
          failure_class: ASSESSMENT_FAILURE_CLASSES.INFRASTRUCTURE,
          diagnostic,
        };
        updateJobPayload(job.id, JSON.stringify(payload));
        setJobError(job.id, diagnostic);
      }
      return true;
    }),
  };

  runInTransaction(() => {
    if (verdict.verdict === "fail") {
      // An image job failed for some named files has delivered the rest.
      const partial = acceptPartialImageDeliverable(job, verdict, ctx);
      if (partial) verdict = partial;
    }
    switch (verdict.verdict) {
      case "pass":
        handlePass(job, verdict, ctx);
        break;
      case "fail":
        handleFail(job, verdict, ctx);
        break;
      case "blocked":
        handleBlocked(job, verdict, ctx);
        break;
      case "needs_review":
        handleNeedsReview(job, verdict, ctx);
        break;
      case "needs_replan":
        handleNeedsReplan(job, verdict, ctx);
        break;
      case "parse_error":
        handleParseError(job, verdict, ctx);
        break;
      default:
        handleUnknownVerdict(job, verdict, ctx);
        break;
    }
  });

  return { action: verdict.verdict, spawnedJobs, effectiveVerdict: verdict };
}
