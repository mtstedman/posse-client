import { EXPERIMENT_SKILLS_SCHEMA } from './experiment-skills.js';
import { EXPERIMENT_CANDIDATE_CHECKS_SCHEMA } from './experiment-candidate-checks.js';
import { EXPERIMENT_BUDGET_SCHEMA } from './experiment-budget.js';
import { EXPERIMENT_INIT_DEFAULTS } from './experiment-workspace.js';
import { EXPERIMENT_SETUP_SCHEMA, EXPERIMENT_PLAN_JSON_SCHEMA, EXPERIMENT_RUNNER_ROLES, EXPERIMENT_DIAGNOSTIC_ROLE, experimentPlanExample } from "./experiments.js";
import { AGENT_REASONING_EFFORTS } from "./agent.js";

import { EXPERIMENT_INTEGRATION_SCHEMA } from "./experiment-integration.js";

const object = properties => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const count = maximum => ({ type: "integer", minimum: 1, maximum });
export const EXPERIMENT_SOURCE_LIMITS = Object.freeze({ searchBytes: 8192, contextBytes: 16384, workingSetBytes: 32768, pinnedBytes: 4096, batchItems: 8, lookupTurns: 12, lookupNudgeRemaining: 3, results: 20, targets: 8, cachedFiles: 128, history: 8 });
export const EXPERIMENT_SOURCE_FALLBACKS = Object.freeze({ UNSUPPORTED: "unsupported_language", UNAVAILABLE: "parser_unavailable", FAILED: "parser_failed", NO_SYMBOL: "no_symbol_match" });
export const EXPERIMENT_IDEA_LIMITS = Object.freeze({ lookups: 4, failedPreparations: 3, proposals: 5 });
export const EXPERIMENT_IDEA_EXHAUSTED = "idea_attempts_exhausted";
// Diagnosis runs before the first idea and after every measured result. Its
// lookups are capped separately so one diagnosis stays a few calls, not a
// writer-sized source exploration.
export const EXPERIMENT_DIAGNOSIS_LIMITS = Object.freeze({ lookups: 6, findings: 12, queue: 8, graveyard: 24, history: 8, casePage: 40 });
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
export const EXPERIMENT_CANDIDATE_TOOL = { name: "test.submit_candidate", description: "Compatibility option for edits unsuitable for targeted replacements. Return only changed declared files and their hypothesis. Prefer test.submit_patch to avoid emitting unchanged source.", parameters: object({ changes: { type: "object", additionalProperties: { type: "string" } }, hypothesis }) };
export const EXPERIMENT_PATCH_TOOL = { name: "test.submit_patch", description: "Submit small exact replacements against the accepted files. Each nonempty before span must match exactly once, in order. Use an empty before string only to fill an empty declared file; this can be combined with ordinary edits. Prefer this over repeating a large file.", parameters: object({
  edits: { type: "array", minItems: 1, maxItems: 32, items: object({ path: { type: "string", minLength: 1, maxLength: 240 }, before: { type: "string", maxLength: 262144 }, after: { type: "string", maxLength: 262144 } }) }, hypothesis,
}) };
export const EXPERIMENT_DECLINE_TOOL = { name: "test.decline_candidate", description: "Decline this preparation when source evidence is insufficient or no supported improvement is available. Return a concise reason; never invent an unsafe edit to satisfy a lookup limit.", parameters: object({ reason: toolText }) };
export const EXPERIMENT_REVIEW_TOOL = { name: "test.review_candidate", description: "Review whether the proposed general change follows the approved plan and can be tested. This does not score the candidate.", parameters: object({ approved: { type: "boolean" }, reason: toolText }) };
export const EXPERIMENT_READ_TOOL = { name: "test.read", description: "Read a bounded range of a declared accepted or candidate payload file. Use when a diff is truncated or additional source context is needed.", parameters: object({
  path: { type: "string", minLength: 1, maxLength: 240 }, version: { enum: ["accepted", "candidate"] }, start_line: count(1000000), line_count: count(200),
}) };
export const EXPERIMENT_SEARCH_TOOL = { name: "test.search", description: "Find declarations or literal source anchors only in the declared snapshot. Returns file digests and line ranges for test.read and targeted test.prepare. Uses Atlas buffer parsing when available, with explicit lexical fallback. No host repository search.", parameters: {
  type: "object", additionalProperties: false, required: ["query", "version"], properties: {
    query: text(240), version: { enum: ["accepted", "candidate"] }, path: text(240),
    limit: count(EXPERIMENT_SOURCE_LIMITS.results), offset: { type: "integer", minimum: 0, maximum: 1000000 },
  },
} };
export const EXPERIMENT_LOOKUP_BATCH_TOOL = { name: "test.lookup_batch", description: "After checking prefetch, fetch up to eight independent missing source ranges or symbol searches in one turn. Snapshot-only test.read/test.search operations; no arbitrary tools or repository access. Results preserve request order and per-item errors under one byte cap. Use individual reads for truncated ranges requiring more detail.", parameters: object({
  requests: { type: "array", minItems: 1, maxItems: EXPERIMENT_SOURCE_LIMITS.batchItems, items: { oneOf: [EXPERIMENT_READ_TOOL, EXPERIMENT_SEARCH_TOOL].map(tool => object({ name: { const: tool.name }, arguments: tool.parameters })) } },
}) };
// Each role retains only its own concise facts, never an editor/reviewer transcript.
for (const tool of [EXPERIMENT_READ_TOOL, EXPERIMENT_SEARCH_TOOL, EXPERIMENT_LOOKUP_BATCH_TOOL]) {
  tool.parameters.properties.notes = { type: "string", maxLength: 1200, description: "Replace concise working notes: verified interface facts and remaining uncertainty. Notes survive source eviction within this role only." };
}
const prepareParameters = object({ instructions: toolText, targets: { type: "array", minItems: 1, maxItems: EXPERIMENT_SOURCE_LIMITS.targets, items: object({
  path: text(240), sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, start_line: count(1000000), line_count: count(200), change: text(400),
}) } });
prepareParameters.required = ["instructions"];
export const EXPERIMENT_PROPOSALS_TOOL = { name: "test.propose_batch", description: "Queue up to five ranked, independent improvement briefs against the current accepted snapshot. Each proposal requires structured targets with current file digests and exact line ranges for writer prefetch. Include an editable file; read-only dependencies may accompany it without gaining edit permission; naming locations only in prose is insufficient. Supply intent, never code or a proposed diff. Rejection advances the queue; acceptance invalidates it. Use fewer ideas when evidence or remaining iterations do not justify five.", parameters: object({
  proposals: { type: "array", minItems: 1, maxItems: EXPERIMENT_IDEA_LIMITS.proposals, items: { ...prepareParameters, required: ["instructions", "targets"] } },
}) };
// The same queue under diagnosis: entries survive an acceptance and are
// triaged on measured evidence instead of being discarded or blindly kept.
export const EXPERIMENT_DIAGNOSED_PROPOSALS_TOOL = { ...EXPERIMENT_PROPOSALS_TOOL,
  description: "Queue up to five ranked, independent improvement briefs, each tied to the diagnosis findings it addresses. Each proposal requires structured targets with current file digests and exact line ranges for writer prefetch. Include an editable file; read-only dependencies may accompany it without gaining edit permission; naming locations only in prose is insufficient. Supply intent, never code or a proposed diff. New briefs join the existing queue; after every measured result a diagnosis keeps, reorders, amends or drops queued briefs. Do not repeat or vary an idea the graveyard already disproved.",
  parameters: object({ proposals: { type: "array", minItems: 1, maxItems: EXPERIMENT_IDEA_LIMITS.proposals, items: { ...prepareParameters,
    properties: { ...prepareParameters.properties, addresses: { type: "array", minItems: 1, maxItems: 4, uniqueItems: true, items: count(EXPERIMENT_DIAGNOSIS_LIMITS.findings), description: "Ids of the diagnosis findings this brief addresses. Required once a diagnosis is present." } },
    required: ["instructions", "targets"] } } }) };
const finding = object({
  category: { ...text(300), description: "A general failure pattern. Never a case position, coordinate, resource name or answer value." },
  cases: { type: "integer", minimum: 0, maximum: 1000, description: "Studied cases showing this pattern." },
  groups: { type: "array", maxItems: 16, items: text(128), description: "Declared groups where it occurs; empty when no groups are declared." },
  evidence: { ...text(600), description: "What was measured or viewed that shows it: counts, scores, groups." },
  reachable: { enum: ["yes", "no", "unknown"], description: "Whether an edit to the declared editable files can reach this failure, judged from their source and instructions." },
});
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
export const EXPERIMENT_CASE_SCORES_TOOL = { name: "test.case_scores", description: "Page per-case scores on the cases you may study: the latest measured version beside the version it was compared with, per-field scores and declared group tags. No labels, expected answers or held-out cases. Pass case_index to the corpus inspection tools to view a case.", parameters: { ...object({
  order: { enum: ["worst", "changed", "index"] }, group: text(128), offset: { type: "integer", minimum: 0, maximum: 1000 },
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
