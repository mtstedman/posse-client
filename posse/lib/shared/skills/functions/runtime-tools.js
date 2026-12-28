import { POSSE_MCP_GATEWAY_SERVER_NAME } from "../../../catalog/mcp.js";
import { getToolSchemaForRole } from "../../tools/functions/tool-descriptors.js";
import { renderMcpSurfaceName } from "../../tools/functions/mcp-surface.js";

// Static MCP inventories must retain a callable name. Defer the argument
// documentation, never the signed allowlist or server-side validation.
export function hiddenRuntimeTool(name, boot) {
  if (boot.hiddenToolNames?.includes(name)) return true;
  const entry = boot.remoteToolSurface?.tools?.find(t => t.name === name);
  if (typeof entry?.show_in_catalog === "boolean") return !entry.show_in_catalog;
  return boot.operatorFeedbackGuide?.tools?.some(t => t.show_in_catalog === false && name === "tools." + t.name) === true;
}

export function projectRuntimeTool(tool, boot) {
  if (!hiddenRuntimeTool(tool.name, boot)) return tool;
  return { ...tool, description: "", inputSchema: { type: "object", additionalProperties: true } };
}

export function renderRuntimeSkill(skill, { providerName, toolAllowlist, role } = {}) {
  const lines = [skill.body];
  for (const { name } of skill.tools || []) {
    if (toolAllowlist && !toolAllowlist.tools?.includes(name)) continue;
    const schema = getToolSchemaForRole(name, role);
    if (!schema?.parameters) continue;
    const callable = ["codex", "claude"].includes(providerName)
      ? renderMcpSurfaceName({ providerName, serverName: POSSE_MCP_GATEWAY_SERVER_NAME, toolName: "tools." + name })
      : name;
    lines.push(JSON.stringify({ name: callable, inputSchema: schema.parameters }));
  }
  return lines.join("\n");
}
