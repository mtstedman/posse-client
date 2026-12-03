import { EXPERIMENT_DIAGNOSIS_LIMITS as L } from '../../../catalog/experiment-runner.js';
import { fileDigest } from './snapshots.js';

const brief = (value, limit) => String(value || '').replace(/\s+/g, ' ').slice(0, limit);

// The latest measured result not yet diagnosed: the baseline first, then each
// decided iteration. A failed run has no scores to diagnose.
export function pendingDiagnosis(c, record) {
  if (!c.starting_baseline.metrics) return null;
  const done = record.last_diagnosed ?? -1;
  const latest = c.iterations.findLast(row => row.status === 'completed' && row.decision);
  const after = latest ? latest.number : 0;
  return after > done ? { after } : null;
}

// The run a measured candidate was compared with: its parent snapshot's run.
export function comparedRun(c, row) {
  if (row.parent_snapshot === c.starting_baseline.snapshot_digest) return c.starting_baseline.run_id ?? null;
  return c.iterations.find(item => item.decision?.value === 'accept' && item.snapshot_digest === row.parent_snapshot)?.run_id ?? null;
}

// A queued brief keeps its intent across an accepted snapshot. Its prefetch
// targets are repaired, not discarded: the current digest, and a start line
// clamped into the file. The writer reads the new source either way.
export function refreshTargets(files, proposals) {
  return proposals.map(proposal => ({ ...proposal, targets: (proposal.targets || []).map(target => typeof files[target.path] !== 'string' ? target
    : { ...target, sha256: fileDigest(files[target.path]), start_line: Math.min(target.start_line, files[target.path].split('\n').length) }) }));
}

// Deterministic application of a diagnosis triage. A drop must cite a measured
// iteration, so triage cannot become a second round of guessing; anything the
// triage does not name keeps its place after the explicitly ordered ids.
export function applyTriage(proposals, diagnosis, measured) {
  const byId = new Map(proposals.map(proposal => [proposal.id, proposal]));
  const dropped = [], ignored = [];
  let amended = 0;
  for (const item of diagnosis.triage || []) {
    const proposal = byId.get(item.id);
    if (!proposal) { ignored.push({ id: item.id, reason: 'unknown_id' }); continue; }
    if (item.action === 'drop') {
      if (!measured.has(item.evidence_iteration)) { ignored.push({ id: item.id, reason: 'drop_without_measurement' }); continue; }
      byId.delete(item.id);
      dropped.push({ id: item.id, idea: brief(proposal.instructions, 400), reason: brief(item.reason, 400), evidence_iteration: item.evidence_iteration });
    } else if (item.action === 'amend') {
      if (!item.instructions) { ignored.push({ id: item.id, reason: 'amend_without_instructions' }); continue; }
      // Code drafted ahead for the old brief no longer matches the amended one.
      const { built: _built, ...rest } = proposal;
      byId.set(item.id, { ...rest, instructions: item.instructions, amended: (proposal.amended || 0) + 1 });
      amended++;
    }
  }
  const ranked = (diagnosis.order || []).filter(id => byId.has(id));
  const rest = proposals.map(proposal => proposal.id).filter(id => byId.has(id) && !ranked.includes(id));
  return { proposals: [...ranked, ...rest].map(id => byId.get(id)), dropped, ignored, amended };
}

// Finding ids are renumbered by every diagnosis, so a queued brief keeps the
// categories of the findings it was proposed against; those still mean the
// same failures when a later diagnosis numbers them differently.
export function addressedFindings(diagnosis, ids = []) {
  return ids.map(id => diagnosis?.findings?.find(item => item.id === id)?.category).filter(Boolean).map(category => brief(category, 160));
}

// New briefs enter a queue of at most `capacity`. A full queue makes room by
// displacing its lowest-ranked ideas; they were never measured, so the
// graveyard shows them as displaced, not disproved. A prepared idea runs first.
export function admitProposals(existing, added, capacity, { first = false } = {}) {
  const fresh = added.slice(0, capacity), kept = existing.slice(0, Math.max(0, capacity - fresh.length));
  const displaced = existing.slice(kept.length).map(proposal => ({ id: proposal.id, idea: brief(proposal.instructions, 400),
    reason: 'Displaced from a full queue by newer briefs; never measured.', outcome: 'displaced' }));
  return { proposals: first ? [...fresh, ...kept] : [...kept, ...fresh], displaced };
}

export function queueTable(proposals = []) {
  return { columns: ['id', 'instructions', 'addresses'], rows: proposals.map(proposal => [proposal.id, brief(proposal.instructions, 400), proposal.addressed || proposal.addresses || []]) };
}

// Rejected, failed and dropped ideas with their reasons, so a variant of a
// disproved idea is not proposed again. Displaced ideas were never measured.
export function ideaGraveyard(c, record) {
  const why = number => record.diagnoses?.find(item => item.after === number)?.delta;
  const measured = c.iterations.filter(row => row.decision?.value === 'reject' || ['failed', 'cancelled'].includes(row.status)).map(row => ({
    iteration: row.number, idea: brief(row.hypothesis, 300), outcome: row.assessment?.reason || row.failure_reason || row.status,
    ...(row.unchanged_scores ? { unchanged_scores: true } : {}), ...(why(row.number) ? { why: brief(why(row.number), 400) } : {}) }));
  const dropped = (record.dropped_ideas || []).map(item => ({ idea: item.idea, outcome: item.outcome || 'dropped', why: item.reason, ...(item.evidence_iteration !== undefined ? { evidence_iteration: item.evidence_iteration } : {}) }));
  const entries = [...measured, ...dropped];
  return { entries: entries.slice(-L.graveyard), ...(entries.length > L.graveyard ? { omitted: entries.length - L.graveyard } : {}) };
}

export function diagnosisSummary(diagnosis) {
  if (!diagnosis?.findings) return null;
  return { after: diagnosis.after, findings: { columns: ['id', 'category', 'cases', 'groups', 'reachable', 'evidence'],
    rows: diagnosis.findings.map(item => [item.id, item.category, item.cases, item.groups, item.reachable, item.evidence]) },
    ...(diagnosis.delta ? { delta: diagnosis.delta } : {}) };
}
