import { inheritRequirementContracts } from "../../../../planning/functions/requirement-contract.js";
import { serializeWidenedScopeOverlaps } from "../../../../planning/functions/plan-scope-overlap.js";
import { coordinateContractOwnerRepair } from "../../../../queue/functions/contract-owner-repair.js";
import { scrubSecretText } from "../../../../../shared/telemetry/functions/logging/scrub-secret-text.js";
import { stripVTControlCharacters } from "node:util";
import { repairInstructions } from "../test-failure-evidence.js";
// lib/domains/worker/functions/helpers/verdicts/fail.js

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  addDependency,
  countFailedJobs,
  getDependents,
  getJob,
  logEvent,
  rewireDependency,
  rewireDependencyChain,
  runInTransaction,
  updateJobStatus,
} from "../../../../queue/functions/index.js";
import { parseJobPayload } from "../../../../queue/functions/payload.js";
import { siblingJobScopePaths } from "../../../../queue/functions/file-locks.js";
import { normalizeProjectDir } from "../../../../runtime/functions/paths.js";
import { getDb } from "../../../../../shared/storage/functions/index.js";
import { isArtifactMode } from "../../../../artifacts/functions/index.js";
import { C } from "../../../../../shared/format/functions/colors.js";
import {
  hasWritableScope,
  normalizeHashRefHandoffPacket,
} from "../../../../handoff/functions/index.js";
import { jobLog } from "../../../../../shared/telemetry/functions/logging/logger.js";
import { getMaxFixChainDepth, getWiFailureThreshold } from "../../../../settings/functions/tunables.js";
import {
  buildFailureHistory as _buildFailureHistory,
  buildFixChainHistory as _buildFixChainHistory,
  buildIntermediateReportPayload as _buildIntermediateReportPayload,
  buildStructuredDataArtifactFixPlan as _buildStructuredDataArtifactFixPlan,
  _extractScopedPathsFromInstructions,
  inferGeneratedArtifactDeletionTargets as _inferGeneratedArtifactDeletionTargets,
  looksLikeStructuredDataRepoTransformRecovery as _looksLikeStructuredDataRepoTransformRecovery,
  mergeFixEditableScope as _mergeFixEditableScope,
  mergeUniquePaths as _mergeUniquePaths,
  measureConsecutiveFixChainDepth,
  normalizeFixTitle as _normalizeFixTitle,
  sanitizeScopedFixPaths as _sanitizeScopedFixPaths,
} from "../verdict-shared.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../../catalog/event.js";
import {
  PROVIDER_AFFINITY_ROUTES,
  providerForAffinityRoute,
} from "../../../../../shared/policies/functions/provider-affinity.js";
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../../../catalog/native-tools.js";
import { operationalCommandApprovalRequest } from "../../../../verification/functions/planner-test-command.js";
import { DEV_ROLE_JOB_TYPES } from "../../../../../catalog/job.js";

function _positiveFixEditTargets(instructions = "", paths = []) {
  const source = String(instructions || "").toLowerCase();
  const editRe = /\b(add|update|modify|edit|fix|implement|adjust|change|patch|repair|guard|harden)\b/i;
  const nonEditScopeRe = /\b(delete|remove|rollback|revert|restore|drop|prune|create|new file|generate|missing|does not exist)\b/i;
  return (Array.isArray(paths) ? paths : []).filter((filePath) => {
    const candidate = String(filePath || "").replace(/\\/g, "/").toLowerCase();
    if (!candidate) return false;
    let idx = source.indexOf(candidate);
    let matchedLength = candidate.length;
    if (idx < 0 && candidate.includes("/")) {
      const basename = path.posix.basename(candidate);
      idx = source.indexOf(basename);
      matchedLength = basename.length;
    }
    if (idx < 0) return false;
    const context = source.slice(Math.max(0, idx - 90), Math.min(source.length, idx + matchedLength + 90));
    return editRe.test(context) && !nonEditScopeRe.test(context);
  });
}

function _filterToInheritedScope(paths = [], inherited = []) {
  const allowed = new Set((Array.isArray(inherited) ? inherited : [])
    .map((entry) => String(entry || "").replace(/\\/g, "/"))
    .filter(Boolean));
  return (Array.isArray(paths) ? paths : [])
    .map((entry) => String(entry || "").replace(/\\/g, "/"))
    .filter((entry) => entry && allowed.has(entry));
}

function _canonicalizeInferredFixScope(inferred = {}, inherited = [], instructions = "") {
  const inheritedPaths = (Array.isArray(inherited) ? inherited : [])
    .map(_normalizeScopePath)
    .filter(Boolean);
  const byBasename = new Map();
  for (const inheritedPath of inheritedPaths) {
    const basename = path.posix.basename(inheritedPath);
    const matches = byBasename.get(basename) || [];
    matches.push(inheritedPath);
    byBasename.set(basename, matches);
  }
  const inheritedDirs = new Set();
  for (const inheritedPath of inheritedPaths) {
    let current = path.posix.dirname(inheritedPath);
    while (current && current !== ".") {
      inheritedDirs.add(current);
      const parent = path.posix.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const inferredPaths = [
    ...(Array.isArray(inferred.files_to_modify) ? inferred.files_to_modify : []),
    ...(Array.isArray(inferred.files_to_create) ? inferred.files_to_create : []),
  ].map(_normalizeScopePath).filter(Boolean);
  const source = String(instructions || "").toLowerCase();
  const contextualDirectoryFor = (candidate) => {
    const basename = path.posix.basename(candidate).toLowerCase();
    const candidateIndex = source.indexOf(basename);
    if (candidateIndex < 0) return null;
    const dirs = new Set();
    for (const fullPath of inferredPaths) {
      if (!fullPath.includes("/")) continue;
      const dir = path.posix.dirname(fullPath);
      if (!inheritedDirs.has(dir)) continue;
      const fullIndex = source.indexOf(fullPath.toLowerCase());
      if (fullIndex < 0 || fullIndex >= candidateIndex) continue;
      const between = source.slice(fullIndex + fullPath.length, candidateIndex);
      if (between.length <= 240 && /\b(?:corresponding|alongside|same directory|sibling)\b/.test(between)) {
        dirs.add(dir);
      }
    }
    return dirs.size === 1 ? [...dirs][0] : null;
  };
  const canonical = (rawPath) => {
    const candidate = _normalizeScopePath(rawPath);
    if (!candidate || candidate.includes("/")) return candidate;
    const matches = byBasename.get(candidate) || [];
    if (matches.length === 1) return matches[0];
    const contextualDir = contextualDirectoryFor(candidate);
    return contextualDir ? path.posix.join(contextualDir, candidate) : candidate;
  };

  const modify = [];
  const create = [];
  for (const rawPath of Array.isArray(inferred.files_to_modify) ? inferred.files_to_modify : []) {
    const candidate = canonical(rawPath);
    if (candidate) modify.push(candidate);
  }
  for (const rawPath of Array.isArray(inferred.files_to_create) ? inferred.files_to_create : []) {
    const candidate = canonical(rawPath);
    if (!candidate) continue;
    if (inheritedPaths.includes(candidate)) modify.push(candidate);
    else create.push(candidate);
  }
  return {
    files_to_modify: _mergeUniquePaths(modify),
    files_to_create: _mergeUniquePaths(create),
  };
}

// Paths inferred from assessor or test output are hints, not a plan. Drop a
// bare filename that only abbreviates a qualified path in the same text or
// does not exist at the repository root (it would be materialized there as an
// empty new file), and drop paths an unfinished sibling job of the work item
// still owns. Live case 2026-10-01 (WI 149): TypeScript output ("Property 'x'
// does not exist") turned every listed file into a creation target, including
// a bare tarot.js that became an empty root file the fix could never commit.
export function _resolveInferredFixScope(inferred = {}, {
  jobId = null,
  inherited = [],
  projectDir = null,
  diagnosticCwd = null,
  diagnosticPaths = [],
  siblingScopePaths = siblingJobScopePaths,
} = {}) {
  const isInternalPath = (value) => {
    const normalized = String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
    const first = normalized.split("/", 1)[0]?.toLowerCase();
    return first === ".posse"
      || first === ".posse-worktrees"
      || first === "posse-worktrees"
      || first?.startsWith(".posse-");
  };
  const inheritedSet = new Set((Array.isArray(inherited) ? inherited : []).map(_normalizeScopePath).filter(Boolean));
  const modifyIn = (Array.isArray(inferred.files_to_modify) ? inferred.files_to_modify : []).map(_normalizeScopePath).filter(Boolean);
  const createIn = (Array.isArray(inferred.files_to_create) ? inferred.files_to_create : []).map(_normalizeScopePath).filter(Boolean);
  // Only a qualified path in the same text proves a bare name abbreviates it.
  // A bare name matching exactly one inherited path canonicalizes to it; one
  // matching several inherited paths is dropped as ambiguous so the fix keeps
  // the whole inherited scope instead of guessing or materializing a root file.
  const qualifiedBasenames = new Set([...modifyIn, ...createIn]
    .filter((entry) => entry.includes("/"))
    .map((entry) => path.posix.basename(entry)));
  const inheritedBasenames = new Set([...inheritedSet].map((entry) => path.posix.basename(entry)));
  let root = projectDir;
  try { root ||= normalizeProjectDir(); } catch { root = null; }
  const dropped = [];
  const resolveHint = (entry) => {
    if (!root) return entry.startsWith("../") || path.isAbsolute(entry) ? null : entry;
    const matches = [...new Set(diagnosticPaths.filter((hint) => _normalizeScopePath(hint.reported_path) === entry).map((hint) => hint.path))];
    if (matches.length > 1) { dropped.push({ path: entry, reason: "ambiguous_diagnostic_path" }); return null; }
    const target = matches[0] || entry;
    if (path.win32.isAbsolute(target) && !path.isAbsolute(target)) {
      dropped.push({ path: entry, reason: "outside_repository" }); return null;
    }
    const absolute = matches.length === 1 ? path.resolve(root, target) : path.resolve(root, diagnosticCwd || ".", target);
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
      dropped.push({ path: entry, reason: "outside_repository" }); return null;
    }
    // Existing symlinks (including parents of proposed files) cannot confer
    // write scope outside the repository.
    let ancestor = absolute;
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    try {
      const realRelative = path.relative(fs.realpathSync(root), fs.realpathSync(ancestor));
      if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
        dropped.push({ path: entry, reason: "outside_repository" }); return null;
      }
    } catch { dropped.push({ path: entry, reason: "unresolved_path" }); return null; }
    return relative;
  };
  const keep = (entry) => {
    if (isInternalPath(entry)) {
      dropped.push({ path: entry, reason: "internal_runtime_path" });
      return false;
    }
    if (!entry.includes("/") && !inheritedSet.has(entry)
      && [...inheritedSet].filter((candidate) => path.posix.basename(candidate) === entry).length > 1) {
      dropped.push({ path: entry, reason: "ambiguous_basename" }); return false;
    }
    if (inheritedSet.has(entry) || entry.includes("/") || inheritedBasenames.has(entry)) return true;
    if (qualifiedBasenames.has(entry)) {
      dropped.push({ path: entry, reason: "abbreviates_qualified_path" });
      return false;
    }
    if (root && fs.existsSync(path.join(root, entry))) return true;
    dropped.push({ path: entry, reason: "unresolved_bare_filename" });
    return false;
  };
  let files_to_modify = modifyIn.map(resolveHint).filter(Boolean).filter(keep);
  let files_to_create = createIn.map(resolveHint).filter(Boolean).filter(keep);
  if (root) {
    const existingCreates = new Set(files_to_create.filter((entry) => {
      try { return fs.existsSync(path.resolve(root, entry)); } catch { return false; }
    }));
    if (existingCreates.size > 0) {
      files_to_modify = _mergeUniquePaths(files_to_modify, [...existingCreates]);
      files_to_create = files_to_create.filter((entry) => !existingCreates.has(entry));
    }
  }
  const extras = [...files_to_modify, ...files_to_create].filter((entry) => !inheritedSet.has(entry));
  let owned = new Set();
  if (jobId != null && extras.length > 0) {
    try { owned = siblingScopePaths(jobId, extras) || new Set(); } catch { owned = new Set(); }
  }
  if (owned.size > 0) {
    for (const entry of owned) dropped.push({ path: entry, reason: "owned_by_sibling_job" });
    files_to_modify = files_to_modify.filter((entry) => !owned.has(entry));
    files_to_create = files_to_create.filter((entry) => !owned.has(entry));
  }
  return {
    files_to_modify: _mergeUniquePaths(files_to_modify),
    files_to_create: _mergeUniquePaths(files_to_create),
    dropped,
  };
}

function _fixSatisfiabilityFingerprint({
  reasons = [],
  requiredPaths = [],
  modify = [],
  create = [],
  remove = [],
  roots = [],
  planGeneration = 1,
} = {}) {
  const normalized = {
    reasons: (Array.isArray(reasons) ? reasons : [reasons])
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    required_paths: [...new Set(requiredPaths.map(_normalizeScopePath).filter(Boolean))].sort(),
    scope: {
      modify: [...new Set(modify.map(_normalizeScopePath).filter(Boolean))].sort(),
      create: [...new Set(create.map(_normalizeScopePath).filter(Boolean))].sort(),
      delete: [...new Set(remove.map(_normalizeScopePath).filter(Boolean))].sort(),
      roots: [...new Set(roots.map(_normalizeScopePath).filter(Boolean))].sort(),
    },
    plan_generation: Number(planGeneration) || 1,
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

// What the operator reads when a fix would repeat an earlier one: the work,
// what keeps failing, and what each answer does. The fingerprint that
// detected the repeat is an internal identity and stays out of the prose.
export function repeatedFixQuestion({ job, verdict, proposedTitle, files = [] }) {
  const reasons = (Array.isArray(verdict?.reasons) ? verdict.reasons : [])
    .map((reason) => String(reason || "").trim()).filter(Boolean);
  const scope = [...new Set(files.map((file) => String(file || "").trim()).filter(Boolean))];
  // Include the runner's own evidence before the bounded assessor prose.
  // Strip terminal escapes and redact before truncating any credentials.
  const evidence = verdict?._deterministic_evidence;
  const detail = scrubSecretText(stripVTControlCharacters(String(evidence?.failure_summary || evidence?.output_tail || "")))
    .replace(/\s+/g, " ").trim().slice(0, 600);
  return [
    `The fix for "${String(job?.title || "this job").slice(0, 160)}" keeps failing the same way, so another automatic fix would only repeat it.`,
    "",
    ...(detail ? [`Test output — ${detail}`, ""] : []),
    reasons.length > 0 ? "What the assessor reports is still wrong:" : "The assessor gave no reasons for the failure.",
    ...reasons.slice(0, 6).map((reason) => `- ${reason.slice(0, 600)}`),
    ...(reasons.length > 6 ? [`- (+${reasons.length - 6} more)`] : []),
    ...(proposedTitle ? ["", `The fix it asked for again: ${String(proposedTitle).slice(0, 200)}`] : []),
    ...(scope.length > 0
      ? ["", `Files in the fix's scope: ${scope.slice(0, 8).join(", ")}${scope.length > 8 ? ` (+${scope.length - 8} more)` : ""}`]
      : []),
    "",
    "retry: try again, with new guidance that changes the approach. replan: send the work back to planning. "
      + "explicit_waiver: accept the work without this verification. fail: stop this work.",
  ].join("\n");
}

// A deterministic verification failure (scoped checks, frozen test) is the
// same failure whatever the assessor wrote after it. Its fingerprint uses the
// deterministic summary alone, so a fix chain that reproduces the identical
// failure is recognized as repeated instead of re-spawned on new prose.
const DETERMINISTIC_VERIFICATION_STATUSES = new Set(["scoped_checks_failed", "frozen_test_failed"]);

export function fixSatisfiabilityReasons(verdict = {}) {
  const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons : [];
  const status = String(verdict?.verification_status || "").toLowerCase();
  if (DETERMINISTIC_VERIFICATION_STATUSES.has(status)) {
    const identity = String(verdict?._deterministic_failure_identity || "").trim();
    if (identity) return [`${status}:${identity}`];
    if (reasons.length > 0) return [reasons[0]];
  }
  return reasons;
}

function _lineageHasFixFingerprint(job, fingerprint) {
  let cursor = job;
  const seen = new Set();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    const payload = parseJobPayload(cursor);
    if (payload?._fix_satisfiability_fingerprint === fingerprint) return true;
    cursor = cursor.parent_job_id ? getJob(cursor.parent_job_id) : null;
  }
  return false;
}

function _isImageArtifactRecovery({ taskMode = "code", needsImageGeneration = false, outputRoot = null } = {}) {
  if (taskMode === "image") return true;
  return !!outputRoot && !!needsImageGeneration && isArtifactMode(taskMode);
}

function _artifactProtocolConfigText({ fixInstructions = "", assessorFeedback = [], specPayload = {} } = {}) {
  return [
    fixInstructions,
    ...(Array.isArray(assessorFeedback) ? assessorFeedback : []),
    specPayload?.instructions || "",
    specPayload?.task_spec || "",
    ...(Array.isArray(specPayload?.success_criteria) ? specPayload.success_criteria : []),
    ...(Array.isArray(specPayload?.files_to_modify) ? specPayload.files_to_modify : []),
    ...(Array.isArray(specPayload?.files_to_create) ? specPayload.files_to_create : []),
  ].filter(Boolean).join("\n").replace(/\\/g, "/").toLowerCase();
}

function _looksLikeArtifactRoutingAdminIssue({ fixInstructions = "", assessorFeedback = [], specPayload = {} } = {}) {
  const text = _artifactProtocolConfigText({ fixInstructions, assessorFeedback, specPayload });
  if (!text) return false;
  const mentionsArtifactRouting = /artifact routing unavailable|no artifact protocol configured|artifact protocol|allowed_extensions|allowed_formats|task_mode\s*["'`:= -]*image/.test(text);
  const asksForRoutingRepair = /artifact routing unavailable|no artifact protocol configured|add(?:ing)?\s+(?:an?\s+)?["'`]?image["'`]?\s+entry|configure(?:d|s|ing)?\s+.*artifact|protocol config/.test(text);
  return mentionsArtifactRouting && asksForRoutingRepair;
}

function _isGenericArtifactRecovery({
  jobType = "",
  taskMode = "code",
  needsImageGeneration = false,
  outputRoot = null,
} = {}) {
  return jobType === "artificer"
    && !!outputRoot
    && isArtifactMode(taskMode)
    && !_isImageArtifactRecovery({ taskMode, needsImageGeneration, outputRoot });
}

function _buildGenericArtifactRecoveryPayload({
  job,
  fixInstructions,
  assessorFeedback,
  originalOutputRoot,
  originalSuccessCriteria,
  originalTaskSpec,
  originalTaskMode,
}) {
  const safeFeedback = Array.isArray(assessorFeedback) ? assessorFeedback : [];
  const safeInstructions = String(fixInstructions || safeFeedback.join("\n") || "Repair the artifact output.");
  return {
    original_job_id: job.id,
    original_title: job.title,
    task_mode: originalTaskMode,
    output_root: originalOutputRoot,
    task_spec: [
      "Repair the failed artifact deliverable using the configured output_root.",
      `Output root: ${originalOutputRoot}`,
      "The working directory is already output_root. When instructions mention `output_root/foo`, write `foo` directly inside the configured output_root; do not create a nested output_root directory and do not edit repository source files.",
      "",
      originalTaskSpec ? `ORIGINAL TASK:\n${originalTaskSpec}` : null,
      `REPAIR INSTRUCTIONS:\n${safeInstructions}`,
      safeFeedback.length > 0 ? `ASSESSOR FEEDBACK:\n${safeFeedback.join("\n")}` : null,
    ].filter(Boolean).join("\n"),
    instructions: safeInstructions,
    assessor_feedback: safeFeedback,
    files_to_modify: [],
    files_to_create: [],
    files_to_delete: [],
    create_roots: originalOutputRoot ? [originalOutputRoot] : [],
    success_criteria: Array.isArray(originalSuccessCriteria) ? originalSuccessCriteria : [],
    _artifact_recovery: true,
    _planner_set_files: true,
  };
}

export function buildImageArtifactRecoveryPayload(options) {
  return _buildImageArtifactRecoveryPayload(options);
}

export function buildArtifactRecoveryPayload(options) {
  return _buildGenericArtifactRecoveryPayload(options);
}

const IMAGE_FILE_NAME_RE = /[A-Za-z0-9_][A-Za-z0-9_.\/-]*\.(?:png|jpe?g|gif|webp|svg|avif)\b/giu;

export function imageFileBasenames(text) {
  const names = new Set();
  for (const match of String(text || "").matchAll(IMAGE_FILE_NAME_RE)) {
    const base = path.posix.basename(match[0].replace(/\\/g, "/"));
    if (base) names.add(base);
  }
  return names;
}

/**
 * An image job whose assessor fails only some named files has delivered
 * the rest. Failing the whole job held every good artifact behind the repair
 * (and a dead letter lost them all). The named files go to a repair scoped
 * to exactly those images and the job passes for the rest, so its promote
 * fires now for the accepted artifacts and defers the named ones to the
 * repair. Returns the pass verdict to apply, or null when the failure is
 * not a partial image deliverable.
 */
export function acceptPartialImageDeliverable(job, verdict, ctx, { projectDir = null } = {}) {
  if (!job || String(verdict?.verdict || "").toLowerCase() !== "fail") return null;
  const payload = parseJobPayload(job);
  const outputRoot = String(payload?.output_root || "").trim();
  if (!_isImageArtifactRecovery({
    taskMode: payload?.task_mode || "code",
    needsImageGeneration: payload?.needs_image_generation === true,
    outputRoot,
  })) return null;
  const spec = (Array.isArray(verdict.spawn_jobs) ? verdict.spawn_jobs : [])
    .find((entry) => !entry?.job_type || entry.job_type === "fix");
  if (!spec) return null;
  const reasons = Array.isArray(verdict.reasons) ? verdict.reasons : [];
  const instructions = String(spec.payload?.instructions || reasons.join("\n"));
  // Only the fix instructions name the files to repair; the reasons also
  // name the files that passed.
  const named = imageFileBasenames(instructions);
  if (named.size === 0) return null;
  const rootAbs = path.isAbsolute(outputRoot) ? outputRoot : path.resolve(projectDir || process.cwd(), outputRoot);
  let existing;
  try {
    existing = fs.readdirSync(rootAbs).filter((name) => imageFileBasenames(name).has(name)).sort();
  } catch {
    return null;
  }
  const repairScope = Array.isArray(payload._repair_image_names)
    ? new Set(payload._repair_image_names)
    : null;
  // Legacy repairs without a recorded scope cannot prove incremental progress.
  if (payload._image_artifact_recovery && !repairScope) return null;
  if (repairScope && [...named].some((name) => !repairScope.has(name))) return null;
  const accepted = existing.filter((name) => !named.has(name) && (!repairScope || repairScope.has(name)));
  if (accepted.length === 0) return null;
  const repairNames = [...named].sort();
  const repairPayload = _buildImageArtifactRecoveryPayload({
    job,
    fixInstructions: [
      instructions,
      `Only these files need work: ${repairNames.join(", ")}. The other files in the output root are accepted deliverables; do not regenerate, rename or modify them.`,
    ].join("\n"),
    assessorFeedback: reasons,
    originalCreateFiles: [],
    originalCreateRoots: Array.isArray(payload.create_roots) ? payload.create_roots : [],
    originalFiles: [],
    originalOutputRoot: outputRoot,
    originalSuccessCriteria: Array.isArray(payload.success_criteria) ? payload.success_criteria : [],
    originalTaskSpec: payload.task_spec || payload.instructions || "",
    specPayload: spec.payload || {},
  });
  if (ctx.claimPartialDeliverable && !ctx.claimPartialDeliverable()) return null;
  const repairJob = ctx.spawnFromAssessor("failed", "artificer", {
    work_item_id: job.work_item_id,
    title: `Image artifact repair (${repairNames.length}): ${repairNames.slice(0, 3).join(", ")}${repairNames.length > 3 ? ", …" : ""}`.slice(0, 200),
    parent_job_id: job.id,
    priority: job.priority,
    model_tier: job.model_tier,
    reasoning_effort: job.reasoning_effort,
    skills: job.skills || null,
    payload_json: JSON.stringify({
      ...repairPayload,
      _repair_image_names: repairNames,
      _partial_deliverable_repair_for: job.id,
      ...(payload.oneshot_origin ? { oneshot_origin: true } : {}),
    }),
  });
  if (Array.isArray(ctx.spawnedJobs)) ctx.spawnedJobs.push(repairJob);
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.JOB_PARTIAL_DELIVERABLE_ACCEPTED,
    actor_type: EVENT_ACTORS.ASSESSOR,
    message: `Accepted ${accepted.length} delivered artifact(s); ${repairNames.length} routed to repair #${repairJob.id}: ${repairNames.join(", ")}`,
    event_json: JSON.stringify({ accepted, repair_names: repairNames, repair_job_id: repairJob.id }),
  });
  ctx.emitLog?.(`${C.yellow}[assessor] PARTIAL${C.reset} WI#${job.work_item_id} job #${job.id}: ${accepted.length} artifact(s) accepted, ${repairNames.length} to repair #${repairJob.id}`);
  return {
    ...verdict,
    verdict: "pass",
    reasons: [
      `Partial deliverable accepted: ${accepted.length} artifact(s) delivered; ${repairNames.length} routed to repair #${repairJob.id} (${repairNames.join(", ")}).`,
      ...reasons,
    ],
    spawn_jobs: [],
    _partial_deliverable: { accepted, repair_names: repairNames, repair_job_id: repairJob.id },
  };
}

function _buildImageArtifactRecoveryPayload({
  job,
  fixInstructions,
  assessorFeedback,
  originalCreateFiles,
  originalCreateRoots,
  originalFiles,
  originalOutputRoot,
  originalSuccessCriteria,
  originalTaskSpec,
  specPayload = {},
}) {
  const safeFeedback = Array.isArray(assessorFeedback) ? assessorFeedback : [];
  const safeInstructions = String(fixInstructions || safeFeedback.join("\n") || "Repair the image artifact output.");
  const outputRootLine = originalOutputRoot ? `Output root: ${originalOutputRoot}` : "Output root: use the configured output_root.";
  const sourcePayload = parseJobPayload(job);
  const repairNames = sourcePayload._repair_image_names;
  return {
    original_job_id: job.id,
    original_title: job.title,
    task_mode: "image",
    output_root: originalOutputRoot,
    needs_image_generation: true,
    task_spec: [
      "Repair the failed image artifact deliverables using the configured image-generation route.",
      outputRootLine,
      "",
      "IMAGE ROUTE REQUIREMENT:",
      "- Use the built-in `generate_image` tool for each required image that must be created or replaced.",
      "- Do not create Python/Pillow scripts, JavaScript/canvas helpers, shell scripts, SVG source files, Markdown notes, disabled helpers, or any other sidecar files in output_root.",
      "- output_root must contain only the final image deliverables when the job finishes.",
      "- If `generate_image` is unavailable or cannot complete the requested assets, report BLOCKED or PARTIAL in ARTIFICER RESULT instead of synthesizing images with code.",
      "",
      originalTaskSpec ? `ORIGINAL TASK:\n${originalTaskSpec}` : null,
      `REPAIR INSTRUCTIONS:\n${safeInstructions}`,
      safeFeedback.length > 0 ? `ASSESSOR FEEDBACK:\n${safeFeedback.join("\n")}` : null,
    ].filter(Boolean).join("\n"),
    instructions: safeInstructions,
    assessor_feedback: safeFeedback,
    files_to_modify: Array.isArray(specPayload.files_to_modify) && specPayload.files_to_modify.length > 0
      ? specPayload.files_to_modify
      : originalFiles,
    files_to_create: Array.isArray(specPayload.files_to_create) && specPayload.files_to_create.length > 0
      ? specPayload.files_to_create
      : originalCreateFiles,
    create_roots: _mergeUniquePaths(
      originalCreateRoots,
      Array.isArray(specPayload.create_roots) ? specPayload.create_roots : [],
      originalOutputRoot ? [originalOutputRoot] : [],
    ),
    success_criteria: Array.isArray(specPayload.success_criteria) && specPayload.success_criteria.length > 0
      ? specPayload.success_criteria
      : originalSuccessCriteria,
    _image_artifact_recovery: true,
    ...(sourcePayload.image_provider ? { image_provider: sourcePayload.image_provider } : {}),
    ...(sourcePayload.image_model ? { image_model: sourcePayload.image_model } : {}),
    ...(Array.isArray(repairNames) ? { _repair_image_names: repairNames } : {}),
  };
}

function _buildMarkFailed(job, ctx) {
  // Idempotent failure mark. First call honors ctx.updateJobStatus (which
  // carries the lease token); subsequent calls within this verdict handler
  // are no-ops via the closed-over flag.
  let failedMarked = false;
  return () => {
    if (failedMarked) return true;
    failedMarked = typeof ctx.updateJobStatus === "function"
      ? ctx.updateJobStatus("failed")
      : updateJobStatus(job.id, "failed");
    return failedMarked;
  };
}

function _shouldRerouteZeroScopeCodeRecovery(job, currentPayload, desiredOutputs) {
  return DEV_ROLE_JOB_TYPES.has(job.job_type)
    && (currentPayload.task_mode || "code") === "code"
    && !hasWritableScope(currentPayload)
    && desiredOutputs.includes("repo");
}

function _spawnZeroScopeReportRecovery({ job, ctx, log, spawnFromAssessor, spawnedJobs, desiredOutputs }) {
  const reportJob = spawnFromAssessor("failed", "artificer", {
    work_item_id: job.work_item_id,
    title: `Report: ${job.title.slice(0, 80)}`,
    parent_job_id: job.id,
    priority: job.priority,
    model_tier: job.model_tier,
    reasoning_effort: job.reasoning_effort,
    payload_json: JSON.stringify(_buildIntermediateReportPayload(job, desiredOutputs)),
  });
  spawnedJobs.push(reportJob);
  log(`${C.yellow}[assessor]${C.reset} rerouted zero-scope code recovery to artificer/report #${reportJob.id}`);
  jobLog("FIX_SPAWNED", { wi: job.work_item_id, job: reportJob.id, detail: `for failed #${job.id}  zero-scope code task rerouted to intermediate report` });

  for (const dep of getDependents(job.id)) {
    rewireDependency(dep.job_id, job.id, reportJob.id, dep.dependency_kind);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: dep.job_id,
      event_type: EVENT_TYPES.JOB_DEPENDENCY_REWIRED,
      actor_type: EVENT_ACTORS.ASSESSOR,
      message: `Dependency rewired: #${dep.job_id} dep on failed #${job.id} replaced with report #${reportJob.id}`,
    });
  }
}

function _escalateWiFailureThreshold({ job, verdict, failedCount, threshold, log, spawnFromAssessor, spawnedJobs }) {
  const failureHistory = _buildFailureHistory(job.work_item_id);
  const escalationJob = spawnFromAssessor("failed", "human_input", {
    work_item_id: job.work_item_id,
    title: `Escalation: WI#${job.work_item_id} has ${failedCount} failures`,
    parent_job_id: job.id,
    priority: "urgent",
    model_tier: "cheap",
    payload_json: JSON.stringify({
      original_job_id: job.id,
      gate_kind: "failure_threshold_exhausted",
      review_type: "failure_threshold_exhausted",
      question_kind: "failure_threshold_exhausted",
      choices: WORK_ITEM_QUESTION_CHOICE_IDS.blocked_recovery,
      verification_failure_class: verdict._verification_failure_class || null,
      questions: [
        `Work item has ${failedCount} failed dev/fix jobs and needs a terminal recovery decision.\n\nLatest failure: "${job.title}"\nAssessor reasons: ${verdict.reasons.join("; ")}\n\n--- FULL FAILURE HISTORY ---\n${failureHistory}`,
      ],
      context: `Automatic escalation: failure threshold (${failedCount}/${threshold}) exceeded. Choose retry, replan, skip, explicit_waiver, or fail. An explicit waiver records that failed verification was intentionally accepted; no ordinary pass is available.`,
    }),
  });
  spawnedJobs.push(escalationJob);
  for (const dep of getDependents(job.id)) {
    rewireDependency(dep.job_id, job.id, escalationJob.id, dep.dependency_kind);
  }
  log(`${C.yellow}[assessor]${C.reset} WI#${job.work_item_id} failure threshold (${failedCount}/${threshold})  escalated #${escalationJob.id}`);
  jobLog("ESCALATED", { wi: job.work_item_id, job: job.id, detail: `${failedCount} failures  spawned human_input #${escalationJob.id}. Reasons: ${verdict.reasons.slice(0, 2).join("; ").slice(0, 120)}` });

  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.WORK_ITEM_ESCALATION,
    actor_type: EVENT_ACTORS.ASSESSOR,
    message: `Failure threshold (${threshold}) reached  escalated to human, fix spawning blocked`,
  });
}

function _escalateFixChainDepth({ job, verdict, fixChainDepth, maxFixChainDepth, log, spawnFromAssessor, spawnedJobs }) {
  const chainMsg = `Fix chain depth ${fixChainDepth} reached (max ${maxFixChainDepth})  escalating to human`;
  log(`${C.yellow}[assessor]${C.reset} WI#${job.work_item_id} job #${job.id}: ${chainMsg}`);

  const chainHistory = _buildFixChainHistory(job);
  const chainEscalation = spawnFromAssessor("failed", "human_input", {
    work_item_id: job.work_item_id,
    title: `Fix chain limit: ${job.title.slice(0, 70)}`,
    parent_job_id: job.id,
    priority: "high",
    model_tier: "cheap",
    payload_json: JSON.stringify({
      original_job_id: job.id,
      gate_kind: "fix_chain_exhausted",
      review_type: "fix_chain_exhausted",
      question_kind: "fix_chain_exhausted",
      choices: WORK_ITEM_QUESTION_CHOICE_IDS.blocked_recovery,
      verification_failure_class: verdict._verification_failure_class || null,
      questions: [
        `Job "${job.title}" has been through ${fixChainDepth} fix cycles and is still failing.\n\nLatest assessor reasons: ${verdict.reasons.join("; ")}\n\n--- FIX CHAIN HISTORY ---\n${chainHistory}`,
      ],
      context: `Fix chain: ${fixChainDepth} deep. Choose retry, replan, skip, explicit_waiver, or fail. An explicit waiver records that failed verification was intentionally accepted; no ordinary pass is available.`,
    }),
  });
  spawnedJobs.push(chainEscalation);
  jobLog("ESCALATED", { wi: job.work_item_id, job: job.id, detail: `fix chain depth ${fixChainDepth}  spawned human_input #${chainEscalation.id}. Reasons: ${verdict.reasons.slice(0, 2).join("; ").slice(0, 120)}` });

  for (const dep of getDependents(job.id)) {
    rewireDependency(dep.job_id, job.id, chainEscalation.id, dep.dependency_kind);
  }

  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.JOB_FIX_CHAIN_ESCALATION,
    actor_type: EVENT_ACTORS.ASSESSOR,
    message: chainMsg,
  });
}

function _extractOriginalPayloadContext(job) {
  const origPayload = parseJobPayload(job);
  const rootJobId = Number.isSafeInteger(Number(origPayload.root_job_id))
    ? Number(origPayload.root_job_id)
    : Number.isSafeInteger(Number(origPayload.original_job_id))
      ? Number(origPayload.original_job_id)
      : job.id;
  const rootTitle = String(origPayload.root_title || origPayload.original_title || job.title || "");
  const originalFiles = Array.isArray(origPayload.files_to_modify) ? origPayload.files_to_modify : [];
  const originalCreateFiles = Array.isArray(origPayload.files_to_create) ? origPayload.files_to_create : [];
  const originalDeleteFiles = Array.isArray(origPayload.files_to_delete) ? origPayload.files_to_delete : [];
  let originalCreateRoots = Array.isArray(origPayload.create_roots) ? origPayload.create_roots : [];
  const originalSuccessCriteria = Array.isArray(origPayload.root_success_criteria)
    ? origPayload.root_success_criteria
    : Array.isArray(origPayload.success_criteria)
      ? origPayload.success_criteria
      : [];
  const originalTaskSpec = String(
    origPayload.root_task_spec
    || origPayload.original_task_spec
    || origPayload.task_spec
    || origPayload.instructions
    || "",
  );
  let rootBaseCommit = String(origPayload.root_base_commit || origPayload.commit_base_hash || "").trim() || null;
  if (!rootBaseCommit && Number.isSafeInteger(rootJobId) && rootJobId > 0) {
    try {
      rootBaseCommit = String(getDb().prepare(`
        SELECT commit_base_hash
        FROM job_attempts
        WHERE job_id = ? AND commit_base_hash IS NOT NULL AND TRIM(commit_base_hash) != ''
        ORDER BY attempt_number, id
        LIMIT 1
      `).get(rootJobId)?.commit_base_hash || "").trim() || null;
    } catch {
      rootBaseCommit = null;
    }
  }
  const origTaskMode = origPayload.task_mode || "code";
  const origOutputRoot = origPayload.output_root || null;
  const origNeedsImageGen = !!origPayload.needs_image_generation;
  const origPlannerSetFiles = !!origPayload._planner_set_files;
  const origOneshotOrigin = origPayload.oneshot === true || origPayload.oneshot_origin === true;
  const originalTestCommand = typeof origPayload.test_command === "string"
    ? origPayload.test_command.trim()
    : "";
  const origTaskAbTestCommand = origPayload._task_ab_test_command === true && !!originalTestCommand;
  // The compile-time stamp marks an undeclared-runner Node command as
  // operational; a declared runner has none and is still inherited.
  const originalOperationalCommand = !origTaskAbTestCommand
    ? operationalCommandApprovalRequest(originalTestCommand, { compiledApproval: origPayload._operational_command_approval_required })
    : null;
  // Exact operational approval is deliberately job-scoped. Passing its command
  // text to a descendant without a fresh gate turns it back into a rejected
  // planner test; passing the approval itself would silently broaden authority.
  const inheritableTestCommand = originalOperationalCommand ? "" : originalTestCommand;
  const originalDevBrief = origPayload.dev_brief && typeof origPayload.dev_brief === "object"
    ? origPayload.dev_brief
    : null;
  const originalHashRefPacket = origPayload.hash_ref_packet && typeof origPayload.hash_ref_packet === "object"
    ? origPayload.hash_ref_packet
    : originalDevBrief?.hash_ref_packet && typeof originalDevBrief.hash_ref_packet === "object"
      ? originalDevBrief.hash_ref_packet
      : null;
  if (isArtifactMode(origTaskMode) && origOutputRoot) {
    originalCreateRoots = _mergeUniquePaths(originalCreateRoots, [origOutputRoot]);
  }
  return {
    rootJobId, rootTitle, rootBaseCommit,
    originalFiles, originalCreateFiles, originalDeleteFiles, originalCreateRoots,
    originalSuccessCriteria, originalTaskSpec,
    origTaskMode, origOutputRoot, origNeedsImageGen, origPlannerSetFiles,
    origOneshotOrigin, originalTestCommand: inheritableTestCommand, origTaskAbTestCommand,
    originalDevBrief, originalHashRefPacket,
    originalCheckIds: origPayload.verification_check_ids,
    originalTestsToRun: Array.isArray(origPayload.tests_to_run) ? origPayload.tests_to_run : null,
    originalWriteTests: origPayload.write_tests === true,
    verificationPlanInvalid: origPayload._verification_plan_invalid && typeof origPayload._verification_plan_invalid === "object"
      ? origPayload._verification_plan_invalid
      : null,
  };
}

// Evidence selectors the assessor cited for its defect claims. The fix route
// forwards them so the fixer opens the exact lines; the replan route forwards
// the same set so the replanning planner does not rediscover them.
export function assessorEvidenceSelectors(claims = []) {
  const selectors = [];
  const seen = new Set();
  for (const claim of Array.isArray(claims) ? claims : []) {
    const detail = Array.isArray(claim) ? claim[1] : claim;
    for (const evidence of Array.isArray(detail?.evidence) ? detail.evidence : []) {
      const selector = typeof evidence === "string"
        ? evidence.trim()
        : String(evidence?.selector || "").trim();
      if (!selector || seen.has(selector)) continue;
      seen.add(selector);
      selectors.push(selector);
    }
  }
  return selectors;
}

function _fixHashRefPacket(originalPacket, assessorClaims = []) {
  const selectors = assessorEvidenceSelectors(assessorClaims);
  if (selectors.length === 0) return originalPacket || null;
  const source = originalPacket && typeof originalPacket === "object" ? originalPacket : {};
  const normalized = normalizeHashRefHandoffPacket({
    ...source,
    source: source.source || "assessor",
    lanes: {
      proof: Array.isArray(source?.lanes?.proof) ? source.lanes.proof : [],
      support: [
        ...(Array.isArray(source?.lanes?.support) ? source.lanes.support : []),
        ...selectors,
      ],
      decoy: Array.isArray(source?.lanes?.decoy) ? source.lanes.decoy : [],
    },
  }).packet;
  return normalized ? { ...source, ...normalized, lanes: normalized.lanes } : originalPacket || null;
}

function _normalizeScopePath(value) {
  return String(value || "").trim().replace(/\\/g, "/");
}

// One-shot lineage scope guard: a fix descended from a one-shot may keep the
// original file scope automatically, but any added modify/create/delete path
// or create root must be approved by a human before the fix can run.
function _oneshotFixScopeExpansions({
  origCtx,
  mergedFixModify,
  mergedFixCreate,
  mergedFixDelete,
  mergedFixRoots,
}) {
  const baselinePaths = new Set([
    ...origCtx.originalFiles,
    ...origCtx.originalCreateFiles,
    ...origCtx.originalDeleteFiles,
  ].map(_normalizeScopePath).filter(Boolean));
  const baselineRoots = new Set(origCtx.originalCreateRoots.map(_normalizeScopePath).filter(Boolean));

  const expansions = new Map();
  const record = (paths, kind, baseline) => {
    for (const raw of paths) {
      const candidate = _normalizeScopePath(raw);
      if (!candidate || baseline.has(candidate)) continue;
      const existing = expansions.get(candidate);
      if (existing) {
        if (!existing.kinds.includes(kind)) existing.kinds.push(kind);
      } else {
        expansions.set(candidate, { path: candidate, kinds: [kind] });
      }
    }
  };
  record(mergedFixModify, "modify", baselinePaths);
  record(mergedFixCreate, "create", baselinePaths);
  record(mergedFixDelete, "delete", baselinePaths);
  record(mergedFixRoots, "create_root", baselineRoots);
  return [...expansions.values()];
}

function _seedDefaultFixSpecIfMissing(verdict, job) {
  const hasSupportedFixSpec = verdict.spawn_jobs.some((spec) => !spec?.job_type || spec.job_type === "fix");
  if (!hasSupportedFixSpec) {
    verdict.spawn_jobs.push({
      job_type: "fix",
      title: _normalizeFixTitle(job.title),
      payload: { instructions: verdict.reasons.join("\n") },
    });
  }
}

function _dedupeSpawnSpecs(verdict) {
  // Dedup specs that would result in identical fix jobs. An assessor that
  // emits the same spec twice would otherwise spawn two redundant fixes and
  // wire both into every dependent's hard-dep list.
  const seen = new Set();
  verdict.spawn_jobs = verdict.spawn_jobs.filter((spec) => {
    const key = [
      spec?.job_type || "fix",
      (spec?.title || "").trim().toLowerCase(),
      (spec?.payload?.instructions || "").trim().toLowerCase(),
    ].join("\0");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function _spawnRecoveryJobsForVerdict({
  job, verdict, currentPayload, origCtx, ctx, log, spawnFromAssessor, spawnedJobs,
}) {
  const {
    rootJobId, rootTitle, rootBaseCommit,
    originalFiles, originalCreateFiles, originalDeleteFiles, originalCreateRoots,
    originalSuccessCriteria, originalTaskSpec,
    origTaskMode, origOutputRoot, origNeedsImageGen, origPlannerSetFiles,
    origOneshotOrigin, originalTestCommand, origTaskAbTestCommand,
    originalDevBrief, originalHashRefPacket, verificationPlanInvalid, originalTestsToRun, originalCheckIds, originalWriteTests,
  } = origCtx;
  // One-shot lineage marker survives every recovery spawn so later fixes and
  // file-request follow-ups keep the tightened one-shot policies.
  const oneshotPayloadFields = origOneshotOrigin ? { oneshot_origin: true } : {};

  const dependencyReplacementJobs = [];
  for (const spec of verdict.spawn_jobs) {
    if (spec.job_type !== "fix" && spec.job_type) {
      // Today only "fix" spawn specs are handled. A non-fix spec from the
      // assessor (e.g. "human_input") would otherwise be silently dropped,
      // leaving dependents blocked on the failed job. Log + emit an event
      // so the drop is at least visible until non-fix handlers exist.
      const skipMsg = `assessor returned spawn_job with unsupported job_type="${spec.job_type}"; skipped (only "fix" is implemented)`;
      try { log?.(`${C.yellow}[verdict] ${skipMsg}${C.reset}`); } catch { /* log best-effort */ }
      try {
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          event_type: EVENT_TYPES.ASSESSOR_SPAWN_JOB_SKIPPED,
          actor_type: EVENT_ACTORS.ASSESSOR,
          message: skipMsg,
          event_json: JSON.stringify({ skipped_job_type: spec.job_type }),
        });
      } catch { /* event logging best-effort */ }
      continue;
    }

    const fixInstructions = repairInstructions(verdict, spec.payload?.instructions);
    const explicitFixModify = _sanitizeScopedFixPaths(spec.payload?.files_to_modify, "spawn_jobs.files_to_modify");
    const explicitFixCreate = _sanitizeScopedFixPaths(spec.payload?.files_to_create, "spawn_jobs.files_to_create");
    const explicitFixRoots = Array.isArray(spec.payload?.create_roots) ? spec.payload.create_roots : [];
    const inheritedEditableScope = _mergeFixEditableScope(originalFiles, originalCreateFiles);
    const inferredFixScope = _resolveInferredFixScope(_canonicalizeInferredFixScope(
      _extractScopedPathsFromInstructions(fixInstructions),
      inheritedEditableScope,
      fixInstructions,
    ), { jobId: job.id, inherited: inheritedEditableScope,
      projectDir: verdict?._deterministic_evidence?.execution_root || null,
      diagnosticPaths: verdict?._deterministic_evidence?.diagnostic_paths || [] });
    if (inferredFixScope.dropped.length > 0) {
      log(`${C.yellow}[assessor]${C.reset} WI#${job.work_item_id} job #${job.id}: fix scope ignored ${inferredFixScope.dropped.length} inferred path(s): ${inferredFixScope.dropped.slice(0, 6).map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`);
    }
    const inferredFixModify = _positiveFixEditTargets(fixInstructions, inferredFixScope.files_to_modify);
    const inferredGeneratedDeletes = _inferGeneratedArtifactDeletionTargets(job, {
      ...currentPayload,
      fix_instructions: fixInstructions,
      assessor_feedback: verdict.reasons,
    });
    const inheritedExplicitModify = _filterToInheritedScope(explicitFixModify, inheritedEditableScope);
    const inheritedScopeSet = new Set(inheritedEditableScope.map(_normalizeScopePath));
    const requiredScopeExpansion = _mergeUniquePaths(explicitFixModify, inferredFixModify)
      .map(_normalizeScopePath)
      .filter((filePath) => filePath && !inheritedScopeSet.has(filePath));
    const mergedFixCreate = _mergeUniquePaths(originalCreateFiles, explicitFixCreate, inferredFixScope.files_to_create);
    const mergedFixDelete = _mergeUniquePaths(originalDeleteFiles, inferredGeneratedDeletes);
    const mergedFixModify = _mergeUniquePaths(
      inheritedEditableScope,
      inheritedExplicitModify,
      inferredFixModify,
      requiredScopeExpansion,
      mergedFixCreate,
    );
    const mergedFixRoots = _mergeUniquePaths(
      originalCreateRoots,
      explicitFixRoots,
      // Inferred files_to_create already grants each exact path. Promoting
      // their parent directories into create_roots broadens scheduler locks
      // and can deadlock otherwise-disjoint repair jobs under src/ or test/.
      (isArtifactMode(origTaskMode) && origOutputRoot) ? [origOutputRoot] : [],
    );

    if (_looksLikeStructuredDataRepoTransformRecovery({
      job,
      originalFiles,
      originalCreateFiles,
      taskSpec: originalTaskSpec,
      fixInstructions: spec.payload?.instructions || "",
      assessorFeedback: verdict.reasons,
    })) {
      const recoveryPlan = _buildStructuredDataArtifactFixPlan(job, {
        title: spec.title || job.title,
        fixInstructions: spec.payload?.instructions || verdict.reasons.join("\n"),
        assessorFeedback: verdict.reasons,
        originalFiles,
        originalCreateRoots: mergedFixRoots,
        originalSuccessCriteria,
      });
      const artifactFixJob = spawnFromAssessor("failed", "artificer", {
        work_item_id: job.work_item_id,
        title: recoveryPlan.artifactTitle,
        parent_job_id: job.id,
        priority: job.priority,
        model_tier: job.model_tier,
        reasoning_effort: job.reasoning_effort,
        skills: job.skills || null,
        payload_json: JSON.stringify({ ...recoveryPlan.artifactPayload, ...inheritRequirementContracts(currentPayload), ...oneshotPayloadFields }),
      });
      const promoteJob = spawnFromAssessor("failed", "promote", {
        work_item_id: job.work_item_id,
        title: recoveryPlan.promoteTitle,
        parent_job_id: job.id,
        priority: job.priority,
        model_tier: "cheap",
        reasoning_effort: "low",
        max_attempts: 2,
        payload_json: JSON.stringify({ ...recoveryPlan.promotePayload, ...oneshotPayloadFields }),
      });
      addDependency(promoteJob.id, artifactFixJob.id, "hard");
      spawnedJobs.push(artifactFixJob, promoteJob);
      dependencyReplacementJobs.push({ job: promoteJob, label: "promote" });

      log(`${C.yellow}[assessor]${C.reset} spawned structured-data recovery #${artifactFixJob.id} + promote #${promoteJob.id}`);
      jobLog("FIX_SPAWNED", {
        wi: job.work_item_id,
        job: artifactFixJob.id,
        detail: `structured-data recovery for failed #${job.id} via artificer #${artifactFixJob.id} + promote #${promoteJob.id}`,
      });
      continue;
    }

    if (_looksLikeArtifactRoutingAdminIssue({
      fixInstructions,
      assessorFeedback: verdict.reasons,
      specPayload: spec.payload || {},
    })) {
      const diagnostic = {
        failure_class: "artifact_routing_admin",
        actionability: "infrastructure",
        task_mode: origTaskMode,
        command: "posse admin",
        remediation: "Configure artifact routing for the task mode, then rerun the work item.",
        assessor_feedback: verdict.reasons,
      };
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.ARTIFACT_ROUTING_DIAGNOSTIC,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Artifact routing unavailable; run ${diagnostic.command}, configure ${origTaskMode} routing, then rerun`,
        event_json: JSON.stringify(diagnostic),
      });
      log(`${C.yellow}[assessor]${C.reset} artifact routing unavailable; recorded actionable diagnostic instead of acknowledgement-only human gate`);
      continue;
    }

    if (_isImageArtifactRecovery({
      taskMode: origTaskMode,
      needsImageGeneration: origNeedsImageGen,
      outputRoot: origOutputRoot,
    })) {
      const imagePayload = _buildImageArtifactRecoveryPayload({
        job,
        fixInstructions,
        assessorFeedback: verdict.reasons,
        originalCreateFiles: mergedFixCreate,
        originalCreateRoots: mergedFixRoots,
        originalFiles,
        originalOutputRoot: origOutputRoot,
        originalSuccessCriteria,
        originalTaskSpec,
        specPayload: spec.payload || {},
      });
      const imageJob = spawnFromAssessor("failed", "artificer", {
        work_item_id: job.work_item_id,
        title: `Image artifact repair: ${(spec.title || job.title).slice(0, 70)}`,
        parent_job_id: job.id,
        priority: job.priority,
        model_tier: job.model_tier,
        reasoning_effort: job.reasoning_effort,
        skills: job.skills || null,
        payload_json: JSON.stringify({ ...imagePayload, ...inheritRequirementContracts(currentPayload), ...oneshotPayloadFields }),
      });
      spawnedJobs.push(imageJob);
      dependencyReplacementJobs.push({ job: imageJob, label: "image artifact repair" });

      log(`${C.yellow}[assessor]${C.reset} rerouted image artifact recovery to artificer #${imageJob.id}: ${imageJob.title.slice(0, 60)}`);
      jobLog("FIX_SPAWNED", { wi: job.work_item_id, job: imageJob.id, detail: `image artifact recovery for failed #${job.id} via artificer route` });
      continue;
    }

    if (_isGenericArtifactRecovery({
      jobType: job.job_type,
      taskMode: origTaskMode,
      needsImageGeneration: origNeedsImageGen,
      outputRoot: origOutputRoot,
    })) {
      const artifactPayload = _buildGenericArtifactRecoveryPayload({
        job,
        fixInstructions,
        assessorFeedback: verdict.reasons,
        originalOutputRoot: origOutputRoot,
        originalSuccessCriteria,
        originalTaskSpec,
        originalTaskMode: origTaskMode,
      });
      const artifactJob = spawnFromAssessor("failed", "artificer", {
        work_item_id: job.work_item_id,
        title: `Artifact repair: ${(spec.title || job.title).slice(0, 70)}`,
        parent_job_id: job.id,
        priority: job.priority,
        model_tier: job.model_tier,
        reasoning_effort: job.reasoning_effort,
        skills: job.skills || null,
        payload_json: JSON.stringify({ ...artifactPayload, ...inheritRequirementContracts(currentPayload), ...oneshotPayloadFields }),
      });
      spawnedJobs.push(artifactJob);
      dependencyReplacementJobs.push({ job: artifactJob, label: "artifact repair" });

      log(`${C.yellow}[assessor]${C.reset} rerouted artifact recovery to artificer #${artifactJob.id}: ${artifactJob.title.slice(0, 60)}`);
      jobLog("FIX_SPAWNED", { wi: job.work_item_id, job: artifactJob.id, detail: `artifact recovery for failed #${job.id} via artificer route` });
      continue;
    }

    const fixFingerprint = _fixSatisfiabilityFingerprint({
      reasons: fixSatisfiabilityReasons(verdict),
      requiredPaths: requiredScopeExpansion,
      modify: mergedFixModify,
      create: mergedFixCreate,
      remove: mergedFixDelete,
      roots: mergedFixRoots,
      planGeneration: currentPayload.plan_generation || currentPayload._plan_generation || 1,
    });
    const fixHashRefPacket = _fixHashRefPacket(originalHashRefPacket, verdict._assessor_claims);
    const fixDevBrief = originalDevBrief
      ? {
          ...originalDevBrief,
          ...(fixHashRefPacket ? { hash_ref_packet: fixHashRefPacket } : {}),
        }
      : null;
    const fixPayload = {
      ...inheritRequirementContracts(currentPayload),
      original_job_id: job.id,
      original_title: job.title,
      root_job_id: rootJobId,
      root_title: rootTitle,
      root_task_spec: originalTaskSpec,
      root_success_criteria: originalSuccessCriteria,
      ...(rootBaseCommit ? { root_base_commit: rootBaseCommit } : {}),
      fix_instructions: fixInstructions,
      ...(currentPayload._plan_task_id ? { _plan_task_id: currentPayload._plan_task_id } : {}),
      ...(currentPayload._shared_contracts?.length ? { _shared_contracts: currentPayload._shared_contracts } : {}),
      ...(currentPayload._shared_plan_context ? { _shared_plan_context: currentPayload._shared_plan_context } : {}),
      assessor_feedback: verdict.reasons,
      original_task_spec: originalTaskSpec,
      ...(fixDevBrief ? { dev_brief: fixDevBrief } : {}),
      ...(fixHashRefPacket ? { hash_ref_packet: fixHashRefPacket } : {}),
      // A fix works in the repository its dev job worked in; the scope
      // below is relative to it (planning/functions/repository-split.js).
      ...(currentPayload.repository ? { repository: currentPayload.repository } : {}),
      files_to_modify: mergedFixModify,
      files_to_create: mergedFixCreate,
      ...(inferredFixScope.files_to_create.length > 0
        ? { _inferred_fix_files_to_create: inferredFixScope.files_to_create }
        : {}),
      files_to_delete: mergedFixDelete,
      create_roots: mergedFixRoots,
      task_mode: origTaskMode,
      output_root: origOutputRoot,
      needs_image_generation: origNeedsImageGen,
      success_criteria: originalSuccessCriteria,
      ...(originalTestCommand ? { test_command: originalTestCommand } : {}),
      ...(Array.isArray(originalCheckIds) ? { verification_check_ids: originalCheckIds } : {}),
      ...(originalTestsToRun ? { tests_to_run: originalTestsToRun } : {}),
      ...(originalWriteTests ? { write_tests: true } : {}),
      ...(origTaskAbTestCommand ? { _task_ab_test_command: true } : {}),
      ...(verificationPlanInvalid ? { _verification_plan_invalid: verificationPlanInvalid } : {}),
      ...(currentPayload.risk != null ? { risk: currentPayload.risk } : {}),
      ...(Array.isArray(currentPayload.risk_tags) ? { risk_tags: [...currentPayload.risk_tags] } : {}),
      ...(currentPayload._execution_policy && typeof currentPayload._execution_policy === "object"
        ? { _execution_policy: currentPayload._execution_policy }
        : {}),
      ...(currentPayload._assess_pass_confidence_floor != null
        ? { _assess_pass_confidence_floor: currentPayload._assess_pass_confidence_floor }
        : {}),
      _planner_set_files: origPlannerSetFiles,
      _fix_satisfiability_fingerprint: fixFingerprint,
      ...oneshotPayloadFields,
      // Fix jobs inherit the original scope as editable context; the
      // assessor verifies success after the fix, so don't require every
      // inherited file to be re-committed on each repair attempt.
      declared_output_contract: false,
    };
    const proposedFix = {
      work_item_id: job.work_item_id,
      job_type: "fix",
      title: _normalizeFixTitle(spec.title || job.title),
      parent_job_id: job.id,
      priority: job.priority,
      provider: providerForAffinityRoute(
        job,
        "fix",
        PROVIDER_AFFINITY_ROUTES.REPAIR_CONTINUATION,
      ),
      model_tier: "standard",
      reasoning_effort: job.reasoning_effort,
      skills: job.skills || null,
      payload_json: fixPayload,
    };

    if (_lineageHasFixFingerprint(job, fixFingerprint)) {
      const repeatedGate = spawnFromAssessor("failed", "human_input", {
        work_item_id: job.work_item_id,
        title: `Repeated fix chain: ${job.title.slice(0, 70)}`,
        parent_job_id: job.id,
        priority: "high",
        model_tier: "cheap",
        payload_json: JSON.stringify({
          original_job_id: job.id,
          gate_kind: "fix_chain_exhausted",
          review_type: "fix_chain_exhausted",
          question_kind: "fix_chain_exhausted",
          choices: WORK_ITEM_QUESTION_CHOICE_IDS.blocked_recovery,
          questions: [repeatedFixQuestion({
            job, verdict, proposedTitle: proposedFix.title,
            files: [...mergedFixModify, ...mergedFixCreate, ...mergedFixDelete],
          })],
          context: "An earlier fix in this chain already failed for these same reasons on these same files, so Posse did not queue another identical fix.",
          fix_satisfiability_fingerprint: fixFingerprint,
        }),
      });
      spawnedJobs.push(repeatedGate);
      dependencyReplacementJobs.push({ job: repeatedGate, label: "fix-chain review" });
      log(`${C.yellow}[assessor]${C.reset} repeated fix fingerprint; opened human gate #${repeatedGate.id} instead of another fix`);
      continue;
    }

    if (requiredScopeExpansion.length > 0) {
      const coordinated = coordinateContractOwnerRepair({ job, paths: requiredScopeExpansion, proposedFix,
        spawn: (spec) => spawnFromAssessor("failed", "fix", spec) });
      if (coordinated) {
        spawnedJobs.push(coordinated.repair, coordinated.continuation);
        dependencyReplacementJobs.push({ job: coordinated.continuation, label: "contract consumer repair" });
        log(`${C.yellow}[assessor]${C.reset} producer #${coordinated.repair.id} repairs its contract before consumer #${coordinated.continuation.id}`);
        continue;
      }
      const scopeGate = spawnFromAssessor("failed", "human_input", {
        work_item_id: job.work_item_id,
        title: `Approve fix scope: ${requiredScopeExpansion.slice(0, 3).join(", ")}${requiredScopeExpansion.length > 3 ? ` (+${requiredScopeExpansion.length - 3})` : ""}`,
        parent_job_id: job.id,
        priority: "high",
        model_tier: "cheap",
        payload_json: JSON.stringify({
          original_job_id: job.id,
          gate_kind: "file_scope_approval",
          review_type: "file_scope_approval",
          questions: [
            [
              `The assessor's proposed fix requires existing path(s) outside the current writable scope:`,
              ...requiredScopeExpansion.map((filePath) => `- ${filePath}`),
              "",
              "Approve to create the staged fix with these exact paths, or reject to stop the repair chain.",
            ].join("\n"),
          ],
          context: `The fix for "${String(job.title || "").slice(0, 120)}" cannot be queued until these paths are approved: its current scope does not include them.`,
          file_requests: requiredScopeExpansion.map((filePath) => ({
            path: filePath,
            reason: "assessor-required existing path outside inherited fix scope",
            risk: "high",
          })),
          proposed_fix: proposedFix,
          fix_satisfiability_fingerprint: fixFingerprint,
        }),
      });
      spawnedJobs.push(scopeGate);
      dependencyReplacementJobs.push({ job: scopeGate, label: "fix-scope review" });
      log(`${C.yellow}[assessor]${C.reset} staged fix behind scope approval #${scopeGate.id}; no fix job was enqueued`);
      continue;
    }

    const oneshotScopeExpansions = origOneshotOrigin
      ? _oneshotFixScopeExpansions({ origCtx, mergedFixModify, mergedFixCreate, mergedFixDelete, mergedFixRoots })
      : [];

    const fixJob = spawnFromAssessor("failed", "fix", {
      work_item_id: job.work_item_id,
      title: proposedFix.title,
      parent_job_id: job.id,
      priority: job.priority,
      provider: providerForAffinityRoute(
        job,
        "fix",
        PROVIDER_AFFINITY_ROUTES.REPAIR_CONTINUATION,
      ),
      model_tier: "standard",
      reasoning_effort: job.reasoning_effort,
      skills: job.skills || null,
      payload_json: JSON.stringify(fixPayload),
    });
    spawnedJobs.push(fixJob);
    dependencyReplacementJobs.push({ job: fixJob, label: "fix" });

    if (oneshotScopeExpansions.length > 0) {
      // A one-shot's machine-derived scope was exactly one file. Same-file
      // fixes run automatically; a fix that adds paths or create roots is a
      // scope expansion and must be human-approved. Rejection cancels the
      // gated fix (dependents of the human job); approval releases it.
      const expansionDesc = oneshotScopeExpansions
        .map((entry) => `- ${entry.path} (${entry.kinds.join(", ")})`)
        .join("\n");
      const gateJob = spawnFromAssessor("failed", "human_input", {
        work_item_id: job.work_item_id,
        title: `Approve one-shot fix scope: ${oneshotScopeExpansions.slice(0, 3).map((entry) => entry.path).join(", ")}${oneshotScopeExpansions.length > 3 ? ` (+${oneshotScopeExpansions.length - 3})` : ""}`,
        parent_job_id: job.id,
        priority: "high",
        model_tier: "cheap",
        payload_json: JSON.stringify({
          original_job_id: job.id,
          question_kind: "file_scope_approval",
          choices: WORK_ITEM_QUESTION_CHOICE_IDS.file_scope_approval,
          questions: [
            [
              `Fix #${fixJob.id} descends from one-shot job #${job.id} ("${job.title}") but expands beyond the original one-file scope:`,
              expansionDesc,
              `Original one-shot scope: ${[...origCtx.originalFiles, ...origCtx.originalCreateFiles].join(", ") || "(none)"}`,
              `Reply with "approve" to let the expanded fix run or "reject" to cancel it.`,
            ].join("\n"),
          ],
          context: `One-shot lineage scope gate for fix #${fixJob.id}; assessor feedback: ${verdict.reasons.join("; ").slice(0, 500)}`,
          file_requests: oneshotScopeExpansions.map((entry) => ({
            path: entry.path,
            reason: `one-shot fix scope expansion (${entry.kinds.join(", ")})`,
            risk: "high",
          })),
        }),
      });
      addDependency(fixJob.id, gateJob.id, "hard");
      spawnedJobs.push(gateJob);

      log(`${C.yellow}[assessor]${C.reset} gated one-shot fix #${fixJob.id} on scope approval #${gateJob.id} (${oneshotScopeExpansions.length} added path(s))`);
      logEvent({
        work_item_id: job.work_item_id,
        job_id: fixJob.id,
        event_type: EVENT_TYPES.ONESHOT_FIX_SCOPE_GATED,
        actor_type: EVENT_ACTORS.ASSESSOR,
        message: `One-shot fix #${fixJob.id} scope expansion gated behind human approval #${gateJob.id}`,
        event_json: JSON.stringify({
          fix_job_id: fixJob.id,
          human_job_id: gateJob.id,
          original_scope: [...origCtx.originalFiles, ...origCtx.originalCreateFiles],
          expansions: oneshotScopeExpansions,
        }),
      });
    }

    log(`${C.yellow}[assessor]${C.reset} spawned fix #${fixJob.id}: ${fixJob.title.slice(0, 60)}`);
    jobLog("FIX_SPAWNED", { wi: job.work_item_id, job: fixJob.id, detail: `for failed #${job.id}  ${(verdict.reasons[0] || "").slice(0, 100)}` });
  }
  return dependencyReplacementJobs;
}

function _rewireDependentsToReplacements({ job, dependentsSnapshot, dependencyReplacementJobs }) {
  if (dependencyReplacementJobs.length === 0) return;

  const replacementIds = dependencyReplacementJobs.map((entry) => entry.job.id);
  const replacementSummary = dependencyReplacementJobs
    .map((entry) => `${entry.label} #${entry.job.id}`)
    .join(", ");
  const replacementById = new Map(dependencyReplacementJobs.map((entry) => [entry.job.id, entry]));
  for (const dep of dependentsSnapshot) {
    const result = rewireDependencyChain(dep.job_id, job.id, replacementIds, dep.dependency_kind, { returnDetails: true });
    if (result.rewired) {
      const insertedSummary = result.inserted
        .map((replacementId) => {
          const entry = replacementById.get(replacementId);
          return entry ? `${entry.label} #${entry.job.id}` : `#${replacementId}`;
        })
        .join(", ");
      logEvent({
        work_item_id: job.work_item_id,
        job_id: dep.job_id,
        event_type: EVENT_TYPES.JOB_DEPENDENCY_REWIRED,
        actor_type: EVENT_ACTORS.ASSESSOR,
        message: `Dependency rewired: #${dep.job_id} dep on failed #${job.id} replaced with ${insertedSummary}`,
        event_json: JSON.stringify({ replacements: result.inserted, skipped: result.skipped }),
      });
    } else {
      logEvent({
        work_item_id: job.work_item_id,
        job_id: dep.job_id,
        event_type: EVENT_TYPES.JOB_DEPENDENCY_REWIRE_FAILED,
        actor_type: EVENT_ACTORS.ASSESSOR,
        message: `Dependency rewire failed: #${dep.job_id} remains dependent on failed #${job.id}; attempted replacements ${replacementSummary}`,
        event_json: JSON.stringify({ replacements: replacementIds, skipped: result.skipped }),
      });
    }
  }
}

export function handle(job, verdict, ctx) {
  const { emitLog: log, spawnedJobs, spawnFromAssessor, reasonBrief, isFromSuggestion, desiredOutputs } = ctx;
  // Wrap the whole verdict body so fix-job spawning, dependency rewiring,
  // and the status update commit atomically. A crash mid-flow could otherwise
  // leave dependents pointing at jobs that don't exist (or at the original
  // failed job with replacements only partly wired).
  runInTransaction(() => {
    const markFailed = _buildMarkFailed(job, ctx);
    log(`${C.yellow}[assessor] FAIL${C.reset} WI#${job.work_item_id} job #${job.id}: ${job.title}${reasonBrief}`);

    const currentPayload = parseJobPayload(job);
    const failedCount = countFailedJobs(job.work_item_id) + 1;
    if (!markFailed()) return;

    // Phase 1: zero-scope code job with repo output → reroute to artificer report.
    if (_shouldRerouteZeroScopeCodeRecovery(job, currentPayload, desiredOutputs)) {
      _spawnZeroScopeReportRecovery({ job, ctx, log, spawnFromAssessor, spawnedJobs, desiredOutputs });
      markFailed();
      return;
    }

    // Phase 2: too many failures for this WI → escalate to human_input.
    const wiFailureThreshold = getWiFailureThreshold();
    if (!isFromSuggestion && failedCount >= wiFailureThreshold) {
      _escalateWiFailureThreshold({
        job, verdict, failedCount, threshold: wiFailureThreshold,
        log, spawnFromAssessor, spawnedJobs,
      });
      markFailed();
      return;
    }

    // Phase 3: dev→fix→fix→… chain too deep → escalate. Walk parent_job_id
    // to count fix ancestors; escalate when at or above the configured cap.
    const fixChainDepth = measureConsecutiveFixChainDepth(job);
    const maxFixChainDepth = getMaxFixChainDepth();
    if (fixChainDepth >= maxFixChainDepth) {
      _escalateFixChainDepth({
        job, verdict, fixChainDepth, maxFixChainDepth,
        log, spawnFromAssessor, spawnedJobs,
      });
      markFailed();
      return;
    }

    // Phase 4: spawn recovery jobs (fix/artificer/promote) and rewire deps.
    const origCtx = _extractOriginalPayloadContext(job);
    _seedDefaultFixSpecIfMissing(verdict, job);
    _dedupeSpawnSpecs(verdict);

    const dependentsSnapshot = getDependents(job.id);
    const dependencyReplacementJobs = _spawnRecoveryJobsForVerdict({
      job, verdict, currentPayload, origCtx, ctx,
      log, spawnFromAssessor, spawnedJobs,
    });
    _rewireDependentsToReplacements({ job, dependentsSnapshot, dependencyReplacementJobs });
    // Paths a fix adds beyond its parent's scope (spawn_jobs.files_to_create)
    // may belong to a live sibling (K1).
    for (const spawned of spawnedJobs) serializeWidenedScopeOverlaps(spawned);
    markFailed();
  });
}
