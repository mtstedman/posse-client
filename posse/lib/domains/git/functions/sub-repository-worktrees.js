// lib/domains/git/functions/sub-repository-worktrees.js
//
// A work item's workspace mirrors the project checkout: the main repository's
// worktree, with each sub-repository's own worktree mounted at its relative
// path inside it. Co-dependent code (`file:./lib`, relative imports) resolves
// as it does in the project, a job in the main repository reads its
// sub-repositories there, and a job in a sub-repository works in its mount.
//
// The main worktree's status stays clean around a mount: a gitlink mount
// starts at the commit the main branch records, and after a sub-repository
// commit the main branch records the new commit (recordSubRepositoryPointer).
// An untracked clone's mount is excluded through .git/info/exclude, as Posse's
// runtime paths are. Git skips nested repositories in `clean -fd[x]` and
// `reset --hard`, so main-worktree cleanup never reaches into a mount; it
// refuses `worktree remove` while mounts exist, so cleanup unmounts first.

import fs from "node:fs";
import path from "node:path";

import { POINTER_SUB_REPOSITORY_KINDS, SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { ensurePosseGitInfoExclude } from "../../runtime/functions/ignore.js";
import { isAbortError } from "../../runtime/functions/yield.js";
import { gitCommitAllAsync } from "./commit-scope.js";
import { isSubRepositoryCheckout, listProjectSubRepositoriesForWorkspaceAsync } from "./sub-repositories.js";
import { gitExecAsync } from "./utils.js";

const MOUNT_GIT_TIMEOUT_MS = 60_000;
const MOUNT_EXCLUDE_HEADER = "# Posse sub-repository mounts (auto-added)";

async function git(args, cwd, signal) {
  return String(await gitExecAsync(args, cwd, { signal, timeoutMs: MOUNT_GIT_TIMEOUT_MS }) || "").trim();
}

async function gitSucceeds(args, cwd, signal) {
  try {
    await gitExecAsync(args, cwd, { signal, timeoutMs: MOUNT_GIT_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (isAbortError(error)) throw error;
    return false;
  }
}

export const SUB_REPOSITORY_MOUNT_DIRTY = "SUB_REPOSITORY_MOUNT_DIRTY";

function mountError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Where `repository` is mounted inside a main-repository worktree. */
export function subRepositoryMountPath(mainWorktree, repository) {
  return path.join(mainWorktree, ...String(repository).split("/"));
}

// Real paths, so two spellings of one folder (a symlinked temp dir) compare equal.
function realPath(folder) {
  try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); }
}

async function commonGitDir(cwd, signal) {
  return realPath(path.resolve(cwd, await git(["rev-parse", "--git-common-dir"], cwd, signal)));
}

function isEmptyFolder(folder) {
  try {
    return fs.lstatSync(folder).isDirectory() && fs.readdirSync(folder).length === 0;
  } catch {
    return false;
  }
}

// The commit the main worktree records for a gitlink sub-repository, when
// the sub-repository has it; null for clones and unknown commits.
async function recordedPointer(subPrimary, mainWorktree, subRepository, signal) {
  if (!POINTER_SUB_REPOSITORY_KINDS.has(subRepository.kind)) return null;
  try {
    const recorded = await git(["rev-parse", `HEAD:./${subRepository.path}`], mainWorktree, signal);
    if (/^[0-9a-f]{40,64}$/.test(recorded) && await gitSucceeds(["cat-file", "-e", `${recorded}^{commit}`], subPrimary, signal)) {
      return recorded;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
  }
  return null;
}

// The commit a new mount starts at: the pointer the main worktree records for
// a gitlink (its status then stays clean), else the sub-repository's
// checked-out commit.
async function mountBase(subPrimary, mainWorktree, subRepository, signal) {
  return await recordedPointer(subPrimary, mainWorktree, subRepository, signal)
    || git(["rev-parse", "HEAD"], subPrimary, signal);
}

// An untracked clone shows in every worktree of the main repository as
// "?? lib/". Excluding it once, in the shared .git/info/exclude, keeps it out
// of the main repository's status everywhere; it is not the main repository's
// to commit.
async function excludeUntrackedMount(projectDir, repository, signal) {
  const commonDir = await commonGitDir(projectDir, signal);
  const prefix = await git(["rev-parse", "--show-prefix"], projectDir, signal);
  const rule = `/${prefix}${repository}/`;
  const excludeFile = path.join(commonDir, "info", "exclude");
  let text = "";
  try { text = fs.readFileSync(excludeFile, "utf8"); } catch { /* created below */ }
  const lines = text.split(/\r?\n/);
  if (lines.includes(rule)) return false;
  const block = lines.includes(MOUNT_EXCLUDE_HEADER) ? [rule] : [MOUNT_EXCLUDE_HEADER, rule];
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.appendFileSync(excludeFile, `${text && !text.endsWith("\n") ? "\n" : ""}${block.join("\n")}\n`);
  return true;
}

/**
 * Ensure the work item's worktree of one sub-repository is mounted inside the
 * main worktree, and return where. With `branchName`, the mount is on that
 * branch: the existing one, or a new one created at the mount's commit when
 * `createBranch` (the first sub-repository job of the work item). Without a
 * branch yet, a main-repository job gets a detached mount to read.
 *
 * @param {object} options
 * @param {string} options.projectDir       the project (main repository) checkout
 * @param {string} options.mainWorktree     the work item's main-repository worktree (project folder)
 * @param {{ path: string, kind: string }} options.subRepository
 * @param {string} options.branchName       the work item's branch name, shared by every repository
 * @param {boolean} [options.createBranch]
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ mountPath: string, branch: string | null, created: boolean }>}
 */
export async function ensureSubRepositoryMountAsync({
  projectDir,
  mainWorktree,
  subRepository,
  branchName,
  createBranch = false,
  signal = null,
}) {
  const subPrimary = path.join(projectDir, subRepository.path);
  if (!isSubRepositoryCheckout(projectDir, subRepository.path)) {
    throw mountError("SUB_REPOSITORY_MISSING", `Sub-repository ${subRepository.path} is no longer a git repository in the project`);
  }
  const mountPath = subRepositoryMountPath(mainWorktree, subRepository.path);
  const branchRef = branchName ? `refs/heads/${branchName}` : null;
  const branchExists = branchRef ? await gitSucceeds(["rev-parse", "--verify", "--quiet", branchRef], subPrimary, signal) : false;
  if (subRepository.kind === SUB_REPOSITORY_KINDS.UNTRACKED) await excludeUntrackedMount(projectDir, subRepository.path, signal);

  ensurePosseGitInfoExclude(subPrimary);

  if (fs.existsSync(path.join(mountPath, ".git"))) {
    if (await commonGitDir(mountPath, signal) !== await commonGitDir(subPrimary, signal)) {
      throw mountError("SUB_REPOSITORY_MOUNT_FOREIGN", `${mountPath} holds a repository other than the project's ${subRepository.path}`);
    }
    const current = await git(["branch", "--show-current"], mountPath, signal);
    // A detached mount follows the commit the main worktree records, which a
    // target refresh may have moved since it was mounted. A clean mount only:
    // nothing is overwritten.
    if (!current) {
      const recorded = await recordedPointer(subPrimary, mainWorktree, subRepository, signal);
      if (recorded && recorded !== await git(["rev-parse", "HEAD"], mountPath, signal)
        && !await git(["status", "--porcelain", "--untracked-files=no"], mountPath, signal)) {
        await git(["switch", "--quiet", "--detach", recorded], mountPath, signal);
      }
    }
    if (!branchName || current === branchName || (!branchExists && !createBranch)) {
      return { mountPath, branch: current || null, created: false };
    }
    // Switching between the detached start and the work item's branch: a new
    // branch starts at the mount's commit, so no file changes.
    await git(branchExists ? ["switch", "--quiet", branchName] : ["switch", "--quiet", "-c", branchName], mountPath, signal);
    return { mountPath, branch: branchName, created: !branchExists };
  }

  if (fs.existsSync(mountPath)) {
    // A fresh main worktree checks a gitlink out as an empty folder.
    if (!isEmptyFolder(mountPath)) {
      throw mountError("SUB_REPOSITORY_MOUNT_OCCUPIED", `${mountPath} already holds files that are not a worktree of ${subRepository.path}`);
    }
    fs.rmdirSync(mountPath);
  }
  fs.mkdirSync(path.dirname(mountPath), { recursive: true });
  // A removed main worktree can leave the branch registered to a mount that
  // no longer exists.
  await gitSucceeds(["worktree", "prune"], subPrimary, signal);
  if (branchExists) {
    await git(["worktree", "add", "--quiet", mountPath, branchName], subPrimary, signal);
    return { mountPath, branch: branchName, created: false };
  }
  const base = await mountBase(subPrimary, mainWorktree, subRepository, signal);
  if (branchName && createBranch) {
    await git(["worktree", "add", "--quiet", "-b", branchName, mountPath, base], subPrimary, signal);
    return { mountPath, branch: branchName, created: true };
  }
  await git(["worktree", "add", "--quiet", "--detach", mountPath, base], subPrimary, signal);
  return { mountPath, branch: null, created: false };
}

/**
 * After a sub-repository commit, record the mounted commit on the main
 * worktree's branch (gitlink sub-repositories only), so the main worktree
 * stays clean and the work item's main branch names the sub-repository
 * commit it was built with.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.mainWorktree
 * @param {{ path: string, kind: string }} options.subRepository
 * @param {number | null} [options.wiId]
 * @param {AbortSignal | null} [options.signal]
 * @returns {Promise<{ recorded: boolean, commit: string | null, pointer: string | null }>}
 */
export async function recordSubRepositoryPointerAsync({ projectDir, mainWorktree, subRepository, wiId = null, signal = null }) {
  if (!POINTER_SUB_REPOSITORY_KINDS.has(subRepository.kind)) return { recorded: false, commit: null, pointer: null };
  const mountPath = subRepositoryMountPath(mainWorktree, subRepository.path);
  if (!fs.existsSync(path.join(mountPath, ".git"))) return { recorded: false, commit: null, pointer: null };
  const status = String(await gitExecAsync(["status", "--porcelain", "--", subRepository.path], mainWorktree, {
    signal, timeoutMs: MOUNT_GIT_TIMEOUT_MS, trim: false,
  }) || "");
  // " M lib": the mount's commit differs from the one recorded. Only a moved
  // commit is recorded; uncommitted edits inside the mount are not.
  if (!status.startsWith(" M ")) return { recorded: false, commit: null, pointer: null };
  const pointer = await git(["rev-parse", "HEAD"], mountPath, signal);
  const recorded = await git(["rev-parse", `HEAD:./${subRepository.path}`], mainWorktree, signal).catch(() => "");
  if (pointer === recorded) return { recorded: false, commit: null, pointer };
  // Only the work item's own sub-repository commits are recorded: the mount
  // is on its branch and builds on the recorded commit. Anything else (a
  // detached read mount, or a pointer the target moved elsewhere) would
  // rewind the main branch's record.
  const onBranch = Boolean(await git(["branch", "--show-current"], mountPath, signal));
  if (!onBranch || !recorded || !await gitSucceeds(["merge-base", "--is-ancestor", recorded, pointer], mountPath, signal)) {
    return { recorded: false, commit: null, pointer, diverged: onBranch && Boolean(recorded) };
  }
  const result = await gitCommitAllAsync(`posse: record ${subRepository.path} at ${pointer.slice(0, 12)}`, mainWorktree, {
    modifyFiles: [subRepository.path],
  }, { projectDir, taskMode: "code", wiId });
  return { recorded: Boolean(result?.createdCommit ?? result?.hash), commit: result?.hash || null, pointer };
}

/**
 * Remove every sub-repository mount inside a main-repository worktree before
 * the worktree itself is removed. Main-worktree removal forces and falls back
 * to deleting the folder, which would take a mount's uncommitted work with
 * it; a nested checkout with changes therefore refuses the removal instead.
 * Committed work stays on the work item's branch in the sub-repository. A
 * clean checkout that is not this project's mount is left to the removal.
 *
 * Mounts are found where the project's sub-repositories sit (listed from the
 * project checkout, which stays healthy when a worktree is not), so a project
 * without sub-repositories reads nothing in the worktree.
 *
 * @param {string} worktreePath  a main-repository worktree (root or project folder)
 * @param {{ projectDir: string, signal?: AbortSignal | null }} options
 * @returns {Promise<string[]>} the unmounted folders
 */
export async function unmountSubRepositoriesAsync(worktreePath, { projectDir, signal = null }) {
  let subRepositories = [];
  let prefix = "";
  try {
    subRepositories = await listProjectSubRepositoriesForWorkspaceAsync(projectDir, { signal });
    if (subRepositories.length === 0) return [];
    prefix = await git(["rev-parse", "--show-prefix"], projectDir, signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return [];
  }
  const projectFolders = [...new Set([worktreePath, ...(prefix ? [path.join(worktreePath, prefix)] : [])])];
  const unmounted = [];
  for (const subRepository of subRepositories) {
    for (const mountPath of projectFolders.map((folder) => subRepositoryMountPath(folder, subRepository.path))) {
      if (!fs.existsSync(path.join(mountPath, ".git"))) continue;
      const changes = await git(["status", "--porcelain", "--untracked-files=all"], mountPath, signal);
      if (changes) {
        throw mountError(SUB_REPOSITORY_MOUNT_DIRTY,
          `Sub-repository worktree ${mountPath} has uncommitted changes; the work item's worktree is kept until they are committed or discarded`);
      }
      const subPrimary = path.join(projectDir, subRepository.path);
      const commonDir = await commonGitDir(mountPath, signal);
      if (!isSubRepositoryCheckout(projectDir, subRepository.path) || commonDir !== await commonGitDir(subPrimary, signal)) continue;
      if (realPath(await git(["rev-parse", "--show-toplevel"], mountPath, signal)) !== realPath(mountPath)) continue;
      await git(["worktree", "remove", mountPath], commonDir, signal);
      unmounted.push(mountPath);
    }
  }
  return unmounted;
}
