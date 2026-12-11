// @ts-check

import fs from "node:fs";
import path from "node:path";
import { runtimeRoleForAgentCallRole } from "../../../../catalog/agent-call.js";
import { ACTIVE_LEASE_STATUSES, DEV_ROLE_JOB_TYPES } from "../../../../catalog/job.js";
import { TERMINAL_WORK_ITEM_STATUSES } from "../../../../catalog/work-item.js";
import { isInsideRoot } from "../../../runtime/functions/fs-safety.js";
import { isArtifactMode } from "../../../artifacts/functions/index.js";
import {
  getAgentCallById,
  getJob,
  getWorkItem,
} from "../../../queue/functions/index.js";
import { isReleasedPostMergeDbJob } from "../../../queue/functions/post-merge-db-tasks.js";
import { parseJobPayload } from "../../../queue/functions/payload.js";
import { workItemCheckoutReadRoot } from "../../../../shared/scope/functions/checkout-read-root.js";
import { EXPERIMENT_AGENT_SESSION, isExperimentAgentRole } from "../../../../catalog/experiment-roles.js";
import { experimentAgentSessionsRoot, readExperimentAgentSession } from "../../../experiments/functions/agent-sessions.js";

const ACTIVE_JOB_STATUS_SET = new Set(ACTIVE_LEASE_STATUSES);
const TERMINAL_WORK_ITEM_STATUS_SET = new Set(TERMINAL_WORK_ITEM_STATUSES);
const CODE_WORKTREE_JOB_TYPES = DEV_ROLE_JOB_TYPES;
const WI_RESOURCE_CATEGORIES = Object.freeze(["artifacts", "workspace", "inputs", "context"]);

const AGENT_PERSONA_AUTHORITY = Object.freeze({
  scope: Object.freeze({
    scopedFiles: Object.freeze([]), createFiles: Object.freeze([]), deleteFiles: Object.freeze([]),
    createRoots: Object.freeze([]), readRoots: Object.freeze([]),
    allowWrite: false, allowShell: false, allowTests: false,
    projectDbWrite: false, projectDbCapability: "none", allowImageGeneration: false,
  }),
});

function authorityError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

function requiredId(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw authorityError("POSSE_AGENT_AUTHORITY_INVALID", `Agent attachment requires a valid ${label}`);
  }
  return id;
}

function idsMatch(expected, actual, label) {
  if (Number(expected) !== Number(actual)) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_MISMATCH",
      `Agent attachment ${label} does not match its persisted ownership chain`,
    );
  }
}

function normalizedRole(value) {
  const role = runtimeRoleForAgentCallRole(value);
  return role === "developer" || role === "development" || role === "fix" ? "dev" : role;
}

function requiredPath(value, label) {
  const raw = String(value || "").trim();
  if (!raw || raw.includes("\0")) {
    throw authorityError("POSSE_AGENT_AUTHORITY_INVALID", `Agent contract requires a valid ${label}`);
  }
  return path.resolve(raw);
}

function samePath(left, right) {
  return isInsideRoot(left, right) && isInsideRoot(right, left);
}

function isInsideAny(target, roots) {
  return roots.some((root) => isInsideRoot(target, root));
}

function stringList(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw authorityError("POSSE_AGENT_AUTHORITY_INVALID", `Persisted Job ${label} must be an array`);
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim() || entry.includes("\0")) {
      throw authorityError("POSSE_AGENT_AUTHORITY_INVALID", `Persisted Job ${label} contains an invalid path`);
    }
    const normalized = entry.trim();
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * The project's subpath in its repository, "" at the repository root, as
 * configureWorktreeScopeAsync takes it (nestedProjectSubpathAsync): relative
 * to the physical top level `git rev-parse --show-toplevel` reports, and ""
 * when the project dir is not lexically inside it. The top level is found from
 * the nearest enclosing `.git` entry so the tool boundary runs no git process.
 * A project dir that does not exist reads as the root layout.
 */
function projectRepoPrefix(projectRoot) {
  try {
    if (!fs.statSync(projectRoot).isDirectory()) return "";
  } catch {
    return "";
  }
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      const top = fs.realpathSync.native(dir);
      return isInsideRoot(projectRoot, top, { allowEqual: false, followSymlinks: false })
        ? path.relative(top, projectRoot)
        : "";
    }
    if (path.dirname(dir) === dir) return "";
  }
}

function authorityRoots({ projectRoot, resourcesRoot, workItemId }) {
  const worktreeRoot = path.join(projectRoot, ".posse-worktrees");
  const worktree = path.join(worktreeRoot, `wi-${workItemId}`);
  const prefix = projectRepoPrefix(projectRoot);
  const wiResources = Object.freeze(Object.fromEntries(
    WI_RESOURCE_CATEGORIES.map((category) => [
      category,
      path.join(resourcesRoot, category, `wi-${workItemId}`),
    ]),
  ));
  return Object.freeze({
    projectRoot,
    resourcesRoot,
    worktreeRoot,
    worktree,
    // A nested project's worktree is a sparse checkout of its whole
    // repository; its code jobs run at wi-N/<prefix> (configureWorktreeScopeAsync).
    projectWorktree: prefix ? path.join(worktree, prefix) : worktree,
    wiResources,
    wiResourceRoots: Object.freeze(Object.values(wiResources)),
    wiWriteRoots: Object.freeze([wiResources.artifacts, wiResources.workspace]),
  });
}

function pathAllowedForWorkItem(target, roots) {
  if (isInsideAny(target, roots.wiResourceRoots)) return true;
  if (isInsideRoot(target, roots.resourcesRoot)) return false;
  if (isInsideRoot(target, roots.worktree)) return true;
  if (isInsideRoot(target, roots.worktreeRoot)) return false;
  return isInsideRoot(target, roots.projectRoot);
}

function assertRuntimeCwd({ cwd, job, payload, role, roots }) {
  const taskMode = String(payload.task_mode || "code").trim().toLowerCase();
  const artifactMode = job.job_type === "artificer" || isArtifactMode(taskMode);
  const outputRoot = payload.output_root
    ? path.resolve(roots.projectRoot, String(payload.output_root))
    : null;

  if (CODE_WORKTREE_JOB_TYPES.has(String(job.job_type || "")) && taskMode === "code") {
    if (!samePath(cwd, roots.projectWorktree)) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_ROOT_MISMATCH",
        `Job #${job.id} must execute in Work Item #${job.work_item_id}'s worktree`,
      );
    }
    return { artifactMode, outputRoot };
  }

  if (artifactMode && outputRoot) {
    if (!isInsideAny(outputRoot, roots.wiWriteRoots)) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE",
        `Job #${job.id} output_root escapes Work Item #${job.work_item_id}'s artifact boundary`,
      );
    }
    const mustUseOutputRoot = job.job_type === "artificer" || role === "assessor";
    if (mustUseOutputRoot && !samePath(cwd, outputRoot)
        && !(job.job_type === "artificer" && samePath(cwd, roots.wiResources.artifacts) && isInsideRoot(outputRoot, cwd))) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_ROOT_MISMATCH",
        `Job #${job.id} must execute in its persisted output_root`,
      );
    }
    if (CODE_WORKTREE_JOB_TYPES.has(String(job.job_type || "")) && role === "dev" && !samePath(cwd, roots.projectRoot)) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_ROOT_MISMATCH",
        `Artifact Job #${job.id} must execute from its project root`,
      );
    }
    if (!pathAllowedForWorkItem(cwd, roots)) {
      throw authorityError("POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE", "Agent runtime cwd escapes its Work Item boundary");
    }
    return { artifactMode, outputRoot };
  }

  if (artifactMode && (job.job_type === "artificer" || role === "assessor")) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_INVALID",
      `Artifact Job #${job.id} has no persisted output_root`,
    );
  }
  if (!pathAllowedForWorkItem(cwd, roots)) {
    throw authorityError("POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE", "Agent runtime cwd escapes its Work Item boundary");
  }
  return { artifactMode, outputRoot };
}

function assertPathsWithin(paths, { cwd, allowedRoots, label, rejectBroadRoot = false, artifactRoot = null }) {
  for (const entry of paths) {
    const normalized = path.posix.normalize(entry.replace(/\\/g, "/"));
    const target = path.resolve(cwd, normalized);
    if (rejectBroadRoot && (normalized === "*" || (samePath(target, cwd)
      && !(artifactRoot && path.isAbsolute(normalized) && samePath(target, artifactRoot))))) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE",
        `Persisted Job ${label} cannot grant its entire runtime root`,
      );
    }
    if (!isInsideAny(target, allowedRoots)) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE",
        `Persisted Job ${label} escapes its Work Item boundary`,
      );
    }
  }
}

/**
 * File authority of an experiment agent role. It owns no Job: its persisted
 * ownership chain is the experiment agent session its run opened. The
 * attachment names the session; the workspace path comes from the session
 * record, must be the session's own directory under the owner's sessions
 * root, and is the only place the role may read. Nothing is writable.
 */
export function resolveExperimentAgentFileAuthority(attachment = {}, deps = {}) {
  const readSession = deps.readExperimentAgentSession || readExperimentAgentSession;
  const sessionsRoot = path.resolve((deps.experimentAgentSessionsRoot || experimentAgentSessionsRoot)());
  const role = normalizedRole(attachment.role);
  const id = String(attachment.experimentSessionId || "");
  if (!new RegExp(EXPERIMENT_AGENT_SESSION.idPattern).test(id)) {
    throw authorityError("POSSE_AGENT_AUTHORITY_INVALID", "Experiment agent attachment requires a valid experimentSessionId");
  }
  if (attachment.jobId != null || attachment.workItemId != null || attachment.agentCallId != null) {
    throw authorityError("POSSE_AGENT_AUTHORITY_MISMATCH", "An experiment agent role cannot attach to a Job");
  }
  const session = readSession(id);
  if (!session) {
    throw authorityError("POSSE_AGENT_AUTHORITY_NOT_FOUND", `Experiment agent session ${id} no longer exists`);
  }
  if (session.state !== EXPERIMENT_AGENT_SESSION.states.OPEN) {
    throw authorityError("POSSE_AGENT_AUTHORITY_INACTIVE", `Experiment agent session ${id} is not open`);
  }
  if (normalizedRole(session.role) !== role) {
    throw authorityError("POSSE_AGENT_AUTHORITY_MISMATCH", "Agent attachment role does not match its experiment agent session");
  }
  const cwd = requiredPath(attachment.cwd, "runtime cwd");
  const expected = path.join(sessionsRoot, id, EXPERIMENT_AGENT_SESSION.workspace);
  let actual = null, recorded = null;
  try { actual = fs.realpathSync(cwd); recorded = fs.realpathSync(String(session.workspace || "")); } catch { /* A missing workspace fails the comparison below. */ }
  let home = expected;
  try { home = fs.realpathSync(expected); } catch { /* Compared as written. */ }
  if (!actual || !recorded || !samePath(actual, recorded) || !samePath(actual, home)) {
    throw authorityError("POSSE_AGENT_AUTHORITY_ROOT_MISMATCH", "An experiment agent role must execute in its session workspace");
  }
  return Object.freeze({
    experimentSession: session,
    scope: Object.freeze({
      scopedFiles: Object.freeze([]),
      createFiles: Object.freeze([]),
      deleteFiles: Object.freeze([]),
      createRoots: Object.freeze([]),
      readRoots: Object.freeze([]),
      // Whatever the attachment asked for, this role only reads.
      allowWrite: false,
      allowShell: false,
      allowTests: false,
      projectDbWrite: false,
      projectDbCapability: "none",
      allowImageGeneration: false,
    }),
  });
}

/**
 * Resolve file authority at the tool boundary by walking the persisted
 * ownership chain Agent call -> Job -> Work Item. The dispatcher attachment
 * supplies identities only; file paths always come from the live Job row.
 */
export function resolveAgentFileAuthority(attachment = {}, deps = {}) {
  // The role comes from the signed contract, never from the attachment.
  if (isExperimentAgentRole(normalizedRole(attachment.role))) return resolveExperimentAgentFileAuthority(attachment, deps);
  // A local agent persona's only tools are its caller's own, answered in the
  // caller's process; the gateway holds no file authority for it at all.
  if (normalizedRole(attachment.role) === "agent") return AGENT_PERSONA_AUTHORITY;
  const readAgentCall = deps.getAgentCallById || getAgentCallById;
  const readJob = deps.getJob || getJob;
  const readWorkItem = deps.getWorkItem || getWorkItem;
  const agentCallId = requiredId(attachment.agentCallId, "agentCallId");
  const attachedJobId = requiredId(attachment.jobId, "jobId");
  const attachedWorkItemId = requiredId(attachment.workItemId, "workItemId");
  const call = readAgentCall(agentCallId);
  if (!call) {
    throw authorityError("POSSE_AGENT_AUTHORITY_NOT_FOUND", `Agent call #${agentCallId} no longer exists`);
  }
  if (String(call.status || "") !== "running") {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_INACTIVE",
      `Agent call #${agentCallId} is not running`,
    );
  }
  idsMatch(attachedJobId, call.job_id, "jobId");
  idsMatch(attachedWorkItemId, call.work_item_id, "workItemId");
  if (attachment.attemptId != null && call.attempt_id != null) {
    idsMatch(attachment.attemptId, call.attempt_id, "attemptId");
  }
  const attachedRole = normalizedRole(attachment.role);
  const callRole = normalizedRole(call.role);
  if (!attachedRole || !callRole || attachedRole !== callRole) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_MISMATCH",
      "Agent attachment role does not match its persisted Agent call",
    );
  }

  const job = readJob(attachedJobId);
  if (!job) {
    throw authorityError("POSSE_AGENT_AUTHORITY_NOT_FOUND", `Job #${attachedJobId} no longer exists`);
  }
  idsMatch(attachedWorkItemId, job.work_item_id, "Job workItemId");
  if (!ACTIVE_JOB_STATUS_SET.has(String(job.status || ""))) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_INACTIVE",
      `Job #${attachedJobId} no longer owns an active lease`,
    );
  }

  const workItem = readWorkItem(attachedWorkItemId);
  if (!workItem) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_NOT_FOUND",
      `Work item #${attachedWorkItemId} no longer exists`,
    );
  }
  if (TERMINAL_WORK_ITEM_STATUS_SET.has(String(workItem.status || ""))
    && !isReleasedPostMergeDbJob(job, workItem)) {
    throw authorityError(
      "POSSE_AGENT_AUTHORITY_INACTIVE",
      `Work item #${attachedWorkItemId} is terminal`,
    );
  }

  const payload = parseJobPayload(job);
  const projectRoot = requiredPath(attachment.projectRoot, "projectRoot");
  const resourcesRoot = requiredPath(attachment.resourcesRoot, "resourcesRoot");
  const cwd = requiredPath(attachment.cwd, "runtime cwd");
  const roots = authorityRoots({ projectRoot, resourcesRoot, workItemId: attachedWorkItemId });
  const runtime = assertRuntimeCwd({ cwd, job, payload, role: attachedRole, roots });
  const allowFileWrites = attachment.allowWrite === true && payload.task_mode !== "db";
  const scopedFiles = allowFileWrites ? stringList(payload.files_to_modify, "files_to_modify") : [];
  const createFiles = allowFileWrites ? stringList(payload.files_to_create, "files_to_create") : [];
  const deleteFiles = allowFileWrites ? stringList(payload.files_to_delete, "files_to_delete") : [];
  const createRoots = allowFileWrites ? stringList(payload.create_roots, "create_roots") : [];
  const readRoots = [
    ...stringList(payload.read_roots, "read_roots"),
    ...stringList(payload.input_roots, "input_roots"),
  ];

  const writeRoots = runtime.artifactMode ? roots.wiWriteRoots : [roots.projectWorktree];
  assertPathsWithin(scopedFiles, { cwd, allowedRoots: writeRoots, label: "files_to_modify" });
  assertPathsWithin(createFiles, { cwd, allowedRoots: writeRoots, label: "files_to_create" });
  assertPathsWithin(deleteFiles, { cwd, allowedRoots: writeRoots, label: "files_to_delete" });
  assertPathsWithin(createRoots, {
    cwd,
    allowedRoots: writeRoots,
    label: "create_roots",
    rejectBroadRoot: true,
    artifactRoot: runtime.artifactMode ? (samePath(cwd, roots.wiResources.artifacts) ? cwd : runtime.outputRoot) : null,
  });
  for (const entry of readRoots) {
    const target = path.resolve(cwd, entry);
    if (!pathAllowedForWorkItem(target, roots)) {
      throw authorityError(
        "POSSE_AGENT_AUTHORITY_SCOPE_ESCAPE",
        "Persisted Job read scope escapes its Work Item boundary",
      );
    }
  }
  // The runtime grants an artificer one read-only root on its Work Item's
  // checkout (its worktree, else the project root); the tool policy keeps
  // `.git`, `.posse`, `.posse-worktrees` and `.env*` out of it.
  if (runtime.artifactMode && attachedRole === "artificer") {
    readRoots.push(workItemCheckoutReadRoot(roots.projectRoot, attachedWorkItemId));
  }

  return Object.freeze({
    agentCall: call,
    job,
    workItem,
    scope: Object.freeze({
      ...(runtime.artifactMode ? {
        artifactOutputRoot: runtime.outputRoot,
        imageProvider: typeof payload.image_provider === "string" ? payload.image_provider : null,
        imageModel: typeof payload.image_model === "string" ? payload.image_model : null,
      } : {}),
      scopedFiles: Object.freeze(scopedFiles),
      createFiles: Object.freeze(createFiles),
      deleteFiles: Object.freeze(deleteFiles),
      createRoots: Object.freeze(createRoots),
      readRoots: Object.freeze([...new Set(readRoots)]),
    }),
  });
}
