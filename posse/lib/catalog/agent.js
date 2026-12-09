import { REASONING_EFFORTS } from "./model.js";

export const AGENT_DEFINITION_SCHEMA = "bossy.agent.v1";
export const AGENT_NO_TOOLS_PROFILE = "agent_no_tools";
export const AGENT_TURN_PROTOCOL = "bossy.agent_turn.v1";
// Caller-owned chats share provider dispatch without inheriting agent tools.
export const AGENT_DISPATCH_PROTOCOL = "posse.agent_dispatch.v1";
export const AGENT_INPUT_IMAGES = Object.freeze({ maxCount: 4, maxBase64Chars: 262144,
  mimeTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"], providers: ["codex", "openai", "anthropic", "grok"] });
export const AGENT_DISPATCH_PROTOCOL_ERROR = "agent_protocol_error";
export const AGENT_DEFINITION_MAX_BYTES = 256 * 1024;
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const AGENT_SESSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
// A conversation keeps the tool requests and results of its latest turns, up
// to this much serialized JSON, so a later turn sees what earlier ones read
// and did. Older turns keep only their text. Bounded by the owner's 1 MiB
// request limit, which a turn's exchange crosses on completion.
export const AGENT_SESSION_TOOL_HISTORY_MAX_CHARS = 160_000;
// `general` is accepted as a legacy on-disk value. New definitions default to
// sandbox and make broader host reach explicit.
export const AGENT_SCOPE_KINDS = Object.freeze(["sandbox", "folder", "repository", "global", "general"]);
export const AGENT_WRITE_MODES = Object.freeze(["confirm", "allow", "deny"]);
export const AGENT_LIMITS = Object.freeze({
  turns: 1_000_000,
  calls: 1_000_000,
  spend_usd: 100,
  wall_seconds: 3600,
});
// Optional limits: a definition that omits one keeps its prior digest.
// idle_minutes ends a chat conversation after that long without a turn.
export const AGENT_OPTIONAL_LIMITS = Object.freeze({
  idle_minutes: 90 * 24 * 60,
});

export const AGENT_DEFINITION_FIELDS = Object.freeze([
  "schema", "name", "description", "prompt", "model", "scope", "tools",
  "skills", "autonomy", "limits", "reasoning_effort",
]);

export const AGENT_DEFAULTS = Object.freeze({
  model: "sonnet",
  scope: Object.freeze({ kind: "sandbox" }),
  autonomy: Object.freeze({ write_tools: "confirm" }),
  limits: Object.freeze({ turns: 20_000, calls: 10_000, spend_usd: 2, wall_seconds: 1800 }),
});

export const AGENT_REASONING_EFFORTS = REASONING_EFFORTS;
