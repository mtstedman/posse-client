// lib/shared/tools/functions/toolkit/grep-to-ripgrep.js
//
// A recursive `grep` rewritten as the ripgrep search that finds the same
// lines. ripgrep skips ignored files and searches in parallel, so the same
// question costs far less time and returns far fewer irrelevant lines. The
// rewrite is deliberately narrow: it returns null for any flag or pattern it
// cannot translate with confidence, and the caller then runs grep itself.
//
// Kept from grep: hidden files are searched (--hidden) and results come in
// path order (--sort=path). Dropped on purpose: files Git ignores.

// Short flags that mean the same thing to both tools.
const SAME_PLAIN = new Set("ivwxclnoqsHha");
// Short flags whose value is the rest of the cluster or the next word.
const SAME_VALUED = new Set("ABCefm");
// Flags ripgrep needs no word for.
const DROPPED_PLAIN = new Set("rEI");

const LONG_SAME = new Set([
  "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--count",
  "--files-with-matches", "--files-without-match", "--line-number", "--only-matching",
  "--quiet", "--no-messages", "--with-filename", "--no-filename", "--text",
  "--fixed-strings", "--null",
]);
const LONG_SAME_VALUED = new Set([
  "--after-context", "--before-context", "--context", "--regexp", "--file", "--max-count",
]);
const LONG_DROPPED = new Set(["--recursive", "--extended-regexp", "--color=never", "--colour=never"]);

// A basic (no -E) grep pattern in ripgrep's syntax. Basic grep reads
// `( ) { } | + ?` as literals and their escaped forms as operators, the
// reverse of ripgrep; bracket expressions are copied as written.
function basicToExtended(pattern) {
  if (/^\*|\\\(\*/.test(pattern)) return null;
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "[") {
      let close = pattern.indexOf("]", pattern[i + 1] === "^" ? i + 3 : i + 2);
      while (close > 0 && pattern.slice(i, close).lastIndexOf("[:") > pattern.slice(i, close).lastIndexOf(":]")) close = pattern.indexOf("]", close + 1);
      if (close < 0) return null;
      out += pattern.slice(i, close + 1);
      i = close;
    } else if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      out += "(){}|+?".includes(next) ? next : ch + next;
      i += 1;
    } else {
      out += "(){}|+?".includes(ch) ? `\\${ch}` : ch;
    }
  }
  return out;
}

// The pattern as ripgrep must receive it, or null when the two engines would
// read it differently (back-references, word-edge escapes, a stray brace).
function translatedPattern(pattern, mode) {
  if (mode === "fixed") return pattern;
  const extended = mode === "basic" ? basicToExtended(pattern) : pattern;
  if (extended == null || /\\[1-9<>]/.test(extended)) return null;
  if (/(?<!\\)\{(?!\d+(?:,\d*)?\})/.test(extended)) return null;
  try { new RegExp(extended.replace(/\[\[:[a-z]+:\]\]/g, "x")); } catch { return null; }
  return extended;
}

/**
 * @param {string[]} argv a grep command's argument list, program name first
 * @param {string[]} excludeArgs ripgrep arguments placed after every filter
 * @returns {string[] | null} the ripgrep argument list, or null to run grep
 */
export function grepToRipgrep(argv, excludeArgs = []) {
  const program = String(argv[0] || "").split("/").pop();
  if (!["grep", "egrep", "fgrep"].includes(program)) return null;
  const options = [];
  const patterns = [];
  const operands = [];
  let mode = program === "egrep" ? "extended" : program === "fgrep" ? "fixed" : "basic";
  let recursive = false;
  let patternFile = false;
  let operandsOnly = false;
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (operandsOnly || word === "-" || !word.startsWith("-")) { operands.push(word); continue; }
    if (word === "--") { operandsOnly = true; continue; }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals > 0 ? word.slice(0, equals) : word;
      const inline = equals > 0 ? word.slice(equals + 1) : null;
      const value = () => (inline != null ? inline : argv[++index]);
      if (name === "--recursive") { recursive = true; continue; }
      if (LONG_DROPPED.has(word) || name === "--extended-regexp") { if (name === "--extended-regexp") mode = "extended"; continue; }
      if (name === "--fixed-strings") { mode = "fixed"; options.push(word); continue; }
      if (name === "--include" || name === "--exclude" || name === "--exclude-dir") {
        const glob = value();
        if (glob == null || glob.startsWith("!")) return null;
        options.push("-g", name === "--include" ? glob : name === "--exclude" ? `!${glob}` : `!**/${glob}/**`);
        continue;
      }
      if (LONG_SAME_VALUED.has(name)) {
        const given = value();
        if (given == null) return null;
        if (name === "--regexp") patterns.push(given);
        else {
          if (name === "--file") patternFile = true;
          options.push(`${name}=${given}`);
        }
        continue;
      }
      if (inline == null && LONG_SAME.has(word)) { options.push(word); continue; }
      return null;
    }
    for (let at = 1; at < word.length; at += 1) {
      const flag = word[at];
      if (flag === "r") { recursive = true; continue; }
      if (flag === "E") { mode = "extended"; continue; }
      if (flag === "F") { mode = "fixed"; options.push("-F"); continue; }
      if (DROPPED_PLAIN.has(flag)) continue;
      if (flag === "y") { options.push("-i"); continue; }
      if (flag === "L") { options.push("--files-without-match"); continue; }
      if (flag === "Z") { options.push("--null"); continue; }
      if (SAME_PLAIN.has(flag)) { options.push(`-${flag}`); continue; }
      if (SAME_VALUED.has(flag)) {
        const given = at < word.length - 1 ? word.slice(at + 1) : argv[++index];
        if (given == null) return null;
        if (flag === "e") patterns.push(given);
        else {
          if (flag === "f") patternFile = true;
          options.push(`-${flag}`, given);
        }
        break;
      }
      return null;
    }
  }
  if (!recursive) return null;
  if (patterns.length === 0 && !patternFile) {
    if (operands.length === 0) return null;
    patterns.push(operands.shift());
  }
  if (patternFile && mode !== "fixed") return null;
  const translated = patterns.map((pattern) => translatedPattern(pattern, mode));
  if (translated.some((pattern) => pattern == null)) return null;
  return [
    "rg", "--hidden", "--sort=path", ...options, ...excludeArgs,
    ...translated.flatMap((pattern) => ["-e", pattern]),
    "--", ...(operands.length > 0 ? operands : ["."]),
  ];
}
