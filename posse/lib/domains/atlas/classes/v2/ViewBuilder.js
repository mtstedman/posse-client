// @ts-check
//
// ATLAS v2 ViewBuilder — produces and updates view files from the ledger.
// Implements the `ViewBuilder` contract.
//
// Three public operations:
//   * buildFrom         — assemble a fresh view from ledger at (branch, atSeq).
//   * incrementalApply  — apply new ledger entries to a live view.
//   * cloneView         — filesystem copy for the fork-from-main fast path.
//
// Internally the builder works in three passes when materializing
// symbols + edges:
//   1. Insert symbols with parent_global_id=NULL, tracking
//      (repo_rel_path, local_id) -> global_id.
//   2. UPDATE parent_global_id for symbols with parent_local_id.
//   3. Insert edges, resolving from_/to_global_id via the map and
//      leaving cross-path or cross-blob targets unresolved when they
//      cannot be bound.

import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import Database from "better-sqlite3";
import { View } from "./View.js";
import { VIEW_SCHEMA_VERSION } from "../../functions/v2/contracts/index.js";
import { isCanonicalRepoPath } from "../../functions/v2/paths.js";
import { ATLAS_RESOLVER_VERSION } from "../../functions/v2/resolver/version.js";
import { runAtlasNativeMethodAsync } from "../../functions/v2/native/invoke.js";
import { nativeBinaries } from "../../../../shared/tools/classes/BinaryManager.js";
import { ATLAS_NATIVE_RESOLVE_EDGES_METHOD } from "../../../../catalog/binary.js";
import { graphDerivedInputSignature, refreshGraphDerivedState } from "../../functions/v2/graph-derived.js";
import { refreshTreeDerivedState, treeDerivedInputSignature } from "../../functions/v2/tree-derived.js";
import {
  refreshTreeCompressionSnapshot,
  treeCompressionInputSignature,
  treeCompressionSnapshotIsValidEmpty,
} from "../../functions/v2/tree-compression.js";
import { ATLAS_TREE_COMPRESSION_DEFAULT_MAX_SEEDS } from "../../../../catalog/atlas.js";
import { normalizeTreeCompressionMode } from "../../functions/v2/tree-compression-policy.js";
import { runSqliteWrite } from "../../../../shared/concurrency/functions/sqlite-gate.js";
import { ATLAS_SCIP_ROWS_SPEC_VERSION, normalizeLangFromScip } from "../../functions/v2/scip/to-rows.js";
import { mergeLayerRows } from "../../functions/v2/ledger/layer-merge.js";
import {
  buildScipMonikerIndex,
  createScipTargets,
  readLegacySourcesByHash,
  scipRebindCallers,
} from "../../functions/v2/ledger/scip-monikers.js";
import { languageForPath } from "../../functions/v2/parse/language-buckets.js";
import { ATLAS_PARSER_VERSION } from "../../functions/v2/parser/version.js";
import { isProcessAlive } from "../../../../shared/platform/functions/process-liveness.js";
import { ATLAS_SOURCE_INDEX_POLICY_VERSION, repositoryIndexExclusions } from "../../functions/v2/parser/index-filters.js";
import { sha256Hex } from "../../functions/v2/hash.js";
import { inspectViewMaterialization, removeSqliteFile } from "../../functions/v2/view-health.js";

/** @typedef {import("../../functions/v2/contracts/schemas.js").ViewMeta} ViewMeta */
/** @typedef {import("../../functions/v2/contracts/schemas.js").LedgerEntry} LedgerEntry */
/** @typedef {import("../../functions/v2/contracts/api.js").ViewBuilder} ViewBuilderContract */
/** @typedef {import("../../functions/v2/contracts/api.js").BuildOptions} BuildOptions */
/** @typedef {import("../../functions/v2/contracts/api.js").BuildHint} BuildHint */
/** @typedef {import("./Ledger.js").Ledger} Ledger */

const GRAPH_DERIVED_SIGNATURE_META_KEY = "graph_derived_input_signature";
// Materialization contract for layer-merged SCIP edges. v1: external SCIP
// references bind by moniker to a unique snapshot definition path, and an
// unbound repository moniker claims no tree-sitter call (scip-monikers.js).
const SCIP_VIEW_BINDING_VERSION = "scip-view-binding-v1-moniker-paths";
const TREE_DERIVED_SIGNATURE_META_KEY = "tree_derived_input_signature";
const TREE_COMPRESSION_SIGNATURE_META_KEY = "tree_compression_input_signature";

// Only remove abandoned files created by temporaryViewBuildPath in the
// destination directory. A live or unverifiable owner always wins.
/** @param {string} outPath */
export function pruneAbandonedViewBuilds(outPath) {
  const dir = path.dirname(outPath);
  const prefix = "." + path.basename(outPath) + ".";
  let files;
  try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const file of files) {
    if (!file.isFile() || !file.name.startsWith(prefix)) continue;
    const owner = /^(\d+)\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.building$/.exec(file.name.slice(prefix.length));
    if (!owner || isProcessAlive(Number(owner[1])) !== false) continue;
    const build = path.join(dir, file.name);
    try {
      const stat = fs.lstatSync(build);
      if (!stat.isFile() || Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) continue;
      for (const candidate of [...sqliteSidecars(build), build]) fs.unlinkSync(candidate);
    } catch { /* A racing cleanup or a busy file can wait for a later build. */ }
  }
}

/** @param {string} outPath */
function temporaryViewBuildPath(outPath) {
  return path.join(
    path.dirname(outPath),
    `.${path.basename(outPath)}.${process.pid}.${randomUUID()}.building`,
  );
}

/** @param {string} dbPath */
function sqliteSidecars(dbPath) {
  return ["-wal", "-shm", "-journal"]
    .map((suffix) => dbPath + suffix)
    .filter((candidate) => fs.existsSync(candidate));
}

/**
 * Fingerprint every switch that changes the materialized view shape.
 * The canonical JSON keys are fixed here so callers cannot accidentally
 * publish a generation using runtime object insertion order.
 *
 * @param {BuildOptions | Record<string, any>} [options]
 * @returns {string}
 */
export function viewFingerprintForOptions(options = {}) {
  const treeCompressionMode = normalizeTreeCompressionMode(options.treeCompressionMode);
  const treeCompressionMaxSeeds = treeCompressionMode === "off"
    ? null
    : (positiveIntOrNull(options.treeCompressionMaxSeeds) ?? ATLAS_TREE_COMPRESSION_DEFAULT_MAX_SEEDS);
  return sha256Hex(JSON.stringify({
    schema_version: VIEW_SCHEMA_VERSION,
    parser_contract: ATLAS_PARSER_VERSION,
    resolver_contract: ATLAS_RESOLVER_VERSION,
    source_index_policy: ATLAS_SOURCE_INDEX_POLICY_VERSION,
    excluded_paths: repositoryIndexExclusions(options.repoRoot),
    scip_rows_spec: ATLAS_SCIP_ROWS_SPEC_VERSION,
    scip_view_binding: SCIP_VIEW_BINDING_VERSION,
    layer_merge: options.layerMerge === true,
    tree_compression_mode: treeCompressionMode,
    tree_compression_max_seeds: treeCompressionMaxSeeds,
  }));
}

/** @implements {ViewBuilderContract} */
export class ViewBuilder {
  /**
   * @param {{
   *   ledger: Ledger,
   *   branch: string,
   *   atSeq: number,
   *   outPath: string,
   *   options?: BuildOptions,
   *   onProgress?: ((event: { phase: string, current: number, total: number }) => void) | null,
   * }} args
   * @returns {Promise<ViewMeta>}
   */
  async buildFrom({ ledger, branch, atSeq, outPath, options = {}, onProgress = null }) {
    if (!ledger) throw new TypeError("ViewBuilder.buildFrom: ledger is required");
    if (!branch) throw new TypeError("ViewBuilder.buildFrom: branch is required");
    if (!Number.isInteger(atSeq) || atSeq < 0) {
      throw new RangeError("ViewBuilder.buildFrom: atSeq must be a non-negative integer");
    }
    if (!outPath) throw new TypeError("ViewBuilder.buildFrom: outPath is required");
    const replacingExisting = fs.existsSync(outPath);
    if (replacingExisting && options.replaceExisting !== true) {
      throw new Error(`ViewBuilder.buildFrom: outPath already exists: ${outPath}`);
    }

    const branchRec = ledger.getBranch(branch);
    if (!branchRec) {
      throw new Error(`ViewBuilder.buildFrom: unknown branch '${branch}'`);
    }
    const headSeq = ledger.headSeq(branch);
    if (atSeq > headSeq) {
      throw new RangeError(
        `ViewBuilder.buildFrom: atSeq ${atSeq} exceeds branch head ${headSeq}`,
      );
    }

    const lineage = buildLineage(ledger, branch, atSeq);
    const pathToBlob = assemblePathToBlob(ledger, lineage);
    const consumedLayerToken = typeof ledger.layerScopeToken === "function"
      ? ledger.layerScopeToken(branch, atSeq)
      : { revision: typeof ledger.layerRevision === "function" ? ledger.layerRevision() : 0, row_count: 0 };
    const consumedLayerRevision = consumedLayerToken.revision;
    const viewFingerprint = viewFingerprintForOptions(options);

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    pruneAbandonedViewBuilds(outPath);
    const buildPath = temporaryViewBuildPath(outPath);
    /** @type {ViewMeta | null} */
    let builtMeta = null;
    try {
      const view = View.mount({ dbPath: buildPath, mode: "readwrite" });
      try {
        const db = view._unsafeDb();
      /** @type {string[] | null} */
      let warmedFor = options.warmedForFiles ?? null;
      /** @type {number | null} */
      let prefetchedSymbols = null;
      /** @type {number | null} */
      let prefetchedEdges = null;
      const hint = options.hint;
      const hasHint = !!hint && Array.isArray(hint.paths) && hint.paths.length > 0;
      const progress = typeof onProgress === "function" ? onProgress : null;
      const emitPhase = (phase, current, total) => {
        if (!progress) return;
        const event = phase && typeof phase === "object"
          ? phase
          : { phase, current, total };
        try { progress(event); } catch { /* observational */ }
      };
      // Build in per-phase transactions rather than one giant all-or-nothing
      // transaction. Each phase commits on its own inside the unpublished
      // staging database. The meta marker remains strictly last, and only a
      // completed, closed database is renamed to the canonical path.
      // Smaller transactions also keep lock windows short and let the symbol/
      // edge passes report progress between chunks. db.transaction() can't nest,
      // so each phase wraps its own work; populateSymbolsAndEdges chunks
      // internally (its own per-batch transactions).
      db.transaction(() => populatePathToBlob(db, pathToBlob))();
      await populateSymbolsAndEdges(db, ledger._unsafeDb(), pathToBlob, options.layerMerge === true, {
        onProgress: emitPhase,
      });
      db.transaction(() => refreshGraphDerivedStateIfChanged(db, { force: true }))();
      // The tree refreshes await the native worker, so they run OUTSIDE any
      // open transaction (each guards its own writes with a savepoint).
      emitPhase({ phase: "tree", current: 0, total: 2, detail: "building tree" });
      const treeDerived = await refreshTreeDerivedStateIfChanged(db, { force: true });
      emitPhase({ phase: "tree", current: 1, total: 2, detail: "compressing seeds" });
      const treeCompression = await refreshTreeCompressionSnapshotIfChanged(db, {
        force: true,
        mode: options.treeCompressionMode,
        maxSeeds: options.treeCompressionMaxSeeds,
      });
      emitPhase(treeRefreshOutcomeEvent(treeDerived, treeCompression));
      assertRequiredTreeMaterialization({
        db,
        treeDerived,
        treeCompression,
        mode: options.treeCompressionMode,
        operation: "ViewBuilder.buildFrom",
      });
      if (hasHint) {
        db.transaction(() => {
          const stats = runPrefetch(db, hint);
          prefetchedSymbols = stats.symbols;
          prefetchedEdges = stats.edges;
          if (!warmedFor) warmedFor = hint.paths.filter(isCanonicalRepoPath).slice();
        })();
      }
      // Final phase — the meta row is the "view is valid" commit marker. Written
      // last and on its own so a partial build never looks complete.
      db.transaction(() => {
        const finalLayerToken = typeof ledger.layerScopeToken === "function"
          ? ledger.layerScopeToken(branch, atSeq)
          : { revision: ledger.layerRevision(), row_count: consumedLayerToken.row_count };
        if (finalLayerToken.revision !== consumedLayerRevision
          || finalLayerToken.row_count !== consumedLayerToken.row_count) {
          throw new Error("ViewBuilder.buildFrom: ledger layer revision changed during materialization");
        }
        writeMeta(db, {
          schema_version: VIEW_SCHEMA_VERSION,
          branch,
          parent_branch: branchRec.parent_branch ?? null,
          parent_seq: branchRec.parent_seq ?? null,
          ledger_seq: atSeq,
          layer_revision: consumedLayerRevision,
          layer_row_count: consumedLayerToken.row_count,
          view_fingerprint: viewFingerprint,
          git_oid: null,
          built_at: new Date().toISOString(),
          warmed_for_files: warmedFor,
          prefetched_symbols: prefetchedSymbols,
          prefetched_edges: prefetchedEdges,
          repo_root: options.repoRoot ?? null,
          layer_merge: options.layerMerge === true,
        });
      })();
        // A fresh materialization is never exposed under its canonical name
        // while SQLite can still require recovery. Checkpoint and close the
        // staging family first; only then publish the standalone database.
        try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* not in WAL mode */ }
        emitPhase("done", 1, 1);
        builtMeta = view.metaLocal();
      } finally {
        view.close();
      }
      const sidecars = sqliteSidecars(buildPath);
      if (sidecars.length > 0) {
        throw new Error(`ViewBuilder.buildFrom: staged view retained SQLite sidecars: ${sidecars.join(", ")}`);
      }
      if (replacingExisting) prepareCanonicalViewForReplacement(outPath);
      // Same-directory rename is the commit point: interruption before it
      // leaves the prior canonical state untouched (or absent), never a
      // partially built database that readonly consumers must recover.
      fs.renameSync(buildPath, outPath);
      return /** @type {ViewMeta} */ (builtMeta);
    } catch (error) {
      try { removeSqliteFile(buildPath); } catch { /* preserve the build failure */ }
      throw error;
    }
  }

  /**
   * @param {{
   *   ledger: Ledger,
   *   branch: string,
   *   atSeq: number,
   *   outPath: string,
   *   options?: BuildOptions,
   *   onProgress?: ((event: { phase: string, current: number, total: number }) => void) | null,
   * }} args
   * @param {{ waitMs?: number, label?: string, onProgress?: ((event: { phase: string, current: number, total: number }) => void) | null }} [opts]
   * @returns {Promise<ViewMeta>}
   */
  buildFromAsync(args, opts = {}) {
    const onProgress = typeof opts.onProgress === "function"
      ? opts.onProgress
      : (typeof args?.onProgress === "function" ? args.onProgress : null);
    return runSqliteWrite(args?.outPath, () => this.buildFrom({ ...args, onProgress }), {
      label: opts.label || "ViewBuilder.buildFrom",
      waitMs: opts.waitMs,
    });
  }

  /**
   * @param {{
   *   view: View,
   *   ledger: Ledger,
   *   entries: LedgerEntry[],
   *   options?: BuildOptions,
   *   onProgress?: ((e: { phase: string, current: number, total: number }) => void) | null,
   * }} args
   * @returns {Promise<ViewMeta>}
   */
  async incrementalApply({ view, ledger, entries, options = {}, onProgress = null }) {
    if (!view) throw new TypeError("ViewBuilder.incrementalApply: view is required");
    if (view._mode() !== "readwrite") {
      throw new Error("ViewBuilder.incrementalApply: view must be opened readwrite");
    }
    if (!ledger) throw new TypeError("ViewBuilder.incrementalApply: ledger is required");
    if (!Array.isArray(entries)) {
      throw new TypeError("ViewBuilder.incrementalApply: entries must be an array");
    }
    const progress = typeof onProgress === "function" ? onProgress : null;
    const emitPhase = (phase, current, total) => {
      if (!progress) return;
      const event = phase && typeof phase === "object"
        ? phase
        : { phase, current, total };
      try { progress(event); } catch { /* observational */ }
    };
    const current = view.metaLocal();
    if (entries.length === 0) return current;
    // All entries must be on this view's branch, strictly increasing seq,
    // and strictly greater than current.ledger_seq.
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.branch !== current.branch) {
        throw new RangeError(
          `incrementalApply: entry ${i} branch '${e.branch}' does not match view branch '${current.branch}'`,
        );
      }
      if (e.seq <= current.ledger_seq) {
        throw new RangeError(
          `incrementalApply: entry ${i} seq ${e.seq} not greater than current ledger_seq ${current.ledger_seq}`,
        );
      }
      if (i > 0 && e.seq <= entries[i - 1].seq) {
        throw new RangeError(
          `incrementalApply: entries not strictly increasing at index ${i}`,
        );
      }
    }

    const db = view._unsafeDb();
    const targetSeq = entries.length > 0 ? entries[entries.length - 1].seq : current.ledger_seq;
    const consumedLayerToken = typeof ledger.layerScopeToken === "function"
      ? ledger.layerScopeToken(current.branch, targetSeq)
      : { revision: typeof ledger.layerRevision === "function" ? ledger.layerRevision() : current.layer_revision, row_count: current.layer_row_count || 0 };
    const consumedLayerRevision = consumedLayerToken.revision;
    const viewFingerprint = viewFingerprintForOptions(options);
    // Track the last successfully-applied seq. If an entry skips (missing
    // blob in the ledger), ledger_seq must NOT advance past it — otherwise
    // queries would see stale symbols at the new claimed seq.
    let lastAppliedSeq = current.ledger_seq;
    // Entries commit in one transaction; the resolver and tree refreshes
    // await the native worker so they run after that commit (each guarding
    // its own writes), and writeMeta commits strictly last. A crash between
    // the commits leaves the view's meta at the OLD ledger_seq, so the next
    // incremental re-applies the same entries — applyEntrySymbols and
    // materializePathEdges are idempotent (delete-then-repopulate per path)
    // and the resolver pass only binds edges that are still unresolved.
    db.transaction(() => {
      const ledgerDb = ledger._unsafeDb();
      const layerMerge = current.layer_merge === true || options.layerMerge === true;
      const legacySourcesByHash = readLegacySourcesByHash(ledgerDb);
      const currentSnapshot = readPathToBlobMap(db);
      /** @type {Map<string, string | null>} */
      const after = new Map();
      for (const e of entries) after.set(e.repo_rel_path, e.op === "remove" ? null : (e.after_content_hash ?? null));
      // Unchanged paths keep their rows, but SCIP edges are never
      // name-resolved: they bind by target hash and path, or by moniker,
      // against the snapshot. Collect the callers whose bindings these entries
      // can change while their current targets are still materialized; their
      // edges are rebuilt below.
      const callers = scipRebindCallers({
        viewDb: db,
        ledgerDb,
        current: currentSnapshot,
        after,
        legacySourcesByHash,
        layerMerge,
      });
      /** @type {Set<string>} */
      const rematerialize = new Set();
      // A definition added or removed elsewhere can change a previously
      // unique match (including its confidence). Collect bound callers on
      // both sides of the change, before deleted targets lose their IDs.
      const changedPaths = JSON.stringify([...after.keys()]);
      const collectBoundCallers = () => {
        const rows = db.prepare(`
          SELECT DISTINCT e.repo_rel_path FROM edges e
          JOIN symbols target ON target.global_id = e.to_global_id
          WHERE e.source = 'treesitter' AND target.name IN (
            SELECT name FROM symbols WHERE repo_rel_path IN (SELECT value FROM json_each(?))
          )`).all(changedPaths);
        for (const row of /** @type {Array<{repo_rel_path: string}>} */ (rows)) {
          rematerialize.add(row.repo_rel_path);
        }
      };
      collectBoundCallers();
      let applied = 0;
      emitPhase("entries", 0, entries.length);
      for (const e of entries) {
        const outcome = applyEntrySymbols(db, ledgerDb, e, { layerMerge, legacySourcesByHash });
        if (outcome && outcome.skipped) break;
        rematerialize.add(e.repo_rel_path);
        lastAppliedSeq = e.seq;
        applied++;
        if (applied === entries.length || applied % VIEW_BUILD_CHUNK === 0) {
          emitPhase("entries", applied, entries.length);
        }
      }
      collectBoundCallers();
      for (const caller of callers) rematerialize.add(caller);
      // Edges materialize after every entry's symbols, against the resulting
      // snapshot, exactly as a full build would bind them.
      const snapshot = readPathToBlobMap(db);
      const ledgerRows = createLedgerRowReader(ledgerDb, layerMerge, {
        legacySourcesByHash,
        scipTargets: layerMerge
          ? createScipTargets(ledgerDb, buildScipMonikerIndex(ledgerDb, snapshot, legacySourcesByHash))
          : null,
      });
      const blobToPaths = pathsByBlob(snapshot);
      for (const repoRelPath of rematerialize) {
        materializePathEdges(db, ledgerRows, snapshot, blobToPaths, repoRelPath);
      }
    })();
    // New symbols may now satisfy references that were previously
    // unresolved (e.g. a fresh class makes earlier `new Foo()` edges
    // bindable). Re-run the resolver over current state.
    const pathToBlob = readPathToBlobMap(db);
    emitPhase("resolve", 0, 1);
    await runResolverPass(db, pathToBlob);
    db.transaction(() => refreshGraphDerivedStateIfChanged(db))();
    emitPhase({ phase: "tree", current: 0, total: 2, detail: "building tree" });
    const treeDerived = await refreshTreeDerivedStateIfChanged(db);
    emitPhase({ phase: "tree", current: 1, total: 2, detail: "compressing seeds" });
    const treeCompression = await refreshTreeCompressionSnapshotIfChanged(db, {
      mode: options.treeCompressionMode,
      maxSeeds: options.treeCompressionMaxSeeds,
    });
    emitPhase(treeRefreshOutcomeEvent(treeDerived, treeCompression));
    assertRequiredTreeMaterialization({
      db,
      treeDerived,
      treeCompression,
      mode: options.treeCompressionMode,
      operation: "ViewBuilder.incrementalApply",
    });
    emitPhase("resolve", 1, 1);
    db.transaction(() => {
      const finalLayerToken = typeof ledger.layerScopeToken === "function"
        ? ledger.layerScopeToken(current.branch, lastAppliedSeq)
        : { revision: ledger.layerRevision(), row_count: consumedLayerToken.row_count };
      if (finalLayerToken.revision !== consumedLayerRevision
        || finalLayerToken.row_count !== consumedLayerToken.row_count) {
        throw new Error("ViewBuilder.incrementalApply: ledger layer revision changed during materialization");
      }
      writeMeta(db, {
        ...current,
        ledger_seq: lastAppliedSeq,
        layer_revision: consumedLayerRevision,
        layer_row_count: consumedLayerToken.row_count,
        view_fingerprint: viewFingerprint,
        git_oid: null,
        built_at: new Date().toISOString(),
      });
    })();
    emitPhase("done", 1, 1);
    return view.metaLocal();
  }

  /**
   * @param {{
   *   view: View,
   *   ledger: Ledger,
   *   entries: LedgerEntry[],
   *   options?: BuildOptions,
   * }} args
   * @param {{ waitMs?: number, label?: string, onProgress?: ((event: { phase: string, current: number, total: number }) => void) | null }} [opts]
   * @returns {Promise<ViewMeta>}
   */
  incrementalApplyAsync(args, opts = {}) {
    const viewPath = args?.view && typeof args.view._dbPath === "function"
      ? args.view._dbPath()
      : "view";
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    return runSqliteWrite(viewPath, () => this.incrementalApply({ ...args, onProgress }), {
      label: opts.label || "ViewBuilder.incrementalApply",
      waitMs: opts.waitMs,
    });
  }

  /**
   * @param {{ sourcePath: string, destPath: string }} args
   * @returns {void}
   */
  cloneView({ sourcePath, destPath }) {
    if (!sourcePath || !destPath) {
      throw new TypeError("ViewBuilder.cloneView: sourcePath and destPath required");
    }
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`ViewBuilder.cloneView: source does not exist: ${sourcePath}`);
    }
    if (fs.existsSync(destPath)) {
      throw new Error(`ViewBuilder.cloneView: destination already exists: ${destPath}`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    // VACUUM INTO takes a transactionally consistent snapshot that includes
    // committed-but-uncheckpointed WAL frames. A bare file copy of the main
    // db would silently lose those frames: wal_checkpoint(TRUNCATE) reports
    // busy (without throwing) whenever a concurrent reader pins an older
    // snapshot, and the -wal sidecar is not part of the copy.
    const source = new Database(sourcePath, { fileMustExist: true });
    try {
      source.pragma("busy_timeout = 5000");
      source.prepare("VACUUM INTO ?").run(destPath);
    } catch (err) {
      for (const sfx of ["", "-wal", "-shm"]) {
        try { fs.unlinkSync(destPath + sfx); } catch { /* nothing staged */ }
      }
      throw err;
    } finally {
      source.close();
    }
    // VACUUM INTO does not carry the source's journal mode; view readers
    // assume WAL (concurrent reads during warm), so re-assert it on the clone.
    const dest = new Database(destPath, { fileMustExist: true });
    try {
      dest.pragma("busy_timeout = 5000");
      dest.pragma("journal_mode = WAL");
    } finally {
      dest.close();
    }
  }

  /**
   * @param {{ sourcePath: string, destPath: string }} args
   * @param {{ waitMs?: number, label?: string }} [opts]
   * @returns {Promise<void>}
   */
  cloneViewAsync(args, opts = {}) {
    return runSqliteWrite(args?.destPath, () => this.cloneView(args), {
      label: opts.label || "ViewBuilder.cloneView",
      waitMs: opts.waitMs,
    });
  }

  /**
   * Touch a bounded symbol neighborhood without mutating the view.
   *
   * @param {{ view: View, hint: BuildHint }} args
   * @returns {{ symbols: number, edges: number }}
   */
  prefetch({ view, hint }) {
    if (!view) throw new TypeError("ViewBuilder.prefetch: view is required");
    return runPrefetch(view._unsafeDb(), hint);
  }
}

// ============================================================================
// Lineage walking
// ============================================================================

/**
 * Build the oldest-to-newest lineage of branches leading to `branch`,
 * with each ancestor's effective ledger cutoff inclusive.
 *
 * Example: wi-2 forked from wi-1 at seq 7, wi-1 forked from main at seq 3.
 * buildLineage(ledger, "wi-2", atSeq=4) returns:
 *   [ {branch: "main", cutoff: 3}, {branch: "wi-1", cutoff: 7}, {branch: "wi-2", cutoff: 4} ]
 *
 * @param {Ledger} ledger
 * @param {string} branch
 * @param {number} atSeq
 * @returns {{ branch: string, cutoff: number }[]}
 */
function buildLineage(ledger, branch, atSeq) {
  /** @type {{ branch: string, cutoff: number }[]} */
  const chain = [];
  let current = ledger.getBranch(branch);
  if (!current) throw new Error(`buildLineage: unknown branch '${branch}'`);
  chain.push({ branch: current.name, cutoff: atSeq });
  while (current.parent_branch) {
    const cutoff = current.parent_seq ?? 0;
    chain.unshift({ branch: current.parent_branch, cutoff });
    const parent = ledger.getBranch(current.parent_branch);
    if (!parent) throw new Error(`buildLineage: unknown parent '${current.parent_branch}'`);
    current = parent;
  }
  return chain;
}

/**
 * Apply every ancestor's deltas (each bounded by its cutoff) in order
 * and return the final repo-relative-path -> content_hash map.
 *
 * @param {Ledger} ledger
 * @param {{ branch: string, cutoff: number }[]} lineage
 * @returns {Map<string, string>}
 */
function assemblePathToBlob(ledger, lineage) {
  /** @type {Map<string, string>} */
  const pathToBlob = new Map();
  for (const step of lineage) {
    if (step.cutoff <= 0) continue;
    const deltas = ledger.tail(step.branch, 0, { upToSeq: step.cutoff });
    for (const d of deltas) {
      if (d.op === "remove") {
        pathToBlob.delete(d.repo_rel_path);
      } else if (d.after_content_hash) {
        pathToBlob.set(d.repo_rel_path, d.after_content_hash);
      }
    }
  }
  return pathToBlob;
}

// ============================================================================
// View DB writes
// ============================================================================

/**
 * @param {import("better-sqlite3").Database} db
 * @param {Map<string, string>} pathToBlob
 */
function populatePathToBlob(db, pathToBlob) {
  const ins = db.prepare(
    "INSERT INTO path_to_blob(repo_rel_path, content_hash) VALUES(?, ?)",
  );
  for (const [p, h] of pathToBlob) {
    if (!isCanonicalRepoPath(p)) {
      throw new RangeError(`populatePathToBlob: non-canonical path '${p}'`);
    }
    ins.run(p, h);
  }
}

/**
 * Three-pass materialization of symbols + edges.
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {import("better-sqlite3").Database} ledgerDb
 * @param {Map<string, string>} pathToBlob
 */
// How many source paths to materialize per committed transaction. Chunking
// keeps each write small (short lock windows, bounded WAL) and lets the build
// report progress between batches, instead of one giant all-or-nothing
// transaction. Output is identical regardless of chunk size: global_ids are
// autoincrement rowids assigned in pathToBlob iteration order, which chunk
// boundaries don't change.
const VIEW_BUILD_CHUNK = 64;
// Symbol and edge rows of merged blobs a view build keeps at once (see
// createLedgerRowReader): a few thousand ordinary files, or a handful of very
// large ones.
const LAYER_MERGE_CACHE_ROWS = 500_000;

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {import("better-sqlite3").Database} ledgerDb
 * @param {Map<string,string>} pathToBlob
 * @param {boolean} useLayerMerge
 * @param {{ onProgress?: ((e: { phase: string, current: number, total: number }) => void) | null }} [opts]
 */
async function populateSymbolsAndEdges(viewDb, ledgerDb, pathToBlob, useLayerMerge = false, opts = {}) {
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const emit = (phase, current, total) => {
    if (!onProgress) return;
    try { onProgress({ phase, current, total }); } catch { /* progress is observational */ }
  };
  // Total work for progress = paths visited in the symbol pass + the edge pass
  // (two full sweeps over pathToBlob) plus a slice for parent backfill + resolver.
  const pathCount = pathToBlob.size;
  // Build reverse map content_hash -> [paths] for cross-blob edge resolution.
  const blobToPaths = pathsByBlob(pathToBlob);

  const legacySourcesByHash = readLegacySourcesByHash(ledgerDb);
  const ledgerRows = createLedgerRowReader(ledgerDb, useLayerMerge, {
    legacySourcesByHash,
    scipTargets: useLayerMerge
      ? createScipTargets(ledgerDb, buildScipMonikerIndex(ledgerDb, pathToBlob, legacySourcesByHash))
      : null,
  });
  const symbolInsert = prepareViewSymbolInsert(viewDb);
  const updateParent = viewDb.prepare(
    "UPDATE symbols SET parent_global_id = ? WHERE global_id = ?",
  );
  const edgeInsert = prepareViewEdgeInsert(viewDb);

  // (repo_rel_path, local_id) -> global_id
  /** @type {Map<string, number>} */
  const localToGlobal = new Map();
  // Track parent backfill: list of [global_id, parent_local_id, repo_rel_path]
  /** @type {{ global_id: number, parent_local_id: number, repo_rel_path: string }[]} */
  const parentBackfill = [];

  const entries = [...pathToBlob];

  // Pass 1: insert symbols (parent_global_id=NULL), record id mapping.
  // Chunked into per-batch transactions so the build commits incrementally and
  // can report progress. global_ids are autoincrement rowids assigned in this
  // iteration order; chunk boundaries don't change the order, so the result is
  // identical to the single-transaction build.
  const insertSymbolsForEntry = ([repo_rel_path, content_hash]) => {
    const rows = ledgerRows.readSymbols(content_hash, repo_rel_path);
    for (const r of rows) {
      const info = symbolInsert.run(
        r.content_hash,
        r.local_id,
        r.kind,
        r.name,
        r.qualified_name,
        repo_rel_path,
        r.range_start,
        r.range_end,
        r.range_start_line,
        r.range_end_line,
        r.signature_hash,
        r.signature_text ?? null,
        r.body_identifiers ?? null,
        r.visibility,
        r.doc,
        normalizeLedgerLang(r.lang),
      );
      const globalId = Number(info.lastInsertRowid);
      localToGlobal.set(localKey(repo_rel_path, r.local_id), globalId);
      if (r.parent_local_id != null) {
        parentBackfill.push({
          global_id: globalId,
          parent_local_id: r.parent_local_id,
          repo_rel_path,
        });
      }
    }
  };
  const insertSymbolChunk = viewDb.transaction((batch) => {
    for (const entry of batch) insertSymbolsForEntry(entry);
  });
  for (let i = 0; i < entries.length; i += VIEW_BUILD_CHUNK) {
    insertSymbolChunk(entries.slice(i, i + VIEW_BUILD_CHUNK));
    emit("symbols", Math.min(i + VIEW_BUILD_CHUNK, entries.length), pathCount);
  }
  emit("symbols", pathCount, pathCount);

  // Pass 2: backfill parent_global_id (one transaction — fast, in-memory map).
  viewDb.transaction(() => {
    for (const pb of parentBackfill) {
      const parentGid = localToGlobal.get(localKey(pb.repo_rel_path, pb.parent_local_id));
      if (parentGid != null) updateParent.run(parentGid, pb.global_id);
      // Else leave NULL — parser referenced a parent_local_id that wasn't
      // emitted (shouldn't happen for a well-formed blob, but tolerate).
    }
  })();

  // Pass 3: insert edges with best-effort resolution. Chunked like pass 1.
  const insertEdgesForEntry = ([repo_rel_path, content_hash]) => {
    const rows = ledgerRows.readEdges(content_hash, repo_rel_path);
    for (const r of rows) {
      const fromGid = localToGlobal.get(localKey(repo_rel_path, r.from_local_id));
      if (fromGid == null) continue; // edge references a symbol that didn't materialize
      let toGid = null;
      if (r.to_content_hash && r.to_local_id != null) {
        const preferred = edgeTargetPath(r, blobToPaths, pathToBlob, repo_rel_path);
        if (preferred != null) {
          const targetLocalId = r.to_content_hash === content_hash
            ? r.to_local_id
            : ledgerRows.targetLocalId(r.to_content_hash, preferred, r.source, r.to_local_id);
          const candidate = targetLocalId == null ? null : localToGlobal.get(localKey(preferred, targetLocalId));
          if (candidate != null) toGid = candidate;
        }
      }
      edgeInsert.run(
        fromGid,
        toGid,
        r.to_name,
        r.to_module ?? null,
        r.to_external_id ?? null,
        r.external_descriptor ?? null,
        r.source || "treesitter",
        r.kind,
        repo_rel_path,
        r.range_start,
        r.range_end,
        r.range_start_line,
        r.range_end_line,
        r.confidence,
      );
    }
  };
  const insertEdgeChunk = viewDb.transaction((batch) => {
    for (const entry of batch) insertEdgesForEntry(entry);
  });
  for (let i = 0; i < entries.length; i += VIEW_BUILD_CHUNK) {
    insertEdgeChunk(entries.slice(i, i + VIEW_BUILD_CHUNK));
    emit("edges", Math.min(i + VIEW_BUILD_CHUNK, entries.length), pathCount);
  }
  emit("edges", pathCount, pathCount);

  // Pass 4: resolver. Bind unresolved edges (to_global_id IS NULL)
  // using import context + global name index + qualified-name lookup.
  // This is where cross-file calls/extends/implements actually pick up
  // their target IDs. runResolverPass wraps its own transaction, so call it
  // directly — do NOT wrap it here (better-sqlite3 can't nest transactions).
  emit("resolve", 0, 1);
  await runResolverPass(viewDb, pathToBlob);
  emit("resolve", 1, 1);
}

/**
 * Where a cross-blob edge target materializes. A moniker-bound SCIP edge
 * targets its bound path (and nothing when that path no longer holds the
 * target blob). Otherwise the target blob's path is the edge's own path when
 * it holds the blob, else the first.
 *
 * @param {{ to_content_hash: string, to_repo_rel_path?: string | null }} edge
 * @param {Map<string, string[]>} blobToPaths
 * @param {Map<string, string>} pathToBlob
 * @param {string} fromPath
 * @returns {string | null}
 */
function edgeTargetPath(edge, blobToPaths, pathToBlob, fromPath) {
  if (edge.to_repo_rel_path) {
    return pathToBlob.get(edge.to_repo_rel_path) === edge.to_content_hash ? edge.to_repo_rel_path : null;
  }
  const candidatePaths = blobToPaths.get(edge.to_content_hash);
  if (!candidatePaths || candidatePaths.length === 0) return null;
  return candidatePaths.find((p) => p === fromPath) ?? candidatePaths[0];
}

/**
 * @param {string} repo_rel_path
 * @param {number} local_id
 * @returns {string}
 */
function localKey(repo_rel_path, local_id) {
  return `${repo_rel_path}\x00${local_id}`;
}

/**
 * @param {string | null | undefined} source
 * @param {number} local_id
 * @returns {string}
 */
function sourceLocalKey(source, local_id) {
  return `${String(source || "treesitter")}\x00${String(local_id)}`;
}

/**
 * Normalize legacy ledger language tags while materializing views. Older
 * SCIP PHP indexes wrote protobuf enum numbers (for example "19") into
 * blob.lang; keeping the normalization here lets full rebuilds heal those
 * existing ledgers.
 *
 * @param {string} lang
 * @returns {string}
 */
function normalizeLedgerLang(lang) {
  return normalizeLangFromScip(lang);
}

/**
 * Layer rows are keyed by content hash AND language. A single empty content
 * hash can legitimately appear at TS, PHP, etc. paths, so view materialization
 * must resolve the language from the path before asking the layer merger which
 * rows belong to this path.
 *
 * @param {string} repo_rel_path
 * @returns {string | null}
 */
function layerMergeLangForPath(repo_rel_path) {
  const lang = languageForPath(repo_rel_path);
  return lang && lang !== "unknown" ? lang : null;
}

/**
 * @param {import("better-sqlite3").Database} ledgerDb
 * @param {boolean} useLayerMerge
 * @param {{
 *   legacySourcesByHash?: Map<string, Set<string>>,
 *   scipTargets?: import("../../functions/v2/ledger/scip-monikers.js").ScipTargets | null,
 * }} [opts]
 * @returns {{
 *   readSymbols: (content_hash: string, repo_rel_path?: string) => any[],
 *   readEdges: (content_hash: string, repo_rel_path?: string) => any[],
 *   targetLocalId: (content_hash: string, repo_rel_path: string, source: string | null | undefined, local_id: number) => number | null,
 * }}
 */
function createLedgerRowReader(ledgerDb, useLayerMerge, opts = {}) {
  const symbolReadStmt = prepareLedgerSymbolReadStmt(ledgerDb);
  const edgeReadStmt = prepareLedgerEdgeReadStmt(ledgerDb);

  const legacyRowsFor = (content_hash) => ({
    symbols: /** @type {any[]} */ (symbolReadStmt.all(content_hash)),
    edges: /** @type {any[]} */ (edgeReadStmt.all(content_hash)),
  });

  if (!useLayerMerge) {
    return {
      readSymbols: (content_hash) => legacyRowsFor(content_hash).symbols,
      readEdges: (content_hash) => legacyRowsFor(content_hash).edges,
      targetLocalId: (_content_hash, _repo_rel_path, _source, local_id) => local_id,
    };
  }

  // Order-independent layer source: merge the per-blob tree-sitter+SCIP layers
  // into the same flat row shape the legacy read returns.
  //
  // Only the most recently used merges are kept, within a row budget. A merge holds every symbol
  // and edge row of its blob as objects, so a cache of every blob kept the
  // whole repository's rows in memory from the symbol pass until the edge pass
  // finished: on a repository of large table modules that is tens of millions
  // of rows, and the build ran out of heap before it wrote one edge. A build
  // visits blobs in the same order in both passes and resolves edge targets
  // among neighbouring files, so a short window serves the repeats; a blob
  // that falls out of it is merged again from the ledger.
  /** @type {Map<string, { symbols: any[], edges: any[], sources?: string[], sourceLocalToMerged?: Map<string, number> }>} */
  const mergeCache = new Map();
  let cachedRows = 0;
  const mergeRows = (merged) => merged.symbols.length + merged.edges.length;
  const rememberMerge = (cacheKey, merged) => {
    if (mergeCache.delete(cacheKey)) cachedRows -= mergeRows(merged);
    mergeCache.set(cacheKey, merged);
    cachedRows += mergeRows(merged);
    // The blob just used always stays, however large it is by itself.
    while (cachedRows > LAYER_MERGE_CACHE_ROWS && mergeCache.size > 1) {
      const [oldestKey, oldest] = mergeCache.entries().next().value;
      mergeCache.delete(oldestKey);
      cachedRows -= mergeRows(oldest);
    }
    return merged;
  };

  // Rollout safety net: the per-source layer tables are backfilled lazily (only
  // a (re)parsed blob writes its layer; a SCIP index ingested before the layer
  // rollout never wrote SCIP layers). A layer-merge build must never drop
  // symbols a blob still has in the legacy flat tables, so for each blob we fall
  // back to the legacy rows when it has NO layers yet, OR when its layer set is
  // missing a source the legacy rows still carry (e.g. a tree-sitter layer
  // exists but the SCIP layer was never written). The per-blob choice covers
  // symbols AND edges together so local ids stay in one id space.
  const legacySourcesByHash = opts.legacySourcesByHash ?? readLegacySourcesByHash(ledgerDb);
  const scipTargets = opts.scipTargets ?? null;

  const mergedFor = (content_hash, repo_rel_path = "") => {
    const lang = layerMergeLangForPath(repo_rel_path);
    // A copy of a blob indexed at another path resolves its SCIP references
    // differently from the indexed copy (scip-monikers.js).
    const foreignCopy = scipTargets?.foreignCopy(repo_rel_path) === true;
    const cacheKey = `${content_hash}\0${lang || ""}\0${foreignCopy ? "foreign" : ""}`;
    let m = mergeCache.get(cacheKey);
    if (m) return rememberMerge(cacheKey, m);
    const merged = mergeLayerRows(ledgerDb, content_hash, lang, {
      scipTargets: scipTargets?.forPath(repo_rel_path) ?? null,
    });
    const legacySources = legacySourcesByHash.get(content_hash);
    const layerSources = new Set(merged.sources || []);
    const layersCoverLegacy = !legacySources
      || [...legacySources].every((source) => layerSources.has(source));
    m = merged.symbols.length > 0 && layersCoverLegacy
      ? merged
      : legacyRowsFor(content_hash);
    return rememberMerge(cacheKey, m);
  };

  return {
    readSymbols: (content_hash, repo_rel_path = "") => mergedFor(content_hash, repo_rel_path).symbols,
    readEdges: (content_hash, repo_rel_path = "") => mergedFor(content_hash, repo_rel_path).edges,
    // Flat (legacy) rows already use view local ids. A layer-merged blob's
    // ids are a different space: an unmapped layer id stays unresolved
    // instead of binding to whichever merged symbol shares the raw number.
    targetLocalId: (content_hash, repo_rel_path, source, local_id) => {
      const merged = mergedFor(content_hash, repo_rel_path);
      if (!(merged.sourceLocalToMerged instanceof Map)) return local_id;
      return merged.sourceLocalToMerged.get(sourceLocalKey(source, local_id)) ?? null;
    },
  };
}

/**
 * @param {import("better-sqlite3").Database} ledgerDb
 */
function prepareLedgerSymbolReadStmt(ledgerDb) {
  return ledgerDb.prepare(
    `SELECT bs.content_hash, bs.local_id,
            ks.value AS kind, ns.value AS name,
            qs.value AS qualified_name,
            bs.parent_local_id,
            bs.range_start, bs.range_end,
            bs.range_start_line, bs.range_end_line,
            bs.signature_hash, bs.signature_text, bs.body_identifiers, bs.visibility, bs.doc,
            b.lang
     FROM blob_symbols bs
     JOIN interned_strings ks ON ks.id = bs.kind_id
     JOIN interned_strings ns ON ns.id = bs.name_id
     LEFT JOIN interned_strings qs ON qs.id = bs.qualified_name_id
     JOIN blobs b ON b.content_hash = bs.content_hash
     WHERE bs.content_hash = ?
     ORDER BY bs.local_id ASC`,
  );
}

/**
 * @param {import("better-sqlite3").Database} ledgerDb
 */
function prepareLedgerEdgeReadStmt(ledgerDb) {
  return ledgerDb.prepare(
    `SELECT be.from_content_hash, be.from_local_id,
            be.to_content_hash, be.to_local_id, be.to_external_id,
            tns.value AS to_name, tms.value AS to_module, ks.value AS kind,
            be.range_start, be.range_end,
            be.range_start_line, be.range_end_line,
            be.confidence, be.source,
            es.descriptor AS external_descriptor
     FROM blob_edges be
     JOIN interned_strings tns ON tns.id = be.to_name_id
     LEFT JOIN interned_strings tms ON tms.id = be.to_module_id
     JOIN interned_strings ks ON ks.id = be.kind_id
     LEFT JOIN external_symbols es ON es.id = be.to_external_id
     WHERE be.from_content_hash = ?
     ORDER BY be.edge_id ASC`,
  );
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 */
function prepareViewSymbolInsert(viewDb) {
  return viewDb.prepare(
    `INSERT INTO symbols
       (content_hash, local_id, kind, name, qualified_name, parent_global_id,
        repo_rel_path, range_start, range_end, range_start_line, range_end_line,
        signature_hash, signature_text, body_identifiers, visibility, doc, lang)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 */
function prepareViewEdgeInsert(viewDb) {
  return viewDb.prepare(
    `INSERT INTO edges
       (from_global_id, to_global_id, to_name, to_module, to_external_id,
        external_descriptor, source, kind, repo_rel_path,
        range_start, range_end, range_start_line, range_end_line, confidence)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
}

// ============================================================================
// Incremental apply
// ============================================================================

/**
 * Apply one entry's path mapping and symbols. Its edges materialize later,
 * once every entry's symbols are in place (`materializePathEdges`).
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {import("better-sqlite3").Database} ledgerDb
 * @param {LedgerEntry} entry
 * @param {{ layerMerge?: boolean, legacySourcesByHash?: Map<string, Set<string>> }} [options]
 */
function applyEntrySymbols(viewDb, ledgerDb, entry, options = {}) {
  const updatePath = viewDb.prepare(
    "INSERT INTO path_to_blob(repo_rel_path, content_hash) VALUES(?, ?) " +
      "ON CONFLICT(repo_rel_path) DO UPDATE SET content_hash = excluded.content_hash",
  );
  const deletePath = viewDb.prepare(
    "DELETE FROM path_to_blob WHERE repo_rel_path = ?",
  );
  const deleteSymbolsAtPath = viewDb.prepare(
    "DELETE FROM symbols WHERE repo_rel_path = ?",
  );

  if (entry.op === "remove") {
    deleteSymbolsAtPath.run(entry.repo_rel_path);
    deletePath.run(entry.repo_rel_path);
    return;
  }

  // For add/modify: verify the ledger has the new blob BEFORE mutating
  // the view. Without this guard, an entry whose after_content_hash is
  // missing from `blobs` (e.g. a ledger/view store mismatch or a race
  // with ingest) leaves path_to_blob updated and writeMeta advanced but
  // no symbols populated — the view is then inconsistent until full
  // rebuild. Skip the entry instead so the caller can retry.
  const blobExists = /** @type {{ n: number } | undefined} */ (
    ledgerDb.prepare("SELECT 1 AS n FROM blobs WHERE content_hash = ? LIMIT 1").get(entry.after_content_hash)
  );
  if (!blobExists) {
    return { skipped: true, reason: "missing_blob", content_hash: entry.after_content_hash };
  }

  // For add/modify: wipe existing symbols at this path (if any) and
  // re-materialize from the new content_hash. Edges with from_global_id
  // at this path will CASCADE delete; edges pointing INTO this path
  // become unresolved (SET NULL) automatically per FK until their callers
  // are rematerialized or re-resolved.
  deleteSymbolsAtPath.run(entry.repo_rel_path);
  updatePath.run(entry.repo_rel_path, entry.after_content_hash);

  // Symbols do not depend on moniker targets; the edges pass binds them.
  const ledgerRows = createLedgerRowReader(ledgerDb, options.layerMerge === true, {
    legacySourcesByHash: options.legacySourcesByHash,
  });
  const symbolInsert = prepareViewSymbolInsert(viewDb);
  const updateParent = viewDb.prepare(
    "UPDATE symbols SET parent_global_id = ? WHERE global_id = ?",
  );
  /** @type {Map<string, number>} */
  const localToGlobal = new Map();
  /** @type {{ global_id: number, parent_local_id: number }[]} */
  const parentBackfill = [];
  const symRows = /** @type {any[]} */ (ledgerRows.readSymbols(entry.after_content_hash, entry.repo_rel_path));
  for (const r of symRows) {
    const info = symbolInsert.run(
      r.content_hash,
      r.local_id,
      r.kind,
      r.name,
      r.qualified_name,
      entry.repo_rel_path,
      r.range_start,
      r.range_end,
      r.range_start_line,
      r.range_end_line,
      r.signature_hash,
      r.signature_text ?? null,
      r.body_identifiers ?? null,
      r.visibility,
      r.doc,
      normalizeLedgerLang(r.lang),
    );
    const globalId = Number(info.lastInsertRowid);
    localToGlobal.set(String(r.local_id), globalId);
    if (r.parent_local_id != null) {
      parentBackfill.push({ global_id: globalId, parent_local_id: r.parent_local_id });
    }
  }
  for (const pb of parentBackfill) {
    const parentGid = localToGlobal.get(String(pb.parent_local_id));
    if (parentGid != null) updateParent.run(parentGid, pb.global_id);
  }
}

/** @param {Map<string, string>} pathToBlob */
function pathsByBlob(pathToBlob) {
  /** @type {Map<string, string[]>} */
  const blobToPaths = new Map();
  for (const [p, h] of pathToBlob) {
    const list = blobToPaths.get(h) || [];
    list.push(p);
    blobToPaths.set(h, list);
  }
  return blobToPaths;
}

/**
 * Replace the edges of one materialized path, binding them against
 * `snapshot` (and the reader's moniker targets) as a full build does. A path
 * no longer in the snapshot has no symbols and therefore no edges.
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {ReturnType<typeof createLedgerRowReader>} ledgerRows
 * @param {Map<string, string>} snapshot
 * @param {Map<string, string[]>} blobToPaths
 * @param {string} onlyPath
 */
function materializePathEdges(viewDb, ledgerRows, snapshot, blobToPaths, onlyPath) {
  const content_hash = snapshot.get(onlyPath);
  if (!content_hash) return;

  viewDb.prepare(
    "DELETE FROM edges WHERE from_global_id IN (SELECT global_id FROM symbols WHERE repo_rel_path = ?)",
  ).run(onlyPath);
  const edgeInsert = prepareViewEdgeInsert(viewDb);
  const lookupGlobal = viewDb.prepare(
    "SELECT global_id FROM symbols WHERE repo_rel_path = ? AND local_id = ?",
  );
  /** @type {Map<string, number>} */
  const localToGlobal = new Map();
  for (const row of /** @type {Array<{ local_id: number, global_id: number }>} */ (
    viewDb.prepare("SELECT local_id, global_id FROM symbols WHERE repo_rel_path = ?").all(onlyPath)
  )) {
    localToGlobal.set(String(row.local_id), row.global_id);
  }

  const edgeRows = /** @type {any[]} */ (ledgerRows.readEdges(content_hash, onlyPath));
  for (const r of edgeRows) {
    const fromGid = localToGlobal.get(String(r.from_local_id));
    if (fromGid == null) continue;
    let toGid = null;
    if (r.to_content_hash && r.to_local_id != null) {
      const preferred = edgeTargetPath(r, blobToPaths, snapshot, onlyPath);
      if (preferred != null) {
        const targetLocalId = r.to_content_hash === content_hash
          ? r.to_local_id
          : ledgerRows.targetLocalId(r.to_content_hash, preferred, r.source, r.to_local_id);
        // An unmapped merged target (null) stays unresolved for name resolution.
        if (targetLocalId != null && preferred === onlyPath) {
          const fresh = localToGlobal.get(String(targetLocalId));
          if (fresh != null) toGid = fresh;
        } else if (targetLocalId != null) {
          const existing = /** @type {{ global_id: number } | undefined} */ (
            lookupGlobal.get(preferred, targetLocalId)
          );
          if (existing) toGid = existing.global_id;
        }
      }
    }
    edgeInsert.run(
      fromGid,
      toGid,
      r.to_name,
      r.to_module ?? null,
      r.to_external_id ?? null,
      r.external_descriptor ?? null,
      r.source || "treesitter",
      r.kind,
      onlyPath,
      r.range_start,
      r.range_end,
      r.range_start_line,
      r.range_end_line,
      r.confidence,
    );
  }
}

// ============================================================================
// Meta writes
// ============================================================================

/**
 * Write a ViewMeta into the view's meta key/value table. Null-valued
 * fields are deleted (not stored as "") so View.meta reads cleanly.
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {ViewMeta} meta
 */
function writeMeta(viewDb, meta) {
  const set = viewDb.prepare(
    "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const del = viewDb.prepare("DELETE FROM meta WHERE key = ?");
  /**
   * @param {string} key
   * @param {string | null | undefined} value
   */
  const put = (key, value) => {
    if (value == null) del.run(key);
    else set.run(key, value);
  };
  put("schema_version", String(meta.schema_version));
  put("branch", meta.branch);
  put("parent_branch", meta.parent_branch ?? null);
  put("parent_seq", meta.parent_seq != null ? String(meta.parent_seq) : null);
  put("ledger_seq", String(meta.ledger_seq));
  put("layer_revision", String(meta.layer_revision));
  put("layer_row_count", meta.layer_row_count != null ? String(meta.layer_row_count) : null);
  put("view_fingerprint", meta.view_fingerprint);
  put("git_oid", meta.git_oid ?? null);
  put("built_at", meta.built_at);
  put(
    "warmed_for_files",
    meta.warmed_for_files ? JSON.stringify(meta.warmed_for_files) : null,
  );
  put(
    "prefetched_symbols",
    meta.prefetched_symbols != null ? String(meta.prefetched_symbols) : null,
  );
  put(
    "prefetched_edges",
    meta.prefetched_edges != null ? String(meta.prefetched_edges) : null,
  );
  put("repo_root", meta.repo_root ?? null);
  put("layer_merge", meta.layer_merge === true ? "on" : "off");
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {{ force?: boolean }} [opts]
 */
function refreshGraphDerivedStateIfChanged(viewDb, opts = {}) {
  const nextSignature = graphDerivedInputSignature(viewDb);
  const previousSignature = opts.force ? null : readMetaValue(viewDb, GRAPH_DERIVED_SIGNATURE_META_KEY);
  if (nextSignature && nextSignature === previousSignature && graphDerivedStateLooksCurrent(viewDb)) {
    return { skipped: true, signature: nextSignature };
  }
  const result = refreshGraphDerivedState(viewDb);
  if (result.ok && nextSignature) {
    writeMetaValue(viewDb, GRAPH_DERIVED_SIGNATURE_META_KEY, nextSignature);
  }
  return { skipped: false, signature: nextSignature, result };
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {{ force?: boolean }} [opts]
 */
async function refreshTreeDerivedStateIfChanged(viewDb, opts = {}) {
  const nextSignature = treeDerivedInputSignature(viewDb);
  const previousSignature = opts.force ? null : readMetaValue(viewDb, TREE_DERIVED_SIGNATURE_META_KEY);
  if (nextSignature && nextSignature === previousSignature && treeDerivedStateLooksCurrent(viewDb)) {
    return { skipped: true, signature: nextSignature };
  }
  const result = await refreshTreeDerivedState(viewDb);
  if (result.ok && nextSignature) {
    writeMetaValue(viewDb, TREE_DERIVED_SIGNATURE_META_KEY, nextSignature);
  }
  return { skipped: false, signature: nextSignature, result };
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {{ force?: boolean, mode?: "off" | "deterministic" | "ml", maxSeeds?: number }} [opts]
 */
async function refreshTreeCompressionSnapshotIfChanged(viewDb, opts = {}) {
  const mode = normalizeTreeCompressionMode(opts.mode);
  if (mode === "off") {
    if (opts.force) writeMetaValue(viewDb, TREE_COMPRESSION_SIGNATURE_META_KEY, null);
    return { skipped: true, reason: "tree_compression_off" };
  }
  const nextSignature = treeCompressionInputSignature(viewDb);
  const previousSignature = opts.force ? null : readMetaValue(viewDb, TREE_COMPRESSION_SIGNATURE_META_KEY);
  if (nextSignature && nextSignature === previousSignature && treeCompressionSnapshotLooksCurrent(viewDb)) {
    return { skipped: true, signature: nextSignature };
  }
  const result = await refreshTreeCompressionSnapshot(viewDb, {
    maxSeeds: positiveIntOrNull(opts.maxSeeds) ?? undefined,
  });
  if (result.ok && nextSignature) {
    writeMetaValue(viewDb, TREE_COMPRESSION_SIGNATURE_META_KEY, nextSignature);
  }
  return { skipped: false, signature: nextSignature, result };
}

/**
 * Terminal "tree" progress event for the boot panel's tree bar. Folds the
 * tree-derived refresh and the compression-seed refresh into one outcome:
 * a failure in either surfaces as status "failed" with the error inline
 * (compression has no Node fallback, so a disabled native binary would
 * otherwise fail silently on every build).
 *
 * @param {{ skipped: boolean, result?: { ok: boolean, nodes?: number, error?: string } }} treeDerived
 * @param {{ skipped: boolean, reason?: string, result?: { ok: boolean, seedCount?: number, error?: string } }} treeCompression
 */
function treeRefreshOutcomeEvent(treeDerived, treeCompression) {
  const base = { phase: "tree", current: 2, total: 2 };
  const firstLine = (text) => String(text || "").split(/\r?\n/)[0].trim();
  if (treeDerived?.result && treeDerived.result.ok === false) {
    return { ...base, status: "failed", detail: `tree build failed: ${firstLine(treeDerived.result.error) || "unknown"}` };
  }
  if (treeCompression?.result && treeCompression.result.ok === false) {
    return { ...base, status: "failed", detail: `seeds failed: ${firstLine(treeCompression.result.error) || "unknown"}` };
  }
  const nodes = Number(treeDerived?.result?.nodes);
  const treePart = treeDerived?.skipped
    ? "tree up-to-date"
    : (Number.isFinite(nodes) && nodes > 0 ? `${nodes} nodes` : "tree built");
  const seedCount = Number(treeCompression?.result?.seedCount);
  const seedPart = treeCompression?.reason === "tree_compression_off"
    ? "seeds off"
    : treeCompression?.skipped
      ? "seeds current"
      : (Number.isFinite(seedCount) ? `${seedCount} seeds` : "seeds built");
  return { ...base, status: "ok", detail: `${treePart} · ${seedPart}` };
}

/**
 * Tree-derived rows and configured deterministic compression are required
 * parts of a materialized view, not best-effort telemetry. Refuse to write
 * the validity meta (or publish a staged database) when either refresh failed
 * or when its persisted rows do not satisfy the retrieval contract.
 *
 * ML labels are applied later by ParseEngine, so an ML build is validated here
 * through its required deterministic base and again at generation publication
 * after the model pass.
 *
 * @param {{
 *   db: import("better-sqlite3").Database,
 *   treeDerived: any,
 *   treeCompression: any,
 *   mode?: string | null,
 *   operation: string,
 * }} args
 */
function assertRequiredTreeMaterialization({ db, treeDerived, treeCompression, mode, operation }) {
  if (!treeDerived?.skipped && treeDerived?.result?.ok !== true) {
    throw new Error(`${operation}: required tree-derived refresh failed: ${treeDerived?.result?.error || "unknown error"}`);
  }
  const normalizedMode = normalizeTreeCompressionMode(mode);
  if (normalizedMode !== "off" && !treeCompression?.skipped && treeCompression?.result?.ok !== true) {
    throw new Error(`${operation}: required tree-compression refresh failed: ${treeCompression?.result?.error || "unknown error"}`);
  }
  const materialization = inspectViewMaterialization(db, {
    treeCompressionMode: normalizedMode === "off" ? "off" : "deterministic",
  });
  if (!materialization.ok) {
    throw new Error(`${operation}: required tree materialization is invalid (${materialization.reason || "unknown"})`);
  }
}

/**
 * Recover/checkpoint the old canonical family before replacing its primary
 * file. A surviving WAL or journal belongs to the old database and must never
 * be allowed to attach to the freshly staged database after the rename.
 *
 * @param {string} outPath
 */
export function prepareCanonicalViewForReplacement(outPath) {
  if (sqliteSidecars(outPath).length === 0) return;
  let existing;
  let corrupt = false;
  try {
    existing = new Database(outPath, { fileMustExist: true });
    existing.pragma("busy_timeout = 5000");
    const checkpoint = existing.pragma("wal_checkpoint(TRUNCATE)");
    const busy = Array.isArray(checkpoint) ? Number(checkpoint[0]?.busy || 0) : 0;
    if (busy !== 0) {
      throw new Error(`ViewBuilder.buildFrom: existing view checkpoint remained busy (${busy})`);
    }
  } catch (error) {
    // The replacement has already been staged and closed by the caller.
    // An irrecoverably invalid cache cannot checkpoint; detach its obsolete
    // family so it cannot contaminate the replacement. Lock contention and
    // I/O/permission failures are not evidence of corruption and must fail
    // closed, retaining the current generation for its readers.
    if (error?.code !== "SQLITE_NOTADB" && error?.code !== "SQLITE_CORRUPT") throw error;
    corrupt = true;
  } finally {
    existing?.close();
  }
  // A successful TRUNCATE checkpoint proves the old WAL contains no frames
  // needed by the primary database. SQLite can nevertheless leave an empty
  // WAL and its shared-memory file behind while another readonly handle is
  // open in this process. Detach those old-family names before the atomic
  // primary-file replacement; on platforms that prohibit unlinking an open
  // sidecar this throws and preserves the prior canonical view.
  for (const suffix of corrupt ? ["-wal", "-shm", "-journal"] : ["-wal", "-shm"]) {
    try {
      fs.unlinkSync(outPath + suffix);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new Error(`ViewBuilder.buildFrom: failed to detach existing SQLite sidecar ${outPath + suffix}: ${error?.message || error}`);
      }
    }
  }
  const sidecars = sqliteSidecars(outPath);
  if (sidecars.length > 0) {
    throw new Error(`ViewBuilder.buildFrom: existing view retained SQLite sidecars: ${sidecars.join(", ")}`);
  }
}

function positiveIntOrNull(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {string} key
 */
function readMetaValue(viewDb, key) {
  const row = viewDb.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return typeof row?.value === "string" ? row.value : null;
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 * @param {string} key
 * @param {string | null | undefined} value
 */
function writeMetaValue(viewDb, key, value) {
  if (value == null) {
    viewDb.prepare("DELETE FROM meta WHERE key = ?").run(key);
    return;
  }
  viewDb.prepare(
    "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 */
function graphDerivedStateLooksCurrent(viewDb) {
  try {
    const symbols = viewDb.prepare("SELECT COUNT(*) AS cnt FROM symbols").get();
    const centrality = viewDb.prepare("SELECT COUNT(*) AS cnt FROM symbol_centrality").get();
    const latest = viewDb.prepare(
      "SELECT status FROM derived_state_runs WHERE kind = 'graph-derived' ORDER BY id DESC LIMIT 1",
    ).get();
    return Number(symbols?.cnt || 0) === Number(centrality?.cnt || 0)
      && String(latest?.status || "") === "ok";
  } catch {
    return false;
  }
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 */
function treeDerivedStateLooksCurrent(viewDb) {
  try {
    const symbols = viewDb.prepare("SELECT COUNT(*) AS cnt FROM symbols").get();
    const treeSymbols = viewDb.prepare("SELECT COUNT(*) AS cnt FROM atlas_tree_nodes WHERE symbol_ref IS NOT NULL").get();
    const scopeSymbols = viewDb.prepare("SELECT COUNT(*) AS cnt FROM atlas_tree_scope_symbol_files").get();
    const treeFiles = viewDb.prepare("SELECT COUNT(*) AS cnt FROM atlas_tree_nodes WHERE kind = 'file'").get();
    const scopeFiles = viewDb.prepare("SELECT COUNT(*) AS cnt FROM atlas_tree_scope_nodes WHERE kind = 'file'").get();
    const root = viewDb.prepare("SELECT COUNT(*) AS cnt FROM atlas_tree_nodes WHERE node_id = 'root'").get();
    const latest = viewDb.prepare(
      "SELECT status FROM derived_state_runs WHERE kind = 'tree-derived' ORDER BY id DESC LIMIT 1",
    ).get();
    return Number(symbols?.cnt || 0) === Number(treeSymbols?.cnt || 0)
      && Number(treeSymbols?.cnt || 0) === Number(scopeSymbols?.cnt || 0)
      && Number(treeFiles?.cnt || 0) === Number(scopeFiles?.cnt || 0)
      && Number(root?.cnt || 0) === 1
      && String(latest?.status || "") === "ok";
  } catch {
    return false;
  }
}

/**
 * @param {import("better-sqlite3").Database} viewDb
 */
function treeCompressionSnapshotLooksCurrent(viewDb) {
  try {
    const latest = viewDb.prepare(
      "SELECT status FROM derived_state_runs WHERE kind = 'tree-compression-snapshot' ORDER BY id DESC LIMIT 1",
    ).get();
    const snapshot = viewDb.prepare(
      "SELECT id, summary_json AS summaryJson FROM atlas_tree_compression_snapshots ORDER BY id DESC LIMIT 1",
    ).get();
    const seeds = snapshot
      ? viewDb.prepare(
        "SELECT COUNT(*) AS cnt FROM atlas_tree_compression_seeds WHERE snapshot_id = ?",
      ).get(snapshot.id)
      : null;
    return (Number(seeds?.cnt || 0) > 0 || treeCompressionSnapshotIsValidEmpty(viewDb, snapshot))
      && String(latest?.status || "") === "ok";
  } catch {
    return false;
  }
}

// ============================================================================
// Neighborhood prefetch (3.4 active warming)
// ============================================================================

/**
 * Walk the symbol neighborhood around hint.paths to prime the OS page
 * cache for the worker that will mount this view next. Reading the rows
 * is the whole point — the returned counts are observational.
 *
 * The view contents are NOT modified; the 3.3 rebuildable-from-ledger
 * invariant is preserved.
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {BuildHint} hint
 * @returns {{ symbols: number, edges: number }}
 */
function runPrefetch(viewDb, hint) {
  const rawPaths = Array.isArray(hint?.paths) ? hint.paths : [];
  const paths = rawPaths.filter((p) => typeof p === "string" && isCanonicalRepoPath(p));
  if (paths.length === 0) return { symbols: 0, edges: 0 };

  const depth = Math.max(1, Math.min(Number.isInteger(hint.depth) ? /** @type {number} */ (hint.depth) : 2, 4));
  const maxSymbols = Math.max(1, Math.min(Number.isInteger(hint.maxSymbols) ? /** @type {number} */ (hint.maxSymbols) : 500, 5000));

  const seedStmt = viewDb.prepare("SELECT global_id FROM symbols WHERE repo_rel_path = ?");
  const neighborStmt = viewDb.prepare(
    "SELECT from_global_id, to_global_id FROM edges WHERE from_global_id = ? OR to_global_id = ?",
  );

  /** @type {Set<number>} */
  const visited = new Set();
  /** @type {number[]} */
  let frontier = [];

  seedLoop: for (const p of paths) {
    for (const r of /** @type {Iterable<any>} */ (seedStmt.iterate(p))) {
      const gid = Number(r.global_id);
      if (visited.has(gid)) continue;
      visited.add(gid);
      frontier.push(gid);
      if (visited.size >= maxSymbols) break seedLoop;
    }
  }

  let edges = 0;
  for (let hop = 0; hop < depth && frontier.length > 0 && visited.size < maxSymbols; hop++) {
    /** @type {number[]} */
    const next = [];
    hopLoop: for (const gid of frontier) {
      for (const e of /** @type {Iterable<any>} */ (neighborStmt.iterate(gid, gid))) {
        edges++;
        const other = e.from_global_id === gid ? e.to_global_id : e.from_global_id;
        if (other == null) continue;
        if (visited.has(other)) continue;
        visited.add(other);
        next.push(other);
        if (visited.size >= maxSymbols) break hopLoop;
      }
    }
    frontier = next;
  }

  return { symbols: visited.size, edges };
}

/**
 * Read the current path_to_blob map out of a view DB. Used by the
 * incremental-apply path to feed the resolver after entries are
 * applied.
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @returns {Map<string, string>}
 */
function readPathToBlobMap(viewDb) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const rows = /** @type {any[]} */ (
    viewDb.prepare("SELECT repo_rel_path, content_hash FROM path_to_blob").all()
  );
  for (const r of rows) out.set(r.repo_rel_path, r.content_hash);
  return out;
}

/**
 * Resolver pass — runs after edge materialization. Reads every
 * unresolved edge (to_global_id IS NULL), resolves through the native
 * resolver, and writes back the resulting to_global_id + confidence updates inside a
 * single transaction.
 *
 * Idempotent: re-running on a view that's already been resolved is a
 * no-op (no unresolved edges remain to bind).
 *
 * @param {import("better-sqlite3").Database} viewDb
 * @param {Map<string, string>} pathToBlob
 */
async function runResolverPass(viewDb, pathToBlob) {
  // Pull every symbol — feeds the global name index.
  const allSymbols = /** @type {any[]} */ (
    viewDb.prepare(
      "SELECT global_id, content_hash, local_id, repo_rel_path, kind, name, qualified_name, signature_text FROM symbols",
    ).all()
  );

  // Pull every import edge. The resolver builds the per-file ImportContext
  // from those with a module; module-less bindings (PHP `use` without a
  // composer map, bare Rust paths) still name an owner it treats as evidence.
  const importEdges = /** @type {any[]} */ (
    viewDb.prepare(
      `SELECT e.repo_rel_path, e.to_name, e.to_module, e.kind, e.confidence, s.lang
       FROM edges e
       JOIN symbols s ON s.global_id = e.from_global_id
       WHERE e.kind = 'imports'`,
    ).all()
  );

  // Pull every unresolved edge so the resolver can try to bind it.
  // ROWID is implicit in SQLite — used to UPDATE the right row later.
  //
  // Edges already bound by SCIP (source='scip' OR to_external_id IS NOT NULL)
  // are deliberately skipped: SCIP is compiler-precise, so the heuristic
  // resolver must not second-guess it (and must not rebind a SCIP external
  // moniker to a same-named in-repo symbol).
  const unresolvedRows = /** @type {any[]} */ (
    viewDb.prepare(
      // JOIN symbols so each edge carries the language of its source
      // file. The resolver dispatches per-language adapters using this.
      `SELECT e.ROWID AS edge_rowid, e.from_global_id, e.repo_rel_path,
              e.to_name, e.to_module, e.kind, s.lang
       FROM edges e
       JOIN symbols s ON s.global_id = e.from_global_id
       WHERE e.to_global_id IS NULL
         AND e.to_external_id IS NULL
         AND e.source = 'treesitter'`,
    ).all()
  );
  if (unresolvedRows.length === 0) return;

  const resolutions = await resolveEdgesForView({
    allSymbols,
    importEdges,
    pathToBlob,
    unresolved: unresolvedRows,
  });

  const update = viewDb.prepare(
    "UPDATE edges SET to_global_id = ?, confidence = ? WHERE ROWID = ?",
  );
  const txn = viewDb.transaction(() => {
    for (const r of resolutions) {
      if (r.to_global_id != null) {
        update.run(r.to_global_id, r.confidence, r.edge_rowid);
      } else {
        // Update confidence to reflect "unresolved" even though
        // to_global_id stays NULL.
        update.run(null, r.confidence, r.edge_rowid);
      }
    }
  });
  txn();
}

/**
 * Resolve edges in the native Atlas resolver. Resolution is native-only:
 * the same binary already owns parsing, so an unusable binary fails the
 * build instead of degrading to a second implementation. Native results
 * arrive camelCase; the write-back reads snake_case rows.
 *
 * @param {{ allSymbols: any[], importEdges: any[], pathToBlob: Map<string, string>, unresolved: any[] }} input
 * @returns {Promise<Array<{ edge_rowid: number, to_global_id: number | null, confidence: number }>>}
 */
async function resolveEdgesForView(input) {
  if (!nativeBinaries.shouldUse("atlas")) {
    throw new Error("ATLAS native resolver unavailable: the Atlas binary is required to build views");
  }
  const result = await runAtlasNativeMethodAsync(ATLAS_NATIVE_RESOLVE_EDGES_METHOD, {
    allSymbols: input.allSymbols,
    importEdges: input.importEdges,
    pathToBlob: Object.fromEntries(input.pathToBlob),
    unresolved: input.unresolved,
  });
  if (!Array.isArray(result)) {
    throw new Error("ATLAS native resolve-edges returned a non-array result");
  }
  return result.map((r) => ({
    edge_rowid: Number(r.edgeRowid ?? r.edge_rowid),
    to_global_id: r.toGlobalId ?? r.to_global_id ?? null,
    confidence: Number(r.confidence ?? 0),
  }));
}
