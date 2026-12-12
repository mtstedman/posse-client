import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import { readSubRepositoryDevBrief, storeSubRepositoryDevBriefEvidence } from "./sub-repository-dev-brief.js";
import { registerPlanBaseline } from "./plan-baseline.js";
import { PLANNER_EXISTING_JOB_PREFIX } from "../../../catalog/planning.js";
import { retainedExistingJobDependencies, validExistingJobDependency } from "./existing-job-dependencies.js";
import { captureRequirementContract, compileRequirementContracts, requirementContracts as inheritedContracts } from "./requirement-contract.js";
import { serializePlanScopeOverlaps } from "./plan-scope-overlap.js";
import { completeTaskScope, namedTaskPaths, plannerDependencyKind } from "./plan-scope-dependencies.js";
import { planningEnvironmentReadiness } from "../../system/functions/planning-environment-state.js";
import { plannedTaskDedupeKey } from "./planned-task-dedupe.js";
// lib/domains/planning/functions/plan-compiler.js
//
// Planner task compilation extracted from worker.js.

import { getDefaultModelTierForRole, getDefaultReasoningEffortForRole } from "../../settings/functions/repository-settings.js";
import fs from "fs";
import path from "path";
import { ARTIFACT_TASK_MODE_VALUES } from "../../../catalog/artifact.js";
import { JOB_MODEL_TIERS, JOB_REASONING_EFFORTS, PLANNER_ALLOWED_JOB_TYPES, PLANNER_MODEL_TIER_ALIASES, PLANNER_REASONING_EFFORT_ALIASES, DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { DEFAULT_DEV_MODE } from "../../../catalog/dev-mode.js";
import { COMMON_WEB_ROOTS, FRONTEND_DESIGN_LOGIC_PHRASES, FRONTEND_DESIGN_UI_SURFACE_PHRASES, FRONTEND_DESIGN_VISUAL_PHRASES, SKILL_INFERENCE_BROWSER_SCRIPT_EXTENSIONS, SKILL_INFERENCE_COMPONENT_EXTENSIONS, SKILL_INFERENCE_LOGIC_BASENAME_WORDS, SKILL_INFERENCE_LOGIC_DIRECTORIES, SKILL_INFERENCE_MARKUP_EXTENSIONS, SKILL_INFERENCE_STYLESHEET_EXTENSIONS, SKILL_INFERENCE_TEST_BASENAME_PATTERN, SKILL_INFERENCE_TEST_DIRECTORIES } from "../../../catalog/skill-inference.js";
import { DB_TASK_PRE_MERGE_POLICIES, SETTING_KEYS } from "../../../catalog/settings.js";
import { getIntSetting } from "../../queue/functions/index.js";
import { addDependency, applyDelegation, compiledRewiresPayload, completeJobExecutedByPlanner, getDependents, getJob, getSetting, getWorkItem, isDbTaskJob, listJobsByWorkItem, logEvent, normalizeDbTaskPreMergePolicy, rewireDependency, retireWaitingLanePlanning, setJobError, updateJobPayload, updateJobStatus, updateWorkItemRouting } from "../../queue/functions/index.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { PLANNER_CLARIFICATION_REVIEW_TYPE } from "../../../catalog/tools/planner-clarification.js";
import { ENVIRONMENT_SETUP_REVIEW_TYPE } from "../../../catalog/tools/environment-setup.js";
import { snapshotPlanAnchor } from "../../verification/functions/plan-anchor.js";
import { plannedRepositoryVerificationSnapshot } from "../../verification/functions/verification-plan.js";
import { getAvailableProviders, getProviderMap, getProviderName, needsDelegation } from "../../providers/functions/provider.js";
import { C } from "../../../shared/format/functions/colors.js";
import { artifactTaskOutputRoot, contextDir, getResourcesDir, getWiModeConfig, isValidTaskMode, normalizeArtifactCreateFiles, workItemArtifactRoot, wiScopeId } from "../../artifacts/functions/index.js";
import { hasWritableScope, normalizeResearcherCitationTriage } from "../../handoff/functions/index.js";
import { resolveResearchContextForWorkItem } from "../../research/functions/research-context.js";
import { movedOutputPathReplacements, rewriteArtifactReferences, rewriteDownstreamArtifactReferences } from "./task-text-paths.js";
import { projectDbEffectivePermissions } from "../../../shared/tools/functions/toolkit/project-db/config.js";
import { listProjectDbWrites, verifiedProjectDbExecution } from "../../../shared/tools/functions/toolkit/project-db/write-evidence.js";
import { normalizeRiskTags, resolveTaskExecutionPolicy } from "../../handoff/functions/helpers/execution-policy.js";
import { operationalCommandApprovalRequest, validatePlannerTestCommand, validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";
import { validateSkillIds } from "../../../shared/skills/functions/registry.js";
import { discoverUnitTestCapability } from "../../../shared/tools/functions/toolkit/unit-test-runner.js";
import { buildStructuredDataPromotePlan as buildStructuredDataPromotePlanFromModule, getExplicitIntakeBindings as getExplicitIntakeBindingsFromModule, getCreateFileKindSummary as getCreateFileKindSummaryFromModule, inferPromoteTask as inferPromoteTaskFromModule, looksLikeArtifactGenerationTask as looksLikeArtifactGenerationTaskFromModule, looksLikeRepoCodeCreationTask as looksLikeRepoCodeCreationTaskFromModule, createsRepoPathFiles as createsRepoPathFilesFromModule, declaresOnlyArtifactScope as declaresOnlyArtifactScopeFromModule, looksLikeRepoDesignTask as looksLikeRepoDesignTaskFromModule, looksLikeStructuredDataRepoTransformTask as looksLikeStructuredDataRepoTransformTaskFromModule, normalizePromoteMappings as normalizePromoteMappingsFromModule, stripRedundantCodeCreateRoots, validatePlannedTask as validatePlannedTaskFromModule } from "./plan-routing.js";
import { getWorkItemIntakeHints } from "../../intake/functions/hints.js";
import { NO_IMAGE_PROVIDERS_AVAILABLE, resolveImageExecutionProvider as resolveImageExecutionProviderFromModule } from "../../providers/functions/execution-routing.js";
import { isValidDevMode, normalizeDevMode } from "../../../shared/policies/functions/dev-modes.js";
import { buildDeterministicDelegations as buildDeterministicDelegationsFromModule, delegationRoleForJobType as delegationRoleForJobTypeFromModule } from "../../providers/functions/delegation-routing.js";
import { repairWebAssetCreateScope as repairWebAssetCreateScopeFromModule } from "../../git/functions/commit-scope.js";
import { createPlanApprovalGate as createPlanApprovalGateFromModule, planApprovalRequirement } from "./plan-approval.js";
import { getResearchBudget, isResearchBudgetDeep, maxResearchBudget, normalizeResearchBudget, researchBudgetFromDeepthink, researchBudgetToReasoningEffort } from "../../../shared/policies/functions/role-utils.js";
import { spawnFromRole as defaultSpawnFromRole } from "../../queue/functions/spawn-guard.js";
import { collectRequestedImageOutputs, disclaimsImageGeneration, hasRequestedImageGenerationOutput } from "./image-outputs.js";
import { sanitizePlannerDevBrief } from "./planner-helpers.js";
import { compilerRewriteRecord, plannerTaskSnapshot } from "./planner-task-provenance.js";
import { normalizeHashRefHandoffPacket, reissueHashRefHandoffPacket } from "../../handoff/functions/helpers/hash-ref-packet.js";
import { broadNarrowScopedCodeTaskSignal, parseUnderScopedBroadGateMode } from "./scope-gates.js";
import { pruneIgnoredModifyScope, reconcilePlannerFileKinds } from "./scope-reconciliation.js";
import { dependencyIndexesAfterSplit, rewriteDependenciesAfterSplit, rewriteDependenciesAroundPostMergeDbTasks } from "./dependency-rewrite.js";
import { cancelSupersededPlanChildren } from "./plan-cleanup.js";
import { placePlannerTaskQuestions } from "./planner-question-gates.js";
import { imageRenamesWithLinkedPaths, normalizeExplicitImageGenerationTask, resolvePromoteSourceDir, rewriteTaskImageOutputPaths, routePromoteTaskByOutputDir, splitTaskByCreateFileKind } from "./task-splitting.js";
import { repositoryPayloadScope, repositoryRelativeTests, routeTaskByRepository, withRepositoryNote } from "./repository-split.js";
import { listProjectSubRepositories } from "../../git/functions/sub-repositories.js";
import { ASSESSABLE_JOB_TYPES, TERMINAL_JOB_STATUSES, WORKTREE_JOB_TYPES } from "../../../catalog/job.js";
import { normPath } from "../../../shared/scope/functions/path.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { promoteWaitingLaneOnDevDemand } from "../../research/functions/waiting-lane-demand.js";
import { adoptPlannedRepoRouting, correctInferredRoutingToRepo } from "../../intake/functions/objective-contract.js";
import { MAX_CONSECUTIVE_HUMAN_INPUT_DEFERRALS, evaluatePlanModality } from "./plan-modality.js";
import { spawnPlanAfterHumanInputDeferral } from "../../worker/functions/helpers/pipeline-continuation.js";
import { isSensitiveEnvRepoPath, normalizeRepoRelativePath } from "../../runtime/functions/protected-paths.js";
import { pruneBlockedFileRequirements } from "../../runtime/functions/blocked-file-requirements.js";

const FRONTEND_DESIGN_SKILL_ID = "frontend-design";
const REPORT_DELIVERABLE_EXTENSIONS = "md|txt|json|csv|html";
const REPORT_DELIVERABLE_PATH = String.raw`[A-Za-z0-9][A-Za-z0-9._/-]*\.(?:${REPORT_DELIVERABLE_EXTENSIONS})`;
const MUTABLE_SCOPE_FIELDS = Object.freeze([
  "files_to_modify",
  "files_to_create",
  "files_to_delete",
  "create_roots",
  "must_modify",
]);

function stripSensitiveEnvTaskScope(task) {
  const omissions = [];
  for (const field of MUTABLE_SCOPE_FIELDS) {
    if (!Array.isArray(task?.[field])) continue;
    const kept = [];
    for (const value of task[field]) {
      const normalized = normalizeRepoRelativePath(value);
      if (!normalized) continue;
      if (isSensitiveEnvRepoPath(normalized)) {
        omissions.push({ path: normalized, field, reason: "sensitive_env_path" });
      } else if (!kept.includes(normalized)) {
        kept.push(normalized);
      }
    }
    task[field] = kept;
  }
  return omissions;
}

function inferNamedReportDeliverables(task = {}) {
  const taskText = [task.task_spec, task.instructions]
    .filter(Boolean)
    .join("\n");
  const criteriaText = Array.isArray(task.success_criteria)
    ? task.success_criteria.filter(Boolean).join("\n")
    : "";
  const candidates = [];
  const patterns = [
    new RegExp(String.raw`\b(?:named|called)\s+[\x60'\"]?(${REPORT_DELIVERABLE_PATH})[\x60'\"]?`, "gi"),
    new RegExp(String.raw`[\x60'\"]?(${REPORT_DELIVERABLE_PATH})[\x60'\"]?\s+(?:exists?|is\s+(?:created|generated|present|produced|written))\b`, "gi"),
  ];
  for (const [text, pattern] of [
    [taskText, patterns[0]],
    [criteriaText, patterns[0]],
    [criteriaText, patterns[1]],
  ]) {
    for (const match of text.matchAll(pattern)) {
      const candidate = String(match[1] || "").replace(/\\/g, "/").replace(/^\.\//, "");
      if (!candidate || path.posix.isAbsolute(candidate)) continue;
      const segments = candidate.split("/");
      if (segments.some((segment) => !segment || segment === "." || segment === "..")) continue;
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
}

function normalizePromoteDestinationFile(value, projectDir) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const normalized = path.isAbsolute(raw)
    ? normPath(path.relative(projectDir, raw))
    : normPath(raw);
  const cleaned = normalized.replace(/\/+$/, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) return null;
  return cleaned;
}

function promoteDestinationFiles(payload = {}, projectDir = process.cwd()) {
  const files = [];
  for (const filePath of Array.isArray(payload.files_to_modify) ? payload.files_to_modify : []) {
    const normalized = normalizePromoteDestinationFile(filePath, projectDir);
    if (normalized) files.push(normalized);
  }
  for (const filePath of Array.isArray(payload.files_to_create) ? payload.files_to_create : []) {
    const normalized = normalizePromoteDestinationFile(filePath, projectDir);
    if (normalized) files.push(normalized);
  }

  if (files.length === 0 && Array.isArray(payload.mappings)) {
    for (const mapping of payload.mappings) {
      const dest = String(mapping?.dest || "").trim();
      if (!dest) continue;
      if (mapping?.destination_type === "file") {
        const normalized = normalizePromoteDestinationFile(dest, projectDir);
        if (normalized) files.push(normalized);
        continue;
      }
      const pattern = normPath(mapping?.pattern || "");
      if (!pattern || /[*?[\]{}]/.test(pattern)) continue;
      const destRoot = normalizePromoteDestinationFile(dest, projectDir);
      const basename = path.posix.basename(pattern);
      if (destRoot && basename) files.push(path.posix.join(destRoot, basename));
    }
  }

  return [...new Set(files)];
}

function formatPromoteDestinationList(files = []) {
  const visible = files.slice(0, 3).join(", ");
  return files.length > 3 ? `${visible}, +${files.length - 3} more` : visible;
}






function taskTextForSkillInference(task = {}) {
  return [
    task.title,
    task.task_spec,
    task.instructions,
    ...(Array.isArray(task.success_criteria) ? task.success_criteria : [task.success_criteria]),
  ].filter(Boolean).join("\n").toLowerCase();
}

function skillInferencePaths(paths) {
  return (Array.isArray(paths) ? paths : [])
    .map((filePath) => String(filePath || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""))
    .filter(Boolean);
}

function pathHasExtension(lowerPath, extensions) {
  return extensions.some((ext) => lowerPath.endsWith(ext));
}

function isSkillInferenceTestPath(filePath) {
  const lower = filePath.toLowerCase();
  const dirs = lower.split("/").slice(0, -1);
  return dirs.some((dir) => SKILL_INFERENCE_TEST_DIRECTORIES.includes(dir))
    || SKILL_INFERENCE_TEST_BASENAME_PATTERN.test(lower);
}

// Stem tokens split on separators and camelCase boundaries, so basename words
// match whole tokens only.
function stemTokens(filePath) {
  const stem = filePath.split("/").pop().replace(/\.[^.]*$/, "");
  return stem.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s._-]+/).filter(Boolean);
}

function isLogicModulePath(filePath) {
  const dirs = filePath.toLowerCase().split("/").slice(0, -1);
  if (dirs.some((dir) => SKILL_INFERENCE_LOGIC_DIRECTORIES.includes(dir))) return true;
  const tokens = stemTokens(filePath);
  if (tokens.length > 1 && tokens[0] === "use") return true; // hook: useDebounce, use-debounce
  return tokens.some((token) => SKILL_INFERENCE_LOGIC_BASENAME_WORDS.includes(token.toLowerCase()));
}

function countPhraseHits(patterns, text) {
  return patterns.filter((pattern) => pattern.test(text)).length;
}

// The frontend-design skill follows visual responsibility, judged from the
// files the task writes and the weight of its stated work. A stylesheet edit
// is visual work by itself. A template or component that is not a logic
// module needs UI phrasing that outweighs logic phrasing; a brand-new one
// with no phrasing either way is UI. A plain script under a web root also
// needs an explicit visual phrase. Deleted and test files never count.
export function shouldInferFrontendDesignSkill(task, { finalJobType, taskMode } = {}) {
  if (finalJobType !== "dev" || taskMode !== "code") return false;
  const created = new Set(skillInferencePaths(task.files_to_create));
  const touched = [...skillInferencePaths(task.files_to_modify), ...created]
    .filter((filePath) => !isSkillInferenceTestPath(filePath));
  if (touched.length === 0) return false;
  if (touched.some((filePath) => pathHasExtension(filePath.toLowerCase(), SKILL_INFERENCE_STYLESHEET_EXTENSIONS))) return true;

  const text = taskTextForSkillInference(task);
  const visual = countPhraseHits(FRONTEND_DESIGN_VISUAL_PHRASES, text);
  const ui = visual + countPhraseHits(FRONTEND_DESIGN_UI_SURFACE_PHRASES, text);
  const logic = countPhraseHits(FRONTEND_DESIGN_LOGIC_PHRASES, text);
  const uiFiles = touched.filter((filePath) => {
    const lower = filePath.toLowerCase();
    return (pathHasExtension(lower, SKILL_INFERENCE_MARKUP_EXTENSIONS)
      || pathHasExtension(lower, SKILL_INFERENCE_COMPONENT_EXTENSIONS))
      && !isLogicModulePath(filePath);
  });
  if (uiFiles.length > 0) {
    if (ui > logic) return true;
    return ui === 0 && logic === 0 && uiFiles.some((filePath) => created.has(filePath));
  }
  const webRoots = COMMON_WEB_ROOTS.filter(Boolean);
  const browserScript = touched.some((filePath) => pathHasExtension(filePath.toLowerCase(), SKILL_INFERENCE_BROWSER_SCRIPT_EXTENSIONS)
    && webRoots.includes(filePath.split("/")[0].toLowerCase())
    && !isLogicModulePath(filePath));
  return browserScript && visual > 0 && ui > logic;
}

function mergeSkillId(skillIds, skillId) {
  if (!skillId || skillIds.includes(skillId)) return skillIds;
  return [...skillIds, skillId];
}

// Compile state stamped on the plan job: written when a compile starts and
// completed as its last step. A stamp for the current attempt that was never
// completed means the compile threw part-way, so the failed-attempt guard
// (handleExecuteAttemptError) must not take that attempt's children for the
// plan's durable commit. A plan job with no stamp for the attempt (compiled
// before this stamp existed, or settled on children the compiler did not
// create) keeps the guard's child-based rule unchanged.
const PLAN_COMPILE_STATE_KEY = "_plan_compile";

function stampPlanCompile(planJob, attemptId, completed) {
  const current = getJob(planJob.id);
  if (!current) return;
  const payload = parseJobPayload(current);
  const at = new Date().toISOString();
  updateJobPayload(planJob.id, JSON.stringify({
    ...payload,
    [PLAN_COMPILE_STATE_KEY]: completed
      ? { ...payload[PLAN_COMPILE_STATE_KEY], attempt_id: attemptId, completed_at: at }
      : { attempt_id: attemptId, started_at: at, completed_at: null },
  }));
}

export function planCompileIncompleteInAttempt(planJob, attempt) {
  const state = parseJobPayload(planJob)?.[PLAN_COMPILE_STATE_KEY];
  if (!state || typeof state !== "object" || state.completed_at) return false;
  if (state.attempt_id != null) return Number(state.attempt_id) === Number(attempt?.id);
  // Compiles started without an attempt id (the question-answer brief) are
  // matched by time, as the guard already matches children to the attempt.
  return Boolean(attempt?.started_at) && String(state.started_at || "") >= String(attempt.started_at);
}

const DURABLE_PLAN_CHILD_TYPES = new Set(["plan", "research", "dev", "artificer", "promote", "human_input"]);

// The children that make a plan job's compile its durable commit point:
// created by the plan job at or after `sinceIso`, not canceled, and not a
// clarification or environment-setup gate the planner asked (the attempt
// parks on those and continues; nothing was compiled).
export function durablePlanChildren(planJob, sinceIso, { listJobs = listJobsByWorkItem } = {}) {
  if (!planJob?.work_item_id || !sinceIso) return [];
  return listJobs(planJob.work_item_id).filter((candidate) => (
    Number(candidate.parent_job_id) === Number(planJob.id)
    && DURABLE_PLAN_CHILD_TYPES.has(candidate.job_type)
    && String(candidate.created_at || "") >= String(sinceIso)
    && candidate.status !== "canceled"
    && !(candidate.job_type === "human_input"
      && [PLANNER_CLARIFICATION_REVIEW_TYPE, ENVIRONMENT_SETUP_REVIEW_TYPE].includes(parseJobPayload(candidate).review_type))
  ));
}

// A plan job re-leased after its compile completed: a forced exit, crash or
// expired lease interrupted the attempt while it ran the eager shared
// baseline. Planning it again would pay for the plan twice and compile a
// second wave beside the first (a plan job never supersedes its own
// children). Returns the compile's durable children when the job should be
// settled instead, or null when it must plan: no completed compile, no live
// child of it, or an operator retry generation that began after the compile.
export function completedPlanCompileAwaitingSettlement(planJob, { attempts = [], listJobs = listJobsByWorkItem } = {}) {
  if (planJob?.job_type !== "plan") return null;
  const payload = parseJobPayload(planJob) || {};
  const state = payload[PLAN_COMPILE_STATE_KEY];
  if (!state || typeof state !== "object" || !state.completed_at || !state.started_at) return null;
  const ordered = [...attempts].sort((left, right) => Number(left.attempt_number) - Number(right.attempt_number));
  const compileAttempt = (state.attempt_id != null
    ? ordered.find((attempt) => Number(attempt.id) === Number(state.attempt_id))
    : null)
    || ordered.filter((attempt) => String(attempt.started_at || "") <= String(state.started_at)).at(-1)
    || null;
  const generation = Number(payload._retry_generation || 0);
  if (compileAttempt && generation >= Number(compileAttempt.attempt_number)) return null;
  const children = durablePlanChildren(planJob, state.started_at, { listJobs });
  if (!children.length) return null;
  return { compileAttemptId: compileAttempt?.id ?? state.attempt_id ?? null, children };
}

export function createJobsFromPlan(worker, planJob, tasks, options = {}) {
  const createdJobIds = new Set();
  const attemptId = options.planAttemptId ?? options.sourceHashRefContext?.attempt_id ?? null;
  try {
    stampPlanCompile(planJob, attemptId, false);
    compileJobsFromPlan(worker, planJob, tasks, options, createdJobIds);
    registerPlanBaseline(planJob, createdJobIds);
    // Inside the try: a batch whose completion could not be recorded is
    // canceled like any other failed compile, so the retry cannot duplicate it.
    stampPlanCompile(planJob, attemptId, true);
  } catch (err) {
    // The compile is not one transaction. A retry of this plan job does not
    // supersede its own earlier children (cancelSupersededPlanChildren only
    // cancels children of older plan jobs), so a part-built batch left live
    // would run unwired and then be duplicated by the retry. Cancel it here,
    // before the scheduler can lease any of it, and let the attempt fail.
    for (const jobId of createdJobIds) {
      try {
        const createdJob = getJob(jobId);
        if (!createdJob || TERMINAL_JOB_STATUSES.includes(createdJob.status)) continue;
        updateJobStatus(jobId, "canceled");
      } catch { /* keep the compile error; the stamp stays incomplete */ }
    }
    throw err;
  }
}

function compileJobsFromPlan(worker, planJob, tasks, {
  atlasDevBriefsEnabled: _atlasDevBriefsEnabled = false,
  sourceHashRefContext = null,
  planReadRoot = worker.projectDir,
  artifactTaskSlug = (title, mode) => `${String(mode || "task")}-${String(title || "task")}`,
  buildIntermediateReportTask = (task) => task,
  createPlanApprovalGate = createPlanApprovalGateFromModule,
  logBadInputFailure = () => {},
  normalizePlannerScore = (value) => value,
  promoteWaitingLaneDevDemand = promoteWaitingLaneOnDevDemand,
  repairWebAssetCreateScope = repairWebAssetCreateScopeFromModule,
  retireWaitingLanePlanningDemand = retireWaitingLanePlanning,
  spawnFromRole = defaultSpawnFromRole,
  listSubRepositoriesForPlan = listProjectSubRepositories,
  planAttemptId = null,
} = {}, allCreatedJobIds = new Set()) { // every job spawned by this compilation
      const plannerRole = worker?.roleRegistry?.get?.("plan");
      const environment = planningEnvironmentReadiness(planJob);
      if (!environment.ok) {
        const gate = spawnFromRole(plannerRole, "succeeded", "human_input", {
          work_item_id: planJob.work_item_id, parent_job_id: planJob.id, job_type: "human_input",
          title: "Resolve dependency setup before development", priority: planJob.priority || "normal", model_tier: "cheap",
          payload_json: JSON.stringify({ questions: [environment.message + " How should the next plan proceed: retry setup with a revised batch, continue without it, or pause this work item?"],
            context: environment.message, allow_best_judgment: false, requires_interactive_approval: true }),
        });
        allCreatedJobIds.add(gate.id);
        spawnPlanAfterHumanInputDeferral(worker, planJob, [gate.id], { deferralRound: 1 });
        worker.emit(planJob.id, environment.message);
        return;
      }
      // This plan's own setup is committed in the primary checkout, while its
      // prepared read view may predate it. Later plans read their own views.
      if (environment.ownSetup) planReadRoot = environment.receipt.cwd;

      // The plan as the planner submitted it, before compilation splits or
      // drops tasks: a planner-executed claim is only valid as the whole plan.
      const submittedTaskCount = Array.isArray(tasks) ? tasks.length : 0;
      const currentPlanAttemptId = planAttemptId ?? sourceHashRefContext?.attempt_id ?? null;
      const planJobPayload = parseJobPayload(planJob);
      const pinnedTestCommand = planJobPayload._task_ab_test_command === true
        && typeof planJobPayload.test_command === "string"
        && planJobPayload.test_command.trim()
        ? planJobPayload.test_command.trim()
        : null;
      const jobMap = new Map(); // dependency target by planner task index
      const pendingDependencyLinks = [];
      const duplicateTaskClaims = new Map(); // semantic planner task -> first job created for it
      const humanInputGateIds = []; // planner human_input gates, in creation order
      const compiledTaskJobIds = new Map(); // planner task index -> spawned job ids
      const promoteDestinationClaims = new Map(); // repo file -> promote claim record
      const promoteClaimsByJobId = new Map(); // promote job id -> claim group
      const rawMaxTasks = getIntSetting(SETTING_KEYS.PLANNER_MAX_TASKS, 50);
      const maxTasks = Number.isFinite(rawMaxTasks) && rawMaxTasks > 0 ? rawMaxTasks : 50;
      const artifactDirAbs = workItemArtifactRoot(planJob.work_item_id, worker.projectDir).replace(/\\/g, "/");
      if (Array.isArray(tasks) && tasks.length > maxTasks) {
        worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: planner emitted ${tasks.length} tasks — capping to ${maxTasks}`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_TASK_CAPPED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Planner emitted ${tasks.length} tasks; capped to ${maxTasks}`,
        });
        tasks = tasks.slice(0, maxTasks);
      }
      // Compilation splits and renumbers tasks. Remember each task's
      // 0-based position in the planner's list so messages can name it the
      // way the planner wrote it, and its planner-authored shape so a replan
      // can see what the compiler changed; split pieces inherit both.
      if (Array.isArray(tasks)) {
        tasks.forEach((task, index) => {
          if (!task || typeof task !== "object") return;
          task._planner_index = index;
          task._planner_task = plannerTaskSnapshot(task);
        });
      }
      const modalityWorkItem = getWorkItem(planJob.work_item_id);
      const modalityIntakeHints = getWorkItemIntakeHints(
        modalityWorkItem,
        modalityWorkItem?.mode || "build",
      );
      const humanInputDeferrals = Math.max(
        0,
        Number.parseInt(planJobPayload._planner_human_input_deferral_round || 0, 10) || 0,
      );
      const modality = evaluatePlanModality({
        workItem: modalityWorkItem,
        intakeHints: modalityIntakeHints,
        tasks,
        humanInputDeferrals,
      });
      if (!modality.ok) {
        const recoveryRound = Math.max(
          0,
          Number.parseInt(planJobPayload._planner_modality_recovery_round || 0, 10) || 0,
        );
        const errorMessage = modality.humanInputDeferralExhausted
          ? "Planner human-input continuation limit reached: unresolved clarification requires review"
          : "Planner plan modality mismatch: repository output required but no repository execution task was planned";
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_MODALITY_MISMATCH,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: errorMessage,
          event_json: JSON.stringify({
            recovery_round: recoveryRound,
            required_outputs: modality.requiredOutputs,
            observed_outputs: modality.observedOutputs,
            missing_outputs: modality.missingOutputs,
            task_shapes: modality.taskShapes,
            human_input_deferrals: humanInputDeferrals,
            human_input_deferral_exhausted: modality.humanInputDeferralExhausted,
          }),
        });

        if (modality.humanInputDeferralExhausted) {
          // Retrying repository routing cannot resolve repeated questions,
          // and must not change the modality of an artifact work item.
          worker.emit(planJob.id, `${C.red}[plan-recovery]${C.reset} WI#${planJob.work_item_id}: ${errorMessage}`);
        } else if (recoveryRound === 0) {
          const corrected = correctInferredRoutingToRepo(modalityWorkItem, modalityIntakeHints);
          updateWorkItemRouting(planJob.work_item_id, {
            mode: corrected.mode,
            metadata: corrected.metadata,
          });
          updateJobPayload(planJob.id, JSON.stringify({
            ...planJobPayload,
            deepthink_budget: maxResearchBudget(
              getResearchBudget(modalityWorkItem, planJobPayload),
              "high",
            ),
            deepthink: true,
            _planner_modality_recovery_round: 1,
            _planner_modality_recovery_reason: "missing_repo_execution_task",
            _planner_modality_required_outputs: modality.requiredOutputs,
            _planner_modality_observed_outputs: modality.observedOutputs,
          }));
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-recovery]${C.reset} WI#${planJob.work_item_id}: corrected inferred routing to repo/build and retrying planner after artifact-only plan`,
          );
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_MODALITY_RECOVERY,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: "Corrected inferred routing to repo/build before automatic planner retry",
            event_json: JSON.stringify({
              recovery_round: 1,
              previous_mode: corrected.previousMode,
              mode: corrected.mode,
              mode_source: corrected.modeSource,
              required_outputs: modality.requiredOutputs,
            }),
          });
        } else {
          worker.emit(
            planJob.id,
            `${C.red}[plan-recovery]${C.reset} WI#${planJob.work_item_id}: planner repeated an artifact-only plan after automatic repo/build correction`,
          );
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_MODALITY_RECOVERY_EXHAUSTED,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: "Automatic plan-modality recovery exhausted",
            event_json: JSON.stringify({
              recovery_round: recoveryRound,
              required_outputs: modality.requiredOutputs,
              observed_outputs: modality.observedOutputs,
            }),
          });
        }
        logBadInputFailure(planJob, {
          layer: "planner",
          upstream: "validated_plan",
          classification: "plan_modality_mismatch",
          detail: errorMessage,
        });
        throw new Error(errorMessage);
      }
      if (modality.observedOutputs.includes("repo")) {
        const adopted = adoptPlannedRepoRouting(modalityWorkItem, modalityIntakeHints);
        if (adopted) {
          updateWorkItemRouting(planJob.work_item_id, { mode: adopted.mode, metadata: adopted.metadata });
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: plan carries repository tasks; compiling inferred "${adopted.previousMode}" work item as build`,
          );
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_MODALITY_RECOVERY,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: "Adopted build routing from repository tasks in the plan",
            event_json: JSON.stringify({
              reason: "planned_repo_output",
              previous_mode: adopted.previousMode,
              mode: adopted.mode,
              observed_outputs: modality.observedOutputs,
            }),
          });
        }
      }
      // Planners may emit executable work or deterministic promotion. Human
      // gates and other coordination jobs are runtime-owned.
      // Defense-in-depth: LLMs can conflate task_mode values with job_type (e.g. "content").
      const PLANNER_ALLOWED_TYPES = PLANNER_ALLOWED_JOB_TYPES;
      let createdCount = 0;
      const underScopedDroppedTitles = [];
      const researchCandidateFiles = new Set();
      // Paths the researcher named as material (key_files, ranked files): the
      // one-ref fallback packet only applies to tasks touching one of them.
      const researchMaterialPaths = new Set();
      const projectRootAbs = path.resolve(worker.projectDir).replace(/\\/g, "/").replace(/\/+$/, "");
      const broadPlannerRoot = (value) => {
        const raw = String(value ?? "").trim();
        if (!raw) return null;
        if (raw === "*" || raw === "." || raw === "./" || raw === ".\\") return raw;
        const resolved = path.resolve(worker.projectDir, raw).replace(/\\/g, "/").replace(/\/+$/, "");
        return resolved === projectRootAbs ? raw : null;
      };
      const researchContext = resolveResearchContextForWorkItem({
        workItemId: planJob.work_item_id,
        plannerJob: planJob,
        researchSkipped: !!modalityWorkItem?.research_skipped,
        researchSkipReason: modalityWorkItem?.research_skip_reason,
      });
      planJob._researchContinuity = researchContext.provenance;
      let researchMaterialFallbackPacket = null;

      const releasePromoteClaimsForJob = (jobId) => {
        const group = promoteClaimsByJobId.get(jobId);
        if (!group) return null;
        for (const filePath of group.files) {
          const current = promoteDestinationClaims.get(filePath);
          if (current?.jobId === jobId) promoteDestinationClaims.delete(filePath);
        }
        promoteClaimsByJobId.delete(jobId);
        return group;
      };

      const validatePromoteDestinationClaim = (payload, {
        title,
        taskIndex,
        preferred = false,
      } = {}) => {
        const files = promoteDestinationFiles(payload, worker.projectDir);
        if (files.length === 0) return { ok: true, files, superseded: [] };
        const conflicts = files
          .map((filePath) => promoteDestinationClaims.get(filePath))
          .filter(Boolean);
        if (conflicts.length === 0) return { ok: true, files, superseded: [] };

        const conflictGroups = [...new Map(conflicts.map((claim) => [claim.jobId, claim])).values()]
          .map((claim) => promoteClaimsByJobId.get(claim.jobId))
          .filter(Boolean);
        const candidateFiles = new Set(files);
        const supersedable = preferred && conflictGroups.length > 0 && conflictGroups.every((group) =>
          !group.preferred && group.files.every((filePath) => candidateFiles.has(filePath))
        );
        if (supersedable) return { ok: true, files, superseded: conflictGroups };

        const first = conflicts[0];
        return {
          ok: false,
          files,
          conflict: first,
          duplicateFiles: files.filter((filePath) => promoteDestinationClaims.has(filePath)),
          message: `Dropped promote task "${title}": destination already claimed by promote job #${first.jobId} (${first.title})`,
          event_json: {
            task_title: title,
            task_index: taskIndex,
            duplicate_destinations: files.filter((filePath) => promoteDestinationClaims.has(filePath)),
            existing_job_id: first.jobId,
            existing_task_title: first.title,
          },
        };
      };

      const recordPromoteDestinationClaim = (job, payload, {
        files = null,
        taskIndex = null,
        sourceTaskIndex = null,
        preferred = false,
        superseded = [],
      } = {}) => {
        const claimFiles = Array.isArray(files) ? files : promoteDestinationFiles(payload, worker.projectDir);
        for (const group of superseded) {
          releasePromoteClaimsForJob(group.jobId);
          const message = `Canceled duplicate promote job #${group.jobId}: superseded by promote job #${job.id}`;
          updateJobStatus(group.jobId, "canceled", { expectedStatuses: ["queued"] });
          setJobError(group.jobId, `${message}; duplicate destinations: ${formatPromoteDestinationList(group.files)}`);
          allCreatedJobIds.delete(group.jobId);
          if (createdCount > 0) createdCount--;
          if (Number.isInteger(sourceTaskIndex)) {
            const supersededTaskIndexes = new Set(group.taskIndexes || []);
            for (const link of pendingDependencyLinks) {
              if (link.taskIndex !== sourceTaskIndex) continue;
              link.dependsOnIndexes = link.dependsOnIndexes
                .filter((depIdx) => !supersededTaskIndexes.has(depIdx));
            }
          }
          for (const priorIndex of group.taskIndexes || []) jobMap.set(priorIndex, job.id);
          for (const dep of getDependents(group.jobId)) {
            if (Number(dep.job_id) !== Number(job.id)) {
              rewireDependency(dep.job_id, group.jobId, job.id, dep.dependency_kind || "hard");
            }
          }
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: group.jobId,
            event_type: EVENT_TYPES.JOB_DROPPED_DUPLICATE_PROMOTE,
            actor_type: EVENT_ACTORS.PLANNER,
            message,
            event_json: JSON.stringify({
              superseded_by_job_id: job.id,
              duplicate_destinations: group.files,
              replacement_task_title: job.title,
            }),
          });
        }

        const group = {
          jobId: job.id,
          title: job.title,
          files: claimFiles,
          taskIndexes: taskIndex == null ? [] : [taskIndex],
          preferred,
        };
        promoteClaimsByJobId.set(job.id, group);
        for (const filePath of claimFiles) {
          promoteDestinationClaims.set(filePath, {
            jobId: job.id,
            title: job.title,
            filePath,
            preferred,
          });
        }
      };

      const dropDuplicatePromoteTask = (claim, title) => {
        const duplicateFiles = claim.duplicateFiles || [];
        const detail = duplicateFiles.length > 0 ? `: ${formatPromoteDestinationList(duplicateFiles)}` : "";
        const message = `${claim.message}${detail}`;
        worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.JOB_DROPPED_DUPLICATE_PROMOTE,
          actor_type: EVENT_ACTORS.PLANNER,
          message,
          event_json: JSON.stringify({
            task_title: title,
            ...claim.event_json,
          }),
        });
      };
      const resolvedResearchData = researchContext.structuredData;
      if (resolvedResearchData) {
        const parsed = resolvedResearchData;
        const triage = normalizeResearcherCitationTriage(parsed, {
          maxRefsPerLane: 16,
          maxWhyChars: 180,
        });
        const materialLane = triage.proof.length > 0 ? "proof" : triage.support.length > 0 ? "support" : null;
        if (materialLane) {
          const fallback = normalizeHashRefHandoffPacket({
            source: "atlas",
            destination: "handoff",
            synthesis: parsed.synthesis || "",
            [materialLane]: [triage[materialLane][0]],
          }, { maxRefsPerLane: 1 });
          if (fallback.packet) researchMaterialFallbackPacket = fallback.packet;
        }
        const plannerFilePriorities = Array.isArray(parsed.planner_file_priorities)
          ? parsed.planner_file_priorities
          : Array.isArray(parsed.ranked_files)
            ? parsed.ranked_files
            : [];
        for (const priorityEntry of plannerFilePriorities) {
          const filePath = typeof priorityEntry === "string" ? priorityEntry : priorityEntry?.path;
          if (typeof filePath === "string" && filePath.trim()) {
            researchCandidateFiles.add(filePath.trim());
            researchMaterialPaths.add(normPath(filePath));
          }
        }
        const keyFiles = Array.isArray(parsed.key_files) ? parsed.key_files : [];
        for (const filePath of keyFiles) {
          if (typeof filePath === "string" && filePath.trim()) {
            researchCandidateFiles.add(filePath.trim());
            researchMaterialPaths.add(normPath(filePath));
          }
        }
        const relatedFiles = Array.isArray(parsed.related_files) ? parsed.related_files : [];
        for (const related of relatedFiles) {
          const filePath = typeof related === "string" ? related : related?.path;
          if (typeof filePath === "string" && filePath.trim()) researchCandidateFiles.add(filePath.trim());
        }
      }
      // The fallback ref carries no path of its own, so a task qualifies when
      // its declared or verbatim-named files intersect the researcher's material
      // paths. A researcher output that names no paths keeps today's behaviour:
      // every brief-less code task is offered the one ref.
      const researchFallbackCoversTask = (task) => {
        if (researchMaterialPaths.size === 0) return true;
        return [
          ...(task.files_to_modify || []),
          ...(task.files_to_create || []),
          ...(task.files_to_delete || []),
          ...namedTaskPaths(task),
        ].some((filePath) => researchMaterialPaths.has(normPath(filePath)));
      };
      const researchCandidateCount = researchCandidateFiles.size;
      const underScopedBroadGateMode = parseUnderScopedBroadGateMode(getSetting(SETTING_KEYS.PLANNER_UNDER_SCOPED_BROAD_GATE));
      const retainedJobIds = retainedExistingJobDependencies(tasks, {
        workItemId: planJob.work_item_id, planJobId: planJob.id,
      });
      cancelSupersededPlanChildren(worker, planJob, { retainedJobIds });
      const droppedTaskIndexes = new Set();
      let expansionCapLogged = false;

      // Name a task by title and the planner's 0-based index (depends_on_index
      // and event_json use the same numbering).
      const plannerTaskLabel = (taskIndex) => {
        const task = Number.isInteger(taskIndex) ? tasks[taskIndex] : null;
        if (!task) return `task index ${taskIndex}`;
        const plannerIndex = Number.isInteger(task._planner_index) ? task._planner_index : taskIndex;
        return `"${taskTitleForLog(task, taskIndex)}" (planner task index ${plannerIndex})`;
      };
      const plannerTaskLabels = (taskIndexes) => taskIndexes.map(plannerTaskLabel).join(", ");
      const plannerDependencyLabel = (depIdx) => Number.isInteger(depIdx) && depIdx >= 0 && depIdx < tasks.length
        ? `task ${plannerTaskLabel(depIdx)}`
        : `task index ${depIdx}`;
      const dependencyMissingReason = (depIdx, taskIndex) => {
        if (!Number.isInteger(depIdx) || depIdx < 0 || depIdx >= tasks.length) return "invalid_dependency_index";
        if (depIdx === taskIndex) return "self_dependency";
        if (droppedTaskIndexes.has(depIdx)) return "dropped_dependency";
        if (!jobMap.has(depIdx)) return "missing_dependency_job";
        return null;
      };
      const dependencyMissingText = (reason) => {
        switch (reason) {
          case "dropped_dependency":
            return "was dropped";
          case "missing_dependency_job":
            return "has no compiled job";
          case "self_dependency":
            return "would create a self-dependency";
          case "cycle_or_self_dependency":
            return "would create a dependency cycle";
          case "invalid_dependency_index":
          default:
            return "was invalid";
        }
      };
      const logMissingPlannerDependency = ({ jobId, taskTitle, taskIndex, depIdx, reason }) => {
        const depLabel = plannerDependencyLabel(depIdx);
        const reasonText = dependencyMissingText(reason);
        const eventJson = {
          reason,
          task_index: taskIndex,
        };
        if (Number.isInteger(depIdx)) {
          eventJson.dependency_index = depIdx;
        } else {
          eventJson.dependency_value = depIdx;
        }
        worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dependency ${depLabel} for "${taskTitle}" ${reasonText} — dropping the dependent task`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: jobId,
          event_type: EVENT_TYPES.PLAN_DEPENDENCY_MISSING,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Dependency ${depLabel} for task "${taskTitle}" ${reasonText}; dropping the dependent task`,
          event_json: JSON.stringify(eventJson),
        });
      };
      const recordPlannerDependencies = (job, task, taskIndex) => {
        if (!task?.depends_on_index?.length && !task?.depends_on_job_ids?.length) return;
        pendingDependencyLinks.push({
          jobId: job.id,
          taskIndex,
          taskTitle: typeof task.title === "string" && task.title.trim() ? task.title.trim() : `task ${taskIndex}`,
          dependsOnIndexes: [...(task.depends_on_index || [])],
          dependsOnJobIds: [...(task.depends_on_job_ids || [])],
        });
      };
      const recordCompiledTaskJob = (taskIndex, jobId) => {
        if (!Number.isInteger(taskIndex) || jobId == null) return;
        const ids = compiledTaskJobIds.get(taskIndex) || new Set();
        ids.add(jobId);
        compiledTaskJobIds.set(taskIndex, ids);
      };
      const normalizeArtifactRoot = (root) => path.resolve(worker.projectDir, String(root || "")).replace(/\\/g, "/").replace(/\/+$/, "");
      const wiArtifactRoot = artifactDirAbs.replace(/\/+$/, "");
      // Pure artifact tasks get their output root before any job is created.
      // Repository writes and mixed tasks must finish routing/splitting first:
      // their declared files must not be moved into managed artifact storage.
      const outputRootScopedBeforeCompile = (t) => {
        if (!t || ["research", "promote"].includes(t.job_type)) return false;
        const taskMode = t.task_mode || "code";
        return taskMode !== "code" && taskMode !== "db" && isValidTaskMode(taskMode)
          && getCreateFileKindSummaryFromModule(t, artifactDirAbs).codeFiles.length === 0
          && !createsRepoPathFilesFromModule(t, artifactDirAbs)
          && !t.files_to_modify?.length && !t.files_to_delete?.length;
      };
      const derivePriorArtifactInputRoots = (task, taskIndex) => {
        if (!Array.isArray(task?.depends_on_index) || task.depends_on_index.length === 0) return [];
        const currentOutputRoot = task.output_root ? normalizeArtifactRoot(task.output_root) : null;
        const roots = [];
        for (const depIdx of task.depends_on_index) {
          if (!Number.isInteger(depIdx) || depIdx < 0 || depIdx === taskIndex || depIdx >= tasks.length) continue;
          // A producer listed later compiles later; only a root the pre-pass
          // already scoped is final while this task compiles.
          if (depIdx > taskIndex && !outputRootScopedBeforeCompile(tasks[depIdx])) continue;
          if (droppedTaskIndexes.has(depIdx)) continue;
          const sourceTask = tasks[depIdx];
          if (!sourceTask?.output_root) continue;
          const sourceOutputRoot = normalizeArtifactRoot(sourceTask.output_root);
          if (!sourceOutputRoot || sourceOutputRoot === currentOutputRoot) continue;
          roots.push(sourceOutputRoot);
          if (sourceOutputRoot.startsWith(`${wiArtifactRoot}/`)) roots.push(wiArtifactRoot);
        }
        return [...new Set(roots)];
      };
      const rewritePendingDependenciesAfterSplit = (splitIndex, splitTaskCount, finalIndex, { fanOut = false } = {}) => {
        if (splitTaskCount <= 1) return;
        for (const link of pendingDependencyLinks) {
          link.dependsOnIndexes = dependencyIndexesAfterSplit(
            link.dependsOnIndexes, splitIndex, splitTaskCount, finalIndex, { fanOut },
          );
        }
      };
      // A database task that applies files this plan commits is held until
      // the work item merges, and the hold cancels whatever waits on it (live
      // 2026-10-01, WI 164: the lobby API and its UI waited on "apply
      // migration 015" and the invite feature was dropped). Keep such a task
      // terminal: other tasks wait on its upstream (the migration-file job)
      // and work from the committed file. Skipped when the repository runs
      // database tasks before the merge (db_task_pre_merge_policy=run).
      // Each database task records the dependents moved off it: the hold
      // carries them to the post-merge gate (merged code that expects the
      // change), and a task that runs before the merge after all gives the
      // ones not yet started their wait on it back (db-task-merge-hold.js).
      const routeDependentsAroundPostMergeDbTasks = () => {
        const policy = normalizeDbTaskPreMergePolicy(
          getSetting(SETTING_KEYS.DB_TASK_PRE_MERGE_POLICY, { projectDir: worker.projectDir }),
        );
        if (policy === DB_TASK_PRE_MERGE_POLICIES.RUN) return;
        const compiledJob = (index) => {
          if (droppedTaskIndexes.has(index) || !jobMap.has(index)) return null;
          const job = getJob(jobMap.get(index));
          return job && allCreatedJobIds.has(job.id) ? job : null;
        };
        const rewrites = rewriteDependenciesAroundPostMergeDbTasks(
          pendingDependencyLinks.filter((link) => allCreatedJobIds.has(link.jobId)),
          {
            isDbTaskIndex: (index) => isDbTaskJob(compiledJob(index)),
            writesRepoFilesIndex: (index) => {
              const job = compiledJob(index);
              return !!job && WORKTREE_JOB_TYPES.has(job.job_type) && !isDbTaskJob(job);
            },
          },
        );
        const rewiresByDbJob = new Map();
        for (const rewrite of rewrites) {
          const dependent = getJob(rewrite.jobId);
          const finalDependsOn = pendingDependencyLinks.find((link) => link.jobId === rewrite.jobId)?.dependsOnIndexes || [];
          const toJobIds = finalDependsOn.map((depIdx) => jobMap.get(depIdx)).filter((jobId) => jobId != null).map(Number);
          for (const depIdx of rewrite.removed) {
            const dbJobId = jobMap.get(depIdx);
            if (dbJobId == null) continue;
            if (!rewiresByDbJob.has(dbJobId)) rewiresByDbJob.set(dbJobId, []);
            rewiresByDbJob.get(dbJobId).push({
              job_id: Number(rewrite.jobId),
              title: String(dependent?.title || "").slice(0, 200),
              job_type: dependent?.job_type || null,
              from_job_id: Number(dbJobId),
              to_job_ids: toJobIds,
            });
          }
        }
        for (const [dbJobId, entries] of rewiresByDbJob) {
          const dbJob = getJob(dbJobId);
          if (dbJob) updateJobPayload(dbJob.id, JSON.stringify(compiledRewiresPayload(dbJob, entries)));
        }
        for (const rewrite of rewrites) {
          const dbJobIds = rewrite.removed.map((depIdx) => jobMap.get(depIdx));
          const upstreamLabel = rewrite.added.length > 0 ? plannerTaskLabels(rewrite.added) : "its other dependencies";
          const message = `Task ${plannerTaskLabel(rewrite.taskIndex)} no longer waits on post-merge database task(s) ${plannerTaskLabels(rewrite.removed)}; it depends on ${upstreamLabel} and works from the committed files, because the database task runs only after the work item merges`;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: rewrite.jobId,
            event_type: EVENT_TYPES.JOB_DEPENDENCY_REWIRED,
            actor_type: EVENT_ACTORS.SYSTEM,
            message,
            event_json: JSON.stringify({
              reason: "post_merge_db_task",
              source: "plan_compile",
              plan_job_id: planJob.id,
              task_index: rewrite.taskIndex,
              db_job_ids: dbJobIds,
              removed_dependency_indexes: rewrite.removed,
              added_dependency_indexes: rewrite.added,
              replacement_job_ids: rewrite.added.map((depIdx) => jobMap.get(depIdx) ?? null),
            }),
          });
        }
      };
      const wirePlannerDependencies = () => {
        for (const link of pendingDependencyLinks) {
          if (!allCreatedJobIds.has(link.jobId)) continue;
          for (const dependencyId of link.dependsOnJobIds || []) {
            const eligible = validExistingJobDependency(dependencyId, { workItemId: planJob.work_item_id, planJobId: planJob.id });
            if (!eligible || !addDependency(link.jobId, dependencyId, "hard")) {
              logMissingPlannerDependency({ ...link, depIdx: `${PLANNER_EXISTING_JOB_PREFIX}${dependencyId}`,
                reason: eligible ? "cycle_or_self_dependency" : "missing_dependency_job" });
              cancelCompiledTaskForDroppedDependency(link.taskIndex, [`${PLANNER_EXISTING_JOB_PREFIX}${dependencyId}`]);
              break;
            }
          }
          if (!allCreatedJobIds.has(link.jobId)) continue;
          for (const depIdx of link.dependsOnIndexes) {
            const missingReason = dependencyMissingReason(depIdx, link.taskIndex);
            if (missingReason) {
              logMissingPlannerDependency({ ...link, depIdx, reason: missingReason });
              cancelCompiledTaskForDroppedDependency(link.taskIndex, [depIdx]);
              break;
            }
            const targetJobId = jobMap.get(depIdx);
            const kind = plannerDependencyKind(tasks[link.taskIndex], tasks[depIdx], depIdx);
            const dependencyAdded = addDependency(link.jobId, targetJobId, kind);
            if (kind === "soft") logEvent({ work_item_id: planJob.work_item_id, job_id: link.jobId,
              event_type: EVENT_TYPES.PLAN_DEPENDENCY_SOFTENED, actor_type: EVENT_ACTORS.SYSTEM,
              message: `Independent file tasks ${link.taskIndex} -> ${depIdx}: dependency is soft`,
              event_json: JSON.stringify({ task_index: link.taskIndex, upstream_index: depIdx, depends_on_job_id: targetJobId }) });
            if (!dependencyAdded) {
              logMissingPlannerDependency({ ...link, depIdx, reason: "cycle_or_self_dependency" });
              cancelCompiledTaskForDroppedDependency(link.taskIndex, [depIdx]);
              break;
            }
          }
        }
      };

      const logExpansionCap = (message, detail = {}) => {
        if (expansionCapLogged) return;
        expansionCapLogged = true;
        worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_TASK_CAPPED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message,
          event_json: JSON.stringify({
            cap: maxTasks,
            ...detail,
          }),
        });
      };

      const taskTitleForLog = (task, fallbackIndex = null) => (
        typeof task?.title === "string" && task.title.trim()
          ? task.title.trim()
          : (Number.isInteger(fallbackIndex) ? `task ${fallbackIndex}` : "untitled task")
      );

      const capExpandedTasks = (reason) => {
        if (!Array.isArray(tasks) || tasks.length <= maxTasks) return;
        const before = tasks.length;
        const droppedTitles = tasks.slice(maxTasks).map((task, offset) => taskTitleForLog(task, maxTasks + offset));
        tasks.length = maxTasks;
        logExpansionCap(`Planner task expansion produced ${before} tasks — capping to ${maxTasks}`, {
          reason,
          expanded_task_count: before,
          dropped_task_titles: droppedTitles,
        });
      };

      const splitGroupCrossesTaskCap = (splitIndex, splitTaskCount) => {
        if (!Number.isInteger(splitIndex) || !Number.isInteger(splitTaskCount) || splitTaskCount <= 1) return false;
        return splitIndex < maxTasks && splitIndex + splitTaskCount > maxTasks;
      };

      const dropSplitGroupAtCap = (task, splitIndex, splitTasks, reason) => {
        droppedTaskIndexes.add(splitIndex);
        const title = taskTitleForLog(task, splitIndex);
        const splitTitles = Array.isArray(splitTasks)
          ? splitTasks.map((splitTask, offset) => taskTitleForLog(splitTask, splitIndex + offset))
          : [];
        logExpansionCap(`Planner task expansion would split "${title}" across the ${maxTasks}-task cap — dropping the whole split group`, {
          reason,
          task_index: splitIndex,
          split_task_count: splitTitles.length,
          dropped_task_titles: splitTitles,
        });
        worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped split task "${title}" — rewritten group would cross the ${maxTasks}-task cap`);
      };

      const dropInvalidRewrittenTask = (task, index, reason) => {
        const validationErrors = validatePlannedTaskFromModule(task, index, tasks.length);
        if (validationErrors.length === 0) return false;
        const title = typeof task?.title === "string" && task.title.trim() ? task.title.trim() : `task ${index}`;
        droppedTaskIndexes.add(index);
        worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped invalid rewritten task "${title}" — ${validationErrors.join("; ")}`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_TASK_INVALID,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Dropped invalid rewritten planned task "${title}": ${validationErrors.join("; ")}`,
          event_json: JSON.stringify({
            reason,
            task_index: index,
            validation_errors: validationErrors,
          }),
        });
        return true;
      };

      const hasJobCapacity = (title, reason) => {
        if (createdCount < maxTasks) return true;
        logExpansionCap(`Planner job expansion reached ${maxTasks} jobs — dropping remaining expanded work`, {
          reason,
          dropped_task_title: title || null,
          created_jobs: createdCount,
        });
        return false;
      };

      const cancelCompiledTaskForDroppedDependency = (taskIndex, blockedDeps) => {
        if (droppedTaskIndexes.has(taskIndex)) return false;
        const title = taskTitleForLog(tasks[taskIndex], taskIndex);
        const blockedLabels = plannerTaskLabels(blockedDeps);
        const droppedIndexes = new Set([taskIndex]);
        const jobIds = new Set(compiledTaskJobIds.get(taskIndex));
        const targetJobId = jobMap.get(taskIndex);
        if (targetJobId != null) jobIds.add(targetJobId);

        // Deduplicated tasks share a dependency target. Invalidate every alias
        // before wiring consumers, including any jobs compiled for that alias.
        let foundAlias = true;
        while (foundAlias) {
          foundAlias = false;
          for (const [index, jobId] of jobMap) {
            if (droppedIndexes.has(index) || !jobIds.has(jobId)) continue;
            droppedIndexes.add(index);
            for (const id of compiledTaskJobIds.get(index) || []) jobIds.add(id);
            foundAlias = true;
          }
        }
        for (const index of droppedIndexes) {
          droppedTaskIndexes.add(index);
          jobMap.delete(index);
        }

        for (const jobId of jobIds) {
          releasePromoteClaimsForJob(jobId);
          if (allCreatedJobIds.delete(jobId) && createdCount > 0) createdCount--;
          updateJobStatus(jobId, "canceled", { expectedStatuses: ["queued"] });
          setJobError(jobId, `Dropped dependent planned task "${title}": prerequisite task(s) ${blockedLabels} were dropped`);
        }

        worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped dependent task "${title}" — prerequisite task(s) ${blockedLabels} were dropped`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_TASK_INVALID,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Dropped dependent planned task "${title}": prerequisite task(s) ${blockedLabels} were dropped`,
          event_json: JSON.stringify({
            reason: "dropped_dependency",
            task_index: taskIndex,
            dropped_task_indexes: [...droppedIndexes],
            dropped_dependencies: blockedDeps,
            canceled_job_ids: [...jobIds],
          }),
        });
        return true;
      };

      const propagateDroppedPlannerDependencies = () => {
        let changed = true;
        while (changed) {
          changed = false;
          for (const link of pendingDependencyLinks) {
            if (droppedTaskIndexes.has(link.taskIndex)) continue;
            if (!allCreatedJobIds.has(link.jobId)) continue;
            const blockedDeps = link.dependsOnIndexes
              .filter((depIdx) => Number.isInteger(depIdx) && droppedTaskIndexes.has(depIdx));
            if (blockedDeps.length === 0) continue;
            changed = cancelCompiledTaskForDroppedDependency(link.taskIndex, [...new Set(blockedDeps)]) || changed;
          }
        }
      };

      // Normalize explicit generated-image formats before compiling any task.
      // Sibling consumers can legally precede the producer in the planner
      // array, so repairing paths only when the producer reaches the main loop
      // can leave already-created jobs pointing at the old extension.
      const planRasterReplacements = new Map();
      for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
        const task = tasks[taskIndex];
        const explicitImageIntent = task?.task_mode === "image"
          || task?.job_type === "image"
          || !!task?.needs_image_generation
          || hasRequestedImageGenerationOutput(task, { pathOnlyIsIntent: false });
        if (!explicitImageIntent) continue;
        const normalized = normalizeExplicitImageGenerationTask(task);
        tasks[taskIndex] = normalized.task;
        for (const [from, to] of normalized.replacements) planRasterReplacements.set(from, to);
      }
      if (planRasterReplacements.size > 0) {
        const replacements = [...planRasterReplacements.entries()];
        const linkedReplacements = imageRenamesWithLinkedPaths(tasks, replacements);
        for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
          tasks[taskIndex] = rewriteTaskImageOutputPaths(tasks[taskIndex], linkedReplacements);
        }
        for (const [from, to] of replacements) {
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: renamed ${from} -> ${to} (generate_image cannot produce ${path.posix.extname(from).slice(1) || "that format"})`,
          );
        }
      }

      const scopeArtifactOutputRoot = (t, i, taskMode) => {
        const defaultRoot = artifactDirAbs.replace(/\/+$/, "");
        const normalizeResolvedRoot = (root) => path.resolve(worker.projectDir, String(root || "")).replace(/\\/g, "/").replace(/\/+$/, "");
        const explicitRoot = t.output_root ? normalizeResolvedRoot(t.output_root) : "";
        const createRoots = Array.isArray(t.create_roots) ? t.create_roots.map((r) => normalizeResolvedRoot(r)) : [];
        const rootLooksShared = !explicitRoot || explicitRoot === defaultRoot;
        const createRootsLookShared = createRoots.length === 0 || (createRoots.length === 1 && createRoots[0] === defaultRoot);
        if (rootLooksShared && createRootsLookShared) {
          const scopedRoot = artifactTaskOutputRoot(
            planJob.work_item_id,
            `task-${String(i + 1).padStart(2, "0")}-${artifactTaskSlug(t.title, taskMode)}`,
            worker.projectDir,
          ).replace(/\\/g, "/");
          t.output_root = scopedRoot;
          t.create_roots = [scopedRoot];
          worker.emit(planJob.id, `${C.cyan}[plan-validate]${C.reset} WI#${planJob.work_item_id}: scoped artifact task "${t.title}" to ${scopedRoot}`);
        }

      };
      // Scope declared artifact producers before creating jobs: dependent tasks
      // may appear before their producer in the planner array.
      for (let i = 0; i < tasks.length; i += 1) {
        const t = tasks[i];
        if (!outputRootScopedBeforeCompile(t)) continue;
        const taskMode = t.task_mode || "code";
        const fromRoot = t.output_root ? path.resolve(worker.projectDir, t.output_root) : artifactDirAbs;
        const filesToCreate = [...(t.files_to_create || [])];
        scopeArtifactOutputRoot(t, i, taskMode);
        if (taskMode === "content") continue;
        const replacements = movedOutputPathReplacements({ projectDir: worker.projectDir,
          filesToCreate, fromRoot, toRoot: t.output_root || artifactDirAbs });
        if (replacements.length === 0) continue;
        t.files_to_create = normalizeArtifactCreateFiles(filesToCreate, t.output_root,
          { projectDir: worker.projectDir, resourcesDir: getResourcesDir(worker.projectDir) });
        Object.assign(t, rewriteArtifactReferences(t, replacements));
        rewriteDownstreamArtifactReferences(tasks, i, replacements);
      }

      // Each dev job works in one repository; tasks are routed (or split) by
      // the sub-repository their scope lies in. No sub-repositories: no change.
      let subRepositories = [];
      try {
        subRepositories = listSubRepositoriesForPlan(worker.projectDir);
      } catch (error) {
        worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: could not list sub-repositories (${String(error?.message || error).split("\n")[0]}); tasks are not routed by repository`);
      }

      for (let i = 0; i < tasks.length; i++) {
        let t = tasks[i];
        if (!t || !t.title) {
          droppedTaskIndexes.add(i);
          continue;
        }
        const requirementSource = getWorkItem(planJob.work_item_id);
        const parentRequirements = inheritedContracts(worker.parsePayload(planJob));
        const requirementContracts = compileRequirementContracts(t, { _requirement_contracts: parentRequirements.length
          ? parentRequirements : [captureRequirementContract({ task_spec: requirementSource?.description || requirementSource?.title || "" })] });
        const completedScope = completeTaskScope(t, planReadRoot);
        if (completedScope.length) logEvent({ work_item_id: planJob.work_item_id, job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_SCOPE_COMPLETED, actor_type: EVENT_ACTORS.SYSTEM,
          message: `Completed scope for task ${i}: ${completedScope.join(", ")}`,
          event_json: JSON.stringify({ task_index: i, paths: completedScope }) });
        // An ignored path (vendor/, a sqlite file) cannot be edited in a
        // worktree; dropping the path keeps the task, where rejecting the
        // task would also drop everything that depends on it.
        const ignoredScopeOmissions = pruneIgnoredModifyScope(t, planReadRoot, { tasks, taskIndex: i, context: { workItemId: planJob.work_item_id, planJobId: planJob.id } });
        if (ignoredScopeOmissions.length > 0) {
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: removed ${ignoredScopeOmissions.length} git-ignored files_to_modify path(s) from task "${t.title}": ${ignoredScopeOmissions.join(", ")}`,
          );
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_TASK_SCOPE_WARNING,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `Removed git-ignored files_to_modify path(s) from task ${i}: ${ignoredScopeOmissions.join(", ")}`,
            event_json: JSON.stringify({ task_index: i, reason: "ignored_path_pruned", paths: ignoredScopeOmissions }),
          });
        }
        const protectedScopeOmissions = stripSensitiveEnvTaskScope(t);
        const requirements = pruneBlockedFileRequirements(t);
        Object.assign(t, requirements.payload);
        if (requirements.omissions.length > 0) {
          logEvent({
            work_item_id: planJob.work_item_id, job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_TASK_SCOPE_WARNING, actor_type: EVENT_ACTORS.SYSTEM,
            message: `Removed ${requirements.omissions.length} blocked-file requirement(s) from task ${i}`,
            event_json: JSON.stringify({ task_index: i, omissions: requirements.omissions }),
          });
        }
        if (protectedScopeOmissions.length > 0) {
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: removed ${protectedScopeOmissions.length} protected .env scope target(s) from task "${t.title}"`,
          );
        }
        // Strip only the redundant dev/code create_roots shape before schema
        // validation.
        const redundantRoots = stripRedundantCodeCreateRoots(t);
        if (redundantRoots.length > 0) {
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: stripped ${redundantRoots.length} redundant create root(s) from exact-file code task "${t.title}"`,
          );
        }
        const preValidationWi = getWorkItem(planJob.work_item_id);
        const preValidationWiMode = preValidationWi?.mode || "build";
        const preValidationArtifactPathRe = /(?:^|\/)\.posse\/resources\/artifacts(?:\/|$)/;
        const isPreValidationArtifactPath = (value) => {
          const normalized = String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
          const artifactRoot = artifactDirAbs.replace(/\/+$/, "");
          return normalized === artifactRoot
            || normalized.startsWith(`${artifactRoot}/`)
            || preValidationArtifactPathRe.test(normalized);
        };
        const hasPreValidationArtifactScope =
          isPreValidationArtifactPath(t.output_root)
          || (Array.isArray(t.create_roots) && t.create_roots.some(isPreValidationArtifactPath))
          || (Array.isArray(t.files_to_create) && t.files_to_create.some(isPreValidationArtifactPath));
        if (
          (preValidationWiMode !== "build"
            || (hasRequestedImageGenerationOutput(t, { pathOnlyIsIntent: false })
              && declaresOnlyArtifactScopeFromModule(t, artifactDirAbs)))
          && (t.job_type === "dev" || !t.job_type)
          && (!Array.isArray(t.files_to_modify) || t.files_to_modify.length === 0)
          && (!Array.isArray(t.files_to_delete) || t.files_to_delete.length === 0)
          && hasPreValidationArtifactScope
        ) {
          t.job_type = "artificer";
        }
        // Validate file kinds after artifact role normalization.
        const fileKindValidation = reconcilePlannerFileKinds(t, planReadRoot, {
          tasks,
          taskIndex: i,
          context: { workItemId: planJob.work_item_id, planJobId: planJob.id },
        });
        const validationErrors = [
          ...fileKindValidation.errors,
          ...validatePlannedTaskFromModule(t, i, tasks.length),
        ];
        if (validationErrors.length > 0) {
          const title = typeof t.title === "string" && t.title.trim() ? t.title.trim() : `task ${i}`;
          const artifactScopeRejected = String(t.job_type || "").trim().toLowerCase() === "artificer"
            && validationErrors.some((error) => /repo-wide write scope|below the repo root/i.test(error));
          if (validationErrors.some((error) => /^create_roots\[\d+\] /.test(error))) {
            underScopedDroppedTitles.push(title);
          }
          droppedTaskIndexes.add(i);
          worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped invalid task "${title}" — ${validationErrors.join("; ")}`);
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_TASK_INVALID,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `Dropped invalid planned task "${title}": ${validationErrors.join("; ")}`,
          });
          if (artifactScopeRejected) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.PLAN_SCOPE_REJECTED,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Dropped artifact task "${title}": broad create/output root from planner validation`,
              event_json: JSON.stringify({
                reason: "artifact_root_scope_rejected",
                validation_errors: validationErrors,
              }),
            });
          }
          continue;
        }
        const blockedDeps = Array.isArray(t.depends_on_index)
          ? t.depends_on_index.filter((depIdx) => droppedTaskIndexes.has(depIdx))
          : [];
        if (blockedDeps.length > 0) {
          const title = typeof t.title === "string" && t.title.trim() ? t.title.trim() : `task ${i}`;
          droppedTaskIndexes.add(i);
          worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped dependent task "${title}" — prerequisite task(s) ${plannerTaskLabels(blockedDeps)} were dropped`);
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_TASK_INVALID,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `Dropped dependent planned task "${title}": prerequisite task(s) ${plannerTaskLabels(blockedDeps)} were dropped`,
            event_json: JSON.stringify({
              reason: "dropped_dependency",
              dropped_dependencies: blockedDeps,
            }),
          });
          continue;
        }

        // Pivot: common LLM confusions between job_type and task_mode
        if (t.job_type === "code") {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: pivoted job_type "code" → "dev" in task "${t.title}"`);
          t.job_type = "dev";
        }
        if (t.task_mode === "dev") {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: pivoted task_mode "dev" → "code" in task "${t.title}"`);
          t.task_mode = "code";
        }
        // LLMs may put task_mode values in job_type — route to artificer
        if (ARTIFACT_TASK_MODE_VALUES.includes(t.job_type)) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: pivoted job_type "${t.job_type}" → "artificer" (task_mode="${t.job_type}") in task "${t.title}"`);
          if (!t.task_mode || t.task_mode === "code") t.task_mode = t.job_type;
          t.job_type = "artificer";
        }
        const jobType = PLANNER_ALLOWED_TYPES.has(t.job_type) ? t.job_type : "dev";
        if (t.job_type && t.job_type !== jobType) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: invalid job_type "${t.job_type}" in task "${t.title}" — defaulting to "dev"`);
        }
        if (jobType === "human_input") {
          const questions = Array.isArray(t.questions) && t.questions.length > 0
            ? t.questions : [t.task_spec || t.instructions || t.title];
          const spawnGate = (parentJobId) => spawnFromRole(plannerRole, "succeeded", "human_input", {
            work_item_id: planJob.work_item_id,
            title: t.title,
            parent_job_id: parentJobId,
            priority: t.priority || planJob.priority || "normal",
            model_tier: "cheap",
            payload_json: JSON.stringify({
              questions,
              context: t.task_spec || null,
              allow_best_judgment: false,
            }),
          });
          const questionOwner = {
            questions,
            taskIndex: Number.isInteger(t._planner_index) ? t._planner_index : i,
            title: t.title,
          };
          // createJob returns the plan's open gate for a second human_input
          // task: its questions join that gate rather than being dropped.
          let gate = spawnGate(planJob.id);
          let placement = placePlannerTaskQuestions(gate.id, questionOwner);
          if (!placement.ok) {
            // The open gate is being answered and cannot take more questions.
            // The plan holds its one open gate slot, so ask on a gate of its
            // own that follows the one being answered.
            const busyGateId = gate.id;
            gate = spawnGate(busyGateId);
            placement = placePlannerTaskQuestions(gate.id, questionOwner);
            if (!placement.ok) {
              throw new Error(`Planner task "${t.title}" could not ask its questions: gate #${gate.id} ${placement.reason}`);
            }
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: gate #${busyGateId} is being answered; task "${t.title}" asks on gate #${gate.id}`);
          } else if (placement.shared) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: task "${t.title}" asks its questions on gate #${gate.id}`);
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: gate.id,
              event_type: EVENT_TYPES.PLAN_HUMAN_INPUT_MERGED,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Added the questions of planner task "${t.title}" to open gate #${gate.id}`,
              event_json: JSON.stringify({
                gate_job_id: gate.id,
                task_index: questionOwner.taskIndex,
                task_title: t.title,
                question_ids: placement.question_ids,
                appended_question_ids: placement.appended_question_ids,
              }),
            });
          }
          if (!allCreatedJobIds.has(gate.id)) {
            allCreatedJobIds.add(gate.id);
            createdCount++;
          }
          if (!humanInputGateIds.includes(gate.id)) humanInputGateIds.push(gate.id);
          recordCompiledTaskJob(i, gate.id);
          jobMap.set(i, gate.id);
          recordPlannerDependencies(gate, t, i);
          continue;
        }
        // Planner output can cross the tier and effort enums; resolve known
        // aliases before checking the persisted job values.
        const normalizeTierAlias = (value) => {
          let current = value;
          for (let i = 0; i < 4; i++) {
            if (typeof current !== "string" || !Object.hasOwn(PLANNER_MODEL_TIER_ALIASES, current)) break;
            current = PLANNER_MODEL_TIER_ALIASES[current];
          }
          return current;
        };
        const usedTierSynonym = typeof t.model_tier === "string" && Object.hasOwn(PLANNER_MODEL_TIER_ALIASES, t.model_tier);
        const rawTier = usedTierSynonym ? normalizeTierAlias(t.model_tier) : t.model_tier;
        const modelTier = JOB_MODEL_TIERS.includes(rawTier) ? rawTier : getDefaultModelTierForRole(jobType);
      const plannerComplexityScore = normalizePlannerScore(t.planner_complexity_score ?? t.complexity);
      const plannerRiskScore = normalizePlannerScore(t.planner_risk_score ?? t.risk);
      const plannerVerificationScore = normalizePlannerScore(t.planner_failure_cost_score ?? t.verification_difficulty);
        if (t.model_tier && !usedTierSynonym && t.model_tier !== modelTier) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: normalized model_tier "${t.model_tier}" → "${modelTier}" in task "${t.title}"`);
        }
        const usedEffortSynonym = typeof t.reasoning_effort === "string" && Object.hasOwn(PLANNER_REASONING_EFFORT_ALIASES, t.reasoning_effort);
        const rawEffort = usedEffortSynonym ? PLANNER_REASONING_EFFORT_ALIASES[t.reasoning_effort] : t.reasoning_effort;
        const baseReasoningEffort = JOB_REASONING_EFFORTS.includes(rawEffort) ? rawEffort : getDefaultReasoningEffortForRole(jobType);
        const taskHasExplicitBudget = t.deepthink_budget != null || t.research_budget != null || t.deepthink != null;
        const taskBudgetSource = t.deepthink_budget != null
          ? "deepthink_budget"
          : t.research_budget != null
            ? "research_budget"
            : t.deepthink != null
              ? "deepthink"
              : null;
        const taskResearchBudget = t.deepthink_budget != null
          ? t.deepthink_budget
          : t.research_budget != null
            ? t.research_budget
            : t.deepthink != null
              ? researchBudgetFromDeepthink(!!t.deepthink)
              : "normal";
        const deepthinkBudget = taskHasExplicitBudget
          ? normalizeResearchBudget(taskResearchBudget)
          : "normal";
        const reasoningEffort = taskHasExplicitBudget
          ? researchBudgetToReasoningEffort(deepthinkBudget, baseReasoningEffort)
          : baseReasoningEffort;
        const deepthink = isResearchBudgetDeep(deepthinkBudget);
        if (t.reasoning_effort && (usedEffortSynonym || t.reasoning_effort !== baseReasoningEffort)) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: normalized reasoning_effort "${t.reasoning_effort}" → "${baseReasoningEffort}" in task "${t.title}"`);
        }
        if (taskHasExplicitBudget && baseReasoningEffort !== reasoningEffort) {
          const sourceValue = taskBudgetSource === "deepthink"
            ? String(!!t.deepthink)
            : deepthinkBudget;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: applied ${taskBudgetSource}="${sourceValue}": reasoning_effort "${baseReasoningEffort}" → "${reasoningEffort}" in task "${t.title}"`);
        }

        // ── Task mode validation ──
        let taskMode = t.task_mode || "code";
        if (taskMode !== "code" && !isValidTaskMode(taskMode)) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: invalid task_mode "${taskMode}" → "code" in task "${t.title}"`);
          taskMode = "code";
        }

        const wi = getWorkItem(planJob.work_item_id);
        const wiMode = wi?.mode || "build";
        const wiModeConfig = getWiModeConfig(wiMode);
        const intakeHints = getWorkItemIntakeHints(wi, wiMode);
        const explicitBindings = getExplicitIntakeBindingsFromModule(wi);
        const desiredOutputs = Array.isArray(explicitBindings.desiredOutputs) ? explicitBindings.desiredOutputs : [];
        const plannerRepoEditTask = jobType === "dev" && Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0;
        const plannerRepoMutationScope =
          (Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0)
          || (Array.isArray(t.files_to_delete) && t.files_to_delete.length > 0);
        const plannerRepoCreateScope = Array.isArray(t.files_to_create) && t.files_to_create.length > 0;
        const plannerRepoWritableScope = plannerRepoMutationScope || plannerRepoCreateScope;

        // ── DB-only task normalization (task_mode:"db") ──
        // A db task's entire write surface is the project database; it must
        // carry no file scope (locks/commit machinery key on task_mode:"db"
        // carrying none). Contradictory shapes degrade to dev/code — the file
        // scope wins. A db task compiled without a write-capable grant fails
        // fast at the developer preflight; warn here so the gap is visible in
        // plan events rather than only as a downstream job failure.
        if (taskMode === "db") {
          if (plannerRepoWritableScope) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: db task "${t.title}" carries file scope — demoted to dev/code`);
            taskMode = "code";
            t.task_mode = "code";
          } else {
            if (t.output_root) t.output_root = null;
            let dbWritePerms = [];
            try {
              dbWritePerms = projectDbEffectivePermissions({ projectDir: worker.projectDir, capability: "write" })
                .filter((perm) => perm !== "read");
            } catch {
              dbWritePerms = [];
            }
            if (dbWritePerms.length === 0) {
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: db task "${t.title}" compiled without a write-capable project DB grant — it will fail fast unless the grant is configured`);
            }
          }
        }
        const forceRepoOutput = explicitBindings.outputMode === "repo";
        const forceArtifactOutput = explicitBindings.outputMode === "artifact";
        const intakeDesiredOutputs = Array.isArray(intakeHints.desired_outputs)
          ? intakeHints.desired_outputs.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean)
          : [];
        const artifactOnlyOutputHint =
          !forceRepoOutput
          && (
            forceArtifactOutput
            || wiMode === "report"
            || wiMode === "image"
            || (intakeDesiredOutputs.includes("artifact") && !intakeDesiredOutputs.includes("repo"))
          );
        const hintedRepoDesignTask = !artifactOnlyOutputHint && looksLikeRepoDesignTaskFromModule(t, intakeHints);
        // Repo-output hints describe where the work item's deliverable lands.
        // An artificer task scoped wholly under the artifact root produces an
        // intermediate input that later promote/consumer tasks take into the
        // repo; it is not repo work, and a dev job cannot own its create_roots.
        const isArtifactProducer = (currentJobType) => currentJobType === "artificer"
          && declaresOnlyArtifactScopeFromModule(t, artifactDirAbs);

        // Repo-output bindings can rescue artifact-looking work, but not tasks
        // that are explicitly marked as image generation.
        if (forceRepoOutput && jobType === "artificer" && !isArtifactProducer(jobType) && wiMode === "build" && !t.needs_image_generation && taskMode !== "image") {
          t.job_type = "dev";
          if (taskMode !== "code") taskMode = "code";
          t.task_mode = "code";
          if (t.output_root) t.output_root = null;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: explicit output_mode=repo preserved "${t.title}" as dev/code`);
        }
        if (forceArtifactOutput && jobType === "dev" && wiMode === "build" && taskMode !== "code" && taskMode !== "db") {
          t.job_type = "artificer";
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: explicit output_mode=artifact preserved "${t.title}" as artificer/${taskMode}`);
        }

        // ── Infer image generation intent from task spec early ──
        // This must run before WI/build-mode routing and artifact reuse preflight so
        // provider-pinned image jobs can be narrowed or skipped deterministically.
        // An explicit needs_image_generation (true or false) from the planner is
        // honored; only an unset flag is inferred from the task wording.
        if (!t._file_kind_split_done && t.needs_image_generation == null && (jobType === "dev" || jobType === "artificer") && (taskMode === "code" || taskMode === "content" || taskMode === "image")) {
          const spec = (t.task_spec || t.instructions || t.title || "").toLowerCase();
          const referencesExistingAsset = /\b(use|reuse|keep|preserve|retain|show|display|place|position|align|style|restyle|resize|move|update|wire up|reference|references)\b[\s\S]{0,60}\b(existing|current|already)\b/.test(spec)
            || /\b(existing|current|already)\b[\s\S]{0,80}\b(logo|icon|image|images|banner|photo|graphic|artwork|illustration|asset|assets)\b/.test(spec);
          const explicitImageAsset = /\b(png|jpg|jpeg|webp|svg|illustration|photo|raster image|screenshot|mockup|thumbnail|hero image|image asset|dall-?e)\b/.test(spec);
          const explicitImageGeneration = hasRequestedImageGenerationOutput(t, { pathOnlyIsIntent: false });
          const structuredImageOutputs = collectRequestedImageOutputs(t, { includeText: false });
          const documentationArtifactIntent =
            taskMode !== "image"
            && structuredImageOutputs.length === 0
            && /\b(readme|markdown|\.md|report|documentation|docs?|usage note|intended use|explaining|describing)\b/.test(spec);
          const shouldInferImageGeneration =
            !forceRepoOutput
            && !hintedRepoDesignTask
            && !referencesExistingAsset
            && !documentationArtifactIntent
            // Sourced rasters (downloaded, fetched, copied from ...) or a
            // disclaimer of generation outrank image wording; only a
            // structural image signal still requests generation.
            && (taskMode === "image" || wiMode === "image" || !disclaimsImageGeneration(t))
            && (explicitImageGeneration || (!plannerRepoWritableScope && explicitImageAsset));
          if (shouldInferImageGeneration) {
            t.needs_image_generation = true;
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: inferred needs_image_generation from task spec in "${t.title}"`);
            if (taskMode === "code" && !plannerRepoEditTask) {
              const inferredTaskMode = wiMode === "build" ? "image" : wiModeConfig.defaultTaskMode;
              taskMode = inferredTaskMode;
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: inferred task_mode "${inferredTaskMode}" from image-generation task "${t.title}"`);
            }
          }
        }

        // ── WI-mode enforcement ──
        // If the WI has a non-build mode, force artifact task modes regardless
        // of what the planner emitted. This is the deterministic guardrail.
        const inferredPromote = inferPromoteTaskFromModule(t, artifactDirAbs);
        if (inferredPromote) {
          t = inferredPromote;
          tasks[i] = t;
          if (dropInvalidRewrittenTask(t, i, "inferred_promote")) continue;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: normalized artifact copy task "${t.title}" → "promote"`);
        }
        let normalizedJobType = PLANNER_ALLOWED_TYPES.has(t.job_type) ? t.job_type : jobType;
        const fileKindRoute = splitTaskByCreateFileKind(t, i, artifactDirAbs, { taskMode, normalizedJobType, wiMode });
        if (fileKindRoute?.replacements?.length > 0) {
          const linkedReplacements = imageRenamesWithLinkedPaths(tasks, fileKindRoute.replacements);
          for (let siblingIndex = 0; siblingIndex < tasks.length; siblingIndex += 1) {
            if (siblingIndex === i) continue;
            tasks[siblingIndex] = rewriteTaskImageOutputPaths(
              tasks[siblingIndex],
              linkedReplacements,
            );
          }
          for (const [from, to] of fileKindRoute.replacements) {
            worker.emit(
              planJob.id,
              `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: renamed ${from} -> ${to} (generate_image cannot produce ${path.posix.extname(from).slice(1) || "that format"})`,
            );
          }
        }
        if (fileKindRoute?.splitTasks?.length > 1) {
          if (splitGroupCrossesTaskCap(i, fileKindRoute.splitTasks.length)) {
            dropSplitGroupAtCap(t, i, fileKindRoute.splitTasks, "file_kind_split");
            continue;
          }
          rewriteDependenciesAfterSplit(tasks, i, fileKindRoute.splitTasks.length, fileKindRoute.finalIndex);
          rewritePendingDependenciesAfterSplit(i, fileKindRoute.splitTasks.length, fileKindRoute.finalIndex);
          for (const piece of fileKindRoute.splitTasks) {
            if (!Number.isInteger(piece._planner_index)) piece._planner_index = t._planner_index;
            if (!piece._planner_task) piece._planner_task = t._planner_task;
          }
          tasks.splice(i, 1, ...fileKindRoute.splitTasks);
          capExpandedTasks("file_kind_split");
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${fileKindRoute.reason} in task "${t.title}"`);
          i -= 1;
          continue;
        }
        if (fileKindRoute?.normalizedTask) {
          t = fileKindRoute.normalizedTask;
          tasks[i] = t;
          if (dropInvalidRewrittenTask(t, i, "file_kind_normalization")) continue;
          taskMode = t.task_mode || taskMode;
          normalizedJobType = PLANNER_ALLOWED_TYPES.has(t.job_type) ? t.job_type : jobType;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${fileKindRoute.reason} in task "${t.title}"`);
        }
        const repositoryRoute = routeTaskByRepository(t, i, subRepositories, { jobType: normalizedJobType });
        if (repositoryRoute?.splitTasks?.length > 1) {
          if (splitGroupCrossesTaskCap(i, repositoryRoute.splitTasks.length)) {
            dropSplitGroupAtCap(t, i, repositoryRoute.splitTasks, "repository_split");
            continue;
          }
          rewriteDependenciesAfterSplit(tasks, i, repositoryRoute.splitTasks.length, repositoryRoute.finalIndex);
          rewritePendingDependenciesAfterSplit(i, repositoryRoute.splitTasks.length, repositoryRoute.finalIndex);
          for (const piece of repositoryRoute.splitTasks) {
            if (!Number.isInteger(piece._planner_index)) piece._planner_index = t._planner_index;
            if (!piece._planner_task) piece._planner_task = t._planner_task;
          }
          tasks.splice(i, 1, ...repositoryRoute.splitTasks);
          capExpandedTasks("repository_split");
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${repositoryRoute.reason} in task "${t.title}"`);
          i -= 1;
          continue;
        }
        if (repositoryRoute?.normalizedTask) {
          t = repositoryRoute.normalizedTask;
          tasks[i] = t;
          worker.emit(planJob.id, `${C.dim}[plan-validate] WI#${planJob.work_item_id}: ${repositoryRoute.reason} for task "${t.title}"${C.reset}`);
        }
        const repoMutationScopeAfterSplit =
          (Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0)
          || (Array.isArray(t.files_to_delete) && t.files_to_delete.length > 0);
        const createKindSummaryAfterSplit = repoMutationScopeAfterSplit
          ? getCreateFileKindSummaryFromModule(t, artifactDirAbs)
          : null;
        if (
          repoMutationScopeAfterSplit
          && (normalizedJobType === "dev" || normalizedJobType === "artificer")
          && (taskMode === "image" || t.needs_image_generation)
          && (!createKindSummaryAfterSplit || createKindSummaryAfterSplit.imageFiles.length === 0)
          && !hasRequestedImageGenerationOutput(t)
        ) {
          t.job_type = "dev";
          taskMode = "code";
          t.task_mode = "code";
          t.needs_image_generation = false;
          if (t.output_root) t.output_root = null;
          if (Array.isArray(t.create_roots) && t.create_roots.length > 0) t.create_roots = [];
          normalizedJobType = "dev";
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: preserved repo-edit image-adjacent task "${t.title}" as dev/code`);
        }
        const plannerImageTask = taskMode === "image" || !!t.needs_image_generation;
        if (plannerImageTask && (normalizedJobType === "dev" || normalizedJobType === "artificer")) {
          t.job_type = "artificer";
          taskMode = "image";
          t.task_mode = "image";
          t.needs_image_generation = true;
          if (!t.output_root) t.output_root = artifactDirAbs;
          if (!Array.isArray(t.create_roots) || t.create_roots.length === 0) t.create_roots = [t.output_root];
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: preserved image task "${t.title}" as artificer/image`);
        }
        const plannerRepoEditTaskNormalized = normalizedJobType === "dev" && Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0;
        // Any dev create at a repo path (directory component, outside the
        // artifact root) is repository work, whatever its extension: data and
        // text files (json, txt, md) a task vendors or writes stay in the repo
        // instead of being coerced into artifacts.
        const plannerRepoCodeCreateTaskNormalized = normalizedJobType === "dev"
          && taskMode !== "image"
          && !t.needs_image_generation
          && (looksLikeRepoCodeCreationTaskFromModule(t, artifactDirAbs) || createsRepoPathFilesFromModule(t, artifactDirAbs));
        // The hinted-repo-design heuristic is a pattern match (keywords like
        // "admin"/"page" in both designIntent and repoSurface regexes). It
        // should lose to an explicit user binding of output_mode=artifact —
        // otherwise a plan artifact whose spec mentions the feature area
        // gets force-routed to repo code by downstream blocks via this flag.
        const artifactProducerTask = isArtifactProducer(normalizedJobType);
        const plannerRepoCodeTaskNormalized =
          plannerRepoEditTaskNormalized
          || plannerRepoCodeCreateTaskNormalized
          || (!artifactProducerTask && ((hintedRepoDesignTask && !forceArtifactOutput) || forceRepoOutput));

        // Downgrade artificer → dev only when the hinted-repo-design heuristic
        // fires AND the user hasn't explicitly bound the WI to artifact output.
        // The explicit binding wins over pattern matching — otherwise a task
        // whose spec mentions "admin" or "page" can get miscategorized just
        // because those words are in both designIntent and repoSurface regexes.
        if (
          (hintedRepoDesignTask || forceRepoOutput)
          && !forceArtifactOutput
          && normalizedJobType === "artificer"
          && !artifactProducerTask
          && !t.needs_image_generation
          && taskMode !== "image"
        ) {
          t.job_type = "dev";
          taskMode = "code";
          t.task_mode = "code";
          if (t.output_root) t.output_root = null;
          const reason = forceRepoOutput ? "explicit output_mode=repo" : "hinted repo design task";
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: preserved ${reason} "${t.title}" as dev/code`);
        }

        if (
          wiMode === "build"
          && taskMode === "code"
          && normalizedJobType === "dev"
          && !plannerRepoCodeTaskNormalized
          && looksLikeArtifactGenerationTaskFromModule(t, artifactDirAbs)
        ) {
          taskMode = "report";
          t.job_type = "artificer";
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: build WI rerouted artifact-like data task "${t.title}" → artificer/report`);
        }

        if (wiMode !== "build") {
          if (plannerRepoCodeTaskNormalized && taskMode !== "code") {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: preserved repo-edit task "${t.title}" as code-mode inside WI mode "${wiMode}"`);
            taskMode = "code";
          }
          // Force job_type to artificer for non-build WIs — artifact work belongs to the artificer role
          if (!plannerRepoCodeTaskNormalized && normalizedJobType === "dev") {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: WI mode "${wiMode}" routed job_type "dev" → "artificer" in task "${t.title}"`);
            t.job_type = "artificer";
          }
          // Force task_mode if planner emitted an invalid mode for this WI
          if (!plannerRepoCodeTaskNormalized && !wiModeConfig.allowedTaskModes.includes(taskMode)) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: WI mode "${wiMode}" forced task_mode "${taskMode}" → "${wiModeConfig.defaultTaskMode}" in task "${t.title}"`);
            taskMode = wiModeConfig.defaultTaskMode;
          }
          // Strip files_to_modify — artifact WIs don't touch repo files
          if (!plannerRepoCodeTaskNormalized && t.files_to_modify?.length > 0) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: WI mode "${wiMode}" stripped ${t.files_to_modify.length} files_to_modify in task "${t.title}"`);
            t.files_to_modify = [];
          }
          // Auto-populate output_root and create_roots if missing
          if (!plannerRepoCodeTaskNormalized && !t.output_root) t.output_root = artifactDirAbs;
          if (!plannerRepoCodeTaskNormalized && (!t.create_roots || t.create_roots.length === 0)) t.create_roots = [artifactDirAbs];
          // For image WI: force needs_image_generation
          if (!plannerRepoCodeTaskNormalized && wiMode === "image" && taskMode === "image" && !t.needs_image_generation) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: WI mode "image" auto-set needs_image_generation in task "${t.title}"`);
            t.needs_image_generation = true;
          }
        } else if (taskMode !== "code" && taskMode !== "db") {
          // Build WI with non-code task (image/content) — route to artificer.
          // Build WIs can mix code tasks (dev) with artifact tasks (artificer).
          // db tasks are excluded: they stay dev jobs with no artifact dirs.
          if (plannerRepoCodeTaskNormalized && !t.needs_image_generation && taskMode !== "image") {
            taskMode = "code";
            t.task_mode = "code";
            if (t.output_root) t.output_root = null;
          } else if (normalizedJobType === "dev") {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: build WI routed non-code task_mode "${taskMode}" → artificer in task "${t.title}"`);
            t.job_type = "artificer";
          }
          // Set up artifact dirs for the artificer
          if (!plannerRepoCodeTaskNormalized && !t.output_root) t.output_root = artifactDirAbs;
          if (!plannerRepoCodeTaskNormalized && (!t.create_roots || t.create_roots.length === 0)) t.create_roots = [artifactDirAbs];
          // Auto-set needs_image_generation for image tasks
          if (!plannerRepoCodeTaskNormalized && taskMode === "image" && !t.needs_image_generation) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: build WI auto-set needs_image_generation in task "${t.title}"`);
            t.needs_image_generation = true;
          }
        }

          let promoteFollowUp = null;
          if (
            wiMode === "build"
            && taskMode === "code"
            && (PLANNER_ALLOWED_TYPES.has(t.job_type) ? t.job_type : jobType) === "dev"
            && looksLikeStructuredDataRepoTransformTaskFromModule(t, artifactDirAbs)
          ) {
            const reroutePlan = buildStructuredDataPromotePlanFromModule(t, artifactDirAbs);
            if (reroutePlan) {
              t = reroutePlan.artifactTask;
              tasks[i] = t;
              if (dropInvalidRewrittenTask(t, i, "structured_data_artifact_reroute")) continue;
              if (dropInvalidRewrittenTask(reroutePlan.promoteTask, i, "structured_data_promote_follow_up")) continue;
              taskMode = "content";
              promoteFollowUp = reroutePlan.promoteTask;
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: rerouted structured data transform "${t.title}" → artificer + promote`);
            }
          }

          // Re-resolve jobType after WI-mode enforcement may have changed it
          let finalJobType = PLANNER_ALLOWED_TYPES.has(t.job_type) ? t.job_type : jobType;

          // Dev is for repo edits. Image generation always belongs to artificer.
          const finalRepoMutationScope =
            (Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0)
            || (Array.isArray(t.files_to_delete) && t.files_to_delete.length > 0);
          if (finalJobType === "dev" && finalRepoMutationScope && (taskMode === "image" || t.needs_image_generation) && !hasRequestedImageGenerationOutput(t)) {
            taskMode = "code";
            t.task_mode = "code";
            t.needs_image_generation = false;
            if (t.output_root) t.output_root = null;
            if (Array.isArray(t.create_roots) && t.create_roots.length > 0) t.create_roots = [];
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: preserved repo-edit image-adjacent task "${t.title}" as dev/code`);
          }

          // Dev is for repo edits. Image generation always belongs to artificer.
          if (finalJobType === "dev" && !finalRepoMutationScope && (taskMode === "image" || t.needs_image_generation)) {
            finalJobType = "artificer";
            taskMode = "image";
            t.job_type = "artificer";
            t.task_mode = "image";
            t.needs_image_generation = true;
            if (!t.output_root) t.output_root = artifactDirAbs;
            if (!Array.isArray(t.create_roots) || t.create_roots.length === 0) t.create_roots = [t.output_root];
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: rerouted image-generation task "${t.title}" from dev to artificer/image`);
          }

          if (finalJobType === "dev" && taskMode === "code" && !hasWritableScope(t) && desiredOutputs.includes("repo")) {
          t = buildIntermediateReportTask(t, artifactDirAbs, desiredOutputs);
            tasks[i] = t;
            taskMode = "report";
            finalJobType = "artificer";
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: rerouted zero-scope repo-bound task "${t.title}" → artificer/report for intermediate evidence`);
          }

          if (finalJobType === "dev" && taskMode === "code") {
            const hasModifyScope = Array.isArray(t.files_to_modify) && t.files_to_modify.length > 0;
            const hasCreateScope = Array.isArray(t.files_to_create) && t.files_to_create.length > 0;
            const hasDeleteScope = Array.isArray(t.files_to_delete) && t.files_to_delete.length > 0;
            const broadNarrowScope = broadNarrowScopedCodeTaskSignal(t);
            const shouldDropForBroadNarrowScope = underScopedBroadGateMode === "enforce" && broadNarrowScope === "strong";
            if (underScopedBroadGateMode !== "off" && broadNarrowScope) {
              const level = shouldDropForBroadNarrowScope ? C.red : C.yellow;
              worker.emit(
                planJob.id,
                `${level}[plan-scope]${C.reset} WI#${planJob.work_item_id}: broad code task "${t.title}" has narrow writable scope (${underScopedBroadGateMode})`
              );
              if (!shouldDropForBroadNarrowScope) {
                logEvent({
                  work_item_id: planJob.work_item_id,
                  job_id: planJob.id,
                  event_type: EVENT_TYPES.PLAN_TASK_SCOPE_WARNING,
                  actor_type: EVENT_ACTORS.SYSTEM,
                  message: `Broad code task "${t.title}" has narrow writable scope`,
                  event_json: JSON.stringify({
                    gate_mode: underScopedBroadGateMode,
                    files_to_modify: t.files_to_modify || [],
                    files_to_create: t.files_to_create || [],
                    files_to_delete: t.files_to_delete || [],
                    create_roots: t.create_roots || [],
                  }),
                });
              }
            }
            if (
              shouldDropForBroadNarrowScope
              || (
                researchCandidateCount > 3
                && !hasModifyScope
                && !hasCreateScope
                && !hasDeleteScope
              )
            ) {
              underScopedDroppedTitles.push(t.title);
              const reason = shouldDropForBroadNarrowScope
                ? `broad task with narrow writable scope in enforce mode (${underScopedBroadGateMode})`
                : `research identified ${researchCandidateCount} candidate files but files_to_modify/files_to_create/files_to_delete are all empty`;
              worker.emit(
                planJob.id,
                `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped under-scoped code task "${t.title}" — ${reason}`
              );
              logEvent({
                work_item_id: planJob.work_item_id,
                job_id: planJob.id,
                event_type: EVENT_TYPES.PLAN_TASK_INVALID,
                actor_type: EVENT_ACTORS.SYSTEM,
                message: `Dropped under-scoped code task "${t.title}": ${reason}`,
                event_json: JSON.stringify({
                  reason: shouldDropForBroadNarrowScope ? "broad_narrow_scope_enforce" : "research_candidates_missing_scope",
                  research_candidate_count: researchCandidateCount,
                  gate_mode: underScopedBroadGateMode,
                }),
              });
              droppedTaskIndexes.add(i);
              continue;
            }
            const webAssetScopeRepair = repairWebAssetCreateScope(t);
            if (webAssetScopeRepair.changed) {
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: repaired web asset create scope for task "${t.title}" → ${webAssetScopeRepair.files.join(", ")}`);
              // The repair runs after schema validation and grants a root over
              // the files it re-pointed; the writing handoff rejects any root.
              stripRedundantCodeCreateRoots(t, { jobType: finalJobType, taskMode });
            }
          }

          if (finalJobType === "dev" && taskMode === "code" && t.output_root) {
            const normalizedArtifactDir = artifactDirAbs.replace(/\\/g, "/").replace(/\/+$/, "");
            const artifactPathRe = /(?:^|\/)\.posse\/resources\/artifacts(?:\/|$)/;
            const isArtifactPath = (value) => {
              const normalized = String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
              return normalized === normalizedArtifactDir
                || normalized.startsWith(`${normalizedArtifactDir}/`)
                || artifactPathRe.test(normalized);
            };
            const normalizedOutputRoot = String(t.output_root || "").replace(/\\/g, "/").replace(/\/+$/, "");
            if (isArtifactPath(normalizedOutputRoot)) {
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: stripped artifact output_root from repo code task "${t.title}"`);
              t.output_root = null;
              if (Array.isArray(t.create_roots) && t.create_roots.every((root) => isArtifactPath(root))) {
                t.create_roots = [];
              }
            }
          }

          // Artifact jobs within the same WI should not all contend on the shared
          // WI artifact root. Give each non-code artificer task its own output dir
          // unless the planner explicitly scoped it somewhere else.
          const shouldRunArtifactPreflight =
            (finalJobType === "artificer" && taskMode !== "code")
            || (!!t.needs_image_generation && !!t.output_root && Array.isArray(t.files_to_create) && t.files_to_create.length > 0);

        if (shouldRunArtifactPreflight) {
          const defaultRoot = artifactDirAbs.replace(/\/+$/, "");
          const plannedOutputRoot = t.output_root ? path.resolve(worker.projectDir, t.output_root).replace(/\\/g, "/") : defaultRoot;
          const plannedFilesToCreate = Array.isArray(t.files_to_create) ? [...t.files_to_create] : [];
          scopeArtifactOutputRoot(t, i, taskMode);

          const priorArtifactInputRoots = derivePriorArtifactInputRoots(t, i);
          if (priorArtifactInputRoots.length > 0) {
            const existingInputRoots = Array.isArray(t.input_roots) ? t.input_roots : [];
            t.input_roots = [...new Set([...existingInputRoots, ...priorArtifactInputRoots])];
            worker.emit(planJob.id, `${C.cyan}[plan-validate]${C.reset} WI#${planJob.work_item_id}: added ${priorArtifactInputRoots.length} prior artifact input root(s) for task "${t.title}"`);
          }

          if (taskMode === "report" && (!Array.isArray(t.files_to_create) || t.files_to_create.length === 0)) {
            const namedDeliverables = inferNamedReportDeliverables(t);
            t.files_to_create = namedDeliverables.length > 0 ? namedDeliverables : ["report.md"];
            const source = namedDeliverables.length > 0 ? "named" : "default";
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: synthesized ${source} report deliverable file scope for task "${t.title}"`);
          }

          if (taskMode !== "content") {
            const normalizedFilesToCreate = normalizeArtifactCreateFiles(t.files_to_create || [], t.output_root || defaultRoot,
              { projectDir: worker.projectDir, resourcesDir: getResourcesDir(worker.projectDir) });
            if (JSON.stringify(normalizedFilesToCreate) !== JSON.stringify(t.files_to_create || [])) {
              t.files_to_create = normalizedFilesToCreate;
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: rebased artifact files_to_create into output_root for task "${t.title}"`);
            }

            // The task text still names the planner's output location; point
            // it at the compiled one so the worker sees a single output path.
            const movedOutputPaths = movedOutputPathReplacements({
              projectDir: worker.projectDir,
              filesToCreate: plannedFilesToCreate,
              fromRoot: plannedOutputRoot,
              toRoot: t.output_root || defaultRoot,
            });
            if (movedOutputPaths.length > 0) {
              Object.assign(t, rewriteArtifactReferences(t, movedOutputPaths));
              rewriteDownstreamArtifactReferences(tasks, i, movedOutputPaths);
              worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: rewrote moved output file references for task "${t.title}" and its consumers`);
            }
          }

          // Existing files may be rejected, stale, or from a different task.
          // Preserve the requested scope and execute/assess the new contract;
          // file existence is not accepted provenance for completing a job.
        }

        if (finalJobType === "artificer") {
          const broadRoot = [
            t.output_root,
            ...(Array.isArray(t.create_roots) ? t.create_roots : []),
          ].map(broadPlannerRoot).find(Boolean);
          if (broadRoot) {
            droppedTaskIndexes.add(i);
            worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped task "${t.title}" — artifact create/output scope must not target the repo root (${broadRoot})`);
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.PLAN_SCOPE_REJECTED,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Dropped artifact task "${t.title}": broad create/output root ${broadRoot}`,
            });
            continue;
          }
        }

        if (finalJobType === "promote") {
          const promoteOutputDirRoute = routePromoteTaskByOutputDir(t, i, tasks, artifactDirAbs);
          if (promoteOutputDirRoute?.splitTasks?.length > 1) {
            if (splitGroupCrossesTaskCap(i, promoteOutputDirRoute.splitTasks.length)) {
              dropSplitGroupAtCap(t, i, promoteOutputDirRoute.splitTasks, "promote_output_dir_split");
              continue;
            }
            // Split promotes are not chained to each other, so anything that
            // waited on the promote task waits on every piece.
            rewriteDependenciesAfterSplit(tasks, i, promoteOutputDirRoute.splitTasks.length, promoteOutputDirRoute.finalIndex, { fanOut: true });
            rewritePendingDependenciesAfterSplit(i, promoteOutputDirRoute.splitTasks.length, promoteOutputDirRoute.finalIndex, { fanOut: true });
            tasks.splice(i, 1, ...promoteOutputDirRoute.splitTasks);
            capExpandedTasks("promote_output_dir_split");
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${promoteOutputDirRoute.reason}`);
            i -= 1;
            continue;
          }
          if (promoteOutputDirRoute?.normalizedTask) {
            t = promoteOutputDirRoute.normalizedTask;
            tasks[i] = t;
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${promoteOutputDirRoute.reason}`);
          }
        }

        if (dropInvalidRewrittenTask(t, i, "final_rewrite_validation")) continue;

        // ── Protocol-driven image capability validation ──
        // The image provider belongs to the generate_image tool call, not to
        // the artificer's chat provider assignment.
        let provider = null;
        const compiledRole = delegationRoleForJobTypeFromModule(finalJobType);
        const compiledRoleProviders = getAvailableProviders(compiledRole);
        if (finalJobType !== "promote" && compiledRoleProviders.length <= 1) {
          provider = compiledRoleProviders[0] || getProviderName(compiledRole);
        }
        let imageRoute = null;
        let imageProviderUnavailable = false;
        let imageProviderUnavailableReason = null;
        if (t.needs_image_generation && finalJobType === "artificer" && taskMode !== "code") {
          imageRoute = resolveImageExecutionProviderFromModule({ needs_image_generation: true });
          if (imageRoute.readiness.ready) {
            worker.emit(planJob.id, `${C.cyan}[plan-validate]${C.reset} WI#${planJob.work_item_id}: image task "${t.title}" will use generate_image via ${imageRoute.provider}/${imageRoute.model}`);
          } else {
            imageProviderUnavailable = true;
            imageProviderUnavailableReason = imageRoute.readiness.reason || NO_IMAGE_PROVIDERS_AVAILABLE;
            worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: task "${t.title}" requires image generation — ${imageProviderUnavailableReason}`);
          }
        }

        if (finalJobType === "promote") {
          const resolvedSourceDir = resolvePromoteSourceDir(t, tasks, artifactDirAbs);
          if (resolvedSourceDir) t.source_dir = resolvedSourceDir;
        }

        // Build payload — promote jobs get a minimal deterministic payload
        const devMode = finalJobType === "dev" && taskMode === "code"
          ? normalizeDevMode(t.dev_mode, { fallback: DEFAULT_DEV_MODE })
          : null;
        if (finalJobType === "dev" && taskMode === "code" && t.dev_mode && !isValidDevMode(String(t.dev_mode).trim().toLowerCase().replace(/[\s-]+/g, "_"))) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: normalized dev_mode "${t.dev_mode}" → "${devMode}" in task "${t.title}"`);
        }
        let taskSkillIds = [];
        const plannerSkillIds = Array.isArray(t.skills) ? t.skills : [];
        if (t.skills != null && !Array.isArray(t.skills)) {
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ignored non-array skills field in task "${t.title}"`);
        }
        if (plannerSkillIds.length > 0 && finalJobType === "dev" && taskMode === "code") {
          const skillValidation = validateSkillIds(plannerSkillIds, compiledRole);
          taskSkillIds = skillValidation.valid;
          for (const id of skillValidation.invalid) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.SKILL_SKIPPED_UNKNOWN,
              actor_type: EVENT_ACTORS.PLANNER,
              message: `Planner selected unknown skill ${id} for task "${t.title}"`,
              event_json: JSON.stringify({ skill_id: id, task_title: t.title, role: compiledRole }),
            });
          }
          for (const id of skillValidation.disabled) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.SKILL_SKIPPED_DISABLED,
              actor_type: EVENT_ACTORS.PLANNER,
              message: `Planner selected disabled skill ${id} for task "${t.title}"`,
              event_json: JSON.stringify({ skill_id: id, task_title: t.title, role: compiledRole }),
            });
          }
        } else if (plannerSkillIds.length > 0) {
          for (const id of plannerSkillIds) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.SKILL_SKIPPED_DISABLED,
              actor_type: EVENT_ACTORS.PLANNER,
              message: `Planner selected skill ${id} for non-dev task "${t.title}"`,
              event_json: JSON.stringify({ skill_id: id, task_title: t.title, job_type: finalJobType, task_mode: taskMode, reason: "skills_dev_only" }),
            });
          }
        }
        if (shouldInferFrontendDesignSkill(t, { finalJobType, taskMode })) {
          const skillValidation = validateSkillIds([FRONTEND_DESIGN_SKILL_ID], compiledRole);
          if (skillValidation.valid.includes(FRONTEND_DESIGN_SKILL_ID)) {
            if (!taskSkillIds.includes(FRONTEND_DESIGN_SKILL_ID)) {
              taskSkillIds = mergeSkillId(taskSkillIds, FRONTEND_DESIGN_SKILL_ID);
              logEvent({
                work_item_id: planJob.work_item_id,
                job_id: planJob.id,
                event_type: EVENT_TYPES.SKILL_INFERRED,
                actor_type: EVENT_ACTORS.SYSTEM,
                message: `Inferred ${FRONTEND_DESIGN_SKILL_ID} for frontend task "${t.title}"`,
                event_json: JSON.stringify({ skill_id: FRONTEND_DESIGN_SKILL_ID, task_title: t.title, role: compiledRole, reason: "frontend_design_task" }),
              });
            }
          } else if (skillValidation.invalid.includes(FRONTEND_DESIGN_SKILL_ID)) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.SKILL_SKIPPED_UNKNOWN,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Inferred unknown skill ${FRONTEND_DESIGN_SKILL_ID} for task "${t.title}"`,
              event_json: JSON.stringify({ skill_id: FRONTEND_DESIGN_SKILL_ID, task_title: t.title, role: compiledRole, reason: "frontend_design_task" }),
            });
          } else if (skillValidation.disabled.includes(FRONTEND_DESIGN_SKILL_ID)) {
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.SKILL_SKIPPED_DISABLED,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Inferred disabled skill ${FRONTEND_DESIGN_SKILL_ID} for task "${t.title}"`,
              event_json: JSON.stringify({ skill_id: FRONTEND_DESIGN_SKILL_ID, task_title: t.title, role: compiledRole, reason: "frontend_design_task" }),
            });
          }
        }
        let normalizedPromotePayload = null;
        let promoteClaim = null;
        if (finalJobType === "promote") {
          normalizedPromotePayload = normalizePromoteMappingsFromModule(t, artifactDirAbs, { projectDir: worker.projectDir });
          if (!Array.isArray(normalizedPromotePayload.mappings) || normalizedPromotePayload.mappings.length === 0) {
            droppedTaskIndexes.add(i);
            const message = `Dropped promote task "${t.title}": no valid repo-relative or proven web-root destination`;
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.JOB_DROPPED_INVALID_PROMOTE,
              actor_type: EVENT_ACTORS.PLANNER,
              message,
              event_json: JSON.stringify({
                task_title: t.title,
                source_dir: normalizedPromotePayload.source_dir || null,
              }),
            });
            continue;
          }
          promoteClaim = validatePromoteDestinationClaim(normalizedPromotePayload, {
            title: t.title,
            taskIndex: i,
            preferred: t._file_kind_split_done === true && Number.isInteger(t._split_promote_source_index),
          });
          if (!promoteClaim.ok) {
            dropDuplicatePromoteTask(promoteClaim, t.title);
            // The surviving promote installs the same destinations: wait on it,
            // as a superseded promote's dependents do.
            const survivor = promoteClaimsByJobId.get(promoteClaim.conflict.jobId);
            if (survivor) {
              survivor.taskIndexes.push(i);
              jobMap.set(i, survivor.jobId);
            }
            continue;
          }
        }

        const shouldApplyExecutionPolicy = finalJobType === "dev" && taskMode === "code";
        // A sub-repository job runs, tests, and verifies at that repository's
        // root, which planners read inside the project checkout.
        const taskRoot = t.repository ? path.join(planReadRoot, t.repository) : planReadRoot;
        // Validate the planner's declared test command with the same
        // allowlist the frozen-test runtime applies. A command the runtime
        // will reject must not raise the assessor's pass-confidence floor —
        // it can never produce the executable evidence the floor assumes.
        let plannerTestCommandValid = null;
        let operationalCommandApproval = null;
        let rejectedPlannerTestCommand = null;
        const indexed = !!testRunner.sync("status", taskRoot);
        const declaredTestCommand = !indexed && typeof t.test_command === "string" ? t.test_command.trim() : "";
        const requestedTestsToRun = Array.isArray(t.tests_to_run) ? repositoryRelativeTests(t.repository, t.tests_to_run, subRepositories) : [];
        const unitTestCapability = requestedTestsToRun.length > 0
          ? discoverUnitTestCapability({ projectDir: taskRoot })
          : null;
        const compiledTestsToRun = [...new Set(requestedTestsToRun
          .map((value) => String(value || "").trim().replace(/\\/g, "/"))
          .filter((value) => unitTestCapability?.available && unitTestCapability.files.includes(value)))]
          .slice(0, 24);
        const writeTests = t.write_tests === true;
        if (shouldApplyExecutionPolicy && !pinnedTestCommand) {
          if (declaredTestCommand) {
            const testCommandValidation = validatePlannerTestCommand(declaredTestCommand);
            const repositoryValidation = testCommandValidation.ok
              ? validatePlannerTestCommandForRepository(declaredTestCommand, taskRoot, { filesToCreate: repositoryPayloadScope(t).files_to_create || [] })
              : testCommandValidation;
            plannerTestCommandValid = repositoryValidation.ok;
            // A Node script with arguments in a repository that declares no
            // runner is an operational command, not an invalid test.
            const undeclaredRunnerApproval = testCommandValidation.ok
              && repositoryValidation.reason === "repository_test_runner_not_declared"
              ? operationalCommandApprovalRequest(declaredTestCommand, { cwd: taskRoot })
              : null;
            if (undeclaredRunnerApproval) {
              operationalCommandApproval = undeclaredRunnerApproval;
              worker.emit(
                planJob.id,
                `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: test command "${declaredTestCommand.slice(0, 60)}" for task "${t.title}" is an operational command (${repositoryValidation.reason}) — assessor policy treats the task as untested; exact-command human approval is required before post-change execution`,
              );
            } else if (testCommandValidation.ok && !repositoryValidation.ok) {
              rejectedPlannerTestCommand = {
                schema_version: 1,
                failure_class: "verification_plan_invalid",
                command: declaredTestCommand,
                reason: repositoryValidation.reason,
                detected_phase: "plan_compile",
              };
              worker.emit(
                planJob.id,
                `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: omitted invalid repository test command "${declaredTestCommand.slice(0, 60)}" for task "${t.title}" (${repositoryValidation.reason}); deterministic changed-file checks remain required`,
              );
            } else if (!testCommandValidation.ok) {
              operationalCommandApproval = operationalCommandApprovalRequest(declaredTestCommand);
              if (operationalCommandApproval) {
                worker.emit(
                  planJob.id,
                  `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: test command "${declaredTestCommand.slice(0, 60)}" for task "${t.title}" is an operational command (${testCommandValidation.reason}) — assessor policy treats the task as untested; exact-command human approval is required before post-change execution`,
                );
              } else {
                rejectedPlannerTestCommand = {
                  schema_version: 1,
                  failure_class: "verification_plan_invalid",
                  command: declaredTestCommand,
                  reason: testCommandValidation.reason,
                  detected_phase: "plan_compile",
                };
                worker.emit(
                  planJob.id,
                  `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: omitted unsafe test command "${declaredTestCommand.slice(0, 60)}" for task "${t.title}" (${testCommandValidation.reason}); deterministic changed-file checks remain required`,
                );
              }
            }
          }
        }
        const compiledTestCommand = pinnedTestCommand
          || (rejectedPlannerTestCommand || indexed ? null : (t.test_command || null));
        // The registry the planner read, not the main checkout: a replan or
        // follow-up plan reads the work item's own tree.
        const repositoryVerificationSnapshot = shouldApplyExecutionPolicy
          ? plannedRepositoryVerificationSnapshot({
              projectDir: taskRoot,
              validateCommand: (command) => validatePlannerTestCommandForRepository(command, taskRoot),
            })
          : null;
        const executionPolicy = shouldApplyExecutionPolicy
          ? resolveTaskExecutionPolicy({
              task: t,
              jobType: finalJobType,
              taskMode,
              currentModelTier: modelTier,
              currentReasoningEffort: reasoningEffort,
              plannerModelTierExplicit: JOB_MODEL_TIERS.includes(rawTier),
              plannerReasoningEffortExplicit: JOB_REASONING_EFFORTS.includes(rawEffort),
              taskAbPinnedTestCommand: Boolean(pinnedTestCommand),
              plannerTestCommandValid,
            })
          : null;
        const resolvedModelTier = finalJobType === "promote"
          ? "cheap"
          : executionPolicy?.dev?.model_tier || modelTier;
        const resolvedReasoningEffort = finalJobType === "promote"
          ? "low"
          : executionPolicy?.dev?.reasoning_effort || reasoningEffort;
        const resolvedMaxTurnsOverride = executionPolicy?.dev?.max_turns_override || null;
        const resolvedRiskTags = executionPolicy?.risk_tags || normalizeRiskTags(t.risk_tags);
        if (executionPolicy && (resolvedModelTier !== modelTier || resolvedReasoningEffort !== reasoningEffort)) {
          const policyChanges = [];
          if (resolvedModelTier !== modelTier) {
            policyChanges.push(`model_tier "${modelTier}" → "${resolvedModelTier}"`);
          }
          if (resolvedReasoningEffort !== reasoningEffort) {
            policyChanges.push(`reasoning_effort "${reasoningEffort}" → "${resolvedReasoningEffort}"`);
          }
          const reasons = Array.isArray(executionPolicy.dev?.reasons) && executionPolicy.dev.reasons.length > 0
            ? executionPolicy.dev.reasons.join("; ")
            : "execution policy";
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: policy adjusted ${policyChanges.join(", ")} in task "${t.title}" (${reasons})`);
        }
        const payloadScope = repositoryPayloadScope(t);
        const planAnchor = finalJobType === "dev" && taskMode === "code"
          ? snapshotPlanAnchor(taskRoot, [
              ...(payloadScope.files_to_modify || []),
              ...(payloadScope.files_to_create || []),
              ...(payloadScope.files_to_delete || []),
            ])
          : null;
        const nestedDevBrief = finalJobType === "dev" && taskMode === "code"
          && subRepositories.some(repository => repository.path === t.repository)
          ? readSubRepositoryDevBrief({
              projectDir: path.join(worker.projectDir, t.repository), commit: planAnchor?.base_commit,
              files: [...(payloadScope.files_to_modify || []), ...(payloadScope.files_to_delete || [])],
            })
          : null;
        const devBriefResult = finalJobType === "dev" && taskMode === "code" && !t.repository
          ? sanitizePlannerDevBrief(t.dev_brief, worker.projectDir)
          : { brief: nestedDevBrief?.brief || null, droppedFiles: [], droppedHashRefs: [] };
        if (devBriefResult.droppedFiles.length > 0 || devBriefResult.droppedHashRefs.length > 0) {
          const droppedCount = devBriefResult.droppedFiles.length + devBriefResult.droppedHashRefs.length;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: dropped ${droppedCount} ATLAS dev_brief item(s) in task "${t.title}"`);
        }
        let activeHashRefPacket = devBriefResult.hashRefPacket || null;
        if (!activeHashRefPacket && finalJobType === "dev" && taskMode === "code" && !t.repository && researchMaterialFallbackPacket && researchFallbackCoversTask(t)) {
          activeHashRefPacket = researchMaterialFallbackPacket;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: filled missing ATLAS hash_ref_packet for task "${t.title}" from the researcher's highest-priority material ref`);
        }
        const compiledTaskSpec = withRepositoryNote(t.repository, t.task_spec || t.instructions || "");
        const plannerTaskRewrite = finalJobType === "promote"
          ? null
          : compilerRewriteRecord(t._planner_task, {
              jobType: finalJobType,
              taskMode,
              title: t.title,
              needsImageGeneration: !!t.needs_image_generation,
              taskSpec: compiledTaskSpec,
            });
        const payloadJson = finalJobType === "promote"
          ? JSON.stringify(normalizedPromotePayload)
          : JSON.stringify({
              task_spec: compiledTaskSpec,
              ...(t._plan_task_id ? { _plan_task_id: t._plan_task_id } : {}),
              ...(t._shared_contracts?.length ? { _shared_contracts: t._shared_contracts } : {}),
              deepthink_budget: deepthinkBudget,
              deepthink,
              task_mode: taskMode,
              ...(devMode ? { dev_mode: devMode } : {}),
              needs_image_generation: !!t.needs_image_generation,
              ...(imageRoute?.provider ? {
                image_provider: imageRoute.provider,
                image_model: imageRoute.model || null,
              } : {}),
              output_root: t.output_root || null,
              input_roots: t.input_roots || [],
              files_to_modify: payloadScope.files_to_modify || [],
              files_to_create: payloadScope.files_to_create || [],
              files_to_delete: payloadScope.files_to_delete || [],
              ...(t.repository ? { repository: t.repository } : {}),
              ...(environment.gateId && finalJobType === "dev" ? { _environment_setup_gate_id: environment.gateId } : {}),
              ...(planAnchor ? {
                _plan_base_commit: planAnchor.base_commit,
                _plan_file_sha256: planAnchor.file_sha256,
              } : {}),
              create_roots: payloadScope.create_roots || [],
              ...(payloadScope.must_modify?.length > 0 ? { must_modify: payloadScope.must_modify } : {}),
              ...(protectedScopeOmissions.length > 0 ? { protected_scope_omissions: protectedScopeOmissions } : {}),
              _requirement_contracts: requirementContracts,
              ...(requirements.omissions.length > 0 ? { _blocked_file_requirements: requirements.omissions } : {}),
              success_criteria: Array.isArray(t.success_criteria) ? t.success_criteria : t.success_criteria ? [t.success_criteria] : [],
              test_command: compiledTestCommand,
              tests_to_run: compiledTestsToRun,
              ...(indexed ? { _indexed_tests: true, verification_check_ids: Array.isArray(t.verification_check_ids) ? t.verification_check_ids : [] } : {}),
              ...(repositoryVerificationSnapshot ? { _repository_verification_plan_snapshot: repositoryVerificationSnapshot } : {}),
              write_tests: writeTests,
              ...(pinnedTestCommand ? { _task_ab_test_command: true } : {}),
              ...(rejectedPlannerTestCommand ? { _verification_plan_invalid: rejectedPlannerTestCommand } : {}),
              ...(operationalCommandApproval ? {
                _operational_command_approval_required: {
                  schema_version: operationalCommandApproval.schema_version,
                  command_sha256: operationalCommandApproval.command_sha256,
                  validation_reason: operationalCommandApproval.validation_reason,
                  execution_phase: operationalCommandApproval.execution_phase,
                  verification_eligible: false,
                },
              } : {}),
              ...(devBriefResult.brief ? { dev_brief: devBriefResult.brief } : {}),
              ...(activeHashRefPacket ? { hash_ref_packet: activeHashRefPacket } : {}),
              ...(devBriefResult.droppedFiles.length > 0 ? { dropped_dev_brief_files: devBriefResult.droppedFiles } : {}),
              ...(devBriefResult.droppedHashRefs.length > 0 ? { dropped_dev_brief_hash_refs: devBriefResult.droppedHashRefs } : {}),
              _planner_set_files: (t.files_to_modify?.length > 0 || t.files_to_create?.length > 0 || t.files_to_delete?.length > 0) || false,
              risk: executionPolicy?.risk_score ?? plannerRiskScore,
              risk_tags: resolvedRiskTags,
              scope_confidence: executionPolicy?.scope_confidence || t.scope_confidence || null,
              verification_difficulty: plannerVerificationScore,
              planner_complexity_score: plannerComplexityScore,
              planner_risk_score: plannerRiskScore,
              planner_context_score: null,
              planner_failure_cost_score: plannerVerificationScore,
              ...(resolvedMaxTurnsOverride ? { _max_turns_override: resolvedMaxTurnsOverride } : {}),
              ...(executionPolicy?.assessor?.model_tier ? { _assess_model_tier: executionPolicy.assessor.model_tier } : {}),
              ...(executionPolicy?.assessor?.reasoning_effort ? { _assess_reasoning_effort: executionPolicy.assessor.reasoning_effort } : {}),
              ...(executionPolicy?.assessor?.pass_confidence_floor ? { _assess_pass_confidence_floor: executionPolicy.assessor.pass_confidence_floor } : {}),
              ...(executionPolicy ? { _execution_policy: executionPolicy } : {}),
              ...(taskSkillIds.length > 0 ? { skills: taskSkillIds } : {}),
              ...(plannerTaskRewrite ? { _planner_task: plannerTaskRewrite } : {}),
            });

        const taskDedupeKey = plannedTaskDedupeKey(t, {
          finalJobType,
          taskMode,
          provider,
          modelTier: resolvedModelTier,
          reasoningEffort: resolvedReasoningEffort,
          payloadJson,
          promoteFollowUp,
        });
        const duplicateTask = taskDedupeKey ? duplicateTaskClaims.get(taskDedupeKey) : null;
        if (duplicateTask) {
          jobMap.set(i, duplicateTask.targetJobId);
          const message = `Skipped duplicate planned task "${t.title}": already covered by ${duplicateTask.job_type} job #${duplicateTask.job_id}`;
          worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_TASK_INVALID,
            actor_type: EVENT_ACTORS.SYSTEM,
            message,
            event_json: JSON.stringify({
              reason: "duplicate_planned_task",
              task_index: i,
              existing_task_index: duplicateTask.task_index,
              existing_job_id: duplicateTask.job_id,
              dependency_target_job_id: duplicateTask.targetJobId,
              task_title: t.title,
            }),
          });
          continue;
        }
        if (!hasJobCapacity(t.title, "main_job_spawn")) continue;

        const job = spawnFromRole(plannerRole, "succeeded", finalJobType, {
          work_item_id: planJob.work_item_id,
          title: t.title,
          parent_job_id: planJob.id,
          priority: t.priority || planJob.priority || "normal",
          model_tier: resolvedModelTier,
          reasoning_effort: resolvedReasoningEffort,
          provider,
          max_attempts: finalJobType === "promote" ? 2 : undefined,
          payload_json: payloadJson,
          planner_complexity_score: plannerComplexityScore,
          planner_risk_score: plannerRiskScore,
          planner_failure_cost_score: plannerVerificationScore,
          skills: taskSkillIds,
        });
        allCreatedJobIds.add(job.id);
        recordCompiledTaskJob(i, job.id);
        // ── Planner-executed db task ──
        // The planner may run a database-only work item itself and report it
        // as a db task flagged executed_by_planner. The claim alone is never
        // enough, and neither is "this job wrote something once". It holds only
        // when the flagged task IS the whole plan (one task, no dependencies)
        // and THIS attempt's receipts show a write that changed something,
        // followed by a verifying read. Anything less drops the flag and the
        // task runs through dev and assessment like any other db task.
        if (t.executed_by_planner === true && finalJobType === "dev" && taskMode === "db") {
          const wholePlan = submittedTaskCount === 1
            && (!Array.isArray(t.depends_on_index) || t.depends_on_index.length === 0);
          const execution = wholePlan
            ? verifiedProjectDbExecution(planJob.id, currentPlanAttemptId)
            : { ok: false, reason: "not_the_whole_plan", writes: [] };
          if (execution.ok) {
            const executedPayload = parseJobPayload(job);
            executedPayload.executed_by_planner = {
              plan_job_id: planJob.id,
              plan_attempt_id: currentPlanAttemptId,
              writes: execution.writes,
            };
            updateJobPayload(job.id, JSON.stringify(executedPayload));
            if (completeJobExecutedByPlanner(job.id, { planJobId: planJob.id, evidence: execution.writes })) {
              worker.emit(planJob.id, `${C.green}[plan-validate]${C.reset} WI#${planJob.work_item_id}: db task "${t.title}" was executed by the planner (${execution.writes.length} receipted write statement(s), verified by read) — recorded complete without dispatch`);
            }
          } else {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: db task "${t.title}" claims planner execution but it is not verified (${execution.reason}) — dispatching it to dev`);
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.PLAN_TASK_INVALID,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Planner-executed claim on db task "${t.title}" is not verified (${execution.reason}); task dispatched to dev`,
              event_json: JSON.stringify({
                reason: "planner_execution_unverified",
                detail: execution.reason,
                task_index: i,
                task_title: t.title,
                job_id: job.id,
                plan_attempt_id: currentPlanAttemptId,
                // Statements this attempt did commit, so the dev reconciles instead of repeating them.
                committed_writes: execution.writes,
              }),
            });
          }
        }
        // Any db task still headed to dev must know what this plan job already
        // committed — in this attempt or an earlier failed one — so the dev
        // reconciles against that ledger instead of applying it again.
        if (finalJobType === "dev" && taskMode === "db" && getJob(job.id)?.status !== "succeeded") {
          const committedByPlanJob = listProjectDbWrites(planJob.id);
          if (committedByPlanJob.length > 0) {
            const reconcilePayload = parseJobPayload(getJob(job.id));
            reconcilePayload.planner_committed_writes = committedByPlanJob;
            updateJobPayload(job.id, JSON.stringify(reconcilePayload));
          }
        }
        if (nestedDevBrief) {
          activeHashRefPacket = storeSubRepositoryDevBriefEvidence({
            job, repository: t.repository, commit: planAnchor.base_commit, indexed: nestedDevBrief.indexed,
          });
          if (activeHashRefPacket) {
            updateJobPayload(job.id, JSON.stringify({ ...parseJobPayload(getJob(job.id)), hash_ref_packet: activeHashRefPacket }));
          }
        }
        let activeHashRefPacketDropped = [];
        if (activeHashRefPacket && !t.repository && sourceHashRefContext && finalJobType === "dev" && taskMode === "code") {
          const targetHashRefContext = {
            work_item_id: planJob.work_item_id,
            job_id: job.id,
          };
          const reissuedPacket = reissueHashRefHandoffPacket(activeHashRefPacket, {
            sourceContext: sourceHashRefContext,
            targetContext: targetHashRefContext,
            targetOwnerScope: "job",
          });
          if (reissuedPacket.packet) {
            activeHashRefPacket = reissuedPacket.packet;
            const existingPayload = parseJobPayload(job);
            existingPayload.hash_ref_packet = activeHashRefPacket;
            if (reissuedPacket.dropped.length > 0) {
              existingPayload.dropped_hash_ref_packet_refs = reissuedPacket.dropped;
            }
            updateJobPayload(job.id, JSON.stringify(existingPayload));
          }
          activeHashRefPacketDropped = reissuedPacket.dropped || [];
          if (activeHashRefPacketDropped.length > 0) {
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${activeHashRefPacketDropped.length} ATLAS hash_ref_packet ref(s) were not reissued for task "${t.title}"`);
          }
        }
        if (finalJobType === "promote") {
          recordPromoteDestinationClaim(job, normalizedPromotePayload, {
            files: promoteClaim?.files || null,
            taskIndex: i,
            sourceTaskIndex: Number.isInteger(t._split_promote_source_index)
              ? t._split_promote_source_index
              : null,
            preferred: t._file_kind_split_done === true && Number.isInteger(t._split_promote_source_index),
            superseded: promoteClaim?.superseded || [],
          });
        }

        jobMap.set(i, job.id);
        createdCount++;

        if (promoteFollowUp) {
          if (t.output_root) promoteFollowUp.source_dir = t.output_root;
          const normalizedPromotePayload = normalizePromoteMappingsFromModule(promoteFollowUp, artifactDirAbs, { projectDir: worker.projectDir });
          if (!Array.isArray(normalizedPromotePayload.mappings) || normalizedPromotePayload.mappings.length === 0) {
            const message = `Dropped promote follow-up "${promoteFollowUp.title}": no valid repo-relative or proven web-root destination`;
            worker.emit(planJob.id, `${C.yellow}[plan-validate]${C.reset} WI#${planJob.work_item_id}: ${message}`);
            logEvent({
              work_item_id: planJob.work_item_id,
              job_id: planJob.id,
              event_type: EVENT_TYPES.JOB_DROPPED_INVALID_PROMOTE,
              actor_type: EVENT_ACTORS.PLANNER,
              message,
              event_json: JSON.stringify({
                task_title: promoteFollowUp.title,
                source_dir: normalizedPromotePayload.source_dir || null,
              }),
            });
          } else {
            const promoteClaim = validatePromoteDestinationClaim(normalizedPromotePayload, {
              title: promoteFollowUp.title,
              taskIndex: i,
              preferred: true,
            });
            if (!promoteClaim.ok) {
              dropDuplicatePromoteTask(promoteClaim, promoteFollowUp.title);
            } else {
              // The promote follow-up is the second half of the artificer job
              // created just above — dropping it at the task cap would leave
              // artifacts generated but never promoted. It is exempt from
              // hasJobCapacity; createdCount++ below still counts it against
              // the cap for subsequent main tasks.
              const promotePayloadJson = JSON.stringify(normalizedPromotePayload);
              const promoteJob = spawnFromRole(plannerRole, "succeeded", "promote", {
                work_item_id: planJob.work_item_id,
                title: promoteFollowUp.title,
                parent_job_id: planJob.id,
                priority: t.priority || planJob.priority || "normal",
                model_tier: "cheap",
                reasoning_effort: "low",
                max_attempts: 2,
                payload_json: promotePayloadJson,
              });
              allCreatedJobIds.add(promoteJob.id);
              recordCompiledTaskJob(i, promoteJob.id);
              recordPromoteDestinationClaim(promoteJob, normalizedPromotePayload, {
                files: promoteClaim.files,
                taskIndex: i,
                sourceTaskIndex: i,
                preferred: true,
                superseded: promoteClaim.superseded,
              });
              addDependency(promoteJob.id, job.id, "hard");
              jobMap.set(i, promoteJob.id);
              createdCount++;
            }
          }
        }

        recordPlannerDependencies(job, t, i);

        if (taskDedupeKey) {
          duplicateTaskClaims.set(taskDedupeKey, {
            task_index: i,
            job_id: job.id,
            targetJobId: jobMap.get(i) || job.id,
            job_type: finalJobType,
            title: t.title,
          });
        }

        // Fail immediately if image generation was requested but no capable provider exists
        if (imageProviderUnavailable) {
          const errMsg = imageProviderUnavailableReason || NO_IMAGE_PROVIDERS_AVAILABLE;
          updateJobStatus(job.id, "failed");
          setJobError(job.id, errMsg);
          worker.emit(planJob.id, `${C.red}[plan-validate]${C.reset} WI#${planJob.work_item_id}: job #${job.id} failed — ${errMsg}`);
        }

        // ── Build per-job context directory (role-scoped) ──
        // Each dev/artificer job gets its own context dir with ONLY the files
        // in its scope. No access to planner context or other jobs' files.
        if ((finalJobType === "dev" || finalJobType === "artificer") && !imageProviderUnavailable) {
          const jobCtxDir = path.join(contextDir(wiScopeId(planJob.work_item_id), worker.projectDir), `job-${job.id}`);
          try {
            fs.mkdirSync(jobCtxDir, { recursive: true });

            // task.json — task spec, success criteria, scoped file lists
            fs.writeFileSync(path.join(jobCtxDir, "task.json"), JSON.stringify({
              title: t.title,
              task_spec: compiledTaskSpec,
              deepthink_budget: deepthinkBudget,
              deepthink,
              job_type: finalJobType,
              task_mode: taskMode,
              ...(devMode ? { dev_mode: devMode } : {}),
              files_to_modify: payloadScope.files_to_modify || [],
              files_to_create: payloadScope.files_to_create || [],
              files_to_delete: payloadScope.files_to_delete || [],
              create_roots: payloadScope.create_roots || [],
              ...(t.repository ? { repository: t.repository } : {}),
              success_criteria: Array.isArray(t.success_criteria) ? t.success_criteria : t.success_criteria ? [t.success_criteria] : [],
              test_command: compiledTestCommand,
              tests_to_run: compiledTestsToRun,
              ...(indexed ? { _indexed_tests: true, verification_check_ids: Array.isArray(t.verification_check_ids) ? t.verification_check_ids : [] } : {}),
              ...(repositoryVerificationSnapshot ? { _repository_verification_plan_snapshot: repositoryVerificationSnapshot } : {}),
              write_tests: writeTests,
              ...(pinnedTestCommand ? { _task_ab_test_command: true } : {}),
              ...(rejectedPlannerTestCommand ? { _verification_plan_invalid: rejectedPlannerTestCommand } : {}),
              ...(devBriefResult.brief ? { dev_brief: devBriefResult.brief } : {}),
              ...(activeHashRefPacket ? { hash_ref_packet: activeHashRefPacket } : {}),
              ...(devBriefResult.droppedFiles.length > 0 ? { dropped_dev_brief_files: devBriefResult.droppedFiles } : {}),
              ...(devBriefResult.droppedHashRefs.length > 0 ? { dropped_dev_brief_hash_refs: devBriefResult.droppedHashRefs } : {}),
              ...(activeHashRefPacketDropped.length > 0 ? { dropped_hash_ref_packet_refs: activeHashRefPacketDropped } : {}),
            }, null, 2), "utf-8");

            // The scoped source files are not copied here: nothing reads the
            // copies (the dev role works in its worktree), and copying every
            // files_to_modify per job was pure I/O per plan compile.

            // Thread context_dir into the payload for the dev handler
            const existingPayload = parseJobPayload(getJob(job.id) || job);
            existingPayload.context_dir = jobCtxDir.replace(/\\/g, "/");
            updateJobPayload(job.id, JSON.stringify(existingPayload));
          } catch { /* context dir is nice-to-have, not critical */ }
        }

        const providerTag = provider ? ` ${C.dim}→ ${provider}${C.reset}` : "";
        if (finalJobType !== "promote") {
          worker.emit(planJob.id, `${C.cyan}[planner] Created job #${job.id}: ${t.title.slice(0, 60)}${providerTag}${C.reset}`);
        }
      }

      // Finish the hard graph before publishing demand, scopes or delegation.
      // A rejected edge invalidates its consumer and every transitive consumer.
      routeDependentsAroundPostMergeDbTasks();
      wirePlannerDependencies();
      propagateDroppedPlannerDependencies();
      serializePlanScopeOverlaps([...allCreatedJobIds].map((id) => getJob(id)).filter((job) => job && job.status !== "canceled"));

      if (createdCount === 0) {
        if (underScopedDroppedTitles.length > 0) {
          const plannerPayload = worker.parsePayload(planJob);
          const recoveryRound = Math.max(0, Number.parseInt(plannerPayload._planner_scope_recovery_round || 0, 10) || 0) + 1;
          const escalatedPayload = {
            ...plannerPayload,
            deepthink_budget: maxResearchBudget(getResearchBudget(getWorkItem(planJob.work_item_id), plannerPayload), "high"),
            deepthink: true,
            _planner_scope_recovery_round: recoveryRound,
            _planner_scope_recovery_reason: "under_scoped_code_tasks",
            _planner_scope_recovery_titles: underScopedDroppedTitles,
          };
          updateJobPayload(planJob.id, JSON.stringify(escalatedPayload));
          worker.emit(
            planJob.id,
            `${C.yellow}[plan-recovery]${C.reset} WI#${planJob.work_item_id}: escalating planner retry (deepthink=true, round ${recoveryRound}) after under-scoped drop(s): ${underScopedDroppedTitles.join(", ")}`
          );
          logEvent({
            work_item_id: planJob.work_item_id,
            job_id: planJob.id,
            event_type: EVENT_TYPES.PLAN_RECOVERY_ESCALATED,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `Escalated planner retry after under-scoped task drop(s): ${underScopedDroppedTitles.join(", ")}`,
            event_json: JSON.stringify({
              recovery_round: recoveryRound,
              dropped_tasks: underScopedDroppedTitles,
              deepthink: true,
            }),
          });
        }
        logBadInputFailure(planJob, {
          layer: "planner",
          upstream: "validated_plan",
          classification: "no_valid_tasks",
          detail: "Planner plan contained no valid tasks after schema validation",
        });
        throw new Error("Planner plan contained no valid tasks after schema validation");
      }

      // Research demand is speculative until the planner materializes a real
      // queued dev/code consumer. Promotion reuses the row's exact published
      // generation and is fail-closed when no such durable row exists.
      const hasDevDemand = [...allCreatedJobIds]
        .map((jobId) => getJob(jobId))
        .some((createdJob) => createdJob?.job_type === "dev" && createdJob.status === "queued");
      if (hasDevDemand) {
        promoteWaitingLaneDevDemand({
          workItemId: planJob.work_item_id,
          projectDir: worker.projectDir,
        });
      } else {
        // A planner reservation freezes speculative residency. If the final
        // compiled batch has no dev consumer, retire that reservation now so
        // the eviction cadence can physically clean it without waiting for
        // terminal WI cleanup.
        retireWaitingLanePlanningDemand({
          workItemId: planJob.work_item_id,
          consumerJobId: planJob.id,
          reason: "planner_compiled_without_dev",
        });
      }

      // ── Provider assignment for multi-provider roles ──
      // Deterministic: only dev/fix/artificer jobs need an assignment; promote
      // is deterministic and unassigned jobs still rotate at execution time.
      if (needsDelegation()) {
        const delegatableJobs = [...jobMap.values()].map(id => getJob(id)).filter((j) =>
          j && j.status === "queued" && ASSESSABLE_JOB_TYPES.has(j.job_type)
        );
        if (delegatableJobs.length > 0) {
          const assignments = buildDeterministicDelegationsFromModule(delegatableJobs.map((j) => ({
            job_id: j.id,
            title: j.title,
            job_type: j.job_type,
            model_tier: j.model_tier,
            reasoning_effort: j.reasoning_effort,
            priority: j.priority,
            provider: j.provider,
          })), { providerMap: getProviderMap() });
          if (Array.isArray(assignments)) {
            for (const a of assignments) {
              applyDelegation(a.job_id, {
                provider: a.provider || null,
                model: a.model || null,
                model_tier: a.model_tier || null,
                reasoning_effort: a.reasoning_effort || null,
                priority: a.priority || null,
              });
            }
          }
        }
      }

      // Answering a clarification resolves the question, not the requirement.
      // Mixed plans also need a continuation, even if independent work passes.
      // It waits only on gates still live (a dropped prerequisite may have
      // canceled one), and is spawned before the approval gate so a rejected
      // plan cancels its continuation with the rest of the batch.
      const liveHumanInputGateIds = humanInputGateIds.filter((gateId) => {
        const gateJob = getJob(gateId);
        return gateJob && !TERMINAL_JOB_STATUSES.includes(gateJob.status);
      });
      if (modality.requiresHumanInputContinuation && liveHumanInputGateIds.length > 0) {
        const deferralRound = humanInputDeferrals + 1;
        const followUpPlan = spawnPlanAfterHumanInputDeferral(worker, planJob, liveHumanInputGateIds, { deferralRound });
        allCreatedJobIds.add(followUpPlan.id);
        worker.emit(
          planJob.id,
          `${C.yellow}[plan-recovery]${C.reset} WI#${planJob.work_item_id}: follow-up plan #${followUpPlan.id} will incorporate answers from gate(s) ${liveHumanInputGateIds.map((id) => `#${id}`).join(", ")} (deferral ${deferralRound}/${MAX_CONSECUTIVE_HUMAN_INPUT_DEFERRALS})`,
        );
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_MODALITY_RECOVERY,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Queued follow-up plan #${followUpPlan.id} behind the planner's human input gate(s)`,
          event_json: JSON.stringify({
            reason: "human_input_deferral",
            deferral_round: deferralRound,
            gate_job_ids: liveHumanInputGateIds,
            follow_up_plan_job_id: followUpPlan.id,
            required_outputs: modality.requiredOutputs,
            missing_outputs: modality.missingOutputs,
          }),
        });
      }

      // ── Plan-approval gate ──
      // Every created job gets a hard-dep on the gate so none run until the
      // human approves/rejects. The gate is a human_input job parked at
      // waiting_on_human; `posse plan approve/reject` drives the transition.
      try {
        const createdIds = [...allCreatedJobIds];
        const criticalRiskJobIds = createdIds.filter((jobId) => {
          const createdJob = getJob(jobId);
          if (!createdJob || createdJob.job_type !== "dev") return false;
          const createdPayload = parseJobPayload(createdJob);
          return Number(createdPayload?._execution_policy?.risk_score || 0) >= 5;
        });
        const operationalCommands = createdIds.flatMap((jobId) => {
          const createdJob = getJob(jobId);
          if (!createdJob || !DEV_ROLE_JOB_TYPES.has(createdJob.job_type)) return [];
          const createdPayload = parseJobPayload(createdJob);
          const required = createdPayload?._operational_command_approval_required;
          const request = operationalCommandApprovalRequest(createdPayload?.test_command, {
            cwd: createdPayload?.repository ? path.join(planReadRoot, createdPayload.repository) : planReadRoot,
          });
          if (!request || required?.command_sha256 !== request.command_sha256) return [];
          return [{
            job_id: createdJob.id,
            title: createdJob.title,
            command: request.command,
            command_sha256: request.command_sha256,
            cwd_relative: request.cwd_relative,
            execution_phase: request.execution_phase,
            verification_eligible: false,
          }];
        });
        const approval = planApprovalRequirement({
          hasCriticalRisk: criticalRiskJobIds.length > 0,
          hasOperationalCommands: operationalCommands.length > 0,
        });
        if (approval.required) {
          if (createdIds.length > 0) {
            const wi = getWorkItem(planJob.work_item_id);
            const gateId = createPlanApprovalGate(planJob, createdIds, {
              wi_title: wi?.title || planJob.title,
              task_count: createdCount,
              job_count: createdIds.length,
              approval_reason: approval.reason,
              critical_risk_job_ids: criticalRiskJobIds,
              operational_commands: operationalCommands,
            });
            if (!Number.isSafeInteger(Number(gateId)) || Number(gateId) <= 0) {
              throw new Error("required approval gate did not return a valid job id");
            }
            worker.emit(planJob.id, `${C.yellow}[plan-approval]${C.reset} WI#${planJob.work_item_id}: ${createdIds.length} job(s) blocked pending approval (gate job #${gateId})`);
          }
        }
      } catch (err) {
        // Approval is an execution policy, not optional observability. If its
        // gate cannot be materialized, cancel the just-compiled batch and fail
        // the plan so no queued write job can bypass the configured review.
        const canceledJobIds = [];
        for (const jobId of allCreatedJobIds) {
          const createdJob = getJob(jobId);
          if (!createdJob || TERMINAL_JOB_STATUSES.includes(createdJob.status)) continue;
          if (updateJobStatus(jobId, "canceled")) canceledJobIds.push(jobId);
        }
        worker.emit(planJob.id, `${C.red}[plan-approval]${C.reset} WI#${planJob.work_item_id}: gate creation failed — ${err?.message || String(err)}`);
        logEvent({
          work_item_id: planJob.work_item_id,
          job_id: planJob.id,
          event_type: EVENT_TYPES.PLAN_APPROVAL_GATE_FAILED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Plan approval gate creation failed: ${err?.message || String(err)}`,
          event_json: JSON.stringify({ canceled_job_ids: canceledJobIds }),
        });
        const gateError = new Error(
          `Plan approval gate creation failed: ${err?.message || String(err)}`,
          { cause: err },
        );
        gateError.code = "PLAN_APPROVAL_GATE_FAILED";
        throw gateError;
      }

}
