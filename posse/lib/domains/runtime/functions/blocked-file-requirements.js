import { isSensitiveEnvRepoPath, normalizeRepoRelativePath, protectedMutablePathReason } from "./protected-paths.js";
import { agentHiddenReadablePathReason } from "../../../shared/scope/functions/agent-hidden-paths.js";

// A pattern in an ignore list, a script argument in a manifest and a
// documented setup step can name a file without asking the agent to open it.
// Remove only the literal occurrence before checking the rest of the sentence.
// The original instruction is preserved. Path grants never use this projection.
function withoutEnvLiterals(requirement) {
  let text = String(requirement);
  const describesSetup = /^\s*(?:document\b|(?:add|write|update|include)\s+(?:the\s+)?(?:readme\b|setup (?:guide|steps?|instructions?)\b)|(?:[\w/-]+ )?setup\s*\(|readme(?:\.md)?\s*[:–-])/i;
  if (describesSetup.test(text) && !/\b(?:then|also|and)\s+(?:run|execute|cp|copy)\b/i.test(text)) {
    text = text.replace(/\b(?:copy(?:ing)?|cp)\s+[`'"]?\.env\.example[`'"]?\s+(?:to\s+)?[`'"]?\.env(?=[`'",;)\s]|\.$|$)/gi, "");
  }
  if (/\bpackage\.json\b/i.test(text) && /\bscripts?\b/i.test(text) && !/\b(?:run|execute|invoke|launch)\s+(?:the\s+)?(?:command\s+)?node\b/i.test(text)) {
    text = text.replace(/--env-file(?:-if-exists)?=\.env(?=[`'",;)\s]|\.$|$)/g, "");
  }
  // The list may also describe other artifacts in prose. Consume only
  // whole pattern items. A later clause such as "read .env" stays visible.
  return text.replace(/(\.gitignore[`'"]?\s+(?:cover(?:s|ing)?|includes?|ignores?|entries for)\s+)([^;\n]+)/gi,
    (_, prefix, list) => prefix + list.split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
      .filter(item => !/^[`'"]?\/?\.env(?:\.[\w*-]+)*[`'"]?\.?$/i.test(item.trim())).join(", "));
}

// Match explicit path tokens, including bare dotfiles, without treating
// process.env or env.example as references to a protected environment file.
function blockedPaths(text) {
  const tokens = String(text || "").match(/[\w.@*?+-]+(?:[\\/][\w.@*?+-]+)*/g) || [];
  return [...new Set(tokens.map((token) => normalizeRepoRelativePath(token.replace(/[.]+$/, "")))
    .filter((file) => isSensitiveEnvRepoPath(file)
      || agentHiddenReadablePathReason(file) || protectedMutablePathReason(file)))];
}

/** Remove explicit requirements for policy-blocked files; retain an audit trail. */
export function pruneBlockedFileRequirements(payload = {}, { literalMentions = true } = {}) {
  const cleaned = { ...payload };
  const omissions = [];
  const keep = (field, requirement) => {
    const paths = blockedPaths(literalMentions && field !== "must_modify" ? withoutEnvLiterals(requirement) : requirement);
    if (paths.length === 0) return true;
    omissions.push({ field, requirement, paths });
    return false;
  };
  for (const field of ["success_criteria", "must_modify"]) {
    if (payload[field] == null) continue;
    const requirements = Array.isArray(payload[field]) ? payload[field] : [payload[field]];
    cleaned[field] = requirements.filter((requirement) => keep(field, requirement));
  }
  for (const field of ["task_spec", "instructions", "fix_instructions"]) {
    if (typeof payload[field] !== "string") continue;
    const parts = payload[field].split(/\r?\n|(?<=[.!?;])\s+/);
    const kept = parts.filter((requirement) => keep(field, requirement));
    if (kept.length !== parts.length) cleaned[field] = kept.join("\n");
  }
  return { payload: cleaned, omissions };
}
