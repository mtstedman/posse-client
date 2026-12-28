import { SAME_FILE_ASSIGNMENT } from "../../../catalog/planning.js";
import { normPath } from "../../../shared/scope/functions/path.js";
import { runtimeSkill } from "../../../shared/skills/functions/registry.js";

// A pre-approved assignment replaces the ordinary instructions block. A
// repair or scope rewrite must always use its current task instructions.
export function sameFileAssignment(job, payload, selectedTests = payload.tests_to_run) {
  const tasks = payload._plan_same_file_tasks;
  if (!Array.isArray(tasks) || tasks.length < 2 || payload._blocked_file_requirements?.length
    || tasks.map(t => t.title + "\n" + t.instructions).join("\n\n") !== payload.task_spec) return "";
  const allowed = new Set([...payload.files_to_modify, ...payload.files_to_create, ...payload.files_to_delete]);
  if (tasks.some(t => t.files.some(file => !allowed.has(file)))) return "";
  const guide = runtimeSkill(SAME_FILE_ASSIGNMENT.guide)?.body;
  // Project the final handoff selection without changing the approved tasks
  // or the tests retained for review and merge.
  const selected = new Set((selectedTests || []).map(normPath));
  return [guide, SAME_FILE_ASSIGNMENT.marker, JSON.stringify({
    work_item_id: job.work_item_id, job_id: job.id,
    tasks: tasks.map(task => ({
      ...task, tests_to_run: (task.tests_to_run || []).filter(file => selected.has(normPath(file))),
    })),
  })].filter(Boolean).join("\n");
}
