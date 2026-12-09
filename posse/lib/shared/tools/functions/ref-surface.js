import { normalizeHashRefAlias } from "../../../catalog/hash-store.js";

export const HASH_REF_SURFACE_KINDS = Object.freeze({
  EVIDENCE: "evidence",
  TRAVERSAL: "traversal",
});

const HASH_REF_SURFACE_SUFFIX_RE = /\n+\[(?:ref_hash|evidence_ref|traversal_ref) [^\n]*\]\s*$/i;

function normalizedRef(value) {
  return normalizeHashRefAlias(value);
}

export function evidenceRefSurface(ref, _options = {}) {
  const normalized = normalizedRef(ref);
  if (!normalized) return null;
  return { ref: normalized };
}

export function traversalRefSurface(ref, {
  kind = "continuation",
  offset = null,
  limit = null,
  search = null,
  searchMode = null,
  ranks = null,
  count = null,
} = {}) {
  const normalized = normalizedRef(ref);
  if (!normalized) return null;
  return {
    ref: normalized,
    kind: String(kind || "continuation"),
    ...(offset != null && Number.isFinite(Number(offset)) ? { offset: Math.max(0, Number(offset)) } : {}),
    ...(limit != null && Number.isFinite(Number(limit)) ? { limit: Math.max(1, Number(limit)) } : {}),
    ...(search ? { search: String(search) } : {}),
    ...(searchMode ? { search_mode: String(searchMode) } : {}),
    ...(ranks ? { ranks: String(ranks) } : {}),
    ...(count != null && Number.isFinite(Number(count)) ? { count: Math.max(0, Number(count)) } : {}),
  };
}

// What the model reads. Inside the runtime a ref travels as an object so the
// stages that build a result can attach what they know about it. By the time
// a result is delivered, an object holding nothing but `ref` says no more
// than the handle does, so it is delivered as the handle: `"#6qzs"`, the same
// string the model passes back. A ref that still carries something (a
// continuation's kind and range, a non-citable marker) keeps its fields.
const REF_SURFACE_FIELDS = new Set(["evidence_ref", "traversal_ref"]);
const REF_SURFACE_LIST_FIELDS = new Set(["evidence_refs", "traversal_refs"]);

function bareRefHandle(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "ref" && typeof value.ref === "string" && value.ref
    ? value.ref
    : null;
}

// Flattens in place and returns how many refs were flattened.
export function flattenBareRefSurfaces(value) {
  if (!value || typeof value !== "object") return 0;
  let flattened = 0;
  for (const [key, child] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    if (REF_SURFACE_FIELDS.has(key)) {
      const handle = bareRefHandle(child);
      if (handle) {
        value[key] = handle;
        flattened += 1;
        continue;
      }
    } else if (REF_SURFACE_LIST_FIELDS.has(key) && Array.isArray(child)) {
      child.forEach((entry, index) => {
        const handle = bareRefHandle(entry);
        if (!handle) return;
        child[index] = handle;
        flattened += 1;
      });
    }
    flattened += flattenBareRefSurfaces(child);
  }
  return flattened;
}

export function renderEvidenceRefStub({ ref } = {}) {
  const surface = evidenceRefSurface(ref);
  if (!surface) return "";
  return `\n\n[evidence_ref ${surface.ref}]`;
}

export function renderTraversalRefStub({ ref, kind = "continuation", sizeChars = null } = {}) {
  const surface = traversalRefSurface(ref, { kind });
  if (!surface) return "";
  const size = sizeChars != null && Number.isFinite(Number(sizeChars))
    ? ` chars=${Math.max(0, Number(sizeChars))}`
    : "";
  return `\n\n[traversal_ref ${surface.ref} kind=${String(kind || "continuation").replace(/[^0-9A-Za-z_.:-]+/g, "_")}${size}]`;
}

export function stripHashRefSurfaceSuffix(value) {
  let stripped = String(value ?? "");
  while (HASH_REF_SURFACE_SUFFIX_RE.test(stripped)) {
    stripped = stripped.replace(HASH_REF_SURFACE_SUFFIX_RE, "");
  }
  return stripped;
}

export function hashRefSurfaceInput(args = {}) {
  const canonical = args.traversal_refs
    ?? args.traversalRefs
    ?? args.traversal_ref
    ?? args.traversalRef
    ?? null;
  return {
    value: canonical ?? args.refs ?? args.hashes ?? args.ref ?? args.hash ?? null,
    requested_capability: canonical != null ? HASH_REF_SURFACE_KINDS.TRAVERSAL : "legacy",
  };
}
