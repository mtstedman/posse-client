// @ts-check
// Rejoining a tree the host left up: bring its branch back up to date with the
// trunk and publish it to the kept private repository, so a new session can
// start on it instead of opening a new repository.

import { adminGitExec } from "../../git/functions/admin-git-exec.js";
import fs from "node:fs";
import { githubSshFiles } from "../../../shared/ssh/functions/github-deploy-keys.js";

import { SESSION_TRUNK_SYNC_TRAILER } from "./git.js";

function defaultGit(args, cwd) {
  // An operator surface: system Git through the sanctioned direct adapter.
  return String(adminGitExec(args, cwd, { timeoutMs: 10 * 60_000 }) || "").trim();
}

function succeeds(git, args, cwd) {
  try { git(args, cwd); return true; } catch { return false; }
}

function rejoinError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Whether a kept tree can still be rejoined: its branch is here, its key is on
 * disk. The repository itself is checked separately (it needs the network).
 *
 * @param {string} projectDir
 * @param {{ branch: string, credentialDirectory: string|null, repository: string|null }} tree
 */
export function keptTreeProblem(projectDir, tree, { git = defaultGit } = {}) {
  if (!tree.repository) return "its private repository was not kept";
  if (!succeeds(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${tree.branch}`], projectDir)) {
    return "its local branch is gone";
  }
  if (!tree.credentialDirectory || !fs.existsSync(githubSshFiles(tree.credentialDirectory).privateKey)) {
    return "its session key is gone";
  }
  return null;
}

/**
 * The trunk commit the checked-out kept branch was last brought up to date
 * with: the one its newest sync trailer names, else where the two histories
 * fork (a tree kept from before snapshots). Null when neither is known.
 */
function lastSyncedTrunk(git, projectDir, trunkRef) {
  const trailer = new RegExp(`^${SESSION_TRUNK_SYNC_TRAILER}: ([0-9a-f]{40,64})$`, "mu");
  let named = null;
  try {
    named = trailer.exec(git([
      "log", "-n", "1", "--topo-order", "--fixed-strings", `--grep=${SESSION_TRUNK_SYNC_TRAILER}: `, "--format=%B", "HEAD",
    ], projectDir))?.[1] || null;
  } catch { /* no commit names one */ }
  if (named && succeeds(git, ["merge-base", "--is-ancestor", named, trunkRef], projectDir)) return named;
  try {
    return git(["merge-base", "HEAD", trunkRef], projectDir) || null;
  } catch {
    return null;
  }
}

/**
 * Bring the kept branch up to date with the trunk and publish it to the
 * session remote. Never rewrites history and never force-pushes. The trunk's
 * changes arrive as one commit on the branch that holds their content and
 * names the trunk commit, never as a merge of the trunk: the session
 * repository must not receive the host repository's history. A diverged
 * session repository or a conflict refuses the rejoin and leaves everything
 * as it was.
 *
 * @param {string} projectDir the host checkout, on the default branch with a clean tree
 * @param {{ branch: string, remote: string, defaultBranch: string, trunkRef: string }} target
 * @param {{ git?: (args: string[], cwd: string) => string, onProgress?: (message: string) => void }} [deps]
 * @returns {Promise<string>} the branch tip now published
 */
export async function rejoinKeptBranch(projectDir, { branch, remote, defaultBranch, trunkRef }, { git = defaultGit, onProgress = () => {} } = {}) {
  const localRef = `refs/heads/${branch}`;
  const remoteTracking = `refs/remotes/${remote}/${branch}`;
  if (!succeeds(git, ["rev-parse", "--verify", "--quiet", localRef], projectDir)) {
    throw rejoinError("pairing_rejoin_branch_missing", `The local branch ${branch} is gone`);
  }
  onProgress("checking the kept repository");
  const remoteHead = git(["ls-remote", "--heads", remote, `refs/heads/${branch}`], projectDir).split(/\s+/u)[0] || "";
  if (remoteHead) {
    git(["fetch", "--no-tags", remote, `+refs/heads/${branch}:${remoteTracking}`], projectDir);
    const localTip = git(["rev-parse", localRef], projectDir);
    if (remoteHead !== localTip) {
      if (succeeds(git, ["merge-base", "--is-ancestor", localTip, remoteTracking], projectDir)) {
        git(["branch", "-f", branch, remoteTracking], projectDir); // the repository is ahead: take it
      } else if (!succeeds(git, ["merge-base", "--is-ancestor", remoteTracking, localRef], projectDir)) {
        throw rejoinError("pairing_rejoin_diverged",
          `${branch} and its kept repository have diverged; purge the tree (posse session trees purge) and start a new one`);
      }
    }
  }
  git(["switch", branch], projectDir);
  try {
    const trunkOid = git(["rev-parse", "--verify", `${trunkRef}^{commit}`], projectDir);
    const synced = lastSyncedTrunk(git, projectDir, trunkRef);
    if (synced !== trunkOid && !succeeds(git, ["merge-base", "--is-ancestor", trunkOid, "HEAD"], projectDir)) {
      onProgress(`bringing ${branch} up to date with ${trunkRef}`);
      if (!synced) {
        throw rejoinError("pairing_rejoin_unrelated",
          `${branch} does not record the ${trunkRef} commit it was cut from; purge it and start a new tree`);
      }
      let tree;
      try {
        tree = git(["merge-tree", "--write-tree", `--merge-base=${synced}`, "HEAD", trunkOid], projectDir).split(/\r?\n/u)[0];
      } catch (error) {
        throw rejoinError("pairing_rejoin_conflict",
          `${branch} cannot be brought up to date with ${trunkRef} without conflicts; purge it and start a new tree (${String(error?.message || error).split("\n")[0]})`);
      }
      const commit = git([
        "commit-tree", tree, "-p", "HEAD",
        "-m", `Bring session tree ${branch} up to date with ${trunkRef}`,
        "-m", `${SESSION_TRUNK_SYNC_TRAILER}: ${trunkOid}`,
      ], projectDir);
      git(["merge", "--ff-only", commit], projectDir);
    }
    const oid = git(["rev-parse", "HEAD"], projectDir);
    // The session repository needs the default branch before the session
    // branch: the Remote reads the repository's default.
    const hasDefault = git(["ls-remote", "--heads", remote, `refs/heads/${defaultBranch}`], projectDir).trim();
    if (!hasDefault) {
      onProgress(`publishing ${defaultBranch}`);
      git(["push", remote, `${oid}:refs/heads/${defaultBranch}`], projectDir);
    }
    onProgress(`publishing ${branch}`);
    git(["push", "--set-upstream", remote, `${oid}:refs/heads/${branch}`], projectDir);
    return oid;
  } catch (error) {
    // Leave the checkout where the host started so a refused rejoin changes nothing.
    succeeds(git, ["switch", defaultBranch], projectDir);
    throw error;
  }
}
