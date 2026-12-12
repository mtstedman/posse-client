import { deepFreeze } from "../../format/functions/deep-freeze.js";
// @ts-check

import http from "node:http";
import { AGENT_HANDOFF_RECEIPT_NOTIFICATION } from "../../../catalog/handoff.js";
import { MCP_TRANSPORT_TIMEOUT_MS, MCP_OWNER_LIVENESS_TIMEOUT_MS, MCP_OWNER_PROGRESS_HEADER } from "../../../catalog/mcp.js";
import { callerToolErrorResult, callerToolResult, isCallerToolId } from "../functions/caller-tools.js";

const DEFAULT_RPC_TIMEOUT_MS = MCP_TRANSPORT_TIMEOUT_MS;
const DEFAULT_RPC_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const gateTokens = new WeakMap();
const gateGrants = new WeakMap();
const gateState = new WeakMap();

function freezeJson(value) {
  return deepFreeze(JSON.parse(JSON.stringify(value || {})));
}


function gateError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

/**
 * @typedef {object} McpGateOptions
 * @property {string | number} [id]
 * @property {string} [role]
 * @property {string} [providerName]
 * @property {string} [token]
 * @property {Record<string, any>} [claims]
 * @property {Record<string, any>} [contractBootConfig]
 * @property {Record<string, any> | null} [remoteToolSurface]
 * @property {{ token: string, grantId?: string, expiresAt?: number | null } | null} [nativeToolGrant]
 * @property {{ tools?: Iterable<string>, atlas?: Iterable<string> } | null} [operatorDisabledTools]
 * @property {any} [owner]
 * @property {Record<string, any>} [ownerSession]
 * @property {ReadonlyArray<{ id: string, name: string, description: string, inputSchema: Record<string, any>, terminal: boolean, readOnly?: boolean }>} [callerTools]
 * @property {number | null} [callerToolTimeoutMs]
 */

function rpcToolName(name) {
  const raw = String(name || "").trim();
  if (!raw) throw gateError("POSSE_MCP_GATE_TOOL_INVALID", "MCP gate tool name is required");
  if (raw.startsWith("tools.") || raw.startsWith("atlas.")) return raw;
  if (raw.startsWith("tools_")) return `tools.${raw.slice("tools_".length)}`;
  if (raw.startsWith("atlas_")) return `atlas.${raw.slice("atlas_".length).replace(/_/g, ".")}`;
  return raw.includes(".") ? `atlas.${raw}` : `tools.${raw}`;
}

function resultText(message = {}) {
  if (message?.error) {
    const detail = message.error?.message || JSON.stringify(message.error);
    throw gateError("POSSE_MCP_GATE_RPC_ERROR", `MCP tool call failed: ${detail}`);
  }
  const result = message?.result;
  if (result?.isError === true) {
    const text = Array.isArray(result.content)
      ? result.content.map((entry) => entry?.text || "").filter(Boolean).join("\n")
      : "";
    throw gateError("POSSE_MCP_GATE_TOOL_ERROR", text || "MCP tool call returned an error");
  }
  if (Array.isArray(result?.content)) {
    const text = result.content
      .map((entry) => entry?.text ?? entry?.data ?? "")
      .filter((entry) => entry !== "")
      .join("\n");
    if (text) return text;
  }
  return typeof result === "string" ? result : JSON.stringify(result ?? null);
}

function resultEnvelope(message = {}) {
  if (message?.error) {
    const detail = message.error?.message || JSON.stringify(message.error);
    throw gateError("POSSE_MCP_GATE_RPC_ERROR", `MCP tool call failed: ${detail}`);
  }
  return message?.result ?? null;
}

/**
 * Immutable role/tool contract attached to one provider agent for its entire
 * lifetime. The replaceable owner-side attachment carries Job identity, never
 * file authority. Its bearer rotates at attachment boundaries while the
 * signed role/tool capability claims remain unchanged.
 */
export class McpGate {
  /** @type {string} */
  id;

  /** @type {string} */
  role;

  /** @type {string} */
  providerName;

  /** @type {Record<string, any>} */
  claims;

  /** @type {Record<string, any>} */
  contractBootConfig;

  /** @type {Record<string, any> | null} */
  remoteToolSurface;

  /**
   * Tools the operator's agent_tools_disabled setting removed from this gate
   * at mint. Frozen with the gate so a later setting change cannot make an
   * issued-but-withheld tool look like an escalation on a reused Agent.
   * @type {{ tools: readonly string[], atlas: readonly string[] }}
   */
  operatorDisabledTools;

  /** @type {any} */
  owner;

  /** @type {Record<string, any>} */
  ownerSession;

  /** @type {string | undefined} */
  token;

  /**
   * Remote-signed native tool grant relayed to native dispatch hosts. Frozen
   * with the gate: like the role contract it cannot change for the gate's
   * lifetime, and it is never enumerable so option spreads and JSON cannot
   * leak it.
   * @type {Readonly<{ token: string, grantId: string, expiresAt: number | null }> | null}
   */
  nativeToolGrant;

  /** @type {boolean} */
  disposed;

  /** @type {Record<string, any> | null} */
  binding;

  /** @param {McpGateOptions} [options] */
  constructor({
    id,
    role,
    providerName,
    token,
    claims,
    contractBootConfig,
    remoteToolSurface = null,
    nativeToolGrant = null,
    operatorDisabledTools = null,
    owner,
    ownerSession,
    callerTools = [],
    callerToolTimeoutMs = null,
  } = {}) {
    if (!id) throw new TypeError("McpGate requires an id");
    if (!role) throw new TypeError("McpGate requires a role");
    if (!token) throw new TypeError("McpGate requires an OAuth token");
    if (!owner || typeof owner.attachAgentSession !== "function") {
      throw new TypeError("McpGate requires an MCP owner with Agent attachment support");
    }
    if (!ownerSession?.sessionId) throw new TypeError("McpGate requires a registered owner session");

    const gateId = String(id);
    const gateRole = String(role).trim().toLowerCase();
    const gateProvider = String(providerName || "").trim().toLowerCase();
    const frozenClaims = freezeJson(claims);
    const frozenContract = freezeJson(contractBootConfig);
    const frozenSurface = remoteToolSurface ? freezeJson(remoteToolSurface) : null;
    const grantToken = String(nativeToolGrant?.token || "").trim();
    const frozenGrant = grantToken
      ? Object.freeze({
          token: grantToken,
          grantId: String(nativeToolGrant?.grantId || ""),
          expiresAt: Number.isFinite(Number(nativeToolGrant?.expiresAt)) ? Number(nativeToolGrant.expiresAt) : null,
        })
      : null;
    const frozenDisabled = Object.freeze({
      tools: Object.freeze([...new Set([...(operatorDisabledTools?.tools || [])].map(String))].sort()),
      atlas: Object.freeze([...new Set([...(operatorDisabledTools?.atlas || [])].map(String))].sort()),
    });
    const frozenOwnerSession = Object.freeze({
      sessionId: ownerSession.sessionId,
      ownerBootId: ownerSession.bootId || ownerSession.ownerBootId || null,
      ownerTransport: ownerSession.transport || ownerSession.ownerTransport || null,
      agentOwned: true,
      gateId,
    });
    Object.defineProperties(this, {
      id: { value: gateId, enumerable: true, configurable: false, writable: false },
      role: { value: gateRole, enumerable: true, configurable: false, writable: false },
      providerName: { value: gateProvider, enumerable: true, configurable: false, writable: false },
      claims: { value: frozenClaims, enumerable: true, configurable: false, writable: false },
      contractBootConfig: { value: frozenContract, enumerable: true, configurable: false, writable: false },
      remoteToolSurface: { value: frozenSurface, enumerable: true, configurable: false, writable: false },
      operatorDisabledTools: { value: frozenDisabled, enumerable: false, configurable: false, writable: false },
      owner: { value: owner, enumerable: false, configurable: false, writable: false },
      ownerSession: { value: frozenOwnerSession, enumerable: true, configurable: false, writable: false },
      token: {
        get: () => gateTokens.get(this),
        enumerable: false,
        configurable: false,
      },
      nativeToolGrant: {
        get: () => gateGrants.get(this) || null,
        enumerable: false,
        configurable: false,
      },
      disposed: {
        get: () => gateState.get(this)?.disposed !== false,
        enumerable: true,
        configurable: false,
      },
      binding: {
        get: () => gateState.get(this)?.binding || null,
        enumerable: true,
        configurable: false,
      },
    });
    gateTokens.set(this, String(token));
    if (frozenGrant) gateGrants.set(this, frozenGrant);
    gateState.set(this, {
      disposed: false, binding: null,
      // Signed into the grant at mint, so fixed for the gate's life.
      callerTools: new Map(callerTools.map((tool) => [tool.id, Object.freeze({ ...tool })])),
      callerHandler: null, callerTerminalListeners: new Set(), endedBy: null,
      callerToolTimeoutMs: Number.isSafeInteger(callerToolTimeoutMs) && callerToolTimeoutMs > 0 ? callerToolTimeoutMs : null,
    });
  }

  /** Grant ids of the caller-owned tools this gate carries. */
  get callerToolIds() {
    return [...gateState.get(this).callerTools.keys()];
  }

  /**
   * How long the caller lets one of its tools run, or null for the default
   * deadline. A provider's MCP client must wait at least this long.
   */
  get callerToolTimeoutMs() {
    return gateState.get(this).callerToolTimeoutMs;
  }

  /**
   * Answer this gate's caller-owned tools in this process. One handler serves
   * at a time; serve another between dispatches. A returned value is the tool
   * result (a string as text, anything else as JSON, or callerToolContent for
   * images); a thrown error is a tool error the model reads and continues past.
   * `signal` aborts when the provider stops waiting for this call (its deadline
   * passed or the dispatch ended): whatever the handler returns after that never
   * reaches the model. `toolCallId` is the provider's id for the call. It is
   * unique only within one dispatch (the native gateway counts from 1 in
   * each), so a handler that keys work by it must add its own dispatch nonce.
   * @param {(name: string, args: Record<string, any>, context: { signal: AbortSignal | null, toolCallId: string | null }) => any} handler
   */
  serveCallerTools(handler) {
    if (typeof handler !== "function") throw new TypeError("serveCallerTools requires a handler");
    if (this.disposed) throw gateError("POSSE_MCP_GATE_DISPOSED", "MCP gate has been disposed");
    const state = gateState.get(this);
    state.callerHandler = handler;
    return () => {
      if (state.callerHandler !== handler) return false;
      state.callerHandler = null;
      return true;
    };
  }

  /**
   * Hear each successful call of a caller tool declared terminal, once its
   * result has been handed back toward the provider.
   * @param {(call: { name: string, arguments: Record<string, any>, result: any }) => void} listener
   */
  onCallerTerminal(listener) {
    const listeners = gateState.get(this).callerTerminalListeners;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async #callCallerTool(id, args, signal, toolCallId) {
    if (this.disposed) throw gateError("POSSE_MCP_GATE_DISPOSED", "MCP gate has been disposed");
    if (!this.binding) throw gateError("POSSE_MCP_GATE_ATTACHMENT_MISSING", "MCP gate has no active Job attachment");
    const state = gateState.get(this);
    const tool = state.callerTools.get(id);
    if (!tool) return callerToolErrorResult(`Tool ${id} is not issued on this gate.`);
    const handler = state.callerHandler;
    if (!handler) return callerToolErrorResult(`Tool ${tool.name} is unavailable right now. No tool ran.`);
    if (state.endedBy === handler) return callerToolErrorResult("Your turn has already ended. No tool ran.");
    if (signal?.aborted) return callerToolErrorResult(`Tool ${tool.name} was cancelled before it ran. No tool ran.`);
    let value;
    try {
      value = await handler(tool.name, args, { signal: signal || null, toolCallId: typeof toolCallId === "string" && toolCallId ? toolCallId : null });
    } catch (error) {
      return callerToolErrorResult(error);
    }
    const result = callerToolResult(value);
    // A result the provider stopped waiting for never reaches the model, so it
    // cannot end the model's turn.
    if (tool.terminal && !signal?.aborted) {
      state.endedBy = handler;
      result.content.push({ type: "text", text: "This call ends your turn. Reply with one short line and make no further tool calls." });
      const call = Object.freeze({ name: tool.name, arguments: args, result: value });
      setImmediate(() => {
        for (const listener of [...state.callerTerminalListeners]) {
          try { listener(call); } catch { /* a terminal notice is best effort */ }
        }
      });
    }
    return result;
  }

  // The owner lists the Remote-issued tools; the caller's own ride after them.
  #withCallerTools(request, message) {
    const tools = message?.result?.tools;
    const callerTools = gateState.get(this).callerTools;
    if (request?.method !== "tools/list" || !Array.isArray(tools) || callerTools.size === 0 || message.result.nextCursor) return message;
    const listed = new Set(tools.map((tool) => tool?.name));
    return { ...message, result: { ...message.result, tools: [...tools, ...[...callerTools.values()]
      .filter((tool) => !listed.has(tool.id))
      .map((tool) => ({ name: tool.id, description: tool.description, inputSchema: JSON.parse(JSON.stringify(tool.inputSchema)),
        ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}) }))] } };
  }

  /** @param {{ role?: string, providerName?: string | null, coordinationChild?: boolean | null }} [request] */
  assertCompatible({ role, providerName = null, coordinationChild = null } = {}) {
    const requestedRole = String(role || "").trim().toLowerCase();
    const requestedProvider = String(providerName || "").trim().toLowerCase();
    if (requestedRole && requestedRole !== this.role) {
      throw gateError("POSSE_MCP_GATE_ROLE_MISMATCH", `MCP gate role ${this.role} cannot attach to ${requestedRole}`);
    }
    if (requestedProvider && this.providerName && requestedProvider !== this.providerName) {
      throw gateError(
        "POSSE_MCP_GATE_PROVIDER_MISMATCH",
        `MCP gate provider ${this.providerName} cannot attach to ${requestedProvider}`,
      );
    }
    if (coordinationChild != null
      && (this.contractBootConfig?.coordinationChild === true) !== (coordinationChild === true)) {
      throw gateError(
        "POSSE_MCP_GATE_COORDINATION_IDENTITY_MISMATCH",
        "MCP gate citation-child identity does not match the requested Agent dispatch",
      );
    }
    if (this.disposed) throw gateError("POSSE_MCP_GATE_DISPOSED", "MCP gate has been disposed");
    return true;
  }

  attachJob(attachment = {}) {
    this.assertCompatible({ role: attachment.role, providerName: attachment.providerName });
    const result = this.owner.attachAgentSession({
      sessionId: this.ownerSession.sessionId,
      token: this.token,
      expectedBootId: this.ownerSession.ownerBootId,
      bootConfig: attachment,
    });
    const { token: rotatedToken, ...publicResult } = result || {};
    if (rotatedToken) gateTokens.set(this, String(rotatedToken));
    gateState.get(this).binding = freezeJson({
      jobId: attachment.jobId ?? null,
      workItemId: attachment.workItemId ?? null,
      attemptId: attachment.attemptId ?? null,
      agentCallId: attachment.agentCallId ?? null,
      cwd: attachment.cwd || "",
    });
    return publicResult;
  }

  assertAttached({ jobId = null, workItemId = null, attemptId = null, agentCallId = null, cwd = null } = {}) {
    if (this.disposed) throw gateError("POSSE_MCP_GATE_DISPOSED", "MCP gate has been disposed");
    if (!this.binding) throw gateError("POSSE_MCP_GATE_ATTACHMENT_MISSING", "MCP gate has no active Job attachment");
    for (const [label, expected] of Object.entries({ jobId, workItemId, attemptId, agentCallId, cwd })) {
      if (expected != null && String(this.binding[label]) !== String(expected)) {
        throw gateError(
          "POSSE_MCP_GATE_ATTACHMENT_MISMATCH",
          `MCP gate ${label} does not match the dispatched Agent attachment`,
        );
      }
    }
    return true;
  }

  detachJob({ reason = "job_release" } = {}) {
    if (this.disposed) return { cleared: false, reason: "disposed" };
    const result = this.owner.detachAgentSession({
      sessionId: this.ownerSession.sessionId,
      token: this.token,
      expectedBootId: this.ownerSession.ownerBootId,
      reason,
    });
    const { token: rotatedToken, ...publicResult } = result || {};
    if (rotatedToken) gateTokens.set(this, String(rotatedToken));
    gateState.get(this).binding = null;
    return publicResult;
  }

  async rpc(message = {}, {
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    livenessTimeoutMs = MCP_OWNER_LIVENESS_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_RPC_MAX_RESPONSE_BYTES,
    signal = null,
    delegatedEvidence = false,
    preflight = false,
  } = {}) {
    if (this.disposed) throw gateError("POSSE_MCP_GATE_DISPOSED", "MCP gate has been disposed");
    if (!this.binding) throw gateError("POSSE_MCP_GATE_ATTACHMENT_MISSING", "MCP gate has no active Job attachment");
    if (signal?.aborted) {
      throw gateError("POSSE_MCP_GATE_ABORTED", "MCP gate request was aborted");
    }
    const endpoint = this.owner.endpoint();
    const body = JSON.stringify({
      token: this.token,
      message,
      ...(delegatedEvidence === true ? { delegatedEvidence: true } : {}),
      ...(preflight === true ? { preflight: true } : {}),
    });
    const payload = await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let livenessTimer = null;
      let request = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (livenessTimer) clearTimeout(livenessTimer);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const fail = (error) => settle(reject, error);
      const onAbort = () => {
        const error = gateError("POSSE_MCP_GATE_ABORTED", "MCP gate request was aborted");
        request?.destroy(error);
        fail(error);
      };
      request = http.request({
        method: "POST",
        socketPath: endpoint.pipePath,
        path: "/v1/mcp/rpc",
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          [MCP_OWNER_PROGRESS_HEADER]: "1",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      }, (response) => {
        const chunks = [];
        let total = 0;
        response.on("error", fail);
        response.on("aborted", () => fail(gateError(
          "POSSE_MCP_GATE_OWNER_ABORTED",
          "MCP owner response was aborted before completion",
        )));
        response.on("data", (chunk) => {
          if (settled) return;
          const bytes = Buffer.from(chunk);
          total += bytes.length;
          if (total > Math.max(1, Number(maxResponseBytes) || DEFAULT_RPC_MAX_RESPONSE_BYTES)) {
            const error = gateError(
              "POSSE_MCP_GATE_RESPONSE_TOO_LARGE",
              `MCP owner response exceeded ${maxResponseBytes} bytes`,
            );
            fail(error);
            response.destroy();
            request.destroy();
            return;
          }
          chunks.push(bytes);
        });
        response.on("end", () => {
          if (settled) return;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            if (response.statusCode !== 200 || parsed?.ok !== true) {
              fail(gateError(
                "POSSE_MCP_GATE_OWNER_REJECTED",
                `MCP owner rejected agent gate request (${response.statusCode || "unknown"}): ${parsed?.error || "unknown"}`,
              ));
              return;
            }
            settle(resolve, parsed);
          } catch (error) {
            fail(error);
          }
        });
      });
      const refreshLiveness = () => {
        if (settled) return;
        if (livenessTimer) clearTimeout(livenessTimer);
        livenessTimer = setTimeout(() => {
          const error = gateError("POSSE_MCP_GATE_TIMEOUT", "MCP owner stopped responding");
          fail(error);
          request.destroy(error);
        }, Math.max(1, Number(livenessTimeoutMs) || MCP_OWNER_LIVENESS_TIMEOUT_MS));
        livenessTimer.unref?.();
      };
      request.on("information", info => { if (info.statusCode === 102) refreshLiveness(); });
      refreshLiveness();
      request.on("error", fail);
      const boundedTimeoutMs = Math.max(1, Number(timeoutMs) || DEFAULT_RPC_TIMEOUT_MS);
      timer = setTimeout(() => {
        const error = gateError(
          "POSSE_MCP_GATE_TIMEOUT",
          `MCP gate request timed out after ${boundedTimeoutMs}ms`,
        );
        request.destroy(error);
        fail(error);
      }, boundedTimeoutMs);
      timer.unref?.();
      signal?.addEventListener?.("abort", onAbort, { once: true });
      request.end(body);
    });
    if (payload?.terminalHandoffReceipt === true) {
      setImmediate(() => {
        void this.rpc({
          jsonrpc: "2.0",
          method: AGENT_HANDOFF_RECEIPT_NOTIFICATION,
          params: {},
        }, { timeoutMs: 5000 }).catch(() => {});
      });
    }
    return this.#withCallerTools(message, payload?.message || null);
  }

  async callToolResult(name, args = {}, rpcOptions = {}) {
    if (isCallerToolId(name)) return await this.#callCallerTool(name, args && typeof args === "object" ? args : {}, rpcOptions?.signal, rpcOptions?.toolCallId);
    const message = await this.rpc({
      jsonrpc: "2.0",
      id: `agent-gate-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      method: "tools/call",
      params: {
        name: rpcToolName(name),
        arguments: args && typeof args === "object" ? args : {},
      },
    }, rpcOptions);
    return resultEnvelope(message);
  }

  async callTool(name, args = {}, rpcOptions = {}) {
    const result = await this.callToolResult(name, args, rpcOptions);
    return resultText({ result });
  }

  dispose({ reason = "agent_disposed" } = {}) {
    if (this.disposed) return { released: false, reason: "already_disposed" };
    const state = gateState.get(this);
    state.disposed = true;
    state.binding = null;
    return this.owner.unregisterSession({
      sessionId: this.ownerSession.sessionId,
      token: this.token,
      expectedBootId: this.ownerSession.ownerBootId,
      reason,
      context: { gateId: this.id, role: this.role, provider: this.providerName },
    });
  }
}
