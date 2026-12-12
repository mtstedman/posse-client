// @ts-check
//
// System-owned Atlas Parse mutation surface. Agent-facing ATLAS tools should
// call retrieval/status handlers only; boot, write, handoff, merge, and admin
// code can import this module directly.

import process from "process";
import path from "path";
import { Ledger } from "../../atlas/classes/v2/Ledger.js";
import { ParseEngine } from "../../atlas/classes/v2/ParseEngine.js";
import { ViewBuilder } from "../../atlas/classes/v2/ViewBuilder.js";
import { sharedParserAdapter } from "../../atlas/classes/v2/ParserAdapter.js";
import { ledgerDbPath, mainViewPath, warmedViewPath } from "../../atlas/functions/v2/runtime-paths.js";
import { ensureLedgerBranchForWrite } from "../../atlas/functions/v2/ledger-branch-bootstrap.js";
import { ingestScipFile } from "../../atlas/functions/v2/scip/ingester.js";
import { createAtlasPortableSnapshot } from "../../atlas/functions/v2/portable-snapshot.js";
import { resolveTargetBranchAsync } from "../../git/functions/target-branch.js";
import { embeddingStoreGatePath, runIfEmbeddingStoreFree } from "../../atlas/functions/v2/embeddings/store-gate.js";
import { ATLAS_EMBEDDING_STORE_BUSY_REASON } from "../../../catalog/atlas.js";

/**
 * @typedef {Object} AtlasSystemBase
 * @property {string} reason
 * @property {string} [repoRoot]
 * @property {string} [branch]
 * @property {unknown} [ledger]
 * @property {Record<string, unknown>} [config]
 * @property {(event: Record<string, unknown>) => void} [onProgress]
 * @property {AbortSignal | null} [signal]
 */

function resolveRepoRoot(repoRoot) {
  return path.resolve(String(repoRoot || process.cwd()));
}

async function defaultBranchFor(repoRoot, branch) {
  const explicit = String(branch || "").trim();
  if (explicit) return explicit;
  try {
    return await resolveTargetBranchAsync(repoRoot);
  } catch {
    return "main";
  }
}

/**
 * Run a refresh/parse warm, which may write the repository's vectors. These
 * are agent-facing (index.refresh): they never wait for another pass's
 * embedding store, and skip their vector writes while it is busy.
 *
 * @param {ParseEngine} engine
 * @param {string} repoRoot
 * @param {Record<string, any>} job
 * @param {string} label
 */
function warmWithEmbeddingStoreIfFree(engine, repoRoot, job, label) {
  return runIfEmbeddingStoreFree(
    embeddingStoreGatePath(repoRoot),
    ({ storeHeld }) => engine.handleWarmJob(/** @type {any} */ (storeHeld
      ? job
      : { ...job, skip_embedding_writes: ATLAS_EMBEDDING_STORE_BUSY_REASON })),
    { label },
  );
}

/**
 * @param {AtlasSystemBase} opts
 * @returns {Promise<{ repoRoot: string, branch: string, ledger: Ledger, engine: ParseEngine, closeLedger: () => Promise<void> }>}
 */
async function openEngine(opts) {
  const repoRoot = resolveRepoRoot(opts.repoRoot);
  const branch = await defaultBranchFor(repoRoot, opts.branch);
  const ownsLedger = !opts.ledger;
  const ledger = /** @type {Ledger} */ (opts.ledger || await Ledger.open({ dbPath: ledgerDbPath(repoRoot) }));
  if (!ledger.getBranch(branch)) {
    // An explicit non-baseline branch (a WI partition reached first by an
    // edit refresh) forks from the baseline; only the baseline is a root.
    await ensureLedgerBranchForWrite(ledger, branch, {
      baselineBranch: await defaultBranchFor(repoRoot, null),
      label: "system.atlas.openEngine",
    });
  }
  const engine = new ParseEngine({
    ledger,
    viewBuilder: new ViewBuilder(),
    parserAdapter: sharedParserAdapter,
    repoRoot,
    defaultBranch: branch,
    config: opts.config || {},
    onProgress: opts.onProgress,
  });
  return {
    repoRoot,
    branch,
    ledger,
    engine,
    closeLedger: async () => {
      if (ownsLedger) await ledger.closeNative();
    },
  };
}

/**
 * Refresh Atlas parse storage and the query view for a repo.
 *
 * @param {AtlasSystemBase & {
 *   mode?: "smart" | "incremental" | "full",
 *   paths?: string[],
 *   wait?: boolean,
 * }} opts
 */
export async function refresh(opts) {
  const paths = Array.isArray(opts?.paths) ? opts.paths.map((p) => String(p)) : [];
  const requestedMode = opts?.mode || "smart";
  const mode = requestedMode === "incremental" || (requestedMode === "smart" && paths.length > 0)
    ? "incremental"
    : "full";
  const { repoRoot, branch, ledger, engine, closeLedger } = await openEngine(opts);
  try {
    const warmResult = await warmWithEmbeddingStoreIfFree(engine, repoRoot, {
      purpose: mode === "incremental" ? "main-incremental" : "main-full",
      branch,
      paths,
      trigger_event: `system.atlas.refresh:${opts.reason || "unspecified"}`,
      out_view_path: mainViewPath(repoRoot),
    }, "system.atlas.refresh");
    return {
      ok: true,
      operation: "refresh",
      reason: String(opts.reason || "unspecified"),
      repoRoot,
      branch,
      mode,
      paths,
      wait: opts.wait !== false,
      detached: false,
      versionId: `${branch}@${ledger.headSeq(branch)}`,
      viewPath: warmResult.view_written || mainViewPath(repoRoot),
      warmResult,
    };
  } finally {
    await closeLedger();
  }
}

/**
 * Parse a handoff or scoped branch. WI parses produce the warmed WI view.
 *
 * @param {AtlasSystemBase & {
 *   scope?: { paths?: string[] } | string[] | null,
 *   workItemId?: number | string | null,
 *   waitFor?: "indexed" | "enriched" | "semantic_current",
 * }} opts
 */
export async function parse(opts) {
  const scopePaths = Array.isArray(opts?.scope)
    ? opts.scope
    : Array.isArray(opts?.scope?.paths)
      ? opts.scope.paths
      : [];
  const paths = scopePaths.map((p) => String(p));
  const { repoRoot, branch, ledger, engine, closeLedger } = await openEngine(opts);
  try {
    const workItemId = opts.workItemId == null ? null : Number(opts.workItemId);
    const purpose = workItemId != null && Number.isFinite(workItemId)
      ? "wi"
      : (paths.length > 0 ? "main-incremental" : "main-full");
    const warmResult = await warmWithEmbeddingStoreIfFree(engine, repoRoot, {
      purpose,
      branch,
      paths,
      work_item_id: workItemId,
      trigger_event: `system.atlas.parse:${opts.reason || "unspecified"}`,
      ...(workItemId != null && Number.isFinite(workItemId)
        ? { out_view_path: warmedViewPath(repoRoot, workItemId) }
        : { out_view_path: mainViewPath(repoRoot) }),
    }, "system.atlas.parse");
    return {
      ok: true,
      operation: "parse",
      reason: String(opts.reason || "unspecified"),
      repoRoot,
      branch,
      paths,
      waitFor: opts.waitFor || "indexed",
      versionId: `${branch}@${ledger.headSeq(branch)}`,
      viewPath: warmResult.view_written || null,
      warmResult,
    };
  } finally {
    await closeLedger();
  }
}

/**
 * @param {AtlasSystemBase & { lang?: string, wait?: boolean, force?: boolean }} opts
 */
export async function stageScip(opts) {
  const { repoRoot, branch, ledger, engine, closeLedger } = await openEngine(opts);
  try {
    const warmResult = await engine.handleWarmJob({
      purpose: "scip-restage",
      branch,
      language: opts.lang,
      force: opts.force === true,
      trigger_event: `system.atlas.stageScip:${opts.reason || "unspecified"}`,
    });
    return {
      ok: true,
      operation: "stageScip",
      reason: String(opts.reason || "unspecified"),
      repoRoot,
      branch,
      lang: opts.lang || null,
      wait: opts.wait !== false,
      detached: false,
      versionId: `${branch}@${ledger.headSeq(branch)}`,
      warmResult,
    };
  } finally {
    await closeLedger();
  }
}

/**
 * @param {AtlasSystemBase & { stagedPath?: string, lang?: string }} opts
 */
export async function ingestScip(opts) {
  const repoRoot = resolveRepoRoot(opts.repoRoot);
  const stagedPath = opts.stagedPath
    ? path.resolve(repoRoot, String(opts.stagedPath))
    : "";
  if (!stagedPath) throw new TypeError("system.atlas.ingestScip: stagedPath is required");
  const { branch, ledger, closeLedger } = await openEngine({ ...opts, repoRoot });
  try {
    const result = await ingestScipFile({
      ledger,
      scipPath: stagedPath,
      repoRoot,
      branch,
      onEvent: opts.onProgress,
    });
    return {
      ok: true,
      operation: "ingestScip",
      reason: String(opts.reason || "unspecified"),
      repoRoot,
      branch,
      lang: opts.lang || null,
      stagedPath,
      versionId: `${branch}@${ledger.headSeq(branch)}`,
      result,
    };
  } finally {
    await closeLedger();
  }
}

/**
 * @param {AtlasSystemBase & { workItemId?: number | string, ontoBranch?: string }} opts
 */
export async function merge(opts) {
  const { repoRoot, branch, ledger, engine, closeLedger } = await openEngine(opts);
  try {
    const ontoBranch = opts.ontoBranch || await defaultBranchFor(repoRoot, null);
    const warmResult = await warmWithEmbeddingStoreIfFree(engine, repoRoot, {
      purpose: "main-merge",
      branch,
      work_item_id: opts.workItemId == null ? null : Number(opts.workItemId),
      onto_branch: ontoBranch,
      trigger_event: `system.atlas.merge:${opts.reason || "unspecified"}`,
      out_view_path: mainViewPath(repoRoot),
    }, "system.atlas.merge");
    return {
      ok: true,
      operation: "merge",
      reason: String(opts.reason || "unspecified"),
      repoRoot,
      branch,
      versionId: `${branch}@${ledger.headSeq(branch)}`,
      warmResult,
    };
  } finally {
    await closeLedger();
  }
}

/**
 * ONNX indexing is wired in later phases; expose the system contract now so
 * callers can depend on the ownership boundary without gaining an agent tool.
 *
 * @param {AtlasSystemBase & { mode?: string, symbols?: string[], wait?: boolean }} opts
 */
export async function onnxRefresh(opts) {
  const repoRoot = resolveRepoRoot(opts.repoRoot);
  return {
    ok: true,
    operation: "onnxRefresh",
    reason: String(opts.reason || "unspecified"),
    repoRoot,
    branch: await defaultBranchFor(repoRoot, opts.branch),
    mode: opts.mode || "changed",
    symbols: Array.isArray(opts.symbols) ? opts.symbols : [],
    wait: opts.wait === true,
    queued: true,
    status: "background_pending",
  };
}

/**
 * Materialize a portable pre-warm snapshot. Archive builders must use these
 * standalone files instead of copying live WAL-mode database pathnames.
 *
 * @param {AtlasSystemBase & { destinationRoot: string, lockWaitMs?: number }} opts
 */
export async function snapshot(opts) {
  const repoRoot = resolveRepoRoot(opts.repoRoot);
  const destinationRoot = path.resolve(String(opts.destinationRoot || ""));
  if (!opts.destinationRoot) throw new TypeError("system.atlas.snapshot: destinationRoot is required");
  const branch = await defaultBranchFor(repoRoot, opts.branch);
  const result = await createAtlasPortableSnapshot({
    repoRoot,
    targetBranch: branch,
    ledgerPath: ledgerDbPath(repoRoot),
    viewPath: mainViewPath(repoRoot),
    destinationLedgerPath: ledgerDbPath(destinationRoot),
    destinationViewPath: mainViewPath(destinationRoot),
    destinationRepoRoot: destinationRoot,
    signal: opts.signal,
    lockWaitMs: opts.lockWaitMs,
  });
  return {
    ...result,
    operation: "snapshot",
    reason: String(opts.reason || "unspecified"),
    repoRoot,
    destinationRoot,
    branch,
  };
}

/**
 * @param {AtlasSystemBase & { target?: string, workItemId?: number | string }} opts
 */
export async function rebuild(opts) {
  return refresh({
    ...opts,
    mode: "full",
    reason: opts.reason || `rebuild:${opts.target || "atlas"}`,
    wait: true,
  });
}

/**
 * @param {AtlasSystemBase & { target?: string }} opts
 */
export async function purge(opts) {
  throw new Error(`system.atlas.purge is not implemented for target '${opts.target || "unknown"}'`);
}
