// node:test reports a file whose assertions run at module top level (or an
// empty file) as one passing test and exits 0, although it registered no
// test() case. posse-guard reports that run unavailable (no_tests_executed)
// with execution_evidence.registered_tests false. The indexed merge check
// never counts such a changed file as passed: it is unavailable and advisory,
// so the merge proceeds with it recorded as unverified evidence and a push
// warning. Assessment, the run_unit_test tool and that merge check explain it
// with the same predicate and message instead of treating it as an absent
// runner.

export function noRegisteredTestCasesRan(result) {
  return result?.reason === "no_tests_executed" && result?.runner === "node_test"
    && result?.execution_evidence?.registered_tests === false;
}

export const NO_REGISTERED_TEST_CASES_MESSAGE = "No registered node:test cases ran: the file exited 0, but the reporter's \"pass 1\" counts the file itself, not a test case. "
  + "Register its assertions in node:test test() cases (an empty or skipped-only file does not count), or map the file to the repository test runner.";
