import { GIT_HOOK_BINARY_EXTENSIONS as BINARY_EXTENSIONS } from "../../../catalog/files.js";
import { readSettingBool } from "../../settings/functions/safe-setting-read.js";
import { readSettingText } from "../../settings/functions/safe-setting-read.js";
// lib/domains/git/functions/hooks.js — deterministic git safety gates
//
// Each hook is a pure function: (context) => { ok: boolean, output: string }
//   ok=true  → continue
//   ok=false → BLOCK (caller aborts with output as error message)
//
// Hooks are deterministic — no LLM involvement. They run synchronously and
// cannot be overridden by agents. Add new hooks by exporting a function that
// follows this pattern.
//
import fs from "fs";
import path from "path";
import { execFile, execFileSync } from "child_process";
import "../../queue/functions/index.js";
import { resolveVerificationPolicy } from "../../settings/functions/verification-policy.js";
import { snapshotPublishingPushConfigs, snapshotPublishingPushConfigsAsync } from "./push-guard.js";
import { gitExec, gitExecAsync, gitExecBuffer, gitExecBufferAsync, isGitCaptureLimitError, isGitCommandFailure } from "./utils.js";
import { GIT_CAPTURE_MAX_BYTES, GIT_NATIVE_MAX_CAPTURE_BYTES } from "../../../catalog/binary.js";
import { SECRET_PATTERNS } from "../../../shared/telemetry/functions/logging/secret-patterns.js";
import { resolvePathWithin } from "../../runtime/functions/fs-safety.js";
import { filterPosseRuntimePaths } from "../../runtime/functions/ignore.js";

const VERIFY_COMMAND_TIMEOUT_MS = 120_000;

// Canonical verification runs under the repository's declared time policy
// (verification_wall_timeout_ms, clamped by the administrator ceiling); the
// constant above is only the fallback when no policy can be resolved.
function verificationHookPolicy(cwd) {
  try {
    return resolveVerificationPolicy({ projectDir: cwd, checkClass: "hook_verify" });
  } catch {
    return { wall_timeout_ms: VERIFY_COMMAND_TIMEOUT_MS, idle_timeout_ms: null };
  }
}
const VERIFY_COMMAND_HELPER_GRACE_MS = 15_000;
const VERIFY_COMMAND_MAX_CAPTURE = 1024 * 1024 * 4;
const VERIFY_COMMAND_HELPER_MAX_BUFFER = (VERIFY_COMMAND_MAX_CAPTURE * 4) + (1024 * 1024);

const VERIFY_COMMAND_HELPER_SCRIPT = String.raw`
const { spawn, spawnSync } = require("node:child_process");

const payload = JSON.parse(process.argv[1] || "{}");
const timeoutMs = Math.max(1000, Number(payload.timeoutMs) || 120000);
const idleTimeoutMs = Number(payload.idleTimeoutMs) > 0
  ? Math.min(timeoutMs, Math.max(1000, Number(payload.idleTimeoutMs)))
  : null;
const maxCapture = Math.max(1024, Number(payload.maxCapture) || 4194304);
let stdout = "";
let stderr = "";
let settled = false;
let timedOut = false;
let timeoutKind = null;
let idleTimer = null;
let forceTimer = null;

function appendBounded(current, chunk) {
  const next = current + String(chunk || "");
  return next.length > maxCapture ? next.slice(next.length - maxCapture) : next;
}

function emit(result) {
  if (settled) return;
  settled = true;
  const exitCode = result.status === 0 && !result.timedOut && !result.error ? 0 : 1;
  // Pipe writes are asynchronous on POSIX — exiting before the write flushes
  // truncates large payloads (Windows pipes flush synchronously, masking it).
  process.stdout.write(JSON.stringify({
    status: result.status,
    signal: result.signal || null,
    timedOut: !!result.timedOut,
    timeoutKind: result.timeoutKind || timeoutKind,
    stdout,
    stderr,
    error: result.error || null,
  }), () => process.exit(exitCode));
}

function killTree(child, force = false) {
  if (process.platform === "win32" && child && child.pid) {
    try {
      const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (killed.status === 0) return true;
    } catch {
      // Fall back to killing the shell wrapper below.
    }
  }
  if (process.platform !== "win32" && child && child.pid) {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return true;
    } catch {
      // Fall back to killing the shell wrapper below.
    }
  }
  try { return !!child.kill(force ? "SIGKILL" : "SIGTERM"); } catch { return false; }
}

if (!payload.command) {
  emit({ status: 1, error: "command is required" });
} else {
  const child = spawn(String(payload.command), {
    cwd: payload.cwd || process.cwd(),
    detached: process.platform !== "win32",
    shell: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout && child.stdout.setEncoding && child.stdout.setEncoding("utf8");
  child.stderr && child.stderr.setEncoding && child.stderr.setEncoding("utf8");
  // The command runs in its own process group, so it outlives this helper
  // when the helper is signalled (caller timeout, interrupted run). Take the
  // group down first, then die by the same signal as before.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.once(signal, () => {
      killTree(child, true);
      process.kill(process.pid, signal);
    });
  }
  const terminate = (kind) => {
    if (timedOut) return;
    timedOut = true;
    timeoutKind = kind;
    killTree(child);
    forceTimer = setTimeout(() => killTree(child, true), 250);
    forceTimer.unref && forceTimer.unref();
  };
  const armIdle = () => {
    if (!idleTimeoutMs || timedOut) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => terminate("idle"), idleTimeoutMs);
    idleTimer.unref && idleTimer.unref();
  };
  child.stdout && child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); armIdle(); });
  child.stderr && child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); armIdle(); });
  const timer = setTimeout(() => terminate("wall"), timeoutMs);
  armIdle();
  child.on("error", (err) => {
    clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    if (forceTimer) clearTimeout(forceTimer);
    emit({ status: 1, error: err && err.message ? err.message : String(err || "spawn failed") });
  });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    if (timedOut) killTree(child, true);
    if (forceTimer) clearTimeout(forceTimer);
    emit({ status: timedOut ? 124 : (code == null ? 1 : code), signal, timedOut, timeoutKind });
  });
}
`;

function execFileText(command, args, {
  cwd = undefined,
  encoding = "utf-8",
  stdio = ["ignore", "pipe", "pipe"],
  timeout = undefined,
  maxBuffer = undefined,
} = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd,
      encoding,
      stdio,
      timeout,
      maxBuffer,
      windowsHide: true,
    }, (err, stdout = "", stderr = "") => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}


// ─── Hook runner ────────────────────────────────────────────────────────────

function hookDisabled(hookName) {
  return readSettingBool("skip_hooks", false) || readSettingBool(`skip_hook_${hookName}`, false);
}

function hookThrewResult(hookName, err) {
  return { ok: false, output: `Hook "${hookName}" threw: ${err.message}` };
}

/**
 * Run a named hook. Returns { ok: boolean, output: string }.
 * If the hook is disabled in settings, returns ok.
 */
export function runHook(hookName, ctx) {
  if (hookDisabled(hookName)) return { ok: true, output: "" };

  const hook = HOOKS[hookName];
  if (!hook) return { ok: true, output: "" };

  try {
    return hook(ctx);
  } catch (err) {
    return hookThrewResult(hookName, err);
  }
}

export async function runHookAsync(hookName, ctx) {
  if (hookDisabled(hookName)) return { ok: true, output: "" };

  const hook = ASYNC_HOOKS[hookName] || HOOKS[hookName];
  if (!hook) return { ok: true, output: "" };

  try {
    return await hook(ctx);
  } catch (err) {
    return hookThrewResult(hookName, err);
  }
}

// ─── Hook registry ──────────────────────────────────────────────────────────

const HOOKS = {
  "secrets_scan": secretsScan,
  "post_dev_verify": postDevVerify,
  "pre_push_gate": prePushGate,
};

const ASYNC_HOOKS = {
  "secrets_scan": secretsScanAsync,
  "post_dev_verify": postDevVerifyAsync,
  "pre_push_gate": prePushGateAsync,
};

function _normalizeRepoPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
}

function _isRuntimePath(filePath) {
  const normalized = _normalizeRepoPath(filePath);
  return normalized === ".posse" || normalized.startsWith(".posse/");
}

function parseHookCommandHelperResult(raw) {
  try {
    const parsed = JSON.parse(String(raw || "").trim() || "{}");
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Fall through to an empty result.
  }
  return {};
}

function commandErrorFromHelperResult(command, result, fallback = {}) {
  const timedOut = !!(result.timedOut || fallback.timedOut);
  const timeoutKind = result.timeoutKind || fallback.timeoutKind || "wall";
  const status = result.status ?? fallback.status ?? (timedOut ? 124 : 1);
  const message = timedOut
    ? `Command ${timeoutKind === "idle" ? "produced no output" : "timed out"} after ${timeoutKind === "idle"
      ? fallback.idleTimeoutMs
      : fallback.timeoutMs || VERIFY_COMMAND_TIMEOUT_MS}ms`
    : (result.error || fallback.error || `Command failed with exit ${status}`);
  const err = new Error(message);
  err.status = status;
  err.signal = result.signal ?? fallback.signal ?? null;
  err.stdout = result.stdout ?? fallback.stdout ?? "";
  err.stderr = result.stderr ?? fallback.stderr ?? "";
  err.timedOut = timedOut;
  err.timeoutKind = timeoutKind;
  err.command = command;
  return err;
}

function hookShellCommandPayload(command, cwd, timeoutMs, idleTimeoutMs) {
  return JSON.stringify({
    command,
    cwd,
    timeoutMs,
    idleTimeoutMs,
    maxCapture: VERIFY_COMMAND_MAX_CAPTURE,
  });
}

function hookShellHelperTimeout(timeoutMs) {
  return Math.max(1000, Number(timeoutMs) || VERIFY_COMMAND_TIMEOUT_MS) + VERIFY_COMMAND_HELPER_GRACE_MS;
}

// commandErrorFromHelperResult reads fallback.{status,signal,stdout,stderr,
// timedOut,error}; a past async-only fallback shape used ignored keys, so a
// helper-process death reported "exit 1" with empty output. (B11) Building the
// fallback in one place keeps the twins' error fidelity identical.
function helperDeathError(command, err, timeoutMs, idleTimeoutMs) {
  const result = parseHookCommandHelperResult(err.stdout);
  return commandErrorFromHelperResult(command, result, {
    status: err.status,
    signal: err.signal,
    stdout: result.stdout ?? err.stdout ?? "",
    stderr: result.stderr ?? err.stderr ?? "",
    timedOut: err.killed || err.code === "ETIMEDOUT" || result.timedOut,
    timeoutMs,
    idleTimeoutMs,
    timeoutKind: result.timeoutKind,
    error: err.message,
  });
}

function finishHookShellCommand(command, raw, timeoutMs, idleTimeoutMs) {
  const result = parseHookCommandHelperResult(raw);
  if ((result.status ?? 0) !== 0 || result.timedOut || result.error) {
    throw commandErrorFromHelperResult(command, result, { timeoutMs, idleTimeoutMs });
  }
  return result;
}

function runHookShellCommand(command, {
  cwd,
  timeoutMs = VERIFY_COMMAND_TIMEOUT_MS,
  idleTimeoutMs = null,
} = {}) {
  let raw = "";
  try {
    raw = execFileSync(process.execPath, ["-e", VERIFY_COMMAND_HELPER_SCRIPT, hookShellCommandPayload(command, cwd, timeoutMs, idleTimeoutMs)], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: hookShellHelperTimeout(timeoutMs),
      maxBuffer: VERIFY_COMMAND_HELPER_MAX_BUFFER,
    });
  } catch (err) {
    throw helperDeathError(command, err, timeoutMs, idleTimeoutMs);
  }
  return finishHookShellCommand(command, raw, timeoutMs, idleTimeoutMs);
}

async function runHookShellCommandAsync(command, {
  cwd,
  timeoutMs = VERIFY_COMMAND_TIMEOUT_MS,
  idleTimeoutMs = null,
} = {}) {
  let raw = "";
  try {
    raw = await execFileText(process.execPath, ["-e", VERIFY_COMMAND_HELPER_SCRIPT, hookShellCommandPayload(command, cwd, timeoutMs, idleTimeoutMs)], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: hookShellHelperTimeout(timeoutMs),
      maxBuffer: VERIFY_COMMAND_HELPER_MAX_BUFFER,
    });
  } catch (err) {
    throw helperDeathError(command, err, timeoutMs, idleTimeoutMs);
  }
  return finishHookShellCommand(command, raw, timeoutMs, idleTimeoutMs);
}

export function __testHookCommandHelperScript() {
  return VERIFY_COMMAND_HELPER_SCRIPT;
}

export function __testRunHookShellCommand(command, opts = {}) {
  return runHookShellCommand(command, opts);
}

export function __testRunHookShellCommandAsync(command, opts = {}) {
  return runHookShellCommandAsync(command, opts);
}

// ─── secrets_scan ───────────────────────────────────────────────────────────
//
// Scans staged files for leaked credentials before commit.
// ctx: { cwd: string, paths?: string[] }
//


// Shared secrets-scan evaluators: which files scan, how a file's content is
// judged, and how findings render live once — the twins keep only the git
// subprocess gathering. (Past twin-drift bug B10 lived exactly here: the async
// scan fed whole-file content to the diff-only scanner and silently found
// nothing.)
function scannableStagedFiles(staged) {
  return staged.split("\n").filter(Boolean).filter((file) => !BINARY_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

// A local SQLite filename in an example is a path, not a connection
// credential. Keep scanning its value for every other signature. The
// blocking staged-file scan always sees the original line.
function scopedAdvisoryLine(file, line) {
  if (file.endsWith(".env.example")
    && /^DATABASE_URL\s*=\s*(["']?)file:\.\/(?:[\w-]+\/)*[\w-]+\.(?:db|sqlite3?)\1\s*$/i.test(line)) {
    return line.slice(line.indexOf("=") + 1);
  }
  return line;
}

function secretsFindingsForContent(file, content, { scoped = false } = {}) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = scoped ? scopedAdvisoryLine(file, lines[i]) : lines[i];
    for (const { re, label } of SECRET_PATTERNS) {
      if (re.test(line)) {
        findings.push(`  ${file}:${i + 1} — ${label}`);
      }
    }
  }
  return findings;
}

function secretsBlockResult(findings, { advisory = false } = {}) {
  if (findings.length === 0) return { ok: true, output: "" };
  const output = [
    advisory ? "SECRET PATTERNS DETECTED — SCOPED COMMIT CONTINUES" : "SECRETS DETECTED — COMMIT BLOCKED",
    "",
    ...findings.slice(0, 20),
    findings.length > 20 ? `  ... and ${findings.length - 20} more` : "",
    "",
    advisory ? "Review these added lines for unintended credentials." : "Remove the secrets before committing.",
    "If these are false positives, set skip_hook_secrets_scan=true in Posse admin.",
  ].filter(Boolean).join("\n");
  return { ok: false, output, findings: findings.slice(0, 20) };
}

// A git check that could not RUN (sync gate busy, posse-git unavailable) is
// not evidence of a clean tree. Security gates fail closed on that class and
// stay fail-open only when git itself ran and said no (isGitCommandFailure),
// matching the pre-native-cutover failure surface.
function gitInfraBlockResult(gateName, err) {
  return {
    ok: false,
    output: [
      `${gateName} blocked: git checks could not run (${String(err?.message || err).split("\n")[0]}).`,
      "This is a git-access failure, not a clean scan. Retry once git access is restored.",
    ].join("\n"),
  };
}

// One `cat-file --batch` fetches every staged blob in a single native call
// (each sync git call is a full posse-git spawn, so per-file `git show` made
// guarded commits pay N spawns).
const STAGED_BATCH_MAX_BUFFER = GIT_CAPTURE_MAX_BYTES;

function stagedBatchInput(files) {
  return `${files.map((file) => `:${file}`).join("\n")}\n`;
}

function parseStagedBatch(buf, files) {
  const bodies = new Map();
  let cursor = 0;
  for (const file of files) {
    const nl = buf.indexOf(0x0a, cursor);
    if (nl === -1) break;
    const header = buf.subarray(cursor, nl).toString("utf-8");
    cursor = nl + 1;
    const parts = header.split(" ");
    const size = Number(parts[2]);
    if (parts.length < 3 || !Number.isFinite(size)) {
      // "<spec> missing" — no body line follows.
      bodies.set(file, null);
      continue;
    }
    bodies.set(file, buf.subarray(cursor, cursor + size).toString("utf-8"));
    cursor += size + 1;
  }
  return bodies;
}

function stagedContentsBatch(cwd, files) {
  if (files.length === 0) return new Map();
  try {
    const buf = gitExecBuffer(["cat-file", "--batch"], cwd, {
      input: stagedBatchInput(files),
      maxBuffer: STAGED_BATCH_MAX_BUFFER,
    });
    return parseStagedBatch(buf, files);
  } catch {
    return null;
  }
}

async function stagedContentsBatchAsync(cwd, files) {
  if (files.length === 0) return new Map();
  try {
    const buf = await gitExecBufferAsync(["cat-file", "--batch"], cwd, {
      input: stagedBatchInput(files),
      maxBuffer: STAGED_BATCH_MAX_BUFFER,
    });
    return parseStagedBatch(buf, files);
  } catch {
    return null;
  }
}

function normalizedWorkingTreeScanPaths(paths = []) {
  return [...new Set(paths.map(_normalizeRepoPath).filter(Boolean))]
    .filter((file) => !BINARY_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function workingTreeScanTarget(cwd, file) {
  const root = path.resolve(cwd);
  const lexical = resolvePathWithin(root, file, { allowEqual: false, followSymlinks: false });
  if (!lexical) return null;
  // Resolve the parent first: a final symlink is safe to scan as its link text,
  // but a symlinked parent must not redirect the read outside the repository.
  if (!resolvePathWithin(root, path.dirname(lexical))) return null;
  return lexical;
}

function findingsForWorkingTreeContent(file, stat, content) {
  if (!stat.isSymbolicLink() && !stat.isFile()) return [];
  return secretsFindingsForContent(file, content, { scoped: true });
}

// Scoped commits compare the exact working-tree bytes against HEAD, including
// staged edits. Existing fixture credentials outside added lines are not new
// findings. Untracked files have no base, so every line is new.
function scopedSecretDiffArgs(paths) {
  return ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", "HEAD", "--", ...paths];
}

function scopedSecretDiffFindings(diff) {
  const findings = [];
  let file = "";
  let lineNumber = 0;
  for (const line of String(diff).split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = "";
      lineNumber = 0;
    } else if (line.startsWith("+++ ") && lineNumber === 0) {
      let name = line.slice(4);
      if (name.startsWith('"')) {
        try { name = JSON.parse(name); } catch { /* retain git's quoted path */ }
      }
      file = name.replace(/^b\//, "");
    } else if (line.startsWith("@@ ")) {
      lineNumber = Number(line.match(/\+(\d+)/)?.[1] || 0);
    } else if (line.startsWith("+") && file) {
      const added = scopedAdvisoryLine(file, line.slice(1));
      for (const { re, label } of SECRET_PATTERNS) {
        if (re.test(added)) findings.push(`  ${file}:${lineNumber} — ${label}`);
      }
      lineNumber++;
    } else if (line.startsWith(" ")) lineNumber++;
  }
  return findings;
}

function secretsScanWorkingTreePaths(cwd, paths = []) {
  const files = normalizedWorkingTreeScanPaths(paths);
  if (!files.length) return { ok: true, output: "" };
  const findings = [];
  let newFiles;
  try {
    // An unborn repository has no baseline; scan all requested content.
    let head = false;
    try { gitExec(["rev-parse", "--verify", "HEAD"], cwd); head = true; }
    catch (err) { if (!isGitCommandFailure(err)) throw err; }
    if (head) {
      findings.push(...scopedSecretDiffFindings(gitExec(scopedSecretDiffArgs(files), cwd, { trim: false })));
      newFiles = gitExec(["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...files], cwd, { trim: false }).split("\0").filter(Boolean);
    } else newFiles = files;
  } catch (err) { return gitInfraBlockResult("Scoped secrets scan", err); }
  for (const file of newFiles) {
    const fullPath = workingTreeScanTarget(cwd, file);
    if (!fullPath) continue;
    try {
      const stat = fs.lstatSync(fullPath);
      const content = stat.isSymbolicLink() ? fs.readlinkSync(fullPath, "utf-8")
        : stat.isFile() ? fs.readFileSync(fullPath, "utf-8") : "";
      findings.push(...findingsForWorkingTreeContent(file, stat, content));
    } catch { continue; }
  }
  return secretsBlockResult(findings, { advisory: true });
}

async function secretsScanWorkingTreePathsAsync(cwd, paths = []) {
  const files = normalizedWorkingTreeScanPaths(paths);
  if (!files.length) return { ok: true, output: "" };
  const findings = [];
  let newFiles;
  try {
    let head = false;
    try { await gitExecAsync(["rev-parse", "--verify", "HEAD"], cwd); head = true; }
    catch (err) { if (!isGitCommandFailure(err)) throw err; }
    if (head) {
      findings.push(...scopedSecretDiffFindings(await gitExecAsync(scopedSecretDiffArgs(files), cwd, { trim: false })));
      newFiles = (await gitExecAsync(["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...files], cwd, { trim: false })).split("\0").filter(Boolean);
    } else newFiles = files;
  } catch (err) { return gitInfraBlockResult("Scoped secrets scan", err); }
  for (const file of newFiles) {
    const fullPath = workingTreeScanTarget(cwd, file);
    if (!fullPath) continue;
    try {
      const stat = await fs.promises.lstat(fullPath);
      const content = stat.isSymbolicLink() ? await fs.promises.readlink(fullPath, "utf-8")
        : stat.isFile() ? await fs.promises.readFile(fullPath, "utf-8") : "";
      findings.push(...findingsForWorkingTreeContent(file, stat, content));
    } catch { continue; }
  }
  return secretsBlockResult(findings, { advisory: true });
}

function secretsScan({ cwd, paths = null }) {
  // Scoped native commits build their index inside Rust. Scan the exact
  // working-tree paths that transaction will receive so Posse's deterministic
  // gate still runs before any native index or ref mutation.
  if (Array.isArray(paths)) return secretsScanWorkingTreePaths(cwd, paths);
  let staged;
  try {
    staged = gitExec(["diff", "--cached", "--name-only", "--diff-filter=ACM"], cwd).trim();
  } catch (err) {
    if (!isGitCommandFailure(err)) return gitInfraBlockResult("Secrets scan", err);
    return { ok: true, output: "" };
  }

  if (!staged) return { ok: true, output: "" };

  const files = scannableStagedFiles(staged);
  const stagedContents = stagedContentsBatch(cwd, files);
  const findings = [];
  for (const file of files) {
    let content = stagedContents?.get(file);
    if (content == null) {
      const fullPath = path.join(cwd, file);
      if (!fs.existsSync(fullPath)) continue;
      try { content = fs.readFileSync(fullPath, "utf-8"); } catch { continue; }
    }
    findings.push(...secretsFindingsForContent(file, content));
  }

  return secretsBlockResult(findings);
}

async function secretsScanAsync({ cwd, paths = null }) {
  if (Array.isArray(paths)) return secretsScanWorkingTreePathsAsync(cwd, paths);
  let staged;
  try {
    staged = (await gitExecAsync(["diff", "--cached", "--name-only", "--diff-filter=ACM"], cwd)).trim();
  } catch (err) {
    if (!isGitCommandFailure(err)) return gitInfraBlockResult("Secrets scan", err);
    return { ok: true, output: "" };
  }

  if (!staged) return { ok: true, output: "" };

  const files = scannableStagedFiles(staged);
  const stagedContents = await stagedContentsBatchAsync(cwd, files);
  const findings = [];
  for (const file of files) {
    let content = stagedContents?.get(file);
    if (content == null) {
      const fullPath = path.join(cwd, file);
      if (!fs.existsSync(fullPath)) continue;
      try { content = await fs.promises.readFile(fullPath, "utf-8"); } catch { continue; }
    }
    findings.push(...secretsFindingsForContent(file, content));
  }

  return secretsBlockResult(findings);
}

// ─── post_dev_verify ────────────────────────────────────────────────────────
//
// Runs the configured pre_assess_cmd after commit, before assessment.
// If the command fails, blocks so assessment is skipped (no point assessing
// code that doesn't build).
// ctx: { cwd: string }
//
// Shared failure formatter for verify-command hooks. Keeps only the tail of
// the captured output to avoid flooding logs. The heading is caller-supplied
// (post_dev_verify vs pre_push_gate word their blocks differently).
function verifyCommandFailureOutput(heading, cmd, err, tailLines) {
  const raw = ((err.stdout || "") + "\n" + (err.stderr || "")).trim();
  return [
    heading,
    `Command: ${cmd}`,
    "",
    raw.split("\n").slice(-tailLines).join("\n"),
  ].join("\n");
}

function postDevVerify({ cwd }) {
  const cmd = readSettingText("canonical_verify_cmd", cwd) || readSettingText("pre_assess_cmd");
  if (!cmd) return { ok: true, output: "" };
  const policy = verificationHookPolicy(cwd);

  try {
    runHookShellCommand(cmd, {
      cwd,
      timeoutMs: policy.wall_timeout_ms,
      idleTimeoutMs: policy.idle_timeout_ms,
    });
    return { ok: true, output: "" };
  } catch (err) {
    return { ok: false, output: postDevVerifyFailureOutput(cmd, err),
      signal: err.signal || null, timedOut: err.timedOut === true, timeoutKind: err.timeoutKind || null };
  }
}

async function postDevVerifyAsync({ cwd }) {
  const cmd = readSettingText("canonical_verify_cmd", cwd) || readSettingText("pre_assess_cmd");
  if (!cmd) return { ok: true, output: "" };
  const policy = verificationHookPolicy(cwd);

  try {
    await runHookShellCommandAsync(cmd, {
      cwd,
      timeoutMs: policy.wall_timeout_ms,
      idleTimeoutMs: policy.idle_timeout_ms,
    });
    return { ok: true, output: "" };
  } catch (err) {
    return { ok: false, output: postDevVerifyFailureOutput(cmd, err),
      signal: err.signal || null, timedOut: err.timedOut === true, timeoutKind: err.timeoutKind || null };
  }
}

function postDevVerifyFailureOutput(cmd, err) {
  return verifyCommandFailureOutput(`Build/lint verification failed (exit ${err.status ?? "?"})`, cmd, err, 80);
}

// —— pre_push_gate ——————————————————————————————————————————————————————————————
//
// Final deterministic guard before pushing the target branch.
// Checks for a dirty tree, obvious env-file mistakes in unpushed commits,
// secret-looking additions in the push diff, and optionally runs a project-
// level verification command.
//
// ctx: { cwd: string, targetBranch?: string }
//
// Config:
//   pre_push_verify_cmd   Optional command to run before push

// Shared pre-push evaluators: every block decision and its user-visible
// wording lives once so the twins cannot drift (the risky-push and verify
// messages had already diverged between them before this extraction).
function prePushBlock(lines) {
  return { ok: false, output: ["Push blocked by pre-push gate.", ...lines].join("\n") };
}

function riskyPushConfigBlock(riskyPushConfigs) {
  if (riskyPushConfigs.length === 0) return null;
  return prePushBlock([
    "Remote push configuration could publish Posse recovery snapshot refs:",
    ...riskyPushConfigs.slice(0, 10).map((entry) => `  ${entry.key}=${entry.value}`),
    "Run Posse once to rewrite remote push refspecs, or set remote.<name>.push to HEAD/refs/heads only.",
  ]);
}

function dirtyStatusBlock(status) {
  if (!status) return null;
  const relevantStatus = status
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => !_isRuntimePath(line.slice(3).trim()));
  if (relevantStatus.length === 0) return null;
  return prePushBlock([
    "Working tree is not clean:",
    ...relevantStatus.slice(0, 20),
  ]);
}

function envFileBlock(names) {
  const envFiles = names
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => /(^|\/)\.env($|\.)/i.test(line));
  if (envFiles.length === 0) return null;
  return prePushBlock([
    "Unpushed commits include .env-style files:",
    ...envFiles.slice(0, 10).map((file) => `  ${file}`),
  ]);
}

function pushDiffSecretsBlock(findings) {
  if (findings.length === 0) return null;
  return prePushBlock([
    "Possible secrets detected in unpushed diff:",
    ...findings.slice(0, 10).map((finding) => `  ${finding}`),
  ]);
}

// The unpushed diff is scanned in one capture when it fits. Vendored data can
// push it past posse-git's per-call capture ceiling, which refuses rather than
// truncates; the scan then re-reads the diff per path group, halving any group
// that is still too large, so no single capture exceeds the ceiling and only
// one group's diff is held at a time. Rename/copy pairs stay in one group so
// rename detection, and so the added-line set, matches the whole-range diff.
// Pathspec groups stay well under the Windows command-line limit.
const PUSH_DIFF_GROUP_PATHSPEC_CHARS = 16 * 1024;

function pushDiffArgs(range, group = null) {
  const args = ["diff", range, "--unified=0"];
  return group ? ["--literal-pathspecs", ...args, "--", ...group.flat()] : args;
}

function pushDiffPathspecGroups(nameStatus) {
  const fields = String(nameStatus || "").split("\0");
  const groups = [];
  let group = [];
  let chars = 0;
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) continue;
    const width = /^[RC]/.test(status) ? 2 : 1;
    const unit = fields.slice(i, i + width).filter(Boolean);
    i += width;
    // A deletion adds no lines to scan.
    if (status === "D" || unit.length === 0) continue;
    const size = unit.reduce((sum, file) => sum + file.length + 1, 0);
    if (group.length > 0 && chars + size > PUSH_DIFF_GROUP_PATHSPEC_CHARS) {
      groups.push(group);
      group = [];
      chars = 0;
    }
    group.push(unit);
    chars += size;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

function splitOversizedPushDiffGroup(group, err) {
  if (!isGitCaptureLimitError(err)) throw err;
  if (group.length > 1) {
    const half = Math.ceil(group.length / 2);
    return [group.slice(0, half), group.slice(half)];
  }
  const error = new Error(`unpushed diff of ${group[0].join(" -> ")} exceeds one native git capture`, { cause: err });
  error.oversizedPushDiffPaths = group[0];
  throw error;
}

function pushDiffSecretFindings(cwd, upstream, nativeParity) {
  const range = `${upstream}..HEAD`;
  const capture = (group) => gitExec(pushDiffArgs(range, group), cwd, {
    maxBuffer: GIT_CAPTURE_MAX_BYTES,
    trim: false,
    nativeParity,
  });
  try {
    return _scanTextForSecrets(capture(null));
  } catch (err) {
    if (!isGitCaptureLimitError(err)) throw err;
  }
  const pending = pushDiffPathspecGroups(
    gitExec(["diff", "--name-status", "-z", range], cwd, { trim: false, nativeParity }),
  );
  const findings = [];
  while (pending.length > 0) {
    const group = pending.shift();
    try {
      findings.push(..._scanTextForSecrets(capture(group)));
    } catch (err) {
      pending.unshift(...splitOversizedPushDiffGroup(group, err));
    }
  }
  return findings;
}

async function pushDiffSecretFindingsAsync(cwd, upstream, nativeParity) {
  const range = `${upstream}..HEAD`;
  const capture = (group) => gitExecAsync(pushDiffArgs(range, group), cwd, {
    maxBuffer: GIT_CAPTURE_MAX_BYTES,
    trim: false,
    nativeParity,
  });
  try {
    return _scanTextForSecrets(await capture(null));
  } catch (err) {
    if (!isGitCaptureLimitError(err)) throw err;
  }
  const pending = pushDiffPathspecGroups(
    await gitExecAsync(["diff", "--name-status", "-z", range], cwd, { trim: false, nativeParity }),
  );
  const findings = [];
  while (pending.length > 0) {
    const group = pending.shift();
    try {
      findings.push(..._scanTextForSecrets(await capture(group)));
    } catch (err) {
      pending.unshift(...splitOversizedPushDiffGroup(group, err));
    }
  }
  return findings;
}

// One file whose diff alone exceeds the native ceiling cannot be scanned. That
// is not a clean scan, so the push stays blocked, naming the file.
function oversizedPushDiffBlock(err) {
  if (!err?.oversizedPushDiffPaths) return null;
  const ceilingMiB = Math.round(GIT_NATIVE_MAX_CAPTURE_BYTES / (1024 * 1024));
  return prePushBlock([
    `Secrets scan could not read the unpushed diff of ${err.oversizedPushDiffPaths.join(" -> ")}:`,
    `it is larger than one posse-git capture (${ceilingMiB} MiB). This is not a clean scan.`,
  ]);
}

function prePushVerifyFailure(verifyCmd, err) {
  return {
    ok: false,
    output: verifyCommandFailureOutput(
      `Push blocked by pre-push verify command (exit ${err.status ?? "?"}).`,
      verifyCmd,
      err,
      40,
    ),
  };
}

function reservedRuntimePathPushBlock(names) {
  const paths = Array.isArray(names)
    ? names
    : String(names || "").split(names?.includes?.("\0") ? "\0" : "\n").filter(Boolean);
  const blocked = filterPosseRuntimePaths(paths);
  if (blocked.length === 0) return null;
  return prePushBlock([
    `Push blocked: HEAD tracks reserved Posse runtime path(s): ${blocked.slice(0, 10).join(", ")}.`,
    "Remove them from Git tracking before pushing.",
  ]);
}

// `upstream` names the commit the push starts from when HEAD tracks nothing
// (a detached candidate): the .env and secret scans then cover upstream..HEAD
// exactly as they would for a tracked branch, instead of being skipped.
function prePushGate({ cwd, nativeParity = {}, upstream: explicitUpstream = null }) {
  const riskyBlock = riskyPushConfigBlock(snapshotPublishingPushConfigs(cwd, nativeParity));
  if (riskyBlock) return riskyBlock;

  let status = "";
  try {
    status = gitExec(["status", "--porcelain"], cwd, { nativeParity }).trim();
  } catch (err) {
    if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    return { ok: true, output: "" };
  }

  const dirtyBlock = dirtyStatusBlock(status);
  if (dirtyBlock) return dirtyBlock;

  try {
    const tracked = gitExec(["ls-tree", "-rz", "--name-only", "HEAD"], cwd, { nativeParity, trim: false });
    const runtimeBlock = reservedRuntimePathPushBlock(tracked);
    if (runtimeBlock) return runtimeBlock;
  } catch (err) {
    return gitInfraBlockResult("Reserved runtime path check", err);
  }

  let upstream = explicitUpstream ? String(explicitUpstream) : "";
  if (!upstream) {
    try {
      upstream = gitExec(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd, { nativeParity }).trim();
    } catch (err) {
      // no upstream is allowed; infra failures are not
      if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    }
  }

  if (upstream) {
    try {
      const names = gitExec(["diff", "--name-only", `${upstream}..HEAD`], cwd, { nativeParity }).trim();
      const envBlock = envFileBlock(names);
      if (envBlock) return envBlock;

      const secretsBlock = pushDiffSecretsBlock(pushDiffSecretFindings(cwd, upstream, nativeParity));
      if (secretsBlock) return secretsBlock;
    } catch (err) {
      const oversizedBlock = oversizedPushDiffBlock(err);
      if (oversizedBlock) return oversizedBlock;
      // best effort for git failures only
      if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    }
  }

  const verifyCmd = readSettingText("canonical_verify_cmd", cwd) || readSettingText("pre_push_verify_cmd");
  if (verifyCmd) {
    const policy = verificationHookPolicy(cwd);
    try {
      runHookShellCommand(verifyCmd, {
        cwd,
        timeoutMs: policy.wall_timeout_ms,
        idleTimeoutMs: policy.idle_timeout_ms,
      });
    } catch (err) {
      return prePushVerifyFailure(verifyCmd, err);
    }
  }

  return { ok: true, output: "" };
}

async function prePushGateAsync({ cwd, nativeParity = {}, upstream: explicitUpstream = null }) {
  const riskyBlock = riskyPushConfigBlock(await snapshotPublishingPushConfigsAsync(cwd, nativeParity));
  if (riskyBlock) return riskyBlock;

  let status = "";
  try {
    status = (await gitExecAsync(["status", "--porcelain"], cwd, { nativeParity })).trim();
  } catch (err) {
    if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    return { ok: true, output: "" };
  }

  const dirtyBlock = dirtyStatusBlock(status);
  if (dirtyBlock) return dirtyBlock;

  try {
    const tracked = await gitExecAsync(["ls-tree", "-rz", "--name-only", "HEAD"], cwd, { nativeParity, trim: false });
    const runtimeBlock = reservedRuntimePathPushBlock(tracked);
    if (runtimeBlock) return runtimeBlock;
  } catch (err) {
    return gitInfraBlockResult("Reserved runtime path check", err);
  }

  let upstream = explicitUpstream ? String(explicitUpstream) : "";
  if (!upstream) {
    try {
      upstream = (await gitExecAsync(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd, { nativeParity })).trim();
    } catch (err) {
      // no upstream is allowed; infra failures are not
      if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    }
  }

  if (upstream) {
    try {
      const names = (await gitExecAsync(["diff", "--name-only", `${upstream}..HEAD`], cwd, { nativeParity })).trim();
      const envBlock = envFileBlock(names);
      if (envBlock) return envBlock;

      const secretsBlock = pushDiffSecretsBlock(await pushDiffSecretFindingsAsync(cwd, upstream, nativeParity));
      if (secretsBlock) return secretsBlock;
    } catch (err) {
      const oversizedBlock = oversizedPushDiffBlock(err);
      if (oversizedBlock) return oversizedBlock;
      // best effort for git failures only
      if (!isGitCommandFailure(err)) return gitInfraBlockResult("Pre-push gate", err);
    }
  }

  const verifyCmd = readSettingText("canonical_verify_cmd", cwd) || readSettingText("pre_push_verify_cmd");
  if (verifyCmd) {
    const policy = verificationHookPolicy(cwd);
    try {
      await runHookShellCommandAsync(verifyCmd, {
        cwd,
        timeoutMs: policy.wall_timeout_ms,
        idleTimeoutMs: policy.idle_timeout_ms,
      });
    } catch (err) {
      return prePushVerifyFailure(verifyCmd, err);
    }
  }

  return { ok: true, output: "" };
}

function _scanTextForSecrets(text) {
  const findings = [];
  const lines = String(text || "").split("\n");
  for (const line of lines) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const addedText = line.slice(1);
    for (const { re, label } of SECRET_PATTERNS) {
      if (re.test(addedText)) findings.push(`${label}: ${addedText.slice(0, 160)}`);
    }
  }
  return findings;
}
