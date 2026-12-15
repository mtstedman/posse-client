// lib/domains/git/functions/landed-merge-settlement.js
// Settle a merge whose squash commit landed while its process died.
//
// Git writes the squash commit before the post-commit hooks run. A process
// that exits there (a forced stop while a project's post-commit hook deploys,
// wowiekowie WI 224 on 2026-12-14) leaves main holding the merge while the
// queue still says merge_failed and the gate that asked for the merge stays
// resolving. A retry would then squash again or attribute the merge to
// whatever commit HEAD is. The interrupted-merge repair finds the landed
// commit from the in-progress marker and calls this once: the work item is
// merged at that commit, the evidence the gate recorded is kept, and the gate
// whose answer performed the merge completes. Nothing here claims the hook
// (a deployment, an index refresh) finished: its outcome is unknown.

import { getWorkItem, latestWorkItemReopen, listJobsByWorkItem, logEvent, setMergeState, updateWorkItemMetadata } from "../../queue/functions/index.js";
import { completeHumanGateResolution, getHumanGate } from "../../queue/functions/human-gates.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { prepareReviewedSourceMerge } from "./reviewed-source-merge.js";
import { recordMergedSource } from "./merged-source.js";
import { recordCompactMergeGateOutcome } from "./merge-gate-outcome-record.js";
import { DETERMINISTIC_MERGE_FAILURE_KEY } from "./handoff-conflict-resolution.js";
import { recordUnjournaledNestedEvidence, settleMainPendingRounds } from "./sub-repository-merge.js";

// The merge this settlement recorded in full (evidence, merged state, gates),
// on the work item: a later repair of the same marker (its removal failed)
// finds it and records nothing again.
export const INTERRUPTED_MERGE_SETTLEMENT_KEY = "interrupted_merge_settlement";
// The merge whose evidence a merge recorded itself, in the transaction that
// recorded it. Only the evidence: the merged state and the gate that asked
// for the merge are its caller's, after it, and a process stopped in between
// leaves them for the repair (7f7a234 follow-up F3).
export const MERGE_EVIDENCE_RECORDED_KEY = "merge_evidence_recorded";

// A record names the reopen its merge followed (null: none), so a reopen
// after it is told by its event id, not by clocks (d1958e7 follow-up F2):
// the merge's own generation when it is known (its marker names it), not
// whatever reopen is latest when the record is written (d1958e7 recovery
// review F1).
function mergeRecord(wiId, mergeHash, timeKey, reopenEventId = undefined) {
  return { merge_hash: mergeHash, [timeKey]: new Date().toISOString(),
    reopen_event_id: reopenEventId === undefined ? latestWorkItemReopen(wiId)?.id ?? null : reopenEventId };
}

function markMergeSettled(wiId, mergeHash, reopenEventId = undefined) {
  updateWorkItemMetadata(wiId, { ...metadataOf(getWorkItem(wiId)),
    [INTERRUPTED_MERGE_SETTLEMENT_KEY]: mergeRecord(wiId, mergeHash, "settled_at", reopenEventId) });
}

/**
 * The reopen generation an interrupted merge's marker was written for, or
 * undefined for a marker written before markers named it.
 * @returns {number|null|undefined}
 */
function markerGeneration(marker) {
  if (!marker || !Object.hasOwn(marker, "reopen_event_id")) return undefined;
  const id = marker.reopen_event_id;
  return id == null ? null : Number(id);
}

/**
 * Whether the work item was reopened after the marker's merge started: then
 * the landed commit is an earlier generation's, and the work item, its
 * state and its gates are the follow-up's. A marker without its generation
 * is ordered by time against the commit's second, and taken as followed
 * when the reopen's time is gone.
 */
function mergeSuperseded(marker, reopen, landedAtMs) {
  const generation = markerGeneration(marker);
  if (generation !== undefined) return (reopen?.id ?? null) !== generation;
  if (!reopen) return false;
  return reopen.atMs == null || !Number.isFinite(landedAtMs) || reopen.atMs >= landedAtMs;
}

const recordTime = (record) => Date.parse(String(record?.recorded_at || record?.settled_at || ""));

// Whether `reopen` (latestWorkItemReopen) came after `record`. A record
// written before records named their reopen is ordered by time, and taken
// as followed when the reopen's time is gone.
function reopenedAfter(record, reopen) {
  if (!reopen) return false;
  if (Object.hasOwn(record, "reopen_event_id")) return Number(record.reopen_event_id ?? 0) !== reopen.id;
  const at = recordTime(record);
  return reopen.atMs == null || !Number.isFinite(at) || reopen.atMs >= at;
}

/** Whether the evidence of the merge at `mergeHash` is recorded on the work item. */
export function mergeEvidenceRecorded(workItem, mergeHash) {
  const metadata = metadataOf(workItem);
  return !!mergeHash && (metadata[INTERRUPTED_MERGE_SETTLEMENT_KEY]?.merge_hash === mergeHash
    || metadata[MERGE_EVIDENCE_RECORDED_KEY]?.merge_hash === mergeHash);
}

/**
 * The work item's record of the merge at `mergeHash` (its evidence, or its
 * whole settlement) when no reopen followed it: then the merge is still the
 * work item's latest. null otherwise.
 * @param {any} workItem
 * @param {string} mergeHash
 * @param {{ id: number, atMs: number|null }|null} [reopen] latestWorkItemReopen, when already read
 */
export function currentMergeRecord(workItem, mergeHash, reopen = undefined) {
  if (!workItem || !mergeHash) return null;
  const metadata = metadataOf(workItem);
  const records = [metadata[MERGE_EVIDENCE_RECORDED_KEY], metadata[INTERRUPTED_MERGE_SETTLEMENT_KEY]]
    .filter((record) => record?.merge_hash === mergeHash);
  if (records.length === 0) return null;
  const latest = reopen === undefined ? latestWorkItemReopen(workItem.id) : reopen;
  return records.find((record) => !reopenedAfter(record, latest)) || null;
}

/** The commits the work item's merge records name, evidence first. */
export function recordedMergeHashes(workItem) {
  const metadata = metadataOf(workItem);
  return [...new Set([metadata[MERGE_EVIDENCE_RECORDED_KEY]?.merge_hash, metadata[INTERRUPTED_MERGE_SETTLEMENT_KEY]?.merge_hash]
    .filter((hash) => /^[0-9a-f]{40}$/i.test(String(hash || ""))))];
}

/**
 * Record a landed merge's evidence, strictly, in one transaction: main's gate
 * results at `mergeHash`, the libraries' main-check passes and their settled
 * rounds, and the key that tells a repair of the same marker the evidence is
 * there. Throws when any of it cannot be written, writing none of it.
 * @param {{ wiId: number|null, mergeHash: string, targetBranch: string|null, record: any, cwd: string, git: Function }} options
 */
export function recordLandedMergeEvidence({ wiId, mergeHash, targetBranch, record, cwd, git, reopenEventId = undefined }) {
  runImmediateTransaction(getDb(), () => {
    if (record) {
      recordCompactMergeGateOutcome({ wiId, mergeHash, targetBranch, record, scope: "main", strict: true,
        isAncestor: (older, newer) => {
          try { git(["merge-base", "--is-ancestor", older, newer], cwd); return true; } catch { return false; }
        } });
    }
    if (wiId == null) return;
    settleMainPendingRounds(wiId, { record, projectDir: cwd, git, strict: true });
    updateWorkItemMetadata(wiId, { ...metadataOf(getWorkItem(wiId)),
      [MERGE_EVIDENCE_RECORDED_KEY]: mergeRecord(wiId, mergeHash, "recorded_at", reopenEventId) });
  });
}

// Gate answers that merge the work item (merge_failure_recovery and
// merge_verification_review offer them).
const MERGING_GATE_ACTIONS = new Set(["merge", "waive_tests", "commit"]);

function metadataOf(workItem) {
  try {
    const parsed = JSON.parse(workItem?.metadata_json || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolvingMergingGates(wiId) {
  return listJobsByWorkItem(wiId)
    .filter((job) => job.job_type === "human_input")
    .map((job) => getHumanGate(job.id))
    .filter((gate) => gate?.gate_state === "resolving" && MERGING_GATE_ACTIONS.has(gate.resolution_action));
}

/** The work items with a merge answer resolving, in one query. */
export function workItemsWithResolvingMergeAnswers() {
  const actions = [...MERGING_GATE_ACTIONS];
  return new Set(getDb().prepare(`
    SELECT DISTINCT job.work_item_id AS id
    FROM human_gates gate
    JOIN jobs job ON job.id = gate.gate_job_id
    WHERE gate.gate_state = 'resolving'
      AND gate.resolution_action IN (${actions.map(() => "?").join(",")})
      AND job.work_item_id IS NOT NULL
  `).all(...actions).map((row) => Number(row.id)));
}

/**
 * Complete the gates whose merge answer is resolving, for a merge that
 * landed at `mergeHash`. Throws when one does not complete.
 * @returns {number[]} the completed gates' job ids
 */
function completeMergingGates(wiId, mergeHash, recovered, gates = resolvingMergingGates(wiId)) {
  const completed = [];
  for (const gate of gates) {
    const outcome = completeHumanGateResolution({
      gateJobId: gate.gate_job_id,
      leaseToken: null,
      resolution: { merged: true, merge_hash: mergeHash, recovered },
    });
    if (!outcome?.ok) throw new Error(`gate #${gate.gate_job_id} did not complete (${outcome?.reason || "unknown"})`);
    completed.push(gate.gate_job_id);
  }
  return completed;
}

/**
 * A merge that landed, recorded its evidence and removed its marker, then
 * stopped before its caller completed the gate that asked for it: before or
 * after it set merged (d1958e7 review F4, follow-up F4). Canonical-squash
 * reconciliation calls this for the commit it found or the work item's
 * records name. The gate's merge is proven when a record no reopen followed
 * names that commit, and the gate began resolving before the record was
 * written: a gate that began later asks for later work. Those complete;
 * nothing else is recorded, so the merge is not recorded twice.
 * @returns {number[]} the completed gates' job ids
 */
export function completeProvenMergingGates(wiId, mergeHash) {
  return runImmediateTransaction(getDb(), () => {
    const record = currentMergeRecord(getWorkItem(wiId), mergeHash);
    const recordedAt = recordTime(record);
    if (!record || !Number.isFinite(recordedAt)) return [];
    const gates = resolvingMergingGates(wiId).filter((gate) => {
      const began = Date.parse(String(gate.updated_at || ""));
      return Number.isFinite(began) && began <= recordedAt;
    });
    return completeMergingGates(wiId, mergeHash, "canonical_squash_commit", gates);
  });
}

/**
 * Git lookups run first; every queue update then commits in one transaction
 * or not at all. A failure (a gate that does not complete included) throws,
 * so recoverInterruptedSquash keeps the marker and the next repair settles
 * the whole merge again rather than finding it half recorded.
 * @param {{ marker: any, landedCommit: string, cwd: string, git: Function }} options
 * @returns {{ settled: boolean, reason?: string, work_item_id?: number, merge_hash?: string, completed_gates?: number[] }}
 */
export function settleLandedInterruptedMerge({ marker, landedCommit, cwd, git }) {
  const wiId = Number(marker?.wi_id);
  if (!Number.isSafeInteger(wiId) || wiId <= 0) return { settled: false, reason: "no_work_item" };
  if (!/^[0-9a-f]{40}$/i.test(String(landedCommit || ""))) return { settled: false, reason: "no_commit" };
  const workItem = getWorkItem(wiId);
  if (!workItem) return { settled: false, reason: "work_item_missing" };
  // The key alone is not the whole of it: an earlier version wrote it for
  // the evidence only, before the merged state and the gate (d1958e7 review
  // F4). It is taken as settled only when the queue agrees.
  if (metadataOf(workItem)[INTERRUPTED_MERGE_SETTLEMENT_KEY]?.merge_hash === landedCommit
    && workItem.merge_state === "merged" && resolvingMergingGates(wiId).length === 0) {
    return { settled: true, already_settled: true, work_item_id: wiId, merge_hash: landedCommit, completed_gates: [] };
  }
  // The merge's branch, or a work item whose branch is gone.
  const onMarkerBranch = (item) => !marker.branch || !item.branch_name || marker.branch === item.branch_name;
  const targetBranch = marker.target || null;
  const proof = onMarkerBranch(workItem)
    ? prepareReviewedSourceMerge({ workItemId: wiId, sourceHead: marker.source_head || null, mergeHash: landedCommit, cwd, git })
    : null;
  const landedAtMs = markerGeneration(marker) === undefined ? Number(git(["log", "-1", "--format=%ct", landedCommit], cwd)) * 1000 : NaN;

  return runImmediateTransaction(getDb(), () => {
    const current = getWorkItem(wiId);
    if (!current) return { settled: false, reason: "work_item_missing" };
    // Before the branch: a follow-up on a new branch still owes the old
    // commit's evidence (d1958e7 recovery recheck F1).
    if (mergeSuperseded(marker, latestWorkItemReopen(wiId), landedAtMs)) {
      return settleSupersededMerge({ wiId, marker, landedCommit, targetBranch, cwd, git, current });
    }
    // Another branch with no reopen since the merge started: whose work the
    // commit completes is not known. The marker stays, and with it the
    // warning that its evidence is owed.
    if (!onMarkerBranch(workItem) || !onMarkerBranch(current)) {
      return { settled: false, reason: "branch_mismatch", work_item_id: wiId };
    }
    // Another path (canonical-squash reconciliation, an operator) may have
    // set merged without the evidence or the gate: the settlement finishes
    // what is missing instead of taking the flag for the whole of it. The
    // merge itself may have recorded the evidence and stopped before its
    // caller set merged and completed the gate: that evidence is not written
    // again, and the rest is finished here.
    const alreadyMerged = current.merge_state === "merged";
    const mergingGates = resolvingMergingGates(wiId);
    const evidenceRecorded = mergeEvidenceRecorded(current, landedCommit);
    const generation = markerGeneration(marker);
    if (evidenceRecorded && alreadyMerged && mergingGates.length === 0) {
      markMergeSettled(wiId, landedCommit, generation);
      return { settled: true, already_settled: true, work_item_id: wiId, merge_hash: landedCommit, completed_gates: [] };
    }
    proof?.write();
    // Read after the proof: a copy taken earlier would write the proof away.
    const metadata = metadataOf(getWorkItem(wiId));
    if (Object.prototype.hasOwnProperty.call(metadata, DETERMINISTIC_MERGE_FAILURE_KEY)) {
      delete metadata[DETERMINISTIC_MERGE_FAILURE_KEY];
      updateWorkItemMetadata(wiId, metadata);
    }
    // Strict: evidence that cannot be written rolls the whole settlement back.
    // Main's entries here; a nested repository's were recorded as it landed,
    // unless an older client's marker holds the only copy.
    let evidence = { recorded: false, already_recorded: true };
    if (!evidenceRecorded) {
      evidence = recordCompactMergeGateOutcome({ wiId, mergeHash: landedCommit, targetBranch,
        record: marker.gate_outcome || null, strict: true, scope: "main",
        isAncestor: (older, newer) => {
          try { git(["merge-base", "--is-ancestor", older, newer], cwd); return true; } catch { return false; }
        } });
      if (marker.gate_outcome) recordUnjournaledNestedEvidence(wiId, marker.gate_outcome, { projectDir: cwd, git, targetBranch });
      // The main commit landed: libraries that landed with it no longer wait.
      settleMainPendingRounds(wiId, { record: marker.gate_outcome || null, projectDir: cwd, git, strict: true });
    }
    if (!alreadyMerged) setMergeState(wiId, "merged");
    // What the merge took: later cleanup deletes the branch only at it.
    if (marker.branch && marker.source_head) {
      recordMergedSource({ workItemId: wiId, branch: marker.branch, sourceHead: marker.source_head, mergeCommit: landedCommit,
        reopenEventId: generation === undefined ? (latestWorkItemReopen(wiId)?.id ?? null) : generation });
    }
    const completedGates = completeMergingGates(wiId, landedCommit, "interrupted_merge", mergingGates);
    const waiverGate = marker.gate_outcome?.waived_by_gate
      ?? mergingGates.find((gate) => gate.resolution_action === "waive_tests")?.gate_job_id
      ?? null;
    markMergeSettled(wiId, landedCommit, generation);
    if (alreadyMerged) {
      logEvent({
        work_item_id: wiId,
        event_type: EVENT_TYPES.GIT_MERGE,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `Finished settling the interrupted merge of ${marker.branch || `WI#${wiId}`} at ${landedCommit}: it was already marked merged; ${evidenceRecorded ? "its gate evidence was already recorded" : "recorded its gate evidence"} and completed ${completedGates.length} gate(s)`,
        event_json: JSON.stringify({ merge_hash: landedCommit, recovered: "interrupted_merge", already_merged: true,
          gate_outcome_recorded: evidence.recorded, completed_gates: completedGates }),
      });
      return { settled: true, already_merged: true, work_item_id: wiId, merge_hash: landedCommit, completed_gates: completedGates };
    }
    logEvent({
      work_item_id: wiId,
      event_type: EVENT_TYPES.WORK_ITEM_MERGED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Recorded the merge of ${marker.branch || `WI#${wiId}`} into ${targetBranch || "the target"} at ${landedCommit}: the commit landed before its process stopped; post-commit hook outcome unknown`,
      event_json: JSON.stringify({
        branch: marker.branch || null,
        merge_hash: landedCommit,
        target_branch: targetBranch,
        pre_merge_head: marker.pre_merge_head || null,
        recovered: "interrupted_merge",
        hook_outcome: "unknown",
        gate_outcome_recorded: evidence.recorded,
        waived_by_gate: waiverGate,
        completed_gates: completedGates,
      }),
    });
    return { settled: true, work_item_id: wiId, merge_hash: landedCommit, completed_gates: completedGates };
  });
}

/**
 * The landed commit of a work item reopened since its merge started: what
 * it owes on the target (its gate's evidence) is recorded once, under the
 * merge's own generation so no later reader takes it for the follow-up's,
 * and nothing else. The follow-up's state, branch and gates are left as
 * they are (d1958e7 recovery review F1). Inside the settlement transaction.
 */
function settleSupersededMerge({ wiId, marker, landedCommit, targetBranch, cwd, git, current }) {
  let recorded = false;
  if (!mergeEvidenceRecorded(current, landedCommit)) {
    recordCompactMergeGateOutcome({ wiId, mergeHash: landedCommit, targetBranch,
      record: marker.gate_outcome || null, strict: true, scope: "main",
      isAncestor: (older, newer) => {
        try { git(["merge-base", "--is-ancestor", older, newer], cwd); return true; } catch { return false; }
      } });
    if (marker.gate_outcome) recordUnjournaledNestedEvidence(wiId, marker.gate_outcome, { projectDir: cwd, git, targetBranch });
    // Rounds still pending are this merge's: no other merge runs while its
    // marker stays.
    settleMainPendingRounds(wiId, { record: marker.gate_outcome || null, projectDir: cwd, git, strict: true });
    // The generation it was for, or none it could still be current for.
    const generation = markerGeneration(marker);
    updateWorkItemMetadata(wiId, { ...metadataOf(getWorkItem(wiId)),
      [MERGE_EVIDENCE_RECORDED_KEY]: mergeRecord(wiId, landedCommit, "recorded_at", generation === undefined ? null : generation) });
    recorded = true;
  }
  logEvent({
    work_item_id: wiId,
    event_type: EVENT_TYPES.GIT_MERGE,
    actor_type: EVENT_ACTORS.SYSTEM,
    message: `Settled the interrupted merge of ${marker.branch || `WI#${wiId}`} at ${landedCommit} for the generation it was made for: WI#${wiId} was reopened since, so its follow-up's state and gates are left as they are${recorded ? "; recorded the gate evidence the commit owed" : ""}`,
    event_json: JSON.stringify({ merge_hash: landedCommit, recovered: "interrupted_merge", superseded: true, gate_outcome_recorded: recorded }),
  });
  return { settled: true, superseded: true, work_item_id: wiId, merge_hash: landedCommit, completed_gates: [] };
}
