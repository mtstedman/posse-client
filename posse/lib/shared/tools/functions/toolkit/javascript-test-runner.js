import fs from "node:fs";
import { jestTestRunner } from "./jest-test-runner.js";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JAVASCRIPT_TEST_FRAMEWORK_IMPORTS, VITEST_SELECTION_OPTIONS } from "../../../../catalog/unit-test-runner.js";
import { parseCommandArguments } from "../../../scope/functions/test-command.js";

// The nearest package.json at or above the file, within the root; the root's
// (possibly absent) manifest otherwise.
function owningManifest(root, relative) {
  let directory = path.dirname(path.join(root, relative));
  while (directory.startsWith(root)) {
    const candidate = path.join(directory, "package.json");
    if (fs.existsSync(candidate)) return candidate;
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  return path.join(root, "package.json");
}

/**
 * Whether Node's built-in runner, given no file globs, runs this file:
 * `**\/*.test.*`, `**\/*-test.*`, `**\/*_test.*`, `**\/test-*.*`, `**\/test.*`
 * and anything under a `test/` directory, for .js/.cjs/.mjs and, with type
 * stripping, .ts/.cts/.mts (https://nodejs.org/api/test.html). A helper
 * beside the tests, such as `tests/helpers.ts`, is not a test.
 */
export function nodeTestDefaultSelects(relative) {
  const parts = String(relative || "").replace(/\\/g, "/").split("/");
  const stem = /^(.*)\.[cm]?[jt]s$/.exec(parts.at(-1) || "")?.[1];
  if (stem == null) return false;
  return /[._-]test$/.test(stem) || stem.startsWith("test-") || stem === "test"
    || parts.slice(0, -1).includes("test");
}

// Node options that take the next word as their value, so it is no file glob.
const NODE_VALUE_OPTIONS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
  "--env-file", "--env-file-if-exists", "--input-type", "--title", "--watch-path",
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern",
  "--test-concurrency", "--test-timeout", "--test-shard", "--test-isolation", "--test-global-setup",
  "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches",
  "--test-coverage-functions", "--test-coverage-lines",
]);

/**
 * The file globs one `node --test` (or `tsx --test`) command names: [] when
 * it names none and Node's defaults apply; null when it is not Node's test
 * runner.
 */
export function nodeTestCommandGlobs(command) {
  let words;
  try { words = parseCommandArguments(command); } catch { return null; }
  const environment = () => { while (/^[A-Za-z_]\w*=/.test(words[0] || "")) words.shift(); };
  environment();
  if (["npx", "cross-env"].includes(words[0])) { words.shift(); environment(); }
  if (!/^(?:node|tsx)(?:\.exe)?$/i.test(path.basename(words[0] || ""))) return null;
  let test = false;
  const globs = [];
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (word === "--test") test = true;
    else if (word.startsWith("-")) { if (!word.includes("=") && NODE_VALUE_OPTIONS.has(word)) index++; }
    else globs.push(word.replace(/\\/g, "/").replace(/^\.\//, ""));
  }
  return test ? globs : null;
}

const COMMAND_SEGMENTS_RE = /&&|\|\||[;|]/u;

// Steps a test script runs around its tests: building, type-checking,
// linting, formatting and file housekeeping never run a test file.
const NON_TEST_TOOLS = new Set(["tsc", "vue-tsc", "eslint", "prettier", "biome", "oxlint", "xo", "standard",
  "rimraf", "del-cli", "mkdirp", "shx", "cp", "rm", "mkdir", "cd", "echo", "true", "exit",
  "tsup", "esbuild", "rollup", "webpack", "babel", "swc", "unbuild", "concurrently"]);

// A test command segment that runs tests some way other than Node's built-in
// runner (`node tests/e2e/run.mjs`, `mocha`, `./scripts/e2e.sh`). A segment
// that hands off to another package script (`npm run test:unit`), wraps
// `--test` (`c8 node --test`) or only builds or lints (`tsc --noEmit`) is not
// one. Anything else counts, so an unfamiliar runner keeps its files.
function customTestRunnerSegment(segment) {
  const text = String(segment || "").trim();
  if (!text || nodeTestCommandGlobs(text)) return false;
  if (/(?:^|\s)--test(?:[\s=]|$)/u.test(text)) return false;
  if (/^(?:(?:npm|pnpm|yarn)(?:\.cmd|\.exe)?|bun(?:\.exe)?\s+run)\s/iu.test(text)) return false;
  const words = text.split(/\s+/u);
  while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0]) || /^(?:cross-env|env)$/u.test(words[0]))) words.shift();
  if (words[0] === "npx" || words[0] === "pnpx") words.shift();
  const tool = path.basename(String(words[0] || "")).replace(/\.(?:cmd|exe)$/iu, "");
  return !!tool && !NON_TEST_TOOLS.has(tool);
}

/**
 * Whether the repository's own `node --test` commands (its package scripts
 * and its committed verification registry) would run this file: their globs
 * when they name any, Node's defaults for a bare `node --test`. True when the
 * repository declares no `node --test` command at all, or also runs tests
 * with a runner of its own (a `test:e2e` script driving node:test files).
 */
export function nodeTestRunnerSelects(root, relative, registry = null) {
  const absolute = path.join(root, relative);
  const manifest = owningManifest(root, relative);
  let scripts = {};
  try {
    scripts = JSON.parse(fs.readFileSync(manifest, "utf8")).scripts || {};
  } catch { /* no package */ }
  const scriptEntries = Object.entries(scripts).filter(([, value]) => typeof value === "string");
  const registryChecks = Array.isArray(registry?.checks) ? registry.checks : [];
  const declared = [
    ...scriptEntries.map(([, command]) => ({ command, base: path.dirname(manifest) })),
    ...registryChecks.map((check) => ({ command: String(check?.command || ""), base: path.join(root, String(check?.cwd || ".")) })),
  ];
  const selections = declared.flatMap(({ command, base }) => command.split(COMMAND_SEGMENTS_RE)
    .map((segment) => ({ globs: nodeTestCommandGlobs(segment), base })))
    .filter((selection) => selection.globs);
  const local = (base) => path.relative(base, absolute).replace(/\\/g, "/");
  // No declared `node --test` command: the repository drives its node:test
  // files some other way (`node tests/run.mjs`), so Node's own discovery
  // patterns say nothing about which files are tests. Keep every file under
  // a test directory, as discovery always did.
  if (selections.length === 0) return true;
  // The repository also runs tests with a runner of its own: a file outside
  // the `node --test` globs may be one of its tests, so keep test-directory
  // discovery beside those globs. Only a repository whose test commands are
  // all Node's built-in runner drops a helper such as tests/helpers.ts.
  const testCommands = [
    ...scriptEntries.filter(([name]) => /^test(?:$|[:._-])/iu.test(name)).map(([, command]) => command),
    ...registryChecks.filter((check) => String(check?.intent || "test").toLowerCase() === "test")
      .map((check) => String(check?.command || "")),
  ];
  if (testCommands.some((command) => command.split(COMMAND_SEGMENTS_RE).some(customTestRunnerSegment))) return true;
  return selections.some(({ globs, base }) => {
    const file = local(base);
    if (file === ".." || file.startsWith("../")) return false;
    return globs.length === 0 ? nodeTestDefaultSelects(file) : globs.some((glob) => path.matchesGlob(file, glob));
  });
}

// Resolve the nearest owning package. File imports disambiguate mixed suites;
// dependencies alone never override an explicitly imported framework.
export function javascriptTestRunner(root, relative, source) {
  const manifest = owningManifest(root, relative);
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch { /* no package */ }
  const require = createRequire(manifest);
  const imports = [...source.matchAll(/(?:\bfrom\s*|\b(?:require|import)\s*\(\s*|\bimport\s*)["']([^"']+)["']/gu)].map((match) => match[1]);
  const frameworks = new Set(imports.map((name) => JAVASCRIPT_TEST_FRAMEWORK_IMPORTS[name]).filter(Boolean));
  if (frameworks.size > 1) return { reason: "project_test_runner_ambiguous" };
  const scripts = Object.values(pkg.scripts || {}).filter((value) => typeof value === "string").join("\n");
  const declared = new Set([...scripts.matchAll(/\b(vitest|jest|mocha|ava)\b/gu)].map((match) => match[1]));
  if (declared.size === 0) {
    for (const name of ["vitest", "jest", "mocha", "ava"]) {
      if (pkg.dependencies?.[name] || pkg.devDependencies?.[name]) declared.add(name);
    }
  }
  const nodeDeclared = /\b(?:node|tsx)\b[^\n]*--test\b/u.test(scripts);
  let framework = [...frameworks][0];
  if (!framework) {
    if (declared.size > 1 || (declared.size > 0 && nodeDeclared)) return { reason: "project_test_runner_ambiguous" };
    framework = [...declared][0] || "node:test";
  }
  if (framework === "jest") return jestTestRunner(root, relative, manifest, scripts);
  if (framework === "vitest") {
    const variants = [];
    for (const script of scripts.split("\n").filter((value) => /\bvitest\b/u.test(value))) {
      let words;
      try { words = parseCommandArguments(script); } catch { continue; }
      // npx is syntax here, never executed: only the installed owning package's
      // API can be selected below. Unrelated wrapper/coverage scripts must not
      // suppress an otherwise unambiguous direct test declaration.
      if (words[0] === "npx") words.shift();
      if (words[0] !== "vitest" || words.some((word) => /[;&|]/u.test(word))) continue;
      const options = [];
      const filters = [];
      let unsupported = false;
      for (let index = 1; index < words.length; index++) {
        const word = words[index];
        if (["run", "watch", "--run", "--watch", "--coverage", "--coverage=true", "--coverage=false"].includes(word)) continue;
        if (!word.startsWith("-")) { filters.push(word); continue; }
        const [option, value] = word.split("=", 2);
        if (!Object.hasOwn(VITEST_SELECTION_OPTIONS, option)) { unsupported = true; break; }
        options.push(word);
        if (VITEST_SELECTION_OPTIONS[option] && value == null) {
          if (!words[index + 1] || words[index + 1].startsWith("-")) { unsupported = true; break; }
          options.push(words[++index]);
        }
      }
      if (unsupported) continue;
      const local = path.relative(path.dirname(manifest), path.join(root, relative)).replaceAll("\\", "/");
      if (filters.length === 0 || filters.some((filter) => local.includes(filter) || path.matchesGlob(local, filter))) variants.push(options);
    }
    const options = [...new Set(variants.map((variant) => JSON.stringify(variant)))];
    if (options.length > 1) return { reason: "project_test_runner_ambiguous" };
    if (scripts.includes("vitest") && variants.length === 0) return { reason: "project_test_runner_requires_declared_command" };
    try {
      const api = require.resolve("vitest/node");
      if (!fs.statSync(api).isFile()) return { reason: "test_dependency_unavailable" };
      const cwd = path.dirname(manifest);
      return {
        runner: "vitest", executable: "node", cwd,
        args: [fileURLToPath(new URL("./vitest-file-runner.js", import.meta.url)), api,
          path.resolve(root, relative), ...(options.length ? JSON.parse(options[0]) : []), "--root", cwd],
      };
    } catch { return { reason: "test_dependency_unavailable" }; }
  }
  if (framework !== "node:test") return { reason: "project_test_runner_requires_declared_command" };
  const jsx = /\.[jt]sx$/u.test(relative);
  const typed = /\.[cm]?ts$/u.test(relative);
  const usesTsx = /\btsx\b/u.test(scripts);
  if (jsx || (typed && usesTsx)) {
    try {
      return { runner: "node_test", executable: "node", args: [require.resolve("tsx/cli"), "--test", relative] };
    } catch { return { reason: "typescript_test_loader_unavailable" }; }
  }
  return { runner: "node_test", executable: "node", args: [...(typed ? ["--experimental-strip-types"] : []), "--test", relative] };
}
