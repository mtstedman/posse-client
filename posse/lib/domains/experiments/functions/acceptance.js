import { EXPERIMENT_LATENCY_METRIC } from '../../../catalog/experiment-measurement.js';

// Targets end the campaign; improvement determines whether an iteration passes.
// Only the execution owner may call this with completed, independently scored
// evidence. Provisional progress never reaches this decision boundary.
export function assessExperimentImprovement(plan, baseline, current, startingBaseline = baseline, holdout = null, groups = null) {
  let result = assess(plan, baseline, current, startingBaseline);
  const primary = plan.metrics.find(metric => metric.id === plan.acceptance?.primary_metric) || plan.metrics.find(metric => metric.role === "goal");
  const before = holdout?.baseline?.[primary.id], after = holdout?.current?.[primary.id];
  // Owner-timed latency varies between identical runs; a subset of it is not evidence.
  if (Number.isFinite(before) && Number.isFinite(after) && primary.id !== EXPERIMENT_LATENCY_METRIC) {
    // A gain on the cases the agents could study must not cost the cases they could not.
    const change = primary.direction === "higher" ? after - before : before - after;
    // With a declared share, a held-out loss is weighed against the net gain,
    // both counted in cases, so a large gain is not lost to one hidden case.
    const share = plan.holdout?.gain_share, gain = result.primary_improvement;
    const weighed = share !== undefined && primary.aggregation === "mean" && Number.isFinite(gain) && holdout.cases > 0 && holdout.total_cases > 0;
    const allowance = weighed ? share * Math.max(0, gain) * holdout.total_cases / holdout.cases : 0;
    const passed = change >= 0 || (weighed && -change <= allowance);
    result = { ...result, holdout: { primary_improvement: change, passed, ...(weighed ? { allowed_regression: allowance } : {}) },
      ...(result.iteration_passed && !passed ? { iteration_passed: false, reason: "holdout_regressed" } : {}) };
  }
  const guard = groupGuard(plan, primary, groups, startingBaseline, current);
  // A better mean must not hide one group collapsing.
  if (guard) result = { ...result, groups: guard, ...(result.iteration_passed && !guard.passed ? { iteration_passed: false, reason: "group_regressed" } : {}) };
  return result;
}

// Anchored to the starting baseline, like the tradeoff caps, so small group
// losses cannot accumulate across accepted iterations.
function groupGuard(plan, primary, groups, startingBaseline, current) {
  const policy = plan.acceptance?.groups;
  if (!policy || !groups?.start || !groups?.current || primary.id === EXPERIMENT_LATENCY_METRIC) return null;
  const start = new Map(groups.start.rows.map(row => [row[0], row]));
  const total = groups.current.total_cases, from = startingBaseline?.[primary.id], to = current?.[primary.id];
  const gain = Number.isFinite(from) && Number.isFinite(to) ? (primary.direction === "higher" ? to - from : from - to) : NaN;
  const budget = policy.gain_share !== undefined && primary.aggregation === "mean" && total > 0 && Number.isFinite(gain)
    ? policy.gain_share * Math.max(0, gain) * total : null;
  const forgiven = [];
  const rows = groups.current.rows.map(row => {
    const first = start.get(row[0]);
    if (!first || !Number.isFinite(first[3]) || !Number.isFinite(row[3])) return null;
    // Compare original values so an exact decimal cap is not lost to subtraction rounding.
    const limit = first[3] + (primary.direction === "higher" ? -1 : 1) * policy.max_regression;
    const within = primary.direction === "higher" ? row[3] >= limit : row[3] <= limit;
    if (within) return null;
    const regression = primary.direction === "higher" ? first[3] - row[3] : row[3] - first[3];
    // A loss past the cap is weighed against the net gain since the starting
    // baseline, both counted in cases, unless the group itself collapsed.
    const collapsed = policy.collapse_share !== undefined && regression > policy.collapse_share * Math.abs(first[3]);
    if (budget !== null && !collapsed && regression * row[1] <= budget) { forgiven.push({ group: row[0], cases: row[1], regression }); return null; }
    return { group: row[0], cases: row[1], starting: first[3], current: row[3], regression, ...(collapsed ? { collapsed: true } : {}) };
  }).filter(Boolean).sort((a, b) => b.regression - a.regression);
  const enforced = rows.filter(row => row.cases >= policy.min_cases), small = rows.filter(row => row.cases < policy.min_cases);
  return { metric: primary.id, max_regression: policy.max_regression, min_cases: policy.min_cases, passed: !enforced.length,
    regressed: enforced.slice(0, 16), ...(small.length ? { unenforced: small.slice(0, 16) } : {}),
    ...(budget !== null ? { gain_share: policy.gain_share, allowed_case_loss: budget, ...(forgiven.length ? { within_gain: forgiven.slice(0, 16) } : {}) } : {}) };
}

function assess(plan, baseline, current, startingBaseline) {
  const required = plan.metrics.filter(metric => metric.role !== "tracking");
  if (plan.metrics.some(metric => !Number.isFinite(current?.[metric.id]) || !Number.isFinite(baseline?.[metric.id]))) throw new Error("Complete finite evidence is required.");
  const meets = metric => metric.direction === "higher" ? current[metric.id] >= metric.target : current[metric.id] <= metric.target;
  const improvement = metric => metric.direction === "higher" ? current[metric.id] - baseline[metric.id] : baseline[metric.id] - current[metric.id];
  const primary = plan.metrics.find(metric => metric.id === plan.acceptance?.primary_metric) || plan.metrics.find(metric => metric.role === "goal");
  const minimum = plan.acceptance?.min_improvement ?? 0;
  const change = improvement(primary);
  const guardrailsPassed = required.filter(metric => metric.role === "guardrail").every(meets);
  if (plan.acceptance?.tradeoff) {
    const policy = plan.acceptance.tradeoff;
    const metrics = policy.metrics.map(entry => {
      const metric = plan.metrics.find(metric => metric.id === entry.id);
      const start = startingBaseline?.[entry.id];
      const scale = entry.normalization === "relative" ? start : 1;
      const valid = Number.isFinite(start) && Number.isFinite(scale) && scale > 0;
      const delta = valid ? improvement(metric) / scale : NaN;
      const fromStart = valid ? (metric.direction === "higher" ? current[entry.id] - start : start - current[entry.id]) / scale : NaN;
      const contribution = entry.weight * delta;
      // Compare the original values to avoid rejecting an exact decimal cap
      // merely because subtracting two nearby values rounds its loss upward.
      const limit = valid ? start + (metric.direction === "higher" ? -1 : 1) * entry.max_regression * scale : NaN;
      const withinLimit = Number.isFinite(limit) && (metric.direction === "higher" ? current[entry.id] >= limit : current[entry.id] <= limit);
      return { ...entry, scale: valid ? scale : null,
        delta: Number.isFinite(delta) ? delta : null,
        contribution: Number.isFinite(contribution) ? contribution : null,
        regression: Number.isFinite(fromStart) ? Math.max(0, -fromStart) : null,
        regression_limit_passed: withinLimit };
    });
    const validBaseline = metrics.every(metric => metric.scale !== null);
    const utility = metrics.reduce((sum, metric) => sum + (metric.contribution ?? NaN), 0);
    const valid = validBaseline && Number.isFinite(utility) && metrics.every(metric => metric.regression !== null);
    const withinLimits = valid && metrics.every(metric => metric.regression_limit_passed);
    const improved = valid && utility > 0 && utility >= policy.min_gain;
    return {
      iteration_passed: guardrailsPassed && withinLimits && improved,
      goal_reached: required.every(meets), guardrails_passed: guardrailsPassed,
      primary_improvement: Number.isFinite(change) ? change : null,
      reason: !validBaseline ? "invalid_tradeoff_baseline" : !valid ? "invalid_tradeoff_arithmetic"
        : !guardrailsPassed ? "guardrail_failed" : !withinLimits ? "tradeoff_regression_limit" : !improved ? "no_sufficient_improvement" : "improved",
      tradeoff: { valid, utility_gain: valid ? utility : null, min_gain: policy.min_gain, regression_limits_passed: withinLimits, metrics },
    };
  }
  // A declared tolerance absorbs run-to-run variation in a secondary goal. It is
  // a share of the starting baseline and also caps the total loss from the
  // start, so repeated small regressions cannot accumulate.
  const allowance = metric => {
    const entry = plan.acceptance?.regression_tolerance?.find(item => item.id === metric.id), start = startingBaseline?.[metric.id];
    return entry && Number.isFinite(start) ? entry.relative * Math.abs(start) : 0;
  };
  const fromStart = metric => metric.direction === "higher" ? current[metric.id] - startingBaseline[metric.id] : startingBaseline[metric.id] - current[metric.id];
  const noGoalRegressions = required.filter(metric => metric.role === "goal").every(metric => {
    const allowed = allowance(metric);
    return improvement(metric) >= -allowed && (!allowed || fromStart(metric) >= -allowed);
  });
  const improved = plan.acceptance?.mode === "automatic" ? Number.isFinite(change) && change > 0 && change >= minimum
    : required.some(metric => metric.role === "goal" && improvement(metric) > 0);
  return {
    iteration_passed: guardrailsPassed && noGoalRegressions && improved,
    goal_reached: required.every(meets), guardrails_passed: guardrailsPassed,
    primary_improvement: Number.isFinite(change) ? change : null,
    reason: !guardrailsPassed ? "guardrail_failed" : !noGoalRegressions ? "goal_metric_regressed" : !improved ? "no_sufficient_improvement" : "improved",
  };
}
