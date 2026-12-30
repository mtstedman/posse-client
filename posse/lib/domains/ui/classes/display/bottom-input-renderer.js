import { C } from "../../../../shared/format/functions/colors.js";
import { _sanitizeDisplayLine } from "../../functions/display/helpers/formatters.js";
import { questionModalLines } from "../../functions/display/question-modal.js";
import { jobLabel } from "../../functions/display/helpers/job-status.js";
export class DisplayBottomInputRenderer {


  // ── Bottom Input (full width) ─────────────────────────────────────────

  // maxRows: the rows the frame can give the input area (frame-renderer.js).
  _buildBottomInput(width, { maxRows = Infinity } = {}) {
    const lines = [];

    // ── Ask mode ──
    if (this._inputMode === "ask") {
      lines.push("");
      lines.push(` ${C.magenta}${C.bold}? Ask a Question${C.reset}  ${C.dim}Research-only (no dev tasks):${C.reset}`);
      lines.push("");
      const cursor = this._spinIdx % 2 === 0 ? "\u2588" : "\u258c";
      const maxBuf = width - 5;
      const displayBuf = this._inputBuf.length > maxBuf
        ? "\u2026" + this._inputBuf.slice(-(maxBuf - 1))
        : this._inputBuf;
      lines.push(` ${C.magenta}>${C.reset} ${displayBuf}${cursor}`);
      lines.push("");
      lines.push(` ${C.dim}[Enter] ask  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Inject mode ──
    if (this._inputMode === "inject") {
      lines.push("");
      lines.push(` ${C.cyan}${C.bold}+ Inject Work Item${C.reset}  ${C.dim}Describe what you want built:${C.reset}`);
      lines.push("");
      const cursor = this._spinIdx % 2 === 0 ? "\u2588" : "\u258c";
      const maxBuf = width - 5;
      const displayBuf = this._inputBuf.length > maxBuf
        ? "\u2026" + this._inputBuf.slice(-(maxBuf - 1))
        : this._inputBuf;
      lines.push(` ${C.cyan}>${C.reset} ${displayBuf}${cursor}`);
      lines.push("");
      lines.push(` ${C.dim}[Enter] add  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Session command mode ──
    if (this._inputMode === "session") {
      lines.push("");
      const commands = this.sessionCommandHint || "admit, kick, lease, scope, policy, invite, merge, deploy, auto, drain, close, keep, inject";
      lines.push(` ${C.cyan}${C.bold}◇ Session Command${C.reset}  ${C.dim}${commands}:${C.reset}`);
      lines.push("");
      const cursor = this._spinIdx % 2 === 0 ? "\u2588" : "\u258c";
      const maxBuf = width - 5;
      const displayBuf = this._inputBuf.length > maxBuf
        ? "\u2026" + this._inputBuf.slice(-(maxBuf - 1))
        : this._inputBuf;
      lines.push(` ${C.cyan}>${C.reset} ${displayBuf}${cursor}`);
      lines.push("");
      lines.push(` ${C.dim}[Enter] run  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Image mode ──
    if (this._inputMode === "image") {
      lines.push("");
      lines.push(` ${C.magenta}${C.bold}\u{1f5bc} Generate Image${C.reset}  ${C.dim}Describe the image to generate:${C.reset}`);
      lines.push("");
      const cursor = this._spinIdx % 2 === 0 ? "\u2588" : "\u258c";
      const maxBuf = width - 5;
      const displayBuf = this._inputBuf.length > maxBuf
        ? "\u2026" + this._inputBuf.slice(-(maxBuf - 1))
        : this._inputBuf;
      lines.push(` ${C.magenta}>${C.reset} ${displayBuf}${cursor}`);
      lines.push("");
      lines.push(` ${C.dim}[Enter] generate  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Kill mode ──
    if (this._inputMode === "kill") {
      lines.push("");
      lines.push(` ${C.red}${C.bold}\u26a1 Kill Worker${C.reset}  ${C.dim}Select worker to kill (cancels its job; Retry runs it again):${C.reset}`);
      let idx = 1;
      const killJobIds = this._visibleKillJobIds();
      for (const jobId of killJobIds) {
        const w = this.workers.get(jobId);
        if (!w) continue;
        const elapsed = ((Date.now() - w.startTime) / 1000).toFixed(0);
        const wiRef = w.workItemId ? `${C.blue}WI#${w.workItemId}${C.reset}` : `${C.dim}#${jobId}${C.reset}`;
        lines.push(` ${C.red}${C.bold}${idx}${C.reset} ${this._roleTag(w.role)} ${wiRef} ${w.activity || w.role} ${C.dim}${elapsed}s${C.reset}`);
        idx++;
      }
      lines.push("");
      lines.push(` ${C.dim}[1-${killJobIds.length}] kill  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Kill WI mode ──
    if (this._inputMode === "killwi") {
      lines.push("");
      lines.push(` ${C.red}${C.bold}\u2717 Cancel Work Item${C.reset}  ${C.dim}Cancel all jobs and clean up branch:${C.reset}`);
      if (this._killWIList && this._killWIList.length > 0) {
        let idx = 1;
        for (const wi of this._killWIList) {
          const statusTag = `${C.dim}(${wi.status})${C.reset}`;
          lines.push(` ${C.red}${C.bold}${idx}${C.reset} ${C.blue}WI#${wi.id}${C.reset} ${_sanitizeDisplayLine(wi.title).slice(0, width - 25)} ${statusTag}`);
          idx++;
          if (idx > 9) break;
        }
        lines.push("");
        lines.push(` ${C.dim}[1-${Math.min(this._killWIList.length, 9)}] cancel WI  [Esc] back${C.reset}`);
      } else {
        lines.push(` ${C.dim}No active work items${C.reset}`);
        lines.push("");
        lines.push(` ${C.dim}[Esc] back${C.reset}`);
      }
      return lines;
    }

    // ── Skip job mode ──
    if (this._inputMode === "skip") {
      lines.push("");
      lines.push(` ${C.yellow}${C.bold}\u23ed Skip Task${C.reset}  ${C.dim}Mark as succeeded (unblocks downstream):${C.reset}`);
      if (this._skipJobList && this._skipJobList.length > 0) {
        let idx = 1;
        for (const j of this._skipJobList) {
          const statusTag = `${C.dim}(${j.status})${C.reset}`;
          const wiRef = `${C.blue}WI#${j.work_item_id}${C.reset}`;
          lines.push(` ${C.yellow}${C.bold}${idx}${C.reset} ${wiRef} ${C.dim}#${j.id}${C.reset} ${jobLabel(j.job_type, j.title).slice(0, width - 30)} ${statusTag}`);
          idx++;
          if (idx > 9) break;
        }
        lines.push("");
        lines.push(` ${C.dim}[1-${Math.min(this._skipJobList.length, 9)}] skip  [Esc] back${C.reset}`);
      } else {
        lines.push(` ${C.dim}No skippable tasks${C.reset}`);
        lines.push("");
        lines.push(` ${C.dim}[Esc] back${C.reset}`);
      }
      return lines;
    }

    // ── Nudge select mode ──
    if (this._inputMode === "nudge_select") {
      lines.push("");
      lines.push(` ${C.cyan}${C.bold}\u270e Nudge${C.reset}  ${C.dim}Select running job to redirect:${C.reset}`);
      let idx = 1;
      const nudgeJobIds = this._visibleNudgeJobIds();
      for (const jobId of nudgeJobIds) {
        const w = this.workers.get(jobId);
        if (!w) continue;
        const elapsed = ((Date.now() - w.startTime) / 1000).toFixed(0);
        const wiRef = w.workItemId ? `${C.blue}WI#${w.workItemId}${C.reset}` : `${C.dim}#${jobId}${C.reset}`;
        lines.push(` ${C.cyan}${C.bold}${idx}${C.reset} ${this._roleTag(w.role)} ${wiRef} ${w.activity || w.role} ${C.dim}${elapsed}s${C.reset}`);
        idx++;
      }
      lines.push("");
      lines.push(` ${C.dim}[1-${nudgeJobIds.length}] select  [Esc] cancel${C.reset}`);
      return lines;
    }

    // ── Nudge text mode ──
    if (this._inputMode === "nudge_text") {
      lines.push("");
      lines.push(` ${C.cyan}${C.bold}\u270e Nudge ${this._nudgeAgentCallId ? `child call #${this._nudgeAgentCallId}` : `job #${this._nudgeJobId}`}${C.reset}  ${C.dim}What should it do instead?${C.reset}`);
      lines.push("");
      const cursor = this._spinIdx % 2 === 0 ? "\u2588" : "\u258c";
      const maxBuf = width - 5;
      const displayBuf = this._inputBuf.length > maxBuf
        ? "\u2026" + this._inputBuf.slice(-(maxBuf - 1))
        : this._inputBuf;
      lines.push(` ${C.cyan}>${C.reset} ${displayBuf}${cursor}`);
      lines.push("");
      lines.push(` ${C.dim}[Enter] queue nudge  [Esc] cancel${C.reset}`);
      return lines;
    }

    if (this._inputMode === "question" && this._activeQ) {
      return questionModalLines(this, width, Math.min(maxRows, this.rows - 2));
    }

    if (this._questionQueue.length > 0) {
      lines.push(` ${C.yellow}[q] questions (${this._questionQueue.length})${C.reset}   ${this._buildHints()}`);
      return lines;
    }

    // ── Default: hints ──
    lines.push(` ${this._buildHints()}`);
    return lines;
  }



  _buildHints() {
    // Hints split into two zones separated by a dim divider:
    //   left  = input / inspection  (cyan + magenta keys)
    //   right = control / destruction (yellow + red keys, then quit)
    // Each hint colors the key letter in its action's semantic color and
    // leaves the label dim so the key reads at a glance.
    const hint = (key, label, keyColor) => `${keyColor}[${key}]${C.reset}${C.dim} ${label}${C.reset}`;
    const input = [];
    const inspect = [];
    const control = [];

    if (this.onInject) input.push(hint("i", "inject", C.cyan));
    if (this.onSessionCommand) input.push(hint("u", "session", C.cyan));
    if (this.onAsk) input.push(hint("?", "ask", C.cyan));
    if (this.onImage) input.push(hint("g", "image", C.magenta));

    if (this.onReviewPending) inspect.push(hint("r", "review", C.magenta));
    // Unlocked by merged work waiting to be pushed; absent otherwise.
    if (this.onDeployPending && this.deployAvailable?.() === true) inspect.push(hint("y", "deploy", C.green));

    // View switching has a persistent tab row in the content pane. Selected-
    // agent actions also have stable slots in Agent View, so do not duplicate
    // either set in this global footer where conditional entries make every
    // neighboring control jump as state changes.
    if (this._rightMode !== "monitor" && this.onNudge && this.workers.size > 0) control.push(hint("n", "nudge", C.yellow));
    if (this.onSkipJob) control.push(hint("s", "skip task", C.yellow));
    if (this._rightMode !== "monitor" && this.onKill && this.workers.size > 0) control.push(hint("k", "kill", C.red));
    if (this.onKillWI) control.push(hint("x", "cancel WI", C.red));
    // A shared run does not end the session: Ctrl+C goes back to its console,
    // or to the shell when the run was started from one.
    control.push(hint("Ctrl+C", !this.sharedRun ? "quit" : this.sharedRunFromConsole === false ? "stop run" : "session console", C.red));

    const left = [...input, ...inspect].join("  ");
    const right = control.join("  ");
    const divider = (left && right) ? `  ${C.dim}│${C.reset}  ` : "";
    return `${left}${divider}${right}`;
  }
}
