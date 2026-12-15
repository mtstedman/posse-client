// Cross-WI handoff squash-conflict resolution.
//
// The cross-WI file handoff copies a source WI's edits into a dependent WI's
// branch as a pipeline-authored commit ("posse: sync cross-WI file handoff
// for job #N"). When the source WI later squash-merges into the target
// branch, git cannot recognize the duplicated content as shared history, so
// the dependent's squash merge conflicts wherever its own additions sit
// adjacent to the copied lines — even when merge ordering is correct
// (observed: wowiekowie 2026-08-13 WI#26/#29, merge_failed loops).
//
// The duplication produces a precisely recognizable conflict shape: in a
// diff3 view, both the BASE section and the OURS section of every conflict
// hunk are empty — the branch side is a pure addition at a position where
// the target added nothing. That shape is safe to resolve by union (keep the
// branch-side lines). An empty OURS section alone is NOT sufficient: it also
// occurs when the target deleted base lines the branch modified, and a union
// there would resurrect deliberately deleted code — hence the diff3 base
// check.

import fs from "fs";
import os from "os";
import path from "path";
import { randomBytes } from "node:crypto";
import { normPath } from "../../../shared/scope/functions/path.js";
import { gitWorktreeRoot, topLiteralPathspec } from "./project-paths.js";

export const HANDOFF_SYNC_SUBJECT_RE = /^posse: sync cross-WI file handoff for job #\d+/;
export const DETERMINISTIC_MERGE_FAILURE_KEY = "last_deterministic_merge_failure";

const CONFLICT_LINE_RE = /^CONFLICT\s*\([^)]*\):.*$/gm;

export function mergeFailureHeadsUnchanged(record, { branchHead, targetHead } = {}) {
  return !!record
    && !!branchHead
    && !!targetHead
    && String(record.branch_head || "") === String(branchHead)
    && String(record.target_head || "") === String(targetHead);
}

/**
 * Extract git's "CONFLICT (...)" lines from a failed-merge error so the
 * logged error names the actual blocker instead of the first stderr line
 * (which for conflicts is the informational "Auto-merging <file>").
 */
export function mergeConflictSummary(errOrText) {
  const text = [errOrText?.stderr, errOrText?.stdout, errOrText?.message, typeof errOrText === "string" ? errOrText : null]
    .filter(Boolean)
    .join("\n");
  const lines = text.match(CONFLICT_LINE_RE);
  if (!lines || lines.length === 0) return null;
  return [...new Set(lines.map((line) => line.trim()))].join("; ");
}

/**
 * Parse diff3-style merged content (`git merge-file -p --diff3`) and resolve
 * it by union when every conflict hunk is a pure branch-side addition
 * (empty base section AND empty ours section). Returns:
 *   { safe: true, content, hunkCount }  — content has markers removed,
 *                                         theirs sections kept
 *   { safe: false, reason, hunkCount }  — any hunk fails the shape check or
 *                                         the markers are malformed
 */
export function unionResolveDiff3(mergedText, labels = {}) {
  return walkDiff3Conflicts(mergedText, labels, ({ ours, base, theirs }) => (
    ours.length > 0 || base.length > 0
      ? { ok: false, reason: "conflict_is_not_a_pure_branch_addition" }
      : { ok: true, lines: theirs, rule: "branch_addition" }
  ));
}

/**
 * Walk diff3/zdiff3 merged content and replace every conflict hunk with the
 * lines `resolveHunk({ ours, base, theirs })` returns ({ ok: true, lines,
 * rule }) or stop at the first hunk it declines ({ ok: false, reason }).
 * A hunk without a base section is declined: the safety rules need it.
 * Returns { safe: true, content, hunkCount, rules } or
 * { safe: false, reason, hunkCount }.
 */
export function walkDiff3Conflicts(mergedText, {
  oursLabel = "ours",
  baseLabel = "base",
  theirsLabel = "theirs",
  markerSize = 7,
} = {}, resolveHunk) {
  const lines = String(mergedText ?? "").split("\n");
  const normalizedMarkerSize = Math.max(7, Number.parseInt(markerSize, 10) || 7);
  const openMarker = `${"<".repeat(normalizedMarkerSize)} ${oursLabel}`;
  const baseMarker = `${"|".repeat(normalizedMarkerSize)} ${baseLabel}`;
  const separatorMarker = "=".repeat(normalizedMarkerSize);
  const closeMarker = `${">".repeat(normalizedMarkerSize)} ${theirsLabel}`;
  const out = [];
  const rules = [];
  let hunkCount = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === openMarker) {
      hunkCount += 1;
      const ours = [];
      const base = [];
      const theirs = [];
      let section = ours;
      let sawBase = false;
      let sawSeparator = false;
      let closed = false;
      index += 1;
      while (index < lines.length) {
        const inner = lines[index];
        if (inner === baseMarker) {
          if (sawBase || sawSeparator) return { safe: false, reason: "malformed_conflict_markers", hunkCount };
          sawBase = true;
          section = base;
        } else if (inner === separatorMarker) {
          if (sawSeparator) return { safe: false, reason: "malformed_conflict_markers", hunkCount };
          sawSeparator = true;
          section = theirs;
        } else if (inner === closeMarker) {
          closed = true;
          break;
        } else {
          section.push(inner);
        }
        index += 1;
      }
      if (!closed || !sawSeparator) return { safe: false, reason: "malformed_conflict_markers", hunkCount };
      if (!sawBase) {
        // Without a base section this is not diff3 output; the safety
        // property cannot be established.
        return { safe: false, reason: "missing_diff3_base_section", hunkCount };
      }
      const resolved = resolveHunk({ ours, base, theirs });
      if (!resolved?.ok || !Array.isArray(resolved.lines)) {
        return { safe: false, reason: resolved?.reason || "unresolvable_conflict_hunk", hunkCount };
      }
      out.push(...resolved.lines);
      if (resolved.rule) rules.push(resolved.rule);
      index += 1; // skip the ">>>>>>>" line
      continue;
    }
    out.push(line);
    index += 1;
  }
  const structuralMarkers = new Set([openMarker, baseMarker, separatorMarker, closeMarker]);
  if (out.some((line) => structuralMarkers.has(line))) {
    return { safe: false, reason: "conflict_marker_residue", hunkCount };
  }
  // Zero hunks means merge-file's textual 3-way merge succeeded where git's
  // merge strategy reported a conflict; the output is a valid clean merge.
  return { safe: true, content: out.join("\n"), hunkCount, rules };
}

export function conflictMarkerSizeAbsentFrom(contents = [], { minimum = 32 } = {}) {
  const occupied = new Set();
  for (const content of Array.isArray(contents) ? contents : [contents]) {
    for (const line of String(content ?? "").split("\n")) {
      if (/^=+$/.test(line)) occupied.add(line.length);
    }
  }
  let markerSize = Math.max(7, Number.parseInt(minimum, 10) || 32);
  while (occupied.has(markerSize)) markerSize += 1;
  return markerSize;
}

/**
 * Parse `git log --format=%x00%s --name-only <range>` output into the set of
 * files touched by pipeline-authored handoff-sync commits.
 */
export function handoffSyncFilesFromLog(logText) {
  const files = new Set();
  let inHandoffCommit = false;
  for (const rawLine of String(logText ?? "").split("\n")) {
    // Subject lines carry the NUL prefix from --format=%x00%s, making them
    // unambiguous against file-path lines. NUL is not whitespace, so it is
    // preserved by any upstream trimming.
    if (rawLine.startsWith("\u0000")) {
      inHandoffCommit = HANDOFF_SYNC_SUBJECT_RE.test(rawLine.slice(1).trim());
      continue;
    }
    const line = rawLine.trim();
    if (!line) continue;
    if (inHandoffCommit) files.add(line.replace(/\\/g, "/"));
  }
  return files;
}

export function handoffDependencyCoversFile(dependency, file, { platform = process.platform } = {}) {
  const normalize = (value) => {
    const normalized = normPath(value).replace(/\/+$/, "");
    return platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const dependencyPath = normalize(
    dependency && typeof dependency === "object" ? dependency.path : dependency,
  );
  const handoffFile = normalize(file);
  if (!dependencyPath || !handoffFile) return false;
  const lockKind = dependency && typeof dependency === "object"
    ? dependency.lock_kind
    : null;
  // A missing lock_kind means a row persisted before kinds were recorded —
  // treat it as kind-unknown and allow the root-style prefix match. File-lock
  // dependency paths are file paths, so the prefix branch is vacuous for them
  // and this cannot over-cover.
  if (lockKind != null && lockKind !== "root") return dependencyPath === handoffFile;
  return dependencyPath === "*"
    || dependencyPath === "."
    || handoffFile === dependencyPath
    || handoffFile.startsWith(`${dependencyPath}/`);
}

/**
 * Rebase a clean dependent WI branch onto the now-advanced target after its
 * cross-WI source dependencies have squash-merged. The handoff-copy commit
 * becomes empty and is dropped, leaving only the dependent's own commits.
 * A rebase conflict is deterministic for these two heads: abort it and return
 * a stable failure so the caller can park the WI for review.
 */
export function resyncHandoffBranchOntoTarget({
  exec,
  cwd,
  branch,
  targetBranch,
  worktreePath,
  dependencyPaths = [],
  // Optional predicate marking porcelain status lines that do not count as
  // dirt (posse-runtime scaffolding). Mirrors the caller's dirty-state
  // filtering so the resync preflight agrees with the merge preflight.
  isIgnorableStatusLine = null,
} = {}) {
  if (typeof exec !== "function" || !cwd || !branch || !targetBranch || !worktreePath) {
    return { attempted: false, resynced: false, reason: "missing_arguments" };
  }
  let mergeBase;
  let targetHead;
  let branchHead;
  let handoffFiles;
  try {
    mergeBase = exec(["merge-base", targetBranch, branch], cwd);
    targetHead = exec(["rev-parse", targetBranch], cwd);
    branchHead = exec(["rev-parse", branch], cwd);
    const logText = exec(
      ["log", "--format=%x00%s", "--name-only", `${mergeBase}..${branch}`],
      cwd,
      { trim: false },
    );
    handoffFiles = handoffSyncFilesFromLog(logText);
  } catch (error) {
    return {
      attempted: false,
      resynced: false,
      infrastructureFailure: true,
      reason: `handoff_resync_scan_failed: ${error?.message || error}`,
    };
  }
  if (mergeBase === targetHead) {
    return { attempted: false, resynced: false, reason: "branch_already_on_target", mergeBase, targetHead, branchHead };
  }
  let syncMode = "rebase";
  let fallbackReason = null;
  if (handoffFiles.size === 0) {
    // Some handoffs are folded into the dependent DEV commit instead of a
    // separately titled sync commit. The dependency metadata is still
    // authoritative, so refresh the completed branch by merging the advanced
    // target into it. A clean merge makes the target an ancestor and prevents
    // the later squash merge from replaying a stale tree; a content conflict
    // is aborted and surfaced before the target checkout is touched.
    syncMode = "merge";
    fallbackReason = "branch_has_no_handoff_sync_commits";
  }
  const normalizedDependencies = (Array.isArray(dependencyPaths) ? dependencyPaths : [])
    .filter((value) => normPath(value && typeof value === "object" ? value.path : value));
  if (
    syncMode === "rebase"
    &&
    normalizedDependencies.length > 0
    && ![...handoffFiles].some((file) =>
      normalizedDependencies.some((dependency) => handoffDependencyCoversFile(dependency, file)))
  ) {
    syncMode = "merge";
    fallbackReason = "handoff_files_do_not_match_dependencies";
  }

  let checkedOutBranch;
  try {
    checkedOutBranch = exec(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath);
  } catch (error) {
    return {
      attempted: false,
      resynced: false,
      infrastructureFailure: true,
      reason: `handoff_resync_checkout_scan_failed: ${error?.message || error}`,
      mergeBase,
      targetHead,
      branchHead,
    };
  }
  if (checkedOutBranch !== branch) {
    return {
      attempted: false,
      resynced: false,
      infrastructureFailure: true,
      reason: "branch_not_checked_out_in_worktree",
      mergeBase,
      targetHead,
      branchHead,
    };
  }
  let status;
  try {
    status = exec(["status", "--porcelain", "--untracked-files=all"], worktreePath);
  } catch (error) {
    return {
      attempted: false,
      resynced: false,
      infrastructureFailure: true,
      reason: `handoff_resync_status_failed: ${error?.message || error}`,
      mergeBase,
      targetHead,
      branchHead,
    };
  }
  // Posse-runtime porcelain (auto-modified .gitignore, untracked .posse/
  // scaffolding) persists across retries and must not read as "dirty" here —
  // the caller's dirty-state collector already filters it, and treating it
  // as dirt permanently deferred merges of clean branches.
  const dirtyLines = String(status || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => (typeof isIgnorableStatusLine === "function" ? !isIgnorableStatusLine(line) : true));
  if (dirtyLines.length > 0) {
    return {
      attempted: false,
      resynced: false,
      infrastructureFailure: true,
      reason: "dependent_worktree_dirty",
      mergeBase,
      targetHead,
      branchHead,
    };
  }

  try {
    if (syncMode === "merge") {
      exec(["merge", "--no-edit", targetBranch], worktreePath, { trim: false });
    } else {
      exec(["rebase", "--onto", targetBranch, mergeBase, "--empty=drop"], worktreePath, { trim: false });
    }
  } catch (error) {
    const conflictSummary = mergeConflictSummary(error);
    let hasUnmergedFiles = false;
    try {
      hasUnmergedFiles = exec(["diff", "--name-only", "--diff-filter=U"], worktreePath).trim().length > 0;
    } catch { /* the rebase error remains authoritative */ }
    try {
      exec(syncMode === "merge" ? ["merge", "--abort"] : ["rebase", "--abort"], worktreePath);
    } catch { /* best-effort cleanup */ }
    if (!conflictSummary && !hasUnmergedFiles) {
      return {
        attempted: false,
        resynced: false,
        infrastructureFailure: true,
        reason: `handoff_resync_${syncMode}_failed: ${error?.message || error}`,
        mergeBase,
        targetHead,
        branchHead,
      };
    }
    const conflict = conflictSummary
      || String(error?.stderr || error?.stdout || error?.message || error).split("\n").find(Boolean)
      || "unknown rebase conflict";
    return {
      attempted: true,
      resynced: false,
      conflict: true,
      reason: "handoff_resync_conflict",
      error: conflict.trim(),
      syncMode,
      fallbackReason,
      mergeBase,
      targetHead,
      branchHead,
    };
  }

  try {
    const rebasedHead = exec(["rev-parse", "HEAD"], worktreePath);
    return {
      attempted: true,
      resynced: true,
      mergeBase,
      targetHead,
      branchHead,
      rebasedHead,
      syncMode,
      fallbackReason,
      files: [...handoffFiles],
    };
  } catch (error) {
    return {
      attempted: true,
      resynced: false,
      infrastructureFailure: true,
      reason: `handoff_resync_verification_failed: ${error?.message || error}`,
      mergeBase,
      targetHead,
      branchHead,
    };
  }
}

// Blob content reaches the resolvers as text decoded from UTF-8, lossily:
// every byte sequence that is not valid UTF-8 (a Latin-1 or Windows-1252
// source file) arrives as U+FFFD. Writing a resolution built from that text
// would rewrite those bytes across the whole file, so such content is never
// resolved automatically.
export function hasLossyDecodedContent(...texts) {
  return texts.some((text) => typeof text === "string" && text.includes("\uFFFD"));
}

export function readConflictStageBlob(exec, cwd, stage, relPath) {
  try {
    return exec(["show", `:${stage}:${relPath}`], cwd, { trim: false });
  } catch {
    return null;
  }
}

/**
 * The zdiff3 merge of three files and the labels its markers carry; null when
 * Git does not merge their content (one is binary). Any other failure is the
 * command's, not the content's, and throws: taken for a refusal, one failed
 * run kept an unchanged retry from ever merging (19a0a31 isolated squash
 * review 7).
 */
export function mergeFileZdiff3(exec, cwd, { oursFile, baseFile, theirsFile }) {
  // --zdiff3, not --diff3: plain diff3 suppresses git's zealous conflict
  // minimization, so lines both sides added identically (the handoff copy)
  // stay inside the hunk and the ours-section is never empty. zdiff3
  // minimizes the hunk to the true divergence while still showing the base
  // section the safety rule needs.
  const inputContents = [oursFile, baseFile, theirsFile].map((file) => fs.readFileSync(file, "utf8"));
  // As Git tells binary content, which it exits with the same status for as
  // for a file it could not read.
  if (inputContents.some((content) => content.slice(0, 8000).includes("\0"))) return null;
  let nonce = randomBytes(16).toString("hex");
  while (inputContents.some((content) => content.includes(nonce))) {
    nonce = randomBytes(16).toString("hex");
  }
  const labels = {
    oursLabel: `ours-${nonce}`,
    baseLabel: `base-${nonce}`,
    theirsLabel: `theirs-${nonce}`,
    markerSize: conflictMarkerSizeAbsentFrom(inputContents),
  };
  const args = [
    "merge-file", "-p", "--zdiff3",
    `--marker-size=${labels.markerSize}`,
    "-L", labels.oursLabel, "-L", labels.baseLabel, "-L", labels.theirsLabel,
    oursFile, baseFile, theirsFile,
  ];
  try {
    return { merged: exec(args, cwd, { trim: false }), labels };
  } catch (error) {
    // merge-file exits with the number of conflicts (at most 127); the merged
    // content with markers is still on stdout. A run that was cut short may
    // have printed part of it.
    const stdout = error?.stdout;
    if (typeof stdout === "string" && stdout.length > 0 && error.status >= 1 && error.status <= 127 && !error.signal) return { merged: stdout, labels };
    throw error;
  }
}

/**
 * Attempt to resolve an in-progress conflicted squash merge whose conflicts
 * were caused by cross-WI handoff duplication. Must be called while the
 * conflicted index state from `git merge --squash <branch>` is still
 * present, with the target branch checked out at `cwd`.
 *
 * Every conflicted file must (a) be touched by a handoff-sync commit on the
 * branch and (b) resolve as a pure branch-side addition under diff3 (see
 * unionResolveDiff3). All-or-nothing: any file failing either gate declines
 * the whole resolution and leaves the index untouched for the caller's
 * normal abort path.
 *
 * @returns {{ resolved: boolean, files?: string[], reason?: string, transient?: boolean }}
 */
export function resolveHandoffSquashConflicts({ exec, cwd, branch }) {
  if (typeof exec !== "function" || !cwd || !branch) {
    return { resolved: false, reason: "missing_arguments" };
  }
  // Names are repository-relative and never C-quoted (`-z`, core.quotePath),
  // whether `cwd` is the repository root or a project nested in it.
  let conflicted = [];
  try {
    conflicted = [...new Set(String(exec(["diff", "--name-only", "-z", "--diff-filter=U"], cwd, { trim: false }) ?? "")
      .split("\0")
      .filter(Boolean))];
  } catch (error) {
    return { resolved: false, transient: true, reason: `conflict_listing_failed: ${error?.message || error}` };
  }
  if (conflicted.length === 0) return { resolved: false, reason: "no_conflicted_files" };

  const declined = handoffSyncScan(exec, cwd, "HEAD", branch, conflicted);
  if (declined) return declined;

  // Compute every resolution before writing anything so a late failure
  // cannot leave a half-resolved index.
  const resolutions = [];
  let tempDir = null;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-handoff-merge-"));
    for (const relPath of conflicted) {
      const resolution = unionResolution(exec, cwd, tempDir, relPath, (stage) => readConflictStageBlob(exec, cwd, stage, relPath));
      if (resolution.reason) return { resolved: false, reason: resolution.reason };
      resolutions.push({ relPath, content: resolution.content });
    }
    const repoRoot = gitWorktreeRoot(exec, cwd);
    for (const { relPath, content } of resolutions) {
      fs.writeFileSync(path.join(repoRoot, relPath), content);
      exec(["add", "--", topLiteralPathspec(relPath)], cwd);
    }
  } catch (error) {
    return { resolved: false, transient: true, reason: `resolution_write_failed: ${error?.message || error}` };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return { resolved: true, files: conflicted };
}

/**
 * Resolve the conflicts `git merge-tree` reported for squashing `source`
 * onto `head` by the rules of resolveHandoffSquashConflicts, without the
 * index or the checkout (19a0a31 conflict attribution recheck 1-3): the
 * sides are read from the stages merge-tree gave, and each resolution is
 * written to the object store only. `conflicts` maps each conflicted path
 * (repository-relative) to its stages `{ 1, 2, 3 }` as `mode blob`; stage 1
 * is absent for a path both sides added.
 *
 * `entries` gives, per path, the `mode blob` its resolution takes in the
 * squash's tree: the blob `git add` would make of it, at the mode Git merges
 * from the three. All-or-nothing, as the index-based resolver.
 *
 * @returns {{ resolved: boolean, files?: string[], entries?: Map<string, string>, reason?: string, transient?: boolean }}
 */
export function resolveHandoffMergeConflicts({ exec, cwd, head, source, conflicts }) {
  if (typeof exec !== "function" || !cwd || !head || !source || !(conflicts instanceof Map)) {
    return { resolved: false, reason: "missing_arguments" };
  }
  const conflicted = [...conflicts.keys()];
  if (conflicted.length === 0) return { resolved: false, reason: "no_conflicted_files" };
  const declined = handoffSyncScan(exec, cwd, head, source, conflicted);
  if (declined) return declined;
  // Only regular files merge as text: a link or a nested pointer does not.
  for (const relPath of conflicted) {
    const stages = conflicts.get(relPath) || {};
    if (!stages[2] || !stages[3]) return { resolved: false, reason: `missing_conflict_stage: ${relPath}` };
    if ([1, 2, 3].some((stage) => stages[stage] && !/^100(?:644|755) /u.test(stages[stage]))) {
      return { resolved: false, reason: `not_a_regular_file: ${relPath}` };
    }
    if (!mergedMode(stages)) return { resolved: false, reason: `mode_conflict: ${relPath}` };
  }
  const entries = new Map();
  let tempDir = null;
  try {
    // `--path` names the file from the repository root, as merge-tree does.
    const repoRoot = gitWorktreeRoot(exec, cwd);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-handoff-merge-"));
    for (const relPath of conflicted) {
      const stages = conflicts.get(relPath);
      const resolution = unionResolution(exec, cwd, tempDir, relPath,
        (stage) => (stages[stage] ? exec(["cat-file", "blob", stages[stage].split(" ")[1]], cwd, { trim: false }) : null));
      if (resolution.reason) return { resolved: false, reason: resolution.reason };
      const resolvedFile = path.join(tempDir, "resolved");
      fs.writeFileSync(resolvedFile, resolution.content);
      const blob = String(exec(["hash-object", "-w", `--path=${relPath}`, "--", resolvedFile], repoRoot) || "").trim();
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(blob)) throw new Error(`git hash-object gave no object for ${relPath}`);
      entries.set(relPath, `${mergedMode(stages)} ${blob}`);
    }
  } catch (error) {
    return { resolved: false, transient: true, reason: `resolution_failed: ${error?.message || error}` };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return { resolved: true, files: conflicted, entries };
}

// A conflicted file's mode, merged as Git merges it: the side that changed it
// from the base. null when both added the file with different modes, or no
// side kept the base's (19a0a31 isolated squash review 6: the target's mode
// was taken, and a script the branch made executable landed without it).
function mergedMode(stages) {
  const [base, ours, theirs] = [1, 2, 3].map((stage) => stages[stage]?.split(" ")[0] ?? null);
  if (ours === theirs || theirs === base) return ours;
  return ours === base ? theirs : null;
}

// Every conflicted file must be one a handoff-sync commit on `source` since
// its merge base with `head` touched: a decline (or a transient failure to
// tell) when not, null when all are.
function handoffSyncScan(exec, cwd, head, source, conflicted) {
  let handoffFiles;
  try {
    const mergeBase = exec(["merge-base", head, source], cwd);
    const logText = exec(
      ["-c", "core.quotePath=false", "log", "--format=%x00%s", "--name-only", `${mergeBase}..${source}`],
      cwd,
      { trim: false },
    );
    handoffFiles = handoffSyncFilesFromLog(logText);
  } catch (error) {
    return { resolved: false, transient: true, reason: `handoff_commit_scan_failed: ${error?.message || error}` };
  }
  if (handoffFiles.size === 0) return { resolved: false, reason: "branch_has_no_handoff_sync_commits" };
  const notSynced = conflicted.filter((file) => !handoffFiles.has(file.replace(/\\/g, "/")));
  if (notSynced.length > 0) {
    return { resolved: false, reason: `conflicted_file_not_handoff_synced: ${notSynced.slice(0, 5).join(", ")}` };
  }
  return null;
}

// One conflicted file's union resolution from its sides (`read(stage)`, 1
// base, 2 target, 3 branch): `{ content }`, or `{ reason }` for a decline.
function unionResolution(exec, cwd, tempDir, relPath, read) {
  const ours = read(2);
  const theirs = read(3);
  if (ours == null || theirs == null) {
    // Stage content is fixed for the given heads (e.g. a modify/delete
    // conflict): retrying cannot supply the missing stage, so this is a
    // deterministic decline, not an environmental one.
    return { reason: `missing_conflict_stage: ${relPath}` };
  }
  // Stage 1 is absent for both-added files; that is exactly the empty
  // base the safety rule requires.
  const base = read(1) ?? "";
  if (hasLossyDecodedContent(ours, theirs, base)) return { reason: `non_utf8_content: ${relPath}` };
  const safeName = relPath.replace(/[^A-Za-z0-9._-]/g, "_");
  const oursFile = path.join(tempDir, `${safeName}.ours`);
  const baseFile = path.join(tempDir, `${safeName}.base`);
  const theirsFile = path.join(tempDir, `${safeName}.theirs`);
  fs.writeFileSync(oursFile, ours);
  fs.writeFileSync(baseFile, base);
  fs.writeFileSync(theirsFile, theirs);
  const mergeResult = mergeFileZdiff3(exec, cwd, { oursFile, baseFile, theirsFile });
  if (mergeResult == null) return { reason: `binary_content: ${relPath}` };
  const union = unionResolveDiff3(mergeResult.merged, mergeResult.labels);
  if (!union.safe) return { reason: `${union.reason}: ${relPath}` };
  return { content: union.content };
}
