import { decisionTables } from "./agent-context.js";
import { iterationsUsed } from './sweeps.js';
import { groupReport, agentGroupScores } from "./case-groups.js";
import { EXPERIMENT_CAMPAIGN_REPORT_SCHEMA } from "../../../catalog/experiments.js";

export function campaignReport(c) {
  return {
    schema: EXPERIMENT_CAMPAIGN_REPORT_SCHEMA, campaign_id: c.id, max_iterations: c.plan.max_iterations, provisional: !!c.active_run || !c.starting_baseline.metrics,
    state: c.state, revision: c.revision, acceptance_mode: c.plan.acceptance?.mode || "human",
    ...(c.starting_baseline.failure_reason ? { baseline_failure_reason: c.starting_baseline.failure_reason } : {}),
    objective: c.plan.objective,
    active_run: c.active_run ? { id: c.active_run.id, baseline: c.active_run.baseline,
      percent_complete: c.active_run.progress?.percent_complete ?? null, measurements_stale: c.active_run.progress?.measurements_stale ?? false,
      observed_at: c.active_run.progress?.observed_at ?? null,
      values: Object.fromEntries(c.plan.metrics.map(metric => [metric.id, c.active_run.progress?.metrics.find(item => item.id === metric.id)?.current ?? null])) } : null,
    current_baseline_snapshot: c.current_baseline.snapshot_digest,
    metrics: c.plan.metrics.map(metric => ({ ...metric, baseline: c.starting_baseline.metrics?.[metric.id] ?? null, current_baseline: c.current_baseline.metrics?.[metric.id] ?? null })),
    ...(c.plan.holdout ? { holdout: { fraction: c.plan.holdout.fraction, note: "Field summaries cover only the cases agents may study; metrics cover every case.",
      starting: c.starting_baseline.split ?? null, accepted: c.current_baseline.split ?? null } } : {}),
    field_baselines: { starting: c.starting_baseline.field_summary ?? null, accepted: c.current_baseline.field_summary ?? null },
    ...(c.starting_baseline.groups ? { groups: { ...groupReport(c), policy: c.plan.acceptance.groups, note: "Primary metric per declared group over every case, including held-out ones." } } : {}),
    decision_tables: decisionTables(c, c.iterations.length || 1),
    iterations: c.iterations.map(row => {
      const live = c.active_run && !c.active_run.baseline && row.status === "running" ? c.active_run.progress : null;
      return { number: row.number, status: row.status, hypothesis: row.hypothesis, ...(row.field_summary ? { field_summary: row.field_summary } : {}), ...(row.split ? { split: row.split } : {}), snapshot_digest: row.snapshot_digest,
        decision: row.decision?.value ?? (row.status === "completed" ? "pending" : "none"), iteration_passed: row.assessment?.iteration_passed ?? null, goal_reached: row.assessment?.goal_reached ?? null,
        ...(row.assessment?.tradeoff ? { acceptance_reason: row.assessment.reason, tradeoff: row.assessment.tradeoff } : {}),
        ...(row.assessment?.holdout ? { acceptance_reason: row.assessment.reason, holdout: row.assessment.holdout } : {}),
        ...(row.assessment?.groups ? { acceptance_reason: row.assessment.reason, group_guard: row.assessment.groups } : {}),
        ...(row.unchanged_scores ? { unchanged_scores: true } : {}), ...(row.unchanged_outputs ? { no_effect: true } : {}),
        ...(row.build ? { build: row.build } : {}),
        percent_complete: live?.percent_complete ?? (row.status === "completed" ? 100 : null),
        values: Object.fromEntries(c.plan.metrics.map(metric => [metric.id, row.metrics?.[metric.id] ?? live?.metrics.find(item => item.id === metric.id)?.current ?? null])) };
    }),
  };
}

// What an agent supervising tests may read about a campaign: decisions and their reasons, the runner's
// own health, and group evidence over the cases agents may study. Nothing per case, and nothing computed
// over held-out cases beyond each measurement's overall metrics, so it can inform the next setup.
export function campaignReview(c, { runner = null, integration = null, diagnosis = null, misses = null } = {}) {
  const clip = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;
  const groups = agentGroupScores(c);
  return {
    campaign_id: c.id, objective: c.plan.objective, state: c.state, acceptance_mode: c.plan.acceptance?.mode || 'human', max_iterations: c.plan.max_iterations,
    ...(c.starting_baseline.failure_reason ? { baseline_failure_reason: c.starting_baseline.failure_reason } : {}),
    metrics: c.plan.metrics.map(metric => ({ id: metric.id, role: metric.role, direction: metric.direction, ...(metric.target === undefined ? {} : { target: metric.target }),
      baseline: c.starting_baseline.metrics?.[metric.id] ?? null, accepted: c.current_baseline.metrics?.[metric.id] ?? null })),
    iterations: c.iterations.map(row => ({ number: row.number, status: row.status, hypothesis: clip(row.hypothesis, 400),
      decision: row.decision?.value ?? (row.status === 'completed' ? 'pending' : 'none'), ...(row.assessment?.reason ? { reason: clip(row.assessment.reason, 400) } : {}),
      ...(row.unchanged_scores ? { unchanged_scores: true } : {}), ...(row.unchanged_outputs ? { identical_output: true } : {}),
      ...(row.build && row.build.ok === false ? { build_failed: true } : {}),
      values: Object.fromEntries(c.plan.metrics.map(metric => [metric.id, row.metrics?.[metric.id] ?? null])) })),
    ...(groups ? { studied_groups: groups } : {}), ...(misses ? { miss_breakdown: misses } : {}), ...(diagnosis ? { diagnosis } : {}),
    runner, integration,
    note: 'Group scores, the miss breakdown and the diagnosis cover only the cases the test roles may study; held-out cases are excluded. Metric values are overall. No per-case data is available here.',
  };
}

// Compact polling response: no file contents, history or raw process output.
// Agents read progress. Group guard details cover every case, held-out ones
// included, so only the verdict in the assessment's reason reaches them.
function agentAssessment({ groups: _groups, ...assessment }) { return assessment; }

export function campaignProgress(c) {
  const live = c.active_run?.progress;
  const latest = c.iterations.at(-1);
  return { campaign_id: c.id, revision: c.revision, state: c.state, iterations_used: iterationsUsed(c), max_iterations: c.plan.max_iterations,
    run_id: c.active_run?.id ?? null, baseline_run: c.active_run?.baseline ?? false,
    percent_complete: live?.percent_complete ?? null, measurements_stale: live?.measurements_stale ?? false,
    observed_at: live?.observed_at ?? null, last_decision: latest?.decision?.value ?? null,
    latest_iteration: latest ? { number: latest.number, status: latest.status, hypothesis: latest.hypothesis,
      assessment: latest.assessment ? agentAssessment(latest.assessment) : null, decision: latest.decision?.value ?? null, failure_reason: latest.failure_reason ?? null } : null,
    metrics: c.plan.metrics.map(metric => ({ id: metric.id, direction: metric.direction, target: metric.target ?? null,
      starting_baseline: c.starting_baseline.metrics?.[metric.id] ?? null, current_baseline: c.current_baseline.metrics?.[metric.id] ?? null,
      current: live?.metrics.find(item => item.id === metric.id)?.current ?? (c.active_run ? null : latest?.metrics?.[metric.id] ?? null) })) };
}
