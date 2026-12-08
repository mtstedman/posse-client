import { ONESHOT_SCOPE_SELECTION_SUBTYPE } from "../../../catalog/job.js";
import {
  humanInputChoicesForPayload,
  tryHumanGateNameForPayload,
  isHumanInputCoordinationPayload,
  isHumanInputReviewPayload,
} from "../../../catalog/human-input.js";
import { BRIDGE_COMMANDS, BRIDGE_OPEN_GATE_STATUSES } from "../../../catalog/bridge.js";

export function bridgeGateKindForJob(job, payload = {}) {
  // The relay and the phone app accept only human_input | review | plan |
  // push, and the relay rejects the whole frame for any other kind, so this
  // gate never reached the phone under its own name. It is an accept/reject
  // decision for a person; the specific identity still travels in the gate
  // detail (`payload.subtype`) and in the snapshot's `identity.gate_kind`.
  if (!tryHumanGateNameForPayload(payload)) return "human_input";
  if (payload?.subtype === "shared_trunk_provenance") return "human_input";
  if (payload?.subtype === "push_offer") return "push";
  if (payload?.subtype === "plan_approval") return "plan";
  if (
    payload?.subtype === ONESHOT_SCOPE_SELECTION_SUBTYPE
    || payload?.review_type === ONESHOT_SCOPE_SELECTION_SUBTYPE
  ) return "human_input";
  if (isHumanInputCoordinationPayload(payload)) return "human_input";
  if (isHumanInputReviewPayload(payload)) return "review";
  if (job?.status === "waiting_on_review") return "review";
  return "human_input";
}

export function bridgeGateAnswerContract(payload = {}) {
  const kind = tryHumanGateNameForPayload(payload);
  if (["plan_approval", "push_offer"].includes(kind)) return {};
  const choices = kind ? humanInputChoicesForPayload(payload) : ["supersede"];
  if (choices.length > 0) {
    return {
      answer_mode: "enum",
      choices,
      answer_command: BRIDGE_COMMANDS.ASK,
      answer_schema: {
        type: "string",
        enum: choices,
      },
    };
  }

  // Plan and push gates resolve through their dedicated commands. A typed
  // review with no registered choices is an invalid/legacy closed contract,
  // not a free-form question, so do not advertise `ask` for it either.
  if (
    !["clarification", "planner_clarification"].includes(kind)
  ) return {};

  // Untyped human-input gates are agent/operator clarifications. Make their
  // text capability explicit so bridge clients do not have to infer it from
  // the absence of enum choices.
  return {
    answer_mode: "text",
    answer_command: BRIDGE_COMMANDS.ASK,
    answer_schema: {
      type: "string",
      minLength: 1,
    },
  };
}

// Legacy cleanup and typed reviews can park on review. An ordinary question
// moving to that status has left its answerable states.
export function bridgeGateStatusAllowsAnswer(status, payload) {
  if (BRIDGE_OPEN_GATE_STATUSES.includes(status)) return true;
  if (status !== "waiting_on_review") return false;
  const kind = tryHumanGateNameForPayload(payload);
  return !kind || (isHumanInputReviewPayload(payload) &&
    !["clarification", "planner_clarification", "plan_approval", "push_offer"].includes(kind));
}
