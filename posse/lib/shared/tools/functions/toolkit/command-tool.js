// lib/shared/tools/functions/toolkit/command-tool.js
//
// The engine behind the `search` and `read` tools. An agent writes what it
// would type in a shell:
//
//   grep -rn "createJob(" lib --include=*.js | head -20
//   rg -o 'from "(.*)"' -r '$1' -g '*.ts' | sort | uniq -c | sort -rn | head
//   sed -n '120,180p' lib/a.js
//   ls -la lib
//
// and no shell ever reads it. MutationPolicy vets the text exactly as it vets
// the read-only shell (paths, globs, flags that follow links or run programs).
// Then each command is split into its argument list here: a search runs
// ripgrep (or grep) directly from that list, a recursive grep is rewritten as
// the equivalent ripgrep search, and every stage after a pipe is done in
// process by text-stages.js. `ls` and `find` never run as programs either:
// either tool answers them from the toolkit's own directory walk, on every
// platform and with every exclusion that walk applies.
// `;`, `&&` and `||` between commands behave as in a shell.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  MutationPolicy,
  protectedRipgrepExcludeArgs,
  shellSubcommandArgv,
  splitShellSubcommandsWithJoins,
  withProtectedSearchExcludes,
} from "../../../scope/classes/MutationPolicy.js";
import { scrubBashSubprocessEnv } from "./bash-executor.js";
import { COMMAND_TOOL_BATCH_LIMIT as MAX_COMMANDS } from "../../../../catalog/native-tools.js";
import { grepToRipgrep } from "./grep-to-ripgrep.js";
import { DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES, isSensitiveEnvFileOrTargetPath, linkedDependencyReadPath } from "./path-policy.js";
import {
  commandsOf, LIST_PROGRAMS, listRequest, programName, READ_PROGRAMS, readRangeRequests, readRequest, readStagePath, SEARCH_PROGRAMS,
} from "../command-tool-calls.js";
import { runTextStage, TEXT_STAGE_NAMES } from "./text-stages.js";

export { commandToolCalls, withCommandToolTargets } from "../command-tool-calls.js";

// Carried out by text-stages.js, so admitted past the shell allowlist, which
// keeps them out because the real programs can write files.
const IN_PROCESS_PROGRAMS = new Set(["sort", "sed"]);
const MAX_OUTPUT_CHARS = 50_000;
const SEARCH_BUFFER_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;

// What to use for a command this tool does not run.
const ELSEWHERE = {
  du: "use ls -l",
  git: "use git_history",
  diff: "read both files and compare them",
};

export const COMMAND_TOOL_SUMMARY = "grep or rg to search and cat, head, tail or sed -n 'A,Bp' to read, "
  + "each optionally piped into head, tail, wc, sort, uniq, cut, tr or grep";
// Which kind of command a program starts: a search, a read or a listing.
function kindOf(name) {
  if (SEARCH_PROGRAMS.has(name)) return "search";
  if (READ_PROGRAMS.has(name)) return "read";
  if (LIST_PROGRAMS.has(name)) return "list";
  return null;
}

// Why this call does not carry out a kind of command its tool was not issued
// for, and where that kind goes when the caller knows.
function kindRefusal(leader, kind, kinds) {
  if (kinds.elsewhere?.[kind]) return `Error: ${leader} is not run by this tool; ${kinds.elsewhere[kind]}.`;
  if (kind === "read") return `Error: ${leader} reads a file, and reading files this way is not issued to this role. ${kinds.readElsewhere || "Search with grep or rg instead."}`;
  if (kind === "search") return `Error: ${leader} searches, and searching this way is not issued to this role. Read a file with cat, head, tail or sed -n 'A,Bp'.`;
  return `Error: ${leader} lists files, and listing them this way is not issued to this role.`;
}

// The policy speaks of the shell it was written for.
function policyErrorText(error) {
  return String(error || "Error: command refused.")
    .replace(/ in sandboxed bash/g, " here")
    .replace(/sandboxed bash/g, "this tool")
    .replace(/Read-only bash path blocked/g, "Path blocked")
    .replace(/ Use the issued scoped file tools\./g, "")
    .replace(/read-only bash/g, "this tool")
    .replace(/bash is restricted to read-only inspection utilities/g, `this tool runs ${COMMAND_TOOL_SUMMARY}`)
    .replace(/the shell is limited to read-only inspection utilities/g, "this tool only reads");
}

function unsupportedProgramError(name, kinds = {}) {
  const elsewhere = ELSEWHERE[name] ? ` For ${name}, ${ELSEWHERE[name]}.` : "";
  const summary = kinds.read === false && kinds.search === false
    ? "ls to list a directory, optionally piped into head, tail, wc, sort, uniq, cut, tr or grep"
    : `${COMMAND_TOOL_SUMMARY}${kinds.list === false ? "" : "; ls lists a directory"}`;
  return `Error: ${name || "that command"} is not available here. This tool runs ${summary}.${elsewhere}`;
}

// `ls` or `find` answered by the toolkit's directory walk.
function runListing(argv, input, context) {
  const name = programName(argv[0]);
  if (input != null) return { stdout: "", stderr: `${name} does not read piped input; start the command with it`, status: 2 };
  const request = listRequest(argv);
  if (!request || request.error) return { stdout: "", stderr: request?.error || `${name} is not available here`, status: 2 };
  const listed = context.listEntries(request);
  return { stdout: String(listed?.stdout || ""), stderr: String(listed?.stderr || ""), status: listed?.status ?? 0, note: listed?.note || "" };
}

// The commands of one authorized line as pipelines, each with the operator
// that joins it to the one before (";", "&&" or "||").
function pipelinesOf(command) {
  const pipelines = [];
  for (const { seg, join } of splitShellSubcommandsWithJoins(command)) {
    if (!seg.trim()) continue;
    if (join === "|" && pipelines.length > 0) pipelines.at(-1).stages.push(seg);
    else pipelines.push({ join: join === "|" ? ";" : (join || ";"), stages: [seg] });
  }
  return pipelines;
}

function searchArgv(segment, cwd, startsPipeline) {
  const written = shellSubcommandArgv(segment, cwd);
  if (programName(written[0]) !== "rg" && startsPipeline) {
    const translated = grepToRipgrep([programName(written[0]), ...written.slice(1)], protectedRipgrepExcludeArgs());
    if (translated) return translated;
  }
  return shellSubcommandArgv(withProtectedSearchExcludes(segment), cwd);
}

function runSearch(argv, input, { cwd, env, timeout, spawnSyncImpl }) {
  const result = spawnSyncImpl(argv[0], argv.slice(1), {
    cwd,
    env,
    timeout,
    encoding: "utf8",
    maxBuffer: SEARCH_BUFFER_BYTES,
    windowsHide: true,
    input: input ?? undefined,
    // Without piped text the search reads the working directory, never an
    // inherited stdin.
    stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const stdout = String(result.stdout || "");
  if (result.error?.code === "ENOENT") return { stdout: "", stderr: `${argv[0]} is not installed on this machine${argv[0] === "rg" ? "" : "; use rg"}`, status: 127 };
  if (result.error?.code === "ETIMEDOUT") return { stdout, stderr: `${argv[0]} timed out after ${timeout / 1000}s; narrow the path or the pattern`, status: 124 };
  if (result.error?.code === "ENOBUFS") return { stdout, stderr: "", status: 0, truncated: true };
  if (result.error) return { stdout, stderr: String(result.error.message || result.error), status: 2 };
  return { stdout, stderr: String(result.stderr || "").trim(), status: result.status ?? 1 };
}

// A file a stage names. The policy vetted the path when it authorized the
// command; this reads it as text.
function vettedTextReader(cwd, lists) {
  return (name) => {
    const absolute = path.resolve(cwd, name);
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) throw new Error(lists ? `is a directory; list it with \`ls ${name}\`` : "is a directory");
    if (stat.size > DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES) throw new Error("is larger than 5 MB; read a line range of it instead");
    return fs.readFileSync(absolute, "utf8");
  };
}

function lineCount(text) {
  const lines = String(text).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

function runPipeline(pipeline, context) {
  let input = null;
  let last = { stdout: "", stderr: "", status: 0 };
  const errors = [];
  let truncated = false;
  let note = "";
  for (const [index, segment] of pipeline.stages.entries()) {
    const written = shellSubcommandArgv(segment, context.cwd);
    const name = programName(written[0]);
    if (LIST_PROGRAMS.has(name)) {
      last = runListing([name, ...written.slice(1)], input, context);
      if (last.note) note = last.note;
    } else if (SEARCH_PROGRAMS.has(name)) {
      last = runSearch(searchArgv(segment, context.cwd, index === 0), input, context);
      if (last.truncated) truncated = true;
    } else {
      last = runTextStage([name, ...written.slice(1)], input, context.readText);
    }
    if (last.stderr) errors.push(last.stderr);
    input = last.stdout;
  }
  return { stdout: last.stdout, stderr: errors.join("\n"), status: last.status, truncated, note };
}

async function runOne(command, cwd, scopePredicates, options) {
  const text = String(command ?? "").trim();
  if (!text) return "Error: command is empty.";
  const policy = scopePredicates?.policy instanceof MutationPolicy ? scopePredicates.policy : new MutationPolicy({ cwd });
  const auth = policy.authorizeBash(text, {
    inProcess: IN_PROCESS_PROGRAMS,
    // Only a single literal operand handled by the scoped reader or lister.
    // No subprocess, shell, glob or pipeline inherits this permission.
    allowLinkedRead(argv, value, real) {
      const listing = programName(argv[0]) === "ls" && typeof options.listEntries === "function";
      if (listing) {
        if (!listRequest(argv).paths?.includes(value)) return false;
      } else if (typeof options.readFile !== "function" || readRequest(argv)?.path !== value) return false;
      const linked = linkedDependencyReadPath(cwd, value);
      if (!linked || isSensitiveEnvFileOrTargetPath(linked)) return false;
      try { return fs.realpathSync.native(linked) === real; } catch { return false; }
    },
  });
  if (!auth.ok) return policyErrorText(auth.error);
  const pipelines = pipelinesOf(auth.command ?? text);
  if (pipelines.length === 0) return "Error: command is empty.";
  for (const pipeline of pipelines) {
    for (const segment of pipeline.stages) {
      const name = programName(shellSubcommandArgv(segment, cwd)[0]);
      if (!kindOf(name) && !TEXT_STAGE_NAMES.includes(name)) return unsupportedProgramError(name, options.kinds);
    }
    // A tool carries out every kind of command (search, read, listing) its
    // role was not denied.
    const leader = programName(shellSubcommandArgv(pipeline.stages[0], cwd)[0]);
    const kind = kindOf(leader);
    if (kind === "list" && typeof options.listEntries !== "function") return unsupportedProgramError(leader, { ...options.kinds, list: false });
    if (kind != null && options.kinds[kind] === false) return kindRefusal(leader, kind, options.kinds);
  }
  const lists = options.kinds.list !== false && typeof options.listEntries === "function";
  const context = {
    cwd,
    env: scrubBashSubprocessEnv(options.env),
    timeout: options.timeout,
    spawnSyncImpl: options.spawnSyncImpl,
    readText: vettedTextReader(cwd, lists),
    listEntries: (request) => options.listEntries(request, cwd, scopePredicates),
  };
  const outputs = [];
  const errors = [];
  const listingNotes = [];
  let status = 0;
  let truncated = false;
  // Output the file reader returned is bounded by the reader, with its own
  // "N more lines" trailer; the size cut below is for everything else.
  let readerOutputs = 0;
  for (const [index, pipeline] of pipelines.entries()) {
    if (index > 0 && ((pipeline.join === "&&" && status !== 0) || (pipeline.join === "||" && status === 0))) continue;
    const first = shellSubcommandArgv(pipeline.stages[0], cwd);
    const wholeRead = pipeline.stages.length === 1 && READ_PROGRAMS.has(programName(first[0])) && typeof options.readFile === "function";
    // Several ranges of one file are that many reads of it, each handed to
    // the file reader like a single range, so each keeps its line references.
    const requests = wholeRead ? (readRangeRequests(first) ?? [readRequest(first)].filter(Boolean)) : [];
    const reads = [];
    for (const request of requests) {
      let read;
      let directory = false;
      try { directory = lists && fs.statSync(path.resolve(cwd, request.path)).isDirectory(); } catch { directory = false; }
      if (directory) {
        status = 1;
        const message = `Error: ${request.path} is a directory; list it with \`ls ${request.path}\`.\n`;
        outputs.push(message);
        reads.push({ request: null, text: message });
        readerOutputs += 1;
        break;
      }
      try {
        if (request.tail != null) {
          // The file reader counts from the top: the last N lines start at total - N + 1.
          const total = lineCount(context.readText(request.path));
          // Under a per-read line limit the last lines are the ones to keep.
          const cap = typeof options.lineCap === "function" ? Number(options.lineCap(request.path)) : 0;
          const count = cap > 0 ? Math.min(request.tail, cap) : request.tail;
          request.offset = Math.max(1, total - count + 1);
          request.limit = count;
          delete request.tail;
        }
        read = String(await options.readFile(request, cwd, scopePredicates) ?? "");
      } catch (error) {
        read = `Error: ${request.path}: ${String(error?.message || error)}`;
      }
      status = /^Error:/.test(read) ? 1 : 0;
      if (options.renderReads && pipelines.length === 1) {
        reads.push({ request: status === 0 ? request : null, text: read });
      }
      outputs.push(read.endsWith("\n") ? read : `${read}\n`);
      readerOutputs += 1;
      if (status !== 0) break;
    }
    if (options.renderReads && pipelines.length === 1 && reads.length) return reads;
    if (requests.length > 0) continue;
    const result = runPipeline(pipeline, context);
    status = result.status;
    truncated ||= result.truncated;
    // Said after the output, so a stage that counts lines never counts it.
    if (result.note) listingNotes.push(result.note);
    let stdout = result.stdout;
    const leader = programName(first[0]);
    const cap = stdout && READ_PROGRAMS.has(leader) && typeof options.lineCap === "function"
      ? Number(options.lineCap(readStagePath(first)))
      : 0;
    if (cap > 0 && lineCount(stdout) > cap) {
      stdout = `${stdout.split("\n").slice(0, cap).join("\n")}\n... (cut at ${cap} lines, the most one read returns here; read a narrower line range)\n`;
    }
    if (stdout && typeof options.redactOutput === "function") stdout = String(await options.redactOutput(stdout));
    if (stdout) outputs.push(stdout);
    if (result.stderr) errors.push(result.stderr);
  }
  const body = [outputs.join("").trimEnd(), errors.join("\n"), [...new Set(listingNotes)].join("\n")].filter(Boolean).join("\n");
  const notes = truncated ? "\n... (a search produced more than 32 MB; its output was cut before the pipe)" : "";
  // A search that finds nothing exits 1 without an error; that is an answer.
  const failed = status !== 0 && !(status === 1 && errors.length === 0);
  const shown = body.length > MAX_OUTPUT_CHARS && readerOutputs < outputs.length ? `${body.slice(0, MAX_OUTPUT_CHARS)}\n... (output truncated at 50 KB; pipe into head, or narrow the search)` : body;
  if (failed) return `Exit code: ${status}\n${shown}${notes}`.trim();
  return `${shown || "(no output)"}${notes}`;
}

/**
 * @param {object} [options]
 * @param {(request: object, cwd: string, scopePredicates: object | null) => string | Promise<string>} [options.readFile]
 *   the file reader a whole-pipeline read is handed to
 * @param {{search?: boolean, read?: boolean, list?: boolean, readElsewhere?: string,
 *   elsewhere?: {search?: string, read?: string, list?: string}}} [options.kinds]
 *   which kinds of command this tool carries out: every kind (search, read,
 *   and a listing with ls or find) that is not false. `elsewhere` says where
 *   a kind this tool does not carry out goes.
 * @param {(request: object, cwd: string, scopePredicates: object | null) => {stdout: string, stderr: string, status: number, note?: string}} [options.listEntries]
 *   the directory walk that answers ls and find (the toolkit's execListEntries)
 * @param {(text: string) => string | Promise<string>} [options.redactOutput]
 *   applied to everything a search or a piped read returns
 * @param {(path: string | null) => number} [options.lineCap]
 *   the most lines a piped read of that file may return; 0 for no limit
 */
export function createCommandTool({
  renderReads = null, env = process.env, spawnSyncImpl = spawnSync, readFile = null, kinds = {}, redactOutput = null, lineCap = null, listEntries = null,
} = {}) {
  return async function runCommandTool(args = {}, cwd, scopePredicates = null) {
    const requested = commandsOf(args);
    if (requested.length === 0) return "Error: give command (one command line) or commands (a list of them).";
    if (requested.some((command) => typeof command !== "string")) return "Error: every command must be a string.";
    // A list over the cap runs its first MAX_COMMANDS; the rest are named so
    // the model can send them in its next call.
    const commands = requested.slice(0, MAX_COMMANDS);
    const unrun = requested.slice(MAX_COMMANDS);
    const options = {
      env,
      spawnSyncImpl,
      renderReads,
      readFile,
      kinds,
      redactOutput,
      lineCap,
      listEntries,
      timeout: Math.min(Number(args.timeout) > 0 ? Number(args.timeout) : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    };
    const results = [];
    for (const command of commands) results.push(await runOne(command, cwd, scopePredicates, options));
    const suffix = unrun.length === 0 ? "" : `\n\nNot run: a call runs at most ${MAX_COMMANDS} commands. Send these ${unrun.length} in another call:\n${unrun.map((command) => `$ ${command.trim()}`).join("\n")}`;
    const parts = results.flatMap((result, index) => {
      const header = requested.length === 1 ? "" : `$ ${commands[index].trim()}\n`;
      if (typeof result === "string") return [{ header, text: result, request: null }];
      return result.map((part, i) => ({ header: i ? "" : header, ...part }));
    });
    if (renderReads) return renderReads(parts, suffix);
    return parts.map(({ header, text }) => header + text).join("\n\n") + suffix;
  };
}
