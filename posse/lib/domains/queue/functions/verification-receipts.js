// Read-side view of deterministic test-execution receipts for merge
// decisions: which checks actually ran, and how they ended, on the exact
// commit about to be merged.

import { getDb } from "../../../shared/storage/functions/index.js";
import { getArtifact, storeArtifact } from "./artifacts.js";
import {
  MERGE_DEBT_RANGE_RECEIPT_COMMITS,
  MERGE_DEBT_RANGE_RECEIPT_ROWS,
  TEST_EXECUTION_RECEIPT_KIND,
  TEST_EXECUTION_RECEIPT_MIME_TYPE,
  TEST_EXECUTION_REUSE_KIND,
} from "../../../catalog/verification.js";

const COMMIT_RE = /^[0-9a-f]{40,64}$/;

function normalizedCommit(value) {
  const commit = String(value || "").trim().toLowerCase();
  return COMMIT_RE.test(commit) ? commit : null;
}

function parseReceipt(artifact) {
  if (!artifact?.content_json) return null;
  try {
    const parsed = typeof artifact.content_json === "string"
      ? JSON.parse(artifact.content_json)
      : artifact.content_json;
    return parsed?.kind === TEST_EXECUTION_RECEIPT_KIND ? parsed : null;
  } catch {
    return null;
  }
}

// Preserve execution selection in the read-side projection. The planned
// command can remain broad even when the runner executed exact files only.
function executionSelection(receipt) {
  const runs = [receipt, ...(Array.isArray(receipt.check_runs) ? receipt.check_runs : [])];
  const paths = [...new Set(runs.flatMap(run => [
    ...(Array.isArray(run.unit_test_paths) ? run.unit_test_paths : []),
    ...(Array.isArray(run.file_results) ? run.file_results.map(file => file.path) : []),
  ]).filter(file => typeof file === "string" && file.trim()))];
  return {
    execution_command: receipt.execution_command || null,
    scope_limited: paths.length > 0 || runs.some(run => Array.isArray(run.unit_test_paths))
      || receipt.tree_state === "reviewed_scope",
    unit_test_paths: paths,
  };
}

/**
 * The newest post-change receipt of each check (plan) that ran on exactly
 * `commitHash`, across every job of the work item, newest first.
 */
export function postChangeReceiptsAtCommit(workItemId, commitHash, { limit = 256 } = {}) {
  const commit = normalizedCommit(commitHash);
  if (!workItemId || !commit) return [];
  const rows = getDb().prepare(`
    SELECT id
    FROM artifacts
    WHERE work_item_id = ? AND mime_type = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(workItemId, TEST_EXECUTION_RECEIPT_MIME_TYPE, limit);
  const seenPlans = new Set();
  const receipts = [];
  for (const row of rows) {
    const artifact = getArtifact(row.id);
    const receipt = parseReceipt(artifact);
    if (receipt?.phase !== "post_change") continue;
    if (normalizedCommit(receipt.commit_hash) !== commit && normalizedCommit(receipt.executed_commit_hash) !== commit) continue;
    const planKey = String(receipt.plan_id || receipt.command || row.id);
    if (seenPlans.has(planKey)) continue;
    seenPlans.add(planKey);
    receipts.push({
      artifact_id: Number(row.id),
      job_id: artifact.job_id == null ? null : Number(artifact.job_id),
      command: String(receipt.command || "").slice(0, 300) || null,
      source: receipt.source || null,
      status: String(receipt.status || "unknown"),
      coverage_status: String(receipt.coverage_status || "unknown"),
      commit_hash: commit,
      test_counts: receipt.test_counts || null,
      ...executionSelection(receipt),
    });
  }
  return receipts;
}

/**
 * Committed registry checks (posse.verification.json) that the jobs' latest
 * post-change receipts left to the merge candidate because another task of
 * the work item was still open (`runs_at: "integration"`), as
 * `{ command, cwd_relative }`. The merge gate runs them; nothing else does.
 */
export function deferredRegistryChecksForJobs(jobIds = [], { limit = 512 } = {}) {
  const ids = [...new Set((jobIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (ids.length === 0) return [];
  const rows = getDb().prepare(`
    SELECT id, job_id
    FROM artifacts
    WHERE job_id IN (${ids.map(() => "?").join(", ")}) AND mime_type = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(...ids, TEST_EXECUTION_RECEIPT_MIME_TYPE, limit);
  const latest = new Set();
  const checks = new Map();
  for (const row of rows) {
    if (latest.has(row.job_id)) continue;
    const receipt = parseReceipt(getArtifact(row.id));
    if (receipt?.phase !== "post_change") continue;
    latest.add(row.job_id);
    for (const check of Array.isArray(receipt.deferred_checks) ? receipt.deferred_checks : []) {
      // Only registry checks carry a stage; "assessment" deferrals belong to
      // final review, whose assessed commit runs them.
      const command = String(check?.command || "").trim();
      if (!command || !check.stage || check.runs_at === "assessment") continue;
      const cwdRelative = check.cwd_relative || null;
      checks.set(`${command}\0${cwdRelative || ""}`, { command, cwd_relative: cwdRelative });
    }
  }
  return [...checks.values()];
}

/**
 * The newest passing post-change run of `command` (run in `cwdRelative`) on a
 * clean commit whose tree is `candidateTree`, across the work item's jobs, or
 * null. The same command on the same tree proves the same thing, so the merge
 * gate reuses this run instead of executing it again. A run that executed
 * only selected files, or reported no cases, never stands for the command.
 * `treeOf(commit)` resolves a commit's tree; `accept(receipt)` vets the
 * receipt's toolchain and environment identity.
 */
export function passingCheckRunOnTree(workItemId, {
  command,
  cwdRelative = null,
  candidateTree,
  treeOf,
  accept = () => true,
  limit = 256,
} = {}) {
  const wanted = String(command || "").trim();
  const tree = String(candidateTree || "").trim();
  if (!workItemId || !wanted || !tree || typeof treeOf !== "function") return null;
  const wantedCwd = cwdRelative && cwdRelative !== "." ? String(cwdRelative) : null;
  const rows = getDb().prepare(`
    SELECT id
    FROM artifacts
    WHERE work_item_id = ? AND mime_type = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(workItemId, TEST_EXECUTION_RECEIPT_MIME_TYPE, limit);
  const trees = new Map();
  for (const row of rows) {
    const artifact = getArtifact(row.id);
    const receipt = parseReceipt(artifact);
    if (receipt?.phase !== "post_change" || receipt.tree_state !== "clean") continue;
    // A command the receipt deferred did not run there, whatever a scoped
    // run that kept its name reports.
    if ((Array.isArray(receipt.deferred_checks) ? receipt.deferred_checks : []).some((check) =>
      String(check?.command || "").trim() === wanted && (check.cwd_relative || null) === wantedCwd)) continue;
    const runs = Array.isArray(receipt.check_runs) && receipt.check_runs.length > 0 ? receipt.check_runs : [receipt];
    // Only the declared command itself, run whole: a run narrowed to selected
    // files (unit_test_paths, or per-file results) keeps the command's name
    // but proves only those files.
    const run = runs.find((candidate) => String(candidate?.command || "").trim() === wanted
      && (candidate.cwd_relative || null) === wantedCwd
      && candidate.status === "passed"
      && candidate.coverage_status !== "none_executed"
      && !(Array.isArray(candidate.unit_test_paths) && candidate.unit_test_paths.length > 0)
      && !(Array.isArray(candidate.file_results) && candidate.file_results.length > 0));
    if (!run || !accept(receipt)) continue;
    const commit = normalizedCommit(receipt.executed_commit_hash) || normalizedCommit(receipt.commit_hash);
    if (!commit) continue;
    if (!trees.has(commit)) {
      let value = null;
      try { value = String(treeOf(commit) || "").trim() || null; } catch { value = null; }
      trees.set(commit, value);
    }
    if (trees.get(commit) !== tree) continue;
    return { artifact_id: Number(row.id), job_id: artifact.job_id == null ? null : Number(artifact.job_id),
      commit_hash: commit, receipt, run };
  }
  return null;
}

/** Record that the merge gate reused `source` (passingCheckRunOnTree) for a candidate tree. */
export function recordMergeCandidateReuse(workItemId, source, { candidateTree, command }) {
  if (!workItemId || !Number.isSafeInteger(Number(source?.artifact_id))) return null;
  try {
    return storeArtifact({
      work_item_id: Number(workItemId),
      job_id: source.job_id,
      artifact_type: "log",
      content_json: {
        kind: TEST_EXECUTION_REUSE_KIND,
        schema_version: 1,
        source_artifact_id: Number(source.artifact_id),
        source_job_id: source.job_id,
        plan_id: source.receipt?.plan_id || null,
        commit_hash: source.commit_hash,
        command,
        consumer: { phase: "merge_candidate", candidate_tree: candidateTree },
        observed_at: new Date().toISOString(),
      },
    }).id;
  } catch {
    return null;
  }
}

/**
 * Commits where `command` (run in `cwdRelative`) passed, newest first, across
 * every work item: a work item's start baseline on the target, or a
 * post-change run. The merge gate starts debt attribution at the newest one
 * still on the target, instead of the candidate's merge base.
 */
export function passingReceiptCommits(command, {
  cwdRelative = null,
  rowLimit = MERGE_DEBT_RANGE_RECEIPT_ROWS,
  commitLimit = MERGE_DEBT_RANGE_RECEIPT_COMMITS,
} = {}) {
  const wanted = String(command || "").trim();
  if (!wanted) return [];
  const wantedCwd = cwdRelative && cwdRelative !== "." ? String(cwdRelative) : null;
  const rows = getDb().prepare(`
    SELECT id
    FROM artifacts
    WHERE mime_type = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(TEST_EXECUTION_RECEIPT_MIME_TYPE, rowLimit);
  const commits = [];
  for (const row of rows) {
    const receipt = parseReceipt(getArtifact(row.id));
    if (!receipt || receipt.status !== "passed" || String(receipt.command || "").trim() !== wanted) continue;
    // A broad plan label can survive selection of just a few test files.
    // Such a pass cannot move the known-good baseline for the full command.
    if (executionSelection(receipt).scope_limited) continue;
    const receiptCwd = receipt.cwd_relative ?? (receipt.normalized_cwd && receipt.normalized_cwd !== "." ? receipt.normalized_cwd : null);
    if ((receiptCwd || null) !== wantedCwd) continue;
    const commit = normalizedCommit(receipt.executed_commit_hash) || normalizedCommit(receipt.commit_hash);
    if (!commit || commits.includes(commit)) continue;
    commits.push(commit);
    if (commits.length >= commitLimit) break;
  }
  return commits;
}

/** The work item's newest dev/fix commit: what its branch head normally is. */
export function latestImplementationCommit(workItemId) {
  const row = getDb().prepare(`
    SELECT a.commit_hash
    FROM job_attempts a
    JOIN jobs j ON j.id = a.job_id
    WHERE j.work_item_id = ?
      AND j.job_type IN ('dev', 'fix')
      AND a.commit_hash IS NOT NULL
      AND TRIM(a.commit_hash) != ''
    ORDER BY a.id DESC
    LIMIT 1
  `).get(workItemId);
  return normalizedCommit(row?.commit_hash);
}

/** Historical successes for gate explanation only; never candidate authorization. */
export function historicalPassingChecks(workItemId, commands = [], { limit = 256 } = {}) {
  const wanted = new Set(commands);
  if (!workItemId || wanted.size === 0) return [];
  const rows = getDb().prepare(`SELECT id FROM artifacts WHERE work_item_id = ? AND mime_type = ? ORDER BY id DESC LIMIT ?`)
    .all(workItemId, TEST_EXECUTION_RECEIPT_MIME_TYPE, limit);
  const seen = new Set();
  const checks = [];
  for (const row of rows) {
    const artifact = getArtifact(row.id);
    const receipt = parseReceipt(artifact);
    if (receipt?.phase !== "post_change" || receipt.status !== "passed" || !wanted.has(receipt.command)) continue;
    const commit = normalizedCommit(receipt.executed_commit_hash) || normalizedCommit(receipt.commit_hash);
    if (!commit || seen.has(receipt.command)) continue;
    seen.add(receipt.command);
    checks.push({ command: receipt.command, commit_hash: commit, job_id: artifact.job_id, artifact_id: row.id,
      test_counts: receipt.test_counts || null, ...executionSelection(receipt) });
  }
  return checks;
}
