import { createHash } from "node:crypto";
import { REPO_COMMAND_PHASE } from "../../../catalog/tools/repo-command.js";
import { protectedMutablePathReason, isSensitiveEnvRepoPath } from "../../runtime/functions/protected-paths.js";

export function repoCommandPath(file) {
  return typeof file === "string" && file.length <= 180
    && file.split("/").every(part => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part) && part !== "node_modules")
    && !isSensitiveEnvRepoPath(file);
}

export function normalizeRepoCommand(value) {
  const { script, inputs, output } = value || {};
  if (!repoCommandPath(script) || !/\.[cm]?js$/.test(script) || !repoCommandPath(output)
      || protectedMutablePathReason(output) || output === script
      || !Array.isArray(inputs) || inputs.length > 12 || !inputs.every(repoCommandPath)
      || Object.keys(value).some(key => !["script", "inputs", "output"].includes(key))) {
    throw new Error("Declare one Node script, tracked inputs and one writable output using repository-relative paths.");
  }
  const declaration = { script, inputs: [...new Set(inputs)], output };
  if (JSON.stringify(declaration).length > 400) throw new Error("Generator declaration exceeds 400 characters.");
  return declaration;
}

export function repoCommandApproval(payload) {
  const { script, inputs, output } = normalizeRepoCommand(payload.repo_command);
  if (payload.task_mode !== "code" || ![...(payload.files_to_modify || []), ...(payload.files_to_create || [])].includes(output)) {
    throw new Error("Generator output must be a declared code task file.");
  }
  const repository = payload.repository || "";
  if (repository && !repoCommandPath(repository)) throw new Error("Invalid generator repository.");
  const command = (repository ? "[" + repository + "] " : "") + `node ${script} --stdout → ${output} (inputs ${JSON.stringify(inputs)})`;
  if (command.length > 500) throw new Error("Generator approval text exceeds 500 characters.");
  return {
    command, command_sha256: createHash("sha256").update(JSON.stringify([command, payload.repository || ""])).digest("hex"),
    execution_phase: REPO_COMMAND_PHASE, verification_eligible: false,
  };
}
