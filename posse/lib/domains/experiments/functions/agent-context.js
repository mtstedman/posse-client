import { lineChangeHunks } from "../../../shared/format/functions/line-diff.js";
import { iterationsUsed } from './sweeps.js';
import { fileDigest } from "./snapshots.js";
import { EXPERIMENT_SOURCE_LIMITS as L } from "../../../catalog/experiment-runner.js";

const brief = (value, limit) => String(value || "").replace(/\s+/g, " ").slice(0, limit);

// Column names occur once per table; raw evidence remains in the owner store.
// Which declared groups a measured candidate moved against the version it was built on, over the cases
// agents may study: largest total effect first. A candidate that helped one group and hurt another shows both.
export function groupMoves(campaign, row, limit = 6) {
  if (!row.groups || !campaign.starting_baseline?.groups) return null;
  const parent = row.parent_snapshot === campaign.starting_baseline.snapshot_digest ? campaign.starting_baseline.groups
    : campaign.iterations.find(item => item.decision?.value === "accept" && item.snapshot_digest === row.parent_snapshot)?.groups;
  if (!parent) return null;
  const moves = row.groups.rows.flatMap(([group, , cases, , value]) => {
    const before = parent.rows.find(item => item[0] === group)?.[4];
    return cases > 0 && typeof value === "number" && typeof before === "number" && Math.abs(value - before) > 1e-9 ? [{ group, cases, change: Number((value - before).toPrecision(3)) }] : [];
  }).sort((a, b) => Math.abs(b.change) * b.cases - Math.abs(a.change) * a.cases);
  const side = sign => moves.filter(move => Math.sign(move.change) === sign).slice(0, limit).map(move => `${move.group} ${move.change > 0 ? "+" : ""}${move.change} (${move.cases} cases)`);
  return moves.length ? { helped: side(1), hurt: side(-1) } : null;
}

export function decisionTables(campaign, limit = 8) {
  const metrics = campaign.plan.metrics.map(metric => metric.id);
  // Per group, so a rejected candidate's useful part is not lost with its harmful part.
  const grouped = !!campaign.starting_baseline?.groups;
  const table = (decision, reason) => {
    const all = campaign.iterations.filter(row => row.decision?.value === decision);
    const selected = all.slice(-limit);
    return { columns: ["iteration", "change", ...metrics, ...(reason ? ["reason"] : []), ...(grouped ? ["groups_helped", "groups_hurt"] : [])],
      rows: selected.map(row => [row.number, brief(row.hypothesis, 240), ...metrics.map(id => row.metrics?.[id] ?? null),
        ...(reason ? [brief(row.decision.reason || row.assessment?.reason, 240)] : []), ...(grouped ? [groupMoves(campaign, row)?.helped ?? [], groupMoves(campaign, row)?.hurt ?? []] : [])]), omitted: all.length - selected.length,
      ...(grouped ? { groups_note: "groups_helped and groups_hurt: mean score change per declared group over the cases you may study, against the version the candidate was built on. A rejected candidate that helped a group holds a part worth keeping; one that hurt a group shows what to leave out." } : {}) };
  };
  return { accepted: table("accept", false), rejected: table("reject", true) };
}

export function fileInventory(plan, files) {
  return { columns: ["path", "mode", "bytes", "sha256"], rows: plan.files.map(file => [file.path, file.mode, Buffer.byteLength(files[file.path]), fileDigest(files[file.path])]) };
}

export function editableFiles(plan, files, maxBytes = 24000) {
  const result = {}; let bytes = 0;
  for (const file of plan.files.filter(file => file.mode !== "read")) {
    const size = Buffer.byteLength(files[file.path]);
    if (bytes + size <= maxBytes) { result[file.path] = files[file.path]; bytes += size; }
  }
  return result;
}

// Send complete replacement hunks, never the unchanged span between edits.
// Oversized hunks keep exact coordinates for scoped reads instead of clipped code.
export function changeSummary(before, changes, maxBytes = 16000) {
  let remaining = maxBytes;
  return Object.entries(changes).filter(([file, after]) => before[file] !== after).flatMap(([file, after]) => {
    const prior = before[file] || "";
    const identity = { path: file, before_sha256: fileDigest(prior), after_sha256: fileDigest(after) };
    const hunks = lineChangeHunks(prior, after) || [{ before_start_line: 1, start_line: 1,
      removed_lines: prior.split("\n").length, added_lines: after.split("\n").length,
      removed: prior, added: after }];
    return hunks.map(hunk => {
      const bytes = Buffer.byteLength(JSON.stringify([hunk.removed, hunk.added]));
      const complete = bytes <= remaining;
      if (complete) remaining -= bytes;
      return { ...identity, ...hunk,
        removed: complete ? hunk.removed : "", added: complete ? hunk.added : "", truncated: !complete };
    });
  });
}

export function reviewSourceTargets(changes) {
  const targets = [];
  for (const change of changes) {
    const start = Math.max(1, change.start_line - 3);
    const end = change.start_line + Math.max(1, change.added_lines) + 2;
    const previous = targets.at(-1);
    if (previous?.path === change.path && start <= previous.start_line + previous.line_count
      && end - previous.start_line < 200) previous.line_count = Math.max(previous.line_count, end - previous.start_line + 1);
    else targets.push({ path: change.path, start_line: start, line_count: Math.min(200, end - start + 1) });
  }
  return targets;
}

export function fileExcerpt(files, { path, start_line = 1, line_count = 120 }, maxBytes = L.contextBytes) {
  if (!Object.hasOwn(files, path)) throw new Error("File is outside the declared payload.");
  const lines = files[path].split("\n"); const content = lines.slice(start_line - 1, start_line - 1 + line_count).join("\n");
  const result = { path, sha256: fileDigest(files[path]), start_line, total_lines: lines.length, content, content_bytes: Buffer.byteLength(content), truncated: false };
  return actionSummary({ action: "test.read", result: sourceContent(result, content) }, maxBytes).result;
}

// Prefer complete lines when fitting a read. A huge first line may only fit
// partially: report that line as the continuation, never silently skip its tail.
function sourceContent(result, prefix) {
  const cut = prefix.length < result.content.length;
  const ranged = Number.isInteger(result.start_line) && Number.isInteger(result.total_lines);
  let partial = result.partial_line || false;
  if (cut) {
    if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
    if (ranged) {
      const newline = prefix.lastIndexOf("\n");
      partial = newline < 0 && prefix.length > 0;
      if (newline >= 0) prefix = prefix.slice(0, newline);
    }
  }
  const value = { ...result, content: prefix, returned_bytes: Buffer.byteLength(prefix), truncated: !!result.truncated || cut };
  if (ranged) {
    const count = prefix.length || (!value.truncated && result.start_line <= result.total_lines) ? prefix.split("\n").length : 0;
    value.end_line = count ? result.start_line + count - 1 : null;
    value.partial_line = partial;
    const next = count ? (partial ? value.end_line : value.end_line + 1) : result.start_line;
    value.next_line = next <= result.total_lines ? next : null;
  }
  return value;
}

export function checkSummary(verification) {
  if (!verification) return null;
  return { ok: verification.ok, digest: verification.digest, tree_changed: verification.tree_changed,
    results: verification.results.map((result, index) => ({ check: index, ok: result.ok, code: result.code, stopped: result.stopped,
      ...(!result.ok ? { diagnostic: result.output.slice(-2000) } : {}) })) };
}

export function recordContextUsage(record, role, request) {
  record.context_usage ||= {};
  const usage = record.context_usage[role] ||= { calls: 0, request_bytes: 0, peak_request_bytes: 0, input_tokens: 0, output_tokens: 0 };
  const bytes = Buffer.byteLength(JSON.stringify(request)); usage.calls++; usage.request_bytes += bytes; usage.peak_request_bytes = Math.max(usage.peak_request_bytes, bytes);
}

export function recordContextTokens(record, role, stats) {
  const usage = record.context_usage?.[role]; if (!usage) return;
  usage.input_tokens += stats.inputTokens; usage.output_tokens += stats.outputTokens;
  if (Number.isFinite(stats.cachedInputTokens) && stats.cachedInputTokens >= 0) usage.cached_input_tokens = (usage.cached_input_tokens || 0) + stats.cachedInputTokens;
}

// Runtime bookkeeping and source digests remain with the owner. Agents get
// the constraints that affect their edit, plus compact measured findings.
export function agentPlan(plan, targets = []) {
  return { objective: plan.objective, entrypoint: plan.entrypoint, runtime: plan.runtime,
    files: plan.files.filter(file => file.mode !== "read" || targets.some(target => target.path === file.path) || file.path === plan.entrypoint).map(({ path, mode, instructions }) => ({ path, mode, instructions })),
    metrics: plan.metrics, acceptance: plan.acceptance };
}
export function actionSummary(previous, maxBytes = 12000) {
  if (!previous) return null;
  const result = previous.result;
  const summary = { action: previous.action, ...(previous.error ? { error: brief(previous.error, 1000) } : {}),
    ...(previous.arguments && ["test.read", "test.search"].includes(previous.action) ? { request: previous.arguments } : {}),
    ...(previous.action === "test.lookup_batch" ? { request: { operations: previous.arguments?.requests?.length || 0 } } : {}),
    ...(result && Object.hasOwn(result, 'staged') ? { staged: result.staged, reason: brief(result.reason || result.review, 600) } : {}),
    ...(result?.advice ? { advice: brief(result.advice, 2000) } : {}) };
  if (previous.action === "test.lookup_batch" && result) summary.result = boundedLookupBatch(result.items, Math.min(L.contextBytes, maxBytes - 200));
  else if (previous.action === "test.files" && result?.rows) {
    summary.result = { columns: result.columns, rows: [...result.rows], omitted: 0, truncated: false };
    while (Buffer.byteLength(JSON.stringify(summary)) > maxBytes && summary.result.rows.length) {
      summary.result.rows.pop(); summary.result.omitted++; summary.result.truncated = true;
    }
  } else if (previous.action === "test.search" && result) {
    summary.result = { ...result, rows: [...result.rows] };
    while (Buffer.byteLength(JSON.stringify(summary)) > maxBytes && summary.result.rows.length) {
      summary.result.rows.pop(); summary.result.omitted++; summary.result.truncated = true;
      summary.result.next_offset = (previous.arguments?.offset || 0) + summary.result.rows.length;
    }
  } else if (previous.action === "test.read" && result) {
    summary.result = { ...result };
    if (Buffer.byteLength(JSON.stringify(summary)) > maxBytes) {
      const original = { ...result, content_bytes: result.content_bytes ?? Buffer.byteLength(result.content || "") };
      let low = 0, high = (result.content || "").length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        summary.result = sourceContent(original, result.content.slice(0, middle));
        if (Buffer.byteLength(JSON.stringify(summary)) <= maxBytes) low = middle; else high = middle - 1;
      }
      summary.result = sourceContent(original, result.content.slice(0, low));
    }
  }
  return summary;
}

// Complete small results release their unused allowance to larger results.
// Nothing is clipped when the full packet fits; framing counts toward the cap.
function fitPacket(items, maxBytes, wrap, bound) {
  const full = wrap(items);
  if (Buffer.byteLength(JSON.stringify(full)) <= maxBytes) return full;
  let remaining = maxBytes - Buffer.byteLength(JSON.stringify(wrap([]))) - Math.max(0, items.length - 1);
  const ordered = items.map((item, index) => ({ index, bytes: Buffer.byteLength(JSON.stringify(item)) })).sort((a, b) => a.bytes - b.bytes);
  const allowances = [];
  for (const [position, item] of ordered.entries()) {
    const allowance = Math.min(item.bytes, Math.floor(remaining / (items.length - position)));
    allowances[item.index] = allowance; remaining -= allowance;
  }
  const fitted = wrap(items.map((item, index) => {
    if (Buffer.byteLength(JSON.stringify(item)) <= allowances[index]) return item;
    const result = bound(item, allowances[index]);
    if (Buffer.byteLength(JSON.stringify(result)) <= allowances[index]) return result;
    const omitted = { index: item.index ?? item.batch_index ?? index, truncated: true, error: "Metadata omitted; request this lookup individually." };
    if (Buffer.byteLength(JSON.stringify(omitted)) > allowances[index]) throw new Error("Source packet metadata exceeds its byte budget.");
    return omitted;
  }));
  if (Buffer.byteLength(JSON.stringify(fitted)) > maxBytes) throw new Error("Source packet exceeds its byte budget.");
  return fitted;
}

export function boundedLookupBatch(items, maxBytes = L.contextBytes) {
  const complete = items.map((item, index) => ({ index, action: item.action, ...(item.request ? { request: item.request } : {}),
    ...(item.error ? { error: brief(item.error, 200) } : { result: item.result }),
    ...(item.request_omitted ? { request_omitted: true } : {}), ...(item.truncated ? { truncated: true } : {}) }));
  return fitPacket(complete, maxBytes, rows => ({ items: rows, byte_limit: maxBytes }), (item, allowance) => {
    const result = actionSummary({ action: item.action, arguments: item.request, result: item.result, error: item.error }, allowance - 64);
    return Buffer.byteLength(JSON.stringify(result)) <= allowance - 64 ? { index: item.index, ...result, ...(item.request_omitted ? { request_omitted: true } : {}), ...(item.truncated ? { truncated: true } : {}) }
      : { index: item.index, action: item.action, request: { version: item.request?.version }, request_omitted: true,
        error: "Request/result metadata exceeds the shared allowance; request this item individually.", truncated: true };
  });
}

// Retain useful reads, not a transcript. The latest action and the small working
// window share one serialized byte allowance, including JSON escaping/UTF-8.
export function coordinatorActions(previous, reads, inventory, overview) {
  const recent = reads.filter(item => item !== previous).slice(-3);
  const context = { ...(inventory ? { inventory } : {}), ...(overview ? { source_overview: overview } : {}), last_action: null, recent_reads: [], omitted_reads: 0 };
  const bytes = () => Buffer.byteLength(JSON.stringify(context));
  // Spend the available window on the latest lookup before older prefetch.
  // There is no second fixed 8 KiB cap on a freshly returned batch.
  context.last_action = actionSummary(previous, L.contextBytes - bytes() - 32);
  for (const item of recent.reverse()) {
    const spare = L.contextBytes - bytes() - 32;
    if (spare < 512) { context.omitted_reads++; continue; }
    const summary = actionSummary(item, spare);
    if (Buffer.byteLength(JSON.stringify(summary)) <= spare) context.recent_reads.unshift(summary);
    else context.omitted_reads++;
  }
  if (bytes() > L.contextBytes) throw new Error("Coordinator source packet exceeds its byte budget.");
  return context;
}

// Apply exact replacements in order. A failure names every edit that did not
// match once, so the writer can correct it without rediscovering the source.
export function applyPatchEdits(working, edits) {
  const changes = {}, failed = [];
  for (const [index, edit] of edits.entries()) {
    const source = changes[edit.path] ?? working[edit.path];
    if (edit.before === "" && source === "") { changes[edit.path] = edit.after; continue; }
    const matches = typeof source !== "string" || edit.before === "" ? 0 : source.split(edit.before).length - 1;
    if (matches === 1) { changes[edit.path] = source.replace(edit.before, () => edit.after); continue; }
    const squeeze = text => text.replace(/\s+/g, " ").trim();
    failed.push({ edit: index, path: edit.path, before: edit.before.slice(0, 400), problem: typeof source !== "string" ? "The file is not in the declared payload."
      : edit.before === "" ? "An empty before string only fills an empty file."
      : matches > 1 ? `The before string matches ${matches} places; include more surrounding lines.`
      : squeeze(edit.before) && squeeze(source).includes(squeeze(edit.before)) ? "The before string differs from the source only in whitespace or line breaks."
      : "The before string does not occur in the edit-base file." });
  }
  if (failed.length) throw Object.assign(new Error("Patch must match the edit-base file exactly once."), { patch: failed });
  return changes;
}

export function validateEditTargets(plan, files, targets = []) {
  if (targets.length && !targets.some(target => plan.files.some(file => file.path === target.path && file.mode !== "read")))
    throw new Error("Source targets must include a declared editable file; read-only dependencies may accompany it.");
  for (const target of targets) {
    const file = plan.files.find(file => file.path === target.path);
    if (!file) throw new Error("Source targets must reference declared payload files.");
    if (fileDigest(files[target.path]) !== target.sha256) throw new Error("Edit target digest is stale; search or read the accepted snapshot again.");
    if (target.start_line > files[target.path].split("\n").length) throw new Error("Edit target range is outside the accepted file.");
  }
  return targets;
}

// Every improvement pass sees the measured baseline and all run outcomes. Reuse
// identical profiles, so unchanged field results occupy one numeric row set.
export function agentFindings(c, role = "coordinator") {
  const ids = c.plan.metrics.map(metric => metric.id);
  const profiles = [], seen = new Map(), fieldProfiles = [], fieldSeen = new Map();
  const rounded = value => typeof value === "number" ? Number(value.toPrecision(6)) : value;
  const profile = record => {
    if (!record?.metrics) return null;
    let fields;
    if (record.field_summary) {
      const rows = record.field_summary.rows.map(row => row.map(rounded)), fieldKey = JSON.stringify(rows);
      if (!fieldSeen.has(fieldKey)) { fieldSeen.set(fieldKey, fieldProfiles.length); fieldProfiles.push(rows); }
      fields = fieldSeen.get(fieldKey);
    }
    const value = { metrics: ids.map(id => rounded(record.metrics[id] ?? null)), ...(fields !== undefined ? { fields } : {}) };
    const key = JSON.stringify(value);
    if (!seen.has(key)) { seen.set(key, profiles.length); profiles.push(value); }
    return seen.get(key);
  };
  const baseline = profile(c.starting_baseline), accepted = profile(c.current_baseline);
  const rows = c.iterations.map(row => [row.number, row.status, row.decision?.value ?? null, profile(row),
    brief(row.failure_reason || row.assessment?.reason, 120) || null]);
  const fieldColumns = c.starting_baseline.field_summary?.columns || c.iterations.find(row => row.field_summary)?.field_summary.columns;
  const result = {
    baseline_status: baseline === null ? "not_measured" : "measured",
    metrics: { columns: ["id", "direction", "aggregation", "role", "target"],
      rows: c.plan.metrics.map(m => [m.id, m.direction, m.aggregation, m.role, m.target ?? null]) },
    results: { metric_columns: ids, ...(fieldColumns ? { field_columns: fieldColumns, field_profiles: fieldProfiles } : {}), profiles,
      starting_baseline: baseline, accepted_baseline: accepted,
      runs: { columns: ["iteration", "status", "decision", "profile", "reason"], rows } },
  };
  if (role !== "coordinator") return result;
  const latest = c.iterations.at(-1);
  return { ...result, state: c.state, iterations_remaining: c.plan.max_iterations - iterationsUsed(c),
    latest_decision: latest ? { iteration: latest.number, decision: latest.decision?.value ?? null, reason: latest.assessment?.reason ?? latest.failure_reason ?? null,
      utility_gain: latest.assessment?.tradeoff?.utility_gain ?? null } : null };
}

export function rememberSourceRead(history, entry) {
  // Latest role notes already have their own context field. Repeating old notes
  // inside each retained request displaces actual source and can retain stale facts.
  if (entry.request && Object.hasOwn(entry.request, "notes")) {
    const { notes: _notes, ...request } = entry.request;
    entry = { ...entry, request };
  }
  if (entry.source_reuse) history.reuse = { path: entry.path, version: entry.version, start_line: entry.start_line, ...entry.source_reuse };
  // A blocked duplicate adds no evidence and must not evict a dependency or
  // consume the fresh-result allowance merely by being requested again.
  if (entry.source_reuse?.blocked) return;
  // Only the latest successful preview's pixels survive. Its replaced receipts
  // must not displace source or imply that older images are still attached.
  // A failed image request has no marker and preserves the previous success.
  if (entry.image_preview) history.entries = history.entries.filter(value => !value.image_preview);
  // Deduplication must use the bytes the next decision can actually see, not
  // the larger raw read that sourcePacket would otherwise trim afterwards.
  const bounded = value => value.tool === "test.read" && typeof value.content === "string" ? sourcePacket({ entries: [value], omitted: 0 }).requested_source[0] : value;
  entry = bounded(entry);
  history.entries = history.entries.map(bounded);
  const key = value => JSON.stringify([value.tool, value.request, value.request_omitted ? value.batch_index : null]);
  let retained = entry;
  history.entries = history.entries.flatMap(value => {
    const sameSource = retained.tool === "test.read" && value.tool === "test.read" && retained.sha256 && value.sha256 === retained.sha256 && value.path === retained.path && value.version === retained.version;
    if (sameSource) {
      const covers = (outer, inner) => outer.start_line <= inner.start_line && inner.start_line <= outer.start_line + outer.content.split("\n").length - 1
        && outer.content.split("\n").slice(inner.start_line - outer.start_line).join("\n").startsWith(inner.content);
      if (covers(value, retained)) { retained = value; return []; }
      if (covers(retained, value)) return [];
      // Keep the older uncovered tails, not a second copy of overlapping lines.
      // A partial last line cannot subtract the complete line in another read.
      const lines = retained.content.split('\n');
      if (retained.partial_line) lines.pop();
      return lines.length ? uncoveredSource(value, [{ ...retained, content: lines.join('\n') }]) : [value];
    }
    return key(value) !== key(entry) ? [value] : [];
  });
  history.entries.push(retained);
  history.fresh = Math.min(history.entries.length, (history.fresh || 0) + 1);
  // Source retention is bounded by delivered bytes, not an arbitrary count of
  // fragments. Eight small range continuations can otherwise evict a complete
  // dependency even when all of them fit comfortably in the packet.
  const auxiliary = history.entries.filter(value => value.tool !== "test.read");
  if (auxiliary.length > L.history) {
    history.entries.splice(history.entries.indexOf(auxiliary[0]), 1); history.omitted++;
  }
}

// Put source retained from an earlier session on the same snapshot behind the
// new prefetch, so overlaps appear once and the prefetch stays the freshest.
export function carrySource(history, carried) {
  const fresh = history.entries;
  history.entries = carried.map(({ pinned: _pinned, prefetched: _prefetched, source_reuse: _reuse, ...entry }) => entry);
  for (const entry of fresh) rememberSourceRead(history, entry);
  return history;
}

// Accepted source a role read earlier stays valid while that file's bytes are
// unchanged, across iterations and accepted snapshots. Files the plan marks
// preload are added whole, within one shared allowance.
export function carryUnchanged(history, carried, plan, files) {
  const valid = (carried || []).filter(entry => entry.tool === "test.read" && entry.version === "accepted" && typeof entry.content === "string"
    && Object.hasOwn(files, entry.path) && entry.sha256 === fileDigest(files[entry.path]));
  let spent = 0;
  const preloaded = [];
  for (const file of plan.files.filter(item => item.preload && Object.hasOwn(files, item.path))) {
    const request = { path: file.path, version: "accepted", start_line: 1, line_count: files[file.path].split("\n").length };
    const entry = { tool: "test.read", request, version: "accepted", ...fileExcerpt(files, request, L.preloadBytes), preloaded: true };
    const size = Buffer.byteLength(entry.content || "");
    if (entry.truncated || spent + size > L.preloadBytes) continue;
    spent += size; preloaded.push(entry);
  }
  // A preloaded file is whole: an earlier read of it, its own earlier preload included, would be a second copy.
  const whole = new Set(preloaded.map(entry => entry.path));
  return carrySource(history, [...preloaded, ...valid.filter(entry => !whole.has(entry.path))]);
}

// What the role already holds, so it can tell at a glance what not to ask for.
export function heldSource(history) {
  const rows = history.entries.filter(entry => entry.tool === "test.read" && typeof entry.content === "string" && Number.isInteger(entry.start_line))
    .map(entry => [entry.path, entry.version, entry.start_line, entry.end_line ?? entry.start_line + entry.content.split("\n").length - 1]);
  return rows.length ? { columns: ["path", "version", "first_line", "last_line"], rows: rows.slice(0, 32),
    rule: "These lines are already in requested_source. Reading them again returns nothing new and still costs a lookup turn; batch any further lookups into one turn." } : null;
}

export function sourcePacket(history, extra = {}, maxBytes = L.contextBytes) {
  if (history.reuse) extra = { ...extra, source_reuse: history.reuse };
  if (history.pinned?.length) {
    const pins = history.pinned;
    // Reserve a small, complete edit anchor within the existing byte cap. Other
    // source is still bounded, and overlapping lines appear only once.
    const entries = history.entries.flatMap(entry => uncoveredSource(entry, pins));
    const rest = { entries, omitted: history.omitted, fresh: Math.min(history.fresh || 0, entries.length) };
    const reserve = Buffer.byteLength(JSON.stringify(pins)) + 64;
    const packet = sourcePacket(rest, extra, maxBytes - reserve);
    packet.requested_source = [...pins, ...packet.requested_source];
    history.entries = packet.requested_source; history.omitted = rest.omitted; history.fresh = 0;
    if (Buffer.byteLength(JSON.stringify(packet)) > maxBytes) throw new Error("Pinned source exceeds its byte budget.");
    return packet;
  }
  if (Buffer.byteLength(JSON.stringify(extra)) > maxBytes / 4) extra = { metadata_truncated: true,
    last_source_batch: (extra.last_source_batch || []).slice(0, L.batchItems).map((item, index) => ({ index, action: brief(item.action, 32), ok: !!item.ok,
      ...(item.error ? { error: "Error details omitted to fit source budget." } : {}) })) };
  const bounded = (entry, allowance) => {
    if (typeof entry.content === "string") {
      const result = actionSummary({ action: "test.read", result: entry }, allowance).result;
      if (Buffer.byteLength(JSON.stringify(result)) <= allowance) return result;
    }
    if (Array.isArray(entry.rows)) {
      const result = { ...entry, rows: [...entry.rows] };
      while (Buffer.byteLength(JSON.stringify(result)) > allowance && result.rows.length) {
        result.rows.pop(); result.omitted = (result.omitted || 0) + 1; result.truncated = true;
        result.next_offset = (entry.request?.offset || 0) + result.rows.length;
      }
      if (Buffer.byteLength(JSON.stringify(result)) <= allowance) return result;
    }
    return { tool: entry.tool, request: { version: entry.request?.version }, request_omitted: true, batch_index: entry.batch_index,
      truncated: true, error: "Result metadata exceeds the shared allowance; request this item individually." };
  };
  const wrap = entries => ({ requested_source: entries, omitted_source_reads: history.omitted, ...extra });
  let packet;
  const freshCount = Math.min(history.fresh || 0, history.entries.length);
  if (freshCount && freshCount < history.entries.length && Buffer.byteLength(JSON.stringify(wrap(history.entries))) > maxBytes) {
    const fresh = history.entries.slice(-freshCount), older = history.entries.slice(0, -freshCount);
    const freshPacket = fitPacket(fresh, maxBytes - 32, wrap, bounded);
    // Older source may use spare room, but cannot shorten a newly requested span.
    const retained = [];
    for (const entry of older.reverse()) {
      const next = [entry, ...retained, ...freshPacket.requested_source];
      // Keep verified dependencies intact; evict whole reads instead of turning
      // every older read into a shortened prefix that must be fetched again.
      if (Buffer.byteLength(JSON.stringify(wrap(next))) + 32 <= maxBytes) retained.unshift(entry);
      else if (entry.truncated) {
        const spare = maxBytes - Buffer.byteLength(JSON.stringify(wrap([...retained, ...freshPacket.requested_source]))) - 32;
        if (spare >= 512) retained.unshift(bounded(entry, spare));
        else history.omitted++;
      } else history.omitted++;
    }
    packet = wrap([...retained, ...freshPacket.requested_source]);
  } else packet = fitPacket(history.entries, maxBytes, wrap, bounded);
  if (Buffer.byteLength(JSON.stringify(packet)) > maxBytes) throw new Error("Source packet exceeds its byte budget.");
  history.fresh = 0;
  // Future containment decisions must use the spans actually delivered under
  // this aggregate budget, including receipt/wrapper overhead.
  history.entries = packet.requested_source;
  return packet;
}

function uncoveredSource(entry, pins) {
  if (entry.tool !== 'test.read' || typeof entry.content !== 'string') return [entry];
  const matching = pins.filter(pin => pin.path === entry.path && pin.version === entry.version && pin.sha256 === entry.sha256);
  if (!matching.length) return [entry];
  const lines = entry.content.split('\n'), segments = []; let start = null;
  for (let i = 0; i <= lines.length; i++) {
    const covered = i === lines.length || matching.some(pin => {
      const offset = entry.start_line + i - pin.start_line;
      return offset >= 0 && offset < pin.content.split('\n').length && pin.content.split('\n')[offset] === lines[i];
    });
    if (!covered && start === null) start = i;
    if (covered && start !== null) {
      const content = lines.slice(start, i).join('\n'), end = entry.start_line + i - 1;
      segments.push({ ...entry, start_line: entry.start_line + start, end_line: end, content,
        content_bytes: Buffer.byteLength(content), returned_bytes: Buffer.byteLength(content),
        partial_line: !!entry.partial_line && i === lines.length,
        next_line: entry.partial_line && i === lines.length ? end : end < entry.total_lines ? end + 1 : null });
      start = null;
    }
  }
  return segments;
}

export function prefetchSource(plan, files, targets, overview, version = "accepted") {
  const selected = targets.length ? targets : overview.files.filter(file => file.mode !== "read" && file.anchors.length).slice(0, 3)
    .map(file => ({ path: file.path, start_line: file.anchors[0][2], line_count: Math.max(20, file.anchors[0][3]) }));
  const history = { entries: [], omitted: 0 };
  for (const target of selected.slice(0, L.targets)) {
    const tiny = Buffer.byteLength(files[target.path]) <= 1000;
    const enclosing = (overview.files.find(file => file.path === target.path)?.anchors || [])
      .filter(row => ["function", "method", "constructor"].includes(row[1]) && row[2] <= target.start_line
        && row[4] >= target.start_line + target.line_count - 1 && row[4] - row[2] < 200)
      .sort((a, b) => (a[4] - a[2]) - (b[4] - b[2]))[0];
    const request = { path: target.path, version, start_line: tiny ? 1 : enclosing?.[2] ?? target.start_line,
      line_count: tiny ? 200 : enclosing ? enclosing[4] - enclosing[2] + 1 : Math.min(200, target.line_count) };
    const result = fileExcerpt(files, request, L.contextBytes);
    history.entries.push({ tool: "test.read", request, version, ...result, prefetched: true });
  }
  // Prefetch gets at most half the source window, leaving room for requested
  // reads. Exact source remains available through the scoped test.read tool.
  sourcePacket(history, {}, L.contextBytes / 2);
  const pinned = [];
  for (const target of targets) {
    const request = { path: target.path, version, start_line: target.start_line, line_count: Math.min(200, target.line_count) };
    const entry = { tool: 'test.read', request, version, ...fileExcerpt(files, request, L.pinnedBytes), prefetched: true, pinned: true };
    if (!entry.truncated && Buffer.byteLength(JSON.stringify([...pinned, entry])) <= L.pinnedBytes) pinned.push(entry);
  }
  if (pinned.length) history.pinned = pinned;
  return history;
}

export function lookupDiagnostic(role, used, limit, call, result) {
  const calls = call.name === "test.lookup_batch" ? call.arguments.requests : [call];
  const items = calls.map((item, index) => {
    const value = call.name === "test.lookup_batch" ? result?.items?.[index] : { result, error: result?.error };
    return { index, action: item.name, path: item.arguments.path, version: item.arguments.version,
      start_line: item.arguments.start_line, line_count: item.arguments.line_count,
      end_line: value?.result?.end_line, next_line: value?.result?.next_line, partial_line: value?.result?.partial_line,
      truncated: value?.result?.truncated ?? value?.truncated ?? false,
      ...(value?.result?.source_reuse ? { source_reuse: { blocked: value.result.source_reuse.blocked,
        reused_lines: value.result.source_reuse.reused_lines, read_ranges: value.result.source_reuse.read_ranges } } : {}),
      ...(value?.error ? { error: brief(value.error, 160) } : {}) };
  });
  const diagnostic = { role, turns_used: used, turns_remaining: limit - used, limit, action: call.name, operations: calls.length, pending: result === undefined, items, omitted: 0 };
  while (Buffer.byteLength(JSON.stringify(diagnostic)) > 4096 && items.length) { items.pop(); diagnostic.omitted++; }
  return diagnostic;
}
