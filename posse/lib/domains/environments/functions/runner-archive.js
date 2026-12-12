import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { managedInstallStateRoot, managedToolRoot } from "../../../shared/platform/functions/managed-install-state.js";
import { resolveManagedPythonRuntimeForProject } from "../../runtime/functions/python-runtime.js";
import { scipDependencyInstallEnv } from "./scip-install-runtime.js";

import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";

const invoke = promisify(execFile);

// Setup runs before native auth is warm. Use only the installed local
// management command or an explicit development build, never a repo script.
export function runnerArchiveBinary(posseRoot) {
  if (process.env.POSSE_DISABLE_NATIVE_TESTS === "1") return null;
  const binary = process.env.POSSE_TEST_BIN || nativeBinaries.binary("test").resolvePath()
    || path.join(managedToolRoot(posseRoot), "scip", "bin", process.platform === "win32" ? "posse-test.exe" : "posse-test");
  try { return path.isAbsolute(binary) && fs.statSync(binary).isFile() ? binary : null; }
  catch { return null; }
}

function args(action, projectDir, posseRoot, extra) {
  const project = resolveManagedPythonRuntimeForProject({ projectDir, posseRoot });
  return ["runner-archive", action, projectDir, managedInstallStateRoot(posseRoot), managedToolRoot(posseRoot),
    ...(project?.ready ? ["--project-python", project.python] : []), ...extra];
}

export async function syncRunnerArchive({ projectDir, posseRoot, dryRun, timeoutMs, onProgress }, extra = []) {
  const binary = runnerArchiveBinary(posseRoot);
  if (!binary) return null;
  onProgress?.("Checking the native test runner archive");
  try {
    const { stdout } = await invoke(binary, args(dryRun ? "plan" : "ensure", projectDir, posseRoot, extra),
      { windowsHide: true, timeout: timeoutMs || 0, env: scipDependencyInstallEnv() });
    const result = JSON.parse(stdout);
    if (!Array.isArray(result.entries)) throw new Error("Invalid test runner archive response");
    return result.entries;
  } catch (error) {
    return [{ runner: "archive", status: "failed", ok: false, message: error.message }];
  }
}

export function resolveArchivedTest(projectDir, file, posseRoot) {
  const binary = runnerArchiveBinary(posseRoot);
  if (!binary) return null;
  try {
    const output = execFileSync(binary, args("resolve", projectDir, posseRoot, [file]),
      { windowsHide: true, timeout: 30_000, env: scipDependencyInstallEnv(), encoding: "utf8", stdio: "pipe" });
    const { invocation } = JSON.parse(output);
    if (!invocation) return null;
    // Existing JS execution still supplies its own exact-file Vitest launcher.
    if (invocation.runner === "vitest") invocation.args[0] = fileURLToPath(
      new URL("../../../shared/tools/functions/toolkit/vitest-file-runner.js", import.meta.url));
    return invocation;
  } catch { return null; }
}
