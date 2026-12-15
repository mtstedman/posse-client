import { resolveInterpreterTestCommand } from "../../verification/functions/interpreter-test-runner.js";
// Close-out refresh for final work-item merges.
//
// Parallel work items that touch the same lines conflict only because of the
// order they reach the target branch (live wowiekowie 2026-10-01: WI 155
// appended a nav item next to WI 154's; WI 158 changed `buildGraph()` while
// WI 156/157 inserted a helper above it, through a stale cross-WI handoff
// copy). Before the squash merge, the close-out replays the work item's own
// commits onto the current target, dropping handoff-sync copies whose source
// has merged, and resolves only conflicts whose shape proves ordering was the
// cause. Anything else is a real overlapping edit and stays parked.

import { installedComposerRoots, installedNodeRoots, linkComposerVendorFromCheckout } from "../../verification/functions/prerequisite-adapters.js";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "node:child_process";
import {
  HANDOFF_SYNC_SUBJECT_RE,
  mergeConflictSummary,
  mergeFileZdiff3,
  hasLossyDecodedContent,
  readConflictStageBlob,
  walkDiff3Conflicts,
} from "./handoff-conflict-resolution.js";
import { parseCommandArguments } from "../../../shared/scope/functions/test-command.js";
import { gitNameList, topLiteralPathspec } from "./project-paths.js";
import { commandSpawnSpec } from "../../../shared/platform/functions/command-launch.js";

import { TEST_SUBPROCESS_ENV_KEYS } from "../../../catalog/process.js";
import { filterProcessEnv } from "../../../shared/platform/functions/process-env.js";
import { parentSecretValues, redactExactValues } from "../../../shared/platform/functions/subprocess-output.js";
import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { MERGE_CHECK_FAILURE_KINDS } from "../../../catalog/verification.js";

export const CLOSEOUT_RESOLUTION_RULES = Object.freeze({
  APPEND_APPEND: "append_append",
  INSERT_BESIDE_MODIFY: "insert_beside_modify",
  BRANCH_ADDITION: "branch_addition",
});

export const CLOSEOUT_TEST_TIMEOUT_MS = 10 * 60_000;
const CLOSEOUT_DEPENDENCY_DIRS = Object.freeze(["node_modules", "vendor"]);
const HANDOFF_SYNC_JOB_RE = /^posse: sync cross-WI file handoff for job #(\d+)/;

function sameLines(left, right) {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

// `side` is the base lines with a pure insertion directly before and/or after.
function insertionAroundBase(side, base) {
  if (base.length === 0 || side.length <= base.length) return null;
  for (let start = 0; start + base.length <= side.length; start++) {
    if (!sameLines(side.slice(start, start + base.length), base)) continue;
    return { before: side.slice(0, start), after: side.slice(start + base.length) };
  }
  return null;
}

/**
 * Resolve one diff3 hunk (ours = target side, theirs = work-item side) when
 * its shape proves the conflict came from merge order alone:
 *   (a) both sides inserted at the same point (empty base): target lines
 *       first, then the work item's;
 *   (b) one side inserted directly beside base lines the other side changed:
 *       the insertion plus the change;
 *   (c) a pure work-item addition (empty base and target sections), the
 *       handoff-duplication shape.
 * Any other hunk is an overlapping edit and is declined.
 */
export function resolveOrderingConflictHunk({ ours = [], base = [], theirs = [] } = {}) {
  if (base.length === 0) {
    if (ours.length === 0) return { ok: true, lines: theirs, rule: CLOSEOUT_RESOLUTION_RULES.BRANCH_ADDITION };
    if (theirs.length === 0 || sameLines(ours, theirs)) {
      return { ok: true, lines: ours, rule: CLOSEOUT_RESOLUTION_RULES.APPEND_APPEND };
    }
    return { ok: true, lines: [...ours, ...theirs], rule: CLOSEOUT_RESOLUTION_RULES.APPEND_APPEND };
  }
  const targetInsertion = insertionAroundBase(ours, base);
  if (targetInsertion && !sameLines(theirs, base)) {
    return {
      ok: true,
      lines: [...targetInsertion.before, ...theirs, ...targetInsertion.after],
      rule: CLOSEOUT_RESOLUTION_RULES.INSERT_BESIDE_MODIFY,
    };
  }
  const branchInsertion = insertionAroundBase(theirs, base);
  if (branchInsertion && !sameLines(ours, base)) {
    return {
      ok: true,
      lines: [...branchInsertion.before, ...ours, ...branchInsertion.after],
      rule: CLOSEOUT_RESOLUTION_RULES.INSERT_BESIDE_MODIFY,
    };
  }
  return { ok: false, reason: "overlapping_edit" };
}

export function resolveOrderingConflictsDiff3(mergedText, labels = {}) {
  return walkDiff3Conflicts(mergedText, labels, resolveOrderingConflictHunk);
}

export function handoffSyncJobIdFromSubject(subject) {
  const match = String(subject || "").match(HANDOFF_SYNC_JOB_RE);
  return match ? Number(match[1]) : null;
}

/**
 * Handoff-sync commits carry the dependent job id. A copy is obsolete once
 * every source work item it came from has merged; the replay drops it so the
 * source's canonical squash content wins.
 * @param {Array<{ via_job_id?: number|null, source?: { merge_state?: string|null }|null }>} dependencies
 */
export function droppableHandoffSyncJobIds(dependencies = []) {
  const byJob = new Map();
  for (const dependency of Array.isArray(dependencies) ? dependencies : []) {
    const jobId = Number(dependency?.via_job_id);
    if (!Number.isSafeInteger(jobId) || jobId <= 0) continue;
    const merged = dependency?.source?.merge_state === "merged";
    byJob.set(jobId, (byJob.get(jobId) ?? true) && merged);
  }
  return new Set([...byJob].filter(([, merged]) => merged).map(([jobId]) => jobId));
}

function jobPayload(job) {
  if (job?.payload_json && typeof job.payload_json === "object") return job.payload_json;
  try {
    return JSON.parse(job?.payload_json || "{}") || {};
  } catch {
    return {};
  }
}

/** Only a pinned A/B comparison may be repeated during closeout. */
export function closeoutTestCommandFromJobs(jobs = []) {
  const counts = new Map();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job?.status !== "succeeded" || !DEV_ROLE_JOB_TYPES.has(job?.job_type)) continue;
    const payload = jobPayload(job);
    if (payload._task_ab_test_command !== true) continue;
    const command = String(payload.test_command || "").trim();
    if (command) counts.set(command, (counts.get(command) || 0) + 1);
  }
  let best = null;
  for (const [command, count] of counts) {
    if (!best || count > best.count) best = { command, count };
  }
  return best?.command || null;
}

/** Completion order (oldest first), then id: the order close-out merges run in. */
export function sortWorkItemsByCompletion(workItems = []) {
  const stamp = (wi) => {
    const parsed = Date.parse(String(wi?.completed_at || wi?.updated_at || ""));
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  return [...(Array.isArray(workItems) ? workItems : [])].sort((left, right) => (
    stamp(left) - stamp(right) || Number(left?.id || 0) - Number(right?.id || 0)
  ));
}

/**
 * How a test command run (runCloseoutTestCommandSync's result shape) ended
 * abnormally, in the one precedence the merge candidate gate and the
 * close-out share: a timeout (whose kill can carry a signal), then an output
 * overflow (Node kills the child for it, also with a signal), then a signal,
 * then a spawn failure. null when the process exited with a status.
 */
export function testCommandTerminationKind(result) {
  if (result?.timed_out || result?.error_code === "ETIMEDOUT") return MERGE_CHECK_FAILURE_KINDS.TIMEOUT;
  if (result?.error_code === "ENOBUFS") return MERGE_CHECK_FAILURE_KINDS.OUTPUT_OVERFLOW;
  if (result?.signal || result?.killed) return MERGE_CHECK_FAILURE_KINDS.SIGNAL;
  if (result?.error_code || result?.status == null) return MERGE_CHECK_FAILURE_KINDS.SPAWN_ERROR;
  return null;
}

/**
 * Run the declared test command synchronously in `cwd` (the merge runs in a
 * git workflow worker, never on the scheduler thread). Linked dependency
 * directories come from the target checkout when the worktree lacks them.
 */
export function runCloseoutTestCommandSync(command, {
  cwd,
  dependencySourceDir = null,
  timeoutMs = CLOSEOUT_TEST_TIMEOUT_MS,
  spawnSyncImpl = spawnSync,
} = {}) {
  const linked = [];
  const secrets = parentSecretValues();
  try {
    if (dependencySourceDir) {
      const dependencyDirs = new Set([...CLOSEOUT_DEPENDENCY_DIRS,
        ...installedNodeRoots(dependencySourceDir).map((root) => path.join(root, "node_modules")),
        ...installedComposerRoots(dependencySourceDir).map((root) => path.join(root, "vendor")),
      ]);
      for (const dir of dependencyDirs) {
        const source = path.join(dependencySourceDir, dir);
        const destination = path.join(cwd, dir);
        if (!fs.existsSync(source) || fs.existsSync(destination) || !fs.existsSync(path.dirname(destination))) continue;
        if (path.basename(dir) === "vendor") {
          if (!linkComposerVendorFromCheckout(path.dirname(destination), path.dirname(source)).ok) continue;
        } else {
          fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir");
        }
        linked.push(destination);
      }
    }
    const resolved = resolveInterpreterTestCommand(cwd, { ok: true, execution_command: command });
    if (!resolved.ok) throw new Error(`Test runner unavailable: ${resolved.reason}`);
    const [executable, ...args] = parseCommandArguments(resolved.execution_command);
    const spec = commandSpawnSpec(executable, args);
    const result = spawnSyncImpl(spec.command, spec.args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments === true,
      env: filterProcessEnv(process.env, { allowedKeys: TEST_SUBPROCESS_ENV_KEYS }),
    });
    const stdout = redactExactValues(result?.stdout || "", secrets);
    const stderr = redactExactValues(result?.stderr || "", secrets);
    const output = `${stdout}${stderr}`;
    const errorCode = result?.error?.code || null;
    const details = {
      status: result?.status ?? null,
      signal: result?.signal || null,
      error_code: errorCode,
      timed_out: errorCode === "ETIMEDOUT",
      stdout,
      stderr,
    };
    if (result?.error) {
      return { ok: false, ...details, output: redactExactValues(`${result.error.message || result.error}\n${output}`, secrets).trim() };
    }
    return { ok: result?.status === 0, ...details, output: output.trim() };
  } catch (error) {
    return { ok: false, status: null, signal: null, error_code: error?.code || null,
      timed_out: error?.code === "ETIMEDOUT", stdout: "", stderr: "",
      output: redactExactValues(error?.message || error, secrets) };
  } finally {
    for (const destination of linked) {
      try { fs.rmSync(destination, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

function blobAt(exec, cwd, rev, file) {
  try {
    return exec(["rev-parse", "--verify", "--quiet", `${rev}:${file}`], cwd);
  } catch {
    return null;
  }
}

/**
 * A handoff copy is superseded when, for every file it touched, the exact
 * content it wrote reached the target after the merge base (the source work
 * item merged it). Replaying it can then only conflict with later target
 * edits around that content; dropping it loses nothing of the work item's.
 */
export function handoffCopyLandedOnTarget(exec, cwd, { commit, mergeBase, targetHead }) {
  try {
    // Repository-relative names (`cwd` may be a nested project directory).
    const files = gitNameList(exec, cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit]);
    if (files.length === 0) return false;
    for (const file of files) {
      const copied = blobAt(exec, cwd, commit, file);
      const landed = exec(["log", "--format=%H", `${mergeBase}..${targetHead}`, "--", topLiteralPathspec(file)], cwd)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .some((rev) => blobAt(exec, cwd, rev, file) === copied);
      if (!landed) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function unmergedFiles(exec, cwd) {
  return exec(["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=U"], cwd)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function indexMatchesHead(exec, cwd) {
  try {
    exec(["diff", "--cached", "--quiet"], cwd);
    return true;
  } catch {
    return false;
  }
}

const LOCKFILE_NAMES = new Set(["package-lock.json", "npm-shrinkwrap.json", "composer.lock", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "uv.lock", "poetry.lock", "Gemfile.lock", "Cargo.lock"]);

// All-or-nothing: compute every file's resolution before writing any.
function resolveConflictedFiles(exec, cwd, files) {
  const resolutions = [];
  const rules = [];
  let tempDir = null;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-closeout-merge-"));
    for (const relPath of files) {
      const ours = readConflictStageBlob(exec, cwd, 2, relPath);
      const theirs = readConflictStageBlob(exec, cwd, 3, relPath);
      if (ours == null || theirs == null) return { resolved: false, reason: `missing_conflict_stage: ${relPath}` };
      const base = readConflictStageBlob(exec, cwd, 1, relPath) ?? "";
      if (hasLossyDecodedContent(ours, theirs, base)) return { resolved: false, reason: `non_utf8_content: ${relPath}` };
      const safeName = relPath.replace(/[^A-Za-z0-9._-]/g, "_");
      const files3 = {
        oursFile: path.join(tempDir, `${safeName}.ours`),
        baseFile: path.join(tempDir, `${safeName}.base`),
        theirsFile: path.join(tempDir, `${safeName}.theirs`),
      };
      fs.writeFileSync(files3.oursFile, ours);
      fs.writeFileSync(files3.baseFile, base);
      fs.writeFileSync(files3.theirsFile, theirs);
      const merged = mergeFileZdiff3(exec, cwd, files3);
      if (merged == null) return { resolved: false, reason: `binary_content: ${relPath}` };
      const resolution = resolveOrderingConflictsDiff3(merged.merged, merged.labels);
      if (!resolution.safe) return { resolved: false, reason: `${resolution.reason}: ${relPath}` };
      // Line ordering cannot merge structured files: two additions to one JSON
      // object lose their separator, and a lockfile must match its manifest.
      if (LOCKFILE_NAMES.has(path.basename(relPath))) return { resolved: false, reason: `lockfile_conflict: ${relPath}` };
      if (/\.json$/iu.test(relPath)) {
        try { JSON.parse(resolution.content); } catch { return { resolved: false, reason: `invalid_json: ${relPath}` }; }
      }
      resolutions.push({ relPath, content: resolution.content });
      rules.push(...resolution.rules);
    }
    for (const { relPath, content } of resolutions) {
      fs.writeFileSync(path.join(cwd, relPath), content);
      exec(["add", "--", relPath], cwd);
    }
    return { resolved: true, files, rules };
  } catch (error) {
    return { resolved: false, infrastructureFailure: true, reason: `closeout_resolution_failed: ${error?.message || error}` };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// Path listings must not be C-quoted: git quotes non-ASCII names by default
// ("caf\303\251.txt"), and a quoted name matches no blob in any revision.
function namesFrom(exec, cwd, args) {
  return String(exec(["-c", "core.quotePath=false", ...args], cwd) || "").split("\n").map((line) => line.trim()).filter(Boolean);
}

// A side of a 3-way merge: a blob id, null for an absent path, or the text a
// previous merge produced (`{ text }`), so merges can chain.
function sideText(exec, cwd, side) {
  if (side && typeof side === "object") return side.text;
  return side == null ? "" : exec(["cat-file", "blob", side], cwd, { trim: false });
}

function sameSide(exec, cwd, left, right) {
  const leftText = !!left && typeof left === "object";
  const rightText = !!right && typeof right === "object";
  if (!leftText && !rightText) return left === right;
  if ((!leftText && left == null) || (!rightText && right == null)) return false;
  return sideText(exec, cwd, left) === sideText(exec, cwd, right);
}

const sideResult = (side) => (side && typeof side === "object" ? { clean: true, text: side.text } : { clean: true, oid: side });

// A 3-way result as content: an existing blob (`oid`), merged text, or a
// deletion. `clean: false` means git could not merge it without conflict.
function mergeBlobsThreeWay(exec, cwd, tempDir, file, { ours, base, theirs }) {
  if (sameSide(exec, cwd, ours, theirs)) return sideResult(ours);
  if (sameSide(exec, cwd, base, ours)) return sideResult(theirs);
  if (sameSide(exec, cwd, base, theirs)) return sideResult(ours);
  if (ours == null || theirs == null) return { clean: false, reason: "modify_delete" };
  const safeName = file.replace(/[^A-Za-z0-9._-]/g, "_");
  const inputs = { ours, base, theirs };
  const paths = {};
  for (const [side, content] of Object.entries(inputs)) {
    paths[side] = path.join(tempDir, `${safeName}.${side}`);
    fs.writeFileSync(paths[side], sideText(exec, cwd, content));
  }
  try {
    const text = exec(["merge-file", "-p", paths.ours, paths.base, paths.theirs], cwd, { trim: false });
    if (hasLossyDecodedContent(text)) return { clean: false, reason: "non_utf8_content" };
    return { clean: true, text };
  } catch {
    // merge-file exits with the conflict count, or fails on binary input.
    return { clean: false, reason: "conflict" };
  }
}

function sameAsBlob(exec, cwd, result, oid) {
  if (result.oid !== undefined) return result.oid === oid;
  if (oid == null) return false;
  return exec(["cat-file", "blob", oid], cwd, { trim: false }) === result.text;
}

// A path's whole tree entry at `rev`: its mode and blob, or null when absent.
// Merge-carried content is compared and merged as entries, so a mode change
// (the executable bit) made inside a merge survives the replay.
function entryAt(exec, cwd, rev, file) {
  const line = String(exec(["ls-tree", "--full-tree", rev, "--", topLiteralPathspec(file)], cwd) || "").split("\n")[0];
  const match = /^(\d{6}) \w+ ([0-9a-f]+)\t/.exec(line);
  return match ? { mode: match[1], blob: match[2] } : null;
}

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

function mergeModes(ours, base, theirs) {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  return undefined;
}

/**
 * The 3-way merge of two tree entries: content as mergeBlobsThreeWay, and the
 * mode merged the same way. A side may carry merged text (`blob: { text }`)
 * from an earlier step. Two different mode changes, or text merged across a
 * symlink or gitlink, cannot be merged: `clean: false`.
 */
function mergeEntriesThreeWay(exec, cwd, tempDir, file, { ours, base, theirs }) {
  const blob = (entry) => (entry == null ? null : entry.blob);
  const content = mergeBlobsThreeWay(exec, cwd, tempDir, file, { ours: blob(ours), base: blob(base), theirs: blob(theirs) });
  if (!content.clean) return content;
  if (content.text === undefined && content.oid == null) return { ...content, mode: null };
  const modes = [ours, base, theirs].map((entry) => entry?.mode ?? null);
  if (content.text !== undefined && modes.some((mode) => mode != null && !REGULAR_FILE_MODES.has(mode))) {
    return { clean: false, reason: "file_type" };
  }
  const mode = mergeModes(modes[0], modes[1], modes[2]);
  if (mode === undefined) return { clean: false, reason: "mode_conflict" };
  if (mode == null) return { clean: false, reason: "modify_delete" };
  return { ...content, mode };
}

function sameAsEntry(exec, cwd, result, entry) {
  if (result.text === undefined && result.oid == null) return entry == null;
  if (entry == null || result.mode !== entry.mode) return false;
  return sameAsBlob(exec, cwd, result, entry.blob);
}

const resultEntry = (result) => (result.text === undefined && result.oid == null ? null
  : { blob: result.text !== undefined ? { text: result.text } : result.oid, mode: result.mode });

const sameEntries = (left, right) => (left == null || right == null ? left === right
  : left.mode === right.mode && left.blob === right.blob);

/**
 * Paths the work item's merges carried content for: a merge's result for the
 * path differs from git's own merge of that merge's parents (a conflict
 * resolution, task edits made while completing the merge, or a dropped side).
 * The no-merges replay cannot reproduce that content.
 */
/**
 * One refresh's reads of the branch's merge history, each made once: merge
 * bases, name-only diffs and the first-parent merge list are shared by the
 * rename scan and both carried-content scans (7f7a234 review).
 */
function mergeHistory(exec, cwd) {
  const answers = new Map();
  const once = (key, read) => {
    if (!answers.has(key)) answers.set(key, read());
    return answers.get(key);
  };
  return {
    mergeBase: (left, right) => once(`base\0${left}\0${right}`, () => String(exec(["merge-base", left, right], cwd) || "").trim()),
    changed: (from, to) => once(`diff\0${from}\0${to}`, () => namesFrom(exec, cwd, ["diff", "--no-renames", "--name-only", from, to])),
    merges: (range) => once(`merges\0${range}`, () => namesFrom(exec, cwd, ["rev-list", "--first-parent", "--merges", "--parents", range])
      .map((line) => line.split(/\s+/).filter(Boolean))),
  };
}

function mergeCarriedPaths(exec, cwd, tempDir, { mergeBase, branchHead, candidates, history = mergeHistory(exec, cwd) }) {
  const carried = new Set();
  if (candidates.size === 0) return carried;
  const merges = history.merges(`${mergeBase}..${branchHead}`);
  for (const [merge, ours, theirs, ...extraParents] of merges) {
    if (!ours || !theirs || extraParents.length > 0) {
      for (const file of history.changed(ours || merge, merge)) {
        if (candidates.has(file)) carried.add(file);
      }
      continue;
    }
    const base = history.mergeBase(ours, theirs);
    const touched = new Set([
      ...history.changed(ours, merge),
      ...history.changed(base, theirs),
    ]);
    for (const file of touched) {
      if (!candidates.has(file) || carried.has(file)) continue;
      const auto = mergeEntriesThreeWay(exec, cwd, tempDir, file, {
        ours: entryAt(exec, cwd, ours, file),
        base: entryAt(exec, cwd, base, file),
        theirs: entryAt(exec, cwd, theirs, file),
      });
      if (!auto.clean || !sameAsEntry(exec, cwd, auto, entryAt(exec, cwd, merge, file))) carried.add(file);
    }
  }
  return carried;
}

/**
 * The work item's own content for `file`, without the dropped handoff copies,
 * merged with the target. `source` is the path the copies wrote (the same
 * path, or the one `file` was renamed from on the branch). Each copy, newest
 * first, is undone on the branch head's entry and on the merge base's alike;
 * the work item's change is what lies between those two, applied to the real
 * merge base (which may already hold a change the target accepted). That
 * result merges with the target from the merge base. `clean: false` when any
 * step conflicts, the copy and the edit being inseparable.
 */
function separateFromDroppedCopies(exec, cwd, tempDir, { file, source, dropped, mergeBase, targetHead, branchHead }) {
  const baseEntry = entryAt(exec, cwd, mergeBase, source);
  let side = entryAt(exec, cwd, branchHead, file);
  let base = baseEntry;
  for (const commit of [...dropped].reverse()) {
    const after = entryAt(exec, cwd, commit.hash, source);
    const before = entryAt(exec, cwd, `${commit.hash}^`, source);
    if (sameEntries(after, before)) continue;
    const label = `copy ${commit.hash.slice(0, 12)}`;
    const undone = mergeEntriesThreeWay(exec, cwd, tempDir, file, { ours: side, base: after, theirs: before });
    if (!undone.clean) return { clean: false, reason: `overlaps ${label}: ${undone.reason}` };
    side = resultEntry(undone);
    const baseUndone = mergeEntriesThreeWay(exec, cwd, tempDir, file, { ours: base, base: after, theirs: before });
    if (!baseUndone.clean) return { clean: false, reason: `the merge base differs from ${label}: ${baseUndone.reason}` };
    base = resultEntry(baseUndone);
  }
  const own = mergeEntriesThreeWay(exec, cwd, tempDir, file, { ours: baseEntry, base, theirs: side });
  if (!own.clean) return { clean: false, reason: `own change: ${own.reason}` };
  const result = mergeEntriesThreeWay(exec, cwd, tempDir, file, {
    ours: entryAt(exec, cwd, targetHead, source),
    base: baseEntry,
    theirs: resultEntry(own),
  });
  return result.clean ? result : { clean: false, reason: `${result.reason} with the target` };
}

/**
 * Where the branch moved a dropped copy's path. Provenance follows the
 * commits the replay applies (every non-merge commit, from either side of a
 * merge, parents first), each diffed against its own parent, in one streamed
 * `git log`: a side branch that moved the file and then grew it looks like a
 * delete and an add from the merge that brought it in, but not from its own
 * commits. Each merge is read too, against the branch's side (its first
 * parent), for what its resolution did: a move made while resolving it is in
 * no other commit (dc381d3 follow-up F1). A change the merge took as another
 * parent made it is that parent's own commits' and is skipped there; which
 * those are is asked only of a merge whose changes touch a tracked path, so
 * any other merge costs nothing beyond the one log (7f7a234 review). Copy
 * detection finds a move that recreated the original path. `renamed` maps
 * each destination to the path the copy wrote (a rename of a rename keeps
 * the origin; a copy keeps its source tracked too); a delete or a fresh add
 * at a destination ends it. A commit that deletes a tracked path while
 * adding files may have moved it below rename detection: those files are
 * `ambiguous`, and the refresh declines rather than guess.
 */
function droppedPathRenames(exec, cwd, { mergeBase, branchHead, droppedPaths, history = mergeHistory(exec, cwd) }) {
  const renamed = new Map();
  /** @type {Array<{ file: string, commit: string }>} */
  const ambiguous = [];
  if (droppedPaths.size === 0) return { renamed, ambiguous };
  const origin = (file) => renamed.get(file) || (droppedPaths.has(file) ? file : null);
  const log = String(exec(["-c", "core.quotePath=false", "log", "--reverse", "--topo-order", "--diff-merges=first-parent",
    "-M", "-C", "--name-status", "-z", "--format=%x01%H %P", `${mergeBase}..${branchHead}`], cwd, { trim: false }) || "");
  for (const chunk of log.split("\x01")) {
    const fields = chunk.split("\0");
    const [commit, ...parents] = fields[0].trim().split(/\s+/u);
    if (!commit) continue;
    const changes = [];
    for (let index = 1; index < fields.length;) {
      const status = fields[index].replace(/^\n/, "");
      if (!status) { index += 1; continue; }
      if (/^[RC]/.test(status)) {
        changes.push({ status: status[0], from: fields[index + 1], path: fields[index + 2] });
        index += 3;
      } else {
        changes.push({ status: status[0], path: fields[index + 1] });
        index += 2;
      }
    }
    // A path where the merge holds what another parent holds, which that
    // parent had changed since the merge base, came from that parent. Only a
    // change at or from a tracked path can matter.
    const fromOtherParent = new Set();
    if (parents.length > 1 && changes.some((change) => origin(change.path) || (change.from && origin(change.from)))) {
      for (const other of parents.slice(1)) {
        const base = history.mergeBase(parents[0], other);
        const differs = new Set(history.changed(other, commit));
        for (const file of base ? history.changed(base, other) : []) {
          if (!differs.has(file)) fromOtherParent.add(file);
        }
      }
    }
    const resolved = changes.filter((change) => !fromOtherParent.has(change.path));
    const deletesTracked = resolved.some((change) => change.status === "D" && origin(change.path));
    for (const change of resolved) {
      if (["R", "C"].includes(change.status) && origin(change.from)) {
        const from = origin(change.from);
        if (change.status === "R") renamed.delete(change.from);
        if (droppedPaths.has(change.path)) renamed.delete(change.path);
        else renamed.set(change.path, from);
      } else if (["R", "C", "A", "D"].includes(change.status)) {
        renamed.delete(change.path);
        if (change.status === "A" && deletesTracked && !droppedPaths.has(change.path)) ambiguous.push({ file: change.path, commit });
      }
    }
  }
  return { renamed, ambiguous };
}

// Entries of `--raw -z --no-renames` output: `:<mode> <mode> <oid> <oid> <status>`, then the path.
function rawEntries(output) {
  const tokens = String(output || "").split("\0");
  const entries = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const match = /^:\d{6} \d{6} [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*$/u.exec(tokens[index].replace(/^\n/u, ""));
    if (!match) return entries;
    entries.push({ blob: match[1], status: match[2], path: tokens[index + 1] });
  }
  return entries;
}

/**
 * What each dropped commit wrote that the target does not hold: its added or
 * changed files whose blob differs from the target head's at that path. A
 * copy the target accepted (`content_landed_on_target`, or a merged source
 * that kept it) is the target's content, not a rejected one.
 * @returns {Array<{ commit: string, path: string, blob: string }>}
 */
function rejectedDroppedContent(exec, cwd, { dropped, targetHead }) {
  const written = dropped.flatMap((commit) => rawEntries(exec(["-c", "core.quotePath=false", "diff-tree", "-r", "-z", "--no-renames",
    "--no-abbrev", "--no-commit-id", commit.hash], cwd, { trim: false }))
    .filter((entry) => ["A", "M"].includes(entry.status)).map((entry) => ({ commit: commit.hash, path: entry.path, blob: entry.blob })));
  if (written.length === 0) return [];
  const onTarget = new Map(String(exec(["-c", "core.quotePath=false", "ls-tree", "--full-tree", "-r", "-z", targetHead, "--",
    ...[...new Set(written.map((entry) => entry.path))].map(topLiteralPathspec)], cwd, { trim: false }) || "").split("\0").filter(Boolean)
    .map((line) => { const tab = line.indexOf("\t"); return [line.slice(tab + 1), line.slice(0, tab).split(" ")[2]]; }));
  return written.filter((entry) => onTarget.get(entry.path) !== entry.blob);
}

// A line that says where content came from: one with a letter or digit in it.
// Braces, operators and blank lines alone are everywhere.
const meaningfulLine = (line) => /[\p{L}\p{N}]/u.test(line);
// A file's lines in two forms. `content` is how blocks are found: blank
// lines dropped and the rest trimmed, so a copy that moved or re-indented
// rejected lines is still found. `raw` is the file as written, every line,
// and `at` each content line's index in it: a block is held on the target
// only as written, the blank lines and whitespace inside it included, which
// are logic in Python and in a string literal (d1958e7 follow-up F3,
// recovery review F3, recovery recheck F4). A line of only an operator or a
// bracket stays: `||` and `&&` are different logic, though it does not count
// toward a block's size.
function linesOf(raw) {
  const at = [];
  const content = [];
  raw.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    at.push(index);
    content.push(trimmed);
  });
  return { raw, at, content };
}
const fileLines = (text) => linesOf(String(text || "").split("\n"));
// The lines a block spans in the file as written.
const asWritten = (lines, { start, end }) => lines.raw.slice(lines.at[start], lines.at[end] + 1);

// This many meaningful lines a dropped copy wrote, in its order, are a copied
// block; fewer are a statement anyone might write (`return null;`). A dropped
// file with fewer is matched only whole (d1958e7 follow-up F5), or, in a
// file that held its bytes earlier in the branch, as all of it in a row.
export const COPIED_BLOCK_LINES = 3;
// Target files read to find where a block is held, after its own paths.
const TARGET_SEARCH_FILES = 200;

// A suffix automaton of `tokens` (one state per distinct ending): built and
// walked in time linear in the lines, whatever lines repeat.
function suffixAutomaton(tokens) {
  const next = [new Map()];
  const link = [-1];
  const len = [0];
  let last = 0;
  for (const token of tokens) {
    const current = next.length;
    next.push(new Map());
    len.push(len[last] + 1);
    link.push(0);
    let state = last;
    while (state !== -1 && !next[state].has(token)) {
      next[state].set(token, current);
      state = link[state];
    }
    if (state !== -1) {
      const reached = next[state].get(token);
      if (len[state] + 1 === len[reached]) {
        link[current] = reached;
      } else {
        const clone = next.length;
        next.push(new Map(next[reached]));
        len.push(len[state] + 1);
        link.push(link[reached]);
        while (state !== -1 && next[state].get(token) === reached) {
          next[state].set(token, clone);
          state = link[state];
        }
        link[reached] = clone;
        link[current] = clone;
      }
    }
    last = current;
  }
  return { next, link, len };
}

// Two polynomial hashes of a run of ids, from prefix sums: a run's identity
// in constant time, so a repeated block is told from another without being
// copied (d1958e7 recovery review F5).
function runHashes(ids) {
  const moduli = [1000000007, 998244353];
  const base = 131071;
  return moduli.map((modulus) => {
    const prefix = [0];
    const power = [1];
    for (const id of ids) {
      prefix.push((prefix[prefix.length - 1] * base + id + 1) % modulus);
      power.push((power[power.length - 1] * base) % modulus);
    }
    return (start, end) => {
      const span = end + 1 - start;
      const high = Number((BigInt(prefix[start]) * BigInt(power[span])) % BigInt(modulus));
      return (prefix[end + 1] - high + modulus) % modulus;
    };
  });
}

/**
 * Where the landing file holds blocks the dropped file also has, in the same
 * order: each { start, end } (inclusive, into `lines.content`) as long as it
 * can be, with at least `minimum` meaningful lines; all of `source` first when
 * the landing file holds it, then by position. A block inside another is not
 * given: what holds the larger holds it. Each is given once by its lines as
 * written, told by the automaton state it ended in, its length and a hash of
 * the lines it spans as written, so no block is copied to be compared. Linear
 * in the lines however often they repeat (d1958e7 follow-up F6, recovery
 * review F5).
 * @param {{ content: string[], raw: string[], at: number[] }} lines the landing file (fileLines)
 * @param {string[]} source the dropped file's content lines
 * @param {number} minimum meaningful lines a block needs
 */
function* sharedBlocks(lines, source, minimum = COPIED_BLOCK_LINES) {
  const ids = new Map();
  const tokens = source.map((line) => {
    if (!ids.has(line)) ids.set(line, ids.size);
    return ids.get(line);
  });
  const automaton = suffixAutomaton(tokens);
  const content = lines.content;
  // ending[i]: the longest run of the landing lines ending at i that `source`
  // also holds, and the automaton state it ends in.
  const ending = new Array(content.length).fill(0);
  const endState = new Array(content.length).fill(0);
  let state = 0;
  let length = 0;
  for (let index = 0; index < content.length; index += 1) {
    const token = ids.get(content[index]);
    if (token === undefined) {
      state = 0;
      length = 0;
      continue;
    }
    while (state !== 0 && !automaton.next[state].has(token)) {
      state = automaton.link[state];
      length = automaton.len[state];
    }
    if (automaton.next[state].has(token)) {
      state = automaton.next[state].get(token);
      length += 1;
    } else {
      state = 0;
      length = 0;
    }
    ending[index] = length;
    endState[index] = state;
  }
  const meaningfulBefore = [0];
  for (const line of content) meaningfulBefore.push(meaningfulBefore[meaningfulBefore.length - 1] + (meaningfulLine(line) ? 1 : 0));
  const rawIds = new Map();
  const hashes = runHashes(lines.raw.map((line) => {
    if (!rawIds.has(line)) rawIds.set(line, rawIds.size);
    return rawIds.get(line);
  }));
  const seen = new Set();
  const fresh = (start, end) => {
    const [from, to] = [lines.at[start], lines.at[end]];
    const key = `${endState[end]}:${end + 1 - start}:${to + 1 - from}:${hashes.map((hash) => hash(from, to)).join(":")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const enough = (start, end) => meaningfulBefore[end + 1] - meaningfulBefore[start] >= minimum;
  const whole = ending.indexOf(source.length);
  if (whole >= 0 && enough(whole + 1 - source.length, whole) && fresh(whole + 1 - source.length, whole)) {
    yield { start: whole + 1 - source.length, end: whole };
  }
  for (let end = 0; end < content.length; end += 1) {
    const span = ending[end];
    // Inside the block ending a line later.
    if (span === 0 || (end + 1 < content.length && ending[end + 1] === span + 1)) continue;
    const start = end + 1 - span;
    if (enough(start, end) && fresh(start, end)) yield { start, end };
  }
}

/**
 * A test of whether a file's lines hold `block` in a row: Knuth-Morris-Pratt,
 * its table built once per block, each file read once whatever lines repeat
 * (d1958e7 recovery recheck F5).
 * @param {string[]} block
 * @returns {(lines: string[]) => boolean}
 */
function blockFinder(block) {
  const fallback = new Array(block.length).fill(0);
  for (let index = 1, matched = 0; index < block.length; index += 1) {
    while (matched > 0 && block[index] !== block[matched]) matched = fallback[matched - 1];
    if (block[index] === block[matched]) matched += 1;
    fallback[index] = matched;
  }
  return (lines) => {
    if (block.length === 0) return true;
    for (let index = 0, matched = 0; index < lines.length; index += 1) {
      const line = lines[index];
      while (matched > 0 && line !== block[matched]) matched = fallback[matched - 1];
      if (line === block[matched]) matched += 1;
      if (matched === block.length) return true;
    }
    return false;
  };
}

// Paths from `git grep -l -z <rev>`, from the repository's top whatever
// directory `cwd` is: each `<rev>:<path>` and a NUL. Exit 1 is none.
function grepPaths(exec, cwd, rev, args, pathspecs = [":/"]) {
  let output;
  try {
    output = String(exec(["grep", "-F", "-l", "-z", "--full-name", "--no-color", ...args, rev, "--", ...pathspecs], cwd, { trim: false }) || "");
  } catch (error) {
    if (error?.status === 1) return [];
    throw error;
  }
  const prefix = `${rev}:`;
  return output.split("\0").filter(Boolean).map((entry) => {
    if (!entry.startsWith(prefix)) throw new Error("git grep output was not in the expected form");
    return entry.slice(prefix.length);
  });
}

/**
 * The copies of rejected files the replayed commits made, by path, with the
 * rejected blobs each is a copy of: a path where a rejected blob stood (Git
 * calls the copy C100), kept through later edits (d1958e7 recovery review
 * F3) and through exact renames and copies, a file added with the bytes a
 * known copy had (recovery recheck F3). A deleted path is no copy: a file
 * added there later is not one by its path alone. Read from one `git log`
 * of the replayed range in commit order, first parents only, a merge's own
 * changes against its first parent.
 * @returns {Map<string, Set<string>>}
 */
function knownCopies(exec, cwd, { targetHead, refreshedHead, rejectedBlobs }) {
  const log = String(exec(["-c", "core.quotePath=false", "log", "--reverse", "-m", "--first-parent", "--raw", "--no-renames",
    "--no-abbrev", "-z", "--format=%x01%H", `${targetHead}..${refreshedHead}`], cwd, { trim: false }) || "");
  return trackKnownCopies(copyLogCommits(log), rejectedBlobs).copies;
}

// Each commit's changes from `git log --raw --no-renames -z --format=%x01%H`:
// a commit starts at its \x01 token.
function copyLogCommits(log) {
  const tokens = log.split("\0");
  const commits = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index].replace(/^\n+/u, "");
    if (token.startsWith("\u0001")) {
      commits.push([]);
      continue;
    }
    const match = /^:\d{6} \d{6} ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/u.exec(token);
    if (!match || commits.length === 0 || index + 1 >= tokens.length) continue;
    commits[commits.length - 1].push({ after: match[2], status: match[3], path: tokens[index + 1] });
    index += 1;
  }
  return commits;
}

/**
 * knownCopies over parsed commits. The index of which rejected blobs each
 * blob a known copy has carries is kept as copies change, with a count per
 * path, so a commit costs its own changes, not the known copies (73e8177
 * operator review F5). Every change in a commit reads the state before it:
 * a rename's deleted path still lends its bytes to the added one.
 * @returns {{ copies: Map<string, Set<string>>, steps: number }} steps: entries read or written
 */
function trackKnownCopies(commits, rejectedBlobs) {
  const known = new Map();
  const byBlob = new Map();
  let steps = 0;
  const index = (blob, sources, delta) => {
    if (!byBlob.has(blob)) byBlob.set(blob, new Map());
    const counts = byBlob.get(blob);
    for (const source of sources) {
      steps += 1;
      const count = (counts.get(source) || 0) + delta;
      if (count > 0) counts.set(source, count);
      else counts.delete(source);
    }
    if (counts.size === 0) byBlob.delete(blob);
  };
  for (const changes of commits) {
    const planned = changes.map((change) => {
      steps += 1;
      if (change.status === "D") return { path: change.path, entry: null };
      const sources = new Set();
      if (rejectedBlobs.has(change.after)) sources.add(change.after);
      for (const source of (change.status === "A" ? [] : known.get(change.path)?.sources || [])) sources.add(source);
      for (const source of byBlob.get(change.after)?.keys() || []) sources.add(source);
      steps += sources.size;
      return { path: change.path, entry: sources.size > 0 ? { blob: change.after, sources } : null };
    });
    for (const { path: file } of planned) {
      const entry = known.get(file);
      if (!entry) continue;
      known.delete(file);
      index(entry.blob, entry.sources, -1);
    }
    for (const { path: file, entry } of planned) {
      if (!entry) continue;
      known.set(file, entry);
      index(entry.blob, entry.sources, 1);
    }
  }
  return { copies: new Map([...known].map(([file, entry]) => [file, entry.sources])), steps };
}

/**
 * Files the refresh would land holding rejected dropped content, however
 * they got there (c3866e2 review blocker 1; 7f7a234 follow-up F2/F4;
 * d1958e7 review F3/F5; d1958e7 follow-up F3/F5/F6; recovery review F3/F4/F5):
 * a copy an ordinary commit made is replayed with it, one made while
 * resolving a merge is restored, a copy may be edited later, written over a
 * file the target has, re-indented, or kept from diffs by an attribute. Each
 * landing file (one the refreshed head adds or changes against the target)
 * is read and compared with each rejected file:
 *
 * - its blob is a rejected one the target does not have: it holds that
 *   content (a blob the target has is the target's, whoever else wrote it);
 * - it holds a block a rejected file has (sharedBlocks: found by lines
 *   without their indent, at least COPIED_BLOCK_LINES meaningful lines in the
 *   same order, every line between them alike) that no file on the target
 *   holds as written, its indent, blank lines and whitespace included: it
 *   holds rejected content. A dropped
 *   file with fewer meaningful lines counts only when the landing file is
 *   all of it, or, where its bytes stood earlier in the branch (a known
 *   copy), when the landing file holds all of it in a row. All of a landing
 *   file whose blob the target has is the target's.
 *
 * Paths already separated as handoff paths (`handoffPaths`) are left to that.
 * Bounded: the landing files are narrowed by one `git grep -l` limited to
 * them; a block is looked for on the target at its own path and the rejected
 * file's first, then in the files one `git grep -l --all-match` of its five
 * longest lines names, up to TARGET_SEARCH_FILES of them, each read once
 * (blockFinder). A search that ends
 * there with more unread is not proof the target lacks the block: it parks
 * with its own reason.
 * @returns {Array<{ file: string, why: string }>}
 */
function rejectedContentLanding(exec, cwd, { rejected, targetHead, refreshedHead, handoffPaths }) {
  if (rejected.length === 0) return [];
  const landing = new Map(rawEntries(exec(["-c", "core.quotePath=false", "diff", "--raw", "--no-abbrev", "--no-renames", "-z",
    targetHead, refreshedHead], cwd, { trim: false }))
    .filter((entry) => ["A", "M", "T"].includes(entry.status) && !handoffPaths.has(entry.path)).map((entry) => [entry.path, entry.blob]));
  if (landing.size === 0) return [];
  let targetBlobs = null;
  const blobOnTarget = (blob) => {
    if (!targetBlobs) {
      targetBlobs = new Set(String(exec(["ls-tree", "-r", "-z", "--full-tree", targetHead], cwd, { trim: false }) || "")
        .split("\0").filter(Boolean).map((entry) => entry.split("\t")[0].split(" ")).filter(([, type]) => type === "blob").map(([, , oid]) => oid));
    }
    return targetBlobs.has(blob);
  };
  const found = new Map();
  const rejectedBlobs = new Set(rejected.map((entry) => entry.blob));
  for (const [file, blob] of landing) {
    // Checked against the target first: a file of main's own that a
    // dropped copy happened to equal is main's (recovery review F4).
    if (rejectedBlobs.has(blob) && !blobOnTarget(blob)) found.set(file, "holds a dropped copy's content");
  }
  const readText = (spec) => {
    const text = String(exec(["cat-file", "-p", spec], cwd, { trim: false }) || "");
    return text.includes("\0") ? null : text;
  };
  const sources = [];
  for (const blob of rejectedBlobs) {
    const text = readText(blob);
    const lines = text == null ? [] : fileLines(text).content;
    const meaningful = lines.filter(meaningfulLine).length;
    if (meaningful > 0) {
      sources.push({ blob, lines, meaningful, paths: rejected.filter((entry) => entry.blob === blob).map((entry) => entry.path) });
    }
  }
  if (sources.length === 0) return [...found].map(([file, why]) => ({ file, why }));

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-closeout-lines-"));
  try {
    const patternFile = path.join(tempDir, "lines");
    fs.writeFileSync(patternFile, `${[...new Set(sources.flatMap((source) => source.lines.filter(meaningfulLine)))].join("\n")}\n`, "utf8");
    const open = [...landing.keys()].filter((file) => !found.has(file));
    // Limited to the landing files when they are few enough to name.
    const limit = open.length <= 200 ? open.map(topLiteralPathspec) : undefined;
    const candidates = open.length === 0 ? [] : grepPaths(exec, cwd, refreshedHead, ["-f", patternFile], limit)
      .filter((file) => landing.has(file) && !found.has(file));
    const copies = candidates.length > 0 && sources.some((source) => source.meaningful < COPIED_BLOCK_LINES)
      ? knownCopies(exec, cwd, { targetHead, refreshedHead, rejectedBlobs }) : new Map();

    const targetLines = new Map();
    const atTarget = (file) => {
      if (!targetLines.has(file)) {
        let lines = [];
        try { lines = fileLines(readText(`${targetHead}:${file}`) ?? "").raw; } catch { /* not on the target */ }
        targetLines.set(file, lines);
      }
      return targetLines.get(file);
    };
    // "held", "absent" or "unknown:<files>" (the search ended with files
    // unread), for a block as written in the landing file.
    const searched = new Map();
    const whereOnTarget = (block, near) => {
      const key = block.join("\n");
      if (!searched.has(key)) {
        const holds = blockFinder(block);
        let answer = near.some((file) => holds(atTarget(file))) ? "held" : null;
        if (!answer) {
          const longest = [...new Set(block.map((line) => line.trim()).filter(meaningfulLine))]
            .sort((left, right) => right.length - left.length).slice(0, 5);
          const where = grepPaths(exec, cwd, targetHead, ["--all-match", ...longest.flatMap((line) => ["-e", line.slice(0, 200)])])
            .filter((file) => !near.includes(file));
          answer = where.slice(0, TARGET_SEARCH_FILES).some((file) => holds(atTarget(file))) ? "held"
            : where.length > TARGET_SEARCH_FILES ? `unknown:${where.length}` : "absent";
        }
        searched.set(key, answer);
      }
      return searched.get(key);
    };
    for (const file of candidates) {
      const text = readText(landing.get(file));
      if (text == null) continue;
      const lines = fileLines(text);
      const why = (() => {
        for (const source of sources) {
          const near = [file, ...source.paths];
          const short = source.meaningful < COPIED_BLOCK_LINES;
          const known = copies.get(file)?.has(source.blob);
          const blocks = !short || known ? sharedBlocks(lines, source.lines, Math.min(COPIED_BLOCK_LINES, source.meaningful))
            : (lines.content.length === source.lines.length && lines.content.every((line, index) => line === source.lines[index])
              ? [{ start: 0, end: lines.content.length - 1 }] : []);
          for (const { start, end } of blocks) {
            const block = asWritten(lines, { start, end });
            const answer = whereOnTarget(block, near);
            // Each block as written: another, indented otherwise, may not be held.
            if (answer === "held") continue;
            // Before saying so: all of the landing file is the target's.
            if (blobOnTarget(landing.get(file))) return null;
            const size = `${block.filter(meaningfulLine).length} line(s) in a row that a dropped copy wrote`;
            return answer === "absent" ? `holds ${size}, which the target does not have as written`
              : `holds ${size}, and ${answer.slice("unknown:".length)} target files share its lines: more than ${TARGET_SEARCH_FILES} to read, so it is not known whether the target has them`;
          }
        }
        return null;
      })();
      if (why) found.set(file, why);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return [...found].map(([file, why]) => ({ file, why }));
}

/** Blocks sharedBlocks gives, as written, for two texts or arrays of lines. For tests. */
export function __testSharedBlocks(landing, source, minimum = COPIED_BLOCK_LINES) {
  const lines = typeof landing === "string" ? fileLines(landing) : linesOf(landing);
  const sourceLines = (typeof source === "string" ? fileLines(source) : linesOf(source)).content;
  return [...sharedBlocks(lines, sourceLines, minimum)].map((block) => asWritten(lines, block));
}

/** knownCopies over the text of its `git log`, with the work it took. For tests. */
export function __testKnownCopies(log, rejectedBlobs) {
  const { copies, steps } = trackKnownCopies(copyLogCommits(log), new Set(rejectedBlobs));
  return { copies: Object.fromEntries([...copies].map(([file, sources]) => [file, [...sources].sort()])), steps };
}

/** Whether `lines` hold `block` in a row (blockFinder). For tests. */
export function __testHoldsBlock(lines, block) {
  return blockFinder(block)(lines);
}

export const __testDroppedPathRenames = droppedPathRenames;

/**
 * Commit `restoredFiles` at the branch head's content and `mergedFiles` at
 * their 3-way result on top of the replay in `worktreePath`, then prove the
 * committed tree holds exactly that content. File names are
 * repository-relative and `worktreePath` is a worktree root; `cwd` may be a
 * project nested in the repository, so git is addressed there with
 * `:(top,literal)` pathspecs.
 */
function applyMergeCarriedContent(exec, worktreePath, { cwd, branch, branchHead, targetHead, refreshedHead, restoredFiles, mergedFiles }) {
  try {
    const restoredSpecs = restoredFiles.map(topLiteralPathspec);
    const present = restoredFiles.length > 0
      ? new Set(gitNameList(exec, cwd, ["ls-tree", "-r", "--full-name", "--name-only", branchHead, "--", ...restoredSpecs]))
      : new Set();
    const checkoutFiles = restoredFiles.filter((file) => present.has(file));
    const removeFiles = restoredFiles.filter((file) => !present.has(file));
    const writeRegular = (file, bytes, mode) => {
      const target = path.join(worktreePath, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      try { fs.chmodSync(target, mode === "100755" ? 0o755 : 0o644); } catch { /* the index mode below decides */ }
      exec(["add", "--", file], worktreePath);
      // core.fileMode may be off (Windows): stage the mode explicitly.
      exec(["update-index", `--chmod=${mode === "100755" ? "+x" : "-x"}`, "--", file], worktreePath);
    };
    for (const { file, result } of mergedFiles) {
      if (result.text !== undefined) {
        writeRegular(file, result.text, result.mode);
      } else if (result.oid == null) {
        removeFiles.push(file);
      } else {
        // An unchanged entry wins: check it out from its commit so the mode
        // (executable bit, symlink) comes along with the content.
        const sourceRev = [branchHead, targetHead].find((rev) => sameEntries(entryAt(exec, cwd, rev, file), { blob: result.oid, mode: result.mode }));
        if (sourceRev) {
          exec(["checkout", sourceRev, "--", file], worktreePath);
        } else if (REGULAR_FILE_MODES.has(result.mode)) {
          // A blob neither head holds with this mode (a dropped copy's
          // parent, or one side's content with the other side's mode).
          writeRegular(file, exec(["cat-file", "blob", result.oid], cwd, { trim: false }), result.mode);
        } else {
          throw new Error(`no source for the ${result.mode} entry of ${file}`);
        }
      }
    }
    if (checkoutFiles.length > 0) exec(["checkout", branchHead, "--", ...checkoutFiles], worktreePath);
    if (removeFiles.length > 0) exec(["rm", "-q", "--ignore-unmatch", "--", ...removeFiles], worktreePath);
    exec([
      "commit", "--no-verify", "-m",
      `posse: close-out restore ${branch} content committed inside merges`,
      "-m", [
        ...restoredFiles.map((file) => `- ${file} (branch head)`),
        ...mergedFiles.map(({ file }) => `- ${file} (3-way with the target)`),
      ].join("\n"),
    ], worktreePath);
    const head = exec(["rev-parse", "HEAD"], worktreePath);
    const stillDiffer = restoredFiles.length > 0
      ? gitNameList(exec, cwd, ["diff", "--no-renames", "--name-only", branchHead, head, "--", ...restoredSpecs])
      : [];
    // Every restored path differed between the replay and the branch head,
    // so the restore commit must change each one. A check that cannot see a
    // name it was asked about (it matched none of them) proves nothing.
    const changed = new Set(restoredFiles.length > 0
      ? gitNameList(exec, cwd, ["diff", "--no-renames", "--name-only", refreshedHead, head, "--", ...restoredSpecs])
      : []);
    const unchanged = restoredFiles.filter((file) => !changed.has(file));
    if (unchanged.length > 0) return { ok: false, error: `restore did not change: ${unchanged.join(", ")}` };
    for (const { file, result } of mergedFiles) {
      if (!sameAsEntry(exec, cwd, result, entryAt(exec, cwd, head, file))) stillDiffer.push(file);
    }
    if (stillDiffer.length > 0) return { ok: false, error: `restore left differences: ${stillDiffer.join(", ")}` };
    return { ok: true, head };
  } catch (error) {
    return { ok: false, error: `restore_failed: ${String(error?.stderr || error?.message || error).split("\n")[0]}` };
  }
}

/**
 * Replay a work item's own commits onto the current target in `worktreePath`
 * and move the branch to the result. With `ownsWorktree` the worktree is a
 * private detached checkout and the branch moves by compare-and-swap;
 * otherwise it is the work item's own clean worktree with the branch checked
 * out. The branch is untouched unless the whole refresh (and, after any
 * resolution, the declared test command) succeeds.
 *
 * `revalidateSyncJobIds` names the jobs whose handoff copies came from a
 * source sent back after they were taken (crossWiImportsFromSentBackSources).
 * Their copies must not reach the target as they are: the replay runs even
 * when the branch is already based on the target, refuses while such a copy
 * would still be replayed (`marked_handoff_copy_retained`), and replays clean
 * only, since resolving an overlap with the copy gone could carry its lines
 * back.
 */
export function refreshBranchForCloseout({
  exec,
  cwd,
  branch,
  targetBranch,
  worktreePath,
  ownsWorktree = false,
  droppableSyncJobIds = new Set(),
  droppableSyncCommits = null,
  cleanReplayOnly = false,
  publishBranch = true,
  testCommand = null,
  runTestCommand = runCloseoutTestCommandSync,
  isIgnorableStatusLine = null,
  revalidateSyncJobIds = null,
  expectedBranchHead = null,
} = {}) {
  const revalidate = revalidateSyncJobIds instanceof Set && revalidateSyncJobIds.size > 0 ? revalidateSyncJobIds : null;
  if (revalidate) cleanReplayOnly = true;
  if (typeof exec !== "function" || !cwd || !branch || !targetBranch || !worktreePath) {
    return { attempted: false, refreshed: false, infrastructureFailure: true, reason: "missing_arguments" };
  }
  if (!publishBranch && !ownsWorktree) throw new Error("Unpublished replay requires a private worktree");
  let projectPrefix;
  let mergeBase;
  let targetHead;
  let branchHead;
  let commits;
  // A bare name is a tag's first. Without a branch to publish to, the caller
  // gives the two commits themselves.
  const refOf = (name) => (publishBranch ? `refs/heads/${name}` : name);
  try {
    projectPrefix = String(exec(["rev-parse", "--show-prefix"], cwd, { trim: false })).replace(/\r?\n$/, "");
    mergeBase = exec(["merge-base", refOf(targetBranch), refOf(branch)], cwd);
    targetHead = exec(["rev-parse", refOf(targetBranch)], cwd);
    branchHead = exec(["rev-parse", refOf(branch)], cwd);
    // A branch moved since the merge was asked for is not this merge's to
    // replay; the branch update below compares against this head too.
    if (expectedBranchHead && branchHead !== expectedBranchHead) {
      return { attempted: false, refreshed: false, sourceMoved: true, branchHead, reason: "source_moved" };
    }
    commits = exec(["log", "--reverse", "--no-merges", "--format=%H%x00%s", `${mergeBase}..${branchHead}`], cwd, { trim: false })
      .split("\n")
      .filter(Boolean)
      .map((row) => {
        const [hash, ...subject] = row.split("\u0000");
        return { hash: hash.trim(), subject: subject.join("\u0000").trim() };
      });
  } catch (error) {
    return { attempted: false, refreshed: false, infrastructureFailure: true, reason: `closeout_scan_failed: ${error?.message || error}` };
  }
  const heads = { mergeBase, targetHead, branchHead };
  if (mergeBase === targetHead && !revalidate) return { attempted: false, refreshed: false, reason: "branch_already_on_target", ...heads };

  const dropped = [];
  const replay = [];
  for (const commit of commits) {
    const isHandoffCopy = HANDOFF_SYNC_SUBJECT_RE.test(commit.subject);
    const syncJobId = isHandoffCopy ? handoffSyncJobIdFromSubject(commit.subject) : null;
    if (droppableSyncCommits != null) {
      if (isHandoffCopy && droppableSyncCommits.has(commit.hash)) dropped.push({ ...commit, reason: "verified_settled_transfer" });
      else replay.push(commit);
    } else if (syncJobId != null && droppableSyncJobIds.has(syncJobId)) {
      dropped.push({ ...commit, reason: "source_merged" });
    } else if (isHandoffCopy && handoffCopyLandedOnTarget(exec, cwd, { commit: commit.hash, mergeBase, targetHead })) {
      dropped.push({ ...commit, reason: "content_landed_on_target" });
    } else {
      replay.push(commit);
    }
  }
  if (revalidate) {
    const retained = replay.filter((commit) => HANDOFF_SYNC_SUBJECT_RE.test(commit.subject)
      && revalidate.has(handoffSyncJobIdFromSubject(commit.subject)));
    if (retained.length > 0) {
      return { attempted: false, refreshed: false, reason: "marked_handoff_copy_retained",
        retainedCommits: retained.map((commit) => commit.hash), ...heads };
    }
    // Nothing on the branch came from the sent-back source.
    if (mergeBase === targetHead && dropped.length === 0) {
      return { attempted: false, refreshed: false, reason: "branch_already_on_target", ...heads };
    }
  }

  if (!ownsWorktree) {
    try {
      if (exec(["rev-parse", "--symbolic-full-name", "HEAD"], worktreePath) !== refOf(branch)) {
        return { attempted: false, refreshed: false, infrastructureFailure: true, reason: "branch_not_checked_out_in_worktree", ...heads };
      }
      const dirty = String(exec(["status", "--porcelain", "--untracked-files=all"], worktreePath) || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => (typeof isIgnorableStatusLine === "function" ? !isIgnorableStatusLine(line) : true));
      if (dirty.length > 0) {
        return { attempted: false, refreshed: false, infrastructureFailure: true, reason: "work_item_worktree_dirty", ...heads };
      }
    } catch (error) {
      return { attempted: false, refreshed: false, infrastructureFailure: true, reason: `closeout_worktree_scan_failed: ${error?.message || error}`, ...heads };
    }
  }

  const restore = () => {
    try { exec(["cherry-pick", "--abort"], worktreePath); } catch { /* not mid-pick */ }
    if (!ownsWorktree) {
      try { exec(["checkout", "-f", branch], worktreePath); } catch { /* reported by caller state */ }
    }
  };

  const skipped = [];
  const resolvedFiles = [];
  const rules = [];
  try {
    exec(["checkout", "--detach", targetHead], worktreePath);
    for (const commit of replay) {
      try {
        exec(["cherry-pick", "--allow-empty", commit.hash], worktreePath, { trim: false });
        continue;
      } catch (error) {
        let conflicted;
        try {
          conflicted = unmergedFiles(exec, worktreePath);
        } catch (scanError) {
          restore();
          return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_conflict_scan_failed: ${scanError?.message || scanError}`, ...heads };
        }
        if (conflicted.length === 0) {
          // The commit's change is already on the target ("now empty").
          if (indexMatchesHead(exec, worktreePath)) {
            exec(["cherry-pick", "--skip"], worktreePath);
            skipped.push(commit);
            continue;
          }
          restore();
          return {
            attempted: true,
            refreshed: false,
            infrastructureFailure: true,
            reason: `closeout_cherry_pick_failed: ${String(error?.stderr || error?.message || error).split("\n")[0]}`,
            ...heads,
          };
        }
        const resolution = cleanReplayOnly ? { resolved: false, reason: "clean_replay_required" }
          : resolveConflictedFiles(exec, worktreePath, conflicted);
        if (!resolution.resolved) {
          restore();
          // Nothing was learned about the content: not an overlapping edit.
          if (resolution.infrastructureFailure) {
            return { attempted: true, refreshed: false, infrastructureFailure: true, reason: resolution.reason, ...heads };
          }
          return {
            attempted: true,
            refreshed: false,
            conflict: true,
            reason: "overlapping_edit",
            error: resolution.reason,
            conflictSummary: mergeConflictSummary(error),
            files: conflicted,
            commit: commit.hash,
            ...heads,
          };
        }
        resolvedFiles.push(...resolution.files);
        rules.push(...resolution.rules);
        if (indexMatchesHead(exec, worktreePath)) {
          exec(["cherry-pick", "--skip"], worktreePath);
          skipped.push(commit);
        } else {
          exec(["-c", "core.editor=true", "cherry-pick", "--continue"], worktreePath, { trim: false });
        }
      }
    }
  } catch (error) {
    restore();
    return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_replay_failed: ${error?.message || error}`, ...heads };
  }

  let refreshedHead;
  try {
    refreshedHead = exec(["rev-parse", "HEAD"], worktreePath);
  } catch (error) {
    restore();
    return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_head_failed: ${error?.message || error}`, ...heads };
  }

  // The replay skips merge commits, so content a commit carried inside a
  // merge (a dev's conflict resolution plus task edits made while completing
  // the harness's target merge) is not replayed (live WI 167: job #2209's
  // optimizer.js edit in merge 045565d never reached main). Put it back on
  // top of the replay so the ordering resolution and the work both survive:
  // - a path the target has not changed since the merge base takes the
  //   branch head's content, the correct result since only the branch moved;
  // - a path the target changed again, whose content a branch merge carried,
  //   takes a clean 3-way merge of (merge base, target, branch head), the
  //   result a plain squash would produce. If that merge conflicts or cannot
  //   be computed, the refresh declines and the plain squash path runs, so
  //   nothing is dropped silently.
  let restoredFiles = [];
  const mergedFiles = [];
  let tempDir = null;
  let handoffPaths = new Set();
  let rejected = [];
  try {
    const droppedPaths = new Set(dropped.flatMap((commit) => (
      namesFrom(exec, cwd, ["diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", commit.hash])
    )));
    const targetChanged = namesFrom(exec, cwd, ["diff", "--no-renames", "--name-only", mergeBase, targetHead]);
    // A dropped copy keeps its identity when the branch later renames its
    // path: the destination is a dropped path too (`renamedFrom` names the
    // copy's path). Without this the destination looked unrelated and was
    // restored from the branch head, copy and all.
    const history = mergeHistory(exec, cwd);
    const { renamed: renamedFrom, ambiguous } = droppedPathRenames(exec, cwd, { mergeBase, branchHead, droppedPaths, history });
    handoffPaths = new Set([...droppedPaths, ...renamedFrom.keys()]);
    const expectedChanges = new Set([...targetChanged, ...handoffPaths]);
    restoredFiles = namesFrom(exec, cwd, ["diff", "--no-renames", "--name-only", branchHead, refreshedHead])
      .filter((file) => !expectedChanges.has(file));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-closeout-3way-"));
    // A dropped copy's path never takes the branch head's content, which
    // still holds the copy (a sent-back source's rejected bytes). The work
    // item's own change to it is separated from the copy instead
    // (separateFromDroppedCopies): each dropped copy is undone on the branch
    // head and on the merge base alike, so a change the target accepted
    // before the merge base stays; what the work item changed between those
    // two is applied to the merge base, then merged with the target as a
    // squash would. If any step conflicts, the edit cannot be told apart from
    // the copy: the refresh declines with both refs untouched, and the caller
    // parks a sent-back import for review.
    const separate = (file, source) => separateFromDroppedCopies(exec, cwd, tempDir, { file, source, dropped, mergeBase, targetHead, branchHead });
    const droppedCarried = mergeCarriedPaths(exec, cwd, tempDir, { mergeBase, branchHead, candidates: droppedPaths, history });
    const inseparable = [];
    for (const { file, commit } of ambiguous) {
      if (entryAt(exec, cwd, branchHead, file) == null) continue;
      inseparable.push(`${file} (added by ${commit.slice(0, 12)} beside the deletion of a copied path; it may be that path moved)`);
    }
    // A path restored from the branch head never takes bytes a dropped copy
    // wrote that the target does not hold, however it got there.
    rejected = rejectedDroppedContent(exec, cwd, { dropped, targetHead });
    const droppedBlobs = new Set(rejected.map((entry) => entry.blob));
    for (const file of restoredFiles) {
      if (droppedBlobs.has(entryAt(exec, cwd, branchHead, file)?.blob)) inseparable.push(`${file} (holds a dropped copy's content)`);
    }
    for (const file of droppedCarried) {
      const result = separate(file, file);
      if (!result.clean) inseparable.push(`${file} (${result.reason})`);
      else if (!sameAsEntry(exec, cwd, result, entryAt(exec, cwd, refreshedHead, file))) mergedFiles.push({ file, result });
    }
    // A renamed copy: the replay moved the target's corrected content. That
    // stands when it is what separating the copy gives; anything else is an
    // edit to the moved file that cannot be attributed.
    for (const [file, source] of renamedFrom) {
      const replayed = entryAt(exec, cwd, refreshedHead, file);
      if (sameEntries(entryAt(exec, cwd, branchHead, file), replayed)) continue;
      const result = separate(file, source);
      if (!result.clean) inseparable.push(`${file} (renamed from ${source}: ${result.reason})`);
      else if (!sameAsEntry(exec, cwd, result, replayed)) inseparable.push(`${file} (renamed from ${source}: edited beside the move)`);
    }
    if (inseparable.length > 0) {
      restore();
      return {
        attempted: true,
        refreshed: false,
        reason: `dropped_handoff_path_inseparable: ${inseparable.slice(0, 10).join(", ")}`,
        lostFiles: [...new Set([...droppedCarried, ...renamedFrom.keys(), ...ambiguous.map(({ file }) => file),
          ...restoredFiles.filter((file) => droppedBlobs.has(entryAt(exec, cwd, branchHead, file)?.blob))])],
        ...heads,
      };
    }
    const carried = mergeCarriedPaths(exec, cwd, tempDir, {
      mergeBase,
      branchHead,
      candidates: new Set(targetChanged.filter((file) => !handoffPaths.has(file))),
      history,
    });
    const conflicts = [];
    for (const file of carried) {
      const result = mergeEntriesThreeWay(exec, cwd, tempDir, file, {
        ours: entryAt(exec, cwd, targetHead, file),
        base: entryAt(exec, cwd, mergeBase, file),
        theirs: entryAt(exec, cwd, branchHead, file),
      });
      if (!result.clean) {
        conflicts.push(`${file} (${result.reason})`);
      } else if (!sameAsEntry(exec, cwd, result, entryAt(exec, cwd, refreshedHead, file))) {
        mergedFiles.push({ file, result });
      }
    }
    if (conflicts.length > 0) {
      restore();
      return {
        attempted: true,
        refreshed: false,
        reason: `merge_carried_content_conflicts_with_target: ${conflicts.slice(0, 10).join(", ")}`,
        lostFiles: [...carried],
        ...heads,
      };
    }
  } catch (error) {
    restore();
    return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_content_check_failed: ${error?.message || error}`, ...heads };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
  if (restoredFiles.length > 0 || mergedFiles.length > 0) {
    const reapplied = applyMergeCarriedContent(exec, worktreePath, { cwd, branch, branchHead, targetHead, refreshedHead, restoredFiles, mergedFiles });
    if (!reapplied.ok) {
      const lostFiles = [...restoredFiles, ...mergedFiles.map(({ file }) => file)];
      restore();
      return {
        attempted: true,
        refreshed: false,
        reason: `replay_would_drop_branch_content: ${lostFiles.slice(0, 10).join(", ")} (${reapplied.error})`,
        lostFiles,
        ...heads,
      };
    }
    refreshedHead = reapplied.head;
  }

  // Last line of defense, on what would land: no rejected dropped content,
  // copied or moved anywhere, edited or not.
  let rejectedLanding;
  try {
    rejectedLanding = rejectedContentLanding(exec, cwd, { rejected, targetHead, refreshedHead, handoffPaths });
  } catch (error) {
    restore();
    return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_content_check_failed: ${error?.message || error}`, ...heads };
  }
  if (rejectedLanding.length > 0) {
    restore();
    return {
      attempted: true,
      refreshed: false,
      reason: `dropped_handoff_path_inseparable: ${rejectedLanding.slice(0, 10).map(({ file, why }) => `${file} (${why})`).join(", ")}`,
      lostFiles: rejectedLanding.map(({ file }) => file),
      ...heads,
    };
  }

  const resolverUsed = resolvedFiles.length > 0;
  let testResult = null;
  let testUnverified = null;
  if (resolverUsed && testCommand) {
    testResult = runTestCommand(testCommand, { cwd: path.join(worktreePath, projectPrefix), dependencySourceDir: cwd });
    const testFailureKind = testResult?.ok ? null
      : testCommandTerminationKind(testResult) || MERGE_CHECK_FAILURE_KINDS.TEST_FAILURE;
    // A test killed by a signal or cut off by a timeout did not finish: it
    // proves nothing about the resolution either way and, as at the
    // candidate gate, never blocks (catalog/verification.js
    // MERGE_CHECK_FAILURE_KINDS). The refresh stands; the candidate gate
    // reruns the same pinned command on it within the merge's remaining
    // budget and records it unverified or timed out if it ends that way
    // again. Restoring here instead sends an ordering conflict the resolver
    // already settled to the plain squash, which parks it. An output
    // overflow, a spawn failure and a failing exit still fail the refresh.
    if ([MERGE_CHECK_FAILURE_KINDS.SIGNAL, MERGE_CHECK_FAILURE_KINDS.TIMEOUT].includes(testFailureKind)) {
      testUnverified = { failure_kind: testFailureKind, signal: testResult?.signal || null,
        output: String(testResult?.output || "").slice(-2000) };
    } else if (testFailureKind) {
      restore();
      return {
        attempted: true,
        refreshed: false,
        testFailed: true,
        testFailureKind,
        testSignal: testResult?.signal || null,
        reason: "closeout_test_failed",
        testCommand,
        testOutput: String(testResult?.output || "").slice(-2000),
        files: [...new Set(resolvedFiles)],
        ...heads,
      };
    }
  }

  try {
    if (exec(["rev-parse", refOf(branch)], cwd) !== branchHead) {
      restore();
      return { attempted: true, refreshed: false, infrastructureFailure: true, reason: "branch_moved_during_closeout", ...heads };
    }
    if (!publishBranch) {
      // The caller will integrate this private result only after rechecking
      // live ownership. The receiver branch and its history remain untouched.
    } else if (ownsWorktree) {
      exec(["update-ref", `refs/heads/${branch}`, refreshedHead, branchHead], cwd);
    } else {
      exec(["checkout", "-B", branch], worktreePath);
    }
  } catch (error) {
    restore();
    return { attempted: true, refreshed: false, infrastructureFailure: true, reason: `closeout_branch_update_failed: ${error?.message || error}`, ...heads };
  }

  return {
    attempted: true,
    refreshed: true,
    refreshedHead,
    ...heads,
    dropped: dropped.map((commit) => ({ hash: commit.hash, reason: commit.reason })),
    skipped: skipped.map((commit) => commit.hash),
    resolvedFiles: [...new Set(resolvedFiles)],
    restoredFiles,
    threeWayMergedFiles: mergedFiles.map(({ file }) => file),
    rules: [...new Set(rules)],
    testCommand: resolverUsed ? testCommand : null,
    testRan: testResult != null,
    testUnverified,
  };
}
