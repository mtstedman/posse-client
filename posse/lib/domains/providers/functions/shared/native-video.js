import { VIDEO_GENERATION } from "../../../../catalog/tools/artificer.js";
import { dispatchProvider } from "../../../../shared/native/functions/provider-dispatch-client.js";
import { buildNativeDispatchRequest } from "./native-dispatch.js";
import { reserveBudget, settleBudget } from "../../../queue/functions/admission-budget.js";
import { getObservationContext } from "../../../observability/functions/observations.js";

export async function generateHostedVideo(args, { cwd, signal, reserveCall, dispatch = dispatchProvider,
  credentials = !!process.env.XAI_API_KEY } = {}) {
  const { provider, model, maxCalls, maxBytes, timeoutMs } = VIDEO_GENERATION;
  if (!credentials) throw new Error("Grok video generation requires XAI_API_KEY.");
  if (!args.prompt.trim() || args.prompt.includes("\0") || Buffer.byteLength(args.prompt) > 8192) {
    throw new Error("Provide a non-empty video prompt of at most 8192 bytes without NUL characters.");
  }
  const request = buildNativeDispatchRequest(provider, args.prompt, {
    modelName: model, cwd, role: "artificer", taskMode: "artifact", allowTests: false,
    maxTurns: 1, maxOutputTokens: 1, stallTimeoutMs: timeoutMs, wallTimeoutMs: timeoutMs,
    video: { duration: args.duration_seconds ?? 5, aspectRatio: args.aspect_ratio ?? "16:9", resolution: args.resolution ?? "480p" },
  });
  const context = getObservationContext() || {};
  const budget = reserveBudget({ workItemId: context.work_item_id, jobId: context.job_id,
    attemptId: context.attempt_id, parentCallId: context.agent_call_id, provider, model, role: "artificer" });
  let attempted = false;
  const chunks = [];
  let total = 0;
  try {
    signal?.throwIfAborted();
    if (!reserveCall(maxCalls)) throw new Error(`generate_video limit reached (${maxCalls} requests per job).`);
    attempted = true;
    await dispatch(request, { signal, onEvent(event) {
      if (event.type !== "output.delta") return;
      if (typeof event.text !== "string" || !event.text || event.text.length > 128 * 1024) throw new Error("Invalid video response frame.");
      const bytes = Buffer.from(event.text, "base64");
      total += bytes.length;
      if (bytes.toString("base64") !== event.text || total > maxBytes) throw new Error("Invalid or oversized video response.");
      chunks.push(bytes);
    } });
    return Buffer.concat(chunks, total);
  } finally {
    // As for paid images, an attempted request without a price receipt has unknown cost.
    settleBudget(budget, { notDispatched: !attempted });
  }
}
