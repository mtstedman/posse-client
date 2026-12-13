import path from "node:path";
import { attachWorktreeAtlas } from "../functions/helpers/worktree-atlas-join.js";
import { emitDiagnostic } from "../../../shared/telemetry/functions/diagnostic-logging.js";
// lib/domains/worker/classes/Worker.js — Job execution engine
//
// Dispatches jobs by type, manages attempts, model escalation on retry,
// exponential backoff, artifact storage. Dev/fix jobs go through assessor
// after execution.

import fs from "fs";
import { performance } from "node:perf_hooks";
import "../../../shared/scope/functions/path.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { jobQueuedLocalImageRender } from "../../providers/functions/posse-local/image-render-queue.js";

import { getJob, setAttemptSession, updateJobStatus, setJobResult, setJobError, setJobContext, logEvent, releaseLease, releaseLeaseWithoutAttemptPenalty, renewLease, refreshWorkItemStatus, updateJobPayload, updateJobProvider, getDependents, getDependencies, sessionLeaseTtlSec } from "../../queue/functions/index.js";

import { getProvider, getAvailableProviders, getProviderRateLimitState, isProviderReady, selectProviderName } from "../../providers/functions/provider.js";
import { workerRoleForJobType } from "../../providers/functions/roles.js";
import { Job } from "../../queue/classes/job/Job.js";
import "../../assessment/classes/AssessmentSession.js";
import "./roles/assessor.js";
import { PlanSession } from "../../planning/classes/PlanSession.js";
import { TrackedProviderClient } from "./TrackedProviderClient.js";
import { Agent } from "./Agent.js";
import { RoleRegistry } from "./RoleRegistry.js";
import { AgentDispatcher } from "../../../shared/permissions/classes/AgentDispatcher.js";
import { McpServerConfig } from "../../../shared/tools/classes/McpServerConfig.js";
import { JobLease, isTransientLeaseRenewalError, readMaxTransientLeaseRenewErrors } from "./JobLease.js";
import { WorkerExecutionCoordinator } from "./execution/WorkerExecutionCoordinator.js";
import { PartialWorkCoordinator } from "./execution/PartialWorkCoordinator.js";
import { runHumanInputHandler } from "../functions/helpers/human-input.js";
import { ROLE_CLASSES_BY_JOB_TYPE } from "./role-classes.js";
import { _parseFunctions } from "../../handoff/functions/index.js";
import "../../artifacts/functions/index.js";
import { C } from "../../../shared/format/functions/colors.js";
import "../../ui/functions/display/helpers/brand.js";
import { extractJson } from "../../../shared/format/functions/json.js";
import "../../git/functions/hooks.js";
import { log, jobLog } from "../../../shared/telemetry/functions/logging/logger.js";
import { getRuntimeRoot } from "../../runtime/functions/paths.js";
import "../../runtime/functions/protected-paths.js";
import { yieldNow } from "../../runtime/functions/yield.js";
import { recordObservation } from "../../observability/functions/observations.js";
import { checkAtlasMainFreshnessGate, reindexAtlasAfterCommit, getAtlasIntegrationConfig } from "../../integrations/functions/atlas.js";
import "../../integrations/functions/atlas-embedded.js";
import "../../integrations/functions/atlas-auto-feedback.js";
import "../../intake/functions/hints.js";
import "../functions/helpers/assessment-shared.js";
import "../functions/helpers/insights.js";
import "../functions/helpers/block-reason.js";
import { isLongProviderPause } from "../functions/helpers/provider-quota-pause.js";
import { repairWebAssetCreateScope as repairWebAssetCreateScopeFromModule } from "../../git/functions/commit-scope.js";
import { gcWorktreesAsync as gcWorktreesAsyncFromModule, preserveDirtyWorktreeSnapshot as preserveDirtyWorktreeSnapshotFromModule, worktreeRoot as worktreeRootFromModule } from "../../git/functions/worktree.js";
import { snapshotAndResetSharedWorktree as snapshotAndResetSharedWorktreeFromModule, snapshotAndResetSharedWorktreeAsync as snapshotAndResetSharedWorktreeAsyncFromModule } from "../functions/helpers/shared-worktree-reset.js";
import { gitExecAsync, gitStash } from "../../git/functions/utils.js";
import { applyStallStash as applyStallStashFromModule, applyStallStashAsync as applyStallStashAsyncFromModule, detectDrift as detectDriftFromModule } from "../functions/helpers/stall-resume.js";
import { retryOrFail as retryOrFailFromModule } from "../functions/helpers/dead-letter.js";
import { isTransientCommitInfraFailure } from "../functions/helpers/commit-infra.js";
export { isTransientCommitInfraFailure };
import { cleanupWorktreeIfDoneAsync as cleanupWorktreeIfDoneAsyncFromModule, primeCreatableFiles as primeCreatableFilesFromModule, readActiveWorktreeSentinel as readActiveWorktreeSentinelFromModule } from "../functions/helpers/worktree-lifecycle.js";
import { isSentinelProcessAlive } from "../functions/helpers/worktree-sentinel.js";
import { gateWaitingLanePlannerReadiness as gateWaitingLanePlannerReadinessFromModule } from "../functions/helpers/waiting-lane-planner-readiness.js";
import { extractResearcherQuestions as extractResearcherQuestionsFromModule, spawnFileRequestFollowUp as spawnFileRequestFollowUpFromModule, spawnPlanAfterResearch as spawnPlanAfterResearchFromModule, spawnResearchAfterPreflight as spawnResearchAfterPreflightFromModule } from "../functions/helpers/pipeline-continuation.js";
import { handleDeterministicInterruption as handleDeterministicInterruptionFromModule } from "../functions/helpers/attempt-errors.js";
import "../functions/helpers/assessment-pipeline.js";
import "../../planning/functions/plan-compiler.js";
import { ASSESSABLE_JOB_TYPES, FAILED_JOB_STATUSES, TERMINAL_JOB_STATUSES } from "../../../catalog/job.js";
import { effectiveArtifactTaskMode as effectiveArtifactTaskModeFromModule, requiresGitNoopCheck as requiresGitNoopCheckFromModule, resolveExecutionProviderFromSettings as resolveExecutionProviderFromModule, resolveImageExecutionProvider as resolveImageExecutionProviderFromModule, resolvePrimaryExecutionModelName as resolvePrimaryExecutionModelNameFromModule, sanitizeExecutionHintsForRole as sanitizeExecutionHintsForRoleFromModule } from "../../providers/functions/execution-routing.js";
import { buildDeterministicDelegations as buildDeterministicDelegationsFromModule, delegationRoleForJobType as delegationRoleForJobTypeFromModule, selectFallbackProvider as selectFallbackProviderFromModule } from "../../providers/functions/delegation-routing.js";
import "../../queue/functions/sibling-locks.js";
import { artifactOutputClaimsReusableComplete as artifactOutputClaimsReusableCompleteFromModule, filterNewOrChangedManifestFiles as filterNewOrChangedManifestFilesFromModule, materializeFallbackArtifactOutput as materializeFallbackArtifactOutputFromModule } from "../functions/helpers/artifact-output.js";
import "../functions/helpers/diagnostics.js";
import "../functions/helpers/no-write-retry.js";
import "../functions/helpers/partial-work.js";
import "../../planning/functions/plan-routing.js";
import { inferDeletionTargets as inferDeletionTargetsFromModule, isFilePlacementNoopSatisfied as isFilePlacementNoopSatisfiedFromModule } from "../functions/helpers/mutation-guards.js";
import { isDeepthinkTask as isDeepthinkTaskFromModule, shortJobTitle as shortJobTitleFromModule } from "../../../shared/policies/functions/role-utils.js";
import { buildDeadLetterRetryPayload as _buildDeadLetterRetryPayload, extractHumanAnswerText as _extractHumanAnswerText, extractHumanAnswers as _extractHumanAnswers, incomingDependenciesForRecoveryRetry as _incomingDependenciesForRecoveryRetry } from "../functions/execution/human-review.js";
import "../functions/execution/human-input-job.js";
import "../functions/execution/promote-job.js";
import { atlasRuntimeDisabledReasonForRepo, resolveAtlasRepoRoot } from "../functions/execution/atlas-warm-job.js";
import { emitDevCommitted as emitAtlasV2DevCommitted, getAtlasWarmJobCompletion, isAtlasV2EmissionEnabled } from "../../atlas/classes/v2/PipelineHooks.js";
import { logAttemptSkippedStaleLease as _logAttemptSkippedStaleLease } from "../functions/execution/attempt-logging.js";
import { assessmentRetryFallbackReads as _assessmentRetryFallbackReads, buildPriorAssessmentFindings as _buildPriorAssessmentFindings, isAssessorParseRetryBudgetExceeded as _isAssessorParseRetryBudgetExceeded, shouldFastPassArtifactAssessment, shouldOverrideArtifactMissingFail } from "../functions/execution/assessment-policy.js";
import { artifactTaskSlug as _artifactTaskSlug, buildIntermediateReportTask as _buildIntermediateReportTask, isBogusResearchPlaceholderPayload as _isBogusResearchPlaceholderPayload, isProviderError as _isProviderError, latestArtifactText as _latestArtifactText, loadNudges as _loadNudges, normalizePlannerScore as _normalizePlannerScore, resolveCallCostEstimate as _resolveCallCostEstimate } from "../functions/execution/job-helpers.js";
import "../functions/execution/display-sync.js";
import { logBadInputFailure as _logBadInputFailure } from "../functions/execution/bad-input.js";
import { validateDeclaredOutputContract, filterFileRequestsToOutOfScope } from "../functions/execution/declared-output-contract.js";
import { worktreeLockTimeoutInfo } from "../functions/execution/commit-diagnostics.js";
import { JOB_SCRATCH_GC_INTERVAL_MS, cleanupOldJobScratchDirs, cleanupOldJobScratchDirsAsync, jobScratchDirForJob, jobScratchRootForProject, readIntegerSetting, writeJobScratchSentinel } from "../functions/execution/job-scratch.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";

export {
  cleanupOldJobScratchDirs,
  cleanupOldJobScratchDirsAsync,
  filterFileRequestsToOutOfScope,
  jobScratchDirForJob,
  jobScratchRootForProject,
  shouldFastPassArtifactAssessment,
  shouldOverrideArtifactMissingFail,
  validateDeclaredOutputContract,
  writeJobScratchSentinel,
};

// --- Constants --------------------------------------------------------------

import { NON_PROVIDER_JOB_TYPES as NON_PROVIDER_TYPES } from "../../../catalog/job.js";

export function __testDelegationRoleForJobType(jobType) {
  return delegationRoleForJobTypeFromModule(jobType);
}

export function __testBuildDeterministicDelegations(pendingJobs, opts) {
  return buildDeterministicDelegationsFromModule(pendingJobs, opts);
}

export function __testEffectiveArtifactTaskMode(job, payload) {
  return effectiveArtifactTaskModeFromModule(job, payload);
}
export function __testShouldFastPassArtifactAssessment(args) {
  return shouldFastPassArtifactAssessment(args);
}
export function __testRepairWebAssetCreateScope(task) {
  return repairWebAssetCreateScopeFromModule(task);
}
export function __testMaterializeFallbackArtifactOutput(args) {
  return materializeFallbackArtifactOutputFromModule(args);
}

export function __testSelectFallbackProvider(allProviders, providerName, needsImageGeneration = false) {
  return selectFallbackProviderFromModule(allProviders, providerName, needsImageGeneration);
}

export function __testAssessorParseRetryBudget(jobId) {
  return _isAssessorParseRetryBudgetExceeded(jobId);
}

export function __testAssessmentRetryFallbackReads(modelTier, retryCount) {
  return _assessmentRetryFallbackReads(modelTier, retryCount);
}

// --- Git Helpers ------------------------------------------------------------



/**
 * Stage and commit changes in the worktree.
 *
 * Three-part file scope contract:
 *   modifyFiles  — exact existing files the bot may edit
 *   createFiles  — exact new files the bot may create
 *   deleteFiles  — exact existing files the system may delete
 *   createRoots  — directories where any file may be created or edited
 *                  (for dynamic intake: archives, generated assets, etc.)
 *
 * Staging rules:
 *   - Stage exact modifyFiles (tracked edits)
 *   - Stage exact createFiles (new files)
 *   - For untracked files: allow if exact match in createFiles, or inside createRoots
 *   - For dirty tracked files: allow if in modifyFiles, or inside createRoots
 *   - Everything else: revert and log as out-of-scope
 *   - Root "." is never a valid createRoot
 *   - If no scope is provided at all, fall back to `git add -A`
 *
 * @param {string} message - Commit message
 * @param {string} cwd - Worktree path
 * @param {object} [scope] - File scope contract
 * @param {string[]} [scope.modifyFiles] - Existing files the bot may edit
 * @param {string[]} [scope.createFiles] - Exact new files the bot may create
 * @param {string[]} [scope.deleteFiles] - Exact existing files the system may delete
 * @param {string[]} [scope.createRoots] - Directories where any file may be created/edited
 * @returns {{ hash: string, reverted: string[] }} - Commit hash and any reverted files
 */


// --- Worktree Helpers -------------------------------------------------------

export function worktreeRoot(projectDir) {
  return worktreeRootFromModule(projectDir);
}

export function gcWorktreesAsync(projectDir, onMsg = () => {}, opts = {}) {
  return gcWorktreesAsyncFromModule(projectDir, onMsg, opts);
}

// --- Worker Class -----------------------------------------------------------

const PROVIDER_CIRCUIT_TTL_MS = 5 * 60 * 1000;
const ATLAS_FRESHNESS_GATED_JOB_TYPES = new Set(["plan", "dev", "fix", "assess"]);
const ATLAS_FRESHNESS_GATE_MAX_DEFERRALS = 3;
const ATLAS_FRESHNESS_GATE_DEFAULT_DELAY_MS = 2500;

function atlasRequiredByAbHarness(env = process.env) {
  const required = /^(1|true|yes|on)$/i.test(String(env?.POSSE_AB_REQUIRE_ATLAS || "").trim());
  const harness = String(env?.POSSE_AB_HARNESS || "").trim();
  return required && !!harness;
}

function atlasFreshnessDeferralCount(payload = {}) {
  const value = Number(payload?._atlas_freshness_deferrals || 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function withAtlasFreshnessDeferral(payload = {}, nextCount = 0) {
  return {
    ...(payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}),
    _atlas_freshness_deferrals: Math.max(0, Math.floor(Number(nextCount) || 0)),
  };
}

// A main warm running under a live lease is making progress, and everything
// this job would do next (worktree join, ledger fork) queues behind that same
// warm. Waiting for it here is bounded by the warm's own lease and costs no
// worker setup; a warm that is only queued, or whose lease lapsed, is not.
function atlasMainWarmInProgress(pendingWarmJobs = []) {
  const now = Date.now();
  return pendingWarmJobs.some((warmJob) => (warmJob?.status === "leased" || warmJob?.status === "running")
    && Date.parse(String(warmJob?.lease_expires_at || "")) > now);
}

function atlasFreshnessGateDelayMs(config = {}) {
  const configured = Number(config?.viewWaitMs);
  const fallback = Number.isFinite(configured) && configured > 0
    ? configured
    : ATLAS_FRESHNESS_GATE_DEFAULT_DELAY_MS;
  return Math.max(1000, Math.min(5000, Math.floor(fallback)));
}

export class Worker {
  constructor(opts = {}) {
    this.nonInteractive = opts.nonInteractive || false;
    this.autoApprove = opts.autoApprove || this.nonInteractive;
    this.scopeMode = opts.scopeMode;
    this.projectDir = opts.projectDir || process.cwd();
    this.display = opts.display || null;
    this.silent = opts.silent || false;
    this.dryRun = opts.dryRun || false;
    this.onProviderUnavailable = opts.onProviderUnavailable || null;
    this.stallTimeout = opts.stallTimeout || null;
    this.leaseSec = opts.leaseSec || 900;
    this.renewLease = opts.renewLease || renewLease;
    this.createJobLease = typeof opts.createJobLease === "function"
      ? opts.createJobLease
      : (leaseOptions) => new JobLease(leaseOptions);
    this.providerCircuitTtlMs = Number.isFinite(Number(opts.providerCircuitTtlMs))
      ? Math.max(1000, Number(opts.providerCircuitTtlMs))
      : null;
    this._releaseLeaseWithoutAttemptPenalty = opts.releaseLeaseWithoutAttemptPenalty || releaseLeaseWithoutAttemptPenalty;
    this.shuttingDown = false;
    this._abortControllers = new Map();
    this._activeExecutions = new Set();
    this._killReasons = new Map(); // jobId -> reason string (e.g. "runtime_exceeded")
    this._activeWorktrees = new Map(); // jobId -> { wtPath, workItemId, branchName, sentinelPath }
    this._lastAtlasReindexKickAtByRepo = new Map(); // repo/worktree path -> ms
    this._lastScratchGcAt = 0;
    this._providerCircuitOpen = new Map(); // provider -> { openedAt, trippedAt, ttlMs, reason }
    this._pendingSessionRecycles = new Map(); // jobId -> leased/fresh provider session result awaiting durable success
    this._pendingSessionRecycleRenewals = new Map(); // jobId -> session lease renewal timer
    this._terminalCleanupByWorkItem = new Map(); // workItemId -> in-flight cleanup promise
    this.agentDispatcher = opts.agentDispatcher || new AgentDispatcher({
      gateFactory: async ({ key, role, providerName, ...roleContract }) => {
        return await McpServerConfig.mintAgentGate(role, {
          ...roleContract,
          key,
          agentId: key,
          providerName,
          agentRuntimeCwd: this.projectDir,
        });
      },
      agentFactory: (agentOptions) => new Agent(agentOptions),
      providerListResolver: (role) => getAvailableProviders(role),
      providerSelector: (role) => selectProviderName(role),
      providerFactory: (role, providerName) => getProvider(role, providerName),
    });
    this.providerClient = opts.providerClient || new TrackedProviderClient({
      worker: this,
      isProviderError: _isProviderError,
      isProviderCircuitOpen: this._isProviderCircuitOpen.bind(this),
      resolveCallCostEstimate: _resolveCallCostEstimate,
    });
    this.roleRegistry = new RoleRegistry({
      providerClient: this.providerClient,
      context: this,
      deps: {
        loadNudges: _loadNudges,
        logBadInputFailure: _logBadInputFailure,
        ...(opts.roleDeps || {}),
      },
    });
    for (const [jobType, RoleClass] of Object.entries(ROLE_CLASSES_BY_JOB_TYPE)) {
      this.roleRegistry.register(jobType, RoleClass);
    }
    this.jobDeps = {
      getJob,
      getDependencies,
      updateJobStatus,
      setJobResult,
      setJobError,
      setJobContext,
      updateJobProvider,
      logEvent,
      ...(opts.jobDeps || {}),
    };
    this.partialWorkCoordinator = opts.partialWorkCoordinator || new PartialWorkCoordinator(this);
    this.executionCoordinator = opts.executionCoordinator || new WorkerExecutionCoordinator(this);
  }

  _providerCircuitTtlMs() {
    return this.providerCircuitTtlMs ?? readIntegerSetting(
      SETTING_KEYS.WORKER_PROVIDER_CIRCUIT_TTL_MS,
      PROVIDER_CIRCUIT_TTL_MS,
      { min: 1000 },
    );
  }

  _wrapJob(job) {
    const roleHandler = NON_PROVIDER_TYPES.has(job?.job_type)
      ? null
      : this.roleRegistry.get(job.job_type);
    return new Job({ row: job, roleHandler, deps: this.jobDeps });
  }

  _createJobLease(job, leaseToken, abortController) {
    return this.createJobLease({
      worker: this,
      job,
      leaseToken,
      leaseSec: this.leaseSec,
      abortController,
      renewLeaseFn: this.renewLease,
    });
  }

  async _setJobRowStatus(jobRow, status, opts = undefined) {
    if (!jobRow) return;
    return await new Job({ row: jobRow, deps: this.jobDeps }).setStatus(status, opts);
  }

  _logFinalizerFailure(job, kind, err) {
    const message = `${kind} finalizer failed for job #${job?.id ?? "unknown"}: ${err?.message || String(err || "unknown error")}`;
    if (job?.id != null) {
      this.emit(job.id, `${C.yellow}[cleanup] ${message}${C.reset}`);
    }
    try {
      logEvent({
        work_item_id: job?.work_item_id || null,
        job_id: job?.id || null,
        event_type: EVENT_TYPES.WORKER_FINALIZER_FAILED,
        actor_type: EVENT_ACTORS.WORKER,
        message,
      });
    } catch (logErr) {
      log.warn("worker", "Failed to record finalizer failure event", {
        jobId: job?.id ?? null,
        wiId: job?.work_item_id ?? null,
        kind,
        error: message,
        eventLogError: logErr?.message || String(logErr || "unknown error"),
      });
    }
  }

  _maybeCleanupOldJobScratchDirs() {
    const nowMs = Date.now();
    if (nowMs - this._lastScratchGcAt < JOB_SCRATCH_GC_INTERVAL_MS) return;
    this._lastScratchGcAt = nowMs;
    cleanupOldJobScratchDirsAsync({
      projectDir: this.projectDir,
      runtimeRoot: getRuntimeRoot(this.projectDir, this.projectDir),
      activeJobIds: this._abortControllers.keys(),
      nowMs,
    }).then((result) => {
      if (result.removed > 0 || result.failed > 0) {
        try {
          logEvent({
            event_type: EVENT_TYPES.WORKER_SCRATCH_GC,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Removed ${result.removed} old job scratch dir(s); ${result.failed} cleanup failure(s)`,
          });
        } catch {
          // Best-effort housekeeping telemetry.
        }
      }
    }).catch((err) => {
      this._logFinalizerFailure(null, "scratch_gc", err);
    });
  }

  _isProviderCircuitOpen(providerName) {
    if (!providerName) return false;
    const entry = this._providerCircuitOpen.get(providerName);
    if (!entry) return false;
    const trippedAt = Number(entry.trippedAt) || Date.parse(entry.openedAt || "") || 0;
    const ttlMs = Number(entry.ttlMs) || this._providerCircuitTtlMs();
    if (trippedAt > 0 && Date.now() - trippedAt > ttlMs) {
      this._providerCircuitOpen.delete(providerName);
      return false;
    }
    return true;
  }

  _openProviderCircuit(providerName, reason = "provider circuit open") {
    if (!providerName) return;
    this._providerCircuitOpen.set(providerName, {
      openedAt: new Date().toISOString(),
      trippedAt: Date.now(),
      ttlMs: this._providerCircuitTtlMs(),
      reason,
    });
  }

  _selectHealthyProviderFromPool(pool = [], currentProvider = null) {
    if (!Array.isArray(pool) || pool.length === 0) return null;
    for (const candidate of pool) {
      if (!candidate || candidate === currentProvider) continue;
      if (this._isProviderCircuitOpen(candidate)) continue;
      // A provider paused for a quota or rate limit is not a healthy reroute.
      try {
        if (getProviderRateLimitState(candidate)?.blocked) continue;
      } catch {
        // Providers without pause state stay eligible.
      }
      if (!isProviderReady(candidate).ready) continue;
      return candidate;
    }
    return null;
  }

  // The pool provider (other than the current one) that is healthy apart
  // from a quota or rate-limit pause, choosing the soonest to resume. Pauses
  // longer than a quota wait (a weekly limit) do not qualify.
  // @returns {{ provider: string, retryInSec: number } | null}
  _selectPausedProviderFromPool(pool = [], currentProvider = null) {
    if (!Array.isArray(pool) || pool.length === 0) return null;
    let soonest = null;
    for (const candidate of pool) {
      if (!candidate || candidate === currentProvider) continue;
      if (this._isProviderCircuitOpen(candidate)) continue;
      let retryInSec;
      try {
        const state = getProviderRateLimitState(candidate);
        if (!state?.blocked) continue;
        retryInSec = Math.max(0, Number(state.retryInSec) || 0);
      } catch {
        continue;
      }
      if (isLongProviderPause(retryInSec)) continue;
      if (!isProviderReady(candidate).ready) continue;
      if (!soonest || retryInSec < soonest.retryInSec) soonest = { provider: candidate, retryInSec };
    }
    return soonest;
  }

  _registerSessionRecycleResult(result = {}) {
    if (result.jobId == null || !result.newHandle) return;
    this._pendingSessionRecycles.set(Number(result.jobId), result);
  }

  _startSessionRecycleLeaseRenewal(meta = {}) {
    const jobId = Number(meta.jobId);
    const session = meta.decision?.session || null;
    if (!Number.isFinite(jobId) || !session?.id || !session?.leaseToken || !meta.manager?.renewSession) return null;
    this._stopSessionRecycleLeaseRenewal(jobId);

    const leaseSec = sessionLeaseTtlSec();
    const renewMs = JobLease.renewalIntervalMs(leaseSec);
    // Same transient-error budget as JobLease: a busy/locked database must
    // not abort a healthy job on the first SQLITE_BUSY.
    const maxTransientErrors = Math.max(0, Math.floor(Number(readMaxTransientLeaseRenewErrors()) || 0));
    const transientRetryMs = Math.max(500, Math.min(5000, Math.floor(renewMs / 4)));
    const entry = {
      timer: null,
      stopped: false,
      transientErrors: 0,
      stop: () => {
        entry.stopped = true;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
      },
      renewNow: () => {
        if (entry.stopped) return "stopped";
        try {
          const renewed = meta.manager.renewSession(session.id, session.leaseToken, {
            jobId,
            leaseTtlSec: leaseSec,
          });
          if (renewed) {
            entry.transientErrors = 0;
            return "renewed";
          }
          entry.stop();
          this._invalidatePendingSessionRecycleForJob({ id: jobId, work_item_id: meta.workItemId }, "session_lease_expired");
          this.killJob(jobId, "session_lease_expired");
          return "failed";
        } catch (err) {
          const message = err?.message || String(err || "unknown error");
          if (isTransientLeaseRenewalError(err)) {
            entry.transientErrors += 1;
            if (entry.transientErrors <= maxTransientErrors) {
              this.emit(jobId, `${C.yellow}[session]${C.reset} WI#${meta.workItemId ?? "?"} job #${jobId}: transient session lease renewal error (${entry.transientErrors}/${maxTransientErrors}): ${message}; retrying`);
              return "retrying";
            }
          }
          entry.stop();
          this.emit(jobId, `${C.red}[session]${C.reset} WI#${meta.workItemId ?? "?"} job #${jobId}: session lease renewal threw: ${message}`);
          this.killJob(jobId, "session_lease_renew_failed");
          return "error";
        }
      },
      schedule: (delayMs = renewMs) => {
        if (entry.stopped || entry.timer) return;
        entry.timer = setTimeout(() => {
          entry.timer = null;
          const result = entry.renewNow();
          if (result === "renewed") entry.schedule();
          else if (result === "retrying") entry.schedule(transientRetryMs);
        }, delayMs);
        entry.timer?.unref?.();
      },
    };
    this._pendingSessionRecycleRenewals.set(jobId, entry);
    entry.schedule();
    return entry;
  }

  _stopSessionRecycleLeaseRenewal(jobId) {
    const normalizedJobId = Number(jobId);
    const entry = this._pendingSessionRecycleRenewals.get(normalizedJobId);
    if (!entry) return false;
    entry.stop?.();
    this._pendingSessionRecycleRenewals.delete(normalizedJobId);
    return true;
  }

  _releasePendingSessionRecycleForJob(jobId) {
    this._stopSessionRecycleLeaseRenewal(jobId);
    const pending = this._pendingSessionRecycles.get(Number(jobId));
    if (!pending) return;
    try {
      const session = pending.decision?.session;
      if (session?.id && session?.leaseToken) {
        pending.manager?.releaseSession?.(session.id, session.leaseToken);
      }
    } catch {
      // Lease TTL recovery is the durable fallback.
    } finally {
      this._pendingSessionRecycles.delete(Number(jobId));
    }
  }

  _invalidatePendingSessionRecycleForJob(job, reason = "invalidated") {
    const jobId = Number(job?.id);
    this._stopSessionRecycleLeaseRenewal(jobId);
    const pending = this._pendingSessionRecycles.get(jobId);
    if (!pending) return null;
    let sessionInvalidated = false;
    let laneInvalidated = false;
    let sessionId = null;
    let laneId = null;
    try {
      const session = pending.decision?.session || null;
      sessionId = session?.id || null;
      laneId = pending.decision?.lane?.id || session?.lane_id || null;
      if (sessionId) {
        pending.manager?.markExpired?.(sessionId, reason);
        sessionInvalidated = true;
      }
      if (laneId) {
        pending.manager?.invalidateLane?.(laneId, reason);
        laneInvalidated = true;
      }
      recordObservation({
        work_item_id: job?.work_item_id ?? pending.workItemId ?? null,
        job_id: job?.id ?? pending.jobId ?? null,
        attempt_id: pending.attemptId ?? null,
        observation_type: "session.recycle_invalidated",
        summary: `session recycle invalidated: ${reason}`,
        detail: {
          reason,
          provider: pending.providerName || null,
          role: pending.role || job?.job_type || null,
          lane_id: laneId,
          session_id: sessionId,
          session_invalidated: sessionInvalidated,
          lane_invalidated: laneInvalidated,
        },
      });
      return { sessionInvalidated, laneInvalidated, sessionId, laneId };
    } catch {
      return { sessionInvalidated, laneInvalidated, sessionId, laneId };
    } finally {
      this._pendingSessionRecycles.delete(jobId);
    }
  }

  _invalidatePendingSessionRecycleForMcpInfra(job, reason = "mcp_attach_failure") {
    return this._invalidatePendingSessionRecycleForJob(job, reason);
  }

  _finalizeSessionRecycleForJob(job, attempt = null) {
    this._stopSessionRecycleLeaseRenewal(job?.id);
    const pending = this._pendingSessionRecycles.get(Number(job?.id));
    if (!pending || !pending.newHandle) return null;
    try {
      let session = null;
      const decisionSession = pending.decision?.session || null;
      if (pending.mode === "resume" && decisionSession?.id && decisionSession?.leaseToken) {
        session = pending.manager?.advanceSession?.({
          sessionId: decisionSession.id,
          leaseToken: decisionSession.leaseToken,
          newHandle: pending.newHandle,
          jobId: job.id,
          lastAgentCallId: pending.agentCallId || null,
        });
        if (session) {
          pending.manager?.recordSavings?.({
            jobId: job.id,
            workItemId: job.work_item_id,
            laneId: session.lane_id,
            sessionId: session.id,
            role: pending.role || job.job_type,
            provider: pending.providerName || session.provider,
            skillKey: session.skill_key || "",
            hopCount: session.hop_count,
            tokensResume: pending.tokensResume || 0,
            tokensFreshEstimate: pending.tokensFreshEstimate || 0,
            estimateMethod: "prompt_chars_div4",
          });
        } else {
          this._invalidatePendingSessionRecycleForJob(job, "session_advance_lost_lease");
          return null;
        }
      } else {
        const recorded = pending.manager?.recordFreshHandleForJob?.(job, {
          provider: pending.providerName,
          handle: pending.newHandle,
          parentJobId: job.id,
          lastAgentCallId: pending.agentCallId || null,
          contractFingerprint: pending.contractFingerprint || "",
        });
        session = recorded?.session || null;
      }

      if (session && attempt?.id) {
        setAttemptSession(attempt.id, {
          sessionId: session.id,
          leaseToken: null,
          hopCount: session.hop_count,
        });
      }
      return session;
    } finally {
      this._pendingSessionRecycles.delete(Number(job?.id));
    }
  }

  // --- Main Entry Point --------------------------------------------------

  async execute(job) {
    let settled;
    const execution = {
      jobId: job.id,
      workItemId: job.work_item_id,
      done: new Promise((resolve) => { settled = resolve; }),
    };
    // Track invocations, not job IDs: a replacement execution must not hide
    // an earlier invocation that is still unwinding its finalizer.
    this._activeExecutions.add(execution);
    try {
      return await this.executionCoordinator.execute(job);
    } finally {
      this._activeExecutions.delete(execution);
      settled();
      this._logJobOutcome(job);
    }
  }

  // One line per execution with the status the queue actually holds. An
  // execution may yield for a later assessment invocation; reserve "Job end"
  // for terminal queue states so the two phases do not look like duplicate
  // endings for one job.
  _logJobOutcome(job) {
    try {
      const current = getJob(job.id);
      const status = String(current?.status || "unknown");
      const detail = {
        jobId: job.id,
        wiId: job.work_item_id,
        type: job.job_type,
        status,
        attempts: current?.attempt_count ?? null,
        verdict: current?.assessor_verdict ?? null,
        assessment: current?.assessment_state ?? null,
        error: current?.last_error ? String(current.last_error).slice(0, 200) : null,
      };
      const failed = FAILED_JOB_STATUSES.includes(status) || status === "canceled";
      const terminal = TERMINAL_JOB_STATUSES.includes(status);
      // ATLAS warms run several per work item; only a bad ending is worth a line.
      if (!failed && job.job_type === "atlas_warm") return;
      const label = terminal ? "Job end" : "Job yield";
      log[failed ? "warn" : "info"]("worker", `${label}: ${job.job_type} #${job.id} -> ${status}`, detail);
      if (failed) {
        jobLog(status === "canceled" ? "CANCELED" : "FAILED", {
          wi: job.work_item_id,
          job: job.id,
          detail: `${job.job_type} ended ${status}${detail.verdict ? ` (verdict ${detail.verdict})` : ""}${detail.error ? ` - ${detail.error}` : ""}`,
        });
      }
    } catch { /* outcome logging is observational */ }
  }

  async disposeAgents(reason = "worker_disposed") {
    return await this.agentDispatcher?.disposeAll?.({ reason });
  }

  listAgents() {
    return this.agentDispatcher?.listAgents?.() || [];
  }

  getAgentStatus(agentOrKey) {
    return this.agentDispatcher?.getAgentStatus?.(agentOrKey) || null;
  }

  describeAgent(agentOrKey) {
    return this.agentDispatcher?.describeAgent?.(agentOrKey) || null;
  }

  async _handlePartialWorkFailure(args = {}) {
    return await this.partialWorkCoordinator.handle(args);
  }

  // --- Job Dispatch -----------------------------------------------------

  async _dispatch(job, tier, attemptCount, attemptId, wrappedJob = null) {
    if (!wrappedJob) wrappedJob = this._wrapJob(job);

    if (wrappedJob?.roleHandler) {
      return await wrappedJob.run({ tier, attemptId, attemptCount });
    }

    throw new Error(`Unknown job type: ${job.job_type}`);
  }

  _spawnFileRequestFollowUp(...args) { return spawnFileRequestFollowUpFromModule(this, ...args); }

  _spawnPlanAfterResearch(...args) { return spawnPlanAfterResearchFromModule(this, ...args); }

  _spawnResearchAfterPreflight(...args) { return spawnResearchAfterPreflightFromModule(this, ...args); }

  _extractResearcherQuestions(...args) { return extractResearcherQuestionsFromModule(...args); }

  // --- Handler: Human Input ---------------------------------------------

  async _humanInputHandler(job, abortSignal = null, { leaseToken = null } = {}) {
    return runHumanInputHandler(this, job, abortSignal, { leaseToken });
  }

  // --- Kill Support -----------------------------------------------------

  async abortWorkItemAndWait(workItemId, { timeoutMs = 30_000 } = {}) {
    const active = () => [...this._activeExecutions]
      .filter((execution) => Number(execution.workItemId) === Number(workItemId));
    const executions = active();
    for (const execution of executions) this.killJob(execution.jobId, "work_item_canceled");
    if (executions.length === 0) return true;
    let timer;
    try {
      const settled = await Promise.race([
        Promise.all(executions.map((execution) => execution.done)).then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
        }),
      ]);
      // A new invocation while awaiting the old ones also prevents cleanup.
      return settled && active().length === 0;
    } finally {
      clearTimeout(timer);
    }
  }

  killJob(jobId, reason) {
    const ac = this._abortControllers.get(jobId);
    if (!ac) {
      // Nothing is running under this id (the finalizer already dropped the
      // controller, or execution never registered one). A reason recorded
      // here would outlive this lease and rename the next attempt's first
      // ordinary provider error to an abort, so drop any stale entry instead.
      this._killReasons.delete(jobId);
      return false;
    }
    if (reason) this._killReasons.set(jobId, reason);
    const err = new Error("Job aborted");
    err.name = "AbortError";
    err.code = "ABORT_ERR";
    const killReason = reason || this._killReasons.get(jobId);
    if (killReason) err._killReason = killReason;
    ac.abort(err);
    return true;
  }

  /**
   * Kill all currently running jobs. Used by the shutdown handler.
   * Snapshots the job IDs first to avoid iterating a mutating map.
   */
  killAllJobs(reason) {
    const jobIds = [...this._abortControllers.keys()];
    for (const jobId of jobIds) {
      this.killJob(jobId, reason);
    }
    return jobIds.length;
  }

  // One target per worktree, carrying every job of this worker in it: the
  // sweep resets their dirt together and keeps only other jobs' work.
  _activeDirtyWorktreeSweepTargets() {
    const unique = new Map();
    for (const [jobId, ctx] of this._activeWorktrees.entries()) {
      if (!ctx?.wtPath) continue;
      const key = String(ctx.wtPath);
      if (!unique.has(key)) unique.set(key, { ...ctx, jobId, jobIds: [] });
      unique.get(key).jobIds.push(jobId);
    }
    return [...unique.values()];
  }

  // The swept job's row, for the shared reset's sibling checks.
  _sweepTargetJob(ctx) {
    return getJob(ctx.jobId) || { id: ctx.jobId, work_item_id: ctx.workItemId ?? null };
  }

  async _readActiveWorktreeSentinelAtRootAsync(wtPath, sentinelPath = null) {
    if (!wtPath) return null;
    // wtPath is the project-scoped path (a subdirectory in nested projects),
    // while the sentinel lives at the worktree's repo root — or in its Git
    // dir when the repo tracks .posse/active-job. Read the path the writer
    // recorded; without one, resolve it the way the writer does.
    if (!sentinelPath) return readActiveWorktreeSentinelFromModule(wtPath);
    try {
      const raw = await fs.promises.readFile(sentinelPath, "utf-8");
      const payload = JSON.parse(raw);
      return { sentinelPath, payload };
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      return { sentinelPath, payload: null };
    }
  }

  /**
   * Best-effort synchronous sweep: snapshot+reset dirty active worktrees during
   * shutdown so SIGKILL/OOM windows are smaller before startup GC.
   */
  sweepActiveDirtyWorktrees(reason = "shutdown-dirty-sweep", {
    maxTotalMs = 30000,
    worktreeLockWaitMs = null,
  } = {}) {
    const targets = this._activeDirtyWorktreeSweepTargets();

    let swept = 0;
    let snapshotted = 0;
    let skippedDueBudget = 0;
    let skippedActive = 0;
    let skippedLockTimeout = 0;
    let resetIncomplete = 0;
    const startedAt = Date.now();
    for (const ctx of targets) {
      if (Number.isFinite(maxTotalMs) && maxTotalMs > 0 && (Date.now() - startedAt) > maxTotalMs) {
        skippedDueBudget++;
        continue;
      }
      try {
        const sentinel = readActiveWorktreeSentinelFromModule(ctx.wtPath);
        const sentinelLive = sentinel ? isSentinelProcessAlive(sentinel.payload) : null;
        if (sentinel && sentinelLive !== false) {
          skippedActive++;
          continue;
        }
      } catch {
        // Best effort check only.
      }
      try {
        const { snapshotDir } = snapshotAndResetSharedWorktreeFromModule(this._sweepTargetJob(ctx), ctx.wtPath, this.projectDir, {
          reason: `${reason}-job-${ctx.jobId}`,
          label: "shutdown sweep",
          selfJobIds: ctx.jobIds,
          onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", operationErrors = [] }) => {
            resetIncomplete++;
            try {
              logEvent({
                work_item_id: ctx.workItemId ?? null,
                job_id: ctx.jobId ?? null,
                event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Shutdown dirty sweep reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)`,
                event_json: JSON.stringify({
                  remaining_paths: remainingPaths,
                  operation_errors: operationErrors,
                  porcelain: postResetPorcelain,
                  wt_path: ctx.wtPath,
                }),
              });
            } catch {
              // best effort
            }
          },
          worktreeLockWaitMs,
        });
        swept++;
        if (snapshotDir) snapshotted++;
      } catch (err) {
        if (/Timed out waiting for worktree lock/i.test(String(err?.message || err || ""))) {
          skippedLockTimeout++;
        }
      }
    }
    if (resetIncomplete > 0) {
      try {
        logEvent({
          event_type: EVENT_TYPES.WORKTREE_SHUTDOWN_SWEEP_INCOMPLETE,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Shutdown sweep left residual dirt in ${resetIncomplete} worktree reset(s)`,
          event_json: JSON.stringify({
            swept,
            snapshotted,
            skipped_due_budget: skippedDueBudget,
            skipped_active: skippedActive,
            skipped_lock_timeout: skippedLockTimeout,
            reset_incomplete: resetIncomplete,
          }),
        });
      } catch {
        // best effort
      }
    }
    return { swept, snapshotted, skippedDueBudget, skippedActive, skippedLockTimeout, resetIncomplete };
  }

  /**
   * Best-effort async sweep used by signal-driven shutdown. Keep this off the
   * signal handler's stack so another Ctrl+C can still be handled immediately.
   */
  async sweepActiveDirtyWorktreesAsync(reason = "shutdown-dirty-sweep", {
    maxTotalMs = 30000,
    worktreeLockWaitMs = null,
  } = {}) {
    const targets = this._activeDirtyWorktreeSweepTargets();

    let swept = 0;
    let snapshotted = 0;
    let skippedDueBudget = 0;
    let skippedActive = 0;
    let skippedLockTimeout = 0;
    let resetIncomplete = 0;
    const startedAt = Date.now();
    for (const ctx of targets) {
      if (Number.isFinite(maxTotalMs) && maxTotalMs > 0 && (Date.now() - startedAt) > maxTotalMs) {
        skippedDueBudget++;
        continue;
      }
      try {
        const sentinel = await this._readActiveWorktreeSentinelAtRootAsync(ctx.wtPath, ctx.sentinelPath);
        const sentinelLive = sentinel ? isSentinelProcessAlive(sentinel.payload) : null;
        if (sentinel && sentinelLive !== false) {
          skippedActive++;
          continue;
        }
      } catch {
        // Best effort check only.
      }
      try {
        const { snapshotDir } = await snapshotAndResetSharedWorktreeAsyncFromModule(this._sweepTargetJob(ctx), ctx.wtPath, this.projectDir, {
          reason: `${reason}-job-${ctx.jobId}`,
          label: "shutdown sweep",
          selfJobIds: ctx.jobIds,
          onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", operationErrors = [] }) => {
            resetIncomplete++;
            try {
              logEvent({
                work_item_id: ctx.workItemId ?? null,
                job_id: ctx.jobId ?? null,
                event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Shutdown dirty sweep reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)`,
                event_json: JSON.stringify({
                  remaining_paths: remainingPaths,
                  operation_errors: operationErrors,
                  porcelain: postResetPorcelain,
                  wt_path: ctx.wtPath,
                }),
              });
            } catch {
              // best effort
            }
          },
          worktreeLockWaitMs,
        });
        swept++;
        if (snapshotDir) snapshotted++;
      } catch (err) {
        if (/Timed out waiting for worktree lock/i.test(String(err?.message || err || ""))) {
          skippedLockTimeout++;
        }
      }
      await yieldNow();
    }
    if (resetIncomplete > 0) {
      try {
        logEvent({
          event_type: EVENT_TYPES.WORKTREE_SHUTDOWN_SWEEP_INCOMPLETE,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Shutdown sweep left residual dirt in ${resetIncomplete} worktree reset(s)`,
          event_json: JSON.stringify({
            swept,
            snapshotted,
            skipped_due_budget: skippedDueBudget,
            skipped_active: skippedActive,
            skipped_lock_timeout: skippedLockTimeout,
            reset_incomplete: resetIncomplete,
          }),
        });
      } catch {
        // best effort
      }
    }
    return { swept, snapshotted, skippedDueBudget, skippedActive, skippedLockTimeout, resetIncomplete };
  }

  // --- Stall Resume ----------------------------------------------------

  /**
   * Detect if scoped files were modified by other jobs since this job was created.
   * Returns a drift context string for the prompt, or empty string if no drift.
   */
  detectDrift(...args) { return detectDriftFromModule(this, ...args); }

  /**
   * Apply a stall-kill stash and generate continuation context for the prompt.
   * Returns a continuation context string, or null if no stash / stash failed.
   */
  applyStallStash(...args) { return applyStallStashFromModule(this, ...args); }
  applyStallStashAsync(...args) { return applyStallStashAsyncFromModule(this, ...args); }

  // --- JSON Repair (cheap LLM call) -------------------------------------

  /**
   * When extractJson fails on planner output, make one cheap LLM
   * call asking the model to emit ONLY valid JSON. This avoids burning a
   * full retry (with the entire research context re-sent) on a fixable
   * formatting issue.
   *
   * Returns the parsed result or null if repair also failed.
   */
  _registerAbortController(jobId) {
    const ac = new AbortController();
    if (jobId) {
      // A fresh lease starts with no kill reason: one left by a kill that
      // landed between the previous finalizer and onJobEnd belongs to that
      // lease, not this one.
      this._killReasons.delete(jobId);
      this._abortControllers.set(jobId, ac);
    }
    return ac;
  }

  _throwIfKilled(jobId) {
    const ac = this._abortControllers.get(jobId);
    if (!ac?.signal?.aborted) return;
    const err = new Error("Job aborted");
    err.name = "AbortError";
    if (this._killReasons.has(jobId)) err._killReason = this._killReasons.get(jobId);
    throw err;
  }

  _abortPromise(jobId, abortSignal) {
    if (!abortSignal) return null;
    if (abortSignal.aborted) {
      const err = new Error("Job aborted");
      err.name = "AbortError";
      if (this._killReasons.has(jobId)) err._killReason = this._killReasons.get(jobId);
      return Promise.reject(err);
    }
    return new Promise((_, reject) => {
      const onAbort = () => {
        abortSignal.removeEventListener("abort", onAbort);
        const err = new Error("Job aborted");
        err.name = "AbortError";
        if (this._killReasons.has(jobId)) err._killReason = this._killReasons.get(jobId);
        reject(err);
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  _handleDeterministicInterruption(...args) { return handleDeterministicInterruptionFromModule(this, ...args); }

  async repairJson(rawOutput, role, job) {
    const snippet = (rawOutput || "").slice(0, 4000).trim();

    // Nothing to repair — the output was empty.  Skip the API call;
    // the caller will treat null as "repair failed" and throw/retry.
    if (!snippet) {
      this.emit(job.id, `${C.yellow}[${role}] WI#${job.work_item_id} JSON parse failed — output was empty, skipping repair${C.reset}`);
      return null;
    }

    const prompt = [
      `The following LLM output was supposed to be a JSON array but could not be parsed.`,
      `Fix it and respond with ONLY the corrected JSON — no explanation, no markdown fences.`,
      `If the JSON is truncated, close any open brackets/braces after removing the incomplete trailing entry.`,
      ``,
      `--- RAW OUTPUT ---`,
      snippet,
      `--- END ---`,
    ].join("\n");

    try {
      this.emit(job.id, `${C.yellow}[${role}] WI#${job.work_item_id} JSON parse failed — attempting cheap repair call${C.reset}`);
      const { output } = await this.providerClient.call(prompt, {
        role,
        allowWrite: false,
        modelTier: "cheap",
        reasoningEffort: "low",
        maxTurns: 1,
        activity: `json-repair: ${shortJobTitleFromModule(job).slice(0, 30)}`,
      }, {
        job_id: job.id,
        work_item_id: job.work_item_id,
        cwd: this.projectDir,
        // A repair call is not the job's execution: its fallback provider and
        // cheap repair model must not become the job's provider/model pin.
        persistJobProvider: false,
      });

      const result = extractJson(output);
      // Reject empty arrays — the caller always needs a non-empty array,
      // and a repair LLM that returns [] had nothing to work with.
      if (Array.isArray(result) && result.length === 0) {
        this.emit(job.id, `${C.yellow}[${role}] WI#${job.work_item_id} JSON repair returned empty array${C.reset}`);
        return null;
      }
      if (result) {
        this.emit(job.id, `${C.green}[${role}] WI#${job.work_item_id} JSON repair succeeded${C.reset}`);
      }
      return result;
    } catch (err) {
      this.emit(job.id, `${C.red}[${role}] WI#${job.work_item_id} JSON repair call failed: ${err.message?.split("\n")[0]}${C.reset}`);
      return null;
    }
  }

  // --- Retry / Dead-Letter ----------------------------------------------

  async _gateAtlasFreshnessBeforePlanningOrDev(job, leaseToken, { signal = null } = {}) {
    if (!ATLAS_FRESHNESS_GATED_JOB_TYPES.has(job?.job_type)) return { ok: true };
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error("Job interrupted before ATLAS freshness gate"));
    }

    const payload = this.parsePayload(job);
    if (job.job_type === "assess"
      && payload?._atlas_evidence_warm_required !== true
      && !(Number.isInteger(Number(payload?._atlas_evidence_warm_job_id)) && Number(payload._atlas_evidence_warm_job_id) > 0)) {
      const upstreamFence = getDependencies(job.id)
        .map((dependency) => getJob(dependency.depends_on_job_id))
        .filter(Boolean)
        .map((dependencyJob) => this.parsePayload(dependencyJob))
        .find((dependencyPayload) => dependencyPayload?._atlas_evidence_warm_required === true
          || (Number.isInteger(Number(dependencyPayload?._atlas_evidence_warm_job_id))
            && Number(dependencyPayload._atlas_evidence_warm_job_id) > 0));
      if (upstreamFence) {
        payload._atlas_evidence_warm_required = upstreamFence._atlas_evidence_warm_required === true;
        if (Number.isInteger(Number(upstreamFence._atlas_evidence_warm_job_id))
          && Number(upstreamFence._atlas_evidence_warm_job_id) > 0) {
          payload._atlas_evidence_warm_job_id = Number(upstreamFence._atlas_evidence_warm_job_id);
        }
        job.payload_json = JSON.stringify(payload);
        updateJobPayload(job.id, job.payload_json);
      }
    }
    const evidenceWarmJobId = Number(payload?._atlas_evidence_warm_job_id);
    const hasEvidenceWarmJob = Number.isInteger(evidenceWarmJobId) && evidenceWarmJobId > 0;
    const evidenceWarmRequired = payload?._atlas_evidence_warm_required === true;
    if (hasEvidenceWarmJob || evidenceWarmRequired) {
      const freshnessStartedAt = performance.now();
      const evidenceWarm = getAtlasWarmJobCompletion(hasEvidenceWarmJob ? evidenceWarmJobId : null);
      logEvent({ work_item_id: job.work_item_id, job_id: job.id,
        event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_CHECKED, actor_type: EVENT_ACTORS.ATLAS,
        message: "Checked ATLAS evidence warm readiness",
        event_json: JSON.stringify({ source: "evidence_warm", job_type: job.job_type,
          ready: evidenceWarm.ok === true, duration_ms: Math.max(0, performance.now() - freshnessStartedAt),
          warm_job_id: hasEvidenceWarmJob ? evidenceWarmJobId : null }),
      });
      const missingWarm = ["missing_warm_job_id", "warm_job_missing"].includes(evidenceWarm.skipped);
      const warmLabel = hasEvidenceWarmJob ? `#${evidenceWarmJobId}` : "(missing)";
      // A warm parked while ATLAS is disabled for this repo cannot complete
      // this run, and a fence that keeps deferring has no bound: both take the
      // degraded path below instead of waiting.
      const pending = !evidenceWarm.completed && !missingWarm;
      const atlasDisabledReason = pending ? atlasRuntimeDisabledReasonForRepo(resolveAtlasRepoRoot(this)) : null;
      const storedEvidenceDeferrals = Number(payload?._atlas_evidence_warm_deferrals || 0);
      const priorEvidenceDeferrals = Number(payload?._atlas_evidence_warm_deferral_job_id) === evidenceWarmJobId
        && Number.isFinite(storedEvidenceDeferrals) && storedEvidenceDeferrals > 0
        ? Math.floor(storedEvidenceDeferrals)
        : 0;
      const evidenceDeferralsExhausted = pending && priorEvidenceDeferrals >= ATLAS_FRESHNESS_GATE_MAX_DEFERRALS;
      if (pending && !atlasDisabledReason && !evidenceDeferralsExhausted) {
        payload._atlas_evidence_warm_deferral_job_id = evidenceWarmJobId;
        payload._atlas_evidence_warm_deferrals = priorEvidenceDeferrals + 1;
        job.payload_json = JSON.stringify(payload);
        updateJobPayload(job.id, job.payload_json);
        const config = getAtlasIntegrationConfig();
        const delayMs = Math.max(100, Math.min(1000, atlasFreshnessGateDelayMs(config)));
        const readyAt = new Date(Date.now() + delayMs).toISOString();
        const message = `Deferred ${job.job_type} job until ATLAS evidence warm ${warmLabel} fully completes`;
        emitDiagnostic(this,
          job.id,
          `${C.dim}[atlas] WI#${job.work_item_id} job #${job.id}: evidence warm ${warmLabel} is ${evidenceWarm.status || "pending"}; retrying in ${delayMs}ms${C.reset}`,
        );
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_DEFERRED,
          actor_type: EVENT_ACTORS.ATLAS,
          message,
          event_json: JSON.stringify({
            job_type: job.job_type,
            ready_at: readyAt,
            delay_ms: delayMs,
            reason: "atlas_evidence_warm_pending",
            action: "defer",
            pending_warm_job_ids: hasEvidenceWarmJob ? [evidenceWarmJobId] : [],
            warm_status: evidenceWarm.status || null,
            deferrals: priorEvidenceDeferrals + 1,
            max_deferrals: ATLAS_FRESHNESS_GATE_MAX_DEFERRALS,
          }),
        });
        this._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
        return { ok: false, deferred: true, gate: { reason: "atlas_evidence_warm_pending", warmJob: evidenceWarm }, readyAt };
      }
      if (!evidenceWarm.ok) {
        const requireAtlas = atlasRequiredByAbHarness();
        const reason = missingWarm ? "atlas_evidence_warm_missing"
          : atlasDisabledReason ? "atlas_evidence_warm_atlas_disabled"
            : evidenceDeferralsExhausted ? "atlas_evidence_warm_deferrals_exhausted"
              : "atlas_evidence_warm_failed";
        const message = requireAtlas
          ? `Stopped ${job.job_type} because required ATLAS evidence warm ${warmLabel} did not succeed`
          : `Disabled ATLAS for ${job.job_type}; evidence warm ${warmLabel} did not succeed`;
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_DEGRADED,
          actor_type: EVENT_ACTORS.ATLAS,
          message,
          event_json: JSON.stringify({
            job_type: job.job_type,
            reason,
            warm_job_id: hasEvidenceWarmJob ? evidenceWarmJobId : null,
            warm_status: evidenceWarm.status || null,
            atlas_required_by_harness: requireAtlas,
            provider_execution_blocked: requireAtlas,
          }),
        });
        if (requireAtlas) {
          this.emit(job.id, `${C.red}[atlas] WI#${job.work_item_id} job #${job.id}: required evidence warm ${warmLabel} did not succeed; stopping before provider execution${C.reset}`);
          this._releaseWithoutAttemptPenalty(job, leaseToken, "dead_letter");
          return { ok: false, degraded: true, halted: true, requireAtlas: true, gate: { reason, warmJob: evidenceWarm } };
        }
        payload.disableAtlas = true;
        payload.disableAtlasReason = `${reason}: ${warmLabel}`;
        job.payload_json = JSON.stringify(payload);
        job._atlasDisabledForWorkItem = true;
        updateJobPayload(job.id, job.payload_json);
        this.emit(job.id, `${C.yellow}[atlas] WI#${job.work_item_id} job #${job.id}: evidence warm ${warmLabel} did not succeed; binding without ATLAS${C.reset}`);
        return { ok: true, degraded: true, gate: { reason, warmJob: evidenceWarm } };
      }
    }
    if (payload?._assess_only && ASSESSABLE_JOB_TYPES.has(job?.job_type)) {
      return { ok: true, skipped: "assess_only" };
    }
    if (payload?.repository) return { ok: true, skipped: "sub_repository_atlas_join" };
    const priorDeferrals = atlasFreshnessDeferralCount(payload);
    const config = getAtlasIntegrationConfig();
    const freshnessStartedAt = performance.now();
    const gate = await checkAtlasMainFreshnessGate({
      cwd: this.projectDir,
      config,
      requestRefresh: priorDeferrals < ATLAS_FRESHNESS_GATE_MAX_DEFERRALS,
    });
    logEvent({ work_item_id: job.work_item_id, job_id: job.id,
      event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_CHECKED, actor_type: EVENT_ACTORS.ATLAS,
      message: "Checked ATLAS main freshness",
      event_json: JSON.stringify({ source: "main", job_type: job.job_type,
        ready: gate.ready === true, attempted: gate.attempted === true, action: gate.action || null,
        duration_ms: Math.max(0, performance.now() - freshnessStartedAt) }),
    });
    if (gate.ready || !gate.attempted) return { ok: true, gate };

    const pendingIds = (gate.pendingWarmJobs || [])
      .map((warmJob) => Number(warmJob?.id))
      .filter((id) => Number.isFinite(id));

    // The deferral budget bounds a wait on a refresh nobody is working yet.
    // Behind a warm that is running, proceeding would only spend worker setup
    // to block on that warm's ledger gate, so that wait is not charged to it.
    const warmInProgress = atlasMainWarmInProgress(gate.pendingWarmJobs);
    if (gate.action === "defer" && (warmInProgress || priorDeferrals < ATLAS_FRESHNESS_GATE_MAX_DEFERRALS)) {
      const nextDeferrals = warmInProgress ? priorDeferrals : priorDeferrals + 1;
      if (nextDeferrals !== priorDeferrals) {
        job.payload_json = JSON.stringify(withAtlasFreshnessDeferral(payload, nextDeferrals));
        updateJobPayload(job.id, job.payload_json);
      }

      const delayMs = atlasFreshnessGateDelayMs(config);
      const readyAt = new Date(Date.now() + delayMs).toISOString();
      const message = `Deferred ${job.job_type} job behind ATLAS main refresh (${pendingIds.length || 1} warm job${pendingIds.length === 1 ? "" : "s"} pending)`;
      emitDiagnostic(this,
        job.id,
        `${C.dim}[atlas] WI#${job.work_item_id} job #${job.id}: main refresh pending; retrying in ${delayMs}ms${C.reset}`,
      );
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_DEFERRED,
        actor_type: EVENT_ACTORS.ATLAS,
        message,
        event_json: JSON.stringify({
          job_type: job.job_type,
          deferrals: nextDeferrals,
          max_deferrals: ATLAS_FRESHNESS_GATE_MAX_DEFERRALS,
          ready_at: readyAt,
          delay_ms: delayMs,
          reason: gate.reason || null,
          action: gate.action || null,
          target_branch: gate.targetBranch || null,
          pending_warm_job_ids: pendingIds,
          warm_in_progress: warmInProgress,
          request: gate.request || null,
          readiness: gate.readiness || null,
        }),
      });
      this._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
      return { ok: false, deferred: true, gate, readyAt };
    }

    const requireAtlas = atlasRequiredByAbHarness();
    const message = requireAtlas
      ? `Stopped ${job.job_type} job because the A/B harness requires a fresh ATLAS main view (${gate.reason || "atlas_not_ready"})`
      : `Proceeding with ${job.job_type} job after ATLAS freshness gate degraded (${gate.reason || "atlas_not_ready"})`;
    this.emit(
      job.id,
      requireAtlas
        ? `${C.red}[atlas] WI#${job.work_item_id} job #${job.id}: main view not fresh after ${priorDeferrals} deferral(s); ATLAS-required harness is stopping before provider execution${C.reset}`
        : `${C.yellow}[atlas] WI#${job.work_item_id} job #${job.id}: main view not fresh after ${priorDeferrals} deferral(s); proceeding with degraded ATLAS${C.reset}`,
    );
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_DEGRADED,
      actor_type: EVENT_ACTORS.ATLAS,
      message,
      event_json: JSON.stringify({
        job_type: job.job_type,
        deferrals: priorDeferrals,
        max_deferrals: ATLAS_FRESHNESS_GATE_MAX_DEFERRALS,
        reason: gate.reason || null,
        action: gate.action || null,
        target_branch: gate.targetBranch || null,
        pending_warm_job_ids: pendingIds,
        readiness: gate.readiness || null,
        atlas_required_by_harness: requireAtlas,
        provider_execution_blocked: requireAtlas,
      }),
    });
    if (requireAtlas) {
      this._releaseWithoutAttemptPenalty(job, leaseToken, "dead_letter");
      return { ok: false, degraded: true, halted: true, requireAtlas: true, gate };
    }
    return { ok: true, degraded: true, gate };
  }

  async _gateWaitingLanePlannerReadiness(job, leaseToken, { signal = null } = {}) {
    return gateWaitingLanePlannerReadinessFromModule(this, job, leaseToken, { signal });
  }

  _retryOrFail(...args) { return retryOrFailFromModule(this, ...args); }

  // --- Lease Management -------------------------------------------------

  _releaseLease(job, leaseToken, finalStatus, { readyAt = null } = {}) {
    const released = releaseLease(job.id, leaseToken, finalStatus, { readyAt });
    if (!released) {
      log.warn("worker", `Stale lease on release`, { jobId: job.id, wiId: job.work_item_id, finalStatus });
      this.emit(job.id, `${C.red}[stale-lease] WI#${job.work_item_id} job #${job.id} — lease expired${C.reset}`);
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.JOB_STALE_LEASE_RELEASE,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Lease expired before release — result discarded`,
      });
      return false;
    }
    job.status = finalStatus;
    if (readyAt !== null) job.ready_at = readyAt;
    return true;
  }

  _releaseWithoutAttemptPenalty(job, leaseToken, finalStatus, { readyAt = null, attemptId = null } = {}) {
    const released = this._releaseLeaseWithoutAttemptPenalty(job.id, leaseToken, finalStatus, { readyAt, attemptId });
    if (released) {
      job.status = finalStatus;
      if (readyAt !== null) job.ready_at = readyAt;
      refreshWorkItemStatus(job.work_item_id);
      return true;
    }
    this.emit(
      job.id,
      `${C.red}[stale-lease]${C.reset} WI#${job.work_item_id} job #${job.id}: lease lost before release (${finalStatus})`
    );
    return released;
  }

  // --- Worktree Cleanup -------------------------------------------------

  primeCreatableFiles(...args) { return primeCreatableFilesFromModule(...args); }

  _cleanupWorktreeIfDone(...args) {
    const workItemId = args[0];
    const cleanupKey = workItemId == null ? null : Number(workItemId) || String(workItemId);
    if (cleanupKey != null && this._terminalCleanupByWorkItem.has(cleanupKey)) {
      return this._terminalCleanupByWorkItem.get(cleanupKey);
    }
    const cleanup = cleanupWorktreeIfDoneAsyncFromModule(this, ...args);
    if (cleanupKey != null && cleanup?.finally) {
      this._terminalCleanupByWorkItem.set(cleanupKey, cleanup);
      void cleanup.finally(() => {
        if (this._terminalCleanupByWorkItem.get(cleanupKey) === cleanup) {
          this._terminalCleanupByWorkItem.delete(cleanupKey);
        }
      }).catch(() => {});
    }
    cleanup?.catch?.((err) => {
      try { this._logFinalizerFailure({ id: null }, "worktree_terminal_cleanup", err); } catch { /* ignore */ }
    });
    return cleanup;
  }

  // --- Assessment Skip Check --------------------------------------------

  _shouldSkipAssessment(job) {
    // Skip assessment if the planner explicitly set skip_assessment: true
    if (parseJobPayload(job).skip_assessment) return true;
    // Its images are placeholders a local model is still replacing: there is
    // nothing to assess yet, and choosing a local model trades review for cost.
    try { if (jobQueuedLocalImageRender(job)) return true; } catch { /* fall through to the usual rule */ }
    // Skip assessment if an explicit assess job depends on this one
    // (single authority rule — avoid double assessment)
    try {
      const dependents = getDependents(job.id);
      return dependents.some(d => {
        const depJob = getJob(d.job_id);
        return depJob && depJob.job_type === "assess";
      });
    } catch { return false; }
  }

  // --- Plan ? Jobs -----------------------------------------------------

  createJobsFromPlan(...args) {
    const [planJob, tasks, options = {}] = args;
    const session = new PlanSession({
      worker: this,
      planJob,
      rawTasks: tasks,
      options: {
        ...options,
        artifactTaskSlug: options.artifactTaskSlug || _artifactTaskSlug,
        buildIntermediateReportTask: options.buildIntermediateReportTask || _buildIntermediateReportTask,
        isDeepthinkTask: options.isDeepthinkTask || isDeepthinkTaskFromModule,
        logBadInputFailure: options.logBadInputFailure || _logBadInputFailure,
        normalizePlannerScore: options.normalizePlannerScore || _normalizePlannerScore,
      },
    });
    return session.emit();
  }

  // --- Utilities --------------------------------------------------------

  emit(jobId, message) {
    if (this.display && typeof this.display.workerLine === "function") {
      this.display.workerLine(jobId, message);
    } else if (!this.silent) {
      console.log(message);
    }
  }

  async _kickAtlasReindex(jobOrId, commitHash, options = {}) {
    const job = jobOrId && typeof jobOrId === "object" ? jobOrId : null;
    const jobId = job?.id ?? jobOrId;
    const suppressTerminalWiRefresh = options?.suppressTerminalWiRefresh === true;
    let emission = null;

    // ATLAS v2 transactional outbox: emit `atlas.dev_committed` and enqueue a
    // companion warm job. A branch-local warm is still useful while a completed
    // WI waits for review or a cross-WI blocker before merge-to-main replay.
    if (job?._subRepository) {
      if (suppressTerminalWiRefresh || job._atlasDisabledForWorkItem || !job._atlasConfig) {
        return { skipped: "sub_repository_atlas_unavailable" };
      }
      try {
        await attachWorktreeAtlas(job, {
          projectDir: path.join(this.projectDir, job._subRepository.path),
          worktreePath: job._worktreePath,
          config: job._atlasConfig,
          baselineBranch: job._atlasBaselineBranch,
        });
        return { skipped: "sub_repository_view_reconciled" };
      } catch (error) {
        emitDiagnostic(this, jobId, `[atlas] Sub-repository view refresh failed: ${error.message}`);
        return { skipped: "sub_repository_view_refresh_failed" };
      }
    }

    if (job && commitHash && isAtlasV2EmissionEnabled()) {
      // ATLAS disabled for this repo parks every warm until the next boot, so
      // a commit warm would only fence this job's assessment behind it.
      const atlasDisabledForRepo = !!atlasRuntimeDisabledReasonForRepo(resolveAtlasRepoRoot(this));
      try {
        let branchName = job._branchName || null;
        if (!branchName) {
          try {
            branchName = (await gitExecAsync(["rev-parse", "--abbrev-ref", "HEAD"], job._worktreePath || this.projectDir)).trim();
          } catch {
            branchName = null;
          }
        }
        let paths = [];
        if (job._worktreePath) {
          try {
            // Relative to the job's project directory, the Atlas path space.
            paths = (await gitExecAsync(["show", "--relative", "--name-only", "--pretty=format:", commitHash], job._worktreePath))
              .split("\n")
              .map((line) => String(line || "").replace(/\\/g, "/").trim())
              .filter(Boolean);
          } catch { paths = []; }
        }
        emission = emitAtlasV2DevCommitted({
          payload: {
            wi_id: Number(job.work_item_id),
            branch: branchName || "",
            commit_sha: String(commitHash),
            worktree_path: job._worktreePath || null,
            paths,
            job_id: Number(job.id),
          },
          enqueueWarmJob: !suppressTerminalWiRefresh && !atlasDisabledForRepo,
          onError: (err) => {
            this.emit(jobId, `${C.dim}[atlas-v2] outbox emit failed: ${err.message.split("\n")[0]}${C.reset}`);
          },
        });
      } catch (emitErr) {
        // Outbox errors must never block the pipeline.
        this.emit(jobId, `${C.dim}[atlas-v2] outbox emit skipped: ${emitErr?.message?.split?.("\n")?.[0] || emitErr}${C.reset}`);
        emission = { ok: false, warmJobId: null, skipped: "outbox_error" };
      }
    }

    let atlasConfig;
    try {
      atlasConfig = job?._atlasConfig || getAtlasIntegrationConfig();
    } catch {
      return { emission, skipped: "atlas_config_error" };
    }
    if (!atlasConfig.enabled || job?._atlasDisabledForWorkItem) {
      return { emission, skipped: "atlas_disabled" };
    }
    const shortHash = commitHash ? String(commitHash).slice(0, 8) : "";
    if (suppressTerminalWiRefresh) {
      emitDiagnostic(this, jobId, `${C.dim}[atlas] reindex skipped after ${shortHash} (commit warm explicitly suppressed)${C.reset}`);
      return { emission, skipped: "commit_warm_suppressed" };
    }
    const reindexCwd = job?._worktreePath || this.projectDir;
    const repoKey = String(reindexCwd || this.projectDir);
    const nowMs = Date.now();
    const lastKickAt = Number(this._lastAtlasReindexKickAtByRepo.get(repoKey) || 0);
    if (lastKickAt > 0 && nowMs - lastKickAt < 60_000) {
      emitDiagnostic(this, jobId, `${C.dim}[atlas] reindex skipped after ${shortHash} (cooldown; latest commit will be picked up by the next refresh)${C.reset}`);
      return { emission, skipped: "reindex_cooldown" };
    }
    this._lastAtlasReindexKickAtByRepo.set(repoKey, nowMs);
    const result = reindexAtlasAfterCommit({
      cwd: reindexCwd,
      config: atlasConfig,
      onStatus: ({ ok, error, status }) => {
        if (ok) {
          emitDiagnostic(this, jobId, `${C.dim}[atlas] reindex complete after ${shortHash}${C.reset}`);
        } else {
          const detail = error || (status != null ? `exit ${status}` : "unknown");
          this.emit(jobId, `${C.yellow}[atlas] reindex failed after ${shortHash}: ${detail}${C.reset}`);
        }
      },
    });
    if (result.attempted) {
      emitDiagnostic(this, jobId, `${C.dim}[atlas] reindex kicked off after ${shortHash}${C.reset}`);
    } else if (result.skipped === "reindex_in_progress") {
      emitDiagnostic(this, jobId, `${C.dim}[atlas] reindex queued (in-progress run will replay)${C.reset}`);
    }
    return { emission, reindex: result };
  }

  parsePayload(job) {
    return parseJobPayload(job);
  }


  _roleFor(jobType) {
    const agent = this.roleRegistry?.get(jobType);
    if (agent && typeof agent.getRole === "function") return agent.getRole();
    return workerRoleForJobType(jobType);
  }
}

export const __testPreserveDirtyWorktreeSnapshot = preserveDirtyWorktreeSnapshotFromModule;
export const __testGitStash = gitStash;
export const __testArtifactOutputClaimsReusableComplete = artifactOutputClaimsReusableCompleteFromModule;
export const __testFilterNewOrChangedManifestFiles = filterNewOrChangedManifestFilesFromModule;
export const __testRequiresGitNoopCheck = requiresGitNoopCheckFromModule;
export const __testValidateDeclaredOutputContract = validateDeclaredOutputContract;
export const __testWorktreeLockTimeoutInfo = worktreeLockTimeoutInfo;
export const __testResolvePrimaryExecutionModelName = resolvePrimaryExecutionModelNameFromModule;
export const __testResolveExecutionProviderFromSettings = resolveExecutionProviderFromModule;
export const __testSanitizeExecutionHintsForRole = sanitizeExecutionHintsForRoleFromModule;
export const __testExtractHumanAnswerText = _extractHumanAnswerText;
export const __testInferDeletionTargets = inferDeletionTargetsFromModule;
export const __testFilePlacementNoopSatisfied = isFilePlacementNoopSatisfiedFromModule;
export const resolveImageExecutionProvider = resolveImageExecutionProviderFromModule;
