// lib/domains/git/functions/workflow-git-utils.js
// Shared git workflow constants and formatting helpers.

import { getGitAtlasPostCommitHookTimeoutMs } from "../../settings/functions/tunables.js";

export const GIT_MERGE_TIMEOUT_MS = 600_000; // 10 min; post-commit ATLAS indexing can legitimately take a while.

const DEFAULT_GIT_COMMIT_CORE_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_COMMIT_HOOK_GRACE_MS = 30_000;

// The process budget for a `git commit` that may run repository hooks: Git
// itself, the post-commit hook allowance and a grace period. Every commit
// path that runs hooks uses it; a plain Git command limit can expire while a
// slow post-commit hook (ATLAS indexing, a project's synchronous deploy) is
// still running after HEAD has already advanced.
export function gitCommitTimeoutBudget() {
  const coreTimeoutMs = DEFAULT_GIT_COMMIT_CORE_TIMEOUT_MS;
  const postCommitHookTimeoutMs = getGitAtlasPostCommitHookTimeoutMs();
  const hookGraceMs = DEFAULT_GIT_COMMIT_HOOK_GRACE_MS;
  const processTimeoutMs = coreTimeoutMs + postCommitHookTimeoutMs + hookGraceMs;
  return {
    coreTimeoutMs,
    postCommitHookTimeoutMs,
    hookGraceMs,
    processTimeoutMs,
    legacyProcessTimeoutMs: null,
  };
}

export function isGitCommitProcessTimeout(err) {
  const text = `${err?.message || ""}\n${err?.code || ""}\n${err?.signal || ""}`;
  return /GIT_TIMEOUT|ETIMEDOUT|SIGTERM|timed out/i.test(text);
}

/**
 * Whether Git, or the process that ran it, was cut short at its time limit.
 * Only how it ended says so, never what it printed: a hook that refused a
 * commit has completed, whatever test its output names, and running it again
 * would ask it twice (a19aa6899 review D8).
 */
export function isGitTimeoutError(err) {
  for (let error = err, depth = 0; error && typeof error === "object" && depth < 4; error = error.cause, depth += 1) {
    if (error.timedOut === true || /(?:^E|_)TIMEDOUT$|(?:^|_)TIMEOUT$/u.test(String(error.code || ""))) return true;
    if (error.gitCommandFailed === true) return false;
    // posse-git ends a command at its limit and reports it in these words.
    if (error.code === "GIT_NATIVE_METHOD_FAILED" && /\bgit command timed out after \d+ms\b/u.test(String(error.message || ""))) return true;
  }
  return false;
}

export function firstGitLine(err) {
  return String(err?.stderr || err?.stdout || err?.message || err || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)[0] || "unknown git error";
}

// Git often puts the failing paths below a heading. Keep the startup
// prompt on one line without discarding those paths or printing a JS stack.
export function startupGitErrorDetail(err) {
  const output = String(err?.stderr || err?.stdout || "").trim();
  if (!output) return firstGitLine(err);
  const detail = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" | ");
  return detail.length > 2048 ? `${detail.slice(0, 2048)}…` : detail;
}

export function timedOutMergeCommitLanded({
  head = null,
  preMergeHead = null,
  headSubject = "",
  expectedSubject = "",
  stagedFiles = null,
  unmergedFiles = null,
} = {}) {
  return Boolean(
    head
    && preMergeHead
    && head !== preMergeHead
    && headSubject === expectedSubject
    && Array.isArray(stagedFiles)
    && stagedFiles.length === 0
    && Array.isArray(unmergedFiles)
    && unmergedFiles.length === 0
  );
}

// What a failed startup `git commit` left behind. Git writes HEAD before the
// post-commit hook runs and ignores that hook's exit status, so an error or
// timeout can arrive after the commit was saved. "landed": HEAD is a single
// new commit on the pre-commit HEAD with the expected subject and nothing
// left staged. "head_moved": HEAD changed some other way. "not_committed":
// HEAD did not change.
export function startupCommitOutcome({
  preHead = null,
  head = null,
  parents = null,
  headSubject = "",
  expectedSubject = "",
  stagedFiles = null,
} = {}) {
  if (!preHead || !head || head === preHead) return "not_committed";
  if (
    Array.isArray(parents)
    && parents.length === 1
    && parents[0] === preHead
    && headSubject === expectedSubject
    && Array.isArray(stagedFiles)
    && stagedFiles.length === 0
  ) return "landed";
  return "head_moved";
}
