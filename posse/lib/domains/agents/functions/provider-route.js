import { getProvider, getProviderName } from "../../providers/functions/provider-selection.js";
import { getDefaultTierModel } from "../../providers/functions/model-catalog.js";
import { PROVIDER_OPTIONS } from "../../../catalog/provider.js";
import { resolveLocalModelId } from "../../../catalog/local-model.js";
import { PROVIDER_CAPABILITIES } from "../../../catalog/provider-capabilities.js";
import { callerToolId } from "../../../shared/tools/functions/caller-tools.js";
import { isDeepStrictEqual } from "node:util";

const PROVIDERS = new Set(PROVIDER_OPTIONS);
// "local" names the on-machine provider: alone it lets the provider choose its
// best installed model; "local:<slug or model id>" pins one.
const LOCAL_ALIAS = "local", LOCAL_PROVIDER = "posse-local";
const MODEL_TIERS = new Map([
  ["haiku", "cheap"], ["cheap", "cheap"],
  ["sonnet", "standard"], ["standard", "standard"],
  ["fable", "strong"], ["opus", "strong"], ["best", "strong"], ["opusplan", "strong"], ["strong", "strong"],
]);

export function resolveAgentProvider(model, override = "") {
  const explicitProvider = String(override || "").trim().toLowerCase();
  if (explicitProvider && !PROVIDERS.has(explicitProvider)) throw Object.assign(new Error(`Unknown agent provider ${explicitProvider}`), { code: "invalid_request" });
  const value = String(model || "").trim();
  const qualified = /^([a-z][a-z0-9-]*)(?::|\/)(.+)$/i.exec(value);
  const prefix = qualified ? qualified[1].toLowerCase() : value.toLowerCase() === LOCAL_ALIAS ? LOCAL_ALIAS : "";
  const named = prefix === LOCAL_ALIAS ? LOCAL_PROVIDER : PROVIDERS.has(prefix) ? prefix : "";
  const provider = explicitProvider || named || getProviderName("dev");
  const requestedModel = !named ? value : qualified ? qualified[2].trim() : "";
  if (provider === LOCAL_PROVIDER && named === LOCAL_PROVIDER) {
    // No pinned model: the local provider picks from what is installed.
    if (!requestedModel) return { provider, modelName: null };
    const local = resolveLocalModelId(requestedModel);
    if (local) return { provider, modelName: local };
  }
  const tier = MODEL_TIERS.get(requestedModel.toLowerCase());
  const modelName = tier ? getDefaultTierModel(provider, tier) : requestedModel;
  return { provider, modelName: !modelName || modelName === "auto" ? null : modelName };
}

export function agentProviderUsesNativeTools(providerName) {
  return typeof getProvider("dev", providerName).callAgentTurn === "function";
}

/**
 * True when a prompt-only provider can continue one of its own CLI sessions:
 * a later model turn resumes it by handle and sends only what that session
 * has not seen, so each earlier request is a cached prefix of the next.
 */
export function agentProviderContinuesSessions(providerName) {
  return PROVIDER_CAPABILITIES[providerName]?.sessionResume === true && !agentProviderUsesNativeTools(providerName);
}

/**
 * True when a CLI provider runs an agent's tools as MCP tools inside one of
 * its own sessions: the tools are declared on an agent gate, the provider
 * calls them natively, and the runtime answers each call in process.
 */
export function agentProviderRunsToolSessions(providerName) {
  return agentProviderContinuesSessions(providerName);
}

/**
 * True when the provider writes its own model-facing tool instructions for a
 * decision turn. Its model emits tool calls as constrained JSON text, so the
 * API-provider wording ("never print a tool-call JSON object") must not be
 * sent alongside them.
 */
export function agentProviderSuppliesToolProtocol(providerName) {
  return PROVIDER_CAPABILITIES[providerName]?.localGeneration === true;
}

export async function callAgentProvider(providerName, prompt, options = {}) {
  const provider = getProvider("dev", providerName);
  // The native host sees provider activity (including thinking/status frames)
  // that does not become public output. Let its inactivity watchdog own this
  // request instead of timing silence in the aggregated response above it.
  options.onInactivityWatchdog?.();
  // An API provider whose native binary accepts transcripts takes the whole
  // conversation as native messages, with or without tools. Otherwise it
  // takes the flattened prompt, through a decision turn only when tools exist.
  const transcript = options.transcript?.length && provider.supportsAgentTranscript?.() ? options.transcript : null;
  if ((options.tools?.length || transcript) && typeof provider.callAgentTurn === "function") {
    return await provider.callAgentTurn(prompt, {
      inputImages: options.inputImages,
      modelName: options.modelName || null,
      systemPrompt: options.systemPrompt || null,
      tools: options.tools || [],
      transcript,
      // Per-request text sent after the transcript, outside its cached prefix.
      transcriptTail: transcript ? String(options.transcriptTail || "") : "",
      reasoningEffort: options.reasoningEffort || (options.tools?.length ? "low" : "medium"),
      promptCache: options.promptCache === true,
      allowToolBatching: options.allowToolBatching === true,
      maxOutputTokens: options.maxOutputTokens || (options.tools?.length ? 2048 : 8000),
      signal: options.signal,
      stallTimeout: options.idleSeconds || 1800, wallTimeoutMs: 0,
      onActivity: options.onActivity,
      cwd: options.cwd || process.cwd(),
    });
  }
  // An agent session: the caller minted a gate for one of its own roles and
  // attached a workspace. The model uses the tools that gate was issued for as
  // many turns as it needs; its final text is still the caller's decision.
  const session = options.session || null;
  const request = (signal, hooks = {}) => provider.callProvider(prompt, {
    inputImages: options.inputImages,
    role: session ? session.role : "preflight",
    modelName: options.modelName || null,
    reasoningEffort: options.reasoningEffort || "medium",
    remoteSystemPrompt: options.systemPrompt || null,
    skipRolePrompt: true,
    silent: true,
    onActivity: options.onActivity,
    onLine: (line) => { options.onActivity?.(); options.onOutputLine?.(line); },
    onAgentCommentary: () => options.onActivity?.(),
    onUsageProgress: () => options.onActivity?.(),
    ...(options.onUsageSegment ? { onUsageSegment: options.onUsageSegment } : {}),
    ...(hooks.onProviderToolUse ? { onProviderToolUse: hooks.onProviderToolUse } : {}),
    // A session may cap its elapsed time; without a cap (0) the provider's
    // inactivity limit ends it, and its tools answer for as long as it runs.
    stallTimeout: options.idleSeconds || 1800, wallTimeoutMs: Number(session?.wallTimeoutMs) > 0 ? Number(session.wallTimeoutMs) : 0,
    cwd: session ? session.cwd : options.cwd || process.cwd(),
    maxTurns: session ? session.maxTurns : 1,
    maxOutputTokens: options.maxOutputTokens || 8000,
    promptCache: options.promptCache === true,
    // Continue a session this agent opened earlier. It is sent the same system
    // prompt and tools it started with; the caller checks they have not changed.
    ...(options.providerSession?.handle ? { priorSessionHandle: options.providerSession.handle, recyclingMode: "resume" } : {}),
    disableAtlas: true,
    // A session asks for nothing its role was not granted: reads only.
    ...(session ? { mcpGate: session.gate, allowWrite: false, allowTests: false } : { disableSystemTools: true, disableAgentTools: true }),
    abortSignal: signal,
  });
  if (!session?.gate?.callerToolIds?.length) return await request(options.signal);
  return await runUntilCallerTerminal(session.gate, options, request);
}

/**
 * Run a session whose caller tools may end it. A terminal call's result tells
 * the model to stop; the provider then finishes its turn normally, so its
 * session stays resumable and its usage complete. A model that calls another
 * tool instead, or does not finish within the grace, is stopped here.
 */
export async function runUntilCallerTerminal(gate, options, request) {
  const stop = new AbortController();
  const graceMs = Number.isFinite(options.terminalGraceMs) ? options.terminalGraceMs : 120_000;
  let terminalCall = null;
  let graceTimer = null;
  // The provider reports each tool call as it starts, on another path than the call itself, so a terminal
  // call's result can reach the gate before the provider's report of that call does. The provider reports
  // calls in order: the reports up to and including the terminal call's own are calls made before or with
  // it, and only a report after that one is a call made after the turn ended.
  const reports = [];
  let ownReported = false;
  const unsubscribe = gate.onCallerTerminal((call) => {
    if (terminalCall) return;
    terminalCall = call;
    ownReported = reports.some((use) => reportOf(use, call));
    graceTimer = setTimeout(() => stop.abort(new Error("terminal tool grace elapsed")), graceMs);
    graceTimer.unref?.();
  });
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const onProviderToolUse = (use) => {
    if (!terminalCall) return void reports.push(use);
    if (ownReported) return void stop.abort(new Error("tool call after a terminal tool"));
    if (reportOf(use, terminalCall)) ownReported = true;
  };
  try {
    const result = await request(signal, { onProviderToolUse });
    return terminalCall ? { ...result, terminalCall } : result;
  } catch (error) {
    if (!terminalCall || options.signal?.aborted || !stop.signal.aborted) throw error;
    // Stopped after its terminal call: the call stands, the session does not.
    return {
      output: String(error.output || ""),
      stats: { ...(error.stats || {}), sessionHandle: null, stoppedAfterTerminal: true },
      terminalCall,
    };
  } finally {
    unsubscribe();
    if (graceTimer) clearTimeout(graceTimer);
  }
}

// Whether a provider's report of a tool call is of the caller tool call `call`. Providers name a caller tool
// in their own spelling of its id (tools.caller.x.y, or with a server prefix and underscores), so names are
// compared on their letters and digits.
const letters = (name) => String(name || "").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
function reportOf(use, call) {
  return letters(use?.tool).endsWith(letters(callerToolId(call.name))) && isDeepStrictEqual(use?.input ?? {}, call.arguments ?? {});
}
