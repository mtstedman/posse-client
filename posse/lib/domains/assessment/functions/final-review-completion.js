import { AGENT_CALL_CHILD_KINDS } from "../../../catalog/agent-call.js";
import { FINAL_REVIEW_TOOL_NAME } from "../../../catalog/final-review.js";
import { agentHandoffTerminator } from "../../handoff/classes/AgentHandoffTerminator.js";
import { getAgentHandoffRecord, stageAgentHandoff } from "../../handoff/functions/agent-handoff.js";
import { AGENT_HANDOFF_LIMITS } from "../../../catalog/handoff.js";
import { surfaceHashRefForContext } from "../../queue/functions/hash-refs.js";
import { getAgentCallById } from "../../queue/functions/agent-calls.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { getDb } from "../../../shared/storage/functions/index.js";

// A findings round is already saved with its candidate, refs and locations.
// Close only the parked reviewer. Re-resolving its citations against the
// developer's next edit would check a different version of the source.
export function completeReleasedReviewer({ agentCallId, reviewerAgentCallId, cwd, findings, evidence }) {
  const reviewer = getAgentCallById(reviewerAgentCallId);
  if (reviewer?.parent_agent_call_id !== agentCallId
    || reviewer.child_kind !== AGENT_CALL_CHILD_KINDS.FINAL_REVIEW) return;
  const existing = getAgentHandoffRecord(reviewerAgentCallId);
  if (existing?.status === "committed") return;
  const repair = findings.map(finding => finding.criterion).join("\n");
  const context = { agentCallId: reviewerAgentCallId, jobId: reviewer.job_id,
    workItemId: reviewer.work_item_id, attemptId: reviewer.attempt_id };
  const snapshot = surfaceHashRefForContext(context, {
    payloadText: evidence.slice(0, AGENT_HANDOFF_LIMITS.maxSelectorChars)
      .split("\n", AGENT_HANDOFF_LIMITS.maxSelectorLines).join("\n"),
    objectType: "tool_result", source: "system:assessment_snapshot",
  }, { ownerScope: "agent_run" });
  if (!snapshot.ok) throw new Error("Could not retain final review snapshot");
  const receipt = stageAgentHandoff({
    verdict: "fail", confidence: "high",
    proof: findings[0].criterion,
    evidence: [snapshot.entry.ref],
    repair,
  }, { context: { agentCallId: reviewerAgentCallId }, role: "assessor", projectDir: cwd });
  agentHandoffTerminator.acknowledge(reviewerAgentCallId, {
    source: FINAL_REVIEW_TOOL_NAME, digest: receipt.digest,
  });
}

// A final-review terminal report owns close-out. Save completion packets before
// stopping either provider. The worker completes directly from the saved review
// without asking either model for another turn or dispatching an assessor.
export function completeFinalReview({ agentCallId, reviewerAgentCallId, cwd, summary, blocker = null, verificationBlocked = null, verifiedNoChange = false, recordResult = () => {} }) {
  const reviewBlocker = blocker || verificationBlocked;
  const receipts = runImmediateTransaction(getDb(), () => {
    recordResult();
    const saved = [];
    const reviewer = reviewerAgentCallId ? getAgentCallById(reviewerAgentCallId) : null;
    if (reviewer?.parent_agent_call_id === agentCallId
      && reviewer.child_kind === AGENT_CALL_CHILD_KINDS.FINAL_REVIEW) {
      const existing = getAgentHandoffRecord(reviewerAgentCallId);
      // A one-shot reviewer may have already committed its terminal report.
      // Preserve that accepted packet instead of replacing its proof.
      const receipt = existing?.status === "committed" && (reviewBlocker || existing.packet?.outcome === "pass")
        ? { digest: existing.packet_digest }
        : stageAgentHandoff({
        verdict: reviewBlocker ? "needs_review" : "pass", confidence: reviewBlocker ? "low" : "high",
        proof: String(reviewBlocker || summary || "The change meets the task contract.").slice(0, 500),
      }, { context: { agentCallId: reviewerAgentCallId }, role: "assessor", projectDir: cwd });
      saved.push({ agentCallId: reviewerAgentCallId, receipt });
    }
    const completion = blocker ? { status: "BLOCKED", blocker } : verifiedNoChange ? {
      status: "VERIFIED_NO_CHANGE",
      no_change_rationale: String(summary || "Final review verified that the current scoped files already satisfy the task contract.").slice(0, 1000),
    } : { status: "COMPLETE" };
    saved.push({ agentCallId, receipt: stageAgentHandoff(completion, {
      context: { agentCallId }, role: "dev", projectDir: cwd,
    }) });
    return saved;
  });
  for (const saved of receipts) {
    agentHandoffTerminator.acknowledge(saved.agentCallId, {
      source: FINAL_REVIEW_TOOL_NAME, digest: saved.receipt.digest,
    });
  }
}
