import { requireProjectSubRepositoryAsync } from "../../../git/functions/sub-repositories.js";
import { subRepositoryAtlasConfig } from "../helpers/sub-repository-atlas.js";
import { emitDiagnostic } from "../../../../shared/telemetry/functions/diagnostic-logging.js";
// ATLAS v2 warm-job executor.
//
// Workstream E provides the scheduling seam: this function is called by
// Worker for `atlas_warm` jobs. ParseEngine runs behind this
// executor so the result reflects real ledger/view work; if the ledger
// isn't bootstrapped yet (fresh install with no ATLAS v2 setup), the
// executor falls back to an all-paths-skipped stub result so the
// scheduler can still drain the queue without blocking pipeline work.

import fs from "fs";
import path from "path";
import { C } from "../../../../shared/format/functions/colors.js";
import {
  completeAttempt,
  getWorkItem,
  incrementAndCreateAttempt,
  logEvent,
  refreshWorkItemStatus,
  settleWaitingLaneAtlas,
  setJobError,
  setJobResult,
  storeArtifact,
  updateJobPayload,
} from "../../../queue/functions/index.js";
import { parseJobPayload } from "../../../queue/functions/payload.js";
import { ATLAS_WARM_JOB_POLICY } from "../../../atlas/functions/v2/contracts/jobs.js";
import { runSqliteWriteUntilReleased } from "../../../../shared/concurrency/functions/sqlite-gate.js";
import { appendRunTelemetry } from "../../../../shared/telemetry/functions/run-telemetry.js";
import { recordWaitingLaneTelemetry } from "../../../observability/functions/waiting-lane-telemetry.js";
import { resolveTargetBranchAsync } from "../../../git/functions/target-branch.js";
import { branchViewPath, ledgerDbPath } from "../../../atlas/functions/v2/runtime-paths.js";
import { getSharedConductor } from "../../../atlas/functions/v2/parse/conductor.js";
import { embeddingStoreGatePath, runIfEmbeddingStoreFree, warmPurposeWritesEmbeddings } from "../../../atlas/functions/v2/embeddings/store-gate.js";
import { emitEmbeddingsResume, emitScipStaged } from "../../../atlas/classes/v2/PipelineHooks.js";
import { warmReadinessStarted, warmReadinessProgress, warmReadinessDone } from "../../../atlas/functions/v2/warm-progress.js";
import { getAtlasIntegrationConfig, getAtlasRuntimeDisabledReason, noteAtlasIndexFailureForRun, noteAtlasIndexSuccessForRun } from "../../../integrations/functions/atlas/config.js";
import {
  formatAtlasError,
  isVerboseAtlasErrors,
  logAtlasError,
} from "../../../atlas/functions/v2/verbose-errors.js";
import { logAttemptSkippedStaleLease } from "./attempt-logging.js";
import { DAEMON_HOST_RETIRED_MESSAGE } from "../../../../shared/tools/classes/daemon/Daemon.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../../catalog/event.js";
import { WAITING_LANE_ATLAS_PURPOSE_VALUES } from "../../../../catalog/waiting-lane.js";
import { TERMINAL_WORK_ITEM_STATUSES } from "../../../../catalog/work-item.js";
import { ATLAS_EVENTS } from "../../../atlas/functions/v2/contracts/events.js";
import {
  isAtlasMainGenerationPurpose,
  withAtlasMainSourceProofLock,
} from "../../../atlas/functions/v2/main-generation.js";
import {
  ATLAS_EMBEDDING_STORE_BUSY_CODE,
  ATLAS_EMBEDDING_STORE_BUSY_REASON,
  ATLAS_MAIN_GENERATION_PURPOSES,
  ATLAS_WARM_EMBEDDING_STORE_BUSY_REQUEUE_DELAY_MS,
} from "../../../../catalog/atlas.js";
export {
  inspectAtlasMainSourceProof,
  publishAtlasMainGenerationIfProven,
} from "../../../atlas/functions/v2/main-generation.js";

const WAITING_LANE_PURPOSE_SET = new Set(WAITING_LANE_ATLAS_PURPOSE_VALUES);
const WAITING_LANE_SETTLEMENT_PURPOSE_SET = new Set(["wi-snapshot", "wi-catchup"]);

const defaultWaitingLaneAtlasSettlementAdapter = ({ job, payload, result }) => settleWaitingLaneAtlas({
  workItemId: Number(payload?.work_item_id || job?.work_item_id),
  expectedVersion: Number(payload?.preparation_version),
  atlasJobId: Number(job?.id),
  actualGeneration: result?.generation,
  result,
});

let waitingLaneAtlasSettlementAdapter = defaultWaitingLaneAtlasSettlementAdapter;

/**
 * Wave-1 adapter seam for Agent B/D's durable preparation settlement API.
 * Absence is intentionally fail-silent: the Atlas result remains durable on
 * the job and a later reconciliation pass may settle it.
 *
 * @param {null | ((input: { job: any, payload: any, result: any }) => Promise<unknown> | unknown)} adapter
 */
export function setWaitingLaneAtlasSettlementAdapter(adapter) {
  waitingLaneAtlasSettlementAdapter = typeof adapter === "function"
    ? adapter
    : defaultWaitingLaneAtlasSettlementAdapter;
}

export function shouldSettleWaitingLaneAtlasPurpose(purpose) {
  return WAITING_LANE_SETTLEMENT_PURPOSE_SET.has(String(purpose || ""));
}

export function atlasWarmCompletionStatus(result) {
  return result?.generation_proof_reason === "durable_generation_publication_failed"
    || result?.intake?.status === "failed" ? "failed" : "succeeded";
}

// Why a failed warm failed. A storage error and the source proof are separate
// facts: a main merge replay that meets a dirty checkout reports the ledger
// conflict it stopped on, and only the proof reason says the checkout is why.
export function atlasWarmPublicationError(result, completionStatus = atlasWarmCompletionStatus(result)) {
  if (completionStatus !== "failed") return null;
  if (result?.intake?.status !== "failed") {
    return `ATLAS generation publication failed: ${result?.generation_publish_error?.code || result?.generation_proof_reason}`;
  }
  const message = result.skipped?.find((row) => row.reason === "parse_error")?.message;
  const proof = result.generation_proof_reason;
  return `ATLAS main intake failed: ${message || proof}${message && proof ? ` (source proof: ${proof})` : ""}`;
}

function nowMs() {
  return Date.now();
}

// How long a runtime-disabled warm job stays unready after being released
// back to the queue. Long enough that the scheduler does not lease/skip it in
// a hot loop for the rest of the disabled run; short enough that the next
// boot (which clears the in-memory disable) picks it up promptly.
const ATLAS_WARM_DISABLED_REQUEUE_DELAY_MS = 10 * 60 * 1000;

// A warm whose daemon host was retired mid-request goes back to the queue
// briefly deferred, so the replacement host (or the next boot) runs it.
// Bound these refunds too: repeated retirements must not keep a job alive forever.
const ATLAS_WARM_HOST_RETIRED_REQUEUE_DELAY_MS = 5_000;
const ATLAS_WARM_HOST_RETIRED_MAX_DEFERRALS = 3;

// A warm that timed out waiting for the ledger SQLite gate did no work. It goes
// back to the queue as the same row (later warm events for its target coalesce
// into it) after this backoff, and fails once it has been deferred this many
// times, so a starved gate surfaces instead of looping or reading as success.
const ATLAS_WARM_GATE_BUSY_REQUEUE_DELAY_MS = 60_000;
const ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS = 3;

function clampPaths(paths, max = 100) {
  if (!Array.isArray(paths)) return { paths: [], truncated: false };
  const out = [];
  const seen = new Set();
  let truncated = false;
  for (const value of paths) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    if (out.length >= max) {
      truncated = true;
      break;
    }
    out.push(trimmed);
  }
  return { paths: out, truncated };
}

// Async on purpose: this runs on the orchestrator main loop at every warm
// dispatch, and the sync native-git resolve was a visible TUI hiccup.
async function resolveAtlasWarmBaselineBranch(repoRoot) {
  try {
    return await resolveTargetBranchAsync(repoRoot);
  } catch {
    return "main";
  }
}

function positiveMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function capString(value, max = 500) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function errorSummary(err) {
  if (!err) return null;
  const cause = err.cause && err.cause !== err ? err.cause : null;
  return {
    name: err?.name || null,
    code: err?.code || err?.errno || null,
    status: err?.status || err?.statusCode || null,
    message: capString(err?.message || String(err), 700),
    cause: cause ? {
      name: cause?.name || null,
      code: cause?.code || cause?.errno || null,
      status: cause?.status || cause?.statusCode || null,
      message: capString(cause?.message || String(cause), 700),
    } : null,
  };
}

function logAtlasWarmTelemetry(kind, extra = {}) {
  appendRunTelemetry("diagnostics", {
    kind,
    component: "atlas_warm",
    ...extra,
  });
}

function atlasWarmTelemetryContext({ jobId, purpose, branch, baselineBranch, repoRoot, paths, budgetMs, timeoutMs }) {
  const waitingLanePurpose = WAITING_LANE_PURPOSE_SET.has(String(purpose || ""));
  return {
    job_id: jobId ?? null,
    purpose: purpose || null,
    branch: branch || null,
    baseline_branch: baselineBranch || null,
    repo_root_basename: path.basename(String(repoRoot || "")) || null,
    path_count: Array.isArray(paths) ? paths.length : 0,
    // Waiting-lane aggregate telemetry is deliberately path-free, even for
    // repository-relative hints. The count is sufficient for rollout sizing.
    path_sample: waitingLanePurpose ? [] : (Array.isArray(paths) ? paths.slice(0, 20) : []),
    budget_ms: Number(budgetMs) || null,
    timeout_ms: Number(timeoutMs) || null,
  };
}

// One embeddings slice is encode-bound, not parse-bound: budget for the slice
// cap at a conservative local-ONNX rate plus model warm-up, independent of the
// boot/scip timeouts that size full warms.
const ATLAS_EMBEDDINGS_SLICE_BUDGET_MS = 10 * 60_000;

function atlasWarmRuntimeBudgetMs(purpose, config = {}, runtimeBudgetMs = null) {
  const policyBudget = positiveMs(ATLAS_WARM_JOB_POLICY.maxRuntimeMs) || 60_000;
  const callerBudget = positiveMs(runtimeBudgetMs);
  if (purpose === "wi" || purpose === "wi-cleanup") return Math.max(policyBudget, callerBudget || 0);
  if (purpose === "embeddings") {
    return Math.max(policyBudget, ATLAS_EMBEDDINGS_SLICE_BUDGET_MS, callerBudget || 0);
  }
  const candidates = [policyBudget];
  if (purpose === "main-full" || purpose === "main-incremental" || purpose === "scip-restage") {
    candidates.push(
      positiveMs(config.bootTimeoutMs),
      positiveMs(config.scipIndexTimeoutMs),
      positiveMs(config.scipColdIndexTimeoutMs),
    );
  } else if (purpose === "main-merge") {
    candidates.push(positiveMs(config.bootTimeoutMs));
  }
  if (callerBudget) candidates.push(callerBudget);
  return Math.max(...candidates.filter((n) => n != null));
}

export function __testAtlasWarmRuntimeBudgetMs(purpose, config = {}, runtimeBudgetMs = null) {
  return atlasWarmRuntimeBudgetMs(purpose, config, runtimeBudgetMs);
}

// Gate-wait and post-acquire runtime are DISTINCT budgets. The conductor gets
// its full per-purpose runtime budget once it holds the gate; this caps only how
// long a warm waits IN LINE for the gate before skipping (best-effort). It must
// NOT be the full runtime budget, or a bulk warm could wait ~one budget then run
// another (~2x wall-clock) and keep a worker occupied long enough to recreate
// the starvation this is meant to reduce.
//   - wi / wi-cleanup: give up fast so cheap views never queue behind bulk work.
//   - main-* / embeddings / scip-*: a bounded fair-share wait.
// On timeout the warm releases its worker and goes back to the queue as the
// same job, deferred and without an attempt penalty, until it has been deferred
// ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS times; then it fails (see
// deferAtlasWarmAfterGateBusy).
const ATLAS_WARM_SHORT_GATE_WAIT_MS = 30_000;
const ATLAS_WARM_BULK_GATE_WAIT_MS = 3 * 60_000;
export function atlasWarmGateWaitMs(purpose) {
  if (purpose === "wi" || purpose === "wi-cleanup" || WAITING_LANE_PURPOSE_SET.has(purpose)) {
    return ATLAS_WARM_SHORT_GATE_WAIT_MS;
  }
  return ATLAS_WARM_BULK_GATE_WAIT_MS;
}

// wi / wi-cleanup warms take write-gate intake priority so they jump a backlog of
// queued bulk warms (main-*, embeddings, boot index) instead of waiting it out —
// keeping WI-view freshness during big indexes. The gate ages queued bulk warms
// so they still make progress (no starvation).
export function atlasWarmGatePriority(purpose) {
  return (purpose === "wi" || purpose === "wi-cleanup" || WAITING_LANE_PURPOSE_SET.has(purpose)) ? 1 : 0;
}

export function atlasRuntimeDisabledReasonForRepo(repoRoot) {
  return getAtlasRuntimeDisabledReason()
    || getAtlasRuntimeDisabledReason(repoRoot)
    || getAtlasRuntimeDisabledReason(path.basename(String(repoRoot || "")))
    || getAtlasRuntimeDisabledReason(ledgerDbPath(repoRoot));
}

/** A warm that builds or repairs the repository's main index, not one work item's view. */
function atlasWarmBuildsMainIndex(purpose) {
  return !(purpose === "wi" || purpose === "wi-live" || purpose === "wi-cleanup" || WAITING_LANE_PURPOSE_SET.has(purpose));
}

function noteMainIndexFailure(worker, job, repoRoot, reason) {
  const breaker = noteAtlasIndexFailureForRun(repoRoot, reason);
  if (!breaker.disabled) return;
  worker.emit(job.id, `${C.yellow}[atlas] the main index failed to build ${breaker.failures} times in this run; ATLAS is off for this repository until the next start, and jobs continue with the plain file tools${C.reset}`);
}

function atlasWarmSkippedResult({ payload, purpose, paths, reason, message }) {
  const skippedPaths = paths.length > 0 ? paths : ["."];
  return {
    purpose: /** @type {any} */ (purpose),
    paths_considered: paths.length,
    paths_indexed: 0,
    blobs_ingested: 0,
    blobs_reused: 0,
    ledger_entries_appended: 0,
    view_written: payload.out_view_path || null,
    view_etag: null,
    duration_ms: 0,
    skipped: skippedPaths.map((repo_rel_path) => ({ repo_rel_path, reason, message })),
  };
}

function isAtlasWarmGateBusy(err) {
  return err?.code === "ASYNC_GATE_BUSY" || err?.code === "ASYNC_GATE_TIMEOUT";
}

// A main-generation warm that could not take the root repository mutation
// lock did no work either: it is deferred and bounded exactly like a busy
// SQLite gate instead of being recorded as a succeeded no-op.
function isAtlasWarmMainLockBusy(err) {
  return err?.code === "ATLAS_MAIN_INTAKE_LOCK_UNAVAILABLE";
}

function isAtlasWarmSoftInfrastructureMiss(err) {
  return err?.code === "THREAD_TIMEOUT" || err?.code === "DAEMON_TIMEOUT";
}

export async function runAtlasWarmJob(worker, job, wrappedJob, {
  leaseToken,
  abortSignal = null,
  runtimeBudgetMs = null,
} = {}) {
  const startTime = nowMs();
  let attempt = null;
  let repoRoot = resolveAtlasRepoRoot(worker);
  try {
    const payload = parseJobPayload(job) || {};
    const purpose = String(payload.purpose || "wi");
    const workItem = getWorkItem(job.work_item_id);
    if ((purpose === "wi" || purpose === "wi-live" || WAITING_LANE_PURPOSE_SET.has(purpose))
      && workItem?.merge_state === "merged") {
      // Main refresh and WI cleanup still matter after merge. A WI-local view
      // refresh cannot help a branch that has already closed.
      worker._releaseLease(job, leaseToken, "canceled");
      emitDiagnostic(worker, job.id, `${C.dim}[atlas] canceled obsolete ${purpose} warm for merged WI#${job.work_item_id}${C.reset}`);
      return;
    }
    // A commit refresh reads its WI checkout. Terminal cleanup removes that
    // worktree, after which the refresh can never verify its source.
    const sourceWorktree = typeof payload.worktree_path === "string" ? payload.worktree_path.trim() : "";
    if (purpose === "wi" && sourceWorktree && TERMINAL_WORK_ITEM_STATUSES.includes(workItem?.status)
      && !fs.existsSync(sourceWorktree)) {
      worker._releaseLease(job, leaseToken, "canceled");
      emitDiagnostic(worker, job.id, `${C.dim}[atlas] canceled obsolete ${purpose} warm for ${workItem.status} WI#${job.work_item_id}: its worktree was removed${C.reset}`);
      return;
    }
    if (payload._atlas_repository) {
      repoRoot = await requireProjectSubRepositoryAsync(worker.projectDir, payload._atlas_repository, { signal: abortSignal });
    }
    const clamped = clampPaths(payload.paths);
    // A truncated path list must not silently narrow reindex coverage: for
    // incremental warms, drop the partial hints and force the freshness scan
    // instead — it re-derives staleness from the ledger and covers the
    // dropped tail. (The coalescer sets paths_truncated the same way when its
    // union overflows.)
    const forceFreshnessScan = purpose === "main-incremental"
      && (clamped.truncated || payload.paths_truncated === true);
    const paths = forceFreshnessScan ? [] : clamped.paths;
    if (forceFreshnessScan) payload.paths_truncated = true;
    const config = payload._atlas_repository ? subRepositoryAtlasConfig(repoRoot) : getAtlasIntegrationConfig();
    const disabledReason = atlasRuntimeDisabledReasonForRepo(repoRoot);

    // Runtime disable is transient and clears at next boot. Do not create an
    // attempt row here: releaseWithoutAttemptPenalty previously decremented
    // jobs.attempt_count, but the next attempt number still came from the
    // attempt table, so disabled warms could exceed maxAttempts=1 on paper.
    if (disabledReason) {
      // Parked warms stay queued for the next boot, but jobs fenced on one
      // must not wait for it: the marker lets them lease, and the worker's
      // evidence gate binds them without ATLAS.
      if (payload._atlas_parked_until_boot !== true) {
        job.payload_json = JSON.stringify({ ...(parseJobPayload(job) || {}), _atlas_parked_until_boot: true });
        updateJobPayload(job.id, job.payload_json);
      }
      const released = worker._releaseLease(job, leaseToken, "queued", {
        readyAt: new Date(Date.now() + ATLAS_WARM_DISABLED_REQUEUE_DELAY_MS).toISOString(),
      });
      if (released && job.work_item_id) refreshWorkItemStatus(job.work_item_id);
      emitDiagnostic(worker, job.id, `${C.dim}[atlas] warm (${purpose}) deferred: ATLAS disabled for this run (${disabledReason}) — left queued for next boot${C.reset}`);
      return;
    }
    if (payload._atlas_parked_until_boot === true) {
      const unparked = { ...(parseJobPayload(job) || {}) };
      delete unparked._atlas_parked_until_boot;
      job.payload_json = JSON.stringify(unparked);
      updateJobPayload(job.id, job.payload_json);
      delete payload._atlas_parked_until_boot;
    }

    worker._throwIfKilled?.(job.id);

    attempt = incrementAndCreateAttempt(job.id, leaseToken, "system", "atlas-warm", null);
    if (!attempt) {
      logAttemptSkippedStaleLease(job, "system", "Skipped atlas_warm attempt because the lease was stale or expired");
      worker.emit(job.id, `${C.red}[stale-lease]${C.reset} job #${job.id} atlas_warm — lease lost`);
      return;
    }

    const baselineBranch = payload._atlas_repository && ATLAS_MAIN_GENERATION_PURPOSES.includes(payload.purpose) && payload.branch
      ? payload.branch : await resolveAtlasWarmBaselineBranch(repoRoot);
    const branch = typeof payload.branch === "string" ? payload.branch : (purpose === "wi" ? null : baselineBranch);

    // Bounded runtime guard — surface a deterministic skip if the policy
    // budget has already been exhausted (e.g. shutdown right before lease).
    const elapsed = nowMs() - startTime;
    const budgetMs = atlasWarmRuntimeBudgetMs(purpose, config, runtimeBudgetMs);
    const exceeded = elapsed > budgetMs;

    /** @type {import("../../../atlas/functions/v2/contracts/jobs.js").AtlasWarmJobResult} */
    let result;
    let backend = "atlas-v2-stub";
    if (config?.enabled === false) {
      const reason = config?.disabledReason || config?.skipped || "atlas_disabled";
      result = {
        purpose: /** @type {any} */ (purpose),
        paths_considered: paths.length,
        paths_indexed: 0,
        blobs_ingested: 0,
        blobs_reused: 0,
        ledger_entries_appended: 0,
        view_written: payload.out_view_path || null,
        view_etag: null,
        duration_ms: 0,
        skipped: (paths.length > 0 ? paths : ["."]).map((repo_rel_path) => ({
          repo_rel_path,
          reason: "atlas_disabled",
          message: `ATLAS disabled by configuration: ${reason}`,
        })),
      };
      backend = "atlas-v2-disabled";
    } else if (exceeded) {
      result = {
        purpose: /** @type {any} */ (purpose),
        paths_considered: paths.length,
        paths_indexed: 0,
        blobs_ingested: 0,
        blobs_reused: 0,
        ledger_entries_appended: 0,
        view_written: payload.out_view_path || null,
        view_etag: null,
        duration_ms: 0,
        skipped: paths.map((repo_rel_path) => ({
          repo_rel_path,
          reason: "size_exceeded",
          message: "runtime budget exhausted before warm",
        })),
      };
    } else {
      const real = await runRealWarmer({ payload, branch, paths, worker, jobId: job.id, baselineBranch, repoRoot, abortSignal, timeoutMs: budgetMs - elapsed, config });
      if (real) {
        result = real;
        backend = "atlas-v2";
      } else {
        result = {
          purpose: /** @type {any} */ (purpose),
          paths_considered: paths.length,
          paths_indexed: 0,
          blobs_ingested: 0,
          blobs_reused: 0,
          ledger_entries_appended: 0,
          view_written: payload.out_view_path || null,
          view_etag: null,
          duration_ms: 0,
          skipped: paths.map((repo_rel_path) => ({
            repo_rel_path,
            reason: "unsupported_lang",
            message: "ATLAS v2 ledger not bootstrapped for this repo yet",
          })),
        };
      }
    }
    result.duration_ms = nowMs() - startTime;
    if (purpose === "wi" && (payload.commit_sha || payload.trigger_event === ATLAS_EVENTS.DEV_COMMITTED)
      && result.wi_source_verified !== true) {
      throw new Error(`ATLAS WI source refresh was not verified: ${result.skipped?.[0]?.message || backend}`);
    }
    if (WAITING_LANE_PURPOSE_SET.has(purpose)) {
      const createdAt = Date.parse(String(job?.created_at || ""));
      recordWaitingLaneTelemetry("atlas_execution_finished", {
        workItemId: job.work_item_id,
        jobId: job.id,
        purpose,
        outcome: result.waiting_lane_outcome || "failed",
        reason: result.waiting_lane_reason || "none",
        operation: result.waiting_lane_operation || "none",
        durationMs: result.duration_ms,
        queueWaitMs: Number.isFinite(createdAt) ? Math.max(0, startTime - createdAt) : null,
        tailEntries: result.tail_entries,
        // Snapshot/catch-up are target-local and are excluded from the global
        // Atlas readiness hold by contract.
        globalAtlasHoldMs: 0,
        desiredGeneration: payload.generation,
        appliedGeneration: result.generation,
      });
    }

    logEvent({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.attempt.id,
      event_type: EVENT_TYPES.ATLAS_WARM_COMPLETED,
      actor_type: EVENT_ACTORS.ATLAS,
      message: `ATLAS warm (${purpose}) ${atlasWarmCompletionStatus(result)}: considered=${paths.length} branch=${branch || baselineBranch}`,
      event_json: JSON.stringify({
        purpose,
        branch,
        paths_considered: paths.length,
        backend,
        trigger_event: payload.trigger_event || null,
      }),
    });

    storeArtifact({
      work_item_id: job.work_item_id,
      job_id: job.id,
      attempt_id: attempt.attempt.id,
      artifact_type: "response",
      content_long: JSON.stringify(result),
    });

    setJobResult(job.id, result);

    if (shouldSettleWaitingLaneAtlasPurpose(purpose) && waitingLaneAtlasSettlementAdapter) {
      try {
        await waitingLaneAtlasSettlementAdapter({ job, payload, result });
      } catch (err) {
        logAtlasWarmTelemetry("atlas.waiting_lane.settlement_deferred", {
          job_id: job.id,
          purpose,
          error: errorSummary(err),
        });
      }
    }

    // Budget-sliced resume loop: an embeddings warm that stopped short of
    // parity enqueues the next slice (coalescing with any already-queued one).
    // A slice that made zero progress AND errored does not re-enqueue — that
    // would hot-loop a deterministic failure; the next boot readiness check or
    // pipeline event retries instead.
    if (purpose === "embeddings" && backend === "atlas-v2" && result.embeddings_complete === false) {
      const encoded = Number(result.embeddings_indexed) || 0;
      const remaining = Number(result.embeddings_remaining) || 0;
      if (remaining > 0 && (encoded > 0 || !result.embeddings_error)) {
        try {
          emitEmbeddingsResume({
            payload: {
              target_branch: branch || baselineBranch,
              reason: "warm_incomplete",
              remaining,
            },
            jobId: job.id,
            maxSymbols: Number.isInteger(payload.max_symbols) && payload.max_symbols > 0
              ? payload.max_symbols
              : null,
          });
          emitDiagnostic(worker, job.id, `${C.dim}[atlas] embeddings resume: ${remaining} symbols remaining — next slice queued${C.reset}`);
        } catch { /* best effort — readiness self-repair re-detects the gap */ }
      }
    }

    // A standalone scip-restage only STAGES artifacts; nothing ingests them
    // until a main warm runs (WI warms are hot-view-only and readiness
    // reports staged artifacts as ready, so no repair fires either). When the
    // restage staged fresh artifacts, enqueue the coalescing main-incremental
    // intake now instead of letting the symbols wait for the next unrelated
    // commit.
    if (purpose === "scip-restage" && backend === "atlas-v2" && result.scip_staged_fresh === true) {
      try {
        emitScipStaged({
          payload: {
            target_branch: branch || baselineBranch,
            reason: "scip_restage_staged_fresh",
          },
          jobId: job.id,
        });
        emitDiagnostic(worker, job.id, `${C.dim}[atlas] scip restage staged fresh artifacts — main intake warm queued${C.reset}`);
      } catch { /* best effort — the next main warm ingests staged scip anyway */ }
    }

    const completionStatus = atlasWarmCompletionStatus(result);
    if (atlasWarmBuildsMainIndex(purpose)) {
      if (completionStatus === "failed") noteMainIndexFailure(worker, job, repoRoot, result.generation_proof_reason || "main index publication failed");
      else noteAtlasIndexSuccessForRun(repoRoot);
    }
    const publicationError = atlasWarmPublicationError(result, completionStatus);
    if (publicationError) setJobError(job.id, publicationError);
    completeAttempt(attempt.attempt.id, {
      status: completionStatus,
      ...(publicationError ? { error_text: publicationError } : {}),
      duration_ms: result.duration_ms,
      output_chars: 0,
    });
    if (worker._releaseLease(job, leaseToken, completionStatus) && job.work_item_id) {
      refreshWorkItemStatus(job.work_item_id);
    }
  } catch (err) {
    if (!attempt) {
      const msg = err?.message || String(err);
      worker.emit(job.id, `${C.yellow}[atlas] warm job #${job.id} could not start: ${msg}${C.reset}`);
      logAtlasError("[atlas-warm] job #" + job.id + " failed before attempt creation:", err);
      const killReason = err?._killReason || worker._killReasons?.get?.(job.id);
      const canceled = killReason === "user_canceled" || killReason === "work_item_canceled";
      const interrupted = !canceled && (killReason || err?.name === "AbortError");
      worker._releaseLease(job, leaseToken, canceled ? "canceled" : interrupted ? "queued" : "failed",
        interrupted ? { readyAt: new Date(Date.now() + 5000).toISOString() } : {});
      if (job.work_item_id) refreshWorkItemStatus(job.work_item_id);
      return;
    }
    if (worker._handleDeterministicInterruption?.(job, attempt.attempt.id, startTime, leaseToken, err)) {
      return;
    }
    if (requeueAtlasWarmAfterHostRetire(worker, job, attempt.attempt.id, startTime, leaseToken, err)) {
      return;
    }
    if (deferAtlasWarmAfterEmbeddingStoreBusy(worker, job, attempt.attempt.id, startTime, leaseToken, err)) {
      return;
    }
    if (deferAtlasWarmAfterGateBusy(worker, job, attempt.attempt.id, startTime, leaseToken, err)) {
      return;
    }
    const msg = err?.message || String(err);
    const verbose = isVerboseAtlasErrors();
    worker.emit(job.id, `${C.yellow}[atlas] warm job #${job.id} failed: ${msg}${C.reset}`);
    logAtlasError(`[atlas-warm] job #${job.id} threw:`, err);
    completeAttempt(attempt.attempt.id, {
      status: "failed",
      duration_ms: nowMs() - startTime,
      // Verbose mode: persist the full stack in error_text so an
      // operator can `posse audit` the failed job and see what blew up.
      error_text: verbose ? formatAtlasError(err) : msg,
    });
    try { await wrappedJob?.setError?.(msg); } catch { /* best effort */ }
    try {
      const failedPurpose = String((parseJobPayload(job) || {}).purpose || "wi");
      if (atlasWarmBuildsMainIndex(failedPurpose)) noteMainIndexFailure(worker, job, repoRoot, msg);
    } catch { /* the breaker is best effort; the warm still fails below */ }
    // ATLAS_WARM_JOB_POLICY.maxAttempts is 1 — _retryOrFail dead-letters this.
    worker._retryOrFail(job, leaseToken, msg, { attemptId: attempt.attempt.id });
  }
}

/**
 * Daemon.retire() fails in-flight requests with DAEMON_TRANSPORT_GONE and
 * "daemon host retired", and its contract is that callers retry on the
 * replacement host. Shutdown and wrap-up retire every host, so a warm caught
 * mid-request must not spend its single attempt (max_attempts 1 dead-letters
 * it). A crashed host ("daemon transport exited") still fails normally.
 * @param {any} err
 */
export function isAtlasWarmHostRetired(err) {
  return err?.code === "DAEMON_TRANSPORT_GONE"
    && String(err?.message || "").includes(DAEMON_HOST_RETIRED_MESSAGE);
}

/**
 * Requeue a warm interrupted by a daemon host retire without an attempt
 * penalty, or fail it after bounded deferrals. Returns true when handled.
 * @param {any} worker
 * @param {any} job
 * @param {number} attemptId
 * @param {number} startTime
 * @param {string} leaseToken
 * @param {any} err
 */
export function requeueAtlasWarmAfterHostRetire(worker, job, attemptId, startTime, leaseToken, err) {
  if (!isAtlasWarmHostRetired(err)) return false;
  const payload = parseJobPayload(job) || {};
  const count = Number(payload._atlas_warm_host_retire_deferrals || 0);
  const deferrals = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const exhausted = deferrals >= ATLAS_WARM_HOST_RETIRED_MAX_DEFERRALS;
  const message = exhausted
    ? `ATLAS daemon host retired repeatedly after ${deferrals} deferrals; warm failed`
    : "ATLAS daemon host retired mid-warm — requeuing for the replacement host";
  if (exhausted) setJobError(job.id, message);
  else {
    job.payload_json = JSON.stringify({ ...payload, _atlas_warm_host_retire_deferrals: deferrals + 1 });
    updateJobPayload(job.id, job.payload_json);
  }
  completeAttempt(attemptId, {
    status: exhausted ? "failed" : "interrupted",
    duration_ms: nowMs() - startTime,
    error_text: message,
  });
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    attempt_id: attemptId,
    event_type: EVENT_TYPES.ATLAS_WARM_HOST_RETIRED,
    actor_type: EVENT_ACTORS.ATLAS,
    message,
  });
  const released = exhausted ? worker._releaseLease(job, leaseToken, "failed") : worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", {
    attemptId,
    readyAt: new Date(Date.now() + ATLAS_WARM_HOST_RETIRED_REQUEUE_DELAY_MS).toISOString(),
  });
  if (released && job.work_item_id) refreshWorkItemStatus(job.work_item_id);
  try {
    worker.emit(job.id, `${C.dim}[atlas] warm job #${job.id}: ${message} — ${released ? (exhausted ? "failed" : "requeued") : "lease already released"}${C.reset}`);
  } catch { /* emit is best-effort */ }
  return true;
}

/**
 * A background warm that found the repository's embedding store held (by the
 * boot pass's embedding tail, typically) did no work. It must not wait in the
 * ATLAS background slot, which would block every other atlas_warm, including
 * the WI evidence warms dev jobs gate on. Requeue the same job behind a short
 * delay without an attempt penalty. Waiting on ATLAS is never the job's
 * failure, so there is no cap; the running count is only reported.
 * @param {any} worker
 * @param {any} job
 * @param {number} attemptId
 * @param {number} startTime
 * @param {string} leaseToken
 * @param {any} err
 */
export function deferAtlasWarmAfterEmbeddingStoreBusy(worker, job, attemptId, startTime, leaseToken, err) {
  if (err?.code !== ATLAS_EMBEDDING_STORE_BUSY_CODE) return false;
  const payload = parseJobPayload(job) || {};
  const purpose = String(payload.purpose || "wi");
  const prior = Number(payload._atlas_warm_store_busy_requeues || 0);
  const requeues = (Number.isFinite(prior) && prior > 0 ? Math.floor(prior) : 0) + 1;
  const readyAt = new Date(Date.now() + ATLAS_WARM_EMBEDDING_STORE_BUSY_REQUEUE_DELAY_MS).toISOString();
  job.payload_json = JSON.stringify({ ...payload, _atlas_warm_store_busy_requeues: requeues });
  updateJobPayload(job.id, job.payload_json);
  completeAttempt(attemptId, {
    status: "interrupted",
    duration_ms: nowMs() - startTime,
    error_text: `ATLAS embedding store busy — warm requeued (${requeues})`,
  });
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    attempt_id: attemptId,
    event_type: EVENT_TYPES.ATLAS_WARM_DEFERRED,
    actor_type: EVENT_ACTORS.ATLAS,
    message: `ATLAS warm (${purpose}) deferred: embedding store busy (requeue ${requeues})`,
    event_json: JSON.stringify({
      purpose,
      reason: ATLAS_EMBEDDING_STORE_BUSY_REASON,
      requeues,
      ready_at: readyAt,
      delay_ms: ATLAS_WARM_EMBEDDING_STORE_BUSY_REQUEUE_DELAY_MS,
    }),
  });
  const released = worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId, readyAt });
  if (released && job.work_item_id) refreshWorkItemStatus(job.work_item_id);
  try {
    worker.emit(job.id, `${C.dim}[atlas] warm #${job.id} (${purpose}) waiting for the embedding store; ${released ? `requeued (${requeues})` : "lease already released"}${C.reset}`);
  } catch { /* emit is best-effort */ }
  return true;
}

function atlasWarmGateBusyDeferralCount(payload = {}) {
  const value = Number(payload?._atlas_warm_gate_deferrals || 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * A warm that timed out waiting for the ledger SQLite gate did no work, so it
 * must not be recorded as succeeded. Requeue the same job (later warm events for
 * its target coalesce into it) behind a backoff without an attempt penalty; once
 * it has been deferred ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS times, fail it with
 * reason sqlite_gate_busy. Returns true when it handled the error.
 * @param {any} worker
 * @param {any} job
 * @param {number} attemptId
 * @param {number} startTime
 * @param {string} leaseToken
 * @param {any} err
 */
export function deferAtlasWarmAfterGateBusy(worker, job, attemptId, startTime, leaseToken, err) {
  const lockBusy = isAtlasWarmMainLockBusy(err);
  if (!lockBusy && !isAtlasWarmGateBusy(err)) return false;
  const payload = parseJobPayload(job) || {};
  const purpose = String(payload.purpose || "wi");
  const priorDeferrals = atlasWarmGateBusyDeferralCount(payload);
  // The root-lock wait is the same bound runRealWarmer passes as lockWaitMs.
  const gateWaitMs = lockBusy ? Math.min(atlasWarmGateWaitMs(purpose), 30_000) : atlasWarmGateWaitMs(purpose);
  const reason = lockBusy ? "repository_mutation_lock_busy" : "sqlite_gate_busy";
  const busyWhat = lockBusy ? "repository mutation lock" : "ledger write gate";

  if (priorDeferrals >= ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS) {
    const errorText = `${reason}: ATLAS ${busyWhat} still busy after ${priorDeferrals} deferrals (${err?.message || String(err)})`;
    completeAttempt(attemptId, {
      status: "failed",
      duration_ms: nowMs() - startTime,
      error_text: errorText,
    });
    setJobError(job.id, errorText);
    const released = worker._releaseLease(job, leaseToken, "failed");
    if (released && job.work_item_id) refreshWorkItemStatus(job.work_item_id);
    try {
      worker.emit(job.id, `${C.yellow}[atlas] warm #${job.id} (${purpose}) failed — ${busyWhat} still busy after ${priorDeferrals} deferrals; view left STALE until the next warm${C.reset}`);
    } catch { /* emit is best-effort */ }
    return true;
  }

  const deferrals = priorDeferrals + 1;
  const readyAt = new Date(Date.now() + ATLAS_WARM_GATE_BUSY_REQUEUE_DELAY_MS).toISOString();
  job.payload_json = JSON.stringify({ ...payload, _atlas_warm_gate_deferrals: deferrals });
  updateJobPayload(job.id, job.payload_json);
  completeAttempt(attemptId, {
    status: "interrupted",
    duration_ms: nowMs() - startTime,
    error_text: `ATLAS ${busyWhat} busy after ${gateWaitMs}ms — warm deferred`,
  });
  logEvent({
    work_item_id: job.work_item_id,
    job_id: job.id,
    attempt_id: attemptId,
    event_type: EVENT_TYPES.ATLAS_WARM_DEFERRED,
    actor_type: EVENT_ACTORS.ATLAS,
    message: `ATLAS warm (${purpose}) deferred: ${busyWhat} busy after ${gateWaitMs}ms (${deferrals}/${ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS})`,
    event_json: JSON.stringify({
      purpose,
      reason,
      gate_wait_ms: gateWaitMs,
      deferrals,
      max_deferrals: ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS,
      ready_at: readyAt,
      delay_ms: ATLAS_WARM_GATE_BUSY_REQUEUE_DELAY_MS,
    }),
  });
  const released = worker._releaseWithoutAttemptPenalty(job, leaseToken, "queued", { attemptId, readyAt });
  if (released && job.work_item_id) refreshWorkItemStatus(job.work_item_id);
  try {
    worker.emit(job.id, `${C.yellow}[atlas] warm #${job.id} (${purpose}) deferred — ${busyWhat} busy after ${gateWaitMs}ms; ${released ? `requeued (${deferrals}/${ATLAS_WARM_GATE_BUSY_MAX_DEFERRALS})` : "lease already released"}; view left STALE until it runs${C.reset}`);
  } catch { /* emit is best-effort */ }
  return true;
}

/**
 * Delegate the warm to the persistent Atlas-Conductor daemon, which hosts a
 * `ParseEngine` over warm Ledger/View handles for the whole session (no per-job
 * thread spawn or DB reopen). The parent holds the process-wide SQLite write
 * gate for the ledger path until the warm's ledger/view work is durable, so no
 * other main-thread writer races the conductor; the conductor serializes its
 * own ops internally on its write-queue semaphore. The deferred embedding flush
 * that follows writes only the embedding store, so the gate is released before
 * it: holding it across that encode timed out worktree joins waiting on the
 * ledger. ParseEngine writes the merged view itself from the job's
 * `out_view_path`.
 *
 * Progress is coarser than the old per-job worker: the Daemon transport is
 * strict request/response, so ParseEngine's per-stage `onProgress` lines are not
 * streamed back. The completion result is unchanged. (Streaming progress would
 * need a Daemon protocol extension — tracked as a follow-up.)
 *
 * Verbose ATLAS error mode re-throws errors at this boundary so the outer
 * executor turns them into a job failure with the full stack in `error_text`.
 *
 * @param {{
 *   payload: any,
 *   branch: string | null,
 *   paths: string[],
 *   worker: any,
 *   jobId: number,
 *   baselineBranch: string,
 *   repoRoot: string,
 *   abortSignal?: AbortSignal | null,
 *   timeoutMs?: number | null,
 *   config?: any,
 * }} args
 * @returns {Promise<import("../../../atlas/functions/v2/contracts/jobs.js").AtlasWarmJobResult | null>}
 */
async function runRealWarmer({ payload, branch, paths, worker, jobId, baselineBranch, repoRoot, abortSignal = null, timeoutMs = null, config = null }) {
  try {
    const ledgerPath = ledgerDbPath(repoRoot);
    const purpose = String(payload?.purpose || "wi");
    // Skip if the surrounding .posse runtime directory does not exist —
    // that means no posse project is bootstrapped here.
    const fsExistsRuntime = (() => {
      try { return fs.existsSync(ledgerPath) || fs.existsSync(repoRoot + "/.posse"); }
      catch { return false; }
    })();
    if (!fsExistsRuntime) {
      logAtlasWarmTelemetry("atlas.warm.skipped", {
        outcome: "runtime_missing",
        job_id: jobId,
        purpose,
        branch: branch || payload?.branch || null,
        baseline_branch: baselineBranch || null,
        repo_root_basename: path.basename(String(repoRoot || "")) || null,
        path_count: Array.isArray(paths) ? paths.length : 0,
      });
      return null;
    }
    const label = `ATLAS warm conductor job #${jobId}`;
    const budgetMs = Math.max(1, Number(timeoutMs) || Number(ATLAS_WARM_JOB_POLICY.maxRuntimeMs) || 60_000);
    const gateWaitMs = atlasWarmGateWaitMs(purpose);
    const gatePriority = atlasWarmGatePriority(purpose);
    config ||= getAtlasIntegrationConfig();
    const warmTelemetry = atlasWarmTelemetryContext({ jobId, purpose, branch: branch || payload?.branch || null, baselineBranch, repoRoot, paths, budgetMs, timeoutMs });
    // The conductor caches DB handles per (ledgerPath|dbPath) target. `warm` is
    // ledger-only — ParseEngine resolves and writes its own view from the job's
    // out_view_path — so dbPath here is just a stable per-repo handle-cache key.
    const viewKeyPath = branchViewPath(repoRoot, baselineBranch);
    const mainPurpose = ATLAS_MAIN_GENERATION_PURPOSES.includes(purpose);
    const job = {
      ...payload,
      purpose,
      branch: branch || payload?.branch || undefined,
      paths,
      ...(mainPurpose && !payload?.out_view_path ? { out_view_path: viewKeyPath } : {}),
    };
    logAtlasWarmTelemetry("atlas.warm.conductor_dispatch", {
      ...warmTelemetry,
      outcome: "started",
      label,
    });
    emitAtlasWarmProgress(worker, jobId, { stage: purpose, text: "dispatched to conductor" });
    const conductor = getSharedConductor();
    // Feed the conductor's now-streamed per-stage progress to BOTH the job log
    // line and the live ATLAS/ONNX readiness bars in the TUI.
    const tracksGlobalReadiness = !payload._atlas_repository && !WAITING_LANE_PURPOSE_SET.has(purpose);
    const onProgress = (event) => {
      emitAtlasWarmProgress(worker, jobId, event);
      if (tracksGlobalReadiness) warmReadinessProgress(event);
    };
    let warmOk = false;
    let readinessStarted = false;
    // A warm that may write vectors (its streaming intake or its embedding
    // flush, both inside conductor.warm) first takes the repository's
    // embedding store, which the boot pass holds for its whole run: the
    // vector sidecars take no file locks, so a concurrent save would be
    // last-writer-wins. It never waits for the store in the ATLAS background
    // slot: a busy store throws ATLAS_EMBEDDING_STORE_BUSY_CODE before the
    // root lock, the ledger gate, or readiness, and the executor requeues the
    // job (deferAtlasWarmAfterEmbeddingStoreBusy).
    const withEmbeddingStore = (/** @type {() => Promise<any>} */ run) => {
      const start = () => {
        if (tracksGlobalReadiness) {
          warmReadinessStarted();
          readinessStarted = true;
        }
        return run();
      };
      if (!warmPurposeWritesEmbeddings(purpose, config)) return start();
      const storePath = embeddingStoreGatePath(repoRoot);
      return runIfEmbeddingStoreFree(storePath, ({ storeHeld }) => {
        if (!storeHeld) {
          throw Object.assign(
            new Error(`ATLAS embedding store busy (${storePath}): another pass is writing vectors`),
            { code: ATLAS_EMBEDDING_STORE_BUSY_CODE },
          );
        }
        return start();
      }, { label: `${label} embedding store` });
    };
    try {
      const executeWarm = (sourceProof = null, sourceLockHeld = false) => runSqliteWriteUntilReleased(
        ledgerPath,
        async ({ release, gateInfo }) => {
          const conductorStartedAt = nowMs();
          logAtlasWarmTelemetry("atlas.warm.conductor_start", {
            ...warmTelemetry,
            sqlite_wait_ms: gateInfo.waitMs ?? null,
            sqlite_depth_at_enqueue: gateInfo.depthAtEnqueue ?? null,
            sqlite_in_flight_at_enqueue: gateInfo.inFlightAtEnqueue ?? null,
            sqlite_mode: gateInfo.mode || null,
          });
          try {
            const result = await conductor.warm(
              {
                ledgerPath,
                dbPath: viewKeyPath,
                repoRoot,
                branch: baselineBranch,
                scipMode: config?.scipMode,
                scipDir: config?.scipDir,
                config,
                job: sourceLockHeld
                  ? { ...job, source_proof: sourceProof, source_lock_held: true }
                  : job,
              },
              // The conductor gets its OWN full runtime budget, measured from
              // gate acquisition — gate-wait is bounded separately by waitMs
              // below and must not be charged against the conductor deadline.
              { signal: abortSignal, timeoutMs: budgetMs, onProgress, onSourceIntakeDone: release },
            );
            if (result.generation_proof_reason === "durable_generation_publication_failed") {
              logAtlasWarmTelemetry("atlas.main_generation.not_published", {
                ...warmTelemetry,
                reason: result.generation_proof_reason,
                error: result.generation_publish_error || null,
              });
            }
            logAtlasWarmTelemetry("atlas.warm.conductor_result", {
              ...warmTelemetry,
              outcome: atlasWarmCompletionStatus(result) === "succeeded" ? "ok" : "error",
              duration_ms: nowMs() - conductorStartedAt,
              ...(purpose === "wi" ? {
                writer_queue_ms: result?.wi_writer_wait_ms ?? null,
                publication_ms: result?.wi_publication_ms ?? null,
                view_action: result?.wi_view_action ?? null,
                shared: result?.wi_shared === true,
              } : {}),
              paths_indexed: Number(result?.paths_indexed) || 0,
              blobs_ingested: Number(result?.blobs_ingested) || 0,
              ledger_entries_appended: Number(result?.ledger_entries_appended) || 0,
              embeddings_complete: result?.embeddings_complete ?? null,
              waiting_lane_outcome: WAITING_LANE_PURPOSE_SET.has(purpose)
                ? (result?.waiting_lane_outcome || null)
                : null,
              waiting_lane_operation: WAITING_LANE_PURPOSE_SET.has(purpose)
                ? (result?.waiting_lane_operation || null)
                : null,
              tail_entries: WAITING_LANE_PURPOSE_SET.has(purpose)
                ? (Number(result?.tail_entries) || 0)
                : null,
              global_dispatch_hold_ms: WAITING_LANE_PURPOSE_SET.has(purpose) ? 0 : null,
            });
            return result;
          } catch (err) {
            logAtlasWarmTelemetry("atlas.warm.conductor_result", {
              ...warmTelemetry,
              outcome: "error",
              duration_ms: nowMs() - conductorStartedAt,
              error: errorSummary(err),
            });
            throw err;
          }
        },
        {
          label,
          waitMs: gateWaitMs,
          priority: gatePriority,
          onCancel: (info = {}) => {
            logAtlasWarmTelemetry("atlas.warm.sqlite_gate", {
              ...warmTelemetry,
              outcome: "timeout",
              status: "canceled",
              wait_ms: info.waitMs ?? null,
              depth_at_enqueue: info.depthAtEnqueue ?? null,
              in_flight_at_enqueue: info.inFlightAtEnqueue ?? null,
              label: info.label || label,
              error: errorSummary(info.error),
            });
          },
          onRelease: (info = {}) => {
            logAtlasWarmTelemetry("atlas.warm.sqlite_gate", {
              ...warmTelemetry,
              outcome: info.status === "fulfilled" ? "released" : "error",
              status: info.status || null,
              wait_ms: info.waitMs ?? null,
              depth_at_enqueue: info.depthAtEnqueue ?? null,
              in_flight_at_enqueue: info.inFlightAtEnqueue ?? null,
              sqlite_mode: info.mode || null,
              label: info.label || label,
              error: errorSummary(info.error),
            });
          },
        },
      );
      const result = await withEmbeddingStore(() => !isAtlasMainGenerationPurpose(purpose)
        ? executeWarm()
        : withAtlasMainSourceProofLock({
            repoRoot,
            targetBranch: payload?.target_branch || baselineBranch,
            expectedGitOid: payload?.git_oid || payload?.target_git_oid || null,
            signal: abortSignal,
            lockWaitMs: Math.min(gateWaitMs, 30_000),
            run: (sourceProof, lock) => {
              if (!lock.held) {
                throw Object.assign(
                  new Error("ATLAS main warm could not acquire the repository mutation lock"),
                  { code: "ATLAS_MAIN_INTAKE_LOCK_UNAVAILABLE" },
                );
              }
              return executeWarm(sourceProof, true);
            },
          }));
      warmOk = atlasWarmCompletionStatus(result) === "succeeded";
      return result;
    } finally {
      if (readinessStarted) warmReadinessDone(warmOk);
    }
  } catch (err) {
    const purpose = String(payload?.purpose || "wi");
    const message = /** @type {any} */ (err)?.message || String(err);
    if (err?.code === ATLAS_EMBEDDING_STORE_BUSY_CODE) {
      logAtlasWarmTelemetry("atlas.warm.skipped", {
        ...atlasWarmTelemetryContext({ jobId, purpose, branch: branch || payload?.branch || null, baselineBranch, repoRoot, paths, budgetMs: timeoutMs, timeoutMs }),
        outcome: ATLAS_EMBEDDING_STORE_BUSY_REASON,
        error: errorSummary(err),
      });
      // No work was done; the executor requeues the job without a penalty.
      throw err;
    }
    if (isAtlasWarmGateBusy(err)) {
      logAtlasWarmTelemetry("atlas.warm.skipped", {
        ...atlasWarmTelemetryContext({ jobId, purpose, branch: branch || payload?.branch || null, baselineBranch, repoRoot, paths, budgetMs: timeoutMs, timeoutMs }),
        outcome: "sqlite_gate_busy",
        error: errorSummary(err),
      });
      // The warm did no work, so the view is STALE. Rethrow so the executor
      // defers the job (deferAtlasWarmAfterGateBusy) instead of recording a
      // no-op result as succeeded.
      throw err;
    }
    if (isAtlasWarmMainLockBusy(err)) {
      logAtlasWarmTelemetry("atlas.warm.skipped", {
        ...atlasWarmTelemetryContext({ jobId, purpose, branch: branch || payload?.branch || null, baselineBranch, repoRoot, paths, budgetMs: timeoutMs, timeoutMs }),
        outcome: "repository_mutation_lock_busy",
        error: errorSummary(err),
      });
      // Same contract as the busy gate above: no work was done, so the
      // executor defers the job (deferAtlasWarmAfterGateBusy).
      throw err;
    }
    if (err?._killReason || err?.code === "THREAD_ABORTED" || err?.name === "AbortError"
      || err?.code === "DAEMON_ABORTED" || err?.code === "DAEMON_TRANSPORT_GONE") {
      throw err;
    }
    if (isAtlasWarmSoftInfrastructureMiss(err) && !isVerboseAtlasErrors()) {
      logAtlasWarmTelemetry("atlas.warm.skipped", {
        ...atlasWarmTelemetryContext({ jobId, purpose, branch: branch || payload?.branch || null, baselineBranch, repoRoot, paths, budgetMs: timeoutMs, timeoutMs }),
        outcome: "infrastructure_timeout",
        error: errorSummary(err),
      });
      return atlasWarmSkippedResult({ payload, purpose, paths, reason: "infra_unavailable", message });
    }
    // The .posse runtime exists, so warming SHOULD have worked. A
    // failure here is a real bug, not "not ready" — surface it.
    try {
      worker.emit(jobId, `${C.yellow}[atlas] warm failed: ${message}${C.reset}`);
    } catch { /* ignore */ }
    logAtlasError("[atlas-warm] runRealWarmer threw (job #" + jobId + "):", err);
    if (isVerboseAtlasErrors() || isAtlasMainGenerationPurpose(purpose)) {
      // Re-throw so the outer executor records the full stack on the
      // attempt and marks the job failed. Operators set the env var
      // when they want hard-fail visibility; default mode preserves
      // the legacy fall-back-to-stub behavior. A main-generation warm
      // always fails here: its "not bootstrapped" stub would complete as
      // succeeded and tell waiters the merge replay / refresh landed.
      throw err;
    }
    return null;
  }
}

/**
 * @param {any} worker
 * @param {number} jobId
 * @param {Record<string, unknown>} event
 */
function emitAtlasWarmProgress(worker, jobId, event = {}) {
  const text = typeof event?.text === "string" ? event.text.trim() : "";
  if (!text) return;
  const stage = typeof event?.stage === "string" && event.stage.trim() ? ` ${event.stage.trim()}` : "";
  try {
    emitDiagnostic(worker, jobId, `${C.dim}[atlas] warm${stage}: ${text}${C.reset}`);
  } catch {
    // Progress is observational.
  }
}

/**
 * @param {any} worker
 * @returns {string}
 */
export function resolveAtlasRepoRoot(worker) {
  if (worker && typeof worker.repoRoot === "string" && worker.repoRoot) return worker.repoRoot;
  if (worker && typeof worker.projectDir === "string" && worker.projectDir) return worker.projectDir;
  if (worker && typeof worker?.context?.repoRoot === "string") return worker.context.repoRoot;
  return process.cwd();
}
