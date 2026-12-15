// lib/domains/git/functions/merge-temporary-checkouts.js
//
// The disposable checkouts a merge builds and checks its candidate in, and
// their removal, by the merge or by the repair after one was cut short.
//
// Each sits at <tmp>/<prefix>XXXXXX/candidate beside a record of the process
// that made it, written before Git registers the checkout. Only a checkout
// with such a record is ever a merge's to remove: a directory that merely
// has the name, a person's locked checkout and the file beside it among
// them, was deleted at startup (19a0a31 expanded review C14). Git removes
// the checkout; the directory above it goes only once nothing is left in it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MERGE_CANDIDATE_CHECKOUT_PREFIX,
  MERGE_CHECKOUT_DIR,
  MERGE_CHECKOUT_OWNER_FILE,
  MERGE_CLOSEOUT_WORKTREE_PREFIX,
} from "../../../catalog/verification.js";
import { checkoutKeepReason, isRegisteredCheckout } from "./checkout-ownership.js";

const HOLDER_NAME = new RegExp(`^(?:${MERGE_CANDIDATE_CHECKOUT_PREFIX}|${MERGE_CLOSEOUT_WORKTREE_PREFIX})[A-Za-z0-9]{6}$`, "u");

function realpathOrSelf(value) {
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
}

const ownerFile = (checkout) => path.join(path.dirname(checkout), MERGE_CHECKOUT_OWNER_FILE);

function writeOwner(checkout, branch = null) {
  fs.writeFileSync(ownerFile(checkout), `${JSON.stringify({ pid: process.pid, host: os.hostname(), branch })}\n`, "utf8");
}

function readOwner(checkout) {
  try {
    const owner = JSON.parse(fs.readFileSync(ownerFile(checkout), "utf8"));
    return Number.isInteger(owner?.pid) && owner.pid > 0 && typeof owner.host === "string" ? owner : null;
  } catch { return null; }
}

// Whether the merge that made the checkout is over. Callers hold the merge's
// worktree lock, so one of this process is: its worker thread was stopped.
function ownerIsDone(owner) {
  if (owner.host !== os.hostname()) return false;
  if (owner.pid === process.pid) return true;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * A new directory for a merge's temporary checkout, with its record.
 * @param {string} prefix one of the merge checkout prefixes
 * @returns {string} where to register the checkout; nothing is there yet
 */
export function createTemporaryMergeCheckoutPath(prefix) {
  const checkout = path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), MERGE_CHECKOUT_DIR);
  writeOwner(checkout);
  return checkout;
}

/** Put a merge's temporary checkout on `branch`, as its record then says. */
export function attachTemporaryMergeCheckout(exec, checkout, branch) {
  writeOwner(checkout, branch);
  exec(["symbolic-ref", "HEAD", `refs/heads/${branch}`], checkout);
}

/**
 * Remove a temporary checkout this merge, or one that is over, made. Git's
 * refusal stands: the checkout and its record stay for the next repair.
 * @returns {boolean} whether it is gone
 */
export function removeTemporaryMergeCheckout(exec, cwd, checkout) {
  try {
    if (isRegisteredCheckout(exec, cwd, checkout)) {
      // Git unregisters one it could not delete whole.
      try { exec(["worktree", "remove", "--force", checkout], cwd); } catch { /* asked again below */ }
      if (isRegisteredCheckout(exec, cwd, checkout)) return false;
    }
    fs.rmSync(checkout, { recursive: true, force: true });
  } catch { return false; }
  fs.rmSync(ownerFile(checkout), { force: true });
  try { fs.rmdirSync(path.dirname(checkout)); } catch { /* something else is in it */ }
  return true;
}

/**
 * The registered temporary checkouts of merges that are over: recorded as
 * one, directly in the OS temp directory, not locked, and detached or on the
 * branch the record names (its commit hooks run there).
 * @returns {string[]}
 */
export function temporaryMergeWorktrees(exec, cwd) {
  const tempRoot = realpathOrSelf(os.tmpdir());
  return String(exec(["worktree", "list", "--porcelain", "-z"], cwd, { trim: false }) || "").split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => path.resolve(field.slice("worktree ".length)))
    .filter((checkout) => {
      const holder = path.dirname(checkout);
      if (path.basename(checkout) !== MERGE_CHECKOUT_DIR || !HOLDER_NAME.test(path.basename(holder))
        || realpathOrSelf(path.dirname(holder)) !== tempRoot) return false;
      const owner = readOwner(checkout);
      return !!owner && ownerIsDone(owner)
        && checkoutKeepReason(exec, cwd, checkout, { disposable: true, branch: owner.branch || null }) === null;
    });
}

export function removeTemporaryMergeWorktrees(exec, cwd) {
  let found = [];
  try { found = temporaryMergeWorktrees(exec, cwd); } catch { return []; }
  return found.filter((checkout) => removeTemporaryMergeCheckout(exec, cwd, checkout));
}
