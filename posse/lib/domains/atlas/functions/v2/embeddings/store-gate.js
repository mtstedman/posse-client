// @ts-check
//
// Main-thread writer gate for one repository's embedding store
// (<repo>/.posse/atlas/embeddings: the usearch ANN and keys.db per model).
// posse-atlas-vector takes no file locks, and every thread (boot worker,
// conductor, main) runs its own vector sidecar, so two passes saving the same
// ANN is last-writer-wins. Every vector writer started from the main thread
// takes this gate on the store it writes:
//   - the boot pass, for its whole run (its streaming intake adds vectors
//     during parse, and its deferred tail encodes after views-ready);
//   - background atlas_warm passes, which never wait for it in the ATLAS
//     background slot: a busy store requeues the job after a short delay,
//     with no attempt penalty and no cap;
//   - agent-facing passes (live refresh, index.refresh, on-demand fill), which
//     never wait: when the store is busy they skip their vector writes and
//     record ATLAS_EMBEDDING_STORE_BUSY_REASON.
// Like every per-asset SQLite gate, this arbitrates within the main thread
// only; a separate CLI process is not covered.

import { runSqliteWrite } from "../../../../../shared/concurrency/functions/sqlite-gate.js";
import { ATLAS_MAIN_GENERATION_PURPOSES } from "../../../../../catalog/atlas.js";
import { embeddingsRoot } from "../runtime-paths.js";
import { recordEmbeddingForensics } from "./forensics.js";

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function embeddingStoreGatePath(repoRoot) {
  return embeddingsRoot(repoRoot);
}

/**
 * WI warm embedding mode ("on" | "on_demand" | "off"); on_demand by default.
 *
 * @param {Record<string, any> | null | undefined} config
 * @returns {"on" | "on_demand" | "off"}
 */
export function resolveWiEmbeddingsMode(config) {
  const raw = String(
    config?.wiEmbeddings
      || config?.atlasWiEmbeddings
      || config?.atlas_wi_embeddings
      || "on_demand",
  ).trim().toLowerCase();
  return raw === "off" || raw === "on" || raw === "on_demand" ? raw : "on_demand";
}

/**
 * Whether a warm of this purpose may write the repository's embedding store.
 *
 * @param {string} purpose
 * @param {Record<string, any> | null | undefined} config
 */
export function warmPurposeWritesEmbeddings(purpose, config) {
  if (/** @type {readonly string[]} */ (ATLAS_MAIN_GENERATION_PURPOSES).includes(purpose)) return true;
  if (purpose === "embeddings") return true;
  return purpose === "wi" && resolveWiEmbeddingsMode(config) === "on";
}

/**
 * Boot pass: wait for the store without a bound. Only `signal` ends
 * the wait.
 *
 * @template T
 * @param {string} storePath
 * @param {(info: { waitMs?: number }) => T | Promise<T>} fn
 * @param {{ label?: string, signal?: AbortSignal | null }} [options]
 * @returns {Promise<T>}
 */
export function runEmbeddingStoreWrite(storePath, fn, { label = "atlas.embedding_store.write", signal = null } = {}) {
  return runSqliteWrite(storePath, fn, { label, waitMs: null, signal });
}

/**
 * Agent-facing writer: never wait. Runs `fn({ storeHeld: true })` under the
 * gate when the store is free now; otherwise runs `fn({ storeHeld: false })`
 * without it, and the caller must skip its vector writes.
 *
 * @template T
 * @param {string} storePath
 * @param {(context: { storeHeld: boolean }) => T | Promise<T>} fn
 * @param {{ label?: string }} [options]
 * @returns {Promise<T>}
 */
export async function runIfEmbeddingStoreFree(storePath, fn, { label = "atlas.embedding_store.try_write" } = {}) {
  let entered = false;
  try {
    return await runSqliteWrite(storePath, () => {
      entered = true;
      return fn({ storeHeld: true });
    }, { label, waitMs: 0 });
  } catch (err) {
    if (entered || /** @type {any} */ (err)?.code !== "ASYNC_GATE_TIMEOUT") throw err;
  }
  recordEmbeddingForensics("store_gate.busy_skip", { store: storePath, label });
  return fn({ storeHeld: false });
}
