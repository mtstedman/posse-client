// lib/domains/git/functions/workflow-startup-guard.js
// Startup dirty-tree and target-branch guard helpers.

import fs from "fs";
import path from "path";
import {
  getJob,
  getSetting,
  listAllWaitingLanePreparations,
  logEvent,
  poisonWaitingLanePreparation,
  retireWaitingLanePreparation,
} from "../../queue/functions/index.js";
import { LOCK_HOLDING_JOB_STATUSES } from "../../queue/functions/common.js";
import { C } from "../../../shared/format/functions/colors.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { SETTING_KEYS, STARTUP_DIRTY_TREE_POLICY_VALUES } from "../../../catalog/settings.js";
import { WAITING_LANE_NONTERMINAL_STATES } from "../../../catalog/waiting-lane.js";
import { isAbortError, throwIfAborted } from "../../runtime/functions/yield.js";
import {
  filterPosseRuntimePaths,
  hasPosseRuntimeIgnoreBlock,
  isPosseRuntimePath,
  isPosseRuntimeOnlyGitignoreContent,
  posseRuntimeIgnoreBlockLines,
} from "../../runtime/functions/ignore.js";
import { GIT_OPERATION_TIMEOUT_MS, isGitCommandFailure } from "./utils.js";
import {
  preserveDirtyWorktreeSnapshot as nativePreserveDirtyWorktreeSnapshot,
  snapshotAndResetDirtyWorktree,
  withWorktreeLock as nativeWithWorktreeLock,
} from "./worktree.js";
import { readMergeInProgressMarkerState, recoverInterruptedSquash } from "./merge-interrupted-squash.js";
import { temporaryMergeWorktrees } from "./merge-temporary-checkouts.js";
import { settleLandedInterruptedMerge } from "./landed-merge-settlement.js";
import { GIT_WORKFLOW_TASK_TIMEOUT_MS } from "./workflow-context.js";
import {
  firstGitLine,
  gitCommitTimeoutBudget,
  isGitCommitProcessTimeout,
  startupCommitOutcome,
  startupGitErrorDetail,
} from "./workflow-git-utils.js";
import { inspectPreparedWorktreeLockedAsync } from "./prepared-worktree-recovery.js";
import { gitTopLevelAsync } from "./worktree-path.js";
import { reconcileSharedTrunkOperations } from "./shared-trunk.js";
import { gitWorktreeRoot, topLiteralPathspec } from "./project-paths.js";
import { isSubRepositoryStatePorcelainLine } from "./sub-repositories.js";

// Worker setup, reconciliation and staging around the commit's own budget.
const STARTUP_GUARD_WORKER_OVERHEAD_MS = 5 * 60 * 1000;

// The startup commit runs repository hooks like any other commit, so it gets
// the same hook-aware budget. commitTimeoutMs replaces the process limit only
// (tests use a short one to reach the timeout path).
function commitBudget(commitTimeoutMs = null) {
  const budget = gitCommitTimeoutBudget();
  const override = Number(commitTimeoutMs);
  return Number.isSafeInteger(override) && override > 0 ? { ...budget, processTimeoutMs: override } : budget;
}

const LIVE_PREPARATION_JOB_STATUS_SET = new Set(["queued", ...LOCK_HOLDING_JOB_STATUSES]);
const STARTUP_DIRTY_LINES_RECORD_LIMIT = 20;
// The exclude list older SCIP staging wrote into an indexed root's
// placeholder tsconfig.json (GENERATED_INFER_TSCONFIG.exclude in
// atlas/v2/scip/stager.js; unchanged since that writer existed).
const SCIP_GENERATED_TSCONFIG_EXCLUDE = Object.freeze(["node_modules", "dist", "build", "out", "vendor", ".posse", "**/*.min.js"]);

export function waitingLaneStartupInspectionAction(preparation, value, {
  pathExists = false,
  gitJobLive = false,
} = {}) {
  const intentRecoverable = value?.ok === true
    && value.ownershipPhase === "intent"
    && ["preparing_git", "activating"].includes(preparation?.state);
  const intentBeforeAddRecoverable = value?.ok === false
    && value?.status === "inspection_mismatch"
    && value?.ownershipPhase === "intent"
    && value?.registered === false
    && pathExists === false
    && preparation?.state === "preparing_git"
    && gitJobLive === true;
  const preparedAgreement = value?.ok === true
    && value.ownershipPhase === "prepared"
    && value.detached === true
    && preparation?.state !== "active";
  const expectedAttachedOid = String((
    preparation?.state === "active"
      ? (preparation?.applied_git_oid || preparation?.desired_generation?.git_oid || preparation?.desired_git_oid)
      : (preparation?.desired_generation?.git_oid || preparation?.desired_git_oid || preparation?.applied_git_oid)
  ) || "").trim().toLowerCase();
  const attachedAgreement = value?.ok === true
    && value.ownershipPhase === "attached"
    && value.detached === false
    && String(value?.branchName || "").trim().length > 0
    && /^[0-9a-f]{40,64}$/u.test(expectedAttachedOid)
    && String(value?.headOid || "").trim().toLowerCase() === expectedAttachedOid
    && ["active", "activating"].includes(preparation?.state);
  if (intentRecoverable) return "intent_observed";
  if (intentBeforeAddRecoverable) return "intent_pre_add_observed";
  if (attachedAgreement) return "attached_observed";
  if (preparedAgreement) {
    return preparation?.state === "activating"
      ? "prepared_activation_recoverable"
      : "prepared_observed";
  }
  return null;
}

/**
 * Filesystem-first waiting-lane recovery. It records poison/retirement through
 * the queue CAS API but never schedules replacement work; the coordinator runs
 * its demand/job reconciliation only after these observations are returned.
 */
export async function reconcileWaitingLaneFilesystemAtStartupAsync(projectDir, {
  signal = null,
  onMsg = () => {},
  deps = {},
} = {}) {
  const resolveGitTopLevelAsync = deps.gitTopLevelAsync || gitTopLevelAsync;
  const inspectPrepared = deps.inspectPreparedWorktreeLockedAsync
    || inspectPreparedWorktreeLockedAsync;
  const observations = [];
  let preparations = [];
  try {
    // Every row that can still own a *recoverable* filesystem asset, paged to
    // exhaustion. Two bounds matter here and they are not the same bound:
    //
    //   - No lifetime cap. A cap let terminal history whose asset proof was
    //     already cleared hide a newer prepared worktree from startup
    //     recovery (WL-2).
    //   - A state filter. `poisoned` and `retired` are terminal: GC preserves
    //     a poisoned row's asset without clearing `worktree_root`, so the row
    //     is immortal, and re-inspecting it can only re-derive the terminal
    //     disposition it already has. Every such row costs a lock pair and a
    //     native inspect on the boot path, sequentially, so enumerating them
    //     made startup grow without bound in lifetime poison events. Terminal
    //     assets are reclaimed by waiting-lane eviction and worktree GC, which
    //     are the owners of that decision; boot recovery is not.
    preparations = listAllWaitingLanePreparations({
      states: [...WAITING_LANE_NONTERMINAL_STATES],
      withWorktreeAsset: true,
    });
  } catch (error) {
    return [{ action: "unavailable", reason: error?.message || String(error) }];
  }
  // Resolved at most once for the whole reconciliation: `projectDir` is fixed,
  // so the Git top level is too. A failure is cached deliberately — a repo that
  // cannot be resolved will not resolve on the next row either, and re-spawning
  // Git per row is exactly the boot cost this avoids.
  let repositoryRootPromise = null;
  const repositoryRootAsync = () => {
    if (!repositoryRootPromise) {
      repositoryRootPromise = Promise.resolve(resolveGitTopLevelAsync(projectDir, { signal }));
    }
    return repositoryRootPromise;
  };
  for (const preparation of preparations) {
    throwIfAborted(signal);
    const root = preparation.worktree_root
      ? path.resolve(preparation.worktree_root)
      : null;
    const base = {
      work_item_id: preparation.work_item_id,
      state: preparation.state,
      version: preparation.version,
      worktree_root: root,
    };
    if (!root || !preparation.ownership_record_id) {
      if (root && fs.existsSync(root)) {
        const transition = poisonWaitingLanePreparation({
          workItemId: preparation.work_item_id,
          expectedVersion: preparation.version,
          reason: "startup_existing_path_without_ownership",
        });
        observations.push({ ...base, action: "poisoned_preserved", transition });
        onMsg(`startup: preserved unowned prepared path for WI#${preparation.work_item_id}`);
      } else {
        observations.push({ ...base, action: "no_asset" });
      }
      continue;
    }
    try {
      const observed = await inspectPrepared({
        projectDir,
        repositoryRoot: await repositoryRootAsync(),
        worktreeRoot: root,
        preparationId: preparation.ownership_record_id,
        signal,
      });
      const value = observed.inspection?.result || null;
      if (observed.inspection?.available === false) {
        observations.push({ ...base, action: "native_capability_unavailable", reason: observed.inspection.reason });
        continue;
      }
      let gitJobLive = false;
      try {
        gitJobLive = LIVE_PREPARATION_JOB_STATUS_SET.has(getJob(preparation.git_job_id)?.status);
      } catch { /* unavailable queue proof is never treated as recoverable */ }
      const agreementAction = waitingLaneStartupInspectionAction(preparation, value, {
        pathExists: fs.existsSync(root),
        gitJobLive,
      });
      if (agreementAction) {
        observations.push({
          ...base,
          action: agreementAction,
          inspection: value,
        });
        continue;
      }
      if (!fs.existsSync(root) && value?.registered !== true) {
        const transition = retireWaitingLanePreparation({
          workItemId: preparation.work_item_id,
          expectedVersion: preparation.version,
          reason: "startup_prepared_asset_missing",
        });
        observations.push({ ...base, action: "retired_missing", transition, inspection: value });
        continue;
      }
      const transition = poisonWaitingLanePreparation({
        workItemId: preparation.work_item_id,
        expectedVersion: preparation.version,
        reason: `startup_inspection_mismatch:${String(value?.status || value?.reason || "unknown").slice(0, 800)}`,
      });
      observations.push({ ...base, action: "poisoned_preserved", transition, inspection: value });
      onMsg(`startup: preserved unexpected prepared worktree state for WI#${preparation.work_item_id}`);
    } catch (error) {
      observations.push({ ...base, action: "inspection_error_preserved", reason: error?.message || String(error) });
      onMsg(`startup: prepared worktree inspection failed for WI#${preparation.work_item_id}; path preserved`);
    }
  }
  return observations;
}

export function createStartupDirtyGuardHelpers(context) {
  const { projectDir, runGitWorkflowTaskOffMainThread, gitExec, gitExecAsync } = context;
  const preserveDirtyWorktreeSnapshot = context.preserveDirtyWorktreeSnapshot || nativePreserveDirtyWorktreeSnapshot;
  const withWorktreeLock = context.withWorktreeLock || nativeWithWorktreeLock;

  // A merge interrupted mid-gate (crash, Ctrl-C, thread timeout) left its
  // squash staged in the target checkout. Unstage it before the dirty-tree
  // policy reads the tree: policy=commit would otherwise commit a candidate
  // whose gate never finished. The repair takes the merge's worktree lock, so
  // a merge another process is running keeps its staged squash and checkouts.
  // Under policy=block (decision E8) a stale marker cannot prove the staged
  // changes are that squash, so they are kept and reported as dirt instead.
  function recoverInterruptedMerge({ keepStaged = false } = {}) {
    const exec = (args, cwd, options = {}) => gitExec(args, cwd, { timeoutMs: GIT_OPERATION_TIMEOUT_MS, ...options });
    let marker = null;
    let unreadable = false;
    try {
      const found = readMergeInProgressMarkerState(exec, projectDir);
      // Unreadable is not absent: recovery below reports it and keeps it.
      marker = found.state === "present" ? found.marker : null;
      unreadable = found.state === "unreadable";
      if (!marker && !unreadable && temporaryMergeWorktrees(exec, projectDir).length === 0) {
        return { action: "none", marker: null, removedWorktrees: [] };
      }
    } catch {
      return { action: "none", marker: null, removedWorktrees: [] };
    }
    const log = (message, extra = {}) => logEvent({
      event_type: EVENT_TYPES.GIT_MERGE,
      actor_type: EVENT_ACTORS.SYSTEM,
      message,
      event_json: extra.json ? JSON.stringify(extra.json) : undefined,
    });
    try {
      const recovered = withWorktreeLock(projectDir, projectDir, () => recoverInterruptedSquash({
        cwd: projectDir,
        exec,
        // The native snapshot requires the worktree root; projectDir may be nested.
        preserveSnapshot: (dir, found) => preserveDirtyWorktreeSnapshot(gitWorktreeRoot(exec, dir), projectDir, {
          reason: "interrupted-merge-gate",
          branchName: found?.target || null,
          wiId: found?.wi_id ?? null,
          onMsg: (msg) => log(msg),
        }),
        log,
        keepStaged,
        onLandedCommit: (found, landedCommit) => settleLandedInterruptedMerge({ marker: found, landedCommit, cwd: projectDir, git: exec }),
      }));
      // A marker that cannot be read cannot say whether what is staged is an
      // unfinished merge candidate: the dirty-tree policy must not commit it.
      if (recovered.action === "unreadable" && (recovered.stagedFiles == null || recovered.stagedFiles.length > 0)) {
        return { ...recovered, action: "failed", error: `the interrupted merge marker could not be read (${recovered.error}) and changes are staged` };
      }
      return recovered;
    } catch (error) {
      // Only an interrupted squash must stop the boot; leftover checkouts of
      // a merge another process still runs are its own to remove.
      return marker || unreadable
        ? { action: "failed", marker, removedWorktrees: [], error: firstGitLine(error) }
        : { action: "none", marker: null, removedWorktrees: [] };
    }
  }

  function interruptedMergeBlockedResult({ reason, policy, recovery }) {
    return {
      ok: false,
      blocked: true,
      dirty: true,
      policy,
      action: "blocked",
      blockReason: "interrupted_merge",
      dirtyCount: 0,
      dirtyLines: [],
      message: recovery.guidance
        ? `Startup dirty tree guard blocked ${reason} until the target checkout is settled after an unfinished merge: ${recovery.guidance}.`
        : `Startup dirty tree guard blocked ${reason}: a merge interrupted mid-gate left its squash staged and it could not be unstaged (${recovery.error}). Run \`git reset --merge\` in the target checkout, then start again.`,
    };
  }

  // Boot reconciliation surfaces journal/config problems as persisted health,
  // never as a thrown error: the journal rows are durable, so a throw here
  // would recur on every restart as a boot crash loop with no operator
  // recovery path.
  async function reconcileSharedTrunkAtStartup(dir) {
    try {
      return await reconcileSharedTrunkOperations(dir);
    } catch (err) {
      try {
        logEvent({
          event_type: EVENT_TYPES.SHARED_TRUNK_SYNC_UNAVAILABLE,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Shared-trunk startup reconciliation failed: ${err?.message || err}`,
          event_json: JSON.stringify({ error: err?.message || String(err), error_code: err?.code || null, startup: true }),
        });
      } catch { /* health reporting must not block boot */ }
      return { ok: false, error: err?.message || String(err), errorCode: err?.code || null, operations: [], unresolved: [] };
    }
  }
  let projectGitPrefixCache;

  // "" means "git ran and reported a clean tree" (or no repo). An infra
  // failure (git gate busy, posse-git unavailable) must NOT read as clean —
  // the dirty-tree guard would skip preserving uncommitted work — so it
  // propagates and fails the startup step loudly instead.
  function gitStatusPorcelain(cwd = projectDir) {
    try {
      return String(gitExec(["status", "--porcelain"], cwd, { timeoutMs: 5000, trim: false }) || "").replace(/\s+$/u, "");
    } catch (err) {
      if (!isGitCommandFailure(err)) throw err;
      return "";
    }
  }

  // Startup only needs to know which paths are dirty. `--untracked-files=all`
  // recursively expands every untracked directory, which can make Windows boot
  // appear frozen on repos with generated trees. `normal` still reports the
  // directory as dirty and `git add -A -- <dir>` stages it recursively.
  // core.quotePath=false keeps non-ASCII paths as raw UTF-8; the default
  // octal-escaped quoting would be mangled by porcelainPath's backslash
  // normalization and break `git add` during the startup dirty-tree commit.
  function gitStatusPorcelainStartup(cwd = projectDir) {
    try {
      return String(gitExec(["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=normal"], cwd, { timeoutMs: 5000, trim: false }) || "").replace(/\s+$/u, "");
    } catch (err) {
      if (!isGitCommandFailure(err)) throw err;
      return "";
    }
  }

  async function gitStatusPorcelainStartupAsync(cwd = projectDir, { signal = null } = {}) {
    throwIfAborted(signal);
    try {
      return String(await gitExecAsync(["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=normal"], cwd, { timeoutMs: 5000, signal, trim: false }) || "").replace(/\s+$/u, "");
    } catch (err) {
      if (isAbortError(err) || !isGitCommandFailure(err)) throw err;
      return "";
    }
  }

  function porcelainPath(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return "";
    const rawPath = trimmed.length >= 4 && trimmed[2] === " "
      ? trimmed.slice(3)
      : trimmed.replace(/^[ MADRCU?!D]{1,2}\s+/, "");
    return String(rawPath || "")
      .replace(/^"|"$/g, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .trim();
  }

  function projectGitPrefix() {
    if (projectGitPrefixCache !== undefined) return projectGitPrefixCache;
    try {
      const raw = gitExec(["rev-parse", "--show-prefix"], projectDir, { timeoutMs: 5000 }).trim();
      const normalized = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
      projectGitPrefixCache = normalized ? `${normalized}/` : "";
    } catch {
      projectGitPrefixCache = "";
    }
    return projectGitPrefixCache;
  }

  function projectRelativePorcelainPath(filePath) {
    const normalized = String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").trim();
    const prefix = projectGitPrefix();
    if (!prefix) return normalized;
    if (normalized === prefix.slice(0, -1)) return "";
    return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  }

  // Only git reporting that HEAD does not resolve means an unborn repository;
  // a probe that could not run keeps the rules for a repository with history.
  function repositoryHasNoCommits(cwd) {
    try {
      gitExec(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, { timeoutMs: 5000 });
      return false;
    } catch (err) {
      return isGitCommandFailure(err);
    }
  }

  async function repositoryHasNoCommitsAsync(cwd, { signal = null } = {}) {
    try {
      await gitExecAsync(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, { timeoutMs: 5000, signal });
      return false;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return isGitCommandFailure(err);
    }
  }

  function isRuntimePorcelainLine(line, cwd = projectDir) {
    const filePath = projectRelativePorcelainPath(porcelainPath(line));
    if (isPosseRuntimePath(filePath)) {
      const code = String(line || "").trimStart().slice(0, 2);
      // Only untracked/ignored runtime files are harmless. A tracked,
      // modified, or staged runtime path is repository contamination and must
      // reach the startup/merge blocker instead of being hidden by pathname.
      return code === "??" || code === "!!";
    }
    if (filePath !== ".gitignore") return false;
    const code = String(line || "").trim();
    // Untracked .gitignore that posse just created — already handled.
    if (code.startsWith("??")) {
      try {
        const content = fs.readFileSync(path.join(cwd, ".gitignore"), "utf-8");
        return isPosseRuntimeOnlyGitignoreContent(cwd, content)
          || (hasPosseRuntimeIgnoreBlock(content) && repositoryHasNoCommits(cwd));
      } catch {
        return false;
      }
    }
    // Before the first commit Posse stages its own .gitignore, and the
    // bootstrap commit records any .gitignore carrying Posse's block. With no
    // history to protect (and stash impossible), it is not user work to guard.
    if (code.startsWith("A") && repositoryHasNoCommits(cwd)) {
      try {
        return hasPosseRuntimeIgnoreBlock(fs.readFileSync(path.join(cwd, ".gitignore"), "utf-8"));
      } catch {
        return false;
      }
    }
    // Tracked-and-modified .gitignore: a user-controlled file, so we can
    // only safely ignore it if the diff vs HEAD is purely posse-runtime
    // additions under the "# Posse runtime (auto-added)" marker. Anything
    // outside that — a real edit, a deletion, an unrecognized addition —
    // makes us fall through and treat it as a normal uncommitted change.
    if (code.startsWith("M") || code.startsWith(" M") || code.startsWith("MM") || code.startsWith("AM")) {
      return gitignoreDiffIsRuntimeOnly(cwd);
    }
    return false;
  }

  async function isRuntimePorcelainLineAsync(line, cwd = projectDir, { signal = null } = {}) {
    throwIfAborted(signal);
    const filePath = projectRelativePorcelainPath(porcelainPath(line));
    if (isPosseRuntimePath(filePath)) {
      const code = String(line || "").trimStart().slice(0, 2);
      return code === "??" || code === "!!";
    }
    if (filePath !== ".gitignore") return false;
    const code = String(line || "").trim();
    if (code.startsWith("??")) {
      try {
        const content = await fs.promises.readFile(path.join(cwd, ".gitignore"), "utf-8");
        throwIfAborted(signal);
        return isPosseRuntimeOnlyGitignoreContent(cwd, content)
          || (hasPosseRuntimeIgnoreBlock(content) && await repositoryHasNoCommitsAsync(cwd, { signal }));
      } catch (err) {
        if (isAbortError(err)) throw err;
        return false;
      }
    }
    if (code.startsWith("A") && await repositoryHasNoCommitsAsync(cwd, { signal })) {
      try {
        return hasPosseRuntimeIgnoreBlock(await fs.promises.readFile(path.join(cwd, ".gitignore"), "utf-8"));
      } catch {
        return false;
      }
    }
    if (code.startsWith("M") || code.startsWith(" M") || code.startsWith("MM") || code.startsWith("AM")) {
      return await gitignoreDiffIsRuntimeOnlyAsync(cwd, { signal });
    }
    return false;
  }

  // The rules Posse's managed block gained since HEAD, with their
  // multiplicity: the block's rules in the working .gitignore less the
  // block's rules in HEAD's. A diff hunk cannot say which block an added line
  // sits in, so additions are charged against this instead: `logs/` added
  // inside the block is a rule an older Posse wrote, the same text added
  // anywhere else (or added again when the block already held it) is the
  // user's.
  function runtimeGitignoreBlockAdditions(cwd, workingContent, headContent) {
    const counts = new Map();
    for (const rule of posseRuntimeIgnoreBlockLines(cwd, workingContent, { anchorDir: cwd })) {
      counts.set(rule, (counts.get(rule) || 0) + 1);
    }
    for (const rule of posseRuntimeIgnoreBlockLines(cwd, headContent, { anchorDir: cwd })) {
      counts.set(rule, (counts.get(rule) || 0) - 1);
    }
    return counts;
  }

  // Walk hunk bodies. Lines beginning with '+' (but not '+++') are
  // additions; lines beginning with '-' (but not '---') are deletions.
  // Any deletion fails the check immediately — a real user edit might
  // remove a runtime entry, but we don't try to be clever about that.
  // Every addition must be funded by a rule Posse's block gained; one more
  // `logs/` than the block gained is a user rule riding on the same text.
  function diffAddsOnlyRuntimeBlockRules(diff, blockAdditions, { signal = null } = {}) {
    if (!diff || !diff.trim()) return false;
    let sawRuntimeAddition = false;
    const remaining = new Map(blockAdditions);
    for (const rawLine of diff.split("\n")) {
      throwIfAborted(signal);
      if (!rawLine || rawLine.startsWith("diff ") || rawLine.startsWith("index ")
        || rawLine.startsWith("@@") || rawLine.startsWith("+++") || rawLine.startsWith("---")) {
        continue;
      }
      if (rawLine.startsWith("-")) return false;
      if (!rawLine.startsWith("+")) continue;
      const addition = rawLine.slice(1).trim();
      if (!addition) continue;                                  // blank line
      if (addition.startsWith("#")) continue;                    // any comment is fine
      const funded = remaining.get(addition) || 0;
      if (funded > 0) {
        remaining.set(addition, funded - 1);
        sawRuntimeAddition = true;
        continue;
      }
      return false;                                              // unrecognized real change, or a runtime rule outside the block
    }
    return sawRuntimeAddition;
  }

  const GITIGNORE_DIFF_ARGS = ["diff", "--no-color", "--no-ext-diff", "HEAD", "--", ".gitignore"];
  // HEAD's .gitignore; empty when HEAD has none (the file was just added).
  const GITIGNORE_HEAD_ARGS = ["show", "HEAD:./.gitignore"];

  function gitignoreDiffIsRuntimeOnly(cwd) {
    let diff;
    let working;
    try {
      diff = gitExec(GITIGNORE_DIFF_ARGS, cwd, { timeoutMs: 5000, trim: false });
      working = fs.readFileSync(path.join(cwd, ".gitignore"), "utf-8");
    } catch {
      return false;
    }
    let head = "";
    try { head = gitExec(GITIGNORE_HEAD_ARGS, cwd, { timeoutMs: 5000, trim: false }); } catch { /* not in HEAD */ }
    return diffAddsOnlyRuntimeBlockRules(diff, runtimeGitignoreBlockAdditions(cwd, working, head));
  }

  async function gitignoreDiffIsRuntimeOnlyAsync(cwd, { signal = null } = {}) {
    throwIfAborted(signal);
    let diff;
    let working;
    try {
      diff = await gitExecAsync(GITIGNORE_DIFF_ARGS, cwd, { timeoutMs: 5000, signal, trim: false });
      working = await fs.promises.readFile(path.join(cwd, ".gitignore"), "utf-8");
    } catch (err) {
      if (isAbortError(err)) throw err;
      return false;
    }
    throwIfAborted(signal);
    let head = "";
    try {
      head = await gitExecAsync(GITIGNORE_HEAD_ARGS, cwd, { timeoutMs: 5000, signal, trim: false });
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
    return diffAddsOnlyRuntimeBlockRules(diff, runtimeGitignoreBlockAdditions(cwd, working, head), { signal });
  }

  // Porcelain names paths from the repository root, so they are staged with
  // top-anchored pathspecs: a nested project's status also lists dirt outside
  // its directory, which a project-relative pathspec cannot name.
  // (The project directory itself, untracked as a whole, stays unstaged.)
  function porcelainPathsForGitAdd(line) {
    const filePath = porcelainPath(line);
    if (!filePath) return [];
    const parts = filePath.includes(" -> ")
      ? filePath.split(/\s+->\s+/).slice(-1).map((part) => part.replace(/^"|"$/g, "").replace(/\\/g, "/").trim())
      : [filePath];
    return parts.filter((part) => projectRelativePorcelainPath(part)).map(topLiteralPathspec);
  }

  function normalizeStartupDirtyTreePolicy(value) {
    const raw = String(value || "").trim().toLowerCase();
    return STARTUP_DIRTY_TREE_POLICY_VALUES.includes(raw) ? raw : "block";
  }

  function startupDirtyTreePolicy() {
    try {
      return normalizeStartupDirtyTreePolicy(getSetting(SETTING_KEYS.STARTUP_DIRTY_TREE_POLICY));
    } catch {
      return "block";
    }
  }

  function isUnmergedPorcelainLine(line) {
    const code = String(line || "").slice(0, 2);
    return code.includes("U") || code === "AA" || code === "DD";
  }

  function commitHasStagedChanges() {
    try {
      gitExec(["diff", "--cached", "--quiet", "--exit-code"], projectDir, { timeoutMs: 5000 });
      return false;
    } catch {
      return true;
    }
  }

  async function commitHasStagedChangesAsync({ signal = null } = {}) {
    throwIfAborted(signal);
    try {
      await gitExecAsync(["diff", "--cached", "--quiet", "--exit-code"], projectDir, { timeoutMs: 5000, signal });
      return false;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return true;
    }
  }

  function gitShortHead() {
    try {
      return gitExec(["rev-parse", "--short", "HEAD"], projectDir, { timeoutMs: 5000 }).trim();
    } catch {
      return "";
    }
  }

  async function gitShortHeadAsync({ signal = null } = {}) {
    throwIfAborted(signal);
    try {
      return String(await gitExecAsync(["rev-parse", "--short", "HEAD"], projectDir, { timeoutMs: 5000, signal }) || "").trim();
    } catch (err) {
      if (isAbortError(err)) throw err;
      return "";
    }
  }

  function gitHeadOrNull() {
    try {
      return String(gitExec(["rev-parse", "--verify", "HEAD"], projectDir, { timeoutMs: 5000 }) || "").trim() || null;
    } catch {
      return null;
    }
  }

  async function gitHeadOrNullAsync({ signal = null } = {}) {
    throwIfAborted(signal);
    try {
      return String(await gitExecAsync(["rev-parse", "--verify", "HEAD"], projectDir, { timeoutMs: 5000, signal }) || "").trim() || null;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return null;
    }
  }

  function parseStartupCommitState(logLine, stagedText) {
    const [head = "", parents = "", ...subject] = String(logLine || "").split("\n");
    return {
      head: head.trim() || null,
      parents: parents.trim() ? parents.trim().split(/\s+/) : [],
      headSubject: subject.join("\n").trim(),
      stagedFiles: stagedText == null ? null : String(stagedText).split("\n").map((line) => line.trim()).filter(Boolean),
    };
  }

  // Read HEAD, its parents and subject, and the index again after a failed
  // startup commit; the pre-commit dirty lines say nothing about what Git
  // saved before the error.
  function readStartupCommitState() {
    let logLine = "";
    let stagedText = null;
    try { logLine = gitExec(["log", "-1", "--format=%H%n%P%n%s", "HEAD"], projectDir, { timeoutMs: 5000, trim: false }); } catch { /* HEAD unreadable */ }
    try { stagedText = gitExec(["diff", "--cached", "--name-only"], projectDir, { timeoutMs: 5000, trim: false }); } catch { /* index unreadable */ }
    return parseStartupCommitState(logLine, stagedText);
  }

  async function readStartupCommitStateAsync({ signal = null } = {}) {
    let logLine = "";
    let stagedText = null;
    try {
      logLine = await gitExecAsync(["log", "-1", "--format=%H%n%P%n%s", "HEAD"], projectDir, { timeoutMs: 5000, signal, trim: false });
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
    try {
      stagedText = await gitExecAsync(["diff", "--cached", "--name-only"], projectDir, { timeoutMs: 5000, signal, trim: false });
    } catch (err) {
      if (isAbortError(err)) throw err;
    }
    return parseStartupCommitState(logLine, stagedText);
  }

  function startupCommitSubject(message) {
    return String(message || "").split("\n")[0].trim();
  }

  // The block for a startup commit that did not land, built from the work
  // tree as it is now. A HEAD that moved some other way is reported as such
  // instead of as uncommitted work Git may already have saved.
  function startupCommitFailedResult({ reason, policy, dirtyLines, outcome, state, error, timedOut, budget }) {
    const blocked = dirtyTreeBlockedResult({ reason, dirtyLines, policy });
    const timeoutText = timedOut ? ` (the commit did not finish within ${Math.round(budget.processTimeoutMs / 1000)} s)` : "";
    const message = outcome === "head_moved"
      ? `Could not confirm the startup commit: HEAD moved to ${String(state?.head || "").slice(0, 12) || "an unknown commit"} unexpectedly${timeoutText}: ${error}`
      : `Could not commit startup work${timeoutText}: ${error}`;
    return {
      ...blocked,
      message,
      commitOutcome: outcome,
      commitError: error,
      commitTimedOut: Boolean(timedOut),
    };
  }

  function startupHookIncompleteWarning({ commit, dirtyCount, reason, error, budget }) {
    console.log(`  ${C.yellow}[git] Committed ${dirtyCount} startup change(s)${commit ? ` as ${commit}` : ""} before ${reason}, but its post-commit hook did not finish within ${Math.round(budget.processTimeoutMs / 1000)} s (${error}). Effects of that hook, such as a deployment, may be incomplete.${C.reset}`);
  }

  // Older Posse SCIP staging (and scip-typescript's own `--infer-tsconfig`)
  // wrote a placeholder tsconfig.json into the indexed project root for the
  // length of the index. A stage that outlived its owner (SIGINT/kill/crash, a
  // detached indexer) orphaned it — and because it isn't a `.posse/` runtime
  // path, the next boot's dirty-tree guard trips on the untracked file. The
  // stager now keeps its generated project outside the tree; this sweep stays
  // as the fallback for an orphan an older or concurrent process left. It runs
  // ONLY when the file is both untracked AND matches the exact generated
  // signature, so a real (even minimal) user tsconfig is never deleted.
  // Accepts {} (legacy), {compilerOptions:{allowJs:true}} (legacy), and
  // {compilerOptions:{allowJs:true}, exclude:SCIP_GENERATED_TSCONFIG_EXCLUDE}
  // (GENERATED_INFER_TSCONFIG in atlas/v2/scip/stager.js). Any other exclude
  // list is the user's own configuration.
  function isGeneratedInferTsconfigContent(raw) {
    try {
      const parsed = JSON.parse(String(raw || ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const keys = Object.keys(parsed);
      if (keys.length === 0) return true;
      if (!keys.every((k) => k === "compilerOptions" || k === "exclude")) return false;
      if ("exclude" in parsed && !(Array.isArray(parsed.exclude)
        && parsed.exclude.length === SCIP_GENERATED_TSCONFIG_EXCLUDE.length
        && parsed.exclude.every((entry, index) => entry === SCIP_GENERATED_TSCONFIG_EXCLUDE[index]))) return false;
      const compilerOptions = parsed?.compilerOptions;
      return !!compilerOptions
        && Object.keys(compilerOptions).length === 1
        && compilerOptions.allowJs === true;
    } catch {
      return false;
    }
  }

  function tsconfigIsTracked(cwd) {
    try {
      gitExec(["ls-files", "--error-unmatch", "--", "tsconfig.json"], cwd, { timeoutMs: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async function tsconfigIsTrackedAsync(cwd, { signal = null } = {}) {
    throwIfAborted(signal);
    try {
      await gitExecAsync(["ls-files", "--error-unmatch", "--", "tsconfig.json"], cwd, { timeoutMs: 5000, signal });
      return true;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return false;
    }
  }

  function sweepOrphanedInferTsconfig(cwd = projectDir) {
    const target = path.join(cwd, "tsconfig.json");
    let raw;
    try {
      raw = fs.readFileSync(target, "utf-8");
    } catch {
      return false; // no file — nothing to sweep
    }
    if (!isGeneratedInferTsconfigContent(raw)) return false;
    if (tsconfigIsTracked(cwd)) return false;
    try {
      fs.rmSync(target, { force: true });
      console.log(`  ${C.dim}[scip] Removed orphaned infer-tsconfig placeholder from ${cwd}.${C.reset}`);
      return true;
    } catch {
      return false;
    }
  }

  async function sweepOrphanedInferTsconfigAsync(cwd = projectDir, { signal = null } = {}) {
    throwIfAborted(signal);
    const target = path.join(cwd, "tsconfig.json");
    let raw;
    try {
      raw = await fs.promises.readFile(target, "utf-8");
    } catch {
      return false;
    }
    if (!isGeneratedInferTsconfigContent(raw)) return false;
    if (await tsconfigIsTrackedAsync(cwd, { signal })) return false;
    try {
      await fs.promises.rm(target, { force: true });
      console.log(`  ${C.dim}[scip] Removed orphaned infer-tsconfig placeholder from ${cwd}.${C.reset}`);
      return true;
    } catch {
      return false;
    }
  }

  // A sub-repository's own state (an untracked clone, a gitlink whose
  // checkout moved) is that repository's, not uncommitted main work: blocking
  // on it would stop every project with co-dependent repositories, and the
  // commit policy would embed a clone as a gitlink.
  const notSubRepositoryState = (line) => !isSubRepositoryStatePorcelainLine(projectDir, line, projectRelativePorcelainPath);

  // Preserve both porcelain status columns until staging. " M" needs an
  // index update, while "M " is already staged.
  function startupDirtyLines() {
    const status = gitStatusPorcelainStartup(projectDir);
    return status
      .split("\n")
      .filter(notSubRepositoryState)
      .filter(Boolean)
      .filter((line) => !isRuntimePorcelainLine(line, projectDir));
  }

  async function startupDirtyLinesAsync({ signal = null } = {}) {
    throwIfAborted(signal);
    const status = await gitStatusPorcelainStartupAsync(projectDir, { signal });
    const lines = status
      .split("\n")
      .filter(notSubRepositoryState)
      .filter(Boolean);
    const out = [];
    for (const line of lines) {
      throwIfAborted(signal);
      if (!(await isRuntimePorcelainLineAsync(line, projectDir, { signal }))) out.push(line);
    }
    return out;
  }

  function trackedRuntimePaths() {
    const tracked = gitExec(["-c", "core.quotePath=false", "ls-files", "-z"], projectDir, {
      timeoutMs: 5000,
      trim: false,
    });
    return filterPosseRuntimePaths(String(tracked || "").split("\0").filter(Boolean));
  }

  async function trackedRuntimePathsAsync({ signal = null } = {}) {
    throwIfAborted(signal);
    const tracked = await gitExecAsync(["-c", "core.quotePath=false", "ls-files", "-z"], projectDir, {
      timeoutMs: 5000,
      signal,
      trim: false,
    });
    return filterPosseRuntimePaths(String(tracked || "").split("\0").filter(Boolean));
  }

  function trackedRuntimeBlockedResult({ reason, paths, policy }) {
    const preview = paths.slice(0, 12).join(", ");
    return {
      ok: false,
      blocked: true,
      dirty: false,
      policy,
      action: "blocked",
      blockReason: "tracked_runtime_path",
      dirtyCount: 0,
      dirtyLines: [],
      runtimePaths: paths.slice(0, STARTUP_DIRTY_LINES_RECORD_LIMIT),
      message: `Startup repository invariant blocked ${reason}: Git tracks reserved Posse runtime path(s): ${preview}. Remove them from Git tracking, then restart Posse.`,
    };
  }

  function dirtyTreeGuardMessage({ reason, dirtyLines, policy }) {
    const preview = dirtyLines.slice(0, 12).join("\n");
    const more = dirtyLines.length > 12 ? `... and ${dirtyLines.length - 12} more` : "";
    const hasTrackedRuntimePath = dirtyLines.some((line) =>
      isPosseRuntimePath(projectRelativePorcelainPath(porcelainPath(line)))
    );
    const action = hasTrackedRuntimePath
      ? "Remove the reserved Posse runtime path(s) from Git tracking, then restart Posse."
      : dirtyLines.some(isUnmergedPorcelainLine)
      ? "Resolve the conflicted paths, then restart Posse."
      : policy === "commit"
        ? "Commit or stash the remaining changes, then restart Posse."
      : "Commit or stash these changes, or set startup_dirty_tree_policy=commit to let Posse commit them before boot.";
    return [
      `Startup dirty tree guard blocked ${reason}: ${dirtyLines.length} uncommitted change(s) in ${projectDir}.`,
      preview,
      more,
      action,
    ].filter(Boolean).join("\n");
  }

  function dirtyTreeBlockedResult({ reason, dirtyLines: statusLines, policy }) {
    const dirtyLines = statusLines.map((line) => line.trim());
    const hasConflicts = dirtyLines.some(isUnmergedPorcelainLine);
    const hasTrackedRuntimePath = dirtyLines.some((line) =>
      isPosseRuntimePath(projectRelativePorcelainPath(porcelainPath(line)))
    );
    return {
      ok: false,
      blocked: true,
      dirty: true,
      policy,
      action: "blocked",
      blockReason: hasTrackedRuntimePath ? "tracked_runtime_path" : hasConflicts ? "unmerged_paths" : "uncommitted_changes",
      dirtyCount: dirtyLines.length,
      // The porcelain lines that blocked boot, bounded, for the durable block
      // record (recordStartupDirtyTreeBlock).
      dirtyLines: dirtyLines.slice(0, STARTUP_DIRTY_LINES_RECORD_LIMIT),
      message: dirtyTreeGuardMessage({ reason, dirtyLines, policy }),
    };
  }

  function* startupAddCommands(dirtyLines) {
    // Explicit add -A can reject a tracked file's ignored parent even after
    // updating the index. Use -u for tracked edits and deletions, and only
    // add new paths reported by Git after our runtime and sub-repo filters.
    const tracked = new Set();
    const untracked = new Set();
    for (const line of dirtyLines) {
      if (line[1] === " ") continue; // Index-only, including staged deletions.
      const paths = line.startsWith("??") ? untracked : tracked;
      for (const filePath of porcelainPathsForGitAdd(line)) {
        paths.add(filePath);
      }
    }
    for (const [mode, paths] of [["-u", [...tracked]], ["-A", [...untracked]]]) {
      for (let index = 0; index < paths.length; index += 100) {
        yield ["add", mode, "--", ...paths.slice(index, index + 100)];
      }
    }
  }

  function stageDirtyLines(dirtyLines) {
    for (const args of startupAddCommands(dirtyLines)) {
      gitExec(args, projectDir, { timeoutMs: GIT_OPERATION_TIMEOUT_MS });
    }
  }

  async function stageDirtyLinesAsync(dirtyLines, { signal = null } = {}) {
    throwIfAborted(signal);
    for (const args of startupAddCommands(dirtyLines)) {
      throwIfAborted(signal);
      await gitExecAsync(args, projectDir, { timeoutMs: GIT_OPERATION_TIMEOUT_MS, signal });
    }
  }

  function guardStartupDirtyTree({
    reason = "startup",
    policy = null,
    message = "chore: preserve startup work before posse boot",
    onPhase = null,
    commitTimeoutMs = null,
  } = {}) {
    const emitPhase = (detail) => {
      if (typeof onPhase === "function") {
        try { onPhase({ detail }); } catch { /* display callback only */ }
      }
    };
    const mode = normalizeStartupDirtyTreePolicy(policy || startupDirtyTreePolicy());
    emitPhase("checking target tree");
    const trackedRuntime = trackedRuntimePaths();
    if (trackedRuntime.length > 0) {
      emitPhase("target tree tracks reserved runtime paths");
      return trackedRuntimeBlockedResult({ reason, paths: trackedRuntime, policy: mode });
    }
    // Sweep a SCIP infer-tsconfig placeholder orphaned by an interrupted index
    // before measuring dirtiness, so it can't trip the guard.
    sweepOrphanedInferTsconfig(projectDir);
    const interrupted = recoverInterruptedMerge({ keepStaged: mode === "block" });
    if (interrupted.action === "failed") {
      emitPhase("interrupted merge could not be repaired");
      return interruptedMergeBlockedResult({ reason, policy: mode, recovery: interrupted });
    }
    const dirtyLines = startupDirtyLines();
    if (!dirtyLines.length) {
      emitPhase("target tree clean");
      return { ok: true, dirty: false, policy: mode, action: "clean" };
    }
    const hasTrackedRuntimePath = dirtyLines.some((line) =>
      isPosseRuntimePath(projectRelativePorcelainPath(porcelainPath(line)))
    );
    if (hasTrackedRuntimePath || dirtyLines.some(isUnmergedPorcelainLine) || mode !== "commit") {
      emitPhase("target tree has uncommitted changes");
      return dirtyTreeBlockedResult({ reason, dirtyLines, policy: mode });
    }

    const commitMessage = String(message || "chore: preserve startup work before posse boot");
    const budget = commitBudget(commitTimeoutMs);
    let preHead = null;
    let hookIncomplete = null;
    try {
      emitPhase(`staging ${dirtyLines.length} startup change(s)`);
      stageDirtyLines(dirtyLines);
      emitPhase("checking staged changes");
      if (!commitHasStagedChanges()) {
        return {
          ok: true,
          dirty: true,
          policy: mode,
          action: "no_staged_changes",
          dirtyCount: dirtyLines.length,
        };
      }
      preHead = gitHeadOrNull();
      emitPhase("committing startup work (waiting for post-commit hooks)");
      gitExec(["commit", "-m", commitMessage], projectDir, { timeoutMs: budget.processTimeoutMs });
    } catch (err) {
      const detail = startupGitErrorDetail(err);
      if (!preHead) {
        return {
          ...dirtyTreeBlockedResult({ reason, dirtyLines, policy: mode }),
          message: `Could not commit startup work: ${detail}`,
        };
      }
      const timedOut = isGitCommitProcessTimeout(err);
      const state = readStartupCommitState();
      const outcome = startupCommitOutcome({ preHead, ...state, expectedSubject: startupCommitSubject(commitMessage) });
      if (outcome !== "landed") {
        let current = dirtyLines;
        try { current = startupDirtyLines(); } catch { /* keep the lines read before the commit */ }
        return startupCommitFailedResult({ reason, policy: mode, dirtyLines: current, outcome, state, error: detail, timedOut, budget });
      }
      hookIncomplete = { error: detail, timedOut };
    }

    emitPhase("verifying clean tree");
    const remaining = startupDirtyLines();
    if (remaining.length) {
      return {
        ...dirtyTreeBlockedResult({
          reason: `${reason} after auto-commit`,
          dirtyLines: remaining,
          policy: "block",
        }),
        ...(hookIncomplete ? { commitOutcome: "landed", commitError: hookIncomplete.error, commitTimedOut: hookIncomplete.timedOut } : {}),
      };
    }

    const commit = gitShortHead();
    if (hookIncomplete) {
      startupHookIncompleteWarning({ commit, dirtyCount: dirtyLines.length, reason, error: hookIncomplete.error, budget });
    } else {
      console.log(`  ${C.green}[git] Committed ${dirtyLines.length} startup change(s)${commit ? ` as ${commit}` : ""} before ${reason}.${C.reset}`);
    }
    return {
      ok: true,
      dirty: true,
      policy: mode,
      action: "committed",
      dirtyCount: dirtyLines.length,
      commit,
      ...(hookIncomplete ? { hookIncomplete: true, commitError: hookIncomplete.error, commitTimedOut: hookIncomplete.timedOut } : {}),
    };
  }

  async function guardStartupDirtyTreeAsync({
    reason = "startup",
    policy = null,
    message = "chore: preserve startup work before posse boot",
    onPhase = null,
    signal = null,
    commitTimeoutMs = null,
  } = {}) {
    throwIfAborted(signal);
    const emitPhase = (detail) => {
      if (typeof onPhase === "function") {
        try { onPhase({ detail }); } catch { /* display callback only */ }
      }
    };
    emitPhase("reconciling shared-trunk publication journal");
    const sharedTrunkRecovery = await reconcileSharedTrunkAtStartup(projectDir);
    emitPhase("reconciling waiting-lane filesystem");
    const waitingLaneFilesystemRecovery = await reconcileWaitingLaneFilesystemAtStartupAsync(projectDir, {
      signal,
      onMsg: (detail) => emitPhase(detail),
    });
    throwIfAborted(signal);
    const mode = normalizeStartupDirtyTreePolicy(policy || startupDirtyTreePolicy());
    emitPhase("checking target tree");
    const trackedRuntime = await trackedRuntimePathsAsync({ signal });
    if (trackedRuntime.length > 0) {
      emitPhase("target tree tracks reserved runtime paths");
      return {
        ...trackedRuntimeBlockedResult({ reason, paths: trackedRuntime, policy: mode }),
        waitingLaneFilesystemRecovery,
        sharedTrunkRecovery,
      };
    }
    // Sweep a SCIP infer-tsconfig placeholder orphaned by an interrupted index
    // before measuring dirtiness, so it can't trip the guard.
    await sweepOrphanedInferTsconfigAsync(projectDir, { signal });
    throwIfAborted(signal);
    const interrupted = recoverInterruptedMerge({ keepStaged: mode === "block" });
    if (interrupted.action === "failed") {
      emitPhase("interrupted merge could not be repaired");
      return {
        ...interruptedMergeBlockedResult({ reason, policy: mode, recovery: interrupted }),
        waitingLaneFilesystemRecovery,
        sharedTrunkRecovery,
      };
    }
    const dirtyLines = await startupDirtyLinesAsync({ signal });
    throwIfAborted(signal);
    if (!dirtyLines.length) {
      emitPhase("target tree clean");
      return { ok: true, dirty: false, policy: mode, action: "clean", waitingLaneFilesystemRecovery, sharedTrunkRecovery };
    }
    const hasTrackedRuntimePath = dirtyLines.some((line) =>
      isPosseRuntimePath(projectRelativePorcelainPath(porcelainPath(line)))
    );
    if (hasTrackedRuntimePath || dirtyLines.some(isUnmergedPorcelainLine) || mode !== "commit") {
      emitPhase("target tree has uncommitted changes");
      return {
        ...dirtyTreeBlockedResult({ reason, dirtyLines, policy: mode }),
        waitingLaneFilesystemRecovery,
        sharedTrunkRecovery,
      };
    }

    const commitMessage = String(message || "chore: preserve startup work before posse boot");
    const budget = commitBudget(commitTimeoutMs);
    let preHead = null;
    let hookIncomplete = null;
    try {
      emitPhase(`staging ${dirtyLines.length} startup change(s)`);
      await stageDirtyLinesAsync(dirtyLines, { signal });
      throwIfAborted(signal);
      emitPhase("checking staged changes");
      if (!(await commitHasStagedChangesAsync({ signal }))) {
        return {
          ok: true,
          dirty: true,
          policy: mode,
          action: "no_staged_changes",
          dirtyCount: dirtyLines.length,
          waitingLaneFilesystemRecovery,
          sharedTrunkRecovery,
        };
      }
      throwIfAborted(signal);
      preHead = await gitHeadOrNullAsync({ signal });
      emitPhase("committing startup work (waiting for post-commit hooks)");
      await gitExecAsync(["commit", "-m", commitMessage], projectDir, { timeoutMs: budget.processTimeoutMs, signal });
    } catch (err) {
      if (isAbortError(err)) throw err;
      const detail = startupGitErrorDetail(err);
      if (!preHead) {
        return {
          ...dirtyTreeBlockedResult({ reason, dirtyLines, policy: mode }),
          message: `Could not commit startup work: ${detail}`,
          waitingLaneFilesystemRecovery,
          sharedTrunkRecovery,
        };
      }
      const timedOut = isGitCommitProcessTimeout(err);
      const state = await readStartupCommitStateAsync({ signal });
      const outcome = startupCommitOutcome({ preHead, ...state, expectedSubject: startupCommitSubject(commitMessage) });
      if (outcome !== "landed") {
        let current = dirtyLines;
        try {
          current = await startupDirtyLinesAsync({ signal });
        } catch (readErr) {
          if (isAbortError(readErr)) throw readErr;
        }
        return {
          ...startupCommitFailedResult({ reason, policy: mode, dirtyLines: current, outcome, state, error: detail, timedOut, budget }),
          waitingLaneFilesystemRecovery,
          sharedTrunkRecovery,
        };
      }
      hookIncomplete = { error: detail, timedOut };
    }

    throwIfAborted(signal);
    emitPhase("verifying clean tree");
    const remaining = await startupDirtyLinesAsync({ signal });
    if (remaining.length) {
      return {
        ...dirtyTreeBlockedResult({
          reason: `${reason} after auto-commit`,
          dirtyLines: remaining,
          policy: "block",
        }),
        ...(hookIncomplete ? { commitOutcome: "landed", commitError: hookIncomplete.error, commitTimedOut: hookIncomplete.timedOut } : {}),
        waitingLaneFilesystemRecovery,
        sharedTrunkRecovery,
      };
    }

    throwIfAborted(signal);
    const commit = await gitShortHeadAsync({ signal });
    if (hookIncomplete) {
      startupHookIncompleteWarning({ commit, dirtyCount: dirtyLines.length, reason, error: hookIncomplete.error, budget });
    } else {
      console.log(`  ${C.green}[git] Committed ${dirtyLines.length} startup change(s)${commit ? ` as ${commit}` : ""} before ${reason}.${C.reset}`);
    }
    return {
      ok: true,
      dirty: true,
      policy: mode,
      action: "committed",
      dirtyCount: dirtyLines.length,
      commit,
      ...(hookIncomplete ? { hookIncomplete: true, commitError: hookIncomplete.error, commitTimedOut: hookIncomplete.timedOut } : {}),
      waitingLaneFilesystemRecovery,
      sharedTrunkRecovery,
    };
  }

  // The guard's block decision without its commit, for callers that must not
  // change the queue for a run the guard will refuse: `posse go` plans queued
  // work items before the run boots, and the blocked run then exited 2 with
  // the items already moved to planning (fiscal-wizard run
  // 2026-10-01T16-54-02, WI 2 / plan job 16). Returns the guard's blocked
  // result, or ok when the run's guard would pass (clean, or the commit
  // policy would commit the changes). Like the guard, it first sweeps an
  // orphaned SCIP infer-tsconfig placeholder so that file cannot block here.
  async function checkStartupDirtyTreeAsync({
    reason = "startup",
    policy = null,
    signal = null,
  } = {}) {
    throwIfAborted(signal);
    const mode = normalizeStartupDirtyTreePolicy(policy || startupDirtyTreePolicy());
    await sweepOrphanedInferTsconfigAsync(projectDir, { signal });
    const trackedRuntime = await trackedRuntimePathsAsync({ signal });
    if (trackedRuntime.length > 0) {
      return trackedRuntimeBlockedResult({ reason, paths: trackedRuntime, policy: mode });
    }
    // The run's guard unstages an interrupted merge's squash before it reads
    // the tree, so this check must not report that squash as dirt.
    const interrupted = recoverInterruptedMerge({ keepStaged: mode === "block" });
    if (interrupted.action === "failed") {
      return interruptedMergeBlockedResult({ reason, policy: mode, recovery: interrupted });
    }
    const dirtyLines = await startupDirtyLinesAsync({ signal });
    if (!dirtyLines.length) return { ok: true, dirty: false, policy: mode, action: "clean" };
    const hasTrackedRuntimePath = dirtyLines.some((line) =>
      isPosseRuntimePath(projectRelativePorcelainPath(porcelainPath(line)))
    );
    if (hasTrackedRuntimePath || dirtyLines.some(isUnmergedPorcelainLine) || mode !== "commit") {
      return dirtyTreeBlockedResult({ reason, dirtyLines, policy: mode });
    }
    return { ok: true, dirty: true, policy: mode, action: "commit_pending", dirtyCount: dirtyLines.length };
  }

  async function guardStartupDirtyTreeInWorker({
    reason = "startup",
    policy = null,
    message = "chore: preserve startup work before posse boot",
    onPhase = null,
    signal = null,
    timeoutMs = null,
    commitTimeoutMs = null,
  } = {}) {
    throwIfAborted(signal);
    // The worker must outlive the commit's own hook-aware budget, or raising
    // the post-commit hook allowance would let the worker die first.
    const workerTimeoutMs = timeoutMs ?? Math.max(
      GIT_WORKFLOW_TASK_TIMEOUT_MS,
      commitBudget(commitTimeoutMs).processTimeoutMs + STARTUP_GUARD_WORKER_OVERHEAD_MS,
    );
    const sharedTrunkRecovery = await reconcileSharedTrunkAtStartup(projectDir);
    if (typeof onPhase === "function") {
      try { onPhase({ detail: "reconciling waiting-lane filesystem" }); } catch { /* display callback only */ }
    }
    const waitingLaneFilesystemRecovery = await reconcileWaitingLaneFilesystemAtStartupAsync(projectDir, {
      signal,
      onMsg: (detail) => {
        if (typeof onPhase === "function") {
          try { onPhase({ detail }); } catch { /* display callback only */ }
        }
      },
    });
    throwIfAborted(signal);
    const result = await runGitWorkflowTaskOffMainThread("guardStartupDirtyTree", {
      reason,
      policy,
      message,
      ...(commitTimeoutMs ? { commitTimeoutMs } : {}),
    }, {
      onPhase,
      signal,
      timeoutMs: workerTimeoutMs,
    });
    return { ...result, waitingLaneFilesystemRecovery, sharedTrunkRecovery };
  }

  function ensureCleanTargetBranch(reason, { fatalOnFailure = false, logWhenClean = false } = {}) {
    const status = gitStatusPorcelain(projectDir);
    const dirtyLines = status
      .split("\n")
      .filter(notSubRepositoryState)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => !isRuntimePorcelainLine(line, projectDir));
    if (!dirtyLines.length) {
      if (logWhenClean) {
        console.log(`  ${C.green}✓${C.reset} Target worktree clean (${reason}); WI merge state is reported separately`);
      }
      return true;
    }

    try {
      const fileCount = dirtyLines.length;
      const snapshotDir = snapshotAndResetDirtyWorktree(projectDir, projectDir, {
        reason: `target-branch-${reason.replace(/\s+/g, "-")}`,
        branchName: null,
        wiId: null,
        // Keep local ignored assets in the main tree (e.g. .env, node_modules)
        // while still snapshotting/resetting tracked + untracked source edits.
        cleanIgnoredOverride: false,
      });
      if (snapshotDir) {
        console.log(`  ${C.yellow}[git] Preserved ${fileCount} target-branch change(s) to ${snapshotDir} before ${reason}${C.reset}`);
        console.log(`  ${C.dim}[git] To restore later, run 'posse cleanup' and choose snapshot restore.${C.reset}`);
        logEvent({
          event_type: EVENT_TYPES.GIT_TARGET_BRANCH_SNAPSHOTTED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Snapshotted ${fileCount} target-branch change(s) to ${snapshotDir} before ${reason}`,
          event_json: JSON.stringify({ reason, file_count: fileCount, snapshot_dir: snapshotDir }),
        });
      } else {
        console.log(`  ${C.yellow}[git] Cleared ${fileCount} target-branch change(s) before ${reason}${C.reset}`);
        logEvent({
          event_type: EVENT_TYPES.GIT_TARGET_BRANCH_CLEARED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Cleared ${fileCount} target-branch change(s) before ${reason} (snapshot skipped or empty)`,
          event_json: JSON.stringify({ reason, file_count: fileCount }),
        });
      }
      return true;
    } catch (err) {
      const msg = `Could not clean target branch before ${reason}: ${err.message.split("\n")[0]}`;
      if (fatalOnFailure) {
        throw new Error(msg);
      }
      console.log(`  ${C.red}[git] ${msg}${C.reset}`);
      return false;
    }
  }

  function ensureCleanTargetBranchAsync(reason, options = {}, workerOptions = {}) {
    return runGitWorkflowTaskOffMainThread("ensureCleanTargetBranch", {
      reason,
      options,
    }, workerOptions);
  }

  /**
   * Audit all WI worktrees/branches for dirty state (uncommitted changes,
   * unmerged branches, etc). Returns an array of { wiId, title, branchName, wtDir, issues[] }.
   */

  return {
    checkStartupDirtyTreeAsync,
    ensureCleanTargetBranch,
    ensureCleanTargetBranchAsync,
    guardStartupDirtyTree,
    guardStartupDirtyTreeAsync,
    guardStartupDirtyTreeInWorker,
    isRuntimePorcelainLine,
    sweepOrphanedInferTsconfig,
    sweepOrphanedInferTsconfigAsync,
  };
}
