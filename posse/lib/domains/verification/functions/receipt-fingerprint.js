import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { gitExecAsync } from "../../git/functions/utils.js";
import { listSubRepositoriesAsync } from "../../git/functions/sub-repositories.js";
import { POINTER_SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { DIRTY_INPUT_FINGERPRINT_LIMITS, VERIFICATION_ENVIRONMENT_FILES } from "../../../catalog/verification.js";
import { sha256 } from "../../../shared/format/functions/sha256.js";
import { primaryCheckoutFor } from "./prerequisite-adapters.js";

export async function currentCommit(cwd) {
  try {
    return String(await gitExecAsync(["rev-parse", "HEAD"], cwd) || "").trim() || null;
  } catch {
    return null;
  }
}

export async function currentHeadRef(cwd) {
  try {
    return String(await gitExecAsync(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd) || "").trim() || null;
  } catch {
    return null;
  }
}

export async function repositoryFingerprint(cwd) {
  try {
    const origin = String(await gitExecAsync(["config", "--get", "remote.origin.url"], cwd) || "").trim();
    if (origin) return sha256(`origin\0${origin}`);
  } catch {
    // A local-only repository falls back to its shared Git directory below.
  }
  try {
    const commonDir = String(await gitExecAsync(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd) || "").trim();
    if (commonDir) return sha256(`git-common-dir\0${fs.realpathSync(commonDir)}`);
  } catch {
    return null;
  }
  return null;
}

export function worktreeFingerprint(commitHash, porcelainStatus) {
  if (!commitHash || porcelainStatus == null) return null;
  return sha256(`worktree-v1\0${commitHash}\0${porcelainStatus}`);
}

// Where `git status` paths resolve: the repository root, which is above cwd
// when the project is nested in its repository.
export async function repositoryRoot(cwd) {
  try {
    const root = String(await gitExecAsync(["rev-parse", "--show-toplevel"], cwd) || "").trim();
    if (root) return path.resolve(root);
  } catch {
    // Not answerable here: resolve against cwd as before.
  }
  return path.resolve(cwd);
}

// Content digests of the dirty paths, or null when one escapes the root,
// cannot be read, or the set exceeds the catalog's file or byte bound (the
// caller records dirty_input_fingerprint_unavailable).
export async function dirtyPathDigests(cwd, porcelainStatus) {
  const root = await repositoryRoot(cwd);
  const entries = [];
  const relatives = porcelainChangedPaths(porcelainStatus).sort();
  if (relatives.length > DIRTY_INPUT_FINGERPRINT_LIMITS.max_files) return null;
  let bytes = 0;
  for (const relative of relatives) {
    const absolute = path.resolve(root, relative);
    if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return null;
    let digest;
    try {
      const stat = await fs.promises.lstat(absolute);
      if (stat.isSymbolicLink()) digest = sha256(`symlink\0${await fs.promises.readlink(absolute)}`);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > DIRTY_INPUT_FINGERPRINT_LIMITS.max_bytes) return null;
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(absolute)) hash.update(chunk);
        digest = hash.digest("hex");
      } else digest = sha256(`kind\0${stat.mode}`);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      digest = "missing";
    }
    entries.push([relative, digest]);
  }
  return entries;
}

export function dirtyFingerprintFromDigests(commitHash, porcelainStatus, digests) {
  if (!commitHash || !porcelainStatus || !digests) return null;
  return sha256(`worktree-dirty-v1\0${commitHash}\0${porcelainStatus}\0${JSON.stringify(digests)}`);
}

// Dirty receipts are historical evidence only. Hash their actual bytes so a
// second edit with the same porcelain status cannot impersonate this input.
export async function dirtyWorktreeFingerprint(cwd, commitHash, porcelainStatus) {
  if (!commitHash || !porcelainStatus) return null;
  return dirtyFingerprintFromDigests(commitHash, porcelainStatus, await dirtyPathDigests(cwd, porcelainStatus));
}

// Ignored environment files change what a test run sees without changing Git
// status. One digest over the catalog's files at the project root binds a
// receipt to them; only the digest is kept, never their contents. Unreadable,
// oversized or non-regular inputs cannot prove equality for receipt reuse.
export function environmentFilesFingerprint(cwd) {
  if (!cwd) return null;
  const hash = createHash("sha256").update("environment-files-v3");
  // Guard shares this operator configuration across the project's linked checkouts.
  const primary = primaryCheckoutFor(cwd) || cwd;
  const files = VERIFICATION_ENVIRONMENT_FILES.map(name => [name, path.join(cwd, name)]);
  files.push([".posse/test-env.json", path.join(primary, ".posse", "test-env.json")]);
  for (const [name, file] of files) {
    hash.update(`\0${name}\0`);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > DIRTY_INPUT_FINGERPRINT_LIMITS.max_bytes) {
        return null;
      }
      // Typed, fixed-length content digests cannot collide with the missing
      // marker or inject the separator for the next environment filename.
      hash.update(`file:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      hash.update("missing");
    }
  }
  return hash.digest("hex");
}

export async function isAncestorCommit(cwd, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  try {
    await gitExecAsync(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * The nested checkouts a run under `cwd` read, as it read them: path (from
 * `cwd`), `HEAD^{tree}` and whether it was clean. That is every ignored or
 * untracked clone (or a mounted worktree of one), and every submodule that is
 * actually checked out there. A gitlink alone proves nothing: a detached
 * checkout has the gitlink and an empty folder (dc381d3 follow-up F2). The
 * merge gate reuses a receipt only when what it mounts is exactly this set
 * (merge-candidate-checks.js). Empty when there are none; null when they
 * could not be read, which makes the receipt unusable rather than wrong.
 * @returns {Promise<Array<{ path: string, tree: string|null, clean: boolean }>|null>}
 */
export async function nestedRepositoryTrees(cwd) {
  try {
    const own = (await listSubRepositoriesAsync(cwd, gitExecAsync))
      .filter((repository) => !POINTER_SUB_REPOSITORY_KINDS.has(repository.kind)
        || fs.existsSync(path.join(cwd, repository.path, ".git")));
    if (own.length === 0) return [];
    const trees = await Promise.all(own.map(async (repository) => {
      const dir = path.join(cwd, repository.path);
      const tree = String(await gitExecAsync(["rev-parse", "HEAD^{tree}"], dir) || "").trim() || null;
      return { path: String(repository.path).replace(/\/+$/u, ""), tree, clean: (await porcelain(dir)) === "" };
    }));
    return trees.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  } catch {
    return null;
  }
}

export async function porcelain(cwd) {
  return String(await gitExecAsync(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    cwd,
    { trim: false },
  ) || "");
}

// Paths named by `git status --porcelain=v1 -z` output (rename/copy sources
// are reported too, since they changed as well).
export function porcelainChangedPaths(output) {
  const entries = String(output || "").split("\0");
  const paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (/[RC]/u.test(status) && entries[index + 1]) {
      paths.push(entries[index + 1]);
      index += 1;
    }
  }
  return [...new Set(paths)];
}
