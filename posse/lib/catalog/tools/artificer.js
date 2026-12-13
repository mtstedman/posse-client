// Groups are routing surfaces only. A member needs its own issuance too.
export const ARTIFACT_GROUPS = Object.freeze({
  image_tools: Object.freeze(["generate_image", "read_image_metadata", "clean_image", "compose_sprite_sheet", "extract_image_text"]),
  data_tools: Object.freeze(["inspect_file", "hash_file", "validate_artifact_output", "prune_artifact_output", "download_file"]),
  video_tools: Object.freeze(["inspect_video", "edit_video", "generate_video"]),
});

export const VIDEO_GENERATION = Object.freeze({
  provider: "grok", model: "grok-imagine-video-1.5-lite", maxCalls: 3, timeoutMs: 900_000,
  maxBytes: 64 * 1024 * 1024,
});
export const VIDEO_MAX_BYTES = 256 * 1024 * 1024;
export const VIDEO_MAX_SECONDS = 600;

function group(name, subject) {
  return {
    name, description: `${subject}. Call with {} to discover available operations and schemas, or operation alone for one schema. To execute, pass operation and arguments together.`,
    parameters: {
      type: "object", additionalProperties: false,
      properties: { operation: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
    },
  };
}

const file = { type: "string", minLength: 1, maxLength: 1024 };
const seconds = { type: "number", minimum: 0, maximum: VIDEO_MAX_SECONDS };
const side = { type: "integer", minimum: 2, maximum: 4096, multipleOf: 2 };
const videoPath = { ...file, description: "Scoped MP4, MOV, WebM, MKV or AVI. Up to 256 MiB and ten minutes." };

export const ARTIFICER_SCHEMAS = Object.freeze({
  image_tools: group("image_tools", "Image inspection, cleanup, sprite sheets, OCR and generation"),
  data_tools: group("data_tools", "File inspection, integrity, downloads and artifact validation or cleanup"),
  video_tools: group("video_tools", "Video inspection, frame preview, editing and generation"),
  inspect_video: {
    name: "inspect_video", description: "Read duration, codecs, dimensions, frame rate and audio via ffprobe. Set frame_seconds for one scaled visual preview.",
    parameters: { type: "object", additionalProperties: false, required: ["path"],
      properties: { path: videoPath, frame_seconds: seconds } },
  },
  edit_video: {
    name: "edit_video", description: "Trim and transcode using FFmpeg. Crop before clockwise rotation and scaling. Omit one dimension to preserve aspect ratio. Audio is preserved unless muted.",
    parameters: { type: "object", additionalProperties: false, required: ["path", "output_path"],
      properties: {
        path: videoPath, output_path: { ...file, description: "Scoped .mp4 (H.264/AAC) or .webm (VP9/Opus)." },
        start_seconds: seconds, duration_seconds: { type: "number", exclusiveMinimum: 0, maximum: VIDEO_MAX_SECONDS },
        crop: { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"],
          properties: { x: { ...side, minimum: 0 }, y: { ...side, minimum: 0 }, width: side, height: side } },
        rotate: { type: "integer", enum: [90, 180, 270] },
        width: side, height: side, fps: { type: "integer", minimum: 1, maximum: 60 },
        mute: { type: "boolean" }, crf: { type: "integer", minimum: 0, maximum: 51, description: "Lower values give higher quality and larger files." },
      } },
  },
  generate_video: {
    name: "generate_video", description: `Generate an MP4 from text using hosted Grok. Billable, up to ${VIDEO_GENERATION.maxCalls} requests per job. Defaults to 5 seconds, 16:9 and 480p. Only for requested new footage.`,
    parameters: { type: "object", additionalProperties: false, required: ["prompt", "output_path"],
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 8192 },
        output_path: { ...file, description: "Scoped .mp4 destination." },
        duration_seconds: { type: "integer", minimum: 1, maximum: 15 },
        aspect_ratio: { type: "string", enum: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"] },
        resolution: { type: "string", enum: ["480p", "720p", "1080p"] },
      } },
  },
});
export const ARTIFICER_TOOL_NAMES = Object.freeze(Object.keys(ARTIFICER_SCHEMAS));
export const ARTIFICER_WRITE_TOOLS = Object.freeze(["image_tools", "data_tools", "edit_video", "generate_video"]);
