import { findOpenPushOfferJob } from "../../queue/functions/push-offer.js";
import { gateChoiceRecords } from "../../queue/functions/interaction-contract.js";
import { getAgentCallById } from "../../queue/functions/agent-calls.js";
import { createHash } from "node:crypto";

import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { TERMINAL_JOB_STATUSES } from "../../../catalog/job.js";
import {
  humanGateStateAllowsAnswer,
  humanInputChoicesForPayload,
  humanGateActionAcceptsFeedback,
  MERGE_FAILURE_RECOVERY_REVIEW_TYPE,
  MERGE_VERIFICATION_REVIEW_TYPE,
  tryHumanGateNameForPayload,
} from "../../../catalog/human-input.js";
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../catalog/native-tools.js";
import { NO_IMAGE_PROVIDERS_AVAILABLE, resolveImageExecutionProvider } from "../../providers/functions/execution-routing.js";
import {
  createOperatorNudge,
  getHumanGate as getHumanGateContract,
  noteHumanGateAnswerNotApplied,
  requeueWaitingHumanInputJobs as requeueWaitingHumanInputJobsFromStore,
} from "../../queue/functions/index.js";
import { answerWorkItemQuestionChoice as answerQuestionChoice } from "../../queue/functions/interaction-contract.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import {
  approvePlan as approvePlanGate,
  rejectPlan as rejectPlanGate,
} from "../../planning/functions/plan-approval.js";
import { createWorkItemTransitionExecutor } from "../../bridge/functions/work-item-actions.js";
import { buildImageInjectionPayload } from "../functions/run-session.js";
import { spawnPosseInForeground, waitForForegroundExit } from "../../pairing/functions/foreground-command.js";
import { SESSION_PUBLISH_DECLINED_EXIT_CODE } from "../../../catalog/shared-run.js";
import { getLivePairingState } from "../../pairing/functions/state.js";
import { requestSessionResume, setSessionHold } from "../../pairing/functions/session-hold.js";
import { readSessionSync } from "../../pairing/functions/session-sync.js";
import { formatPeerSyncRow } from "../../pairing/functions/sync-state.js";
import { readPairingPeerSnapshot } from "../../pairing/functions/work-items.js";

const SESSION_TUI_COMMANDS = Object.freeze({
  host: Object.freeze([
    "admit", "kick", "lease", "scope", "policy", "invite", "members", "pending",
    "merge", "deploy", "auto",
    "status", "hold", "resume", "drain", "close", "keep", "inject",
  ]),
  member: Object.freeze(["status", "hold", "resume"]),
});

// These ask the host for a typed approval on the plain terminal, so they run
// the way the session console runs them: as a foreground `posse session ...`
// that has the terminal while the run screen steps aside.
const SESSION_TUI_FOREGROUND_COMMANDS = Object.freeze(["merge", "deploy"]);

/** The `u` prompt's command list for this clone's session role. */
export function sessionTuiCommandHint(role = "host") {
  return (SESSION_TUI_COMMANDS[role] || SESSION_TUI_COMMANDS.member).join(", ");
}

export function parseSessionTuiCommand(command, { role = "host" } = {}) {
  const input = String(command || "").trim();
  if (!input) throw new Error("Enter a session command");
  const [rawAction] = input.split(/\s+/u);
  const action = rawAction.toLowerCase();
  const allowedForRole = SESSION_TUI_COMMANDS[role] || SESSION_TUI_COMMANDS.member;
  const keepBranch = action === "keep" || input.toLowerCase() === "keep-branch close";
  if (!allowedForRole.includes(keepBranch ? "keep" : action)) {
    throw new Error(`Session commands: ${sessionTuiCommandHint(role)}`);
  }
  // Hold, resume and status are local to this clone: no Remote call.
  if (action === "hold") return { hold: { reason: input.slice(rawAction.length).trim() || null } };
  if (action === "resume") return { resume: true };
  if (action === "status") return { status: true };
  if (action === "inject") return { inject: input.slice(rawAction.length).trim() };
  if (keepBranch) return { argv: ["close", "--keep-branch"] };
  if (SESSION_TUI_FOREGROUND_COMMANDS.includes(action)) {
    if (input.split(/\s+/u).length !== 1) throw new Error(`Use: ${action}`);
    return { foreground: ["session", action] };
  }
  if (action === "drain") return { argv: ["close"] };
  if (action === "scope") {
    const match = input.match(/^scope\s+(\S+)\s+([\s\S]+)$/iu);
    if (!match) throw new Error("Use: scope <member-id> <json>");
    return { argv: ["scope", match[1], match[2].trim()] };
  }
  return { argv: input.split(/\s+/u) };
}

function firstPromptAnswer(answers = []) {
  const first = Array.isArray(answers) ? answers[0] : answers;
  const value = first && typeof first === "object" ? first.answer : first;
  return String(value || "").trim();
}

function planApprovalContext(workItem, payload = {}) {
  const lines = [`Task: ${String(workItem?.title || "Plan awaiting approval")}`];
  const summary = payload.summary;
  if (summary != null) {
    const text = typeof summary === "string" ? summary : JSON.stringify(summary);
    if (text) lines.push(`Summary: ${text}`);
  }
  const gatedCount = Array.isArray(payload.gated_job_ids) ? payload.gated_job_ids.length : 0;
  if (gatedCount > 0) lines.push(`Status: ${gatedCount} downstream job(s) blocked pending this decision.`);
  return lines.join("\n");
}

function humanGateContext(workItem, gate, payload = {}) {
  if (payload.subtype === "plan_approval") return planApprovalContext(workItem, payload);
  const lines = [`Task: ${String(workItem?.title || gate?.title || "Human input requested")}`];
  if (payload.context) lines.push(Array.isArray(payload.context) ? payload.context.join("\n") : String(payload.context));
  if (payload.subtype === "push_offer") {
    const remote = String(payload.remote || "origin");
    const branch = String(payload.push_branch || payload.target_branch || "current branch");
    lines.push(`Publication target: ${remote}/${branch}`);
    if (Number.isFinite(Number(payload.ahead_count))) {
      lines.push(`Unpushed commits: ${Number(payload.ahead_count)}`);
    }
    if (payload.working_tree_dirty) {
      lines.push("The working tree has uncommitted changes; they are not included in this push.");
    }
  }
  return lines.join("\n");
}

function humanGateChoices(payload = {}) {
  // A legacy row the identity migration left non-canonical has no answer
  // contract: it is not prompted (and must not hide the gates that do) and
  // stays parked for `posse gate answer <id> supersede`.
  if (!tryHumanGateNameForPayload(payload)) return [];
  const explicit = humanInputChoicesForPayload(payload);
  if (explicit.length > 0) return explicit;
  const kind = String(payload.question_kind || payload.subtype || "");
  return Array.isArray(WORK_ITEM_QUESTION_CHOICE_IDS[kind])
    ? [...WORK_ITEM_QUESTION_CHOICE_IDS[kind]]
    : [];
}

export class RunDisplayActions {
  constructor({
    display = null,
    worker = null,
    projectDir,
    C,
    inferWiMode,
    researchBudgetMetadata,
    createWorkItem,
    updateWorkItemStatus,
    createInitialResearchOrPlanJob,
    shouldUseRedTeamPlanForWorkItem,
    classifyResearchForRouting,
    ensureArtifactDirs,
    wiScopeId,
    artifactsDir,
    getResolvedImageProtocol,
    createJob,
    getJob,
    getWorkItem,
    storeArtifact,
    logEvent,
    cancelWorkItemJobs,
    cleanupWiBranchAsync,
    skipJob,
    refreshWorkItemStatus,
    runLiveReview,
    roleExecutionForBudget,
    researchPayload,
    refreshDisplaySnapshotsForQueue = () => {},
    approvePlan = approvePlanGate,
    rejectPlan = rejectPlanGate,
    getHumanGate = getHumanGateContract,
    claimHumanGatePromptPresentation = null,
    requeueWaitingHumanInputJobs = requeueWaitingHumanInputJobsFromStore,
    answerWorkItemQuestionChoice = answerQuestionChoice,
    executeHumanGateTransition = null,
    spawnPosse = spawnPosseInForeground,
    // The terminal a foreground session command is handed.
    terminal = { input: process.stdin, output: process.stdout },
  } = {}) {
    this.display = display;
    this.worker = worker;
    this.projectDir = projectDir;
    this.C = C;
    this.inferWiMode = inferWiMode;
    this.researchBudgetMetadata = researchBudgetMetadata;
    this.createWorkItem = createWorkItem;
    this.updateWorkItemStatus = updateWorkItemStatus;
    this.createInitialResearchOrPlanJob = createInitialResearchOrPlanJob;
    this.shouldUseRedTeamPlanForWorkItem = shouldUseRedTeamPlanForWorkItem;
    this.classifyResearchForRouting = classifyResearchForRouting;
    this.ensureArtifactDirs = ensureArtifactDirs;
    this.wiScopeId = wiScopeId;
    this.artifactsDir = artifactsDir;
    this.getResolvedImageProtocol = getResolvedImageProtocol;
    this.createJob = createJob;
    this.getJob = getJob;
    this.getWorkItem = getWorkItem;
    this.storeArtifact = storeArtifact;
    this.logEvent = logEvent;
    this.cancelWorkItemJobs = cancelWorkItemJobs;
    this.cleanupWiBranchAsync = cleanupWiBranchAsync;
    this.skipJob = skipJob;
    this.refreshWorkItemStatus = refreshWorkItemStatus;
    this.runLiveReview = runLiveReview;
    this.roleExecutionForBudget = roleExecutionForBudget;
    this.researchPayload = researchPayload;
    this.refreshDisplaySnapshotsForQueue = refreshDisplaySnapshotsForQueue;
    this.approvePlan = approvePlan;
    this.rejectPlan = rejectPlan;
    this.getHumanGate = getHumanGate;
    this.claimHumanGatePromptPresentation = claimHumanGatePromptPresentation;
    this.requeueWaitingHumanInputJobs = requeueWaitingHumanInputJobs;
    this.answerWorkItemQuestionChoice = answerWorkItemQuestionChoice;
    this.executeHumanGateTransition = executeHumanGateTransition
      || createWorkItemTransitionExecutor({ projectDir, actor: "tui" }, {
        approvePlan,
        rejectPlan,
      });
    this.liveReviewPromise = null;
    this.sessionCommandsInFlight = new Set();
    this.foregroundChild = null;
    this.foregroundStopped = false;
    this.spawnPosse = spawnPosse;
    this.terminal = terminal;
    this.humanGatePrompts = new Map();
    this.humanGatePromptSignatures = new Map();
    // A broken renderer must not recursively reopen on every scheduler
    // snapshot; rejected answers remain actionable. The signature is cleared by an explicit Answer action, a gate
    // generation change, or the bounded resurface policy incrementing its
    // durable counter.
    this.humanGatePromptSuppressions = new Map();
    // Reservation ids must never repeat across processes: a rejected answer is
    // persisted and replayed verbatim for an identical action_id, so a fresh
    // process re-answering the same still-open gate needs a fresh identity.
    this.humanGateSessionToken = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
    this.humanGateActionSequence = 0;
    // Compatibility for callers/tests that inspected the old plan-only map.
    this.planApprovalPrompts = this.humanGatePrompts;
  }

  wire() {
    if (!this.display) return this;
    this.display.onInject = (description) => this.inject(description);
    this.display.onImage = (prompt) => this.image(prompt);
    this.display.onKill = (jobId) => this.kill(jobId);
    this.display.onNudge = (jobId, correction, agentCallId = null) => this.nudge(jobId, correction, agentCallId);
    this.display.onKillWI = (wiId) => this.killWorkItem(wiId).catch((err) => {
      this.display.addEvent(`${this.C.red}WI#${wiId} cancellation failed: ${String(err?.message || err)}${this.C.reset}`);
    });
    this.display.onSkipJob = (jobId) => this.skip(jobId);
    this.display.onReviewPending = () => this.reviewPending();
    this.display.onDeployPending = () => this.deployPending();
    this.display.deployAvailable = () => this.deployAvailable();
    this.display.onAsk = (question) => this.ask(question);
    this.display.onAnswerJob = (jobId) => this.answerJob(jobId);
    const pairing = getLivePairingState();
    if (pairing) {
      this.display.onSessionCommand = (command) => this.trackSessionCommand(this.sessionCommand(command));
      this.display.sessionCommandHint = sessionTuiCommandHint(pairing.role);
    }
    return this;
  }

  // A session command still running when the scheduler stops (a close that
  // is draining members and freezing the session's work) must be allowed to
  // finish before the run exits.
  trackSessionCommand(promise) {
    const tracked = Promise.resolve(promise);
    this.sessionCommandsInFlight.add(tracked);
    const forget = () => this.sessionCommandsInFlight.delete(tracked);
    tracked.then(forget, forget);
    return tracked;
  }

  hasSessionCommandsInFlight() {
    return this.sessionCommandsInFlight.size > 0;
  }

  async settleSessionCommands() {
    while (this.sessionCommandsInFlight.size > 0) {
      await Promise.allSettled([...this.sessionCommandsInFlight]);
    }
  }

  /**
   * The run is shutting down: end the foreground command that has the
   * terminal, so it is not left reading the terminal after this process exits.
   */
  stopForegroundCommand() {
    const child = this.foregroundChild;
    if (!child) return false;
    this.foregroundStopped = true;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    return true;
  }

  /** Whether a foreground session command has the terminal right now. */
  foregroundCommandActive() {
    return this.foregroundChild != null;
  }

  /**
   * Run `posse <args>` with the terminal, as the session console does for
   * merge and deploy: the run screen steps aside, the command prints its
   * summary and takes the host's typed approval, and the screen comes back.
   * The run itself keeps going underneath.
   */
  async runForegroundSessionCommand(args, { tag = "session" } = {}) {
    const display = this.display;
    const label = `posse ${args.join(" ")}`;
    const { input, output } = this.terminal;
    if (!input?.isTTY || !output?.isTTY || typeof display?.lendTerminal !== "function") {
      throw new Error(`${label} needs the terminal for your approval; run it in another terminal in this folder`);
    }
    if (this.foregroundChild) throw new Error("Another session command has the terminal");
    if (!display.lendTerminal()) throw new Error("The run screen cannot hand the terminal over right now");
    this.foregroundStopped = false;
    let outcome = null;
    try {
      output.write(`\n  ${this.C.cyan}[${tag}]${this.C.reset} ${label} (the run keeps going; Ctrl+C here cancels only this command)\n\n`);
      this.foregroundChild = this.spawnPosse(args, { cwd: this.projectDir });
      outcome = await waitForForegroundExit(this.foregroundChild);
      // The command's output sits on the plain terminal, which the run screen
      // is about to cover: let the host read it first. A run that is shutting
      // down has no screen to come back to and must not wait on a key.
      if (!this.foregroundStopped) await this.waitForEnter(`\n  ${this.C.dim}Press Enter to return to the ${tag === "session" ? "session" : "run"} screen.${this.C.reset} `);
    } catch (error) {
      outcome = outcome || { error };
    } finally {
      this.foregroundChild = null;
      display.reclaimTerminal();
    }
    if (this.foregroundStopped) throw new Error(`${label} was stopped because the run is shutting down`);
    if (outcome?.code === SESSION_PUBLISH_DECLINED_EXIT_CODE) {
      throw Object.assign(new Error(`${label} was canceled; nothing was published`), { cancelled: true });
    }
    if (outcome?.error) throw new Error(`could not run ${label}: ${outcome.error?.message || outcome.error}`);
    if (outcome?.code !== 0) {
      throw new Error(`${label} did not complete (${outcome?.signal ? `signal ${outcome.signal}` : `exit code ${outcome?.code}`})`);
    }
  }

  waitForEnter(prompt) {
    return new Promise((resolve) => {
      const { input, output } = this.terminal;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        input.off("data", finish);
        input.off("end", finish);
        input.off("error", finish);
        try { input.pause(); } catch { /* the terminal may be gone */ }
        resolve();
      };
      try {
        output.write(prompt);
        input.on("data", finish);
        input.once("end", finish);
        input.once("error", finish);
        input.resume();
      } catch {
        finish();
      }
    });
  }

  async sessionCommand(command) {
    const pairing = getLivePairingState();
    if (!pairing) throw new Error("This clone is not in a live session");
    const parsed = parseSessionTuiCommand(command, { role: pairing.role });
    if (parsed.foreground) {
      await this.runForegroundSessionCommand(parsed.foreground);
      this.refreshDisplaySnapshotsForQueue();
      return;
    }
    if (Object.hasOwn(parsed, "inject")) {
      if (!parsed.inject) throw new Error("Use: inject <work item description>");
      this.inject(parsed.inject);
      return;
    }
    if (parsed.hold || parsed.resume || parsed.status) {
      this.localSessionCommand(parsed, pairing);
      this.refreshDisplaySnapshotsForQueue();
      return;
    }
    const { runPairingCommand } = await import("../../pairing/functions/pair-command.js");
    await runPairingCommand(parsed.argv, { projectDir: this.projectDir, C: this.C });
    this.refreshDisplaySnapshotsForQueue();
  }

  localSessionCommand(parsed, pairing) {
    const event = (text, color = this.C.cyan) => this.display.addEvent?.(`${color}${text}${this.C.reset}`);
    if (parsed.hold) {
      const held = setSessionHold({ stateId: pairing.id, reason: parsed.hold.reason });
      if (!held.ok) throw new Error(`Hold not set: ${held.reason}`);
      const minutes = Math.round((Date.parse(held.hold.expires_at) - Date.parse(held.hold.set_at)) / 60_000);
      event(`[sync] Held this checkout for ${minutes}m${held.hold.reason ? ` (${held.hold.reason})` : ""}; fetches continue, fast-forwards wait. u → resume lifts it.`);
      return;
    }
    if (parsed.resume) {
      const resumed = requestSessionResume({ stateId: pairing.id });
      if (!resumed.ok) throw new Error(`Resume failed: ${resumed.reason}`);
      event(resumed.resumed
        ? "[sync] Hold lifted; the next poll fast-forwards this checkout."
        : "[sync] This checkout is not held.", resumed.resumed ? this.C.cyan : this.C.yellow);
      return;
    }
    const derived = readSessionSync({ state: pairing, snapshot: readPairingPeerSnapshot() });
    event(`[session] ${pairing.role} · ${pairing.shared_branch} · ${derived?.sync?.label || "? unknown"}`);
    for (const peer of derived?.peers_sync || []) event(`[session]   peer ${formatPeerSyncRow(peer)}`, this.C.dim);
  }

  getLiveReviewPromise() {
    return this.liveReviewPromise;
  }

  answerJob(jobId) {
    const gateId = Number(jobId);
    const gate = this.getJob?.(gateId);
    if (!gate || gate.job_type !== "human_input") return false;
    const contract = this.getHumanGate?.(gateId);
    if (!humanGateStateAllowsAnswer(contract?.gate_state)) return false;
    // Requeueing a legacy row would hand the worker a gate it cannot resolve.
    if (!tryHumanGateNameForPayload(parseJobPayload(gate))) {
      this.display.addEvent?.(`${this.C.yellow}Gate #${gateId} is a legacy gate with no answer contract; clear it with: posse gate answer ${gateId} supersede${this.C.reset}`);
      return true;
    }

    const launched = this.surfaceActionableHumanGates([gate], {
      authoritative: false,
      explicit: true,
    });
    if (launched.length > 0) return true;

    // Ordinary clarification/review gates are resolved by the human_input
    // worker because their answers drive type-specific continuation logic.
    // If that worker parked after a timeout or restart, an explicit Answer
    // action should requeue this one gate immediately instead of forcing the
    // operator to wait for the broad automatic reminder sweep.
    if (gate.status === "waiting_on_human" && typeof this.requeueWaitingHumanInputJobs === "function") {
      const revived = this.requeueWaitingHumanInputJobs({
        filter: (candidate) => Number(candidate?.id) === gateId,
        reason: "operator explicitly requested this prompt",
      });
      if (Array.isArray(revived) && revived.some((entry) => Number(entry?.job_id) === gateId)) {
        this.display.addEvent?.(`${this.C.cyan}Gate #${gateId} queued for an immediate prompt.${this.C.reset}`);
        this.refreshDisplaySnapshotsForQueue();
        return true;
      }
    }

    // A queued gate has already been requested and will be claimed by the
    // scheduler. Treat the action as accepted so the hotkey does not fall
    // through while the prompt is materializing asynchronously.
    return gate.status === "queued";
  }

  // Returns the reason the gate now records: a resolver's specific reason
  // survives a bare code or a relay of itself (noteHumanGateAnswerNotApplied).
  noteRejectedGateAnswer(gate, reason, { relayed = false } = {}) {
    try { noteHumanGateAnswerNotApplied(gate.id, reason, { relayed }); } catch { /* diagnostics only */ }
    let recorded = reason;
    try { recorded = this.getHumanGate?.(gate.id)?.resolution_error || reason; } catch { /* diagnostics only */ }
    this.logEvent?.({
      work_item_id: gate.work_item_id, job_id: gate.id,
      event_type: EVENT_TYPES.JOB_HUMAN_ANSWER_NOT_APPLIED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Answer to gate #${gate.id} was not applied: ${recorded}`,
      event_json: JSON.stringify({ reason, source: "tui" }),
    });
    this.refreshDisplaySnapshotsForQueue?.();
    return recorded;
  }

  surfaceActionableHumanGates(activeJobs = [], { authoritative = true, explicit = false } = {}) {
    if (!this.display?.askQuestions) return [];
    const candidates = (Array.isArray(activeJobs) ? activeJobs : [])
      .filter((job) => {
        if (
          job?.job_type !== "human_input"
          || job?.status !== "waiting_on_human"
          || humanGateChoices(parseJobPayload(job)).length === 0
        ) return false;
        const contract = this.getHumanGate?.(job.id);
        return humanGateStateAllowsAnswer(contract?.gate_state);
      });
    // Recovery, review and approval gates block execution; present them proactively.
    // A push offer is an out-of-band publication convenience: keep it visible
    // in the queue/Bridge, but only open its prompt after the operator selects
    // Answer. This prevents every boot, snapshot, and idle callback from
    // turning completed work back into an unsolicited question.
    const pending = candidates.filter((job) => (
      parseJobPayload(job)?.subtype !== "push_offer" || explicit
    ));
    // An automatic refresh must not withdraw an explicitly opened push prompt.
    const pendingIds = new Set(candidates.map((job) => Number(job.id)));
    if (authoritative) {
      for (const gateId of this.humanGatePrompts.keys()) {
        if (pendingIds.has(Number(gateId))) continue;
        this.display.cancelQuestionsForJob?.(gateId);
      }
      for (const gateId of this.humanGatePromptSuppressions.keys()) {
        if (pendingIds.has(Number(gateId))) continue;
        this.humanGatePromptSuppressions.delete(gateId);
      }
    }

    const launched = [];
    for (const gate of pending) {
      const payload = parseJobPayload(gate);
      const workItem = this.getWorkItem?.(gate.work_item_id);
      const choices = humanGateChoices(payload);
      const choiceDetails = choices.length ? gateChoiceRecords(tryHumanGateNameForPayload(payload), payload) : [];
      // A replan can carry the operator's account of what went wrong.
      const inputChoices = choices.filter((choice) => choice === "replan"
        && humanGateActionAcceptsFeedback(tryHumanGateNameForPayload(payload), choice));
      const payloadQuestions = Array.isArray(payload.questions)
        ? payload.questions.map((question) => String(question || "").trim()).filter(Boolean)
        : [];
      const questions = payloadQuestions.length > 0
        ? [payloadQuestions.join("\n\n")]
        : [String(payload.prompt || gate.title || "Human input requested")];
      const gateContract = this.getHumanGate?.(gate.id);
      const context = [humanGateContext(workItem, gate, payload),
        gateContract?.resolution_error ? `Previous answer was not applied: ${gateContract.resolution_error}` : null,
      ].filter(Boolean).join("\n\n");
      const generation = String(gateContract?.generation || 1);
      const resurfaceCount = Math.max(
        0,
        Number.parseInt(String(payload._human_prompt_resurface_count || 0), 10) || 0,
      );
      const promptContentHash = createHash("sha256")
        .update(JSON.stringify({ questions, choices, choiceDetails, context }))
        .digest("hex")
        .slice(0, 16);
      const promptSignature = `${generation}:${resurfaceCount}:${promptContentHash}`;
      const activePrompt = this.humanGatePrompts.get(gate.id);
      if (activePrompt) {
        if (this.humanGatePromptSignatures.get(gate.id) === promptSignature) continue;
        // The durable gate was materially revised after this process rendered
        // it. Withdraw the stale question before presenting the new generation;
        // otherwise an innocent approval of the old text could authorize new
        // jobs or operational commands that were never shown to the operator.
        if (typeof this.display.cancelQuestionsForJob !== "function") continue;
        this.display.cancelQuestionsForJob(gate.id);
        if (this.display.hasQuestionsForJob?.(gate.id)) continue;
        if (this.humanGatePrompts.get(gate.id) === activePrompt) {
          this.humanGatePrompts.delete(gate.id);
          this.humanGatePromptSignatures.delete(gate.id);
        }
      } else if (this.display.hasQuestionsForJob?.(gate.id)) {
        continue;
      }
      if (explicit) this.humanGatePromptSuppressions.delete(gate.id);
      else if (this.humanGatePromptSuppressions.get(gate.id) === promptSignature) continue;
      if (!explicit && typeof this.claimHumanGatePromptPresentation === "function") {
        let presentation;
        try {
          presentation = this.claimHumanGatePromptPresentation(gate.id);
        } catch (err) {
          this.humanGatePromptSuppressions.set(gate.id, promptSignature);
          this.display.addEvent?.(`${this.C.red}Gate #${gate.id} presentation could not be reserved: ${err?.message || err}${this.C.reset}`);
          continue;
        }
        if (presentation === false || presentation?.claimed === false) {
          this.humanGatePromptSuppressions.set(gate.id, promptSignature);
          continue;
        }
      }
      // Enter the promise chain before asking the display so a synchronous
      // renderer/input failure follows the same bounded suppression path as
      // an asynchronously rejected prompt.
      let answerSubmitted = false;
      let promptPresented = false;
      const prompt = Promise.resolve().then(() => {
        // A worker can enqueue its lease-owned prompt after the snapshot check
        // above and before this microtask. Leave its answer resolver in charge.
        if (this.display.hasQuestionsForJob?.(gate.id)) return null;
        if (this.humanGatePrompts.get(gate.id) !== prompt) return null;
        promptPresented = true;
        return this.display.askQuestions(
          gate.id,
          questions,
          context,
          gate.work_item_id,
          {
            choices,
            choiceDetails,
            inputChoices,
            promptIdentity: {
              work_item_id: gate.work_item_id ?? null,
              original_job_id: gateContract?.original_job_id
                ?? payload.original_job_id
                ?? payload.plan_job_id
                ?? gate.parent_job_id
                ?? null,
              gate_job_id: gate.id,
              gate_kind: gateContract?.gate_kind
                ?? payload.question_kind
                ?? payload.subtype
                ?? payload.review_type
                ?? "human_input",
              question_generation: generation,
              gate_generation: generation,
              age_ms: Number.isFinite(Date.parse(gate.created_at || ""))
                ? Math.max(0, Date.now() - Date.parse(gate.created_at))
                : null,
            },
          },
        );
      }).then(async (answers) => {
        if (!promptPresented) return null;
        answerSubmitted = true;
        const typed = firstPromptAnswer(answers);
        const noted = inputChoices.find((choice) => typed.startsWith(`${choice}: `));
        const answer = noted || typed;
        const feedback = noted ? typed.slice(noted.length + 2).trim() : "";
        const action = choices.find((choice) => choice === answer)
          || choices.find((choice) => choice.toLowerCase() === answer.toLowerCase());
        const freshGate = this.getJob?.(gate.id);
        if (!freshGate || freshGate.status !== "waiting_on_human") return null;
        if (!action) {
          this.noteRejectedGateAnswer(gate, `Choose ${choices.join(" or ")}`);
          this.humanGatePromptSuppressions.delete(gate.id);
          this.display.addEvent?.(`${this.C.yellow}Gate #${gate.id} was not resolved: choose ${choices.join(" or ")}. It remains parked; press Answer to retry.${this.C.reset}`);
          return { ok: false, reason: "invalid_human_gate_answer" };
        }
        const actionSequence = ++this.humanGateActionSequence;
        const result = await this.answerWorkItemQuestionChoice({
          action_id: `tui-gate:${gate.id}:${generation}:${this.humanGateSessionToken}:${actionSequence}:${action}`,
          work_item_id: String(gate.work_item_id),
          job_id: String(gate.id),
          question_id: `gate:${gate.id}:0`,
          question_generation: generation,
          choice_id: action,
          ...(feedback ? { feedback } : {}),
          source: "tui",
          author: "operator",
        }, {
          executeTransition: this.executeHumanGateTransition,
        });
        const accepted = result?.outcome === "accepted" || result?.ok === true;
        if (!accepted) {
          let reason = result?.message || result?.safe_reason || result?.reason || result?.outcome || "Answer was not applied";
          if (this.getJob?.(gate.id)?.status === "waiting_on_human") {
            // Relays the resolver's refusal; it decided whether to ask again.
            reason = this.noteRejectedGateAnswer(gate, reason, { relayed: true });
            this.humanGatePromptSuppressions.delete(gate.id);
          }
          this.display.addEvent?.(`${this.C.yellow}Gate #${gate.id} could not be resolved: ${reason}. It remains parked; press Answer to retry.${this.C.reset}`);
          return result;
        }
        this.humanGatePromptSuppressions.delete(gate.id);
        this.display.addEvent?.(`${this.C.green}Gate #${gate.id} resolved with ${action}${feedback ? " and your input" : ""}.${this.C.reset}`);
        this.refreshWorkItemStatus?.(gate.work_item_id);
        this.refreshDisplaySnapshotsForQueue();
        return result;
      }).catch((err) => {
        const message = String(err?.message || err || "");
        if (!/Prompt withdrawn|Display aborted/i.test(message)) {
          if (this.getJob?.(gate.id)?.status === "waiting_on_human") {
            this.noteRejectedGateAnswer(gate, message);
            if (answerSubmitted) this.humanGatePromptSuppressions.delete(gate.id);
            else this.humanGatePromptSuppressions.set(gate.id, promptSignature);
          }
          this.display.addEvent?.(`${this.C.red}Gate #${gate.id} prompt failed: ${message}${this.C.reset}`);
        }
        return null;
      }).finally(() => {
        if (this.humanGatePrompts.get(gate.id) === prompt) {
          this.humanGatePrompts.delete(gate.id);
          this.humanGatePromptSignatures.delete(gate.id);
        }
      });
      this.humanGatePrompts.set(gate.id, prompt);
      this.humanGatePromptSignatures.set(gate.id, promptSignature);
      launched.push(prompt);
    }
    return launched;
  }

  surfacePlanApprovalGates(activeJobs = []) {
    return this.surfaceActionableHumanGates(
      (Array.isArray(activeJobs) ? activeJobs : []).filter((job) => (
        parseJobPayload(job)?.subtype === "plan_approval"
      )),
    );
  }

  // Manual review can create a gate after the scheduler has stopped. Present
  // it here and await its transition before the merge queue/closeout settles.
  async resolveReviewMergeGate(jobs = []) {
    const gates = jobs.filter((job) => job.job_type === "human_input" && job.status === "waiting_on_human"
      && [MERGE_FAILURE_RECOVERY_REVIEW_TYPE, MERGE_VERIFICATION_REVIEW_TYPE]
        .includes(parseJobPayload(job).review_type));
    if (!gates.length || !this.display?.askQuestions) return;
    const display = this.display;
    const mode = display._mode;
    const rightMode = display._rightMode;
    // Preserve the approval data and resolver: resetting approval here would
    // strand enterApprovalMode(), while leaving it active hides question keys.
    display._mode = "normal";
    display._rightMode = "log";
    try {
      this.surfaceActionableHumanGates(gates, { authoritative: false, explicit: true });
      await Promise.resolve(); // let askQuestions enqueue before selecting it
      display._startAnsweringForJob?.(gates[0].id);
      display.requestRender?.({ force: true });
      await Promise.all(gates.map((gate) => this.humanGatePrompts.get(gate.id)));
    } finally {
      if (!display._aborted) display._mode = mode;
      display._rightMode = rightMode;
      display.requestRender?.({ force: true });
    }
  }

  inject(description) {
    const title = description.split("\n")[0].slice(0, 100);
    const mode = this.inferWiMode(description) || "build";
    const deepthinkBudget = "normal";
    const item = this.createWorkItem(title, description, "normal", {
      source: "inject",
      mode,
      mode_source: "inferred",
      metadata: this.researchBudgetMetadata({}, deepthinkBudget),
    });
    this.updateWorkItemStatus(item.id, "planning");
    this.createInitialResearchOrPlanJob(item, {
      deepthinkBudget,
      source: "tui_inject",
      redTeamPlan: this.shouldUseRedTeamPlanForWorkItem(item),
      routing: this.classifyResearchForRouting({ workItem: item, mode, source: "tui_inject", live: true }),
    });
  }

  image(prompt) {
    const imageRoute = resolveImageExecutionProvider({ needs_image_generation: true });
    if (!imageRoute.readiness.ready) {
      this.display?.addEvent?.(`${this.C?.red || ""}${NO_IMAGE_PROVIDERS_AVAILABLE}${this.C?.reset || ""}`);
      return null;
    }

    const title = prompt.split("\n")[0].slice(0, 100);
    const item = this.createWorkItem(title, prompt, "normal", {
      source: "image",
      mode: "image",
      mode_source: "explicit",
    });
    this.ensureArtifactDirs(this.wiScopeId(item.id), "image", this.projectDir);
    const outputRoot = this.artifactsDir(this.wiScopeId(item.id), this.projectDir).replace(/\\/g, "/");
    const imgProvider = imageRoute.provider;

    this.updateWorkItemStatus(item.id, "running");
    this.createJob({
      work_item_id: item.id,
      job_type: "artificer",
      title: `Generate: ${title.slice(0, 70)}`,
      priority: "normal",
      ...this.roleExecutionForBudget("artificer"),
      provider: imgProvider,
      payload_json: JSON.stringify(buildImageInjectionPayload({ prompt, outputRoot })),
    });
  }

  kill(jobId) {
    const killed = this.worker.killJob(jobId, "user_canceled");
    if (killed) {
      this.display.addEvent(`${this.C.red}⚡ Cancellation requested for job #${jobId} — use Retry to run it again${this.C.reset}`);
    } else {
      this.display.addEvent(`${this.C.yellow}No active process found for job #${jobId}${this.C.reset}`);
    }
  }

  nudge(jobId, correction, agentCallId = null) {
    if (agentCallId) {
      const call = getAgentCallById(agentCallId);
      if (!call || call.job_id !== jobId || call.status !== "running") throw new Error("Selected child has finished; select a running agent");
    }
    const job = this.getJob(jobId);
    // A finished job can never retrieve guidance — refuse instead of telling
    // the operator "agent will retrieve it live" about a nudge that would sit
    // pending until the finalizer sweep expires it.
    const status = String(job?.status || "");
    if (TERMINAL_JOB_STATUSES.includes(status)) {
      this.display.addEvent(`${this.C.yellow}Job #${jobId} is already ${status} — feedback cannot be delivered to it.${this.C.reset}`);
      return;
    }
    createOperatorNudge({
      work_item_id: job?.work_item_id,
      job_id: jobId,
      agent_call_id: agentCallId,
      body: correction,
      source: "terminal",
    });

    this.display.addEvent(`${this.C.cyan}✎ Feedback queued for ${agentCallId ? `child call #${agentCallId}` : `job #${jobId}`} — agent will retrieve it live${this.C.reset}`);
  }

  async killWorkItem(wiId) {
    const wi = this.getWorkItem(wiId);
    if (!wi) return;

    const canceled = this.cancelWorkItemJobs(wiId);
    this.updateWorkItemStatus(wiId, "canceled");

    this.logEvent({
      work_item_id: wiId,
      event_type: EVENT_TYPES.WORK_ITEM_CANCELED,
      actor_type: EVENT_ACTORS.HUMAN,
      message: `Work item canceled by user (${canceled.length} job(s) canceled)`,
    });

    this.display.addEvent(`${this.C.red}✗ WI#${wiId} canceled; waiting for active workers to stop${this.C.reset}`);
    const cleanupRunner = typeof this.cleanupWiBranchAsync === "function"
      ? this.cleanupWiBranchAsync
      : null;
    try {
      if (typeof this.worker.abortWorkItemAndWait !== "function") {
        // Compatibility callers may lack the execution registry. Request
        // cancellation, but never infer quiescence from the display alone.
        for (const [jobId, w] of this.display.workers) {
          if (Number(w.workItemId) === Number(wiId)) this.worker.killJob(jobId, "work_item_canceled");
        }
        this.display.addEvent(`${this.C.yellow}WI#${wiId} cleanup deferred: worker completion unavailable${this.C.reset}`);
        return;
      }
      if (!await this.worker.abortWorkItemAndWait(wiId)) {
        this.display.addEvent(`${this.C.yellow}WI#${wiId} cleanup deferred: workers are still stopping; worktree retained${this.C.reset}`);
        return;
      }
      if (!wi.branch_name) return;
      const freshWi = this.getWorkItem(wiId);
      if (!freshWi || freshWi.status !== "canceled" || freshWi.branch_name !== wi.branch_name) return;
      if (!cleanupRunner) {
        this.display.addEvent(`${this.C.yellow}WI#${wiId} branch cleanup skipped: async cleanup unavailable${this.C.reset}`);
        return;
      }
      const cleanupOk = await cleanupRunner(freshWi, { clearMergeState: true });
      if (!cleanupOk) {
        this.display.addEvent(`${this.C.red}✗ WI#${wiId} branch cleanup failed${this.C.reset}`);
        return;
      }
      this.display.addEvent(`${this.C.green}✓ WI#${wiId} branch/worktree cleaned up${this.C.reset}`);
    } catch (err) {
      this.display.addEvent(`${this.C.red}✗ WI#${wiId} branch cleanup failed: ${String(err?.message || err)}${this.C.reset}`);
    } finally {
      this.refreshDisplaySnapshotsForQueue();
      this.display.requestRender?.({ reason: "event" });
    }
  }

  skip(jobId) {
    try {
      const job = this.getJob(jobId);
      if (!job) return;

      const skipped = this.skipJob(jobId);
      if (skipped) {
        this.refreshWorkItemStatus(job.work_item_id);
        this.display.addEvent(`${this.C.yellow}⏭ Skipped job #${jobId}: ${job.title.slice(0, 50)} — downstream unblocked${this.C.reset}`);
      } else {
        this.display.addEvent(`${this.C.yellow}Cannot skip job #${jobId} (${job.status})${this.C.reset}`);
      }
    } catch (err) {
      this.display.addEvent(`${this.C.red}Skip failed for job #${jobId}: ${err.message}${this.C.reset}`);
    }
  }

  /**
   * Whether merged work is waiting to be pushed: an open push offer exists.
   * The run screen asks on every render, so the answer is kept briefly.
   */
  deployAvailable() {
    const nowMs = Date.now();
    if (this.deployAvailableChecked && nowMs - this.deployAvailableChecked.at < 2_000) return this.deployAvailableChecked.value;
    let value = false;
    try { value = findOpenPushOfferJob() != null; } catch { value = false; }
    this.deployAvailableChecked = { at: nowMs, value };
    return value;
  }

  /** The deploy key: `posse deploy` with the terminal, then back to the run. */
  deployPending() {
    if (this.foregroundCommandActive()) {
      this.display.addEvent(`${this.C.dim}Another command has the terminal${this.C.reset}`);
      return;
    }
    this.trackSessionCommand(this.runForegroundSessionCommand(["deploy"], { tag: "deploy" })
      .catch((err) => {
        this.display.addEvent(err?.cancelled
          ? `${this.C.dim}Deploy canceled; nothing was pushed${this.C.reset}`
          : `${this.C.red}Deploy failed: ${err?.message || err}${this.C.reset}`);
      })
      .finally(() => {
        this.deployAvailableChecked = null;
        this.display.requestRender?.({ force: true });
      }));
  }

  reviewPending() {
    if (this.liveReviewPromise) {
      this.display.addEvent(`${this.C.dim}Review is already open/running${this.C.reset}`);
      return;
    }
    this.liveReviewPromise = this.runLiveReview(this.display, {
      resolveMergeGate: (jobs) => this.resolveReviewMergeGate(jobs),
    })
      .catch((err) => {
        if (typeof this.display._resetApprovalState === "function") {
          this.display._resetApprovalState();
        } else {
          this.display._mode = "normal";
        }
        this.display.addEvent(`${this.C.red}Review failed: ${err.message}${this.C.reset}`);
        this.display.requestRender({ force: true });
      })
      .finally(() => {
        this.liveReviewPromise = null;
      });
  }

  ask(question) {
    const title = question.split("\n")[0].slice(0, 100);
    const deepthinkBudget = "normal";
    const item = this.createWorkItem(title, question, "normal", {
      source: "ask",
      mode_source: "explicit",
      metadata: this.researchBudgetMetadata({ mode: "question" }, deepthinkBudget),
    });
    this.updateWorkItemStatus(item.id, "planning");
    this.classifyResearchForRouting({ workItem: item, mode: "question", source: "tui_ask", live: true });

    this.createJob({
      work_item_id: item.id,
      job_type: "research",
      title: `Ask: ${title.slice(0, 60)}`,
      priority: "normal",
      ...this.roleExecutionForBudget("research", deepthinkBudget),
      payload_json: JSON.stringify(this.researchPayload({}, deepthinkBudget)),
    });
  }
}
