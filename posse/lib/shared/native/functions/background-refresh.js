// @ts-check
//
// Background refresh of the server-issued native binaries for processes that
// never boot `posse run`: agent commands, Bossy and tools reach the
// automation owner through a client, and the owner itself never refreshes.
// The refresh is the boot's own reconciliation (reconcileNativeBinaries with
// refresh), run in a detached process of its own, so:
// - no command waits on the network, and a failed check leaves every process
//   on its installed version (the next check reports the failure);
// - no running process has a binary handle replaced: a refresh downloads
//   into a new versioned directory and rewrites the .issued-version marker,
//   which only processes started afterwards read.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { AGENT_RELEASE_PATHS } from "../../../catalog/agent-release.js";
import { BINARY_NAMES, NATIVE_BACKGROUND_REFRESH_INTERVAL_MS } from "../../../catalog/binary.js";
import { defaultNativeBinRoot } from "./artifact-layout.js";
import { nativeArtifactSelectionPath } from "./artifact-selection.js";

const STATE_FILE = ".background-refresh.json";
const MAX_STATE_BYTES = 4096;
export const NATIVE_BACKGROUND_REFRESH_ENTRY = fileURLToPath(new URL("./native-refresh-entry.js", import.meta.url));

/** @param {string} [binRoot] */
export function nativeBackgroundRefreshStatePath(binRoot = defaultNativeBinRoot()) {
  return path.join(binRoot, STATE_FILE);
}

/** @param {string} statePath */
export function readNativeRefreshState(statePath) {
  try {
    const info = fs.statSync(statePath);
    if (!info.isFile() || info.size > MAX_STATE_BYTES) return null;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

/** @param {string} statePath @param {Record<string, unknown>} state */
export function writeNativeRefreshState(statePath, state) {
  const temporary = `${statePath}.${randomUUID()}.part`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, statePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// When the issued binaries were last checked: by a background refresh (its
// start) or by any refresh that rewrote a binary's marker, such as boot's.
function lastCheckedMs(binRoot, state) {
  let last = Number(state?.started_at) || 0;
  for (const name of BINARY_NAMES) {
    const marker = nativeArtifactSelectionPath({ binRoot, name });
    try { if (marker) last = Math.max(last, fs.statSync(marker).mtimeMs); } catch { /* no marker yet */ }
  }
  return last;
}

/**
 * Start a detached refresh when none ran within the interval. Never throws
 * and never waits on the network. A development bin root
 * (POSSE_NATIVE_BIN_ROOT) is the developer's to manage and is never
 * refreshed here; neither is anything under a test runner.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   binRoot?: string,
 *   now?: number,
 *   intervalMs?: number,
 *   spawnRefresh?: (args: { env: NodeJS.ProcessEnv, binRoot: string, statePath: string }) => void,
 *   warn?: ((message: string) => void) | null,
 * }} [opts]
 * @returns {{ started: boolean, reason?: string }}
 */
export function startNativeRefreshIfDue({
  env = process.env,
  binRoot = defaultNativeBinRoot(),
  now = Date.now(),
  intervalMs = NATIVE_BACKGROUND_REFRESH_INTERVAL_MS,
  spawnRefresh = spawnDetachedRefresh,
  warn = null,
} = {}) {
  try {
    if (env.NODE_TEST_CONTEXT || env.POSSE_TEST_RUN) return { started: false, reason: "test_run" };
    if (String(env.POSSE_NATIVE_BIN_ROOT || "").trim()) return { started: false, reason: "development_bin_root" };
    if (insideSystemRelease(binRoot)) return { started: false, reason: "system_release" };
    const statePath = nativeBackgroundRefreshStatePath(binRoot);
    const previous = readNativeRefreshState(statePath);
    if (now - lastCheckedMs(binRoot, previous) < intervalMs) return { started: false, reason: "recent" };
    // A failure is reported once: by the next check, as it starts.
    if (previous?.ok === false && previous.finished_at) {
      try {
        warn?.(`[posse][native] The last check for native binary updates failed (${String(previous.error || "unknown error").slice(0, 300)}); using the installed versions and checking again in the background.`);
      } catch { /* reporting is best effort */ }
    }
    fs.mkdirSync(binRoot, { recursive: true });
    writeNativeRefreshState(statePath, { started_at: now });
    spawnRefresh({ env, binRoot, statePath });
    return { started: true };
  } catch (error) {
    return { started: false, reason: String(error?.code || "refresh_not_started") };
  }
}

// A system agent release is immutable and verified; its own release
// reconciler decides its binaries.
function insideSystemRelease(binRoot) {
  let resolved = path.resolve(binRoot);
  try { resolved = fs.realpathSync(resolved); } catch { /* not created yet */ }
  const root = AGENT_RELEASE_PATHS.installRoot;
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/** @param {{ env: NodeJS.ProcessEnv, binRoot: string, statePath: string }} args */
function spawnDetachedRefresh({ env, binRoot, statePath }) {
  const child = spawn(process.execPath, [NATIVE_BACKGROUND_REFRESH_ENTRY, statePath], {
    cwd: binRoot,
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.once("error", () => {});
  child.unref();
}

/**
 * The detached process's work: reconcile every issued binary, then record
 * the outcome beside the start time. Without a Posse key nothing is issued,
 * which is not a failure to report.
 *
 * @param {{
 *   statePath: string,
 *   reconcile: () => Promise<any[]>,
 *   hasLaunchKey: () => boolean,
 *   now?: () => number,
 * }} args
 */
export async function runNativeRefresh({ statePath, reconcile, hasLaunchKey, now = Date.now }) {
  let outcome;
  try {
    if (!hasLaunchKey()) {
      outcome = { ok: true, skipped: "no_posse_key" };
    } else {
      const results = await reconcile();
      const failed = results.filter((entry) => entry?.ok !== true || entry?.current === false);
      outcome = {
        ok: failed.length === 0,
        ...(failed.length ? { error: failed.map((entry) => entry?.message || entry?.name).join("; ").slice(0, 500) } : {}),
        downloaded: results.filter((entry) => entry?.status === "installed").map((entry) => `${entry.package} ${entry.version}`),
      };
    }
  } catch (error) {
    outcome = { ok: false, error: String(error?.message || error).slice(0, 500) };
  }
  const state = { ...(readNativeRefreshState(statePath) || {}), ...outcome, finished_at: now() };
  try { writeNativeRefreshState(statePath, state); } catch { /* the next check runs anyway */ }
  return state;
}
