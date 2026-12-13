import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoSandbox } from "../../classes/SandboxClient.js";
import { findCommandOnPath } from "../../../../shared/platform/functions/command-launch.js";
import { execFileSync } from "node:child_process";
import { REPO_COMMAND_LIMITS as limits, REPO_COMMAND_PHASE } from "../../../../catalog/tools/repo-command.js";
import { repoCommandApproval, repoCommandInputPath } from "../../../planning/functions/repo-command.js";
import { resolveDeterministicReadableFile, realMutationTarget, safePath } from "../../../../shared/tools/functions/toolkit/path-policy.js";
import { parseJobPayload } from "../../../queue/functions/payload.js";
import { getJob } from "../../../queue/functions/index.js";

export function approvedRepoCommand(jobId, workItemId, lookup = getJob) {
  if (!jobId || !workItemId) return null;
  const job = lookup(jobId);
  if (!job || job.job_type !== "dev" || job.status !== "running" || !workItemId || job.work_item_id !== workItemId) return null;
  const payload = parseJobPayload(job);
  const approval = payload._approved_repo_command;
  if (approval?.execution_phase !== REPO_COMMAND_PHASE) return null;
  const gate = lookup(approval.gate_job_id);
  if (gate?.status !== "succeeded" || gate.job_type !== "human_input" || gate.work_item_id !== workItemId) return null;
  const authorization = parseJobPayload(gate);
  if (authorization.subtype !== "plan_approval" || authorization.requires_interactive_approval !== true) return null;
  const request = repoCommandApproval(payload);
  return request.command_sha256 === approval.command_sha256 && authorization.summary?.operational_commands?.some(item =>
    item.job_id === job.id && item.execution_phase === REPO_COMMAND_PHASE && item.command_sha256 === request.command_sha256)
    ? payload.repo_command : null;
}

// A diagnostic for common mistakes. Only the sandbox constrains executable code.
export function checkGeneratorSource(root, script, seen = new Set()) {
  if (seen.has(script)) return;
  if (seen.size >= 128) throw new Error("Too many generator imports.");
  seen.add(script);
  const file = path.join(root, script);
  if (!repoCommandInputPath(script) || !fs.existsSync(file) || fs.statSync(file).size > limits.scriptBytes) {
    throw new Error("Declare every small local generator import in inputs.");
  }
  const text = fs.readFileSync(file, "utf8");
  if (/["'](?:node:)?(?:child_process|cluster|worker_threads)["']|\b(?:spawnSync|execFile|fork)\s*\(/.test(text)) throw new Error("Generator starts child processes.");
  // Match a network module being loaded or a network call, never a word in the generated text.
  if (/\b(?:from|import|require)\s*\(?\s*["'](?:node:)?(?:https?|http2|net|dgram|tls|dns)(?:\/promises)?["']|\bfetch\s*\(|\bnew\s+WebSocket\b/.test(text)) {
    throw new Error("Generator uses the network.");
  }
  // An environment file named in a string. The sandbox already empties process.env.
  if (/["'`][^"'`\n]*\.env(?:\.[\w-]+)*["'`]|\bdotenv\b/.test(text)) throw new Error("Generator reads environment data.");
  if (/\b(writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|rename(?:Sync)?|mkdir(?:Sync)?)\s*\(/.test(text)
      && !(seen.size === 1 && text.includes("--stdout") && text.includes("process.stdout.write"))) {
    throw new Error("Generator writes files. Provide a --stdout mode that prints the generated text.");
  }
  // Diagnose literals only. Node resolves computed paths inside the same snapshot.
  const imports = /\b(?:from|import)\s*["'](\.[^"']+)["']|\b(import|require)\s*\(\s*["'](\.[^"']+)["']\s*(?=[,)])/g;
  for (const [, literal, kind, argument] of text.matchAll(imports)) {
    const specifier = literal || argument;
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(script), specifier)).replace(/\/$/, "");
    if (!repoCommandInputPath(relative)) throw new Error("Generator import escapes declared inputs.");
    const candidates = kind === "require"
      ? [relative, relative + ".js", relative + ".json", relative + "/index.js", relative + "/index.json"]
      : [relative];
    const target = candidates.find(name => fs.statSync(path.join(root, name), { throwIfNoEntry: false })?.isFile());
    if (!target) {
      // Leave package entry resolution to the sandbox so the host never follows a package's main field.
      if (kind === "require" && fs.existsSync(path.join(root, relative, "package.json"))) continue;
      throw new Error(`Missing local generator import ${specifier} in ${script}. Declare it in inputs.`);
    }
    if (!target.endsWith(".json")) checkGeneratorSource(root, target, seen);
  }
}

// Bind only tracked regular files from the requested paths. Copy into a
// private snapshot so symlinks, sockets and nested private files never mount.
export function snapshotGenerator(cwd, declaration, scope, root) {
  const { script, inputs } = declaration;
  const windows = process.platform === "win32";
  const git = windows ? findCommandOnPath("git.exe") : "/usr/bin/git";
  if (!git || !path.isAbsolute(git)) throw new Error("Git unavailable for generator snapshot.");
  const listing = execFileSync(git, ["-c", "core.fsmonitor=false", "--literal-pathspecs", "ls-files", "--cached", "-z", "--", script, ...inputs], {
    cwd, timeout: 5000, maxBuffer: 1024 * 1024,
    env: { PATH: path.dirname(git), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
      ...(windows ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(listing).split("\0").filter(Boolean);
  if (!names.includes(script) || names.length > limits.files) throw new Error("Generator must be tracked and have bounded inputs.");
  // Private entries remain excluded. Reject other unsupported names before
  // launch so a generator cannot succeed with silently missing data.
  const files = names.filter(name => !name.split("/").some(part => part.startsWith(".") || part.toLowerCase() === "node_modules"));
  if (files.some(name => !repoCommandInputPath(name))) throw new Error("Unsupported tracked generator input path.");
  if (inputs.some(input => !files.some(name => name === input || name.startsWith(input + "/")))) {
    throw new Error("Every input must contain a tracked, non-private file.");
  }
  let bytes = 0;
  for (const name of files) {
    const source = resolveDeterministicReadableFile(cwd, name, scope, { maxSizeBytes: limits.bytes });
    if (!source.ok || fs.realpathSync(source.path) !== path.resolve(cwd, name) || source.stat.nlink !== 1) {
      throw new Error("Generator inputs must be readable regular files without links.");
    }
    bytes += source.stat.size;
    if (bytes > limits.bytes) throw new Error("Generator inputs exceed the sandbox limit.");
    const destination = path.join(root, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source.path, destination, fs.constants.COPYFILE_EXCL);
  }
  checkGeneratorSource(root, script);
}

export async function runRepoCommand(args, { cwd, scope, jobId, workItemId, write, lookup = getJob, execute = (root, script) => repoSandbox.generate(root, script) }) {
  let root;
  try {
    if (!scope?.hasScope) throw new Error("An explicit file scope is required.");
    const declaration = approvedRepoCommand(jobId, workItemId, lookup);
    if (!declaration || args.path !== declaration.output || Object.keys(args).length !== 1) throw new Error("No matching plan-approved generator.");
    const file = safePath(cwd, args.path, scope);
    const allowed = () => realMutationTarget(cwd, file, scope) === file && (fs.existsSync(file) ? scope.canEdit(file) : scope.canCreate(file));
    if (!allowed()) throw new Error("Output is outside the allowed scope or resolves through a link.");
    root = fs.mkdtempSync(path.join(os.tmpdir(), "posse-generator-"));
    snapshotGenerator(cwd, declaration, scope, root);
    let output;
    try { output = await execute(root, declaration.script); }
    catch { throw new Error("Sandbox unavailable, generator failed or resource limit reached. No output saved."); }
    if (!output.length || output.length > limits.output || output.includes(0)) throw new Error("Expected bounded, nonempty UTF-8 text.");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
    if (!allowed() || JSON.stringify(approvedRepoCommand(jobId, workItemId, lookup)) !== JSON.stringify(declaration)) {
      throw new Error("Generator authorization changed.");
    }
    return await write({ path: args.path, content });
  } catch (error) {
    return "Error: " + (error.status != null ? "Cannot prepare generator sandbox." : error.message);
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
}
