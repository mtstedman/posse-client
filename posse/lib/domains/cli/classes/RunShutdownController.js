import { ThreadManager } from "../../../shared/concurrency/classes/ThreadManager.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { inFlightMerges as processInFlightMerges } from "../../queue/classes/InFlightMerges.js";
import { GIT_WORKFLOW_TASK_TIMEOUT_MS } from "../../git/functions/workflow-context.js";
import { closeRuntimeStateForExit } from "../functions/run-session.js";

function describeMerges(merges) {
  const ids = [...new Set(merges.map((merge) => merge.workItemId).filter((id) => id != null))];
  if (ids.length === 1 && merges.length === 1) return `the merge of WI#${ids[0]}`;
  if (ids.length > 0 && ids.length === merges.length) return `the merges of ${ids.map((id) => `WI#${id}`).join(", ")}`;
  return merges.length === 1 ? "an in-progress merge" : `${merges.length} in-progress merges`;
}

export class RunShutdownController {
  // Upper bound on a forced exit's cleanup awaits. A merge worker inside a
  // long synchronous git call survives terminate(), so without this the
  // second Ctrl+C would hang until SIGKILL.
  static FORCED_EXIT_HARD_MS = 4000;
  // A graceful shutdown that has not finished by then is forced, unless this
  // process is merging (see onShutdownWatchdog).
  static SHUTDOWN_WATCHDOG_MS = 45_000;

  constructor({
    getDisplay = () => null,
    worker,
    scheduler,
    scheduleSchedulerStop,
    stopDisplaySnapshotCaches,
    cleanupAtlasForSession,
    emitCloseoutStatus,
    flushCloseoutStatus,
    C,
    listJobs,
    requeueForShutdown = null,
    refreshWorkItemStatus = null,
    closeRuntimeState = closeRuntimeStateForExit,
    finalizeRuntimeResources = null,
    exitProcess = process.exit,
    processRef = process,
    threadManager = ThreadManager,
    forceExitHardMs = RunShutdownController.FORCED_EXIT_HARD_MS,
    // True while a foreground command the run screen started has the terminal
    // (a session merge waiting for the host's typed approval).
    isTerminalLent = () => false,
    // Ends that foreground command; called once a shutdown is under way.
    stopForegroundCommand = () => false,
    // Merges holding the merge lock in this process (queue withMergeLock).
    inFlightMerges = processInFlightMerges,
    shutdownWatchdogMs = RunShutdownController.SHUTDOWN_WATCHDOG_MS,
    // A merge's own time budget: its git workflow task is terminated by then.
    mergeWaitBudgetMs = GIT_WORKFLOW_TASK_TIMEOUT_MS,
    nowMs = () => Date.now(),
  } = {}) {
    this.inFlightMerges = inFlightMerges;
    this.shutdownWatchdogMs = shutdownWatchdogMs;
    this.mergeWaitBudgetMs = mergeWaitBudgetMs;
    this.nowMs = nowMs;
    this.isTerminalLent = isTerminalLent;
    this.stopForegroundCommand = stopForegroundCommand;
    this.getDisplay = getDisplay;
    this.worker = worker;
    this.threadManager = threadManager;
    this.forceExitHardMs = forceExitHardMs;
    this.scheduler = scheduler;
    this.scheduleSchedulerStop = scheduleSchedulerStop;
    this.stopDisplaySnapshotCaches = stopDisplaySnapshotCaches;
    this.cleanupAtlasForSession = cleanupAtlasForSession;
    this.emitCloseoutStatus = emitCloseoutStatus;
    this.flushCloseoutStatus = flushCloseoutStatus;
    this.C = C;
    this.closeRuntimeState = closeRuntimeState;
    this.finalizeRuntimeResources = finalizeRuntimeResources;
    this.exitProcess = exitProcess;
    this.process = processRef;
    this.sigintCount = 0;
    this.shutdownInProgress = false;
    this.shutdownForceExitTimer = null;
    this.shutdownCleanupPromise = null;
    this.shutdownSweepSummary = this.emptySweepSummary();
    this.shutdownFinishPromise = null;
    this.inFlightMergeWait = null;
    this.installed = false;
    this.forceExitIssued = false;
    this.cleanup = this.cleanup.bind(this);
    this.messageCleanup = (msg) => { if (msg === "shutdown") this.cleanup(); };
  }

  get inProgress() {
    return this.shutdownInProgress;
  }

  install() {
    if (this.installed) return;
    this.installed = true;
    this.process.on("SIGINT", this.cleanup);
    this.process.on("SIGTERM", this.cleanup);
    if (process.platform === "win32") {
      this.process.on("SIGBREAK", this.cleanup);
      this.process.on("message", this.messageCleanup);
    }
  }

  uninstall() {
    if (!this.installed) return;
    this.installed = false;
    this.process.off("SIGINT", this.cleanup);
    this.process.off("SIGTERM", this.cleanup);
    if (process.platform === "win32") {
      this.process.off("SIGBREAK", this.cleanup);
      this.process.off("message", this.messageCleanup);
    }
  }

  observeAtlasCleanup(label) {
    try {
      const result = this.cleanupAtlasForSession?.({ label });
      if (result && typeof result.then === "function") void Promise.resolve(result).catch(() => {});
    } catch { /* forced shutdown continues */ }
  }

  async forceExit(label) {
    if (this.forceExitIssued) {
      // A third signal means the forced exit is still waiting on cleanup
      // (typically a worker wedged in a synchronous git call). Exit now.
      this.process.exitCode = 1;
      try { this.closeRuntimeState?.({ forced: true, reason: label }); } catch { /* best effort */ }
      this.exitProcess?.(1);
      return;
    }
    this.forceExitIssued = true;
    if (this.shutdownForceExitTimer) {
      clearTimeout(this.shutdownForceExitTimer);
      this.shutdownForceExitTimer = null;
    }
    this.uninstall();
    // The exit code must be set before the runtime state is closed so the
    // final shutdown record reflects this forced, non-zero exit.
    this.process.exitCode = 1;
    let exited = false;
    const closeAndExit = () => {
      if (exited) return;
      exited = true;
      try { this.closeRuntimeState?.({ forced: true, reason: label }); } catch { /* best effort */ }
      this.exitProcess?.(1);
    };
    // Hard-exit timer: the cleanup awaits below have no bound of their own
    // (worker.terminate() cannot pre-empt a synchronous spawnSync git call).
    let hardExitTimer = null;
    const hardExitFired = new Promise((resolve) => {
      hardExitTimer = setTimeout(resolve, this.forceExitHardMs);
      hardExitTimer.unref?.();
    });
    // Before anything below can unwind them: an interrupted merge keeps the
    // merge lock row when it unwinds, since its git child may still be running.
    const interruptedMerges = this.abandonInFlightMerges(label);
    const snapshotsStopped = Promise.resolve().then(() => this.stopDisplaySnapshotCaches?.()).catch(() => {});
    try { this.getDisplay()?.stop?.(); } catch { /* best effort */ }
    if (interruptedMerges.length > 0) {
      try {
        console.log(`\n  ${this.C?.yellow || ""}${label}: interrupted ${describeMerges(interruptedMerges)}; git and its commit hooks may still be running. The merge will be reconciled at the next start.${this.C?.reset || ""}`);
      } catch { /* observational */ }
    }
    try { this.scheduler?.requestStop?.(); } catch { /* best effort */ }
    // Workers never reach their graceful requeue once we exit, so hand this
    // owner's in-flight jobs and the scheduler lock back synchronously. An
    // interrupted merge keeps the lock, so a restart waits for it to go stale
    // rather than starting a merge under the orphaned git commit.
    try {
      this.scheduler?.releaseForForcedExit?.(interruptedMerges.length > 0
        ? { reason: label, keepSchedulerLock: true }
        : { reason: label });
    } catch { /* boot recovery remains */ }
    const atlasStopped = Promise.resolve().then(() => this.cleanupAtlasForSession?.({ label })).catch(() => {});
    const threadManager = this.threadManager;
    const drained = Promise.all([snapshotsStopped, atlasStopped, threadManager.drainAll({ timeoutMs: 0 })])
      // Workers created during the first drain are included on the next pass.
      .then(() => threadManager.drainAll({ timeoutMs: 0 }))
      .catch(() => {});
    await Promise.race([drained, hardExitFired]);
    if (hardExitTimer) clearTimeout(hardExitTimer);
    closeAndExit();
  }

  listInFlightMerges() {
    try { return this.inFlightMerges?.list?.() || []; } catch { return []; }
  }

  abandonInFlightMerges(label) {
    let merges = [];
    try { merges = this.inFlightMerges?.abandonForExit?.() || []; } catch { return []; }
    if (merges.length === 0) return merges;
    try {
      log.warn("shutdown", "Forced exit interrupted an in-flight merge; kept the merge lock", {
        reason: label,
        workItemIds: merges.map((merge) => merge.workItemId).filter((id) => id != null),
        ownerIds: merges.map((merge) => merge.ownerId),
        runningMs: merges.map((merge) => Math.max(0, this.nowMs() - merge.startedAtMs)),
      });
    } catch { /* observational */ }
    return merges;
  }

  mergeWaitStatus(merges) {
    return `Waiting for ${describeMerges(merges)} to finish (git commit hooks can run for minutes) — press Ctrl+C again to exit now; the merge will be reconciled at the next start.`;
  }

  emitStatus(message, color) {
    try { this.emitCloseoutStatus?.(message, color); } catch { /* observational */ }
  }

  armShutdownWatchdog(delayMs = this.shutdownWatchdogMs) {
    if (this.shutdownForceExitTimer) clearTimeout(this.shutdownForceExitTimer);
    this.shutdownForceExitTimer = setTimeout(() => {
      this.shutdownForceExitTimer = null;
      void this.onShutdownWatchdog();
    }, delayMs);
    this.shutdownForceExitTimer.unref?.();
  }

  // Forcing the exit under a merge kills this process while git and its
  // commit hooks keep running, with nothing left to record the outcome. While
  // this process holds the merge lock, keep waiting instead, bounded by the
  // merge's own time budget; another Ctrl+C still exits at once.
  onShutdownWatchdog() {
    if (this.forceExitIssued) return undefined;
    const merges = this.listInFlightMerges();
    if (merges.length > 0) {
      const startedAtMs = Math.min(...merges.map((merge) => Number(merge.startedAtMs) || 0));
      const remainingMs = startedAtMs + this.mergeWaitBudgetMs - this.nowMs();
      if (remainingMs > 0) {
        this.emitStatus(`Shutdown watchdog: ${this.mergeWaitStatus(merges)}`, this.C?.yellow);
        try {
          log.warn("shutdown", "Shutdown watchdog is waiting for an in-flight merge", {
            workItemIds: merges.map((merge) => merge.workItemId).filter((id) => id != null),
            remainingMs,
          });
        } catch { /* observational */ }
        const deferral = setTimeout(() => {
          if (this.shutdownForceExitTimer === deferral) this.shutdownForceExitTimer = null;
          void this.forceExit("Shutdown watchdog");
        }, remainingMs);
        deferral.unref?.();
        this.shutdownForceExitTimer = deferral;
        // The rest of the closeout gets a fresh watchdog once the merge settles.
        void Promise.resolve(this.inFlightMerges?.whenIdle?.()).then(() => {
          if (this.forceExitIssued || this.shutdownForceExitTimer !== deferral) return;
          this.armShutdownWatchdog();
        }, () => {});
        return undefined;
      }
    }
    return this.forceExit("Shutdown watchdog");
  }

  // The signal handler and the closeout both wait here; one shared wait
  // announces the merge once. A merge chained behind one that ended (an
  // answer queued on the merge lock) registers in the same turn the first
  // ends: idle counts only once a turn has passed with nothing in flight
  // (scheduler/functions/shutdown-coordination.js
  // awaitInFlightMergesBeforeRelease).
  awaitInFlightMerges() {
    if (this.inFlightMergeWait) return this.inFlightMergeWait;
    const merges = this.listInFlightMerges();
    if (merges.length === 0) return Promise.resolve(0);
    const wait = (async () => {
      this.emitStatus(`Graceful shutdown - run wrap-up: ${this.mergeWaitStatus(merges)}`, this.C?.cyan);
      try { await this.flushCloseoutStatus?.(); } catch { /* observational */ }
      let waited = merges.length;
      while (this.listInFlightMerges().length > 0) {
        try { await this.inFlightMerges.whenIdle(); } catch { break; /* the watchdog bounds this wait */ }
        await new Promise((resolve) => setImmediate(resolve));
        waited = Math.max(waited, this.listInFlightMerges().length);
      }
      this.emitStatus("Graceful shutdown - run wrap-up: merge finished.", this.C?.green);
      return waited;
    })();
    this.inFlightMergeWait = wait;
    void wait.finally(() => { if (this.inFlightMergeWait === wait) this.inFlightMergeWait = null; }).catch(() => {});
    return wait;
  }

  emptySweepSummary() {
    return {
      swept: 0,
      snapshotted: 0,
      skippedDueBudget: 0,
      skippedActive: 0,
      skippedLockTimeout: 0,
      resetIncomplete: 0,
    };
  }

  normalizeSweepSummary(swept) {
    return {
      ...this.emptySweepSummary(),
      ...(swept || {}),
    };
  }

  sweepSummaryLine(swept) {
    return `Shutdown dirty sweep: ${swept.swept} active worktree(s), ${swept.snapshotted} snapshot(s)${swept.skippedDueBudget ? `, ${swept.skippedDueBudget} skipped (time budget)` : ""}${swept.skippedActive ? `, ${swept.skippedActive} skipped (active sentinel)` : ""}${swept.skippedLockTimeout ? `, ${swept.skippedLockTimeout} skipped (lock busy)` : ""}${swept.resetIncomplete ? `, ${swept.resetIncomplete} incomplete reset(s)` : ""}${swept.sweepFailed ? `, skipped (${swept.error})` : ""}`;
  }

  reportSweep(swept) {
    const display = this.getDisplay();
    if (display) {
      if (swept.swept > 0) {
        display.addEvent(`${this.C.dim}${this.sweepSummaryLine(swept)}${this.C.reset}`);
      } else if (swept.skippedLockTimeout > 0) {
        display.addEvent(`${this.C.dim}Shutdown dirty sweep skipped ${swept.skippedLockTimeout} worktree(s): lock busy${this.C.reset}`);
      } else if (swept.sweepFailed) {
        display.addEvent(`${this.C.dim}Shutdown dirty sweep skipped: ${swept.error}${this.C.reset}`);
      }
      display.requestRender({ force: true });
    } else if (swept.swept > 0 || swept.skippedLockTimeout > 0 || swept.sweepFailed) {
      console.log(`  ${this.C.dim}${this.sweepSummaryLine(swept)}${this.C.reset}`);
    }
  }

  startDirtySweep() {
    if (this.shutdownCleanupPromise) return this.shutdownCleanupPromise;
    // The sweep snapshots and resets worktrees: never under a live merge,
    // whichever path asked for it. It waits for the merges, then sweeps.
    this.shutdownCleanupPromise = Promise.resolve()
      .then(() => (this.listInFlightMerges().length > 0 ? this.awaitInFlightMerges() : 0))
      .catch(() => {})
      .then(async () => {
        if (typeof this.worker.sweepActiveDirtyWorktreesAsync !== "function") {
          return {
            ...this.emptySweepSummary(),
            sweepFailed: true,
            error: "async dirty sweep unavailable",
          };
        }
        return this.worker.sweepActiveDirtyWorktreesAsync("shutdown-signal", {
          maxTotalMs: 2000,
          worktreeLockWaitMs: 250,
        });
      })
      .then((swept) => {
        this.shutdownSweepSummary = this.normalizeSweepSummary(swept);
        this.reportSweep(this.shutdownSweepSummary);
        return this.shutdownSweepSummary;
      })
      .catch((err) => {
        this.shutdownSweepSummary = {
          ...this.emptySweepSummary(),
          sweepFailed: true,
          error: err?.message || String(err),
        };
        this.reportSweep(this.shutdownSweepSummary);
        return this.shutdownSweepSummary;
      });
    return this.shutdownCleanupPromise;
  }

  cleanup(signal = null) {
    // Ctrl+C on a lent terminal reaches the whole foreground process group. It
    // is meant for the command that has the terminal, which cancels itself;
    // the run screen cannot send one while lent (it reads no keys), and a
    // remote stop arrives without a signal name.
    if (signal === "SIGINT") {
      let lent = false;
      try { lent = this.isTerminalLent() === true; } catch { /* treat as not lent */ }
      if (lent) return undefined;
    }
    this.sigintCount++;
    if (this.sigintCount >= 2) {
      return this.forceExit("Forced shutdown");
    }

    if (this.shutdownInProgress) return;
    this.shutdownInProgress = true;
    this.worker.shuttingDown = true;
    this.armShutdownWatchdog();

    let display = null;
    try { display = this.getDisplay(); } catch { /* observational */ }
    if (display) {
      try { display.cancelAllQuestions(); } catch { /* observational */ }
      try { display.addEvent(`${this.C.yellow}Graceful shutdown — killing workers, stashing work...${this.C.reset}`); } catch { /* observational */ }
      try { display.addEvent(`${this.C.dim}(Ctrl+C again to force-exit)${this.C.reset}`); } catch { /* observational */ }
      try { display.requestRender({ force: true }); } catch { /* observational */ }
    } else {
      console.log(`\n  ${this.C.yellow}Graceful shutdown — killing workers, stashing work...${this.C.reset}`);
      console.log(`  ${this.C.dim}(Ctrl+C again to force-exit)${this.C.reset}`);
    }

    // A command the run screen lent the terminal to would outlive this
    // process and keep reading the terminal: end it with the run.
    try { this.stopForegroundCommand(); } catch { /* best effort */ }

    let killed = 0;
    try { killed = this.worker.killAllJobs("shutdown"); } catch { /* watchdog remains armed */ }
    const fallbackStop = () => {
      try { this.scheduler?.stop?.(); } catch { /* best effort */ }
    };
    let stopPromise;
    if (typeof this.scheduleSchedulerStop !== "function") {
      fallbackStop();
      stopPromise = Promise.resolve();
    } else {
      try {
        stopPromise = Promise.resolve(this.scheduleSchedulerStop());
      } catch {
        fallbackStop();
        stopPromise = Promise.resolve();
      }
    }
    // A merge this process started (an operator's gate answer, an
    // auto-merge) may still be committing through the repository's hooks:
    // the sweep snapshots and resets worktrees, so it waits for the merge.
    void stopPromise
      .catch(() => { fallbackStop(); })
      .then(() => this.awaitInFlightMerges())
      .catch(() => {})
      .then(() => this.startDirtySweep());
    if (display) {
      display.addEvent(`${this.C.dim}Sent kill to ${killed} worker(s)${this.C.reset}`);
      if (killed > 0) display.addEvent(`${this.C.dim}Workers will requeue after interruption cleanup completes${this.C.reset}`);
      display.requestRender({ force: true });
    }
  }

  async finishAfterScheduler({
    needsGit,
    schedulerStopPromise = null,
    runBoundedCloseoutWorktreeCleanup,
  } = {}) {
    if (!this.shutdownInProgress) return false;
    if (!this.shutdownFinishPromise) {
      this.shutdownFinishPromise = this.finishShutdown({
        needsGit,
        schedulerStopPromise,
        runBoundedCloseoutWorktreeCleanup,
      });
    }
    return await this.shutdownFinishPromise;
  }

  async finishShutdown({ needsGit, schedulerStopPromise, runBoundedCloseoutWorktreeCleanup }) {
    const settle = async (fn) => {
      try { return await fn?.(); } catch { return undefined; }
    };
    const emit = (message, color) => {
      try { this.emitCloseoutStatus?.(message, color); } catch { /* observational */ }
    };
    try {
      emit("Graceful shutdown - run wrap-up: starting closeout.", this.C.yellow);
      if (schedulerStopPromise) await settle(() => schedulerStopPromise);
      // A merge this process started (an operator's gate answer, an
      // auto-merge) finishes before the closeout touches worktrees or exits.
      await settle(() => this.awaitInFlightMerges());
      if (!this.shutdownCleanupPromise) this.startDirtySweep();
      if (this.shutdownCleanupPromise) {
        emit("Graceful shutdown - run wrap-up: finishing active worktree sweep...", this.C.cyan);
        await settle(() => this.flushCloseoutStatus?.());
        await settle(() => this.shutdownCleanupPromise);
      }
      if (needsGit) {
        // A merge that began while the sweep ran is waited for too.
        await settle(() => this.awaitInFlightMerges());
        emit("Graceful shutdown - run wrap-up: cleaning worktrees...", this.C.cyan);
        await settle(() => this.flushCloseoutStatus?.());
        const cleaned = await settle(() => runBoundedCloseoutWorktreeCleanup?.({
          label: "Graceful shutdown - run wrap-up",
          failureText: "worktree cleanup skipped",
        }));
        if (cleaned) emit("Graceful shutdown - run wrap-up: worktrees clean.", this.C.green);
      }
      await settle(() => this.flushCloseoutStatus?.());
    } finally {
      await settle(() => this.cleanupAtlasForSession?.({ label: "Graceful shutdown - run wrap-up" }));
      await settle(() => this.worker.disposeAgents?.("run_shutdown"));
      await settle(() => this.finalizeRuntimeResources?.());
      await settle(() => this.flushCloseoutStatus?.());
      // A second signal may force-exit while one of the awaited finalizers is
      // still settling. In test/injected exits the process remains alive long
      // enough to reach here; never overwrite that terminal failure with a
      // later graceful exit(0).
      if (!this.forceExitIssued) {
        emit("Graceful shutdown - run wrap-up: done.", this.C.green);
        await settle(() => this.flushCloseoutStatus?.());
        if (this.shutdownForceExitTimer) {
          clearTimeout(this.shutdownForceExitTimer);
          this.shutdownForceExitTimer = null;
        }
        this.uninstall();
        let display = null;
        try { display = this.getDisplay?.(); } catch { /* observational */ }
        try { await this.stopDisplaySnapshotCaches?.(); } catch { /* best effort */ }
        try { display?.stop?.(); } catch { /* best effort */ }
        if (display) {
          try { console.log(`\n  ${this.C.green}Graceful shutdown complete.${this.C.reset}\n`); } catch { /* observational */ }
        }
        await ThreadManager.drainAll({ timeoutMs: 5000 });
        this.process.exitCode = 0;
        try { this.closeRuntimeState?.(); } catch { /* best effort */ }
        this.exitProcess?.(0);
      }
    }
    return true;
  }
}
