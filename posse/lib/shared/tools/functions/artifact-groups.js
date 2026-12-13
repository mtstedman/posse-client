import { ARTIFACT_GROUPS, ARTIFICER_SCHEMAS } from "../../../catalog/tools/artificer.js";
import { projectAgentToolDefinition } from "./agent-schema.js";
import { validateToolArguments } from "./schema-validation.js";

// Projection and execution start from the same session-filtered schemas.
// Never cache this view across jobs on the persistent gateway.
export function artifactGroupSurface(schemas) {
  const issued = new Map(schemas.map(schema => [schema.name, schema]));
  const hidden = new Set();
  const groups = new Map();
  for (const [group, members] of Object.entries(ARTIFACT_GROUPS)) {
    if (!issued.has(group)) continue;
    const available = members.filter(name => issued.has(name));
    if (!available.length) hidden.add(group);
    for (const name of available) hidden.add(name);
    groups.set(group, available);
  }
  return {
    visible: schemas.filter(schema => !hidden.has(schema.name)),
    resolve(group, args) {
      const members = groups.get(group);
      if (!members?.length) return { error: "Artifact group is unavailable." };
      const envelope = validateToolArguments(ARTIFICER_SCHEMAS[group], args);
      if (!envelope.ok) return { error: envelope.message };
      const { operation, arguments: input } = args;
      if (operation !== undefined && !members.includes(operation)) return { error: "Operation is unavailable in this group." };
      if (input === undefined) {
        const names = operation ? [operation] : members;
        return { discovery: JSON.stringify({ operations: names.map(name => projectAgentToolDefinition(issued.get(name))) }) };
      }
      if (!operation) return { error: "operation is required with arguments." };
      const schema = projectAgentToolDefinition(issued.get(operation));
      const validation = validateToolArguments(schema, input, { deferBatchItems: true });
      return validation.ok ? { operation, input } : { error: validation.message };
    },
  };
}
