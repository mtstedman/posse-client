import path from "node:path";
import { POINTER_SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { GIT_MERGE_TIMEOUT_MS } from "./workflow-git-utils.js";
import { gitPushWithGitHubCliFallback } from "./git-push-auth.js";
import { adminGitExec } from "./admin-git-exec.js";
import { isSubRepositoryCheckout, listSubRepositories } from "./sub-repositories.js";
import { gitProjectPrefix } from "./project-paths.js";
import { landedSubRepositoryCommits, reconcileLandedSubRepositoryRows } from "./sub-repository-merge.js";

function optional(git, args, cwd) {
  try { return git(args, cwd); }
  catch (error) {
    if ([1, 128].includes(error.status)) return "";
    throw error;
  }
}

export function collectSubRepositoryPushes(projectDir, git) {
  return listSubRepositories(projectDir, git).flatMap(repository => {
    const cwd = path.join(projectDir, repository.path);
    if (!isSubRepositoryCheckout(projectDir, repository.path)) return [{ ...repository, cwd }];
    const branch = git(["branch", "--show-current"], cwd);
    const head = git(["rev-parse", "HEAD"], cwd);
    if (!branch || branch.startsWith("posse/wi-")) return [{ ...repository, cwd, head, branch }];
    const remotes = optional(git, ["config", "--get-regexp", "^remote\\..*\\.url$"], cwd)
      .split("\n").filter(Boolean).map(line => line.split(/\s/u)[0].slice(7, -4));
    const configuredRemote = optional(git, ["config", "--get", `branch.${branch}.remote`], cwd);
    const remote = remotes.includes(configuredRemote) ? configuredRemote : remotes[0];
    const upstreamBranch = remote && remote === configuredRemote
      ? optional(git, ["config", "--get", `branch.${branch}.merge`], cwd).replace(/^refs\/heads\//u, "") || branch
      : branch;
    const upstream = remote && optional(git, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${upstreamBranch}`], cwd);
    // A squash fast-forwarded here whose landing transaction then failed is
    // still "prepared" in the journal, without its evidence. Settle it first:
    // a later merge into the same repository would otherwise offer it for
    // push with no warning (dc381d3 review F7). If it still cannot be
    // recorded, this repository's push waits.
    const reconciled = reconcileLandedSubRepositoryRows(repository.path, { primary: cwd, git });
    // Only work Posse landed is Posse's to publish. A nested checkout that is
    // ahead for the operator's own reasons is left alone.
    const landed = landedSubRepositoryCommits(repository.path);
    const unpublished = remote && landed.length
      ? git(["rev-list", "--max-count=5000", upstream ? `${upstream}..${head}` : head], cwd).split("\n").filter(Boolean) : [];
    const ahead = reconciled.pending.length === 0 && landed.some(commit => unpublished.includes(commit)) ? unpublished.length : 0;
    // `unpublished` names the commits not yet pushed, so merge evidence
    // recorded at a nested commit warns until that commit is published.
    return [{ ...repository, cwd, head, branch, remote, upstreamBranch, upstream, ahead, landedHere: landed.length > 0, unpublished,
      ...(reconciled.pending.length ? { evidencePending: reconciled.pending } : {}) }];
  });
}

function verifyPublishedPointer({ git, repository, projectDir, candidate, mainUpstream }) {
  // A repository Posse never landed work in is the operator's to publish, and
  // one without a remote has nowhere to publish to: it is reported instead.
  if (!POINTER_SUB_REPOSITORY_KINDS.has(repository.kind) || !repository.landedHere || !repository.remote) return;
  const relative = `${gitProjectPrefix(git, projectDir)}${repository.path}`;
  const pointer = optional(git, ["rev-parse", "--verify", `${candidate}:${relative}`], projectDir);
  if (!pointer) return;
  const prior = mainUpstream && optional(git, ["rev-parse", "--verify", `${mainUpstream}:${relative}`], projectDir);
  if (pointer === prior) return;
  const published = repository.ahead > 0 ? repository.head : repository.upstream;
  if (!published || optional(git, ["rev-list", "--count", `${published}..${pointer}`], repository.cwd) !== "0") {
    throw new Error(`Publish ${repository.path} at ${pointer} before pushing the main repository`);
  }
}

export function pushSubRepositories({ git, gitExec, projectDir, candidate, remote, branch, nativeParity, verify }) {
  const repositories = collectSubRepositoryPushes(projectDir, git);
  verify(repositories);
  const mainUpstream = remote && candidate
    ? optional(git, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`], projectDir)
    : null;
  if (candidate) {
    for (const repository of repositories) {
      verifyPublishedPointer({ git, repository, projectDir, candidate, mainUpstream });
    }
  }
  for (const repository of repositories) {
    if (!(repository.ahead > 0)) continue;
    gitPushWithGitHubCliFallback(["push", repository.remote, `${repository.head}:refs/heads/${repository.upstreamBranch}`], repository.cwd, {
      remote: repository.remote, gitExecFn: gitExec, fallbackGitExecFn: adminGitExec,
      gitOptions: { timeoutMs: GIT_MERGE_TIMEOUT_MS, nativeParity },
    });
  }
  return repositories;
}
