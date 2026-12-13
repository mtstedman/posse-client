// @ts-check
import { ATLAS_MUTATION_PATH_FIELDS } from "./tools/filesystem-mutations.js";
import { IMAGE_GENERATION_TIMEOUT_MS } from "./artifact.js";
import { SUB_AGENT_LIMITS } from "./sub-agent.js";
import { FINAL_REVIEW_TIMEOUT_MS } from "./final-review.js";
import { ENVIRONMENT_SETUP_LIVE_MAX_MS } from "./tools/environment-setup.js";

export const MCP_SESSION_RELEASED_NOTIFICATION = "posse/sessionReleased";
// Sent by an owner-hot child when a call parks on a human answer. The owner
// frees its serial slot for other sessions; the answer arrives later under the
// same request id.
export const MCP_REQUEST_DEFERRED_NOTIFICATION = "posse/requestDeferred";
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const POSSE_MCP_GATEWAY_SERVER_NAME = "posse-gateway";
export const POSSE_MCP_GATEWAY_SERVER_INFO_NAME = "posse-gateway-mcp";
export const POSSE_MCP_GATEWAY_TRANSPORT = "mcp-gateway";

export const MCP_OAUTH_ISSUER = "posse";
export const MCP_OAUTH_AUDIENCE = "posse-mcp-gateway";
export const MCP_OAUTH_TOKEN_TYPE = "posse.mcp.oauth.v1";
export const DEFAULT_MCP_OAUTH_TTL_SECONDS = 8 * 60 * 60;

// One scoped typecheck can run for 180 seconds; suites compose several checks.
// Queue residence is not execution time. Transport clients allow the owner's
// active watchdog and its recovery grace to finish before timing out.
export const MCP_REQUEST_TIMEOUT_MS = 210000;
export const MCP_COMPOSED_CHECK_TIMEOUT_MS = 30 * 60 * 1000;
export const MCP_TRANSPORT_TIMEOUT_MS = 2 * MCP_COMPOSED_CHECK_TIMEOUT_MS + 30000;
export const MCP_OWNER_LIVENESS_TIMEOUT_MS = 30000;

// Every provider's MCP client bounds each tool call with its own timeout
// (Codex `tool_timeout_sec`, default 60 s; Claude Code per-server `timeout`
// plus a 30-minute stdio idle default). The owner may legitimately run some
// tools far longer than any of those defaults, so each adapter must raise its
// client's per-call deadline to at least what the issued surface can run.
// The classes below are the single registration of those bounds; adapters
// derive their client configuration from `mcpClientToolDeadlineMs`, never
// from provider-specific constants.
export const MCP_TOOL_DEADLINE_CLASSES = Object.freeze({
  DEFAULT: "default",
  COMPOSED_CHECK: "composed_check",
  LIVE_WAIT: "live_wait",
  CITATION_CHILD: "citation_child",
  AGENT_DISPATCH: "agent_dispatch",
  IMAGE_GENERATION: "image_generation",
  // Declared tests plus a reviewer agent call, run before the result returns.
  FINAL_REVIEW: "final_review",
  // A human approval, then the approved installers, in one call.
  ENVIRONMENT_SETUP: "environment_setup",
  // A caller-owned tool (`tools.caller.*`), bounded by the caller that serves it.
  CALLER: "caller",
});

// A live scope request parks the tool call on a human answer. The queue's
// wait plus exemption slack (`scope-expansion.js`) must stay inside this bound;
// a test pins that relationship.
export const MCP_LIVE_SCOPE_WAIT_DEADLINE_MS = ENVIRONMENT_SETUP_LIVE_MAX_MS;

export const MCP_TOOL_DEADLINE_MS = Object.freeze({
  [MCP_TOOL_DEADLINE_CLASSES.DEFAULT]: MCP_REQUEST_TIMEOUT_MS,
  [MCP_TOOL_DEADLINE_CLASSES.COMPOSED_CHECK]: MCP_COMPOSED_CHECK_TIMEOUT_MS,
  [MCP_TOOL_DEADLINE_CLASSES.LIVE_WAIT]: MCP_LIVE_SCOPE_WAIT_DEADLINE_MS,
  [MCP_TOOL_DEADLINE_CLASSES.CITATION_CHILD]: SUB_AGENT_LIMITS.maxTimeoutMs,
  // The generation request and the download of its result are bounded
  // separately.
  [MCP_TOOL_DEADLINE_CLASSES.IMAGE_GENERATION]: 2 * IMAGE_GENERATION_TIMEOUT_MS,
  [MCP_TOOL_DEADLINE_CLASSES.FINAL_REVIEW]: FINAL_REVIEW_TIMEOUT_MS,
  [MCP_TOOL_DEADLINE_CLASSES.ENVIRONMENT_SETUP]: ENVIRONMENT_SETUP_LIVE_MAX_MS,
  // Without the caller's own bound a caller tool takes the default.
  [MCP_TOOL_DEADLINE_CLASSES.CALLER]: MCP_REQUEST_TIMEOUT_MS,
});

export const MCP_TOOL_DEADLINE_CLASS_BY_TOOL = Object.freeze({
  run_scoped_checks: MCP_TOOL_DEADLINE_CLASSES.COMPOSED_CHECK,
  run_unit_test: MCP_TOOL_DEADLINE_CLASSES.COMPOSED_CHECK,
  request_scope: MCP_TOOL_DEADLINE_CLASSES.LIVE_WAIT,
  // Mutations can park on exactly the same human scope approval.
  ...Object.fromEntries(Object.keys(ATLAS_MUTATION_PATH_FIELDS).map(name => [name, MCP_TOOL_DEADLINE_CLASSES.LIVE_WAIT])),
  sub_agent: MCP_TOOL_DEADLINE_CLASSES.CITATION_CHILD,
  dispatch_agent: MCP_TOOL_DEADLINE_CLASSES.AGENT_DISPATCH,
  generate_image: MCP_TOOL_DEADLINE_CLASSES.IMAGE_GENERATION,
  image_tools: MCP_TOOL_DEADLINE_CLASSES.IMAGE_GENERATION,
  video_tools: MCP_TOOL_DEADLINE_CLASSES.IMAGE_GENERATION,
  generate_video: MCP_TOOL_DEADLINE_CLASSES.IMAGE_GENERATION,
  final_review: MCP_TOOL_DEADLINE_CLASSES.FINAL_REVIEW,
  request_clarification: MCP_TOOL_DEADLINE_CLASSES.ENVIRONMENT_SETUP,
  setup_environment: MCP_TOOL_DEADLINE_CLASSES.ENVIRONMENT_SETUP,
  install_dependencies: MCP_TOOL_DEADLINE_CLASSES.ENVIRONMENT_SETUP,
  setup_database: MCP_TOOL_DEADLINE_CLASSES.ENVIRONMENT_SETUP,
});

// Headroom for owner scheduling and result transfer on top of the owner's own
// bound; not applied to agent dispatch, whose policy already reserves its
// return margin below the transport deadline.
export const MCP_TOOL_DEADLINE_MARGIN_MS = 30_000;
// No client deadline may exceed what the shim transport itself allows.
export const MCP_CLIENT_TOOL_DEADLINE_CAP_MS = MCP_TRANSPORT_TIMEOUT_MS - 1000;

export function mcpToolDeadlineClass(toolName) {
  const raw = String(toolName || "").trim();
  const bare = raw.replace(/^tools[._]/u, "");
  if (/^caller[._]/u.test(bare)) return MCP_TOOL_DEADLINE_CLASSES.CALLER;
  return MCP_TOOL_DEADLINE_CLASS_BY_TOOL[bare] || MCP_TOOL_DEADLINE_CLASSES.DEFAULT;
}

/**
 * The per-call deadline a provider's MCP client must allow for a server that
 * exposes `toolNames`: the longest bound among the issued tools, plus margin,
 * capped at the transport deadline. Atlas actions and unknown tools take the
 * default class. `agentDispatchTimeoutMs` is the dispatch gate's configured
 * tool timeout; when absent, an issued dispatch tool counts as default.
 * `callerToolTimeoutMs` is how long the caller itself lets one of its own
 * tools run (`tools.caller.*`); when absent they count as default.
 */
export function mcpClientToolDeadlineMs(toolNames = [], { agentDispatchTimeoutMs = null, callerToolTimeoutMs = null, marginMs = MCP_TOOL_DEADLINE_MARGIN_MS } = {}) {
  const names = Array.isArray(toolNames) ? toolNames : [];
  const fallback = MCP_TOOL_DEADLINE_MS[MCP_TOOL_DEADLINE_CLASSES.DEFAULT] + marginMs;
  // A server's deadline is the longest bound among its own tools. A server
  // that exposes only agent dispatch takes the gate timeout exactly.
  let deadline = names.length === 0 ? fallback : 0;
  for (const name of names) {
    const cls = mcpToolDeadlineClass(name);
    const bound = cls === MCP_TOOL_DEADLINE_CLASSES.AGENT_DISPATCH
      ? (Number(agentDispatchTimeoutMs) > 0 ? Number(agentDispatchTimeoutMs) : fallback)
      : cls === MCP_TOOL_DEADLINE_CLASSES.CALLER
        ? (Number(callerToolTimeoutMs) > 0 ? Number(callerToolTimeoutMs) + marginMs : fallback)
        : MCP_TOOL_DEADLINE_MS[cls] + marginMs;
    if (bound > deadline) deadline = bound;
  }
  return Math.min(Math.ceil(deadline), MCP_CLIENT_TOOL_DEADLINE_CAP_MS);
}

export function mcpClientToolDeadlineSec(toolNames = [], options = {}) {
  return Math.ceil(mcpClientToolDeadlineMs(toolNames, options) / 1000);
}
export const MCP_OWNER_HEARTBEAT_INTERVAL_MS = 5000;
export const MCP_OWNER_PROGRESS_HEADER = "x-posse-owner-progress";
export const MCP_CONTROL_METHODS = Object.freeze([
  "initialize", "notifications/initialized", "tools/list", "ping",
  "resources/list", "resources/templates/list",
]);

// Native tools whose successful result is the agent call's terminal report.
export const MCP_TERMINAL_HANDOFF_TOOLS = Object.freeze([
  "agent_handoff",
  "web_research_handoff",
]);

export const MCP_CONCURRENT_ATLAS_ACTIONS = Object.freeze([
  "action.search",
  "repo.status",
  "repo.overview",
  "repo.quality",
  "buffer.status",
  "symbol.search",
  "symbol.card",
  "symbol.overview",
  "symbol.callers",
  "symbol.get",
  "tree.overview",
  "tree.branch",
  "tree.scope",
  "tree.expand",
  "slice.build",
  "edit.plan",
  "code.skeleton",
  "code.lens",
  "code.window",
  "code.survey",
  "code.structure",
  "code.db",
  "context.summary",
  "review.delta",
  "review.analyze",
  "review.risk",
  "file.read",
  "policy.get",
  "usage.stats",
]);

// Owner transport admission and Atlas argument ceilings.
export const MCP_OWNER_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const MCP_JSONL_STDOUT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
export const MCP_FRAME_TOO_LARGE_CODE = "POSSE_MCP_FRAME_TOO_LARGE";
export const MCP_ATLAS_SOFT_CAP_FIELDS = Object.freeze(["identifiersToFind", "symbols", "paths"]);
