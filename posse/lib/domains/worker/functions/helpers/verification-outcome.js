// Canonical verification result vocabulary. Existing runners retain their
// wire-level `status` fields for compatibility; this adapter gives every path
// one typed decision model so infrastructure cannot masquerade as a product
// regression.
import { requiresTestVerification } from "../../../settings/functions/test-strictness.js";
import { PERMISSIVE_TEST_OUTCOMES } from "../../../../catalog/verification.js";
import { isUnrunnableTestReason } from "../../../verification/functions/test-capability-reasons.js";

export function isUnrunnableTestResult(value) {
  if (!value || value.required === true) return false;
  const children = value.check_runs || value.file_results || value.results;
  if (Array.isArray(children) && children.length) {
    return children.some(isUnrunnableTestResult)
      && children.every((child) => child.status === "passed" || isUnrunnableTestResult(child));
  }
  return value.status !== "passed" && isUnrunnableTestReason(value.reason || value.validation_error);
}

export const VERIFICATION_OUTCOME_SCHEMA_VERSION = 1;

const INFRASTRUCTURE_OUTCOMES = new Set([
  "dependency_unavailable",
  "runner_unavailable",
  "side_effect_detected",
  "timed_out",
]);

function outcomeType(value = {}) {
  const status = String(value?.status || "").trim().toLowerCase();
  const reason = String(value?.reason || "").trim().toLowerCase();
  const phase = String(value?.phase || "").trim().toLowerCase();
  if (status === "passed") return "passed";
  if (status === "skipped") return "no_applicable_suite";
  if (status === "timed_out") return "timed_out";
  if (status === "cancelled") return "cancelled";
  if (status === "side_effect_detected") return "side_effect_detected";
  if (["rejected", "invalid_test_plan", "unsafe_command"].includes(status)) {
    return status === "unsafe_command" ? "unsafe_command" : "invalid_plan";
  }
  if (reason.includes("dependency_unavailable") || status === "dependency_unavailable") {
    return "dependency_unavailable";
  }
  if (["infrastructure_error", "unavailable", "runner_unavailable"].includes(status)) {
    return "runner_unavailable";
  }
  // Scoped checks that already fail at the pre-change commit are the same
  // debt a failing frozen baseline is: not attributable to the change.
  if (status === "baseline_debt") return "baseline_debt";
  if (status === "failed") return phase === "baseline" || value?.baseline_attribution?.debt_only === true ? "baseline_debt" : "product_failed";
  return "runner_unavailable";
}

export function verificationOutcome(value = {}, {
  comparison = "not_comparable",
  evidence = null,
} = {}) {
  // A timeout stays a timeout even where the base run passed: a flake, never
  // a product failure (Mason 2026-12-14).
  const type = comparison === "persistent" && value?.status === "failed"
    ? "baseline_debt" : outcomeType(value);
  const infrastructure = INFRASTRUCTURE_OUTCOMES.has(type);
  const actionability = type === "side_effect_detected"
    ? "repository_cleanup"
    : infrastructure
      ? "infrastructure"
      : type === "product_failed"
      ? "implementation"
      : ["invalid_plan", "unsafe_command"].includes(type)
        ? "configuration"
        : "none";
  return Object.freeze({
    schema_version: VERIFICATION_OUTCOME_SCHEMA_VERSION,
    type,
    actionability,
    retry_class: infrastructure ? "verification_infrastructure" : "none",
    comparison,
    evidence: evidence || {
      status: value?.status || null,
      reason: value?.reason || null,
      exit_code: value?.exit_code ?? value?.code ?? null,
      failure_fingerprint: value?.failure_fingerprint || null,
    },
  });
}

export function isVerificationInfrastructureOutcome(value) {
  const type = typeof value === "string"
    ? value
    : value?.verification_outcome?.type || verificationOutcome(value).type;
  return INFRASTRUCTURE_OUTCOMES.has(String(type || ""));
}

/**
 * A run that timed out and in which nothing ran and failed outright: a flake
 * (Mason 2026-12-14). It never blocks, whatever the strictness or the check's
 * requirement, and is reported as timed out, apart from unavailable runs.
 */
export function isTimedOutTestResult(value) {
  if (value?.status !== "timed_out") return false;
  const children = value?.check_runs || value?.file_results || value?.results;
  return !(Array.isArray(children) && children.some((child) => child?.status === "failed" && !isCouldNotRunTestResult(child)));
}

// What a check that could not produce evidence reports: its runner or a
// dependency was missing, or nothing applicable ran.
const COULD_NOT_RUN_OUTCOMES = new Set(["runner_unavailable", "dependency_unavailable", "no_applicable_suite"]);

/**
 * A check that could not run, in which nothing ran and failed: unverified,
 * never a stop, whatever its requirement or the repository's strictness
 * (Mason 2026-12-14). The verdict stands with a note and the merge records the
 * check as unverified. An invalid recipe, side effects and a real failure are
 * not this.
 */
export function isCouldNotRunTestResult(value) {
  if (!value || value.status === "passed") return false;
  const children = value.check_runs || value.file_results || value.results;
  if (Array.isArray(children) && children.length) {
    return children.some((child) => child?.status !== "passed")
      && children.every((child) => child?.status === "passed" || isCouldNotRunTestResult(child) || isTimedOutTestResult(child));
  }
  if (isUnrunnableTestReason(value.reason || value.validation_error)) return true;
  if (value.status === "failed") return false;
  return COULD_NOT_RUN_OUTCOMES.has(value.verification_outcome?.type || outcomeType(value));
}

export function isAdvisoryTestResult(value, options = {}) {
  if (isTimedOutTestResult(value) || isCouldNotRunTestResult(value)) return true;
  // Optional absence remains visible and advisory.
  if (value?.required === false && !["failed", "timed_out"].includes(value.status)) return true;
  if (value?.required === true && value.status !== "passed") return false;
  if ((value?.check_runs || []).some((child) => child.required === true && child.status !== "passed"
    && !isTimedOutTestResult(child) && !isCouldNotRunTestResult(child))) return false;
  const children = value?.check_runs || value?.file_results || value?.results;
  if (Array.isArray(children) && children.some((child) => child.status === "failed" && !isCouldNotRunTestResult(child))) return false;
  if (requiresTestVerification(options)) return false;
  const type = value?.verification_outcome?.type || verificationOutcome(value).type;
  return PERMISSIVE_TEST_OUTCOMES.includes(type);
}

export function isBlockingVerificationInfrastructureOutcome(value, options = {}) {
  return isVerificationInfrastructureOutcome(value) && !isAdvisoryTestResult(value, options);
}

export function verificationInfrastructureError(value, prefix = "Verification infrastructure unavailable") {
  const outcome = value?.verification_outcome || verificationOutcome(value);
  const error = new Error(`${prefix}: ${value?.reason || outcome.type}`);
  error.code = "POSSE_VERIFICATION_INFRASTRUCTURE";
  error.verification_outcome = outcome;
  error.rerun_command = String(value?.command || "").trim() || null;
  return error;
}
