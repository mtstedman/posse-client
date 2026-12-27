import { allocationRepairJobs } from "../../../../verification/functions/sequence-drift.js";
import { getAllDependencies } from "../../../../queue/functions/dependencies.js";
import { inheritRequirementContracts } from "../../../../planning/functions/requirement-contract.js";
// lib/domains/worker/functions/helpers/verdicts/needs_replan.js

import { roleExecutionForBudget } from "../../../../settings/functions/repository-settings.js";
import {
  ACTIVE_LEASE_STATUSES,
  REPLAN_CANCELABLE_JOB_TYPES,
  REPLAN_TRIGGERS,
  STALE_CANCELABLE_JOB_STATUSES,
} from "../../../../../catalog/job.js";
import {
  isDeferredImplementationAssessmentJob,
  TERMINAL_JOB_STATUSES,
} from "../../../../queue/functions/common.js";
import {
  getWorkItem,
  getAttempts,
  hasImplementationAttempts,
  forceUpdateJobStatus,
  invalidateSessionLanesForWorkItem,
  listJobsByWorkItem,
  logEvent,
  runInTransaction,
  updateJobStatus,
} from "../../../../queue/functions/index.js";
import { parseJobPayload } from "../../../../queue/functions/payload.js";
import { assessorEvidenceSelectors } from "./fail.js";
import { cleanupArtifactDirs, wiScopeId } from "../../../../artifacts/functions/index.js";
import { C } from "../../../../../shared/format/functions/colors.js";
import { getMaxReplans } from "../../../../settings/functions/tunables.js";
import { readPlannerDispatchPolicy } from "../../../../planning/functions/planner-dispatch-policy.js";
import { describeCompilerRewrites } from "../../../../planning/functions/planner-task-provenance.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../../catalog/event.js";
import { collectBaselineTestDebt } from "../baseline-test-debt.js";
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../../../catalog/native-tools.js";
import { HUMAN_GATE_ACTIONS } from "../../../../../catalog/human-input.js";

function isLoopbackReplanJob(job) {
  if (!["research", "plan"].includes(job?.job_type)) return false;
  const payload = parseJobPayload(job);
  if (payload?._assessment_replan === true) return true;
  return job.job_type === "research" && /^Research \(replan\):/.test(job?.title || "");
}

function collectScopedFiles(payload = {}) {
  const files = [
    ...(Array.isArray(payload.files_to_modify) ? payload.files_to_modify : []),
    ...(Array.isArray(payload.files_to_create) ? payload.files_to_create : []),
    ...(Array.isArray(payload.files_to_delete) ? payload.files_to_delete : []),
    ...(Array.isArray(payload.must_modify) ? payload.must_modify : []),
  ];
  return [...new Set(files.map((file) => String(file || "").replace(/\\/g, "/").trim()).filter(Boolean))];
}

function latestCommitHashForJob(jobId) {
  try {
    const attempts = getAttempts(jobId);
    for (let i = attempts.length - 1; i >= 0; i--) {
      const hash = String(attempts[i]?.commit_hash || "").trim();
      if (hash) return hash;
    }
  } catch {
    return null;
  }
  return null;
}

export function handle(job, verdict, ctx) {
  const { emitLog: log, spawnedJobs, spawnFromAssessor, reasonBrief } = ctx;

  // Count direct planner cycles and legacy research cycles against the same cap.
  const MAX_REPLANS = getMaxReplans();
  const allJobs = listJobsByWorkItem(job.work_item_id);
  const replanCount = allJobs.filter(isLoopbackReplanJob).length;
  if (replanCount >= MAX_REPLANS && !ctx.humanApprovedReplan) {
    runInTransaction(() => {
      log(`${C.red}[assessor] WI#${job.work_item_id} hit replan limit (${replanCount}/${MAX_REPLANS}) - escalating to human${C.reset}`);
      const changed = typeof ctx.updateJobStatus === "function"
        ? ctx.updateJobStatus("waiting_on_review")
        : updateJobStatus(job.id, "waiting_on_review");
      if (!changed) return;
      invalidateSessionLanesForWorkItem(job.work_item_id, "assessor_needs_replan");
      const originalNeverExecuted = !hasImplementationAttempts(job.id);
      const escJob = spawnFromAssessor("failed", "human_input", {
        work_item_id: job.work_item_id,
        title: `Replan limit reached: ${job.title.slice(0, 60)}`,
        parent_job_id: job.id,
        priority: "urgent",
        model_tier: "cheap",
        payload_json: JSON.stringify({
          original_job_id: job.id,
          questions: [
            `WI#${job.work_item_id} has been replanned ${replanCount} times and the assessor wants another replan.\n` +
            `Reasons: ${verdict.reasons.join("; ")}\n` +
            (originalNeverExecuted
              ? "The implementation never executed. Replan, fail it, or explicitly waive execution; it cannot be passed as completed."
              : "The task may be fundamentally blocked or poorly scoped. How should we proceed?"),
          ],
          context: "Replan depth limit hit. Previous approaches keep failing assessment.",
          review_type: originalNeverExecuted ? "unexecuted_replan_recovery" : "pipeline_head_recovery",
          question_kind: originalNeverExecuted ? "unexecuted_replan_recovery" : "pipeline_head_recovery",
          choices: originalNeverExecuted
            ? WORK_ITEM_QUESTION_CHOICE_IDS.unexecuted_replan_recovery
            : HUMAN_GATE_ACTIONS.pipeline_head_recovery,
        }),
      });
      spawnedJobs.push(escJob);
      log(`${C.yellow}[assessor]${C.reset} spawned replan-limit review #${escJob.id}`);
    });
    return;
  }

  let changedJob = false;
  runInTransaction(() => {
    const changed = typeof ctx.updateJobStatus === "function"
      ? ctx.updateJobStatus("failed")
      : updateJobStatus(job.id, "failed");
    if (!changed) return;
    changedJob = true;
    invalidateSessionLanesForWorkItem(job.work_item_id, "assessor_needs_replan");
    log(`${C.yellow}[assessor] REPLAN${C.reset} WI#${job.work_item_id} job #${job.id}: ${job.title}${reasonBrief}`);

    // Cancel stale descendants from the old plan, including review-parked jobs.
    // Otherwise an old review gate can later requeue a superseded branch.
    const staleStatuses = new Set(STALE_CANCELABLE_JOB_STATUSES);
    const terminalStatuses = new Set(TERMINAL_JOB_STATUSES);
    const repair = verdict._sequence_drift
      ? allocationRepairJobs(job, allJobs, getAllDependencies()) : null;
    const preserved = row => repair && row.status === "queued" && !repair.has(row.id);
    const staleJobIds = new Set();
    let canceledCount = 0;
    for (const sib of allJobs) {
      if (
        staleStatuses.has(sib.status) && !preserved(sib)
        && REPLAN_CANCELABLE_JOB_TYPES.has(sib.job_type)
        && sib.id !== job.id
        // Replanning one sibling must not throw completed, disjoint work away.
        // Its retained WI lock serializes the pending assessment with any
        // replacement task that later targets the same path.
        && !isDeferredImplementationAssessmentJob(sib)
      ) {
        if (!forceUpdateJobStatus(sib.id, "canceled")) continue;
        staleJobIds.add(sib.id);
        canceledCount++;
        logEvent({
          job_id: sib.id,
          work_item_id: job.work_item_id,
          event_type: EVENT_TYPES.JOB_CANCELED_BY_REPLAN,
          actor_type: EVENT_ACTORS.ASSESSOR,
          message: `Canceled (stale plan) - replan triggered by job #${job.id}`,
        });
      }
    }
    for (const child of allJobs) {
      if (child.job_type !== "human_input") continue;
      if (!staleJobIds.has(child.parent_job_id)) continue;
      if (terminalStatuses.has(child.status)) continue;
      if (!forceUpdateJobStatus(child.id, "canceled")) continue;
      canceledCount++;
      logEvent({
        job_id: child.id,
        work_item_id: job.work_item_id,
        event_type: EVENT_TYPES.JOB_CANCELED_BY_REPLAN,
        actor_type: EVENT_ACTORS.ASSESSOR,
        message: `Canceled review gate for stale job #${child.parent_job_id} - replan triggered by job #${job.id}`,
      });
    }
    if (canceledCount > 0) {
      log(`${C.yellow}[assessor]${C.reset} WI#${job.work_item_id} canceled ${canceledCount} stale job(s)`);
    }

    const wi = getWorkItem(job.work_item_id);
    const wiTitle = (wi?.title || job.title).slice(0, 60);
    const originalPayload = parseJobPayload(job);
    const originalScopedFiles = collectScopedFiles(originalPayload);
    const originalCommitHash = latestCommitHashForJob(job.id);
    // The failed job is the compiled task; name what the compiler changed
    // from the planned one so the replan does not re-emit that shape.
    const compilerRewrites = describeCompilerRewrites(originalPayload._planner_task, {
      job_type: job.job_type,
      task_mode: originalPayload.task_mode || "code",
      title: job.title,
      needs_image_generation: originalPayload.needs_image_generation === true,
    });
    // An automatic replan is planner-led intake again: under planner
    // dispatch it runs at the configured planner tier and effort and may
    // dispatch research children, instead of the fixed standard/medium
    // budget the router path uses.
    const dispatchPolicy = readPlannerDispatchPolicy();
    // Planner test commands this work item already found failing at baseline.
    const baselineTestDebt = collectBaselineTestDebt([job, ...allJobs.filter((sibling) => sibling.id !== job.id)]);
    const replanJob = spawnFromAssessor("failed", "plan", {
      work_item_id: job.work_item_id,
      title: `Replan: ${wiTitle}`,
      parent_job_id: job.id,
      priority: job.priority,
      ...(dispatchPolicy.enabled
        ? { model_tier: dispatchPolicy.plannerModelTier, reasoning_effort: dispatchPolicy.plannerReasoningEffort }
        : roleExecutionForBudget("plan")),
      payload_json: JSON.stringify({
        ...inheritRequirementContracts(originalPayload),
        _is_loopback: true,
        _assessment_replan: true,
        replan_trigger: ctx.replanTrigger || verdict._automatic_replan_reason || REPLAN_TRIGGERS.ASSESSOR,
        ...(dispatchPolicy.enabled ? { planner_dispatch: true } : {}),
        replan_reason: verdict.reasons.join("\n"),
        ...(typeof verdict._replan_block_context === "string" && verdict._replan_block_context.trim()
          ? { block_context: verdict._replan_block_context }
          : {}),
        // The assessor's cited selectors sit in this job's ancestry; naming
        // them lets the replan planner open the defect lines instead of
        // rediscovering them from prose.
        assessment_evidence_selectors: assessorEvidenceSelectors(verdict._assessor_claims),
        original_job_id: job.id,
        original_job_type: job.job_type,
        original_task_mode: originalPayload.task_mode || "code",
        original_title: job.title,
        original_task_spec: originalPayload.task_spec || originalPayload.instructions || "",
        original_success_criteria: Array.isArray(originalPayload.success_criteria) ? originalPayload.success_criteria : [],
        ...(compilerRewrites.length > 0 ? { compiler_rewrites: compilerRewrites } : {}),
        test_command: originalPayload.test_command || null,
        ...(baselineTestDebt.length > 0 ? { baseline_test_debt: baselineTestDebt } : {}),
        retained_work: allJobs
          .filter((sibling) => sibling.id !== job.id
            && ["dev", "fix", "artificer", "promote"].includes(sibling.job_type)
            && (sibling.status === "succeeded" || isDeferredImplementationAssessmentJob(sibling)))
          .map((sibling) => ({
            job_id: sibling.id,
            job_type: sibling.job_type,
            title: sibling.title,
            status: sibling.status,
            assessment_state: sibling.assessment_state,
            scoped_files: collectScopedFiles(parseJobPayload(sibling)),
          })),
        // Sibling work this replan canceled is not done. Its scope and
        // verification command are what the replacement must still cover.
        superseded_work: allJobs
          .filter((sibling) => staleJobIds.has(sibling.id)
            && ["dev", "fix", "artificer", "promote"].includes(sibling.job_type))
          .map((sibling) => {
            const siblingPayload = parseJobPayload(sibling);
            return {
              job_id: sibling.id,
              job_type: sibling.job_type,
              title: sibling.title,
              scoped_files: collectScopedFiles(siblingPayload),
              ...(siblingPayload.test_command ? { test_command: siblingPayload.test_command } : {}),
            };
          }),
        // Sibling work still running is neither retained nor canceled; without
        // it the replan re-plans that scope blind to the work under way.
        in_flight_work: allJobs
          .filter((sibling) => sibling.id !== job.id
            && ["dev", "fix", "artificer", "promote"].includes(sibling.job_type)
            && (ACTIVE_LEASE_STATUSES.includes(sibling.status) || preserved(sibling)))
          .map((sibling) => {
            const siblingPayload = parseJobPayload(sibling);
            return {
              job_id: sibling.id,
              job_type: sibling.job_type,
              title: sibling.title,
              status: sibling.status,
              scoped_files: collectScopedFiles(siblingPayload),
              ...(siblingPayload.test_command ? { test_command: siblingPayload.test_command } : {}),
            };
          }),
        original_commit_hash: originalCommitHash,
        original_scoped_files: originalScopedFiles,
        wi_branch_name: wi?.branch_name || null,
        wi_merge_base_hash: null,
      }),
    });
    spawnedJobs.push(replanJob);
    log(`${C.yellow}[assessor]${C.reset} spawned replan #${replanJob.id}`);
  });
  if (!changedJob) return;
  try { cleanupArtifactDirs(wiScopeId(job.work_item_id), null, { keepArtifacts: true }); }
  catch { /* best effort */ }
}
