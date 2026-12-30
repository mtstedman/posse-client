import { CHOICE_COPY } from "../../../../catalog/work-item-interaction-copy.js";
import { questionChoiceDanger } from "../../../../catalog/question-choices.js";
import { C } from "../../../../shared/format/functions/colors.js";
import { _sanitizeDisplayLine, displayColumnWidth, fit, stripAnsi } from "./helpers/formatters.js";

// The prompt and context can contain model output. Preserve intentional line
// breaks but never let terminal controls or styling come from their text.
const clean = value => stripAnsi(_sanitizeDisplayLine(value)).replace(/[\r\u0080-\u009f]/g, "");
const rule = width => C.dim + "─".repeat(width) + C.reset;

function wrap(text, width) {
  const rows = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = clean(raw).trimEnd();
    let part = "", size = 0;
    for (const token of line.match(/\s+|\S+/gu) || []) {
      const length = displayColumnWidth(token);
      if (size && size + length > width) {
        rows.push(part.trimEnd());
        part = ""; size = 0;
        if (!token.trim()) continue;
      }
      if (length <= width) {
        part += token;
        size += length;
        continue;
      }
      for (const char of token) {
        const cells = displayColumnWidth(char);
        if (size && size + cells > width) {
          rows.push(part);
          part = ""; size = 0;
        }
        part += char;
        size += cells;
      }
    }
    rows.push(part.trimEnd());
  }
  return rows;
}

function identity(q) {
  const info = q.promptIdentity || {};
  const wi = info.work_item_id || q.workItemId;
  const chain = Array.isArray(info.retry_chain) ? info.retry_chain.map(entry => "#" + entry.job_id) : [];
  return clean([
    wi && "WI#" + wi, "gate #" + (info.gate_job_id || q.jobId),
    info.original_job_id && "original #" + info.original_job_id,
    info.gate_kind?.replaceAll("_", " "), info.gate_generation && "gen " + info.gate_generation,
    Number.isFinite(info.age_ms) && "age " + Math.floor(info.age_ms / 1000) + "s",
    chain.length > 1 && "chain " + chain.join("→"),
  ].filter(Boolean).join(" · "));
}

// Numbers and submitted values always follow the actual prompt. Metadata
// supplies labels, consequences and risk, never additional actions.
function answerOptions(q) {
  const choices = q.choices || [];
  const details = new Map((q.choiceDetails || []).map(row => [row.choice_id, row]));
  return [...choices, ...(q.inputChoices || [])].map((id, index) => {
    const record = details.get(id);
    const copy = Object.hasOwn(CHOICE_COPY, id) ? CHOICE_COPY[id] : null;
    const label = clean(record?.label || copy?.[0] || id);
    const note = index >= choices.length;
    const danger = record?.danger || questionChoiceDanger(id);
    const destructive = danger === "destructive" || record?.requires_confirmation;
    const title = label + (note ? " with input" : "") + (destructive ? "  ! destructive" : "");
    const description = note ? "Add a note before sending." : clean(record?.consequence || copy?.[1] || "");
    return { title, description, color: destructive ? C.red : danger === "caution" ? C.yellow : C.brightWhite };
  });
}

function questionDocument(q, width) {
  if (q.layout?.width === width && q.layout.index === q.currentIdx) return q.layout;
  const lines = wrap(q.questions[q.currentIdx], width).map(line => C.bold + line + C.reset);
  const context = Array.isArray(q.context) ? q.context.join("\n") : q.context;
  if (context) {
    lines.push("", C.cyan + "Context" + C.reset, ...wrap(context, width));
  }
  const options = answerOptions(q);
  const meta = identity(q);

  const rows = options.map(({ title, color }, i) => {
    const number = i < 9 ? "[" + (i + 1) + "]" : (i + 1) + ".";
    const prefix = number.padEnd(4);
    const chunks = wrap(title, Math.max(2, width - 6));
    return chunks.map((chunk, n) => color + (n ? "    " : prefix) + chunk + C.reset);
  });
  q.layout = { width, index: q.currentIdx, lines, options, rows, meta };
  return q.layout;
}

function choiceMenu(doc, selected, width, budget) {
  const count = doc.options.length;
  const focus = selected ?? 0;
  const rows = [];
  let start = 0, focusedEnd = 0;
  for (let i = 0; i < count; i++) {
    if (i === focus) start = rows.length;
    const active = i === selected;
    for (const [n, line] of doc.rows[i].entries()) {
      rows.push((active ? C.cyan + C.bold + (n ? "  " : "› ") : "  ") + line);
    }
    if (active && doc.options[i].description) {
      rows.push(...wrap(doc.options[i].description, Math.max(2, width - 6)).map(line => "      " + C.dim + line + C.reset));
    }
    if (i === focus) focusedEnd = rows.length;
  }
  const offset = Math.min(start, Math.max(0, rows.length - budget));
  const visible = rows.slice(offset, offset + budget);
  return { visible, overflow: rows.slice(offset + budget, focusedEnd) };
}

export function questionModalLines(display, width, height) {
  const q = display._activeQ;
  const w = Math.max(4, width - 4);
  const doc = questionDocument(q, w);
  const count = doc.options.length;
  const diff = !!q.reviewDiff && display._gateReviewDiffView?.questionId === q.id;
  const queue = display._questionQueue;
  const pending = queue.length > 1 ? "   [Tab] " + (queue.indexOf(q) + 1) + "/" + queue.length + " prompts" : "";
  const header = "Q" + (q.currentIdx + 1) + "/" + q.questions.length;
  const top = ["  " + C.yellow + C.bold + header + C.reset + C.brightWhite + pending + C.reset + "   " + doc.meta];
  if (height >= 10) top.push(rule(width));
  const bottom = [];
  let lines = displayColumnWidth(stripAnsi(top[0])) > width
    ? [...doc.lines, "", ...wrap(doc.meta, w)]
    : doc.lines;
  if (count && !q.choiceInput) {
    const max = Math.max(1, Math.floor((height - top.length - 2) / 2));
    const { visible, overflow } = choiceMenu(doc, q.choiceIndex, w, max);
    // Exceptionally long option text remains readable on short terminals.
    if (overflow.length) lines = [...lines, "", "Option " + ((q.choiceIndex ?? 0) + 1) + " continued", ...overflow];
    const position = (q.choiceIndex == null ? "" : (q.choiceIndex + 1) + "/") + count;
    const diffKey = q.reviewDiff ? (diff ? "[d] close the diff" : "[d] view the diff under review") : "";
    const keys = "[1-" + Math.min(count, 9) + "] send   ↑↓ select   [Enter] confirm   [Esc] later";
    bottom.push("  " + C.cyan + C.bold + "Options  " + position + C.reset + (diffKey ? "   " + C.magenta + diffKey + C.reset : ""));
    bottom.push(...visible.map(line => "  " + line));
    const compact = "1–" + Math.min(count, 9) + " send · ↑↓ Enter · Esc later";
    bottom.push("  " + C.green + (diff ? "↑↓ scroll   [Esc] back" : w >= keys.length ? keys : compact) + C.reset);
  } else {
    const label = q.choiceInput ? clean(q.choiceInput) + ": " : "> ";
    const text = wrap(label + display._inputBuf + "█", w);
    const escape = q.choiceInput ? "back to options" : q.escapeAnswer ? clean(q.escapeLabel || "best judgment") : "skip";
    bottom.push(...text.slice(-Math.min(4, Math.max(1, Math.floor(height / 5)))).map(line => "  " + C.green + line + C.reset));
    bottom.push("  " + C.dim + "[Enter] submit   [Esc] " + escape + C.reset);
  }
  const budget = Math.max(1, height - top.length - bottom.length - 1);
  let body, pageHint = "";
  display._questionClip = null;
  if (diff) {
    body = display._buildGateReviewDiffPane(width, budget).slice(0, budget);
  } else {
    const total = lines.length;
    const page = display._questionPage;
    const requested = page && page.questionId === q.id && page.idx === q.currentIdx ? page.offset : 0;
    const offset = Math.max(0, Math.min(requested, total - budget));
    if (page && page.questionId === q.id && page.idx === q.currentIdx) page.offset = offset;
    body = lines.slice(offset, offset + budget).map(line => "  " + line);
    if (total > budget) {
      display._questionClip = { questionId: q.id, idx: q.currentIdx, pageSize: budget, offset, last: total - budget };
      pageHint = "[PgUp/PgDn] " + (offset + 1) + "–" + (offset + budget) + " of " + total;
    }
  }
  const divider = pageHint
    ? "  " + C.cyan + pageHint + C.reset + "  " + rule(Math.max(0, w - pageHint.length))
    : rule(width);
  return [...top, ...body, divider, ...bottom].slice(-height);
}

// Use the terminal as a modal surface. The underlying panes and their scroll
// positions stay untouched, including when the focused agent has no row.
export function questionFrame(display) {
  const cols = Math.max(2, display.cols);
  const rows = Math.max(3, display.rows);
  const width = Math.max(1, Math.min(cols - 2, 112));
  const margin = " ".repeat(Math.max(0, Math.floor((cols - width - 2) / 2)));
  const lines = display._buildBottomInput(width, { maxRows: rows - 2 });
  const box = [
    C.cyan + "┌" + "─".repeat(width) + "┐" + C.reset,
    ...lines.map(line => C.cyan + "│" + C.reset + fit(line, width) + C.cyan + "│" + C.reset),
    C.cyan + "└" + "─".repeat(width) + "┘" + C.reset,
  ];
  const start = Math.floor((rows - box.length) / 2);
  let frame = "";
  for (let row = 0; row < rows; row++) {
    const line = box[row - start];
    frame += "\x1b[" + (row + 1) + ";1H" + (line ? margin + line : "") + "\x1b[K";
  }
  return frame;
}
