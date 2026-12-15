import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import { isBaselineTestFailure } from "../../worker/functions/helpers/test-failure-evidence.js";
import { resolveRepositoryVerificationPlan } from "../../verification/functions/verification-plan.js";
import { testExecutionCounts } from "../../../shared/tools/functions/toolkit/test-output-counts.js";
import { MERGE_CANDIDATE_CHECKOUT_PREFIX, MERGE_CHECK_FAILURE_KINDS, MERGE_DECLARED_CHECK_TIMEOUT_MS } from "../../../catalog/verification.js";
import fs from "node:fs";
import path from "node:path";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { installedComposerRoots, installedDependenciesMatchLockfile, installedNodeRoots, linkComposerVendorFromCheckout } from "../../verification/functions/prerequisite-adapters.js";
import { classifyNestedRunnerInfrastructureFailure } from "../../verification/functions/test-runner-failure.js";
import { validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";
import { NO_REGISTERED_TEST_CASES_MESSAGE, noRegisteredTestCasesRan } from "../../verification/functions/test-registration.js";
import { runCloseoutTestCommandSync, testCommandTerminationKind } from "./merge-closeout.js";
import { attachTemporaryMergeCheckout, createTemporaryMergeCheckoutPath, removeTemporaryMergeCheckout } from "./merge-temporary-checkouts.js";
import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { passingCheckRunOnTree, recordMergeCandidateReuse } from "../../queue/functions/verification-receipts.js";
import { describeToolchain, toolchainFingerprint } from "../../settings/functions/verification-policy.js";
import { environmentFilesFingerprint } from "../../verification/functions/receipt-fingerprint.js";

/**
 * Create one disposable checkout of the candidate for merge checks: `tree`,
 * the tree the merge will publish, or the staged index without one.
 */
export function withTemporaryMergeCandidateCheckout({ cwd, git, tree: candidateTree = null, dependencySources = [], mount = null }, use) {
  const checkout = createTemporaryMergeCheckoutPath(MERGE_CANDIDATE_CHECKOUT_PREFIX);
  let unmount = null;
  try {
    const prefix = String(git(["rev-parse", "--show-prefix"], cwd, { trim: false })).replace(/\r?\n$/, "");
    const projectCheckout = path.join(checkout, prefix);
    const tree = candidateTree || git(["write-tree"], cwd);
    const head = git(["rev-parse", "HEAD"], cwd);
    const commit = git(["commit-tree", tree, "-p", head, "-m", "Temporary merge verification candidate"], cwd);
    git(["worktree", "add", "--detach", checkout, commit], cwd);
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
    const attach = (branch) => attachTemporaryMergeCheckout(git, checkout, branch);
    return use({ checkout: projectCheckout, candidateCommit: commit, targetHead: head, reset, attach });
  } finally {
    // One that stays (files held open) is the next merge's repair to remove.
    try { unmount?.(); } finally { removeTemporaryMergeCheckout(git, cwd, checkout); }
  }
}

/** The distinct test commands succeeded dev/fix jobs declared for the merge gate. */
function succeededDevJobs(jobs = []) {
  return (jobs || []).filter((job) => job.status === "succeeded" && DEV_ROLE_JOB_TYPES.has(job.job_type));
}

const nestedPath = (value) => String(value || "").replace(/^\.\//u, "").replace(/\/+$/u, "");

// Whether a receipt's run read exactly the nested checkouts the candidate
// mounts (`nestedInputs`: path and tree), each clean. The main tree does not
// record an ignored clone, and a gitlink does not prove its files were
// there: without this a pass with the old library, or with none, stood for
// a candidate with a changed one (dc381d3 review F2, follow-up F2). A
// checkout the run read that the candidate no longer mounts counts too
// (follow-up F4). A receipt that names none (its run read none, or it
// predates the record) covers only a candidate that mounts none. One whose
// checkouts could not be read covers nothing.
export function receiptCoversNestedInputs(receipt, nestedInputs) {
  if (receipt?.nested_repositories_unknown === true) return false;
  const inputs = Array.isArray(nestedInputs) ? nestedInputs : [];
  const recorded = Array.isArray(receipt?.nested_repositories) ? receipt.nested_repositories : null;
  if (!recorded) return inputs.length === 0;
  if (recorded.length !== inputs.length || recorded.some((entry) => entry?.clean !== true)) return false;
  const trees = new Map(recorded.map((entry) => [nestedPath(entry.path), entry.tree]));
  return trees.size === recorded.length
    && inputs.every((input) => !!input?.tree && trees.get(nestedPath(input.path)) === input.tree);
}

// The submodules the candidate checkout has mounted, at the tree each
// holds: the gate's run reads these, so a reused receipt must have too.
function mountedPointerInputs(git, checkout, pointerPaths) {
  return pointerPaths.flatMap((relative) => {
    const folder = path.join(checkout, relative);
    if (!fs.existsSync(path.join(folder, ".git"))) return [];
    let tree = null;
    try { tree = String(git(["rev-parse", "HEAD^{tree}"], folder) || "").trim() || null; } catch { tree = null; }
    return [{ path: nestedPath(relative), tree }];
  });
}

// A declared command that already passed, on a clean commit with exactly the
// candidate's tree, the same nested checkouts and under the same toolchain and
// environment files, proved what running it here would prove: the merge gate
// reuses that receipt (verification-receipts.js) instead of running the
// command again.
function treeReceiptReuse({ jobs, git, cwd, checkout, candidateCommit, nestedInputs = null, pointerPaths = [] }) {
  const workItemId = jobs.map((job) => Number(job?.work_item_id)).find((id) => Number.isSafeInteger(id) && id > 0);
  if (!workItemId || !candidateCommit) return () => null;
  let candidateTree = null;
  try { candidateTree = String(git(["rev-parse", `${candidateCommit}^{tree}`], cwd) || "").trim() || null; } catch { candidateTree = null; }
  if (!candidateTree) return () => null;
  let identity = null;
  let inputs = null;
  const accept = (receipt) => {
    identity ||= { toolchain: toolchainFingerprint(describeToolchain({ projectDir: checkout })),
      environment: environmentFilesFingerprint(checkout) };
    inputs ||= [...(nestedInputs || []), ...mountedPointerInputs(git, checkout, pointerPaths)];
    return !!receipt.toolchain_fingerprint && receipt.toolchain_fingerprint === identity.toolchain
      && !!receipt.environment_files_fingerprint && receipt.environment_files_fingerprint === identity.environment
      && receiptCoversNestedInputs(receipt, inputs);
  };
  return ({ command, cwdRelative }) => {
    const source = passingCheckRunOnTree(workItemId, { command, cwdRelative, candidateTree, accept,
      treeOf: (commit) => git(["rev-parse", `${commit}^{tree}`], cwd) });
    if (!source) return null;
    recordMergeCandidateReuse(workItemId, source, { candidateTree, command });
    return source;
  };
}

/**
 * One decision for a posse-guard test row, shared by a declared check's file
 * selection and the changed-test checks. Guard's own timeout kills the child,
 * so a timed-out row can carry a signal: still a timeout, a flake. A process
 * that ended on a signal Guard did not send (`test_runner_killed`) did not
 * finish: unavailable with failure kind `signal`, advisory like a check that
 * could not run (catalog/verification.js MERGE_CHECK_FAILURE_KINDS). No row
 * (the worker did not answer) and any other infrastructure or unavailable
 * outcome could not run: advisory.
 */
export function classifyGuardTestRow(row) {
  if (row == null) return { status: "unavailable", failure_kind: MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER };
  if (row.ok === true) return { status: "passed", failure_kind: null };
  if (row.timed_out === true || row.outcome === "timed_out") return { status: "timed_out", failure_kind: MERGE_CHECK_FAILURE_KINDS.TIMEOUT };
  if (row.ok === false || row.outcome === "product_failed") return { status: "failed", failure_kind: MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE };
  if (row.reason === "test_runner_killed" || (row.signal && row.outcome === "infrastructure_error")) {
    return { status: "unavailable", failure_kind: MERGE_CHECK_FAILURE_KINDS.SIGNAL };
  }
  if (["unavailable", "infrastructure_error"].includes(row.outcome)) {
    return { status: "unavailable", failure_kind: ["no_tests_executed", "tests_skipped"].includes(row.reason)
      ? MERGE_CHECK_FAILURE_KINDS.NO_TESTS : MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER };
  }
  return { status: "failed", failure_kind: MERGE_CHECK_FAILURE_KINDS.SPAWN_ERROR };
}

// Runs a declared check's file selection one file at a time and keeps every
// file's evidence. The command's outcome is its most serious file: a product
// failure, then a killed test, then a timeout, then a file that could not
// run. Once the budget is spent or the worker stops answering, the remaining
// files are recorded as not run instead of discarding what already ran.
function runSelectedTests(paths, checkout, timeoutMs) {
  const end = Date.now() + timeoutMs;
  const files = [];
  let stopped = null;
  for (const file of paths) {
    if (!stopped && end - Date.now() <= 0) stopped = { status: "timed_out", note: "merge verification budget exhausted before this file" };
    if (stopped) {
      files.push({ file, row: null, status: stopped.status, note: stopped.note });
      continue;
    }
    const row = testRunner.sync("run", checkout, { paths: [file], timeoutMs: end - Date.now(), recorded_by: "merge" })?.results?.[0] ?? null;
    if (row == null) stopped = { status: "unavailable", note: "not run: the test worker stopped answering" };
    files.push({ file, row, ...classifyGuardTestRow(row), note: row == null ? "posse-guard unavailable" : null });
  }
  const file_results = files.map(({ file, row, status, note }) => row || { path: file, ok: null, status, reason: note });
  const product = files.find((entry) => entry.status === "failed");
  const killed = files.find((entry) => entry.failure_kind === MERGE_CHECK_FAILURE_KINDS.SIGNAL);
  const timedOut = files.find((entry) => entry.status === "timed_out");
  const unavailable = files.find((entry) => entry.status === "unavailable");
  // The file that decided the verdict reports first, under its own path, so
  // its failure heads the evidence whatever order the files ran in.
  const decisive = product || killed || timedOut || unavailable || null;
  const output = [...(decisive ? [decisive] : []), ...files.filter((entry) => entry !== decisive)]
    .map(({ file, row, note }) => (row
      ? [`${file}:`, row.stdout, row.stderr].filter((text) => text != null && text !== "").join("\n")
      : `${file}: ${note}`)).join("\n");
  // `verdict` is the runner's own decision. The caller classifies by it, never
  // by reading the combined output: another file's infrastructure error text
  // must not turn this file's assertion into a missing runner.
  if (product) return { ok: false, status: 1, timed_out: false, verdict: "failed", failure_kind: MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE, output, file_results };
  if (killed) return { ok: false, status: null, killed: true, signal: killed.row?.signal ?? null, timed_out: false, verdict: "signal", failure_kind: MERGE_CHECK_FAILURE_KINDS.SIGNAL, output, file_results };
  if (timedOut) return { ok: false, status: null, timed_out: true, verdict: "timed_out", failure_kind: MERGE_CHECK_FAILURE_KINDS.TIMEOUT, output, file_results };
  if (unavailable) return { ok: false, error_code: "ENOENT", verdict: "unavailable", failure_kind: unavailable.failure_kind, output: unavailable.row?.reason || unavailable.note || output, file_results };
  return files.length > 0
    ? { ok: true, status: 0, timed_out: false, verdict: "passed", failure_kind: null, output, file_results }
    : { ok: false, status: 1, timed_out: false, output, file_results };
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
  // Each run starts from a clean checkout. Once the budget is spent, nothing
  // else runs, so the checkout is not reset for it either.
  const candidates = [...changed.added, ...changed.modified].map(file => {
    const paths = [file];
    const modified = changed.modified.includes(file);
    if (remaining() < 1000) return { file, modified, paths, row: null };
    reset();
    const row = testRunner.sync("run", checkout, {
      paths, timeoutMs: remaining(), recorded_by: "merge",
    })?.results?.[0] ?? null;
    return { file, modified, paths, row };
  });
  return candidates.map(({ file, modified, paths, row }) => {
    const compare = modified && row?.outcome === "product_failed";
    if (compare && remaining() >= 1000) reset();
    const before = compare && remaining() >= 1000 ? testRunner.sync("baseline", checkout, {
      base: targetHead, paths, timeoutMs: remaining(),
    })?.results?.[0] : null;
    const debt = compare && isBaselineTestFailure(row, before);
    // The spec reporter can show a synthetic passing file even when node:test
    // observed zero registered tests. Preserve Guard's verdict: unavailable,
    // never passed. No row at all (the worker did not answer, or the budget ran
    // out before the file) is unavailable too, not a test failure.
    // A timeout is a flake: its own status, advisory, never a test failure.
    const verdict = debt ? { status: "passed", failure_kind: null } : classifyGuardTestRow(row);
    const ok = verdict.status === "passed";
    const timedOut = verdict.status === "timed_out";
    const unavailable = verdict.status === "unavailable";
    const reason = row?.reason || (remaining() < 1000 ? "merge budget exhausted" : "test worker unavailable");
    const killed = verdict.failure_kind === MERGE_CHECK_FAILURE_KINDS.SIGNAL;
    const summary = killed ? `Test process ended on ${row?.signal || "a signal"} before it finished (${reason}).`
      : noRegisteredTestCasesRan(row) ? NO_REGISTERED_TEST_CASES_MESSAGE : `Required test unavailable (${reason}).`;
    return { ...row, source: "indexed_test", result_source: row?.source, test: { name: file },
      ok, status: verdict.status,
      ...(unavailable || timedOut ? { advisory: true } : {}),
      baseline_status: before?.status || (!modified ? "absent" : row?.ok ? "not_needed" : "unknown"),
      debt_only: debt, ...(ok ? {} : unavailable ? {
        failure_kind: verdict.failure_kind, failure_summary: summary,
        failure: { message: [summary, killed ? row?.stderr || row?.stdout : null].filter(Boolean).join("\n") },
      } : {
        failure_kind: verdict.failure_kind,
        failure: { message: row?.stderr || row?.stdout || reason },
      }) };
  });
}

/** Verify the staged tree without letting test side effects alter the merge. */
export function runDeclaredMergeCandidateChecks({ cwd, jobs = [], git, run = runCloseoutTestCommandSync, candidate = null, namedCommand = null, deadlineMs = null, reuseReceipts = true, nestedInputs = null, pointerPaths = [] }) {
  const runInCheckout = ({ checkout, reset, candidateCommit = null, targetHead }) => {
    reset();
    const required = namedCommand ? [namedCommand] : [...new Set(namedChecks(jobs, checkout))];
    const reusable = reuseReceipts ? treeReceiptReuse({ jobs, git, cwd, checkout, candidateCommit, nestedInputs, pointerPaths }) : () => null;
    const results = required.map((command) => {
      const remainingMs = deadlineMs == null ? MERGE_DECLARED_CHECK_TIMEOUT_MS : deadlineMs - Date.now();
      // Never started: the budget is the machine's, not evidence about the change.
      if (remainingMs < 1000) return { ok: false, status: "unavailable", advisory: true, failure_kind: MERGE_CHECK_FAILURE_KINDS.TIMEOUT,
        test: { name: command }, note: "merge gate wall budget expired before this declared check",
        failure: { message: "merge gate wall budget expired before this declared check" } };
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
      // that timed out, was killed, or overflowed did run: never "could not
      // run". Of those, an overflow or a spawn failure blocks; a timeout is a
      // flake and a kill merges unverified (Mason 2026-12-14), as neither
      // stops assessment. A per-file selection carries the runner's own
      // verdict: text heuristics apply only to a plain command's output.
      const structured = typeof result.verdict === "string";
      const classified = structured ? {} : classifyNestedRunnerInfrastructureFailure(validation.execution_command || command, {
        status: result.error_code === "ENOENT" ? "infrastructure_error" : result.ok ? "passed" : "failed",
        code: result.error_code || result.status, stdout: result.stdout ?? result.output, stderr: result.stderr ?? "",
      }, { projectRoot: cwdRelative ? path.resolve(checkout, cwdRelative) : checkout });
      const missingRunner = !structured && [127, 9009].includes(result.status)
        && /not found|not recognized as an internal or external command/i.test(result.output);
      const counts = structured ? null : testExecutionCounts(result.output);
      // A static check (`go vet`, `cargo check`) reports no cases by design.
      const noTests = !structured && !staticCheck && result.ok && (result.no_tests || counts && (counts.total === 0 || counts.total === counts.skipped));
      const abnormal = result.timed_out || result.error_code === "ETIMEDOUT" || result.signal || result.killed
        || result.error_code === "ENOBUFS" || (result.error_code && result.error_code !== "ENOENT")
        || result.status == null && result.error_code !== "ENOENT";
      const unavailable = structured ? result.verdict === "unavailable"
        : !abnormal && (noTests || missingRunner || result.error_code === "ENOENT" || classified.status === "infrastructure_error");
      const failureKind = unavailable
        ? structured ? result.failure_kind || MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER
          : noTests ? MERGE_CHECK_FAILURE_KINDS.NO_TESTS : MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER
        : testCommandTerminationKind(result) || (!result.ok ? MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE : null);
      const timedOut = !unavailable && (result.timed_out === true || result.error_code === "ETIMEDOUT");
      const killed = failureKind === MERGE_CHECK_FAILURE_KINDS.SIGNAL;
      const outcome = { ok: !unavailable && result.ok && !abnormal,
        status: unavailable || killed ? "unavailable" : timedOut ? "timed_out" : result.ok && !abnormal ? "passed" : "failed",
        ...(timedOut || killed ? { advisory: true } : {}),
        ...(failureKind ? { failure_kind: failureKind } : {}),
        ...(classified.missing_runtime_capabilities ? { missing_runtime_capabilities: classified.missing_runtime_capabilities } : {}),
        source: "job_test_command",
        test: { name: command }, cwd_relative: cwdRelative, timeout_ms: timeoutMs, ...(unavailable ? { note: result.output } : {}),
        stdout: result.stdout ?? result.output ?? "", stderr: result.stderr ?? "",
        exit_code: result.status, signal: result.signal ?? null,
        ...(Array.isArray(result.file_results) ? { file_results: result.file_results } : {}),
        ...(!unavailable && (!result.ok || abnormal) ? { failure: { message: result.output || (killed
          ? `merge check ended on ${result.signal || "a signal"} before it finished`
          : `merge check ended without a result (${failureKind})`) } } : {}),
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
    const timedOut = results.filter((result) => result.status === "timed_out").length;
    // A check that could not run is advisory, as it is at assessment: the merge
    // proceeds and records it unverified (merge-gate-outcome-record). A
    // declared check stays open until the target comparison shows the change
    // itself made it unrunnable (workflow-merge, classifyUnavailableMergeCheck).
    const pending = results.filter((result) => result.status === "unavailable" && result.advisory !== true).length;
    return { ok: failed === 0 && pending === 0, source: "job_test_command", matched: results.length, passed, failed, unavailable,
      timed_out: timedOut, results,
      summary: `declared merge candidate checks: ${passed} passed, ${failed} failed, ${unavailable} unavailable${timedOut ? `, ${timedOut} timed out` : ""}`,
    };
  };
  return candidate ? runInCheckout(candidate) : withTemporaryMergeCandidateCheckout({ cwd, git }, runInCheckout);
}
