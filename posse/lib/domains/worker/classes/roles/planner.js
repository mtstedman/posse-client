import { testRunner } from "../../../testing/classes/TestRunnerClient.js";
import { ensurePlanBaseline } from "../PlanBaselineCoordinator.js";
import { buildFollowUpEvidence } from "../../../planning/functions/follow-up-context.js";
import { subRepositoryPlannerNote } from "../../../planning/functions/repository-split.js";
import { listProjectSubRepositories } from "../../../git/functions/sub-repositories.js";
import { repositoryTestInventory } from "../../../verification/functions/test-command-inventory.js";
import { effectiveGatePolicy } from "../../../../catalog/approval-policies.js";
import { getSetting } from "../../../settings/functions/repository-settings.js";
import { emitDiagnostic } from "../../../../shared/telemetry/functions/diagnostic-logging.js";
import { pruneTestHandoff } from "../../../verification/functions/test-capability.js";
import { detectNodePackageManager } from "../../../../shared/tools/functions/node-package-manager.js";
// lib/domains/worker/classes/roles/planner.js
//
// Planner role handler that builds per-work-item task plans, prepares planner
// context bundles, and emits structured tasks for downstream lanes.

import fs from "fs";
import path from "path";
import { C } from "../../../../shared/format/functions/colors.js";
import { extractJson } from "../../../../shared/format/functions/json.js";
import { promptLiteral } from "../../../../shared/format/functions/prompt-literals.js";
import {
  currentAttemptNumber,
  getArtifactsByWorkItem,
  getAttempts,
  getIntSetting,
  getJob,
  getWorkItem,
  logEvent,
  storeArtifact,
} from "../../../queue/functions/index.js";
import { SETTING_KEYS } from "../../../../catalog/settings.js";
import {
  artifactsDir,
  contextDir,
  wiScopeId,
  workspaceDir,
} from "../../../artifacts/functions/index.js";
import {
  composePromptRemoteAware,
  handoff,
  normalizeResearcherKeySymbols,
  renderAtlasHandoffSections,
  _parseFunctions,
} from "../../../handoff/functions/index.js";
import { resolvePlannerBudgetFromResearchScope } from "../../../handoff/functions/helpers/execution-policy.js";
import {
  recordResearchContinuityObservation,
  resolveResearchContextForWorkItem,
} from "../../../research/functions/research-context.js";
import {
  buildIntakeHintsBlock,
  getWorkItemIntakeHints,
  getWorkItemWorkflowConfig,
  buildWorkflowModeBlock,
} from "../../../intake/functions/hints.js";
import { currentExecutionProvider } from "../../functions/helpers/diagnostics.js";
import { worktreePathAsync } from "../../../git/functions/worktree-path.js";
import { ensureAtlasReadRootMounted } from "../../functions/helpers/atlas-read-root.js";
import { getExplicitIntakeBindings, planCoverageGaps } from "../../../planning/functions/plan-routing.js";
import { buildRepeatedRequestContext } from "../../../planning/functions/repeated-request-context.js";
import { buildPlanClarificationContext } from "../../../planning/functions/plan-clarification-context.js";
import { getEnabledSkillsForRole } from "../../../../shared/skills/functions/registry.js";
import { promptPersistenceSummary } from "../../../../shared/telemetry/functions/logging/prompt-persistence.js";
import {
  isRedTeamPlanningPayload,
  RED_TEAM_PLANNING_MODE,
} from "../../../planning/functions/red-team-plan.js";
import { BaseRole } from "../BaseRole.js";
import {
  resolveAssessmentReplanCwd,
  releaseAssessmentReplanCwd,
  buildAssessmentReplanDiffBlock,
  buildPlannerAssessmentReplanContext,
} from "../../../planning/functions/assessment-replan-context.js";
import {
  classifyPlannerOutput as defaultClassifyPlannerOutput,
  getResearchBudget as defaultGetResearchBudget,
  isDeepthinkTask as defaultIsDeepthinkTask,
  isResearchBudgetDeep as defaultIsResearchBudgetDeep,
  researchBudgetPromptBlock as defaultResearchBudgetPromptBlock,
  researchBudgetToMaxTurnsOverride as defaultResearchBudgetToMaxTurnsOverride,
  shortJobTitle as defaultShortJobTitle,
  unwrapTaskArray as defaultUnwrapTaskArray,
} from "../../../../shared/policies/functions/role-utils.js";
import {
  getDefaultModelTierForRole,
  getDefaultReasoningEffortForRole,
  inheritedReasoningEffortForBudget,
} from "../../../settings/functions/repository-settings.js";
import {
  spawnFailureForRole,
  spawnSuccessForRole,
} from "../../../../shared/policies/functions/spawn-policy.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { IMAGE_GENERATION_MAX_CALLS_PER_JOB } from "../../../../catalog/artifact.js";
import { widenPlannerTriageForWholeRepo,
  emit,
  applyPlannerRoleModePolicy,
  normalizePlannerRoleMode,
  isQuestionOnlyBinding,
  queueQuestionAnswerTask,
  sanitizeResearcherFileList,
  sanitizeResearcherFilePriorities,
  renderPlannerFilePriorities,
  renderPlannerInputDirectory,
  latestPlanArtifactText,
  buildPlanSynthesisArtifact,
  buildProjectDbRoutingLines,
  plannerProjectDbCapability,
  validatePlannerContextPreflight,
} from "../../../planning/functions/planner-helpers.js";
import { listProjectDbWrites } from "../../../../shared/tools/functions/toolkit/project-db/write-evidence.js";
import { priorPlanResearchRefsBlock, workItemResearchRefsBlock } from "../../../research/functions/work-item-research-refs.js";
import { knownRedTestCommandsForRepository } from "../../functions/helpers/test-execution-receipt.js";

// A dispatch planner investigates the repository itself before it plans, so
// it runs on the researcher's claude turn base rather than the plan-only one.
// The plan-only budget killed attempts mid-investigation and re-ran the job.
const PLANNER_DISPATCH_CLAUDE_MAX_TURNS = 30;

const DEFAULT_DEPS = {
  classifyPlannerOutput: defaultClassifyPlannerOutput,
  getResearchBudget: defaultGetResearchBudget,
  isDeepthinkTask: defaultIsDeepthinkTask,
  isResearchBudgetDeep: defaultIsResearchBudgetDeep,
  loadNudges: () => "",
  logBadInputFailure: () => {},
  researchBudgetPromptBlock: defaultResearchBudgetPromptBlock,
  researchBudgetToMaxTurnsOverride: defaultResearchBudgetToMaxTurnsOverride,
  inheritedReasoningEffortForBudget,
  ensureAtlasReadRootMounted,
  resolvePlannerReadRoot,
  resolveAssessmentReplanCwd,
  releaseAssessmentReplanCwd,
  buildAssessmentReplanDiffBlock,
  knownRedTestCommandsForRepository,
  shortJobTitle: defaultShortJobTitle,
  unwrapTaskArray: defaultUnwrapTaskArray,
};

// Only a project with sub-repositories carries the note. A listing failure
// leaves it out; plan compilation still routes tasks by repository.
function plannerSubRepositoryNote(projectDir) {
  try { return subRepositoryPlannerNote(listProjectSubRepositories(projectDir)); }
  catch { return ""; }
}

export async function resolvePlannerReadRoot(projectDir, workItemId, jobWorktreePath = null, {
  allowWorktreeLookup = false,
  resolveWorktreePath = worktreePathAsync,
} = {}) {
  const projectRoot = path.resolve(projectDir);
  const candidates = [];
  if (jobWorktreePath) candidates.push(path.resolve(jobWorktreePath));
  if (allowWorktreeLookup && workItemId != null) {
    const numericWorkItemId = Number(workItemId);
    if (Number.isInteger(numericWorkItemId) && numericWorkItemId > 0) {
      // An established semantic WI branch may use the deterministic location
      // when the native heartbeat is temporarily unavailable. A branchless
      // waiting-lane directory is admitted only through the explicit verified
      // jobWorktreePath above; existence alone is never readiness proof.
      candidates.push(path.join(projectRoot, ".posse-worktrees", `wi-${numericWorkItemId}`));
    }
    try {
      candidates.push(path.resolve(await resolveWorktreePath(projectRoot, workItemId)));
    } catch {
      // An absent/unavailable worktree is normal for the first planning pass.
    }
  }
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  }) || projectRoot;
}


// The checkout's declared test entry points, so choosing a test_command does
// not start with searching the repository for them.
function plannerTestInventoryLines(readRoot) {
  try {
    const manager = detectNodePackageManager(readRoot, { allowUnversioned: true }).manager;
    const lines = repositoryTestInventory(readRoot, { nodePackageManager: manager });
    return lines.length > 0
      ? ["- Declared in this checkout:", ...lines.map((line) => `  - ${line}`)]
      : ["- This checkout declares no test scripts, runner configs, test wrapper scripts or test files."];
  } catch {
    return [];
  }
}

export class PlannerRole extends BaseRole {
  static role = "planner";
  static spawnsOnSuccess = spawnSuccessForRole("planner");
  static spawnsOnFailure = spawnFailureForRole("planner");

  roleDeps() {
    return { ...DEFAULT_DEPS, ...this.deps };
  }

  // The replan read root is a per-job detached worktree; remove it with the job.
  async teardown(_job, ctx = {}) {
    if (!ctx.assessmentReplanCwd) return;
    const { releaseAssessmentReplanCwd: releaseReplanCwd } = this.roleDeps();
    await releaseReplanCwd(this.context?.projectDir, ctx.assessmentReplanCwd);
  }

  buildContract({ job, ctx } = {}) {
    const {
      loadNudges,
      researchBudgetPromptBlock,
    } = this.roleDeps();
    const plannerCtx = ctx || {};
    const dualMode = plannerCtx.planningMode === RED_TEAM_PLANNING_MODE;
    const roleMode = plannerCtx.plannerRoleMode || "normal";
    if (dualMode && roleMode === "redteam") {
      return [
        "You are the RED-TEAM PLANNER in a pre-write planning review.",
        "Your job is to critique the primary planner's candidate plan before any write-layer jobs are created.",
        "",
        researchBudgetPromptBlock(plannerCtx.researchBudget, "planner"),
        "",
        plannerCtx.workflowModeBlock,
        plannerCtx.plannerOutputBindingRules,
        plannerCtx.desiredOutputsBlock,
        job ? loadNudges(job.id, { attemptId: plannerCtx.attemptId }) : "",
        plannerCtx.plannerRoutingContext,
        (plannerCtx.plannerReadRoot || plannerCtx.projectDir)
          ? `PROJECT ROOT: ${(plannerCtx.plannerReadRoot || plannerCtx.projectDir).replace(/\\/g, "/")}`
          : null,
        "",
        "Do NOT emit the final executable task JSON array.",
        "Do NOT create a compromise plan by averaging ideas.",
        "Attack the plan for user-intent misses, UX/domain-fit misses, missing states, brittle architecture, unsafe scope, bad dependencies, wrong role routing, and weak verification.",
        "Output Markdown with these sections: Summary, Critical Risks, Missing UX/Product Concerns, Architectural/Scope Concerns, Concrete Corrections, Synthesis Guidance.",
      ].filter(Boolean).join("\n");
    }

    const terminalPlannerHandoff = plannerCtx.plannerPacket?.agent_coordination?.agent_handoff_compact_v1 === true;
    const modeInstructions = dualMode && roleMode === "primary"
      ? [
          "DUAL PLANNING MODE: PRIMARY PLANNER.",
          "Create the best candidate plan, but this output will be reviewed by a red-team planner and will not directly create write-layer jobs.",
          terminalPlannerHandoff
            ? "Submit the concrete candidate task structure through the issued terminal handoff. Posse will render it as the JSON candidate consumed by synthesis."
            : "Output the normal JSON task array so the synthesis planner can compare concrete task structure.",
          "",
        ].join("\n")
      : dualMode && roleMode === "synth"
        ? [
            "DUAL PLANNING MODE: SYNTHESIS PLANNER.",
            terminalPlannerHandoff
              ? "You are the only planner in this chain allowed to submit the final executable task batch through the issued terminal handoff."
              : "You are the only planner in this chain allowed to emit the final executable task JSON array.",
            "Use the research brief, the primary planner output, and the red-team critique to produce one authoritative write-layer plan.",
            "Preserve the strongest parts of the primary plan, apply concrete red-team corrections, and avoid blending incompatible approaches.",
            terminalPlannerHandoff
              ? "Make the terminal handoff your sole final action; Posse will render the canonical JSON task array for downstream scheduling."
              : "Output the final JSON task array using the standard planner contract.",
            "",
          ].join("\n")
        : "";
    const compactPlannerHandoff = plannerCtx.plannerPacket?.agent_coordination?.agent_handoff_compact_v1 === true;
    const previousAttemptError = String(plannerCtx.plannerPacket?.attempt?.last_error || "").trim();
    const atlasDevBriefContract = plannerCtx.plannerPacket?.atlas?.active
      ? compactPlannerHandoff
        ? [
            "ATLAS COMPACT HANDOFF ROUTING:",
            "Do not add dev_brief to a compact agent_handoff task. Posse derives the downstream dev brief from the task's scope and claims.",
            "Existing-code evidence is a strong default, not a plan validity requirement. When the research packet or your own exact-source ATLAS results expose evidence relevant to a task, attach concise claims with the evidence selectors advertised by the issued schema. Posse materializes those claims into that task's downstream dev brief so the developer can start from the evidence instead of repeating repository discovery.",
            "Claims may stay empty for genuinely new work or when no reliable source evidence is available. Never invent, pad, or guess citations merely to populate a task.",
            "A file name, manifest entry, skeleton, or remembered line range is navigation rather than surfaced source evidence. Before citing a path selector, expose that exact range in this agent call with an issued exact-source ATLAS or read tool. If a useful selector is rejected as not surfaced, expose the task-relevant range and retry; do not discard available evidence merely to bypass selector validation.",
            "When ATLAS returns an evidence_ref, cite that ref directly. To narrow it, cite the ref with a line range (#ref:Lstart-Lend) instead of copying source text; the selector preserves file/line custody for the developer. Inline text chunks are prose and cannot prove source coordinates.",
            "Use claim plus optional evidence, decoy, and summary as named by the issued schema. Do not emit an unadvertised compatibility alias.",
            "Hash refs may appear in narrative fields, task scope, or success criteria as compact opaque references. Evidence selectors are deterministically resolved, range-validated, and auto-expanded into the developer call when available; decoy selectors remain labeled routing context.",
            "",
          ].join("\n")
        : [
          "ATLAS-ONLY DEV BRIEF CONTRACT:",
          "Add a task-specific dev_brief to every dev code task supported by this ATLAS research packet. Each brief must contain only that task's scoped read guidance and evidence.",
          "Shape: dev_brief: { source: \"atlas\", summary, key_files, related_files, planner_file_priorities, proof, support, decoy }.",
          "Use the same file fields as researcher output: key_files, related_files, and planner_file_priorities. Tailor them to this one dev task; do not copy the whole research brief or repeat task requirements in summary.",
          "Carry each task-relevant research hash ref into exactly one dev_brief proof/support/decoy lane. Refs may also appear in task_spec or success_criteria as compact opaque references; those narrative occurrences are not expanded. Posse auto-expands available proof/support evidence into the developer call so directly relevant planner findings do not require rediscovery. Decoy refs are not auto-expanded and must include a short why.",
          "When narrowing existing evidence, cite the ref with a line range (#ref:Lstart-Lend) rather than copying code into text so the selector retains exact source coordinates.",
          "",
          ].join("\n")
      : "";

    return [
      modeInstructions,
      ...(plannerCtx.modeConstraints || []),
      "Create a development plan for the following work item.",
      "",
      researchBudgetPromptBlock(plannerCtx.researchBudget, "planner"),
      "",
      plannerCtx.workflowModeBlock,
      plannerCtx.plannerOutputBindingRules,
      plannerCtx.desiredOutputsBlock,
      job ? loadNudges(job.id, { attemptId: plannerCtx.attemptId }) : "",
      previousAttemptError
        ? promptLiteral(
            "PREVIOUS ATTEMPT ERROR (repair this exact failure before resubmitting)",
            previousAttemptError.slice(0, 2000),
          )
        : "",
      plannerCtx.plannerRoutingContext,
      [
        "FINAL COVERAGE CHECK (before submitting):",
        "- Build a private coverage matrix mapping every explicit user deliverable, named surface, constraint, and verification expectation to at least one task and success criterion.",
        "- Do not emit the matrix as an extra schema field; use it to repair omissions in the task batch.",
        "- If the request explicitly asks for rich/custom/generated images, photos, illustrations, artwork, or other visual assets, include an image artificer deliverable (and repo promotion/integration when requested). CSS styling alone does not satisfy a requested media deliverable.",
      ].join("\n"),
      (plannerCtx.plannerReadRoot || plannerCtx.projectDir)
        ? `PROJECT ROOT: ${(plannerCtx.plannerReadRoot || plannerCtx.projectDir).replace(/\\/g, "/")}`
        : null,
      "",
      atlasDevBriefContract,
    ].filter(Boolean).join("\n");
  }

  async assembleContext(job, ctx) {
    const worker = this.context;
    const {
      ensureAtlasReadRootMounted: ensureReadRootMounted,
      getResearchBudget,
      resolvePlannerReadRoot: resolveReadRoot,
      resolveAssessmentReplanCwd: resolveReplanCwd,
      buildAssessmentReplanDiffBlock: buildReplanDiff,
      knownRedTestCommandsForRepository: loadKnownRedTests,
    } = this.roleDeps();

    const workItem = getWorkItem(job.work_item_id);
    let payload = worker.parsePayload(job);
    const assessmentReplan = payload._assessment_replan === true;
    const assessmentEvidenceSelectors = assessmentReplan && Array.isArray(payload.assessment_evidence_selectors)
      ? payload.assessment_evidence_selectors.map((value) => String(value || "").trim()).filter(Boolean)
      : [];
    const waitingLanePlannerRead = job._waitingLanePlannerRead || null;
    let plannerReadRoot = await resolveReadRoot(
      worker.projectDir,
      job.work_item_id,
      waitingLanePlannerRead?.projectCwd || job._worktreePath,
      { allowWorktreeLookup: !!workItem?.branch_name },
    );
    const replanCwd = assessmentReplan
      ? await resolveReplanCwd(worker.projectDir, job, payload, { signal: ctx.abortSignal || null })
      : null;
    if (replanCwd) {
      plannerReadRoot = replanCwd.cwd;
      ctx.assessmentReplanCwd = replanCwd;
    }
    payload = pruneTestHandoff(payload, plannerReadRoot, { jobId: job.id });
    const assessmentReplanContext = assessmentReplan
      ? buildPlannerAssessmentReplanContext(payload, {
          readRoot: plannerReadRoot,
          cwdError: replanCwd?.error || "",
          diffBlock: await buildReplanDiff(payload, plannerReadRoot),
          // Children an earlier plan dispatched, offered as refs to read; the
          // continuity resolver still never seeds planning from them.
          priorResearchBlock: payload.planner_dispatch === true
            ? priorPlanResearchRefsBlock({ workItemId: job.work_item_id, jobId: job.id })
            : "",
        })
      : "";
    const atlasReadMount = await ensureReadRootMounted({
      projectDir: worker.projectDir,
      readRoot: plannerReadRoot,
      workItemId: job.work_item_id,
      waitingLanePlannerRead,
      signal: ctx.abortSignal || null,
    });
    if (atlasReadMount.config) job._atlasConfig = atlasReadMount.config;
    const disableAtlasForReadRoot = atlasReadMount.required && !atlasReadMount.mounted;
    const planningMode = !assessmentReplan && isRedTeamPlanningPayload(payload) ? RED_TEAM_PLANNING_MODE : "normal";
    const plannerRoleMode = planningMode === RED_TEAM_PLANNING_MODE
      ? normalizePlannerRoleMode(payload.planner_role_mode)
      : "normal";
    const primaryPlanText = latestPlanArtifactText(
      job.work_item_id,
      payload.primary_plan_job_id,
      ["plan_primary", "response"],
    );
    const redTeamPlanText = latestPlanArtifactText(
      job.work_item_id,
      payload.red_team_plan_job_id,
      ["plan_redteam", "response"],
    );
    const researchBudget = getResearchBudget(workItem, payload);
    const intakeHints = getWorkItemIntakeHints(workItem, workItem?.mode || "build");
    const intakeHintsBlock = buildIntakeHintsBlock(intakeHints);
    const workflowModeBlock = buildWorkflowModeBlock(getWorkItemWorkflowConfig(workItem), "planner");
    const knownRedTests = assessmentReplan
      ? []
      : await loadKnownRedTests(plannerReadRoot).catch(() => []);
    const knownRedTestsBlock = knownRedTests.length > 0
      ? [
          promptLiteral("KNOWN-RED TEST COMMANDS FROM THIS REPOSITORY", JSON.stringify(knownRedTests)),
          "These commands most recently failed in conclusive verification on the current repository lineage. This historical status may be stale: re-check a relevant command on the current baseline when practical, or prefer an applicable command known to pass. A current pass clears the warning; a continuing failure needs an explicit repair task or another applicable check. Failure identities are historical evidence, never permission to ignore a new identity.",
          "",
        ].join("\n")
      : "";

    const ctxDir = contextDir(wiScopeId(job.work_item_id), worker.projectDir);
    const fastDir = path.join(ctxDir, "planner", "fast");
    const fullDir = path.join(ctxDir, "planner", "full");
    const researchSkipped = !!workItem?.research_skipped;
    const researchContext = resolveResearchContextForWorkItem({
      workItemId: job.work_item_id,
      plannerJob: job,
      researchSkipped,
      researchSkipReason: workItem?.research_skip_reason,
    });
    const researchArtifacts = researchContext.brief ? [researchContext] : [];

    let keyFiles = [];
    let keySymbols = [];
    let relatedFiles = [];
    let plannerFilePriorities = [];
    let structuredData = researchContext.structuredData
      ? { ...researchContext.structuredData }
      : null;
    const researchBrief = researchContext.brief;
    const droppedResearcherPaths = [];
    if (structuredData) {
      const sanitizedKeyFiles = sanitizeResearcherFileList(structuredData.key_files, worker.projectDir, "key_files");
      const sanitizedRelatedFiles = sanitizeResearcherFileList(structuredData.related_files, worker.projectDir, "related_files");
      const sanitizedPlannerPriorities = sanitizeResearcherFilePriorities(structuredData, worker.projectDir);
      const projectedDroppedResearcherPaths = [
        ...sanitizedKeyFiles.dropped,
        ...sanitizedRelatedFiles.dropped,
        ...sanitizedPlannerPriorities.dropped,
      ];
      droppedResearcherPaths.push(...projectedDroppedResearcherPaths);
      const priorityPaths = sanitizedPlannerPriorities.files.map((entry) => entry.path);
      keyFiles = priorityPaths.length > 0
        ? [...new Set([...priorityPaths, ...sanitizedKeyFiles.files])]
        : sanitizedKeyFiles.files;
      keySymbols = normalizeResearcherKeySymbols(structuredData);
      relatedFiles = sanitizedRelatedFiles.files;
      plannerFilePriorities = sanitizedPlannerPriorities.files;
      structuredData = {
        ...structuredData,
        key_files: keyFiles,
        key_symbols: keySymbols,
        related_files: relatedFiles,
      };
      delete structuredData.ranked_files;
      if (plannerFilePriorities.length > 0
        || Array.isArray(researchContext.structuredData.planner_file_priorities)
        || Array.isArray(researchContext.structuredData.ranked_files)) {
        structuredData.planner_file_priorities = plannerFilePriorities;
      }
      if (projectedDroppedResearcherPaths.length > 0) {
        structuredData.dropped_research_files = projectedDroppedResearcherPaths;
      }
    }
    const researchScopePolicy = resolvePlannerBudgetFromResearchScope({
      keyFiles,
      relatedFiles,
      plannerFilePriorities,
      scopeEstimate: structuredData?.scope_estimate,
      currentBudget: researchBudget,
    });
    if (structuredData) {
      structuredData.research_scope_policy = researchScopePolicy;
    }
    if (researchScopePolicy.budget !== researchBudget) {
      emit(worker, job.id, `${C.cyan}[planner-budget]${C.reset} WI#${job.work_item_id}: research scope raised planner budget ${researchBudget} -> ${researchScopePolicy.budget} (${researchScopePolicy.reasons.join(", ") || "scope policy"})`);
    }
    if (droppedResearcherPaths.length > 0) {
      const message = `Dropped ${droppedResearcherPaths.length} researcher-provided planner context path(s): ${droppedResearcherPaths.slice(0, 5).map((entry) => `${entry.field}:${entry.path || "(empty)"}:${entry.reason}`).join(", ")}`;
      emit(worker, job.id, `${C.yellow}[context]${C.reset} WI#${job.work_item_id}: ${message}`);
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx?.attemptId || null,
        event_type: EVENT_TYPES.PLANNER_RESEARCH_PATHS_DROPPED,
        actor_type: EVENT_ACTORS.WORKER,
        message,
        event_json: JSON.stringify({ dropped: droppedResearcherPaths.slice(0, 100) }),
      });
    }
    recordResearchContinuityObservation({
      plannerJob: job,
      attemptId: ctx?.attemptId || null,
      provenance: researchContext.provenance,
      structuredData,
      droppedPathCount: droppedResearcherPaths.length,
    });
    const fullFiles = [...new Set([...keyFiles, ...relatedFiles])];

    let fullCount = 0;
    let fastFileCount = 0;
    const funcLines = [];

    try {
      fs.mkdirSync(fastDir, { recursive: true });

      if (researchBrief) {
        fs.writeFileSync(path.join(fastDir, "brief.md"), researchBrief, "utf-8");
        fastFileCount++;
      }

      if (structuredData) {
        fs.writeFileSync(path.join(fastDir, "research.json"), JSON.stringify(structuredData, null, 2), "utf-8");
        fastFileCount++;
      }

      const priorityText = renderPlannerFilePriorities(plannerFilePriorities);
      if (priorityText) {
        fs.writeFileSync(path.join(fastDir, "file-priorities.md"), priorityText, "utf-8");
        fastFileCount++;
      }

      for (const filePath of keyFiles) {
        try {
          const src = path.resolve(plannerReadRoot, filePath);
          const content = fs.readFileSync(src, "utf-8");
          if (!/\.(js|ts|jsx|tsx|mjs|cjs)$/i.test(filePath)) {
            funcLines.push(`## ${filePath}`, `(non-JS file - ${content.split("\n").length} lines)`, "");
            continue;
          }
          const funcs = _parseFunctions(content);
          if (funcs.length === 0) {
            funcLines.push(`## ${filePath}`, `(no functions/classes found - ${content.split("\n").length} lines)`, "");
            continue;
          }
          funcLines.push(`## ${filePath}`);
          for (const fn of funcs) {
            funcLines.push(`- **${fn.name}** [lines ${fn.startLine}-${fn.endLine}]: \`${fn.signature.slice(0, 120)}\``);
          }
          funcLines.push("");
        } catch (fileErr) {
          const reason = fileErr.code === "ENOENT" ? "file not found" : `error: ${fileErr.message?.split("\n")[0]?.slice(0, 80)}`;
          funcLines.push(`## ${filePath}`, `(${reason})`, "");
        }
      }
      if (funcLines.length > 0) {
        fs.writeFileSync(path.join(fastDir, "functions.md"), funcLines.join("\n"), "utf-8");
        fastFileCount++;
      }

      if (fullFiles.length > 0) {
        fs.mkdirSync(fullDir, { recursive: true });
        for (const filePath of fullFiles) {
          try {
            const src = path.resolve(plannerReadRoot, filePath);
            const dest = path.join(fullDir, filePath);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
            fullCount++;
          } catch {}
        }
      }

      if (fastFileCount > 0 || fullCount > 0) {
        emitDiagnostic(worker, job.id, `${C.cyan}[context]${C.reset} WI#${job.work_item_id}: fast/ ${fastFileCount} ref file(s), full/ ${fullCount} source file(s)`);
      }
    } catch (ctxErr) {
      emit(worker, job.id, `${C.yellow}[context]${C.reset} WI#${job.work_item_id}: context dir build failed (${ctxErr.message?.split("\n")[0]?.slice(0, 80)}) - planner will use tools`);
      fastFileCount = 0;
      fullCount = 0;
    }

    validatePlannerContextPreflight(worker, job, ctx.attemptId, {
      fastDir,
      researchArtifacts,
    });

    const humanAnswers = getArtifactsByWorkItem(job.work_item_id, "response")
      .filter((artifact) => {
        const relatedJob = getJob(artifact.job_id);
        return relatedJob && relatedJob.job_type === "human_input";
      })
      .map((artifact) => artifact.content_long)
      .join("\n\n---\n\n");

    const wiMode = workItem.mode || "build";
    const artifactDir = artifactsDir(wiScopeId(job.work_item_id), worker.projectDir).replace(/\\/g, "/");
    const modeConstraints = {
      image: [
        "==== WORK ITEM MODE: image ====",
        "This WI produces IMAGE ARTIFACTS, NOT repo code changes.",
        "The artificer uses its issued image-generation capability; it does not need a generation script, package installation, or manual API call.",
        "",
        "PLANNING RULES:",
        "- Each image task should be ONE task: \"Generate [description]\"",
        `- One artificer job may generate at most ${IMAGE_GENERATION_MAX_CALLS_PER_JOB} images; the harness rejects further calls. Split a larger set across jobs of at most ${IMAGE_GENERATION_MAX_CALLS_PER_JOB} images each, naming every file exactly.`,
        "- Do NOT plan tasks like \"write generation script\" or \"execute script\" - the tool handles this",
        "- Do NOT plan API setup, package installation, or script writing tasks",
        "- With terminal handoff, use role \"artificer\" and put task_mode \"image\" or \"content\" inside scope; fallback JSON keeps job_type/task_mode at the task top level",
        "- Do NOT grant files_to_modify - images go to output_root",
        `- Set output_root to: ${artifactDir}`,
        "- Include output_root in create_roots",
        "- In terminal handoff, put output_root and create_roots inside scope",
        "- The terminal summary/intent, or fallback task_spec, should describe the image to generate rather than how to generate it",
        "",
      ],
      report: [
        "==== WORK ITEM MODE: report ====",
        "This WI produces TEXT/DATA ARTIFACTS, NOT repo code changes.",
        "- With terminal handoff, use role \"artificer\" and put task_mode \"report\" or \"content\" inside scope; fallback JSON keeps job_type/task_mode at the task top level",
        "- Do NOT grant files_to_modify - reports go to output_root",
        `- Set output_root to: ${artifactDir}`,
        "- Include output_root in create_roots",
        "- In terminal handoff, put output_root and create_roots inside scope",
        "",
      ],
    };

    const explicitBindings = getExplicitIntakeBindings(workItem);
    const enabledDevSkills = getEnabledSkillsForRole("dev");
    const renderSkillAllowlist = (skills) => {
      if (!skills.length) return "- dev: none";
      return [
        "- dev:",
        ...skills.map((skill) => `  - ${skill.id}: ${skill.when_to_use || skill.description || skill.name}`),
      ].join("\n");
    };
    const availableSkillsBlock = [
      "Available dev skills (optional planner-selected prompt attachments; choose only these ids for dev code tasks):",
      renderSkillAllowlist(enabledDevSkills),
    ].join("\n");
    const plannerOutputBindingRules = explicitBindings.outputMode
      ? [
          "EXPLICIT OUTPUT BINDING (user-selected - treat as a strong planning constraint, not a hint):",
          `- output_mode is explicitly bound to "${explicitBindings.outputMode}"`,
          explicitBindings.outputMode === "repo"
            ? "- Plan repo-edit tasks: terminal handoff uses role \"dev\" with scope.task_mode \"code\"; fallback JSON uses job_type \"dev\" and top-level task_mode \"code\". Target real repo files/surfaces."
            : explicitBindings.outputMode === "artifact"
              ? "- Plan artifact tasks: terminal handoff uses role \"artificer\" or \"promote\"; fallback JSON uses the matching job_type. Target artifact output directories, not repo edits."
              : "- Plan exactly one visible answer task: terminal handoff uses role \"artificer\" with scope.task_mode \"report\"; fallback JSON uses job_type \"artificer\" and top-level task_mode \"report\". Write answer.md under output_root and do not invent repo-edit tasks.",
          "- Do NOT override this binding just because the wording sounds visual, design-oriented, or mock-like",
          "",
        ].join("\n")
      : "OUTPUT MODE is not explicitly bound - use heuristics only when the request is ambiguous.\n";
    const desiredOutputsBlock = Array.isArray(explicitBindings.desiredOutputs) && explicitBindings.desiredOutputs.length > 0
      ? [
          "TERMINAL OUTPUT CONTRACT (work item binding - planner and assessor both enforce this):",
          `- desired_outputs: ${explicitBindings.desiredOutputs.join(", ")}`,
          explicitBindings.desiredOutputs.includes("repo")
            ? "- The work item is not complete until repo-facing work lands. Evidence-only/report tasks are intermediate unless paired with repo work."
            : "- Repo changes are not required unless separately planned.",
          explicitBindings.desiredOutputs.includes("artifact")
            ? "- Include artifact generation when needed; for repo+artifact work, ensure the plan covers both generation and integration."
            : "- Artifact generation is optional unless it is required to reach the requested repo outcome.",
          explicitBindings.desiredOutputs.includes("question_only")
            ? "- A question-only work item is not complete until an artificer/report job writes a visible answer brief such as answer.md; internal planner/research summaries are not terminal output."
            : "",
          "",
        ].filter(Boolean).join("\n")
      : "";
    // Direct database execution is reserved for an ordinary single-planner run
    // that has not already changed the database. Writes to the application
    // database survive a failed attempt, so a retry after committed writes is
    // never a fresh attempt: it drops to the read lane and reconciles against
    // the exact ledger of what ran.
    const plannerCommittedWrites = listProjectDbWrites(job.id);
    const plannerDbCapability = plannerProjectDbCapability(plannerReadRoot, {
      directExecution: planningMode !== RED_TEAM_PLANNING_MODE
        && !assessmentReplan
        && plannerCommittedWrites.length === 0,
    });
    const plannerRoutingContext = [
      "PLANNING CAPABILITIES (authoritative for this work item):",
      availableSkillsBlock,
      `Node package manager: ${detectNodePackageManager(plannerReadRoot, { allowUnversioned: true }).manager}. Installer tools enforce the Admin selection for new Node packages, including explicit manager arguments. Existing packageManager declarations and lockfiles in each package directory take precedence; do not migrate an existing project just to match the account preference. To choose a different manager for a new package, the user must change Node package manager in Admin before setup.`,
      "One-time test intake for code tasks:",
      ...plannerTestInventoryLines(plannerReadRoot),
      ...(testRunner.sync("status", plannerReadRoot) ? [
        "- The indexed runner checks added and modified test files at assessment and merge. Include focused regressions in writable scope.",
        "- Use tests_to_run for existing files DEV can run. List explicit non-test checks by verification_check_ids from the committed posse.verification.json.",
        "- Preserve operator verification requirements within the issued tools and authorized workflows.",
      ] : [
        "- Identify one narrow existing repository-declared test command per dev/fix task and set test_command on that task.",
        // A skipped research phase leaves no brief to supply verification_targets.
        ...(researchSkipped
          ? []
          : ["- When the research brief supplies verification_targets, preserve one applicable exact command on the corresponding task; do not replace a targeted security or regression check with unrelated generic verification."]),
        "- Prefer a package/manifest script or a single recognized test runner. Do not compose shell pipelines, setup steps, or cleanup commands.",
        "- Existing repository test/check shell wrappers are valid by exact path (for example tests/check.sh); invoke executable wrappers directly, or use bash/sh for a non-executable wrapper.",
        "- For browser/integration tests, select the repository runner that provisions dependencies, builds this checkout, starts its services, waits for readiness, and cleans up. A bare test file is not self-contained when its documented setup requires an external server or tooling. Honor committed unit_test_runners declarations; do not assume another checkout's server verifies this candidate.",
        "- Migration, build, code-generation, server-start, and deploy commands are not tests. Select an existing test/check command that validates their behavior; if none exists, omit test_command.",
        "- The worker freezes that command before DEV and runs it once before and once after implementation; DEV must not run it.",
        "- A command in a user request or repository guide does not issue a tool or grant authorization. Do not move a build, preview, browser check, deployment, or other unsupported command into DEV's instructions as a separate verification action.",
        "- Preserve explicitly required verification, but assign execution only to an issued authorized tool or the harness's supported verification route. If neither can produce the required evidence, identify blocked testing and the exact missing tool, authorization, credential, or environment; do not assign DEV an impossible action or invent a command runner.",
        "- Do not add build/deployment execution, generated output, screenshots, or runtime evidence as acceptance requirements merely because a repository documents those commands. Optional unissued checks are not missing implementation.",
        "- If no existing suite applies, omit test_command instead of inventing one. Test execution is verification metadata, not a success criterion.",
      ]),
      "Smooth task shaping for code work:",
      "- Do not put a cross-subsystem audit into one giant dev task. Split backend routing, provider integration, frontend callers, migrations, and integration verification when they can be completed and assessed independently.",
      "- As a strong heuristic, split a task that owns more than 8 exact repository files or more than 2 independent subsystems. Preserve dependencies and finish with the narrowest existing integration check.",
      "- Enumerate every already-predictable writable file. Runtime scope requests are for discoveries, not a substitute for planning known callers, shared types, migrations, or tests.",
      "- Keep operational commands separate from verification: a migration or generator may require approval to execute, but its successful exit is never evidence that the resulting behavior is correct.",
      // Conditional: empty when this repo has no project-db config, so
      // unconfigured repos see no db-task guidance at all.
      ...buildProjectDbRoutingLines(plannerReadRoot, { capability: plannerDbCapability, committedWrites: plannerCommittedWrites }),
      "",
    ].join("\n");

    // Resolve ATLAS handoff state for this planner job so ATLAS CONTEXT / ATLAS SLICE
    // PRUNING sections can be injected into the prompt for every provider.
    const plannerExecProvider = currentExecutionProvider(job);
    const plannerRolePolicyBase = applyPlannerRoleModePolicy({}, { planningMode, roleMode: plannerRoleMode, assessmentReplan, plannerDispatch: payload.planner_dispatch === true, projectDir: worker.projectDir });
    const plannerRolePolicy = widenPlannerTriageForWholeRepo(plannerRolePolicyBase, structuredData);
    const plannerPacket = await handoff({
      recipient: "planner",
      data: {
        cwd: plannerReadRoot,
        job_id: job.id,
        work_item_id: job.work_item_id,
        job_type: job.job_type,
        // Prefetch must know the resolved route before it selects orientation.
        planner_dispatch: plannerRolePolicy.planner_dispatch,
        project_db_capability: plannerDbCapability,
        disableAtlas: payload.disableAtlas === true || disableAtlasForReadRoot,
        disableAtlasReason: payload.disableAtlasReason
          || (disableAtlasForReadRoot ? `read_root_mount_failed: ${atlasReadMount.reason}` : null),
        title: workItem.title || "",
        project_context: (payload.task_spec || workItem.description || "").slice(0, 4000),
        research_continuity: researchContext.provenance,
        research_evidence: structuredData || assessmentEvidenceSelectors.length > 0 ? {
          key_files: keyFiles,
          planner_file_priorities: plannerFilePriorities,
          proof: Array.isArray(structuredData?.proof) ? structuredData.proof : [],
          // Assessor defect selectors ride the support lane so the compose
          // path issues them as traversal refs for this planner call.
          support: [
            ...(Array.isArray(structuredData?.support) ? structuredData.support : []),
            ...assessmentEvidenceSelectors,
          ],
          decoy: Array.isArray(structuredData?.decoy) ? structuredData.decoy : [],
          completion_coverage: structuredData?.completion_coverage || [],
        } : null,
        files_to_modify: [],
        context_hints: {
          atlas_seed_files: keyFiles,
          atlas_seed_symbols: keySymbols,
        },
      },
    }, { providerName: plannerExecProvider });
    Object.assign(plannerPacket, plannerRolePolicy, {
      agent_coordination: { ...plannerPacket.agent_coordination, ...plannerRolePolicy.agent_coordination },
    });
    plannerPacket.capabilities = {
      ...(plannerPacket.capabilities || {}),
      tools: { ...(plannerPacket.capabilities?.tools || {}),
        // Offered only when the operator wants questions (Flow control →
        // Clarifying questions); otherwise the planner states its assumptions.
        planner_clarification_v1: !worker.dryRun && !worker.nonInteractive
          && effectiveGatePolicy("planner_clarification", getSetting) === "ask",
        environment_setup_batch_v1: !worker.dryRun && plannerRoleMode === "normal" && !assessmentReplan && !workItem?.branch_name,
      },
    };
    const plannerAttempts = getAttempts(job.id).filter((attempt) => attempt.status !== "running");
    Object.assign(plannerPacket, {
      job_type: job.job_type,
      work_item_id: job.work_item_id,
      job_id: job.id,
      title: job.title,
      model_tier: ctx.tier || job.model_tier || getDefaultModelTierForRole("plan"),
      model_name: job._executionModelName || job.model_name || null,
      reasoning_effort: job.reasoning_effort || getDefaultReasoningEffortForRole("plan"),
      governance_tier: workItem?.governance_tier || "mvp",
      attempt: {
        count: currentAttemptNumber(job.id),
        max: job.max_attempts || 3,
        last_error: job.last_error || plannerAttempts.at(-1)?.error_text || null,
        escalated: ctx.tier && ctx.tier !== job.model_tier,
      },
      success_criteria: Array.isArray(payload.success_criteria) ? payload.success_criteria : [],
      test_command: payload.test_command || null,
      tests_to_run: Array.isArray(payload.tests_to_run) ? payload.tests_to_run : [],
      write_tests: payload.write_tests === true,
      // Remote renders its brief-dependent planner lines only when an upstream
      // researcher brief exists; skipped research (planner-first dispatch and
      // the no-research route) has none.
      research_brief_available: !researchSkipped,
    });
    const atlasHandoffBlock = renderAtlasHandoffSections(plannerPacket);
    const researchRefsBlock = workItemResearchRefsBlock({ workItemId: job.work_item_id, jobId: job.id, packet: plannerPacket, projectDir: worker.projectDir });

    const contextDirsBlock = assessmentReplan
      ? assessmentReplanContext
      : researchSkipped && plannerPacket.planner_dispatch === true
      ? [
        "PLANNER-LED INTAKE:",
        "  No upfront research ran. The routing record below is a starting point, not the complete input.",
        "  Do not call get_brief solely to reload the synthetic routing record.",
        promptLiteral("SYNTHETIC ROUTING RECORD", researchBrief || "(none)"),
        "",
      ].join("\n")
      : researchSkipped
      ? [
        "RESEARCH WAS SKIPPED:",
        "  The original work item, intake hints, and candidate files below are the complete planning input.",
        "  Do not call get_brief solely to reload the synthetic routing record; plan directly from this prompt.",
        promptLiteral("SYNTHETIC ROUTING RECORD", researchBrief || "(none)"),
        "",
      ].join("\n")
      : fastFileCount > 0 || fullCount > 0 ? [
        "RESEARCH CONTEXT:",
        "  Call the get_brief tool ONCE before planning. In a single response it returns the researcher's full",
        "  analysis, structured findings (key files, patterns, constraints),",
        "  a function/class index for the key files, and a manifest of staged source files.",
        "  Start from get_brief. Read a path from its full_sources manifest only when you need a specific function",
        "  body or pattern the brief does not cover; fall back to the project root only as a last resort.",
        "",
      ].join("\n") : "";

    plannerPacket._local_followup_context = buildFollowUpEvidence(workItem);
    const contextText = [
      promptLiteral("WORK ITEM", workItem.title),
      promptLiteral("DESCRIPTION", workItem.description || "(none)"),
      intakeHintsBlock ? `${intakeHintsBlock}\n` : "",
      buildPlanClarificationContext(job),
      buildRepeatedRequestContext(workItem),
      payload._planner_human_input_origin_plan_id && !assessmentReplan
        ? priorPlanResearchRefsBlock({ workItemId: job.work_item_id, jobId: job.id, packet: plannerPacket })
        : "",
      humanAnswers ? `HUMAN ANSWERS (from clarification questions):\n${humanAnswers}\n` : "",
      knownRedTestsBlock,
      payload.replan_reason && !assessmentReplan ? `REPLAN REASON (previous approach failed - you MUST take a different approach):\n${payload.replan_reason}\n` : "",
      planningMode === RED_TEAM_PLANNING_MODE && plannerRoleMode === "redteam"
        ? `PRIMARY PLANNER OUTPUT (candidate plan to critique):\n${primaryPlanText || "(missing primary planner output)"}\n`
        : "",
      planningMode === RED_TEAM_PLANNING_MODE && plannerRoleMode === "synth"
        ? [
            `PRIMARY PLANNER OUTPUT (candidate plan):\n${primaryPlanText || "(missing primary planner output)"}`,
            "",
            `RED-TEAM PLANNER OUTPUT (critique to apply):\n${redTeamPlanText || "(missing red-team planner output)"}`,
            "",
          ].join("\n")
        : "",
      "ARTIFACT DIRECTORIES (absolute paths - use these for non-code tasks):",
      `  artifacts: ${artifactDir}`,
      `  workspace: ${workspaceDir(wiScopeId(job.work_item_id), worker.projectDir).replace(/\\/g, "/")}`,
      await renderPlannerInputDirectory(job.work_item_id, worker.projectDir),
      "",
      plannerSubRepositoryNote(worker.projectDir),
      contextDirsBlock,
      researchRefsBlock,
      atlasHandoffBlock || null,
    ].filter(Boolean).join("\n");
    Object.assign(ctx, {
      researchRefsBlock,
      contextDirsBlock,
      desiredOutputsBlock,
      explicitBindings,
      fastDir,
      fastFileCount,
      fullCount,
      fullDir,
      funcLines,
      modeConstraints: modeConstraints[wiMode] || [],
      payload,
      planningMode,
      plannerFilePriorities,
      plannerOutputBindingRules,
      plannerPacket,
      plannerReadRoot,
      plannerRoleMode,
      plannerRoutingContext,
      plannerDbCapability,
      researchContinuity: researchContext.provenance,
      primaryPlanText,
      projectDir: worker.projectDir,
      promptArtifact: { stored: false },
      redTeamPlanText,
      researchBudget: researchScopePolicy.budget,
      researchScopePolicy,
      atlasHandoffBlock,
      wiMode,
      workflowModeBlock,
      workItem,
    });

    return contextText;
  }

  async composePrompt({ contextText, contract, job, ctx } = {}) {
    const researchPolicy = ctx.plannerPacket?.planner_dispatch_policy;
    const researchBudget = researchPolicy
      ? `Research budget: ${researchPolicy.triageMaxTurns * 2} planner reads; up to ${researchPolicy.maxChildren} children, ${researchPolicy.childMaxTurns} turns each.`
      : null;
    const remoteInstructions = [contract, researchBudget, contextText]
      .filter((part) => part != null && String(part) !== "")
      .join("\n");
    if (!remoteInstructions) {
      throw new Error(`${this.constructor.name} produced empty prompt`);
    }
    const prompt = await composePromptRemoteAware(ctx.plannerPacket, remoteInstructions, {
      providerName: ctx.providerName,
      projectDir: this.context?.projectDir || null,
      ...(this.deps?.remoteComposer ? { composer: this.deps.remoteComposer } : {}),
    });
    if (ctx?.promptArtifact && !ctx.promptArtifact.stored && job) {
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "prompt",
        content_long: promptPersistenceSummary({ prompt, packet: ctx.plannerPacket, role: this.getRole(), provider: ctx.providerName }),
      });
      ctx.promptArtifact.stored = true;
    }
    return prompt;
  }

  buildOpts(job, ctx) {
    const {
      isDeepthinkTask,
      isResearchBudgetDeep,
      researchBudgetToMaxTurnsOverride,
      inheritedReasoningEffortForBudget,
      shortJobTitle,
    } = this.roleDeps();
    const budgetTurns = researchBudgetToMaxTurnsOverride(ctx.researchBudget, "planner");
    const plannerDispatch = ctx.plannerPacket?.planner_dispatch === true;
    const dispatchTurns = plannerDispatch && ctx.providerName === "claude" ? PLANNER_DISPATCH_CLAUDE_MAX_TURNS : 0;
    const maxTurns = Math.max(budgetTurns || 0, dispatchTurns) || null;
    return {
      role: this.getRole(),
      roleMode: ctx.plannerRoleMode || "normal",
      allowWrite: false,
      // File tools stay read-only; the project database lane is separate.
      projectDbWrite: ctx.plannerDbCapability === "write",
      projectDbCapability: ctx.plannerDbCapability || "none",
      modelTier: ctx.tier,
      reasoningEffort: inheritedReasoningEffortForBudget("plan", ctx.researchBudget, job.reasoning_effort),
      deepthink: isResearchBudgetDeep(ctx.researchBudget) || isDeepthinkTask(ctx.workItem, ctx.payload),
      ...(maxTurns ? { maxTurns } : {}),
      activity: shortJobTitle(job).replace(/^Plan:\s*/i, "").slice(0, 40),
      stableContext: ctx.plannerPacket?.stable_context || null,
      remoteSystemPrompt: ctx.plannerPacket?.remote_system_prompt || null,
      atlasPrefetchStatus: ctx.plannerPacket?.atlas?.prefetchStatus || null,
      sessionPacket: ctx.plannerPacket || null,
      sessionInstructions: [ctx.plannerRoutingContext, ctx.contextDirsBlock, ctx.researchRefsBlock].filter(Boolean).join("\n\n") || null,
      skipRolePrompt: !!ctx.plannerPacket?.remote_prompt_composed,
    };
  }

  buildMeta(job, ctx = {}) {
    return {
      job_id: job.id,
      work_item_id: job.work_item_id,
      cwd: ctx.plannerReadRoot || this.context.projectDir,
      jobProvider: currentExecutionProvider(job),
      jobModelName: job.model_name || null,
    };
  }

  async processOutput(output, plannerStats = {}, job, ctx) {
    const worker = this.context;
    const {
      classifyPlannerOutput,
      logBadInputFailure,
      unwrapTaskArray,
    } = this.roleDeps();

    if (plannerStats?.toolUses) {
      const normalizePathForCompare = (value) => String(value || "").replace(/\\/g, "/").toLowerCase();
      const fullDirNorm = normalizePathForCompare(ctx.fullDir);
      const fastDirNorm = normalizePathForCompare(ctx.fastDir);
      const projectNorm = normalizePathForCompare(worker.projectDir);
      let fastReads = 0;
      let fullReads = 0;
      let projectReads = 0;
      for (const toolUse of plannerStats.toolUses) {
        if (toolUse.tool !== "Read" && toolUse.tool !== "Glob" && toolUse.tool !== "Grep") continue;
        const candidates = [
          toolUse.input?.file_path,
          toolUse.input?.path,
          toolUse.input?.pattern,
        ].map(normalizePathForCompare).filter(Boolean);
        if (candidates.some((target) => target.startsWith(fastDirNorm))) fastReads++;
        else if (candidates.some((target) => target.startsWith(fullDirNorm))) fullReads++;
        else if (candidates.some((target) => target.startsWith(projectNorm))) projectReads++;
      }
      const parts = [];
      if (fastReads > 0) parts.push(`fast: ${fastReads}`);
      if (fullReads > 0) parts.push(`${C.yellow}full: ${fullReads}${C.reset}`);
      if (projectReads > 0) parts.push(`${C.yellow}project: ${projectReads}${C.reset}`);
      if (parts.length > 0) {
        emitDiagnostic(worker, job.id, `${C.cyan}[context]${C.reset} WI#${job.work_item_id} planner reads: ${parts.join(", ")} (${plannerStats.numTurns || "?"} turns)`);
      }
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "log",
        content_long: `context_reads: fast=${fastReads} full=${fullReads} project=${projectReads} turns=${plannerStats.numTurns || 0}`,
      });
    }

    const dualMode = ctx?.planningMode === RED_TEAM_PLANNING_MODE;
    const roleMode = ctx?.plannerRoleMode || "normal";

    if (/NO_TASKS_NEEDED/i.test(output) && !extractJson(output) && !dualMode) {
      const reasonMatch = output.match(/NO_TASKS_NEEDED[:\s]*([^\n]+)/i);
      const reason = reasonMatch ? reasonMatch[1].trim() : "research already covers this work item";
      if (isQuestionOnlyBinding(ctx.explicitBindings)) {
        queueQuestionAnswerTask(worker, job, ctx, { reason, output, storeResponse: true });
        return output;
      }
      emit(worker, job.id, `${C.red}[planner]${C.reset} WI#${job.work_item_id}: rejected terminal no-task plan - ${reason}`);
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "response",
        content_long: output,
      });
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "summary",
        content_long: `Planner terminal no-task output rejected. ${reason}`,
      });
      logBadInputFailure(job, {
        attemptId: ctx.attemptId,
        layer: "planner",
        upstream: "planner_output",
        classification: "terminal_no_tasks",
        detail: "Planning cannot terminate an ordinary work item; downstream executable verification is required",
        snippet: output,
      });
      throw new Error("Planner attempted terminal no-task completion; downstream executable verification is required");
    }

    if (dualMode && roleMode !== "synth") {
      const artifactType = roleMode === "redteam" ? "plan_redteam" : "plan_primary";
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "response",
        content_long: output,
      });
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: artifactType,
        content_long: output,
      });
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "summary",
        content_long: `${roleMode === "redteam" ? "Red-team planner critique" : "Primary planner candidate"} stored for synthesis; no write-layer jobs created by this planner.`,
      });
      emit(worker, job.id, `${C.cyan}[planner]${C.reset} WI#${job.work_item_id}: stored ${roleMode} planning artifact for synthesis`);
      return output;
    }

    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: ctx.attemptId,
      artifact_type: "response",
      content_long: output,
    });
    if (dualMode && roleMode === "synth") {
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "plan_synthesis",
        content_long: buildPlanSynthesisArtifact(ctx, output),
      });
      emit(worker, job.id, `${C.cyan}[planner]${C.reset} WI#${job.work_item_id}: stored red-team plan synthesis artifact`);
    }
    const rawParsed = extractJson(output);
    let tasks = unwrapTaskArray(rawParsed);
    const plannerOutputClass = classifyPlannerOutput(output, tasks);
    // Remember whether the original parse succeeded with a valid-but-empty array
    // so we can pick an accurate error suffix below and skip the pointless repair
    // call. A repair LLM given "[]" has nothing to work with; repairJson rejects
    // empty arrays by design, so calling it here just burns tokens.
    const originalWasEmptyArray = Array.isArray(tasks) && tasks.length === 0;
    if (originalWasEmptyArray && isQuestionOnlyBinding(ctx.explicitBindings)) {
      queueQuestionAnswerTask(worker, job, ctx, {
        reason: "planner returned an empty task array for a question-only work item",
      });
      return output;
    }
    let repairAttempted = false;
    if (Array.isArray(tasks) && tasks.length > 0) {
      emit(worker, job.id, `${C.cyan}[planner]${C.reset} WI#${job.work_item_id}: parsed ${tasks.length} task(s) from output (${(output || "").length} chars)`);
    }
    if (!Array.isArray(tasks) || tasks.length === 0) {
      if (originalWasEmptyArray) {
        emit(worker, job.id, `${C.yellow}[planner]${C.reset} WI#${job.work_item_id}: parser returned empty array [class=${plannerOutputClass}] - skipping repair (would also be empty)`);
      } else {
        emit(worker, job.id, `${C.yellow}[planner]${C.reset} WI#${job.work_item_id}: extractJson failed [class=${plannerOutputClass}] - trying repair`);
        repairAttempted = true;
        tasks = unwrapTaskArray(await worker.repairJson(output, "planner", job));
      }
    }
    if (!Array.isArray(tasks) || tasks.length === 0) {
      const snippet = (output || "").slice(0, 500).replace(/\n/g, "\\n");
      const repairTag = repairAttempted ? " (repair also failed)" : "";
      emit(worker, job.id, `${C.red}[planner] WI#${job.work_item_id} JSON parse failed${repairTag} - output starts with: ${snippet}${snippet.length >= 500 ? "..." : ""}${C.reset}`);
      // Pick the suffix from the ORIGINAL parse, not the post-repair state;
      // repair sets tasks=null on rejection, which would otherwise mislabel a
      // valid-but-empty array as "(no JSON found)".
      const parseErrorSuffix = Array.isArray(rawParsed)
        ? " (empty array)"
        : rawParsed == null
          ? " (no JSON found)"
          : ` (got ${typeof rawParsed})`;
      logBadInputFailure(job, {
        attemptId: ctx.attemptId,
        layer: "planner",
        upstream: "planner_output",
        classification: plannerOutputClass,
        detail: `Planner output could not be parsed into a non-empty task array${parseErrorSuffix}`,
        snippet: output,
      });
      throw new Error(`Planner output could not be parsed as a JSON task array${parseErrorSuffix} [class=${plannerOutputClass}]`);
    }
    const rawMaxTasks = getIntSetting(SETTING_KEYS.PLANNER_MAX_TASKS, 50);
    const maxTasks = Number.isFinite(rawMaxTasks) && rawMaxTasks > 0 ? rawMaxTasks : 50;
    if (tasks.length > maxTasks) {
      emit(worker, job.id, `${C.yellow}[planner]${C.reset} WI#${job.work_item_id}: planner returned ${tasks.length} tasks - capping to ${maxTasks}`);
      logBadInputFailure(job, {
        attemptId: ctx.attemptId,
        layer: "planner",
        upstream: "planner_output",
        classification: "task_cap_exceeded",
        detail: `Planner returned ${tasks.length} tasks (cap ${maxTasks})`,
        snippet: output,
      });
      tasks = tasks.slice(0, maxTasks);
    }
    const coverageGaps = planCoverageGaps(ctx.workItem, tasks);
    if (coverageGaps.length > 0) {
      const detail = `Planner coverage check failed: ${coverageGaps.join("; ")}`;
      const attemptCount = Number(ctx.plannerPacket?.attempt?.count || 1);
      emit(worker, job.id, `${attemptCount <= 1 ? C.red : C.yellow}[planner]${C.reset} WI#${job.work_item_id}: ${detail}`);
      logBadInputFailure(job, {
        attemptId: ctx.attemptId,
        layer: "planner",
        upstream: "planner_output",
        classification: "deliverable_coverage_gap",
        detail,
        snippet: output,
      });
      if (attemptCount <= 1) throw new Error(detail);
    }
    worker.createJobsFromPlan(job, tasks, {
      atlasDevBriefsEnabled: !!ctx.plannerPacket?.atlas?.active,
      planReadRoot: ctx.plannerReadRoot || worker.projectDir,
      planAttemptId: ctx.attemptId || null,
      sourceHashRefContext: {
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId || null,
        agent_call_id: plannerStats?.agentCallId || null,
      },
    });

    await ensurePlanBaseline({ job, cwd: worker.projectDir, signal: ctx.abortSignal || null,
      onProgress: (message) => emit(worker, job.id, message) });

    return output;
  }
}
