import { COMPACT_STRUCTURE_DEFAULT_MAX_CHARS, COMPACT_STRUCTURE_DEFAULT_MAX_FILES, COMPACT_STRUCTURE_PROJECTION } from "../../../catalog/atlas-presentation.js";
import { ATLAS_COMPACT_STRUCTURE_MAX_CHARS, ATLAS_COMPACT_STRUCTURE_SMALL_PAGE_ROLES } from "../../../catalog/atlas.js";
import { compactSkeletonOutlineText, compactSkeletonSymbolHandles, compactResearcherTypedAtlasText, normalizeResearcherTypedAtlasFieldNames } from "./researcher-typed-result-compaction.js";
import { usesResearcherAtlasReadSurface, sessionToolPolicy, requestedToolPolicyName } from "./mcp-owner-tool-policy.js";
import { atlasSymbolHandleForId, rememberAtlasSymbolSourcePaths } from "./mcp-owner-symbol-handles.js";
import { annotateOwnerResultTransform, preserveOwnerModelControlNotices, firstStructuredJsonValue } from "./mcp-owner-source-transport.js";
import { flattenBareRefSurfaces } from "./ref-surface.js";
import { researcherTypedLanguageLeversForSession } from "./mcp-owner-atlas-window-args.js";

// P0.4: the researcher facade defaults code.structure to a small directory
// inventory. An explicit maxFiles is honored unchanged (the canonical schema
// still bounds it); non-researcher callers keep the native default.
/** @param {any} session @param {string} requestedName @param {Record<string, any>} args */
export function researcherStructureExecutorArgs(session, requestedName, args = {}) {
  if (requestedName !== "code.structure") return args;
  if (!usesResearcherAtlasReadSurface(sessionToolPolicy(session))) return args;
  if (args?.maxFiles != null) return args;
  return { ...args, maxFiles: COMPACT_STRUCTURE_DEFAULT_MAX_FILES };
}

// code.structure is compact for every role: the native inventory is several
// times any inline budget, and an unprojected result is cut by position.
export function structureProjection() {
  return COMPACT_STRUCTURE_PROJECTION;
}

/** @param {any} session */
export function structureMaxChars(session) {
  return ATLAS_COMPACT_STRUCTURE_SMALL_PAGE_ROLES.includes(String(session?.bootConfig?.role || ""))
    ? COMPACT_STRUCTURE_DEFAULT_MAX_CHARS : ATLAS_COMPACT_STRUCTURE_MAX_CHARS;
}

export const __testResearcherStructureExecutorArgs = researcherStructureExecutorArgs;

export const __testStructureProjection = structureProjection;

export const __testStructureMaxChars = structureMaxChars;
// Every role reads a short session handle (s1, s2, ...) wherever an Atlas
// result names a symbol; the 64-hex canonical ID never reaches a model. The
// typed researcher surface keeps the canonical ID beside the handle because
// its own compaction renames the pair afterwards; every other role gets the
// handle in place of the ID.
function replaceCanonicalSymbolIds(text, session) {
  let issued = 0;
  const replaced = text.replace(/"([0-9a-f]{64}:[0-9]+)"/gu, (match, symbolId) => {
    const handle = atlasSymbolHandleForId(session, symbolId);
    if (!handle) return match;
    issued += 1;
    return `"${handle}"`;
  });
  return { text: replaced, issued };
}

export function appendSymbolHandles(result, session, action, { atlasCall = true } = {}) {
  if (!session || result?.isError === true) return result;
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  const researcher = usesResearcherAtlasReadSurface(sessionToolPolicy(session));
  // Only an Atlas result names symbols; a file read may legitimately quote
  // text that merely looks like an ID.
  if (!researcher && !atlasCall) return result;
  let issued = 0;
  let text = first.text;
  // A skeleton row's [symbolId=…] selector is unquoted, so the quoted-ID pass
  // below never sees it; every role gets the short handle here.
  if (action === "code.skeleton") {
    const skeleton = compactSkeletonSymbolHandles(text, (symbolId, file) => {
      const handle = atlasSymbolHandleForId(session, symbolId);
      if (handle) rememberAtlasSymbolSourcePaths(session, [{ symbol_id: symbolId, repo_rel_path: file }]);
      return handle;
    });
    if (skeleton) {
      text = skeleton.text;
      issued += skeleton.issued;
    }
  }
  if (!researcher) {
    const replaced = replaceCanonicalSymbolIds(text, session);
    text = replaced.text;
    issued += replaced.issued;
  } else {
    text = text.replace(
      /("symbolId"\s*:\s*")([0-9a-f]{64}:[0-9]+)(")/g,
      (match, prefix, symbolId, suffix) => {
        const handle = atlasSymbolHandleForId(session, symbolId);
        if (!handle) return match;
        issued += 1;
        return `${prefix}${symbolId}${suffix},"symbolHandle":"${handle}"`;
      },
    );
    // A structure edge names its two ends as fromSymbolId / toSymbolId. An end
    // outside the listed files has no other entry in the result to take a
    // handle from, so it is given one here like any other symbol.
    text = text.replace(
      /("(from|to)SymbolId"\s*:\s*")([0-9a-f]{64}:[0-9]+)(")/g,
      (match, prefix, end, symbolId, suffix) => {
        const handle = atlasSymbolHandleForId(session, symbolId);
        if (!handle) return match;
        issued += 1;
        return `${prefix}${symbolId}${suffix},"${end}SymbolHandle":"${handle}"`;
      },
    );
    text = text.replace(/"([0-9a-f]{64}:[0-9]+)"\s*:/gu, (match, symbolId) => {
      const handle = atlasSymbolHandleForId(session, symbolId);
      if (!handle) return match;
      issued += 1;
      return `"${handle}":`;
    });
  }
  // An exhausted session strips skeleton selectors without issuing a handle,
  // so a changed text, not the issued count, decides whether to replace.
  if (text === first.text) return result;
  return annotateOwnerResultTransform({
    ...result,
    content: [{ ...first, text }, ...result.content.slice(1)],
  }, {
    kind: "atlas_symbol_handles",
    issued,
    scope: "job_bound_agent_session",
    before_chars: first.text.length,
    after_chars: text.length,
  });
}

// A result's own handle is labelled `symbol`, the word the `symbols` parameter
// takes it back under. This runs as the last presentation step: coverage,
// paging and display all read the execution field name before it. The typed
// researcher surface relabels inside its own field-name pass.
export function labelSymbolHandles(result, session) {
  if (!session || usesResearcherAtlasReadSurface(sessionToolPolicy(session))) return result;
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  const text = first.text.replace(/"symbolId"(\s*:\s*"s[1-9][0-9]{0,5}")/gu, '"symbol"$1');
  return text === first.text
    ? result
    : { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
}

export function compactResearcherTypedAtlasResult(result, session, toolName, toolArgs = {}) {
  const requested = requestedToolPolicyName(toolName, toolArgs);
  if (
    !usesResearcherAtlasReadSurface(sessionToolPolicy(session))
    || result?.isError === true
  ) {
    return result;
  }
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  const compacted = compactResearcherTypedAtlasText(first.text, {
    action: requested.suite === "atlas" ? requested.name : null,
    args: toolArgs,
    metadataOnly: researcherTypedLanguageLeversForSession(session).resultCompaction !== true,
  });
  if (!compacted) return result;
  const projected = {
    ...result,
    content: [{ ...first, text: compacted.text }, ...result.content.slice(1)],
  };
  return annotateOwnerResultTransform(
    preserveOwnerModelControlNotices(result, projected),
    {
      kind: "atlas_typed_result_compaction",
      action: requested.name || toolName,
      removed_canonical_symbol_ids: compacted.removedCanonicalSymbolIds,
      removed_digest_fields: compacted.removedDigestFields,
      removed_default_fields: compacted.removedDefaultFields,
      before_chars: first.text.length,
      after_chars: compacted.text.length,
    },
  );
}

// A generated code.skeleton outline's routine metadata, for every role. Runs
// after the researcher compaction, whose cardinality pass reads the native
// outline fields, and before source transport lifts the outline into a block.
export function compactSkeletonOutlineResult(result, action, toolArgs = {}) {
  if (action !== "code.skeleton" || result?.isError === true) return result;
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  const compacted = compactSkeletonOutlineText(first.text, { args: toolArgs });
  if (!compacted) return result;
  const projected = {
    ...result,
    content: [{ ...first, text: compacted.text }, ...result.content.slice(1)],
  };
  return annotateOwnerResultTransform(
    preserveOwnerModelControlNotices(result, projected),
    {
      kind: "atlas_skeleton_outline",
      removed_fields: compacted.removedFields,
      before_chars: first.text.length,
      after_chars: compacted.text.length,
    },
  );
}

// Last shaping of an Atlas result's headers before the model reads them: a ref
// that is nothing but its handle is delivered as the handle. This runs after
// every stage that reads a ref's fields, so those stages keep the object.
// Only the result header and a batch's child headers are touched; every other
// block is source custody and is left byte-identical.
export function flattenModelRefSurfaces(result, toolName, toolArgs = {}) {
  const content = result?.content;
  const first = content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  if (requestedToolPolicyName(toolName, toolArgs).suite !== "atlas") return result;
  let next = null;
  for (const index of [0, ...batchChildHeaderBlocks(first.text)]) {
    const block = content[index];
    if (!block || block.type !== "text" || typeof block.text !== "string") continue;
    if (!block.text.trimStart().startsWith("{") || !block.text.includes("\"ref\"")) continue;
    const structured = firstStructuredJsonValue(block.text);
    if (!structured.value || flattenBareRefSurfaces(structured.value) === 0) continue;
    next ??= [...content];
    next[index] = {
      ...block,
      text: [JSON.stringify(structured.value), structured.remainder].filter(Boolean).join("\n\n"),
    };
  }
  return next ? preserveOwnerModelControlNotices(result, { ...result, content: next }) : result;
}

// The delivered layout of an Atlas result is positional: a header block, the
// source blocks it describes in the order it lists them, and for a batch each
// item's header followed by that item's source. The block numbers the runtime
// used to assemble this restate that order, so the model is not sent them.
// Notices the runtime appended to the header (budget, checkpoints) move to one
// closing block, leaving the header block as the header alone; a citation
// stub stays with its header. Which blocks are source and which is the notice
// is recorded in `_meta`, which the model does not read and telemetry does.
//
// This runs once, where a result leaves the owner. Batch items are combined
// from whole results that still carry their block numbers.
const BLOCK_INDEX_FIELDS = new Set([
  "content_block", "contentBlock", "content_blocks", "contentBlocks", "content_next_block",
  "content_in_next_block", "contentInNextBlock", "source_blocks_follow", "sourceBlocksFollow",
]);
const REF_STUB_LINE_RE = /^\[(?:ref_hash|evidence_ref|traversal_ref) [^\n]*\]$/u;

function omitBlockIndexFields(value) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) omitBlockIndexFields(child);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (BLOCK_INDEX_FIELDS.has(key)) delete value[key];
    else omitBlockIndexFields(child);
  }
}

// A batch header lists its items only to say which blocks answer which
// request and which requests failed. Delivered, each item says that itself:
// its header names what was asked for, and a failed item is the request's
// name, the failure, and the error text. Returns each item header's block,
// whether it failed, and its label.
function batchItemHeaders(items, inherited = null) {
  const headers = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const label = typeof item.selector === "string" && item.selector ? item.selector : inherited;
    if (Array.isArray(item.items)) {
      headers.push(...batchItemHeaders(item.items, label));
      continue;
    }
    const block = (item.content_blocks ?? item.contentBlocks)?.[0];
    if (!Number.isSafeInteger(block) || block < 1) continue;
    const failed = item.is_error === true || item.isError === true;
    headers.push({
      block,
      label,
      ...(failed ? { error: String(item.error_code ?? item.errorCode ?? "unknown") } : {}),
    });
  }
  return headers;
}

// A followed ref answers with the evidence handle, what it covers, and the
// content. The rest of what the runtime attaches is its own bookkeeping: a
// success flag on a result that is not an error, the handle a second time,
// which tool stored the content, storage and handoff accounting, and paging
// arithmetic. Paging is delivered only when there is more to fetch, as the
// offset to ask for next. A search page keeps its own shape.
const GENERATED_TRAVERSAL_NOTE_RE = /source region\(s\) omitted from the inline display$/u;

function omitTraversalBookkeeping(header) {
  if (header.ok === true) delete header.ok;
  const evidence = header.evidence_ref;
  const evidenceRef = typeof evidence === "string" ? evidence : evidence?.ref;
  if (evidenceRef && header.ref === evidenceRef) delete header.ref;
  for (const field of ["source", "object_type", "handoff_line_count", "handoff_requires_slice"]) delete header[field];
  if (typeof header.note === "string" && GENERATED_TRAVERSAL_NOTE_RE.test(header.note)) delete header.note;
  if (header.page && typeof header.page === "object" && header.page.mode === "offset") {
    if (header.page.has_more === true && header.page.next_offset != null) {
      header.page = { next_offset: header.page.next_offset };
    } else delete header.page;
  }
  if (evidence && typeof evidence === "object" && !Array.isArray(evidence)) {
    for (const field of ["line_semantics", "lines", "text_lines"]) delete evidence[field];
    // What is left is the handle and the ranges it covers; the ranges stand
    // beside the handle so the handle is the same plain string as elsewhere.
    const keys = Object.keys(evidence);
    if (keys.every((key) => key === "ref" || key === "source_ranges") && typeof evidence.ref === "string") {
      header.evidence_ref = evidence.ref;
      if (Array.isArray(evidence.source_ranges)) header.source_ranges = evidence.source_ranges;
    }
  }
}

// Fields in which the runtime describes itself, not the code: the name of the
// action the caller just called, the name of the layout a result was built
// in, and a flag saying edges were computed when the edges are right there.
// `edges.computed` is delivered only as `false`, which is the one case the
// caller cannot see for itself. A traversal's page header, carried as JSON
// inside a string, only lists the windows that follow as blocks; where the
// result's evidence already states those ranges, the header is not repeated.
function omitRuntimeSelfDescription(header, action) {
  if (action === "symbol.get") delete header.action;
  if (action === "code.structure") delete header.projection;
  if (header.edges && typeof header.edges === "object" && !Array.isArray(header.edges) && header.edges.computed === true) {
    delete header.edges.computed;
    if (Object.keys(header.edges).length === 0) delete header.edges;
  }
  if (action === "traverse_ref" || action === "fetch_ref") omitTraversalBookkeeping(header);
  if (typeof header.text !== "string" || !header.text.startsWith("{")) return;
  let page;
  try {
    page = JSON.parse(header.text);
  } catch {
    return;
  }
  const windows = page?.requested_windows ?? page?.requestedWindows;
  if (!Array.isArray(windows) || windows.length === 0) return;
  const pointers = windows.every((window) => window && typeof window === "object"
    && (window.content_block != null || window.contentBlock != null) && window.content == null);
  for (const window of windows) {
    if (!window || typeof window !== "object") continue;
    omitBlockIndexFields(window);
    delete window.content_line_format;
    delete window.contentLineFormat;
  }
  const ranges = header.source_ranges ?? header.evidence_ref?.source_ranges;
  if (pointers && Array.isArray(ranges) && ranges.length === windows.length) delete header.text;
  else header.text = JSON.stringify(page);
}

// The one name a single symbol.get asked for, in whichever field the caller
// used. Several names are a batch, and a handle needs no label.
function singleSymbolLabel(toolArgs) {
  const args = toolArgs?.args && typeof toolArgs.args === "object" ? toolArgs.args : toolArgs;
  for (const field of ["names", "symbols"]) {
    const list = args?.[field];
    if (Array.isArray(list)) return list.length === 1 && typeof list[0] === "string" ? list[0].trim() : null;
  }
  const single = args?.name ?? args?.symbolRef?.name ?? args?.symbol_ref?.name ?? null;
  return typeof single === "string" && single.trim() ? single.trim() : null;
}

// A handle (`s12`) labels an item as its symbol; anything else is the name
// the caller asked for.
function batchItemLabel(label) {
  if (!label) return {};
  return /^s\d+$/u.test(label) ? { symbol: label } : { name: label };
}

function splitHeaderRemainder(remainder) {
  const stubs = [];
  const notices = [];
  for (const part of String(remainder || "").split(/\n{2,}/u).map((text) => text.trim()).filter(Boolean)) {
    (notices.length === 0 && REF_STUB_LINE_RE.test(part) ? stubs : notices).push(part);
  }
  return { stubs, notices };
}

export function deliveredAtlasResultLayout(result, toolName, toolArgs = {}) {
  const content = result?.content;
  const first = content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  if (requestedToolPolicyName(toolName, toolArgs).suite !== "atlas") return result;
  if (!first.text.startsWith("{")) return result;
  const top = firstStructuredJsonValue(first.text);
  if (!top.value || typeof top.value !== "object" || Array.isArray(top.value)) return result;
  const items = batchItemHeaders(top.value.items)
    .filter(({ block }) => content[block]?.type === "text" && typeof content[block].text === "string");
  const childHeaders = items.map(({ block }) => block);
  const headerBlocks = [0, ...childHeaders];
  const next = [...content];
  for (const { block, label, error } of items) {
    const text = content[block].text;
    if (error) {
      next[block] = { ...content[block], text: `${JSON.stringify({ ...batchItemLabel(label), error })}\n${text}` };
      continue;
    }
    const child = firstStructuredJsonValue(text);
    if (!text.startsWith("{") || !child.value || typeof child.value !== "object" || Array.isArray(child.value)) continue;
    omitBlockIndexFields(child.value);
    const named = batchItemLabel(label);
    const header = named.name && child.value.name == null ? { ...named, ...child.value } : child.value;
    next[block] = { ...content[block], text: [JSON.stringify(header), child.remainder].filter(Boolean).join("\n\n") };
  }
  omitBlockIndexFields(top.value);
  if (items.length > 0) delete top.value.items;
  const requested = requestedToolPolicyName(toolName, toolArgs);
  omitRuntimeSelfDescription(top.value, requested.name);
  // A single symbol is labelled like a batch item: with the name asked for.
  if (requested.name === "symbol.get" && items.length === 0 && result?.isError !== true
    && top.value.name == null && (top.value.symbol != null || top.value.path != null)) {
    const named = batchItemLabel(singleSymbolLabel(toolArgs));
    if (named.name) top.value = { ...named, ...top.value };
  }
  const { stubs, notices } = splitHeaderRemainder(top.remainder);
  next[0] = { ...first, text: [JSON.stringify(top.value), ...stubs].join("\n\n") };
  const headers = headerBlocks.map((block, position) => {
    const end = headerBlocks[position + 1] ?? content.length;
    const source = [];
    // A batch's top header owns no source of its own; each item's header does.
    if (!(block === 0 && childHeaders.length > 0)) {
      for (let index = block + 1; index < end; index += 1) {
        if (content[index]?.type === "text") source.push(index);
      }
    }
    const failure = items.find((item) => item.block === block)?.error;
    return { block, source: failure ? [] : source, ...(failure ? { error: failure } : {}) };
  });
  let notice = null;
  if (notices.length > 0) {
    notice = next.length;
    next.push({ type: "text", text: notices.join("\n\n") });
  }
  // A batch header with nothing left to say is not delivered: the batch reads
  // as its items, each under its own header, the way a single symbol does. It
  // stays when it carries the note and excluded selectors of an over-cap batch.
  const shift = items.length > 0 && stubs.length === 0 && Object.keys(top.value).length === 0 ? 1 : 0;
  const delivered = {
    ...result,
    content: next.slice(shift),
    _meta: {
      ...(result?._meta && typeof result._meta === "object" ? result._meta : {}),
      posseResultBlocks: {
        headers: headers.slice(shift).map((header) => ({
          ...header, block: header.block - shift, source: header.source.map((index) => index - shift),
        })),
        notice: notice == null ? null : notice - shift,
      },
    },
  };
  return preserveOwnerModelControlNotices(result, delivered);
}

export function normalizeResearcherTypedAtlasResultFieldNames(result, session, toolName, toolArgs = {}) {
  // Error results are model-visible too: an all-failed symbol.get batch is
  // isError at the envelope and still carries a structured header.
  if (!usesResearcherAtlasReadSurface(sessionToolPolicy(session))) return result;
  const first = result?.content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return result;
  const requested = requestedToolPolicyName(toolName, toolArgs);
  const normalized = normalizeResearcherTypedAtlasFieldNames(first.text, {
    action: requested.suite === "atlas" ? requested.name : null,
  });
  if (!normalized) return result;
  const content = [{ ...first, text: normalized.text }, ...result.content.slice(1)];
  let renamedFields = normalized.renamedFields;
  // A batched result carries one child header per item in its own block. Those
  // headers are model-visible facade payload too; every other block is source
  // custody and is left byte-identical.
  for (const index of batchChildHeaderBlocks(normalized.text)) {
    const block = content[index];
    if (!block || block.type !== "text" || typeof block.text !== "string") continue;
    const childNormalized = normalizeResearcherTypedAtlasFieldNames(block.text, {
      action: requested.suite === "atlas" ? requested.name : null,
    });
    if (!childNormalized) continue;
    content[index] = { ...block, text: childNormalized.text };
    renamedFields += childNormalized.renamedFields;
  }
  const projected = { ...result, content };
  return annotateOwnerResultTransform(
    preserveOwnerModelControlNotices(result, projected),
    {
      kind: "atlas_typed_field_names",
      action: requested.name || toolName,
      renamed_fields: renamedFields,
      before_chars: first.text.length,
      after_chars: normalized.text.length,
    },
  );
}

/**
 * Block indexes holding a batched result's per-item headers.
 *
 * @param {string} headerText
 * @returns {number[]}
 */
function batchChildHeaderBlocks(headerText) {
  let parsed;
  try {
    parsed = JSON.parse(headerText.split("\n\n")[0]);
  } catch {
    return [];
  }
  if (!parsed || !Array.isArray(parsed.items)) return [];
  return parsed.items
    .map(item => (Array.isArray(item?.content_blocks) ? item.content_blocks[0] : null))
    .filter(index => Number.isSafeInteger(index) && index > 0);
}
