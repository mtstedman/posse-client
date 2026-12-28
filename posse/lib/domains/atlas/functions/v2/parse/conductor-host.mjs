// @ts-check
//
// Atlas-Conductor daemon host (thread side). Owns the write side of the intake
// DBs — Ledger (atlas + scip intake) and View (merged) — for the lifetime of
// the worker, and serializes all durable mutation through a job-keyed write
// queue (the existing dbWriteSemaphore, relocated intact). SCIP staging fans
// out in parallel (scipStageSemaphore); the merge "zip" runs on the serial
// write queue when a language's inputs are ready.
//
// SQLite handles are thread-bound, so the conductor MUST open the DBs itself
// here rather than receive them. Reads stay concurrent elsewhere via separate
// WAL read-only connections — the conductor owns only the writers.
//
// Steady state is incremental: merge is scoped by `contentHashes`. A full
// (unscoped) merge is the cold-boot case.

import { workerData } from "node:worker_threads";
import { runDaemonThread } from "../../../../../shared/tools/classes/daemon/thread-host.js";
import { installNativeThreadBridge } from "../../../../../shared/tools/classes/daemon/native-thread-bridge.js";
import { nativeBinaries } from "../../../../../shared/tools/classes/BinaryManager.js";
import { HeartbeatAuthManager } from "../../../../../shared/native/classes/HeartbeatAuthManager.js";
import { conductorGitRoutes } from "./conductor-git-routes.js";
import { createDbWriteSemaphore, createScipStageSemaphore } from "./semaphore.js";
import { SCIP_INDEXER_COUNT } from "../scip/indexers.js";
import {
  closeAtlasUsageTelemetry,
  getAtlasUsageTelemetryStats,
  installAtlasUsageTelemetryPort,
} from "../../../classes/v2/UsageTelemetry.js";

if (workerData?.nativeAuth?.envelope && typeof workerData.nativeAuth.envelope === "object") {
  nativeBinaries.setNativeAuthManager(HeartbeatAuthManager.fromCapability(workerData.nativeAuth, { trustedPolicy: workerData.nativeTrustedPolicy }));
}
installNativeThreadBridge(workerData?.nativeBridgePort);
installAtlasUsageTelemetryPort(workerData?.usageTelemetryPort);

// One handle entry per (ledger, view) target, reused across requests. The
// ledger and view connections are opened lazily and independently: the `warm`
// op needs only the ledger (ParseEngine owns its own View writer internally and
// rewrites the view file itself), so opening a second readwrite View handle on
// that same file here would be a needless double-open on the file warm is about
// to recreate. `merge` is the only op that uses the conductor-owned View.
/** @type {Map<string, { ledgerPath: string, dbPath: string, ledger: any, view: any }>} */
const handles = new Map();
const dbWrite = createDbWriteSemaphore();
// Embedding ANN writes run OUTSIDE dbWrite.run() (the encode is read-only w.r.t.
// the ledger/view writers, so it's flushed after the write-queue slot releases),
// and this host services warm requests concurrently — so two warms for the same
// repo could otherwise save/rename index.usearch at once. Serialize embedding
// flushes per repo so there is a single in-host ANN writer.
const embeddingWriteChains = new Map();
const pendingEmbeddingFlushes = new Map();
let embeddingFlushSeq = 0;
function runEmbeddingWriteExclusive(key, fn) {
  const k = String(key || "");
  const prev = embeddingWriteChains.get(k) || Promise.resolve();
  const run = prev.then(() => {}, () => {}).then(fn);
  const tail = run.then(() => {}, () => {});
  embeddingWriteChains.set(k, tail);
  void tail.finally(() => { if (embeddingWriteChains.get(k) === tail) embeddingWriteChains.delete(k); });
  return run;
}
// Generation fans out: one slot per known indexer so concurrent per-language
// stage ops never queue behind the valve. Correctness does not depend on this
// width — the stager's per-(cwd,output) gate serializes same-language runs and
// re-checks freshness inside the gate, so duplicates collapse to skips.
const scipStage = createScipStageSemaphore(SCIP_INDEXER_COUNT);

function getEntry(ledgerPath, dbPath) {
  const key = `${ledgerPath}|${dbPath}`;
  let entry = handles.get(key);
  if (!entry) {
    entry = { ledgerPath, dbPath, ledger: null, view: null };
    handles.set(key, entry);
  }
  return entry;
}

async function getLedger(ledgerPath, dbPath) {
  const entry = getEntry(ledgerPath, dbPath);
  if (!entry.ledger) {
    const { Ledger } = await import("../../../classes/v2/Ledger.js");
    entry.ledger = await Ledger.open({ dbPath: ledgerPath });
  }
  return entry.ledger;
}

async function getView(ledgerPath, dbPath) {
  const entry = getEntry(ledgerPath, dbPath);
  if (!entry.view) {
    const { View } = await import("../../../classes/v2/View.js");
    entry.view = new View({ dbPath, mode: "readwrite" });
  }
  return entry.view;
}

runDaemonThread(async (payload, _message, emitProgress) => {
  if (!payload || typeof payload !== "object") {
    throw new TypeError("conductor request payload must be an object");
  }
  const request = /** @type {Record<string, any>} */ (payload);
  const op = String(request.op || "");
  switch (op) {
    case "info":
      return {
        openTargets: [...handles.keys()],
        dbWriteDepth: dbWrite.active + dbWrite.pending,
        usage: getAtlasUsageTelemetryStats(),
      };

    case "stage": {
      // Parallel SCIP generation, gated by the stage semaphore. A `lang`
      // scopes the run to that language's indexer (aliases like `ts`/`py`
      // normalize; unknown values fall back to all detected languages);
      // without it the run covers every detected language.
      // This standalone operation does not pass through the main-intake source
      // proof, which normally refreshes native Git authorization. The SCIP
      // sanitizer still needs an exact tracked-file manifest; authorize Git in
      // this conductor before staging so it cannot silently fall back to a
      // capped filesystem walk on large repositories. Warm git:mutate too: the
      // fileset hash lists the staged ref with `git ls-tree`, which the native
      // encoder classifies as mutate, and a sync call on a cold route fails.
      await nativeBinaries.binary("git").prewarmNativeAuth(conductorGitRoutes("stage"));
      const { ensureScipStaged } = await import("../scip/stager.js");
      const lang = String(request.lang || "").trim();
      const config = lang
        ? { ...(request.config || {}), scipLanguages: [lang] }
        : request.config;
      return scipStage.run(() => ensureScipStaged({
        repoRoot: request.repoRoot,
        scipDir: request.scipDir,
        mode: request.mode,
        config,
      }));
    }

    case "ingest": {
      // Write one staged .scip file into the Ledger — serialized on the write
      // queue (the gate), reading the staged output, writing ledger.db here.
      const ledger = await getLedger(request.ledgerPath, request.dbPath);
      const { ingestScipFile } = await import("../scip/ingester.js");
      return dbWrite.run(() => ingestScipFile({
        ledger,
        scipPath: request.scipPath,
        repoRoot: request.repoRoot,
        branch: request.branch ?? null,
      }));
    }

    case "warm": {
      // Full parse cycle via the existing ParseEngine: parallel tree-sitter +
      // SCIP generation and ledger-layer ingest (both sources), run in-thread
      // owning the ledger. This subsumes stage+ingest; merge ("zip") still runs
      // as a separate write-queue step. ParseEngine's own scip/tree overlap is
      // the co-promise, internalized.
      const purpose = String(request.job?.purpose || "");
      // Main warms stage SCIP through the same synchronous Git calls as the
      // stage op above; without the grant every merge re-indexed every language.
      const gitRoutes = conductorGitRoutes("warm", purpose);
      if (gitRoutes.length > 0) await nativeBinaries.binary("git").prewarmNativeAuth(gitRoutes);
      const ledger = await getLedger(request.ledgerPath, request.dbPath);
      const { ParseEngine } = await import("../../../classes/v2/ParseEngine.js");
      const { sharedParserAdapter } = await import("../../../classes/v2/ParserAdapter.js");
      let progress = emitProgress;
      const engine = new ParseEngine({
        ledger,
        parserAdapter: sharedParserAdapter,
        repoRoot: request.repoRoot,
        defaultBranch: request.branch ?? "main",
        config: request.config,
        scipMode: request.scipMode,
        scipDir: request.scipDir,
        // Stream ParseEngine's per-stage progress back over the daemon's progress
        // channel so callers (the TUI readiness bars) can render live movement —
        // this is the per-stage progress the strict request/response path dropped.
        onProgress: (event) => progress(event),
        // Embeddings run AFTER the write-queue slot is released (flush below):
        // the encode pass is the longest warm stage and read-only w.r.t. the
        // ledger/view writers, so queued merges/warms must not wait behind it.
        deferEmbeddings: true,
      });
      const targetLocal = purpose === "wi-snapshot"
        || purpose === "wi-catchup"
        || purpose === "wi-prefetch"
        || purpose === "wi-live";
      const result = await dbWrite.runWarm(request, (emit) => {
        progress = emit;
        return engine.handleWarmJob(request.job ?? { paths: request.paths ?? [] });
      }, emitProgress);
      if (!targetLocal && result?.embeddings_deferred === true) {
        const flushKey = `embedding-flush-${++embeddingFlushSeq}`;
        pendingEmbeddingFlushes.set(flushKey, {
          engine,
          result,
          repoRoot: request.repoRoot || request.ledgerPath,
        });
        return { ...result, embedding_flush_key: flushKey };
      }
      return result;
    }

    case "flushEmbeddings": {
      const flushKey = String(request.flushKey || "");
      const pending = pendingEmbeddingFlushes.get(flushKey);
      if (!pending) throw Object.assign(new Error("embedding flush is no longer pending"), { code: "unknown_embedding_flush" });
      pendingEmbeddingFlushes.delete(flushKey);
      await runEmbeddingWriteExclusive(pending.repoRoot, async () => {
        await pending.engine.flushDeferredEmbeddings();
        // Close this host's idle vector handles before answering: a close
        // saves the dirty ANN tail, and the caller holds the main-thread
        // embedding-store gate only until this flush returns.
        const { retirePooledEmbeddingResourcesAndWait } = await import("../embeddings/resources.js");
        await retirePooledEmbeddingResourcesAndWait();
      });
      const { invalidateConductorRetrieveResources } = await import("./retrieve-runner.js");
      await invalidateConductorRetrieveResources();
      return pending.result;
    }

    case "publishGeneration": {
      const targetBranch = String(request.targetBranch || "").trim();
      const gitOid = String(request.gitOid || "").trim().toLowerCase();
      const viewPath = String(request.viewPath || request.dbPath || "").trim();
      if (!targetBranch || !/^[0-9a-f]{40,64}$/u.test(gitOid) || !viewPath) {
        throw new TypeError("publishGeneration requires targetBranch, gitOid, and viewPath");
      }
      const ledger = await getLedger(request.ledgerPath, request.dbPath || viewPath);
      const { View } = await import("../../../classes/v2/View.js");
      return dbWrite.run(() => {
        const view = View.mount({ dbPath: viewPath, mode: "readwrite" });
        try {
          const meta = view.metaLocal();
          if (meta.branch !== targetBranch) {
            throw Object.assign(new Error(`publishGeneration branch mismatch (${meta.branch} != ${targetBranch})`), {
              code: "ATLAS_MAIN_GENERATION_BRANCH_MISMATCH",
            });
          }
          if (ledger.headSeq(targetBranch) !== meta.ledger_seq) {
            throw Object.assign(new Error(`publishGeneration ledger sequence is not current (${meta.ledger_seq} != ${ledger.headSeq(targetBranch)})`), {
              code: "ATLAS_MAIN_GENERATION_LEDGER_STALE",
            });
          }
          const layerToken = typeof ledger.layerScopeToken === "function"
            ? ledger.layerScopeToken(targetBranch, meta.ledger_seq)
            : { revision: ledger.layerRevision(), row_count: meta.layer_row_count || 0 };
          if (layerToken.revision !== meta.layer_revision
            || (meta.layer_row_count != null && layerToken.row_count !== meta.layer_row_count)) {
            throw Object.assign(new Error(`publishGeneration layer revision is not current (${meta.layer_revision}/${meta.layer_row_count ?? "legacy"} != ${layerToken.revision}/${layerToken.row_count})`), {
              code: "ATLAS_MAIN_GENERATION_LAYER_STALE",
            });
          }
          return view.publishGeneration({
            target_branch: targetBranch,
            git_oid: gitOid,
            atlas_ledger_seq: meta.ledger_seq,
            atlas_layer_revision: meta.layer_revision,
            atlas_layer_row_count: meta.layer_row_count,
            view_fingerprint: meta.view_fingerprint,
          });
        } finally {
          view.close();
        }
      });
    }

    case "retrieve": {
      // LEGACY: production reads route to the reader lane (reader-host.mjs)
      // so they never queue behind this thread's long sync sections. Kept for
      // back-compat with direct host callers; same request-scoped handles,
      // deliberately NOT on the write queue.
      const { runConductorRetrieve } = await import("./retrieve-runner.js");
      if (!request.call || typeof request.call !== "object" || Array.isArray(request.call)) {
        throw new TypeError("conductor retrieve requires an object call payload");
      }
      const versionId = String(request.versionId || "").trim();
      if (!versionId) throw new TypeError("conductor retrieve requires versionId");
      return runConductorRetrieve({
        call: request.call,
        versionId,
        viewPath: request.viewPath,
        ledgerPath: request.ledgerPath,
        readRoot: request.readRoot,
        repoId: request.repoId,
        semantic: request.semantic === true,
        taskText: request.taskText,
        taskType: request.taskType,
        config: request.config,
      });
    }

    case "debug.block": {
      // Test-only: occupy this thread's event loop with a synchronous
      // busy-wait, standing in for a warm's long sync sections (the 19–26s
      // SCIP ingest transaction, view merge). The reader-lane starvation
      // regression test proves retrieves complete while this runs. Throws
      // outside `node --test`.
      const { assertTestContext } = await import("../../../../runtime/functions/test-context.js");
      assertTestContext("conductor debug.block");
      const ms = Math.min(30_000, Math.max(0, Number(request.ms) || 0));
      const start = Date.now();
      while (Date.now() - start < ms) { /* sync busy-wait */ }
      return { blockedMs: Date.now() - start };
    }

    case "merge": {
      // The "zip" — serialized on the write queue, scoped by contentHashes
      // (null = full/boot). Reads Ledger, writes View, in this thread.
      const ledger = await getLedger(request.ledgerPath, request.dbPath);
      const view = await getView(request.ledgerPath, request.dbPath);
      try {
        return await dbWrite.run(() => view.mergeLanguageLayers({
          ledger,
          lang: request.lang,
          contentHashes: request.contentHashes ?? null,
        }));
      } finally {
        const { invalidateConductorRetrieveResources } = await import("./retrieve-runner.js");
        await invalidateConductorRetrieveResources();
      }
    }

    case "close": {
      try { await closeAtlasUsageTelemetry(); } catch { /* best effort */ }
      try {
        const { disposeConductorRetrieveResources } = await import("./retrieve-runner.js");
        await disposeConductorRetrieveResources();
      } catch { /* best effort */ }
      for (const { ledger, view } of handles.values()) {
        try {
          if (typeof ledger?.closeNative === "function") await ledger.closeNative();
          else ledger?.close?.();
        } catch { /* best effort */ }
        try {
          if (typeof view?.closeNative === "function") await view.closeNative();
          else view?.close?.();
        } catch { /* best effort */ }
      }
      handles.clear();
      // This thread's module graph owns the native daemon hosts it spawned;
      // dispose them before the parent terminates the thread.
      try {
        await nativeBinaries.disposeAll();
      } catch { /* best effort */ }
      return { closed: true };
    }

    default:
      throw new Error(`unknown conductor op: ${op || "(none)"}`);
  }
});
