import { TEST_NATIVE_ROUTE } from "../../../catalog/binary.js";
import { nativeWorkerSettings } from "../../../shared/native/functions/worker-settings.js";
// lib/domains/git/functions/workflow-context.js
// Shared context for git workflow helper factories.

import { WorkerPulseLease } from "../../../shared/native/classes/WorkerPulseLease.js";
import { ThreadManager } from "../../../shared/concurrency/classes/ThreadManager.js";
import { GIT_MUTATE_ROUTE, GIT_READ_ROUTE } from "../../../catalog/binary.js";
import { heartbeatAuthManager } from "../../../shared/native/classes/HeartbeatAuthManager.js";
import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";
import { gitExec as nativeGitExec, gitExecAsync as nativeGitExecAsync } from "./utils.js";
import { REVIEWED_REFRESH_TASK } from "../../../catalog/reviewed-handoffs.js";

const GIT_WORKFLOW_WORKER_URL = new URL("./git-workflow-worker.js", import.meta.url);
const GIT_WORKFLOW_THREAD_MANAGER = new ThreadManager();
export const GIT_WORKFLOW_TASK_TIMEOUT_MS = 15 * 60 * 1000;
const MUTATING_GIT_WORKFLOW_TASKS = new Set([
  REVIEWED_REFRESH_TASK,
  // The publication gate reads, but through git.exec (a mutate-route method)
  // and the repository's pre-push hook. With only a read pulse its worker
  // failed every conflict-marker check, deferring every shared-trunk
  // publication ("native pulse token cache cold").
  "validatePushCandidate",
  "gitMergeToTarget",
  "recoverInterruptedSquash",
  "cleanupWiBranch",
  "snapshotAndRemoveWorktreeOnly",
  "ensureCleanTargetBranch",
  "guardStartupDirtyTree",
  "executePush",
  "commitInScopeChanges",
  "discardWorktreeFiles",
  "stashTargetBranchChanges",
]);

/** Native routes a git workflow task's worker is prepared with. */
export function gitWorkflowTaskRoutes(task) {
  return MUTATING_GIT_WORKFLOW_TASKS.has(task)
    ? [GIT_READ_ROUTE, GIT_MUTATE_ROUTE]
    : [GIT_READ_ROUTE];
}

export function createGitWorkflowContext({
  projectDir,
  targetBranch,
  getTargetBranch = null,
  autoMerge = false,
  nonInteractive = false,
  askFn = async () => "",
  gitExecFn = nativeGitExec,
  gitExecAsyncFn = nativeGitExecAsync,
  withWorktreeLockFn = null,
  worktreePathFn = null,
  findLegacyWorktreeFn = null,
  worktreeRootFn = null,
  deleteBranchPreservingTipFn = null,
  preserveDirtyWorktreeSnapshotFn = null,
  allowSnapshottedWorktreeRemoval = false,
  nativeParity = {},
  isIterativeWorkItemActive = () => false,
  shouldAutoApproveIterativeWorkItem = () => false,
} = {}) {
  if (!projectDir) throw new Error("createGitWorkflowHelpers requires projectDir");
  if (!targetBranch && typeof getTargetBranch !== "function") {
    throw new Error("createGitWorkflowHelpers requires targetBranch");
  }

  function currentTargetBranch() {
    const resolved = typeof getTargetBranch === "function" ? getTargetBranch() : targetBranch;
    if (resolved && typeof resolved.then === "function") {
      throw new Error("createGitWorkflowHelpers getTargetBranch must be synchronous");
    }
    const branch = String(resolved || "").trim();
    if (!branch) throw new Error("Target branch could not be resolved");
    return branch;
  }

  async function runGitWorkflowTaskOffMainThread(task, args = {}, {
    onPhase = null,
    signal = null,
    timeoutMs = GIT_WORKFLOW_TASK_TIMEOUT_MS,
  } = {}) {
    const parsedTimeoutMs = Number(timeoutMs);
    const effectiveTimeoutMs = timeoutMs == null
      ? GIT_WORKFLOW_TASK_TIMEOUT_MS
      : Number.isFinite(parsedTimeoutMs)
        ? parsedTimeoutMs
        : GIT_WORKFLOW_TASK_TIMEOUT_MS;
    const routes = gitWorkflowTaskRoutes(task);
    const verify = task === "gitMergeToTarget";
    const nativeRuntime = await nativeBinaries.prepareWorkerRuntime(verify ? ["git", "guard"] : ["git"], {
      routesByBinary: { git: routes, ...(verify ? { guard: [TEST_NATIVE_ROUTE] } : {}) },
    });
    const lease = new WorkerPulseLease(nativeBinaries.binary("git"), routes);
    const testLease = verify ? new WorkerPulseLease(nativeBinaries.binary("guard"), [TEST_NATIVE_ROUTE]) : null;
    lease.start(nativeRuntime.binaries.git?.pulses);
    testLease?.start(nativeRuntime.binaries.guard?.pulses);
    try {
      return await GIT_WORKFLOW_THREAD_MANAGER.run(GIT_WORKFLOW_WORKER_URL, {
        label: `git workflow ${task}`,
        timeoutMs: effectiveTimeoutMs,
        signal,
        workerData: {
          ...nativeWorkerSettings(projectDir),
          task,
          args,
          projectDir,
          targetBranch: currentTargetBranch(),
          autoMerge,
          nonInteractive,
          nativeAuth: heartbeatAuthManager.getCapability(),
          nativeRuntime,
          nativePulsePort: lease.workerPort,
          testPulsePort: testLease?.workerPort,
        },
        workerOptions: { transferList: testLease ? [lease.workerPort, testLease.workerPort] : [lease.workerPort] },
        onProgress: (event = {}) => {
          if (typeof onPhase === "function") {
            try { onPhase(event || {}); } catch { /* display callback only */ }
          }
        },
      });
    } finally {
      testLease?.close();
      lease.close();
    }
  }


  return {
    projectDir,
    targetBranch,
    getTargetBranch,
    autoMerge,
    nonInteractive,
    askFn,
    gitExec: gitExecFn,
    gitExecAsync: gitExecAsyncFn,
    withWorktreeLock: typeof withWorktreeLockFn === "function" ? withWorktreeLockFn : null,
    worktreePath: typeof worktreePathFn === "function" ? worktreePathFn : null,
    findLegacyWorktree: typeof findLegacyWorktreeFn === "function" ? findLegacyWorktreeFn : null,
    worktreeRoot: typeof worktreeRootFn === "function" ? worktreeRootFn : null,
    deleteBranchPreservingTip: typeof deleteBranchPreservingTipFn === "function" ? deleteBranchPreservingTipFn : null,
    preserveDirtyWorktreeSnapshot: typeof preserveDirtyWorktreeSnapshotFn === "function" ? preserveDirtyWorktreeSnapshotFn : null,
    allowSnapshottedWorktreeRemoval: allowSnapshottedWorktreeRemoval === true,
    nativeParity,
    isIterativeWorkItemActive,
    shouldAutoApproveIterativeWorkItem,
    currentTargetBranch,
    runGitWorkflowTaskOffMainThread,
  };
}
