// Planning-domain catalogue.

// A plan anchor records content hashes for at most this many scoped files,
// and the drift check before a dev or fix prompt compares at most as many.
export const PLAN_ANCHOR_MAX_FILES = 100;

// Bound on each read-only Git probe that snapshots or checks a plan anchor.
export const PLAN_ANCHOR_GIT_TIMEOUT_MS = 5_000;

// Typed planner references never overlap plan-local task identifiers.
export const PLANNER_EXISTING_JOB_PREFIX = "job:";

// One plan may consolidate small, nested write scopes. Observation never
// changes the plan or the scheduler.
export const SAME_FILE_MODES = Object.freeze({ OFF: "off", OBSERVE: "observe", MERGE: "merge" });
export const SAME_FILE_LIMITS = Object.freeze({
  tasks: 3, files: 4, taskChars: 3900, turns: 11, contextTokens: 65000, tests: 24,
  groups: 12, members: 8, waits: 4,
});
export const SAME_FILE_ASSIGNMENT = Object.freeze({
  marker: "POSSE_TASK_ASSIGNMENT", guide: "same-file-assignment",
});
export const SAME_FILE_DECISIONS = Object.freeze({
  MERGED: "merged", PARTIAL: "partial_overlap", UNSUPPORTED: "unsupported_task",
  DEPENDENCY: "different_prerequisites", POLICY: "incompatible_policy",
  CONTEXT: "context_update_failed", SIZE: "size_limit", CONTENTION: "additional_contention", SCOPE: "incompatible_scope",
});
