import { createHash } from "node:crypto";

import { AGENT_SESSION_TOOL_HISTORY_MAX_CHARS, AGENT_TURN_PROTOCOL } from "../../../catalog/agent.js";
import { AutomationOwnerClient, ensureAutomationOwner } from "../../automation/classes/AutomationOwnerClient.js";
import { estimateBillableTokens, estimateCallCost } from "../../billing/functions/pricing.js";
import { validateToolArguments } from "../../../shared/tools/functions/schema-validation.js";
import { agentProviderSuppliesToolProtocol, agentProviderUsesNativeTools, callAgentProvider, resolveAgentProvider } from "../functions/provider-route.js";
import { compileAgentPolicy } from "../functions/remote-policy.js";
import { resolveAgentWorkingDirectory } from "../functions/scope.js";
import { parseAgentToolTurn, toolCallFingerprint } from "../functions/tool-turn.js";
import { dispatchTranscript, renderConversation, toolCallId, toolOutputFailed, toolResultContent, turnToolExchange } from "../functions/transcript.js";

// Provider thinking counts against these caps, so they leave room for a plan
// before its tool calls.
export const TOOL_TURN_MAX_OUTPUT_TOKENS = 8192;
// A response that overruns its cap is repaired once with this much room before the turn fails.
export const OUTPUT_LIMIT_REPAIR_MAX_OUTPUT_TOKENS = 32768;
const OUTPUT_LIMIT_CODES = new Set(["output_limit", "OUTPUT_TOKEN_LIMIT"]);
export const TOOL_BATCH_MAX_CALLS = 8;
const PROGRESS_ARGUMENT_BYTES = 4 * 1024;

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
function systemPrompt(remote, definition, tools, preRunContext = [], { nativeTools = false, providerToolProtocol = false, skillInstructions = [], unbudgeted = false } = {}) {
  const toolProtocol = !tools.length || providerToolProtocol ? ""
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
export function buildAgentToolInstructions(tools, definition, { callerOwned = false, callerBatching = false, unbudgeted = false } = {}) {
  if (!tools.length) return "LOCAL CAPABILITY CONTRACT: No tools are issued for this conversation. Return a normal answer without a tool call.";
  const writeMode = definition.autonomy.write_tools;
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
      : writeMode === "confirm" ? "A write tool pauses for operator confirmation. Request it normally, then wait for the runtime result."
      : writeMode === "allow" ? "The operator has explicitly allowed this persona to run its listed write tools without per-call confirmation."
        : "Write tools are denied. Do not request them.",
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
function progressArguments(args) {
  try {
    const serialized = JSON.stringify(args ?? {});
    return Buffer.byteLength(serialized) <= PROGRESS_ARGUMENT_BYTES ? { arguments: JSON.parse(serialized) } : { arguments_truncated: true };
  } catch { return { arguments_truncated: true }; }
}

export class AgentRuntime {
  constructor({ definitions = null, client = null, compilePolicy = compileAgentPolicy, callProvider = callAgentProvider, now = () => Date.now(), ensureOwner = ensureAutomationOwner } = {}) {
    this.definitions = definitions; this.client = client; this.compilePolicy = compilePolicy; this.callProvider = callProvider; this.now = now; this.ensureOwner = ensureOwner;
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
      return await this.continueTurn({
        client, definition, session: started.session, token: started.token, turnID: started.turn_id,
        messages: [...started.messages, { role: "user", content: effectiveMessage }], turnStart: started.messages.length, tools: started.capabilities,
        systemPrompt: systemPrompt(compiled.systemPrompt, definition, started.capabilities, resolvedContext,
          { nativeTools: started.capabilities.length > 0 && agentProviderUsesNativeTools(route.provider),
            unbudgeted, providerToolProtocol: agentProviderSuppliesToolProtocol(route.provider), skillInstructions: started.skill_instructions || [] }), route, cwd,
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
      const answer = (output, isError) => messages.push(requested
        ? { role: "tool", tool_call_id: requested.id, name: pending.tool, content: toolResultContent(pending.tool, output, { native }), is_error: isError }
        : { role: "user", content: toolResultContent(pending.tool, output, { native: false }) });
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
    try { return await this.runDecisions({ ...state, leaseSignal }); }
    finally { clearInterval(heartbeat); }
  }

  async runDecisions(state) {
    // API providers take the conversation as native messages; prompt-only
    // providers take its role-preserving JSON form.
    const native = agentProviderUsesNativeTools(state.route.provider);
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
      try {
        // The execution record changes on every continuation, so it rides at
        // the end of the request and the pinned system prompt stays
        // byte-stable for caching. A transcript carries it as trailing text
        // rather than as its last item: the provider caches the conversation
        // up to that item, and a prefix ending in the record is one no later
        // request repeats.
        let prompt = renderConversation(state.messages);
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
        });
        generated = await abortable(providerCall, controller.signal);
      } catch (error) {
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
  if (signal.aborted) return Promise.reject(signal.reason || Object.assign(new Error("Agent turn canceled"), { code: "request_canceled" }));
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || Object.assign(new Error("Agent turn canceled"), { code: "request_canceled" }));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}
