import { MERGE_FAILURE_KINDS } from "../../../catalog/human-input.js";
import { MERGE_GATE_PROMPT_LINE_CHARS, MERGE_GATE_STORED_BLOCKING_CHECKS, MERGE_GATE_STORED_OUTPUT_CHARS, MERGE_GATE_STORED_RESULTS } from "../../../catalog/verification.js";
import { gateBlockingChecks, gateResultBlocks } from "./merge-check-blocking.js";

/** Extract diagnostics before output bounding can discard a failure's heading. */
export function mergeCheckFailureSummary(result = {}) {
  if (result.failure_summary) return String(result.failure_summary).slice(0, MERGE_GATE_PROMPT_LINE_CHARS);
  const lines = [...new Set([result.stdout, result.stderr, result.failure?.message, result.note]
    .filter(Boolean).flatMap(text => String(text).replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/))
    .map(line => line.trim()).filter(line => line && !/^(?:PHP\s+)?(?:Deprecation Notice:|Deprecated:)/i.test(line)))];
  const diagnostics = lines.filter(line => /\berror TS\d+:|^(?:\d+\)\s+\S|FAIL(?:\s|:)|FAILURES!|Failed asserting\b|AssertionError\b|TypeError:|ReferenceError:|(?:PHP )?Fatal error:|Error:|Expected:|Received:)|\.(?:php|[jt]sx?|py):\d+(?::\d+)?$/.test(line));
  const selected = diagnostics.length ? diagnostics : lines.slice(-3);
  const text = selected.join("\n") || String(result.status || "Check failed");
  return text.length > MERGE_GATE_PROMPT_LINE_CHARS
    ? `${text.slice(0, MERGE_GATE_PROMPT_LINE_CHARS - 1)}…` : text;
}

/** The last `limit` characters of a check's output: where failures report. */
export function mergeGateOutputTail(value, limit = MERGE_GATE_STORED_OUTPUT_CHARS) {
  if (value == null) return value;
  const text = String(value);
  return text.length > limit ? `[truncated ${text.length - limit} chars] ${text.slice(-limit)}` : text;
}

function boundResult(result = {}) {
  const failure = result.failure && typeof result.failure === "object"
    ? {
      ...Object.fromEntries(["exit_code", "signal", "timed_out", "error_code", "workspace_mutation"]
        .filter((key) => result.failure[key] !== undefined).map((key) => [key, result.failure[key]])),
      message: mergeGateOutputTail(result.failure.message),
    }
    : result.failure;
  return {
    ...Object.fromEntries(["ok", "passed", "status", "advisory", "blocking", "required_at_merge", "owner_job_id", "test", "failure_kind", "exit_code", "signal", "repository", "commit", "cwd_relative",
      "run_id", "timeout_ms", "target_debt_classification", "summary"]
      .filter((key) => result[key] !== undefined).map((key) => [key, result[key]])),
    ...(result.ok !== true ? { failure_summary: mergeCheckFailureSummary(result) } : {}),
    ...(result.stdout !== undefined ? { stdout: mergeGateOutputTail(result.stdout) } : {}),
    ...(result.stderr !== undefined ? { stderr: mergeGateOutputTail(result.stderr) } : {}),
    ...(result.note !== undefined ? { note: mergeGateOutputTail(result.note) } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}

/**
 * A gate's results in the order stored evidence keeps them: the checks that
 * closed the gate (as the gate decided, merge-check-blocking.js
 * gateResultBlocks), then other results that did not pass (a timeout, a check
 * that could not run), then passes. Twenty advisory results can never push
 * the one blocking failure out of a capped list.
 */
export function orderedMergeGateResults(gate) {
  const results = Array.isArray(gate?.results) ? gate.results.filter(Boolean) : [];
  const rank = (result) => (gateResultBlocks(result, gate) ? 0 : result.ok !== true ? 1 : 2);
  return results.map((result, index) => ({ result, index, rank: rank(result) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ result }) => result);
}

/**
 * Bound gate evidence for storage (recovery gate payload, events). Applied
 * after classification, which fingerprints the full output. Keeps what the
 * test waiver (merge-test-waiver.js) and push warnings (workflow-push.js)
 * read: each result's status, check identity, failure kind, blocking decision
 * and target classification, plus the candidate tree and target head.
 * Blocking results are kept first when the result count is capped, and every
 * blocker's identity is kept in `blocking_checks` even past that cap.
 */
export function boundMergeGateEvidence(gate) {
  if (!gate || typeof gate !== "object") return gate;
  const ordered = orderedMergeGateResults(gate);
  const blocking = gateBlockingChecks(gate);
  return {
    ...gate,
    summary: mergeGateOutputTail(gate.summary),
    results: ordered.slice(0, MERGE_GATE_STORED_RESULTS).map(boundResult),
    ...(ordered.length > MERGE_GATE_STORED_RESULTS ? { results_truncated: ordered.length - MERGE_GATE_STORED_RESULTS } : {}),
    blocking_checks: blocking.slice(0, MERGE_GATE_STORED_BLOCKING_CHECKS),
    ...(blocking.length > MERGE_GATE_STORED_BLOCKING_CHECKS
      ? { blocking_checks_truncated: blocking.length - MERGE_GATE_STORED_BLOCKING_CHECKS } : {}),
  };
}

/** The same failure identity is recorded regardless of who attempted a merge. */
export function mergeFailureDiagnostics(result = {}, { targetBranch = null } = {}) {
  const integrationGate = boundMergeGateEvidence(result?.integrationGate || null);
  const reason = String(result?.reason || "");
  const failureKind = result?.integrationGateFailed || integrationGate?.ok === false
    ? MERGE_FAILURE_KINDS.INTEGRATION_TEST
    : result?.timedOut ? MERGE_FAILURE_KINDS.TIMEOUT
      : result?.dirty || result?.dirtyFiles?.length ? MERGE_FAILURE_KINDS.DIRTY_TREE
      : reason === "branch_missing" ? MERGE_FAILURE_KINDS.BRANCH_MISSING
        : result?.runtimePathBlocked || /runtime.?path|reserved.?path/i.test(reason) ? MERGE_FAILURE_KINDS.RUNTIME_PATH
          : (result?.deterministicConflict || result?.conflictFiles?.length || /conflict/i.test(reason)) ? MERGE_FAILURE_KINDS.CONFLICT
            : MERGE_FAILURE_KINDS.UNKNOWN;
  return {
    failureKind,
    dirtyFiles: Array.isArray(result?.dirtyFiles) ? result.dirtyFiles.slice(0, 50) : [],
    repairProvenance: result?.repairProvenance || null,
    targetBranch: targetBranch || result?.targetBranch || null,
    targetHead: integrationGate?.target_head || result?.targetHead || null,
    integrationGate,
    message: String(result?.message || (failureKind === MERGE_FAILURE_KINDS.INTEGRATION_TEST
      ? "Merge candidate checks failed" : "Git could not merge the work-item branch")).slice(0, 1000),
  };
}
