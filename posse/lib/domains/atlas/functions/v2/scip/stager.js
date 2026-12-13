import { orderedUniquePaths as uniqueBytewiseRepoPaths } from "../ordered-paths.js";
// @ts-check
//
// SCIP staging producer. Warmers consume `.scip` files from
// `.posse/atlas/scip`; this module is responsible for trying to create one when
// the staging directory is empty.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { VALID_ATLAS_SCIP_RESTAGE_POLICIES, ATLAS_SCIP_MAX_AGE_HOURS_DEFAULT } from "../../../../../catalog/atlas.js";
import { KeyedAsyncGate } from "../../../../../shared/concurrency/classes/AsyncGate.js";
import { getCurrentGitHeadAsync } from "../../../../integrations/functions/atlas/shared.js";
import { applyPythonVenvEnv } from "../../../../runtime/functions/paths.js";
import { listScipFiles } from "./ingester.js";
import { computeScipPlanFilesetHash, countSourceFilesByExtensions, describeScipIndexerLookup, resolveScipStagePlans } from "./indexers.js";
import { normalizeAtlasScipMode, shouldRunScipPhase } from "../../../../integrations/functions/atlas-v2-mode.js";
import { formatAtlasError } from "../verbose-errors.js";
import { sha256Hex } from "../hash.js";
import { isCanonicalRepoPath } from "../paths.js";
import {
  inspectSampleForMinified,
  excludedFromSourceIndex, repositoryIndexExclusions,
  isLikelyMinifiedPath,
  MINIFIED_SAMPLE_BYTES,
  shouldInspectSourceForMinification,
} from "../parser/index-filters.js";
import { createProtoReader } from "./proto-reader.js";
import { sanitizeScipOutputFileNative } from "./sanitizer.js";
import { readScipBatchCoverage, writeScipBatchCoverage } from "./batch-coverage.js";
import { atlasWarmWalkEntryDisposition } from "../warm-walk.js";
import { resolveTypeScriptBatchProject, writeTypeScriptBatchProject } from "./typescript-batch-project.js";
import { importClosureBytes } from "./import-closure.js";
import {
  buildFailedStagerMeta,
  buildStagerMeta,
  commandArgsHashMatches,
  computeCommandArgsHash,
  metaIsCurrent,
  readStagerMeta,
  stagedSanitizerPolicyIsCurrent,
  stagerMetaPathForOutput,
  writeStagerMeta,
} from "./stager-meta.js";

export { resolveScipStagePlan, resolveScipStagePlans } from "./indexers.js";

// One slot per (cwd, outputPath) key — i.e. per language. The gate exists so
// concurrent callers for the SAME language serialize; different languages run
// in parallel because their keys differ.
const SCIP_STAGE_GATE = new KeyedAsyncGate({ name: "atlas-scip-stager", maxConcurrency: 1 });
export const DEFAULT_SCIP_COLD_INDEX_TIMEOUT_MS = 600_000;
const SCIP_STAGING_ORPHAN_GRACE_MS = 660_000;
const SCIP_BATCH_STAGE_INDEXERS = new Set(["typescript", "python", "php"]);
// Layout of the isolated batch views. A session staged under another layout
// produced differently named symbols, so its artifacts are never reused.
const SCIP_BATCH_VIEW_FORMAT_VERSION = "scip-batch-view-v2-repository-typescript";
export const DEFAULT_SCIP_BATCH_MAX_FILES = 32;
// Used only when the repository has no resolvable HEAD (a non-git source tree).
// Kept stable so symbol identities do not churn between stages of one repo.
const SCIP_UNKNOWN_PROJECT_VERSION = "0.0.0";
export const DEFAULT_SCIP_BATCH_MAX_SOURCE_BYTES = 12 * 1024 * 1024;
export const DEFAULT_SCIP_BATCH_IN_FLIGHT = 2;
// Source a TypeScript document may import before it is staged on its own with
// imports unresolved. The indexer holds roughly 140 MB of heap per megabyte of
// source it loads, and a batch already carries up to its own byte limit, so
// this keeps a full batch plus one document's imports inside a default heap.
export const SCIP_TYPESCRIPT_IMPORT_CLOSURE_MAX_BYTES = 8 * 1024 * 1024;
const SCIP_INDEXER_ENV_EXACT = new Set([
  "APPDATA",
  "CARGO_HOME",
  "COMPOSER_CACHE_DIR",
  "COMPOSER_HOME",
  "COMSPEC",
  "GOCACHE",
  "GOMODCACHE",
  "GONOSUMDB",
  "GOPATH",
  "GOPRIVATE",
  "GOPROXY",
  "GOROOT",
  "GOSUMDB",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "JAVA_HOME",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LOCALAPPDATA",
  "LOGNAME",
  "NODE_EXTRA_CA_CERTS",
  "PATH",
  "PATHEXT",
  "PIP_CACHE_DIR",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PYTHONIOENCODING",
  "PYTHONUTF8",
  "RUSTUP_HOME",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
]);
const SCIP_INDEXER_ENV_PREFIXES = ["LC_"];
const SCIP_INDEXER_SENSITIVE_ENV_KEY_RE = /api[_-]?key|token|secret|credential|password|passwd|pwd|auth|oauth|bearer|^posse_key$/i;

/**
 * @typedef {{
 *   command: string,
 *   args: string[],
 *   outputPath: string,
 *   label: string,
 *   source: "configured" | "auto",
 *   timeoutMs: number,
 *   indexerId?: string,
 *   commandSource?: string,
 *   sourceLanguages?: string[],
 *   sourceExtensions?: string[],
 *   commandArgsHashTimeoutMs?: number,
 *   runtimeColdTimeout?: boolean,
 *   indexerIdentity?: string | null,
 *   pythonRuntime?: { runtimeDir: string, binDir: string },
 * }} ScipStagePlan
 */

/**
 * @typedef {Object} ScipIndexerRunResult
 * @property {boolean} ok
 * @property {number | null} [status]
 * @property {string | null} [signal]
 * @property {string} [error]
 * @property {string[]} [sourceFiles]
 * @property {number} [scipDocuments]
 * @property {Record<string, any> | null} [sanitizer]
 */

/**
 * Ensure a `.scip` file is staged for the repo when SCIP mode is enabled.
 * Existing staged files win; otherwise this launches a configured or
 * auto-detected indexer as a child process and streams progress.
 *
 * @param {{
 *   repoRoot?: string,
 *   scipDir?: string,
 *   mode?: string,
 *   config?: Record<string, any>,
 *   command?: string | null,
 *   args?: string[] | string | null,
 *   timeoutMs?: number | null,
 *   posseRoot?: string | null,
 *   onProgress?: ((event: Record<string, any>) => void) | null,
 *   onFileReady?: ((file: string, info: Record<string, any>) => void) | null,
 * }} args
 * @returns {Promise<{ enabled: boolean, dir: string | null, files: string[], staged: boolean, reason?: string, error?: string, results?: Array<Record<string, any>>, failedLanguages?: string[], orphanStagingRemoved?: number }>}
 */
export async function ensureScipStaged({
  repoRoot,
  scipDir = "",
  mode = "on",
  config = {},
  command = null,
  args = null,
  timeoutMs = null,
  posseRoot = null,
  onProgress = null,
  onFileReady = null,
} = {}) {
  const normalizedMode = normalizeAtlasScipMode(mode ?? config?.scipMode);
  if (!shouldRunScipPhase(normalizedMode)) {
    return { enabled: false, dir: null, files: [], staged: false, reason: "disabled", results: [] };
  }
  const root = path.resolve(String(repoRoot || process.cwd()));
  const dir = path.resolve(String(scipDir || config?.scipDir || path.join(root, ".posse", "atlas", "scip")));
  emit(onProgress, `checking SCIP directory ${dir}`);
  let files = [];
  let orphanStagingRemoved = 0;
  try {
    let dirExists = false;
    try { dirExists = fs.existsSync(dir); } catch { dirExists = false; }
    if (!dirExists) emit(onProgress, `creating SCIP directory ${dir}`);
    // mkdir({recursive:true}) is a no-op when the dir exists, so one
    // call covers both probe and create.
    await fs.promises.mkdir(dir, { recursive: true });
    const lookup = resolveScipStagePlans({
      repoRoot: root,
      scipDir: dir,
      command: command ?? config?.scipIndexCommand ?? null,
      args: args ?? config?.scipIndexArgs ?? null,
      timeoutMs: timeoutMs ?? config?.scipIndexTimeoutMs ?? null,
      posseRoot,
      languages: config?.scipLanguages ?? config?.atlas_scip_languages ?? null,
    });
    const unavailableCandidates = lookup.candidates.filter((candidate) => !candidate.resolved);
    // One language's missing indexer (PHP without Composer, say) must not stop
    // the others: stage every available language and report the rest as
    // failed languages. Only when nothing is available does staging stop here.
    const unavailableResults = unavailableCandidates.map((candidate) => ({
      language: candidate.id,
      indexer: candidate.command,
      ok: false,
      status: "failed",
      reason: "indexer_unavailable",
      error: `${candidate.command} is unavailable`,
      source_languages: candidate.sourceLanguages || [],
    }));
    const unavailableLanguages = unavailableCandidates.map((candidate) => candidate.id);
    if (unavailableCandidates.length > 0) {
      emit(onProgress, describeScipIndexerLookup(lookup), {
        kind: "atlas.scip.indexer_unavailable",
        failed_languages: unavailableLanguages,
      });
    }
    if (unavailableCandidates.length > 0 && lookup.plans.length === 0) {
      const failedLanguages = unavailableLanguages;
      const error = describeScipIndexerLookup(lookup);
      return {
        enabled: true,
        dir,
        files,
        staged: false,
        reason: "indexer_unavailable",
        error,
        results: unavailableResults,
        failedLanguages,
        orphanStagingRemoved,
      };
    }
    const policy = normalizeScipRestagePolicy(config?.scipRestagePolicy ?? config?.atlas_scip_restage_policy);
    const maxAgeHours = normalizeMaxAgeHours(config?.scipMaxAgeHours ?? config?.atlas_scip_max_age_hours);
    const normalTimeoutMs = normalizeTimeoutMs(timeoutMs ?? config?.scipIndexTimeoutMs ?? config?.atlas_scip_index_timeout_ms, null);
    const coldTimeoutMs = normalizeColdTimeoutMs(config?.scipColdIndexTimeoutMs ?? config?.atlas_scip_cold_index_timeout_ms, normalTimeoutMs);
    let currentHead = policy === "missing" || policy === "never" ? null : await resolveCurrentHead(root);
    orphanStagingRemoved = await cleanupOrphanStagingFiles(dir, {
      graceMs: cleanupGraceMs(config, timeoutMs),
      onProgress,
    });
    files = await listScipFiles(dir);
    const existingSanitized = await filesWithCurrentSanitizer(files);
    if (lookup.plans.length === 0) {
      if (files.length > 0) {
        notifyFilesReady(onFileReady, existingSanitized, { reason: "already_staged", source: "existing" });
        emit(onProgress, `found ${files.length} staged SCIP file${files.length === 1 ? "" : "s"}`, {
          current: files.length,
          total: files.length,
        });
        return { enabled: true, dir, files: await filesWithCurrentSanitizer(files, onProgress), staged: false, reason: "already_staged", results: [], orphanStagingRemoved };
      }
      emit(onProgress, `no staged SCIP files in ${dir}; ${describeScipIndexerLookup(lookup)}`);
      return { enabled: true, dir, files: [], staged: false, reason: "indexer_unavailable", results: [], orphanStagingRemoved };
    }
    const stagedOutputs = new Set(files.map((file) => path.resolve(file).toLowerCase()));
    const decisions = [];
    for (const plan of lookup.plans) {
      const existingOutput = stagedOutputs.has(path.resolve(plan.outputPath).toLowerCase());
      const meta = await readStagerMeta(plan.outputPath);
      const fileset = resolvePlanFilesetContext(root, plan, meta, currentHead, policy);
      const decision = decideStageAction({
        plan,
        existingOutput,
        meta,
        policy,
        currentHead,
        maxAgeHours,
        filesetHash: fileset.currentHash,
        previousFilesetHash: fileset.previousHash,
      });
      decisions.push({ plan, existingOutput, meta, fileset, decision });
      emit(onProgress, `SCIP restage decision for ${plan.indexerId || plan.label}: ${decision.action} (${decision.reason})`, {
        kind: "atlas.scip.restage_decided",
        decision: decision.action,
        reason: decision.reason,
        policy,
        meta_head: meta?.head || null,
        current_head: currentHead || null,
        fileset_hash: fileset.currentHash || null,
        fileset_files: fileset.current?.files ?? null,
        fileset_source: fileset.current?.source || null,
        language: plan.indexerId || null,
        indexer: plan.label || null,
        source_languages: sourceLanguagesForPlan(plan),
      });
    }
    const pendingRows = decisions
      .filter((row) => row.decision.action === "stage")
      .map((row) => ({
        ...row,
        cold: shouldUseColdTimeout(row),
      }))
      .map((row) => ({
        ...row,
        plan: row.cold ? planWithRuntimeTimeout(row.plan, stageTimeoutMsForRow(row, coldTimeoutMs)) : row.plan,
      }));
    const skippedResults = decisions
      .filter((row) => row.decision.action !== "stage")
      .map((row) => stageOutcomeForDecision(row));
    await refreshSkippedStagerMetadata(decisions.filter((row) => row.decision.action !== "stage"), currentHead, onProgress);
    const pendingPlans = pendingRows.map((row) => row.plan);
    const pendingOutputKeys = new Set(pendingPlans.map((plan) => normalizedFileKey(plan.outputPath)));
    notifyFilesReady(
      onFileReady,
      existingSanitized.filter((file) => !pendingOutputKeys.has(normalizedFileKey(file))),
      { reason: "already_staged", source: "existing" },
    );
    if (pendingPlans.length === 0 && files.length > 0) {
      emit(onProgress, `found ${files.length} staged SCIP file${files.length === 1 ? "" : "s"}`, {
        current: files.length,
        total: files.length,
      });
      return {
        enabled: true, dir, files: await filesWithCurrentSanitizer(files, onProgress), staged: false, reason: "already_staged",
        results: [...skippedResults, ...unavailableResults],
        ...(unavailableLanguages.length > 0 ? { failedLanguages: unavailableLanguages } : {}),
        orphanStagingRemoved,
      };
    }
    if (pendingPlans.length === 0 && files.length === 0 && policy === "never") {
      emit(onProgress, "SCIP staging skipped because atlas_scip_restage_policy=never");
      return {
        enabled: true, dir, files: [], staged: false, reason: "policy_never",
        results: [...skippedResults, ...unavailableResults],
        ...(unavailableLanguages.length > 0 ? { failedLanguages: unavailableLanguages } : {}),
        orphanStagingRemoved,
      };
    }
    if (files.length > 0) {
      emit(onProgress, `found ${files.length} staged SCIP file${files.length === 1 ? "" : "s"}; staging ${pendingPlans.length} missing SCIP index${pendingPlans.length === 1 ? "" : "es"}`, {
        current: files.length,
        total: files.length + pendingPlans.length,
      });
    }
    if (!currentHead) currentHead = await resolveCurrentHead(root);

    // Run pending per-language stagings in parallel. The gate key is per
    // (cwd, outputPath) so same-language concurrent runs still serialize, but
    // python/php/go/rust/ts can all index concurrently.
    const failures = unavailableResults.map((row) => `${row.indexer}: ${row.error}`);
    const results = [...skippedResults, ...unavailableResults];
    let stagedCount = 0;
    const stageResults = await Promise.all(pendingRows.map(async (row) => {
      const plan = row.plan;
      emit(onProgress, `staging SCIP index via ${plan.label} (${plan.commandSource})`, {
        language: plan.indexerId || null,
        indexer: plan.label || null,
        source_languages: sourceLanguagesForPlan(plan),
        timeoutMs: plan.timeoutMs,
        cold: row.cold,
      });
      try {
        const run = await stagePlanThroughGate(plan, {
          cwd: root,
          policy,
          currentHead,
          maxAgeHours,
          onProgress,
        });
        const result = { row, plan, run };
        if (run?.ok && await fileExists(plan.outputPath)
          && stagedSanitizerPolicyIsCurrent(await readStagerMeta(plan.outputPath))) {
          notifyFileReady(onFileReady, plan.outputPath, {
            language: plan.indexerId || null,
            indexer: plan.label || null,
            source_languages: sourceLanguagesForPlan(plan),
            reason: run.skipped ? (run.reason || "already_staged") : "staged",
            source: "stage",
          });
        }
        return result;
      } catch (err) {
        return { row, plan, run: { ok: false, error: formatAtlasError(err) } };
      }
    }));
    for (const { row, plan, run } of stageResults) {
      results.push(stageOutcomeForRun({ ...row, plan }, run));
      if (!run.ok) {
        const message = run.error || `exit ${run.status ?? "unknown"}`;
        failures.push(`${plan.label}: ${message}`);
        emit(onProgress, `SCIP indexer failed (${plan.label}: ${message})`, {
          language: plan.indexerId || null,
          indexer: plan.label || null,
          source_languages: sourceLanguagesForPlan(plan),
        });
      } else if (!run.skipped) {
        stagedCount++;
      }
    }
    files = await listScipFiles(dir);
    const failedLanguages = uniqueNonEmptyStrings(results
      .filter((row) => row.ok === false)
      .flatMap((row) => Array.isArray(row.source_languages) && row.source_languages.length > 0
        ? row.source_languages
        : [row.language]));
    if (files.length === 0 && failures.length > 0) {
      const message = failures.join("; ");
      return { enabled: true, dir, files, staged: false, reason: "indexer_failed", error: message, results, failedLanguages, orphanStagingRemoved };
    }
    if (files.length === 0) {
      emit(onProgress, `SCIP indexer completed but produced no .scip files in ${dir}`);
      return { enabled: true, dir, files: [], staged: false, reason: "no_output", results, failedLanguages, orphanStagingRemoved };
    }
    if (failures.length > 0) {
      emit(onProgress, `SCIP staging produced ${files.length} file${files.length === 1 ? "" : "s"} with ${failures.length} indexer failure${failures.length === 1 ? "" : "s"}`);
    }
    emit(onProgress, `staged ${files.length} SCIP file${files.length === 1 ? "" : "s"}`, {
      current: files.length,
      total: files.length,
    });
    const reason = failures.length > 0 ? "partial_failure" : (stagedCount > 0 ? "staged" : "already_staged");
    return {
      enabled: true,
      dir,
      files: await filesWithCurrentSanitizer(files, onProgress),
      staged: stagedCount > 0,
      reason,
      error: failures.length > 0 ? failures.join("; ") : undefined,
      results,
      failedLanguages,
      orphanStagingRemoved,
    };
  } catch (err) {
    const message = formatAtlasError(err);
    emit(onProgress, `SCIP staging failed: ${message}`);
    return { enabled: true, dir, files: await filesWithCurrentSanitizer(files, onProgress), staged: false, reason: "error", error: message, results: [], orphanStagingRemoved };
  }
}

/**
 * Build the deterministic manifest used by path-preserving SCIP batch views.
 * Paths are bytewise ordered, deduplicated, and assigned ordinals before any
 * indexer starts. A batch never mixes indexers and never splits a document.
 *
 * @param {{
 *   repoRoot: string,
 *   paths: string[],
 *   plans: ScipStagePlan[],
 *   maxFiles?: number,
 *   maxSourceBytes?: number,
 * }} args
 */
export async function buildScipBatchManifest({
  repoRoot,
  paths,
  plans,
  maxFiles = DEFAULT_SCIP_BATCH_MAX_FILES,
  maxSourceBytes = DEFAULT_SCIP_BATCH_MAX_SOURCE_BYTES,
}) {
  const root = path.resolve(String(repoRoot || process.cwd()));
  const exclusions = repositoryIndexExclusions(root);
  const fileLimit = positiveBatchLimit(maxFiles, DEFAULT_SCIP_BATCH_MAX_FILES);
  const byteLimit = positiveBatchLimit(maxSourceBytes, DEFAULT_SCIP_BATCH_MAX_SOURCE_BYTES);
  const orderedPaths = uniqueBytewiseRepoPaths(paths);
  const planByExtension = new Map();
  for (const plan of Array.isArray(plans) ? plans : []) {
    if (!SCIP_BATCH_STAGE_INDEXERS.has(String(plan?.indexerId || ""))) continue;
    for (const rawExtension of Array.isArray(plan?.sourceExtensions) ? plan.sourceExtensions : []) {
      const extension = String(rawExtension || "").trim().toLowerCase();
      if (extension && !planByExtension.has(extension)) planByExtension.set(extension, plan);
    }
  }

  const documents = [];
  const unavailable = [];
  for (const repoRelPath of orderedPaths) {
    if (!isCanonicalRepoPath(repoRelPath)) {
      unavailable.push({ repo_rel_path: repoRelPath, reason: "path_not_canonical" });
      continue;
    }
    if (excludedFromSourceIndex(repoRelPath, exclusions)) {
      unavailable.push({ repo_rel_path: repoRelPath, reason: "generated_artifact_skip" });
      continue;
    }
    const plan = planByExtension.get(path.extname(repoRelPath).toLowerCase()) || null;
    if (!plan) {
      unavailable.push({ repo_rel_path: repoRelPath, reason: "batch_indexer_unavailable" });
      continue;
    }
    const sourcePath = path.join(root, repoRelPath);
    // AX-1: the warm walk excludes tracked symlinks, but #warmFull concatenates
    // the excluded set back into `paths` so #indexPaths can record the accounted
    // exclusion, and #indexPaths hands that same array to SCIP staging before
    // any per-path disposition. Read and copy below both dereference, so the
    // check has to live here, at the boundary that consumes the bytes.
    try {
      if (!atlasWarmWalkEntryDisposition(await fs.promises.lstat(sourcePath)).indexable) {
        unavailable.push({ repo_rel_path: repoRelPath, reason: "symlink_skip" });
        continue;
      }
    } catch (err) {
      unavailable.push({
        repo_rel_path: repoRelPath,
        reason: "source_unavailable",
        error: formatAtlasError(err),
      });
      continue;
    }
    let sourceBytes;
    try {
      sourceBytes = await fs.promises.readFile(sourcePath);
    } catch (err) {
      unavailable.push({
        repo_rel_path: repoRelPath,
        reason: "source_unavailable",
        error: formatAtlasError(err),
      });
      continue;
    }
    if (shouldInspectSourceForMinification(repoRelPath, sourceBytes.length)) {
      const sample = sourceBytes.subarray(0, Math.min(sourceBytes.length, MINIFIED_SAMPLE_BYTES));
      if (isLikelyMinifiedPath(repoRelPath) || inspectSampleForMinified(sample).minified) {
        unavailable.push({ repo_rel_path: repoRelPath, reason: "minified_skip" });
        continue;
      }
    }
    documents.push({
      documentOrdinal: documents.length,
      repoRelPath,
      sourceBytes: sourceBytes.length,
      contentHash: sha256Hex(sourceBytes),
      plan,
      isolateImports: false,
    });
  }
  // Measure what each TypeScript document imports before any indexer starts.
  const importGraph = new Map();
  for (const document of documents) {
    if (document.plan.indexerId !== "typescript") continue;
    const closureBytes = await importClosureBytes({
      repoRoot: root,
      repoRelPath: document.repoRelPath,
      limit: SCIP_TYPESCRIPT_IMPORT_CLOSURE_MAX_BYTES,
      cache: importGraph,
    });
    document.isolateImports = closureBytes > SCIP_TYPESCRIPT_IMPORT_CLOSURE_MAX_BYTES;
  }

  /** @type {Array<{ batchOrdinal: number, firstDocumentOrdinal: number, lastDocumentOrdinal: number, documentsExpected: number, batchHash: string, plan: ScipStagePlan, sourceBytes: number, paths: string[], documents: typeof documents }>} */
  const batches = [];
  /** @type {(typeof batches)[number] | null} */
  let current = null;
  for (const document of documents) {
    const planChanged = current && current.plan !== document.plan;
    // Leaving imports unresolved is a setting of the whole batch view, so
    // isolated documents batch only with each other.
    const isolationBoundary = current && current.isolateImports !== document.isolateImports;
    const fileLimitReached = current && current.documents.length >= fileLimit;
    const byteLimitReached = current
      && current.documents.length > 0
      && current.sourceBytes + document.sourceBytes > byteLimit;
    if (!current || planChanged || isolationBoundary || fileLimitReached || byteLimitReached) {
      current = {
        batchOrdinal: batches.length,
        firstDocumentOrdinal: document.documentOrdinal,
        lastDocumentOrdinal: document.documentOrdinal,
        documentsExpected: 0,
        batchHash: "",
        plan: document.plan,
        isolateImports: document.isolateImports,
        sourceBytes: 0,
        paths: [],
        documents: [],
      };
      batches.push(current);
    }
    current.documents.push(document);
    current.sourceBytes += document.sourceBytes;
  }

  for (const batch of batches) {
    batch.paths = batch.documents.map((document) => document.repoRelPath);
    batch.documentsExpected = batch.documents.length;
    batch.lastDocumentOrdinal = batch.documents.at(-1)?.documentOrdinal ?? batch.firstDocumentOrdinal;
    const batchHashPayload = batch.documents.map((document) => ({
      ordinal: document.documentOrdinal,
      path: document.repoRelPath,
      content_hash: document.contentHash,
      source_bytes: document.sourceBytes,
      // An artifact staged without imports is a different artifact; only
      // isolated documents carry the field so every other hash is unchanged.
      ...(document.isolateImports ? { isolate_imports: true } : {}),
    }));
    batch.batchHash = sha256Hex(Buffer.from(JSON.stringify(batchHashPayload)));
  }
  const filesetHashPayload = documents.map((document) => ({
    ordinal: document.documentOrdinal,
    path: document.repoRelPath,
    content_hash: document.contentHash,
    source_bytes: document.sourceBytes,
    indexer: document.plan.indexerId,
  }));
  const filesetHash = sha256Hex(Buffer.from(JSON.stringify(filesetHashPayload)));
  return {
    filesetHash,
    documentCount: documents.length,
    batchCount: batches.length,
    maxFiles: fileLimit,
    maxSourceBytes: byteLimit,
    orderedPaths: documents.map((document) => document.repoRelPath),
    documents,
    batches,
    unavailable,
  };
}

/**
 * Preserve content-addressed coverage across incremental warms. Paths in the
 * current intake replace prior entries; unchanged entries remain candidates
 * and boot validates every carried hash against the new ledger snapshot.
 *
 * @param {{ repoRoot: string, scipDir: string, replacedPaths: string[], documents: Array<{ repo_rel_path: string, content_hash: string, source_languages?: string[] }> }} input
 */
export async function mergeScipBatchCoverageDocuments(input) {
  const root = path.resolve(String(input.repoRoot || process.cwd()));
  const replaced = new Set(uniqueBytewiseRepoPaths(input.replacedPaths || []));
  const merged = new Map();
  const previous = await readScipBatchCoverage(input.scipDir);
  for (const document of previous?.documents || []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!isCanonicalRepoPath(repoRelPath) || replaced.has(repoRelPath)) continue;
    // Drop receipts produced before minified-path exclusions were aligned.
    // Content-density exclusions are handled by every newly replaced path.
    let size = 0;
    try { size = (await fs.promises.stat(path.join(root, repoRelPath))).size; } catch { continue; }
    if (shouldInspectSourceForMinification(repoRelPath, size) && isLikelyMinifiedPath(repoRelPath)) continue;
    merged.set(repoRelPath, {
      repo_rel_path: repoRelPath,
      content_hash: String(document?.content_hash || "").toLowerCase(),
      source_languages: Array.isArray(document?.source_languages) ? document.source_languages : [],
    });
  }
  for (const document of input.documents || []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!isCanonicalRepoPath(repoRelPath)) continue;
    merged.set(repoRelPath, {
      repo_rel_path: repoRelPath,
      content_hash: String(document?.content_hash || "").toLowerCase(),
      source_languages: Array.isArray(document?.source_languages) ? document.source_languages : [],
    });
  }
  return [...merged.values()].sort((a, b) => Buffer.from(a.repo_rel_path).compare(Buffer.from(b.repo_rel_path)));
}

/**
 * Carry the typed unavailable rows across incremental warms with the same
 * replacement rule the acknowledged rows use. A path this intake re-attempted
 * is described by this intake alone; a path it never touched keeps its prior
 * verdict only while the file still exists. An acknowledged path is never also
 * unavailable.
 *
 * @param {{ repoRoot: string, scipDir: string, replacedPaths: string[], acknowledgedPaths: string[], documents: Array<{ repo_rel_path: string, content_hash: string, reason: string, source_languages?: string[] }> }} input
 */
export async function mergeScipBatchUnavailableDocuments(input) {
  const root = path.resolve(String(input.repoRoot || process.cwd()));
  const replaced = new Set(uniqueBytewiseRepoPaths(input.replacedPaths || []));
  const acknowledged = new Set(input.acknowledgedPaths || []);
  const merged = new Map();
  const previous = await readScipBatchCoverage(input.scipDir);
  for (const document of previous?.unavailable_documents || []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!isCanonicalRepoPath(repoRelPath) || replaced.has(repoRelPath) || acknowledged.has(repoRelPath)) continue;
    try { await fs.promises.stat(path.join(root, repoRelPath)); } catch { continue; }
    merged.set(repoRelPath, {
      repo_rel_path: repoRelPath,
      content_hash: String(document?.content_hash || "").toLowerCase(),
      reason: String(document?.reason || "unavailable"),
      source_languages: Array.isArray(document?.source_languages) ? document.source_languages : [],
    });
  }
  for (const document of input.documents || []) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!isCanonicalRepoPath(repoRelPath) || acknowledged.has(repoRelPath)) continue;
    merged.set(repoRelPath, {
      repo_rel_path: repoRelPath,
      content_hash: String(document?.content_hash || "").toLowerCase(),
      reason: String(document?.reason || "unavailable"),
      source_languages: Array.isArray(document?.source_languages) ? document.source_languages : [],
    });
  }
  return [...merged.values()].sort((a, b) => Buffer.from(a.repo_rel_path).compare(Buffer.from(b.repo_rel_path)));
}

/**
 * Reuse only artifacts whose prior downstream acknowledgement and exact
 * content-addressed batch manifest are both durable. A reused artifact is
 * handed to the CURRENT onBatchReady callback again, so the current ledger
 * must acknowledge it before the new session records completion.
 *
 * Running sessions are deliberately ignored: their producer may still be
 * writing an artifact. Recovered (bisected) batches are retried because their
 * one-to-many output layout is not represented by the top-level manifest.
 *
 * @param {{ scipDir: string, manifest: Awaited<ReturnType<typeof buildScipBatchManifest>> }} input
 * @returns {Promise<Map<number, { outputPath: string, sessionId: string }>>}
 */
async function findReusableScipBatchOutputs({ scipDir, manifest }) {
  const batchesRoot = path.join(scipDir, "batches");
  let entries = [];
  try {
    entries = await fs.promises.readdir(batchesRoot, { withFileTypes: true });
  } catch {
    return new Map();
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(batchesRoot, entry.name);
    const manifestPath = path.join(sessionDir, "manifest.json");
    try {
      const [raw, stat] = await Promise.all([
        fs.promises.readFile(manifestPath, "utf8"),
        fs.promises.stat(manifestPath),
      ]);
      const state = JSON.parse(raw);
      if (!scipBatchSessionMatchesManifest(state, manifest)) continue;
      candidates.push({ sessionDir, state, mtimeMs: stat.mtimeMs });
    } catch {
      // Session caches are advisory. Corrupt or concurrently removed entries
      // simply fall back to staging the affected batches again.
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const reusable = new Map();
  for (const candidate of candidates) {
    const failed = new Set(Array.isArray(candidate.state.failedBatches) ? candidate.state.failedBatches : []);
    const recovered = new Set(Array.isArray(candidate.state.recoveredBatches) ? candidate.state.recoveredBatches : []);
    for (const rawOrdinal of Array.isArray(candidate.state.completedBatches) ? candidate.state.completedBatches : []) {
      const batchOrdinal = Number(rawOrdinal);
      if (!Number.isSafeInteger(batchOrdinal)
        || reusable.has(batchOrdinal)
        || failed.has(batchOrdinal)
        || recovered.has(batchOrdinal)) continue;
      const batch = manifest.batches[batchOrdinal];
      if (!batch) continue;
      // An artifact from a different indexer environment (e.g. the legacy
      // scip-php before an upgrade) is restaged, not reused.
      if (String(candidate.state.batches?.[batchOrdinal]?.indexerIdentity || "")
        !== String(batch.plan.indexerIdentity || "")) continue;
      const outputPath = path.join(
        candidate.sessionDir,
        `batch-${String(batchOrdinal).padStart(5, "0")}`,
        `${batch.plan.indexerId}.scip`,
      );
      try {
        const stat = await fs.promises.lstat(outputPath);
        if (!stat.isFile() || stat.size <= 0 || !validateSanitizedScipOutputFile(outputPath).ok) continue;
      } catch {
        continue;
      }
      reusable.set(batchOrdinal, {
        outputPath,
        sessionId: String(candidate.state.sessionId || path.basename(candidate.sessionDir)),
      });
    }
  }
  return reusable;
}

function scipBatchSessionMatchesManifest(state, manifest) {
  const status = String(state?.status || "").trim().toLowerCase();
  if (!new Set(["complete", "partial", "failed"]).has(status)) return false;
  if (state?.batchViewFormat !== SCIP_BATCH_VIEW_FORMAT_VERSION
    || String(state?.filesetHash || "") !== manifest.filesetHash
    || Number(state?.documentCount) !== manifest.documentCount
    || Number(state?.batchCount) !== manifest.batchCount
    || Number(state?.maxFiles) !== manifest.maxFiles
    || Number(state?.maxSourceBytes) !== manifest.maxSourceBytes
    || !Array.isArray(state?.batches)
    || state.batches.length !== manifest.batches.length) return false;
  return manifest.batches.every((batch, ordinal) => {
    const prior = state.batches[ordinal];
    return Number(prior?.batchOrdinal) === batch.batchOrdinal
      && String(prior?.batchHash || "") === batch.batchHash
      && String(prior?.language || "") === String(batch.plan.indexerId || "")
      && Array.isArray(prior?.paths)
      && prior.paths.length === batch.paths.length
      && prior.paths.every((repoRelPath, index) => repoRelPath === batch.paths[index]);
  });
}

/**
 * Operator-facing message for one failed `stageScipBatches` result row. Rows
 * from plans that are not batch-eligible come from whole-project fallback
 * staging and carry `fallbackWholeProject` instead of a `batchOrdinal`.
 *
 * @param {{ batchOrdinal?: number, fallbackWholeProject?: boolean, language?: string | null, error?: string | null }} row
 * @returns {string}
 */
export function formatScipStageFailure(row) {
  const label = row?.fallbackWholeProject === true
    ? "SCIP whole-project fallback"
    : `SCIP batch ${Number(row?.batchOrdinal) + 1}`;
  return `${label} failed (${row?.language || "unknown"}): ${row?.error || "unknown error"}`;
}

/**
 * Stage ordered, path-preserving SCIP batches and hand each completed artifact
 * to a bounded downstream lane. The callback's returned promise is the batch
 * acknowledgement; at most `maxInFlight` unacknowledged batches are retained.
 *
 * The acknowledgement may resolve to `{ ok, failed_documents }` to report what
 * intake actually recorded. Only the documents it acknowledges enter the
 * coverage receipt and let their batch be resumed by a later session; the rest
 * are written to the receipt as typed unavailable rows and stay retryable.
 *
 * @param {{
 *   repoRoot?: string,
 *   paths?: string[],
 *   scipDir?: string,
 *   mode?: string,
 *   config?: Record<string, any>,
 *   timeoutMs?: number | null,
 *   posseRoot?: string | null,
 *   onProgress?: ((event: Record<string, any>) => void) | null,
 *   onBatchReady?: ((file: string, info: Record<string, any>) => Promise<unknown> | unknown) | null,
 *   onFileUnavailable?: ((info: Record<string, any>) => Promise<unknown> | unknown) | null,
 * }} args
 */
export async function stageScipBatches({
  repoRoot,
  paths = [],
  scipDir = "",
  mode = "on",
  config = {},
  timeoutMs = null,
  posseRoot = null,
  onProgress = null,
  onBatchReady = null,
  onFileUnavailable = null,
  catchUpPaths = [],
} = {}) {
  const normalizedMode = normalizeAtlasScipMode(mode ?? config?.scipMode);
  const root = path.resolve(String(repoRoot || process.cwd()));
  const dir = path.resolve(String(scipDir || config?.scipDir || path.join(root, ".posse", "atlas", "scip")));
  if (!shouldRunScipPhase(normalizedMode)) {
    return { enabled: false, dir: null, files: [], staged: false, reason: "disabled", results: [] };
  }
  await fs.promises.mkdir(dir, { recursive: true });
  const lookup = resolveScipStagePlans({
    repoRoot: root,
    scipDir: dir,
    command: config?.scipIndexCommand ?? null,
    args: config?.scipIndexArgs ?? null,
    timeoutMs: timeoutMs ?? config?.scipIndexTimeoutMs ?? null,
    posseRoot,
    languages: config?.scipLanguages ?? config?.atlas_scip_languages ?? null,
  });
  const batchPlans = [];
  const fallbackPlans = [];
  for (const plan of lookup.plans) {
    if (await batchPlanEligible(root, plan)) batchPlans.push(plan);
    else fallbackPlans.push(plan);
  }
  const fallback = fallbackPlans.length > 0
    ? await ensureScipStaged({
        repoRoot: root, scipDir: dir, mode: normalizedMode,
        config: { ...config, scipLanguages: fallbackPlans.map((plan) => plan.indexerId).filter(Boolean) },
        timeoutMs, posseRoot, onProgress,
      })
    : { files: [], results: [] };
  const fallbackOutputKeys = new Set(fallbackPlans.map((plan) => normalizedFileKey(plan.outputPath)));
  const fallbackFiles = (fallback.files || []).filter((file) => fallbackOutputKeys.has(normalizedFileKey(file)));
  // A changed indexer environment invalidates every document the previous
  // receipt credits to it, not just the paths this warm was asked about.
  const indexerIdentities = scipPlanIndexerIdentities(batchPlans);
  const identityStalePaths = await scipCoveragePathsWithStaleIdentity({
    repoRoot: root,
    scipDir: dir,
    plans: batchPlans,
  });
  // Documents the caller found without a SCIP layer for their current
  // content. An interrupted session leaves them behind, and nothing about an
  // unchanged source file would ever bring them back into a later warm.
  const batchExtensions = new Set(batchPlans
    .flatMap((plan) => (Array.isArray(plan.sourceExtensions) ? plan.sourceExtensions : []))
    .map((extension) => String(extension || "").toLowerCase()));
  const requestedPaths = new Set(paths);
  const catchUp = (Array.isArray(catchUpPaths) ? catchUpPaths : [])
    .map((repoRelPath) => String(repoRelPath || ""))
    .filter((repoRelPath) => repoRelPath
      && !requestedPaths.has(repoRelPath)
      && batchExtensions.has(path.extname(repoRelPath).toLowerCase()));
  if (catchUp.length > 0) {
    emit(onProgress, `staging SCIP for ${catchUp.length} document${catchUp.length === 1 ? "" : "s"} an earlier session left without it`, {
      kind: "atlas.scip.coverage_catch_up",
      documents: catchUp.length,
    });
  }
  const stagedPaths = identityStalePaths.length > 0 || catchUp.length > 0
    ? uniqueBytewiseRepoPaths([...paths, ...identityStalePaths, ...catchUp])
    : paths;
  if (identityStalePaths.length > 0) {
    emit(onProgress, `restaging ${identityStalePaths.length} SCIP document${identityStalePaths.length === 1 ? "" : "s"} indexed by a replaced indexer`, {
      kind: "atlas.scip.indexer_changed",
      documents: identityStalePaths.length,
    });
  }
  const manifest = await buildScipBatchManifest({
    repoRoot: root,
    paths: stagedPaths,
    plans: batchPlans,
    maxFiles: config?.atlasScipBatchMaxFiles ?? config?.atlas_scip_batch_max_files,
    maxSourceBytes: config?.atlasScipBatchMaxSourceBytes ?? config?.atlas_scip_batch_max_source_bytes,
  });
  // A language with an indexer and nothing to stage this session is current,
  // not waiting: say so, or its row sits at zero for the whole boot.
  const stagedLanguages = new Set(manifest.batches.map((batch) => batch.plan.indexerId));
  for (const plan of batchPlans) {
    if (stagedLanguages.has(plan.indexerId)) continue;
    emit(onProgress, `SCIP for ${plan.indexerId} is current`, {
      kind: "atlas.scip.language_current",
      language: plan.indexerId,
      indexer: plan.label,
      source_languages: sourceLanguagesForPlan(plan),
    });
  }
  // Resolved once per stage: every batch view is cut from this HEAD, and the
  // isolated views have no `.git` for the indexer to read it from itself.
  const batchProjectVersion = await resolveCurrentHead(root);
  // One TypeScript project decision per plan and session: every batch view of
  // the plan extends the same repository configuration.
  /** @type {Map<unknown, import("./typescript-batch-project.js").TypeScriptBatchProject>} */
  const batchProjects = new Map(batchPlans
    .filter((plan) => plan.indexerId === "typescript")
    .map((plan) => [plan, resolveTypeScriptBatchProject(root, plan)]));
  const reusableBatches = await findReusableScipBatchOutputs({ scipDir: dir, manifest });
  const sessionId = sha256Hex(Buffer.from(
    `${manifest.filesetHash}\0${Date.now()}\0${process.pid}\0${Math.random()}`,
  )).slice(0, 32);
  const sessionDir = path.join(dir, "batches", sessionId);
  const sessionManifestPath = path.join(sessionDir, "manifest.json");
  const maxInFlight = positiveBatchLimit(
    config?.atlasScipBatchInFlight ?? config?.atlas_scip_batch_in_flight,
    DEFAULT_SCIP_BATCH_IN_FLIGHT,
  );
  const state = {
    sessionId,
    batchViewFormat: SCIP_BATCH_VIEW_FORMAT_VERSION,
    filesetHash: manifest.filesetHash,
    documentCount: manifest.documentCount,
    batchCount: manifest.batchCount,
    maxFiles: manifest.maxFiles,
    maxSourceBytes: manifest.maxSourceBytes,
    completedBatches: [],
    failedBatches: [],
    unacknowledgedBatches: [],
    recoveredBatches: [],
    resumedBatches: [],
    resumedFromSessions: [...new Set([...reusableBatches.values()].map((entry) => entry.sessionId))],
    unavailableDocuments: [],
    committedDocumentOrdinal: -1,
    status: "running",
    batches: manifest.batches.map((batch) => ({
      batchOrdinal: batch.batchOrdinal,
      firstDocumentOrdinal: batch.firstDocumentOrdinal,
      lastDocumentOrdinal: batch.lastDocumentOrdinal,
      documentsExpected: batch.documentsExpected,
      sourceBytes: batch.sourceBytes,
      batchHash: batch.batchHash,
      language: batch.plan.indexerId,
      ...(batch.plan.indexerIdentity ? { indexerIdentity: batch.plan.indexerIdentity } : {}),
      paths: batch.paths,
    })),
  };
  await writeBatchSessionManifest(sessionManifestPath, state);
  const fallbackExtensions = new Set(fallbackPlans.flatMap((plan) => plan.sourceExtensions || []).map((value) => String(value).toLowerCase()));
  for (const unavailable of manifest.unavailable) {
    if (unavailable.reason === "batch_indexer_unavailable"
      && fallbackExtensions.has(path.extname(unavailable.repo_rel_path).toLowerCase())) continue;
    await notifyFileUnavailable(onFileUnavailable, unavailable);
  }

  const files = [...fallbackFiles];
  const results = (fallback.results || []).map((row) => ({ ...row, fallbackWholeProject: true }));
  // Documents whose staged artifact was TAKEN IN by the ledger. A bisected
  // batch can acknowledge some documents while others fail permanently, so the
  // coverage receipt is built from this set rather than from the manifest: an
  // acknowledged receipt row must mean successful intake of that exact
  // document and hash, never an attempted or failed stage. Recording happens
  // when the acknowledgement RESOLVES, not when it is dispatched: the intake
  // lane reports per-document failure in its result, and a resolved
  // acknowledgement is not by itself evidence that the ledger accepted the
  // documents (see `resolveBatchIntakeOutcome`).
  const acknowledgedDocuments = new Map();
  /** @type {Map<string, { repoRelPath: string, contentHash: string, reason: string, error: string | null, plan: any }>} */
  const unavailableDocuments = new Map();
  const recordUnavailableDocument = (document, reason, error) => {
    const repoRelPath = String(document?.repoRelPath || "");
    if (!repoRelPath || acknowledgedDocuments.has(repoRelPath)) return;
    unavailableDocuments.set(repoRelPath, {
      repoRelPath,
      contentHash: String(document?.contentHash || ""),
      reason,
      error: error ? String(error) : null,
      plan: document?.plan || null,
    });
  };
  const syncUnavailableState = () => {
    state.unavailableDocuments = [...unavailableDocuments.values()].map((document) => ({
      repoRelPath: document.repoRelPath,
      contentHash: document.contentHash,
      reason: document.reason,
      error: document.error || document.reason,
    }));
  };
  // A language's batches interleave with other languages' in path order, so
  // the session-wide ordinal says nothing about one language being finished.
  const languageBatchCounts = new Map();
  const languageDocumentCounts = new Map();
  const languageBatchPositions = new Map();
  for (const batch of manifest.batches) {
    const language = batch.plan.indexerId;
    languageBatchPositions.set(batch, {
      ordinal: languageBatchCounts.get(language) || 0,
      documentsBefore: languageDocumentCounts.get(language) || 0,
    });
    languageBatchCounts.set(language, (languageBatchCounts.get(language) || 0) + 1);
    languageDocumentCounts.set(language, (languageDocumentCounts.get(language) || 0) + batch.documents.length);
  }
  const languageBatchFields = (batch) => ({
    language_batch_ordinal: languageBatchPositions.get(batch).ordinal,
    language_batch_count: languageBatchCounts.get(batch.plan.indexerId),
    language_documents_before: languageBatchPositions.get(batch).documentsBefore,
    language_documents_total: languageDocumentCounts.get(batch.plan.indexerId),
  });
  // Documents of each language whose intake outcome is known: acknowledged by
  // the ledger or recorded as unavailable. This is the language's real intake
  // progress; staging a batch only says its artifact was produced.
  const languageDocumentsResolved = new Map();
  const reportBatchResolved = (/** @type {any} */ batch, /** @type {number} */ acknowledged, /** @type {number} */ unavailable) => {
    const language = batch.plan.indexerId;
    const resolved = (languageDocumentsResolved.get(language) || 0) + batch.documents.length;
    languageDocumentsResolved.set(language, resolved);
    emit(onProgress, `acknowledged SCIP batch ${batch.batchOrdinal + 1}/${manifest.batchCount}`, {
      kind: "atlas.scip.batch_acknowledged",
      batch_ordinal: batch.batchOrdinal,
      batch_count: manifest.batchCount,
      documents_expected: batch.documentsExpected,
      documents_acknowledged: acknowledged,
      documents_unavailable: unavailable,
      language,
      source_languages: sourceLanguagesForPlan(batch.plan),
      ...languageBatchFields(batch),
      language_documents_resolved: resolved,
    });
  };
  const acknowledgeOldest = async (/** @type {any[]} */ inFlight) => {
    const pending = inFlight.shift();
    if (!pending) return;
    // Each staged artifact of this batch is resolved against the documents it
    // actually carried, so one failed recovery artifact cannot invalidate a
    // sibling artifact's acknowledged documents (or vice versa).
    const outcomes = await Promise.all(pending.parts.map((part) => (
      Promise.resolve(part.ack).then((result) => resolveBatchIntakeOutcome(result, part.documents))
    )));
    const outcome = {
      acknowledged: outcomes.flatMap((entry) => entry.acknowledged),
      unavailable: outcomes.flatMap((entry) => entry.unavailable),
    };
    for (const document of outcome.acknowledged) {
      const repoRelPath = String(document?.repoRelPath || "");
      if (!repoRelPath) continue;
      acknowledgedDocuments.set(repoRelPath, document);
      unavailableDocuments.delete(repoRelPath);
    }
    for (const entry of outcome.unavailable) {
      recordUnavailableDocument(entry.document, "batch_intake_not_acknowledged", entry.error);
    }
    if (outcome.unavailable.length === 0) {
      // Only a fully acknowledged batch may be resumed by a later session:
      // reuse skips the indexer, and a batch whose intake failed has no
      // durable downstream acknowledgement to inherit.
      state.completedBatches.push(pending.batch.batchOrdinal);
      if (pending.resumedFromSession) state.resumedBatches.push(pending.batch.batchOrdinal);
      state.committedDocumentOrdinal = Math.max(state.committedDocumentOrdinal, pending.batch.lastDocumentOrdinal);
    } else {
      state.unacknowledgedBatches.push(pending.batch.batchOrdinal);
    }
    syncUnavailableState();
    await writeBatchSessionManifest(sessionManifestPath, state);
    for (const entry of outcome.unavailable) {
      await notifyFileUnavailable(onFileUnavailable, {
        repo_rel_path: entry.document.repoRelPath,
        reason: "batch_intake_not_acknowledged",
        error: entry.error || "SCIP intake did not acknowledge the document",
      });
    }
    reportBatchResolved(pending.batch, outcome.acknowledged.length, outcome.unavailable.length);
  };

  try {
    for (const file of fallbackFiles) {
      const plan = fallbackPlans.find((candidate) => normalizedFileKey(candidate.outputPath) === normalizedFileKey(file));
      await Promise.resolve(typeof onBatchReady === "function" ? onBatchReady(file, {
        session_id: sessionId,
        batch_ordinal: null,
        batch_count: manifest.batchCount,
        repo_rel_paths: pathsForPlan(paths, plan),
        language: plan?.indexerId || null,
        indexer: plan?.label || null,
        source_languages: sourceLanguagesForPlan(plan || {}),
        fallback_whole_project: true,
      }) : undefined);
    }
    // Each language's batches form an independent lane with its own intake
    // window. Lanes run concurrently, so a language finishes when its own
    // batches do instead of queueing behind every other language's in path
    // order; within a lane the batches stay sequential.
    const stageBatch = async (/** @type {any} */ batch, /** @type {any[]} */ inFlight) => {
      while (inFlight.length >= maxInFlight) await acknowledgeOldest(inFlight);
      const reusable = reusableBatches.get(batch.batchOrdinal);
      if (reusable) {
        const batchSha256 = sha256Hex(await fs.promises.readFile(reusable.outputPath));
        const info = {
          session_id: sessionId,
          resumed_from_session_id: reusable.sessionId,
          batch_ordinal: batch.batchOrdinal,
          batch_count: manifest.batchCount,
          first_document_ordinal: batch.firstDocumentOrdinal,
          documents_expected: batch.documentsExpected,
          batch_sha256: batchSha256,
          manifest_batch_hash: batch.batchHash,
          repo_rel_paths: batch.paths,
          content_hashes: Object.fromEntries(batch.documents.map((document) => [
            document.repoRelPath,
            document.contentHash,
          ])),
          language: batch.plan.indexerId,
          indexer: batch.plan.label,
          source_languages: sourceLanguagesForPlan(batch.plan),
          reused: true,
        };
        files.push(reusable.outputPath);
        results.push({
          ok: true,
          staged: true,
          reused: true,
          resumedFromSession: reusable.sessionId,
          documentsAcknowledged: batch.documents.length,
          documentsUnavailable: 0,
          batchOrdinal: batch.batchOrdinal,
          firstDocumentOrdinal: batch.firstDocumentOrdinal,
          documentsExpected: batch.documentsExpected,
          language: batch.plan.indexerId,
          source_languages: sourceLanguagesForPlan(batch.plan),
          outputPath: reusable.outputPath,
        });
        const ack = batchAcknowledgement(onBatchReady, reusable.outputPath, info);
        inFlight.push({
          batch,
          parts: [{ ack, documents: batch.documents }],
          resumedFromSession: reusable.sessionId,
        });
        emit(onProgress, `reused SCIP batch ${batch.batchOrdinal + 1}/${manifest.batchCount}`, {
          kind: "atlas.scip.batch_reused",
          batch_ordinal: batch.batchOrdinal,
          batch_count: manifest.batchCount,
          documents_expected: batch.documentsExpected,
          language: batch.plan.indexerId,
          source_languages: sourceLanguagesForPlan(batch.plan),
          ...languageBatchFields(batch),
          resumed_from_session_id: reusable.sessionId,
        });
        return;
      }
      emit(onProgress, `staging SCIP batch ${batch.batchOrdinal + 1}/${manifest.batchCount} (${batch.documentsExpected} documents)`, {
        kind: "atlas.scip.batch_staging_started",
        batch_ordinal: batch.batchOrdinal,
        batch_count: manifest.batchCount,
        first_document_ordinal: batch.firstDocumentOrdinal,
        documents_expected: batch.documentsExpected,
        source_bytes: batch.sourceBytes,
        language: batch.plan.indexerId,
        source_languages: sourceLanguagesForPlan(batch.plan),
        ...languageBatchFields(batch),
      });
      const project = batchProjects.get(batch.plan) || null;
      // An unloadable repository tsconfig fails every document identically;
      // isolating documents would only repeat the same failure.
      const recovered = project?.mode === "invalid"
        ? {
            ok: false,
            recovered: false,
            outputs: [],
            unavailable: batch.documents.map((document) => ({
              document,
              reason: "batch_project_invalid",
              error: project.error,
            })),
            error: project.error,
          }
        : await stageScipBatchWithRecovery({
            root,
            sessionDir,
            batch,
            onProgress,
            projectVersion: batchProjectVersion,
            project,
          });
      const result = {
        ok: recovered.ok,
        staged: recovered.outputs.length > 0,
        recovered: recovered.recovered,
        documentsAcknowledged: recovered.outputs
          .reduce((total, output) => total + (output.batch?.documents?.length || 0), 0),
        documentsUnavailable: recovered.unavailable.length,
        batchOrdinal: batch.batchOrdinal,
        firstDocumentOrdinal: batch.firstDocumentOrdinal,
        documentsExpected: batch.documentsExpected,
        language: batch.plan.indexerId,
        source_languages: sourceLanguagesForPlan(batch.plan),
        outputPath: recovered.outputs[0]?.staged?.outputPath || null,
        error: recovered.ok ? undefined : recovered.error,
      };
      results.push(result);
      if (!recovered.ok) {
        state.failedBatches.push(batch.batchOrdinal);
        for (const unavailable of recovered.unavailable) {
          recordUnavailableDocument(
            unavailable.document,
            unavailable.reason || "batch_stage_failed",
            unavailable.error || recovered.error,
          );
        }
        syncUnavailableState();
        await writeBatchSessionManifest(sessionManifestPath, state);
        for (const unavailable of recovered.unavailable) {
          await notifyFileUnavailable(onFileUnavailable, {
            repo_rel_path: unavailable.document.repoRelPath,
            reason: unavailable.reason || "batch_stage_failed",
            error: unavailable.error || recovered.error || "SCIP batch staging failed",
          });
        }
        reportBatchResolved(batch, 0, batch.documents.length);
        return;
      }
      if (recovered.recovered) state.recoveredBatches.push(batch.batchOrdinal);
      for (const unavailable of recovered.unavailable) {
        recordUnavailableDocument(
          unavailable.document,
          unavailable.reason || "batch_document_stage_failed",
          unavailable.error || "SCIP document staging failed",
        );
        syncUnavailableState();
        await notifyFileUnavailable(onFileUnavailable, {
          repo_rel_path: unavailable.document.repoRelPath,
          reason: unavailable.reason || "batch_document_stage_failed",
          error: unavailable.error || "SCIP document staging failed",
        });
      }
      const acknowledgements = [];
      for (const output of recovered.outputs) {
        const stagedBatch = output.batch;
        const staged = output.staged;
        files.push(staged.outputPath);
        const info = {
          session_id: sessionId,
          batch_ordinal: batch.batchOrdinal,
          recovery_batch_ordinal: stagedBatch.batchOrdinal,
          batch_count: manifest.batchCount,
          first_document_ordinal: stagedBatch.firstDocumentOrdinal,
          documents_expected: stagedBatch.documentsExpected,
          batch_sha256: staged.sha256,
          manifest_batch_hash: stagedBatch.batchHash,
          repo_rel_paths: stagedBatch.paths,
          content_hashes: Object.fromEntries(stagedBatch.documents.map((document) => [
            document.repoRelPath,
            document.contentHash,
          ])),
          language: stagedBatch.plan.indexerId,
          indexer: stagedBatch.plan.label,
          source_languages: sourceLanguagesForPlan(stagedBatch.plan),
        };
        acknowledgements.push({
          ack: batchAcknowledgement(onBatchReady, staged.outputPath, info),
          documents: stagedBatch.documents,
        });
      }
      inFlight.push({ batch, parts: acknowledgements });
      emit(onProgress, `staged SCIP batch ${batch.batchOrdinal + 1}/${manifest.batchCount}`, {
        kind: "atlas.scip.batch_staged",
        batch_ordinal: batch.batchOrdinal,
        batch_count: manifest.batchCount,
        first_document_ordinal: batch.firstDocumentOrdinal,
        documents_expected: batch.documentsExpected,
        documents_acknowledged: result.documentsAcknowledged,
        documents_unavailable: result.documentsUnavailable,
        language: batch.plan.indexerId,
        source_languages: sourceLanguagesForPlan(batch.plan),
        ...languageBatchFields(batch),
      });
    };
    /** @type {Map<string, any[]>} */
    const lanes = new Map();
    for (const batch of manifest.batches) {
      const language = String(batch.plan.indexerId);
      if (!lanes.has(language)) lanes.set(language, []);
      /** @type {any[]} */ (lanes.get(language)).push(batch);
    }
    // Every lane settles before a failure propagates, so no lane's indexer is
    // left running against a session already recorded as failed.
    const laneOutcomes = await Promise.allSettled([...lanes.values()].map(async (batches) => {
      /** @type {any[]} */
      const inFlight = [];
      try {
        for (const batch of batches) await stageBatch(batch, inFlight);
      } finally {
        while (inFlight.length > 0) await acknowledgeOldest(inFlight);
      }
    }));
    const laneFailure = laneOutcomes.find((outcome) => outcome.status === "rejected");
    if (laneFailure) throw /** @type {PromiseRejectedResult} */ (laneFailure).reason;
    // Lanes interleave; the session record stays in manifest order.
    const byOrdinal = (/** @type {number} */ left, /** @type {number} */ right) => left - right;
    for (const key of ["completedBatches", "failedBatches", "unacknowledgedBatches", "recoveredBatches", "resumedBatches"]) {
      /** @type {any} */ (state)[key].sort(byOrdinal);
    }
    results.sort((left, right) => (
      (Number.isInteger(left.batchOrdinal) ? left.batchOrdinal : -1) - (Number.isInteger(right.batchOrdinal) ? right.batchOrdinal : -1)
    ));
    state.status = state.failedBatches.length > 0 ? "partial" : "complete";
    await writeBatchSessionManifest(sessionManifestPath, state);
    let batchCoverage = null;
    if (state.status === "complete") {
      const head = await resolveCurrentHead(root);
      if (head) {
        // Only acknowledged documents are recorded. Every path this intake
        // attempted stays in `replacedPaths`, so a document that failed to
        // stage drops its prior receipt row instead of inheriting a stale
        // acknowledgement: it remains retryable and cannot prove exact boot.
        const documents = await mergeScipBatchCoverageDocuments({
          repoRoot: root,
          scipDir: dir,
          replacedPaths: stagedPaths,
          documents: [...acknowledgedDocuments.values()].map((document) => ({
            repo_rel_path: document.repoRelPath,
            content_hash: document.contentHash,
            source_languages: sourceLanguagesForPlan(document.plan),
          })),
        });
        // Every document this intake attempted and could not record is named
        // in the same receipt. Silence would let a later boot at this OID read
        // an unexamined document as merely omitted by the indexer and prove
        // exactness over it; the typed row makes the gap retryable evidence.
        const unavailable = await mergeScipBatchUnavailableDocuments({
          repoRoot: root,
          scipDir: dir,
          replacedPaths: stagedPaths,
          acknowledgedPaths: documents.map((document) => document.repo_rel_path),
          documents: [...unavailableDocuments.values()].map((document) => ({
            repo_rel_path: document.repoRelPath,
            content_hash: document.contentHash,
            reason: document.reason,
            source_languages: sourceLanguagesForPlan(document.plan),
          })),
        });
        const previousCoverage = await readScipBatchCoverage(dir);
        batchCoverage = await writeScipBatchCoverage({
          scipDir: dir,
          head,
          filesetHash: sha256Hex(Buffer.from(JSON.stringify({ documents, unavailable }))),
          documents,
          unavailableDocuments: unavailable,
          indexerIdentities: { ...(previousCoverage?.indexer_identities || {}), ...indexerIdentities },
        });
      }
    }
    return {
      enabled: true,
      dir,
      files,
      staged: files.length > 0,
      reason: state.status,
      results,
      sessionId,
      sessionManifestPath,
      // Sessions whose outputs this one reused: a full session's reclaim
      // anchor must keep them alongside the session itself.
      resumedFromSessions: state.resumedFromSessions,
      manifest,
      batchCoverage,
      unavailableDocuments: [...unavailableDocuments.values()].map((document) => ({
        repo_rel_path: document.repoRelPath,
        content_hash: document.contentHash,
        reason: document.reason,
        error: document.error || document.reason,
      })),
    };
  } catch (err) {
    state.status = "failed";
    state.error = formatAtlasError(err);
    await writeBatchSessionManifest(sessionManifestPath, state).catch(() => {});
    throw err;
  }
}

/**
 * @param {{ root: string, sessionDir: string, batch: any, onProgress?: ((event: Record<string, any>) => void) | null, projectVersion?: string | null, project?: import("./typescript-batch-project.js").TypeScriptBatchProject | null }} args
 * @returns {Promise<ScipIndexerRunResult & { outputPath: string, sha256?: string }>}
 */
async function stageScipBatch({ root, sessionDir, batch, onProgress, projectVersion = null, project = null }) {
  const batchName = `batch-${String(batch.batchOrdinal).padStart(5, "0")}`;
  const outputDir = path.join(sessionDir, batchName);
  const outputPath = path.join(outputDir, `${batch.plan.indexerId}.scip`);
  const viewParent = path.join(sessionDir, ".project-views");
  await fs.promises.mkdir(outputDir, { recursive: true });
  await fs.promises.mkdir(viewParent, { recursive: true });
  const viewRoot = await fs.promises.mkdtemp(path.join(viewParent, `${batchName}-`));
  try {
    for (const document of batch.documents) {
      const sourcePath = path.join(root, document.repoRelPath);
      const viewPath = path.join(viewRoot, document.repoRelPath);
      await fs.promises.mkdir(path.dirname(viewPath), { recursive: true });
      await fs.promises.copyFile(sourcePath, viewPath);
      const copiedHash = sha256Hex(await fs.promises.readFile(viewPath));
      if (copiedHash !== document.contentHash) {
        return { ok: false, outputPath, error: `source changed while staging ${document.repoRelPath}` };
      }
    }
    await writeBatchProjectMetadata(root, viewRoot, batch, project);
    const rewritten = planWithProjectVersion(
      planWithOutputPath(batch.plan, outputPath),
      projectVersion,
    );
    if (!rewritten.replaced) {
      return { ok: false, outputPath, error: `SCIP batch plan does not reference ${batch.plan.outputPath}` };
    }
    if (batch.plan.indexerId === "python"
      && rewritten.plan.args.some((arg) => String(arg).trim() === "--target-only")) {
      return { ok: false, outputPath, error: "Python SCIP batch staging forbids --target-only" };
    }
    const key = `batch::${normalizedFileKey(outputPath)}`;
    const waitMs = Math.max(30_000, Number(rewritten.plan.timeoutMs || 0) + 30_000);
    const run = await SCIP_STAGE_GATE.run(key, () => runScipIndexerAtomic(rewritten.plan, {
      cwd: viewRoot,
      repoRoot: root,
      allowedPaths: batch.paths,
      onProgress,
    }), { label: `SCIP batch ${batch.batchOrdinal}`, waitMs });
    if (!run.ok) return { ...run, outputPath };
    const bytes = await fs.promises.readFile(outputPath);
    return { ...run, ok: true, outputPath, sha256: sha256Hex(bytes) };
  } finally {
    try { await fs.promises.rm(viewRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

const SCIP_MEMORY_EXHAUSTION_RE = /heap out of memory|allocation failed|\benomem\b/iu;

async function stageScipBatchWithRecovery({ root, sessionDir, batch, onProgress, projectVersion = null, project = null }) {
  const attempt = async (candidate, candidateProject = project) => {
    try {
      return await stageScipBatch({ root, sessionDir, batch: candidate, onProgress, projectVersion, project: candidateProject });
    } catch (error) {
      return { ok: false, outputPath: null, error: formatAtlasError(error) };
    }
  };
  // A lone document that exhausted the indexer's memory fails identically on
  // an unchanged retry: the cost is its import closure, which a repository
  // view loads in full. Its second attempt leaves imports unresolved, so the
  // document is indexed by itself instead of being dropped.
  const retryDocument = (candidate, failure) => {
    if (candidate.plan.indexerId !== "typescript" || project?.mode !== "repository"
      || !SCIP_MEMORY_EXHAUSTION_RE.test(String(failure?.error || ""))) {
      return attempt(candidate);
    }
    emit(onProgress, `indexing ${candidate.paths[0]} without its imports; loading them exhausted the indexer's memory`, {
      kind: "atlas.scip.batch_document_isolated",
      batch_ordinal: batch.batchOrdinal,
      repo_rel_path: candidate.paths[0],
      language: candidate.plan.indexerId,
      source_languages: sourceLanguagesForPlan(candidate.plan),
    });
    return attempt(candidate, { ...project, isolateImports: true });
  };
  const initial = await attempt(batch);
  if (initial.ok && initial.outputPath) {
    return { ok: true, recovered: false, outputs: [{ batch, staged: initial }], unavailable: [], error: null };
  }
  if (batch.documents.length <= 1) {
    const retry = await retryDocument(batch, initial);
    if (retry.ok && retry.outputPath) {
      return { ok: true, recovered: true, outputs: [{ batch, staged: retry }], unavailable: [], error: null };
    }
    const reason = deterministicScipSyntaxFailure(initial.error, retry.error)
      ? "batch_document_unsupported_syntax"
      : "batch_document_stage_failed";
    return {
      ok: true,
      recovered: true,
      outputs: [],
      unavailable: batch.documents.map((document) => ({
        document,
        reason,
        error: retry.error || initial.error,
      })),
      error: retry.error || initial.error || "SCIP document staging failed",
    };
  }
  emit(onProgress, `SCIP batch ${batch.batchOrdinal + 1} failed; isolating source documents`, {
    kind: "atlas.scip.batch_recovery_started",
    batch_ordinal: batch.batchOrdinal,
    documents_expected: batch.documentsExpected,
    error: initial.error || null,
  });
  const recover = async (candidate, suffix) => {
    const staged = await attempt(candidate);
    if (staged.ok && staged.outputPath) {
      return { outputs: [{ batch: candidate, staged }], unavailable: [] };
    }
    if (candidate.documents.length <= 1) {
      const retry = await retryDocument(candidate, staged);
      if (retry.ok && retry.outputPath) {
        return { outputs: [{ batch: candidate, staged: retry }], unavailable: [] };
      }
      const reason = deterministicScipSyntaxFailure(staged.error, retry.error)
        ? "batch_document_unsupported_syntax"
        : "batch_document_stage_failed";
      return {
        outputs: [],
        unavailable: candidate.documents.map((document) => ({
          document,
          reason,
          error: retry.error || staged.error,
        })),
      };
    }
    const midpoint = Math.ceil(candidate.documents.length / 2);
    const left = scipRecoveryBatch(candidate, candidate.documents.slice(0, midpoint), `${suffix}a`);
    const right = scipRecoveryBatch(candidate, candidate.documents.slice(midpoint), `${suffix}b`);
    const [leftResult, rightResult] = await Promise.all([
      recover(left, `${suffix}a`),
      recover(right, `${suffix}b`),
    ]);
    return {
      outputs: [...leftResult.outputs, ...rightResult.outputs],
      unavailable: [...leftResult.unavailable, ...rightResult.unavailable],
    };
  };
  const midpoint = Math.ceil(batch.documents.length / 2);
  const [leftResult, rightResult] = await Promise.all([
    recover(scipRecoveryBatch(batch, batch.documents.slice(0, midpoint), "ra"), "ra"),
    recover(scipRecoveryBatch(batch, batch.documents.slice(midpoint), "rb"), "rb"),
  ]);
  const recovered = {
    outputs: [...leftResult.outputs, ...rightResult.outputs],
    unavailable: [...leftResult.unavailable, ...rightResult.unavailable],
  };
  const ok = recovered.outputs.length > 0;
  return {
    ok,
    recovered: true,
    ...recovered,
    error: ok ? null : (initial.error || "SCIP batch staging failed for every isolated document"),
  };
}

function deterministicScipSyntaxFailure(firstError, secondError) {
  const first = String(firstError || "").trim();
  const second = String(secondError || "").trim();
  if (!first || first !== second) return false;
  // Only an exact, repeated parser/compiler diagnostic may be discharged by
  // the complementary Tree-sitter layer. Authentication, transport, resource,
  // process, and tool-availability failures remain retryable hard failures.
  const infrastructure = /(?:heartbeat|pulse token|auth(?:entication)? unavailable|timed? out|timeout|out of memory|\benomem\b|\beacces\b|\benoent\b|\bspawn\b|\bsig(?:kill|term|abrt|segv)\b|killed)/iu;
  if (infrastructure.test(first)) return false;
  return /(?:syntax\s*error|parse(?:r|error|sourcefile|statement|declaration|expression|variable)|unexpected token)/iu.test(first);
}

function scipRecoveryBatch(parent, documents, suffix) {
  const paths = documents.map((document) => document.repoRelPath);
  return {
    ...parent,
    batchOrdinal: `${parent.batchOrdinal}-${suffix}`,
    firstDocumentOrdinal: documents[0]?.documentOrdinal ?? parent.firstDocumentOrdinal,
    lastDocumentOrdinal: documents.at(-1)?.documentOrdinal ?? parent.lastDocumentOrdinal,
    documentsExpected: documents.length,
    sourceBytes: documents.reduce((total, document) => total + Number(document.sourceBytes || 0), 0),
    batchHash: sha256Hex(Buffer.from(JSON.stringify(documents.map((document) => ({
      ordinal: document.documentOrdinal,
      path: document.repoRelPath,
      content_hash: document.contentHash,
      source_bytes: document.sourceBytes,
    }))))),
    paths,
    documents,
  };
}

async function writeBatchProjectMetadata(root, viewRoot, batch, project) {
  if (batch.plan.indexerId === "typescript" && project?.mode === "repository") {
    await writeTypeScriptBatchProject({
      repoRoot: root,
      viewRoot,
      paths: batch.paths,
      project: batch.isolateImports ? { ...project, isolateImports: true } : project,
    });
    return;
  }
  if (batch.plan.indexerId === "typescript") {
    await fs.promises.writeFile(path.join(viewRoot, "tsconfig.json"), JSON.stringify({
      compilerOptions: { allowJs: true },
      files: batch.paths,
      exclude: GENERATED_INFER_TSCONFIG.exclude,
    }), "utf8");
    return;
  }
  if (batch.plan.indexerId === "php") {
    await fs.promises.writeFile(path.join(viewRoot, "composer.json"), JSON.stringify({
      autoload: { classmap: batch.paths },
    }), "utf8");
    const vendor = path.join(root, "vendor");
    if (await fileExists(path.join(vendor, "autoload.php"))) {
      await fs.promises.symlink(vendor, path.join(viewRoot, "vendor"), process.platform === "win32" ? "junction" : "dir");
    }
    return;
  }
  if (batch.plan.indexerId === "python") {
    for (const name of ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile"]) {
      const source = path.join(root, name);
      if (!await fileExists(source)) continue;
      await fs.promises.copyFile(source, path.join(viewRoot, name));
    }
    // Always pin the isolated view to its already-sanitized batch manifest.
    // Two independent defaults otherwise empty the SCIP output:
    //   1. Pyright excludes every dot-directory (`**/.*`), so a batch holding
    //      only a tracked helper such as `.github/workflows/release.py` indexes
    //      nothing.
    //   2. The `pyproject.toml` copied above is the *repository's*, and its
    //      `[tool.pyright] include`/`exclude` describes the real tree, not this
    //      view. pydantic pins `include = ['pydantic', 'tests/test_pipeline.py']`,
    //      which reports `Total Project Files 0` for every batch outside that
    //      scope.
    // The view contains exactly `batch.paths`, so pinning include to it is the
    // truth of the view rather than a widening. A non-empty explicit exclude
    // list prevents scip-python from restoring its dot-directory default while
    // retaining ordinary generated dependency exclusions.
    await fs.promises.writeFile(path.join(viewRoot, "scip-pyrightconfig.json"), JSON.stringify({
      include: batch.paths,
      exclude: ["**/node_modules", "**/__pycache__"],
    }), "utf8");
  }
  // scip-python indexes the isolated project view with its ordinary `index`
  // command. Deliberately do not add or invoke --target-only: it emits empty
  // relative paths and breaks safe merge/parity.
}

async function batchPlanEligible(root, plan) {
  const indexer = String(plan?.indexerId || "");
  if (!SCIP_BATCH_STAGE_INDEXERS.has(indexer)) return false;
  if (indexer === "php" && !await fileExists(path.join(root, "vendor", "autoload.php"))) return false;
  return true;
}

/**
 * @param {ScipStagePlan[]} plans
 * @returns {Record<string, string>} indexer id -> identity, for plans that carry one
 */
function scipPlanIndexerIdentities(plans) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const plan of plans || []) {
    const identity = String(plan?.indexerIdentity || "");
    if (identity && plan?.indexerId) out[String(plan.indexerId)] = identity;
  }
  return out;
}

/**
 * Paths the current coverage receipt credits to a plan whose indexer identity
 * differs from the one recorded when the receipt was written (a receipt from
 * before identities were recorded counts as different). Deleted files drop
 * out; they have nothing to restage.
 *
 * @param {{ repoRoot: string, scipDir: string, plans: ScipStagePlan[] }} input
 * @returns {Promise<string[]>}
 */
export async function scipCoveragePathsWithStaleIdentity({ repoRoot, scipDir, plans }) {
  const receipt = await readScipBatchCoverage(scipDir);
  if (!receipt) return [];
  const recorded = receipt.indexer_identities && typeof receipt.indexer_identities === "object"
    ? receipt.indexer_identities
    : {};
  const staleLanguages = new Set();
  for (const plan of plans || []) {
    const identity = String(plan?.indexerIdentity || "");
    if (!identity || String(recorded[String(plan.indexerId)] || "") === identity) continue;
    for (const language of sourceLanguagesForPlan(plan)) staleLanguages.add(language);
  }
  if (staleLanguages.size === 0) return [];
  const root = path.resolve(String(repoRoot || process.cwd()));
  const out = [];
  for (const document of [...(receipt.documents || []), ...(receipt.unavailable_documents || [])]) {
    const repoRelPath = String(document?.repo_rel_path || "");
    if (!isCanonicalRepoPath(repoRelPath)) continue;
    const languages = Array.isArray(document?.source_languages) ? document.source_languages : [];
    if (!languages.some((language) => staleLanguages.has(String(language || "").toLowerCase()))) continue;
    if (!await fileExists(path.join(root, repoRelPath))) continue;
    out.push(repoRelPath);
  }
  return uniqueBytewiseRepoPaths(out);
}

function pathsForPlan(paths, plan) {
  const extensions = new Set((plan?.sourceExtensions || []).map((value) => String(value).toLowerCase()));
  return uniqueBytewiseRepoPaths(paths).filter((repoRelPath) => extensions.has(path.extname(repoRelPath).toLowerCase()));
}

async function writeBatchSessionManifest(filePath, state) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.staging`;
  try {
    await fs.promises.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await replaceFile(tempPath, filePath);
  } finally {
    try { await fs.promises.rm(tempPath, { force: true }); } catch { /* best effort */ }
  }
}

async function notifyFileUnavailable(callback, info) {
  if (typeof callback !== "function") return;
  try { await callback(info); } catch { /* completion notifications are observational */ }
}

/**
 * Interpret one batch acknowledgement against the documents that batch handed
 * to intake.
 *
 * The downstream lane reports its outcome by resolving to
 * `{ ok, failed_documents }`. `ok: false` means the artifact never reached the
 * ledger at all, so no document in it was taken in; `failed_documents` names
 * the documents the ledger refused while the rest of the artifact committed.
 * Documents the indexer legitimately omitted from the artifact are not
 * reported as failures and stay acknowledged, which is what lets a
 * complementary tree-sitter layer prove them.
 *
 * A callback that resolves to anything unstructured keeps the original
 * contract: resolving is the acknowledgement, rejecting aborts the stage.
 *
 * @param {unknown} result
 * @param {Array<{ repoRelPath: string, contentHash: string, plan: any }>} documents
 * @returns {{ acknowledged: any[], unavailable: Array<{ document: any, error: string | null }> }}
 */
function resolveBatchIntakeOutcome(result, documents) {
  const dispatched = Array.isArray(documents) ? documents : [];
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { acknowledged: dispatched, unavailable: [] };
  }
  const report = /** @type {Record<string, any>} */ (result);
  if (report.ok === false) {
    const error = String(report.error || report.reason || "SCIP intake did not acknowledge the batch");
    return { acknowledged: [], unavailable: dispatched.map((document) => ({ document, error })) };
  }
  const failedByPath = new Map();
  for (const entry of Array.isArray(report.failed_documents) ? report.failed_documents : []) {
    const repoRelPath = String(entry?.repo_rel_path || "");
    if (repoRelPath) failedByPath.set(repoRelPath, entry);
  }
  if (failedByPath.size === 0) return { acknowledged: dispatched, unavailable: [] };
  const acknowledged = [];
  const unavailable = [];
  for (const document of dispatched) {
    const failure = failedByPath.get(String(document?.repoRelPath || ""));
    if (failure) unavailable.push({ document, error: String(failure.reason || "SCIP intake failed for the document") });
    else acknowledged.push(document);
  }
  return { acknowledged, unavailable };
}

function batchAcknowledgement(callback, file, info) {
  let acknowledgement;
  try {
    acknowledgement = typeof callback === "function"
      ? Promise.resolve(callback(file, info))
      : Promise.resolve();
  } catch (err) {
    acknowledgement = Promise.reject(err);
  }
  // Batches are staged ahead of the bounded downstream lane. Observe a fast
  // rejection immediately so Node does not report it as unhandled while an
  // older acknowledgement is still at the head of the queue; awaiting this
  // same promise later continues to propagate the original failure.
  return observeBatchAcknowledgement(acknowledgement);
}

function observeBatchAcknowledgement(acknowledgement) {
  acknowledgement.catch(() => {});
  return acknowledgement;
}

function positiveBatchLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}


function normalizedFileKey(file) {
  const normalized = path.resolve(String(file || "")).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function notifyFileReady(onFileReady, file, info = {}) {
  if (typeof onFileReady !== "function") return;
  const readyFile = String(file || "");
  if (!readyFile) return;
  try {
    onFileReady(readyFile, info && typeof info === "object" ? info : {});
  } catch {
    // Progress/intake notifications are observational; staging owns success.
  }
}

/**
 * Canonical files leave the stager only when their staged snapshot carries the
 * current sanitizer policy. Raw residue (a pre-sanitizer meta, a recovered
 * orphan, a failed restage over either) stays on disk but is never handed to
 * intake.
 *
 * @param {string[]} files
 * @param {((event: Record<string, any>) => void) | null} onProgress
 * @returns {Promise<string[]>}
 */
async function filesWithCurrentSanitizer(files, onProgress = null) {
  const admitted = [];
  const withheld = [];
  for (const file of files) {
    if (stagedSanitizerPolicyIsCurrent(await readStagerMeta(file))) admitted.push(file);
    else withheld.push(path.basename(file));
  }
  if (withheld.length > 0) {
    emit(onProgress, `withholding ${withheld.length} staged SCIP file${withheld.length === 1 ? "" : "s"} without current sanitizer metadata: ${withheld.join(", ")}`);
  }
  return admitted;
}

function notifyFilesReady(onFileReady, files, info = {}) {
  const seen = new Set();
  for (const file of Array.isArray(files) ? files : []) {
    const key = normalizedFileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    notifyFileReady(onFileReady, file, info);
  }
}

function resolvePlanFilesetContext(repoRoot, plan, meta, currentHead, policy = "smart") {
  const normalizedPolicy = normalizeScipRestagePolicy(policy);
  if (normalizedPolicy === "never") return emptyFilesetContext("policy_never");
  if (normalizedPolicy === "missing") return emptyFilesetContext("policy_missing");

  const ref = currentHead || null;
  const current = computeScipPlanFilesetHash({ repoRoot, plan, ref });
  const previousHash = resolvePreviousPlanFilesetHash(repoRoot, plan, meta);
  return {
    current,
    currentHash: current.ok ? current.hash : null,
    previousHash,
  };
}

function resolvePreviousPlanFilesetHash(repoRoot, plan, meta) {
  const staged = stagedMetaForFilesetFallback(meta);
  if (!staged || typeof staged !== "object") return null;
  const existing = String(staged.fileset_hash || "");
  if (existing) return existing;
  const previousHead = String(staged.head || "").trim();
  if (!previousHead) return null;
  const previous = computeScipPlanFilesetHash({ repoRoot, plan, ref: previousHead });
  return previous.ok ? previous.hash : null;
}

function stagedMetaForFilesetFallback(meta) {
  if (!meta || typeof meta !== "object") return null;
  const status = String(meta.status || "staged").trim().toLowerCase();
  if (status === "failed") {
    return meta.previous_staged && typeof meta.previous_staged === "object"
      ? stagedMetaForFilesetFallback(meta.previous_staged)
      : null;
  }
  return meta;
}

function emptyFilesetContext(reason) {
  return {
    current: { ok: false, hash: null, files: 0, source: "skipped", ref: null, reason },
    currentHash: null,
    previousHash: null,
  };
}

async function refreshSkippedStagerMetadata(rows, currentHead, onProgress = null) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.existingOutput || row?.decision?.action === "stage") continue;
    const reason = String(row?.decision?.reason || "");
    if (reason === "already_staged" || reason.startsWith("policy_never")) continue;
    // A failure-backoff skip must keep its failed meta intact — rewriting it
    // as "staged" would erase the attempt count and fake freshness.
    if (reason === "failure_backoff") continue;
    const filesetHash = row?.fileset?.currentHash || null;
    if (!filesetHash) continue;
    const meta = row.meta || null;
    const status = String(meta?.status || "").trim().toLowerCase();
    const alreadyCurrent = status === "staged"
      && String(meta?.head || "") === String(currentHead || "")
      && String(meta?.fileset_hash || "") === String(filesetHash);
    if (alreadyCurrent) continue;
    const metaResult = await writeStagerMeta(row.plan.outputPath, buildStagerMeta(row.plan, {
      head: currentHead,
      commandArgsHash: computeCommandArgsHash(row.plan),
      filesetHash,
      // A refresh records no new run; carry the last real duration forward so
      // history-aware stage timeouts survive head-only meta refreshes.
      durationMs: Number(stagedMetaForFilesetFallback(meta)?.staged_duration_ms) || null,
    }));
    if (!metaResult.ok) {
      emit(onProgress, `SCIP restage metadata refresh failed for ${path.basename(row.plan.outputPath)}: ${metaResult.error || "unknown"}`, {
        kind: "atlas.scip.restage_meta_failed",
        language: row.plan.indexerId || null,
        indexer: row.plan.label || null,
        source_languages: sourceLanguagesForPlan(row.plan),
      });
    }
  }
}

/**
 * @param {{
 *   repoRoot?: string,
 *   scipDir?: string,
 *   config?: Record<string, any>,
 *   command?: string | null,
 *   args?: string[] | string | null,
 *   timeoutMs?: number | null,
 *   posseRoot?: string | null,
 *   head?: string | null, // Already observed commit; undefined probes Git.
 * }} args
 * @returns {Promise<{ policy: string, currentHead: string | null, rows: Array<Record<string, any>> }>}
 */
export async function describeScipStagingState({
  repoRoot,
  scipDir = "",
  config = {},
  command = null,
  args = null,
  timeoutMs = null,
  posseRoot = null,
  head = undefined,
} = {}) {
  const root = path.resolve(String(repoRoot || process.cwd()));
  const dir = path.resolve(String(scipDir || config?.scipDir || path.join(root, ".posse", "atlas", "scip")));
  const files = await listScipFiles(dir);
  const stagedOutputs = new Set(files.map((file) => path.resolve(file).toLowerCase()));
  const lookup = resolveScipStagePlans({
    repoRoot: root,
    scipDir: dir,
    command: command ?? config?.scipIndexCommand ?? null,
    args: args ?? config?.scipIndexArgs ?? null,
    timeoutMs: timeoutMs ?? config?.scipIndexTimeoutMs ?? null,
    posseRoot,
    languages: config?.scipLanguages ?? config?.atlas_scip_languages ?? null,
  });
  const policy = normalizeScipRestagePolicy(config?.scipRestagePolicy ?? config?.atlas_scip_restage_policy);
  const maxAgeHours = normalizeMaxAgeHours(config?.scipMaxAgeHours ?? config?.atlas_scip_max_age_hours);
  const normalTimeoutMs = normalizeTimeoutMs(timeoutMs ?? config?.scipIndexTimeoutMs ?? config?.atlas_scip_index_timeout_ms, null);
  const coldTimeoutMs = normalizeColdTimeoutMs(config?.scipColdIndexTimeoutMs ?? config?.atlas_scip_cold_index_timeout_ms, normalTimeoutMs);
  const currentHead = head === undefined ? await resolveCurrentHead(root) : head;
  const rows = [];
  for (const plan of lookup.plans) {
    const exists = stagedOutputs.has(path.resolve(plan.outputPath).toLowerCase());
    const meta = await readStagerMeta(plan.outputPath);
    const fileset = resolvePlanFilesetContext(root, plan, meta, currentHead, policy);
    const freshness = exists
      ? metaIsCurrent(meta, {
        head: currentHead,
        filesetHash: fileset.currentHash,
        previousFilesetHash: fileset.previousHash,
        plan,
        maxAgeHours,
      })
      : { current: false, reason: String(meta?.status || "").toLowerCase() === "failed" ? "previous_failure" : "missing_output" };
    const decision = decideStageAction({
      plan,
      existingOutput: exists,
      meta,
      policy,
      currentHead,
      maxAgeHours,
      filesetHash: fileset.currentHash,
      previousFilesetHash: fileset.previousHash,
    });
    rows.push({
      language: plan.indexerId || "configured",
      source_languages: sourceLanguagesForPlan(plan),
      ...(plan.indexerIdentity ? { indexer_identity: plan.indexerIdentity } : {}),
      label: plan.label,
      output: plan.outputPath,
      exists,
      meta,
      fresh: freshness.current,
      reason: freshness.reason,
      decision,
      meta_status: String(meta?.status || (meta ? "staged" : "") || ""),
      cold: shouldUseColdTimeout({ existingOutput: exists, meta, decision }),
      timeout_ms: shouldUseColdTimeout({ existingOutput: exists, meta, decision })
        ? stageTimeoutMsForRow({ meta }, coldTimeoutMs)
        : plan.timeoutMs,
      currentHead,
      fileset_hash: fileset.currentHash || null,
      fileset_files: fileset.current?.files ?? null,
      fileset_source: fileset.current?.source || null,
      previous_fileset_hash: fileset.previousHash || null,
    });
  }
  return { policy, currentHead, rows };
}

// Repeat-failure backoff. A failed indexer used to be relaunched on EVERY
// warm (reason previous_failure) — a deterministically broken language paid a
// failed subprocess launch per warm forever, and a hanging one paid the full
// cold timeout per warm. The failure meta carries the evidence to do better:
// retry immediately when the inputs changed (fileset or command) or when the
// failure is a first attempt; otherwise back off exponentially per attempt.
const SCIP_FAILURE_BACKOFF_BASE_MS = 5 * 60_000;
const SCIP_FAILURE_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/**
 * @param {Record<string, any> | null} meta
 * @param {{ plan?: ScipStagePlan, currentHead?: string | null, filesetHash?: string | null, nowMs?: number }} input
 * @returns {{ action: "skip", reason: string } | null} skip decision, or null to allow the retry
 */
function failureBackoffDecision(meta, { plan, currentHead = null, filesetHash = null, nowMs = Date.now() } = {}) {
  if (String(meta?.status || "").trim().toLowerCase() !== "failed") return null;
  // Changed inputs are new evidence — retry immediately.
  if (!commandArgsHashMatches(meta?.command_args_hash, plan)) return null;
  const failedFileset = String(meta?.fileset_hash || "");
  const currentFileset = String(filesetHash || "");
  if (failedFileset && currentFileset && failedFileset !== currentFileset) return null;
  if (!failedFileset || !currentFileset) {
    const failedHead = String(meta?.head || "");
    if (failedHead && currentHead && failedHead !== String(currentHead)) return null;
  }
  // First failure retries freely (transient errors, fixed environments); the
  // backoff only throttles a failure that has already been retried unchanged.
  const attempts = Math.floor(Number(meta?.attempt_count) || 1);
  if (attempts < 2) return null;
  const failedAt = Date.parse(String(meta?.failed_at || ""));
  if (!Number.isFinite(failedAt)) return null;
  const backoffMs = Math.min(
    SCIP_FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 2, 30),
    SCIP_FAILURE_BACKOFF_MAX_MS,
  );
  if (nowMs - failedAt >= backoffMs) return null;
  return { action: "skip", reason: "failure_backoff" };
}

/**
 * @param {{
 *   plan?: ScipStagePlan,
 *   existingOutput?: boolean,
 *   meta?: Record<string, any> | null,
 *   policy?: string,
 *   currentHead?: string | null,
 *   filesetHash?: string | null,
 *   previousFilesetHash?: string | null,
 *   maxAgeHours?: number | null,
 *   nowMs?: number,
 * }} input
 * @returns {{ action: "stage" | "skip", reason: string }}
 */
export function decideStageAction({
  plan,
  existingOutput = false,
  meta = null,
  policy = "missing",
  currentHead = null,
  filesetHash = null,
  previousFilesetHash = null,
  maxAgeHours = ATLAS_SCIP_MAX_AGE_HOURS_DEFAULT,
  nowMs = Date.now(),
} = {}) {
  const normalizedPolicy = normalizeScipRestagePolicy(policy);
  if (normalizedPolicy === "never") {
    return { action: "skip", reason: existingOutput ? "policy_never_present" : "policy_never_missing" };
  }
  if (normalizedPolicy === "always") {
    return { action: "stage", reason: existingOutput ? "policy_always" : "missing_output" };
  }
  const backoff = failureBackoffDecision(meta, { plan, currentHead, filesetHash, nowMs });
  if (normalizedPolicy === "missing") {
    if (existingOutput) return { action: "skip", reason: "already_staged" };
    if (backoff) return backoff;
    return { action: "stage", reason: String(meta?.status || "").toLowerCase() === "failed" ? "previous_failure" : "missing_output" };
  }
  if (!existingOutput) {
    if (backoff) return backoff;
    return { action: "stage", reason: String(meta?.status || "").toLowerCase() === "failed" ? "previous_failure" : "missing_output" };
  }
  const freshness = metaIsCurrent(meta, {
    head: currentHead,
    filesetHash,
    previousFilesetHash,
    plan,
    maxAgeHours,
  });
  if (freshness.current) return { action: "skip", reason: "fresh" };
  if (backoff) return backoff;
  return { action: "stage", reason: freshness.reason };
}

/**
 * @param {ScipStagePlan} plan
 * @param {{ cwd: string, policy: string, currentHead: string | null, maxAgeHours: number, onProgress?: ((event: Record<string, any>) => void) | null }} opts
 * @returns {Promise<{ ok: boolean, status?: number | null, signal?: string | null, error?: string, skipped?: boolean, reason?: string }>}
 */
async function stagePlanThroughGate(plan, { cwd, policy, currentHead, maxAgeHours, onProgress = null }) {
  const key = `${path.resolve(cwd).toLowerCase()}::${path.resolve(plan.outputPath).toLowerCase()}`;
  const waitMs = Math.max(30_000, Number(plan.timeoutMs || 0) + 30_000);
  return await SCIP_STAGE_GATE.run(key, async () => {
    const existingOutput = await fileExists(plan.outputPath);
    const meta = await readStagerMeta(plan.outputPath);
    const fileset = resolvePlanFilesetContext(cwd, plan, meta, currentHead, policy);
    const decision = decideStageAction({
      plan,
      existingOutput,
      meta,
      policy,
      currentHead,
      filesetHash: fileset.currentHash,
      previousFilesetHash: fileset.previousHash,
      maxAgeHours,
    });
    const language = plan.indexerId || null;
    const indexer = plan.label || null;
    const sourceLanguages = sourceLanguagesForPlan(plan);
    emit(onProgress, `SCIP restage gate decision for ${plan.indexerId || plan.label}: ${decision.action} (${decision.reason})`, {
      kind: "atlas.scip.restage_decided",
      decision: decision.action,
      reason: decision.reason,
      policy,
      meta_head: meta?.head || null,
      current_head: currentHead || null,
      fileset_hash: fileset.currentHash || null,
      fileset_files: fileset.current?.files ?? null,
      fileset_source: fileset.current?.source || null,
      gated: true,
      language,
      indexer,
      source_languages: sourceLanguages,
    });
    if (decision.action !== "stage") {
      await refreshSkippedStagerMetadata([{ plan, existingOutput, meta, fileset, decision }], currentHead, onProgress);
      return { ok: true, skipped: true, reason: decision.reason, fileset };
    }
    emit(onProgress, `SCIP restage started for ${plan.indexerId || plan.label}`, {
      kind: "atlas.scip.restage_started",
      policy,
      reason: decision.reason,
      language,
      indexer,
      source_languages: sourceLanguages,
      timeoutMs: plan.timeoutMs,
      cold: Boolean(plan.runtimeColdTimeout),
    });
    const stageStartedAt = Date.now();
    // A whole checkout can also lack HEAD (a new repo or exported source).
    const launch = planWithProjectVersion({ replaced: false, plan }, currentHead);
    const run = await runScipIndexerAtomic(launch.plan, { cwd, onProgress });
    const stageDurationMs = Date.now() - stageStartedAt;
    if (!run.ok) {
      const message = run.error || `exit ${run.status ?? "unknown"}`;
      await writeStagerMeta(plan.outputPath, buildFailedStagerMeta(plan, {
        head: currentHead,
        commandArgsHash: computeCommandArgsHash(plan),
        filesetHash: fileset.currentHash,
        reason: decision.reason,
        error: message,
        previousMeta: meta,
        durationMs: stageDurationMs,
        sanitizer: run.sanitizer || null,
      }));
      emit(onProgress, `SCIP restage failed for ${plan.indexerId || plan.label}: ${run.error || `exit ${run.status ?? "unknown"}`}`, {
        kind: "atlas.scip.restage_failed",
        policy,
        reason: decision.reason,
        language,
        indexer,
        source_languages: sourceLanguages,
        timeoutMs: plan.timeoutMs,
        cold: Boolean(plan.runtimeColdTimeout),
      });
      return { ...run, fileset };
    }
    const metaResult = await writeStagerMeta(plan.outputPath, buildStagerMeta(plan, {
      head: currentHead,
      commandArgsHash: computeCommandArgsHash(plan),
      filesetHash: fileset.currentHash,
      durationMs: stageDurationMs,
      sanitizer: run.sanitizer || null,
    }));
    if (!metaResult.ok) {
      emit(onProgress, `SCIP restage metadata write failed for ${path.basename(plan.outputPath)}: ${metaResult.error || "unknown"}`, {
      kind: "atlas.scip.restage_meta_failed",
      language,
      indexer,
      source_languages: sourceLanguages,
    });
    }
    emit(onProgress, `SCIP restage completed for ${plan.indexerId || plan.label}`, {
      kind: "atlas.scip.restage_completed",
      policy,
      reason: decision.reason,
      meta_written: metaResult.ok,
      language,
      indexer,
      source_languages: sourceLanguages,
      timeoutMs: plan.timeoutMs,
      cold: Boolean(plan.runtimeColdTimeout),
      sanitizer: run.sanitizer || null,
    });
    return { ...run, fileset };
  }, { label: `SCIP stage ${plan.indexerId || plan.label}`, waitMs });
}

/**
 * @param {ScipStagePlan} plan
 * @param {{ cwd: string, repoRoot?: string, allowedPaths?: string[] | null, onProgress?: ((event: Record<string, any>) => void) | null }} opts
 * @returns {Promise<ScipIndexerRunResult>}
 */
async function runScipIndexerAtomic(plan, {
  cwd,
  repoRoot = cwd,
  allowedPaths = null,
  onProgress = null,
}) {
  // The TypeScript indexer's project never lives in the indexed tree. Its
  // `--infer-tsconfig` writes tsconfig.json into cwd and never removes it, and
  // cwd is the primary checkout for main/merge/restage stages, so a stage that
  // outlives its owner (a detached indexer after Ctrl-C at wrap-up, a killed
  // closeout job, a terminated conductor thread) left the project dirty. A
  // generated project outside the tree is removed with this stage.
  /** @type {{ plan: ScipStagePlan, dir: string | null }} */
  let generated;
  try {
    generated = await planWithGeneratedTsconfigProject(plan, cwd);
  } catch (err) {
    return { ok: false, error: `could not write a generated TypeScript project for ${plan.indexerId || plan.label}: ${formatAtlasError(err)}` };
  }
  const spawnPlan = generated.plan;
  const tempPath = tempOutputPath(plan.outputPath);
  const rewritten = planWithOutputPath(spawnPlan, tempPath);
  if (!rewritten.replaced) {
    emit(onProgress, `SCIP indexer args do not reference ${plan.outputPath}; running without temp-path swap`, {
      kind: "atlas.scip.restage_warning",
      reason: "output_placeholder_missing",
      language: plan.indexerId || null,
      indexer: plan.label || null,
      source_languages: sourceLanguagesForPlan(plan),
    });
    // The indexer may write straight onto the canonical path here, so the
    // previous sanitized index is set aside for the run and only raw bytes that
    // pass the sanitizer are promoted. Its meta is dropped for the same window:
    // a stage killed mid-run must not leave raw bytes under a "staged" meta.
    const rawPath = tempPath;
    const previousPath = tempOutputPath(plan.outputPath);
    const metaPath = stagerMetaPathForOutput(plan.outputPath);
    let previousMetaText = null;
    let hadPrevious = false;
    let promoted = false;
    try {
      try { previousMetaText = await fs.promises.readFile(metaPath, "utf8"); } catch { /* no meta */ }
      await fs.promises.rm(metaPath, { force: true });
      if (await fileExists(plan.outputPath)) {
        await fs.promises.rename(plan.outputPath, previousPath);
        hadPrevious = true;
      }
      const run = await runScipIndexer(spawnPlan, { cwd, onProgress });
      if (!run.ok) return run;
      if (!(await fileExists(plan.outputPath))) {
        return { ok: false, error: `indexer completed but did not produce ${path.basename(plan.outputPath)}` };
      }
      await fs.promises.rename(plan.outputPath, rawPath);
      const sanitizedPath = tempOutputPath(plan.outputPath);
      const sanitize = await sanitizeScipOutputOrValidationError({
        inputPath: rawPath,
        outputPath: sanitizedPath,
        repoRoot,
        allowedPaths,
        plan,
        run,
        onProgress,
      });
      try {
        if (!sanitize.ok) return { ...run, ok: false, error: sanitize.error, scipDocuments: sanitize.scipDocuments, sanitizer: sanitize.metrics || null };
        await replaceFile(sanitizedPath, plan.outputPath);
        promoted = true;
        return { ...run, scipDocuments: sanitize.scipDocuments, sanitizer: sanitize.metrics };
      } finally {
        try { await fs.promises.rm(sanitizedPath, { force: true }); } catch { /* best effort */ }
      }
    } finally {
      if (!promoted) {
        // Whatever the failed run left at the canonical path is raw output.
        try { await fs.promises.rm(plan.outputPath, { force: true }); } catch { /* best effort */ }
        if (hadPrevious) {
          try {
            await fs.promises.rename(previousPath, plan.outputPath);
            if (previousMetaText !== null) await fs.promises.writeFile(metaPath, previousMetaText, "utf8");
          } catch { /* best effort */ }
        }
      }
      try { await fs.promises.rm(rawPath, { force: true }); } catch { /* best effort */ }
      try { await fs.promises.rm(previousPath, { force: true }); } catch { /* best effort */ }
      await removeGeneratedProjectDir(generated.dir);
    }
  }
  try {
    await fs.promises.rm(tempPath, { force: true });
    const run = await runScipIndexer(rewritten.plan, { cwd, onProgress });
    if (!run.ok) return run;
    if (!(await fileExists(tempPath))) {
      return { ok: false, error: `indexer completed but did not produce ${path.basename(tempPath)}` };
    }
    const sanitizedPath = tempOutputPath(plan.outputPath);
    const sanitize = await sanitizeScipOutputOrValidationError({
      inputPath: tempPath,
      outputPath: sanitizedPath,
      repoRoot,
      allowedPaths,
      plan,
      run,
      onProgress,
    });
    try {
      if (!sanitize.ok) return { ...run, ok: false, error: sanitize.error, scipDocuments: sanitize.scipDocuments, sanitizer: sanitize.metrics || null };
      await replaceFile(sanitizedPath, plan.outputPath);
      return { ...run, scipDocuments: sanitize.scipDocuments, sanitizer: sanitize.metrics };
    } finally {
      try { await fs.promises.rm(sanitizedPath, { force: true }); } catch { /* best effort */ }
    }
  } finally {
    try { await fs.promises.rm(tempPath, { force: true }); } catch { /* best effort */ }
    await removeGeneratedProjectDir(generated.dir);
  }
}

async function sanitizeScipOutputOrValidationError({ inputPath, outputPath, repoRoot, allowedPaths = null, plan, run, onProgress }) {
  const rawValidation = validateScipOutputFile(inputPath, run?.sourceFiles);
  if (!rawValidation.ok) {
    return {
      ok: false,
      error: rawValidation.error,
      scipDocuments: rawValidation.documents,
    };
  }
  let sanitize;
  try {
    sanitize = await sanitizeScipOutputFileNative({ inputPath, outputPath, repoRoot, plan, allowedPaths, onProgress });
  } catch (err) {
    return {
      ok: false,
      error: `SCIP sanitizer failed for ${path.basename(inputPath)}: ${formatAtlasError(err)}`,
      scipDocuments: rawValidation.documents,
    };
  }
  const sanitizedValidation = validateSanitizedScipOutputFile(outputPath);
  if (!sanitizedValidation.ok) {
    return {
      ok: false,
      error: sanitizedValidation.error,
      scipDocuments: sanitizedValidation.documents,
      metrics: sanitize.metrics,
    };
  }
  return {
    ok: true,
    ...sanitize,
    scipDocuments: sanitizedValidation.documents,
  };
}

function normalizeScipRestagePolicy(value) {
  const raw = String(value || "").trim().toLowerCase();
  return VALID_ATLAS_SCIP_RESTAGE_POLICIES.has(raw) ? raw : "missing";
}

function normalizeMaxAgeHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return ATLAS_SCIP_MAX_AGE_HOURS_DEFAULT;
  return Math.floor(n);
}

function normalizeTimeoutMs(value, fallback = null) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return fallback;
}

function normalizeColdTimeoutMs(value, normalTimeoutMs = null) {
  const configured = normalizeTimeoutMs(value, null);
  const normal = normalizeTimeoutMs(normalTimeoutMs, 0) || 0;
  return configured == null
    ? Math.max(DEFAULT_SCIP_COLD_INDEX_TIMEOUT_MS, normal)
    : Math.max(configured, normal);
}

function cleanupGraceMs(config, explicitTimeoutMs = null) {
  const normal = normalizeTimeoutMs(explicitTimeoutMs ?? config?.scipIndexTimeoutMs ?? config?.atlas_scip_index_timeout_ms, 0) || 0;
  const cold = normalizeColdTimeoutMs(config?.scipColdIndexTimeoutMs ?? config?.atlas_scip_cold_index_timeout_ms, normal);
  return Math.max(SCIP_STAGING_ORPHAN_GRACE_MS, normal, cold) + 60_000;
}

// SCIP indexers are whole-project: a restage costs the same full-index run as
// a cold boot, so EVERY stage action gets the cold ("full index") timeout. The
// short normal timeout previously applied to fileset-changed restages killed
// long indexer runs at the default 120s, threw the work away, and left the
// retry to a later warm — exactly the slow-warm-restage failure mode.
function shouldUseColdTimeout(row = {}) {
  return row?.decision?.action === "stage";
}

// Timeout for a stage run: the cold floor, stretched by the language's last
// recorded full-index duration (with headroom) when the meta has one. Evidence
// beats the generic default — a repo whose typescript index takes 9 minutes
// must not be killed at the 600s floor.
const SCIP_DURATION_TIMEOUT_HEADROOM = 2.5;
function stageTimeoutMsForRow(row = {}, coldTimeoutMs = DEFAULT_SCIP_COLD_INDEX_TIMEOUT_MS) {
  const history = Number(stagedMetaForFilesetFallback(row?.meta)?.staged_duration_ms);
  const fromHistory = Number.isFinite(history) && history > 0
    ? Math.ceil(history * SCIP_DURATION_TIMEOUT_HEADROOM)
    : 0;
  return Math.max(coldTimeoutMs, fromHistory);
}

function planWithRuntimeTimeout(plan, timeoutMs) {
  const n = normalizeTimeoutMs(timeoutMs, plan.timeoutMs);
  if (!n || n === plan.timeoutMs) return plan;
  return {
    ...plan,
    timeoutMs: n,
    commandArgsHashTimeoutMs: plan.commandArgsHashTimeoutMs ?? plan.timeoutMs,
    runtimeColdTimeout: n > Number(plan.timeoutMs || 0),
  };
}

function stageOutcomeBase(row = {}) {
  const plan = row.plan || {};
  const fileset = row.fileset?.current || row.fileset || null;
  return {
    language: plan.indexerId || "configured",
    source_languages: sourceLanguagesForPlan(plan),
    indexer: plan.label || null,
    outputPath: plan.outputPath || null,
    exists: !!row.existingOutput,
    meta_status: String(row?.meta?.status || (row?.meta ? "staged" : "") || ""),
    action: row?.decision?.action || null,
    reason: row?.decision?.reason || null,
    timeoutMs: Number(plan.timeoutMs || 0) || null,
    cold: Boolean(plan.runtimeColdTimeout || row.cold),
    fileset_hash: fileset?.hash || null,
    fileset_files: fileset?.files ?? null,
    fileset_source: fileset?.source || null,
  };
}

function sourceLanguagesForPlan(plan = {}) {
  return uniqueNonEmptyStrings(Array.isArray(plan.sourceLanguages) ? plan.sourceLanguages : []);
}

function uniqueNonEmptyStrings(values) {
  const out = [];
  const seen = new Set();
  for (const raw of values || []) {
    const value = String(raw || "").trim().toLowerCase();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function stageOutcomeForDecision(row) {
  return {
    ...stageOutcomeBase(row),
    ok: true,
    skipped: true,
    staged: false,
  };
}

function stageOutcomeForRun(row, run = {}) {
  const message = run.error || (run.ok ? null : `exit ${run.status ?? "unknown"}`);
  const baseRow = run.fileset ? { ...row, fileset: run.fileset } : row;
  return {
    ...stageOutcomeBase(baseRow),
    ok: run.ok === true,
    skipped: run.skipped === true,
    staged: run.ok === true && run.skipped !== true,
    error: message || undefined,
    status: run.status ?? null,
    signal: run.signal ?? null,
    sanitizer: run.sanitizer || undefined,
  };
}

async function cleanupOrphanStagingFiles(dir, {
  graceMs = SCIP_STAGING_ORPHAN_GRACE_MS,
  onProgress = null,
} = {}) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const cutoff = Date.now() - Math.max(60_000, Number(graceMs) || SCIP_STAGING_ORPHAN_GRACE_MS);
  let removed = 0;
  // Owner stamps go last so each PHP reservation is judged by its stamp.
  const ordered = [...entries].sort((a, b) => Number(isPhpOwnerStamp(a.name)) - Number(isPhpOwnerStamp(b.name)));
  const sweepPhpProjects = isAtlasScipDir(dir);
  for (const entry of ordered) {
    if (entry.isDirectory()) {
      if (sweepPhpProjects && await removeAbandonedPhpProjectDir(dir, entry.name)) removed++;
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SCIP_STAGING_TEMP_NAME_RE.test(entry.name)) continue;
    const filePath = path.join(dir, entry.name);
    let st;
    try { st = await fs.promises.stat(filePath); } catch { continue; }
    if (!st.isFile()) continue;
    const wrapperAlive = await phpReservationWrapperAlive(dir, entry.name);
    if (wrapperAlive === true) continue;
    const ownerPid = stagingOwnerPid(entry.name);
    const ownerAlive = ownerPid > 0 && processIsAlive(ownerPid);
    if (wrapperAlive === null && st.mtimeMs > cutoff && ownerAlive) continue;
    try {
      await fs.promises.rm(filePath, { force: true });
      removed++;
    } catch {
      // Best effort; stale temp files should not block fresh staging.
    }
  }
  if (removed > 0) {
    emit(onProgress, `removed ${removed} stale SCIP staging temp file${removed === 1 ? "" : "s"}`, {
      kind: "atlas.scip.orphan_staging_removed",
      removed,
    });
  }
  return removed;
}

// `.<output>.<stager pid>.<ms>.<rand>.staging`, plus the scip-php wrapper's
// reservation for it (`.php-tmp`) and that reservation's owner stamp
// (`.php-tmp.posse-owner`). A timeout kills the wrapper's process group before
// its own cleanup runs, so both strand beside the staging file.
const SCIP_STAGING_TEMP_NAME_RE = /^\..+\.scip\.(\d+)\.\d+\.[a-z0-9]+\.staging(?:\.php-tmp(?:\.posse-owner)?)?$/iu;

// scip-php copies a project without composer.json into
// `php-project-<wrapper pid>-<ms>-<rand>/` beside its output and removes the
// copy when the wrapper finishes; a killed wrapper leaves the whole copy.
const PHP_FALLBACK_PROJECT_DIR_RE = /^php-project-(\d+)-\d+-[a-z0-9]+$/u;

/**
 * True for the canonical `<root>/.posse/atlas/scip` staging directory, the
 * only place a recursive sweep may delete.
 *
 * @param {string} dir
 */
function isAtlasScipDir(dir) {
  const parts = path.resolve(dir).split(path.sep);
  return parts.slice(-3).join("/") === ".posse/atlas/scip";
}

/**
 * Remove a scip-php fallback project copy whose wrapper has exited. Only a
 * real directory (readdir Dirents never report a symlink as one) with the
 * wrapper's name shape is considered; a live wrapper keeps its copy.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {Promise<boolean>}
 */
async function removeAbandonedPhpProjectDir(dir, name) {
  const match = String(name || "").match(PHP_FALLBACK_PROJECT_DIR_RE);
  if (!match || processIsAlive(Number(match[1]))) return false;
  try {
    await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
    return true;
  } catch {
    return false; // best effort, like the staging-file sweep
  }
}

function isPhpOwnerStamp(name) {
  return /\.staging\.php-tmp\.posse-owner$/iu.test(String(name || ""));
}

/**
 * The scip-php wrapper holds its reservation for the whole PHP run and stamps
 * its own pid beside it. A live stamped wrapper keeps the pair whatever its
 * age; a dead one releases it at once, as the wrapper's own reclaim does.
 * Returns null for other names or when no stamp is readable yet.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {Promise<boolean | null>}
 */
async function phpReservationWrapperAlive(dir, name) {
  const match = String(name || "").match(/^(.+\.staging\.php-tmp)(?:\.posse-owner)?$/iu);
  if (!match) return null;
  let pid;
  try {
    pid = Number((await fs.promises.readFile(path.join(dir, `${match[1]}.posse-owner`), "utf8")).trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return processIsAlive(pid);
}

function stagingOwnerPid(name) {
  const match = String(name || "").match(SCIP_STAGING_TEMP_NAME_RE);
  const pid = match ? Number.parseInt(match[1], 10) : NaN;
  return Number.isFinite(pid) && pid > 0 ? pid : 0;
}

function processIsAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

async function resolveCurrentHead(root) {
  try {
    return await getCurrentGitHeadAsync(root);
  } catch {
    return null;
  }
}

async function fileExists(filePath) {
  try {
    const st = await fs.promises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

function tempOutputPath(outputPath) {
  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  return path.join(dir, `.${base}.${suffix}.staging`);
}

// The project scip-typescript indexes when the root has no tsconfig.json of
// its own. allowJs makes it index .js/.jsx (bare --infer-tsconfig skips them),
// but WITHOUT excludes TypeScript pulls in all of node_modules + build output —
// producing a 20MB+ .scip that jams ingest. exclude keeps it to repo source.
// Older Posse wrote this shape into the indexed root itself; the startup
// dirty-tree guard (isGeneratedInferTsconfigContent in
// git/functions/workflow-startup-guard.js) still sweeps such an orphan, so keep
// that recognizer accepting this shape.
const GENERATED_INFER_TSCONFIG = {
  compilerOptions: { allowJs: true },
  exclude: ["node_modules", "dist", "build", "out", "vendor", ".posse", "**/*.min.js"],
};

const SCIP_TYPESCRIPT_VALUE_FLAGS = new Set(["--output", "--max-file-byte-size"]);

// True when `--infer-tsconfig` would infer the project of the indexer's cwd:
// no positional project, workspace discovery or --cwd redirects it elsewhere.
function infersCwdProject(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (index === 0 && arg === "index") continue;
    if (SCIP_TYPESCRIPT_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (/^--(?:cwd|pnpm-workspaces|yarn-workspaces|yarn-berry-workspaces)(?:=|$)/u.test(arg)) return false;
    if (!arg.startsWith("--")) return false;
  }
  return true;
}

/**
 * When the TypeScript indexer would infer a project for a root without a
 * tsconfig.json, write that project to a private temporary directory and name
 * it in place of `--infer-tsconfig`. Its include/exclude address the root
 * absolutely and the indexer still runs in `cwd`, so document paths stay
 * root-relative. A root with its own tsconfig.json and the portable adapter
 * (which builds its own isolated project) keep their arguments.
 *
 * @param {ScipStagePlan} plan
 * @param {string} cwd
 * @returns {Promise<{ plan: ScipStagePlan, dir: string | null }>}
 */
async function planWithGeneratedTsconfigProject(plan, cwd) {
  if ((plan.indexerId || "") !== "typescript") return { plan, dir: null };
  const args = Array.isArray(plan.args) ? plan.args.map((arg) => String(arg)) : [];
  if (!args.includes("--infer-tsconfig") || !infersCwdProject(args)) return { plan, dir: null };
  if (path.basename(String(plan.command || "")).startsWith("scip-typescript-portable")) return { plan, dir: null };
  const root = path.resolve(cwd);
  if (await fileExists(path.join(root, "tsconfig.json"))) return { plan, dir: null };
  const pattern = (/** @type {string} */ relative) => path.join(root, relative).split(path.sep).join("/");
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "posse-scip-tsconfig-"));
  const projectPath = path.join(dir, "tsconfig.json");
  try {
    await fs.promises.writeFile(projectPath, JSON.stringify({
      compilerOptions: GENERATED_INFER_TSCONFIG.compilerOptions,
      include: [pattern("**/*")],
      exclude: GENERATED_INFER_TSCONFIG.exclude.map(pattern),
    }), "utf8");
  } catch (err) {
    await removeGeneratedProjectDir(dir);
    throw err;
  }
  return {
    plan: { ...plan, args: [...args.filter((arg) => arg !== "--infer-tsconfig"), projectPath] },
    dir,
  };
}

/** @param {string | null} dir */
async function removeGeneratedProjectDir(dir) {
  if (!dir) return;
  try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function planWithOutputPath(plan, outputPath) {
  const original = String(plan.outputPath || "");
  let replaced = false;
  const args = (Array.isArray(plan.args) ? plan.args : []).map((arg) => {
    const text = String(arg);
    if (original && text.includes(original)) {
      replaced = true;
      return text.replaceAll(original, outputPath);
    }
    return text;
  });
  return {
    replaced,
    plan: {
      ...plan,
      args,
      outputPath,
    },
  };
}

// scip-python resolves `--project-version` from the current git revision when
// the flag is absent. A batch project view is a bare copy with no `.git`, so
// that lookup yields `undefined`, `normalizeNameOrVersion` throws, and the
// indexer still exits 0 after writing a zero-document .scip. Pin the version to
// the repository HEAD the batch was cut from so isolated views produce the same
// symbol identities as a whole-repo stage.
function planWithProjectVersion({ replaced, plan }, projectVersion) {
  if (plan.indexerId !== "python") return { replaced, plan };
  const args = Array.isArray(plan.args) ? plan.args.map((arg) => String(arg)) : [];
  if (args.some((arg) => arg === "--project-version" || arg.startsWith("--project-version="))) {
    return { replaced, plan };
  }
  const version = String(projectVersion || "").trim() || SCIP_UNKNOWN_PROJECT_VERSION;
  return { replaced, plan: { ...plan, args: [...args, "--project-version", version] } };
}

async function replaceFile(from, to) {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.promises.rename(from, to);
    return;
  } catch (err) {
    if (!(await fileExists(to))) throw err;
  }
  const backup = `${to}.bak-${process.pid}-${Date.now()}`;
  await fs.promises.rename(to, backup);
  try {
    await fs.promises.rename(from, to);
    try { await fs.promises.rm(backup, { force: true }); } catch { /* best effort */ }
  } catch (err) {
    try { await fs.promises.rename(backup, to); } catch { /* best effort */ }
    throw err;
  }
}

/**
 * @param {ScipStagePlan} plan
 * @param {{ cwd: string, onProgress?: ((event: Record<string, any>) => void) | null }} opts
 * @returns {Promise<ScipIndexerRunResult>}
 */
function runScipIndexer(plan, { cwd, onProgress = null }) {
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = "";
    const startedAt = Date.now();
    let timer = null;
    let killTimer = null;
    // The timeout result, held until the timed-out indexer has exited.
    let timedOut = null;
    let heartbeat = null;
    let outputPoll = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (heartbeat) clearInterval(heartbeat);
      if (outputPoll) clearInterval(outputPoll);
      resolve(result);
    };
    let child;
    try {
      const spawnSpec = spawnSpecForPlan(plan);
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env: scipIndexerEnv(process.env, plan.pythonRuntime),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (err) {
      finish({ ok: false, error: formatAtlasError(err) });
      return;
    }
    const language = plan.indexerId || null;
    const indexer = plan.label || null;
    const sourceLanguages = sourceLanguagesForPlan(plan);
    // Synthetic-progress fallback: walk the repo up-front to get the total
    // source-file count, then derive progress either from filename-per-line
    // stdout (scip-php/scip-go/scip-ruby) or from completed Document records in
    // the growing .scip output (quiet non-TTY scip-typescript).
    const extensions = Array.isArray(plan.sourceExtensions) ? plan.sourceExtensions : [];
    const fileCount = extensions.length > 0 ? countSourceFilesByExtensions(cwd, extensions) : { total: 0, capped: false };
    const syntheticTotal = fileCount.total;
    /** @type {Set<string>} */
    const seenPaths = new Set();
    const pathRe = extensions.length > 0
      ? new RegExp(`\\S+(?:${extensions.map((ext) => String(ext).replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")).join("|")})\\b`, "i")
      : null;
    const progressCtx = { seenPaths, syntheticTotal, pathRe, last: { current: -1, percent: -1 } };
    const emitIndexerProgress = (stream, text, progress = null, extra = {}) => {
      emit(onProgress, `SCIP indexer ${stream}: ${text}`, {
        elapsedMs: Date.now() - startedAt,
        language,
        indexer,
        source_languages: sourceLanguages,
        stage: "scip.indexing",
        ...(progress || {}),
        ...extra,
      });
    };
    const emitOutputFileProgress = ({ force = false } = {}) => {
      const current = countScipDocumentsInFile(plan.outputPath);
      if (!Number.isFinite(current) || current <= 0 || syntheticTotal <= 0) return;
      const boundedCurrent = Math.min(current, syntheticTotal);
      const progress = {
        current: boundedCurrent,
        total: syntheticTotal,
        percent: Math.max(0, Math.min(100, (boundedCurrent / syntheticTotal) * 100)),
        synthetic: true,
        progress_source: "scip-output",
      };
      const c = Number(progress.current);
      const p = Number(progress.percent);
      const advanced = force || c > progressCtx.last.current || p > progressCtx.last.percent;
      if (!advanced) return;
      progressCtx.last.current = c;
      progressCtx.last.percent = p;
      emitIndexerProgress("generation", `${boundedCurrent}/${syntheticTotal} documents`, progress);
    };
    const handleLine = (stream, chunk) => {
      const text = String(chunk || "");
      if (stream === "stderr") stderrTail = tail(`${stderrTail}${text}`, 2000);
      for (const ev of extractScipIndexerProgressEvents(text, progressCtx)) {
        emitIndexerProgress(stream, ev.text, ev.progress);
      }
    };
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (stdout) stdout.on("data", (chunk) => handleLine("stdout", chunk));
    if (stderr) stderr.on("data", (chunk) => handleLine("stderr", chunk));
    child.on("error", (err) => {
      if (timedOut) return; // a timed-out run settles when the indexer exits
      finish({ ok: false, error: formatAtlasError(err) });
    });
    child.on("exit", (status, signal) => {
      if (timedOut) {
        finish(timedOut);
        return;
      }
      if (outputPoll) emitOutputFileProgress({ force: true });
      finish({
        ok: status === 0,
        status,
        signal,
        sourceFiles: syntheticTotal,
        error: status === 0 ? undefined : (stderrTail.trim() || `exit ${status ?? "unknown"}`),
      });
    });
    heartbeat = setInterval(() => {
      emit(onProgress, `SCIP indexer running (${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`, {
        kind: "heartbeat",
        detail: `staging SCIP index via ${plan.label}`,
        elapsedMs: Date.now() - startedAt,
        language,
        indexer,
        source_languages: sourceLanguages,
        stage: "scip.indexing",
      });
    }, 1000);
    heartbeat.unref?.();
    if (syntheticTotal > 0 && plan.outputPath) {
      outputPoll = setInterval(() => emitOutputFileProgress(), 500);
      outputPoll.unref?.();
    }
    timer = setTimeout(() => {
      timedOut = { ok: false, error: `timed out after ${plan.timeoutMs}ms`, sourceFiles: syntheticTotal };
      killProcessTree(child);
      // SIGTERM is advisory for a wedged indexer. Escalate to SIGKILL after a
      // short grace so ignored terminations don't accumulate live orphans
      // holding piped stdio handles in the parent process. The run settles
      // only once the indexer has exited: the caller then restores the
      // previous index onto the path the indexer writes (the no-swap branch),
      // so settling at SIGTERM let a late write land on the canonical path. A
      // child that still reports no exit one grace after SIGKILL is given up.
      killTimer = setTimeout(() => {
        if (child.exitCode == null) killProcessTree(child, { force: true });
        killTimer = setTimeout(() => finish(timedOut), SCIP_INDEXER_KILL_GRACE_MS);
        killTimer.unref?.();
      }, SCIP_INDEXER_KILL_GRACE_MS);
      killTimer.unref?.();
    }, plan.timeoutMs);
    timer.unref?.();
  });
}

const SCIP_INDEXER_KILL_GRACE_MS = 5000;

function killProcessTree(child, { force = false } = {}) {
  if (!child?.pid) return false;
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (process.platform === "win32") {
    try {
      const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (killed.status === 0) return true;
    } catch {
      // Fall back to killing the direct child below.
    }
  } else {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // Fall back to killing the direct child below.
    }
  }
  try { return child.kill(signal); } catch { return false; }
}

/**
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{binDir: string, runtimeDir: string} | null} [pythonRuntime]
 * @returns {NodeJS.ProcessEnv}
 */
function scipIndexerEnv(baseEnv = process.env, pythonRuntime = null) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (!key || value == null) continue;
    if (SCIP_INDEXER_SENSITIVE_ENV_KEY_RE.test(String(key))) continue;
    const upper = String(key).toUpperCase();
    const allowed = SCIP_INDEXER_ENV_EXACT.has(upper)
      || SCIP_INDEXER_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
    if (!allowed) continue;
    env[key] = String(value);
  }
  if (pythonRuntime) applyPythonVenvEnv(env, pythonRuntime);
  return env;
}

function spawnSpecForPlan(plan) {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(String(plan.command || ""))) {
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/c", plan.command, ...plan.args],
    };
  }
  return { command: plan.command, args: plan.args };
}

function countScipDocumentsInFile(filePath) {
  const file = String(filePath || "");
  if (!file) return NaN;
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return NaN;
  }
  if (bytes.length === 0) return 0;
  try {
    const reader = createProtoReader(bytes);
    let documents = 0;
    while (!reader.done()) {
      const { fieldNumber, wireType } = reader.readTag();
      if (fieldNumber === 2 && wireType === 2) documents++;
      reader.skipField(wireType);
    }
    return documents;
  } catch {
    // The indexer may be mid-write; the next poll will see a complete frame.
    return NaN;
  }
}

function validateScipOutputFile(filePath, sourceFiles) {
  const totalSources = Number(sourceFiles);
  const documents = countScipDocumentsInFile(filePath);
  if (!Number.isFinite(totalSources) || totalSources <= 0) {
    return { ok: true, documents: Number.isFinite(documents) ? documents : null };
  }
  if (!Number.isFinite(documents)) {
    return {
      ok: false,
      documents: null,
      error: `indexer produced corrupt .scip output for ${Math.round(totalSources)} source file${Math.round(totalSources) === 1 ? "" : "s"}`,
    };
  }
  if (documents <= 0) {
    return {
      ok: false,
      documents,
      error: `indexer produced empty .scip output for ${Math.round(totalSources)} source file${Math.round(totalSources) === 1 ? "" : "s"}`,
    };
  }
  return { ok: true, documents };
}

function validateSanitizedScipOutputFile(filePath) {
  const documents = countScipDocumentsInFile(filePath);
  if (!Number.isFinite(documents)) {
    return {
      ok: false,
      documents: null,
      error: `SCIP sanitizer produced corrupt .scip output for ${path.basename(filePath)}`,
    };
  }
  return { ok: true, documents };
}

function emit(onProgress, text, extra = {}) {
  if (typeof onProgress !== "function") return;
  try {
    onProgress({
      kind: extra.kind || "line",
      stream: "system",
      stage: "scip",
      text,
      ...extra,
    });
  } catch {
    // Progress is observational.
  }
}

// SCIP indexer stdout often carries `N / M` (scip-python) or `N of M`
// (scip-typescript), e.g. "12 / 238" or "Indexing 12 of 238 files". Parse
// these into structured progress so the display can render a real % bar.
const SCIP_PROGRESS_RATIO = /(?:^|[^\d])(\d{1,7})\s*(?:\/|of)\s*(\d{1,7})(?:$|[^\d])/iu;
function parseScipIndexerProgress(text) {
  const match = String(text || "").match(SCIP_PROGRESS_RATIO);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return null;
  return {
    current,
    total,
    percent: Math.max(0, Math.min(100, (current / total) * 100)),
    progress_source: "indexer-ratio",
  };
}

/**
 * Break a chunk of indexer output into progress events. Splits on BOTH `\r`
 * and `\n`: `progress`-bar indexers (notably scip-typescript) redraw their
 * "N / M" bar with carriage returns only, so a `\n`-only split collapses every
 * update into one blob and the generate bar jumps straight from 0 to 100.
 * Explicit ratios (parseScipIndexerProgress) and the synthetic per-file counter
 * both feed off the split lines.
 *
 * Progress-bearing lines are gated to forward motion only — the bar redraws
 * many times a second, so a progress event is emitted only when current/percent
 * actually advances. This keeps the event log from flooding (the panel render
 * is throttled regardless) while still surfacing every real step. Non-progress
 * lines (diagnostics) always pass through.
 *
 * @param {string} text
 * @param {{ seenPaths: Set<string>, syntheticTotal: number, pathRe: RegExp | null, last: { current: number, percent: number } }} ctx
 * @returns {Array<{ text: string, progress: Record<string, any> | null }>}
 */
export function extractScipIndexerProgressEvents(text, ctx) {
  const { seenPaths, syntheticTotal, pathRe, last } = ctx;
  const out = [];
  for (const line of String(text || "").split(/\r\n|[\r\n]/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let progress = parseScipIndexerProgress(trimmed);
    // No explicit ratio — count this line as a filename against the up-front
    // total. Each unique path bumps `current`; percent is the running fraction.
    if (!progress && syntheticTotal > 0 && pathRe) {
      const match = trimmed.match(pathRe);
      if (match && !seenPaths.has(match[0])) {
        seenPaths.add(match[0]);
        const current = Math.min(seenPaths.size, syntheticTotal);
        progress = {
          current,
          total: syntheticTotal,
          percent: Math.max(0, Math.min(100, (current / syntheticTotal) * 100)),
          synthetic: true,
          progress_source: "stdout-path",
        };
      }
    }
    if (progress) {
      const c = Number.isFinite(progress.current) ? Number(progress.current) : null;
      const p = Number.isFinite(progress.percent) ? Number(progress.percent) : null;
      const advanced = (c != null && c > last.current) || (c == null && p != null && p > last.percent);
      if (!advanced) continue;
      if (c != null) last.current = c;
      if (p != null) last.percent = p;
    }
    out.push({ text: trimmed, progress: progress || null });
  }
  return out;
}


function tail(value, max) {
  const text = String(value || "");
  return text.length > max ? text.slice(text.length - max) : text;
}
