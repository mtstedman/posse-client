import { DEFAULT_TEST_STRICTNESS, TEST_STRICTNESS } from "../../../catalog/verification.js";
import { getSetting } from "./repository-settings.js";

export function getTestStrictness({ projectDir = null, readSetting = getSetting } = {}) {
  const value = readSetting("test_strictness", { projectDir });
  return value === TEST_STRICTNESS.STRICT ? TEST_STRICTNESS.STRICT : DEFAULT_TEST_STRICTNESS;
}

export function requiresTestVerification(options = {}) {
  return getTestStrictness(options) === TEST_STRICTNESS.STRICT;
}

export function renderTestStrictness(options = {}) {
  return requiresTestVerification(options)
    ? "Repository test strictness: strict. High-risk code needs a check that covers it. Checks that cannot run, required ones included, time out, or execute no test cases are advisory: they must not trigger fixes, replans, or review requests. Unknown case counts alone do not invalidate a successful run. Actual test failures remain actionable."
    : "Repository test strictness: permissive. Missing, unavailable, unconfigured, timed-out, or zero tests and unknown coverage are advisory, not reasons to fail, replan, lower confidence, or request human review. Judge the implementation using the available evidence. Actual test failures and demonstrated product defects remain actionable.";
}
