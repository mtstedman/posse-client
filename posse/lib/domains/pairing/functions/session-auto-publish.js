// Auto merge/deploy for trusted teams. Whichever process owns the session
// (the session console, or `posse go` while it runs the session) calls
// tickSessionAutoPublish after each trunk poll. When team work has landed and
// the trunk has been quiet for a moment, it starts one unattended
// `posse session merge|deploy --unattended` child and reports what it did.
//
// The trigger compares state, not poll events: the host's own work-item merges
// move the trunk without a poll ever reporting an advance. Its bookkeeping
// lives in runtime status, so the console and `posse go` hand it over.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
  SESSION_AUTO_PUBLISH_POLICY,
  SESSION_PUBLISH_AUTHORITY_CHANGED,
  SESSION_OWNER_CHILD_ENV,
  SESSION_PUBLISH_MODES,
} from "../../../catalog/session-sync.js";
import { adminGitExecAsync } from "../../git/functions/admin-git.js";
import { readRuntimeStatus, RUNTIME_STATUS_KEYS, writeRuntimeStatus } from "../../queue/functions/runtime-status.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { readPairingPromotionJournal } from "./promotion.js";
import { activeSessionCloseClaim } from "./session-close-claim.js";
import { recordUnattendedFailure } from "./session-publish-command.js";
import { resolveSessionStart } from "./session-publish.js";
import { getLivePairingState } from "./state.js";

// The run's result is its last line, so the tail is what is kept.
const OUTPUT_MAX_CHARS = 64 * 1024;
// A drain request this recent means the session is closing.
const DRAIN_REQUEST_FRESH_MS = 10 * 60_000;
const SHA_RE = /^[0-9a-f]{40,64}$/u;

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Pure decision: which unattended run is due now, if any, and the record to
 * store. `record` is this session's runtime-status row.
 */
export function autoPublishDecision({
  mergeAuto, deployAuto, trunkSha, startSha = null, localAhead = false, signature, record = {}, nowMs,
  policy = SESSION_AUTO_PUBLISH_POLICY,
}) {
  const mergePending = mergeAuto && SHA_RE.test(String(trunkSha || ""))
    && trunkSha !== startSha && trunkSha !== record.evaluated_trunk;
  // Deploy never merges unless merge is auto too; with merge on ask it pushes
  // only what the host already merged.
  const deployPending = deployAuto && (mergePending || localAhead);
  if (!mergePending && !deployPending) {
    return { action: null, record: { ...record, pending_since: null, signature: null, last_change_at: null } };
  }
  const changed = record.signature !== signature;
  const next = {
    ...record,
    signature,
    pending_since: record.pending_since || new Date(nowMs).toISOString(),
    last_change_at: changed || !record.last_change_at ? new Date(nowMs).toISOString() : record.last_change_at,
  };
  const retryAfter = Date.parse(String(record.retry_after || ""));
  if (Number.isFinite(retryAfter) && nowMs < retryAfter) return { action: null, record: next, waiting: "retry" };
  const quietFor = nowMs - Date.parse(next.last_change_at);
  const pendingFor = nowMs - Date.parse(next.pending_since);
  if (quietFor < policy.QUIET_MS && pendingFor < policy.MAX_WAIT_MS) return { action: null, record: next, waiting: "quiet" };
  return { action: deployPending ? "deploy" : "merge", record: next };
}

function spawnUnattended(action, { cwd }) {
  return spawn(process.execPath, [...process.execArgv, process.argv[1], "session", action, "--unattended", "--json"], {
    cwd,
    // Started by the live owner (so it never recovers the owner's session),
    // and never waiting on a credential prompt no one will answer.
    env: { ...process.env, [SESSION_OWNER_CHILD_ENV]: String(process.pid), GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    // Its own process group: Ctrl+C at the console must not cut a push short.
    detached: true,
    windowsHide: true,
  });
}

/** One line for the owner's feed from an unattended run's JSON result. */
export function describeUnattendedResult(action, result) {
  if (!result || result.skipped || result.nothing) return null;
  if (result.ok && result.deployed) {
    return { ok: true, text: `pushed ${String(result.pushOid || result.deployOid || "").slice(0, 8)} to origin; application deployment unconfirmed${result.merged ? " (merged the team's latest work first)" : ""}` };
  }
  if (result.ok && result.merged) {
    return { ok: true, text: `merged the team's latest work into your branch (${String(result.mergeOid || "").slice(0, 8)})` };
  }
  if (result.ok) return null;
  const message = String(result.message || result.reason || "failed").split("\n")[0];
  if (result.reason === SESSION_PUBLISH_AUTHORITY_CHANGED) return { ok: false, text: message };
  return {
    ok: false,
    text: result.paused
      ? `${message} — auto ${action} is paused and asks you again (auto ${action} on resumes it)`
      : `${message} — it tries again shortly`,
  };
}

function parseResult(output) {
  const lines = String(output || "").split(/\r?\n/u).filter((line) => line.trim().startsWith("{"));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const result = JSON.parse(lines[index]);
      if (typeof result?.ok === "boolean") return result;
    } catch { /* not the result line */ }
  }
  return null;
}

let ticking = null;
let lastTickMs = 0;

/**
 * Called by the session owner after each trunk poll. Never throws and never
 * waits for the run it starts; `report(text, { ok })` receives its outcome.
 * `sessionActive: false` (the Remote reports the session is not active, or
 * the owner's heartbeat failed) skips the tick.
 */
export function tickSessionAutoPublish(options = {}) {
  if (ticking) return ticking;
  const nowMs = options.nowMs ?? Date.now();
  const minInterval = (options.policy || SESSION_AUTO_PUBLISH_POLICY).TICK_MIN_INTERVAL_MS;
  if (nowMs - lastTickMs < minInterval) return Promise.resolve(null);
  lastTickMs = nowMs;
  ticking = tickOnce({ ...options, nowMs }).catch(() => null).finally(() => { ticking = null; });
  return ticking;
}

function sessionClosing(state, nowMs) {
  if (activeSessionCloseClaim({ stateId: state.id }) || readPairingPromotionJournal()) return true;
  const drain = readRuntimeStatus(RUNTIME_STATUS_KEYS.PAIRING_DRAIN_REQUEST);
  const requestedMs = Date.parse(String(drain?.requested_at || ""));
  return Boolean(drain) && Number.isFinite(requestedMs) && nowMs - requestedMs <= DRAIN_REQUEST_FRESH_MS;
}

// The child writes completion/backoff fields to this same row. Update only
// our own run inside a transaction so attaching its pid cannot erase them.
function updateRunRecord(sessionId, runId, update) {
  return runImmediateTransaction(getDb(), () => {
    if (getLivePairingState()?.remote_session_id !== sessionId) return false;
    const current = readRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH);
    if (current?.session_id !== sessionId || current.run?.id !== runId) return false;
    return writeRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH, update(current));
  });
}

async function tickOnce({
  projectDir,
  report = () => {},
  nowMs = Date.now(),
  exec = adminGitExecAsync,
  start = spawnUnattended,
  policy = SESSION_AUTO_PUBLISH_POLICY,
  sessionActive = true,
  recordFailure = recordUnattendedFailure,
} = {}) {
  const startedAtMs = Date.now();
  const reportOutcome = (text, meta) => {
    try { report(text, meta); } catch { /* a closed console must not kill its owner */ }
  };
  if (!sessionActive) return null;
  const state = getLivePairingState();
  if (!state || state.role !== "host" || state.phase !== "active" || !state.remote_session_id) return null;
  // Only the process that owns the session acts for it, and only while its
  // own heartbeat is current: a session whose relay link is down is not one
  // to publish from (and its children would see a stale owner).
  if (Number(state.process_pid) !== process.pid) return null;
  const heartbeatMs = Date.parse(String(state.updated_at || ""));
  if (!Number.isFinite(heartbeatMs) || nowMs - heartbeatMs > policy.OWNER_FRESH_MS) return null;
  const mergeAuto = state.merge_mode === SESSION_PUBLISH_MODES.AUTO;
  const deployAuto = state.deploy_mode === SESSION_PUBLISH_MODES.AUTO;
  if (!mergeAuto && !deployAuto) return null;
  if (sessionClosing(state, nowMs)) return null;
  const sessionId = state.remote_session_id;
  const stored = readRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH);
  const record = stored?.session_id === sessionId ? { ...stored } : { session_id: sessionId };
  if (record.run?.pid && processAlive(Number(record.run.pid))) return null;
  if (record.run) delete record.run;

  const trunkStatus = readRuntimeStatus(RUNTIME_STATUS_KEYS.SHARED_TRUNK);
  const trunkSha = trunkStatus?.branch === state.shared_branch && trunkStatus?.provenance_blocked !== true
    ? trunkStatus.remote_sha : null;
  const remote = state.origin_remote_name || "origin";
  const target = state.original_branch;
  // Where the trunk started: with nothing beyond it there is nothing to merge.
  let startSha = null;
  if (mergeAuto && trunkSha && trunkSha !== record.evaluated_trunk) {
    try {
      startSha = await resolveSessionStart(projectDir, { trunk: trunkSha, originalHead: state.original_head, exec });
    } catch { /* a trunk with no readable start is the merge's to report */ }
  }
  let localAhead = false;
  let localSha = "";
  if (deployAuto) {
    try {
      localSha = String(await exec(["rev-parse", "--verify", "--quiet", `refs/heads/${target}`], projectDir)).trim();
      const ahead = String(await exec(["rev-list", "--count", `refs/remotes/${remote}/${target}..refs/heads/${target}`], projectDir)).trim();
      localAhead = Number(ahead) > 0;
    } catch { /* no local or remote-tracking target yet */ }
  }
  // Git probes yield to session changes and other publishers. Never apply a
  // decision or overwrite bookkeeping captured before that yield.
  const currentTimeMs = nowMs + Math.max(0, Date.now() - startedAtMs);
  const live = getLivePairingState();
  if (!live || live.id !== state.id || live.remote_session_id !== sessionId
    || live.phase !== "active" || live.role !== "host" || Number(live.process_pid) !== process.pid
    || live.merge_mode !== state.merge_mode || live.deploy_mode !== state.deploy_mode
    || live.shared_branch !== state.shared_branch || live.original_branch !== target
    || live.origin_remote_name !== state.origin_remote_name
    || !Number.isFinite(Date.parse(String(live.updated_at || "")))
    || currentTimeMs - Date.parse(live.updated_at) > policy.OWNER_FRESH_MS
    || sessionClosing(live, currentTimeMs)
    || JSON.stringify(readRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH)) !== JSON.stringify(stored)) return null;
  const decision = autoPublishDecision({
    // The trunk's own starting commit, not baseline_oid: that is the
    // provenance baseline, which follows every verified trunk tip.
    mergeAuto, deployAuto, trunkSha, startSha, localAhead,
    signature: `${trunkSha || ""}:${localSha}`, record, nowMs: currentTimeMs, policy,
  });
  if (!decision.action) {
    // Ticks come every few seconds; the row changes only when the state does.
    if (JSON.stringify(decision.record) !== JSON.stringify(stored)) {
      writeRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH, decision.record);
    }
    return { action: null, waiting: decision.waiting || null };
  }
  const action = decision.action;
  const runId = randomUUID();
  const runStartedAt = new Date(currentTimeMs).toISOString();
  const reservedUntil = new Date(currentTimeMs + policy.RUN_TIMEOUT_MS).toISOString();
  const reservation = {
    ...decision.record,
    pending_since: null,
    // If recording the pid or processing close fails, this fence survives:
    // an uncertain child must not trigger another immediate publication.
    retry_after: reservedUntil,
    run: { id: runId, pid: null, action, started_at: runStartedAt },
  };
  if (!writeRuntimeStatus(RUNTIME_STATUS_KEYS.SESSION_AUTO_PUBLISH, reservation)) {
    throw new Error("Could not record automatic publication run");
  }
  const finishRunRecord = ({ preserveRetry = false } = {}) => updateRunRecord(sessionId, runId, (current) => {
    const { run: _finished, ...rest } = current;
    return { ...rest, retry_after: !preserveRetry && rest.retry_after === reservedUntil ? decision.record.retry_after || null : rest.retry_after };
  });
  let child;
  try {
    child = start(action, { cwd: projectDir });
  } catch (error) {
    try {
      if (finishRunRecord({ preserveRetry: true })) recordFailure(action, Object.assign(new Error(error?.message || String(error)), {
        code: "session_publish_run_lost",
      }), { expectedState: state });
    } catch { /* the reservation still bounds retries if storage is unavailable */ }
    reportOutcome(`could not start auto ${action}: ${error?.message || error}`, { ok: false, action });
    return null;
  }
  let output = "";
  const collect = (chunk) => {
    output += String(chunk);
    if (output.length > OUTPUT_MAX_CHARS) output = output.slice(-OUTPUT_MAX_CHARS);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let timedOut = false;
  const stopChild = () => {
    // Its own process group: the push and the verify command stop with it.
    try { process.kill(-child.pid, "SIGTERM"); } catch {
      try { child.kill?.("SIGTERM"); } catch { /* already gone */ }
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stopChild();
  }, policy.RUN_TIMEOUT_MS);
  timer.unref?.();
  // `close`, not `exit`: the output may still be arriving at exit.
  child.once("close", (code) => {
    clearTimeout(timer);
    // EventEmitter callbacks run outside tickOnce's promise boundary. Keep a
    // transient DB/output failure here from crashing the session owner.
    try {
      let result = parseResult(output);
      // Retain the durable delay until failure bookkeeping replaces it. A
      // failed backoff write must not turn a lost result into a restart loop.
      if (!finishRunRecord({ preserveRetry: !result || timedOut })) return;
      if (!result || timedOut) {
        // The run died without saying what happened (or ran out of time); it
        // counts as a failure here, or the next tick would start it again at
        // once, forever.
        const message = timedOut
          ? `took longer than ${Math.round(policy.RUN_TIMEOUT_MS / 60_000)} minutes and was stopped`
          : `stopped without a result (exit ${code})`;
        let handled = { paused: false };
        try {
          handled = recordFailure(action, Object.assign(new Error(message), { code: "session_publish_run_lost" }), { expectedState: state });
        } catch { /* the backoff row is best effort */ }
        result = { ok: false, message, paused: handled?.paused === true };
      }
      const line = describeUnattendedResult(action, result);
      if (line) reportOutcome(line.text, { ok: line.ok, action });
    } catch (error) {
      reportOutcome(`could not record auto ${action} result: ${error?.message || error}`, { ok: false, action });
    }
  });
  // Failed signals can emit more than one error while the child is alive.
  // Only close proves it has stopped and can retire the watchdog.
  child.on("error", (error) => {
    reportOutcome(`auto ${action} failed to run: ${error?.message || error}`, { ok: false, action });
  });
  // Install listeners before attaching the pid: a failed write must never
  // leave a spawned child with an unhandled error event.
  try {
    const recorded = updateRunRecord(sessionId, runId, (current) => ({
      ...current, run: { ...current.run, pid: child.pid },
    }));
    if (!recorded) throw new Error("Could not record automatic publication run");
  } catch (error) {
    clearTimeout(timer);
    stopChild();
    throw error;
  }
  return { action, pid: child.pid };
}

export const __testSessionAutoPublishInternals = Object.freeze({ parseResult, tickOnce });
