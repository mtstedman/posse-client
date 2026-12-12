import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BASELINE_CHECKOUT_PREFIX, VERIFICATION_ENVIRONMENT_FILES } from "../../../catalog/verification.js";
import { gitExecAsync } from "../../git/functions/utils.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { linkPrimaryTestDependencies } from "./test-capability.js";

const BASELINE_CHECKOUT_DIR = "candidate";
const BASELINE_CHECKOUT_OWNER_FILE = "owner.json";

async function copyIgnoredEnvironmentFiles(cwd, checkout) {
  const ignored = new Set(String(await gitExecAsync([
    "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...VERIFICATION_ENVIRONMENT_FILES,
  ], cwd)).split("\0"));
  const tracked = new Set(String(await gitExecAsync([
    "ls-files", "-z", "--", ...VERIFICATION_ENVIRONMENT_FILES,
  ], checkout)).split("\0"));
  for (const name of VERIFICATION_ENVIRONMENT_FILES) {
    if (!ignored.has(name) || tracked.has(name)) continue;
    const source = path.join(cwd, name);
    const stat = await fs.promises.lstat(source);
    // Copy regular files, never link tests back to mutable sibling state.
    if (stat.isFile()) await fs.promises.copyFile(source, path.join(checkout, name));
  }
}

// A baseline is the identified pre-development commit, even while siblings
// are writing in the shared worktree. Never hide, remove, or restore their
// files to manufacture a clean source tree.
export async function withBaselineCheckout({ cwd, commit, run }) {
  const prefix = String(await gitExecAsync(["rev-parse", "--show-prefix"], cwd, { trim: false })).replace(/\r?\n$/, "");
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), BASELINE_CHECKOUT_PREFIX));
  // Outside the checkout: names the process that owns it, so a checkout left
  // by a crash or forced exit (the finally below never ran) can be removed.
  await fs.promises.writeFile(path.join(root, BASELINE_CHECKOUT_OWNER_FILE), JSON.stringify({
    pid: process.pid, host: os.hostname(), created_at: new Date().toISOString(),
  }));
  const checkout = path.join(root, BASELINE_CHECKOUT_DIR);
  const executionCwd = path.join(checkout, prefix);
  let added = false;
  try {
    await gitExecAsync(["worktree", "add", "--detach", checkout, commit], cwd);
    added = true;
    // A detached checkout has no ignored installs. Link the primary's
    // lock-matched node_modules/vendor before the first run so a Node or
    // Composer baseline does not fail on a missing runner only to be repaired
    // and rerun. Any failure here leaves that repair path to supply them.
    try {
      linkPrimaryTestDependencies(checkout);
    } catch (error) {
      log.debug("verification", "Baseline checkout dependency link skipped", { checkout, error: error?.message || String(error) });
    }
    // Receipts compare ignored environment files as well as tracked source.
    // A detached checkout must see the same environment without importing dirt.
    await copyIgnoredEnvironmentFiles(cwd, executionCwd);
    return await run(executionCwd, async () => {
      await gitExecAsync(["reset", "--hard", commit], checkout);
      await gitExecAsync(["clean", "-fd"], checkout);
    });
  } finally {
    try {
      if (added) await gitExecAsync(["worktree", "remove", "--force", checkout], cwd);
    } finally {
      // Do not remove an attached worktree if unregistering it failed.
      if (!fs.existsSync(path.join(checkout, ".git"))) await fs.promises.rm(root, { recursive: true, force: true });
    }
  }
}

function ownerProcessGone(root) {
  let owner;
  try { owner = JSON.parse(fs.readFileSync(path.join(root, BASELINE_CHECKOUT_OWNER_FILE), "utf8")); } catch { return false; }
  const pid = Number(owner?.pid);
  if (owner?.host !== os.hostname() || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

// A crash or forced exit skips withBaselineCheckout's cleanup and leaves the
// checkout (with its build output, often gigabytes) in the temp dir and
// registered as a worktree of the project. Remove those whose owning process
// is gone. A checkout without an owner marker, on another host, or whose
// owner still runs is never touched: the GC also runs mid-run.
export async function removeLeakedBaselineCheckouts(cwd, { onMsg = () => {} } = {}) {
  let listing;
  try { listing = String(await gitExecAsync(["worktree", "list", "--porcelain"], cwd)); } catch { return 0; }
  const tmp = path.resolve(os.tmpdir());
  let removed = 0;
  for (const line of listing.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const checkout = path.resolve(line.slice("worktree ".length));
    const root = path.dirname(checkout);
    if (path.basename(checkout) !== BASELINE_CHECKOUT_DIR || path.dirname(root) !== tmp
      || !path.basename(root).startsWith(BASELINE_CHECKOUT_PREFIX) || !ownerProcessGone(root)) continue;
    try {
      await gitExecAsync(["worktree", "remove", "--force", checkout], cwd);
    } catch (error) {
      onMsg(`GC: could not remove leaked baseline checkout ${checkout}: ${error?.message || error}`);
      continue;
    }
    if (!fs.existsSync(path.join(checkout, ".git"))) await fs.promises.rm(root, { recursive: true, force: true });
    removed += 1;
  }
  if (removed > 0) onMsg(`GC: removed ${removed} baseline checkout(s) left by an exited process`);
  return removed;
}
