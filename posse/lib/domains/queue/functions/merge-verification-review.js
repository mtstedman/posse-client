import { historicalPassingChecks } from "./verification-receipts.js";
import { mergeCheckFailureSummary } from "../../git/functions/merge-failure-diagnostics.js";
import { gateBlockingChecks, gateResultBlocks } from "../../git/functions/merge-check-blocking.js";
// Operator review before auto-merging work whose verification was waived.
//
// A planner test command that already fails before the change (baseline debt,
// recorded on the job by worker/functions/helpers/baseline-test-debt.js)
// cannot show that the change works: the assessor judges the diff, and a
// verification replan swaps in a command that runs but may check something
// else. Live 2026-10-01, WI 168: a risk-5 public-login change planned
// `php tests/api-smoke.php`, which fails on main for unrelated reasons; the
// replan swapped in a UX check that it said "is not evidence of
// database-backed authentication", a fix passed `npm run typecheck`, and
// auto-merge shipped +154 lines of Application.php with no executed backend
// check.
//
// So when a job's planned verification was waived or replaced this way and
// that job is high-risk (risk >= MERGE_REVIEW_MIN_RISK) or touches
// auth/session/security code, automatic merge authorization stops. A
// merge_verification_review gate keeps the work item in pending_review,
// visible to the bridge gate list, and names the replaced verification and
// why. "pass" lets the next automatic merge (or the approving review) merge
// it; "fail" sends the work item back through the review-rejection requeue
// with the operator's feedback (worker/functions/execution/
// merge-verification-answer.js), and the gate stops holding: the reworked
// work item is reviewed again with a new gate. The gate belongs to the
// completed work item, like a push offer: it does not reopen the work item or
// hold the run, and the merge retires it.
//
// Waived: a dev/fix job carries a baseline-debt record (its planned command
// failed before it changed anything). Replaced: a replan that carried
// baseline debt planned dev/fix jobs with a different test command. A fix
// continues the verification of the job it fixes, so the fix chain below a
// waived or replaced job counts as waived or replaced too. Only delivered
// jobs count -- what the merge ships: a succeeded (or accepted) job, or one
// whose commit is on the branch (a failed job a fix completed or a replan
// built on). Canceled or failed work that committed nothing does not, nor
// does canceled work at all: a job a rebuild or review rejection superseded
// (_superseded_by_replan) committed to a branch that was deleted, and a
// replan's cancel drops the job from the plan.
// Sensitive scope is a simple word match on those jobs only: a planned path
// or risk tag contains a SENSITIVE_SCOPE_TERMS word (paths split at
// separators, dots, dashes, underscores and camelCase). Sibling jobs whose
// own verification ran are not this gate's concern.

import { getDb } from "../../../shared/storage/functions/index.js";
import {
  MERGE_FAILURE_RECOVERY_REVIEW_TYPE,
  MERGE_FAILURE_KINDS,
  MERGE_VERIFICATION_REVIEW_TYPE,
  humanInputChoicesForReviewType,
  mergeFailureRecoveryChoices,
} from "../../../catalog/human-input.js";
import {
  BASELINE_TEST_DEBT_PAYLOAD_KEY,
  MERGE_CHECK_FAILURE_KINDS,
  MERGE_GATE_PROMPT_LINE_CHARS,
  MERGE_GATE_STORED_BLOCKING_CHECKS,
  MERGE_GATE_STORED_RESULTS,
  MERGE_REVIEW_REFRESH_AUDIT_LIMIT,
  MERGE_TARGET_COMPARISON_OUTCOMES,
  MERGE_TARGET_DEBT_OUTCOMES,
} from "../../../catalog/verification.js";
import { now, runImmediateTransaction } from "./common.js";
import { parseJobPayload } from "./payload.js";
import { TERMINAL_JOB_STATUSES, DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";

export const MERGE_REVIEW_MIN_RISK = 4;
// Gate payload key set when "fail" requeued the work item: that answer was
// spent on the rejection and no longer holds the reworked work item.
export const MERGE_VERIFICATION_REJECTION_KEY = "rejection_requeue";
export const MERGE_FAILURE_RECOVERY_KEY = "merge_failure_recovery";

const IMPLEMENTATION_JOB_TYPES = DEV_ROLE_JOB_TYPES;
const SCOPE_FIELDS = Object.freeze(["files_to_modify", "files_to_create", "files_to_delete", "create_roots"]);
export const SENSITIVE_SCOPE_TERMS = Object.freeze([
  "auth", "authn", "authz", "authenticate", "authentication", "authorization", "authorize",
  "login", "logout", "signin", "signon", "signup", "sso",
  "session", "sessions", "cookie", "cookies",
  "password", "passwords", "passwd", "credential", "credentials",
  "oauth", "jwt", "csrf", "xsrf",
  "permission", "permissions", "acl", "rbac",
  "security", "secret", "secrets", "crypto",
]);
const SENSITIVE_SCOPE_TERM_SET = new Set(SENSITIVE_SCOPE_TERMS);

export function isMergeVerificationReviewJob(job) {
  return job?.job_type === "human_input"
    && parseJobPayload(job).review_type === MERGE_VERIFICATION_REVIEW_TYPE;
}

/** A merge-failure recovery gate: the dedicated type, or one opened before it existed. */
export function isMergeFailureRecoveryPayload(payload = {}) {
  return payload?.review_type === MERGE_FAILURE_RECOVERY_REVIEW_TYPE
    || (payload?.review_type === MERGE_VERIFICATION_REVIEW_TYPE && !!payload?.[MERGE_FAILURE_RECOVERY_KEY]);
}

/** The open or resolving merge-failure recovery gate of a work item, or null. */
export function activeMergeFailureRecoveryGateId(workItemId, db = getDb()) {
  const row = db.prepare(`
    SELECT j.id
    FROM jobs j
    JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.work_item_id = ?
      AND j.job_type = 'human_input'
      AND hg.gate_state IN ('open', 'resolving')
      AND CASE WHEN json_valid(j.payload_json)
        THEN json_extract(j.payload_json, '$.${MERGE_FAILURE_RECOVERY_KEY}') IS NOT NULL
        ELSE 0 END
    ORDER BY j.id DESC
    LIMIT 1
  `).get(workItemId);
  return row ? Number(row.id) : null;
}

/**
 * The work item's last merge-failure recovery gate answered send_back, as
 * { gate_job_id, recovery } with the failure it recorded, or null. A new
 * gate compares itself with it to see whether the rework changed anything.
 */
export function lastSentBackMergeFailureRecovery(workItemId, db = getDb()) {
  const row = db.prepare(`
    SELECT j.id, j.payload_json
    FROM jobs j
    JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.work_item_id = ?
      AND j.job_type = 'human_input'
      AND hg.gate_state = 'resolved'
      AND hg.resolution_action = 'send_back'
      AND CASE WHEN json_valid(j.payload_json)
        THEN json_extract(j.payload_json, '$.${MERGE_FAILURE_RECOVERY_KEY}') IS NOT NULL
        ELSE 0 END
    ORDER BY j.id DESC
    LIMIT 1
  `).get(workItemId);
  const recovery = row ? parseJobPayload(row)?.[MERGE_FAILURE_RECOVERY_KEY] : null;
  return recovery ? { gate_job_id: Number(row.id), recovery } : null;
}

// The checks that closed the gate, as that gate decided (its stamped
// decision, debt setting included): failed, or made unrunnable by the change.
// Any other check that could not run, or that timed out, was advisory.
const failingCheckNames = (integrationGate) => gateBlockingChecks(integrationGate)
  .map((check) => String(check.name || "required check")).sort();

// Sent back, reworked and merged again onto the same candidate with the same
// checks failing: nothing the rework did reached the failure (wowiekowie WI
// 224, gates 2931 and 2934). The candidate is the main tree and the nested
// checkouts mounted beside it: a rework of an ignored library changes only
// the latter. Null when anything changed.
const mountedInputs = (gate) => JSON.stringify(Array.isArray(gate?.sub_repositories) ? gate.sub_repositories : []);

function mergeRecoveryNoProgress(sentBack, integrationGate, failureKind) {
  const prior = sentBack?.recovery;
  const tree = integrationGate?.candidate_tree;
  if (failureKind !== MERGE_FAILURE_KINDS.INTEGRATION_TEST || !tree
    || prior?.failure_kind !== MERGE_FAILURE_KINDS.INTEGRATION_TEST || prior.integration_gate?.candidate_tree !== tree
    || mountedInputs(prior.integration_gate) !== mountedInputs(integrationGate)) return null;
  const failing = failingCheckNames(integrationGate);
  if (JSON.stringify(failing) !== JSON.stringify(failingCheckNames(prior.integration_gate))) return null;
  return { since_gate_job_id: sentBack.gate_job_id, candidate_tree: tree, failing_checks: failing };
}

/** The higher of the planner's risk and the execution policy's risk score. */
export function jobRiskScore(job) {
  const payload = parseJobPayload(job);
  const scores = [payload.risk, payload._execution_policy?.risk_score, payload.planner_risk_score]
    .map(Number)
    .filter(Number.isFinite);
  return scores.length > 0 ? Math.max(...scores) : 0;
}

function scopeWords(value) {
  return String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Sensitive words in the planned scope and risk tags of the given jobs. */
export function sensitiveScopeTerms(jobs = []) {
  const terms = new Set();
  for (const job of jobs) {
    const payload = parseJobPayload(job);
    const values = [
      ...SCOPE_FIELDS.flatMap((field) => (Array.isArray(payload[field]) ? payload[field] : [])),
      ...(Array.isArray(payload.risk_tags) ? payload.risk_tags : []),
      ...(Array.isArray(payload._execution_policy?.risk_tags) ? payload._execution_policy.risk_tags : []),
    ];
    for (const value of values) {
      for (const word of scopeWords(value)) {
        if (SENSITIVE_SCOPE_TERM_SET.has(word)) terms.add(word);
      }
    }
  }
  return [...terms].sort();
}

function plannedTestCommand(job) {
  const command = parseJobPayload(job).test_command;
  return typeof command === "string" && command.trim() ? command.trim() : null;
}

/** Jobs of the work item with a committed attempt: their changes are on the branch. */
export function committedJobIdsForWorkItem(workItemId) {
  return getDb().prepare(`
    SELECT DISTINCT a.job_id
    FROM job_attempts a
    JOIN jobs j ON j.id = a.job_id
    WHERE j.work_item_id = ?
      AND a.commit_hash IS NOT NULL
      AND TRIM(a.commit_hash) != ''
  `).all(workItemId).map((row) => Number(row.job_id));
}

/**
 * Whether the work item's automatic merge needs operator review: a delivered
 * job's planned verification was waived or replaced because of baseline debt,
 * and such a job is high-risk or security-sensitive. Pure over `jobs` (the
 * work item's job rows) and `committedJobIds` (committedJobIdsForWorkItem);
 * without the latter only succeeded jobs count as delivered.
 */
export function mergeVerificationReviewRequirement(jobs = [], { committedJobIds = [] } = {}) {
  const implementationJobs = jobs.filter((job) => IMPLEMENTATION_JOB_TYPES.has(job?.job_type));
  const committed = new Set([...(committedJobIds || [])].map(Number));
  const delivered = (job) => (
    job.status !== "canceled"
    && !parseJobPayload(job)._superseded_by_replan
    && (job.status === "succeeded" || committed.has(Number(job.id)))
  );
  const fixesOf = new Map();
  for (const job of implementationJobs) {
    if (job.job_type !== "fix" || job.parent_job_id == null) continue;
    const parentId = Number(job.parent_job_id);
    if (!fixesOf.has(parentId)) fixesOf.set(parentId, []);
    fixesOf.get(parentId).push(job);
  }
  // The job and the fixes below it, delivered ones only, in id order.
  const deliveredLineage = (root) => {
    const lineage = [];
    const seen = new Set();
    const pending = [root];
    while (pending.length > 0) {
      const job = pending.shift();
      if (seen.has(Number(job.id))) continue;
      seen.add(Number(job.id));
      if (delivered(job)) lineage.push(job);
      pending.push(...(fixesOf.get(Number(job.id)) || []));
    }
    return lineage.sort((a, b) => Number(a.id) - Number(b.id));
  };

  const waivers = [];
  const waivedIds = new Set();
  for (const root of implementationJobs) {
    const debt = parseJobPayload(root)[BASELINE_TEST_DEBT_PAYLOAD_KEY];
    if (!debt || typeof debt !== "object" || !String(debt.command || "").trim()) continue;
    for (const job of deliveredLineage(root)) {
      if (waivedIds.has(Number(job.id))) continue;
      waivedIds.add(Number(job.id));
      waivers.push({
        job_id: Number(job.id),
        job_type: job.job_type,
        title: String(job.title || "").slice(0, 160),
        risk: jobRiskScore(job),
        command: String(debt.command).trim(),
        cwd_relative: debt.cwd_relative || null,
        failure_fingerprint: debt.failure_fingerprint || null,
        exit_code: debt.exit_code ?? null,
      });
    }
  }
  waivers.sort((a, b) => a.job_id - b.job_id);
  const replacements = [];
  for (const replan of jobs.filter((job) => job?.job_type === "plan")) {
    const debts = parseJobPayload(replan).baseline_test_debt;
    if (!Array.isArray(debts) || debts.length === 0) continue;
    const replacedCommands = [...new Set(debts.map((debt) => String(debt?.command || "").trim()).filter(Boolean))];
    if (replacedCommands.length === 0) continue;
    const seen = new Set();
    const replacementJobs = implementationJobs
      .filter((job) => Number(job.parent_job_id) === Number(replan.id))
      .filter((job) => !replacedCommands.includes(plannedTestCommand(job)))
      .flatMap(deliveredLineage)
      .filter((job) => !seen.has(Number(job.id)) && seen.add(Number(job.id)));
    if (replacementJobs.length === 0) continue;
    replacements.push({
      replan_job_id: Number(replan.id),
      replaced_commands: replacedCommands,
      jobs: replacementJobs.map((job) => ({
        job_id: Number(job.id),
        title: String(job.title || "").slice(0, 160),
        risk: jobRiskScore(job),
        test_command: plannedTestCommand(job),
      })),
    });
  }
  const affected = [...waivers, ...replacements.flatMap((entry) => entry.jobs)];
  if (affected.length === 0) return { required: false, waivers, replacements, triggers: [], waivedJobIds: [] };

  const affectedIds = new Set(affected.map((entry) => entry.job_id));
  const triggers = [];
  const riskiest = affected.reduce((top, entry) => (entry.risk > top.risk ? entry : top), affected[0]);
  if (riskiest.risk >= MERGE_REVIEW_MIN_RISK) {
    triggers.push({ kind: "risk", risk: riskiest.risk, job_id: riskiest.job_id });
  }
  const terms = sensitiveScopeTerms(implementationJobs.filter((job) => affectedIds.has(Number(job.id))));
  if (terms.length > 0) triggers.push({ kind: "sensitive_scope", terms });
  return {
    required: triggers.length > 0,
    waivers,
    replacements,
    triggers,
    waivedJobIds: [...affectedIds].sort((a, b) => a - b),
  };
}

function commandList(commands) {
  return commands.map((command) => `\`${command}\``).join(", ");
}

function passingCheckDescription(check) {
  const paths = Array.isArray(check.unit_test_paths) ? check.unit_test_paths : [];
  const scoped = check.scope_limited === true || paths.length > 0;
  const count = check.test_counts?.total;
  const details = [Number.isFinite(count) ? `${count} tests` : null,
    check.job_id ? `job #${check.job_id}` : null].filter(Boolean).join(", ");
  const selected = paths.slice(0, 4).map(file => `\`${file}\``).join(", ")
    + (paths.length > 4 ? ` and ${paths.length - 4} more` : "");
  return scoped
    ? `Selected tests for planned \`${check.command}\`${details ? ` (${details})` : ""}: ${selected || "file selection unavailable"}. Full-suite coverage is not established by this receipt.`
    : `\`${check.execution_command || check.command}\`${details ? ` (${details})` : ""}.`;
}

/**
 * Operator-facing note: which verification was replaced or waived, what did
 * pass on the commit being merged, and why review is needed. `passedChecks`
 * are passing post-change receipts on that commit (verification-receipts.js).
 */
export function mergeVerificationReviewNote(requirement, { passedChecks = [], repairChecks = [], candidateCommit = null } = {}) {
  const reasons = (requirement.triggers || []).map(trigger => trigger.kind === "risk"
    ? `risk ${trigger.risk} on job #${trigger.job_id} (review at ${MERGE_REVIEW_MIN_RISK}+)`
    : `auth/session/security-sensitive scope (${trigger.terms.join(", ")})`);
  const lines = reasons.length ? [`Review required: ${reasons.join("; ")}.`] : [];
  const byCommand = new Map();
  for (const waiver of requirement.waivers || []) {
    if (!byCommand.has(waiver.command)) byCommand.set(waiver.command, []);
    byCommand.get(waiver.command).push(waiver);
  }
  for (const [command, entries] of byCommand) {
    const exit = entries.find(entry => entry.exit_code != null)?.exit_code;
    lines.push(`Historical baseline failure: \`${command}\` (jobs ${entries.map(entry => `#${entry.job_id}`).join(", ")}${exit != null ? `; exit ${exit}` : ""}).`);
  }
  for (const replacement of requirement.replacements || []) {
    const replacedBy = replacement.jobs
      .map(entry => `${entry.test_command ? `\`${entry.test_command}\`` : "no test command"} (#${entry.job_id}, risk ${entry.risk})`).join(", ");
    lines.push(`Replan #${replacement.replan_job_id} replaced ${commandList(replacement.replaced_commands)} with ${replacedBy}.`);
  }
  const passed = passedChecks.filter(check => check?.status === "passed" && check.command);
  const currentCommits = new Set([candidateCommit, ...passed.map(check => check.commit_hash)].filter(Boolean));
  for (const check of passed.slice(0, 4)) {
    lines.push(`Passed at candidate ${String(check.commit_hash || "").slice(0, 12)}: ${passingCheckDescription(check)}`);
  }
  if (!passed.length) lines.push("No passing check is recorded for the exact commit being merged.");
  for (const check of repairChecks.filter(check => !currentCommits.has(check.commit_hash)).slice(0, 4)) {
    lines.push(`Earlier pass at ${String(check.commit_hash || "").slice(0, 12)}: ${passingCheckDescription(check)} This does not verify the current candidate.`);
  }
  return lines.join("\n");
}

/**
 * The newest review gate for the work item with its contract state, or null.
 * `approved` means answered pass and covering every job in `waivedJobIds`.
 */
export function mergeVerificationReviewGateState(workItemId, { waivedJobIds = null } = {}) {
  const row = getDb().prepare(`
    SELECT j.id, j.status, j.payload_json, hg.gate_state, hg.resolution_action
    FROM jobs j
    LEFT JOIN human_gates hg ON hg.gate_job_id = j.id
    WHERE j.work_item_id = ?
      AND j.job_type = 'human_input'
      AND CASE WHEN json_valid(j.payload_json)
        THEN json_extract(j.payload_json, '$.review_type')
        ELSE NULL END = ?
    ORDER BY j.id DESC
    LIMIT 1
  `).get(workItemId, MERGE_VERIFICATION_REVIEW_TYPE);
  if (!row) return null;
  const payload = parseJobPayload(row);
  const gateState = row.gate_state || null;
  const open = ["open", "resolving"].includes(gateState) || (gateState == null && !TERMINAL_JOB_STATUSES.includes(row.status));
  const passed = gateState === "resolved" && row.resolution_action === "pass";
  const requeued = !!payload[MERGE_VERIFICATION_REJECTION_KEY];
  const covered = new Set((payload.waived_job_ids || []).map(Number));
  const coversAll = !Array.isArray(waivedJobIds) || waivedJobIds.every((id) => covered.has(Number(id)));
  return {
    gate_job_id: Number(row.id),
    status: row.status,
    gate_state: gateState,
    resolution_action: row.resolution_action || null,
    open,
    requeued,
    approved: passed && coversAll,
    reviewed_branch_head: payload.reviewed_branch_head || null,
    // Open, or answered with anything but pass that did not send the work
    // item back (a fail from before rejections requeued): the operator still
    // owns it. A fail that requeued is spent; the reworked work item gets a
    // new gate.
    holds: open || (gateState === "resolved" && row.resolution_action !== "pass" && !requeued),
  };
}

/** An approval only covers the reviewed branch and its recorded debt checks. */
export function mergeVerificationDebtWaiver(workItemId, branchHead) {
  const state = mergeVerificationReviewGateState(workItemId);
  if (!state?.approved || !/^[0-9a-f]{40}$/i.test(String(branchHead || ""))
    || state.reviewed_branch_head !== branchHead) return null;
  const gate = getDb().prepare("SELECT payload_json FROM jobs WHERE id = ?").get(state.gate_job_id);
  const payload = parseJobPayload(gate);
  let entries = Array.isArray(payload.waived_verifications) ? payload.waived_verifications : [];
  if (entries.length === 0) {
    const ids = (payload.waived_job_ids || []).map(Number).filter(Number.isInteger);
    if (ids.length === 0) return null;
    const jobs = getDb().prepare(`SELECT id, payload_json FROM jobs WHERE work_item_id = ?`).all(workItemId);
    entries = jobs.filter((job) => ids.includes(Number(job.id))).map((job) =>
      parseJobPayload(job)[BASELINE_TEST_DEBT_PAYLOAD_KEY]).filter(Boolean);
  }
  const checks = entries.map((entry) => ({
    command: String(entry.command || "").trim(),
    cwd_relative: entry.cwd_relative || null,
  })).filter((entry) => entry.command);
  return checks.length ? { gate_job_id: state.gate_job_id, branch_head: branchHead, checks } : null;
}

export function mergeVerificationDebtWaiverCovers(waiver, candidateTests) {
  if (!waiver || candidateTests?.source !== "job_test_command" || !Array.isArray(candidateTests.results)) return false;
  return candidateTests.results.every((result) => !gateResultBlocks(result, candidateTests) || (
    MERGE_TARGET_DEBT_OUTCOMES.includes(result.target_debt_classification?.outcome)
    && waiver.checks.some((check) => check.command === result.test?.name
      && check.cwd_relative === (result.cwd_relative || null))
  ));
}

/**
 * Carry an approval across a close-out refresh that replayed the reviewed
 * commits onto the target without resolving any content (merge.js reports
 * contentPreserving): the operator reviewed exactly this change. Compare-and-
 * set on the reviewed head, so a concurrent answer or rebind wins, and keep a
 * bounded audit of each rebind on the gate.
 */
export function rebindMergeVerificationReviewAfterRefresh(workItemId, {
  gateJobId,
  fromHead,
  toHead,
  targetHead = null,
} = {}) {
  const sha = /^[0-9a-f]{40}$/i;
  if (!sha.test(String(fromHead || "")) || !sha.test(String(toHead || ""))) return { ok: false, reason: "invalid_head" };
  const db = getDb();
  return runImmediateTransaction(db, () => {
    const state = mergeVerificationReviewGateState(workItemId);
    if (!state?.approved || state.gate_job_id !== Number(gateJobId)) return { ok: false, reason: "approval_changed" };
    const row = db.prepare("SELECT payload_json FROM jobs WHERE id = ?").get(Number(gateJobId));
    const payload = parseJobPayload(row);
    if (payload.reviewed_branch_head !== fromHead) return { ok: false, reason: "reviewed_head_changed" };
    const refresh = { from_head: fromHead, to_head: toHead, target_head: targetHead || null, rebound_at: now() };
    const refreshes = [...(Array.isArray(payload.reviewed_branch_refreshes) ? payload.reviewed_branch_refreshes : []), refresh]
      .slice(-MERGE_REVIEW_REFRESH_AUDIT_LIMIT);
    const updated = db.prepare("UPDATE jobs SET payload_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ ...payload, reviewed_branch_head: toHead, reviewed_branch_refreshes: refreshes }), now(), Number(gateJobId));
    return updated.changes === 1 ? { ok: true, gate_job_id: Number(gateJobId), ...refresh } : { ok: false, reason: "gate_update_failed" };
  });
}

/** Cheap candidate filter: an unapproved review gate already holds this work item. */
export function mergeVerificationReviewHoldsAutoMerge(workItemId) {
  return mergeVerificationReviewGateState(workItemId)?.holds === true;
}

/** createJob() arguments for the review gate of a work item. */
export function mergeVerificationReviewGateJobSpec(workItem, requirement, { passedChecks = [], openedBranchHead = null } = {}) {
  // The branch commit the operator is shown; a pass binds this commit, not
  // whatever the branch points at when the answer arrives.
  const openedHead = /^[0-9a-f]{40}$/i.test(String(openedBranchHead || "")) ? String(openedBranchHead) : null;
  const repairChecks = historicalPassingChecks(workItem.id, (requirement.waivers || []).map(entry => entry.command));
  const note = mergeVerificationReviewNote(requirement, { passedChecks, repairChecks, candidateCommit: openedHead });
  const label = `WI#${workItem.id}${workItem.title ? ` "${String(workItem.title).slice(0, 80)}"` : ""}`;
  const question = [
    `Automatic merge of ${label} stopped for review.`,
    note,
    "Pass: approve this merge. Fail with feedback: return the work for fixes and another review.",
  ].join("\n\n");
  return {
    work_item_id: workItem.id,
    job_type: "human_input",
    title: `Review merge: WI#${workItem.id} historical verification risk`.slice(0, 160),
    priority: "high",
    max_attempts: 1,
    payload_json: JSON.stringify({
      review_type: MERGE_VERIFICATION_REVIEW_TYPE,
      choices: humanInputChoicesForReviewType(MERGE_VERIFICATION_REVIEW_TYPE),
      questions: [question],
      prompt: question,
      context: note,
      branch_name: workItem.branch_name || null,
      ...(openedHead ? { opened_branch_head: openedHead } : {}),
      waived_job_ids: requirement.waivedJobIds,
      waived_verifications: requirement.waivers,
      repair_checks: repairChecks,
      replaced_verifications: requirement.replacements,
      review_triggers: requirement.triggers,
      ...(passedChecks.length > 0 ? { passed_checks: passedChecks.slice(0, 10) } : {}),
    }),
  };
}

/** A durable operator decision after Git rejected an automatic/manual merge. */
export function mergeFailureRecoveryGateJobSpec(workItem, {
  message = null,
  targetBranch = null,
  targetHead = null,
  integrationGate = null,
  failureKind = MERGE_FAILURE_KINDS.UNKNOWN,
  retryCount = 0,
  previousFailures = [],
  dirtyFiles = [],
  repairProvenance = null,
  allowWaive = null,
  sentBack = null,
} = {}) {
  const label = `WI#${workItem.id}${workItem.title ? ` "${String(workItem.title).slice(0, 80)}"` : ""}`;
  const detail = String(message || "Git could not merge the work-item branch").trim().slice(0, 1000);
  const noProgress = mergeRecoveryNoProgress(sentBack, integrationGate, failureKind);
  const choices = mergeFailureRecoveryChoices({ integrationGate, allowWaive });
  const canWaive = choices.includes("waive_tests");
  const failingNames = noProgress?.failing_checks.join(", ").slice(0, MERGE_GATE_PROMPT_LINE_CHARS);
  const checkLine = (result) => `${result.owner_job_id ? `Job #${result.owner_job_id} — ` : ""}${String(result.test?.name || result.test?.id || "required check").slice(0, 300)}: ${mergeCheckFailureSummary(result)}`;
  const blocking = (integrationGate?.results || []).filter((result) => gateResultBlocks(result, integrationGate));
  // Stored evidence keeps a bounded number of results, blockers first; any
  // blocker past that cap is still named, so the operator sees every check
  // a waiver would cover.
  const blockingChecks = gateBlockingChecks(integrationGate);
  const shown = new Set(blocking.map((result) => String(result.test?.name || result.test?.id || "")));
  const unshown = blockingChecks.filter((check) => !shown.has(String(check.name || "")));
  const unnamed = Number(integrationGate?.blocking_checks_truncated) || 0;
  const failedChecks = [
    ...blocking.map(checkLine),
    ...(unshown.length || unnamed ? [`${unshown.length + unnamed} more blocking ${unshown.length + unnamed === 1 ? "check is" : "checks are"} not shown (stored evidence keeps ${MERGE_GATE_STORED_RESULTS} results)${unshown.length ? `: ${unshown.map((check) => check.name).join(", ").slice(0, MERGE_GATE_PROMPT_LINE_CHARS)}` : ""}${unnamed ? `; ${unnamed} unnamed past the ${MERGE_GATE_STORED_BLOCKING_CHECKS}-check limit` : ""}.`] : []),
  ];
  // Timed out or could not run: recorded on the merge, never what closed it.
  const advisoryChecks = (integrationGate?.results || []).filter((result) => result && result.ok !== true && !blocking.includes(result))
    .map((result) => `Not blocking (${result.status === "timed_out" ? "timed out, treated as a flake"
      : result.failure_kind === MERGE_CHECK_FAILURE_KINDS.SIGNAL ? "ended on a signal, merges unverified"
        : result.status === "failed" ? `${result.target_debt_classification?.outcome || "target debt"} on the target, proceeds as debt`
          : "could not run, merges unverified"}): ${checkLine(result)}`);
  const attribution = blocking
    .map((result) => {
      const debt = result.target_debt_classification;
      const check = result.test?.name || result.test?.id || "required check";
      if (!debt) return `${check}: target comparison unavailable.`;
      if (MERGE_TARGET_DEBT_OUTCOMES.includes(debt.outcome)) {
        const source = debt.introducer?.work_item_id
          ? `introduced by WI#${debt.introducer.work_item_id} at ${String(debt.introducer.commit || "").slice(0, 12)}`
          : "introducer not identified";
        return `${check}: ${debt.outcome}; ${source}; target is red.`;
      }
      if (debt.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.REGRESSION) return `${check}: target passed; candidate failed.`;
      return `${check}: ${debt.outcome || "unverified"}${debt.reason ? ` (${debt.reason})` : ""}.`;
    });
  const question = [
    `${failureKind === MERGE_FAILURE_KINDS.INTEGRATION_TEST ? "Merge candidate checks for" : "Merge of"} ${label}${targetBranch ? ` into ${targetBranch}` : ""} failed${blockingChecks.length ? ` (${blockingChecks.length + unnamed} ${blockingChecks.length + unnamed === 1 ? "check" : "checks"})` : ""}.`,
    noProgress ? `No progress since gate #${noProgress.since_gate_job_id} sent it back: the candidate tree is unchanged${failingNames ? ` and ${failingNames} still fail` : ""}. A merge retry reruns them on the same tree, which helps only if they are flaky; another send_back needs a rework that changes what they test${canWaive ? ", or waive_tests" : ""}.` : null,
    "merge: retry checks and merge. send_back: return for fixes. commit: save dirty work; branch edits require validation.",
    canWaive ? "waive_tests: merge despite the recorded failing checks." : null,
    "Leave unanswered to defer. See failure details below.",
  ].filter(Boolean).join("\n\n");
  const context = [
    ...(failedChecks.length ? failedChecks : [detail]),
    ...attribution,
    ...advisoryChecks,
    dirtyFiles.length ? `Uncommitted files: ${dirtyFiles.join(", ")}` : null,
  ].filter(Boolean).join("\n\n");
  return {
    work_item_id: workItem.id,
    job_type: "human_input",
    title: `Recover failed merge: WI#${workItem.id}`.slice(0, 160),
    priority: "high",
    max_attempts: 1,
    payload_json: JSON.stringify({
      review_type: MERGE_FAILURE_RECOVERY_REVIEW_TYPE,
      choices,
      questions: [question],
      prompt: question,
      context,
      attribution_summary: attribution,
      branch_name: workItem.branch_name || null,
      waived_job_ids: [],
      [MERGE_FAILURE_RECOVERY_KEY]: {
        failed_at: new Date().toISOString(),
        target_branch: targetBranch || null,
        target_head: targetHead || integrationGate?.target_head || null,
        failure_kind: failureKind,
        dirty_files: dirtyFiles,
        repair_provenance: repairProvenance,
        retry_count: retryCount,
        previous_failures: previousFailures.slice(-3),
        message: detail,
        integration_gate: integrationGate,
        ...(noProgress ? { no_progress: noProgress } : {}),
      },
    }),
  };
}
