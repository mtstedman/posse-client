import { repositorySourceInventory } from "./repository-source-size.js";
import { discoverCheckCommands } from "../../verification/functions/check-command-discovery.js";
import { ONESHOT_ROUTE_WHOLE_TASK, RESEARCH_DIRECT_PATH_MAX_SOURCE_BYTES } from "../../../catalog/research-routing.js";
import { DEFAULT_DEV_MODE } from "../../../catalog/dev-mode.js";
import { readPlannerDispatchPolicy } from "../../planning/functions/planner-dispatch-policy.js";
import { providerHonorsMcpToolDeadline } from "../../../catalog/provider.js";
import { getDefaultModelTierForRole, getDefaultReasoningEffortForRole, getProviderPoolForRole, roleExecutionForBudget } from "../../settings/functions/repository-settings.js";
import { canonicalVerificationCheck, plannedRepositoryVerificationSnapshot, resolveRepositoryVerificationPlan } from "../../verification/functions/verification-plan.js";
import { validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";
import { isSensitiveEnvRepoPath, protectedMutablePathReason } from "../../runtime/functions/protected-paths.js";
// Outer wrapper around the pure routing classifier in ./routing.js.
// Handles the "live" side effects: caching the project map onto the
// work item, logging telemetry events, and turning a routing decision
// into the actual first plan/research/preflight/fanout job(s).
//
// The pure decision logic stays in routing.js. This module is the
// orchestration layer that orchestrator-app.js used to inline.

import fs from "node:fs";
import path from "path";

import { getSetting, createJob, getWorkItem, logEvent, parseJobPayload, refreshWorkItemStatus, storeArtifact, updateJobPayload, updateWorkItemMetadata, updateWorkItemResearchSkip } from "../../queue/functions/index.js";
import { ensureProjectMap, getCachedProjectMap } from "../../project/functions/map.js";
import { gitExec } from "../../git/functions/utils.js";
import { parseWorkItemMetadata } from "../../planning/functions/state.js";
import { getWorkItemIntakeHints } from "../../intake/functions/hints.js";
import { buildSyntheticResearchBrief, classifyResearchTask } from "./routing.js";
import { buildOneshotScopeSelector, resolveOneshotScopeCandidates } from "./oneshot-scope-selection.js";
import { evaluateScopedContractDirectEligibility, evaluateOneshotRequestEligibility, isOneshotRiskyTargetPath, normalizeCandidatePath, oneshotPathCorroboration, oneshotTargetRisk, pathTokenSets, tokenizeForPathMatch } from "./oneshot-policy.js";
import { createResearchFanoutJobs, getResearchFanoutMode, logFanoutSkipped } from "./fanout.js";
import { createRedTeamPlanChain, redTeamPlanningPayload } from "../../planning/functions/red-team-plan.js";
import { isPlanApprovalEnabled } from "../../planning/functions/plan-approval.js";
import { classifyCreateFileKind } from "../../planning/functions/plan-routing.js";
import { researchPayload } from "./payload.js";
import { validateScopedPath } from "../../../shared/scope/functions/validation.js";
import { isResearchBudgetDeep, normalizeResearchBudget, researchBudgetToReasoningEffort, resolveResearchBudgetForRouting, stepModelTier } from "../../../shared/policies/functions/role-utils.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { ONESHOT_SCOPE_SELECTION_SUBTYPE } from "../../../catalog/job.js";

const ONESHOT_SOURCES = new Set(["explicit", "heuristic", "scope", "fuzzy", "intake", "preflight", "internal", "scoped_contract"]);

export function oneshotReasoningEffort(routing = {}) {
  // One-shot removes both researcher and planner calls, so even a trivial
  // edit needs enough deliberation to inspect, implement, and verify in one
  // developer context. Natural one-shots are deliberately narrow and stay at
  // medium; an explicitly elevated routing budget gets high effort without
  // forcing every typo/copy edit onto the strongest model tier.
  return normalizeResearchBudget(routing?.budget, "low") === "low" ? "medium" : "high";
}

function intersection(left, right) {
  const out = [];
  for (const value of left) {
    if (right.has(value)) out.push(value);
  }
  return out;
}

function scoreTrackedFileForText(filePath, requestTokens) {
  const { basenameTokens, fullPathTokens } = pathTokenSets(filePath);
  const basenameMatches = intersection(requestTokens, basenameTokens);
  const pathMatches = intersection(requestTokens, fullPathTokens);
  const uniquePathOnlyMatches = pathMatches.filter((token) => !basenameMatches.includes(token));
  const score = basenameMatches.length * 4 + uniquePathOnlyMatches.length;
  const strong = basenameMatches.length >= 2
    || (basenameMatches.length >= 1 && pathMatches.length >= 2)
    || basenameMatches.some((token) => token.length >= 5);
  return {
    file: normalizeCandidatePath(filePath),
    score,
    strong,
    matched_tokens: [...new Set([...basenameMatches, ...uniquePathOnlyMatches])],
  };
}

function isPathInsideProject(projectDir, candidate) {
  if (!projectDir) return false;
  const base = path.resolve(projectDir);
  const resolved = path.resolve(base, candidate);
  const rel = path.relative(base, resolved);
  return !!rel && rel !== "." && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function runGitLsFiles(projectDir, args = ["ls-files", "-z"]) {
  return gitExec(args, projectDir, { trim: false, timeoutMs: 30_000 });
}

function parseGitLsFiles(output) {
  return String(output || "").split("\0").map(normalizeCandidatePath).filter(Boolean);
}

function listAllTrackedFiles(projectDir) {
  if (!projectDir) return [];
  return parseGitLsFiles(runGitLsFiles(projectDir));
}

function listTrackedFiles(projectDir, candidates = []) {
  if (!projectDir || candidates.length === 0) return new Map();
  const args = process.platform === "win32"
    ? ["ls-files", "-z"]
    : ["ls-files", "-z", "--", ...candidates];
  const tracked = parseGitLsFiles(runGitLsFiles(projectDir, args));
  const byNormalized = new Map();
  for (const file of tracked) {
    const normalized = normalizeCandidatePath(file);
    byNormalized.set(process.platform === "win32" ? normalized.toLowerCase() : normalized, normalized);
  }
  return byNormalized;
}

function explicitAbsentOneshotCreate({ projectDir, candidate, requestText }) {
  const normalizedCandidate = normalizeCandidatePath(candidate);
  const normalizedText = String(requestText || "").replace(/\\/g, "/").toLowerCase();
  const exactPathNamed = normalizedCandidate
    && normalizedText.includes(normalizedCandidate.toLowerCase());
  const explicitCreate = /\bcreate\b/i.test(String(requestText || ""));
  const targetPath = path.resolve(projectDir, normalizedCandidate);
  return {
    ok: Boolean(explicitCreate && exactPathNamed && !fs.existsSync(targetPath)),
    explicit_create: explicitCreate,
    exact_path_named: exactPathNamed,
    target_absent: !fs.existsSync(targetPath),
  };
}

export function rankOneshotTrackedFileCandidates({ projectDir = null, requestText = "", maxCandidates = 10 } = {}) {
  if (!projectDir) return [];
  const limit = Math.max(1, Math.min(50, Number(maxCandidates) || 10));
  const requestTokens = tokenizeForPathMatch(requestText);
  if (requestTokens.size === 0) return [];

  let tracked = [];
  try {
    tracked = listAllTrackedFiles(projectDir);
  } catch {
    return [];
  }
  return tracked
    .map((file) => scoreTrackedFileForText(file, requestTokens))
    .filter((entry) => entry.strong && entry.score >= 4)
    .sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
    .slice(0, limit);
}

function resolveOneshotCandidateFromTrackedFiles({ projectDir = null, requestText = "", routing = null } = {}) {
  if (!projectDir || routing?.bucket !== "oneshot_candidate") return null;
  if (Array.isArray(routing?.candidate_files) && routing.candidate_files.length > 0) return null;
  const ranked = rankOneshotTrackedFileCandidates({
    projectDir,
    requestText,
    // Only the first two entries are needed to prove a unique best score.
    maxCandidates: 2,
  });
  if (ranked.length === 0) return null;
  if (ranked.length > 1 && ranked[0].score === ranked[1].score) return null;
  // Decide uniqueness before applying risk policy. If the best match is a
  // manifest/build/CI path, the request needs preflight; removing it first
  // would silently promote a weaker, unrelated runner-up into the edit target.
  if (isOneshotRiskyTargetPath(ranked[0].file)) return null;
  return ranked[0];
}

function validateOneshotGate({ candidateFiles = [], projectDir = null, redTeamPlan = false, requestText = "", corroborationText = "", requirePathCorroboration = false, requestEligibility = null } = {}) {
  const rawCandidates = Array.isArray(candidateFiles) ? candidateFiles : [];
  const candidates = rawCandidates.map(normalizeCandidatePath).filter(Boolean);
  const results = candidates.map((candidate) => ({
    candidate,
    ok: true,
    checks: {},
    canonical_path: null,
  }));

  const failAll = (reason, extra = {}) => {
    for (const result of results) {
      result.ok = false;
      result.reason = result.reason || reason;
    }
    return { ok: false, reason, candidate_files: candidates, gate_results: results, ...extra };
  };

  // Final-defense request policy: even a forced or precomputed routing packet
  // must satisfy the shared one-shot eligibility rules.
  const eligibility = requestEligibility
    || evaluateOneshotRequestEligibility({ text: requestText });
  if (!eligibility.ok) {
    return failAll(eligibility.reason, { reclassify: eligibility.reclassify || "plan" });
  }

  if (candidates.length !== 1) {
    return failAll(`candidate_count_${candidates.length}`);
  }
  // A one-shot is a single dev/code edit: it cannot generate or rework a
  // raster image, which needs the planner's image/promote routing.
  if (classifyCreateFileKind(candidates[0]) === "image") {
    return failAll("image_file_candidate", { reclassify: "plan" });
  }
  if (!projectDir) return failAll("missing_project_dir");
  if (isPlanApprovalEnabled()) return failAll("plan_approval_enabled");
  if (redTeamPlan) return failAll("red_team_plan_requested");

  for (const result of results) {
    const candidate = result.candidate;
    const validationError = validateScopedPath(candidate, "oneshot.candidate_file");
    result.checks.scoped_path = validationError ? { ok: false, reason: validationError } : { ok: true };
    if (validationError) {
      result.ok = false;
      result.reason = validationError;
      continue;
    }

    const contained = isPathInsideProject(projectDir, candidate);
    result.checks.contained = { ok: contained };
    if (!contained) {
      result.ok = false;
      result.reason = "path_outside_project";
      continue;
    }
  }

  let failed = results.find((result) => !result.ok);
  if (failed) {
    return {
      ok: false,
      reason: failed.reason || "candidate_rejected",
      candidate_files: candidates,
      gate_results: results,
    };
  }

  let tracked = new Map();
  try {
    tracked = listTrackedFiles(projectDir, candidates);
  } catch (err) {
    return failAll(`git_tracked_check_failed: ${err?.message || err}`);
  }

  for (const result of results) {
    const candidate = result.candidate;

    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    const canonical = tracked.get(key);
    result.checks.git_tracked = canonical ? { ok: true, canonical_path: canonical } : { ok: false };
    if (!canonical) {
      const createTarget = explicitAbsentOneshotCreate({
        projectDir,
        candidate,
        requestText,
      });
      result.checks.create_target = createTarget;
      if (!createTarget.ok) {
        result.ok = false;
        result.reason = "not_git_tracked";
        continue;
      }
      result.canonical_path = candidate;
      result.operation = "create";
    } else {
      result.canonical_path = canonical;
      result.operation = "modify";
    }

    const targetRisk = oneshotTargetRisk(result.canonical_path);
    result.checks.target_risk = { ok: !targetRisk, reason: targetRisk || null };
    if (targetRisk) {
      result.ok = false;
      result.reason = targetRisk;
      continue;
    }

    if (requirePathCorroboration) {
      const corroboration = oneshotPathCorroboration(corroborationText || requestText, result.canonical_path);
      result.checks.path_corroboration = corroboration;
      if (!corroboration.ok) {
        result.ok = false;
        result.reason = "path_corroboration_failed";
        continue;
      }
    }
  }

  failed = results.find((result) => !result.ok);
  if (failed) {
    return {
      ok: false,
      reason: failed.reason || "candidate_rejected",
      candidate_files: candidates,
      gate_results: results,
    };
  }

  return {
    ok: true,
    reason: "accepted",
    candidate_files: [results[0].canonical_path],
    gate_results: results,
  };
}

function workItemText(workItem) {
  return [workItem?.title, workItem?.description]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function oneshotSourceForPayload(routing, source) {
  const fromRouting = String(routing?.oneshot_source || "").trim().toLowerCase();
  if (ONESHOT_SOURCES.has(fromRouting)) return fromRouting;
  return source === "preflight" ? "preflight" : "intake";
}

// One accessor for the direct-route source ceiling: routing.js decides the
// small-repository route on it, and the inventory keeps its file list only
// under it, so the two can never read different numbers.
export function researchDirectPathMaxSourceBytes() {
  return Number(getSetting("research_direct_path_max_source_bytes") ?? RESEARCH_DIRECT_PATH_MAX_SOURCE_BYTES);
}

export function getProjectMapForResearchRouting(projectDir) {
  try {
    return getCachedProjectMap(projectDir) || ensureProjectMap(projectDir);
  } catch {
    return null;
  }
}

export function classifyResearchForRouting({
  projectDir,
  workItem,
  title = null,
  description = null,
  intakeHints = null,
  mode = null,
  source = null,
  live = false,
} = {}) {
  const metadata = workItem ? parseWorkItemMetadata(workItem) : {};
  const hints = intakeHints ?? metadata.intake_hints ?? {};
  const directPathMaxSourceBytes = researchDirectPathMaxSourceBytes();
  const persistedMap = metadata.research_project_map || null;
  // The source inventory (git ls-files + one lstat per file) is a repository
  // walk; a persisted map that already carries it is reused as-is, so the
  // walk runs once per work item rather than on every classify call.
  const inventory = Number.isFinite(persistedMap?.eligible_source_bytes)
    ? null
    : repositorySourceInventory(projectDir, { sourceListMaxBytes: directPathMaxSourceBytes });
  const projectMap = { ...(persistedMap || getProjectMapForResearchRouting(projectDir) || {}),
    ...inventory, candidate_check_commands: Array.isArray(persistedMap?.candidate_check_commands)
      ? persistedMap.candidate_check_commands : discoverCheckCommands(projectDir) };
  if (live && workItem?.id && projectMap && !persistedMap) {
    try {
      updateWorkItemMetadata(workItem.id, { ...metadata, research_project_map: projectMap });
    } catch {
      // Project-map staging is an optimization; routing can still proceed.
    }
  }
  const routing = classifyResearchTask({
    title: title ?? workItem?.title ?? "",
    description: description ?? workItem?.description ?? "",
    intakeHints: hints,
    projectMap,
    directPathMaxSourceBytes,
    mode: mode ?? workItem?.mode ?? metadata.mode ?? null,
  });

  try {
    if (workItem?.id) {
      logEvent({
        work_item_id: workItem.id,
        event_type: live ? EVENT_TYPES.RESEARCH_ROUTING : EVENT_TYPES.RESEARCH_ROUTING_SHADOW,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `${live ? "live" : "shadow"} route ${routing.bucket}/${routing.budget}: ${routing.reason}`,
        event_json: {
          source,
          live,
          bucket: routing.bucket,
          budget: routing.budget,
          reason: routing.reason,
          oneshot_source: routing.oneshot_source || null,
          oneshot_route: routing.oneshot_route || null,
          oneshot_suppressed: routing.oneshot_suppressed || null,
          ...(routing.overridden_signals ? { overridden_signals: routing.overridden_signals } : {}),
          candidate_files: routing.candidate_files || [],
          branches: routing.branches || [],
          web_targets: routing.web_targets || [],
        },
      });
    }
  } catch {
    // Shadow classification must not affect pipeline behavior.
  }

  return routing;
}

export function createPlanAfterSkippedResearch(workItem, { routing, budget = "normal", source = null, redTeamPlan = false, parentJob = null, plannerDispatch = false, modelTier = null, reasoningEffort = null } = {}) {
  const deepthinkBudget = normalizeResearchBudget(budget);
  const reason = routing?.reason || "deterministic no_research route";
  updateWorkItemResearchSkip(workItem.id, { skipped: true, reason });
  storeArtifact({
    work_item_id: workItem.id,
    job_id: null,
    artifact_type: "response",
    content_long: buildSyntheticResearchBrief(routing, { plannerDispatch }),
  });
  if (redTeamPlan) {
    const chain = createRedTeamPlanChain({
      workItem,
      parentJob,
      basePayload: researchPayload({
        research_skipped: true,
        ...(plannerDispatch ? { planner_dispatch: true } : {}),
        research_skip_reason: reason,
      }, deepthinkBudget),
      budget: deepthinkBudget,
      priority: workItem.priority,
      actorType: "system",
      ...(plannerDispatch ? {
        primaryModelTier: modelTier,
        primaryReasoningEffort: reasoningEffort,
      } : {}),
    });
    logEvent({
      work_item_id: workItem.id,
      job_id: chain.synthJob.id,
      event_type: EVENT_TYPES.RESEARCH_SKIPPED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Skipped researcher: ${reason}; spawned red-team planning chain`,
      event_json: {
        source,
        bucket: routing?.bucket || "no_research",
        budget: routing?.budget || deepthinkBudget,
        reason,
        planning_mode: "dual_redteam",
      },
    });
    refreshWorkItemStatus(workItem.id);
    return chain.synthJob;
  }
  const planJob = createJob({
    work_item_id: workItem.id,
    job_type: "plan",
    title: `Plan: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
    parent_job_id: parentJob?.id || null,
    priority: workItem.priority,
    // A plan that skipped research runs one tier below the planner base.
    model_tier: modelTier || stepModelTier(roleExecutionForBudget("plan", deepthinkBudget).model_tier, -1),
    reasoning_effort: reasoningEffort || roleExecutionForBudget("plan", deepthinkBudget).reasoning_effort,
    payload_json: JSON.stringify(researchPayload({
      research_skipped: true,
        ...(plannerDispatch ? { planner_dispatch: true } : {}),
      research_skip_reason: reason,
    }, deepthinkBudget)),
  });
  logEvent({
    work_item_id: workItem.id,
    job_id: planJob.id,
    event_type: EVENT_TYPES.RESEARCH_SKIPPED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: `Skipped researcher: ${reason}`,
    event_json: {
      source,
      bucket: routing?.bucket || "no_research",
      budget: routing?.budget || deepthinkBudget,
      reason,
    },
  });
  refreshWorkItemStatus(workItem.id);
  return planJob;
}

export function createOneshotDevJob(workItem, {
  routing,
  source = null,
  projectDir = null,
  candidateFiles = null,
  parentJob = null,
  redTeamPlan = false,
  demotionSource = "intake_gate",
  requirePathCorroboration = false,
  demoteOnGateFailure = true,
} = {}) {
  const requestedCandidates = candidateFiles || routing?.candidate_files || [];
  const reason = routing?.reason || "one-shot trivial edit";
  const requestedText = workItemText(workItem);
  const metadata = parseWorkItemMetadata(workItem);
  const wiMode = String(workItem?.mode || metadata.mode || "build").toLowerCase();
  const intakeHints = getWorkItemIntakeHints(workItem, wiMode);
  // Final defense: re-verify the WI and intake metadata still permit a
  // task_mode "code" one-shot, no matter which origin proposed the route.
  const requestEligibility = evaluateOneshotRequestEligibility({
    text: requestedText,
    mode: wiMode,
    intakeHints,
  });
  const scopedContractEligibility = routing?.oneshot_source === "scoped_contract"
    ? evaluateScopedContractDirectEligibility({
      text: requestedText,
      mode: wiMode,
      intakeHints,
      candidateFiles: requestedCandidates,
    })
    : null;
  const gate = validateOneshotGate({
    candidateFiles: requestedCandidates,
    projectDir,
    redTeamPlan,
    requestText: requestedText,
    corroborationText: requestedText,
    requirePathCorroboration,
    requestEligibility: scopedContractEligibility?.ok ? scopedContractEligibility : requestEligibility,
  });
  if (!gate.ok) {
    // Risk-signal demotions (security/concurrency/ambiguity/broad scope) go
    // back to research; trivial-but-unsafe scope goes back to planning.
    const demotionTarget = gate.reclassify === "research" ? "research" : "plan";
    const demotionSuppressed = demoteOnGateFailure === false;
    logEvent({
      work_item_id: workItem.id,
      job_id: parentJob?.id || null,
      event_type: EVENT_TYPES.ONESHOT_DEMOTED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: demotionSuppressed
        ? `One-shot scope rejected without fallback: ${gate.reason}`
        : `One-shot demoted to ${demotionTarget === "research" ? "research" : "planning"}: ${gate.reason}`,
      event_json: {
        source,
        demotion_source: demotionSource,
        demotion_target: demotionSuppressed ? "none" : demotionTarget,
        demotion_suppressed: demotionSuppressed,
        reason: gate.reason,
        candidate_files: gate.candidate_files,
        gate_results: gate.gate_results,
        routing_reason: reason,
      },
    });
    if (demotionSuppressed) {
      refreshWorkItemStatus(workItem.id);
      return { kind: "rejected", job: null, routing, gate, demoted: false, rejected: true };
    }
    if (demotionTarget === "research") {
      const reclassified = classifyResearchTask({
        title: workItem?.title || "",
        description: workItem?.description || "",
        intakeHints,
        projectMap: metadata.research_project_map || getProjectMapForResearchRouting(projectDir),
        mode: wiMode,
        disallowOneshot: true,
      });
      const researchBudget = normalizeResearchBudget(reclassified?.budget, "normal");
      const researchJob = createJob({
        work_item_id: workItem.id,
        job_type: "research",
        title: `Research: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
        parent_job_id: parentJob?.id || null,
        priority: workItem.priority,
        ...roleExecutionForBudget("research", researchBudget),
        payload_json: JSON.stringify(researchPayload({
          ...redTeamPlanningPayload(redTeamPlan),
          oneshot_demoted: true,
          oneshot_demotion_reason: gate.reason,
        }, researchBudget)),
      });
      refreshWorkItemStatus(workItem.id);
      return { kind: "research", job: researchJob, routing, gate, demoted: true };
    }
    const planJob = createPlanAfterSkippedResearch(workItem, {
      routing: {
        ...routing,
        bucket: "no_research",
        reason: `one-shot demoted: ${gate.reason}`,
        candidate_files: gate.candidate_files,
      },
      budget: routing?.budget || "low",
      source,
      redTeamPlan,
      parentJob,
    });
    return { kind: "plan", job: planJob, routing, gate, demoted: true };
  }

  const [file] = gate.candidate_files;
  const operation = gate.gate_results?.[0]?.operation === "create" ? "create" : "modify";
  const syntheticRouting = {
    ...routing,
    reason,
    candidate_files: [file],
  };
  updateWorkItemResearchSkip(workItem.id, { skipped: true, reason });
  storeArtifact({
    work_item_id: workItem.id,
    job_id: null,
    artifact_type: "response",
    content_long: buildSyntheticResearchBrief(syntheticRouting),
  });

  const effectiveRequestedText = requestedText || workItem?.title || `WI#${workItem.id}`;
  const reasoningEffort = oneshotReasoningEffort(routing);
  const taskSpec = [
    effectiveRequestedText,
    "",
    "This task was machine-derived from the work item with no planner. The work item text above is the authoritative statement of intent; make the smallest change that fully satisfies it.",
  ].join("\n");
  const devJob = createJob({
    work_item_id: workItem.id,
    job_type: "dev",
    title: `One-shot: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
    parent_job_id: parentJob?.id || null,
    priority: workItem.priority,
    model_tier: getDefaultModelTierForRole("dev"),
    reasoning_effort: reasoningEffort,
    planner_risk_score: 1,
    payload_json: JSON.stringify({
      task_spec: taskSpec,
      success_criteria: [
        `The requested edit is complete: ${workItem.title || effectiveRequestedText}`,
        "The change is internally consistent; nothing the request implies was left un-updated.",
      ],
      files_to_modify: operation === "modify" ? [file] : [],
      files_to_create: operation === "create" ? [file] : [],
      files_to_delete: [],
      create_roots: [],
      task_mode: "code",
      dev_mode: "cleanup",
      risk: 1,
      oneshot: true,
      oneshot_origin: true,
      verification_contract: {
        version: 1,
        required_evidence: ["actual_scoped_file_contents", "scoped_committed_diff"],
        optional_evidence: ["registered_scoped_tests"],
        unsupported_optional_methods: "not_applicable",
      },
      _oneshot_reason: reason,
      _oneshot_source: oneshotSourceForPayload(routing, source),
      _assess_model_tier: "standard",
      _assess_reasoning_effort: reasoningEffort,
    }),
  });

  refreshWorkItemStatus(workItem.id);
  return { kind: "dev", job: devJob, routing: syntheticRouting, gate, demoted: false };
}

const WHOLE_TASK_ONESHOT_MAX_SEED_FILES = 10;

// Seed exclusions that only say a candidate did not resolve to a project
// file. Every other exclusion (a protected path, a high-risk or one-shot
// configuration surface) says the target itself is unsafe to seed.
const UNRESOLVED_SEED_EXCLUSIONS = new Set(["invalid_path", "path_outside_project", "not_git_tracked"]);

function riskExcludedTargets(excluded = []) {
  return excluded.filter((entry) => !UNRESOLVED_SEED_EXCLUSIONS.has(entry?.reason));
}

function wholeTaskSeedExclusion(projectDir, candidate) {
  if (validateScopedPath(candidate, "oneshot.candidate_file")) return "invalid_path";
  if (!isPathInsideProject(projectDir, candidate)) return "path_outside_project";
  if (protectedMutablePathReason(candidate) || isSensitiveEnvRepoPath(candidate)) return "protected_path";
  // High-risk and one-shot configuration surfaces (manifests, CI, infra) are
  // never seeded; the developer requests them through the file-request gate,
  // and a request that targets nothing else goes to the planner.
  const risk = oneshotTargetRisk(candidate);
  if (risk) return risk;
  return null;
}

// The starting write scope of a whole-task one-shot: every routing candidate
// (named files and suspected_files) that is tracked, or an explicitly
// requested new file; else the tracked files whose names the request text
// matches. The developer widens it through scope requests, never by guessing
// a wildcard.
function wholeTaskOneshotSeedScope({ projectDir = null, routing = null, requestText = "" } = {}) {
  const filesToModify = [];
  const filesToCreate = [];
  const excluded = [];
  if (!projectDir) return { files_to_modify: [], files_to_create: [], source: "none", excluded };
  const named = [...new Set((Array.isArray(routing?.candidate_files) ? routing.candidate_files : [])
    .map(normalizeCandidatePath).filter(Boolean))];
  let tracked = new Map();
  try {
    tracked = listTrackedFiles(projectDir, named);
  } catch {
    tracked = new Map();
  }
  for (const candidate of named) {
    const exclusion = wholeTaskSeedExclusion(projectDir, candidate);
    if (exclusion) {
      excluded.push({ path: candidate, reason: exclusion });
      continue;
    }
    const canonical = tracked.get(process.platform === "win32" ? candidate.toLowerCase() : candidate);
    if (canonical) filesToModify.push(canonical);
    else if (explicitAbsentOneshotCreate({ projectDir, candidate, requestText }).ok) filesToCreate.push(candidate);
    else excluded.push({ path: candidate, reason: "not_git_tracked" });
  }
  if (filesToModify.length > 0 || filesToCreate.length > 0) {
    return { files_to_modify: filesToModify, files_to_create: filesToCreate, source: "routing", excluded };
  }
  for (const entry of rankOneshotTrackedFileCandidates({ projectDir, requestText, maxCandidates: WHOLE_TASK_ONESHOT_MAX_SEED_FILES })) {
    const exclusion = wholeTaskSeedExclusion(projectDir, entry.file);
    if (exclusion) excluded.push({ path: entry.file, reason: exclusion });
    else filesToModify.push(entry.file);
  }
  return {
    files_to_modify: filesToModify,
    files_to_create: [],
    source: filesToModify.length > 0 ? "fuzzy" : "none",
    excluded,
  };
}

/**
 * The repository's declared test command, frozen for a whole-task one-shot:
 * the canonical check of a committed posse.verification.json (else the
 * package manifest's test script), admitted by the planner's runner policy.
 * A repository without either falls back to the discovered test runners that
 * policy admits. A registry that cannot run declares no fallback.
 */
export function wholeTaskOneshotTestCommand(projectDir, discoveredChecks = null) {
  if (!projectDir) return { test_command: null, source: null, snapshot: null };
  const validateCommand = (command) => validatePlannerTestCommandForRepository(command, projectDir);
  let plan = null;
  try {
    plan = resolveRepositoryVerificationPlan({ projectDir, validateCommand });
  } catch {
    plan = null;
  }
  const snapshot = plan?.source === "repository_config"
    ? plannedRepositoryVerificationSnapshot({ projectDir, validateCommand })
    : null;
  // A test command, never a static check the registry also declares.
  const canonical = canonicalVerificationCheck(plan, { testOnly: true });
  if (canonical) {
    return { test_command: canonical.command, source: plan.source, check_id: canonical.id, snapshot };
  }
  if (plan?.source === "repository_config") {
    return { test_command: null, source: plan.source, snapshot,
      reason: plan.reason || (canonicalVerificationCheck(plan) ? "no_runnable_test_check" : "no_runnable_check") };
  }
  // Routing carries the intake discovery; a routing built without a project
  // map carries none, so discover here.
  const discovered = Array.isArray(discoveredChecks) && discoveredChecks.length > 0
    ? discoveredChecks
    : discoverCheckCommands(projectDir);
  for (const candidate of discovered) {
    // Package scripts other than `test` are lint/typecheck gates, not tests.
    if (!candidate?.command || (candidate.script && candidate.script !== "test")) continue;
    const command = candidate.cwd ? `cd ${candidate.cwd} && ${candidate.command}` : candidate.command;
    let validation;
    try {
      validation = validateCommand(command);
    } catch {
      validation = null;
    }
    // `go vet` and `cargo check` are admitted static checks, not tests.
    if (validation?.ok && !validation.check_intent) return { test_command: command, source: "discovered", snapshot: null };
  }
  return { test_command: null, source: null, snapshot: null };
}

function wholeTaskOneshotTaskSpec(requestText, { scopePending = false } = {}) {
  return [
    requestText,
    "",
    "Nobody planned this task: the work item text above is the authoritative statement of intent, and you own the whole task (locate the code, implement, verify with the repository's tests).",
    "Add focused regression coverage where the changed behavior is observable, at one layer; do not duplicate cases across layers unless the task asks for it.",
    "Keep existing tests green.",
    scopePending
      ? "Your writable scope starts from the files Posse matched to the request when you start; request access to any other file the task needs."
      : "Your writable scope starts from the files Posse matched to the request; request access to any other file the task needs.",
  ].join("\n");
}

// Route a whole-task one-shot's work item to the planner, recording why.
function demoteWholeTaskOneshotToPlan(workItem, {
  routing = null,
  reason,
  source = null,
  parentJob = null,
  eventJobId = null,
  redTeamPlan = false,
  budget = "normal",
  demotionSource = "intake_gate",
  candidateFiles = [],
  excluded = null,
}) {
  logEvent({
    work_item_id: workItem.id,
    job_id: eventJobId ?? parentJob?.id ?? null,
    event_type: EVENT_TYPES.ONESHOT_DEMOTED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: `One-shot demoted to planning: ${reason}`,
    event_json: {
      source,
      demotion_source: demotionSource,
      demotion_target: "plan",
      demotion_suppressed: false,
      reason,
      oneshot_route: routing?.oneshot_route || ONESHOT_ROUTE_WHOLE_TASK,
      candidate_files: candidateFiles,
      ...(excluded ? { excluded_candidates: excluded } : {}),
      routing_reason: routing?.reason || null,
    },
  });
  return createPlanAfterSkippedResearch(workItem, {
    routing: { ...(routing || {}), bucket: "no_research", reason: `one-shot demoted: ${reason}` },
    budget,
    source,
    redTeamPlan,
    parentJob,
  });
}

/**
 * An explicit one-shot: one developer job owns the whole work item. No
 * planner, no single-file gate, and no file-scope question. The item goes to
 * the planner only on an operator planning control (plan approval, a
 * requested red-team plan), as every one-shot does, or when every file the
 * request targets is unsafe to seed (high_risk_targets_only).
 */
export function createWholeTaskOneshotDevJob(workItem, {
  routing,
  source = null,
  projectDir = null,
  parentJob = null,
  redTeamPlan = false,
  deepthinkBudget = "normal",
  deepthinkBudgetExplicit = false,
} = {}) {
  const reason = routing?.reason || "explicit one-shot";
  const planningControl = redTeamPlan
    ? "red_team_plan_requested"
    : (isPlanApprovalEnabled() ? "plan_approval_enabled" : null);
  if (planningControl) {
    const planJob = demoteWholeTaskOneshotToPlan(workItem, {
      routing: { ...routing, reason }, reason: planningControl, source, parentJob, redTeamPlan,
      budget: routing?.budget || "normal", candidateFiles: routing?.candidate_files || [],
    });
    return { kind: "plan", job: planJob, routing, demoted: true };
  }

  const requestedText = workItemText(workItem) || workItem?.title || `WI#${workItem.id}`;
  const seed = wholeTaskOneshotSeedScope({ projectDir, routing, requestText: requestedText });
  const scopePending = seed.files_to_modify.length === 0 && seed.files_to_create.length === 0;
  // Every target the request named or matched is a protected or high-risk
  // surface (a manifest, CI, infra): a developer would start with nothing it
  // may write, so the planner owns the item instead.
  const riskOnly = riskExcludedTargets(seed.excluded);
  if (scopePending && riskOnly.length > 0) {
    const planJob = demoteWholeTaskOneshotToPlan(workItem, {
      routing: { ...routing, reason }, reason: "high_risk_targets_only", source, parentJob,
      budget: routing?.budget || "normal", candidateFiles: routing?.candidate_files || [], excluded: seed.excluded,
    });
    return { kind: "plan", job: planJob, routing, demoted: true };
  }
  const tests = wholeTaskOneshotTestCommand(projectDir, routing?.candidate_check_commands);
  const metadata = parseWorkItemMetadata(workItem);
  const budgetExplicit = !!deepthinkBudgetExplicit || metadata.research_budget_explicit === true;
  const devBudget = budgetExplicit ? normalizeResearchBudget(deepthinkBudget, "normal") : "normal";
  const baseReasoningEffort = getDefaultReasoningEffortForRole("dev");
  const syntheticRouting = {
    ...routing,
    reason,
    candidate_files: [...seed.files_to_modify, ...seed.files_to_create],
  };
  updateWorkItemResearchSkip(workItem.id, { skipped: true, reason });
  storeArtifact({
    work_item_id: workItem.id,
    job_id: null,
    artifact_type: "response",
    content_long: buildSyntheticResearchBrief(syntheticRouting),
  });
  const devJob = createJob({
    work_item_id: workItem.id,
    job_type: "dev",
    title: `One-shot: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
    parent_job_id: parentJob?.id || null,
    priority: workItem.priority,
    model_tier: getDefaultModelTierForRole("dev"),
    reasoning_effort: budgetExplicit
      ? researchBudgetToReasoningEffort(devBudget, baseReasoningEffort)
      : baseReasoningEffort,
    payload_json: JSON.stringify({
      task_spec: wholeTaskOneshotTaskSpec(requestedText, { scopePending }),
      deepthink_budget: devBudget,
      deepthink: isResearchBudgetDeep(devBudget),
      success_criteria: [
        `The work item is complete as stated: ${workItem.title || requestedText}`,
        "Changed observable behavior has focused regression coverage, and existing tests stay green.",
      ],
      files_to_modify: seed.files_to_modify,
      files_to_create: seed.files_to_create,
      files_to_delete: [],
      create_roots: [],
      task_mode: "code",
      dev_mode: DEFAULT_DEV_MODE,
      write_tests: true,
      test_command: tests.test_command,
      ...(tests.snapshot ? { _repository_verification_plan_snapshot: tests.snapshot } : {}),
      ...(scopePending ? { _oneshot_scope_pending: true } : {}),
      oneshot: true,
      oneshot_origin: true,
      _oneshot_reason: reason,
      _oneshot_source: oneshotSourceForPayload(routing, source),
      _oneshot_route: ONESHOT_ROUTE_WHOLE_TASK,
    }),
  });
  logEvent({
    work_item_id: workItem.id,
    job_id: devJob.id,
    event_type: EVENT_TYPES.ONESHOT_WHOLE_TASK_ROUTED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: `Explicit one-shot: dev job #${devJob.id} owns the whole task (${scopePending ? "scope resolves at start" : `${seed.files_to_modify.length + seed.files_to_create.length} seed file(s)`}, test command ${tests.test_command ? "frozen" : "none declared"})`,
    event_json: {
      source,
      oneshot_route: ONESHOT_ROUTE_WHOLE_TASK,
      routing_reason: reason,
      overridden_signals: routing?.overridden_signals || [],
      seed_source: seed.source,
      files_to_modify: seed.files_to_modify,
      files_to_create: seed.files_to_create,
      excluded_candidates: seed.excluded,
      scope_pending: scopePending,
      test_command: tests.test_command,
      test_command_source: tests.source,
      ...(tests.check_id ? { test_check_id: tests.check_id } : {}),
      ...(tests.reason ? { test_command_reason: tests.reason } : {}),
    },
  });
  refreshWorkItemStatus(workItem.id);
  return { kind: "dev", job: devJob, routing: syntheticRouting, demoted: false };
}

/**
 * A whole-task one-shot that intake could match to no file starts under the
 * unknown-scope whole-repository lock. Before its developer is handed off,
 * the same ATLAS tree.scope and lexical discovery the explicit scope selector
 * uses names its starting files, persisted on the job. When discovery yields
 * no file the developer may write, the work item goes to the planner
 * (`demoted`, with the planner job's id) and the developer job must end
 * without running: it never edits without bounds.
 */
export async function resolvePendingWholeTaskOneshotScope(job, {
  workItem = null,
  projectDir = null,
  resolveCandidates = resolveOneshotScopeCandidates,
} = {}) {
  const payload = parseJobPayload(job);
  if (payload._oneshot_scope_pending !== true || !projectDir) return { resolved: false, payload };
  // A retried start after the demotion already happened creates no second plan.
  if (payload._oneshot_demoted_plan_job_id) {
    return { resolved: false, demoted: true, plan_job_id: payload._oneshot_demoted_plan_job_id,
      reason: payload._oneshot_demotion_reason || "no_scope_discovered", payload };
  }
  const taskText = workItemText(workItem) || String(payload.task_spec || "");
  let resolution;
  try {
    resolution = await resolveCandidates({
      projectDir,
      taskText,
      lexicalCandidates: rankOneshotTrackedFileCandidates({
        projectDir,
        requestText: taskText,
        maxCandidates: WHOLE_TASK_ONESHOT_MAX_SEED_FILES,
      }),
      maxCandidates: WHOLE_TASK_ONESHOT_MAX_SEED_FILES,
    });
  } catch (err) {
    resolution = { candidates: [], atlas_ok: false, atlas_error: String(err?.message || err).slice(0, 300) };
  }
  const discovered = [...new Set((Array.isArray(resolution?.candidates) ? resolution.candidates : [])
    .map((entry) => normalizeCandidatePath(entry?.file)).filter(Boolean))];
  const excluded = [];
  const files = discovered.filter((file) => {
    const exclusion = wholeTaskSeedExclusion(projectDir, file);
    if (exclusion) excluded.push({ path: file, reason: exclusion });
    return !exclusion;
  }).slice(0, WHOLE_TASK_ONESHOT_MAX_SEED_FILES);
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    event_type: EVENT_TYPES.ONESHOT_WHOLE_TASK_SCOPE_RESOLVED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: files.length > 0
      ? `Whole-task one-shot starts with ${files.length} discovered file(s)`
      : "Whole-task one-shot discovery matched no file",
    event_json: {
      files_to_modify: files,
      excluded_candidates: excluded,
      atlas_ok: resolution?.atlas_ok === true,
      atlas_error: resolution?.atlas_error || null,
    },
  });
  if (files.length === 0) {
    const reason = riskExcludedTargets(excluded).length > 0 ? "high_risk_targets_only" : "no_scope_discovered";
    const owner = workItem || getWorkItem(job.work_item_id);
    if (!owner) return { resolved: false, payload };
    const planJob = demoteWholeTaskOneshotToPlan(owner, {
      reason,
      source: payload._oneshot_source || null,
      parentJob: job.parent_job_id ? { id: job.parent_job_id } : null,
      eventJobId: job.id,
      budget: payload.deepthink_budget || "normal",
      demotionSource: "dev_start",
      candidateFiles: discovered,
      excluded,
    });
    const nextPayload = { ...payload, _oneshot_demoted_plan_job_id: planJob.id, _oneshot_demotion_reason: reason };
    const payloadJson = JSON.stringify(nextPayload);
    updateJobPayload(job.id, payloadJson);
    job.payload_json = payloadJson;
    return { resolved: false, demoted: true, plan_job_id: planJob.id, reason, payload: nextPayload };
  }
  const nextPayload = { ...payload, files_to_modify: files };
  delete nextPayload._oneshot_scope_pending;
  const payloadJson = JSON.stringify(nextPayload);
  updateJobPayload(job.id, payloadJson);
  job.payload_json = payloadJson;
  return { resolved: true, payload: nextPayload };
}

export function createOneshotScopeSelectionJob(workItem, {
  routing,
  source = null,
  projectDir = null,
  deepthinkBudget = "normal",
} = {}) {
  const taskText = workItemText(workItem);
  const lexicalCandidates = rankOneshotTrackedFileCandidates({
    projectDir,
    requestText: taskText,
    maxCandidates: 10,
  });
  const job = createJob({
    work_item_id: workItem.id,
    job_type: "human_input",
    title: `Choose one-shot file: ${(workItem.title || `WI#${workItem.id}`).slice(0, 52)}`,
    priority: workItem.priority,
    model_tier: "cheap",
    reasoning_effort: "low",
    payload_json: JSON.stringify({
      subtype: ONESHOT_SCOPE_SELECTION_SUBTYPE,
      questions: ["Posse is resolving the most likely file for this one-shot request."],
      context: "ATLAS candidate discovery will run before this question is displayed.",
      selector: buildOneshotScopeSelector([], { status: "pending" }),
      oneshot_scope: {
        version: 1,
        status: "pending",
        task_text: taskText,
        max_candidates: 10,
        lexical_candidates: lexicalCandidates,
        candidates: [],
        routing: routing || null,
        source,
        fallback_budget: normalizeResearchBudget(deepthinkBudget, routing?.budget || "low"),
      },
    }),
  });
  logEvent({
    work_item_id: workItem.id,
    job_id: job.id,
    event_type: EVENT_TYPES.ONESHOT_SCOPE_SELECTION_REQUESTED,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: `Explicit one-shot needs file selection; queued human scope gate #${job.id}`,
    event_json: JSON.stringify({
      routing_reason: routing?.reason || null,
      lexical_candidates: lexicalCandidates.map((entry) => entry.file),
      source,
    }),
  });
  refreshWorkItemStatus(workItem.id);
  return job;
}

export function createPreflightResearchJob(workItem, {
  deepthinkBudget = "normal",
  deepthinkBudgetExplicit = false,
  routing,
  source = null,
  redTeamPlan = false,
  projectDir = null,
} = {}) {
  const metadata = parseWorkItemMetadata(workItem);
  const fallbackBudget = normalizeResearchBudget(deepthinkBudget, "normal");
  const preflightObjective = routing?.bucket === "oneshot_candidate"
    ? "oneshot_scope"
    : routing?.bucket === "preplan"
      ? "pipeline_route"
      : null;
  // The preflight role handler reads `payload.routing`,
  // `payload.fallback_budget`, and `payload.project_map` directly
  // (lib/domains/worker/classes/roles/preflight.js). Keep them on the payload —
  // an earlier extraction flattened them into routing_reason/branches/
  // web_targets which nothing consumed, leaving the role to see undefined
  // for all three.
  return createJob({
    work_item_id: workItem.id,
    job_type: "preflight",
    title: `Preflight: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
    priority: workItem.priority,
    ...roleExecutionForBudget("preflight"),
    payload_json: JSON.stringify(researchPayload({
      project_map: metadata.research_project_map || getProjectMapForResearchRouting(projectDir),
      routing: routing || null,
      fallback_budget: fallbackBudget,
      fallback_budget_explicit: !!deepthinkBudgetExplicit,
      ...(preflightObjective ? { preflight_objective: preflightObjective } : {}),
      upstream_mode: workItem.mode || metadata.mode || null,
      upstream_source: source,
      ...redTeamPlanningPayload(redTeamPlan),
    }, fallbackBudget)),
  });
}

export function createInitialResearchOrPlanJob(workItem, { deepthinkBudget, deepthinkBudgetExplicit = false, source = null, routing = null, redTeamPlan = false, projectDir = null } = {}) {
  if (!routing) {
    throw new Error("createInitialResearchOrPlanJob requires a precomputed routing decision");
  }
  const effectiveRouting = routing;
  const metadata = parseWorkItemMetadata(workItem);
  const actualBudget = resolveResearchBudgetForRouting(deepthinkBudget, effectiveRouting.budget, {
    baseExplicit: !!deepthinkBudgetExplicit || metadata.research_budget_explicit === true,
  });
  const dispatchPolicy = readPlannerDispatchPolicy({ projectDir });
  // The planner role may be a provider pool, and the job's provider is picked
  // (and can fall back) within that pool at run time, so every member must
  // honor the MCP tool deadline.
  const plannerProviders = getProviderPoolForRole("planner");
  const unsupportedPlannerProviders = plannerProviders.filter((provider) => !providerHonorsMcpToolDeadline(provider));
  const dispatchProviderSupported = plannerProviders.length > 0 && unsupportedPlannerProviders.length === 0;
  if (dispatchPolicy.enabled && !dispatchProviderSupported) {
    // A blocking dispatch call can last the whole child budget. A provider
    // whose MCP client cannot be told to wait that long would abandon it, so
    // the planner keeps router intake instead of a dispatch it cannot use.
    logEvent({ work_item_id: workItem.id, event_type: EVENT_TYPES.PLANNER_DISPATCH_INACTIVE,
      actor_type: EVENT_ACTORS.SYSTEM, message: `Planner dispatch inactive: provider ${unsupportedPlannerProviders.join(",") || "unknown"} has no known MCP tool deadline` });
  }
  if (dispatchPolicy.enabled && dispatchProviderSupported && !["oneshot", "oneshot_candidate", "no_research", "web_only_answer"].includes(effectiveRouting.bucket)) {
    // This route replaces a research job plus a plan job, not the cheap
    // direct-plan route for trivial items. The planner runs on the configured
    // dispatch tier (strong by default) and its research children on the
    // cheaper child tier, which is the cost split planner-led intake is for.
    const intakeHints = getWorkItemIntakeHints(workItem);
    const dispatchSeedFiles = [...new Set([
      ...(effectiveRouting.candidate_files || []),
      ...(effectiveRouting.key_files || []),
      ...(intakeHints.suspected_files || []),
    ].map(normalizeCandidatePath).filter(Boolean))].slice(0, 12);
    const dispatchRouting = {
      ...effectiveRouting,
      intake_reason: effectiveRouting.reason || null,
      reason: "Planner decides whether research is needed",
      ...(dispatchSeedFiles.length ? { key_files: dispatchSeedFiles } : {}),
    };
    const job = createPlanAfterSkippedResearch(workItem, {
      routing: dispatchRouting,
      budget: actualBudget, source, redTeamPlan, plannerDispatch: true,
      modelTier: dispatchPolicy.plannerModelTier, reasoningEffort: dispatchPolicy.plannerReasoningEffort,
    });
    return { kind: "plan", job, routing: dispatchRouting };
  }
  const fanoutMode = effectiveRouting.bucket === "fanout_clear" ? getResearchFanoutMode() : "off";
  if (effectiveRouting.oneshot_route === ONESHOT_ROUTE_WHOLE_TASK) {
    const outcome = createWholeTaskOneshotDevJob(workItem, {
      routing: effectiveRouting,
      source,
      projectDir,
      redTeamPlan,
      deepthinkBudget: actualBudget,
      deepthinkBudgetExplicit,
    });
    return { ...outcome, routing: effectiveRouting };
  }
  if (effectiveRouting.bucket === "oneshot") {
    const outcome = createOneshotDevJob(workItem, {
      routing: effectiveRouting,
      source,
      projectDir,
      candidateFiles: effectiveRouting.candidate_files || [],
      redTeamPlan,
      demotionSource: "intake_gate",
    });
    return { ...outcome, routing: effectiveRouting };
  }
  if (effectiveRouting.bucket === "oneshot_candidate") {
    const fuzzyCandidate = resolveOneshotCandidateFromTrackedFiles({
      projectDir,
      requestText: workItemText(workItem),
      routing: effectiveRouting,
    });
    if (fuzzyCandidate) {
      const outcome = createOneshotDevJob(workItem, {
        routing: {
          ...effectiveRouting,
          bucket: "oneshot",
          reason: `deterministic tracked-file match: ${fuzzyCandidate.file}`,
          candidate_files: [fuzzyCandidate.file],
          oneshot_source: "fuzzy",
          fuzzy_match: {
            score: fuzzyCandidate.score,
            matched_tokens: fuzzyCandidate.matched_tokens,
          },
        },
        source,
        projectDir,
        candidateFiles: [fuzzyCandidate.file],
        redTeamPlan,
        demotionSource: "deterministic_scope",
      });
      return { ...outcome, routing: outcome.routing };
    }
    if (
      effectiveRouting.oneshot_source === "explicit"
      && (!Array.isArray(effectiveRouting.candidate_files) || effectiveRouting.candidate_files.length === 0)
      && projectDir
      && !redTeamPlan
      && !isPlanApprovalEnabled()
    ) {
      const job = createOneshotScopeSelectionJob(workItem, {
        routing: effectiveRouting,
        source,
        projectDir,
        deepthinkBudget: actualBudget,
      });
      return { kind: "human_input", job, routing: effectiveRouting };
    }
    const job = createPreflightResearchJob(workItem, {
      deepthinkBudget,
      deepthinkBudgetExplicit,
      routing: effectiveRouting,
      source,
      redTeamPlan,
      projectDir,
    });
    return { kind: "preflight", job, routing: effectiveRouting };
  }
  if (effectiveRouting.bucket === "no_research") {
    return {
      kind: "plan",
      job: createPlanAfterSkippedResearch(workItem, {
        routing: effectiveRouting,
        budget: actualBudget,
        source,
        redTeamPlan,
      }),
      routing: effectiveRouting,
    };
  }
  if (effectiveRouting.bucket === "ambiguous") {
    const job = createPreflightResearchJob(workItem, {
      deepthinkBudget,
      deepthinkBudgetExplicit,
      routing: effectiveRouting,
      source,
      redTeamPlan,
      projectDir,
    });
    return { kind: "preflight", job, routing: effectiveRouting };
  }
  if (effectiveRouting.bucket === "preplan") {
    const job = createPreflightResearchJob(workItem, {
      deepthinkBudget: actualBudget,
      deepthinkBudgetExplicit,
      routing: effectiveRouting,
      source,
      redTeamPlan,
      projectDir,
    });
    return { kind: "preflight", job, routing: effectiveRouting };
  }

  if (effectiveRouting.bucket === "web_only_answer") {
    const job = createJob({
      work_item_id: workItem.id,
      job_type: "research",
      title: `Research: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
      priority: workItem.priority,
      ...roleExecutionForBudget("research", actualBudget),
      payload_json: JSON.stringify(researchPayload({
        ...redTeamPlanningPayload(redTeamPlan),
        web_only_answer: true,
        web_scope_hints: (effectiveRouting.web_targets || [])
          .flatMap((branch) => Array.isArray(branch.scope_hints) ? branch.scope_hints : [])
          .slice(0, 12),
      }, actualBudget)),
    });
    return { kind: "research", job, routing: effectiveRouting };
  }

  if (effectiveRouting.bucket === "fanout_clear") {
    if (fanoutMode === "on") {
      const fanout = createResearchFanoutJobs({
        workItem,
        branches: effectiveRouting.branches,
        budget: actualBudget,
        source,
        reason: effectiveRouting.reason,
        mode: fanoutMode,
        actorType: "system",
        extraPayload: redTeamPlanningPayload(redTeamPlan),
      });
      if (fanout?.synthJob) {
        return { kind: "research_fanout", job: fanout.synthJob, routing: effectiveRouting, fanout };
      }
    }
  }

  const job = createJob({
    work_item_id: workItem.id,
    job_type: "research",
    title: `Research: ${(workItem.title || `WI#${workItem.id}`).slice(0, 60)}`,
    priority: workItem.priority,
    ...roleExecutionForBudget("research", actualBudget),
    payload_json: JSON.stringify(researchPayload({
      ...redTeamPlanningPayload(redTeamPlan),
    }, actualBudget)),
  });
  if (effectiveRouting.bucket === "fanout_clear") {
    if (fanoutMode === "shadow") {
      createResearchFanoutJobs({
        workItem,
        branches: effectiveRouting.branches,
        budget: actualBudget,
        source,
        reason: effectiveRouting.reason,
        mode: fanoutMode,
        soloJob: job,
        actorType: "system",
        extraPayload: redTeamPlanningPayload(redTeamPlan),
      });
    } else {
      logFanoutSkipped({
        workItem,
        job,
        routing: effectiveRouting,
        source,
        actualBudget,
      });
    }
  }
  return { kind: "research", job, routing: effectiveRouting };
}
