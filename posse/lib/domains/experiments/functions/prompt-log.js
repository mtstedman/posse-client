import fs from 'node:fs/promises';
import path from 'node:path';
import { ensurePosseGitInfoExcludeAsync } from '../../runtime/functions/ignore.js';
import { EXPERIMENT_PROMPT_LOG_UNAVAILABLE } from '../../../catalog/experiment-runner.js';
import { PromptLog } from '../../../shared/telemetry/classes/logging/PromptLog.js';

// TEMPORARY, while the experiment loop is being tuned: experiment roles keep
// full prompt bodies (secret-scrubbed) in the local prompt log, readable with
// `posse prompts --full --role writer`. Before production, set this to false so
// experiment roles log metadata only, like every other agent call.
export const EXPERIMENT_PROMPT_BODIES = true;

const unavailable = (repo, reason) => Object.assign(new Error(`Cannot initialize Posse in ${repo} for the experiment prompt log: ${reason}`), { code: EXPERIMENT_PROMPT_LOG_UNAVAILABLE });

// Posse initializes a repository before logging into it: .posse is added to
// Git's info/exclude first, so the log never shows as an untracked change.
// .posse and .posse/logs must be real directories, never links elsewhere; new
// ones are private to their owner. Once per repository and process; a failure
// is reported and retried next call.
const initialized = new Map();
function initializePosse(repo, ensureExcluded) {
  if (!initialized.has(repo)) initialized.set(repo, (async () => {
    const result = await ensureExcluded(repo);
    if (result?.skipped && result.skipped !== 'already_present') throw unavailable(repo, result.skipped);
    for (const dir of [path.join(repo, '.posse'), path.join(repo, '.posse', 'logs')]) {
      const stat = await fs.lstat(dir).catch(error => { if (error.code === 'ENOENT') return null; throw unavailable(repo, error.code || error.message); });
      if (stat && !stat.isDirectory()) throw unavailable(repo, `${path.relative(repo, dir)} is not a directory`);
      if (!stat) await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw unavailable(repo, error.code || error.message); });
    }
  })().catch(error => { initialized.delete(repo); throw error.code === EXPERIMENT_PROMPT_LOG_UNAVAILABLE ? error : unavailable(repo, error.code || error.message); }));
  return initialized.get(repo);
}

// The dispatch prompt_log descriptor for one experiment agent decision. Owners
// run in their own state directory, so the log is pinned to the experiment's
// repository, where `posse prompts` reads. Only a setup that declares no
// repository at all logs in its owner's directory.
export async function experimentPromptLog({ repo, role, id, call }, { ensureExcluded = ensurePosseGitInfoExcludeAsync } = {}) {
  const root = repo ? path.resolve(repo) : null;
  if (root) await initializePosse(root, ensureExcluded);
  return { dir: root ? path.join(root, '.posse', 'logs') : null, bodies: EXPERIMENT_PROMPT_BODIES,
    role, activity: `experiment ${id}`, agent_call_id: `experiment-${id}-${role}-${call}` };
}

// A role session turn is sent by the experiment owner itself, not through the dispatch boundary, so it is
// logged here the way that boundary logs a decision. Logging never blocks a turn.
const promptLogs = new Map();
export function recordExperimentPrompt({ dir = null, bodies = false, role = null, activity = null, agent_call_id = null }, sent) {
  try {
    const key = `${dir}\0${bodies === true}`;
    // A log that keeps prompt bodies is readable by its owner only.
    if (!promptLogs.has(key)) promptLogs.set(key, new PromptLog({ dir, persistContent: bodies === true, ...(bodies === true ? { fileMode: 0o600 } : {}) }));
    promptLogs.get(key).record({ role, activity, agent_call_id, ...sent });
  } catch { /* best effort */ }
}
