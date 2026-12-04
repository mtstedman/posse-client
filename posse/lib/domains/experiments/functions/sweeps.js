// A sweep measures one idea at several values. Its first member is an ordinary
// iteration; the others ("followers") reuse its brief, code shape and review,
// cost no model call, and do not count against the iteration limit.
export const sweepFollower = row => (row?.build?.sweep?.index || 0) > 0;
export const iterationsUsed = c => c.iterations.filter(row => !sweepFollower(row)).length;
// Members of this row's sweep are still to come.
export const sweepOpen = row => !!row?.build?.sweep && row.build.sweep.index < row.build.sweep.of - 1;

// What every member of a sweep scored, for the diagnosis after its last one.
export function sweepTable(c, row, metric) {
  const id = row?.build?.sweep?.id;
  if (!id) return null;
  const members = c.iterations.filter(item => item.build?.sweep?.id === id);
  return { columns: ['iteration', 'value', metric, 'decision', 'reason'],
    rows: members.map(item => [item.number, item.build.sweep.label, item.metrics?.[metric] ?? null, item.decision?.value ?? item.status, item.assessment?.reason ?? item.failure_reason ?? null]),
    note: 'One idea measured at several values. Each member was judged against the version accepted when it ran, so an accepted member raised the bar for those after it.' };
}
