import fs from "node:fs";
import path from "node:path";
import { REPOSITORY_TEST_SCRIPT_RUNTIMES } from "../../../catalog/process.js";
import { readRepositoryVerificationConfig } from "./verification-plan.js";
import { canonicalEvidenceSourcePath } from "../../../shared/tools/functions/source-evidence.js";
import { parseCommandArguments } from "../../../shared/scope/functions/test-command.js";

function validRunnerDeclaration(runner) {
  const { files, runtime, script, args = [] } = runner || {};
  return !(!Array.isArray(files) || files.length === 0
      || files.some((file) => typeof file !== "string" || !canonicalEvidenceSourcePath(file))
      || !Object.hasOwn(REPOSITORY_TEST_SCRIPT_RUNTIMES, runtime)
      || typeof script !== "string" || !canonicalEvidenceSourcePath(script)
      || script.startsWith("-") || !new RegExp(`\\${REPOSITORY_TEST_SCRIPT_RUNTIMES[runtime]}$`).test(script)
      || !Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0")));
}

function resolveRepositoryRunner(root, { script, args = [] }) {
  let realScript;
  try { realScript = fs.realpathSync(path.resolve(root, script)); } catch {
    return { reason: "repository_test_script_missing" };
  }
  if (!canonicalEvidenceSourcePath(path.relative(fs.realpathSync(root), realScript))) {
    return { reason: "repository_test_script_outside_root" };
  }
  return { runner: "repository_script", executable: process.execPath, args: [script, ...args] };
}

function frozenRepositoryInvocation(validation, invocation) {
  // Direct-spawn argv encoding, never a shell command.
  const quote = (arg) => `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return { ...validation, execution_command: [invocation.executable, ...invocation.args].map(quote).join(" "),
    cwd_relative: null, repository_validated: true, repository_runner: true };
}

// Validate the exact argv of an operator-requested script against the
// committed declaration. Unit-test files go to the Rust worker.
export function declaredNodeTestCommand(root, validation) {
  if (!validation?.ok) return validation;
  if (!root) return validation.repository_runner_required
    ? { ok: false, reason: "repository_test_runner_not_declared" } : validation;
  let words;
  try { words = parseCommandArguments(validation.execution_command); } catch { return validation; }
  if (!["node", "node.exe"].includes(path.basename(words[0]).toLowerCase())) return validation;
  const args = words.slice(1);
  if (args[0] === "--test") args.shift();
  if (validation.repository_runner_required) {
    const config = readRepositoryVerificationConfig(root);
    if (!config || config.error) return { ok: false, reason: config?.error || "repository_test_runner_not_declared" };
    const script = path.relative(root, path.resolve(root, validation.cwd_relative || ".", args[0])).replace(/\\/g, "/");
    const declarations = config.unit_test_runners;
    if (!Array.isArray(declarations)) return { ok: false, reason: "repository_test_runner_not_declared" };
    const matching = declarations.filter((entry) => entry?.runtime === "node" && entry.script === script
      && Array.isArray(entry.args) && JSON.stringify(entry.args) === JSON.stringify(args.slice(1)));
    if (!matching.length) return { ok: false, reason: "repository_test_runner_not_declared" };
    if (!declarations.every(validRunnerDeclaration)) return { ok: false, reason: "repository_test_runners_invalid" };
    const invocation = resolveRepositoryRunner(root, matching[0]);
    if (!invocation.runner) return { ok: false, reason: invocation.reason };
    return frozenRepositoryInvocation(validation, invocation);
  }
  return validation;
}
