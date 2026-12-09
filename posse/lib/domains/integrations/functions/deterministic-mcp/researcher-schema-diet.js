import { ATLAS_CHAIN_READ_MAX_LINES, ATLAS_RESEARCHER_READ_MAX_LINES } from "./source-file-gate.js";
import { stripAgentSchemaDescriptions } from "../../../../shared/tools/functions/agent-schema.js";

const RESEARCHER_SCHEMA_DIET_DESCRIPTIONS = Object.freeze({
  "tools.agent_handoff": "Submit the terminal researcher report. Put each finding in claims with visible evidence; the receipt ends generation.",
  "tools.read": "Read a file with cat, head, tail or sed -n 'A,Bp' command lines. With Atlas active, use this only for non-source artifacts, changed source, or the documented Atlas fallback. "
    + `One read returns at most ${ATLAS_RESEARCHER_READ_MAX_LINES} lines of indexed source and ${ATLAS_CHAIN_READ_MAX_LINES} of any other file.`,
  "tools.ack_operator_feedback": "Acknowledge newly delivered operator feedback after incorporating it into the current work.",
  "tools.search": "Search repository text with rg or grep command lines; output can be piped into head, tail, wc, sort, uniq, cut, tr or grep.",
  "tools.git_history": "Inspect bounded repository history for commits, file changes, or blame context.",
  "tools.inspect_file": "Inspect one file's bounded metadata or content without mutation.",
  "tools.hash_file": "Calculate a deterministic file hash for verification.",

});

// `lists`: this researcher's read also lists directories (a dispatched
// investigation's does not), so its description says so.
export function applyResearcherSchemaDiet(tool, { preserveDescription = false, lists = false } = {}) {
  const normalizedName = String(tool?.name || "");
  const compactDescription = normalizedName === "tools.read" && lists
    ? RESEARCHER_SCHEMA_DIET_DESCRIPTIONS[normalizedName].replace("command lines.", "command lines, or list a directory with ls.")
    : RESEARCHER_SCHEMA_DIET_DESCRIPTIONS[normalizedName];
  const { annotations: _annotations, ...withoutAnnotations } = tool;
  const inputSchema = stripAgentSchemaDescriptions(tool.inputSchema);
  // Keep semantic help that JSON types and limits cannot express. The facade
  // uses snake_case; ordinary surfaces use camelCase. Preserve nested batch
  // selectors too, without retaining descriptions on every obvious field.
  const semanticFields = new Set([
    "identifiers_to_find", "identifiersToFind",
    "limit", "offset", "max_tokens", "maxTokens", "granularity", "expected_lines", "expectedLines",
    "auto_fill", "autoFill", "edge_kinds", "edgeKinds", "mode", "kind", "context_lines", "contextLines",
    "search_mode", "searchMode", "traversal_ref", "reaccess_authorization", "reaccessAuthorization",
  ]);
  const restore = (source, target) => {
    if (!source || !target || typeof source !== "object" || typeof target !== "object") return;
    for (const [key, value] of Object.entries(source)) {
      if (key === "properties") {
        for (const [field, schema] of Object.entries(value || {})) {
          const projected = target.properties?.[field];
          if (projected && semanticFields.has(field) && schema?.description) projected.description = schema.description;
          restore(schema, projected);
        }
      } else if (key !== "description") restore(value, target[key]);
    }
  };
  restore(tool.inputSchema, inputSchema);
  return {
    ...withoutAnnotations,
    ...(!preserveDescription && compactDescription ? { description: compactDescription } : {}),
    inputSchema,
  };
}
