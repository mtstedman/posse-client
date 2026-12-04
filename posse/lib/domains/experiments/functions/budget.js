import { EXPERIMENT_BUDGET_POLICY } from '../../../catalog/experiment-budget.js';
import { getSetting } from '../../settings/functions/repository-settings.js';

export function experimentBudget(overrides = {}, readSetting = getSetting) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key => !Object.hasOwn(EXPERIMENT_BUDGET_POLICY, key))) throw new Error('Invalid experiment budget fields.');
  return Object.fromEntries(Object.entries(EXPERIMENT_BUDGET_POLICY).map(([field, rule]) => {
    if (Object.hasOwn(overrides, field) && typeof overrides[field] !== 'number') throw new Error(`Invalid experiment budget: ${field}`);
    const stored = Object.hasOwn(overrides, field) ? overrides[field] : readSetting(rule.key);
    const value = stored == null || stored === '' ? rule.default : Number(stored);
    if (!Number.isFinite(value) || value < 0 || value > rule.max || (field !== 'spend_usd' && !Number.isInteger(value))) throw new Error(`Invalid experiment budget: ${field}`);
    return [field, value];
  }));
}

const measuredFields = { model_calls: 'calls', tokens: 'tokens', spend_usd: 'USD' };

export function experimentUsageLimitReached(budget, usage) {
  return Object.keys(measuredFields).some(key => budget[key] > 0 && usage[key] >= budget[key]);
}

// The hard ceiling for finishing a candidate that was already in flight when
// a limit was reached.
export function experimentUsageOverrun(budget, usage, factor) {
  return Object.keys(measuredFields).some(key => budget[key] > 0 && usage[key] >= budget[key] * factor);
}

export function experimentBudgetNudge(record, now) {
  const { setup: { budget }, usage } = record;
  const limits = Object.entries(measuredFields)
    .filter(([key]) => budget[key] > 0)
    .map(([key, label]) => ({ fraction: usage[key] / budget[key], remaining: Math.max(0, budget[key] - usage[key]), label }));
  if (record.deadline_at != null) {
    const remaining = Math.max(0, Math.floor((record.deadline_at - now) / 1000));
    limits.push({ fraction: 1 - remaining / budget.wall_seconds, remaining, label: 'seconds' });
  }
  if (!limits.some(limit => limit.fraction >= 0.8)) return '';
  const remaining = limits.map(limit => `${Number(limit.remaining.toFixed(2))} ${limit.label}`).join(', ');
  return `Budget nearing its limit: ${remaining} remain. Reuse supplied source and converge on a supported submission; do not skip review or invent evidence.`;
}
