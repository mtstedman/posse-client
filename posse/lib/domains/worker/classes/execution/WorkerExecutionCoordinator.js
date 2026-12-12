import { ensurePlanBaseline } from "../PlanBaselineCoordinator.js";
import { prepareDevelopmentEnvironment } from "../../../system/functions/planning-environment-state.js";
import path from "path";
import { isLeaseValid, logEvent, updateJobPayload } from "../../../queue/functions/index.js";
import { logAttemptSkippedStaleLease } from "../../functions/execution/attempt-logging.js";
import { getProviderName } from "../../../providers/functions/provider.js";
import { injectArtifactScope, isArtifactMode, buildManifestAsync, wiScopeId } from "../../../artifacts/functions/index.js";
import { C } from "../../../../shared/format/functions/colors.js";
import { log } from "../../../../shared/telemetry/functions/logging/logger.js";
import { yieldNow, killAbortReason } from "../../../runtime/functions/yield.js";
import { recordObservation, runWithObservationContext } from "../../../observability/functions/observations.js";
import { MUTATING_JOB_TYPES } from "../../../../catalog/job.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { roleBrandColor } from "../../../ui/functions/display/helpers/brand.js";
import { runHumanInputJob as runHumanInputJobFromModule } from "../../functions/execution/human-input-job.js";
import { runPromoteJob as runPromoteJobFromModule } from "../../functions/execution/promote-job.js";
import { runAtlasWarmJob as runAtlasWarmJobFromModule } from "../../functions/execution/atlas-warm-job.js";
import { runLocalImageRenderJob as runLocalImageRenderJobFromModule } from "../../functions/execution/local-image-render-job.js";
import { localImageRenderSpec } from "../../../providers/functions/posse-local/image-render-queue.js";
import { runWaitingLanePreparationJob as runWaitingLanePreparationJobFromModule } from "../../functions/execution/waiting-lane-prepare-job.js";
import { runLegacyDelegateJob as runLegacyDelegateJobFromModule } from "../../functions/execution/legacy-delegate-job.js";
import { settleCompiledPlanIfComplete } from "../../functions/execution/compiled-plan-settlement.js";
import { projectRelativeSiblingOwnership, runPreDevTypecheck } from "../../functions/helpers/pre-dev-typecheck.js";
import { siblingOwnedWorktreePaths } from "../../../queue/functions/file-locks.js";
import { setUpWorktreeForJob as setUpWorktreeForJobFromModule, clearActiveWorktreeSentinel as clearActiveWorktreeSentinelFromModule } from "../../functions/helpers/worktree-lifecycle.js";
import { gateDbTaskBeforeExecution } from "../../functions/helpers/db-task-merge-hold.js";
import { ensurePreDevelopmentTestBaseline, testReceiptObservationDetail } from "../../functions/helpers/test-execution-receipt.js";
import { snapshotAndResetDirtyWorktreeAsync } from "../../../git/functions/worktree.js";
import { repairTestDependencies } from "../../functions/helpers/test-dependency-repair.js";
import { recordBaselineSiblingRegression } from "../../functions/helpers/baseline-attribution.js";
import { recordBaselineTestDebt } from "../../functions/helpers/baseline-test-debt.js";
import { isVerificationInfrastructureOutcome } from "../../functions/helpers/verification-outcome.js";
import { handleCatastrophicExecuteError as handleCatastrophicExecuteErrorFromModule, gatePendingWholeTaskOneshotScope as gatePendingWholeTaskOneshotScopeFromModule, handleExecuteAttemptError as handleExecuteAttemptErrorFromModule, handleOneshotDemotedToPlan as handleOneshotDemotedToPlanFromModule, handlePendingScopeApprovalPause as handlePendingScopeApprovalPauseFromModule } from "../../functions/helpers/attempt-errors.js";
import { isProviderError as _isProviderError } from "../../functions/execution/job-helpers.js";
import { shortJobTitle as shortJobTitleFromModule } from "../../../../shared/policies/functions/role-utils.js";
import { AssessmentHandoffAdapter } from "./AssessmentHandoffAdapter.js";
import { ProviderAttemptLifecycle } from "./ProviderAttemptLifecycle.js";
import { PostExecutionCoordinator } from "./PostExecutionCoordinator.js";
import { WorkerExecutionFinalizer } from "./WorkerExecutionFinalizer.js";

export class WorkerExecutionCoordinator {
  constructor(worker, {
    assessmentHandoff = null,
    attemptLifecycle = null,
    postExecution = null,
    finalizer = null,
  } = {}) {
    this.worker = worker;
    this.assessmentHandoff = assessmentHandoff || new AssessmentHandoffAdapter(worker);
    this.attemptLifecycle = attemptLifecycle || new ProviderAttemptLifecycle(worker);
    this.postExecution = postExecution || new PostExecutionCoordinator(worker);
    this.finalizer = finalizer || new WorkerExecutionFinalizer(worker);
  }

  async execute(job) {
    const worker = this.worker;
    const leaseToken = job._leaseToken;
    let wtPath = null;
    let currentAttemptId = null;
    const executeAbortController = job.id ? worker._registerAbortController(job.id) : null;
    const jobLease = worker._createJobLease(job, leaseToken, executeAbortController);
    const wrappedJob = worker._wrapJob(job);

    try {
      // Lease renewal must start before async setup: setup can now spend real
      // wall-clock time awaiting worktree locks, git merges, or ATLAS graph prep.
      jobLease.start();

      // A CLI dry run is research + planning only. Mutating leaves are marked
      // successful without creating a worktree, opening a provider session, or
      // recording an execution attempt. Keep this before every freshness/setup
      // gate so a preview cannot acquire mutation infrastructure by accident.
      if (worker.dryRun && MUTATING_JOB_TYPES.has(job.job_type)) {
        const result = {
          dry_run: true,
          execution_skipped: true,
          job_type: job.job_type,
          reason: "cli_dry_run",
        };
        if (!worker._releaseLease(job, leaseToken, "succeeded")) return;
        await wrappedJob.setResult(result);
        recordObservation({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: null,
          observation_type: "job.dry_run",
          summary: `${job.job_type} auto-passed without execution`,
          detail: result,
        });
        worker.emit(job.id, `${C.cyan}[dry-run]${C.reset} WI#${job.work_item_id} job #${job.id}: ${job.job_type} auto-passed without execution`);
        return;
      }

      const started = await worker._setJobRowStatus(job, "running", {
        expectedStatuses: ["leased"],
        leaseToken,
      });
      if (started === false) {
        // The CAS failed: either the lease is no longer ours or the status
        // moved concurrently. Stale leases used to be reported from inside job
        // execution before this transition ran ahead of it — keep them visible.
        if (!isLeaseValid(job.id, leaseToken)) {
          logAttemptSkippedStaleLease(job, job.job_type, `Skipped ${job.job_type} attempt because the lease was stale or expired`);
          worker.emit(job.id, `${C.red}[stale-lease] WI#${job.work_item_id} job #${job.id} — lease lost before execution started${C.reset}`);
        }
        return;
      }

      // A plan job re-leased after its compile completed (a forced exit, crash
      // or expired lease during the eager plan baseline) settles on the
      // children it already committed instead of planning again.
      if (settleCompiledPlanIfComplete(worker, job, leaseToken)) return;

      const atlasFreshnessGate = await worker._gateAtlasFreshnessBeforePlanningOrDev(job, leaseToken, {
        signal: executeAbortController?.signal || null,
      });
      if (!atlasFreshnessGate.ok) return;

      // Research starts waiting-lane preparation speculatively.  Planning is
      // the first consumer boundary: join only a current, physically verified
      // detached checkout, otherwise requeue without creating an attempt.
      const waitingLanePlannerGate = await worker._gateWaitingLanePlannerReadiness(
        job,
        leaseToken,
        { signal: executeAbortController?.signal || null },
      );
      if (!waitingLanePlannerGate.ok) return;

      // Database tasks read the work-item branch, and one that depends on
      // unmerged file changes waits for the merge and an operator instead of
      // writing the project database early.
      const dbTaskGate = await gateDbTaskBeforeExecution(worker, job, leaseToken, {
        signal: executeAbortController?.signal || null,
      });
      if (!dbTaskGate.ok) return;

      // A whole-task one-shot that intake matched to no file finds its scope
      // before it takes a worktree, a typecheck or a test baseline; one whose
      // work item goes to the planner instead ends here.
      const oneshotScopeGate = await gatePendingWholeTaskOneshotScopeFromModule(worker, job, leaseToken);
      if (!oneshotScopeGate.ok) return;

      // -- Git worktree setup (mutating code-mode jobs only) --
      let branchName = null;
      const setup = await setUpWorktreeForJobFromModule(worker, job, leaseToken, {
        signal: executeAbortController?.signal || null,
      });
      if (!setup.ok) {
        try {
          const cleanupWtPath = setup?.wtPath || job?._worktreePath || null;
          if (cleanupWtPath) clearActiveWorktreeSentinelFromModule(cleanupWtPath, { jobId: job.id ?? null });
        } catch {
          // best effort
        }
        return;
      }
      ({ wtPath, branchName } = setup);
      if (job.id && wtPath) {
        worker._activeWorktrees.set(job.id, {
          wtPath,
          workItemId: job.work_item_id ?? null,
          branchName: branchName || null,
          sentinelPath: setup?.sentinelPath || job?._activeWorktreeSentinel || null,
        });
      }

      // -- Short-circuit: human_input needs no provider --
      if (job.job_type === "human_input") {
        await runHumanInputJobFromModule(worker, job, {
          leaseToken,
          abortSignal: executeAbortController?.signal || null,
        });
        await yieldNow({ signal: executeAbortController?.signal || null }).catch(() => {});
        return;
      }

      // -- Short-circuit: promote is deterministic - no provider needed --
      if (job.job_type === "promote") {
        await runPromoteJobFromModule(worker, job, wrappedJob, {
          leaseToken,
          abortSignal: executeAbortController?.signal || null,
        });
        return;
      }

      // -- Short-circuit: a deferred local image render needs no agent --
      if (localImageRenderSpec(job)) {
        await runLocalImageRenderJobFromModule(worker, job, wrappedJob, {
          leaseToken,
          abortSignal: executeAbortController?.signal || null,
        });
        return;
      }

      // -- Short-circuit: waiting_lane_prepare is deterministic - no provider needed --
      if (job.job_type === "waiting_lane_prepare") {
        await runWaitingLanePreparationJobFromModule(worker, job, wrappedJob, {
          leaseToken,
          abortSignal: executeAbortController?.signal || null,
        });
        return;
      }

      // -- Short-circuit: legacy delegate rows are closed deterministically --
      if (job.job_type === "delegate") {
        await runLegacyDelegateJobFromModule(worker, job, wrappedJob, { leaseToken });
        return;
      }

      // -- Short-circuit: atlas_warm is deterministic - no provider needed --
      if (job.job_type === "atlas_warm") {
        await runAtlasWarmJobFromModule(worker, job, wrappedJob, {
          leaseToken,
          abortSignal: executeAbortController?.signal || null,
        });
        return;
      }

      // -- Short-circuit: orphaned assessment requeue --
      const assessOnly = await this.assessmentHandoff.runIfNeeded({
        job,
        leaseToken,
        wtPath,
        wrappedJob,
      });
      if (assessOnly.currentAttemptId) currentAttemptId = assessOnly.currentAttemptId;
      if (assessOnly.handled) return;

      const environment = await prepareDevelopmentEnvironment(job, wtPath);
      // DEV is briefed on setup it cannot rely on, as it is on type errors.
      job._environmentSetupNotices = environment.notices;
      for (const notice of environment.notices) {
        worker.emit(job.id, `${C.yellow}[setup] WI#${job.work_item_id}: ${notice}${C.reset}`);
      }

      await ensurePlanBaseline({ job, cwd: wtPath, projectDir: worker.projectDir, signal: executeAbortController?.signal || null,
        onProgress: (message) => worker.emit(job.id, message),
        repairDependencies: (baselineJob, receipt, baselineCwd) => repairTestDependencies(worker, baselineJob, baselineCwd, {
          signal: executeAbortController?.signal || null, phase: "intake", receipt,
        }),
      });

      // Brief DEV/FIX on the type errors already present in the files it may
      // edit. The job holds its write locks and its worktree is ready here.
      await runPreDevTypecheck({
        worker,
        job,
        payload: worker.parsePayload(job),
        wtPath,
        signal: executeAbortController?.signal || null,
        cleanupWorktree: wtPath
          ? async () => snapshotAndResetDirtyWorktreeAsync(wtPath, worker.projectDir, {
              reason: `pre-dev-typecheck-side-effects-wi-${job.work_item_id}-job-${job.id}`,
              branchName: branchName || null,
              wiId: job.work_item_id,
              signal: executeAbortController?.signal || null,
              onMsg: (message) => worker.emit(job.id, `${C.dim}[typecheck] ${message}${C.reset}`),
            })
          : null,
        siblingOwnedPaths: wtPath ? projectRelativeSiblingOwnership(wtPath, (paths) => siblingOwnedWorktreePaths(job.id, paths)) : null,
      });

      // Freeze and execute the explicit test plan before DEV sees the task.
      // The receipt is persisted outside the handoff context packet, so baseline output
      // cannot become implementation feedback or leak between benchmark arms.
      const baselinePayload = worker.parsePayload(job);
      const baselineReceipt = await ensurePreDevelopmentTestBaseline({
        job,
        payload: baselinePayload,
        cwd: wtPath,
        signal: executeAbortController?.signal || null,
        cleanupWorktree: wtPath
          ? async () => snapshotAndResetDirtyWorktreeAsync(wtPath, worker.projectDir, {
              reason: `test-baseline-side-effects-wi-${job.work_item_id}-job-${job.id}`,
              branchName: branchName || null,
              wiId: job.work_item_id,
              signal: executeAbortController?.signal || null,
              onMsg: (message) => worker.emit(job.id, `${C.dim}[test-intake] ${message}${C.reset}`),
            })
          : null,
        siblingOwnedPaths: wtPath ? projectRelativeSiblingOwnership(wtPath, (paths) => siblingOwnedWorktreePaths(job.id, paths)) : null,
        repairDependencies: wtPath
          ? (receipt, baselineCwd = wtPath) => repairTestDependencies(worker, job, baselineCwd, {
              signal: executeAbortController?.signal || null,
              phase: "intake",
              receipt,
            })
          : null,
      });
      if (baselineReceipt) {
        const baselineLabel = baselineReceipt.reused
          ? "reused"
          : baselineReceipt.status;
        worker.emit(
          job.id,
          `${C.dim}[test-intake] WI#${job.work_item_id} job #${job.id}: frozen baseline ${baselineLabel} (${baselineReceipt.command})${C.reset}`,
        );
        recordObservation({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: null,
          observation_type: "command.test_execution",
          summary: `Frozen pre-development test baseline ${baselineLabel}`,
          detail: testReceiptObservationDetail(baselineReceipt),
        });
        if (baselineReceipt.status === "invalid_test_plan") {
          const invalidPayload = worker.parsePayload(job);
          invalidPayload._verification_plan_invalid = {
            schema_version: 1,
            failure_class: "verification_plan_invalid",
            command: baselineReceipt.command || null,
            reason: baselineReceipt.reason || baselineReceipt.validation_error || "invalid_test_plan",
            cwd_relative: baselineReceipt.cwd_relative || null,
            detected_phase: "baseline",
            detected_at: baselineReceipt.created_at || new Date().toISOString(),
          };
          delete invalidPayload.test_command;
          delete invalidPayload._task_ab_test_command;
          job.payload_json = JSON.stringify(invalidPayload);
          updateJobPayload(job.id, job.payload_json);
          worker.emit(
            job.id,
            `${C.yellow}[test-intake] WI#${job.work_item_id} job #${job.id}: planner verification recipe is invalid (${invalidPayload._verification_plan_invalid.reason}); continuing without treating it as a product failure${C.reset}`,
          );
        }
        if (baselineReceipt.status === "failed" && wtPath) {
          await recordBaselineSiblingRegression(worker, job, baselineReceipt, wtPath);
        }
        recordBaselineTestDebt(worker, job, baselineReceipt);
        if (isVerificationInfrastructureOutcome(baselineReceipt)) {
          // The frozen baseline could not run and the one-shot dependency
          // repair did not make it runnable. Failing the job here would
          // discard the work item over verification infrastructure, so the
          // job proceeds without a baseline; assessment already treats a
          // missing or infrastructure-unavailable baseline as not comparable
          // and repairs the worktree again before its own post-change run.
          const baselinePayload = worker.parsePayload(job);
          baselinePayload._verification_baseline_unavailable = {
            schema_version: 1,
            command: baselineReceipt.command || null,
            reason: baselineReceipt.reason || baselineReceipt.status || "verification_infrastructure",
            dependency_repair: baselineReceipt.dependency_repair || null,
            detected_phase: "baseline",
            detected_at: baselineReceipt.created_at || new Date().toISOString(),
          };
          job.payload_json = JSON.stringify(baselinePayload);
          updateJobPayload(job.id, job.payload_json);
          worker.emit(
            job.id,
            `${C.yellow}[test-intake] WI#${job.work_item_id} job #${job.id}: frozen baseline unavailable (${baselinePayload._verification_baseline_unavailable.reason}); continuing without a baseline instead of failing the job${C.reset}`,
          );
        }
      }

      // -- Create attempt record --
      const attemptContext = await this.attemptLifecycle.prepare({
        onAttemptCreated: (attemptId) => { currentAttemptId = attemptId; },
        job,
        leaseToken,
        wrappedJob,
      });
      if (attemptContext.currentAttemptId) currentAttemptId = attemptContext.currentAttemptId;
      if (!attemptContext.ok) return;

      const {
        role,
        imageRoute,
        providerResolution,
        executionProvider,
        provider,
        resolveTierModel,
        effectiveTier,
        modelName,
        attemptCount,
        attempt,
        startTime,
      } = attemptContext;

      let output = "";

      try {
        // -- Auto-inject artifact scope for non-code task modes --
        // This is system-enforced: even if the planner forgot to set output_root
        // or create_roots, the worker fills them before dispatch. For artifact
        // modes this also clears files_to_modify/files_to_create (forces create_roots).
        // Artificer ALWAYS gets artifact scope — it writes to output dirs, not the repo.
        if (MUTATING_JOB_TYPES.has(job.job_type)) {
          let jobPayloadInject = worker.parsePayload(job);
          if (job.job_type === "artificer" && (!jobPayloadInject.task_mode || jobPayloadInject.task_mode === "code")) {
            jobPayloadInject = { ...jobPayloadInject, task_mode: "content" };
          }
          const taskMode = jobPayloadInject.task_mode || "code";
          if (taskMode !== "code" || job.job_type === "artificer") {
            const scopeId = wiScopeId(job.work_item_id);
            jobPayloadInject = injectArtifactScope(jobPayloadInject, scopeId, worker.projectDir);
            job.payload_json = JSON.stringify(jobPayloadInject);
            updateJobPayload(job.id, job.payload_json);
            worker.emit(job.id, `${C.cyan}[artifacts]${C.reset} WI#${job.work_item_id} job #${job.id}: ${taskMode} mode — output_root=${jobPayloadInject.output_root}`);
            const scopeWarnings = Array.isArray(jobPayloadInject._artifact_scope_warnings)
              ? jobPayloadInject._artifact_scope_warnings
              : [];
            if (scopeWarnings.length > 0) {
              const warningMsg = `Artifact scope normalized ${scopeWarnings.length} planner path(s): ${scopeWarnings.slice(0, 3).map((w) => `${w.type}:${w.file}`).join(", ")}`;
              worker.emit(job.id, `${C.yellow}[artifacts]${C.reset} WI#${job.work_item_id} job #${job.id}: ${warningMsg}`);
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                attempt_id: attempt.id,
                event_type: EVENT_TYPES.JOB_ARTIFACT_SCOPE_WARNING,
                actor_type: EVENT_ACTORS.WORKER,
                message: warningMsg,
                event_json: JSON.stringify({ warnings: scopeWarnings.slice(0, 20) }),
              });
            }
          }
        }

        // -- Pre-execution snapshot for artifact-mode stale-file detection --
        let preManifestState = null;
        {
          const prePayload = worker.parsePayload(job);
          const preTaskMode = prePayload.task_mode || "code";
          if (isArtifactMode(preTaskMode) && prePayload.output_root) {
            const absRoot = path.resolve(worker.projectDir, prePayload.output_root);
            const pre = await buildManifestAsync(absRoot, absRoot);
            preManifestState = new Map(pre.files.map((file) => [file.path, {
              size: file.size,
              mtimeMs: file.mtimeMs,
              ext: file.ext,
            }]));
          }
        }

        // -- Dispatch to handler --
        log.info("worker", `Dispatching ${job.job_type} job #${job.id} "${shortJobTitleFromModule(job).slice(0, 60)}"`, { jobId: job.id, wiId: job.work_item_id, type: job.job_type, tier: effectiveTier, attempt: attemptCount, provider: executionProvider || undefined });
        const observationPayload = worker.parsePayload(job);
        recordObservation({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: attempt.id,
          observation_type: "attempt.start",
          summary: `${role} start (${modelName})`,
          detail: {
            title: job.title,
            provider: executionProvider || getProviderName(role),
            provider_pool: job._allowedProviders || [],
            provider_source: providerResolution.honoredPinnedProvider ? "job_pin" : "role_config",
            image_provider: imageRoute.provider || null,
            image_model: imageRoute.model || null,
            cwd: wtPath || job._dbReadRoot || worker.projectDir,
            worktree: wtPath || null,
            attempt: attemptCount,
            files_to_modify: observationPayload.files_to_modify || [],
            files_to_create: observationPayload.files_to_create || [],
          },
        });
        const roleColor = roleBrandColor(role);
        const roleLabel = role === "dev" ? "developer" : role;
        const providerTag = executionProvider ? ` ${C.dim}(${executionProvider})${C.reset}` : "";
        if (role !== "artificer" && !worker.display) {
          worker.emit(job.id, `${roleColor}[${roleLabel}]${C.reset} WI#${job.work_item_id} job #${job.id}: ${shortJobTitleFromModule(job).slice(0, 60)} ${C.dim}(${modelName})${C.reset}${providerTag}`);
        }
        if (worker.display) worker.display.updateWorkerTier(job.id, effectiveTier, attemptCount, executionProvider || null, modelName);
        // Wrap the whole role runner in observation context so side-effect
        // observations (ATLAS prefetches, git ops, hook writes) auto-tag with
        // this job_id instead of showing up as "#?" in the TUI. The inner
        // provider calls re-wrap with their own scope through providerClient.
        output = await runWithObservationContext(
          { work_item_id: job.work_item_id, job_id: job.id, attempt_id: attempt.id },
          () => worker._dispatch(job, effectiveTier, attemptCount, attempt.id, wrappedJob),
        );

        return await this.postExecution.handle({
          abortSignal: executeAbortController?.signal || null,
          attempt,
          attemptCount,
          branchName,
          effectiveTier,
          executionProvider,
          imageRoute,
          job,
          leaseToken,
          modelName,
          output,
          preManifestState,
          provider,
          providerResolution,
          resolveTierModel,
          role,
          startTime,
          wrappedJob,
          wtPath,
        });
      } catch (err) {
        worker._releasePendingSessionRecycleForJob(job.id);
        const killReason = killAbortReason(err, executeAbortController?.signal, worker._killReasons?.get(job.id));
        const killed = killReason != null;
        if (killed && !err._killReason) err._killReason = killReason;
        if (!killed && handleOneshotDemotedToPlanFromModule(worker, { attempt, err, job, leaseToken, startTime })) return;
        const scopePauseHandled = !killed && await handlePendingScopeApprovalPauseFromModule(worker, {
          attempt,
          job,
          startTime,
          wtPath,
        });
        if (scopePauseHandled) return;
        const partialHandled = await worker._handlePartialWorkFailure({
          attempt,
          attemptCount,
          err,
          job,
          leaseToken,
          output,
          signal: executeAbortController?.signal || null,
          startTime,
          wtPath,
        });
        if (partialHandled) return;
        await handleExecuteAttemptErrorFromModule(worker, {
          attempt,
          attemptCount,
          err,
          job,
          leaseToken,
          startTime,
          wtPath,
        }, {
          isProviderError: _isProviderError,
        });
      }
    } catch (outerErr) {
      handleCatastrophicExecuteErrorFromModule(worker, {
        job,
        leaseToken,
        outerErr,
        attemptId: currentAttemptId,
      });
    } finally {
      jobLease.stop();
      await this.finalizer.finalize({
        job,
        wtPath,
        currentAttemptId,
      });
    }
  }
}
