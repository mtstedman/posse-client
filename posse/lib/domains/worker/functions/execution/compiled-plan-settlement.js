// compiled-plan-settlement.js — settle a re-leased plan job whose compile
// already committed its children, instead of planning it again.
//
// The compile is the planner's durable commit point (attempt-errors.js keeps
// the same rule for an attempt that fails afterwards). A forced exit, crash
// or expired lease after the compile, while the plan job ran the eager shared
// baseline, returns the job to the queue with its attempt interrupted.
// Re-leased, it would call the planner again: paying for the plan twice and
// compiling a second wave beside the first. Every child still collects the
// shared plan baseline itself before development (ensurePlanBaseline in
// WorkerExecutionCoordinator), so settling here loses nothing.

import { C } from "../../../../shared/format/functions/colors.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../../catalog/event.js";
import {
  completeAttempt,
  getAttempts,
  incrementAndCreateAttempt,
  logEvent,
  refreshWorkItemStatus,
} from "../../../queue/functions/index.js";
import { completedPlanCompileAwaitingSettlement } from "../../../planning/functions/plan-compiler.js";
import { logAttemptSkippedStaleLease } from "./attempt-logging.js";

// Returns true when the job was handled here (settled, or skipped on a stale
// lease); false when the plan job must plan.
export function settleCompiledPlanIfComplete(worker, job, leaseToken) {
  if (job?.job_type !== "plan") return false;
  const settlement = completedPlanCompileAwaitingSettlement(job, { attempts: getAttempts(job.id) });
  if (!settlement) return false;
  const startedAt = Date.now();
  const created = incrementAndCreateAttempt(job.id, leaseToken, "system", "plan-settlement", null);
  if (!created?.attempt) {
    logAttemptSkippedStaleLease(job, "system", "Skipped compiled-plan settlement because the lease was stale or expired");
    return true;
  }
  const childJobIds = settlement.children.map((child) => child.id);
  completeAttempt(created.attempt.id, {
    status: "succeeded",
    duration_ms: Date.now() - startedAt,
    output_chars: 0,
    notes: JSON.stringify({ compiled_plan_settled: true, compile_attempt_id: settlement.compileAttemptId, child_job_ids: childJobIds }),
  });
  const message = `Settled plan job #${job.id} on its completed compile; ${childJobIds.length} existing child job(s) kept, no re-plan`;
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    attempt_id: created.attempt.id,
    event_type: EVENT_TYPES.PLAN_COMPILED_SETTLED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message,
    event_json: { compile_attempt_id: settlement.compileAttemptId, child_job_ids: childJobIds },
  });
  if (worker._releaseLease(job, leaseToken, "succeeded") && job.work_item_id) {
    refreshWorkItemStatus(job.work_item_id);
  }
  worker.emit(job.id, `${C.yellow}[worker] WI#${job.work_item_id} ${message}${C.reset}`);
  return true;
}
