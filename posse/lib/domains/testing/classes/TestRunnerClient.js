import { randomUUID } from "node:crypto";
import path from "node:path";
import { TEST_METHODS, TEST_NATIVE_PROTOCOL, TEST_NATIVE_ROUTE } from "../../../catalog/binary.js";
import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";
import { managedInstallStateRoot, managedToolRoot } from "../../../shared/platform/functions/managed-install-state.js";
import { resolveManagedPythonRuntimeForProject } from "../../runtime/functions/python-runtime.js";

function request(operation, cwd, { posseRoot, signal, timeoutMs = 120_000, ...params }) {
  const method = TEST_METHODS[operation];
  const payload = { cwd: path.resolve(cwd), ...params };
  if (["run", "baseline", "refresh"].includes(operation) || (operation === "status" && params.include_baseline === true)) {
    const python = resolveManagedPythonRuntimeForProject({ projectDir: payload.cwd, posseRoot });
    payload.state = managedInstallStateRoot(posseRoot);
    payload.tools = managedToolRoot(posseRoot);
    if (python?.ready) payload.project_python = python.python;
    payload.timeout_ms = timeoutMs;
  }
  return [method, [], {
    input: JSON.stringify({ protocol: TEST_NATIVE_PROTOCOL, method, payload }) + "\n",
    json: true, signal, requiredRoute: TEST_NATIVE_ROUTE, worker: true,
    timeoutMs: timeoutMs * (operation === "baseline" ? 2 * params.paths.length : 1) + 10_000,
    workerFallback: false, idempotent: !["run", "baseline"].includes(operation),
  }];
}

function data(result) {
  return result?.ok && result.json?.ok ? result.json.data : null;
}

// Unavailable verification must never select another execution engine.
// Never replay an execution whose worker disappeared after accepting it.
export class TestRunnerClient {
  constructor(manager = nativeBinaries) {
    this.manager = manager;
    this.warmed = null;
  }

  binary() {
    return process.env.POSSE_DISABLE_NATIVE_TESTS !== "1" && this.manager.shouldUse("guard")
      ? this.manager.binary("guard") : null;
  }

  /**
   * Synchronous calls read only the pulse cache, so a process whose first
   * question is synchronous hears that the worker is missing. One awaited call
   * on the same route fills the cache. A failed attempt is tried again.
   */
  warm(cwd) {
    const manager = this.manager;
    if (this.warmed?.manager !== manager) {
      const settle = (answer) => { if (!answer && this.warmed?.manager === manager) this.warmed = null; };
      this.warmed = { manager, ready: this.call("status", cwd, { timeoutMs: 5_000 }).then(settle, () => settle(null)) };
    }
    return this.warmed.ready;
  }

  async plannerBaseline(cwd) {
    const state = await this.call("status", cwd, { include_baseline: true, timeoutMs: 2000 }).catch(() => null);
    const files = state?.green_indexed_files;
    return state?.running === false && state.in_flight === 0 && Number.isSafeInteger(files) && files > 0
      ? [`- Saved baseline is green for all indexed tests (${files} ${files === 1 ? "file" : "files"}). Changes still require verification.`]
      : [];
  }

  sync(operation, cwd, options = {}) {
    try {
      return data(this.binary()?.runSync(...request(operation, cwd, options)));
    } catch { return null; }
  }

  async call(operation, cwd, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const binary = this.binary();
    if (!binary) return null;
    const key = signal && ["run", "baseline"].includes(operation) ? randomUUID() : null;
    const cancel = () => {
      void binary.run(...request("cancel", cwd, { request_key: key, timeoutMs: 1000 })).catch(() => {});
    };
    if (key) signal.addEventListener("abort", cancel, { once: true });
    let result;
    try {
      result = await binary.run(...request(operation, cwd, key ? { ...options, request_key: key } : options));
    } finally {
      if (key) signal.removeEventListener("abort", cancel);
    }
    signal?.throwIfAborted();
    if (!result.ok && ["run", "baseline"].includes(operation)
      && (result.signal || result.error?.code === "POSSE_NATIVE_WORKER_UNAVAILABLE" || result.error?.code === "ETIMEDOUT")) {
      throw result.error || new Error(result.stderr || "test worker interrupted");
    }
    return data(result);
  }
}

export const testRunner = new TestRunnerClient();
