import { PROMPT_APPENDED_ACCOUNTING_OBSERVATION_TYPE } from "../../../catalog/observation.js";
import { recordObservation } from "./observations.js";

/**
 * Record how large each locally appended prompt part was, next to the composed
 * prompt it followed. Sizes and keys only: prompt text stays out of telemetry.
 *
 * @param {{
 *   workItemId?: number | null, jobId?: number | null, attemptId?: number | null,
 *   agentCallId?: number | null, role: string, provider?: string | null,
 *   composed: string, parts: Record<string, unknown>, repeatedRequirementChars?: number,
 * }} input
 */
export function recordAppendedPromptAccounting({
  workItemId = null, jobId = null, attemptId = null, agentCallId = null, role, provider = null,
  composed, parts, repeatedRequirementChars = 0,
}) {
  try {
    const appended = Object.entries(parts || {})
      .map(([key, text]) => ({ key, chars: String(text || "").length }))
      .filter((part) => part.chars > 0);
    const composedChars = String(composed || "").length;
    const appendedChars = appended.reduce((sum, part) => sum + part.chars, 0);
    recordObservation({
      work_item_id: workItemId, job_id: jobId, attempt_id: attemptId,
      observation_type: PROMPT_APPENDED_ACCOUNTING_OBSERVATION_TYPE,
      summary: `Prompt appended: ${appendedChars} chars after ${composedChars} composed`,
      detail: {
        role,
        ...(provider ? { provider } : {}),
        ...(Number.isInteger(agentCallId) ? { agent_call_id: agentCallId } : {}),
        composed_chars: composedChars,
        appended_chars: appendedChars,
        appended,
        repeated_requirement_chars_removed: Math.max(0, Number(repeatedRequirementChars) || 0),
      },
    });
  } catch { /* Measurement cannot affect the prompt it describes. */ }
}
