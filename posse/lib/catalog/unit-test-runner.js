// @ts-check
import { readonlySet } from "./readonly-collections.js";

export const DEFAULT_TIMEOUT_MS = 120_000;


// Outcome -> legacy wire status. `ok` stays true only for a real pass, false
// for a real product failure or timeout, and null when nothing was verified.
export const OUTCOME_STATUS = Object.freeze({
  passed: "passed",
  product_failed: "failed",
  timed_out: "timed_out",
  infrastructure_error: "infrastructure_error",
  unavailable: "unavailable",
});

export const UNIT_TEST_OUTCOMES = readonlySet(Object.keys(OUTCOME_STATUS));

// posse-guard did not answer (a cold pulse cache, a missing worker). This
// says nothing about whether a test can run, so it never removes a selection.
export const TEST_WORKER_UNAVAILABLE_REASON = "test_worker_unavailable";

export const UNIT_TEST_SCOPE_REFUSALS = Object.freeze({
  PENDING_SIBLING_WRITE: "test_pending_sibling_write",
  UNCOMMITTED_OUTSIDE_SCOPE: "test_uncommitted_outside_job_scope",
  VERIFICATION_UNAVAILABLE: "test_scope_verification_unavailable",
});

// Observation outcomes describe execution; the wire status above retains the
// verifier's specific result. An unavailable test did not execute.
export const OUTCOME_TOOL_OBSERVATION = Object.freeze({
  passed: "succeeded",
  product_failed: "failed",
  timed_out: "failed",
  infrastructure_error: "failed",
  unavailable: "rejected",
});

// Issued once per Agent call on its first non-passing test tool response.
export const TEST_FAILURE_GUIDANCE = "Before editing, identify the failing test and exact assertion or startup error; read the relevant test and implementation together. Distinguish a product defect from missing dependencies, services, configuration, or a timeout. Repair prerequisites or report the blocker instead of changing product code to hide an environment failure. State a specific cause and expected effect, make the smallest justified fix, then rerun the affected test. Do not repeat an unchanged run without new evidence or weaken/remove assertions merely to get green. If the same failure survives two targeted fixes, stop speculative edits, summarize the evidence, and reassess the cause or report the blocker. Once it passes, rerun only checks affected by subsequent changes.";
