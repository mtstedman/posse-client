import { assertSubRepositoryPathsPreserved, inspectSubRepositoryMerge, landSubRepositorySquashes, mountSubRepositoryCandidates, mountedSubRepositoryInputs,
  prepareSubRepositorySquashes, subRepositoryMergeHeads, subRepositoryMergeHeadsUnchanged } from "./sub-repository-merge.js";
import { isSubRepositoryStatePorcelainLine } from "./sub-repositories.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { warmSubRepositoryAtlasAfterLanding } from "../../worker/functions/helpers/sub-repository-atlas.js";
import { acceptanceMergeDeferral, rebindAcceptanceDecisionsAfterRefresh } from "../../queue/functions/acceptance.js";
import { isNativePulseColdError } from "./native/invoke.js";
import { recordTargetDebt } from "./merge-target-debt-store.js";
import { compactMergeGateOutcome } from "./merge-gate-outcome-record.js";
import { completeProvenMergingGates, currentMergeRecord, recordedMergeHashes, recordLandedMergeEvidence, settleLandedInterruptedMerge, workItemsWithResolvingMergeAnswers } from "./landed-merge-settlement.js";
export { recordTargetDebt } from "./merge-target-debt-store.js";
import { mergeTestWaiverCovers } from "./merge-test-waiver.js";
import { mergeCheckBlocks, mergeGateOutcomeFromResults, stampMergeGateDecision } from "./merge-check-blocking.js";
// lib/domains/git/functions/workflow-merge.js
// Merge workflow helpers for WI branches and target branch advancement.

import fs from "fs";
import path from "path";
import { finalizeApprovedWorkItemMerge, getSetting, getWorkItem, latestWorkItemReopen, getWorkItemMergeDependencies, listJobsByWorkItem, listWorkItems, listCrossWiMergeBlockers, logEvent, mergeVerificationDebtWaiver, mergeVerificationDebtWaiverCovers, currentMergeVerificationApproval, rebindMergeVerificationReviewAfterRefresh, updateWorkItemMetadata } from "../../queue/functions/index.js";
import { C } from "../../../shared/format/functions/colors.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import "./hooks.js";
import { warmAtlasMergedToMainNow } from "../../integrations/functions/atlas.js";
import { emitEmbeddingsResume as emitAtlasV2EmbeddingsResume, emitMainAdvanced as emitAtlasV2MainAdvanced, emitMergedToMain as emitAtlasV2MergedToMain, isAtlasV2EmissionEnabled } from "../../atlas/classes/v2/PipelineHooks.js";
import { GIT_OPERATION_TIMEOUT_MS } from "./utils.js";
import { findLegacyWorktreeForWi as nativeFindLegacyWorktreeForWi, preserveDirtyWorktreeSnapshot as nativePreserveDirtyWorktreeSnapshot, worktreePath as nativeWorktreePath, withWorktreeLock as nativeWithWorktreeLock } from "./worktree.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { GIT_WORKFLOW_TASK_TIMEOUT_MS } from "./workflow-context.js";
import { GIT_MERGE_TIMEOUT_MS, isGitTimeoutError, timedOutMergeCommitLanded } from "./workflow-git-utils.js";
import { DETERMINISTIC_MERGE_FAILURE_KEY, mergeFailureHeadsUnchanged, mergeConflictSummary, resolveHandoffMergeConflicts } from "./handoff-conflict-resolution.js";
import { CLOSEOUT_TEST_TIMEOUT_MS, closeoutTestCommandFromJobs, droppableHandoffSyncJobIds, refreshBranchForCloseout, runCloseoutTestCommandSync } from "./merge-closeout.js";
import { conflictFilesFromMergeError, parkedMergeGuidance } from "./merge-park-guidance.js";
import { runDeclaredMergeCandidateChecks, withTemporaryMergeCandidateCheckout } from "./merge-candidate-checks.js";
import { createTemporaryMergeCheckoutPath, removeTemporaryMergeCheckout } from "./merge-temporary-checkouts.js";
import { classifyMergeTargetDebt, classifyUnavailableMergeCheck } from "./merge-target-debt.js";
import { boundMergeGateEvidence, mergeCheckFailureSummary, mergeGateOutputTail, orderedMergeGateResults } from "./merge-failure-diagnostics.js";
import { MERGE_CHECK_FAILURE_KINDS, MERGE_CLOSEOUT_WORKTREE_PREFIX, MERGE_GATE_STORED_RESULTS, MERGE_GATE_TASK_RESERVE_MS, MERGE_GATE_WALL_BUDGET_MS, MERGE_TARGET_COMPARISON_OUTCOMES, MERGE_TARGET_DEBT_OUTCOMES } from "../../../catalog/verification.js";
import { interruptedMergeOutstanding, readMergeInProgressMarker, readMergeInProgressMarkerState, recoverInterruptedSquash as recoverInterruptedSquashIn, removeMergeInProgressMarker, writeMergeInProgressMarker } from "./merge-interrupted-squash.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { runImmediateTransaction } from "../../queue/functions/common.js";
import { passingReceiptCommits, postChangeReceiptsAtCommit } from "../../queue/functions/verification-receipts.js";
import { mergeToSharedTrunkAsync } from "./shared-trunk.js";
import { SHARED_TRUNK_SESSION_USER_TRAILER } from "../../../catalog/shared-trunk.js";
import { getLivePairingState } from "../../pairing/functions/state.js";
import { filterPosseRuntimePaths } from "../../runtime/functions/ignore.js";
import { isAbortError } from "../../runtime/functions/yield.js";
import { recordReviewedSourceMerge, reviewedSourceMergeTrailer } from "./reviewed-source-merge.js";
import { recordMergedSource } from "./merged-source.js";
import { isStillMergeWork } from "./merge-work.js";
import { commitMessageAfterHooks, postCommitFailureSummary, runCommitHook } from "./squash-commit-hooks.js";
import { advanceBranch, assertBranchInPlace, behindHeadGuidance, checkoutCollisions, moveCheckout, pathsBehindHead, takeBackUnfinishedMove, treeChanges } from "./target-checkout-move.js";
import { unfinishedOperation } from "./checkout-ownership.js";
import { crossWiImportsFromSentBackSources } from "../../queue/functions/cross-wi-deps.js";
import { dependencyInstallLockHeld } from "../../../shared/concurrency/functions/dependency-install-lock.js";
import { gitNameList, gitProjectPrefix, gitWorktreeRoot, rememberCheckoutPaths, repoPathToProjectPath, topLiteralPathspec } from "./project-paths.js";

// A failure the target comparison proved is target debt proceeds unless the
// operator turned that off.
function allowProvenMergeDebt() {
  return getSetting(SETTING_KEYS.MERGE_TARGET_DEBT_AUTO_PROCEED) !== "false";
}

function reservedRuntimeMergeError(paths = []) {
  const blocked = filterPosseRuntimePaths(paths);
  const error = new Error(
    `Merge candidate contains reserved Posse runtime path(s): ${blocked.slice(0, 10).join(", ")}. Remove them from the source branch before retrying.`,
  );
  error.code = "GIT_RESERVED_RUNTIME_PATH";
  error.runtimePaths = blocked;
  return error;
}


// The branch no longer holds the commit the merge was asked for: work
// committed after the request is not the operator's to merge
// (85bd754 operator merge recheck F1).
function sourceMovedMergeError(branch, expected, found) {
  const error = new Error(`Merge of ${branch} stopped: the branch moved from ${String(expected || "nothing").slice(0, 12)} to ${String(found).slice(0, 12)} since the merge was asked for`);
  error.code = "POSSE_MERGE_SOURCE_MOVED";
  return error;
}

// Staged changes in the target checkout the merge did not make, found just
// before its squash: the squash would carry them into the candidate it
// verifies and commits, or a failure's reset would discard them (19a0a31
// branch deletion review 4). Nothing is undone: nothing was done.
// `during`: staged while the merge ran, at a path its squash changes (19a0a31
// recheck 1), whatever was staged (19a0a31 isolated squash review 2): the
// checkout is not touched.
function targetStagedMergeError(branch, targetBranch, paths, { during = false } = {}) {
  const named = paths.slice(0, 10).join(", ");
  const list = named ? ` (${named}${paths.length > 10 ? ", ..." : ""})` : "";
  const error = new Error(during
    ? `Changes the merge of ${branch} did not make were staged in the ${targetBranch} checkout while it ran${list}; nothing was merged and they are left staged. Commit or unstage them, then merge again`
    : `The ${targetBranch} checkout has staged changes the merge of ${branch} did not make${list}; nothing was merged and they are left staged. Commit or unstage them, then merge again`);
  error.code = "POSSE_MERGE_TARGET_STAGED";
  return error;
}

// Tracked files edited or deleted in the target checkout, not staged, where
// the squash changes them: the checkout is not touched.
function targetEditedMergeError(branch, targetBranch, paths) {
  const error = new Error(`The ${targetBranch} checkout has uncommitted changes where the merge of ${branch} changes files (${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", ..." : ""}); nothing was merged and they are left as they are. Commit or restore them, then merge again`);
  error.code = "POSSE_MERGE_TARGET_EDITED";
  return error;
}

function untrackedPathMergeError(paths) {
  const error = new Error(`Untracked files in the target checkout would be overwritten by the merge: ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", ..." : ""}`);
  error.untrackedBlockers = paths;
  return error;
}

// A squash that conflicts where nothing here resolves it: nothing was merged
// and the target checkout was never touched. `conflictFiles` names the
// conflicts merge-tree reported; its CONFLICT messages are the error's
// output, as `git merge` prints them. `transient`: the handoff resolver
// could not run, so the conflict is not known to be the content's.
function squashConflictError(branch, targetBranch, squash, files, { transient = false } = {}) {
  const lines = squash.messages.filter(({ type }) => /^CONFLICT\b/u.test(type)).map(({ text }) => text).filter(Boolean);
  const named = files.slice(0, 10).join(", ");
  const error = new Error(`Merging ${branch} into ${targetBranch} conflicts${named ? ` in ${named}${files.length > 10 ? ", ..." : ""}` : ""}; nothing was merged`);
  error.stdout = lines.join("\n");
  error.conflictFiles = files;
  error.resolverTransient = transient;
  return error;
}

// Somebody's merge, rebase or bisect began in the target checkout after the
// preflight: the branch and the commit they began from are theirs
// (a19aa6899 review D9).
function targetBusyMergeError(branch, targetBranch, operation) {
  const error = new Error(`The ${targetBranch} checkout has ${operation} under way, begun while ${branch} was being merged; nothing was committed there. Finish or abort it, then merge again`);
  error.code = "POSSE_MERGE_TARGET_BUSY";
  return error;
}

// `git commit`'s cleanup of a message it opened no editor for: trailing
// whitespace, runs of blank lines and leading and trailing blank lines go.
function cleanCommitMessage(text) {
  const lines = [];
  for (const line of String(text || "").replace(/\r\n/gu, "\n").split("\n").map((entry) => entry.replace(/\s+$/u, ""))) {
    if (line === "" && (lines.length === 0 || lines[lines.length - 1] === "")) continue;
    lines.push(line);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

// The message `git commit -m … -m …` makes: its paragraphs, blank-line apart.
function commitMessageOfArgs(args) {
  const paragraphs = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-m") paragraphs.push(String(args[index + 1] ?? ""));
  }
  return paragraphs.join("\n\n");
}

function ignoredPathCollisionMergeError(paths = []) {
  const error = new Error(
    `Merge would overwrite ignored local file(s) in the target checkout: ${paths.slice(0, 10).join(", ")}. Move or remove them, then retry.`,
  );
  error.code = "GIT_IGNORED_PATH_COLLISION";
  error.ignoredPaths = paths;
  return error;
}

export function createMergeWorkflowHelpers(context, {
  ensureCleanTargetBranch,
  isRuntimePorcelainLine,
  sourceWorktreeDirtyState,
  sweepOrphanedInferTsconfig,
  validatePushCandidateAsync = async () => ({ ok: true }),
  runCloseoutTestCommand = runCloseoutTestCommandSync,
}) {
  const { projectDir, currentTargetBranch, runGitWorkflowTaskOffMainThread, gitExec, gitExecAsync } = context;
  const withWorktreeLock = context.withWorktreeLock || nativeWithWorktreeLock;
  const preserveDirtyWorktreeSnapshot = context.preserveDirtyWorktreeSnapshot || nativePreserveDirtyWorktreeSnapshot;
  const canonicalWorktreePath = context.worktreePath || nativeWorktreePath;
  const findLegacyWorktreeForWi = context.findLegacyWorktree || nativeFindLegacyWorktreeForWi;

  function gitDiffStat(mergeBase, branch, cwd) {
    try {
      const raw = gitExec(["diff", "--stat", `${mergeBase}...refs/heads/${branch}`], cwd, { timeoutMs: GIT_OPERATION_TIMEOUT_MS });
      return raw.trim().split("\n").filter(l => l.trim());
    } catch {
      return [];
    }
  }

  function gitDiffStatAsync(mergeBase, branch, cwd = projectDir, workerOptions = {}) {
    return runGitWorkflowTaskOffMainThread("gitDiffStat", { mergeBase, branch, cwd }, workerOptions);
  }

  /**
   * Merge a WI branch into the explicit target branch (master/main).
   * Checks out the target branch first, stashing any uncommitted changes.
   */

  // Set while a merge runs (rememberCheckoutPaths).
  let rememberedPaths = null;

  function gitMergeExec(args, cwd, { trim = true, input } = {}) {
    const run = () => gitExec(args, cwd, { timeoutMs: GIT_MERGE_TIMEOUT_MS, trim, ...(input == null ? {} : { input }) });
    return rememberedPaths ? rememberedPaths(args, cwd, run) : run();
  }

  // The native snapshot captures a whole worktree and requires its root; the
  // target checkout `cwd` may be a project nested in its repository.
  function snapshotTargetCheckout(cwd, options) {
    return preserveDirtyWorktreeSnapshot(gitWorktreeRoot(gitMergeExec, cwd), projectDir, options);
  }

  function gitMergeExecAsync(args, cwd, { trim = true } = {}) {
    return gitExecAsync(args, cwd, { timeoutMs: GIT_MERGE_TIMEOUT_MS, trim });
  }

  function firstGitLine(err) {
    return String(err?.stderr || err?.stdout || err?.message || err || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)[0] || "unknown git error";
  }

  function expectedSquashSubject(branch, mergeTargetBranch = currentTargetBranch()) {
    const targetBranch = mergeTargetBranch;
    return `Squash merge ${branch} into ${targetBranch}`;
  }

  /**
   * The refusal for a merge whose caller named the work it asked for
   * (`expectedWork`: { branch, reopenEventId }) when the work item has been
   * reopened or moved to another branch since; null when it is that work.
   * Read on the thread the caller dispatched from, which reads the queue the
   * caller read.
   */
  function expectedWorkSuperseded(branch, wiId, expectedWork, targetBranch, log) {
    if (wiId == null || !expectedWork) return null;
    if (isStillMergeWork(wiId, expectedWork)) return null;
    const message = `Merge of ${branch} not started: WI#${wiId} was reopened or moved to another branch since the merge was asked for`;
    log(message, { json: { branch, target: targetBranch, superseded: true, expected_branch: expectedWork.branch,
      expected_reopen_event_id: expectedWork.reopenEventId ?? null, branch_now: getWorkItem(wiId)?.branch_name ?? null } });
    return { ok: false, superseded: true, reason: "work_item_superseded", message };
  }

  function sourceMovedResult(branch, expected, found, targetBranch, log) {
    const { message } = sourceMovedMergeError(branch, expected, found);
    log(message, { json: { branch, target: targetBranch, superseded: true, source_moved: true, expected_source_head: expected, source_head: found } });
    return { ok: false, superseded: true, reason: "source_moved", message };
  }

  async function canonicalSquashMergeEvidence(workItem, cwd = projectDir, {
    targetBranch = currentTargetBranch(),
  } = {}) {
    const branch = String(workItem?.branch_name || "").trim();
    const mergeBase = String(workItem?.merge_base_hash || "").trim();
    if (!branch || branch === targetBranch || !/^[0-9a-f]{40}$/i.test(mergeBase)) return null;
    const updatedAtMs = Date.parse(String(workItem?.updated_at || ""));
    if (!Number.isFinite(updatedAtMs)) return null;
    const reopen = latestWorkItemReopen(workItem.id);
    let rows;
    try {
      rows = await gitMergeExecAsync([
        "log",
        "--format=%H%x09%ct%x09%s",
        `${mergeBase}..refs/heads/${targetBranch}`,
      ], cwd);
    } catch {
      return null;
    }
    const expectedSubject = expectedSquashSubject(branch, targetBranch);
    for (const row of rows.split("\n")) {
      const [mergeHash = "", committedAt = "", ...subjectParts] = row.split("\t");
      if (subjectParts.join("\t") !== expectedSubject || !/^[0-9a-f]{40}$/i.test(mergeHash)) continue;
      // The merge's own record (its evidence, or its whole settlement)
      // follows its commit and moves updated_at, however long its hooks
      // took. It names the reopen it followed, so it stands until a later
      // one (d1958e7 follow-up F2), without a clock allowance.
      if (currentMergeRecord(workItem, mergeHash, reopen)) return { mergeHash, targetBranch, branch };
      // A record that a reopen followed says the commit is the earlier
      // work's, whatever its second (73e8177 review): clocks are only for a
      // commit nothing recorded.
      if (recordedMergeHashes(workItem).includes(mergeHash)) continue;
      const committedAtMs = Number(committedAt) * 1000;
      // Git commit timestamps have one-second precision while SQLite rows have
      // millisecond precision. Permit only that truncation window, on the Git
      // time alone; an older canonical commit must not re-close a work item
      // that was later reopened, nor one reopened within that second.
      if (!Number.isFinite(committedAtMs) || committedAtMs + 999 < updatedAtMs) continue;
      if (reopen && (reopen.atMs == null || reopen.atMs >= committedAtMs)) continue;
      return { mergeHash, targetBranch, branch };
    }
    return null;
  }

  async function reconcileCanonicalSquashMergeWorkItems(cwd = projectDir) {
    const targetBranch = currentTargetBranch();
    const result = { reconciled: 0, inspected: 0, failures: [] };
    // An interrupted merge's marker settles its own work item: merged, its
    // gate evidence and its gate together (settleLandedInterruptedMerge).
    // Setting merged here first left the marker's repair nothing to do. A
    // marker that cannot be read may be any work item's: wait for it.
    const pending = readMergeInProgressMarkerState(gitMergeExec, cwd);
    if (pending.state === "unreadable") return { ...result, deferred: "interrupted_merge_marker_unreadable" };
    const markerOwns = (workItem) => pending.state === "present"
      && (Number(pending.marker.wi_id) === Number(workItem.id) || pending.marker.branch === workItem.branch_name);
    const answering = workItemsWithResolvingMergeAnswers();
    for (const workItem of listWorkItems(["complete", "failed"])) {
      if (!workItem || markerOwns(workItem)) continue;
      if (workItem.merge_state === "merged") {
        // Merged before the gate that asked for it completed (an operator
        // merge sets merged itself, then stops): only the proven gate is
        // left (d1958e7 follow-up F4). Its branch may be cleaned up already.
        if (answering.has(Number(workItem.id))) completeMergedWorkItemGates(workItem, targetBranch, cwd, result);
        continue;
      }
      if (!workItem.branch_name) continue;
      result.inspected += 1;
      const reopenBefore = latestWorkItemReopen(workItem.id)?.id ?? null;
      const evidence = await canonicalSquashMergeEvidence(workItem, cwd, { targetBranch });
      if (!evidence) continue;
      // The proof is of the work item as it was read; Git was awaited since,
      // and a reopen, a new branch or any write in between makes it another
      // work item's (d1958e7 recovery review F2). Checked again in the one
      // transaction that applies the proof, so nothing slips between.
      const unchanged = (current) => !!current && current.updated_at === workItem.updated_at
        && current.status === workItem.status && current.merge_state === workItem.merge_state
        && current.branch_name === workItem.branch_name && current.merge_base_hash === workItem.merge_base_hash
        && (latestWorkItemReopen(workItem.id)?.id ?? null) === reopenBefore;
      try {
        const applied = runImmediateTransaction(getDb(), () => {
          if (!unchanged(getWorkItem(workItem.id))) return null;
          recordReviewedSourceMerge({ workItemId: workItem.id, mergeHash: evidence.mergeHash, cwd, git: gitMergeExec });
          // First: once merged, the work item is no longer inspected here,
          // and a gate left resolving would stay so.
          const gates = completeProvenMergingGates(workItem.id, evidence.mergeHash);
          const settled = finalizeApprovedWorkItemMerge(workItem.id);
          // Rolls the proof and the gates back with it.
          if (!settled?.ok) throw Object.assign(new Error(settled?.reason || "queue_settlement_failed"), { settlementReason: true });
          return { completedGates: gates };
        });
        if (!applied) {
          result.changed = [...(result.changed || []), workItem.id];
          continue;
        }
        const { completedGates } = applied;
        logEvent({
          work_item_id: workItem.id,
          event_type: EVENT_TYPES.WORK_ITEM_MERGED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Recovered canonical squash merge of ${evidence.branch} into ${evidence.targetBranch} at ${evidence.mergeHash}`,
          event_json: JSON.stringify({
            branch: evidence.branch,
            target_branch: evidence.targetBranch,
            merge_hash: evidence.mergeHash,
            recovered: "canonical_squash_commit",
            completed_gates: completedGates,
          }),
        });
        result.reconciled += 1;
      } catch (err) {
        result.failures.push({ work_item_id: workItem.id, reason: err?.settlementReason ? err.message : firstGitLine(err) });
      }
    }
    return result;
  }

  // The gates of a merged work item whose merge its record names and the
  // target holds. Nothing else: the work item is already merged.
  function completeMergedWorkItemGates(workItem, targetBranch, cwd, result) {
    for (const mergeHash of recordedMergeHashes(workItem)) {
      try {
        if (!currentMergeRecord(workItem, mergeHash)) continue;
        try {
          gitMergeExec(["merge-base", "--is-ancestor", mergeHash, `refs/heads/${targetBranch}`], cwd);
        } catch (error) {
          if (error?.status === 1) continue;
          throw error;
        }
        const completed = completeProvenMergingGates(workItem.id, mergeHash);
        if (completed.length === 0) continue;
        result.completedGates = [...(result.completedGates || []), ...completed];
        logEvent({
          work_item_id: workItem.id,
          event_type: EVENT_TYPES.WORK_ITEM_STATUS_CHANGED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Completed the merge answer${completed.length === 1 ? "" : "s"} of ${completed.map((id) => `gate #${id}`).join(", ")}: its merge landed at ${mergeHash}`,
          event_json: JSON.stringify({ merge_hash: mergeHash, completed_gates: completed, recovered: "merged_work_item_gate" }),
        });
        return;
      } catch (err) {
        result.failures.push({ work_item_id: workItem.id, reason: firstGitLine(err) });
        return;
      }
    }
  }

  function squashCommitArgs(subject, sharedTrunkOperationId = null, wiId = null, source = null) {
    const args = ["commit", "-m", subject];
    const reviewedSource = reviewedSourceMergeTrailer(wiId, source?.sourceHead);
    if (reviewedSource) args.push("-m", reviewedSource);
    if (source) {
      // Keep the recovery subject stable, but preserve the work's descriptive
      // commit subjects in the squash body instead of losing them on main.
      const subjects = gitMergeExec(["log", "--no-merges", "--format=%s", "--max-count=50",
        `refs/heads/${source.targetBranch}..${source.sourceHead}`, "--"], source.cwd);
      if (subjects.trim()) {
        const changes = subjects.slice(0, 12000).split("\n").filter(Boolean).map((line) => `- ${line}`).join("\n");
        args.push("-m", `Included changes:\n${changes}`);
      }
    }
    if (sharedTrunkOperationId) {
      args.push("-m", `Posse-Shared-Trunk-Operation: ${sharedTrunkOperationId}`);
      const session = getLivePairingState();
      if (session?.phase === "active" && session.shared_branch === (source?.targetBranch || currentTargetBranch())) {
        if (!session.remote_session_id || !session.instance_id) {
          throw Object.assign(new Error("Active session commit identity is incomplete"), {
            code: "session_commit_identity_unavailable",
          });
        }
        args.push("-m", `${SHARED_TRUNK_SESSION_USER_TRAILER}: ${session.remote_session_id}:${session.instance_id}`);
      }
    }
    const delegation = workItemMetadata(wiId)?.session_delegation;
    if (delegation?.originator_instance_id && Number.isSafeInteger(Number(delegation.origin_work_item_id))) {
      args.push(
        "-m",
        `Posse-Origin-Work-Item: ${String(delegation.originator_instance_id).slice(0, 128)}:${Number(delegation.origin_work_item_id)}`,
      );
    }
    return args;
  }

  function workItemMetadata(wiId) {
    if (wiId == null) return {};
    try {
      const parsed = JSON.parse(getWorkItem(wiId)?.metadata_json || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // The branches' own commits. A bare name is a tag's first, and what was
  // reviewed and tested was then looked up at another commit than the one the
  // squash takes (a19aa6899 review D5).
  function mergeHeads(branch, targetBranch, cwd) {
    const commitOf = (name) => gitMergeExec(["rev-parse", "--verify", `refs/heads/${name}^{commit}`], cwd);
    try {
      return { branchHead: commitOf(branch), targetHead: commitOf(targetBranch) };
    } catch {
      return { branchHead: null, targetHead: null };
    }
  }

  function recordDeterministicMergeFailure(wiId, branch, targetBranch, heads, error, files = [], subRepositories = []) {
    if (wiId == null || !heads?.branchHead || !heads?.targetHead) return;
    const metadata = workItemMetadata(wiId);
    metadata[DETERMINISTIC_MERGE_FAILURE_KEY] = {
      branch,
      target_branch: targetBranch,
      branch_head: heads.branchHead,
      target_head: heads.targetHead,
      error: String(error || "").slice(0, 1000),
      files: (Array.isArray(files) ? files : []).slice(0, 50),
      // A merge across repositories also depends on each nested repository's heads.
      ...(subRepositories.length ? { sub_repositories: subRepositories } : {}),
      recorded_at: new Date().toISOString(),
    };
    updateWorkItemMetadata(wiId, metadata);
  }

  function clearDeterministicMergeFailure(wiId) {
    if (wiId == null) return;
    const metadata = workItemMetadata(wiId);
    if (!Object.prototype.hasOwnProperty.call(metadata, DETERMINISTIC_MERGE_FAILURE_KEY)) return;
    delete metadata[DETERMINISTIC_MERGE_FAILURE_KEY];
    updateWorkItemMetadata(wiId, metadata);
  }

  // After the merge commit: a failure merged under a waiver, or a check
  // unavailable on the target too, is recorded on this work item at its merge
  // commit (the push offer warns about it); a check that passed clears earlier
  // entries for the same command at commits the merge contains. Main's
  // entries only: nested results were recorded as their repositories landed
  // (landSubRepositorySquashes). The libraries the merge landed before this
  // commit settle with it (settleMainPendingRounds).
  //
  // All of it is one strict transaction, with the record that tells a repair
  // of the same marker the evidence is there (7f7a234 review F2): written
  // best-effort, a failed write lost the evidence while the pending rounds
  // were cleared. It throws when it cannot be written; the caller keeps the
  // marker, and the interrupted-merge repair records it from there.
  function settleLandedMergeEvidence({ wiId, mergeHash, targetBranch, outcome, cwd = projectDir, reopenEventId = undefined }) {
    const record = outcome ? compactMergeGateOutcome(outcome) : null;
    recordLandedMergeEvidence({ wiId, mergeHash, targetBranch, record, cwd, git: gitMergeExec, reopenEventId });
  }

  function branchCheckoutPaths(branch, cwd) {
    try {
      const listing = gitMergeExec(["worktree", "list", "--porcelain"], cwd, { trim: false });
      const paths = [];
      let current = null;
      for (const line of String(listing || "").split("\n")) {
        if (line.startsWith("worktree ")) current = line.slice("worktree ".length).trim();
        else if (current && line.trim() === `branch refs/heads/${branch}`) paths.push(path.resolve(current));
      }
      return paths;
    } catch {
      return null;
    }
  }

  function workItemWorktreeDir(wiId) {
    const canonical = canonicalWorktreePath(projectDir, wiId);
    if (fs.existsSync(canonical)) return canonical;
    const legacy = findLegacyWorktreeForWi(projectDir, wiId);
    return legacy && fs.existsSync(legacy) ? legacy : null;
  }

  // A work item that added packages installed them in its own worktree; merge
  // checks use that install when the target's predates the candidate lockfile.
  function workItemDependencySources(wiId) {
    if (wiId == null) return [];
    try { return [canonicalWorktreePath(projectDir, wiId)]; } catch { return []; }
  }

  function parkGuidance(wiId, branch, targetBranch, files) {
    let worktreePath = null;
    try {
      worktreePath = wiId == null ? null : workItemWorktreeDir(wiId);
    } catch {
      worktreePath = null;
    }
    return parkedMergeGuidance({ wiId, branch, targetBranch, files, worktreePath });
  }

  // A consumer still holding imports from a source that was sent back after
  // it took them merges only through a close-out refresh, which drops the
  // copies so the source's corrected bytes win; a plain squash or the handoff
  // union could restore hunks the rework removed. A refresh that cannot run
  // right now defers the merge to a later pass. One blocked by the work
  // item's checkout fails the merge, whose recovery removes that worktree
  // (snapshotting leftovers) and retries on the operator's answer. One that
  // stopped on content (heads given) parks it like a conflict until the
  // branch or target moves or the operator sends the work item back.
  function crossWiRevalidationHold({ wiId, branch, targetBranch, imports, reason, heads = null, files = [], log }) {
    const sourceIds = [...new Set(imports.map((entry) => Number(entry.source_work_item_id)))];
    const blocked = !heads && ["branch_checked_out_elsewhere", "work_item_worktree_has_untracked_leftovers"].includes(reason);
    const message = `Merge ${heads || blocked ? "parked" : "deferred"}: WI#${wiId} imported files from ${sourceIds.map((id) => `WI#${id}`).join(", ")} before that work was sent back, so it merges only through a close-out refresh onto the corrected version, which ${heads ? "stopped" : "could not run"} (${reason})`;
    log(message, {
      json: { branch, target: targetBranch, cross_wi_revalidation_required: true, deferred: !heads && !blocked, reason, source_work_item_ids: sourceIds, files },
    });
    if (blocked) return { ok: false, reason, message };
    if (!heads) return { ok: false, deferred: true, reason: "cross_wi_revalidation_refresh_pending", message };
    recordDeterministicMergeFailure(wiId, branch, targetBranch, heads, message, files);
    return {
      ok: false,
      deterministicConflict: true,
      branchHead: heads.branchHead,
      targetHead: heads.targetHead,
      conflictFiles: files,
      message: `${message}. ${parkGuidance(wiId, branch, targetBranch, files)}`,
    };
  }

  // Close-out: before the squash merge, replay the work item's own commits
  // onto the current target (dropping handoff copies whose source merged) and
  // resolve only ordering-induced conflicts. Returns { refreshed, reason } to
  // continue, or { park } with the merge result when the work item must wait
  // for manual review. With sentBackImports nothing falls back to the plain
  // squash merge (crossWiRevalidationHold).
  function runCloseoutRefresh({ wiId, branch, targetBranch, cwd, sourceDirty, log, deadlineMs = Infinity, approval = null, sentBackImports = [], expectedBranchHead = null }) {
    if (wiId == null) return { refreshed: false, reason: "not_a_work_item_merge" };
    // A consumer holding imports from a sent-back source replays even onto an
    // unmoved target: that is where its copies are dropped.
    const revalidateSyncJobIds = new Set(sentBackImports.map((entry) => Number(entry.consumer_job_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0));
    try {
      if (sentBackImports.length === 0
        && gitMergeExec(["merge-base", `refs/heads/${targetBranch}`, `refs/heads/${branch}`], cwd) === mergeHeads(branch, targetBranch, cwd).targetHead) {
        return { refreshed: false, reason: "branch_already_on_target" };
      }
    } catch (error) {
      return { refreshed: false, reason: `closeout_scan_failed: ${firstGitLine(error)}` };
    }
    const skip = (reason) => {
      if (sentBackImports.length > 0) {
        return { refreshed: false, reason, park: crossWiRevalidationHold({ wiId, branch, targetBranch, imports: sentBackImports, reason, log }) };
      }
      // A refresh that cannot run safely is not a merge blocker: the plain
      // squash merge below runs from the target checkout and the handoff
      // union fallback still applies.
      log(`Close-out refresh skipped for ${branch} (${reason}); continuing with the plain squash merge`, {
        json: { branch, target: targetBranch, closeout_skipped: true, reason },
      });
      return { refreshed: false, reason };
    };

    const dependencies = getWorkItemMergeDependencies(wiId)
      .map((dependency) => ({ ...dependency, source: getWorkItem(dependency.source_work_item_id) }));
    let testCommand = null;
    try {
      testCommand = closeoutTestCommandFromJobs(listJobsByWorkItem(wiId));
    } catch {
      testCommand = null;
    }
    const checkedOut = branchCheckoutPaths(branch, cwd);
    if (checkedOut == null) return skip("worktree_listing_failed");
    const ownWorktree = workItemWorktreeDir(wiId);
    let worktreePath;
    let ownsWorktree = false;
    if (ownWorktree && checkedOut.includes(path.resolve(ownWorktree))) {
      if (sourceDirty && sourceDirty.untrackedFiles.length > 0) return skip("work_item_worktree_has_untracked_leftovers");
      worktreePath = ownWorktree;
    } else if (checkedOut.length > 0) {
      return skip("branch_checked_out_elsewhere");
    } else {
      worktreePath = createTemporaryMergeCheckoutPath(MERGE_CLOSEOUT_WORKTREE_PREFIX);
      try {
        gitMergeExec(["worktree", "add", "--detach", worktreePath, `refs/heads/${branch}`], cwd);
        ownsWorktree = true;
      } catch (error) {
        removeTemporaryMergeCheckout(gitMergeExec, cwd, worktreePath);
        return skip(`closeout_worktree_add_failed: ${firstGitLine(error)}`);
      }
    }

    // The close-out test shares the merge worker's deadline with the gate. A
    // test cut short by that budget, like any timed-out test, proves nothing
    // about the resolution: the refresh stands and the candidate gate decides
    // with what remains of the budget.
    let testBudgetExpired = false;
    const runBoundedTestCommand = (command, options = {}) => {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < 1000) {
        testBudgetExpired = true;
        return { ok: false, status: null, timed_out: true, output: "merge task budget expired before the close-out test" };
      }
      const bounded = remainingMs < CLOSEOUT_TEST_TIMEOUT_MS;
      const outcome = runCloseoutTestCommand(command, {
        ...options,
        ...(bounded ? { timeoutMs: Math.floor(remainingMs) } : {}),
      });
      if (bounded && !outcome?.ok && outcome?.timed_out) testBudgetExpired = true;
      return outcome;
    };
    let result;
    try {
      result = refreshBranchForCloseout({
        exec: gitMergeExec,
        cwd,
        branch,
        targetBranch,
        worktreePath,
        ownsWorktree,
        droppableSyncJobIds: droppableHandoffSyncJobIds(dependencies),
        testCommand,
        runTestCommand: runBoundedTestCommand,
        isIgnorableStatusLine: (line) => isRuntimePorcelainLine(line, worktreePath),
        revalidateSyncJobIds,
        expectedBranchHead,
      });
    } finally {
      if (ownsWorktree) removeTemporaryMergeCheckout(gitMergeExec, cwd, worktreePath);
    }

    if (result.sourceMoved) {
      return { refreshed: false, reason: "source_moved", park: sourceMovedResult(branch, expectedBranchHead, result.branchHead, targetBranch, log) };
    }
    const detail = {
      branch,
      target: targetBranch,
      old_head: result.branchHead || null,
      target_head: result.targetHead || null,
      private_worktree: ownsWorktree,
    };
    if (result.refreshed) {
      const restoredNote = [
        result.restoredFiles?.length > 0
          ? `; restored work committed inside merges in ${result.restoredFiles.join(", ")}`
          : "",
        result.threeWayMergedFiles?.length > 0
          ? `; 3-way merged work committed inside merges with later target changes in ${result.threeWayMergedFiles.join(", ")}`
          : "",
      ].join("");
      // Replaying the reviewed commits without resolving or merging content
      // keeps the reviewed change: carry an operator approval to the new head.
      // Restored files take the reviewed head's own content.
      const contentPreserving = (result.resolvedFiles?.length || 0) === 0
        && (result.threeWayMergedFiles?.length || 0) === 0;
      const reviewRebind = !approval ? null
        : contentPreserving
          ? rebindMergeVerificationReviewAfterRefresh(wiId, {
            gateJobId: approval.gate_job_id,
            fromHead: result.branchHead,
            toHead: result.refreshedHead,
            targetHead: result.targetHead,
          })
          : { ok: false, reason: "refresh_changed_content" };
      // Acceptance evidence and waivers are bound to the exact candidate
      // commit; without this the refreshed head has none and can never merge.
      const acceptanceRebind = wiId != null && contentPreserving
        ? rebindAcceptanceDecisionsAfterRefresh(wiId, { fromHead: result.branchHead, toHead: result.refreshedHead })
        : null;
      // A close-out test killed by a signal or timed out proved nothing: the
      // refresh stands and the candidate gate reruns the same pinned command.
      const unverifiedNote = !result.testUnverified ? ""
        : result.testUnverified.failure_kind === MERGE_CHECK_FAILURE_KINDS.TIMEOUT
          ? `; its test command timed out${testBudgetExpired ? " at the merge task budget" : ""} before it finished (${result.testCommand}), left to the merge candidate gate`
          : `; its test command ended on ${result.testUnverified.signal || "a signal"} before it finished (${result.testCommand}), left to the merge candidate gate`;
      log(`Close-out refreshed ${branch} onto ${targetBranch}${result.resolvedFiles.length > 0 ? `; resolved ordering conflicts in ${result.resolvedFiles.join(", ")}` : ""}${restoredNote}${unverifiedNote}${reviewRebind?.ok ? `; merge review gate #${approval.gate_job_id} rebound to the refreshed head` : ""}`, {
        json: {
          ...detail,
          closeout_refreshed: true,
          refreshed_head: result.refreshedHead,
          dropped_handoff_sync_commits: result.dropped,
          skipped_empty_commits: result.skipped,
          resolved_files: result.resolvedFiles,
          restored_files: result.restoredFiles || [],
          three_way_merged_files: result.threeWayMergedFiles || [],
          resolution_rules: result.rules,
          test_command: result.testCommand,
          ...(result.testUnverified ? { closeout_test_unverified: { ...result.testUnverified,
            ...(testBudgetExpired ? { budget_expired: true } : {}) } } : {}),
          content_preserving: contentPreserving,
          merge_review_rebind: reviewRebind,
          acceptance_rebind: acceptanceRebind,
        },
      });
      return {
        refreshed: true,
        fromHead: result.branchHead,
        refreshedHead: result.refreshedHead,
        targetHead: result.targetHead,
        contentPreserving,
        reviewRebind,
      };
    }
    if (result.testFailed) {
      const message = `Merge parked for manual review: close-out refresh of ${branch} resolved ordering conflicts in ${result.files.join(", ")}, but its test command failed (${result.testCommand})`;
      log(message, { json: { ...detail, closeout_test_failed: true, test_command: result.testCommand,
        test_failure_kind: result.testFailureKind || null, test_signal: result.testSignal || null, test_output: result.testOutput } });
      recordDeterministicMergeFailure(wiId, branch, targetBranch, {
        branchHead: result.branchHead,
        targetHead: result.targetHead,
      }, message, result.files);
      return {
        refreshed: false,
        reason: "closeout_test_failed",
        park: {
          ok: false,
          deterministicConflict: true,
          closeoutTestFailed: true,
          branchHead: result.branchHead,
          targetHead: result.targetHead,
          conflictFiles: result.files,
          message: `${message}. ${parkGuidance(wiId, branch, targetBranch, result.files)}`,
        },
      };
    }
    if (result.conflict) {
      // Not ordering-induced. The squash merge below may still apply (its
      // net diff can differ from the per-commit replay); if it conflicts, it
      // aborts cleanly and records the deterministic memo as before.
      const reason = `overlapping edit (${result.error})`;
      if (sentBackImports.length > 0) {
        return { refreshed: false, reason, park: crossWiRevalidationHold({ wiId, branch, targetBranch, imports: sentBackImports, reason,
          heads: { branchHead: result.branchHead, targetHead: result.targetHead }, files: result.files || [], log }) };
      }
      log(`Close-out refresh of ${branch} stopped at an ${reason}; trying the plain squash merge`, {
        json: { ...detail, closeout_conflict: true, error: result.error, files: result.files, commit: result.commit },
      });
      return { refreshed: false, reason };
    }
    if (result.attempted === false && !result.infrastructureFailure) return { refreshed: false, reason: result.reason };
    // A declined replay that is not environmental would decline again.
    if (sentBackImports.length > 0 && !result.infrastructureFailure && result.branchHead && result.targetHead) {
      return { refreshed: false, reason: result.reason, park: crossWiRevalidationHold({ wiId, branch, targetBranch, imports: sentBackImports,
        reason: result.reason, heads: { branchHead: result.branchHead, targetHead: result.targetHead }, files: result.lostFiles || [], log }) };
    }
    return skip(result.reason);
  }

  function emitMergePhase(onPhase, phase, message, data = {}) {
    if (typeof onPhase !== "function") return;
    try { onPhase({ phase, message, ...data }); } catch { /* display callback only */ }
  }

  function gitMergeCommitParent(cwd, mergeHash) {
    if (!mergeHash || mergeHash === "(unknown)") return "";
    try {
      return gitMergeExec(["rev-parse", `${mergeHash}^`], cwd);
    } catch {
      return "";
    }
  }

  function gitMergeCommitChangedPaths(cwd, mergeHash, parentHash = "") {
    if (!mergeHash || mergeHash === "(unknown)") return [];
    const linesFrom = (text) => [...new Set(String(text || "")
      .split("\n")
      .map((line) => line.trim().replace(/\\/g, "/"))
      .filter(Boolean))];
    if (parentHash) {
      try {
        return linesFrom(gitMergeExec(["diff", "--relative", "--name-only", parentHash, mergeHash], cwd, { trim: false }));
      } catch {
        // Fall through to diff-tree below.
      }
    }
    try {
      return linesFrom(gitMergeExec(["diff-tree", "--relative", "--no-commit-id", "--name-only", "-r", "--root", mergeHash], cwd, { trim: false }));
    } catch {
      return [];
    }
  }

  function emitAtlasMainAdvancedAfterMerge({
    wiId = null,
    branchName = null,
    targetBranch = null,
    mergeHash = null,
    cwd = projectDir,
    source = "merge",
  } = {}) {
    if (!mergeHash || mergeHash === "(unknown)") return { attempted: false, skipped: "missing_merge_hash" };
    if (!isAtlasV2EmissionEnabled()) return { attempted: false, skipped: "atlas_v2_emission_disabled" };
    const parentHash = gitMergeCommitParent(cwd, mergeHash);
    const paths = gitMergeCommitChangedPaths(cwd, mergeHash, parentHash);
    const target = String(targetBranch || currentTargetBranch() || "main");
    try {
      const result = emitAtlasV2MainAdvanced({
        payload: {
          from_sha: parentHash,
          to_sha: String(mergeHash),
          target_branch: target,
          paths,
          source,
        },
        jobId: null,
        onError: (err) => logEvent({
          work_item_id: wiId,
          event_type: EVENT_TYPES.ATLAS_REINDEX_FAILED,
          actor_type: EVENT_ACTORS.ATLAS,
          message: `ATLAS main refresh outbox failed after merge of ${branchName || `WI#${wiId}`}: ${err?.message || String(err)}`,
          event_json: JSON.stringify({
            branch: branchName || null,
            target_branch: target,
            merge_hash: mergeHash,
            parent_hash: parentHash || null,
            source,
            error: err?.message || String(err),
          }),
        }),
      });
      return {
        ...result,
        attempted: true,
        parentHash,
        paths,
      };
    } catch (err) {
      logEvent({
        work_item_id: wiId,
        event_type: EVENT_TYPES.ATLAS_REINDEX_FAILED,
        actor_type: EVENT_ACTORS.ATLAS,
        message: `ATLAS main refresh outbox failed after merge of ${branchName || `WI#${wiId}`}: ${err?.message || String(err)}`,
        event_json: JSON.stringify({
          branch: branchName || null,
          target_branch: target,
          merge_hash: mergeHash,
          parent_hash: parentHash || null,
          source,
          error: err?.message || String(err),
        }),
      });
      return { attempted: true, ok: false, error: err?.message || String(err) };
    }
  }

  // Non-blocking counterpart of refreshAtlasMainAfterMerge: hand the merge
  // replay to the ATLAS outbox so the background atlas_warm scheduler picks
  // it up (coalescing with any queued main-merge warm for the same branch).
  // Review/approval and wrap-up paths use this so the operator never waits
  // on a reindex; if the session exits first, the queued job persists and
  // runs next session.
  function queueAtlasMainRefreshAfterMerge({
    wiId,
    branchName = null,
    targetBranch = null,
    mergeHash = null,
  } = {}) {
    if (!wiId) return { attempted: false, ok: true, skipped: "missing_work_item_id" };
    if (!isAtlasV2EmissionEnabled()) return { attempted: false, ok: true, skipped: "atlas_v2_emission_disabled" };
    const result = emitAtlasV2MergedToMain({
      payload: {
        wi_id: Number(wiId),
        source_branch: String(branchName || ""),
        target_branch: String(targetBranch || "main"),
        merge_commit_sha: String(mergeHash || ""),
      },
      onError: (err) => logEvent({
        work_item_id: wiId,
        event_type: EVENT_TYPES.ATLAS_REINDEX_FAILED,
        actor_type: EVENT_ACTORS.ATLAS,
        message: `ATLAS merge replay enqueue failed for ${branchName || `WI#${wiId}`}: ${err?.message || String(err)}`,
        event_json: JSON.stringify({
          branch: branchName || null,
          target_branch: targetBranch || null,
          merge_hash: mergeHash || null,
          error: err?.message || String(err),
        }),
      }),
    });
    return { ...result, attempted: true };
  }

  async function refreshAtlasMainAfterMerge({
    wiId,
    branchName,
    targetBranch,
    mergeHash,
    onPhase = null,
    onProgress = null,
    signal = null,
    source = "merge",
  } = {}) {
    if (!wiId || !mergeHash || mergeHash === "(unknown)") return { attempted: false, skipped: "missing_merge_metadata" };
    emitMergePhase(onPhase, "atlas-indexing", `ATLAS finalizing ${branchName || `WI#${wiId}`}`, {
      branch: branchName,
      target: targetBranch,
      mergeHash,
      source,
    });
    const forwardProgress = (event = {}) => {
      try { onProgress?.(event); } catch { /* display callback only */ }
      emitMergePhase(onPhase, "atlas-progress", event.text || event.stage || "ATLAS finalizing", {
        branch: branchName,
        target: targetBranch,
        mergeHash,
        source,
        atlasEvent: event,
      });
    };
    const replay = await warmAtlasMergedToMainNow({
      cwd: projectDir,
      workItemId: wiId,
      targetBranch,
      mergeHash,
      triggerEvent: "atlas.merged_to_main",
      onProgress: forwardProgress,
      signal,
      deferEmbeddings: true,
      flushDeferredEmbeddings: false,
    });
    if (replay.attempted) {
      const result = replay.result || {};
      const eventType = replay.ok === false
        ? (replay.aborted ? EVENT_TYPES.ATLAS_REINDEX_SKIPPED : EVENT_TYPES.ATLAS_REINDEX_FAILED)
        : EVENT_TYPES.ATLAS_WARM_COMPLETED;
      logEvent({
        work_item_id: wiId,
        event_type: eventType,
        actor_type: EVENT_ACTORS.ATLAS,
        message: replay.ok === false
          ? (replay.aborted
            ? `ATLAS merge warm deferred for ${branchName || `WI#${wiId}`}: operator exited wrap-up early`
            : `ATLAS merge warm failed for ${branchName || `WI#${wiId}`}: ${replay.error || "unknown error"}`)
          : result.embeddings_deferred === true
            ? `ATLAS warm (main-merge) completed; embeddings queued: considered=${result.paths_considered ?? 0} branch=${targetBranch}`
            : `ATLAS warm (main-merge) completed: considered=${result.paths_considered ?? 0} branch=${targetBranch}`,
        event_json: JSON.stringify({
          purpose: "main-merge",
          branch: targetBranch,
          source_branch: replay.sourceBranch || null,
          merge_hash: mergeHash,
          backend: replay.backend || "atlas-v2",
          trigger_event: "atlas.merged_to_main",
          source,
          ok: replay.ok !== false,
          skipped: replay.skipped || null,
          error: replay.error || null,
          result,
        }),
      });
      if (replay.ok !== false && result.embeddings_deferred === true && isAtlasV2EmissionEnabled()) {
        try {
          emitAtlasV2EmbeddingsResume({
            payload: {
              target_branch: String(targetBranch || "main"),
              reason: "main_merge_deferred",
            },
            jobId: null,
          });
        } catch { /* best effort; boot readiness can rediscover the gap */ }
      }
    }
    if (replay.ok === false || replay.skipped === "source_branch_missing") {
      queueAtlasMainRefreshAfterMerge({ wiId, branchName, targetBranch, mergeHash });
    }
    return replay;
  }

  function parseOverwritePaths(err) {
    const text = String(err?.stderr || err?.stdout || err?.message || err || "");
    const paths = [];
    let collecting = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!collecting && /untracked working tree files would be overwritten by \S+/i.test(trimmed)) {
        collecting = true;
        continue;
      }
      if (!collecting) continue;
      if (!trimmed) continue;
      if (/^(?:Please|Aborting|error:|fatal:|Resolve conflicts manually|hint:)\b/i.test(trimmed)) break;
      paths.push(trimmed.replace(/^"|"$/g, "").replace(/\\/g, "/"));
    }
    return [...new Set(paths)].filter(Boolean);
  }

  // Backward-compatible alias; both checkout- and merge-blocked errors use
  // the same "untracked working tree files would be overwritten by <op>"
  // template, so a single parser handles both.
  const parseCheckoutOverwritePaths = parseOverwritePaths;

  // A fast-forward overwrites ignored files as readily as a squash does.
  function assertNoIgnoredFilesInTheWay(cwd, from, to) {
    const { ignored } = checkoutCollisions(gitMergeExec, cwd, { from, changes: treeChanges(gitMergeExec, cwd, from, to) });
    if (ignored.length > 0) throw ignoredPathCollisionMergeError(ignored);
  }

  function snapshotLabel(snapshotRef) {
    return snapshotRef?.refName || snapshotRef?.snapshotPath || String(snapshotRef || "");
  }

  function signsCommits(cwd) {
    try { return gitMergeExec(["config", "--bool", "commit.gpgSign"], cwd) === "true"; } catch { return false; }
  }

  // The branch a checkout has out, or null when its HEAD is detached.
  function checkedOutBranch(cwd) {
    try {
      return gitMergeExec(["symbolic-ref", "-q", "HEAD"], cwd).replace(/^refs\/heads\//u, "");
    } catch (error) {
      if (error?.status === 1) return null;
      throw error;
    }
  }

  function operationUnfinishedIn(cwd) {
    return unfinishedOperation(gitMergeExec(["rev-parse", "--absolute-git-dir"], cwd));
  }

  // Ignored files switching the checkout to `branch` would write over. Null
  // when this repository has no such branch yet.
  function ignoredInTheWayOfSwitch(cwd, branch) {
    const to = gitLinesOrNull(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{tree}`], cwd)?.[0];
    if (!to) return null;
    const from = gitMergeExec(["rev-parse", "HEAD^{tree}"], cwd);
    return checkoutCollisions(gitMergeExec, cwd, { from, changes: treeChanges(gitMergeExec, cwd, from, to) }).ignored;
  }

  /**
   * Put the target checkout back on what this merge switched it from:
   * `previous`, its branch or its detached commit. It stays where it is when
   * somebody has switched it since or has an operation under way there, and
   * rather than write over an ignored file (a19aa6899 review D3, D9).
   */
  function returnToPreviousCheckout(cwd, previous, targetBranch, log) {
    if (!previous) return;
    let kept = null;
    try {
      if (checkedOutBranch(cwd) !== targetBranch) return;
      const operation = operationUnfinishedIn(cwd);
      if (operation) kept = `${operation} is under way there`;
      else gitMergeExec(["checkout", "--no-overwrite-ignore", ...(previous.branch ? [previous.branch] : ["--detach", previous.commit])], cwd);
    } catch (error) {
      kept = firstGitLine(error);
    }
    const from = previous.branch || String(previous.commit).slice(0, 12);
    if (kept) log(`Left the checkout on ${targetBranch} instead of returning it to ${from}: ${kept}`, { json: { target: targetBranch, previous: from, kept_because: kept } });
  }

  /**
   * The verified squash as a commit: exactly `tree`, on `parent`. The
   * repository's commit hooks run first, as `git commit` runs them, in a
   * checkout of their own (squash-commit-hooks.js): a failed pre-commit or
   * commit-msg hook stops the merge, and a hook's edits do not change the
   * tree that lands. Neither the target checkout nor its branch is touched:
   * a refusal here leaves nothing to take back (19a0a31 isolated squash
   * review 3). The post-commit hook is the caller's to run.
   */
  function prepareSquashCommit({ cwd, targetBranch, tree, parent, args, dependencySources, mount }) {
    assertBranchInPlace(gitMergeExec, cwd, targetBranch, parent);
    const message = cleanCommitMessage(commitMessageAfterHooks({ exec: gitMergeExec, cwd, targetBranch, tree,
      message: cleanCommitMessage(commitMessageOfArgs(args)), dependencySources, mount }));
    if (!message.trim()) throw new Error("A commit hook emptied the squash commit message");
    const messagePath = path.resolve(cwd, gitMergeExec(["rev-parse", "--git-path", "COMMIT_EDITMSG"], cwd));
    fs.writeFileSync(messagePath, message, "utf8");
    const commit = gitMergeExec(["commit-tree", ...(signsCommits(cwd) ? ["-S"] : []), tree, "-p", parent, "-F", messagePath], cwd);
    return { commit, subject: message.split("\n")[0] };
  }

  /**
   * What squashing `source` onto `head` gives, worked out from the two
   * commits alone: `git merge-tree` merges them as `merge --squash` does
   * (19a0a31 recheck 1). Its tree (a conflicted file holds its markers),
   * whether it merged cleanly, each conflicted path's stages (`{ 1, 2, 3 }`
   * as `mode blob`, repository-relative) and Git's messages. Exit status 1
   * still describes the merge in full. Neither the index nor the checkout is
   * read or written. `root` is the repository's root: below it Git names the
   * stages from there and the messages from the root, and lists only that
   * directory of a tree (19a0a31 isolated squash review 5). The tree helpers
   * after this take the root too.
   */
  function expectedSquashOf(root, head, source) {
    let output;
    let clean = true;
    try {
      output = gitMergeExec(["merge-tree", "--write-tree", "-z", head, source], root, { trim: false });
    } catch (error) {
      if (!(error?.gitCommandFailed && error.status === 1 && !error.signal)) throw error;
      output = error.stdout;
      clean = false;
    }
    // The tree; a `mode blob stage<TAB>path` record per conflicted stage; an
    // empty record; then per message a count of paths, the paths, its type
    // and its text.
    const records = String(output || "").split("\0");
    const tree = records[0];
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(String(tree || ""))) {
      throw new Error(`git merge-tree gave no tree for ${String(source).slice(0, 12)} onto ${String(head).slice(0, 12)}`);
    }
    const conflicts = new Map();
    let index = 1;
    for (; index < records.length && records[index] !== ""; index += 1) {
      const tab = records[index].indexOf("\t");
      const [mode, oid, stage] = records[index].slice(0, tab).split(" ");
      const file = records[index].slice(tab + 1);
      if (!conflicts.has(file)) conflicts.set(file, {});
      conflicts.get(file)[stage] = `${mode} ${oid}`;
    }
    const messages = [];
    for (index += 1; index < records.length && /^\d+$/u.test(records[index]);) {
      const count = Number(records[index]);
      const paths = records.slice(index + 1, index + 1 + count);
      const type = String(records[index + count + 1] ?? "");
      messages.push({ paths, type, text: String(records[index + count + 2] ?? "").trim() });
      // A conflict Git names without stages is a conflict all the same.
      if (/^CONFLICT\b/u.test(type)) for (const file of paths) if (!conflicts.has(file)) conflicts.set(file, {});
      index += count + 3;
    }
    return { tree, clean, conflicts, conflicted: [...conflicts.keys()], messages };
  }

  // Each of `paths` (repository-relative, taken literally: a name may start
  // with `:`) that `tree` holds: path -> `mode oid` (19a0a31 conflict
  // attribution recheck 5).
  function literalTreeEntries(root, tree, paths) {
    const found = new Map();
    for (let index = 0; index < paths.length; index += 100) {
      const listing = String(gitMergeExec(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", tree, "--", ...paths.slice(index, index + 100)], root, { trim: false }) || "");
      for (const record of listing.split("\0").filter(Boolean)) {
        const tab = record.indexOf("\t");
        const [mode, , oid] = record.slice(0, tab).split(" ");
        found.set(record.slice(tab + 1), `${mode} ${oid}`);
      }
    }
    return found;
  }

  // `tree` with each entry of `entries` (repository path -> `mode oid`) put
  // in its place, built from tree objects with `git mktree`: the index and
  // the checkout are neither read nor written. Each path's directory must be
  // in `tree` already.
  function treeWithEntries(root, tree, entries) {
    const build = (treeOid, changes, where) => {
      const listing = new Map();
      for (const record of String(gitMergeExec(["ls-tree", "-z", treeOid], root, { trim: false }) || "").split("\0").filter(Boolean)) {
        const tab = record.indexOf("\t");
        listing.set(record.slice(tab + 1), record.slice(0, tab));
      }
      for (const [name, change] of changes) {
        if (change instanceof Map) {
          const [mode, , oid] = String(listing.get(name) || "").split(" ");
          if (mode !== "040000") throw new Error(`No directory ${where}${name} in the squash tree to resolve a conflict in`);
          listing.set(name, `040000 tree ${build(oid, change, `${where}${name}/`)}`);
        } else {
          const [mode, oid] = change.split(" ");
          listing.set(name, `${mode} ${mode === "160000" ? "commit" : mode === "040000" ? "tree" : "blob"} ${oid}`);
        }
      }
      return gitMergeExec(["mktree", "-z"], root, { input: [...listing].map(([name, head]) => `${head}\t${name}\0`).join("") });
    };
    const top = new Map();
    for (const [file, entry] of entries) {
      const parts = file.split("/");
      let level = top;
      for (const part of parts.slice(0, -1)) {
        if (!level.has(part)) level.set(part, new Map());
        level = level.get(part);
      }
      level.set(parts.at(-1), entry);
    }
    return build(tree, top, "");
  }

  // As `git commit` reports it: the commit stands whatever the hook does.
  function runPostCommitHook(cwd, log, branch, targetBranch) {
    try {
      runCommitHook(gitMergeExec, cwd, "post-commit");
    } catch (error) {
      const reason = postCommitFailureSummary(error);
      log(`The post-commit hook failed after ${branch} merged into ${targetBranch}: ${reason}`, {
        json: { branch, target: targetBranch, post_commit_hook_failed: true, error: reason },
      });
    }
  }

  function gitLinesOrNull(args, cwd) {
    try {
      return gitMergeExec(args, cwd)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
  }

  // The runtime paths the candidate would publish, among the project's own.
  function candidateRuntimePathsOf(cwd, tree) {
    return filterPosseRuntimePaths(gitNameList(gitMergeExec, cwd, ["ls-tree", "-r", "--name-only", tree]));
  }

  function recoverTimedOutMerge(branch, cwd, log, onPhase = null, {
    step = "unknown",
    targetBranch = currentTargetBranch(),
    preMergeHead = null,
    verifiedTree = null,
    landingCommit = null,
    land = null,
  } = {}) {
    const canRecover = step === "commit" || step === "postcommit";
    if (!canRecover) return null;

    const subject = expectedSquashSubject(branch, targetBranch);
    // A landing is the target branch's own commit of the verified tree on
    // the head the merge began from (19a0a31 review P1).
    const head = (() => {
      try { return gitMergeExec(["rev-parse", "--verify", `refs/heads/${targetBranch}^{commit}`], cwd); } catch { return null; }
    })();
    const headSubject = (() => {
      try { return head ? gitMergeExec(["show", "-s", "--format=%s", head], cwd) : ""; } catch { return ""; }
    })();
    const landedAsVerified = (() => {
      if (!head || !verifiedTree) return false;
      try {
        return gitMergeExec(["rev-parse", `${head}^{tree}`], cwd) === verifiedTree
          && gitMergeExec(["rev-parse", `${head}^1`], cwd) === preMergeHead
          && gitLinesOrNull(["rev-parse", `${head}^2`], cwd) == null;
      } catch { return false; }
    })();
    const stagedFiles = gitLinesOrNull(["diff", "--cached", "--name-only"], cwd);
    const unmergedFiles = gitLinesOrNull(["diff", "--name-only", "--diff-filter=U"], cwd);
    // The commit this merge made and recorded is on the target: that is the
    // landing, whatever a hook did to its subject or another writer staged
    // since (19a0a31 rollback review 4).
    const landedExactly = !!head && !!landingCommit && head === landingCommit;
    if (!landedExactly && (stagedFiles == null || unmergedFiles == null)) {
      return null;
    }

    if (landedExactly || landedAsVerified && timedOutMergeCommitLanded({
      head,
      preMergeHead,
      headSubject,
      expectedSubject: subject,
      stagedFiles,
      unmergedFiles,
    })) {
      log(`Merge timeout recovered: ${branch} commit already landed at ${head}`, {
        json: {
          branch,
          target: targetBranch,
          merge_hash: head,
          timed_out: true,
          timeout_step: step,
          recovered: "commit_already_landed",
        },
      });
      return {
        ok: true,
        timedOut: true,
        recoveredFromTimeout: true,
        mergeHash: head,
        message: `Merged ${branch} into ${targetBranch} (recovered after timeout)`,
        targetBranch,
      };
    }

    // The branch is where it was: land again, from wherever the first try got
    // to (`land` prepares the commit and moves the checkout only once).
    if (land && verifiedTree && head === preMergeHead) {
      emitMergePhase(onPhase, "retry", `Retrying merge commit for ${branch}`, { branch, target: targetBranch });
      log(`Merge timed out while committing; retrying squash merge commit for ${branch}`, {
        json: { branch, target: targetBranch, timed_out: true, timeout_step: step },
      });
      try {
        emitMergePhase(onPhase, "commit", `Committing squash merge of ${branch}`, { branch, target: targetBranch, retry: true });
        const mergeHash = land();
        log(`Merge timeout retry succeeded: ${branch} into ${targetBranch} at ${mergeHash}`, {
          json: {
            branch,
            target: targetBranch,
            merge_hash: mergeHash,
            timed_out: true,
            timeout_step: step,
            recovered: "commit_retry",
          },
        });
        return {
          ok: true,
          timedOut: true,
          recoveredFromTimeout: true,
          mergeHash,
          message: `Merged ${branch} into ${targetBranch} after retry`,
          targetBranch,
        };
      } catch (retryErr) {
        log(`Merge timeout retry failed: ${branch} into ${targetBranch}`, {
          json: {
            branch,
            target: targetBranch,
            error: firstGitLine(retryErr),
            timed_out: true,
            timeout_step: step,
          },
        });
      }
    }

    return null;
  }

  function resolveStashByToken(cwd, token) {
    if (!token) return null;
    let list = "";
    try {
      list = gitMergeExec(["stash", "list", "--format=%H%x00%gd%x00%s"], cwd);
    } catch {
      return null;
    }
    for (const line of list.split("\n")) {
      if (!line) continue;
      const parts = line.split("\0");
      if (parts.length < 3) continue;
      const [hash, ref, subject] = parts;
      if (subject && subject.includes(token)) return { hash, ref, subject };
    }
    return null;
  }

  function dropResolvedAutoStash(cwd, stashState, log) {
    const resolved = resolveStashByToken(cwd, stashState?.token);
    if (!resolved?.ref || resolved.hash !== stashState?.hash) return false;
    try {
      gitMergeExec(["stash", "drop", resolved.ref], cwd);
      return true;
    } catch (err) {
      log(`Auto-stash restored but drop failed; stash left for manual cleanup`, {
        json: {
          stash_ref: resolved.ref,
          stash_hash: resolved.hash,
          error: firstGitLine(err),
        },
      });
      return false;
    }
  }

  function restoreAutoStash(cwd, stashState, log, context) {
    if (!stashState?.hash) return null;
    const restoreBranch = stashState.originalBranch || null;
    try {
      const nowOn = gitMergeExec(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
      if (restoreBranch && nowOn !== restoreBranch) {
        gitMergeExec(["checkout", restoreBranch], cwd);
        log(`Checked out ${restoreBranch} before restoring auto-stashed changes`, {
          json: { from: nowOn, to: restoreBranch, stash_hash: stashState.hash },
        });
      }
    } catch (err) {
      const warning = `Could not return to ${restoreBranch || "original branch"} before restoring auto-stash: ${firstGitLine(err)}`;
      log(warning, { json: { stash_hash: stashState.hash, stash_ref: stashState.ref } });
      return warning;
    }

    try {
      gitMergeExec(["stash", "apply", "--index", stashState.hash], cwd);
      dropResolvedAutoStash(cwd, stashState, log);
      log(`Restored auto-stashed changes after ${context}`, {
        json: {
          stash_hash: stashState.hash,
          original_branch: restoreBranch,
        },
      });
      return null;
    } catch (err) {
      const resolved = resolveStashByToken(cwd, stashState.token);
      const warning = `Auto-stash restore conflicted after ${context}; stash preserved for manual recovery`;
      log(warning, {
        json: {
          stash_ref: resolved?.ref || stashState.ref,
          stash_hash: stashState.hash,
          original_branch: restoreBranch,
          error: firstGitLine(err),
        },
      });
      return `${warning} (${resolved?.ref || stashState.hash})`;
    }
  }

  function gitMergeToTarget(branch, cwd, options = {}) {
    const merge = () => {
      rememberedPaths = rememberCheckoutPaths(cwd);
      try { return gitMergeToTargetUnlocked(branch, cwd, options); }
      finally { rememberedPaths = null; }
    };
    return options.worktreeLockAlreadyHeld === true ? merge() : withWorktreeLock(cwd, projectDir, merge);
  }

  function gitMergeToTargetUnlocked(branch, cwd, {
    wiId = null,
    onPhase = null,
    retryDeterministicConflict = false,
    suppressPostMergeEffects = false,
    sharedTrunkOperationId = null,
    testWaiver = null,
    taskDeadlineMs = null,
    expectedWork = null,
    generationReopenEventId = undefined,
    expectedSourceHead = undefined,
  } = {}) {
    const targetBranch = currentTargetBranch();
    // The commit the caller asked to merge: the squash takes it, or the
    // close-out refresh this merge made of it, and nothing later. Null is a
    // caller that found no such branch: one made since was not asked for.
    const askedSource = expectedSourceHead === undefined ? expectedWork?.sourceHead : expectedSourceHead;
    const askedSourceHead = askedSource || null;
    // The gate and the close-out test end before the worker's own deadline,
    // so a thread timeout never interrupts them with the squash staged.
    const budgetEndMs = Number.isFinite(Number(taskDeadlineMs)) && Number(taskDeadlineMs) > 0
      ? Number(taskDeadlineMs) - MERGE_GATE_TASK_RESERVE_MS
      : Infinity;
    const log = (msg, extra = {}) => {
      logEvent({
        work_item_id: wiId,
        event_type: EVENT_TYPES.GIT_MERGE,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: msg,
        event_json: extra.json ? JSON.stringify(extra.json) : undefined,
      });
    };

    if (String(branch || "").trim() === String(targetBranch || "").trim()) {
      const message = `Merge refused: work-item branch ${branch} resolved as its own target; configure or restore the repository trunk before merging`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          self_merge: true,
        },
      });
      return { ok: false, selfMerge: true, message };
    }

    // A caller that read the work item before dispatching names the work it
    // asks to merge: its branch and generation. Work reopened or moved since
    // is not merged, before any ref changes (73e8177 operator review F2).
    const superseded = expectedWorkSuperseded(branch, wiId, expectedWork, targetBranch, log);
    if (superseded) return superseded;
    if (askedSource !== undefined) {
      let sourceNow = null;
      // A missing branch is reported below, as for any merge.
      try { sourceNow = gitMergeExec(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], cwd); } catch { sourceNow = null; }
      if (sourceNow && sourceNow !== askedSourceHead) return sourceMovedResult(branch, askedSourceHead, sourceNow, targetBranch, log);
    }

    const mergeBlockers = wiId == null ? [] : listCrossWiMergeBlockers(wiId);
    if (mergeBlockers.length > 0) {
      const blockers = mergeBlockers.map((blocker) => {
        const source = blocker.source_work_item;
        const label = source
          ? `WI#${source.id} (${source.status}${source.merge_state ? `/${source.merge_state}` : ""})`
          : `WI#${blocker.source_work_item_id} (missing)`;
        const paths = blocker.paths.length > 0 ? `: ${blocker.paths.join(", ")}` : "";
        return `${label}${paths}`;
      });
      const message = `Merge deferred: WI#${wiId} depends on upstream merge ${blockers.join("; ")}`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          deferred: true,
          blockers: mergeBlockers.map((blocker) => ({
            source_work_item_id: blocker.source_work_item_id,
            paths: blocker.paths,
            source_status: blocker.source_work_item?.status || null,
            source_merge_state: blocker.source_work_item?.merge_state || null,
            reason: blocker.reason,
          })),
        },
      });
      return { ok: false, deferred: true, message, blockers: mergeBlockers };
    }

    const initialHeads = mergeHeads(branch, targetBranch, cwd);
    // Acceptance, the review and the conflict memo below are read for this
    // commit, so it is the one the squash takes (a19aa6899 review D5).
    const checkedSourceHead = askedSourceHead || initialHeads.branchHead;
    const acceptanceHold = wiId == null ? null : acceptanceMergeDeferral(wiId, { candidateCommit: initialHeads.branchHead, projectDir });
    if (acceptanceHold) {
      log(acceptanceHold.message, { json: { reason: acceptanceHold.reason, unmet_required: acceptanceHold.acceptance.unmet_required } });
      return acceptanceHold;
    }
    // An operator approval binds the branch commit it reviewed. A branch that
    // moved since needs a fresh review before any refresh or test runs; the
    // auto-merge caller routes reviewStale to that review instead of a
    // merge-failure gate.
    const approval = wiId == null ? null : currentMergeVerificationApproval(wiId);
    const reviewStaleResult = (observedHead, detail) => {
      const short = (sha) => String(sha || "unknown").slice(0, 12);
      const message = `Merge review gate #${approval.gate_job_id} covered branch commit ${short(approval.reviewed_branch_head)}, not ${short(observedHead)}; review the current branch before merging`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          review_stale: true,
          gate_job_id: approval.gate_job_id,
          reviewed_branch_head: approval.reviewed_branch_head || null,
          branch_head: observedHead || null,
          reason: detail,
        },
      });
      return {
        ok: false,
        reviewStale: true,
        gateJobId: approval.gate_job_id,
        branchHead: observedHead || null,
        targetHead: initialHeads.targetHead,
        message,
      };
    };
    if (approval && approval.reviewed_branch_head !== initialHeads.branchHead) {
      return reviewStaleResult(initialHeads.branchHead, "branch_moved_since_review");
    }
    const priorDeterministicFailure = workItemMetadata(wiId)[DETERMINISTIC_MERGE_FAILURE_KEY];
    const unchangedConflictResult = (detail = null) => {
      // A content conflict is a pure function of the two tree heads. A manual
      // approval used to bypass this memo and rerun the identical merge, which
      // could only reproduce the conflict and looked like lock contention.
      // Require the source or target to move before spending another attempt.
      const priorFiles = Array.isArray(priorDeterministicFailure?.files) && priorDeterministicFailure.files.length > 0
        ? priorDeterministicFailure.files
        : conflictFilesFromMergeError(priorDeterministicFailure?.error || "");
      const guidance = parkGuidance(wiId, branch, targetBranch, priorFiles);
      const message = retryDeterministicConflict
        ? `Merge retry blocked: ${branch} and ${targetBranch} have not moved since the prior deterministic conflict${detail ? ` (${detail})` : ""}. ${guidance}`
        : `Merge skipped: ${branch} and ${targetBranch} have not moved since the prior deterministic conflict. ${guidance}`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          deterministic_conflict_unchanged: true,
          retry_requested: retryDeterministicConflict,
          branch_head: initialHeads.branchHead,
          target_head: initialHeads.targetHead,
          prior_error: priorDeterministicFailure?.error || null,
          closeout: detail,
        },
      });
      return {
        ok: false,
        deterministicConflict: true,
        unchangedConflict: true,
        retryRequested: retryDeterministicConflict,
        branchHead: initialHeads.branchHead,
        targetHead: initialHeads.targetHead,
        conflictFiles: priorFiles,
        message,
      };
    };
    const memoBlocksSquash = mergeFailureHeadsUnchanged(priorDeterministicFailure, initialHeads)
      && subRepositoryMergeHeadsUnchanged(gitMergeExec, projectDir, branch, priorDeterministicFailure?.sub_repositories);
    // An automatic attempt honours the memo. A re-approval runs the close-out
    // refresh below instead: it can move the branch, which lifts the memo.
    if (memoBlocksSquash && !retryDeterministicConflict) return unchangedConflictResult();

    const sourceDirty = sourceWorktreeDirtyState(wiId);
    if (sourceDirty?.verificationFailed) {
      const message = `Merge refused: could not verify WI#${wiId} worktree state before merging ${branch}`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          source_verification_failed: true,
          worktree: sourceDirty.wtDir,
          error: sourceDirty.error || null,
        },
      });
      return {
        ok: false,
        infrastructureFailure: true,
        sourceVerificationFailed: true,
        message,
        wtDir: sourceDirty.wtDir,
      };
    }
    if (sourceDirty && sourceDirty.trackedFiles.length > 0) {
      const message = `Merge refused: WI#${wiId} worktree has ${sourceDirty.trackedFiles.length} unresolved dirty file(s) before merging ${branch}`;
      log(message, {
        json: {
          branch,
          target: targetBranch,
          source_dirty: true,
          worktree: sourceDirty.wtDir,
          dirty_count: sourceDirty.trackedFiles.length,
          dirty_files: sourceDirty.trackedFiles.slice(0, 50),
          untracked_files: sourceDirty.untrackedFiles.slice(0, 50),
        },
      });
      return {
        ok: false,
        dirty: true,
        sourceDirty: true,
        message,
        wtDir: sourceDirty.wtDir,
        dirtyFiles: sourceDirty.trackedFiles.slice(0, 50),
      };
    }
    if (sourceDirty) {
      // Untracked-only leftovers cannot reach the squash merge — it stages only
      // the branch's commits — so they don't gate it. Post-merge cleanup
      // force-removes the worktree, making the snapshot taken here the only
      // surviving copy; refuse the merge if it cannot be written.
      let snapshotRef = null;
      try {
        snapshotRef = preserveDirtyWorktreeSnapshot(sourceDirty.wtDir, projectDir, {
          reason: "untracked-leftovers",
          branchName: branch,
          wiId,
          onMsg: (msg) => log(msg, { json: { branch, worktree: sourceDirty.wtDir } }),
        });
      } catch {
        snapshotRef = null;
      }
      if (!snapshotRef) {
        const message = `Merge refused: could not snapshot ${sourceDirty.untrackedFiles.length} untracked leftover file(s) in WI#${wiId} worktree before merging ${branch}`;
        log(message, {
          json: {
            branch,
            target: targetBranch,
            source_dirty: true,
            worktree: sourceDirty.wtDir,
            untracked_files: sourceDirty.untrackedFiles.slice(0, 50),
          },
        });
        return {
          ok: false,
          dirty: true,
          sourceDirty: true,
          message,
          wtDir: sourceDirty.wtDir,
          dirtyFiles: sourceDirty.untrackedFiles.slice(0, 50),
        };
      }
      log(`Proceeding with merge of ${branch} despite ${sourceDirty.untrackedFiles.length} untracked leftover file(s) in WI#${wiId} worktree; preserved at ${snapshotRef}`, {
        json: {
          branch,
          target: targetBranch,
          worktree: sourceDirty.wtDir,
          untracked_files: sourceDirty.untrackedFiles.slice(0, 50),
          snapshot_ref: String(snapshotRef),
        },
      });
    }

    const mergeJobs = wiId == null ? [] : listJobsByWorkItem(wiId);
    let repositories = [];
    try {
      if (wiId != null) {
        repositories = inspectSubRepositoryMerge({
          git: gitMergeExec, projectDir, sourceWorktree: workItemWorktreeDir(wiId),
          branch, targetBranch, wiId, jobs: mergeJobs,
        });
        assertSubRepositoryPathsPreserved(gitMergeExec, cwd, repositories, `refs/heads/${branch}`);
      }
    } catch (error) {
      const message = `Merge refused: ${error.message}`;
      log(message);
      return { ok: false, dirty: error.dirty === true, message };
    }
    const hasSubRepositoryWork = repositories.some(entry => entry.active);
    const projectPrefix = repositories.length ? gitProjectPrefix(gitMergeExec, projectDir) : "";
    if (hasSubRepositoryWork && sharedTrunkOperationId) {
      return { ok: false, message: "Multi-repository merges require a local target; shared-trunk publication cannot land nested repositories" };
    }
    const mainMergeJobs = mergeJobs.filter(job => !parseJobPayload(job).repository);
    // The staged squash coordinates gitlinks with the nested candidate. A
    // commit-by-commit replay cannot resolve a pointer it has not built yet.
    const sentBackImports = wiId == null ? [] : crossWiImportsFromSentBackSources(wiId);
    const closeout = hasSubRepositoryWork ? { refreshed: false }
      : runCloseoutRefresh({ wiId, branch, targetBranch, cwd, sourceDirty, log, deadlineMs: budgetEndMs, approval, sentBackImports,
        expectedBranchHead: checkedSourceHead });
    if (closeout.park) return closeout.park;
    // The refresh started from the checked commit (it refuses any other) and
    // its result is this merge's own.
    const allowedSourceHead = closeout.refreshed ? closeout.refreshedHead : checkedSourceHead;
    // A branch already on the target has nothing to replay or resolve.
    if (sentBackImports.length > 0 && !closeout.refreshed && closeout.reason !== "branch_already_on_target") {
      return crossWiRevalidationHold({ wiId, branch, targetBranch, imports: sentBackImports, log,
        reason: closeout.reason || "multi-repository merges have no close-out refresh",
        heads: hasSubRepositoryWork ? initialHeads : null });
    }
    if (wiId != null && closeout.refreshed) {
      const refreshedAcceptance = acceptanceMergeDeferral(wiId, { candidateCommit: closeout.refreshedHead, projectDir });
      if (refreshedAcceptance) return refreshedAcceptance;
    }
    // A refresh that resolved or merged content changed what the operator
    // reviewed; one that only replayed the reviewed commits was rebound.
    if (approval && closeout.refreshed && !closeout.reviewRebind?.ok) {
      return reviewStaleResult(closeout.refreshedHead, closeout.contentPreserving
        ? `review_rebind_failed: ${closeout.reviewRebind?.reason || "unknown"}`
        : "closeout_refresh_changed_content");
    }
    // A re-approval whose refresh could not move the branch would only rerun
    // the identical conflicting squash merge.
    if (memoBlocksSquash && !closeout.refreshed) {
      return unchangedConflictResult(closeout.reason || "close-out refresh did not change the branch");
    }

    let currentBranch = null;
    // What this merge switched the checkout from, once it has.
    let previousCheckout = null;
    let autoStash = null;
    let mergeMarkerWritten = false;
    // The main commit landed but its evidence could not be recorded: the
    // marker stays for the interrupted-merge repair.
    let keepMergeMarker = false;
    try {
      // Pre-flight: an earlier merge interrupted mid-gate (thread timeout,
      // crash) left its squash staged and its temporary checkouts registered.
      // Unstage it (a later dirty-tree commit would ship an unverified
      // candidate) and remove the checkouts before anything below reads the
      // tree as dirty.
      const interrupted = recoverInterruptedSquash(cwd, { log });
      if (interrupted.action === "failed") {
        const message = interrupted.guidance
          ? `Merge of ${branch} refused until the target worktree is settled after an unfinished merge: ${interrupted.guidance}`
          : `Merge refused: could not repair the squash an interrupted merge gate left in the target worktree (${interrupted.error}); unstage it before merging ${branch}`;
        log(message, { json: { branch, target: targetBranch, interrupted_merge_recovery: "failed" } });
        return { ok: false, dirty: true, message };
      }
      // An interrupted merge whose landing is not yet identified or recorded
      // keeps its marker: a squash now would write over the only record of
      // it. Retryable: the next attempt repairs it first, then merges.
      if (interruptedMergeOutstanding(interrupted)) {
        const pending = interrupted.marker?.branch || "an earlier merge";
        const message = interrupted.action === "unidentified"
          ? `Merge of ${branch} deferred: could not tell whether the interrupted merge of ${pending} landed (${interrupted.error}); it is retried first`
          : interrupted.action === "unreadable"
            ? `Merge of ${branch} deferred: the interrupted merge marker${interrupted.markerPath ? ` at ${interrupted.markerPath}` : ""} could not be read (${interrupted.error}); it is kept and read again first. If it stays unreadable, settle that merge and remove the marker`
            : `Merge of ${branch} deferred: the interrupted merge of ${pending} landed at ${String(interrupted.landedCommit || "").slice(0, 12)} but recording it failed (${interrupted.settleError}); it is retried first`;
        log(message, { json: { branch, target: targetBranch, interrupted_merge_recovery: interrupted.action,
          pending_branch: interrupted.marker?.branch || null, pending_work_item_id: interrupted.marker?.wi_id ?? null,
          landed_commit: interrupted.landedCommit || null, error: interrupted.settleError || interrupted.error || null } });
        return { ok: false, deferred: true, reason: "interrupted_merge_unsettled", message, targetBranch };
      }

      // Pre-flight: MERGE_HEAD in the target checkout is never Posse's own
      // state — every Posse merge here is `merge --squash`, which does not
      // write MERGE_HEAD under any failure mode. Aborting it would discard a
      // human's in-progress merge resolution, so refuse like the dirty gate.
      let hasMergeHead = false;
      try {
        gitMergeExec(["rev-parse", "--verify", "MERGE_HEAD"], cwd);
        hasMergeHead = true;
      } catch {
        hasMergeHead = false;
      }
      if (hasMergeHead) {
        const message = `Merge refused: target worktree has an in-progress merge (MERGE_HEAD present) before merging ${branch}; finish or abort it manually`;
        log(message, { json: { branch, target: targetBranch, merge_in_progress: true } });
        return { ok: false, dirty: true, message };
      }
      for (const state of ["REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
        let present = false;
        try { gitMergeExec(["rev-parse", "--verify", state], cwd); present = true; } catch { /* no state ref */ }
        if (!present) continue;
        const message = `Merge refused: target worktree has an in-progress ${state} before merging ${branch}; finish or abort it manually`;
        log(message, { json: { branch, target: targetBranch, sequencer_in_progress: state } });
        return { ok: false, dirty: true, message };
      }
      for (const state of ["rebase-merge", "rebase-apply", "sequencer", "BISECT_START"]) {
        const statePath = gitMergeExec(["rev-parse", "--git-path", state], cwd);
        if (!fs.existsSync(path.resolve(cwd, statePath))) continue;
        const message = `Merge refused: target worktree has an in-progress ${state} before merging ${branch}; finish or abort it manually`;
        log(message, { json: { branch, target: targetBranch, sequencer_in_progress: state } });
        return { ok: false, dirty: true, message };
      }

      // Pre-flight: unmerged index entries without MERGE_HEAD do have Posse
      // origins (a crashed conflicted squash merge, a failed stash pop), so
      // heal them — but only after the conflicted files are snapshotted; the
      // working tree may hold hand-resolution work the stash stack does not.
      // Never drop a stash here: stale conflict cleanup cannot know which
      // stash, if any, caused it.
      // Names are repository-relative; reset them with top-anchored pathspecs.
      let unmergedFiles = [];
      try {
        unmergedFiles = [...new Set(gitNameList(gitMergeExec, cwd, ["diff", "--name-only", "--diff-filter=U"]))];
      } catch { /* git diff failed — proceed anyway */ }
      if (unmergedFiles.length > 0) {
        let snapshotRef = null;
        try {
          snapshotRef = snapshotTargetCheckout(cwd, {
            reason: "merge-preflight-unmerged",
            branchName: targetBranch,
            onMsg: (msg) => log(msg),
          });
        } catch (snapErr) {
          snapshotRef = null;
          log(`Pre-flight snapshot of unmerged paths failed: ${snapErr?.message || String(snapErr)}`);
        }
        if (!snapshotRef) {
          const message = `Merge refused: target worktree has ${unmergedFiles.length} unmerged path(s) and the pre-flight snapshot failed; resolve manually before merging ${branch}`;
          log(message, { json: { branch, target: targetBranch, files: unmergedFiles } });
          return { ok: false, dirty: true, message };
        }
        log(`Found ${unmergedFiles.length} unmerged path(s) from stale merge/stash state — snapshotted to ${snapshotRef} then resetting to HEAD, leaving stash stack untouched`, { json: { files: unmergedFiles, snapshot_ref: String(snapshotRef) } });
        try {
          for (const f of unmergedFiles) {
            gitMergeExec(["checkout", "HEAD", "--", topLiteralPathspec(f)], cwd);
          }
        } catch (resetErr) {
          // Proceeding would only refuse later as generic dirt, after another snapshot.
          const message = `Merge refused: target worktree has ${unmergedFiles.length} unmerged path(s) that could not be reset to HEAD after the pre-flight snapshot ${snapshotLabel(snapshotRef)} (${firstGitLine(resetErr)}); resolve manually before merging ${branch}`;
          log(message, { json: { branch, target: targetBranch, files: unmergedFiles, snapshot_ref: snapshotLabel(snapshotRef) } });
          return { ok: false, dirty: true, message };
        }
      }

      currentBranch = checkedOutBranch(cwd) || "HEAD";
      const sweptInferTsconfig = sweepOrphanedInferTsconfig(cwd);
      if (sweptInferTsconfig) {
        log(`Removed orphaned SCIP infer-tsconfig placeholder before merging ${branch}`, {
          json: {
            branch,
            target: targetBranch,
            path: "tsconfig.json",
            original_branch: currentBranch,
          },
        });
      }
      const statusFormat = repositories.length ? ["-z", "--no-renames"] : [];
      const status = gitMergeExec(["status", "--porcelain", "--untracked-files=all", ...statusFormat], cwd, { trim: false });
      const dirtyFiles = status
        .split(repositories.length ? "\0" : "\n")
        .filter(line => {
          const activePointerMoved = line.startsWith(" M ")
            && repositories.some(entry => entry.active && entry.pointer && line.slice(3) === entry.relative);
          // A nested checkout ahead of its recorded gitlink, or an untracked
          // clone, is that repository's state, not uncommitted main work.
          return !activePointerMoved
            && !isSubRepositoryStatePorcelainLine(cwd, line, file => repoPathToProjectPath(file, projectPrefix));
        })
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => !isRuntimePorcelainLine(line, cwd));
      if (dirtyFiles.length > 0 && dependencyInstallLockHeld(cwd)) {
        // An approved installer is changing this checkout's manifests; its
        // commit or restore cleans the tree, so the merge waits for it.
        const message = `Merge deferred: an approved dependency installer is updating ${targetBranch}; ${branch} merges after it finishes`;
        log(message, { json: { branch, target: targetBranch, deferred: true, dirty_count: dirtyFiles.length, original_branch: currentBranch } });
        return { ok: false, deferred: true, reason: "dependency_install_in_progress", message, dirtyFiles: dirtyFiles.slice(0, 50) };
      }
      if (dirtyFiles.length > 0) {
        const message = `Merge refused: target worktree has ${dirtyFiles.length} uncommitted change(s) before merging ${branch}`;
        log(message, {
          json: {
            branch,
            target: targetBranch,
            dirty: true,
            dirty_count: dirtyFiles.length,
            dirty_files: dirtyFiles.slice(0, 50),
            original_branch: currentBranch,
          },
        });
        return {
          ok: false,
          dirty: true,
          message,
          dirtyFiles: dirtyFiles.slice(0, 50),
        };
      }

      // Checkout target branch if not already on it
      if (currentBranch !== targetBranch) {
        // Git writes over ignored files as it switches, and no snapshot holds
        // them: asked first, and refused by Git itself if one appears since
        // (a19aa6899 review D3).
        const ignored = ignoredInTheWayOfSwitch(cwd, targetBranch) || [];
        if (ignored.length > 0) {
          const message = `Merge refused: switching the checkout from ${currentBranch} to ${targetBranch} would overwrite ignored local file(s): ${ignored.slice(0, 10).join(", ")}. Move or remove them, then retry`;
          log(message, { json: { branch, target: targetBranch, original_branch: currentBranch, ignored_files: ignored.slice(0, 50) } });
          return { ok: false, ignoredPathCollision: true, ignoredPaths: ignored, message };
        }
        log(`Checking out ${targetBranch} (was on ${currentBranch})`, { json: { from: currentBranch, to: targetBranch } });
        const previous = { branch: currentBranch === "HEAD" ? null : currentBranch, commit: gitMergeExec(["rev-parse", "HEAD"], cwd) };
        const switchToTarget = () => {
          gitMergeExec(["checkout", "--no-overwrite-ignore", targetBranch], cwd);
          previousCheckout = previous;
        };
        try {
          switchToTarget();
        } catch (checkoutErr) {
          const checkoutText = String(checkoutErr?.stderr || checkoutErr?.stdout || checkoutErr?.message || "");
          const overwriteMatch = checkoutText.match(/would be overwritten/i);
          if (overwriteMatch) {
            const checkoutBlockers = parseCheckoutOverwritePaths(checkoutErr);
            if (checkoutBlockers.length === 0) {
              const message = `Merge refused: checkout to ${targetBranch} was blocked, but no safe untracked path list could be parsed`;
              log(message, { json: { branch, target: targetBranch, error: firstGitLine(checkoutErr) } });
              return { ok: false, dirty: true, message };
            }

            let snapshotRef = null;
            try {
              snapshotRef = snapshotTargetCheckout(cwd, {
                reason: `target-checkout-overwrite-${targetBranch}`,
                branchName: currentBranch,
                wiId,
                onMsg: (msg) => log(msg, { json: { branch, target: targetBranch } }),
              });
            } catch (snapshotErr) {
              const message = `Merge refused: could not snapshot checkout-blocking untracked files before switching to ${targetBranch}`;
              log(message, {
                json: {
                  branch,
                  target: targetBranch,
                  checkout_blockers: checkoutBlockers.slice(0, 50),
                  error: firstGitLine(snapshotErr),
                },
              });
              return { ok: false, dirty: true, message, dirtyFiles: checkoutBlockers.slice(0, 50) };
            }
            if (!snapshotRef) {
              const message = `Merge refused: checkout-blocking untracked files were not snapshotted before switching to ${targetBranch}`;
              log(message, {
                json: {
                  branch,
                  target: targetBranch,
                  checkout_blockers: checkoutBlockers.slice(0, 50),
                },
              });
              return { ok: false, dirty: true, message, dirtyFiles: checkoutBlockers.slice(0, 50) };
            }

            log(`Checkout blocked by conflicting untracked files — snapshotted and cleaning named paths`, {
              json: {
                branch,
                target: targetBranch,
                checkout_blockers: checkoutBlockers.slice(0, 50),
                snapshot_ref: snapshotLabel(snapshotRef),
                error: firstGitLine(checkoutErr),
              },
            });
            // git names the blockers from the repository root.
            gitMergeExec(["clean", "-fd", "--", ...checkoutBlockers.map(topLiteralPathspec)], cwd);
            switchToTarget();
          } else {
            throw checkoutErr;
          }
        }
      }

      // Merge the WI branch as a squash to avoid retry/fix-of-fix commit noise on main.
      const preMergeHead = (() => {
        try { return gitMergeExec(["rev-parse", "HEAD"], cwd); } catch { return null; }
      })();
      // The work item's generation this merge is for: the one its caller
      // asked for, checked above, or else its latest reopen. The marker and
      // the evidence name it, so a repair after a later reopen does not take
      // this commit for the follow-up's (d1958e7 recovery review F1), nor a
      // reopen before the merge began for this commit's (73e8177 operator
      // review F2).
      const askedGeneration = expectedWork ? expectedWork.reopenEventId ?? null : generationReopenEventId;
      const mergeGeneration = wiId == null ? {}
        : { reopen_event_id: askedGeneration !== undefined ? askedGeneration : latestWorkItemReopen(wiId)?.id ?? null };
      log(`Squash-merging ${branch} into ${targetBranch}`, { json: { branch, target: targetBranch } });
      let mergeHash = null;
      let mergeStep = "merge";
      let mergeCreated = false;
      let acceptedSourceHead = null;
      let landedCommit = null;
      // The squash is built apart from the target checkout, whose index and
      // files any other writer shares: `git merge-tree` merges the two
      // commits (`expectedSquash`), and the nested pointers this merge lands
      // and its handoff resolutions are put into that tree with plumbing
      // (`squashTree`, the candidate the gate verifies and the commit
      // publishes). A conflict nothing resolves stops the merge there
      // (19a0a31 conflict attribution recheck). The commit hooks run and the
      // commit is made apart too (`preparedCommit`). Only then does the
      // checkout go from the target's tree (`targetTree`) to the squash's,
      // where nothing at the paths that changes (`squashChanges`) is
      // anybody else's, and the branch follows at once; a failure in
      // between takes back that move (target-checkout-move.js).
      let repoRoot = null;
      let expectedSquash = null;
      let squashTree = null;
      let targetTree = null;
      let squashChanges = new Map();
      let preparedCommit = null;
      let checkoutTouched = false;
      let checkoutMoved = false;
      let checkoutTimedOut = false;
      // The commit marker with the commit it is landing (19a0a31 rollback
      // review 4).
      let commitMarker = null;
      let landingCommit = null;
      const recordLanding = (commit) => {
        landingCommit = commit;
        if (commitMarker) writeMergeInProgressMarker(gitMergeExec, cwd, { ...commitMarker, landing_commit: commit }, { replace: true });
      };
      // Evidence the gate leaves for after the commit: checks merged under an
      // operator waiver or proceeding as target_unavailable (recorded on this
      // work item at the merge commit), and checks that passed (they resolve
      // earlier debt entries for the same command).
      let gateOutcome = null;
      // What a merge took, whether or not main needed a commit for it: later
      // cleanup deletes the branch only at that commit (a19aa6899 review D6).
      const recordMergedWork = (mergeHash, cwd) => {
        recordReviewedSourceMerge({ workItemId: wiId, sourceHead: acceptedSourceHead, mergeHash, cwd, git: gitMergeExec });
        if (wiId != null && acceptedSourceHead) {
          recordMergedSource({ workItemId: wiId, branch, reopenEventId: mergeGeneration.reopen_event_id ?? null,
            sourceHead: acceptedSourceHead, mergeCommit: mergeHash });
        }
        clearDeterministicMergeFailure(wiId);
      };
      // Record a landed main commit's reviewed source and evidence. A failure
      // after the commit is not a failed merge: it is reported, and the marker
      // is kept so the repair settles it (as for a process that died there).
      const settleLandedMerge = (mergeHash, outcome, cwd) => {
        try {
          recordMergedWork(mergeHash, cwd);
          settleLandedMergeEvidence({ wiId, mergeHash, targetBranch, outcome, cwd, reopenEventId: mergeGeneration.reopen_event_id });
          return null;
        } catch (error) {
          keepMergeMarker = true;
          const reason = firstGitLine(error);
          logEvent({ work_item_id: wiId ?? null, event_type: EVENT_TYPES.GIT_MERGE, actor_type: EVENT_ACTORS.SYSTEM,
            message: `Merged ${branch} into ${targetBranch} at ${mergeHash}, but its evidence could not be recorded: ${reason}; the next merge or startup records it`,
            event_json: JSON.stringify({ branch, target: targetBranch, merge_hash: mergeHash, settlement_outstanding: true, error: reason }) });
          return reason;
        }
      };

      // The first commit in (merge base, target head] where this check last
      // passed: debt attribution starts there, so neighbours merged before
      // that pass are not suspects. Falls back to the merge base.
      const attributionRangeStart = (result, candidate, mergeBase) => {
        if (!/^[0-9a-f]{40}$/i.test(String(mergeBase || ""))) return mergeBase || null;
        let commits = [];
        try {
          commits = passingReceiptCommits(String(result.test?.name || ""), { cwdRelative: result.cwd_relative || null });
        } catch { commits = []; }
        for (const commit of commits) {
          try {
            gitMergeExec(["merge-base", "--is-ancestor", commit, candidate.targetHead], candidate.checkout);
            gitMergeExec(["merge-base", "--is-ancestor", mergeBase, commit], candidate.checkout);
            return commit;
          } catch { /* not in range; try an older pass */ }
        }
        return mergeBase;
      };

      // Nested checkouts mounted as the candidate has them.
      const mountCandidate = repositories.length ? (info) => mountSubRepositoryCandidates(gitMergeExec, repositories, info) : null;

      const runProjectedCandidateGate = (stagedRepoFiles) => {
        mergeStep = "integration_gate";
        // The squash's own tree, not the index as it is by now.
        if (!squashTree) throw new Error(`No squash tree of ${branch} to verify; retry the merge`);
        const candidateTree = squashTree;
        // `git diff` names staged files from the repository root; registered
        // test targets, declared checks and typechecks name them relative to
        // the project (`cwd`), which is all they can select.
        const projectPrefix = gitProjectPrefix(gitMergeExec, cwd);
        const stagedFiles = [...new Set([...stagedRepoFiles
          .filter((file) => file.startsWith(projectPrefix))
          .map((file) => repoPathToProjectPath(file, projectPrefix)),
          ...repositories.filter(entry => entry.active).flatMap(entry => (entry.files || []).map(file => `${entry.path}/${file}`))])];
        const gateDeadlineMs = Math.min(Date.now() + MERGE_GATE_WALL_BUDGET_MS, budgetEndMs);
        // One reading of the debt setting decides this gate: what blocks, the
        // waiver a recovery answer can grant, and its no-progress comparison
        // all follow the decision stamped below (stampMergeGateDecision).
        const allowProvenDebt = allowProvenMergeDebt();
        // What the candidate mounts in nested checkouts its tree does not
        // record: a receipt is reused only if its run read the same.
        const nestedInputs = repositories.length ? mountedSubRepositoryInputs(gitMergeExec, repositories) : [];
        let candidateTests = withTemporaryMergeCandidateCheckout({ cwd, git: gitMergeExec, tree: candidateTree, dependencySources: workItemDependencySources(wiId),
            mount: mountCandidate,
          }, (candidate) => {
            let tests = runDeclaredMergeCandidateChecks({ cwd, jobs: mainMergeJobs, git: gitMergeExec, candidate,
                deadlineMs: gateDeadlineMs, nestedInputs, pointerPaths: repositories.filter((entry) => entry.pointer).map((entry) => entry.path) });
            if (!tests.ok && wiId != null && !hasSubRepositoryWork) {
              const workItem = getWorkItem(wiId);
              const runCurrent = (initial, timeoutMs) => {
                  const one = runDeclaredMergeCandidateChecks({
                    cwd, git: gitMergeExec,
                    namedCommand: initial.test.name,
                    candidate: { ...candidate, reset: () => {} },
                    run: (command, options) => runCloseoutTestCommandSync(command, { ...options, timeoutMs }),
                  });
                  return one?.results[0] || null;
              };
              const lookupWorkItem = (branchName) => getDb().prepare(
                "SELECT id, branch_name, merge_state FROM work_items WHERE branch_name = ? ORDER BY id DESC LIMIT 1",
              ).get(branchName);
              tests = {
                ...tests,
                results: tests.results.map((result) => {
                  if (result.ok || result.required_at_merge || result.source === "indexed_test" || result.advisory === true) return result;
                  const debt = result.status === "unavailable"
                    ? classifyUnavailableMergeCheck({
                      candidateResult: result,
                      candidateCommit: candidate.candidateCommit,
                      targetHead: candidate.targetHead,
                      reset: candidate.reset,
                      runCurrent: (timeoutMs) => runCurrent(result, timeoutMs),
                      deadlineMs: gateDeadlineMs,
                    })
                      : classifyMergeTargetDebt({
                      candidateResult: result,
                      candidateCommit: candidate.candidateCommit,
                      targetHead: candidate.targetHead,
                      rangeStart: result.source === "job_test_command" || tests.source === "job_test_command"
                        ? attributionRangeStart(result, candidate, workItem?.merge_base_hash)
                        : workItem?.merge_base_hash,
                      targetBranch,
                      checkout: candidate.checkout,
                      git: gitMergeExec,
                      reset: candidate.reset,
                      runCurrent: (timeoutMs) => runCurrent(result, timeoutMs),
                      lookupWorkItem,
                      deadlineMs: gateDeadlineMs,
                    });
                  return { ...result, target_debt_classification: debt };
                }),
              };
              // A check that could not run proceeds unverified unless the target
              // ran it: then this change is what made it unrunnable.
              tests.ok = tests.results.every((result) => !mergeCheckBlocks(result, { allowProvenDebt }));
              const outcomes = tests.results.filter((result) => !result.ok)
                .map((result) => result.target_debt_classification?.outcome || MERGE_TARGET_COMPARISON_OUTCOMES.UNVERIFIED);
              tests.summary = `${tests.summary}; target comparison: ${outcomes.join(", ")}`;
            }
            return tests;
          });
        // Each nested repository's gate already ran its own checks on its own
        // candidate (prepareSubRepositorySquashes) and nothing there blocked.
        // They are evidence of this merge too: recorded with the main results,
        // never run again and never compared with the main target.
        const nestedResults = repositories.flatMap((entry) => (entry.active && Array.isArray(entry.gateResults) ? entry.gateResults : []));
        if (nestedResults.length > 0) {
          const count = (status) => nestedResults.filter((result) => result.status === status).length;
          const nested = { passed: count("passed"), failed: count("failed"), unavailable: count("unavailable"), timed_out: count("timed_out") };
          candidateTests = {
            ...candidateTests,
            results: [...candidateTests.results, ...nestedResults],
            matched: (candidateTests.matched || 0) + nestedResults.length,
            passed: (candidateTests.passed || 0) + nested.passed,
            failed: (candidateTests.failed || 0) + nested.failed,
            unavailable: (candidateTests.unavailable || 0) + nested.unavailable,
            timed_out: (candidateTests.timed_out || 0) + nested.timed_out,
            summary: `${candidateTests.summary}; sub-repository checks: ${nested.passed} passed, ${nested.failed} failed, ${nested.unavailable} unavailable${nested.timed_out ? `, ${nested.timed_out} timed out` : ""}`,
          };
        }
        // Registered tests are one source of evidence; the jobs' own focused
        // receipts on the branch head are another. Report both, so an empty
        // registry never reads as "nothing was tested".
        // All of it is about the commit the squash takes, wherever the branch
        // is by now (a19aa6899 review D5).
        const branchHead = acceptedSourceHead;
        // Defensive: the pre-refresh check and the rebind already settled
        // this; a review answered meanwhile for another commit fails closed.
        const reviewState = wiId == null ? null : currentMergeVerificationApproval(wiId);
        if (reviewState && reviewState.reviewed_branch_head !== branchHead) {
          const error = new Error(`Merge review gate #${reviewState.gate_job_id} covered a different branch commit; review the current branch before merging`);
          error.code = "POSSE_MERGE_REVIEW_STALE";
          error.gateJobId = reviewState.gate_job_id;
          throw error;
        }
        let focusedChecks = [];
        try { focusedChecks = postChangeReceiptsAtCommit(wiId, branchHead); } catch { focusedChecks = []; }
        candidateTests = { ...candidateTests, candidate_tree: candidateTree, target_head: preMergeHead,
          sub_repositories: nestedInputs };
        for (const result of candidateTests.results) {
          const debt = result.target_debt_classification;
          if (!MERGE_TARGET_DEBT_OUTCOMES.includes(debt?.outcome)) continue;
          const introducerId = debt.introducer?.work_item_id;
          const command = String(result.test?.name || result.test?.id || "");
          if (!introducerId) {
            // Red on the target already, with no work item to charge it to
            // (a deferred registry suite compared with the target directly).
            logEvent({ work_item_id: wiId, event_type: EVENT_TYPES.GIT_MERGE_TARGET_DEBT,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `${command} already fails the same way on ${targetBranch}: ${debt.outcome}, not introduced by WI#${wiId}`,
              event_json: JSON.stringify({ outcome: debt.outcome, command, cwd_relative: result.cwd_relative || null, ...debt }) });
            continue;
          }
          const record = recordTargetDebt(introducerId, { command, cwd_relative: result.cwd_relative || null,
            failure_fingerprint: debt.failure_fingerprint || null,
            commit: debt.introducer.commit, target_branch: targetBranch, outcome: debt.outcome,
            blocked_work_item_ids: [wiId] });
          if (!record) continue;
          logEvent({ work_item_id: wiId, event_type: EVENT_TYPES.GIT_MERGE_TARGET_DEBT,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `${targetBranch} ${debt.outcome} in ${command} introduced by WI#${introducerId}`,
            event_json: JSON.stringify({ outcome: debt.outcome, command, ...debt }) });
          logEvent({ work_item_id: introducerId, event_type: EVENT_TYPES.WORK_ITEM_TARGET_DEBT_INTRODUCED,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `${command} blocked WI#${wiId} on ${targetBranch}`,
            event_json: JSON.stringify(record) });
        }
        const debtWaiver = wiId == null ? null : mergeVerificationDebtWaiver(wiId, branchHead);
        candidateTests = stampMergeGateDecision(candidateTests, { allowProvenDebt });
        const blocking = candidateTests.results.filter((result) => result.blocking);
        const operatorWaived = mergeTestWaiverCovers(testWaiver, candidateTests);
        // A waiver only matters when something blocks; advisory results are
        // recorded as they are, never as waived.
        const reviewDebtWaived = blocking.length > 0 && mergeVerificationDebtWaiverCovers(debtWaiver, candidateTests);
        const waived = blocking.length > 0 && (operatorWaived || reviewDebtWaived);
        const focusedSummary = focusedChecks.length === 0
          ? "no focused check ran on the branch head"
          : `focused checks on the branch head: ${focusedChecks.slice(0, 4).map((check) => `${check.command || "check"} ${check.status}`).join("; ")}`;
        logEvent({
          work_item_id: wiId,
          event_type: EVENT_TYPES.GIT_MERGE_CANDIDATE_TESTS,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Projected merge candidate tests: ${candidateTests.summary}; ${focusedSummary}`,
          event_json: JSON.stringify({
            branch,
            target_branch: targetBranch,
            branch_head: branchHead,
            target_head: preMergeHead,
            staged_files: stagedFiles.slice(0, 100),
            focused_checks: focusedChecks.slice(0, 10),
            candidate_tree: candidateTests.candidate_tree,
            operator_waiver: waived ? testWaiver : null,
            review_debt_waiver: reviewDebtWaived ? debtWaiver : null,
            matched: candidateTests.matched,
            passed: candidateTests.passed,
            failed: candidateTests.failed,
            unavailable: candidateTests.unavailable,
            timed_out: candidateTests.timed_out || 0,
            blocking: blocking.length,
            // The same selection the stored evidence keeps: blockers first.
            tests: orderedMergeGateResults(candidateTests).slice(0, MERGE_GATE_STORED_RESULTS).map((result) => ({
              test_id: result.test?.id || null,
              name: result.test?.name || null,
              ok: result.ok === true,
              status: result.status || null,
              blocking: result.blocking === true,
              failure_kind: result.failure_kind || null,
              signal: result.signal || null,
              repository: result.repository || null,
              note: result.note == null ? null : mergeGateOutputTail(result.note),
              run_id: result.run_id || null,
              failure: result.failure?.message == null ? null : mergeGateOutputTail(result.failure.message),
              target_debt_classification: result.target_debt_classification || null,
            })),
          }),
        });
        if (!candidateTests.ok && !waived) {
          const firstFailure = blocking[0] || candidateTests.results.find((result) => !result.ok);
          const debt = firstFailure?.target_debt_classification;
          const gateError = new Error(
            `Projected merge candidate ${firstFailure?.status === "unavailable" ? "has an unverified required check" : "failed test"} ${firstFailure?.test?.name || firstFailure?.test?.id || "unknown"} on ${targetBranch}`
            + `${debt ? ` (${debt.outcome}${debt.introducer ? `, WI#${debt.introducer.work_item_id}` : ""})` : ""}: `
            + `${mergeCheckFailureSummary(firstFailure)}`,
          );
          gateError.code = "POSSE_MERGE_CANDIDATE_TEST_FAILED";
          // Classification is done: store only bounded evidence.
          gateError.integrationGate = boundMergeGateEvidence(candidateTests);
          throw gateError;
        }
        gateOutcome = mergeGateOutcomeFromResults(candidateTests.results, {
          tree: candidateTests.candidate_tree,
          allowProvenDebt,
          waived,
          waivedByGate: operatorWaived ? testWaiver?.gate_job_id : debtWaiver?.gate_job_id,
        });
        // The library revisions the main checks ran with. A settlement records
        // a main pass at these: what this gate is evidence of, not an earlier
        // attempt's (7f7a234 review F1).
        gateOutcome.mounted = repositories.filter((entry) => entry.active && /^[0-9a-f]{40}$/iu.test(String(entry.commit || "")))
          .map((entry) => ({ path: entry.path, commit: entry.commit }));
        return candidateTests;
      };

      // Nothing at a path the squash changes is anybody else's: not staged,
      // even as the squash has it, not edited or deleted, and no file,
      // ignored or not, where it writes one (19a0a31 isolated squash review
      // 1 and 2). What the checkout then takes is this merge's alone.
      const assertCheckoutFree = () => {
        const found = checkoutCollisions(gitMergeExec, cwd, { from: targetTree, changes: squashChanges });
        if (found.staged.length > 0) throw targetStagedMergeError(branch, targetBranch, found.staged, { during: true });
        if (found.edited.length > 0) throw targetEditedMergeError(branch, targetBranch, found.edited);
        if (found.ignored.length > 0) throw ignoredPathCollisionMergeError(found.ignored);
        if (found.untracked.length > 0) throw untrackedPathMergeError(found.untracked);
      };

      // The target is where the merge began, and nobody has begun a Git
      // operation in its checkout since: an unfinished merge there records
      // that commit as its parent (a19aa6899 review D9).
      const assertTargetReady = () => {
        const operation = operationUnfinishedIn(cwd);
        if (operation) throw targetBusyMergeError(branch, targetBranch, operation);
        assertBranchInPlace(gitMergeExec, cwd, targetBranch, preMergeHead);
      };

      // The squash commit, hooks passed, with the target checkout and branch
      // as they were. What lands is the tree the gate verified, on the head
      // the merge began from (19a0a31 review P1). The marker first records
      // what landing means: the commit can land and its process die while a
      // slow post-commit hook runs, and the next repair then recognizes this
      // exact commit and records the gate's evidence from it.
      const prepareLanding = () => {
        if (preparedCommit) return;
        const verifiedTree = gateOutcome?.tree || null;
        if (!verifiedTree) throw new Error(`No verified candidate tree to commit for ${branch}; retry the merge`);
        commitMarker = {
          branch,
          target: targetBranch,
          pre_merge_head: preMergeHead,
          wi_id: wiId,
          ...mergeGeneration,
          subject: expectedSquashSubject(branch, targetBranch),
          phase: "commit",
          source_head: acceptedSourceHead,
          target_tree: targetTree,
          candidate_tree: verifiedTree,
          gate_outcome: compactMergeGateOutcome(gateOutcome),
        };
        writeMergeInProgressMarker(gitMergeExec, cwd, commitMarker, { replace: true });
        mergeMarkerWritten = true;
        mergeStep = "commit";
        preparedCommit = prepareSquashCommit({ cwd, targetBranch, tree: verifiedTree, parent: preMergeHead,
          args: squashCommitArgs(expectedSquashSubject(branch, targetBranch), sharedTrunkOperationId, wiId, { branch, targetBranch, cwd, sourceHead: acceptedSourceHead }),
          dependencySources: workItemDependencySources(wiId), mount: mountCandidate });
      };

      // Every squash lands here, a timed-out one's retry too: the marker
      // names the commit, the checkout takes its tree, and the branch moves
      // to it, with nothing slow in between.
      const landSquash = () => {
        prepareLanding();
        mergeStep = "commit";
        recordLanding(preparedCommit.commit);
        assertTargetReady();
        if (!checkoutMoved) {
          assertCheckoutFree();
          mergeStep = "checkout";
          checkoutTouched = true;
          try {
            moveCheckout(gitMergeExec, cwd, targetTree, squashTree);
          } catch (error) {
            checkoutTimedOut = isGitTimeoutError(error);
            throw error;
          }
          checkoutMoved = true;
          mergeStep = "commit";
        }
        advanceBranch(gitMergeExec, cwd, { branch: targetBranch, commit: preparedCommit.commit, parent: preMergeHead,
          message: `commit: ${preparedCommit.subject}` });
        landedCommit = preparedCommit.commit;
        mergeCreated = true;
        mergeStep = "postcommit";
        releaseMovedCheckout();
        runPostCommitHook(cwd, log, branch, targetBranch);
        return landedCommit;
      };

      // The checkout switched to another branch in the instant it took the
      // squash, which has landed on its own: that branch does not keep it.
      const releaseMovedCheckout = () => {
        let headRef = null;
        try { headRef = gitMergeExec(["symbolic-ref", "-q", "HEAD"], cwd); } catch { headRef = null; }
        if (headRef === `refs/heads/${targetBranch}`) return;
        let problem = null;
        try {
          const taken = takeBackUnfinishedMove(gitMergeExec, cwd, { from: targetTree, to: squashTree });
          if (taken.state === "blocked") problem = taken.reason;
        } catch (error) { problem = firstGitLine(error); }
        if (!problem) return;
        keepMergeMarker = true;
        log(`Merged ${branch} into ${targetBranch}, but the checkout left ${targetBranch} meanwhile: ${problem}`, { json: { branch, target: targetBranch, error: problem } });
      };

      // The candidate: merge-tree's tree with the nested pointers this merge
      // lands and the handoff resolutions of its conflicts in place, built
      // and checked from tree objects alone (19a0a31 conflict attribution
      // recheck 1-3). A conflict left unresolved stops the merge with the
      // target checkout untouched.
      const buildSquashTree = () => {
        const entries = new Map();
        const pointers = repositories.filter((entry) => entry.active && entry.pointer);
        if (pointers.length > 0) {
          const merged = literalTreeEntries(repoRoot, expectedSquash.tree, pointers.map((entry) => entry.relative));
          for (const entry of pointers) {
            // Merge-tree left a gitlink there, every stage of it if conflicted.
            const stages = expectedSquash.conflicts.get(entry.relative);
            const found = stages ? Object.values(stages) : [merged.get(entry.relative)];
            if (found.length === 0 || found.some((value) => !String(value || "").startsWith("160000 "))) {
              throw new Error(`Main merge would replace the gitlink at ${entry.path}`);
            }
            entries.set(entry.relative, `160000 ${entry.commit}`);
          }
        }
        let unresolved = expectedSquash.conflicted.filter((file) => !entries.has(file));
        if (!expectedSquash.clean && expectedSquash.conflicted.length === 0) throw squashConflictError(branch, targetBranch, expectedSquash, []);
        if (unresolved.length > 0) {
          let resolution = null;
          let transient = false;
          if (hasSubRepositoryWork || !sentBackImports.length) {
            try {
              resolution = resolveHandoffMergeConflicts({ exec: gitMergeExec, cwd, head: preMergeHead, source: acceptedSourceHead,
                conflicts: new Map(unresolved.map((file) => [file, expectedSquash.conflicts.get(file)])) });
              transient = resolution.transient === true;
            } catch (error) {
              transient = true;
              log(`Handoff conflict auto-resolution failed: ${firstGitLine(error)}`, {
                json: { branch, target: targetBranch, error: firstGitLine(error) },
              });
            }
          }
          if (resolution?.resolved) {
            log(`Auto-resolved ${resolution.files.length} handoff-duplication conflict(s) for ${branch}`, {
              json: { branch, target: targetBranch, auto_resolved_handoff_files: resolution.files.slice(0, 50) },
            });
            for (const [file, entry] of resolution.entries) entries.set(file, entry);
            unresolved = unresolved.filter((file) => !entries.has(file));
          } else if (resolution?.reason && resolution.reason !== "no_conflicted_files") {
            log(`Handoff conflict auto-resolution declined: ${resolution.reason}`, {
              json: { branch, target: targetBranch, reason: resolution.reason },
            });
          }
          if (unresolved.length > 0) throw squashConflictError(branch, targetBranch, expectedSquash, unresolved, { transient });
        }
        if (entries.size === 0) return expectedSquash.tree;
        const tree = treeWithEntries(repoRoot, expectedSquash.tree, entries);
        // It differs from merge-tree's tree at exactly those paths, each at
        // exactly its entry: a resolved conflict never reaches the commit
        // holding anything else (19a0a31 conflict attribution recheck 2).
        const differing = [...treeChanges(gitMergeExec, cwd, expectedSquash.tree, tree).keys()];
        const placed = literalTreeEntries(repoRoot, tree, [...entries.keys()]);
        const wrong = [...differing.filter((file) => !entries.has(file)),
          ...[...entries].filter(([file, entry]) => placed.get(file) !== entry).map(([file]) => file)];
        if (wrong.length > 0) throw new Error(`The squash tree of ${branch} did not come out as built at ${wrong.slice(0, 5).join(", ")}; nothing was merged`);
        return tree;
      };

      // Execute the squash + (optional) commit sequence and return the new
      // HEAD. Extracted so the untracked-overwrite recovery path can re-run
      // the same body after snapshotting and cleaning blockers.
      const attemptSquashMerge = (label = "merge") => {
        expectedSquash = null;
        squashTree = null;
        squashChanges = new Map();
        preparedCommit = null;
        // The local branch, never a tag or remote ref of the same name.
        acceptedSourceHead = gitMergeExec(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], cwd);
        if (acceptedSourceHead !== allowedSourceHead) {
          mergeStep = "source-identity";
          throw sourceMovedMergeError(branch, allowedSourceHead, acceptedSourceHead);
        }
        mergeStep = "runtime-path-preflight";
        const branchPaths = String(gitMergeExec([
          "-c", "core.quotePath=false", "ls-tree", "-rz", "--name-only", acceptedSourceHead,
        ], cwd, { trim: false }) || "").split("\0").filter(Boolean);
        const branchRuntimePaths = filterPosseRuntimePaths(branchPaths);
        if (branchRuntimePaths.length > 0) throw reservedRuntimeMergeError(branchRuntimePaths);

        mergeStep = "merge";
        repoRoot = gitWorktreeRoot(gitMergeExec, cwd);
        targetTree = gitMergeExec(["rev-parse", `${preMergeHead}^{tree}`], cwd);
        assertBranchInPlace(gitMergeExec, cwd, targetBranch, preMergeHead);
        emitMergePhase(onPhase, "merge", `${label === "merge" ? "Merging" : "Retrying merge of"} ${branch} into ${targetBranch}`, { branch, target: targetBranch });
        writeMergeInProgressMarker(gitMergeExec, cwd, {
          branch,
          target: targetBranch,
          pre_merge_head: preMergeHead,
          wi_id: wiId,
          ...mergeGeneration,
          subject: expectedSquashSubject(branch, targetBranch),
          target_tree: targetTree,
        }, { replace: mergeMarkerWritten });
        mergeMarkerWritten = true;
        // The squash starts from the target commit exactly.
        mergeStep = "target-index";
        if (gitMergeExec(["write-tree"], cwd) !== targetTree) {
          throw targetStagedMergeError(branch, targetBranch, gitNameList(gitMergeExec, cwd, ["diff", "--cached", "--name-only", "--no-renames", preMergeHead]));
        }
        mergeStep = "expected-squash";
        expectedSquash = expectedSquashOf(repoRoot, preMergeHead, acceptedSourceHead);
        mergeStep = "merge";
        if (hasSubRepositoryWork) {
          mergeStep = "sub_repository_gate";
          prepareSubRepositorySquashes({ git: gitMergeExec, entries: repositories, branch,
            jobs: mergeJobs, wiId, deadlineMs: Math.min(budgetEndMs, Date.now() + MERGE_GATE_WALL_BUDGET_MS),
            run: runCloseoutTestCommand,
            checkCollisions: assertNoIgnoredFilesInTheWay,
          });
          mergeStep = "merge";
        }
        squashTree = buildSquashTree();
        assertSubRepositoryPathsPreserved(gitMergeExec, cwd, repositories, squashTree);
        squashChanges = treeChanges(gitMergeExec, cwd, targetTree, squashTree);
        const stagedFiles = [...squashChanges.keys()];
        const candidateRuntimePaths = candidateRuntimePathsOf(cwd, squashTree);
        if (candidateRuntimePaths.length > 0) throw reservedRuntimeMergeError(candidateRuntimePaths);
        // Whether the checkout can take it, asked before the gate runs.
        if (stagedFiles.length > 0) {
          assertCheckoutFree();
          moveCheckout(gitMergeExec, cwd, targetTree, squashTree, { dryRun: true });
        }
        if (stagedFiles.length > 0 || hasSubRepositoryWork) runProjectedCandidateGate(stagedFiles);
        if (stagedFiles.length > 0) {
          log(`Creating squash merge commit for ${branch} into ${targetBranch}`, {
            json: {
              branch,
              target: targetBranch,
              staged_count: stagedFiles.length,
              staged_files: stagedFiles.slice(0, 50),
            },
          });
          emitMergePhase(onPhase, "commit", `Committing squash merge of ${branch}`, { branch, target: targetBranch });
          // Before anything lands, here or in a nested repository.
          prepareLanding();
        }
        if (hasSubRepositoryWork) {
          mergeStep = "sub_repository_land";
          assertTargetReady();
          if (gitMergeExec(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], cwd) !== acceptedSourceHead
            || (stagedFiles.length === 0 && gitMergeExec(["write-tree"], cwd) !== gateOutcome?.tree)) {
            throw new Error("The main merge candidate moved during verification; retry the merge");
          }
          if (stagedFiles.length > 0) assertCheckoutFree();
          // No main commit: the main checks' outcome travels with the
          // nested landings, the only commits this merge makes.
          landSubRepositorySquashes({ git: gitMergeExec, entries: repositories, branch, wiId, withWorktreeLock,
            checkCollisions: assertNoIgnoredFilesInTheWay,
            mainEvidence: gateOutcome ? compactMergeGateOutcome(gateOutcome) : null, mainCommitPending: stagedFiles.length > 0 });
        }
        if (stagedFiles.length > 0) return landSquash();
        log(`No staged changes after squash merge of ${branch}; branch likely already integrated`, {
          json: { branch, target: targetBranch },
        });
        // True of the commit it was worked out on, and of no other: a target
        // that moved meanwhile may not hold the work (a19aa6899 review D4).
        assertBranchInPlace(gitMergeExec, cwd, targetBranch, preMergeHead);
        return preMergeHead;
      };

      try {
        mergeHash = attemptSquashMerge();
      } catch (mergeErr) {
        let finalMergeErr = mergeErr;
        // The squash is refused, changing nothing, when an untracked file is
        // in the way (asked before the gate). The pre-checkout snapshot path
        // doesn't catch this because no checkout occurred (we were already on
        // targetBranch). Mirror that recovery here: snapshot the blockers,
        // clean the named paths only, and retry once.
        const untrackedBlocked = mergeStep === "merge" && Array.isArray(mergeErr?.untrackedBlockers);
        if (untrackedBlocked) {
          const blockers = mergeErr.untrackedBlockers;
          if (blockers.length > 0) {
            let snapshotRef = null;
            try {
              snapshotRef = snapshotTargetCheckout(cwd, {
                reason: `target-checkout-overwrite-${targetBranch}`,
                branchName: currentBranch,
                wiId,
                onMsg: (msg) => log(msg, { json: { branch, target: targetBranch } }),
              });
            } catch (snapshotErr) {
              log(`Merge refused: could not snapshot merge-blocking untracked files before merging ${branch}`, {
                json: {
                  branch,
                  target: targetBranch,
                  merge_blockers: blockers.slice(0, 50),
                  error: firstGitLine(snapshotErr),
                },
              });
            }
            if (snapshotRef) {
              log(`Merge blocked by conflicting untracked files — snapshotted and cleaning named paths`, {
                json: {
                  branch,
                  target: targetBranch,
                  merge_blockers: blockers.slice(0, 50),
                  snapshot_ref: snapshotLabel(snapshotRef),
                  error: firstGitLine(mergeErr),
                },
              });
              try {
                gitMergeExec(["clean", "-fd", "--", ...blockers.map(topLiteralPathspec)], cwd);
                mergeHash = attemptSquashMerge("retry");
              } catch (retryErr) {
                finalMergeErr = retryErr;
              }
            }
          }
        }

        if (mergeHash != null) {
          // Recovery succeeded — drop into the post-merge success block.
        } else {
        // For content conflicts, git's first stderr line is the informational
        // "Auto-merging <file>" — surface the CONFLICT lines instead so the
        // review UI names the actual blocker.
        const conflictError = mergeConflictSummary(finalMergeErr);
        const error = conflictError || firstGitLine(finalMergeErr);
        const timedOut = isGitTimeoutError(finalMergeErr);
        // The squash's conflicts as merge-tree reported them, never the
        // shared index (where another writer's merge may be under way).
        const squashConflicts = Array.isArray(finalMergeErr?.conflictFiles) ? finalMergeErr.conflictFiles : [];
        const resolverTransientFailure = finalMergeErr?.resolverTransient === true;
        const subRepositoryConflict = finalMergeErr?.subRepositoryConflict || null;
        // Only a conflict one of those merges reported: a hook's output that
        // says CONFLICT is its own refusal.
        const deterministicConflict = !timedOut
          && !resolverTransientFailure
          && (Array.isArray(finalMergeErr?.conflictFiles) || !!subRepositoryConflict);
        if (timedOut) {
          const recovered = recoverTimedOutMerge(branch, cwd, log, onPhase, {
            step: mergeStep,
            targetBranch,
            preMergeHead,
            verifiedTree: gateOutcome?.tree || null,
            landingCommit,
            // Not with nothing to commit, or nested repositories still to land.
            land: squashChanges.size > 0 && repositories.every((entry) => !entry.active || entry.landed) ? landSquash : null,
          });
          if (recovered?.ok) {
            recovered.sourceHead = acceptedSourceHead;
            const outstanding = settleLandedMerge(recovered.mergeHash, gateOutcome, cwd);
            if (outstanding) {
              Object.assign(recovered, { settlementOutstanding: true,
                message: `${recovered.message}; its evidence is not recorded yet (${outstanding}): the next merge or startup records it` });
            }
            if (!suppressPostMergeEffects) {
              emitAtlasMainAdvancedAfterMerge({
                wiId,
                branchName: branch,
                targetBranch,
                mergeHash: recovered.mergeHash,
                cwd,
                source: "merge",
              });
            }
            return recovered;
          }
        }
        const failureMessage = timedOut
          ? `Merge timed out: ${branch} into ${targetBranch} after ${GIT_MERGE_TIMEOUT_MS}ms — aborting`
          : `Merge failed: ${branch} into ${targetBranch} — aborting`;
        log(failureMessage, {
          json: {
            branch,
            target: targetBranch,
            error,
            timed_out: timedOut,
            timeout_ms: timedOut ? GIT_MERGE_TIMEOUT_MS : null,
          },
        });
        // Undo what this attempt did, and only that. Everything but the last
        // step happened apart from the target checkout. Once that touched it,
        // what it left is taken back, whatever branch the checkout is on now:
        // the whole move where nothing has changed since, or the files a
        // failed one had written (19a0a31 isolated squash review 3 and 4).
        // Otherwise the checkout stays as it is, and the marker with it, for
        // the next repair. A move that timed out may not have stopped yet.
        let checkoutProblem = null;
        if (checkoutTouched && !mergeCreated) {
          try {
            if (checkoutTimedOut) throw new Error(`the ${targetBranch} checkout may hold part of the merge, which was cut short; the next merge or startup takes it back`);
            const taken = takeBackUnfinishedMove(gitMergeExec, cwd, { from: targetTree, to: squashTree }, {
              snapshot: () => snapshotTargetCheckout(cwd, { reason: "interrupted-merge-gate", branchName: targetBranch, wiId,
                onMsg: (msg) => log(msg, { json: { branch, target: targetBranch } }) }),
            });
            if (taken.state === "blocked") throw new Error(taken.reason);
            if (taken.snapshotRef) {
              log(`Took back ${taken.paths.length} file(s) an unfinished merge of ${branch} had written; preserved at ${snapshotLabel(taken.snapshotRef)}`, {
                json: { branch, target: targetBranch, files: taken.paths.slice(0, 50), snapshot_ref: snapshotLabel(taken.snapshotRef) },
              });
            }
          } catch (undoError) {
            keepMergeMarker = true;
            checkoutProblem = firstGitLine(undoError);
            log(`Could not take back the squash of ${branch} from the ${targetBranch} checkout: ${checkoutProblem}`, {
              json: { branch, target: targetBranch, error: checkoutProblem },
            });
          }
        }
        // Another writer may have moved the branch under this checkout, which
        // is then behind it however little this merge did. Startup would
        // commit that as a change of the operator's, undoing the other
        // writer's commit: the marker stays until it is settled (19a0a31
        // expanded review C9).
        if (mergeMarkerWritten && targetTree && !mergeCreated && !checkoutProblem) {
          try {
            const behind = pathsBehindHead(gitMergeExec, cwd, checkoutTouched ? [targetTree, squashTree] : [targetTree]);
            if (behind.length > 0) checkoutProblem = behindHeadGuidance(behind);
          } catch (inspectError) {
            checkoutProblem = `could not compare the ${targetBranch} checkout with its commit: ${firstGitLine(inspectError)}`;
          }
          if (checkoutProblem) {
            keepMergeMarker = true;
            log(`The ${targetBranch} checkout needs settling after the failed merge of ${branch}: ${checkoutProblem}`, {
              json: { branch, target: targetBranch, error: checkoutProblem },
            });
          }
        }
        // Nothing of this merge's is in the checkout: its marker goes, whatever
        // else is staged there.
        if (!keepMergeMarker && mergeMarkerWritten) {
          try { removeMergeInProgressMarker(gitMergeExec, cwd); mergeMarkerWritten = false; } catch { /* settled below */ }
        }
        returnToPreviousCheckout(cwd, previousCheckout, targetBranch, log);
        const restoreWarning = autoStash
          ? restoreAutoStash(cwd, autoStash, log, `failed merge of ${branch}`)
          : null;
        // The commits that were merged and failed, not what the branches hold
        // by now: a resolution committed meanwhile is another pair
        // (a19aa6899 review D7).
        const failureHeads = { branchHead: acceptedSourceHead, targetHead: preMergeHead };
        const conflictFiles = !deterministicConflict ? []
          : subRepositoryConflict ? subRepositoryConflict.files
          : squashConflicts.length > 0 ? squashConflicts : conflictFilesFromMergeError(error);
        if (deterministicConflict) {
          recordDeterministicMergeFailure(wiId, branch, targetBranch, failureHeads, error, conflictFiles, subRepositoryMergeHeads(repositories));
        }
        const landedRepositories = repositories.filter(entry => entry.landed).map(entry => entry.path);
        const partial = landedRepositories.length ? `; already landed: ${landedRepositories.join(", ")}. Retry to finish landing; completed repository commits remain in place` : "";
        const guidance = deterministicConflict ? `. ${parkGuidance(wiId, branch, targetBranch, conflictFiles)}` : "";
        return {
          ok: false,
          ...(isNativePulseColdError(finalMergeErr) ? { deferred: true, infrastructureFailure: true, reason: finalMergeErr.code } : {}),
          timedOut,
          runtimePathBlocked: finalMergeErr?.code === "GIT_RESERVED_RUNTIME_PATH",
          runtimePaths: finalMergeErr?.runtimePaths || [],
          ...(finalMergeErr?.code === "GIT_IGNORED_PATH_COLLISION"
            ? { ignoredPathCollision: true, ignoredPaths: finalMergeErr.ignoredPaths || [] } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_REVIEW_STALE"
            ? { reviewStale: true, gateJobId: finalMergeErr.gateJobId ?? null } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_SOURCE_MOVED" ? { superseded: true, reason: "source_moved" } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_TARGET_MOVED" ? { reason: "target_moved" } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_TARGET_BUSY" ? { reason: "target_busy" } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_TARGET_STAGED" ? { reason: "target_staged" } : {}),
          ...(finalMergeErr?.code === "POSSE_MERGE_TARGET_EDITED" ? { reason: "target_edited" } : {}),
          integrationGateFailed: finalMergeErr?.code === "POSSE_MERGE_CANDIDATE_TEST_FAILED",
          integrationGate: finalMergeErr?.integrationGate || null,
          deterministicConflict,
          conflictFiles,
          branchHead: failureHeads.branchHead,
          targetHead: failureHeads.targetHead,
          message: `${timedOut ? "Merge timed out" : "Merge failed"}: ${error}${checkoutProblem ? `; ${checkoutProblem}` : ""}${restoreWarning ? `; ${restoreWarning}` : ""}${guidance}${partial}`,
          stashPopWarning: restoreWarning,
        };
        }
      }

      // Defensive fallback for older callers/tests that may still set autoStash:
      // a restore conflict after the merge commit is a failed merge workflow, not
      // a silently recoverable success.
      let stashPopWarning = null;
      if (autoStash) {
        stashPopWarning = restoreAutoStash(cwd, autoStash, log, `merging ${branch}`);
        if (stashPopWarning) {
          return {
            ok: false,
            message: `Merge completed but auto-stash restore failed: ${stashPopWarning}`,
            stashPopWarning,
            mergeHash,
          };
        }
      }

      log(`Merged ${branch} into ${targetBranch} at ${mergeHash}`, { json: { branch, target: targetBranch, merge_hash: mergeHash } });
      // Main's results need main's commit; nested evidence was recorded as
      // each repository landed. With no main commit there is no marker to
      // repair from, and a failure is the merge's.
      let outstanding = null;
      if (mergeCreated) {
        outstanding = settleLandedMerge(mergeHash, gateOutcome, cwd);
      } else {
        recordMergedWork(mergeHash, cwd);
      }
      if (!suppressPostMergeEffects) {
        for (const entry of repositories) {
          // Only a repository this merge moved needs a new index.
          if (!entry.active || !entry.landed || !entry.commit || entry.commit === entry.targetHead) continue;
          try {
            warmSubRepositoryAtlasAfterLanding({ projectDir, repository: entry.path, branch: entry.target, gitOid: entry.commit, git: gitMergeExec });
          } catch (error) {
            log(`Could not queue the Atlas warm for ${entry.path}: ${firstGitLine(error)}`);
          }
        }
      }
      if (!suppressPostMergeEffects && (mergeCreated || (preMergeHead && mergeHash && mergeHash !== preMergeHead))) {
        emitAtlasMainAdvancedAfterMerge({
          wiId,
          branchName: branch,
          targetBranch,
          mergeHash,
          cwd,
          source: "merge",
        });
      }
      return {
        ok: true,
        message: outstanding
          ? `Merged ${branch} into ${targetBranch}; its evidence is not recorded yet (${outstanding}): the next merge or startup records it`
          : `Merged ${branch} into ${targetBranch}`,
        ...(outstanding ? { settlementOutstanding: true } : {}),
        stashPopWarning,
        mergeHash,
        // The source commit this merge took (a close-out refresh's own, when
        // it ran): a later commit on the branch is not merged.
        sourceHead: acceptedSourceHead,
        // Whose work that is, for a cleanup that runs later (`expectedWork`).
        ...(wiId != null && acceptedSourceHead
          ? { mergedWork: { branch, reopenEventId: mergeGeneration.reopen_event_id ?? null, sourceHead: acceptedSourceHead } } : {}),
        targetBranch,
      };
    } catch (err) {
      log(`Merge setup failed: ${firstGitLine(err)}`, { json: { branch, error: firstGitLine(err) } });
      returnToPreviousCheckout(cwd, previousCheckout, targetBranch, log);
      const restoreWarning = autoStash
        ? restoreAutoStash(cwd, autoStash, log, `setup failure for ${branch}`)
        : null;
      return { ok: false, ...(isNativePulseColdError(err) ? { deferred: true, infrastructureFailure: true, reason: err.code } : {}), message: `Merge failed: ${firstGitLine(err)}${restoreWarning ? `; ${restoreWarning}` : ""}`, stashPopWarning: restoreWarning, targetBranch };
    } finally {
      // Every exit that reaches here committed or aborted the squash. Keep the
      // marker only if the squash is somehow still staged, so the next merge or
      // startup repairs it instead of a dirty-tree policy committing it.
      if (mergeMarkerWritten && !keepMergeMarker) settleMergeInProgressMarker(cwd);
    }
  }

  function settleMergeInProgressMarker(cwd) {
    try {
      const marker = readMergeInProgressMarker(gitMergeExec, cwd);
      if (!marker) return;
      const head = gitMergeExec(["rev-parse", "HEAD"], cwd);
      const staged = gitLinesOrNull(["diff", "--cached", "--name-only"], cwd);
      if (head === marker.pre_merge_head && (staged == null || staged.length > 0)) return;
      removeMergeInProgressMarker(gitMergeExec, cwd);
    } catch { /* the next merge pre-flight repairs or clears it */ }
  }

  /**
   * Repair a target checkout a merge interrupted mid-gate left behind. Callers
   * outside a merge take the worktree lock, so a live merge's own temporary
   * checkouts are never removed underneath it.
   */
  function recoverInterruptedSquash(cwd = projectDir, { log = null, worktreeLockAlreadyHeld = true } = {}) {
    const record = log || ((message, extra = {}) => logEvent({
      event_type: EVENT_TYPES.GIT_MERGE,
      actor_type: EVENT_ACTORS.SYSTEM,
      message,
      event_json: extra.json ? JSON.stringify(extra.json) : undefined,
    }));
    const run = () => recoverInterruptedSquashIn({
      cwd,
      exec: gitMergeExec,
      preserveSnapshot: (dir, marker) => snapshotTargetCheckout(dir, {
        reason: "interrupted-merge-gate",
        branchName: marker?.target || null,
        wiId: marker?.wi_id ?? null,
        onMsg: (msg) => record(msg),
      }),
      onLandedCommit: (marker, landedCommit) => settleLandedInterruptedMerge({ marker, landedCommit, cwd, git: gitMergeExec }),
      log: record,
    });
    return worktreeLockAlreadyHeld ? run() : withWorktreeLock(cwd, projectDir, run);
  }

  function recoverInterruptedSquashAsync(cwd = projectDir, { worktreeLockAlreadyHeld = false, timeoutMs = MERGE_GATE_TASK_RESERVE_MS } = {}) {
    return runGitWorkflowTaskOffMainThread("recoverInterruptedSquash", { cwd, worktreeLockAlreadyHeld }, { timeoutMs });
  }

  async function gitMergeToTargetAsync(branch, cwd, {
    wiId = null,
    onPhase = null,
    retryDeterministicConflict = false,
    signal = null,
    timeoutMs = GIT_WORKFLOW_TASK_TIMEOUT_MS,
    purpose = "final",
    purposeKey = null,
    mergeLockAlreadyHeld = false,
    testWaiver = null,
    expectedWork = null,
  } = {}) {
    const runLocal = async ({ suppressPostMergeEffects = false, worktreeLockAlreadyHeld = false, operationId = null } = {}) => {
      const limitMs = Number(timeoutMs == null ? GIT_WORKFLOW_TASK_TIMEOUT_MS : timeoutMs);
      const taskTimeoutMs = timeoutMs;
      try {
        return await runGitWorkflowTaskOffMainThread(
          "gitMergeToTarget",
          {
            branch,
            cwd,
            wiId,
            retryDeterministicConflict,
            suppressPostMergeEffects,
            worktreeLockAlreadyHeld,
            sharedTrunkOperationId: operationId,
            testWaiver,
            // Checked above, on this thread; the merge stamps the generation
            // and squashes only the asked-for commit.
            ...(expectedWork ? { generationReopenEventId: expectedWork.reopenEventId ?? null } : {}),
            ...(expectedWork?.sourceHead !== undefined ? { expectedSourceHead: expectedWork.sourceHead } : {}),
            taskDeadlineMs: Number.isFinite(limitMs) && limitMs > 0 ? Date.now() + limitMs : null,
          },
          { onPhase, signal, timeoutMs: taskTimeoutMs },
        );
      } catch (error) {
        if (isNativePulseColdError(error) || error?.code === "POSSE_NATIVE_HEARTBEAT_UNAVAILABLE") {
          return { ok: false, deferred: true, infrastructureFailure: true, reason: error.code,
            message: `Merge waiting for native authorization: ${firstGitLine(error)}` };
        }
        // The terminated worker ran no finally blocks: unstage its squash and
        // remove its temporary checkouts before reporting the timeout.
        if (["THREAD_TIMEOUT", "THREAD_ABORTED"].includes(error?.code) || isAbortError(error)) {
          try {
            await recoverInterruptedSquashAsync(cwd, { worktreeLockAlreadyHeld });
          } catch (recoveryError) {
            logEvent({
              work_item_id: wiId,
              event_type: EVENT_TYPES.GIT_MERGE,
              actor_type: EVENT_ACTORS.SYSTEM,
              message: `Merge recovery after ${error.code} failed; the next merge or startup repairs the target worktree: ${firstGitLine(recoveryError)}`,
              event_json: JSON.stringify({ branch, interrupted_merge_recovery: "deferred", error: firstGitLine(recoveryError) }),
            });
          }
        }
        throw error;
      }
    };
    const superseded = expectedWorkSuperseded(branch, wiId, expectedWork, currentTargetBranch(), (message, extra = {}) => logEvent({
      work_item_id: wiId, event_type: EVENT_TYPES.GIT_MERGE, actor_type: EVENT_ACTORS.SYSTEM, message,
      event_json: extra.json ? JSON.stringify(extra.json) : undefined }));
    if (superseded) return superseded;
    const result = await mergeToSharedTrunkAsync({
      projectDir,
      branch,
      workItemId: wiId,
      purpose,
      purposeKey,
      mergeLocalCandidate: runLocal,
      validateCandidate: validatePushCandidateAsync,
      mergeLockAlreadyHeld,
    });
    if (result?.ok && result.mergeHash) {
      recordReviewedSourceMerge({ workItemId: wiId, mergeHash: result.mergeHash, cwd, git: gitMergeExec });
    }
    // Every merge route ends here, so the runtime log records the outcome even
    // when the events table is later purged.
    try {
      const outcome = result?.ok ? "merged" : (result?.deferred ? "deferred" : "failed");
      log[result?.ok || result?.deferred ? "info" : "warn"]("git", `Merge ${outcome}: ${branch}`, {
        wiId,
        purpose,
        outcome,
        mergeHash: result?.mergeHash || null,
        sharedTrunk: !!result?.sharedTrunk,
        message: result?.ok ? null : String(result?.message || "").slice(0, 300),
      });
    } catch { /* logging is observational */ }
    return result;
  }

  async function mergeIterativePassToTarget(wi, {
    passNumber = null,
    reason = "iterative pass",
    display = null,
    onPhase = null,
  } = {}) {
    const branchName = String(wi?.branch_name || "").trim();
    if (!branchName) return { ok: true, skipped: true, reason: "no_branch" };

    const targetBranch = currentTargetBranch();
    let sourceBranchTip = null;
    try {
      sourceBranchTip = gitExec(["rev-parse", branchName], projectDir, { timeoutMs: 5000 }).trim();
    } catch {
      sourceBranchTip = null;
    }

    const say = (message) => {
      if (display) display.addEvent(message);
      else console.log(message);
    };

    if (typeof display?.setRunPhase === "function") {
      display.setRunPhase(`Merging iterative pass for WI#${wi.id}`);
    }
    const passLabel = passNumber ?? "?";
    say(`  ${C.cyan}[iterate]${C.reset} WI#${wi.id}: merging pass ${passLabel} into ${targetBranch} before next loop`);

    const result = await gitMergeToTargetAsync(branchName, projectDir, {
      wiId: wi.id,
      purpose: "iterative",
      purposeKey: sourceBranchTip || `${wi.id}:${passNumber ?? "unknown"}`,
      onPhase: onPhase || ((event = {}) => {
        if (event.phase === "atlas-indexing") {
          if (typeof display?.setRunPhase === "function") display.setRunPhase(`ATLAS indexing iterative pass for WI#${wi.id}`);
          if (!display) say(`  ${C.cyan}[iterate]${C.reset} WI#${wi.id}: ATLAS post-merge indexing`);
        } else if (event.phase === "retry") {
          if (typeof display?.setRunPhase === "function") display.setRunPhase(`Retrying iterative merge for WI#${wi.id}`);
          say(`  ${C.yellow}[iterate]${C.reset} WI#${wi.id}: retrying pass merge`);
        } else if (event.phase === "merge" && typeof display?.setRunPhase === "function") {
          display.setRunPhase(`Merging iterative pass for WI#${wi.id}`);
        }
      }),
    });

    if (!result.ok) return { ...result, targetBranch, sourceBranch: branchName, sourceBranchTip };

    const mergeHash = result.mergeHash || null;
    // The shared-trunk coordinator owns the sole post-publication event and
    // ATLAS main-advance fanout, including crash recovery. Preserve the legacy
    // local-only effects when the feature is disabled.
    if (!result.sharedTrunk) {
      logEvent({
        work_item_id: wi.id,
        event_type: EVENT_TYPES.WORK_ITEM_ITERATION_PASS_MERGED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: `Merged iterative pass ${passLabel} from ${branchName} into ${targetBranch}${mergeHash ? ` at ${mergeHash}` : ""}`,
        event_json: JSON.stringify({
          branch: branchName,
          target_branch: targetBranch,
          merge_hash: mergeHash,
          source_branch_tip: sourceBranchTip,
          pass: passNumber,
          reason,
        }),
      });
      await refreshAtlasMainAfterMerge({
        wiId: wi.id,
        branchName,
        targetBranch,
        mergeHash,
        onPhase,
        source: "iterative_merge",
      });
    }

    say(`  ${C.green}[iterate]${C.reset} WI#${wi.id}: pass ${passLabel} merged into ${targetBranch}${mergeHash ? ` (${mergeHash.slice(0, 8)})` : ""}`);
    if (typeof display?.setRunPhase === "function") {
      display.setRunPhase(`Merged iterative pass for WI#${wi.id}`);
    }
    return {
      ...result,
      targetBranch,
      sourceBranch: branchName,
      sourceBranchTip,
    };
  }


  return {
    canonicalSquashMergeEvidence,
    gitDiffStat,
    gitDiffStatAsync,
    gitMergeToTarget,
    gitMergeToTargetAsync,
    mergeIterativePassToTarget,
    reconcileCanonicalSquashMergeWorkItems,
    queueAtlasMainRefreshAfterMerge,
    recoverInterruptedSquash,
    recoverInterruptedSquashAsync,
    refreshAtlasMainAfterMerge,
  };
}
