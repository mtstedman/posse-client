import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WRITER_EVIDENCE_PROTOCOL, EXPERIMENT_WORKSPACE_SCHEMA, EXPERIMENT_WORKSPACE_ACTIONS, EXPERIMENT_OWNER_IDLE_EXIT_SECONDS } from '../../../catalog/experiment-workspace.js';
import { privateJson } from './workspace-init.js';
import { experimentDigest } from './snapshots.js';
import { validateExperimentSetup } from './setup.js';
import { CORPUS_RESULT_SELECTORS } from '../../../catalog/experiment-corpus-prep.js';

async function save(filename, value) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally { await fs.rm(temporary, { force: true }); }
}

// case-results takes which run: latest (default), accepted or baseline.
export async function workspaceExperimentCommand(action, directory, { request = isolatedOwnerRequest, which = 'latest' } = {}) {
  if (!EXPERIMENT_WORKSPACE_ACTIONS.includes(action)) throw new Error('Unsupported workspace command.');
  if (!CORPUS_RESULT_SELECTORS.includes(which) || (which !== 'latest' && !['case-results', 'relics'].includes(action))) throw new Error('Select latest, accepted, or baseline case results.');
  directory = path.resolve(directory);
  if (await fs.realpath(directory) !== directory) throw new Error('Workspace must not contain symlinks.');
  const manifest = await privateJson(path.join(directory, 'workspace.json'));
  if (manifest.schema !== EXPERIMENT_WORKSPACE_SCHEMA || manifest.directory !== directory || !path.isAbsolute(manifest.owner)) throw new Error('Invalid experiment workspace manifest.');
  const launch = await privateJson(path.join(directory, 'launch.json'));
  const setup = await privateJson(path.join(directory, 'setup.json'));
  const validation = validateExperimentSetup(launch.setup);
  if (!validation.ok || experimentDigest(setup) !== manifest.setup_digest || validation.setup_digest !== manifest.setup_digest || launch.setup_digest !== manifest.setup_digest || launch.idempotency_key !== manifest.idempotency_key) throw new Error('Prepared setup changed; initialize a new experiment.');
  const runtime = await privateJson(path.join(manifest.owner, 'experiment-runtime.json'));
  if (experimentDigest(runtime) !== manifest.runtime_digest) throw new Error('Prepared runtime changed; initialize a new experiment.');
  let args = launch;
  if (action === 'launch' && setup.plan.relics?.some(item => ['image', 'annotations'].includes(item.media))) {
    const contract = await request(manifest.owner, 'experiment.setup_schema', {});
    if (contract.runtime?.writer_evidence_protocol !== WRITER_EVIDENCE_PROTOCOL)
      throw new Error('The workspace owner lacks writer evidence handoff support. Restart it with the updated Posse client and replay launch.');
  }
  if (action !== 'launch') {
    let receipt;
    try { receipt = await privateJson(path.join(directory, 'launch-receipt.json')); }
    catch (error) { if (error.code === 'ENOENT') throw new Error('Launch this workspace first. Replaying launch safely recovers a missing receipt.'); throw error; }
    args = { id: receipt.id, ...(['case-results', 'relics'].includes(action) ? { which } : {}) };
    if (action === 'integrate') args = await integrationRequest(directory, manifest, launch, receipt.id, request);
  }
  const result = await request(manifest.owner, `experiment.${action === 'status' ? 'report' : action.replaceAll('-', '_')}`, args);
  if (action === 'launch') await save(path.join(directory, 'launch-receipt.json'), result);
  if (action === 'case-results') await save(path.join(directory, which === 'latest' ? 'case-results.json' : `case-results-${which}.json`), result);
  if (action === 'status') await save(path.join(directory, 'report.json'), result);
  return result;
}

// Integrate the accepted candidate of a stopped run. The first request is the
// one the runner itself makes, so it also replays an automatic integration
// that is in flight, merged, or blocked at the trunk merge. An attempt that
// ended before committing keeps its worktree for inspection, so a retry uses
// a fresh worktree and branch beside it.
async function integrationRequest(directory, manifest, launch, id, request) {
  const config = launch.setup.integration;
  if (!config) throw new Error('This experiment declares no integration.');
  const report = await request(manifest.owner, 'experiment.report', { id });
  const filename = path.join(directory, 'integration-request.json');
  let prior = null;
  try { prior = await privateJson(filename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const state = report.integration?.state;
  if (!['error', 'interrupted', 'cancelled', 'budget_exhausted'].includes(state)) {
    if (state && prior?.id === id) return prior;
    return { id, snapshot_digest: report.integration?.snapshot_digest || report.current_baseline_snapshot, integration: config, idempotency_key: 'automatic_integration' };
  }
  const suffix = `retry-${Date.now().toString(36)}`;
  const args = { id, snapshot_digest: report.current_baseline_snapshot, idempotency_key: `workspace-${suffix}`,
    integration: { ...config, worktree_path: `${config.worktree_path}-${suffix}`, branch: `${config.branch}-${suffix}` } };
  await save(filename, args);
  return args;
}

async function isolatedOwnerRequest(owner, operation, args) {
  // CLI process only. Do not redirect a long-lived service or share this scope
  // with parallel requests: each prepared workspace owns its own daemon.
  const keys = ['POSSE_AUTOMATION_DATA_DIR', 'POSSE_AUTOMATION_DB_PATH', 'POSSE_AUTOMATION_SOCKET', 'POSSE_REGISTERED_AGENT_SOCKET', 'POSSE_AUTOMATION_IDLE_EXIT_SECONDS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.POSSE_AUTOMATION_DATA_DIR = owner;
    // This owner serves one workspace; it stops once that workspace is idle.
    process.env.POSSE_AUTOMATION_IDLE_EXIT_SECONDS = String(EXPERIMENT_OWNER_IDLE_EXIT_SECONDS);
    const { AutomationOwnerClient, ensureAutomationOwner } = await import('../../automation/classes/AutomationOwnerClient.js');
    await ensureAutomationOwner({ timeoutMs: 15000 });
    return await new AutomationOwnerClient({ operator: true, timeoutMs: 60000 }).request(operation, args);
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
}
