import { getDb } from "../../../shared/storage/functions/index.js";
import { inFlightMerges } from "../classes/InFlightMerges.js";
import { now, runImmediateTransaction } from "./common.js";

function isLockContentionError(err) {
  const code = err?.code;

  if (code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE") return true;
  return code === "SQLITE_CONSTRAINT"
    && /(?:UNIQUE|PRIMARY KEY) constraint failed: scheduler_locks\.lock_name/i.test(err?.message || "");
}

export function acquireSchedulerLock(lockName, ownerId, durationSec = 60) {
  const db = getDb();
  const expiresAt = new Date(Date.now() + durationSec * 1000).toISOString();

  try {
    runImmediateTransaction(db, () => {
      // Clean up only the lock kind we are trying to acquire.
      db.prepare(`DELETE FROM scheduler_locks WHERE lock_name = ? AND expires_at < ?`).run(lockName, now());
      db.prepare(`
        INSERT INTO scheduler_locks (lock_name, owner_id, expires_at)
        VALUES (?, ?, ?)
      `).run(lockName, ownerId, expiresAt);
    });
    return true;
  } catch (err) {
    if (isLockContentionError(err)) return false;
    throw err;
  }
}

// The scheduler renews this lock on the MAIN thread every LOCK_RENEW_SEC. With
// synchronous better-sqlite3 under the orchestrator DB's default 10s
// busy_timeout, a contended renewal UPDATE would freeze the event loop — and the
// renewal timer that lives on it — for the full 10s, then throw SQLITE_BUSY
// (measured ~11s). Cap the renewal's busy budget so a contended renew fails fast
// and retries next interval instead of stalling the loop; the LOCK_RENEW_SEC*2
// TTL leaves slack for a single missed renewal.
const SCHEDULER_LOCK_RENEW_BUSY_MS = 2000;

export function renewSchedulerLock(lockName, ownerId, durationSec = 60) {
  const db = getDb();
  const expiresAt = new Date(Date.now() + durationSec * 1000).toISOString();
  // Update acquired_at on each renewal so it acts as a heartbeat timestamp.
  // Stale-lock detection checks acquired_at age to determine if the holder is alive.
  const prevBusyMs = Number(db.pragma("busy_timeout", { simple: true }) ?? 10000);
  try {
    db.pragma(`busy_timeout = ${SCHEDULER_LOCK_RENEW_BUSY_MS}`);
    const result = db.prepare(`
      UPDATE scheduler_locks
      SET expires_at = ?, acquired_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE lock_name = ? AND owner_id = ?
    `).run(expiresAt, lockName, ownerId);
    return result.changes > 0;
  } finally {
    // Restore the connection's default budget for every other (non-renewal) write.
    db.pragma(`busy_timeout = ${prevBusyMs}`);
  }
}

export function releaseSchedulerLock(lockName, ownerId) {
  const db = getDb();
  db.prepare(`DELETE FROM scheduler_locks WHERE lock_name = ? AND owner_id = ?`).run(lockName, ownerId);
}

export function getSchedulerLockInfo(lockName) {
  const db = getDb();
  return db.prepare(`SELECT * FROM scheduler_locks WHERE lock_name = ?`).get(lockName) || null;
}

export const LIVE_SCHEDULER_LOCK_GRACE_MS = 60_000;

export function getLiveSchedulerBlockMessage(lockName = "main", { graceMs = LIVE_SCHEDULER_LOCK_GRACE_MS } = {}) {
  let lock = null;
  try {
    lock = getSchedulerLockInfo(lockName);
  } catch {
    return null;
  }
  if (!lock) return null;
  const heartbeatMs = Date.parse(lock.acquired_at || lock.updated_at || lock.expires_at || "");
  const expiresMs = Date.parse(lock.expires_at || "");
  const nowMs = Date.now();
  const heartbeatFresh = Number.isFinite(heartbeatMs) && nowMs - heartbeatMs < graceMs;
  const notExpired = Number.isFinite(expiresMs) && expiresMs > nowMs;
  if (!heartbeatFresh && !notExpired) return null;
  return `scheduler lock is live (owner=${lock.owner_id || "unknown"}). Stop the scheduler or wait for the lock to expire before running this command.`;
}

// Refuse to steal a lock whose heartbeat has advanced within this many seconds.
// Renewed every loop tick by the holder; a fresh acquired_at means the live
// holder is still ticking, so a steal would race a healthy scheduler.
//
// This MUST exceed the renewal cadence (LOCK_RENEW_SEC = 30s) with margin: at
// exactly 30s a holder whose renewal tick is even milliseconds late — e.g. its
// main thread blocked on a large synchronous better-sqlite3 op, an event the
// lease renewal telemetry explicitly anticipates — becomes stealable, and then
// keeps dispatching from its run loop until its next failed renewal (~30s
// later), a dual-scheduling window. 45s tolerates one fully-missed renewal
// cycle while still beating the lock's 60s (LOCK_RENEW_SEC*2) natural DB expiry,
// so a genuinely dead holder is still force-recovered faster than expiry.
export const FORCE_ACQUIRE_LIVENESS_SEC = 45;

export function forceAcquireSchedulerLock(lockName, ownerId, durationSec = 60) {
  const db = getDb();
  const expiresAt = new Date(Date.now() + durationSec * 1000).toISOString();
  const heartbeatCutoff = new Date(Date.now() - FORCE_ACQUIRE_LIVENESS_SEC * 1000).toISOString();
  const result = db.prepare(`
    INSERT INTO scheduler_locks (lock_name, owner_id, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(lock_name) DO UPDATE SET
      owner_id = excluded.owner_id,
      expires_at = excluded.expires_at,
      acquired_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE scheduler_locks.owner_id = excluded.owner_id
       OR strftime('%s', scheduler_locks.acquired_at) IS NULL
       OR scheduler_locks.acquired_at <= ?
  `).run(lockName, ownerId, expiresAt, heartbeatCutoff);
  return result.changes > 0;
}

export function acquireMergeLock(ownerId, durationSec = 120) {
  if (acquireSchedulerLock("merge", ownerId, durationSec)) return true;

  // A merge process can die after acquiring its long-lived lease. Do not make
  // every approval wait for the full lease when the recorded PID is positively
  // gone, but never steal an unrecognized or merely inaccessible owner.
  const held = getSchedulerLockInfo("merge");
  const pidMatch = /^merge-(\d+)(?:$|[-:])/.exec(String(held?.owner_id || ""));
  const heldPid = Number(pidMatch?.[1]);
  if (!Number.isSafeInteger(heldPid) || heldPid <= 0 || heldPid === process.pid) return false;

  try {
    process.kill(heldPid, 0);
    return false;
  } catch (err) {
    if (err?.code !== "ESRCH") return false;
  }

  // Match the complete observed lease so a PID-reuse or expiry/reacquire race
  // cannot delete a newer lock that happens to have the same owner string.
  const db = getDb();
  db.prepare(`
    DELETE FROM scheduler_locks
    WHERE lock_name = 'merge'
      AND owner_id = ?
      AND acquired_at IS ?
      AND expires_at IS ?
  `).run(held.owner_id, held.acquired_at, held.expires_at);
  return acquireSchedulerLock("merge", ownerId, durationSec);
}

export function releaseMergeLock(ownerId) {
  releaseSchedulerLock("merge", ownerId);
}

// A single synchronous Git/test command may block Node's event loop for up to
// ten minutes, preventing the asynchronous renewal timer below from firing.
// Keep the default lease comfortably beyond that blocking ceiling. Dead local
// owners are reclaimed immediately by acquireMergeLock's PID liveness check,
// so the larger crash lease does not make normal local recovery wait an hour.
export const MERGE_LOCK_LEASE_SEC = 60 * 60;
const MERGE_LOCK_OWNER = `merge-${process.pid}`;

function mergeLockStillOwned(ownerId) {
  try {
    const held = getSchedulerLockInfo("merge");
    const expiresAtMs = Date.parse(held?.expires_at || "");
    return held?.owner_id === ownerId
      && Number.isFinite(expiresAtMs)
      && expiresAtMs > Date.now();
  } catch {
    // A successful merge/push must be able to prove it still owns the
    // serialization boundary. Treat an unverifiable row as ownership loss.
    return false;
  }
}

function mergeLockLostError(ownerId) {
  const error = new Error(`Merge lock ownership was lost while ${ownerId} was still running`);
  error.code = "POSSE_MERGE_LOCK_LOST";
  return error;
}

export function withMergeLockSync(fn, {
  ownerId = MERGE_LOCK_OWNER,
  durationSec = MERGE_LOCK_LEASE_SEC,
} = {}) {
  if (!acquireMergeLock(ownerId, durationSec)) return { acquired: false, result: undefined };
  try {
    const result = fn();
    if (!mergeLockStillOwned(ownerId)) throw mergeLockLostError(ownerId);
    return { acquired: true, result };
  } finally {
    releaseMergeLock(ownerId);
  }
}

export async function withMergeLock(fn, {
  ownerId = MERGE_LOCK_OWNER,
  durationSec = MERGE_LOCK_LEASE_SEC,
  workItemId = null,
} = {}) {
  if (!acquireMergeLock(ownerId, durationSec)) return { acquired: false, result: undefined };
  // The run's shutdown drain waits for this merge (RunShutdownController).
  const hold = inFlightMerges.begin({ ownerId, workItemId });
  let lockLost = false;
  const renewEveryMs = Math.max(25, Math.floor(durationSec * 1000 / 3));
  const renewInterval = setInterval(() => {
    try {
      if (!renewSchedulerLock("merge", ownerId, durationSec)) lockLost = true;
    } catch {
      // A transient SQLite contention error should not abort a merge that is
      // already in progress. The next renewal tick gets another chance.
    }
  }, renewEveryMs);
  renewInterval.unref?.();
  try {
    const result = await fn();
    // Do not rely solely on the renewal timer: the callback may finish before
    // its next tick, or may block the event loop beyond the lease. Re-read the
    // authoritative row before reporting success.
    if (lockLost || !mergeLockStillOwned(ownerId)) throw mergeLockLostError(ownerId);
    return { acquired: true, result };
  } finally {
    clearInterval(renewInterval);
    try {
      // A forced exit abandoned this merge; its git child and commit hooks may
      // still be running. Keep the row so nothing merges under them before
      // this process is gone.
      if (!hold.abandoned) releaseMergeLock(ownerId);
    } finally {
      hold.end();
    }
  }
}
