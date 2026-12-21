import { OUTCOME_TOOL_OBSERVATION } from "../../../../catalog/unit-test-runner.js";
import { nativeReadResultStats, recordToolInvocation } from "../../../../domains/observability/functions/observations.js";
import { unitTestToolResultObservation } from "../../../../domains/observability/functions/unit-test-tool-result.js";

function isSuccessfulToolResult(result) {
  return !/^(?:Error:|AUDIT ERROR:)/i.test(typeof result === "string" ? result : String(result ?? ""));
}

export function createObservationWrapper({ skipObservationLogging = false } = {}) {
  if (skipObservationLogging) return (_toolName, execFn) => execFn;
  return (toolName, execFn) => function wrappedDeterministicExecutor(args, cwd, scopePredicates, ...rest) {
    const result = execFn(args, cwd, scopePredicates, ...rest);
    const record = (resolved) => {
      if (isSuccessfulToolResult(resolved)) {
        const unitTestResult = unitTestToolResultObservation({ tool: toolName, resultText: resolved });
        recordToolInvocation({
          tool: toolName,
          input: args,
          cwd,
          extraDetail: {
            ...(nativeReadResultStats(toolName, resolved) || {}),
            ...(unitTestResult ? {
              unit_test_result: unitTestResult.detail,
              outcome: OUTCOME_TOOL_OBSERVATION[unitTestResult.detail.outcome],
              ok: unitTestResult.detail.outcome === "passed",
              ...(unitTestResult.detail.reason ? { reason: unitTestResult.detail.reason } : {}),
            } : {}),
          },
        });
      }
      return resolved;
    };
    return result && typeof result.then === "function" ? result.then(record) : record(result);
  };
}
