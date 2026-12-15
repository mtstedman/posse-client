import { getDb } from "../../../shared/storage/functions/index.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { workItemBranchGeneration, reviewedTransfers } from "../../queue/functions/reviewed-handoff-records.js";
import { REVIEWED_COMPLETION_KEY, REVIEWED_SOURCE_MERGE_KEY, REVIEWED_HANDOFF_REF_PREFIX, REVIEWED_SOURCE_TRAILER } from "../../../catalog/reviewed-handoffs.js";
import { runImmediateTransaction, now } from "../../queue/functions/common.js";
import { gitExecAsync } from "./utils.js";
import { parseReviewedTreeObject, sameReviewedObject } from "./reviewed-file-objects.js";

// Squash merges remove the ancestry relationship to the canonical commit.
// Capture which pinned receipts the accepted source revision contains while
// the merge owner still has that revision, before deleting its branch.
export function recordReviewedSourceMerge({ workItemId, sourceHead, mergeHash, cwd, git }) {
  prepareReviewedSourceMerge({ workItemId, sourceHead, mergeHash, cwd, git })?.write();
}

/**
 * The Git half of recordReviewedSourceMerge: every object lookup runs here,
 * outside any transaction. Returns null when there is nothing to record, else
 * `{ write() }`, which stores the proof on the work item's current metadata
 * (joining an enclosing transaction) unless its branch generation changed.
 */
export function prepareReviewedSourceMerge({ workItemId, sourceHead, mergeHash, cwd, git }) {
  if (!workItemId || !mergeHash) return null;
  const db = getDb();
  const source = db.prepare("SELECT * FROM work_items WHERE id = ?").get(workItemId);
  if (!source) return null;
  const generation = workItemBranchGeneration(source);
  if (!sourceHead) {
    const message = String(git(["show", "-s", "--format=%B", mergeHash], cwd));
    const prefix = `${REVIEWED_SOURCE_TRAILER}: ${workItemId} ${generation} `;
    sourceHead = message.split("\n").find((line) => line.startsWith(prefix))?.slice(prefix.length);
  }
  if (!/^[a-f0-9]{40,64}$/.test(sourceHead || "")) return null;
  const receipts = new Map();
  // Every receipt and transfer names its source by `source_work_item_id`; a
  // payload without that key has none, so only those payloads are read.
  for (const job of db.prepare("SELECT payload_json FROM jobs WHERE instr(payload_json, 'source_work_item_id') > 0").all()) {
    const receipt = parseJobPayload(job)[REVIEWED_COMPLETION_KEY];
    for (const entry of [receipt, ...reviewedTransfers(job), ...reviewedTransfers(job, { applied: true })]) {
      if (entry?.source_work_item_id === workItemId && entry.source_generation === generation) receipts.set(entry.transfer_id || entry.receipt_id, entry);
    }
  }
  if (!receipts.size) return null;
  const accepted = [];
  const acceptedTransfers = [];
  const accept = (receipt) => (receipt.transfer_id ? acceptedTransfers : accepted).push(receipt.transfer_id || receipt.receipt_id);
  // Receipts share commits and inputs: each Git lookup against sourceHead
  // runs once.
  const memo = (lookup) => {
    const cache = new Map();
    return (key) => {
      if (!cache.has(key)) cache.set(key, lookup(key));
      return cache.get(key);
    };
  };
  const isAncestor = memo((commit) => {
    try { git(["merge-base", "--is-ancestor", commit, sourceHead], cwd); return true; } catch { return false; }
  });
  const UNREADABLE = Symbol("unreadable");
  const sourceCommitExists = memo(() => {
    try { git(["cat-file", "-e", `${sourceHead}^{commit}`], cwd); return true; } catch { return false; }
  });
  const sourceObject = memo((repoPath) => {
    try {
      return parseReviewedTreeObject(String(git([
        "ls-tree", "--full-name", "-z", sourceHead, "--", `:(top,literal)${repoPath}`,
      ], cwd, { trim: false })), repoPath);
    } catch { return UNREADABLE; }
  });
  // A receipt taken before the source was sent back with its branch kept
  // stays an ancestor of the reworked head. Only the exact bytes the source
  // finally merged vouch for it, including for the source's own copy of it.
  const sentBack = new Set([...receipts.values()].filter((entry) => entry.source_sent_back_at).map((entry) => entry.receipt_id));
  for (const receipt of receipts.values()) {
    if (!sentBack.has(receipt.receipt_id) && isAncestor(receipt.source_commit)) {
      accept(receipt);
      continue;
    }
    // Closeout may replay the source onto the target and drop its own
    // settled imports. Exact scoped objects and bound inputs still prove
    // that this reviewed change survived that rewrite.
    // Incomplete proof retains the generation-specific blocker.
    try {
      if (!sourceCommitExists(sourceHead)) continue;
      const preserved = [...receipt.files, ...receipt.read_inputs].every((file) => {
        const object = sourceObject(file.repo_path);
        return object !== UNREADABLE && sameReviewedObject(file.object, object);
      });
      if (preserved) accept(receipt);
    } catch { /* a malformed receipt proves nothing */ }
  }
  const execute = () => {
    const current = db.prepare("SELECT * FROM work_items WHERE id = ?").get(workItemId);
    if (workItemBranchGeneration(current) !== generation) return;
    const metadata = JSON.parse(current.metadata_json || "{}");
    metadata[REVIEWED_SOURCE_MERGE_KEY] = { source_generation: generation, source_commit: sourceHead,
      merge_commit: mergeHash, accepted_receipt_ids: accepted, accepted_transfer_ids: acceptedTransfers, accepted_at: now() };
    db.prepare("UPDATE work_items SET metadata_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(metadata), now(), workItemId);
  };
  return { write: () => (db.inTransaction ? execute() : runImmediateTransaction(db, execute)) };
}

export function reviewedSourceMergeTrailer(workItemId, sourceHead) {
  if (!workItemId || !/^[a-f0-9]{40,64}$/.test(sourceHead || "")) return null;
  const db = getDb();
  // Completion refs and transfer snapshots remain available through source
  // closeout. Keep the accepted revision in Git as well as SQLite so a crash
  // immediately after the squash commit does not strand descendants.
  const source = db.prepare("SELECT * FROM work_items WHERE id = ?").get(workItemId);
  if (!source) return null;
  return `${REVIEWED_SOURCE_TRAILER}: ${workItemId} ${workItemBranchGeneration(source)} ${sourceHead}`;
}

export async function retireSettledReviewedRefs(cwd, { signal = null } = {}) {
  const db = getDb();
  const workItems = new Map(db.prepare("SELECT * FROM work_items").all().map((wi) => [wi.id, wi]));
  const known = new Map();
  const live = new Set();
  for (const job of db.prepare("SELECT * FROM jobs").all()) {
    const wi = workItems.get(job.work_item_id);
    const own = parseJobPayload(job)[REVIEWED_COMPLETION_KEY];
    if (own) {
      known.set(own.receipt_id, own.source_commit);
      if (wi?.merge_state !== "merged" && workItemBranchGeneration(wi) === own.source_generation) live.add(own.receipt_id);
    }
    for (const transfer of [...reviewedTransfers(job), ...reviewedTransfers(job, { applied: true })]) {
      known.set(transfer.receipt_id, transfer.source_commit);
      if (wi?.merge_state !== "merged" && workItemBranchGeneration(wi) === transfer.receiver_generation) live.add(transfer.receipt_id);
    }
  }
  const existing = new Set(String(await gitExecAsync(["for-each-ref", "--format=%(refname)", REVIEWED_HANDOFF_REF_PREFIX], cwd, { signal })).split("\n"));
  let retired = 0;
  for (const [id, commit] of known) {
    if (live.has(id) || !/^[a-f0-9]{64}$/.test(id) || !existing.has(`${REVIEWED_HANDOFF_REF_PREFIX}${id}`)) continue;
    // Compare-and-delete cannot remove an independently replaced ref.
    await gitExecAsync(["update-ref", "-d", `${REVIEWED_HANDOFF_REF_PREFIX}${id}`, commit], cwd, { signal });
    retired++;
  }
  return retired;
}
