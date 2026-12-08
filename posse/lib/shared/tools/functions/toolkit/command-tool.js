// lib/shared/tools/functions/toolkit/command-tool.js
//
// The engine behind the `search` and `read` tools. An agent writes what it
// would type in a shell:
//
//   grep -rn "createJob(" lib --include=*.js | head -20
//   rg -o 'from "(.*)"' -r '$1' -g '*.ts' | sort | uniq -c | sort -rn | head
//   sed -n '120,180p' lib/a.js
//
// and no shell ever reads it. MutationPolicy vets the text exactly as it vets
// the read-only shell (paths, globs, flags that follow links or run programs).
// Then each command is split into its argument list here: a search runs
// ripgrep (or grep) directly from that list, a recursive grep is rewritten as
// the equivalent ripgrep search, and every stage after a pipe is done in
// process by text-stages.js. `;`, `&&` and `||` between commands behave as in
// a shell.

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
import { grepToRipgrep } from "./grep-to-ripgrep.js";
import { DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES } from "./path-policy.js";
import { commandsOf, programName, READ_PROGRAMS, readRequest, readStagePath, SEARCH_PROGRAMS } from "../command-tool-calls.js";
import { runTextStage, TEXT_STAGE_NAMES } from "./text-stages.js";

export { commandToolCalls, withCommandToolTargets } from "../command-tool-calls.js";

// Carried out by text-stages.js, so admitted past the shell allowlist, which
// keeps them out because the real programs can write files.
const IN_PROCESS_PROGRAMS = new Set(["sort", "sed"]);
const MAX_COMMANDS = 10;
const MAX_OUTPUT_CHARS = 50_000;
const SEARCH_BUFFER_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;

// What to use for a command this tool does not run.
const ELSEWHERE = {
  ls: "use list_files",
  find: "use list_files, or `rg --files -g 'PATTERN'` to find files by name",
  du: "use list_files",
  git: "use git_history",
  diff: "read both files and compare them",
};

export const COMMAND_TOOL_SUMMARY = "grep or rg to search and cat, head, tail or sed -n 'A,Bp' to read, "
  + "each optionally piped into head, tail, wc, sort, uniq, cut, tr or grep";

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

function unsupportedProgramError(name) {
  const elsewhere = ELSEWHERE[name] ? ` For ${name}, ${ELSEWHERE[name]}.` : "";
  return `Error: ${name || "that command"} is not available here. This tool runs ${COMMAND_TOOL_SUMMARY}.${elsewhere}`;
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
function vettedTextReader(cwd) {
  return (name) => {
    const absolute = path.resolve(cwd, name);
    const stat = fs.statSync(absolute);
    if (stat.isDirectory()) throw new Error("is a directory");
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
  for (const [index, segment] of pipeline.stages.entries()) {
    const written = shellSubcommandArgv(segment, context.cwd);
    const name = programName(written[0]);
    if (SEARCH_PROGRAMS.has(name)) {
      last = runSearch(searchArgv(segment, context.cwd, index === 0), input, context);
      if (last.truncated) truncated = true;
    } else {
      last = runTextStage([name, ...written.slice(1)], input, context.readText);
    }
    if (last.stderr) errors.push(last.stderr);
    input = last.stdout;
  }
  return { stdout: last.stdout, stderr: errors.join("\n"), status: last.status, truncated };
}

async function runOne(command, cwd, scopePredicates, options) {
  const text = String(command ?? "").trim();
  if (!text) return "Error: command is empty.";
  const policy = scopePredicates?.policy instanceof MutationPolicy ? scopePredicates.policy : new MutationPolicy({ cwd });
  const auth = policy.authorizeBash(text, { inProcess: IN_PROCESS_PROGRAMS });
  if (!auth.ok) return policyErrorText(auth.error);
  const pipelines = pipelinesOf(auth.command ?? text);
  if (pipelines.length === 0) return "Error: command is empty.";
  for (const pipeline of pipelines) {
    for (const segment of pipeline.stages) {
      const name = programName(shellSubcommandArgv(segment, cwd)[0]);
      if (!SEARCH_PROGRAMS.has(name) && !TEXT_STAGE_NAMES.includes(name)) return unsupportedProgramError(name);
    }
    // A role issued only one of the two tools gets only that kind of command.
    const leader = programName(shellSubcommandArgv(pipeline.stages[0], cwd)[0]);
    if (READ_PROGRAMS.has(leader) && options.kinds.read === false) {
      return `Error: ${leader} reads a file, and reading files this way is not issued to this role. ${options.kinds.readElsewhere || "Search with grep or rg instead."}`;
    }
    if (SEARCH_PROGRAMS.has(leader) && options.kinds.search === false) {
      return `Error: ${leader} searches, and searching this way is not issued to this role. Read a file with cat, head, tail or sed -n 'A,Bp'.`;
    }
  }
  const context = {
    cwd,
    env: scrubBashSubprocessEnv(options.env),
    timeout: options.timeout,
    spawnSyncImpl: options.spawnSyncImpl,
    readText: vettedTextReader(cwd),
  };
  const outputs = [];
  const errors = [];
  let status = 0;
  let truncated = false;
  // Output the file reader returned is bounded by the reader, with its own
  // "N more lines" trailer; the size cut below is for everything else.
  let readerOutputs = 0;
  for (const [index, pipeline] of pipelines.entries()) {
    if (index > 0 && ((pipeline.join === "&&" && status !== 0) || (pipeline.join === "||" && status === 0))) continue;
    const first = shellSubcommandArgv(pipeline.stages[0], cwd);
    const request = pipeline.stages.length === 1 && READ_PROGRAMS.has(programName(first[0])) && typeof options.readFile === "function"
      ? readRequest(first)
      : null;
    if (request) {
      let read;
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
      outputs.push(read.endsWith("\n") ? read : `${read}\n`);
      readerOutputs += 1;
      continue;
    }
    const result = runPipeline(pipeline, context);
    status = result.status;
    truncated ||= result.truncated;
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
  const body = [outputs.join("").trimEnd(), errors.join("\n")].filter(Boolean).join("\n");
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
 * @param {{search?: boolean, read?: boolean, readElsewhere?: string}} [options.kinds]
 *   which kinds of command this tool carries out; both unless one is false
 * @param {(text: string) => string | Promise<string>} [options.redactOutput]
 *   applied to everything a search or a piped read returns
 * @param {(path: string | null) => number} [options.lineCap]
 *   the most lines a piped read of that file may return; 0 for no limit
 */
export function createCommandTool({
  env = process.env, spawnSyncImpl = spawnSync, readFile = null, kinds = {}, redactOutput = null, lineCap = null,
} = {}) {
  return async function runCommandTool(args = {}, cwd, scopePredicates = null) {
    const commands = commandsOf(args);
    if (commands.length === 0) return "Error: give command (one command line) or commands (a list of them).";
    if (commands.length > MAX_COMMANDS) return `Error: at most ${MAX_COMMANDS} commands per call.`;
    if (commands.some((command) => typeof command !== "string")) return "Error: every command must be a string.";
    const options = {
      env,
      spawnSyncImpl,
      readFile,
      kinds,
      redactOutput,
      lineCap,
      timeout: Math.min(Number(args.timeout) > 0 ? Number(args.timeout) : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    };
    const results = [];
    for (const command of commands) results.push(await runOne(command, cwd, scopePredicates, options));
    if (commands.length === 1) return results[0];
    return commands.map((command, index) => `$ ${command.trim()}\n${results[index]}`).join("\n\n");
  };
}
