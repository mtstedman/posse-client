// @ts-check
//
// Caller-owned tools ride an agent gate beside its Remote-issued tools. The
// caller declares them when it mints the gate, Remote signs their ids into the
// native tool grant (`tools.caller.<name>`), and every call is answered in the
// caller's own process by the handler it serves on the gate. Nothing native
// executes them; the grant only lets the provider see and call them.

import { mcpContentResult, asMcpContentResult } from "./mcp-content-result.js";
import { CLAUDE_NATIVE_MCP_SERVER } from "../../../catalog/binary.js";
import { EXPERIMENT_AGENT_ROLE_VALUES } from "../../../catalog/experiment-roles.js";

export const CALLER_TOOL_ID_PREFIX = "tools.caller.";
// Remote's surface names a caller tool without its suite.
export const CALLER_TOOL_SURFACE_PREFIX = "caller.";
export const CALLER_TOOLS_MAX = 64;
// The longest name each provider exposes a caller tool under, prefix
// included. Codex calls `tools.caller.a.b` as `tools_caller_a_b` inside its
// `mcp__posse` namespace, and posse-remote refuses an issued Codex tool id
// over 64 characters. Claude Code calls it `mcp__posse__tools_caller_a_b` and
// silently drops an MCP tool whose full name is longer than 128 characters
// (checked live on Claude Code 2.1.345: 127 listed, 129 dropped).
const CALLER_TOOL_PROVIDER_NAME_LIMITS = Object.freeze([
  { provider: "codex", prefix: "", max: 64 },
  { provider: "claude", prefix: `mcp__${CLAUDE_NATIVE_MCP_SERVER}__`, max: 128 },
]);
const CALLER_TOOL_PROVIDER_NAME_PREFIX = "tools_caller_";
// The longest caller tool name every provider can carry (51: Codex binds).
export const CALLER_TOOL_NAME_MAX_CHARS = Math.min(...CALLER_TOOL_PROVIDER_NAME_LIMITS
  .map(limit => limit.max - limit.prefix.length - CALLER_TOOL_PROVIDER_NAME_PREFIX.length));
const CALLER_TOOL_RENAME_HINT = `Rename the tool: a name may have at most ${CALLER_TOOL_NAME_MAX_CHARS} characters, `
  + "and two names must still differ once characters other than letters, digits, _ and . become _.";
const CALLER_TOOL_DESCRIPTION_MAX_CHARS = 16 * 1024;
const SEGMENT = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
// Remote signs caller tools for these roles only.
const CALLER_TOOL_ROLES = new Set(["agent", ...EXPERIMENT_AGENT_ROLE_VALUES]);

/** @param {unknown} role */
export function callerToolsAllowedForRole(role) {
  return CALLER_TOOL_ROLES.has(String(role || ""));
}

function callerToolError(message) {
  return Object.assign(new Error(message), { code: "POSSE_CALLER_TOOL_INVALID" });
}

/**
 * The provider-safe form of a caller's tool name: dot-separated segments of
 * letters, digits and single inner underscores. Anything else becomes "_".
 * @param {unknown} name
 */
export function normalizeCallerToolName(name) {
  const raw = String(name ?? "").trim();
  const normalized = raw.split(".")
    .map(segment => segment.replace(/[^A-Za-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, ""))
    .filter(Boolean)
    .join(".");
  if (!normalized || !normalized.split(".").every(segment => SEGMENT.test(segment))) {
    throw callerToolError(`Caller tool name ${JSON.stringify(raw)} has no usable characters`);
  }
  const providerName = `${CALLER_TOOL_PROVIDER_NAME_PREFIX}${normalized.replaceAll(".", "_")}`;
  for (const limit of CALLER_TOOL_PROVIDER_NAME_LIMITS) {
    const exposed = `${limit.prefix}${providerName}`;
    if (exposed.length > limit.max) {
      throw callerToolError(`Tool name ${raw} is too long: ${limit.provider} would call it ${exposed}, `
        + `${exposed.length} characters, over its limit of ${limit.max}`);
    }
  }
  return normalized;
}

/** @param {unknown} name */
export function callerToolId(name) {
  return `${CALLER_TOOL_ID_PREFIX}${normalizeCallerToolName(name)}`;
}

/** @param {unknown} id */
export function isCallerToolId(id) {
  return typeof id === "string" && id.startsWith(CALLER_TOOL_ID_PREFIX);
}

/**
 * Why these names cannot be caller tools on one gate, or null when they can:
 * a name with no usable characters, one too long for a provider, or two that
 * a provider would call by the same name, each with a hint to rename it. For
 * checking a definition before anything is minted.
 * @param {Iterable<unknown>} names
 * @returns {string | null}
 */
export function callerToolNamesProblem(names) {
  const seen = new Map();
  for (const name of names) {
    let id;
    try { id = callerToolId(name); } catch (error) { return `${/** @type {Error} */ (error).message}. ${CALLER_TOOL_RENAME_HINT}`; }
    const providerName = id.replaceAll(".", "_");
    if (seen.has(providerName)) return `Tool names ${seen.get(providerName)} and ${String(name)} would have the same provider name ${providerName}. ${CALLER_TOOL_RENAME_HINT}`;
    seen.set(providerName, String(name));
  }
  return null;
}

/**
 * Validate a caller's declarations once, at mint. Two names that normalize to
 * the same provider name are refused rather than silently merged. A tool
 * declared `readOnly` is listed with MCP's readOnlyHint, which lets a client
 * such as Claude Code run several of its calls side by side.
 * @param {Array<{ name: string, description?: string, parameters?: Record<string, any>, terminal?: boolean, readOnly?: boolean }>} tools
 */
export function prepareCallerTools(tools = []) {
  if (!Array.isArray(tools)) throw callerToolError("callerTools must be a list");
  if (tools.length > CALLER_TOOLS_MAX) throw callerToolError(`A gate carries at most ${CALLER_TOOLS_MAX} caller tools`);
  const prepared = new Map();
  const providerNames = new Set();
  for (const tool of tools) {
    const name = String(tool?.name || "").trim();
    const id = callerToolId(name);
    const providerName = id.replaceAll(".", "_");
    if (prepared.has(id) || providerNames.has(providerName)) throw callerToolError(`Caller tool ${name} collides with another caller tool`);
    const description = String(tool?.description || "");
    if (description.length > CALLER_TOOL_DESCRIPTION_MAX_CHARS) throw callerToolError(`Caller tool ${name} has an oversized description`);
    const parameters = tool?.parameters ?? { type: "object" };
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || parameters.type !== "object") {
      throw callerToolError(`Caller tool ${name} parameters must be a JSON object schema`);
    }
    providerNames.add(providerName);
    prepared.set(id, Object.freeze({
      id, name, description,
      inputSchema: JSON.parse(JSON.stringify(parameters)),
      terminal: tool?.terminal === true,
      ...(tool?.readOnly === true ? { readOnly: true } : {}),
    }));
  }
  return [...prepared.values()];
}

/** @param {unknown} name */
function isCallerSurfaceEntry(name) {
  const value = String(name ?? "");
  return value.startsWith(CALLER_TOOL_SURFACE_PREFIX) || value.startsWith(CALLER_TOOL_ID_PREFIX);
}

/**
 * Remote's surface with its caller-tool entries removed: those are answered
 * by the caller, so the role's own projection and gateway never see them.
 * @template T
 * @param {T} surface
 * @returns {T}
 */
export function withoutCallerToolSurface(surface) {
  if (!surface || typeof surface !== "object") return surface;
  const out = /** @type {Record<string, any>} */ ({ .../** @type {any} */ (surface) });
  for (const key of ["tool_surface", "tools"]) {
    if (Array.isArray(out[key])) {
      out[key] = out[key].filter((entry) => !isCallerSurfaceEntry(typeof entry === "string" ? entry : entry?.name));
    }
  }
  return /** @type {T} */ (out);
}

/** The names Remote is asked to sign, in its surface form. */
export function callerToolSurfaceNames(prepared = []) {
  return prepared.map(tool => tool.id.slice(CALLER_TOOL_ID_PREFIX.length));
}

/**
 * Explicit MCP content from a caller handler, for results that are not plain
 * text: `callerToolContent([{ type: "text", text }, { type: "image", data, mimeType }])`.
 * @param {Array<Record<string, any>>} content
 */
export function callerToolContent(content = []) {
  const blocks = (Array.isArray(content) ? content : []).filter(block => block && typeof block === "object");
  const text = blocks.filter(block => block.type === "text").map(block => String(block.text ?? "")).join("\n");
  return mcpContentResult(text, blocks.filter(block => block.type !== "text"));
}

/**
 * A handler's return value as an MCP tool result. A string is its own text;
 * any other value is sent as JSON.
 * @param {unknown} value
 */
export function callerToolResult(value) {
  const content = asMcpContentResult(value);
  if (content) {
    return { isError: false, content: [...(content.text ? [{ type: "text", text: content.text }] : []), ...content.content] };
  }
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return { isError: false, content: [{ type: "text", text: text ?? "null" }] };
}

/** A refusal or failure the model reads as a tool error and continues past. */
export function callerToolErrorResult(error) {
  const message = error instanceof Error ? error.message : String(error ?? "Tool failed");
  return { isError: true, content: [{ type: "text", text: message || "Tool failed" }] };
}
