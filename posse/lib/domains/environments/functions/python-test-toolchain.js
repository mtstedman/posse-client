// @ts-check
// Rust verifies pytest before publishing the archive stamp. Runtime and
// SCIP consumers only need to locate an already published interpreter.
import fs from "node:fs";
import { DEFAULT_POSSE_ROOT, resolveManagedPythonTestToolchain } from "../../runtime/functions/python-runtime.js";

export function inspectManagedPythonTestToolchain(posseRoot = DEFAULT_POSSE_ROOT) {
  const runtime = resolveManagedPythonTestToolchain(posseRoot);
  try {
    const ready = fs.statSync(runtime.stampPath).isFile() && fs.statSync(runtime.python).isFile();
    return { ...runtime, ready };
  } catch {
    return { ...runtime, ready: false };
  }
}
