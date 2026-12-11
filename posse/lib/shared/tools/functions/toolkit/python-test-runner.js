import fs from "node:fs";
import path from "node:path";
import { parseCommandArguments } from "../../../scope/functions/test-command.js";

const PYTHON_EXECUTABLE_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py)(?:\.exe)?$/i;

// `python -m unittest` with no arguments discovers from the working directory.
export const UNITTEST_DEFAULTS = Object.freeze({ runner: "unittest", start: ".", top: ".", pattern: "test*.py" });

function relativeDirectory(base, value) {
  const joined = path.posix.normalize(path.posix.join(base, String(value || ".").replace(/\\/g, "/")));
  return joined === ".." || joined.startsWith("../") || path.posix.isAbsolute(joined) ? null : joined.replace(/\/+$/, "") || ".";
}

/**
 * The Python test runner one command runs, with unittest's discovery
 * arguments (start directory, top-level directory, file pattern) resolved
 * relative to the repository root. Null for anything else.
 */
export function pythonCommandRunner(command, cwd = ".") {
  let words;
  try { words = parseCommandArguments(command); } catch { return null; }
  while (/^[A-Za-z_]\w*=/.test(words[0] || "")) words.shift();
  const executable = path.basename(words[0] || "");
  if (/^pytest(?:\.exe)?$/i.test(executable)) return { runner: "pytest" };
  if (!PYTHON_EXECUTABLE_RE.test(executable)) return null;
  const moduleIndex = words.indexOf("-m");
  if (moduleIndex < 1) return null;
  if (words[moduleIndex + 1] === "pytest") return { runner: "pytest" };
  if (words[moduleIndex + 1] !== "unittest") return null;
  const args = words.slice(moduleIndex + 2);
  const flags = {};
  const positional = [];
  if (args[0] === "discover") {
    for (let index = 1; index < args.length; index++) {
      const [flag, inline] = args[index].startsWith("--") ? args[index].split(/=(.*)/s, 2) : [args[index], undefined];
      const name = { "-s": "start", "--start-directory": "start", "-p": "pattern", "--pattern": "pattern",
        "-t": "top", "--top-level-directory": "top" }[flag];
      if (name) flags[name] = inline ?? args[++index];
      else if (!flag.startsWith("-")) positional.push(flag);
    }
  }
  const start = flags.start ?? positional[0] ?? ".";
  const resolvedStart = relativeDirectory(cwd, start);
  const resolvedTop = relativeDirectory(cwd, flags.top ?? positional[2] ?? start);
  if (!resolvedStart || !resolvedTop) return { ...UNITTEST_DEFAULTS };
  return { runner: "unittest", start: resolvedStart, top: resolvedTop,
    pattern: flags.pattern ?? positional[1] ?? UNITTEST_DEFAULTS.pattern };
}

/**
 * The Python runner the committed verification registry declares: pytest
 * when any check runs it, otherwise the first unittest check. Null when the
 * registry is absent, invalid or declares neither.
 */
export function declaredPythonTestRunner(registry) {
  if (!registry || registry.error || !Array.isArray(registry.checks)) return null;
  const runners = registry.checks
    .map((check) => pythonCommandRunner(String(check?.command || ""), relativeDirectory(".", check?.cwd || ".") || "."))
    .filter(Boolean);
  return runners.find((runner) => runner.runner === "pytest") || runners.find((runner) => runner.runner === "unittest") || null;
}

function readText(root, relative) {
  try { return fs.readFileSync(path.join(root, relative), "utf8"); } catch { return ""; }
}

/**
 * Whether the repository uses pytest: its configuration, a conftest.py on the
 * file's path, or pytest named in a dependency or tool manifest.
 */
export function repositoryUsesPytest(root, relative) {
  if (fs.existsSync(path.join(root, "pytest.ini"))) return true;
  for (let directory = path.posix.dirname(relative); ; directory = path.posix.dirname(directory)) {
    if (fs.existsSync(path.join(root, directory, "conftest.py"))) return true;
    if (directory === "." || directory === "/" || !directory) break;
  }
  if (/\[tool\.pytest|\bpytest\b/.test(readText(root, "pyproject.toml"))) return true;
  if (/\[tool:pytest\]|\bpytest\b/.test(readText(root, "setup.cfg"))) return true;
  if (/\[pytest\]|\bpytest\b/.test(readText(root, "tox.ini"))) return true;
  if (/\bpytest\b/.test(readText(root, "Pipfile")) || /\bpytest\b/.test(readText(root, "setup.py"))) return true;
  const requirements = [];
  for (const directory of [".", "requirements"]) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, directory)); } catch { continue; }
    for (const name of names) {
      if (/^requirements.*\.(?:txt|in)$/i.test(name) || (directory === "requirements" && /\.(?:txt|in)$/i.test(name))) {
        requirements.push(directory === "." ? name : `${directory}/${name}`);
      }
    }
  }
  return requirements.some((file) => /^\s*pytest\b/im.test(readText(root, file)));
}

/** Whether unittest's discovery (start directory and file pattern) selects this file. */
export function unittestSelects(spec, relative) {
  const start = !spec?.start || spec.start === "." ? "" : `${spec.start}/`;
  if (start && !relative.startsWith(start)) return false;
  return path.matchesGlob(path.posix.basename(relative), spec?.pattern || UNITTEST_DEFAULTS.pattern);
}

/**
 * Run one test module the way the declared unittest runner imports it: from
 * its top-level directory, named by its path (unittest turns `tests/test_x.py`
 * into the module `tests.test_x`).
 */
export function unittestInvocation(root, relative, spec, python) {
  const top = spec?.top && spec.top !== "." && relative.startsWith(`${spec.top}/`) ? spec.top : ".";
  const local = top === "." ? relative : relative.slice(top.length + 1);
  return { runner: "unittest", executable: python, args: ["-m", "unittest", local],
    ...(top === "." ? {} : { cwd: path.join(root, top) }), spec };
}
