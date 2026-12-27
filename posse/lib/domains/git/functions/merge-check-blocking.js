// lib/domains/git/functions/merge-check-blocking.js
// Which merge candidate checks close the merge gate. The gate, the operator's
// test waiver (created from a recovery gate and checked on the retry), the
// recovery gate's prompt and its no-progress comparison all decide with this
// one predicate, so a check the gate treats as advisory is never recorded,
// waived or compared as a failure (catalog/verification.js
// MERGE_CHECK_FAILURE_KINDS).

import {
  MERGE_TARGET_COMPARISON_OUTCOMES,
  MERGE_TARGET_DEBT_OUTCOMES,
  MERGE_TARGET_PROCEEDING_OUTCOMES,
} from "../../../catalog/verification.js";

/**
 * True when `result` keeps the merge gate closed until it passes or an
 * operator waives it. Required merge evidence takes priority over every
 * exception below. Otherwise a pass, an advisory result (a timeout, a
 * changed test that could not run), and a declared check the target
 * comparison classified as unavailable without proving the change disabled
 * it all proceed. A declared check that could not run and was never compared with the
 * target (a sub-repository gate) still blocks. With `allowProvenDebt`, a
 * failure the target comparison proved is target debt proceeds as well.
 */
export function mergeCheckBlocks(result, { allowProvenDebt = false } = {}) {
  if (!result || result.ok === true) return false;
  if (result.required_at_merge) return true;
  if (result.advisory === true) return false;
  if (result.status === "timed_out") return false;
  const classification = result.target_debt_classification;
  if (result.status === "unavailable") return !classification || classification.candidate_only === true;
  if (allowProvenDebt && MERGE_TARGET_PROCEEDING_OUTCOMES.includes(classification?.outcome)) return false;
  return true;
}

export function mergeCheckName(result) {
  return String(result?.test?.id || result?.test?.name || "");
}

/**
 * Whether `result` closed the gate it belongs to. A live gate stamps each
 * result with its one decision (`blocking`, stampMergeGateDecision), made
 * with the debt setting read once; the waiver, the recovery prompt and the
 * no-progress comparison read that stamp instead of deciding again with
 * whatever the setting is now. Evidence recorded before the stamp falls back
 * to the predicate with the setting the gate recorded (strict when absent).
 */
export function gateResultBlocks(result, gate = null) {
  if (typeof result?.blocking === "boolean") return result.blocking;
  return mergeCheckBlocks(result, { allowProvenDebt: gate?.allow_proven_debt === true });
}

function blockingCheckIdentity(result) {
  return {
    name: mergeCheckName(result),
    status: result?.status ?? null,
    ...(result?.repository ? { repository: String(result.repository) } : {}),
    ...(result?.cwd_relative ? { cwd_relative: result.cwd_relative } : {}),
  };
}

/**
 * Decide a live gate once: stamp every result and record which checks closed
 * it, by identity, so evidence bounded to a few results still names every
 * blocker (merge-failure-diagnostics.js boundMergeGateEvidence).
 */
export function stampMergeGateDecision(gate, { allowProvenDebt = false } = {}) {
  const results = (gate?.results || []).map((result) => ({ ...result, blocking: mergeCheckBlocks(result, { allowProvenDebt }) }));
  return {
    ...gate,
    results,
    allow_proven_debt: allowProvenDebt === true,
    blocking_checks: results.filter((result) => result.blocking).map(blockingCheckIdentity),
  };
}

/** Every check that closed `gate`, by identity: the recorded list, else its results. */
export function gateBlockingChecks(gate) {
  if (Array.isArray(gate?.blocking_checks)) return gate.blocking_checks;
  return (gate?.results || []).filter((result) => gateResultBlocks(result, gate)).map(blockingCheckIdentity);
}

/**
 * The evidence a merge gate leaves on the work item it merged
 * (merge-gate-outcome-record.js). Waived failures are only the blocking
 * results a waiver covered that are not another work item's proven debt.
 * Checks that could not run and checks that timed out are recorded as such,
 * waiver or not.
 */
export function mergeGateOutcomeFromResults(results = [], { waived = false, waivedByGate = null, allowProvenDebt = false, tree = null } = {}) {
  const blocking = new Set(results.filter((result) => gateResultBlocks(result, { allow_proven_debt: allowProvenDebt })));
  const advisory = results.filter((result) => result.ok !== true && !blocking.has(result));
  return {
    tree,
    waived: waived
      ? [...blocking].filter((result) => !MERGE_TARGET_DEBT_OUTCOMES.includes(result.target_debt_classification?.outcome))
      : [],
    waivedByGate: waived ? waivedByGate ?? null : null,
    // Could not run (on the candidate, or on the target too): merged, but
    // nothing verified it. The push offer shows it unverified.
    unavailable: advisory.filter((result) => result.status === "unavailable"
      || result.target_debt_classification?.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.TARGET_UNAVAILABLE),
    // Timed out: a flake, merged and recorded as timed out.
    timedOut: advisory.filter((result) => result.status === "timed_out"),
    passed: results.filter((result) => result.ok === true),
  };
}
