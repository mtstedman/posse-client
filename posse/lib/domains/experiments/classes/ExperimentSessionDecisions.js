// A role decision through the role's long-lived session (ExperimentRoleSessions). The runner's lookups and
// the role's final tools are served on the role's gate and fixed for the session; the decision is one
// provider turn, ended by a final tool. A lookup is counted, nudged or refused when it is called, and its
// result is the new information: the role's state is not rebuilt and sent again.
import { AGENT_DISPATCH_PROTOCOL, AGENT_INPUT_IMAGES } from "../../../catalog/agent.js";
import { EXPERIMENT_CORPUS_CASES_TOOL } from '../../../catalog/experiment-inspection.js';
import { EXPERIMENT_DIAGNOSTIC_ROLE as DIAGNOSTIC } from "../../../catalog/experiments.js";
import { EXPERIMENT_READ_TOOL as readTool, EXPERIMENT_SEARCH_TOOL as searchTool, EXPERIMENT_DIAGNOSIS_TOOL as diagnosisTool, EXPERIMENT_DECLINE_TOOL as declineTool,
  EXPERIMENT_IDEA_LIMITS, EXPERIMENT_SOURCE_LIMITS, EXPERIMENT_LOOKUP_OVERTIME as OVERTIME } from "../../../catalog/experiment-runner.js";
import { EXPERIMENT_RELICS_TOOL as relicsTool, EXPERIMENT_RELIC_TOOL as relicTool } from '../../../catalog/experiment-relics.js';
import { validateToolArguments } from "../../../shared/tools/functions/schema-validation.js";
import { mcpContentResult } from "../../../shared/tools/functions/mcp-content-result.js";
import { experimentSkillContext, experimentSkillTools, experimentSkillSession } from '../functions/skills.js';
import { experimentBudgetNudge } from '../functions/budget.js';
import { corpusInspectionCases } from '../functions/corpus-inspection.js';
import { visibleEvaluation } from '../functions/holdout.js';
import { listRelics } from '../functions/relic-view.js';
import { EXPERIMENT_CORPUS_EVALUATION_SCHEMA } from '../../../catalog/experiment-corpus.js';
import { actionSummary, recordContextUsage, rememberSourceRead, sourcePacket, lookupDiagnostic } from "../functions/agent-context.js";
import { recordExperimentPrompt } from '../functions/prompt-log.js';
import { inlineImageAccepted } from '../functions/visual-evidence.js';
import { roleSourceState, lookupStanding, diagnosisWithViews, declineWithInspection, sessionOpening, sessionUpdate, rememberThreadSource, SESSION_TURN_SECONDS, SESSION_CALLS_EXHAUSTED, SESSION_HELD_CALLS, SESSION_ROUTE_LOOKUP_RULE, SESSION_ROUTE_FILE_LOOKUP_RULE, SESSION_READ_TOOL, sessionSystemPrompt,
  sessionHeldSource, lookupRounds, sessionCallCeiling } from '../functions/role-sessions.js';
import { FATAL, SESSION_RULE, usageKnown, recordSessionTools, recordLookupRound, pricedStats } from '../functions/runner-calls.js';

const only = tools => [...new Map(tools.map(tool => [tool.name, tool])).values()];
// Lookups only read, so they are declared read-only, which lets Claude Code run a reply's lookups side by
// side. image.transform keeps the image artifacts later transforms start from, and the final tools end the
// turn: neither is marked.
const KEEPS_STATE = new Set(["image.transform"]);
const declared = (tools, terminal = false) => tools.map(({ name, description, parameters }) => ({ name, description, parameters,
  ...(terminal ? { terminal: true } : KEEPS_STATE.has(name) ? {} : { readOnly: true }) }));
// A picture travels inside the lookup result that produced it.
const withImages = (value, images) => images?.length
  ? mcpContentResult(JSON.stringify(value), images.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType }))) : value;
// A turn's usage so far: each provider request as the provider reported it, priced on its own.
const reported = (route, progress) => {
  const used = { inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUsd: 0, requests: progress.size };
  for (const segment of progress.values()) {
    const tokens = field => Math.max(0, Number(segment?.[field]) || 0);
    const priced = pricedStats(route, { modelName: segment?.modelName, inputTokens: tokens("inputTokens"), cachedInputTokens: tokens("cachedInputTokens"),
      cacheCreationInputTokens: tokens("cacheCreationInputTokens"), outputTokens: tokens("outputTokens") });
    for (const field of ["inputTokens", "cachedInputTokens", "cacheCreationInputTokens", "outputTokens"]) used[field] += priced[field];
    used.costUsd = used.costUsd == null || priced.costUsd == null ? null : used.costUsd + priced.costUsd;
  }
  return used;
};

// What a posse-remote older than 0.1.81 answers to pictures on a role session.
const PICTURES_REFUSED = /inline images require a fresh supported agent decision/;

export class ExperimentSessionDecisions {
  // `clock`: milliseconds, for telling the lookups of one reply from the next (lookupRounds).
  constructor(runner, { clock = () => performance.now() } = {}) { this.runner = runner; this.clock = clock; }
  // Pictures the harness attaches to a decision ride on the provider's own input (the Codex CLI takes them on
  // a fresh or resumed thread); a provider that takes none decides that one as a single request.
  carries(route, images = []) { return !images?.length || (AGENT_INPUT_IMAGES.providers.includes(route.provider) && images.every(inlineImageAccepted)); }

  /** A writer, assessor or diagnostic decision. Returns the final call, like sourceDecision. */
  async source(record, role, { route, context, finalTools, accepted, candidate, reads, lookupTurns = EXPERIMENT_SOURCE_LIMITS.lookupTurns, extra = [], shown = [], inspected = [] }, signal) {
    const runner = this.runner;
    // Held-out cases are absent from everything a role can list, view or transform.
    const evaluation = visibleEvaluation(record.setup.plan, runner.service.evaluations[record.setup.plan.evaluation.ref]);
    if (candidate && typeof candidate === "object") runner.sessionCandidates.set(record.id, candidate); else runner.sessionCandidates.delete(record.id);
    const corpus = runner.corpusLookups(evaluation, signal, record.setup.plan), resourceTools = corpus.map(item => item.tool);
    const skillTools = experimentSkillTools(record.setup.skills, role), skillSession = experimentSkillSession(record.setup.skills, evaluation, role);
    const skillContext = experimentSkillContext(record.setup.skills, role);
    const workspace = runner.sessionReads(record, role) ? runner.sessionWorkspace(record, role, record.setup.models[role]) : null, selfRead = !!workspace;
    // Every lookup is a tool of its own: calls made side by side in one reply are the batch. A role with a
    // workspace reads source only with its granted file tools; one without reads with test.read and test.search.
    const lookupTools = only([...(selfRead ? [] : [SESSION_READ_TOOL, searchTool]), ...resourceTools, ...skillTools, ...extra.map(item => item.tool)]);
    // The final tools are declared in the form they are checked in. A diagnosis with shown images cites them;
    // a writer's decline names the failed operation or null, as a single request asks once an inspection
    // failed: in a session the tools are fixed, so that form is the one it always has.
    // The single request's allowance in lookup turns, counted here in rounds: the lookups one reply makes together.
    const allowed = lookupTurns, overtime = Math.ceil(allowed * OVERTIME), rounds = lookupRounds(() => this.clock());
    // A diagnosis also cites the relics it views during the turn (each gets the next evidence_view_id), but its
    // tools are declared once: view_id is declared up to every view the turn could add, one per runner tool
    // call, and the final call is held to the views actually seen (viewsSeen).
    const views = role === DIAGNOSTIC && (inspected.length || extra.some(item => item.image));
    const finals = finalTools.map(tool => views && tool.name === diagnosisTool.name ? diagnosisWithViews(inspected.length + sessionCallCeiling(allowed + overtime))
      : role === "writer" && tool.name === declineTool.name ? declineWithInspection(declineTool) : tool);
    const viewsSeen = call => {
      const index = (call.arguments.findings || []).findIndex(item => item.view_id > inspected.length);
      if (index >= 0) throw new Error(`Invalid runner tool request: arguments.findings[${index}].view_id must be <= ${inspected.length}`);
    };
    let inspectionError = null, memory = null;
    const state = () => roleSourceState({ role, context, skillContext, packet: sourcePacket(reads, {}, EXPERIMENT_SOURCE_LIMITS.workingSetBytes),
      held: sessionHeldSource(reads), lookupRule: selfRead ? SESSION_ROUTE_FILE_LOOKUP_RULE : SESSION_ROUTE_LOOKUP_RULE, remaining: allowed - rounds.counted,
      open: allowed - rounds.counted > -overtime, skillState: skillSession?.context(), overtime, session: true });
    // A lookup runs, then is counted and recorded only once its result is delivered (`deliver`): a call the
    // provider stopped waiting for is neither counted nor remembered. A round not yet delivered holds a place
    // in the allowance, so rounds started side by side cannot pass it together; a lookup joining a round
    // takes no further place.
    const lookup = async (name, args, waiting) => {
      const place = rounds.start(taken => {
        if (allowed - taken <= -overtime) throw new Error(lookupStanding(role, { remaining: allowed - taken, overtime }).source_limit);
      }, waiting);
      try { runner.check(record, signal); } catch (error) { place.abandon(); throw error; }
      const call = { name, arguments: args }, extraTool = extra.find(item => item.tool.name === name);
      let result, view = null, failedView = null;
      try {
        if (skillTools.some(tool => tool.name === name)) view = await skillSession.execute(call, signal);
        else if (extraTool?.image) view = await extraTool.run(args);
        else if (extraTool) result = await extraTool.run(args);
        else if ([readTool.name, searchTool.name].includes(name)) result = await runner.lookup(record, call, accepted, candidate, signal, reads);
        else if (name === EXPERIMENT_CORPUS_CASES_TOOL.name) result = corpusInspectionCases(evaluation, args);
        else view = await corpus.find(item => item.tool.name === name).run(args);
      } catch (error) {
        if (signal.aborted || FATAL.includes(error.code)) { place.abandon(); throw error; }
        result = { error: error.message };
        if (extraTool?.image || args.format === 'image' || name === 'image.transform') failedView = { operation: name, detail: String(error.message).slice(0, 300), last: String(error.message).slice(0, 200) };
      }
      try { runner.check(record, signal); } catch (error) { place.abandon(); throw error; }
      const deliver = () => {
        recordLookupRound(record, role, place.deliver());
        let images = [];
        if (view) {
          result = view.result;
          if (view.images?.length) {
            if (name !== 'image.transform') skillSession?.releasePreview();
            result = { ...result, image_preview: true }; images = view.images;
          }
        }
        if (failedView) {
          inspectionError = { operation: failedView.operation, detail: failedView.detail };
          record.view_errors = { count: (record.view_errors?.count || 0) + 1, last: failedView.last };
        }
        if (name === readTool.name && typeof result.content === "string") result = actionSummary({ action: readTool.name, result: { tool: name, request: args, ...result } }, EXPERIMENT_SOURCE_LIMITS.contextBytes).result;
        record.last_lookup = lookupDiagnostic(role, rounds.counted, allowed, call, result); runner.save(record);
        rememberSourceRead(reads, { tool: name, request: args, ...result });
        rememberThreadSource(memory, reads.entries);
        return withImages({ ...result, ...(inspectionError ? { inspection_error: inspectionError } : {}), ...lookupStanding(role, { remaining: allowed - rounds.counted, overtime }) }, images);
      };
      return { deliver, abandon: place.abandon };
    };
    try {
      return await this.decide(record, role, { route, workspace, finals, ...(views ? { accept: viewsSeen } : {}), lookupTools, lookup, allowance: allowed + overtime, shown,
        opening: thread => sessionOpening(memory = thread, state()),
        update: (thread, changed) => sessionUpdate(memory = thread, state(), { always: ["source_lookups_remaining"], changed }) }, signal);
    } finally { skillSession?.clear(); }
  }

  /** An idea decision: `state`, `take` and the tools are the idea role's own (ExperimentRunner.ideaBrief). */
  async idea(record, c, { route, state, take, files, reads, ideaTool, prepareTool, skillTools, skillSession, skills, relics, diagnosed, previous, remember }, signal) {
    const runner = this.runner;
    const workspace = runner.sessionReads(record, "idea") ? runner.sessionWorkspace(record, "idea", record.setup.models.coordinator) : null;
    // As for source decisions: no batch tool, and source through the granted file tools when there is a workspace.
    const lookupTools = [...(diagnosed || workspace ? [] : [SESSION_READ_TOOL, searchTool]), ...skillTools, ...(skills.length ? [EXPERIMENT_CORPUS_CASES_TOOL] : []), ...(relics ? [relicsTool, relicTool] : [])];
    // As for source lookups: the single request's allowance, counted in rounds.
    const allowed = EXPERIMENT_IDEA_LIMITS.lookups, rounds = lookupRounds(() => this.clock());
    let memory = null;
    // As for source lookups: run, then count and record only once the result is delivered.
    const lookup = async (name, args, waiting) => {
      const place = rounds.start(taken => {
        if (taken >= allowed) throw new Error("Source lookup allowance is exhausted. Delegate deeper source discovery to the editor.");
      }, waiting);
      try { runner.check(record, signal); } catch (failure) { place.abandon(); throw failure; }
      const call = { name, arguments: args };
      let result, images = [], error = null;
      try {
        if (skillTools.some(tool => tool.name === name)) {
          const viewed = await skillSession.execute(call, signal); result = viewed.result;
          if (viewed.images.length) { images = viewed.images; result = { ...result, image_preview: true }; }
        }
        else if (name === relicsTool.name) result = listRelics(relics, args);
        else if (name === relicTool.name) {
          const viewed = await runner.viewRelic(relics, args, { signal }); result = viewed.result;
          if (viewed.images.length) { images = viewed.images; result = { ...result, image_preview: true }; }
        }
        else if (name === EXPERIMENT_CORPUS_CASES_TOOL.name) {
          const evaluation = visibleEvaluation(c.plan, runner.service.evaluations[c.plan.evaluation.ref]);
          if (evaluation?.schema !== EXPERIMENT_CORPUS_EVALUATION_SCHEMA) throw Error('This experiment has no corpus resources.');
          result = corpusInspectionCases(evaluation, args);
        } else result = await runner.lookup(record, call, files, null, signal, reads);
      }
      catch (failure) {
        if (signal.aborted || FATAL.includes(failure.code)) { place.abandon(); throw failure; }
        error = String(failure.message).slice(0, 1000);
      }
      const deliver = () => {
        recordLookupRound(record, "idea", place.deliver());
        if (error) previous = { action: name, arguments: args, error };
        else {
          rememberSourceRead(reads, { tool: name, request: args, ...result });
          previous = { action: name, arguments: args, result };
        }
        remember(previous);
        rememberThreadSource(memory, reads.entries);
        return withImages({ ...(error ? { error } : result), source_lookups_remaining: allowed - rounds.counted }, images);
      };
      return { deliver, abandon: place.abandon };
    };
    const full = () => state({ remaining: allowed - rounds.counted, notes: "", previous, lookupRule: workspace ? SESSION_ROUTE_FILE_LOOKUP_RULE : SESSION_ROUTE_LOOKUP_RULE, session: true });
    try {
      const final = await this.decide(record, "idea", { route, workspace, finals: [ideaTool, prepareTool], allowance: allowed,
        accept: call => take(call, { check: true }), lookupTools, lookup,
        opening: thread => sessionOpening(memory = thread, full()),
        update: (thread, changed) => sessionUpdate(memory = thread, full(), { always: ["source_lookups_remaining"], changed }) }, signal);
      return take(final);
    } finally { skillSession?.clear(); runner.keepSource(record, "idea", reads); }
  }

  // One decision: a turn of the role's session, and at most one more on the same thread when the role
  // ended its turn without calling a final tool (as a single decision gets one correction).
  async decide(record, role, { route, workspace, finals, accept = () => {}, lookupTools, lookup, allowance, opening, update, shown = [] }, signal) {
    let final = null;
    const isFinal = name => finals.some(tool => tool.name === name);
    // Lookups the role was told failed because the provider stopped waiting for them (its deadline passed, or
    // its dispatch ended), while the run went on. Only these are reused: the same tool and arguments again on
    // the same thread, or the provider resending the same call id in the same dispatch, gets that run's
    // result instead of running it twice. Call ids are a counter each dispatch restarts, so they are keyed to
    // the dispatch. A held result is delivered at most once, fresh calls always run (side by side too), and
    // at most SESSION_HELD_CALLS runs are held.
    const held = new Map();
    const forget = entry => { for (const key of entry.keys) if (held.get(key) === entry) held.delete(key); };
    const hold = entry => {
      for (const key of entry.keys) held.set(key, entry);
      const entries = [...new Set(held.values())];
      for (const old of entries.slice(0, Math.max(0, entries.length - SESSION_HELD_CALLS))) { forget(old); old.outcome.then(outcome => outcome.value?.abandon()); }
    };
    const run = async (name, args, { signal: waiting = null, toolCallId = null, dispatch = null, thread = null, budget = () => {} }) => {
      const fingerprint = JSON.stringify([thread, name, args]), callKey = toolCallId && dispatch ? JSON.stringify([dispatch, toolCallId]) : null;
      let entry = [callKey && held.get(callKey), held.get(fingerprint)].find(item => item && item.fingerprint === fingerprint);
      if (entry) forget(entry);
      else {
        // A new run starts another provider request; a held one already ran.
        budget();
        entry = { fingerprint, outcome: lookup(name, args, waiting).then(value => ({ value }), error => ({ error })) };
      }
      entry.keys = [fingerprint, ...(callKey ? [callKey] : [])];
      const outcome = await new Promise(resolve => {
        if (!waiting) return void entry.outcome.then(resolve);
        const stopped = () => resolve(null);
        waiting.addEventListener("abort", stopped, { once: true });
        entry.outcome.then(value => { waiting.removeEventListener("abort", stopped); resolve(waiting.aborted ? null : value); });
      });
      if (!outcome) {
        hold(entry);
        throw new Error(`The ${name} call did not answer in time. It may still be running; calling it again with the same arguments returns its result without running it twice.`);
      }
      if (outcome.error) throw outcome.error;
      return outcome.value.deliver();
    };
    const handler = async (name, args, context = {}) => {
      if (final) throw new Error("Your turn has already ended. No tool ran.");
      if (context.signal?.aborted) throw new Error(`Tool ${name} was cancelled before it ran. No tool ran.`);
      const tool = (isFinal(name) ? finals : lookupTools).find(item => item.name === name);
      if (!tool) throw new Error("Invalid runner tool request: choose an available tool.");
      // Checked as a single decision checks a returned call; a refused call is not counted as a lookup.
      const validation = validateToolArguments(tool, args ?? {});
      if (!validation.ok) throw new Error(`Invalid runner tool request: ${validation.message}`);
      if (!isFinal(name)) return run(name, args, context);
      await accept({ name, arguments: args });
      // A final call whose answer the provider no longer waits for is not the decision: the role was told it failed.
      if (context.signal?.aborted) throw new Error(`Tool ${name} was cancelled before its result was delivered. Nothing was decided.`);
      final = { name, arguments: args };
      return { accepted: true };
    };
    const callerTools = [...declared(finals, true), ...declared(lookupTools.filter(tool => !isFinal(tool.name)))];
    // A turn's runner tool calls, refused and invalid ones included, are bounded: what its lookup rounds may
    // carry, and a few more.
    const turn = { route, workspace, callerTools, handler, isFinal, ended: () => !!final, ceiling: sessionCallCeiling(allowance), opening };
    const correction = `Your response did not request a valid tool: Expected one runner tool request. Return exactly one request using one of: ${finals.map(tool => tool.name).join(", ")}. Match its declared argument schema. Do not claim execution or give a final answer.`;
    await this.turn(record, role, { ...turn, update, images: shown }, signal);
    if (final) return final;
    await this.turn(record, role, { ...turn, update: () => correction, images: [] }, signal);
    if (final) return final;
    throw new Error("Invalid runner tool request: Expected one runner tool request.");
  }

  // One paid turn, accounted like a single decision request (ExperimentRunner.decision). model_calls counts
  // provider requests on this route: the turn counts one when it starts and one for each further request
  // the provider reports (after a lookup, a file read, or the closing reply), as a single decision counts
  // each lookup turn. Spend, tokens and requests are checked while the turn runs: before each lookup is run,
  // and after each request the provider reports. Past a limit the turn may still make one more request (the
  // one that may bring its final call); the next ends the turn, so it overruns by at most one request.
  async turn(record, role, { route, workspace, callerTools, handler, isFinal, ended, ceiling, opening, update, images }, signal) {
    const runner = this.runner, config = record.setup.models[role === "idea" ? "coordinator" : role];
    const thread = runner.roleSessions.threadTokens?.(record.id, role) || 0;
    const { promptLog, limit, slow } = await runner.beginCall(record, role, signal, SESSION_TURN_SECONDS);
    // The budget nudge changes with every call, so it comes after what the thread is sent.
    const nudge = experimentBudgetNudge(record, runner.now()), nudged = text => nudge ? `${text}\n\n${nudge}` : text;
    const systemPrompt = `${sessionSystemPrompt(runner.systemPrompt(record, role))}${workspace ? `\n\n${SESSION_RULE}` : ""}`;
    // A lookup that ends the step (stop, budget, fence) ends the turn too, not only the tool call.
    const stop = new AbortController();
    let failure = null, request = null, outcome = null, calls = 0, sentChars = 0, overLimit = false;
    const halt = error => { failure ||= error; if (!stop.signal.aborted) stop.abort(error); };
    const progress = new Map();
    const budget = () => {
      const used = reported(route, progress);
      runner.check(record, signal, true, { spend_usd: used.costUsd || 0, tokens: used.inputTokens + used.outputTokens, model_calls: Math.max(0, used.requests - 1) });
    };
    const served = async (name, args, context) => {
      try {
        if (++calls > ceiling) throw Object.assign(new Error(`This turn made more than ${ceiling} runner tool calls and was ended.`), { code: SESSION_CALLS_EXHAUSTED });
        // A lookup's result starts another request; the final call ends the turn and is always taken.
        return await handler(name, args, { ...context, budget: isFinal(name) ? () => {} : budget });
      } catch (error) {
        if (signal.aborted || FATAL.includes(error.code) || error.code === SESSION_CALLS_EXHAUSTED) halt(error);
        throw error;
      }
    };
    const onUsageSegment = segment => {
      progress.set(segment?.requestOrdinal ?? progress.size + 1, segment);
      if (failure || ended()) return;
      try { budget(); overLimit = false; } catch (error) { if (overLimit) halt(error); else overLimit = true; }
    };
    // What a turn is charged: the provider's totals; else, once its final call was taken, what it reported per
    // request; else an estimate of the input it was sent (its thread and this prompt) at full price.
    const settled = stats => {
      const priced = pricedStats(route, stats || {});
      if (usageKnown(priced)) return priced;
      const used = reported(route, progress);
      if (used.requests && usageKnown(used)) return { ...priced, ...used, usage_source: "reported" };
      return { ...priced, ...pricedStats(route, { inputTokens: Math.max(thread, Math.ceil(sentChars / 4)), outputTokens: 0 }), usage_source: "estimated" };
    };
    const account = stats => {
      runner.charge(record, stats);
      record.usage.model_calls += Math.max(0, progress.size - 1);
      const mine = record.role_sessions || {};
      record.role_sessions = { ...mine, requests: (mine.requests || 0) + Math.max(1, progress.size), ...(stats.usage_source ? { [`usage_${stats.usage_source}`]: (mine[`usage_${stats.usage_source}`] || 0) + 1 } : {}) };
      runner.save(record);
    };
    let cut = false;
    try {
      outcome = await runner.roleSessions.turn({ runId: record.id, runnerRole: role, providerName: route.provider, key: runner.service.campaigns.files(record.id).snapshot_digest,
        files: workspace?.files || {}, readsSource: !!workspace, callerTools, handler: served, onUsageSegment,
        opening: memory => nudged(opening(memory)), update: (memory, changed) => nudged(update(memory, changed)),
        systemPrompt, modelName: route.modelName || undefined, reasoningEffort: config.reasoning_effort || undefined, images, signal: AbortSignal.any([signal, limit, stop.signal]),
        sent: ({ prompt, resumed }) => {
          request = { protocol: AGENT_DISPATCH_PROTOCOL, model: config.model, reasoning_effort: config.reasoning_effort, system_prompt: systemPrompt,
            messages: [{ role: "user", content: prompt }], tools: callerTools, ...(images.length ? { images } : {}) };
          sentChars = systemPrompt.length + prompt.length + JSON.stringify(callerTools).length;
          recordContextUsage(record, role, request); runner.save(record);
          recordExperimentPrompt(promptLog, { provider: route.provider, model: route.modelName, reasoningEffort: config.reasoning_effort || null, prompt, systemPrompt, resumed });
        } });
    } catch (error) {
      slow();
      // Nothing was sent: the decision goes out as a single request instead, counted there.
      if (error.sessionUnavailable) { record.usage.model_calls--; runner.save(record); throw error; }
      // A posse-remote older than 0.1.81 refuses pictures on a role session before anything is sent: this
      // decision goes out as a single request, and the route stays on.
      if (images.length && PICTURES_REFUSED.test(String(error?.message || ""))) {
        record.usage.model_calls--; runner.save(record); throw Object.assign(error, { sessionUnavailable: true, picturesRefused: true });
      }
      if (failure) {
        // The turn was ended here (a limit, a stop, too many calls): what it used is still charged.
        try { account(settled(error.stats)); } catch { /* The step's own failure is the one reported. */ }
        throw failure;
      }
      // The role's final call was taken and the provider was stopped after it (a local cancel, or the closing
      // reply ran past its grace): the decision stands, charged from what was reported.
      if (!ended() || signal.aborted) {
        if (error.stats) error.stats = pricedStats(route, error.stats);
        return runner.callFailed(record, role, error, { request, signal, limit, promptLog, seconds: SESSION_TURN_SECONDS });
      }
      outcome = { output: "", stats: error.stats || {}, terminalCall: null, resumed: false, restart: null, changed: [] }; cut = true;
    }
    if (!cut) slow();
    if (failure) { try { account(settled(outcome.stats)); } catch { /* As above. */ } throw failure; }
    const stats = ended() || outcome.stats?.stoppedAfterTerminal ? settled(outcome.stats) : pricedStats(route, outcome.stats);
    signal.throwIfAborted(); runner.service.assertOwner(); account(stats);
    recordSessionTools(record, role, outcome.stats.toolUses);
    const mine = record.role_sessions || {};
    record.role_sessions = { ...mine, available: true, turns: (mine.turns || 0) + 1, resumed: (mine.resumed || 0) + (outcome.resumed ? 1 : 0),
      ...(outcome.restart ? { restarts: { ...mine.restarts, [outcome.restart]: (mine.restarts?.[outcome.restart] || 0) + 1 } } : {}) };
    if (record.provider_refusals?.consecutive?.[role]) record.provider_refusals.consecutive[role] = 0;
    runner.save(record);
    return outcome;
  }
}
