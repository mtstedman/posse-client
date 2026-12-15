// lib/domains/git/functions/checkout-ownership.js
//
// The one decision on whether cleanup may dispose of a checkout (19a0a31
// squash and checkout ownership review 2; expanded review C2-C4, C8, C10).
// Immediate cleanup, startup collection, the sub-repository mounts inside a
// checkout (each asked about in its own repository) and a merge's temporary
// checkouts all ask it, with the work they act for as the claim, before they
// change anything and again just before each removal.
//
// Read from Git's own registration, a checkout is kept while it is locked,
// while a rebase, bisect or another operation is unfinished in it (its state
// goes with the checkout, and no snapshot resumes it), while it is on a
// branch that is not the claim's or past the claim's commit, and while it is
// detached at a commit nothing else holds. A checkout Git has not registered
// is not decided here: its caller's own checks apply.
//
// The steps are generators that yield Git commands, so the synchronous and
// asynchronous callers, and the native and system Git executors, run the same
// ones.

import fs from "node:fs";
import path from "node:path";

/**
 * Whose checkout the caller means to remove.
 * @typedef {object} CheckoutClaim
 * @property {string | null} [branch] the branch it must be on, if attached
 * @property {number | string | null} [workItemId] accept this work item's own
 *   `posse/wi-<id>` branches too; with neither, any branch
 * @property {string | null} [expectedTip] the commit that branch must be at
 * @property {boolean} [mergeOk] an unfinished `git merge` does not keep it:
 *   Posse leaves one for an agent to resolve, and a discard takes it along
 * @property {boolean} [disposable] the caller made the checkout to throw
 *   away: what is unfinished or unreferenced in it is its own, and it must be
 *   detached or on `branch`
 * @property {boolean} [primaryHead] a detached commit the repository's own
 *   checkout is at or past is held too, as a submodule's primary is detached
 */

const OPERATIONS = [
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase or `git am`"],
  ["BISECT_START", "a bisect"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["sequencer", "a cherry-pick or revert sequence"],
  ["MERGE_HEAD", "a merge"],
];

/**
 * The Git operation unfinished in the checkout whose Git state is in
 * `gitDir`, as "a merge", or null. `mergeOk` leaves a merge out.
 */
export function unfinishedOperation(gitDir, { mergeOk = false } = {}) {
  return OPERATIONS.find(([name]) => !(mergeOk && name === "MERGE_HEAD") && fs.existsSync(path.join(gitDir, name)))?.[1] || null;
}

const comparable = (value) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value));

function realPathOrNull(value) {
  try { return fs.realpathSync(value); } catch { return null; }
}

function parseRegistrations(listing) {
  let current = null;
  const entries = [];
  for (const field of String(listing || "").split("\0")) {
    if (field.startsWith("worktree ")) {
      current = { path: field.slice("worktree ".length), head: null, branch: null, locked: false, lockReason: null, main: entries.length === 0 };
      entries.push(current);
    } else if (!current) {
      continue;
    } else if (field.startsWith("HEAD ")) {
      // All zeros: a branch with no commit (unborn, or its ref gone).
      const head = field.slice("HEAD ".length);
      current.head = /^0+$/u.test(head) ? null : head;
    } else if (field.startsWith("branch ")) {
      current.branch = field.slice("branch ".length);
    } else if (field === "locked" || field.startsWith("locked ")) {
      current.locked = true;
      current.lockReason = field.slice("locked".length).trim() || null;
    } else if (field === "") {
      current = null;
    }
  }
  return entries;
}

// Git lists the path it registered. The spelling asked for matches it as it
// is, or once its own links are resolved; only a registration that has since
// become a link needs every one of them resolved (expanded review C8).
function findRegistration(entries, wtPath) {
  const named = (value) => value && entries.find((entry) => comparable(entry.path) === comparable(value));
  const exact = named(wtPath);
  if (exact) return exact;
  const real = realPathOrNull(wtPath);
  if (!real) return null;
  return named(real) || entries.find((entry) => {
    const resolved = realPathOrNull(entry.path);
    return resolved && comparable(resolved) === comparable(real);
  }) || null;
}

function pointedAt(gitDir) {
  try { return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim()); } catch { return null; }
}

/**
 * The administrative directory a linked checkout's `.git` file names, when
 * that directory names the checkout back; null when the link is damaged, and
 * for a repository's own checkout.
 */
export function linkedGitDir(wtPath) {
  let text = "";
  try { text = fs.readFileSync(path.join(wtPath, ".git"), "utf8"); } catch { return null; }
  const target = /^gitdir: (.+)$/mu.exec(text)?.[1]?.trim();
  if (!target) return null;
  const gitDir = path.resolve(wtPath, target);
  const back = pointedAt(gitDir);
  if (!back) return null;
  const same = (a, b) => a && b && comparable(a) === comparable(b);
  return same(path.dirname(back), wtPath) || same(realPathOrNull(path.dirname(back)), realPathOrNull(wtPath)) ? gitDir : null;
}

// Where Git keeps the state of a registered checkout, found from the
// repository when the checkout's own link is damaged.
function* gitDirOf(projectDir, entry) {
  const linked = entry.main ? null : linkedGitDir(entry.path);
  if (linked) return linked;
  const common = path.resolve(projectDir, String(yield [["rev-parse", "--git-common-dir"], projectDir]).trim());
  if (entry.main) return common;
  let names = [];
  try { names = fs.readdirSync(path.join(common, "worktrees")); } catch { names = []; }
  const gitfile = comparable(path.join(entry.path, ".git"));
  return names.map((name) => path.join(common, "worktrees", name))
    .find((gitDir) => { const back = pointedAt(gitDir); return back && comparable(back) === gitfile; }) || null;
}

function* registrationOf(projectDir, wtPath) {
  const listing = yield [["worktree", "list", "--porcelain", "-z"], projectDir];
  return findRegistration(parseRegistrations(listing), wtPath);
}

function claims(branchRef, { branch = null, workItemId = null }) {
  if (!branch && workItemId == null) return true;
  if (branch && branchRef === `refs/heads/${branch}`) return true;
  const owner = /^refs\/heads\/posse\/wi-(\d+)(?:-|$)/u.exec(branchRef)?.[1];
  return workItemId != null && owner === String(workItemId);
}

function* keepReason(projectDir, wtPath, claim) {
  const entry = yield* registrationOf(projectDir, wtPath);
  if (!entry) return null;
  if (entry.main) return "it is the repository's own checkout";
  if (entry.locked) return `it is locked${entry.lockReason ? ` (${entry.lockReason})` : ""}`;
  if (claim.disposable) {
    return !entry.branch || (claim.branch && entry.branch === `refs/heads/${claim.branch}`) ? null : `it now checks out ${entry.branch}`;
  }

  const gitDir = yield* gitDirOf(projectDir, entry);
  if (!gitDir) return "its Git state could not be found";
  const operation = unfinishedOperation(gitDir, claim);
  if (operation) return `${operation} is unfinished in it; finish or abort it there`;

  if (entry.branch) {
    const name = entry.branch.replace(/^refs\/heads\//u, "");
    if (!claims(entry.branch, claim)) {
      return `it now checks out ${name}, not ${claim.branch || `a branch of WI#${claim.workItemId}`}`;
    }
    if (claim.expectedTip && entry.head && entry.head !== claim.expectedTip) {
      return `its branch is at ${entry.head.slice(0, 12)}, not ${claim.expectedTip.slice(0, 12)}`;
    }
    return null;
  }
  // Every detached commit is asked about, the expected one too: the queue
  // still names a merged source whose branch may be gone (19a0a31 conflict
  // resolution and detached checkout review 2).
  if (!entry.head) return "its HEAD could not be read";
  if (String(yield [["for-each-ref", "--count=1", "--contains", entry.head, "--format=%(refname)", "refs/"], projectDir]).trim()) return null;
  if (claim.primaryHead && !String(yield [["rev-list", "--max-count=1", entry.head, "--not", "HEAD", "--"], projectDir]).trim()) return null;
  return `it is detached at ${entry.head.slice(0, 12)}, which no branch or ref holds`;
}

function runSteps(steps, exec) {
  let next = steps.next();
  while (!next.done) {
    const [args, cwd] = next.value;
    next = steps.next(exec(args, cwd, { trim: false }));
  }
  return next.value;
}

async function runStepsAsync(steps, execAsync, signal) {
  let next = steps.next();
  while (!next.done) {
    const [args, cwd] = next.value;
    next = steps.next(await execAsync(args, cwd, { trim: false, ...(signal ? { signal } : {}) }));
  }
  return next.value;
}

/**
 * Why cleanup must keep the checkout at `wtPath` of the repository at
 * `projectDir`, or null when the claim may take it. A Git failure throws: it
 * answers neither, and the checkout stays.
 * @param {(args: string[], cwd: string, options?: object) => Promise<string>} execAsync
 * @param {string} projectDir
 * @param {string} wtPath
 * @param {CheckoutClaim} [claim]
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function checkoutKeepReasonAsync(execAsync, projectDir, wtPath, claim = {}, { signal = null } = {}) {
  return runStepsAsync(keepReason(projectDir, wtPath, claim), execAsync, signal);
}

/**
 * As checkoutKeepReasonAsync, with a synchronous Git executor.
 * @param {(args: string[], cwd: string, options?: object) => string} exec
 * @param {string} projectDir
 * @param {string} wtPath
 * @param {CheckoutClaim} [claim]
 * @returns {string | null}
 */
export function checkoutKeepReason(exec, projectDir, wtPath, claim = {}) {
  return runSteps(keepReason(projectDir, wtPath, claim), exec);
}

/** Whether Git has a checkout registered at `wtPath`, however it is spelled. */
export async function isRegisteredCheckoutAsync(execAsync, projectDir, wtPath, { signal = null } = {}) {
  return Boolean(await runStepsAsync(registrationOf(projectDir, wtPath), execAsync, signal));
}

/** As isRegisteredCheckoutAsync, with a synchronous Git executor. */
export function isRegisteredCheckout(exec, projectDir, wtPath) {
  return Boolean(runSteps(registrationOf(projectDir, wtPath), exec));
}
