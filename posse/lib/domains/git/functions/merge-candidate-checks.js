import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import { isBaselineTestFailure } from "../../worker/functions/helpers/test-failure-evidence.js";
import { resolveRepositoryVerificationPlan } from "../../verification/functions/verification-plan.js";
import { baselineCheckIdentity, baselineCheckStillMatches, readBaselineCheck, storeBaselineCheck } from "../../verification/functions/baseline-check-evidence.js";
import { implicitTypechecks } from "../../verification/functions/implicit-typechecks.js";
import { resolveUnitTestInvocation } from "../../../shared/tools/functions/toolkit/unit-test-runner.js";
import { testExecutionCounts } from "../../../shared/tools/functions/toolkit/test-output-counts.js";
import { MERGE_CANDIDATE_CHECKOUT_PREFIX, MERGE_CHECK_FAILURE_KINDS, MERGE_DECLARED_CHECK_TIMEOUT_MS, MERGE_DEFERRED_REGISTRY_RUNS } from "../../../catalog/verification.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { installedComposerRoots, installedDependenciesMatchLockfile, installedNodeRoots, linkComposerVendorFromCheckout } from "../../verification/functions/prerequisite-adapters.js";
import { classifyNestedRunnerInfrastructureFailure } from "../../verification/functions/test-runner-failure.js";
import { validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";
import { runCloseoutTestCommandSync } from "./merge-closeout.js";
import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { deferredRegistryChecksForJobs, passingCheckRunOnTree, recordMergeCandidateReuse } from "../../queue/functions/verification-receipts.js";
import { describeToolchain, resolveVerificationPolicy, toolchainFingerprint } from "../../settings/functions/verification-policy.js";
import { environmentFilesFingerprint } from "../../verification/functions/receipt-fingerprint.js";

/** Create one disposable checkout of the staged candidate for merge checks. */
export function withTemporaryMergeCandidateCheckout({ cwd, git, dependencySources = [], mount = null }, use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), MERGE_CANDIDATE_CHECKOUT_PREFIX));
  const checkout = path.join(root, "candidate");
  let added = false;
  let unmount = null;
  try {
    const prefix = String(git(["rev-parse", "--show-prefix"], cwd, { trim: false })).replace(/\r?\n$/, "");
    const projectCheckout = path.join(checkout, prefix);
    const tree = git(["write-tree"], cwd);
    const head = git(["rev-parse", "HEAD"], cwd);
    const commit = git(["commit-tree", tree, "-p", head, "-m", "Temporary merge verification candidate"], cwd);
    git(["worktree", "add", "--detach", checkout, commit], cwd);
    added = true;
    // The target checkout's install predates a candidate that changed its
    // lockfile; the work item's worktree may hold the install that matches.
    // A work item worktree is a whole-repository checkout, so its copy of a
    // nested project sits at the same prefix as `cwd` does in the target.
    const workItemProjects = dependencySources.filter(Boolean).map((source) => path.resolve(source, prefix));
    const dependencyOwner = (relative) => {
      const sources = [cwd, ...workItemProjects].filter((source) => source && fs.existsSync(path.join(source, relative)));
      let lockfile = null;
      try { lockfile = fs.readFileSync(path.join(projectCheckout, path.dirname(relative), path.basename(relative) === "vendor" ? "composer.lock" : "package-lock.json"), "utf8"); } catch { /* no lockfile */ }
      return (lockfile && sources.find((source) => installedDependenciesMatchLockfile(path.join(source, relative), lockfile) === true)) || sources[0] || null;
    };
    const reset = (revision = commit) => {
      unmount?.();
      unmount = null;
      git(["reset", "--hard", revision], checkout);
      git(["clean", "-fdx"], checkout);
      const sources = [cwd, ...workItemProjects];
      const dependencyDirs = new Set(["node_modules", "vendor",
        ...sources.flatMap((source) => installedNodeRoots(source).map((nodeRoot) => path.relative(source, path.join(source, nodeRoot, "node_modules")))),
        ...sources.flatMap((source) => installedComposerRoots(source).map((root) => path.join(root, "vendor"))),
      ]);
      for (const relative of dependencyDirs) {
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
        if (path.basename(relative) === "vendor") {
          for (const source of sources) {
            if (linkComposerVendorFromCheckout(path.dirname(path.join(projectCheckout, relative)), path.dirname(path.join(source, relative))).ok) break;
          }
          continue;
        }
        const owner = dependencyOwner(relative);
        const destination = path.join(projectCheckout, relative);
        if (!owner || fs.existsSync(destination) || !fs.existsSync(path.dirname(destination))) continue;
        const source = path.join(owner, relative);
        fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir");
      }
      unmount = mount?.({ checkout: projectCheckout, revision, isCandidate: revision === commit }) || null;
    };
    return use({ checkout: projectCheckout, candidateCommit: commit, targetHead: head, reset });
  } finally {
    try {
      unmount?.();
      if (added) git(["worktree", "remove", "--force", checkout], cwd);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

/** The distinct test commands succeeded dev/fix jobs declared for the merge gate. */
function succeededDevJobs(jobs = []) {
  return (jobs || []).filter((job) => job.status === "succeeded" && DEV_ROLE_JOB_TYPES.has(job.job_type));
}

/**
 * Registry checks the jobs' post-change receipts deferred to integration
 * while sibling tasks were open. They are obligations of the merge
 * candidate whatever else the gate runs; a passing receipt stands for one
 * only under the reuse rule (the exact command run whole on this tree).
 */
export function deferredRegistryMergeCommands(jobs = []) {
  const ids = succeededDevJobs(jobs).map((job) => job.id).filter((id) => id != null);
  if (ids.length === 0) return [];
  try {
    return [...new Set(deferredRegistryChecksForJobs(ids).map((check) => check.command))];
  } catch {
    return [];
  }
}

/**
 * How long one run of a deferred registry suite may take at merge: the
 * repository's verification wall timeout, the limit it ran under in job
 * receipts, and never less than any declared merge check gets.
 */
export function deferredRegistryRunTimeoutMs(projectDir, { resolvePolicy = resolveVerificationPolicy } = {}) {
  let wall = 0;
  try { wall = Number(resolvePolicy({ projectDir: projectDir || null })?.wall_timeout_ms) || 0; } catch { wall = 0; }
  return Math.max(MERGE_DECLARED_CHECK_TIMEOUT_MS, wall);
}

/**
 * Time the merge gate (and the merge task around it) adds for the deferred
 * registry suites it has to run: every run each may need, at its own limit.
 * Zero when no suite was deferred, so every other gate keeps its budget.
 */
export function mergeGateDeferredExtraMs({ jobs = [], projectDir = null, resolvePolicy = resolveVerificationPolicy } = {}) {
  const deferred = deferredRegistryMergeCommands(jobs).length;
  if (deferred === 0) return 0;
  return deferred * MERGE_DEFERRED_REGISTRY_RUNS * deferredRegistryRunTimeoutMs(projectDir, { resolvePolicy });
}

export function declaredMergeCandidateCommands(jobs = []) {
  return [...new Set([
    ...succeededDevJobs(jobs).map((job) => String(parseJobPayload(job).test_command || "").trim()).filter(Boolean),
    ...deferredRegistryMergeCommands(jobs),
  ])];
}

function runSelectedTests(paths, checkout, run, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const results = [];
  const seen = new Set();
  const quote = (arg) => `"${String(arg).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  for (const file of paths) {
    const invocation = resolveUnitTestInvocation(checkout, file);
    if (!invocation?.runner) return { ok: false, status: null, error_code: "ENOENT", output: `Selected test unavailable: ${file}` };
    const invocationKey = JSON.stringify([invocation.executable, invocation.args, invocation.cwd || checkout]);
    if (seen.has(invocationKey)) continue;
    seen.add(invocationKey);
    const remaining = deadline - Date.now();
    if (remaining < 1) return { ok: false, status: null, timed_out: true, error_code: "ETIMEDOUT", output: "Selected tests exceeded merge budget" };
    const result = run([invocation.executable, ...invocation.args].map(quote).join(" "), {
      cwd: invocation.cwd || checkout, timeoutMs: remaining,
    });
    const counts = testExecutionCounts(result.output);
    results.push({ ...result, no_tests: result.ok && counts && (counts.total === 0 || counts.total === counts.skipped),
      file_result: { path: file, selected_path: file, runner: invocation.runner,
        execution_scope: invocation.runner === "repository_script" ? "repository_script" : "selected_file",
        command: [invocation.executable, ...invocation.args].map(quote).join(" "),
        execution_argv: [invocation.executable, ...invocation.args], execution_root: invocation.cwd || checkout,
        status: result.ok ? "passed" : "failed", ok: result.ok, test_counts: counts,
        stdout: result.stdout || result.output || "", stderr: result.stderr || "" },
    });
  }
  const failure = results.find((result) => !result.ok);
  return { ...(failure || results[0]), ok: !failure,
    no_tests: results.some((result) => result.no_tests),
    file_results: results.map(result => result.file_result),
    stdout: results.map((result) => result.stdout || result.output || "").join("\n"),
    stderr: results.map((result) => result.stderr || "").join("\n"),
    output: results.map((result) => result.output || "").join("\n") };
}

// A declared command that already passed, on a clean commit with exactly the
// candidate's tree and under the same toolchain and environment files, proved
// what running it here would prove: the merge gate reuses that receipt
// (verification-receipts.js) instead of running the command again.
function treeReceiptReuse({ jobs, git, cwd, checkout, candidateCommit }) {
  const workItemId = jobs.map((job) => Number(job?.work_item_id)).find((id) => Number.isSafeInteger(id) && id > 0);
  if (!workItemId || !candidateCommit) return () => null;
  let candidateTree = null;
  try { candidateTree = String(git(["rev-parse", `${candidateCommit}^{tree}`], cwd) || "").trim() || null; } catch { candidateTree = null; }
  if (!candidateTree) return () => null;
  let identity = null;
  const accept = (receipt) => {
    identity ||= { toolchain: toolchainFingerprint(describeToolchain({ projectDir: checkout })),
      environment: environmentFilesFingerprint(checkout) };
    return !!receipt.toolchain_fingerprint && receipt.toolchain_fingerprint === identity.toolchain
      && !!receipt.environment_files_fingerprint && receipt.environment_files_fingerprint === identity.environment;
  };
  return ({ command, cwdRelative }) => {
    const source = passingCheckRunOnTree(workItemId, { command, cwdRelative, candidateTree, accept,
      treeOf: (commit) => git(["rev-parse", `${commit}^{tree}`], cwd) });
    if (!source) return null;
    recordMergeCandidateReuse(workItemId, source, { candidateTree, command });
    return source;
  };
}

function namedChecks(jobs, checkout) {
  const payloads = succeededDevJobs(jobs).map(parseJobPayload);
  const pinned = payloads.filter(p => p._task_ab_test_command || p._operator_approved_command)
    .map(p => p.test_command).filter(Boolean);
  const ids = new Set(payloads.flatMap(p => Array.isArray(p.verification_check_ids) ? p.verification_check_ids : [])
    .map(id => String(id).toLowerCase().trim()));
  if (!ids.size) return pinned;
  const registry = resolveRepositoryVerificationPlan({ projectDir: checkout,
    validateCommand: command => validatePlannerTestCommandForRepository(command, checkout) });
  return registry?.source === "repository_config" ? [...pinned, ...registry.checks
    .filter(check => ids.has(check.id) && check.intent !== "test").map(check => check.command)] : pinned;
}

function indexedMergeResults({ checkout, reset, targetHead, candidateCommit, deadlineMs }) {
  const changed = testRunner.sync("changed", checkout, { base: targetHead, head: candidateCommit });
  if (!changed) throw new Error("Unable to determine changed tests on the merge candidate");
  const remaining = () => Math.min(MERGE_DECLARED_CHECK_TIMEOUT_MS,
    deadlineMs == null ? Infinity : Math.max(0, deadlineMs - Date.now()));
  return [...changed.added, ...changed.modified].map(file => {
    reset();
    const paths = [file];
    const modified = changed.modified.includes(file);
    const before = modified && remaining() >= 1000 ? testRunner.sync("baseline", checkout, {
      base: targetHead, paths, timeoutMs: Math.floor(remaining() / 2),
    })?.results?.[0] : null;
    const row = remaining() >= 1000 ? testRunner.sync("run", checkout, {
      paths, timeoutMs: remaining(), recorded_by: "merge",
    })?.results?.[0] : null;
    const debt = modified && row?.outcome === "product_failed" && isBaselineTestFailure(row, before);
    const ok = row?.ok === true || debt;
    const reason = row?.reason || (remaining() < 1000 ? "merge budget exhausted" : "test worker unavailable");
    return { ...row, source: "indexed_test", result_source: row?.source, test: { name: file },
      ok, status: ok ? "passed" : "failed", baseline_status: before?.status || (modified ? "unknown" : "absent"),
      debt_only: debt, ...(ok ? {} : {
        failure_kind: row?.timed_out ? MERGE_CHECK_FAILURE_KINDS.TIMEOUT
          : row?.ok === false ? MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE : MERGE_CHECK_FAILURE_KINDS.SPAWN_ERROR,
        failure: { message: row?.stderr || row?.stdout || reason },
      }) };
  });
}

/** Verify the staged tree without letting test side effects alter the merge. */
export function runDeclaredMergeCandidateChecks({ cwd, jobs = [], git, run = runCloseoutTestCommandSync, candidate = null, indexed = false, deadlineMs = null, includeDeclared = true, scopeFiles = null, reuseReceipts = true, resolvePolicy = resolveVerificationPolicy }) {
  // Registered tests replace the jobs' declared commands, never the registry
  // checks a receipt left to integration.
  const deferredRegistry = new Set(indexed ? [] : deferredRegistryMergeCommands(jobs));
  const commands = !indexed && includeDeclared ? declaredMergeCandidateCommands(jobs) : [...deferredRegistry];
  // A deferred registry suite runs under the repository's own verification
  // limit, as it would have in a job receipt; every other check keeps the
  // declared-check limit.
  const deferredRunTimeoutMs = deferredRegistry.size ? deferredRegistryRunTimeoutMs(cwd, { resolvePolicy }) : null;
  const checkLimitMs = (command) => deferredRegistry.has(command) ? deferredRunTimeoutMs : MERGE_DECLARED_CHECK_TIMEOUT_MS;
  const files = scopeFiles || jobs.filter(job => job.status === "succeeded" && DEV_ROLE_JOB_TYPES.has(job.job_type))
    .flatMap(job => { const payload = parseJobPayload(job); return [...(payload.files_to_modify || []), ...(payload.files_to_create || [])]; });
  const runInCheckout = ({ checkout, reset, candidateCommit = null, targetHead }) => {
    reset();
    const implicit = new Set(indexed ? [] : implicitTypechecks(checkout, files).map(check => check.declared_command));
    const required = [...new Set(indexed ? namedChecks(jobs, checkout) : [...commands, ...implicit])];
    if (!required.length && !indexed) return null;
    const reusable = reuseReceipts ? treeReceiptReuse({ jobs, git, cwd, checkout, candidateCommit }) : () => null;
    const results = required.map((command) => {
      const remainingMs = deadlineMs == null ? checkLimitMs(command) : deadlineMs - Date.now();
      if (remainingMs < 1000) return { ok: false, status: "failed", failure_kind: MERGE_CHECK_FAILURE_KINDS.TIMEOUT,
        test: { name: command }, failure: { message: "merge gate wall budget expired before this declared check" } };
      reset();
      const validation = validatePlannerTestCommandForRepository(command, checkout);
      if (!validation.ok) return { ok: false, status: "unavailable", failure_kind: MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER,
        test: { name: command }, note: validation.reason };
      const cwdRelative = validation.cwd_relative || null;
      const timeoutMs = Math.min(checkLimitMs(command), remainingMs);
      const staticCheck = indexed && !commands.includes(command) || implicit.has(command) || !!validation.check_intent;
      const check = { ...validation, command, intent: implicit.has(command) ? "typecheck" : validation.check_intent || "test" };
      const reused = !implicit.has(command) && !Array.isArray(validation.unit_test_paths)
        ? reusable({ command, cwdRelative }) : null;
      if (reused) {
        return { ok: true, status: "passed", test: { name: command }, cwd_relative: cwdRelative, timeout_ms: timeoutMs,
          stdout: "", stderr: "", exit_code: 0, signal: null, reused: true,
          reuse_source_artifact_id: reused.artifact_id, reuse_source_job_id: reused.job_id,
          reuse_source_commit: reused.commit_hash };
      }
      const baselineIdentity = baselineCheckIdentity(check, { cwd: checkout });
      const startedAt = Date.now();
      const result = Array.isArray(validation.unit_test_paths)
        ? runSelectedTests(validation.unit_test_paths, checkout, run, timeoutMs)
        : run(validation.execution_command || command, {
        cwd: validation.cwd_relative ? path.resolve(checkout, validation.cwd_relative) : checkout,
        dependencySourceDir: validation.cwd_relative ? path.resolve(cwd, validation.cwd_relative) : cwd,
        timeoutMs,
      });
      // An absent runner leaves required verification unresolved. A process
      // that timed out, was killed, or overflowed cannot be called unavailable.
      const classified = classifyNestedRunnerInfrastructureFailure(validation.execution_command || command, {
        status: result.error_code === "ENOENT" ? "infrastructure_error" : result.ok ? "passed" : "failed",
        code: result.error_code || result.status, stdout: result.stdout ?? result.output, stderr: result.stderr ?? "",
      }, { projectRoot: cwdRelative ? path.resolve(checkout, cwdRelative) : checkout });
      const missingRunner = [127, 9009].includes(result.status)
        && /not found|not recognized as an internal or external command/i.test(result.output);
      const counts = testExecutionCounts(result.output);
      // A static check (`go vet`, `cargo check`) reports no cases by design.
      const noTests = !staticCheck && result.ok && (result.no_tests || counts && (counts.total === 0 || counts.total === counts.skipped));
      const abnormal = result.timed_out || result.error_code === "ETIMEDOUT" || result.signal
        || result.error_code === "ENOBUFS" || (result.error_code && result.error_code !== "ENOENT")
        || result.status == null && result.error_code !== "ENOENT";
      const unavailable = !abnormal && (noTests || missingRunner || result.error_code === "ENOENT"
        || classified.status === "infrastructure_error");
      const failureKind = unavailable
        ? noTests ? MERGE_CHECK_FAILURE_KINDS.NO_TESTS : MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER
        : result.timed_out || result.error_code === "ETIMEDOUT" ? MERGE_CHECK_FAILURE_KINDS.TIMEOUT
          : result.error_code === "ENOBUFS" ? MERGE_CHECK_FAILURE_KINDS.OUTPUT_OVERFLOW
            : result.signal ? MERGE_CHECK_FAILURE_KINDS.SIGNAL
              : result.error_code || result.status == null ? MERGE_CHECK_FAILURE_KINDS.SPAWN_ERROR
                : !result.ok ? MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE : null;
      const outcome = { ok: !unavailable && result.ok && !abnormal, status: unavailable ? "unavailable" : result.ok && !abnormal ? "passed" : "failed",
        ...(failureKind ? { failure_kind: failureKind } : {}),
        ...(classified.missing_runtime_capabilities ? { missing_runtime_capabilities: classified.missing_runtime_capabilities } : {}),
        source: "job_test_command", implicit_typecheck: implicit.has(command),
        test: { name: command }, cwd_relative: cwdRelative, timeout_ms: timeoutMs, ...(unavailable ? { note: result.output } : {}),
        stdout: result.stdout ?? result.output ?? "", stderr: result.stderr ?? "",
        exit_code: result.status, signal: result.signal ?? null,
        ...(!unavailable && (!result.ok || abnormal) ? { failure: { message: result.output || `merge check ended without a result (${failureKind})` } } : {}),
      };
      if (baselineIdentity && (!outcome.ok || counts?.skipped > 0)
        && baselineCheckStillMatches(baselineIdentity, check, { cwd: checkout })) {
        storeBaselineCheck(baselineIdentity, { ...outcome, reason: outcome.failure_kind || "tests_skipped" }, { source: "merge_candidate" });
      }
      if (outcome.ok && !(counts?.skipped > 0)
        && baselineIdentity?.idle_timeout_ms == null && Date.now() - startedAt <= baselineIdentity?.wall_timeout_ms
        && baselineIdentity && baselineCheckStillMatches(baselineIdentity, check, { cwd: checkout })) {
        storeBaselineCheck(baselineIdentity, { status: "passed", ok: true,
          code: result.status, signal: null, timed_out: false, duration_ms: 0,
          stdout: outcome.stdout, stderr: outcome.stderr, test_counts: counts,
          file_results: result.file_results || [],
          coverage_status: staticCheck ? "not_applicable" : counts?.total > 0 ? "reported_executed" : "unknown" }, { source: "merge_candidate" });
      }
      return outcome;
    });
    for (const result of results) {
      result.source = "job_test_command";
      result.implicit_typecheck = implicit.has(result.test.name);
      // No baseline of the work item ran it: a failure is judged against the
      // same check on the merge target (classifyDeferredRegistryMergeCheck).
      if (deferredRegistry.has(result.test.name)) {
        result.deferred_registry_check = true;
        result.execution_root = result.cwd_relative ? path.resolve(checkout, result.cwd_relative) : checkout;
        // The target run and the candidate rerun get the same limit.
        result.run_timeout_ms = deferredRunTimeoutMs;
      }
    }
    if (indexed) {
      reset();
      results.push(...indexedMergeResults({ checkout, reset, targetHead, candidateCommit, deadlineMs }));
    }
    const passed = results.filter((result) => result.status === "passed").length;
    const failed = results.filter((result) => result.status === "failed").length;
    const unavailable = results.filter((result) => result.status === "unavailable").length;
    return { ok: failed === 0 && unavailable === 0, source: "job_test_command", matched: results.length, passed, failed, unavailable, results,
      summary: `declared merge candidate checks: ${passed} passed, ${failed} failed, ${unavailable} unavailable`,
    };
  };
  return candidate ? runInCheckout(candidate) : withTemporaryMergeCandidateCheckout({ cwd, git }, runInCheckout);
}

/**
 * The same check on the merge target, for a deferred registry suite that
 * failed on the candidate. Evidence of that exact check on the target tree
 * (content-addressed baseline evidence: same command, tree, toolchain,
 * environment and policy) stands for the run; otherwise it runs there once
 * (`runCurrent`, with the checkout reset to `targetHead`) and that run is
 * kept as merge-target evidence for the next gate on the same tree.
 */
export function deferredRegistryTargetResult({ command, checkout, targetHead, reset, runCurrent, timeoutMs }) {
  reset(targetHead);
  const validation = validatePlannerTestCommandForRepository(command, checkout);
  if (!validation.ok) {
    return { ok: false, status: "unavailable", failure_kind: MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER,
      test: { name: command }, note: validation.reason };
  }
  const executionRoot = validation.cwd_relative ? path.resolve(checkout, validation.cwd_relative) : checkout;
  const check = { ...validation, command, intent: validation.check_intent || "test" };
  const identity = baselineCheckIdentity(check, { cwd: checkout });
  const stored = identity ? readBaselineCheck(identity, { failureSources: ["baseline", "merge_target"] }) : null;
  // A stored failure compares only under the root its paths were captured in.
  if (stored && (stored.status === "passed" || stored.execution_root)) {
    return { ok: stored.status === "passed", status: stored.status, test: { name: command },
      stdout: String(stored.stdout || ""), stderr: String(stored.stderr || ""),
      exit_code: Number.isInteger(stored.code) ? stored.code : stored.status === "passed" ? 0 : 1,
      signal: stored.signal ?? null, execution_root: stored.execution_root || executionRoot,
      target_evidence: { source: "baseline_check", artifact_id: stored.baseline_source_artifact_id ?? null } };
  }
  const startedAt = Date.now();
  const result = runCurrent(timeoutMs);
  if (!result) return null;
  const target = { ...result, execution_root: executionRoot, target_evidence: { source: "merge_target_run" } };
  const finished = target.status === "passed"
    || (target.status === "failed" && target.failure_kind === MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE);
  const counts = testExecutionCounts(String(target.stdout || ""));
  if (identity && finished && identity.idle_timeout_ms == null && Date.now() - startedAt <= identity.wall_timeout_ms
    && baselineCheckStillMatches(identity, check, { cwd: checkout })) {
    const artifact = storeBaselineCheck(identity, { status: target.status, ok: target.status === "passed",
      code: target.exit_code, signal: null, timed_out: false, duration_ms: Date.now() - startedAt,
      stdout: String(target.stdout || ""), stderr: String(target.stderr || ""), execution_root: executionRoot,
      test_counts: counts, file_results: [],
      coverage_status: counts?.total > 0 ? "reported_executed" : "unknown" }, { source: "merge_target" });
    if (artifact?.id) target.target_evidence.artifact_id = artifact.id;
  }
  return target;
}

// Registered tests and implicit scripts are independent merge obligations.
export function appendRequiredMergeTypechecks(primary, options) {
  const required = runDeclaredMergeCandidateChecks({ ...options, includeDeclared: false });
  if (!required) return primary;
  return { ...primary, ok: primary.ok && required.ok,
    matched: (primary.matched || 0) + required.matched,
    passed: (primary.passed || 0) + required.passed,
    failed: (primary.failed || 0) + required.failed,
    unavailable: (primary.unavailable || 0) + required.unavailable,
    results: [...primary.results, ...required.results], summary: `${primary.summary}; ${required.summary}` };
}
