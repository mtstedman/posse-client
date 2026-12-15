// Merges running under withMergeLock in this process. A merge can sit for
// minutes in a synchronous `git commit` behind the repository's commit hooks;
// a process that exits under it leaves git running with nothing left to record
// the outcome. The run's shutdown waits for these merges instead of forcing
// the exit, and a forced exit marks them abandoned so the merge lock row
// outlives the process (acquireMergeLock's owner-pid check reclaims it).
export class InFlightMerges {
  constructor({ nowMs = () => Date.now() } = {}) {
    this.nowMs = nowMs;
    this.entries = new Map();
    this.nextId = 1;
    this.idleWaiters = [];
  }

  get size() {
    return this.entries.size;
  }

  /**
   * @param {{ ownerId?: string | null, workItemId?: number | null }} [merge]
   * @returns {{ readonly abandoned: boolean, end: () => void }}
   */
  begin({ ownerId = null, workItemId = null } = {}) {
    const id = this.nextId++;
    const wiId = Number(workItemId);
    const entry = {
      id,
      ownerId,
      workItemId: Number.isSafeInteger(wiId) && wiId > 0 ? wiId : null,
      startedAtMs: this.nowMs(),
      abandoned: false,
    };
    this.entries.set(id, entry);
    return {
      get abandoned() { return entry.abandoned; },
      end: () => {
        if (!this.entries.delete(id) || this.entries.size > 0) return;
        const waiters = this.idleWaiters.splice(0);
        for (const resolve of waiters) resolve();
      },
    };
  }

  list() {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  whenIdle() {
    if (this.entries.size === 0) return Promise.resolve();
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  // A forced exit abandons every merge now in flight: its git child and hooks
  // may outlive this process, so withMergeLock must not release the lock row
  // when the interrupted merge unwinds. Returns the abandoned merges.
  abandonForExit() {
    for (const entry of this.entries.values()) entry.abandoned = true;
    return this.list();
  }
}

export const inFlightMerges = new InFlightMerges();
