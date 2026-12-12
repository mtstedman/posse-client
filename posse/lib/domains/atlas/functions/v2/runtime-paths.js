// @ts-check
//
// ATLAS v2 runtime path helpers. Single source of truth for where the
// ledger DB, view files, and worktree-mounted views live. Consumers in
// other modules should call these helpers rather than hardcoding paths.
//
// Layout (under a given repo root):
//
//   <repoRoot>/.posse/db/atlas/
//     ledger.db                                  -- single source of truth
//     usage.db                                   -- best-effort Atlas usage telemetry
//     memory.db                                  -- durable ATLAS memories
//     slices.db                                  -- rebuildable slice handles
//     views/
//       main.view.db                             -- always-warm main view
//       warmed/
//         wi-{id}.view.db                        -- pre-warmed for upcoming dev jobs
//
//   <worktreePath>/.posse/atlas/
//     view.db                                    -- the view the worker mounts

import fs from "node:fs";
import path from "path";
import crypto from "node:crypto";

const ATLAS_DIR = ".posse/atlas";

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function atlasDir(repoRoot) {
  return path.join(repoRoot, ATLAS_DIR);
}

// Main-checkout SQLite stores share a database parent. Leave existing
// installations together in their original directory, including WAL files.
// Never move an open database or split a ledger from its durable memories.
export function atlasDatabaseDir(repoRoot) {
  const current = path.join(repoRoot, ".posse", "db", "atlas");
  const legacy = atlasDir(repoRoot);
  const hasStore = dir => ["ledger.db", "memory.db", "usage.db", "slices.db", "views"]
    .some(name => fs.existsSync(path.join(dir, name)));
  return hasStore(legacy) && !hasStore(current) ? legacy : current;
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function ledgerDbPath(repoRoot) {
  return path.join(atlasDatabaseDir(repoRoot), "ledger.db");
}

/**
 * Resolve the dedicated usage store beside the ledger that identifies its
 * repository. Both telemetry writers and readers must use this helper so a
 * custom ledger path cannot split accounting across derived locations.
 *
 * @param {string | null | undefined} ledgerPath
 * @returns {string}
 */
export function usageDbPathFor(ledgerPath) {
  const value = String(ledgerPath || "").trim();
  return value ? path.join(path.dirname(path.resolve(value)), "usage.db") : "";
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function memoryDbPath(repoRoot) {
  return path.join(atlasDatabaseDir(repoRoot), "memory.db");
}

/**
 * @param {string} ledgerPath
 * @returns {string}
 */
export function memoryDbPathForLedgerDb(ledgerPath) {
  return ledgerPath ? path.join(path.dirname(ledgerPath), "memory.db") : "";
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function slicesDbPath(repoRoot) {
  return path.join(atlasDatabaseDir(repoRoot), "slices.db");
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function viewsDir(repoRoot) {
  return path.join(atlasDatabaseDir(repoRoot), "views");
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function mainViewPath(repoRoot) {
  return path.join(viewsDir(repoRoot), "main.view.db");
}

/** Pairing side trunks must never overwrite the durable repository-main view. */
export function branchViewPath(repoRoot, branch) {
  const name = String(branch || "").trim();
  if (!/^posse\/pair-/u.test(name)) return mainViewPath(repoRoot);
  const suffix = crypto.createHash("sha256").update(name).digest("hex").slice(0, 16);
  return path.join(viewsDir(repoRoot), `session-${suffix}.view.db`);
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function warmedViewsDir(repoRoot) {
  return path.join(viewsDir(repoRoot), "warmed");
}

/**
 * @param {string} repoRoot
 * @param {number | string} workItemId
 * @returns {string}
 */
export function warmedViewPath(repoRoot, workItemId) {
  return path.join(warmedViewsDir(repoRoot), `wi-${workItemId}.view.db`);
}

/**
 * @param {string} worktreePath
 * @returns {string}
 */
export function worktreeViewPath(worktreePath) {
  return path.join(worktreePath, ATLAS_DIR, "view.db");
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function embeddingsRoot(repoRoot) {
  return path.join(atlasDir(repoRoot), "embeddings");
}

/**
 * Convention for the ledger branch name that posse's WI branches map to.
 * Mirrors the posse branch name `posse/wi-{id}-{slug}` but the ledger
 * doesn't care about slugs — only WI identity. Workstream E uses this
 * helper at fork time so the ledger branch and the git branch can be
 * cross-referenced.
 *
 * @param {number | string} workItemId
 * @returns {string}
 */
export function ledgerBranchForWi(workItemId) {
  return `wi-${workItemId}`;
}
