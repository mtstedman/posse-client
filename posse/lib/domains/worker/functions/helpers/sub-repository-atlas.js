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

export function subRepositoryAtlasConfig(projectDir, config = getAtlasIntegrationConfig()) {
  return withAtlasConfigOverrides(config, {
    requestedRepoPath: projectDir,
    requestedRepoId: null,
    atlasV2LedgerDbPath: ledgerDbPath(projectDir),
    storageRepoPath: projectDir,
  });
}

export async function ensureSubRepositoryAtlasWarm({ projectDir, repository, signal }) {
  const config = getAtlasIntegrationConfig();
  if (!config.enabled || !config.phases?.length) return null;
  const primary = path.join(projectDir, repository);
  if (getAtlasRuntimeDisabledReason(primary) || getAtlasRuntimeDisabledReason(path.basename(primary))
    || getAtlasRuntimeDisabledReason(ledgerDbPath(primary))) return null;
  const branch = await gitExecAsync(["branch", "--show-current"], primary, { signal });
  if (!branch) return null;
  const gitOid = await gitExecAsync(["rev-parse", "HEAD"], primary, { signal });
  const viewPath = branchViewPath(primary, branch);
  ensurePosseGitInfoExclude(primary);
  fs.mkdirSync(path.join(primary, ".posse"), { recursive: true });
  if (await gitExecAsync(["status", "--porcelain", "--untracked-files=all"], primary, { signal })) return null;
  let view = null;
  try {
    if (fs.existsSync(viewPath) && fs.existsSync(ledgerDbPath(primary))) {
      view = openViewDbReadOnly(viewPath);
      const meta = view.prepare("SELECT value FROM meta WHERE key = 'git_oid'").get();
      if (meta?.value === gitOid) return branch;
    }
  } catch { /* a missing or interrupted materialization needs the normal warm */ }
  finally { view?.close(); }
  const db = getDb();
  return runInTransaction(() => {
    const prior = db.prepare(`
      SELECT status FROM jobs WHERE job_type = ?
        AND json_extract(payload_json, '$._atlas_repository') = ?
        AND json_extract(payload_json, '$.branch') = ?
        AND json_extract(payload_json, '$.git_oid') = ?
      ORDER BY id DESC LIMIT 1
    `).get(ATLAS_WARM_JOB_TYPE, repository, branch, gitOid);
    if (prior && (["queued", "leased", "running"].includes(prior.status)
      || ["failed", "dead_letter"].includes(prior.status))) return null;
    createJob({
      work_item_id: null,
      job_type: ATLAS_WARM_JOB_TYPE,
      title: `Warm Atlas for ${repository}`,
      priority: "low",
      max_attempts: ATLAS_WARM_JOB_POLICY.maxAttempts,
      payload_json: { purpose: "main-full", _atlas_repository: repository, branch, git_oid: gitOid },
    });
    return null;
  });
}
