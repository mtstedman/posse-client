import "../../../../shared/platform/functions/process-liveness.js";
export { isProcessAlive } from "../../../../shared/platform/functions/process-liveness.js";
import { buildOperatorGuidanceForAttempt, getArtifacts } from "../../../queue/functions/index.js";
import { slugify } from "../../../../shared/format/functions/slug.js";
import { estimateCallCost } from "../../../billing/functions/pricing.js";
export { resolveExpectedFilePath } from "../../../artifacts/functions/expected-file-path.js";
import { isProviderInfrastructureError } from "./provider-error.js";

export function loadNudges(jobId, { attemptId = null, agentCallId = null } = {}) {
  return buildOperatorGuidanceForAttempt({
    job_id: jobId,
    attempt_id: attemptId,
    agent_call_id: agentCallId,
  });
}


export function artifactTaskSlug(title, fallback = "artifact") {
  return slugify(title || fallback, { fallback, maxLength: 40 });
}

export function isProviderError(err) {
  return isProviderInfrastructureError(err);
}

export function resolveCallCostEstimate(stats) {
  const candidates = [
    stats?.costUsd,
    stats?.cost_usd,
    stats?.estimatedCostUsd,
    stats?.totalCostUsd,
    stats?.total_cost_usd,
  ];
  for (const value of candidates) {
    if (value == null || String(value).trim() === "") continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  }
  const estimated = estimateCallCost({
    provider: stats?.provider,
    modelName: stats?.modelName || stats?.model_name,
    modelTier: stats?.modelTier || stats?.model_tier,
    inputTokens: stats?.inputTokens ?? stats?.input_tokens ?? 0,
    outputTokens: stats?.outputTokens ?? stats?.output_tokens ?? 0,
    cachedInputTokens: stats?.cachedInputTokens ?? stats?.cached_input_tokens ?? 0,
    cacheCreationInputTokens: stats?.cacheCreationInputTokens ?? stats?.cache_creation_input_tokens ?? 0,
    longContextInputTokens: stats?.longContextInputTokens ?? stats?.long_context_input_tokens ?? null,
  });
  return estimated?.costUsd ?? null;
}

export function normalizePlannerScore(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(1, Math.min(5, parsed));
}

function isGenericResearchPlaceholderQuestion(question) {
  const normalized = String(question || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  return normalized === "the researcher flagged questions in the research brief. please review the research output and provide answers.";
}

export function isBogusResearchPlaceholderPayload(payload = {}) {
  const questions = Array.isArray(payload?.questions) ? payload.questions : [];
  if (questions.length === 0) return false;
  if (!questions.every((q) => isGenericResearchPlaceholderQuestion(q))) return false;
  const context = String(payload?.context || "").toLowerCase();
  return context.includes("researcher tried to self-resolve");
}

export function latestArtifactText(jobId, types = []) {
  for (const type of types) {
    const artifacts = getArtifacts(jobId, type);
    for (let i = artifacts.length - 1; i >= 0; i--) {
      const text = artifacts[i]?.content_long || artifacts[i]?.content_json || "";
      if (text) return String(text);
    }
  }
  return "";
}
