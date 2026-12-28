// @ts-check
// Shared feedback delivery for MCP owners and compatibility tool execution.
import { runtimeSkill } from "../../../../shared/skills/functions/registry.js";
import { renderRuntimeSkill } from "../../../../shared/skills/functions/runtime-tools.js";
import { TOOL_REFS } from "../../../../catalog/tool-references.js";
import { OPERATOR_FEEDBACK_GUIDE, OPERATOR_FEEDBACK_DELIVERY_MARKER, OPERATOR_FEEDBACK_DELIVERY_EXCLUDED_TOOLS } from "../../../../catalog/operator-feedback.js";
export { OPERATOR_FEEDBACK_DELIVERY_EXCLUDED_TOOLS } from "../../../../catalog/operator-feedback.js";
import { takeOperatorFeedbackDeliveryForToolResult } from "../../../queue/functions/index.js";

export function usesHandoffReceipt(toolAllowlist) {
  const tools = toolAllowlist?.tools;
  return Array.isArray(tools) && tools.includes(TOOL_REFS.tools.agentHandoff.canonicalName)
    && !tools.includes(TOOL_REFS.tools.ackOperatorFeedback.canonicalName);
}

/**
 * Claim a direct feedback envelope for a specific job. Shared with owner-side
 * result paths
 * (PersistentMcpOwner ATLAS results) that carry an explicit session job id
 * instead of ambient observation context.
 *
 * @param {number | string | null} jobId
 * @param {{attemptId?: number|null, agentCallId?: number|null, toolName?: string, toolAllowlist?: {tools?: string[]}}} [options]
 * @returns {object|null}
 */
export function operatorFeedbackDeliveryForJob(jobId, {
  attemptId = null,
  agentCallId = null,
  toolName = "",
  toolAllowlist = undefined,
} = {}) {
  if (toolName && OPERATOR_FEEDBACK_DELIVERY_EXCLUDED_TOOLS.has(toolName)) return null;
  const normalized = Number(jobId);
  if (!Number.isFinite(normalized) || normalized <= 0) return null;
  const handoffReceipt = !!agentCallId && usesHandoffReceipt(toolAllowlist);
  const delivery = takeOperatorFeedbackDeliveryForToolResult({
    job_id: normalized,
    attempt_id: attemptId,
    agent_call_id: agentCallId,
    tool_name: toolName || null,
    handoff_receipt: handoffReceipt,
    // Keep the trusted control envelope comfortably below provider result
    // clipping thresholds. Further pending items attach to a later result.
    limit: 8,
  });
  // Feedback still belongs to this call if the grant was narrowed. Never
  // advertise a missing acknowledgment tool or mark those items accepted.
  if (delivery && toolAllowlist && !toolAllowlist.tools?.includes(TOOL_REFS.tools.ackOperatorFeedback.canonicalName)) {
    return { ...delivery, include_guide: false, ack_tool: null, acknowledgement_required: false,
      default_ack_decision: null, handoff_receipt: handoffReceipt };
  }
  return delivery;
}

export function operatorFeedbackGuide() {
  return runtimeSkill(OPERATOR_FEEDBACK_GUIDE);
}

export function operatorFeedbackDeliveryText(delivery, boot = {}) {
  if (!delivery) return "";
  const { include_guide, ack_tool, ...envelope } = delivery;
  const text = [OPERATOR_FEEDBACK_DELIVERY_MARKER + ":", JSON.stringify(envelope)];
  if (envelope.handoff_receipt) {
    text.push("Apply this feedback before continuing. Your next successful terminal handoff confirms receipt only.");
  }
  if (include_guide !== false) {
    // A standalone gateway or an older bundle can still describe its issued
    // tool. No interaction body is ever evaluated as a skill or tool name.
    const skill = boot.operatorFeedbackGuide || operatorFeedbackGuide() || {
      body: "Acknowledge each item before continuing. Omit the decision to accept.",
      tools: [{ name: TOOL_REFS.tools.ackOperatorFeedback.canonicalName }],
    };
    text.push(renderRuntimeSkill(skill, boot));
  }
  return text.join("\n");
}
