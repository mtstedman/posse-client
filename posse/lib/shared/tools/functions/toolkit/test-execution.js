import { jobTestPermission } from "../../../../domains/queue/functions/job-test-scope.js";
import { getObservationContext } from "../../../../domains/observability/functions/observations.js";
import { TestFailureGuidance } from "../../classes/TestFailureGuidance.js";
import { runScopedChecks } from "./scoped-runners.js";
import { discoverUnitTestCapability, runUnitTestFile, unitTestResult } from "./unit-test-runner.js";
import { testRunner } from "../../../../domains/testing/classes/TestRunnerClient.js";
import { resolveVerificationPolicy } from "../../../../domains/settings/functions/verification-policy.js";
import { NO_REGISTERED_TEST_CASES_MESSAGE, noRegisteredTestCasesRan } from "../../../../domains/verification/functions/test-registration.js";

function jsonResult(label, action) {
  try { return JSON.stringify(action(), null, 2); } catch (err) { return `Error: ${label} failed - ${err?.message || String(err)}`; }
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
        const permission = await jobTestPermission(options.jobId || getObservationContext()?.job_id, args?.path,
          { cwd, signal: options.signal });
        if (permission?.allowed === false) return JSON.stringify(unitTestResult("unavailable", {
          reason: permission.code, path: args?.path, message: permission.reason,
        }));
        const policy = resolveVerificationPolicy({ projectDir: cwd });
        const result = await runUnitTestFile({ projectDir: cwd, path: args?.path, capability, declaredScope, scipAvailable: options.scipAvailable !== false,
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
