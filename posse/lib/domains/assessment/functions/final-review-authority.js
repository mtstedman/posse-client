import { compactTestFailureOutput, testReceiptDiagnosticPaths } from "../../worker/functions/helpers/test-receipt-evidence.js";
import { unresolvedScopeRequests } from "../../queue/functions/scope-expansion.js";
import { emptyMaterializedPathsForJob } from "../../handoff/functions/helpers/file-materialization.js";
import { getTestStrictness } from "../../settings/functions/test-strictness.js";
// A final review authorizes the scoped bytes, named read dependencies, and
// task contract it saw.
// Persist this identity before review; committing those bytes does not change it.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gitExecAsync, gitExecBufferAsync } from "../../git/functions/utils.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { reviewContractEntries } from "../../queue/functions/payload.js";
import { FINAL_REVIEW_MAX_UNRESOLVED_ROUNDS, FINAL_REVIEW_OBSERVATIONS, FINAL_REVIEW_REVIEW_MODES, FINAL_REVIEW_SCOPE_FIELDS } from "../../../catalog/final-review.js";
import { finalReviewResultsForAttempt, finalReviewReviewsRemaining } from "./final-review-result.js";
import { finalReviewScope } from "./final-review-snapshot.js";
import { finalReviewFindingCorrection } from "./final-review-boundaries.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
// In-process authority cannot be manufactured by a model's JSON response.
// Recovered jobs obtain a fresh authorization by verifying the durable review.
const acceptedPasses = new WeakMap();
export function isAuthoritativeFinalReviewPass(job, verdict) {
  return verdict?.verdict === "pass" && acceptedPasses.get(verdict) === job.id;
}

function reviewContract(payload) {
  return { ...Object.fromEntries(reviewContractEntries(payload)),
    unresolved_scope_requests: unresolvedScopeRequests(payload) };
}

export function finalReviewContractIdentity(cwd, payload) {
  return digest(JSON.stringify({ contract: reviewContract(payload), test_strictness: getTestStrictness({ projectDir: cwd }) }));
}

// Only the parked conversation may carry over across new grants. The verdict
// and its verification evidence remain bound to the full current contract.
export function reviewerSessionContract(cwd, payload) {
  const { unresolved_scope_requests: unresolved, ...requirements } = reviewContract(payload);
  const scope = {};
  for (const field of FINAL_REVIEW_SCOPE_FIELDS) {
    scope[field] = new Set(requirements[field] || []);
    delete requirements[field];
  }
  const identity = digest(JSON.stringify({ requirements, test_strictness: getTestStrictness({ projectDir: cwd }) }));
  return { identity, scope, unresolved };
}

// null means a fresh reviewer is required. Compare each permission separately
// so moving a path from modify to delete cannot masquerade as an expansion.
export function reviewerScopeAdditions(previous, current) {
  if (previous.identity !== current.identity) return null;
  const additions = {};
  for (const field of FINAL_REVIEW_SCOPE_FIELDS) {
    const before = previous.scope[field];
    const after = current.scope[field];
    for (const path of before) if (!after.has(path)) return null;
    additions[field] = [...after].filter(path => !before.has(path));
  }
  // A previously unrestricted review covers the whole workspace. Switching
  // it to a finite list narrows that scope.
  if (FINAL_REVIEW_SCOPE_FIELDS.every(field => !previous.scope[field].size)
      && FINAL_REVIEW_SCOPE_FIELDS.some(field => current.scope[field].size)) return null;
  const remaining = previous.unresolved.filter(({ path }) =>
    !current.scope.files_to_modify.has(path) && !current.scope.files_to_create.has(path));
  if (JSON.stringify(remaining) !== JSON.stringify(current.unresolved)) return null;
  return additions;
}

export async function finalReviewIdentity(cwd, payload, { jobId = null, commit = null } = {}) {
  return (await finalReviewIdentityEvidence(cwd, payload, { jobId, commit })).identity;
}

// Commit contents are immutable: one PASS wrap-up asks for the same
// commit-mode identity several times, so the blob-derived states for one
// (cwd, commit, plan base, contract, read list) are kept. Live states never are.
const COMMIT_STATES_MEMO_LIMIT = 64;
const commitStatesMemo = new Map();

function rememberCommitStates(key, evidence) {
  if (commitStatesMemo.size >= COMMIT_STATES_MEMO_LIMIT) commitStatesMemo.delete(commitStatesMemo.keys().next().value);
  commitStatesMemo.set(key, evidence);
}

function blobModeState(mode) {
  return mode === "120000" ? "symlink" : mode === "100755" ? 0o111 : 0;
}

// Digests of pinned blobs (`<rev>:<path>`), read with one `cat-file --batch`:
// `<sha> blob <size>\n<bytes>\n` per name, in input order.
async function blobDigests(cwd, specs) {
  const digests = new Map();
  // A name containing a newline cannot be framed as a batch line.
  const batch = specs.filter((spec) => !spec.includes("\n"));
  if (batch.length > 0) {
    const out = await gitExecBufferAsync(["cat-file", "--batch"], cwd, { input: `${batch.join("\n")}\n` });
    let offset = 0;
    for (const spec of batch) {
      const end = out.indexOf(0x0a, offset);
      const match = end < 0 ? null : out.subarray(offset, end).toString("utf8").match(/^[a-f0-9]+ blob (\d+)$/);
      if (!match) throw new Error(`Unreadable review object ${spec}`);
      const start = end + 1;
      const size = Number(match[1]);
      if (start + size + 1 > out.length) throw new Error(`Truncated review object ${spec}`);
      digests.set(spec, digest(out.subarray(start, start + size)));
      offset = start + size + 1;
    }
  }
  for (const spec of specs) {
    if (spec.includes("\n")) digests.set(spec, digest(await gitExecBufferAsync(["cat-file", "blob", spec], cwd)));
  }
  return digests;
}

export async function finalReviewIdentityEvidence(cwd, payload, { jobId = null, commit = null } = {}) {
  if (commit && !/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("Invalid reviewed commit");
  const contract = reviewContract(payload);
  const readPaths = [...(Array.isArray(payload?.dev_brief?.key_files) ? payload.dev_brief.key_files : []),
    ...(Array.isArray(payload?.tests_to_run) ? payload.tests_to_run : [])]
    .slice(0, 64)
    .map((value) => String(value || "").trim().replace(/\\/g, "/"))
    .filter((value) => value && !path.posix.isAbsolute(value)
      && !value.split("/").some((part) => !part || part === "." || part === ".."));
  // Read-only inputs (key_files, tests_to_run) that the job does not own are
  // pinned to the plan base commit: a sibling's uncommitted or later-committed
  // edit to a shared read path must not change what this job's review bound.
  const planBase = /^[a-f0-9]{40,64}$/.test(String(payload?._plan_base_commit || "")) ? String(payload._plan_base_commit) : null;
  const memoKey = commit ? digest(JSON.stringify({ cwd, commit, planBase, contract, readPaths })) : null;
  const remembered = memoKey ? commitStatesMemo.get(memoKey) : null;
  const evidence = remembered
    ? structuredClone(remembered)
    : await reviewedFileStates(cwd, payload, { jobId, commit, readPaths, planBase });
  if (memoKey && !remembered) rememberCommitStates(memoKey, structuredClone(evidence));
  return { identity: digest(JSON.stringify({ contract, states: evidence.states, test_strictness: getTestStrictness({ projectDir: cwd }) })),
    ...evidence };
}

async function reviewedFileStates(cwd, payload, { jobId, commit, readPaths, planBase }) {
  const placeholders = new Set(commit ? [] : await emptyMaterializedPathsForJob(jobId, payload?.scope_generation ?? payload?._materialization_generation ?? 1, cwd));
  const scope = finalReviewScope(payload);
  const prefix = commit ? String(await gitExecAsync(["rev-parse", "--show-prefix"], cwd)) : "";
  const objects = new Map();
  if (commit) for (const row of String(await gitExecAsync(["ls-tree", "-rz", commit], cwd, { trim: false })).split("\0").filter(Boolean)) {
    const match = row.match(/^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/);
    if (match) objects.set(match[4], { mode: match[1], type: match[2], hash: match[3] });
  }
  const listed = commit ? [...objects.keys()] : String(await gitExecAsync(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd, { trim: false })).split("\0").filter(Boolean);
  const scoped = new Set([...listed.filter((file) => !scope.declared || scope.files.has(file)
    || scope.roots.some((root) => file === root || file.startsWith(`${root}/`))),
  ...scope.files]);
  // Every exact scoped file binds its bytes, regardless of discovery ignores.
  // Explicit read dependencies also bind inputs outside the write scope.
  const files = [...new Set([...scoped, ...readPaths])].sort();
  const root = fs.realpathSync(cwd);
  const readOnly = new Set(readPaths.filter((file) => !scoped.has(file)));
  const baseObjects = new Map();
  if (planBase && readOnly.size > 0) {
    try {
      for (const row of String(await gitExecAsync(["ls-tree", "-rz", planBase, "--", ...readOnly], cwd, { trim: false })).split("\0").filter(Boolean)) {
        const match = row.match(/^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/);
        if (match) baseObjects.set(match[4], { mode: match[1], type: match[2], hash: match[3] });
      }
    } catch { /* unknown base: fall back to the live bytes below */ }
  }
  const basePrefix = planBase && readOnly.size > 0 ? String(await gitExecAsync(["rev-parse", "--show-prefix"], cwd)) : "";
  // Pinned blobs (base-pinned read inputs, and every file in commit mode) are
  // read together after the live states; `pinned` holds [index, spec].
  const pinned = [];
  const states = files.map((file, index) => {
    if (readOnly.has(file) && baseObjects.has(file)) {
      const object = baseObjects.get(file);
      if (object.type !== "blob") return [file, "non_file"];
      pinned.push([index, `${planBase}:${basePrefix}${file}`]);
      return [file, blobModeState(object.mode), null];
    }
    if (commit) {
      const object = objects.get(file);
      if (!object) return [file, null];
      if (object.type !== "blob") return [file, "non_file"];
      pinned.push([index, `${commit}:${prefix}${file}`]);
      return [file, blobModeState(object.mode), null];
    }
    if (placeholders.has(file)) return [file, null];
    const absolute = path.resolve(cwd, file);
    if (!absolute.startsWith(`${path.resolve(cwd)}${path.sep}`)) throw new Error("Review path escapes workspace");
    if (!fs.existsSync(absolute) && !fs.lstatSync(absolute, { throwIfNoEntry: false })) return [file, null];
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return [file, "symlink", digest(fs.readlinkSync(absolute))];
    // A planner's read dependency may name a directory; it binds no bytes,
    // and must never make every review and its authority unavailable.
    if (!scoped.has(file) && !stat.isFile()) return [file, "non_file"];
    if (!fs.realpathSync(absolute).startsWith(`${root}${path.sep}`) || !stat.isFile()) throw new Error("Review path is not a workspace file");
    // Git records one executable mode (100755) for any executable bit; the
    // live identity must match the commit-mode identity for a 0744 file.
    return [file, stat.mode & 0o111 ? 0o111 : 0, digest(fs.readFileSync(absolute))];
  });
  const digests = await blobDigests(cwd, pinned.map((entry) => entry[1]));
  for (const [index, spec] of pinned) states[index][2] = digests.get(spec);
  return { states, readPaths, scoped: [...scoped] };
}

// Completion requires the reviewed files to be committed, not an idle shared
// worktree. Unrelated siblings retain their own leases and uncommitted work.
export async function finalReviewedFilesCommitted(job, payload, cwd) {
  const evidence = await finalReviewIdentityEvidence(cwd, payload, { jobId: job.id });
  const paths = evidence.states.filter((state) => state[1] !== "non_file").map((state) => state[0]);
  if (paths.length === 0) return true;
  return !String(await gitExecAsync(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--",
    ...paths.map((file) => `:(literal)${file}`)], cwd, { trim: false }));
}

export function latestFinalReview(jobId, db = getDb()) {
  const issued = db.prepare("SELECT attempt_id, detail_json FROM final_review_records WHERE job_id = ? AND observation_type = ? ORDER BY id DESC LIMIT 1")
    .get(jobId, FINAL_REVIEW_OBSERVATIONS.ISSUED);
  if (!issued) return null;
  const payload = JSON.parse(db.prepare("SELECT payload_json FROM jobs WHERE id = ?").get(jobId)?.payload_json || "{}");
  if (issued.attempt_id != null && Number(issued.attempt_id) <= Number(payload._final_review_invalidated_attempt_id || 0)) return null;
  const attempt = issued.attempt_id == null ? null : db.prepare("SELECT status, error_text FROM job_attempts WHERE id = ?").get(issued.attempt_id);
  // Failed implementation attempts cannot authorize a later retry, even when
  // their bytes still match the review. Interrupted recovery remains eligible.
  if (attempt && (attempt.status === "failed" || attempt.error_text && attempt.status !== "running" && attempt.status !== "interrupted")) return null;
  const callId = JSON.parse(issued.detail_json).agent_call_id;
  const result = db.prepare("SELECT detail_json FROM final_review_records WHERE job_id = ? AND observation_type = ? AND agent_call_id = ? ORDER BY id DESC LIMIT 1")
    .get(jobId, FINAL_REVIEW_OBSERVATIONS.RESULT, callId);
  if (result) return JSON.parse(result.detail_json);
  // Provider fallback can replace the developer within an attempt. Its retry
  // budgets survive, so unresolved evidence must survive too. Never borrow a
  // pass or cross an attempt boundary: a new call needs its own acceptance.
  const inherited = issued.attempt_id == null ? null : db.prepare(
    "SELECT detail_json FROM final_review_records WHERE job_id = ? AND attempt_id = ? AND observation_type = ? ORDER BY id DESC LIMIT 1",
  ).get(jobId, issued.attempt_id, FINAL_REVIEW_OBSERVATIONS.RESULT);
  const review = inherited ? JSON.parse(inherited.detail_json) : null;
  return review && review.outcome !== "pass" ? review : {};
}

/**
 * The operator gate a final review ends in: a reviewer's blocked or
 * needs_review verdict, or findings that were still unresolved at the
 * no-progress limit. Its reasons are the reviewer's stated blocker.
 */
export function finalReviewEscalation(job, review = latestFinalReview(job?.id)) {
  if (!review || !review.review_identity) return null;
  const gate = (reasons) => ({ verdict: "needs_review", confidence: "none", reasons,
    spawn_jobs: [], human_questions: [], _disable_internal_retry: true,
    _assessment_confidence_review: true, _verification_blocked: true, _final_review_escalation: true,
    _final_reviewer_agent_call_id: review.reviewer_agent_call_id });
  if (review.outcome === "blocked" && review.reviewer_blocked) {
    const reasons = (review.findings || []).map((finding) => finding.criterion).filter(Boolean);
    return gate(reasons.length ? reasons : [review.reason || "The reviewer needs an operator decision."]);
  }
  if (review.outcome !== "findings") return null;
  const rounds = finalReviewResultsForAttempt({ jobId: job.id, attemptId: review.attempt_id });
  if (finalReviewReviewsRemaining(rounds) > 0) return null;
  const findings = (review.findings || []).map((finding) => [finding.criterion, ...(finding.paths || []), finding.evidence]
    .filter(Boolean).join(" — ")).filter(Boolean);
  return gate([`The reviewer's findings were still unresolved after ${FINAL_REVIEW_MAX_UNRESOLVED_ROUNDS} reviews.`,
    ...(findings.length ? findings : [review.reason || "The reviewer reported findings without their details."])]);
}

export async function authoritativeFinalReview(job, payload, cwd) {
  const review = latestFinalReview(job.id);
  if (!review) return null; // Jobs never issued final_review retain their existing route.
  // The latest review obtained no reviewer verdict (provider error, a
  // reviewer that ended without reporting, its wall): nothing to authorize or
  // gate, so the ordinary assessment verifies the change with its own
  // bounded recovery.
  if (review.review_mode === FINAL_REVIEW_REVIEW_MODES.INFRASTRUCTURE || Object.keys(review).length === 0) return null;
  const unresolved = (reason) => ({ verdict: "needs_review", confidence: "none", reasons: [reason],
    spawn_jobs: [], human_questions: [], _disable_internal_retry: true, _assessment_infrastructure_review: true, _verification_blocked: true });
  // The reviewer stopped the loop, or its findings survived every round: the
  // operator decides with the reviewer's own words. No assessor is dispatched
  // and no further repair is spawned, whether or not the candidate changed
  // after that review.
  const escalation = finalReviewEscalation(job, review);
  if (escalation) return escalation;
  let identity;
  try { identity = await finalReviewIdentity(cwd, payload, { jobId: job.id }); } catch { return unresolved("Cannot verify the final-reviewed workspace identity."); }
  // A repair after the last semantic review needs fresh verification. Let the
  // ordinary assessment run on that candidate; the old result stays in the
  // durable review ledger as historical context, not an approval or a gate.
  let reviewedCommit = null;
  if (review.review_identity && identity !== review.review_identity) {
    // Only the implementation attempt's immutable commit can recover a PASS.
    // Never certify current HEAD just because an older review passed.
    const attempt = getDb().prepare("SELECT commit_hash FROM job_attempts WHERE id = ? AND job_id = ?")
      .get(review.attempt_id, job.id);
    reviewedCommit = attempt?.commit_hash;
    if (review.outcome !== "pass" || !reviewedCommit) return null;
    try {
      await gitExecAsync(["merge-base", "--is-ancestor", reviewedCommit, "HEAD"], cwd);
      if (!await finalReviewedFilesCommitted(job, payload, cwd)) return null;
      identity = await finalReviewIdentity(cwd, payload, { jobId: job.id, commit: reviewedCommit });
    } catch { return null; }
    if (identity !== review.review_identity) return null;
  }
  if (!["pass", "findings"].includes(review.outcome) || !review.review_identity) {
    return unresolved(review.reason || "Final review is missing, blocked, or has unresolved findings; no second assessor will be dispatched.");
  }
  if (review.outcome === "findings") {
    const correction = await finalReviewFindingCorrection(review, { job, payload, cwd });
    if (correction) return unresolved(correction);
    return finalReviewRepairVerdict(review, { cwd });
  }
  const verdict = { verdict: "pass", confidence: "high", reasons: [review.summary || "Final review passed for the exact committed change and task contract."],
    spawn_jobs: [], human_questions: [], _final_reviewer_agent_call_id: review.reviewer_agent_call_id };
  if (reviewedCommit) verdict._final_review_commit = reviewedCommit;
  acceptedPasses.set(verdict, job.id);
  return verdict;
}


// The review owns its follow-up repair, even after the developer reaches the
// review ceiling. A new assessor would discard that boundary and repeat it.
export function finalReviewRepairVerdict(review, { cwd, verifyCurrentCandidate = false } = {}) {
  const reasons = (review.findings || []).map((finding) => [finding.criterion,
      ...(finding.paths || []), ...(finding.refs || []), finding.evidence,
    finding.suggested_verification].filter(Boolean).join(" — "));
  if (!reasons.length) return { verdict: "needs_review", confidence: "none", reasons: ["Final review reported findings without their details; an operator must resolve the review."], spawn_jobs: [], _disable_internal_retry: true, _verification_blocked: true };
  const diagnostics = [review.declared_tests, review.changed_tests].filter(Boolean)
    .map((run) => [run.command, run.status, run.failure_summary, compactTestFailureOutput(run)].filter(Boolean).join("\n"));
  return { verdict: "fail", confidence: "high", reasons, human_questions: [],
    _deterministic_evidence: { execution_root: cwd,
      diagnostic_paths: [review.declared_tests, review.changed_tests].flatMap(testReceiptDiagnosticPaths) },
    spawn_jobs: [{ job_type: "fix", title: "Fix final review findings", payload: {
      instructions: [verifyCurrentCandidate ? "The candidate changed after review. Verify these recorded findings against current files; fix only remaining issues and call final_review. Preserve completed work." : null, ...reasons, review.repair, ...diagnostics].filter(Boolean).join("\n\n"),
    } }], _final_reviewer_agent_call_id: review.reviewer_agent_call_id, _disable_internal_retry: true };
}
