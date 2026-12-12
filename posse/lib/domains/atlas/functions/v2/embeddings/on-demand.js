// @ts-check
//
// Best-effort on-demand embedding fill for WI views. Main warms keep their
// vector index current; WI views default to lazy indexing so ordinary warm jobs
// stay cheap and semantic search pays only for missing symbols.

import { ingestView } from "./ingest.js";
import { embeddingKeysForSymbol } from "./documentation-channel.js";
import { hasLanguageSemantics } from "../resolver/adapters/registry.js";
import {
  errorForTelemetry,
  recordEmbeddingForensics,
  summarizeSymbols,
} from "./forensics.js";
import { iterateViewSymbolPages } from "../view-symbol-pages.js";
import { embeddingStoreGatePath, runIfEmbeddingStoreFree } from "./store-gate.js";
import { ATLAS_EMBEDDING_STORE_BUSY_REASON } from "../../../../../catalog/atlas.js";

/** @typedef {import("../contracts/api.js").View} View */
/** @typedef {import("../contracts/api.js").ViewSymbol} ViewSymbol */
/** @typedef {import("../contracts/embeddings.js").EmbeddingEncoder} EmbeddingEncoder */
/** @typedef {import("../contracts/embeddings.js").EmbeddingIndex} EmbeddingIndex */

/** @type {Map<string, Promise<{ skipped: boolean, reason?: string, missing?: number, encoded?: number | null, incomplete?: boolean }>>} */
const IN_FLIGHT_BY_VIEW = new Map();

/**
 * @param {{
 *   view: View,
 *   index: EmbeddingIndex,
 *   encoder: EmbeddingEncoder,
 *   repoRoot?: string,
 *   limit?: number | null,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ skipped: boolean, reason?: string, missing?: number, encoded?: number | null, incomplete?: boolean }>}
 */
export async function ensureEmbeddingsForView({
  view,
  index,
  encoder,
  repoRoot,
  limit = 5000,
  timeoutMs = 30000,
}) {
  if (!view || !index || !encoder) {
    return { skipped: true, reason: "unavailable" };
  }
  if (encoder.dim !== index.dim) {
    return { skipped: true, reason: "dim_mismatch" };
  }

  const symbolsLimit = limit === null ? null : positiveSafeInteger(limit) ?? 5000;
  // The scan limit is part of the identity: a full reconcile joining a
  // lazy 5k run would inherit a result that scanned a fraction of its scope
  // and clear the inflight breadcrumb as if parity had been checked.
  const guardKey = `${inFlightKey({ view, index, encoder })}\0limit:${symbolsLimit ?? "all"}`;
  const existing = IN_FLIGHT_BY_VIEW.get(guardKey);
  if (existing) {
    recordEmbeddingForensics("on_demand.join_existing", {
      guard_key_hash: hashString(guardKey),
      symbols_limit: symbolsLimit ?? "all",
    });
    return existing;
  }
  recordEmbeddingForensics("on_demand.start", {
    guard_key_hash: hashString(guardKey),
    symbols_limit: symbolsLimit ?? "all",
    encoder: encoderTelemetry(encoder),
    index: indexTelemetry(index),
  });

  const encode = () => encodeViewSymbols({
    view,
    index,
    encoder,
    repoRoot,
    limit: symbolsLimit,
    timeoutMs,
  });
  // A search-time fill never waits for another pass's embedding store (the
  // boot tail or a background warm): it skips the fill and searches the
  // vectors already indexed.
  const storeRoot = /** @type {any} */ (index).embeddingsRoot || (repoRoot ? embeddingStoreGatePath(repoRoot) : null);
  const run = (storeRoot
    ? runIfEmbeddingStoreFree(storeRoot, ({ storeHeld }) => {
      if (storeHeld) return encode();
      recordEmbeddingForensics("on_demand.store_busy", {
        guard_key_hash: hashString(guardKey),
        symbols_limit: symbolsLimit ?? "all",
      });
      return { skipped: true, reason: ATLAS_EMBEDDING_STORE_BUSY_REASON };
    }, { label: "atlas.on_demand_fill" })
    : encode()
  ).finally(() => {
    if (IN_FLIGHT_BY_VIEW.get(guardKey) === run) IN_FLIGHT_BY_VIEW.delete(guardKey);
  });
  IN_FLIGHT_BY_VIEW.set(guardKey, run);
  return run;
}

/**
 * Deliberate reconciliation pass: close any embedding gap for a view and clear
 * the durable in-flight breadcrumb. Unlike ensureEmbeddingsForView (lazy, small
 * default limit, for WI search), this is the recovery entry point — run it on
 * boot or after a warm reported `incomplete`, or whenever a crash may have left
 * keys.db short. It reuses the same missing-symbols fill, but:
 *   - reads the breadcrumb first, so an interrupted encode is a KNOWN signal
 *     (not inferred), surfaced in the result + forensics;
 *   - defaults to the complete paginated view (not the 5k on-demand cap);
 *   - clears the breadcrumb once the gap is filled.
 * The ANN (index.usearch) rebuilds from keys.db on load, so this only needs to
 * make keys.db whole — a subsequent rebuild is then complete, not silently gappy.
 *
 * @param {{
 *   view: View, index: EmbeddingIndex, encoder: EmbeddingEncoder,
 *   repoRoot?: string, limit?: number | null, timeoutMs?: number,
 * }} args
 * @returns {Promise<{ skipped: boolean, reason?: string, missing?: number, encoded?: number | null, incomplete?: boolean, hadInterruptedBatch: boolean, interruptedKeys: number }>}
 */
export async function reconcileEmbeddings({ view, index, encoder, repoRoot, limit = null, timeoutMs = 120_000 }) {
  // Awaited because the production (child-process) index returns promises;
  // the in-process index returns plain values and awaits through unchanged.
  const inflight = typeof index?.readInflight === "function" ? await index.readInflight() : null;
  const hadInterruptedBatch = !!inflight;
  const interruptedKeys = Array.isArray(inflight?.keys) ? inflight.keys.length : 0;
  if (hadInterruptedBatch) {
    recordEmbeddingForensics("reconcile.interrupted_batch", {
      started_at: inflight?.started_at ?? null,
      branch: inflight?.branch ?? null,
      batch: inflight?.batch ?? null,
      interrupted_keys: interruptedKeys,
      encoder: encoderTelemetry(encoder),
      index: indexTelemetry(index),
    });
  }
  const res = await ensureEmbeddingsForView({ view, index, encoder, repoRoot, limit, timeoutMs });
  // The gap (if any) is filled; the interrupted batch's keys were re-checked by
  // missingSymbols and re-encoded if absent. Safe to drop the breadcrumb — but
  // only if we didn't bail out incomplete (else keep it as a recovery signal).
  if (!res.incomplete && typeof index?.clearEncoding === "function") {
    await index.clearEncoding();
  }
  return { ...res, hadInterruptedBatch, interruptedKeys };
}

/**
 * One budget-sliced resume step toward embedding parity for a view. Unlike
 * reconcileEmbeddings (which encodes the whole gap in one pass), this encodes
 * at most `maxEncode` of the missing symbols and reports how many remain, so a
 * scheduler-driven warm job can close a large gap across several bounded jobs.
 * Resume state is the index itself: keys.db is authoritative for what's done —
 * each slice recomputes the missing set from it, so slices survive crashes,
 * restarts, and interleaved warms without coordination.
 *
 * @param {{
 *   view: View, index: EmbeddingIndex, encoder: EmbeddingEncoder,
 *   repoRoot?: string, maxEncode?: number, limit?: number | null, timeoutMs?: number,
 * }} args
 * @returns {Promise<{
 *   skipped: boolean, reason?: string, candidates: number, missing: number,
 *   encoded: number, remaining: number, complete: boolean,
 *   hadInterruptedBatch: boolean, interruptedKeys: number,
 * }>}
 */
export async function resumeEmbeddingsSlice({
  view,
  index,
  encoder,
  repoRoot,
  maxEncode = 4000,
  limit = null,
  timeoutMs = 120_000,
}) {
  const empty = { candidates: 0, missing: 0, encoded: 0, remaining: 0, complete: false, hadInterruptedBatch: false, interruptedKeys: 0 };
  if (!view || !index || !encoder) {
    return { ...empty, skipped: true, reason: "unavailable" };
  }
  if (encoder.dim !== index.dim) {
    return { ...empty, skipped: true, reason: "dim_mismatch" };
  }
  const inflight = typeof index?.readInflight === "function" ? await index.readInflight() : null;
  const hadInterruptedBatch = !!inflight;
  const interruptedKeys = Array.isArray(inflight?.keys) ? inflight.keys.length : 0;

  const sliceBudget = positiveSafeInteger(maxEncode) ?? 4000;
  const scan = await scanMissingSymbols({
    view,
    index,
    limit: positiveSafeInteger(limit),
    maxCollect: sliceBudget,
  });
  if (scan.missing === 0) {
    if (typeof index?.clearEncoding === "function") await index.clearEncoding();
    recordEmbeddingForensics("resume_slice.parity", {
      candidates: scan.candidates,
      had_interrupted_batch: hadInterruptedBatch,
      encoder: encoderTelemetry(encoder),
      index: indexTelemetry(index),
    });
    return {
      skipped: true,
      reason: "fully_indexed",
      candidates: scan.candidates,
      missing: 0,
      encoded: 0,
      remaining: 0,
      complete: true,
      hadInterruptedBatch,
      interruptedKeys,
    };
  }
  const slice = scan.collected;
  recordEmbeddingForensics("resume_slice.start", {
    candidates: scan.candidates,
    missing_count: scan.missing,
    slice: slice.length,
    had_interrupted_batch: hadInterruptedBatch,
    interrupted_keys: interruptedKeys,
    encoder: encoderTelemetry(encoder),
    index: indexTelemetry(index),
  });
  const res = await encodeMissingSymbols({ view, index, encoder, repoRoot, missing: slice, timeoutMs });
  const encoded = Number(res.encoded) || 0;
  // A clean slice retires everything it attempted (skipped-as-ineligible
  // symbols are permanently ineligible, not remaining work); an interrupted
  // slice only retires what actually landed.
  const remaining = res.incomplete
    ? Math.max(0, scan.missing - encoded)
    : scan.missing - slice.length;
  const complete = !res.incomplete && remaining === 0;
  if (complete && typeof index?.clearEncoding === "function") {
    await index.clearEncoding();
  }
  recordEmbeddingForensics("resume_slice.done", {
    encoded,
    remaining,
    complete,
    incomplete: !!res.incomplete,
    reason: res.reason ?? null,
  });
  return {
    skipped: false,
    reason: res.reason,
    candidates: scan.candidates,
    missing: scan.missing,
    encoded,
    remaining,
    complete,
    hadInterruptedBatch,
    interruptedKeys,
  };
}

/**
 * @param {{
 *   view: View,
 *   index: EmbeddingIndex,
 *   encoder: EmbeddingEncoder,
 *   repoRoot?: string,
 *   limit?: number | null,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ skipped: boolean, reason?: string, missing?: number, encoded?: number | null, incomplete?: boolean }>}
 */
async function encodeViewSymbols({ view, index, encoder, repoRoot, limit, timeoutMs }) {
  const controller = new AbortController();
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(1, Math.floor(Number(timeoutMs)))
    : 30000;
  const timer = setTimeout(() => controller.abort(new Error("on_demand_timeout")), timeout);
  try {
    const report = await ingestView({
      view,
      index,
      encoder,
      repoRoot,
      signal: controller.signal,
      ...(positiveSafeInteger(limit) != null ? { limit: positiveSafeInteger(limit) } : {}),
    });
    const missing = Math.max(0, report.candidates - report.alreadyIndexed);
    if (missing === 0) {
      recordEmbeddingForensics("on_demand.fully_indexed", {
        symbol_count: report.candidates,
        encoder: encoderTelemetry(encoder),
        index: indexTelemetry(index),
      });
      return { skipped: true, reason: "fully_indexed", missing: 0 };
    }
    recordEmbeddingForensics("on_demand.missing", {
      symbol_count: report.candidates,
      missing_count: missing,
      encoder: encoderTelemetry(encoder),
      index: indexTelemetry(index),
    });
    return { skipped: false, missing, encoded: report.indexedSymbols };
  } catch (err) {
    const aborted = controller.signal.aborted;
    const reason = aborted
      ? "on_demand_timeout"
      : String(err?.code || err?.message || err || "encode_error");
    recordEmbeddingForensics("on_demand.encode.error", {
      timeout_ms: timeout,
      aborted,
      reason,
      error: errorForTelemetry(err),
    });
    return { skipped: false, reason, missing: null, encoded: null, incomplete: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{
 *   view: View,
 *   index: EmbeddingIndex,
 *   encoder: EmbeddingEncoder,
 *   repoRoot?: string,
 *   missing: ViewSymbol[],
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ skipped: boolean, reason?: string, missing?: number, encoded?: number | null, incomplete?: boolean }>}
 */
async function encodeMissingSymbols({ view, index, encoder, repoRoot, missing, timeoutMs }) {
  const controller = new AbortController();
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(1, Math.floor(Number(timeoutMs)))
    : 30000;
  const timer = setTimeout(() => controller.abort(new Error("on_demand_timeout")), timeout);
  try {
    recordEmbeddingForensics("on_demand.encode.start", {
      missing_count: missing.length,
      timeout_ms: timeout,
      missing: summarizeSymbols(missing.slice(0, 128)),
      encoder: encoderTelemetry(encoder),
      index: indexTelemetry(index),
    });
    const result = await ingestView({
      view,
      index,
      encoder,
      repoRoot,
      signal: controller.signal,
      onlySymbols: missing,
      limit: missing.length,
    });
    recordEmbeddingForensics("on_demand.encode.done", {
      missing_count: missing.length,
      indexed: result.indexed,
      report: result,
    });
    return { skipped: false, missing: missing.length, encoded: result.indexedSymbols };
  } catch (err) {
    const aborted = controller.signal.aborted;
    const reason = aborted
      ? "on_demand_timeout"
      : String(err?.code || err?.message || err || "encode_error");
    recordEmbeddingForensics("on_demand.encode.error", {
      missing_count: missing.length,
      timeout_ms: timeout,
      aborted,
      reason,
      error: errorForTelemetry(err),
    });
    return {
      skipped: false,
      reason,
      missing: missing.length,
      encoded: null,
      incomplete: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{ view: View, index: EmbeddingIndex, encoder: EmbeddingEncoder }} args
 */
function inFlightKey({ view, index, encoder }) {
  const viewKey = typeof /** @type {any} */ (view)._dbPath === "function"
    ? /** @type {any} */ (view)._dbPath()
    : fallbackViewKey(view);
  const model = String(index?.model || encoder?.model || "unknown");
  const modelVersion = String(index?.model_version || encoder?.model_version || "unknown");
  return `${viewKey}\0${model}\0${modelVersion}\0${index.dim}`;
}

/**
 * Stays synchronous: the caller mounted this view handle in-process, so the
 * local meta read applies. `meta()` is daemon-routed (async) and unusable here.
 *
 * @param {View} view
 */
function fallbackViewKey(view) {
  try {
    const meta = typeof /** @type {any} */ (view)?.metaLocal === "function"
      ? /** @type {any} */ (view).metaLocal()
      : null;
    return `view:${meta?.branch || "unknown"}:${meta?.ledger_seq ?? "unknown"}`;
  } catch {
    return "view:unknown:unknown";
  }
}

/**
 * Count the complete missing set while retaining at most `maxCollect` symbols
 * for the next bounded encode slice.
 *
 * @param {{ view: View, index: EmbeddingIndex, limit?: number | null, maxCollect: number }} args
 * @returns {Promise<{ candidates: number, missing: number, collected: ViewSymbol[] }>}
 */
async function scanMissingSymbols({ view, index, limit = null, maxCollect }) {
  let candidates = 0;
  let missing = 0;
  /** @type {ViewSymbol[]} */
  const collected = [];
  for await (const symbols of iterateViewSymbolPages({ view, limit })) {
    candidates += symbols.length;
    const pageMissing = await missingSymbols({ index, symbols });
    missing += pageMissing.length;
    const available = Math.max(0, maxCollect - collected.length);
    if (available > 0) collected.push(...pageMissing.slice(0, available));
  }
  return { candidates, missing, collected };
}

/**
 * The missing set is "eligible view symbols not yet in keys.db". Eligibility
 * must mirror ingestView's filter (ingest.js): symbols whose language has no
 * semantics adapter are NEVER written to keys.db, so counting them as missing
 * makes the gap unclosable — each resume slice would re-discover the same
 * permanently-ineligible symbols and re-enqueue forever, and parity could
 * never be reached.
 *
 * @param {{ index: EmbeddingIndex, symbols: ViewSymbol[] }} args
 * @returns {Promise<ViewSymbol[]>}
 */
async function missingSymbols({ index, symbols: rawSymbols }) {
  const symbols = rawSymbols.filter((symbol) => hasLanguageSemantics(symbol?.lang));
  if (typeof index?.containsMany === "function") {
    const keys = [];
    const candidates = [];
    for (const symbol of symbols) {
      if (!symbol?.content_hash || !Number.isInteger(symbol.local_id)) {
        continue;
      }
      const required = embeddingKeysForSymbol(symbol);
      keys.push(...required);
      candidates.push({ symbol, required });
    }
    try {
      const result = await index.containsMany(keys);
      const present = result instanceof Set
        ? result
        : Array.isArray(result)
          ? new Set(result.map(String))
          : new Set();
      return candidates
        .filter((candidate) => candidate.required.some((key) => !present.has(embeddingKeyString(key))))
        .map((candidate) => candidate.symbol);
    } catch {
      // Fall back to per-symbol checks below.
    }
  }
  if (typeof index?.contains !== "function") {
    return symbols.slice();
  }
  /** @type {ViewSymbol[]} */
  const missing = [];
  for (const symbol of symbols) {
    if (!symbol?.content_hash || !Number.isInteger(symbol.local_id)) {
      continue;
    }
    let complete = true;
    for (const key of embeddingKeysForSymbol(symbol)) {
      try {
        if (!(await index.contains(key.content_hash, key.local_id))) {
          complete = false;
          break;
        }
      } catch {
        complete = false;
        break;
      }
    }
    if (!complete) missing.push(symbol);
  }
  return missing;
}

function embeddingKeyString(key) {
  return `${key.content_hash}\0${key.local_id}`;
}

function positiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function encoderTelemetry(encoder) {
  return {
    model: encoder?.model || null,
    model_version: encoder?.model_version || null,
    dim: encoder?.dim || null,
    model_name: /** @type {any} */ (encoder)?.modelName || null,
    model_id: /** @type {any} */ (encoder)?.modelId || null,
    dtype: /** @type {any} */ (encoder)?.dtype || null,
  };
}

function indexTelemetry(index) {
  return {
    model: index?.model || null,
    model_version: index?.model_version || null,
    dim: index?.dim || null,
    backend: /** @type {any} */ (index)?.backend || null,
    gate_key: /** @type {any} */ (index)?.gateKey || null,
    async_index: !!/** @type {any} */ (index)?.asyncIndex,
    child_index: !!/** @type {any} */ (index)?.childIndex,
    protected_async_index: !!/** @type {any} */ (index)?.protectedAsyncIndex,
  };
}

function hashString(value) {
  let hash = 0;
  const text = String(value || "");
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return String(hash >>> 0);
}
