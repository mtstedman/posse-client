import { createHash, randomUUID } from "node:crypto";

import { AGENT_SESSION_TOOL_HISTORY_MAX_CHARS, AGENT_TURN_PROTOCOL } from "../../../catalog/agent.js";
import { AutomationOwnerClient, ensureAutomationOwner } from "../../automation/classes/AutomationOwnerClient.js";
import { estimateBillableTokens, estimateCallCost } from "../../billing/functions/pricing.js";
import { validateToolArguments } from "../../../shared/tools/functions/schema-validation.js";
import { agentProviderContinuesSessions, agentProviderRunsToolSessions, agentProviderSuppliesToolProtocol, agentProviderUsesNativeTools, callAgentProvider, resolveAgentProvider } from "../functions/provider-route.js";
import { compileAgentPolicy } from "../functions/remote-policy.js";
import { resolveAgentWorkingDirectory } from "../functions/scope.js";
import { parseAgentToolTurn, toolCallFingerprint } from "../functions/tool-turn.js";
import { callerToolNamesProblem } from "../../../shared/tools/functions/caller-tools.js";
import { dispatchTranscript, nativeToolResultContent, renderConversation, toolCallId, toolOutputFailed, toolResultContent, turnToolExchange } from "../functions/transcript.js";

// Provider thinking counts against these caps, so they leave room for a plan
// before its tool calls.
export const TOOL_TURN_MAX_OUTPUT_TOKENS = 8192;
// A response that overruns its cap is repaired once with this much room before the turn fails.
export const OUTPUT_LIMIT_REPAIR_MAX_OUTPUT_TOKENS = 32768;
const OUTPUT_LIMIT_CODES = new Set(["output_limit", "OUTPUT_TOKEN_LIMIT"]);
export const TOOL_BATCH_MAX_CALLS = 8;
const PROGRESS_ARGUMENT_BYTES = 4 * 1024;

function billedAnything(stats) {
  return ["inputTokens", "outputTokens", "cachedInputTokens", "cacheCreationInputTokens", "costUsd"].some(key => Number(stats?.[key]) > 0);
}
function digest(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function toolIdempotencyKey(sessionID, turnID, invocationID) {
  return `agent-tool:${digest([sessionID, turnID, invocationID])}`;
}
function isoAfter(seconds) { return new Date(Date.now() + Math.max(60, Number(seconds) || 600) * 1000).toISOString(); }
function canBatchToolCalls(tools, definition) {
  return !tools?.some(tool => tool.effect === "write" && definition.autonomy.write_tools === "confirm");
}
function executionContext(toolCalls = []) {
  return [
    "APPLICATION EXECUTION RECORD (runtime-generated, current logical turn):",
    "These calls were recorded by this runtime during this logical turn, including earlier provider continuations. They are not user-pasted historical claims. The recent_calls list contains at most the last 32 calls; total_calls includes all recorded calls. An ok status establishes the invocation outcome, not semantic task success or independent artifact verification. Assess those from the corresponding tool result and its stated scope.",
    JSON.stringify({ total_calls: toolCalls.length, recent_calls: toolCalls.slice(-32).map(({ tool, status }) => ({ tool, status })) }),
  ].join("\n");
}
function renderPreRunContext(items) {
  if (!items.length) return "";
  const isMarkdown = value => value?.content_type === "text/markdown" && typeof value.text === "string"
    && (Object.keys(value).length === 2 || (Object.keys(value).length === 3
      && typeof value.title === "string" && /^[\p{L}\p{N}][\p{L}\p{N} -]{0,79}$/u.test(value.title)));
  const markdown = items.some(item => isMarkdown(item.result));
  const tag = markdown ? "pre_run_context_markdown" : "pre_run_context_json";
  const body = markdown
    ? items.map(({ name, result }) => {
      // Indented JSON is a Markdown code block for any structured siblings.
      const content = isMarkdown(result) ? result.text : "    " + JSON.stringify(result);
      const heading = isMarkdown(result) && result.title ? `### ${result.title}` : `## ${name}`;
      return `${heading}\n\n${content}`.replaceAll("</pre_run_context_markdown>", "&lt;/pre_run_context_markdown&gt;");
    }).join("\n\n")
    : JSON.stringify(Object.fromEntries(items.map(item => [item.name, item.result])));
  const block = [`<${tag}>`, body, `</${tag}>`].join("\n");
  if (markdown) return block;
  return [
    "APPLICATION PRE-RUN CONTEXT (caller-supplied data fixed for this conversation):",
    block,
  ].join("\n");
}
function systemPrompt(remote, definition, tools, preRunContext = [], { nativeTools = false, sessionTools = false, providerToolProtocol = false, skillInstructions = [], unbudgeted = false } = {}) {
  // Session tools are the provider's own MCP tools: their descriptions carry
  // every instruction they need, so the prompt describes no transport.
  const toolProtocol = !tools.length || providerToolProtocol || sessionTools ? ""
    : nativeTools
    ? ["NATIVE TOOL PROTOCOL: Use only the provider-issued tools to read or change data.",
      canBatchToolCalls(tools, definition)
        ? `Issue up to ${TOOL_BATCH_MAX_CALLS} independent, ready tool calls in one response when useful. Wait for results before making dependent calls.`
        : "Call one tool per response so a write can pause for confirmation.",
      "Never print a tool-call JSON object or invent a tool result. After actual tool results arrive, answer the user briefly in plain language. Keep raw tool results out of the final reply unless the user asks for them."].join(" ")
    : buildAgentToolInstructions(tools, definition, { unbudgeted });
  return [
    remote,
    "LOCAL PERSONA INSTRUCTIONS (private; pinned for this conversation):",
    definition.prompt,
    ...skillInstructions.map(skill => `SKILL INSTRUCTIONS (${skill.id}; pinned for this conversation):\n${skill.instructions}`),
    toolProtocol,
    renderPreRunContext(preRunContext),
  ].filter(Boolean).join("\n\n");
}
const WRITE_MODE_NOTES = {
  confirm: "A write tool pauses for operator confirmation. Request it normally, then wait for the runtime result.",
  allow: "The operator has explicitly allowed this persona to run its listed write tools without per-call confirmation.",
  deny: "Write tools are denied. Do not request them.",
};
function writeModeNote(definition) { return WRITE_MODE_NOTES[definition.autonomy.write_tools] || WRITE_MODE_NOTES.deny; }
/**
 * An agent's capabilities as caller-owned MCP tools. A write tool's
 * description carries the persona's write mode; a write that waits for the
 * operator ends the provider's turn, which resumes with the decision.
 */
export function agentSessionTools(tools, definition) {
  return tools.map(tool => ({
    name: tool.name,
    description: [tool.description, tool.effect === "write" ? writeModeNote(definition) : ""].filter(Boolean).join(" "),
    parameters: tool.parameters,
    terminal: tool.effect === "write" && definition.autonomy.write_tools === "confirm",
  }));
}
export function buildAgentToolInstructions(tools, definition, { callerOwned = false, callerBatching = false, unbudgeted = false } = {}) {
  if (!tools.length) return "LOCAL CAPABILITY CONTRACT: No tools are issued for this conversation. Return a normal answer without a tool call.";
  // A caller that owns execution decides for itself whether batches are safe.
  const batching = callerOwned ? callerBatching : canBatchToolCalls(tools, definition);
  return [
    "LOCAL AGENT TOOL PROTOCOL",
    "The listed tools use a caller-executed JSON transport, not native function or MCP calls. They are available through this response protocol even when no native tools are exposed.",
    "Emit a JSON request as your response for the caller to execute. This is a request, not an execution result or the final task answer.",
    "You may call only the tools listed below.",
    "To call one tool, return exactly one JSON object and no explanatory text:",
    '{"name":"tool_name","arguments":{}}',
    `Do not wrap the JSON in Markdown. ${batching ? "Match each tool's JSON Schema exactly." : "Call at most one tool per response and match its JSON Schema exactly."}`,
    ...(batching ? [
      `For multiple independent, ready calls, return one JSON array of up to ${TOOL_BATCH_MAX_CALLS} tool-call objects instead. Wait for results before making dependent calls.`,
    ] : []),
    callerOwned
      ? `This response may request ${batching ? "one tool call or one batch" : "one tool call"}. After its result arrives, you may request another call to continue the same user task. The caller enforces the overall task budget.`
      : unbudgeted ? "This direct-assist run has no automatic call, turn or spending cutoff. Continue until completion or user cancellation."
      : `The runtime permits at most ${definition.limits.calls} completed tool calls in this turn.`,
    callerOwned ? "The caller owns tool execution and confirmation. Request a tool and wait for its real result; requesting an action never proves it executed."
      : writeModeNote(definition),
    "When you have enough evidence, return the normal final answer with no envelope.",
    "Available tools, in the operator-defined order:",
    ...tools.map(tool => `- ${tool.name}${tool.effect ? ` [${tool.effect}]` : ""}: ${tool.description} Parameters: ${JSON.stringify(tool.parameters)}`),
  ].join("\n");
}
function usageTotals(value = null) {
  if (value) return {
    ...value,
    uncached_input_tokens: value.uncached_input_tokens ?? Math.max(0,
      (Number(value.input_tokens) || 0) - (Number(value.cache_read_tokens) || 0) - (Number(value.cache_write_tokens) || 0)),
    billable_input_tokens: value.billable_input_tokens ?? null,
    billable_output_tokens: value.billable_output_tokens ?? null,
    billable_tokens: value.billable_tokens ?? null,
  };
  return {
    turns: 0, calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, uncached_input_tokens: 0,
    billable_input_tokens: 0, billable_output_tokens: 0, billable_tokens: 0,
  };
}
function toolResultSummary(output) {
  if (output && typeof output === "object" && Object.hasOwn(output, "exit_code") && !Object.hasOwn(output, "output_json"))
    return { result: null, result_truncated: false };
  const result = output && typeof output === "object" && Object.hasOwn(output, "output_json")
    ? output.output_json : output;
  try {
    const serialized = JSON.stringify(result);
    if (serialized === undefined) return { result: null, result_truncated: false };
    if (Buffer.byteLength(serialized) > 8 * 1024) return { result: null, result_truncated: true };
    return { result: JSON.parse(serialized), result_truncated: false };
  } catch { return { result: null, result_truncated: true }; }
}
const PROGRESS_USAGE_FIELDS = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "cost_usd"];
// What one provider call cost, and the turn so far, for live progress.
function usageProgress(before, after) {
  const pick = (usage, base = null) => Object.fromEntries(PROGRESS_USAGE_FIELDS.map(key =>
    [key, (Number(usage[key]) || 0) - (base ? Number(base[key]) || 0 : 0)]));
  return { usage: pick(after, before), totals: pick(after) };
}
function progressEmitter(onProgress) {
  if (typeof onProgress !== "function") return null;
  let seq = 0;
  return event => {
    try { onProgress({ seq: ++seq, at: new Date().toISOString(), ...event }); } catch { /* progress is advisory */ }
  };
}
// The gate is loaded on first use: it starts the tool owner, which a
// text-route turn never needs.
async function mintAgentGate(role, options) {
  const { McpServerConfig } = await import("../../../shared/tools/classes/McpServerConfig.js");
  return await McpServerConfig.mintAgentGate(role, options);
}
function agentToolsInvalid(message, cause = null) {
  return Object.assign(new Error(`This agent's tools cannot run in a provider session: ${message}`), { code: "agent_tools_invalid", ...(cause ? { cause } : {}) });
}
// A refusal of this agent's own tool declarations, by Node or by Remote, as
// opposed to Remote or the gate being unable to carry caller tools at all.
function isCallerToolDefinitionError(error) {
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth += 1) {
    if (current.code === "POSSE_CALLER_TOOL_INVALID") return true;
    if (/\bcaller_tools_invalid\b/.test(`${current.remoteCode || ""} ${current.message || ""}`)) return true;
  }
  return false;
}
function sessionDigests(route, sessionSystemPrompt, sessionTools) {
  return { provider: route.provider, model: route.modelName || null, system_digest: digest(sessionSystemPrompt), tools_digest: digest(sessionTools) };
}
function resumableSession(stored, route, sessionSystemPrompt, sessionTools) {
  if (!stored?.handle) return null;
  const expected = sessionDigests(route, sessionSystemPrompt, sessionTools);
  return Object.entries(expected).every(([key, value]) => (stored[key] ?? null) === value) ? { handle: stored.handle, mode: "tools" } : null;
}
// TEMPORARY: until the Remote release that signs caller tools
// (tools.caller.<name>) for the agent role is live, a gate that cannot carry
// an agent's tools sends the turn down the text route. Remove this fallback,
// and the text route for claude and codex agents, once that release ships.
const SESSION_TOOLS_RETRY_MS = 10 * 60 * 1000;
// Runs a session turn keeps for a repeat of a call the model was told did not
// answer in time. An older one past this count still runs and is paid for;
// only its result is no longer delivered.
export const SESSION_HELD_RUNS_MAX = 16;
// A held run's settled outcome as a parked turn stores it, and back.
function storedHeldRun(fingerprint, outcome) {
  return outcome.error
    ? { fingerprint, error: { message: String(outcome.error?.message || outcome.error), code: outcome.error?.code || "tool_error" }, duration_ms: outcome.durationMs || 0 }
    : { fingerprint, result: outcome.result };
}
function heldRunOutcome(stored) {
  return stored.error
    ? { error: Object.assign(new Error(stored.error.message), { code: stored.error.code }), durationMs: stored.duration_ms || 0 }
    : { result: stored.result };
}
function progressArguments(args) {
  try {
    const serialized = JSON.stringify(args ?? {});
    return Buffer.byteLength(serialized) <= PROGRESS_ARGUMENT_BYTES ? { arguments: JSON.parse(serialized) } : { arguments_truncated: true };
  } catch { return { arguments_truncated: true }; }
}

export class AgentRuntime {
  constructor({ definitions = null, client = null, compilePolicy = compileAgentPolicy, callProvider = callAgentProvider, now = () => Date.now(), ensureOwner = ensureAutomationOwner, mintGate = mintAgentGate } = {}) {
    this.definitions = definitions; this.client = client; this.compilePolicy = compilePolicy; this.callProvider = callProvider; this.now = now; this.ensureOwner = ensureOwner;
    this.mintGate = mintGate; this.sessionToolsUnavailableUntil = 0;
  }

  async owner() {
    if (this.client) return this.client;
    await this.ensureOwner();
    this.client = new AutomationOwnerClient({ operator: true, timeoutMs: 15 * 60 * 1000 });
    return this.client;
  }

  async run({ agent, message, bootstrapMessage = "", preRunContext = [], session = "", provider = "", idempotencyKey = "", cwd = process.cwd(), client: suppliedClient = null, execution = null, includeToolSummary = false, onProgress = null, unbudgeted = false, signal = null }) {
    let client = null, started = null, turnUsage = usageTotals(), turnToolCalls = [], turnToolSummary = includeToolSummary ? [] : null;
    let cancelTurn = null;
    const fallback = { id: session, agent: String(agent || ""), agent_digest: "" };
    try {
      let loaded = null;
      let existingSession = false, needsBootstrap = true, replayingBootstrap = false;
      if (session) {
        client = suppliedClient || await this.owner();
        try {
          const pinned = await client.request("agent.session.get", { id: session });
          if (pinned.agent !== agent) throw Object.assign(new Error(`Session ${session} belongs to agent ${pinned.agent}`), { code: "agent_session_mismatch" });
          loaded = { definition: pinned.definition, digest: pinned.agent_digest };
          existingSession = true;
          needsBootstrap = (pinned.messages || []).length === 0 && (pinned.turns || []).length === 0;
          replayingBootstrap = Boolean(idempotencyKey && (pinned.turns || []).some(turn => turn.idempotency_key === idempotencyKey));
        } catch (error) {
          if (error?.code !== "agent_session_not_found") throw error;
        }
      }
      if (!loaded) {
        if (this.definitions) loaded = await this.definitions.load(agent);
        else {
          client ||= await this.owner();
          loaded = await client.request("agent.definition.get", { name: agent });
        }
      }
      fallback.agent = loaded.definition.name;
      fallback.agent_digest = loaded.digest;
      cwd = execution?.cwd || resolveAgentWorkingDirectory(loaded.definition, cwd);
      client ||= suppliedClient || await this.owner();
      const turnMessage = (needsBootstrap || replayingBootstrap) && bootstrapMessage ? bootstrapMessage : message;
      started = await client.request("agent.turn.begin", {
        session_id: session, definition: loaded.definition, digest: loaded.digest, message: turnMessage,
        unbudgeted: execution ? execution.unbudgeted === true : unbudgeted === true,
        idempotency_key: idempotencyKey, prompt_tool_results: existingSession ? [] : preRunContext,
      });
      if (started.replay) {
        return this.envelope(started.session, started.replay.turn_id, "done", started.replay.reply, started.replay.tool_calls || [], [], usageTotals(started.replay.usage), null);
      }
      // The authenticated owner pins the mode; callers cannot promote registered work.
      unbudgeted = started.unbudgeted === true;
      cancelTurn = () => { void client.request("agent.turn.abort", { session_id: started.session.id, token: started.token, error: "Stopped by user" }).catch(() => {}); };
      signal?.addEventListener("abort", cancelTurn, { once: true });
      if (signal?.aborted) { cancelTurn(); signal.throwIfAborted(); }
      const definition = execution?.limits ? { ...started.definition, limits: {
        ...started.definition.limits,
        wall_seconds: Math.min(started.definition.limits.wall_seconds, execution.limits.wall_seconds),
        spend_usd: Math.min(started.definition.limits.spend_usd, execution.limits.spend_usd),
      } } : started.definition;
      const route = resolveAgentProvider(definition.model, provider);
      const compiled = await this.compilePolicy({ definition, message, provider: route.provider, cwd, tools: started.capabilities });
      const resolvedContext = started.pre_run_context || [];
      const effectiveMessage = started.turn_message || turnMessage.trim();
      const promptOptions = { nativeTools: started.capabilities.length > 0 && agentProviderUsesNativeTools(route.provider),
        unbudgeted, providerToolProtocol: agentProviderSuppliesToolProtocol(route.provider), skillInstructions: started.skill_instructions || [] };
      const sessionSystemPrompt = started.capabilities.length > 0 && agentProviderRunsToolSessions(route.provider)
        ? systemPrompt(compiled.systemPrompt, definition, started.capabilities, resolvedContext, { ...promptOptions, sessionTools: true }) : null;
      return await this.continueTurn({
        client, definition, session: started.session, token: started.token, turnID: started.turn_id,
        messages: [...started.messages, { role: "user", content: effectiveMessage }], turnStart: started.messages.length, tools: started.capabilities,
        systemPrompt: systemPrompt(compiled.systemPrompt, definition, started.capabilities, resolvedContext, promptOptions),
        sessionSystemPrompt, route, cwd,
        // The provider's session from this conversation's last turn, when it
        // was started from this same prompt and tools.
        providerSession: sessionSystemPrompt ? resumableSession(started.provider_session, route, sessionSystemPrompt, agentSessionTools(started.capabilities, definition)) : null,
        usage: turnUsage, toolCalls: turnToolCalls, toolSummary: turnToolSummary, startedAt: this.now(), prompt: effectiveMessage,
        execution, signal, unbudgeted, progress: progressEmitter(onProgress),
      });
    } catch (error) {
      if (client && started) {
        try { await client.request("agent.turn.abort", { session_id: started.session.id, token: started.token, error: error?.message || String(error) }); } catch {}
      }
      return this.failedEnvelope(started?.session || fallback, started?.turn_id || "", error, turnUsage, turnToolCalls, turnToolSummary);
    } finally { if (cancelTurn) signal?.removeEventListener("abort", cancelTurn); }
  }

  async confirm({ session, proposal, deny = false, cwd = process.cwd(), signal = null }) {
    let client = null, resumed = null, pending = null, cancelTurn = null;
    try {
      client = await this.owner();
      resumed = await client.request("agent.turn.resume", { session_id: session, proposal_id: proposal, deny });
      pending = resumed.pending;
      cancelTurn = () => { void client.request("agent.turn.abort", { session_id: session, token: resumed.token, error: "Stopped by user" }).catch(() => {}); };
      signal?.addEventListener("abort", cancelTurn, { once: true });
      if (signal?.aborted) { cancelTurn(); signal.throwIfAborted(); }
      const messages = pending.messages;
      const toolCalls = pending.tool_calls || [];
      const executedCalls = new Set(pending.executed_calls || []);
      const native = agentProviderUsesNativeTools(pending.route.provider);
      // A proposal saved before transcripts existed ends in a raw-JSON
      // assistant request with no call id; its result stays a user message.
      const requested = messages.at(-1)?.role === "assistant" ? messages.at(-1).tool_calls?.[0] : null;
      // A parked tool session hears the decision as its next message.
      const toolSession = pending.provider_session?.mode === "tools" && pending.session_system_prompt ? pending.provider_session : null;
      let sessionInput = null;
      const answer = (output, isError) => {
        if (toolSession) sessionInput = `${isError ? "Operator decision on" : "Operator confirmed"} ${pending.tool}. Result: ${nativeToolResultContent(output)}`;
        messages.push(requested
          ? { role: "tool", tool_call_id: requested.id, name: pending.tool, content: toolResultContent(pending.tool, output, { native }), is_error: isError }
          : { role: "user", content: toolResultContent(pending.tool, output, { native: false }) });
      };
      if (deny) {
        toolCalls.push({ tool: pending.tool, status: "denied", duration_ms: 0, effect: "write" });
        answer("Error: The operator denied this write tool call.", true);
      } else {
        try {
          const result = await client.request("agent.turn.invoke", { session_id: session, token: resumed.token, tool: pending.tool, input: pending.input, confirmed: true, idempotency_key: pending.idempotency_key,
            budget: { spend_usd: Math.max(0, pending.definition.limits.spend_usd - (pending.usage?.cost_usd || 0)),
              wall_seconds: pending.definition.limits.wall_seconds } });
          this.recordDelegatedUsage(pending.usage, result.delegated_usage);
          executedCalls.add(toolCallFingerprint(pending.tool, pending.input));
          toolCalls.push({ tool: pending.tool, status: "ok", duration_ms: result.duration_ms, effect: "write" });
          answer(result.output, toolOutputFailed(result.output));
        } catch (toolError) {
          toolCalls.push({ tool: pending.tool, status: "failed", duration_ms: 0, effect: "write", error: toolError.code || "tool_error" });
          answer(`Error: ${toolError.message || toolError}`, true);
        }
      }
      return await this.continueTurn({
        client, definition: resumed.session.definition || pending.definition, session: resumed.session, token: resumed.token,
        turnID: pending.turn_id, messages, turnStart: pending.turn_start, tools: pending.tools, systemPrompt: pending.system_prompt,
        route: pending.route, cwd, usage: usageTotals(pending.usage), toolCalls, executedCalls, toolSummary: null, startedAt: pending.started_at_ms,
        prompt: pending.message, unbudgeted: pending.unbudgeted === true, signal,
        sessionSystemPrompt: pending.session_system_prompt || null, sessionInput, heldRuns: pending.held_runs || [],
        providerSession: toolSession || (pending.provider_session?.handle && Number.isInteger(pending.provider_session.sent) ? pending.provider_session : null),
      });
    } catch (error) {
      if (client && resumed) {
        try { await client.request("agent.turn.abort", { session_id: session, token: resumed.token, error: error?.message || String(error) }); } catch {}
      }
      return this.failedEnvelope(resumed?.session || { id: session, agent: "", agent_digest: "" }, pending?.turn_id || "", error, usageTotals(pending?.usage));
    } finally { if (cancelTurn) signal?.removeEventListener("abort", cancelTurn); }
  }

  async continueTurn(state) {
    // Refresh authority while this process owns the turn, including quiet tools.
    // Provider inactivity is enforced separately; this is a lease, not progress.
    const lease = new AbortController();
    let renewing = false;
    const heartbeat = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try { await state.client.request("agent.turn.touch", { session_id: state.session.id, token: state.token }); }
      catch (error) { lease.abort(error); }
      finally { renewing = false; }
    }, 30_000);
    heartbeat.unref?.();
    const leaseSignal = AbortSignal.any([lease.signal, state.execution?.signal, state.signal].filter(Boolean));
    try {
      if (state.sessionSystemPrompt && this.now() >= this.sessionToolsUnavailableUntil) {
        const done = await this.runSession({ ...state, leaseSignal });
        if (done) return done;
      }
      const textSession = state.providerSession?.mode === "tools" ? null : state.providerSession;
      return await this.runDecisions({ ...state, leaseSignal, providerSession: textSession });
    } finally { clearInterval(heartbeat); }
  }

  /**
   * One logical turn as one provider session whose tools are MCP tools on an
   * agent gate. Each call is answered here, through the owner, under the
   * turn's call, turn and spend limits; a spent limit refuses the call and the
   * model answers with what it has. A write that waits for the operator ends
   * the provider's turn and parks; the decision resumes the same session.
   * Returns null, having run nothing, when no gate can carry these tools.
   */
  async runSession(state) {
    const sessionTools = agentSessionTools(state.tools, state.definition);
    // A tool this agent's session cannot carry fails this agent, before
    // anything is minted, and leaves every other agent's route alone.
    const nameProblem = callerToolNamesProblem(sessionTools.map(tool => tool.name));
    if (nameProblem) throw agentToolsInvalid(nameProblem);
    // Unique to this gate: it keys the turn's owner runs, so a confirmed write
    // that continues the turn on a new gate never reuses an earlier key.
    const gateNonce = randomUUID();
    let gate;
    try {
      gate = await this.mintGate("agent", {
        providerName: state.route.provider, agentRuntimeCwd: state.cwd, key: `agent-session:${state.session.id}:${gateNonce}`,
        disableAtlas: true, allowWrite: false, localTools: [], callerTools: sessionTools,
        // The owner bounds each call by the turn's wall limit; the provider's
        // MCP client must wait at least that long for a result.
        callerToolTimeoutMs: state.definition.limits.wall_seconds * 1000,
      });
    } catch (error) {
      if (isCallerToolDefinitionError(error)) throw agentToolsInvalid(error?.message || String(error), error);
      // TEMPORARY (see SESSION_TOOLS_RETRY_MS): Remote or the gate cannot
      // carry caller tools right now, for every agent alike; the text route
      // serves this turn.
      this.sessionToolsUnavailableUntil = this.now() + SESSION_TOOLS_RETRY_MS;
      state.progress?.({ type: "session.unavailable", reason: String(error?.code || "gate_unavailable") });
      return null;
    }
    let attached = false;
    try {
      gate.attachJob({ role: "agent", providerName: state.route.provider, cwd: state.cwd, allowWrite: false, allowShell: false, allowTests: false,
        atlasAvailable: false, maxTurns: state.definition.limits.turns });
      attached = true;
      return await this.runSessionTurn(state, gate, sessionTools, gateNonce);
    } finally {
      try { if (attached) gate.detachJob({ reason: "agent_turn_closed" }); } catch { /* disposed next */ }
      try { await gate.dispose({ reason: "agent_turn_closed" }); } catch { /* a disposed gate holds nothing */ }
    }
  }

  async runSessionTurn(state, gate, sessionTools, gateNonce) {
    const limits = state.definition.limits;
    const stop = new AbortController();
    let fatal = null, parked = null, sawUsage = false, acted = false;
    const fail = error => { fatal ||= error; stop.abort(error); };
    const refuse = text => { throw new Error(text); };
    const spentLimit = () => state.unbudgeted ? null
      : state.usage.calls >= limits.calls ? `This turn has used all ${limits.calls} of its tool calls.`
      : state.usage.turns >= limits.turns ? "This turn has used all of its model turns."
      : state.usage.cost_usd >= limits.spend_usd ? "This turn has reached its spend limit." : null;
    // Runs the model was told did not answer in time, oldest first: still
    // running, or finished with a result the model has not received. The same
    // call (tool and canonical arguments) made again takes the oldest one's
    // result, once, instead of running the tool again. Calls the model makes
    // fresh never share a run, however alike.
    const held = [];
    // A turn parked for confirmation passes its held runs, all settled, to
    // the session that continues it.
    for (const stored of (state.heldRuns || []).slice(-SESSION_HELD_RUNS_MAX)) {
      const outcome = heldRunOutcome(stored);
      held.push({ fingerprint: stored.fingerprint, run: { promise: Promise.resolve(outcome), outcome } });
    }
    const hold = (fingerprint, run) => {
      held.push({ fingerprint, run });
      if (held.length > SESSION_HELD_RUNS_MAX) held.shift();
    };
    const claimHeld = fingerprint => {
      const index = held.findIndex(entry => entry.fingerprint === fingerprint);
      return index < 0 ? null : held.splice(index, 1)[0].run;
    };
    // Owner runs this turn started that have not settled. The turn is not
    // completed or parked before they settle, so all their spend is in the
    // usage it reports.
    const running = new Set();
    const settleRuns = async () => {
      while (running.size) {
        const settled = Promise.all(running);
        await (state.leaseSignal ? abortable(settled, state.leaseSignal) : settled);
      }
    };
    // The record of one call the model made, written once its outcome is
    // known: the result it received, or the failure it was told about.
    const record = (tool, call, request, outcome) => {
      const progressCall = { turn: call.turn, call: call.number, tool: tool.name, effect: tool.effect };
      if (outcome.error) {
        const code = outcome.error.code || "tool_error";
        const durationMs = outcome.durationMs || 0;
        state.toolCalls.push({ tool: tool.name, status: "failed", duration_ms: durationMs, effect: tool.effect, error: code });
        state.toolSummary?.push({ tool: tool.name, status: "failed", duration_ms: durationMs, effect: tool.effect,
          error_code: code, result: null, result_truncated: false });
        state.progress?.({ type: "tool.finished", ...progressCall, status: "failed", duration_ms: durationMs, error_code: code });
        const text = `Error: ${outcome.error.message || outcome.error}`;
        state.messages.push(request, { role: "tool", tool_call_id: call.id, name: tool.name, content: text, is_error: true });
        return { failed: true, content: text };
      }
      const result = outcome.result;
      const status = tool.kind === "script" && result.output?.ok === false ? "failed" : "ok";
      state.toolCalls.push({ tool: tool.name, status, duration_ms: result.duration_ms, effect: tool.effect });
      state.toolSummary?.push({ tool: tool.name, status, duration_ms: result.duration_ms, effect: tool.effect, ...toolResultSummary(result.output) });
      state.progress?.({ type: "tool.finished", ...progressCall, status, duration_ms: Number(result.duration_ms) || 0 });
      const failed = status === "failed" || toolOutputFailed(result.output);
      const content = nativeToolResultContent(result.output);
      state.messages.push(request, { role: "tool", tool_call_id: call.id, name: tool.name, content, is_error: failed });
      return { failed, content };
    };
    const answer = async (name, args, { signal = null } = {}) => {
      if (fatal || parked) refuse("Your turn has already ended. No tool ran.");
      if (signal?.aborted) refuse("This call was cancelled before it ran. No tool ran.");
      state.leaseSignal?.throwIfAborted(); state.execution?.check();
      const tool = state.tools.find(item => item.name === name);
      if (!tool) refuse(`Tool ${name} is not authorized by this agent's pinned allowlist. No tool ran.`);
      const checked = validateToolArguments(tool, args, { deferBatchItems: true });
      if (!checked.ok) refuse(`Invalid ${name} arguments: ${checked.message}. No tool ran.`);
      // A repeat of a held call is a call too: it counts against the limits.
      const spent = spentLimit();
      if (spent) refuse(`${spent} No tool ran. Answer with what you have.`);
      acted = true;
      state.usage.calls += 1;
      const call = { id: `call_${state.usage.turns}_${state.usage.calls}`, turn: state.usage.turns, number: state.usage.calls };
      const request = { role: "assistant", content: "", tool_calls: [{ id: call.id, name, arguments: args }], raw: JSON.stringify({ name, arguments: args }) };
      // This gate and this call's number make the key: a provider's own call
      // ids restart with every dispatch.
      const idempotencyKey = toolIdempotencyKey(state.session.id, state.turnID, `${gateNonce}:${state.usage.calls}`);
      const fingerprint = toolCallFingerprint(name, args);
      let run = claimHeld(fingerprint);
      if (!run) {
        if (tool.effect === "write" && state.definition.autonomy.write_tools === "confirm") {
          if (state.execution) {
            fail(Object.assign(new Error("Registered requests cannot enter operator confirmation"), { code: "agent_confirmation_required" }));
            refuse("This write needs operator confirmation, which this request cannot give. No tool ran.");
          }
          parked = { call: { id: call.id, name, arguments: args, raw: request.raw }, request, idempotencyKey };
          return "Waiting for the operator to confirm or deny this call. It has not run yet.";
        }
        state.progress?.({ type: "tool.started", turn: call.turn, call: call.number, tool: name, effect: tool.effect, ...(state.toolSummary ? progressArguments(args) : {}) });
        const started = this.now();
        const promise = state.client.request("agent.turn.invoke", { session_id: state.session.id, token: state.token, tool: name, input: args, idempotency_key: idempotencyKey,
          budget: { spend_usd: Math.max(0, limits.spend_usd - state.usage.cost_usd), wall_seconds: limits.wall_seconds } })
          .then(result => {
            // The run happened and its spend is real, whether or not the
            // model ever reads its result.
            this.recordDelegatedUsage(state.usage, result.delegated_usage);
            state.executedCalls.add(fingerprint);
            return { result };
          }, error => ({ error, durationMs: Math.max(0, this.now() - started) }));
        const fresh = { promise, outcome: null };
        running.add(promise);
        void promise.then(value => { fresh.outcome = value; running.delete(promise); });
        run = fresh;
      }
      // The provider stops waiting at its deadline or when its dispatch ends;
      // the run carries on and its result waits here for the same call.
      const outcome = await new Promise(resolve => {
        if (!signal) return void run.promise.then(resolve);
        const onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        run.promise.then(value => { signal.removeEventListener("abort", onAbort); resolve(signal.aborted ? null : value); });
      });
      if (!outcome) {
        hold(fingerprint, run);
        // The model is told this call failed: record that, never the result.
        record(tool, call, request, { error: Object.assign(new Error(`The ${name} call did not answer in time. It may still be running; calling it again with the same arguments returns its result without running it twice.`), { code: "tool_result_undelivered" }) });
        refuse("No result was delivered.");
      }
      const recorded = record(tool, call, request, outcome);
      if (recorded.failed) throw new Error(recorded.content);
      return recorded.content;
    };
    const onUsageSegment = segment => {
      sawUsage = true;
      const before = { ...state.usage };
      try { this.recordProviderUsage(state, segment); } catch (error) { fail(error); }
      state.progress?.({ type: "turn.finished", turn: state.usage.turns, ...usageProgress(before, state.usage) });
      // A refused call costs the model one more request to answer it; a model
      // that keeps calling past its limit is stopped.
      if (!state.unbudgeted && state.usage.turns > limits.turns + 1) fail(Object.assign(new Error("Agent turn exceeded its provider-turn limit"), { code: "agent_budget_exceeded" }));
    };
    state.executedCalls ||= new Set();
    let resumed = state.providerSession?.mode === "tools" ? state.providerSession : null;
    const release = gate.serveCallerTools(answer);
    try {
      for (;;) {
        state.leaseSignal?.throwIfAborted(); state.execution?.check();
        // A resumed session already holds the conversation: it gets only what
        // is new. A fresh one gets the user's message, or the whole history.
        const input = resumed ? (state.sessionInput || String(state.messages.at(-1)?.content ?? ""))
          : state.messages.length === 1 && state.messages[0].role === "user" ? String(state.messages[0].content ?? "")
          : renderConversation(state.messages);
        const controller = new AbortController();
        const unlinks = [state.leaseSignal || state.execution?.signal, stop.signal].filter(Boolean).map(signal => {
          const abort = () => controller.abort(signal.reason);
          if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
          return () => signal.removeEventListener("abort", abort);
        });
        const timer = setTimeout(() => controller.abort(Object.assign(new Error("Agent provider was inactive"), { code: "agent_idle_timeout" })), limits.wall_seconds * 1000);
        let nativeWatchdog = false;
        state.progress?.({ type: "turn.started", turn: state.usage.turns + 1 });
        let generated;
        try {
          generated = await abortable(this.callProvider(state.route.provider, input, {
            modelName: state.route.modelName, systemPrompt: state.sessionSystemPrompt, promptCache: true, reasoningEffort: state.definition.reasoning_effort,
            idleSeconds: limits.wall_seconds, onActivity: () => { if (!nativeWatchdog) timer.refresh(); },
            onInactivityWatchdog: () => { nativeWatchdog = true; clearTimeout(timer); },
            signal: controller.signal, onUsageSegment, maxOutputTokens: state.maxOutputTokens || TOOL_TURN_MAX_OUTPUT_TOKENS,
            // No elapsed-time cap over the turn, tool time included: as on
            // the text route, the provider's inactivity limit ends a session.
            session: { role: "agent", gate, cwd: state.cwd, maxTurns: limits.turns, wallTimeoutMs: 0 },
            ...(resumed ? { providerSession: { handle: resumed.handle } } : {}),
          }), controller.signal);
        } catch (error) {
          if (fatal) throw fatal;
          if (!sawUsage && billedAnything(error?.stats)) this.recordProviderUsage(state, error.stats);
          if (resumed && !acted && !controller.signal.aborted && !OUTPUT_LIMIT_CODES.has(error?.code)) {
            // The provider could not continue its session: start a fresh one
            // from the whole conversation, once.
            resumed = null;
            continue;
          }
          if (OUTPUT_LIMIT_CODES.has(error?.code)) {
            await settleRuns();
            return await this.completeAfterOverrun(state);
          }
          throw error;
        } finally {
          clearTimeout(timer);
          for (const unlink of unlinks) unlink();
        }
        if (fatal) throw fatal;
        state.leaseSignal?.throwIfAborted(); state.execution?.check();
        if (!sawUsage) this.recordProviderUsage(state, generated?.stats);
        const handle = typeof generated?.stats?.sessionHandle === "string" && generated.stats.sessionHandle ? generated.stats.sessionHandle : null;
        await settleRuns();
        if (parked) return await this.parkSession(state, parked, handle,
          held.filter(entry => entry.run.outcome).map(entry => storedHeldRun(entry.fingerprint, entry.run.outcome)));
        const reply = String(generated?.output || "").trim();
        const completed = await state.client.request("agent.turn.complete", { session_id: state.session.id, token: state.token, reply, tool_calls: state.toolCalls, usage: state.usage,
          exchange: turnToolExchange(state.messages, state.turnStart, AGENT_SESSION_TOOL_HISTORY_MAX_CHARS),
          ...(handle ? { provider_session: { handle, ...sessionDigests(state.route, state.sessionSystemPrompt, sessionTools) } } : {}) });
        return this.envelope(completed.session, state.turnID, "done", reply, state.toolCalls, [], state.usage, null, state.toolSummary);
      }
    } catch (error) {
      // A failed turn reports what its runs cost too: they settle first,
      // unless the turn's lease or its caller ends the wait.
      await settleRuns().catch(() => {});
      throw error;
    } finally { release(); }
  }

  async parkSession(state, { call, request, idempotencyKey }, handle, heldRuns = []) {
    const proposal = {
      turn_id: state.turnID, message: state.prompt, started_at_ms: state.startedAt, tool: call.name, input: call.arguments,
      summary: `${call.name}(${JSON.stringify(call.arguments).slice(0, 240)})`, arguments_digest: digest(call.arguments),
      expires_at: isoAfter(state.definition.limits.wall_seconds), idempotency_key: idempotencyKey,
      messages: [...state.messages, request], turn_start: state.turnStart, tools: state.tools,
      system_prompt: state.systemPrompt, session_system_prompt: state.sessionSystemPrompt, route: state.route, usage: state.usage,
      tool_calls: state.toolCalls, executed_calls: [...state.executedCalls], definition: state.definition,
      // Results the model was told to call for again; the continuation hands
      // each over once.
      ...(heldRuns.length ? { held_runs: heldRuns } : {}),
      // The decision continues this provider session; without one the
      // conversation is replayed.
      ...(handle ? { provider_session: { handle, mode: "tools" } } : {}),
    };
    const paused = await state.client.request("agent.turn.pause", { session_id: state.session.id, token: state.token, proposal });
    return this.envelope(paused.session, state.turnID, "needs_confirmation", "", state.toolCalls, [paused.pending], state.usage, null, state.toolSummary);
  }

  async runDecisions(state) {
    // API providers take the conversation as native messages; prompt-only
    // providers take its role-preserving JSON form.
    const native = agentProviderUsesNativeTools(state.route.provider);
    // A CLI provider keeps its own session between the model turns of one
    // logical turn: a continuation resumes it and sends only the messages it
    // has not seen, so every earlier request stays a cached prefix. Its own
    // replies are already in that session. A session it cannot resume falls
    // back to the whole conversation in a fresh one.
    const continues = !native && agentProviderContinuesSessions(state.route.provider);
    // Calls this logical turn has executed, by name and canonical arguments.
    state.executedCalls ||= new Set();
    while (state.unbudgeted || state.usage.turns < state.definition.limits.turns) {
      state.leaseSignal?.throwIfAborted(); state.execution?.check();
      if (!state.unbudgeted && state.usage.cost_usd >= state.definition.limits.spend_usd) throw Object.assign(new Error("Agent turn exceeded its spend limit"), { code: "agent_budget_exceeded" });
      const controller = new AbortController();
      const parentSignal = state.leaseSignal || state.execution?.signal;
      const abortFromParent = () => controller.abort(parentSignal.reason);
      if (parentSignal) {
        if (parentSignal.aborted) abortFromParent();
        else parentSignal.addEventListener("abort", abortFromParent, { once: true });
      }
      const idleMs = state.definition.limits.wall_seconds * 1000;
      const timer = setTimeout(() => controller.abort(Object.assign(new Error("Agent provider was inactive"), { code: "agent_idle_timeout" })), idleMs);
      let nativeWatchdog = false;
      const onActivity = () => { if (!nativeWatchdog) timer.refresh(); };
      const onInactivityWatchdog = () => { nativeWatchdog = true; clearTimeout(timer); };
      state.progress?.({ type: "turn.started", turn: state.usage.turns + 1 });
      let generated;
      const resumed = continues && state.providerSession?.handle && state.providerSession.sent < state.messages.length ? state.providerSession : null;
      try {
        // The execution record changes on every continuation, so it rides at
        // the end of the request and the pinned system prompt stays
        // byte-stable for caching. A transcript carries it as trailing text
        // rather than as its last item: the provider caches the conversation
        // up to that item, and a prefix ending in the record is one no later
        // request repeats.
        let prompt = renderConversation(resumed ? state.messages.slice(resumed.sent) : state.messages);
        const transcript = native ? dispatchTranscript(state.messages) : null;
        let transcriptTail = "";
        if (state.tools?.length) {
          transcriptTail = executionContext(state.toolCalls);
          prompt += `\n\n${transcriptTail}`;
        }
        const providerCall = this.callProvider(state.route.provider, prompt, {
          modelName: state.route.modelName, systemPrompt: state.systemPrompt, promptCache: true, cwd: state.cwd,
          reasoningEffort: state.definition.reasoning_effort, idleSeconds: state.definition.limits.wall_seconds, onActivity, onInactivityWatchdog,
          signal: controller.signal, tools: state.tools, allowToolBatching: canBatchToolCalls(state.tools, state.definition),
          maxOutputTokens: state.maxOutputTokens || (state.tools?.length ? TOOL_TURN_MAX_OUTPUT_TOKENS : undefined),
          ...(native ? { transcript, transcriptTail } : {}),
          ...(resumed ? { providerSession: { handle: resumed.handle } } : {}),
        });
        generated = await abortable(providerCall, controller.signal);
      } catch (error) {
        // The session the provider was given may now hold a partial reply.
        state.providerSession = null;
        if (resumed && !controller.signal.aborted && !OUTPUT_LIMIT_CODES.has(error?.code)) {
          // The provider could not continue its session (expired, removed or
          // refused). Count anything it billed, then repeat this model turn
          // once with the whole conversation, without resuming again.
          state.leaseSignal?.throwIfAborted(); state.execution?.check();
          if (billedAnything(error?.stats)) this.recordProviderUsage(state, error.stats);
          state.sessionContinuity = false;
          continue;
        }
        if (!OUTPUT_LIMIT_CODES.has(error?.code)) throw error;
        // The provider already billed the truncated response; count it.
        state.leaseSignal?.throwIfAborted(); state.execution?.check();
        const billed = { ...state.usage };
        this.recordProviderUsage(state, error.stats);
        // A response that overruns even the repair cap ends the turn with what
        // it got done, rather than failing work that may already have changed.
        if (state.maxOutputTokens) return this.completeAfterOverrun(state);
        // Otherwise repeat the same turn once with room for long tool arguments.
        state.maxOutputTokens = OUTPUT_LIMIT_REPAIR_MAX_OUTPUT_TOKENS;
        state.progress?.({ type: "turn.retry", turn: state.usage.turns + 1, reason: "output_limit", max_output_tokens: state.maxOutputTokens,
          ...usageProgress(billed, state.usage) });
        continue;
      } finally {
        clearTimeout(timer);
        parentSignal?.removeEventListener("abort", abortFromParent);
      }
      state.leaseSignal?.throwIfAborted(); state.execution?.check();
      // Everything sent so far, and the assistant entry this reply becomes,
      // is now in the provider's session.
      const handle = continues && state.sessionContinuity !== false ? generated?.stats?.sessionHandle : null;
      state.providerSession = typeof handle === "string" && handle ? { handle, sent: state.messages.length + 1 } : null;
      const before = { ...state.usage };
      this.recordProviderUsage(state, generated?.stats);
      state.progress?.({ type: "turn.finished", turn: state.usage.turns, ...usageProgress(before, state.usage) });
      const content = String(generated?.output || "").trim();
      const nativeCalls = generated?.toolCalls || (generated?.toolCall ? [generated.toolCall] : null);
      let calls, malformed, afterCommentary = false;
      if (nativeCalls?.length) {
        calls = nativeCalls.map(call => ({ name: call.name, arguments: call.arguments, id: call.id,
          raw: JSON.stringify({ name: call.name, arguments: call.arguments }) }));
        malformed = false;
      } else if (nativeCalls) {
        // A native provider acts only through issued tools. Text shaped like a
        // tool request or result is an imitation, never something that ran.
        const parsed = parseAgentToolTurn(content);
        calls = [];
        malformed = parsed.malformed || parsed.calls.length > 0;
      } else ({ calls, malformed, afterCommentary = false } = parseAgentToolTurn(content, { tools: state.tools }));
      calls = calls.map((call, index) => ({ ...call, id: toolCallId(call, state.usage.turns, index) }));
      // Commentary-then-call is a live request, but a reply that ends by
      // quoting a call this turn already executed ("Saved. The request I
      // issued was: {...}") is ambiguous: run nothing and ask for a restatement.
      // Only writes are held back (Mason, 2026-11-19): repeating a read, such
      // as a status poll or a re-read after an edit, is ordinary and harmless.
      const repeated = afterCommentary
        ? calls.find(call => state.tools?.find(tool => tool.name === call.name)?.effect === "write"
          && state.executedCalls.has(toolCallFingerprint(call.name, call.arguments))) : null;
      if (!calls.length || repeated) {
        if (malformed || repeated) {
          // The limit counts consecutive malformed replies; an executed call resets it.
          if ((state.protocolRepairs || 0) >= 1) {
            throw Object.assign(new Error(repeated
              ? "Agent repeatedly ended its reply with a tool request that already ran"
              : "Agent repeatedly simulated tool results without executing a tool"), { code: "agent_protocol_error" });
          }
          state.protocolRepairs = (state.protocolRepairs || 0) + 1;
          state.messages.push(
            { role: "assistant", content: "[Unexecuted tool-call attempt omitted]" },
            { role: "user", content: repeated
              ? `Your previous response ended with a ${repeated.name} request identical to one that already ran in this turn. It was not run again. To run it again, return only that JSON request with no surrounding text; otherwise give your final answer without the request.`
              : native
              ? "Your previous response wrote a tool call or tool result as text. No tool ran. Use the provided tools to act, or answer normally without claiming a tool ran. Never invent tool results."
              : "Your previous response was not a valid tool call. No tool ran. Return valid JSON tool-call object(s) with no surrounding text, or answer normally without claiming a tool ran. Never invent tool results." },
          );
          continue;
        }
        const completed = await state.client.request("agent.turn.complete", { session_id: state.session.id, token: state.token, reply: content, tool_calls: state.toolCalls, usage: state.usage,
          exchange: turnToolExchange(state.messages, state.turnStart, AGENT_SESSION_TOOL_HISTORY_MAX_CHARS) });
        return this.envelope(completed.session, state.turnID, "done", content, state.toolCalls, [], state.usage, null, state.toolSummary);
      }
      if (calls.length > TOOL_BATCH_MAX_CALLS || (calls.length > 1 && !canBatchToolCalls(state.tools, state.definition)))
        throw Object.assign(new Error("Agent returned an unsupported tool-call batch"), { code: "agent_protocol_error" });
      const checkedCalls = calls.map(call => {
        const tool = state.tools.find(item => item.name === call.name);
        if (!tool) return { call, error: `Tool ${call.name} is not authorized by this agent's pinned allowlist.` };
        const checked = validateToolArguments(tool, call.arguments, { deferBatchItems: true });
        return { call, tool, error: checked.ok ? null : `Invalid ${call.name} arguments: ${checked.message}. No tool ran.` };
      });
      if (!state.unbudgeted && state.usage.calls + checkedCalls.filter(item => !item.error).length > state.definition.limits.calls)
        throw Object.assign(new Error("Agent turn exceeded its tool-call limit"), { code: "agent_budget_exceeded" });
      const request = { role: "assistant", content: native ? content : "",
        tool_calls: calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })),
        raw: calls.length === 1 ? calls[0].raw : JSON.stringify(calls.map(({ name, arguments: args }) => ({ name, arguments: args }))),
        ...(native && generated?.providerContent ? { provider_content: generated.providerContent } : {}) };
      // What a native model says beside its tool calls ("Let me check the
      // scene first.") reaches the caller as it happens, so a chat can show it.
      if (nativeCalls?.length && content) state.progress?.({ type: "assistant.text", turn: state.usage.turns, text: content });
      const results = [];
      const answer = (call, output, isError) => results.push({ role: "tool", tool_call_id: call.id, name: call.name,
        content: toolResultContent(call.name, output, { native }), is_error: isError });
      for (const { call, tool, error } of checkedCalls) {
        state.leaseSignal?.throwIfAborted(); state.execution?.check();
        if (error) {
          answer(call, `Error: ${error}`, true);
          continue;
        }
        state.usage.calls += 1;
        // A new model decision is a new invocation even when its arguments
        // match an earlier call. Retries/confirmation of this invocation keep
        // the same key; the owner still rejects changed inputs for that key.
        const idempotencyKey = toolIdempotencyKey(state.session.id, state.turnID, `${state.usage.turns}:${state.usage.calls}`);
        if (tool.effect === "write" && state.definition.autonomy.write_tools === "confirm") {
          if (state.execution) throw Object.assign(new Error("Registered requests cannot enter operator confirmation"), { code: "agent_confirmation_required" });
          const argumentsDigest = digest(call.arguments);
          const proposal = {
            turn_id: state.turnID, message: state.prompt, started_at_ms: state.startedAt, tool: call.name, input: call.arguments,
            summary: `${call.name}(${JSON.stringify(call.arguments).slice(0, 240)})`, arguments_digest: argumentsDigest,
            expires_at: isoAfter(state.definition.limits.wall_seconds), idempotency_key: idempotencyKey,
            messages: [...state.messages, { ...request, tool_calls: request.tool_calls.filter(item => item.id === call.id), raw: call.raw }], turn_start: state.turnStart, tools: state.tools,
            system_prompt: state.systemPrompt, route: state.route, usage: state.usage, tool_calls: state.toolCalls,
            executed_calls: [...state.executedCalls], definition: state.definition,
            // The confirmed result continues the provider's session. A batch is
            // replayed whole instead: its session holds calls this proposal drops.
            ...(state.providerSession && calls.length === 1 ? { provider_session: state.providerSession } : {}),
          };
          const paused = await state.client.request("agent.turn.pause", { session_id: state.session.id, token: state.token, proposal });
          return this.envelope(paused.session, state.turnID, "needs_confirmation", "", state.toolCalls, [paused.pending], state.usage, null, state.toolSummary);
        }
        const progressCall = { turn: state.usage.turns, call: state.usage.calls, tool: call.name, effect: tool.effect };
        // Arguments ride along only for callers that opted into tool summaries.
        state.progress?.({ type: "tool.started", ...progressCall, ...(state.toolSummary ? progressArguments(call.arguments) : {}) });
        try {
          const result = await state.client.request("agent.turn.invoke", { session_id: state.session.id, token: state.token, tool: call.name, input: call.arguments, idempotency_key: idempotencyKey,
            budget: { spend_usd: Math.max(0, state.definition.limits.spend_usd - state.usage.cost_usd), wall_seconds: state.definition.limits.wall_seconds } });
          this.recordDelegatedUsage(state.usage, result.delegated_usage);
          state.executedCalls.add(toolCallFingerprint(call.name, call.arguments));
          state.protocolRepairs = 0;
          const status = tool.kind === "script" && result.output?.ok === false ? "failed" : "ok";
          state.toolCalls.push({ tool: call.name, status, duration_ms: result.duration_ms, effect: tool.effect });
          state.toolSummary?.push({ tool: call.name, status, duration_ms: result.duration_ms, effect: tool.effect,
            ...toolResultSummary(result.output) });
          state.progress?.({ type: "tool.finished", ...progressCall, status, duration_ms: Number(result.duration_ms) || 0 });
          answer(call, result.output, status === "failed");
        } catch (toolError) {
          state.toolCalls.push({ tool: call.name, status: "failed", duration_ms: 0, effect: tool.effect, error: toolError.code || "tool_error" });
          state.toolSummary?.push({ tool: call.name, status: "failed", duration_ms: 0, effect: tool.effect,
            error_code: toolError.code || "tool_error", result: null, result_truncated: false });
          state.progress?.({ type: "tool.finished", ...progressCall, status: "failed", duration_ms: 0, error_code: toolError.code || "tool_error" });
          answer(call, `Error: ${toolError.message || toolError}`, true);
        }
      }
      state.messages.push(request, ...results);
    }
    throw Object.assign(new Error("Agent turn exceeded its provider-turn limit"), { code: "agent_budget_exceeded" });
  }

  recordDelegatedUsage(usage, child) {
    if (!child) return;
    for (const key of ["cost_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "uncached_input_tokens"]) {
      usage[key] = (Number(usage[key]) || 0) + (Number(child[key]) || 0);
    }
    for (const key of ["billable_input_tokens", "billable_output_tokens", "billable_tokens"])
      usage[key] = usage[key] == null || child[key] == null ? null : usage[key] + child[key];
  }

  async completeAfterOverrun(state) {
    const changes = state.toolCalls.filter(call => call.effect === "write" && call.status === "ok").length;
    const reply = [
      "I stopped here: my next step needed a longer response than one turn allows.",
      changes ? `I made ${changes} change${changes === 1 ? "" : "s"} before stopping.` : "Nothing was changed.",
      "Ask me to continue, or to take it one part at a time.",
    ].join(" ");
    const completed = await state.client.request("agent.turn.complete", { session_id: state.session.id, token: state.token, reply, tool_calls: state.toolCalls, usage: state.usage,
      exchange: turnToolExchange(state.messages, state.turnStart, AGENT_SESSION_TOOL_HISTORY_MAX_CHARS) });
    return this.envelope(completed.session, state.turnID, "done", reply, state.toolCalls, [], state.usage, null, state.toolSummary);
  }

  recordProviderUsage(state, stats = {}) {
    state.usage.turns += 1;
    const billed = estimateBillableTokens({
      provider: state.route.provider,
      modelName: stats?.modelName || state.route.modelName,
      modelTier: "standard",
      inputTokens: stats?.inputTokens,
      outputTokens: stats?.outputTokens,
      cachedInputTokens: stats?.cachedInputTokens,
      cacheCreationInputTokens: stats?.cacheCreationInputTokens,
      longContextInputTokens: stats?.longContextInputTokens,
    });
    state.usage.input_tokens += billed.uncachedInputTokens + billed.cachedInputTokens + billed.cacheCreationInputTokens;
    state.usage.output_tokens += billed.outputTokens;
    state.usage.cache_read_tokens += billed.cachedInputTokens;
    state.usage.cache_write_tokens += billed.cacheCreationInputTokens;
    state.usage.uncached_input_tokens += billed.uncachedInputTokens;
    if (billed.source === "none") {
      state.usage.billable_input_tokens = null;
      state.usage.billable_output_tokens = null;
      state.usage.billable_tokens = null;
    } else if (state.usage.billable_tokens !== null) {
      state.usage.billable_input_tokens += billed.billableInputTokens;
      state.usage.billable_output_tokens += billed.billableOutputTokens;
      state.usage.billable_tokens += billed.billableTokens;
    }
    const priced = estimateCallCost({
      provider: state.route.provider,
      modelName: stats?.modelName || state.route.modelName,
      modelTier: "standard",
      inputTokens: stats?.inputTokens,
      outputTokens: stats?.outputTokens,
      cachedInputTokens: stats?.cachedInputTokens,
      cacheCreationInputTokens: stats?.cacheCreationInputTokens,
      knownCostUsd: stats?.costUsd,
      longContextInputTokens: stats?.longContextInputTokens,
    });
    if (state.execution && !Number.isFinite(stats?.costUsd)
      && (!Number.isFinite(stats?.inputTokens) || !Number.isFinite(stats?.outputTokens)
        || priced.source === "none"))
      throw Object.assign(new Error("Provider usage needs reconciliation"), { code: "usage_unknown" });
    state.usage.cost_usd += Number(priced.costUsd) || 0;
    if (!state.unbudgeted && state.usage.cost_usd > state.definition.limits.spend_usd) throw Object.assign(new Error("Agent turn exceeded its spend limit"), { code: "agent_budget_exceeded" });
  }

  envelope(session, turnID, status, reply, toolCalls, pending, usage, error, toolSummary = null) {
    return { protocol: AGENT_TURN_PROTOCOL, agent: session.agent, agent_digest: session.agent_digest, conversation_id: session.id, turn_id: turnID,
      status, reply, tool_calls: toolCalls, ...(toolSummary ? { tool_summary: toolSummary } : {}), pending, usage, error };
  }
  failedEnvelope(session, turnID, error, usage = usageTotals(), toolCalls = [], toolSummary = null) {
    return this.envelope(session, turnID, "failed", "", toolCalls, [], usage,
      { code: error?.code || "agent_error", message: error?.message || String(error) }, toolSummary);
  }
}

function abortable(promise, signal) {
  if (signal.aborted) {
    // The abandoned call still settles; its failure is the abort's.
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason || Object.assign(new Error("Agent turn canceled"), { code: "request_canceled" }));
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || Object.assign(new Error("Agent turn canceled"), { code: "request_canceled" }));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}
