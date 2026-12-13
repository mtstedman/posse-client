// @ts-check
//
// Atlas-Conductor daemon (client side) on the shared Daemon primitive. A
// persistent thread daemon owns the Ledger + View writers and the merge
// contract; the main thread posts stage/merge/reindex jobs and awaits. Warm DB
// handles + the serial write queue live for the whole session, so steady-state
// incremental reindex pays no reopen cost.
//
// Lanes (docs/specs/CONDUCTOR-THREAD-BUNDLE-SPEC.md): the writer thread and one
// reader orchestration thread remain separate so Node-side indexing cannot
// block request routing. Native concurrency no longer lives in a Node reader
// pool: both bridge ports share one posse-atlas daemon, whose Rust executor and
// Atlas gate own parallel read/write admission.

import { nativeWorkerSettings } from "../../../../../shared/native/functions/worker-settings.js";
import { abortable } from "../../../../../shared/concurrency/functions/abortable.js";
import { Daemon, ThreadTransport, daemonSupervisor } from "../../../../../shared/tools/classes/daemon/index.js";
import { heartbeatAuthManager } from "../../../../../shared/native/classes/HeartbeatAuthManager.js";
import { log } from "../../../../../shared/telemetry/functions/logging/logger.js";
import { worktreeViewPath } from "../runtime-paths.js";
import {
  closeAtlasUsageTelemetry,
  createAtlasUsageTelemetryWorkerChannel,
  getAtlasUsageTelemetryStats,
} from "../../../classes/v2/UsageTelemetry.js";

const HOST_URL = new URL("./conductor-host.mjs", import.meta.url);
const READER_HOST_URL = new URL("./reader-host.mjs", import.meta.url);
const STAGE_TIMEOUT_MS = 600_000; // the indexer can be slow; bound it generously.
// Reads are interactive: callers pass their own per-request budget (the
// embedded timeout); this is only the ceiling when they don't.
const RETRIEVE_TIMEOUT_MS = 60_000;
// Reader housekeeping (invalidate/close) must never stall a warm's completion
// behind a wedged reader — short fuse, best-effort.
const READER_OP_TIMEOUT_MS = 5_000;
const READER_WRITE_OP_TIMEOUT_MS = 70_000;
const READER_POOL_SIZE = 1;
let CONDUCTOR_SUPERVISOR_SEQ = 0;

function registerAtlasThreadDaemon(kind, daemon, label) {
  const key = `${kind}#${++CONDUCTOR_SUPERVISOR_SEQ}`;
  daemonSupervisor.register(key, daemon, { label });
  const dispose = daemon.dispose.bind(daemon);
  daemon.dispose = async (...args) => {
    try {
      return await dispose(...args);
    } finally {
      daemonSupervisor.unregister(key);
    }
  };
  return daemon;
}

function atlasThreadTransport(moduleUrl, { nativeAuth, retirePayload, repoRoot = null }) {
  const usageChannel = createAtlasUsageTelemetryWorkerChannel();
  return ThreadTransport({
    moduleUrl,
    // Threads never read settings; the parent resolves the trust policy once.
    workerData: { ...nativeWorkerSettings(repoRoot || process.cwd()), nativeAuth, usageTelemetryPort: usageChannel.port },
    transferList: usageChannel.transferList,
    nativeBridge: true,
    retirePayload,
  });
}

/** @returns {{ stage, ingest, warm, publishGeneration, merge, retrieve, executeTool, reindex, reindexLanguage, info, readerInfo, close, daemon: Daemon }} */
export function createConductorDaemon(opts = {}) {
  const nativeAuth = heartbeatAuthManager.getCapability();
  const hostUrl = opts.hostUrl || HOST_URL;
  const readerHostUrl = opts.readerHostUrl || READER_HOST_URL;
  const readerOpTimeoutMs = Number.isFinite(Number(opts.readerOpTimeoutMs))
    ? Math.max(1, Number(opts.readerOpTimeoutMs))
    : READER_OP_TIMEOUT_MS;
  const readerWriteOpTimeoutMs = Number.isFinite(Number(opts.readerWriteOpTimeoutMs))
    ? Math.max(1, Number(opts.readerWriteOpTimeoutMs))
    : READER_WRITE_OP_TIMEOUT_MS;
  const daemon = registerAtlasThreadDaemon("atlas-conductor", new Daemon({
    transportFactory: () => atlasThreadTransport(hostUrl, { nativeAuth, retirePayload: { op: "close" }, repoRoot: opts?.repoRoot || null }),
    timeoutMs: STAGE_TIMEOUT_MS,
    label: "atlas-conductor",
  }), "atlas-conductor");

  // Reset a timed-out writer without unregistering its reusable supervisor
  // entry. Daemon.dispose waits for host teardown; the next call may restart.
  const disposeWriterHost = Daemon.prototype.dispose.bind(daemon);

  /** @type {Array<{ slot: number, daemon: Daemon, inFlight: number } | null>} */
  const readerEntries = Array.from({ length: READER_POOL_SIZE }, () => null);
  let readerCursor = 0;
  /** @type {Map<string, { depth: number, idle: Promise<void>, resolve: () => void }>} */
  const readerWriteAdmissions = new Map();
  /** @type {Map<string, { count: number, idle: Promise<void>, resolve: () => void }>} */
  const readerActiveReads = new Map();

  const normalizedTargetKey = (viewPath, ledgerPath) =>
    `db:${String(viewPath || "")}\0${String(ledgerPath || "")}`.replace(/\\/g, "/").toLowerCase();
  const normalizedEmbeddingKey = (readRoot) =>
    `emb:${String(readRoot || "")}`.replace(/\\/g, "/").toLowerCase();

  const beginAdmissions = (keys) => {
    const unique = [...new Set(keys.filter(Boolean))];
    for (const key of unique) {
      const current = readerWriteAdmissions.get(key);
      if (current) {
        current.depth += 1;
        continue;
      }
      let resolve = () => {};
      const idle = new Promise((done) => { resolve = () => done(); });
      readerWriteAdmissions.set(key, { depth: 1, idle, resolve });
    }
    return unique;
  };

  const endAdmissions = (keys) => {
    for (const key of keys || []) {
      const current = readerWriteAdmissions.get(key);
      if (!current) continue;
      current.depth -= 1;
      if (current.depth > 0) continue;
      readerWriteAdmissions.delete(key);
      current.resolve();
    }
  };

  const readerAdmissionKeys = (payload = {}) => {
    const viewPath = payload?.viewPath || payload?.dbPath || "";
    const ledgerPath = payload?.ledgerPath || "";
    const keys = viewPath || ledgerPath
      ? [normalizedTargetKey(viewPath, ledgerPath)]
      : [];
    if (payload?.readRoot) keys.push(normalizedEmbeddingKey(payload.readRoot));
    return [...new Set(keys)];
  };

  const beginReaderAdmission = async (keys, signal) => {
    while (true) {
      signal.throwIfAborted();
      const waits = keys.map((key) => readerWriteAdmissions.get(key)?.idle).filter(Boolean);
      // Claim the read synchronously with the no-writer observation. Awaiting
      // an already-resolved admission check leaves a microtask gap in which a
      // writer can start before this read is visible and miss its drain.
      if (waits.length === 0) {
        noteReaderStart(keys);
        return;
      }
      await abortable(Promise.all(waits), signal);
    }
  };

  const noteReaderStart = (keys) => {
    for (const key of keys) {
      const current = readerActiveReads.get(key);
      if (current) {
        current.count += 1;
        continue;
      }
      let resolve = () => {};
      const idle = new Promise((done) => { resolve = () => done(); });
      readerActiveReads.set(key, { count: 1, idle, resolve });
    }
  };

  const noteReaderEnd = (keys) => {
    for (const key of keys) {
      const current = readerActiveReads.get(key);
      if (!current) continue;
      current.count -= 1;
      if (current.count > 0) continue;
      readerActiveReads.delete(key);
      current.resolve();
    }
  };

  const createReaderEntry = (slot) => ({
    slot,
    inFlight: 0,
    daemon: registerAtlasThreadDaemon(`atlas-reader-${slot + 1}`, new Daemon({
        transportFactory: () => atlasThreadTransport(readerHostUrl, { nativeAuth, retirePayload: { op: "close" }, repoRoot: opts?.repoRoot || null }),
        timeoutMs: RETRIEVE_TIMEOUT_MS,
        label: `atlas-reader-${slot + 1}`,
        onLifecycle: (event) => {
          if (event?.kind === "spawn") log.debug("atlas", "Conductor reader lane spawned", { slot: slot + 1 });
        },
      }), `atlas-reader-${slot + 1}`),
  });

  const getReaderEntry = (slot) => {
    let entry = readerEntries[slot] || null;
    if (!entry) {
      entry = createReaderEntry(slot);
      readerEntries[slot] = entry;
    }
    return entry;
  };

  const aliveReaderEntries = () => readerEntries
    .filter((entry) => entry?.daemon?.isHostAlive());

  const disposeReaderEntry = async (entry) => {
    if (!entry) return;
    if (readerEntries[entry.slot] === entry) readerEntries[entry.slot] = null;
    try { await entry.daemon.dispose(); } catch { /* best effort */ }
  };

  const pickReaderEntry = () => {
    const alive = aliveReaderEntries();
    const allAliveBusy = alive.length === 0 || alive.every((entry) => entry.inFlight > 0);
    if (allAliveBusy && alive.length < READER_POOL_SIZE) {
      for (let i = 0; i < READER_POOL_SIZE; i += 1) {
        const slot = (readerCursor + i) % READER_POOL_SIZE;
        const entry = readerEntries[slot];
        if (!entry || !entry.daemon.isHostAlive()) {
          readerCursor = (slot + 1) % READER_POOL_SIZE;
          return getReaderEntry(slot);
        }
      }
    }
    const candidates = alive.length > 0 ? alive : [getReaderEntry(readerCursor)];
    let best = candidates[0];
    for (const entry of candidates) {
      if (entry.inFlight < best.inFlight) best = entry;
    }
    readerCursor = (best.slot + 1) % READER_POOL_SIZE;
    return best;
  };

  const callReader = async (payload, reqOpts) => {
    // The reader host owns a writer-priority gate per view/ledger target.
    // Admission stays open for unrelated targets, so a slow WI-A write never
    // serializes reads against WI-B.
    const admissionKeys = readerAdmissionKeys(payload);
    const admissionStarted = performance.now();
    const requestedMs = Number(reqOpts?.timeoutMs);
    const timeoutMs = Number.isFinite(requestedMs) && requestedMs > 0
      ? Math.min(requestedMs, 2_147_483_647) : RETRIEVE_TIMEOUT_MS;
    const deadline = admissionStarted + timeoutMs;
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(), timeoutMs);
    const signal = reqOpts?.signal ? AbortSignal.any([reqOpts.signal, budget.signal]) : budget.signal;
    let admitted = false;
    let entry = null;
    try {
      await beginReaderAdmission(admissionKeys, signal);
      admitted = true;
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) { budget.abort(); signal.throwIfAborted(); }
      const admissionMs = Math.max(0, performance.now() - admissionStarted);
      const roundTripStarted = performance.now();
      entry = pickReaderEntry();
      entry.inFlight++;
      const result = await call(entry.daemon, payload, { ...reqOpts, signal, timeoutMs: Math.max(1, remaining) });
      if (payload.op === "retrieve" && result && typeof result === "object") {
        const roundTripMs = Math.max(0, performance.now() - roundTripStarted);
        const diagnostics = result._retrievalDiagnostics || {};
        const serviceMs = diagnostics.timings_ms?.service;
        result._retrievalDiagnostics = { ...diagnostics, timings_ms: {
          ...diagnostics.timings_ms, admission: admissionMs, round_trip: roundTripMs,
          ...(Number.isFinite(serviceMs) ? { round_trip_overhead: Math.max(0, roundTripMs - serviceMs) } : {}),
        } };
      }
      return result;
    } catch (err) {
      if (err?.code === "DAEMON_TRANSPORT_GONE") await disposeReaderEntry(entry);
      if (signal.aborted) {
        throw Object.assign(new Error(reqOpts?.signal?.aborted ? "Atlas read aborted" : "Atlas read timed out"), {
          code: reqOpts?.signal?.aborted ? "DAEMON_ABORTED" : "DAEMON_TIMEOUT",
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (entry) entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (admitted) noteReaderEnd(admissionKeys);
    }
  };

  // daemon.request never rejects — it RESOLVES with { ok:false, error, _flag }
  // on timeout/abort/overload/transport-loss. Surface those as a thrown Error
  // that carries a `code`, so callers can distinguish a genuine abort/timeout
  // (must propagate — e.g. honor a worker kill or runtime budget) from a plain
  // op failure (safe to treat as "not ready" and fall back).
  const call = async (target, payload, opts = {}) => {
    const res = await target.request(payload, opts);
    if (res?.ok === true) return res.data;
    const r = /** @type {any} */ (res);
    const err = new Error(String(r?.error?.message || "conductor call failed"));
    if (r?._aborted) /** @type {any} */ (err).code = "DAEMON_ABORTED";
    else if (r?._timedOut) /** @type {any} */ (err).code = "DAEMON_TIMEOUT";
    else if (r?._overloaded) /** @type {any} */ (err).code = "DAEMON_OVERLOADED";
    else if (r?._transportGone) /** @type {any} */ (err).code = "DAEMON_TRANSPORT_GONE";
    else if (r?.error?.code) /** @type {any} */ (err).code = String(r.error.code);
    throw err;
  };

  // The reader lane caches embedding resources (ANN child process + encoder)
  // per-thread, so the writer host's own in-thread invalidation cannot reach
  // them. After any op that rewrites the on-disk ANN, tell the reader to drop
  // its handles — mirroring the writer host's `finally` invalidation.
  const invalidateReaders = async () => {
    const readers = aliveReaderEntries();
    await Promise.all(readers.map(async (entry) => {
      try {
        await call(entry.daemon, { op: "invalidate" }, { timeoutMs: READER_OP_TIMEOUT_MS });
      } catch {
        await disposeReaderEntry(entry);
      }
    }));
  };

  /**
   * @param {Record<string, any>} [opts]
   * @returns {Array<{ viewPath?: string, ledgerPath?: string }>}
   */
  const readerWriteTargets = (opts = {}) => {
    const ledgerPath = opts?.ledgerPath ? String(opts.ledgerPath) : "";
    const waitingLanePurpose = String(opts?.job?.purpose || "");
    const targetLocal = waitingLanePurpose === "wi-snapshot"
      || waitingLanePurpose === "wi-catchup"
      || waitingLanePurpose === "wi-live";
    const candidates = targetLocal
      ? [opts?.job?.out_view_path, opts?.viewPath]
      : [opts?.job?.out_view_path, opts?.viewPath, opts?.dbPath];
    if (waitingLanePurpose === "wi" && opts?.job?.worktree_path) {
      candidates.push(worktreeViewPath(opts.job.worktree_path));
    }
    const seen = new Set();
    const targets = [];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const viewPath = String(candidate);
      const key = normalizedTargetKey(viewPath, ledgerPath);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ viewPath, ...(ledgerPath ? { ledgerPath } : {}) });
    }
    // Viewless policy/memory reads cache a ledger-only handle under this key.
    // Drain that exact target without turning the hold back into a global
    // barrier for view-bound reads on unrelated WIs.
    if (ledgerPath) {
      const key = normalizedTargetKey("", ledgerPath);
      if (!seen.has(key)) targets.push({ ledgerPath });
    }
    return targets;
  };

  const releaseHeldReader = async (heldReader) => {
    const entry = heldReader?.entry;
    if (!entry?.daemon?.isHostAlive()) return false;
    let failed = false;
    const embRoot = heldReader.embRoot || null;
    const dbTargets = Array.isArray(heldReader.dbTargets) ? heldReader.dbTargets : [];
    if (embRoot) {
      try { await call(entry.daemon, { op: "endEmbeddingWrite", readRoot: embRoot }, { timeoutMs: readerOpTimeoutMs }); } catch { failed = true; }
    }
    for (const target of [...dbTargets].reverse()) {
      try {
        await call(entry.daemon, { op: "endWrite", ...target }, { timeoutMs: readerOpTimeoutMs });
      } catch {
        failed = true;
      }
    }
    if (failed) await disposeReaderEntry(entry);
    return failed;
  };

  const releaseHeldReaders = async (heldReaders) => {
    for (const heldReader of heldReaders) await releaseHeldReader(heldReader);
  };

  /**
   * Drain the reader lane before a writer mutates ATLAS DB files. This is a
   * no-op until the lazy reader has actually spawned; if the reader wedges,
   * dispose only that lane so the writer can proceed without a stale handle.
   *
   * @param {Record<string, any>} [opts]
   */
  const beginReaderWrite = async (opts = {}, { holdEmbeddings = false } = {}) => {
    const heldReaders = [];
    const targets = readerWriteTargets(opts);
    const embRoot = holdEmbeddings && opts?.repoRoot ? String(opts.repoRoot) : null;
    const admissionKeys = beginAdmissions([
      ...targets.map((target) => normalizedTargetKey(target.viewPath, target.ledgerPath)),
      ...(embRoot ? [normalizedEmbeddingKey(embRoot)] : []),
    ]);
    try {
      const activeReads = admissionKeys
        .map((key) => readerActiveReads.get(key)?.idle)
        .filter(Boolean);
      if (activeReads.length > 0) await Promise.all(activeReads);
      const readers = aliveReaderEntries();
      if (readers.length === 0 || (targets.length === 0 && !embRoot)) {
        return { readers: [], admissionKeys };
      }
      for (const entry of readers) {
        const held = [];
        let heldEmb = null;
        let phase = "db";
        try {
          for (const target of targets) {
            await call(entry.daemon, { op: "beginWrite", ...target }, { timeoutMs: readerWriteOpTimeoutMs });
            held.push(target);
          }
          if (embRoot) {
            // Confirmed-close barrier: drain semantic reads and close (confirmed)
            // the reader's cached ANN child — releasing index.usearch — before the
            // conductor renames it. A failed embedding barrier must abort the ANN
            // writer instead of falling through to a Windows sharing violation.
            phase = "embedding";
            await call(entry.daemon, { op: "beginEmbeddingWrite", readRoot: embRoot }, { timeoutMs: readerWriteOpTimeoutMs });
            heldEmb = embRoot;
          }
          heldReaders.push({ entry, dbTargets: held, embRoot: heldEmb });
        } catch (err) {
          if (heldEmb) {
            try { await call(entry.daemon, { op: "endEmbeddingWrite", readRoot: heldEmb }, { timeoutMs: readerOpTimeoutMs }); } catch { /* best effort */ }
          }
          for (const target of held.reverse()) {
            try { await call(entry.daemon, { op: "endWrite", ...target }, { timeoutMs: readerOpTimeoutMs }); } catch { /* best effort */ }
          }
          await disposeReaderEntry(entry);
          if (embRoot && phase === "embedding") {
            const message = String(err?.message || err || "unknown error");
            throw new Error(`reader embedding write barrier failed before ANN write: ${message}`);
          }
        }
      }
      return { readers: heldReaders, admissionKeys };
    } catch (err) {
      await releaseHeldReaders(heldReaders);
      endAdmissions(admissionKeys);
      throw err;
    }
  };

  /**
   * @param {{ readers?: Array<{ entry: { slot: number, daemon: Daemon, inFlight: number }, dbTargets?: Array<{ viewPath?: string, ledgerPath?: string }>, embRoot?: string | null }>, admissionKeys?: string[] }} held
   */
  const endReaderWrite = async (held) => {
    try {
      const readers = Array.isArray(held?.readers) ? held.readers : [];
      for (const heldReader of readers) {
        await releaseHeldReader(heldReader);
      }
    } finally {
      endAdmissions(held?.admissionKeys || []);
    }
  };

  const writesWithReaderHold = (fn, holdOpts = {}) => async (/** @type {any[]} */ ...args) => {
    const request = args[1] || {};
    request.signal?.throwIfAborted();
    const operation = (async () => {
      const held = await beginReaderWrite(/** @type {any} */ (args[0]) || {}, holdOpts);
      try {
        request.signal?.throwIfAborted();
        // Daemon abort only stops waiting. Keep the hold until the writer's
        // actual response; cancellation of the caller must not expose a DB
        // that the host is still changing.
        return await fn(args[0], { ...request, signal: undefined });
      } catch (error) {
        if (error?.code === "DAEMON_TIMEOUT") await disposeWriterHost();
        throw error;
      } finally {
        if (holdOpts.invalidateReaders !== false) await invalidateReaders();
        await endReaderWrite(held);
      }
    })();
    return request.signal ? abortable(operation, request.signal) : operation;
  };

  const stage = (opts, reqOpts) => call(daemon, { op: "stage", ...opts }, reqOpts);
  const ingest = writesWithReaderHold((opts, reqOpts) => call(daemon, { op: "ingest", ...opts }, reqOpts));
  const waitingLanePurposes = new Set(["wi-snapshot", "wi-catchup", "wi-prefetch", "wi-live"]);
  const targetLocalWarm = writesWithReaderHold(
    (opts, reqOpts) => call(daemon, { op: "warm", ...opts }, reqOpts),
    { holdEmbeddings: false },
  );
  const wiLiveWarm = writesWithReaderHold(
    (opts, reqOpts) => call(daemon, { op: "warm", ...opts }, reqOpts),
    // beginWrite already retires this view/ledger key. wi-live never rewrites
    // ANN state, so globally invalidating every reader would evict other WIs.
    { holdEmbeddings: false, invalidateReaders: false },
  );
  const flushEmbeddings = writesWithReaderHold(
    (opts, reqOpts) => call(daemon, { op: "flushEmbeddings", ...opts }, reqOpts),
    { holdEmbeddings: true },
  );
  const regularWarm = async (opts, reqOpts) => {
    // DB/view mutation and ANN flush are separate target-scoped holds. This
    // releases the reader latch between them and lets unrelated WI reads run
    // throughout the long encode/save phase.
    //
    // `onSourceIntakeDone` fires between the two: ledger intake, the view, and
    // any generation publication are durable, and the flush that follows
    // writes only the embedding store. Callers release their ledger gate there.
    const { onSourceIntakeDone = null, ...daemonOpts } = reqOpts || {};
    const result = await targetLocalWarm(opts, daemonOpts);
    const flushKey = String(result?.embedding_flush_key || "");
    if (!flushKey) return result;
    if (typeof onSourceIntakeDone === "function") {
      try { onSourceIntakeDone(result); } catch { /* the flush still settles the warm */ }
    }
    return flushEmbeddings({ repoRoot: opts?.repoRoot, flushKey }, daemonOpts);
  };
  const warm = (opts, reqOpts) => {
    const purpose = String(opts?.job?.purpose || "");
    if (purpose === "wi-prefetch") return call(daemon, { op: "warm", ...opts }, reqOpts);
    if (purpose === "wi-live") return wiLiveWarm(opts, reqOpts);
    return waitingLanePurposes.has(purpose)
      ? targetLocalWarm(opts, reqOpts)
      : regularWarm(opts, reqOpts);
  };
  const publishGeneration = writesWithReaderHold(
    (opts, reqOpts) => call(daemon, { op: "publishGeneration", ...opts }, reqOpts),
    { holdEmbeddings: false },
  );
  const merge = writesWithReaderHold((opts, reqOpts) => call(daemon, { op: "merge", ...opts }, reqOpts));
  const retrieve = async (opts, reqOpts) => {
    const result = await callReader({ op: "retrieve", ...opts }, reqOpts);
    if (result?.ok === true && result?.action === "info" && result?.data?.usage) {
      const producer = result.data.usage;
      const processQueue = getAtlasUsageTelemetryStats();
      result.data.usage = {
        ...producer,
        ...processQueue,
        queued: Number(producer.queued || 0) + Number(processQueue.queued || 0),
        droppedOverflow: Number(producer.droppedOverflow || 0) + Number(processQueue.droppedOverflow || 0),
        droppedDelivery: Number(producer.droppedDelivery || 0) + Number(processQueue.droppedDelivery || 0),
        droppedDisabled: Number(producer.droppedDisabled || 0) + Number(processQueue.droppedDisabled || 0),
        droppedUnavailable: Number(producer.droppedUnavailable || 0) + Number(processQueue.droppedUnavailable || 0),
        lastError: processQueue.lastError || producer.lastError || null,
        producer,
        processQueue,
      };
    }
    return result;
  };
  const executeTool = (opts, reqOpts) => callReader({ op: "executeTool", ...opts }, reqOpts);

  const aggregateReaderInfo = async ({ ensurePool = false } = {}) => {
    if (ensurePool) {
      for (let slot = 0; slot < READER_POOL_SIZE; slot += 1) getReaderEntry(slot);
      await Promise.all(readerEntries.filter(Boolean).map(async (entry) => {
        try { await call(entry.daemon, { op: "info" }, { timeoutMs: readerOpTimeoutMs }); }
        catch { await disposeReaderEntry(entry); }
      }));
    }
    const readers = aliveReaderEntries();
    if (readers.length === 0) return null;
    const results = await Promise.allSettled(readers.map((entry) => call(entry.daemon, { op: "info" }, { timeoutMs: readerOpTimeoutMs })));
    const infos = [];
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      const entry = readers[i];
      if (result.status === "fulfilled") infos.push({ slot: entry.slot + 1, inFlight: entry.inFlight, ...result.value });
      else await disposeReaderEntry(entry);
    }
    if (infos.length === 0) return null;
    const sum = (field) => infos.reduce((total, info) => total + Number(info?.[field] || 0), 0);
    return {
      lane: "reader",
      parallel: true,
      readers: infos.length,
      poolSize: READER_POOL_SIZE,
      retrieves: sum("retrieves"),
      invalidations: sum("invalidations"),
      writeBegins: sum("writeBegins"),
      writeEnds: sum("writeEnds"),
      activeWriteHolds: sum("activeWriteHolds"),
      invalidationsDuringWrite: sum("invalidationsDuringWrite"),
      storageCache: {
        opens: infos.reduce((total, info) => total + Number(info?.storageCache?.opens || 0), 0),
        hits: infos.reduce((total, info) => total + Number(info?.storageCache?.hits || 0), 0),
        invalidations: infos.reduce((total, info) => total + Number(info?.storageCache?.invalidations || 0), 0),
        evictions: infos.reduce((total, info) => total + Number(info?.storageCache?.evictions || 0), 0),
        read_timing: {
          requests: infos.reduce((total, info) => total + Number(info?.storageCache?.read_timing?.requests || 0), 0),
          gate_wait_us: infos.reduce((total, info) => total + Number(info?.storageCache?.read_timing?.gate_wait_us || 0), 0),
          storage_total_us: infos.reduce((total, info) => total + Number(info?.storageCache?.read_timing?.storage_total_us || 0), 0),
          query_execute_us: infos.reduce((total, info) => total + Number(info?.storageCache?.read_timing?.query_execute_us || 0), 0),
        },
      },
      lanes: infos,
    };
  };

  return {
    daemon,
    stage,
    ingest,
    warm,
    publishGeneration,
    merge,
    retrieve,
    executeTool,
    info: async () => {
      const data = await call(daemon, { op: "info" });
      return { ...data, readerAlive: aliveReaderEntries().length > 0, readerAliveCount: aliveReaderEntries().length };
    },
    /** Reader-lane counters (`{ lane, retrieves, invalidations, writeBegins, writeEnds }`), null when never spawned. */
    readerInfo: aggregateReaderInfo,
    close: async () => {
      // Tear reader lanes down WITH the writer: close drains cached embedding
      // resources, dispose releases threads + MessagePorts. The pool is lazy,
      // so later retrieves simply respawn lanes.
      const readers = readerEntries.filter(Boolean);
      readerEntries.fill(null);
      await Promise.all(readers.map(async (entry) => {
        if (entry.daemon.isHostAlive()) {
          try { await call(entry.daemon, { op: "close" }, { timeoutMs: READER_OP_TIMEOUT_MS }); } catch { /* best effort */ }
        }
        try { await entry.daemon.dispose(); } catch { /* best effort */ }
      }));
      try {
        return await call(daemon, { op: "close" });
      } finally {
        // Reader/writer source queues have posted their final batches. Drain
        // the process-global queue last, then release usage.db writer handles.
        await closeAtlasUsageTelemetry();
      }
    },
    /**
     * Full reindex via the hosted ParseEngine: warm (parse tree-sitter + SCIP
     * and ingest both layers into the ledger) then merge ("zip") the view,
     * scoped by contentHashes (null = full/boot). This is the high-level path;
     * stage/ingest/merge remain available for fine-grained scip-only control.
     */
    async reindex({ repoRoot, scipDir, ledgerPath, dbPath, paths = [], scipMode, config, branch = null, lang = null, contentHashes = null }) {
      const warmed = await warm({ ledgerPath, dbPath, repoRoot, scipDir, scipMode, config, branch, job: { paths } });
      const merged = await merge({ ledgerPath, dbPath, lang, contentHashes });
      return { warmed, merged };
    },
    /**
     * Reindex one language: hold the inputs as a co-promise, then run the scip
     * write cycle — ingest each staged .scip into the ledger, then "zip"
     * (merge), scoped by contentHashes (null = full/boot). The atlas-stage
     * promise slots into the Promise.all alongside scip-stage once the atlas
     * parse half is wired.
     */
    async reindexLanguage({ repoRoot, scipDir, ledgerPath, dbPath, lang, mode, config, branch = null, contentHashes = null }) {
      const [staged] = await Promise.all([
        stage({ repoRoot, scipDir, lang, mode, config }),
        // atlasStage({ ... })  ← second co-promise lands here
      ]);
      const ingested = [];
      for (const scipPath of (staged?.files || [])) {
        ingested.push(await ingest({ ledgerPath, dbPath, scipPath, repoRoot, branch, lang }));
      }
      const merged = await merge({ ledgerPath, dbPath, lang, contentHashes });
      return { staged, ingested, merged };
    },
  };
}

// Process-global persistent Atlas-Conductor. Mirrors getSharedOnnxDaemon: one
// warm thread daemon (Ledger/View writers + the serial write queue) for the
// whole session, so steady-state incremental reindex pays no thread-spawn or
// DB-reopen cost.
//
// Unlike the ONNX daemon, the conductor takes no identity config: ledger/view
// paths and atlas config flow per-request, and the host caches DB handles per
// (ledgerPath|dbPath) target, so a single daemon serves every repo/worktree.
//
// IDLE EVICTION. A worker's communication MessagePort stays an active libuv
// handle until `terminate()` resolves — `unref()` alone does NOT let a process
// that used the daemon exit (Node ≥ 22/25). So instead of leaking that pin for
// the session, the shared conductor self-disposes after SHARED_IDLE_MS with no
// in-flight ops: a long-lived scheduler stays warm across back-to-back reindex
// bursts, while a one-shot CLI / test process drains and exits shortly after its
// last warm. An in-flight counter guarantees we never terminate mid-op.
const DEFAULT_IDLE_MS = 30_000;
const SHARED_CLOSE_DRAIN_MS = 10_000;
let _idleMs = DEFAULT_IDLE_MS;
// A long-lived scheduler run PINS the conductor warm via setConductorKeepWarm(true)
// so per-WI warms reuse one hot ParseEngine instead of re-bootstrapping during the
// multi-minute gaps between a WI's warms (research/dev agents run in between).
// While pinned the idle window stretches to KEEPWARM_IDLE_MS — long enough to never
// evict mid-run, but still a backstop that lets the process exit if explicit
// session cleanup is ever missed. One-shot CLI / test processes never pin, so they
// drain and exit after _idleMs.
const KEEPWARM_IDLE_MS = 900_000; // 15 min
let _keepWarm = false;
/** @type {ReturnType<typeof createConductorDaemon> | null} */
let _sharedConductor = null;
let _sharedInflight = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let _sharedIdleTimer = null;
/** @type {Promise<void> | null} guards re-entrant closeSharedConductor calls. */
let _sharedClosing = null;

/**
 * Override the shared conductor's idle-eviction window. Test hook only — config
 * is not env/admin-tunable (no production reason to change it). Pass nothing to
 * restore the default.
 */
export function setConductorIdleMsForTests(ms = DEFAULT_IDLE_MS) {
  const n = Number(ms);
  _idleMs = Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_IDLE_MS;
}

/**
 * Pin the shared conductor warm (idle-eviction disabled) for the duration of a
 * long-lived run, or release the pin. The scheduler sets this true for a whole
 * session so per-WI warms reuse one hot ParseEngine instead of re-bootstrapping;
 * the session's ATLAS cleanup sets it false and disposes the conductor, so the
 * process still exits promptly. No-op-safe to call when no conductor exists.
 */
export function setConductorKeepWarm(on) {
  _keepWarm = !!on;
  _armIdle(); // re-arm with the keep-warm window (or the short window once released)
}

function _disarmIdle() {
  if (_sharedIdleTimer) { clearTimeout(_sharedIdleTimer); _sharedIdleTimer = null; }
}

function _armIdle() {
  _disarmIdle();
  if (_sharedInflight > 0) return;
  _sharedIdleTimer = setTimeout(() => {
    _sharedIdleTimer = null;
    if (_sharedInflight === 0) closeSharedConductor().catch(() => { /* best effort */ });
  }, _keepWarm ? KEEPWARM_IDLE_MS : _idleMs);
  // The timer must not itself pin the loop — it only fires if the (port-pinned)
  // loop is already alive; once it disposes the daemon, the loop drains.
  _sharedIdleTimer.unref?.();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function _waitForSharedIdle(maxMs = SHARED_CLOSE_DRAIN_MS) {
  const deadline = Date.now() + Math.max(0, Number(maxMs) || 0);
  while (_sharedInflight > 0 && Date.now() < deadline) {
    await delay(Math.min(100, Math.max(1, deadline - Date.now())));
  }
}

/** Wrap a conductor op so the idle timer is held off while it runs. */
function _tracked(fn) {
  return async (/** @type {any[]} */ ...args) => {
    _sharedInflight++;
    _disarmIdle();
    try {
      return await fn(...args);
    } finally {
      _sharedInflight--;
      _armIdle();
    }
  };
}

// Indexing-activity counter, separate from the idle tracking: retrieval-side
// transient-retry logic uses this to recognize "the view is mid-rebuild;
// wait for the warm to land" instead of failing or falling back.
let _indexingInflight = 0;

// Success listeners for indexing ops. Read-side caches keyed by git HEAD
// (e.g. the shared tree.overview/repo.status cache) subscribe here because a
// drift reindex can land NEW view content under the SAME HEAD — version-keyed
// entries alone would serve stale results across it.
const _indexingSuccessListeners = new Set();

/**
 * Subscribe to "an indexing op (warm/merge/ingest/stage/reindex) completed
 * successfully". Listeners must not throw; failures are swallowed so a bad
 * subscriber cannot break the indexing pipeline. Returns an unsubscribe fn.
 * @param {(event?: { purpose: string, viewPath: string | null, repoRoot: string | null, workItemId: string | number | null }) => void} listener
 */
export function onConductorIndexingSuccess(listener) {
  if (typeof listener !== "function") return () => {};
  _indexingSuccessListeners.add(listener);
  return () => _indexingSuccessListeners.delete(listener);
}

function _notifyIndexingSuccess(event = undefined) {
  for (const listener of _indexingSuccessListeners) {
    try { listener(event); } catch { /* subscriber errors must not break indexing */ }
  }
}

function indexingSuccessEvent(opts = {}) {
  return {
    purpose: String(opts?.job?.purpose || ""),
    viewPath: opts?.job?.out_view_path || opts?.viewPath || opts?.dbPath || null,
    repoRoot: opts?.repoRoot || null,
    workItemId: opts?.job?.work_item_id ?? null,
  };
}

function _indexTracked(fn) {
  const tracked = _tracked(fn);
  return async (/** @type {any[]} */ ...args) => {
    _indexingInflight++;
    try {
      const result = await tracked(...args);
      _notifyIndexingSuccess(indexingSuccessEvent(args[0]));
      return result;
    } finally {
      _indexingInflight--;
    }
  };
}

function _warmTracked(fn) {
  const tracked = _tracked(fn);
  return async (opts, ...rest) => {
    const purpose = String(opts?.job?.purpose || "");
    if (purpose === "wi-snapshot" || purpose === "wi-catchup" || purpose === "wi-prefetch") {
      return tracked(opts, ...rest);
    }
    if (purpose === "wi-live") {
      const result = await tracked(opts, ...rest);
      _notifyIndexingSuccess(indexingSuccessEvent(opts));
      return result;
    }
    _indexingInflight++;
    try {
      const result = await tracked(opts, ...rest);
      _notifyIndexingSuccess(indexingSuccessEvent(opts));
      return result;
    } finally {
      _indexingInflight--;
    }
  };
}

/** True while any warm/merge/ingest/stage/reindex op is running in the conductor. */
export function isConductorIndexingInFlight() {
  return _indexingInflight > 0;
}

export function hasSharedConductor() {
  return _sharedConductor != null;
}

/**
 * Get the process-global Atlas-Conductor daemon, creating it on first use. The
 * returned client's request ops are idle-tracked (see SHARED_IDLE_MS).
 * @returns {ReturnType<typeof createConductorDaemon>}
 */
export function getSharedConductor() {
  if (!_sharedConductor) {
    const base = createConductorDaemon();
    _sharedConductor = {
      daemon: base.daemon,
      info: base.info,
      readerInfo: base.readerInfo,
      close: base.close,
      stage: _indexTracked(base.stage),
      ingest: _indexTracked(base.ingest),
      warm: _warmTracked(base.warm),
      publishGeneration: _tracked(base.publishGeneration),
      merge: _indexTracked(base.merge),
      reindex: _indexTracked(base.reindex),
      reindexLanguage: _indexTracked(base.reindexLanguage),
      retrieve: _tracked(base.retrieve),
      executeTool: _tracked(base.executeTool),
    };
  }
  return _sharedConductor;
}

/**
 * Tear down the shared conductor (close DB handles + terminate the thread).
 * Safe to call when none exists. Invoked by idle eviction, graceful shutdown,
 * and tests. Awaiting it guarantees the worker's MessagePort is released so the
 * process can exit.
 */
export async function closeSharedConductor() {
  // Re-entrancy guard: idle eviction and a graceful shutdown can both call this
  // in the same tick. Without it, both read the same non-null _sharedConductor
  // before either awaits, then double-close / double-dispose the same daemon
  // (a second close message races worker.terminate(), risking un-closed SQLite
  // handles). Collapse concurrent callers onto one teardown promise.
  if (_sharedClosing) return _sharedClosing;
  _disarmIdle();
  const conductor = _sharedConductor;
  if (!conductor) return;
  _sharedClosing = (async () => {
    await _waitForSharedIdle();
    if (_sharedConductor === conductor) _sharedConductor = null;
    try { await conductor.close(); } catch { /* best effort */ }
    // Await full transport termination — `stop()`/unref leaves the worker's
    // MessagePort as an active handle, so a short-lived process wouldn't exit.
    try { await conductor.daemon.dispose(); } catch { /* best effort */ }
  })();
  try { await _sharedClosing; } finally { _sharedClosing = null; }
}
