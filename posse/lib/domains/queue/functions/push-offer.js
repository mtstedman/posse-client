// Push-offer gates: persistent "push to remote?" prompts that survive the
// run process so the phone (or a later CLI session) can deploy the merged
// work. Modeled as human_input jobs with payload.subtype = "push_offer" —
// the bridge gate machinery (ChangeStream transitions, snapshots,
// gates.list, relay push notifications) picks them up for free, while the
// PUSH_OFFER_SUBTYPE exclusions keep them out of work-item status math.
//
// Lifecycle: created/refreshed at run wrap-up when unpushed commits exist
// (singleton — a changed HEAD updates the open offer in place); closed by
// `git.push` from the bridge, a TTY push at the terminal, or an explicit
// decline. An unchanged open offer is reused across runs, and a decline is
// remembered until the exact publication HEAD changes, avoiding repeat phone
// prompts for the same decision.

import {
  createJob,
  forceUpdateJobStatus,
  getHumanGate,
  getJob,
  listWorkItems,
  setJobResult,
} from "./index.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../catalog/native-tools.js";
import { humanGateStateAllowsAnswer } from "../../../catalog/human-input.js";
import {
  PUSH_OFFER_SUBTYPE,
  TERMINAL_WORK_ITEM_STATUSES,
  now,
  runImmediateTransaction,
} from "./common.js";
import { withMergeLockSync } from "./locks.js";
import { reviseOpenHumanGateGeneration } from "./human-gates.js";
import { AWAITING_ANSWER_GATE_JOB_STATUSES, AWAITING_ANSWER_GATE_JOB_STATUSES_SQL } from "../../../catalog/job.js";

const OPEN_GATE_STATUSES = AWAITING_ANSWER_GATE_JOB_STATUSES;
const OPEN_GATE_STATUSES_SQL = `(${AWAITING_ANSWER_GATE_JOB_STATUSES_SQL})`;

export function pushOfferWarningLines(state = {}) {
  const branch = String(state.pushBranch || state.targetBranch || "target");
  return (Array.isArray(state.pushWarnings) ? state.pushWarnings : []).slice(0, 10).map((warning) => {
    if (warning.kind === "target_debt" && warning.waived_by_gate) {
      return `${branch} may be red: WI#${warning.work_item_id} merged a failing ${warning.command || "check"}`
        + ` at ${String(warning.commit || "").slice(0, 7)} under waiver gate #${warning.waived_by_gate}.`;
    }
    if (warning.kind === "target_debt") {
      return `${branch} is red: WI#${warning.work_item_id} introduced a failing ${warning.command || "check"}`
        + ` at ${String(warning.commit || "").slice(0, 7)}; blocked WI(s) ${(warning.blocked_work_item_ids || []).map((id) => `#${id}`).join(", ") || "unknown"}.`;
    }
    return `Merge verification remains unverified for WI#${warning.work_item_id}: ${warning.command || "check"}.`;
  });
}

export function closePushOfferGate(jobId, status, result, {
  expectedStatuses = OPEN_GATE_STATUSES,
} = {}) {
  const db = getDb();
  const execute = () => {
    const gate = getHumanGate(jobId);
    if (!humanGateStateAllowsAnswer(gate?.gate_state)) return false;
    if (!forceUpdateJobStatus(jobId, status, { expectedStatuses })) return false;
    setJobResult(jobId, result);
    const explicitAction = status === "succeeded"
      ? "push"
      : status === "canceled" && result?.declined === true
        ? "decline"
        : null;
    if (explicitAction) {
      const ts = now();
      db.prepare(`
        UPDATE human_gates
        SET gate_state = 'resolved',
            resolution_action = ?,
            resolution_payload_json = ?,
            resolver_lease_token = NULL,
            resolution_error = NULL,
            resolved_at = COALESCE(resolved_at, ?),
            updated_at = ?
        WHERE gate_job_id = ?
          AND gate_state IN ('resolved', 'superseded')
      `).run(explicitAction, JSON.stringify(result ?? {}), ts, ts, jobId);
    }
    return true;
  };
  const closed = db.inTransaction ? execute() : runImmediateTransaction(db, execute);
  // The push decision otherwise lives only in tables an admin purge clears.
  if (closed) {
    try {
      log.info("git", `Push offer #${jobId} closed: ${result?.pushed ? "pushed" : (result?.declined ? "declined" : status)}`, {
        jobId,
        status,
        pushed: result?.pushed === true,
        declined: result?.declined === true,
        remote: result?.remote || null,
        branch: result?.branch || null,
        via: result?.via || null,
      });
    } catch { /* logging is observational */ }
  }
  return closed;
}

/** Latest open push-offer gate job, or null. */
export function findOpenPushOfferJob() {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT j.id FROM jobs j
       LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
       WHERE j.job_type = 'human_input'
         AND j.status IN ${OPEN_GATE_STATUSES_SQL}
         AND (hg.gate_job_id IS NULL OR hg.gate_state = 'open')
         AND j.payload_json LIKE '%"subtype":"${PUSH_OFFER_SUBTYPE}"%'
       ORDER BY j.id DESC
       LIMIT 1`,
    )
    .get();
  return row ? getJob(row.id) : null;
}

function cancelOpenPushOfferGatesInTransaction(reason, { remote = null, branch = null } = {}) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT j.id, j.payload_json FROM jobs j
       LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
       WHERE j.job_type = 'human_input'
         AND j.status IN ${OPEN_GATE_STATUSES_SQL}
         AND (hg.gate_job_id IS NULL OR hg.gate_state = 'open')
         AND j.payload_json LIKE '%"subtype":"${PUSH_OFFER_SUBTYPE}"%'`,
    )
    .all();
  let canceled = 0;
  for (const row of rows) {
    if (remote != null || branch != null) {
      let payload = {};
      try { payload = JSON.parse(row.payload_json || "{}"); } catch { /* non-matching malformed gate */ }
      if (remote != null && String(payload.remote || "") !== String(remote)) continue;
      if (branch != null && String(payload.push_branch || "") !== String(branch)) continue;
    }
    if (closePushOfferGate(row.id, "canceled", { declined: false, superseded: true, reason })) {
      canceled += 1;
    }
  }
  return canceled;
}

function parsedObject(value) {
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function latestPushOfferForTarget(remote, branch) {
  return getDb().prepare(`
    SELECT j.*, hg.gate_state
    FROM jobs j
    LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.job_type = 'human_input'
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.subtype')
        ELSE NULL END = ?
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.remote')
        ELSE NULL END = ?
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.push_branch')
        ELSE NULL END = ?
    ORDER BY j.id DESC
    LIMIT 1
  `).get(PUSH_OFFER_SUBTYPE, remote, branch) || null;
}

export function subRepositoryPushTargets(state = {}) {
  return (state.subRepositories || []).filter(repository => repository.ahead > 0)
    .map(repository => ({ path: repository.path, remote: repository.remote, branch: repository.upstreamBranch, head: repository.head }));
}

function samePublicationState(job, { headHash, aheadCount, subRepositoryTargets }) {
  if (!job) return false;
  const payload = parsedObject(job.payload_json);
  if (JSON.stringify(payload.sub_repository_targets || []) !== JSON.stringify(subRepositoryTargets)) return false;
  const recordedHead = String(payload.push_head_hash || "").trim();
  if (headHash) return recordedHead === headHash;
  // Compatibility for callers/tests that cannot resolve a Git HEAD. This is
  // deliberately weaker and never matches a production offer that recorded
  // a head hash.
  return !recordedHead
    && (Number.isFinite(payload.ahead_count) ? Number(payload.ahead_count) : null) === aheadCount;
}

/**
 * Cancel every open push-offer gate (normally at most one). Used when current
 * Git state proves there is nothing to push, or for explicit administrative
 * cleanup. Changed-HEAD upserts supersede older offers transactionally.
 */
export function cancelOpenPushOfferGates(reason = "superseded") {
  const db = getDb();
  const outcome = withMergeLockSync(
    () => runImmediateTransaction(db, () => cancelOpenPushOfferGatesInTransaction(reason)),
    { ownerId: `merge-${process.pid}-push-offer-cancel` },
  );
  // An in-flight push owns the same lock through remote mutation and durable
  // gate settlement. Leave the gate untouched so cancellation cannot report a
  // superseded offer after that push has already changed the remote.
  return outcome.acquired ? outcome.result : 0;
}

/** Cancel only an offer for one exact remote/branch publication target. */
export function cancelOpenPushOfferGateForTarget(remote, branch, reason = "superseded") {
  const normalizedRemote = String(remote || "").trim();
  const normalizedBranch = String(branch || "").trim();
  if (!normalizedRemote || !normalizedBranch) return 0;
  const db = getDb();
  const outcome = withMergeLockSync(
    () => runImmediateTransaction(db, () => cancelOpenPushOfferGatesInTransaction(reason, {
      remote: normalizedRemote,
      branch: normalizedBranch,
    })),
    { ownerId: `merge-${process.pid}-push-offer-target-cancel` },
  );
  return outcome.acquired ? outcome.result : 0;
}

/**
 * Close the open push-offer gate as satisfied after a push that happened
 * outside the gate command (terminal 'y' at the wrap-up prompt).
 */
export function markOpenPushOfferGatePushed(details = {}) {
  const db = getDb();
  const execute = () => {
    const job = findOpenPushOfferJob();
    if (!job) return false;
    return closePushOfferGate(job.id, "succeeded", { pushed: true, ...details });
  };
  if (db.inTransaction) return execute();
  return runImmediateTransaction(db, execute);
}

/**
 * Work item to attach the gate to (jobs.work_item_id is NOT NULL): prefer
 * the most recently merged WI, fall back to the most recent terminal WI.
 * Returns null when the queue has never produced anything pushable.
 */
function pickAnchorWorkItemId() {
  const items = listWorkItems();
  const terminalSet = new Set(TERMINAL_WORK_ITEM_STATUSES);
  let merged = null;
  let terminal = null;
  for (const wi of items) {
    if (!wi?.id) continue;
    if (wi.merge_state === "merged" && (!merged || wi.id > merged)) merged = wi.id;
    if (terminalSet.has(wi.status) && (!terminal || wi.id > terminal)) terminal = wi.id;
  }
  return merged || terminal || null;
}

/**
 * Create (or refresh) the singleton push-offer gate from a
 * collectPushOfferState() result. Returns { ok, jobId } or { ok:false,
 * reason } when no gate is warranted/possible.
 */
export function upsertPushOfferGate(state = {}, { createdBy = "run_wrapup" } = {}) {
  const aheadCount = Number.isFinite(state.aheadCount) ? state.aheadCount : null;
  const mergedCount = Number(state.mergedCount) || 0;
  if (!state.hasRemote || !state.pushBranch) {
    return { ok: false, reason: "no_push_target" };
  }
  if (state.pushBranchWorkItem) {
    return { ok: false, reason: "work_item_push_target" };
  }
  const subRepositoryTargets = subRepositoryPushTargets(state);
  if ((aheadCount ?? 0) <= 0 && mergedCount <= 0 && !subRepositoryTargets.length) {
    return { ok: false, reason: "nothing_to_push" };
  }
  const workItemId = pickAnchorWorkItemId();
  if (!workItemId) return { ok: false, reason: "no_work_item" };

  const db = getDb();
  const countText = aheadCount != null ? `${aheadCount} commit(s)` : "pending commits";
  const warningLines = pushOfferWarningLines(state);
  const nestedPushLines = subRepositoryTargets.map(target => `Push ${target.path} at ${target.head.slice(0, 12)} to ${target.remote}/${target.branch} first.`);
  const prompt = [...warningLines, ...nestedPushLines, `Push ${countText} on ${state.pushBranch} to ${state.effectiveRemote || "origin"}?`].join("\n");
  const outcome = withMergeLockSync(() => runImmediateTransaction(db, () => {
    const remote = String(state.effectiveRemote || "origin");
    const branch = String(state.pushBranch);
    const headCandidate = String(state.pushHeadHash || "").trim().toLowerCase();
    const headHash = /^[0-9a-f]{40,64}$/.test(headCandidate) ? headCandidate : null;
    const latest = latestPushOfferForTarget(remote, branch);
    if (samePublicationState(latest, { headHash, aheadCount, subRepositoryTargets })) {
      if (
        OPEN_GATE_STATUSES.includes(latest.status)
        && humanGateStateAllowsAnswer(latest.gate_state)
      ) {
        const previous = parsedObject(latest.payload_json);
        if (previous.prompt !== prompt) {
          db.prepare("UPDATE jobs SET payload_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ ...previous, prompt, questions: [prompt], push_warnings: state.pushWarnings || [] }), now(), latest.id);
          // The operator must answer the warnings now shown, not the prompt
          // they read before: an answer to the old generation is refused.
          reviseOpenHumanGateGeneration(latest.id);
        }
        return {
          ok: true,
          jobId: Number(latest.id),
          workItemId: Number(latest.work_item_id),
          reused: true,
        };
      }
      const result = parsedObject(latest.result_json);
      if (latest.status === "canceled" && result.declined === true) {
        return {
          ok: false,
          reason: "previously_declined",
          jobId: Number(latest.id),
          workItemId: Number(latest.work_item_id),
        };
      }
    }

    const payload = {
      subtype: PUSH_OFFER_SUBTYPE,
      question_kind: "push_offer",
      choices: WORK_ITEM_QUESTION_CHOICE_IDS.push_offer,
      remote,
      push_branch: branch,
      push_head_hash: headHash,
      ...(subRepositoryTargets.length || latest ? { sub_repository_targets: subRepositoryTargets } : {}),
      target_branch: String(state.targetBranch || branch),
      ahead_count: aheadCount,
      merged_count: mergedCount,
      working_tree_dirty: Boolean(String(state.workingTreeStatus || "").trim()),
      unmerged_wis: (Array.isArray(state.unmergedWIs) ? state.unmergedWIs : [])
        .slice(0, 10)
        .map((item) => ({
          wi_id: item.wiId ?? item.wi_id ?? null,
          title: String(item.title || "").slice(0, 120),
          branch: String(item.branchName || item.branch || "").slice(0, 120),
      })),
      push_warnings: state.pushWarnings || [],
      prompt,
      questions: [prompt],
      created_by: createdBy,
    };

    // One standing offer per target (Mason, 2026-11-19): when more work
    // merges, the open offer is brought up to date in place rather than
    // closed and asked again, so each merge is not a new prompt on the phone.
    // The generation moves, so an answer to the earlier contents is refused.
    const title = `Push ${countText} to ${remote}/${branch}`;
    if (latest && OPEN_GATE_STATUSES.includes(latest.status) && humanGateStateAllowsAnswer(latest.gate_state)) {
      const previous = parsedObject(latest.payload_json);
      db.prepare("UPDATE jobs SET payload_json = ?, title = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ ...previous, ...payload, created_by: previous.created_by || createdBy }), title, now(), latest.id);
      reviseOpenHumanGateGeneration(latest.id);
      return { ok: true, jobId: Number(latest.id), workItemId: Number(latest.work_item_id), reused: false, refreshed: true };
    }

    cancelOpenPushOfferGatesInTransaction("superseded_by_new_offer");

    const job = createJob({
      work_item_id: workItemId,
      job_type: "human_input",
      title,
      payload_json: JSON.stringify(payload),
    });
    const jobId = Number(job?.id ?? job?.lastInsertRowid ?? job);
    if (!Number.isInteger(jobId) || jobId <= 0) {
      return { ok: false, reason: "job_create_failed" };
    }
    // Straight to waiting_on_human: the scheduler must never lease this into
    // a terminal prompt — the gate is answered out-of-band (phone/CLI).
    forceUpdateJobStatus(jobId, "waiting_on_human");
    return { ok: true, jobId, workItemId, reused: false };
  }), {
    ownerId: `merge-${process.pid}-push-offer-upsert`,
  });
  return outcome.acquired
    ? outcome.result
    : { ok: false, reason: "merge_in_progress" };
}
