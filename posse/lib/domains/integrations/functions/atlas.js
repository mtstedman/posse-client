import { nativeWorkerSettings } from "../../../shared/native/functions/worker-settings.js";
import { shouldConsiderScipRestage as shouldAutoRestageScip } from "./atlas-restage-policy.js";
import { isAbortLikeError as isAbortLikeAtlasError } from "../../../shared/concurrency/functions/abort-classification.js";
// @ts-check
//
// ATLAS v2-native integration facade.
//
// This is the single ATLAS integration surface. ATLAS tools go through the
// in-process v2 ledger/view backend.

import fs from "fs";
import { frozenResearchFixtureEnabled, verifyFrozenResearchFixture } from "../../runtime/functions/frozen-research-fixture.js";
import path from "path";
import { fileURLToPath } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { getDb } from "../../../shared/storage/functions/index.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { appendRunTelemetry } from "../../../shared/telemetry/functions/run-telemetry.js";
import { isExternallyRoutedAtlasTool } from "./deterministic-mcp/tool-descriptors.js";
import { POSSE_MCP_GATEWAY_TRANSPORT } from "../../../catalog/mcp.js";
import { GIT_READ_ROUTE } from "../../../catalog/binary.js";
import { Ledger } from "../../atlas/classes/v2/Ledger.js";
import { View as AtlasView } from "../../atlas/classes/v2/View.js";
import { viewFingerprintForOptions } from "../../atlas/classes/v2/ViewBuilder.js";
import { ParseEngine } from "../../atlas/classes/v2/ParseEngine.js";
import { getSharedConductor } from "../../atlas/functions/v2/parse/conductor.js";
import { getSharedAtlasToolExecutor } from "../../atlas/functions/v2/tools/executor.js";
import { reconcileWiSource } from "../../atlas/functions/v2/wi-source-proof.js";
import { resolveTargetBranchAsync } from "../../git/functions/target-branch.js";
import { gitCurrentHashAsync, gitExec, gitExecAsync } from "../../git/functions/utils.js";
import { withWorktreeLockAsync } from "../../git/functions/worktree-locks.js";
import { atlasDatabaseDir, branchViewPath, ledgerBranchForWi, mainViewPath } from "../../atlas/functions/v2/runtime-paths.js";
import { sha256Hex } from "../../atlas/functions/v2/hash.js";
import { describeScipStagingState, ensureScipStaged } from "../../atlas/functions/v2/scip/stager.js";
import { readScipBatchCoverage } from "../../atlas/functions/v2/scip/batch-coverage.js";
import { listScipFiles } from "../../atlas/functions/v2/scip/ingester.js";
import { scopePathsForScipSourceLanguages } from "../../atlas/functions/v2/scip/source-scope.js";
import { scipBasenameSourceLanguages } from "../../atlas/functions/v2/scip-progress.js";
import { openViewWithMeta, viewFreshness } from "../../atlas/functions/v2/view-health.js";
import {
  atlasMainRecheckRequestApplies,
  mainIntakeStatePath,
  readAtlasMainIntakeState,
  readAtlasMainRecheckRequest,
  requestAtlasMainRepositoryRecheck,
} from "../../atlas/functions/v2/main-intake-state.js";
import { adoptPublishedAtlasMainGeneration, withAtlasMainSourceProofLock } from "../../atlas/functions/v2/main-generation.js";
import { ATLAS_JOIN_REQUEUE_DELAY_MS } from "../../../catalog/scheduler-lifecycle.js";
import { runSqliteWriteUntilReleased } from "../../../shared/concurrency/functions/sqlite-gate.js";
import { embeddingStoreGatePath, runEmbeddingStoreWrite } from "../../atlas/functions/v2/embeddings/store-gate.js";
import { ThreadManager } from "../../../shared/concurrency/classes/ThreadManager.js";
import { heartbeatAuthManager } from "../../../shared/native/classes/HeartbeatAuthManager.js";
import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";
import { sanitizeWorkerExecArgv } from "../../runtime/functions/worker-exec-argv.js";
import { getAtlasV2BootTimeoutMs } from "../../settings/functions/tunables.js";
import { recordEmbeddingForensics, errorForTelemetry } from "../../atlas/functions/v2/embeddings/forensics.js";
import { resetAtlasRebuildableData } from "../../atlas/functions/v2/data-schema-reset.js";
import { warmReadinessProgress, warmReadinessSeed, warmReadinessStarted } from "../../atlas/functions/v2/warm-progress.js";
import { formatAtlasError, isVerboseAtlasErrors, logAtlasError } from "../../atlas/functions/v2/verbose-errors.js";
import { isAuthoritativeAtlasV2Mode, normalizeAtlasScipMode, shouldRunScipPhase, shouldUseAtlasV2 } from "./atlas-v2-mode.js";
import { ATLAS_ROLE_ORDER, applyAtlasBootEnv, buildAtlasBootEnv, __resetAtlasRuntimeDisabledForTests, disableAtlasForRun, noteAtlasIndexFailureForRun, getAtlasIntegrationConfig, getAtlasProviderSupport as getConfiguredAtlasProviderSupport, getAtlasRouteForRole, getAtlasRuntimeDisabledReason, invalidateAtlasIntegrationConfigCache, isAtlasRuntimeDisabled, loadAdaptiveSplitTarget, normalizeAtlasRuntimeDisableRepoKey, resolveAtlasAssignmentUnit, resolveSplitAssignment, withAtlasConfigOverrides } from "./atlas/config.js";
import {
  emitMainAdvanced as emitAtlasV2MainAdvanced,
  emitWiCleanup as emitAtlasV2WiCleanup,
  isAtlasV2EmissionEnabled as isAtlasV2PipelineEmissionEnabled,
  observeAtlasHostLease,
} from "../../atlas/classes/v2/PipelineHooks.js";
import { resolveAtlasRepoTarget, resolveAtlasRepoTargetAsync } from "./atlas/repo.js";
import { normalizeWaitingLaneGeneration, waitingLaneGenerationsEqual } from "../../../catalog/waiting-lane.js";
import { normalizeAtlasCodeWindowPolicy } from "../../../catalog/atlas-tools.js";
import { getEffectiveCodeWindowPolicy } from "../../atlas/functions/v2/retrieval/policy.js";
import { ATLAS_BOOT_REINDEX_POLICY_VALUES, ATLAS_BOOT_VIEWS_READY_EVENT } from "../../../catalog/atlas.js";

export {
  ATLAS_ROLE_ORDER,
  applyAtlasBootEnv,
  buildAtlasBootEnv,
  __resetAtlasRuntimeDisabledForTests,
  disableAtlasForRun,
  noteAtlasIndexFailureForRun,
  getAtlasIntegrationConfig,
  getAtlasRouteForRole,
  getAtlasRuntimeDisabledReason,
  invalidateAtlasIntegrationConfigCache,
  isAtlasRuntimeDisabled,
  normalizeAtlasRuntimeDisableRepoKey,
  resolveAtlasAssignmentUnit,
  resolveAtlasRepoTarget,
  resolveAtlasRepoTargetAsync,
  withAtlasConfigOverrides,
};
export { runAtlasTreeCompressionModelPass } from "./atlas/tree-compression.js";
export { computeAtlasLayerReadiness, summarizeAtlasReadiness } from "../../atlas/functions/v2/readiness.js";
export { enqueueAtlasSelfRepair } from "../../atlas/functions/v2/self-repair.js";
import { enqueueAtlasSelfRepair as enqueueAtlasSelfRepairSync } from "../../atlas/functions/v2/self-repair.js";

// Stay in the writer queue during the former retry delay. A release can
// wake the join immediately, without giving up its place or repeating setup.
const ATLAS_FORK_BRANCH_WAIT_MS = 120_000 + ATLAS_JOIN_REQUEUE_DELAY_MS;

const ATLAS_V2_BOOT_WORKER_URL = new URL("./atlas-v2-boot-worker.js", import.meta.url);
// Boot-time main-view freshness checks run in a worker thread so their
// synchronous repo-walk / better-sqlite3 work never blocks the CLI event loop
// (which would starve the scheduler's lock-renew heartbeat). SCIP staging is no
// longer kicked from here — the boot warm worker stages it inline, concurrently
// with the tree-sitter parse (see ParseEngine.handleWarmJob).
const VIEW_INSPECT_WORKER_URL = new URL("../../atlas/functions/v2/view-inspect-worker.js", import.meta.url);
const ATLAS_BOOT_THREAD_MANAGER = new ThreadManager();
const ATLAS_MAIN_WARM_PURPOSES = new Set(["main-incremental", "main-full", "main-merge", "scip-restage"]);
const ATLAS_V2_BOOT_WORKER_STOP_GRACE_MS = 10_000;

/**
 * Run the boot main-view freshness check in a worker thread.
 * @param {any} [args]
 * @returns {Promise<{ exists: boolean, readable: boolean, branchMatches: boolean, current: boolean, meta?: any, freshness?: any, materialization?: any, ledgerFormat?: any, error: string | null }>}
 */
function inspectMainViewForBootInWorker({
  viewPath,
  branch,
  ledgerDbPath = null,
  timeoutMs = 120_000,
  signal = null,
  layerMerge = null,
  treeCompressionMode = "off",
} = {}) {
  return ATLAS_BOOT_THREAD_MANAGER.run(VIEW_INSPECT_WORKER_URL, {
    label: "ATLAS boot view inspect",
    timeoutMs,
    signal,
    workerData: { ...nativeWorkerSettings(process.cwd()), viewPath, branch, ledgerDbPath, layerMerge, treeCompressionMode },
  });
}

const ATLAS_READINESS_WORKER_URL = new URL("../../atlas/functions/v2/readiness-worker.js", import.meta.url);

/**
 * Worker-backed enqueueAtlasSelfRepair: the readiness inspection (synchronous
 * better-sqlite3 COUNT(*) scans over view symbols and per-model vectors) runs
 * in a worker thread so a mid-run repair — e.g. backgrounded boot work failing
 * after the TUI attached — never blocks the CLI event loop or starves the
 * scheduler's lock-renew heartbeat. The repair-warm enqueues themselves stay
 * on the main thread (cheap, coalescing outbox writes). Falls back to the
 * inline inspection if the worker fails — self-repair must stay best-effort.
 *
 * @param {{
 *   repoRoot: string,
 *   config?: Record<string, any>,
 *   reason?: string,
 *   targetBranch?: string,
 *   onError?: (err: Error) => void,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<ReturnType<typeof enqueueAtlasSelfRepairSync>>}
 */
export async function enqueueAtlasSelfRepairInWorker({
  repoRoot,
  config = {},
  reason = "unspecified",
  targetBranch = "main",
  onError = undefined,
  timeoutMs = 120_000,
}) {
  if (config?.enabled === false) {
    return { ok: false, skipped: "atlas_disabled", summary: "atlas disabled", layers: [], actions: [] };
  }
  let readiness = null;
  try {
    readiness = await ATLAS_BOOT_THREAD_MANAGER.run(ATLAS_READINESS_WORKER_URL, {
      label: "ATLAS readiness inspect",
      timeoutMs,
      workerData: { ...nativeWorkerSettings(repoRoot), repoRoot, config },
    });
  } catch {
    readiness = null; // worker unavailable — fall back to the inline scan
  }
  return enqueueAtlasSelfRepairSync({ repoRoot, config, reason, targetBranch, onError, readiness });
}
const ATLAS_POST_COMMIT_HOOK_BEGIN = "# >>> POSSE ATLAS REINDEX (managed) >>>";
const ATLAS_POST_COMMIT_HOOK_END = "# <<< POSSE ATLAS REINDEX (managed) <<<";
const LEGACY_SDL_POST_COMMIT_HOOK_BEGIN = "# >>> POSSE SDL REINDEX (managed) >>>";
const LEGACY_SDL_POST_COMMIT_HOOK_END = "# <<< POSSE SDL REINDEX (managed) <<<";

function cloneArray(value) {
  return Array.isArray(value) ? [...value] : [];
}

function toPosixPath(value) {
  return String(value || "").replace(/\\/g, "/");
}

function shQuote(value) {
  return `'${toPosixPath(value).replace(/'/g, "'\"'\"'")}'`;
}

function stripManagedHookBlock(content = "", beginMarker = "", endMarker = "") {
  const begin = String(content || "").indexOf(beginMarker);
  if (begin === -1) return String(content || "");
  const end = String(content || "").indexOf(endMarker, begin);
  if (end === -1) return String(content || "").slice(0, begin).trimEnd();
  const before = String(content || "").slice(0, begin).trimEnd();
  const after = String(content || "").slice(end + endMarker.length).trimStart();
  return [before, after].filter(Boolean).join("\n\n");
}

function resolveAtlasGitHooksDir(cwd = null, execImpl = null) {
  const repoCwd = path.resolve(cwd || process.cwd());
  const gitPath = path.join(repoCwd, ".git");
  try {
    const stat = fs.statSync(gitPath);
    if (stat.isDirectory()) return path.join(gitPath, "hooks");
  } catch {
    // Fall through to git, which handles linked worktrees.
  }

  try {
    let raw = "";
    if (typeof execImpl === "function") {
      const out = /** @type {any} */ (execImpl(["rev-parse", "--git-path", "hooks"], {
        cwd: repoCwd,
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      }) || {});
      if (Number.isInteger(out.status) && out.status !== 0) return null;
      raw = String(out.stdout || out || "").trim();
    } else {
      raw = String(gitExec(["rev-parse", "--git-path", "hooks"], repoCwd, {
        timeoutMs: 10000,
        maxBuffer: 1024 * 128,
      }) || "").trim();
    }
    return raw ? path.resolve(repoCwd, raw) : null;
  } catch {
    return null;
  }
}

function buildAtlasPostCommitHookBlock(repoCwd) {
  const modulePath = fileURLToPath(new URL("./atlas-post-commit.js", import.meta.url));
  const logPath = path.join(repoCwd, ".posse", "logs", "atlas-post-commit.log");
  return [
    ATLAS_POST_COMMIT_HOOK_BEGIN,
    "# Auto-generated by Posse. Emits ATLAS v2 warm events after merge commits.",
    `POSSE_ATLAS_LOG=${shQuote(logPath)}`,
    `mkdir -p "$(dirname "$POSSE_ATLAS_LOG")" 2>/dev/null || true`,
    `if [ -f "$POSSE_ATLAS_LOG" ]; then`,
    `  SZ=$(wc -c < "$POSSE_ATLAS_LOG" 2>/dev/null || echo 0)`,
    `  [ "\${SZ:-0}" -gt 1048576 ] && mv -f "$POSSE_ATLAS_LOG" "$POSSE_ATLAS_LOG.1"`,
    `fi`,
    `POSSE_ATLAS_HOOK_TOP=$(git rev-parse --show-toplevel 2>/dev/null || pwd)`,
    `if [ "$POSSE_ATLAS_HOOK_TOP" = ${shQuote(repoCwd)} ]; then`,
    `  (`,
    `    cd ${shQuote(repoCwd)} || exit 0`,
    `    NODE_BIN="\${POSSE_NODE:-node}"`,
    `    if command -v "$NODE_BIN" >/dev/null 2>&1; then POSSE_ATLAS_NODE_BIN="$NODE_BIN"; else POSSE_ATLAS_NODE_BIN=${shQuote(process.execPath)}; fi`,
    `    {`,
    `      echo "--- $(date -u +%FT%TZ) commit=$(git rev-parse --short HEAD 2>/dev/null) ---"`,
    `      POSSE_HOOK_CONTEXT=1 "$POSSE_ATLAS_NODE_BIN" ${shQuote(modulePath)} ${shQuote(repoCwd)} --merge-only`,
    `      echo "[exit=$?]"`,
    `    } >> "$POSSE_ATLAS_LOG" 2>&1`,
    `  ) || true`,
    `else`,
    `  echo "--- $(date -u +%FT%TZ) skipped linked worktree=$POSSE_ATLAS_HOOK_TOP ---" >> "$POSSE_ATLAS_LOG" 2>&1 || true`,
    `fi`,
    ATLAS_POST_COMMIT_HOOK_END,
  ].join("\n");
}

function normalizeProvider(providerName = "claude") {
  return String(providerName || "claude").trim().toLowerCase() || "claude";
}

function normalizeRole(role = "unknown") {
  return String(role || "unknown").trim().toLowerCase() || "unknown";
}

function resolveFallbackMode(config = {}) {
  return (config.normalizedMode || config.mode) === "required" ? "fail" : "preload";
}



function resolveAtlasV2BootTimeoutMs(value = null, config = null) {
  if (value != null && String(value).trim() !== "") {
    const explicit = Number(value);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  }
  if (config?.bootTimeoutMs != null && String(config.bootTimeoutMs).trim() !== "") {
    const configured = Number(config.bootTimeoutMs);
    if (Number.isFinite(configured) && configured >= 0) return configured;
  }
  return getAtlasV2BootTimeoutMs();
}

function normalizeAtlasBootReindexPolicy(value = null) {
  const raw = String(value || "").trim().toLowerCase();
  return ATLAS_BOOT_REINDEX_POLICY_VALUES.includes(raw) ? raw : "smart";
}

function atlasBootLedgerNeedsReset(viewStatus = null) {
  return viewStatus?.ledgerFormat?.resetNeeded === true;
}

function atlasBootViewCorruptionError(viewStatus = null) {
  const error = viewStatus?.error || viewStatus?.ledgerFormat?.error || "";
  return error && isAtlasGraphCorruptionError(error) ? error : "";
}

function atlasBootFreshnessRequiresFullWarm(viewStatus = null) {
  const reason = String(viewStatus?.freshness?.reason || "").toLowerCase();
  return /layer-merge|schema|format/.test(reason);
}

/** @param {{ ledgerPresent?: boolean, mainViewPresent?: boolean, viewStatus?: any, policy?: string }} [state] */
function atlasBootRequiresFullWarm({ ledgerPresent, mainViewPresent, viewStatus = null, policy = "smart" } = {}) {
  if (policy === "always") return true;
  if (!ledgerPresent || !mainViewPresent) return true;
  if (!viewStatus?.branchMatches) return true;
  if (atlasBootLedgerNeedsReset(viewStatus)) return true;
  if (atlasBootViewCorruptionError(viewStatus)) return true;
  if (atlasBootFreshnessRequiresFullWarm(viewStatus)) return true;
  return false;
}

/** @param {{ ledgerPresent?: boolean, mainViewPresent?: boolean, viewStatus?: any }} [state] */
function atlasBootIndexCurrent({ ledgerPresent, mainViewPresent, viewStatus = null } = {}) {
  return !!(
    ledgerPresent
    && mainViewPresent
    && viewStatus?.branchMatches
    && viewStatus?.current
    && !atlasBootLedgerNeedsReset(viewStatus)
    && !atlasBootViewCorruptionError(viewStatus)
  );
}

/** @param {{ ledgerPresent?: boolean, mainViewPresent?: boolean, viewStatus?: any, policy?: string, purpose?: string }} [state] */
function atlasBootIndexNotice({
  ledgerPresent,
  mainViewPresent,
  viewStatus = null,
  policy = "smart",
  purpose = "main-full",
} = {}) {
  const mode = purpose === "main-incremental" ? "incremental" : "full";
  const cold = mode === "full";
  const make = (reason, text, detail = null) => ({
    cold,
    reason,
    purpose,
    mode,
    text: `${text} (${mode})`,
    noticeDetail: cold ? "May take a while; future warm indexes will be much faster." : null,
    detail,
  });
  if (policy === "always") {
    return make("policy_always", "Cold re-index: forced by boot policy");
  }
  if (!ledgerPresent && !mainViewPresent) {
    return make("first_run", "Cold re-index: first ATLAS index for this repo");
  }
  if (!ledgerPresent) {
    return make("ledger_missing", "Cold re-index: ATLAS ledger is missing");
  }
  if (atlasBootLedgerNeedsReset(viewStatus)) {
    const format = viewStatus?.ledgerFormat || {};
    const detail = format.error
      || (format.schemaVersion != null
        ? `schema ${format.schemaVersion} -> ${format.expectedSchemaVersion}`
        : "ledger format reset required");
    if (atlasBootViewCorruptionError(viewStatus)) {
      return make("storage_repair", "Cold re-index: ATLAS storage was unreadable", detail);
    }
    return make("format_changed", "Cold re-index: ATLAS index format changed", detail);
  }
  if (!mainViewPresent) {
    return make("view_missing", "Cold re-index: ATLAS search view is missing");
  }
  if (atlasBootViewCorruptionError(viewStatus)) {
    return make("storage_repair", "Cold re-index: ATLAS storage was unreadable", atlasBootViewCorruptionError(viewStatus));
  }
  if (viewStatus && !viewStatus.readable) {
    return make("view_unreadable", "Cold re-index: ATLAS search view was unreadable", viewStatus.error || null);
  }
  if (viewStatus && !viewStatus.branchMatches) {
    const actual = viewStatus.meta?.branch ? `view branch ${viewStatus.meta.branch}` : "view branch unknown";
    return make("branch_changed", "Cold re-index: ATLAS target branch changed", actual);
  }
  const freshnessReason = viewStatus?.freshness?.reason || null;
  if (freshnessReason) {
    if (atlasBootFreshnessRequiresFullWarm(viewStatus)) {
      return make("format_changed", "Cold re-index: ATLAS index format changed", freshnessReason);
    }
    return make("repo_version_changed", "Index refresh: repository version changed", freshnessReason);
  }
  if (purpose === "main-full") {
    return make("full_rebuild", "Cold re-index: rebuilding ATLAS index");
  }
  if (viewStatus && !viewStatus.current) {
    return make("index_stale", "Index refresh: ATLAS view is stale", viewStatus.error || null);
  }
  return null;
}

function uniqueSourceLanguages(values = []) {
  const out = [];
  const seen = new Set();
  for (const raw of values || []) {
    const lang = String(raw || "").trim().toLowerCase();
    if (!lang || seen.has(lang)) continue;
    seen.add(lang);
    out.push(lang);
  }
  return out;
}

function isAtlasIndexMaintenanceEnabled(config = {}) {
  return !frozenResearchFixtureEnabled() && !!(config?.enabled && Array.isArray(config.phases) && config.phases.length > 0);
}

function repoStorageFor({ cwd = null, config = getAtlasIntegrationConfig() } = {}) {
  const repo = resolveAtlasRepoTarget({ cwd, config });
  const repoRoot = repo.repoPath || cwd || process.cwd();
  const atlasRoot = atlasDatabaseDir(repoRoot);
  return {
    repo,
    repoRoot,
    atlasRoot,
    ledgerDbPath: path.join(atlasRoot, "ledger.db"),
    mainViewDbPath: path.join(atlasRoot, "views", "main.view.db"),
    warmedRoot: path.join(atlasRoot, "views", "warmed"),
  };
}

function codeWindowPolicyForStorage(storage = {}, config = {}) {
  if (config?.codeWindowPolicy && typeof config.codeWindowPolicy === "object") {
    return normalizeAtlasCodeWindowPolicy(config.codeWindowPolicy);
  }
  let ledger = null;
  const ledgerDbPath = config?.atlasV2LedgerDbPath
    || config?.ledgerDbPath
    || storage?.ledgerDbPath
    || null;
  try {
    if (!ledgerDbPath || !fs.existsSync(ledgerDbPath)) {
      return getEffectiveCodeWindowPolicy(undefined, storage?.repo?.repoId || "default");
    }
    ledger = Ledger.openReadOnly({ dbPath: ledgerDbPath });
    return getEffectiveCodeWindowPolicy(ledger, storage?.repo?.repoId || "default");
  } catch {
    return getEffectiveCodeWindowPolicy(undefined, storage?.repo?.repoId || "default");
  } finally {
    try { ledger?.close?.(); } catch { /* best-effort read snapshot */ }
  }
}

export function withAtlasExecutionPolicySnapshot(config = null, attachment = null) {
  const base = config || getAtlasIntegrationConfig();
  const codeWindowPolicy = attachment?.codeWindowPolicy;
  if (!codeWindowPolicy) return base;
  return {
    ...base,
    codeWindowPolicy: { ...codeWindowPolicy },
  };
}

function atlasWarmRuntimeExists(storage = {}) {
  // Only ATLAS-owned state counts as "warm runtime exists". The generic Posse
  // runtime root (`.posse/`) also holds non-ATLAS artifacts (job context
  // resources, logs, db) that appear during ordinary pipeline execution, so
  // its existence says nothing about ATLAS: treating it as the warm runtime
  // made the freshness gate defer cold-project dev/plan jobs behind a no-op
  // refresh instead of proceeding degraded.
  try {
    return !!(
      storage?.ledgerDbPath && fs.existsSync(storage.ledgerDbPath)
    ) || !!(
      storage?.atlasRoot && fs.existsSync(storage.atlasRoot)
    );
  } catch {
    return false;
  }
}

async function repoStorageForAsync({ cwd = null, config = getAtlasIntegrationConfig(), signal = null } = {}) {
  const repo = await resolveAtlasRepoTargetAsync({ cwd, config, signal });
  const repoRoot = repo.repoPath || cwd || process.cwd();
  const atlasRoot = atlasDatabaseDir(repoRoot);
  return {
    repo,
    repoRoot,
    atlasRoot,
    ledgerDbPath: path.join(atlasRoot, "ledger.db"),
    mainViewDbPath: path.join(atlasRoot, "views", "main.view.db"),
    warmedRoot: path.join(atlasRoot, "views", "warmed"),
  };
}

// Branch resolution is a native git call (~50–95ms); the sync form would block
// the orchestrator event loop, so all call sites (freshness gate, warm jobs,
// runtime mounts) use this async resolver.
async function resolveAtlasBaselineBranchAsync(repoRoot = null) {
  try {
    return await resolveTargetBranchAsync(repoRoot || process.cwd());
  } catch {
    return "main";
  }
}

function parseAtlasWarmPayload(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function atlasWarmPayloadTargetBranch(payload = {}, fallbackBranch = "main") {
  const purpose = String(payload?.purpose || "wi").trim();
  if (purpose === "main-merge") {
    return String(payload?.onto_branch || payload?.target_branch || fallbackBranch || "main").trim() || "main";
  }
  return String(payload?.target_branch || payload?.branch || payload?.onto_branch || fallbackBranch || "main").trim() || "main";
}

function atlasWarmPayloadIsMainRefresh(payload = {}, targetBranch = "main") {
  const purpose = String(payload?.purpose || "").trim();
  if (payload._atlas_repository || !ATLAS_MAIN_WARM_PURPOSES.has(purpose)) return false;
  return atlasWarmPayloadTargetBranch(payload, targetBranch) === String(targetBranch || "main");
}

async function currentGitHeadAsync(cwd = process.cwd()) {
  try {
    return String(await gitCurrentHashAsync(cwd, { timeoutMs: 5000 }) || "").trim();
  } catch {
    return "";
  }
}

export async function listPendingAtlasMainWarmJobs({ cwd = null, config = getAtlasIntegrationConfig(), targetBranch = null } = {}) {
  if (!config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) return [];
  const storage = repoStorageFor({ cwd, config });
  const branch = String(targetBranch || await resolveAtlasBaselineBranchAsync(storage.repoRoot) || "main").trim() || "main";
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, work_item_id, status, priority, payload_json, ready_at, lease_owner, lease_expires_at, updated_at
    FROM jobs
    WHERE job_type = 'atlas_warm'
      AND status IN ('queued', 'leased', 'running')
      AND json_extract(payload_json, '$._atlas_repository') IS NULL
    ORDER BY
      CASE status WHEN 'running' THEN 0 WHEN 'leased' THEN 1 ELSE 2 END,
      id ASC
    LIMIT 500
  `).all();
  return rows
    .map((row) => {
      const payload = parseAtlasWarmPayload(row.payload_json);
      return {
        ...row,
        payload,
        purpose: String(payload?.purpose || ""),
        targetBranch: atlasWarmPayloadTargetBranch(payload, branch),
      };
    })
    .filter((row) => atlasWarmPayloadIsMainRefresh(row.payload, branch));
}

export async function requestAtlasMainRefreshForFreshnessGate({
  cwd = null,
  config = getAtlasIntegrationConfig(),
  targetBranch = null,
  reason = "freshness_gate",
} = {}) {
  if (!config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) {
    return { ok: false, attempted: false, skipped: "atlas_disabled", backend: "atlas-v2" };
  }
  if (!isAtlasV2PipelineEmissionEnabled(config)) {
    return { ok: false, attempted: false, skipped: "atlas_v2_emission_disabled", backend: "atlas-v2" };
  }
  const storage = repoStorageFor({ cwd, config });
  const branch = String(targetBranch || await resolveAtlasBaselineBranchAsync(storage.repoRoot) || "main").trim() || "main";
  const head = await currentGitHeadAsync(storage.repoRoot);
  const result = emitAtlasV2MainAdvanced({
    payload: {
      from_sha: "",
      to_sha: head,
      target_branch: branch,
      paths: [],
      source: "freshness_gate",
      reason,
    },
    onError: () => {},
  });
  return {
    ...result,
    attempted: true,
    backend: "atlas-v2",
    targetBranch: branch,
    head,
  };
}

/**
 * While this clone's lease names the session host, ATLAS emission is off and
 * the boot warm is skipped, so commits and merges landing meanwhile never hint
 * a main warm. Persist that the main index needs a repository recheck; the
 * next main intake for the baseline branch takes it over.
 */
export async function requestAtlasMainRecheckForHostLease({
  cwd = null,
  config = getAtlasIntegrationConfig(),
  reason = "host_lease_suppressed",
} = {}) {
  if (!config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) {
    return { ok: false, skipped: "atlas_disabled" };
  }
  const storage = repoStorageFor({ cwd, config });
  const branch = String(await resolveAtlasBaselineBranchAsync(storage.repoRoot) || "main").trim() || "main";
  const request = requestAtlasMainRepositoryRecheck(storage.repoRoot, { targetBranch: branch, reason });
  return { ok: true, storage, targetBranch: branch, request };
}

// Mirrors worktree-lifecycle's atlasCleanupDisposition: a complete WI that is
// not merged keeps its warmed view.
function wiCleanupDisposition(wi) {
  if (wi?.status === "complete") return wi?.merge_state === "merged" ? "merged" : null;
  if (wi?.status === "canceled") return "abandoned";
  if (wi?.status === "failed") return "purged";
  return null;
}

/**
 * The WI cleanups a host lease suppressed: warmed WI views left behind by work
 * items that have since become terminal.
 */
function pendingWiCleanups(storage) {
  let names = [];
  try { names = fs.readdirSync(storage.warmedRoot); } catch { return []; }
  const ids = [...new Set(names
    .map((name) => /^wi-(\d+)\.view\.db$/u.exec(name)?.[1])
    .filter(Boolean)
    .map(Number))];
  if (ids.length === 0) return [];
  const rows = getDb().prepare(`
    SELECT id, status, merge_state, branch_name
    FROM work_items
    WHERE id IN (SELECT value FROM json_each(?))
    ORDER BY id ASC
  `).all(JSON.stringify(ids));
  return rows
    .map((wi) => ({ wi, disposition: wiCleanupDisposition(wi) }))
    .filter((entry) => entry.disposition);
}

/**
 * Catch up once the lease stops naming the host: persist the repository
 * recheck, enqueue one main warm (its intake honours the recheck), and run the
 * WI cleanups that were suppressed meanwhile.
 */
export async function catchUpAtlasAfterHostLease({
  cwd = null,
  config = getAtlasIntegrationConfig(),
} = {}) {
  const recheck = await requestAtlasMainRecheckForHostLease({ cwd, config, reason: "host_lease_released" });
  if (!recheck.ok) return recheck;
  if (!isAtlasV2PipelineEmissionEnabled(config)) {
    return { ok: true, targetBranch: recheck.targetBranch, skipped: "atlas_v2_emission_disabled" };
  }
  const head = await currentGitHeadAsync(recheck.storage.repoRoot);
  const warm = emitAtlasV2MainAdvanced({
    payload: {
      from_sha: "",
      to_sha: head,
      target_branch: recheck.targetBranch,
      paths: [],
      source: "host_lease_released",
    },
    onError: () => {},
  });
  const cleanups = pendingWiCleanups(recheck.storage).map(({ wi, disposition }) => emitAtlasV2WiCleanup({
    payload: {
      wi_id: Number(wi.id),
      branch: String(wi.branch_name || ""),
      disposition,
    },
    onError: () => {},
  }));
  return {
    ok: warm.ok === true && cleanups.every((cleanup) => cleanup.ok === true),
    targetBranch: recheck.targetBranch,
    warmJobId: warm.warmJobId,
    wiCleanups: cleanups.length,
  };
}

/**
 * Watch this clone's session lease for the run. A lease naming the host
 * persists a repository recheck; when it stops naming the host, the
 * suppressed ATLAS work is caught up (retried on later ticks until it lands).
 *
 * @returns {() => void} stop
 */
export function startAtlasHostLeaseWatch({
  cwd = null,
  config = getAtlasIntegrationConfig(),
  intervalMs = 2_000,
  observe = observeAtlasHostLease,
  requestRecheck = requestAtlasMainRecheckForHostLease,
  catchUp = catchUpAtlasAfterHostLease,
} = {}) {
  if (!config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) return () => {};
  let recheckRecorded = false;
  let catchUpPending = false;
  let busy = false;
  // A skipped request (ATLAS disabled) has nothing left to retry.
  const settled = (result) => result?.ok === true || !!result?.skipped;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { leased, released } = observe();
      if (leased) {
        if (!recheckRecorded) recheckRecorded = settled(await requestRecheck({ cwd, config, reason: "host_lease_suppressed" }));
        return;
      }
      if (released) catchUpPending = true;
      if (!catchUpPending) return;
      recheckRecorded = false;
      catchUpPending = !settled(await catchUp({ cwd, config }));
    } catch {
      // The next tick retries; ATLAS catch-up must never break the run.
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, Math.max(10, Number(intervalMs) || 2_000));
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function checkAtlasMainFreshnessGate({
  cwd = null,
  config = getAtlasIntegrationConfig(),
  targetBranch = null,
  requestRefresh = true,
} = {}) {
  if (!shouldUseAtlasV2({ config }) || !config?.enabled) {
    return { ready: true, attempted: false, skipped: "atlas_disabled", backend: "atlas-v2" };
  }
  if (!isAtlasIndexMaintenanceEnabled(config)) {
    return { ready: true, attempted: false, skipped: "phase_not_enabled", backend: "atlas-v2" };
  }

  const storage = repoStorageFor({ cwd, config });
  const branch = String(targetBranch || await resolveAtlasBaselineBranchAsync(storage.repoRoot) || "main").trim() || "main";
  const runtimeExists = atlasWarmRuntimeExists(storage);
  const pending = await listPendingAtlasMainWarmJobs({ cwd: storage.repoRoot, config, targetBranch: branch });
  // A queued/leased main warm job is a refresh already underway (it will
  // create the runtime if needed), so deferring behind it stays meaningful
  // even when the on-disk ATLAS runtime does not exist yet. Only a cold
  // runtime with nothing pending degrades: enqueueing a no-op refresh and
  // holding plan/dev jobs behind it would stall real work for nothing.
  if (!runtimeExists && pending.length === 0) {
    const readiness = await probeAtlasGraphReadiness({ cwd: storage.repoRoot, config, viewDbPath: branchViewPath(storage.repoRoot, branch) });
    return {
      ready: false,
      attempted: true,
      action: "degrade",
      reason: "atlas_warm_runtime_missing",
      backend: "atlas-v2",
      targetBranch: branch,
      readiness,
      pendingWarmJobs: pending,
    };
  }
  if (pending.length > 0) {
    return {
      ready: false,
      attempted: true,
      action: "defer",
      reason: "atlas_refresh_pending",
      backend: "atlas-v2",
      targetBranch: branch,
      pendingWarmJobs: pending,
    };
  }

  // A session trunk is served by its own view, never the repository main view.
  const readiness = await probeAtlasGraphReadiness({ cwd: storage.repoRoot, config, viewDbPath: branchViewPath(storage.repoRoot, branch) });
  if (readiness.usable) {
    return {
      ready: true,
      attempted: true,
      reason: "atlas_current",
      backend: "atlas-v2",
      targetBranch: branch,
      readiness,
      pendingWarmJobs: [],
    };
  }

  if (requestRefresh && config.autoRefreshStale !== false) {
    const requested = await requestAtlasMainRefreshForFreshnessGate({
      cwd: storage.repoRoot,
      config,
      targetBranch: branch,
      reason: readiness.reason || "atlas_view_not_ready",
    });
    const refreshedPending = await listPendingAtlasMainWarmJobs({ cwd: storage.repoRoot, config, targetBranch: branch });
    if (requested.ok || refreshedPending.length > 0) {
      return {
        ready: false,
        attempted: true,
        action: "defer",
        reason: "atlas_refresh_requested",
        backend: "atlas-v2",
        targetBranch: branch,
        readiness,
        request: requested,
        pendingWarmJobs: refreshedPending,
      };
    }
  }

  return {
    ready: false,
    attempted: true,
    action: "degrade",
    reason: readiness.reason || "atlas_not_ready",
    backend: "atlas-v2",
    targetBranch: branch,
    readiness,
    pendingWarmJobs: [],
  };
}





function workItemViewPath(worktreePath = null) {
  const root = worktreePath || process.cwd();
  return path.join(root, ".posse", "atlas", "view.db");
}

function warmedWorkItemViewPath(projectDir = null, workItemId = null) {
  const { warmedRoot } = repoStorageFor({ cwd: projectDir });
  const token = String(workItemId ?? "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
  return token ? path.join(warmedRoot, `wi-${token}.view.db`) : null;
}

function ensureParentDir(filePath = null) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function asyncBoundary() {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

function emitBootProgress(onProgress, event = {}) {
  if (typeof onProgress !== "function") return;
  try { onProgress({ backend: "atlas-v2", ...event }); } catch { /* progress callbacks are observational */ }
}

function tailText(value, max = 4000) {
  const text = String(value || "");
  return text.length > max ? text.slice(text.length - max) : text;
}

function errorFromWorkerPayload(payload = {}) {
  const err = new Error(payload?.message || "ATLAS v2 boot worker failed");
  err.name = payload?.name || "Error";
  if (payload?.stack) err.stack = payload.stack;
  if (payload?.code) {
    try { /** @type {any} */ (err).code = payload.code; } catch { /* ignore */ }
  }
  return err;
}

function decorateWorkerError(err, extra = {}) {
  for (const [key, value] of Object.entries(extra)) {
    try { err[key] = value; } catch { /* ignore */ }
  }
  return err;
}

/** @param {{ ledgerDbPath: string, repoRoot: string, defaultBranch: string, mainViewDbPath: string, config?: Record<string, any>, onProgress?: ((event: any) => void) | null, onSourceIntakeDone?: ((sourceIntake: any) => void) | null, timeoutMs?: number | null, testBlockMs?: number, purpose?: string, sourceProof?: any, sourceLockHeld?: boolean }} args */
async function runAtlasV2BootWarmWorkerThread({
  ledgerDbPath,
  repoRoot,
  defaultBranch,
  mainViewDbPath,
  config = {},
  onProgress = null,
  onSourceIntakeDone = null,
  timeoutMs = null,
  testBlockMs = 0,
  purpose = "main-full",
  sourceProof = null,
  sourceLockHeld = false,
}) {
  const maxMs = resolveAtlasV2BootTimeoutMs(timeoutMs, config);
  const vectorMode = String(config?.vectorBackend ?? config?.atlas_vector_backend ?? "").trim().toLowerCase();
  const nativeNames = vectorMode === "off"
    ? ["git", "atlas"]
    : ["git", "atlas", "vector", "ml"];
  const nativeRuntime = await nativeBinaries.prepareWorkerRuntime(nativeNames, {
    routesByBinary: {
      git: [GIT_READ_ROUTE],
      atlas: ["atlas:methods"],
      vector: ["atlas:vector"],
      ml: ["ml:methods"],
    },
  });
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const worker = new NodeWorker(ATLAS_V2_BOOT_WORKER_URL, {
      execArgv: sanitizeWorkerExecArgv(),
      stderr: true,
      workerData: {
        ...nativeWorkerSettings(repoRoot),
        ledgerDbPath,
        repoRoot,
        defaultBranch,
        mainViewDbPath,
        config,
        testBlockMs,
        purpose,
        sourceProof,
        sourceLockHeld,
        nativeAuth: heartbeatAuthManager.getCapability(),
        nativeRuntime,
      },
    });
    recordEmbeddingForensics("atlas.boot_worker_thread.start", {
      ledger_db_path: ledgerDbPath,
      repo_root: repoRoot,
      default_branch: defaultBranch,
      main_view_db_path: mainViewDbPath,
      purpose,
      worker_thread_id: worker.threadId,
      timeout_ms: maxMs,
    });
    worker.stderr?.on("data", (chunk) => {
      const stderr = tailText(chunk, 4000);
      if (!stderr.trim()) return;
      log.warn("atlas", "ATLAS boot worker stderr", {
        worker_thread_id: worker.threadId,
        purpose,
        stderr,
      });
    });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      worker.removeAllListeners("message");
      worker.removeAllListeners("error");
      worker.removeAllListeners("exit");
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const stopThenTerminate = (err, reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      recordEmbeddingForensics("atlas.boot_worker_thread.stop_requested", {
        worker_thread_id: worker.threadId,
        purpose,
        reason,
        grace_ms: ATLAS_V2_BOOT_WORKER_STOP_GRACE_MS,
      });
      try { worker.postMessage({ type: "stop", reason }); } catch { /* worker may already be gone */ }
      let done = false;
      let graceTimer = null;
      const complete = () => {
        if (done) return;
        done = true;
        if (graceTimer) clearTimeout(graceTimer);
        cleanup();
        reject(err);
      };
      worker.once("exit", complete);
      graceTimer = setTimeout(() => {
        recordEmbeddingForensics("atlas.boot_worker_thread.stop_grace_expired", {
          worker_thread_id: worker.threadId,
          purpose,
          reason,
        });
        worker.terminate().catch(() => {}).finally(complete);
      }, ATLAS_V2_BOOT_WORKER_STOP_GRACE_MS);
      graceTimer.unref?.();
    };
    worker.on("message", (message = {}) => {
      if (message?.type === "progress") {
        if (typeof onProgress === "function") {
          try { onProgress(message.event || {}); } catch { /* progress is observational */ }
        }
        return;
      }
      if (message?.type === "source_intake_done") {
        if (settled) return;
        recordEmbeddingForensics("atlas.boot_worker_thread.source_intake_done", {
          worker_thread_id: worker.threadId,
          purpose,
          source_intake: message.sourceIntake || null,
        });
        if (typeof onSourceIntakeDone === "function") {
          try { onSourceIntakeDone(message.sourceIntake || {}); } catch { /* the result still settles the pass */ }
        }
        return;
      }
      if (message?.type === "result") {
        recordEmbeddingForensics("atlas.boot_worker_thread.result", {
          worker_thread_id: worker.threadId,
          purpose,
          result: message.result || null,
        });
        try { worker.unref?.(); } catch { /* best effort: result is already in hand */ }
        try { worker.terminate().catch(() => undefined); } catch { /* worker may already be gone */ }
        finish(resolve, message.result || {});
        return;
      }
      if (message?.type === "error") {
        const err = errorFromWorkerPayload(message.error);
        recordEmbeddingForensics("atlas.boot_worker_thread.message_error", {
          worker_thread_id: worker.threadId,
          purpose,
          error: errorForTelemetry(err),
        });
        // Terminate like the "result" path: the worker keeps a live
        // parentPort listener, so leaving it running after a posted error
        // pins the parent event loop forever (the thread has no other exit).
        try { worker.unref?.(); } catch { /* best effort: error is already in hand */ }
        try { worker.terminate().catch(() => undefined); } catch { /* worker may already be gone */ }
        finish(reject, err);
      }
    });
    worker.on("error", (err) => {
      const decorated = decorateWorkerError(err instanceof Error ? err : new Error(String(err)), {
        code: "ATLAS_V2_BOOT_WORKER_ERROR",
      });
      recordEmbeddingForensics("atlas.boot_worker_thread.error", {
        worker_thread_id: worker.threadId,
        purpose,
        error: errorForTelemetry(decorated),
      });
      finish(reject, decorated);
    });
    worker.on("exit", (code) => {
      if (settled) return;
      const message = code === 0
        ? "ATLAS v2 boot worker exited before returning a result"
        : `ATLAS v2 boot worker exited with code ${code}`;
      const decorated = decorateWorkerError(new Error(message), {
        code: "ATLAS_V2_BOOT_WORKER_EXIT",
        exitCode: code,
      });
      recordEmbeddingForensics("atlas.boot_worker_thread.exit", {
        worker_thread_id: worker.threadId,
        purpose,
        exit_code: code,
        error: errorForTelemetry(decorated),
      });
      finish(reject, decorated);
    });
    if (maxMs > 0) {
      timer = setTimeout(() => {
        const err = decorateWorkerError(new Error(`ATLAS v2 boot worker timed out after ${maxMs}ms`), {
          code: "ATLAS_V2_BOOT_WORKER_TIMEOUT",
          timeoutMs: maxMs,
        });
        recordEmbeddingForensics("atlas.boot_worker_thread.timeout", {
          worker_thread_id: worker.threadId,
          purpose,
          timeout_ms: maxMs,
          error: errorForTelemetry(err),
        });
        stopThenTerminate(err, "ATLAS v2 boot worker timed out");
      }, maxMs);
      timer.unref?.();
    }
  });
}

function atlasLedgerRebuildRequirement(result) {
  const requirement = result?.rebuild_required;
  if (!requirement || typeof requirement !== "object" || requirement.scope !== "ledger") return null;
  const contentHash = String(requirement.contentHash || "");
  const reason = String(requirement.reason || "");
  if (!/^[0-9a-f]{64}$/u.test(contentHash) || !reason) return null;
  return { scope: "ledger", contentHash, reason };
}

/**
 * Run the boot index owner with one bounded recovery for a native storage
 * rebuild requirement. The first worker has closed its ledger and native
 * daemon before returning this result, so the parent can safely reset the
 * rebuildable generation and start one full retry.
 *
 * Dependencies are injectable only to keep the one-shot policy directly
 * testable without spawning workers or deleting fixture databases.
 *
 * @param {any} args
 * @param {string} purpose
 * @param {{ runWarm?: (args: any) => Promise<any>, reset?: (args: { repoRoot: string }) => Promise<any> }} [dependencies]
 */
export async function runAtlasV2BootWarmWithRebuildRecovery(
  args,
  purpose,
  {
    runWarm = runAtlasV2BootWarmWorkerThread,
    reset = resetAtlasRebuildableData,
  } = {},
) {
  const first = await runWarm({ ...args, purpose });
  const requirement = atlasLedgerRebuildRequirement(first);
  if (!requirement) return first;

  emitBootProgress(args.onProgress, {
    kind: "line",
    stream: "system",
    stage: "index",
    text: `ATLAS ${requirement.scope} rebuild required (${requirement.reason}); resetting rebuildable data`,
  });
  const resetResult = await reset({ repoRoot: args.repoRoot });
  emitBootProgress(args.onProgress, {
    kind: "line",
    stream: "system",
    stage: "index",
    text: `ATLAS rebuild reset cleared ${resetResult?.removed?.length || 0} stores; retrying full index once`,
  });
  const retried = await runWarm({ ...args, purpose: "main-full" });
  return {
    ...retried,
    rebuild_retry_attempted: true,
    rebuild_recovered: !atlasLedgerRebuildRequirement(retried),
  };
}

/**
 * @param {string} repoRoot
 * @param {Record<string, any>} [config]
 */
function atlasV2BootScipDir(repoRoot, config = {}) {
  return String(config?.scipDir || path.join(repoRoot, ".posse", "atlas", "scip"));
}

/**
 * @param {{ repoRoot?: string, config?: Record<string, any> }} [args]
 */
async function inspectScipBootState({ repoRoot = "", config = {} } = {}) {
  const mode = normalizeAtlasScipMode(config?.scipMode);
  if (!shouldRunScipPhase(mode)) {
    return { enabled: false, dir: null, files: [], rows: [], needsStaging: false, failedLanguages: [] };
  }
  const dir = atlasV2BootScipDir(repoRoot, config);
  const [files, staging] = await Promise.all([
    listScipFiles(dir).catch(() => []),
    describeScipStagingState({ repoRoot, scipDir: dir, config }).catch((err) => ({ rows: [], error: formatAtlasError(err) })),
  ]);
  const stagingInfo = /** @type {any} */ (staging);
  const rows = Array.isArray(stagingInfo?.rows) ? stagingInfo.rows : [];
  const needsStaging = rows.some((row) => row?.decision?.action === "stage");
  const failedLanguages = uniqueSourceLanguages(rows
    .filter((row) => String(row?.meta_status || row?.meta?.status || "").toLowerCase() === "failed")
    .flatMap((row) => Array.isArray(row?.source_languages) && row.source_languages.length > 0
      ? row.source_languages
      : [row.language]));
  return {
    enabled: true,
    dir,
    files,
    rows,
    needsStaging,
    failedLanguages,
    error: stagingInfo?.error || null,
  };
}

function atlasBootViewFingerprint(repoRoot, config = {}) {
  return viewFingerprintForOptions({
    repoRoot,
    layerMerge: config?.viewLayerMerge === true,
    treeCompressionMode: config?.treeCompressionMode,
    treeCompressionMaxSeeds: config?.treeCompressionMaxSeeds,
  });
}

function atlasBootSourceWalkDecision(reason, generation = null) {
  const normalized = normalizeWaitingLaneGeneration(generation);
  if (reason === "exact_joint_generation" && normalized) {
    return Object.freeze({ skipped: true, reason, generation: normalized });
  }
  return Object.freeze({ skipped: false, reason: String(reason || "proof_unavailable") });
}

/**
 * Inspect the persisted ledger/view half of the boot-skip proof. The returned
 * shape deliberately contains no filesystem paths or raw errors: callers can
 * safely surface it in startup telemetry.
 *
 * @param {{ ledgerDbPath: string, mainViewDbPath: string, repoRoot: string, targetBranch: string, gitOid: string, config?: Record<string, any> }} args
 */
async function inspectAtlasBootMaterialization({
  ledgerDbPath,
  mainViewDbPath,
  repoRoot,
  targetBranch,
  gitOid,
  config = {},
}) {
  const viewStatus = await inspectMainViewForBootInWorker({
    viewPath: mainViewDbPath,
    branch: targetBranch,
    ledgerDbPath,
    layerMerge: config?.viewLayerMerge === true,
    treeCompressionMode: config?.treeCompressionMode,
  });
  if (!viewStatus?.exists) return { ok: false, reason: "main_view_missing" };
  if (!viewStatus?.readable || viewStatus?.ledgerFormat?.resetNeeded) {
    return { ok: false, reason: "main_view_unreadable" };
  }
  if (!viewStatus?.branchMatches) return { ok: false, reason: "view_branch_mismatch" };
  if (viewStatus?.materialization?.ok !== true) {
    return { ok: false, reason: viewStatus?.materialization?.reason || "view_materialization_not_ready" };
  }

  const generation = normalizeWaitingLaneGeneration({
    target_branch: viewStatus?.meta?.branch,
    git_oid: viewStatus?.meta?.git_oid,
    atlas_ledger_seq: viewStatus?.meta?.ledger_seq,
    atlas_layer_revision: viewStatus?.meta?.layer_revision,
    atlas_layer_row_count: viewStatus?.meta?.layer_row_count,
    view_fingerprint: viewStatus?.meta?.view_fingerprint,
  });
  if (!generation) return { ok: false, reason: "joint_generation_unpublished" };
  if (generation.target_branch !== targetBranch || generation.git_oid !== gitOid) {
    return { ok: false, reason: "joint_generation_git_mismatch" };
  }
  const intake = readAtlasMainIntakeState(repoRoot);
  if (intake && intake.status !== "complete") {
    return { ok: false, reason: `main_intake_${intake.status || "incomplete"}` };
  }
  if (intake?.generation && !waitingLaneGenerationsEqual(intake.generation, generation)) {
    return { ok: false, reason: "main_intake_generation_mismatch" };
  }
  if (atlasMainRecheckRequestApplies(readAtlasMainRecheckRequest(repoRoot), targetBranch)) {
    return { ok: false, reason: "main_intake_recheck_requested" };
  }
  if (generation.view_fingerprint !== atlasBootViewFingerprint(repoRoot, config)) {
    return { ok: false, reason: "view_fingerprint_mismatch" };
  }

  let ledger = null;
  try {
    ledger = Ledger.openReadOnly({ dbPath: ledgerDbPath });
    if (!ledger.getBranch(targetBranch)) return { ok: false, reason: "ledger_branch_missing" };
    if (ledger.headSeq(targetBranch) !== generation.atlas_ledger_seq) {
      return { ok: false, reason: "ledger_head_mismatch" };
    }
    const layerToken = typeof ledger.layerScopeToken === "function"
      ? ledger.layerScopeToken(targetBranch, generation.atlas_ledger_seq)
      : { revision: ledger.layerRevision(), row_count: generation.atlas_layer_row_count || 0 };
    if (layerToken.revision !== generation.atlas_layer_revision
      || (generation.atlas_layer_row_count != null && layerToken.row_count !== generation.atlas_layer_row_count)) {
      return { ok: false, reason: "layer_revision_mismatch" };
    }
    if (!viewStatus?.current) return { ok: false, reason: "view_not_current" };
    return { ok: true, generation };
  } finally {
    try { ledger?.close?.(); } catch { /* proof is already fail-closed */ }
  }
}

/**
 * Only a complete bookkeeping row proves a staged artifact is represented at
 * this OID: a partial row's failed documents are still owed, exactly as the
 * ingester's own bytes-hash skip refuses partial rows.
 *
 * @param {Array<{ status?: string, scip_bytes_hash?: string | null, ingested_head?: string | null }>} rows
 * @param {string} bytesHash
 * @param {string} gitOid
 */
function scipArtifactIngestedAtHead(rows, bytesHash, gitOid) {
  return rows.some((row) => (
    row.status === "complete" && row.scip_bytes_hash === bytesHash && row.ingested_head === gitOid
  ));
}

export const __testScipArtifactIngestedAtHead = scipArtifactIngestedAtHead;

/**
 * Prove that every staged SCIP artifact is already represented in the ledger
 * at the exact checkout OID. Staging policy uncertainty and unreadable bytes
 * are proof failures, never skip permission.
 *
 * @param {{ repoRoot: string, ledgerDbPath: string, targetBranch: string, gitOid: string, config?: Record<string, any> }} args
 */
async function inspectExactScipBootState({ repoRoot, ledgerDbPath, targetBranch, gitOid, config = {} }) {
  const mode = normalizeAtlasScipMode(config?.scipMode);
  if (!shouldRunScipPhase(mode)) return { ok: true, signature: [] };
  const dir = atlasV2BootScipDir(repoRoot, config);
  const [files, staging] = await Promise.all([
    listScipFiles(dir),
    describeScipStagingState({ repoRoot, scipDir: dir, config }),
  ]);
  const rows = Array.isArray(staging?.rows) ? staging.rows : [];
  const pendingRows = rows.filter((row) => (
    row?.decision?.action === "stage"
    || String(row?.meta_status || row?.meta?.status || "").toLowerCase() === "failed"
  ));

  let ledger = null;
  try {
    ledger = Ledger.openReadOnly({ dbPath: ledgerDbPath });
    const ingested = ledger.listScipIndexes();
    const signature = [];
    if (pendingRows.length > 0) {
      const batch = await inspectExactScipBatchCoverage({
        targetBranch,
        gitOid,
        scipDir: dir,
        rows: pendingRows,
        ledger,
      });
      if (!batch.ok) return { ok: false, reason: "scip_staging_pending" };
      signature.push(batch.signature);
    }
    for (const scipPath of files) {
      const bytesHash = sha256Hex(await fs.promises.readFile(scipPath));
      signature.push(bytesHash);
      if (!scipArtifactIngestedAtHead(ingested, bytesHash, gitOid)) {
        // Main intake can supersede a persistent whole-project artifact with
        // exact path-preserving batches (for example when a project indexer
        // omits ignored-but-tracked files). The durable batch receipt is an
        // equivalent proof for this artifact's source languages.
        const batch = await inspectExactScipBatchCoverage({
          targetBranch,
          gitOid,
          scipDir: dir,
          rows: [{ source_languages: scipBasenameSourceLanguages(scipPath) }],
          ledger,
        });
        if (!batch.ok) return { ok: false, reason: "scip_ingest_pending" };
        signature.push(batch.signature);
      }
    }
    return { ok: true, signature: signature.sort() };
  } finally {
    try { ledger?.close?.(); } catch { /* proof is already fail-closed */ }
  }
}

async function inspectExactScipBatchCoverage({ targetBranch, gitOid, scipDir, rows, ledger }) {
  const receipt = await readScipBatchCoverage(scipDir);
  if (!receipt || String(receipt.head || "").toLowerCase() !== String(gitOid || "").toLowerCase()) {
    return { ok: false };
  }
  // Coverage produced by a different indexer environment (e.g. the legacy
  // scip-php before an upgrade) is not coverage by the current one.
  const recordedIdentities = receipt.indexer_identities && typeof receipt.indexer_identities === "object"
    ? receipt.indexer_identities
    : {};
  for (const row of rows) {
    const identity = String(row?.indexer_identity || "");
    if (identity && String(recordedIdentities[String(row?.language || "")] || "") !== identity) return { ok: false };
  }
  const languages = new Set(uniqueSourceLanguages(rows.flatMap((row) => (
    Array.isArray(row?.source_languages) ? row.source_languages : []
  ))));
  if (languages.size === 0) return { ok: false };
  const branch = ledger.getBranch(targetBranch);
  if (!branch) return { ok: false };
  const snapshot = ledger.pathSnapshotAt(targetBranch, ledger.headSeq(targetBranch));
  const scopedSnapshotPaths = new Set(scopePathsForScipSourceLanguages(
    [...snapshot.keys()],
    [...languages],
  ));
  const covered = new Map();
  // Unavailable normally means no indexer examined the document and therefore
  // remains a hard, retryable gap. The one typed exception is a repeatable,
  // isolated parser/compiler syntax rejection: it may be discharged only by
  // an exact Tree-sitter layer for the same current path and content hash.
  for (const document of receipt.unavailable_documents || []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!repoRelPath) return { ok: false };
    const sourceLanguages = uniqueSourceLanguages(document?.source_languages || []);
    if (sourceLanguages.length > 0 && !sourceLanguages.some((language) => languages.has(language))) continue;
    if (String(document?.reason || "") !== "batch_document_unsupported_syntax") return { ok: false };
    const contentHash = String(document?.content_hash || "").toLowerCase();
    if (!contentHash || snapshot.get(repoRelPath) !== contentHash) return { ok: false };
    const fallbackLayer = ledger.listBlobLayers(contentHash).some((layer) => (
      layer?.source === "treesitter"
      && layer?.status === "indexed"
      && languages.has(String(layer?.lang || "").toLowerCase())
    ));
    if (!fallbackLayer) return { ok: false };
    covered.set(repoRelPath, contentHash);
  }
  // A project indexer can discover tracked test/generated sources which Atlas
  // deliberately excludes from its branch snapshot. There is no SCIP gap to
  // discharge when the exact published snapshot contains no path owned by the
  // pending indexer, so an empty complete receipt is sufficient. Keep typed
  // unavailable rows fail-closed above: they are evidence of attempted work
  // that failed, not merely an out-of-scope Git-tree discovery.
  if (scopedSnapshotPaths.size === 0) {
    return {
      ok: true,
      signature: `batch:${sha256Hex(Buffer.from(JSON.stringify(receipt)))}`,
    };
  }
  for (const document of receipt.documents) {
    const repoRelPath = String(document?.repo_rel_path || "");
    const contentHash = String(document?.content_hash || "").toLowerCase();
    const sourceLanguages = uniqueSourceLanguages(document?.source_languages || []);
    if (!sourceLanguages.some((language) => languages.has(language))) continue;
    if (!repoRelPath) return { ok: false };
    // Project indexers can report generated/golden documents that ATLAS
    // deliberately excludes from the branch snapshot. Those extra receipt
    // rows cannot prove coverage for any current path, but they also must not
    // invalidate an otherwise exact snapshot. A receipt row for a path that
    // IS in the snapshot remains hash-strict.
    if (!snapshot.has(repoRelPath)) continue;
    if (snapshot.get(repoRelPath) !== contentHash) return { ok: false };
    // A successful batch proves the indexer examined this exact source/hash,
    // but project indexers can legitimately omit documents excluded by their
    // own project configuration. Tree-sitter is the complementary symbol
    // source for those files; require durable coverage from at least one of
    // the two symbol layers rather than requiring SCIP to duplicate it.
    const symbolLayer = ledger.listBlobLayers(contentHash).some((layer) => (
      (layer?.source === "scip" || layer?.source === "treesitter")
      && layer?.status === "indexed"
      && languages.has(String(layer?.lang || "").toLowerCase())
    ));
    if (!symbolLayer) return { ok: false };
    covered.set(repoRelPath, contentHash);
  }
  if (covered.size === 0) return { ok: false };
  for (const [repoRelPath, contentHash] of snapshot.entries()) {
    if (scopedSnapshotPaths.has(repoRelPath) && covered.get(repoRelPath) !== contentHash) return { ok: false };
  }
  return {
    ok: true,
    signature: `batch:${sha256Hex(Buffer.from(JSON.stringify(receipt)))}`,
  };
}

async function inspectExactAtlasLayerReadiness({ repoRoot, config, signal = null }) {
  // Test/diagnostic configurations can explicitly disable the vector backend;
  // production configurations keep it on and therefore must prove parity
  // before the boot route skips the entire warm pipeline.
  if (String(config?.vectorBackend || "").trim().toLowerCase() === "off") {
    return { ok: true, signature: ["embeddings:off"] };
  }
  const readiness = await ATLAS_BOOT_THREAD_MANAGER.run(ATLAS_READINESS_WORKER_URL, {
    label: "ATLAS exact boot readiness inspect",
    timeoutMs: 120_000,
    signal,
    workerData: { ...nativeWorkerSettings(repoRoot), repoRoot, config },
  });
  return classifyExactAtlasLayerReadiness(readiness);
}

function classifyExactAtlasLayerReadiness(readiness) {
  // Exact boot proves SCIP separately on both sides of this readiness read and
  // compares those exact signatures. Do not let an older project-indexer meta
  // row or the aggregate no-artifact sentinel veto that newer durable batch
  // proof here. The generic readiness scan remains authoritative for every
  // other layer.
  const layers = (Array.isArray(readiness?.layers) ? readiness.layers : [])
    .filter((layer) => {
      const name = String(layer?.layer || "");
      return name !== "scip" && !name.startsWith("scip:");
    });
  if (layers.length === 0) return { ok: false, reason: "atlas_layers_not_ready" };
  const notReady = layers.filter((layer) => layer?.status !== "ready" && layer?.status !== "off");
  if (notReady.length > 0) {
    const layer = String(notReady[0]?.layer || "");
    const reason = layer.startsWith("embeddings")
      ? "embeddings_not_ready"
      : (layer === "tree-compression" ? "tree_compression_not_ready" : "atlas_layers_not_ready");
    return { ok: false, reason };
  }
  return {
    ok: true,
    signature: layers.map((layer) => [layer.layer, layer.status, layer.coverage ?? null]),
  };
}

export function __testClassifyExactAtlasLayerReadiness(readiness) {
  return classifyExactAtlasLayerReadiness(readiness);
}

export async function __testInspectExactScipBatchCoverage(args) {
  return inspectExactScipBatchCoverage(args);
}

/**
 * Inspect one Git side of the exact boot proof. The caller holds the canonical
 * root worktree lock across both calls and the final decision.
 *
 * @param {{ repoRoot: string, targetBranch: string, expectedGitOid?: string | null, signal?: AbortSignal | null }} args
 */
async function inspectAtlasBootGitProof({ repoRoot, targetBranch, expectedGitOid = null, signal = null }) {
  const branch = String(targetBranch || "").trim();
  if (!branch) return { ok: false, reason: "target_branch_missing" };
  const targetOid = String(await gitExecAsync(
    ["rev-parse", "--verify", `${branch}^{commit}`],
    repoRoot,
    { signal, timeoutMs: 30_000 },
  )).trim().toLowerCase();
  const headOid = String(await gitExecAsync(
    ["rev-parse", "--verify", "HEAD^{commit}"],
    repoRoot,
    { signal, timeoutMs: 30_000 },
  )).trim().toLowerCase();
  const status = String(await gitExecAsync(
    ["status", "--porcelain", "--untracked-files=all"],
    repoRoot,
    { signal, timeoutMs: 30_000 },
  )).trim();
  if (!/^[0-9a-f]{40,64}$/u.test(targetOid)) return { ok: false, reason: "target_oid_invalid" };
  if (expectedGitOid && targetOid !== expectedGitOid) {
    return { ok: false, reason: "target_moved_during_proof" };
  }
  if (headOid !== targetOid) return { ok: false, reason: "source_head_not_target" };
  if (status) return { ok: false, reason: "source_root_dirty" };
  return { ok: true, target_branch: branch, git_oid: targetOid };
}

/**
 * Return a path-free decision for the boot source-stat walk. A positive
 * decision is possible only while the root worktree lock fences two clean Git
 * proofs around two identical durable ledger/view/SCIP observations.
 *
 * @param {{ repoRoot: string, ledgerDbPath: string, mainViewDbPath: string, config?: Record<string, any>, policy?: string, signal?: AbortSignal | null, lockWaitMs?: number }} args
 */
export async function inspectAtlasBootSourceWalkSkip({
  repoRoot,
  ledgerDbPath,
  mainViewDbPath,
  config = {},
  policy = "smart",
  signal = null,
  lockWaitMs = 30_000,
}) {
  if (normalizeAtlasBootReindexPolicy(policy) === "always") {
    return atlasBootSourceWalkDecision("policy_always");
  }
  try {
    return await withWorktreeLockAsync(repoRoot, repoRoot, async () => {
      const targetBranch = String(await resolveTargetBranchAsync(repoRoot, { signal }) || "").trim();
      const beforeGit = await inspectAtlasBootGitProof({ repoRoot, targetBranch, signal });
      if (!beforeGit.ok) return atlasBootSourceWalkDecision(beforeGit.reason);
      const [ledgerPresent, viewPresent] = await Promise.all([
        fs.promises.access(ledgerDbPath).then(() => true, () => false),
        fs.promises.access(mainViewDbPath).then(() => true, () => false),
      ]);
      if (!ledgerPresent) return atlasBootSourceWalkDecision("ledger_missing");
      if (!viewPresent) return atlasBootSourceWalkDecision("main_view_missing");

      const firstMaterialization = await inspectAtlasBootMaterialization({
        ledgerDbPath,
        mainViewDbPath,
        repoRoot,
        targetBranch,
        gitOid: beforeGit.git_oid,
        config,
      });
      if (!firstMaterialization.ok) return atlasBootSourceWalkDecision(firstMaterialization.reason);
      const firstScip = await inspectExactScipBootState({
        repoRoot,
        ledgerDbPath,
        targetBranch,
        gitOid: beforeGit.git_oid,
        config,
      });
      if (!firstScip.ok) return atlasBootSourceWalkDecision(firstScip.reason);
      const firstReadiness = await inspectExactAtlasLayerReadiness({
        repoRoot,
        config,
        signal,
      });
      if (!firstReadiness.ok) return atlasBootSourceWalkDecision(firstReadiness.reason);

      const secondMaterialization = await inspectAtlasBootMaterialization({
        ledgerDbPath,
        mainViewDbPath,
        repoRoot,
        targetBranch,
        gitOid: beforeGit.git_oid,
        config,
      });
      if (!secondMaterialization.ok) return atlasBootSourceWalkDecision(secondMaterialization.reason);
      if (!waitingLaneGenerationsEqual(firstMaterialization.generation, secondMaterialization.generation)) {
        return atlasBootSourceWalkDecision("joint_generation_changed_during_proof");
      }
      const secondScip = await inspectExactScipBootState({
        repoRoot,
        ledgerDbPath,
        targetBranch,
        gitOid: beforeGit.git_oid,
        config,
      });
      if (!secondScip.ok) return atlasBootSourceWalkDecision(secondScip.reason);
      if (JSON.stringify(firstScip.signature) !== JSON.stringify(secondScip.signature)) {
        return atlasBootSourceWalkDecision("scip_state_changed_during_proof");
      }
      const secondReadiness = await inspectExactAtlasLayerReadiness({
        repoRoot,
        config,
        signal,
      });
      if (!secondReadiness.ok) return atlasBootSourceWalkDecision(secondReadiness.reason);
      if (JSON.stringify(firstReadiness.signature) !== JSON.stringify(secondReadiness.signature)) {
        return atlasBootSourceWalkDecision("atlas_readiness_changed_during_proof");
      }

      const targetBranchAfter = String(await resolveTargetBranchAsync(repoRoot, { signal }) || "").trim();
      if (targetBranchAfter !== targetBranch) {
        return atlasBootSourceWalkDecision("target_branch_changed_during_proof");
      }
      const afterGit = await inspectAtlasBootGitProof({
        repoRoot,
        targetBranch,
        expectedGitOid: beforeGit.git_oid,
        signal,
      });
      if (!afterGit.ok) return atlasBootSourceWalkDecision(afterGit.reason);
      return atlasBootSourceWalkDecision("exact_joint_generation", secondMaterialization.generation);
    }, {
      signal,
      waitMs: Math.max(0, Number(lockWaitMs) || 0),
    });
  } catch {
    return atlasBootSourceWalkDecision("proof_unavailable");
  }
}

/**
 * @param {any} args
 */
function runAtlasV2BootWarmInWorker(args) {
  const timeoutMs = resolveAtlasV2BootTimeoutMs(args?.timeoutMs, args?.config);
  const policy = normalizeAtlasBootReindexPolicy(args?.config?.bootReindexPolicy);
  const inspectBootState = async () => {
    const ledgerPresent = fs.existsSync(args.ledgerDbPath);
    const mainViewPresent = fs.existsSync(args.mainViewDbPath);
    const viewStatus = ledgerPresent
      ? await inspectMainViewForBootInWorker({
          viewPath: args.mainViewDbPath,
          branch: args.defaultBranch,
          ledgerDbPath: args.ledgerDbPath,
          layerMerge: args?.config?.viewLayerMerge === true,
          treeCompressionMode: args?.config?.treeCompressionMode,
        })
      : null;
    const indexCurrent = atlasBootIndexCurrent({ ledgerPresent, mainViewPresent, viewStatus });
    const canUseIncremental = !atlasBootRequiresFullWarm({
      ledgerPresent,
      mainViewPresent,
      viewStatus,
      policy,
    });
    return { ledgerPresent, mainViewPresent, viewStatus, indexCurrent, canUseIncremental };
  };
  // SCIP staging (.scip generation) is no longer pre-staged here. The boot
  // worker stages SCIP out-of-process concurrently with the tree-sitter parse
  // and ingests it AFTER parse, all inside this awaited pass — so the merged
  // view reflects both the tree-sitter and SCIP layers before boot completes.
  // There is no deferral to a later ledger pass. See ParseEngine.handleWarmJob.
  //
  // This thread's ledger gate covers the boot state probe, any reset, and the
  // warm through view merge and generation publication. The worker reports
  // that point (source intake done) before its embedding tail, which writes
  // only the embedding store; holding the gate across that inference made
  // main-thread ledger writers (worktree joins) time out. The returned pass
  // still settles with the worker's result, failure, or timeout.
  return runSqliteWriteUntilReleased(
    args.ledgerDbPath,
    async ({ release }) => {
      const bootState = await inspectBootState();
      // Even when the index looks current, run main-incremental: the worker's
      // boot source-stat freshness scan only hashes files whose size/mtime
      // changed, so this stays cheap while catching disk changes that never
      // reached the ledger.
      const purpose = bootState.canUseIncremental ? "main-incremental" : "main-full";
      const indexNotice = atlasBootIndexNotice({ ...bootState, policy, purpose });
      if (indexNotice) {
        emitBootProgress(args.onProgress, {
          kind: "atlas.index_notice",
          stage: "index",
          ...indexNotice,
        });
      }
      if (atlasBootLedgerNeedsReset(bootState.viewStatus)) {
        const reset = await resetAtlasRebuildableData({ repoRoot: args.repoRoot });
        emitBootProgress(args.onProgress, {
          kind: "line",
          stream: "system",
          stage: "index",
          text: `ATLAS data schema reset: cleared ${reset.removed.length} rebuildable stores; memory and settings preserved`,
        });
      }
      return runAtlasV2BootWarmWithRebuildRecovery(
        {
          ...args,
          timeoutMs,
          onSourceIntakeDone: (sourceIntake) => {
            release();
            const viewsReady = atlasBootViewsReadyEvent(sourceIntake);
            if (viewsReady) emitBootProgress(args.onProgress, viewsReady);
          },
        },
        purpose,
      );
    },
    {
      label: "ATLAS v2 boot worker",
      waitMs: timeoutMs,
    },
  );
}

/**
 * The boot hold's views-ready event, or null when the pass wrote no main view.
 * Stage "view" with "merged" text keeps the boot panel's zip bar (and the
 * heartbeat that replays this line) on its terminal state.
 *
 * @param {{ view_written?: string | null, generation?: any, generation_proof_reason?: string | null } | null | undefined} sourceIntake
 */
export function atlasBootViewsReadyEvent(sourceIntake) {
  if (!sourceIntake?.view_written) return null;
  const generation = sourceIntake.generation || null;
  return {
    kind: ATLAS_BOOT_VIEWS_READY_EVENT,
    stream: "system",
    stage: "view",
    percent: 100,
    text: generation ? "merged; main generation published" : "merged; main view ready",
    generation,
    generation_proof_reason: sourceIntake.generation_proof_reason || null,
  };
}

/**
 * @param {any} [args]
 */
async function runAtlasV2BootWarmWithProgress({
  onProgress = null,
  heartbeatMs = null,
  repoId = null,
  branch = null,
  task,
} = {}) {
  if (typeof task !== "function") {
    throw new Error("ATLAS v2 boot warm task is required");
  }
  const progress = typeof onProgress === "function" ? onProgress : null;
  const startedAt = Date.now();
  const elapsedMs = () => Math.max(0, Date.now() - startedAt);
  let activeStage = "warming main view";
  let activeDetail = null;
  const emitProgress = (event = {}) => {
    // Three producers (tree-sitter walk, SCIP stage/ingest, streaming ONNX)
    // interleave on this channel, and the heartbeat replays (activeStage,
    // activeDetail) as one narrative line — so the pair may only move
    // together. A stage-only counter event (e.g. atlas.parse.onnx.progress)
    // re-aiming activeStage alone would hand the previous producer's text to
    // the next heartbeat under the wrong stage.
    const text = String(event?.detail || event?.text || "");
    if (event?.stage && text) {
      activeStage = String(event.stage);
      activeDetail = text;
    } else if (text) {
      activeDetail = text;
    }
    emitBootProgress(progress, {
      elapsedMs: elapsedMs(),
      repoId,
      branch,
      stage: activeStage,
      ...event,
    });
  };
  const tickMs = Number.isFinite(Number(heartbeatMs)) && Number(heartbeatMs) > 0
    ? Number(heartbeatMs)
    : 5000;
  let heartbeat = null;
  const emitStage = async (stage, text, extra = {}) => {
    activeStage = stage || activeStage;
    activeDetail = text || activeDetail;
    emitProgress({
      kind: "line",
      stream: "system",
      stage: activeStage,
      detail: activeDetail,
      text,
      ...extra,
    });
    await asyncBoundary();
  };
  if (progress) {
    heartbeat = setInterval(() => {
      emitProgress({
        kind: "line",
        stream: "system",
        stage: activeStage,
        detail: activeDetail,
        heartbeat: true,
        text: activeDetail || activeStage,
      });
    }, tickMs);
    heartbeat.unref?.();
  }
  try {
    await emitStage("initializing", "starting ATLAS v2 boot warm");
    const result = await task({ onProgress: emitProgress, emitStage });
    await emitStage("complete", "ATLAS v2 boot warm complete");
    return result;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
}

function openMountedView(viewPath = null) {
  if (!viewPath || !fs.existsSync(viewPath)) return null;
  try {
    return AtlasView.mount({ dbPath: viewPath });
  } catch {
    return null;
  }
}

function stateForMountSource(source) {
  if (source === "warmed") return "mounted_warmed";
  if (source === "main-clone") return "mounted_main_clone";
  if (source === "ledger-build") return "mounted_ledger_build";
  if (source === "none") return "mounted_existing";
  return "mount_unknown";
}

function buildWorkItemScopedConfig({
  projectDir = null,
  worktreePath = null,
  workItemId = null,
  config = getAtlasIntegrationConfig(),
} = {}) {
  const baseProjectDir = projectDir ? path.resolve(projectDir) : null;
  const scopedWorktreePath = worktreePath ? path.resolve(worktreePath) : null;
  if (!baseProjectDir || !scopedWorktreePath || workItemId == null) return null;
  const primaryRepo = resolveAtlasRepoTarget({ cwd: baseProjectDir, config });
  return withAtlasConfigOverrides(config, {
    requestedRepoPath: scopedWorktreePath,
    requestedRepoId: config?.requestedRepoId || primaryRepo.repoId || null,
    requestedGraphDbPath: null,
    workItemId,
  });
}

function v2WorkItemContext({
  projectDir = null,
  worktreePath = null,
  workItemId = null,
  config = getAtlasIntegrationConfig(),
} = {}) {
  const scopedConfig = buildWorkItemScopedConfig({ projectDir, worktreePath, workItemId, config }) || config;
  const storage = repoStorageFor({ cwd: projectDir, config });
  const viewDbPath = workItemViewPath(worktreePath);
  const runtimeConfig = withAtlasConfigOverrides(scopedConfig, {
    requestedGraphDbPath: viewDbPath,
    atlasV2LedgerDbPath: storage.ledgerDbPath,
    storageRepoPath: storage.repoRoot,
  });
  return {
    ok: true,
    skipped: null,
    config: runtimeConfig,
    repoRoot: storage.repoRoot,
    repo: resolveAtlasRepoTarget({ cwd: worktreePath || projectDir, config: runtimeConfig }),
    graphDbPath: viewDbPath,
    primaryGraphDbPath: storage.mainViewDbPath,
    viewDbPath,
    mainViewDbPath: storage.mainViewDbPath,
    ledgerDbPath: storage.ledgerDbPath,
    warmedViewDbPath: warmedWorkItemViewPath(projectDir, workItemId),
    backend: "atlas-v2",
  };
}

async function v2JoinResultAsync(args = {}) {
  const signal = args.signal;
  signal?.throwIfAborted();
  const config = args.config || getAtlasIntegrationConfig();
  if (!config?.enabled) return { attempted: false, skipped: "atlas_disabled", disableAtlas: false, backend: "atlas-v2" };
  if (!isAtlasIndexMaintenanceEnabled(config)) return { attempted: false, skipped: "phase_not_enabled", disableAtlas: false, backend: "atlas-v2" };
  const ctx = v2WorkItemContext(args);
  ensureParentDir(ctx.viewDbPath);
  const workItemId = args.workItemId ?? null;
  const ledgerBranch = workItemId != null ? ledgerBranchForWi(workItemId) : null;
  const baselineBranch = args.baselineBranch || await resolveAtlasBaselineBranchAsync(ctx.repoRoot);
  let ledger = null;
  try {
    signal?.throwIfAborted();
    const opening = Date.now();
    ledger = await Ledger.open({ dbPath: ctx.ledgerDbPath });
    const opened = Date.now();
    signal?.throwIfAborted();
    let forkWaitMs = 0;
    if (!ledger.getBranch(baselineBranch)) {
      await ledger.ensureRootBranch(baselineBranch, { label: "atlas.ensureBaselineBranch", signal });
    }
    if (ledgerBranch && !ledger.getBranch(ledgerBranch)) {
      await ledger.ensureForkAtHead(ledgerBranch, baselineBranch, {
        label: "atlas.forkBranch", waitMs: ATLAS_FORK_BRANCH_WAIT_MS, signal,
        onAcquire: (ms) => { forkWaitMs = ms; },
      });
    }
    // Fork metadata is not source freshness. Reconcile against the actual WI
    // checkout after any handoff/rebase, before publishing a readable view.
    await ledger.closeNative();
    ledger = null;
    const forked = Date.now();
    const refreshed = await reconcileWiSource({
      repoRoot: ctx.repoRoot, worktreePath: args.worktreePath,
      workItemId, ledgerPath: ctx.ledgerDbPath, viewPath: ctx.viewDbPath,
      config: ctx.config, signal, warm: (request, options) => getSharedConductor().warm(request, options),
    });
    signal?.throwIfAborted();
    getSharedAtlasToolExecutor().clearReadContext({ workItemId });
    // Reconciliation already mounted the live view under the conductor's
    // write hold. Mounting again here races the next sibling refresh.
    const mount = { from: "warmed", viewPath: refreshed.view_written || ctx.viewDbPath };
    const mounted = !!(mount.viewPath && fs.existsSync(mount.viewPath));
    const view = openMountedView(mount.viewPath || ctx.viewDbPath);
    const meta = view?.metaLocal?.();
    // Live checkout and reusable view are different destinations. A lease
    // can share only another publication of this exact verified generation.
    const leaseGeneration = refreshed.verifiedHead && mounted && meta?.branch === ledgerBranch
      && meta?.view_fingerprint && Number.isInteger(meta?.ledger_seq) && Number.isInteger(refreshed.wi_source_seq)
      ? sha256Hex(JSON.stringify([ctx.repoRoot, args.worktreePath, ctx.ledgerDbPath, ctx.warmedViewDbPath,
        ledgerBranch, refreshed.verifiedHead, refreshed.wi_source_seq, meta.ledger_seq, meta.layer_revision,
        meta.layer_row_count, meta.view_fingerprint])) : null;
    appendRunTelemetry("diagnostics", { kind: "atlas.worktree_join", work_item_id: workItemId,
      ledger_open_ms: opened - opening, fork_and_close_ms: forked - opened, fork_queue_ms: forkWaitMs,
      source_verification_ms: refreshed.verification_ms, conductor_ms: refreshed.conductor_ms,
      writer_queue_ms: refreshed.wi_writer_wait_ms ?? null, shared: refreshed.wi_shared === true,
      view_action: refreshed.wi_view_action ?? null,
      publication_within_conductor_ms: refreshed.wi_publication_ms ?? null, lease_generation: leaseGeneration });
    return {
      attempted: true,
      skipped: null,
      disableAtlas: false,
      config: ctx.config,
      graphDbPath: ctx.graphDbPath,
      primaryGraphDbPath: ctx.primaryGraphDbPath,
      viewDbPath: ctx.viewDbPath,
      mainViewDbPath: ctx.mainViewDbPath,
      ledgerDbPath: ctx.ledgerDbPath,
      warmedViewDbPath: ctx.warmedViewDbPath,
      state: stateForMountSource(mount.from),
      backend: "atlas-v2",
      mounted,
      mount,
      view, leaseGeneration,
    };
  } catch (err) {
    signal?.throwIfAborted();
    if (isAbortLikeAtlasError(err)) throw err;
    logAtlasError(`[atlas] async mount failed (workItemId=${args?.workItemId}):`, err);
    if (err?.code === "ASYNC_GATE_TIMEOUT" && err.label === "atlas.forkBranch") err.atlasForkWaitSpent = true;
    if (isVerboseAtlasErrors()) throw err;
    return {
      attempted: true,
      skipped: "mount_failed",
      error: formatAtlasError(err),
      atlasForkWaitSpent: err?.atlasForkWaitSpent === true,
      errorCode: err?.code || null,
      disableAtlas: true,
      config: ctx.config,
      graphDbPath: ctx.graphDbPath,
      primaryGraphDbPath: ctx.primaryGraphDbPath,
      viewDbPath: ctx.viewDbPath,
      mainViewDbPath: ctx.mainViewDbPath,
      ledgerDbPath: ctx.ledgerDbPath,
      warmedViewDbPath: ctx.warmedViewDbPath,
      state: "mount_failed",
      backend: "atlas-v2",
      mounted: false,
      view: null,
    };
  } finally {
    try { await ledger?.closeNative?.(); } catch { /* ignore */ }
  }
}

export function getAtlasProviderSupport(providerName, {
  config = getAtlasIntegrationConfig(),
} = {}) {
  const support = getConfiguredAtlasProviderSupport(providerName, { config });
  const transport = support.transport === "mcp" ? POSSE_MCP_GATEWAY_TRANSPORT : support.transport;
  return {
    ...support,
    transport,
    configured: !!config.enabled,
    active: support.supported && !!config.enabled,
    backend: "atlas-v2",
  };
}

export function buildAtlasProcessEnv({ cwd = null, config = getAtlasIntegrationConfig(), ensureDir = true } = {}) {
  const storage = repoStorageFor({ cwd, config });
  if (ensureDir) {
    ensureParentDir(storage.ledgerDbPath);
    ensureParentDir(storage.mainViewDbPath);
  }
  return {
    ATLAS_V2_LEDGER_DB_PATH: storage.ledgerDbPath,
    ATLAS_V2_MAIN_VIEW_DB_PATH: storage.mainViewDbPath,
    ATLAS_GRAPH_DB_PATH: storage.ledgerDbPath,
    ATLAS_DB_PATH: storage.ledgerDbPath,
  };
}

export async function buildAtlasProcessEnvAsync({ cwd = null, config = getAtlasIntegrationConfig(), ensureDir = true, signal = null } = {}) {
  const storage = await repoStorageForAsync({ cwd, config, signal });
  if (ensureDir) {
    ensureParentDir(storage.ledgerDbPath);
    ensureParentDir(storage.mainViewDbPath);
  }
  return {
    ATLAS_V2_LEDGER_DB_PATH: storage.ledgerDbPath,
    ATLAS_V2_MAIN_VIEW_DB_PATH: storage.mainViewDbPath,
    ATLAS_GRAPH_DB_PATH: storage.ledgerDbPath,
    ATLAS_DB_PATH: storage.ledgerDbPath,
  };
}

/**
 * @param {any} [args]
 */
export function buildAtlasRuntimeConfigPayload({ repo, graphDbPath, config = getAtlasIntegrationConfig() } = {}) {
  const storage = repoStorageFor({ cwd: repo?.repoPath, config });
  return {
    atlasVersion: "v2",
    repo: {
      repoId: repo?.repoId || storage.repo.repoId || null,
      rootPath: repo?.repoPath || storage.repo.repoPath || null,
    },
    ledger: { path: graphDbPath || storage.ledgerDbPath },
    views: { main: storage.mainViewDbPath },
    semantic: { enabled: true },
    vectorBackend: "posse-vector",
  };
}

export function buildWorkItemAtlasConfig(opts = {}) {
  return buildWorkItemScopedConfig(opts);
}

export function resolveAtlasGraphDbPath(opts = {}) {
  return repoStorageFor({ cwd: opts?.cwd, config: opts?.config || getAtlasIntegrationConfig() }).ledgerDbPath;
}

export async function resolveAtlasGraphDbPathAsync(opts = {}) {
  return (await repoStorageForAsync({
    cwd: opts?.cwd,
    config: opts?.config || getAtlasIntegrationConfig(),
    signal: opts?.signal,
  })).ledgerDbPath;
}

export function resolveWorkItemAtlasGraphDbPath(opts = {}) {
  return workItemViewPath(opts?.worktreePath || opts?.repoPath || opts?.projectDir);
}

export function resolveWorkItemAtlasGraphRoot(opts = {}) {
  const viewPath = warmedWorkItemViewPath(opts?.projectDir, opts?.workItemId);
  return viewPath ? path.dirname(viewPath) : null;
}

export function buildAtlasIndexInvocation(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  return {
    command: null,
    args: [],
    cwd: storage.repo.repoPath || opts?.cwd || process.cwd(),
    env: buildAtlasProcessEnv(opts),
    source: "atlas-v2-native",
    repoId: storage.repo.repoId || null,
    backend: "atlas-v2",
    ready: true,
  };
}

export function buildAtlasServerSpec(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  return {
    name: config.serverName || "atlas-v2",
    transport: "v2",
    installPath: null,
    workingDir: storage.repo.repoPath || opts?.cwd || null,
    cwd: storage.repo.repoPath || opts?.cwd || null,
    env: buildAtlasProcessEnv(opts),
    command: null,
    args: [],
    url: null,
    source: "atlas-v2-native",
    ready: !!config.enabled,
    backend: "atlas-v2",
    repoId: storage.repo.repoId || null,
    ledgerDbPath: storage.ledgerDbPath,
    viewDbPath: storage.mainViewDbPath,
  };
}

export function resolveAtlasNodeCommand() {
  return process.execPath;
}

export function seedWorkItemAtlasGraphFromPrimary(opts = {}) {
  return {
    ok: true,
    skipped: "atlas_v2_uses_ledger_views",
    copied: [],
    backend: "atlas-v2",
    primaryGraphDbPath: opts?.primaryGraphDbPath || null,
    workItemGraphDbPath: opts?.workItemGraphDbPath || null,
  };
}

export async function seedWorkItemAtlasGraphFromPrimaryAsync(opts = {}) {
  return seedWorkItemAtlasGraphFromPrimary(opts);
}

export function disposeWorkItemAtlasGraph(opts = {}) {
  const includeWarmed = opts?.includeWarmed !== false;
  const includeWorktree = opts?.includeWorktree !== false;
  const targets = [
    includeWarmed ? warmedWorkItemViewPath(opts?.projectDir, opts?.workItemId) : null,
    includeWorktree && opts?.worktreePath ? workItemViewPath(opts.worktreePath) : null,
  ].filter(Boolean);
  if (targets.length === 0) return { ok: false, skipped: "missing_path", root: null, backend: "atlas-v2" };
  // A view DB held open by the reader/conductor blocks deletion on Windows
  // (deleting an open file IS blocked, unlike rename). Retry transient holds;
  // a sustained hold is classified deferred-in-use and left for the next GC
  // pass — same defer philosophy as the worktree remove path (3a), and the
  // errors[].inUse + path is the residual-holder diagnostic (3c).
  const rmOpts = { force: true, maxRetries: process.platform === "win32" ? 10 : 3, retryDelay: process.platform === "win32" ? 150 : 50 };
  const isInUse = (err) => {
    const code = /** @type {any} */ (err)?.code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") return true;
    return /being used by another process|os error 32|sharing violation|\bEBUSY\b|\bEPERM\b|\bEACCES\b/i.test(String(/** @type {any} */ (err)?.message || err));
  };
  const removed = [];
  const errors = [];
  let deferredInUse = false;
  for (const target of targets) {
    try {
      fs.rmSync(target, rmOpts);
      fs.rmSync(`${target}-wal`, rmOpts);
      fs.rmSync(`${target}-shm`, rmOpts);
      removed.push(target);
    } catch (err) {
      const inUse = isInUse(err);
      if (inUse) deferredInUse = true;
      errors.push({ path: target, error: String(/** @type {any} */ (err)?.message || err || "unknown"), inUse });
    }
  }
  return {
    ok: errors.length === 0,
    deferredInUse,
    root: targets[0] ? path.dirname(targets[0]) : null,
    viewDbPath: targets[0] || null,
    removed,
    errors,
    backend: "atlas-v2",
  };
}

export function resolveWorkItemAtlasContext(opts = {}) {
  return v2WorkItemContext({ ...opts, config: opts?.config || getAtlasIntegrationConfig() });
}

export async function ensureWorkItemAtlasJoinAsync(opts = {}) {
  return await v2JoinResultAsync({ ...opts, config: opts?.config || getAtlasIntegrationConfig() });
}

export async function probeAtlasGraphReadiness(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  const graphDbPath = opts?.graphDbPath || resolveAtlasGraphDbPath({ ...opts, config });
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  const viewPath = opts?.viewDbPath || storage.mainViewDbPath;
  const ledgerOk = !!graphDbPath && fs.existsSync(graphDbPath);
  const viewExists = !!viewPath && fs.existsSync(viewPath);
  let viewOk = false;
  let meta = null;
  let freshness = null;
  let viewError = null;
  if (viewExists) {
    const probe = await openViewWithMeta(viewPath, AtlasView);
    try {
      if (probe.ok) {
        viewOk = true;
        meta = probe.meta || null;
      } else {
        viewError = probe.error?.message || String(probe.error || "view_unreadable");
      }
    } finally {
      try { if (probe.ok) probe.view.close(); } catch { /* ignore */ }
    }
  }
  if (ledgerOk && meta) {
    let ledger = null;
    try {
      // The probe only reads the branch head. The read-write open revalidates
      // the whole ledger (13s on a 10 GB store), so it is the fallback for a
      // ledger the read-only open cannot use yet.
      try { ledger = Ledger.openReadOnly({ dbPath: graphDbPath }); } catch { ledger = await Ledger.open({ dbPath: graphDbPath }); }
      freshness = viewFreshness(meta, ledger, { layerMerge: config?.viewLayerMerge === true });
    } catch (err) {
      freshness = {
        current: false,
        branch: meta.branch,
        ledgerSeq: meta.ledger_seq,
        headSeq: null,
        reason: err?.message || String(err),
      };
    } finally {
      try { ledger?.close?.(); } catch { /* ignore */ }
    }
  }
  const usable = !!(ledgerOk && viewOk && (!freshness || freshness.current));
  const reason = usable
    ? null
    : (!ledgerOk
        ? "atlas_v2_ledger_missing"
        : (!viewOk ? (viewError || "atlas_v2_view_missing") : (freshness?.reason || "atlas_v2_view_stale")));
  return {
    attempted: true,
    ok: ledgerOk && viewOk,
    usable,
    reason,
    backend: "atlas-v2",
    graphDbPath,
    viewDbPath: viewPath,
    branch: meta?.branch || null,
    ledgerSeq: meta?.ledger_seq ?? null,
    headSeq: freshness?.headSeq ?? null,
    freshness,
  };
}

export async function probeAtlasGraphReadinessAsync(opts = {}) {
  return probeAtlasGraphReadiness(opts);
}

let _atlasV2DepsPrewarmPromise = null;
export function prewarmAtlasV2BootDeps() {
  if (_atlasV2DepsPrewarmPromise) return _atlasV2DepsPrewarmPromise;
  _atlasV2DepsPrewarmPromise = Promise.all([
    import("../../atlas/classes/v2/Ledger.js"),
    import("../../atlas/classes/v2/ParseEngine.js"),
    import("../../atlas/classes/v2/ParserAdapter.js"),
  ]).then(
    () => ({ ok: true }),
    (err) => ({ ok: false, error: err }),
  );
  return _atlasV2DepsPrewarmPromise;
}

/**
 * Whether the warm pipeline's embeddings stage is configured to run at all.
 * Mirrors the gates `openEmbeddingResources` applies before opening an encoder.
 */
function atlasEmbeddingsConfigured(config) {
  return !!config;
}

/**
 * Rest the TUI readiness bars on the boot warm's REAL outcome, so a session
 * that booted with a current index reads "ready" instead of "idle", and ONNX
 * reads "off" only when embeddings are genuinely disabled (see warm-progress.js
 * honesty contract).
 *
 * @param {{ ok: boolean, result?: any, config?: any }} args
 */
function seedAtlasBootReadiness({ ok, result = null, config = null }) {
  const embeddingsOn = atlasEmbeddingsConfigured(config);
  /** @type {Parameters<typeof warmReadinessSeed>[0]} */
  const seed = { atlasEnabled: true, onnxEnabled: embeddingsOn };
  if (ok) {
    seed.atlas = 100;
    if (!embeddingsOn) {
      seed.onnx = null;
    } else {
      const candidates = Number(result?.embeddings_candidates);
      const covered = (Number(result?.embeddings_indexed) || 0)
        + (Number(result?.embeddings_already_indexed) || 0);
      if (result?.embeddings_error) {
        // Encoder/index trouble: rest at the reported coverage (or 0) so the
        // bar honestly reads "incomplete" rather than "ready" or "off".
        seed.onnx = Number.isFinite(candidates) && candidates > 0
          ? (covered / candidates) * 100
          : 0;
      } else if (Number.isFinite(candidates)) {
        seed.onnx = candidates > 0 ? (covered / candidates) * 100 : 100;
      } else {
        // Warm succeeded without reporting embeddings work: the freshness
        // scan found nothing to encode, so the on-disk index is current.
        seed.onnx = 100;
      }
    }
  }
  // On failure: keep whatever percents the live progress events left behind
  // (honest partial), but still record enablement so labels read correctly.
  warmReadinessSeed(seed);
}

/**
 * A pairing session's trunk starts at the repository's main commit, so its
 * baseline starts the way a WI worktree's does: a ledger fork of main plus a
 * clone of main's view (ParseEngine.seedForkedBaseline). Without it every session
 * cold-indexed an empty root branch and rebuilt its view. Anything unproven
 * (no main index, main view not current, branch already present) seeds
 * nothing and boot indexes as before.
 */
async function seedSessionBaselineFromMain(storage, baselineBranch, config) {
  const parentViewPath = mainViewPath(storage.repoRoot);
  if (storage.mainViewDbPath === parentViewPath) return { seeded: false, reason: "not_a_session_branch" };
  const [ledgerPresent, parentViewPresent] = await Promise.all([
    fs.promises.access(storage.ledgerDbPath).then(() => true, () => false),
    fs.promises.access(parentViewPath).then(() => true, () => false),
  ]);
  if (!ledgerPresent || !parentViewPresent) return { seeded: false, reason: "no_main_index" };
  let ledger = null;
  try {
    ledger = await Ledger.open({ dbPath: storage.ledgerDbPath });
    if (ledger.getBranch(baselineBranch)) return { seeded: false, reason: "branch_exists" };
    const warmer = new ParseEngine({ ledger, repoRoot: storage.repoRoot, defaultBranch: baselineBranch, config });
    return await warmer.seedForkedBaselineAsync({
      branch: baselineBranch,
      parentViewPath,
      outViewPath: storage.mainViewDbPath,
    });
  } catch (err) {
    logAtlasError(`[atlas] seedSessionBaselineFromMain (repoRoot=${storage.repoRoot}, branch=${baselineBranch}):`, err);
    return { seeded: false, reason: "seed_failed" };
  } finally {
    try { ledger?.close?.(); } catch { /* ignore */ }
  }
}

/**
 * A freshly seeded session trunk is a clone of main's exact view, but the
 * single main-intake lifecycle record still describes main's own generation,
 * so the boot source-walk proof rejected it (`main_intake_generation_mismatch`)
 * and every new session rehashed the whole checkout. Re-publish the intake as
 * complete for the session trunk through the existing legacy-adoption path,
 * which itself re-proves a clean checkout at the target OID and a view that
 * already publishes exactly that Git generation. Fail-closed throughout: only
 * a *complete* record of another trunk is replaced (and restored if adoption
 * is refused); partial, failed, running, or interrupted state is never touched,
 * and every other boot proof (SCIP, layers, ledger head) still runs after.
 *
 * @param {{ storage: any, baselineBranch: string, config: any, signal?: AbortSignal | null }} args
 */
async function adoptSeededSessionGeneration({ storage, baselineBranch, config, signal = null }) {
  const intake = readAtlasMainIntakeState(storage.repoRoot);
  const intakeFile = mainIntakeStatePath(storage.repoRoot);
  let backup = null;
  if (intake) {
    if (intake.status !== "complete") return { adopted: false, reason: `intake_${intake.status || "incomplete"}` };
    if (intake.generation?.target_branch === baselineBranch) return { adopted: false, reason: "intake_current" };
    try { backup = await fs.promises.readFile(intakeFile, "utf8"); } catch { return { adopted: false, reason: "intake_unreadable" }; }
    await fs.promises.rm(intakeFile, { force: true });
  }
  let ledger = null;
  try {
    ledger = Ledger.openReadOnly({ dbPath: storage.ledgerDbPath });
    await adoptPublishedAtlasMainGeneration({
      repoRoot: storage.repoRoot,
      targetBranch: baselineBranch,
      viewPath: storage.mainViewDbPath,
      ledger,
      treeCompressionMode: config?.treeCompressionMode,
      signal,
    });
    return { adopted: true };
  } catch (err) {
    if (backup != null && !readAtlasMainIntakeState(storage.repoRoot)) {
      try { await fs.promises.writeFile(intakeFile, backup, "utf8"); } catch { /* the next warm rewrites it */ }
    }
    if (isAbortLikeAtlasError(err)) throw err;
    return { adopted: false, reason: String(err?.code || "adopt_failed") };
  } finally {
    try { ledger?.close?.(); } catch { /* best effort */ }
  }
}

export { adoptSeededSessionGeneration as __testAdoptSeededSessionGeneration };

export async function ensureAtlasRepoIndexedOnBoot(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  const frozen = verifyFrozenResearchFixture({ cwd: opts?.cwd });
  if (frozen) {
    seedAtlasBootReadiness({ ok: true, result: null, config });
    return { attempted: false, ok: true, status: 0, skipped: "frozen_research_fixture", backend: "atlas-v2", generation: frozen.generation };
  }
  if (!shouldUseAtlasV2({ config }) || !config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) {
    // No warm will ever run this session — both bars honestly read "off".
    warmReadinessSeed({ atlas: null, onnx: null, atlasEnabled: false, onnxEnabled: false });
    const skipped = (!shouldUseAtlasV2({ config }) || !config?.enabled) ? "atlas_disabled" : "phase_not_enabled";
    return { attempted: false, skipped, backend: "atlas-v2" };
  }
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  await asyncBoundary();
  const baselineBranch = await resolveAtlasBaselineBranchAsync(storage.repoRoot);
  storage.mainViewDbPath = branchViewPath(storage.repoRoot, baselineBranch);
  const bootReindexPolicy = normalizeAtlasBootReindexPolicy(config?.bootReindexPolicy);
  const proofTimeoutMs = resolveAtlasV2BootTimeoutMs(opts?.timeoutMs, config);
  const writeRunTelemetry = typeof opts?.__testRunTelemetryWriter === "function"
    ? opts.__testRunTelemetryWriter
    : appendRunTelemetry;
  if (bootReindexPolicy !== "always") {
    const seed = await seedSessionBaselineFromMain(storage, baselineBranch, config);
    if (seed.reason !== "not_a_session_branch") {
      try {
        writeRunTelemetry("runtime", {
          event: "atlas.session_baseline.seed",
          component: "atlas",
          branch: baselineBranch,
          seeded: seed.seeded,
          reason: seed.reason || null,
          parent_branch: seed.parent_branch || null,
          parent_seq: seed.parent_seq ?? null,
        });
      } catch { /* startup telemetry is observational */ }
    }
    if (seed.seeded) {
      emitBootProgress(opts?.onProgress, {
        kind: "line",
        stream: "system",
        stage: "index",
        text: `ATLAS session trunk seeded from ${seed.parent_branch} at seq ${seed.parent_seq}`,
      });
      const adoption = await adoptSeededSessionGeneration({ storage, baselineBranch, config, signal: opts?.signal || null });
      try {
        writeRunTelemetry("runtime", {
          event: "atlas.session_baseline.adopt",
          component: "atlas",
          branch: baselineBranch,
          adopted: adoption.adopted,
          reason: adoption.reason || null,
        });
      } catch { /* startup telemetry is observational */ }
    }
  }
  const bootSourceWalk = await inspectAtlasBootSourceWalkSkip({
    repoRoot: storage.repoRoot,
    ledgerDbPath: storage.ledgerDbPath,
    mainViewDbPath: storage.mainViewDbPath,
    config,
    policy: bootReindexPolicy,
    signal: opts?.signal || null,
    lockWaitMs: Math.min(30_000, proofTimeoutMs),
  });
  try {
    writeRunTelemetry("runtime", {
      event: "atlas.boot_source_walk.decision",
      component: "atlas",
      skipped: bootSourceWalk.skipped,
      reason: bootSourceWalk.reason,
      generation: bootSourceWalk.generation || null,
    });
  } catch { /* startup telemetry is observational */ }
  emitBootProgress(opts?.onProgress, {
    kind: "line",
    stream: "system",
    stage: "index",
    text: bootSourceWalk.skipped
      ? "ATLAS boot source walk skipped: exact joint generation"
      : `ATLAS boot source walk retained: ${bootSourceWalk.reason}`,
    boot_source_walk: bootSourceWalk,
  });
  if (bootSourceWalk.skipped) {
    seedAtlasBootReadiness({ ok: true, result: null, config });
    return {
      attempted: false,
      ok: true,
      status: 0,
      skipped: "exact_joint_generation",
      backend: "atlas-v2",
      branch: bootSourceWalk.generation.target_branch,
      generation: bootSourceWalk.generation,
      boot_source_walk: bootSourceWalk,
    };
  }
  ensureParentDir(storage.ledgerDbPath);
  const [ledgerPresent, mainViewPresent] = await Promise.all([
    fs.promises.access(storage.ledgerDbPath).then(() => true, () => false),
    fs.promises.access(storage.mainViewDbPath).then(() => true, () => false),
  ]);
  const viewStatus = ledgerPresent
    ? await inspectMainViewForBootInWorker({
        viewPath: storage.mainViewDbPath,
        branch: baselineBranch,
        ledgerDbPath: storage.ledgerDbPath,
        layerMerge: config?.viewLayerMerge === true,
        treeCompressionMode: config?.treeCompressionMode,
      })
    : null;
  const indexPresent = atlasBootIndexCurrent({ ledgerPresent, mainViewPresent, viewStatus });
  const canUseExistingIndex = indexPresent && bootReindexPolicy !== "always";
  // Decide whether ATLAS itself can be skipped (index already current and
  // boot policy isn't forcing a rebuild). SCIP staging runs concurrently in
  // the background regardless of this skip — it has its own freshness logic
  // and writes only to .posse/atlas/scip/<lang>.scip, not the ledger. But
  // if there are already-staged SCIP files on disk that the ledger hasn't
  // ingested, we still need the worker to do that ingest pass (the ingester
  // is idempotent so this is fast when nothing's new).
  if (canUseExistingIndex) {
    const scipState = await inspectScipBootState({ repoRoot: storage.repoRoot, config });
    if (scipState.needsStaging) {
      emitBootProgress(opts?.onProgress, {
        kind: "line",
        stream: "system",
        stage: "scip",
        text: `SCIP boot check: retrying ${scipState.failedLanguages.length > 0 ? scipState.failedLanguages.join(",") : "missing"} staging`,
      });
    }
    // Fall through to runAtlasV2BootWarmInWorker. Even when the view is
    // current, the worker now performs a source-stat freshness scan so disk
    // changes that never reached the ledger can feed a partial warm.
  }
  // Fold boot warm progress into the live readiness bars too. During a normal
  // boot the TUI isn't up yet (harmless), but when the operator backgrounds
  // the ONNX encode and enters the TUI early, the bars sweep live instead of
  // resting on a stale "idle"/"off".
  const callerOnProgress = opts?.onProgress;
  const onProgressWithReadiness = (event) => {
    try { warmReadinessProgress(event); } catch { /* observational */ }
    if (typeof callerOnProgress === "function") callerOnProgress(event);
  };
  warmReadinessStarted();
  try {
    // The boot pass owns the repository's embedding store for its whole run:
    // its streaming intake adds vectors during parse, and its embedding tail
    // keeps encoding after views-ready releases the ledger gate and the boot
    // hold. Main-thread vector writers wait for the store (background warms)
    // or skip their vector writes (agent-facing passes) until it settles.
    const result = await runEmbeddingStoreWrite(embeddingStoreGatePath(storage.repoRoot), () => withAtlasMainSourceProofLock({
      repoRoot: storage.repoRoot,
      targetBranch: baselineBranch,
      signal: opts?.signal || null,
      lockWaitMs: Math.min(30_000, proofTimeoutMs),
      run: (sourceProof, lock) => {
        if (!lock.held) {
          throw Object.assign(
            new Error("ATLAS boot intake could not acquire the repository mutation lock"),
            { code: "ATLAS_MAIN_INTAKE_LOCK_UNAVAILABLE" },
          );
        }
        return runAtlasV2BootWarmWithProgress({
          onProgress: onProgressWithReadiness,
          heartbeatMs: opts?.heartbeatMs,
          repoId: storage.repo.repoId || null,
          branch: baselineBranch,
          task: async (progressArgs = {}) => {
            const { onProgress, emitStage } = /** @type {any} */ (progressArgs);
            await emitStage?.("worker", "starting ATLAS boot worker");
            return await runAtlasV2BootWarmInWorker({
              ledgerDbPath: storage.ledgerDbPath,
              repoRoot: storage.repoRoot,
              defaultBranch: baselineBranch,
              mainViewDbPath: storage.mainViewDbPath,
              config,
              onProgress,
              sourceProof,
              sourceLockHeld: true,
              timeoutMs: opts?.timeoutMs ?? config?.bootTimeoutMs ?? getAtlasV2BootTimeoutMs(),
              testBlockMs: Number(opts?.__testWorkerBlockMs || 0),
            });
          },
        });
      },
    }), { label: "ATLAS boot pass", signal: opts?.signal || null });
    seedAtlasBootReadiness({ ok: true, result, config });
    return {
      attempted: true,
      ok: true,
      status: 0,
      backend: "atlas-v2",
      result,
      ledgerDbPath: storage.ledgerDbPath,
      viewDbPath: storage.mainViewDbPath,
      graphDbPath: storage.ledgerDbPath,
      repoId: storage.repo.repoId || null,
      branch: baselineBranch,
      boot_source_walk: bootSourceWalk,
    };
  } catch (err) {
    seedAtlasBootReadiness({ ok: false, config });
    logAtlasError(`[atlas] ensureAtlasRepoIndexedOnBoot (repoRoot=${storage.repoRoot}):`, err);
    if (isVerboseAtlasErrors()) throw err;
    return {
      attempted: true,
      ok: false,
      status: 1,
      backend: "atlas-v2",
      error: formatAtlasError(err),
      ledgerDbPath: storage.ledgerDbPath,
      viewDbPath: storage.mainViewDbPath,
      graphDbPath: storage.ledgerDbPath,
      repoId: storage.repo.repoId || null,
      branch: baselineBranch,
      boot_source_walk: bootSourceWalk,
    };
  }
}

/**
 * Pre-flight gate helper. Decides — off the main thread — whether the ATLAS
 * index is cold (missing/stale) or warm, and kicks the boot index build in the
 * worker. Callers gate job dispatch on `ready` ONLY when `cold` is true, so the
 * initial full build completes before the main loop runs jobs; a warm index
 * returns `cold:false` and its `ready` is the (non-gating) incremental re-warm.
 * `ready` also rejects-safe: dispatch should resolve the gate on rejection so a
 * failed build degrades ATLAS rather than wedging the queue.
 *
 * @param {{ cwd?: string, config?: any, onProgress?: ((e:any)=>void)|null, heartbeatMs?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<{ cold: boolean, attempted: boolean, ready: Promise<any> }>}
 */
export async function startAtlasPreflightIndex(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  if (!shouldUseAtlasV2({ config }) || !config?.enabled || !isAtlasIndexMaintenanceEnabled(config)) {
    return { cold: false, attempted: false, ready: Promise.resolve({ attempted: false, skipped: "atlas_disabled", backend: "atlas-v2" }) };
  }
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  const baselineBranch = await resolveAtlasBaselineBranchAsync(storage.repoRoot);
  storage.mainViewDbPath = branchViewPath(storage.repoRoot, baselineBranch);
  const [ledgerPresent, mainViewPresent] = await Promise.all([
    fs.promises.access(storage.ledgerDbPath).then(() => true, () => false),
    fs.promises.access(storage.mainViewDbPath).then(() => true, () => false),
  ]);
  let viewCurrent = false;
  if (ledgerPresent) {
    try {
      const status = await inspectMainViewForBootInWorker({
        viewPath: storage.mainViewDbPath,
        branch: baselineBranch,
        ledgerDbPath: storage.ledgerDbPath,
        layerMerge: config?.viewLayerMerge === true,
        treeCompressionMode: config?.treeCompressionMode,
      });
      viewCurrent = atlasBootIndexCurrent({
        ledgerPresent,
        mainViewPresent,
        viewStatus: status,
      });
    } catch {
      viewCurrent = false;
    }
  }
  const cold = !viewCurrent;
  // Build runs in the worker (main-full when cold, main-incremental when warm).
  const ready = ensureAtlasRepoIndexedOnBoot({ ...opts, config });
  return { cold, attempted: true, ready };
}

export function isAtlasGraphCorruptionError(error) {
  const text = String(error?.message || error || "").toLowerCase();
  return text.includes("sqlite_corrupt")
    || text.includes("database disk image is malformed")
    || text.includes("file is not a database")
    || text.includes("database schema is corrupt");
}

function isLikelyAtlasV2LedgerPath(graphDbPath) {
  const value = String(graphDbPath || "").trim();
  if (!value) return false;
  const normalized = path.normalize(value);
  return path.basename(normalized).toLowerCase() === "ledger.db"
    && path.basename(path.dirname(normalized)).toLowerCase() === "atlas";
}

function recoveryTargets(dbPath) {
  const normalized = path.normalize(String(dbPath || ""));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (isLikelyAtlasV2LedgerPath(normalized)) {
    const atlasRoot = path.dirname(normalized);
    return {
      stamp,
      viewsDir: path.join(atlasRoot, "views"),
      quarantineDir: path.join(atlasRoot, "recovery"),
      files: [normalized, `${normalized}-wal`, `${normalized}-shm`, `${normalized}-journal`],
    };
  }
  return {
    stamp,
    viewsDir: null,
    quarantineDir: path.join(path.dirname(normalized), "recovery"),
    files: [normalized, `${normalized}-wal`, `${normalized}-shm`, `${normalized}-journal`],
  };
}

export function attemptAtlasGraphRecovery(graphDbPath) {
  const targets = recoveryTargets(graphDbPath);
  const removed = [];
  const quarantined = [];
  const errors = [];
  try { fs.mkdirSync(targets.quarantineDir, { recursive: true }); } catch { /* best effort */ }
  if (targets.viewsDir && fs.existsSync(targets.viewsDir)) {
    try {
      fs.rmSync(targets.viewsDir, { recursive: true, force: true });
      removed.push(targets.viewsDir);
    } catch (err) {
      errors.push({ path: targets.viewsDir, error: String(err?.message || err) });
    }
  }
  for (const filePath of targets.files) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const target = path.join(targets.quarantineDir, `${path.basename(filePath)}.${targets.stamp}.bak`);
      fs.renameSync(filePath, target);
      quarantined.push({ from: filePath, to: target });
    } catch (err) {
      errors.push({ path: filePath, error: String(err?.message || err) });
    }
  }
  if (targets.viewsDir) {
    try { fs.mkdirSync(targets.viewsDir, { recursive: true }); } catch { /* best effort */ }
  }
  return {
    ok: errors.length === 0,
    errors,
    removed,
    quarantined,
    graphDbPath,
    ledgerDbPath: isLikelyAtlasV2LedgerPath(graphDbPath) ? graphDbPath : null,
    backend: "atlas-v2",
  };
}

export async function attemptAtlasGraphRecoveryAsync(graphDbPath, { signal = null } = {}) {
  if (signal?.aborted) throw signal.reason ?? new Error("ATLAS recovery aborted");
  return attemptAtlasGraphRecovery(graphDbPath);
}

export function reindexAtlasAfterCommit(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  ensureParentDir(storage.ledgerDbPath);
  return {
    attempted: false,
    skipped: "atlas_v2_outbox",
    ok: true,
    backend: "atlas-v2",
    repoId: storage.repo.repoId || null,
    source: "atlas-v2-native",
    ledgerDbPath: storage.ledgerDbPath,
  };
}

export async function warmAtlasMergedToMainNow(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  if (!shouldUseAtlasV2({ config })) return { attempted: false, skipped: "atlas_disabled", backend: "atlas-v2" };
  if (!config?.enabled) return { attempted: false, skipped: "atlas_disabled", backend: "atlas-v2" };
  if (!isAtlasIndexMaintenanceEnabled(config)) return { attempted: false, skipped: "phase_not_enabled", backend: "atlas-v2" };
  const workItemId = Number(opts?.workItemId ?? opts?.wiId);
  if (!Number.isFinite(workItemId) || workItemId <= 0) {
    return { attempted: false, skipped: "missing_work_item_id", backend: "atlas-v2" };
  }

  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  const targetBranch = String(opts?.targetBranch || await resolveAtlasBaselineBranchAsync(storage.repoRoot) || "main").trim() || "main";
  storage.mainViewDbPath = branchViewPath(storage.repoRoot, targetBranch);
  const sourceBranch = String(opts?.sourceBranch || ledgerBranchForWi(workItemId)).trim();
  ensureParentDir(storage.ledgerDbPath);

  let ledger = null;
  try {
    ledger = await Ledger.open({ dbPath: storage.ledgerDbPath });
    const source = ledger.getBranch(sourceBranch);
    if (!source) {
      return {
        attempted: false,
        skipped: "source_branch_missing",
        backend: "atlas-v2",
        ledgerDbPath: storage.ledgerDbPath,
        viewDbPath: storage.mainViewDbPath,
        branch: targetBranch,
        sourceBranch,
        workItemId,
      };
    }
    if (!ledger.getBranch(targetBranch)) {
      await ledger.ensureRootBranch(targetBranch, { label: "atlas.mergeWarm.ensureTargetBranch" });
    }
    const warmer = new ParseEngine({
      ledger,
      repoRoot: storage.repoRoot,
      defaultBranch: targetBranch,
      config,
      onProgress: typeof opts?.onProgress === "function" ? opts.onProgress : null,
      deferEmbeddings: opts?.deferEmbeddings === true,
      signal: opts?.signal || null,
    });
    const result = await warmer.handleWarmJob({
      purpose: "main-merge",
      work_item_id: workItemId,
      branch: sourceBranch,
      onto_branch: targetBranch,
      out_view_path: storage.mainViewDbPath,
      trigger_event: opts?.triggerEvent || "merge_wrapup",
    });
    if (opts?.deferEmbeddings === true && opts?.flushDeferredEmbeddings !== false) {
      await warmer.flushDeferredEmbeddings();
    }
    return {
      attempted: true,
      ok: true,
      backend: "atlas-v2",
      result,
      ledgerDbPath: storage.ledgerDbPath,
      viewDbPath: storage.mainViewDbPath,
      graphDbPath: storage.ledgerDbPath,
      repoId: storage.repo.repoId || null,
      branch: targetBranch,
      sourceBranch,
      workItemId,
    };
  } catch (err) {
    logAtlasError(`[atlas] warmAtlasMergedToMainNow (repoRoot=${storage.repoRoot}, wi=${workItemId}):`, err);
    const aborted = isAbortLikeAtlasError(err);
    if (isVerboseAtlasErrors()) throw err;
    return {
      attempted: true,
      ok: false,
      aborted,
      backend: "atlas-v2",
      error: aborted ? "aborted" : formatAtlasError(err),
      ledgerDbPath: storage.ledgerDbPath,
      viewDbPath: storage.mainViewDbPath,
      graphDbPath: storage.ledgerDbPath,
      repoId: storage.repo.repoId || null,
      branch: targetBranch,
      sourceBranch,
      workItemId,
    };
  } finally {
    try { ledger?.close?.(); } catch { /* ignore */ }
  }
}


export function reconcileAtlasDriftIfIdle(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  if (config.driftCheckEnabled !== true) return { skipped: "drift_check_disabled", backend: "atlas-v2" };
  if (!config.enabled || !shouldUseAtlasV2({ config }) || !isAtlasIndexMaintenanceEnabled(config)) {
    return { skipped: "atlas_disabled", backend: "atlas-v2" };
  }
  if (shouldAutoRestageScip(config)) {
    return { skipped: "async_required_for_scip_restage", backend: "atlas-v2" };
  }
  return { skipped: "atlas_v2_views_rebuildable", backend: "atlas-v2" };
}

export async function reconcileAtlasDriftIfIdleAsync(opts = {}) {
  const config = opts?.config || getAtlasIntegrationConfig();
  if (config.driftCheckEnabled !== true) return { skipped: "drift_check_disabled", backend: "atlas-v2" };
  // Match the sibling warm entry points: drift restage is index maintenance,
  // so a disabled / non-v2 / maintenance-off ATLAS must not run SCIP staging.
  if (!config.enabled || !shouldUseAtlasV2({ config }) || !isAtlasIndexMaintenanceEnabled(config)) {
    return { skipped: "atlas_disabled", backend: "atlas-v2" };
  }
  const idle = typeof opts?.isWorkerIdle === "function" ? !!opts.isWorkerIdle() : true;
  if (!idle) return { skipped: "workers_busy", backend: "atlas-v2" };
  const storage = repoStorageFor({ cwd: opts?.cwd, config });
  if (shouldAutoRestageScip(config)) {
    // Run the restage in the BACKGROUND and report completion via onStatus.
    // The caller is the scheduler run loop: awaiting ensureScipStaged here
    // wedged all dispatch/maintenance behind SCIP staging (up to the cold
    // index timeout per language). Returning immediately re-arms the
    // scheduler's drift-reindex in-flight tracking + failsafe instead.
    const onStatus = typeof opts?.onStatus === "function" ? opts.onStatus : null;
    const repoId = storage.repo?.repoId || null;
    ensureScipStaged({
      repoRoot: storage.repoRoot,
      config,
      onProgress: opts?.onProgress,
    }).then(
      (staged) => {
        try { onStatus?.({ ok: true, repoId, staged }); } catch { /* observational */ }
      },
      (err) => {
        try { onStatus?.({ ok: false, repoId, error: err?.message || String(err) }); } catch { /* observational */ }
      },
    );
    return { attempted: true, background: true, backend: "atlas-v2" };
  }
  return { skipped: "atlas_v2_views_rebuildable", backend: "atlas-v2" };
}

export function ensureAtlasCommitReindexHook({
  cwd = null,
  config = getAtlasIntegrationConfig(),
  execImpl = null,
} = {}) {
  const repoCwd = path.resolve(cwd || process.cwd());
  const hooksDir = resolveAtlasGitHooksDir(repoCwd, execImpl);
  if (!hooksDir) {
    return {
      attempted: false,
      skipped: "not_git_repo",
      ok: true,
      backend: "atlas-v2",
      hookPath: null,
      changed: false,
    };
  }

  const hookPath = path.join(hooksDir, "post-commit");
  const shouldInstall = !!(
    config?.reindexOnCommit === true
    && config?.enabled
    && shouldUseAtlasV2({ config })
    && isAtlasIndexMaintenanceEnabled(config)
  );

  try {
    fs.mkdirSync(hooksDir, { recursive: true });
    const existing = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, "utf8") : "";
    const strippedWithoutAtlas = stripManagedHookBlock(existing, ATLAS_POST_COMMIT_HOOK_BEGIN, ATLAS_POST_COMMIT_HOOK_END);
    const withoutLegacySdl = stripManagedHookBlock(
      strippedWithoutAtlas,
      LEGACY_SDL_POST_COMMIT_HOOK_BEGIN,
      LEGACY_SDL_POST_COMMIT_HOOK_END,
    );
    const stripped = withoutLegacySdl;
    const legacySdlRemoved = withoutLegacySdl !== strippedWithoutAtlas;

    let next = stripped.trim() ? `${stripped.trimEnd()}\n\n` : "";
    if (shouldInstall) {
      next = `${next || "#!/bin/sh\n\n"}${buildAtlasPostCommitHookBlock(repoCwd)}\n`;
    }

    if (!next.trim()) {
      const changed = existing.trim() !== "";
      if (changed) {
        try { fs.rmSync(hookPath, { force: true }); } catch { /* ignore */ }
      }
      return {
        attempted: true,
        ok: true,
        backend: "atlas-v2",
        hookPath,
        changed,
        installed: false,
        removed: changed,
        legacySdlRemoved,
        skipped: shouldInstall ? undefined : "commit_hook_disabled",
      };
    }

    const normalizedNext = next.startsWith("#!") ? next : `#!/bin/sh\n\n${next}`;
    const changed = normalizedNext !== existing;
    if (changed) {
      const tmpPath = `${hookPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, normalizedNext, "utf8");
      try { fs.chmodSync(tmpPath, 0o755); } catch { /* ignore */ }
      fs.renameSync(tmpPath, hookPath);
    } else {
      try { fs.chmodSync(hookPath, 0o755); } catch { /* ignore */ }
    }
    return {
      attempted: true,
      ok: true,
      backend: "atlas-v2",
      hookPath,
      changed,
      installed: shouldInstall,
      removed: false,
      legacySdlRemoved,
      skipped: shouldInstall ? undefined : "commit_hook_disabled",
    };
  } catch (err) {
    return {
      attempted: true,
      ok: false,
      backend: "atlas-v2",
      hookPath,
      changed: false,
      installed: false,
      removed: false,
      error: String(err?.message || err || "unknown"),
    };
  }
}

function filteredRouteTools(route = {}) {
  return cloneArray(route.tools).filter(isExternallyRoutedAtlasTool);
}

export function buildDisabledAtlasAttachment({
  role = "unknown",
  providerName = "claude",
  reason = "disabled",
} = {}) {
  return {
    provider: normalizeProvider(providerName),
    transport: "none",
    supported: false,
    configured: false,
    role: normalizeRole(role),
    phase: null,
    shouldAdvertise: false,
    fallback: null,
    rationale: `ATLAS disabled: ${reason}`,
    repo: null,
    server: null,
    active: false,
    method: "disabled",
    split: null,
    required: false,
    failClosed: false,
    requiredFailureReason: null,
    tools: [],
    internalTools: [],
    codeWindowPolicy: null,
    backend: "atlas-v2",
  };
}

export function buildAtlasCapability(role, {
  cwd = null,
  config = getAtlasIntegrationConfig(),
} = {}) {
  if (!config?.enabled) {
    return {
      ...buildDisabledAtlasAttachment({ role, reason: "atlas_disabled" }),
      ready: false,
    };
  }
  const route = getAtlasRouteForRole(role, { config });
  const storage = repoStorageFor({ cwd, config });
  return {
    ...route,
    tools: filteredRouteTools(route),
    fallback: resolveFallbackMode(config),
    repo: storage.repo,
    server: null,
    ready: true,
    active: !!route.shouldAdvertise,
    backend: "atlas-v2",
    internalTools: cloneArray(route.internalTools || route.tools),
    unavailableReason: route.shouldAdvertise ? null : "atlas_route_inactive",
    ledgerDbPath: storage.ledgerDbPath,
    viewDbPath: storage.mainViewDbPath,
    view: openMountedView(storage.mainViewDbPath),
  };
}

function resolveV2SplitAssignment({
  config,
  route,
  support,
  provider,
  storage,
  assignmentUnit,
  workItemId,
}) {
  if (config?.abEnabled !== true) return null;
  if (!support?.supported || !route?.shouldAdvertise) return null;
  const normalizedAssignment = resolveAtlasAssignmentUnit({ workItemId, fallback: assignmentUnit });
  const hasWorkItemAssignment = String(normalizedAssignment || "").startsWith("wi:");
  const adaptiveTarget = loadAdaptiveSplitTarget({
    role: hasWorkItemAssignment ? "*" : (route.role || "*"),
    provider: hasWorkItemAssignment ? "*" : (provider || "*"),
  });
  return resolveSplitAssignment({
    role: route.role,
    provider,
    repo: storage.repo,
    adaptiveTarget,
    assignmentUnit: normalizedAssignment,
  });
}

export function resolveAtlasExecutionAttachment(args = {}) {
  const {
    role,
    providerName = "claude",
    cwd = null,
    assignmentUnit = null,
    workItemId = null,
    disableAtlas = false,
    disabledReason = "disabled",
    config = getAtlasIntegrationConfig(),
  } = args;
  if (disableAtlas) return buildDisabledAtlasAttachment({ role, providerName, reason: disabledReason });
  if (!config?.enabled || !isAuthoritativeAtlasV2Mode(config?.atlasV2Mode)) {
    return buildDisabledAtlasAttachment({ role, providerName, reason: "atlas_disabled" });
  }

  const provider = normalizeProvider(providerName);
  const support = getAtlasProviderSupport(provider, { config });
  const route = getAtlasRouteForRole(role, { config });
  const storage = repoStorageFor({ cwd, config });
  const required = (config.normalizedMode || config.mode) === "required";
  const baseActive = !!(support.supported && route.shouldAdvertise);
  const split = resolveV2SplitAssignment({
    config,
    route,
    support,
    provider,
    storage,
    assignmentUnit,
    workItemId,
  });
  const active = split ? !!(baseActive && split.treatment) : baseActive;
  // Local generation intentionally has no ATLAS tool transport. Required mode
  // still fails closed for providers that are expected to support ATLAS, but a
  // local role degrades to the ordinary deterministic handoff instead of
  // making the whole workflow impossible. This is an explicit provider policy,
  // not the general required-mode fallback behavior.
  const providerFallback = !!(
    required
    && route.shouldAdvertise
    && !active
    && provider === "posse-local"
    && !support.supported
  );
  const method = providerFallback
    ? "standard-non-atlas"
    : split ? split.method : "atlas-v2";
  const unavailableReason = active
    ? null
    : providerFallback
      ? "provider_non_atlas_fallback"
      : (split && baseActive ? "atlas_split_control" : "atlas_route_inactive");
  const failClosed = !!(required && route.shouldAdvertise && !active && !providerFallback);
  const codeWindowPolicy = active ? codeWindowPolicyForStorage(storage, config) : null;
  return {
    provider,
    transport: support.transport,
    supported: support.supported,
    configured: !!config.enabled,
    role: route.role,
    phase: route.phase,
    shouldAdvertise: route.shouldAdvertise,
    fallback: resolveFallbackMode(config),
    rationale: route.rationale,
    repo: storage.repo,
    server: null,
    active,
    method,
    split,
    required,
    providerFallback,
    failClosed,
    requiredFailureReason: failClosed ? unavailableReason : null,
    tools: active ? filteredRouteTools(route) : [],
    internalTools: active ? cloneArray(route.internalTools || route.tools) : [],
    codeWindowPolicy,
    backend: "atlas-v2",
    unavailableReason,
    ledgerDbPath: storage.ledgerDbPath,
    viewDbPath: storage.mainViewDbPath,
  };
}

/**
 * @param {any} [args]
 */
export function logAtlasAttachment({
  attachment,
  jobId = null,
  workItemId = null,
  providerName = null,
  role = null,
} = {}) {
  if (!attachment) return;
  if (!attachment.shouldAdvertise && !attachment.failClosed) return;
  const data = {
    jobId,
    wiId: workItemId,
    provider: providerName || attachment.provider || null,
    role: role || attachment.role || null,
    method: attachment.method || null,
    active: !!attachment.active,
    transport: attachment.transport || null,
    tools: Array.isArray(attachment.tools) ? attachment.tools.length : 0,
    backend: attachment.backend || "atlas-v2",
  };
  if (attachment.requiredFailureReason) data.failReason = attachment.requiredFailureReason;
  if (attachment.split) {
    data.splitTreatment = !!attachment.split.treatment;
    if (attachment.split.assignment != null) data.splitAssignment = attachment.split.assignment;
  }
  const level = attachment.failClosed ? "warn" : "info";
  log[level]("atlas", attachment.failClosed ? "Attachment blocked (required mode)" : "Attachment resolved", data);
}

export function buildAtlasMcpServerConfig(role, opts = {}) {
  void role;
  return buildAtlasServerSpec(opts);
}

export function buildAtlasIntegrationPlan({ config = getAtlasIntegrationConfig() } = {}) {
  return ATLAS_ROLE_ORDER.map((role) => {
    const route = getAtlasRouteForRole(role, { config });
    return {
      role,
      phase: route.phase,
      tools: filteredRouteTools(route),
      internalTools: cloneArray(route.internalTools || route.tools),
      shouldAdvertise: route.shouldAdvertise,
      active: !!route.shouldAdvertise,
      liveFunnel: config.liveFunnel,
      mode: config.mode,
      backend: "atlas-v2",
      unavailableReason: route.shouldAdvertise ? null : "atlas_route_inactive",
    };
  });
}

export function shouldUseAtlasInLiveFunnel(role, { config = getAtlasIntegrationConfig() } = {}) {
  return !!getAtlasRouteForRole(role, { config })?.shouldAdvertise;
}

export function summarizeAtlasIntegrationPlan({ config = getAtlasIntegrationConfig() } = {}) {
  return buildAtlasIntegrationPlan({ config }).map((entry) => ({
    role: entry.role,
    phase: entry.phase,
    active: entry.active,
    shouldAdvertise: entry.shouldAdvertise,
    tools: entry.tools.length,
    backend: "atlas-v2",
    unavailableReason: entry.unavailableReason,
  }));
}

export default {
  buildAtlasCapability,
  buildAtlasIntegrationPlan,
  buildAtlasMcpServerConfig,
  buildAtlasProcessEnv,
  buildAtlasServerSpec,
  disposeWorkItemAtlasGraph,
  ensureAtlasRepoIndexedOnBoot,
  getAtlasIntegrationConfig,
  getAtlasProviderSupport,
  probeAtlasGraphReadiness,
  reconcileAtlasDriftIfIdle,
  reconcileAtlasDriftIfIdleAsync,
  reindexAtlasAfterCommit,
  resolveAtlasExecutionAttachment,
  resolveAtlasRepoTarget,
  seedWorkItemAtlasGraphFromPrimary,
  shouldUseAtlasInLiveFunnel,
  summarizeAtlasIntegrationPlan,
  warmAtlasMergedToMainNow,
};
