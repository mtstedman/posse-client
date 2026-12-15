// lib/domains/git/functions/merge-gate-outcome-record.js
// The evidence a merge gate leaves on the work item it merged: failures merged
// under a waiver, checks that could not run (advisory), and checks that passed
// (which resolve earlier target debt). The compact record is what the
// in-progress merge marker carries, so a merge whose process died after its
// commit landed still records the same evidence when startup settles it.

import { logEvent } from "../../queue/functions/index.js";
import { debtCheckLabel, recordTargetDebt, resolveTargetDebtEntriesBatch } from "./merge-target-debt-store.js";
import { mergeCheckFailureFingerprint } from "./merge-target-debt.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { MERGE_CHECK_FAILURE_KINDS, MERGE_TARGET_COMPARISON_OUTCOMES } from "../../../catalog/verification.js";

function checkCommand(result) {
  return String(result?.test?.name || result?.test?.id || "");
}

// A nested repository's check keeps its repository, so the same command in
// two repositories stays two records, and the commit it verified there.
function repositoryOf(result) {
  return result?.repository ? { repository: String(result.repository) } : {};
}

// A main check recorded against a nested repository's commit (a merge that
// changed only that repository) stays a main check.
function mainCheckOf(entry) {
  return entry?.main_check ? { main_check: true } : {};
}

function nestedCommitOf(result) {
  return result?.repository && /^[0-9a-f]{40}$/i.test(String(result?.commit || ""))
    ? { commit: String(result.commit), ...(result.target_branch ? { target_branch: String(result.target_branch) } : {}) }
    : {};
}

// Why a check that did not pass ended as it did, when that is known.
function terminationOf(result) {
  return {
    ...(result?.failure_kind ? { failure_kind: result.failure_kind } : {}),
    ...(result?.signal ? { signal: result.signal } : {}),
  };
}

function unverifiedReason(entry) {
  if (entry.failure_kind === MERGE_CHECK_FAILURE_KINDS.SIGNAL) {
    return `it ended on ${entry.signal || "a signal"} before it finished`;
  }
  return entry.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.TARGET_UNAVAILABLE
    ? "unavailable on the target too" : "it could not run on the merge candidate";
}

/**
 * @param {{ waived?: any[], unavailable?: any[], timedOut?: any[], passed?: any[], waivedByGate?: number|null }|null} outcome
 */
export function compactMergeGateOutcome(outcome) {
  if (!outcome) return null;
  const failure = (result, waived) => ({
    command: checkCommand(result),
    cwd_relative: result?.cwd_relative || null,
    failure_fingerprint: ["unavailable", "timed_out"].includes(result?.status) ? null : mergeCheckFailureFingerprint(result),
    outcome: result?.status === "timed_out" ? MERGE_TARGET_COMPARISON_OUTCOMES.TIMED_OUT
      : result?.target_debt_classification?.outcome || MERGE_TARGET_COMPARISON_OUTCOMES.UNVERIFIED,
    ...repositoryOf(result),
    ...nestedCommitOf(result),
    ...terminationOf(result),
    waived,
  });
  return {
    waived_by_gate: outcome.waivedByGate ?? null,
    failures: [
      ...(outcome.waived || []).map((result) => failure(result, true)),
      ...(outcome.unavailable || []).map((result) => failure(result, false)),
      ...(outcome.timedOut || []).map((result) => failure(result, false)),
    ],
    passed: (outcome.passed || []).map((result) => ({ command: checkCommand(result), cwd_relative: result?.cwd_relative || null,
      ...repositoryOf(result), ...nestedCommitOf(result) }))
      .filter((entry) => entry.command),
    // The nested revisions the checks mounted (settleMainPendingRounds).
    ...(Array.isArray(outcome.mounted) ? { mounted: outcome.mounted.map((entry) => ({ path: entry.path, commit: entry.commit })) } : {}),
  };
}

// The main repository's entries of a compact record. A nested repository's
// results are recorded when that repository lands (sub-repository-merge.js),
// once, at its own commit; the main merge records only its own.
function mainRepositoryRecord(record) {
  if (!record) return record;
  const main = (entry) => !entry?.repository;
  return { ...record, failures: (record.failures || []).filter(main), passed: (record.passed || []).filter(main) };
}

/**
 * Record a compact merge gate outcome on the work item at its merge commit.
 * After an ordinary merge this is best effort: the merge already landed, and
 * a failure is logged. Settling an interrupted merge passes `strict`: the
 * error propagates so its transaction rolls back and the marker stays for
 * the next repair, rather than recording the merge without its evidence.
 * A failure or pass that names its own commit (a nested repository's squash)
 * is recorded and resolved at that commit; with `mainCommitted: false` (the
 * main repository made no commit) only those are recorded. `scope: "main"`
 * keeps only the main repository's entries. `isAncestor` limits what a pass
 * resolves to debt its commit contains (resolveTargetDebtEntriesBatch).
 * @returns {{ recorded: boolean, failures: number, resolved: number, error?: string }}
 */
export function recordCompactMergeGateOutcome({ wiId, mergeHash, targetBranch, record: fullRecord, strict = false, mainCommitted = true, scope = "all", isAncestor = null }) {
  const none = { recorded: false, failures: 0, resolved: 0 };
  const record = scope === "main" ? mainRepositoryRecord(fullRecord) : fullRecord;
  if (!record || wiId == null || !/^[0-9a-f]{40}$/i.test(String(mergeHash || ""))) return none;
  const ownCommit = (entry) => (/^[0-9a-f]{40}$/i.test(String(entry?.commit || "")) ? String(entry.commit) : null);
  const applies = (entry) => mainCommitted || !!ownCommit(entry);
  try {
    let failures = 0;
    for (const failure of (record.failures || []).filter(applies)) {
      const commit = ownCommit(failure) || mergeHash;
      const stored = recordTargetDebt(wiId, {
        command: failure.command,
        cwd_relative: failure.cwd_relative || null,
        failure_fingerprint: failure.failure_fingerprint || null,
        commit,
        target_branch: failure.repository ? failure.target_branch || targetBranch : targetBranch,
        outcome: failure.outcome || MERGE_TARGET_COMPARISON_OUTCOMES.UNVERIFIED,
        ...repositoryOf(failure),
        ...mainCheckOf(failure),
        ...terminationOf(failure),
        blocked_work_item_ids: [],
        ...(failure.waived ? { waived_by_gate: record.waived_by_gate } : {}),
      });
      if (!stored) continue;
      failures += 1;
      const command = debtCheckLabel(stored);
      logEvent({ work_item_id: wiId, event_type: EVENT_TYPES.WORK_ITEM_TARGET_DEBT_INTRODUCED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: failure.waived
          ? `${command} ${stored.outcome} merged into ${targetBranch} under waiver gate #${record.waived_by_gate ?? "unknown"}`
          : stored.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.TIMED_OUT
            ? `${command} timed out in the merge into ${targetBranch}; treated as a flake and merged unverified`
            : `${command} merged into ${targetBranch} unverified: ${unverifiedReason(stored)}`,
        event_json: JSON.stringify(stored) });
    }
    const passed = (record.passed || []).filter(applies);
    const resolved = resolveTargetDebtEntriesBatch({ workItemId: wiId, mergeHash, isAncestor,
      checks: passed.map((entry) => ({ command: entry.command, cwdRelative: entry.cwd_relative || null,
        repository: entry.repository || null, mainCheck: !!entry.main_check, commit: ownCommit(entry),
        targetBranch: entry.repository ? entry.target_branch || targetBranch : targetBranch })) });
    // One event per check and the commit it passed at, the same commit the
    // entries' resolved_by names.
    /** @type {Map<string, { label: string, commit: string, targetBranch: string, entries: any[] }>} */
    const byCheck = new Map();
    for (const entry of resolved) {
      const label = debtCheckLabel(entry);
      const key = `${label}\0${entry.passed_at}`;
      let group = byCheck.get(key);
      if (!group) {
        const source = passed.find((check) => check.command === entry.command && (check.repository || null) === (entry.repository || null)
          && !!check.main_check === !!entry.main_check);
        group = { label, commit: entry.passed_at, targetBranch: source?.repository ? source.target_branch || targetBranch : targetBranch, entries: [] };
        byCheck.set(key, group);
      }
      group.entries.push(entry);
    }
    for (const { label, commit, targetBranch: branch, entries } of byCheck.values()) {
      logEvent({ work_item_id: wiId, event_type: EVENT_TYPES.GIT_MERGE_TARGET_DEBT, actor_type: EVENT_ACTORS.SYSTEM,
        message: `${label} passed in the merge of WI#${wiId}; resolved ${entries.length} recorded ${branch} debt entr${entries.length === 1 ? "y" : "ies"}`,
        event_json: JSON.stringify({ resolved_by: { work_item_id: wiId, commit }, resolved: entries }) });
    }
    return { recorded: true, failures, resolved: resolved.length };
  } catch (error) {
    if (strict) throw error;
    try {
      logEvent({ work_item_id: wiId, event_type: EVENT_TYPES.GIT_MERGE, actor_type: EVENT_ACTORS.SYSTEM,
        message: `Recording merge gate evidence for WI#${wiId} failed: ${error?.message || error}`,
        event_json: JSON.stringify({ merge_hash: mergeHash }) });
    } catch { /* observational */ }
    return { ...none, error: String(error?.message || error) };
  }
}
