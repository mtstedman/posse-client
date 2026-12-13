import { readonlySet } from "./readonly-collections.js";
// Job-domain catalogue.
//
// Job types, statuses, model tiers, reasoning efforts, assessor verdicts/
// confidence, lease lifecycle statuses, and the named subsets that govern
// scheduling and locking. Schema CHECK constraints, runtime status guards,
// and worker routing all consume these — keep the array as the canonical
// source and derive SQL / Set forms from it so they cannot drift.

const sqlList = (values) => values.map((v) => `'${v}'`).join(", ");

export const JOB_TYPES = Object.freeze([
  "research",
  "plan",
  "delegate",
  "dev",
  "assess",
  "fix",
  "summarize",
  "human_input",
  "artificer",
  "promote",
  "preflight",
  "atlas_warm",
  "waiting_lane_prepare",
]);
export const JOB_TYPE_LIST_SQL = sqlList(JOB_TYPES);

// Typed human-input subtypes. These are coordination gates, not assessor
// reviews, even when older persisted jobs used the same value in review_type.
export const ONESHOT_SCOPE_SELECTION_SUBTYPE = "one_shot_file_scope";

export const JOB_STATUSES = Object.freeze([
  "queued",
  "leased",
  "running",
  "awaiting_assessment",
  "blocked",
  "waiting_on_human",
  "waiting_on_review",
  "succeeded",
  "failed",
  "dead_letter",
  "canceled",
]);
export const JOB_STATUS_LIST_SQL = sqlList(JOB_STATUSES);

export const JOB_MODEL_TIERS = Object.freeze(["cheap", "standard", "strong"]);
export const JOB_MODEL_TIER_LIST_SQL = sqlList(JOB_MODEL_TIERS);

export const JOB_REASONING_EFFORTS = Object.freeze(["low", "medium", "high"]);
export const JOB_REASONING_EFFORT_LIST_SQL = sqlList(JOB_REASONING_EFFORTS);

// Planner-emitted job fields may use crossed tier/effort names or common
// provider nicknames. Compilation resolves these before checking the enums.
export const PLANNER_MODEL_TIER_ALIASES = Object.freeze({
  low: "cheap", medium: "standard", high: "strong", max: "strong", premium: "strong",
  haiku: "cheap", sonnet: "standard", opus: "strong",
  "1": "cheap", "2": "standard", "3": "strong",
  mid: "standard", lo: "cheap", hi: "strong",
});
export const PLANNER_REASONING_EFFORT_ALIASES = Object.freeze({
  cheap: "low", standard: "medium", strong: "high",
  mid: "medium", lo: "low", hi: "high",
});

// Worker types persisted on job_attempts.worker_type. These are execution
// identities, not provider-selectable roles: deterministic/system paths and
// human gates are intentionally present here but absent from PROVIDER_ROLE_NAMES.
// "delegator" is retired as a role but stays for rows written before it was.
export const JOB_ATTEMPT_WORKER_TYPES = Object.freeze([
  "researcher",
  "planner",
  "delegator",
  "dev",
  "assessor",
  "system",
  "human",
  "artificer",
  "preflight",
]);
export const JOB_ATTEMPT_WORKER_TYPE_LIST_SQL = sqlList(JOB_ATTEMPT_WORKER_TYPES);

export const JOB_ASSESSOR_VERDICTS = Object.freeze([
  "pass",
  "fail",
  "blocked",
  "needs_replan",
  "needs_review",
  "not_assessed",
]);
export const JOB_ASSESSOR_VERDICT_LIST_SQL = sqlList(JOB_ASSESSOR_VERDICTS);
// The database sentinel records an unassessed job; a model may return only
// the actionable verdicts.
export const JOB_ASSESSOR_MODEL_VERDICTS = Object.freeze(
  JOB_ASSESSOR_VERDICTS.filter((verdict) => verdict !== "not_assessed"),
);

export const ASSESSMENT_LIFECYCLE = Object.freeze({
  NOT_STARTED: "not_started",
  IMPLEMENTATION_COMPLETE: "implementation_complete",
  PENDING: "assessment_pending",
  PASSED: "assessment_passed",
  FAILED: "assessment_failed",
  NEEDS_HUMAN: "assessment_needs_human",
  UNAVAILABLE: "assessment_unavailable",
  WAIVED: "assessment_waived",
});
export const ASSESSMENT_LIFECYCLE_STATES = Object.freeze(Object.values(ASSESSMENT_LIFECYCLE));
// The implementation finished and committed; only its assessment failed (or
// could not complete). An operator pass of such a job is a review decision,
// not a claim that unexecuted work succeeded.
export const ASSESSMENT_ONLY_FAILURE_STATES = Object.freeze([
  ASSESSMENT_LIFECYCLE.FAILED,
  ASSESSMENT_LIFECYCLE.NEEDS_HUMAN,
  ASSESSMENT_LIFECYCLE.UNAVAILABLE,
]);
export const ASSESSMENT_LIFECYCLE_STATE_LIST_SQL = sqlList(ASSESSMENT_LIFECYCLE_STATES);

export const JOB_ASSESSOR_CONFIDENCE = Object.freeze(["low", "medium", "high"]);
export const JOB_ASSESSOR_CONFIDENCE_LIST_SQL = sqlList(JOB_ASSESSOR_CONFIDENCE);

// ── Lifecycle subsets used by scheduler / queue / worker ─────────────────────

export const LEASE_HOLDING_STATUSES = Object.freeze([
  "leased",
  "running",
  "awaiting_assessment",
  "waiting_on_human",
  "waiting_on_review",
]);
export const LEASE_HOLDING_STATUSES_SQL = sqlList(LEASE_HOLDING_STATUSES);

export const LOCK_HOLDING_JOB_STATUSES = Object.freeze([
  ...LEASE_HOLDING_STATUSES,
  "blocked",
]);
export const LOCK_HOLDING_JOB_STATUSES_SQL = sqlList(LOCK_HOLDING_JOB_STATUSES);

export const ACTIVE_LEASE_STATUSES = Object.freeze([
  "leased",
  "running",
  "awaiting_assessment",
]);
export const ACTIVE_LEASE_STATUSES_SQL = sqlList(ACTIVE_LEASE_STATUSES);

// The attempt is executing: leased to a worker or running. Unlike
// ACTIVE_LEASE_STATUSES it leaves out awaiting_assessment, after which the
// job no longer writes.
export const EXECUTING_JOB_STATUSES = Object.freeze(["leased", "running"]);
export const EXECUTING_JOB_STATUSES_SQL = sqlList(EXECUTING_JOB_STATUSES);

// Human-input gate jobs execute directly and park while waiting for an answer.
// Assessment statuses belong to the implementation being reviewed, not its
// human-input gate. A running gate is visible while its owner resolves it.
export const OPEN_HUMAN_GATE_JOB_STATUSES = Object.freeze([
  "queued", "waiting_on_human", "waiting_on_review",
]);
export const OPEN_HUMAN_GATE_JOB_STATUSES_SQL = sqlList(OPEN_HUMAN_GATE_JOB_STATUSES);
export const PENDING_HUMAN_GATE_JOB_STATUSES = Object.freeze(["running"]);
// A question or approval gate still waiting for its answer: not started yet,
// or parked on the operator. Unlike OPEN_HUMAN_GATE_JOB_STATUSES it leaves out
// waiting_on_review, where only review gates park.
export const AWAITING_ANSWER_GATE_JOB_STATUSES = Object.freeze(["queued", "waiting_on_human"]);
export const AWAITING_ANSWER_GATE_JOB_STATUSES_SQL = sqlList(AWAITING_ANSWER_GATE_JOB_STATUSES);
export const CURRENT_HUMAN_GATE_JOB_STATUSES = Object.freeze([
  ...OPEN_HUMAN_GATE_JOB_STATUSES,
  ...PENDING_HUMAN_GATE_JOB_STATUSES,
]);
export const CURRENT_HUMAN_GATE_JOB_STATUSES_SQL = sqlList(CURRENT_HUMAN_GATE_JOB_STATUSES);

export const PROVIDER_QUEUE_JOB_STATUSES = Object.freeze([
  "queued",
  "leased",
  "running",
]);
export const PROVIDER_QUEUE_JOB_STATUSES_SQL = sqlList(PROVIDER_QUEUE_JOB_STATUSES);

export const STALE_CANCELABLE_JOB_STATUSES = Object.freeze([
  "queued",
  "blocked",
  "waiting_on_human",
  "waiting_on_review",
]);
export const STALE_CANCELABLE_JOB_STATUSES_SQL = sqlList(STALE_CANCELABLE_JOB_STATUSES);

export const PARKED_JOB_STATUSES = Object.freeze([
  "blocked",
  "waiting_on_human",
  "waiting_on_review",
]);
export const PARKED_JOB_STATUSES_SQL = sqlList(PARKED_JOB_STATUSES);

// An implementation may be settled by its human review while still in
// assessment or after it has parked on the operator.
export const REVIEW_SETTLEMENT_ORIGINAL_JOB_STATUSES = readonlySet([
  "waiting_on_human",
  "waiting_on_review",
  "blocked",
  "awaiting_assessment",
]);

export const TERMINAL_JOB_STATUSES = Object.freeze([
  "succeeded",
  "failed",
  "dead_letter",
  "canceled",
]);
export const TERMINAL_JOB_STATUSES_SQL = sqlList(TERMINAL_JOB_STATUSES);

export const FAILED_JOB_STATUSES = Object.freeze([
  "failed",
  "dead_letter",
]);
export const FAILED_JOB_STATUSES_SQL = sqlList(FAILED_JOB_STATUSES);

export const COMPLETED_OUTCOME_JOB_STATUSES = Object.freeze([
  "succeeded",
  ...FAILED_JOB_STATUSES,
]);
export const COMPLETED_OUTCOME_JOB_STATUSES_SQL = sqlList(COMPLETED_OUTCOME_JOB_STATUSES);

// `succeeded` does not signal a stalled dependency chain, so deadlock
// detection only considers the failure subset.
export const DEADLOCK_TERMINAL_STATUSES = Object.freeze(
  TERMINAL_JOB_STATUSES.filter((status) => status !== "succeeded"),
);
export const DEADLOCK_TERMINAL_STATUSES_SQL = sqlList(DEADLOCK_TERMINAL_STATUSES);

// ── Job-type sets that drive scheduling, locking, and assessment routing ─────
//
// Cache-only and repository-preparation jobs are deterministic and not
// assessable. They are intentionally absent from the broad mutation sets
// below; repository preparation receives its narrower locks separately.

export const MUTATING_JOB_TYPES = readonlySet(["dev", "fix", "artificer", "promote"]);

// What asked for a loopback replan. The replan planner's framing depends on
// it: an operator replan after a blocked job carries no assessor findings.
export const REPLAN_TRIGGERS = Object.freeze({
  ASSESSOR: "assessor",
  OPERATOR_BLOCKED_RECOVERY: "operator_blocked_recovery",
  OPERATOR_REVIEW: "operator_review",
  FIX_CHAIN_EXHAUSTED: "fix_chain_exhausted",
  BLOCKED_RECOVERY_RETRY_FAILED: "blocked_recovery_retry_failed",
});
export const ASSESSABLE_JOB_TYPES = readonlySet(["dev", "fix", "artificer"]);
export const QUEUE_LOCKING_JOB_TYPES = readonlySet(["dev", "fix", "promote"]);

// Job types whose work is local/deterministic and never goes through a
// provider call (no Claude/OpenAI/Codex/etc.). Used by the worker to skip
// agent dispatch for these and run them in-process.
export const NON_PROVIDER_JOB_TYPES = readonlySet([
  "human_input",
  "promote",
  "atlas_warm",
  "waiting_lane_prepare",
  // Legacy rows only; closed deterministically (see JOB_TYPE_ROLE_REGISTRY).
  "delegate",
]);

// Job types the developer role runs: an implementation task and its fix
// rounds (JOB_TYPE_ROLE_REGISTRY worker "dev"). Code-change gates (worktree
// merge, test receipts, final review, scope requests) key on this set.
export const DEV_ROLE_JOB_TYPES = readonlySet(["dev", "fix"]);

// Job types that emit a declared output contract enforced by the worker
// (allowed/forbidden file lists, scope checks). Other mutating types still
// run but don't carry an explicit contract.
export const DECLARED_OUTPUT_CONTRACT_JOB_TYPES = readonlySet(["dev", "fix"]);

// Job types that count as "substantive work" when deciding whether an
// iterative work item has produced progress since the last loopback anchor.
// Excludes scheduling/coordination types like research/plan/assess.
export const ITERATIVE_SUBSTANTIVE_JOB_TYPES = readonlySet([
  "dev", "fix", "artificer", "human_input",
]);

// Job types canceled when a replan supersedes the current plan. These are
// downstream task types that would otherwise execute against the now-stale
// plan; preflight/research/plan are excluded because they bootstrap the
// replan itself.
export const REPLAN_CANCELABLE_JOB_TYPES = readonlySet([
  "dev", "fix", "artificer", "promote", "summarize",
]);

// Job types the planner may emit directly. Excludes coordination types
// (research, plan, delegate, assess) which the runtime spawns implicitly,
// and atlas_warm which is scheduled separately.
export const PLANNER_ALLOWED_JOB_TYPES = readonlySet([
  "dev", "artificer", "human_input", "promote",
]);

// Job types that represent role-driven planning work (researcher/planner/
// preflight). Treated specially by dead-letter recovery so that a failed
// scheduling job doesn't recur in a tight retry loop.
export const ROLE_DRIVEN_JOB_TYPES = readonlySet(["research", "plan", "preflight"]);

// Runnable-selection fairness. Plan jobs order with dev work by created_at, so
// a queue of older plans took every freed agent slot while a ready dev job
// waited (live 2026-10-01: 12.5 min). Once plan jobs hold all but the reserved
// slots (scheduler_implementation_reserved_slots), the scheduler offers the
// remaining slots to ready implementation work first; plans still take them
// when no implementation job can start.
export const SLOT_CAPPED_PLANNING_JOB_TYPES = readonlySet(["plan"]);
export const RESERVED_SLOT_IMPLEMENTATION_JOB_TYPES = Object.freeze(["dev", "fix", "artificer", "promote"]);

// Job types that require an isolated git worktree (subset of
// MUTATING_JOB_TYPES — artificer writes only to artifact dirs and does not
// need the worktree).
export const WORKTREE_JOB_TYPES = readonlySet(["dev", "fix", "promote"]);

// Background maintenance work, NOT agent work. These run on a separate scheduler
// budget so they never consume one of the N agent compute slots, and they are
// kept out of the agent pipeline/fleet/lock views. Both current types are
// deterministic, non-provider, fail-silent accelerators.
export const BACKGROUND_JOB_TYPES = readonlySet(["atlas_warm", "waiting_lane_prepare"]);

// Optional accelerators never participate in WI completion, hard-dependency
// deadlock propagation, reviewability, or assessment. Keep this canonical so
// queue paths do not grow independent literal exclusions.
export const NON_COMPLETION_BLOCKING_JOB_TYPES = readonlySet([
  "atlas_warm",
  "waiting_lane_prepare",
]);

// Repository-structural jobs need worktree-admin/root locking without being
// classified as source-mutating or assessable agent work.
export const REPOSITORY_PREPARATION_JOB_TYPES = readonlySet(["waiting_lane_prepare"]);

// Canonical lookup for the optional-accelerator contract above. Review,
// display, and assessment surfaces derive visibility from this predicate
// instead of keeping their own partial job-type allowlists, so every current
// and future member of NON_COMPLETION_BLOCKING_JOB_TYPES is honoured at once.
export function jobTypeIsNonCompletionBlocking(jobType) {
  return NON_COMPLETION_BLOCKING_JOB_TYPES.has(jobType);
}

// Agent-tool allowances a job spends across all of its attempts. The counters
// live under this private payload key, so a retried attempt (a new agent call)
// or a respawned tool gateway continues the job's spend.
export const JOB_TOOL_USAGE_PAYLOAD_KEY = "_tool_usage";
export const JOB_TOOL_USAGE_COUNTERS = Object.freeze({
  VIDEO_GENERATION_CALLS: "generate_video_calls",
  IMAGE_GENERATION_CALLS: "generate_image_calls",
  DOWNLOAD_BYTES: "download_file_bytes",
});
