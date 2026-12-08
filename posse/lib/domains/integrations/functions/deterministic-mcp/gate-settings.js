import { getAccountSetting } from "../../../settings/functions/account-settings.js";
import {
  RESEARCH_SYNTHESIS_MAX_PHYSICAL_CALLS,
  researchSynthesisPolicySnapshot,
  validateResearchSynthesisPhysicalCallCeiling,
} from "./research-synthesis.js";

export const ATLAS_TOOL_GATE_SETTING = "atlas_tool_gate_enabled";
export const ATLAS_TOOL_GATE_DEFAULT = false;
export const ATLAS_CODE_LENS_CALLABLE_SETTING = "atlas_code_lens_callable";
export const ATLAS_CODE_LENS_CALLABLE_DEFAULT = true;

function parseBoolean(value, fallback = false) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return fallback;
}

export function resolveAtlasToolGateEnabled() {
  // Compatibility projection for providers and handoff packets. Native reads
  // no longer require ATLAS discovery, regardless of legacy account values.
  return ATLAS_TOOL_GATE_DEFAULT;
}

export const ATLAS_GATEWAY_DEDUP_ADVERTISE_SETTING = "atlas_gateway_dedup_advertise";
export const ATLAS_GATEWAY_DEDUP_ADVERTISE_DEFAULT = false;

export const ATLAS_RESEARCHER_SCHEMA_DIET_SETTING = "atlas_researcher_schema_diet";
export const ATLAS_RESEARCHER_SCHEMA_DIET_DEFAULT = true;
export const ATLAS_RESEARCH_RUNTIME_GUIDANCE_SETTING = "atlas_research_runtime_guidance";
export const ATLAS_RESEARCH_RUNTIME_GUIDANCE_DEFAULT = true;

export function resolveAtlasResearcherSchemaDiet() {
  try {
    return parseBoolean(
      getAccountSetting(ATLAS_RESEARCHER_SCHEMA_DIET_SETTING),
      ATLAS_RESEARCHER_SCHEMA_DIET_DEFAULT,
    );
  } catch {
    return ATLAS_RESEARCHER_SCHEMA_DIET_DEFAULT;
  }
}

export function resolveAtlasResearchRuntimeGuidance() {
  try {
    return parseBoolean(
      getAccountSetting(ATLAS_RESEARCH_RUNTIME_GUIDANCE_SETTING),
      ATLAS_RESEARCH_RUNTIME_GUIDANCE_DEFAULT,
    );
  } catch {
    return ATLAS_RESEARCH_RUNTIME_GUIDANCE_DEFAULT;
  }
}

// L5a (TOKEN-LEVERS-PLAN): on the owner-hot gateway path the four ATLAS gateway
// wrappers (query/code/repo/agent) are advertised alongside the individual
// per-action tools they route to — the same surface twice. When enabled, drop
// the gateway wrappers from the advertised tools/list; all dispatch code stays,
// so remote-issued gateway calls still route. Default OFF (gateways advertised).
export function resolveAtlasGatewayDedupAdvertise() {
  try {
    return parseBoolean(getAccountSetting(ATLAS_GATEWAY_DEDUP_ADVERTISE_SETTING), ATLAS_GATEWAY_DEDUP_ADVERTISE_DEFAULT);
  } catch {
    return ATLAS_GATEWAY_DEDUP_ADVERTISE_DEFAULT;
  }
}

export const ATLAS_PROSE_DEDUP_SETTING = "atlas_prose_dedup";
export const ATLAS_PROSE_DEDUP_DEFAULT = true;

// L5b (TOKEN-LEVERS-PLAN): runtime handoff prose owns prefetch/fallback policy
// and provider schemas own action-specific semantics. When enabled, the runtime
// role contract keeps route membership and compact cross-tool routing guidance
// instead of repeating those surfaces. Default ON after the Stage 5A adoption;
// explicit off restores the full compatibility contract.
export function resolveAtlasProseDedup() {
  try {
    return parseBoolean(getAccountSetting(ATLAS_PROSE_DEDUP_SETTING), ATLAS_PROSE_DEDUP_DEFAULT);
  } catch {
    return ATLAS_PROSE_DEDUP_DEFAULT;
  }
}

export const ATLAS_TOOLS_DISABLED_SETTING = "atlas_tools_disabled";

// Generic ablation gate: comma/space-separated atlas action names removed
// from newly minted agent contracts (implementation stays available
// internally). Empty (default) disables nothing. code.lens keeps its legacy
// dedicated toggle; both compose.
export function resolveAtlasDisabledTools() {
  try {
    const raw = String(getAccountSetting(ATLAS_TOOLS_DISABLED_SETTING) ?? "").trim();
    if (!raw) return new Set();
    return new Set(raw.split(/[\s,;]+/).map((part) => part.trim().toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

export const AGENT_TOOLS_DISABLED_SETTING = "agent_tools_disabled";
// A contract without its terminal tool cannot finish; these stay issued.
const PROTECTED_AGENT_TOOLS = new Set(["agent_handoff", "sub_agent_next_input"]);

// Testing toggle for every issued tool: comma/space-separated names removed
// from newly minted agent contracts. A plain or `tools.`-prefixed name
// (read, search, list_files) removes a native tool; a dotted or
// `atlas.`-prefixed name (code.lens, atlas.symbol.get) removes an Atlas action.
// A `<role>:` prefix (researcher:tools.read) limits the entry to gates
// minted for that role; unprefixed entries apply to every role. Entries for
// other or unknown roles are ignored. Removing a name from the list
// re-enables the tool. Empty disables nothing. Protected terminal tools stay
// issued whatever the prefix.
// A saved setting that names a tool by the name it had before still hides it.
const RENAMED_NATIVE_TOOLS = Object.freeze({ read_file: "read", search_files: "search" });

export function resolveAgentDisabledTools({ role = null } = {}) {
  const disabled = { tools: new Set(), atlas: new Set() };
  let raw = "";
  try {
    raw = String(getAccountSetting(AGENT_TOOLS_DISABLED_SETTING) ?? "").trim();
  } catch {
    return disabled;
  }
  const targetRole = String(role || "").trim().toLowerCase();
  // Bind "researcher: read" as one scoped entry: split on whitespace
  // alone, the bare name would otherwise apply to every role.
  for (const part of raw.replace(/\s*:\s*/g, ":").split(/[\s,;]+/)) {
    let name = part.trim().toLowerCase();
    if (!name) continue;
    const colon = name.indexOf(":");
    if (colon >= 0) {
      const entryRole = name.slice(0, colon);
      name = name.slice(colon + 1);
      if (!entryRole || !name || entryRole !== targetRole) continue;
    }
    if (name.startsWith("atlas.")) disabled.atlas.add(name.slice("atlas.".length));
    else if (name.startsWith("tools.")) disabled.tools.add(RENAMED_NATIVE_TOOLS[name.slice("tools.".length)] || name.slice("tools.".length));
    else if (name.includes(".")) disabled.atlas.add(name);
    else disabled.tools.add(RENAMED_NATIVE_TOOLS[name] || name);
  }
  for (const name of PROTECTED_AGENT_TOOLS) disabled.tools.delete(name);
  return disabled;
}

export function resolveAtlasCodeLensCallable() {
  try {
    return parseBoolean(
      getAccountSetting(ATLAS_CODE_LENS_CALLABLE_SETTING),
      ATLAS_CODE_LENS_CALLABLE_DEFAULT,
    );
  } catch {
    return ATLAS_CODE_LENS_CALLABLE_DEFAULT;
  }
}

export const RESEARCH_SYNTHESIS_MAX_PHYSICAL_CALLS_SETTING = "research_synthesis_max_physical_calls";
export const RESEARCH_BUDGET_VISIBILITY_SETTING = "research_budget_visibility";

// "always" states the budget up front and after every retrieval; anything else,
// including an unreadable or invalid value, keeps the closing countdown.
export function resolveResearchBudgetVisibility() {
  try {
    return String(getAccountSetting(RESEARCH_BUDGET_VISIBILITY_SETTING) || "").trim().toLowerCase() === "always"
      ? "always"
      : "countdown";
  } catch {
    return "countdown";
  }
}

// Effective physical ceiling for a NEW research session: the account setting
// wins when it validates, then the process environment, then the built-in
// default. Invalid values never widen or collapse the rail; they fall through.
export function resolveResearchSynthesisMaxPhysicalCalls() {
  let stored = null;
  try {
    stored = getAccountSetting(RESEARCH_SYNTHESIS_MAX_PHYSICAL_CALLS_SETTING);
  } catch {
    stored = null;
  }
  return validateResearchSynthesisPhysicalCallCeiling(stored) ?? RESEARCH_SYNTHESIS_MAX_PHYSICAL_CALLS;
}

// Frozen policy for one session. Callers store the result on the session and
// never re-resolve it, so a setting change mid-attempt cannot move the rail
// between reservation, admission, closing warnings, and telemetry.
export function resolveResearchSynthesisPolicySnapshot({ workBudgetCalls = null } = {}) {
  return researchSynthesisPolicySnapshot({
    maxPhysicalCalls: resolveResearchSynthesisMaxPhysicalCalls(),
    workBudgetCalls,
  });
}
