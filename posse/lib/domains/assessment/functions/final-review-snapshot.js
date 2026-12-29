import { EXECUTED_VERIFICATION_STATUSES, JOB_TESTS_DEFERRED_TO_INTEGRATION } from "../../../catalog/verification.js";
import { buildFollowUpEvidence } from "../../planning/functions/follow-up-context.js";
import { INHERITED_REQUIREMENT_DETAIL, renderRequirementContracts } from "../../planning/functions/requirement-contract.js";
import { requirementRenderOptions } from "../../planning/functions/requirement-inheritance.js";
import { renderUnresolvedScopeRequests } from "../../queue/functions/scope-expansion.js";
// The immutable snapshot a final review judges: the task contract from the job
// row (never from the agent's arguments), the declared tests' result on the
// current workspace, and the job's own uncommitted change. A work item's
// worktree is shared by sibling jobs, so the change is limited to this job's
// declared scope. The diff is inlined up to a size limit; the changed-file list
// is always complete, and the reviewer reads what the inline diff omits.

import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { gitExecAsync } from "../../git/functions/utils.js";
import { listIgnoredRepoPaths } from "../../git/functions/ignored-paths.js";
import { unifiedLineDiff } from "../../../shared/format/functions/line-diff.js";
import {
  FINAL_REVIEW_DELTA_INLINE_MAX_CHARS,
  FINAL_REVIEW_DIFF_INLINE_MAX_CHARS,
  FINAL_REVIEW_TEST_OUTPUT_MAX_CHARS,
} from "../../../catalog/final-review.js";
import { developerTestResults, renderChangedFileChecks } from "./final-review-checks.js";
import { renderRepositoryCanonicalChecks, renderVerificationCheckRun } from "../../worker/functions/helpers/test-receipt-evidence.js";

const SCOPE_FIELDS = Object.freeze(["files_to_modify", "files_to_create", "files_to_delete"]);
const MAX_UNTRACKED_FILE_CHARS = 20_000;
const MAX_SNAPSHOT_FILE_CHARS = 400_000;

function normalizeRepoPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function finalReviewScope(payload = {}) {
  const files = new Set();
  for (const field of SCOPE_FIELDS) {
    for (const entry of Array.isArray(payload?.[field]) ? payload[field] : []) {
      const normalized = normalizeRepoPath(entry);
      if (normalized) files.add(normalized);
    }
  }
  const roots = (Array.isArray(payload?.create_roots) ? payload.create_roots : [])
    .map(normalizeRepoPath)
    .filter(Boolean);
  return { files, roots, declared: files.size > 0 || roots.length > 0 };
}

function inScope(repoPath, scope) {
  if (!scope.declared) return true;
  if (scope.files.has(repoPath)) return true;
  return scope.roots.some((root) => repoPath === root || repoPath.startsWith(`${root}/`));
}

// `git status --porcelain=v1 -z`: "XY path\0", with the original path in a
// second field for renames and copies.
export function parsePorcelainZ(output) {
  const tokens = String(output || "").split("\0").filter(Boolean);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const code = token.slice(0, 2);
    const entryPath = normalizeRepoPath(token.slice(3));
    const moved = code.includes("R") || code.includes("C");
    const previousPath = moved ? normalizeRepoPath(tokens[++index]) : null;
    if (entryPath) entries.push({ code, path: entryPath, previousPath, untracked: code === "??" });
  }
  return entries;
}

function readUntrackedFile(cwd, repoPath, maxChars = MAX_UNTRACKED_FILE_CHARS) {
  let fd = null;
  try {
    const absolute = path.resolve(cwd, repoPath);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return { text: fs.readlinkSync(absolute), mode: "120000", stat: "new symlink" };
    if (!stat.isFile()) return null;
    const relative = path.relative(fs.realpathSync(cwd), fs.realpathSync(absolute));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    // The file can change after lstat. O_NOFOLLOW prevents a last-component
    // symlink swap from redirecting this read outside the repository.
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    const text = fs.readFileSync(fd, "utf8");
    if (text.includes("\0")) return { text: "(binary file)", mode: null, stat: null, truncated: true };
    return { text: text.slice(0, maxChars), mode: null, stat: null, truncated: text.length > maxChars };
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

/** The job's scoped change on the current workspace: files, stats, and diff text. */
export async function collectScopedChange(cwd, payload = {}, { git = gitExecAsync, ignorePaths = new Set() } = {}) {
  const scope = finalReviewScope(payload);
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], cwd, { trim: false });
  // Porcelain paths are relative to the repository root; the declared scope
  // and every read below are relative to cwd, which is a subdirectory when the
  // project is nested in its repository. Keep the project's entries and make
  // them cwd-relative. A rename source outside the project keeps its root path.
  let prefix = "";
  try {
    prefix = normalizeRepoPath(await git(["rev-parse", "--show-prefix"], cwd, { trim: false }));
  } catch {
    // No prefix answer: treat cwd as the repository root, as before.
  }
  const projectPath = (repoPath) => (repoPath?.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : repoPath);
  const projectEntries = !prefix ? parsePorcelainZ(status) : parsePorcelainZ(status)
    .filter((entry) => entry.path.startsWith(`${prefix}/`))
    .map((entry) => ({ ...entry, path: projectPath(entry.path), previousPath: projectPath(entry.previousPath) }));
  const entries = projectEntries.filter((entry) => !ignorePaths.has(entry.path)).filter((entry) => inScope(entry.path, scope)
    || (entry.code.includes("R") && entry.previousPath && inScope(entry.previousPath, scope)));
  const ignored = await listIgnoredRepoPaths(cwd, [...scope.files], { git });
  for (const entry of ignored) {
    if (!ignorePaths.has(entry.path) && !entries.some(file => file.path === entry.path)
      && readUntrackedFile(cwd, entry.path) != null) {
      entries.push({ path: entry.path, code: "??", untracked: true });
    }
  }
  const renames = entries.filter((entry) => entry.code.includes("R") && entry.previousPath)
    .map((entry) => ({ from: entry.previousPath, to: entry.path,
      outsideScope: scope.declared && (!inScope(entry.previousPath, scope) || !inScope(entry.path, scope)) }));
  const tracked = [...new Set(entries.filter((entry) => !entry.untracked)
    .flatMap((entry) => [entry.path, ...(entry.code.includes("R") && entry.previousPath ? [entry.previousPath] : [])])
    .filter((file) => inScope(file, scope)))];
  const untracked = entries.filter((entry) => entry.untracked).map((entry) => entry.path);
  let diff = "";
  const stats = new Map();
  if (tracked.length > 0) {
    // --relative: diff headers and numstat paths name files as the scope does.
    diff = String(await git(["diff", "HEAD", "--relative", "--no-color", "--no-ext-diff", "--", ...tracked], cwd, { trim: false }) || "");
    const numstat = String(await git(["diff", "HEAD", "--relative", "--numstat", "--", ...tracked], cwd, { trim: false }) || "");
    for (const line of numstat.split("\n")) {
      const [added, removed, ...rest] = line.split("\t");
      const file = normalizeRepoPath(rest.join("\t"));
      if (file) stats.set(file, `+${added} -${removed}`);
    }
  }
  for (const file of untracked) {
    const content = readUntrackedFile(cwd, file);
    if (content == null) continue;
    const lines = content.text.split("\n");
    stats.set(file, content.stat || `new, ${lines.length} lines`);
    diff += `${diff ? "\n" : ""}diff --git a/${file} b/${file}\n${content.mode ? `new file mode ${content.mode}` : "new file"}\n--- /dev/null\n+++ b/${file}\n${lines.map((line) => `+${line}`).join("\n")}\n`;
  }
  const files = [...new Set([...tracked, ...untracked])].sort();
  return {
    files: files.map((file) => ({ path: file, stat: stats.get(file) || (untracked.includes(file) ? "new" : "changed") })),
    renames,
    // Preserve discovery diagnostics without excluding authorized files.
    ignored,
    diff,
    digest: createHash("sha256").update(diff).digest("hex"),
    scopeDeclared: scope.declared,
  };
}

/**
 * The reviewed state of the job's scoped files, kept in memory with the parked
 * reviewer so its next turn sees only what changed since it reported. Read in
 * process with the same in-repository guards as the snapshot diff; the
 * reviewer is sandboxed, so nothing here runs a subprocess on its behalf.
 *
 * @returns {Map<string, { text: string, truncated: boolean } | null>} null: absent
 */
export function snapshotReviewedFiles(cwd, payload = {}, change = {}, { alsoPaths = [] } = {}) {
  const scope = finalReviewScope(payload);
  const paths = new Set([
    ...scope.files,
    ...(Array.isArray(change?.files) ? change.files.map((file) => file.path) : []),
    ...alsoPaths,
  ].map(normalizeRepoPath).filter(Boolean));
  const files = new Map();
  for (const repoPath of [...paths].sort()) {
    const content = readUntrackedFile(cwd, repoPath, MAX_SNAPSHOT_FILE_CHARS);
    files.set(repoPath, content == null ? null : { text: content.text, truncated: content.truncated === true });
  }
  return files;
}

function fileDiffSection(diff, repoPath) {
  const sections = String(diff || "").split(/^(?=diff --git )/m);
  return sections.find((section) => section.startsWith("diff --git ")
    && section.split("\n", 1)[0].endsWith(` b/${repoPath}`)) || null;
}

/**
 * What changed in the scoped files between the reviewer's last report and now:
 * the diff of the diff. A file the reviewer saw unchanged from the base has no
 * earlier snapshot, so its change since the report is its diff from the base.
 */
export function diffSinceReview(previous, current, change = {}) {
  const changed = [];
  const sections = [];
  const paths = new Set([...previous.keys(), ...current.keys()]);
  for (const repoPath of [...paths].sort()) {
    const after = current.get(repoPath) ?? null;
    if (!previous.has(repoPath)) {
      const section = fileDiffSection(change.diff, repoPath);
      if (section) {
        changed.push({ path: repoPath, status: "first changed since your report" });
        sections.push(section.endsWith("\n") ? section : `${section}\n`);
      }
      continue;
    }
    const before = previous.get(repoPath) ?? null;
    if ((before?.text ?? null) === (after?.text ?? null)) continue;
    const status = before == null ? "created" : after == null ? "deleted" : "modified";
    if (before?.truncated || after?.truncated) {
      changed.push({ path: repoPath, status: `${status}; too large to diff inline, read it` });
      continue;
    }
    const diff = unifiedLineDiff(before?.text ?? null, after?.text ?? null, { path: repoPath });
    if (diff == null) {
      changed.push({ path: repoPath, status: `${status}; rewritten, read it` });
      continue;
    }
    changed.push({ path: repoPath, status });
    sections.push(diff);
  }
  return { changed, diff: sections.join("") };
}

function tail(text, max) {
  const value = String(text || "").trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

// Broad suites this review does not run, and where their receipt comes from.
function renderDeferredChecks(testRun) {
  const deferred = Array.isArray(testRun?.deferred_checks) ? testRun.deferred_checks : [];
  const blocked = Array.isArray(testRun?.blocked_test_paths) ? testRun.blocked_test_paths : [];
  if (!deferred.length && !blocked.length) return null;
  return [
    "NOT RUN IN THIS REVIEW (receipt pending; do not block on these):",
    ...blocked.map((file) => "- " + file + " is awaiting another job's edits."),
    ...deferred.map((check) => `- \`${check.command}\`${check.cwd_relative ? ` in ${check.cwd_relative}` : ""}: ${check.runs_at === "assessment"
      ? `the repository's declared ${check.stage === "canonical" ? "canonical suite" : "check"}; it runs once on the assessed commit after handoff, and the assessor judges that receipt.`
      : "a broad suite; it runs on the merge candidate once the work item's other tasks finish."}`),
  ].join("\n");
}

// Tests the developer asked the harness to run that did not run, from the tool
// record. A later run of the same file replaces an earlier refusal.
function renderUnrunDeveloperTests(job, attemptId, agentCallId) {
  const latest = new Map();
  for (const result of developerTestResults(job, attemptId, agentCallId)) {
    const file = path.posix.normalize(String(result.path).trim().replace(/\\/g, "/"));
    latest.set(file, result);
  }
  const unrun = [...latest.values()].filter((result) => result.outcome === "unavailable");
  if (!unrun.length) return null;
  return ["TESTS THE DEVELOPER REQUESTED THAT DID NOT RUN (harness record; not task requirements):",
    ...unrun.slice(0, 12).map((result) => `- ${JSON.stringify(result.path).slice(1, -1)}: ${result.reason || "unavailable"}`),
    ...(unrun.length > 12 ? [`… and ${unrun.length - 12} more unavailable tests.`] : []),
  ].join("\n");
}

function renderReviewTests(run) {
  if (!run) return null;
  if (!run.refreshed_test_paths?.length) return renderTestRun(run, "CHANGED TEST FILES");
  return [renderTestRun(run, "CHANGED FILES AND DEVELOPER TESTS"),
    list("Unchanged tests selected for fresh verification", run.refreshed_test_paths)].join("\n");
}

function renderTestRun(testRun, label = "DECLARED TESTS") {
  if (!testRun || testRun.status === "skipped" && !testRun.command && !testRun.test_counts) return `${label}: none declared for this task.`;
  const deferred = renderDeferredChecks(testRun);
  if (testRun.status === "invalid_test_plan" && testRun.reason === JOB_TESTS_DEFERRED_TO_INTEGRATION && deferred) {
    return `${label}: no test file of this task runs in review.\n${deferred}`;
  }
  if (testRun.status === "invalid_test_plan") {
    return `${label}: \`${testRun.command || "(unknown)"}\` could not run (${testRun.reason || "invalid plan"}).`;
  }
  const files = Array.isArray(testRun.file_results) ? testRun.file_results : [];
  const counts = files.length === 0 && testRun.test_counts && Number.isFinite(testRun.test_counts.total)
    ? `, ${testRun.test_counts.total} test(s)`
    : "";
  const exit = testRun.code ?? testRun.exit_code;
  const executionLabel = EXECUTED_VERIFICATION_STATUSES.has(testRun.status)
    ? "ran on the current workspace" : "verification result";
  const checks = Array.isArray(testRun.check_runs)
    ? [...testRun.check_runs.map((check) => `- ${renderVerificationCheckRun(check)}`),
      renderRepositoryCanonicalChecks(testRun)].filter(Boolean).join("\n")
    : null;
  return [
    `${label}: \`${testRun.command || "(no runnable command)"}\` ${executionLabel}: ${String(testRun.status || "unknown").toUpperCase()}${exit != null ? ` (exit ${exit})` : ""}${counts}${testRun.reason ? `, ${testRun.reason}` : ""}.`,
    counts || files.some(file => file.test_counts)
      ? "Discovery evidence: counts describe reported cases only; they do not establish that every newly authored case ran or that browser behavior was exercised." : null,
    checks ? `CHECK RESULTS:\n${checks}` : null,
    deferred,
    ...files.map((file) => [
      `- ${file.path}: ${String(file.outcome || file.status || "unknown").toUpperCase()} (runner: ${file.runner || "unknown"}; tests: ${file.test_counts?.total ?? "unknown"}${file.reused ? "; reused runner result" : ""})`,
      file.command ? `  Command: ${file.command}` : null,
      "```text",
      tail([file.stdout, file.stderr].filter(Boolean).join("\n"), Math.min(2000, Math.floor(FINAL_REVIEW_TEST_OUTPUT_MAX_CHARS / Math.max(1, files.length)))),
      "```",
    ].filter(line => line != null).join("\n")),
    files.length > 0 ? null : "```text",
    files.length > 0 ? null : tail([testRun.stdout, testRun.stderr].filter(Boolean).join("\n"), FINAL_REVIEW_TEST_OUTPUT_MAX_CHARS),
    files.length > 0 ? null : "```",
  ].filter((line) => line != null).join("\n");
}

function list(label, values) {
  const entries = (Array.isArray(values) ? values : values ? [values] : []).map(String).filter(Boolean);
  return entries.length > 0 ? `${label}:\n${entries.map((entry) => `- ${entry}`).join("\n")}` : null;
}

/**
 * The reviewer's local evidence block: contract, test result, change. Appended
 * after the remotely composed reviewer prompt, never sent to the remote.
 */
export function renderFinalReviewEvidence({ job, attemptId = null, agentCallId = null, workItem, payload = {}, change, testRun, changedTestRun = null, checks = null }) {
  const diff = String(change?.diff || "");
  const inline = diff.length <= FINAL_REVIEW_DIFF_INLINE_MAX_CHARS
    ? diff
    : diff.slice(0, FINAL_REVIEW_DIFF_INLINE_MAX_CHARS);
  const files = Array.isArray(change?.files) ? change.files : [];
  const renames = Array.isArray(change?.renames) ? change.renames : [];
  const ignored = Array.isArray(change?.ignored) ? change.ignored : [];
  const requirementOptions = requirementRenderOptions(job);
  const siblingsBuildOnJob = requirementOptions.inherited === INHERITED_REQUIREMENT_DETAIL.CONSTRAINED;
  return [
    "═══ FINAL REVIEW SNAPSHOT ═══",
    renderUnresolvedScopeRequests(payload),
    "TASK CONTRACT:",
    renderRequirementContracts(payload, requirementOptions),
    buildFollowUpEvidence(workItem),
    `Work item: ${workItem?.title || "(untitled)"}`,
    // The whole request is put to the reviewer of a job nothing builds on. A
    // job that siblings still build on is reviewed against its own task.
    !workItem?.description ? null : siblingsBuildOnJob
      ? "Work item description: not shown. Sibling tasks own the rest of this work item; review this task against its own specification and criteria below."
      : `Work item description: ${workItem.description}`,
    `Task: ${job?.title || "(untitled)"}`,
    (payload.root_task_spec || payload.original_task_spec || payload.task_spec || payload.instructions)
      ? `Task specification:\n${payload.root_task_spec || payload.original_task_spec || payload.task_spec || payload.instructions}` : null,
    payload._shared_plan_context
      ? `Plan-wide context (holds for every job of the plan; background and boundaries, not this task's requirements):\n${payload._shared_plan_context}` : null,
    payload.fix_instructions ? `Required repair (the original contract still applies):\n${payload.fix_instructions}` : null,
    list("Success criteria", payload.success_criteria),
    renderUnrunDeveloperTests(job, attemptId, agentCallId),
    list("Declared scope", [...SCOPE_FIELDS.flatMap((field) => payload[field] || []), ...(payload.create_roots || []).map((root) => `${root}/**`)]),
    "",
    renderTestRun(testRun),
    renderReviewTests(changedTestRun),
    renderChangedFileChecks(checks),
    "",
    files.length === 0
      ? "CHANGED FILES: none in the declared scope."
      : `CHANGED FILES (${files.length}, complete list):\n${files.map((file) => `- ${file.path} (${file.stat})`).join("\n")}`,
    renames.length === 0 ? null : `RENAMES TOUCHING DECLARED SCOPE:\n${renames.map((entry) => `- ${entry.from} -> ${entry.to}${entry.outsideScope ? " (one path outside declared scope)" : ""}`).join("\n")}`,
    ignored.length === 0 ? null : [
      "EXACT SCOPED PATHS MATCHING IGNORE RULES (these files are authorized for scoped persistence; present files are included in this review even though ordinary Git discovery hides them):",
      ...ignored.map((entry) => `- ${entry.path} (${entry.source})`),
    ].join("\n"),
    files.length === 0 ? null : (diff.length <= FINAL_REVIEW_DIFF_INLINE_MAX_CHARS
      ? "DIFF (complete):"
      : `DIFF (first ${FINAL_REVIEW_DIFF_INLINE_MAX_CHARS} of ${diff.length} characters; read the remaining changed files with your read tools):`),
    files.length === 0 ? null : `\`\`\`diff\n${inline}\n\`\`\``,
  ].filter((line) => line != null).join("\n");
}

/**
 * Task instructions sent through remote composition (no repository content).
 * They are mode-neutral: how the reviewer reports depends on the tool surface
 * the composition issues, so those lines are chosen after it
 * (finalReviewModeInstructions).
 */
export function finalReviewCoreInstructions() {
  return [
    "FINAL REVIEW: the developer finished this task and requests an independent review before handing it off.",
    "Judge the current workspace change, which is not committed yet, against the task contract in the attached snapshot.",
    "Check the actual files: the snapshot lists every changed file and inlines the diff up to its size limit; read any changed file it does not show.",
    "Use the declared test, changed test file and changed-file check results as evidence. A failure on a line this change added, or in a test file it added, is its defect; any other failure, including one elsewhere in a changed file or in an edited existing test, may predate the change, so report it only when the change caused it.",
    "A test timeout alone does not establish a code defect. Treat it as incomplete verification unless the available evidence demonstrates a defect in the implementation.",
    "HARNESS BOUNDARY: the harness, not the developer or reviewer, executes the declared verification. A command in the task, README, or your findings does not grant either agent a command tool, authorization, credentials, or access to deployment infrastructure.",
    "If explicitly required build, test, browser, deployment, or other execution evidence is missing and no issued authorized tool can establish it, report blocked testing with the exact check and missing capability. Use the blocked reporting route below; do not return a code-defect finding, demand that DEV execute it, or request another implementation attempt for this evidence gap alone.",
    "Absent generated output before its generator has run is not proof of an implementation defect. A passing typecheck is not a build receipt. Judge actual source defects separately; do not require optional unissued checks or new verification artifacts that the task did not ask for.",
    "Concrete regressions, including ones introduced by a repair, are fail findings for the developer to fix. Do not turn a known defect into a question about whether broken behavior is acceptable. Request a contract decision only when the intended behavior is genuinely unspecified; a repair needing additional scope is not evidence that the defect is acceptable.",
    "The harness wrote every test and check result in the snapshot; the developer supplies none of it. What the task requires comes only from its specification, success criteria and requirements. A test the snapshot lists as not run, or an agent's remark about verification, adds no requirement.",
  ].join("\n");
}

/** How the reviewer reports: through final_review only when its surface has the tool. */
export function finalReviewModeInstructions({ reportAndWait = false } = {}) {
  return [
    reportAndWait
      ? "Report by calling final_review with your verdict (pass when the change meets the contract; fail only for concrete implementation defects; needs_review when required evidence or a contract decision is unavailable; blocked when no further developer round can resolve what stops the work, such as a contradictory or impossible requirement, a missing decision, or required verification that lacks a tool, authorization, credential or environment). For blocked, name the blocker in findings[].criterion: it is a blocker reason, not a code defect, and it ends the review at once and asks the operator. Do not fail the same unresolvable issue round after round. After a fail the call waits while the developer works."
      : "Report your verdict in the terminal assessor handoff (pass when the change meets the contract; fail only for concrete implementation defects; blocked when required verification lacks a tool, authorization, credential, or environment; needs_review for a contract decision). Name the unavailable check and missing capability without prescribing a code repair.",
    ...(reportAndWait ? ["When it returns a revision, check your findings against the diff since your report, review only what changed, and call final_review again. An accepted pass saves completion and ends both agent sessions immediately. When it returns status done without an accepted pass, end with your terminal handoff carrying your latest verdict."] : []),
  ].join("\n");
}

export function finalReviewInstructions({ reportAndWait = true } = {}) {
  return [finalReviewCoreInstructions(), finalReviewModeInstructions({ reportAndWait })].join("\n");
}

/**
 * The parked reviewer's next turn after the developer revises: the declared
 * test result and only what changed since its report, never the whole change
 * again.
 */
export function renderFinalReviewRevision({ job = null, attemptId = null, agentCallId = null, revision, testRun, delta, changedTestRun = null, checks = null }) {
  const changed = Array.isArray(delta?.changed) ? delta.changed : [];
  const diff = String(delta?.diff || "");
  const inline = diff.length <= FINAL_REVIEW_DELTA_INLINE_MAX_CHARS ? diff : diff.slice(0, FINAL_REVIEW_DELTA_INLINE_MAX_CHARS);
  return [
    `═══ FINAL REVIEW: REVISION ${revision} ═══`,
    "The developer revised the change after your report.",
    renderUnrunDeveloperTests(job, attemptId, agentCallId),
    renderTestRun(testRun),
    renderReviewTests(changedTestRun),
    renderChangedFileChecks(checks),
    "",
    changed.length === 0
      ? "CHANGED SINCE YOUR REPORT: nothing in the declared scope."
      : `CHANGED SINCE YOUR REPORT (${changed.length}):\n${changed.map((entry) => `- ${entry.path} (${entry.status})`).join("\n")}`,
    diff.length === 0 ? null : (diff.length <= FINAL_REVIEW_DELTA_INLINE_MAX_CHARS
      ? "DIFF SINCE YOUR REPORT:"
      : `DIFF SINCE YOUR REPORT (first ${FINAL_REVIEW_DELTA_INLINE_MAX_CHARS} of ${diff.length} characters; read the rest with your read tools):`),
    diff.length === 0 ? null : `\`\`\`diff\n${inline}\n\`\`\``,
    "",
    "Check that each of your findings is fixed and review only these changes, then call final_review again with your verdict and every defect that remains or that the revision introduced.",
  ].filter((line) => line != null).join("\n");
}
