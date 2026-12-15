// Outcome codes of an agent's writable-scope request (queue
// scope-expansion-requests.js). Pure data.

// An approved path is owned by another work item while the requesting job
// holds a live lease. Ownership changes only when a job is leased (the
// scheduler's cross-WI release or reviewed transfer), so the job stops,
// requeues without spending an attempt, and takes the path at its next lease.
// Also the file-lane wait reason recorded for the requeued job.
export const SCOPE_OWNERSHIP_DEFERRED = "scope_ownership_deferred";
