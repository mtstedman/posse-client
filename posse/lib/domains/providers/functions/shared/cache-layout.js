// @ts-check
// Prompt-cache layout shared by the Claude and Codex CLI providers.
//
// Both providers cache by exact prefix in the order tools -> system/developer
// instructions -> messages. The role system prompt and execution contract are
// the same for every job of a role, but the remote STABLE EXECUTION CONTEXT
// names the job's worktree, scoped files and skills. Appended to the system
// prompt it made every fresh session diverge a few hundred tokens before the
// end of that prompt, so no session could reuse another's cached system
// prompt. It now leads the first user message instead: the system text stays
// byte-identical across jobs, and the model still reads the context before the
// task.

/**
 * @param {string} promptText the job's user prompt
 * @param {string | null | undefined} stableContext per-job remote stable context
 * @returns {string}
 */
export function leadWithStableContext(promptText, stableContext) {
  const context = String(stableContext || "").trim();
  const text = String(promptText ?? "");
  return context ? `${context}\n\n${text}` : text;
}
