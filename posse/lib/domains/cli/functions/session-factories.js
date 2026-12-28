import { approvalPolicyForPayload } from "../../../catalog/approval-policies.js";
import { displayFileLocks } from "../../queue/functions/file-contention.js";
import { getSetting } from "../../settings/functions/repository-settings.js";
// CLI session factories: wire the ReviewSession and RunSession
// constructor dependencies. These are the glue layer between the
// orchestrator CLI's module-scoped state (PROJECT_DIR, argv flags,
// lazy-loaded modules) and the session classes that drive the
// interactive review/run loops.
//
// Each factory takes a `bootDeps` bundle from orchestrator-app.js so
// this module never reaches back into the CLI module. All of the lazy
// `load*Module()` callers, the argv flags, and the in-CLI helper
// references arrive as named parameters.

import path from "path";
import fs from "fs";
import { C } from "../../../shared/format/functions/colors.js";
import { EVENT_ACTORS } from "../../../catalog/event.js";
import { TERMINAL_WORK_ITEM_STATUSES } from "../../../catalog/work-item.js";
import {
  appendReviewRejectionDescription,
  canCompleteWorkItem,
  cancelWorkItemJobs,
  beginRunCohort,
  completeRunCohort,
  claimHumanGatePromptPresentation,
  cleanupRunningAgentCalls,
  createJob,
  createWorkItem,
  finalizeApprovedWorkItemMerge,
  findWriteLockConflict,
  forgetDiscardedWorkItemBranch,
  getArtifacts,
  getArtifactsByWorkItem,
  getEventsByWorkItem,
  getJob,
  getJobWriteScope,
  getWorkItem,
  listJobs,
  listJobsByWorkItem,
  listWorkItems,
  logEvent,
  markWorkItemMergeFailed,
  reconcileHumanGates,
  reconcileMergedWorkItemReviewStates,
  refreshWorkItemStatus,
  requeueForShutdown,
  requeueWaitingHumanInputJobs,
  resurfaceParkedHumanGates,
  requeueWorkItemAfterRejection,
  reviewRejectionReadiness,
  setMergeState,
  skipJob,
  storeArtifact,
  updateJobPayload,
  updateWorkItemStatus,
  extendRunCohort,
} from "../../queue/functions/index.js";
import { contextDir, wiScopeId, artifactsDir, ensureArtifactDirs } from "../../artifacts/functions/index.js";
import { getRecentToolInvocations, getToolInvocationCountsByJob } from "../../observability/functions/observations.js";
import { getIterativeState } from "../../planning/functions/state.js";
import { approvePlan, findPendingGate } from "../../planning/functions/plan-approval.js";
import {
  collectHandledSuggestionKeys,
  createApprovedSuggestionFollowUp,
  suggestionDecisionEventJson,
  suggestionDevJobDecision,
  suggestionReviewKey,
} from "../../planning/functions/suggestions.js";
import {
  buildReviewReportData as buildReviewReportDataFromModule,
  listReviewableWorkItemsForApproval as listReviewableWorkItemsForApprovalFromModule,
  saveReport as saveReportFromModule,
} from "./review-report.js";
import { jobsNeedGitWorktree } from "../../git/functions/policy.js";
import { inferWiMode } from "../../intake/functions/mode-inference.js";
import { tryHumanGateNameForPayload, scopeModeHumanInputAnswerForPayload, SCOPE_APPROVAL_MODES } from "../../../catalog/human-input.js";
import { researchBudgetMetadata, researchPayload } from "../../research/functions/payload.js";
import { roleExecutionForBudget } from "../../settings/functions/repository-settings.js";
import {
  checkRemotePromptBundleReadiness,
  checkRemotePromptCompilerReadiness,
} from "../../remote/functions/readiness.js";
import { drainPostMergeAtlasWarmJobs } from "./post-merge-closeout.js";
import { RunDisplayActions } from "../classes/RunDisplayActions.js";

export function prepareNonInteractiveHumanInputGates({ workItemIds = [], autoApprove = false, autoApprovePlan = false } = {}) {
  const scopedIds = new Set(
    (Array.isArray(workItemIds) ? workItemIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  const inScope = (workItemId) => scopedIds.size === 0 || scopedIds.has(Number(workItemId));
  const eligibleWorkItemIds = new Set();
  const approvedPlanGateIds = [];
  for (const item of listWorkItems()) {
    if (!inScope(item.id)) continue;
    if (TERMINAL_WORK_ITEM_STATUSES.includes(item.status)) continue;
    eligibleWorkItemIds.add(Number(item.id));
    const gate = findPendingGate(item.id);
    if (!gate) continue;
    let gatePayload = {};
    try { gatePayload = JSON.parse(gate.payload_json || "{}"); } catch { gatePayload = {}; }
    // Exact operational-command authorization is human-owned. Headless and
    // non-interactive policy may approve ordinary plans, but must leave these
    // gates parked until an operator reviews the command text.
    if (!tryHumanGateNameForPayload(gatePayload)) continue;
    if (approvalPolicyForPayload(gatePayload, { getSetting, autoApprove, autoApprovePlan }).answer !== "approve") continue;
    const approved = approvePlan(item.id, {
      actor: "non_interactive_policy",
      actorType: EVENT_ACTORS.SYSTEM,
    });
    if (approved.ok) approvedPlanGateIds.push(approved.gateJobId);
  }
  const requeued = requeueWaitingHumanInputJobs({
    filter: (job) => {
      if (!eligibleWorkItemIds.has(Number(job.work_item_id))) return false;
      let payload = {};
      try { payload = JSON.parse(job.payload_json || "{}"); } catch { return false; }
      if (!tryHumanGateNameForPayload(payload)) return false;
      const policy = approvalPolicyForPayload(payload, { getSetting, autoApprove, autoApprovePlan });
      return policy.answer != null || policy.policy === "fail_closed";
    },
    reason: "non-interactive automatic-resolution policy became available",
  });
  return { approvedPlanGateIds, requeued };
}

export function prepareScopeModeHumanInputGates({ workItemIds = [], scopeMode } = {}) {
  if (scopeMode !== SCOPE_APPROVAL_MODES.AUTO) return [];
  const scopedIds = new Set(workItemIds.map(Number));
  const eligibleIds = new Set(listWorkItems()
    .filter((item) => !TERMINAL_WORK_ITEM_STATUSES.includes(item.status)
      && (scopedIds.size === 0 || scopedIds.has(Number(item.id))))
    .map((item) => Number(item.id)));
  return requeueWaitingHumanInputJobs({
    filter: (job) => {
      if (!eligibleIds.has(Number(job.work_item_id))) return false;
      let payload;
      try { payload = JSON.parse(job.payload_json || "{}"); } catch { return false; }
      return scopeModeHumanInputAnswerForPayload(payload, scopeMode) != null;
    },
    reason: "scope-mode automatic approval became available",
  });
}

export async function createReviewSessionDeps(bootDeps) {
  const {
    projectDir,
    RUN_WORK_ITEM_IDS = [],
    NO_TUI,
    nonInteractive,
    ask,
    cmdDashboard,
    loadDisplayModule,
    getGitWorkflowHelpers,
    getTargetBranch,
    processIterativeWrapUp,
    isReviewableWorkItem,
  } = bootDeps;

  const [
    { Display },
    helpers,
    worktreeStatusMod,
  ] = await Promise.all([
    loadDisplayModule(),
    getGitWorkflowHelpers(),
    import("../../git/functions/worktree-status.js"),
  ]);
  return {
    autoMergeCompletedWorkItems: helpers.autoMergeCompletedWorkItems,
    listWorkItems,
    isReviewableWorkItem,
    NO_TUI,
    nonInteractive: !!nonInteractive,
    scopedWorkItemIds: RUN_WORK_ITEM_IDS,
    Display,
    cmdDashboard,
    C,
    listJobsByWorkItem,
    ask,
    canCompleteWorkItem,
    finalizeApprovedWorkItemMerge,
    updateWorkItemStatus,
    logEvent,
    gitMergeToTarget: helpers.gitMergeToTarget,
    gitMergeToTargetAsync: helpers.gitMergeToTargetAsync,
    PROJECT_DIR: projectDir,
    TARGET_BRANCH: null,
    getTargetBranch,
    appendReviewRejectionDescription,
    markWorkItemMergeFailed,
    createReviewMergeGateResolver: (display) => {
      const actions = new RunDisplayActions({
        display, projectDir, C, getJob, getWorkItem, refreshWorkItemStatus, logEvent,
      });
      return (jobs) => actions.resolveReviewMergeGate(jobs);
    },
    reviewRejectionReadiness,
    setMergeState,
    cleanupWiBranch: helpers.cleanupWiBranch,
    cleanupWiBranchAsync: helpers.cleanupWiBranchAsync,
    forgetDiscardedWorkItemBranch,
    requeueWorkItemAfterRejection,
    offerPush: helpers.offerPush,
    refreshPushOfferGate: helpers.refreshPushOfferGate,
    drainPostMergeAtlasWarmJobs: (options = {}) => drainPostMergeAtlasWarmJobs({
      projectDir,
      ...options,
    }),
    ensureCleanTargetBranch: helpers.ensureCleanTargetBranch,
    ensureCleanTargetBranchAsync: helpers.ensureCleanTargetBranchAsync,
    cleanupRunningAgentCalls,
    listJobs,
    notifyDirtyState: helpers.notifyDirtyState,
    sourceWorktreeDirtyState: helpers.sourceWorktreeDirtyState,
    processIterativeWrapUp,
    mergeIterativePassToTarget: helpers.mergeIterativePassToTarget,
    saveReportFromModule,
    listReviewableWorkItemsForApprovalFromModule,
    buildReviewReportDataFromModule,
    gitDiffStat: helpers.gitDiffStat,
    gitDiffStatAsync: helpers.gitDiffStatAsync,
    getJobWriteScope,
    findWriteLockConflict,
    getWorkItem,
    getIterativeState,
    collectHandledSuggestionKeys,
    getEventsByWorkItem,
    getArtifactsByWorkItem,
    suggestionReviewKey,
    getJob,
    suggestionDevJobDecision,
    suggestionDecisionEventJson,
    getArtifacts,
    createApprovedSuggestionFollowUp,
    path,
    contextDir,
    wiScopeId,
    fs,
    updateJobPayload,
    worktreeStatusFn: worktreeStatusMod.computeWorktreeStatus,
    worktreeStatusAsyncFn: worktreeStatusMod.computeWorktreeStatusAsync,
    commitInScopeChangesFn: worktreeStatusMod.commitInScopeChanges,
    commitInScopeChangesAsyncFn: worktreeStatusMod.commitInScopeChangesAsync,
    discardWorktreeFilesFn: worktreeStatusMod.discardWorktreeFiles,
    discardWorktreeFilesAsyncFn: worktreeStatusMod.discardWorktreeFilesAsync,
    stashTargetBranchChangesFn: worktreeStatusMod.stashTargetBranchChanges,
    stashTargetBranchChangesAsyncFn: worktreeStatusMod.stashTargetBranchChangesAsync,
  };
}

export async function createReviewSession(bootDeps) {
  const { loadReviewSessionModule } = bootDeps;
  const { ReviewSession } = await loadReviewSessionModule();
  return new ReviewSession(await createReviewSessionDeps(bootDeps));
}

export async function createRunSessionDeps(bootDeps) {
  const {
    projectDir,
    NO_TUI,
    AUTO_APPROVE,
    DRY_RUN,
    nonInteractive,
    scopeMode,
    RUN_WORK_ITEM_IDS = [],
    log,
    getResolvedImageProtocol,
    getConcurrency,
    getStallTimeout,
    getAutoMergeConfig,
    maybeAnnounceAutoMergeSetting,
    ensureRepoSetupConfirmed,
    ensureGitReady,
    classifyResearchForRouting,
    createInitialResearchOrPlanJob,
    shouldUseRedTeamPlanForWorkItem,
    processIterativeWrapUp,
    loadSchedulerModule,
    loadWorkerModule,
    loadDisplayModule,
    loadProviderModule,
    loadRunSessionModule,
    loadAtlasModule,
    getGitWorkflowHelpers,
    isReviewableWorkItem,
  } = bootDeps;

  const [
    { Scheduler },
    { Worker },
    { Display },
    { primeProviderUsageAuth, primeProviderUsageAuthAsync, primeProviderDispatchCapabilities, getProviderHealth, getConfiguredProviderUsageAsync },
    { RunSession },
    atlasModule,
    helpers,
  ] = await Promise.all([
    loadSchedulerModule(),
    loadWorkerModule(),
    loadDisplayModule(),
    loadProviderModule(),
    loadRunSessionModule(),
    loadAtlasModule(),
    getGitWorkflowHelpers(),
  ]);
  const reviewSession = await createReviewSession(bootDeps);
  return {
    RunSession,
    maybeAnnounceAutoMergeSetting,
    listJobs,
    jobsNeedGitWorktree,
    processIterativeWrapUp,
    mergeIterativePassToTarget: helpers.mergeIterativePassToTarget,
    reconcileCanonicalSquashMergeWorkItems: helpers.reconcileCanonicalSquashMergeWorkItems,
    listWorkItems,
    isReviewableWorkItem,
    cmdReview: () => reviewSession.cmdReview(),
    C,
    CONCURRENCY: getConcurrency(),
    getWorkItem,
    updateWorkItemStatus,
    ensureRepoSetupConfirmed,
    ensureGitReady,
    guardStartupDirtyTree: helpers.guardStartupDirtyTreeInWorker || helpers.guardStartupDirtyTreeAsync || helpers.guardStartupDirtyTree,
    checkStartupDirtyTree: helpers.checkStartupDirtyTreeAsync,
    NO_TUI,
    Scheduler,
    primeProviderUsageAuth,
    primeProviderUsageAuthAsync,
    primeProviderDispatchCapabilities,
    getProviderHealth,
    PROJECT_DIR: projectDir,
    checkRemotePromptBundleReadiness,
    checkRemotePromptCompilerReadiness,
    getConfiguredProviderUsageAsync,
    startupWorktreeCleanup: helpers.startupWorktreeCleanup,
    ensureAtlasCommitReindexHook: atlasModule.ensureAtlasCommitReindexHook,
    getAtlasIntegrationConfig: atlasModule.getAtlasIntegrationConfig,
    ensureAtlasRepoIndexedOnBoot: atlasModule.ensureAtlasRepoIndexedOnBoot,
    prewarmAtlasV2BootDeps: atlasModule.prewarmAtlasV2BootDeps,
    disableAtlasForRun: atlasModule.disableAtlasForRun,
    noteAtlasIndexFailureForRun: atlasModule.noteAtlasIndexFailureForRun,
    isAtlasRuntimeDisabled: atlasModule.isAtlasRuntimeDisabled,
    getAtlasRuntimeDisabledReason: atlasModule.getAtlasRuntimeDisabledReason,
    // Worker-backed variant: the readiness sqlite scans run off the main
    // thread; same args/result shape, just async (run-session awaits it, and
    // test stubs returning plain objects still work through the await).
    enqueueAtlasSelfRepair: atlasModule.enqueueAtlasSelfRepairInWorker,
    log,
    Display,
    STALL_TIMEOUT: getStallTimeout(),
    Worker,
    AUTO_APPROVE,
    DRY_RUN,
    nonInteractive,
    scopeMode,
    RUN_WORK_ITEM_IDS,
    requeueForShutdown,
    requeueWaitingHumanInputJobs,
    resurfaceParkedHumanGates,
    prepareNonInteractiveHumanInputGates,
    prepareScopeModeHumanInputGates,
    reconcileHumanGates,
    claimHumanGatePromptPresentation,
    reconcileMergedWorkItemReviewStates,
    refreshWorkItemStatus,
    inferWiMode,
    researchBudgetMetadata,
    createWorkItem,
    createInitialResearchOrPlanJob,
    shouldUseRedTeamPlanForWorkItem,
    classifyResearchForRouting,
    ensureArtifactDirs,
    wiScopeId,
    artifactsDir,
    getResolvedImageProtocol,
    createJob,
    getJob,
    storeArtifact,
    logEvent,
    cancelWorkItemJobs,
    cleanupWiBranch: helpers.cleanupWiBranch,
    cleanupWiBranchAsync: helpers.cleanupWiBranchAsync,
    skipJob,
    runLiveReview: (display, options) => reviewSession.runLiveReview(display, options),
    listJobsByWorkItem,
    getArtifacts,
    getToolInvocationCountsByJob,
    getRecentToolInvocations,
    listActiveFileLocks: displayFileLocks,
    collectDirtyState: helpers.collectDirtyState || helpers._collectDirtyState,
    collectDirtyStateAsync: helpers.collectDirtyStateAsync,
    roleExecutionForBudget,
    researchPayload,
    autoMergeCompletedWorkItems: helpers.autoMergeCompletedWorkItems,
    hasAutoMergeableCompletedWorkItems: helpers.hasAutoMergeableCompletedWorkItems,
    autoMergePendingReviewBlockers: getAutoMergeConfig().enabled,
    describePendingReviewLockBlockers: () => reviewSession.describePendingReviewLockBlockers(),
    wrapUpTui: (display, options) => reviewSession.wrapUpTui(display, options),
    wrapUp: () => reviewSession.wrapUp(),
    setRunWorkItemIds: (ids) => reviewSession.setRunWorkItemIds(ids),
    beginRunCohort,
    extendRunCohort,
    completeRunCohort,
    offerPush: helpers.offerPush,
    refreshPushOfferGate: helpers.refreshPushOfferGate,
  };
}
