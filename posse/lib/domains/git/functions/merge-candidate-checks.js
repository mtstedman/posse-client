import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import { isBaselineTestFailure } from "../../worker/functions/helpers/test-failure-evidence.js";
import { resolveRepositoryVerificationPlan } from "../../verification/functions/verification-plan.js";
import { testExecutionCounts } from "../../../shared/tools/functions/toolkit/test-output-counts.js";
import { MERGE_CANDIDATE_CHECKOUT_PREFIX, MERGE_CHECK_FAILURE_KINDS, MERGE_DECLARED_CHECK_TIMEOUT_MS } from "../../../catalog/verification.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { installedComposerRoots, installedDependenciesMatchLockfile, installedNodeRoots, linkComposerVendorFromCheckout } from "../../verification/functions/prerequisite-adapters.js";
import { classifyNestedRunnerInfrastructureFailure } from "../../verification/functions/test-runner-failure.js";
import { validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";
import { runCloseoutTestCommandSync } from "./merge-closeout.js";
import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { passingCheckRunOnTree, recordMergeCandidateReuse } from "../../queue/functions/verification-receipts.js";
import { describeToolchain, toolchainFingerprint } from "../../settings/functions/verification-policy.js";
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

function runSelectedTests(paths, checkout, timeoutMs) {
  const end = Date.now() + timeoutMs;
  const results = [];
  for (const file of paths) {
    const remaining = end - Date.now();
    if (remaining <= 0) return { ok: false, timed_out: true, output: "Merge verification timed out" };
    const row = testRunner.sync("run", checkout, { paths: [file], timeoutMs: remaining, recorded_by: "merge" })?.results?.[0];
    if (row?.ok == null) return { ok: false, error_code: "ENOENT", output: row?.reason || "posse-guard unavailable" };
    results.push(row);
  }
  const failed = results.find(row => !row.ok);
  return { ok: results.length > 0 && !failed, status: failed ? 1 : 0, timed_out: !!failed?.timed_out,
    output: results.map(row => [row.stdout, row.stderr].join("\n")).join("\n"), file_results: results };
}

function namedChecks(jobs, checkout) {
  const payloads = succeededDevJobs(jobs).map(parseJobPayload);
  const pinned = payloads.filter(p => p._task_ab_test_command === true)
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
  // A baseline can only explain a candidate product failure. Run every candidate
  // first so a slow target suite cannot consume the budget for passing checks.
  const candidates = [...changed.added, ...changed.modified].map(file => {
    reset();
    const paths = [file];
    const modified = changed.modified.includes(file);
    const row = remaining() >= 1000 ? testRunner.sync("run", checkout, {
      paths, timeoutMs: remaining(), recorded_by: "merge",
    })?.results?.[0] : null;
    return { file, modified, paths, row };
  });
  return candidates.map(({ file, modified, paths, row }) => {
    const compare = modified && row?.outcome === "product_failed";
    if (compare && remaining() >= 1000) reset();
    const before = compare && remaining() >= 1000 ? testRunner.sync("baseline", checkout, {
      base: targetHead, paths, timeoutMs: remaining(),
    })?.results?.[0] : null;
    const debt = compare && isBaselineTestFailure(row, before);
    const ok = row?.ok === true || debt;
    // The spec reporter can show a synthetic passing file even when node:test
    // observed zero registered tests. Preserve Guard's verdict and keep the gate closed.
    const unavailable = !ok && ["unavailable", "infrastructure_error"].includes(row?.outcome);
    const reason = row?.reason || (remaining() < 1000 ? "merge budget exhausted" : "test worker unavailable");
    const noTests = reason === "no_tests_executed" || reason === "tests_skipped";
    const summary = reason === "no_tests_executed" && row?.runner === "node_test"
      && row.execution_evidence?.registered_tests === false
      ? "No registered node:test cases ran. Register a test or map the file to the repository test runner."
      : `Required test unavailable (${reason}).`;
    return { ...row, source: "indexed_test", result_source: row?.source, test: { name: file },
      ok, status: ok ? "passed" : unavailable ? "unavailable" : "failed",
      baseline_status: before?.status || (!modified ? "absent" : row?.ok ? "not_needed" : "unknown"),
      debt_only: debt, ...(ok ? {} : unavailable ? {
        failure_kind: noTests ? MERGE_CHECK_FAILURE_KINDS.NO_TESTS : MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER,
        failure_summary: summary, failure: { message: summary },
      } : {
        failure_kind: row?.timed_out ? MERGE_CHECK_FAILURE_KINDS.TIMEOUT
          : row?.ok === false ? MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE : MERGE_CHECK_FAILURE_KINDS.SPAWN_ERROR,
        failure: { message: row?.stderr || row?.stdout || reason },
      }) };
  });
}

/** Verify the staged tree without letting test side effects alter the merge. */
export function runDeclaredMergeCandidateChecks({ cwd, jobs = [], git, run = runCloseoutTestCommandSync, candidate = null, namedCommand = null, deadlineMs = null, reuseReceipts = true }) {
  const runInCheckout = ({ checkout, reset, candidateCommit = null, targetHead }) => {
    reset();
    const required = namedCommand ? [namedCommand] : [...new Set(namedChecks(jobs, checkout))];
    const reusable = reuseReceipts ? treeReceiptReuse({ jobs, git, cwd, checkout, candidateCommit }) : () => null;
    const results = required.map((command) => {
      const remainingMs = deadlineMs == null ? MERGE_DECLARED_CHECK_TIMEOUT_MS : deadlineMs - Date.now();
      if (remainingMs < 1000) return { ok: false, status: "failed", failure_kind: MERGE_CHECK_FAILURE_KINDS.TIMEOUT,
        test: { name: command }, failure: { message: "merge gate wall budget expired before this declared check" } };
      reset();
      const validation = validatePlannerTestCommandForRepository(command, checkout);
      if (!validation.ok) return { ok: false, status: "unavailable", failure_kind: MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER,
        test: { name: command }, note: validation.reason };
      const cwdRelative = validation.cwd_relative || null;
      const timeoutMs = Math.min(MERGE_DECLARED_CHECK_TIMEOUT_MS, remainingMs);
      const staticCheck = !!validation.check_intent;
      const reused = !Array.isArray(validation.unit_test_paths)
        ? reusable({ command, cwdRelative }) : null;
      if (reused) {
        return { ok: true, status: "passed", test: { name: command }, cwd_relative: cwdRelative, timeout_ms: timeoutMs,
          stdout: "", stderr: "", exit_code: 0, signal: null, reused: true,
          reuse_source_artifact_id: reused.artifact_id, reuse_source_job_id: reused.job_id,
          reuse_source_commit: reused.commit_hash };
      }
      const result = Array.isArray(validation.unit_test_paths)
        ? runSelectedTests(validation.unit_test_paths, checkout, timeoutMs)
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
        source: "job_test_command",
        test: { name: command }, cwd_relative: cwdRelative, timeout_ms: timeoutMs, ...(unavailable ? { note: result.output } : {}),
        stdout: result.stdout ?? result.output ?? "", stderr: result.stderr ?? "",
        exit_code: result.status, signal: result.signal ?? null,
        ...(!unavailable && (!result.ok || abnormal) ? { failure: { message: result.output || `merge check ended without a result (${failureKind})` } } : {}),
      };
      return outcome;
    });
    if (!namedCommand) {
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
