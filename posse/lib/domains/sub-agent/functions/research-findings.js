import { getDb } from "../../../shared/storage/functions/index.js";
import { GET_RESEARCH, SUB_AGENT_LIMITS } from "../../../catalog/sub-agent.js";
import { expandResearchBatchEvidence, researchExpansionAnnotationChars } from "./research-expansion.js";

// Read validated coordinates before compaction. Search and history results
// use output offsets, which must never become repository line links.
export function researchSourceRanges(claim) {
  const detail = Array.isArray(claim) ? claim[1] : claim;
  return (detail?.evidence || []).flatMap((item) => {
    const { path, source_start_line: start, source_end_line: end, provenance } = item;
    if (!path || provenance?.line_semantics !== "source" || !Number.isInteger(start)
      || !Number.isInteger(end) || start < 1 || end < start) return [];
    return [{ path, start, end, repository: provenance.repository_identity }];
  });
}

// Keep the committed claim identity through report compaction. Strip the
// internal ordinal before the packet can reach the planner.
export function bindResearchClaims(packet, ranges) {
  const claims = [];
  for (const { report } of packet.handoffs) {
    for (const claim of report.claims) {
      const [text, detail] = Array.isArray(claim) ? claim : [claim.claim, claim];
      const index = detail._researchOrdinal;
      delete detail._researchOrdinal;
      claims.push({ index, text, detail, ranges: ranges[index] });
    }
  }
  return claims;
}

// The DB holds only the mapping back to each committed child packet. An
// immediate transaction keeps concurrent completions from reserving the same
// numbers. A planner retry cannot alias a previous planner's finding.
function numberFindings(batch, findings, stageLinks) {
  const db = getDb();
  const jobId = findings[0].entry.parentContext.job_id;
  if (!jobId) throw new Error("Finding numbers require a planner job");
  db.transaction(() => {
    const { last } = db.prepare("SELECT COALESCE(MAX(finding_id), 0) AS last FROM agent_research_findings WHERE job_id = ?").get(jobId);
    const insert = db.prepare(`
      INSERT INTO agent_research_findings (job_id, finding_id, batch_id, agent_call_id, claim_index)
      SELECT p.job_id, ?, ?, p.agent_call_id, ? FROM agent_handoff_packets p
      JOIN agent_calls c ON c.id = p.agent_call_id
      WHERE p.job_id = ? AND p.status = 'committed' AND c.parent_agent_call_id = ? AND p.agent_call_id = ?
    `);
    for (const [offset, finding] of findings.entries()) {
      const id = last + offset + 1;
      const result = insert.run(id, batch.id, finding.index, jobId, batch.parentCallId, finding.entry.usage.agent_call_id);
      if (result.changes !== 1) throw new Error("Research finding has no matching committed child packet");
      finding.row.id = id;
    }
    stageLinks();
  }).immediate();
}

export function indexResearchFindings(batch, registry) {
  const findings = [];
  for (const entry of batch.entries) {
    for (const claim of entry.researchClaims || []) {
      const title = claim.text.replace(/\s+/g, " ").trim();
      const row = {
        id: 0, request_id: entry.id,
        title: title.length > SUB_AGENT_LIMITS.maxFindingTitleChars
          ? title.slice(0, SUB_AGENT_LIMITS.maxFindingTitleChars - 1) + "…" : title,
        ...(claim.detail.unverified ? { unverified: true } : {}),
      };
      findings.push({ ...claim, row, entry, related: new Set() });
    }
  }
  if (!findings.length) return [];
  // Stage all changes, including links back to earlier batches. A failed
  // insert, link or commit must leave the live registry untouched.
  const byId = new Map(registry.byId);
  const byPath = new Map();
  const backlinks = new Map();
  numberFindings(batch, findings, () => {
    for (const finding of findings) {
      byId.set(finding.row.id, finding);
      for (const range of finding.ranges) {
        const prior = byPath.get(range.path) || [...(registry.byPath.get(range.path) || [])];
        for (const other of prior) {
          if (other.finding === finding || range.repository !== other.repository
            || range.start > other.end || range.end < other.start) continue;
          finding.related.add(other.finding.row.id);
          const related = backlinks.get(other.finding) || new Set(other.finding.related);
          related.add(finding.row.id);
          backlinks.set(other.finding, related);
        }
        prior.push({ ...range, finding });
        byPath.set(range.path, prior);
      }
    }
  });
  for (const finding of findings) finding.entry.indexed = true;
  registry.byId = byId;
  for (const [path, ranges] of byPath) registry.byPath.set(path, ranges);
  for (const [finding, related] of backlinks) finding.related = related;
  return findings;
}

// Inline reports remain useful even if durable numbering is unavailable.
// Local labels identify excerpts only and cannot be used for retrieval.
export function expandUnindexedResearch(batch, resolveEvidenceSource, expandChars) {
  const selections = [];
  if (!expandChars) return null;
  for (const entry of batch.entries) {
    for (const { detail, index } of entry.researchClaims || []) {
      selections.push({ entry, detail, finding: { id: `${entry.id}#${index + 1}`, evidence: structuredClone(detail.evidence) } });
    }
  }
  if (!selections.length) return null;
  const expansion = expandResearchBatchEvidence(selections, { resolveEvidenceSource, expandChars });
  // Publish annotations only after expansion succeeds so a storage failure
  // cannot strip the original selectors from a committed inline report.
  for (const { detail, finding } of selections) detail.evidence = finding.evidence;
  return expansion;
}

export function researchIndexResponse(batch) {
  if (!batch.findings?.length) return {};
  return {
    findings: batch.findings.map(({ row, related }) => ({
      ...row,
      ...(related.size ? { related: [...related].slice(0, SUB_AGENT_LIMITS.maxRelatedFindings) } : {}),
      ...(related.size > SUB_AGENT_LIMITS.maxRelatedFindings ? { related_count: related.size } : {}),
    })),
    next_action: { tool: "dispatch_agent", op: GET_RESEARCH, guidance: "Use titles to outline tasks and dependencies. Pass only listed numeric IDs in info for the current task or decision. Group related IDs, highest priority first. Titles alone are unverified." },
  };
}

export function researchResult(entry, result) {
  if (!entry.researchClaims?.length || !entry.indexed) return result;
  const { profile, outcome, handoffs } = entry.packet;
  // The index is the overview. Keep a gap or failure visible without making
  // the planner retrieve a finding just to learn that a question is open.
  const summary = outcome === "complete" ? "" : handoffs.map(({ report }) => report.summary).filter(Boolean).join("\n");
  return { ...result, packet: { profile, outcome, ...(summary ? { summary } : {}) } };
}

export function selectedResearchFindings(registry, info, resolveEvidenceSource, expandChars) {
  const findings = [];
  const entries = [];
  const remaining = [];
  // Reserve room for the brief and source map before crediting visibility.
  // Defer whole findings and leave the stored originals untouched.
  let available = SUB_AGENT_LIMITS.transportResultTargetChars - expandChars - SUB_AGENT_LIMITS.researchEnvelopeChars;
  for (const id of new Set(info)) {
    const record = registry.byId.get(id);
    const { entry, text, detail } = record;
    const { prose, ...fields } = structuredClone(detail || {});
    // The first lookup delivers the explanation. A repeat can still bring
    // back source that did not fit, without paying for the same prose twice.
    const finding = record.delivered
      ? { id, request_id: entry.id, previously_returned: true, ...fields }
      : { id, request_id: entry.id, claim: text, ...(prose ? { summary: prose } : {}), ...fields };
    const chars = JSON.stringify(finding).length + (finding.evidence?.length || 0) * researchExpansionAnnotationChars();
    if (remaining.length || (chars > available && entries.length)) {
      remaining.push(id);
      continue;
    }
    available -= chars;
    findings.push(finding);
    entries.push({ entry, finding });
  }
  const expansion = expandResearchBatchEvidence(entries, {
    resolveEvidenceSource, expandChars,
    transportChars: Math.max(0, available + expandChars),
  });
  for (const finding of findings) {
    registry.byId.get(finding.id).delivered = true;
    // The reuse map already links prior ranges to finding IDs. Avoid also
    // resending the child selectors for those ranges on repeat lookups.
    if (finding.previously_returned && finding.evidence) {
      finding.evidence = finding.evidence.filter(item => !item.reused);
    }
  }
  return {
    ok: true, op: GET_RESEARCH, findings,
    research_expansion: expansion,
    ...(remaining.length ? { remaining_info: remaining } : {}),
  };
}
