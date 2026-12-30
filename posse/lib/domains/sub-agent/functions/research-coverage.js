import { GET_RESEARCH } from "../../../catalog/sub-agent.js";
import { displayReusedSourceRange } from "../../../shared/tools/functions/source-line-display.js";
import { splitEditableLines } from "../../../shared/tools/functions/toolkit/structured-read.js";
import { SourceCoverageOwner } from "../../research/classes/SourceCoverageOwner.js";

// Only the planner's own deliveries count. Children share the attempt but
// have separate contexts. Never infer a checkout from the daemon's cwd.
export function researchCoverageOwner(context) {
  const cwd = context.cwd || context.projectDir;
  if (!cwd || !context.work_item_id || !context.job_id || !context.attempt_id || !context.agent_call_id) return null;
  return new SourceCoverageOwner({
    cwd, repositoryIdentity: context.repositoryIdentity,
    workItemId: context.work_item_id, jobId: context.job_id,
    attemptId: context.attempt_id, agentCallId: context.agent_call_id,
  });
}

// Only suppress a verified source slice. Search output, stale child evidence
// and unresolvable windows remain readable without acquiring source custody.
export function researchCoveragePlan(owner, candidate, visiblePayloadRange) {
  if (!owner || !candidate.sourceLines) return null;
  const { path, start, end, repository, version, sourceLines } = candidate;
  if (repository && repository !== owner.repositoryIdentity && repository !== owner.cwd) return null;
  try {
    const plan = owner.resolvedIntervalPlan({ repoRelativePath: path, startLine: start, endLine: end });
    if (!plan.fresh || (version && version.replace(/^sha256:/, "") !== plan.fresh.sourceVersion)) return null;
    const lines = splitEditableLines(plan.fresh.source).lines;
    if (end > lines.length || !sourceLines.every((line, i) => line === lines[start - 1 + i])) return null;
    if (!plan.coveredLines || plan.coveredRanges.some(range => !range.evidence_refs.length)) return { verified: true };
    const parts = [];
    for (const { startLine, endLine } of plan.uncoveredRanges) {
      const excerpt = sourceLines.slice(startLine - start, endLine - start + 1).join("\n");
      const visibleRange = visiblePayloadRange(candidate.source, { path, lines: { start: startLine, end: endLine }, excerpt });
      if (!visibleRange) return { verified: true };
      parts.push({ ...candidate, start: startLine, end: endLine, excerpt, visibleRange });
    }
    return {
      verified: true, parts,
      reused: plan.coveredRanges.map(range => ({
        path, ...displayReusedSourceRange(range), claims: [...candidate.claims],
      })),
    };
  } catch {
    return null;
  }
}

export function recordResearchHunks(owner, group) {
  if (!owner || !group.candidates.every(candidate => candidate.verified)) return;
  for (const hunk of group.hunks) {
    const data = {
      repo_rel_path: group.path, startLine: hunk.start, endLine: hunk.end,
      content: hunk.lines.join("\n"),
    };
    try {
      owner.materializeData(data, { file: group.path }, { origin: GET_RESEARCH, tool: GET_RESEARCH });
    } catch { /* A failed coverage write must not lose a research answer. */ }
  }
}
