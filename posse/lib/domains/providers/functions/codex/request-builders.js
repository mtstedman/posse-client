// Node prepares prompt metadata and the signed gateway surface. Rust owns Codex launch.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildDisabledAtlasAttachment, buildAtlasMcpServerConfig, getAtlasIntegrationConfig, resolveAtlasExecutionAttachment } from "../../../integrations/functions/atlas.js";
import { buildDeterministicReadMcpServerConfigAsync, roleUsesDeterministicReadMcp, releaseDeterministicMcpServerSession } from "../../../integrations/functions/deterministic-mcp.js";
import { prepareCodexNativeAttachment } from "./native-dispatch.js";
import { EXPERIMENT_AGENT_ROLES } from "../../../../catalog/experiment-roles.js";

export const CODEX_RESEARCH_BASE_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("./research-base-instructions.md", import.meta.url),
);
export const CODEX_DEV_BASE_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("./dev-base-instructions.md", import.meta.url),
);
export const CODEX_EXPERIMENT_BASE_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("./experiment-base-instructions.md", import.meta.url),
);
export const CODEX_AGENT_BASE_INSTRUCTIONS_PATH = fileURLToPath(
  new URL("./agent-base-instructions.md", import.meta.url),
);

// A role with a short Codex base-instruction file gets it in place of Codex's
// default base instructions; every other role passes null and keeps the default.
const CODEX_BASE_INSTRUCTIONS_PATH_BY_ROLE = Object.freeze({
  researcher: CODEX_RESEARCH_BASE_INSTRUCTIONS_PATH,
  dev: CODEX_DEV_BASE_INSTRUCTIONS_PATH,
  // Role sessions: experiment roles (ExperimentRoleSessions) and Posse agents (AgentRuntime).
  [EXPERIMENT_AGENT_ROLES.IDEA]: CODEX_EXPERIMENT_BASE_INSTRUCTIONS_PATH,
  [EXPERIMENT_AGENT_ROLES.WRITER]: CODEX_EXPERIMENT_BASE_INSTRUCTIONS_PATH,
  [EXPERIMENT_AGENT_ROLES.ASSESSOR]: CODEX_EXPERIMENT_BASE_INSTRUCTIONS_PATH,
  [EXPERIMENT_AGENT_ROLES.DIAGNOSTIC]: CODEX_EXPERIMENT_BASE_INSTRUCTIONS_PATH,
  agent: CODEX_AGENT_BASE_INSTRUCTIONS_PATH,
});

export function codexBaseInstructionsForRole(role) {
  const instructionsPath = Object.hasOwn(CODEX_BASE_INSTRUCTIONS_PATH_BY_ROLE, role)
    ? CODEX_BASE_INSTRUCTIONS_PATH_BY_ROLE[role]
    : null;
  return instructionsPath ? fs.readFileSync(instructionsPath, "utf8") : null;
}

export function buildCodexDeveloperInstructionRoute({
  promptPrelude = "",
  contractBlock = "",
} = {}) {
  const developerInstructions = [promptPrelude, contractBlock]
    .filter(Boolean).join("\n\n").trim();
  return { developerInstructions: developerInstructions || null };
}

export async function buildCodexAtlasAttachmentAsync(role, cwd, { assignmentUnit = null, workItemId = null, disableAtlas = false, atlasConfig = null } = {}) {
  const config = atlasConfig || getAtlasIntegrationConfig();
  const attachment = disableAtlas
    ? buildDisabledAtlasAttachment({ role, providerName: "codex", reason: "artifact route" })
    : resolveAtlasExecutionAttachment({ role, providerName: "codex", cwd, assignmentUnit, workItemId, config });
  if (!attachment.active || attachment.transport !== "mcp") return { attachment };
  const server = buildAtlasMcpServerConfig(role, { cwd, config });
  return { attachment: server?.ready ? attachment : { ...attachment, active: false, tools: [] } };
}

export async function buildCodexNativeMcpAttachmentAsync(role, cwd, {
  scopedFiles = [], createFiles = [], deleteFiles = [], createRoots = [], readRoots = [],
  allowWrite = null, projectDbWrite = false, projectDbCapability = "none",
  needsImageGeneration = false, jobId = null, workItemId = null, attemptId = null,
  agentCallId = null, promptChars = 0, fallbackReads = null, assessorMaxToolCalls = null,
  atlasPrefetchStatus = null, atlasAvailable = null, atlasGateEnabled = false,
  atlasConfig = null, remoteToolSurface = null, mcpGate = null, disableAgentTools = false,
} = {}) {
  if (disableAgentTools) {
    if (allowWrite) throw new Error("A tool-free native turn cannot have write access");
    return { active: false, tools: [], issuedToolIds: [], atlasTools: [], contractTools: [], serverConfig: null, serverKey: null };
  }
  if (!roleUsesDeterministicReadMcp(role)) {
    return { active: false, tools: [], issuedToolIds: [], atlasTools: [], contractTools: [], serverConfig: null, serverKey: null };
  }
  const serverConfig = await buildDeterministicReadMcpServerConfigAsync(role, {
    cwd, scopedFiles, createFiles, deleteFiles, createRoots, readRoots, allowWrite,
    projectDbWrite, projectDbCapability, needsImageGeneration, providerName: "codex",
    disableSystemTools: true, jobId, workItemId, attemptId, agentCallId, promptChars,
    fallbackReads, assessorMaxToolCalls, atlasPrefetchStatus, atlasAvailable,
    atlasGateEnabled, atlasConfig, remoteToolSurface, mcpGate, disableAgentTools,
    isolateProviderHome: false,
  });
  if (!serverConfig?.ready) throw new Error("Native Codex requires a ready scoped MCP gateway");
  try {
    return await prepareCodexNativeAttachment(serverConfig, { mcpGate });
  } catch (error) {
    releaseDeterministicMcpServerSession(serverConfig, { reason: "native_surface_failed" });
    throw error;
  }
}
