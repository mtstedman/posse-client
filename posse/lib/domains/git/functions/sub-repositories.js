// lib/domains/git/functions/sub-repositories.js
//
// The git repositories nested in a project's working tree (one level), so
// planning can keep each dev job inside exactly one repository. A job worktree
// of the main repository never holds a sub-repository's files: a gitlink is
// checked out as an empty folder, an untracked or ignored clone is absent, and
// git cannot stage a path inside another repository. Symlinks are never
// sub-repositories; the startup invariant blocks links out of the repository.

import fs from "node:fs";
import path from "node:path";

import { MAIN_REPOSITORY, SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { isPosseRuntimePath } from "../../runtime/functions/ignore.js";
import { nestedRepositoryFolder } from "../../../shared/scope/functions/nested-repository.js";
import { adminGitExec } from "./admin-git-exec.js";
import { gitExec, gitExecAsync } from "./utils.js";

const GITLINK_MODE = "160000";
const LIST_TIMEOUT_MS = 10_000;
const TRACKED_ARGS = Object.freeze(["ls-files", "-s", "-z"]);
// --directory lists a folder holding its own repository once, as "<dir>/",
// without descending into it.
const UNTRACKED_DIR_ARGS = Object.freeze(["ls-files", "-o", "--exclude-standard", "--directory", "-z"]);
const IGNORED_DIR_ARGS = Object.freeze(["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]);

/** A project-relative path in slash form, without "./" or a trailing slash. */
export function normalizeRepositoryPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

function nulEntries(output) {
  return String(output || "").split("\0").filter(Boolean);
}

function gitlinkPaths(output) {
  const paths = [];
  for (const record of nulEntries(output)) {
    const tab = record.indexOf("\t");
    if (tab > 0 && record.startsWith(`${GITLINK_MODE} `)) paths.push(normalizeRepositoryPath(record.slice(tab + 1)));
  }
  return paths;
}

// .gitmodules names paths from the repository root; the project may be a
// subfolder of it, whose prefix ("proj/") ls-files paths do not carry.
function submodulePaths(repoRoot, prefix) {
  let text = "";
  try { text = fs.readFileSync(path.join(repoRoot, ".gitmodules"), "utf8"); } catch { return new Set(); }
  const paths = new Set();
  for (const match of text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gmu)) {
    const repoPath = normalizeRepositoryPath(match[1]);
    if (!prefix) paths.add(repoPath);
    else if (repoPath.startsWith(prefix)) paths.add(repoPath.slice(prefix.length));
  }
  return paths;
}

export function isSubRepositoryCheckout(projectDir, relPath) {
  const folder = path.join(projectDir, relPath);
  try {
    if (!fs.lstatSync(folder).isDirectory()) return false;
    const projectRoot = fs.realpathSync(projectDir);
    const expected = path.join(projectRoot, relPath);
    const relative = path.relative(projectRoot, expected);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || fs.realpathSync(folder) !== expected) return false;
    fs.lstatSync(path.join(folder, ".git"));
    return true;
  } catch {
    return false;
  }
}

// A project outside any repository has no sub-repositories (Posse also runs
// in plain folders); git is not asked, so its failure stays an error.
function insideRepository(projectDir) {
  let directory = path.resolve(projectDir);
  for (;;) {
    try {
      fs.lstatSync(path.join(directory, ".git"));
      return true;
    } catch { /* keep walking up */ }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function nestedFolders(projectDir, output) {
  return nulEntries(output)
    .filter((entry) => entry.endsWith("/"))
    .map(normalizeRepositoryPath)
    .filter((relPath) => relPath && !isPosseRuntimePath(relPath) && isSubRepositoryCheckout(projectDir, relPath));
}

function collectSubRepositories(projectDir, { repoRoot, prefix, tracked, untracked, ignored }) {
  const submodules = submodulePaths(repoRoot, prefix);
  const found = new Map();
  for (const relPath of gitlinkPaths(tracked)) {
    if (!relPath || isPosseRuntimePath(relPath)) continue;
    found.set(relPath, submodules.has(relPath) ? SUB_REPOSITORY_KINDS.SUBMODULE : SUB_REPOSITORY_KINDS.GITLINK);
  }
  for (const relPath of nestedFolders(projectDir, untracked)) {
    if (!found.has(relPath)) found.set(relPath, SUB_REPOSITORY_KINDS.UNTRACKED);
  }
  for (const relPath of nestedFolders(projectDir, ignored)) {
    if (!found.has(relPath)) found.set(relPath, SUB_REPOSITORY_KINDS.IGNORED);
  }
  return [...found.entries()]
    .map(([relPath, kind]) => ({ path: relPath, kind }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

const LIST_OPTIONS = Object.freeze({ timeoutMs: LIST_TIMEOUT_MS, trim: false });
const TOP_OPTIONS = Object.freeze({ timeoutMs: LIST_TIMEOUT_MS });

/**
 * The sub-repositories of the project at `projectDir`, sorted by path, as
 * `{ path, kind }` with `path` relative to `projectDir`. Throws when git
 * cannot list the project; callers report that rather than assume none.
 *
 * @param {string} projectDir
 * @param {(args: string[], cwd: string, options?: object) => string} exec
 * @returns {Array<{ path: string, kind: string }>}
 */
export function listSubRepositories(projectDir, exec) {
  if (!insideRepository(projectDir)) return [];
  return collectSubRepositories(projectDir, {
    repoRoot: path.resolve(String(exec(["rev-parse", "--show-toplevel"], projectDir, TOP_OPTIONS) || "").trim() || projectDir),
    prefix: String(exec(["rev-parse", "--show-prefix"], projectDir, TOP_OPTIONS) || "").trim(),
    tracked: exec([...TRACKED_ARGS], projectDir, LIST_OPTIONS),
    untracked: exec([...UNTRACKED_DIR_ARGS], projectDir, LIST_OPTIONS),
    ignored: exec([...IGNORED_DIR_ARGS], projectDir, LIST_OPTIONS),
  });
}

/**
 * listSubRepositories with an async git runner, for the worker's event loop.
 *
 * @param {string} projectDir
 * @param {(args: string[], cwd: string, options?: object) => Promise<string>} execAsync
 */
export async function listSubRepositoriesAsync(projectDir, execAsync) {
  if (!insideRepository(projectDir)) return [];
  const [toplevel, prefix, tracked, untracked, ignored] = await Promise.all([
    execAsync(["rev-parse", "--show-toplevel"], projectDir, TOP_OPTIONS),
    execAsync(["rev-parse", "--show-prefix"], projectDir, TOP_OPTIONS),
    execAsync([...TRACKED_ARGS], projectDir, LIST_OPTIONS),
    execAsync([...UNTRACKED_DIR_ARGS], projectDir, LIST_OPTIONS),
    execAsync([...IGNORED_DIR_ARGS], projectDir, LIST_OPTIONS),
  ]);
  return collectSubRepositories(projectDir, {
    repoRoot: path.resolve(String(toplevel || "").trim() || projectDir),
    prefix: String(prefix || "").trim(),
    tracked,
    untracked,
    ignored,
  });
}

// Planning compiles before the native pulse is warm (as ignored-paths.js
// notes); these listings are read-only, so system git answers them then.
function planningGitExec(args, cwd, options) {
  try { return gitExec(args, cwd, options); }
  catch { return adminGitExec(args, cwd, options); }
}

/** listSubRepositories with the git route planning uses. */
export function listProjectSubRepositories(projectDir) {
  return listSubRepositories(projectDir, planningGitExec);
}

// Every worktree job's setup asks; projects rarely gain or lose a
// sub-repository between jobs, so one listing serves a short while.
const WORKSPACE_LISTING_MAX_AGE_MS = 30_000;
const workspaceListings = new Map();

/**
 * The project's sub-repositories for job setup, listed at most every 30
 * seconds per project.
 *
 * @param {string} projectDir
 * @param {{ signal?: AbortSignal | null, now?: number }} [options]
 */
export async function listProjectSubRepositoriesForWorkspaceAsync(projectDir, { signal = null, now = Date.now() } = {}) {
  const key = path.resolve(projectDir);
  const cached = workspaceListings.get(key);
  if (cached && now - cached.at < WORKSPACE_LISTING_MAX_AGE_MS) return cached.value;
  const value = await listSubRepositoriesAsync(key, (args, cwd, options) => gitExecAsync(args, cwd, { ...options, signal }));
  workspaceListings.set(key, { at: now, value });
  return value;
}

/**
 * Whether one porcelain status line of the main repository only reports a
 * sub-repository's own state: an untracked clone ("?? lib/"), or a gitlink
 * whose checkout moved or holds edits (" M lib"). That state belongs to the
 * sub-repository, which is checked on its own; it is not the main repository's
 * uncommitted work. A staged pointer change is the main repository's, and a
 * symlink is never a sub-repository.
 *
 * @param {string} projectDir
 * @param {string} line  one untrimmed `git status --porcelain` v1 line
 * @param {(repoPath: string) => string} [toProjectPath] maps the
 *   repository-root path porcelain prints to a project-relative one
 */
export function isSubRepositoryStatePorcelainLine(projectDir, line, toProjectPath = (value) => value) {
  const text = String(line || "");
  const code = text.slice(0, 2);
  if (code !== "??" && code !== " M") return false;
  const relPath = normalizeRepositoryPath(toProjectPath(normalizeRepositoryPath(text.slice(3).replace(/^"|"$/g, ""))));
  return Boolean(relPath) && !relPath.startsWith("../") && !isPosseRuntimePath(relPath) && isSubRepositoryCheckout(projectDir, relPath);
}

/**
 * Whether a project-relative path lies inside a repository nested in the
 * project: some folder between it and the project root holds ".git". Only
 * the file system is read, so per-path validation can afford it.
 *
 * @param {string} projectDir
 * @param {string} relPath
 */
export function isInsideSubRepository(projectDir, relPath) {
  return nestedRepositoryFolder(projectDir, normalizeRepositoryPath(relPath), { stopAt: isPosseRuntimePath }) !== null;
}

/**
 * The repository a project-relative path belongs to: the sub-repository whose
 * folder holds it, or MAIN_REPOSITORY. A sub-repository's own folder name is
 * the main repository's entry for it (a gitlink pointer), so it maps to main.
 *
 * @param {Array<{ path: string }>} subRepositories
 * @param {string} relPath
 */
export function repositoryForPath(subRepositories, relPath) {
  const normalized = normalizeRepositoryPath(relPath);
  for (const repository of subRepositories || []) {
    if (normalized.startsWith(`${repository.path}/`)) return repository.path;
  }
  return MAIN_REPOSITORY;
}

export async function requireProjectSubRepositoryAsync(projectDir, repository, { signal = null } = {}) {
  const entries = await listProjectSubRepositoriesForWorkspaceAsync(projectDir, { signal });
  const primary = path.join(projectDir, repository);
  if (!entries.some(entry => entry.path === repository) || !isSubRepositoryCheckout(projectDir, repository)) {
    throw new Error(`Sub-repository checkout ${repository} is missing`);
  }
  return primary;
}
