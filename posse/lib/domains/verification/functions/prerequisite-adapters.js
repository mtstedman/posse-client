import { nodeToolSpawnSpec } from "../../environments/functions/node-package-manager-runtime.js";
import { commandSpawnSpec } from "../../../shared/platform/functions/command-launch.js";
// Lock-backed dependency readiness for repository verification. These
// adapters are intentionally narrower than the interactive dependency doctor:
// they never invent dependencies, update a lockfile, or run lifecycle scripts.

import { NODE_PACKAGE_MANAGER_EXECUTABLES } from "../../../catalog/node-package-managers.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { withDependencyInstallLock } from "../../../shared/concurrency/functions/dependency-install-lock.js";
import { detectNodePackageManager } from "../../../shared/tools/functions/node-package-manager.js";
import { applyManagedPythonRuntimeEnv, envPathIncludesDir } from "../../runtime/functions/paths.js";
import {
  resolveManagedPythonRuntimeForProject,
  resolveManagedPythonTestToolchain,
} from "../../runtime/functions/python-runtime.js";
import { inspectManagedPythonTestToolchain } from "../../environments/functions/python-test-toolchain.js";
import { nodePrerequisiteContext, nodePrerequisiteReady } from "./node-prerequisite-context.js";
import {
  DEFAULT_VERIFICATION_DEPENDENCY_NETWORK_POLICY,
  VERIFICATION_DEPENDENCY_NETWORK_POLICIES,
  VERIFICATION_DEPENDENCY_LOCK_INVALID,
} from "../../../catalog/verification.js";

export { VERIFICATION_DEPENDENCY_NETWORK_POLICIES } from "../../../catalog/verification.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const TERMINATION_GRACE_MS = 250;
const TERMINATION_SETTLE_MS = 5_000;

function exists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function directoryExists(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function hashFile(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function executableName(command) {
  const value = String(command || "").trim();
  const match = value.match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  return path.basename(match?.[1] || match?.[2] || match?.[3] || "").toLowerCase();
}

function combinedOutput(receipt = {}) {
  return `${receipt?.stdout || ""}\n${receipt?.stderr || ""}`.toLowerCase();
}

function normalizedNetworkPolicy(value) {
  const policy = String(value || DEFAULT_VERIFICATION_DEPENDENCY_NETWORK_POLICY).trim().toLowerCase();
  return VERIFICATION_DEPENDENCY_NETWORK_POLICIES.includes(policy)
    ? policy
    : DEFAULT_VERIFICATION_DEPENDENCY_NETWORK_POLICY;
}

function nodeDetection(projectDir) {
  const detected = detectNodePackageManager(projectDir);
  return detected.lock ? detected : null;
}

function pythonRequirements(projectDir) {
  const file = path.join(projectDir, "requirements.txt");
  if (!exists(file)) return null;
  const logicalLines = fs.readFileSync(file, "utf8")
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+#.*$/, "").trim())
    .filter(Boolean);
  if (logicalLines.length === 0) return { file, safe: false, reason: "requirements.txt is empty" };
  const unsafe = logicalLines.find((line) => (
    line.startsWith("-")
    || !/^[A-Za-z0-9_.-]+(?:\[[A-Za-z0-9_.,-]+\])?==[^\s;]+(?:\s+--hash=sha256:[a-f0-9]{64})+(?:\s*;.*)?$/i.test(line)
  ));
  const hasPytest = logicalLines.some((line) => /^pytest(?:\[[^\]]+\])?==/i.test(line));
  return unsafe
    ? { file, safe: false, reason: "requirements.txt must use exact == pins and sha256 hashes for every requirement" }
    : !hasPytest
      ? { file, safe: false, reason: "hash-pinned requirements.txt must declare pytest for verification repair" }
    : { file, safe: true, reason: null };
}

function pythonExecutable(projectDir) {
  const relative = process.platform === "win32"
    ? path.join(".venv", "Scripts", "python.exe")
    : path.join(".venv", "bin", "python");
  const command = path.join(projectDir, relative);
  return exists(command) ? command : null;
}

// The managed venv Posse provisions for the primary checkout (boot dependency
// sync / doctor). Its directory is keyed on the primary's path and manifest
// hash, so resolving it from a worktree path names a runtime nobody built.
function managedPythonRuntime(projectDir, posseRoot = null) {
  const primary = primaryCheckoutFor(projectDir) || path.resolve(projectDir);
  try {
    const runtime = resolveManagedPythonRuntimeForProject({
      projectDir: primary,
      ...(posseRoot ? { posseRoot } : {}),
    });
    if (runtime) return { ...runtime, primary };
    const shared = inspectManagedPythonTestToolchain(posseRoot || undefined);
    return shared.ready
      ? { ...resolveManagedPythonTestToolchain(posseRoot || undefined), ready: true, primary }
      : null;
  } catch {
    return null;
  }
}

function managedPythonRuntimeActive(projectDir, { env = process.env, posseRoot = null } = {}) {
  const runtime = managedPythonRuntime(projectDir, posseRoot);
  return Boolean(runtime && exists(runtime.python) && envPathIncludesDir(env, runtime.binDir));
}

/**
 * Put the primary checkout's ready managed venv, or the installation-level
 * selected-language test toolchain for a marker-less repo, on the verifier's
 * PATH. The frozen test runner inherits process.env, so a runtime created
 * after startup is invisible to it until this runs.
 */
export function activateManagedPythonRuntimeFromPrimary(root, { env = process.env, posseRoot = null } = {}) {
  const runtime = managedPythonRuntime(root, posseRoot);
  if (!runtime) return { ok: false, reason: "managed_python_runtime_missing" };
  if (!runtime.ready) return { ok: false, reason: "managed_python_runtime_not_ready", runtime_dir: runtime.runtimeDir };
  applyManagedPythonRuntimeEnv(env, runtime);
  return { ok: true, primary: runtime.primary, runtime_dir: runtime.runtimeDir, python: runtime.python };
}

// A package runner or a project's installed bin resolves its tool from
// node_modules, as a package manager script does.
function nodeModulesBinCommand(command) {
  const match = String(command || "").trim().match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  return /(?:^|\/)node_modules\/\.bin\/[^/]+$/i.test((match?.[1] || match?.[2] || match?.[3] || "").replace(/\\/g, "/"));
}

function selectedEcosystems({ projectDir, command, receipt }) {
  const executable = executableName(command);
  const output = combinedOutput(receipt);
  const selected = new Set();
  if (NODE_PACKAGE_MANAGER_EXECUTABLES.includes(executable)
    || ["node", "node.exe", "npx", "npx.cmd", "pnpx", "pnpx.cmd", "bunx"].includes(executable)
    || nodeModulesBinCommand(command)) {
    selected.add("node");
  }
  if (/^(?:python(?:\d+(?:\.\d+)*)?|py|pytest(?:-\d+(?:\.\d+)*)?)(?:\.exe)?$/.test(executable)
    || /\b(?:pytest|python):?\s*(?:not found|command not found)|no module named ['"]?pytest/i.test(output)) {
    selected.add("python");
  }
  if (["composer", "composer.bat", "php", "php.exe", "phpunit", "phpunit.bat"].includes(executable)
    || /vendor[\\/]autoload\.php|class ["'][^"']+["'] not found/i.test(output)) {
    selected.add("composer");
  }
  if (["go", "go.exe"].includes(executable) || /\bgo:\s+(?:command )?not found/i.test(output)) selected.add("go");
  if (["cargo", "cargo.exe"].includes(executable) || /\bcargo:\s+(?:command )?not found/i.test(output)) selected.add("cargo");

  // A package script can hide the missing runner. Only add an ecosystem when
  // its manifest is present, so arbitrary stderr text cannot authorize work.
  if (selected.has("node") && /(?:pytest|python)/i.test(output) && pythonRequirements(projectDir)) selected.add("python");
  if (selected.has("node") && /\b(?:cargo|rustc)\b/i.test(output) && exists(path.join(projectDir, "Cargo.toml"))) selected.add("cargo");
  if (selected.has("node") && /\bgo\b/i.test(output) && exists(path.join(projectDir, "go.mod"))) selected.add("go");
  return [...selected];
}

// A submodule keeps its repository in the superproject's `.git/modules/<name>`
// and names its checkout there as `core.worktree`.
function configuredWorkTree(commonDir) {
  let text = "";
  try { text = fs.readFileSync(path.join(commonDir, "config"), "utf8"); } catch { return null; }
  const core = /^\s*\[core\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/mu.exec(text);
  const worktree = core && /^\s*worktree\s*=\s*(.+?)\s*$/mu.exec(core[1]);
  return worktree ? path.resolve(commonDir, worktree[1].replace(/^"(.*)"$/u, "$1")) : null;
}

// The primary checkout of a work-item worktree. A linked worktree's `.git`
// is a file naming its private gitdir under `<common>/worktrees/<name>`;
// that gitdir's `commondir` file (or its position) yields the shared `.git`.
// Read directly so the probe needs neither a git binary nor the native
// daemon; a standalone clone (real `.git` directory) has no primary.
export function primaryCheckoutFor(root) {
  try {
    const requestedRoot = path.resolve(root);
    root = requestedRoot;
    while (!fs.existsSync(path.join(root, ".git")) && path.dirname(root) !== root) root = path.dirname(root);
    const dotGit = path.join(root, ".git");
    if (!fs.statSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+?)\s*$/mu.exec(fs.readFileSync(dotGit, "utf8"));
    if (!match) return null;
    const gitDir = path.resolve(root, match[1]);
    let commonDir;
    const commonFile = path.join(gitDir, "commondir");
    if (exists(commonFile)) {
      commonDir = path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim());
    } else if (path.basename(path.dirname(gitDir)) === "worktrees") {
      commonDir = path.dirname(path.dirname(gitDir));
    } else {
      return null;
    }
    const primary = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : configuredWorkTree(commonDir);
    if (!primary) return null;
    if (path.resolve(primary) === path.resolve(root) || !directoryExists(primary)) return null;
    const corresponding = path.join(primary, path.relative(root, requestedRoot));
    return directoryExists(corresponding) ? corresponding : null;
  } catch {
    return null;
  }
}

const LINK_SCAN_SKIP = new Set(["node_modules", ".git", ".posse", ".posse-worktrees", "dist", "build", "vendor", "target", ".venv"]);

// Package roots in the primary checkout that already carry installed
// dependencies: the repository root plus workspace packages up to three
// levels deep, which covers pnpm/yarn/npm workspaces without parsing globs.
export function installedNodeRoots(primary, { maxDepth = 3, maxRoots = 32 } = {}) {
  return installedPackageRoots(primary, "package.json", "node_modules", { maxDepth, maxRoots });
}

export function installedComposerRoots(primary, { maxDepth = 3, maxRoots = 32 } = {}) {
  return installedPackageRoots(primary, "composer.json", "vendor", { maxDepth, maxRoots });
}

function installedPackageRoots(primary, manifest, dependencies, { maxDepth, maxRoots }) {
  const out = [];
  const stack = [{ dir: primary, depth: 0 }];
  while (stack.length > 0 && out.length < maxRoots) {
    const { dir, depth } = stack.pop();
    if (exists(path.join(dir, manifest)) && directoryExists(path.join(dir, dependencies))) {
      out.push(path.relative(primary, dir).replace(/\\/g, "/") || ".");
    }
    if (depth >= maxDepth) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isDirectory() || LINK_SCAN_SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
      stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return out;
}

// A real `node_modules` directory whose entries link to the primary's. The
// common ignore form `node_modules/` matches a directory but never a symlink,
// and an unignored link is a commit hazard, so the directory itself is real.
function linkNodeModulesEntries(source, target) {
  fs.mkdirSync(target, { recursive: true });
  const kind = process.platform === "win32" ? "junction" : "dir";
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    try { fs.lstatSync(to); continue; } catch { /* absent */ }
    if (entry.isDirectory() || (entry.isSymbolicLink() && directoryExists(from))) {
      fs.symlinkSync(from, to, kind);
    } else if (process.platform === "win32") {
      // Directory junctions work without Windows developer mode, file
      // symlinks do not. Copy the small root metadata/bin proxy files.
      fs.copyFileSync(from, to);
    } else {
      // pnpm state files and similar are read, never written, by checks.
      fs.symlinkSync(from, to, "file");
    }
  }
}

/**
 * A work-item worktree starts with no installed dependencies, and an offline
 * install cannot reproduce every lockfile entry (git-hosted packages are
 * never store tarballs). The primary checkout already holds the exact
 * install for this lockfile, so link its node_modules into the worktree
 * when the lockfiles match. The caller's repository-state guard still fails
 * closed if the repository does not ignore node_modules.
 */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function lockedVersions(dependencyDir, lock) {
  if (path.basename(dependencyDir) === "vendor") {
    return new Map([...(lock?.packages || []), ...(lock?.["packages-dev"] || [])].map((entry) => [entry?.name, entry?.version]));
  }
  return new Map(Object.entries(lock?.packages || {}).filter(([key]) => key.startsWith("node_modules/")).map(([key, entry]) => [key, entry?.version]));
}

/**
 * Whether an installed node_modules or vendor directory holds exactly the
 * packages a lockfile pins, from the record each package manager writes on
 * install. Null when that record is missing or unreadable.
 */
export function installedDependenciesMatchLockfile(dependencyDir, lockfileText) {
  let lock;
  try { lock = JSON.parse(lockfileText); } catch { return null; }
  const vendor = path.basename(dependencyDir) === "vendor";
  const record = readJson(path.join(dependencyDir, vendor ? "composer/installed.json" : ".package-lock.json"));
  // A v1 npm lockfile has no per-path package map to compare.
  if (!record || (!vendor && (!lock?.packages || typeof lock.packages !== "object"))) return null;
  const installed = vendor
    ? new Map((Array.isArray(record) ? record : record.packages || []).map((entry) => [entry?.name, entry?.version]))
    : lockedVersions(dependencyDir, record);
  const wanted = lockedVersions(dependencyDir, lock);
  // npm skips optional packages built for other platforms (esbuild, rollup)
  // and leaves them out of its install record.
  const optional = (name) => !vendor && Boolean(lock.packages[name]?.optional || lock.packages[name]?.devOptional);
  for (const name of installed.keys()) if (!wanted.has(name)) return false;
  for (const [name, version] of wanted) {
    if (installed.has(name) ? installed.get(name) !== version : !optional(name)) return false;
  }
  return true;
}

export function linkNodeDependenciesFromPrimaryCheckout(root, { allowDirectory = () => true } = {}) {
  const detected = nodeDetection(root);
  if (!detected) return { ok: false, reason: "node_lockfile_missing" };
  const primary = primaryCheckoutFor(root);
  if (!primary) return { ok: false, reason: "no_primary_checkout" };
  const primaryLock = path.join(primary, detected.lock);
  const worktreeLock = path.join(root, detected.lock);
  if (!exists(primaryLock) || hashFile(primaryLock) !== hashFile(worktreeLock)) {
    return { ok: false, reason: "primary_lockfile_mismatch", primary };
  }
  // The primary's install is synced only at run boot. A merge since then can
  // change its lockfile without reinstalling; install here instead.
  if (installedDependenciesMatchLockfile(path.join(primary, "node_modules"), fs.readFileSync(primaryLock, "utf8")) === false) {
    return { ok: false, reason: "primary_install_stale", primary };
  }
  const linked = [];
  const realRoot = fs.realpathSync(root);
  for (const rel of installedNodeRoots(primary)) {
    const targetDir = rel === "." ? root : path.join(root, rel);
    if (!directoryExists(targetDir)) continue;
    // A tracked symlinked package directory must not carry links outside this checkout.
    const realTarget = path.relative(realRoot, fs.realpathSync(targetDir));
    if (realTarget === ".." || realTarget.startsWith(`..${path.sep}`) || path.isAbsolute(realTarget)) continue;
    const target = path.join(targetDir, "node_modules");
    if (!allowDirectory(target)) continue;
    let present = false;
    try { fs.lstatSync(target); present = true; } catch { present = false; }
    if (present) continue;
    const source = path.join(rel === "." ? primary : path.join(primary, rel), "node_modules");
    linkNodeModulesEntries(source, target);
    linked.push(rel === "." ? "node_modules" : `${rel}/node_modules`);
  }
  if (linked.length === 0 && !directoryExists(path.join(root, "node_modules"))) {
    return { ok: false, reason: "primary_node_modules_missing", primary };
  }
  return { ok: true, primary, linked };
}

// Composer's generated autoloader and bin proxies resolve every path from
// their own __DIR__, and PHP resolves symlinks there. Linked to the primary,
// they would autoload the project's own classes from the primary checkout and
// test main instead of this worktree. Copy those small generated files so
// their __DIR__ stays in the worktree; link only the installed packages
// (including composer/* packages that share the generated files' directory).
const COMPOSER_GENERATED_VENDOR_FILES = new Set(["autoload.php"]);
const COMPOSER_GENERATED_VENDOR_DIRS = new Set(["composer", "bin"]);

function linkComposerVendorEntries(source, target, { depth = 0 } = {}) {
  fs.mkdirSync(target, { recursive: true });
  const kind = process.platform === "win32" ? "junction" : "dir";
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    try { fs.lstatSync(to); continue; } catch { /* absent */ }
    const isDir = entry.isDirectory() || (entry.isSymbolicLink() && directoryExists(from));
    if (depth === 0 && isDir && COMPOSER_GENERATED_VENDOR_DIRS.has(entry.name)) {
      linkComposerVendorEntries(from, to, { depth: 1 });
    } else if (isDir) {
      fs.symlinkSync(from, to, kind);
    } else if (process.platform === "win32" || depth === 1 || COMPOSER_GENERATED_VENDOR_FILES.has(entry.name)) {
      // verbatimSymlinks keeps legacy relative bin links inside this vendor/.
      fs.cpSync(from, to, { verbatimSymlinks: true });
    } else {
      fs.symlinkSync(from, to, "file");
    }
  }
}

/**
 * A work-item worktree has no vendor/ (it is ignored and never checked out),
 * so `composer test` fails with `vendor/bin/phpunit: not found`. The primary
 * checkout holds the install for this composer.lock; reuse it when the locks
 * match, as node_modules is reused. The repository-state guard still fails
 * closed if the repository does not ignore vendor/.
 */
export function linkComposerVendorFromPrimaryCheckout(root) {
  if (!exists(path.join(root, "composer.lock"))) return { ok: false, reason: "composer_lockfile_missing" };
  const primary = primaryCheckoutFor(root);
  if (!primary) return { ok: false, reason: "no_primary_checkout" };
  return linkComposerVendorFromCheckout(root, primary);
}

export function linkComposerVendorFromCheckout(root, primary) {
  const worktreeLock = path.join(root, "composer.lock");
  if (!exists(worktreeLock)) return { ok: false, reason: "composer_lockfile_missing" };
  const primaryLock = path.join(primary, "composer.lock");
  if (!exists(primaryLock) || hashFile(primaryLock) !== hashFile(worktreeLock)) {
    return { ok: false, reason: "primary_lockfile_mismatch", primary };
  }
  // Root autoload mappings and configuration are not fully represented by
  // composer.lock. Generated autoloaders from a different manifest can load
  // the wrong classes even when every package version still matches.
  const primaryManifest = path.join(primary, "composer.json");
  const worktreeManifest = path.join(root, "composer.json");
  if (exists(primaryManifest) !== exists(worktreeManifest)
    || (exists(primaryManifest) && hashFile(primaryManifest) !== hashFile(worktreeManifest))) {
    return { ok: false, reason: "primary_manifest_mismatch", primary };
  }
  const source = path.join(primary, "vendor");
  if (!exists(path.join(source, "autoload.php"))) return { ok: false, reason: "primary_vendor_missing", primary };
  if (installedDependenciesMatchLockfile(source, fs.readFileSync(primaryLock, "utf8")) === false) {
    return { ok: false, reason: "primary_install_stale", primary };
  }
  const target = path.join(root, "vendor");
  let present = false;
  try { fs.lstatSync(target); present = true; } catch { present = false; }
  // Never merge into a partial install the worktree already has.
  if (present) return { ok: false, reason: "worktree_vendor_present", primary };
  linkComposerVendorEntries(source, target);
  return { ok: true, primary, linked: ["vendor"] };
}

function commandSpec(ecosystem, projectDir, networkPolicy, { posseRoot = null } = {}) {
  const offline = networkPolicy === "cache_only";
  if (ecosystem === "node") {
    const detected = nodeDetection(projectDir);
    if (!detected) return { ok: false, reason: "node_lockfile_missing" };
    const lockPath = path.join(projectDir, detected.lock);
    // Installs use the package manager's own store/cache: that is where the
    // primary checkout's install came from, so an offline repair can be
    // satisfied. A private empty cache could never be, so it is not used.
    if (detected.manager === "npm") return {
      ok: true,
      command: process.platform === "win32" ? "npm.cmd" : "npm",
      args: ["ci", "--include=optional", "--ignore-scripts", ...(offline ? ["--offline"] : [])],
      lockPath,
      generated: ["node_modules"],
    };
    if (detected.manager === "pnpm") return {
      ok: true,
      command: process.platform === "win32" ? "pnpm.cmd" : "pnpm",
      args: ["install", "--frozen-lockfile", "--ignore-scripts", ...(offline ? ["--offline"] : [])],
      lockPath,
      generated: ["node_modules"],
    };
    if (detected.manager === "yarn") return {
      ok: true,
      command: process.platform === "win32" ? "yarn.cmd" : "yarn",
      args: ["install", "--frozen-lockfile", "--ignore-scripts", ...(offline ? ["--offline"] : [])],
      lockPath,
      generated: ["node_modules"],
    };
    return {
      ok: true,
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["install", "--frozen-lockfile", "--ignore-scripts", ...(offline ? ["--offline"] : [])],
      lockPath,
      generated: ["node_modules"],
    };
  }
  if (ecosystem === "composer") {
    const lockPath = path.join(projectDir, "composer.lock");
    if (!exists(lockPath)) return { ok: false, reason: "composer_lockfile_missing" };
    return {
      ok: true,
      command: "composer",
      args: ["install", "--no-interaction", "--no-progress", "--no-ansi", "--no-scripts", "--no-plugins"],
      env: offline ? { COMPOSER_DISABLE_NETWORK: "1" } : {},
      lockPath,
      generated: ["vendor"],
    };
  }
  if (ecosystem === "python") {
    const requirements = pythonRequirements(projectDir);
    if (!requirements?.safe) return { ok: false, reason: requirements?.reason || "hash_pinned_requirements_missing" };
    const args = ["-m", "pip", "install", "--require-hashes", "--only-binary=:all:", ...(offline ? ["--no-index"] : []), "-r", requirements.file];
    const python = pythonExecutable(projectDir);
    if (python) {
      return { ok: true, command: python, args, lockPath: requirements.file, generated: [".venv"] };
    }
    // Without an isolated .venv, install into the primary's managed venv,
    // but only from the requirements it was provisioned from: one work
    // item's edits must not change the runtime every other one shares.
    const runtime = managedPythonRuntime(projectDir, posseRoot);
    if (!runtime || !exists(runtime.python)) return { ok: false, reason: "python_verification_requires_existing_.venv" };
    const primaryRequirements = path.join(runtime.primary, "requirements.txt");
    if (!exists(primaryRequirements) || hashFile(primaryRequirements) !== hashFile(requirements.file)) {
      return { ok: false, reason: "primary_requirements_mismatch" };
    }
    return {
      ok: true,
      command: runtime.python,
      args,
      lockPath: requirements.file,
      generated: [],
      activatePythonRuntime: runtime,
    };
  }
  if (ecosystem === "go") {
    const lockPath = path.join(projectDir, "go.sum");
    if (!exists(path.join(projectDir, "go.mod")) || !exists(lockPath)) return { ok: false, reason: "go_mod_and_sum_required" };
    return {
      ok: true,
      command: "go",
      args: ["mod", "download"],
      env: { GOFLAGS: "-mod=readonly", ...(offline ? { GOPROXY: "off" } : {}) },
      lockPath,
      generated: [],
    };
  }
  if (ecosystem === "cargo") {
    const lockPath = path.join(projectDir, "Cargo.lock");
    if (!exists(path.join(projectDir, "Cargo.toml")) || !exists(lockPath)) return { ok: false, reason: "cargo_toml_and_lock_required" };
    return {
      ok: true,
      command: "cargo",
      args: ["fetch", "--locked", ...(offline ? ["--offline"] : [])],
      // cargo test must see the same registry/cache as this repair. An isolated
      // CARGO_HOME here was discarded before the verifier started.
      lockPath,
      generated: ["target"],
    };
  }
  return { ok: false, reason: "unsupported_verification_ecosystem" };
}

function appendBounded(current, chunk) {
  const next = `${current}${String(chunk || "")}`;
  return next.length <= MAX_OUTPUT_BYTES ? next : next.slice(-MAX_OUTPUT_BYTES);
}

function killProcessTree(child, { force = false } = {}) {
  if (process.platform !== "win32" && child?.pid) {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return;
    } catch {
      // Fall through to the direct child when it never became a process group.
    }
  }
  if (process.platform === "win32" && child?.pid) {
    try {
      const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (result?.status === 0) return;
    } catch {
      // Fall through to the direct child.
    }
  }
  try { child?.kill?.(force ? "SIGKILL" : "SIGTERM"); } catch { /* best effort */ }
}

export function runVerificationPrerequisiteCommand(command, args, {
  cwd,
  windowsVerbatimArguments = false,
  env = {},
  inheritEnv = true,
  posseRoot = undefined,
  input = null,
  signal = null,
  timeoutMs = 10 * 60 * 1000,
} = {}) {
  if (signal?.aborted) return Promise.resolve({ ok: false, status: "cancelled", code: null, reason: "cancelled", stdout: "", stderr: "" });
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    let timer = null;
    let forceTimer = null;
    let settleTimer = null;
    let terminationResult = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (settleTimer) clearTimeout(settleTimer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve({ stdout, stderr, ...result });
    };
    const terminate = (result) => {
      if (settled || terminationResult) return;
      terminationResult = result;
      killProcessTree(child);
      // Do not let the direct child's close event win the race and turn a
      // cancellation into a generic non-zero exit. Always perform the bounded
      // group-wide KILL pass before resolving, because a descendant can ignore
      // TERM after its group leader has already exited.
      forceTimer = setTimeout(() => {
        killProcessTree(child, { force: true });
        finish(terminationResult);
      }, TERMINATION_GRACE_MS);
      forceTimer.unref?.();
      settleTimer = setTimeout(() => {
        child?.stdout?.destroy?.();
        child?.stderr?.destroy?.();
        child?.unref?.();
        finish(result);
      }, TERMINATION_SETTLE_MS);
      settleTimer.unref?.();
    };
    const onAbort = () => terminate({ ok: false, status: "cancelled", code: null, reason: "cancelled" });
    try {
      // Explicit isolation (for example database provisioning) must not gain
      // toolchain paths or package-manager settings from the host installation.
      const invocation = inheritEnv
        ? nodeToolSpawnSpec(command, args, { env: { ...process.env, ...env }, posseRoot })
        : { ...commandSpawnSpec(command, args, { env }), env: { ...env } };
      child = spawn(invocation.command, invocation.args, {
        cwd,
        detached: process.platform !== "win32",
        env: invocation.env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments ?? windowsVerbatimArguments,
        stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ ok: false, status: "blocked", code: null, reason: error?.code || "spawn_failed", stdout, stderr });
      return;
    }
    timer = setTimeout(() => terminate({
      ok: false,
      status: "blocked",
      code: null,
      reason: "dependency_repair_timeout",
    }), Math.max(1000, Number(timeoutMs) || 10 * 60 * 1000));
    timer.unref?.();
    child.stdout?.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.on("error", (error) => {
      if (!terminationResult) finish({ ok: false, status: "blocked", code: null, reason: error?.code || "spawn_failed" });
    });
    child.on("close", (code) => {
      if (!terminationResult) finish({ ok: code === 0, status: code === 0 ? "passed" : "blocked", code, reason: code === 0 ? null : "dependency_repair_failed" });
    });
    if (input != null) {
      child.stdin?.on("error", () => {}); // a command may exit before consuming input
      child.stdin?.end(input);
    }
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function defaultGitStatus(projectDir) {
  return runVerificationPrerequisiteCommand("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: projectDir,
    timeoutMs: 30_000,
  }).then((result) => result.ok ? result.stdout : null);
}

function verificationResult(ecosystem, status, detail = {}) {
  return {
    actionability: "infrastructure",
    retry_class: status === "cancelled" ? "none" : "verification_infrastructure",
    ...detail,
    ecosystem,
    status,
    ok: status === "passed",
    ...(status === "side_effect_detected" ? { actionability: "repository_cleanup" } : {}),
  };
}

function classifyRepairFailure(run, networkPolicy) {
  if (run?.ok) return { reason: null, network_required: false, credentials_required: false };
  const output = `${run?.stdout || ""}\n${run?.stderr || ""}`;
  const credentialsRequired = /\b(?:401|403|unauthorized|forbidden|authentication required|invalid token|credentials?)\b/i.test(output);
  const cacheCorrupt = /\b(?:integrity|checksum|corrupt|unexpected end of (?:file|data)|invalid tar|bad archive)\b/i.test(output);
  const cacheMiss = networkPolicy === "cache_only" && /\b(?:offline|cache miss|not in cache|no cached|could not resolve|network is disabled|goproxy=off)\b/i.test(output);
  const lockInvalid = (
    /npm ci[^\n]*can only install with an existing package-lock\.json/i.test(output)
    || /(?:missing|invalid):[^\n]+from lock file/i.test(output)
    || /ERR_PNPM_OUTDATED_LOCKFILE/i.test(output)
    || /(?:frozen[- ]lockfile|lockfile)[^\n]*(?:outdated|needs to be updated|would have changed|not up to date)/i.test(output)
  );
  return {
    reason: lockInvalid
      ? VERIFICATION_DEPENDENCY_LOCK_INVALID
      : credentialsRequired
      ? "verification_dependency_credentials_required"
      : cacheCorrupt
        ? "verification_dependency_cache_corrupt"
        : cacheMiss
          ? "verification_dependency_cache_miss"
          : run?.reason || "dependency_repair_failed",
    network_required: cacheMiss,
    credentials_required: credentialsRequired,
    implementation_required: lockInvalid,
  };
}

export const VERIFICATION_PREREQUISITE_ADAPTERS = Object.freeze(Object.fromEntries(
  ["node", "composer", "python", "go", "cargo"].map((ecosystem) => [ecosystem, Object.freeze({
    detect(input) {
      return selectedEcosystems(input).includes(ecosystem);
    },
    probe({ projectDir, env = process.env, posseRoot = null }) {
      if (ecosystem === "node") return directoryExists(path.join(projectDir, "node_modules"));
      if (ecosystem === "composer") return exists(path.join(projectDir, "vendor", "autoload.php"));
      if (ecosystem === "python") {
        return Boolean(pythonExecutable(projectDir)) || managedPythonRuntimeActive(projectDir, { env, posseRoot });
      }
      return exists(path.join(projectDir, ecosystem === "go" ? "go.sum" : "Cargo.lock"));
    },
    repair({ projectDir, networkPolicy, posseRoot = null }) {
      return commandSpec(ecosystem, projectDir, networkPolicy, { posseRoot });
    },
    verify({ projectDir, env = process.env, posseRoot = null }) {
      return this.probe({ projectDir, env, posseRoot });
    },
    explain(result) {
      return result?.reason || `${ecosystem} verification prerequisite unavailable`;
    },
  })]),
));

export async function repairVerificationPrerequisites({
  projectDir,
  command,
  receipt = null,
  networkPolicy = DEFAULT_VERIFICATION_DEPENDENCY_NETWORK_POLICY,
  signal = null,
  timeoutMs = 10 * 60 * 1000,
  onProgress = null,
  runCommand = runVerificationPrerequisiteCommand,
  gitStatus = defaultGitStatus,
  linkFromPrimary = true,
  // The live env the verifier inherits; a managed venv is activated here.
  env = process.env,
  posseRoot = null,
} = {}) {
  const root = path.resolve(String(projectDir || process.cwd()));
  const policy = normalizedNetworkPolicy(networkPolicy);
  const ecosystems = selectedEcosystems({ projectDir: root, command, receipt });
  if (ecosystems.length === 0) {
    return {
      ok: false,
      status: "blocked",
      reason: "no_safe_prerequisite_adapter",
      network_policy: policy,
      results: [],
    };
  }
  if (policy === "disabled") {
    return {
      ok: false,
      status: "blocked",
      reason: "verification_dependency_repair_disabled",
      network_policy: policy,
      results: ecosystems.map((ecosystem) => verificationResult(ecosystem, "blocked", { reason: "network_policy_disabled" })),
    };
  }

  const nodeContext = ecosystems.includes("node") ? nodePrerequisiteContext(root, command, receipt) : null;
  if (nodeContext?.reason) {
    return { ok: false, status: "blocked", reason: nodeContext.reason, network_policy: policy,
      results: [verificationResult("node", "blocked", { reason: nodeContext.reason })] };
  }
  return withDependencyInstallLock(nodeContext?.projectDir || root, async () => {
    const before = await gitStatus(root);
    if (before == null) {
      return { ok: false, status: "blocked", reason: "git_state_unavailable", network_policy: policy, results: [] };
    }
    const results = [];
    for (const ecosystem of ecosystems) {
      const adapter = VERIFICATION_PREREQUISITE_ADAPTERS[ecosystem];
      const dependencyRoot = ecosystem === "node" ? nodeContext.projectDir : root;
      const verify = () => ecosystem === "node"
        ? nodePrerequisiteReady(nodeContext, { env, posseRoot })
        : adapter.verify({ projectDir: dependencyRoot, env, posseRoot });
      if (ecosystem === "node" && linkFromPrimary) {
        let link;
        try { link = linkNodeDependenciesFromPrimaryCheckout(dependencyRoot); } catch (error) { link = { ok: false, reason: error?.code || error?.message || "link_failed" }; }
        if (link.ok && verify()) {
          onProgress?.(`node: linked ${link.linked.join(", ") || "node_modules"} from ${link.primary}`);
          results.push(verificationResult(ecosystem, "passed", {
            reason: null,
            command: "link:primary_checkout",
            linked: link.linked,
            primary_checkout: link.primary,
            lockfile: path.relative(root, path.join(dependencyRoot, nodeDetection(dependencyRoot).lock)),
            lockfile_sha256: hashFile(path.join(dependencyRoot, nodeDetection(dependencyRoot).lock)),
            network_policy: policy,
          }));
          continue;
        }
        if (link.reason) onProgress?.(`node: primary checkout link unavailable (${link.reason}); installing`);
      }
      if (ecosystem === "composer" && linkFromPrimary) {
        let link;
        try { link = linkComposerVendorFromPrimaryCheckout(root); } catch (error) { link = { ok: false, reason: error?.code || error?.message || "link_failed" }; }
        if (link.ok && adapter.verify({ projectDir: root })) {
          onProgress?.(`composer: linked vendor from ${link.primary}`);
          results.push(verificationResult(ecosystem, "passed", {
            reason: null,
            command: "link:primary_checkout",
            linked: link.linked,
            primary_checkout: link.primary,
            lockfile: "composer.lock",
            lockfile_sha256: hashFile(path.join(root, "composer.lock")),
            network_policy: policy,
          }));
          continue;
        }
        if (link.reason) onProgress?.(`composer: primary checkout link unavailable (${link.reason}); installing`);
      }
      if (ecosystem === "python" && linkFromPrimary && !pythonExecutable(root)) {
        let activation;
        try { activation = activateManagedPythonRuntimeFromPrimary(root, { env, posseRoot }); } catch (error) { activation = { ok: false, reason: error?.code || error?.message || "activation_failed" }; }
        if (activation.ok && adapter.verify({ projectDir: root, env, posseRoot })) {
          onProgress?.(`python: using managed runtime ${activation.runtime_dir}`);
          results.push(verificationResult(ecosystem, "passed", {
            reason: null,
            command: "env:managed_python_runtime",
            runtime_dir: activation.runtime_dir,
            primary_checkout: activation.primary,
            network_policy: policy,
          }));
          continue;
        }
        if (activation.reason) onProgress?.(`python: managed runtime unavailable (${activation.reason})`);
      }
      const spec = adapter.repair({ projectDir: dependencyRoot, networkPolicy: policy, posseRoot });
      if (!spec.ok) {
        results.push(verificationResult(ecosystem, "blocked", { reason: spec.reason }));
        continue;
      }
      onProgress?.(`${ecosystem}: ${spec.command} ${spec.args.join(" ")}`);
      const run = await runCommand(spec.command, spec.args, {
        cwd: dependencyRoot,
        env: spec.env,
        posseRoot,
        signal,
        timeoutMs,
      });
      const failure = classifyRepairFailure(run, policy);
      const repairStatus = failure.implementation_required
        ? "failed"
        : run.status === "passed" ? "passed" : run.status;
      results.push(verificationResult(ecosystem, repairStatus, {
        reason: failure.reason,
        network_required: failure.network_required,
        credentials_required: failure.credentials_required,
        actionability: failure.implementation_required ? "implementation" : "infrastructure",
        retry_class: failure.implementation_required ? "none" : "verification_infrastructure",
        command: [spec.command, ...spec.args].join(" "),
        lockfile: path.relative(root, spec.lockPath).replace(/\\/g, "/"),
        lockfile_sha256: hashFile(spec.lockPath),
        network_policy: policy,
        stdout: run.stdout,
        stderr: run.stderr,
      }));
      if (!run.ok) continue;
      if (spec.activatePythonRuntime) applyManagedPythonRuntimeEnv(env, spec.activatePythonRuntime);
      if (!verify()) {
        results[results.length - 1] = verificationResult(ecosystem, "blocked", {
          ...results[results.length - 1],
          reason: "dependency_verification_failed",
          status: "blocked",
          ok: false,
        });
      }
    }
    const after = await gitStatus(root);
    if (after == null || after !== before) {
      return {
        ok: false,
        status: "side_effect_detected",
        reason: after == null ? "git_state_unavailable_after_repair" : "dependency_repair_changed_repository",
        network_policy: policy,
        results: results.map((result) => result.ok
          ? verificationResult(result.ecosystem, "side_effect_detected", { ...result, reason: "dependency_repair_changed_repository" })
          : result),
      };
    }
    const ok = results.length > 0 && results.every((result) => result.ok);
    return {
      ok,
      status: ok
        ? "passed"
        : results.some((result) => result.status === "cancelled")
          ? "cancelled"
          : results.some((result) => result.status === "failed") ? "failed" : "blocked",
      reason: ok ? null : results.find((result) => !result.ok)?.reason || "dependency_repair_failed",
      network_policy: policy,
      results,
    };
  }, { waitMs: timeoutMs, onProgress });
}
