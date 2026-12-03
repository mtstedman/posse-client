import { createHash } from 'node:crypto';

// A fixed share of cases that the writing and reviewing roles can neither
// inspect nor receive field feedback about. Every case still runs and counts,
// so the split costs no extra measurement. Membership depends only on the
// frozen evaluation, never on a candidate or on case order.
export function holdoutCaseIds(plan, evaluation) {
  const fraction = plan.holdout?.fraction, cases = evaluation?.cases || [];
  if (!fraction || cases.length < 2) return new Set();
  const count = Math.min(cases.length - 1, Math.max(1, Math.round(cases.length * fraction)));
  const rank = id => createHash('sha256').update(`${plan.evaluation.digest}:${id}`).digest('hex');
  return new Set(cases.map(item => [rank(item.id), item.id]).sort((a, b) => a[0] < b[0] ? -1 : 1).slice(0, count).map(row => row[1]));
}

// The evaluation as an agent may see it: held-out cases are absent, so case
// positions never reveal or reach them.
export function visibleEvaluation(plan, evaluation) {
  const held = holdoutCaseIds(plan, evaluation);
  return held.size ? { ...evaluation, cases: evaluation.cases.filter(item => !held.has(item.id)) } : evaluation;
}

export function aggregate(metric, values) {
  if (!values.length) return null;
  if (metric.aggregation === 'mean') return values.reduce((sum, value) => sum + value, 0) / values.length;
  if (metric.aggregation === 'min') return Math.min(...values);
  if (metric.aggregation === 'max') return Math.max(...values);
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

// The declared metrics over each side of the split, using the plan's own
// aggregations. Null when the plan declares no holdout.
export function splitMetrics(plan, held, observations) {
  if (!held.size) return null;
  const side = rows => Object.fromEntries(plan.metrics.map(metric => [metric.id, aggregate(metric, rows.map(row => row.values[metric.id]))]));
  const holdout = observations.filter(row => held.has(row.case_id)), tuning = observations.filter(row => !held.has(row.case_id));
  return { holdout_cases: holdout.length, tuning_cases: tuning.length, tuning: side(tuning), holdout: side(holdout) };
}
