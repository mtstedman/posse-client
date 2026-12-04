import { AGENT_DISPATCH_PROTOCOL, AGENT_DISPATCH_PROTOCOL_ERROR, AGENT_REASONING_EFFORTS, AGENT_INPUT_IMAGES } from "../../../catalog/agent.js";
import { buildAgentToolInstructions, TOOL_BATCH_MAX_CALLS } from "../classes/AgentRuntime.js";
import { agentProviderSuppliesToolProtocol, agentProviderUsesNativeTools, callAgentProvider, resolveAgentProvider } from "./provider-route.js";
import { dispatchTranscript, renderConversation, toolCallId } from "./transcript.js";
import { parseAgentToolTurn } from "./tool-turn.js";
import { estimateCallCost } from "../../billing/functions/pricing.js";
import { PromptLog } from "../../../shared/telemetry/classes/logging/PromptLog.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
// A CLI model can fall into repeating one request until its output cap, which
// took nine minutes and ~245,000 characters in the reply that prompted this.
// No real decision repeats a long line this often, so the turn is cut there.
const RUNAWAY_LINE_CHARS = 24, RUNAWAY_LINE_REPEATS = 30, RUNAWAY_TOTAL_CHARS = 1024 * 1024;
function demand(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: "invalid_request" });
}

// Optional local record of exactly what a caller's agent is sent, requested with
// dependencies.prompt_log = { dir, bodies, role, activity, agent_call_id }. The
// caller decides whether bodies are kept. Logging never blocks a decision.
const promptLogs = new Map();
function recordDispatchPrompt({ dir = null, bodies = false, role = null, activity = null, agent_call_id = null }, sent) {
  try {
    const key = `${dir}\0${bodies === true}`;
    // A log that keeps prompt bodies is readable by its owner only.
    if (!promptLogs.has(key)) promptLogs.set(key, new PromptLog({ dir, persistContent: bodies === true, ...(bodies === true ? { fileMode: 0o600 } : {}) }));
    promptLogs.get(key).record({ role, activity, agent_call_id, ...sent });
  } catch { /* best effort */ }
}

// One model decision, never tool execution. The caller owns its conversation,
// tool allowlist, tool results and write approvals; Posse owns provider routing.
export async function dispatchAgentTurn(request, dependencies = {}) {
  demand(request?.protocol === AGENT_DISPATCH_PROTOCOL, "Unsupported agent dispatch protocol");
  demand(typeof request.system_prompt === "string", "system_prompt must be text");
  demand(Array.isArray(request.messages) && request.messages.length > 0 && request.messages.length <= 512,
    "messages must contain 1 to 512 conversation entries");
  for (const message of request.messages) {
    demand(message && ["user", "assistant", "tool"].includes(message.role) && typeof message.content === "string", "Invalid conversation entry");
  }
  demand(Array.isArray(request.tools) && request.tools.length <= 256, "tools must be an explicit bounded allowlist");
  const names = new Set();
  for (const tool of request.tools) {
    demand(tool && /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(tool.name) && !names.has(tool.name)
      && typeof tool.description === "string" && tool.parameters?.type === "object", "Invalid or duplicate tool descriptor");
    names.add(tool.name);
  }
  // Optional: the caller accepts several independent calls in one decision
  // and still executes, orders and authorizes each of them itself.
  demand(request.allow_tool_batching === undefined || typeof request.allow_tool_batching === "boolean", "allow_tool_batching must be true or false");
  demand(!request.reasoning_effort || AGENT_REASONING_EFFORTS.includes(request.reasoning_effort), "Invalid reasoning_effort");
  demand(request.idle_seconds === undefined || Number.isInteger(request.idle_seconds) && request.idle_seconds > 0 && request.idle_seconds <= 14400, "idle_seconds must be 1 to 14400");
  const batching = request.allow_tool_batching === true;
  const route = (dependencies.resolve || resolveAgentProvider)(request.model || "auto", request.provider || "");
  const images = request.images || [];
  demand(Array.isArray(images) && images.length <= AGENT_INPUT_IMAGES.maxCount, "Invalid image input count");
  for (const image of images) demand(image && Object.keys(image).every(key => ["mimeType", "data"].includes(key))
    && AGENT_INPUT_IMAGES.mimeTypes.includes(image.mimeType) && typeof image.data === "string" && image.data.length > 0
    && image.data.length <= AGENT_INPUT_IMAGES.maxBase64Chars && image.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(image.data), "Invalid inline image input");
  demand(!images.length || AGENT_INPUT_IMAGES.providers.includes(route.provider), "This provider does not support inline image decisions");
  const native = (dependencies.native || agentProviderUsesNativeTools)(route.provider);
  const toolInstructions = agentProviderSuppliesToolProtocol(route.provider) ? ""
    : native
    ? `Use only the provider-issued tools.${batching ? ` Issue up to ${TOOL_BATCH_MAX_CALLS} independent, ready tool calls in one response when useful; wait for results before making dependent calls.` : ""} Never invent tool results or print tool-call JSON as prose. After real results arrive, answer in plain language.`
    : buildAgentToolInstructions(request.tools, { autonomy: { write_tools: "confirm" }, limits: { calls: 1 } }, { callerOwned: true, callerBatching: batching });
  const priceUsage = (stats = {}) => {
    const priced = estimateCallCost({ provider: route.provider, modelName: stats.modelName || route.modelName,
      modelTier: "standard", inputTokens: stats.inputTokens, outputTokens: stats.outputTokens,
      cachedInputTokens: stats.cachedInputTokens, cacheCreationInputTokens: stats.cacheCreationInputTokens,
      knownCostUsd: stats.costUsd, longContextInputTokens: stats.longContextInputTokens });
    return { ...stats, costUsd: priced.source === "none" ? null : priced.costUsd };
  };
  const prompt = renderConversation(request.messages), systemPrompt = [request.system_prompt, toolInstructions].filter(Boolean).join("\n\n");
  if (dependencies.prompt_log) recordDispatchPrompt(dependencies.prompt_log, { provider: route.provider, model: route.modelName, reasoningEffort: request.reasoning_effort || null, prompt, systemPrompt });
  const stop = new AbortController();
  const stopWithCaller = () => stop.abort(dependencies.signal.reason);
  if (dependencies.signal?.aborted) stopWithCaller();
  else dependencies.signal?.addEventListener("abort", stopWithCaller, { once: true });
  const repeats = new Map();
  let streamed = 0, runaway = false;
  let generated;
  try {
    generated = await (dependencies.call || callAgentProvider)(route.provider, prompt, {
      inputImages: images, modelName: route.modelName, reasoningEffort: request.reasoning_effort || undefined, idleSeconds: request.idle_seconds || 1800,
      systemPrompt,
      tools: request.tools, allowToolBatching: batching, promptCache: true,
      cwd: dependencies.cwd || process.cwd(), signal: stop.signal,
      // Only a provider that takes the flattened prompt can run an agent session.
      ...(dependencies.session && !native ? { session: dependencies.session } : {}),
      maxOutputTokens: 8192,
      onOutputLine: (line) => {
        if (runaway) return;
        const text = String(line ?? "");
        streamed += text.length + 1;
        const seen = text.length >= RUNAWAY_LINE_CHARS ? (repeats.get(text) || 0) + 1 : 0;
        if (seen) repeats.set(text, seen);
        if (seen < RUNAWAY_LINE_REPEATS && streamed <= RUNAWAY_TOTAL_CHARS) return;
        runaway = true;
        stop.abort();
      },
      ...(native ? { transcript: dispatchTranscript(request.messages) } : {}),
    });
  } catch (error) {
    if (!runaway || dependencies.signal?.aborted) throw error;
    // A correctable reply, not a provider outage: the caller asks again and
    // charges whatever usage the provider reported before it was stopped.
    throw Object.assign(new Error("Provider repeated the same output until it was stopped; no tool executed"), {
      code: AGENT_DISPATCH_PROTOCOL_ERROR, stats: priceUsage(error?.stats || error?.details?.stats || {}),
    });
  } finally {
    dependencies.signal?.removeEventListener("abort", stopWithCaller);
  }
  const content = String(generated?.output || "").trim();
  const nativeCalls = generated?.toolCalls || (generated?.toolCall ? [generated.toolCall] : null);
  const parsed = parseAgentToolTurn(content, { tools: request.tools });
  const usage = priceUsage(generated?.stats || {});
  if (nativeCalls ? (!nativeCalls.length && (parsed.malformed || parsed.calls.length)) : parsed.malformed) {
    // The caller owns correction attempts and must charge this failed response
    // against its normal turn/spend budget before asking the provider again.
    throw Object.assign(new Error("Provider returned a malformed tool response; no tool executed"), {
      code: AGENT_DISPATCH_PROTOCOL_ERROR, stats: usage,
    });
  }
  const calls = (nativeCalls || parsed.calls).map((call, index) => ({
    id: toolCallId(call, request.messages.length, index), name: call.name, arguments: call.arguments,
  }));
  try {
    demand(calls.length <= (batching ? TOOL_BATCH_MAX_CALLS : 1), "Provider returned an unsupported tool batch");
    for (const call of calls) demand(names.has(call.name), `Provider requested unissued tool ${call.name}`);
  } catch (error) { throw Object.assign(error, { stats: usage }); }
  const message = { role: "assistant", content: nativeCalls || !calls.length ? content : "",
    ...(calls.length ? { tool_calls: calls, raw: JSON.stringify(calls.length === 1
      ? { name: calls[0].name, arguments: calls[0].arguments }
      : calls.map(call => ({ name: call.name, arguments: call.arguments }))) } : {}),
    ...(generated?.providerContent ? { provider_content: generated.providerContent } : {}) };
  return { protocol: AGENT_DISPATCH_PROTOCOL, provider: route.provider, model: route.modelName,
    message, stats: usage };
}

export async function runAgentDispatchCli(argv, io = {}) {
  demand(argv.length === 0, "Usage: posse agent dispatch < request.json");
  const stdout = io.stdout || process.stdout;
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of io.stdin || process.stdin) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      demand(bytes <= MAX_REQUEST_BYTES, "Agent dispatch request exceeds 2 MiB");
      chunks.push(data);
    }
    const result = await dispatchAgentTurn(JSON.parse(Buffer.concat(chunks).toString("utf8")), io.dispatchDependencies || {});
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    stdout.write(`${JSON.stringify({ protocol: AGENT_DISPATCH_PROTOCOL, ...(error?.stats ? { stats: error.stats } : {}),
      error: { code: error?.code || "dispatch_failed", message: dispatchFailureMessage(error) } })}\n`);
    return 1;
  }
}

// The native host keeps its public failure text generic and puts what
// actually happened (already bounded and redacted there) beside it. The
// caller shows only the message, so "Codex reported a failed turn" hid a
// usage limit and "tool surface is incompatible" hid a reply Claude Code cut
// short. Carry the reason, and say what the commonest one means.
const INTERRUPTED_REPLY = /unsupported user content|unknown system event/i;
export function dispatchFailureMessage(error) {
  const message = error?.message || String(error);
  const raw = error?.providerDiagnostic || error?.details?.diagnostic?.reason;
  if (typeof raw !== "string" || !raw.trim()) return message;
  let reason = raw.trim();
  try {
    const parsed = JSON.parse(reason);
    reason = [parsed?.message, parsed?.code].find(part => typeof part === "string" && part.trim()) || reason;
  } catch { /* plain text */ }
  reason = reason.replace(/\s+/g, " ").slice(0, 300);
  return INTERRUPTED_REPLY.test(reason)
    ? `${message}: ${reason}. Claude Code interrupted its own reply, usually because it reached its output limit or a safeguard stopped the response; rewording or a smaller request can get through`
    : `${message}: ${reason}`;
}
