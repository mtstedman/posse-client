// @ts-check
// A WI needs both an exact committed ledger position and the final live
// checkout at its head. Only the latter should be materialized for agents.
import { recordStaleEmbeddingHash } from "./embeddings/stale-tracking.js";

/** @typedef {import("../../classes/v2/Ledger.js").Ledger} Ledger */
/** @typedef {Map<string, string>} Snapshot */

/** @param {Snapshot} before @param {Snapshot} after */
function differences(before, after) {
  const changed = new Set();
  for (const [key, hash] of before) if (after.get(key) !== hash) changed.add(key);
  for (const key of after.keys()) if (!before.has(key)) changed.add(key);
  return changed;
}

/**
 * Walk back the recent overlay only. The reverse walk locates a candidate,
 * never establishes proof. Verify the entire historical snapshot independently.
 * Missing history simply costs a new checkpoint.
 * @param {Ledger} ledger @param {string} branch @param {number} head
 * @param {Snapshot} current @param {Snapshot} committed
 */
function committedCursor(ledger, branch, head, current, committed) {
  const different = differences(current, committed);
  if (!different.size) return head;
  const limit = 128;
  if (different.size > limit || !head) return null;
  const start = Math.max(0, head - limit);
  const tail = ledger.tail(branch, start, { upToSeq: head, limit });
  if (tail.at(-1)?.seq !== head) return null;
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i];
    const key = entry.repo_rel_path;
    if ((committed.get(key) ?? null) === entry.before_content_hash) different.delete(key);
    else different.add(key);
    if (!different.size) {
      const seq = tail[i - 1]?.seq ?? start;
      if (differences(ledger.pathSnapshotAt(branch, seq), committed).size === 0) return seq;
      return null;
    }
  }
  return null;
}

/**
 * Caller holds the conductor writer slot. Never trust the previous commit
 * ID alone: a staged file can be edited or reverted at the same Git HEAD.
 * @param {{ledger: Ledger, branch: string, head: number, current: Snapshot,
 *   committed: Snapshot, live: Snapshot, base: import("./contracts/jobs.js").AtlasWarmJobResult}} args
 */
export async function publishWiSnapshots({ ledger, branch, head, current, committed, live, base }) {
  let cursor = head;
  const checkHead = () => {
    if (ledger.headSeq(branch) !== cursor) throw new Error("WI ledger changed during source reconciliation");
  };
  checkHead();
  const proof = committedCursor(ledger, branch, head, current, committed);
  /** @param {Snapshot} before @param {Snapshot} after */
  async function appendDiff(before, after) {
    const changed = differences(before, after);
    for (const key of changed) {
      checkHead();
      const oldHash = before.get(key) ?? null;
      const newHash = after.get(key) ?? null;
      const entry = await ledger.append({
        branch, repo_rel_path: key,
        op: !oldHash ? "add" : !newHash ? "remove" : "modify",
        before_content_hash: oldHash, after_content_hash: newHash,
      });
      cursor = entry.seq;
      base.ledger_entries_appended++;
    }
    // A different client could have written between a head check and the
    // native append. Never certify a mixed checkpoint, even if our append
    // was the final one and the head now equals its returned sequence.
    if (changed.size && differences(ledger.pathSnapshotAt(branch, cursor), after).size) {
      throw new Error("WI ledger diverged while recording source snapshot");
    }
  }
  if (proof == null) await appendDiff(current, committed);
  base.wi_source_seq = proof ?? cursor;
  await appendDiff(proof == null ? committed : current, live);
  checkHead();
  for (const key of differences(current, live)) recordStaleEmbeddingHash(base, current.get(key));
}
