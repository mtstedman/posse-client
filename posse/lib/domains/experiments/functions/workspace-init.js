import { experimentBudget } from './budget.js';
import { ExperimentCorpora } from '../classes/ExperimentCorpora.js';
import { ExperimentSetupArtifacts } from '../classes/ExperimentSetupArtifacts.js';
import { ExperimentSetupSource } from '../classes/ExperimentSetupSource.js';
import { runtimeSourcesMatch } from './runtime-install.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gitExecAsync } from '../../git/functions/utils.js';
import { automationDataDir } from '../../automation/functions/paths.js';
import { ensurePosseGitInfoExcludeAsync } from '../../runtime/functions/ignore.js';
import { EXPERIMENT_SETUP_SCHEMA, EXPERIMENT_RUNTIME_SCHEMA, EXPERIMENT_FILE_INSTRUCTION_CHARS, experimentPlanExample } from '../../../catalog/experiments.js';
import { caseGroups, universalGroups } from './case-groups.js';
import { EXPERIMENT_WORKSPACE_SCHEMA, EXPERIMENT_INIT_FIELDS, EXPERIMENT_INIT_DEFAULTS as D } from '../../../catalog/experiment-workspace.js';
import { ExperimentSandbox } from '../classes/ExperimentSandbox.js';
import { IntegrationWorkspace } from '../classes/IntegrationWorkspace.js';
import { validateExperimentSetup } from './setup.js';
import { validateNumericEvaluation } from './evaluation.js';
import { experimentDigest, fileDigest } from './snapshots.js';
import { EXPERIMENT_CORPUS_EVALUATION_SCHEMA } from '../../../catalog/experiment-corpus.js';
import { EXPERIMENT_LATENCY_METRIC } from '../../../catalog/experiment-measurement.js';
import { integrationRelativePath } from './integration-config.js';
import { validExperimentWorkPath } from './plan.js';

export async function privateJson(filename, limit = 4194304) {
  const info = await fs.lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > limit) throw new Error(`Expected a private, owned regular file: ${filename}`);
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}
async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()
    || await fs.realpath(directory) !== directory) throw new Error(`Expected a private directory without symlinks: ${directory}`);
}
const write = (filename, value) => fs.writeFile(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

// Resolve the checked-out destination, even when invoked from a task worktree.
async function repository(cwd, requested, git) {
  const root = String(await git(['rev-parse', '--show-toplevel'], cwd)).trim();
  const listing = String(await git(['worktree', 'list', '--porcelain'], root));
  const worktrees = listing.trim().split(/\n\n/).map(block => ({
    path: block.match(/^worktree (.+)$/m)?.[1], branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1],
  }));
  const candidates = worktrees.filter(w => ['main', 'master'].includes(w.branch));
  const trunk = requested || (candidates.length === 1 ? candidates[0].branch : null);
  const target = worktrees.find(w => w.branch === trunk);
  if (!target) throw new Error('Specify trunk_branch naming a checked-out destination; main/master could not be selected unambiguously.');
  const repo = await fs.realpath(target.path);
  const base = String(await git(['rev-parse', 'HEAD'], repo)).trim();
  return { repo, base, trunk };
}

async function runtimeSource(request, repo) {
  if (request.runtime_path) return privateJson(path.resolve(request.runtime_path));
  for (const directory of [path.join(repo, '.posse', 'experiment-owner'), automationDataDir()]) {
    try { return await privateJson(path.join(directory, 'experiment-runtime.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { schema: EXPERIMENT_RUNTIME_SCHEMA, images: {}, evaluations: {} };
}

// Policy a new workspace gets when setup.plan leaves it out.
export function applyInitPolicyDefaults(plan, partial, evaluation) {
  const corpus = evaluation.schema === EXPERIMENT_CORPUS_EVALUATION_SCHEMA;
  // Keep a share of a large enough corpus away from the roles that write and review.
  if (partial.holdout === undefined && corpus && evaluation.cases.length >= D.holdout.min_cases) plan.holdout = { fraction: D.holdout.fraction };
  if (partial.holdout === null) delete plan.holdout; // An explicit null opts out.
  if (!partial.acceptance) {
    const primary = plan.metrics.find(m => m.role === 'goal');
    // One case's worth of a mean score: a smaller gain cannot be told from fitting a single case.
    const scored = corpus && primary?.aggregation === 'mean' && primary.direction === 'higher' && primary.id !== EXPERIMENT_LATENCY_METRIC;
    const timed = plan.metrics.filter(m => m.role === 'goal' && m.id === EXPERIMENT_LATENCY_METRIC && m.id !== primary?.id);
    plan.acceptance = { mode: 'automatic', primary_metric: primary?.id, min_improvement: scored ? 1 / evaluation.cases.length : 0,
      ...(timed.length ? { regression_tolerance: timed.map(m => ({ id: m.id, relative: D.latency_tolerance })) } : {}) };
  }
  return plan;
}

// Policy that validates but usually is not what the operator meant. Init
// reports these with the workspace instead of leaving them to a post-mortem.
export function initPolicyWarnings(plan, evaluation) {
  const warnings = [], cases = evaluation?.cases || [], acceptance = plan.acceptance || {};
  const primary = plan.metrics.find(m => m.id === acceptance.primary_metric);
  if (acceptance.mode === 'automatic' && cases.length && primary?.aggregation === 'mean' && acceptance.min_improvement > 1 / cases.length + 1e-12)
    warnings.push(`acceptance.min_improvement ${acceptance.min_improvement} is ${(acceptance.min_improvement * cases.length).toFixed(1)} cases' worth of ${primary.id}; the default is one case (${(1 / cases.length).toPrecision(4)}). A smaller real gain is rejected and later ideas do not build on it.`);
  if (acceptance.groups && cases.length > 1) {
    const universal = universalGroups(plan, cases);
    if (universal.length) warnings.push(`Tags carried by every case are not treated as groups: ${universal.slice(0, 8).join(', ')}.`);
    if (!cases.some(item => caseGroups(plan, item).some(tag => !universal.includes(tag)))) warnings.push(`acceptance.groups.tag_prefix ${JSON.stringify(acceptance.groups.tag_prefix)} selects no tag that separates the cases; the group guard has nothing to enforce.`);
  }
  return warnings;
}

// One message naming every file over the limit and by how much, before the
// generic schema error names only the first.
function checkInstructionLengths(plan) {
  const over = (plan.files || []).filter(file => typeof file.instructions === 'string' && file.instructions.length > EXPERIMENT_FILE_INSTRUCTION_CHARS);
  if (over.length) throw new Error(`File instructions are limited to ${EXPERIMENT_FILE_INSTRUCTION_CHARS} characters: ${over.map(file => `${file.path} has ${file.instructions.length}`).join('; ')}. Keep per-file instructions short and put shared detail in setup.prompt.`);
}

export async function initializeExperiment(request, { cwd = process.cwd(), git = gitExecAsync,
  budgetDefaults = experimentBudget, sandbox = images => new ExperimentSandbox({ images }), ignore = ensurePosseGitInfoExcludeAsync,
  stateRoot = path.join(os.homedir(), '.local', 'state', 'posse', 'experiment-owners') } = {}) {
  if (process.platform !== 'linux') throw new Error('Experiment execution currently requires Linux Docker and user systemd.');
  if (!request || Object.keys(request).some(key => !EXPERIMENT_INIT_FIELDS.includes(key)) || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(request.name || '')) throw new Error('Use a unique lowercase experiment name and the fields in init-schema.');
  const { repo, base, trunk } = await repository(cwd, request.trunk_branch, git);
  if (request.artifact) {
    const artifact = await new ExperimentSetupArtifacts(repo).get(request.artifact);
    if (artifact.runtime) {
      const source = await new ExperimentSetupSource(repo, { git }).open();
      if (source.base !== base) throw new Error('Repository HEAD moved during runtime validation; initialize again against one frozen commit.');
      if (!await runtimeSourcesMatch(artifact.runtime, source)) throw new Error('Runtime dependency files changed. Run setup-prepare to install the changed dependencies and validate only the affected runtime boundary.');
    }
    if (Object.hasOwn(request, 'corpus') && experimentDigest(request.corpus) !== experimentDigest(artifact.template.corpus)) throw new Error('Setup artifact binds a different corpus revision. Prepare a compatible artifact.');
    if (Object.hasOwn(request, 'evaluation') || Object.hasOwn(request, 'runtime_path')) throw new Error('Artifact initialization uses its verified corpus and runtime.');
    const overrides = request.setup || {};
    if (Object.keys(overrides).some(k => !['budget', 'models', 'prompt', 'guidelines', 'plan', 'skills'].includes(k)) || Object.keys(overrides.plan || {}).some(k => !['max_iterations', 'acceptance', 'holdout'].includes(k))) throw new Error('Artifact setup overrides are limited to run budget/models/instructions, role-scoped skills and iteration/acceptance/holdout policy.');
    if (['mapping', 'checks', 'prepare'].some(k => Object.hasOwn(request, k)) || (Object.hasOwn(request, 'image') && request.image !== artifact.template.image)) throw new Error('Prepare a new artifact to change adapter bindings, checks or runtime.');
    request = { ...artifact.template, ...request, setup: { ...artifact.template.setup, ...overrides, plan: { ...artifact.template.setup.plan, ...overrides.plan } } };
    // Artifacts saved before setup stopped pinning its placeholder policy carry
    // exactly that placeholder; it is not a decision, so init defaults apply.
    const pinned = request.setup.plan.acceptance, goal = request.setup.plan.metrics?.find(m => m.role === 'goal')?.id;
    if (!overrides.plan?.acceptance && pinned && experimentDigest(pinned) === experimentDigest({ mode: 'automatic', primary_metric: goal, min_improvement: 0 })) delete request.setup.plan.acceptance;
  }
  const directory = path.join(repo, '.posse', 'experiments', request.name);
  try { await fs.lstat(directory); throw new Error('Experiment directory already exists; use its launch/status commands or choose a new name.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!request.corpus && !request.evaluation && !request.setup?.plan?.evaluation?.ref) return { ok: false, state: 'corpus_choice_required', ...(await new ExperimentCorpora(repo).choices()) };
  const supplied = structuredClone(request.setup || {});
  if (supplied.integration) throw new Error('init builds direct integration; provide mapping, checks and prepare at the top level. Use the raw setup route for agent adaptation.');
  const defaults = experimentPlanExample();
  const partial = supplied.plan || {};
  if (!partial.objective || !partial.entrypoint || !partial.files?.length || !partial.metrics?.length) throw new Error('Supply setup.plan.objective, entrypoint, files and metrics.');
  checkInstructionLengths(partial);
  const plan = { ...defaults, ...partial, runtime: partial.runtime || { profile: /\.py$/.test(partial.entrypoint) ? 'python' : 'node', dependencies: [] } };
  if (request.integrate !== undefined && !['automatic', 'manual'].includes(request.integrate)) throw new Error('integrate is automatic or manual.');
  const writable = plan.files.filter(f => f.mode !== 'read').map(f => f.path);
  // A mapping may also pin read-only payload files to repository paths; only
  // writable files are integrated.
  const pins = request.mapping || writable.map(file => ({ source: file, target: file.slice(5) }));
  if (pins.some(item => !plan.files.some(file => file.path === item.source))) throw new Error('Mapping sources must be declared plan files.');
  const mapping = pins.filter(item => writable.includes(item.source));
  const files = { ...supplied.files };
  const scope = [];
  for (const file of plan.files) {
    if (!validExperimentWorkPath(file.path)) throw new Error('Invalid payload path.');
    const pinned = pins.find(item => item.source === file.path), target = pinned?.target || file.path.slice(5);
    if (!integrationRelativePath(target)) throw new Error('Invalid repository source path.');
    const entry = String(await git(['ls-tree', base, '--', target], repo)).trim();
    let source;
    if (entry) {
      if (!/^100(644|755) blob /.test(entry)) throw new Error(`Source must be a regular Git file: ${target}`);
      source = String(await git(['show', `${base}:${target}`], repo, { trim: false }));
    }
    if (file.mode === 'read' && pinned && source === undefined) throw new Error(`No repository source exists at ${target} for pinned ${file.path}.`);
    if (!Object.hasOwn(files, file.path)) {
      if (source === undefined) throw new Error(`Supply initial contents for ${file.path}; no source exists at ${target}.`);
      files[file.path] = source;
    }
    if (file.mode === 'read' && pinned && files[file.path] !== source) throw new Error(`Inline contents differ from pinned repository source: ${target}`);
    if (file.mode !== 'read') {
      if (source !== undefined && files[file.path] !== source) throw new Error(`Initial payload differs from pinned repository source: ${target}`);
      if (String(await git(['status', '--porcelain', '--untracked-files=all', '--', target], repo)).trim()) throw new Error(`Commit or preserve pending edits to mapped source before initialization: ${target}`);
      scope.push({ path: target, mode: source === undefined ? 'create' : 'modify' });
    }
    if (file.mode !== 'create') {
      const digest = fileDigest(files[file.path]);
      if (file.source && file.source.digest !== digest) throw new Error(`Declared source digest changed: ${file.path}`);
      // Only contents that are the repository file at that path get a Git reference.
      file.source = file.source || { ref: source !== undefined && files[file.path] === source ? `git:${base}:${target}` : 'inline', digest };
    }
  }
  const runtime = await runtimeSource(request, repo);
  if (runtime.schema !== EXPERIMENT_RUNTIME_SCHEMA) throw new Error('Invalid runtime configuration schema.');
  if (request.corpus && request.evaluation) throw new Error('Choose either a registered corpus or an inline evaluation.');
  const evaluation = request.corpus ? await new ExperimentCorpora(repo).evaluation(request.corpus, plan.metrics) : request.evaluation || runtime.evaluations?.[partial.evaluation?.ref];
  if (!evaluation) throw new Error('Supply evaluation cases/scorers, or a plan.evaluation.ref registered in the existing runtime.');
  const evaluationDigest = experimentDigest(evaluation);
  if (partial.evaluation?.digest && partial.evaluation.digest !== evaluationDigest) throw new Error('Declared evaluation digest changed.');
  plan.evaluation = { ref: partial.evaluation?.ref || request.name, digest: evaluationDigest };
  applyInitPolicyDefaults(plan, partial, evaluation);
  validateNumericEvaluation(plan, evaluation);
  const identity = experimentDigest([repo, request.name]).slice(0, 20);
  const owner = path.join(path.resolve(stateRoot), identity);
  if (Buffer.byteLength(path.join(owner, 'automation.sock')) > 103) throw new Error('Owner state path is too long for a Unix socket. Choose a shorter state root.');
  const worktree = path.join(path.dirname(repo), 'posse-workbranch', path.basename(repo), `experiment-${request.name}-${identity.slice(0, 8)}`);
  const setup = { ...supplied, schema: EXPERIMENT_SETUP_SCHEMA, prompt: supplied.prompt || plan.objective,
    guidelines: supplied.guidelines || 'Preserve the public interface. Use general improvements; do not infer or special-case hidden evaluation answers.',
    plan, files, ...(supplied.skills ? { skills: supplied.skills } : {}), models: { ...structuredClone(D.models), ...supplied.models }, budget: budgetDefaults(supplied.budget),
    integration: { strategy: 'direct', repo_path: repo, worktree_path: worktree, branch: `experiment/${request.name}-${identity.slice(0, 8)}`,
      trunk_branch: trunk, base_commit: base, commit_message: `Apply accepted experiment ${request.name}`, mapping, files: scope, ...(request.integrate === 'manual' ? { automatic: false } : {}),
      checks: request.checks, prepare: request.prepare || [], budget: { ...D.integration_budget } } };
  const validation = validateExperimentSetup(setup);
  if (!validation.ok) throw new Error(`Invalid experiment setup: ${validation.errors.join('; ')}`);
  await new IntegrationWorkspace(setup.integration, { git }).validateBindings(files);
  const profile = plan.runtime.profile;
  const backend = sandbox({});
  const image = request.image || runtime.images?.[profile] || D.images[profile];
  let details;
  try { details = JSON.parse(await backend.command('/usr/bin/docker', ['image', 'inspect', image]))[0]; }
  catch {
    if (/^sha256:/.test(image)) throw new Error('Pinned runtime image is missing; restore it or explicitly select a new image.');
    await backend.command('/usr/bin/docker', ['pull', image], { timeout: 180000 });
    details = JSON.parse(await backend.command('/usr/bin/docker', ['image', 'inspect', image]))[0];
  }
  const pinned = { schema: EXPERIMENT_RUNTIME_SCHEMA, images: { [profile]: details.Id }, evaluations: { [plan.evaluation.ref]: evaluation } };
  await sandbox(pinned.images).preflight(plan);
  // No model or owner starts until every source, evaluation and runtime check passes.
  await ignore(repo);
  await privateDirectory(path.dirname(directory));
  await privateDirectory(path.dirname(owner));
  try { await fs.mkdir(owner, { mode: 0o700 }); } // Exclusive: never replace another run's runtime.
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Owner state for an earlier experiment named "${request.name}" still exists at ${owner}. Stop that owner and remove the directory, or choose a new name.`);
  }
  let created = false;
  try {
    await fs.mkdir(directory, { mode: 0o700 }); created = true;
    await write(path.join(owner, 'experiment-runtime.json'), pinned);
    const launch = { setup, setup_digest: validation.setup_digest, idempotency_key: `workspace-${identity}` };
    const manifest = { schema: EXPERIMENT_WORKSPACE_SCHEMA, owner, directory, repo_path: repo, base_commit: base,
      setup_digest: validation.setup_digest, runtime_digest: experimentDigest(pinned), idempotency_key: launch.idempotency_key };
    await write(path.join(directory, 'setup.json'), setup);
    await write(path.join(directory, 'launch.json'), launch);
    await write(path.join(directory, 'workspace.json'), manifest);
    const warnings = initPolicyWarnings(plan, evaluation);
    return { ok: true, directory, base_commit: base, summary: validation.summary, ...(warnings.length ? { warnings } : {}),
      commands: Object.fromEntries(['launch', 'status', 'progress', 'stop'].map(action => [action, `posse experiment ${action} '${directory.replaceAll("'", "'\\''")}'`])) };
  } catch (error) {
    if (created) await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(owner, { recursive: true, force: true });
    throw error;
  }
}
