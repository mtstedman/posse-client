// @ts-check
//
// BinaryManager — entry point for the OS/arch-aware native binary wrappers.
//
// Reads the catalog registry (lib/catalog/binary.js), resolves one
// NativeBinary handle per tool for the current host, and exposes the single
// predicate call sites use to decide whether a native method may be invoked:
//
//   if (nativeBinaries.shouldUse("atlas")) { ...call binary... }
//
// `shouldUse` = enabled AND available (build is staged for this os/arch).
// Every catalog binary is fully cut over: enabled is hardwired true, so
// shouldUse reduces to availability and no setting or environment flag can
// select a retired Node implementation.

import path from "node:path";
import {
  ATLAS_NATIVE_PROTOCOL,
  ATLAS_VECTOR_NATIVE_PROTOCOL,
  ATLAS_VECTOR_NATIVE_ROUTE,
  BINARY_NAMES,
  GIT_READ_ROUTE,
  TEST_NATIVE_PROTOCOL,
  TEST_NATIVE_ROUTE,
  REQUIRED_ATLAS_BINARY_NAMES,
  REMOTE_ARTIFACTS_READ_ROUTE,
  VALID_BINARY_NAMES,
  nativeBinaryEntry,
  nativeBinaryExactVersion,
  nativeBinaryRequiresIssuedVersion,
} from "../../../catalog/binary.js";
import { heartbeatAuthManager } from "../../native/classes/HeartbeatAuthManager.js";
import { ParentPulseTokenManager } from "../../native/classes/ParentPulseTokenManager.js";
import { PulseTokenManager, pulseTokenManager } from "../../native/classes/PulseTokenManager.js";
import {
  ensureNativeBinaryArtifact,
  findVerifiedNativeBinaryArtifact,
  invalidateNativeArtifactCache,
} from "../../native/functions/artifact-download.js";
import { defaultNativeBinRoot } from "../../native/functions/artifact-layout.js";
import {
  readNativeArtifactSelectionSync,
  recordNativeArtifactSelection,
} from "../../native/functions/artifact-selection.js";
import { NativeBinary } from "./NativeBinary.js";

const NATIVE_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const READINESS_PROBE_ATTEMPTS = 3;
const READINESS_PROBE_RETRY_DELAY_MS = 500;

/** @param {any} result */
function isTransientWorkerFailure(result) {
  return result?.ok !== true && result?.error?.code === "POSSE_NATIVE_WORKER_UNAVAILABLE";
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @typedef {object} PulseEnvelopeProvider
 * @property {(options: any) => Promise<Readonly<Record<string, any>> | null>} getPulseEnvelope
 * @property {(options: any) => Readonly<Record<string, any>> | null} getCachedPulseEnvelope
 * @property {(() => Promise<unknown>) | undefined} [startHeartbeat]
 * @property {(() => void) | undefined} [stopHeartbeat]
 */

/**
 * @typedef {object} WorkerRuntimeBinaryCapability
 * @property {string} bundleRoot
 * @property {string} binaryPath
 * @property {string | null} exactVersion
 * @property {string} os
 * @property {string} arch
 * @property {number | null} [developmentOverrideAfterMs]
 * @property {Record<string, Record<string, unknown>>} [pulses]
 */

function pinnedNativeVersion(name, env) {
  const key = "POSSE_NATIVE_" + name.toUpperCase() + "_VERSION";
  const value = String((env || process.env)[key] || "").trim();
  if (!value) return undefined;
  if (!NATIVE_VERSION_PATTERN.test(value)) throw new RangeError("Invalid " + key);
  return value;
}

export class BinaryManager {
  /**
   * @param {{
   *   binRoot?: string,
   *   platform?: NodeJS.Platform,
   *   arch?: string,
   *   spawnImpl?: import("node:child_process").spawn,
   *   spawnSyncImpl?: import("node:child_process").spawnSync,
   *   env?: NodeJS.ProcessEnv,
   *   nativeAuthManager?: import("../../native/classes/HeartbeatAuthManager.js").HeartbeatAuthManager,
   *   pulseManager?: PulseEnvelopeProvider,
   *   artifactInstaller?: typeof ensureNativeBinaryArtifact,
   *   artifactCacheRoot?: string,
   *   artifactFetchImpl?: typeof fetch,
   *   artifactPulseTokens?: PulseEnvelopeProvider,
   * }} [opts]
   */
  constructor(opts = {}) {
    this._opts = opts;
    // The single native-auth authority for every handle this manager owns.
    // Lazily falls back to the shared singleton (see the nativeAuthManager
    // getter): referencing it here would hit a temporal-dead-zone error during
    // the BinaryManager <-> HeartbeatAuthManager <-> remote-client import cycle
    // at module load. Child runtimes swap in a capability-seeded manager via
    // setNativeAuthManager().
    this._nativeAuthManager = opts.nativeAuthManager || null;
    this._pulseManager = opts.pulseManager || null;
    this._pulseManagerAuth = null;
    // NativeBinary handles need one manager-scoped pulse authority, but merely
    // constructing a handle (for example, to inspect a staged artifact) must
    // not initialize heartbeat auth. Keep a stable forwarding facade on every
    // handle and resolve the real broker only at the first native invocation.
    this._handlePulseManager = /** @type {Readonly<PulseEnvelopeProvider>} */ (Object.freeze({
      getPulseEnvelope: (options) => this.pulseManager.getPulseEnvelope(options),
      getCachedPulseEnvelope: (options) => this.pulseManager.getCachedPulseEnvelope(options),
    }));
    this._artifactInstaller = opts.artifactInstaller || ensureNativeBinaryArtifact;
    this._artifactCacheRoot = opts.artifactCacheRoot || null;
    this._artifactFetchImpl = opts.artifactFetchImpl || globalThis.fetch;
    this._artifactPulseTokens = opts.artifactPulseTokens || null;
    /** @type {Map<string, Promise<Record<string, unknown>>>} */
    this._artifactEnsures = new Map();
    /** @type {Map<string, NativeBinary>} */
    this._handles = new Map();
  }

  /**
   * The native-auth authority backing every handle. Leaf invoke boundaries read
   * the heartbeat envelope from here so auth is resolved once per runtime.
   *
   * @returns {import("../../native/classes/HeartbeatAuthManager.js").HeartbeatAuthManager}
   */
  get nativeAuthManager() {
    if (!this._nativeAuthManager) this._nativeAuthManager = heartbeatAuthManager;
    return this._nativeAuthManager;
  }

  /**
   * The cached, non-secret heartbeat auth envelope (or null). Leaf boundaries
   * default `request.auth` to this instead of re-reading settings per call.
   *
   * @param {{ refresh?: boolean }} [opts]
   * @returns {Record<string, unknown> | null}
   */
  nativeAuthEnvelope(opts) {
    return this.nativeAuthManager.getNativeAuthEnvelope(opts);
  }

  get pulseManager() {
    const authManager = this.nativeAuthManager;
    if (!this._pulseManager || (this._pulseManagerAuth && this._pulseManagerAuth !== authManager)) {
      // Verification children replace HeartbeatAuthManager with a non-secret
      // envelope before worker-thread boot. Their process-wide pulse manager,
      // however, is the command-scoped parent broker and must remain the mint
      // authority for both this thread and nested native worker threads.
      this._pulseManager = authManager === heartbeatAuthManager
        || pulseTokenManager instanceof ParentPulseTokenManager
        ? pulseTokenManager
        : new PulseTokenManager({ authManager });
    }
    this._pulseManagerAuth = authManager;
    return this._pulseManager;
  }

  async startHeartbeat() {
    return this.pulseManager.startHeartbeat?.();
  }

  stopHeartbeat() {
    this._pulseManager?.stopHeartbeat?.();
  }

  /**
   * Replace the native-auth authority and propagate it to already-created
   * handles. Child runtimes call this at boot with a manager rebuilt from the
   * parent's non-secret capability, so native calls use the same heartbeat
   * envelope everywhere.
   *
   * @param {import("../../native/classes/HeartbeatAuthManager.js").HeartbeatAuthManager} manager
   * @returns {void}
   */
  setNativeAuthManager(manager) {
    this._nativeAuthManager = manager || heartbeatAuthManager;
    if (!this._opts.pulseManager) {
      this._pulseManager?.stopHeartbeat?.();
      this._pulseManager = null;
      this._pulseManagerAuth = null;
    }
    for (const handle of this._handles.values()) {
      handle._nativeAuthManager = this._nativeAuthManager;
      if (!this._opts.pulseManager) handle._fixedPulseManager = this._handlePulseManager;
    }
  }

  /** @param {PulseEnvelopeProvider} manager */
  setPulseManager(manager) {
    if (!manager || typeof manager.getPulseEnvelope !== "function") {
      throw new TypeError("BinaryManager requires a pulse manager");
    }
    this._pulseManager?.stopHeartbeat?.();
    this._pulseManager = manager;
    this._pulseManagerAuth = this.nativeAuthManager;
    for (const handle of this._handles.values()) {
      handle._fixedPulseManager = this._handlePulseManager;
      handle._pulseManager = null;
      handle._pulseManagerAuth = null;
    }
  }

  /** @returns {readonly string[]} */
  names() {
    return BINARY_NAMES;
  }

  /**
   * Cached NativeBinary handle for a tool. Throws on unknown name.
   *
   * @param {string} name
   * @returns {NativeBinary}
   */
  binary(name) {
    if (!VALID_BINARY_NAMES.has(name)) {
      throw new RangeError(`Unknown native binary: ${name}`);
    }
    let handle = this._handles.get(name);
    if (!handle) {
      handle = this._createHandle(name, this._opts.binRoot);
      this._handles.set(name, handle);
    }
    return handle;
  }

  _createHandle(name, binRoot, exactVersion = undefined, developmentOverrideAfterMs = null) {
    let resolvedVersion = exactVersion;
    if (resolvedVersion === undefined) {
      resolvedVersion = pinnedNativeVersion(name, this._opts.env);
      // Explicit roots are development/test fixtures and intentionally remain
      // self-contained. Only the installation-owned default manager consumes
      // the durable selection written by a successful issued-artifact refresh.
      if (resolvedVersion === undefined && !binRoot && !this._opts.binRoot) {
        const selection = readNativeArtifactSelectionSync({
          binRoot: process.env.POSSE_NATIVE_BIN_ROOT || defaultNativeBinRoot(),
          name,
        });
        if (selection) {
          resolvedVersion = selection.version;
          developmentOverrideAfterMs = selection.selectedAtMs;
        }
      }
    }
    return new NativeBinary({
      name,
      binRoot,
      platform: this._opts.platform,
      arch: this._opts.arch,
      spawnImpl: this._opts.spawnImpl,
      spawnSyncImpl: this._opts.spawnSyncImpl,
      // Previously dropped on the floor: a manager-scoped env (and the auth
      // authority) now reach the handle so key/heartbeat resolution honors it.
      env: this._opts.env,
      nativeAuthManager: this.nativeAuthManager,
      pulseManager: this._handlePulseManager,
      exactVersion: resolvedVersion,
      developmentOverrideAfterMs,
    });
  }

  /**
   * Whether a compiled build is staged for this os/arch.
   *
   * @param {string} name
   * @returns {boolean}
   */
  available(name) {
    if (!VALID_BINARY_NAMES.has(name)) return false;
    try {
      return this.binary(name).isAvailable();
    } catch {
      // Unsupported host OS/arch → treat as unavailable rather than throwing.
      return false;
    }
  }

  /**
   * Ensure a remotely distributed native binary is present for this host.
   * A locally valid handle is reused for the lifetime of the process. Passing
   * `refresh` asks the heartbeat for the current issued version and may replace
   * that handle; boot and explicit install/update commands are the only callers
   * that should do so. Concurrent callers share one synchronization per binary.
   *
   * @param {string} name
   * @param {{ refresh?: boolean, dryRun?: boolean, onProgress?: ((event: Record<string, unknown>) => void) | null }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async ensureAvailable(name, { refresh = false, dryRun = false, onProgress = null } = {}) {
    if (!VALID_BINARY_NAMES.has(name)) {
      return { available: false, name, reason: "unknown_binary" };
    }
    this.binary(name);
    if (this._opts.binRoot && this._artifactInstaller === ensureNativeBinaryArtifact) {
      return { available: false, name, reason: "explicit_bin_root_missing" };
    }
    // Boot refreshes exact issued versions while Git/daemon readiness checks
    // consume those artifacts. Let a cached consumer join the per-binary
    // refresh already in flight instead of racing it with a second install or
    // observing the old process-local handle. This also removes the boot-wide
    // artifact barrier: each daemon can start as soon as its own refresh lands.
    if (!refresh) {
      const refreshing = this._artifactEnsures.get(`${name}:refresh:${dryRun ? "plan" : "install"}`);
      if (refreshing) return refreshing;
    }
    const ensureKey = `${name}:${refresh ? "refresh" : "cached"}:${dryRun ? "plan" : "install"}`;
    const inFlight = this._artifactEnsures.get(ensureKey);
    if (inFlight) return inFlight;
    // A cached ensure may have started before this refresh. Let it finish
    // first so its late activation cannot replace the refresh's selection.
    const precedingCached = refresh ? this._artifactEnsures.get(`${name}:cached:install`) : null;
    const operation = precedingCached
      ? precedingCached.catch(() => {}).then(() => this._ensureRemoteArtifact(name, { refresh, dryRun, onProgress }))
      : this._ensureRemoteArtifact(name, { refresh, dryRun, onProgress });
    const promise = operation
      .then(async (result) => {
        if (
          refresh
          && !dryRun
          && result?.available === true
          && result?.current === true
          && result?.version
          && !this._opts.binRoot
          && this._artifactInstaller === ensureNativeBinaryArtifact
        ) {
          await recordNativeArtifactSelection({
            binRoot: this.binary(name).binRoot,
            name,
            version: result.version,
          });
        }
        return result;
      })
      .finally(() => {
        if (this._artifactEnsures.get(ensureKey) === promise) this._artifactEnsures.delete(ensureKey);
      });
    this._artifactEnsures.set(ensureKey, promise);
    return promise;
  }

  /**
   * Ensure a required worker binary is version-valid, starts successfully,
   * and answers through its persistent worker transport. There is no one-shot
   * fallback on this readiness probe.
   *
   * @param {string} name
   * @returns {Promise<Record<string, unknown>>}
   */
  async ensureActive(name) {
    const available = await this.ensureAvailable(name);
    if (!available?.available) return available;
    try {
      const protocol = name === "atlas"
        ? ATLAS_NATIVE_PROTOCOL
        : name === "vector"
          ? ATLAS_VECTOR_NATIVE_PROTOCOL
          : name === "guard" ? TEST_NATIVE_PROTOCOL : `posse.${name}.native.v1`;
      const requiredRoute = name === "atlas"
        ? "atlas:methods"
        : name === "git"
          ? GIT_READ_ROUTE
          : name === "vector"
            ? ATLAS_VECTOR_NATIVE_ROUTE
            : name === "guard" ? TEST_NATIVE_ROUTE : `${name}:methods`;
      // Git classifies every unknown application method as mutating. Probe it
      // with a real deterministic read method so readiness stays on git:read;
      // an application-level daemon.ping would correctly fail closed.
      const method = name === "git" ? "git.commitScope.isWildcard" : "daemon.ping";
      const payload = name === "git"
        ? { files: [], roots: ["*"], unknown: true }
        : {};
      const probe = () => this.binary(name).run(method, [], {
        input: `${JSON.stringify({ protocol, method, payload })}\n`,
        json: true,
        timeoutMs: 15_000,
        worker: true,
        workerFallback: false,
        idempotent: true,
        requiredRoute,
      });
      // A worker that timed out, lost its transport, or was overloaded on one
      // ping is not a missing binary: a session boot under load must not fail
      // on a single slow start. Other failures are final on the first answer.
      let result = await probe();
      for (let attempt = 1; attempt < READINESS_PROBE_ATTEMPTS && isTransientWorkerFailure(result); attempt++) {
        await sleep(READINESS_PROBE_RETRY_DELAY_MS * attempt);
        result = await probe();
      }
      if (!result?.ok || result?.json?.ok === false) {
        return {
          ...available,
          available: false,
          active: false,
          reason: String(/** @type {any} */ (result?.error)?.code || "worker_unresponsive"),
        };
      }
      return { ...available, active: true };
    } catch (error) {
      return {
        ...available,
        available: false,
        active: false,
        reason: String(/** @type {any} */ (error)?.code || "worker_start_failed"),
        error,
      };
    }
  }

  /**
   * Ensure selected binaries are activated in this process, then export the
   * exact validated roots a worker thread must use. Worker module graphs have
   * their own BinaryManager singleton, so a main-thread cache activation is
   * otherwise invisible to them.
   *
   * @param {readonly string[]} [names]
   * @param {{ routesByBinary?: Record<string, string[]> }} [options]
   * @returns {Promise<{ version: 1, binaries: Record<string, WorkerRuntimeBinaryCapability> }>}
   */
  async prepareWorkerRuntime(names = BINARY_NAMES, { routesByBinary = {} } = {}) {
    const selected = [...new Set(names.filter((name) => VALID_BINARY_NAMES.has(name)))];
    const results = await Promise.all(selected.map((name) => this.ensureAvailable(name, { refresh: false })));
    const unavailable = results.filter((result) => result?.available !== true);
    if (unavailable.length > 0) {
      const error = new Error(
        `Native worker runtime unavailable: ${unavailable.map((result) => `${result?.name || "unknown"} (${result?.reason || "unavailable"})`).join(", ")}`,
      );
      /** @type {any} */ (error).code = "NATIVE_WORKER_RUNTIME_UNAVAILABLE";
      /** @type {any} */ (error).results = results;
      throw error;
    }
    const capability = this.workerRuntimeCapability(selected);
    for (const name of selected) {
      let entry = capability.binaries[name];
      if (!entry) continue;
      const routes = Array.isArray(routesByBinary?.[name]) ? routesByBinary[name] : [];
      try {
        entry.pulses = await this.binary(name).workerPulseCapability(routes, { strict: true });
      } catch (error) {
        if (error?.code !== "POSSE_PULSE_NATIVE_VERSION_UNSUPPORTED"
          && error?.remoteCode !== "unsupported_native_version") throw error;

        // A worker thread cannot repair its own binary identity because it has
        // neither the root credential nor artifact-install authority. Reconcile
        // once in the parent, replace the handle, then mint against that exact
        // replacement before anything crosses workerData.
        const rejectedVersion = this.binary(name).exactVersion || null;
        const refreshed = await this.ensureAvailable(name, { refresh: true });
        const replacement = this.binary(name);
        const replacementVersion = replacement.exactVersion || null;
        if (refreshed?.available !== true
          || refreshed?.current === false
          || !replacementVersion
          || replacementVersion === rejectedVersion) {
          const reconcileError = new Error(`Native worker runtime could not reconcile rejected ${name} artifact version`);
          /** @type {any} */ (reconcileError).code = "NATIVE_WORKER_RUNTIME_VERSION_RECONCILIATION_FAILED";
          /** @type {any} */ (reconcileError).cause = error;
          /** @type {any} */ (reconcileError).result = refreshed;
          throw reconcileError;
        }
        const replacementCapability = this.workerRuntimeCapability([name]).binaries[name];
        if (!replacementCapability) {
          const reconcileError = new Error(`Native worker runtime replacement is unavailable for ${name}`);
          /** @type {any} */ (reconcileError).code = "NATIVE_WORKER_RUNTIME_VERSION_RECONCILIATION_FAILED";
          throw reconcileError;
        }
        capability.binaries[name] = replacementCapability;
        entry = replacementCapability;
        entry.pulses = await replacement.workerPulseCapability(routes, { strict: true });
      }
    }
    return capability;
  }

  /**
   * Export already-validated handles for structured-clone workerData.
   *
   * @param {readonly string[]} [names]
   */
  workerRuntimeCapability(names = BINARY_NAMES) {
    /** @type {Record<string, WorkerRuntimeBinaryCapability>} */
    const binaries = {};
    for (const name of [...new Set(names)]) {
      if (!VALID_BINARY_NAMES.has(name)) continue;
      const handle = this.binary(name);
      const binaryPath = handle.resolvePath();
      if (!binaryPath || !handle.isAvailable()) continue;
      binaries[name] = {
        bundleRoot: handle.binRoot,
        binaryPath,
        exactVersion: handle.exactVersion || null,
        os: handle.os,
        arch: handle.arch,
        // The worker rebuilds this handle with an explicit version, which
        // skips the selection read. Without the parent's boundary it would
        // resolve the versioned artifact while the parent runs a newer flat
        // development build, and reject this entry as a path mismatch.
        developmentOverrideAfterMs: handle._developmentOverrideAfterMs ?? null,
      };
    }
    return { version: /** @type {1} */ (1), binaries };
  }

  /**
   * Hydrate this thread-local manager from a capability issued by its parent.
   * Every entry is re-resolved and version-checked locally before activation;
   * the supplied binaryPath must exactly match the catalog-derived path.
   * Call this before the worker performs any native operation.
   *
   * @param {unknown} capability
   * @returns {string[]} activated binary names
   */
  installWorkerRuntime(capability) {
    if (!capability || typeof capability !== "object" || /** @type {any} */ (capability).version !== 1) return [];
    const entries = /** @type {any} */ (capability).binaries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return [];
    const installed = [];
    for (const [name, entry] of Object.entries(entries)) {
      if (!VALID_BINARY_NAMES.has(name) || !entry || typeof entry !== "object") continue;
      const bundleRoot = String(/** @type {any} */ (entry).bundleRoot || "").trim();
      const declaredPath = String(/** @type {any} */ (entry).binaryPath || "").trim();
      const exactVersionRaw = /** @type {any} */ (entry).exactVersion;
      const exactVersion = exactVersionRaw == null ? null : String(exactVersionRaw).trim();
      if (!path.isAbsolute(bundleRoot) || !path.isAbsolute(declaredPath)) continue;
      if (exactVersion && !/^[a-zA-Z0-9._-]{1,64}$/.test(exactVersion)) continue;
      // Absent (older capability) or malformed boundary keeps the pre-boundary resolution order.
      const overrideAfterRaw = /** @type {any} */ (entry).developmentOverrideAfterMs;
      const developmentOverrideAfterMs = typeof overrideAfterRaw === "number" && Number.isFinite(overrideAfterRaw)
        ? overrideAfterRaw
        : null;
      const candidate = this._createHandle(name, bundleRoot, exactVersion, developmentOverrideAfterMs);
      if (String(/** @type {any} */ (entry).os || "") !== candidate.os) continue;
      if (String(/** @type {any} */ (entry).arch || "") !== candidate.arch) continue;
      const resolved = candidate.resolvePath();
      if (!resolved || !sameRuntimePath(resolved, declaredPath) || !candidate.isAvailable()) continue;
      candidate.installWorkerPulseCapability(/** @type {any} */ (entry).pulses);
      this._handles.set(name, candidate);
      installed.push(name);
    }
    return installed;
  }

  async ensureRequiredAtlasBinariesActive() {
    const results = await Promise.all(REQUIRED_ATLAS_BINARY_NAMES.map((name) => this.ensureActive(name)));
    const unavailable = results.filter((result) => result?.available !== true || result?.active !== true);
    if (unavailable.length > 0) {
      const error = new Error(
        `Required native binaries unavailable: ${unavailable.map((result) => `${result?.name || "unknown"} (${result?.reason || "unavailable"})`).join(", ")}`,
      );
      /** @type {any} */ (error).code = "REQUIRED_NATIVE_BINARY_UNAVAILABLE";
      /** @type {any} */ (error).results = results;
      throw error;
    }
    return results;
  }

  async _ensureRemoteArtifact(name, { refresh = false, dryRun = false, onProgress = null } = {}) {
    const handle = this.binary(name);
    let version = nativeBinaryExactVersion(name);
    let issuedVersion = null;
    try {
      // Do not replace a valid binary during a live run. Boot performs one
      // explicit refresh before work starts; after that, default ensures only
      // recover a missing/invalid artifact and let the run finish on its
      // already-validated version.
      if (!refresh && handle.isAvailable()
        && (!nativeBinaryRequiresIssuedVersion(name) || handle.exactVersion)) {
        return {
          available: true,
          name,
          version: handle.exactVersion || null,
          path: handle.resolvePath(),
          source: "existing",
          downloaded: false,
        };
      }
      if (!refresh) {
        const cached = await this._activateCachedFallback(name, handle);
        if (cached) return cached;
      }
      let pulseTokens = this._artifactPulseTokens;
      if (this._artifactInstaller === ensureNativeBinaryArtifact || pulseTokens) {
        pulseTokens ||= this._artifactFetchImpl === globalThis.fetch
          ? this.pulseManager
          : new PulseTokenManager({
              authManager: this.nativeAuthManager,
              fetchImpl: this._artifactFetchImpl,
            });
        this._artifactPulseTokens = pulseTokens;
        const pulse = await pulseTokens.getPulseEnvelope({
          refresh,
          requiredRoute: REMOTE_ARTIFACTS_READ_ROUTE,
        });
        issuedVersion = String(pulse?.nativeArtifacts?.[nativeBinaryEntry(name)?.package] || "").trim() || null;
        if (issuedVersion) version = issuedVersion;
        if (version && handle.exactVersion === version && handle.isAvailable()) {
          return {
            available: true,
            name,
            version,
            path: handle.resolvePath(),
            source: "existing",
            downloaded: false,
            current: true,
          };
        }
        const stagedHandle = version ? this._createHandle(name, this._opts.binRoot, version) : null;
        if (stagedHandle?.isAvailable()) {
          await this._replaceHandle(name, stagedHandle);
          return {
            available: true,
            name,
            version,
            path: stagedHandle.resolvePath(),
            source: "staged",
            downloaded: false,
            current: true,
          };
        }
        const cachedCurrent = version
          ? await this._activateCachedVersion(name, handle, version)
          : null;
        if (cachedCurrent) return { ...cachedCurrent, current: true };
      }
      if (dryRun) {
        return version
          ? {
            available: false,
            name,
            version,
            reason: "artifact_download_required",
            planned: true,
            downloaded: false,
          }
          : {
            available: false,
            name,
            reason: "version_not_issued",
            planned: false,
            downloaded: false,
          };
      }
      const installed = await this._artifactInstaller({
        name,
        version,
        os: handle.os,
        arch: handle.arch,
        authManager: this.nativeAuthManager,
        pulseTokens,
        fetchImpl: this._artifactFetchImpl,
        ...(typeof onProgress === "function" ? { onProgress } : {}),
        ...(this._artifactCacheRoot ? { cacheRoot: this._artifactCacheRoot } : {}),
      });
      const expectedVersion = String(installed.version || version || "").trim() || null;
      if (!expectedVersion) {
        return { available: false, name, reason: "version_not_issued" };
      }
      const cachedHandle = this._createHandle(name, installed.bundleRoot, expectedVersion);
      if (!cachedHandle.isAvailable()) {
        await invalidateNativeArtifactCache(installed);
        return { available: false, name, reason: "downloaded_version_mismatch" };
      }
      await this._replaceHandle(name, cachedHandle);
      return {
        available: true,
        name,
        path: cachedHandle.resolvePath(),
        source: installed.source,
        downloaded: installed.downloaded === true,
        size: installed.size,
        sha256: installed.sha256,
        version: expectedVersion,
        ...(refresh ? { current: true } : {}),
      };
    } catch (error) {
      const fallback = await this._activateCachedFallback(name, handle);
      if (fallback) {
        return {
          ...fallback,
          ...(refresh ? {
            current: false,
            issuedVersion,
            refreshError: error?.message || String(error),
          } : {}),
        };
      }
      return {
        available: false,
        name,
        reason: String(error?.code || "artifact_download_failed"),
        error,
      };
    }
  }

  async _activateCachedFallback(name, handle) {
    if (handle.isAvailable()
      && (!nativeBinaryRequiresIssuedVersion(name) || handle.exactVersion)) {
      return {
        available: true,
        name,
        version: handle.exactVersion || null,
        path: handle.resolvePath(),
        source: "existing",
        downloaded: false,
      };
    }
    const cached = await findVerifiedNativeBinaryArtifact({
      ...(this._artifactCacheRoot ? { cacheRoot: this._artifactCacheRoot } : {}),
      name,
      os: handle.os,
      arch: handle.arch,
    });
    if (!cached) return null;
    const cachedHandle = this._createHandle(name, cached.bundleRoot, cached.version);
    if (!cachedHandle.isAvailable()) return null;
    await this._replaceHandle(name, cachedHandle);
    return {
      available: true,
      name,
      version: cached.version,
      path: cachedHandle.resolvePath(),
      source: cached.source,
      downloaded: false,
      sha256: cached.sha256,
    };
  }

  async _activateCachedVersion(name, handle, version) {
    const cached = await findVerifiedNativeBinaryArtifact({
      ...(this._artifactCacheRoot ? { cacheRoot: this._artifactCacheRoot } : {}),
      name,
      version,
      os: handle.os,
      arch: handle.arch,
    });
    if (!cached) return null;
    const cachedHandle = this._createHandle(name, cached.bundleRoot, cached.version);
    if (!cachedHandle.isAvailable()) return null;
    await this._replaceHandle(name, cachedHandle);
    return {
      available: true,
      name,
      version: cached.version,
      path: cachedHandle.resolvePath(),
      source: cached.source,
      downloaded: false,
      sha256: cached.sha256,
    };
  }

  /**
   * Whether native invocation is enabled for a catalog tool. Native binaries
   * are the only implementation path, so settings and env flags cannot turn
   * them off.
   *
   * @param {string} name
   * @returns {boolean}
   */
  enabled(name) {
    return VALID_BINARY_NAMES.has(name);
  }

  /**
   * The single predicate call sites use: enabled AND available.
   *
   * @param {string} name
   * @returns {boolean}
   */
  shouldUse(name) {
    return this.enabled(name) && this.available(name);
  }

  /**
   * Aggregated worker→per-call fallback counts across instantiated handles.
   * Nonzero means the daemon layer degraded somewhere this run — surface it.
   *
   * @returns {{ total: number, byBinary: Record<string, { count: number, byReason: Record<string, number> }> }}
   */
  workerFallbackStats() {
    /** @type {Record<string, { count: number, byReason: Record<string, number> }>} */
    const byBinary = {};
    let total = 0;
    for (const [name, handle] of this._handles) {
      const stats = handle.workerFallbacks;
      if (!stats || stats.count === 0) continue;
      byBinary[name] = { count: stats.count, byReason: { ...stats.byReason } };
      total += stats.count;
    }
    return { total, byBinary };
  }

  /**
   * Dispose every daemon this manager's handles created. Worker-thread entry
   * points MUST call this in a finally before the thread exits — module state
   * is per-thread, so a thread's daemons are invisible to the main thread's
   * supervisor registry and would otherwise outlive their creator as orphans
   * (the main supervisor's shutdown ledger sweep is the safety net, not the
   * plan). Safe to call repeatedly; a disposed handle just respawns on the
   * next use.
   *
   * @returns {Promise<void>}
   */
  async disposeAll() {
    const waits = [];
    for (const handle of this._handles.values()) {
      waits.push((async () => { try { await handle.dispose(); } catch { /* best effort */ } })());
    }
    await Promise.all(waits);
    this.stopHeartbeat();
  }

  async _replaceHandle(name, nextHandle) {
    const previous = this._handles.get(name);
    this._handles.set(name, nextHandle);
    if (previous && previous !== nextHandle) {
      try { await previous.dispose(); } catch { /* replacement remains usable */ }
    }
  }
}

/**
 * Shared process-wide manager. Most callers want this singleton; construct a
 * fresh BinaryManager with overrides only in tests.
 */
export const nativeBinaries = new BinaryManager();

function sameRuntimePath(left, right) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value || ""));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}
