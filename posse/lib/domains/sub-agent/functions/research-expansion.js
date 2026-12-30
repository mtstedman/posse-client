import { recordResearchHunks, researchCoverageOwner, researchCoveragePlan } from "./research-coverage.js";
import { numberedSourceLines } from "../../handoff/functions/helpers/evidence-provenance.js";
import { RAW_SOURCE_LINES_ENCODING } from "../../../catalog/source-display.js";
import { HASH_REF_ALIAS_MAX_CHARS } from "../../../catalog/hash-store.js";
import {
  RESEARCH_EXPANSION_REASONS,
  RESEARCH_EXPANSION_SOURCE,
  RESEARCH_EXPANSION_USAGE_GUIDANCE,
  RESEARCH_SOURCE_BRIEF_OBJECT_TYPE,
  SUB_AGENT_LIMITS,
  SUB_AGENT_OBSERVATION_TYPES,
} from "../../../catalog/sub-agent.js";
import {
  materializeAgentHandoffEvidenceSelector,
  parseAgentHandoffEvidenceSelector,
} from "../../handoff/functions/agent-handoff.js";
import { recordObservation } from "../../observability/functions/observations.js";
import { surfaceHashRefForContext } from "../../queue/functions/hash-refs.js";
import { hashRefModelVisibility } from "../../../shared/tools/functions/fetch-ref-policy.js";
import { normalizedEvidenceSourceWindows } from "../../../shared/tools/functions/source-evidence.js";

// Expansion annotates copies of the selected citations. The reason
// is bounded to JSON-safe characters so that growth has a fixed ceiling.
function expansionReason(error) {
  const raw = String(error?.message || RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE).replace(/[^\w .:/#-]+/g, " ").trim();
  return (raw || RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE).slice(0, SUB_AGENT_LIMITS.maxExpansionReasonChars);
}

// Reserve space for the original selector under child_selector, plus
// either the issued brief selector and provenance or an omission reason.
export function researchExpansionAnnotationChars() {
  const refChars = HASH_REF_ALIAS_MAX_CHARS + 2;
  const expanded = ',"expanded":true,"fitted":true'.length
    + ',"expanded_ref":'.length + refChars
    + ',"source_ref":'.length + refChars;
  const omitted = ',"expanded":false'.length
    + ',"expansion_reason":'.length + SUB_AGENT_LIMITS.maxExpansionReasonChars + 2;
  return ',"child_selector":'.length + Math.max(expanded + refChars, omitted);
}

function lineOffsets(text) {
  const offsets = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\n") offsets.push(index + 1);
  }
  return offsets;
}

function lineCharRange(text, startLine, endLine) {
  const offsets = lineOffsets(text);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine > offsets.length) return null;
  const start = offsets[startLine - 1];
  const nextLine = offsets[endLine];
  let end = nextLine == null ? text.length : Math.max(start, nextLine - 1);
  if (end > start && text[end - 1] === "\r") end -= 1;
  return { start, end };
}

export function visiblePayloadRange(entry, materialized) {
  const payload = String(entry?.payload_text ?? "");
  const excerpt = String(materialized?.excerpt ?? "").replace(/\r\n?/g, "\n");
  if (!payload || !excerpt) return null;
  const { start, end } = materialized.lines || {};
  if (entry?.metadata?.line_semantics === "source") {
    // Even a unique substring can occur in a header or a different window.
    // Validate coordinates first and retain offsets into the original display.
    const sourcePath = materialized.path || materialized.provenance?.path;
    const windows = normalizedEvidenceSourceWindows(entry.metadata.source_windows);
    const window = windows.find((candidate) => (
      candidate.materialized_start_line != null
      && candidate.materialized_end_line != null
      && (!sourcePath || candidate.path === sourcePath)
      && start >= candidate.source_start_line && end <= candidate.source_end_line
    ));
    if (!window) return null;
    const first = window.materialized_start_line + start - window.source_start_line;
    const last = first + end - start;
    if (last > window.materialized_end_line) return null;
    const range = lineCharRange(payload, first, last);
    if (!range) return null;
    const selected = payload.slice(range.start, range.end).replace(/\r\n?/g, "\n");
    if (selected === excerpt) return range;
    if (entry.metadata.source_payload_encoding === RAW_SOURCE_LINES_ENCODING) return null;
    const plain = numberedSourceLines(selected.split("\n"), start, end);
    return plain?.join("\n") === excerpt ? range : null;
  }

  const direct = payload.indexOf(excerpt);
  if (direct >= 0 && payload.indexOf(excerpt, direct + 1) < 0) {
    return { start: direct, end: direct + excerpt.length };
  }
  const range = lineCharRange(payload, start, end);
  return range && payload.slice(range.start, range.end).replace(/\r\n?/g, "\n") === excerpt ? range : null;
}

function boundedSelector(value, entry) {
  const selector = parseAgentHandoffEvidenceSelector(value);
  if (selector.start != null) return value;
  const windows = normalizedEvidenceSourceWindows(entry?.metadata?.source_windows);
  const window = windows[0];
  if (window) {
    return {
      ref: selector.ref,
      path: window.path,
      lines: {
        start: window.source_start_line,
        end: Math.min(window.source_end_line, window.source_start_line + SUB_AGENT_LIMITS.targetTerminalEvidenceLines - 1),
      },
    };
  }
  const lines = String(entry?.payload_text ?? "").replace(/\r\n?/g, "\n").split("\n");
  return {
    ref: selector.ref,
    lines: { start: 1, end: Math.min(lines.length, SUB_AGENT_LIMITS.targetTerminalEvidenceLines) },
  };
}

function overHunkLimit(lines, text) {
  return lines.length > SUB_AGENT_LIMITS.maxEvidenceLines || text.length > SUB_AGENT_LIMITS.maxEvidenceChars;
}

// Caps fit, never drop: a cited range larger than one hunk keeps its leading
// whole lines up to the line and character caps. Returns null only when not
// even the first line fits.
function fittedSelector(value, lines) {
  const selector = parseAgentHandoffEvidenceSelector(value);
  if (selector.start == null || !selector.ref) return null;
  let count = 0;
  let chars = 0;
  while (count < lines.length && count < SUB_AGENT_LIMITS.maxEvidenceLines) {
    const next = chars + (count > 0 ? 1 : 0) + lines[count].length;
    if (next > SUB_AGENT_LIMITS.maxEvidenceChars) break;
    chars = next;
    count += 1;
  }
  if (count === 0) return null;
  return {
    ref: selector.ref,
    ...(selector.path ? { path: selector.path } : {}),
    lines: { start: selector.start, end: selector.start + count - 1 },
  };
}

function excerptLines(candidate) {
  return candidate.excerpt.replace(/\r\n?/g, "\n").split("\n");
}

// Children (and separate claims of one child) often cite overlapping ranges of
// the same file. Each source line is shown once: overlapping or adjacent
// citations collapse into one hunk that names every claim citing it.
function mergedHunks(candidates) {
  const hunks = [];
  const ordered = [...candidates].sort((left, right) => left.start - right.start || left.end - right.end);
  for (const candidate of ordered) {
    const lines = excerptLines(candidate);
    const last = hunks.at(-1);
    const mergeable = lines.length === candidate.end - candidate.start + 1;
    if (last?.mergeable && mergeable && candidate.start <= last.end + 1) {
      for (let line = last.end + 1; line <= candidate.end; line++) last.lines.push(lines[line - candidate.start]);
      last.end = Math.max(last.end, candidate.end);
      for (const claim of candidate.claims) last.claims.add(claim);
      last.sourceRefs.add(candidate.sourceRef);
      continue;
    }
    hunks.push({
      start: candidate.start, end: candidate.end, lines, mergeable,
      claims: new Set(candidate.claims), sourceRefs: new Set([candidate.sourceRef]),
    });
  }
  return hunks;
}

function renderHunk(hunk) {
  const width = String(hunk.end).length;
  return [
    `@@ ${hunk.start}-${hunk.end} @@  claims: ${[...hunk.claims].join(", ")}`,
    ...hunk.lines.map((line, index) => `${String(hunk.start + index).padStart(width, " ")} | ${line}`),
  ].join("\n");
}

// Two reads of one file can have different payload hashes because the
// windows differ. Never join incompatible versions or disagreeing lines.
function compatibleSources(left, right) {
  if (left.repository !== right.repository || left.version !== right.version) return false;
  if (left.sourceHash === right.sourceHash) return true;
  if (!left.sourceLines || !right.sourceLines) return false;
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  // Disjoint source windows can share a brief without asserting that the
  // intervening lines were read. Conflicting overlaps remain separate.
  for (let line = start; line <= end; line++) {
    if (left.sourceLines[line - left.start] !== right.sourceLines[line - right.start]) return false;
  }
  return true;
}

function groupCandidates(candidates) {
  const groups = [];
  for (const candidate of candidates) {
    if (!candidate.selected) continue;
    let group = groups.find((item) => item.path === candidate.path
      && item.candidates.every((other) => compatibleSources(candidate, other)));
    if (!group) {
      group = { path: candidate.path, candidates: [] };
      groups.push(group);
    }
    group.candidates.push(candidate);
  }
  return groups;
}

function renderedGroups(candidates) {
  return groupCandidates(candidates).map((group) => {
    const children = [...new Set(group.candidates.flatMap((candidate) => [...candidate.children]))];
    const parts = group.candidates.flatMap(candidate => candidate.parts || [candidate]);
    const hunks = mergedHunks(parts);
    const body = [
      `=== ${group.path}  (${hunks.length} hunk${hunks.length === 1 ? "" : "s"}; children ${children.join(", ")}) ===`,
      ...hunks.map(renderHunk),
    ].join("\n");
    return { ...group, children, parts, hunks, body };
  });
}

function fileSummary(group) {
  return {
    path: group.path,
    source_refs: [...new Set(group.candidates.map((candidate) => candidate.sourceRef))],
    hunks: group.hunks.map((hunk) => ({
      start: hunk.start, end: hunk.end, claims: [...hunk.claims], source_refs: [...hunk.sourceRefs],
    })),
    expanded_chars: group.body.length,
  };
}

function markFailure(occurrence, reason) {
  occurrence.evidence.expanded = false;
  occurrence.evidence.expansion_reason = reason;
}

function sourceBriefMetadata(group, parentContext, payloadLength, visible = false) {
  return {
    line_semantics: "materialized",
    source_provenance: group.parts.map((candidate) => ({
      path: candidate.path,
      start: candidate.start,
      end: candidate.end,
      source_ref: candidate.sourceRef,
      source_content_hash: candidate.sourceHash,
    })),
    ...hashRefModelVisibility(parentContext, {
      visibility: visible ? "full" : "hidden",
      ranges: visible ? [{ start: 0, end: payloadLength }] : [],
      issuedAs: visible ? "evidence" : null,
    }),
  };
}

export function expandResearchBatchEvidence(selections, {
  resolveEvidenceSource,
  expandChars = 0,
  transportChars = SUB_AGENT_LIMITS.transportResultTargetChars,
} = {}) {
  const cap = Math.max(0, Number(expandChars) || 0);
  const candidates = [];
  const byIdentity = new Map();
  const occurrences = [];

  for (const { entry, finding } of selections) {
    for (const evidence of finding.evidence || []) {
      const original = evidence.selector ?? { ...evidence };
      evidence.child_selector = original;
      delete evidence.selector;
      delete evidence.ref;
      const occurrence = { evidence, claimId: finding.id };
      occurrences.push(occurrence);
      if (!cap) {
        markFailure(occurrence, RESEARCH_EXPANSION_REASONS.DISABLED);
        continue;
      }
      try {
        const parsed = parseAgentHandoffEvidenceSelector(original);
        const sourceRef = parsed.ref;
        const source = resolveEvidenceSource(entry.sourceContext, sourceRef);
        if (!source?.payload_text) throw new Error(RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE);
        // Compaction can leave a path qualifier beside the selector. Keep
        // it when one ref contains matching line numbers in several files.
        const selector = parsed.start != null && evidence.path && !parsed.path
          ? { ref: sourceRef, path: evidence.path, lines: { start: parsed.start, end: parsed.end } }
          : boundedSelector(original, source);
        let materialized = materializeAgentHandoffEvidenceSelector(selector, entry.sourceContext, { allowDisjointSource: true });
        let excerpt = String(materialized.excerpt || "");
        let excerptLines = excerpt.replace(/\r\n?/g, "\n").split("\n");
        if (overHunkLimit(excerptLines, excerpt)) {
          const fitted = fittedSelector(selector, excerptLines);
          if (!fitted) throw new Error(RESEARCH_EXPANSION_REASONS.HUNK_LIMIT);
          materialized = materializeAgentHandoffEvidenceSelector(fitted, entry.sourceContext, { allowDisjointSource: true });
          excerpt = String(materialized.excerpt || "");
          excerptLines = excerpt.replace(/\r\n?/g, "\n").split("\n");
          if (overHunkLimit(excerptLines, excerpt)) throw new Error(RESEARCH_EXPANSION_REASONS.HUNK_LIMIT);
          occurrence.fitted = true;
        }
        const visibleRange = visiblePayloadRange(source, materialized);
        if (!visibleRange) throw new Error(RESEARCH_EXPANSION_REASONS.VISIBILITY_RANGE_UNRESOLVED);
        const path = materialized.path || materialized.provenance?.path || evidence.path || source.metadata?.path;
        if (!path) throw new Error(RESEARCH_EXPANSION_REASONS.PATH_UNRESOLVED);
        const start = Number(materialized.source_start_line ?? materialized.lines?.start);
        const end = Number(materialized.source_end_line ?? materialized.lines?.end);
        if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) throw new Error(RESEARCH_EXPANSION_REASONS.LINE_RANGE_UNRESOLVED);
        const identity = `${sourceRef}\0${path}\0${source.content_hash}\0${start}\0${end}\0${excerpt}`;
        let candidate = byIdentity.get(identity);
        if (!candidate) {
          candidate = {
            path, start, end, excerpt, sourceRef, sourceHash: source.content_hash,
            repository: materialized.provenance?.repository_identity,
            version: materialized.provenance?.source_version,
            sourceLines: materialized.provenance?.line_semantics === "source" && excerptLines.length === end - start + 1
              ? excerptLines : null,
            source, visibleRange, selected: false, claims: new Set(), children: new Set(), occurrences: [],
          };
          byIdentity.set(identity, candidate);
          candidates.push(candidate);
        }
        candidate.claims.add(occurrence.claimId);
        candidate.children.add(entry.id);
        candidate.occurrences.push(occurrence);
      } catch (error) {
        markFailure(occurrence, expansionReason(error));
      }
    }
  }

  const parentContext = selections[0]?.entry.parentContext || {};
  const owner = researchCoverageOwner(parentContext);
  const reused = [];
  let briefSize = 0;
  for (const candidate of candidates) {
    const plan = researchCoveragePlan(owner, candidate, visiblePayloadRange);
    candidate.verified = !!plan?.verified;
    const reuseSize = plan?.reused ? JSON.stringify(plan.reused).length : 0;
    // Retain the original citation when the reuse map costs more than
    // the remaining envelope. Never omit lines without their prior refs.
    if (reuseSize && reuseSize + briefSize <= transportChars) {
      candidate.parts = plan.parts;
      if (!candidate.parts.length) {
        candidate.reused = true;
        reused.push(...plan.reused);
        transportChars -= reuseSize;
        for (const { evidence } of candidate.occurrences) {
          evidence.reused = true;
          evidence.expanded = false;
        }
        continue;
      }
    }
    candidate.selected = true;
    const groups = renderedGroups(candidates);
    const brief = groups.map((group) => group.body).join("\n\n");
    const size = JSON.stringify(brief).length + JSON.stringify(groups.map(fileSummary)).length;
    if (groups.length > SUB_AGENT_LIMITS.maxExpandedFiles || brief.length > cap || size + (candidate.parts ? reuseSize : 0) > transportChars) {
      candidate.selected = false;
    } else {
      briefSize = size;
      if (candidate.parts) {
        reused.push(...plan.reused);
        transportChars -= reuseSize;
      }
    }
  }

  const groups = renderedGroups(candidates);
  const files = [];
  const briefParts = [];
  const stamped = new Map();
  for (const group of groups) {
    const draft = group.body;
    const surfaced = surfaceHashRefForContext(parentContext, {
      payloadText: draft,
      objectType: RESEARCH_SOURCE_BRIEF_OBJECT_TYPE,
      source: RESEARCH_EXPANSION_SOURCE,
      note: group.path,
      metadata: sourceBriefMetadata(group, parentContext, draft.length),
    }, { ownerScope: "work_item" });
    if (!surfaced?.ok || !surfaced.entry?.ref) {
      for (const candidate of group.candidates) candidate.failure = RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE;
      continue;
    }
    const storageRef = surfaced.entry.ref;
    const visibleBrief = surfaceHashRefForContext(parentContext, {
      ref: storageRef,
      payloadText: draft,
      contentHash: surfaced.entry.content_hash,
      objectType: RESEARCH_SOURCE_BRIEF_OBJECT_TYPE,
      source: RESEARCH_EXPANSION_SOURCE,
      note: group.path,
      metadata: sourceBriefMetadata(group, parentContext, draft.length, true),
    }, { ownerScope: "work_item" });
    const ref = visibleBrief?.model_ref;
    if (!visibleBrief?.ok || !ref) {
      for (const candidate of group.candidates) candidate.failure = RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE;
      continue;
    }
    let sourceStamped = true;
    const groupStamps = new Map();
    for (const candidate of group.parts) {
      const stampKey = `${candidate.sourceRef}\0${candidate.sourceHash}`;
      const current = groupStamps.get(stampKey) || { candidate, ranges: [] };
      current.ranges.push(candidate.visibleRange);
      groupStamps.set(stampKey, current);
    }
    for (const { candidate, ranges } of groupStamps.values()) {
      const full = ranges.some((range) => range.start === 0 && range.end === candidate.source.payload_text.length);
      const surfacedEntry = {
        ref: candidate.sourceRef,
        payloadText: candidate.source.payload_text,
        contentHash: candidate.source.content_hash,
        objectType: candidate.source.object_type,
        source: candidate.source.source,
        note: candidate.source.note,
        versionId: candidate.source.version_id,
        metadata: {
          ...(candidate.source.metadata || {}),
          ...hashRefModelVisibility(parentContext, {
            visibility: full ? "full" : "partial",
            ranges,
            issuedAs: "evidence",
          }),
        },
      };
      const attemptStamp = surfaceHashRefForContext(parentContext, surfacedEntry);
      const durableStamp = surfaceHashRefForContext(parentContext, surfacedEntry, { ownerScope: "work_item" });
      if (!attemptStamp?.ok || !durableStamp?.ok) sourceStamped = false;
    }
    if (!sourceStamped) {
      for (const candidate of group.candidates) candidate.failure = RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE;
      continue;
    }
    recordResearchHunks(owner, group);
    briefParts.push(draft);
    files.push({ ...fileSummary(group), ref });
    for (const candidate of group.candidates) {
      for (const occurrence of candidate.occurrences) {
        occurrence.evidence.selector = ref;
        occurrence.evidence.expanded = true;
        if (occurrence.fitted) occurrence.evidence.fitted = true;
        occurrence.evidence.expanded_ref = ref;
        occurrence.evidence.source_ref = candidate.sourceRef;
        delete occurrence.evidence.expansion_reason;
      }
    }
    for (const [stampKey, value] of groupStamps) {
      const current = stamped.get(stampKey) || { candidate: value.candidate, ranges: [] };
      current.ranges.push(...value.ranges);
      stamped.set(stampKey, current);
    }
  }

  for (const candidate of candidates) {
    if (candidate.reused) continue;
    if (!candidate.selected || candidate.failure) {
      for (const occurrence of candidate.occurrences) {
        markFailure(occurrence, candidate.failure || RESEARCH_EXPANSION_REASONS.BUDGET_EXHAUSTED);
      }
    }
  }

  const brief = briefParts.join("\n\n");
  const result = {
    files,
    brief,
    usage_guidance: RESEARCH_EXPANSION_USAGE_GUIDANCE,
    ...(reused.length ? { reused } : {}),
    ...(new Set(files.map((file) => file.path)).size < files.length
      ? { warning: "Separate briefs for the same path may disagree. Verify conflicts before relying on them." } : {}),
    expanded_chars: brief.length,
    expanded_hunks: files.reduce((sum, file) => sum + file.hunks.length, 0),
    omitted: occurrences.filter((occurrence) => occurrence.evidence.expanded !== true && !occurrence.evidence.reused).length,
  };
  const omittedReasons = {};
  for (const occurrence of occurrences) {
    if (occurrence.evidence.expanded === true || occurrence.evidence.reused) continue;
    const reason = String(occurrence.evidence.expansion_reason || RESEARCH_EXPANSION_REASONS.SOURCE_UNAVAILABLE);
    omittedReasons[reason] = (omittedReasons[reason] || 0) + 1;
  }
  try {
    recordObservation({
      work_item_id: parentContext.work_item_id ?? parentContext.workItemId ?? null,
      job_id: parentContext.job_id ?? parentContext.jobId ?? null,
      attempt_id: parentContext.attempt_id ?? parentContext.attemptId ?? null,
      observation_type: SUB_AGENT_OBSERVATION_TYPES.RESEARCH_EXPAND,
      summary: `Expanded ${result.expanded_hunks} research hunk(s) across ${files.length} file brief(s)`,
      detail: {
        files: files.length,
        hunks: result.expanded_hunks,
        chars: result.expanded_chars,
        refs_minted: files.length,
        reused_ranges: reused.length,
        source_refs_stamped: stamped.size,
        omitted: result.omitted,
        omitted_reasons: omittedReasons,
        fitted: occurrences.filter((occurrence) => occurrence.fitted === true && occurrence.evidence.expanded === true).length,
      },
    });
  } catch {
    // Expansion telemetry must not affect a completed research result.
  }
  return result;
}
