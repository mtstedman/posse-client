import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { ARTIFICER_SCHEMAS, VIDEO_MAX_BYTES, VIDEO_MAX_SECONDS, VIDEO_GENERATION } from "../../../../catalog/tools/artificer.js";
import { BUDGET_PAUSED } from "../../../../catalog/admission-budget.js";
import { guardToolWriteLock } from "../../../../domains/queue/functions/write-lock-guard.js";
import { isInsideRoot } from "../../../../domains/runtime/functions/fs-safety.js";
import { readBoundedMedia, runVideoTool } from "../../../../domains/cli/functions/local-video-media.js";
import { mcpContentResult } from "../mcp-content-result.js";
import { validateToolArguments } from "../schema-validation.js";
import { prepareDestination, writeOutputsAtomically } from "./artifact-destination.js";
import { resolveDeterministicReadableFile, realMutationTarget, safePath } from "./path-policy.js";

// Never pass an agent path, playlist or arbitrary filter expression to FFmpeg.
// Force a single container reader on a private copy and disable network protocols.
function demuxer(bytes) {
  if (bytes.toString("ascii", 4, 8) === "ftyp") return "mov";
  if (bytes.toString("hex", 0, 4) === "1a45dfa3") return "matroska";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "AVI ") return "avi";
  throw new Error("Expected MP4, MOV, WebM, MKV or AVI video bytes.");
}

function destination(name, args, { cwd, scopePredicates, outputRoot }) {
  const result = prepareDestination(cwd, args.output_path, "output_path", {
    scopePredicates, writeGuard: (_, target) => guardToolWriteLock(name, target, cwd),
  });
  if (result.error) throw new Error(result.error);
  const target = realMutationTarget(cwd, result.absolute, scopePredicates);
  if (target !== result.absolute || (outputRoot && !isInsideRoot(target, path.resolve(cwd, outputRoot)))) {
    throw new Error("Video destination must be inside the artifact output root without symlinks.");
  }
  const extension = path.extname(target).toLowerCase();
  if (extension !== ".mp4" && !(name === "edit_video" && extension === ".webm")) {
    throw new Error(name === "generate_video" ? "Generation requires .mp4 output." : "Use .mp4 or .webm output.");
  }
  return { ...result, extension };
}

function inputOptions(format) {
  return ["-v", "error", "-protocol_whitelist", "file", "-max_alloc", "134217728", "-f", format];
}

async function probe(file, format, signal) {
  const response = await runVideoTool("ffprobe", [...inputOptions(format),
    "-show_entries", "format=duration,format_name,size:stream=index,codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels:stream_disposition=attached_pic",
    "-of", "json", file], signal);
  const { streams, format: info } = JSON.parse(response);
  const video = streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams?.find(s => s.codec_type === "audio");
  const duration = Number(info?.duration);
  if (!video || !(duration > 0 && duration <= VIDEO_MAX_SECONDS) || !(video.width > 0 && video.height > 0)
      || Math.max(video.width, video.height) > 4096 || video.width * video.height > 4096 * 2160) {
    throw new Error("Expected a video stream of at most ten minutes and 4096×2160 pixels.");
  }
  const [num, den] = String(video.avg_frame_rate).split("/").map(Number);
  return {
    format: info.format_name, duration_seconds: duration, bytes: Number(info.size),
    stream: video.index, width: video.width, height: video.height, codec: video.codec_name,
    fps: den ? num / den : null,
    audio: audio ? { codec: audio.codec_name, channels: audio.channels, sample_rate: Number(audio.sample_rate) } : null,
  };
}

async function inspect(args, meta, source, format, dir, signal) {
  const summary = JSON.stringify({ path: args.path, ...meta, frame_seconds: args.frame_seconds });
  if (args.frame_seconds === undefined) return summary;
  if (args.frame_seconds >= meta.duration_seconds) throw new Error("Preview time is outside the video.");
  const frame = path.join(dir, "frame.jpg");
  await runVideoTool("ffmpeg", ["-nostdin", ...inputOptions(format), "-ss", String(args.frame_seconds), "-i", source,
    "-map", `0:${meta.stream}`, "-frames:v", "1", "-vf", "scale=640:640:force_original_aspect_ratio=decrease",
    "-q:v", "4", "-threads", "2", frame], signal);
  const bytes = await readBoundedMedia(frame, 512 * 1024);
  return mcpContentResult(summary, [{ type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") }]);
}

function filters({ crop, rotate, width, height, fps }, meta) {
  const result = [];
  let w = meta.width, h = meta.height;
  if (crop) {
    if (crop.x + crop.width > w || crop.y + crop.height > h) throw new Error("Crop extends outside the video.");
    result.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`);
    w = crop.width;
    h = crop.height;
  }
  if (rotate === 180) result.push("hflip", "vflip");
  if (rotate === 90 || rotate === 270) {
    result.push(rotate === 90 ? "transpose=clock" : "transpose=cclock");
    [w, h] = [h, w];
  }
  if (width || height) {
    const outW = width ?? Math.round(height * w / h / 2) * 2;
    const outH = height ?? Math.round(width * h / w / 2) * 2;
    if (Math.min(outW, outH) < 2 || Math.max(outW, outH) > 4096 || outW * outH > 4096 * 2160) {
      throw new Error("Scaled dimensions exceed the video limits.");
    }
    result.push(`scale=${outW}:${outH}`, "setsar=1");
  } else result.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
  if (fps) result.push(`fps=${fps}`);
  return result.join(",");
}

async function transcode(args, meta, source, format, output, signal) {
  const start = args.start_seconds ?? 0;
  if (start >= meta.duration_seconds) throw new Error("Trim starts outside the video.");
  const webm = output.endsWith(".webm");
  const codec = webm ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-deadline", "good", "-cpu-used", "4"]
    : ["-c:v", "libx264", "-preset", "veryfast", "-movflags", "+faststart"];
  await runVideoTool("ffmpeg", ["-nostdin", "-xerror", ...inputOptions(format), "-threads", "2", "-ss", String(start),
    "-i", source, "-t", String(args.duration_seconds ?? VIDEO_MAX_SECONDS), "-map", `0:${meta.stream}`,
    ...(args.mute ? ["-an"] : ["-map", "0:a:0?", "-c:a", webm ? "libopus" : "aac"]),
    "-map_metadata", "-1", "-map_chapters", "-1", "-vf", filters(args, meta), ...codec,
    "-pix_fmt", "yuv420p", "-crf", String(args.crf ?? (webm ? 32 : 23)), "-threads", "2",
    "-fs", String(VIDEO_MAX_BYTES + 1), output], signal);
  return readBoundedMedia(output, VIDEO_MAX_BYTES);
}

export async function executeVideoTool(name, args, options) {
  const { cwd, scopePredicates, generate = async (...params) => {
    const { generateHostedVideo } = await import("../../../../domains/providers/functions/shared/native-video.js");
    return generateHostedVideo(...params);
  } } = options;
  const generating = name === "generate_video";
  const timeout = AbortSignal.timeout(generating ? VIDEO_GENERATION.timeoutMs + 30000 : 180000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let dir;
  try {
    const validation = validateToolArguments(ARTIFICER_SCHEMAS[name], args);
    if (!validation.ok) throw new Error(validation.message);
    const dest = name === "inspect_video" ? null : destination(name, args, options);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "posse-artifact-video-"));
    const output = dest && path.join(dir, "output" + dest.extension);
    let bytes;
    if (generating) {
      // Fail before spending a provider request if we cannot verify the clip.
      await runVideoTool("ffprobe", ["-version"], signal);
      bytes = await generate(args, { cwd, signal, reserveCall: options.reserveCall });
      if (demuxer(bytes) !== "mov") throw new Error("Expected MP4 video from Grok.");
      await fs.writeFile(output, bytes, { flag: "wx" });
    } else {
      const input = resolveDeterministicReadableFile(cwd, args.path, scopePredicates, { maxSizeBytes: VIDEO_MAX_BYTES, safePathImpl: safePath });
      if (!input.ok) throw new Error(input.error);
      const source = path.join(dir, "source");
      const data = await readBoundedMedia(input.path, VIDEO_MAX_BYTES);
      const format = demuxer(data);
      await fs.writeFile(source, data, { flag: "wx" });
      const metadata = await probe(source, format, signal);
      if (!dest) return await inspect(args, metadata, source, format, dir, signal);
      bytes = await transcode(args, metadata, source, format, output, signal);
    }
    const metadata = await probe(output, demuxer(bytes), signal);
    signal.throwIfAborted();
    // Recheck scope and the write lock after asynchronous provider/codec work.
    const checked = destination(name, args, options);
    if (checked.absolute !== dest.absolute) throw new Error("Video destination changed.");
    writeOutputsAtomically([{ absolute: checked.absolute, bytes }]);
    return JSON.stringify({ ok: true, path: checked.display, ...metadata,
      ...(generating ? { provider: VIDEO_GENERATION.provider, model: VIDEO_GENERATION.model } : {}),
      sha256: createHash("sha256").update(bytes).digest("hex") });
  } catch (error) {
    if (error?.code === BUDGET_PAUSED || options.signal?.aborted) throw error;
    return `Error: ${name}: ${timeout.aborted ? "Video operation timed out." : error.message}`;
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}
