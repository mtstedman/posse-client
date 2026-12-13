import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SANDBOX_METHODS, SANDBOX_NATIVE_PROTOCOL, SANDBOX_NATIVE_ROUTE } from "../../../catalog/binary.js";
import { REPO_COMMAND_LIMITS } from "../../../catalog/tools/repo-command.js";
import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";

// Each invocation gets its own signed one-shot process. The child receives
// only a private snapshot and Node itself. Approval and writes stay in Posse.
export class SandboxClient {
  constructor(manager = nativeBinaries) {
    this.manager = manager;
    this.probe = null;
    // Why the last probe failed, for the operator. Null while it passes.
    this.unavailableReason = null;
  }

  async invoke(operation, root, script) {
    if (!this.manager.shouldUse("guard")) throw new Error("posse-guard unavailable.");
    const method = SANDBOX_METHODS[operation];
    const result = await this.manager.binary("guard").run(method, [], {
      input: JSON.stringify({ protocol: SANDBOX_NATIVE_PROTOCOL, method,
        payload: { root, node: process.execPath, script } }) + "\n",
      requiredRoute: SANDBOX_NATIVE_ROUTE, json: true, worker: false, idempotent: false,
      // The Windows backend copies the runtime into a private container first.
      timeoutMs: operation !== "probe" ? (REPO_COMMAND_LIMITS.wallSeconds + 5) * 1000
        : process.platform === "win32" ? 20_000 : 5000,
      maxBuffer: 6 * 1024 * 1024,
    });
    if (!result?.ok || result.json?.ok !== true) {
      // The guard names the failed requirement on its last line of stderr.
      const detail = String(result?.stderr || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) || "";
      throw Object.assign(new Error("Sandbox execution failed."), { detail: detail.slice(0, 240) });
    }
    return result.json.data;
  }

  async check() {
    if (!this.manager.shouldUse("guard")) {
      this.unavailableReason = "posse-guard is not installed";
      return false;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "posse-sandbox-probe-"));
    try {
      const result = await this.invoke("probe", root);
      this.unavailableReason = result?.ready === true ? null : "the sandbox probe did not report ready";
      return result?.ready === true;
    } catch (error) {
      this.unavailableReason = error?.detail || error?.message || "the sandbox probe failed";
      return false;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  available() {
    if (!this.probe || this.probe.until <= Date.now()) {
      this.probe = { until: Date.now() + 60_000, pending: this.check().catch(() => false) };
    }
    return this.probe.pending;
  }

  async generate(root, script) {
    const data = await this.invoke("run", root, script);
    const encoded = data?.stdout_base64;
    if (typeof encoded !== "string" || !encoded.length || encoded.length > Math.ceil(REPO_COMMAND_LIMITS.output / 3) * 4) {
      throw new Error("Missing or oversized sandbox result.");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > REPO_COMMAND_LIMITS.output || bytes.toString("base64") !== encoded) {
      throw new Error("Invalid sandbox result.");
    }
    return bytes;
  }
}

export const repoSandbox = new SandboxClient();
