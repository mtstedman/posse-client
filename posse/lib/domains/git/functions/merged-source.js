// lib/domains/git/functions/merged-source.js
//
// The source commit a merge took, recorded with the work item's branch and
// reopen generation when the squash lands (19a0a31 branch deletion review).
// Cleanup that runs later (startup collection, cleanup after any merge)
// deletes the branch only while it still holds that commit: a later commit
// keeps the branch, its checkout and the work item's branch fields.

import { getDb } from "../../../shared/storage/functions/index.js";
import { now, runImmediateTransaction } from "../../queue/functions/common.js";
import { latestWorkItemReopen } from "../../queue/functions/index.js";
import { gitExecAsync } from "./utils.js";

export const MERGED_SOURCE_KEY = "merged_source";
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/iu;

function metadataOf(workItem) {
  const raw = workItem?.metadata_json;
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(raw || "{}") || {}; } catch { return null; }
}

/**
 * Record what a landed merge took, while the work item is still that work:
 * the same branch and the same latest reopen. Joins an enclosing
 * transaction. Returns whether it was recorded.
 * @param {{ workItemId: number | null, branch: string, reopenEventId?: number | null, sourceHead: string, mergeCommit?: string | null }} input
 */
export function recordMergedSource({ workItemId, branch, reopenEventId = null, sourceHead, mergeCommit = null }) {
  if (workItemId == null || !branch || !COMMIT.test(String(sourceHead || ""))) return false;
  const db = getDb();
  const execute = () => {
    const current = db.prepare("SELECT * FROM work_items WHERE id = ?").get(workItemId);
    if (!current || current.branch_name !== branch) return false;
    if ((latestWorkItemReopen(workItemId)?.id ?? null) !== (reopenEventId ?? null)) return false;
    const metadata = metadataOf(current);
    if (!metadata) return false;
    metadata[MERGED_SOURCE_KEY] = { branch, reopen_event_id: reopenEventId ?? null, source_head: sourceHead,
      merge_commit: mergeCommit || null, recorded_at: now() };
    db.prepare("UPDATE work_items SET metadata_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(metadata), now(), workItemId);
    return true;
  };
  return db.inTransaction ? execute() : runImmediateTransaction(db, execute);
}

/**
 * What a merged work item's record says about the branch it names now
 * (19a0a31 recheck 2):
 * - `current`: a record of this branch and generation, with `work` as
 *   recordedMergedWork gives it;
 * - `stale`: a record of another branch or generation, or metadata that
 *   cannot be read: the branch is not known to be what merged;
 * - `missing`: no record, as for a merge from before records were kept.
 * @returns {{ state: "current" | "stale" | "missing", work: { branch: string, reopenEventId: number | null, sourceHead: string } | null }}
 */
export function mergedSourceState(workItem) {
  const metadata = metadataOf(workItem);
  if (!metadata) return { state: "stale", work: null };
  if (!metadata[MERGED_SOURCE_KEY]) return { state: "missing", work: null };
  const work = recordedMergedWork(workItem);
  return work ? { state: "current", work } : { state: "stale", work: null };
}

/**
 * The commit a local branch holds, read through its full ref so a tag or a
 * remote ref of the same name is never taken for it: null when the branch
 * does not exist. A Git failure throws.
 * @param {string} projectDir
 * @param {string} branch
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function localBranchCommitAsync(projectDir, branch, { signal = null } = {}) {
  const ref = `refs/heads/${branch}`;
  const listing = String(await gitExecAsync(["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ref], projectDir,
    { trim: false, ...(signal ? { signal } : {}) }));
  for (const line of listing.split("\n")) {
    const [oid, type, ...name] = line.trim().split(" ");
    if (name.join(" ") === ref && type === "commit") return oid;
  }
  return null;
}

/**
 * The work a recorded merge took, for the work item as it is now:
 * `{ branch, reopenEventId, sourceHead }` when the record names its current
 * branch and generation; null otherwise (a merge from before the record was
 * kept, or another generation's).
 * @returns {{ branch: string, reopenEventId: number | null, sourceHead: string } | null}
 */
export function recordedMergedWork(workItem) {
  if (!workItem?.branch_name) return null;
  const record = metadataOf(workItem)?.[MERGED_SOURCE_KEY];
  if (!record || record.branch !== workItem.branch_name || !COMMIT.test(String(record.source_head || ""))) return null;
  if ((latestWorkItemReopen(workItem.id)?.id ?? null) !== (record.reopen_event_id ?? null)) return null;
  return { branch: record.branch, reopenEventId: record.reopen_event_id ?? null, sourceHead: record.source_head };
}
