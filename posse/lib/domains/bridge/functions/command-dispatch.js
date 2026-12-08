import {
  BRIDGE_ALLOWED_COMMANDS,
  BRIDGE_COMMANDS,
  BRIDGE_FRAME_TYPES,
  BRIDGE_PROTOCOL_VERSION,
} from "../../../catalog/bridge.js";
import {
  approvePlan,
  rejectPlan,
  respawnAfterRejection,
} from "../../planning/functions/plan-approval.js";
import {
  MERGE_VERIFICATION_REJECTION_KEY,
  getHumanGate,
  getJob,
  getLiveSchedulerBlockMessage,
  getWorkItem,
  logEvent,
  reviewRejectionReadiness,
  runInTransaction,
  updateWorkItemStatus,
  withMergeLock,
} from "../../queue/functions/index.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { openParkedJobReview, orphanedReviewIsCurrent, STALE_ORPHANED_REVIEW } from "./orphaned-review.js";
import { authorizeRelaySponsorship } from "./sponsorship.js";
import {
  collectStateSnapshot,
  getWorkItemState,
  listGatesState,
  listJobsState,
  listQueueState,
  tailEventsEnvelope,
} from "./state-snapshot.js";
import { answerHumanInput } from "./human-input-answer.js";
import {
  approveReview,
  finalizeApprovedReview,
  preflightReviewApproval,
  rejectReview,
  resolveReviewGateJob,
} from "./review-decision.js";
import { executeGitPushGate } from "./git-push-gate.js";
import { inspectRepair, applyRepair } from "./operator-repair.js";
import { answerWorkItemQuestion, nudgeWorkItemAgent } from "./work-item-actions.js";
import { projectWorkItemHistory, projectWorkItemTail } from "./work-item-history.js";
import { projectWorkItemConversation } from "./work-item-conversation.js";
import { projectWorkItemOverview } from "./work-item-overview.js";
import { projectWorkItemStats } from "./work-item-stats.js";
import {
  decideTeamSubmission,
  issueTeamGrant,
  projectTeamOverview,
  requestTeamGrant,
  setTeamPolicy,
  prepareTeamProviderPullRequest,
  publishTeamProviderPullRequest,
  configureTeamProviderProtection,
  approveTeamPromotion,
} from "./team.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import {
  MERGE_FAILURE_RECOVERY_REVIEW_TYPE,
  MERGE_VERIFICATION_REVIEW_TYPE,
  humanGateStateAllowsAnswer,
} from "../../../catalog/human-input.js";
import {
  addBridgeWorkItem,
  nudgeBridgeJob,
  startBridgeRun,
  stopBridgeRun,
  warmBridgeAtlas,
} from "./work-control.js";
import {
  CommandResultStore,
  validDurableCommandId,
} from "../classes/CommandResultStore.js";

const ALLOWED_COMMAND_SET = new Set(BRIDGE_ALLOWED_COMMANDS);
// Commands whose success typically requeues follow-up work. `posse serve`
// hosts no scheduler, so without a kick the requeued jobs sit in `queued`
// until someone runs `posse go` by hand — the phone shows success while the
// repo does nothing.
const GATE_RESOLUTION_COMMAND_SET = new Set([
  BRIDGE_COMMANDS.ASK,
  BRIDGE_COMMANDS.PLAN_APPROVE,
  BRIDGE_COMMANDS.PLAN_REJECT,
  BRIDGE_COMMANDS.REVIEW_APPROVE,
  BRIDGE_COMMANDS.REVIEW_REJECT,
  BRIDGE_COMMANDS.QUESTION_ANSWER,
]);
const MUTATING_COMMAND_SET = new Set([
  BRIDGE_COMMANDS.QUEUE_ADD,
  BRIDGE_COMMANDS.RUN_START,
  BRIDGE_COMMANDS.RUN_STOP,
  BRIDGE_COMMANDS.ATLAS_WARM,
  BRIDGE_COMMANDS.JOB_NUDGE,
  BRIDGE_COMMANDS.JOB_REVIEW_OPEN,
  BRIDGE_COMMANDS.ASK,
  BRIDGE_COMMANDS.REVIEW_APPROVE,
  BRIDGE_COMMANDS.REVIEW_REJECT,
  BRIDGE_COMMANDS.PLAN_APPROVE,
  BRIDGE_COMMANDS.PLAN_REJECT,
  BRIDGE_COMMANDS.GIT_PUSH,
  BRIDGE_COMMANDS.QUESTION_ANSWER,
  BRIDGE_COMMANDS.AGENT_NUDGE,
  BRIDGE_COMMANDS.REPAIR_APPLY,
  BRIDGE_COMMANDS.TEAM_SUBMISSION_DECIDE,
  BRIDGE_COMMANDS.TEAM_POLICY_SET,
  BRIDGE_COMMANDS.TEAM_GRANT_REQUEST,
  BRIDGE_COMMANDS.TEAM_GRANT_ISSUE,
  BRIDGE_COMMANDS.TEAM_PROVIDER_PR_PREPARE,
  BRIDGE_COMMANDS.TEAM_PROVIDER_PR_PUBLISH,
  BRIDGE_COMMANDS.TEAM_PROVIDER_PROTECTION_CONFIGURE,
  BRIDGE_COMMANDS.TEAM_PROMOTION_APPROVE,
]);

function commandIdFromFrame(frame = {}) {
  return frame.command_id ?? frame.commandId ?? frame.id ?? frame.command?.id ?? null;
}

function normalizedCommandId(commandId) {
  const text = String(commandId ?? "").trim();
  return text || "unknown";
}

export function normalizeCommandFrame(frame = {}) {
  const command = frame.command && typeof frame.command === "object" ? frame.command : frame;
  return {
    commandId: commandIdFromFrame(frame),
    name: String(command.name ?? frame.name ?? "").trim(),
    args: command.args && typeof command.args === "object"
      ? command.args
      : frame.args && typeof frame.args === "object"
        ? frame.args
        : {},
  };
}

function errorCodeFromReason(reason) {
  const code = String(reason || "command_failed");
  if (code === "invalid_command_id") return code;
  if (/^invalid_|^missing_/.test(code)) return "invalid_args";
  if (/^no_such_|not_found|^no_pending_/.test(code)) return "not_found";
  if (code === "job_not_claimable") return "gate_closed";
  return code;
}

function errorMessageForCode(code, fallback = null) {
  return String(fallback || code || "command_failed");
}

export function createAckFrame(commandId, result = null) {
  const ok = !(result && typeof result === "object" && result.ok === false);
  const frame = {
    v: BRIDGE_PROTOCOL_VERSION,
    type: BRIDGE_FRAME_TYPES.ACK,
    command_id: normalizedCommandId(commandId),
    ok,
  };
  if (ok) {
    if (result !== undefined) frame.result = result;
  } else {
    const reason = result.reason || result.err || result.error?.code || result.error || "command_failed";
    const code = errorCodeFromReason(reason);
    frame.error = {
      code,
      message: errorMessageForCode(code, result.message || result.error?.message || reason),
    };
  }
  return frame;
}

export function createErrorAck(commandId, err, details = null) {
  const code = errorCodeFromReason(err);
  const frame = {
    v: BRIDGE_PROTOCOL_VERSION,
    type: BRIDGE_FRAME_TYPES.ACK,
    command_id: normalizedCommandId(commandId),
    ok: false,
    error: {
      code,
      message: errorMessageForCode(code, details || err),
    },
  };
  return frame;
}

function numberArg(args, ...names) {
  for (const name of names) {
    const value = args?.[name];
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function workItemIdArg(args = {}) {
  return numberArg(args, "work_item_id", "workItemId", "wi_id", "wiId", "id");
}

function jobIdArg(args = {}) {
  return numberArg(args, "job_id", "jobId", "id");
}

function explicitJobIdArg(args = {}) {
  return numberArg(args, "job_id", "jobId");
}

function auditMutatingCommand(name, args = {}, context = {}, result = {}) {
  if (!MUTATING_COMMAND_SET.has(name)) return;
  const jobId = explicitJobIdArg(args);
  let wiId = workItemIdArg(args) || numberArg(args.orphaned_review, "work_item_id") || numberArg(result?.work_item, "id");
  if (!wiId && jobId) {
    const job = getJob(jobId);
    wiId = Number(job?.work_item_id) || null;
  }
  const ok = !(result && typeof result === "object" && result.ok === false);
  try {
    logEvent({
      ...(wiId ? { work_item_id: wiId } : {}),
      event_type: EVENT_TYPES.BRIDGE_COMMAND_MUTATION,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Bridge command ${name} ${ok ? "accepted" : "rejected"}`,
      event_json: JSON.stringify({
        command: name,
        ok,
        reason: ok ? null : (result.reason || result.error?.code || result.error || "command_failed"),
        message: ok ? null : (result.message || null),
        actor: String(context.actor || "bridge"),
        work_item_id: wiId || null,
        job_id: jobId || null,
        arg_keys: Object.keys(args || {}).sort(),
      }),
    });
  } catch {
    // Audit events must not change command behavior.
  }
}

function workItemIdFromGateJob(jobId, expectedSubtype = null) {
  const job = getJob(jobId);
  if (!job) return { ok: false, reason: "no_such_job" };
  if (job.job_type !== "human_input") return { ok: false, reason: "not_gate_job" };
  const payload = parseJobPayload(job);
  if (expectedSubtype && payload?.subtype !== expectedSubtype) {
    return { ok: false, reason: "wrong_gate_kind" };
  }
  // An explicit gate id is an authorization identity, not merely a shortcut
  // to its work item. Resolving a stale id to the WI and then asking the plan
  // core for "the pending gate" can apply an old phone action to a newer
  // replacement plan. Preserve legacy contract-less rows, but require their
  // job to remain parked and require durable contracts to remain open.
  const contract = getHumanGate(job.id);
  if (job.status !== "waiting_on_human" || !humanGateStateAllowsAnswer(contract?.gate_state)) {
    return { ok: false, reason: "gate_closed" };
  }
  const wiId = Number(job.work_item_id);
  if (!Number.isInteger(wiId) || wiId <= 0) return { ok: false, reason: "invalid_work_item_id" };
  return { ok: true, workItemId: wiId, job, payload };
}

function reviewPassAlreadyApplied(resolved) {
  const wi = getWorkItem(resolved.workItemId);
  if (wi?.merge_state === "merged") return true;
  const originalJobId = Number(resolved.payload?.original_job_id);
  const originalJob = Number.isInteger(originalJobId) ? getJob(originalJobId) : null;
  if (originalJob?.status !== "succeeded") {
    return false;
  }
  if (resolved.job.status === "succeeded") return true;
  const gate = getHumanGate(resolved.job.id);
  return ["resolving", "resolved"].includes(gate?.gate_state)
    && gate?.resolution_action === "pass";
}

/**
 * A merge verification review answer acts on the work item: report what it
 * became. "fail" must have sent the work item back (requeued with the
 * operator's feedback); a gate resolved without that is reported as not
 * applied instead of as success. A pending answer (reserved for the run that
 * owns the gate) has no outcome yet and is returned as is.
 */
function withMergeVerificationOutcome(result, gateJobId) {
  if (!result || result.ok === false || result.pending) return result;
  const gate = getJob(gateJobId);
  const payload = parseJobPayload(gate);
  if (![MERGE_VERIFICATION_REVIEW_TYPE, MERGE_FAILURE_RECOVERY_REVIEW_TYPE].includes(payload?.review_type)) return result;
  const contract = getHumanGate(gateJobId);
  const workItem = getWorkItem(Number(gate?.work_item_id));
  const outcome = {
    ...result,
    action: contract?.resolution_action || null,
    work_item_id: workItem?.id ?? result.work_item_id ?? null,
    work_item_status: workItem?.status ?? null,
    merge_state: workItem?.merge_state ?? null,
  };
  // send_back is a merge recovery gate's fail.
  if (!["fail", "send_back"].includes(contract?.resolution_action)) return outcome;
  const rejection = payload[MERGE_VERIFICATION_REJECTION_KEY];
  if (!rejection) {
    return {
      ...outcome,
      ok: false,
      reason: "rejection_not_applied",
      message: `Gate #${gateJobId} resolved, but WI#${outcome.work_item_id} was not sent back for rework.`,
    };
  }
  return { ...outcome, requeued: true, feedback: rejection.feedback ?? null };
}

async function executeAllowedCommand(name, args = {}, context = {}) {
  switch (name) {
    case BRIDGE_COMMANDS.COMMAND_STATUS:
      return context.commandResultStore.status(
        args.command_id ?? args.commandId ?? args.id ?? null,
      );

    case BRIDGE_COMMANDS.STATE_SNAPSHOT: {
      const headEventId =
        typeof context.getHeadEventId === "function"
          ? Number(context.getHeadEventId() || 0)
          : Number(args.headEventId || args.head_event_id || 0);
      const bridgeEpoch = typeof context.getBridgeEpoch === "function"
        ? context.getBridgeEpoch()
        : args.bridge_epoch ?? args.bridgeEpoch ?? null;
      return collectStateSnapshot({ ...args, headEventId, bridgeEpoch, providerUsage: context.getProviderUsage?.() || null });
    }

    case BRIDGE_COMMANDS.QUEUE_LIST:
      return listQueueState(args);

    case BRIDGE_COMMANDS.QUEUE_ADD:
      return addBridgeWorkItem(args, context);

    case BRIDGE_COMMANDS.WORK_ITEM_GET: {
      const wiId = workItemIdArg(args);
      if (!wiId) return { ok: false, reason: "invalid_work_item_id" };
      const state = getWorkItemState(wiId, args);
      return state || { ok: false, reason: "no_such_wi" };
    }

    case BRIDGE_COMMANDS.JOBS_LIST:
      return listJobsState(args);

    case BRIDGE_COMMANDS.EVENTS_TAIL:
      if (typeof context.tailBridgeEvents === "function") {
        return context.tailBridgeEvents({
          sinceEventId: args.since_event_id ?? args.sinceEventId ?? args.since_id ?? args.sinceId ?? null,
          headEventId: args.head_event_id ?? args.headEventId ?? null,
          bridgeEpoch: args.bridge_epoch ?? args.bridgeEpoch ?? null,
          limit: args.limit,
        });
      }
      return tailEventsEnvelope({
        workItemId: args.work_item_id ?? args.workItemId ?? null,
        sinceId: args.since_event_id ?? args.sinceEventId ?? args.since_id ?? args.sinceId ?? null,
        headId: args.head_event_id ?? args.headEventId ?? null,
        bridgeEpoch: typeof context.getBridgeEpoch === "function"
          ? context.getBridgeEpoch()
          : null,
        expectedBridgeEpoch: args.bridge_epoch ?? args.bridgeEpoch ?? null,
        limit: args.limit,
      });

    case BRIDGE_COMMANDS.JOB_REVIEW_OPEN:
      return openParkedJobReview(args);

    case BRIDGE_COMMANDS.GATES_LIST:
      return listGatesState(args);

    case BRIDGE_COMMANDS.RUN_START:
      return startBridgeRun(args, context);

    case BRIDGE_COMMANDS.RUN_STOP:
      return stopBridgeRun(args, context);

    case BRIDGE_COMMANDS.ATLAS_WARM:
      return warmBridgeAtlas(args, context);

    case BRIDGE_COMMANDS.JOB_NUDGE:
      return nudgeBridgeJob(args, context);

    case BRIDGE_COMMANDS.WORK_ITEMS_OVERVIEW:
      return projectWorkItemOverview(args, context);

    case BRIDGE_COMMANDS.WORK_ITEMS_HISTORY:
      return projectWorkItemHistory(args, context);

    case BRIDGE_COMMANDS.WORK_ITEMS_STATS:
      return projectWorkItemStats(args, context);

    case BRIDGE_COMMANDS.WORK_ITEMS_TAIL:
      return projectWorkItemTail(args, context);

    case BRIDGE_COMMANDS.WORK_ITEM_CONVERSATION:
      return projectWorkItemConversation(args, context);

    case BRIDGE_COMMANDS.TEAM_OVERVIEW:
      return projectTeamOverview(args, context);

    case BRIDGE_COMMANDS.TEAM_SUBMISSION_DECIDE:
      return decideTeamSubmission(args, context);

    case BRIDGE_COMMANDS.TEAM_POLICY_SET:
      return setTeamPolicy(args, context);

    case BRIDGE_COMMANDS.TEAM_GRANT_REQUEST:
      return requestTeamGrant(args, context);

    case BRIDGE_COMMANDS.TEAM_GRANT_ISSUE:
      return issueTeamGrant(args, context);

    case BRIDGE_COMMANDS.TEAM_PROVIDER_PR_PREPARE:
      return prepareTeamProviderPullRequest(args, context);

    case BRIDGE_COMMANDS.TEAM_PROVIDER_PR_PUBLISH:
      return publishTeamProviderPullRequest(args, context);

    case BRIDGE_COMMANDS.TEAM_PROVIDER_PROTECTION_CONFIGURE:
      return configureTeamProviderProtection(args, context);

    case BRIDGE_COMMANDS.TEAM_PROMOTION_APPROVE:
      return approveTeamPromotion(args, context);

    case BRIDGE_COMMANDS.QUESTION_ANSWER:
      return answerWorkItemQuestion(args, context);

    case BRIDGE_COMMANDS.REPAIR_INSPECT:
      return inspectRepair(args, context);

    case BRIDGE_COMMANDS.REPAIR_APPLY:
      return applyRepair(args, context);

    case BRIDGE_COMMANDS.AGENT_NUDGE:
      return nudgeWorkItemAgent(args, context);

    case BRIDGE_COMMANDS.ASK: {
      const jobId = jobIdArg(args);
      return withMergeVerificationOutcome(await answerHumanInput(jobId, args, context), jobId);
    }

    case BRIDGE_COMMANDS.GIT_PUSH: {
      const jobId = explicitJobIdArg(args);
      if (!jobId) return { ok: false, reason: "invalid_job_id" };
      return executeGitPushGate(jobId, args, context);
    }

    case BRIDGE_COMMANDS.PLAN_APPROVE: {
      const gateJobId = explicitJobIdArg(args);
      if (!gateJobId) return { ok: false, reason: "gate_job_id_required" };
      if (args.gate_generation == null) {
        return { ok: false, reason: "gate_generation_required" };
      }
      const resolved = workItemIdFromGateJob(gateJobId, "plan_approval");
      if (!resolved.ok) return resolved;
      const wiId = resolved.workItemId;
      return approvePlan(wiId, {
        actor: context.actor || "bridge",
        gateJobId,
        gateGeneration: args.gate_generation ?? null,
      });
    }

    case BRIDGE_COMMANDS.PLAN_REJECT: {
      const gateJobId = explicitJobIdArg(args);
      if (!gateJobId) return { ok: false, reason: "gate_job_id_required" };
      if (args.gate_generation == null) {
        return { ok: false, reason: "gate_generation_required" };
      }
      const resolved = workItemIdFromGateJob(gateJobId, "plan_approval");
      if (!resolved.ok) return resolved;
      const wiId = resolved.workItemId;
      const feedback = args.feedback ?? args.reason ?? null;
      const rejected = rejectPlan(wiId, {
        feedback,
        actor: context.actor || "bridge",
        gateJobId,
        gateGeneration: args.gate_generation ?? null,
      });
      if (!rejected.ok) return rejected;
      if (!args.replan) return rejected;
      const replan = respawnAfterRejection(wiId, {
        feedback,
        rejectedArtifactIds: rejected.rejectedArtifactIds,
      });
      if (replan.ok) updateWorkItemStatus(wiId, "planning");
      return {
        ...rejected,
        replan,
      };
    }

    case BRIDGE_COMMANDS.REVIEW_APPROVE: {
      const reviewJobId = explicitJobIdArg(args);
      const target = args.orphaned_review;
      if (target != null && (reviewJobId || workItemIdArg(args) || !target.work_item_id)) {
        return { ok: false, reason: "invalid_review_target" };
      }
      const mergePartialWork = args.merge_partial_work === true;
      if (reviewJobId) {
        const resolved = resolveReviewGateJob(reviewJobId);
        if (!resolved.ok) return resolved;
        const preflight = preflightReviewApproval(resolved.workItemId, {
          projectDir: context.projectDir || process.cwd(),
          reviewWorkflow: context.reviewWorkflow || null,
          mergePartialWork,
        });
        if (!preflight.ok) return preflight;
        const note = String(args.note || args.response || "").trim();
        const alreadyApproved = reviewPassAlreadyApplied(resolved);
        let reviewResult;
        if (alreadyApproved) {
          reviewResult = {
            ok: true,
            job_id: reviewJobId,
            status: resolved.job.status,
            work_item_id: resolved.workItemId,
            already_approved: true,
          };
        } else {
          reviewResult = await answerHumanInput(reviewJobId, {
            job_id: reviewJobId,
            lease_seconds: args.lease_seconds,
            answer: "pass",
            ...(note ? { answer_metadata: { operator_note: note } } : {}),
          }, { ...context, allowReviewGateAnswer: true });
        }
        if (!reviewResult.ok || reviewResult.pending) return reviewResult;
        const finalized = await finalizeApprovedReview(resolved.workItemId, {
          actor: context.actor || "bridge",
          projectDir: context.projectDir || process.cwd(),
          approvalLogged: false,
          reviewWorkflow: context.reviewWorkflow || null,
          mergePartialWork,
        });
        return finalized.ok
          ? { ...reviewResult, ...finalized, ok: true }
          : { ...finalized, review_job_id: reviewJobId };
      }
      const wiId = target?.work_item_id ?? workItemIdArg(args);
      if (!wiId) return { ok: false, reason: "invalid_work_item_id" };
      const approve = () => approveReview(wiId, {
        actor: context.actor || "bridge",
        projectDir: context.projectDir || process.cwd(),
        reviewWorkflow: context.reviewWorkflow || null,
        mergePartialWork,
      });
      const approved = target == null ? approve() : runInTransaction(() =>
        orphanedReviewIsCurrent(getWorkItem(wiId), target) ? approve() : STALE_ORPHANED_REVIEW);
      if (!approved.ok) return approved;
      return finalizeApprovedReview(wiId, {
        orphanedReview: target,
        actor: context.actor || "bridge",
        projectDir: context.projectDir || process.cwd(),
        approvalLogged: approved.approval_logged === true,
        reviewWorkflow: context.reviewWorkflow || null,
        mergePartialWork,
      });
    }

    case BRIDGE_COMMANDS.REVIEW_REJECT: {
      const reviewJobId = explicitJobIdArg(args);
      const target = args.orphaned_review;
      if (target != null && (reviewJobId || workItemIdArg(args) || !target.work_item_id)) {
        return { ok: false, reason: "invalid_review_target" };
      }
      if (reviewJobId) {
        const resolved = resolveReviewGateJob(reviewJobId);
        if (!resolved.ok) return resolved;
        const feedback = String(args.feedback ?? args.reason ?? args.response ?? "").trim();
        if (!feedback) return { ok: false, reason: "missing_feedback" };
        const outcome = await withMergeLock(async () => {
          const readiness = reviewRejectionReadiness(resolved.workItemId, {
            ignoreJobIds: [reviewJobId],
          });
          if (!readiness.ok) return { ok: false, reason: readiness.reason };
          return answerHumanInput(reviewJobId, {
            job_id: reviewJobId,
            lease_seconds: args.lease_seconds,
            answer: "fail",
            answer_metadata: { operator_feedback: feedback },
          }, { ...context, allowReviewGateAnswer: true });
        });
        if (!outcome.acquired) return { ok: false, reason: "merge_in_progress" };
        return withMergeVerificationOutcome(outcome.result, reviewJobId);
      }
      const wiId = target?.work_item_id ?? workItemIdArg(args);
      if (!wiId) return { ok: false, reason: "invalid_work_item_id" };
      const feedback = String(args.feedback ?? args.reason ?? args.response ?? "").trim();
      if (!feedback) return { ok: false, reason: "missing_feedback" };
      return rejectReview(wiId, {
        orphanedReview: target,
        actor: context.actor || "bridge",
        reason: feedback,
        allowBranchWithoutCleanup: target != null || args.allow_branch_without_cleanup === true,
      });
    }

    default:
      return { ok: false, reason: "command_not_allowed" };
  }
}

/**
 * After a gate resolves, the unblocked work usually lands back in `queued`.
 * Mirror atlas.warm: when no run is live, launch the detached run so that
 * work actually executes. The launch outcome rides on the ack as an
 * additive `run` field (minor protocol revision; clients tolerate it).
 */
async function maybeKickRunAfterGateResolution(result, context = {}) {
  if (!result || result.ok === false || result.pending === true) return result;
  // A work-item action (question.answer) reports its own outcome; only an
  // applied answer can have unblocked work.
  if (result.outcome != null && result.outcome !== "accepted") return result;
  if (typeof context.startPosse !== "function") return result;
  if (getLiveSchedulerBlockMessage("main")) return result;
  try {
    return { ...result, run: await context.startPosse({}) };
  } catch (err) {
    // The gate resolution itself succeeded; report the launch failure
    // without turning the whole ack into an error.
    return { ...result, run: { started: false, error: String(err?.message || err) } };
  }
}

export async function dispatchBridgeCommandFrame(frame, context = {}) {
  const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);
  if (!isRecord(frame)) return createErrorAck(null, "invalid_args");
  if ((frame.command != null && !isRecord(frame.command))
    || (frame.args != null && !isRecord(frame.args))
    || (frame.command?.args != null && !isRecord(frame.command.args))) {
    return createErrorAck(commandIdFromFrame(frame), "invalid_args");
  }
  const { commandId, name, args } = normalizeCommandFrame(frame);
  if (Number(frame?.v) !== BRIDGE_PROTOCOL_VERSION) {
    return createErrorAck(commandId, "unsupported_version");
  }
  if (!name) return createErrorAck(commandId, "missing_command_name");
  if (!ALLOWED_COMMAND_SET.has(name)) return createErrorAck(commandId, "command_not_allowed");
  if (!validDurableCommandId(commandId)) {
    return createErrorAck(commandId, "invalid_command_id");
  }
  const sponsorship = authorizeRelaySponsorship(frame, name, args, context);
  if (!sponsorship.ok) return createErrorAck(commandId, sponsorship.reason);
  const commandResultStore = context.commandResultStore || new CommandResultStore();
  const executionContext = { ...context, commandResultStore,
    ...(sponsorship.pilotInstanceId ? { sponsorship } : {}) };
  if (MUTATING_COMMAND_SET.has(name)) {
    let claim;
    try {
      claim = commandResultStore.claim(commandId, name, args);
    } catch (err) {
      try {
        console.error(`[posse][bridge] durable command claim failed: ${err?.stack || err}`);
      } catch {}
      return createErrorAck(commandId, "idempotency_unavailable");
    }
    if (claim.state === "completed") return claim.ack;
    if (claim.state === "conflict") {
      return createErrorAck(commandId, "idempotency_conflict");
    }
    if (claim.state === "pending") {
      return createErrorAck(commandId, "command_in_progress");
    }
  }
  let ack;
  try {
    let result = await executeAllowedCommand(name, args, executionContext);
    if (GATE_RESOLUTION_COMMAND_SET.has(name)) {
      result = await maybeKickRunAfterGateResolution(result, executionContext);
    }
    auditMutatingCommand(name, args, executionContext, result);
    ack = createAckFrame(commandId, result);
  } catch (err) {
    // Keep the wire ack opaque (protocol: internal messages SHOULD not leak
    // detail to clients) but never swallow the cause: log it in the serve
    // console and carry it in the audit event so failures are diagnosable.
    auditMutatingCommand(name, args, executionContext, {
      ok: false,
      reason: "internal",
      message: String(err?.message || err),
    });
    try {
      console.error(`[posse][bridge] command ${name} failed: ${err?.stack || err}`);
    } catch {
      // Logging is best-effort.
    }
    ack = createErrorAck(commandId, "internal");
  }
  if (MUTATING_COMMAND_SET.has(name)) {
    try {
      commandResultStore.complete(commandId, ack);
    } catch (err) {
      try {
        console.error(`[posse][bridge] durable command completion failed: ${err?.stack || err}`);
      } catch {}
      return createErrorAck(commandId, "command_result_persist_failed");
    }
  }
  return ack;
}

export function listAllowedBridgeCommands() {
  return BRIDGE_ALLOWED_COMMANDS.slice();
}
