// lib/shared/tools/functions/toolkit/text-stages.js
//
// The text utilities a command may pipe a search or a read into, done here
// instead of by a shell: head, tail, wc, sort, uniq, cut, tr, cat, echo and
// `sed -n 'A,Bp'`. Each takes its argument list and the text piped to it
// (null when it starts a pipeline) and returns { stdout, stderr, status },
// the way the program would. `readText(path)` supplies a file the stage names;
// the caller has already vetted the path. An option a stage does not know is
// an error that names the ones it does, so the next attempt can succeed.

import { COMMAND_TOOL_BATCH_LIMIT } from "../../../../catalog/native-tools.js";

const ok = (stdout) => ({ stdout, stderr: "", status: 0 });
const fail = (program, message, status = 2) => ({ stdout: "", stderr: `${program}: ${message}`, status });

// Lines of `text` without their newlines; a final newline ends the last line
// and does not start another.
function linesOf(text) {
  if (!text) return [];
  const lines = String(text).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const joined = (lines) => (lines.length > 0 ? `${lines.join("\n")}\n` : "");

// The texts a stage works on: each named file, or the piped text.
function sources(program, files, input, readText) {
  if (files.length === 0) return input == null ? { error: fail(program, "nothing to read: name a file or pipe text in") } : { texts: [{ name: null, text: input }] };
  const texts = [];
  for (const name of files) {
    try { texts.push({ name, text: readText(name) }); } catch (error) {
      return { error: fail(program, `${name}: ${error?.message || "cannot be read"}`, 1) };
    }
  }
  return { texts };
}

// `-n 5`, `-n5`, `-5`, `-n -5` and `-n +5` as { count, mode }.
function lineCountOption(program, argv) {
  let count = 10;
  let mode = "first";
  const files = [];
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    let value = null;
    if (word === "-n" || word === "--lines") value = argv[++index];
    else if (/^--lines=/.test(word)) value = word.slice(8);
    else if (/^-n.+/.test(word)) value = word.slice(2);
    else if (/^-\d+$/.test(word)) value = word.slice(1);
    else if (word === "-q" || word === "--quiet") continue;
    else if (word.startsWith("-") && word !== "-") return { error: fail(program, `unsupported option ${word}; supported: -n N, -N`) };
    else { files.push(word); continue; }
    const match = /^([+-]?)(\d+)$/.exec(String(value ?? ""));
    if (!match) return { error: fail(program, `invalid number of lines: ${value}`) };
    count = Number(match[2]);
    mode = match[1] === "-" ? "allButLast" : match[1] === "+" ? "from" : "first";
  }
  return { count, mode, files };
}

function headOrTail(program, argv, input, readText) {
  const option = lineCountOption(program, argv);
  if (option.error) return option.error;
  const read = sources(program, option.files, input, readText);
  if (read.error) return read.error;
  const parts = read.texts.map(({ name, text }) => {
    const lines = linesOf(text);
    let kept;
    if (program === "head") kept = option.mode === "allButLast" ? lines.slice(0, Math.max(0, lines.length - option.count)) : lines.slice(0, option.count);
    else kept = option.mode === "from" ? lines.slice(Math.max(0, option.count - 1)) : (option.count === 0 ? [] : lines.slice(-option.count));
    return (read.texts.length > 1 ? `==> ${name} <==\n` : "") + joined(kept);
  });
  return ok(parts.join(read.texts.length > 1 ? "\n" : ""));
}

function cat(argv, input, readText) {
  let numbered = false;
  const files = [];
  for (const word of argv.slice(1)) {
    if (word === "-n" || word === "--number") numbered = true;
    else if (word.startsWith("-") && word !== "-") return fail("cat", `unsupported option ${word}; supported: -n`);
    else files.push(word);
  }
  const read = sources("cat", files, input, readText);
  if (read.error) return read.error;
  const text = read.texts.map((source) => source.text).join("");
  return ok(numbered ? joined(linesOf(text).map((line, index) => `${String(index + 1).padStart(6)}\t${line}`)) : text);
}

function wc(argv, input, readText) {
  const wanted = [];
  const files = [];
  for (const word of argv.slice(1)) {
    if (word === "--lines") wanted.push("l");
    else if (word === "--words") wanted.push("w");
    else if (word === "--bytes") wanted.push("c");
    else if (word === "--chars") wanted.push("m");
    else if (/^-[lwcm]+$/.test(word)) wanted.push(...word.slice(1));
    else if (word.startsWith("-") && word !== "-") return fail("wc", `unsupported option ${word}; supported: -l -w -c -m`);
    else files.push(word);
  }
  const columns = wanted.length > 0 ? ["l", "w", "m", "c"].filter((key) => wanted.includes(key)) : ["l", "w", "c"];
  const read = sources("wc", files, input, readText);
  if (read.error) return read.error;
  const counts = (text) => ({
    l: (text.match(/\n/g) || []).length,
    w: (text.match(/\S+/g) || []).length,
    m: Array.from(text).length,
    c: Buffer.byteLength(text),
  });
  const rows = read.texts.map(({ name, text }) => ({ name, ...counts(text) }));
  if (rows.length > 1) rows.push({ name: "total", ...Object.fromEntries(columns.map((key) => [key, rows.reduce((sum, row) => sum + row[key], 0)])) });
  const single = rows.length === 1 && columns.length === 1;
  return ok(joined(rows.map((row) => {
    const numbers = columns.map((key) => (single ? String(row[key]) : String(row[key]).padStart(7)));
    return `${numbers.join(" ")}${row.name ? ` ${row.name}` : ""}`;
  })));
}

function sort(argv, input) {
  const flags = new Set();
  let field = null;
  let separator = null;
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (word === "-k" || word === "-t") {
      const value = argv[++index];
      if (value == null) return fail("sort", `${word} needs a value`);
      if (word === "-k") field = Number.parseInt(value, 10); else separator = value;
    } else if (/^-k\d/.test(word)) field = Number.parseInt(word.slice(2), 10);
    else if (/^-t./.test(word)) separator = word.slice(2);
    else if (/^-[rnufbh]+$/.test(word)) for (const flag of word.slice(1)) flags.add(flag);
    else if (word === "--reverse") flags.add("r");
    else if (word === "--numeric-sort") flags.add("n");
    else if (word === "--unique") flags.add("u");
    else if (word === "--ignore-case") flags.add("f");
    else return fail("sort", `unsupported argument ${word}; supported: -r -n -u -f -k N -t SEP, reading piped text`);
  }
  if (input == null) return fail("sort", "nothing to read: pipe text in");
  if (field != null && !(field >= 1)) return fail("sort", "-k needs a field number of 1 or more");
  const keyOf = (line) => {
    let key = line;
    if (field != null) {
      const fields = separator != null ? line.split(separator) : line.trim().split(/\s+/);
      key = fields.slice(field - 1).join(separator ?? " ");
    }
    return flags.has("f") ? key.toLowerCase() : key;
  };
  const numberOf = (key) => {
    const value = Number.parseFloat(key);
    return Number.isNaN(value) ? 0 : value;
  };
  const compare = (a, b) => {
    const [left, right] = [keyOf(a), keyOf(b)];
    const order = flags.has("n") || flags.has("h") ? numberOf(left) - numberOf(right) : (left < right ? -1 : left > right ? 1 : 0);
    return order !== 0 ? order : (a < b ? -1 : a > b ? 1 : 0);
  };
  let lines = linesOf(input).sort(compare);
  if (flags.has("u")) lines = lines.filter((line, index) => index === 0 || keyOf(line) !== keyOf(lines[index - 1]));
  if (flags.has("r")) lines.reverse();
  return ok(joined(lines));
}

function uniq(argv, input) {
  const flags = new Set();
  for (const word of argv.slice(1)) {
    if (/^-[cdui]+$/.test(word)) for (const flag of word.slice(1)) flags.add(flag);
    else if (word === "--count") flags.add("c");
    else if (word === "--repeated") flags.add("d");
    else if (word === "--unique") flags.add("u");
    else if (word === "--ignore-case") flags.add("i");
    else return fail("uniq", `unsupported argument ${word}; supported: -c -d -u -i, reading piped text`);
  }
  if (input == null) return fail("uniq", "nothing to read: pipe text in");
  const groups = [];
  for (const line of linesOf(input)) {
    const key = flags.has("i") ? line.toLowerCase() : line;
    const last = groups.at(-1);
    if (last && last.key === key) last.count += 1;
    else groups.push({ key, line, count: 1 });
  }
  const kept = groups.filter((group) => (flags.has("d") ? group.count > 1 : flags.has("u") ? group.count === 1 : true));
  return ok(joined(kept.map((group) => (flags.has("c") ? `${String(group.count).padStart(7)} ${group.line}` : group.line))));
}

// `1,3-5,7-` as a test on a 1-based position.
function listSelector(list) {
  const ranges = [];
  for (const part of String(list).split(",")) {
    const match = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!match || (!match[1] && !match[3])) return null;
    const from = match[1] ? Number(match[1]) : 1;
    const to = match[2] ? (match[3] ? Number(match[3]) : Infinity) : from;
    if (from < 1 || to < from) return null;
    ranges.push([from, to]);
  }
  return (position) => ranges.some(([from, to]) => position >= from && position <= to);
}

function cut(argv, input) {
  let delimiter = "\t";
  let fields = null;
  let characters = null;
  let onlyDelimited = false;
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    const take = (prefixLength) => (word.length > prefixLength ? word.slice(prefixLength) : argv[++index]);
    if (word.startsWith("-d")) delimiter = take(2);
    else if (word.startsWith("-f")) fields = take(2);
    else if (word.startsWith("-c")) characters = take(2);
    else if (word.startsWith("--delimiter=")) delimiter = word.slice(12);
    else if (word.startsWith("--fields=")) fields = word.slice(9);
    else if (word.startsWith("--characters=")) characters = word.slice(13);
    else if (word === "-s" || word === "--only-delimited") onlyDelimited = true;
    else return fail("cut", `unsupported argument ${word}; supported: -d SEP -f LIST, -c LIST, -s, reading piped text`);
  }
  if (input == null) return fail("cut", "nothing to read: pipe text in");
  if ((fields == null) === (characters == null)) return fail("cut", "name exactly one of -f LIST or -c LIST");
  if (delimiter == null || Array.from(delimiter).length !== 1) return fail("cut", "the delimiter must be a single character");
  const selected = listSelector(fields ?? characters);
  if (!selected) return fail("cut", `invalid list: ${fields ?? characters}`);
  const lines = [];
  for (const line of linesOf(input)) {
    if (characters != null) { lines.push(Array.from(line).filter((_, index) => selected(index + 1)).join("")); continue; }
    if (!line.includes(delimiter)) { if (!onlyDelimited) lines.push(line); continue; }
    lines.push(line.split(delimiter).filter((_, index) => selected(index + 1)).join(delimiter));
  }
  return ok(joined(lines));
}

const TR_CLASSES = {
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  lower: "abcdefghijklmnopqrstuvwxyz",
  digit: "0123456789",
  space: " \t\n\r\v\f",
  blank: " \t",
  punct: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
};
TR_CLASSES.alpha = TR_CLASSES.upper + TR_CLASSES.lower;
TR_CLASSES.alnum = TR_CLASSES.alpha + TR_CLASSES.digit;
const TR_ESCAPES = { n: "\n", t: "\t", r: "\r", "\\": "\\", "0": "\0" };

// The characters a tr set names, in order.
function trSet(spec) {
  const out = [];
  const text = String(spec);
  for (let i = 0; i < text.length; i += 1) {
    const named = /^\[:([a-z]+):\]/.exec(text.slice(i));
    if (named) {
      if (!TR_CLASSES[named[1]]) return null;
      out.push(...TR_CLASSES[named[1]]);
      i += named[0].length - 1;
      continue;
    }
    let ch = text[i];
    if (ch === "\\" && i + 1 < text.length) { ch = TR_ESCAPES[text[i + 1]] ?? text[i + 1]; i += 1; }
    if (text[i + 1] === "-" && i + 2 < text.length) {
      const end = text[i + 2];
      if (end.codePointAt(0) < ch.codePointAt(0)) return null;
      for (let code = ch.codePointAt(0); code <= end.codePointAt(0); code += 1) out.push(String.fromCodePoint(code));
      i += 2;
      continue;
    }
    out.push(ch);
  }
  return out;
}

function tr(argv, input) {
  const flags = new Set();
  const sets = [];
  for (const word of argv.slice(1)) {
    if (/^-[dsc]+$/.test(word) && sets.length === 0) for (const flag of word.slice(1)) flags.add(flag);
    else sets.push(word);
  }
  if (input == null) return fail("tr", "nothing to read: pipe text in");
  if (flags.has("c")) return fail("tr", "unsupported option -c; supported: -d, -s");
  const first = trSet(sets[0] ?? "");
  const second = sets.length > 1 ? trSet(sets[1]) : null;
  if (!first || first.length === 0 || (sets.length > 1 && !second) || sets.length > 2) return fail("tr", "expected: tr SET1 SET2, tr -d SET1 or tr -s SET1");
  let text = String(input);
  if (flags.has("d")) {
    if (second && !flags.has("s")) return fail("tr", "tr -d takes one set");
    const remove = new Set(first);
    text = Array.from(text).filter((ch) => !remove.has(ch)).join("");
  } else if (second) {
    if (second.length === 0) return fail("tr", "the second set is empty");
    const map = new Map(first.map((ch, index) => [ch, second[Math.min(index, second.length - 1)]]));
    text = Array.from(text).map((ch) => map.get(ch) ?? ch).join("");
  } else if (!flags.has("s")) return fail("tr", "expected: tr SET1 SET2, tr -d SET1 or tr -s SET1");
  if (flags.has("s")) {
    const squeeze = new Set(flags.has("d") ? (second ?? []) : (second ?? first));
    let out = "";
    for (const ch of text) if (!(squeeze.has(ch) && out.endsWith(ch))) out += ch;
    text = out;
  }
  return ok(text);
}

function echo(argv) {
  const words = argv.slice(1);
  const bare = words[0] === "-n";
  return ok(`${(bare ? words.slice(1) : words).join(" ")}${bare ? "" : "\n"}`);
}

// `sed -n 'A,Bp'`, `sed -n 'Ap'` and `sed -n 'A,$p'`: a line range of a file
// or of the piped text, or several of them (`sed -n '1,20p;40,60p'`). No other
// sed program is supported.
export function sedLineRanges(argv) {
  const words = argv.slice(1);
  if (words[0] !== "-n" || words.length < 2) return null;
  // Each range can trigger a separate file read or repeat the whole input.
  // Bound expansion before either execution path starts, allowing a trailing ';'.
  const programs = words[1].split(";", COMMAND_TOOL_BATCH_LIMIT + 2).map((program) => program.trim());
  if (programs.at(-1) === "") programs.pop();
  if (programs.length === 0 || programs.length > COMMAND_TOOL_BATCH_LIMIT) return null;
  const ranges = [];
  for (const program of programs) {
    const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(program);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] == null ? from : match[2] === "$" ? Infinity : Number(match[2]);
    if (!Number.isSafeInteger(from) || (match[2] !== "$" && !Number.isSafeInteger(to)) || from < 1 || to < from) return null;
    ranges.push({ from, to });
  }
  return { ranges, files: words.slice(2) };
}

// The one range of a single-range command; null for anything else.
export function sedLineRange(argv) {
  const parsed = sedLineRanges(argv);
  return parsed && parsed.ranges.length === 1 ? { ...parsed.ranges[0], files: parsed.files } : null;
}

function sed(argv, input, readText) {
  const parsed = sedLineRanges(argv);
  if (!parsed) return fail("sed", `only a printed line range is supported: sed -n 'A,Bp' [FILE] (at most ${COMMAND_TOOL_BATCH_LIMIT} ranges)`);
  if (parsed.files.some((file) => file.startsWith("-"))) return fail("sed", "only a printed line range is supported: sed -n 'A,Bp' [FILE]");
  const read = sources("sed", parsed.files, input, readText);
  if (read.error) return read.error;
  const lines = linesOf(read.texts.map((source) => source.text).join(""));
  if (parsed.ranges.length === 1) {
    const [{ from, to }] = parsed.ranges;
    return ok(joined(lines.slice(from - 1, to === Infinity ? undefined : to)));
  }
  // As sed does: each line once for every range that holds it, in file order.
  return ok(joined(lines.flatMap((line, index) => parsed.ranges
    .filter(({ from, to }) => index + 1 >= from && index + 1 <= to)
    .map(() => line))));
}

const STAGES = {
  head: (argv, input, readText) => headOrTail("head", argv, input, readText),
  tail: (argv, input, readText) => headOrTail("tail", argv, input, readText),
  cat,
  wc,
  sort,
  uniq,
  cut,
  tr,
  echo,
  sed,
};

export const TEXT_STAGE_NAMES = Object.freeze(Object.keys(STAGES));

/**
 * @param {string[]} argv the stage's argument list, program name first
 * @param {string | null} input the text piped in, or null at a pipeline's start
 * @param {(path: string) => string} readText reads a vetted file the stage names
 * @returns {{ stdout: string, stderr: string, status: number } | null} null when the program is not a text stage
 */
export function runTextStage(argv, input, readText) {
  const stage = STAGES[argv[0]];
  return stage ? stage(argv, input, readText) : null;
}
