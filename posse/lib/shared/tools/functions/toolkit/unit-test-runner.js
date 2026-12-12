import { testRunner } from "../../../../domains/testing/classes/TestRunnerClient.js";
import { applyPythonVenvEnv } from "../../../../domains/runtime/functions/paths.js";
import { resolveArchivedTest, runnerArchiveBinary } from "../../../../domains/environments/functions/runner-archive.js";
import { nodeToolEnvironment } from "../../../../domains/environments/functions/node-package-manager-runtime.js";
import { JEST_RUNNER_ERROR_REASON, SKIP_DIRS, TEST_HELPER_DIRS, MAX_OUTPUT_CHARS, MAX_SOURCE_SNIFF_BYTES, DEFAULT_TIMEOUT_MS, PHPUNIT_CONFIG_NAMES, OUTCOME_STATUS } from "../../../../catalog/unit-test-runner.js";
import { browserLaunchFailuresExplainTestOutput, missingDeclaredNodeDependency, missingJestTransformDependency } from "./node-test-failure.js";
import { javascriptTestRunner, nodeTestDefaultSelects, nodeTestRunnerSelects } from "./javascript-test-runner.js";
import { declaredPythonTestRunner, repositoryUsesPytest, UNITTEST_DEFAULTS, unittestInvocation, unittestSelects } from "./python-test-runner.js";
import { readRepositoryVerificationConfig } from "../../../../domains/verification/functions/verification-plan.js";
import { fileURLToPath } from "node:url";
import { spawn } from "child_process";
import { SpawnedProcessTerminator } from "../../../platform/classes/SpawnedProcessTerminator.js";
import fs from "fs";
import { NodeTestEvidence } from "../../classes/NodeTestEvidence.js";
import path from "path";
import { TEST_SUBPROCESS_ENV_KEYS } from "../../../../catalog/process.js";
import { TEST_DIRECTORY_NAME_PATTERN } from "../../../../catalog/verification.js";
import { filterProcessEnv } from "../../../platform/functions/process-env.js";
import { testExecutionCounts } from "./test-output-counts.js";
import { pythonExecutable, repositoryTestRunner } from "./repository-test-runner.js";
import { gitExec } from "../../../../domains/git/functions/utils.js";
import { protectedMutablePathReason, isSensitiveEnvRepoPath } from "../../../../domains/runtime/functions/protected-paths.js";
import { resolvePhpUnitInvocation } from "../../../../domains/environments/functions/phpunit-runtime.js";








const ADAPTERS = Object.freeze({
  ".cjs": { language: "javascript", runner: "node_test", executable: () => "node", argv: (relative) => ["--test", relative] },
  ".js": { language: "javascript", runner: "node_test", executable: () => "node", argv: (relative) => ["--test", relative] },
  ".mjs": { language: "javascript", runner: "node_test", executable: () => "node", argv: (relative) => ["--test", relative] },
  ".cts": { language: "typescript", runner: "node_test", executable: () => "node", argv: (relative) => ["--experimental-strip-types", "--test", relative] },
  ".mts": { language: "typescript", runner: "node_test", executable: () => "node", argv: (relative) => ["--experimental-strip-types", "--test", relative] },
  ".jsx": { language: "javascript", executable: () => "node" },
  ".tsx": { language: "typescript", executable: () => "node" },
  ".ts": { language: "typescript", runner: "node_test", executable: () => "node", argv: (relative) => ["--experimental-strip-types", "--test", relative] },
  // Python and PHP files are not self-running: the runner is chosen per file.
  ".py": { language: "python", executable: pythonExecutable, resolve: pythonRunner },
  ".php": { language: "php", executable: () => "php", resolve: phpRunner },
  ".rb": { language: "ruby", runner: "ruby", executable: () => "ruby", argv: (relative) => [relative] },
  ".go": {
    language: "go",
    runner: "go_test",
    executable: () => "go",
    argv: (relative) => ["test", `./${path.posix.dirname(relative)}`],
  },
  ".rs": {
    language: "rust",
    runner: "cargo_test",
    executable: () => "cargo",
    argv: (relative) => ["test", "--test", path.posix.basename(relative, ".rs")],
  },
});

function nodeBootstrapFailure(invocation, output, root, executionCounts = null) {
  if (invocation.runner !== "node_test" && invocation.runner !== "vitest" && invocation.runner !== "jest"
    && !(invocation.runner === "repository_script" && invocation.executable === process.execPath)) return null;
  if (output.includes("Posse Vitest adapter unavailable:")) return "test_loader_resolution_mismatch";
  if (/MISSING DEPENDENCY.*Cannot find dependency/u.test(output)) return "test_dependency_unavailable";
  const manifest = root && invocation.path && invocation.runner !== "repository_script"
    ? nearestUpward(root, invocation.path, ["package.json"]) : null;
  const packageRoot = manifest ? path.dirname(path.resolve(root, manifest)) : invocation.cwd || root;
  if (missingDeclaredNodeDependency(output, packageRoot)) return "test_dependency_unavailable";
  if (missingJestTransformDependency(output)) return "test_dependency_unavailable";
  // Vitest imports under node:test fail before collecting any product tests.
  // Keep that runner/bootstrap mismatch out of product-failure remediation.
  if (/Vitest failed to access its internal state/u.test(output)) return "test_loader_resolution_mismatch";
  if (browserLaunchFailuresExplainTestOutput(output, executionCounts)) {
    return "test_browser_unavailable";
  }
  if (/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_UNKNOWN_FILE_EXTENSION/u.test(output)) return "typescript_test_loader_unavailable";
  if (/ERR_MODULE_NOT_FOUND/u.test(output)) {
    const url = /url: ['"](file:[^'"]+)['"]/u.exec(output)?.[1];
    if (url) {
      try {
        const missing = fileURLToPath(url);
        if (!path.extname(missing) && [".ts", ".tsx", ".js"].some((ext) => fs.existsSync(missing + ext))) return "test_loader_resolution_mismatch";
        // NodeNext sources import `./x.js` for `x.ts`; Node's type stripping
        // never maps the specifier to the TypeScript source.
        const stem = missing.replace(/\.[cm]?js$/u, "");
        if (stem !== missing && [".ts", ".tsx", ".mts", ".cts"].some((ext) => fs.existsSync(stem + ext))) return "test_loader_resolution_mismatch";
      } catch { /* malformed diagnostic */ }
    }

  }
  return null;
}

const PYTEST_SOURCE_RE = /^\s*(?:async\s+)?def\s+test\w*\s*\(|^\s*class\s+Test\w*|^\s*(?:import|from)\s+(?:pytest|unittest)\b/m;
const PYTHON_MAIN_RE = /^if\s+__name__\s*==\s*["']__main__["']\s*:/m;
const PHPUNIT_SOURCE_RE = /\bPHPUnit\\/;
const PHP_CLASS_EXTENDS_RE = /\bclass(?:\s+\w+)?\s+extends\s+([\\\w]+)/gi;
// Named class declarations with their modifiers; never `Foo::class` or `new class`.
const PHP_CLASS_DECLARATION_RE = /(?<![:$\w])((?:(?:abstract|final|readonly)\s+)*)class\s+(?!extends\b|implements\b)\w+/gi;

function readSourceHead(absolute) {
  let fd;
  try {
    fd = fs.openSync(absolute, "r");
    const buffer = Buffer.alloc(MAX_SOURCE_SNIFF_BYTES);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

// Nearest of `names` walking from the test file's directory up to the root.
function nearestUpward(root, relative, names) {
  let directory = path.posix.dirname(relative);
  for (;;) {
    for (const name of names) {
      const candidate = directory === "." ? name : `${directory}/${name}`;
      try {
        if (fs.statSync(path.join(root, candidate)).isFile()) return candidate;
      } catch { /* keep walking */ }
    }
    if (directory === "." || !directory) return null;
    directory = path.posix.dirname(directory);
  }
}

const PYTEST_IMPORT_RE = /^\s*(?:import|from)\s+pytest\b/m;
const UNITTEST_SOURCE_RE = /^\s*(?:import|from)\s+unittest\b|^\s*class\s+\w+\s*\([^)]*\bTestCase\b/m;

// A test file runs under the repository's own Python runner. A runner the
// verification registry declares wins. Otherwise a unittest module runs under
// unittest unless the repository uses pytest: a unittest-only repository has
// no pytest to run it with. A file that imports pytest, or a bare
// `def test_x()` unittest cannot collect, needs pytest. A file that only
// guards a __main__ block is a script. Anything else (conftest, helpers) has
// no runner.
function pythonRunner(root, relative, source, options = {}) {
  const python = pythonExecutable();
  const pytest = { runner: "pytest", executable: python, args: ["-m", "pytest", "-q", "-p", "no:cacheprovider", relative] };
  if (PYTEST_IMPORT_RE.test(source)) return pytest;
  const declared = declaredPythonTestRunner(options.registry !== undefined ? options.registry : readRepositoryVerificationConfig(root));
  const unittest = declared?.runner === "unittest" ? declared
    : !declared && UNITTEST_SOURCE_RE.test(source) && !repositoryUsesPytest(root, relative) ? UNITTEST_DEFAULTS : null;
  if (unittest && (UNITTEST_SOURCE_RE.test(source) || unittestSelects(unittest, relative))) {
    return unittestInvocation(root, relative, unittest, python);
  }
  if (PYTEST_SOURCE_RE.test(source)) return pytest;
  if (PYTHON_MAIN_RE.test(source)) return { runner: "python_script", executable: python, args: [relative] };
  if (/^test_.+\.py$|_test\.py$/i.test(path.posix.basename(relative))) return pytest;
  return { reason: "python_runner_unidentified" };
}

function xmlText(value) {
  return String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function xmlAttribute(attributes, name) {
  return new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes || "")?.slice(1).find((value) => value != null) ?? null;
}

// Whether a PHPUnit config's <testsuites> declares this file: an exact
// <file>, or a <directory> holding it whose suffix (default Test.php) and
// prefix the file name carries, with paths relative to the config. An
// <exclude> wins; a glob directory is never guessed at.
function phpUnitConfigDeclares(root, config, relative) {
  let xml;
  try { xml = readSourceHead(path.join(root, config)); } catch { return false; }
  const configDirectory = path.posix.dirname(config);
  const resolve = (value) => {
    const text = xmlText(value).replace(/\\/g, "/");
    if (!text || /[*?[]/.test(text) || path.posix.isAbsolute(text)) return null;
    const joined = path.posix.normalize(configDirectory === "." ? text : `${configDirectory}/${text}`).replace(/\/+$/, "");
    return joined === ".." || joined.startsWith("../") ? null : joined;
  };
  const within = (directory) => directory === "." || relative.startsWith(`${directory}/`);
  const suites = [...xml.matchAll(/<testsuites\b[^>]*>([\s\S]*?)<\/testsuites>/g)].map((match) => match[1]).join("\n");
  if (!suites) return false;
  const excluded = [...suites.matchAll(/<exclude\b[^>]*>([\s\S]*?)<\/exclude>/g)].flatMap((match) => {
    const inner = match[1];
    const nested = [...inner.matchAll(/<(?:directory|file)\b[^>]*>([\s\S]*?)<\/(?:directory|file)>/g)].map((entry) => entry[1]);
    return (nested.length > 0 ? nested : [inner]).map(resolve).filter(Boolean);
  });
  if (excluded.some((entry) => entry === relative || within(entry))) return false;
  const included = suites.replace(/<exclude\b[^>]*>[\s\S]*?<\/exclude>/g, "");
  const name = path.posix.basename(relative);
  if ([...included.matchAll(/<file\b[^>]*>([\s\S]*?)<\/file>/g)].some((match) => resolve(match[1]) === relative)) return true;
  return [...included.matchAll(/<directory\b([^>]*)>([\s\S]*?)<\/directory>/g)].some((match) => {
    const directory = resolve(match[2]);
    if (!directory || !within(directory)) return false;
    const suffix = xmlAttribute(match[1], "suffix") ?? "Test.php";
    const prefix = xmlAttribute(match[1], "prefix") ?? "";
    return name.endsWith(suffix) && name.startsWith(prefix);
  });
}

function phpSourceCode(source) {
  return source.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/g, " ")
    .replace(/<\?(?:php\b|=)?|\?>/gi, ";");
}

function hasTopLevelPhpAssertion(code) {
  // Do not infer an entry point from strings, comments, or assertion methods
  // inside a class/function. Unhandled heredocs stay conservative.
  if (code.includes("<<<") || /\bfunction\s+test\w*\s*\(/i.test(code)) return false;
  let depth = 0;
  let topLevel = "";
  for (const character of code) {
    if (character === "{") depth++;
    if (depth === 0) topLevel += character;
    if (character === "}") {
      depth--;
      if (depth < 0) return false;
      if (depth === 0) topLevel += ";";
    }
  }
  return depth === 0 && /(?:^|;)\s*\\?assert\s*\(/i.test(topLevel);
}

// A PHPUnit class only defines a class; `php <file>` runs nothing (or dies on
// the missing base class). Custom bases need a declared runner unless the
// file positively identifies its own standalone assertion entry point.
function phpRunner(root, relative, source, options = {}) {
  const localPhpunit = nearestUpward(root, relative, ["vendor/bin/phpunit"]);
  const config = nearestUpward(root, relative, PHPUNIT_CONFIG_NAMES);
  const invocation = () => {
    return resolvePhpUnitInvocation({ cwd: root, script: localPhpunit || "vendor/bin/phpunit",
      args: [...(config ? ["-c", config] : []), relative], posseRoot: options.posseRoot })
      || { reason: "phpunit_unavailable" };
  };
  const code = phpSourceCode(source);
  // PHPUnit runs a file only as a concrete test class named for it; a
  // bootstrap, an abstract base TestCase or a trait beside the tests makes
  // it exit 1.
  const concreteClass = [...code.matchAll(PHP_CLASS_DECLARATION_RE)].some((match) => !/\babstract\b/i.test(match[1]));
  const declared = () => Boolean(config && phpUnitConfigDeclares(root, config, relative));
  if (PHPUNIT_SOURCE_RE.test(source)) {
    return concreteClass && (path.posix.basename(relative).endsWith("Test.php") || declared())
      ? invocation() : { reason: "php_runner_unidentified" };
  }
  const bases = [...code.matchAll(PHP_CLASS_EXTENDS_RE)].map((match) => match[1]);
  if (bases.length > 0 && declared()) {
    return concreteClass ? invocation() : { reason: "php_runner_unidentified" };
  }
  if (bases.length > 0 && (bases.some((base) => /(?:TestCase|TestBase|BaseTest)$/i.test(base))
    || !hasTopLevelPhpAssertion(code))) return { reason: "php_runner_unidentified" };
  return { runner: "php_script", executable: "php", args: [relative] };
}

function isTestDirectoryName(name) {
  return TEST_DIRECTORY_NAME_PATTERN.test(String(name || ""));
}

function commandAvailable(executable) {
  if (path.isAbsolute(executable)) {
    try {
      fs.accessSync(executable, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const extensions = process.platform === "win32"
    ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  return String(process.env.PATH || "").split(path.delimiter).some((directory) => extensions.some((extension) => {
    const candidate = path.join(directory, process.platform === "win32" ? `${executable}${extension}` : executable);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }));
}

const NODE_TEST_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"]);

// A file under a test directory is a test only if the runner that runs it
// selects it by its own rules: Node's built-in runner by its globs, unittest
// by its discovery pattern. A helper beside the tests (`tests/helpers.ts`)
// is never run as a test file. Files of other runners are all kept.
function runnerSelectsTestDirectoryFile(root, relative, absolute, registry) {
  const extension = path.extname(relative).toLowerCase();
  if (!NODE_TEST_EXTENSIONS.has(extension) && extension !== ".py") return true;
  if (repositoryTestRunner(root, relative, registry())) return true;
  if (extension === ".py") {
    const runner = pythonRunner(root, relative, readSourceHead(absolute), { registry: registry() });
    if (runner.runner === "unittest") return unittestSelects(runner.spec, relative);
    // A declared unittest suite never runs a file outside its pattern
    // (`tests/__init__.py`), whatever that file holds.
    const declared = runner.runner ? null : declaredPythonTestRunner(registry());
    return declared?.runner !== "unittest" || unittestSelects(declared, relative);
  }
  if (nodeTestDefaultSelects(relative)) return true;
  return javascriptTestRunner(root, relative, readSourceHead(absolute)).runner !== "node_test"
    || nodeTestRunnerSelects(root, relative, registry());
}

function walkTestFiles(root, current, inTestDirectory, output, registry) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      if (inTestDirectory && TEST_HELPER_DIRS.has(entry.name.toLowerCase())) continue;
      walkTestFiles(root, absolute, inTestDirectory || isTestDirectoryName(entry.name), output, registry);
      continue;
    }
    const named = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.name);
    if (!entry.isFile() || (!inTestDirectory && !named)) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (!ADAPTERS[extension]) continue;
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    if (!named && !runnerSelectsTestDirectoryFile(root, relative, absolute, registry)) continue;
    output.push(relative);
  }
}

// Discovery is a snapshot; approved files can be created later in the same
// provider session. Only exact declared files supplement that snapshot.
export function declaredUnitTestPaths(scope = {}) {
  return [...new Set([...(scope.modifyFiles || []), ...(scope.createFiles || [])]
    .map((file) => String(file || "").trim().replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((file) => {
      if (!file || file.includes("\0") || path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
      const parts = file.split("/");
      if (parts.includes("..") || parts.includes(".") || parts.includes("")
        || parts.some((part) => SKIP_DIRS.has(part.toLowerCase()))
        || protectedMutablePathReason(file) || isSensitiveEnvRepoPath(file)) return false;
      return !!ADAPTERS[path.posix.extname(file).toLowerCase()]
        && (parts.slice(0, -1).some(isTestDirectoryName) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file));
    }))];
}

function gitVisiblePaths(root) {
  try {
    const output = gitExec(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], root, {
      trim: false,
      maxBuffer: 16 * 1024 * 1024,
    });
    return new Set(String(output || "").split("\0").filter(Boolean));
  } catch {
    return null;
  }
}

export function discoverUnitTestCapability({ projectDir, scipAvailable = true } = {}) {
  const root = path.resolve(String(projectDir || ""));
  if (!root || !fs.existsSync(root) || !scipAvailable) {
    return Object.freeze({ available: false, reason: !scipAvailable ? "scip_unavailable" : "project_unavailable", files: [], languages: [] });
  }
  const native = testRunner.sync("capability", root);
  if (Array.isArray(native?.files)) return Object.freeze(native);
  const files = [];
  let registry;
  walkTestFiles(root, root, isTestDirectoryName(path.basename(root)), files,
    () => (registry === undefined ? (registry = readRepositoryVerificationConfig(root)) : registry));
  const visible = gitVisiblePaths(root);
  if (visible) {
    for (let index = files.length - 1; index >= 0; index -= 1) {
      if (!visible.has(files[index])) files.splice(index, 1);
    }
  }
  files.sort();
  const adapters = [...new Set(files.map((file) => ADAPTERS[path.extname(file).toLowerCase()].executable()))];
  const missing = adapters.filter((executable) => !commandAvailable(executable));
  const languages = [...new Set(files.map((file) => ADAPTERS[path.extname(file).toLowerCase()].language))].sort();
  return Object.freeze({
    available: files.length > 0 && missing.length < adapters.length,
    reason: files.length === 0 ? "no_unit_tests" : missing.length === adapters.length ? "test_adapter_unavailable" : null,
    files: Object.freeze(files),
    languages: Object.freeze(languages),
    missing_executables: Object.freeze(missing),
    // Without Git's view, ignored and generated test files are not filtered.
    git_visibility: visible ? "filtered" : "unavailable",
  });
}

/**
 * Resolve a discovered or exactly declared test file to its framework. Returns
 * null for invalid paths or files outside both sets. An eligible file
 * with no positively identified runner resolves with `runner: null` and a
 * `reason`, so callers report it as unavailable instead of guessing.
 */
export function resolveUnitTestInvocation(projectDir, requestedPath, capability = null, options = {}) {
  const root = path.resolve(String(projectDir || ""));
  const raw = String(requestedPath || "").trim().replace(/\\/g, "/");
  if (!raw || raw.includes("\0") || path.posix.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) return null;
  const normalized = path.posix.normalize(raw).replace(/^\.\//, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../")) return null;
  const discovered = capability || discoverUnitTestCapability({ projectDir: root });
  if (options.scipAvailable === false || discovered.reason === "scip_unavailable") return null;
  const explicitlyScoped = declaredUnitTestPaths(options.declaredScope).includes(normalized);
  if (!explicitlyScoped && (!discovered.available || !discovered.files.includes(normalized))) return null;
  const absolute = path.resolve(root, normalized);
  let real;
  try {
    if (!fs.statSync(absolute).isFile()) return null;
    // An explicit grant names this file, never a symlink target (even in-tree).
    if (explicitlyScoped) {
      for (let cursor = absolute; cursor !== root; cursor = path.dirname(cursor)) {
        if (fs.lstatSync(cursor).isSymbolicLink()) return null;
      }
    }
    real = fs.realpathSync(absolute);
  } catch { return null; }
  const relativeReal = path.relative(fs.realpathSync(root), real);
  if (!relativeReal || relativeReal === ".." || relativeReal.startsWith(`..${path.sep}`) || path.isAbsolute(relativeReal)) return null;
  const adapter = ADAPTERS[path.extname(normalized).toLowerCase()];
  if (!adapter) return null;
  const registry = readRepositoryVerificationConfig(root);
  let resolved = repositoryTestRunner(root, normalized, registry) || (["javascript", "typescript"].includes(adapter.language)
    ? javascriptTestRunner(root, normalized, readSourceHead(real))
    : adapter.resolve
    ? adapter.resolve(root, normalized, readSourceHead(real), { ...options, registry })
    : { runner: adapter.runner, executable: adapter.executable(), args: adapter.argv(normalized) });
  // An absolute PHPUnit path is the managed PHAR. Recheck its pinned
  // checksum before launch, even if it was replaced after setup.
  if (resolved.runner === "phpunit" && path.isAbsolute(resolved.args[0]) && runnerArchiveBinary(options.posseRoot)) {
    const verified = resolveArchivedTest(root, normalized, options.posseRoot);
    if (verified?.runner !== "phpunit" || verified.args[0] !== resolved.args[0]) {
      resolved = { reason: "phpunit_unavailable" };
    }
  } else if (["test_dependency_unavailable", "typescript_test_loader_unavailable", "phpunit_unavailable"].includes(resolved.reason)
    || resolved.reason === "project_test_runner_requires_declared_command"
    || ["pytest", "unittest", "python_script"].includes(resolved.runner)
    || (resolved.runner === "repository_script" && resolved.args[0]?.endsWith(".py"))) {
    const archived = resolveArchivedTest(root, normalized, options.posseRoot);
    if (resolved.runner) {
      // Keep the approved file, cwd and arguments for declared Python tests.
      if (archived?.runner === resolved.runner && path.isAbsolute(archived.executable)) {
        resolved = { ...resolved, executable: archived.executable };
      }
    } else if (archived && (resolved.reason !== "project_test_runner_requires_declared_command" || archived.runner === "bun")) {
      resolved = archived;
    }
  }
  if (!resolved.runner) {
    return Object.freeze({ path: normalized, language: adapter.language, runner: null, reason: resolved.reason });
  }
  return Object.freeze({
    path: normalized,
    language: adapter.language,
    runner: resolved.runner,
    executable: resolved.executable,
    args: Object.freeze(resolved.args),
    ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
  });
}

function appendBounded(current, chunk) {
  const next = current + String(chunk || "");
  return next.length <= MAX_OUTPUT_CHARS ? next : next.slice(-MAX_OUTPUT_CHARS);
}

// `No module named 'x'` for a top-level module the repository does not
// contain is a missing dependency, not a product failure.
function missingExternalPythonModule(root, output) {
  return [...String(output).matchAll(/ModuleNotFoundError: No module named '([^'.]+)/g)]
    .some((match) => !["", "src"].some((prefix) => {
      const base = prefix ? path.join(root, prefix, match[1]) : path.join(root, match[1]);
      return fs.existsSync(base) || fs.existsSync(`${base}.py`);
    }));
}

function classifyCompletedRun(invocation, { code, stdout, stderr, executionCounts = null }, root) {
  const output = `${stdout}\n${stderr}`;
  const bootstrapFailure = nodeBootstrapFailure(invocation, output, root, executionCounts);
  if (bootstrapFailure) return { outcome: "infrastructure_error", reason: bootstrapFailure };
  const counts = invocation.runner === "node_test" ? executionCounts : testExecutionCounts(output);
  const zeroTests = !!counts && (counts.total === 0 || counts.skipped === counts.total);
  const noTests = { outcome: "unavailable", reason: "no_tests_executed" };
  if (["vitest", "jest"].includes(invocation.runner) && /No test(?: files|s) found/u.test(output)) return noTests;
  switch (invocation.runner) {
    case "jest":
      if (code !== 0 && /Validation Error:|Test environment .* cannot be found|Preset .* not found|Cannot find a root directory|Can.t find a root directory/u.test(output)) {
        return { outcome: "infrastructure_error", reason: JEST_RUNNER_ERROR_REASON };
      }
      if (code !== 0) return { outcome: "product_failed", reason: "tests_failed" };
      if (!counts || zeroTests) return noTests;
      return counts.skipped > 0 ? { outcome: "unavailable", reason: "tests_skipped" } : { outcome: "passed", reason: null };
    case "node_test":
      if (code !== 0) return { outcome: "product_failed", reason: "tests_failed" };
      if (!counts || zeroTests) return noTests;
      if (counts.skipped > 0) return { outcome: "unavailable", reason: "tests_skipped" };
      return { outcome: "passed", reason: null };
    case "repository_script":
      if (code === 0) return zeroTests || !counts ? noTests
        : counts.skipped > 0 ? { outcome: "unavailable", reason: "tests_skipped" } : { outcome: "passed", reason: null };
      return { outcome: "product_failed", reason: "tests_failed" };
    case "pytest":
      if (/No module named pytest\b/.test(output)) return { outcome: "infrastructure_error", reason: "pytest_unavailable" };
      if (code === 5 || (code === 0 && zeroTests)) return noTests;
      if (code === 0) return { outcome: "passed", reason: null };
      if (code === 1) return { outcome: "product_failed", reason: "tests_failed" };
      if (code === 2 && /errors? during collection|ERROR collecting/.test(output)) {
        return missingExternalPythonModule(root, output)
          ? { outcome: "infrastructure_error", reason: "python_dependency_unavailable" }
          : { outcome: "product_failed", reason: "test_collection_failed" };
      }
      // 2 interrupted, 3 internal error, 4 usage error.
      return { outcome: "infrastructure_error", reason: "pytest_runner_error" };
    case "phpunit":
      if (code === 0) return zeroTests || /No tests executed/i.test(output) ? noTests : { outcome: "passed", reason: null };
      // A file that holds no runnable test class (a helper a suite directory
      // declares) ran no tests; it did not fail any.
      if (code === 1 && !(counts?.total > 0) && /\bClass ["']?[\\\w]+["']? (?:cannot|could not) be found in\b|\bClass ["']?[\\\w]+["']? declared in [^\n]+ is abstract\b|\bNo tests executed\b/i.test(output)) {
        return noTests;
      }
      if (code === 1) return { outcome: "product_failed", reason: "tests_failed" };
      // Dying before PHPUnit prints its banner is bootstrap/autoload trouble.
      if (!/PHPUnit \d+\.\d+/.test(output)) return { outcome: "infrastructure_error", reason: "phpunit_bootstrap_failed" };
      // PHPUnit exits 2 both for erroring tests (with a Tests: summary) and
      // for its own configuration/runner errors (without one).
      if (code === 2 && !(counts?.total > 0)) return { outcome: "infrastructure_error", reason: "phpunit_runner_error" };
      return { outcome: "product_failed", reason: "tests_failed" };
    case "php_script":
      if (code === 0) return zeroTests || !stdout.trim() ? noTests : { outcome: "passed", reason: null };
      // A standalone integration script can abort before exercising any code.
      // Recognize explicit prerequisite exceptions, not arbitrary assertion
      // prose or a failed connection (which can itself be a product defect).
      if (/\bUncaught (?:RuntimeException|LogicException):[^\n]*(?:\btest\b|\btesting\b)[^\n]*(?:database|server|socket|service|environment variable)[^\n]*(?:is required|not configured|not available|unavailable)\b/i.test(output)) {
        return { outcome: "infrastructure_error", reason: "test_prerequisite_unavailable" };
      }
      if (/(?:Failed opening required|failed to open stream)[^\n]*vendor[\\/]autoload\.php/i.test(output)) {
        return { outcome: "infrastructure_error", reason: "php_dependency_unavailable" };
      }
      return { outcome: "product_failed", reason: "tests_failed" };
    case "ruby":
      // `ruby file.rb` exits 0 for a file with no self-running tests; only a
      // Minitest or RSpec summary shows that any ran.
      if (code === 0) return !counts || zeroTests ? noTests : { outcome: "passed", reason: null };
      return { outcome: "product_failed", reason: "tests_failed" };
    case "unittest":
      // 5 is Python 3.12's "NO TESTS RAN"; older versions print "Ran 0 tests".
      if (code === 0 || code === 5) return !counts || zeroTests ? noTests : { outcome: "passed", reason: null };
      if (missingExternalPythonModule(root, output)) return { outcome: "infrastructure_error", reason: "python_dependency_unavailable" };
      return { outcome: "product_failed", reason: "tests_failed" };
    case "python_script":
      if (code === 0) return { outcome: "passed", reason: null };
      if (missingExternalPythonModule(root, output)) return { outcome: "infrastructure_error", reason: "python_dependency_unavailable" };
      return { outcome: "product_failed", reason: "tests_failed" };
    default:
      if (code === 0) return zeroTests ? noTests : { outcome: "passed", reason: null };
      return { outcome: "product_failed", reason: "tests_failed" };
  }
}

function unitTestResult(outcome, fields = {}) {
  return {
    ok: outcome === "passed" ? true : ["product_failed", "timed_out"].includes(outcome) ? false : null,
    passed: outcome === "passed" ? true : ["product_failed", "timed_out"].includes(outcome) ? false : null,
    outcome,
    status: OUTCOME_STATUS[outcome],
    ...fields,
  };
}

export async function runUnitTestFile({ projectDir, path: requestedPath, capability = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal: abortSignal = null, posseRoot = undefined, recordedBy = "dev", idleTimeoutMs = null, declaredScope = {}, scipAvailable = true } = {}) {
  abortSignal?.throwIfAborted();
  const invocation = resolveUnitTestInvocation(projectDir, requestedPath, capability, { posseRoot, declaredScope, scipAvailable });
  if (!invocation) {
    return unitTestResult("unavailable", { reason: "unit_test_path_unavailable", path: String(requestedPath || "") });
  }
  if (!invocation.runner) {
    return unitTestResult("unavailable", { reason: invocation.reason, path: invocation.path, language: invocation.language });
  }
  const root = path.resolve(projectDir);
  const native = await testRunner.call("run", root, {
    paths: [invocation.path], timeoutMs, signal: abortSignal, posseRoot, recorded_by: recordedBy, idle_timeout_ms: idleTimeoutMs,
  });
  const row = native?.results?.[0];
  if (row && (row.runner || row.outcome !== "unavailable")) return row;
  const command = [path.basename(invocation.executable), ...invocation.args].join(" ");
  const startedAt = Date.now();
  const result = await new Promise((resolve) => {
    let child;
    let stdout = "";
    let stderr = "";
    const evidence = invocation.runner === "node_test" ? new NodeTestEvidence(root, invocation.path) : null;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timer = null;
    let terminator = null;
    let timedOut = false;
    const finish = (code, signal = null, error = null, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminator?.cancel();
      abortSignal?.removeEventListener("abort", cancel);
      const executionCounts = evidence?.counts() || null;
      evidence?.close();
      const { outcome, reason } = timedOut
        ? { outcome: "timed_out", reason: "test_timed_out" }
        : error
          ? { outcome: "infrastructure_error", reason: error?.code === "ENOENT" ? "test_runner_missing" : "test_runner_spawn_failed" }
          : signal
            ? { outcome: "infrastructure_error", reason: "test_runner_killed" }
            : classifyCompletedRun(invocation, { code, stdout, stderr, executionCounts }, root);
      const combinedStderr = error ? [stderr, error.message || String(error)].filter(Boolean).join("\n") : stderr;
      resolve(unitTestResult(outcome, {
        reason,
        path: invocation.path,
        language: invocation.language,
        runner: invocation.runner,
        execution_scope: invocation.runner === "repository_script" ? "repository_script" : "selected_file",
        selected_path: invocation.path,
        execution_argv: [invocation.executable, ...invocation.args],
        command,
        exit_code: code,
        signal,
        timed_out: timedOut,
        duration_ms: Date.now() - startedAt,
        test_counts: invocation.runner === "node_test" ? executionCounts || { total: 0, skipped: 0 } : testExecutionCounts(`${stdout}\n${stderr}`),
        execution_evidence: invocation.runner === "node_test" ? { registered_tests: executionCounts !== null } : null,
        execution_root: invocation.cwd || root,
        stdout_truncated: stdoutTruncated,
        stderr_truncated: stderrTruncated,
        stdout,
        stderr: combinedStderr,
      }));
    };
    try {
      const args = evidence ? evidence.args(invocation.args) : invocation.args;
      const env = nodeToolEnvironment({ ...filterProcessEnv(process.env, { allowedKeys: TEST_SUBPROCESS_ENV_KEYS }),
        ...evidence?.env() }, { posseRoot });
      if (path.isAbsolute(invocation.executable) && /^python(?:3)?(?:\.exe)?$/iu.test(path.basename(invocation.executable))) {
        const binDir = path.dirname(invocation.executable);
        const runtimeDir = path.dirname(binDir);
        if (fs.existsSync(path.join(runtimeDir, "pyvenv.cfg"))) applyPythonVenvEnv(env, { runtimeDir, binDir });
      }
      child = spawn(invocation.executable, args, {
        cwd: invocation.cwd || root,
        detached: process.platform !== "win32",
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      evidence?.close();
      settled = true;
      resolve(unitTestResult("infrastructure_error", {
        reason: "test_runner_spawn_failed",
        path: invocation.path,
        language: invocation.language,
        runner: invocation.runner,
        execution_scope: invocation.runner === "repository_script" ? "repository_script" : "selected_file",
        selected_path: invocation.path,
        execution_argv: [invocation.executable, ...invocation.args],
        command,
        error: error?.message || String(error),
      }));
      return;
    }
    terminator = new SpawnedProcessTerminator(child, { processGroup: process.platform !== "win32" });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdoutTruncated ||= stdout.length + String(chunk || "").length > MAX_OUTPUT_CHARS;
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrTruncated ||= stderr.length + String(chunk || "").length > MAX_OUTPUT_CHARS;
      stderr = appendBounded(stderr, chunk);
    });
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => {
      terminator.noteClose();
      finish(timedOut ? 124 : code, signal, null, timedOut);
    });
    const terminate = () => {
      if (settled || timedOut) return;
      timedOut = true;
      // Wait for the existing graceful/forced process-tree terminator. A
      // failed cleanup is infrastructure trouble, never a product failure.
      void terminator.terminateAndWait().then(({ confirmed, signal }) => {
        finish(124, signal, confirmed ? null : new Error("Test process termination was not confirmed."), confirmed);
      });
    };
    const cancel = () => terminate();
    timer = setTimeout(terminate, Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    abortSignal?.addEventListener("abort", cancel, { once: true });
    if (abortSignal?.aborted) cancel();
    timer.unref?.();
  });
  abortSignal?.throwIfAborted();
  return result;
}

export async function runUnitTestFiles({ projectDir, paths = [], capability = null, timeoutMs = DEFAULT_TIMEOUT_MS, idleTimeoutMs = null, signal: abortSignal = null } = {}) {
  abortSignal?.throwIfAborted();
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const discovered = capability || discoverUnitTestCapability({ projectDir });
  const results = [];
  const repositoryRuns = new Map();
  for (const testPath of paths) {
    abortSignal?.throwIfAborted();
    const invocation = resolveUnitTestInvocation(projectDir, testPath, discovered);
    const key = invocation?.runner === "repository_script"
      ? JSON.stringify([invocation.executable, invocation.args, invocation.cwd || projectDir]) : null;
    const reused = key && repositoryRuns.has(key);
    let result = (key && repositoryRuns.get(key))
      || (Date.now() >= deadline
        ? unitTestResult("unavailable", { path: testPath, reason: "verification_plan_wall_budget_exhausted", duration_ms: 0 })
        : await runUnitTestFile({ projectDir, path: testPath, capability: discovered,
          timeoutMs: Math.max(1, deadline - Date.now()), idleTimeoutMs, recordedBy: "assessor", signal: abortSignal }));
    // A later file received only the remaining plan budget. Cutting it short
    // does not establish that it would time out with its own full wall.
    if (!reused && results.length > 0 && result.status === "timed_out") {
      result = unitTestResult("unavailable", { ...result, ok: null, passed: null,
        outcome: "unavailable", status: "unavailable", timed_out: false,
        reason: "verification_plan_wall_budget_exhausted" });
    }
    if (key) repositoryRuns.set(key, result);
    results.push({ ...result, path: testPath, selected_path: testPath, ...(reused ? { reused: true, duration_ms: 0 } : {}) });
  }
  // A real failure is the actionable result; otherwise anything that did not
  // run keeps the whole set unverified.
  const failed = results.find((result) => result.ok === false);
  const unavailable = results.find((result) => result.ok == null);
  return {
    ok: failed ? false : unavailable ? null : true,
    passed: failed ? false : unavailable ? null : true,
    status: failed ? failed.status : unavailable ? unavailable.status : "passed",
    reason: failed?.reason || unavailable?.reason || null,
    results,
  };
}

export { classifyCompletedRun as __testClassifyUnitTestRun };
