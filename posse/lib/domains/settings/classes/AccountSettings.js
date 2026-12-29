import { migrateLegacyGatePolicies, releaseStaleGroupedGatePolicies } from "../../../shared/storage/functions/legacy-gate-identities.js";
import { isMainThread } from "node:worker_threads";
import { settingsChangeNotifier } from "./SettingsChangeNotifier.js";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { SETTINGS_CATALOG, getCatalogEntry, validateCatalogSettingValue } from "../functions/catalog.js";
import { PLAN_APPROVAL_MODES, RETIRED_SETTING_KEYS, SETTING_KEYS } from "../../../catalog/settings.js";
import { PLANNER_DISPATCH_MODES } from "../../../catalog/planner-dispatch.js";

const ACCOUNT_DB_BUSY_TIMEOUT_MS = 2000;

const REPO_SCOPED_SETTING_KEYS = new Set(
  SETTINGS_CATALOG.filter((entry) => entry.scope === "repo").map((entry) => entry.key),
);
const ACCOUNT_SCOPED_SETTINGS_CATALOG = SETTINGS_CATALOG.filter((entry) => !REPO_SCOPED_SETTING_KEYS.has(entry.key));

function normalizeDbPath(dbPath) {
  if (dbPath == null || String(dbPath).trim() === "") return null;
  return path.resolve(String(dbPath));
}

function normalizeRepoPath(repoPath) {
  if (repoPath == null || String(repoPath).trim() === "") return null;
  const resolved = path.resolve(String(repoPath)).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Tests must never touch the operator's real ~/.posse/account.db. Before this
// guard, any test that called setSetting() without an explicit
// POSSE_ACCOUNT_DB_PATH wrote the LIVE global settings — e.g. the scip CLI
// suite flipped atlas_scip_mode off and reset atlas_scip_restage_policy on
// every run. Under node --test (NODE_TEST_CONTEXT), an unset account DB path
// now resolves to a per-process temp DB instead, pinned into the env so
// subprocesses the test spawns share the same isolated DB. Tests that point
// POSSE_ACCOUNT_DB_PATH somewhere explicit keep full control.
let _testRedirectPath = null;
function resolveTestRedirectPath() {
  if (_testRedirectPath) return _testRedirectPath;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "posse-test-account-"));
  _testRedirectPath = path.join(dir, "account.db");
  process.env.POSSE_ACCOUNT_DB_PATH = _testRedirectPath;
  return _testRedirectPath;
}

// A process is "under test" when it is the test runner itself
// (NODE_TEST_CONTEXT, set by `node --test`) OR any descendant of `npm test`
// (POSSE_TEST_RUN, set by scripts/run-tests.mjs and inherited by every spawned
// child/grandchild). Either way it must never touch the operator's real
// ~/.posse/account.db — child processes that lack NODE_TEST_CONTEXT used to
// fall through to it and clobber live settings.
function isUnderTest() {
  return Boolean(process.env.NODE_TEST_CONTEXT || process.env.POSSE_TEST_RUN);
}

function realDefaultAccountDbPath() {
  return path.join(os.homedir(), ".posse", "account.db");
}

function resolveDefaultPath() {
  const envPath = normalizeDbPath(process.env.POSSE_ACCOUNT_DB_PATH);
  if (envPath) return envPath;
  if (isUnderTest()) return resolveTestRedirectPath();
  return realDefaultAccountDbPath();
}

// Eager isolation: pin the per-process redirect into the env at module load (in
// any test process) so that a child process spawned BEFORE the first in-process
// settings access still inherits a sandboxed account DB instead of resolving
// the real ~/.posse/account.db.
if (isUnderTest() && !normalizeDbPath(process.env.POSSE_ACCOUNT_DB_PATH)) {
  resolveTestRedirectPath();
}

function notifySettingsChanged() {
  settingsChangeNotifier.notify();
}

export class AccountSettings {
  constructor({ dbPath = null } = {}) {
    this._db = null;
    this._openPath = null;
    this._dbPathOverride = normalizeDbPath(dbPath);
    this._cache = new Map();
    this._dataVersion = null;
  }

  static forTests({ dbPath } = {}) {
    return new AccountSettings({ dbPath });
  }

  resolvePath() {
    return this._dbPathOverride || resolveDefaultPath();
  }

  open() {
    const targetPath = this.resolvePath();
    // Tripwire: never let a test (or a child/grandchild it spawned) open the
    // operator's real account DB. The redirect in resolveDefaultPath makes this
    // unreachable unless a test explicitly pointed POSSE_ACCOUNT_DB_PATH at the
    // real path — in which case fail loudly instead of corrupting live settings.
    if (isUnderTest() && normalizeDbPath(targetPath) === normalizeDbPath(realDefaultAccountDbPath())) {
      throw new Error(
        `Refusing to open the real account DB during tests: ${targetPath}. ` +
        "Sandbox it via POSSE_ACCOUNT_DB_PATH or setAccountSettingsPathForTests().",
      );
    }
    if (this._db && this._openPath === targetPath) return this._db;

    if (this._db) {
      try { this._db.close(); } catch { /* ignore */ }
      this._db = null;
      this._openPath = null;
    }

    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* Windows/best-effort */ }
    this._db = new Database(targetPath);
    try { fs.chmodSync(targetPath, 0o600); } catch { /* Windows/best-effort */ }
    this._db.pragma("journal_mode = WAL");
    this._db.pragma("synchronous = NORMAL");
    this._db.pragma(`busy_timeout = ${ACCOUNT_DB_BUSY_TIMEOUT_MS}`);
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS account_settings (
        setting_key TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS repo_settings (
        repo_path TEXT NOT NULL,
        setting_key TEXT NOT NULL,
        setting_value TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (repo_path, setting_key)
      );

      CREATE INDEX IF NOT EXISTS idx_repo_settings_key ON repo_settings(setting_key);
    `);
    try {
      migrateLegacyGatePolicies(this._db);
      releaseStaleGroupedGatePolicies(this._db);
      this._seedDefaults();
      this._openPath = targetPath;
      this.invalidate();
      this._dataVersion = this._readDataVersion(this._db);
      return this._db;
    } catch (error) {
      try { this._db.close(); } catch { /* preserve the migration error */ }
      this._db = null;
      this._openPath = null;
      this._dataVersion = null;
      this.invalidate();
      throw error;
    }
  }

  close() {
    if (!this._db) return;
    try { this._db.close(); } catch { /* ignore */ }
    this._db = null;
    this._openPath = null;
    this._dataVersion = null;
    this.invalidate();
  }

  invalidate() {
    this._cache.clear();
  }

  _readDataVersion(db = this._db) {
    if (!db) return null;
    try {
      const value = db.pragma("data_version", { simple: true });
      const version = Number(value);
      return Number.isFinite(version) ? version : null;
    } catch {
      return null;
    }
  }

  _openForReadOrWrite() {
    const db = this.open();
    const version = this._readDataVersion(db);
    if (version != null && this._dataVersion != null && version !== this._dataVersion) {
      this.invalidate();
    }
    if (version != null) this._dataVersion = version;
    return db;
  }

  _publishWrite(db, cacheChanges = new Map()) {
    // SQLite's data_version does not advance for this connection's writes.
    // An enclosing transaction may still roll back, so never publish its
    // uncommitted values into the cache.
    if (db.inTransaction) this.invalidate();
    else for (const [key, value] of cacheChanges) this._cache.set(key, value);
    this._dataVersion = this._readDataVersion(db);
    notifySettingsChanged();
  }

  getPathForDisplay() {
    return this.resolvePath();
  }

  getDbPathOverrideForTests() {
    return this._dbPathOverride;
  }

  getDataVersion() {
    this._openForReadOrWrite();
    return this._dataVersion;
  }

  setDbPathForTests(dbPath = null) {
    this.close();
    this._dbPathOverride = normalizeDbPath(dbPath);
  }

  /**
   * Read an account_settings row regardless of the key's catalog scope.
   * Exists for one-time migrations that must see legacy account-level rows
   * after a key has been reclassified as repo-scoped (normal get() hides
   * repo-scoped keys). Bypasses the cache; do not use on hot paths.
   */
  getRawAccountValue(key) {
    const db = this._openForReadOrWrite();
    const row = db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(String(key));
    const value = row?.setting_value;
    return value == null || (value === "" && !getCatalogEntry(String(key))?.preserveEmpty) ? null : String(value);
  }

  get(key) {
    const cacheKey = String(key);
    if (REPO_SCOPED_SETTING_KEYS.has(cacheKey)) return null;
    const db = this._openForReadOrWrite();
    if (!db.inTransaction && this._cache.has(cacheKey)) return this._cache.get(cacheKey);
    const row = db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(cacheKey);
    if (!row) {
      if (!db.inTransaction) this._cache.set(cacheKey, null);
      return null;
    }
    const value = row.setting_value;
    if (value == null || (value === "" && !getCatalogEntry(String(key))?.preserveEmpty)) {
      if (!db.inTransaction) this._cache.set(cacheKey, null);
      return null;
    }
    const normalized = String(value);
    if (!db.inTransaction) this._cache.set(cacheKey, normalized);
    return normalized;
  }

  set(key, value) {
    const db = this._openForReadOrWrite();
    const normalizedKey = String(key);
    if (REPO_SCOPED_SETTING_KEYS.has(normalizedKey)) {
      db.prepare(`DELETE FROM account_settings WHERE setting_key = ?`).run(normalizedKey);
      this._publishWrite(db, new Map([[normalizedKey, null]]));
      return;
    }
    const validated = validateCatalogSettingValue(normalizedKey, value);
    if (!validated.ok) throw new Error(validated.error);
    const normalizedValue = validated.value;
    const isEmpty = value == null || (String(normalizedValue).trim() === "" && !getCatalogEntry(normalizedKey)?.preserveEmpty);
    let cacheValue = null;

    if (isEmpty) {
      const catalog = getCatalogEntry(normalizedKey);
      if (catalog) {
        const catalogValue = catalog.default == null ? "" : String(catalog.default);
        db.prepare(
          `INSERT INTO account_settings (setting_key, setting_value, updated_at)
           VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           ON CONFLICT(setting_key) DO UPDATE
             SET setting_value = excluded.setting_value,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        ).run(normalizedKey, catalogValue);
        cacheValue = catalogValue === "" ? null : catalogValue;
      } else {
        db.prepare(`DELETE FROM account_settings WHERE setting_key = ?`).run(normalizedKey);
      }
    } else {
      db.prepare(
        `INSERT INTO account_settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(setting_key) DO UPDATE
           SET setting_value = excluded.setting_value,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(normalizedKey, normalizedValue);
      cacheValue = normalizedValue;
    }
    this._publishWrite(db, new Map([[normalizedKey, cacheValue]]));
  }

  /**
   * Atomically write `key` only when it has no value yet (no row, or the
   * empty default row that _seedDefaults materializes); returns true when
   * this process won the claim. Exists for one-time migrations that must
   * elect exactly one winner across concurrently booting processes — a
   * read-then-set sequence lets every racer pass the read.
   */
  claimAccountValueIfAbsent(key, value) {
    const normalizedKey = String(key);
    if (REPO_SCOPED_SETTING_KEYS.has(normalizedKey)) {
      throw new Error(`claimAccountValueIfAbsent: "${normalizedKey}" is repo-scoped`);
    }
    const validated = validateCatalogSettingValue(normalizedKey, value);
    if (!validated.ok) throw new Error(validated.error);
    const db = this._openForReadOrWrite();
    const info = db.prepare(
      `INSERT INTO account_settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(setting_key) DO UPDATE
         SET setting_value = excluded.setting_value,
             updated_at = excluded.updated_at
         WHERE account_settings.setting_value IS NULL
            OR account_settings.setting_value = ''`,
    ).run(normalizedKey, String(validated.value ?? ""));
    this._publishWrite(db);
    this._cache.delete(normalizedKey);
    return info.changes > 0;
  }

  getRepo(key, repoPath) {
    const normalizedKey = String(key);
    const normalizedRepoPath = normalizeRepoPath(repoPath);
    if (!normalizedRepoPath) return null;
    const cacheKey = `repo:${normalizedRepoPath}\0${normalizedKey}`;
    const db = this._openForReadOrWrite();
    if (!db.inTransaction && this._cache.has(cacheKey)) return this._cache.get(cacheKey);
    const row = db
      .prepare(`SELECT setting_value FROM repo_settings WHERE repo_path = ? AND setting_key = ?`)
      .get(normalizedRepoPath, normalizedKey);
    if (!row) {
      if (!db.inTransaction) this._cache.set(cacheKey, null);
      return null;
    }
    const value = row.setting_value;
    if (value == null || (value === "" && !getCatalogEntry(String(key))?.preserveEmpty)) {
      if (!db.inTransaction) this._cache.set(cacheKey, null);
      return null;
    }
    const normalized = String(value);
    if (!db.inTransaction) this._cache.set(cacheKey, normalized);
    return normalized;
  }

  setRepo(key, value, repoPath) {
    const normalizedKey = String(key);
    const normalizedRepoPath = normalizeRepoPath(repoPath);
    if (!normalizedRepoPath) return;
    const db = this._openForReadOrWrite();
    const cacheKey = `repo:${normalizedRepoPath}\0${normalizedKey}`;
    const validated = validateCatalogSettingValue(normalizedKey, value);
    if (!validated.ok) throw new Error(validated.error);
    const normalizedValue = validated.value;
    const isEmpty = value == null || (String(normalizedValue).trim() === "" && !getCatalogEntry(normalizedKey)?.preserveEmpty);

    if (isEmpty) {
      db.prepare(`DELETE FROM repo_settings WHERE repo_path = ? AND setting_key = ?`).run(normalizedRepoPath, normalizedKey);
    } else {
      db.prepare(
        `INSERT INTO repo_settings (repo_path, setting_key, setting_value, updated_at)
         VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(repo_path, setting_key) DO UPDATE
           SET setting_value = excluded.setting_value,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      ).run(normalizedRepoPath, normalizedKey, normalizedValue);
    }
    this._publishWrite(db, new Map([[cacheKey, isEmpty ? null : normalizedValue]]));
  }

  setMany(updates = {}) {
    const db = this._openForReadOrWrite();
    const cacheChanges = new Map();
    const upsert = db.prepare(
      `INSERT INTO account_settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(setting_key) DO UPDATE
         SET setting_value = excluded.setting_value,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    );
    const del = db.prepare(`DELETE FROM account_settings WHERE setting_key = ?`);

    const tx = db.transaction((entries) => {
      for (const [key, value] of entries) {
        const normalizedKey = String(key);
        if (REPO_SCOPED_SETTING_KEYS.has(normalizedKey)) {
          del.run(normalizedKey);
          cacheChanges.set(normalizedKey, null);
          continue;
        }
        const validated = validateCatalogSettingValue(normalizedKey, value);
        if (!validated.ok) throw new Error(validated.error);
        const normalizedValue = validated.value;
        const isEmpty = value == null || (String(normalizedValue).trim() === "" && !getCatalogEntry(normalizedKey)?.preserveEmpty);
        if (isEmpty) {
          const catalog = getCatalogEntry(normalizedKey);
          if (catalog) {
            const catalogValue = catalog.default == null ? "" : String(catalog.default);
            upsert.run(normalizedKey, catalogValue);
            cacheChanges.set(normalizedKey, catalogValue === "" ? null : catalogValue);
          } else {
            del.run(normalizedKey);
            cacheChanges.set(normalizedKey, null);
          }
        } else {
          upsert.run(normalizedKey, normalizedValue);
          cacheChanges.set(normalizedKey, normalizedValue);
        }
      }
    });
    try {
      tx(Object.entries(updates || {}));
    } catch (error) {
      this.invalidate();
      throw error;
    }
    this._publishWrite(db, cacheChanges);
  }

  getAll() {
    const rows = this._openForReadOrWrite()
      .prepare(`SELECT setting_key, setting_value, updated_at FROM account_settings ORDER BY setting_key`)
      .all();
    return rows
      .filter((row) => !REPO_SCOPED_SETTING_KEYS.has(row.setting_key))
      .map((row) => ({
        setting_key: row.setting_key,
        setting_value: String(row.setting_value ?? ""),
        updated_at: row.updated_at || null,
        source: "account",
      }));
  }

  getAllRepo(repoPath) {
    const normalizedRepoPath = normalizeRepoPath(repoPath);
    if (!normalizedRepoPath) return [];
    const rows = this._openForReadOrWrite()
      .prepare(`SELECT setting_key, setting_value, updated_at FROM repo_settings WHERE repo_path = ? ORDER BY setting_key`)
      .all(normalizedRepoPath);
    return rows.map((row) => ({
      repo_path: normalizedRepoPath,
      setting_key: row.setting_key,
      setting_value: String(row.setting_value ?? ""),
      updated_at: row.updated_at || null,
      source: "repo",
    }));
  }

  _seedDefaults() {
    // Keep migration markers, rewritten values, and new defaults atomic.
    // The cache is invalidated by open() only after this transaction commits.
    this._db.transaction(() => this._seedDefaultsInTransaction())();
  }

  _seedDefaultsInTransaction() {
    this._migratePlanApprovalMode();
    this._migrateAtlasAutoFeedbackDefault();
    this._migratePlannerDispatchDefault();
    this._migrateHandoffCoordinationDefault();
    this._migrateAtlasResultRefPagingDefault();
    this._migrateAtlasSearchResultPagingDefault();
    this._migrateAtlasPrefetchEntrypointRankDefault();
    this._migrateAtlasGatewayDedupAdvertiseDefault();
    this._migrateAtlasProseDedupDefault();
    const stmt = this._db.prepare(
      `INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, ?)`,
    );
    for (const entry of ACCOUNT_SCOPED_SETTINGS_CATALOG) stmt.run(entry.key, entry.default);
    // These were briefly account settings, but they target a specific checked-out
    // repo and can poison every run when stored globally. Repo target now resolves
    // from cwd or explicit in-memory config objects only.
    this._db.prepare(`DELETE FROM account_settings WHERE setting_key IN ('atlas_repo_id', 'atlas_repo_path', 'target_branch')`).run();
    const retired = this._db.prepare(`DELETE FROM account_settings WHERE setting_key = ?`);
    for (const key of RETIRED_SETTING_KEYS) retired.run(key);
  }

  _migratePlanApprovalMode() {
    this._db.prepare(
      `UPDATE account_settings
         SET setting_value = CASE
               WHEN lower(trim(setting_value)) IN ('1', 'true', 'yes', 'on') THEN ?
               ELSE ?
             END,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE setting_key = ?
         AND lower(trim(setting_value)) IN ('0', '1', 'false', 'true', 'no', 'yes', 'off', 'on')`,
    ).run(
      PLAN_APPROVAL_MODES.ALL_PLANS,
      PLAN_APPROVAL_MODES.AUTO_APPROVE,
      SETTING_KEYS.PLAN_APPROVAL_MODE,
    );
  }

  _migrateAtlasAutoFeedbackDefault() {
    const markerKey = "atlas_auto_feedback_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    // `write` was previously seeded into every account DB, so it cannot be
    // distinguished from an explicit opt-in. Fail closed once; a later
    // operator choice is preserved because the marker makes this migration
    // one-shot.
    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'off',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_auto_feedback'
           AND lower(trim(setting_value)) = 'write'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migrateAtlasResultRefPagingDefault() {
    const markerKey = "atlas_result_ref_paging_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'on',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_result_ref_paging'
           AND lower(trim(setting_value)) = 'off'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  // symbol.search bounding is now a transport invariant: promote stored 'off'
  // rows (the old experiment default) to 'on' once, keeping any later explicit
  // operator opt-out.
  _migrateAtlasSearchResultPagingDefault() {
    const markerKey = "atlas_search_result_paging_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'on',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_search_result_paging'
           AND lower(trim(setting_value)) = 'off'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migrateAtlasPrefetchEntrypointRankDefault() {
    const markerKey = "atlas_prefetch_entrypoint_rank_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'on',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_prefetch_entrypoint_rank'
           AND lower(trim(setting_value)) = 'off'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migrateAtlasGatewayDedupAdvertiseDefault() {
    const markerKey = "atlas_gateway_dedup_advertise_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'on',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_gateway_dedup_advertise'
           AND lower(trim(setting_value)) = 'off'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migrateAtlasProseDedupDefault() {
    const markerKey = "atlas_prose_dedup_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = 'on',
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = 'atlas_prose_dedup'
           AND lower(trim(setting_value)) = 'off'`,
      )
      .run();
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migratePlannerDispatchDefault() {
    const markerKey = "planner_dispatch_default_migrated_at";
    const marker = this._db
      .prepare(`SELECT setting_value FROM account_settings WHERE setting_key = ?`)
      .get(markerKey);
    if (marker) return;

    // Legacy rows do not record whether router was seeded or selected. Move
    // them once; an explicit router selection after this migration survives.
    this._db
      .prepare(
        `UPDATE account_settings
           SET setting_value = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE setting_key = ? AND lower(trim(setting_value)) = ?`,
      )
      .run(PLANNER_DISPATCH_MODES.PLANNER, SETTING_KEYS.PLANNER_DISPATCH_MODE, PLANNER_DISPATCH_MODES.ROUTER);
    this._db
      .prepare(`INSERT OR IGNORE INTO account_settings (setting_key, setting_value) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(markerKey);
  }

  _migrateHandoffCoordinationDefault() {
    const markerKey = "handoff_coordination_default_migrated_at";
    if (this._db.prepare(`SELECT 1 FROM account_settings WHERE setting_key = ?`).get(markerKey)) return;

    this._db.prepare(
      `UPDATE repo_settings
         SET setting_value = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE setting_key = ? AND lower(trim(setting_value)) = 'off'`,
    ).run(getCatalogEntry(SETTING_KEYS.AGENT_COORDINATION_MODE).default, SETTING_KEYS.AGENT_COORDINATION_MODE);
    this._db.prepare(
      `INSERT OR IGNORE INTO account_settings (setting_key, setting_value)
       VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
    ).run(markerKey);
  }
}

let _defaultAccountSettings = null;

export function getDefaultAccountSettings() {
  if (!isMainThread) throw new Error("Account settings are owned by the main thread; pass resolved settings to workers");
  if (!_defaultAccountSettings) _defaultAccountSettings = new AccountSettings();
  return _defaultAccountSettings;
}
