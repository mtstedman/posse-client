// @ts-check
//
// SCIP ingester. Reads a `.scip` file from disk (or accepts an in-memory
// buffer), decodes it, derives ATLAS SymbolRow/EdgeRow per document, and
// pushes them through Ledger.ingestBlob alongside a `scip_indexes`
// bookkeeping row.
//
// Idempotent: re-ingesting the same .scip (matching scheme, indexer_version,
// fileset_hash, config_hash, deps_hash) short-circuits and returns
// `{ skipped: true }`. The caller decides whether that's worth emitting.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ATLAS_SOURCE_LANGUAGE_ORDER } from "../../../../../catalog/atlas.js";
import { decodeScipIndex } from "./decode.js";
import { scipIndexToRowsBatchedNative, scipIndexToRowsNative } from "./native-rows.js";
import { ATLAS_SCIP_ROWS_SPEC_VERSION, normalizeLangFromScip } from "./to-rows.js";
import { sha256Hex } from "../hash.js";
import { normalizeRepoPath, repoRelativeFromAbsolute } from "../paths.js";
import { languageForPath } from "../parse/language-buckets.js";
import {
  inspectSampleForMinified,
  excludedFromSourceIndex, repositoryIndexExclusions,
  isLikelyMinifiedPath,
  MINIFIED_SAMPLE_BYTES,
  shouldInspectSourceForMinification,
} from "../parser/index-filters.js";
import { scipBasenameSourceLanguages } from "../scip-progress.js";
import { getCurrentGitHeadAsync } from "../../../../integrations/functions/atlas/shared.js";

/** @typedef {import("../../../classes/v2/Ledger.js").Ledger} Ledger */

/**
 * @typedef {Object} ScipIngestResult
 * @property {boolean} skipped              True when the bookkeeping row already existed.
 * @property {number} documents_ingested
 * @property {number} documents_failed
 * @property {number} documents_skipped
 * @property {number} [documents_missing_text]   Docs whose source no longer exists on disk (stale-.scip drift).
 * @property {number} [documents_range_clamped]  Docs whose source changed under the index (drift).
 * @property {boolean} [stale_scip]              True when missing_text drift was observed; restage, don't re-ingest.
 * @property {number} blobs_reused
 * @property {number} external_symbols
 * @property {string[]} covered_content_hashes  Hashes of every blob SCIP touched.
 * @property {Array<{ repo_rel_path: string, content_hash: string, reason: string }>} [failed_documents]
 *   Documents this intake did not durably record. A caller that publishes an
 *   acknowledgement receipt must exclude these: the run continues past a
 *   per-document failure, so a non-throwing intake is not proof of coverage.
 * @property {number} ledger_entries_appended
 * @property {string} scheme
 * @property {string} fileset_hash
 * @property {number | null} scip_index_id
 * @property {"complete" | "partial"} status
 */

/**
 * Combine the caller's config hash with the SCIP→rows spec version. A version
 * bump changes this value, so `findScipIndexId` no longer matches the prior
 * record (forcing a re-ingest) and `ingestBlobLayer` writes a fresh layer that
 * supersedes the stale one.
 * @param {string | undefined} configHash
 * @param {string} rowsSpecVersion
 * @returns {string}
 */
function scipRowsConfigHash(configHash, rowsSpecVersion) {
  const base = String(configHash || "");
  const tag = `scip-rows@${String(rowsSpecVersion || "")}`;
  return base ? `${base} ${tag}` : tag;
}

/**
 * @param {{
 *   ledger: Ledger,
 *   scipPath?: string,
 *   bytes?: Buffer | Uint8Array,
 *   repoRoot: string,
 *   configHash?: string,
 *   depsHash?: string,
 *   producedAt?: string | null,
 *   onEvent?: (event: { kind: string, [k: string]: any }) => void,
 *   onDocumentsPrepared?: (coverage: { documents: Array<{ repo_rel_path: string, content_hash: string }>, source_languages: string[] }) => Promise<void> | void,
 *   onDocumentCommitted?: (document: { repo_rel_path: string, content_hash: string, lang: string }) => Promise<void> | void,
 *   expectedContentHashes?: Record<string, string> | null,
 *   force?: boolean,
 *   forceIfMissing?: boolean,
 *   branch?: string | null,
 *   appendLedgerEntries?: boolean,
 *   shouldAppendPathDelta?: ((document: { repo_rel_path: string, byte_size: number }) => boolean) | null,
 *   layerOnly?: boolean,
 *   rowsSpecVersion?: string,
 * }} args
 * @returns {Promise<ScipIngestResult>}
 */
export async function ingestScipFile({
  ledger,
  scipPath,
  bytes,
  repoRoot,
  configHash,
  depsHash,
  producedAt = null,
  onEvent,
  onDocumentsPrepared,
  onDocumentCommitted,
  expectedContentHashes = null,
  force = false,
  forceIfMissing = false,
  branch = null,
  appendLedgerEntries = true,
  shouldAppendPathDelta = null,
  layerOnly = false,
  rowsSpecVersion = ATLAS_SCIP_ROWS_SPEC_VERSION,
}) {
  if (!ledger) throw new TypeError("ingestScipFile: ledger is required");
  if (!repoRoot) throw new TypeError("ingestScipFile: repoRoot is required");
  // Fold the SCIP→rows spec version into config_hash so a transformation change
  // invalidates already-ingested indexes/layers and forces a re-ingest. config_hash
  // is otherwise unused by callers, so it is a safe carrier.
  const effectiveConfigHash = scipRowsConfigHash(configHash, rowsSpecVersion);

  const ingestStartedAtMs = Date.now();
  /** @type {Buffer | undefined} */
  let buf = bytes ? Buffer.from(bytes) : undefined;
  let effectiveProducedAt = producedAt;
  if (!buf) {
    if (!scipPath) throw new TypeError("ingestScipFile: scipPath or bytes is required");
    buf = await fs.promises.readFile(scipPath);
    if (effectiveProducedAt == null) {
      try { effectiveProducedAt = (await fs.promises.stat(scipPath)).mtime.toISOString(); }
      catch { effectiveProducedAt = null; }
    }
  }

  // Cheap pre-decode skip: byte-identical input already ingested at the same
  // repo head means the whole decode/hydrate/native-rows pipeline (the
  // dominant ingest cost) would only rediscover today's fileset-hash skip.
  // Head equality bounds staleness — a commit misses here and re-derives
  // through the full pipeline, which backfills the key for the next boot.
  // The git head resolves LAZILY: the spawn only happens once a candidate
  // row exists, so fresh ledgers and restaged bytes never pay it before
  // `ingest.started` (the boot intake overlaps tree-sitter parse — an
  // unconditional spawn here visibly delayed the intake start).
  // Plain `force` (reparse) bypasses; `forceIfMissing` treats a match as
  // "present", mirroring the effectiveForce semantics below.
  const bytesHash = sha256Hex(buf);
  let currentHead = null;
  let currentHeadResolved = false;
  const resolveCurrentHead = async () => {
    if (!currentHeadResolved) {
      currentHeadResolved = true;
      try { currentHead = (await getCurrentGitHeadAsync(repoRoot)) || null; } catch { currentHead = null; }
    }
    return currentHead;
  };
  const basenameLanguage = scipPath
    ? path.basename(String(scipPath), ".scip").toLowerCase() || null
    : null;
  const basenameSourceLanguages = scipBasenameSourceLanguages(scipPath || "");
  const allowBytesSkip = typeof onDocumentsPrepared !== "function"
    && typeof onDocumentCommitted !== "function"
    && !(force === true && forceIfMissing !== true);
  if (allowBytesSkip && typeof ledger.findScipIndexByBytesHash === "function") {
    const bytesMatch = ledger.findScipIndexByBytesHash({
      scip_bytes_hash: bytesHash,
      config_hash: effectiveConfigHash,
      deps_hash: depsHash || "",
    });
    if (bytesMatch && bytesMatch.ingested_head && bytesMatch.ingested_head === await resolveCurrentHead()) {
      emit(onEvent, {
        kind: "atlas.scip.ingest.skipped",
        scheme: null,
        language: basenameLanguage,
        source_languages: basenameSourceLanguages,
        reason: "bytes_match",
        scip_bytes_hash: bytesHash,
        fileset_hash: "",
      });
      return {
        skipped: true,
        documents_ingested: 0,
        documents_failed: 0,
        documents_skipped: 0,
        blobs_reused: 0,
        external_symbols: 0,
        covered_content_hashes: [],
        failed_documents: [],
        ledger_entries_appended: 0,
        scheme: "",
        fileset_hash: "",
        scip_index_id: bytesMatch.id,
        status: "complete",
      };
    }
  }

  emit(onEvent, {
    kind: "atlas.scip.ingest.progress",
    phase: "decode",
    language: basenameLanguage,
    source_languages: basenameSourceLanguages,
    byte_size: buf.byteLength ?? buf.length ?? 0,
    elapsed_ms: Date.now() - ingestStartedAtMs,
  });
  const decodeStartedAtMs = Date.now();
  let index;
  try {
    index = decodeScipIndex(buf);
  } catch (err) {
    return handleScipIndexDecodeFailure({ buf, err, onEvent, scipPath });
  }
  const decodeMs = Date.now() - decodeStartedAtMs;
  const scheme = inferSchemeFromIndex(index);
  if (!scheme) {
    throw new RangeError("ingestScipFile: Metadata.ToolInfo.name is required when no SCIP symbol scheme can be inferred");
  }
  // Derive a single canonical `language` tag for indexer diagnostics.
  // SCIP `scheme` is e.g. "scip-python", "scip-typescript", "scip-php" — the
  // suffix maps 1:1 to our atlas_scip_languages catalog. Display routing uses
  // source-language buckets below so scip-typescript can still distinguish JS
  // files from TS files.
  const language = String(scheme || "").replace(/^scip-/, "").toLowerCase() || null;

  // `started` fires post-decode (document totals are known) but BEFORE the
  // hydrate + native-rows work, so the UI gets counts while the expensive
  // phases run instead of after them. Language stats here derive from the
  // decoded document paths; they are recomputed from the native rows below
  // for the write loop.
  const decodedDocuments = Array.isArray(index.documents) ? index.documents : [];
  let sourceLanguages = collectSourceLanguages(decodedDocuments);
  let sourceLanguageTotals = collectSourceLanguageCounts(decodedDocuments);
  let sourceLanguageCurrent = zeroCountsFromTotals(sourceLanguageTotals);
  emit(onEvent, {
    kind: "atlas.scip.ingest.started",
    scheme,
    language,
    source_languages: sourceLanguages,
    source_language_current: { ...sourceLanguageCurrent },
    source_language_total: { ...sourceLanguageTotals },
    documents: decodedDocuments.length,
    current: 0,
    total: decodedDocuments.length,
    percent: 0,
  });
  if (!index.metadata.tool_info.name) {
    emit(onEvent, {
      kind: "atlas.scip.ingest.warning",
      scheme,
      language,
      reason: "missing_tool_name",
      message: `SCIP Metadata.ToolInfo.name is absent; using inferred scheme '${scheme}'`,
    });
  }
  if (!index.metadata.tool_info.version) {
    emit(onEvent, {
      kind: "atlas.scip.ingest.warning",
      scheme,
      language,
      reason: "missing_tool_version",
      message: "SCIP Metadata.ToolInfo.version is absent; using 'unknown'",
    });
  }

  const hydrateStartedAtMs = Date.now();
  const diskHydratedPaths = await prepareAndMutateDocumentText(index, repoRoot, { onEvent, scheme, language });
  const hydrateMs = Date.now() - hydrateStartedAtMs;
  emit(onEvent, {
    kind: "atlas.scip.ingest.progress",
    phase: "convert",
    scheme,
    language,
    source_languages: sourceLanguages,
    documents: decodedDocuments.length,
    decode_ms: decodeMs,
    hydrate_ms: hydrateMs,
    elapsed_ms: Date.now() - ingestStartedAtMs,
  });
  const convertStartedAtMs = Date.now();
  const intakeMode = String(process.env.POSSE_ATLAS_SCIP_INTAKE_MODE || "batched").trim().toLowerCase();
  const nativeRows = intakeMode === "batched"
    ? await scipIndexToRowsBatchedNative({
        index,
        batchSize: Number(process.env.POSSE_ATLAS_SCIP_BATCH_SIZE || 32),
      })
    : await scipIndexToRowsNative({ index });
  const convertMs = Date.now() - convertStartedAtMs;
  const rowDocuments = normalizeNativeRowDocuments(nativeRows?.documents);
  assertNativeRowsCarryDefinitionMonikers(rowDocuments, rowsSpecVersion);
  skipRangeDriftedDiskDocuments(rowDocuments, diskHydratedPaths);
  if (expectedContentHashes && typeof expectedContentHashes === "object") {
    for (const document of rowDocuments) {
      const expected = String(expectedContentHashes[document?.repo_rel_path] || "");
      if (!expected || expected === String(document?.content_hash || "")) continue;
      document.skip_reason = "content_hash_mismatch";
      document.skip_message = `SCIP batch source for ${document.repo_rel_path} changed before intake`;
    }
  }
  const totalDocuments = rowDocuments.length;
  sourceLanguages = collectSourceLanguages(rowDocuments);
  sourceLanguageTotals = collectSourceLanguageCounts(rowDocuments);
  sourceLanguageCurrent = zeroCountsFromTotals(sourceLanguageTotals);
  if (typeof onDocumentsPrepared === "function") {
    await onDocumentsPrepared({
      documents: rowDocuments
        .filter((document) => document?.repo_rel_path && document?.content_hash && !document?.skip_reason)
        .map((document) => ({
          repo_rel_path: String(document.repo_rel_path),
          content_hash: String(document.content_hash),
        })),
      source_languages: sourceLanguages,
    });
  }
  const filesetHash = String(nativeRows?.fileset_hash || nativeRows?.filesetHash || "");
  // The expensive pipeline is behind us — resolve the head now so the
  // bookkeeping row (or the fileset-skip backfill) records the cheap-skip key.
  await resolveCurrentHead();
  const indexerVersion = index.metadata.tool_info.version || "unknown";
  const toolName = index.metadata.tool_info.name || scheme;

  // Already ingested? recordScipIndex returns null when the bookkeeping
  // row's UNIQUE key matched — short-circuit the row work entirely.
  const langs = collectLangs(rowDocuments);
  resetCounts(sourceLanguageCurrent, sourceLanguageTotals);

  const indexRecord = {
    scheme,
    tool_name: toolName,
    indexer_version: indexerVersion,
    indexer_arguments: index.metadata.tool_info.arguments,
    project_root: index.metadata.project_root || repoRoot,
    langs,
    fileset_hash: filesetHash,
    config_hash: effectiveConfigHash,
    deps_hash: depsHash || "",
    document_count: totalDocuments,
    occurrence_count: nativeRowsNumber(nativeRows, "occurrence_count", "occurrenceCount"),
    external_symbol_count: index.external_symbols.length,
    produced_at: effectiveProducedAt,
    scip_bytes_hash: bytesHash,
    ingested_head: currentHead,
  };

  const existingIndexId = typeof ledger.findScipIndexId === "function"
    ? ledger.findScipIndexId({
        scheme,
        indexer_version: indexerVersion,
        fileset_hash: filesetHash,
        config_hash: effectiveConfigHash,
        deps_hash: depsHash || "",
      })
    : null;

  const stored = storedScipIndexDecision({
    existingRow: existingIndexId == null ? null : storedScipIndexRow(ledger, existingIndexId),
    rowDocuments,
    force,
    forceIfMissing,
  });
  const effectiveForce = stored.effectiveForce;

  if (stored.skip) {
    // Backfill the cheap-skip key: this row matched by fileset hash even
    // though the raw bytes (or recorded head) differ — a restaged-but-
    // content-identical index, or a pre-migration row. Next boot takes the
    // pre-decode path instead of re-deriving the fileset hash.
    if (typeof ledger.updateScipIndexBytesHash === "function") {
      ledger.updateScipIndexBytesHash(existingIndexId, {
        scip_bytes_hash: bytesHash,
        ingested_head: currentHead,
      });
    }
    emit(onEvent, {
      kind: "atlas.scip.ingest.skipped",
      scheme,
      language,
      source_languages: sourceLanguages,
      source_language_current: { ...sourceLanguageCurrent },
      source_language_total: { ...sourceLanguageTotals },
      fileset_hash: filesetHash,
    });
    if (typeof onDocumentCommitted === "function") {
      for (const document of rowDocuments) {
        if (!document?.repo_rel_path || !document?.content_hash || document?.skip_reason) continue;
        await onDocumentCommitted({
          repo_rel_path: String(document.repo_rel_path),
          content_hash: String(document.content_hash),
          lang: String(document.lang || sourceLanguageForDocument(document) || ""),
        });
      }
    }
    return {
      skipped: true,
      documents_ingested: 0,
      documents_failed: stored.failedDocuments.length,
      documents_skipped: 0,
      blobs_reused: 0,
      external_symbols: 0,
      covered_content_hashes: [],
      failed_documents: stored.failedDocuments,
      ledger_entries_appended: 0,
      scheme,
      fileset_hash: filesetHash,
      scip_index_id: existingIndexId,
      status: stored.status,
    };
  }

  /** @type {string[]} */
  const coveredHashes = [];
  /** @type {Array<{ repo_rel_path: string, content_hash: string, reason: string }>} */
  const failedDocuments = [];
  let documentsIngested = 0;
  let blobsReused = 0;
  let externalsBound = 0;
  let documentsFailed = 0;
  let documentsSkipped = 0;
  let ledgerEntriesAppended = 0;
  // Drift evidence: missing_text means the index references a file the tree
  // no longer has (moved/deleted since staging); range clamps mean the file
  // changed under the index. Either signals a stale .scip that needs a
  // restage, not a re-ingest.
  let documentsMissingText = 0;
  let documentsRangeClamped = 0;

  const appendBranch = appendLedgerEntries && branch ? String(branch) : "";
  let pathSnapshot = null;
  let pathSnapshotError = null;
  if (appendBranch) {
    try {
      pathSnapshot = ledger.pathSnapshotAt(appendBranch, ledger.headSeq(appendBranch));
    } catch (err) {
      pathSnapshotError = err;
      emit(onEvent, {
        kind: "atlas.scip.ingest.warning",
        scheme,
        language,
        source_languages: sourceLanguages,
        reason: "branch_snapshot_failed",
        message: `SCIP ingest could not read branch snapshot for '${appendBranch}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else if (appendLedgerEntries) {
    emit(onEvent, {
      kind: "atlas.scip.ingest.warning",
      scheme,
      language,
      source_languages: sourceLanguages,
      reason: "append_branch_missing",
      message: "SCIP ingest will not append ledger entries because no branch was provided",
    });
  }

  const writeStartedAtMs = Date.now();
  const writeResult = await runScipIngestWrite(ledger, async () => {
    if (pathSnapshotError) {
      // A failed branch-snapshot read fails every document identically, so
      // fail the run once up front instead of burning the whole document
      // loop (one thrown error + one failed event per document) on every
      // re-warm while the failure persists.
      documentsFailed = totalDocuments;
      for (const document of rowDocuments) {
        failedDocuments.push({
          repo_rel_path: String(document?.repo_rel_path || ""),
          content_hash: String(document?.content_hash || ""),
          reason: "branch_snapshot_failed",
        });
      }
      emit(onEvent, {
        kind: "atlas.scip.ingest.failed",
        scheme,
        language,
        source_languages: sourceLanguages,
        reason: "branch_snapshot_failed",
        message: `SCIP ingest cannot append to branch '${appendBranch}' because its snapshot could not be read: ` +
          `${pathSnapshotError instanceof Error ? pathSnapshotError.message : String(pathSnapshotError)}`,
      });
      const recordedId = ledger.recordScipIndex({
        ...indexRecord,
        documents_failed: documentsFailed,
        status: "partial",
        return_existing: effectiveForce,
      });
      return { status: "partial", recordedId };
    }
    const externalIdMap = bindNativeExternalMonikers(ledger, nativeRows, () => { externalsBound++; });

    // Throttle per-document progress to ~1% steps (min every 5 docs) so the
    // display can update a real % bar without flooding the event channel.
    const progressStep = Math.max(5, Math.floor(totalDocuments / 100) || 5);
    let documentsProcessed = 0;
    const advanceDocumentProgress = (document) => {
      documentsProcessed++;
      const docLang = sourceLanguageForDocument(document);
      if (docLang) {
        sourceLanguageCurrent[docLang] = (sourceLanguageCurrent[docLang] || 0) + 1;
      }
    };
    const emitDocumentProgress = () => {
      if (documentsProcessed === totalDocuments
          || documentsProcessed === 1
          || documentsProcessed % progressStep === 0) {
        emit(onEvent, {
          kind: "atlas.scip.ingest.progress",
          phase: "write",
          scheme,
          language,
          source_languages: sourceLanguages,
          source_language_current: { ...sourceLanguageCurrent },
          source_language_total: { ...sourceLanguageTotals },
          fileset_hash: filesetHash,
          current: documentsProcessed,
          total: totalDocuments,
          percent: totalDocuments > 0 ? (documentsProcessed / totalDocuments) * 100 : 0,
          documents_failed: documentsFailed,
          documents_skipped: documentsSkipped,
        });
      }
    };
    for (const document of rowDocuments) {
      const repoRelPath = document.repo_rel_path || "";
      try {
        if (!repoRelPath) {
          throw new RangeError(`SCIP document path is not canonical repo-relative: ${document.repo_rel_path || "(empty)"}`);
        }
        if (document.skip_reason === "minified_skip" || document.skip_reason === "generated_artifact_skip") {
          documentsSkipped++;
          advanceDocumentProgress(document);
          emitDocumentProgress();
          continue;
        }
        if (document.skip_reason) {
          throw new RangeError(document.skip_message || document.skip_reason);
        }
        if (!document.content_hash) {
          throw new RangeError("SCIP document has no text and could not be hydrated from disk");
        }
        if (document.range_clamp_count > 0) {
          documentsRangeClamped++;
          emit(onEvent, {
            kind: "atlas.scip.ingest.warning",
            scheme,
            language,
            source_languages: sourceLanguages,
            repo_rel_path: repoRelPath,
            reason: "range_clamped",
            message: `${document.range_clamp_count} SCIP occurrence range(s) exceeded the hydrated source bounds`,
          });
        }

        const byteSize = document.byte_size;
        const blobAlreadyPresent = ledger.hasBlob(document.content_hash);
        if (blobAlreadyPresent && effectiveForce) {
          // Reparse path: drop the prior (tree-sitter) ingest so the SCIP
          // rows take over for this blob.
          await ledger.reingestBlobWithBackend({ content_hash: document.content_hash });
        }

        const parseResult = bindNativeParseResult(document, externalIdMap);

        if (layerOnly && typeof ledger.ingestBlobLayer === "function") {
          // Layer cutover: SCIP always writes its own layer (incl. new blobs),
          // never the flat tables. The view merge combines it with tree-sitter.
          await ledger.ingestBlobLayer({
            content_hash: document.content_hash,
            lang: parseResult.lang,
            byte_size: byteSize,
            symbols: parseResult.symbols,
            edges: parseResult.edges,
            source: "scip",
            tool_version: indexerVersion,
            parser_spec_version: scheme,
            config_hash: effectiveConfigHash,
            deps_hash: depsHash || "",
            fileset_hash: filesetHash,
            metadata: document.metadata,
          });
          if (blobAlreadyPresent && !effectiveForce) blobsReused++;
          else documentsIngested++;
        } else if (blobAlreadyPresent && !effectiveForce) {
          if (typeof ledger.ingestBlobLayer === "function") {
            await ledger.ingestBlobLayer({
              content_hash: document.content_hash,
              lang: parseResult.lang,
              byte_size: byteSize,
              symbols: parseResult.symbols,
              edges: parseResult.edges,
              source: "scip",
              tool_version: indexerVersion,
              parser_spec_version: scheme,
              config_hash: effectiveConfigHash,
              deps_hash: depsHash || "",
              fileset_hash: filesetHash,
              metadata: document.metadata,
            });
          }
          if (typeof ledger.mergeBlobParseRows === "function") {
            await ledger.mergeBlobParseRows({
              content_hash: document.content_hash,
              lang: parseResult.lang,
              byte_size: byteSize,
              symbols: parseResult.symbols,
              edges: parseResult.edges,
            });
          }
          blobsReused++;
        } else {
          await ledger.ingestBlob({
            content_hash: document.content_hash,
            lang: parseResult.lang,
            byte_size: byteSize,
            symbols: parseResult.symbols,
            edges: parseResult.edges,
          });
          documentsIngested++;
        }
        coveredHashes.push(document.content_hash);
        // Per-document delta ownership: callers running SCIP beside another
        // path-delta writer (the layer-mode tree-sitter walk) veto appends
        // for paths that writer owns, while SCIP-only paths still land.
        const appendAllowed = typeof shouldAppendPathDelta !== "function"
          || shouldAppendPathDelta({ repo_rel_path: repoRelPath, byte_size: byteSize }) !== false;
        ledgerEntriesAppended += appendAllowed ? await appendDocumentDelta({
          ledger,
          branch: appendBranch,
          snapshot: pathSnapshot,
          repo_rel_path: repoRelPath,
          content_hash: document.content_hash,
        }) : 0;
        // Publish only after both the SCIP layer and its branch delta are
        // durable. Awaiting the ordered head is the document-level
        // backpressure point that prevents SCIP intake from outrunning ONNX.
        if (typeof onDocumentCommitted === "function") {
          await onDocumentCommitted({
            repo_rel_path: repoRelPath,
            content_hash: document.content_hash,
            lang: parseResult.lang,
          });
        }
      } catch (err) {
        documentsFailed++;
        const failReason = document.skip_reason || (!repoRelPath ? "path_not_canonical" : "parse_error");
        if (failReason === "missing_text") documentsMissingText++;
        if (failReason === "range_clamped") documentsRangeClamped++;
        // Named, per-document failure evidence. The loop deliberately
        // continues, so the run's own success flag cannot stand in for this
        // document's durability; an acknowledgement receipt must exclude it.
        failedDocuments.push({
          repo_rel_path: repoRelPath,
          content_hash: String(document?.content_hash || ""),
          reason: failReason,
        });
        emit(onEvent, {
          kind: "atlas.scip.ingest.failed",
          scheme,
          language,
          source_languages: sourceLanguages,
          repo_rel_path: repoRelPath,
          reason: failReason,
          message: err instanceof Error ? err.message : String(err),
        });
        // Continue on per-document failure — one bad document should never
        // poison the whole ingest run.
      }
      advanceDocumentProgress(document);
      emitDocumentProgress();
    }

    /** @type {"complete" | "partial"} */
    const status = documentsFailed === 0 ? "complete" : "partial";
    const recordedId = ledger.recordScipIndex({
      ...indexRecord,
      documents_failed: documentsFailed,
      status,
      return_existing: effectiveForce,
    });
    return { status, recordedId };
  });
  const status = /** @type {"complete" | "partial"} */ (writeResult.status);
  const recordedId = writeResult.recordedId;

  const staleScip = documentsMissingText > 0;
  emit(onEvent, {
    kind: "atlas.scip.ingest.completed",
    scheme,
    language,
    source_languages: sourceLanguages,
    source_language_current: { ...sourceLanguageCurrent },
    source_language_total: { ...sourceLanguageTotals },
    fileset_hash: filesetHash,
    documents_ingested: documentsIngested,
    documents_failed: documentsFailed,
    documents_skipped: documentsSkipped,
    documents_missing_text: documentsMissingText,
    documents_range_clamped: documentsRangeClamped,
    stale_scip: staleScip,
    blobs_reused: blobsReused,
    external_symbols: externalsBound,
    ledger_entries_appended: ledgerEntriesAppended,
    scip_index_id: recordedId,
    status,
    current: totalDocuments,
    total: totalDocuments,
    percent: 100,
    decode_ms: decodeMs,
    hydrate_ms: hydrateMs,
    convert_ms: convertMs,
    write_ms: Date.now() - writeStartedAtMs,
    elapsed_ms: Date.now() - ingestStartedAtMs,
  });

  return {
    skipped: false,
    documents_ingested: documentsIngested,
    documents_failed: documentsFailed,
    documents_skipped: documentsSkipped,
    documents_missing_text: documentsMissingText,
    documents_range_clamped: documentsRangeClamped,
    stale_scip: staleScip,
    blobs_reused: blobsReused,
    external_symbols: externalsBound,
    covered_content_hashes: coveredHashes,
    failed_documents: failedDocuments,
    ledger_entries_appended: ledgerEntriesAppended,
    scheme,
    fileset_hash: filesetHash,
    scip_index_id: recordedId,
    status,
  };
}

const SKIPPED_DOCUMENT_REASONS = new Set(["minified_skip", "generated_artifact_skip"]);

/**
 * Documents the rows themselves fail, before any ledger write: the checks the
 * write loop applies first, with the reasons it records.
 *
 * @param {Array<Record<string, any>>} rowDocuments
 * @returns {Array<{ repo_rel_path: string, content_hash: string, reason: string }>}
 */
function rowScipDocumentFailures(rowDocuments) {
  const failed = [];
  for (const document of Array.isArray(rowDocuments) ? rowDocuments : []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    const skipReason = document?.skip_reason ? String(document.skip_reason) : "";
    let reason = "";
    if (!repoRelPath) reason = skipReason || "path_not_canonical";
    else if (SKIPPED_DOCUMENT_REASONS.has(skipReason)) continue;
    else if (skipReason) reason = skipReason;
    else if (!document?.content_hash) reason = "parse_error";
    if (reason) failed.push({ repo_rel_path: repoRelPath, content_hash: String(document?.content_hash || ""), reason });
  }
  return failed;
}

/**
 * @param {any} ledger
 * @param {number} id
 */
function storedScipIndexRow(ledger, id) {
  const rows = typeof ledger.listScipIndexes === "function" ? ledger.listScipIndexes() : null;
  // A ledger without the listing keeps the earlier contract: a matched row is present.
  return (Array.isArray(rows) ? rows.find((row) => Number(row?.id) === Number(id)) : null)
    || { id, status: "complete", documents_failed: 0 };
}

/**
 * What an already recorded index identity means for this ingest. A complete
 * row is skipped (unless forced). A partial row is skipped only when this
 * artifact's own rows explain every failure it recorded, and then reports
 * those documents and `partial`, so no caller acknowledges them; failures the
 * rows cannot name came from the ledger write and are retried. `forceIfMissing`
 * treats only a complete row as present.
 *
 * @param {{ existingRow: any, rowDocuments: Array<Record<string, any>>, force?: boolean, forceIfMissing?: boolean }} args
 * @returns {{ skip: boolean, effectiveForce: boolean, status: "complete" | "partial", failedDocuments: Array<{ repo_rel_path: string, content_hash: string, reason: string }> }}
 */
function storedScipIndexDecision({ existingRow, rowDocuments, force = false, forceIfMissing = false }) {
  const retry = (effectiveForce) => ({ skip: false, effectiveForce, status: /** @type {"complete"} */ ("complete"), failedDocuments: [] });
  if (!existingRow) return retry(force === true);
  const storedFailed = String(existingRow.status || "") === "complete"
    ? 0
    : Math.max(0, Math.floor(Number(existingRow.documents_failed) || 0));
  const effectiveForce = force === true && !(forceIfMissing === true && storedFailed === 0);
  if (effectiveForce) return retry(true);
  if (storedFailed === 0) return { skip: true, effectiveForce: false, status: "complete", failedDocuments: [] };
  const failedDocuments = rowScipDocumentFailures(rowDocuments);
  if (failedDocuments.length < storedFailed) return retry(false);
  return { skip: true, effectiveForce: false, status: "partial", failedDocuments };
}

export const __testStoredScipIndexDecision = storedScipIndexDecision;

/**
 * Whether an ingest result's artifact reached the ledger. A decode failure
 * reports itself as a non-complete skip with no bookkeeping row: none of its
 * documents were recorded and it cannot say which. A short-circuited partial
 * row has its id and names its failed documents; the rest are recorded.
 *
 * @param {Record<string, any> | null | undefined} result
 */
export function scipIngestRecordedArtifact(result) {
  return !(result?.skipped === true
    && result?.status !== "complete"
    && !Number.isSafeInteger(result?.scip_index_id));
}

/**
 * Run the SCIP ledger write section.
 *
 * Atomicity boundary: the ledger's native writes (append / ingestBlob /
 * ingestBlobLayer / mergeBlobParseRows / reingestBlobWithBackend) commit
 * per-operation inside the persistent worker's own connection — they were
 * never transactional with this Node connection, so no db.transaction wraps
 * the document loop. In-process bookkeeping (recordScipIndex,
 * upsertExternalSymbol, updateScipIndexBytesHash) commits individually too;
 * an interrupted ingest re-runs idempotently on the next warm.
 *
 * @template T
 * @param {Ledger} _ledger
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
async function runScipIngestWrite(_ledger, fn) {
  // Each native Ledger mutation already acquires this database's SQLite gate.
  // Holding the same non-reentrant gate around the whole ingest would deadlock
  // as soon as the first native mutation attempted to enter it.
  return await fn();
}

/**
 * @param {{
 *   ledger: Ledger,
 *   branch: string,
 *   snapshot: Map<string, string | null> | null,
 *   repo_rel_path: string,
 *   content_hash: string,
 * }} args
 * @returns {Promise<number>}
 */
async function appendDocumentDelta({ ledger, branch, snapshot, repo_rel_path, content_hash }) {
  if (!branch || !snapshot) return 0;
  const before = snapshot.get(repo_rel_path) || null;
  if (before === content_hash) return 0;
  await ledger.append({
    branch,
    op: before ? "modify" : "add",
    repo_rel_path,
    before_content_hash: before,
    after_content_hash: content_hash,
  });
  snapshot.set(repo_rel_path, content_hash);
  return 1;
}

/**
 * @param {{ buf: Buffer, err: unknown, onEvent?: (event: { kind: string, [k: string]: any }) => void, scipPath?: string }} args
 * @returns {ScipIngestResult}
 */
function handleScipIndexDecodeFailure({ buf, err, onEvent, scipPath }) {
  const message = err instanceof Error ? err.message : String(err);
  const filesetHash = sha256Hex(buf);
  emit(onEvent, {
    kind: "atlas.scip.ingest.warning",
    scheme: "unknown",
    language: null,
    reason: "scip_decode_error",
    message: `SCIP index decode failed${scipPath ? ` for ${path.basename(scipPath)}` : ""}: ${message}`,
    fileset_hash: filesetHash,
    scip_path: scipPath || null,
  });
  emit(onEvent, {
    kind: "atlas.scip.ingest.skipped",
    scheme: "unknown",
    language: null,
    reason: "scip_decode_error",
    fileset_hash: filesetHash,
    scip_path: scipPath || null,
  });
  return {
    skipped: true,
    documents_ingested: 0,
    documents_failed: 1,
    documents_skipped: 0,
    blobs_reused: 0,
    external_symbols: 0,
    covered_content_hashes: [],
    failed_documents: [],
    ledger_entries_appended: 0,
    scheme: "unknown",
    fileset_hash: filesetHash,
    scip_index_id: null,
    status: "partial",
  };
}

/**
 * Normalize document paths and hydrate / validate source bytes before the
 * cache computes content hashes. This intentionally mutates the decoded
 * SCIP Index in-place; the index is single-use for each ingest. Real SCIP
 * indexers usually omit Document.text; in that case, resolve the source from
 * disk so content hashes match the normal tree-sitter warmer path. When
 * embedded text is present but disagrees with the current on-disk bytes, mark
 * the document as stale so it is skipped rather than attributed to the wrong
 * file version.
 *
 * @param {import("./decode.js").ScipIndex} index
 * @param {string} repoRoot
 * @param {{ onEvent?: ((event: { kind: string, [k: string]: any }) => void) | null, scheme?: string | null, language?: string | null }} [opts]
 * @returns {Promise<Set<string>>} Repo-relative paths whose text was read from disk.
 */
async function prepareAndMutateDocumentText(index, repoRoot, opts = {}) {
  const docs = index.documents || [];
  const onEvent = opts.onEvent || null;
  const total = docs.length;
  const langTotals = collectSourceLanguageCounts(docs);
  const langCurrent = zeroCountsFromTotals(langTotals);
  const langList = collectSourceLanguages(docs);
  // Same throttle shape as the write loop: ~1% steps, min every 5 docs.
  const progressStep = Math.max(5, Math.floor(total / 100) || 5);
  let processed = 0;
  const emitHydrateProgress = () => {
    if (!onEvent) return;
    if (processed !== total && processed !== 1 && processed % progressStep !== 0) return;
    emit(onEvent, {
      kind: "atlas.scip.ingest.progress",
      phase: "hydrate",
      scheme: opts.scheme ?? null,
      language: opts.language ?? null,
      source_languages: langList,
      source_language_current: { ...langCurrent },
      source_language_total: { ...langTotals },
      current: processed,
      total,
      percent: total > 0 ? (processed / total) * 100 : 0,
    });
  };
  /** @type {Set<string>} */
  const diskHydratedPaths = new Set();
  const exclusions = repositoryIndexExclusions(repoRoot);
  for (const doc of docs) {
    if (await hydrateScipDocument(doc, index, repoRoot, exclusions)) diskHydratedPaths.add(doc.relative_path);
    processed++;
    const docLang = sourceLanguageForDocument(doc);
    if (docLang) langCurrent[docLang] = (langCurrent[docLang] || 0) + 1;
    emitHydrateProgress();
  }
  return diskHydratedPaths;
}

/**
 * @param {Record<string, any>} doc
 * @param {import("./decode.js").ScipIndex} index
 * @param {string} repoRoot
 * @returns {Promise<boolean>} True when the document had no embedded text and
 *   took it from the current file on disk.
 */
async function hydrateScipDocument(doc, index, repoRoot, exclusions) {
  const repoRelPath = canonicalizePath(doc.relative_path, {
    repoRoot,
    projectRoot: index.metadata.project_root,
  });
  if (!repoRelPath) {
    doc.atlas_skip_reason = "path_not_canonical";
    doc.atlas_skip_message = `SCIP document path is not canonical repo-relative: ${doc.relative_path || "(empty)"}`;
    return false;
  }
  doc.relative_path = repoRelPath;
  if (excludedFromSourceIndex(repoRelPath, exclusions)) {
    doc.atlas_skip_reason = "generated_artifact_skip";
    doc.atlas_skip_message = "SCIP document is excluded by source index policy";
    return false;
  }
  const abs = resolveDocumentPath(index.metadata.project_root, repoRoot, repoRelPath);
  if (!abs) return false;
  if (doc.text) {
    try {
      const diskBytes = await fs.promises.readFile(abs);
      if (decodeScipSourceBytes(diskBytes) !== doc.text) {
        // Embedded text means the indexer gave us an exact file snapshot.
        // If the same path now has different bytes, ranges belong to the
        // older snapshot and must not be attached to the current file hash.
        doc.atlas_skip_reason = "text_mismatch";
        doc.atlas_skip_message = `SCIP embedded text for ${repoRelPath} differs from current on-disk bytes`;
      } else {
        doc.source_bytes = diskBytes;
        markMinifiedDocumentSkip(doc, repoRelPath, diskBytes);
      }
    } catch {
      // If the file is no longer on disk, keep the embedded text. It still
      // represents an explicit indexer payload and can be appended by callers
      // that intentionally ingest generated or out-of-tree sources.
    }
    return false;
  }
  try {
    const bytes = await fs.promises.readFile(abs);
    doc.text = decodeScipSourceBytes(bytes);
    doc.source_bytes = bytes;
    markMinifiedDocumentSkip(doc, repoRelPath, bytes);
    return true;
  } catch {
    doc.atlas_skip_reason = "missing_text";
    doc.atlas_skip_message = `SCIP document ${repoRelPath} has no embedded text and could not be read from disk`;
    return false;
  }
}

/**
 * A document the index carried without text was hydrated from the current
 * file, so nothing proves its ranges were computed against these bytes. A
 * range that overflows the file means the index predates it (a whole-project
 * `.scip` re-ingested at a later head): its positions land on shifted lines
 * and would mint phantom rows. Skip it the way an embedded-text mismatch is
 * skipped; it is reported in `failed_documents` so a restage can cover it.
 *
 * @param {Array<{ repo_rel_path: string, range_clamp_count: number, skip_reason?: string | null, skip_message?: string | null }>} rowDocuments
 * @param {Set<string>} diskHydratedPaths
 */
function skipRangeDriftedDiskDocuments(rowDocuments, diskHydratedPaths) {
  for (const document of rowDocuments) {
    if (document.skip_reason || !(document.range_clamp_count > 0)) continue;
    if (!diskHydratedPaths.has(document.repo_rel_path)) continue;
    document.skip_reason = "range_clamped";
    document.skip_message = `${document.range_clamp_count} SCIP occurrence range(s) exceed the current ${document.repo_rel_path}; the index predates this file version and needs a restage`;
  }
}

/**
 * Decode repository source without losing the raw bytes used for its Git
 * content hash. TypeScript accepts UTF-8/UTF-16 BOMs; SCIP ranges address the
 * decoded text while ATLAS identity must continue to address the disk bytes.
 * @param {Buffer | Uint8Array} value
 */
function decodeScipSourceBytes(value) {
  const bytes = Buffer.from(value);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = bytes.subarray(2);
    const swapped = Buffer.alloc(body.length + (body.length % 2));
    for (let offset = 0; offset + 1 < body.length; offset += 2) {
      swapped[offset] = body[offset + 1];
      swapped[offset + 1] = body[offset];
    }
    if (body.length % 2) {
      swapped[swapped.length - 2] = 0xfd;
      swapped[swapped.length - 1] = 0xff;
    }
    return swapped.toString("utf16le");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString("utf8");
  }
  return bytes.toString("utf8");
}

function markMinifiedDocumentSkip(doc, repoRelPath, bytes) {
  if (doc.atlas_skip_reason) return;
  const byteLength = Buffer.isBuffer(bytes) ? bytes.length : Buffer.byteLength(String(bytes || ""));
  if (!shouldInspectSourceForMinification(repoRelPath, byteLength)) return;
  if (isLikelyMinifiedPath(repoRelPath)) {
    doc.atlas_skip_reason = "minified_skip";
    doc.atlas_skip_message = "SCIP document path matches minified/bundled pattern";
    return;
  }
  const sample = Buffer.isBuffer(bytes)
    ? bytes.subarray(0, MINIFIED_SAMPLE_BYTES)
    : Buffer.from(bytes || "").subarray(0, MINIFIED_SAMPLE_BYTES);
  const inspection = inspectSampleForMinified(sample);
  if (inspection.minified) {
    doc.atlas_skip_reason = "minified_skip";
    doc.atlas_skip_message = `SCIP document content looks minified (maxLine=${Math.round(inspection.maxLineLen)} meanLine=${Math.round(inspection.meanLineLen)})`;
  }
}

/**
 * @param {string | undefined} projectRoot
 * @param {string} repoRoot
 * @param {string} repoRelPath
 * @returns {string}
 */
function resolveDocumentPath(projectRoot, repoRoot, repoRelPath) {
  const candidates = [];
  const root = normalizeProjectRoot(projectRoot);
  if (root) candidates.push(path.resolve(root, repoRelPath));
  candidates.push(path.resolve(repoRoot, repoRelPath));
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // Try the next candidate.
    }
  }
  return candidates[candidates.length - 1] || "";
}

/**
 * @param {string | undefined} projectRoot
 * @returns {string}
 */
function normalizeProjectRoot(projectRoot) {
  const raw = String(projectRoot || "").trim();
  if (!raw) return "";
  if (raw.startsWith("file://")) {
    try { return fileURLToPath(raw); } catch { return ""; }
  }
  return path.isAbsolute(raw) ? raw : "";
}

/**
 * @param {import("./decode.js").ScipIndex} index
 * @returns {string}
 */
function inferSchemeFromIndex(index) {
  // ToolInfo.name typically matches scheme ("scip-typescript" etc.) for
  // sourcegraph indexers; fall back to first external symbol's scheme
  // when ToolInfo is absent.
  const fromTool = (index.metadata.tool_info.name || "").trim();
  if (fromTool) return fromTool;
  for (const ext of index.external_symbols) {
    const scheme = schemeFromSymbol(ext.symbol);
    if (scheme) return scheme;
  }
  for (const doc of index.documents || []) {
    for (const sym of doc.symbols || []) {
      const scheme = schemeFromSymbol(sym.symbol);
      if (scheme) return scheme;
    }
    for (const occ of doc.occurrences || []) {
      const scheme = schemeFromSymbol(occ.symbol);
      if (scheme) return scheme;
    }
  }
  return "";
}

/**
 * @param {string} symbol
 * @returns {string}
 */
function schemeFromSymbol(symbol) {
  const raw = String(symbol || "").trim();
  if (!raw || raw.startsWith("local ")) return "";
  const space = raw.indexOf(" ");
  return space > 0 ? raw.slice(0, space) : "";
}

function normalizeNativeRowDocuments(documents) {
  return (Array.isArray(documents) ? documents : []).map((doc) => ({
    repo_rel_path: String(doc?.repo_rel_path ?? doc?.repoRelPath ?? ""),
    content_hash: String(doc?.content_hash ?? doc?.contentHash ?? ""),
    byte_size: nativeRowsNumber(doc, "byte_size", "byteSize"),
    range_clamp_count: nativeRowsNumber(doc, "range_clamp_count", "rangeClampCount"),
    lang: String(doc?.lang || ""),
    symbols: Array.isArray(doc?.symbols) ? doc.symbols : [],
    edges: Array.isArray(doc?.edges) ? doc.edges : [],
    metadata: normalizeNativeDocumentMetadata(doc),
    skip_reason: doc?.skip_reason ?? doc?.skipReason ?? null,
    skip_message: doc?.skip_message ?? doc?.skipMessage ?? null,
  }));
}

function normalizeNativeDocumentMetadata(doc) {
  const metadata = {
    ...metadataObject(doc?.metadata),
    ...metadataObject(doc?.metadata_json),
    ...metadataObject(doc?.metadataJson),
    ...metadataObject(doc?.layer_metadata),
    ...metadataObject(doc?.layerMetadata),
  };
  const coverage = doc?.call_proof_coverage ?? doc?.callProofCoverage
    ?? metadata.call_proof_coverage ?? metadata.callProofCoverage;
  delete metadata.callProofCoverage;
  delete metadata.call_proof_coverage;
  const proof = plainObject(coverage);
  if (proof) metadata.call_proof = proof;
  const level = callProofCoverageLevel(proof ? proof.coverage : coverage);
  if (level) metadata.call_proof_coverage = level;
  const reasons = doc?.call_proof_unavailable_reasons ?? doc?.callProofUnavailableReasons
    ?? metadata.call_proof_unavailable_reasons ?? metadata.callProofUnavailableReasons;
  if (Array.isArray(reasons)) {
    metadata.call_proof_unavailable_reasons = reasons.map((reason) => String(reason));
  }
  // Structural definition monikers, recorded with the path this document was
  // indexed at (even when it defines none): the view build binds SCIP
  // references to them by path (ledger/scip-monikers.js).
  const definitions = doc?.scip_definitions ?? doc?.scipDefinitions;
  if (Array.isArray(definitions)) {
    metadata.scip_definitions = {
      repo_rel_path: String(doc?.repo_rel_path ?? doc?.repoRelPath ?? ""),
      monikers: definitions,
    };
  }
  return metadata;
}

/**
 * Rows spec v7 layers record definition monikers for view-time binding. An
 * older native binary omits them, and a layer stored under the v7 config hash
 * without them would never be re-ingested, so refuse the conversion instead;
 * the batch fails and the next warm retries it once the binary is current.
 * @param {Array<{ repo_rel_path?: string, skip_reason?: unknown, metadata?: any }>} rowDocuments
 * @param {string} rowsSpecVersion
 */
export function assertNativeRowsCarryDefinitionMonikers(rowDocuments, rowsSpecVersion) {
  const missing = rowDocuments.find((document) => !document?.skip_reason
    && !Array.isArray(document?.metadata?.scip_definitions?.monikers));
  if (!missing) return;
  throw new Error(
    `ATLAS native scip-rows returned no definition monikers for ${missing.repo_rel_path || "(unknown)"}; `
      + `posse-atlas predates ${rowsSpecVersion} and must be updated before SCIP intake`,
  );
}

/**
 * Native rows emit call-proof coverage as `{ coverage, eligible, proven, missed,
 * reasons? }`; layer metadata records the bare `full|partial|none` level
 * (informational only; the layer merges dedupe calls per call site). Anything
 * else is dropped.
 * @param {unknown} value
 * @returns {"full" | "partial" | "none" | null}
 */
function callProofCoverageLevel(value) {
  if (typeof value !== "string") return null;
  const level = value.trim().toLowerCase();
  return level === "full" || level === "partial" || level === "none" ? level : null;
}

function metadataObject(value) {
  if (typeof value === "string" && value) {
    try {
      const parsed = JSON.parse(value);
      return plainObject(parsed) || {};
    } catch {
      return {};
    }
  }
  return plainObject(value) || {};
}

function nativeRowsNumber(value, snake, camel) {
  const n = Number(value?.[snake] ?? value?.[camel] ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function bindNativeExternalMonikers(ledger, nativeRows, onBind) {
  const externalIds = plainObject(nativeRows?.external_ids ?? nativeRows?.externalIds) || {};
  const externalMonikers = plainObject(nativeRows?.external_monikers ?? nativeRows?.externalMonikers) || {};
  const byNativeId = new Map();
  for (const [rawSymbol, nativeIdRaw] of Object.entries(externalIds)) {
    const nativeId = Number(nativeIdRaw);
    const moniker = plainObject(externalMonikers[rawSymbol]);
    if (!Number.isFinite(nativeId) || !moniker) continue;
    const id = ledger.upsertExternalSymbol({
      scheme: String(moniker.scheme || ""),
      manager: String(moniker.manager || ""),
      package_name: String(moniker.package_name ?? moniker.packageName ?? ""),
      package_version: String(moniker.package_version ?? moniker.packageVersion ?? ""),
      descriptor: String(moniker.descriptor || ""),
      display_name: String(moniker.display_name ?? moniker.displayName ?? "") || null,
    });
    byNativeId.set(nativeId, id);
    onBind();
  }
  return byNativeId;
}

function bindNativeParseResult(document, externalIdMap) {
  return {
    repo_rel_path: document.repo_rel_path,
    content_hash: document.content_hash,
    lang: document.lang || sourceLanguageForDocument(document) || "unknown",
    symbols: document.symbols.map(normalizeNativeSymbol),
    edges: document.edges.map((edge) => normalizeNativeEdge(edge, externalIdMap)),
  };
}

function normalizeNativeSymbol(symbol) {
  return {
    ...symbol,
    content_hash: String(symbol?.content_hash ?? symbol?.contentHash ?? ""),
    local_id: Number(symbol?.local_id ?? symbol?.localId ?? 0),
    qualified_name: symbol?.qualified_name ?? symbol?.qualifiedName ?? null,
    parent_local_id: symbol?.parent_local_id ?? symbol?.parentLocalId ?? null,
    repo_rel_path: String(symbol?.repo_rel_path ?? symbol?.repoRelPath ?? ""),
    range_start: nullableNumber(symbol?.range_start ?? symbol?.rangeStart),
    range_end: nullableNumber(symbol?.range_end ?? symbol?.rangeEnd),
    range_start_line: nullableNumber(symbol?.range_start_line ?? symbol?.rangeStartLine),
    range_end_line: nullableNumber(symbol?.range_end_line ?? symbol?.rangeEndLine),
    signature_hash: symbol?.signature_hash ?? symbol?.signatureHash ?? null,
    signature_text: symbol?.signature_text ?? symbol?.signatureText ?? null,
    body_identifiers: symbol?.body_identifiers ?? symbol?.bodyIdentifiers ?? null,
    source: "scip",
  };
}

function normalizeNativeEdge(edge, externalIdMap) {
  const out = {
    ...edge,
    from_content_hash: String(edge?.from_content_hash ?? edge?.fromContentHash ?? ""),
    from_local_id: Number(edge?.from_local_id ?? edge?.fromLocalId ?? 0),
    edge_id: Number(edge?.edge_id ?? edge?.edgeId ?? 0),
    to_content_hash: edge?.to_content_hash ?? edge?.toContentHash ?? null,
    to_local_id: nullableNumber(edge?.to_local_id ?? edge?.toLocalId),
    to_external_id: null,
    to_name: String(edge?.to_name ?? edge?.toName ?? ""),
    range_start: Number(edge?.range_start ?? edge?.rangeStart ?? 0),
    range_end: Number(edge?.range_end ?? edge?.rangeEnd ?? 0),
    range_start_line: Number(edge?.range_start_line ?? edge?.rangeStartLine ?? 1),
    range_end_line: Number(edge?.range_end_line ?? edge?.rangeEndLine ?? 1),
    confidence: Number(edge?.confidence ?? 98),
    source: "scip",
  };
  const nativeExternalId = edge?.to_external_id ?? edge?.toExternalId;
  if (nativeExternalId != null) {
    const realId = externalIdMap.get(Number(nativeExternalId));
    if (realId == null) {
      throw new Error(`native SCIP external id ${nativeExternalId} was not bound`);
    }
    out.to_external_id = realId;
  }
  return out;
}

function nullableNumber(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * @param {Array<Record<string, any>>} documents
 * @returns {string}
 */
function collectLangs(documents) {
  const set = new Set();
  for (const doc of documents || []) {
    const lang = sourceLanguageForDocument(doc);
    if (lang) set.add(lang);
  }
  return sortLanguageTags([...set]).join(",");
}

/**
 * @param {Array<Record<string, any>>} documents
 * @returns {string[]}
 */
function collectSourceLanguages(documents) {
  const set = new Set();
  for (const doc of documents || []) {
    const lang = sourceLanguageForDocument(doc);
    if (lang) set.add(lang);
  }
  return sortLanguageTags([...set]);
}

/**
 * @param {Array<Record<string, any>>} documents
 * @returns {Record<string, number>}
 */
function collectSourceLanguageCounts(documents) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const doc of documents || []) {
    const lang = sourceLanguageForDocument(doc);
    if (lang) counts[lang] = (counts[lang] || 0) + 1;
  }
  return sortCountRecord(counts);
}

function zeroCountsFromTotals(totals) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const lang of Object.keys(totals || {})) counts[lang] = 0;
  return counts;
}

function resetCounts(target, totals) {
  for (const key of Object.keys(target)) delete target[key];
  for (const lang of Object.keys(totals || {})) target[lang] = 0;
}

/**
 * SCIP indexers may omit Document.language or use one broad language for a
 * multi-extension indexer. Prefer the source path so scip-typescript indexes
 * `.js`/`.mjs` as `js` and `.ts`/`.tsx` as `ts`.
 *
 * @param {{ relative_path?: string, repo_rel_path?: string, language?: string, lang?: string }} doc
 * @returns {string}
 */
function sourceLanguageForDocument(doc) {
  const fromPath = languageForPath(doc?.relative_path || doc?.repo_rel_path || "");
  if (fromPath && fromPath !== "unknown") return fromPath;
  const rawDocLang = String(doc?.lang || doc?.language || "").trim();
  return rawDocLang ? normalizeLangFromScip(rawDocLang) : "";
}

const SOURCE_LANGUAGE_ORDER = ATLAS_SOURCE_LANGUAGE_ORDER;
function sortLanguageTags(values) {
  return values.sort((a, b) => {
    const ai = SOURCE_LANGUAGE_ORDER.indexOf(a);
    const bi = SOURCE_LANGUAGE_ORDER.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return a.localeCompare(b);
  });
}

/**
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>}
 */
function sortCountRecord(counts) {
  /** @type {Record<string, number>} */
  const sorted = {};
  for (const lang of sortLanguageTags(Object.keys(counts || {}))) {
    sorted[lang] = counts[lang];
  }
  return sorted;
}

/**
 * @param {string} relativePath
 * @param {{ repoRoot?: string, projectRoot?: string }} [opts]
 * @returns {string}
 */
function canonicalizePath(relativePath, opts = {}) {
  if (!relativePath) return "";
  let raw = String(relativePath).trim();
  if (!raw) return "";
  if (raw.startsWith("file://")) {
    try { raw = fileURLToPath(raw); } catch { return ""; }
  }

  const direct = normalizeRepoPath(raw);
  if (direct) return direct;

  const roots = [
    normalizeProjectRoot(opts.projectRoot),
    normalizeProjectRoot(opts.repoRoot),
  ].filter(Boolean);
  if (!isAbsoluteLike(raw) || roots.length === 0) return "";

  for (const root of roots) {
    const rel = repoRelativeFromAbsolute(raw, root);
    if (rel) return rel;
  }
  return "";
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isAbsoluteLike(value) {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * @param {((event: { kind: string, [k: string]: any }) => void) | undefined} onEvent
 * @param {{ kind: string, [k: string]: any }} event
 */
function emit(onEvent, event) {
  if (typeof onEvent !== "function") return;
  try { onEvent(event); } catch { /* observability never fails the caller */ }
}

/**
 * Convenience: enumerate every `.scip` file under a directory. Used by the
 * warmer when the repo's staged SCIP directory contains indexer outputs
 * (one per language).
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
export async function listScipFiles(dir) {
  if (!dir) return [];
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (/** @type {any} */ (err)?.code === "ENOENT") return [];
    throw err;
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!ent.name.toLowerCase().endsWith(".scip")) continue;
    out.push(path.join(dir, ent.name));
  }
  return out.sort();
}
