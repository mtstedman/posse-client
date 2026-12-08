// lib/shared/tools/functions/command-tool-calls.js
//
// What a `search` or `read` call asks for, read from its words alone: nothing
// here runs or vets a command (toolkit/command-tool.js does both). Records,
// limits and evidence that are kept per file or per pattern use this to see
// the file a `sed -n '10,60p' lib/a.js` reads, as they saw a path argument.

import { sedLineRange } from "./toolkit/text-stages.js";

export const SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep"]);
export const READ_PROGRAMS = new Set(["cat", "head", "tail", "sed"]);

export function programName(word) {
  return String(word || "").replace(/\\/g, "/").split("/").pop().toLowerCase().replace(/\.exe$/, "");
}

export function commandsOf(args = {}) {
  return Array.isArray(args?.commands) && args.commands.length > 0
    ? args.commands
    : (typeof args?.command === "string" ? [args.command] : []);
}

// One command line as pipelines of word lists: quotes and backslashes are
// honoured, `|` separates the stages of a pipeline, and `;`, `&&`, `||` and a
// newline separate pipelines.
function pipelinesOfWords(command) {
  const pipelines = [[[]]];
  let word = null;
  let quote = "";
  const text = String(command || "");
  const endWord = () => { if (word != null) { pipelines.at(-1).at(-1).push(word); word = null; } };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && quote === '"' && index + 1 < text.length && '"\\$`'.includes(text[index + 1])) word += text[++index];
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; word ??= ""; continue; }
    if (char === "\\" && index + 1 < text.length) { word = (word ?? "") + text[++index]; continue; }
    if (/\s/.test(char) && char !== "\n") { endWord(); continue; }
    const two = text.slice(index, index + 2);
    if (two === "&&" || two === "||") { endWord(); pipelines.push([[]]); index += 1; continue; }
    if (char === ";" || char === "\n") { endWord(); pipelines.push([[]]); continue; }
    if (char === "|") { endWord(); pipelines.at(-1).push([]); continue; }
    word = (word ?? "") + char;
  }
  endWord();
  return pipelines
    .map((stages) => stages.filter((stage) => stage.length > 0))
    .filter((stages) => stages.length > 0);
}

// A whole-pipeline read (`cat FILE`, `head -40 FILE`, `tail -20 FILE`,
// `sed -n '10,60p' FILE`) as the request the file reader takes, so a read
// through this tool is the same read, with the same line references, as any
// other. Null when the command is not exactly one of those forms.
export function readRequest(argv) {
  const name = programName(argv[0]);
  const words = argv.slice(1);
  if (name === "cat" && words.length === 1 && !words[0].startsWith("-")) return { path: words[0] };
  if (name === "sed") {
    const range = sedLineRange(argv);
    if (!range || range.files.length !== 1) return null;
    return { path: range.files[0], offset: range.from, ...(range.to === Infinity ? {} : { limit: range.to - range.from + 1 }) };
  }
  if (name === "head" || name === "tail") {
    let count = 10;
    const files = [];
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index];
      const value = word === "-n" ? words[++index] : /^-n\d+$/.test(word) ? word.slice(2) : /^-\d+$/.test(word) ? word.slice(1) : null;
      if (value != null) { if (!/^\d+$/.test(String(value))) return null; count = Number(value); } else if (word.startsWith("-")) return null; else files.push(word);
    }
    if (files.length !== 1 || count < 1) return null;
    return name === "head" ? { path: files[0], offset: 1, limit: count } : { path: files[0], tail: count };
  }
  return null;
}

// The file a read stage names, when it names exactly one.
export function readStagePath(argv) {
  const name = programName(argv[0]);
  if (name === "sed") {
    const range = sedLineRange(argv);
    return range && range.files.length === 1 ? range.files[0] : null;
  }
  const files = [];
  const words = argv.slice(1);
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] === "-n" || words[index] === "-c") index += 1;
    else if (!words[index].startsWith("-")) files.push(words[index]);
  }
  return files.length === 1 ? files[0] : null;
}

const SEARCH_VALUE_FLAGS = new Set(["-e", "-f", "-g", "-t", "-T", "-A", "-B", "-C", "-m", "-r", "-M", "-d", "-j",
  "--regexp", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--replace", "--max-depth", "--context",
  "--after-context", "--before-context", "--max-columns", "--sort", "--sortr", "--include", "--exclude", "--exclude-dir"]);

// What a search command looks for and where, as far as its words say.
function searchTarget(argv) {
  const grep = programName(argv[0]) !== "rg";
  const patterns = [];
  const operands = [];
  const words = argv.slice(1);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--") { operands.push(...words.slice(index + 1)); break; }
    if (word === "-e" || word === "--regexp") { patterns.push(words[++index] ?? ""); continue; }
    if (word.startsWith("--regexp=")) { patterns.push(word.slice(9)); continue; }
    // grep -r takes no value; rg -r takes the replacement.
    if (SEARCH_VALUE_FLAGS.has(word) && !(grep && (word === "-r" || word === "-d" || word === "-T"))) { index += 1; continue; }
    if (word.startsWith("-") && word.length > 1) continue;
    operands.push(word);
  }
  if (patterns.length === 0 && operands.length > 0) patterns.push(operands.shift());
  return { pattern: patterns[0] ?? "", paths: operands, ...(operands.length > 0 ? { path: operands[0] } : {}) };
}

/**
 * What a `search` or `read` call asks for, one entry per pipeline. A read
 * names its file and, when the whole pipeline is one read, the same line range
 * the file reader takes. A search names its pattern and the paths it searches.
 *
 * @returns {Array<{kind: "read"|"search"|"other", command: string, whole?: boolean, path?: string|null,
 *   offset?: number, limit?: number, tail?: number, pattern?: string, paths?: string[]}>}
 */
export function commandToolCalls(args = {}) {
  const calls = [];
  for (const command of commandsOf(args)) {
    if (typeof command !== "string" || !command.trim()) continue;
    for (const stages of pipelinesOfWords(command)) {
      const first = stages[0];
      const name = programName(first[0]);
      if (READ_PROGRAMS.has(name)) {
        const request = stages.length === 1 ? readRequest(first) : null;
        calls.push({ kind: "read", command, whole: Boolean(request), ...(request || { path: readStagePath(first) }) });
      } else if (SEARCH_PROGRAMS.has(name)) {
        calls.push({ kind: "search", command, ...searchTarget(first) });
      } else {
        calls.push({ kind: "other", command });
      }
    }
  }
  return calls;
}

/**
 * The arguments of a `search` or `read` call with the file or pattern its one
 * command names added, under the names the structured tools used (path,
 * offset, limit, pattern). Anything else is returned unchanged.
 */
export function withCommandToolTargets(toolName, args) {
  const name = String(toolName || "").replace(/^tools[.:]/, "");
  if ((name !== "read" && name !== "search") || !args || typeof args !== "object" || Array.isArray(args)) return args;
  if (args.path != null || args.file_path != null || args.pattern != null) return args;
  const calls = commandToolCalls(args);
  if (calls.length !== 1) return args;
  const [call] = calls;
  if (call.kind === "read" && call.path) {
    return {
      ...args,
      path: call.path,
      ...(call.whole && call.offset != null ? { offset: call.offset } : {}),
      ...(call.whole && call.limit != null ? { limit: call.limit } : {}),
    };
  }
  if (call.kind === "search") return { ...args, pattern: call.pattern, ...(call.path ? { path: call.path } : {}) };
  return args;
}

// The first command line of a call, for a one-line label.
export function commandToolText(args = {}) {
  return String(commandsOf(args)[0] ?? "").split(/\r?\n/)[0].slice(0, 80);
}
