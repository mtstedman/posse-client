import { hasOwn, parseEditJsonPath, setJsonPathValue, spliceJsonPathValue, splitReplacementLines, insertEditableLines, insertedTextEol, withLineEnding, detectJsonIndent } from "./edit-json.js";
import { isUtf8 } from "buffer";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { StringDecoder } from "string_decoder";

import { guardToolWriteLock, restoreMissingMaterializedFile } from "../../../../domains/queue/functions/write-lock-guard.js";
import { createInspectFileExecutor } from "../../../../domains/worker/functions/helpers/file-inspector.js";
import { createGitHistoryExecutor } from "../../../../domains/git/functions/history.js";
import { createPullBriefExecutor, createGetBriefExecutor } from "./brief.js";
import "./bash-executor.js";
import { createHashRefTool, fetchHashRefTool } from "../hash-adder.js";
import { convertImageToPng, convertImageToJpeg, decodePngToRgba, detectImageFormat, encodeRgbaToPng, PNG_SIGNATURE, readJpegDimensions, resizeRgbaNearest, stripPngMetadataChunks } from "./image-codec.js";
import { addAgentHiddenRipgrepGlobs, addRipgrepSkipGlobs, compactRipgrepStderr, formatRipgrepRequirementError, isWorkspaceRootIgnoredByGit, makeGitIgnoreChecker, parseRipgrepJsonMatches, regexPatternNeedsMultiline, resolveRipgrepCommand, ripgrepIncludeGlob } from "./ripgrep.js";
import { sanitizeAbsolutePathsInText, toDisplayPath } from "../../../format/functions/display-paths.js";
import { agentHiddenPathError, agentHiddenPathReasonForAbsolute, buildScopePredicates, DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES, isSensitiveEnvFileOrTargetPath, isSensitiveEnvFilePath, isUnreadablePath, linkedDependencyReadPath, realMutationTarget, resolveDeterministicReadableFile, safePath, safeReadPath, splitShellSubcommands } from "./path-policy.js";
import { isInsideRoot, realpathExistingPrefix } from "../../../../domains/runtime/functions/fs-safety.js";
import { protectedMutablePathReason, relativePathFromCwd } from "../../../../domains/runtime/functions/protected-paths.js";
import { createTestExecutionExecutors } from "./test-execution.js";
import { createObservationWrapper } from "./factory.js";
import { READ_FILE_LIMITS } from "../../../../catalog/tools/source-navigation.js";
import { boundedSearchRows, renderSearchContentRows } from "./search-results.js";
import { createTextMutationHelpers } from "./edits-mutations.js";
import { applyBatchEdits, ambiguousExactMatchMessage, EMPTY_FIND_ERROR, resolveLineSpan } from "./edit-spans.js";
import { batchEditSummary, editSummary } from "./edit-summary.js";
import { buildStructuredReadResult as buildStructuredReadResultFromModule, formatNumberedLines as formatNumberedLinesFromModule, hasStructuredReadOptions as hasStructuredReadOptionsFromModule, looksReDosProne as looksReDosProneFromModule, splitEditableLines as splitEditableLinesFromModule } from "./structured-read.js";
import "../../../../domains/integrations/functions/deterministic-mcp/tool-descriptors.js";
import { createWorkspaceSkipDirs } from "../../../../domains/runtime/functions/workspace-skip.js";
import { buildManifest, getArtifactProtocol, validateManifestAgainstContract } from "../../../../domains/artifacts/functions/index.js";
import { normPath, resolvePathWithin } from "../../../scope/functions/path.js";

const READ_FILE_DEFAULT_LIMIT = 2000;
const READ_FILE_STREAM_CHUNK_BYTES = 64 * 1024;
const READ_FILE_LARGE_MAX_SIZE_BYTES = 512 * 1024 * 1024;
const LONG_LINE_READ_HINT = "pull out the part you need with rg -o 'PATTERN.{0,200}' FILE";
const HASH_FILE_MAX_SIZE_BYTES = 512 * 1024 * 1024;
const EDIT_FILE_MAX_PATTERN_CHARS = 500;
const EDIT_FILE_REPLACE_PATTERN_TIMEOUT_MS = 2000;
const EDIT_FILE_MAX_PATTERN_MATCHES = 10000;


const REPLACE_PATTERN_WORKER_SCRIPT = `
const fs = require("fs");
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const flags = input.global ? "g" : "";
  const re = new RegExp(input.pattern, flags);
  const countRe = new RegExp(input.pattern, flags.includes("g") ? flags : flags + "g");
  let matchCount = 0;
  let match;
  while ((match = countRe.exec(input.content)) !== null) {
    matchCount += 1;
    if (match[0] === "") countRe.lastIndex += 1;
    if (matchCount > input.maxMatches) {
      process.stdout.write(JSON.stringify({ ok: false, code: "too_many_matches", matchCount }));
      process.exit(0);
    }
  }
  if (matchCount === 0) {
    process.stdout.write(JSON.stringify({ ok: true, matchCount, content: input.content }));
    process.exit(0);
  }
  if (!input.global && matchCount > 1) {
    process.stdout.write(JSON.stringify({ ok: true, matchCount, ambiguous: true, content: input.content }));
    process.exit(0);
  }
  const content = input.content.replace(re, String(input.replacement ?? ""));
  process.stdout.write(JSON.stringify({ ok: true, matchCount, content }));
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, code: "worker_error", message: err?.message || String(err) }));
}
`;

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}







function applyReplacePatternWithBudget({ content, pattern, replacement, global, spawnSyncImpl }) {
  const input = JSON.stringify({
    content,
    pattern,
    replacement,
    global: !!global,
    maxMatches: EDIT_FILE_MAX_PATTERN_MATCHES,
  });
  const contentBytes = Buffer.byteLength(content, "utf8");
  const result = spawnSyncImpl(process.execPath, ["-e", REPLACE_PATTERN_WORKER_SCRIPT], {
    input,
    encoding: "utf8",
    timeout: EDIT_FILE_REPLACE_PATTERN_TIMEOUT_MS,
    maxBuffer: Math.max(64 * 1024 * 1024, contentBytes * 4),
    windowsHide: true,
  });
  if (result.error?.code === "ETIMEDOUT" || result.signal) {
    return {
      ok: false,
      message: `replacePattern exceeded ${EDIT_FILE_REPLACE_PATTERN_TIMEOUT_MS}ms time budget.`,
    };
  }
  if (result.error) {
    return { ok: false, message: `replacePattern worker failed: ${result.error.message}` };
  }
  let payload;
  try {
    payload = JSON.parse(String(result.stdout || ""));
  } catch {
    return { ok: false, message: "replacePattern worker returned invalid output." };
  }
  if (!payload?.ok) {
    if (payload?.code === "too_many_matches") {
      return {
        ok: false,
        message: `replacePattern matched more than ${EDIT_FILE_MAX_PATTERN_MATCHES} times.`,
      };
    }
    return { ok: false, message: payload?.message || "replacePattern worker failed." };
  }
  return {
    ok: true,
    content: String(payload.content ?? ""),
    matchCount: Number(payload.matchCount) || 0,
    ambiguous: payload.ambiguous === true,
  };
}

export {
  TOOL_BASH,
  TOOL_ACK_OPERATOR_FEEDBACK,
  TOOL_AGENT_FEEDBACK,
  TOOL_CHAIN_READ,
  TOOL_CHAIN_VERDICT,
  TOOL_CLEAN_IMAGE,
  TOOL_COPY_FILE,
  TOOL_EDIT_FILE,
  TOOL_EXTRACT_IMAGE_TEXT,
  TOOL_GENERATE_IMAGE,
  TOOL_GET_BRIEF,
  TOOL_GET_OPERATOR_FEEDBACK,
  TOOL_GIT_HISTORY,
  TOOL_HASH_FILE,
  TOOL_INSPECT_FILE,
  TOOL_LIST_FILES,
  TOOL_MAKE_DIR,
  TOOL_MOVE_FILE,
  TOOL_OPTIMIZE_IMAGE,
  TOOL_PRUNE_ARTIFACT_OUTPUT,
  TOOL_PULL_BRIEF,
  TOOL_READ,
  TOOL_READ_FILE,
  TOOL_READ_IMAGE_METADATA,
  TOOL_REQUEST_SCOPE,
  TOOL_REENCODE_IMAGE,
  TOOL_RESIZE_IMAGE,
  TOOL_RUN_SCOPED_CHECKS,
  TOOL_RUN_UNIT_TEST,
  TOOL_SEARCH,
  TOOL_SEARCH_FILES,
  TOOL_VALIDATE_ARTIFACT_OUTPUT,
  TOOL_VIEW_IMAGE,
  TOOL_WRITE_FILE,
} from "../../../../domains/integrations/functions/deterministic-mcp/tool-descriptors.js";
export {
  getAtlasDeterministicToolDefinitions,
  prepareAtlasDeterministicPayload,
  resolveAtlasDeterministicAction,
  resolveAtlasDeterministicCliAction,
  executeAtlasDeterministicCommand,
} from "./atlas.js";
export { createBashExecutor } from "./bash-executor.js";
export { globToRegex, resolveRipgrepCommand } from "./ripgrep.js";


export const DEFAULT_SKIP_DIRS = createWorkspaceSkipDirs();
const SEARCH_MAX_FILE_BYTES = 5 * 1024 * 1024;
(8 * 1024);
const SEARCH_DEFAULT_HEAD_LIMIT = 100;
const SEARCH_MAX_HEAD_LIMIT = 500;
const SEARCH_RIPGREP_MAX_BUFFER = 32 * 1024 * 1024;
const SEARCH_RIPGREP_TIMEOUT_MS = 30_000;
const LONG_LINE_SEARCH_GUIDANCE = "Error: search_files cannot return these matches: the matching lines are too long (minified or single-line data, or a file over 5 MB). For one file, use read_file with search to get match snippets with their columns, or jsonPath to extract a JSON value. Otherwise narrow path/include, or use output_mode files_with_matches or count to find the files first.";
export {
  buildScopePredicates,
  isSensitiveEnvFileOrTargetPath,
  isSensitiveEnvFilePath,
  safePath,
  splitShellSubcommands,
};

function toNonNegativeInt(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}



// The image format a file's first bytes declare, or null. BMP's two-byte
// signature ("BM") also starts ordinary text, so it is not claimed here.
function imageFormatOfFile(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(12);
    const bytes = head.subarray(0, fs.readSync(fd, head, 0, 12, 0));
    const format = detectImageFormat(bytes);
    // "GIF" alone also starts ordinary text; a GIF file carries its version.
    if (format === "gif") return /^GIF8[79]a/.test(bytes.toString("latin1")) ? format : null;
    return ["png", "jpeg", "webp"].includes(format) ? format : null;
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

function boundedReadResult(result) {
  return Buffer.byteLength(result, "utf8") <= READ_FILE_LIMITS.maxResultBytes
    ? result
    : `Error: Requested read result exceeds the ${READ_FILE_LIMITS.maxResultBytes}-byte response limit; request fewer lines, or ${LONG_LINE_READ_HINT}.`;
}

function readLargeFilePage(filePath, { offset, limit, maxBytes = READ_FILE_LIMITS.maxResultBytes }) {
  const firstLine = offset + 1;
  const endLine = firstLine + limit;
  const selected = [];
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.allocUnsafe(READ_FILE_STREAM_CHUNK_BYTES);
  let selectedBytes = 0;
  let currentLine = 1;
  let currentText = "";
  let totalBytes = 0;
  let newlineCount = 0;
  let endedWithNewline = false;
  const fd = fs.openSync(filePath, "r");

  const append = (value) => {
    if (currentLine < firstLine || currentLine >= endLine || !value) return;
    selectedBytes += Buffer.byteLength(value, "utf8");
    if (selectedBytes > maxBytes) {
      throw new Error(selected.length === 0 && currentLine === firstLine
        ? `Line ${currentLine} alone exceeds the ${maxBytes}-byte read limit (a single very long line, such as minified JSON); ${LONG_LINE_READ_HINT}.`
        : `Requested line range exceeds the ${maxBytes}-byte read limit; request fewer lines, or ${LONG_LINE_READ_HINT}.`);
    }
    currentText += value;
  };
  const finishLine = () => {
    if (currentLine >= firstLine && currentLine < endLine) {
      const line = currentText.endsWith("\r") ? currentText.slice(0, -1) : currentText;
      selected.push(line);
    }
    currentText = "";
    currentLine += 1;
  };
  const consume = (text) => {
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) break;
      append(text.slice(start, newline));
      finishLine();
      newlineCount += 1;
      endedWithNewline = true;
      start = newline + 1;
    }
    if (start < text.length) {
      append(text.slice(start));
      endedWithNewline = false;
    }
  };

  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > READ_FILE_LARGE_MAX_SIZE_BYTES) {
        throw new Error(`File exceeds the ${READ_FILE_LARGE_MAX_SIZE_BYTES}-byte paged read limit.`);
      }
      consume(decoder.write(buffer.subarray(0, bytesRead)));
    }
    consume(decoder.end());
    if (totalBytes > 0 && !endedWithNewline) finishLine();
  } finally {
    fs.closeSync(fd);
  }

  const totalLines = totalBytes === 0 ? 0 : newlineCount + (endedWithNewline ? 0 : 1);
  return { selected: totalLines === 0 ? [] : selected, totalLines };
}



export function createDeterministicToolkit({
  safePath: safePathImpl = safePath,
  skipDirs = DEFAULT_SKIP_DIRS,
  skipObservationLogging = false,
  ripgrepCommand = resolveRipgrepCommand(),
  spawnSyncImpl = spawnSync,
  gitNativeParity = {},
  transformSearchRows = null,
} = {}) {
  if (typeof safePathImpl !== "function") {
    throw new Error("createDeterministicToolkit requires a safePath function");
  }
  if (typeof spawnSyncImpl !== "function") {
    throw new Error("createDeterministicToolkit requires a spawnSync function");
  }
  const readPath = safePathImpl === safePath ? safeReadPath : safePathImpl;
  const testExecution = createTestExecutionExecutors();
  const { writeTextFileAtomic, setFileExecutable } = createTextMutationHelpers();

  const wrapDeterministicExecutor = createObservationWrapper({ skipObservationLogging });

  function execReadFile(args, cwd, scopePredicates) {
    const structured = hasStructuredReadOptionsFromModule(args);
    const explicitPage = args.offset != null || args.limit != null;
    const readable = resolveDeterministicReadableFile(cwd, args.path, scopePredicates, {
      maxSizeBytes: structured
        ? READ_FILE_LIMITS.structuredMaxSizeBytes
        : explicitPage
          ? READ_FILE_LARGE_MAX_SIZE_BYTES
          : DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES,
      safePathImpl: readPath,
    });
    if (!readable.ok) return `Error: ${readable.error}`;
    const filePath = readable.path;
    const stat = readable.stat;
    // An image decoded as text is noise, or a size error that tells the
    // caller to ask for fewer lines of it. Say what the file is instead.
    const imageFormat = imageFormatOfFile(filePath);
    if (imageFormat) {
      return `Error: ${args.path} is a ${imageFormat.toUpperCase()} image (${stat.size} bytes), not text, so it has no lines to read. Inspect it with an image tool issued to you.`;
    }

    const offset = Math.max(0, toPositiveInt(args.offset, 1) - 1);
    const limit = toPositiveInt(args.limit, READ_FILE_DEFAULT_LIMIT);
    if (!structured && stat.size > DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES) {
      try {
        const page = readLargeFilePage(filePath, { offset, limit });
        if (page.selected.length === 0) {
          return `File has ${page.totalLines} lines. Requested offset ${offset + 1} is beyond end of file.`;
        }
        const remaining = page.totalLines - offset - limit;
        const numbered = formatNumberedLinesFromModule(page.selected, offset + 1);
        return boundedReadResult(numbered + (remaining > 0 ? `\n... (${remaining} more lines)` : ""));
      } catch (err) {
        return `Error: ${err?.message || String(err)}`;
      }
    }

    const content = fs.readFileSync(filePath, "utf-8");
    const { lines } = splitEditableLinesFromModule(content);
    const selected = lines.slice(offset, offset + limit);
    if (selected.length === 0) {
      return `File has ${lines.length} lines. Requested offset ${offset + 1} is beyond end of file.`;
    }
    const remaining = lines.length - offset - limit;
    if (structured) {
      return boundedReadResult(buildStructuredReadResultFromModule({
        args,
        displayPath: args.path,
        content,
        selectedLines: selected,
        startLine: offset + 1,
        totalBytes: stat.size,
        totalLines: lines.length,
        truncated: remaining > 0,
        // Above the response limit the structured result carries a bounded
        // content excerpt; the jsonPath value or search matches are the answer.
        defaultMaxBytes: stat.size > READ_FILE_LIMITS.maxResultBytes
          ? READ_FILE_LIMITS.largeStructuredContentBytes
          : null,
      }));
    }
    const numbered = formatNumberedLinesFromModule(selected, offset + 1);
    return boundedReadResult(numbered + (remaining > 0 ? `\n... (${remaining} more lines)` : ""));
  }

  function execWriteFile(args, cwd, scopePredicates) {
    let filePath;
    try {
      filePath = safePathImpl(cwd, args.path, scopePredicates);
    } catch (err) {
      return `Error: ${err.message}`;
    }
    if (isSensitiveEnvFileOrTargetPath(filePath)) {
      return "Error: Writing .env files is blocked. Use documented config examples or code paths instead.";
    }
    const exists = fs.existsSync(filePath);
    // Scope is judged where the write lands: through a link, that is its target.
    const target = realMutationTarget(cwd, filePath, scopePredicates);
    if (exists && scopePredicates?.hasScope && !scopePredicates.canEdit(target)) {
      return `Error: write_file blocked - ${args.path} is outside the allowed edit scope.`;
    }
    if (!exists && scopePredicates?.hasScope && !scopePredicates.canCreate(target)) {
      return `Error: write_file blocked - ${args.path} is outside the allowed creation scope.`;
    }
    const lockErr = guardToolWriteLock("write_file", args.path, cwd);
    if (lockErr) return lockErr;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeTextFileAtomic(filePath, args.content);
    if (args.executable !== undefined) {
      setFileExecutable(filePath, Boolean(args.executable));
    }
    return `File written: ${toDisplayPath(cwd, filePath)} (${args.content.length} chars${args.executable === undefined ? "" : `, executable=${Boolean(args.executable)}`})`;
  }

  function execEditFile(args, cwd, scopePredicates) {
    let filePath;
    try {
      filePath = safePathImpl(cwd, args.path, scopePredicates);
    } catch (err) {
      return `Error: ${err.message}`;
    }
    const displayPath = toDisplayPath(cwd, filePath);
    if (isSensitiveEnvFileOrTargetPath(filePath)) {
      return "Error: Editing .env files is blocked. Use documented config examples or code paths instead.";
    }
    if (scopePredicates?.hasScope && !scopePredicates.canEdit(realMutationTarget(cwd, filePath, scopePredicates))) {
      return `Error: edit_file blocked - ${args.path} is outside the allowed edit scope.`;
    }
    const lockErr = guardToolWriteLock("edit_file", args.path, cwd);
    if (lockErr) return lockErr;
    // Recreating a vanished placeholder is itself a write. Historical
    // materialization provenance cannot bypass today's scope or lock checks.
    if (!fs.existsSync(filePath) && !restoreMissingMaterializedFile(filePath, cwd)) {
      return `Error: File not found: ${displayPath}`;
    }
    const originalBytes = fs.readFileSync(filePath);
    const originalContent = originalBytes.toString("utf-8");
    let content = originalContent;
    // The result says where the edit was saved, so the edit does not have to
    // be followed by a read of the same file to confirm it.
    const edited = (summary) => {
      const saved = editSummary(originalContent, content);
      return saved ? `${summary} — ${saved}` : summary;
    };

    const exactRequested = args.find !== undefined || args.replace !== undefined;
    const replaceLines = args.replaceLines;
    const edits = args.edits;
    const replacePattern = args.replacePattern;
    const insertAt = args.insertAt;
    const append = args.append;
    const jsonPath = args.jsonPath;
    const jsonValueProvided = hasOwn(args, "jsonValue");
    const executableRequested = args.executable !== undefined;
    const modes = [
      exactRequested && "find/replace",
      replaceLines !== undefined && "replaceLines",
      edits !== undefined && "edits",
      replacePattern !== undefined && "replacePattern",
      insertAt !== undefined && "insertAt",
      append !== undefined && "append",
      (jsonPath !== undefined || jsonValueProvided) && "jsonPath/jsonValue",
      executableRequested && "executable",
    ].filter(Boolean);
    if (modes.length === 0) {
      return "Error: edit_file requires exactly one edit mode: find/replace, replaceLines, edits, replacePattern, insertAt, append, jsonPath/jsonValue, or executable.";
    }
    if (modes.length > 1) {
      return `Error: edit_file accepts only one edit mode per call; received ${modes.join(", ")}.`;
    }

    if (modes[0] === "executable") {
      setFileExecutable(filePath, Boolean(args.executable));
      return `File mode updated: ${displayPath} (executable=${Boolean(args.executable)})`;
    }

    // Decoding replaced every invalid byte with U+FFFD, so any write would
    // corrupt the file (decision E2, as the merge resolvers refuse).
    if (!isUtf8(originalBytes)) {
      return `Error: edit_file blocked - ${displayPath} is not valid UTF-8 text (non_utf8_content). Its other encoding (for example Latin-1 or UTF-16) would be rewritten as U+FFFD replacement characters, and write_file would replace those bytes the same way. Leave it unchanged, or report that it needs converting to UTF-8.`;
    }

    if (modes[0] === "edits") {
      if (Object.keys(args).some((key) => !["path", "edits"].includes(key))) {
        return "Error: edits mode accepts only path and edits.";
      }
      // An exact item's inserted line breaks follow the file, as in single mode.
      const items = Array.isArray(edits)
        ? edits.map((item) => (item && typeof item === "object" && typeof item.find === "string" && typeof item.replace === "string"
          ? { ...item, replace: withLineEnding(item.replace, insertedTextEol(originalContent, item.find)) }
          : item))
        : edits;
      const applied = applyBatchEdits(originalContent, items);
      if (!applied.results) return `Error: ${applied.error}.`;
      if (applied.editCount > 0 && applied.content !== originalContent) writeTextFileAtomic(filePath, applied.content);
      const saved = applied.editCount > 0 ? batchEditSummary(originalContent, applied.content, applied.changed) : "";
      return JSON.stringify({
        ok: applied.editCount > 0,
        path: displayPath,
        applied: applied.editCount,
        failed: applied.failed,
        results: applied.results,
        ...(saved ? { saved } : {}),
        ...(applied.failed > 0 ? { retry: "Retry only the failed indexes; the others are saved at the lines in `saved`." } : {}),
      }, null, 2);
    }

    if (modes[0] === "replaceLines") {
      const source = replaceLines && typeof replaceLines === "object" && !Array.isArray(replaceLines) ? replaceLines : {};
      const start = Number(source.start);
      const end = Number(source.end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        return "Error: replaceLines requires a 1-based inclusive integer range with 1 <= start <= end. Use insertAt or append when adding content outside an existing range.";
      }
      const { lines } = splitEditableLinesFromModule(content);
      const insertIntoEmptyFile = lines.length === 0 && start === 1 && end === 1;
      if (end > lines.length && !insertIntoEmptyFile) {
        return `Error: replaceLines range ${start}:${end} is outside ${displayPath} (${lines.length} lines). Use insertAt to insert at a valid line or append to add content at the end.`;
      }
      // The edits[] span, so both modes leave every other line's ending as it was.
      const span = resolveLineSpan(content, { replaceLines: { start, end, content: String(source.content ?? "") } });
      if (span.error) return `Error: ${span.error}.`;
      content = content.slice(0, span.start) + span.replacement + content.slice(span.end);
      if (content === originalContent) return `Error: edit_file made no changes in ${displayPath}.`;
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath}`);
    }

    if (modes[0] === "replacePattern") {
      const source = replacePattern && typeof replacePattern === "object" && !Array.isArray(replacePattern) ? replacePattern : {};
      const pattern = String(source.pattern || "");
      if (!pattern) return "Error: replacePattern requires pattern.";
      if (pattern.length > EDIT_FILE_MAX_PATTERN_CHARS) {
        return `Error: replacePattern pattern exceeds ${EDIT_FILE_MAX_PATTERN_CHARS} characters.`;
      }
      if (looksReDosProneFromModule(pattern)) {
        return "Error: replacePattern contains an unsafe nested quantifier.";
      }
      try {
        new RegExp(pattern, source.global ? "g" : "");
      } catch (err) {
        return `Error: Invalid replacePattern regex: ${err?.message || String(err)}`;
      }
      const replaced = applyReplacePatternWithBudget({
        content,
        pattern,
        replacement: String(source.replacement ?? ""),
        global: source.global,
        spawnSyncImpl,
      });
      if (!replaced.ok) return `Error: ${replaced.message}`;
      const matchCount = replaced.matchCount;
      if (matchCount === 0) return `Error: replacePattern did not match ${displayPath}.`;
      if (replaced.ambiguous) {
        return `Error: replacePattern matched ${matchCount} times in ${displayPath}. Set global=true or make the pattern unique.`;
      }
      content = replaced.content;
      if (content === originalContent) return `Error: edit_file made no changes in ${displayPath}.`;
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath} (replacePattern ${matchCount} match${matchCount === 1 ? "" : "es"})`);
    }

    if (modes[0] === "insertAt") {
      const source = insertAt && typeof insertAt === "object" && !Array.isArray(insertAt) ? insertAt : {};
      const line = Number(source.line);
      if (!Number.isInteger(line) || line < 1) return "Error: insertAt requires a positive 1-based integer line.";
      const { hadFinalEol, lines } = splitEditableLinesFromModule(content);
      if (line > lines.length + 1) return `Error: insertAt line ${line} is outside ${displayPath} (${lines.length} lines).`;
      content = insertEditableLines(content, line, lines.length, hadFinalEol, splitReplacementLines(source.content), insertedTextEol(content));
      if (content === originalContent) return `Error: edit_file made no changes in ${displayPath}.`;
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath}`);
    }

    if (modes[0] === "append") {
      content += withLineEnding(String(append ?? ""), insertedTextEol(content));
      if (content === originalContent) return `Error: edit_file made no changes in ${displayPath}.`;
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath}`);
    }

    if (modes[0] === "jsonPath/jsonValue") {
      if (!jsonValueProvided) return "Error: jsonPath mode requires jsonValue.";
      const parsedPath = parseEditJsonPath(jsonPath);
      if (!parsedPath.ok) return `Error: ${parsedPath.message}`;
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch (err) {
        return `Error: jsonPath mode requires valid JSON: ${err?.message || String(err)}`;
      }
      const jsonValue = args.jsonValue;
      const updated = setJsonPathValue(parsed, parsedPath.segments, jsonValue);
      if (!updated.ok) return `Error: ${updated.message}`;
      const spliced = spliceJsonPathValue(content, parsedPath.segments, jsonValue, {
        eol: insertedTextEol(content),
        // A one-line document stays compact; a multi-line one keeps its indent.
        indentUnit: content.trim().includes("\n") ? detectJsonIndent(content) : "",
      });
      if (!spliced.ok) return `Error: ${spliced.message} in ${displayPath}; edit that occurrence with find/replace or replaceLines instead.`;
      content = spliced.content;
      if (content === originalContent) return `Error: edit_file made no changes in ${displayPath}.`;
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath} (jsonPath ${String(jsonPath)})`);
    }

    if (typeof args.find !== "string" || typeof args.replace !== "string") {
      return "Error: find/replace mode requires both find and replace.";
    }
    if (!args.find) return `Error: ${EMPTY_FIND_ERROR}.`;
    const exactCount = content.split(args.find).length - 1;
    if (exactCount > 1) {
      return `Error: ${ambiguousExactMatchMessage(content, args.find)} in ${displayPath}.`;
    }
    if (exactCount === 1) {
      const replacement = withLineEnding(args.replace, insertedTextEol(content, args.find));
      content = content.replace(args.find, () => replacement);
      if (content === originalContent) {
        return `Error: edit_file made no changes in ${displayPath}. find/replace resolved to identical content.`;
      }
      writeTextFileAtomic(filePath, content);
      return edited(`File edited: ${displayPath}`);
    }

    const fileEol = content.includes("\r\n") ? "\r\n" : "\n";
    const normalizeEol = (value) => String(value || "").replace(/\r\n/g, "\n");
    const oldWithFileEol = normalizeEol(args.find).replace(/\n/g, fileEol);
    const newWithFileEol = normalizeEol(args.replace).replace(/\n/g, fileEol);
    const normalizedCount = content.split(oldWithFileEol).length - 1;
    if (normalizedCount === 0) {
      return `Error: find not found in ${displayPath}. Make sure it matches exactly (including whitespace/indentation); line-ending mismatch may be the cause.`;
    }
    if (normalizedCount > 1) {
      return `Error: ${ambiguousExactMatchMessage(content, oldWithFileEol)} in ${displayPath} after normalizing line endings.`;
    }

    content = content.replace(oldWithFileEol, () => newWithFileEol);
    if (content === originalContent) {
      return `Error: edit_file made no changes in ${displayPath}. find/replace resolved to identical content after line-ending normalization.`;
    }
    writeTextFileAtomic(filePath, content);
    return edited(`File edited: ${displayPath}`);
  }

  const LIST_MAX_ENTRIES = 200;

  // Where `absPath` really is, spelled under the workspace root, when every
  // link on the way resolves and the place is inside the workspace (the root
  // compared by its own real path, so a root reached through a link counts);
  // null otherwise: dangling, cyclic, or leading out of the workspace.
  function workspaceRealPath(cwd, absPath) {
    let real;
    let realRoot;
    try {
      real = fs.realpathSync.native(absPath);
      realRoot = fs.realpathSync.native(cwd);
    } catch {
      return null;
    }
    if (!isInsideRoot(real, realRoot, { followSymlinks: false })) return null;
    return path.join(path.resolve(cwd), path.relative(realRoot, real));
  }

  // The target a listing may show for the link at `linkPath`: an existing file
  // or directory inside the workspace that a path naming it directly could be
  // read at (not hidden, private, a .env file, or out of scope). Every other
  // link (dangling, cyclic, leaving the workspace by any route, or aimed at
  // such a path) gets null: it stays unlisted and its target is never shown.
  function listableLinkTarget(cwd, linkPath, scopePredicates) {
    const target = workspaceRealPath(cwd, linkPath);
    if (!target) return null;
    if (agentHiddenPathReasonForAbsolute(cwd, target)) return null;
    if (isUnreadablePath(cwd, target, scopePredicates)) return null;
    if (isSensitiveEnvFileOrTargetPath(target)) return null;
    let stat;
    try { stat = fs.statSync(target); } catch { return null; }
    if (!stat.isDirectory() && !stat.isFile()) return null;
    return { target, isDir: stat.isDirectory() };
  }

  // How a path named to ls, find or list_files is listed, or null when it
  // lists as missing. A link named outright stands for its listable target.
  // The walk runs where the entries really are (`walk`), so ignore rules and
  // checks judge the real place, while output keeps the named spelling.
  function namedListingRoot(cwd, target, scopePredicates) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() && path.resolve(target) !== path.resolve(cwd)) {
      const link = listableLinkTarget(cwd, target, scopePredicates);
      if (link) return { walk: link.target, isDir: link.isDir, link: link.target };
      // A named package link can be readable under its worktree spelling.
      // Keep that spelling for every child check and for the displayed path.
      if (!linkedDependencyReadPath(cwd, target) || isSensitiveEnvFileOrTargetPath(target)) return null;
    }
    let isDir = stat.isDirectory();
    if (stat.isSymbolicLink()) {
      try { isDir = fs.statSync(target).isDirectory(); } catch { return null; }
    } else if (!isDir && !stat.isFile()) return null;
    // A path outside the workspace (a linked dependency, another readable
    // root) is walked as written, as before.
    return { walk: workspaceRealPath(cwd, target) ?? target, isDir, link: null };
  }

  // The display path of an entry found walking `root.walk`, spelled under
  // the path the caller named.
  function namedDisplayPath(cwd, root, full) {
    return toDisplayPath(cwd, root.walk === root.target ? full : path.join(root.target, path.relative(root.walk, full)));
  }

  // The files and directories under `dir` an agent may see, depth first in
  // directory order (by name when `sorted`): skipped directories, hidden and
  // unreadable paths and git-ignored entries are left out, and at most
  // `limit` accepted entries come back. A link is listed only when it has a
  // listable target (see listableLinkTarget), even when the link itself is
  // git-ignored; its entry carries `link` (that target) and the target's
  // kind, and the walk never descends through it, so no tree is repeated and
  // no cycle is followed. Every other link is left out.
  // Every listing the agent gets (list_files_archived, ls, find) is this walk.
  function collectListing({ cwd, dir, scopePredicates, maxDepth = Infinity, accept, descend = null, limit = LIST_MAX_ENTRIES, sorted = false }) {
    const entries = [];
    let truncated = false;
    const isGitIgnored = isWorkspaceRootIgnoredByGit(dir) ? () => false : makeGitIgnoreChecker(cwd);
    const take = (entry) => {
      if (!accept(entry)) return true;
      if (entries.length >= limit) { truncated = true; return false; }
      entries.push(entry);
      return true;
    };
    const walk = (currentDir, depth) => {
      if (truncated) return;
      let children;
      try { children = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
      if (sorted) children.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      for (const child of children) {
        if (truncated) return;
        if (skipDirs.has(child.name)) continue;
        const full = path.join(currentDir, child.name);
        if (agentHiddenPathReasonForAbsolute(cwd, full)) continue;
        if (isUnreadablePath(cwd, full, scopePredicates)) continue;
        if (child.isSymbolicLink()) {
          const link = listableLinkTarget(cwd, full, scopePredicates);
          if (link && !take({ name: child.name, full, isDir: link.isDir, depth, link: link.target })) return;
          continue;
        }
        if (isGitIgnored(full)) continue;
        const isDir = child.isDirectory();
        if (!isDir && !child.isFile()) continue;
        if (!take({ name: child.name, full, isDir, depth })) return;
        if (isDir && depth < maxDepth && (!descend || descend({ name: child.name, full, isDir, depth }))) walk(full, depth + 1);
      }
    };
    walk(dir, 1);
    return { entries, truncated };
  }

  function execListFiles(args, cwd, scopePredicates) {
    let dir;
    const requestedDir = args.path ?? args.directory;
    try {
      dir = requestedDir ? readPath(cwd, requestedDir, scopePredicates) : cwd;
      const hiddenErr = agentHiddenPathError(cwd, dir, requestedDir || ".");
      if (hiddenErr) return `Error: ${hiddenErr}`;
    } catch (err) {
      return `Error: ${err.message}`;
    }
    if (!fs.existsSync(dir)) return `Error: Directory not found: ${toDisplayPath(cwd, dir)}`;
    // A directory the read policy admits behind a link out of the workspace
    // (a linked dependency, another readable root) is walked as written.
    const root = { target: dir, walk: (requestedDir && namedListingRoot(cwd, dir, scopePredicates)?.walk) || dir };
    const recursive = args.recursive !== false;
    const pattern = args.pattern || null;
    const globRegex = pattern ? new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$") : null;
    try {
      const { entries, truncated } = collectListing({
        cwd,
        dir: root.walk,
        scopePredicates,
        maxDepth: recursive ? Infinity : 1,
        accept: (entry) => !entry.isDir && (!globRegex || globRegex.test(entry.name)),
      });
      const output = entries.map((entry) => namedDisplayPath(cwd, root, entry.full)).join("\n") || "No files found.";
      return truncated ? `${output}\n... (truncated after 200 files)` : output;
    } catch (err) {
      return `Error listing files: ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  // A shell name pattern (`*`, `?`, `[a-z]`) as a regular expression over a
  // whole name. In a -path pattern `*` crosses directories, as find's does.
  function shellPatternRegex(pattern, { ignoreCase = false } = {}) {
    let source = "";
    const text = String(pattern);
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === "*") source += "[\\s\\S]*";
      else if (char === "?") source += "[\\s\\S]";
      else if (char === "[") {
        const close = text.indexOf("]", index + 2);
        if (close === -1) { source += "\\["; continue; }
        const body = text.slice(index + 1, close).replace(/\\/g, "\\\\").replace(/^!/, "^");
        source += `[${body}]`;
        index = close;
      } else if (char === "\\" && index + 1 < text.length) source += text[++index].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${source}$`, ignoreCase ? "i" : "");
  }

  // `ls` and `find`, as command-tool-calls.js parsed them, carried out over
  // collectListing: no program runs. Returns what the program would print and
  // exit with; a listing cut at the entry cap says so in `note`. A listable
  // link (see listableLinkTarget) shows where its content lives: ls prints
  // `name -> target` (a directory target ending in `/`), find prints the
  // link's path and matches -type by its target. A link named outright is
  // listed like its target, its entries spelled under the named path.
  function execListEntries(request, cwd, scopePredicates) {
    const lines = [];
    const errors = [];
    let truncated = false;
    const resolved = [];
    for (const requested of request.paths) {
      try {
        const target = readPath(cwd, requested, scopePredicates);
        const hiddenErr = agentHiddenPathError(cwd, target, requested);
        if (hiddenErr) { errors.push(`${request.program}: ${hiddenErr}`); continue; }
        const named = namedListingRoot(cwd, target, scopePredicates);
        if (!named) {
          errors.push(`${request.program}: ${toDisplayPath(cwd, target)}: No such file or directory`);
          continue;
        }
        resolved.push({ requested, target, ...named });
      } catch (err) {
        errors.push(`${request.program}: ${sanitizeAbsolutePathsInText(String(err?.message || err), cwd)}`);
      }
    }
    const room = () => LIST_MAX_ENTRIES - lines.length;
    try {
      if (request.program === "find") {
        const tests = request.tests.map(({ test, pattern }) => ({
          test,
          regex: shellPatternRegex(pattern, { ignoreCase: test === "iname" }),
        }));
        for (const root of resolved) {
          if (truncated) break;
          const shown = (full) => namedDisplayPath(cwd, root, full);
          const matches = (entry) => {
            if (entry.depth < request.minDepth) return false;
            if (request.type && (request.type === "d") !== entry.isDir) return false;
            const display = shown(entry.full);
            return tests.every(({ test, regex }) => (test === "path"
              ? regex.test(display) || regex.test(`./${display}`)
              : regex.test(entry.name)));
          };
          const self = { name: path.basename(root.target), full: root.walk, isDir: root.isDir, depth: 0 };
          if (matches(self)) {
            if (room() <= 0) { truncated = true; break; }
            lines.push(shown(root.walk));
          }
          if (!root.isDir || request.maxDepth < 1) continue;
          const listing = collectListing({ cwd, dir: root.walk, scopePredicates, maxDepth: request.maxDepth, accept: matches, limit: room(), sorted: true });
          for (const entry of listing.entries) lines.push(shown(entry.full));
          truncated ||= listing.truncated;
        }
      } else {
        const needStat = request.long || request.sort !== "name";
        const describe = (entry, name) => {
          let stat = null;
          if (needStat) { try { stat = fs.statSync(entry.full); } catch { stat = null; } }
          const label = entry.link
            ? `${name} -> ${toDisplayPath(cwd, entry.link)}${entry.isDir ? "/" : ""}`
            : entry.isDir ? `${name}/` : name;
          return { ...entry, label, size: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
        };
        const order = (rows) => {
          if (request.sort === "time") rows.sort((left, right) => right.mtimeMs - left.mtimeMs);
          else if (request.sort === "size") rows.sort((left, right) => right.size - left.size);
          if (request.reverse) rows.reverse();
          return rows;
        };
        const print = (row) => (request.long
          ? `${row.link ? "l" : row.isDir ? "d" : "-"} ${String(row.isDir ? "-" : row.size).padStart(10)} ${new Date(row.mtimeMs).toISOString().slice(0, 16).replace("T", " ")} ${row.label}`
          : row.label);
        const visible = (entry) => request.hidden || !entry.name.startsWith(".");
        // Paths named outright (files, or directories under -d) come first, as ls prints them.
        const named = resolved.filter((entry) => request.self || !entry.isDir);
        const directories = resolved.filter((entry) => !request.self && entry.isDir);
        for (const row of order(named.map((entry) => describe({ full: entry.walk, isDir: entry.isDir, link: entry.link }, entry.requested.replace(/\/+$/, "") || "/")))) {
          if (room() <= 0) { truncated = true; break; }
          lines.push(print(row));
        }
        for (const root of directories) {
          if (truncated) break;
          const listing = collectListing({
            cwd,
            dir: root.walk,
            scopePredicates,
            maxDepth: request.recursive ? Infinity : 1,
            accept: visible,
            // A hidden directory's contents stay hidden with it.
            descend: visible,
            limit: room(),
            sorted: true,
          });
          truncated ||= listing.truncated;
          // A recursive listing names each entry by its path, so a line can be
          // read or searched as it stands; one directory's entries are names.
          const heading = !request.recursive && (resolved.length > 1 || errors.length > 0);
          if (heading) lines.push(`${lines.length > 0 ? "\n" : ""}${toDisplayPath(cwd, root.target)}:`);
          const rows = listing.entries
            .map((entry) => describe(entry, request.recursive ? namedDisplayPath(cwd, root, entry.full) : entry.name));
          for (const row of order(rows)) lines.push(print(row));
        }
      }
    } catch (err) {
      errors.push(`${request.program}: ${sanitizeAbsolutePathsInText(String(err?.message || err), cwd)}`);
    }
    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      stderr: errors.join("\n"),
      status: errors.length > 0 ? (request.program === "ls" ? 2 : 1) : 0,
      note: truncated ? `... (truncated after ${LIST_MAX_ENTRIES} entries; list a narrower path or add a name pattern)` : "",
    };
  }

  // Entries beside a missing path, nearest first. `close` marks a plural,
  // singular or one-letter slip (`tests` for `test`).
  function nearestExistingSiblings(missingPath, cwd, scopePredicates) {
    const parent = path.dirname(missingPath);
    const wanted = path.basename(missingPath).toLowerCase();
    let names;
    try {
      names = fs.readdirSync(parent, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith("."))
        .filter((entry) => !isUnreadablePath(cwd, path.join(parent, entry.name), scopePredicates))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    const distance = (a, b) => {
      const row = Array.from({ length: b.length + 1 }, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
          const above = row[j];
          row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
          diagonal = above;
        }
      }
      return row[b.length];
    };
    return names
      .map((name) => {
        const lower = name.toLowerCase();
        const d = distance(lower, wanted);
        const close = wanted.length >= 3 && (lower === `${wanted}s` || `${lower}s` === wanted || d <= 1);
        return { path: path.join(parent, name), d, close };
      })
      .filter((entry) => entry.d <= Math.max(2, Math.floor(wanted.length / 2)))
      .sort((a, b) => a.d - b.d)
      .slice(0, 5);
  }

  function execSearchFiles(args, cwd, scopePredicates) {
    if (!args || typeof args.pattern !== "string") return "Error: pattern is required and must be a string.";

    const outputMode = typeof args.output_mode === "string" ? args.output_mode : "content";
    if (!["content", "files_with_matches", "count"].includes(outputMode)) {
      return `Error: Unsupported output_mode "${outputMode}".`;
    }

    const sharedContext = args.context != null ? toNonNegativeInt(args.context, 0) : null;
    let beforeContext = sharedContext != null ? sharedContext : 0;
    let afterContext = sharedContext != null ? sharedContext : 0;
    if (args.before_context != null) beforeContext = toNonNegativeInt(args.before_context, 0);
    if (args.after_context != null) afterContext = toNonNegativeInt(args.after_context, 0);
    beforeContext = Math.min(beforeContext, 1);
    afterContext = Math.min(afterContext, 1);

    const offset = toNonNegativeInt(args.offset, 0);
    const headLimit = Math.min(toNonNegativeInt(args.head_limit, SEARCH_DEFAULT_HEAD_LIMIT), SEARCH_MAX_HEAD_LIMIT);

    try {
      let searchPath;
      try {
        searchPath = args.path ? readPath(cwd, args.path, scopePredicates) : cwd;
      } catch (err) {
        return `Error: ${err.message}`;
      }
      const hiddenErr = agentHiddenPathError(cwd, searchPath, args.path || ".");
      if (hiddenErr) return `Error: ${hiddenErr}`;
      if (!fs.existsSync(searchPath)) {
        const nearby = args._pathRepaired ? [] : nearestExistingSiblings(searchPath, cwd, scopePredicates);
        const close = nearby.filter((entry) => entry.close);
        const [only] = close;
        const listed = nearby.slice(0, 5).map((entry) => toDisplayPath(cwd, entry.path));
        const notFound = `Error: Directory not found: ${toDisplayPath(cwd, searchPath)}${listed.length > 0 ? `. Nearby: ${listed.join(", ")}` : ""}`;
        if (close.length === 1) {
          const repaired = path.relative(cwd, only.path) || ".";
          return Promise.resolve(execSearchFiles({ ...args, path: repaired, _pathRepaired: true }, cwd, scopePredicates))
            .then((result) => (String(result).startsWith("Error:")
              ? notFound
              : `${toDisplayPath(cwd, searchPath)} does not exist; searched ${toDisplayPath(cwd, only.path)}.\n${result}`));
        }
        return notFound;
      }
      const isDir = fs.existsSync(searchPath) && fs.statSync(searchPath).isDirectory();
      if (!isDir && isSensitiveEnvFileOrTargetPath(searchPath)) {
        return "Error: Access to .env files is blocked. Use documented config examples or code paths instead.";
      }
      const rootPath = isDir ? searchPath : path.dirname(searchPath);
      const targetPath = isDir ? "." : path.basename(searchPath);
      // ripgrep's --max-filesize only filters directory walks, and --json
      // carries every matching line whole: an 8.9 MB single-line JSON file
      // overflowed the output buffer (ENOBUFS) on 2026-10-01.
      const oversizedFileTarget = !isDir && fs.statSync(searchPath).size > SEARCH_MAX_FILE_BYTES;
      if (oversizedFileTarget && outputMode === "content") return LONG_LINE_SEARCH_GUIDANCE;

      const rgArgs = [
        "--json",
        "--line-number",
        "--with-filename",
        "--color=never",
        "--no-messages",
        "--hidden",
        "--max-filesize",
        String(SEARCH_MAX_FILE_BYTES),
      ];
      if (isWorkspaceRootIgnoredByGit(rootPath)) rgArgs.push("--no-ignore");
      if (args.include) rgArgs.push("--glob", ripgrepIncludeGlob(args.include));
      // Later ripgrep globs win: an include must not re-admit hidden metadata
      // or sensitive files excluded by the workspace policy.
      addRipgrepSkipGlobs(rgArgs, skipDirs);
      addAgentHiddenRipgrepGlobs(rgArgs);
      if (args.literal) rgArgs.push("--fixed-strings");
      if (args.case_insensitive) rgArgs.push("--ignore-case");
      if (args.multiline || (!args.literal && regexPatternNeedsMultiline(args.pattern))) {
        rgArgs.push("--multiline");
        rgArgs.push("--multiline-dotall");
      }
      rgArgs.push("--regexp", args.pattern);
      rgArgs.push("--", targetPath);

      // File lists and counts do not need line text: ripgrep's own -l and
      // --count-matches output stays small however long the lines are.
      const compactRipgrepListing = () => {
        const listArgs = rgArgs.filter((arg) => arg !== "--json" && arg !== "--line-number");
        const regexpIndex = listArgs.indexOf("--regexp");
        listArgs.splice(regexpIndex, 0, "--null", outputMode === "count" ? "--count-matches" : "--files-with-matches");
        const listed = spawnSyncImpl(ripgrepCommand, listArgs, {
          cwd: rootPath,
          encoding: "utf-8",
          maxBuffer: SEARCH_RIPGREP_MAX_BUFFER,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: SEARCH_RIPGREP_TIMEOUT_MS,
          windowsHide: true,
        });
        if (listed.error) return `Error: search_files ripgrep failed - ${sanitizeAbsolutePathsInText(listed.error.message, cwd)}`;
        if (listed.status === 1) return "No matches found.";
        if (listed.status !== 0) return `Error: search_files ripgrep failed (${listed.status ?? "unknown"}) - ${sanitizeAbsolutePathsInText(compactRipgrepStderr(listed.stderr), cwd) || "unknown error"}`;
        const rows = [];
        const text = String(listed.stdout || "");
        const entries = outputMode === "count"
          ? text.split(/\r?\n/).filter(Boolean).map((line) => {
            const [file, count] = line.split("\0");
            return { file, count };
          })
          : text.split("\0").filter(Boolean).map((file) => ({ file: file.trim(), count: null }));
        for (const entry of entries) {
          if (!entry.file) continue;
          const filePath = path.resolve(rootPath, entry.file);
          if (isSensitiveEnvFileOrTargetPath(filePath) || agentHiddenPathReasonForAbsolute(cwd, filePath)) continue;
          if (isUnreadablePath(cwd, filePath, scopePredicates)) continue;
          const display = toDisplayPath(cwd, filePath);
          rows.push(outputMode === "count" ? `${display}:${entry.count}` : display);
        }
        rows.sort((a, b) => a.localeCompare(b));
        return boundedSearchRows(rows, { offset, headLimit });
      };
      if (oversizedFileTarget) return compactRipgrepListing();

      const result = spawnSyncImpl(ripgrepCommand, rgArgs, {
        cwd: rootPath,
        encoding: "utf-8",
        maxBuffer: SEARCH_RIPGREP_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: SEARCH_RIPGREP_TIMEOUT_MS,
        windowsHide: true,
      });

      if (result.error?.code === "ENOBUFS") {
        if (outputMode === "content") return LONG_LINE_SEARCH_GUIDANCE;
        return compactRipgrepListing();
      }
      if (result.error) {
        if (result.error.code === "ETIMEDOUT") {
          return `Error: search_files timed out after ${SEARCH_RIPGREP_TIMEOUT_MS / 1000}s. Narrow the path or simplify the pattern.`;
        }
        if (["ENOENT", "EACCES", "EPERM"].includes(result.error.code)) {
          return formatRipgrepRequirementError(ripgrepCommand, result.error);
        }
        return `Error: search_files ripgrep failed - ${sanitizeAbsolutePathsInText(result.error.message, cwd)}`;
      }

      if (result.status === 1) return "No matches found.";
      if (result.status !== 0) {
        const stderr = compactRipgrepStderr(result.stderr);
        if (/regex parse error|error parsing regex|PCRE2|invalid regex/i.test(stderr)) {
          // A pattern that does not parse is usually code text with a bare
          // parenthesis (`update_from(`). Match grouping characters literally,
          // then the whole pattern, instead of spending the caller's turn.
          if (!args.literal && !args._patternRepaired) {
            const escaped = args.pattern.replace(/(?<!\\)[()[\]]/g, (ch) => `\\${ch}`);
            const literal = () => Promise.resolve(execSearchFiles({ ...args, literal: true, _patternRepaired: true }, cwd, scopePredicates))
              .then((result) => `The pattern is not a valid regex; it was searched as literal text.\n${result}`);
            if (escaped === args.pattern) return literal();
            return Promise.resolve(execSearchFiles({ ...args, pattern: escaped, _patternRepaired: true }, cwd, scopePredicates))
              .then((result) => (String(result).startsWith("Error: Invalid ripgrep pattern")
                ? literal()
                : `The pattern is not a valid regex; its parentheses and brackets were matched as literal characters.\n${result}`));
          }
          return `Error: Invalid ripgrep pattern - ${stderr || "unknown parse error"}`;
        }
        return `Error: search_files ripgrep failed (${result.status ?? "unknown"}) - ${sanitizeAbsolutePathsInText(stderr, cwd) || "unknown error"}`;
      }

      const { filesWithMatches, fileMatchCounts, contentRows } = parseRipgrepJsonMatches(
        result.stdout,
        rootPath,
        outputMode,
        beforeContext,
        afterContext,
        {
          isSensitivePath: (filePath) => isSensitiveEnvFileOrTargetPath(filePath)
            || !!agentHiddenPathReasonForAbsolute(cwd, filePath)
            || isUnreadablePath(cwd, filePath, scopePredicates),
          toDisplay: (filePath) => toDisplayPath(cwd, filePath),
        },
      );

      if (outputMode === "files_with_matches") {
        const rows = [...filesWithMatches].sort((a, b) => a.localeCompare(b));
        return boundedSearchRows(rows, { offset, headLimit });
      }

      if (outputMode === "count") {
        const rows = [...fileMatchCounts.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([file, count]) => `${file}:${count}`);
        return boundedSearchRows(rows, { offset, headLimit });
      }

      return renderSearchContentRows(contentRows, { offset, headLimit }, transformSearchRows, { cwd, scopePredicates });
    } catch (err) {
      return `Error: search_files failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execHashFile(args, cwd, scopePredicates) {
    try {
      const filePath = safePathImpl(cwd, args.path, scopePredicates);
      const hiddenErr = agentHiddenPathError(cwd, filePath, args.path);
      if (hiddenErr) {
        return JSON.stringify({
          path: toDisplayPath(cwd, filePath),
          exists: fs.existsSync(filePath),
          error: hiddenErr,
        }, null, 2);
      }
      if (isSensitiveEnvFileOrTargetPath(filePath)) {
        return JSON.stringify({
          path: toDisplayPath(cwd, filePath),
          exists: fs.existsSync(filePath),
          error: "Access to .env files is blocked. Use documented config examples or code paths instead.",
        }, null, 2);
      }
      if (!fs.existsSync(filePath)) {
        return JSON.stringify({ path: toDisplayPath(cwd, filePath), exists: false }, null, 2);
      }
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        return JSON.stringify({
          path: toDisplayPath(cwd, filePath),
          exists: true,
          isFile: false,
          isDirectory: stat.isDirectory(),
        }, null, 2);
      }
      if (stat.size > HASH_FILE_MAX_SIZE_BYTES) {
        return JSON.stringify({
          path: toDisplayPath(cwd, filePath),
          exists: true,
          isFile: true,
          error: `File exceeds the ${HASH_FILE_MAX_SIZE_BYTES}-byte hash limit.`,
        }, null, 2);
      }
      const algorithm = args.algorithm || "sha256";
      const hasher = crypto.createHash(algorithm);
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      const fd = fs.openSync(filePath, "r");
      let totalBytes = 0;
      try {
        for (;;) {
          const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          totalBytes += bytesRead;
          if (totalBytes > HASH_FILE_MAX_SIZE_BYTES) {
            return JSON.stringify({
              path: toDisplayPath(cwd, filePath),
              exists: true,
              isFile: true,
              error: `File exceeds the ${HASH_FILE_MAX_SIZE_BYTES}-byte hash limit.`,
            }, null, 2);
          }
          hasher.update(buffer.subarray(0, bytesRead));
        }
      } finally {
        fs.closeSync(fd);
      }
      const hash = hasher.digest("hex");
      return JSON.stringify({
        path: toDisplayPath(cwd, filePath),
        exists: true,
        isFile: true,
        algorithm,
        size: stat.size,
        hash,
      }, null, 2);
    } catch (err) {
      return `Error: ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execFetchRef(args, _cwd = null, _scopePredicates = null, context = {}) {
    try {
      return fetchHashRefTool(args || {}, { context, requireTraversal: true });
    } catch (err) {
      return `Error: fetch_ref failed - ${err?.message || String(err)}`;
    }
  }

  function execTraverseRef(args, _cwd = null, _scopePredicates = null, context = {}) {
    try {
      return fetchHashRefTool(args || {}, { context, requireTraversal: true });
    } catch (err) {
      return `Error: traverse_ref failed - ${err?.message || String(err)}`;
    }
  }

  function execCreateHash(args, _cwd = null, _scopePredicates = null, context = {}) {
    try {
      return createHashRefTool(args || {}, { context });
    } catch (err) {
      return `Error: create_ref failed - ${err?.message || String(err)}`;
    }
  }

  function normalizeArtifactExtension(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return "";
    return raw.startsWith(".") ? raw : `.${raw}`;
  }

  function artifactManifestPatternsFor(taskMode) {
    const protocol = getArtifactProtocol(taskMode) || {};
    return (protocol.allowed_manifest_files || []).map((entry) => {
      const str = String(entry || "");
      if (!str.includes("*")) return { kind: "exact", value: str };
      const escaped = str.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return { kind: "glob", value: new RegExp(`^${escaped}$`) };
    });
  }

  function isArtifactManifestFile(relPath, patterns) {
    const basename = String(relPath || "").split("/").pop();
    for (const pattern of patterns) {
      if (pattern.kind === "exact" ? pattern.value === basename : pattern.value.test(basename)) return true;
    }
    return false;
  }

  function resolveArtifactChild(rootPath, relPath) {
    const raw = String(relPath || "").trim();
    if (!raw) return null;
    return resolvePathWithin(rootPath, raw, { allowEqual: false });
  }

  function isWritableArtifactRoot(rootPath, scopePredicates) {
    if (!scopePredicates?.hasScope) return false;
    return scopePredicates.canCreate(rootPath)
      || scopePredicates.canEdit(rootPath)
      || scopePredicates.isWithinScopeRoot(rootPath);
  }

  function readImageFacts(filePath) {
    const buffer = fs.readFileSync(filePath);
    const format = detectImageFormat(buffer);
    let width = null;
    let height = null;
    let hasTransparency = null;
    if (format === "png") {
      try {
        const parsed = decodePngToRgba(buffer);
        width = parsed.width;
        height = parsed.height;
        hasTransparency = false;
        for (let i = 3; i < parsed.data.length; i += 4) {
          if (parsed.data[i] < 255) {
            hasTransparency = true;
            break;
          }
        }
      } catch {
        if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
          width = buffer.readUInt32BE(16);
          height = buffer.readUInt32BE(20);
        }
      }
    } else if (format === "jpeg") {
      const dims = readJpegDimensions(buffer);
      width = dims.width;
      height = dims.height;
      hasTransparency = false;
    }
    return {
      format,
      width,
      height,
      hasTransparency,
      bytes: buffer.length,
    };
  }

  function execValidateArtifactOutput(args, cwd, scopePredicates) {
    const rootArg = args.output_root || ".";
    const rootPath = safePathImpl(cwd, rootArg, scopePredicates);
    if (!fs.existsSync(rootPath)) return `Error: Artifact output root not found: ${toDisplayPath(cwd, rootPath)}`;
    if (!fs.statSync(rootPath).isDirectory()) return `Error: Artifact output root is not a directory: ${toDisplayPath(cwd, rootPath)}`;
    if (scopePredicates?.hasScope && !isWritableArtifactRoot(rootPath, scopePredicates)) {
      return `Error: validate_artifact_output blocked - ${rootArg} is outside the allowed artifact scope.`;
    }

    const taskMode = String(args.task_mode || "image").trim() || "image";
    const manifest = buildManifest(rootPath, rootPath);
    const protocolResult = validateManifestAgainstContract(manifest, taskMode);
    const violations = [...(protocolResult.violations || [])];
    const warnings = [...(protocolResult.warnings || [])];
    const manifestPatterns = artifactManifestPatternsFor(taskMode);
    const manifestFileSet = new Set(
      manifest.files
        .filter((file) => isArtifactManifestFile(file.path, manifestPatterns))
        .map((file) => file.path),
    );

    const allowedExtensions = Array.isArray(args.allowed_extensions) && args.allowed_extensions.length > 0
      ? new Set(args.allowed_extensions.map(normalizeArtifactExtension).filter(Boolean))
      : null;
    if (allowedExtensions) {
      const disallowed = manifest.files.filter((file) => !manifestFileSet.has(file.path) && !allowedExtensions.has(file.ext));
      if (disallowed.length > 0) {
        violations.push(`${disallowed.length} file(s) with disallowed formats: ${disallowed.slice(0, 8).map((file) => `${file.path} (${file.ext || "no extension"})`).join(", ")}`);
      }
    }

    if (Number.isInteger(Number(args.min_bytes)) && Number(args.min_bytes) >= 0) {
      const minBytes = Number(args.min_bytes);
      const undersized = manifest.files.filter((file) => !manifestFileSet.has(file.path) && file.size < minBytes);
      if (undersized.length > 0) {
        violations.push(`${undersized.length} file(s) below minimum size (${minBytes} bytes): ${undersized.slice(0, 8).map((file) => file.path).join(", ")}`);
      }
    }

    const byPath = new Map(manifest.files.map((file) => [file.path, file]));
    for (const expected of Array.isArray(args.expected_files) ? args.expected_files : []) {
      const rel = normPath(expected);
      if (!byPath.has(rel)) violations.push(`Missing expected file: ${rel}`);
    }

    const imageChecks = [];
    for (const spec of Array.isArray(args.expected_images) ? args.expected_images : []) {
      const rel = normPath(spec?.path || "");
      if (!rel) {
        violations.push("Expected image entry is missing path.");
        continue;
      }
      const imagePath = resolveArtifactChild(rootPath, rel);
      if (!imagePath) {
        violations.push(`Expected image path escapes output_root: ${rel}`);
        continue;
      }
      if (!fs.existsSync(imagePath)) {
        violations.push(`Missing expected image: ${rel}`);
        continue;
      }
      if (!fs.statSync(imagePath).isFile()) {
        violations.push(`Expected image is not a file: ${rel}`);
        continue;
      }
      let facts;
      try {
        facts = readImageFacts(imagePath);
      } catch (err) {
        violations.push(`Could not inspect expected image ${rel}: ${sanitizeAbsolutePathsInText(err.message, cwd)}`);
        continue;
      }
      imageChecks.push({ path: rel, ...facts });
      if (spec.width != null && facts.width !== Number(spec.width)) {
        violations.push(`${rel} width ${facts.width} does not equal expected ${Number(spec.width)}`);
      }
      if (spec.height != null && facts.height !== Number(spec.height)) {
        violations.push(`${rel} height ${facts.height} does not equal expected ${Number(spec.height)}`);
      }
      if (spec.min_width != null && !(facts.width >= Number(spec.min_width))) {
        violations.push(`${rel} width ${facts.width} is below minimum ${Number(spec.min_width)}`);
      }
      if (spec.min_height != null && !(facts.height >= Number(spec.min_height))) {
        violations.push(`${rel} height ${facts.height} is below minimum ${Number(spec.min_height)}`);
      }
      if (spec.max_width != null && !(facts.width <= Number(spec.max_width))) {
        violations.push(`${rel} width ${facts.width} exceeds maximum ${Number(spec.max_width)}`);
      }
      if (spec.max_height != null && !(facts.height <= Number(spec.max_height))) {
        violations.push(`${rel} height ${facts.height} exceeds maximum ${Number(spec.max_height)}`);
      }
      if (typeof spec.transparent === "boolean" && facts.hasTransparency !== null && facts.hasTransparency !== spec.transparent) {
        violations.push(`${rel} transparency ${facts.hasTransparency} does not equal expected ${spec.transparent}`);
      }
    }

    return JSON.stringify({
      ok: violations.length === 0,
      output_root: toDisplayPath(cwd, rootPath),
      task_mode: taskMode,
      manifest,
      image_checks: imageChecks,
      violations,
      warnings,
    }, null, 2);
  }

  function execPruneArtifactOutput(args, cwd, scopePredicates) {
    const rootArg = args.output_root || ".";
    const rootPath = safePathImpl(cwd, rootArg, scopePredicates);
    if (!fs.existsSync(rootPath)) return `Error: Artifact output root not found: ${toDisplayPath(cwd, rootPath)}`;
    if (!fs.statSync(rootPath).isDirectory()) return `Error: Artifact output root is not a directory: ${toDisplayPath(cwd, rootPath)}`;
    // The walk does not follow links below the root, so judging the root's
    // own resolved path judges every file it deletes.
    const realRootPath = realMutationTarget(cwd, rootPath, scopePredicates);
    if (!isWritableArtifactRoot(realRootPath, scopePredicates)) {
      return `Error: prune_artifact_output blocked - ${rootArg} is outside the allowed artifact scope.`;
    }

    const taskMode = String(args.task_mode || "image").trim() || "image";
    const protocol = getArtifactProtocol(taskMode) || {};
    const allowedExtensions = new Set(
      (Array.isArray(args.allowed_extensions) && args.allowed_extensions.length > 0
        ? args.allowed_extensions
        : (protocol.allowed_formats || [".png", ".jpg", ".jpeg", ".webp"]))
        .map(normalizeArtifactExtension)
        .filter(Boolean),
    );
    const manifestPatterns = artifactManifestPatternsFor(taskMode);
    const keepPaths = new Set((Array.isArray(args.keep_paths) ? args.keep_paths : []).map(normPath).filter(Boolean));
    const dryRun = args.dry_run === true;
    const removeEmptyDirs = args.remove_empty_dirs !== false;
    const maxDeleteCount = Number.isInteger(Number(args.max_delete_count))
      ? Math.max(0, Number(args.max_delete_count))
      : 50;

    const candidates = [];
    const kept = [];
    const blocked = [];
    const dirs = [];
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = normPath(path.relative(rootPath, full));
        if (entry.isDirectory()) {
          dirs.push(full);
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const keep = keepPaths.has(rel) || allowedExtensions.has(ext) || isArtifactManifestFile(rel, manifestPatterns);
        if (keep) {
          kept.push(rel);
          continue;
        }
        const realFull = path.join(realRootPath, rel);
        if (scopePredicates?.hasScope && !scopePredicates.canEdit(realFull) && !scopePredicates.canCreate(realFull)) {
          blocked.push(rel);
          continue;
        }
        candidates.push({ rel, full });
      }
    }

    try {
      walk(rootPath);
    } catch (err) {
      return `Error: prune_artifact_output scan failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
    if (blocked.length > 0) {
      return `Error: prune_artifact_output blocked ${blocked.length} out-of-scope file(s): ${blocked.slice(0, 8).join(", ")}`;
    }
    if (candidates.length > maxDeleteCount) {
      return `Error: prune_artifact_output matched ${candidates.length} file(s), exceeding max_delete_count=${maxDeleteCount}. Re-run with a higher cap if this is intentional.`;
    }

    const removedDirs = [];
    if (!dryRun) {
      for (const candidate of candidates) fs.rmSync(candidate.full, { force: true });
      if (removeEmptyDirs) {
        for (const dir of dirs.sort((a, b) => b.length - a.length)) {
          if (dir === rootPath) continue;
          try {
            if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
              fs.rmdirSync(dir);
              removedDirs.push(normPath(path.relative(rootPath, dir)));
            }
          } catch { /* best effort */ }
        }
      }
    }

    return JSON.stringify({
      ok: true,
      dry_run: dryRun,
      output_root: toDisplayPath(cwd, rootPath),
      task_mode: taskMode,
      allowed_extensions: [...allowedExtensions],
      kept_count: kept.length,
      kept: kept.slice(0, 50),
      [dryRun ? "would_delete" : "deleted"]: candidates.map((candidate) => candidate.rel),
      removed_empty_dirs: removedDirs,
    }, null, 2);
  }

  function normalizeImageOutputFormat(value, destPath = "") {
    const raw = String(value || "").trim().toLowerCase().replace(/^\./, "");
    if (raw === "jpg" || raw === "jpeg") return "jpeg";
    if (raw === "png") return "png";
    const ext = path.extname(String(destPath || "")).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
    if (ext === ".png") return "png";
    return null;
  }

  function validateImageOutputExtension(toolName, outputFormat, destPath) {
    const ext = path.extname(destPath).toLowerCase();
    if (outputFormat === "png" && ext !== ".png") {
      return `Error: ${toolName} output_path must end in .png for output_format=png.`;
    }
    if (outputFormat === "jpeg" && ext !== ".jpg" && ext !== ".jpeg") {
      return `Error: ${toolName} output_path must end in .jpg or .jpeg for output_format=jpeg.`;
    }
    return null;
  }

  function jpegQuality(args = {}) {
    const n = Number(args.quality ?? args.jpeg_quality ?? args.jpegQuality ?? 90);
    if (!Number.isFinite(n)) return 90;
    return Math.max(1, Math.min(100, Math.round(n)));
  }

  // Temps sit beside the file a destination link names, so the rename below
  // stays on its filesystem.
  function tempSiblingPath(destPath, ext) {
    const target = realpathExistingPrefix(destPath);
    return path.join(
      path.dirname(target),
      `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp${ext}`,
    );
  }

  function removeFileBestEffort(filePath) {
    try { fs.rmSync(filePath, { force: true }); } catch { /* best effort */ }
  }

  function replaceFileWithTemp(tempPath, destArgPath) {
    // A destination link is written through, as the direct PNG writes are.
    const destPath = realpathExistingPrefix(destArgPath);
    const backupPath = fs.existsSync(destPath) ? tempSiblingPath(destPath, ".bak") : null;
    try {
      if (backupPath) fs.renameSync(destPath, backupPath);
      fs.renameSync(tempPath, destPath);
      if (backupPath) removeFileBestEffort(backupPath);
    } catch (err) {
      if (backupPath && fs.existsSync(backupPath) && !fs.existsSync(destPath)) {
        try { fs.renameSync(backupPath, destPath); } catch { /* preserve backup for manual recovery */ }
      }
      throw err;
    }
  }

  // An image destination is judged where the write lands (decision E1): a
  // link cannot carry it into a protected or out-of-scope path.
  function imageDestinationError(toolLabel, destArg, destPath, cwd, scopePredicates) {
    const target = realMutationTarget(cwd, destPath, scopePredicates);
    for (const candidate of new Set([destPath, target])) {
      const reason = protectedMutablePathReason(relativePathFromCwd(cwd, candidate));
      if (reason) return `Error: ${toolLabel} blocked - ${destArg} is protected: ${reason}.`;
    }
    if (!scopePredicates?.hasScope) return null;
    if (fs.existsSync(destPath)) {
      return scopePredicates.canEdit(target) ? null : `Error: ${toolLabel} blocked - ${destArg} is outside the allowed edit scope.`;
    }
    return scopePredicates.canCreate(target) ? null : `Error: ${toolLabel} blocked - ${destArg} is outside the allowed creation scope.`;
  }

  function readValidatedJpegDimensions(filePath, toolName) {
    const outputBuffer = fs.readFileSync(filePath);
    if (detectImageFormat(outputBuffer) !== "jpeg") {
      throw new Error(`${toolName} converter produced a non-JPEG output.`);
    }
    return readJpegDimensions(outputBuffer);
  }

  function writeRgbaImage(destPath, width, height, rgba, outputFormat, args = {}) {
    if (outputFormat === "png") {
      fs.writeFileSync(destPath, encodeRgbaToPng(width, height, rgba));
      return { ok: true, converter: "native-png" };
    }
    if (outputFormat !== "jpeg") {
      return { ok: false, error: `Error: unsupported image output_format=${outputFormat}` };
    }
    const tempPath = path.join(
      path.dirname(destPath),
      `.${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp.png`,
    );
    const tempJpegPath = tempSiblingPath(destPath, ".jpg");
    try {
      fs.writeFileSync(tempPath, encodeRgbaToPng(width, height, rgba));
      const converted = convertImageToJpeg(fs.readFileSync(tempPath), tempPath, tempJpegPath, { quality: jpegQuality(args) });
      if (!converted.ok) return converted;
      readValidatedJpegDimensions(tempJpegPath, "write_image");
      replaceFileWithTemp(tempJpegPath, destPath);
      return { ok: true, converter: converted.converter };
    } catch (err) {
      return { ok: false, error: `Error: JPEG write failed - ${err.message}` };
    } finally {
      removeFileBestEffort(tempPath);
      removeFileBestEffort(tempJpegPath);
    }
  }

  function execResizeImage(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;
    if (path.extname(srcPath).toLowerCase() !== ".png") {
      return "Error: resize_image currently supports PNG files only.";
    }

    const width = Number(args.width);
    const height = Number(args.height);
    if (!Number.isInteger(width) || width <= 0) return "Error: width must be a positive integer.";
    if (!Number.isInteger(height) || height <= 0) return "Error: height must be a positive integer.";
    if (width > 8192 || height > 8192) return "Error: resize_image target dimensions must be <= 8192 px.";

    const destArg = args.output_path || args.path;
    const destPath = safePathImpl(cwd, destArg, scopePredicates);
    const outputFormat = normalizeImageOutputFormat(args.output_format, destPath) || "png";
    const extensionError = validateImageOutputExtension("resize_image", outputFormat, destPath);
    if (extensionError) return extensionError;
    const destErr = imageDestinationError("resize_image", destArg, destPath, cwd, scopePredicates);
    if (destErr) return destErr;
    const lockErr = guardToolWriteLock("resize_image", destArg, cwd);
    if (lockErr) return lockErr;

    try {
      const parsed = decodePngToRgba(fs.readFileSync(srcPath));
      const mode = args.mode || "fit";
      const resized = resizeRgbaNearest(parsed.width, parsed.height, parsed.data, width, height, mode);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const written = writeRgbaImage(destPath, width, height, resized, outputFormat, args);
      if (!written.ok) return written.error;
      return JSON.stringify({
        ok: true,
        input: toDisplayPath(cwd, srcPath),
        output: toDisplayPath(cwd, destPath),
        output_format: outputFormat,
        converter: written.converter || null,
        mode,
        original: { width: parsed.width, height: parsed.height },
        resized: { width, height },
      }, null, 2);
    } catch (err) {
      return `Error: resize_image failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execReadImageMetadata(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;
    const buffer = fs.readFileSync(srcPath);
    const format = detectImageFormat(buffer);
    let width = null;
    let height = null;
    if (format === "png") {
      try {
        const parsed = decodePngToRgba(buffer);
        width = parsed.width;
        height = parsed.height;
      } catch {
        if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
          width = buffer.readUInt32BE(16);
          height = buffer.readUInt32BE(20);
        }
      }
    } else if (format === "jpeg") {
      const dims = readJpegDimensions(buffer);
      width = dims.width;
      height = dims.height;
    }
    return JSON.stringify({
      path: path.relative(cwd, srcPath).replace(/\\/g, "/"),
      format,
      width,
      height,
      bytes: stat.size,
      extension: path.extname(srcPath).toLowerCase().replace(/^\./, ""),
    }, null, 2);
  }

  // The smaller of a pixel re-encode and the original with its metadata
  // chunks stripped. Neither carries text, EXIF or other metadata, and the
  // result is never larger than the input.
  function metadataFreePng(original) {
    const parsed = decodePngToRgba(original);
    const encoded = encodeRgbaToPng(parsed.width, parsed.height, parsed.data);
    const stripped = stripPngMetadataChunks(original);
    const encoding = encoded.length < stripped.buffer.length ? "reencoded" : "stripped_original";
    return {
      width: parsed.width,
      height: parsed.height,
      buffer: encoding === "reencoded" ? encoded : stripped.buffer,
      encoding,
      report: { metadata_stripped: stripped.dropped.length > 0, dropped_chunks: stripped.dropped, encoding },
    };
  }

  function execOptimizeImage(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    if (!fs.statSync(srcPath).isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;
    if (path.extname(srcPath).toLowerCase() !== ".png") return "Error: optimize_image currently supports PNG files only.";

    const destArg = args.output_path || args.path;
    const destPath = safePathImpl(cwd, destArg, scopePredicates);
    const destExists = fs.existsSync(destPath);
    const overwrite = args.overwrite !== false;
    if (destExists && !overwrite && destPath !== srcPath) {
      return `Error: optimize_image output exists and overwrite=false: ${destArg}`;
    }
    const destErr = imageDestinationError("optimize_image", destArg, destPath, cwd, scopePredicates);
    if (destErr) return destErr;
    const lockErr = guardToolWriteLock("optimize_image", destArg, cwd);
    if (lockErr) return lockErr;

    try {
      const original = fs.readFileSync(srcPath);
      const png = metadataFreePng(original);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (destPath !== srcPath || !png.buffer.equals(original)) fs.writeFileSync(destPath, png.buffer);
      return JSON.stringify({
        ok: true,
        input: toDisplayPath(cwd, srcPath),
        output: toDisplayPath(cwd, destPath),
        format: "png",
        original: { width: png.width, height: png.height },
        reason: png.encoding === "reencoded" ? "reencoded_png_without_metadata" : "stripped_png_metadata",
        ...png.report,
      }, null, 2);
    } catch (err) {
      return `Error: optimize_image failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execReencodeImage(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;
    if (stat.size > 50 * 1024 * 1024) {
      return `Error: reencode_image input too large (${(stat.size / 1024 / 1024).toFixed(1)} MB, max 50 MB).`;
    }

    const destArg = args.output_path || args.path;
    const destPath = safePathImpl(cwd, destArg, scopePredicates);
    const outputFormat = normalizeImageOutputFormat(args.output_format, destPath) || "png";
    if (!["png", "jpeg"].includes(outputFormat)) return "Error: reencode_image output_format must be png or jpeg.";
    const extensionError = validateImageOutputExtension("reencode_image", outputFormat, destPath);
    if (extensionError) return extensionError;
    const destExists = fs.existsSync(destPath);
    const overwrite = args.overwrite !== false;
    if (destExists && !overwrite && destPath !== srcPath) {
      return `Error: reencode_image output exists and overwrite=false: ${destArg}`;
    }
    const destErr = imageDestinationError("reencode_image", destArg, destPath, cwd, scopePredicates);
    if (destErr) return destErr;
    const lockErr = guardToolWriteLock("reencode_image", destArg, cwd);
    if (lockErr) return lockErr;

    const inputBuffer = fs.readFileSync(srcPath);
    const inputFormat = detectImageFormat(inputBuffer);
    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (outputFormat === "jpeg") {
        const tempJpegPath = tempSiblingPath(destPath, ".jpg");
        try {
          const converted = convertImageToJpeg(inputBuffer, srcPath, tempJpegPath, { quality: jpegQuality(args) });
          if (!converted.ok) return sanitizeAbsolutePathsInText(converted.error, cwd);
          const dimensions = readValidatedJpegDimensions(tempJpegPath, "reencode_image");
          replaceFileWithTemp(tempJpegPath, destPath);
          return JSON.stringify({
            ok: true,
            input: toDisplayPath(cwd, srcPath),
            output: toDisplayPath(cwd, destPath),
            input_format: inputFormat,
            output_format: "jpeg",
            converter: converted.converter,
            dimensions,
          }, null, 2);
        } finally {
          removeFileBestEffort(tempJpegPath);
        }
      }

      if (inputFormat === "png") {
        const png = metadataFreePng(inputBuffer);
        if (destPath !== srcPath || !png.buffer.equals(inputBuffer)) fs.writeFileSync(destPath, png.buffer);
        return JSON.stringify({
          ok: true,
          input: toDisplayPath(cwd, srcPath),
          output: toDisplayPath(cwd, destPath),
          input_format: inputFormat,
          output_format: "png",
          dimensions: { width: png.width, height: png.height },
          ...png.report,
        }, null, 2);
      }

      const converted = convertImageToPng(inputBuffer, srcPath, destPath);
      if (!converted.ok) return sanitizeAbsolutePathsInText(converted.error, cwd);
      const outputBuffer = fs.readFileSync(destPath);
      if (!outputBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return "Error: reencode_image converter produced a non-PNG output.";
      }
      let dimensions = { width: null, height: null };
      try {
        const parsed = decodePngToRgba(outputBuffer);
        dimensions = { width: parsed.width, height: parsed.height };
      } catch {}
      return JSON.stringify({
        ok: true,
        input: toDisplayPath(cwd, srcPath),
        output: toDisplayPath(cwd, destPath),
        input_format: inputFormat,
        output_format: "png",
        converter: converted.converter,
        dimensions,
      }, null, 2);
    } catch (err) {
      return `Error: reencode_image failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execExtractImageText(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;
    if (stat.size > 25 * 1024 * 1024) {
      return `Error: extract_image_text input too large (${(stat.size / 1024 / 1024).toFixed(1)} MB, max 25 MB).`;
    }

    const language = typeof args.language === "string" && args.language.trim()
      ? args.language.trim()
      : "eng";
    if (!/^[A-Za-z0-9_+-]+$/.test(language)) {
      return "Error: extract_image_text language must match [A-Za-z0-9_+-]+ (e.g. 'eng', 'eng+fra').";
    }

    const cliArgs = [srcPath, "stdout", "-l", language];
    if (args.psm != null) {
      const psm = Number(args.psm);
      if (!Number.isInteger(psm) || psm < 0 || psm > 13) {
        return "Error: extract_image_text psm must be an integer between 0 and 13.";
      }
      cliArgs.push("--psm", String(psm));
    }

    let result;
    try {
      result = spawnSync("tesseract", cliArgs, {
        cwd,
        encoding: "utf-8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 60_000,
        windowsHide: true,
      });
    } catch (err) {
      return `Error: extract_image_text failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }

    if (result.error) {
      const code = result.error.code;
      if (code === "ENOENT") {
        return "Error: tesseract not found on PATH. Install Tesseract OCR (https://tesseract-ocr.github.io/tessdoc/Installation.html) so this tool can read image text.";
      }
      return `Error: extract_image_text failed - ${sanitizeAbsolutePathsInText(result.error.message, cwd)}`;
    }

    if (result.status !== 0) {
      const stderr = String(result.stderr || "").trim();
      return `Error: tesseract exited ${result.status}${stderr ? ` - ${sanitizeAbsolutePathsInText(stderr.slice(0, 500), cwd)}` : ""}`;
    }

    const text = String(result.stdout || "").replace(/\r\n/g, "\n");
    const trimmed = text.replace(/\s+$/g, "");
    if (!trimmed) {
      return JSON.stringify({
        ok: true,
        path: srcPath,
        language,
        text: "",
        notice: "Tesseract returned no text. The image may not contain readable text or may need preprocessing.",
      }, null, 2);
    }
    return JSON.stringify({
      ok: true,
      path: srcPath,
      language,
      text: trimmed,
    }, null, 2);
  }

  function _parseToolJsonResult(text) {
    if (typeof text !== "string" || /^Error:/i.test(text)) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  function _replaceImageExtensionWithPng(inputPath) {
    const raw = String(inputPath || "");
    const ext = path.extname(raw);
    return ext ? `${raw.slice(0, -ext.length)}.png` : `${raw}.png`;
  }

  function _clampByte(value, fallback = 0) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(255, Math.round(n)));
  }

  function _parseRgbColor(value) {
    if (value == null || value === "" || String(value).trim().toLowerCase() === "auto") return null;
    if (Array.isArray(value) && value.length >= 3) {
      return [_clampByte(value[0]), _clampByte(value[1]), _clampByte(value[2])];
    }
    if (typeof value === "object") {
      return [_clampByte(value.r ?? value.red), _clampByte(value.g ?? value.green), _clampByte(value.b ?? value.blue)];
    }
    const text = String(value).trim();
    const hex = text.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const raw = hex[1];
      const full = raw.length === 3 ? raw.split("").map((ch) => ch + ch).join("") : raw;
      return [
        parseInt(full.slice(0, 2), 16),
        parseInt(full.slice(2, 4), 16),
        parseInt(full.slice(4, 6), 16),
      ];
    }
    const nums = text.match(/\d+(?:\.\d+)?/g);
    if (nums && nums.length >= 3) return [_clampByte(nums[0]), _clampByte(nums[1]), _clampByte(nums[2])];
    throw new Error("target_color must be #RGB, #RRGGBB, rgb(r,g,b), an RGB array/object, or omitted for auto corner sampling.");
  }

  function _sampleBackgroundColor(parsed, sample = "corners", sampleSize = 3) {
    const width = parsed.width;
    const height = parsed.height;
    const size = Math.max(1, Math.min(50, Math.floor(Number(sampleSize) || 3)));
    const clampedSize = Math.min(size, width, height);
    const sampleName = String(sample || "corners").trim().toLowerCase();
    const cornerRects = {
      top_left: [[0, 0]],
      top_right: [[width - clampedSize, 0]],
      bottom_left: [[0, height - clampedSize]],
      bottom_right: [[width - clampedSize, height - clampedSize]],
      corners: [
        [0, 0],
        [width - clampedSize, 0],
        [0, height - clampedSize],
        [width - clampedSize, height - clampedSize],
      ],
    };
    const rects = cornerRects[sampleName] || cornerRects.corners;
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (const [startX, startY] of rects) {
      for (let y = startY; y < startY + clampedSize; y++) {
        for (let x = startX; x < startX + clampedSize; x++) {
          if (x < 0 || y < 0 || x >= width || y >= height) continue;
          const idx = (y * width + x) * 4;
          if (parsed.data[idx + 3] === 0) continue;
          r += parsed.data[idx];
          g += parsed.data[idx + 1];
          b += parsed.data[idx + 2];
          count += 1;
        }
      }
    }
    if (count === 0) return [255, 255, 255];
    return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
  }

  function _pixelMatchesColor(data, offset, target, tolerance) {
    return data[offset + 3] > 0
      && Math.abs(data[offset] - target[0]) <= tolerance
      && Math.abs(data[offset + 1] - target[1]) <= tolerance
      && Math.abs(data[offset + 2] - target[2]) <= tolerance;
  }

  function _applyAlphaKey(parsed, { targetColor, tolerance, edgeOnly }) {
    const width = parsed.width;
    const height = parsed.height;
    const data = Buffer.from(parsed.data);
    const tol = Math.max(0, Math.min(255, Math.floor(Number(tolerance) || 0)));
    const edgeConnectedOnly = edgeOnly !== false;
    let transparentPixels = 0;

    if (!edgeConnectedOnly) {
      for (let offset = 0; offset < data.length; offset += 4) {
        if (_pixelMatchesColor(data, offset, targetColor, tol)) {
          if (data[offset + 3] !== 0) transparentPixels += 1;
          data[offset + 3] = 0;
        }
      }
      return { data, transparentPixels };
    }

    const pixelCount = width * height;
    const visited = new Uint8Array(pixelCount);
    const queue = new Int32Array(pixelCount);
    let head = 0;
    let tail = 0;

    const enqueueIfMatch = (idx) => {
      if (idx < 0 || idx >= pixelCount || visited[idx]) return;
      const offset = idx * 4;
      if (!_pixelMatchesColor(data, offset, targetColor, tol)) return;
      visited[idx] = 1;
      queue[tail++] = idx;
      data[offset + 3] = 0;
      transparentPixels += 1;
    };

    for (let x = 0; x < width; x++) {
      enqueueIfMatch(x);
      enqueueIfMatch((height - 1) * width + x);
    }
    for (let y = 1; y < height - 1; y++) {
      enqueueIfMatch(y * width);
      enqueueIfMatch(y * width + width - 1);
    }

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      if (x > 0) enqueueIfMatch(idx - 1);
      if (x < width - 1) enqueueIfMatch(idx + 1);
      if (idx >= width) enqueueIfMatch(idx - width);
      if (idx < pixelCount - width) enqueueIfMatch(idx + width);
    }

    return { data, transparentPixels };
  }

  function execAlphaKeyImage(args, cwd, scopePredicates) {
    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;

    const destArg = args.output_path || args.path;
    const destPath = safePathImpl(cwd, destArg, scopePredicates);
    if (path.extname(destPath).toLowerCase() !== ".png") {
      return "Error: clean_image alpha_key output_path must end in .png.";
    }
    const destExists = fs.existsSync(destPath);
    const overwrite = args.overwrite !== false;
    if (destExists && !overwrite && destPath !== srcPath) {
      return `Error: clean_image alpha_key output exists and overwrite=false: ${destArg}`;
    }
    const destErr = imageDestinationError("clean_image alpha_key", destArg, destPath, cwd, scopePredicates);
    if (destErr) return destErr;
    const lockErr = guardToolWriteLock("clean_image", destArg, cwd);
    if (lockErr) return lockErr;

    try {
      const parsed = decodePngToRgba(fs.readFileSync(srcPath));
      const targetColor = _parseRgbColor(args.target_color ?? args.targetColor)
        || _sampleBackgroundColor(parsed, args.sample || "corners", args.sample_size ?? args.sampleSize ?? 3);
      const tolerance = _clampByte(args.tolerance ?? 24, 24);
      const edgeOnly = args.edge_only ?? args.edgeOnly;
      const keyed = _applyAlphaKey(parsed, { targetColor, tolerance, edgeOnly });
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, encodeRgbaToPng(parsed.width, parsed.height, keyed.data, { forceRgba: true }));
      const metadata = readImageFacts(destPath);
      return JSON.stringify({
        ok: true,
        mode: "alpha_key",
        input: toDisplayPath(cwd, srcPath),
        output: toDisplayPath(cwd, destPath),
        target_color: { r: targetColor[0], g: targetColor[1], b: targetColor[2] },
        tolerance,
        edge_only: edgeOnly !== false,
        transparent_pixels: keyed.transparentPixels,
        metadata,
      }, null, 2);
    } catch (err) {
      return `Error: clean_image alpha_key failed - ${sanitizeAbsolutePathsInText(err.message, cwd)}`;
    }
  }

  function execCleanImage(args, cwd, scopePredicates) {
    const mode = String(args.mode || "clean").trim().toLowerCase();
    if (!["metadata", "optimize", "reencode", "resize", "clean", "alpha_key"].includes(mode)) {
      return "Error: clean_image mode must be metadata, optimize, reencode, resize, clean, or alpha_key.";
    }
    if (mode === "metadata") {
      return execReadImageMetadata(args, cwd, scopePredicates);
    }
    if (mode === "optimize") {
      return execOptimizeImage(args, cwd, scopePredicates);
    }
    if (mode === "reencode") {
      return execReencodeImage(args, cwd, scopePredicates);
    }
    if (mode === "resize") {
      return execResizeImage({
        ...args,
        mode: args.resize_mode || args.resizeMode || "fit",
      }, cwd, scopePredicates);
    }
    if (mode === "alpha_key") {
      return execAlphaKeyImage(args, cwd, scopePredicates);
    }

    const srcPath = safePathImpl(cwd, args.path, scopePredicates);
    if (!fs.existsSync(srcPath)) return `Error: File not found: ${toDisplayPath(cwd, srcPath)}`;
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) return `Error: Path is not a file: ${toDisplayPath(cwd, srcPath)}`;

    const inputBuffer = fs.readFileSync(srcPath);
    const inputFormat = detectImageFormat(inputBuffer);
    const wantsResize = args.width != null || args.height != null;
    if (wantsResize) {
      const width = Number(args.width);
      const height = Number(args.height);
      if (!Number.isInteger(width) || width <= 0) return "Error: clean_image width must be a positive integer when resizing.";
      if (!Number.isInteger(height) || height <= 0) return "Error: clean_image height must be a positive integer when resizing.";
    }

    const destArg = args.output_path || (inputFormat !== "png" ? _replaceImageExtensionWithPng(args.path) : args.path);
    const destPath = safePathImpl(cwd, destArg, scopePredicates);
    const outputFormat = normalizeImageOutputFormat(args.output_format, destPath) || "png";
    const steps = [];
    let currentArg = args.path;

    if (outputFormat === "jpeg") {
      if (wantsResize) {
        if (inputFormat !== "png") {
          return "Error: clean_image resize to JPEG currently requires a PNG input. Re-encode to PNG first, then resize to JPEG.";
        }
        const resized = execResizeImage({
          path: currentArg,
          output_path: destArg,
          output_format: "jpeg",
          width: args.width,
          height: args.height,
          mode: args.resize_mode || args.resizeMode || "fit",
          overwrite: args.overwrite,
          quality: args.quality,
          jpeg_quality: args.jpeg_quality,
          jpegQuality: args.jpegQuality,
        }, cwd, scopePredicates);
        if (/^Error:/i.test(String(resized))) return resized;
        steps.push({ step: "resize", result: _parseToolJsonResult(resized) });
      } else {
        const reencoded = execReencodeImage({
          path: currentArg,
          output_path: destArg,
          output_format: "jpeg",
          overwrite: args.overwrite,
          quality: args.quality,
          jpeg_quality: args.jpeg_quality,
          jpegQuality: args.jpegQuality,
        }, cwd, scopePredicates);
        if (/^Error:/i.test(String(reencoded))) return reencoded;
        steps.push({ step: "reencode", result: _parseToolJsonResult(reencoded) });
      }
      const metadata = _parseToolJsonResult(execReadImageMetadata({ path: destArg }, cwd, scopePredicates));
      return JSON.stringify({
        ok: true,
        mode: "clean",
        input: toDisplayPath(cwd, srcPath),
        output: toDisplayPath(cwd, destPath),
        input_format: inputFormat,
        output_format: outputFormat,
        steps,
        metadata,
      }, null, 2);
    }

    if (inputFormat !== "png" || destArg !== args.path) {
      const reencoded = execReencodeImage({
        path: currentArg,
        output_path: destArg,
        output_format: "png",
        overwrite: args.overwrite,
      }, cwd, scopePredicates);
      if (/^Error:/i.test(String(reencoded))) return reencoded;
      steps.push({ step: "reencode", result: _parseToolJsonResult(reencoded) });
      currentArg = destArg;
    }

    if (wantsResize) {
      const resized = execResizeImage({
        path: currentArg,
        output_path: destArg,
        width: args.width,
        height: args.height,
        mode: args.resize_mode || args.resizeMode || "fit",
      }, cwd, scopePredicates);
      if (/^Error:/i.test(String(resized))) return resized;
      steps.push({ step: "resize", result: _parseToolJsonResult(resized) });
      currentArg = destArg;
    }

    const optimized = execOptimizeImage({
      path: currentArg,
      output_path: destArg,
      overwrite: true,
    }, cwd, scopePredicates);
    if (/^Error:/i.test(String(optimized))) return optimized;
    steps.push({ step: "optimize", result: _parseToolJsonResult(optimized) });

    const metadata = _parseToolJsonResult(execReadImageMetadata({ path: destArg }, cwd, scopePredicates));
    return JSON.stringify({
      ok: true,
      mode: "clean",
      input: toDisplayPath(cwd, srcPath),
      output: toDisplayPath(cwd, safePathImpl(cwd, destArg, scopePredicates)),
      input_format: inputFormat,
      steps,
      metadata,
    }, null, 2);
  }

  return {
    execReadFile: wrapDeterministicExecutor("read_file", execReadFile),
    execWriteFile: wrapDeterministicExecutor("write_file", execWriteFile),
    execEditFile: wrapDeterministicExecutor("edit_file", execEditFile),
    execListFiles: wrapDeterministicExecutor("list_files_archived", execListFiles),
    execListEntries,
    execSearchFiles: wrapDeterministicExecutor("search_files", execSearchFiles),
    execGitHistory: wrapDeterministicExecutor(
      "git_history",
      createGitHistoryExecutor(safePathImpl, { nativeParity: gitNativeParity }),
    ),
    execInspectFile: wrapDeterministicExecutor("inspect_file", createInspectFileExecutor(readPath)),
    execHashFile: wrapDeterministicExecutor("hash_file", execHashFile),
    execTraverseRef: wrapDeterministicExecutor("traverse_ref", execTraverseRef),
    execFetchRef: wrapDeterministicExecutor("fetch_ref", execFetchRef),
    execCreateRef: wrapDeterministicExecutor("create_ref", execCreateHash),
    execValidateArtifactOutput: wrapDeterministicExecutor("validate_artifact_output", execValidateArtifactOutput),
    execPruneArtifactOutput: wrapDeterministicExecutor("prune_artifact_output", execPruneArtifactOutput),
    execResizeImage: wrapDeterministicExecutor("resize_image", execResizeImage),
    execReadImageMetadata: wrapDeterministicExecutor("read_image_metadata", execReadImageMetadata),
    execOptimizeImage: wrapDeterministicExecutor("optimize_image", execOptimizeImage),
    execReencodeImage: wrapDeterministicExecutor("reencode_image", execReencodeImage),
    execCleanImage: wrapDeterministicExecutor("clean_image", execCleanImage),
    execExtractImageText: wrapDeterministicExecutor("extract_image_text", execExtractImageText),
    execRunScopedChecks: wrapDeterministicExecutor("run_scoped_checks", testExecution.execRunScopedChecks),
    execRunUnitTest: wrapDeterministicExecutor("run_unit_test", testExecution.execRunUnitTest),
    execPullBrief: wrapDeterministicExecutor("pull_brief", createPullBriefExecutor(safePathImpl, { skipDirs })),
    execGetBrief: wrapDeterministicExecutor("get_brief", createGetBriefExecutor()),
  };
}
