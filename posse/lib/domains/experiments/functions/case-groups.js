import { EXPERIMENT_LATENCY_METRIC as LATENCY } from '../../../catalog/experiment-measurement.js';
import { EXPERIMENT_LIMITS as L } from '../../../catalog/experiments.js';
import { aggregate } from './holdout.js';

const rounded = value => typeof value === 'number' ? Number(value.toPrecision(6)) : value;

export function primaryMetric(plan) {
  return plan.metrics.find(metric => metric.id === plan.acceptance?.primary_metric) || plan.metrics.find(metric => metric.role === 'goal');
}

// Only tags the plan declares as groups. Other tags are written for people and
// can name the expected answer, so they never reach an agent.
export function caseGroups(plan, item) {
  const prefix = plan.acceptance?.groups?.tag_prefix;
  if (typeof prefix !== 'string') return [];
  return [...new Set((item.tags || []).filter(tag => typeof tag === 'string' && tag.startsWith(prefix)))];
}

// A tag every case carries separates nothing. It is never a group, whatever
// the prefix selects.
export function universalGroups(plan, cases) {
  if (cases.length < 2) return [];
  return caseGroups(plan, cases[0]).filter(tag => cases.every(item => caseGroups(plan, item).includes(tag)));
}

// Owner-only evidence: the primary metric per declared group over every case
// (acceptance) and over the cases the agents may study (their feedback).
// Owner-timed latency varies between identical runs, so it is never grouped.
export function groupMetrics(plan, evaluation, observations, held = new Set()) {
  const metric = primaryMetric(plan);
  if (!plan.acceptance?.groups || !metric || metric.id === LATENCY) return null;
  const values = new Map(observations.map(row => [row.case_id, row.values?.[metric.id]]));
  const groups = new Map(), universal = universalGroups(plan, evaluation.cases);
  for (const item of evaluation.cases) for (const group of caseGroups(plan, item)) {
    if (universal.includes(group)) continue;
    const value = values.get(item.id);
    if (!Number.isFinite(value)) continue;
    const entry = groups.get(group) || { all: [], tuning: [] };
    entry.all.push(value);
    if (!held.has(item.id)) entry.tuning.push(value);
    groups.set(group, entry);
  }
  return { metric: metric.id, total_cases: evaluation.cases.length, columns: ['group', 'cases', 'tuning_cases', 'value', 'tuning_value'],
    rows: [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([group, { all, tuning }]) => [group, all.length, tuning.length, aggregate(metric, all), aggregate(metric, tuning)]) };
}

const groupValue = (table, group, column) => table?.rows.find(row => row[0] === group)?.[column] ?? null;

// Agent feedback: studied cases only, the same boundary as field summaries.
export function agentGroupScores(c) {
  const start = c.starting_baseline.groups;
  if (!start) return null;
  const latest = c.iterations.findLast(row => row.groups && row.status === 'completed');
  const rows = start.rows.filter(row => row[2] > 0).map(row => [row[0], row[2], rounded(row[4]), rounded(groupValue(c.current_baseline.groups, row[0], 4)),
    ...(latest ? [rounded(groupValue(latest.groups, row[0], 4))] : [])]);
  return { metric: start.metric, columns: ['group', 'cases', 'starting', 'accepted', ...(latest ? [`iteration_${latest.number}`] : [])],
    rows: rows.slice(0, L.reportedGroups), ...(rows.length > L.reportedGroups ? { omitted: rows.length - L.reportedGroups } : {}) };
}

// Operator report: every case, including held-out ones.
export function groupReport(c) {
  const start = c.starting_baseline.groups;
  if (!start) return null;
  const latest = c.iterations.findLast(row => row.groups && row.status === 'completed');
  return { metric: start.metric, columns: ['group', 'cases', 'starting', 'accepted', 'latest'], latest_iteration: latest?.number ?? null,
    rows: start.rows.map(row => [row[0], row[1], row[3], groupValue(c.current_baseline.groups, row[0], 3), latest ? groupValue(latest.groups, row[0], 3) : null]) };
}

function scoreColumns(report) {
  const score = report.columns.indexOf('score'), end = report.columns.indexOf('resources'), id = report.columns.indexOf('case_id');
  const fields = report.columns.slice(score + 1, end).filter(name => name !== LATENCY);
  const indexes = fields.map(name => report.columns.indexOf(name)), returned = report.columns.indexOf('returned');
  return { fields, counted: returned >= 0,
    rows: new Map(report.rows.map(row => [row[id], { score: row[score], fields: indexes.map(index => row[index]), returned: returned >= 0 ? row[returned] : null }])) };
}

// True only when every case scored exactly as in the compared run, field by
// field. Latency is excluded: it differs between identical runs.
export function unchangedCaseScores(previous, report) {
  if (!previous || !report || previous.corpus_revision !== report.corpus_revision || previous.rows.length !== report.rows.length) return false;
  const before = scoreColumns(previous), after = scoreColumns(report);
  if (before.fields.join('\0') !== after.fields.join('\0')) return false;
  for (const [id, now] of after.rows) {
    const then = before.rows.get(id);
    if (!then || !Object.is(then.score, now.score) || now.fields.some((value, index) => !Object.is(value, then.fields[index]))) return false;
  }
  return true;
}

// Per declared group (or over every studied case): how the scores are
// distributed, how many cases moved against the compared version, and how
// many cases returned no item at all. One table instead of paging every case.
function scoreSummary(rows, { grouped, at, counted }) {
  const groups = new Map();
  for (const row of rows) for (const group of grouped ? row[1] : ['all']) {
    const entry = groups.get(group) || { cases: 0, zero: 0, partial: 0, full: 0, improved: 0, regressed: 0, nothing: 0 };
    const score = row[at], before = row[at + 1];
    entry.cases++; entry[score === 1 ? 'full' : score === 0 ? 'zero' : 'partial']++;
    if (before !== null && score > before) entry.improved++;
    if (before !== null && score < before) entry.regressed++;
    const counts = Object.values(row.returned || {});
    if (counted && score < 1 && counts.length && counts.every(count => count === 0)) entry.nothing++;
    groups.set(group, entry);
  }
  const names = [...groups.keys()].sort().slice(0, L.reportedGroups);
  return { columns: ['group', 'cases', 'zero_score', 'partial_score', 'full_score', 'improved', 'regressed', ...(counted ? ['below_full_nothing_returned'] : [])],
    rows: names.map(name => { const e = groups.get(name); return [name, e.cases, e.zero, e.partial, e.full, e.improved, e.regressed, ...(counted ? [e.nothing] : [])]; }),
    ...(groups.size > names.length ? { omitted: groups.size - names.length } : {}) };
}

// Studied cases only, addressed by their position in the visible evaluation,
// which is what the corpus inspection tools accept. `returned` counts the
// items the candidate itself returned per set/object field; expected counts
// stay private.
export function caseScorePage(plan, visible, latest, compared, { order, group, offset = 0 }, size) {
  const grouped = !!plan.acceptance?.groups, universal = grouped ? universalGroups(plan, visible.cases) : [];
  const now = scoreColumns(latest), before = compared ? scoreColumns(compared) : null;
  const counted = now.counted, at = grouped ? 2 : 1;
  let rows = visible.cases.map((item, index) => [item, index]).filter(([item]) => now.rows.has(item.id)).map(([item, index]) => {
    const current = now.rows.get(item.id), prior = before?.rows.get(item.id);
    const row = [index, ...(grouped ? [caseGroups(plan, item).filter(tag => !universal.includes(tag))] : []), current.score, prior ? prior.score : null, ...current.fields,
      ...(counted ? [current.returned || {}, prior?.returned ?? null] : [])];
    return Object.assign(row, { returned: current.returned });
  });
  const summary = scoreSummary(rows, { grouped, at, counted });
  if (group !== undefined) rows = grouped ? rows.filter(row => row[1].includes(group)) : [];
  if (order === 'changed') rows = rows.filter(row => row[at + 1] !== null && row[at] !== row[at + 1])
    .sort((a, b) => Math.abs(b[at] - b[at + 1]) - Math.abs(a[at] - a[at + 1]) || a[0] - b[0]);
  else if (order === 'worst') rows.sort((a, b) => a[at] - b[at] || a[0] - b[0]);
  const page = rows.slice(offset, offset + size).map(row => [...row]);
  return { columns: ['case_index', ...(grouped ? ['groups'] : []), 'score', 'compared_score', ...now.fields, ...(counted ? ['returned', 'compared_returned'] : [])],
    rows: page, total: rows.length, next_offset: offset + page.length < rows.length ? offset + page.length : null, summary };
}
