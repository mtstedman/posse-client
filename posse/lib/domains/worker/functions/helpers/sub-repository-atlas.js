import fs from "node:fs";
import path from "node:path";
import { getDb } from "../../../../shared/storage/functions/index.js";
import { gitExecAsync } from "../../../git/functions/utils.js";
import { createJob, runInTransaction } from "../../../queue/functions/index.js";
import { ensurePosseGitInfoExclude } from "../../../runtime/functions/ignore.js";
import { ATLAS_WARM_JOB_POLICY, ATLAS_WARM_JOB_TYPE } from "../../../atlas/functions/v2/contracts/jobs.js";
import { openViewDbReadOnly } from "../../../atlas/functions/v2/view-database.js";
import { branchViewPath, ledgerDbPath } from "../../../atlas/functions/v2/runtime-paths.js";
import { getAtlasIntegrationConfig, getAtlasRuntimeDisabledReason, withAtlasConfigOverrides } from "../../../integrations/functions/atlas/config.js";

const SUB_REPOSITORY_WARM_ATTEMPTS_PER_COMMIT = 2;

export function subRepositoryAtlasConfig(projectDir, config = getAtlasIntegrationConfig()) {
  return withAtlasConfigOverrides(config, {
    requestedRepoPath: projectDir,
    requestedRepoId: null,
    atlasV2LedgerDbPath: ledgerDbPath(projectDir),
    storageRepoPath: projectDir,
  });
}

function atlasOffForSubRepository(primary) {
  const config = getAtlasIntegrationConfig();
  return !config.enabled || !config.phases?.length
    || getAtlasRuntimeDisabledReason(primary) || getAtlasRuntimeDisabledReason(path.basename(primary))
    || getAtlasRuntimeDisabledReason(ledgerDbPath(primary));
}

/** The commit a sub-repository's index describes, or null when it has none. */
function indexedCommit(primary, branch) {
  const viewPath = branchViewPath(primary, branch);
  let view = null;
  try {
    if (!fs.existsSync(viewPath) || !fs.existsSync(ledgerDbPath(primary))) return null;
    view = openViewDbReadOnly(viewPath);
    return view.prepare("SELECT value FROM meta WHERE key = 'git_oid'").get()?.value || null;
  } catch {
    // A missing or interrupted materialization needs the full warm.
    return null;
  } finally {
    view?.close();
  }
}

const changedPathArgs = (from, to) => ["diff", "--name-only", "--no-renames", from, to];
const pathLines = (output) => [...new Set(String(output || "").split("\n").map(line => line.trim()).filter(Boolean))];

/**
 * Queue the warm that brings a sub-repository's index to one commit, unless
 * one is pending or it already ran twice. An index at an earlier commit is
 * updated for the files that changed since; only a repository with no index
 * is indexed whole. `changedPaths` is null when the change since the indexed
 * commit could not be listed: the warm then finds stale files itself.
 */
function queueSubRepositoryAtlasWarm({ repository, branch, gitOid, indexed = null, changedPaths = null }) {
  const db = getDb();
  return runInTransaction(() => {
    const prior = db.prepare(`
      SELECT status FROM jobs WHERE job_type = ?
        AND json_extract(payload_json, '$._atlas_repository') = ?
        AND json_extract(payload_json, '$.branch') = ?
        AND json_extract(payload_json, '$.git_oid') = ?
      ORDER BY id DESC
    `).all(ATLAS_WARM_JOB_TYPE, repository, branch, gitOid);
    // One retry covers a warm lost to a restart or an expired lease. A warm
    // that ended twice without an index at this commit, whatever its status,
    // would end the same way again: the repository runs without Atlas here.
    if (prior.some(job => ["queued", "leased", "running"].includes(job.status))
      || prior.length >= SUB_REPOSITORY_WARM_ATTEMPTS_PER_COMMIT) return false;
    createJob({
      work_item_id: null,
      job_type: ATLAS_WARM_JOB_TYPE,
      title: `Warm Atlas for ${repository}`,
      // A few changed files are quick and put Atlas back for the next job.
      priority: indexed ? "high" : "low",
      max_attempts: ATLAS_WARM_JOB_POLICY.maxAttempts,
      payload_json: indexed
        ? { purpose: "main-incremental", _atlas_repository: repository, branch, git_oid: gitOid, from_sha: indexed,
          paths: changedPaths || [], ...(changedPaths ? {} : { paths_truncated: true }) }
        : { purpose: "main-full", _atlas_repository: repository, branch, git_oid: gitOid },
    });
    return true;
  });
}

/**
 * A merge just moved a sub-repository's branch to a clean new commit: update
 * its index now, so it is ready before the next job in that repository
 * instead of starting when that job is set up.
 *
 * @param {object} options
 * @param {(args: string[], cwd: string) => string} options.git  synchronous git, as the merge runs it
 */
export function warmSubRepositoryAtlasAfterLanding({ projectDir, repository, branch, gitOid, git }) {
  const primary = path.join(projectDir, repository);
  if (!branch || !gitOid || atlasOffForSubRepository(primary)) return false;
  const indexed = indexedCommit(primary, branch);
  if (indexed === gitOid) return false;
  let changedPaths = null;
  if (indexed) {
    try { changedPaths = pathLines(git(changedPathArgs(indexed, gitOid), primary)); }
    catch { changedPaths = null; }
  }
  return queueSubRepositoryAtlasWarm({ repository, branch, gitOid, indexed, changedPaths });
}

export async function ensureSubRepositoryAtlasWarm({ projectDir, repository, signal }) {
  const primary = path.join(projectDir, repository);
  if (atlasOffForSubRepository(primary)) return null;
  const branch = await gitExecAsync(["branch", "--show-current"], primary, { signal });
  if (!branch) return null;
  const gitOid = await gitExecAsync(["rev-parse", "HEAD"], primary, { signal });
  // The index describes the commit, which is what a mount checks out:
  // uncommitted edits in the operator's checkout do not make it stale.
  const indexed = indexedCommit(primary, branch);
  if (indexed === gitOid) return branch;
  ensurePosseGitInfoExclude(primary);
  fs.mkdirSync(path.join(primary, ".posse"), { recursive: true });
  // A warm reads the checkout, so one with uncommitted edits would be indexed
  // under a commit it does not match.
  if (await gitExecAsync(["status", "--porcelain", "--untracked-files=all"], primary, { signal })) return null;
  let changedPaths = null;
  if (indexed) {
    try { changedPaths = pathLines(await gitExecAsync(changedPathArgs(indexed, gitOid), primary, { signal })); }
    catch (error) {
      if (signal?.aborted) throw error;
      changedPaths = null;
    }
  }
  queueSubRepositoryAtlasWarm({ repository, branch, gitOid, indexed, changedPaths });
  return null;
}
