// What every paid role call of the runner shares, whichever route it takes: a single decision request
// through the dispatch boundary, or a turn of the role's long-lived session.
import { EXPERIMENT_PROMPT_LOG_UNAVAILABLE, EXPERIMENT_SOFT_AMOUNTS } from "../../../catalog/experiment-runner.js";
import { fitToolArguments } from "../../../shared/tools/functions/schema-validation.js";
import { PROVIDER_REFUSED_REPEATEDLY } from "./provider-refusal.js";
import { estimateCallCost } from "../../billing/functions/pricing.js";

export const usageKnown = stats => [stats?.costUsd, stats?.inputTokens, stats?.outputTokens].every(value => Number.isFinite(value) && value >= 0);
// Errors that end a run's step instead of being handed back to the role.
export const FATAL = ["experiment_budget", "model_usage_unknown", "owner_fenced", EXPERIMENT_PROMPT_LOG_UNAVAILABLE, PROVIDER_REFUSED_REPEATEDLY];
export const SESSION_RULE = "For this turn you also have file tools on a prepared workspace: accepted/ holds the accepted source and, when a candidate is in play, candidate/ holds the complete candidate source (unchanged files included), both read-only. Read and search there as much as you need, in this same turn; that workspace is the one exception to the filesystem rule above. If a file tool fails or returns nothing, never fill in what the file might contain: try the read again with corrected arguments, or say what you could not read. The listed tools are still caller-executed: when you have what you need, end the turn with exactly one request for one of them, as instructed.";

// A model's tool call checked against its schema, with what it overran fitted to its caps instead of
// refused (fitToolArguments): a refusal costs the role another turn. A fitted call is counted on `record`
// with the latest FITS_KEPT fits spelled out (fitted_calls in status). `ok` false: the call is refused with `message`.
const FITS_KEPT = 5;
export function fitCall(record, tool, args) {
  const fit = fitToolArguments(tool, args ?? {}, { amounts: EXPERIMENT_SOFT_AMOUNTS });
  if (fit.ok && fit.fitted.length) {
    const recent = [...(record.fitted_calls?.recent || []), `${tool.name}: ${fit.fitted.join("; ")}`.slice(0, 400)].slice(-FITS_KEPT);
    record.fitted_calls = { count: (record.fitted_calls?.count || 0) + 1, recent };
  }
  return fit;
}

// What the roles actually did, per role, so tool use and batching are visible in status.
export function recordSessionTools(record, role, uses) {
  const list = Array.isArray(uses) ? uses : [], all = record.session_tools || {}, mine = all[role] || { turns: 0, turns_with_tools: 0, calls: 0, failed: 0, most_in_a_turn: 0, by_tool: {} };
  const byTool = { ...mine.by_tool };
  for (const use of list) { const name = String(use?.tool || "unknown").slice(0, 80); byTool[name] = (byTool[name] || 0) + 1; }
  record.session_tools = { ...all, [role]: { turns: mine.turns + 1, turns_with_tools: mine.turns_with_tools + (list.length ? 1 : 0), calls: mine.calls + list.length,
    failed: mine.failed + list.filter(use => use?.status === "failed").length, most_in_a_turn: Math.max(mine.most_in_a_turn, list.length), by_tool: byTool } };
}
export function recordLookupTurn(record, role, call, batchName) {
  const all = record.lookup_turns || {}, mine = all[role] || { turns: 0, batches: 0, batched_operations: 0, singles: 0 };
  const batch = call.name === batchName, operations = batch ? call.arguments?.requests?.length || 0 : 0;
  record.lookup_turns = { ...all, [role]: { turns: mine.turns + 1, batches: mine.batches + (batch ? 1 : 0), batched_operations: mine.batched_operations + operations, singles: mine.singles + (batch ? 0 : 1) } };
}
// A session lookup delivered as the `delivered`th of its round (the lookups one reply made together): the
// round's first is a turn and a single, its second makes it a batch of two, and each later one adds to it.
export function recordLookupRound(record, role, delivered) {
  const all = record.lookup_turns || {}, mine = all[role] || { turns: 0, batches: 0, batched_operations: 0, singles: 0 };
  const next = delivered === 1 ? { turns: mine.turns + 1, singles: mine.singles + 1 }
    : delivered === 2 ? { singles: mine.singles - 1, batches: mine.batches + 1, batched_operations: mine.batched_operations + 2 }
    : { batched_operations: mine.batched_operations + 1 };
  record.lookup_turns = { ...all, [role]: { ...mine, ...next } };
}

// A session turn's usage priced the way the dispatch boundary prices a decision's.
export function pricedStats(route, stats = {}) {
  const priced = estimateCallCost({ provider: route.provider, modelName: stats.modelName || route.modelName,
    modelTier: "standard", inputTokens: stats.inputTokens, outputTokens: stats.outputTokens,
    cachedInputTokens: stats.cachedInputTokens, cacheCreationInputTokens: stats.cacheCreationInputTokens,
    knownCostUsd: stats.costUsd, longContextInputTokens: stats.longContextInputTokens });
  return { ...stats, costUsd: priced.source === "none" ? null : priced.costUsd };
}
