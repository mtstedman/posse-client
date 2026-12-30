// lib/display.js - Split-screen terminal UI with input handling
//
// Layout:
//   Top:     Progress bar (full width, glued)
//   Middle:  Workers + Queue (left) | Event log (right)
//   Bottom:  Input prompt / Questions / Kill menu / Hints (full width)
//
// Uses the alternate screen buffer so the TUI never pollutes scrollback.
// Supports raw stdin keypress input for questions, inject, kill commands.

import { RUN_DISPLAY_GLOBAL_KEYS } from "../../../../catalog/shared-run.js";
import { C } from "../../../../shared/format/functions/colors.js";
import "../../../providers/functions/provider.js";
import "../../../queue/functions/index.js";
import { _fmtTokens, _fmtUsd, _wrapQuestionBodyLines, _sanitizeDisplayLine, _colorizeAssessorVerdictWords, _isNoisyStructuredStderr, _isLowSignalStructuredMarker } from "../../functions/display/helpers/formatters.js";
import { jobLabel, jobReportStatus, workItemDisplayStatus } from "../../functions/display/helpers/job-status.js";
import { _refreshProviderUsageSummaryCacheIfChanged, _taskProviderBudgetLines, _buildQueueProviderUsageLines } from "../../functions/display/helpers/provider-usage.js";
import { getReviewDirtyState } from "../../functions/display/helpers/review-dirty-state.js";
import { partialWorkToMerge } from "../../../queue/functions/partial-work.js";
import "../../../billing/functions/usage-segments.js";

export { jobLabel, jobReportStatus, workItemDisplayStatus };









function keyName(key) {
  return typeof key?.name === "string" ? key.name.toLowerCase() : "";
}

function printableInput(str, key) {
  if (typeof str === "string" && /^[ -~]$/.test(str)) return str;
  if (typeof key?.sequence === "string" && /^[ -~]$/.test(key.sequence)) return key.sequence;
  const name = keyName(key);
  if (/^[ -~]$/.test(name)) return key?.shift ? name.toUpperCase() : name;
  return "";
}

function matchesHotkey(str, key, expected) {
  return printableInput(str, key).toLowerCase() === expected;
}

function digitInput(str, key) {
  const value = printableInput(str, key);
  return /^[1-9]$/.test(value) ? Number(value) : null;
}

function isEnterKey(str, key) {
  return str === "\r" || str === "\n" || keyName(key) === "return" || keyName(key) === "enter";
}

function isEscapeKey(str, key) {
  return str === "\x1b" || keyName(key) === "escape";
}

function isBackspaceKey(str, key) {
  return str === "\b" || str === "\x7f" || keyName(key) === "backspace";
}

function isSpaceKey(str, key) {
  return str === " " || keyName(key) === "space";
}

function applyMonitorSelection(display, agent) {
  if (!agent) return false;
  display._monitorSelectedJobId = agent.jobId;
  display._monitorSelectedAgentCallId = agent.agentCallId || null;
  display._monitorFeedbackScroll = 0;
  display._monitorToolsExpanded = false;
  display._monitorChangesMode = false;
  display._monitorDiffOpen = false;
  display._monitorDiffFileIndex = 0;
  display._monitorDiffScroll = 0;
  return true;
}

// [d] on a closed-choice verdict prompt opens the diff that verdict judges
// (entry.reviewDiff, rendered by _buildGateReviewDiffPane). While it is open
// the scroll keys page it and [d]/Esc close it, back to the same unanswered
// prompt; the option digits still answer. Returns true when it used the key.
function handleGateReviewDiffKeypress(display, str, key, fixedChoices) {
  const q = display._activeQ;
  if (!q?.reviewDiff || fixedChoices.length === 0) return false;
  const view = display._gateReviewDiffView?.questionId === q.id ? display._gateReviewDiffView : null;
  if (!view) {
    if (!matchesHotkey(str, key, "d")) return false;
    display._gateReviewDiffView = { questionId: q.id, scroll: 0 };
    return true;
  }
  if (matchesHotkey(str, key, "d") || isEscapeKey(str, key)) {
    display._gateReviewDiffView = null;
    return true;
  }
  const name = keyName(key);
  if (name === "up" || matchesHotkey(str, key, "k")) view.scroll = Math.max(0, view.scroll - 1);
  else if (name === "down" || matchesHotkey(str, key, "j")) view.scroll += 1;
  else if (name === "pageup") view.scroll = Math.max(0, view.scroll - 10);
  else if (name === "pagedown" || isSpaceKey(str, key)) view.scroll += 10;
  else return false;
  return true;
}

// The last painted page supplies its actual offset, even after a resize or
// a short final page. Keep navigation bound to that exact prompt.
function handleQuestionPageKeypress(display, key) {
  const name = keyName(key);
  const q = display._activeQ;
  const clip = display._questionClip;
  if (!q || !clip || clip.questionId !== q.id || clip.idx !== q.currentIdx) return false;
  const delta = name === "pageup" ? -clip.pageSize : name === "pagedown" ? clip.pageSize
    : !q.choices?.length && name === "up" ? -1 : !q.choices?.length && name === "down" ? 1 : 0;
  if (!delta) return false;
  const page = display._questionPage;
  const offset = page && page.questionId === q.id && page.idx === q.currentIdx ? page.offset : clip.offset;
  display._questionPage = { questionId: q.id, idx: q.currentIdx, offset: Math.max(0, Math.min(clip.last, offset + delta)) };
  return true;
}

function focusQuestion(display, q) {
  if (display._activeQ && display._activeQ !== q) display._activeQ.draft = display._inputBuf;
  display._inputMode = "question";
  display._activeQ = q;
  display._inputBuf = q.draft || "";
  display._gateReviewDiffView = null;
  display._questionClip = null;
  display._questionPage = null;
}

// ─── Display ────────────────────────────────────────────────────────────────


export class DisplayInputController {
  _drainQuestions() {
    if (!this._inputMode && this._questionQueue.length > 0) {
      this._startAnswering();
    }
  }

  _startAnswering() {
    if (this._questionQueue.length === 0) {
      this._inputMode = false;
      this._activeQ = null;
      return;
    }
    focusQuestion(this, this._questionQueue[0]);
  }

  _startAnsweringAt(index) {
    // Selecting a prompt must never silently skip its earlier questions.
    const q = this._questionQueue[index];
    if (q) focusQuestion(this, q);
  }

  _startAnsweringForJob(jobId) {
    const targetJobId = Number(jobId);
    if (!Number.isFinite(targetJobId)) return false;
    let qSet = this._questionQueue.find((entry) => Number(entry.jobId) === targetJobId);
    let requested = false;
    if (!qSet && typeof this.onAnswerJob === "function") {
      try { requested = this.onAnswerJob(targetJobId) === true; } catch { /* leave the action unavailable */ }
      qSet = this._questionQueue.find((entry) => Number(entry.jobId) === targetJobId);
    }
    // Durable plan/push prompts are materialized on a promise microtask, while
    // parked worker-owned gates are first requeued for scheduler dispatch. In
    // both cases the callback can accept the explicit action before a question
    // entry exists in memory. Consume the hotkey now; askQuestions will focus
    // or queue the prompt when it arrives.
    if (!qSet) {
      if (requested) this._requestedQuestionJobId = targetJobId;
      return requested;
    }
    focusQuestion(this, qSet);
    return true;
  }

  _startInject() {
    this._inputMode = "inject";
    this._activeQ = null;
    this._inputBuf = "";
  }

  _getNudgeWorkers() {
    const nudgeableRoles = new Set(["researcher", "planner", "dev", "assessor", "artificer"]);
    return [...this.workers.entries()].filter(([, w]) => nudgeableRoles.has(w.role));
  }

  _getMonitorAgents() {
    if (typeof this._collectMonitorAgents !== "function") return [];
    try { return this._collectMonitorAgents(); } catch { return []; }
  }

  _setMonitorSelectionByIndex(index) {
    const agents = this._getMonitorAgents();
    if (agents.length === 0) return false;
    const idx = Math.max(0, Math.min(agents.length - 1, Number(index) || 0));
    return applyMonitorSelection(this, agents[idx]);
  }

  _cycleMonitorSelection(delta) {
    const agents = this._getMonitorAgents();
    if (agents.length === 0) return false;
    const current = agents.findIndex((agent) => agent.jobId === this._monitorSelectedJobId && (agent.agentCallId || null) === (this._monitorSelectedAgentCallId || null));
    const base = current >= 0 ? current : 0;
    const next = (base + delta + agents.length) % agents.length;
    return applyMonitorSelection(this, agents[next]);
  }

  // [a] in Agent View: the selected row's own prompt, else the gate its
  // conversation asks. Either way the existing prompt flow answers it, and
  // the digits then pick a choice.
  _startMonitorAnswer() {
    if (this._startAnsweringForJob(this._monitorSelectedJobId)) return true;
    const selected = this._getMonitorAgents().find((agent) => agent.jobId === this._monitorSelectedJobId
      && (agent.agentCallId || null) === (this._monitorSelectedAgentCallId || null));
    const gateJobId = selected && typeof this._monitorConversationAnswerGateJobId === "function"
      ? this._monitorConversationAnswerGateJobId(selected)
      : null;
    return gateJobId != null && gateJobId !== Number(this._monitorSelectedJobId) && this._startAnsweringForJob(gateJobId);
  }

  // [w]: hop between the agents that are blocked on the operator, in roster
  // order. No-op (falls through) when nobody is waiting.
  _jumpToWaitingMonitorAgent() {
    const waiting = this._getMonitorAgents().filter((agent) => agent.state === "ask");
    if (waiting.length === 0) return false;
    const current = waiting.findIndex((agent) => agent.jobId === this._monitorSelectedJobId
      && (agent.agentCallId || null) === (this._monitorSelectedAgentCallId || null));
    return applyMonitorSelection(this, waiting[(current + 1) % waiting.length]);
  }

  _removeQuestionSet(q) {
    const idx = this._questionQueue.indexOf(q);
    if (idx !== -1) this._questionQueue.splice(idx, 1);
    this._monitorAgentsCache = null;
  }

  _submitAnswer(selectedAction = null) {
    if (!this._activeQ) return;
    const q = this._activeQ;
    const answer = this._inputBuf.trim();

    q.answers.push({
      question: q.questions[q.currentIdx],
      answer: answer || "(skipped)",
      // A numbered choice is a typed selection; the worker's action resolver
      // takes it as such rather than reading the word again.
      ...(selectedAction ? { metadata: { selected_action: selectedAction, source: "tui_choice" } } : {}),
    });

    this._inputBuf = "";
    q.currentIdx++;
    q.choiceIndex = null;
    q.draft = "";
    this._gateReviewDiffView = null;

    if (q.currentIdx >= q.questions.length) {
      const answers = q.answers;
      q.resolve(answers);
      this._removeQuestionSet(q);
      const wiTag2 = q.workItemId ? `WI#${q.workItemId} ` : "";
      // A closed-choice gate answer is only a request until its gate applies
      // it, and it can be refused (wowiekowie 2026-10-01 22:32: "Answered"
      // was shown for an accept the gate then refused). The applier reports
      // the outcome.
      this.addEvent(Array.isArray(q.choices) && q.choices.length > 0
        ? `${C.cyan}${wiTag2}Sent "${answers.at(-1)?.answer}" for job #${q.jobId}; waiting for the gate to apply it${C.reset}`
        : `${C.green}\u2713 ${wiTag2}Answered ${answers.length} question(s) for job #${q.jobId}${C.reset}`);
      this._startAnswering();
    }
  }

  _submitChoice(choiceIndex) {
    if (!this._activeQ) return false;
    const choices = Array.isArray(this._activeQ.choices) ? this._activeQ.choices : [];
    // The options after the plain choices open a text line for a note that
    // goes with the choice: "replan with input" says what the replan is for.
    const inputChoice = (this._activeQ.inputChoices || [])[choiceIndex - choices.length];
    if (typeof inputChoice === "string" && inputChoice.trim()) {
      this._gateReviewDiffView = null;
      this._activeQ.choiceIndex = choiceIndex;
      this._activeQ.choiceInput = inputChoice.trim();
      this._inputBuf = "";
      return true;
    }
    const choice = choices[choiceIndex];
    if (typeof choice !== "string" || !choice.trim()) return false;
    this._inputBuf = choice.trim();
    this._submitAnswer(choice.trim());
    return true;
  }

  // Enter on the note line sends "<choice>: <note>"; an empty note stays on
  // the line, since the plain choice is its own option.
  _submitChoiceInput() {
    const q = this._activeQ;
    const choice = q?.choiceInput;
    const note = this._inputBuf.trim();
    if (!choice || !note) return;
    q.choiceInput = null;
    this._inputBuf = `${choice}: ${note}`;
    this._submitAnswer(choice);
  }

  _cancelChoiceInput() {
    if (this._activeQ) this._activeQ.choiceInput = null;
    this._inputBuf = "";
  }

  _skipQuestion() {
    if (!this._activeQ) return;
    const q = this._activeQ;
    const finalQuestionIdx = q.escapeAnswer ? q.questions.length : q.currentIdx + 1;
    while (q.currentIdx < finalQuestionIdx) {
      q.answers.push({
        question: q.questions[q.currentIdx],
        answer: q.escapeAnswer || "(skipped)",
      });
      q.currentIdx++;
    }
    q.draft = "";
    this._inputBuf = "";

    if (q.currentIdx >= q.questions.length) {
      q.resolve(q.answers);
      this._removeQuestionSet(q);
      const wiTag3 = q.workItemId ? `WI#${q.workItemId} ` : "";
      const resolution = q.escapeAnswer ? `continued with ${q.escapeLabel || "best judgment"}` : "some skipped";
      this.addEvent(`${C.dim}${wiTag3}Questions for job #${q.jobId} done (${resolution})${C.reset}`);
      this._startAnswering();
    }
  }

  _submitInject() {
    const desc = this._inputBuf.trim();

    if (!desc) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Inject canceled (empty)${C.reset}`);
      this._drainQuestions();
      return;
    }

    if (!this.onInject) {
      this._inputMode = false;
      this._inputBuf = "";
      this._drainQuestions();
      return;
    }
    try {
      this.onInject(desc);
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.green}\u2713 Injected: ${desc.slice(0, 60)}${C.reset}`);
    } catch (err) {
      this._inputMode = "inject";
      this._inputBuf = desc;
      this.addEvent(`${C.red}Inject failed: ${err.message}; edit and press Enter to retry, Esc to cancel${C.reset}`);
      return;
    }
    this._drainQuestions();
  }

  _startAsk() {
    this._inputMode = "ask";
    this._activeQ = null;
    this._inputBuf = "";
  }

  _startSessionCommand() {
    this._inputMode = "session";
    this._activeQ = null;
    this._inputBuf = "";
  }

  _submitSessionCommand() {
    const command = this._inputBuf.trim();
    if (!command || !this.onSessionCommand) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Session command canceled${C.reset}`);
      this._drainQuestions();
      return;
    }
    this._inputMode = false;
    this._inputBuf = "";
    // The same command twice at once (a repeated key before the roster
    // refreshes) would race itself: the first one is still doing the work.
    this._sessionCommandsRunning ??= new Set();
    if (this._sessionCommandsRunning.has(command)) {
      this.addEvent(`${C.dim}Session command already running: ${command.slice(0, 80)}${C.reset}`);
      this._drainQuestions();
      return;
    }
    this._sessionCommandsRunning.add(command);
    this.addEvent(`${C.cyan}Session command started: ${command.slice(0, 80)}${C.reset}`);
    let started;
    try { started = Promise.resolve(this.onSessionCommand(command)); } catch (error) { started = Promise.reject(error); }
    started.then(() => {
      this.addEvent(`${C.green}\u2713 Session command completed${C.reset}`);
    }, (error) => {
      this.addEvent(error?.cancelled === true
        ? `${C.dim}Session command canceled: ${error?.message || error}${C.reset}`
        : `${C.red}Session command failed: ${error?.message || error}${C.reset}`);
    }).finally(() => {
      this._sessionCommandsRunning.delete(command);
      this.requestRender({ force: true });
    });
    this._drainQuestions();
  }

  _submitAsk() {
    const question = this._inputBuf.trim();

    if (!question) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Ask canceled (empty)${C.reset}`);
      this._drainQuestions();
      return;
    }

    if (!this.onAsk) {
      this._inputMode = false;
      this._inputBuf = "";
      this._drainQuestions();
      return;
    }
    try {
      this.onAsk(question);
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.green}\u2713 Ask: ${question.slice(0, 60)}${C.reset}`);
    } catch (err) {
      this._inputMode = "ask";
      this._inputBuf = question;
      this.addEvent(`${C.red}Ask failed: ${err.message}; edit and press Enter to retry, Esc to cancel${C.reset}`);
      return;
    }
    this._drainQuestions();
  }

  _startImage() {
    this._inputMode = "image";
    this._activeQ = null;
    this._inputBuf = "";
  }

  _submitImage() {
    const prompt = this._inputBuf.trim();

    if (!prompt) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Image canceled (empty)${C.reset}`);
      this._drainQuestions();
      return;
    }

    if (!this.onImage) {
      this._inputMode = false;
      this._inputBuf = "";
      this._drainQuestions();
      return;
    }
    try {
      this.onImage(prompt);
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.magenta}\u2713 Image: ${prompt.slice(0, 60)}${C.reset}`);
    } catch (err) {
      this._inputMode = "image";
      this._inputBuf = prompt;
      this.addEvent(`${C.red}Image failed: ${err.message}; edit and press Enter to retry, Esc to cancel${C.reset}`);
      return;
    }
    this._drainQuestions();
  }

  _cancelBufferedInput(label) {
    this._inputMode = false;
    this._inputBuf = "";
    this.addEvent(`${C.dim}${label} canceled${C.reset}`);
    this._drainQuestions();
  }

  _handleBufferedInputKeypress(str, key, { onReturn, onEscape }) {
    if (isEnterKey(str, key)) {
      onReturn();
    } else if (isEscapeKey(str, key)) {
      onEscape();
    } else if (isBackspaceKey(str, key)) {
      this._inputBuf = this._inputBuf.slice(0, -1);
    } else {
      const printable = printableInput(str, key);
      if (printable && !(key && key.ctrl) && !(key && key.meta)) {
        this._inputBuf += printable;
      }
    }
    this.requestRender({ force: true });
  }

  _submitNudge() {
    const correction = this._inputBuf.trim();
    if (!correction) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Nudge canceled (empty)${C.reset}`);
      this._drainQuestions();
      return;
    }
    if (!this.onNudge) {
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.dim}Nudge canceled${C.reset}`);
      this._drainQuestions();
      return;
    }
    try {
      this.onNudge(this._nudgeJobId, correction, this._nudgeAgentCallId || null);
      this._inputMode = false;
      this._inputBuf = "";
      this.addEvent(`${C.cyan}\u270e Nudge sent to ${this._nudgeAgentCallId ? `child call #${this._nudgeAgentCallId}` : `job #${this._nudgeJobId}`}: ${correction.slice(0, 60)}${C.reset}`);
      this._drainQuestions();
    } catch (err) {
      this._inputMode = "nudge_text";
      this._inputBuf = correction;
      this.addEvent(`${C.red}Nudge failed: ${err.message}; edit and press Enter to retry, Esc to cancel${C.reset}`);
    }
  }

  _onKeypress(str, key) {
    if (!key && !str) return;

    // Ctrl+C always triggers shutdown
    if (key && key.ctrl && key.name === "c") {
      this._emitSigint();
      return;
    }

    if (this._blockingOverlay) {
      if (
        this._blockingOverlay.kind === "wrapup"
        && this._blockingOverlay.allowEarlyExit === true
        && isEnterKey(str, key)
      ) {
        this.requestWrapUpEarlyExit?.();
        return;
      }
      this.requestRender({ force: true });
      return;
    }

    // ── Approval mode keys ──
    if (this._mode === "approval") {
      this._onApprovalKeypress(str, key);
      return;
    }

    // ── Normal mode ──
    if (this._inputMode === "question") {
      const fixedChoices = Array.isArray(this._activeQ?.choices) ? this._activeQ.choices : [];
      if (keyName(key) === "tab" && this._questionQueue.length > 1) {
        const count = this._questionQueue.length;
        this._startAnsweringAt((this._questionQueue.indexOf(this._activeQ) + (key.shift ? -1 : 1) + count) % count);
        this.requestRender({ force: true });
        return;
      }
      if (this._activeQ?.choiceInput) {
        if (handleQuestionPageKeypress(this, key)) {
          this.requestRender({ force: true });
          return;
        }
        this._handleBufferedInputKeypress(str, key, {
          onReturn: () => this._submitChoiceInput(),
          onEscape: () => this._cancelChoiceInput(),
        });
        return;
      }
      // A question may already be active when the operator switches views.
      // Honor Agent View's advertised answer hotkey before closed-choice
      // handling consumes the key as unsupported free-form input.
      if (fixedChoices.length > 0 && this._rightMode === "monitor" && matchesHotkey(str, key, "a")) {
        this._startMonitorAnswer();
        this.requestRender({ force: true });
        return;
      }
      if (handleGateReviewDiffKeypress(this, str, key, fixedChoices) || handleQuestionPageKeypress(this, key)) {
        this.requestRender({ force: true });
        return;
      }
      const digit = digitInput(str, key);
      if (digit != null && this._submitChoice(digit - 1)) {
        this.requestRender({ force: true });
        return;
      }
      if (fixedChoices.length > 0) {
        const q = this._activeQ;
        const count = fixedChoices.length + (q.inputChoices?.length || 0);
        const name = keyName(key);
        // No implicit default: Enter alone cannot approve or discard work.
        if (isEscapeKey(str, key)) {
          q.choiceIndex = null;
          this._activeQ = null;
          this._inputMode = false;
        } else if (name === "up" || name === "down") {
          const delta = name === "down" ? 1 : -1;
          q.choiceIndex = ((q.choiceIndex ?? (delta > 0 ? -1 : 0)) + delta + count) % count;
        } else if (isEnterKey(str, key) && q.choiceIndex != null && !this._gateReviewDiffView) {
          this._submitChoice(q.choiceIndex);
        }
        this.requestRender({ force: true });
        return;
      }
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitAnswer(),
        onEscape: () => this._skipQuestion(),
      });

    } else if (this._inputMode === "inject") {
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitInject(),
        onEscape: () => this._cancelBufferedInput("Inject"),
      });

    } else if (this._inputMode === "ask") {
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitAsk(),
        onEscape: () => this._cancelBufferedInput("Ask"),
      });

    } else if (this._inputMode === "session") {
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitSessionCommand(),
        onEscape: () => this._cancelBufferedInput("Session command"),
      });

    } else if (this._inputMode === "image") {
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitImage(),
        onEscape: () => this._cancelBufferedInput("Image"),
      });

    } else if (this._inputMode === "kill") {
      const digit = digitInput(str, key);
      if (isEscapeKey(str, key)) {
        this._inputMode = false;
        this._killJobIds = null;
        this._drainQuestions();
      } else if (digit != null) {
        const idx = digit - 1;
        const jobIds = typeof this._visibleKillJobIds === "function"
          ? this._visibleKillJobIds()
          : (Array.isArray(this._killJobIds) ? this._killJobIds : [...this.workers.keys()])
            .filter((jobId) => this.workers.has(jobId));
        if (idx < jobIds.length && this.onKill) {
          const jobId = jobIds[idx];
          this.onKill(jobId);
          this._inputMode = false;
          this._killJobIds = null;
          this._drainQuestions();
        }
      }
      this.requestRender({ force: true });

    } else if (this._inputMode === "killwi") {
      const digit = digitInput(str, key);
      if (isEscapeKey(str, key)) {
        this._inputMode = false;
        this._drainQuestions();
      } else if (digit != null) {
        const idx = digit - 1;
        if (this._killWIList && idx < this._killWIList.length && this.onKillWI) {
          const wi = this._killWIList[idx];
          this.onKillWI(wi.id);
          this.addEvent(`${C.red}\u2717 Canceled WI#${wi.id}: ${wi.title.slice(0, 50)}${C.reset}`);
          this._inputMode = false;
          this._drainQuestions();
        }
      }
      this.requestRender({ force: true });

    } else if (this._inputMode === "skip") {
      const digit = digitInput(str, key);
      if (isEscapeKey(str, key)) {
        this._inputMode = false;
        this._drainQuestions();
      } else if (digit != null) {
        const idx = digit - 1;
        if (this._skipJobList && idx < this._skipJobList.length && this.onSkipJob) {
          const job = this._skipJobList[idx];
          this.onSkipJob(job.id);
          this.addEvent(`${C.yellow}\u23ed WI#${job.work_item_id} skipped job #${job.id}: ${jobLabel(job.job_type, job.title).slice(0, 50)}${C.reset}`);
          this._inputMode = false;
          this._drainQuestions();
        }
      }
      this.requestRender({ force: true });

    } else if (this._inputMode === "nudge_select") {
      const digit = digitInput(str, key);
      if (isEscapeKey(str, key)) {
        this._inputMode = false;
        this._nudgeJobIds = null;
        this._drainQuestions();
      } else if (digit != null) {
        const idx = digit - 1;
        const jobIds = typeof this._visibleNudgeJobIds === "function"
          ? this._visibleNudgeJobIds()
          : (Array.isArray(this._nudgeJobIds) ? this._nudgeJobIds : this._getNudgeWorkers().map(([jobId]) => jobId))
            .filter((jobId) => this.workers.has(jobId));
        if (idx < jobIds.length) {
          this._nudgeJobId = jobIds[idx];
          this._nudgeAgentCallId = null;
          this._nudgeJobIds = null;
          this._inputMode = "nudge_text";
          this._inputBuf = "";
        }
      }
      this.requestRender({ force: true });

    } else if (this._inputMode === "nudge_text") {
      this._handleBufferedInputKeypress(str, key, {
        onReturn: () => this._submitNudge(),
        onEscape: () => this._cancelBufferedInput("Nudge"),
      });

    } else {
      // Not in input mode
      // The Session pane's own keys (row selection, host actions, and any
      // prompt it has open) come first; it leaves every other key alone.
      if (typeof this._onSessionPaneKeypress === "function" && this._onSessionPaneKeypress(str, key)) {
        this.requestRender({ force: true });
        return;
      }
      const digit = digitInput(str, key);
      if (matchesHotkey(str, key, "l")) {
        this._rightMode = "log";
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "m")) {
        this._rightMode = "monitor";
        if (this._rightMode === "monitor" && !this._monitorSelectedJobId) {
          this._setMonitorSelectionByIndex(0);
        }
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "q") && this._rightMode === "monitor") {
        const waiting = this._questionQueue.length ? null : this._getMonitorAgents().find(agent => agent.state === "ask");
        if (this._questionQueue.length) this._startAnswering();
        else if (waiting) this._startAnsweringForJob(waiting.jobId);
        else this._rightMode = "log";
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && digit != null) {
        this._setMonitorSelectionByIndex(digit - 1);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && (matchesHotkey(str, key, "<") || keyName(key) === "left")) {
        this._cycleMonitorSelection(-1);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && (matchesHotkey(str, key, ">") || keyName(key) === "right")) {
        this._cycleMonitorSelection(1);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "n") && this.onNudge && this._monitorSelectedJobId) {
        this._inputMode = "nudge_text";
        this._nudgeJobId = this._monitorSelectedJobId;
        this._nudgeAgentCallId = this._monitorSelectedAgentCallId || null;
        this._nudgeJobIds = null;
        this._inputBuf = "";
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "a") && this._startMonitorAnswer()) {
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "w") && this._jumpToWaitingMonitorAgent()) {
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "!") && this.onKill
        && this._monitorSelectedJobId && !this._monitorSelectedAgentCallId && this.workers.has(this._monitorSelectedJobId)) {
        // Kill the SELECTED agent, routed through the kill-confirm picker
        // (single entry) so one stray keypress can't drop a worker.
        this._inputMode = "kill";
        this._killJobIds = [this._monitorSelectedJobId];
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "e") && this._monitorSelectedJobId) {
        // Expand or fold every tool group in the selected agent's conversation.
        this._monitorToolsExpanded = !this._monitorToolsExpanded;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && matchesHotkey(str, key, "d") && this._monitorSelectedJobId) {
        // Toggle the CHANGES (git-diff) view for the selected agent.
        if (this._monitorChangesMode) {
          this._monitorChangesMode = false;
          this._monitorDiffOpen = false;
        } else {
          this._monitorChangesMode = true;
          this._monitorDiffOpen = false;
          this._monitorDiffFileIndex = 0;
          this._monitorDiffScroll = 0;
        }
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && (keyName(key) === "up" || matchesHotkey(str, key, "k"))) {
        if (this._monitorDiffOpen) this._monitorDiffScroll = Math.max(0, (this._monitorDiffScroll || 0) - 1);
        else this._monitorDiffFileIndex = Math.max(0, (this._monitorDiffFileIndex || 0) - 1);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && (keyName(key) === "down" || matchesHotkey(str, key, "j"))) {
        if (this._monitorDiffOpen) this._monitorDiffScroll = (this._monitorDiffScroll || 0) + 1;
        else this._monitorDiffFileIndex = (this._monitorDiffFileIndex || 0) + 1;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && this._monitorDiffOpen && keyName(key) === "pageup") {
        this._monitorDiffScroll = Math.max(0, (this._monitorDiffScroll || 0) - 10);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && this._monitorDiffOpen && keyName(key) === "pagedown") {
        this._monitorDiffScroll = (this._monitorDiffScroll || 0) + 10;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && !this._monitorDiffOpen && isEnterKey(str, key)) {
        this._monitorDiffOpen = true;
        this._monitorDiffScroll = 0;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && this._monitorDiffOpen && keyName(key) === "escape") {
        this._monitorDiffOpen = false;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && this._monitorChangesMode && keyName(key) === "escape") {
        this._monitorChangesMode = false;
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && !this._monitorChangesMode
        && (keyName(key) === "up" || keyName(key) === "pageup")) {
        // Page back through the selected agent's feedback history; the renderer
        // clamps to what the history actually holds.
        this._monitorFeedbackScroll = (this._monitorFeedbackScroll || 0) + (keyName(key) === "pageup" ? 5 : 1);
        this.requestRender({ force: true });
      } else if (this._rightMode === "monitor" && !this._monitorChangesMode
        && (keyName(key) === "down" || keyName(key) === "pagedown")) {
        this._monitorFeedbackScroll = Math.max(0, (this._monitorFeedbackScroll || 0) - (keyName(key) === "pagedown" ? 5 : 1));
        this.requestRender({ force: true });
      } else if (key && key.name === "tab" && this._rightMode === "tools") {
        this._toolsTab = (this._toolsTab + 1) % 4;
        this.requestRender({ force: true });
      } else if (digit != null && digit >= 1 && digit <= 4 && this._rightMode === "tools") {
        this._toolsTab = digit - 1;
        this.requestRender({ force: true });
      } else if (key && key.name === "up" && this._rightMode === "tools") {
        if (this._toolsTabScrolls[this._toolsTab] > 0) this._toolsTabScrolls[this._toolsTab]--;
        this._toolScroll = this._toolsTabScrolls[this._toolsTab];
        this.requestRender({ force: true });
      } else if (key && key.name === "down" && this._rightMode === "tools") {
        this._toolsTabScrolls[this._toolsTab]++;
        this._toolScroll = this._toolsTabScrolls[this._toolsTab];
        this.requestRender({ force: true });
      } else if (isEnterKey(str, key) && this._questionQueue.length > 0) {
        this._startAnswering();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "q") && this._questionQueue.length > 0) {
        this._startAnswering();
        this.requestRender({ force: true });
      } else if (digit != null && this._questionQueue.length > 0) {
        this._startAnsweringAt(digit - 1);
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "i") && this.onInject) {
        this._startInject();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "u") && this.onSessionCommand) {
        this._startSessionCommand();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "k") && this.onKill && this.workers.size > 0) {
        this._inputMode = "kill";
        this._killJobIds = [...this.workers.keys()];
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "x") && this.onKillWI) {
        this._inputMode = "killwi";
        this._killWIList = this._getActiveWorkItems();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "s") && this.onSkipJob) {
        this._inputMode = "skip";
        this._skipJobList = this._getSkippableJobs();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "p") && this.getPipelineData) {
        this._rightMode = "pipeline";
        this._pipelineScroll = 0;
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "r") && this.onReviewPending) {
        try { this.onReviewPending(); }
        catch (err) { this.addEvent(`${C.red}Review failed: ${err.message}${C.reset}`); }
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, RUN_DISPLAY_GLOBAL_KEYS.DEPLOY) && this.onDeployPending && this.deployAvailable?.() === true) {
        try { this.onDeployPending(); }
        catch (err) { this.addEvent(`${C.red}Deploy failed: ${err.message}${C.reset}`); }
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "t") && this.getToolData) {
        if (this._rightMode !== "tools") this._toolsTab = 0;
        this._rightMode = "tools";
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "o") && this._sessionModeOffered && this.getPipelineData) {
        this._rightMode = "session";
        this._sessionScroll = 0;
        this._sessionFollowSelection = true;
        this.requestRender({ force: true });
      } else if (key && key.name === "up" && this._rightMode === "pipeline") {
        if (this._pipelineScroll > 0) this._pipelineScroll--;
        this.requestRender({ force: true });
      } else if (key && key.name === "down" && this._rightMode === "pipeline") {
        this._pipelineScroll++;
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "n") && this.onNudge && this._getNudgeWorkers().length > 0) {
        this._inputMode = "nudge_select";
        this._nudgeJobId = null;
        this._nudgeAgentCallId = null;
        this._nudgeJobIds = this._getNudgeWorkers().map(([jobId]) => jobId);
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "?") && this.onAsk) {
        this._startAsk();
        this.requestRender({ force: true });
      } else if (matchesHotkey(str, key, "g") && this.onImage) {
        this._startImage();
        this.requestRender({ force: true });
      }
    }
  }

  _startDiscardPicker(item, candidates) {
    this._approvalPicker = {
      itemId: item.wi.id,
      candidates: candidates.map((entry) => ({
        path: entry.path,
        status: entry.status,
        untracked: !!entry.untracked,
        location: entry.location || "worktree",
      })),
      selected: new Set(),
      cursor: 0,
    };
    this.requestRender({ force: true });
  }

  _startMemoryPicker(item) {
    const memories = Array.isArray(item.memoriesSurfaced) ? item.memoriesSurfaced : [];
    if (memories.length === 0) return;
    this._approvalMemoryPicker = {
      itemId: item.wi.id,
      memories,
      cursor: 0,
      textEntry: null, // { action: "correct", buffer: "" } while typing replacement text
    };
    this.requestRender({ force: true });
  }

  _onApprovalMemoryPickerKeypress(str, key) {
    const picker = this._approvalMemoryPicker;
    if (!picker) return;
    const memories = picker.memories;
    const current = memories[picker.cursor];

    if (picker.textEntry) {
      // Inline replacement-text entry for "correct".
      if (isEscapeKey(str, key)) {
        picker.textEntry = null;
      } else if (isEnterKey(str, key)) {
        const replacement = picker.textEntry.buffer.trim();
        if (replacement && current?.memoryId && this.onApprovalAction) {
          this.onApprovalAction(picker.itemId, {
            kind: "memory_action",
            action: "correct",
            memoryId: current.memoryId,
            replacement,
          });
          picker.textEntry = null;
        }
      } else if (key && (key.name === "backspace" || key.name === "delete")) {
        picker.textEntry.buffer = picker.textEntry.buffer.slice(0, -1);
      } else if (typeof str === "string" && str.length > 0 && !key?.ctrl && !key?.meta && str >= " ") {
        if (picker.textEntry.buffer.length < 500) picker.textEntry.buffer += str;
      }
      this.requestRender({ force: true });
      return;
    }

    if (isEscapeKey(str, key) || isEnterKey(str, key)) {
      this._approvalMemoryPicker = null;
    } else if ((key && key.name === "up") || matchesHotkey(str, key, "k")) {
      picker.cursor = Math.max(0, picker.cursor - 1);
    } else if ((key && key.name === "down") || matchesHotkey(str, key, "j")) {
      picker.cursor = Math.min(Math.max(0, memories.length - 1), picker.cursor + 1);
    } else if (current?.memoryId && !current._feedbackBusy && this.onApprovalAction) {
      if (matchesHotkey(str, key, "n")) {
        this.onApprovalAction(picker.itemId, { kind: "memory_action", action: "note", memoryId: current.memoryId });
      } else if (matchesHotkey(str, key, "s")) {
        this.onApprovalAction(picker.itemId, { kind: "memory_action", action: "suppress", memoryId: current.memoryId });
      } else if (matchesHotkey(str, key, "f")) {
        this.onApprovalAction(picker.itemId, { kind: "memory_action", action: "flag", memoryId: current.memoryId, reason: "contradicted" });
      } else if (matchesHotkey(str, key, "c")) {
        picker.textEntry = { action: "correct", buffer: "" };
      }
    }
    this.requestRender({ force: true });
  }

  _onApprovalPickerKeypress(str, key) {
    const picker = this._approvalPicker;
    if (!picker) return;
    if (isEscapeKey(str, key)) {
      this._approvalPicker = null;
      this.requestRender({ force: true });
      return;
    }
    if ((key && key.name === "up") || matchesHotkey(str, key, "k")) {
      picker.cursor = Math.max(0, picker.cursor - 1);
    } else if ((key && key.name === "down") || matchesHotkey(str, key, "j")) {
      picker.cursor = Math.min(Math.max(0, picker.candidates.length - 1), picker.cursor + 1);
    } else if (isSpaceKey(str, key)) {
      if (picker.candidates[picker.cursor]) {
        if (picker.selected.has(picker.cursor)) picker.selected.delete(picker.cursor);
        else picker.selected.add(picker.cursor);
      }
    } else if (matchesHotkey(str, key, "a")) {
      for (let i = 0; i < picker.candidates.length; i++) picker.selected.add(i);
    } else if (matchesHotkey(str, key, "n")) {
      picker.selected.clear();
    } else if (isEnterKey(str, key)) {
      const selectedIndexes = [...picker.selected]
        .filter((i) => picker.candidates[i])
        .sort((a, b) => a - b);
      const indexes = selectedIndexes.length > 0
        ? selectedIndexes
        : picker.candidates[picker.cursor] ? [picker.cursor] : [];
      const entries = indexes.map((i) => picker.candidates[i]).filter(Boolean);
      const paths = entries.map((entry) => entry.path).filter(Boolean);
      const locations = [...new Set(entries.map((entry) => entry.location || "worktree"))];
      const action = { kind: "discard_files", paths };
      if (!(locations.length === 1 && locations[0] === "worktree")) {
        action.files = entries.map((entry) => ({
          path: entry.path,
          location: entry.location || "worktree",
        }));
        if (locations.length === 1) action.location = locations[0];
      }
      const item = (this._approvalData || []).find((d) => d.wi.id === picker.itemId);
      this._approvalPicker = null;
      if (item && this.onApprovalAction) {
        this.onApprovalAction(item.wi.id, action);
      }
    }
    this.requestRender({ force: true });
  }

  _onApprovalKeypress(str, key) {
    if (!this._approvalData || this._approvalData.length === 0) return;
    if (typeof this._normalizeApprovalViewState === "function") {
      this._normalizeApprovalViewState();
    }

    if (this._approvalPicker) {
      this._onApprovalPickerKeypress(str, key);
      return;
    }

    if (this._approvalMemoryPicker) {
      this._onApprovalMemoryPickerKeypress(str, key);
      return;
    }

    if (this._approvalActionBusy) {
      this.requestRender({ force: true });
      return;
    }

    // Live review opens from the normal queue with [r], which is also the
    // review screen's re-queue hotkey. A repeated/buffered opening key must
    // never become a destructive rejection. Require a distinct confirmation
    // key so another `r` is harmless even when the terminal repeats it across
    // the async transition into approval mode.
    if (this._approvalRequeueConfirm) {
      if (isEnterKey(str, key) || matchesHotkey(str, key, "y")) {
        this._approvalRequeueConfirm = false;
        const current = this._approvalData[this._approvalIdx];
        if (!current?._decision && !current?._isInfo) {
          if (!getReviewDirtyState(current.worktreeStatus).canDecide) {
            this._approvalFlash = {
              text: "Resolve dirty files before re-queue",
              at: Date.now(),
            };
            this.requestRender({ force: true });
            return;
          }
          const applied = this.onApprovalAction ? this.onApprovalAction(current.wi.id, "reject") : true;
          if (applied === false) return;
          current._decision = "rejected";
          if (applied && typeof applied === "object" && applied.deferAdvance) return;
          this._advanceApproval();
        }
        this.requestRender({ force: true });
        return;
      }
      if (isEscapeKey(str, key) || matchesHotkey(str, key, "n")) {
        this._approvalRequeueConfirm = false;
        this.requestRender({ force: true });
        return;
      }
      // In particular, ignore key-repeat `r` events. Other keys also cannot
      // accidentally confirm a destructive re-queue.
      this.requestRender({ force: true });
      return;
    }

    // Approving a WI whose implementation jobs failed or were canceled merges
    // only part of the planned change. Same rule as re-queue: a distinct
    // confirmation key, so a repeated [a] never merges partial work.
    if (this._approvalPartialConfirm) {
      const confirmed = isEnterKey(str, key) || matchesHotkey(str, key, "y");
      if (confirmed || isEscapeKey(str, key) || matchesHotkey(str, key, "n")) {
        this._approvalPartialConfirm = false;
        const current = this._approvalData[this._approvalIdx];
        if (confirmed && !current?._decision && !current?._isInfo) {
          const applied = this.onApprovalAction ? this.onApprovalAction(current.wi.id, "approve_partial_work") : true;
          if (applied === false) return;
          current._decision = "approved";
          if (applied && typeof applied === "object" && applied.deferAdvance) return;
          this._advanceApproval();
        }
      }
      this.requestRender({ force: true });
      return;
    }

    // Exit-confirm prompt is up: only y/Enter (leave) and n/Esc (stay) answer
    // it. Any other key dismisses the prompt and is handled normally below.
    if (this._approvalExitConfirm) {
      if (isEnterKey(str, key) || matchesHotkey(str, key, "y")) {
        this._approvalExitConfirm = false;
        if (this._approvalDone) { this._approvalDone({ canceled: false }); this._approvalDone = null; }
        this.requestRender({ force: true });
        return;
      }
      if (isEscapeKey(str, key) || matchesHotkey(str, key, "n")) {
        this._approvalExitConfirm = false;
        this.requestRender({ force: true });
        return;
      }
      this._approvalExitConfirm = false;
    }

    const digit = digitInput(str, key);
    if (key && key.name === "up") {
      if (this._approvalScroll > 0) this._approvalScroll--;
      this._approvalTabScrolls[this._approvalTab] = this._approvalScroll;
    } else if (key && key.name === "down") {
      this._approvalScroll++;
      this._approvalTabScrolls[this._approvalTab] = this._approvalScroll;
    } else if (key && key.name === "left") {
      if (this._approvalIdx > 0) {
        this._approvalIdx--;
        this._approvalTab = 0;
        this._approvalTabScrolls = [0, 0, 0, 0, 0];
        this._approvalScroll = 0;
      }
    } else if (key && key.name === "right") {
      if (this._approvalIdx < this._approvalData.length - 1) {
        this._approvalIdx++;
        this._approvalTab = 0;
        this._approvalTabScrolls = [0, 0, 0, 0, 0];
        this._approvalScroll = 0;
      }
    } else if (key && key.name === "tab") {
      // Cycle tabs forward (Shift+Tab for backward)
      if (key.shift) {
        this._approvalTab = (this._approvalTab + 4) % 5;
      } else {
        this._approvalTab = (this._approvalTab + 1) % 5;
      }
      this._approvalScroll = this._approvalTabScrolls[this._approvalTab];
    } else if (digit != null && digit >= 1 && digit <= 5) {
      this._approvalTab = digit - 1;
      this._approvalScroll = this._approvalTabScrolls[this._approvalTab];
    } else if (matchesHotkey(str, key, "a")) {
      const current = this._approvalData[this._approvalIdx];
      if (!current._decision && !current._isInfo) {
        if (!getReviewDirtyState(current.worktreeStatus).canDecide) {
          this._approvalFlash = {
            text: "Resolve dirty files before approval",
            at: Date.now(),
          };
          this.requestRender({ force: true });
          return;
        }
        if (partialWorkToMerge(current.wi, current.jobs).length > 0) {
          this._approvalPartialConfirm = true;
          this.requestRender({ force: true });
          return;
        }
        const applied = this.onApprovalAction ? this.onApprovalAction(current.wi.id, "approve") : true;
        if (applied === false) return;
        current._decision = "approved";
        if (applied && typeof applied === "object" && applied.deferAdvance) return;
        this._advanceApproval();
      }
    } else if (matchesHotkey(str, key, "r")) {
      const current = this._approvalData[this._approvalIdx];
      if (!current._decision && !current._isInfo) {
        if (!getReviewDirtyState(current.worktreeStatus).canDecide) {
          this._approvalFlash = {
            text: "Resolve dirty files before re-queue",
            at: Date.now(),
          };
          this.requestRender({ force: true });
          return;
        }
        this._approvalRequeueConfirm = true;
      }
    } else if (matchesHotkey(str, key, "d")) {
      const current = this._approvalData[this._approvalIdx];
      if (!current._decision && !current._isInfo) {
        const applied = this.onApprovalAction ? this.onApprovalAction(current.wi.id, "delete") : true;
        if (applied === false) return;
        current._decision = "deleted";
        if (applied && typeof applied === "object" && applied.deferAdvance) return;
        this._advanceApproval();
      }
    } else if (matchesHotkey(str, key, "s")) {
      const current = this._approvalData[this._approvalIdx];
      if (!current._decision) {
        current._decision = "skipped";
        this._advanceApproval();
      }
    } else if (matchesHotkey(str, key, "c")) {
      const current = this._approvalData[this._approvalIdx];
      if (current && !current._decision && getReviewDirtyState(current.worktreeStatus).canCommit && this.onApprovalAction) {
        this.onApprovalAction(current.wi.id, "commit_dirty");
      }
    } else if (matchesHotkey(str, key, "t")) {
      const current = this._approvalData[this._approvalIdx];
      if (current && !current._decision && getReviewDirtyState(current.worktreeStatus).canStashTarget && this.onApprovalAction) {
        this.onApprovalAction(current.wi.id, "stash_target");
      }
    } else if (matchesHotkey(str, key, "m")) {
      const current = this._approvalData[this._approvalIdx];
      if (current) this._startMemoryPicker(current);
    } else if (matchesHotkey(str, key, "x")) {
      const current = this._approvalData[this._approvalIdx];
      const candidates = getReviewDirtyState(current?.worktreeStatus).discardCandidates;
      if (current && !current._decision && candidates.length > 0) {
        this._startDiscardPicker(current, candidates);
      }
    } else if (isEnterKey(str, key) || isEscapeKey(str, key)) {
      // Finish review (Enter is the deliberate finisher; Esc backs out too,
      // but never silently with work left undecided). Decisions were applied
      // the moment their key was pressed, so exiting just leaves the screen —
      // undecided items stay pending. Keep _mode = "approval" so the frame
      // keeps rendering the review layout (and the merging spinner) while the
      // caller awaits the background merge queue. The caller tears the
      // display down via stop() once queued git work has drained.
      const undecided = (this._approvalData || [])
        .filter((d) => !d._decision && !d._isInfo).length;
      if (undecided > 0) {
        this._approvalExitConfirm = true;
      } else if (this._approvalDone) {
        this._approvalDone({ canceled: false });
        this._approvalDone = null;
      }
    }
    this.requestRender({ force: true });
  }

  _advanceApproval() {
    if (!Array.isArray(this._approvalData) || this._approvalData.length === 0) {
      if (this._approvalDone) { this._approvalDone({ canceled: false }); this._approvalDone = null; }
      return;
    }
    if (typeof this._normalizeApprovalViewState === "function") {
      this._normalizeApprovalViewState();
    }

    // Move to next undecided item
    for (let i = 0; i < this._approvalData.length; i++) {
      const nextIdx = (this._approvalIdx + 1 + i) % this._approvalData.length;
      if (!this._approvalData[nextIdx]._decision) {
        const movingTo = nextIdx !== this._approvalIdx ? this._approvalData[nextIdx] : null;
        this._approvalIdx = nextIdx;
        this._approvalScroll = 0;
        this._approvalTab = 0;
        this._approvalTabScrolls = [0, 0, 0, 0, 0];
        if (movingTo) {
          // Transient nav-bar cue so a rapid decision doesn't silently jump
          // the cursor to another work item under the user's fingers.
          this._approvalFlash = {
            text: `→ now reviewing WI#${movingTo.wi?.id ?? nextIdx + 1}`,
            at: Date.now(),
          };
        }
        return;
      }
    }
    // All decided — resolve the promise but keep approval mode active. The
    // caller awaits the merge queue after this, and we want the spinner UI
    // to stay visible until the queue drains instead of flickering to an
    // empty "normal" frame.
    if (this._approvalDone) { this._approvalDone({ canceled: false }); this._approvalDone = null; }
  }

}
