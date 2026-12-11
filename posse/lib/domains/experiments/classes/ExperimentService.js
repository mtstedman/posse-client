import { WRITER_EVIDENCE_PROTOCOL } from '../../../catalog/experiment-workspace.js';
import { evidenceRunIds } from '../functions/visual-evidence.js';
import { ExperimentCorpusService } from './ExperimentCorpusService.js';
import { ExperimentSetupService } from './ExperimentSetupService.js';
import { SETUP_AGENT_OPERATIONS } from '../../../catalog/experiment-setup-agent.js';
import { EXPERIMENT_CORPUS_OPERATIONS } from '../../../catalog/experiment-corpus.js';
import { CORPUS_RESULT_SELECTORS } from '../../../catalog/experiment-corpus-prep.js';
import { EXPERIMENT_CORPUS_EVALUATION_SCHEMA } from '../../../catalog/experiment-corpus.js';
import { corpusCaseReport, corpusCaseSummary, corpusFieldSummary } from '../functions/corpus-report.js';
import { holdoutCaseIds, splitMetrics, visibleEvaluation } from '../functions/holdout.js';
import { groupMetrics, unchangedCaseScores, missBreakdown } from '../functions/case-groups.js';
import { EXPERIMENT_OPERATIONS as O, EXPERIMENT_OBJECTS as K, EXPERIMENT_STATES as S } from "../../../catalog/experiments.js";
import { ExperimentCampaigns } from "./ExperimentCampaigns.js";
import { ExperimentProgress } from "./ExperimentProgress.js";
import { validateNumericEvaluation } from "../functions/evaluation.js";
import { campaignReport, campaignProgress, campaignReview } from "../functions/campaign-report.js";
import { ExperimentRunner } from "./ExperimentRunner.js";
import { experimentSetupContract, validateExperimentSetup } from "../functions/setup.js";
import { experimentDigest } from "../functions/snapshots.js";
import { createHash } from 'node:crypto';

import { ExperimentIntegration } from "./ExperimentIntegration.js";
import { ExperimentRelics } from './ExperimentRelics.js';
import { RelicCollector } from './RelicCollector.js';
import { relicContract } from '../functions/relics.js';
import { EXPERIMENT_RELIC_LIMITS as RELIC_LIMITS } from '../../../catalog/experiment-relics.js';

export class ExperimentService {
  constructor(store, { backend = null, evaluations = {}, assertOwner = () => {}, dispatch, now, integrationWorkspace, corpus, setupAgent, relicsRoot = null, agentSessions = null } = {}) {
    this.relics = relicsRoot ? new ExperimentRelics(relicsRoot) : null;
    this.campaigns = new ExperimentCampaigns(store); this.backend = backend; this.evaluations = structuredClone(evaluations); this.active = new Map(); this.stopping = false; this.assertOwner = assertOwner;
    this.corpora = new ExperimentCorpusService(this, corpus);
    this.setups = new ExperimentSetupService(this, { dispatch, now, ...setupAgent });
    this.runner = new ExperimentRunner(this, { dispatch, now, sessions: agentSessions });
    this.integration = new ExperimentIntegration(this, { dispatch, now, workspace: integrationWorkspace });
  }
  async request(operation, args = {}) {
    if (Object.values(SETUP_AGENT_OPERATIONS).includes(operation)) return this.setups.request(operation, args);
    if (Object.values(EXPERIMENT_CORPUS_OPERATIONS).includes(operation)) return this.corpora.request(operation, args);
    const keys = {
      [O.SETUP_SCHEMA]: [], [O.SETUP_VALIDATE]: ["setup"], [O.LAUNCH]: ["setup", "setup_digest", "idempotency_key"], [O.RESUME]: ["id"], [O.STOP]: ["id"], [O.INTEGRATE]: ["id", "snapshot_digest", "integration", "idempotency_key"], [O.INTEGRATION_LOG]: ["id", "stage", "check"], [O.CASE_RESULTS]: ["id", "which"], [O.RELICS]: ["id", "which"],
      [O.CREATE]: ["idempotency_key", "plan", "files"], [O.GET]: ["id"], [O.LIST]: [], [O.FILES]: ["id"], [O.REPORT]: ["id"], [O.REVIEW]: ["id"], [O.PROGRESS]: ["id"],
      [O.STAGE]: ["id", "idempotency_key", "expected_revision", "changes", "hypothesis"],
      [O.RUN]: ["id", "idempotency_key", "expected_revision", "snapshot_digest"],
      [O.DECIDE]: ["id", "idempotency_key", "expected_revision", "snapshot_digest", "decision", "reason"], [O.CANCEL]: ["id", "run_id"],
    }[operation];
    if (!Array.isArray(keys) || !args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== keys.length || keys.some(key => !Object.hasOwn(args, key))) throw new Error("Invalid experiment operation arguments.");
    if (operation === O.SETUP_SCHEMA) return { ...experimentSetupContract(), runtime: { configured: !!this.backend, writer_evidence_protocol: WRITER_EVIDENCE_PROTOCOL,
      evaluations: Object.entries(this.evaluations).map(([ref, evaluation]) => ({ ref, digest: experimentDigest(evaluation), cases: evaluation.cases?.length ?? 0, scorers: evaluation.scorers || {} })) } };
    if (operation === O.SETUP_VALIDATE) return validateExperimentSetup(args.setup);
    if (operation === O.LAUNCH) return this.runner.launch(args);
    if (operation === O.INTEGRATION_LOG) return this.integration.log(args);
    if (operation === O.INTEGRATE) return this.integration.launch(args);
    if (operation === O.RESUME) return this.runner.resumeEvidence(args.id);
    if (operation === O.STOP) { await this.integration.stop(args.id); return { ...(this.runner.load(args.id) ? await this.runner.stop(args.id) : { id: args.id }), integration: this.integration.status(args.id) }; }
    if (operation === O.CREATE) return this.campaigns.create(args);
    if (operation === O.GET) return this.campaigns.get(args.id);
    if (operation === O.LIST) return this.campaigns.list().map(c => ({ ...c, runner: this.runner.status(c.id), integration: this.integration.status(c.id) }));
    if (operation === O.FILES) return this.campaigns.files(args.id);
    if (operation === O.CASE_RESULTS) return this.caseResults(args.id, args.which);
    if (operation === O.RELICS) return this.relicReport(args.id, args.which);
    if (operation === O.REPORT) {
      const cases = this.caseResults(args.id, 'latest');
      // Declined at init: the accepted result waits for an explicit integrate request.
      const manual = this.runner.load(args.id)?.setup.integration?.automatic === false;
      return { ...campaignReport(this.campaigns.load(args.id)), runner: this.runner.status(args.id), integration: this.integration.status(args.id), ...(manual ? { integration_mode: 'manual' } : {}), ...(cases ? { case_summary: corpusCaseSummary(cases) } : {}) };
    }
    if (operation === O.REVIEW) return this.review(args.id);
    if (operation === O.PROGRESS) return { ...campaignProgress(this.campaigns.load(args.id)), runner: this.runner.status(args.id), integration: this.integration.status(args.id) };
    if (operation === O.STAGE) return this.campaigns.stage(args);
    if (operation === O.DECIDE) { const result = this.campaigns.decide(args); this.runner.resume(args.id); return result; }
    if (operation === O.RUN) return this.run(args);
    const active = this.active.get(args.id);
    if (!active || active.runID !== args.run_id) throw new Error("No matching active experiment run.");
    active.controller.abort(); await active.promise; return this.campaigns.get(args.id);
  }
  // Which measured run each relic version names.
  relicRuns(campaign) {
    return { baseline: campaign.starting_baseline.run_id ?? null, accepted: campaign.current_baseline.run_id ?? null,
      latest: campaign.iterations.findLast(row => row.status === 'completed')?.run_id || campaign.starting_baseline.run_id || null };
  }
  // Operator view: where a version's relics are and what was kept.
  relicReport(id, which) {
    if (!CORPUS_RESULT_SELECTORS.includes(which)) throw new Error('Select latest, accepted, or baseline relics.');
    const runs = this.relicRuns(this.campaigns.load(id)), runID = runs[which];
    const manifest = this.relics && runID ? this.relics.manifest(runID) : null;
    return { version: which, run_id: runID, directory: manifest ? this.relics.directory(runID) : null, runs,
      relics: manifest ? Object.fromEntries(Object.entries(manifest.relics).map(([relic, value]) => [relic, { scope: value.scope, media: value.media, source: value.source, entries: Object.keys(value.entries).length, bytes: value.bytes }])) : null,
      rejected: manifest?.rejected ?? null };
  }
  // The supervising agent's view of a campaign: see campaignReview.
  review(id) {
    const c = this.campaigns.load(id), record = this.runner.load(id);
    const evaluation = this.evaluations[c.plan.evaluation?.ref], cases = this.caseResults(id, 'latest');
    const visible = evaluation ? visibleEvaluation(c.plan, evaluation) : null, found = record?.diagnoses?.findLast(item => item.findings);
    return campaignReview(c, { runner: this.runner.status(id), integration: this.integration.status(id),
      misses: visible?.cases && cases ? missBreakdown(c.plan, visible, cases) : null,
      diagnosis: found ? { after: found.after, findings: found.findings.slice(0, 12).map(item => ({ category: item.category, cases: item.cases, groups: item.groups, reachable: item.reachable, evidence: String(item.evidence || '').slice(0, 600) })),
        ...(found.delta ? { delta: String(found.delta).slice(0, 600) } : {}) } : null });
  }
  caseResults(id, which) {
    if (!CORPUS_RESULT_SELECTORS.includes(which)) throw new Error('Select latest, accepted, or baseline case results.');
    const campaign = this.campaigns.load(id);
    // A staged/running row has no case report yet. Keep the most recently
    // completed evidence, including rejections, instead of reverting to baseline.
    const runID = which === 'baseline' ? campaign.starting_baseline.run_id : which === 'accepted' ? campaign.current_baseline.run_id
      : campaign.iterations.findLast(row => row.status === 'completed')?.run_id || campaign.starting_baseline.run_id;
    return runID ? this.campaigns.store.get(K.CASE_RESULTS, runID) : null;
  }
  async run(args) {
    if (this.setups.smokeActive || this.setups.installActive || this.runner.hasPendingValidation()) throw new Error('Setup or candidate validation or dependency installation must finish before another sandbox run.');
    if (this.stopping || !this.backend) throw new Error("Experiment execution backend is unavailable.");
    const before = this.campaigns.load(args.id);
    const evaluation = validateNumericEvaluation(before.plan, this.evaluations[before.plan.evaluation.ref]);
    await this.backend.preflight(before.plan);
    this.assertOwner();
    if (this.setups.smokeActive || this.setups.installActive || this.runner.hasPendingValidation()) throw new Error('Setup or candidate validation or dependency installation must finish before another sandbox run.');
    if (this.stopping) throw new Error("Experiment owner is stopping.");
    // One sandbox per owner, including unresolved runs after a crash.
    if (this.campaigns.store.list(K.CAMPAIGNS).some(c => c.active_run && c.id !== args.id)) throw new Error("Another experiment run needs to finish or be reconciled.");
    const receipt = this.campaigns.reserveRun({ ...args, ...(this.backend.fingerprint ? { environment_digest: this.backend.fingerprint(before.plan, evaluation) } : {}) });
    const c = this.campaigns.load(args.id);
    // An idempotent replay after completion returns its receipt, never reruns.
    if (c.active_run?.id !== receipt.active_run?.id || c.state !== S.RUNNING || this.active.has(c.id)) return receipt;
    const observations = [];
    const run = c.active_run; const controller = new AbortController();
    const progress = new ExperimentProgress({ plan: c.plan, runId: run.id, baseline: c.current_baseline.metrics || {}, total: evaluation.cases.length });
    const publish = () => { this.assertOwner(); return this.campaigns.progress(c.id, run.id, progress.snapshot()); };
    const task = { controller, runID: run.id, promise: null };
    this.active.set(c.id, task);
    progress.start(publish, () => controller.abort());
    task.promise = Promise.resolve().then(async () => {
      try {
        const collector = this.relics ? new RelicCollector(c.plan, evaluation) : null;
        // What the program returned, case by case: two runs with the same digest produced the same output
        // everywhere, whatever their source.
        const returned = new Map();
        const result = await this.backend.run({ runId: run.id, plan: c.plan, files: this.campaigns.snapshot(run.snapshot_digest).files, evaluation,
          ...(collector ? { onRelic: message => collector.add(message) } : {}),
          onPrediction: message => { returned.set(message.case_id, createHash('sha256').update(JSON.stringify(message.prediction ?? null)).digest('hex')); collector?.returned(message.case_id, message.prediction); },
          signal: controller.signal, onObservation: observation => { if (progress.observe({ ...observation, run_id: run.id })) observations.push(observation); } });
        if (controller.signal.aborted) throw new Error("cancelled");
        this.assertOwner();
        const snapshot = progress.snapshot();
        if (snapshot.completed !== evaluation.cases.length) throw new Error("incomplete_evidence");
        // Kept before the result is recorded, so the roles that study it next
        // find them. Relics are feedback: failing to keep them fails nothing.
        if (collector) { try { this.relics.save(c.id, run.id, collector.result(), relicContract(c.plan)); } catch { /* No relics for this run. */ } }
        const held = holdoutCaseIds(c.plan, evaluation), split = splitMetrics(c.plan, held, observations);
        const caseReport = evaluation.schema === EXPERIMENT_CORPUS_EVALUATION_SCHEMA ? corpusCaseReport(evaluation, observations, { campaignID: c.id, runID: run.id, held }) : null;
        if (caseReport) this.campaigns.store.put(K.CASE_RESULTS, run.id, caseReport);
        const groups = groupMetrics(c.plan, evaluation, observations, held);
        // Exactly the scores of the version it was compared with: the change
        // reached no scored output, which triage treats as evidence.
        const compared = !run.baseline && caseReport && c.current_baseline.run_id ? this.campaigns.store.get(K.CASE_RESULTS, c.current_baseline.run_id) : null;
        // The campaign's field summary feeds the agents, so it covers only the
        // cases they may study. The stored case report keeps every case.
        const fieldSummary = caseReport && held.size ? corpusFieldSummary(evaluation.contract, observations.filter(row => !held.has(row.case_id))) : caseReport?.field_summary;
        this.campaigns.complete(c.id, run.id, { metrics: Object.fromEntries(snapshot.metrics.map(m => [m.id, m.current])), evidence_digest: result.evidence_digest, field_summary: fieldSummary, split,
          groups, unchanged_scores: unchangedCaseScores(compared, caseReport),
          output_digest: returned.size === evaluation.cases.length ? createHash('sha256').update(JSON.stringify([...returned].sort(([a], [b]) => a < b ? -1 : 1))).digest('hex') : null });
        if (this.relics) {
          try {
            const after = this.campaigns.load(c.id);
            const recent = after.iterations.filter(row => row.run_id).slice(-RELIC_LIMITS.keptRuns).map(row => row.run_id);
            this.relics.retain(this.relicRuns(after), [...recent, ...evidenceRunIds(this.runner.load(c.id))]);
          } catch { /* Retention is retried after the next run. */ }
        }
      } catch (error) {
        // Guest diagnostics must not leak private host paths or become policy.
        if (!error.cleanupUnconfirmed) {
          // Only a fixed owner-chosen reason reaches the campaign and its agents.
          const reason = error.kind === "timeout" ? "execution_timeout" : error.kind === "output" ? "output_limit_exceeded" : "execution_failed";
          try { this.assertOwner(); this.campaigns.fail(c.id, run.id, controller.signal.aborted ? "cancelled" : reason, controller.signal.aborted); }
          catch { /* A replacement owner reconciles the durable reservation. */ }
        }
      } finally { progress.stop(); this.active.delete(c.id); }
    });
    return receipt;
  }
  async recover() {
    this.corpora.recover();
    await this.setups.recover();
    await this.runner.recover();
    await this.integration.recover();
    for (const c of this.campaigns.store.list(K.CAMPAIGNS)) {
      if (!c.active_run) continue;
      // Never reset the allowance or infer completion from an orphan's output.
      if (!this.backend || !await this.backend.cleanup(c.active_run.id).then(() => true, () => false)) continue;
      this.assertOwner();
      this.campaigns.fail(c.id, c.active_run.id, "owner_interrupted");
    }
    // Close a crash window between terminal runner persistence and handoff.
    for (const record of this.campaigns.store.list(K.RUNNERS)) this.runner.integrate(record);
  }
  async shutdown() { this.stopping = true; await Promise.all([this.setups.shutdown(), this.corpora.shutdown()]); await this.runner.shutdown(); await this.integration.shutdown(); for (const task of this.active.values()) task.controller.abort(); await Promise.all([...this.active.values()].map(task => task.promise)); }
  activeCount() { return this.setups.activeCount() + this.corpora.active.size + new Set([...this.runner.active.keys(), ...this.campaigns.store.list(K.RUNNERS).filter(r => r.validation_run).map(r => r.id), ...[...this.integration.active.values()].map(t => t.campaignID), ...this.campaigns.store.list(K.CAMPAIGNS).filter(c => c.active_run).map(c => c.id)]).size; }
}
