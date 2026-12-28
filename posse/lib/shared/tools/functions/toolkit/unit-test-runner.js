import { testRunner } from "../../../../domains/testing/classes/TestRunnerClient.js";
import { resolveArchivedTest, resolveArchivedTestAsync } from "../../../../domains/environments/functions/runner-archive.js";
import { DEFAULT_TIMEOUT_MS, OUTCOME_STATUS, TEST_WORKER_UNAVAILABLE_REASON } from "../../../../catalog/unit-test-runner.js";
import fs from "fs";
import path from "path";
import { protectedMutablePathReason, isSensitiveEnvRepoPath } from "../../../../domains/runtime/functions/protected-paths.js";

/**
 * The scoped files a job may ask to run. This authorizes paths only. Which of
 * them are tests is decided by posse-guard.
 */
export function declaredUnitTestPaths(scope = {}) {
  return [...new Set([...(scope.modifyFiles || []), ...(scope.createFiles || [])]
    .map((file) => String(file || "").trim().replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((file) => {
      if (!file || file.includes("\0") || path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
      const parts = file.split("/");
      return !(parts.includes("..") || parts.includes(".") || parts.includes("")
        || protectedMutablePathReason(file) || isSensitiveEnvRepoPath(file));
    }))];
}

export function discoverUnitTestCapability({ projectDir, scipAvailable = true, declaredScope = null } = {}) {
  const root = path.resolve(String(projectDir || ""));
  if (!root || !fs.existsSync(root) || !scipAvailable) {
    return Object.freeze({ available: false, reason: !scipAvailable ? "scip_unavailable" : "project_unavailable", files: [], languages: [] });
  }
  // `declared` in the answer names the scoped files posse-guard would accept
  // as tests once they exist.
  const native = testRunner.sync("capability", root,
    declaredScope ? { declared_paths: declaredUnitTestPaths(declaredScope) } : {});
  if (Array.isArray(native?.files)) return Object.freeze(native);
  return Object.freeze({ available: false, reason: TEST_WORKER_UNAVAILABLE_REASON, files: [], languages: [] });
}

/**
 * Node authorizes the requested path. Only posse-guard chooses a runner.
 */
function permittedPath(projectDir, requestedPath, capability = null, options = {}) {
  const root = path.resolve(String(projectDir || ""));
  const raw = String(requestedPath || "").trim().replace(/\\/g, "/");
  if (!raw || raw.includes("\0") || path.posix.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) return null;
  const normalized = path.posix.normalize(raw).replace(/^\.\//, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../")) return null;
  const discovered = capability || discoverUnitTestCapability({ projectDir: root });
  if (options.scipAvailable === false || discovered.reason === "scip_unavailable") return null;
  const explicitlyScoped = declaredUnitTestPaths(options.declaredScope).includes(normalized);
  if (!explicitlyScoped && (!discovered.available || !discovered.files.includes(normalized))) return null;
  const absolute = path.resolve(root, normalized);
  let real;
  try {
    if (!fs.statSync(absolute).isFile()) return null;
    // An explicit grant names this file, never a symlink target (even in-tree).
    if (explicitlyScoped) {
      for (let cursor = absolute; cursor !== root; cursor = path.dirname(cursor)) {
        if (fs.lstatSync(cursor).isSymbolicLink()) return null;
      }
    }
    real = fs.realpathSync(absolute);
  } catch { return null; }
  const relativeReal = path.relative(fs.realpathSync(root), real);
  if (!relativeReal || relativeReal === ".." || relativeReal.startsWith(`..${path.sep}`) || path.isAbsolute(relativeReal)) return null;
  return normalized;
}

export function resolveUnitTestInvocation(projectDir, requestedPath, capability = null, options = {}) {
  const file = permittedPath(projectDir, requestedPath, capability, options);
  return file ? resolveArchivedTest(path.resolve(projectDir), file, options.posseRoot) : null;
}

export async function resolveIndexedTestRoute(projectDir, requestedPath, capability, timeoutMs) {
  const file = permittedPath(projectDir, requestedPath, capability);
  return file ? resolveArchivedTestAsync(path.resolve(projectDir), file, timeoutMs) : null;
}

export function unitTestResult(outcome, fields = {}) {
  return {
    ok: outcome === "passed" ? true : ["product_failed", "timed_out"].includes(outcome) ? false : null,
    passed: outcome === "passed" ? true : ["product_failed", "timed_out"].includes(outcome) ? false : null,
    outcome,
    status: OUTCOME_STATUS[outcome],
    ...fields,
  };
}

export async function runUnitTestFile({ projectDir, path: requestedPath, capability = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal: abortSignal = null, posseRoot = undefined, recordedBy = "dev", idleTimeoutMs = null, declaredScope = {}, scipAvailable = true } = {}) {
  abortSignal?.throwIfAborted();
  if (!capability) await testRunner.warm(projectDir);
  const discovered = capability || discoverUnitTestCapability({ projectDir, scipAvailable });
  const file = permittedPath(projectDir, requestedPath, discovered, { declaredScope, scipAvailable });
  if (!file) {
    const reason = discovered.reason === TEST_WORKER_UNAVAILABLE_REASON ? discovered.reason : "unit_test_path_unavailable";
    return unitTestResult("unavailable", { reason, path: String(requestedPath || "") });
  }
  const native = await testRunner.call("run", projectDir, {
    ...(recordedBy === "dev" && !discovered.files.includes(file) ? { declared_path: file } : {}),
    paths: [file], timeoutMs, signal: abortSignal, posseRoot, recorded_by: recordedBy, idle_timeout_ms: idleTimeoutMs,
  });
  const row = native?.results?.[0];
  return row?.path === file && Object.hasOwn(OUTCOME_STATUS, row.outcome)
    ? row : unitTestResult("infrastructure_error", { reason: TEST_WORKER_UNAVAILABLE_REASON, path: file });
}

export async function runUnitTestFiles({ projectDir, paths = [], capability = null, timeoutMs = DEFAULT_TIMEOUT_MS, idleTimeoutMs = null, signal: abortSignal = null } = {}) {
  abortSignal?.throwIfAborted();
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  if (!capability) await testRunner.warm(projectDir);
  const discovered = capability || discoverUnitTestCapability({ projectDir });
  const results = [];
  const repositoryRuns = new Map();
  for (const testPath of paths) {
    abortSignal?.throwIfAborted();
    const invocation = resolveUnitTestInvocation(projectDir, testPath, discovered);
    const key = invocation?.runner === "repository_script"
      ? JSON.stringify([invocation.executable, invocation.args, invocation.cwd || projectDir]) : null;
    const reused = key && repositoryRuns.has(key);
    let result = (key && repositoryRuns.get(key))
      || (Date.now() >= deadline
        ? unitTestResult("unavailable", { path: testPath, reason: "verification_plan_wall_budget_exhausted", duration_ms: 0 })
        : await runUnitTestFile({ projectDir, path: testPath, capability: discovered,
          timeoutMs: Math.max(1, deadline - Date.now()), idleTimeoutMs, recordedBy: "assessor", signal: abortSignal }));
    // A later file received only the remaining plan budget. Cutting it short
    // does not establish that it would time out with its own full wall.
    if (!reused && results.length > 0 && result.status === "timed_out") {
      result = unitTestResult("unavailable", { ...result, ok: null, passed: null,
        outcome: "unavailable", status: "unavailable", timed_out: false,
        reason: "verification_plan_wall_budget_exhausted" });
    }
    if (key) repositoryRuns.set(key, result);
    results.push({ ...result, path: testPath, selected_path: testPath, ...(reused ? { reused: true, duration_ms: 0 } : {}) });
  }
  // A real failure is the actionable result, ahead of a timeout (a flake)
  // elsewhere in the set; otherwise anything that did not run keeps the whole
  // set unverified.
  const failed = results.find((result) => result.ok === false && result.status !== "timed_out")
    || results.find((result) => result.ok === false);
  const unavailable = results.find((result) => result.ok == null);
  return {
    ok: failed ? false : unavailable ? null : true,
    passed: failed ? false : unavailable ? null : true,
    status: failed ? failed.status : unavailable ? unavailable.status : "passed",
    reason: failed?.reason || unavailable?.reason || null,
    results,
  };
}
