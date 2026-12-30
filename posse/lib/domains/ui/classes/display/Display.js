// lib/display.js - Split-screen terminal UI with input handling
//
// Layout:
//   Top:     Progress bar (full width, glued)
//   Middle:  Workers + Queue (left) | Event log (right)
//   Bottom:  Input prompt / Questions / Kill menu / Hints (full width)
//
// Uses the alternate screen buffer so the TUI never pollutes scrollback.
// Supports raw stdin keypress input for questions, inject, kill commands.

import { formatToolSystemNotice, toolSystemNoticeKey } from "../../functions/display/tool-system-notice.js";
import readline from "readline";
import { DisplayInputController } from "./input-controller.js";
import { DisplaySessionPaneController } from "./session-pane-controller.js";
import { DisplayTerminalLease } from "./terminal-lease.js";
import { DisplayApprovalRenderer } from "./approval-renderer.js";
import { DisplayFrameRenderer } from "./frame-renderer.js";
import { DisplayOverlayRenderer } from "./overlay-renderer.js";
import { DisplayStatusRenderer } from "./status-renderer.js";
import { DisplayBottomInputRenderer } from "./bottom-input-renderer.js";
import { DisplayLeftPanelRenderer } from "./left-panel-renderer.js";
import { DisplayRightPanelRenderer } from "./right-panel-renderer.js";
import { DisplayMonitorRenderer } from "./monitor-renderer.js";
import { C } from "../../../../shared/format/functions/colors.js";
import {
  STALE_CANCELABLE_JOB_STATUSES,
  TERMINAL_WORK_ITEM_STATUSES,
} from "../../../queue/functions/common.js";
import {
  listWorkItems,
  listJobsForDisplay,
} from "../../../queue/functions/index.js";
import {
  stripAnsi,
  formatConsoleArg,
  _sanitizeDisplayLine,
  _colorizeAssessorVerdictWords,
  _isNoisyStructuredStderr,
  _isLowSignalWorkerCompletionMarker,
  _isLowSignalStructuredMarker,
} from "../../functions/display/helpers/formatters.js";
import { roleBrandColor, roleBrandIcon, roleBrandLabel } from "../../functions/display/helpers/brand.js";
import { DEFAULT_SCHEDULER_CONCURRENCY } from "../../../settings/functions/catalog.js";
import {
  getDisplayEventRateLimitPerSec,
  getDisplayMaxEvents,
} from "../../../settings/functions/tunables.js";
import {
  jobLabel,
  jobReportStatus,
  workItemDisplayStatus,
} from "../../functions/display/helpers/job-status.js";
import {
  PROVIDER_USAGE_REFRESH_MS,
  _refreshProviderUsageSummaryCacheIfChanged,
} from "../../functions/display/helpers/provider-usage.js";

export { jobLabel, jobReportStatus, workItemDisplayStatus };

export function computeRenderMinGap({ force = false, reason = "general", pendingInput = false } = {}) {
  if (force) return 16;
  if (pendingInput) return 24;
  if (reason === "stream") return 33;
  if (reason === "event") return 40;
  if (reason === "queue-snapshot") return 80;
  return 48;
}

const WORKER_BOOT_SLOW_MS = 15_000;
const WORKER_BOOT_STALLED_MS = 45_000;
const PROVIDER_USAGE_REFRESH_TIMEOUT_MS = Math.min(15_000, Math.max(1_000, PROVIDER_USAGE_REFRESH_MS - 1_000));
const PROVIDER_USAGE_REFRESH_ERROR_MIN_MS = 60_000;
const RIGHT_PANEL_MODES = new Set(["log", "pipeline", "tools", "monitor", "session"]);

function rawInputKey(name, sequence, patch = {}) {
  return {
    name,
    sequence,
    ctrl: false,
    meta: false,
    shift: false,
    ...patch,
  };
}

// Key names follow readline's (the keypress path this fallback stands in for).
// CSI "~" keys by their first parameter; CSI and SS3 letter keys by final byte.
const CSI_TILDE_KEYS = Object.freeze({
  1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end",
  11: "f1", 12: "f2", 13: "f3", 14: "f4", 15: "f5", 17: "f6", 18: "f7", 19: "f8", 20: "f9", 21: "f10", 23: "f11", 24: "f12",
});
const ESCAPE_LETTER_KEYS = Object.freeze({
  A: "up", B: "down", C: "right", D: "left", E: "clear", F: "end", H: "home",
  P: "f1", Q: "f2", R: "f3", S: "f4",
});

// xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4).
function escapeModifiers(param) {
  const bits = Number(param) - 1;
  if (!Number.isInteger(bits) || bits <= 0) return {};
  return { shift: Boolean(bits & 1), meta: Boolean(bits & 2), ctrl: Boolean(bits & 4) };
}

function namedEscapeEvent(sequence, name, patch = {}) {
  return name ? { str: sequence, key: rawInputKey(name, sequence, patch) } : null;
}

// One escape sequence at the start of `text` (which begins with ESC):
// { length, event }, event null for a sequence with no key (dropped). A CSI or
// SS3 sequence is always consumed whole, known or not, even when the chunk cut
// it short: read as Esc followed by text, PgDn ("\x1b[6~") skipped a
// free-text question.
function decodeEscapeSequence(text) {
  const escape = { length: 1, event: { str: "\x1b", key: rawInputKey("escape", "\x1b") } };
  const next = text[1];
  if (next === "\x1b" && (text[2] === "[" || text[2] === "O")) {
    // ESC + a sequence: the sequence with Alt held.
    const inner = decodeEscapeSequence(text.slice(1));
    const event = inner.event ? { ...inner.event, key: { ...inner.event.key, meta: true } } : null;
    return { length: inner.length + 1, event };
  }
  if (next === "[") {
    const linuxFunctionKey = text.match(/^\x1b\[\[([A-E])/);
    if (linuxFunctionKey) {
      return { length: 4, event: namedEscapeEvent(linuxFunctionKey[0], `f${"ABCDE".indexOf(linuxFunctionKey[1]) + 1}`) };
    }
    const csi = text.match(/^\x1b\[([0-?]*)[ -/]*([@-~])/);
    if (!csi) return { length: text.length, event: null };
    const [sequence, params, final] = csi;
    const [first, modifier] = params.split(";");
    if (final === "~") return { length: sequence.length, event: namedEscapeEvent(sequence, CSI_TILDE_KEYS[Number(first)], escapeModifiers(modifier)) };
    if (final === "Z") return { length: sequence.length, event: namedEscapeEvent(sequence, "tab", { shift: true }) };
    return { length: sequence.length, event: namedEscapeEvent(sequence, ESCAPE_LETTER_KEYS[final], escapeModifiers(modifier)) };
  }
  if (next === "O") {
    if (text.length < 3) return { length: text.length, event: null };
    const sequence = text.slice(0, 3);
    return { length: 3, event: namedEscapeEvent(sequence, ESCAPE_LETTER_KEYS[text[2]]) };
  }
  // Alt + a key, readline's escaped-character form.
  const sequence = text.slice(0, 2);
  if (next === "\r" || next === "\n") return { length: 2, event: namedEscapeEvent(sequence, "return", { meta: true }) };
  if (next === "\b" || next === "\x7f") return { length: 2, event: namedEscapeEvent(sequence, "backspace", { meta: true }) };
  if (next >= " " && next <= "~") {
    const lower = next.toLowerCase();
    return { length: 2, event: namedEscapeEvent(sequence, next === " " ? "space" : lower, { meta: true, shift: next !== lower }) };
  }
  return escape;
}

function decodeRawInputChunk(raw) {
  const text = String(raw || "");
  const events = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\u0003") {
      events.push({ str: ch, key: rawInputKey("c", ch, { ctrl: true }) });
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      events.push({ str: ch, key: rawInputKey("return", ch) });
      continue;
    }
    if (ch === "\t") {
      events.push({ str: ch, key: rawInputKey("tab", ch) });
      continue;
    }
    if (ch === "\b" || ch === "\x7f") {
      events.push({ str: ch, key: rawInputKey("backspace", ch) });
      continue;
    }
    if (ch === "\x1b") {
      const { length, event } = decodeEscapeSequence(text.slice(i));
      if (event) events.push(event);
      i += length - 1;
      continue;
    }
    if (ch >= " " && ch <= "~") {
      const lower = ch.toLowerCase();
      events.push({
        str: ch,
        key: rawInputKey(ch === " " ? "space" : lower, ch, {
          shift: ch !== lower,
        }),
      });
    }
  }
  return events;
}

function stableRowSignature(row) {
  if (!row || typeof row !== "object") return row == null ? null : String(row);
  const keys = Object.keys(row).sort();
  return keys.map((key) => [key, row[key] ?? null]);
}

function queueSnapshotSignature(snapshot) {
  return JSON.stringify({
    workItems: (Array.isArray(snapshot?.workItems) ? snapshot.workItems : []).map(stableRowSignature),
    jobs: (Array.isArray(snapshot?.jobs) ? snapshot.jobs : []).map(stableRowSignature),
  });
}

// ─── Display ────────────────────────────────────────────────────────────────

export class Display {
  constructor({
    concurrency = DEFAULT_SCHEDULER_CONCURRENCY,
    runStartedAtIso = null,
    rightMode = "log",
    projectDir = null,
    runWorkItemIds = null,
    onRunCohortChange = null,
    extendRunCohortFromSnapshots = true,
    providerUsageRefresh = _refreshProviderUsageSummaryCacheIfChanged,
  } = {}) {
    this.concurrency = concurrency;
    // Root the git-diff views (monitor [d] changes view, approval Changes tab)
    // explicitly instead of leaning on process.cwd(); callers pass the resolved
    // project dir. Falls back to cwd at the read sites when not supplied.
    this.projectDir = projectDir || null;
    this.workers = new Map();   // jobId -> { role, activity, startTime, tier, attempt }
    this.events = [];           // { time, text } — main job/work-item log lane
    // System lane: git / ATLAS reindex chatter, kept out of the scrolling log
    // and pinned as a short tail at the bottom of the event pane so it can't
    // flood the work events. Bounded ring, independent of `maxEvents`.
    this._systemEvents = [];    // { time, text }
    this._maxSystemEvents = 50;
    this._systemLaneRows = 4;
    this.maxEvents = getDisplayMaxEvents();
    this._eventRateLimitPerSec = getDisplayEventRateLimitPerSec();
    this._interval = null;
    this._started = false;
    this._spinIdx = 0;
    this._lastFrame = "";
    this._lastFrameBase = "";
    this._lastFrameInput = "";
    this._blockingOverlayBaseFrame = "";
    this._blockingOverlayBaseKey = "";
    this._queueDataCache = { at: 0, workItems: [], jobs: [] };
    this._queueSnapshotSignature = null;
    this._dirtyStateCache = { at: 0, state: null };
    this._renderScheduled = false;
    this._renderTimer = null;
    this._scheduledRenderAt = 0;
    this._scheduledRenderReason = "general";
    this._lastRenderAt = 0;
    this._stdoutBackedUp = false;
    this._lastRenderErrorAt = 0;
    this._eventRate = { at: 0, count: 0, dropped: 0, flushTimer: null };
    this._lastSigintAt = 0;
    this._mode = "normal";      // "normal" | "approval"
    this._usingAlternateScreen = false;
    this._origConsoleLog = null;
    this._origConsoleError = null;
    this._consoleLogIntercept = null;
    this._consoleErrorIntercept = null;
    this._consoleInterceptState = null;
    this._lastKeypressAt = 0;
    this._lastKeypressSequence = "";
    this._keypressSeqSinceData = "";
    this._rawInputFallbackTimers = new Set();

    // ── Input / question state ──
    this._questionQueue = [];   // { id, jobId, questions, context, choices, escapeAnswer, escapeLabel, answers, currentIdx, resolve, reject }
    this._nextQId = 1;
    this._inputMode = false;    // "question" | "inject" | "kill" | false
    this._activeQ = null;       // the question-set currently being answered
    this._requestedQuestionJobId = null;
    this._inputBuf = "";        // what the user has typed so far
    this._gateReviewDiffView = null; // { questionId, scroll } while [d] shows a verdict prompt's diff
    this._questionClip = null;  // { questionId, idx, pageSize } when the input area clipped the question
    this._questionPage = null;  // { questionId, idx, offset } while [PgUp/PgDn] pages it
    this._aborted = false;

    // ── Callbacks (set by orchestrator) ──
    this.onInject = null;       // (description: string) => void
    this.onSessionCommand = null; // (command: string) => Promise<void> | void
    this.sessionCommandHint = null; // role-specific `u` command list
    this.onKill = null;         // (jobId: number) => void
    this.onKillWI = null;       // (wiId: number) => void
    this.onSkipJob = null;      // (jobId: number) => void
    this.onAsk = null;          // (question: string) => void
    this.onNudge = null;        // (jobId: number, correction: string) => void
    this.onImage = null;        // (prompt: string) => void
    this.onReviewPending = null; // () => void
    this.onDeployPending = null; // () => void
    this.deployAvailable = null; // () => boolean: merged work is waiting to be pushed
    this.onApprovalAction = null; // (wiId: number, action: string) => void
    this.onWrapUpEarlyExit = null; // () => void
    this.getPipelineData = null;  // () => [{ wi, jobs, artifacts }] — for pipeline view
    this.getToolData = null;      // () => { jobs, recent, activeLocks } — for tool view
    this.getDirtyState = null;    // () => { targetDirty, dirtyItems } — for queue review flags

    // ── Right panel mode ──
    this._rightMode = RIGHT_PANEL_MODES.has(rightMode) ? rightMode : "log"; // "log" | "pipeline" | "tools" | "monitor"
    this._pipelineScroll = 0;
    // Session mode exists only while the run is in a live session; it is
    // selected when the session first shows (see _syncSessionRightMode).
    this._sessionModeOffered = false;
    this._rightModeBeforeSession = null;
    this._sessionScroll = 0;
    // The selected roster row, the pane's own open prompt (a lease choice, a
    // confirmation, the host menu), and whether the next frame should scroll
    // the selection into view (session-pane-controller.js).
    this._sessionSelectedId = null;
    this._sessionPrompt = null;
    this._sessionFollowSelection = false;
    // A shared run: Ctrl+C returns to the session console (hint wording).
    this.sharedRun = false;
    this.sharedRunFromConsole = true;
    // While a foreground command has the terminal (terminal-lease.js).
    this._terminalLent = false;
    this._toolScroll = 0;
    this._toolsTab = 0;         // 0=activity, 1=catalog, 2=roles, 3=locks
    this._toolsTabScrolls = [0, 0, 0, 0];
    this._monitorSelectedJobId = null;
    this._monitorFeedbackScroll = 0;   // lines back from the feedback floor (0 = live)
    this._monitorAgentsCache = null;   // built roster, ~750ms TTL (see _collectMonitorAgents)
    this._monitorAgentsCacheAt = 0;
    this._monitorToolRatchetJob = null; // tools-box height ratchet, per selected job
    this._monitorToolRatchetH = 0;
    this._monitorToolsExpanded = false;  // [e]: list every call of the selected agent's tool groups
    this._monitorConversationCache = null; // selected agent's conversation, ~750ms TTL
    this._providerUsageRefreshTimer = null;
    this._lastProviderUsageRefreshErrorAt = 0;
    this._providerUsageRefreshError = null;
    this._providerUsageRefresh = typeof providerUsageRefresh === "function"
      ? providerUsageRefresh
      : _refreshProviderUsageSummaryCacheIfChanged;
    this._runStartedAtIso = runStartedAtIso || new Date().toISOString();
    this._runCohortEnabled = Array.isArray(runWorkItemIds);
    this._runWorkItemIds = new Set(
      (Array.isArray(runWorkItemIds) ? runWorkItemIds : [])
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
    this._onRunCohortChange = typeof onRunCohortChange === "function"
      ? onRunCohortChange
      : null;
    this._extendRunCohortFromSnapshots = extendRunCohortFromSnapshots !== false;
    this._blockedByLock = 0;
    this._blockedByLockDetails = [];
    this._runPhaseMessage = null;
    this._blockingOverlay = null;
    this._wrapUpEarlyExitRequested = false;
    this._inputController = new DisplayInputController();
    this._sessionPaneController = new DisplaySessionPaneController();
    this._terminalLease = new DisplayTerminalLease();
    // DisplayInputController is intentionally used as a Display-state mixin:
    // wrapper methods below invoke controller methods with the Display as `this`.
    this._approvalRenderer = new DisplayApprovalRenderer();
    this._frameRenderer = new DisplayFrameRenderer();
    this._overlayRenderer = new DisplayOverlayRenderer();
    this._statusRenderer = new DisplayStatusRenderer();
    this._bottomInputRenderer = new DisplayBottomInputRenderer();
    this._leftPanelRenderer = new DisplayLeftPanelRenderer();
    this._rightPanelRenderer = new DisplayRightPanelRenderer();
    this._monitorRenderer = new DisplayMonitorRenderer();

    // ── Approval mode state ──
    this._approvalData = null;  // array of report objects
    this._approvalIdx = 0;      // which WI is selected
    this._approvalScroll = 0;   // scroll offset
    this._approvalDone = null;  // resolve fn for the promise
    this._approvalTab = 0;      // 0=Tasks, 1=Tokens, 2=Research, 3=Details
    this._approvalTabScrolls = [0, 0, 0, 0, 0]; // per-tab scroll positions
    this._approvalPicker = null; // {itemId, candidates, selected:Set, cursor} when picking files to discard
    this._approvalMemoryPicker = null; // {itemId, memories, cursor, textEntry} while reviewing surfaced memories
    this._approvalActionBusy = false;
    this._approvalRequeueConfirm = false;
    this._approvalPartialConfirm = false;
    this._approvalExitConfirm = false;
    this._approvalFlash = null;

    this.cols = process.stdout.columns || 120;
    this.rows = process.stdout.rows || 40;

    this._onResize = () => {
      this._refreshViewport();
      // While a foreground command has the terminal the screen is not ours to
      // clear; reclaimTerminal redraws at the new size.
      if (this._started && !this._terminalLent) {
        this._lastFrame = "";
        this._lastFrameInput = "";
        this._resetBlockingOverlayBaseFrame();
        process.stdout.write("\x1b[2J");
        this.requestRender({ force: true });
      }
    };
    this._onProcessExit = () => {
      if (!this._started) return;
      try { this.stop(); } catch { /* best effort */ }
    };
  }

  _refreshViewport() {
    const nextCols = process.stdout.columns || 120;
    const nextRows = process.stdout.rows || 40;
    const changed = nextCols !== this.cols || nextRows !== this.rows;
    this.cols = nextCols;
    this.rows = nextRows;
    if (changed) {
      this._lastFrame = "";
      this._lastFrameInput = "";
      this._resetBlockingOverlayBaseFrame();
    }
    return changed;
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._refreshViewport();
    this._runStartedAtIso ||= new Date().toISOString();
    process.stdout.on("resize", this._onResize);
    process.on("exit", this._onProcessExit);

    // Intercept console.log so stray output goes to event log instead of corrupting TUI.
    this._origConsoleLog = console.log;
    this._origConsoleError = console.error;
    const consoleInterceptState = {
      active: true,
      log: this._origConsoleLog,
      error: this._origConsoleError,
    };
    this._consoleInterceptState = consoleInterceptState;
    this._consoleLogIntercept = (...args) => {
      if (!consoleInterceptState.active) {
        try { return consoleInterceptState.log?.(...args); } catch { return undefined; }
      }
      const text = args.map(formatConsoleArg).join(" ");
      this.addEvent(text.replace(/^\s+/, ""));
    };
    this._consoleErrorIntercept = (...args) => {
      if (!consoleInterceptState.active) {
        try { return consoleInterceptState.error?.(...args); } catch { return undefined; }
      }
      const text = args.map(formatConsoleArg).join(" ");
      this.addEvent(`${C.red}${text.replace(/^\s+/, "")}${C.reset}`);
      try { consoleInterceptState.error?.(...args); } catch { /* preserve TUI even if stderr is closed */ }
    };
    console.log = this._consoleLogIntercept;
    console.error = this._consoleErrorIntercept;

    // Raw-mode stdin for keypress handling
    if (process.stdin.isTTY) {
      readline.emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      this._keypressHandler = (str, key) => {
        this._lastKeypressAt = Date.now();
        this._lastKeypressSequence = String(key?.sequence || str || "");
        this._keypressSeqSinceData += this._lastKeypressSequence;
        this._onKeypress(str, key);
      };
      process.stdin.on("keypress", this._keypressHandler);
      this._stdinDataHandler = (chunk) => {
        const raw = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
        if (raw.includes("\u0003")) {
          this._emitSigint();
          return;
        }
        this._scheduleRawInputFallback(raw);
      };
      process.stdin.on("data", this._stdinDataHandler);
    }

    // Enter alternate screen buffer, hide cursor, clear. Non-TTY stdout (for
    // example `posse run > log.txt`) should not receive terminal escapes.
    this._usingAlternateScreen = !!process.stdout.isTTY;
    if (this._usingAlternateScreen) {
      process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
    }
    this._providerUsageRefreshTimer = setInterval(async () => {
      await this._refreshProviderUsageForDisplay();
    }, PROVIDER_USAGE_REFRESH_MS);
    this._interval = setInterval(() => this.requestRender({ advanceAnimation: true }), 120);
    this.requestRender({ force: true });
    setTimeout(async () => {
      if (!this._started) return;
      await this._refreshProviderUsageForDisplay();
    }, 0);
  }

  async _refreshProviderUsageForDisplay() {
    let timeout = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        reject(new Error(`provider usage refresh timed out after ${PROVIDER_USAGE_REFRESH_TIMEOUT_MS}ms`));
      }, PROVIDER_USAGE_REFRESH_TIMEOUT_MS);
      timeout.unref?.();
    });
    try {
      const changed = await Promise.race([
        this._providerUsageRefresh({ runStartedAtIso: this._runStartedAtIso }),
        timeoutPromise,
      ]);
      const recovered = this._providerUsageRefreshError != null;
      this._providerUsageRefreshError = null;
      if ((changed || recovered) && this._started) this.requestRender({ reason: "event" });
    } catch (err) {
      this._recordProviderUsageRefreshError(err);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  _recordProviderUsageRefreshError(err) {
    const now = Date.now();
    if (now - this._lastProviderUsageRefreshErrorAt < PROVIDER_USAGE_REFRESH_ERROR_MIN_MS
      && this._providerUsageRefreshError != null) return;
    this._lastProviderUsageRefreshErrorAt = now;
    const message = String(err?.message || err || "unknown provider usage refresh error").split("\n")[0].slice(0, 140);
    this._providerUsageRefreshError = message;
    if (this._started) this.requestRender({ reason: "event" });
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    // A lent terminal is already out of the alternate buffer and raw mode.
    this._terminalLent = false;
    if (this._interval) { clearInterval(this._interval); this._interval = null; }
    if (this._providerUsageRefreshTimer) { clearInterval(this._providerUsageRefreshTimer); this._providerUsageRefreshTimer = null; }
    this._renderScheduled = false;
    if (this._renderTimer) {
      clearTimeout(this._renderTimer);
      this._renderTimer = null;
    }
    this._scheduledRenderAt = 0;
    this._scheduledRenderReason = "general";
    if (this._eventRate.flushTimer) {
      clearTimeout(this._eventRate.flushTimer);
      this._eventRate.flushTimer = null;
    }
    for (const timer of this._rawInputFallbackTimers) clearTimeout(timer);
    this._rawInputFallbackTimers.clear();
    this._cancelApprovalMode();
    process.stdout.off("resize", this._onResize);
    process.off("exit", this._onProcessExit);

    // Tear down raw input
    if (process.stdin.isTTY && this._keypressHandler) {
      process.stdin.off("keypress", this._keypressHandler);
      if (this._stdinDataHandler) process.stdin.off("data", this._stdinDataHandler);
      try { process.stdin.setRawMode(false); } catch { /* may already be closed */ }
      process.stdin.pause();
      this._keypressHandler = null;
      this._stdinDataHandler = null;
    }

    // Restore console only if no later wrapper has replaced our interceptor.
    // If a later wrapper captured our function, the interceptor falls through
    // to the original sink after stop() instead of swallowing output.
    const origLog = this._origConsoleLog;
    const origError = this._origConsoleError;
    if (this._consoleInterceptState) this._consoleInterceptState.active = false;
    if (origLog && console.log === this._consoleLogIntercept) console.log = origLog;
    if (origError && console.error === this._consoleErrorIntercept) console.error = origError;
    this._consoleInterceptState = null;
    this._origConsoleLog = null;
    this._origConsoleError = null;

    // Leave alternate screen buffer, show cursor
    if (this._usingAlternateScreen) {
      process.stdout.write("\x1b[?25h\x1b[?1049l");
      this._usingAlternateScreen = false;
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────

  _scheduleRawInputFallback(raw) {
    const sequence = String(raw || "");
    if (!sequence) return;
    const now = Date.now();
    // readline emits this chunk's keypress events before our data handler
    // runs, so the accumulator already holds them here. Consume it per chunk;
    // a chunk is "handled" when the keypress sequences seen since the last
    // chunk reproduce it (a paste is one chunk but many keypress events).
    const seenForChunk = this._keypressSeqSinceData;
    this._keypressSeqSinceData = "";
    const coveredByKeypress = (seen) =>
      seen === sequence
      || this._lastKeypressSequence === sequence
      || (seen.length > 0 && seen.length >= sequence.length);
    if (coveredByKeypress(seenForChunk) && now - this._lastKeypressAt < 50) {
      return;
    }
    const timer = setTimeout(() => {
      this._rawInputFallbackTimers.delete(timer);
      // Late keypress events (e.g. readline's escape-sequence timeout) land in
      // the fresh accumulator, so include it in the recheck.
      const handledByKeypress =
        coveredByKeypress(seenForChunk + this._keypressSeqSinceData)
        && Date.now() - this._lastKeypressAt < 80;
      if (handledByKeypress || !this._started) return;
      for (const event of decodeRawInputChunk(sequence)) {
        this._onKeypress(event.str, event.key);
      }
    }, 20);
    this._rawInputFallbackTimers.add(timer);
    timer.unref?.();
  }

  _emitSigint() {
    const now = Date.now();
    if (now - this._lastSigintAt < 250) return;
    this._lastSigintAt = now;
    this.cancelAllQuestions();
    process.emit("SIGINT");
  }

  addEvent(text, { reason = "event" } = {}) {
    if (this._shouldSuppressEventLogLine(text)) return;
    const now = Date.now();
    if (now - this._eventRate.at > 1000) {
      this._flushDroppedEvents();
      this._eventRate.at = now;
      this._eventRate.count = 0;
    }
    this._eventRate.count++;
    if (this._eventRate.count > this._eventRateLimitPerSec) {
      this._eventRate.dropped++;
      if (!this._eventRate.flushTimer) {
        this._eventRate.flushTimer = setTimeout(() => {
          this._eventRate.flushTimer = null;
          this._flushDroppedEvents();
          this.requestRender({ reason });
        }, 80);
      }
      return;
    }
    this._appendEvent(text);
    this.requestRender({ reason });
  }

  // System-feed rows from the tool observation stream (see
  // RunDisplaySnapshotController). Each is shown once, oldest first, through the
  // normal lane routing; the burst bypasses the per-second event cap so a
  // backlog of advisories is not dropped.
  acceptToolSystemNotices(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    if (!this._seenToolSystemNotices) this._seenToolSystemNotices = new Set();
    const seen = this._seenToolSystemNotices;
    const fresh = rows.filter((row) => !seen.has(toolSystemNoticeKey(row))).reverse();
    if (fresh.length === 0) return;
    for (const row of fresh) {
      seen.add(toolSystemNoticeKey(row));
      this._appendEvent(formatToolSystemNotice(row));
    }
    while (seen.size > 1000) seen.delete(seen.values().next().value);
    this.requestRender({ reason: "event" });
  }

  _shouldSuppressEventLogLine(text) {
    const plainText = stripAnsi(String(text || "")).trim();
    if (!plainText) return false;
    if (/^Job #\d+ started:/i.test(plainText)) return true;
    if (/^\[scheduler\]\s+(?:Dispatch paused|Resuming dispatch|Dispatch resumed):\s+ATLAS indexing\b/i.test(plainText)) return true;
    if (this._isLowSignalPromoteEvent(plainText)) return true;
    const lifecycleStartKey = this._lifecycleStartEventKey(plainText);
    if (lifecycleStartKey) return true;
    if (/^\[(?:developer|dev|researcher|research|planner|assessor|audit|artificer|human|system)\]\s+(?:(?:WI#\d+\s+)?job\s+#\d+:\s*)?(?:succeeded|done|completed|finished)\s*(?:\([\d.]+s\))?$/i.test(plainText)) return true;
    return false;
  }

  // [promote] lifecycle lines are pure plumbing and are dropped outright unless
  // they carry a failure/warning. [system] lines are NOT dropped here — they are
  // routed to the pinned "system" tail by _eventLane so worktree/GC/commit/ATLAS
  // plumbing stays visible (just out of the main log).
  _isLowSignalPromoteEvent(plainText) {
    const text = String(plainText || "").trim();
    if (!/^\[promote\](?:\s|$)/i.test(text)) return false;
    return !/\b(?:fail(?:ed|ure)?|error|warn(?:ing)?|blocked|conflict|stale|lost|missing|denied|unauthorized|timeout|interrupted|aborted|cancell?ed)\b/i.test(text);
  }

  _lifecycleStartEventKey(plainText) {
    const match = String(plainText || "").match(
      /^\[(?:developer|dev|researcher|research|planner|assessor|audit|artificer|human|system)\]\s+(?:WI#\d+\s+)?job\s+#(\d+):\s*started\b/i,
    );
    if (!match) return null;
    return `job:${Number(match[1])}`;
  }

  _visibleKillJobIds() {
    const jobIds = Array.isArray(this._killJobIds) ? this._killJobIds : [...this.workers.keys()];
    const visible = jobIds.filter((jobId) => this.workers.has(jobId));
    if (Array.isArray(this._killJobIds)) this._killJobIds = visible;
    return visible;
  }

  _visibleNudgeJobIds() {
    const jobIds = Array.isArray(this._nudgeJobIds)
      ? this._nudgeJobIds
      : this._getNudgeWorkers().map(([jobId]) => jobId);
    const visible = jobIds.filter((jobId) => this.workers.has(jobId));
    if (Array.isArray(this._nudgeJobIds)) this._nudgeJobIds = visible;
    return visible;
  }

  setRunPhase(message = null) {
    const next = String(message || "").trim() || null;
    if (this._runPhaseMessage === next) return;
    this._runPhaseMessage = next;
    this.requestRender({ reason: "event" });
  }

  setBlockingOverlay(title = null, subtitle = null, meta = null) {
    const cleanTitle = String(title || "").trim();
    const cleanSubtitle = String(subtitle || "").trim();
    const cleanMeta = meta && typeof meta === "object" ? meta : null;
    const next = cleanTitle ? { title: cleanTitle, subtitle: cleanSubtitle, meta: cleanMeta } : null;
    const keyOf = (overlay) => (overlay
      ? `${overlay.title}\n${overlay.subtitle || ""}\n${JSON.stringify(overlay.meta || null)}`
      : "");
    if (keyOf(this._blockingOverlay) === keyOf(next)) return;
    if (!next || !this._blockingOverlay) this._resetBlockingOverlayBaseFrame();
    if (next) {
      // Phase changes ("Merging" -> "Committing") keep the original start so
      // the modal's elapsed clock spans the whole operation, not one phase.
      const prior = this._blockingOverlay && this._blockingOverlay.kind !== "wrapup"
        ? Number(this._blockingOverlay.startedAt)
        : NaN;
      next.startedAt = Number.isFinite(prior) ? prior : Date.now();
    }
    this._blockingOverlay = next;
    this.requestRender({ force: true });
  }

  setWrapUpOverlay({
    title = "Wrapping up",
    subtitle = "",
    steps = [],
    layout = "overlay",
    allowEarlyExit = false,
    exitHint = "",
    earlyExitRequested = false,
  } = {}) {
    const normalizedSteps = (Array.isArray(steps) ? steps : [])
      .map((step, idx) => ({
        id: step?.id ?? `step-${idx}`,
        label: String(step?.label || `Step ${idx + 1}`),
        status: step?.status || "pending",
        detail: step?.detail ? String(step.detail) : "",
      }));
    if (!this._blockingOverlay) this._resetBlockingOverlayBaseFrame();
    this._blockingOverlay = {
      kind: "wrapup",
      title: String(title || "Wrapping up"),
      subtitle: String(subtitle || ""),
      steps: normalizedSteps,
      layout: layout === "screen" ? "screen" : "overlay",
      allowEarlyExit: allowEarlyExit === true,
      exitHint: String(exitHint || ""),
      earlyExitRequested: earlyExitRequested === true,
      startedAt: Date.now(),
    };
    this._wrapUpEarlyExitRequested = earlyExitRequested === true;
    this.requestRender({ force: true });
  }

  updateWrapUpOverlayStep(id, patch = {}) {
    if (!this._blockingOverlay || this._blockingOverlay.kind !== "wrapup") return;
    const targetId = String(id);
    const step = this._blockingOverlay.steps.find((item) => String(item.id) === targetId);
    if (!step) return;
    if (patch.status) step.status = patch.status;
    if (Object.hasOwn(patch, "detail")) step.detail = patch.detail ? String(patch.detail) : "";
    if (patch.label) step.label = String(patch.label);
    this.requestRender({ force: true });
  }

  clearWrapUpOverlay() {
    if (!this._blockingOverlay || this._blockingOverlay.kind !== "wrapup") return;
    this._blockingOverlay = null;
    this._resetBlockingOverlayBaseFrame();
    this.requestRender({ force: true });
  }

  requestWrapUpEarlyExit() {
    const overlay = this._blockingOverlay;
    if (!overlay || overlay.kind !== "wrapup" || overlay.allowEarlyExit !== true) return false;
    if (overlay.earlyExitRequested || this._wrapUpEarlyExitRequested) return true;
    overlay.earlyExitRequested = true;
    this._wrapUpEarlyExitRequested = true;
    this.requestRender({ force: true });
    try { this.onWrapUpEarlyExit?.(); } catch { /* display callback only */ }
    return true;
  }

  isWrapUpEarlyExitRequested() {
    return this._wrapUpEarlyExitRequested === true
      || (this._blockingOverlay?.kind === "wrapup"
        && this._blockingOverlay.earlyExitRequested === true);
  }
  _resetBlockingOverlayBaseFrame(...args) {
    return this._overlayRenderer._resetBlockingOverlayBaseFrame.call(this, ...args);
  }
  _baseFrameForBlockingOverlay(...args) {
    return this._overlayRenderer._baseFrameForBlockingOverlay.call(this, ...args);
  }
  _applyBlockingOverlay(...args) {
    return this._overlayRenderer._applyBlockingOverlay.call(this, ...args);
  }
  _wrapUpStepIcon(...args) {
    return this._overlayRenderer._wrapUpStepIcon.call(this, ...args);
  }
  _applyWrapUpOverlay(...args) {
    return this._overlayRenderer._applyWrapUpOverlay.call(this, ...args);
  }
  _applyWrapUpScreen(...args) {
    return this._overlayRenderer._applyWrapUpScreen.call(this, ...args);
  }

  _normalizeAtlasEventText(text) {
    const clean = stripAnsi(String(text ?? "")).trim();
    if (!clean) return text;
    let normalized = clean;
    normalized = normalized.replace(/^\[system\]\s+((?:\[atlas(?:[^\]]*)?\]|ATLAS\b|SCIP\s*:).*)$/i, "$1");
    normalized = normalized.replace(/^\[atlas-warm(?:\s+([^\]]+))?\]\s*(.*)$/i, (_match, stage, body) => {
      const stageText = stage ? ` ${String(stage).trim()}` : "";
      const suffix = body ? ` ${String(body).trim()}` : "";
      return `[atlas] warm${stageText}:${suffix}`;
    });
    return normalized === clean ? text : normalized;
  }

  _appendEvent(text) {
    const time = new Date().toTimeString().slice(0, 8);
    const displayText = this._normalizeAtlasEventText(text);
    const lane = this._eventLane(displayText);
    if (lane === "system") {
      const plain = stripAnsi(String(displayText ?? "")).trim();
      const styled = `${C.dim}${_sanitizeDisplayLine(plain)}${C.reset}`;
      this._systemEvents.push({ time, text: styled });
      if (this._systemEvents.length > this._maxSystemEvents) {
        this._systemEvents.splice(0, this._systemEvents.length - this._maxSystemEvents);
      }
      return;
    }
    const styled = _sanitizeDisplayLine(_colorizeAssessorVerdictWords(displayText));
    this.events.push({ time, text: styled });
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  // Route background plumbing — worktree/GC lifecycle, git status chatter, and
  // ATLAS reindex chatter — to the pinned "system" tail instead of the scrolling
  // job log. Anything carrying a failure/warning keyword is promoted back to the
  // main log so an error can never hide in a 2-line tail.
  _eventLane(text) {
    const clean = stripAnsi(String(text || "")).trim();
    const isSystem = /^\[(?:system|git|atlas(?:[^\]]*)?)\]/i.test(clean)
      || /^atlas\s+(?:indexing|boot check|background reindex)\b/i.test(clean)
      || /^scip\s*:/i.test(clean)
      || /^atlas\b.*\breindex\b/i.test(clean)
      || /^atlas background reindex\b/i.test(clean);
    if (!isSystem) return "log";
    const alertText = this._eventLaneAlertText(clean);
    if (/\b(?:fail(?:ed|ure)?|error|conflict|stale|blocked|lost|missing|denied|unauthorized|timeout|interrupted|abort(?:ed)?|cancell?ed|warn(?:ing)?)\b/i.test(alertText)) {
      return "log";
    }
    return "system";
  }

  _eventLaneAlertText(clean) {
    const text = String(clean || "");
    if (!/(?:^\[atlas(?:[^\]]*)?\]|\batlas\b|\bscip\b)/i.test(text)) return text;
    return text
      .replace(/\b0\s+(?:fail(?:ed|ure)?|errors?|conflicts?|blocked|lost|denied|unauthorized|timeouts?|interrupted|aborted|cancel(?:led|ed)?|warnings?)\b/gi, "")
      .replace(/\bstaging\s+\d+\s+missing\s+SCIP\s+index(?:es)?\b/gi, "")
      .replace(/\b\d+\s+missing\s+SCIP\s+index(?:es)?\b/gi, "");
  }

  _flushDroppedEvents() {
    this._eventRate.dropped = 0;
  }

  _workerActivityLabel(activity, { jobId = null, workItemId = null } = {}) {
    let text = stripAnsi(String(activity || "")).trim();
    if (!text) return "";
    if (workItemId != null && jobId != null) {
      text = text.replace(new RegExp(`^WI#${workItemId}\\s+job\\s+#${jobId}:\\s*`, "i"), "");
    }
    text = text.replace(/^WI#\d+\s+job\s+#\d+:\s*/i, "");
    if (jobId != null) {
      text = text.replace(new RegExp(`^(?:executing|running|starting)\\s+job\\s+#${jobId}:\\s*`, "i"), "");
    }
    text = text.replace(/^(?:executing|running|starting|producing)\s+job\s+#\d+:\s*/i, "");
    text = text.replace(/^(?:researching|planning|assessing|producing|executing|delegating):\s*/i, "");
    text = text.replace(/^(?:Research|Plan|Ask|Fix|Assess|Dev|Developer|Artificer):\s*/i, "");
    return text.trim();
  }

  _emitWorkerStart(jobId, worker) {
    if (!worker || worker.lifecycleStartEmitted) return;
    // The active-worker panel already shows this lifecycle state. Recording a
    // second "started" line in the event feed creates noise without adding a
    // diagnostic outcome.
    worker.lifecycleStartEmitted = true;
  }

  setWorker(jobId, {
    role,
    activity,
    tier = "standard",
    effort = "medium",
    attempt = 1,
    workItemId = null,
    provider = null,
    modelName = null,
    emitStart = true,
  }) {
    const existing = this.workers.get(jobId);
    const worker = {
      ...existing,
      role,
      activity,
      startTime: existing?.startTime || Date.now(),
      tier,
      effort,
      attempt,
      workItemId,
      provider,
      modelName,
      booting: existing?.booting ?? true,
      setupPhase: existing?.setupPhase || null,
      firstProviderActivityAt: existing?.firstProviderActivityAt || null,
      lastProviderActivityAt: existing?.lastProviderActivityAt || null,
      lifecycleStartEmitted: existing?.lifecycleStartEmitted || false,
    };
    this.workers.set(jobId, worker);
    if (emitStart) this._emitWorkerStart(jobId, worker);
  }

  updateWorkerActivity(jobId, activity) {
    const w = this.workers.get(jobId);
    if (w) {
      w.activity = activity;
      w.lastProviderActivityAt = Date.now();
    }
  }

  updateWorkerSetupPhase(jobId, phaseEvent = {}) {
    const w = this.workers.get(jobId);
    if (!w) return;
    if (phaseEvent?.state === "started") {
      w.setupPhase = {
        phase: phaseEvent.phase || null,
        label: phaseEvent.label || "setup",
        startedAt: Date.now(),
      };
    } else if (phaseEvent?.state === "finished" && w.setupPhase?.phase === phaseEvent.phase) {
      w.setupPhase = null;
    }
    this.requestRender({ reason: "event" });
  }

  updateWorkerTier(jobId, tier, attempt, provider = undefined, modelName = undefined) {
    const w = this.workers.get(jobId);
    if (w) {
      w.tier = tier;
      if (attempt != null) w.attempt = attempt;
      if (provider !== undefined) w.provider = provider;
      if (modelName !== undefined) w.modelName = modelName;
    }
  }

  removeWorker(jobId, status = "done") {
    const w = this.workers.get(jobId);
    if (w) {
      this._flushWorkerSuppressed(jobId);
      // Outcomes, failures, verdicts, and remediation remain visible through
      // their structured events. Avoid a generic finish line for every role.
      void this._refreshProviderUsageForDisplay();
    }
    this.workers.delete(jobId);
  }

  _flushWorkerSuppressed(jobId) {
    if (!this._workerSuppress) return;
    this._workerSuppress.delete(jobId);
  }

  _normalizeWorkerStartTitle(text, { jobId = null, workItemId = null } = {}) {
    return this._workerActivityLabel(text, { jobId, workItemId })
      .replace(/\s+(?:\([^)]{1,80}\)\s*)+$/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  _isRedundantStructuredStartEvent(jobId, clean) {
    const w = this.workers.get(jobId);
    if (!w) {
      return false;
    }
    const match = clean.match(/^\[([^\]]+)\]\s+(?:WI#(\d+)\s+)?job\s+#(\d+):\s*(.+)$/i);
    if (!match) return false;
    const [, rawRole, rawWiId, rawJobId, body] = match;
    if (Number(rawJobId) !== Number(jobId)) return false;
    if (w.workItemId != null && rawWiId != null && Number(rawWiId) !== Number(w.workItemId)) return false;

    const role = String(w.role || "").toLowerCase();
    const roleLabels = new Set([
      role,
      roleBrandLabel(role, role),
      ...(role === "dev" ? ["dev", "developer"] : []),
      ...(role === "researcher" ? ["research", "researcher"] : []),
    ].filter(Boolean));
    if (!roleLabels.has(String(rawRole || "").trim().toLowerCase())) return false;

    const bodyText = String(body || "").trim();
    if (!bodyText) return false;
    if (/^(started|succeeded|failed|done|completed|pass|fail|needs\s+review|blocked|selected|assessing|warning|error|retrying|continuing|loaded|first\s+attempt|attempt\s+\d+)/i.test(bodyText)) {
      return false;
    }

    const bodyTitle = this._normalizeWorkerStartTitle(bodyText, {
      jobId,
      workItemId: w.workItemId,
    });
    const activityTitle = this._normalizeWorkerStartTitle(w.activity, {
      jobId,
      workItemId: w.workItemId,
    });
    if (!bodyTitle || !activityTitle) return false;
    if (bodyTitle === activityTitle) return true;
    const minLength = Math.min(bodyTitle.length, activityTitle.length);
    return minLength >= 14 && (bodyTitle.includes(activityTitle) || activityTitle.includes(bodyTitle));
  }

  _isNoisyStructuredWorkerEvent(clean) {
    const text = String(clean || "").trim();
    if (/^\[system\].*\b(?:worktree setup deferred|dirty worktree cleanup deferred)\b.*\bsame-WI\b/i.test(text)) {
      return true;
    }
    if (/^\[system\].*\bretrying after active same-WI work releases\b/i.test(text)) {
      return true;
    }
    return false;
  }

  _markWorkerProviderActivity(jobId) {
    const w = this.workers.get(jobId);
    if (!w) return;
    const now = Date.now();
    w.lastProviderActivityAt = now;
    if (w.booting) {
      w.booting = false;
      w.firstProviderActivityAt = now;
    }
  }

  _describeWorkerBootState(w) {
    const elapsedMs = Math.max(0, Date.now() - (w?.startTime || Date.now()));
    const secs = Math.floor(elapsedMs / 1000);
    if (w?.setupPhase?.label) {
      const phaseElapsedMs = Math.max(0, Date.now() - (w.setupPhase.startedAt || Date.now()));
      const phaseSecs = Math.floor(phaseElapsedMs / 1000);
      return `${C.cyan}${w.setupPhase.label}${C.reset} ${C.dim}${phaseSecs}s${C.reset}`;
    }
    if (elapsedMs >= WORKER_BOOT_STALLED_MS) {
      return `${C.yellow}waiting for first output${C.reset} ${C.dim}${secs}s${C.reset}`;
    }
    if (elapsedMs >= WORKER_BOOT_SLOW_MS) {
      return `${C.cyan}starting provider${C.reset} ${C.dim}${secs}s${C.reset}`;
    }
    return `${C.dim}booting provider${C.reset} ${C.dim}${secs}s${C.reset}`;
  }

  workerLine(jobId, line) {
    const w = this.workers.get(jobId);
    const tag = w ? this._roleTagLong(w.role) : `${C.dim}[?]${C.reset}`;

    // Pass through system/structured messages unfiltered (no tag — they already have a prefix)
    const clean = stripAnsi(this._normalizeAtlasEventText(line)).trim();
    if (clean) this._markWorkerProviderActivity(jobId);
    const isStructured = clean.startsWith("[") && /^\[(git|planner|assessor|audit|researcher|delegation|dev|developer|artificer|human|pre-assess|auto-approve|plan-validate|dry-run|idempotency|skip-assess|stale-lease|stderr|worker|escalation|merge|atlas(?:[^\]]*)?|system|mcp)\]/.test(clean);
    const isStructuredStderr = /^\[stderr\]/.test(clean);
    if (this._isNoisyStructuredWorkerEvent(clean)) {
      return;
    }
    if (_isLowSignalStructuredMarker(clean)) {
      return;
    }
    if (_isLowSignalWorkerCompletionMarker(clean, w?.role)) {
      return;
    }
    if (isStructured && !isStructuredStderr) {
      if (this._isRedundantStructuredStartEvent(jobId, clean)) {
        return;
      }
      const structuredLine = /^\[git\]/.test(clean)
        ? `${C.dim}${clean}${C.reset}`
        : line;
      this.addEvent(structuredLine, { reason: "stream" });
      return;
    }

    // Initialize per-worker suppression tracking
    if (!this._workerSuppress) this._workerSuppress = new Map();
    let ws = this._workerSuppress.get(jobId);
    if (!ws) { ws = { suppressed: 0, lastShown: 0, lastStderrLine: null }; this._workerSuppress.set(jobId, ws); }

    // Skip empty or whitespace-only lines
    if (!clean) { ws.suppressed++; return; }

    // Tool chatter can flood the log and make the right pane jump around
    // without adding much value compared to the final verdict/result lines.
    if (/^\[tool\]/i.test(clean)) {
      ws.suppressed++;
      return;
    }
    if (
      /tool call\(s\)/i.test(clean) ||
      /^\s*--\s*turn\s+\d+\/\d+:/i.test(clean) ||
      /^\s*\[fallback read\b/i.test(clean) ||
      /^\s*\[tool\]\s/i.test(clean) ||
      /^\s*\[done\]\s/i.test(clean) ||
      /^\s*\[cap\]\s/i.test(clean)
    ) {
      ws.suppressed++;
      return;
    }

    if (isStructuredStderr) {
      if (_isNoisyStructuredStderr(clean) || clean === ws.lastStderrLine) {
        ws.suppressed++;
        return;
      }
      ws.lastStderrLine = clean;
    } else {
      ws.lastStderrLine = null;
    }

    // Skip JSON blobs — but NOT inside dev log markers (that's real output)
    const isDevLog = clean.includes("DEV RESULT START") || clean.includes("DEV RESULT END")
      || clean.includes("DEV LOG START") || clean.includes("DEV LOG END")
      || clean.includes("ARTIFICER RESULT START") || clean.includes("ARTIFICER RESULT END")
      || clean.includes("ARTIFICER LOG START") || clean.includes("ARTIFICER LOG END")
      || clean.includes("MISSING_CONTEXT") || clean.includes("BLOCKED")
      || clean.includes("FILE_REQUEST");
    if (!isDevLog) {
      if ((clean.startsWith("{") || clean.startsWith("[")) && clean.length > 40) {
        ws.suppressed++;
        return;
      }
      if (/^\s*"[^"]+"\s*:/.test(clean)) {
        ws.suppressed++;
        return;
      }
      if (/^\s*[}\]],?\s*$/.test(clean)) {
        ws.suppressed++;
        return;
      }
    }

    // Skip raw code/indented dumps (4+ leading spaces and long)
    if (/^\s{4,}/.test(clean) && clean.length > 40) {
      ws.suppressed++;
      return;
    }

    // Skip very long lines (likely raw output dumps)
    if (clean.length > 500) {
      ws.suppressed++;
      return;
    }

    // Skip dev log markers and raw artifact dumps
    if (/^---\s*(DEV RESULT|DEV LOG|ARTIFICER RESULT|ARTIFICER LOG|RESEARCH|PLAN|OUTPUT)/.test(clean)) {
      ws.suppressed++;
      return;
    }

    if (w && w.role === "dev" && /^executing job #\d+:/i.test(clean)) {
      ws.suppressed++;
      return;
    }

    // For dev and researcher roles, suppress raw LLM commentary —
    // the UI already emits structured start/done/summary events.
    if (w && (w.role === "dev" || w.role === "researcher")) {
      ws.suppressed++;
      return;
    }

    ws.suppressed = 0;

    // Strip leading role name to avoid double-naming (e.g., "[researcher] researcher found..." → "[researcher] found...")
    let displayClean = clean;
    if (w) {
      const roleNames = { researcher: "researcher", planner: "planner", dev: "developer", assessor: "assessor" };
      const rn = roleNames[w.role];
      if (rn && displayClean.toLowerCase().startsWith(rn)) {
        displayClean = displayClean.slice(rn.length).replace(/^[\s:]+/, "");
      }
    }

    // Show the line (let the panel's fit() handle truncation to actual width)
    this.addEvent(`${tag} ${displayClean}`, { reason: "stream" });
  }

  _roleTag(role) {
    const c = roleBrandColor(role);
    return `${c}[${roleBrandIcon(role, role)}]${C.reset}`;
  }

  /** Full role name tag for the right-panel event log */
  _roleTagLong(role) {
    const c = roleBrandColor(role);
    return `${c}[${roleBrandLabel(role, role)}]${C.reset}`;
  }

  // ── Question API ──────────────────────────────────────────────────────

  /**
   * A live operator answers this display's prompts, so a gate answer the
   * worker could not apply is asked again here instead of being parked
   * (human-input-job.js). Bridge and headless stand-ins replay one fixed
   * answer and do not set this.
   */
  get asksLiveOperator() {
    return true;
  }

  askQuestions(jobId, questions, context, workItemId = null, {
    choices = [],
    choiceDetails = [],
    inputChoices = [],
    escapeAnswer = null,
    escapeLabel = null,
    promptIdentity = null,
    ownerLeaseToken = null,
    reviewDiff = null,
  } = {}) {
    return new Promise((resolve, reject) => {
      if (this._aborted) {
        reject(new Error("Display aborted"));
        return;
      }

      const entry = {
        id: this._nextQId++,
        jobId,
        workItemId,
        questions,
        context,
        choices: Array.isArray(choices) ? choices : [],
        choiceDetails,
        // Choices the operator may also send with a typed note; each gets a
        // second numbered option that opens a text line (input-controller.js).
        inputChoices: (Array.isArray(inputChoices) ? inputChoices : [])
          .filter((choice) => Array.isArray(choices) && choices.includes(choice)),
        choiceInput: null,
        promptIdentity: promptIdentity && typeof promptIdentity === "object"
          ? promptIdentity
          : null,
        _ownerLeaseToken: typeof ownerLeaseToken === "string" && ownerLeaseToken
          ? ownerLeaseToken
          : null,
        // The change a verdict gate judges (gate-review-target.js); [d]
        // opens its diff while this prompt is active.
        reviewDiff: reviewDiff && typeof reviewDiff === "object" ? reviewDiff : null,
        escapeAnswer: typeof escapeAnswer === "string" && escapeAnswer.trim() ? escapeAnswer.trim() : null,
        escapeLabel: typeof escapeLabel === "string" && escapeLabel.trim() ? escapeLabel.trim() : null,
        answers: [],
        currentIdx: 0,
        resolve,
        reject,
      };

      this._questionQueue.push(entry);
      this._monitorAgentsCache = null;
      const wiTag = workItemId ? `WI#${workItemId} ` : "";
      this.addEvent(`${C.yellow}\u26a0 ${wiTag}${questions.length} question(s) need your input (job #${jobId})${C.reset}`);

      // Agent View owns an explicit per-agent answer action. Keep newly
      // surfaced questions queued there so `[a] answer` remains reachable;
      // standard/log view preserves the immediate prompt behavior.
      const requested = this._requestedQuestionJobId === Number(jobId);
      if (requested) this._requestedQuestionJobId = null;
      if (!this._inputMode && this._mode !== "approval") {
        if (requested) this._startAnsweringForJob(jobId);
        else if (this._rightMode !== "monitor") this._startAnswering();
      }
      this.requestRender({ force: true });
    });
  }

  /**
   * Resolve one exact in-memory human prompt from an owner-delivery
   * reservation. The private lease token never leaves this Display entry; the
   * relay receives it only inside onMatched so it can atomically mark delivery
   * before the worker's prompt promise is resolved.
   */
  deliverQuestionAnswer(delivery = {}, { onMatched = null } = {}) {
    const jobId = Number(delivery.job_id);
    const questionIndex = Number(delivery.question_index);
    const generation = String(delivery.question_generation || "");
    const gateGeneration = String(delivery.gate_generation || generation);
    const choiceId = String(delivery.choice_id || "");
    if (
      !Number.isSafeInteger(jobId)
      || jobId <= 0
      || !Number.isSafeInteger(questionIndex)
      || questionIndex < 0
      || !generation
      || !choiceId
    ) return { delivered: false, reason: "invalid_delivery_identity" };

    const q = this._questionQueue.find((entry) => {
      const identity = entry?.promptIdentity || {};
      return Number(entry?.jobId) === jobId
        && Number(identity.gate_job_id ?? entry?.jobId) === jobId
        && Number(entry?.currentIdx) === questionIndex
        && String(identity.question_generation || "") === generation
        && String(identity.gate_generation || identity.question_generation || "") === gateGeneration;
    });
    if (!q) return { delivered: false, reason: "prompt_not_ready" };
    if (!q._ownerLeaseToken) return { delivered: false, reason: "prompt_has_no_owner_lease" };
    const choices = Array.isArray(q.choices) ? q.choices : [];
    // A choice-less prompt takes the free-text answer a reservation carries
    // (answerWorkItemQuestionText); a closed-choice prompt only its choices.
    const freeText = choices.length === 0 && typeof delivery.answer_text === "string"
      ? delivery.answer_text.trim()
      : "";
    const answerChoice = choiceId;
    if (choices.length > 0 ? !choices.includes(answerChoice) : !freeText) {
      return { delivered: false, reason: "choice_not_allowed" };
    }

    let matched = { ok: true };
    try {
      if (typeof onMatched === "function") {
        matched = onMatched({
          ownerLeaseToken: q._ownerLeaseToken,
          promptIdentity: q.promptIdentity,
        });
      }
    } catch (err) {
      return { delivered: false, reason: err?.message || "delivery_mark_failed" };
    }
    if (matched === false || matched?.ok === false) {
      return { delivered: false, reason: matched?.reason || "delivery_mark_failed" };
    }

    const metadata = {
      idempotency_key: String(delivery.action_id || ""),
      reservation_id: Number(delivery.reservation_id),
      source: "reserved_owner_delivery",
      // The selection validated above travels as itself; the worker's action
      // resolver reads it instead of re-parsing the answer text.
      selected_action: freeText ? "respond" : answerChoice,
    };
    // Free text answers every remaining question, as it does for a parked
    // gate (answerHumanInput gives each question the same answer).
    do {
      // A note sent with the choice takes ask's "<choice>: note" form.
      const note = !freeText && typeof delivery.feedback === "string" ? delivery.feedback.trim() : "";
      q.answers.push({ question: q.questions[q.currentIdx], answer: freeText || (note ? `${answerChoice}: ${note}` : answerChoice), metadata });
      q.currentIdx += 1;
    } while (freeText && q.currentIdx < q.questions.length);
    if (q.currentIdx < q.questions.length) {
      q.choiceInput = null;
      q.choiceIndex = null;
      q.draft = "";
      if (q === this._activeQ) this._inputBuf = "";
      this.requestRender({ force: true });
      return { delivered: true, complete: false };
    }

    const answers = q.answers;
    q.resolve(answers);
    this._removeQuestionSet(q);
    if (q === this._activeQ) {
      this._activeQ = null;
      this._inputBuf = "";
      this._startAnswering();
    }
    const wiTag = q.workItemId ? `WI#${q.workItemId} ` : "";
    this.addEvent(`${C.green}\u2713 ${wiTag}Accepted reserved answer for job #${q.jobId}${C.reset}`);
    this.requestRender({ force: true });
    return { delivered: true, complete: true };
  }

  /**
   * Withdraw queued prompts for one job whose gate was parked (display
   * timeout or abort). Without this the stale entry stays answerable and a
   * late answer resolves into the asker's already-settled race \u2014 silently
   * dropped while the gate sits parked.
   */
  cancelQuestionsForJob(jobId) {
    const targetJobId = Number(jobId);
    if (!Number.isFinite(targetJobId)) return 0;
    if (this._requestedQuestionJobId === targetJobId) this._requestedQuestionJobId = null;
    const targets = this._questionQueue.filter((q) => Number(q.jobId) === targetJobId);
    for (const q of targets) {
      this._removeQuestionSet(q);
      try { q.reject(new Error("Prompt withdrawn \u2014 the gate was parked")); } catch { /* race already settled */ }
    }
    if (targets.length > 0) {
      if (targets.includes(this._activeQ)) {
        this._activeQ = null;
        this._inputBuf = "";
        if (this._inputMode === "question") this._inputMode = false;
        this._drainQuestions();
      }
      this.addEvent(`${C.yellow}\u21b6 Prompt for job #${targetJobId} withdrawn (gate parked; it will resurface)${C.reset}`);
    }
    return targets.length;
  }

  hasQuestionsForJob(jobId) {
    const targetJobId = Number(jobId);
    return Number.isFinite(targetJobId)
      && this._questionQueue.some((q) => Number(q.jobId) === targetJobId);
  }

  cancelAllQuestions() {
    this._aborted = true;
    this._inputMode = false;
    this._activeQ = null;
    this._inputBuf = "";
    this._cancelApprovalMode();

    for (const q of this._questionQueue) {
      // Graceful shutdown cancels prompts before it kills workers. Tag the
      // rejection like that kill so a waiting human_input worker settles it
      // as a shutdown interruption (requeued, attempt not failed) and the
      // next run asks again at once instead of after the parked-gate snooze
      // (fiscal-wizard 2026-10-01 17:36, gates #24/#30).
      const shutdown = new Error("Shutdown \u2014 questions canceled");
      shutdown._killReason = "shutdown";
      q.reject(shutdown);
    }
    this._questionQueue = [];
  }

  _cancelApprovalMode() {
    const done = this._approvalDone;
    this._resetApprovalState();
    if (!done) return false;
    try { done({ canceled: true }); } catch { /* resolver should not throw */ }
    return true;
  }

  _resetApprovalState({ mode = "normal" } = {}) {
    this._mode = mode;
    this._approvalData = null;
    this._approvalIdx = 0;
    this._approvalScroll = 0;
    this._approvalDone = null;
    this._approvalTab = 0;
    this._approvalTabScrolls = [0, 0, 0, 0, 0];
    this._approvalPicker = null;
    this._approvalMemoryPicker = null;
    this._approvalActionBusy = false;
    this._approvalRequeueConfirm = false;
    this._approvalPartialConfirm = false;
    this._approvalExitConfirm = false;
    this._approvalFlash = null;
    if (mode === "normal" && !this._aborted && !this._inputMode && this._questionQueue.length > 0) {
      this._drainQuestions();
    }
  }

  get hasQuestions() {
    return this._questionQueue.length > 0;
  }

  // ── Approval Mode ─────────────────────────────────────────────────────

  /**
   * Enter approval mode with a full-screen report.
   * reportData: array of { wi, jobs, agentCalls, gitDiff, totalDuration, totalPrompt, totalOutput }
   * Returns a promise that resolves with { canceled } — canceled is true when
   * the session was torn down (shutdown or a newer approval session) rather
   * than reviewed to completion.
   */
  _normalizeApprovalViewState() {
    const data = Array.isArray(this._approvalData) ? this._approvalData : [];
    const tabCount = 5;
    const toNonNegativeInt = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };

    if (!Array.isArray(this._approvalTabScrolls)) {
      this._approvalTabScrolls = [0, 0, 0, 0, 0];
    } else {
      this._approvalTabScrolls = Array.from(
        { length: tabCount },
        (_, i) => toNonNegativeInt(this._approvalTabScrolls[i]),
      );
    }
    const tab = Number(this._approvalTab);
    this._approvalTab = Number.isFinite(tab)
      ? Math.min(Math.max(Math.trunc(tab), 0), tabCount - 1)
      : 0;

    if (data.length === 0) {
      this._approvalIdx = 0;
      this._approvalScroll = 0;
      this._approvalTabScrolls[this._approvalTab] = 0;
      return null;
    }

    const rawIdx = Number(this._approvalIdx);
    const currentIdx = Number.isFinite(rawIdx) ? Math.trunc(rawIdx) : 0;
    const nextIdx = Math.min(Math.max(currentIdx, 0), data.length - 1);
    if (nextIdx !== currentIdx) {
      this._approvalScroll = 0;
      this._approvalTabScrolls = [0, 0, 0, 0, 0];
    } else {
      this._approvalScroll = toNonNegativeInt(this._approvalScroll);
    }
    this._approvalIdx = nextIdx;
    this._approvalTabScrolls[this._approvalTab] = this._approvalScroll;
    return data[this._approvalIdx];
  }

  enterApprovalMode(reportData, initialIdx = 0) {
    return new Promise((resolve) => {
      // Re-entry guard: settle any still-pending approval promise (resolving
      // it { canceled: true }) so overwriting _approvalDone can never strand
      // an earlier session's awaiter.
      this._cancelApprovalMode();
      const data = Array.isArray(reportData) ? reportData : [];
      if (data.length === 0) {
        this._resetApprovalState();
        resolve({ canceled: false });
        this.requestRender({ force: true });
        return;
      }
      this._mode = "approval";
      this._approvalData = data;
      this._approvalIdx = initialIdx >= 0 && initialIdx < data.length ? initialIdx : 0;
      this._approvalScroll = 0;
      this._approvalTab = 0;
      this._approvalTabScrolls = [0, 0, 0, 0, 0];
      this._approvalPicker = null;
      this._approvalMemoryPicker = null;
      this._approvalActionBusy = false;
      this._approvalRequeueConfirm = false;
      this._approvalPartialConfirm = false;
      this._approvalExitConfirm = false;
      this._approvalFlash = null;
      this._approvalDone = resolve;
      this.requestRender({ force: true });
    });
  }

  // ── Input Handling ──────────────────────────────────────────────────────

  /** Auto-start question mode if questions arrived while in another input mode */
  _drainQuestions(...args) {
    return this._inputController._drainQuestions.call(this, ...args);
  }

  _startAnswering(...args) {
    return this._inputController._startAnswering.call(this, ...args);
  }

  _startAnsweringAt(...args) {
    return this._inputController._startAnsweringAt.call(this, ...args);
  }

  _startAnsweringForJob(...args) {
    return this._inputController._startAnsweringForJob.call(this, ...args);
  }

  _startInject(...args) {
    return this._inputController._startInject.call(this, ...args);
  }

  /**
   * Accept a queue snapshot pushed from the scheduler. This is the
   * authoritative source for {workItems, jobs} when populated, so renders
   * never have to re-query the DB. Generation-stamped so older snapshots
   * arriving out of order are ignored.
   */
  acceptQueueSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return false;
    if (this._runCohortEnabled && this._extendRunCohortFromSnapshots) {
      const terminal = new Set(TERMINAL_WORK_ITEM_STATUSES);
      let cohortChanged = false;
      for (const item of Array.isArray(snapshot.workItems) ? snapshot.workItems : []) {
        const id = Number(item?.id);
        if (!Number.isSafeInteger(id) || id <= 0 || terminal.has(item?.status)) continue;
        if (this._runWorkItemIds.has(id)) continue;
        this._runWorkItemIds.add(id);
        cohortChanged = true;
      }
      if (cohortChanged) {
        try { this._onRunCohortChange?.([...this._runWorkItemIds]); } catch { /* telemetry only */ }
      }
    }
    const generation = Number(snapshot.generation ?? 0);
    if (
      this._queueDataCache.generation != null
      && generation > 0
      && generation < this._queueDataCache.generation
    ) {
      // Stale snapshot - keep the newer one we already have.
      return false;
    }

    const signature = queueSnapshotSignature(snapshot);
    const sameGeneration =
      this._queueDataCache.generation != null
      && generation === this._queueDataCache.generation;
    const sameVisibleRows = signature === this._queueSnapshotSignature;
    if (sameGeneration && sameVisibleRows) {
      this._queueDataCache.at = Date.now();
      return false;
    }

    this._queueSnapshotSignature = signature;
    this._queueDataCache = {
      at: Date.now(),
      generation,
      workItems: Array.isArray(snapshot.workItems) ? snapshot.workItems : [],
      jobs: Array.isArray(snapshot.jobs) ? snapshot.jobs : [],
      dirtyState: null,
      source: "snapshot",
    };
    // A new snapshot frequently means new events worth showing — nudge
    // the renderer so the user sees the change without waiting for the
    // next tick.
    this.requestRender?.({ reason: "queue-snapshot" });
    return true;
  }

  _getQueueData({ maxAgeMs = 1000 } = {}) {
    const now = Date.now();
    // Prefer the scheduler-pushed snapshot when it's available — renders
    // become a pure read with zero DB churn. Fall back to a direct query
    // only when no snapshot has arrived yet (e.g. unit tests that
    // construct a Display outside a Scheduler).
    if (this._queueDataCache.source === "snapshot" && this._queueDataCache.workItems != null) {
      this._queueDataCache.dirtyState = this._getQueueDirtyState(now);
      return this._queueDataCache;
    }
    if (now - this._queueDataCache.at <= maxAgeMs && this._queueDataCache.workItems != null) {
      return this._queueDataCache;
    }
    const workItems = listWorkItems();
    const jobs = listJobsForDisplay();
    const dirtyState = this._getQueueDirtyState(now);
    this._queueDataCache = { at: now, workItems, jobs, dirtyState, source: "query" };
    return this._queueDataCache;
  }

  _getQueueDirtyState(now = Date.now()) {
    if (typeof this.getDirtyState !== "function") return null;
    if (now - this._dirtyStateCache.at <= 5000) return this._dirtyStateCache.state;
    try {
      const state = this.getDirtyState();
      if (state && typeof state.then === "function") return this._dirtyStateCache.state;
      this._dirtyStateCache = { at: now, state: state || null };
    } catch {
      this._dirtyStateCache = { at: now, state: null };
    }
    return this._dirtyStateCache.state;
  }

  acceptDirtyStateSnapshot(state = null) {
    this._dirtyStateCache = { at: Date.now(), state: state || null };
    this.requestRender?.({ reason: "queue-snapshot" });
  }

  requestRender({ advanceAnimation = false, force = false, reason = "general" } = {}) {
    if (!this._started && !this._renderOnce) return;
    // A foreground command has the terminal; reclaimTerminal redraws.
    if (this._terminalLent) return;
    if (advanceAnimation) this._pendingAdvanceAnimation = true;
    if (this._stdoutBackedUp) return;

    const now = Date.now();
    const minGap = computeRenderMinGap({
      force,
      reason,
      pendingInput: !!this._inputMode || this._questionQueue.length > 0,
    });
    const delay = Math.max(0, minGap - (now - this._lastRenderAt));
    const targetAt = now + delay;

    if (this._renderScheduled) {
      const shouldPreempt =
        targetAt + 5 < this._scheduledRenderAt
        || (force && this._scheduledRenderReason !== "force");
      if (!shouldPreempt) return;
      if (this._renderTimer) clearTimeout(this._renderTimer);
    } else {
      this._renderScheduled = true;
    }

    this._scheduledRenderAt = targetAt;
    this._scheduledRenderReason = force ? "force" : reason;
    this._renderTimer = setTimeout(() => {
      this._renderTimer = null;
      this._renderScheduled = false;
      this._scheduledRenderAt = 0;
      this._scheduledRenderReason = "general";
      if (this._stdoutBackedUp) return;
      const shouldAdvance = !!this._pendingAdvanceAnimation;
      this._pendingAdvanceAnimation = false;
      try {
        this.render({ advanceAnimation: shouldAdvance });
      } catch (err) {
        this._recordRenderError(err);
      }
    }, delay);
  }

  _recordRenderError(err) {
    const now = Date.now();
    if (now - this._lastRenderErrorAt < 5000) return;
    this._lastRenderErrorAt = now;
    const message = String(err?.message || err || "unknown render error").slice(0, 160);
    this._appendEvent(`${C.red}render error:${C.reset} ${message}`);
  }

  _getNudgeWorkers(...args) {
    return this._inputController._getNudgeWorkers.call(this, ...args);
  }

  _getMonitorAgents(...args) {
    return this._inputController._getMonitorAgents.call(this, ...args);
  }

  _setMonitorSelectionByIndex(...args) {
    return this._inputController._setMonitorSelectionByIndex.call(this, ...args);
  }

  _cycleMonitorSelection(...args) {
    return this._inputController._cycleMonitorSelection.call(this, ...args);
  }

  _jumpToWaitingMonitorAgent(...args) {
    return this._inputController._jumpToWaitingMonitorAgent.call(this, ...args);
  }

  _startMonitorAnswer(...args) {
    return this._inputController._startMonitorAnswer.call(this, ...args);
  }

  _submitAnswer(...args) {
    return this._inputController._submitAnswer.call(this, ...args);
  }

  _submitChoice(...args) {
    return this._inputController._submitChoice.call(this, ...args);
  }

  _submitChoiceInput(...args) {
    return this._inputController._submitChoiceInput.call(this, ...args);
  }

  _cancelChoiceInput(...args) {
    return this._inputController._cancelChoiceInput.call(this, ...args);
  }

  _skipQuestion(...args) {
    return this._inputController._skipQuestion.call(this, ...args);
  }

  _removeQuestionSet(...args) {
    return this._inputController._removeQuestionSet.call(this, ...args);
  }

  _submitInject(...args) {
    return this._inputController._submitInject.call(this, ...args);
  }

  _startAsk(...args) {
    return this._inputController._startAsk.call(this, ...args);
  }

  _startSessionCommand(...args) {
    return this._inputController._startSessionCommand.call(this, ...args);
  }

  _submitSessionCommand(...args) {
    return this._inputController._submitSessionCommand.call(this, ...args);
  }

  _submitAsk(...args) {
    return this._inputController._submitAsk.call(this, ...args);
  }

  _startImage(...args) {
    return this._inputController._startImage.call(this, ...args);
  }

  _submitImage(...args) {
    return this._inputController._submitImage.call(this, ...args);
  }

  _cancelBufferedInput(...args) {
    return this._inputController._cancelBufferedInput.call(this, ...args);
  }

  _handleBufferedInputKeypress(...args) {
    return this._inputController._handleBufferedInputKeypress.call(this, ...args);
  }

  _submitNudge(...args) {
    return this._inputController._submitNudge.call(this, ...args);
  }

  _onKeypress(...args) {
    return this._inputController._onKeypress.call(this, ...args);
  }

  // ── Session pane ──────────────────────────────────────────────────────

  _sessionPaneSession(...args) {
    return this._sessionPaneController._sessionPaneSession.call(this, ...args);
  }

  _onSessionPaneKeypress(...args) {
    return this._sessionPaneController._onSessionPaneKeypress.call(this, ...args);
  }

  _applySessionPanePlan(...args) {
    return this._sessionPaneController._applySessionPanePlan.call(this, ...args);
  }

  // ── Lending the terminal to a foreground command ──────────────────────

  lendTerminal(...args) {
    return this._terminalLease.lendTerminal.call(this, ...args);
  }

  reclaimTerminal(...args) {
    return this._terminalLease.reclaimTerminal.call(this, ...args);
  }

  // ── Approval Mode Keypress ────────────────────────────────────────────

  _onApprovalKeypress(...args) {
    return this._inputController._onApprovalKeypress.call(this, ...args);
  }

  _onApprovalPickerKeypress(...args) {
    return this._inputController._onApprovalPickerKeypress.call(this, ...args);
  }

  _startDiscardPicker(...args) {
    return this._inputController._startDiscardPicker.call(this, ...args);
  }

  _startMemoryPicker(...args) {
    return this._inputController._startMemoryPicker.call(this, ...args);
  }

  _onApprovalMemoryPickerKeypress(...args) {
    return this._inputController._onApprovalMemoryPickerKeypress.call(this, ...args);
  }

  _advanceApproval(...args) {
    return this._inputController._advanceApproval.call(this, ...args);
  }
  render(...args) {
    return this._frameRenderer.render.call(this, ...args);
  }
  _buildContextStatusBar(...args) {
    return this._statusRenderer._buildContextStatusBar.call(this, ...args);
  }
  _buildProgressBar(...args) {
    return this._statusRenderer._buildProgressBar.call(this, ...args);
  }
  _buildBottomInput(...args) {
    return this._bottomInputRenderer._buildBottomInput.call(this, ...args);
  }
  _buildHints(...args) {
    return this._bottomInputRenderer._buildHints.call(this, ...args);
  }
  _buildRunClockLine(...args) {
    return this._statusRenderer._buildRunClockLine.call(this, ...args);
  }
  _blockedLockSummaryLabels(...args) {
    return this._leftPanelRenderer._blockedLockSummaryLabels.call(this, ...args);
  }
  _buildLeft(...args) {
    return this._leftPanelRenderer._buildLeft.call(this, ...args);
  }
  _buildAtlasReadinessLines(...args) {
    return this._leftPanelRenderer._buildAtlasReadinessLines.call(this, ...args);
  }
  _buildQueue(...args) {
    return this._leftPanelRenderer._buildQueue.call(this, ...args);
  }

  /** Get active (non-terminal, non-canceled) work items for the Kill WI menu */
  _getActiveWorkItems() {
    try {
      const TERMINAL = new Set(TERMINAL_WORK_ITEM_STATUSES);
      // Read from the pushed snapshot to avoid an extra DB query each
      // time the kill menu reopens. _getQueueData() falls back to a
      // direct query only when no snapshot has arrived.
      const { workItems } = this._getQueueData();
      return (workItems || []).filter(wi => !TERMINAL.has(wi.status));
    } catch { return []; }
  }

  /** Get skippable jobs: queued, blocked, or waiting — not running/terminal */
  _getSkippableJobs() {
    try {
      const SKIPPABLE = new Set(STALE_CANCELABLE_JOB_STATUSES);
      const { jobs } = this._getQueueData();
      return (jobs || []).filter(j => SKIPPABLE.has(j.status));
    } catch { return []; }
  }
  _jobIcon(...args) {
    return this._leftPanelRenderer._jobIcon.call(this, ...args);
  }
  _jobRunningTag(...args) {
    return this._leftPanelRenderer._jobRunningTag.call(this, ...args);
  }
  _jobStatusTag(...args) {
    return this._leftPanelRenderer._jobStatusTag.call(this, ...args);
  }
  _atlasWarmStatusTag(...args) {
    return this._leftPanelRenderer._atlasWarmStatusTag.call(this, ...args);
  }
  _withPosseMascot(...args) {
    return this._rightPanelRenderer._withPosseMascot.call(this, ...args);
  }
  _buildPeerWorkLane(...args) {
    return this._rightPanelRenderer._buildPeerWorkLane.call(this, ...args);
  }
  _buildRightModeTabs(...args) {
    return this._rightPanelRenderer._buildRightModeTabs.call(this, ...args);
  }
  _buildRunAccountingWidget(...args) {
    return this._rightPanelRenderer._buildRunAccountingWidget.call(this, ...args);
  }
  _dirtyReviewIssuesByWi(...args) {
    return this._leftPanelRenderer._dirtyReviewIssuesByWi.call(this, ...args);
  }
  _buildRight(...args) {
    return this._rightPanelRenderer._buildRight.call(this, ...args);
  }
  _buildMonitor(...args) {
    return this._monitorRenderer._buildMonitor.call(this, ...args);
  }

  _monitorControlsLine(...args) {
    return this._monitorRenderer._monitorControlsLine.call(this, ...args);
  }
  _monitorAgentActionsLine(...args) {
    return this._monitorRenderer._monitorAgentActionsLine.call(this, ...args);
  }
  _monitorAgentNavigationLine(...args) {
    return this._monitorRenderer._monitorAgentNavigationLine.call(this, ...args);
  }

  _buildMonitorEmptyLines(...args) {
    return this._monitorRenderer._buildMonitorEmptyLines.call(this, ...args);
  }

  _monitorPendingQuestionRows(...args) {
    return this._monitorRenderer._monitorPendingQuestionRows.call(this, ...args);
  }

  _monitorAskBox(...args) {
    return this._monitorRenderer._monitorAskBox.call(this, ...args);
  }

  _collectMonitorAgents(...args) {
    return this._monitorRenderer._collectMonitorAgents.call(this, ...args);
  }
  _selectMonitorAgent(...args) {
    return this._monitorRenderer._selectMonitorAgent.call(this, ...args);
  }
  _buildMonitorFleetLines(...args) {
    return this._monitorRenderer._buildMonitorFleetLines.call(this, ...args);
  }
  _monitorConversationForAgent(...args) {
    return this._monitorRenderer._monitorConversationForAgent.call(this, ...args);
  }
  _monitorIsInteractive(...args) {
    return this._monitorRenderer._monitorIsInteractive.call(this, ...args);
  }
  _monitorConversationAnswerGateJobId(...args) {
    return this._monitorRenderer._monitorConversationAnswerGateJobId.call(this, ...args);
  }
  _buildMonitorConversationLanes(...args) {
    return this._monitorRenderer._buildMonitorConversationLanes.call(this, ...args);
  }
  _monitorToolActivityForJob(...args) {
    return this._monitorRenderer._monitorToolActivityForJob.call(this, ...args);
  }
  _monitorFeedbackEntries(...args) {
    return this._monitorRenderer._monitorFeedbackEntries.call(this, ...args);
  }
  _monitorBoxLine(...args) {
    return this._monitorRenderer._monitorBoxLine.call(this, ...args);
  }
  _monitorBoxedLane(...args) {
    return this._monitorRenderer._monitorBoxedLane.call(this, ...args);
  }
  _formatMonitorFeedbackRow(...args) {
    return this._monitorRenderer._formatMonitorFeedbackRow.call(this, ...args);
  }
  _formatMonitorToolRow(...args) {
    return this._monitorRenderer._formatMonitorToolRow.call(this, ...args);
  }
  _formatToolDetailRows(...args) {
    return this._monitorRenderer._formatToolDetailRows.call(this, ...args);
  }
  _formatMonitorToolRows(...args) {
    return this._monitorRenderer._formatMonitorToolRows.call(this, ...args);
  }
  _buildMonitorFeedbackToolLanes(...args) {
    return this._monitorRenderer._buildMonitorFeedbackToolLanes.call(this, ...args);
  }
  _buildMonitorAgentCard(...args) {
    return this._monitorRenderer._buildMonitorAgentCard.call(this, ...args);
  }
  _monitorFeedbackEntryLines(...args) {
    return this._monitorRenderer._monitorFeedbackEntryLines.call(this, ...args);
  }
  _buildMonitorChangesBox(...args) {
    return this._monitorRenderer._buildMonitorChangesBox.call(this, ...args);
  }
  _monitorDiffFilesForAgent(...args) {
    return this._monitorRenderer._monitorDiffFilesForAgent.call(this, ...args);
  }
  _monitorDiffDetailForFile(...args) {
    return this._monitorRenderer._monitorDiffDetailForFile.call(this, ...args);
  }
  _monitorDiffBodyLines(...args) {
    return this._monitorRenderer._monitorDiffBodyLines.call(this, ...args);
  }
  _buildMonitorFocusLines(...args) {
    return this._monitorRenderer._buildMonitorFocusLines.call(this, ...args);
  }
  _buildGateReviewDiffPane(...args) {
    return this._monitorRenderer._buildGateReviewDiffPane.call(this, ...args);
  }
  _monitorRecentEventsForJob(...args) {
    return this._monitorRenderer._monitorRecentEventsForJob.call(this, ...args);
  }
  _classifyEvent(...args) {
    return this._rightPanelRenderer._classifyEvent.call(this, ...args);
  }
  _buildSession(...args) {
    return this._rightPanelRenderer._buildSession.call(this, ...args);
  }
  _syncSessionRightMode(...args) {
    return this._rightPanelRenderer._syncSessionRightMode.call(this, ...args);
  }
  _buildPipeline(...args) {
    return this._rightPanelRenderer._buildPipeline.call(this, ...args);
  }
  _buildTools(...args) {
    return this._rightPanelRenderer._buildTools.call(this, ...args);
  }
  _buildActiveLockLines(...args) {
    return this._rightPanelRenderer._buildActiveLockLines.call(this, ...args);
  }
  _activeLockWiState(...args) {
    return this._rightPanelRenderer._activeLockWiState.call(this, ...args);
  }
  _lockTableCell(...args) {
    return this._rightPanelRenderer._lockTableCell.call(this, ...args);
  }
  _compareMaybeNumber(...args) {
    return this._rightPanelRenderer._compareMaybeNumber.call(this, ...args);
  }
  _compareLockText(...args) {
    return this._rightPanelRenderer._compareLockText.call(this, ...args);
  }
  _isDisplayActiveJobLock(...args) {
    return this._rightPanelRenderer._isDisplayActiveJobLock.call(this, ...args);
  }
  _isDisplayActiveWorkItemLock(...args) {
    return this._rightPanelRenderer._isDisplayActiveWorkItemLock.call(this, ...args);
  }

  // ── Approval Report Rendering ─────────────────────────────────────────

  _renderApproval(...args) {
    return this._approvalRenderer._renderApproval.call(this, ...args);
  }

  // ── Helper: word-wrap text lines to fit within width ──

  _wrapText(...args) {
    return this._approvalRenderer._wrapText.call(this, ...args);
  }

  // ── Tab 1: Task Completion + Files Touched ──────────────────────────

  _buildTabTasks(...args) {
    return this._approvalRenderer._buildTabTasks.call(this, ...args);
  }

  // ── Tab 2: Token Usage Report ───────────────────────────────────────

  _buildTabTokens(...args) {
    return this._approvalRenderer._buildTabTokens.call(this, ...args);
  }

  // ── Tab 3: Research Summary ─────────────────────────────────────────

  _buildTabResearch(...args) {
    return this._approvalRenderer._buildTabResearch.call(this, ...args);
  }

  // ── Tab 4: Details ──────────────────────────────────────────────────

  _buildTabDetails(...args) {
    return this._approvalRenderer._buildTabDetails.call(this, ...args);
  }
  _buildTabChanges(...args) {
    return this._approvalRenderer._buildTabChanges.call(this, ...args);
  }
  _approvalChangesLines(...args) {
    return this._approvalRenderer._approvalChangesLines.call(this, ...args);
  }

  // ── Discard-files picker overlay ────────────────────────────────────

  _renderMemoryPickerOverlay(...args) {
    return this._approvalRenderer._renderMemoryPickerOverlay.call(this, ...args);
  }

  _renderDiscardPickerOverlay(...args) {
    return this._approvalRenderer._renderDiscardPickerOverlay.call(this, ...args);
  }
}
