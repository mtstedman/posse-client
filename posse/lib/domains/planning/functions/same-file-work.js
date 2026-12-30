import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { HASH_REF_LANES } from "../../../catalog/hash-store.js";
import { SAME_FILE_DECISIONS as D, SAME_FILE_LIMITS as LIMIT } from "../../../catalog/planning.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";
import { canonicalJsonNullFallback } from "../../../shared/format/functions/canonical-json.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { normPath } from "../../../shared/scope/functions/path.js";
import { normalizeHashRefHandoffPacket, reissueHashRefHandoffPacket } from "../../handoff/functions/helpers/hash-ref-packet.js";
import { getJob, logEvent, runImmediateTransaction, updateJobPayload } from "../../queue/functions/index.js";
import { listActiveFileLocks, loadWorkItemOrder } from "../../queue/functions/file-locks.js";
import { findLockRowOverlap } from "../../queue/functions/work-item-order.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { getIntSetting } from "../../settings/functions/repository-settings.js";
import { plannerDependencyKind } from "./plan-scope-dependencies.js";
import { ownRequirementDigests, requirementContracts } from "./requirement-contract.js";

const operations = ["files_to_modify", "files_to_create", "files_to_delete"];
const union = (a = [], b = []) => [...new Set([...a, ...b])];
const files = p => operations.flatMap(key => p[key] || []).map(normPath);
const nested = (a, b) => a.every(file => b.includes(file)) || b.every(file => a.includes(file));

function unsupported(p) {
  return p.task_mode !== "code" || p.repository || p.repo_command || p.create_roots?.length
    || p.input_roots?.length || p.output_root || p.needs_image_generation || p._shared_contracts?.length
    || p._blocked_file_requirements?.length || p.protected_scope_omissions?.length
    || !(p.files_to_modify?.length || p.files_to_create?.length)
    || p.dropped_dev_brief_hash_refs?.length || p.dropped_dev_brief_files?.length || p.dropped_hash_ref_packet_refs?.length
    || !p.task_spec?.trim() || !p._requirement_contracts?.length
    || requirementContracts(p).length !== p._requirement_contracts.length;
}

function additionalContention(wi, paths) {
  if (!paths.length) return false;
  const rows = paths.map(path => ({ path, lock_kind: "file" }));
  const locks = listActiveFileLocks();
  const held = [...locks.jobs, ...locks.work_items].filter(lock => lock.work_item_id !== wi);
  if (findLockRowOverlap(rows, held)) return true;
  const order = loadWorkItemOrder(getDb(), { workItemLocks: locks.work_items });
  return [...order.byId.values()].some(entry => entry.id !== wi && findLockRowOverlap(rows, entry.planned));
}

// Only remove a direct internal edge. Identical external edges (including
// their strength) rule out an intervening producer or an unrelated wait.
function dependencyOrder({ tasks, index, prior, jobMap, link, job }) {
  const incoming = tasks[index];
  const left = link?.dependsOnIndexes || [];
  const right = incoming.depends_on_index || [];
  const forward = left.includes(index);
  const internal = i => jobMap.get(i) === job.id;
  if (forward && right.some(internal) || left.some(internal) || right.includes(index)) return null;
  const external = left.filter(i => i !== index);
  const other = right.filter(i => !internal(i));
  if (!isDeepStrictEqual(new Set(external), new Set(other))
    || !isDeepStrictEqual(new Set(link?.dependsOnJobIds || []), new Set(incoming.depends_on_job_ids || []))
    || external.some(i => !jobMap.has(i) || plannerDependencyKind(tasks[prior], tasks[i]) !== plannerDependencyKind(incoming, tasks[i]))) return null;
  return { forward, external };
}

function member(index, title, p) {
  return { index, title, task_id: p._plan_task_id || null, files: files(p),
    instructions: p.task_spec, success_criteria: p.success_criteria, tests_to_run: p.tests_to_run,
    verification_check_ids: p.verification_check_ids, write_tests: p.write_tests };
}

// File names alone don't identify the target repository. Bind the complete
// compiled payload and routing, excluding volatile queue timestamps.
function mergedAssignmentDigest(job, payload) {
  return createHash("sha256").update(canonicalJsonNullFallback([
    job.title, job.parent_job_id, job.provider, job.model_name, job.model_tier, job.reasoning_effort, job.priority, payload,
  ])).digest("hex");
}

export function mergedTaskSummary(job) {
  const p = parseJobPayload(job);
  const tasks = p._plan_same_file_tasks?.map(({ index, title, task_id, files }) => ({ index, title, task_id, files }));
  return { job_id: job.id, tasks, digest: mergedAssignmentDigest(job, p) };
}

export function matchesMergedAssignment(job, digest) {
  const p = parseJobPayload(job);
  const tasks = p._plan_same_file_tasks;
  return Array.isArray(tasks) && tasks.length >= 2 && tasks.length <= LIMIT.tasks
    && tasks.every(task => Array.isArray(task?.files))
    && mergedAssignmentDigest(job, p) === digest && !unsupported(p);
}

function combineBrief(a, b) {
  if (!a || !b) return a || b;
  const brief = { source: a.source, summary: [a.summary, b.summary].filter(Boolean).join("\n") };
  for (const key of ["key_files", "related_files", "planner_file_priorities", ...HASH_REF_LANES]) {
    if (a[key] || b[key]) brief[key] = union(a[key], b[key]);
  }
  return brief;
}

function combineEvidence(a, b, job, sourceContext) {
  if (!b) return a;
  if (sourceContext) {
    const result = reissueHashRefHandoffPacket(b, { sourceContext,
      targetContext: { work_item_id: job.work_item_id, job_id: job.id }, targetOwnerScope: "job" });
    if (!result.packet || result.missed || result.dropped.length) return null;
    b = result.packet;
  }
  if (!a) return b;
  const lanes = Object.fromEntries(HASH_REF_LANES.map(key => [key, union(a.lanes[key], b.lanes[key])]));
  const result = normalizeHashRefHandoffPacket({ ...a, lanes, synthesis: [a.synthesis, b.synthesis].join("\n") });
  return result.dropped.length ? null : result.packet;
}

function evaluatePair(ctx, job, prior, a, b) {
  const { tasks, index, candidate, pendingDependencyLinks } = ctx;
  const previous = a._plan_same_file_tasks || [member(prior, job.title, a)];
  const left = files(a), right = files(b);
  if (!nested(left, right) || previous.some(item => !nested(item.files, right))) return D.PARTIAL;
  if (unsupported(a) || unsupported(b) || ctx.promoteFollowUp
    || tasks[prior]._split_image_files || tasks[index]._split_image_files
    || tasks.some(t => t?._shared_contracts?.some(c => c.owner_task_id && [a._plan_task_id, b._plan_task_id].includes(c.owner_task_id)))) return D.UNSUPPORTED;
  if (previous.length >= LIMIT.tasks || Math.max(left.length, right.length) > LIMIT.files) return D.SIZE;
  if (["priority", "model_tier", "reasoning_effort", "provider"].some(k => (job[k] ?? null) !== (candidate[k] ?? null))
    || ["dev_mode", "deepthink_budget", "deepthink", "verification_difficulty", "planner_complexity_score",
      "planner_failure_cost_score", "planner_risk_score", "_task_ab_test_command", "_environment_setup_gate_id", "skills", "risk", "risk_tags", "scope_confidence", "test_command",
      "_shared_plan_context", "_assess_model_tier", "_assess_reasoning_effort", "_assess_pass_confidence_floor", "_repository_verification_plan_snapshot"]
      .some(k => !isDeepStrictEqual(a[k], b[k]))) return D.POLICY;
  const link = pendingDependencyLinks.find(entry => entry.jobId === job.id);
  const order = dependencyOrder({ ...ctx, prior, link, job });
  if (!order) return D.DEPENDENCY;
  const paths = union(left, right);
  // The normal serializer preserves plan order even when the planner did
  // not declare an edge. Do not jump a separate writer on any of these files.
  for (const [i, id] of ctx.jobMap) {
    if (i <= prior || id === job.id) continue;
    const intervening = getJob(id);
    if (intervening && files(parseJobPayload(intervening)).some(file => paths.includes(file))) return D.DEPENDENCY;
  }
  if (paths.some(file => !file || /[*?\[\]]/.test(file) || file.split("/").includes(".."))
    || a._plan_base_commit !== b._plan_base_commit
    || left.some(file => right.includes(file) && a._plan_file_sha256?.[file] !== b._plan_file_sha256?.[file])) return D.SCOPE;
  const wide = left.length >= right.length ? a : b;
  const narrow = wide === a ? b : a;
  if (operations.some(key => narrow[key].some(file => !wide[key].includes(file)))) return D.SCOPE;
  const next = member(index, candidate.title, b);
  const members = order.forward ? [next, ...previous] : [...previous, next];
  const existing = a._plan_same_file_tasks ? a.task_spec : job.title + "\n" + a.task_spec;
  const added = candidate.title + "\n" + b.task_spec;
  const spec = (order.forward ? [added, existing] : [existing, added]).join("\n\n");
  const criteria = union(a.success_criteria, b.success_criteria);
  const tests = union(a.tests_to_run, b.tests_to_run);
  const ids = union(a.verification_check_ids, b.verification_check_ids);
  if (spec.length + JSON.stringify(criteria).length > LIMIT.taskChars || tests.length > LIMIT.tests
    || ids.length > LIMIT.tests || [prior, index].some(i => tasks[i].tests_to_run?.length > LIMIT.tests)) return D.SIZE;
  if (additionalContention(job.work_item_id, paths.filter(file => !left.includes(file) || !right.includes(file)))) return D.CONTENTION;
  const contracts = [...new Map([...a._requirement_contracts, ...b._requirement_contracts].map(c => [c.digest, c])).values()];
  const turns = Math.min(LIMIT.turns, a._max_turns_override || Infinity, b._max_turns_override || Infinity,
    getIntSetting(SETTING_KEYS.MAX_TURNS_DEV, null) || Infinity);
  return { link, order, title: members.map(m => m.title).join(" + "), changed: {
    ...Object.fromEntries(operations.map(key => [key, wide[key]])),
    _plan_same_file_tasks: members, task_spec: spec, success_criteria: criteria, _requirement_contracts: contracts,
    _own_requirement_digests: union(ownRequirementDigests(a), ownRequirementDigests(b)),
    must_modify: union(a.must_modify, b.must_modify), write_tests: a.write_tests || b.write_tests,
    tests_to_run: tests, verification_check_ids: ids, _merge_requirements: { ...a._merge_requirements, files: tests, ids },
    _plan_file_sha256: wide._plan_file_sha256, _execution_policy: wide._execution_policy,
    _max_turns_override: turns, dev_brief: combineBrief(a.dev_brief, b.dev_brief),
  } };
}

// Never truncate the original task if the context directory cannot be
// updated. A failed replacement leaves both edits eligible as separate jobs.
function replaceTaskContext(dir, title, changed) {
  const file = path.join(dir, "task.json");
  const temporary = file + "." + randomUUID();
  try {
    const context = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const key of [...Object.keys(context), "dev_brief", "hash_ref_packet", "_merge_requirements"]) {
      if (key in changed) context[key] = changed[key];
    }
    fs.writeFileSync(temporary, JSON.stringify({ ...context, title }, null, 2), { flag: "wx" });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    return false;
  }
}

// At this point both tasks have passed normal compiler routing, pruning,
// splitting and policy checks. Alias the second index before spawning it so
// there is never a second job to lease, cancel, repair or recover.
export function mergeSameFileTask(ctx) {
  const { candidate, jobMap, index } = ctx;
  const b = parseJobPayload(candidate);
  const seen = new Set();
  for (const [prior, id] of jobMap) {
    if (seen.has(id)) continue;
    seen.add(id);
    const job = getJob(id);
    if (job?.job_type !== "dev" || job.parent_job_id !== candidate.parent_job_id || job.status !== "queued") continue;
    const a = parseJobPayload(job);
    const paths = files(a).filter(file => files(b).includes(file));
    if (!paths.length) continue;
    const db = getDb();
    const result = runImmediateTransaction(db, () => {
      const proposal = evaluatePair(ctx, job, prior, a, b);
      if (typeof proposal === "string") return proposal;
      const { changed, title } = proposal;
      // Roll back job-scoped evidence and assignment changes together if
      // the merge is declined. The normal compiler then spawns this edit.
      db.exec("SAVEPOINT merge_task");
      try {
        if (b.hash_ref_packet) {
          const packet = combineEvidence(a.hash_ref_packet, b.hash_ref_packet, job, ctx.sourceHashRefContext);
          if (!packet) {
            db.exec("ROLLBACK TO merge_task");
            return D.UNSUPPORTED;
          }
          changed.hash_ref_packet = packet;
        }
        const write = db.prepare(`UPDATE jobs SET title = ? WHERE id = ? AND status = 'queued'
          AND attempt_count = 0 AND payload_json = ?`).run(title, id, job.payload_json);
        if (!write.changes) throw new Error(`Plan job #${id} changed during compilation`);
        updateJobPayload(id, JSON.stringify({ ...a, ...changed }));
        if (a.context_dir && !replaceTaskContext(a.context_dir, title, changed)) {
          db.exec("ROLLBACK TO merge_task");
          return D.CONTEXT;
        }
        return proposal;
      } finally {
        db.exec("RELEASE merge_task");
      }
    });
    const reason = typeof result === "string" ? result : D.MERGED;
    ctx.decisions.push({ reason, job_id: id, task_indexes: [prior, index], paths,
      incoming_title: candidate.title, existing_files: files(a), incoming_files: files(b) });
    if (typeof result === "string") continue;
    if (result.link) result.link.dependsOnIndexes = result.order.external;
    return id;
  }
  return null;
}

// Refused tasks now have a job id. Successful folds share the survivor's id.
export function recordSameFileDecisions(decisions, workItemId, incomingJobId) {
  for (const entry of decisions) {
    const detail = { ...entry, incoming_job_id: incomingJobId };
    logEvent({ work_item_id: workItemId, job_id: entry.job_id, actor_type: EVENT_ACTORS.SYSTEM,
      event_type: EVENT_TYPES.PLAN_SAME_FILE_DECISION, event_json: JSON.stringify(detail),
      message: `Same-file task ${entry.task_indexes[1]} and job #${entry.job_id}: ${entry.reason} (${entry.paths.join(", ")})` });
  }
}
