// The state a role decision sends, and what a long-lived role session sends instead: the whole state when
// its thread starts, then only what the thread has not seen. Texts here are the runner's own, unchanged.
import { EXPERIMENT_DIAGNOSTIC_ROLE as DIAGNOSTIC } from "../../../catalog/experiments.js";
import { EXPERIMENT_SOURCE_LIMITS, EXPERIMENT_CALL_LIMITS, EXPERIMENT_DIAGNOSIS_TOOL as diagnosisTool, EXPERIMENT_LOOKUP_RULE, EXPERIMENT_SESSION_LOOKUP_RULE } from "../../../catalog/experiment-runner.js";
import { cacheOrderedContext } from "./context-order.js";

// A thread restarts from the bounded state once its largest request passes this: about half the
// long-context price boundary (272k input tokens on the OpenAI models), so a decision that reads a
// lot after the check still stays under it. Offline replay of logged runs found input cost lowest near
// here: a smaller limit restarts too often, a larger one resends a long thread on every request.
export const SESSION_RESTART_TOKENS = 128_000;
// A gate's token lasts 8 hours; a session is minted again well before that.
export const SESSION_GATE_SECONDS = 7 * 3600;
// A session decision is one provider turn that also runs the role's lookups, each of which was a call of
// its own before; it gets twice a single call's wall time.
export const SESSION_TURN_SECONDS = EXPERIMENT_CALL_LIMITS.seconds * 2;
// How long the provider waits for one of the runner's tools: as long as a single decision call may take,
// so a lookup (a batch of reads, a relic view, an image transform) is never cut off by the default deadline.
export const SESSION_TOOL_SECONDS = EXPERIMENT_CALL_LIMITS.seconds;

// The session route's wording, approved by Mason: in a session a lookup is not a new turn that resends the
// context, and source is not evicted. The single-request route keeps its own text, still accurate there.
// Each variant is the shared text with exactly these sentences swapped; a missing sentence fails at load.
const swapped = (text, pairs) => pairs.reduce((out, [from, to]) => {
  if (!out.includes(from)) throw new Error(`Session wording: missing ${JSON.stringify(from.slice(0, 60))}`);
  return out.replace(from, to);
}, text);
export const SESSION_PROMPT_SENTENCES = Object.freeze([
  ["Every lookup is a whole new turn, so never look things up one at a time:", "Every lookup uses one of your lookups, so never look things up one at a time:"],
  ["in concise notes on lookup calls; older source may be evicted.", "in concise notes on lookup calls; source from earlier in this session is dropped if the session restarts."],
]);
export const SESSION_RULE_SENTENCES = Object.freeze([
  ["Each lookup turn sends this whole context again and uses one of your turns.", "Each lookup uses one of your lookups."],
  ["Nothing your file tools return is carried into a later turn, so read what you need and give your final answer in this same turn whenever you can.",
    "What your file tools return stays in this session until it restarts, so read each thing once, and give your final answer in this same turn whenever you can."],
  ["The caller-executed lookups listed here (case scores, relics, images) each still send this whole context again: batch them in ONE test.lookup_batch.",
    "The caller-executed lookups listed here (case scores, relics, images) each use one of your lookups: batch them in ONE test.lookup_batch."],
]);
export const sessionSystemPrompt = text => swapped(text, SESSION_PROMPT_SENTENCES);
export const SESSION_ROUTE_LOOKUP_RULE = swapped(EXPERIMENT_LOOKUP_RULE, SESSION_RULE_SENTENCES.slice(0, 1));
export const SESSION_ROUTE_FILE_LOOKUP_RULE = swapped(EXPERIMENT_SESSION_LOOKUP_RULE, SESSION_RULE_SENTENCES.slice(1));

export const batchingNudge = singles => `Your last ${singles} lookups were single requests, each a full turn. Put everything you still need into one test.lookup_batch now.`;
export const sourcePressure = (role, remaining, overtime) => `Lookup allowance used${remaining < 0 ? `, and exceeded by ${-remaining}` : ""}. Finish now from what you hold. One more lookup is acceptable only if the ${role === "writer" ? "edit" : role === DIAGNOSTIC ? "diagnosis" : "review"} is impossible without it, and it must be a single batch of everything missing. Lookups are withdrawn after ${remaining + overtime} more.`;
export const sourceNudge = (role, remaining) => `Only ${remaining} source lookup turn${remaining === 1 ? " remains" : "s remain"}. Identify the exact remaining uncertainty and batch final independent reads. ${role === "writer"
  ? "Converge on a supported patch, or decline with the concrete missing evidence; never invent source."
  : role === DIAGNOSTIC ? "Converge on the diagnosis from the evidence already gathered."
  : "Converge on a supported review decision, or reject with the concrete missing evidence."}`;
export const sourceLimit = role => role === "writer"
  ? "Lookup allowance exhausted. Submit only a supported edit, or use test.decline_candidate if source evidence is insufficient. Never invent missing source."
  : role === DIAGNOSTIC ? "Lookup allowance exhausted. Submit the diagnosis from the evidence gathered; mark reachable unknown where the source does not settle whether an edit can fix the failure."
  : "Lookup allowance exhausted. Reject the candidate if source evidence is insufficient for a supported review.";

// Runner tool calls a session turn may make beyond its lookup allowance (refused, invalid and final calls)
// before the turn is ended. A turn that reaches the ceiling fails with this code; the run goes on.
export const SESSION_SPARE_CALLS = 8;
export const SESSION_CALLS_EXHAUSTED = "experiment_session_calls";
// Lookups a decision holds after the provider stopped waiting for them, for the same call again.
export const SESSION_HELD_CALLS = 8;

/** The decline tool once an inspection failed: the writer names the failed operation, or null. */
export function declineWithInspection(declineTool) {
  const decline = structuredClone(declineTool);
  decline.parameters.required.push('missing_operation');
  decline.parameters.properties.missing_operation = { anyOf: [decline.parameters.properties.missing_operation, { type: 'null' }],
    description: 'If failed inspection prevents the edit, name the failed operation. Use null if the evidence you inspected rules out the change.' };
  return decline;
}

/** The diagnosis tool when the harness showed `count` numbered images: each finding cites one, or 0. */
export function diagnosisWithViews(count) {
  const definition = structuredClone(diagnosisTool);
  const item = definition.parameters.properties.findings.items;
  item.required.push('view_id');
  item.properties.view_id = { type: 'integer', minimum: 0, maximum: count,
    description: 'ID of the inspected image supporting this finding, or 0 for a finding supported entirely by source or scores.' };
  return definition;
}

/** One source decision's state, in prompt-cache order. `packet` is the sourcePacket already taken from the reads. */
export function roleSourceState({ role, context, inspectionError = null, skillContext = [], packet, held = null, lookupRule, remaining, notes = "", skillState = {}, singles = 0, open = true, overtime, preview = null }) {
  return cacheOrderedContext(role, { ...context, ...(inspectionError ? { inspection_error: inspectionError } : {}), ...(skillContext.length ? { skills: skillContext } : {}),
    // Laid out for prompt-cache reuse (cacheOrderedContext): retained source grows
    // by appending and stays ahead of every field that changes between turns.
    ...packet,
    ...(held ? { source_held: held } : {}), lookup_rule: lookupRule, source_lookups_remaining: Math.max(0, remaining), notes, ...skillState,
    ...(singles >= 2 && open ? { batching_nudge: batchingNudge(singles) } : {}),
    ...(remaining <= 0 && open ? { source_pressure: sourcePressure(role, remaining, overtime) } : {}), ...(preview ? { retained_preview: preview } : {}),
    ...(remaining > 0 && remaining <= EXPERIMENT_SOURCE_LIMITS.lookupNudgeRemaining ? { source_nudge: sourceNudge(role, remaining) } : {}),
    ...(!open ? { source_limit: sourceLimit(role) } : {}) });
}

/** What a lookup result carries in a session, where the state is not sent again: the same lookup fields. */
export function lookupStanding(role, { remaining, singles, overtime }) {
  const open = remaining > -overtime;
  return { source_lookups_remaining: Math.max(0, remaining),
    ...(singles >= 2 && open ? { batching_nudge: batchingNudge(singles) } : {}),
    ...(remaining <= 0 && open ? { source_pressure: sourcePressure(role, remaining, overtime) } : {}),
    ...(remaining > 0 && remaining <= EXPERIMENT_SOURCE_LIMITS.lookupNudgeRemaining ? { source_nudge: sourceNudge(role, remaining) } : {}),
    ...(!open ? { source_limit: sourceLimit(role) } : {}) };
}

const remembered = (memory, state) => {
  for (const [field, value] of Object.entries(state)) {
    if (field === "requested_source") for (const entry of value || []) memory.source.add(JSON.stringify(entry));
    else memory.fields[field] = JSON.stringify(value);
  }
};
/** A new thread's memory of what it has been sent. */
export const threadMemory = () => ({ fields: {}, source: new Set() });
/** The first message of a thread: the whole state. */
export function sessionOpening(memory, state) {
  remembered(memory, state);
  return JSON.stringify(state);
}
/**
 * A later decision on the same thread: the fields whose value the thread has not seen, source entries it
 * has not seen, and which workspace files changed since its last turn. `always` fields are sent even when
 * equal, because the thread has seen them change since (the lookup count).
 */
export function sessionUpdate(memory, state, { always = [], changed = [] } = {}) {
  const update = {}, unchanged = [];
  for (const [field, value] of Object.entries(state)) {
    if (field === "requested_source") {
      const fresh = (value || []).filter(entry => !memory.source.has(JSON.stringify(entry)));
      if (fresh.length) update.requested_source = fresh;
      continue;
    }
    if (!always.includes(field) && memory.fields[field] === JSON.stringify(value)) unchanged.push(field);
    else update[field] = value;
  }
  remembered(memory, update);
  return JSON.stringify({ ...update, ...(unchanged.length ? { unchanged } : {}), ...(changed.length ? { workspace_changed: changed } : {}) });
}
/** Source the thread received in a lookup result inside its turn: never sent again as state. */
export function rememberThreadSource(memory, entries) { if (memory) for (const entry of entries || []) memory.source.add(JSON.stringify(entry)); }
