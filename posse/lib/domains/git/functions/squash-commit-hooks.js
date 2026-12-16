// lib/domains/git/functions/squash-commit-hooks.js
// The commit hooks of a squash, run before the target checkout is touched.
//
// `git commit` runs pre-commit, prepare-commit-msg and commit-msg with the
// commit staged and its files on disk. Doing that in the target checkout put
// an uncommitted squash there for as long as the hooks took: a hook's
// refusal, or a branch switched or moved meanwhile, left the squash staged
// on the operator's branch (19a0a31 isolated squash review 3). They run in a
// disposable checkout instead, like the merge gate's: on the target branch,
// the squash staged and on disk, the installed dependencies linked in. What
// a hook changes in its files or index goes with that checkout; its exit
// status and the message it leaves count.

import fs from "node:fs";
import path from "node:path";

import { MERGE_GATE_PROMPT_LINE_CHARS } from "../../../catalog/verification.js";
import { scrubSecretText } from "../../../shared/telemetry/functions/logging/scrub-secret-text.js";
import { withTemporaryMergeCandidateCheckout } from "./merge-candidate-checks.js";
import { gitNameList, gitWorktreeRoot, topLiteralPathspec } from "./project-paths.js";

const PRE_COMMIT_HOOKS = Object.freeze(["pre-commit", "prepare-commit-msg", "commit-msg"]);

// Hooks often print setup banners before the failing check and retry advice
// after it. Keep one actionable line without copying the transcript into events.
export function postCommitFailureSummary(error) {
  const output = [error?.stderr, error?.stdout].filter(Boolean).join("\n") || error?.message || error;
  const lines = scrubSecretText(String(output || "").replace(/\x1b\[[0-9;]*m/g, ""))
    .split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
  const reason = lines.find(line => /^(?:✖ |not ok\b|FAIL\b|(?:PHP )?Fatal error:|\w*Error\b)|\berror TS\d+:/i.test(line))
    || lines.find(line => /\b(?:failed|failure|error|fatal)\b/i.test(line))
    || lines.at(-1) || "post-commit hook exited unsuccessfully";
  return reason.slice(0, MERGE_GATE_PROMPT_LINE_CHARS);
}

export function runCommitHook(exec, cwd, name, args = [], { hooksPath = null } = {}) {
  exec([...(hooksPath ? ["-c", `core.hooksPath=${hooksPath}`] : []),
    "hook", "run", "--ignore-missing", name, ...(args.length ? ["--", ...args] : [])], cwd, { trim: false });
}

// The checkout's hooks directory, and its name in the work tree when
// core.hooksPath puts it there (`.githooks`, `.husky/_`).
function hooksDirectory(exec, root) {
  const directory = path.resolve(root, exec(["rev-parse", "--git-path", "hooks"], root));
  const relative = path.relative(root, directory).replace(/\\/gu, "/");
  const inWorkTree = relative && !path.isAbsolute(relative) && ![".git", ".."].includes(relative.split("/")[0]);
  return { directory, relative: inWorkTree ? relative : null };
}

function hasCommitHooks(exec, root, tree, { directory, relative }) {
  if (PRE_COMMIT_HOOKS.some((name) => fs.existsSync(path.join(directory, name)))) return true;
  // A squash may bring the project's first hooks with it.
  if (relative && gitNameList(exec, root, ["ls-tree", "--name-only", "--full-tree", tree, "--",
    ...PRE_COMMIT_HOOKS.map((name) => topLiteralPathspec(`${relative}/${name}`))]).length > 0) return true;
  // Newer Git also takes hooks from its configuration.
  try { return !!exec(["config", "--get-regexp", "^hook\\."], root); } catch { return false; }
}

/**
 * Give the candidate checkout the hooks `git commit` would run in the target
 * one: its tracked ones as the squash has them, and what is only on that
 * disk, an installed or generated hook, its helper files and local edits. A
 * hooks directory with one tracked file in it hid every hook installed beside
 * it (19a0a31 expanded review C13).
 */
function installHooks(exec, { targetRoot, root, tree, hooks }) {
  const target = path.join(root, hooks.relative);
  if (!fs.existsSync(hooks.directory)) return;
  const inHooks = ["--", topLiteralPathspec(hooks.relative)];
  const tracked = gitNameList(exec, targetRoot, ["ls-files", ...inHooks]).length > 0;
  if (!tracked && !fs.existsSync(target)) {
    // Generated hooks (husky's `.husky/_`) are in no tree.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(hooks.directory, target, process.platform === "win32" ? "junction" : "dir");
    return;
  }
  // Reached through a linked dependency directory: the same files.
  if (fs.existsSync(target) && fs.realpathSync(target) === fs.realpathSync(hooks.directory)) return;
  const squashed = new Set(gitNameList(exec, targetRoot, ["diff-tree", "-r", "--name-only", "--no-renames", "HEAD", tree, ...inHooks]));
  const local = [...gitNameList(exec, targetRoot, ["ls-files", "--others", ...inHooks]),
    ...gitNameList(exec, targetRoot, ["diff-files", "--name-only", ...inHooks])];
  for (const file of local) {
    if (squashed.has(file)) continue;
    const source = path.join(targetRoot, file);
    const destination = path.join(root, file);
    fs.rmSync(destination, { recursive: true, force: true });
    if (!fs.lstatSync(source, { throwIfNoEntry: false })) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  }
  const missing = PRE_COMMIT_HOOKS.filter((name) => !squashed.has(`${hooks.relative}/${name}`)
    && fs.existsSync(path.join(hooks.directory, name)) && !fs.existsSync(path.join(target, name)));
  if (missing.length > 0) {
    throw new Error(`the ${missing.join(" and ")} hook in ${hooks.relative} could not be run on the squash before it lands; nothing was committed`);
  }
}

/**
 * The commit message of a squash (`tree`, onto `targetBranch`) once the
 * repository's hooks have passed it. A failing hook throws Git's error.
 */
export function commitMessageAfterHooks({ exec, cwd, targetBranch, tree, message, dependencySources = [], mount = null }) {
  const targetRoot = gitWorktreeRoot(exec, cwd);
  const hooks = hooksDirectory(exec, targetRoot);
  if (!hasCommitHooks(exec, targetRoot, tree, hooks)) return message;
  return withTemporaryMergeCandidateCheckout({ cwd, git: exec, tree, dependencySources, mount }, (candidate) => {
    candidate.reset();
    const root = gitWorktreeRoot(exec, candidate.checkout);
    if (hooks.relative) installHooks(exec, { targetRoot, root, tree, hooks });
    // On the branch, as for `git commit`: hooks read its name.
    candidate.attach(targetBranch);
    // A path relative to the checkout but outside it (`../hooks`) would be
    // looked for beside the candidate. Only then: hooks, and the Git commands
    // they run in other repositories, inherit the setting.
    const elsewhere = !hooks.relative && hooksDirectory(exec, root).directory !== hooks.directory;
    const where = { hooksPath: elsewhere ? hooks.directory : null };
    const messagePath = path.resolve(root, exec(["rev-parse", "--git-path", "COMMIT_EDITMSG"], root));
    fs.writeFileSync(messagePath, message, "utf8");
    runCommitHook(exec, root, "pre-commit", [], where);
    runCommitHook(exec, root, "prepare-commit-msg", [messagePath, "message"], where);
    runCommitHook(exec, root, "commit-msg", [messagePath], where);
    return fs.readFileSync(messagePath, "utf8");
  });
}
