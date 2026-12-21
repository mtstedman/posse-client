import { subRepositoryAtlasConfig } from "./sub-repository-atlas.js";
import { preservedResumePaths } from "./preserved-work-resume.js";
import { emitDiagnostic } from "../../../../shared/telemetry/functions/diagnostic-logging.js";
import { log } from "../../../../shared/telemetry/functions/logging/logger.js";
import { parkDirtyWorktreeRecovery } from "./dirty-worktree-recovery.js";
import { settleWorktreeLockTimeout } from "./worktree-lock-recovery.js";
import { attachWorktreeAtlas, deferAtlasJoinAfterQueueBusy, isAtlasJoinQueueBusy } from "./worktree-atlas-join.js";
import { DIRTY_WORKTREE_RECOVERY_ERROR, DIRTY_WORKTREE_RECOVERY_KEY, PRESERVED_WORK_RESUME_KEY } from "../../../../catalog/human-input.js";
// lib/domains/worker/functions/helpers/worktree-lifecycle.js
//
// Worktree lifecycle helpers extracted from worker.js: setup/recovery,
// creatable-file priming, and terminal cleanup.

import fs from "fs";
import path from "path";
import { C } from "../../../../shared/format/functions/colors.js";
import { slugify } from "../../../../shared/format/functions/slug.js";
import { recordWaitingLaneTelemetry } from "../../../observability/functions/waiting-lane-telemetry.js";
import { cleanupArtifactDirsAsync, isArtifactMode, contextDir, wiScopeId } from "../../../artifacts/functions/index.js";
import { TERMINAL_WORK_ITEM_STATUSES } from "../../../queue/functions/common.js";
import { SETUP_DEFERRED_BEHIND_KEY, SETUP_DEFERRED_SINCE_KEY, setupDeferredBehindLiveSibling } from "../../../queue/functions/file-locks.js";
import { clearWaitingLanePreparedAssetProof, completeAttempt, crossWiSyncSourceRejection, getJob, getWaitingLanePreparation, getWorkItem, incrementAndCreateAttempt, logEvent, setJobError, recordWorkItemBranchReset, setWorkItemBranch, poisonWaitingLanePreparation, retireWaitingLanePreparation, rollbackPendingCrossWiSyncHandoffsForJob, storeArtifact, updateJobPayload } from "../../../queue/functions/index.js";

const TERMINAL_WORK_ITEM_STATUS_SET = new Set(TERMINAL_WORK_ITEM_STATUSES);
const SETUP_DEFER_NOTICE_INTERVAL_MS = 30_000;
const SETUP_DEFER_RETRY_DELAY_MS = 30_000;
const SETUP_TRANSIENT_INFRA_RETRY_DELAY_MS = 5_000;
const MAX_SETUP_TRANSIENT_INFRA_RETRIES = 3;
// Debounce cache for setup-deferral notices, keyed wi:job:phase → last-emit
// ms. Bounded: once it exceeds 1000 entries, shouldEmitSetupDeferNotice
// evicts entries idle for 4× the notice interval. Stale entries are harmless
// (a finished job's key is simply never consulted again).
const setupDeferNoticeLastSeen = new Map();
import { WORKTREE_JOB_TYPES, DEV_ROLE_JOB_TYPES } from "../../../../catalog/job.js";
import { jobNeedsGitWorktreeAsync } from "../../../git/functions/policy.js";
import { disposeWorkItemAtlasGraph } from "../../../integrations/functions/atlas.js";
import { atlasRuntimeDisabledReasonForRepo } from "../execution/atlas-warm-job.js";
import { emitDevLeased as emitAtlasV2DevLeased, emitWiCleanup as emitAtlasV2WiCleanup, isAtlasV2EmissionEnabled } from "../../../atlas/classes/v2/PipelineHooks.js";
import { classifyDirtyWorktreeAsync, configureWorktreeScopeAsync, gitWorktreeAddAsync, isMergeInProgressAsync, mergeTargetIntoWorktreeAsync, resolveTargetBranchAsync, safeSnapshotAndRemoveWorktreeAsync, snapshotAndResetDirtyWorktreeAsync, withWorktreeLockAsync, worktreePathAsync } from "../../../git/functions/worktree.js";
import { gitCurrentHashAsync, gitExecAsync } from "../../../git/functions/utils.js";
import { isAbortError, yieldNow } from "../../../runtime/functions/yield.js";
import { finalizePrepTrace, startPrepTrace, withPhase } from "./prep-telemetry.js";
import { isTransientCommitInfraFailure } from "./commit-infra.js";
import { isIterativeWorkItemActive } from "../../../planning/functions/state.js";
import { activeLiveSiblingWriteLocks, siblingLockSummary } from "../../../queue/functions/sibling-locks.js";
import { withBranchLockAsync } from "../../../git/functions/worktree-locks.js";
import { removePreparedWorktreeIfSafeAsync } from "../../../git/functions/prepared-worktree-recovery.js";
import { tombstoneWaitingLanePreparationForCleanup } from "../../../git/functions/waiting-lane-cleanup.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { clearActiveWorktreeSentinel, isSentinelProcessAlive, readActiveWorktreeSentinel, sentinelHasOtherLiveJob, sentinelJobStillActive, writeActiveWorktreeSentinel } from "./worktree-sentinel.js";
import { classifyIgnorableSetupDirty, inspectIgnorableSetupDirty, isRuntimeResidualPath, normalizeRepoPath, parsePorcelainEntries, payloadExplicitlyClaimsPath, snapshotAndResetSetupBlockingPathsAsync, reusedWorktreeDirtAsync, targetedSetupDirtyRecoveryEligible, unfinishedSiblingDirtyLocks } from "./worktree-dirty-classification.js";
import { linkFailedAttemptSnapshot } from "./failed-attempt-recovery.js";
import { linkSiblingDirtyRecoverySnapshot } from "./sibling-dirty-recovery.js";
import { jobHasSetupCleanupPrecedence, nextTransientSetupRetryPayload, transientSetupRetryCountFromPayload } from "./worktree-setup-policy.js";
import { pendingCrossWiFileSyncs } from "./cross-wi-sync.js";
import { isReviewedTransfer, reviewedTransfers } from "../../../queue/functions/reviewed-handoff-records.js";
import { applyReviewedFileTransfers, guardReviewedTransferSetup, guardReviewedWorktreeReuse } from "./reviewed-file-sync.js";
import { retireSettledReviewedRefs } from "../../../git/functions/reviewed-source-merge.js";
import { refreshSettledReviewedTargetAsync } from "./reviewed-target-refresh.js";
import { tryActivateWaitingLaneForJobAsync } from "./waiting-lane-activation.js";
import { mountJobSubRepositoriesAsync } from "./sub-repository-workspace.js";

// Re-exported for external importers (Worker.js, tests) that previously
// imported these sentinel helpers from this module before the extraction into
// worktree-sentinel.js.
export {
  clearActiveWorktreeSentinel,
  readActiveWorktreeSentinel,
  writeActiveWorktreeSentinel,
} from "./worktree-sentinel.js";

async function branchTargetMergeNeedAsync(projectDir, branchName, targetBranch, { signal = null } = {}) {
  try {
    // One ancestry probe replaces the former four-process staleness report.
    // The native merge remains the authoritative mutation/result contract.
    await gitExecAsync(["merge-base", "--is-ancestor", targetBranch, branchName], projectDir, { signal });
    return {
      ok: true,
      status: "fresh",
      branch: branchName,
      target_branch: targetBranch,
      needs_rebase: false,
      message: `${branchName} is fresh against ${targetBranch}`,
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    const status = Number.isInteger(err?.status) ? err.status : err?.code;
    if (status === 1) {
      return {
        ok: true,
        status: "stale",
        branch: branchName,
        target_branch: targetBranch,
        needs_rebase: true,
        message: `${branchName} is behind ${targetBranch}; target merge needed before dev`,
      };
    }
    return {
      ok: false,
      status: "unknown",
      branch: branchName,
      target_branch: targetBranch,
      needs_rebase: null,
      message: `branch staleness unknown (${err?.message?.split?.("\n")?.[0] || err})`,
    };
  }
}

function logTerminalCleanupFailure(worker, wi, wtDir, message, extra = {}) {
  logEvent({
    work_item_id: wi.id,
    event_type: EVENT_TYPES.WORKTREE_CLEANUP_FAILED,
    actor_type: EVENT_ACTORS.WORKER,
    message,
    event_json: JSON.stringify({
      worktree_path: wtDir,
      branch: wi.branch_name || null,
      ...extra,
    }),
  });
  if (!worker.display && !worker.silent) {
    console.log(`${C.yellow}[system] WI#${wi.id} ${message}${C.reset}`);
  }
}

function transientSetupRetryCount(worker, job) {
  try {
    return transientSetupRetryCountFromPayload(worker.parsePayload(job) || {});
  } catch {
    return 0;
  }
}

function bumpTransientSetupRetry(worker, job) {
  const payload = nextTransientSetupRetryPayload(worker.parsePayload(job) || {});
  const next = payload._transient_infra_retries.worktree_setup;
  updateJobPayload(job.id, JSON.stringify(payload));
  return next;
}

function logToleratedUntrackedResidual(worker, job, wi, residuals, phase) {
  const paths = residuals.paths || [];
  const runtimePaths = paths.filter(isRuntimeResidualPath);
  const visiblePaths = paths.filter((entry) => !isRuntimeResidualPath(entry));
  const visibleEntries = (residuals.entries || []).filter((entry) => !isRuntimeResidualPath(entry.path));
  const runtimeOnly = paths.length > 0 && visiblePaths.length === 0;
  const preview = visiblePaths.slice(0, 10).join(", ");
  const more = visiblePaths.length > 10 ? " ..." : "";
  if (!runtimeOnly) {
    worker.emit(job.id, `${C.dim}[system] WI#${wi.id} leaving ${visiblePaths.length} out-of-scope untracked residual(s) for terminal cleanup${preview ? `: ${preview}${more}` : ""}${C.reset}`);
  }
  logEvent({
    work_item_id: wi.id,
    job_id: job.id,
    event_type: EVENT_TYPES.WORKTREE_UNTRACKED_RESIDUAL_TOLERATED,
    actor_type: EVENT_ACTORS.WORKER,
    message: runtimeOnly
      ? `Ignored ${runtimePaths.length} runtime residual(s) during setup`
      : `Leaving ${visiblePaths.length} out-of-scope untracked residual(s) for terminal cleanup`,
    event_json: JSON.stringify({
      phase,
      paths: visiblePaths.slice(0, 100),
      entries: visibleEntries.slice(0, 100),
      runtime_paths: runtimePaths.slice(0, 100),
      runtime_only: runtimeOnly,
    }),
  });
}

function logSiblingSetupDirtyReuse(worker, job, wi, dirty, phase) {
  const entries = dirty.siblingEntries || [];
  if (entries.length === 0) return;
  const preview = entries.slice(0, 5).map((entry) => `${entry.path} by #${entry.job_id || "?"}`).join(", ");
  const more = entries.length > 5 ? " ..." : "";
  const message = `Reused worktree with ${entries.length} sibling-owned dirty path(s): ${preview}${more}`;
  worker.emit(job.id, `${C.yellow}[scope-sibling] WI#${wi.id} ${message}${C.reset}`);
  logEvent({
    work_item_id: wi.id,
    job_id: job.id,
    event_type: EVENT_TYPES.JOB_SCOPE_SIBLING_DIRTY_SKIPPED,
    actor_type: EVENT_ACTORS.WORKER,
    message,
    event_json: JSON.stringify({
      phase,
      visible: true,
      entries: entries.slice(0, 20),
    }),
  });
}

function markCrossWiSyncsApplied(job, payload, appliedSyncs) {
  const normalizedSyncs = appliedSyncs
    .map((entry) => Object.assign(entry, {
      path: normalizeRepoPath(entry?.sync?.path ?? entry?.path),
      source_work_item_id: Number(entry?.sync?.source_work_item_id ?? entry?.source_work_item_id),
      source_branch: String(entry?.sync?.source_branch ?? entry?.source_branch ?? "").trim(),
    }))
    .filter((entry) => entry.path);
  const applied = new Set(normalizedSyncs.map((entry) => entry.path));
  const remaining = (Array.isArray(payload._cross_wi_file_syncs) ? payload._cross_wi_file_syncs : [])
    .filter((entry) => !applied.has(normalizeRepoPath(entry?.path)));
  if (remaining.length > 0) payload._cross_wi_file_syncs = remaining;
  else delete payload._cross_wi_file_syncs;

  const priorApplied = Array.isArray(payload._cross_wi_file_syncs_applied)
    ? payload._cross_wi_file_syncs_applied
    : [];
  const appliedByIdentity = new Map(priorApplied.map((entry) => [
    `${Number(entry?.source_work_item_id)}:${normalizeRepoPath(entry?.path)}`,
    entry,
  ]));
  for (const entry of normalizedSyncs) {
    const reconciledFields = [];
    if (entry.change_kind === "delete") {
      for (const field of ["files_to_modify", "must_modify"]) {
        if (!Array.isArray(payload[field])) continue;
        const before = payload[field];
        const after = before.filter((value) => normalizeRepoPath(value) !== entry.path);
        if (after.length !== before.length) {
          payload[field] = after;
          reconciledFields.push(field);
        }
      }
    }
    entry.reconciled_fields = reconciledFields;
    appliedByIdentity.set(`${entry.source_work_item_id}:${entry.path}`, {
      path: entry.path,
      source_work_item_id: entry.source_work_item_id,
      source_branch: entry.source_branch,
      change_kind: entry.change_kind || "update",
      reconciled_fields: reconciledFields,
      applied_at: new Date().toISOString(),
    });
  }
  payload._cross_wi_file_syncs_applied = [...appliedByIdentity.values()];
  const payloadJson = JSON.stringify(payload);
  updateJobPayload(job.id, payloadJson);
  job.payload_json = payloadJson;
  return normalizedSyncs;
}

async function assertCrossWiSyncSourceBranchAsync(sourceBranch, projectDir, { signal = null } = {}) {
  try {
    await gitExecAsync(["rev-parse", "--verify", `${sourceBranch}^{commit}`], projectDir, { signal });
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new Error(`Cross-WI sync source branch missing: ${sourceBranch}`);
  }
}

async function gitObjectHashAsync(cwd, ref, repoPath, { signal = null } = {}) {
  try {
    const out = await gitExecAsync(["rev-parse", `${ref}:./${repoPath}`], cwd, { signal });
    return String(out || "").trim() || null;
  } catch (err) {
    if (isAbortError(err)) throw err;
    return null;
  }
}

async function gitLsFilesIncludesPathAsync(cwd, repoPath, { signal = null } = {}) {
  const out = await gitExecAsync(["ls-files", "-z", "--", repoPath], cwd, { signal });
  return String(out || "").split("\0").filter(Boolean).includes(repoPath);
}

// A handoff copy is only safe while the target branch still holds the path at
// its merge-base content. If the target committed its own changes to the path
// after the handoff was prepared, checking out the source version would
// silently discard those commits — the caller must skip the copy and let the
// recorded cross-WI merge dependency resolve the overlap at merge time.
async function crossWiSyncTargetGuardAsync(wtPath, sync, { signal = null } = {}) {
  const headObject = await gitObjectHashAsync(wtPath, "HEAD", sync.path, { signal });
  const sourceObject = await gitObjectHashAsync(wtPath, sync.source_branch, sync.path, { signal });
  if (headObject === sourceObject && headObject != null) {
    return { clobbers: false, head_object: headObject, source_object: sourceObject, base_object: null, merge_base: null };
  }
  let mergeBase = null;
  try {
    mergeBase = String(await gitExecAsync(["merge-base", "HEAD", sync.source_branch], wtPath, { signal }) || "").trim() || null;
  } catch (err) {
    if (isAbortError(err)) throw err;
  }
  const baseObject = mergeBase ? await gitObjectHashAsync(wtPath, mergeBase, sync.path, { signal }) : null;
  if (headObject == null && sourceObject == null) {
    if (baseObject == null && await gitLsFilesIncludesPathAsync(wtPath, sync.path, { signal })) {
      throw new Error(`Cross-WI sync could not resolve tracked path in HEAD or ${sync.source_branch}: ${sync.path}`);
    }
    return {
      clobbers: false,
      head_object: null,
      source_object: null,
      base_object: baseObject,
      merge_base: mergeBase,
      absent_in_both_refs: true,
    };
  }
  return {
    clobbers: headObject !== baseObject,
    head_object: headObject,
    source_object: sourceObject,
    base_object: baseObject,
    merge_base: mergeBase,
  };
}

function recordWorktreeSetupFailureAttempt(job, leaseToken, message) {
  const created = incrementAndCreateAttempt(job.id, leaseToken, "system", "worktree-setup", null, { setupOnly: true });
  if (!created?.attempt?.id) return null;
  completeAttempt(created.attempt.id, {
    status: "failed",
    error_text: message,
    notes: "Git worktree setup failed before provider execution.",
  });
  return created;
}

function worktreeLockTimeoutInfo(error) {
  const text = [error?.message, error?.stderr].filter(Boolean).join("\n");
  if (!/Timed out waiting for worktree lock/i.test(text)) return { timeout: false };
  const match = text.match(/Timed out waiting for worktree lock:\s*([^\r\n]+)/i)
    || text.match(/([^\s"'`]*worktree-locks[\\/][^\s"'`]+\.lock)/i);
  const lockPath = match?.[1] ? String(match[1]).trim() : null;
  let lockStat = null;
  if (lockPath) {
    try {
      const stat = fs.statSync(lockPath);
      lockStat = {
        exists: true,
        mtime: stat.mtime.toISOString(),
        age_ms: Math.max(0, Date.now() - stat.mtimeMs),
        size: stat.size,
      };
    } catch {
      lockStat = { exists: false };
    }
  }
  return { timeout: true, lockPath, lockStat };
}

function activeSiblingSetupError(locks = []) {
  const err = new Error(`Worktree setup deferred; ${locks.length} same-WI job lock(s) still active`);
  err.code = "WORKTREE_ACTIVE_SIBLING_LOCKS";
  err.deferWorktreeCleanup = true;
  err.siblingLocks = locks;
  return err;
}

function shouldEmitSetupDeferNotice(job, wi, phase, nowMs = Date.now()) {
  const key = `${wi?.id ?? job?.work_item_id ?? "?"}:${job?.id ?? "?"}:${phase || "setup"}`;
  const last = Number(setupDeferNoticeLastSeen.get(key) || 0);
  if (last > 0 && nowMs - last < SETUP_DEFER_NOTICE_INTERVAL_MS) return false;
  setupDeferNoticeLastSeen.set(key, nowMs);
  if (setupDeferNoticeLastSeen.size > 1000) {
    for (const [entryKey, seenAt] of setupDeferNoticeLastSeen) {
      if (nowMs - Number(seenAt || 0) > SETUP_DEFER_NOTICE_INTERVAL_MS * 4) {
        setupDeferNoticeLastSeen.delete(entryKey);
      }
    }
  }
  return true;
}

function deferSetupIfLiveSiblingLocks(worker, job, wi, phase, locks = null) {
  const siblingLocks = locks || activeLiveSiblingWriteLocks(job);
  if (siblingLocks.length === 0) return;
  const summary = siblingLockSummary(siblingLocks);
  if (shouldEmitSetupDeferNotice(job, wi, phase)) {
    worker.emit(job.id, `${C.dim}[system] WI#${wi.id} worktree setup deferred during ${phase}; ${siblingLocks.length} same-WI lock(s) active${summary ? ` (${summary})` : ""}${C.reset}`);
    logEvent({
      work_item_id: wi.id,
      job_id: job.id,
      event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Deferred setup ${phase}; ${siblingLocks.length} same-WI job lock(s) still active`,
      event_json: JSON.stringify({
        phase,
        locks: siblingLocks.slice(0, 20),
      }),
    });
  }
  throw activeSiblingSetupError(siblingLocks);
}

async function rollbackCrossWiSyncPathsAsync(wtPath, paths = [], { signal = null } = {}) {
  const uniquePaths = [...new Set(paths.map(normalizeRepoPath).filter(Boolean))];
  if (uniquePaths.length === 0) return;
  try { await gitExecAsync(["reset", "HEAD", "--", ...uniquePaths], wtPath, { signal }); } catch (err) { if (isAbortError(err)) throw err; }
  for (const repoPath of uniquePaths) {
    try {
      await gitExecAsync(["checkout", "HEAD", "--", repoPath], wtPath, { signal });
    } catch (err) {
      if (isAbortError(err)) throw err;
      try { await gitExecAsync(["rm", "--ignore-unmatch", "--", repoPath], wtPath, { signal }); } catch (rmErr) { if (isAbortError(rmErr)) throw rmErr; }
      try { await gitExecAsync(["clean", "-fd", "--", repoPath], wtPath, { signal }); } catch (cleanErr) { if (isAbortError(cleanErr)) throw cleanErr; }
    }
  }
  const status = await gitExecAsync(["status", "--porcelain", "--", ...uniquePaths], wtPath, { signal });
  if (String(status || "").trim()) {
    const dirtyPaths = status.split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    const preview = dirtyPaths.slice(0, 10).join(", ");
    const more = dirtyPaths.length > 10 ? " ..." : "";
    throw new Error(`Cross-WI sync rollback left dirty path(s): ${preview}${more}`);
  }
}

// A sync prepared before work items were ordered (NEW-H5) must not copy
// content whose source failed or was rejected since: drop it with the merge
// dependency it recorded, so this work item neither carries the edits nor
// waits on their merge. For dev and fix jobs, a source that merged meanwhile
// (the job waited for it in the work-item order) is already on the target
// this setup merged in, and its branch may be gone.
function dropRejectedCrossWiFileSyncs(worker, job) {
  const fresh = getJob(job.id) || job;
  const mergesTarget = DEV_ROLE_JOB_TYPES.has(job.job_type);
  const syncSourceReason = (sync) => {
    if (mergesTarget && getWorkItem(sync.source_work_item_id)?.merge_state === "merged") return "upstream_merged";
    return crossWiSyncSourceRejection(sync.source_work_item_id, sync.path, sync.lock_kind);
  };
  const rejected = pendingCrossWiFileSyncs(worker.parsePayload(fresh)).filter((entry) => !isReviewedTransfer(entry))
    .map((sync) => ({ sync, reason: syncSourceReason(sync) }))
    .filter((entry) => entry.reason);
  if (rejected.length === 0) return;
  for (const reason of new Set(rejected.map((entry) => entry.reason))) {
    const keys = new Set(rejected
      .filter((entry) => entry.reason === reason)
      .map(({ sync }) => `${sync.source_work_item_id}:${sync.path}`));
    rollbackPendingCrossWiSyncHandoffsForJob(job.id, `cross_wi_sync_dropped_${reason}`, {
      filter: (sync) => keys.has(`${sync.source_work_item_id}:${normalizeRepoPath(sync.path)}`),
    });
  }
  job.payload_json = (getJob(job.id) || fresh).payload_json;
  for (const { sync, reason } of rejected) {
    worker.emit(job.id, `${C.yellow}[system] WI#${job.work_item_id} dropped cross-WI sync of ${sync.path} from WI#${sync.source_work_item_id} (${reason}); it edits the path from its own branch${C.reset}`);
  }
}

export async function applyPendingCrossWiFileSyncsAsync(worker, job, wtPath, { signal = null } = {}) {
  if (!wtPath) return;
  await applyReviewedFileTransfers(worker, job, wtPath, { signal });
  dropRejectedCrossWiFileSyncs(worker, job);
  const payload = worker.parsePayload(job);
  const syncs = pendingCrossWiFileSyncs(payload).filter((entry) => !isReviewedTransfer(entry));
  if (syncs.length === 0) return;
  if (await isMergeInProgressAsync(wtPath, { signal })) {
    throw new Error("Cannot apply cross-WI file sync while merge conflicts are pending");
  }

  const skippedSyncs = [];
  const appliedSyncs = [];
  await withWorktreeLockAsync(wtPath, worker.projectDir, async () => {
    const branchName = String(await gitExecAsync(["branch", "--show-current"], wtPath, { signal }) || "").trim();
    const runSync = async () => {
      const paths = [];
      const copiedPaths = [];
      const headBeforeSync = await gitCurrentHashAsync(wtPath, { signal });
      try {
        for (const sync of syncs) {
          if (!payloadExplicitlyClaimsPath(payload, sync.path)) {
            throw new Error(`Cross-WI sync path is outside this job's explicit file scope: ${sync.path}`);
          }
          const preStatus = await gitExecAsync(["status", "--porcelain", "--", sync.path], wtPath, { signal });
          if (String(preStatus || "").trim()) {
            throw new Error(`Cross-WI sync path is dirty before sync: ${sync.path}`);
          }
          await assertCrossWiSyncSourceBranchAsync(sync.source_branch, worker.projectDir, { signal });
          const guard = await crossWiSyncTargetGuardAsync(wtPath, sync, { signal });
          if (guard.clobbers) {
            skippedSyncs.push({ sync, guard });
            continue;
          }
          const changeKind = guard.source_object == null && guard.base_object != null
            ? "delete"
            : guard.source_object === guard.base_object
              ? "unchanged"
              : "update";
          appliedSyncs.push({ sync, guard, change_kind: changeKind });
          paths.push(sync.path);
          if (guard.source_object != null) {
            await gitExecAsync(["checkout", sync.source_branch, "--", sync.path], wtPath, { signal });
            copiedPaths.push(sync.path);
          } else {
            // git rm stages the deletion itself; the path is gone from both
            // index and worktree afterwards, so a later `git add` on it fatals.
            await gitExecAsync(["rm", "--ignore-unmatch", "--", sync.path], wtPath, { signal });
          }
        }

        const status = paths.length > 0
          ? await gitExecAsync(["status", "--porcelain", "--", ...paths], wtPath, { signal })
          : "";
        if (String(status || "").trim()) {
          if (copiedPaths.length > 0) {
            await gitExecAsync(["add", "--", ...copiedPaths], wtPath, { signal });
          }
          const headBeforeCommit = await gitCurrentHashAsync(wtPath, { signal });
          if (headBeforeCommit && headBeforeSync && headBeforeCommit !== headBeforeSync) {
            const err = new Error(`Branch HEAD moved during cross-WI sync (${headBeforeSync.slice(0, 12)} -> ${headBeforeCommit.slice(0, 12)}); refusing stale commit`);
            err.code = "BRANCH_HEAD_MOVED";
            throw err;
          }
          await gitExecAsync(["commit", "-m", `posse: sync cross-WI file handoff for job #${job.id}`], wtPath, { signal });
        }
      } catch (err) {
        if (isAbortError(err)) throw err;
        try {
          await rollbackCrossWiSyncPathsAsync(wtPath, paths, { signal });
        } catch (rollbackErr) {
          rollbackErr.cause = err;
          throw rollbackErr;
        }
        throw err;
      }

      // Skipped syncs are cleared from the pending list too: the target's own
      // content is deliberately kept, and retrying the copy later would still
      // clobber it. The cross-WI merge dependency stays recorded.
      markCrossWiSyncsApplied(job, payload, [
        ...appliedSyncs,
        ...skippedSyncs.map(({ sync, guard }) => ({ sync, guard, change_kind: "skipped" })),
      ]);
    };
    if (branchName && branchName !== "HEAD") {
      await withBranchLockAsync(wtPath, branchName, worker.projectDir, runSync, { signal });
    } else {
      await runSync();
    }
  }, { signal });
  const skippedPathSet = new Set(skippedSyncs.map((entry) => entry.sync.path));
  for (const sync of syncs) {
    if (skippedPathSet.has(sync.path)) continue;
    const applied = appliedSyncs.find((entry) => entry.sync.path === sync.path);
    if (applied?.change_kind === "delete") {
      worker.emit(job.id, `${C.cyan}[system] WI#${job.work_item_id} accepted upstream deletion of ${sync.path} from WI#${sync.source_work_item_id}; removed stale modify authority${C.reset}`);
    }
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.WORK_ITEM_CROSS_WI_FILE_SYNC_APPLIED,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Synced ${sync.path} from WI#${sync.source_work_item_id} before editing`,
      event_json: JSON.stringify({
        source_work_item_id: sync.source_work_item_id,
        source_branch: sync.source_branch,
        path: sync.path,
        change_kind: applied?.change_kind || "update",
        reconciled_fields: applied?.reconciled_fields || [],
      }),
    });
  }
  for (const { sync, guard } of skippedSyncs) {
    worker.emit(job.id, `${C.yellow}[system] WI#${job.work_item_id} kept its own ${sync.path}; skipped cross-WI copy from WI#${sync.source_work_item_id} (target branch changed the path since handoff)${C.reset}`);
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.WORK_ITEM_CROSS_WI_FILE_SYNC_SKIPPED,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Skipped cross-WI sync of ${sync.path} from WI#${sync.source_work_item_id}; target branch has newer changes to the path`,
      event_json: JSON.stringify({
        source_work_item_id: sync.source_work_item_id,
        source_branch: sync.source_branch,
        path: sync.path,
        head_object: guard.head_object,
        source_object: guard.source_object,
        base_object: guard.base_object,
        merge_base: guard.merge_base,
      }),
    });
  }
}

export async function completePendingCrossWiFileSyncsAsync(worker, job, wtPath, { signal = null } = {}) {
  if (!wtPath) return null;
  const fresh = getJob(job.id) || job;
  if (pendingCrossWiFileSyncs(worker.parsePayload(fresh)).length === 0) return null;
  job.payload_json = fresh.payload_json;
  const before = await gitCurrentHashAsync(wtPath, { signal });
  await applyPendingCrossWiFileSyncsAsync(worker, job, wtPath, { signal });
  if (pendingCrossWiFileSyncs(worker.parsePayload(getJob(job.id) || job)).length > 0) {
    throw new Error("Required cross-WI file synchronization remains incomplete");
  }
  const hash = await gitCurrentHashAsync(wtPath, { signal });
  return { before, hash, changed: before !== hash };
}

function deferTerminalCleanupIfActiveWork(wi, wtDir) {
  const siblingLocks = activeLiveSiblingWriteLocks({ work_item_id: wi.id });
  const sentinel = readActiveWorktreeSentinel(wtDir);
  let sentinelBlocks = sentinel?.payload?.jobId != null
    && isSentinelProcessAlive(sentinel.payload) === true;
  if (sentinelBlocks && !sentinelJobStillActive(sentinel.payload)) {
    // The sentinel pid is this orchestrator process (workers run in-process),
    // so pid liveness cannot distinguish "job still using the worktree" from
    // "job finished but its finally block has not cleared the sentinel yet".
    // The queue is authoritative: a terminal job no longer owns the worktree.
    clearActiveWorktreeSentinel(wtDir, { jobId: sentinel.payload.jobId, sentinelPath: sentinel.sentinelPath });
    sentinelBlocks = false;
  }
  if (siblingLocks.length === 0 && !sentinelBlocks) return false;
  logEvent({
    work_item_id: wi.id,
    event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
    actor_type: EVENT_ACTORS.WORKER,
    message: `Deferred terminal worktree cleanup; ${siblingLocks.length} same-WI job lock(s) active${sentinelBlocks ? " and active sentinel present" : ""}`,
    event_json: JSON.stringify({
      locks: siblingLocks.slice(0, 20),
      sentinel: sentinel?.payload || null,
    }),
  });
  return true;
}

export function disableWorkItemAtlas(job) {
  job._atlasConfig = null;
  job._atlasGraphDbPath = null;
  job._atlasDisabledForWorkItem = true;
}

export async function setUpWorktreeForJobAsync(worker, job, leaseToken, { signal = null } = {}) {
  // The catalog is the authoritative coarse boundary. Avoid invoking the
  // key-gated native Git policy for jobs that can never own a worktree; the
  // native method only needs to resolve the finer task-mode policy within
  // this eligible subset.
  if (!WORKTREE_JOB_TYPES.has(job?.job_type)) {
    return { ok: true, wtPath: null, branchName: null, sentinelPath: null };
  }
  // Setup classifies dirt against this payload before any reset. One that
  // does not parse is empty, never null: the null branches below skipped
  // sibling ownership and reset a parked sibling's edits with the tree.
  const earlyPayload = worker.parsePayload(job) || {};
  const isArtifactJob = earlyPayload
    ? (job.job_type === "artificer" || isArtifactMode(earlyPayload.task_mode || "code"))
    : false;
  // Artifact jobs are a coarse local classification and never need native Git.
  if (isArtifactJob) {
    return { ok: true, wtPath: null, branchName: null, sentinelPath: null };
  }

  let wtPath = null;
  let branchName = null;
  let prepTrace = null;
  let reusedWorktree = false;
  let pendingTargetMerge = false;
  let toleratedResidualLogged = false;
  let toleratedSiblingDirtyLogged = false;
  let mismatchHoldsOwnDirt = false;
  try {
    if (!await jobNeedsGitWorktreeAsync(job, { signal })) {
      return { ok: true, wtPath: null, branchName: null, sentinelPath: null };
    }
    const wi = getWorkItem(job.work_item_id);
    prepTrace = startPrepTrace({
      workItemId: wi?.id ?? job.work_item_id ?? null,
      jobId: job.id ?? null,
      leaseAcquiredAtMs: job._leaseAcquiredAtMs ?? null,
      actorId: worker.ownerId ?? null,
      onPhase: (phaseEvent) => {
        if (job.id != null && worker.display?.updateWorkerSetupPhase) {
          worker.display.updateWorkerSetupPhase(job.id, phaseEvent);
        }
      },
    });
    const slug = slugify(wi.title, { maxLength: 40 });
    branchName = wi.branch_name || `posse/wi-${wi.id}-${slug}`;
    const wtDir = await worktreePathAsync(worker.projectDir, wi.id, wi.title, { signal });
    reusedWorktree = fs.existsSync(wtDir);
    const shouldSkipReusedDirtyRecovery = async ({ wtPath: candidatePath, currentBranch = null, branchName: expectedBranch = null }) => {
      if (!earlyPayload) return false;
      const actual = String(currentBranch || "").trim();
      const expected = String(expectedBranch || "").trim();
      if (actual && expected && actual !== expected) {
        // Mismatch recovery snapshot-resets the tree and removes it. A branch
        // switched inside it carried any parked sibling's edits along, so
        // dirt an unfinished sibling still owns defers setup instead.
        const dirt = await reusedWorktreeDirtAsync(job, candidatePath, worker.projectDir, { signal });
        // A queued owner is waiting on setup like this job. When this job
        // also holds dirt here, each would defer behind the other forever:
        // that case goes to the operator's recovery choice instead.
        const holdsOwnDirt = dirt.paths.some((file) => payloadExplicitlyClaimsPath(earlyPayload, file));
        if (holdsOwnDirt && dirt.owners.length > 0
          && dirt.owners.every((owner) => getJob(owner.job_id)?.status === "queued")) {
          throw Object.assign(new Error("Dirty worktree on another branch holds edits of this job and of queued same-work-item jobs; it needs an operator recovery choice"), {
            code: DIRTY_WORKTREE_RECOVERY_ERROR, paths: dirt.paths, deferWorktreeCleanup: true,
          });
        }
        deferSetupIfLiveSiblingLocks(worker, job, wi, "branch-mismatch-sibling-dirt", dirt.owners);
        // What is left may be this job's own parked work; its snapshot is
        // linked to the job (onReusedDirtySnapshot) so the next turn gets it.
        mismatchHoldsOwnDirt = dirt.paths.some((file) => payloadExplicitlyClaimsPath(earlyPayload, file));
        return false;
      }
      // Resume the journal before generic reused-worktree recovery inspects
      // or resets its partial materialization. The later guard preserves any
      // unexplained destination edits as a named blocker.
      if (reviewedTransfers(getJob(job.id) || job).length) return true;
      const siblingLocks = activeLiveSiblingWriteLocks(job);
      const dirty = await inspectIgnorableSetupDirty(candidatePath, earlyPayload, siblingLocks, { signal, preservedPaths: await preservedResumePaths(job, candidatePath) });
      const candidatePaths = [...(dirty.blockingEntries || []), ...(dirty.residualEntries || [])]
        .filter(entry => entry.status !== "!!")
        .map(entry => entry.path);
      const preservedLocks = unfinishedSiblingDirtyLocks(job, candidatePaths);
      const siblingPaths = new Set(preservedLocks.map(lock => lock.path));
      const recoveryPaths = candidatePaths.filter(file => !siblingPaths.has(file));
      if (!recoveryPaths.length && preservedLocks.length) {
        if (earlyPayload._assess_only) throw activeSiblingSetupError(preservedLocks);
        return true;
      }
      if (recoveryPaths.length) {
        throw Object.assign(new Error("Dirty worktree needs an operator recovery choice"), {
          code: DIRTY_WORKTREE_RECOVERY_ERROR, paths: recoveryPaths, deferWorktreeCleanup: true,
        });
      }
      if (!dirty.tolerated) {
        return siblingLocks.length > 0
          && jobHasSetupCleanupPrecedence(job, siblingLocks)
          && targetedSetupDirtyRecoveryEligible(dirty);
      }
      if ((dirty.residualEntries || []).length > 0 && !toleratedResidualLogged) {
        logToleratedUntrackedResidual(worker, job, wi, {
          ...dirty,
          entries: dirty.residualEntries,
          paths: dirty.residualEntries.map((entry) => entry.path),
        }, "reused-worktree-cleanup");
        toleratedResidualLogged = true;
      }
      if ((dirty.siblingEntries || []).length > 0 && !toleratedSiblingDirtyLogged) {
        logSiblingSetupDirtyReuse(worker, job, wi, dirty, "reused-worktree-cleanup");
        toleratedSiblingDirtyLogged = true;
      }
      return true;
    };

    // Reuse recovery reset the tree after this snapshot. Link it to the jobs
    // whose dirt it holds: sibling-deferred paths of this job or of failed
    // owners, and, after a branch mismatch, this job's own parked work.
    const onReusedDirtySnapshot = (snapshotDir) => {
      if (!snapshotDir) return;
      worker.emit(job.id, `${C.dim}[system] WI#${wi.id} preserved dirty worktree snapshot: ${snapshotDir}${C.reset}`);
      linkSiblingDirtyRecoverySnapshot({
        workItemId: wi.id, snapshotDir, jobId: job.id, reason: "reused-dirty-worktree", ownerJobIds: [job.id],
      });
      if (!mismatchHoldsOwnDirt) return;
      linkFailedAttemptSnapshot(job, snapshotDir);
      job.payload_json = getJob(job.id)?.payload_json || job.payload_json;
      logEvent({
        work_item_id: wi.id,
        job_id: job.id,
        event_type: EVENT_TYPES.WORKTREE_DIRTY_RECOVERED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Snapshotted this job's uncommitted work before re-adding its worktree on ${branchName}: ${snapshotDir}`,
        event_json: JSON.stringify({ reason: "reused-dirty-worktree", snapshot_dir: snapshotDir }),
      });
    };

    const waitingLaneActivation = !job._worktreePath && !wi.branch_name
      ? await withPhase("waiting_lane_activation", prepTrace, () => tryActivateWaitingLaneForJobAsync({
          worker,
          job,
          wi,
          branchName,
          worktreeRoot: wtDir,
          signal,
        }))
      : null;
    if (waitingLaneActivation) {
      const activationPhase = [...(prepTrace?.phases || [])]
        .reverse()
        .find((phase) => phase?.phase === "waiting_lane_activation");
      const mountSource = waitingLaneActivation.activated
        ? (waitingLaneActivation.atlas_ready ? "prepared_atlas" : "prepared_git")
        : (waitingLaneActivation.fallback ? "ordinary_fallback" : "hard_stop");
      const activationWaitMs = Number(activationPhase?.duration_ms) || 0;
      recordWaitingLaneTelemetry("activation_finished", {
        workItemId: wi.id,
        jobId: job.id,
        outcome: waitingLaneActivation.activated
          ? "succeeded"
          : (waitingLaneActivation.poisoned
              ? "poisoned"
              : (waitingLaneActivation.deferred ? "deferred" : "fallback")),
        reason: waitingLaneActivation.reason,
        mountSource,
        durationMs: activationWaitMs,
        activationWaitMs,
        // A failed speculative lookup is directly additive to ordinary setup.
        // Successful reuse is compared against ordinary worktree_add traces in
        // aggregate; no counterfactual saving is invented per job.
        criticalPathAddedMs: waitingLaneActivation.fallback ? activationWaitMs : 0,
      });
    }
    if (waitingLaneActivation?.poisoned) {
      const error = new Error(
        `Prepared waiting-lane worktree is poisoned and was preserved at ${waitingLaneActivation.preserve_path || wtDir}`,
      );
      error.code = "WORKTREE_PREPARED_POISONED";
      throw error;
    }
    if (waitingLaneActivation?.deferred) {
      const error = new Error("Prepared waiting-lane child is still settling; dev activation will retry");
      error.code = "WORKTREE_PREPARATION_BUSY";
      throw error;
    }
    if (waitingLaneActivation?.activated) {
      wtPath = waitingLaneActivation.wtPath;
      branchName = waitingLaneActivation.branchName;
      job._waitingLaneActivated = true;
      job._waitingLaneAtlasJoined = waitingLaneActivation.atlas_ready === true;
      job._waitingLaneWorktreeRoot = waitingLaneActivation.worktreeRoot;
      job._activeWorktreeSentinel = waitingLaneActivation.sentinelPath || null;
      if (waitingLaneActivation.atlas_context) {
        job._atlasConfig = waitingLaneActivation.atlas_context.config || null;
        job._atlasGraphDbPath = waitingLaneActivation.atlas_context.graphDbPath || null;
      }
      worker.emit(job.id, `${C.dim}[system] WI#${wi.id} activated prepared worktree ${branchName}${C.reset}`);
    } else if (job._worktreePath) {
      wtPath = await withPhase("worktree_add", prepTrace, async () => {
        const configured = await configureWorktreeScopeAsync(job._mainWorktreePath || job._worktreePath, worker.projectDir, { signal });
        try {
          branchName = (await gitExecAsync(["branch", "--show-current"], configured, { signal })).trim() || branchName;
        } catch {
          // keep planned branch name
        }
        return configured;
      });
    } else {
      if (!wi.branch_name) {
        const mergeBase = await withPhase("worktree_add", prepTrace, async () => {
          const base = await gitCurrentHashAsync(worker.projectDir, { signal });
          await gitWorktreeAddAsync(wtDir, branchName, worker.projectDir, {
            wiId: wi.id,
            signal,
            shouldDeferDirtyRecovery: () => {
              deferSetupIfLiveSiblingLocks(worker, job, wi, "reused-worktree-cleanup");
              return false;
            },
            shouldDeferBranchMismatchRecovery: () => {
              guardReviewedWorktreeReuse(job, leaseToken, "branch mismatch recovery");
              deferSetupIfLiveSiblingLocks(worker, job, wi, "branch-mismatch");
              return false;
            },
            shouldDeferHeadReset: () => {
              guardReviewedWorktreeReuse(job, leaseToken, "stale HEAD reset");
              deferSetupIfLiveSiblingLocks(worker, job, wi, "stale-head-reset");
              return false;
            },
            shouldSkipDirtyRecovery: shouldSkipReusedDirtyRecovery,
            shouldDeferCorruptRecovery: () => guardReviewedWorktreeReuse(job, leaseToken, "corrupt worktree recovery"),
            onDirtySnapshot: onReusedDirtySnapshot,
          });
          return base;
        });
        setWorkItemBranch(wi.id, branchName, mergeBase);
        worker.emit(job.id, `${C.dim}[system] WI#${wi.id} New worktree: ${branchName} (base: ${mergeBase.slice(0, 8)})${C.reset}`);
      } else {
        const recreatedMergeBase = await withPhase("worktree_add", prepTrace, async () => {
          const base = await gitCurrentHashAsync(worker.projectDir, { signal });
          let recreatedMissingBranch = false;
          await gitWorktreeAddAsync(wtDir, branchName, worker.projectDir, {
            wiId: wi.id,
            signal,
            shouldDeferDirtyRecovery: () => {
              deferSetupIfLiveSiblingLocks(worker, job, wi, "reused-worktree-cleanup");
              return false;
            },
            shouldDeferBranchMismatchRecovery: () => {
              guardReviewedWorktreeReuse(job, leaseToken, "branch mismatch recovery");
              deferSetupIfLiveSiblingLocks(worker, job, wi, "branch-mismatch");
              return false;
            },
            shouldDeferHeadReset: () => {
              guardReviewedWorktreeReuse(job, leaseToken, "stale HEAD reset");
              deferSetupIfLiveSiblingLocks(worker, job, wi, "stale-head-reset");
              return false;
            },
            shouldSkipDirtyRecovery: shouldSkipReusedDirtyRecovery,
            shouldDeferCorruptRecovery: () => guardReviewedWorktreeReuse(job, leaseToken, "corrupt worktree recovery"),
            shouldDeferBranchCreation: () => guardReviewedWorktreeReuse(job, leaseToken, "missing branch recreation"),
            onDirtySnapshot: onReusedDirtySnapshot,
            onBranchMismatch: ({ expected, actual }) => {
              worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} discarded stale worktree branch ${actual || "(detached)"}; expected ${expected}${C.reset}`);
              logEvent({
                work_item_id: wi.id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_BRANCH_MISMATCH,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Discarded stale worktree branch ${actual || "(detached)"}; expected ${expected}`,
              });
            },
            onStaleHead: ({ branchName: staleBranch, worktreeHead, branchHead }) => {
              worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} refreshed stale worktree checkout for ${staleBranch}: ${String(worktreeHead || "").slice(0, 8)} -> ${String(branchHead || "").slice(0, 8)}${C.reset}`);
              logEvent({
                work_item_id: wi.id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_STALE_HEAD_RESET,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Refreshed stale worktree checkout for ${staleBranch}`,
                event_json: JSON.stringify({ branch: staleBranch, worktreeHead, branchHead }),
              });
            },
            onBranchCreated: () => {
              recreatedMissingBranch = true;
            },
          });
          return { base, recreatedMissingBranch };
        });
        if (recreatedMergeBase.recreatedMissingBranch) {
          recordWorkItemBranchReset(wi.id, { reason: "missing_branch_recreated", branch: branchName });
          setWorkItemBranch(wi.id, branchName, recreatedMergeBase.base);
          worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} recreated missing branch: ${branchName} (base: ${recreatedMergeBase.base.slice(0, 8)})${C.reset}`);
          logEvent({
            work_item_id: wi.id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_BRANCH_RECREATED,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Recreated missing WI branch ${branchName} from ${recreatedMergeBase.base}`,
          });
        } else {
          worker.emit(job.id, `${C.dim}[system] WI#${wi.id} Rejoined worktree: ${wi.branch_name}${C.reset}`);
        }
      }

      wtPath = await withPhase("worktree_scope", prepTrace, () => configureWorktreeScopeAsync(wtDir, worker.projectDir, { signal }));
    }

    // Sub-repositories are mounted inside the main worktree; a job that works
    // in one runs, commits, and is assessed in its mount from here on.
    const subRepositoryMount = await withPhase("sub_repository_mounts", prepTrace, () => mountJobSubRepositoriesAsync(worker, job, {
      workItemId: wi.id, mainWorktree: wtPath, branchName, payload: earlyPayload, signal,
    }));
    if (subRepositoryMount) {
      job._mainWorktreePath = wtPath;
      job._subRepository = subRepositoryMount.subRepository;
      job._atlasBaselineBranch = subRepositoryMount.atlasBaselineBranch || null;
      wtPath = subRepositoryMount.mountPath;
      worker.emit(job.id, `${C.dim}[system] WI#${wi.id} working in sub-repository ${subRepositoryMount.subRepository.path} on ${subRepositoryMount.branch || branchName}${C.reset}`);
    }

    await yieldNow({ signal });
    let dirtyState = { dirtyPost: "", ignoredDirty: false, ignoredPost: "", mergeInProgress: false };
    // Recover an import whose Git outcome is unknown before ordinary dirty
    // setup recovery can snapshot/reset its materialized paths. A brand-new
    // reservation still runs after the target refresh below.
    if (reviewedTransfers(getJob(job.id) || job).some((entry) => entry.applying_at)) {
      await applyReviewedFileTransfers(worker, { ...job, _leaseToken: leaseToken }, wtPath, { signal });
      job.payload_json = getJob(job.id)?.payload_json || job.payload_json;
    }
    await guardReviewedTransferSetup(worker, { ...job, _leaseToken: leaseToken }, wtPath, { signal });
    await withWorktreeLockAsync(wtPath, worker.projectDir, async () => {
      dirtyState = await withPhase("dirty_detect", prepTrace, async () => {
        const [dirtyPost, ignoredPost, mergeInProgress] = await Promise.all([
          gitExecAsync(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], wtPath, { signal, trim: false }),
          gitExecAsync(["status", "--porcelain", "-z", "--no-renames", "--ignored=matching", "--untracked-files=all"], wtPath, { signal, trim: false }),
          isMergeInProgressAsync(wtPath, { signal }),
        ]);
        return {
          dirtyPost,
          ignoredPost,
          ignoredDirty: parsePorcelainEntries(ignoredPost).some((entry) => entry.status === "!!"),
          mergeInProgress,
        };
      });
      if ((dirtyState.dirtyPost || dirtyState.ignoredDirty) && !dirtyState.mergeInProgress) {
        const siblingLocks = activeLiveSiblingWriteLocks(job);
        const ignorableDirty = earlyPayload
          ? classifyIgnorableSetupDirty(earlyPayload, dirtyState.dirtyPost, dirtyState.ignoredPost, siblingLocks, await preservedResumePaths(job, wtPath))
          : { tolerated: false, residualEntries: [], siblingEntries: [] };
        const candidatePaths = [...(ignorableDirty.blockingEntries || []), ...(ignorableDirty.residualEntries || [])]
          .filter(entry => entry.status !== "!!").map(entry => entry.path);
        const preservedLocks = unfinishedSiblingDirtyLocks(job, candidatePaths);
        const siblingPaths = new Set(preservedLocks.map(lock => lock.path));
        const recoveryPaths = candidatePaths.filter(file => !siblingPaths.has(file));
        if (!recoveryPaths.length && preservedLocks.length) {
          if (earlyPayload?._assess_only) throw activeSiblingSetupError(preservedLocks);
          return;
        }
        if (earlyPayload && recoveryPaths.length) {
          throw Object.assign(new Error("Dirty worktree needs an operator recovery choice"), {
            code: DIRTY_WORKTREE_RECOVERY_ERROR, paths: recoveryPaths, deferWorktreeCleanup: true,
          });
        }
        if (ignorableDirty.tolerated) {
          if ((ignorableDirty.residualEntries || []).length > 0 && !toleratedResidualLogged) {
            logToleratedUntrackedResidual(worker, job, wi, {
              ...ignorableDirty,
              entries: ignorableDirty.residualEntries,
              paths: ignorableDirty.residualEntries.map((entry) => entry.path),
            }, "setup-dirty-detect");
            toleratedResidualLogged = true;
          }
          if ((ignorableDirty.siblingEntries || []).length > 0 && !toleratedSiblingDirtyLogged) {
            logSiblingSetupDirtyReuse(worker, job, wi, ignorableDirty, "setup-dirty-detect");
            toleratedSiblingDirtyLogged = true;
          }
          return;
        }
        if (siblingLocks.length > 0) {
          if (jobHasSetupCleanupPrecedence(job, siblingLocks) && targetedSetupDirtyRecoveryEligible(ignorableDirty)) {
            const dirtyClass = await classifyDirtyWorktreeAsync(wtPath, { jobId: job.id, signal });
            if (dirtyClass.primary === "external_edit") {
              try {
                await withPhase("dirty_recover_targeted", prepTrace, async () => {
                  await snapshotAndResetSetupBlockingPathsAsync(worker, job, wi, wtPath, {
                    branchName,
                    dirty: { ...ignorableDirty, siblingLocks },
                    signal,
                  });
                });
                return;
              } catch (targetedErr) {
                if (isAbortError(targetedErr)) throw targetedErr;
                worker.emit(job.id, `${C.dim}[system] WI#${wi.id} targeted setup cleanup skipped: ${targetedErr.message.split("\n")[0]}${C.reset}`);
              }
            }
          }
          const summary = siblingLockSummary(siblingLocks);
          worker.emit(job.id, `${C.dim}[system] WI#${wi.id} dirty worktree cleanup deferred; ${siblingLocks.length} same-WI lock(s) active${summary ? ` (${summary})` : ""}${C.reset}`);
          logEvent({
            work_item_id: wi.id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Deferred setup dirty cleanup; ${siblingLocks.length} same-WI job lock(s) still active`,
            event_json: JSON.stringify({
              locks: siblingLocks.slice(0, 20),
              porcelain: dirtyState.dirtyPost,
              ignored_dirty: !!dirtyState.ignoredDirty,
            }),
          });
          throw activeSiblingSetupError(siblingLocks);
        }
        await withPhase("dirty_recover", prepTrace, async () => {
          const dirtyClass = await classifyDirtyWorktreeAsync(wtPath, { jobId: job.id, signal });
          logEvent({
            work_item_id: wi.id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_DIRTY_CLASSIFIED,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Dirty worktree classifier: ${dirtyClass.primary}`,
            event_json: JSON.stringify(dirtyClass),
          });
          worker.emit(job.id, `${C.dim}[system] WI#${wi.id} worktree has uncommitted changes — snapshotting and resetting${C.reset}`);
          try {
            const snapshotDir = await snapshotAndResetDirtyWorktreeAsync(wtPath, worker.projectDir, {
              reason: `dirty-worktree-setup-wi-${wi.id}-job-${job.id}`,
              branchName,
              wiId: wi.id,
              signal,
              lock: false,
              onMsg: (msg) => {
                worker.emit(job.id, `${C.dim}[system] WI#${wi.id} ${msg}${C.reset}`);
              },
              onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", snapshotDir: resetSnapshotDir = null, operationErrors = [] }) => {
                const preview = remainingPaths.slice(0, 10).join(", ");
                const more = remainingPaths.length > 10 ? " ..." : "";
                logEvent({
                  work_item_id: wi.id,
                  job_id: job.id,
                  event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
                  actor_type: EVENT_ACTORS.WORKER,
                  message: `Worktree reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)${preview ? `: ${preview}${more}` : ""}`,
                  event_json: JSON.stringify({
                    remaining_paths: remainingPaths,
                    operation_errors: operationErrors,
                    porcelain: postResetPorcelain,
                    snapshot_dir: resetSnapshotDir,
                  }),
                });
              },
            });
            if (snapshotDir) {
              linkSiblingDirtyRecoverySnapshot({
                workItemId: wi.id,
                snapshotDir,
                jobId: job.id,
                reason: `dirty-worktree-setup-wi-${wi.id}-job-${job.id}`,
              });
              worker.emit(job.id, `${C.dim}[system] WI#${wi.id} preserved dirty worktree snapshot: ${snapshotDir}${C.reset}`);
              logEvent({
                work_item_id: wi.id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_DIRTY_RECOVERED,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Snapshotted dirty worktree state before next job: ${snapshotDir}`,
              });
            }
          } catch (err) {
            if (isAbortError(err)) throw err;
            if (err?.snapshotDir) {
              linkSiblingDirtyRecoverySnapshot({
                workItemId: wi.id,
                snapshotDir: err.snapshotDir,
                jobId: job.id,
                reason: `dirty-worktree-setup-wi-${wi.id}-job-${job.id}-reset-incomplete`,
              });
            }
            worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} dirty worktree snapshot/reset failed; leaving changes in place (${err.message.split("\n")[0]})${C.reset}`);
            throw err;
          }
        });
      }
    }, { signal });

    await yieldNow({ signal });
    // The target merge refreshes the main repository's work item branch; a
    // sub-repository's branch lands through its own merge.
    const rebaseEligible = DEV_ROLE_JOB_TYPES.has(job.job_type) && !job._subRepository;
    let targetRefreshUpdated = false;
    if (rebaseEligible) {
      await withPhase("target_merge", prepTrace, async () => {
        await withWorktreeLockAsync(wtPath, worker.projectDir, async () => {
          try {
            const targetBranch = await resolveTargetBranchAsync(worker.projectDir, { signal });
            const staleness = await branchTargetMergeNeedAsync(
              worker.projectDir,
              branchName,
              targetBranch,
              { signal },
            );
            if (staleness.status === "stale") {
              worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} ${staleness.message}${C.reset}`);
            }
            logEvent({
              work_item_id: job.work_item_id,
              job_id: job.id,
              event_type: EVENT_TYPES.JOB_BRANCH_STALENESS_CHECK,
              actor_type: EVENT_ACTORS.WORKER,
              message: staleness.message,
              event_json: JSON.stringify(staleness),
            });
            const siblingLocks = activeLiveSiblingWriteLocks(job);
            // `mergeTargetIntoWorktreeAsync` is a no-op when the WI branch is
            // fresh; only defer behind live siblings when the staleness probe
            // says a real target merge would mutate the shared worktree.
            if (siblingLocks.length > 0 && staleness?.needs_rebase) {
              deferSetupIfLiveSiblingLocks(worker, job, wi, "target-merge", siblingLocks);
            }
            const result = (staleness?.needs_rebase
              ? await refreshSettledReviewedTargetAsync(worker, job, leaseToken, wtPath, targetBranch, { signal })
              : null) || await mergeTargetIntoWorktreeAsync(wtPath, worker.projectDir, targetBranch, {
              leaveOnConflict: true,
              initialMergeInProgress: dirtyState.mergeInProgress,
              signal,
            });
            if (result.ok && result.updated) {
              targetRefreshUpdated = true;
              worker.emit(job.id, `${C.dim}[system] WI#${wi.id} rebased onto ${targetBranch} (${(result.mergeCommit || "").slice(0, 8)})${C.reset}`);
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.JOB_REBASE_APPLIED,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Merged ${targetBranch} into WI branch before job start`,
                event_json: result.reviewedRefresh ? JSON.stringify({ reviewed_handoff_refresh: true, dropped_sync_commits: result.dropped }) : null,
              });
            } else if (!result.ok && result.abortFailed) {
              const conflictList = (result.conflicts || []).slice(0, 10).join(", ");
              const more = (result.conflicts || []).length > 10 ? " …" : "";
              worker.emit(job.id, `${C.red}[system] WI#${wi.id} rebase abort failed; manual cleanup required (conflicts: ${conflictList}${more})${C.reset}`);
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.JOB_REBASE_ABORT_FAILED,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Rebase abort failed after merge from ${targetBranch}; manual cleanup required: ${result.message || "unknown"}`,
              });
              throw new Error(result.message || "rebase abort failed; manual cleanup required");
            } else if (!result.ok && (result.leftInTree || result.alreadyInProgress)) {
              pendingTargetMerge = true;
              const conflictList = (result.conflicts || []).slice(0, 10).join(", ");
              const more = (result.conflicts || []).length > 10 ? " …" : "";
              const reason = result.alreadyInProgress ? "prior merge still in progress" : "rebase hit conflicts";
              const pendingReviewedImport = reviewedTransfers(getJob(job.id) || job).length > 0;
              const resolution = pendingReviewedImport
                ? "reviewed import paused; resolve or abort the merge before retrying"
                : "handing merge to dev";
              worker.emit(job.id, `${C.yellow}[system] WI#${wi.id} ${reason}; ${resolution} (conflicts: ${conflictList}${more})${C.reset}`);
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.JOB_REBASE_CONFLICT,
                actor_type: EVENT_ACTORS.WORKER,
                message: pendingReviewedImport
                  ? `Rebase onto ${targetBranch} blocked reviewed import; resolve or abort the merge before retrying: ${conflictList}${more}`
                  : `Rebase onto ${targetBranch} left conflicts in worktree for dev to resolve: ${conflictList}${more}`,
              });
            } else if (!result.ok) {
              worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} rebase-on-lease skipped: ${result.error || "unknown"}${C.reset}`);
            }
          } catch (rebaseErr) {
            if (isAbortError(rebaseErr)) throw rebaseErr;
            // A live same-WI sibling deferral must reach the setup handler,
            // which requeues without an attempt penalty; swallowing it here
            // ran the job on the stale branch instead.
            if (rebaseErr?.code === "WORKTREE_ACTIVE_SIBLING_LOCKS") throw rebaseErr;
            if (rebaseErr?.reviewedHandoffDeferred) throw rebaseErr;
            worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} rebase-on-lease skipped: ${rebaseErr.message.split("\n")[0]}${C.reset}`);
          }
        }, { signal });
      });
    }

    if (targetRefreshUpdated) {
      await mountJobSubRepositoriesAsync(worker, job, {
        workItemId: wi.id, mainWorktree: wtPath, branchName, payload: earlyPayload, signal,
      });
    }

    await withPhase("cross_wi_sync", prepTrace, async () => {
      if (pendingTargetMerge && reviewedTransfers(getJob(job.id) || job).length) {
        await applyReviewedFileTransfers(worker, { ...job, _leaseToken: leaseToken }, wtPath, { signal });
      }
      if (!pendingTargetMerge) await applyPendingCrossWiFileSyncsAsync(worker, Object.assign(job, { _leaseToken: leaseToken }), wtPath, { signal });
    });

    job._worktreePath = wtPath;
    await withPhase("sentinel_write", prepTrace, async () => {
      if (job._activeWorktreeSentinel) return;
      try {
        job._activeWorktreeSentinel = writeActiveWorktreeSentinel(job._waitingLaneWorktreeRoot || wtPath, {
          pid: process.pid,
          jobId: job.id ?? null,
          wiId: wi.id,
          branchName,
        });
      } catch {
        job._activeWorktreeSentinel = null;
      }
    });

    await yieldNow({ signal });
    try {
      await withPhase("atlas_join", prepTrace, async () => {
        // A prepared view can predate rebase/cross-WI sync. Reconcile this
        // checkout before issuing tools, even when a background warm succeeded.
        const atlasProject = job._subRepository ? path.join(worker.projectDir, job._subRepository.path) : worker.projectDir;
        const atlasOffReason = job._atlasDisabledForWorkItem ? "ATLAS is off for this job"
          : atlasRuntimeDisabledReasonForRepo(atlasProject)
            || (job._subRepository && !job._atlasBaselineBranch ? `sub-repository ${job._subRepository.path} Atlas index is not ready` : null);
        if (atlasOffReason) {
          disableWorkItemAtlas(job);
          emitDiagnostic(worker, job.id, `${C.dim}[atlas] WI#${wi.id} join skipped: ${atlasOffReason}${C.reset}`);
        } else if (await isMergeInProgressAsync(wtPath, { signal })) {
          disableWorkItemAtlas(job);
          emitDiagnostic(worker, job.id, `${C.dim}[atlas] WI#${wi.id} join check skipped while merge is in progress${C.reset}`);
        } else {
          await attachWorktreeAtlas(job, {
            projectDir: atlasProject, worktreePath: wtPath, signal,
            ...(job._subRepository ? { config: subRepositoryAtlasConfig(atlasProject), baselineBranch: job._atlasBaselineBranch } : {}),
          });
          emitDiagnostic(worker, job.id, `${C.dim}[atlas] WI#${wi.id} worktree graph join complete${C.reset}`);
        }
      });
    } catch (atlasErr) {
      // A busy writer is temporary infrastructure contention, not permission
      // to launch a dev without Atlas. Let setup release and retry its lease.
      if (isAbortError(atlasErr) || isAtlasJoinQueueBusy(atlasErr)) throw atlasErr;
      disableWorkItemAtlas(job);
      const message = `ATLAS disabled for worktree join: ${atlasErr.message.split("\n")[0]}`;
      logEvent({ work_item_id: job.work_item_id, job_id: job.id,
        event_type: EVENT_TYPES.ATLAS_FRESHNESS_GATE_DEGRADED, actor_type: EVENT_ACTORS.ATLAS,
        message, event_json: { source: "worktree_join", error: atlasErr.message,
          code: atlasErr.code || null, provider_execution_blocked: false } });
      worker.emit(job.id, `${C.yellow}[atlas] WI#${wi.id} ${message}${C.reset}`);
    }

    finalizePrepTrace(prepTrace, { ok: true });
    if (isAtlasV2EmissionEnabled() && !job._waitingLaneActivated && !job._subRepository) {
      emitAtlasV2DevLeased({
        payload: {
          ...(job._atlasLeaseGeneration ? { lease_generation: job._atlasLeaseGeneration } : {}),
          wi_id: Number(wi.id),
          branch: String(branchName || ""),
          worktree_path: String(wtPath || ""),
          job_id: Number(job.id),
        },
        onError: () => { /* outbox failure must not block lease */ },
      });
    }
    if (earlyPayload?.[DIRTY_WORKTREE_RECOVERY_KEY] || earlyPayload?.[PRESERVED_WORK_RESUME_KEY]) {
      const payload = worker.parsePayload(getJob(job.id) || job);
      delete payload[PRESERVED_WORK_RESUME_KEY];
      const commits = payload[DIRTY_WORKTREE_RECOVERY_KEY]?.commits || [];
      if (commits.length) payload[DIRTY_WORKTREE_RECOVERY_KEY] = { commits };
      else delete payload[DIRTY_WORKTREE_RECOVERY_KEY];
      job.payload_json = JSON.stringify(payload);
      updateJobPayload(job.id, job.payload_json);
    }
    return { ok: true, wtPath, branchName, sentinelPath: job._activeWorktreeSentinel || null };
  } catch (gitErr) {
    if (prepTrace) finalizePrepTrace(prepTrace, { ok: false, error: gitErr?.message || String(gitErr) });
    if (isAtlasJoinQueueBusy(gitErr)) {
      deferAtlasJoinAfterQueueBusy(worker, job, leaseToken, gitErr);
      return { ok: false, wtPath, branchName, sentinelPath: job._activeWorktreeSentinel || null };
    }
    if (gitErr?.code === DIRTY_WORKTREE_RECOVERY_ERROR) {
      parkDirtyWorktreeRecovery(worker, job, leaseToken, { paths: gitErr.paths, phase: "setup" });
      return { ok: false, wtPath: null, branchName: null, sentinelPath: null };
    }
    if (isAbortError(gitErr)) {
      worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} worktree setup aborted${C.reset}`);
      throw gitErr;
    }
    if (gitErr?.reviewedHandoffDeferred) {
      worker.emit(job.id, `[system] Reviewed file handoff deferred: ${gitErr.message}`);
      // The journal blocks identical inputs even across restart. Let a source
      // merge or destination change wake this job on the next scheduler pass.
      const readyAt = gitErr.reviewedInputWait ? null : new Date(Date.now() + SETUP_DEFER_RETRY_DELAY_MS).toISOString();
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
      return { ok: false, wtPath: null, branchName: null, sentinelPath: job._activeWorktreeSentinel || null };
    }
    if (gitErr?.code === "WORKTREE_ACTIVE_SIBLING_LOCKS") {
      // Record who we are waiting on so the scheduler leases this job again only
      // once they release, instead of re-running setup on a fixed timer. The
      // scheduler gate only holds for a sibling on a live lease; record the
      // deferral only when that gate will hold, or the job re-leases at once.
      const blockers = [...new Set((gitErr.siblingLocks || [])
        .filter((lock) => lock?.job_status === "running" || lock?.job_status === "leased")
        .map((lock) => Number(lock.job_id))
        .filter((id) => Number.isSafeInteger(id) && id !== job.id))].slice(0, 50);
      let gated = false;
      if (blockers.length > 0) {
        try {
          const payload = JSON.parse((getJob(job.id) || job).payload_json || "{}");
          payload[SETUP_DEFERRED_BEHIND_KEY] = blockers;
          payload[SETUP_DEFERRED_SINCE_KEY] = new Date().toISOString();
          const payloadJson = JSON.stringify(payload);
          if (setupDeferredBehindLiveSibling({ ...job, payload_json: payloadJson })) {
            job.payload_json = payloadJson;
            updateJobPayload(job.id, payloadJson);
            gated = true;
          }
        } catch { /* fall back to the timed retry */ }
      }
      const readyAt = new Date(Date.now() + (gated ? 1_000 : SETUP_DEFER_RETRY_DELAY_MS)).toISOString();
      if (shouldEmitSetupDeferNotice(job, { id: job.work_item_id }, "retry-queued")) {
        worker.emit(job.id, `${C.yellow}[system] WI#${job.work_item_id} worktree setup deferred behind same-WI work; retrying after active same-WI work releases${C.reset}`);
      }
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
      return { ok: false, wtPath: null, branchName: null, sentinelPath: job._activeWorktreeSentinel || null };
    }
    if (gitErr?.code === "WORKTREE_PREPARATION_BUSY") {
      const readyAt = new Date(Date.now() + 1_000).toISOString();
      worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} ${gitErr.message}${C.reset}`);
      worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
      return { ok: false, wtPath: null, branchName: null, sentinelPath: null };
    }
    if (gitErr?.code === "WORKTREE_PREPARED_POISONED") {
      worker.emit(job.id, `${C.red}[system] WI#${job.work_item_id} ${gitErr.message}${C.reset}`);
      setJobError(job.id, gitErr.message);
      storeArtifact({
        job_id: job.id,
        artifact_type: "log",
        content_long: gitErr.message,
      });
      recordWorktreeSetupFailureAttempt(job, leaseToken, gitErr.message);
      worker._retryOrFail(job, leaseToken, gitErr.message);
      return { ok: false, wtPath: null, branchName: null, sentinelPath: null };
    }
    const lockTimeout = worktreeLockTimeoutInfo(gitErr);
    if (lockTimeout.timeout) {
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.JOB_WORKTREE_LOCK_TIMEOUT,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Worktree setup blocked by lock timeout: ${gitErr.message}`,
        event_json: JSON.stringify({
          phase: "worktree_setup",
          lock_path: lockTimeout.lockPath,
          lock_stat: lockTimeout.lockStat,
        }),
      });
      settleWorktreeLockTimeout(worker, job, leaseToken, { phase: "worktree_setup",
        message: `Git worktree setup blocked by worktree lock timeout: ${gitErr.message}` });
      return { ok: false, wtPath: null, branchName: null, sentinelPath: job._activeWorktreeSentinel || null };
    }
    if (isTransientCommitInfraFailure(gitErr)) {
      const retryCount = transientSetupRetryCount(worker, job);
      if (retryCount < MAX_SETUP_TRANSIENT_INFRA_RETRIES) {
        const nextRetry = bumpTransientSetupRetry(worker, job);
        const readyAt = new Date(Date.now() + SETUP_TRANSIENT_INFRA_RETRY_DELAY_MS).toISOString();
        const message = `Transient git/native infrastructure fault during worktree setup; retrying (${nextRetry}/${MAX_SETUP_TRANSIENT_INFRA_RETRIES})`;
        worker.emit(job.id, `${C.yellow}[system] WI#${job.work_item_id} ${message}${C.reset}`);
        logEvent({
          work_item_id: job.work_item_id,
          job_id: job.id,
          event_type: EVENT_TYPES.JOB_COMMIT_INFRA_RETRY,
          actor_type: EVENT_ACTORS.WORKER,
          message,
          event_json: JSON.stringify({
            phase: "worktree_setup",
            retry: nextRetry,
            max_retries: MAX_SETUP_TRANSIENT_INFRA_RETRIES,
            error: String(gitErr?.message || gitErr).slice(0, 500),
          }),
        });
        setJobError(job.id, `Git worktree setup transient infra fault: ${gitErr.message}`);
        worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { readyAt });
        return { ok: false, wtPath: null, branchName: null, sentinelPath: job._activeWorktreeSentinel || null };
      }
    }
    worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} worktree setup failed: ${gitErr.message.split("\n")[0]}${C.reset}`);
    const cleanupStart = Date.now();
    let cleanupOk = true;
    try {
      await yieldNow({ signal }).catch(() => {});
      const wi = getWorkItem(job.work_item_id);
      const wtDir = await worktreePathAsync(worker.projectDir, wi.id, wi.title, { signal });
      if (!reusedWorktree && !pendingTargetMerge && fs.existsSync(wtDir)) {
        const siblingLocks = activeLiveSiblingWriteLocks(job);
        const sentinel = readActiveWorktreeSentinel(wtDir);
        const sentinelBlocks = sentinelHasOtherLiveJob(sentinel?.payload, job.id) === true;
        if (siblingLocks.length > 0 || sentinelBlocks) {
          cleanupOk = false;
          logEvent({
            work_item_id: job.work_item_id,
            job_id: job.id,
            event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Skipped setup-failure worktree removal; ${siblingLocks.length} same-WI job lock(s) active${sentinelBlocks ? " and active sentinel owned by another job" : ""}`,
            event_json: JSON.stringify({
              locks: siblingLocks.slice(0, 20),
              sentinel: sentinel?.payload || null,
            }),
          });
        } else {
          worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} cleaning up partial worktree at ${wtDir}${C.reset}`);
          const cleanupResult = await safeSnapshotAndRemoveWorktreeAsync(wtDir, worker.projectDir, {
            reason: "setup-failure-worktree-cleanup",
            branchName: branchName || wi?.branch_name || null,
            wiId: wi?.id || job.work_item_id,
            signal,
            onMsg: (msg) => {
              worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} ${msg}${C.reset}`);
            },
            onSnapshot: ({ snapshotDir, corruptMetadata }) => {
              worker.emit(job.id, `${C.dim}[system] WI#${job.work_item_id} preserved setup-failed worktree snapshot: ${snapshotDir}${C.reset}`);
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_DIRTY_RECOVERED,
                actor_type: EVENT_ACTORS.WORKER,
                message: corruptMetadata
                  ? `Copied corrupt setup-failed worktree contents before cleanup: ${snapshotDir}`
                  : `Snapshotted setup-failed worktree before cleanup: ${snapshotDir}`,
                event_json: JSON.stringify({
                  snapshot_dir: snapshotDir,
                  corrupt_metadata: !!corruptMetadata,
                }),
              });
            },
            onFailure: ({ message, ...extra }) => {
              cleanupOk = false;
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_CLEANUP_FAILED,
                actor_type: EVENT_ACTORS.WORKER,
                message,
                event_json: JSON.stringify({
                  worktree_path: wtDir,
                  branch: branchName || wi?.branch_name || null,
                  ...extra,
                }),
              });
              worker.emit(job.id, `${C.yellow}[system] WI#${job.work_item_id} ${message}${C.reset}`);
            },
            onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", snapshotDir: resetSnapshotDir = null, operationErrors = [] }) => {
              const preview = remainingPaths.slice(0, 10).join(", ");
              const more = remainingPaths.length > 10 ? " ..." : "";
              logEvent({
                work_item_id: job.work_item_id,
                job_id: job.id,
                event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
                actor_type: EVENT_ACTORS.WORKER,
                message: `Setup-failure cleanup reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)${preview ? `: ${preview}${more}` : ""}`,
                event_json: JSON.stringify({
                  remaining_paths: remainingPaths,
                  operation_errors: operationErrors,
                  porcelain: postResetPorcelain,
                  snapshot_dir: resetSnapshotDir,
                }),
              });
            },
          });
          cleanupOk = cleanupOk && !cleanupResult.skipped && (!cleanupResult.existed || cleanupResult.removed);
        }
      }
      await yieldNow({ signal }).catch(() => {});
    } catch {
      cleanupOk = false;
      // best effort cleanup
    } finally {
      logEvent({
        work_item_id: job.work_item_id,
        job_id: job.id,
        event_type: EVENT_TYPES.WORKER_SETUP_CLEANUP_TIMING,
        actor_type: EVENT_ACTORS.WORKER,
        event_json: {
          duration_ms: Date.now() - cleanupStart,
          ok: cleanupOk,
        },
      });
    }
    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      event_type: EVENT_TYPES.JOB_GIT_ERROR,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Git worktree setup failed: ${gitErr.message}`,
    });
    setJobError(job.id, `Git worktree setup failed: ${gitErr.message}`);
    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      artifact_type: "log",
      content_long: `Git worktree setup failed (job #${job.id}, ${job.job_type}): ${gitErr.message}`,
    });
    recordWorktreeSetupFailureAttempt(job, leaseToken, `Git worktree setup failed: ${gitErr.message}`);
    worker._retryOrFail(job, leaseToken, `Git worktree setup failed: ${gitErr.message}`);
    return { ok: false, wtPath: null, branchName: null, sentinelPath: job._activeWorktreeSentinel || null };
  }
}

export async function setUpWorktreeForJob(worker, job, leaseToken, options = {}) {
  return setUpWorktreeForJobAsync(worker, job, leaseToken, options);
}

export function primeCreatableFiles(cwd, filesToCreate = []) {
  for (const relPath of filesToCreate) {
    if (!relPath || typeof relPath !== "string") continue;
    const absPath = path.isAbsolute(relPath) ? relPath : path.resolve(cwd, relPath);
    if (fs.existsSync(absPath)) continue;
    const error = new Error(
      `primeCreatableFiles no longer creates placeholders; materialize writing scope before provider execution: ${relPath}`,
    );
    error.code = "PRIME_CREATABLE_FILES_RETIRED";
    throw error;
  }
  return [];
}

function shouldPreserveUnmergedCompleteAtlasView(wi) {
  return wi?.status === "complete" && wi?.merge_state !== "merged";
}

function shouldDeferBranchBackedCompleteCleanupUntilMerge(wi) {
  return wi?.status === "complete" && !!wi?.branch_name && wi?.merge_state !== "merged";
}

function logCompleteCleanupDeferredUntilMerge(wi) {
  logEvent({
    work_item_id: wi.id,
    event_type: EVENT_TYPES.WORKTREE_DIRTY_CLEANUP_DEFERRED,
    actor_type: EVENT_ACTORS.WORKER,
    message: `Deferred terminal worktree cleanup until WI merge; branch ${wi.branch_name} is still pending review`,
    event_json: JSON.stringify({
      branch_name: wi.branch_name,
      merge_state: wi.merge_state || null,
      reason: "complete_branch_pending_merge",
    }),
  });
}

function atlasCleanupDisposition(wi) {
  if (shouldPreserveUnmergedCompleteAtlasView(wi)) return null;
  if (wi.status === "complete") return "merged";
  if (wi.status === "canceled") return "abandoned";
  return "purged";
}

async function cleanupTerminalWaitingLanePreparation(worker, wi, wtDir, { signal = null } = {}) {
  let preparation = getWaitingLanePreparation(wi.id);
  if (!preparation) return { handled: false, preserved: false };
  if (preparation.state === "poisoned") {
    logTerminalCleanupFailure(
      worker,
      wi,
      preparation.worktree_root || wtDir,
      "preserved poisoned prepared worktree during terminal cleanup",
      { waiting_lane_state: preparation.state },
    );
    return { handled: true, preserved: true };
  }
  // Once attached, the semantic branch/worktree is ordinary active state and
  // the established snapshot-aware terminal cleanup remains authoritative.
  if (preparation.state === "active") {
    retireWaitingLanePreparation({
      workItemId: wi.id,
      expectedVersion: preparation.version,
      reason: "terminal_active_cleanup",
    });
    return { handled: false, preserved: false };
  }
  if (wi.branch_name) {
    const tombstone = await tombstoneWaitingLanePreparationForCleanup(preparation, { signal });
    if (!tombstone.ready) {
      return { handled: true, preserved: false };
    }
    return { handled: false, preserved: false };
  }
  const tombstone = await tombstoneWaitingLanePreparationForCleanup(preparation, { signal });
  if (!tombstone.ready) {
    logTerminalCleanupFailure(
      worker,
      wi,
      preparation.worktree_root || wtDir,
      "deferred prepared worktree cleanup until preparation children settle",
      { waiting_lane_state: tombstone.preparation?.state || preparation.state },
    );
    return { handled: true, preserved: false };
  }
  preparation = tombstone.preparation;
  const preparedRoot = preparation.worktree_root
    ? path.resolve(preparation.worktree_root)
    : path.resolve(wtDir);
  if (!preparation.ownership_record_id) {
    if (fs.existsSync(preparedRoot)) {
      poisonWaitingLanePreparation({
        workItemId: wi.id,
        expectedVersion: preparation.version,
        reason: "terminal_cleanup_missing_ownership_record",
      });
      return { handled: true, preserved: true };
    }
    clearWaitingLanePreparedAssetProof({
      workItemId: wi.id,
      expectedVersion: preparation.version,
    });
    return { handled: true, preserved: false };
  }
  const removal = await removePreparedWorktreeIfSafeAsync({
    projectDir: worker.projectDir,
    worktreeRoot: preparedRoot,
    preparationId: preparation.ownership_record_id,
    expectedOid: preparation.applied_git_oid || preparation.desired_git_oid,
    signal,
  });
  if (!removal.removed && removal.preserve) {
    poisonWaitingLanePreparation({
      workItemId: wi.id,
      expectedVersion: preparation.version,
      reason: `terminal_cleanup_preserved:${String(removal.reason || "inspection_mismatch").slice(0, 800)}`,
    });
    logTerminalCleanupFailure(
      worker,
      wi,
      preparedRoot,
      "preserved unexpected prepared worktree state during terminal cleanup",
      { reason: removal.reason },
    );
    return { handled: true, preserved: true };
  }
  if (!fs.existsSync(preparedRoot)) {
    clearWaitingLanePreparedAssetProof({
      workItemId: wi.id,
      expectedVersion: preparation.version,
    });
  }
  return { handled: true, preserved: false };
}


export async function cleanupWorktreeIfDoneAsync(worker, workItemId, { signal = null } = {}) {
  try {
    const wi = getWorkItem(workItemId);
    if (!wi) return;

    if (!TERMINAL_WORK_ITEM_STATUS_SET.has(wi.status)) return;
    if (isIterativeWorkItemActive(wi)) return;
    if (shouldDeferBranchBackedCompleteCleanupUntilMerge(wi)) {
      logCompleteCleanupDeferredUntilMerge(wi);
      return;
    }

    const wtDir = await worktreePathAsync(worker.projectDir, wi.id, wi.title, { signal });
    if (deferTerminalCleanupIfActiveWork(wi, wtDir)) return;
    const preparedCleanup = await cleanupTerminalWaitingLanePreparation(worker, wi, wtDir, { signal });
    if (preparedCleanup.preserved) return;
    let atlasDisposed = false;
    const disposeAtlas = () => {
      if (atlasDisposed) return;
      atlasDisposed = true;
      disposeWorkItemAtlasGraph({
        projectDir: worker.projectDir,
        workItemId: wi.id,
        worktreePath: wtDir,
        includeWarmed: !shouldPreserveUnmergedCompleteAtlasView(wi),
      });
    };
    let wtExists = false;
    try {
      await fs.promises.access(wtDir);
      wtExists = true;
    } catch {
      wtExists = false;
    }
    if (wtExists && !preparedCleanup.handled) {
      disposeAtlas();
      const cleanupResult = await safeSnapshotAndRemoveWorktreeAsync(wtDir, worker.projectDir, {
        reason: "terminal-worktree-cleanup",
        branchName: wi.branch_name || null,
        wiId: wi.id,
        signal,
        onMsg: (msg) => {
          logEvent({
            work_item_id: wi.id,
            event_type: EVENT_TYPES.WORKTREE_SNAPSHOT_WARNING,
            actor_type: EVENT_ACTORS.WORKER,
            message: msg,
          });
          if (!worker.display && !worker.silent) {
            console.log(`${C.dim}[system] WI#${wi.id} ${msg}${C.reset}`);
          }
        },
        onSnapshot: ({ snapshotDir }) => {
          linkSiblingDirtyRecoverySnapshot({
            workItemId: wi.id,
            snapshotDir,
            reason: "terminal-worktree-cleanup",
          });
          logEvent({
            work_item_id: wi.id,
            event_type: EVENT_TYPES.WORKTREE_TERMINAL_SNAPSHOT,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Preserved terminal dirty worktree snapshot: ${snapshotDir}`,
          });
          if (!worker.display && !worker.silent) {
            console.log(`${C.dim}[system] WI#${wi.id} preserved terminal dirty worktree snapshot: ${snapshotDir}${C.reset}`);
          }
        },
        onFailure: ({ message, ...extra }) => {
          logTerminalCleanupFailure(worker, wi, wtDir, message, extra);
        },
        onResetIncomplete: ({ remainingPaths = [], postResetPorcelain = "", snapshotDir: resetSnapshotDir = null, operationErrors = [] }) => {
          logEvent({
            work_item_id: wi.id,
            event_type: EVENT_TYPES.WORKTREE_RESET_INCOMPLETE,
            actor_type: EVENT_ACTORS.WORKER,
            message: `Terminal cleanup reset incomplete: ${remainingPaths.length} path(s), ${operationErrors.length} operation error(s)`,
            event_json: JSON.stringify({
              remaining_paths: remainingPaths,
              operation_errors: operationErrors,
              porcelain: postResetPorcelain,
              snapshot_dir: resetSnapshotDir,
            }),
          });
        },
      });
      if (cleanupResult.skipped || (cleanupResult.existed && !cleanupResult.removed)) return;
    }

    if (!fs.existsSync(wtDir)) {
      const terminalPreparation = getWaitingLanePreparation(wi.id);
      if (terminalPreparation?.state === "retired"
        && (!terminalPreparation.worktree_root
          || path.resolve(terminalPreparation.worktree_root) === path.resolve(wtDir))) {
        clearWaitingLanePreparedAssetProof({
          workItemId: wi.id,
          expectedVersion: terminalPreparation.version,
        });
      }
    }

    disposeAtlas();
    if (isAtlasV2EmissionEnabled()) {
      const disposition = atlasCleanupDisposition(wi);
      if (disposition) {
        emitAtlasV2WiCleanup({
          payload: {
            wi_id: Number(wi.id),
            branch: String(wi.branch_name || ""),
            disposition,
          },
          onError: () => { /* outbox failure must not block cleanup */ },
        });
      }
    }

    const ctxDir = contextDir(wiScopeId(wi.id), worker.projectDir);
    try {
      await fs.promises.rm(ctxDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    const artifactCleanup = wi.status === "complete"
      ? await cleanupArtifactDirsAsync(wiScopeId(wi.id), worker.projectDir, { keepArtifacts: true })
      : null;
    if (artifactCleanup?.removed?.length > 0) {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.ARTIFACTS_TRANSIENT_DIRS_CLEANED,
        actor_type: EVENT_ACTORS.WORKER,
        message: `Removed ${artifactCleanup.removed.length} transient artifact resource dir(s) after WI completion`,
        event_json: JSON.stringify({ dirs: artifactCleanup.removed }),
      });
    }
    try { await retireSettledReviewedRefs(worker.projectDir, { signal }); }
    catch (error) { log.warn("worker", "Reviewed ref retirement failed", { error: error.message, workItemId }); }
  } catch (err) {
    const message = err?.message || String(err);
    logEvent({
      work_item_id: workItemId,
      event_type: EVENT_TYPES.WORKTREE_CLEANUP_FAILED,
      actor_type: EVENT_ACTORS.WORKER,
      message: `Terminal worktree cleanup failed: ${message}`,
    });
  }
}

// Test hook: exercises the cross-WI file sync application (including the
// target-divergence guard) against a real git worktree without booting a
// full Worker.
export { applyPendingCrossWiFileSyncsAsync as __testApplyPendingCrossWiFileSyncsAsync };
