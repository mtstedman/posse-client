// A provider-neutral agent conversation. API providers receive it as native
// multi-turn messages; prompt-only providers receive renderConversation(),
// which retains the same message roles and tool-call attribution in JSON.
//
// Items (snake_case, persisted inside paused proposals):
//   { role: "user", content }
//   { role: "assistant", content, tool_calls?: [{ id, name, arguments }], raw?, provider_content? }
//   { role: "tool", tool_call_id, name, content, is_error }
// `raw` is the text-protocol rendering of an assistant tool request.
// `provider_content` is the provider's own assistant turn (for example thinking
// blocks that must accompany a tool request); it is opaque to Node.

import { formatLocalToolResult } from "../../providers/functions/posse-local/tool-protocol.js";
import { AGENT_TURN_PROTOCOL } from "../../../catalog/agent.js";
import { DEFAULT_MAX_TOOL_RESULT_CHARS } from "../../../catalog/tool-result.js";

// Compact JSON is dense: this keeps a large read (a full scene, a long file)
// whole while bounding what one call can add to every later model request.
export const NATIVE_TOOL_RESULT_MAX_CHARS = 64_000;
// The native dispatch accepts provider call ids of this shape.
const TOOL_CALL_ID = /^[A-Za-z0-9._:/-]{1,160}$/;

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function bounded(text, limit = NATIVE_TOOL_RESULT_MAX_CHARS) {
  return text.length > limit
    ? `${text.slice(0, limit)}\n[Result truncated: showing the first ${limit} of ${text.length} characters.]`
    : text;
}

function compactJson(value) {
  try { return JSON.stringify(value ?? null); } catch { return String(value); }
}

function boundedStructuredContent(value, description) {
  const text = compactJson(value);
  if (text.length <= DEFAULT_MAX_TOOL_RESULT_CHARS) return text;
  return compactJson({ truncated: true, omitted: true, original_chars: text.length,
    max_chars: DEFAULT_MAX_TOOL_RESULT_CHARS,
    message: `${description} exceeds the tool-result budget; its evidence is unavailable in this response.` });
}

// Delegated receipts carry the child's reply, usage and tool evidence as one
// structured value. Cutting through that JSON hides evidence from its parent.
// Use the dispatch result budget and an explicit omission for oversized values.
function agentReceiptContent(output, preserveWrapper = false) {
  const run = plainObject(output);
  const receipt = run?.protocol === AGENT_TURN_PROTOCOL ? run
    : plainObject(run?.output_json)?.protocol === AGENT_TURN_PROTOCOL ? run.output_json : null;
  if (!receipt) return null;
  return boundedStructuredContent(preserveWrapper ? output : receipt, "Delegated agent receipt");
}

// Script JSON has the same integrity requirement as a delegated receipt: a
// partial object cannot be parsed or safely used as evidence. Keep the host's
// failure metadata when the script exits unsuccessfully with a structured report.
function scriptReportContent(output, preserveWrapper = false) {
  const run = plainObject(output);
  if (!run || !Object.hasOwn(run, "exit_code") || !Object.hasOwn(run, "output_json")
    || run.output_json === undefined) return null;
  return boundedStructuredContent(preserveWrapper || toolOutputFailed(run) ? run : run.output_json, "Structured script report");
}

/** True when a script tool's output reports failure. */
export function toolOutputFailed(output) {
  return Boolean(plainObject(output) && Object.hasOwn(output, "exit_code") && (output.ok === false || output.timed_out === true));
}

/**
 * Model-facing content for one tool result. Script output arrives wrapped in
 * its run record ({ ok, exit_code, output, output_json, stderr, ... }); a
 * native transcript carries only what the tool said: the parsed JSON when the
 * script returned JSON, otherwise its text. Failed structured reports retain
 * the run metadata; failed text reports include stderr.
 */
export function nativeToolResultContent(output) {
  const receipt = agentReceiptContent(output);
  if (receipt !== null) return receipt;
  const report = scriptReportContent(output);
  if (report !== null) return report;
  if (typeof output === "string") return bounded(output);
  const run = plainObject(output);
  if (run && Object.hasOwn(run, "exit_code")) {
    if (toolOutputFailed(run)) {
      const detail = [String(run.stderr || "").trim(), String(run.output || "").trim()].filter(Boolean).join("\n");
      const reason = run.timed_out === true ? "Tool timed out" : `Tool failed (exit ${run.exit_code})`;
      return bounded(detail ? `${reason}: ${detail}` : reason);
    }
    if (Object.hasOwn(run, "output_json")) return bounded(compactJson(run.output_json));
    return bounded(String(run.output ?? ""));
  }
  return bounded(compactJson(output));
}

/** The tool result as the transcript's chosen protocol shows it to the model. */
export function toolResultContent(name, output, { native }) {
  if (native) return nativeToolResultContent(output);
  const structured = agentReceiptContent(output, true) ?? scriptReportContent(output, true);
  return structured === null ? formatLocalToolResult(name, output)
    : formatLocalToolResult(name, structured, DEFAULT_MAX_TOOL_RESULT_CHARS);
}

/** A stable, provider-valid id for a tool request that arrived without one. */
export function toolCallId(call, turn, index) {
  const id = typeof call?.id === "string" ? call.id : "";
  return TOOL_CALL_ID.test(id) ? id : `call_${turn}_${index + 1}`;
}

/**
 * The flattened {role, content} list the text tool protocol has always used:
 * an assistant tool request as its raw JSON, and the results of one request
 * batch joined into a single user message.
 */
export function legacyMessages(transcript) {
  const messages = [];
  for (let index = 0; index < transcript.length; index++) {
    const item = transcript[index];
    if (item.role === "tool") {
      const group = [];
      while (index < transcript.length && transcript[index].role === "tool") group.push(transcript[index++]);
      index--;
      messages.push({ role: "user", content: group.map((result, n) => group.length === 1
        ? result.content : `Result ${n + 1}/${group.length}: ${result.content}`).join("\n\n") });
    } else if (item.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) {
      messages.push({ role: "assistant", content: typeof item.raw === "string" ? item.raw
        : item.tool_calls.length === 1
          ? JSON.stringify({ name: item.tool_calls[0].name, arguments: item.tool_calls[0].arguments })
          : JSON.stringify(item.tool_calls.map(({ name, arguments: args }) => ({ name, arguments: args }))) });
    } else {
      messages.push({ role: item.role, content: String(item.content ?? "") });
    }
  }
  return messages;
}

export function renderConversation(transcript) {
  return [
    "Continue the runtime-serialized conversation below. Return only the next assistant response. Read each message according to its top-level role.",
    "<conversation_json>",
    JSON.stringify(transcript.map(item => item.role === "tool"
      ? { role: "tool", tool_call_id: item.tool_call_id, name: item.name, content: String(item.content ?? ""), is_error: Boolean(item.is_error) }
      : { role: item.role, content: item.role === "assistant" && item.tool_calls?.length ? "" : String(item.content ?? ""),
        ...(item.role === "assistant" && item.tool_calls?.length
          ? { tool_calls: item.tool_calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })) } : {}) })),
    "</conversation_json>",
  ].join("\n");
}

/**
 * The dispatch-protocol form (camelCase). Items persisted before transcripts
 * existed are plain user/assistant text and pass through unchanged. Native
 * APIs reject empty turns and a conversation that opens with the assistant,
 * so an empty stored reply (or the turn it orphans) is left out.
 */
export function dispatchTranscript(transcript) {
  const kept = transcript.filter(item => item.role === "tool"
    || String(item.content ?? "") !== "" || (item.role === "assistant" && item.tool_calls?.length));
  const first = kept.findIndex(item => item.role === "user");
  return (first < 0 ? [] : kept.slice(first)).map(item => {
    if (item.role === "tool") {
      return { role: "tool", toolCallId: item.tool_call_id, name: item.name, content: String(item.content ?? ""), isError: item.is_error === true };
    }
    if (item.role === "assistant") {
      return {
        role: "assistant", text: String(item.content ?? ""),
        ...(Array.isArray(item.tool_calls) && item.tool_calls.length
          ? { toolCalls: item.tool_calls.map(call => ({ id: call.id, name: call.name, arguments: plainObject(call.arguments) || {} })) } : {}),
        ...(plainObject(item.provider_content) ? { providerContent: item.provider_content } : {}),
      };
    }
    return { role: "user", text: String(item.content ?? "") };
  });
}

function isToolExchangeItem(item) {
  return item?.role === "tool" || (item?.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length > 0);
}

/**
 * The tool requests and results of the turn whose user message sits at
 * `turnStart`: what a later turn needs to see of this one besides its reply.
 * Runtime repair exchanges are left out. An exchange larger than `maxChars`
 * is not sent at all; the turn is then kept as text alone.
 */
export function turnToolExchange(messages, turnStart, maxChars = Infinity) {
  if (!Number.isInteger(turnStart) || turnStart < 0) return [];
  const exchange = messages.slice(turnStart + 1).filter(isToolExchangeItem);
  return compactJson(exchange).length > maxChars ? [] : exchange;
}

/**
 * A turn's tool exchange as a conversation stores it: every assistant request
 * answered by exactly its own results, and call ids unique in the whole
 * conversation, because native APIs reject a transcript that repeats one. A
 * call id already used (a text-protocol id such as call_1_1 recurs every
 * turn) is renamed, and that request's provider blocks, which name the old
 * id, are dropped. A malformed exchange, or one over `maxChars`, stores
 * nothing.
 */
export function storableToolExchange(exchange, usedIds = new Set(), maxChars = Infinity) {
  if (!Array.isArray(exchange)) return [];
  const used = new Set(usedIds), stored = [], awaiting = new Map();
  for (const item of exchange) {
    if (item?.role === "assistant") {
      if (awaiting.size || !Array.isArray(item.tool_calls) || !item.tool_calls.length) return [];
      let renamed = false;
      const calls = [];
      for (const call of item.tool_calls) {
        if (!TOOL_CALL_ID.test(String(call?.id ?? "")) || typeof call.name !== "string" || !call.name
          || !plainObject(call.arguments) || awaiting.has(call.id)) return [];
        let id = call.id;
        for (let n = 2; used.has(id); n++) { id = `${call.id.slice(0, 150)}.${n}`; renamed = true; }
        used.add(id);
        awaiting.set(call.id, id);
        calls.push({ id, name: call.name, arguments: call.arguments });
      }
      stored.push({ role: "assistant", content: typeof item.content === "string" ? item.content : "", tool_calls: calls,
        ...(typeof item.raw === "string" ? { raw: item.raw } : {}),
        ...(!renamed && plainObject(item.provider_content) ? { provider_content: item.provider_content } : {}) });
    } else if (item?.role === "tool") {
      const id = awaiting.get(item.tool_call_id);
      if (!id || typeof item.name !== "string" || typeof item.content !== "string") return [];
      awaiting.delete(item.tool_call_id);
      stored.push({ role: "tool", tool_call_id: id, name: item.name, content: item.content, is_error: item.is_error === true });
    } else return [];
  }
  return awaiting.size || compactJson(stored).length > maxChars ? [] : stored;
}

/** The tool call ids a stored conversation already uses. */
export function conversationToolCallIds(messages) {
  return new Set(messages.flatMap(item => item?.role === "assistant" && Array.isArray(item.tool_calls)
    ? item.tool_calls.map(call => call.id) : []));
}

/**
 * Keeps a stored conversation within its limits. The latest turns keep their
 * tool exchanges while they fit in `maxToolChars`; from the first turn that
 * does not fit, older turns keep only their text. Past `maxItems` the oldest
 * turns are dropped whole, so a request is never parted from its results.
 */
export function boundConversation(messages, { maxItems, maxToolChars }) {
  const keep = messages.map(() => true);
  let spent = 0, full = false, turnItems = [], turnChars = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isToolExchangeItem(messages[index])) {
      turnItems.push(index);
      turnChars += compactJson(messages[index]).length;
    }
    if (messages[index]?.role !== "user" && index > 0) continue;
    if (full || spent + turnChars > maxToolChars) {
      full = true;
      for (const item of turnItems) keep[item] = false;
    } else spent += turnChars;
    turnItems = []; turnChars = 0;
  }
  let kept = messages.filter((_, index) => keep[index]);
  if (kept.length > maxItems) {
    kept = kept.slice(-maxItems);
    const first = kept.findIndex(item => item?.role === "user");
    kept = first < 0 ? [] : kept.slice(first);
  }
  return kept;
}
