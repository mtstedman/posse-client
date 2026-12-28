import { SAME_FILE_LIMITS as LIMIT, SAME_FILE_MODES } from "../../../catalog/planning.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";
import { TERMINAL_JOB_STATUSES_SQL } from "../../../catalog/job.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { getSetting } from "../../settings/functions/repository-settings.js";
import { fileLaneId, getJobPathTouchScope, listActiveFileLocks, listFileLaneWaits } from "./file-locks.js";
import { parseJobPayload } from "./payload.js";

// One bucket per exact project-relative file. A writer on two files belongs
// to two buckets and never joins their other members to one another.
export function fileContentionGroups({ workItemId = null, locks = null } = {}) {
  const mode = getSetting(SETTING_KEYS.SAME_FILE_WORK);
  if (![SAME_FILE_MODES.OBSERVE, SAME_FILE_MODES.MERGE].includes(mode)) return [];
  const db = getDb();
  const byPath = new Map();
  const members = new Map();
  const add = (path, wi, id, status, held = false) => {
    if (!id || path === "*" || !fileLaneId(path)) return;
    if (!byPath.has(path)) byPath.set(path, new Map());
    const bucket = byPath.get(path);
    const entry = bucket.get(id) || { work_item_id: String(wi), job_id: String(id), status,
      held: false, task_count: 1, file_count: null, waits_for: [] };
    if (held) entry.held = true;
    bucket.set(id, entry);
    return entry;
  };
  const jobs = db.prepare(`SELECT j.id, j.work_item_id, j.status, j.payload_json FROM jobs j
    JOIN work_items wi ON wi.id = j.work_item_id
    WHERE j.job_type IN ('dev','fix','promote') AND j.status NOT IN (${TERMINAL_JOB_STATUSES_SQL})
      AND wi.status NOT IN ('canceled','failed','complete') AND COALESCE(wi.merge_state,'') != 'merged'
    ORDER BY j.id`).all();
  for (const job of jobs) {
    const payload = parseJobPayload(job);
    if (payload._assess_only || payload.task_mode === "db") continue;
    const scope = getJobPathTouchScope(job);
    for (const path of scope.files) {
      const entry = add(path, job.work_item_id, job.id, job.status);
      if (!entry) continue;
      entry.file_count = scope.roots.length ? null : scope.files.length;
      entry.task_count = payload._plan_same_file_tasks?.length || 1;
      if (!members.has(job.id)) members.set(job.id, []);
      members.get(job.id).push(entry);
    }
  }
  // Work-item claims can outlive their source job. Only real job locks
  // identify an active writer; planned reservations confer no ownership.
  for (const lock of (locks || listActiveFileLocks()).work_items) {
    if (lock.lock_kind === "file") add(lock.path, lock.work_item_id, lock.job_id, lock.source_job_status, true);
  }
  for (const lock of db.prepare("SELECT path, job_id FROM job_file_locks WHERE released_at IS NULL AND lock_kind = 'file'").all()) {
    const entry = byPath.get(lock.path)?.get(lock.job_id);
    if (entry) entry.held = true;
  }
  function wait(entry, target) {
    if (entry?.status === "queued" && entry.waits_for.length < LIMIT.waits && !entry.waits_for.includes(target)) entry.waits_for.push(target);
  }
  for (const row of listFileLaneWaits()) {
    if (row.lock_kind !== "file") continue;
    const member = byPath.get(row.path)?.get(row.waiter_job_id);
    if (row.holder_job_id) wait(member, "#" + row.holder_job_id);
    else if (row.holder_work_item_id) wait(member, "WI#" + row.holder_work_item_id);
  }
  // Hard prerequisites block the job on every path.
  for (const edge of db.prepare(`SELECT d.job_id, d.depends_on_job_id FROM job_dependencies d
    JOIN jobs j ON j.id = d.job_id JOIN jobs p ON p.id = d.depends_on_job_id
    WHERE d.dependency_kind = 'hard' AND j.status = 'queued' AND p.status != 'succeeded'
    ORDER BY d.job_id, d.depends_on_job_id`).all()) {
    for (const entry of members.get(edge.job_id) || []) wait(entry, "#" + edge.depends_on_job_id);
  }
  const groups = [];
  for (const [path, bucket] of byPath) {
    if (bucket.size < 2) continue;
    const rows = [...bucket.values()];
    const local = row => row.work_item_id === String(workItemId);
    if (workItemId && !rows.some(local)) continue;
    rows.sort((a, b) => Number(b.held) - Number(a.held) || Number(local(b)) - Number(local(a))
      || Number(a.job_id) - Number(b.job_id));
    groups.push({ path, lane_id: fileLaneId(path), members: rows.slice(0, LIMIT.members), total: rows.length });
    if (groups.length === LIMIT.groups) break;
  }
  return groups;
}

export function displayFileLocks() {
  const locks = listActiveFileLocks();
  const groups = fileContentionGroups({ locks });
  return groups.length ? { ...locks, file_contention: groups } : locks;
}
