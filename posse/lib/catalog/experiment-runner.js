import { EXPERIMENT_SKILLS_SCHEMA } from './experiment-skills.js';
import { EXPERIMENT_CANDIDATE_CHECKS_SCHEMA } from './experiment-candidate-checks.js';
import { EXPERIMENT_BUDGET_SCHEMA } from './experiment-budget.js';
import { EXPERIMENT_INIT_DEFAULTS } from './experiment-workspace.js';
import { EXPERIMENT_DIRECT_EDIT_LIMITS, EXPERIMENT_SANDBOX_LIMITS, EXPERIMENT_SETUP_SCHEMA, EXPERIMENT_PLAN_JSON_SCHEMA, EXPERIMENT_SWEEP_LIMITS, EXPERIMENT_RUNNER_ROLES, EXPERIMENT_DIAGNOSTIC_ROLE, experimentPlanExample } from "./experiments.js";
import { AGENT_REASONING_EFFORTS } from "./agent.js";

import { EXPERIMENT_INTEGRATION_SCHEMA } from "./experiment-integration.js";

const object = properties => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const count = maximum => ({ type: "integer", minimum: 1, maximum });
export const EXPERIMENT_SOURCE_LIMITS = Object.freeze({ searchBytes: 16384, contextBytes: 49152, workingSetBytes: 131072, pinnedBytes: 12288, preloadBytes: 32768, batchItems: 8, lookupTurns: 12, lookupNudgeRemaining: 3, results: 20, targets: 8, cachedFiles: 128, history: 8 });
// The numbers in the runner's tools that are sizes (lines to read, results to list): a call over their
// bounds is fitted to them (fitToolArguments). Every other number refers to something and is never moved.
export const EXPERIMENT_SOFT_AMOUNTS = Object.freeze(["line_count", "limit"]);
export const EXPERIMENT_SOURCE_FALLBACKS = Object.freeze({ UNSUPPORTED: "unsupported_language", UNAVAILABLE: "parser_unavailable", FAILED: "parser_failed", NO_SYMBOL: "no_symbol_match" });
// failedPreparations in a row bring pressure on the idea role, not the end of
// the run; failedRounds such rounds in a row end it.
export const EXPERIMENT_IDEA_LIMITS = Object.freeze({ lookups: 4, failedPreparations: 3, failedRounds: 2, proposals: 5 });
// A limit reached while a candidate is being prepared or measured lets that
// candidate finish: up to factor times each usage limit, and graceSeconds
// past the deadline beyond the plan's own build and measurement time.
// One model call may take this long before it is abandoned like a declined request; calls slower than
// `slowSeconds` are listed in the runner status.
export const EXPERIMENT_CALL_LIMITS = Object.freeze({ seconds: 1200, slowSeconds: 240, kept: 8 });
export const EXPERIMENT_NO_EFFECT_KEPT = 6;
export const EXPERIMENT_BUDGET_GRACE = Object.freeze({ factor: 1.25, graceSeconds: 600 });
// Lookups past a role's allowance stay possible under pressure for this share
// of the allowance before the lookup tools are withdrawn.
export const EXPERIMENT_LOOKUP_OVERTIME = 0.5;
// The rule for a role turn that runs as an agent session and reads source with its granted file tools.
export const EXPERIMENT_SESSION_LOOKUP_RULE = "Read and search source with your file tools, inside this turn: they cost no lookup turn. Ask for independent reads and searches together rather than one at a time, and read a whole file or a wide range rather than many small ranges. Nothing your file tools return is carried into a later turn, so read what you need and give your final answer in this same turn whenever you can. The caller-executed lookups listed here (case scores, relics, images) each still send this whole context again: batch them in ONE test.lookup_batch.";
export const EXPERIMENT_LOOKUP_RULE = "Each lookup turn sends this whole context again and uses one of your turns. Decide everything you still need first, then ask for all of it in ONE test.lookup_batch (several reads and searches together). A single test.read or test.search is right only when exactly one thing is missing. Never ask for lines listed in source_held.";
export const EXPERIMENT_IDEA_EXHAUSTED = "idea_attempts_exhausted";
// Diagnosis runs before the first idea and after every measured result. Its
// lookups are capped separately so one diagnosis stays a few calls, not a
// writer-sized source exploration.
// views: how many of the worst cases a diagnosis is shown, as pictures, before it reasons. No more than one
// request can carry (AGENT_INPUT_IMAGES.maxCount).
export const EXPERIMENT_DIAGNOSIS_LIMITS = Object.freeze({ lookups: 6, findings: 12, queue: 8, graveyard: 24, history: 8, casePage: 40, views: 4 });
export const EXPERIMENT_SCOPE_UNREACHABLE = "scope_unreachable";
// The experiment repository cannot be initialized to hold the prompt log.
export const EXPERIMENT_PROMPT_LOG_UNAVAILABLE = "prompt_log_unavailable";
// One candidate is drafted ahead while another is measured, never more. A
// rebase compares at most this many line pairs before calling it a conflict.
export const EXPERIMENT_BUILD_AHEAD_LIMITS = Object.freeze({ mergeCells: 4000000, previousChangeBytes: 6000 });
const modelSetting = object({ model: text(128), reasoning_effort: { enum: AGENT_REASONING_EFFORTS } });
export const experimentSetupSchema = object({
  schema: { const: EXPERIMENT_SETUP_SCHEMA }, prompt: text(16000), guidelines: text(8000),
  plan: EXPERIMENT_PLAN_JSON_SCHEMA,
  files: { type: "object", maxProperties: 128, additionalProperties: { type: "string", maxLength: 262144 } },
  models: object(Object.fromEntries(EXPERIMENT_RUNNER_ROLES.map(role => [role, modelSetting]))),
  budget: EXPERIMENT_BUDGET_SCHEMA,
});
// Optional so setups approved before diagnosis existed keep their exact loop.
experimentSetupSchema.properties.models.properties[EXPERIMENT_DIAGNOSTIC_ROLE] = { ...modelSetting, description: "Optional. When present, the runner works out where the score is lost before the first idea and after every measured result, ties ideas to those findings, and keeps, amends or drops queued ideas on measured evidence." };

experimentSetupSchema.properties.skills = EXPERIMENT_SKILLS_SCHEMA;
experimentSetupSchema.properties.candidate_checks = EXPERIMENT_CANDIDATE_CHECKS_SCHEMA;
experimentSetupSchema.properties.integration = EXPERIMENT_INTEGRATION_SCHEMA;

export function experimentSetupContract() {
  const plan = experimentPlanExample();
  plan.acceptance = { mode: "automatic", primary_metric: "quality", min_improvement: 0 };
  return { schema: experimentSetupSchema, example: { schema: EXPERIMENT_SETUP_SCHEMA,
    prompt: "Improve the algorithm against the declared metrics and return the best accepted version and a concise report.",
    guidelines: "Keep the public interface stable. Use general improvements. Never infer or special-case hidden evaluation answers.",
    plan, files: { "work/candidate.py": "# Supply the starting implementation before approval.\n" },
    models: structuredClone(EXPERIMENT_INIT_DEFAULTS.models),
    budget: { ...EXPERIMENT_INIT_DEFAULTS.budget } },
    integration_example: { strategy: "direct", repo_path: "/absolute/path/repo", worktree_path: "/absolute/path/task-worktree", branch: "experiment/algorithm",
      trunk_branch: "main", base_commit: "0".repeat(40), commit_message: "Apply accepted algorithm experiment",
      mapping: [{ source: "work/candidate.py", target: "src/candidate.py" }], files: [{ path: "src/candidate.py", mode: "modify" }], prepare: [],
      checks: [{ program: "python", args: ["-m", "unittest", "discover"], cwd: ".", timeout_seconds: 120 }],
      budget: { model_calls: 0, tokens: 0, spend_usd: 0, wall_seconds: 600 } },
    note: "Recommended defaults are editable. Approval launches one runner agent; it owns writing, assessment, sandbox runs and iteration. Placeholder evaluation references and initial files must be replaced. Budget checks stop new model calls; the final in-flight call can exceed the token/spend threshold." };
}

const toolText = { type: "string", minLength: 1, maxLength: 4000 };
const hypothesis = { ...toolText, description: "Lead with one concise sentence naming the concrete change and expected effect. Omit workflow recaps and claimed check results." };
const optional = (schema, ...names) => ({ ...schema, required: schema.required.filter(name => !names.includes(name)) });
const sweepLabel = { type: "string", minLength: 1, maxLength: EXPERIMENT_SWEEP_LIMITS.labelChars, description: "The value this variant uses, as given in sweep.values." };
const sweepVariants = "Only when the context carries sweep: the same edit once per further value in sweep.values, each complete against the same source as the main edit and differing from it only in that value. The main edit uses the first value.";
export const EXPERIMENT_CANDIDATE_TOOL = { name: "test.submit_candidate", description: "Compatibility option for edits unsuitable for targeted replacements. Return only changed declared files and their hypothesis. Prefer test.submit_patch to avoid emitting unchanged source.", parameters: optional(object({ changes: { type: "object", additionalProperties: { type: "string" } }, hypothesis,
  variants: { type: "array", maxItems: EXPERIMENT_SWEEP_LIMITS.values - 1, description: sweepVariants, items: object({ label: sweepLabel, changes: { type: "object", additionalProperties: { type: "string" } } }) } }), "variants") };
const patchEdits = { type: "array", minItems: 1, maxItems: 32, items: object({ path: { type: "string", minLength: 1, maxLength: 240 }, before: { type: "string", maxLength: 262144 }, after: { type: "string", maxLength: 262144 } }) };
export const EXPERIMENT_PATCH_TOOL = { name: "test.submit_patch", description: "Submit small exact replacements against the accepted files. Each nonempty before span must match exactly once, in order. Use an empty before string only to fill an empty declared file; this can be combined with ordinary edits. Prefer this over repeating a large file.", parameters: optional(object({
  edits: patchEdits, hypothesis,
  variants: { type: "array", maxItems: EXPERIMENT_SWEEP_LIMITS.values - 1, description: sweepVariants, items: object({ label: sweepLabel, edits: patchEdits }) },
}), "variants") };
export const EXPERIMENT_DECLINE_TOOL = { name: "test.decline_candidate", description: "Decline this preparation when source evidence is insufficient or no supported improvement is available. Return a concise reason; never invent an unsafe edit to satisfy a lookup limit.", parameters: optional(object({ reason: toolText, missing_operation: { ...text(240), description: "Only when required evidence could not be opened: name the missing tool or failed view. Omit when you inspected the evidence and it does not support a change." } }), "missing_operation") };
export const EXPERIMENT_REVIEW_TOOL = { name: "test.review_candidate", description: "Review whether the proposed general change follows the approved plan and can be tested. This does not score the candidate.", parameters: object({ approved: { type: "boolean" }, reason: toolText }) };
export const EXPERIMENT_READ_TOOL = { name: "test.read", description: "Read a bounded range of a declared accepted or candidate payload file. One range only: when two or more ranges or searches are needed, use test.lookup_batch instead, in one turn.", parameters: object({
  path: { type: "string", minLength: 1, maxLength: 240 }, version: { enum: ["accepted", "candidate"] }, start_line: count(1000000), line_count: count(200),
}) };
export const EXPERIMENT_SEARCH_TOOL = { name: "test.search", description: "Find declarations or literal source anchors only in the declared snapshot. Returns file digests and line ranges for test.read and targeted test.prepare. Uses Atlas buffer parsing when available, with explicit lexical fallback. No host repository search.", parameters: {
  type: "object", additionalProperties: false, required: ["query", "version"], properties: {
    query: text(240), version: { enum: ["accepted", "candidate"] }, path: text(240),
    limit: count(EXPERIMENT_SOURCE_LIMITS.results), offset: { type: "integer", minimum: 0, maximum: 1000000 },
  },
} };
export const EXPERIMENT_LOOKUP_BATCH_TOOL = { name: "test.lookup_batch", description: "The default way to look anything up: after checking what you already hold, fetch every missing source range and symbol search (up to eight) in one turn instead of one per turn. Snapshot-only test.read/test.search operations; no arbitrary tools or repository access. Results preserve request order and per-item errors under one byte cap. Use individual reads for truncated ranges requiring more detail.", parameters: object({
  requests: { type: "array", minItems: 1, maxItems: EXPERIMENT_SOURCE_LIMITS.batchItems, items: { oneOf: [EXPERIMENT_READ_TOOL, EXPERIMENT_SEARCH_TOOL].map(tool => object({ name: { const: tool.name }, arguments: tool.parameters })) } },
}) };
// A role with further read-only lookups (case scores, case lists, relic
// listings) may batch those with its source reads. Image results stay single.
export function experimentLookupBatchTool(tools = [], { source = true } = {}) {
  if (!tools.length) return EXPERIMENT_LOOKUP_BATCH_TOOL;
  // A role that reads source with its own file tools batches only its other lookups.
  const items = [...(source ? [EXPERIMENT_READ_TOOL, EXPERIMENT_SEARCH_TOOL] : []), ...tools].map(tool => object({ name: { const: tool.name }, arguments: tool.parameters }));
  return { ...EXPERIMENT_LOOKUP_BATCH_TOOL,
    description: `After checking what you already hold, fetch up to eight independent lookups in one turn: ${[...(source ? ["test.read", "test.search"] : []), ...tools.map(tool => tool.name)].join(", ")}. Batch whenever more than one lookup is needed; each batch costs one lookup turn. Results preserve request order and per-item errors under one byte cap. Image views cannot be batched.`,
    parameters: { ...EXPERIMENT_LOOKUP_BATCH_TOOL.parameters, properties: { ...EXPERIMENT_LOOKUP_BATCH_TOOL.parameters.properties, requests: { type: "array", minItems: 1, maxItems: EXPERIMENT_SOURCE_LIMITS.batchItems, items: { oneOf: items } } } } };
}
// Each role retains only its own concise facts, never an editor/reviewer transcript.
for (const tool of [EXPERIMENT_READ_TOOL, EXPERIMENT_SEARCH_TOOL, EXPERIMENT_LOOKUP_BATCH_TOOL]) {
  tool.parameters.properties.notes = { type: "string", maxLength: 1200, description: "Replace concise working notes: verified interface facts and remaining uncertainty. Notes survive source eviction within this role only." };
}
const prepareParameters = object({ instructions: toolText, targets: { type: "array", minItems: 1, maxItems: EXPERIMENT_SOURCE_LIMITS.targets, items: object({
  path: text(240), sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, start_line: count(1000000), line_count: count(200), change: text(400),
}) } });
prepareParameters.properties.sweep_values = { type: "array", minItems: 2, maxItems: EXPERIMENT_SWEEP_LIMITS.values, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: EXPERIMENT_SWEEP_LIMITS.labelChars },
  description: "Only where the context offers sweeps: values of the one setting this idea changes, most promising first. Each is measured as its own candidate for the cost of one iteration." };
prepareParameters.properties.set = { type: "array", minItems: 1, maxItems: EXPERIMENT_DIRECT_EDIT_LIMITS.keys, items: object({ path: text(240), key: text(EXPERIMENT_DIRECT_EDIT_LIMITS.keyChars), value: { type: "string", minLength: 1, maxLength: EXPERIMENT_DIRECT_EDIT_LIMITS.valueChars } }, ["path", "key", "value"]),
  description: "Only where the context offers direct edits: the complete change, as new values for top-level keys of an editable JSON file. value is JSON text (0.6, false, \"name\"). The harness applies it exactly and no writer is called, so give it whenever the idea is only a change of settings. With sweep_values, name one key; the sweep values are its values." };
prepareParameters.required = ["instructions"];
export const EXPERIMENT_PROPOSALS_TOOL = { name: "test.propose_batch", description: "Queue up to five ranked, independent improvement briefs against the current accepted snapshot. Each proposal requires structured targets with current file digests and exact line ranges for writer prefetch. Include an editable file; read-only dependencies may accompany it without gaining edit permission; naming locations only in prose is insufficient. Supply intent, never code or a proposed diff. A brief names the change to make and rests on evidence you have already gathered: the writer edits code and does not investigate, so a brief that asks for an audit, a comparison of views or further diagnosis is not a brief. Rejection advances the queue; acceptance invalidates it. Use fewer ideas when evidence or remaining iterations do not justify five.", parameters: object({
  proposals: { type: "array", minItems: 1, maxItems: EXPERIMENT_IDEA_LIMITS.proposals, items: { ...prepareParameters, required: ["instructions", "targets"] } },
}) };
// The same queue under diagnosis: entries survive an acceptance and are
// triaged on measured evidence instead of being discarded or blindly kept.
export const EXPERIMENT_DIAGNOSED_PROPOSALS_TOOL = { ...EXPERIMENT_PROPOSALS_TOOL,
  description: "Queue up to five ranked, independent improvement briefs, each tied to the diagnosis findings it addresses. Each proposal requires structured targets with current file digests and exact line ranges for writer prefetch. Include an editable file; read-only dependencies may accompany it without gaining edit permission; naming locations only in prose is insufficient. Supply intent, never code or a proposed diff. A brief names the change to make and rests on evidence you have already gathered: the writer edits code and does not investigate, so a brief that asks for an audit, a comparison of views or further diagnosis is not a brief. New briefs join the existing queue; after every measured result a diagnosis keeps, reorders, amends or drops queued briefs. Do not repeat or vary an idea the graveyard already disproved. When ideas are already queued and you have nothing new that differs from them, submit an empty list: the queue then continues unchanged.",
  parameters: object({ proposals: { type: "array", minItems: 0, maxItems: EXPERIMENT_IDEA_LIMITS.proposals, items: { ...prepareParameters,
    properties: { ...prepareParameters.properties, addresses: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: count(EXPERIMENT_DIAGNOSIS_LIMITS.findings), description: "Ids of the diagnosis findings this brief addresses. Required once a diagnosis is present." } },
    required: ["instructions", "targets"] } } }) };
const finding = object({
  category: { ...text(300), description: "A general failure pattern. Never a case position, coordinate, resource name or answer value." },
  cases: { type: "integer", minimum: 0, maximum: EXPERIMENT_SANDBOX_LIMITS.cases, description: "Studied cases showing this pattern." },
  groups: { type: "array", maxItems: 16, items: text(128), description: "Declared groups where it occurs; empty when no groups are declared." },
  evidence: { ...text(600), description: "What was measured or viewed that shows it: counts, scores, groups." },
  reachable: { enum: ["yes", "no", "unknown"], description: "Can editing the declared editable files fix this failure? yes: an edit there can change the behaviour that causes it. no: the cause lies outside them, such as fixed input data, read-only code or information the program never receives. unknown: the source and evidence do not settle it." },
});
finding.properties.view_id = { ...count(100), description: "For a visual finding, cite the evidence view ID you actually inspected. Omit for findings supported solely by scores or source." };
const triage = { ...object({ id: count(1000000), action: { enum: ["keep", "amend", "drop"] }, reason: text(400),
  evidence_iteration: { ...count(1000), description: "Required for drop: the measured iteration whose result disproves this idea." },
  instructions: { ...toolText, description: "Required for amend: the replacement brief." } }), required: ["id", "action", "reason"] };
export const EXPERIMENT_DIAGNOSIS_TOOL = { name: "test.diagnosis", description: "Submit the diagnosis: where the score is lost, as general failure categories with case counts and evidence, whether the editable files can reach each, what the latest measured candidate changed and why, and the triage of every queued idea.", parameters: { ...object({
  findings: { type: "array", minItems: 1, maxItems: EXPERIMENT_DIAGNOSIS_LIMITS.findings, items: finding },
  delta: { type: "string", minLength: 1, maxLength: 1500, description: "After a measured candidate: which cases improved and which regressed, and why. Omit after the baseline." },
  triage: { type: "array", maxItems: EXPERIMENT_DIAGNOSIS_LIMITS.queue, items: triage },
  order: { type: "array", maxItems: EXPERIMENT_DIAGNOSIS_LIMITS.queue, uniqueItems: true, items: count(1000000), description: "Kept queue ids, best first." },
  needs_ideas: { type: "boolean", description: "True when the queue is empty or a finding has no queued idea addressing it." },
}), required: ["findings", "needs_ideas"] } };
export const EXPERIMENT_CASE_SCORES_TOOL = { name: "test.case_scores", description: "Page per-case scores on the cases you may study: the latest measured version beside the version it was compared with, per-field scores and declared group tags. Every page also carries summary: per declared group, how many studied cases score zero, partly or fully, how many improved or regressed against the compared version and, where the scorer counts returned items, how many of the cases below a full score returned nothing. returned is the number of items the candidate itself returned per set or object field. No labels, expected answers, expected counts or held-out cases. Pass case_index to the corpus inspection tools to view a case.", parameters: { ...object({
  order: { enum: ["worst", "changed", "index"] }, group: text(128), offset: { type: "integer", minimum: 0, maximum: EXPERIMENT_SANDBOX_LIMITS.cases },
}), required: ["order"] } };
export const EXPERIMENT_RUNNER_TOOLS = [
  { name: "test.prepare", description: "Dispatch the writer and independent assessor, then stage the reviewed candidate. Prefer a concise edit brief with optional targets from test.search/read: current file digest, line range, and intended change. Targets must include an editable file and may include read-only dependencies for prefetch; they never expand edit permission. Consumes one iteration only after review passes.", parameters: prepareParameters },
  { name: "test.run", description: "Execute the baseline or staged candidate and wait for the owner-scored result. The harness publishes live progress without model calls.", parameters: object({}) },
  { name: "test.files", description: "List accepted payload file paths, modes, sizes, and digests. Use test.read for specific source ranges.", parameters: object({}) },
  EXPERIMENT_READ_TOOL,
  EXPERIMENT_SEARCH_TOOL,
  EXPERIMENT_LOOKUP_BATCH_TOOL,
  { name: "test.proctor", description: "Ask the configured inexpensive proctor to inspect compact findings. It cannot change files, metrics, acceptance or goals.", parameters: object({ question: toolText }) },
];
