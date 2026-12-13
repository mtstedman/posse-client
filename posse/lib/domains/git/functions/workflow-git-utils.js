// lib/domains/git/functions/workflow-git-utils.js
// Shared git workflow constants and formatting helpers.

export const GIT_MERGE_TIMEOUT_MS = 600_000; // 10 min; post-commit ATLAS indexing can legitimately take a while.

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
