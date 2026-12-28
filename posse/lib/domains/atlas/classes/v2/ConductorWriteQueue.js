// @ts-check
import { isDeepStrictEqual } from "node:util";
import { ParseSemaphore } from "./ParseSemaphore.js";
import { resolveWiEmbeddingsMode } from "../../functions/v2/embeddings/store-gate.js";

/**
 * Only adjacent requests still waiting for the writer can share one read.
 * An identical Git HEAD says nothing about edits made after sampling started.
 * Never cross an intervening writer or duplicate a single-use embedding flush.
 */
export class ConductorWriteQueue extends ParseSemaphore {
  /** @type {{request: any, queuedAt: number, promise: Promise<any>, progress: Set<(event: unknown) => void>} | null} */
  #queued = null;

  /** @template T @param {() => T | Promise<T>} fn */
  run(fn) {
    this.#queued = null;
    return super.run(fn);
  }

  /**
   * The daemon already structured-cloned each request. Caller cancellation
   * stops only that caller's wait, as for other conductor writes.
   * @param {any} request
   * @param {(emit: (event: unknown) => void) => Promise<any>} execute
   * @param {(event: unknown) => void} emitProgress
   */
  async runWarm(request, execute, emitProgress) {
    const job = request.job;
    if (job?.purpose !== "wi") return this.run(() => execute(emitProgress));
    const queuedAt = performance.now();
    const share = !!job.commit_sha && !!job.worktree_path && job.work_item_id != null
      && resolveWiEmbeddingsMode(request.config) !== "on";
    const previous = this.#queued;
    if (share && previous && isDeepStrictEqual(previous.request, request)) {
      previous.progress.add(emitProgress);
      const result = await previous.promise;
      return { ...result, wi_shared: true, wi_writer_wait_ms: Math.max(0,
        result.wi_writer_wait_ms - Math.round(queuedAt - previous.queuedAt)) };
    }
    const progress = new Set([emitProgress]);
    const promise = this.run(async () => {
      if (this.#queued?.progress === progress) this.#queued = null;
      const wait = Math.round(performance.now() - queuedAt);
      const result = await execute(event => {
        for (const emit of progress) {
          try { emit(event); } catch { /* progress is observational */ }
        }
      });
      return { ...result, wi_writer_wait_ms: wait };
    });
    if (share) this.#queued = { request, promise, progress, queuedAt };
    return promise;
  }
}
