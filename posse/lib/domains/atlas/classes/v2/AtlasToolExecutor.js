import { appendRunTelemetry } from "../../../../shared/telemetry/functions/run-telemetry.js";
import { stripAtlasPrefix } from "../../../../shared/tools/functions/atlas-tool-name.js";
// @ts-check
//
// Central ATLAS tool execution coordinator. Protocol layers (MCP, embedded
// providers, prefetch) should route ATLAS tool calls through this object so
// queueing, dedupe, telemetry, and conductor ownership stay in one place.

import { COMPACT_RELATIONSHIP_PROJECTION } from "../../../../catalog/atlas-presentation.js";
import { AsyncResourceGate } from "../../../../shared/concurrency/classes/AsyncGate.js";
import { ATLAS_MUTATION_PATH_FIELDS } from "../../../../catalog/tools/filesystem-mutations.js";
import { getSharedConductor } from "../../functions/v2/parse/conductor.js";
import { ATLAS_TOOL_ACTIONS } from "../../functions/v2/contracts/tool-params.js";
import { ATLAS_MAIN_GENERATION_ACCOUNTED_SKIP_REASONS } from "../../functions/v2/contracts/jobs.js";
import { normalizeAtlasIdentifier } from "../../functions/v2/contracts/identifiers.js";
import { foldAtlasUnifiedSelectors } from "../../functions/v2/contracts/unified-selectors.js";
import { withDescriptiveSearchSemantic } from "../../functions/v2/contracts/search-defaults.js";
import { atlasNestedAction, atlasNestedActionArgKeys } from "../../../../shared/tools/functions/atlas-nested-action.js";
import { normalizeCodeLensContextLines } from "../../functions/v2/retrieval/code.js";
import { codeSurveyPathError } from "../../functions/v2/retrieval/survey.js";
import { recordAtlasUsageEvent } from "../../functions/v2/retrieval/usage.js";
import {
  ledgerBranchForWi,
  ledgerDbPath,
  mainViewPath,
  worktreeViewPath,
} from "../../functions/v2/runtime-paths.js";
import { resolveTargetBranchAsync } from "../../../git/functions/target-branch.js";
import {
  ATLAS_EXECUTE_TOOL_CONTRACT_VERSION,
  runAtlasNativeMethodAsync,
} from "../../functions/v2/native/invoke.js";
import {
  repairNativeViewMigration,
} from "../../functions/v2/native/view-read.js";
import { buildNativeVectorBridge } from "../../functions/v2/embeddings/native-vector-bridge.js";
import { seedWorkItemEmbeddingStore } from "../../functions/v2/embeddings/wi-seed.js";
import { embeddingStoreGatePath, runIfEmbeddingStoreFree } from "../../functions/v2/embeddings/store-gate.js";
import { ATLAS_EMBEDDING_STORE_BUSY_REASON } from "../../../../catalog/atlas.js";
import { grepIndexedSource } from "../../functions/v2/retrieval/nonindexed-grep.js";
import {
  applyPathQualityPriors,
  pathQualityPriorsEnabled,
} from "../../functions/v2/retrieval/path-priors.js";
import { boundSymbolSearchEnvelope, stripSearchDiagnostics } from "../../functions/v2/retrieval/search.js";
import { projectCompactSymbolRelationships } from "../../functions/v2/retrieval/compact-presentation.js";
import {
  attachScopeBeam,
  markScopeBeamDegraded,
  scopeBeamConfig,
  scopeBeamMaxFiles,
  SCOPE_BEAM_STRUCTURE_FILE_LIMIT,
  symbolSearchHasUnusedSlots,
  symbolSearchLimit,
} from "../../functions/v2/retrieval/search-beam.js";
import { resolveVendoredSourcePromotions } from "../../functions/v2/retrieval/vendored-dependencies.js";
import { AtlasToolDispatchCache } from "./AtlasToolDispatchCache.js";
import fs from "node:fs";

const REFRESH_BARRIER_EXEMPT_ACTIONS = new Set([
  "memory.store", "memory.get", "memory.feedback", "memory.surface",
  "agent.feedback.query", "policy.get", "policy.set", "usage.stats",
]);
import path from "node:path";
import { ATLAS_GATEWAY_FAMILIES } from "../../../../catalog/atlas-tools.js";
import {
  ATLAS_VECTOR_BRIDGE_DEADLINE_FALLBACK,
  ATLAS_VECTOR_BRIDGE_DEADLINE_MS,
} from "../../../../catalog/atlas.js";
import { ATLAS_WRITE_SLOT_ACTIONS } from "../../../../catalog/tool-surface/roles.js";

const DEFAULT_DEDUPE_WINDOW_MS = 1500;
const DEFAULT_WAIT_MS = 120_000;
const DEFAULT_DEDUPE_MAX = 256;
const DEFAULT_DISPATCH_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_DISPATCH_CACHE_MAX = 256;
const DEFAULT_SEMANTIC_REPEAT_MAX = 1024;
export const DEFAULT_SEMANTIC_FILE_LEXICAL_OVERLAP_WEIGHT = 0.75;

const ATLAS_SEMANTIC_REPEAT_ACTIONS = new Set([
  "symbol.search",
  "code.lens",
]);

const ATLAS_READONLY_DEDUPE_ACTIONS = new Set([
  "query",
  "code",
  "repo",
  "agent",
  "action.search",
  "manual",
  "info",
  "symbol.search",
  "symbol.card",
  "symbol.callers",
  "symbol.get",
  "slice.build",
  "context",
  "context.summary",
  "agent.context",
  "repo.status",
  "repo.overview",
  "repo.quality",
  "code.skeleton",
  "code.lens",
  "code.window",
  "code.structure",
  "code.db",
  "file.read",
  "review.risk",
  "memory.get",
  "policy.get",
  "runtime.queryoutput",
  "usage.stats",
]);

// Process-level write gate: these actions take the write slot on this
// executor's per-repo gate. Broader than the conductor's ledger-mutation set
// (memory.feedback belongs here — it serializes in-process — but is lane-safe
// on the reader thread). Every entry must be a registered action (pinned by
// the parity suite).
export const ATLAS_BLOCKING_ACTIONS = ATLAS_WRITE_SLOT_ACTIONS;

const ATLAS_GATEWAY_ACTIONS = new Set(ATLAS_GATEWAY_FAMILIES);
const ATLAS_REPO_PATH_SCALAR_FIELDS = new Set([
  "file",
  "filePath",
  "path",
  "failingTestPath",
]);
const ATLAS_REPO_PATH_LIST_FIELDS = new Set([
  "directories",
  "editedFiles",
  "fileRelPaths",
  "focusPaths",
  "paths",
  "targetFiles",
]);
const ATLAS_NATIVE_COMPLETE_TOOL_ACTIONS = new Set([
  "symbol.search",
  "tree.scope",
  "code.skeleton",
  "code.lens",
  "code.structure",
  "code.survey",
  "symbol.overview", "symbol.callers",
]);

const DISPATCH_CACHE_POLICIES = Object.freeze({
  NEVER: "never",
  INFLIGHT_ONLY: "inflightOnly",
});

const ATLAS_DISPATCH_CACHE_POLICIES = new Map([
  ["action.search", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["manual", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["info", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["symbol.search", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["symbol.card", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["symbol.callers", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["symbol.get", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["slice.build", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["slice.refresh", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["context", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["context.summary", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["repo.status", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["repo.overview", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["repo.quality", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["tree.overview", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["tree.branch", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["tree.scope", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["tree.expand", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["code.skeleton", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["code.lens", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["code.structure", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["code.db", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["review.delta", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["review.analyze", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
  ["review.risk", DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY],
]);

function stableStringify(value) {
  if (value === undefined || value == null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function cloneJson(value) {
  if (!value || typeof value !== "object") return value;
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function mcpTextResult(text, isError = false) {
  return {
    content: [{ type: "text", text: String(text || "") }],
    isError: !!isError,
  };
}

function successfulAtlasToolResult(value) {
  if (!value || value.ok === false) return false;
  const result = value.result || value;
  if (result?.isError === true) return false;
  const text = Array.isArray(result?.content)
    ? result.content.map((entry) => String(entry?.text || "")).join("")
    : "";
  return !/^(?:Error:|AUDIT ERROR:)/i.test(text.trimStart());
}

function semanticRepeatScope(request, repoKey) {
  const session = request.session || {};
  const boot = session.bootConfig || session;
  const source = request.source && typeof request.source === "object" ? request.source : {};
  const identity = source.agentCallId
    ?? source.agent_call_id
    ?? boot.agentCallId
    ?? boot.agent_call_id
    ?? boot.attemptId
    ?? boot.attempt_id
    ?? session.sessionId
    ?? session.session_id
    ?? session.id
    ?? null;
  return identity == null || String(identity).trim() === ""
    ? null
    : `${repoKey}|scope=${String(identity).trim()}`;
}

// code.lens renders lines read from disk, and only the write tools bump the
// write epoch. Pin a remembered repeat to the file it read, so an edit made
// any other way (shell formatter, codegen, provider-native patch) is read
// again instead of being answered "already surfaced".
function semanticRepeatSourcePath(action, args, value = null) {
  if (action !== "code.lens") return null;
  if (typeof args?.file === "string" && args.file) return args.file;
  if (!value) return null;
  try {
    const rel = JSON.parse(String(value.result?.content?.[0]?.text || ""))?.repo_rel_path;
    return typeof rel === "string" && rel ? rel : null;
  } catch {
    return null;
  }
}

function sourceFileSignature(root, relPath) {
  try {
    const stat = fs.statSync(path.resolve(root, relPath), { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return "missing";
  }
}

function duplicateSuppressedToolResult(action) {
  return {
    result: mcpTextResult(JSON.stringify({
      action,
      status: "covered",
      duplicateSuppressed: true,
      alreadySurfaced: true,
      message: "An identical successful call already surfaced this evidence in the current agent session. Reuse that result or make a materially different selection. This does not mean the symbol or query was not found.",
    }), false),
    ok: true,
    errorMsg: null,
  };
}

function conductorEnvelopeToToolResult(envelope) {
  if (!envelope || typeof envelope !== "object") {
    return { result: mcpTextResult("Error: ATLAS v2 dispatch returned no envelope", true), ok: false };
  }
  if (envelope.ok === false || envelope.error) {
    const structuredError = {
      code: String(envelope.error?.code || "atlas_tool_error"),
      message: String(envelope.error?.message || envelope.error?.code || "v2 backend error"),
      ...(envelope.error?.details === undefined ? {} : { details: envelope.error.details }),
    };
    const message = structuredError.message;
    return {
      result: {
        ...mcpTextResult(`Error: ATLAS v2 ${envelope.action || ""}: ${message}`, true),
        structuredContent: { error: structuredError },
        _meta: { atlasError: structuredError },
      },
      ok: false,
      errorMsg: String(message),
    };
  }
  const data = envelope.data === undefined ? {} : envelope.data;
  const runtimeTelemetry = envelope?.meta?.runtimeTelemetry
    && typeof envelope.meta.runtimeTelemetry === "object"
    ? cloneJson(envelope.meta.runtimeTelemetry)
    : null;
  const visibleMeta = modelVisibleAtlasMeta(envelope.meta);
  const payload = visibleMeta && data && typeof data === "object" && !Array.isArray(data)
    ? { ...data, _meta: visibleMeta }
    : data;
  // Compact on purpose: pretty-printing inflated every agent-facing tool
  // result by double-digit percent for zero information (2026-07 A/B).
  let text;
  try { text = JSON.stringify(payload); }
  catch { text = String(payload); }
  const result = mcpTextResult(text, false);
  if (data?.batch === true && Array.isArray(data.items)) {
    result._meta = {
      atlasBatch: {
        item_count: Number(data.itemCount || data.items.length),
        succeeded: Number(data.succeeded || 0),
        failed: Number(data.failed || 0),
        items: data.items.slice(0, 4).map((item) => ({
          index: Number(item?.index || 0),
          ok: item?.ok === true,
          target: item?.target || null,
          error_code: item?.error?.code || null,
        })),
      },
    };
  }
  return {
    result,
    ok: true,
    errorMsg: null,
    ...(runtimeTelemetry ? { executor: { native: runtimeTelemetry } } : {}),
  };
}

function compactRelationshipEnvelope(envelope, args = {}) {
  if (args.projection !== COMPACT_RELATIONSHIP_PROJECTION || envelope?.ok === false || envelope?.error) return envelope;
  let input = envelope?.data;
  if (!Array.isArray(input?.entries)) {
    if ((args.mode || "caller") !== "caller" || !Array.isArray(input?.callers)) {
      return {
        ok: false,
        action: "symbol.callers",
        versionId: envelope?.versionId || "",
        error: {
          code: "atlas_upgrade_required",
          message: "This Atlas binary does not support compact reference relationships; upgrade Atlas before issuing this mode.",
        },
      };
    }
    input = {
      entries: input.callers.map((caller) => ({
        relationship: "caller",
        file: caller.repoRelPath,
        symbolId: caller.symbolId,
        name: caller.qualifiedName || caller.name,
      })),
      meta: {
        pagination: {
          offset: Number(input.offset) || 0,
          limit: Number(input.limit) || 20,
          returned: input.callers.length,
          hasMore: input.hasMore === true,
          nextOffset: input.nextOffset ?? null,
          indexVersion: envelope?.versionId || "",
        },
        indexIncomplete: input.indexTruncated === true,
      },
    };
  }
  try {
    const projected = projectCompactSymbolRelationships(input, {
      mode: args.mode || "caller",
      limit: args.limit,
      offset: args.offset,
      indexVersion: envelope?.versionId,
      expectedIndexVersion: args.indexVersion,
      indexIncomplete: input?.meta?.indexIncomplete,
    });
    return {
      ...envelope,
      data: projected.data,
      ...(projected.meta ? { meta: { ...(envelope.meta || {}), ...projected.meta } } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      action: "symbol.callers",
      versionId: envelope?.versionId || "",
      error: {
        code: String(error?.code || "compact_relationship_projection_failed"),
        message: String(error?.message || "Could not project compact symbol relationships"),
      },
    };
  }
}

function modelVisibleAtlasMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const visible = { ...meta };
  // Compatibility guard for installed native binaries predating removal of
  // the runtime ladder. Ordering/rung coaching is not result evidence and was
  // causing repeated retrieval loops when paperclipped onto code responses.
  delete visible.ladderPolicy;
  delete visible.runtimeTelemetry;
  return Object.keys(visible).length > 0 ? visible : null;
}

export function nativeSymbolSearchArgs(action, args = {}) {
  if (action !== "symbol.search") return args;

  // Atlas keeps 0.0 as the native compatibility default. The client enables
  // the balanced semantic ranking profile verified for Atlas 0.1.19. Nullish
  // selection is deliberate: an explicit caller value, including 0, wins.
  const effectiveArgs = args.semantic === true && args.fileLexicalOverlapWeight == null
    ? {
        ...args,
        fileLexicalOverlapWeight: DEFAULT_SEMANTIC_FILE_LEXICAL_OVERLAP_WEIGHT,
      }
    : args;

  if (!pathQualityPriorsEnabled(effectiveArgs)) return effectiveArgs;

  const callerLimit = Math.max(
    1,
    Math.min(Math.trunc(Number(effectiveArgs.limit) || 50), 500),
  );
  const vectorLimit = Math.max(
    0,
    Math.trunc(Number(effectiveArgs.vectorCandidateLimit) || 0),
  );
  const fileWindow = Math.max(
    0,
    Math.trunc(Number(effectiveArgs.hierarchicalFileLimit) || 0),
  );
  const candidatePoolLimit = Math.min(500, Math.max(
    callerLimit,
    vectorLimit,
    callerLimit * 2,
    fileWindow * 4,
  ));
  return candidatePoolLimit === callerLimit
    ? effectiveArgs
    : { ...effectiveArgs, limit: candidatePoolLimit };
}

function nativeCompleteToolArgs(action, args = {}) {
  const effectiveArgs = nativeSymbolSearchArgs(action, args);
  if (action !== "code.lens" && action !== "code.window") return effectiveArgs;
  const normalizeSelection = (selection) => {
    if (!selection || typeof selection !== "object") return selection;
    const normalized = Array.isArray(selection.identifiersToFind)
      ? {
          ...selection,
          identifiersToFind: selection.identifiersToFind.map((value) => (
            normalizeAtlasIdentifier(value) || value
          )),
        }
      : selection;
    return action === "code.lens"
      ? { ...normalized, contextLines: normalizeCodeLensContextLines(selection.contextLines) }
      : normalized;
  };
  const normalized = normalizeSelection(effectiveArgs);
  if (!Array.isArray(effectiveArgs.items)) return normalized;
  return {
    ...normalized,
    items: effectiveArgs.items.map(normalizeSelection),
  };
}

function applyNativeSymbolSearchPriors(envelope, args = {}, repoRoot = null) {
  if (!pathQualityPriorsEnabled(args) || envelope?.ok === false || envelope?.error) return envelope;
  const vendoredPromotions = args.filterToolingPaths === true && repoRoot
    ? resolveVendoredSourcePromotions(repoRoot)
    : [];
  if (envelope?.meta?.pathPriors?.enabled && vendoredPromotions.length === 0) return envelope;
  const items = Array.isArray(envelope?.data?.items) ? envelope.data.items : null;
  if (!items) return envelope;
  const callerLimit = Math.max(1, Math.min(Math.trunc(Number(args.limit) || 50), 500));
  const entries = items.map((item, index) => ({
    id: String(item?.symbolId || item?.id || `native-symbol-${index}`),
    score: Number.isFinite(Number(item?.ranking?.pathPrior?.rawFusedScore))
      ? Number(item.ranking.pathPrior.rawFusedScore)
      : (Number.isFinite(Number(item?.score)) ? Number(item.score) : 1 / (RRF_SCORE_K + index + 1)),
    payload: item,
    contributions: {},
  }));
  const rawScoreById = new Map(entries.map((entry) => [entry.id, entry.score]));
  const result = applyPathQualityPriors(entries, {
    query: String(args.query || ""),
    plan: envelope?.meta?.queryPlan || null,
    options: { ...args, vendoredPromotions },
    rawScoreById,
  });
  const rankedItems = result.entries.slice(0, callerLimit).map((entry) => ({
    ...entry.payload,
    score: Number(entry.score.toFixed(12)),
    ranking: {
      ...(entry.payload?.ranking && typeof entry.payload.ranking === "object" ? entry.payload.ranking : {}),
      pathPrior: entry.pathPrior,
    },
  }));
  const originalTotal = Number(envelope?.data?.total);
  const total = Number.isFinite(originalTotal) ? originalTotal : items.length;
  const pathPriors = {
    ...result.summary,
    callerLimit,
    deliveredCandidatePool: items.length,
  };
  return {
    ...envelope,
    data: {
      ...envelope.data,
      items: rankedItems,
      total,
      truncated: total > rankedItems.length || result.entries.length > rankedItems.length,
    },
    meta: {
      ...(envelope.meta || {}),
      pathPriors,
      scoreScheme: {
        ...(envelope?.meta?.scoreScheme || {}),
        score: "path_prior_adjusted_rrf",
        rawScore: "ranking.pathPrior.rawFusedScore",
      },
    },
  };
}

const RRF_SCORE_K = 60;

function withDedupeMarker(value, mode) {
  const cloned = cloneJson(value);
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return cloned;
  return {
    ...cloned,
    executor: {
      ...(cloned.executor || {}),
      deduped: mode,
    },
  };
}

function withExecutorDiagnostics(value, diagnostics = {}) {
  const cloned = cloneJson(value);
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return cloned;
  return {
    ...cloned,
    executor: {
      ...(cloned.executor || {}),
      ...diagnostics,
    },
  };
}

function withDispatchCacheMarker(value) {
  const cloned = withDedupeMarker(value, "cache");
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return cloned;
  return {
    ...cloned,
    executor: {
      ...(cloned.executor || {}),
      cache: {
        ...(cloned.executor?.cache || {}),
        hit: true,
        source: "dispatch",
        state: "ready",
      },
    },
  };
}

function withDispatchWaitingMarker(value) {
  const cloned = withDedupeMarker(value, "waiting");
  if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) return cloned;
  return {
    ...cloned,
    executor: {
      ...(cloned.executor || {}),
      cache: {
        ...(cloned.executor?.cache || {}),
        hit: true,
        source: "dispatch",
        state: "waiting",
      },
    },
  };
}


function resolveAtlasAction(toolName = "") {
  const stripped = stripAtlasPrefix(toolName);
  if (ATLAS_TOOL_ACTIONS.includes(/** @type {any} */ (stripped))) return stripped;
  const lowered = stripped.toLowerCase();
  for (const candidate of ATLAS_TOOL_ACTIONS) {
    if (String(candidate).toLowerCase() === lowered) return candidate;
  }
  return stripped;
}

function gatewayEffectiveAction(action, args = {}) {
  if (!ATLAS_GATEWAY_ACTIONS.has(action)) return action;
  // Resolve key and value spellings exactly as dispatch does so the
  // blocking/dedupe gates classify the SAME action dispatch will execute
  // (a spelling read here but not there slips a mutation through the read path).
  return atlasNestedAction(args) || action;
}

function dispatchCachePolicyFor(action) {
  return ATLAS_DISPATCH_CACHE_POLICIES.get(String(action || "").toLowerCase()) || DISPATCH_CACHE_POLICIES.NEVER;
}

function gatewaySelectorKeysFor(action, args = {}) {
  if (!ATLAS_GATEWAY_ACTIONS.has(action) || !args || typeof args !== "object") return [];
  return atlasNestedActionArgKeys(args);
}

function directReadEligible(action, args = {}) {
  if (ATLAS_GATEWAY_ACTIONS.has(action)) return false;
  // memory.feedback writes memory.db, not the ledger/view. It still needs the
  // resolved read context so the reader lane can locate the repository-owned
  // memory store; the outer write gate serializes it with other ATLAS work.
  if (ATLAS_BLOCKING_ACTIONS.has(action) && action !== "memory.feedback") return false;
  if (gatewayEffectiveAction(action, args) !== action) return false;
  if (String(action || "").startsWith("buffer.") || String(action || "").startsWith("runtime.")) return false;
  if (action === "memory.store") return false;
  if (action === "policy.set" || action === "agent.feedback") return false;
  return true;
}

function normalizeRepoKey(value) {
  let text = String(value || "global").replace(/\\/g, "/").trim();
  // Windows paths are case-insensitive but drive-letter casing varies between
  // process.cwd(), settings, and MCP boot config — `C:/repo` vs `c:/repo`
  // would split the per-repo gate into two independent queues (no mutual
  // exclusion) and fracture the dedupe/dispatch caches. Mirrors sqlite-gate's
  // normalizeSqlitePath.
  if (process.platform === "win32") text = text.toLowerCase();
  return text || "global";
}

function repoRootFromLedgerPath(ledgerPath, fallback) {
  const resolved = path.resolve(String(ledgerPath || ""));
  const atlasDir = path.dirname(resolved);
  // The ledger sits in .posse/db/atlas, or .posse/atlas in an older checkout.
  const parent = path.dirname(atlasDir);
  const posseDir = path.basename(parent) === "db" ? path.dirname(parent) : parent;
  if (path.basename(resolved) === "ledger.db"
    && path.basename(atlasDir) === "atlas"
    && path.basename(posseDir) === ".posse") {
    return path.dirname(posseDir);
  }
  return String(fallback || "");
}

function requestRepoPathRoots(request = {}) {
  const config = request.config && typeof request.config === "object" ? request.config : {};
  const session = request.session && typeof request.session === "object" ? request.session : {};
  const boot = session.bootConfig && typeof session.bootConfig === "object"
    ? session.bootConfig
    : session;
  const candidates = [
    config.readRoot,
    boot.cwd,
    config.cwd,
    config.projectRoot,
    boot.projectRoot,
  ];
  return [...new Set(candidates
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .map((value) => path.resolve(value)))]
    .sort((left, right) => right.length - left.length);
}

function canonicalizeAbsoluteRepoPath(value, roots, field) {
  if (typeof value !== "string") return value;
  const candidate = value.trim();
  if (!path.isAbsolute(candidate)) return value;
  const resolved = path.resolve(candidate);
  for (const root of roots) {
    const relative = path.relative(root, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    return relative.replace(/\\/g, "/");
  }
  throw new Error(`ATLAS ${field} absolute path is outside the active repository roots.`);
}

function canonicalizeAtlasRepoPaths(args, roots) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  let changed = false;
  const normalized = { ...args };
  for (const field of ATLAS_REPO_PATH_SCALAR_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(normalized, field)) continue;
    const next = canonicalizeAbsoluteRepoPath(normalized[field], roots, field);
    if (next !== normalized[field]) {
      normalized[field] = next;
      changed = true;
    }
  }
  for (const field of ATLAS_REPO_PATH_LIST_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(normalized, field)) continue;
    const current = normalized[field];
    if (Array.isArray(current)) {
      const next = current.map((value) => canonicalizeAbsoluteRepoPath(value, roots, field));
      if (next.some((value, index) => value !== current[index])) {
        normalized[field] = next;
        changed = true;
      }
    } else {
      const next = canonicalizeAbsoluteRepoPath(current, roots, field);
      if (next !== current) {
        normalized[field] = next;
        changed = true;
      }
    }
  }
  for (const field of ["sliceContext", "symbolRef"]) {
    if (!normalized[field] || typeof normalized[field] !== "object" || Array.isArray(normalized[field])) continue;
    const next = canonicalizeAtlasRepoPaths(normalized[field], roots);
    if (next !== normalized[field]) {
      normalized[field] = next;
      changed = true;
    }
  }
  for (const field of ["items", "symbolRefs"]) {
    if (!Array.isArray(normalized[field])) continue;
    const current = normalized[field];
    const next = current.map((value) => canonicalizeAtlasRepoPaths(value, roots));
    if (next.some((value, index) => value !== current[index])) {
      normalized[field] = next;
      changed = true;
    }
  }
  return changed ? normalized : args;
}

function normalizeWorkItemKey(value) {
  if (value == null) return null;
  const text = String(value || "").trim();
  if (!text) return null;
  const id = text.replace(/^wi[-:]/i, "");
  return id ? `wi-${id}` : null;
}

function maybeWorkItemKey(value) {
  if (typeof value === "number" && Number.isFinite(value)) return normalizeWorkItemKey(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^wi[-:]/i.test(text) || /^\d+$/.test(text)) return normalizeWorkItemKey(text);
  return null;
}

function workItemKeyForRequest(request = {}) {
  const config = request.config || {};
  const session = request.session || {};
  const boot = session.bootConfig || session || {};
  const source = request.source && typeof request.source === "object" ? request.source : {};
  return normalizeWorkItemKey(
    request.workItemId
    ?? request.work_item_id
    ?? config.workItemId
    ?? config.work_item_id
    ?? boot.workItemId
    ?? boot.work_item_id
    ?? session.workItemId
    ?? session.work_item_id
    ?? source.workItemId
    ?? source.work_item_id
    ?? null,
  );
}

function readContextKeyFor(scope) {
  if (scope && typeof scope === "object") {
    const wiKey = normalizeWorkItemKey(scope.workItemId ?? scope.work_item_id ?? scope.wi ?? null);
    if (wiKey) return wiKey;
    const location = scope.location || scope.repoKey || scope.repoRoot || scope.repoPath || scope.cwd || null;
    return normalizeRepoKey(location);
  }
  const wiKey = maybeWorkItemKey(scope);
  return wiKey || normalizeRepoKey(scope);
}

function dispatchCacheEnabledFor(request = {}) {
  const config = request.config || {};
  const session = request.session || {};
  const boot = session.bootConfig || session || {};
  const atlas = boot.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
  const explicit = config.dispatchCacheEnabled
    ?? config.gatewayDispatchCacheEnabled
    ?? config.jobCacheEnabled
    ?? atlas.dispatchCacheEnabled
    ?? atlas.gatewayDispatchCacheEnabled
    ?? atlas.jobCacheEnabled
    ?? false;
  return explicit === true;
}

function dispatchCacheTtlFor(request = {}) {
  const config = request.config || {};
  const session = request.session || {};
  const boot = session.bootConfig || session || {};
  const atlas = boot.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
  const ttlMs = Number(
    config.dispatchCacheTtlMs
    ?? config.gatewayDispatchCacheTtlMs
    ?? config.jobCacheTtlMs
    ?? atlas.dispatchCacheTtlMs
    ?? atlas.gatewayDispatchCacheTtlMs
    ?? atlas.jobCacheTtlMs
    ?? DEFAULT_DISPATCH_CACHE_TTL_MS,
  );
  return Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : DEFAULT_DISPATCH_CACHE_TTL_MS;
}

function codeWindowPolicyForRequest(request = {}, action = "") {
  if (String(action || "").toLowerCase() !== "code.window") return null;
  const config = request.config || {};
  const session = request.session || {};
  const boot = session.bootConfig || session || {};
  const atlas = boot.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
  return config.codeWindowPolicy || atlas.codeWindowPolicy || null;
}

/**
 * @typedef {{
 *   toolName: string,
 *   args?: Record<string, any>,
 *   session?: Record<string, any> | null,
 *   config?: Record<string, any> | null,
 *   source?: Record<string, any> | string | null,
 *   workItemId?: string | number | null,
 *   work_item_id?: string | number | null,
 *   waitMs?: number | null,
 * }} AtlasToolRequest
 */

export class AtlasToolExecutor {
  #conductorFactory;
  #nativeToolCall;
  #nativeViewMigrationRepair;
  #nativeVectorBridge;
  #vectorBridgeDeadlineMs;
  #gate;
  #dedupeWindowMs;
  #waitMs;
  #dedupeMax;
  #dispatchCache;
  /** @type {Map<string, Promise<any>>} */
  #inflightDedupe = new Map();
  /** @type {Map<string, { atMs: number, payload: any }>} */
  #recentDedupe = new Map();
  /** @type {Map<string, Record<string, any>>} */
  #readContexts = new Map();
  /** @type {Map<string, string>} */
  #readContextVersions = new Map();
  /** @type {Map<string, { repoKey: string, atMs: number }>} */
  #semanticRepeats = new Map();
  #writeEpochs = new Map();
  /** @type {Map<string, { paths: string[], retry: () => Promise<any> }>} */
  #failedRefreshes = new Map();
  /** @type {Map<string, { paths: Set<string>, waiters: Array<{ resolve: (value: any) => void, reject: (error: any) => void }>, run: ((paths: string[]) => Promise<any>) | null, draining: Promise<void> | null }>} */
  #pendingRefreshes = new Map();
  /** @type {Map<string, { paths: Set<string>, run: (paths: string[]) => Promise<any>, sessionId: string | null, target: string }>} */
  #deferredRefreshes = new Map();
  #now;

  constructor({
    conductorFactory = getSharedConductor,
    nativeToolCall = (payload, opts) => runAtlasNativeMethodAsync("execute-tool", payload, opts),
    nativeViewMigrationRepair = repairNativeViewMigration,
    nativeVectorBridge = buildNativeVectorBridge,
    vectorBridgeDeadlineMs = ATLAS_VECTOR_BRIDGE_DEADLINE_MS,
    gate = new AsyncResourceGate({ name: "ATLAS tool executor", policy: "writer-priority" }),
    dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
    waitMs = DEFAULT_WAIT_MS,
    dedupeMax = DEFAULT_DEDUPE_MAX,
    dispatchCache = null,
    dispatchCacheTtlMs = DEFAULT_DISPATCH_CACHE_TTL_MS,
    dispatchCacheMax = DEFAULT_DISPATCH_CACHE_MAX,
    readContexts = null,
    now = Date.now,
  } = {}) {
    this.#conductorFactory = conductorFactory;
    this.#nativeToolCall = nativeToolCall;
    this.#nativeViewMigrationRepair = nativeViewMigrationRepair;
    this.#nativeVectorBridge = nativeVectorBridge;
    this.#vectorBridgeDeadlineMs = Number(vectorBridgeDeadlineMs) > 0
      ? Number(vectorBridgeDeadlineMs)
      : ATLAS_VECTOR_BRIDGE_DEADLINE_MS;
    this.#gate = gate;
    this.#dedupeWindowMs = Math.max(0, Number(dedupeWindowMs) || 0);
    this.#waitMs = Math.max(0, Number(waitMs) || DEFAULT_WAIT_MS);
    this.#dedupeMax = Math.max(1, Number(dedupeMax) || DEFAULT_DEDUPE_MAX);
    this.#now = now;
    if (dispatchCache === true) {
      this.#dispatchCache = new AtlasToolDispatchCache({
        actions: ATLAS_DISPATCH_CACHE_POLICIES.keys(),
        ttlMs: dispatchCacheTtlMs,
        maxEntries: dispatchCacheMax,
        now,
      });
    } else {
      this.#dispatchCache = dispatchCache instanceof AtlasToolDispatchCache ? dispatchCache : null;
    }
    if (readContexts && typeof readContexts === "object") {
      for (const [repoKey, context] of Object.entries(readContexts)) {
        this.setReadContext(repoKey, context);
      }
    }
  }

  /**
   * Execute one ATLAS tool call through the shared conductor boundary.
   *
   * @param {AtlasToolRequest} request
   */
  async executeTool(request = /** @type {AtlasToolRequest} */ ({})) {
    const toolName = String(request.toolName || "").trim();
    if (!toolName) throw new Error("AtlasToolExecutor.executeTool requires toolName");
    const suppliedArgs = request.args && typeof request.args === "object" ? request.args : {};
    const pathArgs = canonicalizeAtlasRepoPaths(suppliedArgs, requestRepoPathRoots(request));
    const baseAction = resolveAtlasAction(toolName);
    const action = gatewayEffectiveAction(baseAction, pathArgs);
    // Callers that reach the executor without the tool owner (Bossy's read
    // gateway, embedded providers) send the same agent-facing selectors.
    const unified = foldAtlasUnifiedSelectors(action, pathArgs);
    if (unified.error) {
      return conductorEnvelopeToToolResult({
        ok: false, action, error: { code: "invalid_params", message: unified.error },
      });
    }
    // A search worded as a description uses the embedding index by default.
    const rawArgs = action === "symbol.search" ? withDescriptiveSearchSemantic(unified.args) : unified.args;
    // Keep the caller's search limit through caching and result trimming.
    // Candidate-pool expansion belongs only at the native dispatch boundary.
    const args = action === "symbol.search" ? rawArgs : nativeCompleteToolArgs(action, rawArgs);
    const pathError = action === "code.survey" ? codeSurveyPathError(args.paths ?? args.path) : null;
    if (pathError) {
      return conductorEnvelopeToToolResult({
        ok: false, action, error: { code: "invalid_params", message: pathError },
      });
    }
    const repoKey = this.#repoKeyFor(request);
    // A source read is a consistency barrier for deterministic writes in the
    // same WI. Release the file refresh held back for this scope, then flush
    // the coalesced pending batch before resolving its view. A failure is
    // reported through #failedRefreshes below, not through this promise.
    // Memory, policy, usage and feedback answer from the ledger and never
    // read source, so they do not wait behind a file refresh (a final review's
    // memory.surface sat 75s behind one on a large index).
    const readsSource = !REFRESH_BARRIER_EXEMPT_ACTIONS.has(action);
    if (readsSource) {
      const started = this.#now();
      const heldPaths = [...(this.#deferredRefreshes.get(repoKey)?.paths || [])];
      this.#releaseDeferredRefresh(repoKey)?.catch(() => {});
      const pending = !!this.#pendingRefreshes.get(repoKey)?.draining;
      const failed = this.#failedRefreshes.get(repoKey);
      try {
        if (pending) {
          await this.#flushPendingRefresh(repoKey);
          if (this.#failedRefreshes.has(repoKey)) {
            throw Object.assign(new Error("ATLAS refresh failed while this read was queued; retry the read to reconcile the edited paths"), {
              code: "ATLAS_REFRESH_FAILED",
            });
          }
        } else if (failed) await failed.retry();
      } finally {
        if (pending || failed) appendRunTelemetry("diagnostics", {
          kind: "atlas.read_refresh_wait", action, scope: repoKey,
          session_id: request.session?.id ?? null, job_id: request.session?.bootConfig?.jobId ?? null,
          trigger_path: args.file || args.path || null, released_paths: heldPaths,
          refresh_wait_ms: this.#now() - started, failed: this.#failedRefreshes.has(repoKey),
        });
      }
    }
    this.#invalidateMismatchedReadContext(request, repoKey);
    const writeEpoch = this.#writeEpochs.get(repoKey) || 0;
    const dedupeRepoKey = `${this.#dedupeRepoKeyForRequest(request, repoKey)}|writeEpoch=${writeEpoch}`;
    const dispatchCachePolicy = dispatchCachePolicyFor(action);
    const dispatchKeyParts = this.#dispatchCacheKeyParts({ policy: dispatchCachePolicy });
    const dispatchCacheKey = dispatchCacheEnabledFor(request) && dispatchKeyParts
      ? this.#dispatchCache?.keyFor({
        repoKey: dedupeRepoKey,
        action,
        args,
        selectorKeys: gatewaySelectorKeysFor(baseAction, args),
        keyParts: { ...dispatchKeyParts, writeEpoch },
      })
      : null;
    const dispatchCacheTtlMs = dispatchCacheKey ? dispatchCacheTtlFor(request) : 0;
    const dispatchCacheReady = this.#dispatchCacheReady();
    const semanticScope = ATLAS_SEMANTIC_REPEAT_ACTIONS.has(action)
      ? semanticRepeatScope(request, dedupeRepoKey)
      : null;
    const semanticRepeatKey = semanticScope
      ? `${semanticScope}|${action}|${stableStringify(args)}`
      : null;
    const codeWindowPolicy = codeWindowPolicyForRequest(request, action);
    const repeatSourceRoot = semanticRepeatKey ? this.#requestReadContext(request)?.readRoot || null : null;
    // Stat a named file before the read, so an edit racing the read fails the
    // next repeat check instead of being recorded as already seen.
    const repeatArgsSource = repeatSourceRoot ? semanticRepeatSourcePath(action, args) : null;
    const repeatArgsSignature = repeatArgsSource ? sourceFileSignature(repeatSourceRoot, repeatArgsSource) : null;
    if (semanticRepeatKey && this.#semanticRepeatHolds(semanticRepeatKey)) {
      return duplicateSuppressedToolResult(action);
    }
    const run = async () => {
      let value = await this.#runThroughGate({ ...request, toolName, args, action, repoKey });
      const drift = value?.result?.structuredContent?.error;
      if (drift?.code === "index_drift" && drift.details?.file) {
        // Edits from another session or an external tool do not necessarily
        // pass through this executor's write hook. Repair the exact stale file
        // once at the read boundary, outside the reader gate.
        const boot = request.session?.bootConfig || request.session || {};
        const scheduled = await this.scheduleDeterministicWriteRefresh({
          ...request,
          toolName: "edit_file",
          args: { path: drift.details.file },
          session: { ...request.session, bootConfig: { ...boot,
            atlas: { ...boot.atlas, liveBuffers: "deterministic-writes" } } },
        });
        if (scheduled) {
          this.#releaseDeferredRefresh(repoKey)?.catch(() => {});
          await this.#flushPendingRefresh(repoKey);
          const failed = this.#failedRefreshes.get(repoKey);
          if (!failed) {
            const retryArgs = { ...args };
            if (action === "symbol.get" && args.symbolId && drift.details.name) {
              delete retryArgs.symbolId;
              retryArgs.symbolRef = { name: drift.details.name, file: drift.details.file };
            }
            value = await this.#runThroughGate({ ...request, toolName, args: retryArgs, action, repoKey });
          }
        }
      }
      if (semanticRepeatKey && successfulAtlasToolResult(value)) {
        const sourcePath = repeatArgsSource
          || (repeatSourceRoot ? semanticRepeatSourcePath(action, args, value) : null);
        const source = sourcePath ? {
          root: repeatSourceRoot,
          path: sourcePath,
          signature: repeatArgsSource ? repeatArgsSignature : sourceFileSignature(repeatSourceRoot, sourcePath),
        } : null;
        this.#rememberSemanticRepeat(semanticRepeatKey, dedupeRepoKey, source);
      }
      return value;
    };
    if (dispatchCacheKey) {
      const result = await this.#dispatchCache.getOrRun(dispatchCacheKey, async () => {
        const value = await run();
        const dedupeEligible = ATLAS_READONLY_DEDUPE_ACTIONS.has(String(action).toLowerCase());
        const dedupeKey = dedupeEligible ? this.#dedupeKey({ toolName, args, repoKey: dedupeRepoKey, codeWindowPolicy }) : null;
        if (dedupeKey) this.#rememberDedupe(dedupeKey, value);
        return value;
      }, { ttlMs: dispatchCacheTtlMs, cacheReady: dispatchCacheReady, repoKey });
      if (result.state === "hit") return withDispatchCacheMarker(result.value);
      if (result.state === "waiting") return withDispatchWaitingMarker(result.value);
      return result.value;
    }
    const dedupeEligible = ATLAS_READONLY_DEDUPE_ACTIONS.has(String(action).toLowerCase());
    const dedupeKey = dedupeEligible ? this.#dedupeKey({ toolName, args, repoKey: dedupeRepoKey, codeWindowPolicy }) : null;
    if (dedupeKey) {
      const cached = this.#recentDedupe.get(dedupeKey);
      if (cached && this.#now() - cached.atMs <= this.#dedupeWindowMs) {
        return withDedupeMarker(cached.payload, "cache");
      }
      const inflight = this.#inflightDedupe.get(dedupeKey);
      if (inflight) {
        const value = await inflight;
        return withDedupeMarker(value, "inflight");
      }
    }

    if (!dedupeKey) return run();

    const promise = run()
      .then((value) => {
        this.#rememberDedupe(dedupeKey, value);
        return value;
      })
      .finally(() => {
        if (this.#inflightDedupe.get(dedupeKey) === promise) this.#inflightDedupe.delete(dedupeKey);
      });
    this.#inflightDedupe.set(dedupeKey, promise);
    return promise;
  }

  /**
   * Queue an incremental ATLAS warm after a deterministic file write. This is
   * intentionally owner/conductor-side; MCP reports the write result and never
   * runs parse/index refresh work itself.
   *
   * @param {AtlasToolRequest & { result?: any }} request
   */
  async scheduleDeterministicWriteRefresh(request = /** @type {AtlasToolRequest & { result?: any }} */ ({})) {
    const toolName = String(request.toolName || "").trim();
    const pathFields = ATLAS_MUTATION_PATH_FIELDS[toolName];
    if (!pathFields) return null;
    const args = request.args && typeof request.args === "object" ? request.args : {};
    const boot = request.session?.bootConfig || request.session || {};
    const atlas = boot?.atlas || {};
    const liveBuffers = String(atlas.liveBuffers || "off").trim().toLowerCase();
    if (!["1", "true", "deterministic-writes"].includes(liveBuffers)) return null;
    if (pathFields.some((field) => typeof args[field] !== "string" || !args[field].trim())) return null;

    const cwd = String(boot.cwd || request.config?.cwd || process.cwd());
    const repoRoot = String(request.config?.repoRoot || atlas.repoPath || cwd);
    const repoKey = normalizeRepoKey(repoRoot);
    const requestRepoKey = this.#repoKeyFor({
      ...request,
      args,
      config: {
        ...(request.config && typeof request.config === "object" ? request.config : {}),
        repoRoot,
      },
    });
    const workItemKey = workItemKeyForRequest(request);
    const workItemId = workItemKey ? workItemKey.replace(/^wi-/, "") : null;
    const readContext = workItemKey ? this.#readContexts.get(workItemKey) : null;
    const readContextMatchesCwd = !!readContext?.readRoot
      && normalizeRepoKey(readContext.readRoot) === normalizeRepoKey(cwd);
    const config = {
      ...(atlas && typeof atlas === "object" ? atlas : {}),
      ...(request.config && typeof request.config === "object" ? request.config : {}),
    };
    // A WI owns a delta branch in the repository's shared ledger plus a
    // disposable mounted view in its worktree. Never derive ledger/main-view
    // paths from the worktree root: doing so creates a second full ATLAS
    // database and refreshes the target branch instead of the WI branch.
    const refreshRoot = workItemKey ? cwd : repoRoot;
    const refreshLedgerPath = workItemKey
      ? String(
          (readContextMatchesCwd ? readContext?.ledgerPath : "")
          || config.ledgerDbPath
          || config.atlasV2LedgerDbPath
          || "",
        )
      : ledgerDbPath(repoRoot);
    // A work item's refresh writes its own branch, so it may only ever write
    // the view mounted in its worktree. Without a read context (ATLAS reads
    // never ran, or ran against another root) the session's configured view is
    // not evidence of where that is: it can be the repository's main view, and
    // building the WI branch there replaces the main view with the few
    // symbols the work item touched.
    const mainRepoRoot = repoRootFromLedgerPath(refreshLedgerPath, repoRoot);
    const refreshViewPath = workItemKey
      ? String((readContextMatchesCwd ? readContext?.viewPath : "") || worktreeViewPath(cwd))
      : mainViewPath(repoRoot);
    if (!refreshLedgerPath || !refreshViewPath) return null;
    if (workItemKey && [mainViewPath(mainRepoRoot), mainViewPath(repoRoot)]
      .some((mainPath) => normalizeRepoKey(mainPath) === normalizeRepoKey(refreshViewPath))) return null;
    const paths = [...new Set(pathFields.map((field) =>
      path.relative(refreshRoot, path.resolve(cwd, args[field])).replace(/\\/g, "/"),
    ))];
    if (paths.some((p) => !p || p === ".." || p.startsWith("../") || path.isAbsolute(p))) return null;
    const gateKey = workItemKey || repoKey;
    this.#writeEpochs.set(gateKey, (this.#writeEpochs.get(gateKey) || 0) + 1);
    this.#clearRecentDedupeForRepo(repoKey);
    if (requestRepoKey !== repoKey) this.#clearRecentDedupeForRepo(requestRepoKey);
    const branch = workItemId != null
      ? ledgerBranchForWi(workItemId)
      : await this.#branchForRepo(repoRoot);
    const sessionId = request.source && typeof request.source === "object" ? request.source.sessionId ?? null : null;
    const recordFailure = (dirtyPaths = paths) => {
      this.#failedRefreshes.set(gateKey, {
        paths: [...new Set([...dirtyPaths, ...(this.#failedRefreshes.get(gateKey)?.paths || [])])],
        // A read retries now, not after the agent moves on: run the refresh
        // directly (it folds in every failed path) instead of deferring it.
        retry: () => this.#enqueuePendingRefresh(gateKey, paths, refresh, sessionId),
      });
    };
    const refresh = async (batchPaths) => {
      try {
        return await this.#gate.write(
        gateKey,
        async (queueInfo) => {
          try {
            // A later edit must also repair paths left stale by an earlier edit.
            for (const dirtyPath of this.#failedRefreshes.get(gateKey)?.paths || []) {
              if (!batchPaths.includes(dirtyPath)) batchPaths.push(dirtyPath);
            }
            if (workItemId != null) {
              await seedWorkItemEmbeddingStore({
                mainRepoRoot: repoRootFromLedgerPath(refreshLedgerPath, repoRoot),
                worktreeRoot: refreshRoot,
                signal: request.signal,
              });
            }
            const conductor = this.#conductorFactory();
            const job = {
              purpose: workItemId != null ? "wi-live" : "main-incremental",
              ...(workItemId == null ? {} : { work_item_id: Number(workItemId) }),
              branch,
              paths: batchPaths,
              trigger_event: "atlas.executor.deterministic_write",
              out_view_path: refreshViewPath,
            };
            const warm = (/** @type {any} */ warmJob) => conductor.warm({
              ledgerPath: refreshLedgerPath,
              dbPath: refreshViewPath,
              repoRoot: refreshRoot,
              branch,
              config,
              job: warmJob,
            }, { timeoutMs: request.waitMs || this.#waitMs });
            // A main refresh also writes the repository's vectors. An agent
            // edit never waits for another pass's embedding store: when it is
            // busy, the refresh writes the view and skips its vectors.
            const result = workItemId != null
              ? await warm(job)
              : await runIfEmbeddingStoreFree(
                embeddingStoreGatePath(refreshRoot),
                ({ storeHeld }) => warm(storeHeld ? job : { ...job, skip_embedding_writes: ATLAS_EMBEDDING_STORE_BUSY_REASON }),
                { label: "atlas.deterministic_write.refresh" },
              );
            if (result?.ok === false || result?.rebuild_required || result?.truncated
              || !result?.view_written
              || path.resolve(result.view_written) !== path.resolve(refreshViewPath)
              || !Array.isArray(result?.skipped)
              || result.skipped.some((row) => !ATLAS_MAIN_GENERATION_ACCOUNTED_SKIP_REASONS.includes(row.reason))) {
              throw Object.assign(new Error("ATLAS live refresh failed; the edited paths have not been reconciled"), {
                code: "ATLAS_REFRESH_FAILED", result,
              });
            }
            this.#failedRefreshes.delete(gateKey);
            this.#clearRecentDedupeForRepo(repoKey);
            if (requestRepoKey !== repoKey) this.#clearRecentDedupeForRepo(requestRepoKey);
            return {
              ok: true,
              action: "index.refresh",
              path: batchPaths[0],
              paths: batchPaths,
              via: "AtlasToolExecutor",
              branch,
              queue: {
                key: queueInfo.key,
                waitMs: queueInfo.waitMs,
                depthAtEnqueue: queueInfo.depthAtEnqueue,
                inFlightAtEnqueue: queueInfo.inFlightAtEnqueue,
              },
              result,
            };
          } catch (error) {
            // Publish failure before releasing the writer gate to queued reads.
            recordFailure(batchPaths);
            throw error;
          }
        },
        { label: "atlas.deterministic_write.refresh", waitMs: request.waitMs || this.#waitMs },
        );
      } catch (error) {
        recordFailure(batchPaths);
        throw error;
      }
    };
    return this.#deferRefresh(gateKey, paths, refresh, {
      branch, target: JSON.stringify([branch, refreshRoot, refreshLedgerPath, refreshViewPath]),
      sessionId,
    });
  }

  // A read, final review or session exit publishes the whole edit burst.
  // Never run one checkout's paths through another session's refresh closure.
  #deferRefresh(key, paths, run, { branch = null, sessionId = null, target = "" } = {}) {
    const held = this.#deferredRefreshes.get(key);
    if (held && held.sessionId === sessionId && held.target === target) {
      for (const file of paths) held.paths.add(file);
      held.run = run;
    } else {
      const released = held ? this.#releaseDeferredRefresh(key) : null;
      this.#deferredRefreshes.set(key, { paths: new Set(paths), run, sessionId, target });
      if (released) return released;
    }
    return { ok: true, deferred: true, action: "index.refresh", path: paths[0], paths, via: "AtlasToolExecutor", branch };
  }

  #releaseDeferredRefresh(key) {
    const held = this.#deferredRefreshes.get(key);
    if (!held) return null;
    this.#deferredRefreshes.delete(key);
    return this.#enqueuePendingRefresh(key, [...held.paths], held.run, held.sessionId);
  }

  /**
   * Run the refreshes held back for files a session edited last. With a
   * sessionId, only that session's; without, every scope's.
   *
   * @param {{ sessionId?: string | null }} [options]
   */
  async flushDeferredRefreshes({ sessionId = null } = {}) {
    const keys = [...this.#deferredRefreshes.entries()]
      .filter(([, held]) => sessionId == null || held.sessionId === sessionId)
      .map(([key]) => key);
    return Promise.allSettled(keys.map((key) => this.#releaseDeferredRefresh(key)));
  }

  #enqueuePendingRefresh(key, paths, run, sessionId) {
    let entry = this.#pendingRefreshes.get(key);
    if (!entry) {
      entry = { paths: new Set(), waiters: [], run: null, draining: null };
      this.#pendingRefreshes.set(key, entry);
    }
    for (const repoPath of paths) entry.paths.add(repoPath);
    entry.run = run;
    const result = new Promise((resolve, reject) => entry.waiters.push({ resolve, reject, sessionId, paths }));
    const drain = () => Promise.resolve().then(async () => {
      while (entry.paths.size > 0) {
        const batchPaths = [...entry.paths];
        const batchWaiters = entry.waiters.splice(0);
        const batchRun = entry.run;
        entry.paths.clear();
        const started = this.#now();
        try {
          const value = await batchRun(batchPaths);
          for (const waiter of batchWaiters) waiter.resolve(value);
        } catch (error) {
          for (const waiter of batchWaiters) waiter.reject(error);
        } finally {
          appendRunTelemetry("diagnostics", { kind: "atlas.write_refresh", scope: key,
            contributors: batchWaiters.map(({ sessionId, paths }) => ({ session_id: sessionId, paths })),
            refreshed_paths: batchPaths, duration_ms: this.#now() - started, failed: this.#failedRefreshes.has(key) });
        }
      }
    }).finally(() => {
      // A path enqueued after the loop's last check but before this ran saw
      // `draining` still set and started nothing; drain it now.
      entry.draining = entry.paths.size > 0 ? drain() : null;
      if (!entry.draining && entry.waiters.length === 0) this.#pendingRefreshes.delete(key);
    });
    if (!entry.draining) entry.draining = drain();
    return result;
  }

  async #flushPendingRefresh(key) {
    const entry = this.#pendingRefreshes.get(key);
    while (entry?.draining) await entry.draining;
  }

  // The owner starts this in the background at review time. Developer
  // source reads still join pending work and reconcile failed refreshes.
  async refreshBeforeReview(scope) {
    const key = readContextKeyFor(scope);
    await this.#releaseDeferredRefresh(key);
    await this.#flushPendingRefresh(key);
    if (this.#failedRefreshes.has(key)) await this.#failedRefreshes.get(key).retry();
  }

  /** Only call after a full, source-verified reconciliation of this scope. */
  clearWriteRefreshFailure(scope) {
    this.#failedRefreshes.delete(readContextKeyFor(scope));
  }

  setReadContext(scope, context = null) {
    const key = readContextKeyFor(scope);
    if (!context || typeof context !== "object") {
      this.clearReadContext(key);
      return;
    }
    const cloned = cloneJson(context) || {};
    const version = this.#readContextVersion(cloned);
    const previous = this.#readContextVersions.get(key);
    this.#readContexts.set(key, cloned);
    this.#readContextVersions.set(key, version);
    if (previous !== version) this.#clearRecentDedupeForRepo(key);
  }

  hasReadContext(scope, expected = null) {
    const context = this.#readContexts.get(readContextKeyFor(scope));
    if (!context) return false;
    if (expected?.readRoot == null) return true;
    return normalizeRepoKey(context.readRoot) === normalizeRepoKey(expected.readRoot);
  }

  clearReadContext(scope) {
    const key = readContextKeyFor(scope);
    this.#readContexts.delete(key);
    this.#readContextVersions.delete(key);
    this.#clearRecentDedupeForRepo(key);
  }

  clearReadContexts() {
    this.#readContexts.clear();
    this.#readContextVersions.clear();
    this.invalidateReadCaches();
  }

  invalidateReadCaches(scope = null) {
    if (scope != null) {
      this.#clearRecentDedupeForRepo(readContextKeyFor(scope));
      return;
    }
    this.#recentDedupe.clear();
    this.#semanticRepeats.clear();
    this.#dispatchCache?.clear?.();
  }

  snapshot() {
    return {
      gate: this.#gate.snapshot?.() || null,
      inflightDedupe: this.#inflightDedupe.size,
      recentDedupe: this.#recentDedupe.size,
      semanticRepeats: this.#semanticRepeats.size,
      dispatchCache: this.#dispatchCache?.snapshot?.() || null,
      readContexts: this.#readContexts.size,
      dedupeWindowMs: this.#dedupeWindowMs,
      waitMs: this.#waitMs,
    };
  }

  async close() {
    // A held-back refresh is not started at shutdown: the work item's next
    // mount reconciles its source against the checkout anyway.
    this.#deferredRefreshes.clear();
    await Promise.allSettled([...this.#pendingRefreshes.values()].map((entry) => entry.draining).filter(Boolean));
    this.#pendingRefreshes.clear();
    this.#failedRefreshes.clear();
    this.#writeEpochs.clear();
    this.#inflightDedupe.clear();
    this.#recentDedupe.clear();
    this.#dispatchCache?.clear?.();
    this.#readContexts.clear();
    this.#readContextVersions.clear();
  }

  #dispatchCacheKeyParts({ policy }) {
    if (policy === DISPATCH_CACHE_POLICIES.NEVER) return null;
    if (policy === DISPATCH_CACHE_POLICIES.INFLIGHT_ONLY) {
      return { policyVersion: 1, policy };
    }
    return null;
  }

  #dispatchCacheReady() {
    // Every mapped action is INFLIGHT_ONLY (pure coalescing, no TTL replay).
    // The old VERSIONED/GIT_STATE policies were unreachable machinery: no
    // action mapped to them, and GIT_STATE could never become ready — they
    // read as if version/git-keyed TTL caching existed when it cannot.
    return false;
  }

  #runThroughGate(request) {
    const mode = ATLAS_BLOCKING_ACTIONS.has(String(request.action || ""));
    const label = `atlas.tool.${request.action || request.toolName}`;
    const runner = async (queueInfo) => {
      if (this.#failedRefreshes.has(request.repoKey)) {
        throw Object.assign(new Error("ATLAS refresh failed while this read was queued; retry the read to reconcile the edited paths"), {
          code: "ATLAS_REFRESH_FAILED",
        });
      }
      const runnerStartedAt = this.#now();
      const conductor = this.#conductorFactory();
      const payload = {
        toolName: request.toolName,
        action: request.action,
        args: request.args,
        session: request.session || null,
        config: request.config || null,
        source: request.source || null,
        executor: {
          queue: {
            key: queueInfo.key,
            waitMs: queueInfo.waitMs,
            depthAtEnqueue: queueInfo.depthAtEnqueue,
            inFlightAtEnqueue: queueInfo.inFlightAtEnqueue,
            mode: queueInfo.mode,
          },
        },
      };
      const readContextStartedAt = this.#now();
      const readPayload = await this.#readPayloadFor(request, conductor);
      const readContextMs = Math.max(0, this.#now() - readContextStartedAt);
      if (ATLAS_NATIVE_COMPLETE_TOOL_ACTIONS.has(request.action)) {
        if (!readPayload) {
          throw new Error(`ATLAS ${request.action} requires a resolved native read context`);
        }
        const timeoutMs = request.waitMs || this.#waitMs;
        const nativeRepoRoot = readPayload.readRoot
          || request.config?.repoRoot
          || request.session?.bootConfig?.atlas?.repoPath
          || request.session?.bootConfig?.cwd
          || request.session?.cwd
          || process.cwd();
        const vectorQuery = request.action === "symbol.search"
          ? String(request.args?.query || "")
          : request.action === "tree.scope"
            ? String(request.args?.taskText || "")
            : "";
        const vectorStartedAt = this.#now();
        const vectorBridgeInput = {
          query: vectorQuery,
          limit: Number(request.args?.limit || 50),
          candidateLimit: request.args?.vectorCandidateLimit == null
            ? undefined
            : Number(request.args.vectorCandidateLimit),
          repoRoot: nativeRepoRoot,
          config: readPayload.config || {},
        };
        // tree.scope only enriches its lexical scope with semantic paths, so
        // a late bridge is cut off and the scope runs lexical-only. An
        // explicit semantic symbol.search fails closed on an unhealthy
        // bridge natively, so it keeps waiting for the bridge instead.
        const vectorBridgeRun = !vectorQuery
          ? null
          : request.action === "tree.scope"
            ? await this.#boundedVectorBridge(vectorBridgeInput)
            : request.action === "symbol.search" && request.args?.semantic === true
              ? { bridge: await this.#nativeVectorBridge(vectorBridgeInput), fallback: null }
              : null;
        const vectorBridge = vectorBridgeRun?.bridge ?? null;
        // The scope beam runs its own bounded bridge only when this one
        // produced none, so either may record the fallback.
        let vectorFallback = vectorBridgeRun?.fallback ?? null;
        const vectorBridgeMs = Math.max(0, this.#now() - vectorStartedAt);
        const nativeArgs = request.action === "tree.scope"
          ? treeScopeDiscoveryArgs(request.args || {}, readPayload.readRoot)
          : nativeCompleteToolArgs(request.action, request.args || {});
        // code.survey's agent-visible map is deliberately compact, but its
        // hash ref must be able to search every symbol collected by that same
        // survey. This private runtime flag asks the native complete-tool path
        // for a lean full-symbol snapshot; the hash pager consumes it before
        // the result reaches the model. It is intentionally absent from the
        // advertised tool schema.
        const completeToolArgs = request.action === "code.survey"
          ? { ...nativeArgs, _backedSnapshot: true }
          : nativeArgs;
        const usage = {
          ledgerPath: readPayload.ledgerPath,
          action: request.action,
          repoId: readPayload.repoId,
          versionId: readPayload.versionId,
          startedAt: Date.now(),
          taskType: typeof request.args?.taskType === "string" ? request.args.taskType : null,
          telemetryEnabled: usageTelemetryEnabled(readPayload.config),
        };
        const nativeDeadline = this.#now() + timeoutMs;
        /** @type {any} */
        let envelope;
        let nativeViewMigrationRepaired = false;
        const nativeStartedAt = this.#now();
        try {
          const nativePayload = {
            contractVersion: ATLAS_EXECUTE_TOOL_CONTRACT_VERSION,
            action: request.action,
            args: cloneJson(completeToolArgs) || {},
            viewPath: readPayload.viewPath,
            ledgerPath: readPayload.ledgerPath,
            repoRoot: nativeRepoRoot,
            repoId: readPayload.repoId,
            versionId: readPayload.versionId,
            config: readPayload.config || {},
            ...(vectorBridge ? { vectorBridge } : {}),
            deadline: nativeDeadline,
          };
          const callNativeComplete = () => this.#nativeToolCall(nativePayload, {
            timeoutMs: Math.max(1, nativeDeadline - this.#now()),
            idempotent: true,
          });
          try {
            envelope = await callNativeComplete();
          } catch (error) {
            if (!await this.#nativeViewMigrationRepair(readPayload.viewPath, error)) throw error;
            nativeViewMigrationRepaired = true;
            envelope = await callNativeComplete();
          }
          if (
            !nativeViewMigrationRepaired
            && envelope?.ok === false
            && await this.#nativeViewMigrationRepair(readPayload.viewPath, envelope?.error?.message || envelope?.error)
          ) {
            nativeViewMigrationRepaired = true;
            envelope = await callNativeComplete();
          }
          recordAtlasUsageEvent({ ...usage, envelope });
        } catch (err) {
          recordAtlasUsageEvent({
            ...usage,
            envelope: {
              ok: false,
              action: request.action,
              error: { code: "native_complete_failed", message: String(/** @type {any} */ (err)?.message || err) },
            },
          });
          throw err;
        }
        const nativeCallMs = Math.max(0, this.#now() - nativeStartedAt);
        const transformStartedAt = this.#now();
        let scopeBeamMs = 0;
        let searchDiagnostics = null;
        let transformedEnvelope = envelope;
        if (request.action === "symbol.search") {
          transformedEnvelope = applyNativeSymbolSearchPriors(
            envelope,
            request.args || {},
            nativeRepoRoot,
          );
          const scopeBeamStartedAt = this.#now();
          transformedEnvelope = await this.#attachNativeScopeBeam({
            envelope: transformedEnvelope,
            request,
            readPayload,
            repoRoot: nativeRepoRoot,
            deadline: nativeDeadline,
            searchVectorBridge: vectorBridge,
            onVectorFallback: (fallback) => { vectorFallback = fallback; },
          });
          scopeBeamMs = Math.max(0, this.#now() - scopeBeamStartedAt);
          searchDiagnostics = stripSearchDiagnostics(transformedEnvelope);
          transformedEnvelope = boundSymbolSearchEnvelope(transformedEnvelope);
        }
        if (request.action === "symbol.callers") {
          transformedEnvelope = compactRelationshipEnvelope(
            transformedEnvelope,
            completeToolArgs,
          );
        }
        const converted = conductorEnvelopeToToolResult(transformedEnvelope);
        const resultTransformMs = Math.max(0, this.#now() - transformStartedAt);
        return withExecutorDiagnostics(converted, {
          via: "native_complete",
          ...(vectorFallback ? { vector_fallback: vectorFallback } : {}),
          ...(searchDiagnostics ? { search_diagnostics: searchDiagnostics } : {}),
          queue: {
            key: queueInfo.key,
            wait_ms: queueInfo.waitMs,
            depth_at_enqueue: queueInfo.depthAtEnqueue,
            in_flight_at_enqueue: queueInfo.inFlightAtEnqueue,
            mode: queueInfo.mode,
          },
          timings_ms: {
            read_context: readContextMs,
            vector_bridge: vectorBridgeMs,
            native_call: nativeCallMs,
            ...(request.action === "symbol.search" ? { scope_beam: scopeBeamMs } : {}),
            result_transform: resultTransformMs,
            executor_total: Math.max(0, this.#now() - runnerStartedAt),
          },
          ...(nativeViewMigrationRepaired ? { native_view_migration_repaired: true } : {}),
        });
      }
      if (readPayload && typeof conductor.retrieve === "function") {
        const dispatchStartedAt = this.#now();
        const envelope = await conductor.retrieve(readPayload, { timeoutMs: request.waitMs || this.#waitMs });
        const dispatchMs = Math.max(0, this.#now() - dispatchStartedAt);
        const transformStartedAt = this.#now();
        const converted = conductorEnvelopeToToolResult(envelope);
        return withExecutorDiagnostics(converted, {
          via: "conductor_retrieve",
          ...(envelope?._retrievalDiagnostics ? { reader: envelope._retrievalDiagnostics } : {}),
          queue: { wait_ms: queueInfo.waitMs, mode: queueInfo.mode },
          timings_ms: {
            read_context: readContextMs,
            dispatch: dispatchMs,
            result_transform: Math.max(0, this.#now() - transformStartedAt),
            executor_total: Math.max(0, this.#now() - runnerStartedAt),
          },
        });
      }
      if (typeof conductor.executeTool === "function") {
        const dispatchStartedAt = this.#now();
        const executed = await conductor.executeTool(payload, { timeoutMs: request.waitMs || this.#waitMs });
        return withExecutorDiagnostics(executed, {
          via: "conductor_execute",
          queue: { wait_ms: queueInfo.waitMs, mode: queueInfo.mode },
          timings_ms: {
            read_context: readContextMs,
            dispatch: Math.max(0, this.#now() - dispatchStartedAt),
            executor_total: Math.max(0, this.#now() - runnerStartedAt),
          },
        });
      }
      if (typeof conductor.retrieve === "function") {
        const dispatchStartedAt = this.#now();
        const executed = await conductor.retrieve(payload, { timeoutMs: request.waitMs || this.#waitMs });
        return withExecutorDiagnostics(executed, {
          via: "conductor_retrieve_fallback",
          queue: { wait_ms: queueInfo.waitMs, mode: queueInfo.mode },
          timings_ms: {
            read_context: readContextMs,
            dispatch: Math.max(0, this.#now() - dispatchStartedAt),
            executor_total: Math.max(0, this.#now() - runnerStartedAt),
          },
        });
      }
      throw new Error("ATLAS conductor does not expose executeTool/retrieve");
    };
    return mode
      ? this.#gate.write(request.repoKey, runner, { label, waitMs: request.waitMs || this.#waitMs })
      : this.#gate.read(request.repoKey, runner, { label, waitMs: request.waitMs || this.#waitMs });
  }

  /**
   * Run the vector bridge under its own deadline. A bridge still running at
   * the deadline (a read-only index open that must rebuild its ANN while an
   * embedding writer is mid-pass) is left to settle in the background, and
   * the read continues lexical-only with the same unhealthy-bridge input the
   * native runtime already handles for any unavailable vector store.
   *
   * @param {Parameters<typeof buildNativeVectorBridge>[0]} input
   * @returns {Promise<{ bridge: any, fallback: string | null }>}
   */
  async #boundedVectorBridge(input) {
    const expired = Symbol("vector-bridge-deadline");
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(expired), this.#vectorBridgeDeadlineMs);
    });
    try {
      // Promise.race subscribes to the bridge, so a late rejection of an
      // abandoned bridge is handled rather than reported as unhandled.
      const outcome = await Promise.race([
        Promise.resolve().then(() => this.#nativeVectorBridge(input)),
        deadline,
      ]);
      if (outcome !== expired) return { bridge: outcome, fallback: null };
    } finally {
      clearTimeout(timer);
    }
    return {
      bridge: { ok: false, reason: ATLAS_VECTOR_BRIDGE_DEADLINE_FALLBACK, hits: [] },
      fallback: ATLAS_VECTOR_BRIDGE_DEADLINE_FALLBACK,
    };
  }

  async #attachNativeScopeBeam({
    envelope,
    request,
    readPayload,
    repoRoot,
    deadline,
    searchVectorBridge,
    onVectorFallback = null,
  }) {
    const limit = symbolSearchLimit(request.args?.limit, 12);
    if (!Array.isArray(envelope?.data?.items) || envelope.data.items.length === 0) return envelope;
    if (!symbolSearchHasUnusedSlots(envelope, limit)) return envelope;
    if (this.#now() >= deadline) return markScopeBeamDegraded(envelope);
    const beamConfig = scopeBeamConfig(readPayload.config);

    let scopeVectorBridge = searchVectorBridge;
    if (!scopeVectorBridge) {
      const [bridgeResult] = await Promise.allSettled([
        this.#boundedVectorBridge({
          query: String(request.args?.query || ""),
          limit: scopeBeamMaxFiles(limit),
          repoRoot,
          config: beamConfig,
        }),
      ]);
      if (bridgeResult.status === "fulfilled") {
        scopeVectorBridge = bridgeResult.value.bridge;
        if (bridgeResult.value.fallback) onVectorFallback?.(bridgeResult.value.fallback);
      }
    }
    if (this.#now() >= deadline) return markScopeBeamDegraded(envelope);

    const scopeArgs = treeScopeDiscoveryArgs({
      taskText: String(request.args?.query || ""),
      ...(typeof request.args?.taskType === "string" ? { taskType: request.args.taskType } : {}),
      maxFiles: scopeBeamMaxFiles(limit),
    }, readPayload.readRoot);
    if (this.#now() >= deadline) return markScopeBeamDegraded(envelope);
    const remainingForScope = Math.max(1, deadline - this.#now());
    const [scopeResult] = await Promise.allSettled([
      this.#nativeToolCall({
        contractVersion: ATLAS_EXECUTE_TOOL_CONTRACT_VERSION,
        action: "tree.scope",
        args: cloneJson(scopeArgs) || {},
        viewPath: readPayload.viewPath,
        ledgerPath: readPayload.ledgerPath,
        repoRoot,
        repoId: readPayload.repoId,
        versionId: readPayload.versionId,
        config: beamConfig,
        ...(scopeVectorBridge ? { vectorBridge: scopeVectorBridge } : {}),
        deadline,
      }, {
        timeoutMs: remainingForScope,
        idempotent: true,
      }),
    ]);
    if (scopeResult.status !== "fulfilled") return markScopeBeamDegraded(envelope);

    const scopeEnvelope = /** @type {any} */ (scopeResult.value);
    const paths = (Array.isArray(scopeEnvelope?.data?.candidateFiles)
      ? scopeEnvelope.data.candidateFiles
      : [])
      .map((entry) => String(entry?.path || "").trim())
      .filter(Boolean)
      .slice(0, SCOPE_BEAM_STRUCTURE_FILE_LIMIT);
    let structureEnvelope = null;
    if (paths.length > 0 && this.#now() < deadline) {
      const remainingForStructure = Math.max(1, deadline - this.#now());
      const [structureResult] = await Promise.allSettled([
        this.#nativeToolCall({
          contractVersion: ATLAS_EXECUTE_TOOL_CONTRACT_VERSION,
          action: "code.structure",
          args: {
            paths,
            maxFiles: paths.length,
            includeSymbols: true,
            includeEdges: false,
          },
          viewPath: readPayload.viewPath,
          ledgerPath: readPayload.ledgerPath,
          repoRoot,
          repoId: readPayload.repoId,
          versionId: readPayload.versionId,
          config: beamConfig,
          deadline,
        }, {
          timeoutMs: remainingForStructure,
          idempotent: true,
        }),
      ]);
      if (structureResult.status === "fulfilled") structureEnvelope = structureResult.value;
    }
    return attachScopeBeam(envelope, {
      query: String(request.args?.query || ""),
      limit,
      scopeEnvelope,
      structureEnvelope,
    });
  }

  #repoKeyFor(request) {
    const wiKey = workItemKeyForRequest(request);
    if (wiKey) return wiKey;
    const config = request.config || {};
    const session = request.session || {};
    const boot = session.bootConfig || session || {};
    return normalizeRepoKey(
      config.repoRoot
      || config.cwd
      || boot?.atlas?.repoPath
      || boot?.cwd
      || request.args?.repoRoot
      || request.args?.cwd
      || "global",
    );
  }

  /**
   * The view a session's Atlas reads resolve to, without running a tool: no
   * observation, cache entry, coverage or refresh is recorded. Null when the
   * request has no Atlas read context.
   *
   * @param {Pick<AtlasToolRequest, "session" | "config" | "source">} request
   * @returns {Promise<{ viewPath: string, readRoot: string | null } | null>}
   */
  async readViewFor(request = {}) {
    const internal = { ...request, toolName: "symbol.search", action: "symbol.search", args: {} };
    const context = await this.#readContextFor({ ...internal, repoKey: this.#repoKeyFor(internal) }, this.#conductorFactory());
    return context?.viewPath ? { viewPath: context.viewPath, readRoot: context.readRoot || null } : null;
  }

  async #readPayloadFor(request, conductor = null) {
    if (!directReadEligible(request.action, request.args)) return null;
    const context = await this.#readContextFor(request, conductor);
    if (!context) return null;
    this.#assertReadContextCompatible(request, context);
    const args = request.args && typeof request.args === "object" ? request.args : {};
    const action = request.action;
    // action LAST: an `action` key inside args (a legitimate semantic arg for
    // some domains) must not clobber the resolved dispatch action — mirrors
    // the gateway branch in retrieve-runner, which spreads args first.
    const call = { ...args, action };
    const taskText = typeof args.taskText === "string"
      ? args.taskText
      : (action === "symbol.search" && typeof args.query === "string" ? args.query : undefined);
    const wantsSemantic = (action === "symbol.search" && args.semantic)
      || (action === "slice.build" && args.taskText && args.semantic !== false)
      || ((action === "context" || action === "context.summary" || action === "tree.scope") && args.taskText);
    if (wantsSemantic && workItemKeyForRequest(request) && context.readRoot && context.ledgerPath) {
      await seedWorkItemEmbeddingStore({
        mainRepoRoot: repoRootFromLedgerPath(context.ledgerPath, context.readRoot),
        worktreeRoot: context.readRoot,
        signal: request.signal,
      });
    }
    const boot = request.session?.bootConfig || request.session || {};
    const atlas = boot?.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
    const executionConfig = {
      ...(context.config && typeof context.config === "object" ? context.config : {}),
      ...(request.config && typeof request.config === "object" ? request.config : {}),
      ...(atlas.codeWindowPolicy ? { codeWindowPolicy: atlas.codeWindowPolicy } : {}),
    };
    return {
      call,
      viewPath: context.viewPath || null,
      ledgerPath: context.ledgerPath || null,
      versionId: String(context.versionId || ""),
      readRoot: context.readRoot || undefined,
      repoId: context.repoId || null,
      semantic: !!wantsSemantic,
      taskText,
      taskType: typeof args.taskType === "string" ? args.taskType : undefined,
      config: cloneJson(executionConfig) || {},
    };
  }

  #dedupeKey({ toolName, args, repoKey, codeWindowPolicy = null }) {
    const policyKey = codeWindowPolicy ? `|codeWindowPolicy=${stableStringify(codeWindowPolicy)}` : "";
    return `${repoKey}|${String(toolName || "")}|${stableStringify(args || {})}${policyKey}`;
  }

  #dedupeRepoKeyForRequest(request, repoKey) {
    const readRoot = this.#requestReadContext(request)?.readRoot;
    const rootKey = readRoot ? `${repoKey}|readRoot=${normalizeRepoKey(readRoot)}` : repoKey;
    const hashRefContext = request.config?.hashRefContext;
    return hashRefContext ? `${rootKey}|hashRefContext=${stableStringify(hashRefContext)}` : rootKey;
  }

  #invalidateMismatchedReadContext(request, repoKey) {
    const context = this.#readContexts.get(repoKey);
    if (!context) return;
    const requested = this.#requestReadContext(request);
    if (!requested?.readRoot) return;
    if (normalizeRepoKey(context.readRoot) === normalizeRepoKey(requested.readRoot)) return;
    this.clearReadContext(repoKey);
  }

  async #readContextFor(request, conductor = null) {
    const wiKey = workItemKeyForRequest(request);
    let context = this.#readContexts.get(wiKey || request.repoKey);
    const requested = this.#requestReadContext(request);
    if (context) return context;
    if (!wiKey && !ATLAS_NATIVE_COMPLETE_TOOL_ACTIONS.has(request.action)) return null;
    if (!wiKey) {
      if (!requested) return null;
      this.setReadContext(request.repoKey, requested);
      return requested;
    }
    const resolved = typeof conductor?.resolveReadContext === "function"
      ? await conductor.resolveReadContext({
        workItemKey: wiKey,
        workItemId: wiKey.replace(/^wi-/, ""),
        repoKey: request.repoKey,
        config: request.config || null,
        session: request.session || null,
        source: request.source || null,
      })
      : null;
    const resolvedMatchesRequest = resolved && typeof resolved === "object"
      && (
        !requested?.readRoot
        || normalizeRepoKey(resolved.readRoot) === normalizeRepoKey(requested.readRoot)
      );
    const resolvedMatchesView = !requested?.viewPath
      || normalizeRepoKey(resolved?.viewPath) === normalizeRepoKey(requested.viewPath);
    const effective = resolvedMatchesRequest && resolvedMatchesView ? resolved : requested;
    if (!effective) return null;
    this.setReadContext({ workItemId: wiKey }, effective);
    context = this.#readContexts.get(wiKey);
    return context || null;
  }

  #requestReadContext(request) {
    const config = request.config || {};
    const session = request.session || {};
    const boot = session.bootConfig || session || {};
    const atlas = boot?.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
    const workItemKey = workItemKeyForRequest(request);
    const projectRoot = config.projectRoot
      || boot?.projectRoot
      || config.storageRepoPath
      || atlas.storageRepoPath
      || null;
    const repoRoot = config.repoRoot || config.cwd || atlas.repoPath || projectRoot || boot?.cwd || null;
    if (!repoRoot) return null;
    const readRoot = config.readRoot || config.cwd || boot?.cwd || atlas.repoPath || repoRoot;
    const storageRepoRoot = config.storageRepoPath || atlas.storageRepoPath || projectRoot || repoRoot;
    const mountedWorktreeRead = !!workItemKey
      && !!projectRoot
      && normalizeRepoKey(readRoot) !== normalizeRepoKey(projectRoot);
    return {
      viewPath: String(
        (mountedWorktreeRead ? worktreeViewPath(readRoot) : null)
        || config.graphDbPath
        || config.requestedGraphDbPath
        || atlas.graphDbPath
        || atlas.requestedGraphDbPath
        || (mountedWorktreeRead ? worktreeViewPath(readRoot) : mainViewPath(projectRoot || repoRoot)),
      ),
      ledgerPath: String(
        config.ledgerDbPath
        || config.atlasV2LedgerDbPath
        || atlas.ledgerDbPath
        || atlas.atlasV2LedgerDbPath
        || ledgerDbPath(storageRepoRoot),
      ),
      versionId: String(config.versionId || atlas.versionId || "main"),
      readRoot: String(readRoot),
      repoId: config.repoId || atlas.repoId || null,
      config,
    };
  }

  #assertReadContextCompatible(request, context) {
    if (!workItemKeyForRequest(request)) return;
    const requested = this.#requestReadContext(request);
    if (!requested?.readRoot) return;
    const config = request.config || {};
    const session = request.session || {};
    const boot = session.bootConfig || session || {};
    const atlas = boot?.atlas && typeof boot.atlas === "object" ? boot.atlas : {};
    const projectRoot = config.projectRoot
      || boot?.projectRoot
      || config.storageRepoPath
      || atlas.storageRepoPath
      || null;
    if (!projectRoot || normalizeRepoKey(requested.readRoot) === normalizeRepoKey(projectRoot)) return;

    const expectedViewPath = worktreeViewPath(requested.readRoot);
    const actualViewPath = context.viewPath || null;
    const readRootMatches = normalizeRepoKey(context.readRoot) === normalizeRepoKey(requested.readRoot);
    const viewMatches = normalizeRepoKey(actualViewPath) === normalizeRepoKey(expectedViewPath);
    if (readRootMatches && viewMatches) return;

    const err = Object.assign(new Error(
      `ATLAS read context mismatch for ${workItemKeyForRequest(request)}: `
      + `read root ${requested.readRoot} requires mounted view ${expectedViewPath}; `
      + `resolved read root ${context.readRoot || "(missing)"}, view ${actualViewPath || "(missing)"}`,
    ), { code: "ATLAS_READ_CONTEXT_MISMATCH" });
    throw err;
  }

  #readContextVersion(context) {
    return stableStringify({
      viewPath: context?.viewPath || null,
      ledgerPath: context?.ledgerPath || null,
      versionId: context?.versionId || null,
      readRoot: context?.readRoot || null,
      repoId: context?.repoId || null,
    });
  }

  #clearRecentDedupeForRepo(repoKey) {
    const prefix = `${repoKey}|`;
    for (const key of [...this.#recentDedupe.keys()]) {
      if (String(key).startsWith(prefix)) this.#recentDedupe.delete(key);
    }
    for (const [key, entry] of [...this.#semanticRepeats.entries()]) {
      if (entry.repoKey === repoKey || String(key).startsWith(prefix)) {
        this.#semanticRepeats.delete(key);
      }
    }
    this.#dispatchCache?.clearRepo?.(repoKey);
  }

  #semanticRepeatHolds(key) {
    const entry = this.#semanticRepeats.get(key);
    if (!entry) return false;
    const source = entry.source;
    // An unreadable source proves nothing about whether the file changed.
    if (!source) return true;
    const signature = sourceFileSignature(source.root, source.path);
    if (signature !== "missing" && signature === source.signature) return true;
    this.#semanticRepeats.delete(key);
    return false;
  }

  #rememberSemanticRepeat(key, repoKey, source = null) {
    this.#semanticRepeats.set(key, { repoKey, atMs: this.#now(), source });
    while (this.#semanticRepeats.size > DEFAULT_SEMANTIC_REPEAT_MAX) {
      const oldest = this.#semanticRepeats.keys().next().value;
      if (oldest == null) break;
      this.#semanticRepeats.delete(oldest);
    }
  }

  #rememberDedupe(key, payload) {
    if (!successfulAtlasToolResult(payload)) return;
    this.#recentDedupe.set(key, { atMs: this.#now(), payload: cloneJson(payload) });
    while (this.#recentDedupe.size > this.#dedupeMax) {
      const oldest = this.#recentDedupe.keys().next().value;
      if (oldest == null) break;
      this.#recentDedupe.delete(oldest);
    }
  }

  async #branchForRepo(repoRoot) {
    try {
      return await resolveTargetBranchAsync(repoRoot || process.cwd());
    } catch {
      return "main";
    }
  }
}

function usageTelemetryEnabled(config = {}) {
  const value = config?.usageTelemetryEnabled ?? config?.atlas_usage_telemetry;
  if (value === false) return false;
  return !["off", "false", "0"].includes(String(value ?? "on").trim().toLowerCase());
}

export function treeScopeDiscoveryArgs(args = {}, repoRoot = "") {
  const taskText = typeof args.taskText === "string" ? args.taskText.trim() : "";
  if (!taskText || !repoRoot) return args;
  const wordTerms = [...new Set(
    taskText.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [],
  )].filter((term) => !TREE_SCOPE_TEXT_STOP_WORDS.has(term));
  const terms = [taskText, ...wordTerms].slice(0, 12);
  if (terms.length === 0) return args;
  const grep = grepIndexedSource({ repoRoot, terms, maxTotal: 20 });
  const discoveredPaths = [];
  const seen = new Set();
  for (const match of Array.isArray(grep?.matches) ? grep.matches : []) {
    const path = String(match?.path || "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    discoveredPaths.push(path);
  }
  return discoveredPaths.length > 0 ? { ...args, discoveredPaths } : args;
}

const TREE_SCOPE_TEXT_STOP_WORDS = new Set([
  "about", "after", "again", "against", "being", "between", "could",
  "during", "every", "first", "from", "have", "into", "only", "other",
  "should", "than", "that", "their", "them", "then", "there", "these",
  "they", "this", "those", "through", "under", "until", "when", "where",
  "which", "while", "with", "without", "would",
]);
