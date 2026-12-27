import { UNESTABLISHED_COVERAGE_STATUSES } from "../../../catalog/verification.js";

// Report execution separately from the verdict. Never project command text,
// file contents or unbounded runner diagnostics into the monitor.
export function testCoverageSummary(declared, changed, pruned = []) {
  const blocked = Array.isArray(declared?.blocked_test_paths) ? declared.blocked_test_paths.length : 0;
  const deferred = Array.isArray(declared?.deferred_checks) ? declared.deferred_checks.length : 0;
  const missing = Array.isArray(pruned) ? pruned.length : 0;
  const unverified = [declared, changed].filter(run => run && (
    run.status === "passed" && UNESTABLISHED_COVERAGE_STATUSES.includes(run.coverage_status)
    || run.status === "skipped" && run.reason !== "no_declared_tests"
  )).length;
  const status = (run) => typeof run?.status === "string" && /^[a-z_]{1,48}$/.test(run.status) ? run.status : null;
  return {
    declared_tests_status: status(declared) || (missing ? "unavailable" : null),
    changed_tests_status: status(changed),
    ...(blocked ? { deferred_test_paths: blocked } : {}),
    ...(deferred ? { deferred_checks: deferred } : {}),
    ...(missing ? { pruned_tests: missing } : {}),
    ...(unverified ? { unverified_test_groups: unverified } : {}),
  };
}
