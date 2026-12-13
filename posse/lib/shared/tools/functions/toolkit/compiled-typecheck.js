import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  CARGO_TYPECHECK_UNAVAILABLE_RE,
  COMPILED_TYPECHECK_TIMEOUT_MS,
  GO_SOURCE_EXTENSIONS,
  GO_TYPECHECK_UNAVAILABLE_RE,
  MAX_FAILURES,
  MAX_OUTPUT_CHARS,
  RUST_SOURCE_EXTENSIONS,
} from "../../../../catalog/scoped-verification.js";
import { TEST_SUBPROCESS_ENV_KEYS } from "../../../../catalog/process.js";
import { filterProcessEnv } from "../../../platform/functions/process-env.js";
import { gitExec } from "../../../../domains/git/functions/utils.js";

// The changed-file typecheck for Go and Rust. A changed .go file in a module
// runs `go vet ./...` once at its module root; a changed .rs file in a Cargo
// package runs `cargo check --offline` once at its package root. Both report
// as the typecheck check with project-root coverage, beside the TypeScript
// typecheck of the same change. Neither downloads anything: Go runs with
// GOPROXY=off and GOTOOLCHAIN=local, Cargo with --offline and rustup's
// toolchain auto-install disabled, so an uncached module, crate, or toolchain
// reads as unavailable instead of being fetched or failing the change.

const GO_DIAGNOSTIC_RE = /^(?:vet:\s+)?((?:\.\/)?[^\s:][^:\n]*\.go):(\d+)(?::(\d+))?:\s*(.+)$/u;
const CARGO_DIAGNOSTIC_RE = /^((?:\.\/)?[^\s:][^:\n]*\.rs):(\d+):(\d+):\s*(error(?:\[[A-Z]\d+\])?):\s*(.+)$/u;

function fileExists(filePath) {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function compact(value, max = MAX_OUTPUT_CHARS) {
  const text = String(value || "").trim();
  return text.length <= max ? text : `${text.slice(0, max)}\n... (truncated ${text.length - max} chars)`;
}

function relative(from, to) {
  return path.relative(from, to).replace(/\\/g, "/") || ".";
}

// The nearest directory at or above the file, inside the project, holding
// `marker`. A file outside every module has no compiled typecheck.
function nearestMarkerRoot(projectRoot, file, marker) {
  const root = path.resolve(projectRoot);
  let cursor = path.dirname(path.resolve(root, file));
  while (cursor === root || cursor.startsWith(`${root}${path.sep}`)) {
    if (fileExists(path.join(cursor, marker))) return cursor;
    if (cursor === root) break;
    cursor = path.dirname(cursor);
  }
  return null;
}

function rootsFor(projectRoot, files, extensions, marker) {
  const roots = new Map();
  for (const file of files) {
    if (!extensions.has(path.extname(String(file)).toLowerCase())) continue;
    const root = nearestMarkerRoot(projectRoot, file, marker);
    if (!root) continue;
    if (!roots.has(root)) roots.set(root, []);
    roots.get(root).push(relative(root, path.resolve(projectRoot, file)));
  }
  return roots;
}

// `cargo check` runs the repository's build scripts and proc macros, and both
// tools read repository configuration, so the child gets the environment
// repository tests get (TEST_SUBPROCESS_ENV_KEYS: location, presentation,
// and the operator's Go and Rust settings), never provider keys, Posse
// settings, or registry tokens. The caller's no-download pins go on top.
export function compiledCheckEnvironment(env = {}, sourceEnv = process.env) {
  return { ...filterProcessEnv(sourceEnv, { allowedKeys: TEST_SUBPROCESS_ENV_KEYS }), ...env };
}

export function runCompiledCheckProcess(command, args, cwd, { env = {}, timeoutMs = COMPILED_TYPECHECK_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  const childEnv = compiledCheckEnvironment(env);
  const result = spawnSync(command, args, {
    cwd, env: childEnv, encoding: "utf8", windowsHide: true, shell: false,
    timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024,
  });
  return {
    exitCode: result.status ?? 1,
    signal: result.signal || null,
    timedOut: result.error?.code === "ETIMEDOUT",
    missing: result.error?.code === "ENOENT",
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error?.message || null,
    durationMs: Date.now() - startedAt,
  };
}

// Go reads GOFLAGS from the host. Keep its other flags but pin -mod so a
// host -mod=mod can never rewrite go.mod or go.sum during a check.
function goFlags(moduleRoot) {
  const mode = fileExists(path.join(moduleRoot, "vendor", "modules.txt")) ? "-mod=vendor" : "-mod=readonly";
  const inherited = String(process.env.GOFLAGS || "").split(/\s+/u).filter((flag) => flag && !/^--?mod(?:=|$)/u.test(flag));
  return [...inherited, mode].join(" ");
}

// The module path go.mod declares (`module example.com/m`), or null.
function goModulePath(moduleRoot) {
  try {
    const text = fs.readFileSync(path.join(moduleRoot, "go.mod"), "utf8").replace(/\/\/[^\n]*/gu, "");
    return /^\s*module\s+"?([^\s"]+)"?\s*$/mu.exec(text)?.[1] || null;
  } catch {
    return null;
  }
}

const GO_MISSING_PACKAGE_RE = /(?:no required module provides package|cannot find module providing package)\s+"?([^\s":;]+)/iu;

// A package under the module's own path is never a dependency that is not
// cached: no download could supply it, so naming one (a misspelled or
// deleted import) is a failure of the change.
function goOwnModulePackageMissing(modulePath) {
  return (line) => {
    const missing = modulePath ? GO_MISSING_PACKAGE_RE.exec(line)?.[1] : null;
    return !!missing && (missing === modulePath || missing.startsWith(`${modulePath}/`));
  };
}

function cargoWorkspaceRoot(projectRoot, crateRoot) {
  const root = path.resolve(projectRoot);
  let cursor = crateRoot;
  let workspace = null;
  while (cursor === root || cursor.startsWith(`${root}${path.sep}`)) {
    try {
      if (/^\s*\[workspace\]/mu.test(fs.readFileSync(path.join(cursor, "Cargo.toml"), "utf8"))) workspace = cursor;
    } catch { /* no manifest here */ }
    if (cursor === root) break;
    cursor = path.dirname(cursor);
  }
  return workspace || crateRoot;
}

/** The private build directory a workspace whose target/ Git does not ignore checks into. */
export function cargoPrivateTargetDir(workspaceRoot) {
  return path.join(os.tmpdir(), "posse-cargo-check", createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16));
}

// Cargo builds into <workspace>/target. Use it only when Git ignores it;
// otherwise build in a private directory, kept per workspace for incremental
// reuse, so the check never leaves artifacts in the change it reviews.
function cargoTargetDir(workspaceRoot) {
  try {
    gitExec(["check-ignore", "-q", "target/"], workspaceRoot, { timeoutMs: 10_000 });
    return null;
  } catch {
    return cargoPrivateTargetDir(workspaceRoot);
  }
}

function diagnosticFailures(output, { pattern, root, rule, resolveFile, toFailure }) {
  const failures = [];
  const lines = String(output || "").split(/\r?\n/u);
  for (const line of lines) {
    const match = pattern.exec(line.trimEnd());
    if (!match) {
      // Indented lines continue the diagnostic above them.
      if (/^\s+\S/u.test(line) && failures.length > 0 && failures.at(-1).message.length < 500) {
        failures.at(-1).message += `\n${line.trim()}`;
      }
      continue;
    }
    if (failures.length >= MAX_FAILURES) break;
    const absolute = resolveFile(match[1].replace(/^\.\//u, ""));
    failures.push({
      file: relative(root, absolute),
      line: Number(match[2]) || null,
      column: Number(match[3]) || null,
      rule,
      severity: "error",
      ...toFailure(match),
    });
  }
  return failures;
}

function compiledResult({ rule, command, result, root, targets, unavailablePattern, failures, ownFailure = () => false }) {
  const output = compact(`${result.stdout}\n${result.stderr}`);
  const base = { name: "typecheck", rule, command, targets, durationMs: result.durationMs };
  if (result.missing) {
    return { ...base, status: "unavailable", reason: `toolchain_unavailable: ${rule.split(" ")[0]} executable not found` };
  }
  if (result.timedOut || result.signal) {
    return { ...base, status: "unavailable",
      reason: result.timedOut ? `${rule} did not finish within its time limit` : `${rule} was interrupted (${result.signal})` };
  }
  if (result.exitCode === 0) return { ...base, status: "passed" };
  const lines = output.split("\n");
  const unavailableLine = lines.some(ownFailure) ? null : lines.find((line) => unavailablePattern.test(line));
  if (unavailableLine) {
    return { ...base, status: "unavailable", dependency_unavailable: true,
      reason: `dependency_unavailable: ${unavailableLine.trim().slice(0, 300)}` };
  }
  return { ...base, status: "failed", failures, output: output || `${rule} exited ${result.exitCode}` };
}

function runGoVet(projectRoot, moduleRoot, targets, run) {
  const rootRelative = relative(projectRoot, moduleRoot);
  const command = rootRelative === "." ? "go vet ./..." : `cd ${rootRelative} && go vet ./...`;
  const result = run("go", ["vet", "./..."], moduleRoot, {
    env: { GOPROXY: "off", GOTOOLCHAIN: "local", GOFLAGS: goFlags(moduleRoot) },
  });
  const failures = result.exitCode === 0 ? [] : diagnosticFailures(`${result.stdout}\n${result.stderr}`, {
    pattern: GO_DIAGNOSTIC_RE, root: moduleRoot, rule: "go vet",
    resolveFile: (file) => path.resolve(moduleRoot, file),
    toFailure: (match) => ({ message: match[4].trim() }),
  });
  return compiledResult({ rule: "go vet", command, result, root: moduleRoot, targets,
    unavailablePattern: GO_TYPECHECK_UNAVAILABLE_RE, failures, ownFailure: goOwnModulePackageMissing(goModulePath(moduleRoot)) });
}

function runCargoCheck(projectRoot, crateRoot, targets, run) {
  const rootRelative = relative(projectRoot, crateRoot);
  const workspaceRoot = cargoWorkspaceRoot(projectRoot, crateRoot);
  const lockPath = path.join(workspaceRoot, "Cargo.lock");
  const locked = fileExists(lockPath);
  // A committed lockfile pins resolution; without one, Cargo writes a fresh
  // lockfile, which the check removes again so it never edits the change.
  const args = ["check", "--offline", ...(locked ? ["--locked"] : []), "--message-format", "short"];
  const command = `${rootRelative === "." ? "" : `cd ${rootRelative} && `}cargo ${args.join(" ")}`;
  const targetDir = cargoTargetDir(workspaceRoot);
  let result;
  try {
    result = run("cargo", args, crateRoot, {
      env: { CARGO_NET_OFFLINE: "true", RUSTUP_AUTO_INSTALL: "0", CARGO_TERM_COLOR: "never",
        ...(targetDir ? { CARGO_TARGET_DIR: targetDir } : {}) },
    });
  } finally {
    if (!locked && fileExists(lockPath)) fs.rmSync(lockPath, { force: true });
  }
  // Cargo names files relative to the workspace root; a package-local path
  // is the fallback when the workspace copy does not exist.
  const resolveFile = (file) => [workspaceRoot, crateRoot]
    .map((root) => path.resolve(root, file)).find(fileExists) || path.resolve(workspaceRoot, file);
  const failures = result.exitCode === 0 ? [] : diagnosticFailures(`${result.stdout}\n${result.stderr}`, {
    pattern: CARGO_DIAGNOSTIC_RE, root: crateRoot, rule: "cargo check", resolveFile,
    toFailure: (match) => ({ message: `${match[4]}: ${match[5].trim()}` }),
  });
  return compiledResult({ rule: "cargo check", command, result, root: crateRoot, targets,
    unavailablePattern: CARGO_TYPECHECK_UNAVAILABLE_RE, failures });
}

/**
 * One typecheck entry per Go module and Cargo package the scoped files touch:
 * `{ group: { root, root_relative }, check }`, in the shape the scoped
 * typecheck combines per root. Files outside any module add nothing.
 */
export function compiledTypecheckEntries(projectRoot, files = [], { run = runCompiledCheckProcess } = {}) {
  const root = path.resolve(projectRoot);
  const entries = [];
  for (const [moduleRoot, targets] of rootsFor(root, files, GO_SOURCE_EXTENSIONS, "go.mod")) {
    entries.push({ group: { root: moduleRoot, root_relative: relative(root, moduleRoot) },
      check: runGoVet(root, moduleRoot, targets, run) });
  }
  for (const [crateRoot, targets] of rootsFor(root, files, RUST_SOURCE_EXTENSIONS, "Cargo.toml")) {
    entries.push({ group: { root: crateRoot, root_relative: relative(root, crateRoot) },
      check: runCargoCheck(root, crateRoot, targets, run) });
  }
  return entries;
}
