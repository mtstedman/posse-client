import { GO_OUTPUT_FLAGS } from "../../../catalog/test-command-policy.js";
import { Scope } from "./Scope.js";
import { validateScopedPath } from "../functions/validation.js";
import fs from "fs";
import path from "path";
import { agentHiddenReadablePathReason } from "../functions/agent-hidden-paths.js";
import { primaryCheckoutAlias } from "../functions/primary-checkout-alias.js";
import { nestedRepositoryFolder } from "../functions/nested-repository.js";
import { isSensitiveEnvRepoPath, SENSITIVE_ENV_BASENAME_GLOBS } from "../../../domains/runtime/functions/protected-paths.js";
import { isSensitiveEnvFileOrTargetPath } from "../../../domains/runtime/functions/sensitive-paths.js";
import {
  checkoutReadRootContains,
  checkoutReadRootForms,
  isCheckoutReadRootFor,
} from "../functions/checkout-read-root.js";

const BLOCKED_ALWAYS = /^\s*(rm\s+-rf\s+[\/~]|shutdown|reboot|mkfs|dd\s|format\s|del\s+\/[sq]|:(){ :|curl\s.*\|\s*sh|wget\s.*\|\s*sh)/i;
const BLOCKED_MUTATING_COMMAND = new RegExp(
  [
    // Whole command words only: an unanchored /rm\b/ also matched inside
    // ordinary names ("src/form.js", "tcp.js", "perform", a temp dir ending
    // in "cp") and refused plain reads of them.
    /(?<![\w./-])(?:rm|mv|cp|mkdir|touch|chmod|chown|tee)(?![\w.-])/,
    /sed\s+-i/,
    />[^&]/, />>/,
    /git\s+(push|commit|add|reset|checkout|clean|stash|merge|rebase|branch\s+-[dDmM]|tag\s+-[da])/,
    /npm\s+(install|uninstall|publish|link|pack)/, /yarn\s+(add|remove)/,
    /pip\s+install/, /pip\s+uninstall/,
  ].map((r) => r.source).join("|"),
  "i",
);
const BLOCKED_INLINE_SCRIPT_WRITE = /\b(?:node\s+-e|python3?\s+-c)\b[\s\S]*(?:writeFile|appendFile|createWriteStream|fs\.(?:rm|unlink|mkdir|rename|copyFile)|open\s*\(|Path\s*\([^)]*\)\.write|shutil\.|os\.(?:remove|unlink|mkdir|rmdir|rename))/i;
// cut and tr only read stdin/named inputs and write stdout. uniq is admitted
// only with at most one operand (its second operand is an output file; see
// uniqOutputOperandReason). sort stays out: GNU getopt accepts abbreviated long
// options (`--out=x`, `--compress-prog=sh`) and clustered short options
// (`-uo x`) that its output/command flag guards below do not catch.
const READONLY_BASH_ALLOWLIST = /^\s*(cat(?:\s|$)|head(?:\s|$)|tail(?:\s|$)|ls(?:\s|$)|find(?:\s|$)|wc(?:\s|$)|file(?:\s|$)|du(?:\s|$)|diff(?:\s|$)|grep(?:\s|$)|rg(?:\s|$)|cut(?:\s|$)|tr(?:\s|$)|uniq(?:\s|$)|echo(?:\s|$)|pwd\s*$|whoami\s*$)/i;
const FIND_MUTATING_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const CARGO_OUTPUT_FLAGS = new Set(["--target-dir", "--out-dir"]);
const DOTNET_OUTPUT_FLAGS = new Set(["-o", "--output"]);
const TSC_OUTPUT_FLAGS = new Set(["--outdir", "--outfile", "--tsbuildinfofile"]);
const TEST_OUTPUT_FLAGS = new Set(["--junitxml", "--html", "--self-contained-html", "--cov-report", "--basetemp", "--result-log", "--report-log"]);
const NODE_TEST_MUTATING_FLAGS = new Set(["--test-reporter-destination", "--test-update-snapshots"]);
const PYTHON_BUILD_OUTPUT_FLAGS = new Set(["--outdir"]);
const SORT_OUTPUT_FLAGS = new Set(["-o", "--output", "-t", "--temporary-directory"]);
const SORT_COMMAND_FLAGS = new Set(["--compress-program"]);
// uniq options whose value is the NEXT word when written standalone.
const UNIQ_VALUE_FLAGS = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
// Flags that make a search tool run another program: ripgrep's preprocessor and
// hostname helper, and the `--filter` hooks of a ugrep installed as `grep`.
const RIPGREP_COMMAND_FLAGS = new Set(["--pre", "--hostname-bin"]);
const GREP_COMMAND_FLAGS = new Set(["--filter", "--filter-magic-label"]);
const GIT_UNSAFE_READ_FLAGS = new Set(["-c", "--config-env", "--ext-diff", "--textconv", "--output"]);
const FILE_MUTATING_FLAGS = new Set(["-c", "--compile"]);
// Short flags of the search tools, as getopt/lexopt read a cluster: `plain`
// take no value, `valued` take the rest of the cluster or else the next word.
// A letter in neither list is unknown and is treated as whichever reading
// vets more. (`-r` is recursion to grep but `--replace VALUE` to ripgrep.)
const SEARCH_SHORT_FLAGS = {
  grep: { plain: "abcEFGHhIiLlnoPqRrsTUVvwxZz0123456789", valued: "ABCDdefm" },
  rg: { plain: "abcFHhIiLlNnoPpqSsUuVvwxz0.", valued: "ABCdEefgjMmrTt" },
};
// Long flags whose separate next word is a file the tool reads (GNU grep also
// accepts unambiguous abbreviations).
const SEARCH_PATH_VALUE_FLAGS = { grep: /^--exclude-f(?:r|ro|rom)?$/, rg: /^--ignore-file$/ };
// Short flags whose attached value (`-f<path>`) is a file the tool reads.
const ATTACHED_PATH_FLAGS = { file: "fm", grep: "f", rg: "f" };
const FIXER_FLAGS = new Set(["--fix", "--write"]);
const SHELL_VARIABLE_EXPANSION_RE = /(?:%[A-Za-z_][A-Za-z0-9_]*%|\$[{A-Za-z0-9_@*#?$!-])/;
const INFERRED_DELETE_FILE_EXTENSIONS = new Set([
  "bmp", "c", "cc", "cfg", "conf", "cpp", "cs", "css", "csv", "cts",
  "cxx", "env", "gif", "go", "h", "hpp", "html", "ini", "java", "jpeg",
  "jpg", "js", "json", "jsx", "lock", "log", "mjs", "mts", "php", "png",
  "py", "pyc", "pyo", "rb", "rs", "scss", "sh", "sql", "svg", "toml",
  "ts", "tsx", "txt", "xml", "yaml", "yml",
]);

function normalizeList(values = []) {
  return [...new Set((Array.isArray(values) ? values : []).filter(Boolean).map((value) => String(value)))];
}

function normalizeRoots(values = [], cwd = process.cwd()) {
  const roots = [];
  for (const value of Array.isArray(values) ? values : []) {
    const raw = String(value || "").trim();
    if (!raw) continue;
    if (raw === "*") {
      roots.push("*");
      continue;
    }
    const relative = path.isAbsolute(raw) ? path.relative(cwd, raw) : raw;
    const normalized = normalizeRel(relative).replace(/\/+$/, "");
    if (normalized) roots.push(normalized);
  }
  return [...new Set(roots)];
}

// Refuse POSIX rewrites the lexical classifier cannot faithfully interpret.
function unsupportedShellEscape(command) {
  if (process.platform === "win32") return false;
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      const next = command[++i];
      if (next === "\n" || (quote === '"' ? /[$`'"\\\s]/.test(next ?? "") : !/[\s'"\\*?[]/.test(next ?? ""))) return true;
      continue;
    }
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === "'" || ch === '"') quote = ch;
  }
  return false;
}

// Read-only bash commands longer than this are refused before classification.
const MAX_READONLY_BASH_COMMAND_LENGTH = 16384;

// Whether the quote-masked command holds a brace expansion to bash: an
// unquoted `{`, then a `,` or `..`, then a `}`, with no unescaped whitespace
// between them (one shell word, nesting included). This is the set the
// pattern /\{(?:\\.|\S)*?(?:,|\.\.)(?:\\.|\S)*?\}/ matched, found in one
// pass: that pattern backtracked exponentially on a run of backslashes.
function hasBraceExpansionWord(masked) {
  let open = false;
  let separated = false;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (/\s/.test(ch) && masked[i - 1] !== "\\") { open = false; separated = false; continue; }
    if (ch === "{") open = true;
    else if (open && (ch === "," || (ch === "." && masked[i + 1] === "."))) separated = true;
    else if (ch === "}" && separated) return true;
  }
  return false;
}

function shellWords(command) {
  return shellWordsDetailed(command).tokens;
}

// A quoted or escaped character from this set reads the same to the shell and
// to the vetting glob (fs.globSync) outside a bracket expression. Any other
// one does not: globSync reads `'['a]*` as the bracket `[a]`, the backslash in
// `'\'l?nk` as a path separator, and `'@(a|b)'*` as an extglob.
const GLOB_PLAIN_LITERAL_RE = /[A-Za-z0-9_.,:%=~@+/\s'"-]/;

// `expandable[i]` records whether tokens[i] carries an unquoted pattern
// character, i.e. whether the shell performs pathname expansion on it. An
// escaped pattern character (`\*`) is literal, as it is in the shell.
// `quotedPattern[i]` records whether an expandable tokens[i] also carries a
// quoted or escaped character that globSync would vet as pattern syntax: one
// outside GLOB_PLAIN_LITERAL_RE, or any at all once an unquoted `[` opens a
// bracket expression (a quoted `!`, `^`, `-` or `]` is literal there to the
// shell only).
function shellWordsDetailed(command) {
  const tokens = [];
  const expandable = [];
  const quotedPattern = [];
  const starts = [];
  let current = "";
  // A word exists once any character of it is seen, so `""` is an (empty)
  // argument here as it is to the shell and to the argv executor.
  let started = false;
  let currentStart = 0;
  const begin = (index) => { if (!started) { started = true; currentStart = index; } };
  let currentExpandable = false;
  let currentLiteral = false;
  let currentLiteralSyntax = false;
  let currentBracket = false;
  let quote = null;
  const appendLiteral = (value) => {
    current += value;
    currentLiteral = true;
    if (!GLOB_PLAIN_LITERAL_RE.test(value)) currentLiteralSyntax = true;
  };
  const pushWord = () => {
    tokens.push(current);
    starts.push(currentStart);
    started = false;
    expandable.push(currentExpandable);
    quotedPattern.push(currentExpandable && (currentLiteralSyntax || (currentBracket && currentLiteral)));
    current = "";
    currentExpandable = false;
    currentLiteral = false;
    currentLiteralSyntax = false;
    currentBracket = false;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      begin(i);
      const next = command[i + 1];
      if (next === "'" || next === '"' || next === "\\" || (next !== undefined && /\s/.test(next)) || (!quote && /[*?[]/.test(next ?? ""))) {
        appendLiteral(next);
        i += 1;
      } else {
        appendLiteral(ch);
      }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else appendLiteral(ch);
      continue;
    }
    if (ch === "'" || ch === '"') {
      begin(i);
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) pushWord();
      continue;
    }
    begin(i);
    if (ch === "*" || ch === "?" || ch === "[") currentExpandable = true;
    if (ch === "[") currentBracket = true;
    current += ch;
  }
  if (started) pushWord();
  return { tokens, expandable, quotedPattern, starts };
}

// One path segment's shell pattern as a regular expression. A bracket
// expression naming a POSIX class widens the rest of the segment to match
// anything: an over-broad pattern can only refuse more, never less.
function shellPatternRegex(segment) {
  let source = "";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "*") { source += ".*"; continue; }
    if (ch === "?") { source += "."; continue; }
    if (ch === "[") {
      let start = i + 1;
      const negated = segment[start] === "!" || segment[start] === "^";
      if (negated) start += 1;
      // A `]` first in the list is a member, not the close.
      const close = segment.indexOf("]", segment[start] === "]" ? start + 1 : start);
      if (close >= 0) {
        const body = segment.slice(start, close);
        if (/\[[:=.]/.test(body)) { source += ".*"; break; }
        source += `[${negated ? "^" : ""}${body.replace(/[\\\]^]/g, "\\$&")}]`;
        i = close;
        continue;
      }
    }
    source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return /^.*$/;
  }
}

// Whether a pattern segment can expand to `..`. The engines disagree about
// which: dash expands `.*`, `.?` and `.[!a]` to it, and globSync matches
// `[.][.]` against it, while neither lets a leading `*` or `?` match a
// leading dot. Either way the result escapes the location the lexical
// boundary checks trusted.
function globCanReachParent(value) {
  return String(value || "").split("/").some((segment) => /[*?[]/.test(segment)
    && !/^[*?]/.test(segment)
    && shellPatternRegex(segment).test(".."));
}

function tokenFlagName(token) {
  const text = String(token || "").toLowerCase();
  if (!text.startsWith("-")) return "";
  const equalsIndex = text.indexOf("=");
  if (equalsIndex > 0) return text.slice(0, equalsIndex);
  if (/^-[A-Za-z][^A-Za-z]?/.test(text)) return text.length > 2 ? text.slice(0, 2) : text;
  return text;
}

function hasFlag(tokens, flags) {
  return tokens.some((token) => flags.has(tokenFlagName(token)) || flags.has(String(token || "").toLowerCase()));
}

// `uniq [OPTION]... [INPUT [OUTPUT]]` writes OUTPUT. Count operands the way
// the strictest parser would: `--`, a lone `-`, and every word after the first
// operand are operands (POSIX ordering), so `uniq in -c` and `uniq -- -w out`
// count two. Input redirects and fd duplications are not operands.
function uniqOutputOperandReason(args) {
  let operands = 0;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = String(args[index] || "");
    if (/^\d*<$/.test(token)) { index += 1; continue; }
    if (/^\d*</.test(token) || /^\d*>&\d+$/.test(token)) continue;
    if (!optionsEnded && token === "--") { optionsEnded = true; continue; }
    if (!optionsEnded && token.length > 1 && token.startsWith("-")) {
      if (UNIQ_VALUE_FLAGS.has(token)) index += 1;
      continue;
    }
    operands += 1;
    optionsEnded = true;
  }
  return operands > 1 ? "uniq output operand" : null;
}

function blockedBashArgumentReason(command) {
  const tokens = shellWords(command);
  if (tokens.length === 0) return null;
  const commandName = shellCommandName(tokens[0]);
  const lower = tokens.map((token) => String(token || "").toLowerCase());
  const delegatedTool = commandName === "npx"
    ? { name: lower[1], args: lower.slice(2) }
    : (commandName === "pnpm" && lower[1] === "exec")
      ? { name: lower[2], args: lower.slice(3) }
      : null;
  if (delegatedTool?.name && (delegatedTool.name === "eslint" || delegatedTool.name === "prettier" || delegatedTool.name === "ruff") && hasFlag(delegatedTool.args, FIXER_FLAGS)) {
    return `${delegatedTool.name} fixer flag`;
  }
  if (commandName === "find" && lower.some((token) => FIND_MUTATING_FLAGS.has(tokenFlagName(token)) || FIND_MUTATING_FLAGS.has(token))) {
    return "find mutating action";
  }
  if (commandName === "go" && (lower[1] === "build" || lower[1] === "test") && hasFlag(lower.slice(2), GO_OUTPUT_FLAGS)) {
    return "go explicit output path";
  }
  if (commandName === "cargo" && hasFlag(lower.slice(2), CARGO_OUTPUT_FLAGS)) {
    return "cargo explicit output directory";
  }
  if (commandName === "dotnet" && (lower[1] === "build" || lower[1] === "test") && hasFlag(lower.slice(2), DOTNET_OUTPUT_FLAGS)) {
    return "dotnet explicit output directory";
  }
  if ((commandName === "tsc" || commandName === "prettier") && hasFlag(lower.slice(1), TSC_OUTPUT_FLAGS)) {
    return `${commandName} explicit output path`;
  }
  if ((commandName === "eslint" || commandName === "prettier" || commandName === "ruff") && hasFlag(lower.slice(1), FIXER_FLAGS)) {
    return `${commandName} fixer flag`;
  }
  if ((commandName === "pytest" || commandName === "ruff" || commandName === "mypy" || commandName === "flake8") && hasFlag(lower.slice(1), TEST_OUTPUT_FLAGS)) {
    return `${commandName} explicit output path`;
  }
  if (commandName === "node" && lower[1] === "--test" && hasFlag(lower.slice(2), NODE_TEST_MUTATING_FLAGS)) {
    return "node test mutating output flag";
  }
  if ((commandName === "python" || commandName === "python3") && lower[1] === "-m") {
    if (lower[2] === "pytest" && hasFlag(lower.slice(3), TEST_OUTPUT_FLAGS)) {
      return "pytest explicit output path";
    }
    if (lower[2] === "build" && hasFlag(lower.slice(3), PYTHON_BUILD_OUTPUT_FLAGS)) {
      return "python build explicit output directory";
    }
  }
  if (commandName === "sort" && hasFlag(lower.slice(1), SORT_OUTPUT_FLAGS)) {
    return "sort explicit output path";
  }
  if (commandName === "sort" && hasFlag(lower.slice(1), SORT_COMMAND_FLAGS)) {
    return "sort external command";
  }
  if (commandName === "uniq") {
    const uniqReason = uniqOutputOperandReason(tokens.slice(1));
    if (uniqReason) return uniqReason;
  }
  if (commandName === "rg" && hasFlag(lower.slice(1), RIPGREP_COMMAND_FLAGS)) {
    return "ripgrep external preprocessor";
  }
  if (commandName === "grep" && hasFlag(lower.slice(1), GREP_COMMAND_FLAGS)) {
    return "grep external filter command";
  }
  if (commandName === "git" && hasFlag(lower.slice(1), GIT_UNSAFE_READ_FLAGS)) {
    return "git external configuration or output flag";
  }
  // `-C` inside a cluster (`-kC`) and getopt's abbreviations of `--compile`.
  if (commandName === "file" && (hasFlag(lower.slice(1), FILE_MUTATING_FLAGS)
    || tokens.slice(1).some((token) => /^-[^-]*C/.test(token) || /^--co/i.test(token)))) {
    return "file magic compilation output";
  }
  // A follower never exits; in a pipeline the timeout kills only the shell.
  if (commandName === "tail" && tokens.slice(1).some((token) => /^-[^-]*[fF]/.test(token) || /^--(?:fo|re)/i.test(token))) {
    return "tail follow mode";
  }
  return null;
}

const PRIVATE_BASH_PATH_PARTS = new Set([".git", ".claude", ".codex", ".posse", ".posse-worktrees", ".posse-test-suites"]);

// grep/rg flags whose VALUE is a filename glob, not a path to read. Their value
// only constrains which files inside the (separately vetted) search roots are
// matched, so it must not itself be treated as a readable path — otherwise a
// legitimate `--exclude-dir=.git` is flagged private and `--exclude-dir=node_modules`
// (a symlink) is flagged as a boundary escape.
const GLOB_FILTER_FLAGS = {
  grep: new Set(["--include", "--exclude", "--exclude-dir"]),
  rg: new Set(["--glob", "--iglob", "-g"]),
};

// grep's --exclude and --exclude-dir compare names case-sensitively, while
// isSensitiveEnvRepoPath does not (`sub2/.ENV`): spell each letter as a
// bracket of both cases, `.env` -> `.[eE][nN][vV]`.
function caseInsensitiveNameGlob(glob) {
  return glob.replace(/[A-Za-z]/g, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
}

// Recursion reads files no command-line word names, so the per-word checks in
// readonlyBashPathReason never see them. These flags keep the same private
// directories and environment files (files and directories alike, as
// isSensitiveEnvRepoPath matches any path segment: `conf/.env.d/prod`) out of a
// recursive grep/rg. rg's --iglob already ignores case.
const PROTECTED_SEARCH_EXCLUDES = {
  grep: [...PRIVATE_BASH_PATH_PARTS].flatMap((part) => [`--exclude-dir=${part}`, `--exclude=${part}`])
    .concat(SENSITIVE_ENV_BASENAME_GLOBS.map(caseInsensitiveNameGlob)
      .flatMap((glob) => [`--exclude-dir='${glob}'`, `--exclude='${glob}'`])),
  rg: [...PRIVATE_BASH_PATH_PARTS, ...SENSITIVE_ENV_BASENAME_GLOBS].map((part) => `--iglob='!${part}'`),
};

// The same exclusions as ripgrep arguments, for a search the command tools
// build themselves and so can place after every filter the search adds.
export function protectedRipgrepExcludeArgs() {
  return [...PRIVATE_BASH_PATH_PARTS, ...SENSITIVE_ENV_BASENAME_GLOBS].map((part) => `--iglob=!${part}`);
}

// The command the executor runs for an authorized read-only `command`: each
// rg, and each grep that can recurse (-r, -d recurse and every long spelling
// carry an r or d), gets PROTECTED_SEARCH_EXCLUDES twice. The first copy goes
// right after the command name, where nothing later in the command can make
// it a pattern, an operand or another option's value (a trailing `#`, a `--`
// that is `-e`'s value, a dangling `--label`). The second copy goes before the
// command's `--`, or at its end, so it follows every filter the command adds:
// grep's --include and rg's --iglob can re-include what an earlier exclude
// dropped, because the later of two matching filters wins. That copy starts
// with a duplicate of its first word, the one word a dangling value-taking
// option just before it (`rg x . -r`) can take as its value.
export function withProtectedSearchExcludes(command) {
  return splitShellSubcommandsWithJoins(command).map(({ seg, join }) => {
    const { tokens, starts } = shellWordsDetailed(seg);
    const name = shellCommandName(tokens[0]);
    if (!Object.hasOwn(PROTECTED_SEARCH_EXCLUDES, name)
      || (name === "grep" && !tokens.slice(1).some((token) => /^-.*[rRd]/.test(token)))) return join + seg;
    const excludes = PROTECTED_SEARCH_EXCLUDES[name];
    const dashDash = tokens.indexOf("--", 1);
    const end = dashDash > 0 ? starts[dashDash] : seg.trimEnd().length;
    const front = tokens.length > 1 ? starts[1] : end;
    // A segment ending in a redirect operator would take the appended
    // excludes as its target and create that file; leave it a shell syntax error.
    if (dashDash <= 0 && /[<>]\s*$/.test(seg)) return `${join}${seg.slice(0, front)} ${excludes.join(" ")} ${seg.slice(front)}`;
    return `${join}${seg.slice(0, front)} ${excludes.join(" ")} ${seg.slice(front, end)} ${[excludes[0], ...excludes].join(" ")} ${seg.slice(end)}`;
  }).join("");
}

// Return a copy of `command` with the CONTENTS of every quoted span replaced by
// a placeholder while preserving byte offsets, so the mutating-word / redirect /
// background scans see only the shell-significant structure and never a word
// that merely appears inside a quoted grep pattern (e.g. `"2>/dev/null"`,
// `"a->b"`, `"...confirm..."`, or a literal `&`). With maskDouble:false the
// contents of double-quoted spans are kept verbatim, because a real shell still
// performs `$()`, backtick and `$VAR` expansion inside double quotes — those
// checks must see through single quotes only.
function maskQuoted(command, { maskDouble = true } = {}) {
  let out = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < command.length) { out += maskDouble ? "__" : ch + command[i + 1]; i += 1; continue; }
      if (ch === quote) { quote = null; out += ch; continue; }
      out += (quote === "'" || maskDouble) ? "_" : ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) { out += ch + command[i + 1]; i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

// `>/dev/null`, `1>/dev/null`, `2>/dev/null` and `&>/dev/null` are pure output
// suppression, not workspace writes. They are STRIPPED (not merely allowed):
// the Windows PowerShell fallback would otherwise try to create a file literally
// named \dev\null. Only unquoted occurrences are stripped — a quoted `2>/dev/null`
// inside a grep pattern must survive untouched.
const BENIGN_NULL_REDIRECT_RE = /\s*(?:[12]?>|&>)\s*\/dev\/null(?=\s|$|[;|&)])/g;
function stripBenignRedirects(command, repairs) {
  const masked = maskQuoted(command);
  let out = "";
  let last = 0;
  let m;
  BENIGN_NULL_REDIRECT_RE.lastIndex = 0;
  while ((m = BENIGN_NULL_REDIRECT_RE.exec(masked))) {
    out += command.slice(last, m.index);
    last = m.index + m[0].length;
    repairs.push("stripped_null_redirect");
  }
  return out + command.slice(last);
}

// The bash process cwd is already the job worktree, so a one-argument
// `cd <own cwd>` is a no-op. Recognise it only when the target resolves to the
// cwd both lexically and through realpath, so a symlinked sibling worktree
// cannot masquerade as the cwd. Bare `cd`, `cd -`, `cd ~`, `cd ..`, and any
// other target stay unrecognised (and therefore blocked downstream).
function isNoopCdToCwd(policy, sub) {
  const words = shellWords(sub);
  if (shellCommandName(words[0]) !== "cd" || words.length !== 2) return false;
  const target = cleanShellPathToken(words[1]);
  if (!target || target.startsWith("-") || target.startsWith("~")) return false;
  const lexical = path.isAbsolute(target) ? path.resolve(target) : path.resolve(policy.cwd, target);
  if (lexical !== policy.cwd) return false;
  try { return fs.realpathSync(lexical) === fs.realpathSync(policy.cwd); } catch { return false; }
}

// Like splitShellSubcommands, but records the operator that JOINS each segment
// to the previous one so removed segments can be dropped and the survivors
// re-joined verbatim (used to strip a no-op `cd <cwd>` from the command that is
// actually executed).
export function splitShellSubcommandsWithJoins(command) {
  const text = String(command || "");
  const parts = [];
  let current = "";
  let quote = null;
  let pendingJoin = "";
  const push = (nextJoin) => { parts.push({ seg: current, join: pendingJoin }); current = ""; pendingJoin = nextJoin; };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === "\"" && i + 1 < text.length) current += text[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; current += ch; continue; }
    if (ch === "\\" && i + 1 < text.length) { current += ch + text[++i]; continue; }
    if (ch === ";") { push(";"); continue; }
    if (ch === "&" && text[i + 1] === "&") { push("&&"); i += 1; continue; }
    if (ch === "|" && text[i + 1] === "|") { push("||"); i += 1; continue; }
    if (ch === "|") { push("|"); continue; }
    current += ch;
  }
  parts.push({ seg: current, join: pendingJoin });
  return parts;
}

function removeNoopCdSubcommands(policy, command) {
  const parts = splitShellSubcommandsWithJoins(command);
  const kept = parts.filter((part) => !isNoopCdToCwd(policy, part.seg.trim()));
  if (kept.length === parts.length) return command;
  let out = "";
  kept.forEach((part, index) => {
    const seg = part.seg.trim();
    out = index === 0 ? seg : `${out} ${part.join} ${seg}`;
  });
  return out.trim();
}

function resolvedExistingPrefix(filePath) {
  let probe = filePath;
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return path.resolve(real, path.relative(probe, filePath));
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return filePath;
      probe = parent;
    }
  }
}

function pathIsInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Whether a grep/rg option word is complete in itself, i.e. cannot take the
// NEXT word as its value. A long option without `=` or a cluster ending in a
// valued or unknown letter might: `grep x --label -e /abs` hands `-e` to
// --label, and `rg x -r -e /abs` hands it to --replace, leaving `/abs` a file.
function searchOptionIsSelfContained(cmdName, token) {
  if (!token.startsWith("-") || token === "-") return true;
  if (token.startsWith("--")) return token.includes("=");
  const { plain, valued } = SEARCH_SHORT_FLAGS[cmdName];
  for (let i = 1; i < token.length; i += 1) {
    if (plain.includes(token[i])) continue;
    return valued.includes(token[i]) && i < token.length - 1;
  }
  return true;
}

// grep -R/--dereference-recursive (BSD: -S) and rg -L/--follow walk through
// symlinks found during recursion, which no command-line word names and so
// nothing here vets. Letters after a valued flag are that flag's value.
function searchFollowsSymlinks(cmdName, token) {
  if (token.startsWith("--")) return cmdName === "grep" ? /^--der/.test(token) : /^--follow(?:=|$)/.test(token);
  if (!token.startsWith("-")) return false;
  const follow = cmdName === "grep" ? "RS" : "L";
  for (let i = 1; i < token.length; i += 1) {
    if (follow.includes(token[i])) return true;
    if (SEARCH_SHORT_FLAGS[cmdName].valued.includes(token[i])) return false;
  }
  return false;
}

// find -L/-H/-follow, du -L/-D/--dereference and ls -L/-H/--dereference walk
// or describe what a symlink leads to, which no command-line word names.
function listingFollowsSymlinks(cmdName, token) {
  if (cmdName === "find") return token === "-L" || token === "-H" || token === "-follow";
  if (cmdName !== "du" && cmdName !== "ls") return false;
  if (token.startsWith("--")) return /^--dereference/.test(token);
  if (!token.startsWith("-")) return false;
  return (cmdName === "du" ? /[LDH]/ : /[LH]/).test(token.slice(1));
}

// Where a path spelled `value` really leads. The kernel resolves the spelling,
// so `link/../x` climbs from the link's target, not lexically from `link`'s
// parent; null when nothing exists there. fs.realpathSync normalizes `..`
// lexically first; the native realpath(3) does not.
function physicalRealPath(base, value) {
  try {
    return fs.realpathSync.native(path.isAbsolute(value) ? value : `${base}${path.sep}${value}`);
  } catch {
    return null;
  }
}

// Decision E1: the workspace read boundary, the private directories and the
// environment files apply to the real path a read reaches, not only to its
// spelling (`cfg -> .posse`, `link -> ../outside`).
// The read and search tools take the place of the file reader, so they read
// what it read: a read-only checkout root (an artificer's work item checkout)
// by absolute or `..` path, and `.posse/resources`. The shell keeps the
// narrower boundary. `policy.fileToolReads` marks the tools' view.
function fileToolCheckoutRoot(policy, target) {
  if (!policy.fileToolReads) return null;
  return policy.checkoutReadRoots.find((root) => pathIsInside(root, target)) || null;
}

// `parts` are relative to the working directory when `ownResources` is set:
// only there is `.posse/resources` the job's own.
function hasPrivatePathPart(policy, parts, ownResources = false) {
  return parts.some((part, index) => PRIVATE_BASH_PATH_PARTS.has(part)
    && !(ownResources && policy.fileToolReads && index === 0 && part === ".posse" && parts[1] === "resources"));
}

function lowerPathParts(relative) {
  return relative.replace(/\\/g, "/").split("/").filter(Boolean).map((part) => part.toLowerCase());
}

function realPathReadReason(policy, real) {
  const inside = pathIsInside(policy.cwd, real);
  if (!inside && !policy.isWithinScopeRoot(real)) return "outside";
  const checkoutRoot = inside ? null : fileToolCheckoutRoot(policy, real);
  const relative = inside ? path.relative(policy.cwd, real) : checkoutRoot ? path.relative(checkoutRoot, real) : null;
  if (relative != null && hasPrivatePathPart(policy, lowerPathParts(relative), inside)) {
    return "private";
  }
  return isSensitiveEnvRepoPath(relative ?? real) ? "env" : null;
}

// A cap on the directory entries one glob's vetting may examine; past it the
// command is refused rather than vetted partially.
const SHELL_GLOB_VET_ENTRY_LIMIT = 20000;

// One path segment of a shell pattern as match tokens: `*`, `?`, a bracket
// expression, or a literal character. A bracket naming a POSIX class widens
// the rest of the segment to `*`, as shellPatternRegex does: an over-broad
// pattern can only refuse more. Ranges also match the other letter case, for
// shells whose locale collates them that way.
function shellGlobSegmentTokens(segment) {
  const tokens = [];
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "*") {
      if (!tokens.at(-1)?.star) tokens.push({ star: true });
      continue;
    }
    if (ch === "?") { tokens.push({ test: () => true }); continue; }
    if (ch === "[") {
      let start = i + 1;
      const negated = segment[start] === "!" || segment[start] === "^";
      if (negated) start += 1;
      const close = segment.indexOf("]", segment[start] === "]" ? start + 1 : start);
      if (close >= 0) {
        const body = segment.slice(start, close);
        if (/\[[:=.]/.test(body)) {
          if (!tokens.at(-1)?.star) tokens.push({ star: true });
          break;
        }
        const ranges = [];
        for (let j = 0; j < body.length; j += 1) {
          if (body[j + 1] === "-" && j + 2 < body.length) { ranges.push([body[j], body[j + 2]]); j += 2; }
          else ranges.push([body[j], body[j]]);
        }
        const inSet = (c) => ranges.some(([lo, hi]) => [c, c.toLowerCase(), c.toUpperCase()].some((v) => v >= lo && v <= hi));
        // A negated bracket must not be widened: excluding both cases would
        // match fewer names than the shell does ("cat .[!A-Z]nv" opens .env).
        const inExactSet = (c) => ranges.some(([lo, hi]) => c >= lo && c <= hi);
        tokens.push({ test: negated ? (c) => !inExactSet(c) : inSet });
        i = close;
        continue;
      }
    }
    tokens.push({ test: (c) => c === ch, literal: ch });
  }
  return tokens;
}

// Wildcard matching with a single backtrack point, linear in the name for
// each star: a pattern of many stars cannot backtrack exponentially.
function shellGlobTokensMatch(tokens, chars) {
  let t = 0;
  let n = 0;
  let starT = -1;
  let starN = 0;
  while (n < chars.length) {
    if (tokens[t]?.star) { starT = t; t += 1; starN = n; continue; }
    if (t < tokens.length && tokens[t].test(chars[n])) { t += 1; n += 1; continue; }
    if (starT < 0) return false;
    t = starT + 1;
    starN += 1;
    n = starN;
  }
  while (tokens[t]?.star) t += 1;
  return t === tokens.length;
}

// Whether the shell matches a directory entry `name` against one segment's
// tokens. In dash and bash alike only a literal dot matches a leading dot.
// dash matches bytes and bash characters, so either reading counts.
function shellGlobSegmentMatches(tokens, name) {
  if (name.startsWith(".") && tokens[0]?.literal !== ".") return false;
  if (shellGlobTokensMatch(tokens, Array.from(name))) return true;
  return /[^\x00-\x7f]/.test(name) && shellGlobTokensMatch(tokens, Array.from(Buffer.from(name, "utf8").toString("latin1")));
}

// The paths /bin/sh expands an unquoted pattern to, spelled as the shell
// joins them (absolute, unnormalized). Unlike fs.globSync, a wildcard segment
// descends into a symbolic link to a directory, as the shell does: `l*/*`
// with `link -> ../outside` lists the outside directory. Throws past
// SHELL_GLOB_VET_ENTRY_LIMIT.
function expandShellGlob(pattern, cwd) {
  let current = [pattern.startsWith("/") ? "" : cwd];
  const segments = pattern.split("/").filter(Boolean);
  let examined = 0;
  for (const [index, segment] of segments.entries()) {
    const next = [];
    if (!/[*?[]/.test(segment)) {
      for (const dir of current) {
        const candidate = `${dir}/${segment}`;
        let present = index < segments.length - 1;
        // ENOTDIR (`a.js/x`) and ENAMETOOLONG mean no match, as to the shell.
        if (!present) { try { present = !!fs.lstatSync(candidate, { throwIfNoEntry: false }); } catch { present = false; } }
        if (present) next.push(candidate);
      }
    } else {
      const tokens = shellGlobSegmentTokens(segment);
      for (const dir of current) {
        let names;
        try { names = fs.readdirSync(dir || "/"); } catch { continue; }
        examined += names.length;
        if (examined > SHELL_GLOB_VET_ENTRY_LIMIT) throw new Error("shell glob expansion exceeds the vetting limit");
        for (const name of names) {
          if (shellGlobSegmentMatches(tokens, name)) next.push(`${dir}/${name}`);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

// One authorized subcommand as the argument list a shell would hand its
// program: quotes removed, and each unquoted pathname pattern replaced by the
// paths it matches, spelled as the shell spells them (a pattern that matches
// nothing stays as written). The command tools run programs from this list,
// so no shell ever reads the agent's text.
export function shellSubcommandArgv(subcommand, cwd) {
  const { tokens, expandable } = shellWordsDetailed(subcommand);
  const argv = [];
  for (const [index, token] of tokens.entries()) {
    if (!expandable[index] || index === 0 || process.platform === "win32") { argv.push(token); continue; }
    let matches = [];
    try { matches = expandShellGlob(token, cwd); } catch { matches = []; }
    if (matches.length === 0) { argv.push(token); continue; }
    const prefix = `${cwd}/`;
    argv.push(...matches
      .map((match) => (!token.startsWith("/") && match.startsWith(prefix) ? match.slice(prefix.length) : match))
      .sort());
  }
  return argv;
}

// Why an unquoted pattern's expansion may not be read, checking each path it
// expands to by spelling and by real path. On win32 PowerShell expands it, so
// fs.globSync vets it as before.
function shellGlobExpansionReason(policy, value) {
  let matches;
  try {
    matches = process.platform === "win32"
      ? (typeof fs.globSync === "function" ? fs.globSync(value.replace(/[{}]/g, "[$&]"), { cwd: policy.cwd }) : [])
      : expandShellGlob(value, policy.cwd);
  } catch {
    return `shell glob cannot be vetted: ${value}; name the paths, or narrow the pattern`;
  }
  for (const match of matches) {
    const expanded = path.resolve(policy.cwd, match);
    if (isSensitiveEnvFileOrTargetPath(expanded)) return `shell glob resolves to a protected environment file: ${value}`;
    const expandedRelative = path.relative(policy.cwd, expanded);
    const expandedParts = expandedRelative.replace(/\\/g, "/").split("/").filter(Boolean).map((part) => part.toLowerCase());
    if (expandedParts.some((part) => part.startsWith("-"))) {
      return `shell glob expands to an option-like path: ${value}`;
    }
    if (expandedParts.some((part) => PRIVATE_BASH_PATH_PARTS.has(part))
      || agentHiddenReadablePathReason(expandedRelative)) {
      return `shell glob resolves to a private workspace path: ${value}`;
    }
    const physical = process.platform === "win32" ? null : physicalRealPath(policy.cwd, match);
    for (const real of [resolvedExistingPrefix(expanded), physical]) {
      if (!real) continue;
      const reason = realPathReadReason(policy, real);
      if (reason === "outside") return `shell glob resolves outside the workspace read boundary: ${value}`;
      if (reason === "private") return `shell glob resolves to a private workspace path: ${value}`;
      if (reason === "env") return `shell glob resolves to a protected environment file: ${value}`;
    }
  }
  return null;
}

function readonlyBashPathReason(policy, command, allowLinkedRead = null) {
  const { tokens: words, expandable, quotedPattern } = shellWordsDetailed(command);
  // POSIX only, like unsupportedShellEscape: PowerShell runs the command on
  // win32, where a backslash is a path separator, not an escape.
  if (process.platform !== "win32") {
    for (const [index, token] of words.entries()) {
      if (quotedPattern[index]) {
        return `shell glob mixes quoted or escaped pattern characters with unquoted ones: ${token}; quote the whole word to name a literal path, or leave the whole pattern unquoted`;
      }
      // dash reads `[^a]` as the set {^, a}, globSync as "not a"; and the brace
      // wrapping below would break a bracket expression that holds a brace.
      if (expandable[index] && (token.includes("[^") || (token.includes("[") && /[{}]/.test(token)))) {
        return `shell glob bracket expression cannot be vetted: ${token}; negate with [!...] and keep braces out of bracket expressions`;
      }
    }
  }
  const cmdName = shellCommandName(words[0]);
  const isSearch = cmdName === "grep" || cmdName === "rg";
  // grep/rg with an explicit pattern SOURCE (-e/--regexp, -f/--file, or rg
  // --files) consume no positional as the pattern, so the first positional is a
  // real path to vet. Everything else treats the first non-option positional as
  // the (non-path) search pattern.
  const preDashDash = words.indexOf("--") > 0 ? words.indexOf("--") : undefined;
  // GNU getopt also accepts unambiguous abbreviations (`--reg=`, `--fil`).
  const explicitPatternSource = isSearch && words.slice(1, preDashDash).some((token) =>
    /^--(?:reg|rege|regex|regexp|fil|file|files)(?:=|$)/.test(token)
    || (/^-[A-Za-z0-9]*[ef]/.test(token) && !token.startsWith("--")));
  const followingListing = words.slice(1, preDashDash).find((token) => listingFollowsSymlinks(cmdName, token));
  if (followingListing) return `listing that follows symbolic links cannot be vetted: ${followingListing}`;
  if (isSearch) {
    const follows = words.slice(1, preDashDash).find((token) => searchFollowsSymlinks(cmdName, token));
    if (follows) return `recursive search that follows symbolic links cannot be vetted: ${follows}; use -r, which does not follow them`;
    // `grep -e x -e -- .`: the tool reads that `--` as `-e`'s value, so the
    // words after it are still options (`-R`) and the excludes the executor
    // places before it would be the value instead.
    const beforeDashDash = preDashDash > 1 ? words[preDashDash - 1] : null;
    if (beforeDashDash && !searchOptionIsSelfContained(cmdName, beforeDashDash)) {
      return `\`--\` right after ${beforeDashDash} is ambiguous: the tool may read it as that option's value, not as the end of options; attach the value instead (for example -e-- or --regexp=--)`;
    }
  }
  let patternSkipped = !isSearch || explicitPatternSource;
  let skipNext = false;
  let pathValueNext = false;
  let endOfOptions = false;
  for (const [offset, token] of words.slice(1).entries()) {
    const shellExpands = expandable[offset + 1];
    // Skip the next word as a flag value only when the tool cannot have read
    // THIS flag as the value of the word before it.
    const takesNextWord = isSearch && (offset === 0 || searchOptionIsSelfContained(cmdName, words[offset]));
    if (skipNext) {
      if (shellExpands) return "unquoted search flag value may expand into paths";
      skipNext = false;
      continue;
    }
    // `--` ends option parsing: every later word is an operand, and words like
    // `-e` after it are literal patterns, not flags.
    if (token === "--" && !endOfOptions) { endOfOptions = true; continue; }
    const optionLike = !endOfOptions && token.startsWith("-");
    // `grep --exclude-from /abs/list PAT .`: the word after the flag is a file
    // the tool reads, not the search pattern.
    if (optionLike && isSearch && takesNextWord && SEARCH_PATH_VALUE_FLAGS[cmdName].test(token)) { pathValueNext = true; continue; }
    if (pathValueNext) pathValueNext = false;
    else if (!patternSkipped && !optionLike) {
      // The first positional of grep/rg is the search PATTERN, not a path — so
      // skip it. But a token carrying glob metacharacters is expanded by the
      // shell before the tool sees it and may resolve to an option-like or
      // out-of-boundary path, so it must still be vetted below.
      patternSkipped = true;
      if (!/[*?[\]{}]/.test(token)) continue;
    }
    // `-ne PATTERN`: the letters before `e` must all be valueless, or the tool
    // reads `e` as a value (rg `-re` is `--replace e`) and the next word as a path.
    if (!endOfOptions && isSearch && takesNextWord && (/^--reg(?:e|ex|exp)?$/.test(token)
      || (/^-[A-Za-z0-9.]*e$/.test(token) && [...token.slice(1, -1)].every((flag) => SEARCH_SHORT_FLAGS[cmdName].plain.includes(flag))))) { skipNext = true; continue; }
    if (!endOfOptions && isSearch && /^--reg(?:e|ex|exp)?=/.test(token)) continue;
    const equals = token.indexOf("=");
    const flagName = optionLike ? (equals > 0 ? token.slice(0, equals) : token) : "";
    // A filename-glob filter flag: its value constrains matched filenames inside
    // the search roots, it is not itself a path to read. Only for the tool that
    // has the flag: `-g` takes no value in ls or du, so `ls -g /abs` lists /abs.
    if (isSearch && GLOB_FILTER_FLAGS[cmdName].has(flagName) && (equals >= 0 || takesNextWord)) { if (equals < 0) skipNext = true; continue; }
    const values = [token];
    if (optionLike && equals >= 0 && equals < token.length - 1) values.push(token.slice(equals + 1));
    // `file -f/abs/list`, `grep -f.env`: the rest of the cluster is a path.
    if (optionLike && !token.startsWith("--") && ATTACHED_PATH_FLAGS[cmdName]) {
      for (let i = 1; i < token.length - 1; i += 1) {
        if (ATTACHED_PATH_FLAGS[cmdName].includes(token[i])) values.push(token.slice(i + 1));
      }
    }
    // The tokenizer already removed the quoting, so the quotes, commas and
    // whitespace cleanShellPathToken trims are part of the word: on POSIX the
    // program opens `,link` or ` link`, not `link`. Vet that spelling too.
    const candidates = values.flatMap((rawValue) => {
      const cleaned = cleanShellPathToken(rawValue);
      return process.platform === "win32" || cleaned === rawValue ? [cleaned] : [cleaned, rawValue];
    });
    for (const value of candidates) {
      if (!value || value === "-" || /^\d+$/.test(value) || /^\d*>&\d+$/.test(value)) continue;
      const normalized = value.replace(/\\/g, "/");
      const parts = normalized.split("/").filter(Boolean).map((part) => part.toLowerCase());
      if (/^~(?:[^/]*\/|$)/.test(normalized)) {
        return `shell home expansion is outside the workspace read boundary: ${value}`;
      }
      const hasTraversal = parts.includes("..");
      const absolute = path.isAbsolute(value);
      const lexical = absolute ? path.resolve(value) : path.resolve(policy.cwd, value);
      const exists = fs.existsSync(lexical);
      if (isSensitiveEnvFileOrTargetPath(lexical)) {
        return `protected environment file: ${value}`;
      }
      // diff reads same-named files under a directory operand (all of them
      // with -r) and follows their symlinks; none of those are vetted words.
      if (cmdName === "diff" && exists && fs.statSync(lexical, { throwIfNoEntry: false })?.isDirectory()) {
        return `diff of a directory cannot be vetted: ${value}; compare two files`;
      }
      // Private path parts are checked RELATIVE to the cwd when the absolute
      // path lands inside the cwd, so the agent's own worktree segments (its
      // `.posse-worktrees/wi-N` cwd) do not trip the private-part filter while
      // still catching the OWN worktree's `.git`/`.posse` internals and any
      // sibling worktree reached by `..` or an absolute path.
      const insideCwd = pathIsInside(policy.cwd, lexical);
      const checkoutRoot = insideCwd ? null : fileToolCheckoutRoot(policy, lexical);
      const privateParts = insideCwd && (absolute || policy.fileToolReads) ? lowerPathParts(path.relative(policy.cwd, lexical))
        : checkoutRoot ? lowerPathParts(path.relative(checkoutRoot, lexical))
        : parts;
      if (hasPrivatePathPart(policy, privateParts, insideCwd && !hasTraversal)) {
        return `private workspace path is not readable through bash: ${value}`;
      }
      // A segment that can expand to `..` escapes the lexical location checked
      // here: on dash, `cat .*/f` reads `../f`. Refuse it where the shell
      // expands the word; quoted, the shell passes it literally, so leave it
      // unexpanded rather than let globSync walk the parent.
      const reachesParent = globCanReachParent(normalized);
      if (reachesParent && shellExpands) {
        return `shell glob can expand to the parent directory: ${value}; list hidden entries with \`ls -a\` or a pattern such as \`.[!.]*\``;
      }
      // Expand only patterns the boundary check below could admit. A pattern
      // rooted outside the workspace (`/**/*.pem`, `../**`) is rejected there
      // without walking the filesystem it names first. Braces stay literal:
      // no command the shell would brace-expand is allowed (X1 refuses
      // unquoted brace expansion; quoted braces are literal), and globSync
      // would otherwise walk alternatives such as `{../..,.}/**` that the
      // lexical location above never saw. globSync reads a backslash as a path
      // separator, so `\**` would walk `/`; on POSIX a word holding one only
      // gets here unexpanded (the quotedPattern check refused it otherwise),
      // so the program receives it literally and there is nothing to expand.
      // On POSIX only a word the shell expands is expanded: a quoted pattern
      // (`find . -name '.e*'`) reaches the program literally.
      if (/[*?\[\]{}]/.test(value) && !reachesParent
        && !(process.platform !== "win32" && value.includes("\\"))
        && (process.platform === "win32" || shellExpands)
        && (pathIsInside(policy.cwd, lexical) || policy.isWithinScopeRoot(lexical))) {
        const globReason = shellGlobExpansionReason(policy, value);
        if (globReason) return globReason;
      }
      if (!absolute && !hasTraversal && !exists) continue;
      if (!pathIsInside(policy.cwd, lexical) && !policy.isWithinScopeRoot(lexical)) {
        // Reading the primary checkout from a linked worktree would read stale
        // trunk, so stay denied, but name the path in this job's checkout.
        const alias = absolute ? primaryCheckoutAlias(policy.cwd, lexical) : null;
        if (alias) {
          return `path escapes the workspace read boundary: ${value}; it is in the primary checkout, not this job's checkout, so use the repo-relative path ${alias.relative}`;
        }
        return `path escapes the workspace read boundary: ${value}`;
      }
      const physical = process.platform === "win32" ? null : physicalRealPath(policy.cwd, value);
      for (const real of [exists ? resolvedExistingPrefix(lexical) : null, physical]) {
        if (!real) continue;
        const reason = realPathReadReason(policy, real);
        if (reason === "outside" && allowLinkedRead && !expandable.some(Boolean) && !hasTraversal
          && allowLinkedRead(words, value, real)) continue;
        if (reason === "outside") return `path resolves outside the workspace read boundary: ${value}`;
        if (reason === "private") return `path resolves to a private workspace path: ${value}`;
        if (reason === "env") return `protected environment file: ${value}`;
      }
    }
  }
  return null;
}

function syntaxOperandAllowed(policy, token) {
  const cleaned = cleanShellPathToken(token);
  if (!cleaned || cleaned.startsWith("-")) return false;
  const full = path.isAbsolute(cleaned) ? cleaned : path.resolve(policy.cwd, cleaned);
  let regular = false;
  try {
    const stat = fs.lstatSync(full);
    regular = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    regular = false;
  }
  return regular && (policy.canEdit(full) || policy.isWithinScopeRoot(full));
}

function scopedSyntaxCommand(policy, command) {
  const tokens = shellWords(command);
  if (tokens.length === 0) return { recognized: false };
  // Only the bare command name, resolved through PATH: `bin/sh -n a.txt`
  // would run a workspace file under a syntax checker's name.
  if (/[\\/]/.test(tokens[0])) return { recognized: false };
  const name = shellCommandName(tokens[0]);
  let operands = null;
  if (name === "node" && tokens[1] === "--check" && tokens.length === 3) {
    operands = [tokens[2]];
  } else if (name === "php" && ["-l", "--syntax-check"].includes(tokens[1]) && tokens.length === 3) {
    operands = [tokens[2]];
  } else if (name === "ruby" && tokens[1] === "-c" && tokens.length === 3) {
    operands = [tokens[2]];
  } else if ((name === "bash" || name === "sh") && tokens[1] === "-n" && tokens.length === 3) {
    operands = [tokens[2]];
  } else if (name === "shellcheck") {
    const allowedFlagsWithValues = new Set(["-s", "--shell", "-S", "--severity"]);
    const allowedFlags = new Set(["-x", "--external-sources"]);
    operands = [];
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (allowedFlagsWithValues.has(token)) {
        index += 1;
        if (index >= tokens.length) return { recognized: true, error: "syntax command flag is missing its value" };
      } else if (allowedFlags.has(token)) {
        continue;
      } else if (token.startsWith("-")) {
        return { recognized: true, error: `syntax command flag is not allowed: ${token}` };
      } else {
        operands.push(token);
      }
    }
    if (operands.length === 0) {
      return { recognized: true, error: "syntax command requires at least one scoped file" };
    }
  } else {
    return { recognized: false };
  }
  const outside = operands.filter((operand) => !syntaxOperandAllowed(policy, operand));
  return outside.length > 0
    ? { recognized: true, error: `syntax operand is outside declared existing-file scope: ${outside.join(", ")}` }
    : { recognized: true, error: null };
}

function normalizeRel(value) {
  const normalized = String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function looksLikeInferredDeletePath(value) {
  const candidate = String(value || "").replace(/\\/g, "/").trim().replace(/^`|`$/g, "");
  if (!candidate || /[\s()[\]{}=;]/.test(candidate)) return false;
  if (candidate.includes("/")) return true;
  const basename = candidate.split("/").pop() || "";
  const dot = basename.lastIndexOf(".");
  if (dot <= 0 || dot === basename.length - 1) return false;
  const ext = basename.slice(dot + 1).toLowerCase();
  return INFERRED_DELETE_FILE_EXTENSIONS.has(ext);
}

function looksLikeUnquotedInferredDeletePath(value) {
  const candidate = String(value || "").replace(/\\/g, "/").trim();
  if (!looksLikeInferredDeletePath(candidate)) return false;
  if (!candidate.includes("/")) return true;
  // A slash alone is not enough to make ordinary prose a filesystem path.
  // For example, "remove leading/trailing hyphens" must not infer a deletion
  // target named "leading/trailing". Extensionless directory targets remain
  // supported when quoted or supplied explicitly through files_to_delete.
  const basename = candidate.split("/").filter(Boolean).at(-1) || "";
  const dot = basename.lastIndexOf(".");
  if (dot <= 0 || dot === basename.length - 1) return false;
  return INFERRED_DELETE_FILE_EXTENSIONS.has(basename.slice(dot + 1).toLowerCase());
}

function lineBoundsAt(text, index) {
  const start = Math.max(0, text.lastIndexOf("\n", Math.max(0, index - 1)) + 1);
  const endIndex = text.indexOf("\n", index);
  const end = endIndex === -1 ? text.length : endIndex;
  return { start, end, line: text.slice(start, end) };
}

const REMOVAL_VERB_RE = /\b(?:delete|remove|drop|eliminate|clean up|cleanup|prune)\b/g;
// A removal verb governed by a negation is a constraint, not an instruction:
// "Do not remove or alter the version-13 entry", "never delete", "must not
// create, stub or drop". The negation may head a coordinated verb list.
// WI 159 job 2084 (run 2026-10-01) was classified as a cleanup task from
// "Do not remove or alter ..." and took the delete-noop shortcut.
const NEGATED_REMOVAL_PREFIX_RE = /(?:\bnot|\bcannot|n['\u2019]t|\bnever|\bneither|\bnor|\bno need to)\s+(?:(?:[a-z][a-z-]*\s*,\s*)*[a-z][a-z-]*,?\s+(?:or|and|nor)\s+)?$/;
// SQL referential actions ("REFERENCES t(id) ON DELETE CASCADE") describe a
// schema, not a removal instruction; the same job 2084 spec carried one.
const SQL_REFERENTIAL_ACTION_PREFIX_RE = /\bon\s+$/;

function removalVerbMentions(text) {
  const lower = String(text || "").toLowerCase();
  const mentions = [];
  for (const match of lower.matchAll(REMOVAL_VERB_RE)) {
    const before = lower.slice(Math.max(0, match.index - 160), match.index);
    if (match[0] === "delete" && SQL_REFERENTIAL_ACTION_PREFIX_RE.test(before)) continue;
    mentions.push({ index: match.index, negated: NEGATED_REMOVAL_PREFIX_RE.test(before) });
  }
  return mentions;
}

function isDeleteContextForCandidate(text, index, matchText) {
  const { start, end, line } = lineBoundsAt(text, index);
  const before = text.slice(start, index).toLowerCase();
  const after = text.slice(index + String(matchText || "").length, end).toLowerCase();
  const strippedLine = line.trim().replace(/^[-*]\s*/, "").trim();

  // The nearest preceding removal verb governs the candidate, so "remove
  // `a.js` but do not remove `b.js`" infers only a.js.
  const governingVerb = removalVerbMentions(before).at(-1);
  if (governingVerb && !governingVerb.negated) return true;
  if (/^(?:is|are|should be|must be|needs to be|need to be)\s+(?:deleted|removed|dropped|eliminated|pruned|absent)\b/.test(after.trim())) {
    return true;
  }
  return /^`?[^`\s]+`?$/.test(strippedLine) && isRemovalTask(null, { task_spec: text });
}

function relFromCandidate(cwd, filePath) {
  const raw = String(filePath || "");
  const relative = path.isAbsolute(raw) ? path.relative(cwd, raw) : raw;
  return normalizeRel(relative);
}

function isCwdOrDescendantRel(rel) {
  return rel === "" || rel === "." || (
    !rel.startsWith("../")
    && rel !== ".."
    && !path.isAbsolute(rel)
  );
}

function matchesCreateRoot(rel, roots = []) {
  if (!isCwdOrDescendantRel(rel)) return false;
  return roots.some((root) => {
    if (root === "*") return isCwdOrDescendantRel(rel);
    return rel === root || rel.startsWith(`${root}/`);
  });
}

function normalizeAbs(value) {
  const resolved = path.resolve(String(value || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSystemOwnedExternalResourceRoot(absPath, allowedCategories = new Set(["artifacts", "workspace"])) {
  const parts = normalizeRel(absPath).split("/").filter(Boolean);
  const posseIndex = parts.lastIndexOf(".posse");
  if (posseIndex < 0) return false;
  if (parts[posseIndex + 1] !== "resources") return false;
  const category = parts[posseIndex + 2];
  if (!allowedCategories.has(category)) return false;
  const scopeId = parts[posseIndex + 3] || "";
  return /^(?:wi-|run-)[^/]+$/i.test(scopeId);
}

function normalizeExternalResourceRoots(values = [], cwd = process.cwd(), allowedCategories = new Set(["artifacts", "workspace"])) {
  const roots = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (!value) continue;
    const raw = String(value).trim();
    if (!path.isAbsolute(raw)) continue;
    const rel = relFromCandidate(cwd, raw);
    if (isCwdOrDescendantRel(rel)) continue;
    const abs = normalizeAbs(raw);
    if (!isSystemOwnedExternalResourceRoot(abs, allowedCategories)) continue;
    roots.push(abs);
  }
  return [...new Set(roots)];
}

function normalizeCheckoutReadRoots(values = [], cwd = process.cwd()) {
  const roots = [];
  for (const value of Array.isArray(values) ? values : []) {
    const raw = String(value || "").trim();
    if (!raw || !path.isAbsolute(raw)) continue;
    const root = path.resolve(raw);
    if (pathIsInside(cwd, root) || !isCheckoutReadRootFor(root, cwd)) continue;
    roots.push(root);
  }
  return [...new Set(roots)];
}

function matchesExternalRoot(filePath, roots = []) {
  if (!roots.length) return false;
  const abs = normalizeAbs(filePath);
  return roots.some((root) => {
    const rel = path.relative(root, abs);
    return rel === "" || (
      !rel.startsWith(`..${path.sep}`)
      && rel !== ".."
      && !path.isAbsolute(rel)
    );
  });
}

// Split a command line into the chained subcommands the allowlist must vet
// individually (each side of a `;`, `&&`, `||`, or `|`). This MUST be
// quote/escape aware: a naive `.split(/.../)` on the raw string also breaks on
// operators that live INSIDE a quoted argument — most importantly the `\|`
// alternation in a read-only `grep -n "a\|b\|c" file`, which a real shell treats
// as one command but the naive split shredded into bogus pieces ("b\", "c\")
// that fail the allowlist, so legitimate greps were blocked before they ran.
// Operators are separators only at the top level (outside single/double quotes
// and not backslash-escaped); a real pipe to a dangerous command stays outside
// quotes and is still split out for vetting.
export function splitShellSubcommands(command) {
  const text = String(command || "");
  const segments = [];
  let current = "";
  let quote = null; // "'" or '"' while inside a quoted span
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      // Inside double quotes a backslash escapes the next char (so an escaped
      // closing quote does not end the span); single quotes take everything
      // literally, including backslashes.
      if (ch === "\\" && quote === "\"" && i + 1 < text.length) current += text[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; current += ch; continue; }
    if (ch === "\\" && i + 1 < text.length) { current += ch + text[++i]; continue; }
    if (ch === ";") { segments.push(current); current = ""; continue; }
    if (ch === "&" && text[i + 1] === "&") { segments.push(current); current = ""; i++; continue; }
    if (ch === "|" && text[i + 1] === "|") { segments.push(current); current = ""; i++; continue; }
    if (ch === "|") { segments.push(current); current = ""; continue; }
    current += ch;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

export function isSensitiveEnvCommand(command) {
  const text = String(command || "");
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.some((part) => {
    const cleaned = part.replace(/^['"]|['"]$/g, "").replace(/\\/g, process.platform === "win32" ? "/" : "\\");
    return isSensitiveEnvRepoPath(cleaned);
  });
}

function shellCommandName(commandToken = "") {
  return String(commandToken || "").trim().replace(/\\/g, "/").split("/").pop().toLowerCase();
}

function cleanShellPathToken(value = "") {
  return String(value || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\\/g, process.platform === "win32" ? "/" : "\\")
    .replace(/^[,]+|[,]+$/g, "");
}

function shellPathTokenCandidates(token = "") {
  const cleaned = cleanShellPathToken(token);
  const candidates = [cleaned];
  const colonIndex = cleaned.lastIndexOf(":");
  if (colonIndex >= 0 && colonIndex < cleaned.length - 1) {
    candidates.push(cleaned.slice(colonIndex + 1));
  }
  return candidates.filter(Boolean);
}

export function isAgentHiddenReadCommand(command) {
  const subcommands = splitShellSubcommands(command);
  for (const sub of subcommands) {
    const parts = sub.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const commandName = shellCommandName(parts[0]);
    let skippedSearchPattern = false;
    for (const part of parts.slice(1)) {
      const cleaned = cleanShellPathToken(part);
      if (!cleaned || cleaned.startsWith("-")) continue;
      const hidden = shellPathTokenCandidates(cleaned).some((candidate) => agentHiddenReadablePathReason(candidate));
      const canTreatAsSearchPattern = (commandName === "rg" || commandName === "grep" || commandName === "findstr")
        && !skippedSearchPattern
        && !/[/*?:]/.test(cleaned);
      if (canTreatAsSearchPattern) {
        skippedSearchPattern = true;
        continue;
      }
      if (hidden) {
        return true;
      }
      if (commandName === "rg" || commandName === "grep" || commandName === "findstr") skippedSearchPattern = true;
    }
  }
  return false;
}

export function agentHiddenReadCommandError() {
  return "Error: Access to .gitignore is blocked. Use documented ignore examples or explicit task context instead.";
}

export function isRemovalTask(job, payload) {
  const text = [
    job?.title,
    payload?.task_spec,
    payload?.fix_instructions,
    ...(Array.isArray(payload?.success_criteria) ? payload.success_criteria : []),
    ...(Array.isArray(payload?.assessor_feedback) ? payload.assessor_feedback : []),
  ]
    .filter(Boolean)
    .join("\n");
  return removalVerbMentions(text).some((mention) => !mention.negated);
}

export function isFilePlacementTask(job, payload) {
  const text = [
    job?.title,
    payload?.task_spec,
    payload?.fix_instructions,
    ...(Array.isArray(payload?.success_criteria) ? payload.success_criteria : []),
    ...(Array.isArray(payload?.assessor_feedback) ? payload.assessor_feedback : []),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return /\b(move|copy|place|install|promote|put|publish|relocate)\b/.test(text);
}

export function inferDeletionTargets(job, payload) {
  if (!isRemovalTask(job, payload)) return [];
  const sources = [
    job?.title || "",
    payload?.task_spec || "",
    payload?.fix_instructions || "",
    ...(Array.isArray(payload?.success_criteria) ? payload.success_criteria : []),
    ...(Array.isArray(payload?.assessor_feedback) ? payload.assessor_feedback : []),
  ];
  const found = new Set();
  const addCandidate = (value, source, index, matchText = value) => {
    const candidate = String(value || "").replace(/\\/g, "/").trim().replace(/^`|`$/g, "");
    if (!candidate) return;
    if (!looksLikeInferredDeletePath(candidate)) return;
    if (!isDeleteContextForCandidate(String(source || ""), index, matchText)) return;
    const err = validateScopedPath(candidate, "delete_target");
    if (!err) found.add(candidate);
  };

  for (const source of sources) {
    const text = String(source || "");
    for (const match of text.matchAll(/`([^`\r\n]+)`/g)) {
      addCandidate(match[1], text, match.index ?? 0, match[0]);
    }
    for (const match of text.matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\b/g)) {
      const candidate = match[1];
      const following = text.slice(match.index + match[0].length).trimStart();
      if (/^(?:e\.g|i\.e)$/i.test(candidate)) continue;
      if (!looksLikeUnquotedInferredDeletePath(candidate)) continue;
      if (!candidate.includes("/") && /^(?:files?|apps?|projects?|backends?|frontends?|services?|stacks?|runtimes?|dependencies|packages?)\b/i.test(following)) {
        continue;
      }
      addCandidate(match[1], text, match.index ?? 0, match[0]);
    }
  }

  return [...found];
}

export function isGeneratedArtifactPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").trim().replace(/^\.\//, "");
  if (validateScopedPath(normalized, "generated_artifact") != null) return false;
  const parts = normalized.toLowerCase().split("/").filter(Boolean);
  if (parts.some((part) =>
    part === "__pycache__"
    || part === ".pytest_cache"
    || part === ".mypy_cache"
    || part === ".ruff_cache"
  )) {
    return true;
  }
  const base = parts.at(-1) || "";
  return base === ".coverage"
    || base.startsWith(".coverage.")
    || base.endsWith(".pyc")
    || base.endsWith(".pyo");
}

export function isGeneratedArtifactDirectoryPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (validateScopedPath(normalized, "generated_artifact_dir") != null) return false;
  const base = normalized.toLowerCase().split("/").filter(Boolean).at(-1) || "";
  return base === "__pycache__"
    || base === ".pytest_cache"
    || base === ".mypy_cache"
    || base === ".ruff_cache"
    || base === ".cache";
}

export function inferGeneratedArtifactDeletionTargets(job, payload) {
  return inferDeletionTargets(job, payload)
    .filter((target) => isGeneratedArtifactPath(target) && !isGeneratedArtifactDirectoryPath(target));
}

export function scopedDeleteTargets(job, payload) {
  const explicit = [
    ...(payload?.files_to_delete || []),
  ].map((file) => String(file || "").replace(/\\/g, "/")).filter(Boolean);
  const inferred = inferDeletionTargets(job, payload)
    .filter((target) => !isGeneratedArtifactDirectoryPath(target));
  return [...new Set([...explicit, ...inferred])];
}

export class MutationPolicy {
  constructor({ scope, cwd = process.cwd() } = {}) {
    const rawScope = scope instanceof Scope ? null : (scope || {});
    this.scope = scope instanceof Scope ? scope : new Scope(scope || {});
    this.cwd = path.resolve(cwd);
    const readRoots = rawScope?.readRoots || rawScope?.read_roots || rawScope?.inputRoots || rawScope?.input_roots || [];
    this.readRoots = Object.freeze(normalizeRoots(readRoots, this.cwd));
    this.externalCreateRoots = Object.freeze(normalizeExternalResourceRoots(
      rawScope?.createRoots || rawScope?.create_roots || [],
      this.cwd,
      new Set(["artifacts", "workspace"]),
    ));
    this.externalReadRoots = Object.freeze(normalizeExternalResourceRoots(
      readRoots,
      this.cwd,
      new Set(["artifacts", "workspace", "inputs"]),
    ));
    // A read root on the job's own repository checkout (an artificer's work
    // item worktree or project root). Read-only, never part of
    // isWithinScopeRoot (which some tools treat as a writable artifact root),
    // and blind to `.git`, `.posse`, `.posse-worktrees` and `.env*`.
    this.checkoutReadRoots = Object.freeze(normalizeCheckoutReadRoots(readRoots, this.cwd));
    this._checkoutReadRootForms = Object.freeze(this.checkoutReadRoots.flatMap((root) => checkoutReadRootForms(root)));
    this._grantedWritePaths = new Set();
  }

  // Live grant from mid-attempt scope auto-approval. The policy is built once
  // per provider call from a payload snapshot, so a path granted by
  // request_scope during the call must be added here for the retried write to
  // pass without restarting the attempt. The durable grant lives in the job
  // payload (written by requestJobScopeExpansion) for later attempts.
  grantWritePath(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    if (!rel || !isCwdOrDescendantRel(rel)) return false;
    this._grantedWritePaths.add(rel);
    return true;
  }

  grantedWritePaths() {
    return [...this._grantedWritePaths];
  }

  static fromJob(job = {}, payload = null, { cwd = process.cwd() } = {}) {
    const resolvedPayload = payload ?? job?.payload_json ?? job ?? {};
    return new MutationPolicy({
      scope: Scope.fromPayload(resolvedPayload, { cwd }),
      cwd,
    });
  }

  static fromScopeSpec(scope = {}, { cwd = process.cwd() } = {}) {
    return new MutationPolicy({
      scope: {
        modifyFiles: scope?.modifyFiles || scope?.files_to_modify || [],
        createFiles: scope?.createFiles || scope?.files_to_create || [],
        createRoots: scope?.createRoots || scope?.create_roots || [],
        deleteFiles: scope?.deleteFiles || scope?.files_to_delete || [],
        readRoots: scope?.readRoots || scope?.read_roots || scope?.inputRoots || scope?.input_roots || [],
        cwd,
      },
      cwd,
    });
  }

  isRemovalTask(job, payload) {
    return isRemovalTask(job, payload);
  }

  isFilePlacementTask(job, payload) {
    return isFilePlacementTask(job, payload);
  }

  inferDeletionTargets(job, payload) {
    return inferDeletionTargets(job, payload);
  }

  inferGeneratedArtifactDeletionTargets(job, payload) {
    return inferGeneratedArtifactDeletionTargets(job, payload);
  }

  detectsOutOfScope(filesChanged = []) {
    const changed = normalizeList(filesChanged);
    return changed.filter((filePath) => !this.scope.contains(filePath));
  }

  // Note: canEdit and canCreate deliberately accept entries from BOTH
  // modifyFiles and createFiles — a file declared for creation may need a
  // follow-up edit in the same job, and vice versa. Do not assume the two
  // lists are enforced as semantically distinct permissions.
  // A file inside another repository nested in the workspace (a mounted
  // sub-repository) is that repository's: this job's commit cannot hold it.
  isInNestedRepository(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    return Boolean(rel) && nestedRepositoryFolder(this.cwd, rel) !== null;
  }

  canEdit(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    if (this.isInNestedRepository(filePath)) return false;
    return this.scope.modifyFiles.includes(rel)
      || this.scope.createFiles.includes(rel)
      || this._grantedWritePaths.has(rel)
      || matchesCreateRoot(rel, this.scope.createRoots)
      || matchesExternalRoot(filePath, this.externalCreateRoots);
  }

  canCreate(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    if (this.isInNestedRepository(filePath)) return false;
    return this.scope.createFiles.includes(rel)
      || this.scope.modifyFiles.includes(rel)
      || this._grantedWritePaths.has(rel)
      || matchesCreateRoot(rel, this.scope.createRoots)
      || matchesExternalRoot(filePath, this.externalCreateRoots);
  }

  canDelete(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    return this.scope.deleteFiles.includes(rel) && !this.isInNestedRepository(filePath);
  }

  isWithinScopeRoot(filePath) {
    const rel = relFromCandidate(this.cwd, filePath);
    return matchesCreateRoot(rel, this.scope.createRoots)
      || matchesCreateRoot(rel, this.readRoots)
      || matchesExternalRoot(filePath, this.externalCreateRoots)
      || matchesExternalRoot(filePath, this.externalReadRoots);
  }

  // This policy as the read and search tools see it: see fileToolCheckoutRoot.
  fileToolReadView() {
    const policy = this;
    return Object.create(policy, {
      fileToolReads: { value: true },
      isWithinScopeRoot: { value: (filePath) => policy.isWithinScopeRoot(filePath) || policy.isWithinCheckoutReadRoot(filePath) },
    });
  }

  isWithinCheckoutReadRoot(filePath) {
    return this._checkoutReadRootForms.length > 0
      && checkoutReadRootContains(this._checkoutReadRootForms, filePath);
  }

  // Absolute roots outside the cwd that file tools may read, for naming in a
  // path rejection.
  readableRoots() {
    return [...new Set([...this.externalCreateRoots, ...this.externalReadRoots])];
  }

  toToolkitPredicates() {
    return {
      canEdit: (absPath) => this.canEdit(absPath),
      canCreate: (absPath) => this.canCreate(absPath),
      canDelete: (absPath) => this.canDelete(absPath),
      isWithinScopeRoot: (absPath) => this.isWithinScopeRoot(absPath),
      isWithinCheckoutReadRoot: (absPath) => this.isWithinCheckoutReadRoot(absPath),
      checkoutReadRoots: this.checkoutReadRoots,
      readableRoots: this.readableRoots(),
      // A checkout read root alone still counts as a declared scope, so write
      // tools gate every target through canEdit/canCreate instead of treating
      // an unscoped job as unrestricted.
      hasScope: !this.scope.isEmpty()
        || this.readRoots.length > 0
        || this.externalReadRoots.length > 0
        || this.checkoutReadRoots.length > 0,
      policy: this,
    };
  }

  // Bash is read-only by design regardless of the caller's write grant: the
  // rejection messages steer mutations to write_file/edit_file, and a
  // regression test pins that writes stay blocked. No options are accepted so
  // callers can't be misled into expecting an allowWrite knob to work.
  // Returns `{ ok, subcommands, command, repairs }` on success: `command` is the
  // REPAIRED command the caller must actually execute (benign `>/dev/null`
  // redirects stripped, a no-op `cd <cwd>` removed) and `repairs` lists the
  // repair kinds applied. On denial it returns `{ ok:false, error, reasonClass }`
  // so audits can separate real denials from false positives.
  // `inProcess` names extra programs the caller carries out itself instead of
  // running (the command tools' sort and sed): they pass the allowlist, and
  // every other check still applies to them.
  authorizeBash(command, { inProcess = null, allowLinkedRead = null } = {}) {
    const original = String(command || "");
    if (!original || typeof command !== "string") {
      return { ok: false, error: "Error: No command provided.", reasonClass: "empty" };
    }
    // The classifier runs synchronously in the MCP server; bound its input.
    if (original.length > MAX_READONLY_BASH_COMMAND_LENGTH) {
      return { ok: false, error: `Error: Command is too long for read-only bash (${original.length} characters; the limit is ${MAX_READONLY_BASH_COMMAND_LENGTH}). Split it into shorter commands.`, reasonClass: "too_long" };
    }
    if (unsupportedShellEscape(original)) {
      return { ok: false, error: "Error: Unsupported shell escape in read-only bash. Put the argument in single quotes (for example 'a b.txt') instead of escaping characters with a backslash.", reasonClass: "shell_escape" };
    }
    // The shell splits words only on space, tab and newline; this classifier
    // and the argv executor split on every \s, so `cat a<U+00A0>l?nk` would be
    // vetted as two words the shell runs as one. Newlines are refused below.
    if (process.platform !== "win32" && /[^\S \t\n\r]/.test(maskQuoted(original))) {
      return { ok: false, error: "Error: Unquoted Unicode or control whitespace is not allowed in read-only bash. Separate arguments with plain spaces, or quote the argument that contains it.", reasonClass: "shell_escape" };
    }
    const repairs = [];
    // Newlines are rejected outright below, so only strip redirects otherwise.
    const cmd = /[\r\n]/.test(original) ? original : stripBenignRedirects(original, repairs);
    // Structural scans see quoted spans as placeholders so a metacharacter that
    // merely lives inside a grep pattern is not mistaken for shell syntax.
    const masked = maskQuoted(cmd);
    // shellWords does not split attached redirection operands. Vet each
    // redirected file through the same read boundary as positional paths.
    if (/<<|<(?!\()\s*(?:$|[;|&])/.test(masked)) {
      return { ok: false, error: "Error: Input redirection needs one scoped file operand.", reasonClass: "shell_operator" };
    }
    // The operand is read from the unmasked command at the same offsets
    // (maskQuoted preserves them): the mask of `<"/abs"` names no real path.
    // It ends at the next operator, so `<link;ls` vets `link`.
    for (const match of masked.matchAll(/<(?!\()\s*((?:\\.|[^\s;|&<>()])*)/g)) {
      const operand = cmd.slice(match.index + match[0].length - match[1].length, match.index + match[0].length);
      if (!operand) return { ok: false, error: "Error: Input redirection needs one scoped file operand.", reasonClass: "shell_operator" };
      const blocked = readonlyBashPathReason(this, `cat -- ${operand}`);
      if (blocked) return { ok: false, error: `Error: Read-only bash path blocked (${blocked}). Use the issued scoped file tools.`, reasonClass: "path" };
    }
    // `$()`, backticks and `$VAR` still expand inside double quotes, so those
    // checks see through single quotes only.
    const maskedSingle = maskQuoted(cmd, { maskDouble: false });
    // A `\d*>&\d+` fd-dup (e.g. `2>&1`) is not a background operator; mask it out
    // before the background `&` scan. Only a whole word is one: bash reads
    // `>&2file` as "stdout and stderr to the file 2file".
    const bgScan = masked.replace(/\d*>&\d+(?=\s|$|[;|&)])/g, "__");
    if (/[\r\n]/.test(cmd) || /<\(|>\(/.test(masked) || /(^|[^&])&([^&]|$)/.test(bgScan)) {
      return { ok: false, error: "Error: Newlines, process substitution, and background shell operators are not allowed in sandboxed bash.", reasonClass: "shell_operator" };
    }
    if (isSensitiveEnvCommand(cmd)) {
      return { ok: false, error: "Error: Access to .env files is blocked. Use documented config examples or code paths instead.", reasonClass: "sensitive_env" };
    }
    if (isAgentHiddenReadCommand(cmd)) {
      return { ok: false, error: agentHiddenReadCommandError(), reasonClass: "hidden_read" };
    }
    if (/\$\(|`/.test(maskedSingle)) {
      return { ok: false, error: `Error: Subshell expressions ($() and backticks) are not allowed in sandboxed bash: ${cmd.slice(0, 100)}`, reasonClass: "subshell" };
    }
    if (SHELL_VARIABLE_EXPANSION_RE.test(maskedSingle)) {
      return { ok: false, error: `Error: Shell variable expansion is not allowed in sandboxed bash: ${cmd.slice(0, 100)}`, reasonClass: "var_expansion" };
    }
    // SECURITY (X1): unquoted brace expansion `{a,b}`/`{a..b}` and ANSI-C /
    // locale `$'…'`/`$"…"` quoting are shell rewrites that any operator routes
    // through /bin/sh. On hosts where /bin/sh is bash they turn a vetted-looking
    // command into deletes or arbitrary exec (e.g. `find . {-delete,-print}`,
    // `rg . $'--pre=sh'`), so they are rejected on the quote-masked command.
    // The brace test spans one shell word and any nesting inside it, so
    // `{x{y},-exec}` and `{{x},-delete}` are caught as well as `{a,b}`.
    if (hasBraceExpansionWord(masked) || /\$['"]/.test(masked)) {
      return { ok: false, error: `Error: Shell brace expansion and ANSI-C/locale quoting are not allowed in sandboxed bash: ${cmd.slice(0, 100)}`, reasonClass: "brace_or_ansi_c" };
    }
    // An unquoted `(` or `)` opens a subshell, a command group or a function
    // body (`cat () ( id ) && cat`), whose commands the per-segment checks
    // below never see. `$(`, `<(` and `>(` are refused above.
    if (/[()]/.test(masked)) {
      return { ok: false, error: "Error: Unquoted parentheses are not allowed in read-only bash: they start a subshell, command group or function definition. Quote an argument that contains them.", reasonClass: "shell_operator" };
    }
    // A `#` that starts a word comments out the rest of the line, so the shell
    // would run fewer words than were vetted here.
    if (/(?:^|[\s;&|<>])#/.test(masked)) {
      return { ok: false, error: "Error: Shell comments are not allowed in read-only bash. Remove the # and the text after it, or quote a # that is part of an argument.", reasonClass: "shell_operator" };
    }
    // Tilde expansion: `~user` needs no slash, and the shell also expands a
    // tilde after `=` or `:`. Quoted or mid-word tildes are literal.
    const tilde = masked.match(/(?:^|[\s=:;|&<>(])(~[^\s;|&<>()]*)/);
    if (tilde) {
      return { ok: false, error: `Error: Read-only bash path blocked (shell home expansion is outside the workspace read boundary: ${tilde[1]}). Use the issued scoped file tools.`, reasonClass: "path" };
    }
    const subcommands = splitShellSubcommands(cmd);
    for (const sub of subcommands) {
      if (BLOCKED_ALWAYS.test(sub)) {
        return { ok: false, error: `Error: Command blocked by safety filter: ${sub.slice(0, 100)}`, reasonClass: "blocked_always" };
      }
    }
    if (BLOCKED_MUTATING_COMMAND.test(masked) || BLOCKED_INLINE_SCRIPT_WRITE.test(cmd)) {
      return { ok: false, error: `Error: Mutating command blocked - the shell is limited to read-only inspection utilities. Use an issued scoped tool for execution or workspace changes: ${cmd.slice(0, 100)}`, reasonClass: "mutating" };
    }

    for (const sub of subcommands) {
      if (isNoopCdToCwd(this, sub)) { repairs.push("noop_cd_to_cwd"); continue; }
      const blockedArgReason = blockedBashArgumentReason(sub);
      if (blockedArgReason) {
        return { ok: false, error: `Error: Mutating bash argument blocked (${blockedArgReason}) - the shell is limited to read-only inspection utilities. Use an issued scoped tool for execution or workspace changes: ${sub.slice(0, 100)}`, reasonClass: "mutating_arg" };
      }
      const blockedPathReason = readonlyBashPathReason(inProcess ? this.fileToolReadView() : this, sub,
        inProcess && subcommands.length === 1 ? allowLinkedRead : null);
      if (blockedPathReason) {
        return { ok: false, error: `Error: Read-only bash path blocked (${blockedPathReason}). Use the issued scoped file tools.`, reasonClass: "path" };
      }
      const syntax = scopedSyntaxCommand(this, sub);
      if (syntax.recognized) {
        if (syntax.error) {
          return { ok: false, error: `Error: ${syntax.error}. Use the issued scoped-check tool for the declared scope.`, reasonClass: "syntax" };
        }
        continue;
      }
      if (!READONLY_BASH_ALLOWLIST.test(sub) && !(inProcess && inProcess.has(shellCommandName(shellWords(sub)[0])))) {
        return { ok: false, error: `Error: Command not in allowlist - bash is restricted to read-only inspection utilities. Use the issued frozen-test or scoped-check tools for execution: ${sub.slice(0, 100)}`, reasonClass: "not_allowlisted" };
      }
    }
    const finalCommand = repairs.includes("noop_cd_to_cwd") ? removeNoopCdSubcommands(this, cmd) : cmd;
    return { ok: true, subcommands, command: finalCommand, repairs: [...new Set(repairs)] };
  }

  scopedDeleteTargets(jobOrPayload = {}, payloadMaybe = null) {
    if (payloadMaybe != null) {
      const explicit = normalizeList(payloadMaybe?.files_to_delete || []);
      const inferred = this.inferDeletionTargets(jobOrPayload, payloadMaybe)
        .filter((target) => !isGeneratedArtifactDirectoryPath(target));
      return [...new Set([...explicit, ...inferred])];
    }
    const payload = jobOrPayload?.payload_json || jobOrPayload;
    const inferred = this.inferDeletionTargets(jobOrPayload, payload)
      .filter((target) => !isGeneratedArtifactDirectoryPath(target));
    const explicit = normalizeList(payload?.files_to_delete || []);
    return [...new Set([...explicit, ...inferred])];
  }

  validateCommit({ filesCommitted = [], filesReverted = [] } = {}) {
    const committed = normalizeList(filesCommitted);
    const reverted = normalizeList(filesReverted);
    const outOfScopeCommitted = this.detectsOutOfScope(committed);
    const outOfScopeReverted = this.detectsOutOfScope(reverted);
    return {
      valid: outOfScopeCommitted.length === 0 && outOfScopeReverted.length === 0,
      outOfScopeCommitted,
      outOfScopeReverted,
    };
  }
}
