import { spawn } from "node:child_process";

import {
  PROVIDER_DISPATCH_MAX_EVENT_BYTES,
  PROVIDER_DISPATCH_EVENTS,
  PROVIDER_DISPATCH_TERMINAL_EVENTS,
  PROVIDER_DISPATCH_MAX_START_BYTES,
  PROVIDER_DISPATCH_MAX_WALL_TIMEOUT_MS,
  PROVIDER_DISPATCH_PROTOCOL,
  PROVIDER_DISPATCH_PROVIDERS,
  PROVIDER_TOOL_GRANT_PROTOCOL,
  PROVIDER_TOOL_GRANT_REQUEST_FIELD,
} from "../../../catalog/binary.js";
import { NATIVE_API_PROVIDERS } from "../../../catalog/provider.js";
import {
  grantedToolIdsFromToken,
  normalizeNativeToolGrant,
} from "../../tools/functions/native-tool-grant-registry.js";
import { buildRuntimeEnv } from "../../../domains/runtime/functions/paths.js";
import {
  terminateSpawnedProcessTree,
  trackSpawnedProcess,
} from "../../platform/functions/spawned-process.js";
import { nativeBinaries } from "../../tools/classes/BinaryManager.js";
import {
  ProviderDispatchGateway,
  providerDispatchSurfaceDigest,
} from "../../tools/classes/ProviderDispatchGateway.js";
import { sortAgentToolDefinitions } from "../../tools/functions/agent-schema.js";
import { verifyProviderDispatchCapabilitiesSync } from "./engagement-client.js";

const MAX_STDERR_BYTES = 64 * 1024;
// The full stderr capture rides on `error.stderr` (diagnostics render it as a
// "### Stderr" section); the message itself carries only its tail, since it is
// copied into jobs.error, attempt error_text, event rows and the TUI.
const MAX_MESSAGE_STDERR_CHARS = 2 * 1024;
const CANCEL_GRACE_MS = 2_000;
const FORCE_KILL_GRACE_MS = 1_000;
const EVENT_TYPES = new Set(PROVIDER_DISPATCH_EVENTS);

export class ProviderDispatchError extends Error {
  constructor(message, { code = "provider_dispatch_failed", classification = "native_protocol", details = null } = {}) {
    super(message);
    this.name = "ProviderDispatchError";
    this.code = code;
    this.classification = classification;
    this.details = details;
    if (Number.isFinite(details?.retryAfterMs) && details.retryAfterMs >= 0) {
      this.retryAfterMs = details.retryAfterMs;
    }
  }
}

function protocolError(message, details = null) {
  return new ProviderDispatchError(message, {
    code: "provider_dispatch_protocol",
    classification: "native_protocol",
    details,
  });
}

function cancellationError(frame = null) {
  const error = new ProviderDispatchError("Provider dispatch was cancelled", {
    code: "provider_dispatch_cancelled",
    classification: "cancelled",
    details: frame,
  });
  error.name = "AbortError";
  return error;
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateStart(request, allowTestAdapter) {
  if (!isObject(request)) throw protocolError("Provider dispatch request must be an object");
  if (typeof request.id !== "string" || !request.id) throw protocolError("Provider dispatch requires an id");
  if (!PROVIDER_DISPATCH_PROVIDERS.includes(request.provider)
    && !(allowTestAdapter && request.provider === "fake")) {
    throw protocolError(`Unsupported provider dispatch adapter: ${String(request.provider || "<missing>")}`);
  }
}

/**
 * Whether the installed native runtime verifies Remote tool grants. `null`
 * capabilities (verification skipped) are treated as supporting the field.
 */
export function toolGrantContractFrom(dispatchCapabilities) {
  if (!isObject(dispatchCapabilities)) return { supported: true };
  const fields = Array.isArray(dispatchCapabilities.requestFields) ? dispatchCapabilities.requestFields : [];
  const contract = isObject(dispatchCapabilities.toolGrant) ? dispatchCapabilities.toolGrant : null;
  return {
    supported: fields.includes(PROVIDER_TOOL_GRANT_REQUEST_FIELD)
      && contract?.protocol === PROVIDER_TOOL_GRANT_PROTOCOL,
  };
}

/**
 * Decide the `grant` field for one start frame, failing closed before any
 * gateway is opened or process spawned. Node relays the opaque token; the
 * native host verifies it and intersects it with the issued surface. A
 * tool-bearing or web-enabled dispatch without a grant never starts; there is
 * no Node-owned fallback authority.
 */
export function resolveDispatchGrant({
  grant = null,
  issuedToolIds = [],
  request = {},
  contract = { supported: true },
} = {}) {
  if (request.grant != null) {
    throw protocolError("Provider dispatch grants must come from the agent gate, not the request");
  }
  const normalized = normalizeNativeToolGrant(grant);
  const execution = isObject(request.execution) ? request.execution : {};
  // Decision-only turns execute nothing natively. Image and write flags
  // without an issued tool reach no executor, so only an issued surface or
  // provider-hosted web access needs a grant.
  const needsAuthority = request.decision == null && (issuedToolIds.length > 0 || execution.allowWeb === true);
  if (normalized) {
    if (!contract.supported) {
      throw new ProviderDispatchError(
        "The installed posse-remote does not verify Remote tool grants; update the native artifact before dispatching granted tools",
        { code: "provider_dispatch_incompatible", classification: "incompatible_native_version" },
      );
    }
    const granted = grantedToolIdsFromToken(normalized.token);
    const ungranted = granted ? issuedToolIds.filter((id) => !granted.has(id)) : [];
    if (ungranted.length > 0) {
      throw new ProviderDispatchError(
        `Issued tool ${ungranted[0]} is outside the Remote tool grant`,
        { code: "grant_tool_not_granted", classification: "authorization" },
      );
    }
    return { grant: { token: normalized.token } };
  }
  if (needsAuthority) {
    throw new ProviderDispatchError(
      "Tool-bearing dispatch requires a Remote-issued tool grant",
      { code: "grant_missing", classification: "authorization" },
    );
  }
  return {};
}

function resultFromTerminal(frame) {
  if (frame.type === "dispatch.completed") {
    if (typeof frame.output !== "string" || !isObject(frame.stats)) {
      throw protocolError("Provider dispatch completion is malformed", frame);
    }
    return {
      output: frame.output,
      stats: frame.stats,
      sessionHandle: frame.sessionHandle ?? null,
    };
  }
  if (frame.type === "dispatch.cancelled") throw cancellationError(frame);
  const nativeError = isObject(frame.error) ? frame.error : {};
  throw new ProviderDispatchError(
    typeof nativeError.message === "string" && nativeError.message
      ? nativeError.message
      : "Provider dispatch failed",
    {
      code: typeof nativeError.code === "string" ? nativeError.code : "provider_dispatch_failed",
      classification: typeof nativeError.class === "string" ? nativeError.class : "provider_failure",
      details: {
        partialOutput: frame.partialOutput ?? null,
        stats: frame.stats ?? null,
        retryAfterMs: nativeError.retryAfterMs ?? null,
        diagnostic: nativeError.detail ?? null,
      },
    },
  );
}

/**
 * Run one provider turn through posse-remote's universal streaming boundary.
 * Provider-specific argv, parsing, retry, and session logic do not belong here.
 */
/**
 * How long a dispatch's tool gateway answers: its elapsed-time cap plus the
 * shutdown graces. A dispatch with no cap (0) ends on provider inactivity,
 * so its tools answer for as long as any dispatch may run.
 */
export function providerToolGatewayLeaseMs(limits, { cancelGraceMs = CANCEL_GRACE_MS, forceKillGraceMs = FORCE_KILL_GRACE_MS } = {}) {
  const wallMs = Number(limits?.wallTimeoutMs) > 0 ? Number(limits.wallTimeoutMs) : PROVIDER_DISPATCH_MAX_WALL_TIMEOUT_MS;
  return wallMs + cancelGraceMs + forceKillGraceMs + 5_000;
}

export async function dispatchProvider(request, {
  manager = nativeBinaries,
  spawnImpl = spawn,
  signal = null,
  onEvent = null,
  projectDir = null,
  verifyCapabilities = true,
  cancelGraceMs = CANCEL_GRACE_MS,
  forceKillGraceMs = FORCE_KILL_GRACE_MS,
  allowTestAdapter = false,
  mcpGate = null,
  nativeToolGrant = null,
  toolGrantContract = null,
  baseEnv = process.env,
} = {}) {
  validateStart(request, allowTestAdapter);
  if (signal?.aborted) throw cancellationError();
  if (!manager.shouldUse("remote")) {
    throw new ProviderDispatchError("posse-remote is unavailable", {
      code: "provider_dispatch_unavailable",
      classification: "provider_unavailable",
    });
  }
  const dispatchCapabilities = verifyCapabilities
    ? verifyProviderDispatchCapabilitiesSync(request.provider, { manager })
    : null;
  if (request.video != null && verifyCapabilities && !dispatchCapabilities?.requestFields?.includes("video")) {
    throw new ProviderDispatchError("Update the native posse-remote binary to use hosted video generation", {
      code: "provider_dispatch_incompatible", classification: "incompatible_native_version",
    });
  }
  const expectedAdapterVersion = dispatchCapabilities?.adapterVersions?.[request.provider] || null;

  const binary = manager.binary("remote");
  const binaryPath = binary.resolvePath();
  if (!binaryPath) {
    throw new ProviderDispatchError("posse-remote has no resolved executable", {
      code: "provider_dispatch_unavailable",
      classification: "provider_unavailable",
    });
  }
  if (request.gateway != null) {
    throw protocolError("Provider dispatch gateway capabilities must be minted by the native client");
  }
  const requestedToolIds = request.execution?.issuedToolIds;
  if (!Array.isArray(requestedToolIds)) throw protocolError("Provider dispatch requires issued tool ids");
  // Native adapters attest descriptors against this list in order. Match the
  // sorted gateway surface before calculating or transmitting its digest.
  const issuedToolIds = [...requestedToolIds].sort();
  // Authority is settled before any gateway listens or any process spawns.
  const grantField = resolveDispatchGrant({
    grant: nativeToolGrant ?? mcpGate?.nativeToolGrant ?? null,
    issuedToolIds,
    request,
    contract: toolGrantContract || toolGrantContractFrom(dispatchCapabilities),
  });
  let toolGateway = null;
  let gateway = null;
  let observedSurfaceDigest = providerDispatchSurfaceDigest([]);
  if (request.decision != null) {
    const decision = isObject(request.decision) && Array.isArray(request.decision.tools)
      ? { ...request.decision, tools: sortAgentToolDefinitions(request.decision.tools) }
      : request.decision;
    if (!NATIVE_API_PROVIDERS.includes(request.provider)
      || !isObject(decision) || typeof decision.allowBatching !== "boolean"
      || !Array.isArray(decision.tools) || decision.tools.length > 256
      || decision.tools.length !== issuedToolIds.length
      || decision.tools.some((tool, index) => !isObject(tool)
        || tool.name !== issuedToolIds[index] || typeof tool.description !== "string"
        || !isObject(tool.inputSchema))
      || new Set(issuedToolIds).size !== issuedToolIds.length
      || mcpGate != null) {
      throw protocolError("Invalid decision-only surface or unexpected execution gateway");
    }
    observedSurfaceDigest = providerDispatchSurfaceDigest(decision.tools);
    request = { ...request, decision };
  } else if (issuedToolIds.length > 0) {
    try {
      toolGateway = new ProviderDispatchGateway({
        dispatchId: request.id,
        maxToolResultChars: request.limits?.maxToolResultChars,
        issuedToolIds,
        surfaceDigest: request.execution?.issuedToolSurfaceDigest || null,
        mcpGate,
        identity: request.identity,
        role: request.execution.role,
        provider: request.provider,
        cwd: request.scope.cwd,
        leaseTtlMs: providerToolGatewayLeaseMs(request.limits, { cancelGraceMs, forceKillGraceMs }),
      });
      ({ digest: observedSurfaceDigest } = await toolGateway.prepareSurface());
      if (signal?.aborted) throw cancellationError();
      gateway = await toolGateway.start();
      if (signal?.aborted) throw cancellationError();
    } catch (error) {
      await toolGateway?.close();
      if (signal?.aborted) throw cancellationError();
      throw new ProviderDispatchError(`Could not start provider tool gateway: ${error?.message || error}`, {
        code: "provider_tool_gateway_unavailable",
        classification: "gateway_tool_failure",
      });
    }
  } else {
    const declaredDigest = String(request.execution?.issuedToolSurfaceDigest || "")
      .replace(/^sha256:/, "")
      .toLowerCase();
    if (declaredDigest && declaredDigest !== observedSurfaceDigest) {
      throw protocolError("Provider dispatch empty tool surface does not match its digest");
    }
  }
  if (signal?.aborted) {
    await toolGateway?.close();
    throw cancellationError();
  }
  request = {
    ...request,
    execution: {
      ...request.execution,
      issuedToolIds,
      issuedToolSurfaceDigest: observedSurfaceDigest,
    },
  };
  const start = { ...request, ...grantField, gateway, protocol: PROVIDER_DISPATCH_PROTOCOL, type: "start" };
  const encodedStart = Buffer.from(`${JSON.stringify(start)}\n`, "utf8");
  if (encodedStart.length > PROVIDER_DISPATCH_MAX_START_BYTES) {
    await toolGateway?.close();
    throw protocolError("Provider dispatch request exceeds its size limit");
  }

  const processGroup = process.platform !== "win32";
  const childEnv = buildRuntimeEnv(projectDir || request.scope?.cwd, request.scope?.cwd, baseEnv);
  let proc;
  try {
    proc = spawnImpl(binaryPath, ["engagement", "dispatch", "--stdio"], {
      cwd: request.scope?.cwd,
      env: childEnv,
      detached: processGroup,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    await toolGateway?.close();
    throw new ProviderDispatchError(`Could not start provider dispatch: ${error?.message || error}`, {
      code: "provider_dispatch_spawn_failed",
      classification: "provider_unavailable",
    });
  }
  if (!proc?.stdin || !proc?.stdout || !proc?.stderr) {
    terminateSpawnedProcessTree(proc, { force: true, processGroup });
    await toolGateway?.close();
    throw protocolError("Provider dispatch process has no stdio streams");
  }
  const forget = trackSpawnedProcess(proc, binaryPath, {
    kind: "provider-dispatch",
    dispatchId: request.id,
    provider: request.provider,
    processGroup,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let expectedSequence = 1;
    let sawStarted = false;
    let sawSurfaceAttestation = false;
    let terminal = null;
    let completedBeforeAbort = false;
    let pending = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let cancelSent = false;
    let cancelTimer = null;
    let forceTimer = null;
    let pendingError = null;

    const clearTimers = () => {
      if (cancelTimer) clearTimeout(cancelTimer);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const cleanup = () => {
      clearTimers();
      signal?.removeEventListener?.("abort", abort);
      forget();
      void toolGateway?.close();
    };
    const finishReject = (error, kill = false) => {
      if (settled) return;
      if (kill) {
        if (pendingError) return;
        pendingError = error;
        signal?.removeEventListener?.("abort", abort);
        void toolGateway?.close();
        if (cancelTimer) clearTimeout(cancelTimer);
        terminateSpawnedProcessTree(proc, { force: false, processGroup });
        forceTimer = setTimeout(
          () => terminateSpawnedProcessTree(proc, { force: true, processGroup }),
          forceKillGraceMs,
        );
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const abort = () => {
      if (settled || cancelSent) return;
      cancelSent = true;
      try {
        proc.stdin.write(`${JSON.stringify({
          protocol: PROVIDER_DISPATCH_PROTOCOL,
          type: "cancel",
          id: request.id,
          reason: "user_abort",
        })}\n`);
      } catch (error) {
        finishReject(cancellationError(), true);
        return;
      }
      cancelTimer = setTimeout(() => {
        terminateSpawnedProcessTree(proc, { force: false, processGroup });
        forceTimer = setTimeout(
          () => terminateSpawnedProcessTree(proc, { force: true, processGroup }),
          forceKillGraceMs,
        );
        forceTimer.unref?.();
      }, cancelGraceMs);
      cancelTimer.unref?.();
    };
    const consumeFrame = (line) => {
      if (terminal) throw protocolError("Provider dispatch emitted an event after its terminal event");
      let frame;
      try {
        frame = JSON.parse(line.toString("utf8"));
      } catch {
        throw protocolError("Provider dispatch emitted invalid JSON");
      }
      if (!isObject(frame)
        || frame.protocol !== PROVIDER_DISPATCH_PROTOCOL
        || frame.id !== request.id
        || frame.sequence !== expectedSequence
        || !EVENT_TYPES.has(frame.type)) {
        throw protocolError("Provider dispatch emitted an invalid or out-of-order event", frame);
      }
      if (!sawStarted && frame.type !== "dispatch.started") {
        throw protocolError("Provider dispatch emitted an event before dispatch.started", frame);
      }
      if (sawStarted && frame.type === "dispatch.started") {
        throw protocolError("Provider dispatch emitted dispatch.started more than once", frame);
      }
      if (frame.type === "dispatch.started"
        && (frame.provider !== request.provider
          || typeof frame.adapterVersion !== "string"
          || !frame.adapterVersion
          || (expectedAdapterVersion && frame.adapterVersion !== expectedAdapterVersion))) {
        throw protocolError("Provider dispatch started with the wrong adapter identity", frame);
      }
      if (frame.type === "surface.attested") {
        if (sawSurfaceAttestation) throw protocolError("Provider dispatch repeated its tool-surface attestation", frame);
        if (frame.expectedDigest !== request.execution?.issuedToolSurfaceDigest
          || frame.observedDigest !== frame.expectedDigest) {
          throw protocolError("Provider dispatch reported a tool-surface mismatch", frame);
        }
        sawSurfaceAttestation = true;
      }
      if (!sawSurfaceAttestation
        && !["dispatch.started", "status", "dispatch.failed", "dispatch.cancelled"].includes(frame.type)) {
        throw protocolError("Provider dispatch emitted provider activity before tool-surface attestation", frame);
      }
      expectedSequence += 1;
      sawStarted = true;
      onEvent?.(frame);
      if (PROVIDER_DISPATCH_TERMINAL_EVENTS.includes(frame.type)) {
        terminal = frame;
        completedBeforeAbort = frame.type === "dispatch.completed" && !cancelSent && !signal?.aborted;
        proc.stdin.end();
      }
    };

    proc.stdout.on("data", (chunk) => {
      if (settled || pendingError) return;
      try {
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        let newline;
        while ((newline = pending.indexOf(0x0a)) !== -1) {
          let line = pending.subarray(0, newline);
          pending = pending.subarray(newline + 1);
          if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
          if (line.length === 0) continue;
          if (line.length > PROVIDER_DISPATCH_MAX_EVENT_BYTES) throw protocolError("Provider dispatch event exceeds its size limit");
          consumeFrame(line);
        }
        if (pending.length > PROVIDER_DISPATCH_MAX_EVENT_BYTES) throw protocolError("Provider dispatch event exceeds its size limit");
      } catch (error) {
        finishReject(error instanceof Error ? error : protocolError(String(error)), true);
      }
    });
    proc.stderr.on("data", (chunk) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderr.length;
      stderr = Buffer.concat([stderr, Buffer.from(chunk).subarray(0, remaining)]);
    });
    proc.once("error", (error) => {
      if (pendingError) return;
      finishReject(new ProviderDispatchError(`Could not start provider dispatch: ${error.message}`, {
        code: "provider_dispatch_spawn_failed",
        classification: "provider_unavailable",
      }));
    });
    proc.once("close", (code, closeSignal) => {
      if (settled) return;
      if (pendingError) {
        finishReject(pendingError);
        return;
      }
      if ((cancelSent || signal?.aborted) && !(completedBeforeAbort && code === 0)) {
        finishReject(cancellationError(terminal));
        return;
      }
      if (pending.length > 0) {
        finishReject(protocolError("Provider dispatch exited with an incomplete event"));
        return;
      }
      if (!terminal) {
        const diagnostic = stderr.toString("utf8").trim();
        const excerpt = diagnostic.length > MAX_MESSAGE_STDERR_CHARS
          ? `… ${diagnostic.slice(-MAX_MESSAGE_STDERR_CHARS)}`
          : diagnostic;
        // `started: false` means the dispatcher refused the start frame Posse
        // built (it validates before dispatch.started): no model turn ran.
        const error = protocolError(
          `Provider dispatch exited without a terminal event${excerpt ? `: ${excerpt}` : ""}`,
          { code, signal: closeSignal, started: sawStarted },
        );
        if (diagnostic) error.stderr = diagnostic;
        finishReject(error);
        return;
      }
      if (code !== 0) {
        finishReject(protocolError("Provider dispatch exited unsuccessfully after its terminal event", { code, signal: closeSignal }));
        return;
      }
      settled = true;
      cleanup();
      try {
        resolve(resultFromTerminal(terminal));
      } catch (error) {
        reject(error);
      }
    });
    proc.stdin.on("error", (error) => {
      if (!settled && !pendingError && !terminal) finishReject(protocolError(`Provider dispatch stdin failed: ${error.message}`), true);
    });
    signal?.addEventListener?.("abort", abort, { once: true });
    if (signal?.aborted) {
      finishReject(cancellationError(), true);
      return;
    }
    proc.stdin.write(encodedStart, (error) => {
      if (error) finishReject(protocolError(`Provider dispatch start write failed: ${error.message}`), true);
    });
  });
}
