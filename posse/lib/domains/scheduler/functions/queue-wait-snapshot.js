import { TERMINAL_JOB_STATUSES_SQL } from "../../queue/functions/common.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";

// Observational only. A full pool can coexist with a dependency or file
// wait. Never subtract the same interval twice or infer readiness from it.
export function recordWaitTransitions(db, tracked, openSlots, previous, log, time = Date.now()) {
  const pending = new Map();
  for (const job of tracked) {
    if (job.status === "queued" && ["dev", "fix"].includes(job.job_type)) {
      pending.set(job.id, { job, dependencies: [], holders: [], delayed: Date.parse(job.ready_at) > time });
    }
  }
  for (const id of previous.keys()) if (!pending.has(id)) previous.delete(id);
  if (!pending.size) return;
  for (const row of db.prepare(`SELECT d.job_id, p.id, p.status FROM job_dependencies d
      JOIN jobs c ON c.id = d.job_id JOIN jobs p ON p.id = d.depends_on_job_id
      WHERE c.status = 'queued' AND ((d.dependency_kind = 'hard' AND p.status != 'succeeded')
        OR (d.dependency_kind = 'soft' AND p.status NOT IN (${TERMINAL_JOB_STATUSES_SQL})))
      ORDER BY p.id`).all()) {
    pending.get(row.job_id)?.dependencies.push([row.id, row.status]);
  }
  for (const row of db.prepare("SELECT waiter_job_id, holder_work_item_id, holder_job_id, lane_id FROM file_lane_waits ORDER BY id").all()) {
    pending.get(row.waiter_job_id)?.holders.push([row.holder_work_item_id, row.holder_job_id, row.lane_id]);
  }
  for (const [id, { job, dependencies, holders, delayed }] of pending) {
    const state = { dependencies, holders, delayed, pool_full: openSlots <= 0 };
    const fingerprint = JSON.stringify(state);
    const prior = previous.get(id);
    if (prior?.fingerprint === fingerprint) continue;
    previous.set(id, { fingerprint, time });
    if (!prior && !dependencies.length && !holders.length && !delayed && !state.pool_full) continue;
    log({ work_item_id: job.work_item_id, job_id: id, event_type: EVENT_TYPES.SCHEDULER_WAIT_SNAPSHOT,
      actor_type: EVENT_ACTORS.SCHEDULER,
      message: `Queued job #${id} has ${dependencies.length} outstanding prerequisites and ${holders.length} file waits. Worker pool ${state.pool_full ? "full" : "available"}${delayed ? ". Retry delayed" : ""}`,
      event_json: JSON.stringify({ ...state, prior_interval_ms: prior ? Math.max(0, time - prior.time) : null }) });
  }
}
