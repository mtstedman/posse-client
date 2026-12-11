import { missingDeclaredNodeDependency } from "./node-test-failure.js";
import { babelConfigTargets, runBabelConfigCheck } from "./babel-config-check.js";
import { JS_SOURCE_EXTENSIONS, PHP_SOURCE_EXTENSIONS, PYTHON_SOURCE_EXTENSIONS, GO_SOURCE_EXTENSIONS, RUST_SOURCE_EXTENSIONS, CPP_SOURCE_EXTENSIONS, RUBY_SOURCE_EXTENSIONS, SHELL_SOURCE_EXTENSIONS, CLANG_SOURCE_EXTENSIONS, SOURCE_EXTENSIONS, MAX_SCOPE_ROOT_FILES, MAX_FAILURES, MAX_OUTPUT_CHARS, MISSING_TOOLING_RE, ESM_SYNTAX_RE } from "../../../../catalog/scoped-verification.js";
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { getPythonToolchainExecutable, resolveManagedPythonRuntimeForProject, resolveManagedPythonTestToolchain } from "../../../../domains/runtime/functions/python-runtime.js";
import { inspectManagedPythonTestToolchain } from "../../../../domains/environments/functions/python-test-toolchain.js";
import { gitCurrentHash } from "../../../../domains/git/functions/utils.js";
import { groupVerificationFiles, packageManagerRun, verificationReadinessManifest } from "./verification-readiness.js";
import { sanitizeAbsolutePathsInText, toRepoRelativePath } from "../../../format/functions/display-paths.js";
import { nodeToolSpawnSpec } from "../../../../domains/environments/functions/node-package-manager-runtime.js";
import { SpawnedProcessTerminator } from "../../../platform/classes/SpawnedProcessTerminator.js";
import { typecheckCommand, cleanTypecheckOutput } from "./typecheck-command.js";
import { compiledTypecheckEntries, runCompiledCheckProcess } from "./compiled-typecheck.js";
import { fileURLToPath } from "node:url";
import { managedBaselineLintInvocation } from "../../../../domains/environments/functions/node-verification-runtime.js";
import { resolvePackageManagerContext } from "../../../../domains/verification/functions/planner-test-command.js";















function currentGitCommit(cwd, gitCurrentHashImpl = gitCurrentHash) {
  try {
    const commit = String(gitCurrentHashImpl(cwd) || "").trim();
    return /^[0-9a-f]{40,64}$/i.test(commit) ? commit.toLowerCase() : null;
  } catch {
    return null;
  }
}

function normalizePathList(cwd, values = []) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const rel = toRepoRelativePath(cwd, value);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function walkFiles(root, { limit = MAX_SCOPE_ROOT_FILES } = {}) {
  const out = [];
  const stack = [root];
  while (stack.length > 0 && out.length < limit) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".posse" || entry.name === ".posse-worktrees" || entry.name === ".posse-test-suites") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out;
}

export function declaredScopeFiles(cwd, scope = {}) {
  const files = normalizePathList(cwd, [
    ...(scope.files || []),
    ...(scope.modifyFiles || []),
    ...(scope.scopedFiles || []),
    ...(scope.createFiles || []),
    ...(scope.deleteFiles || []),
  ]);
  const seen = new Set(files);
  for (const root of normalizePathList(cwd, [
    ...(scope.roots || []),
    ...(scope.createRoots || []),
  ])) {
    if (root === "*") continue;
    const abs = path.resolve(cwd, root);
    for (const full of walkFiles(abs)) {
      const rel = toRepoRelativePath(cwd, full);
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        files.push(rel);
      }
    }
  }
  return files;
}

function existingFiles(cwd, files = []) {
  return files.filter((file) => {
    try {
      return fs.statSync(path.join(cwd, file)).isFile();
    } catch {
      return false;
    }
  });
}

function lintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function jsLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => JS_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function phpLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => PHP_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function pythonLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => PYTHON_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function goLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => GO_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function rustLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => RUST_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function clangLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => CLANG_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function rubyLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => RUBY_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function shellLintableFiles(cwd, files = []) {
  return existingFiles(cwd, files)
    .filter((file) => SHELL_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()));
}

function compact(value, max = MAX_OUTPUT_CHARS) {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n... (truncated ${text.length - max} chars)`;
}

function runProcess(command, args, cwd, { timeoutMs = 120000, input = undefined, env: extraEnv = {} } = {}) {
  const startedAt = Date.now();
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const spawnSpec = nodeToolSpawnSpec(command, args, { env });
  const result = spawnSync(spawnSpec.command, spawnSpec.args, {
    cwd,
    env: spawnSpec.env,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments === true,
    ...(input === undefined ? {} : { input }),
  });
  return {
    command: [command, ...args].join(" "),
    // A child killed by a signal (a heap-OOM abort, a kernel OOM kill) has no
    // status and no spawn error. It did not complete, so it must not pass.
    exitCode: result.status ?? 1,
    signal: result.signal || null,
    timedOut: result.error?.code === "ETIMEDOUT",
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error?.message || null,
    durationMs: Date.now() - startedAt,
  };
}

function exitDescription(result) {
  return result.signal ? `terminated by ${result.signal}` : `exited ${result.exitCode}`;
}

function signalReason(name, result) {
  return result.signal ? { reason: `${name} ${exitDescription(result)}` } : {};
}

function eslintBin(cwd) {
  const bin = path.join(cwd, "node_modules", "eslint", "bin", "eslint.js");
  return fs.existsSync(bin) ? bin : null;
}

function hasProjectLintConfig(cwd) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts", ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml", ".eslintrc.yaml"].some((name) => fs.existsSync(path.join(dir, name)))) return true;
    try { if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).eslintConfig) return true; } catch { /* no manifest */ }
    if (path.dirname(dir) === dir) return false;
  }
}

function sharedLintRoot(cwd, targets) {
  let root = path.resolve(cwd);
  const outside = (file) => {
    const relative = path.relative(root, path.resolve(cwd, file));
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };
  while (targets.some(outside) && path.dirname(root) !== root) root = path.dirname(root);
  return root;
}

function packageScript(cwd, name) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    return typeof pkg?.scripts?.[name] === "string" ? pkg.scripts[name] : null;
  } catch {
    return null;
  }
}

function commandUnavailable(result) {
  return !!result.error && /ENOENT|not found/i.test(result.error);
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function pythonCommandCandidates(cwd) {
  const candidates = [];
  const managedRuntime = resolveManagedPythonRuntimeForProject({ projectDir: cwd });
  if (managedRuntime?.ready && managedRuntime.python) {
    candidates.push({ command: managedRuntime.python, args: [], display: managedRuntime.python });
  }
  const sharedRuntime = inspectManagedPythonTestToolchain();
  if (sharedRuntime.ready) {
    const python = resolveManagedPythonTestToolchain().python;
    candidates.push({ command: python, args: [], display: python });
  }

  const localVenvs = process.platform === "win32"
    ? [path.join(cwd, ".venv", "Scripts", "python.exe"), path.join(cwd, "venv", "Scripts", "python.exe")]
    : [path.join(cwd, ".venv", "bin", "python"), path.join(cwd, "venv", "bin", "python")];
  for (const python of localVenvs) {
    if (fileExists(python)) candidates.push({ command: python, args: [], display: python });
  }

  if (process.platform === "win32") {
    candidates.push(
      { command: "python", args: [], display: "python" },
      { command: "py", args: ["-3"], display: "py -3" },
      { command: "python3", args: [], display: "python3" },
    );
  } else {
    candidates.push(
      { command: "python3", args: [], display: "python3" },
      { command: "python", args: [], display: "python" },
    );
  }

  const toolchainPython = getPythonToolchainExecutable();
  if (fileExists(toolchainPython)) {
    candidates.push({ command: toolchainPython, args: [], display: toolchainPython });
  }

  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = `${candidate.command}\0${candidate.args.join("\0")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolvePythonCommand(cwd) {
  const probe = "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)";
  for (const candidate of pythonCommandCandidates(cwd)) {
    const result = runProcess(candidate.command, [...candidate.args, "-c", probe], cwd, { timeoutMs: 30000 });
    if (result.exitCode === 0) return candidate;
  }
  return null;
}

function parseEslintFindings(stdout, stderr, cwd) {
  let parsed = null;
  try { parsed = JSON.parse(stdout || "[]"); } catch { parsed = null; }
  if (!Array.isArray(parsed)) {
    return [{
      file: null,
      line: null,
      column: null,
      rule: null,
      message: compact(stderr || stdout || "eslint failed"),
      severity: "error",
    }];
  }
  const findings = [];
  for (const fileResult of parsed) {
    const rel = fileResult.filePath ? toRepoRelativePath(cwd, fileResult.filePath) || fileResult.filePath.replace(/\\/g, "/") : null;
    for (const msg of fileResult.messages || []) {
      if (findings.length >= MAX_FAILURES) break;
      findings.push({
        file: rel,
        line: msg.line || null,
        column: msg.column || null,
        rule: msg.ruleId || null,
        message: String(msg.message || "").trim(),
        severity: msg.severity === 2 ? "error" : "warning",
      });
    }
  }
  return findings;
}


function missingToolingReason(result, cwd) {
  const text = `${result?.stderr || ""}\n${result?.stdout || ""}\n${result?.error || ""}`;
  const match = text.match(MISSING_TOOLING_RE);
  if (match) return `dependency_unavailable: ${compact(match[0].trim(), 200)}`;
  const dependency = missingDeclaredNodeDependency(text, cwd);
  return dependency ? `dependency_unavailable: declared package ${dependency} is not installed` : null;
}


// `node --check` on an ambiguous `.js` file (no "type" in the nearest
// package.json) exits 0 without reporting syntax errors once the source uses
// import/export (Node 22-24 module-syntax detection), so a broken ES module
// passed lint. Re-check such files explicitly as modules.
function nodeSyntaxCheck(cwd, file) {
  const syntax = runProcess(process.execPath, ["--check", file], cwd);
  if (syntax.exitCode !== 0 || path.extname(file).toLowerCase() !== ".js") return syntax;
  let source;
  try {
    source = fs.readFileSync(path.resolve(cwd, file), "utf8");
  } catch {
    return syntax;
  }
  if (!ESM_SYNTAX_RE.test(source)) return syntax;
  const moduleSyntax = runProcess(process.execPath, ["--input-type=module", "--check"], cwd, { input: source });
  return {
    ...moduleSyntax,
    command: `${process.execPath} --input-type=module --check < ${file}`,
    stdout: moduleSyntax.stdout.replaceAll("[stdin]", file),
    stderr: moduleSyntax.stderr.replaceAll("[stdin]", file),
    durationMs: syntax.durationMs + moduleSyntax.durationMs,
  };
}

function runScopedJsLint(cwd, targets, { typecheckFallback = null } = {}) {
  if (targets.length === 0) {
    return { name: "eslint", status: "skipped", reason: "no JS/TS lintable scoped files", targets: [] };
  }
  const eslint = eslintBin(cwd);
  const lintScript = packageScript(cwd, "lint");
  const projectConfig = hasProjectLintConfig(cwd);
  const delegated = lintScript && !projectConfig ? resolvePackageManagerContext(lintScript, cwd) : null;
  const delegatedRoot = delegated?.ok ? path.dirname(delegated.importer) : null;
  const delegatesElsewhere = delegatedRoot && delegatedRoot !== path.resolve(cwd)
    && targets.every((file) => {
      const relative = path.relative(delegatedRoot, path.resolve(cwd, file));
      return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    });
  // A root script forwarding to one workspace does not own root-level files.
  // Check those with managed baseline rules, not that workspace's whole tree.
  const plainEslint = !lintScript || delegatesElsewhere || /^eslint(?:\s+\.)?$/u.test(lintScript.trim());
  const managed = plainEslint && (!projectConfig || !eslint)
    ? managedBaselineLintInvocation({ projectConfigRoot: projectConfig ? cwd : null }) : null;
  const packageManager = (() => {
    const group = groupVerificationFiles(cwd, targets)[0];
    return group?.package_manager_ready ? group.package_manager : null;
  })();
  if (!managed && !eslint && (!lintScript || !packageManager)) {
    const onlyTypeScript = targets.every((file) => [".ts", ".tsx"].includes(path.extname(file).toLowerCase()));
    if (onlyTypeScript && typecheckFallback?.status === "passed") {
      return {
        name: "typescript-typecheck",
        status: "passed",
        reason: "TypeScript syntax covered by the passing project typecheck",
        targets,
        command: typecheckFallback.command || null,
        durationMs: 0,
        failures: [],
      };
    }
    const syntaxTargets = targets.filter((file) => [".js", ".mjs", ".cjs"].includes(path.extname(file).toLowerCase()));
    const unsupportedTargets = targets.filter((file) => !syntaxTargets.includes(file));
    const failures = [];
    let durationMs = 0;
    for (const file of syntaxTargets) {
      const syntax = nodeSyntaxCheck(cwd, file);
      durationMs += syntax.durationMs;
      if (syntax.exitCode !== 0) {
        failures.push(parseGenericLintFinding({
          result: syntax,
          cwd,
          file,
          rule: "node --check",
          fallback: "JavaScript syntax check failed",
        }));
      }
    }
    return {
      name: "javascript-syntax",
      status: failures.length > 0
        ? "failed"
        : (unsupportedTargets.length > 0 || syntaxTargets.length === 0 ? "unavailable" : "passed"),
      reason: unsupportedTargets.length > 0
        ? `eslint unavailable and node --check cannot verify: ${unsupportedTargets.join(", ")}`
        : (syntaxTargets.length === 0 ? "no runnable JavaScript syntax adapter" : null),
      targets,
      command: syntaxTargets.length > 0 ? "node --check <scoped javascript files>" : null,
      durationMs,
      failures,
    };
  }
  const invocation = packageManager
    ? packageManagerRun(packageManager, "lint", ["--format", "json", ...targets.map((file) => path.resolve(cwd, file))])
    : null;
  const result = managed
    ? runProcess(process.execPath, [managed.eslint,
        ...(!projectConfig ? ["--no-config-lookup", "--no-inline-config", "--config", fileURLToPath(new URL("../../../../domains/environments/functions/node-baseline-eslint.config.js", import.meta.url))] : []),
        "--format", "json", ...targets.map((file) => path.resolve(cwd, file))],
      projectConfig ? cwd : sharedLintRoot(cwd, targets), { env: { POSSE_NODE_VERIFICATION_ROOT: managed.root } })
    : eslint
    ? runProcess(process.execPath, [eslint, "--format", "json", ...targets], cwd)
    : runProcess(invocation.command, invocation.args, cwd);
  const missingTooling = result.exitCode !== 0
    ? missingToolingReason(result, cwd) || (managed && /Cannot find (?:package|module)|ERR_MODULE_NOT_FOUND/u.test(result.stderr) ? "dependency_unavailable: project ESLint configuration dependency is not installed" : null)
    : null;
  if (missingTooling) {
    return {
      name: "eslint",
      status: "unavailable",
      reason: missingTooling,
      dependency_unavailable: true,
      targets,
      command: result.command,
      durationMs: result.durationMs,
      failures: [],
    };
  }
  if (result.exitCode !== 0 && /No files matching the pattern|couldn.t find an eslint\.config|Invalid option|Invalid CLI option/i.test(`${result.stdout}\n${result.stderr}`)) {
    return { name: "eslint", status: "unavailable", targets, command: result.command,
      reason: `lint_invocation_invalid: ${compact(result.stderr || result.stdout)}`,
      durationMs: result.durationMs, failures: [] };
  }
  const findings = parseEslintFindings(result.stdout, result.stderr, cwd)
    .filter((finding) => finding.severity === "error");
  return {
    name: "eslint",
    ...(managed ? { tool_source: "managed", reason: projectConfig ? "project rules with Posse-managed ESLint" : "Posse baseline defect rules" } : {}),
    status: result.exitCode === 0 && findings.length === 0 ? "passed" : "failed",
    ...signalReason("eslint", result),
    targets,
    command: result.command,
    durationMs: result.durationMs,
    failures: findings,
    output: result.exitCode === 0 ? null : compact(result.stderr || result.stdout || result.error || `eslint ${exitDescription(result)}`),
  };
}

function parsePythonLintFinding(result, cwd, file) {
  const text = compact(`${result.stdout}\n${result.stderr}`) || result.error || `python AST parse ${exitDescription(result)}`;
  const lineMatch = text.match(/\bFile\s+"[^"]+",\s+line\s+(\d+)\b/i);
  const errorMatch = text.match(/\b(?:SyntaxError|IndentationError|TabError):\s*([^\n]+)/i);
  return {
    file: toRepoRelativePath(cwd, file) || file,
    line: lineMatch ? Number(lineMatch[1]) : null,
    column: null,
    rule: "python ast.parse",
    message: errorMatch ? errorMatch[0].trim() : text,
    severity: "error",
  };
}

function runScopedPythonLint(cwd, targets) {
  if (targets.length === 0) {
    return { name: "python-lint", status: "skipped", reason: "no Python syntax scoped files", targets: [] };
  }

  const python = resolvePythonCommand(cwd);
  if (!python) {
    return {
      name: "python-lint",
      status: "unavailable",
      reason: "python executable not available",
      targets,
    };
  }

  const failures = [];
  let unavailable = false;
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess(
      python.command,
      [...python.args, "-c", "import ast,pathlib,sys; ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'), filename=sys.argv[1])", file],
      cwd,
    );
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      unavailable = true;
      break;
    }
    if (result.exitCode !== 0) {
      failures.push(parsePythonLintFinding(result, cwd, file));
      if (failures.length >= MAX_FAILURES) break;
    }
  }

  if (unavailable) {
    return {
      name: "python-lint",
      status: "unavailable",
      reason: "python executable not available",
      targets,
      durationMs,
    };
  }

  return {
    name: "python-lint",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `${python.display} -c ast.parse ${targets.length === 1 ? targets[0] : "<scoped python files>"}`,
    durationMs,
    failures,
  };
}

function parseGenericLintFinding({ result, cwd, file, rule, fallback }) {
  const text = compact(`${result.stdout}\n${result.stderr}`) || result.error || `${rule} ${exitDescription(result)}`;
  const lineMatch = text.match(/(?:^|\b)(?:line\s+)?(\d+)(?::\d+)?(?::|\b)/i);
  return {
    file: toRepoRelativePath(cwd, file) || file,
    line: lineMatch ? Number(lineMatch[1]) : null,
    column: null,
    rule,
    message: text || fallback,
    severity: "error",
  };
}

function runScopedGoLint(cwd, targets) {
  if (targets.length === 0) {
    return { name: "go-lint", status: "skipped", reason: "no Go lintable scoped files", targets: [] };
  }

  const failures = [];
  let unavailable = false;
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess("gofmt", ["-e", "-l", file], cwd);
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      unavailable = true;
      break;
    }
    if (result.exitCode !== 0) {
      failures.push(parseGenericLintFinding({
        result,
        cwd,
        file,
        rule: "gofmt -e",
        fallback: "Go syntax check failed",
      }));
      if (failures.length >= MAX_FAILURES) break;
    }
  }

  if (unavailable) {
    return {
      name: "go-lint",
      status: "unavailable",
      reason: "gofmt executable not available",
      targets,
      durationMs,
    };
  }

  return {
    name: "go-lint",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `gofmt -e -l ${targets.length === 1 ? targets[0] : "<scoped go files>"}`,
    durationMs,
    failures,
  };
}

function runScopedRustLint(cwd, targets) {
  if (targets.length === 0) {
    return { name: "rust-lint", status: "skipped", reason: "no Rust lintable scoped files", targets: [] };
  }

  const failures = [];
  let unavailable = false;
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess("rustfmt", ["--check", "--edition", "2021", file], cwd);
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      unavailable = true;
      break;
    }
    if (result.exitCode !== 0) {
      failures.push(parseGenericLintFinding({
        result,
        cwd,
        file,
        rule: "rustfmt --check",
        fallback: "Rust syntax/format check failed",
      }));
      if (failures.length >= MAX_FAILURES) break;
    }
  }

  if (unavailable) {
    return {
      name: "rust-lint",
      status: "unavailable",
      reason: "rustfmt executable not available",
      targets,
      durationMs,
    };
  }

  return {
    name: "rust-lint",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `rustfmt --check ${targets.length === 1 ? targets[0] : "<scoped rust files>"}`,
    durationMs,
    failures,
  };
}

function clangCommandsForFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (CPP_SOURCE_EXTENSIONS.has(ext)) {
    const args = ext === ".hh" || ext === ".hpp" || ext === ".hxx"
      ? ["-x", "c++-header", "-fsyntax-only", file]
      : ["-fsyntax-only", file];
    return [
      { command: "clang++", args, display: "clang++ -fsyntax-only" },
      { command: "g++", args, display: "g++ -fsyntax-only" },
      { command: "c++", args, display: "c++ -fsyntax-only" },
    ];
  }
  const args = ext === ".h"
    ? ["-x", "c-header", "-fsyntax-only", file]
    : ["-fsyntax-only", file];
  return [
    { command: "clang", args, display: "clang -fsyntax-only" },
    { command: "gcc", args, display: "gcc -fsyntax-only" },
    { command: "cc", args, display: "cc -fsyntax-only" },
  ];
}

function runFirstAvailableSyntaxCommand(cwd, candidates) {
  let unavailable = true;
  let lastResult = null;
  let used = null;
  for (const candidate of candidates) {
    const result = runProcess(candidate.command, candidate.args, cwd);
    if (commandUnavailable(result)) {
      lastResult = result;
      continue;
    }
    unavailable = false;
    lastResult = result;
    used = candidate;
    break;
  }
  return { unavailable, result: lastResult, used };
}

function runScopedClangLint(cwd, targets) {
  if (targets.length === 0) {
    return { name: "clang-lint", status: "skipped", reason: "no C/C++ lintable scoped files", targets: [] };
  }

  const failures = [];
  let unavailable = false;
  let durationMs = 0;
  const usedCommands = new Set();
  for (const file of targets) {
    const probe = runFirstAvailableSyntaxCommand(cwd, clangCommandsForFile(file));
    const result = probe.result;
    durationMs += result?.durationMs || 0;
    if (probe.unavailable) {
      unavailable = true;
      break;
    }
    if (probe.used?.display) usedCommands.add(probe.used.display);
    if (result?.exitCode !== 0) {
      failures.push(parseGenericLintFinding({
        result,
        cwd,
        file,
        rule: probe.used?.display || "C/C++ syntax check",
        fallback: "C/C++ syntax check failed",
      }));
      if (failures.length >= MAX_FAILURES) break;
    }
  }

  if (unavailable) {
    return {
      name: "clang-lint",
      status: "unavailable",
      reason: "clang/gcc executable not available",
      targets,
      durationMs,
    };
  }

  return {
    name: "clang-lint",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: usedCommands.size > 0 ? [...usedCommands].join(" && ") : "clang/gcc -fsyntax-only",
    durationMs,
    failures,
  };
}

function parsePhpLintFinding(result, cwd, file) {
  const text = compact(`${result.stdout}\n${result.stderr}`) || result.error
    || (result.signal ? `php -l terminated by ${result.signal}` : `php -l exited ${result.exitCode}`);
  const lineMatch = text.match(/\bon\s+line\s+(\d+)\b/i);
  return {
    file: toRepoRelativePath(cwd, file) || file,
    line: lineMatch ? Number(lineMatch[1]) : null,
    column: null,
    rule: "php -l",
    message: text.replace(/\n?Errors parsing .+$/i, "").trim() || "PHP syntax check failed",
    severity: "error",
  };
}

function runScopedPhpLint(cwd, targets) {
  if (targets.length === 0) {
    return { name: "php-lint", status: "skipped", reason: "no PHP lintable scoped files", targets: [] };
  }

  const failures = [];
  let unavailable = null;
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess("php", ["-l", file], cwd);
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      unavailable = "php executable not available";
      break;
    }
    if (result.exitCode !== 0 || result.signal || result.error || result.timedOut) {
      // A runtime/extension startup failure can repeat on every source file.
      // Confirm it on valid stdin with the same executable, configuration,
      // environment and cwd before attributing it to the edited PHP source.
      // Do not use -n: that would hide the broken configuration we must report.
      const probe = runProcess("php", ["-l"], cwd, { input: "<?php\n", timeoutMs: 5000 });
      durationMs += probe.durationMs;
      if (probe.exitCode !== 0 || probe.signal || probe.error || probe.timedOut) {
        const detail = compact(`${probe.stdout}\n${probe.stderr}`, 1000) || probe.error
          || (probe.signal ? `signal ${probe.signal}` : `exit ${probe.exitCode}`);
        unavailable = `PHP runtime could not lint valid input (${detail}). Check php -v and php --ini, repair PHP or run posse doctor, then retry verification.`;
        break;
      }
      failures.push(parsePhpLintFinding(result, cwd, file));
      if (failures.length >= MAX_FAILURES) break;
    }
  }

  if (unavailable) {
    return {
      name: "php-lint",
      // An outage on a later file must not erase an earlier verified defect.
      status: failures.length > 0 ? "failed" : "unavailable",
      reason: unavailable,
      command: "php -l",
      targets,
      durationMs,
      failures,
    };
  }

  return {
    name: "php-lint",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `php -l ${targets.length === 1 ? targets[0] : "<scoped php files>"}`,
    durationMs,
    failures,
  };
}

function runScopedRubySyntax(cwd, targets) {
  if (targets.length === 0) {
    return { name: "ruby-syntax", status: "skipped", reason: "no Ruby syntax scoped files", targets: [] };
  }
  const failures = [];
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess("ruby", ["-c", file], cwd);
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      return {
        name: "ruby-syntax",
        status: "unavailable",
        reason: "ruby executable not available",
        targets,
        durationMs,
      };
    }
    if (result.exitCode !== 0) {
      failures.push(parseGenericLintFinding({
        result,
        cwd,
        file,
        rule: "ruby -c",
        fallback: "Ruby syntax check failed",
      }));
    }
  }
  return {
    name: "ruby-syntax",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `ruby -c ${targets.length === 1 ? targets[0] : "<scoped ruby files>"}`,
    durationMs,
    failures,
  };
}

function runScopedShellSyntax(cwd, targets) {
  if (targets.length === 0) {
    return { name: "shell-syntax", status: "skipped", reason: "no shell syntax scoped files", targets: [] };
  }
  const failures = [];
  let durationMs = 0;
  for (const file of targets) {
    const result = runProcess("bash", ["-n", file], cwd);
    durationMs += result.durationMs;
    if (commandUnavailable(result)) {
      return {
        name: "shell-syntax",
        status: "unavailable",
        reason: "bash executable not available",
        targets,
        durationMs,
      };
    }
    if (result.exitCode !== 0) {
      failures.push(parseGenericLintFinding({
        result,
        cwd,
        file,
        rule: "bash -n",
        fallback: "Shell syntax check failed",
      }));
    }
  }
  return {
    name: "shell-syntax",
    status: failures.length === 0 ? "passed" : "failed",
    targets,
    command: `bash -n ${targets.length === 1 ? targets[0] : "<scoped shell files>"}`,
    durationMs,
    failures,
  };
}

function runScopedLint(cwd, files, { typecheckFallback = null } = {}) {
  const configs = babelConfigTargets(cwd, files);
  const targets = [...new Set([...lintableFiles(cwd, files), ...configs])];
  if (targets.length === 0) {
    return { name: "lint", status: "not_applicable", reason: "no lintable scoped files", targets: [] };
  }

  const subchecks = [
    runBabelConfigCheck(cwd, configs, runProcess),
    runScopedJsLint(cwd, jsLintableFiles(cwd, files), { typecheckFallback }),
    runScopedPythonLint(cwd, pythonLintableFiles(cwd, files)),
    runScopedPhpLint(cwd, phpLintableFiles(cwd, files)),
    runScopedGoLint(cwd, goLintableFiles(cwd, files)),
    runScopedRustLint(cwd, rustLintableFiles(cwd, files)),
    runScopedClangLint(cwd, clangLintableFiles(cwd, files)),
    runScopedRubySyntax(cwd, rubyLintableFiles(cwd, files)),
    runScopedShellSyntax(cwd, shellLintableFiles(cwd, files)),
  ].filter((check) => check.targets?.length > 0);
  const failed = subchecks.filter((check) => check.status === "failed");
  const passed = subchecks.filter((check) => check.status === "passed");
  const unavailable = subchecks.filter((check) => check.status === "unavailable");
  const skipped = subchecks.filter((check) => check.status === "skipped");
  const status = failed.length > 0
    ? "failed"
    : unavailable.length > 0
      ? "unavailable"
      : passed.length > 0
      ? "passed"
      : "skipped";
  const failures = failed.flatMap((check) =>
    (check.failures || []).map((failure) => ({ ...failure, subcheck: check.name }))
  );

  // A skipped language subcheck alongside passes must stay visible at the top
  // level; otherwise "passed" can overstate scoped lint coverage.
  const skippedNote = [...unavailable, ...skipped].length > 0 && status !== "skipped"
    ? [...unavailable, ...skipped].map((check) => `${check.name} ${check.status}: ${check.reason || "unknown reason"}`).join("; ")
    : null;
  return {
    name: "lint",
    status,
    ...(status === "unavailable" && unavailable.some((check) => check.dependency_unavailable === true)
      ? { dependency_unavailable: true }
      : {}),
    reason: status === "skipped"
      ? skipped.map((check) => check.reason).filter(Boolean).join("; ") || "all lint subchecks skipped"
      : skippedNote,
    targets,
    command: subchecks.map((check) => check.command).filter(Boolean).join(" && ") || null,
    durationMs: subchecks.reduce((sum, check) => sum + (Number(check.durationMs) || 0), 0),
    failures,
    // Raw runner output from failed subchecks; runScopedChecks falls back to
    // this when a failure produced no parsed findings (e.g. eslint config
    // errors that print only to stderr).
    output: failed.map((check) => check.output).filter(Boolean).join("\n") || null,
    subchecks: subchecks.map((check) => ({
      name: check.name,
      status: check.status,
      reason: check.reason || null,
      target_count: check.targets?.length ?? null,
      command: check.command || null,
      ...(check.tool_source ? { tool_source: check.tool_source } : {}),
    })),
  };
}

function runTypecheck(cwd, {
  packageManager = null,
  packageManagerReady = null,
} = {}) {
  const invocation = typecheckCommand(cwd, { packageManager, packageManagerReady });
  if (invocation.status !== "ready") return { name: "typecheck", ...invocation };
  let result;
  try { result = runProcess(invocation.command, invocation.args, cwd, { timeoutMs: 180000 }); }
  finally { cleanTypecheckOutput(invocation); }
  const missingTooling = result.exitCode !== 0 ? missingToolingReason(result, cwd) : null;
  if (missingTooling) {
    return {
      name: "typecheck",
      status: "unavailable",
      reason: missingTooling,
      dependency_unavailable: true,
      command: result.command,
      durationMs: result.durationMs,
    };
  }
  const failureOutput = compact(`${result.stdout}\n${result.stderr}`) || result.error || `typecheck ${exitDescription(result)}`;
  return {
    name: "typecheck",
    status: result.exitCode === 0 ? "passed" : "failed",
    ...signalReason("typecheck", result),
    ...(invocation.tool_source ? { tool_source: invocation.tool_source } : {}),
    command: result.command,
    durationMs: result.durationMs,
    output: result.exitCode === 0 ? null : failureOutput,
  };
}

const TSC_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.*)$/u;
const TSC_PRETTY_DIAGNOSTIC_RE = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.*)$/u;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/gu;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 500;
const MAX_ASYNC_CAPTURE_CHARS = 8 * 1024 * 1024;

// Parse TypeScript compiler diagnostics (`file(line,col): error TS1234: ...`
// or the --pretty `file:line:col - error TS1234: ...` form). Indented lines
// directly under a diagnostic are its message chain; anything else (npm
// banners, code frames, the "Found N errors" summary) is ignored.
export function parseTypecheckDiagnostics(text) {
  const diagnostics = [];
  let current = null;
  for (const rawLine of String(text || "").replace(ANSI_ESCAPE_RE, "").split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const match = line.match(TSC_DIAGNOSTIC_RE) || line.match(TSC_PRETTY_DIAGNOSTIC_RE);
    if (match) {
      current = {
        file: match[1].trim(),
        line: Number(match[2]),
        column: Number(match[3]),
        severity: match[4],
        code: match[5],
        message: match[6].trim(),
      };
      diagnostics.push(current);
      continue;
    }
    if (current && /^\s{2,}\S/u.test(line) && !/^[\s~]+$/u.test(line)) {
      if (current.message.length < MAX_DIAGNOSTIC_MESSAGE_CHARS) {
        current.message = compact(`${current.message} ${line.trim()}`, MAX_DIAGNOSTIC_MESSAGE_CHARS);
      }
      continue;
    }
    current = null;
  }
  return diagnostics;
}

export function runProcessAsync(command, args, cwd, { timeoutMs = 120000, signal = null } = {}) {
  const startedAt = Date.now();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const spawnSpec = nodeToolSpawnSpec(command, args, { env });
  const detached = process.platform !== "win32";
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    let child = null;
    let terminator = null;
    const terminate = () => {
      if (settled) return;
      void terminator.terminateAndWait().then((result) => {
        finish(1, result.confirmed ? null : "typecheck termination was not confirmed", result.signal);
      });
    };
    const onAbort = () => { aborted = true; terminate(); };
    const finish = (exitCode, error = null, signalName = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve({
        command: [command, ...args].join(" "),
        exitCode,
        signal: signalName,
        timedOut,
        aborted,
        stdout,
        stderr,
        error,
        durationMs: Date.now() - startedAt,
      });
    };
    if (signal?.aborted) {
      aborted = true;
      finish(1, "typecheck canceled before launch");
      return;
    }
    try {
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env: spawnSpec.env,
        detached,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments === true,
      });
    } catch (error) {
      finish(1, error?.message || String(error));
      return;
    }
    terminator = new SpawnedProcessTerminator(child, { processGroup: detached });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < MAX_ASYNC_CAPTURE_CHARS) stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < MAX_ASYNC_CAPTURE_CHARS) stderr += chunk;
    });
    child.on("error", (error) => finish(1, error?.message || String(error)));
    child.on("close", (code, signalName) => {
      terminator.noteClose();
      finish(code ?? 1, null, signalName || null);
    });
    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// Run each package root's configured typecheck for the given files without
// blocking the event loop, and return every diagnostic with a repo-relative
// path. Callers filter to the files they care about.
export async function collectTypecheckDiagnosticsAsync({
  cwd,
  files = [],
  timeoutMs = 180000,
  signal = null,
} = {}) {
  const groups = groupVerificationFiles(cwd, files);
  const roots = [];
  const diagnostics = [];
  let durationMs = 0;
  for (const group of groups) {
    const rootLabel = group.root_relative || ".";
    const invocation = typecheckCommand(group.root, {
      packageManager: group.package_manager,
      packageManagerReady: group.package_manager_ready,
    });
    if (invocation.status !== "ready") {
      roots.push({ root: rootLabel, ...invocation });
      continue;
    }
    let result;
    try { result = await runProcessAsync(invocation.command, invocation.args, group.root, { timeoutMs, signal }); }
    finally { cleanTypecheckOutput(invocation); }
    durationMs += result.durationMs;
    if (result.aborted) {
      roots.push({ root: rootLabel, status: "unavailable", reason: "typecheck canceled", command: result.command });
      break;
    }
    const missingTooling = result.exitCode !== 0 ? missingToolingReason(result, group.root) : null;
    if (missingTooling || result.timedOut) {
      roots.push({
        root: rootLabel,
        status: "unavailable",
        reason: missingTooling || `typecheck timed out after ${timeoutMs}ms`,
        ...(missingTooling ? { dependency_unavailable: true } : {}),
        command: result.command,
      });
      continue;
    }
    const parsed = parseTypecheckDiagnostics(`${result.stdout}\n${result.stderr}`)
      .map((diagnostic) => ({ ...diagnostic, file: projectFailurePath(cwd, group, diagnostic.file) }));
    diagnostics.push(...parsed);
    roots.push({
      root: rootLabel,
      status: result.exitCode === 0 ? "passed" : "failed",
      command: result.command,
      diagnostic_count: parsed.length,
      ...(result.exitCode !== 0 && parsed.length === 0
        ? { output: compact(`${result.stdout}\n${result.stderr}`, 1000) }
        : {}),
    });
  }
  const statuses = new Set(roots.map((root) => root.status));
  const status = statuses.has("failed")
    ? "failed"
    : statuses.has("unavailable")
      ? "unavailable"
      : statuses.has("passed") ? "passed" : "not_applicable";
  const unavailableRoot = roots.find((root) => root.status === "unavailable");
  return {
    status,
    command: roots.find((root) => root.command)?.command || null,
    ...(unavailableRoot ? { reason: unavailableRoot.reason } : {}),
    ...(roots.some((root) => root.dependency_unavailable === true) ? { dependency_unavailable: true } : {}),
    roots,
    diagnostics,
    durationMs,
  };
}

function projectFailurePath(projectCwd, group, file) {
  if (!file) return file;
  const full = path.resolve(group.root, file);
  return toRepoRelativePath(projectCwd, full) || file;
}

function combineRootChecks(name, projectCwd, entries) {
  const normalized = entries.map(({ group, check }) => ({
    group,
    check: {
      ...check,
      failures: (check.failures || []).map((failure) => ({
        ...failure,
        file: projectFailurePath(projectCwd, group, failure.file),
      })),
    },
  }));
  const failed = normalized.filter(({ check }) => check.status === "failed");
  const unavailable = normalized.filter(({ check }) => ["unavailable", "skipped"].includes(check.status));
  const passed = normalized.filter(({ check }) => check.status === "passed");
  const notApplicable = normalized.filter(({ check }) => check.status === "not_applicable");
  const targets = [...new Set(normalized.flatMap(({ group, check }) => (
    (Array.isArray(check.targets) ? check.targets : [])
      .map((file) => projectFailurePath(projectCwd, group, file))
      .filter(Boolean)
  )))];
  const status = failed.length > 0
    ? "failed"
    : unavailable.length > 0
      ? "unavailable"
      : passed.length > 0
        ? "passed"
        : notApplicable.length > 0 && notApplicable.length === normalized.length
          ? "not_applicable"
          : "unavailable";
  return {
    name,
    coverage: name === "typecheck" ? "project_root" : "file",
    status,
    ...(status === "unavailable" && unavailable.some(({ check }) => check.dependency_unavailable === true)
      ? { dependency_unavailable: true }
      : {}),
    reason: status === "unavailable"
      ? unavailable.map(({ group, check }) => (
          `${group.root_relative}: ${check.reason || check.status}`
        )).join("; ") || "no runnable verifier"
      : status === "not_applicable"
        ? notApplicable.map(({ group, check }) => `${group.root_relative}: ${check.reason || check.status}`).join("; ")
        : null,
    targets,
    command: normalized.map(({ check }) => check.command).filter(Boolean).join(" && ") || null,
    durationMs: normalized.reduce((sum, { check }) => sum + (Number(check.durationMs) || 0), 0),
    failures: failed.flatMap(({ check }) => check.failures || []),
    output: failed.map(({ check }) => check.output).filter(Boolean).join("\n") || null,
    subchecks: normalized.flatMap(({ group, check }) => (
      Array.isArray(check.subchecks) && check.subchecks.length > 0
        ? check.subchecks.map((subcheck) => ({
            ...subcheck,
            root: group.root_relative,
          }))
        : [{
            name: check.name,
            root: group.root_relative,
            status: check.status,
            reason: check.reason || null,
            target_count: check.targets?.length ?? null,
            command: check.command || null,
            ...(check.tool_source ? { tool_source: check.tool_source } : {}),
          }]
    )),
  };
}

export function runScopedChecks({
  args = {},
  cwd,
  declaredScope = {},
  gitCurrentHashImpl = gitCurrentHash,
  runCompiledCheck = runCompiledCheckProcess,
} = {}) {
  // Bind the receipt to the commit that was present before any verifier ran.
  // A verifier that unexpectedly mutates HEAD must not make its own result look
  // as though it validated that later commit.
  const executedCommitHash = currentGitCommit(cwd, gitCurrentHashImpl);
  const requested = Array.isArray(args.checks) && args.checks.length > 0
    ? args.checks.map((check) => String(check).trim().toLowerCase()).filter(Boolean)
    : ["lint"];
  const scope = args.scope && typeof args.scope === "object" ? args.scope : declaredScope;
  const files = declaredScopeFiles(cwd, scope);
  const groups = groupVerificationFiles(cwd, files);
  const typechecksByRoot = new Map();
  if (requested.includes("typecheck")) {
    for (const group of groups) {
      typechecksByRoot.set(group.root, runTypecheck(group.root, {
        packageManager: group.package_manager,
        packageManagerReady: group.package_manager_ready,
      }));
    }
  }
  const checks = [];
  if (requested.includes("lint")) {
    checks.push(combineRootChecks(
      "lint",
      cwd,
      groups.map((group) => ({
        group,
        check: runScopedLint(group.root, group.files, {
          typecheckFallback: typechecksByRoot.get(group.root) || null,
        }),
      })),
    ));
  }
  if (requested.includes("typecheck")) {
    checks.push(combineRootChecks(
      "typecheck",
      cwd,
      [...groups.map((group) => ({
        group,
        check: {
          ...(typechecksByRoot.get(group.root) || runTypecheck(group.root, {
            packageManager: group.package_manager,
            packageManagerReady: group.package_manager_ready,
          })),
          // A configured typecheck runs at package-root scope. Associate every
          // changed file in that root with its result without running the same
          // project-wide command once per file.
          targets: group.files,
        },
      })),
      // Go modules and Cargo packages the change touches get their own
      // project-root typecheck beside the TypeScript one (compiled-typecheck.js).
      ...compiledTypecheckEntries(cwd, files, { run: runCompiledCheck })],
    ));
  }
  if (checks.length === 0) {
    return {
      ok: false,
      status: "unavailable",
      summary: "no supported checks requested",
      executed_commit_hash: executedCommitHash,
      scoped_files: files,
      readiness: verificationReadinessManifest(cwd, files, requested),
      checks: [],
    };
  }
  const failed = checks.filter((check) => check.status === "failed");
  const unavailable = checks.filter((check) => check.status === "unavailable");
  const notApplicable = checks.filter((check) => check.status === "not_applicable");
  const failures = failed.flatMap((check) =>
    (check.failures || []).map((failure) => ({ check: check.name, ...failure }))
  );
  const outputFailures = failed
    .filter((check) => !check.failures?.length && check.output)
    .map((check) => ({ check: check.name, message: check.output }));
  // Checks the project has not configured do not count either way, but at
  // least one applicable check must have run for the result to pass.
  const nothingApplicable = notApplicable.length === checks.length;
  const ok = failed.length === 0 && unavailable.length === 0 && !nothingApplicable;
  const status = failed.length > 0
    ? "failed"
    : (unavailable.length > 0 || nothingApplicable ? "unavailable" : "passed");
  const dependencyUnavailable = status === "unavailable" && unavailable.some((check) => check.dependency_unavailable === true);
  const notApplicableNote = notApplicable.length > 0
    ? ` (${notApplicable.map((check) => check.name).join(", ")} not configured)`
    : "";
  const result = {
    ok,
    status,
    ...(dependencyUnavailable ? { reason: "dependency_unavailable" } : {}),
    executed_commit_hash: executedCommitHash,
    summary: status === "passed"
      ? `all applicable checks passed${notApplicableNote}`
      : (status === "unavailable"
        ? (nothingApplicable
          ? `no applicable checks for the changed files${notApplicableNote}`
          : `${unavailable.map((check) => check.name).join(", ")} unavailable`)
        : `${failed.map((check) => check.name).join(", ")} failed`),
    scoped_files: files,
    readiness: verificationReadinessManifest(cwd, files, requested),
    checks: checks.map((check) => ({
      name: check.name,
      coverage: check.coverage || "file",
      status: check.status,
      reason: check.reason || null,
      ...(check.dependency_unavailable === true ? { dependency_unavailable: true } : {}),
      target_count: check.targets?.length ?? null,
      duration_ms: check.durationMs ?? null,
      command: check.command || null,
      targets: check.targets || [],
      subchecks: check.subchecks || null,
    })),
    failures: [...failures, ...outputFailures].slice(0, MAX_FAILURES),
  };
  // Commands, subchecks, and tool output embed workspace-absolute paths
  // (eslint/tsc binaries, linter failure text); scrub them all at the one
  // boundary the model-facing result passes through.
  return JSON.parse(sanitizeAbsolutePathsInText(JSON.stringify(result), cwd));
}
