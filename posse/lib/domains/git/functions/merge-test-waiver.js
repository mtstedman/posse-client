import { gateBlockingChecks, gateResultBlocks, mergeCheckName } from "./merge-check-blocking.js";

// Operator consent covers only the checks that closed the reviewed gate, each
// as it then failed. A new tree, target, blocking check, or a check that now
// fails differently (a timeout that became a failure) requires a fresh
// decision. Advisory results (a timeout, a check that could not run) were
// never waived and do not need to be: the merge records them as they are.
// The retry's own blockers are compared with the waiver: `candidate` is the
// retry gate, stamped with its decision (stampMergeGateDecision). The main
// tree does not hold an ignored nested checkout the gate tested, so its tree
// and target head (`sub_repositories`) must match as well; a waiver that
// predates them covers only a gate that mounted none.
const nestedInputs = (gate) => JSON.stringify(Array.isArray(gate?.sub_repositories) ? gate.sub_repositories : []);

export function mergeTestWaiverCovers(waiver, candidate) {
  if (!waiver?.gate_job_id || !candidate?.candidate_tree || !candidate?.target_head) return false;
  if (waiver.candidate_tree !== candidate.candidate_tree || waiver.target_head !== candidate.target_head) return false;
  if (nestedInputs(waiver) !== nestedInputs(candidate)) return false;
  const allowed = new Set((waiver.failed_checks || []).map(String));
  // Waivers written before statuses were recorded match by name only.
  const statuses = waiver.failed_check_statuses && typeof waiver.failed_check_statuses === "object"
    ? waiver.failed_check_statuses : null;
  const blocking = (candidate.results || []).filter((result) => gateResultBlocks(result, candidate));
  return blocking.length > 0 && blocking.every((result) => {
    const name = mergeCheckName(result);
    if (!allowed.has(name)) return false;
    return !statuses || !Object.hasOwn(statuses, name) || statuses[name] === (result.status ?? null);
  });
}

export function mergeTestWaiverFromGate(job, payload, feedback) {
  const evidence = payload?.merge_failure_recovery?.integration_gate;
  if (!evidence?.candidate_tree || !evidence?.target_head) return null;
  // Only what closed the reviewed gate, as that gate decided it: a check that
  // then proceeded as proven target debt is not consented to, so a retry on
  // which it blocks needs a fresh decision.
  const failed = gateBlockingChecks(evidence);
  if (!failed.length || failed.some((check) => !check.name)) return null;
  // A nested repository's failure stops the merge while that repository is
  // prepared, before any waiver is read: none is offered for it
  // (mergeFailureRecoveryChoices), and none is made.
  if (failed.some((check) => check.repository)) return null;
  return {
    gate_job_id: job.id,
    candidate_tree: evidence.candidate_tree,
    target_head: evidence.target_head,
    sub_repositories: Array.isArray(evidence.sub_repositories) ? evidence.sub_repositories : [],
    failed_checks: failed.map((check) => check.name),
    failed_check_statuses: Object.fromEntries(failed.map((check) => [check.name, check.status ?? null])),
    feedback: feedback || null,
  };
}
