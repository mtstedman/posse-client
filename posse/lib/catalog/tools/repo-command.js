export const REPO_COMMAND = "run_repo_command";
export const REPO_COMMAND_PHASE = "sandboxed_generator";
export const REPO_COMMAND_LIMITS = Object.freeze({
  files: 4096, bytes: 128 * 1024 * 1024, scriptBytes: 512 * 1024,
  output: 4 * 1024 * 1024, wallSeconds: 20,
});
const file = { type: "string", maxLength: 180, minLength: 1 };
export const REPO_COMMAND_DECLARATION = {
  type: "object", additionalProperties: false, required: ["script", "inputs", "output"],
  description: "One tracked Node generator invoked with --stdout after interactive approval. Include required tracked input paths or directories and local imports. Output must be one declared writable file.",
  properties: { script: file, inputs: { type: "array", items: file, maxItems: 12 }, output: file },
};
export const TOOL_RUN_REPO_COMMAND = {
  type: "function", name: REPO_COMMAND,
  description: "Run the plan-approved read-only Node generator with --stdout. Supply only its exact approved output path. Requires an available Posse sandbox.",
  parameters: { type: "object", properties: { path: file }, required: ["path"], additionalProperties: false },
};
