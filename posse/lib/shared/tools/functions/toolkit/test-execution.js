import { gitCurrentHashAsync, gitHasChangesAsync } from "../../../../domains/git/functions/utils.js";
import { withBaselineCheckout } from "../../../../domains/verification/functions/baseline-checkout.js";
import { jobTestPermission } from "../../../../domains/queue/functions/job-test-scope.js";
import { getObservationContext } from "../../../../domains/observability/functions/observations.js";
import { TestFailureGuidance } from "../../classes/TestFailureGuidance.js";
import { runScopedChecks } from "./scoped-runners.js";
import { discoverUnitTestCapability, permittedUnitTestPath, runUnitTestFile, unitTestResult } from "./unit-test-runner.js";
import { testRunner } from "../../../../domains/testing/classes/TestRunnerClient.js";
import { resolveVerificationPolicy } from "../../../../domains/settings/functions/verification-policy.js";
import { NO_REGISTERED_TEST_CASES_MESSAGE, noRegisteredTestCasesRan } from "../../../../domains/verification/functions/test-registration.js";

function jsonResult(label, action) {
  try { return JSON.stringify(action(), null, 2); } catch (err) { return `Error: ${label} failed - ${err?.message || String(err)}`; }
}

// A planner can be reading a detached worktree without ignored dependencies.
// Prepare the same snapshot as assessment before Guard resolves the runner
// and checks its index. Test side effects belong in the disposable checkout.
async function runPlannerTest(request) {
  const { projectDir: cwd, path, capability, signal } = request;
  signal?.throwIfAborted();
  const file = permittedUnitTestPath(cwd, path, capability, request);
  if (!file) return unitTestResult("unavailable", { path, reason: "unit_test_path_unavailable" });
  const commit = await gitCurrentHashAsync(cwd, { signal });
  if (await gitHasChangesAsync(cwd, { signal })) {
    return unitTestResult("unavailable", { path: file, reason: "worktree_not_clean_before_test",
      message: "The planner checkout has uncommitted changes. Testing HEAD would omit them." });
  }
  return withBaselineCheckout({ cwd, commit,
    run: projectDir => runUnitTestFile({ ...request, projectDir, path: file }),
  });
}

export function createTestExecutionExecutors() {
  const failureGuidance = new TestFailureGuidance();
  return {
    execRunScopedChecks(args, cwd, _scopePredicates, declaredScope = {}) {
      return jsonResult("run_scoped_checks", () => runScopedChecks({ args: args || {}, cwd, declaredScope }));
    },
    async execRunUnitTest(args, cwd, _scopePredicates, declaredScope = {}, options = {}) {
      // A cold worker answers discovery as unavailable; one awaited call warms it.
      if (!options.unitTestCapability && cwd) await testRunner.warm(cwd);
      const capability = options.unitTestCapability || discoverUnitTestCapability({
        projectDir: cwd,
        scipAvailable: options.scipAvailable !== false,
      });
      try {
        const permission = jobTestPermission(options.jobId ?? getObservationContext()?.job_id, args?.path);
        if (permission?.allowed === false) return JSON.stringify(unitTestResult("unavailable", {
          reason: permission.code, path: args?.path, message: permission.reason,
        }));
        const policy = resolveVerificationPolicy({ projectDir: cwd });
        const run = options.role === "planner" ? runPlannerTest : runUnitTestFile;
        const result = await run({ projectDir: cwd, path: args?.path, capability, declaredScope, scipAvailable: options.scipAvailable !== false,
          timeoutMs: policy.wall_timeout_ms, idleTimeoutMs: policy.idle_timeout_ms,
          // The gateway aborts this when the calling session is released.
          signal: options.signal });
        const guidance = failureGuidance.forResult(result, options.agentCallId);
        // Why a run that printed "pass 1" counts as no test run.
        return JSON.stringify({ ...(guidance ? { failure_guidance: guidance } : {}),
          ...(noRegisteredTestCasesRan(result) ? { message: NO_REGISTERED_TEST_CASES_MESSAGE } : {}), ...result }, null, 2);
      } catch (err) {
        return `Error: run_unit_test failed - ${err?.message || String(err)}`;
      }
    },
  };
}
