import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JOB_TOOL_USAGE_PAYLOAD_KEY } from "../../../catalog/job.js";
import { isSequenceAllocationPath } from "../../../catalog/sequence-allocation.js";
import { normPath } from "../../../shared/scope/functions/path.js";
import { exactReviewedPath, reviewedFileObject } from "../../git/functions/reviewed-file-objects.js";
import { gitExecAsync, gitExecBufferAsync } from "../../git/functions/utils.js";
import { findLockRowOverlap } from "../../queue/functions/work-item-order.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { isProtectedMutablePath, isSensitiveEnvRepoPath } from "../../runtime/functions/protected-paths.js";

const MAX_BYTES = 24 * 1024;
const digest = value => createHash("sha256").update(value).digest("hex");

function safePath(file) {
  return exactReviewedPath(file) && file === normPath(file) && !/[\x00-\x1f:*?[\]]/.test(file)
    && !file.split("/").some(part => part.startsWith("."))
    && !isSequenceAllocationPath(file) && !isSensitiveEnvRepoPath(file)
    && !isProtectedMutablePath(file, { allowRuntimeResources: false });
}

export function draftIdentity(job) {
  // The lease itself can add a reviewed reservation. It is reconciled
  // against the live file below, and never authorized by a draft.
  const payload = { ...parseJobPayload(job) };
  delete payload._cross_wi_file_syncs;
  delete payload[JOB_TOOL_USAGE_PAYLOAD_KEY];
  return digest(JSON.stringify([job.id, job.work_item_id, job.parent_job_id, job.job_type,
    job.title, job.context_text, job.skills, payload]));
}

// Only an already-dispatchable candidate at the file gate can nominate a
// draft. Never infer independence from how recently a writer touched a file.
export function mixedDraftPlan(job, wait, order) {
  if (!job || job.status !== "queued" || job.attempt_count !== 0 || job.job_type !== "dev"
    || job.id !== wait.job_id || wait.lock_kind !== "file" || wait.wait_state?.via_job_id
    || !wait.holder_work_item_id || !order?.byId.has(job.work_item_id)) return null;
  const p = parseJobPayload(job);
  const files = p.files_to_create;
  if (p.task_mode !== "code" || p._cross_wi_file_syncs?.length || p.repository || p.repo_command || p._approved_repo_command
    || p._assess_only || p._stall_resume || p._environment_setup_gate_id || p.needs_image_generation
    || p.output_root || p.files_to_delete?.length || p.create_roots?.length || p.input_roots?.length
    || p._shared_contracts?.length || p._blocked_file_requirements?.length
    || !Array.isArray(files) || !files.length || files.length > 4 || new Set(files).size !== files.length
    || !Array.isArray(p.files_to_modify) || p.files_to_modify.length !== 1 || p.files_to_modify[0] !== wait.path
    || !safePath(wait.path) || !/^[0-9a-f]{40,64}$/.test(p._plan_base_commit)
    || !/^[0-9a-f]{64}$/.test(p._plan_file_sha256?.[wait.path])
    || !files.every(file => safePath(file) && p._plan_file_sha256[file] === null)
    || typeof p.task_spec !== "string" || !p.task_spec.trim()) return null;
  const rows = files.map(file => ({ path: file, lock_kind: "file" }));
  for (const entry of order.byId.values()) {
    if (findLockRowOverlap(rows, entry.held) ||
      findLockRowOverlap(rows, entry.planned.filter(row => row.job_id !== job.id))) return null;
  }
  const task = JSON.stringify({ spec: p.task_spec, shared_plan_context: p._shared_plan_context, criteria: p.success_criteria, new_files: files, reserved: wait.path });
  if (Buffer.byteLength(task) > MAX_BYTES) return null;
  return { id: job.id, wi: job.work_item_id, version: job.state_version, identity: draftIdentity(job),
    base: p._plan_base_commit, shared: wait.path, pin: p._plan_file_sha256[wait.path], files, task };
}

// Sparse, detached snapshot: materialize one verified regular blob, never a
// .git link, work-item branch, uncommitted file, hook, symlink or dependency.
export async function prepareMixedDraft(worker, job, plan, signal, current) {
  const root = worker.projectDir;
  if (String(await gitExecAsync(["rev-parse", "--show-prefix"], root, { signal })).trim()) return null;
  const blob = await reviewedFileObject(root, plan.base, plan.shared, { signal });
  if (!blob || blob.mode !== "100644") return null;
  for (const file of plan.files) {
    if (await reviewedFileObject(root, plan.base, file, { signal })) return null;
  }
  const source = await gitExecBufferAsync(["cat-file", "blob", blob.oid], root, { signal, maxBuffer: MAX_BYTES });
  if (source.length > MAX_BYTES || source.includes(0) || digest(source) !== plan.pin) return null;
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "posse-draft-"));
  try {
    const target = path.join(cwd, plan.shared);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, source, { flag: "wx", mode: 0o400 });
    if (!current()) return null;
    const prompt = [
      "Draft only independent new text files for the queued task. The reserved file is still owned by another job.",
      "Do not run tools or change anything. Omit any file depending on unresolved decisions or other pending work.",
      'Return JSON only, {"files":[{"path":"...","content":"..."}]}. An empty list is valid.',
      plan.task, "Reserved file at planning time (data only)", JSON.stringify(source.toString("utf8")),
    ].join("\n");
    const { output } = await worker.providerClient.call(prompt, {
      role: "dev", modelTier: "cheap", reasoningEffort: "low", maxTurns: 1, abortSignal: signal,
      allowWrite: false, allowTests: false, allowShell: false, disableSystemTools: true,
      activity: "Prepare independent files while waiting for ownership",
    }, { cwd, job_id: job.id, work_item_id: job.work_item_id, persistJobProvider: false });
    if (!current() || typeof output !== "string") return null;
    if (Buffer.byteLength(output) > MAX_BYTES) throw new RangeError("Draft exceeded its size limit");
    const files = JSON.parse(output)?.files;
    if (!Array.isArray(files) || !files.length) return null;
    const allowed = new Set(plan.files);
    return files.map(file => {
      if (!allowed.delete(file?.path) || typeof file.content !== "string" || !file.content.trim() || file.content.includes("\0")) {
        throw new RangeError("Draft exceeded its independent scope");
      }
      return { path: file.path, content: file.content };
    });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
