import { mergeUniquePaths } from "../../../assessment/functions/assessment-scope.js";
import { compactTestFailureOutput, testReceiptDiagnosticPaths } from "./test-receipt-evidence.js";
// lib/domains/worker/functions/helpers/verdict-shared.js
//
// Shared helpers for assessor verdict handlers.

import path from "path";
import { INFERRED_SCOPE_BARE_EXTENSIONS } from "../../../../catalog/files.js";
import { EXECUTED_VERIFICATION_STATUSES, RECEIPT_CONFIDENCE_POLICY, REPOSITORY_PLAN_UNAVAILABLE_CHECK_ID, UNESTABLISHED_COVERAGE_STATUSES, TEST_REQUIRED_FILE_MISSING_REASON } from "../../../../catalog/verification.js";
import { inferGeneratedArtifactDeletionTargets } from "../../../../shared/scope/classes/MutationPolicy.js";
import { TERMINAL_JOB_STATUSES } from "../../../queue/functions/common.js";
import { getAgentCalls, countFailedJobs, getAttempts, getDependents, getEventsByWorkItem, getJob, getWorkItem, listJobsByWorkItem, logEvent, runInTransaction, updateJobPayload, updateJobStatus, updateWorkItemMetadata } from "../../../queue/functions/index.js";
import { parseJobPayload, parseJsonObject } from "../../../queue/functions/payload.js";
import { artifactsDir, wiScopeId } from "../../../artifacts/functions/index.js";
import { sanitizeHumanQuestions } from "./human-question-classifier.js";
import { listUnresolvedActionableFailures } from "../../../queue/functions/failure-actionability.js";
import { ASSESSMENT_INTERNAL_RETRIES_PAYLOAD_KEY, countInternalAssessmentRetries, getAssessmentInternalRetryLimit } from "./assessment-shared.js";
import { validateScopedPath } from "../../../../shared/scope/functions/validation.js";
import { log, jobLog } from "../../../../shared/telemetry/functions/logging/logger.js";
import { assertTestContext } from "../../../runtime/functions/test-context.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { latestTestReceiptDelta } from "./test-execution-receipt.js";
import { attributedDebtCoverageEstablished, debtCoverageEstablished, renderTestFailureSummary } from "./test-failure-evidence.js";
import { verificationOutcome, isAdvisoryTestResult, isCouldNotRunTestResult, isTimedOutTestResult, isVerificationInfrastructureOutcome } from "./verification-outcome.js";
import { requiresTestVerification } from "../../../settings/functions/test-strictness.js";
import { getDb } from "../../../../shared/storage/functions/index.js";
import { getMaxFixChainDepth, getWiFailureThreshold } from "../../../settings/functions/tunables.js";
import { isAuthoritativeFinalReviewPass } from "../../../assessment/functions/final-review-authority.js";

import { tierModelName } from "../../../providers/functions/provider.js";
import { resolveAssessmentExecution, nextAssessmentTier } from "../../../settings/functions/assessment-execution.js";
import { JOB_ASSESSOR_CONFIDENCE, MUTATING_JOB_TYPES, DEV_ROLE_JOB_TYPES } from "../../../../catalog/job.js";
import { INTAKE_HINT_SOURCES } from "../../../../catalog/intake.js";
const ASSESSOR_CONFIDENCE_VALUES = new Set(JOB_ASSESSOR_CONFIDENCE);
const ASSESSOR_CONFIDENCE_RANK = Object.freeze({ none: -1, low: 0, medium: 1, high: 2 });
const OUTPUT_CONTRACT_WI_MODES = new Set(["image", "report", "question"]);
const VALID_OUTPUT_SOURCES = new Set(INTAKE_HINT_SOURCES);

export function measureConsecutiveFixChainDepth(job) {
  let depth = 0;
  let current = job;
  // A research/plan replan is a new repair strategy and therefore a new
  // consecutive-fix budget. Walking through those boundaries made the first
  // dev failure after a replan inherit every fix from the abandoned branch.
  while (current?.job_type === "fix") {
    depth += 1;
    if (!current.parent_job_id) break;
    current = getJob(current.parent_job_id);
  }
  return depth;
}

function replanExhaustedFixChain(job, verdict, payload) {
  if (verdict?.verdict !== "fail" || payload?.from_suggestion === true) return verdict;
  const depth = measureConsecutiveFixChainDepth(job);
  const maximum = getMaxFixChainDepth();
  if (depth < maximum) return verdict;
  // The WI-wide terminal safety boundary has precedence. countFailedJobs()
  // observes the pre-verdict state, so include the current leaf just as the
  // fail handler does before deciding whether operator intervention is due.
  if (countFailedJobs(job.work_item_id) + 1 >= getWiFailureThreshold()) return verdict;
  return {
    ...verdict,
    verdict: "needs_replan",
    _automatic_replan_reason: "fix_chain_exhausted",
    human_questions: [],
    spawn_jobs: [],
    reasons: [
      `Automatic replan: fix chain depth ${depth} reached the configured maximum ${maximum}; research a different approach before asking for operator intervention.`,
      ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
    ],
  };
}

function replanFailedBlockedRecoveryRetry(job, verdict, payload) {
  if (verdict?.verdict !== "fail") return verdict;
  const recovery = payload?._blocked_recovery;
  if (recovery?.action !== "retry") return verdict;
  // An assessment-only retry (BLOCKED_RECOVERY_RETRY_SCOPES.ASSESSMENT)
  // reassessed the same candidate after an infrastructure failure; its first
  // real verdict earns the ordinary fix, bounded by the fix chain depth and
  // the work-item failure threshold. Legacy rows lack the scope.
  if (recovery?.retry_scope === "assessment") return verdict;

  const recoveryJobId = Number(recovery.recovery_job_id);
  if (!Number.isSafeInteger(recoveryJobId) || recoveryJobId <= 0) return verdict;
  const recoveryJob = getJob(recoveryJobId);
  if (
    recoveryJob?.job_type !== "human_input"
    || recoveryJob.status !== "succeeded"
    || Number(recoveryJob.parent_job_id) !== Number(job.id)
  ) return verdict;

  return {
    ...verdict,
    verdict: "needs_replan",
    _automatic_replan_reason: "blocked_recovery_retry_failed",
    human_questions: [],
    spawn_jobs: [],
    reasons: [
      `Automatic replan: the operator-approved retry from recovery job #${recoveryJobId} completed without passing; change strategy instead of asking the same recovery question again.`,
      ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
    ],
  };
}

export function normalizeAssessorConfidence(value, { fallback = "medium", allowNone = true } = {}) {
  if (value == null || value === "") return fallback;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return fallback;
  if (allowNone && ["none", "null", "n/a", "na", "unknown", "no confidence"].includes(raw)) {
    return null;
  }
  if (ASSESSOR_CONFIDENCE_VALUES.has(raw)) return raw;
  if (["moderate", "med", "mid", "middle"].includes(raw)) return "medium";
  if (["very high", "strong", "certain", "confident"].includes(raw)) return "high";
  if (["very low", "weak", "uncertain", "not confident"].includes(raw)) return "low";

  const numeric = Number(raw);
  if (Number.isFinite(numeric)) {
    const normalized = numeric > 1 ? numeric / 100 : numeric;
    if (normalized >= 0.67) return "high";
    if (normalized <= 0.33) return "low";
    return "medium";
  }

  return fallback;
}

// A rejection is the repository's when the receipt's plan came from the
// repository, or when its reason is the registry's own (receipts stored
// before a registry failure stopped rejecting the planner's command).
function rejectedByRepositoryPlan(post) {
  if (["repository_config", "package_manifest"].includes(post?.source)) return true;
  const registry = post?.verification_plan;
  const reason = String(post?.validation_error || post?.reason || "");
  if (/^verification_(?:plan|check)_/u.test(reason)) return true;
  return !!reason && !!registry?.status && registry.status !== "ready" && reason === String(registry.reason || "");
}

export function capVerdictForVerificationInfrastructure(verdict, testRun = null, payload = {}, options = {}) {
  const post = testRun?.post_change || testRun?.postChange;
  const changed = post?.changed_tests;
  const strict = requiresTestVerification(options);
  // Unknown coverage means the output parser could not count cases, not
  // that a successful command failed to verify the change. Strict mode gates
  // aborted coverage without treating parser gaps as failures. A passing run
  // that executed no test cases just passes (Mason 2026-12-14).
  const knownCoverageGap = (run) => strict && !["unknown", "none_executed"].includes(run.coverage_status)
    && UNESTABLISHED_COVERAGE_STATUSES.includes(run.coverage_status);
  if (verdict?.verdict === "pass" && changed?.paths?.length > 0
    && !isAdvisoryTestResult(changed, options)
    && (isVerificationInfrastructureOutcome(changed)
      || ["infrastructure_error", "unavailable", "invalid", "timed_out", "skipped"].includes(changed.status))) {
    return {
      ...verdict,
      verdict: "needs_review",
      verification_status: "changed_tests_unverified",
      _disable_internal_retry: true,
      _assessment_confidence_review: true,
      reasons: [
        `Changed test files did not execute (${changed.reason || changed.status}): ${changed.paths.join(", ")}. Restore the runner or supply an explicit repository runner mapping before accepting their verification.`,
        ...(verdict.reasons || []),
      ],
    };
  }
  // Strict mode replans the planner's own invalid recipe at every risk level.
  // A committed registry that cannot run is a check that could not run: noted,
  // never a stop (Mason 2026-12-14); only the repository can fix it.
  // Permissive mode retains both as diagnostics.
  if (strict && verdict?.verdict === "pass" && !isCouldNotRunTestResult(post) && ["rejected", "invalid_test_plan"].includes(post?.status)) {
    const detail = post.validation_error || post.reason || post.status;
    if (rejectedByRepositoryPlan(post)) {
      return { ...verdict, verification_notes: [...new Set([...(verdict.verification_notes || []),
        `The committed repository verification plan cannot run (${detail}); fix posse.verification.json. The reviewer verdict is retained.`])] };
    }
    return {
      ...verdict,
      verdict: "needs_replan",
      verification_status: "verification_plan_invalid",
      _verification_failure_class: "verification_plan_invalid",
      _disable_internal_retry: true,
      reasons: [
        `The declared verification recipe is invalid (${detail}); replan verification instead of editing product code.`,
        ...(Array.isArray(verdict.reasons) ? verdict.reasons : []),
      ],
    };
  }
  const declaredCommand = String(payload?.test_command || "").trim();
  // A test check that failed before the change, the same way and over at
  // least as many cases, is debt with established coverage: it is kept as
  // debt, not as missing verification. Its before-change runs are the frozen
  // baseline's and the rerun with the change's scope removed.
  const baselineChecks = [
    ...(Array.isArray(testRun?.baseline?.check_runs) ? testRun.baseline.check_runs : []),
    ...(Array.isArray(post?.baseline_attribution?.baseline_check_runs) ? post.baseline_attribution.baseline_check_runs : []),
  ];
  const establishedDebt = (check) => baselineChecks.some((baselineCheck) => (baselineCheck.check_id || null) === (check.check_id || null)
    && debtCoverageEstablished(check, baselineCheck));
  const incompleteChecks = Array.isArray(post?.check_runs)
    ? post.check_runs.filter((check) => check.intent === "test"
      && (check.status !== "passed" || knownCoverageGap(check))
      && !isAdvisoryTestResult(check, options)
      && !establishedDebt(check))
    : [];
  // A single declared check that failed the same way before the change can
  // stand only when its coverage is established; a runner that stopped at
  // the pre-existing failure, or reported no cases, can hide later failures.
  const singleCheckDebt = post?.status === "failed" && !Array.isArray(post?.check_runs)
    && testRun?.delta !== "out_of_scope_failure"
    && (testRun?.debt_only === true || testRun?.delta === "persistent_failure" || post?.baseline_attribution?.debt_only === true);
  if (verdict?.verdict === "pass" && singleCheckDebt && !isCouldNotRunTestResult(post)
    && !debtCoverageEstablished(post, testRun?.baseline) && !attributedDebtCoverageEstablished(post)) {
    return {
      ...verdict,
      verdict: "needs_review",
      verification_status: "declared_tests_unverified",
      _verification_failure_class: "verification_coverage_incomplete",
      _verification_blocked: true,
      _disable_internal_retry: true,
      reasons: [
        `The declared check failed as it did before the change, but its run did not establish that it still executed every case it executed before (${post.test_counts ? `${post.test_counts.total} case(s) reported` : "no case count reported"}). Preserve the candidate and recover verification before accepting it.`,
        ...(Array.isArray(verdict.reasons) ? verdict.reasons : []),
      ],
    };
  }
  const unverifiedCoverage = post?.status === "passed"
    && knownCoverageGap(post);
  const unavailablePost = post && !isAdvisoryTestResult(post, options)
    && (isVerificationInfrastructureOutcome(post)
      || ["infrastructure_error", "unavailable", "invalid", "skipped", "timed_out"].includes(post.status));
  if (verdict?.verdict === "pass" && (unverifiedCoverage || incompleteChecks.length > 0 || unavailablePost)) {
    const detail = incompleteChecks.length > 0
      ? incompleteChecks.map((check) => `${check.check_id || check.command}: ${check.reason || check.coverage_status || check.status}`).join("; ")
      : post?.reason || post?.coverage_status || "no post-change receipt";
    return {
      ...verdict,
      verdict: "needs_review",
      verification_status: "declared_tests_unverified",
      _verification_failure_class: "verification_coverage_incomplete",
      _verification_blocked: true,
      _disable_internal_retry: true,
      reasons: [
        `Required test coverage is unverified (${detail}). Preserve the candidate and recover the missing verification before accepting it.`,
        ...(Array.isArray(verdict.reasons) ? verdict.reasons : []),
      ],
    };
  }
  const unavailableRuns = [post, changed, ...(post?.check_runs || [])]
    .filter((run) => run && run.status !== "passed" && isAdvisoryTestResult(run, options));
  // A declared check that left no receipt could not run: noted, not a stop.
  const missingReceipt = strict && declaredCommand && !post;
  if (!unavailableRuns.length && !missingReceipt) return verdict;
  return { ...verdict, verification_notes: [...new Set([
    ...(verdict?.verification_notes || []),
    ...(missingReceipt ? [`The declared check (${declaredCommand}) left no post-change receipt; it is unverified and the reviewer verdict is retained.`] : []),
    ...unavailableRuns.map((run) => (run === post && run.reason === "no_declared_tests" && changed?.status === "passed"
      // The job declared no test command, but the tests it changed did run.
      ? `No test command was declared for this job; the tests it changed passed${changed.paths?.length ? `: ${changed.paths.join(", ")}` : ""}.`
      : isTimedOutTestResult(run)
        ? `Verification timed out${run.paths?.length ? `: ${run.paths.join(", ")}` : ""}; treated as a flake, not a failure, and the reviewer verdict is retained.`
        : run.reason === "no_tests_executed" || run.coverage_status === "none_executed"
          ? `No test cases ran${run.paths?.length ? `: ${run.paths.join(", ")}` : run.command ? ` for ${run.command}` : ""}; the reviewer verdict is retained.`
        : run.check_id === REPOSITORY_PLAN_UNAVAILABLE_CHECK_ID
          ? `The committed repository verification plan cannot run (${run.reason || run.status}); fix posse.verification.json. The reviewer verdict is retained.`
          : `Verification unavailable (${run.reason || run.status})${run.paths?.length ? `: ${run.paths.join(", ")}` : ""}; the reviewer verdict is retained.`)),
  ])] };
}

// A deterministic cap that overrides the reviewer's pass is the one
// actionable verdict: its reasons replace the reviewer's, which stay as
// reviewer_reasons, a record and never the verdict text ("must be repaired"
// beside "meets the task contract", wowiekowie jobs 2899/2909/2914). Over any
// other verdict the reviewer's concerns still apply and follow the cap's.
function overrideReviewerVerdict(prior, capped, capReasons) {
  const reviewerReasons = Array.isArray(prior?.reasons) ? prior.reasons : [];
  return prior?.verdict === "pass"
    ? { ...capped, reasons: capReasons, ...(reviewerReasons.length > 0 ? { reviewer_reasons: reviewerReasons } : {}) }
    : { ...capped, reasons: [...capReasons, ...reviewerReasons] };
}

// The argv each runner reported for the runs a repair must fix, so the
// repair sees exactly what was invoked.
function executedInvocations(result, paths = null) {
  const invocations = new Map();
  for (const row of [result, ...(Array.isArray(result?.file_results) ? result.file_results : [])]) {
    if (!Array.isArray(row?.execution_argv) || row.execution_argv.length === 0 || row.status === "passed"
      || (Array.isArray(paths) && row.path && !paths.includes(row.path))) continue;
    const entry = { path: row.path || null, execution_argv: row.execution_argv };
    invocations.set(JSON.stringify(entry), entry);
  }
  return [...invocations.values()].slice(0, 8);
}

export function capVerdictForDeterministicTestRegression(verdict, testRun = null) {
  const postChange = testRun?.postChange || testRun?.post_change || null;
  // Creating a required test is part of the task even when the baseline had
  // no runnable suite. Its absence cannot be inherited as baseline debt.
  const requiredMissing = [postChange, ...(postChange?.check_runs || []), ...(postChange?.file_results || [])]
    .some((result) => result?.reason === TEST_REQUIRED_FILE_MISSING_REASON);
  if (isCouldNotRunTestResult(postChange)) return verdict;
  // Legacy runners can report failed alongside a typed infrastructure result.
  // Never turn that harness failure into a product repair. A timeout is a
  // flake even after a passing base run (Mason 2026-12-14), including on a
  // receipt stored before that typed it product_failed.
  if (postChange && (isVerificationInfrastructureOutcome(postChange) || postChange.status === "timed_out")) return verdict;
  if (!requiredMissing && testRun?.debt_only === true && postChange?.status === "failed") {
    return {
      ...verdict,
      verification_status: "frozen_test_debt_only",
      _deterministic_failure_identity: postChange?.failure_fingerprint || null,
      _deterministic_evidence: {
        kind: "frozen_test_debt_only",
        status: postChange.status,
        delta: testRun.delta || null,
        debt_failure_identities: testRun.debt_failure_identities || [],
      },
    };
  }
  if (["fail", "needs_replan"].includes(verdict?.verdict)
    || (!requiredMissing && !["regression", "changed_failure", "post_only", "infrastructure_unavailable"].includes(testRun?.delta))
    || postChange?.status !== "failed") return verdict;
  const outputTail = compactTestFailureOutput(postChange);
  const failureSummary = renderTestFailureSummary(postChange);
  const executions = executedInvocations(postChange);
  return overrideReviewerVerdict(verdict, {
    ...verdict,
    verdict: "fail",
    human_questions: [],
    _disable_internal_retry: true,
    verification_status: "frozen_test_failed",
    _deterministic_failure_identity: postChange?.failure_fingerprint || failureSummary || null,
    _deterministic_evidence: {
      kind: "frozen_test_failure",
      diagnostic_paths: testReceiptDiagnosticPaths(postChange),
      cwd_relative: postChange.cwd_relative || null,
      execution_root: postChange.execution_root || null,
      status: postChange.status,
      delta: testRun.delta,
      ...(executions.length > 0 ? { executions } : {}),
      failure_summary: failureSummary || null,
      output_tail: outputTail || null,
    },
  }, [
    `The automatic post-change test ${testRun.delta === "regression" ? "regressed from passing at baseline" : "has an unverified failure"} (${postChange.status}); the change must be repaired before it can pass.`,
  ]);
}

// The post-change receipt runs the test files the change created or edited
// beside the declared plan, outside its baseline comparison. One that fails on
// the assessed commit is deterministic evidence that the change is not done,
// whatever the declared plan reported, unless it failed the same way before
// the change (its baseline_attribution); only the files whose failure the
// change introduced count.
export function capVerdictForChangedTestFailure(verdict, testRun = null) {
  const postChange = testRun?.postChange || testRun?.post_change || null;
  const changed = postChange?.changed_tests || null;
  if (isCouldNotRunTestResult(changed)) return verdict;
  const attribution = changed?.baseline_attribution || null;
  // A timeout is a flake, even where the base run passed (Mason 2026-12-14):
  // a timed-out file is never the failure a repair is sent for.
  if (changed && (isVerificationInfrastructureOutcome(changed) || changed.status === "timed_out")) return verdict;
  if (["fail", "needs_replan"].includes(verdict?.verdict)
    || changed?.status !== "failed"
    || attribution?.debt_only === true) return verdict;
  const timedOutPaths = new Set([...(Array.isArray(attribution?.files) ? attribution.files : []),
    ...(Array.isArray(changed.file_results) ? changed.file_results : [])]
    .filter((file) => file?.status === "timed_out" && file?.path).map((file) => file.path));
  const paths = (Array.isArray(attribution?.introduced_paths)
    ? attribution.introduced_paths
    : Array.isArray(changed.paths) ? changed.paths : []).filter((file) => !timedOutPaths.has(file));
  if (paths.length === 0 && timedOutPaths.size > 0) return verdict;
  const outputTail = compactTestFailureOutput(changed);
  const failureSummary = renderTestFailureSummary(changed);
  const executions = executedInvocations(changed, paths);
  return overrideReviewerVerdict(verdict, {
    ...verdict,
    verdict: "fail",
    human_questions: [],
    _disable_internal_retry: true,
    verification_status: "frozen_test_failed",
    _deterministic_failure_identity: changed.failure_fingerprint || failureSummary || null,
    _deterministic_evidence: {
      kind: "changed_test_failure",
      status: changed.status,
      paths,
      ...(executions.length > 0 ? { executions } : {}),
      failure_summary: failureSummary || null,
      output_tail: outputTail || null,
    },
  }, [
    `The test files this change created or edited (${paths.join(", ")}) failed on the assessed commit; the change must be repaired before it can pass.`,
  ]);
}

// A declared test that fails after the change against a baseline that ran
// nothing comparable cannot discriminate the change. That is a verification
// plan problem at every risk level, not a pass.
export function capVerdictForNonDiscriminatingTestFailure(verdict, testRun = null) {
  const postChange = testRun?.postChange || testRun?.post_change || null;
  if (isCouldNotRunTestResult(postChange)) return verdict;
  if (postChange && isVerificationInfrastructureOutcome(postChange)) return verdict;
  if (verdict?.verdict !== "pass"
    || testRun?.delta !== "indeterminate"
    || testRun?.debt_only === true
    || postChange?.status !== "failed") return verdict;
  const detail = postChange.validation_error || postChange.reason || null;
  return {
    ...verdict,
    verdict: "needs_replan",
    verification_status: "verification_plan_non_discriminating",
    _verification_failure_class: "verification_plan_invalid",
    _disable_internal_retry: true,
    reasons: [
      `The declared verification failed after the change (${postChange.status}${detail ? `: ${detail}` : ""}) and its baseline ran nothing comparable; replan verification instead of passing on prose.`,
      ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
    ],
  };
}

// Latest run_unit_test result per path that ran on exactly the assessed
// commit with a clean worktree, kept only where the test failed.
function failedUnitTestRunsAtCommit(jobId, assessedCommitHash) {
  const requiredCommit = String(assessedCommitHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/i.test(requiredCommit)) return [];
  try {
    const rows = getDb().prepare(`
      SELECT detail_json
      FROM job_observations
      WHERE job_id = ?
        AND observation_type = 'tool.run_unit_test'
      ORDER BY id DESC
      LIMIT 100
    `).all(jobId);
    const latestByPath = new Map();
    for (const row of rows) {
      let detail;
      try { detail = JSON.parse(String(row.detail_json || "{}")); } catch { continue; }
      const result = detail?.unit_test_result;
      if (!result || result.executed_commit_hash !== requiredCommit || !result.path) continue;
      if (!latestByPath.has(result.path)) latestByPath.set(result.path, result);
    }
    // A timed-out run is a flake, not a failure an operator must explain.
    return [...latestByPath.values()].filter((result) => result.outcome === "product_failed");
  } catch {
    return [];
  }
}

// A unit test that an agent ran on the assessed commit and saw fail is
// deterministic evidence that prose cannot override. It may be debt the change
// did not cause, which only an operator can tell without a baseline, so this
// asks instead of dispatching a repair.
export function capVerdictForFailedUnitTestRuns(verdict, failures = []) {
  if (verdict?.verdict !== "pass" || !Array.isArray(failures) || failures.length === 0) return verdict;
  const rendered = failures.slice(0, 6).map((failure) => (
    `${failure.path} (${failure.outcome}${failure.reason ? `: ${failure.reason}` : ""}${failure.exit_code != null ? `, exit ${failure.exit_code}` : ""})`
  ));
  return {
    ...verdict,
    verdict: "needs_review",
    verification_status: "unit_test_failed",
    _disable_internal_retry: true,
    _assessment_confidence_review: true,
    _deterministic_evidence: {
      kind: "unit_test_run_failure",
      failures: failures.slice(0, 6).map((failure) => ({
        path: failure.path,
        outcome: failure.outcome,
        reason: failure.reason || null,
        exit_code: failure.exit_code ?? null,
        output_excerpt: failure.output_excerpt ? String(failure.output_excerpt).slice(-1600) : null,
      })),
    },
    reasons: [
      `run_unit_test failed on the assessed commit for ${rendered.join("; ")}. A pass cannot override a failing test run; pass only if the failure predates this change.`,
      ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
    ],
  };
}

function latestScopedCheckVerification(jobId, assessedCommitHash) {
  const requiredCommit = String(assessedCommitHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/i.test(requiredCommit)) return null;
  try {
    const rows = getDb().prepare(`
      SELECT detail_json, created_at
      FROM job_observations
      WHERE job_id = ?
        AND observation_type IN ('tool.run_scoped_checks', 'assessment.scoped_checks')
      ORDER BY id DESC
      LIMIT 20
    `).all(jobId);
    for (const row of rows) {
      let detail;
      try { detail = JSON.parse(String(row.detail_json || "{}")); } catch { continue; }
      const result = detail?.scoped_check_result;
      if (!result || typeof result !== "object") continue;
      const executedCommit = String(result.executed_commit_hash || "").trim().toLowerCase();
      const resultAssessedCommit = String(result.assessed_commit_hash || "").trim().toLowerCase();
      const exactCommit = executedCommit === requiredCommit;
      const coveredByDescendant = resultAssessedCommit === requiredCommit
        && result.verification_commit_relation === "descendant_unchanged_scope"
        && result.verification_eligible !== false;
      if (!/^[0-9a-f]{40,64}$/i.test(executedCommit) || (!exactCommit && !coveredByDescendant)) continue;
      return {
        ...result,
        verification_outcome: result.verification_outcome || verificationOutcome({
          ...result,
          phase: "post_change",
          reason: result.reason || (result.status === "incomplete" ? "scoped_check_coverage_incomplete" : null),
        }),
        executed_commit_hash: executedCommit,
        created_at: row.created_at,
        agent_call_id: detail.agent_call_id ?? null,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function latestCanonicalVerification(jobId, assessedCommitHash) {
  const requiredCommit = String(assessedCommitHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/i.test(requiredCommit)) return null;
  try {
    const rows = getDb().prepare(`
      SELECT detail_json, created_at
      FROM job_observations
      WHERE job_id = ?
        AND observation_type = 'command.pre_assess'
      ORDER BY id DESC
      LIMIT 20
    `).all(jobId);
    for (const row of rows) {
      let detail;
      try { detail = JSON.parse(String(row.detail_json || "{}")); } catch { continue; }
      if (detail?.source !== "setting" || !EXECUTED_VERIFICATION_STATUSES.has(detail?.status)) continue;
      if (detail?.verification_eligible !== true) continue;
      const assessedCommit = String(detail?.assessed_commit_hash || "").trim().toLowerCase();
      if (assessedCommit !== requiredCommit) continue;
      return { ...detail, created_at: row.created_at };
    }
  } catch {
    return null;
  }
  return null;
}

function scopedCheckFailureSummary(scopedVerification = null) {
  const failures = Array.isArray(scopedVerification?.failures)
    ? scopedVerification.failures
    : [];
  const rendered = failures.slice(0, 8).map((failure) => [
    failure?.check || "check",
    failure?.file || null,
    failure?.line ? `line ${failure.line}` : null,
    failure?.rule || null,
    failure?.command || null,
    failure?.message || null,
  ].filter(Boolean).join(" — "));
  const commands = (scopedVerification?.checks || []).filter((check) => check.status === "failed").map((check) => check.command).filter(Boolean);
  return rendered.length > 0
    ? [...new Set(commands), ...rendered].join("\n").slice(0, 12000)
    : String(scopedVerification?.summary || "deterministic changed-file checks failed");
}

export function capVerdictForHighRiskVerificationGap(
  verdict,
  payload = {},
  testRun = null,
  scopedVerification = null,
  assessedCommitHash = null,
  canonicalVerification = null,
  options = {},
) {
  if (verdict?.verdict !== "pass") return verdict;
  const policy = payload?._execution_policy && typeof payload._execution_policy === "object"
    ? payload._execution_policy
    : {};
  const riskScore = Number(policy.risk_score ?? payload?.risk ?? 0);
  const isCodeTask = policy?.structural_facts?.is_code_task === true
    || String(payload?.task_mode || "code") === "code";
  if (!isCodeTask) return verdict;

  const scopedStatus = String(scopedVerification?.status || "").toLowerCase();
  const scopedOutcome = scopedVerification?.verification_outcome
    || (scopedVerification ? verificationOutcome({ ...scopedVerification, phase: "post_change" }) : null);
  const requiredCommit = String(assessedCommitHash || "").trim().toLowerCase();
  const hasAssessedCommit = /^[0-9a-f]{40,64}$/i.test(requiredCommit);
  const canonicalCommit = String(canonicalVerification?.assessed_commit_hash || "")
    .trim()
    .toLowerCase();
  const canonicalVerificationEligible = hasAssessedCommit
    && canonicalVerification?.status === "passed"
    && canonicalVerification?.verification_eligible === true
    && canonicalCommit === requiredCommit;
  if (scopedStatus === "sibling_owned" && scopedVerification?._sibling_owned_failure) {
    return {
      ...verdict,
      verification_status: "scoped_checks_scope_clean",
      _sibling_owned_failure: scopedVerification._sibling_owned_failure,
      verification_commit_hash: requiredCommit || null,
    };
  }
  if (scopedOutcome?.type === "product_failed") {
    const failureIdentities = Array.isArray(scopedVerification?.failure_identities)
      ? [...new Set(scopedVerification.failure_identities.map(String).filter(Boolean))].sort()
      : [];
    return {
      ...verdict,
      verdict: "fail",
      confidence: "high",
      verification_status: "scoped_checks_failed",
      _deterministic_failure_identity: failureIdentities.join("\n") || scopedCheckFailureSummary(scopedVerification),
      _deterministic_evidence: {
        kind: "scoped_check_failure",
        summary: scopedCheckFailureSummary(scopedVerification),
        failure_identities: failureIdentities,
      },
      _verification_failure_class: "product_regression",
      reasons: [
        `Deterministic changed-file checks failed for the assessed commit:\n${scopedCheckFailureSummary(scopedVerification)}`,
        ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
      ],
    };
  }
  const strict = requiresTestVerification(options);
  if (strict && (scopedStatus === "incomplete" || scopedVerification?.coverage_complete === false)) {
    if (canonicalVerificationEligible
      && canonicalVerification?.setting_key === "canonical_verify_cmd") {
      return {
        ...verdict,
        verification_status: "canonical_verification_passed",
        verification_commit_hash: requiredCommit,
      };
    }
    // Changed-file checks that could not run are noted below, not a stop
    // (Mason 2026-12-14).
  }

  if (scopedVerification && (scopedOutcome?.actionability === "infrastructure"
    || scopedStatus === "incomplete" || scopedVerification.coverage_complete === false)) {
    const details = (scopedVerification.checks || [])
      .filter((check) => check.status === "unavailable" || check.status === "incomplete")
      .map((check) => check.reason || check.name).filter(Boolean).join("; ");
    verdict = { ...verdict, verification_notes: [...new Set([
      ...(verdict.verification_notes || []),
      `Changed-file verification incomplete: ${scopedVerification.summary || scopedStatus}${details ? ` (${details})` : ""}.`,
    ])] };
  }

  if (!Number.isFinite(riskScore) || riskScore < 4) return verdict;

  const command = typeof payload?.test_command === "string"
    ? payload.test_command.trim()
    : "";
  const postChange = testRun?.postChange || testRun?.post_change || null;
  const frozenCommit = String(
    postChange?.commit_hash || postChange?.executed_commit_hash || "",
  ).trim().toLowerCase();
  const frozenVerificationEligible = hasAssessedCommit
    && postChange?.status === "passed"
    && postChange?.verification_eligible !== false
    && frozenCommit === requiredCommit;
  if (frozenVerificationEligible) {
    return {
      ...verdict,
      verification_status: "frozen_test_passed",
      verification_commit_hash: requiredCommit,
    };
  }

  // The declared typecheck failed only on errors this task does not own
  // (pre-existing, or in files unfinished sibling tasks own); its own files
  // are clean at the assessed commit.
  if (hasAssessedCommit
    && testRun?.delta === "out_of_scope_failure"
    && postChange?.verification_eligible !== false
    && frozenCommit === requiredCommit) {
    return {
      ...verdict,
      verification_status: "frozen_test_scope_clean",
      verification_commit_hash: requiredCommit,
    };
  }

  const operationalOnly = postChange?.status === "passed"
    && postChange?.verification_eligible === false;
  if (strict && operationalOnly) {
    return {
      ...verdict,
      verdict: "needs_review",
      verification_status: "operational_execution_not_verification",
      reasons: [
        "The approved operational command ran, but high-risk code requires verification bound to the assessed commit or explicit human review.",
        ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
      ],
    };
  }

  if (command && postChange && postChange.status !== "passed"
    && !isAdvisoryTestResult(postChange, options)
    // A committed registry that cannot run is noted; a replan cannot fix it.
    && !(["invalid_test_plan", "rejected"].includes(postChange.status) && rejectedByRepositoryPlan(postChange))
    && testRun?.debt_only !== true
    && testRun?.delta !== "persistent_failure") {
    const status = postChange.status || "not_run";
    const detail = postChange.validation_error || postChange.reason || null;
    const testDelta = testRun?.delta || null;
    if (["infrastructure_error", "unavailable", "invalid", "skipped", "timed_out"].includes(status)) {
      return {
        ...verdict,
        verdict: "needs_review",
        verification_status: "declared_tests_unverified",
        _verification_failure_class: "verification_coverage_incomplete",
        _verification_blocked: true,
        _disable_internal_retry: true,
        reasons: [
          `The declared check did not produce usable test evidence (${detail || status}); preserve the candidate and recover verification.`,
          ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
        ],
      };
    }
    if (["invalid_test_plan", "rejected"].includes(status)
      || ["persistent_failure", "baseline_only", "indeterminate"].includes(testDelta)) {
      return {
        ...verdict,
        verdict: "needs_replan",
        verification_status: ["invalid_test_plan", "rejected"].includes(status)
          ? "verification_plan_invalid"
          : "verification_plan_non_discriminating",
        _verification_failure_class: "verification_plan_invalid",
        _disable_internal_retry: true,
        reasons: [
          ["invalid_test_plan", "rejected"].includes(status)
            ? `The declared verification recipe is invalid${detail ? ` (${detail})` : ""}; replan verification instead of editing product code.`
            : `The declared verification failed the same way before and after the change${detail ? ` (${detail})` : ""}; replan verification instead of spawning a product-code repair.`,
          ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
        ],
      };
    }
    return {
      ...verdict,
      verdict: "fail",
      _disable_internal_retry: true,
      _verification_failure_class: "product_regression",
      reasons: [
        `The declared automatic post-change test was ${status}${detail ? ` (${detail})` : ""}; Posse will repair or fail the task internally instead of asking for a verification receipt.`,
        ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
      ],
    };
  }

  const scopedCommit = String(scopedVerification?.executed_commit_hash || "")
    .trim()
    .toLowerCase();
  const scopedAssessedCommit = String(scopedVerification?.assessed_commit_hash || "")
    .trim()
    .toLowerCase();
  const scopedCommitEligible = scopedVerification?.verification_eligible !== false
    && (
      scopedCommit === requiredCommit
      || (
        scopedAssessedCommit === requiredCommit
        && scopedVerification?.verification_commit_relation === "descendant_unchanged_scope"
      )
    );
  // Changed-file lint may substitute for a missing recipe, never for a
  // declared test command that produced no receipt for this commit.
  if (
    hasAssessedCommit
    && scopedOutcome?.type === "passed"
    && scopedCommitEligible
    && !(command && !postChange)
  ) {
    return {
      ...verdict,
      verification_status: payload?._verification_plan_invalid
        ? "scoped_checks_substituted_invalid_plan"
        : "scoped_checks_passed",
      verification_commit_hash: requiredCommit,
    };
  }

  if (canonicalVerificationEligible) {
    return {
      ...verdict,
      verification_status: "canonical_verification_passed",
      verification_commit_hash: requiredCommit,
    };
  }

  // A check that exists but could not run, timed out or left no receipt is
  // unverified and noted, not a stop, even for high-risk code in strict mode
  // (Mason 2026-12-14); so is a changed-file check whose runner is missing.
  // Strict mode still stops high-risk code that no check covers at all.
  if (!strict || isCouldNotRunTestResult(postChange) || isTimedOutTestResult(postChange)
    || (command && !postChange)
    || (["invalid_test_plan", "rejected"].includes(postChange?.status) && rejectedByRepositoryPlan(postChange))
    || (!command && (scopedOutcome?.type === "runner_unavailable" || scopedOutcome?.actionability === "infrastructure"))
    || (!postChange && payload?._pruned_tests?.length && !payload.test_command && !payload.tests_to_run?.length)) return verdict;

  return {
    ...verdict,
    verdict: "needs_review",
    verification_status: command
      ? "declared_verification_unavailable"
      : "source_assessment_only",
    reasons: [
      "High-risk code cannot pass on source assessment alone; verification for the assessed commit or explicit human review is required.",
      ...(Array.isArray(verdict?.reasons) ? verdict.reasons : []),
    ],
  };
}

function _nextAssessmentRetryTier(currentTier) {
  return nextAssessmentTier(currentTier);
}

function _logBadInput(job, verdict, classification, detail) {
  if (!job) return;
  const summary = `assessor <= assessor_output [${classification}]${detail ? `  ${detail}` : ""}`;
  jobLog("BAD_INPUT", {
    wi: job.work_item_id,
    job: job.id,
    detail: summary.slice(0, 220),
  });
  log.warn("bad_input", summary, {
    jobId: job.id,
    wiId: job.work_item_id,
    classification,
    detail,
    snippet: verdict?.raw ? String(verdict.raw).slice(0, 500) : undefined,
  });
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.JOB_BAD_INPUT,
    actor_type: EVENT_ACTORS.ASSESSOR,
    message: summary,
    event_json: JSON.stringify({
      layer: "assessor",
      upstream: "assessor_output",
      classification,
      detail,
      snippet: verdict?.raw ? String(verdict.raw).slice(0, 500) : "",
    }),
  });
}

function _looksLikeCodeOrFrontendPath(filePath) {
  const lower = String(filePath || "").toLowerCase();
  return [".html", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".php", ".json"].some((ext) => lower.endsWith(ext));
}

function _isLikelyArtifactRouteMismatch(job, verdict) {
  if (!job || verdict?.verdict !== "fail") return false;

  let payload = {};
  let workItem = null;
  let intakeHints = {};
  payload = parseJobPayload(job);
  try {
    workItem = getWorkItem(job.work_item_id);
    const metadata = parseJsonObject(workItem?.metadata_json);
    intakeHints = metadata.intake_hints || {};
  } catch {}

  if (payload.task_mode !== "image" || !payload.needs_image_generation) return false;

  const reasonsText = (verdict.reasons || []).join(" ").toLowerCase();
  const hasImageContractFailure =
    reasonsText.includes("image mode") ||
    reasonsText.includes("image artifact") ||
    reasonsText.includes("allowed formats [.png") ||
    reasonsText.includes("disallowed formats");
  if (!hasImageContractFailure) return false;

  const scopedFiles = [
    ...(Array.isArray(payload.files_to_create) ? payload.files_to_create : []),
    ...(Array.isArray(payload.files_to_modify) ? payload.files_to_modify : []),
  ];
  const hasCodeLikeOutputs = scopedFiles.some(_looksLikeCodeOrFrontendPath);
  const specText = String(payload.task_spec || "").toLowerCase();
  const specLooksLikeFrontend =
    /\b(html|css|javascript|frontend|landing page|signup page|login page|api client|stylesheet)\b/.test(specText);
  const hintedCodeDeliverable =
    intakeHints.deliverable_type === "code" ||
    intakeHints.output_mode === "repo";

  return hasCodeLikeOutputs || specLooksLikeFrontend || hintedCodeDeliverable;
}

function _getDesiredOutputs(workItem) {
  return _getDesiredOutputBinding(workItem).desiredOutputs;
}

function _workItemMode(workItem, metadata = null) {
  const mode = String(metadata?.mode || workItem?.mode || "").trim().toLowerCase();
  return mode || "build";
}

function _getDesiredOutputBinding(workItem) {
  try {
    const metadata = workItem?.metadata_json ? JSON.parse(workItem.metadata_json) : {};
    const hints = metadata?.intake_hints && typeof metadata.intake_hints === "object" ? metadata.intake_hints : {};
    const desiredOutputs = Array.isArray(hints.desired_outputs)
      ? hints.desired_outputs.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean)
      : [];
    const rawSource = String(hints.desired_outputs_source || "").trim().toLowerCase();
    const source = VALID_OUTPUT_SOURCES.has(rawSource)
      ? rawSource
      : (rawSource ? "inferred" : "legacy");
    return {
      desiredOutputs,
      source,
      metadata,
      hints,
      workItemMode: _workItemMode(workItem, metadata),
    };
  } catch {
    return { desiredOutputs: [], source: "inferred", metadata: {}, hints: {}, workItemMode: "build" };
  }
}

function _jobSatisfiesDesiredOutput(job, output, payload = null, workItem = null) {
  if (!job || job.status !== "succeeded") return false;
  const parsedPayload = payload || parseJobPayload(job);
  const taskMode = parsedPayload.task_mode || "code";
  let metadataMode = "";
  try {
    const metadata = parseJsonObject(workItem?.metadata_json);
    metadataMode = String(metadata?.mode || "").trim().toLowerCase();
  } catch {
    metadataMode = "";
  }
  const workItemMode = String(metadataMode || workItem?.mode || "").trim().toLowerCase();
  switch (output) {
    case "repo":
      return job.job_type === "promote" || (DEV_ROLE_JOB_TYPES.has(job.job_type) && taskMode === "code");
    case "artifact":
      return job.job_type === "artificer" && taskMode !== "code";
    case "question_only":
      return job.job_type === "human_input"
        || ((job.job_type === "research" || job.job_type === "summarize") && workItemMode === "question");
    default:
      return false;
  }
}

function _planShapeIsTerminalCodeOnly(jobs = []) {
  const outputJobs = (Array.isArray(jobs) ? jobs : [])
    .filter((candidate) => MUTATING_JOB_TYPES.has(candidate?.job_type));
  if (outputJobs.length === 0) return false;
  if (outputJobs.some((candidate) => candidate.job_type === "artificer" || candidate.job_type === "promote")) return false;
  return outputJobs.every((candidate) => {
    const payload = parseJobPayload(candidate);
    const taskMode = String(payload.task_mode || "code").trim().toLowerCase();
    return DEV_ROLE_JOB_TYPES.has(candidate.job_type) && taskMode === "code";
  });
}

function _correctInferredDesiredOutputsToRepo(workItem, binding, missing = []) {
  if (!workItem?.id || !binding?.metadata || !binding?.hints) return false;
  try {
    const nextMetadata = {
      ...binding.metadata,
      intake_hints: {
        ...binding.hints,
        desired_outputs: ["repo"],
        desired_outputs_source: "inferred",
        previous_desired_outputs: binding.desiredOutputs,
      },
    };
    updateWorkItemMetadata(workItem.id, nextMetadata);
    logEvent({
      work_item_id: workItem.id,
      event_type: EVENT_TYPES.WORK_ITEM_INTAKE_HINTS_CORRECTED,
      actor_type: EVENT_ACTORS.ASSESSOR,
      message: `Corrected inferred desired_outputs from [${binding.desiredOutputs.join(", ")}] to [repo]`,
      event_json: JSON.stringify({
        previous_desired_outputs: binding.desiredOutputs,
        desired_outputs: ["repo"],
        missing,
        reason: "inferred_output_contract_impossible_for_terminal_code_plan",
      }),
    });
    return true;
  } catch (err) {
    log.warn("assessor", "Failed to correct inferred desired_outputs metadata", {
      workItemId: workItem.id,
      error: err?.message || String(err),
    });
    return false;
  }
}

function _shouldReplanForDesiredOutputs(job, verdict) {
  if (!job || verdict?.verdict !== "pass") return null;
  const workItem = getWorkItem(job.work_item_id);
  const binding = _getDesiredOutputBinding(workItem);
  const desiredOutputs = binding.desiredOutputs;
  if (desiredOutputs.length === 0) return null;

  const jobs = listJobsByWorkItem(job.work_item_id);
  const terminal = new Set(TERMINAL_JOB_STATUSES);
  const liveDependents = getDependents(job.id)
    .map((dep) => getJob(dep.job_id))
    .filter((depJob) => depJob && !terminal.has(depJob.status));
  if (liveDependents.length > 0) return null;

  const otherActiveJobs = jobs.filter((candidate) => candidate.id !== job.id && !terminal.has(candidate.status));
  if (otherActiveJobs.length > 0) return null;

  const currentPayload = parseJobPayload(job);
  const satisfied = new Set();
  for (const candidate of jobs) {
    if (candidate.id === job.id) {
      const synthetic = { ...candidate, status: "succeeded" };
      for (const output of desiredOutputs) {
        if (_jobSatisfiesDesiredOutput(synthetic, output, currentPayload, workItem)) satisfied.add(output);
      }
      continue;
    }
    for (const output of desiredOutputs) {
      if (_jobSatisfiesDesiredOutput(candidate, output, null, workItem)) satisfied.add(output);
    }
  }
  const missing = desiredOutputs.filter((output) => !satisfied.has(output));
  if (missing.length === 0) return null;
  const hardEnforced = binding.source === "explicit"
    || binding.source === "legacy"
    || OUTPUT_CONTRACT_WI_MODES.has(binding.workItemMode);
  if (!hardEnforced) {
    if (binding.source === "inferred" && missing.includes("artifact") && _planShapeIsTerminalCodeOnly(jobs)) {
      return {
        action: "metadata_correction",
        desiredOutputs,
        missing,
        currentPayload,
        source: binding.source,
        corrected: _correctInferredDesiredOutputsToRepo(workItem, binding, missing),
      };
    }
    return null;
  }

  return {
    action: "replan",
    desiredOutputs,
    missing,
    currentPayload,
    source: binding.source,
  };
}

export function prepareVerdictForDispatch(job, verdict, { assessedCommitHash: currentAssessedCommitHash, projectDir = null } = {}) {
  const workItem = getWorkItem(job.work_item_id);
  const desiredOutputs = _getDesiredOutputs(workItem);
  // Preserve the reviewer decision only after deterministic verification and
  // scope checks. Model confidence policies do not supersede that review.
  const reviewedPass = isAuthoritativeFinalReviewPass(job, verdict);
  const payload = parseJobPayload(job);
  let prepared = {
    ...verdict,
    human_questions: sanitizeHumanQuestions(verdict?.human_questions, {
      context: [verdict?.raw, ...(Array.isArray(verdict?.reasons) ? verdict.reasons : [])].join("\n"),
    }),
  };

  if (_isLikelyArtifactRouteMismatch(job, prepared)) {
    prepared = {
      ...prepared,
      verdict: "needs_replan",
      reasons: [
        "Automatic route correction: this task was enforced as image artifact mode, but the scoped outputs and task spec require repo/frontend code deliverables.",
        ...(prepared.reasons || []),
      ],
      human_questions: [],
    };
  }

  const outputGap = _shouldReplanForDesiredOutputs(job, prepared);
  if (outputGap?.action === "metadata_correction") {
    prepared = outputGap.corrected
      ? {
          ...prepared,
          reasons: [
            `Automatically corrected inferred terminal output hint from [${outputGap.desiredOutputs.join(", ")}] to [repo]; the successful code-only plan satisfies the corrected objective.`,
            ...(prepared.reasons || []),
          ],
          human_questions: [],
        }
      : {
          ...prepared,
          verdict: "needs_replan",
          reasons: [
            "Could not persist the deterministic inferred-output correction; replanning is required.",
            ...(prepared.reasons || []),
          ],
          human_questions: [],
        };
  } else if (outputGap) {
    prepared = {
      ...prepared,
      verdict: "needs_replan",
      reasons: [
        `Intermediate output only: work item still requires terminal output(s) [${outputGap.missing.join(", ")}].`,
        ...(prepared.reasons || []),
      ],
    };
  }

  // Scope the receipt lookup to the assessed commit: stale receipts from
  // earlier attempts must not describe this attempt's reworked code.
  // A no-change assessment verifies an existing HEAD without creating an
  // implementation commit. Its caller supplies the exact state verified in
  // this invocation; only legacy callers fall back to implementation history.
  const assessedCommitHash = currentAssessedCommitHash !== undefined
    ? currentAssessedCommitHash
    : [...getAttempts(job.id)].reverse().find((attempt) => attempt.commit_hash)?.commit_hash || null;
  const assessedReceipt = latestTestReceiptDelta(job.id, { commitHash: assessedCommitHash });
  const scopedVerification = latestScopedCheckVerification(job.id, assessedCommitHash);
  const canonicalVerification = latestCanonicalVerification(job.id, assessedCommitHash);
  prepared = capVerdictForDeterministicTestRegression(prepared, assessedReceipt);
  prepared = capVerdictForChangedTestFailure(prepared, assessedReceipt);
  prepared = capVerdictForNonDiscriminatingTestFailure(prepared, assessedReceipt);
  const canonicalOutcome = canonicalVerification?.verification_outcome
    || (canonicalVerification ? verificationOutcome({ ...canonicalVerification, phase: "post_change" }) : null);
  if (prepared.verdict === "pass" && canonicalOutcome?.type === "product_failed") {
    prepared = overrideReviewerVerdict(prepared, { ...prepared, verdict: "fail" }, [
      `Required repository verification failed for the assessed commit: ${canonicalVerification.command}`,
    ]);
  }
  prepared = capVerdictForVerificationInfrastructure(prepared, assessedReceipt, payload, { projectDir });
  prepared = capVerdictForHighRiskVerificationGap(
    prepared,
    payload,
    assessedReceipt,
    scopedVerification,
    assessedCommitHash,
    canonicalVerification,
    { projectDir },
  );
  prepared = capVerdictForFailedUnitTestRuns(prepared, failedUnitTestRunsAtCommit(job.id, assessedCommitHash));
  prepared = replanFailedBlockedRecoveryRetry(job, prepared, payload);
  prepared = replanExhaustedFixChain(job, prepared, payload);

  // Semantic review authority never bypasses deterministic verification.
  if (reviewedPass) return { verdict: prepared, desiredOutputs };

  const normalizedPassConfidence = normalizeAssessorConfidence(prepared.confidence, {
    fallback: "medium",
    allowNone: true,
  });
  if (prepared.verdict === "pass" && normalizedPassConfidence === "low") {
    prepared = {
      ...prepared,
      verdict: "needs_review",
      confidence: "low",
      _assessment_confidence_review: true,
      reasons: [
        "A low-confidence pass is non-terminal and requires one stronger automatic assessment.",
        ...(Array.isArray(prepared.reasons) ? prepared.reasons : []),
      ],
    };
  }

  const configuredPassConfidenceFloor = normalizeAssessorConfidence(payload?._assess_pass_confidence_floor, {
    fallback: null,
    allowNone: true,
  });
  let passConfidenceFloor = configuredPassConfidenceFloor;
  if (prepared.verdict === "pass") {
    const receiptPolicy = RECEIPT_CONFIDENCE_POLICY[assessedReceipt.delta] || null;
    if (receiptPolicy) {
      if (configuredPassConfidenceFloor === "high") passConfidenceFloor = receiptPolicy.high_floor;
      // The assessor's rating is capped independently of the configured
      // floor; no receipt may raise a rating that was already below it.
      const assessorConfidence = normalizeAssessorConfidence(prepared.confidence, {
        fallback: "medium",
        allowNone: true,
      }) || "none";
      const confidenceCap = ASSESSOR_CONFIDENCE_RANK[assessorConfidence] > ASSESSOR_CONFIDENCE_RANK[receiptPolicy.ceiling]
        ? { confidence: receiptPolicy.ceiling, assessor_reported_confidence: prepared.confidence }
        : {};
      prepared = {
        ...prepared,
        ...confidenceCap,
        reasons: [
          receiptPolicy.high_floor === receiptPolicy.ceiling
            ? `Deterministic test receipt delta ${assessedReceipt.delta} cannot support high confidence; the rating ceiling and any high pass confidence floor are capped at ${receiptPolicy.ceiling}.`
            : `Deterministic test receipt delta ${assessedReceipt.delta} cannot support high confidence; the rating ceiling is capped at ${receiptPolicy.ceiling}, and a high pass confidence floor still stands.`,
          ...(prepared.reasons || []),
        ],
      };
    }
  }
  if (prepared.verdict === "pass" && passConfidenceFloor) {
    const confidence = normalizeAssessorConfidence(prepared.confidence, { fallback: "medium", allowNone: true }) || "none";
    if ((ASSESSOR_CONFIDENCE_RANK[confidence] ?? -1) < ASSESSOR_CONFIDENCE_RANK[passConfidenceFloor]) {
      prepared = {
        ...prepared,
        verdict: "needs_review",
        confidence,
        _assessment_confidence_review: true,
        reasons: [
          `Deterministic assessment policy requires ${passConfidenceFloor} confidence to pass this risk profile; assessor returned ${confidence}.`,
          ...(prepared.reasons || []),
        ],
      };
    }
  }

  return { verdict: prepared, desiredOutputs };
}

function _buildIntermediateReportPayload(job, desiredOutputs = []) {
  const artifactRoot = `${artifactsDir(wiScopeId(job.work_item_id)).replace(/\\/g, "/").replace(/\/+$/, "")}/task-${job.id}-replan-report`;
  const reportPath = `${artifactRoot}/report.md`;
  return {
    task_spec: [
      `Investigate and document intermediate evidence for "${job.title}".`,
      `Write a markdown report at ${reportPath} with commands run, observations, blockers, and any evidence that should feed the next plan.`,
      `This is not terminal completion. The work item still requires: ${desiredOutputs.join(", ")}.`,
    ].join("\n"),
    task_mode: "report",
    output_root: artifactRoot,
    files_to_modify: [],
    files_to_create: [reportPath],
    files_to_delete: [],
    create_roots: [artifactRoot],
    success_criteria: [
      "A markdown report is written with concrete evidence from the attempted verification step",
      "The report captures blockers, commands, and observations for the next planner pass",
    ],
    _planner_set_files: true,
  };
}


function _mergeFixEditableScope(existingFiles = [], createFiles = []) {
  return [...new Set([
    ...(Array.isArray(existingFiles) ? existingFiles : []),
    ...(Array.isArray(createFiles) ? createFiles : []),
  ].filter(Boolean))];
}

function _normalizeFixTitle(title = "") {
  const raw = String(title || "").trim().replace(/^(fix:\s*)+/i, "");
  return raw ? `Fix: ${raw}` : "Fix";
}

function _artifactOutputNameForDest(dest, basenameCounts, usedNames) {
  const normalized = String(dest || "").replace(/\\/g, "/");
  const basename = path.posix.basename(normalized);
  const dirname = path.posix.dirname(normalized);
  let candidate = basename;
  if ((basenameCounts.get(basename) || 0) > 1) {
    const prefix = String(dirname === "." ? "root" : dirname)
      .replace(/[^a-zA-Z0-9._-]+/g, "__")
      .replace(/^\.+/, "")
      .replace(/\.+$/, "")
      || "root";
    candidate = `${prefix}__${basename}`;
  }

  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }

  const ext = path.posix.extname(candidate);
  const stem = ext ? candidate.slice(0, -ext.length) : candidate;
  let suffix = 2;
  while (usedNames.has(`${stem}-${suffix}${ext}`)) suffix++;
  candidate = `${stem}-${suffix}${ext}`;
  usedNames.add(candidate);
  return candidate;
}

function _looksLikeStructuredDataRepoTransformRecovery({
  job = null,
  originalFiles = [],
  originalCreateFiles = [],
  taskSpec = "",
  fixInstructions = "",
  assessorFeedback = [],
} = {}) {
  if (!job || (job.job_type !== "dev" && job.job_type !== "fix")) return false;
  if (!Array.isArray(originalFiles) || originalFiles.length === 0) return false;
  if (Array.isArray(originalCreateFiles) && originalCreateFiles.length > 0) return false;

  const structuredExts = new Set([".json", ".csv", ".tsv", ".txt"]);
  const allStructured = originalFiles.every((file) => structuredExts.has(path.posix.extname(String(file || "").replace(/\\/g, "/")).toLowerCase()));
  if (!allStructured) return false;

  const text = [
    job.title || "",
    taskSpec || "",
    fixInstructions || "",
    ...(Array.isArray(assessorFeedback) ? assessorFeedback : []),
  ].join("\n").toLowerCase();

  const transformVerb = /\b(regenerate|reformat|transform|normalize|merge|compile|synthesize|consolidate|reshape|rewrite|refresh|backfill)\b/.test(text);
  const dataNoun = /\b(data|dataset|json|csv|records?|entries|rows|contacts?|offices?|officials?)\b/.test(text);
  const codeIntent = /\b(function|class|api|endpoint|schema|frontend|html|css|javascript|sql|migration|test file|unit test|integration test)\b/.test(text);
  return transformVerb && dataNoun && !codeIntent;
}

function _buildStructuredDataArtifactFixPlan(job, {
  title = "",
  fixInstructions = "",
  assessorFeedback = [],
  originalFiles = [],
  originalCreateRoots = [],
  originalSuccessCriteria = [],
} = {}) {
  const artifactRoot = artifactsDir(wiScopeId(job.work_item_id)).replace(/\\/g, "/");
  const normalizedFiles = originalFiles.map((dest) => String(dest || "").replace(/\\/g, "/")).filter(Boolean);
  const basenameCounts = new Map();
  for (const dest of normalizedFiles) {
    const basename = path.posix.basename(dest);
    basenameCounts.set(basename, (basenameCounts.get(basename) || 0) + 1);
  }
  const usedOutputNames = new Set();
  const outputs = normalizedFiles.map((dest) => {
    const artifactName = _artifactOutputNameForDest(dest, basenameCounts, usedOutputNames);
    return {
      dest,
      artifactName,
      outputFile: path.posix.join(artifactRoot, artifactName),
    };
  });
  const outputFiles = outputs.map((output) => output.outputFile);
  const mappings = outputs.map(({ artifactName, dest }) => ({
    pattern: artifactName,
    dest,
    destination_type: "file",
  }));

  return {
    artifactTitle: _normalizeFixTitle(title || job.title),
    artifactPayload: {
      original_job_id: job.id,
      original_title: job.title,
      task_spec: [
        fixInstructions || assessorFeedback.join("\n") || `Repair ${job.title}`,
        "",
        "This is a structured-data transform task. Produce the corrected dataset as artifact output, then let the deterministic promote step copy it into the repo.",
        "Write these output files exactly:",
        ...outputFiles.map((file) => `- ${file}`),
      ].filter(Boolean).join("\n"),
      assessor_feedback: assessorFeedback,
      task_mode: "content",
      output_root: artifactRoot,
      files_to_modify: [],
      files_to_create: outputFiles,
      files_to_delete: [],
      create_roots: mergeUniquePaths([artifactRoot], originalCreateRoots),
      success_criteria: Array.isArray(originalSuccessCriteria) ? originalSuccessCriteria : [],
      _planner_set_files: true,
    },
    promoteTitle: `Promote: ${_normalizeFixTitle(title || job.title).replace(/^Fix:\s*/i, "")}`,
    promotePayload: {
      mappings,
      source_dir: artifactRoot,
      files_to_modify: normalizedFiles,
      create_roots: _parentDirs(originalFiles),
      success_criteria: Array.isArray(originalSuccessCriteria) ? originalSuccessCriteria : [],
    },
  };
}

function _queueInternalAssessmentRetry(
  job,
  verdict,
  retryReason,
  {
    maxRetries = getAssessmentInternalRetryLimit(),
    leaseToken = null,
    recordAssessorVerdict = null,
    assessmentModelTier = null,
    clarifyReview = false,
  } = {},
) {
  const freshJob = getJob(job.id) || job;
  if (Number(freshJob.assessment_attempt_count || 0) >= Math.max(1, Number(freshJob.assessment_max_attempts || 3))) return false;
  const retryCount = countInternalAssessmentRetries(job.id);
  if (retryCount >= maxRetries) return false;
  let payload = {};
  try {
    payload = freshJob?.payload_json
      ? (typeof freshJob.payload_json === "string" ? JSON.parse(freshJob.payload_json) : { ...freshJob.payload_json })
      : {};
  } catch (err) {
    const message = err?.message || String(err);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.JOB_ASSESSMENT_RETRY_PAYLOAD_PARSE_FAILED,
      actor_type: EVENT_ACTORS.ASSESSOR,
      message: `Skipped internal assessment retry because job payload JSON is invalid: ${message}`,
    });
    log.warn("assessor", "Skipped internal assessment retry due to invalid job payload JSON", {
      jobId: job.id,
      workItemId: job.work_item_id,
      error: message,
    });
    return false;
  }
  // Inline parse recovery and provider escalation can already have used the
  // top tier while the planned payload still says cheap.
  const previousTier = resolveAssessmentExecution({ payload, modelTier: assessmentModelTier }).modelTier;
  const previousCall = getAgentCalls(job.id).filter(call => ["assessor", "final_reviewer"].includes(call.role)).at(-1);
  const retryTier = nextAssessmentTier(previousTier, { resolveModel: previousCall?.provider
    ? tier => tierModelName(tier, { role: "assessor", providerName: previousCall.provider }) : null });
  if (clarifyReview && payload._assess_review_correction === true) return false;
  if (retryTier === previousTier && !clarifyReview) return false;
  payload._assess_only = true;
  if (clarifyReview) payload._assess_review_correction = true;
  payload[ASSESSMENT_INTERNAL_RETRIES_PAYLOAD_KEY] = retryCount + 1;
  payload._assess_model_tier = retryTier;
  // A corrective reread at the same tier keeps an explicit model selection.
  // Only a tier escalation invalidates the old model override.
  if (retryTier !== previousTier) delete payload._assess_model_name;
  const queued = runInTransaction(() => {
    const changed = updateJobStatus(
      job.id,
      "queued",
      leaseToken != null ? { leaseToken } : {},
    );
    if (!changed) return false;
    updateJobPayload(job.id, JSON.stringify(payload));
    if (typeof recordAssessorVerdict === "function" && !recordAssessorVerdict()) {
      throw new Error(`Unable to record assessor verdict for job #${job.id} before internal retry`);
    }
    return true;
  });
  if (!queued) return false;
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.JOB_ASSESSMENT_INTERNAL_RETRY,
    actor_type: EVENT_ACTORS.ASSESSOR,
    message: `Assessment retry ${retryCount + 1}/${maxRetries} (${previousTier} -> ${retryTier}): ${retryReason}`,
    event_json: JSON.stringify({
      retry: retryCount + 1,
      maxRetries,
      retryReason,
      previous_model_tier: previousTier,
      model_tier: retryTier,
    }),
  });
  log.info("assessor", "Queued internal assessment retry", {
    jobId: job.id,
    workItemId: job.work_item_id,
    retryCount: retryCount + 1,
    maxRetries,
    retryReason,
    previousTier,
    retryTier,
  });
  return true;
}

export function __testQueueInternalAssessmentRetry(job, verdict, retryReason, opts = {}) {
  assertTestContext("__testQueueInternalAssessmentRetry");
  return _queueInternalAssessmentRetry(job, verdict, retryReason, opts);
}

export function __testNextAssessmentRetryTier(currentTier) {
  return _nextAssessmentRetryTier(currentTier);
}

function _sanitizeScopedFixPaths(paths = [], label = "path") {
  const kept = [];
  for (let i = 0; i < (Array.isArray(paths) ? paths.length : 0); i++) {
    const raw = paths[i];
    const err = validateScopedPath(raw, `${label}[${i}]`);
    if (!err) kept.push(String(raw).replace(/\\/g, "/"));
  }
  return mergeUniquePaths(kept);
}


function _parentDirs(paths = []) {
  const dirs = [];
  for (const relPath of paths) {
    const normalized = String(relPath || "").replace(/\\/g, "/");
    const idx = normalized.lastIndexOf("/");
    if (idx > 0) dirs.push(normalized.slice(0, idx));
  }
  return [...new Set(dirs)];
}

const INFERRED_SCOPE_BARE_FILENAMES = new Set([
  ".dockerignore",
  ".editorconfig",
  ".env",
  ".env.example",
  ".eslintignore",
  ".eslintrc",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".prettierrc",
  "dockerfile",
  "gemfile",
  "makefile",
  "procfile",
  "readme",
  "version",
]);

function _looksLikeScopedFilePath(value = "") {
  const normalized = String(value || "").trim().replace(/\\/g, "/");
  if (!normalized || normalized.includes(":id")) return false;
  if (/\s/.test(normalized)) return false;
  if (/^[A-Za-z]+:/.test(normalized) && !/^[A-Za-z]:\//.test(normalized)) return false;
  if (/^(git|npm|node|python|php|bash|sh)\b/i.test(normalized)) return false;
  if (normalized.includes("HEAD:")) return false;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1];
  if (!base || base.startsWith(":")) return false;
  const baseLower = base.toLowerCase();
  if (INFERRED_SCOPE_BARE_FILENAMES.has(baseLower)) return true;
  if (!/\.[A-Za-z0-9_-]{1,12}$/.test(base)) return false;
  if (!normalized.includes("/") && !INFERRED_SCOPE_BARE_EXTENSIONS.has(path.posix.extname(baseLower))) {
    return false;
  }
  return true;
}

function _normalizeInferredScopeCandidate(value = "") {
  const normalized = String(value || "")
    .trim()
    .replace(/^\[REDACTED:[^\]]+\]\//i, "")
    .replace(/\\/g, "/");
  // Assessor evidence often links to an absolute file inside a Posse
  // worktree. The generic token regex cannot retain the leading slash, so the
  // link target otherwise looks like a new repo-relative `tmp/...` path and
  // falsely expands a one-shot fix scope. Collapse only the known worktree
  // layout back to the path inside that worktree.
  const worktreePath = normalized.match(/(?:^|\/)\.posse-worktrees\/[^/]+\/(.+)$/i);
  return worktreePath?.[1] || normalized;
}

export function _extractScopedPathsFromInstructions(text = "") {
  const source = String(text || "");
  if (!source.trim()) {
    return { files_to_modify: [], files_to_create: [], create_roots: [] };
  }

  const candidates = new Set();
  for (const match of source.matchAll(/(?:\[REDACTED:[^\]]+\]\/|(?:[A-Za-z]:)?[^\s"'`]*\/)?\.posse-worktrees\/[^/\s"'`]+\/([^\s"'`)\]}]+)/gi)) {
    const value = _normalizeInferredScopeCandidate(match[0]);
    if (_looksLikeScopedFilePath(value)) candidates.add(value);
  }
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const value = _normalizeInferredScopeCandidate(match[1]);
    if (_looksLikeScopedFilePath(value)) candidates.add(value);
  }
  for (const match of source.matchAll(/(?<![\w./-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\b/g)) {
    const value = _normalizeInferredScopeCandidate(match[1]);
    if (_looksLikeScopedFilePath(value)) candidates.add(value);
  }

  const files_to_create = [];
  const files_to_modify = [];

  for (const candidate of candidates) {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const optionalWrappedPath = `[ \\t"'\\x60]*${escaped}[ \\t"'\\x60]*`;
    const createRe = new RegExp(`(?:create|write|generate)(?:\\s+(?:a\\s+new\\s+file|the\\s+file|file))?\\s+${optionalWrappedPath}`, "i");
    const createAfterRe = new RegExp(`${optionalWrappedPath}(?:\\s+|:\\s*)(?:must\\s+be\\s+created|should\\s+be\\s+created|does\\s+not\\s+exist|is\\s+missing)\\b`, "i");
    const modifyRe = new RegExp(`(?:add|remove|delete|revert|rollback|undo|update|modify|edit|resize|cleanup|clean\\s+up)(?:\\s+(?:any\\s+changes\\s+made\\s+to|the\\s+file|file|tests?\\s+in))?\\s+${optionalWrappedPath}`, "i");
    const modifyAfterRe = new RegExp(`${optionalWrappedPath}.*(?:must\\s+be\\s+deleted|should\\s+be\\s+deleted|must\\s+be\\s+removed|should\\s+be\\s+removed|must\\s+be\\s+restored|should\\s+be\\s+restored|rollback|revert|deleted|removed)`, "i");

    let inferredCreate = createRe.test(source) || createAfterRe.test(source);
    let inferredModify = modifyRe.test(source) || modifyAfterRe.test(source)
      || new RegExp(`${escaped}(?:\\(\\d+,\\d+\\)|:\\d+:\\d+).*\\berror\\b`, "i").test(source);

    if (!inferredCreate && !inferredModify) {
      const lowerSource = source.toLowerCase();
      const lowerCandidate = candidate.toLowerCase();
      const idx = lowerSource.indexOf(lowerCandidate);
      if (idx >= 0) {
        const lineStart = lowerSource.lastIndexOf("\n", idx) + 1;
        const nextLine = lowerSource.indexOf("\n", idx + lowerCandidate.length);
        const lineEnd = nextLine < 0 ? lowerSource.length : nextLine;
        const windowStart = Math.max(lineStart, idx - 80);
        const windowEnd = Math.min(lineEnd, idx + lowerCandidate.length + 80);
        const context = lowerSource.slice(windowStart, windowEnd);
        inferredCreate = /\b(create|new file|write|generate)\b/.test(context) && !/\b(?:property|member|symbol|export)\b/.test(context);
        inferredModify = /\b(add|remove|delete|revert|rollback|undo|update|modify|edit|resize|cleanup|clean up|deleted|removed)\b/.test(context);
      }
    }

    if (inferredCreate && inferredModify) {
      if (/\b(add\s+tests?\s+in|modify|update|edit|remove|delete|revert|rollback|undo|cleanup|clean up)\b/i.test(source)) {
        inferredCreate = false;
      }
    }

    if (inferredCreate) {
      files_to_create.push(candidate);
      continue;
    }
    if (inferredModify) {
      files_to_modify.push(candidate);
    }
  }

  return {
    files_to_modify: mergeUniquePaths(files_to_modify),
    files_to_create: mergeUniquePaths(files_to_create),
    create_roots: _parentDirs(files_to_create),
  };
}

function _inferDeletionTargetsFromPayload(job, payload = {}) {
  const sources = [
    job?.title || "",
    payload?.task_spec || "",
    payload?.fix_instructions || "",
    ...(Array.isArray(payload?.success_criteria) ? payload.success_criteria : []),
    ...(Array.isArray(payload?.assessor_feedback) ? payload.assessor_feedback : []),
  ];
  const found = new Set();
  for (const source of sources) {
    const inferred = _extractScopedPathsFromInstructions(source);
    for (const candidate of inferred.files_to_modify) {
      found.add(candidate);
    }
  }
  return [...found];
}



//  Failure history helpers

function _safeParseJson(str) {
  if (!str) return null;
  try { return JSON.parse(str); } catch { return null; }
}

/**
 * Build a human-readable failure history for a work item.
 * Shows each failed job with its attempt errors and assessor reasons,
 * so the human can actually diagnose what's going wrong.
 */
function _buildFailureHistory(workItemId) {
  try {
    const jobs = listJobsByWorkItem(workItemId);
    const failedJobs = listUnresolvedActionableFailures(jobs);

    // Grab assessor events for this WI
    const assessEvents = getEventsByWorkItem(workItemId, 200)
      .filter(e => e.event_type === "job.assessed");
    const verdictsByJob = new Map();
    for (const ev of assessEvents) {
      const parsed = _safeParseJson(ev.event_json);
      if (parsed && ev.job_id) {
        if (!verdictsByJob.has(ev.job_id)) verdictsByJob.set(ev.job_id, []);
        verdictsByJob.get(ev.job_id).push(parsed);
      }
    }

    const lines = [];
    for (const fj of failedJobs.slice(-8)) { // last 8 failures max
      const attempts = getAttempts(fj.id);
      const failed = attempts.filter(a => a.status === "failed");
      const verdicts = verdictsByJob.get(fj.id) || [];
      const assessorReasons = verdicts
        .filter(v => v.verdict === "fail")
        .flatMap(v => v.reasons || []);

      lines.push(`[${fj.job_type}] #${fj.id} "${fj.title}" (${fj.status}, ${failed.length} failed attempts)`);

      // Show each attempt's error
      for (const a of failed.slice(-3)) {
        const err = (a.error_text || "no error text").split("\n")[0].slice(0, 200);
        lines.push(`  attempt ${a.attempt_number} (${a.model_name || "default"}): ${err}`);
      }

      // Show assessor feedback
      if (assessorReasons.length > 0) {
        lines.push(`  assessor: ${assessorReasons.slice(0, 3).join("; ")}`);
      }

      lines.push(""); // blank line between jobs
    }

    return lines.join("\n").slice(0, 3000) || "No failure details available.";
  } catch (err) {
    return `(Error building failure history: ${err.message})`;
  }
}

/**
 * Walk the fix chain (job  parent  parent...) to show what each
 * fix cycle tried and why it failed. Helps human see the progression.
 */
function _buildFixChainHistory(job) {
  try {
    const chain = [];
    let current = job;
    while (current) {
      const attempts = getAttempts(current.id);
      const failed = attempts.filter(a => a.status === "failed");
      const payload = _safeParseJson(current.payload_json);

      const entry = {
        id: current.id,
        type: current.job_type,
        title: current.title,
        errors: failed.slice(-2).map(a =>
          (a.error_text || "").split("\n")[0].slice(0, 150)
        ),
        fixInstructions: payload?.fix_instructions?.slice(0, 200) || null,
        assessorFeedback: payload?.assessor_feedback?.slice(0, 3) || null,
      };
      chain.unshift(entry); // oldest first

      if (!current.parent_job_id) break;
      current = getJob(current.parent_job_id);
      if (chain.length > 5) break; // safety cap
    }

    return chain.map((c, i) => {
      const lines = [`${i + 1}. [${c.type}] #${c.id} "${c.title}"`];
      if (c.fixInstructions) lines.push(`   Fix instructions: ${c.fixInstructions}`);
      if (c.assessorFeedback) lines.push(`   Assessor said: ${c.assessorFeedback.join("; ")}`);
      if (c.errors.length > 0) lines.push(`   Errors: ${c.errors.join("  ")}`);
      return lines.join("\n");
    }).join("\n\n").slice(0, 3000) || "No chain history available.";
  } catch (err) {
    return `(Error building fix chain: ${err.message})`;
  }
}

export {
  _buildFailureHistory as buildFailureHistory,
  _buildFixChainHistory as buildFixChainHistory,
  _buildIntermediateReportPayload as buildIntermediateReportPayload,
  _buildStructuredDataArtifactFixPlan as buildStructuredDataArtifactFixPlan,
  _getDesiredOutputs as getDesiredOutputs,
  inferGeneratedArtifactDeletionTargets,
  _inferDeletionTargetsFromPayload as inferDeletionTargetsFromPayload,
  _isLikelyArtifactRouteMismatch as isLikelyArtifactRouteMismatch,
  _logBadInput as logBadInput,
  _looksLikeStructuredDataRepoTransformRecovery as looksLikeStructuredDataRepoTransformRecovery,
  _mergeFixEditableScope as mergeFixEditableScope,
  mergeUniquePaths as mergeUniquePaths,
  _normalizeFixTitle as normalizeFixTitle,
  _parentDirs as parentDirs,
  _queueInternalAssessmentRetry as queueInternalAssessmentRetry,
  _sanitizeScopedFixPaths as sanitizeScopedFixPaths,
  _shouldReplanForDesiredOutputs as shouldReplanForDesiredOutputs,
};
