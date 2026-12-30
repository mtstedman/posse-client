import { SourceCoverageOwner, completeSymbolSelectorFingerprint } from "../classes/SourceCoverageOwner.js";
import { CODE_CONTENT_KINDS } from "../../../catalog/source-display.js";
import { splitEditableLines } from "../../../shared/tools/functions/toolkit/structured-read.js";

export function sourceCoverageOwnerForSession(session, bootConfig = session?.bootConfig || {}) {
  return new SourceCoverageOwner({
    cwd: bootConfig.cwd,
    workItemId: bootConfig.workItemId,
    jobId: bootConfig.jobId,
    attemptId: bootConfig.attemptId,
    agentCallId: bootConfig.agentCallId,
    repositoryIdentity: bootConfig?.atlas?.repoId || bootConfig?.atlas?.repoPath || bootConfig.cwd,
  });
}

function parsedMcpTextResult(result) {
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return null;
  const suffixAt = first.text.indexOf("\n\n[");
  const jsonText = suffixAt >= 0 ? first.text.slice(0, suffixAt) : first.text;
  try {
    return {
      first,
      value: JSON.parse(jsonText),
      suffix: suffixAt >= 0 ? first.text.slice(suffixAt) : "",
    };
  } catch { return null; }
}

function replaceMcpTextResult(result, parsed, value) {
  return {
    ...result,
    content: [{ ...parsed.first, text: `${JSON.stringify(value)}${parsed.suffix || ""}` }, ...result.content.slice(1)],
  };
}

function hasUnseenSourceContinuation(data = {}) {
  if (Number(data.returnedFunctionAnchorsOmitted) > 0) return true;
  if (String(data.traversal_ref?.ref || data.traversal_ref || data.continuationRef || "").trim()) return true;
  if (Number(data.continuationWindows) > 0) return true;
  if (Array.isArray(data._continuationWindows) && data._continuationWindows.length > 0) return true;
  if (Array.isArray(data.continuationRanges) && data.continuationRanges.length > 0) return true;
  return false;
}

function exactSourceWindow(fresh, { startLine, endLine }) {
  const sourceLines = splitEditableLines(fresh.source).lines;
  let content = sourceLines.slice(startLine - 1, endLine).join("\n");
  // Interior rows have a real separator too. Without it, a final blank row
  // collapses into the previous row's terminator and loses display/custody.
  if (endLine < sourceLines.length || fresh.source.endsWith("\n")) content += "\n";
  return { startLine, endLine, content };
}

async function suppressCoveredInlineWindows({
  result,
  parsed,
  envelope,
  data,
  coverageOwner,
  toolArgs,
}) {
  const windows = [
    data,
    ...data.additionalWindows.map((window) => ({ ...window, repo_rel_path: data.repo_rel_path })),
  ];
  const preparedWindows = windows.map((window) => {
    const candidate = { ...window };
    const prepared = coverageOwner.prepareData(candidate, toolArgs);
    return prepared ? { ...prepared, candidate } : null;
  });
  // Suppression is only safe when every inline body is an exact slice of the
  // same live file. A malformed or synthesized spill window keeps the native
  // response intact.
  if (preparedWindows.some((prepared) => !prepared)) {
    return { result, admission: null, resolvedChars: 0 };
  }

  let reservation = null;
  const locallyVisibleRanges = [];
  const retainedWindows = [];
  const reusedRanges = [];
  let suppressedLineCount = 0;
  let suppressedChars = 0;
  let resolvedChars = 0;

  for (const prepared of preparedWindows) {
    resolvedChars += prepared.content.length;
    if (!reservation) {
      const gate = await coverageOwner.admitResolvedIntervalOrReserve({
        repoRelativePath: prepared.fresh.relative,
        startLine: prepared.startLine,
        endLine: prepared.endLine,
      });
      if (String(gate?.reason || "").endsWith("_fail_open")) {
        return { result, admission: null, resolvedChars: 0, reservation: gate?.reservation || null };
      }
      reservation = gate?.reservation || null;
    }

    const plan = coverageOwner.resolvedIntervalPlan({
      repoRelativePath: prepared.fresh.relative,
      startLine: prepared.startLine,
      endLine: prepared.endLine,
      additionalCoveredRanges: locallyVisibleRanges,
    });
    if ((!plan?.covered && !plan?.partial)
      || (toolArgs.autoFill !== false && plan?.partial && plan.uncoveredRanges?.length > 1)) {
      // Keep this already-bounded source window coherent. Never bridge gaps
      // between separate executor windows or fetch additional source.
      retainedWindows.push(exactSourceWindow(prepared.fresh, prepared));
    } else {
      const uncovered = plan.uncoveredRanges || [];
      const retained = uncovered.map((range) => exactSourceWindow(prepared.fresh, range));
      retainedWindows.push(...retained);
      const retainedChars = retained.reduce((total, window) => total + window.content.length, 0);
      suppressedChars += Math.max(0, prepared.content.length - retainedChars);
      suppressedLineCount += Math.max(0, Number(plan.coveredLines) || 0);
      reusedRanges.push(...(plan.coveredRanges || []));
    }
    // A later inline window shares this same response boundary. Everything in
    // the resolved interval is now either retained here or backed by durable
    // current-attempt evidence, so it can participate in the local range union.
    locallyVisibleRanges.push({ startLine: prepared.startLine, endLine: prepared.endLine });
  }

  if (suppressedLineCount === 0) {
    return { result, admission: null, resolvedChars: 0, reservation };
  }

  const firstPrepared = preparedWindows[0];
  const admission = {
    covered: retainedWindows.length === 0,
    partial: retainedWindows.length > 0,
    reason: retainedWindows.length === 0 ? "covered_interval_union" : "overlapping_interval",
    repoRelativePath: firstPrepared.fresh.relative,
    requestedStartLine: Math.min(...preparedWindows.map((prepared) => prepared.startLine)),
    requestedEndLine: Math.max(...preparedWindows.map((prepared) => prepared.endLine)),
    coveredLines: suppressedLineCount,
    coveredRanges: reusedRanges,
    fresh: firstPrepared.fresh,
    reservation,
  };
  const requestedRanges = preparedWindows.map(({ startLine, endLine }) => ({ startLine, endLine }));
  const reuseNotice = `SOURCE_RANGE_REUSE: Omitted ${suppressedLineCount} already-visible lines from inline source windows in ${firstPrepared.fresh.relative}; this response contains only the uncovered ranges. Reuse cited evidence refs for omitted ranges and do not reread them.`;

  if (retainedWindows.length > 0) {
    const [primary, ...additionalWindows] = retainedWindows;
    const compactData = {
      ...data,
      ...primary,
      additionalWindows,
      source_deduplicated: true,
      requestedRanges,
      reusedLineCount: suppressedLineCount,
      reusedRanges,
    };
    delete compactData.contentSha256;
    delete compactData.sourceVersion;
    delete compactData.repositoryIdentity;
    const compactEnvelope = envelope?.data && typeof envelope.data === "object"
      ? { ...envelope, data: compactData }
      : compactData;
    return {
      result: replaceMcpTextResult(result, parsed, compactEnvelope),
      admission,
      payload: compactEnvelope,
      resolvedChars,
      suppressedChars,
      selectorAliased: false,
      reservation,
      reuseNotice,
    };
  }

  admission.result = {
    status: "covered",
    executed: false,
    coverage_scope: "current_attempt",
    repo_rel_path: firstPrepared.fresh.relative,
    startLine: admission.requestedStartLine,
    endLine: admission.requestedEndLine,
    requested_ranges: requestedRanges,
    coverage_ranges: reusedRanges,
  };
  const compact = {
    ...admission.result,
    executed: true,
    source_suppressed: true,
    ...resolvedSelectionMetadata(data),
  };
  return {
    result: replaceMcpTextResult(result, parsed, compact),
    admission,
    payload: compact,
    resolvedChars,
    suppressedChars,
    selectorAliased: false,
    reservation,
    reuseNotice,
  };
}

function resolvedSelectionMetadata(data = {}) {
  const metadata = {};
  for (const key of [
    "identifiersFound",
    "identifiersReturned",
    "identifiersMissing",
    "identifiersOmitted",
    "truncated",
    "selectionBounded",
    "outputTruncated",
  ]) {
    if (Object.hasOwn(data, key)) metadata[key] = data[key];
  }
  return metadata;
}

// A selector fingerprint can miss reuse when two different selectors resolve
// to the same already-delivered source interval. Native execution is still
// required to resolve that interval; this admission runs before model ingress
// and suppresses covered lines only from a byte-verified, continuation-free
// source slice. Any uncovered subranges remain exact on-disk source windows.
export async function suppressCoveredSourceInterval(result, coverageOwner, toolArgs = {}, {
  toolName = "code.window",
} = {}) {
  if (toolName !== "code.window" || !coverageOwner) {
    return { result, admission: null, resolvedChars: 0 };
  }
  const parsed = parsedMcpTextResult(result);
  if (!parsed) return { result, admission: null, resolvedChars: 0 };
  const envelope = parsed.value;
  const data = envelope?.data && typeof envelope.data === "object" ? envelope.data : envelope;
  if (
    !data
    || typeof data !== "object"
    || data.status === "covered"
    || typeof data.content !== "string"
    || !data.content
    || hasUnseenSourceContinuation(data)
  ) {
    return { result, admission: null, resolvedChars: 0 };
  }

  if (Array.isArray(data.additionalWindows) && data.additionalWindows.length > 0) {
    return suppressCoveredInlineWindows({
      result,
      parsed,
      envelope,
      data,
      coverageOwner,
      toolArgs,
    });
  }

  // Besides resolving line bounds, prepareData proves that the returned body
  // is one byte-exact on-disk slice. Stitched and clipped/malformed payloads
  // therefore fail open and retain the native response.
  const prepared = coverageOwner.prepareData(data, toolArgs);
  if (!prepared) return { result, admission: null, resolvedChars: 0 };
  const admission = await coverageOwner.admitResolvedIntervalOrReserve({
    repoRelativePath: prepared.fresh.relative,
    startLine: prepared.startLine,
    endLine: prepared.endLine,
  });
  if (!admission?.covered && !admission?.partial) {
    return { result, admission: null, resolvedChars: 0, reservation: admission?.reservation || null };
  }

  if (toolArgs.autoFill !== false && admission.partial && admission.uncoveredRanges?.length > 1) {
    return { result, admission: null, resolvedChars: prepared.content.length, reservation: admission.reservation };
  }

  if (admission.partial) {
    const [primary, ...additional] = admission.uncoveredRanges
      .map((range) => exactSourceWindow(admission.fresh, range));
    const compactData = {
      ...data,
      ...primary,
      additionalWindows: additional,
      source_deduplicated: true,
      requestedStartLine: prepared.startLine,
      requestedEndLine: prepared.endLine,
      reusedLineCount: admission.coveredLines,
      reusedRanges: admission.coveredRanges,
    };
    delete compactData.contentSha256;
    delete compactData.sourceVersion;
    delete compactData.repositoryIdentity;
    const compactEnvelope = envelope?.data && typeof envelope.data === "object"
      ? { ...envelope, data: compactData }
      : compactData;
    const retainedChars = admission.uncoveredRanges
      .map((range) => exactSourceWindow(admission.fresh, range))
      .reduce((total, window) => total + window.content.length, 0);
    return {
      result: replaceMcpTextResult(result, parsed, compactEnvelope),
      admission,
      payload: compactEnvelope,
      resolvedChars: prepared.content.length,
      suppressedChars: Math.max(0, prepared.content.length - retainedChars),
      selectorAliased: false,
      reservation: admission.reservation || null,
      reuseNotice: `SOURCE_RANGE_REUSE: Omitted ${admission.coveredLines} already-visible lines from ${prepared.fresh.relative}:${prepared.startLine}-${prepared.endLine}; this response contains only the uncovered ranges. Reuse the cited evidence refs for omitted ranges and do not reread them.`,
    };
  }

  const selectorAliased = coverageOwner.recordResolvedIntervalReuse(toolArgs, admission);

  const compact = {
    ...admission.result,
    executed: true,
    source_suppressed: true,
    ...resolvedSelectionMetadata(data),
  };
  return {
    result: replaceMcpTextResult(result, parsed, compact),
    admission,
    payload: compact,
    resolvedChars: prepared.content.length,
    suppressedChars: prepared.content.length,
    selectorAliased,
    reservation: admission.reservation || null,
    reuseNotice: admission.reason === "covered_interval_union"
      ? `EVIDENCE_REUSE: All lines in ${prepared.fresh.relative}:${prepared.startLine}-${prepared.endLine} were already visible across the cited source ranges. Use those refs directly and request only a different uncovered symbol, branch, or range.`
      : null,
  };
}

// A lens delivers exact source as its match rows plus their context lines, in
// the native payload the display layer later renders as hunks. Rebuild the
// contiguous line ranges so that source enters the coverage inventory like any
// other delivered window; prepareData still verifies every byte against the
// current file, so a clipped or altered row simply earns no custody. Rows that
// two matches report differently are dropped rather than reconciled.
// Coverage classes. A full citable source read (code.window, symbol.get, a
// source-kind skeleton window, symbol.card, a traversal continuation) is
// SUPPRESSIVE: its lines are already visible, so a later read may hand back
// only the uncovered remainder. Everything else is evidence-only or not
// citable at all — one-line lens matches, bounded native reads, search hits —
// and must never subtract from a later read, or a coherent region comes back
// as fragments around lines the agent saw once in passing.
// Evidence-only tools return scattered fragments — a matched line and its
// neighbours — so treating what they showed as covered would punch holes in a
// later whole-region read. A native read is not one of them: it delivers a
// contiguous citable region exactly as an Atlas window does, so its lines
// suppress a later read of the same region like any other delivered source.
export const NON_SUPPRESSIVE_SOURCE_TOOLS = new Set([
  "code.lens", "chain_read", "inspect_file", "search", "symbol.search",
]);

export function sourceCoverageIsSuppressive(tool) {
  return !NON_SUPPRESSIVE_SOURCE_TOOLS.has(String(tool || "").trim());
}

export function codeLensSourceHunks(data = {}) {
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  const files = new Map();
  for (const match of matches) {
    const repoRelPath = match?.repo_rel_path || match?.path || data?.repo_rel_path || data?.path;
    const before = match?.context?.before ?? [];
    const after = match?.context?.after ?? [];
    if (!repoRelPath || !Number.isSafeInteger(match?.line) || match.line < 1
      || typeof match.text !== "string" || !Array.isArray(before) || !Array.isArray(after)
      || before.length >= match.line) continue;
    const texts = [...before, match.text, ...after];
    if (texts.some((text) => typeof text !== "string" || /[\r\n]/u.test(text))) continue;
    const rows = files.get(repoRelPath) || new Map();
    files.set(repoRelPath, rows);
    for (const [index, text] of texts.entries()) {
      const line = match.line - before.length + index;
      if (!Number.isSafeInteger(line)) continue;
      const prior = rows.get(line);
      if (prior === null) continue;
      if (prior !== undefined && prior !== text) { rows.set(line, null); continue; }
      rows.set(line, text);
    }
  }
  // A short declaration the lens returned whole is delivered source too.
  for (const declaration of Array.isArray(data?.declarations) ? data.declarations : []) {
    const repoRelPath = data?.repo_rel_path || data?.path;
    const lines = declaration?.lines;
    if (!repoRelPath || !Number.isSafeInteger(declaration?.startLine) || declaration.startLine < 1
      || !Array.isArray(lines) || lines.length !== declaration.endLine - declaration.startLine + 1
      || lines.some((text) => typeof text !== "string" || /[\r\n]/u.test(text))) continue;
    const rows = files.get(repoRelPath) || new Map();
    files.set(repoRelPath, rows);
    for (const [index, text] of lines.entries()) {
      const line = declaration.startLine + index;
      const prior = rows.get(line);
      if (prior === null) continue;
      if (prior !== undefined && prior !== text) { rows.set(line, null); continue; }
      rows.set(line, text);
    }
  }
  const hunks = [];
  for (const [repoRelPath, rows] of files) {
    let current = null;
    for (const [line, text] of [...rows.entries()].sort(([left], [right]) => left - right)) {
      if (text === null) { current = null; continue; }
      if (current && current.endLine + 1 === line) {
        current.endLine = line;
        current.lines.push(text);
        continue;
      }
      current = { repo_rel_path: repoRelPath, startLine: line, endLine: line, lines: [text] };
      hunks.push(current);
    }
  }
  return hunks.map(({ lines, ...hunk }) => ({ ...hunk, content: lines.join("\n") }));
}

// Native reads deliver a contiguous numbered block (`%6d\tline`), optionally
// followed by a truncation marker. Recover the exact line range and raw text so
// a native read enters the same coverage ledger as an Atlas read; prepareData
// still verifies the bytes, and redacted rows verify against redacted source.
export function numberedReadCoverageHunks(text, { path } = {}) {
  const repoRelPath = String(path || "").trim();
  if (!repoRelPath || typeof text !== "string" || !text) return [];
  const hunks = [];
  let current = null;
  for (const row of text.split("\n")) {
    const match = /^\s*(\d+)\t([\s\S]*)$/u.exec(row);
    if (!match) { current = null; continue; }
    const line = Number(match[1]);
    if (!Number.isSafeInteger(line) || line < 1) { current = null; continue; }
    if (current && current.endLine + 1 === line) {
      current.endLine = line;
      current.lines.push(match[2]);
      continue;
    }
    current = { repo_rel_path: repoRelPath, startLine: line, endLine: line, lines: [match[2]] };
    hunks.push(current);
  }
  return hunks.map(({ lines, ...hunk }) => ({ ...hunk, content: lines.join("\n") }));
}

/**
 * Contiguous source runs from grouped search output. Search rows are exact
 * repository lines, so what they show is delivered source: recording it lets a
 * claim anchored on a search hit be cited. Coverage from search is
 * evidence-only and never suppresses a later read of the same region.
 *
 * Format, from renderGroupedSearchRows: a `File: <path>` header, then rows of
 * `> <line>\t<text>` for matches and `  <line>\t<text>` for context, with
 * `--` between non-adjacent runs.
 *
 * @param {string} text
 * @returns {Array<{repo_rel_path: string, startLine: number, endLine: number, content: string}>}
 */
export function searchResultCoverageHunks(text) {
  if (typeof text !== "string" || !text) return [];
  const hunks = [];
  let repoRelPath = "";
  let current = null;
  for (const row of text.split("\n")) {
    const header = /^File:\s+(\S[\s\S]*?)\s*$/u.exec(row);
    if (header) { repoRelPath = header[1]; current = null; continue; }
    const match = /^[>\s]\s(\d+)\t([\s\S]*)$/u.exec(row);
    if (!match || !repoRelPath) { current = null; continue; }
    const line = Number(match[1]);
    if (!Number.isSafeInteger(line) || line < 1) { current = null; continue; }
    if (current && current.repo_rel_path === repoRelPath && current.endLine + 1 === line) {
      current.endLine = line;
      current.lines.push(match[2]);
      continue;
    }
    current = { repo_rel_path: repoRelPath, startLine: line, endLine: line, lines: [match[2]] };
    hunks.push(current);
  }
  return hunks.map(({ lines, ...hunk }) => ({ ...hunk, content: lines.join("\n") }));
}

// Parse only displayed match and context rows. A single-file search omits
// the path, so recover it from the issued command. Never carry that path
// across an omitted batch header. SourceCoverageOwner checks the actual bytes.
export function ripgrepRowCoverageHunks(text, calls = []) {
  if (typeof text !== "string" || !text) return [];
  const singlePath = call => call?.paths?.length === 1 ? call.path : null;
  const batched = calls.length > 1;
  const headers = new Map();
  for (const call of calls) {
    const header = `$ ${call.command.trim()}`;
    // A compound command can emit pathless rows from different files.
    headers.set(header, headers.has(header) ? null : singlePath(call));
  }
  let file = batched ? null : singlePath(calls[0]);
  const hunks = [];
  let current = null;
  // A bounded tool result contains a generated digest, then the visible
  // head and tail. Discard the two potentially clipped edge rows.
  let body = text;
  if (text.startsWith("[bounded_result ")) {
    const marker = "\n[/overflow_digest]\n\n";
    const offset = text.indexOf(marker);
    if (offset < 0) return [];
    body = text.slice(offset + marker.length)
      .replace(/^[^\n]*\n\n\[\.\.\. \d+ chars omitted from bounded view \.\.\.\](?:\n\n[^\n]*)?/mu, "\n[omitted]\n");
  }
  for (const row of body.split("\n")) {
    if (batched && (row.startsWith("$ ") || row === "[omitted]")) {
      file = headers.get(row) ?? null;
      current = null;
      continue;
    }
    const bare = file && /^(\d+)[:-](.*)$/u.exec(row);
    const named = bare ? null : /^([^:\s][^:]*):(\d+):(.*)$/u.exec(row)
      || /^([^:\s][^:]*?)-(\d+)-(.*)$/u.exec(row);
    if (!bare && !named) { current = null; continue; }
    const repoRelPath = (bare ? file : named[1]).replace(/^\.\//u, "");
    const line = Number(bare ? bare[1] : named[2]);
    const content = bare ? bare[2] : named[3];
    if (!Number.isSafeInteger(line) || line < 1) { current = null; continue; }
    if (current && current.repo_rel_path === repoRelPath && current.endLine + 1 === line) {
      current.endLine = line;
      current.lines.push(content);
      continue;
    }
    current = { repo_rel_path: repoRelPath, startLine: line, endLine: line, lines: [content] };
    hunks.push(current);
  }
  return hunks.map(({ lines, ...hunk }) => ({ ...hunk, content: lines.join("\n") }));
}

function visitSourceData(result, toolArgs, visit, { toolName = "code.window" } = {}) {
  const parsed = parsedMcpTextResult(result);
  if (!parsed) return result;
  const envelope = parsed.value;
  const data = envelope?.data && typeof envelope.data === "object" ? envelope.data : envelope;
  const pending = [];
  const applyVisit = (...args) => {
    const value = visit(...args);
    if (value && typeof value.then === "function") pending.push(value);
  };
  if (data && typeof data === "object" && data.status !== "covered") {
    if (toolName === "code.skeleton") {
      // A skeleton can contain summaries or exact source. Only its explicitly
      // source-kind primary window is eligible; prepareData still verifies
      // the bytes against current source before custody is granted.
      if (result.isError !== true && envelope?.ok !== false
        && data.contentKind === CODE_CONTENT_KINDS.SOURCE) {
        applyVisit(data, toolArgs, "primary", toolName);
      }
    } else if (toolName === "symbol.card") {
      const cards = Array.isArray(data.cards) ? data.cards : [data];
      for (const card of cards) {
        const source = card?.sourceExcerpt || (typeof card?.source === "object" ? card.source : null);
        if (!source) continue;
        applyVisit(source, { ...toolArgs, symbolId: card.symbolId || toolArgs.symbolId }, "primary", toolName);
      }
    } else if (toolName === "code.lens") {
      for (const hunk of codeLensSourceHunks(data)) applyVisit(hunk, toolArgs, "lens", toolName);
    } else if (toolName === "symbol.search") {
      const matches = Array.isArray(data.sourceTextMatches?.matches)
        ? data.sourceTextMatches.matches
        : [];
      for (const match of matches) applyVisit(match, toolArgs, "search", toolName);
    } else {
      applyVisit(data, toolArgs, "primary", toolName);
      for (const additional of Array.isArray(data.additionalWindows) ? data.additionalWindows : []) {
        if (!additional || typeof additional !== "object" || Array.isArray(additional)) continue;
        const hadPath = Object.hasOwn(additional, "repo_rel_path");
        const originalPath = additional.repo_rel_path;
        additional.repo_rel_path = data.repo_rel_path;
        const restorePath = () => {
          if (hadPath) additional.repo_rel_path = originalPath;
          else delete additional.repo_rel_path;
        };
        try {
          // Mutations, including removal of stale proof, belong to the actual
          // emitted window rather than a disposable copy. Keep its inherited
          // path until asynchronous redaction verification has finished too.
          const value = visit(additional, toolArgs, "additional", toolName);
          if (value && typeof value.then === "function") pending.push(value.finally(restorePath));
          else restorePath();
        } catch (error) {
          restorePath();
          throw error;
        }
      }
    }
  }
  return pending.length
    ? Promise.all(pending).then(() => replaceMcpTextResult(result, parsed, envelope))
    : replaceMcpTextResult(result, parsed, envelope);
}

export function prepareSourceCoverage(result, coverageOwner, toolArgs = {}, options = {}) {
  return visitSourceData(result, toolArgs, (data, args, _origin, tool) => coverageOwner.prepareData(data, args, { tool }), options);
}

function lowered(value) {
  return Array.isArray(value) ? value.map((entry) => String(entry || "").toLowerCase()) : [];
}

// D-8: live-delivered windows must be able to earn the verified complete-symbol
// fingerprint, or SC-1's `maxTokens` change would remove cross-window reuse
// from every live source read, including complete untruncated ones.
//
// A live result qualifies only when the request itself is complete-symbol
// eligible (single identifier, file mode, symbol granularity — enforced by
// completeSymbolSelectorFingerprint) AND the delivered payload proves the whole
// symbol arrived: not `truncated`, not `selectionBounded`, not `outputTruncated`,
// carrying no spilled-over regions, no unseen continuation, and actually
// returning the identifier that was asked for. Anything short of that stays
// partial-selector-only.
//
// F5: a continuation is a lossless partition of the selected result — the ref
// exists precisely because some selected lines were NOT delivered inline. A
// payload carrying one is therefore incomplete no matter what the truncation
// flags say, and promoting it would answer a wider retry `covered` from a
// fraction of the symbol. Both spellings are checked: `_continuationWindows`
// is the native transport and `traversal_ref` is what survives after the
// hash-ref surfacing that normally consumes it.
export function liveCompleteSymbolSelector(data = {}, args = {}, origin = "primary") {
  if (origin !== "primary") return null;
  if (data.truncated === true || data.selectionBounded === true || data.outputTruncated === true) return null;
  if (Array.isArray(data.additionalWindows) && data.additionalWindows.length > 0) return null;
  if (Number(data.returnedFunctionAnchorsOmitted) > 0) return null;
  if (String(data.traversal_ref?.ref || data.continuationRef || "").trim()) return null;
  if (Number(data.continuationWindows) > 0) return null;
  if (Array.isArray(data._continuationWindows) && data._continuationWindows.length > 0) return null;
  if (!completeSymbolSelectorFingerprint(args)) return null;
  const requested = String(args.identifiersToFind?.[0] || "").toLowerCase();
  if (!requested) return null;
  if (!lowered(data.identifiersReturned).includes(requested)) return null;
  if ([...lowered(data.identifiersMissing), ...lowered(data.identifiersOmitted)].includes(requested)) return null;
  return {
    file: args.file,
    identifiersToFind: [args.identifiersToFind[0]],
    granularity: "symbol",
  };
}

export function materializeSourceCoverage(result, coverageOwner, toolArgs = {}, options = {}) {
  return visitSourceData(result, toolArgs, (data, args, origin, tool) => (
    coverageOwner.materializeData(data, args, {
      origin,
      completeSymbolSelector: tool === "code.skeleton" ? null : liveCompleteSymbolSelector(data, args, origin),
      tool,
    })
  ), options);
}

export async function materializeDisplayedSourceCoverage(result, coverageOwner, toolArgs = {}, options = {}) {
  const redactedSources = new Map();
  return visitSourceData(result, toolArgs, (data, args, origin, tool) => (
    coverageOwner.materializeDisplayedData(data, args, {
      origin, tool, redactedSources,
      suppressive: sourceCoverageIsSuppressive(tool),
      completeSymbolSelector: tool === "code.skeleton" ? null : liveCompleteSymbolSelector(data, args, origin),
    })
  ), options);
}
