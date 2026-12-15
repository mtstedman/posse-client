// @ts-check
// Queue-backed target debt transitions; each update retains its transaction.
import { getWorkItem, updateWorkItemMetadata } from "../../queue/functions/index.js";
import { getDb } from "../../../shared/storage/functions/index.js";

/**
 * How a debt entry names its check: a nested repository's own check "in" that
 * repository; a main check recorded against a nested commit (a merge that
 * changed only that repository, dc381d3 review F6) as a main check against it.
 */
export function debtCheckLabel(entry) {
  if (!entry?.repository) return String(entry?.command || "");
  return entry.main_check ? `${entry.command} (main check against ${entry.repository})` : `${entry.command} in ${entry.repository}`;
}

/**
 * Append a failing check to a work item's target_debt (the work item whose
 * merge commit introduced it), or extend the matching entry's blocked work
 * items. Returns the stored entry, or null when the work item is gone.
 */
export function recordTargetDebt(workItemId, record) {
  let stored = null;
  getDb().transaction(() => {
    const row = getWorkItem(workItemId);
    if (!row) return;
    let metadata;
    try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { metadata = {}; }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) metadata = {};
    const existing = Array.isArray(metadata.target_debt) ? metadata.target_debt : [];
    // A nested repository's check is its own record, even with the same command.
    const prior = existing.find((item) => item.command === record.command
      && (item.repository || null) === (record.repository || null) && !!item.main_check === !!record.main_check
      && (item.failure_fingerprint || null) === (record.failure_fingerprint || null) && item.commit === record.commit);
    if (prior) {
      prior.blocked_work_item_ids = [...new Set([...(prior.blocked_work_item_ids || []), ...(record.blocked_work_item_ids || [])])];
      stored = prior;
    } else {
      stored = { ...record, blocked_work_item_ids: record.blocked_work_item_ids || [], recorded_at: new Date().toISOString() };
      existing.push(stored);
    }
    updateWorkItemMetadata(workItemId, { ...metadata, target_debt: existing });
  })();
  return stored;
}

/**
 * A merge whose candidate passed `command` (in `cwdRelative` of `repository`,
 * the main repository when null) clears the open target_debt entries for that
 * check: the target no longer fails it.
 */
export function resolveTargetDebtEntries({ command, cwdRelative = null, repository = null, workItemId, mergeHash, isAncestor = null }) {
  return resolveTargetDebtEntriesBatch({ checks: [{ command, cwdRelative, repository }], workItemId, mergeHash, isAncestor });
}

// A main check recorded against a nested commit is its own check: a pass of
// the nested repository's same-named check does not speak for it.
const checkKey = (command, cwdRelative, repository, mainCheck = false) => `${repository || ""}\0${cwdRelative || ""}\0${command}\0${mainCheck ? "main" : ""}`;

/**
 * Resolve the open target_debt entries every passed check in `checks` clears,
 * in one scan: the work items holding debt are read once and each affected
 * row is written once, however many checks passed (a nested merge records
 * dozens). An entry recorded at the commit that passed (`check.commit`, the
 * merge commit `mergeHash` when absent) is that merge's own and stays open.
 *
 * A pass speaks only for what it contains: with `isAncestor(entryCommit,
 * passCommit, repository)` an entry is resolved only when its commit is an
 * ancestor of the commit that passed, in the same repository, on the same
 * target branch. A pass on an older commit (an earlier merge's evidence
 * recorded late) leaves newer debt open, and an ancestry check that fails
 * leaves it open too.
 * @param {{ checks: Array<{ command: string, cwdRelative?: string|null, repository?: string|null, mainCheck?: boolean, commit?: string|null, targetBranch?: string|null }>, workItemId: number, mergeHash: string, isAncestor?: ((older: string, newer: string, repository: string|null) => boolean)|null }} options
 */
export function resolveTargetDebtEntriesBatch({ checks = [], workItemId, mergeHash, isAncestor = null }) {
  /** @type {Map<string, { commit: string, targetBranch: string|null }>} */
  const passedAt = new Map();
  for (const check of checks) {
    if (!check?.command) continue;
    passedAt.set(checkKey(check.command, check.cwdRelative, check.repository, check.mainCheck),
      { commit: check.commit || mergeHash, targetBranch: check.targetBranch || null });
  }
  // One Git question per repository and commit pair in a batch, however
  // many entries share it (a nested merge resolves dozens at one commit); a
  // "no", or a check that failed, is cached as well.
  /** @type {Map<string, boolean>} */
  const ancestry = new Map();
  const contains = (entry, commit) => {
    if (typeof isAncestor !== "function") return true;
    const key = `${entry.repository || ""}\0${entry.commit || ""}\0${commit}`;
    if (!ancestry.has(key)) {
      let answer = false;
      try { answer = isAncestor(String(entry.commit || ""), commit, entry.repository || null) === true; } catch { answer = false; }
      ancestry.set(key, answer);
    }
    return ancestry.get(key) === true;
  };
  const resolved = [];
  if (passedAt.size === 0) return resolved;
  const db = getDb();
  db.transaction(() => {
    const rows = /** @type {Array<{ id: number, metadata_json: string }>} */ (db.prepare(`
      SELECT id, metadata_json FROM work_items
      WHERE json_valid(metadata_json) AND json_extract(metadata_json, '$.target_debt') IS NOT NULL
    `).all());
    const resolvedAt = new Date().toISOString();
    for (const row of rows) {
      let metadata;
      try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { continue; }
      const entries = Array.isArray(metadata?.target_debt) ? metadata.target_debt : [];
      let changed = false;
      for (const entry of entries) {
        if (!entry || entry.resolved_by) continue;
        const pass = passedAt.get(checkKey(entry.command, entry.cwd_relative, entry.repository, entry.main_check));
        if (!pass || entry.commit === pass.commit) continue;
        if (pass.targetBranch && entry.target_branch && entry.target_branch !== pass.targetBranch) continue;
        if (!contains(entry, pass.commit)) continue;
        const commit = pass.commit;
        entry.resolved_by = { work_item_id: workItemId, commit, resolved_at: resolvedAt };
        changed = true;
        resolved.push({ work_item_id: Number(row.id), command: entry.command,
          ...(entry.repository ? { repository: entry.repository } : {}), ...(entry.main_check ? { main_check: true } : {}),
          commit: entry.commit, passed_at: commit });
      }
      if (changed) updateWorkItemMetadata(row.id, { ...metadata, target_debt: entries });
    }
  })();
  return resolved;
}
