import { getSetting } from "../../queue/functions/index.js";
import { DEFAULT_SCHEDULER_CONCURRENCY, getCatalogRuntimeFallbackInt } from "../../settings/functions/catalog.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";

export function readPositiveIntSetting(key, fallback = null) {
  try {
    const raw = getSetting(key);
    const parsed = Number.parseInt(String(raw || ""), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function readNonNegativeIntSetting(key, fallback = null) {
  try {
    const raw = getSetting(key);
    if (raw == null || String(raw).trim() === "") return fallback;
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function readBoolSetting(key, fallback = false) {
  let raw;
  try {
    raw = getSetting(key);
  } catch {
    return !!fallback;
  }
  if (raw == null || String(raw).trim() === "") return !!fallback;
  return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

export const DEFAULT_POLL_MS = getCatalogRuntimeFallbackInt("scheduler_poll_ms", 500);
export const DEFAULT_REPAIR_POLL_MS = getCatalogRuntimeFallbackInt("scheduler_repair_poll_ms", 5000);
export const DEFAULT_LEASE_SEC = getCatalogRuntimeFallbackInt("default_lease_seconds", 120);
export const DEFAULT_CONCURRENCY = DEFAULT_SCHEDULER_CONCURRENCY;
export const LOCK_RENEW_SEC = 30;
// Idle repair ticks rebuild the held-lock index from the DB only when the
// durable wake generation moved, plus one unconditional rebuild per interval
// as defense-in-depth against a dropped wake.
export const QUEUE_LOCK_INDEX_UNCONDITIONAL_REFRESH_MS = 60_000;
export const PROGRESS_TIMEOUT_SEC = 300;
export const MAX_RUNNABLE_SCAN_PER_TICK = 25;
export const HEADLESS_HUMAN_TIMEOUT_SEC = getCatalogRuntimeFallbackInt("headless_human_timeout_sec", 600);
export const HUMAN_GATE_RESNOOZE_SEC = getCatalogRuntimeFallbackInt("human_gate_resnooze_sec", 600);
export const STALL_TIMEOUT_SEC = getCatalogRuntimeFallbackInt("stall_timeout", 600);
export const MAX_JOB_RUNTIME_SEC_OVERRIDE = null;
export const IMPLEMENTATION_RESERVED_SLOTS = getCatalogRuntimeFallbackInt(SETTING_KEYS.SCHEDULER_IMPLEMENTATION_RESERVED_SLOTS, 1);
export const RUNTIME_WRITE_GRACE_SEC = getCatalogRuntimeFallbackInt(SETTING_KEYS.RUNTIME_WRITE_GRACE_SEC, 180);
export const RUNTIME_WRITE_CEILING_MULTIPLIER = getCatalogRuntimeFallbackInt(SETTING_KEYS.RUNTIME_WRITE_CEILING_MULTIPLIER, 2);

export const ATLAS_DRIFT_CHECK_INTERVAL_MS = Math.max(
  60 * 1000,
  getCatalogRuntimeFallbackInt("atlas_drift_check_interval_ms", 10 * 60 * 1000),
);

const DEFAULT_JOB_RUNTIME_MULTIPLIERS = Object.freeze({
  research: 4,
  plan: 3,
  preflight: 3,
  dev: 2,
  fix: 2,
  promote: 2,
  artificer: 2,
  assess: 2,
  summarize: 2,
});

export function maxJobRuntimeSecFor(job) {
  const override = readMaxJobRuntimeSecOverride();
  if (override) return override;
  const jobType = String(job?.job_type || "").toLowerCase();
  const multiplier = DEFAULT_JOB_RUNTIME_MULTIPLIERS[jobType] || 2;
  return Math.max(1, readStallTimeoutSec() * multiplier);
}

export function readStallTimeoutSec() {
  return readPositiveIntSetting("stall_timeout", STALL_TIMEOUT_SEC);
}

export function readMaxJobRuntimeSecOverride() {
  return readPositiveIntSetting("max_job_runtime_sec", MAX_JOB_RUNTIME_SEC_OVERRIDE);
}

// Agent slots plan jobs leave for ready implementation work (0 = off).
export function readImplementationReservedSlots() {
  return readNonNegativeIntSetting(SETTING_KEYS.SCHEDULER_IMPLEMENTATION_RESERVED_SLOTS, IMPLEMENTATION_RESERVED_SLOTS);
}

// How recent a successful file write must be to extend a job past its
// runtime cap (0 = off), and the hard ceiling as a multiple of that cap.
export function readRuntimeWriteGraceSec() {
  return readNonNegativeIntSetting(SETTING_KEYS.RUNTIME_WRITE_GRACE_SEC, RUNTIME_WRITE_GRACE_SEC);
}

export function readRuntimeWriteCeilingMultiplier() {
  return readPositiveIntSetting(SETTING_KEYS.RUNTIME_WRITE_CEILING_MULTIPLIER, RUNTIME_WRITE_CEILING_MULTIPLIER);
}

export function readHeadlessHumanTimeoutSec() {
  return readPositiveIntSetting("headless_human_timeout_sec", HEADLESS_HUMAN_TIMEOUT_SEC);
}

export function readHumanGateResnoozeSec() {
  return readPositiveIntSetting("human_gate_resnooze_sec", HUMAN_GATE_RESNOOZE_SEC);
}

export function readAtlasDriftCheckIntervalMs() {
  return Math.max(
    60 * 1000,
    readPositiveIntSetting("atlas_drift_check_interval_ms", ATLAS_DRIFT_CHECK_INTERVAL_MS),
  );
}

export function readActiveWorktreeCap() {
  return readPositiveIntSetting("scheduler_max_active_worktrees", null);
}
