import { ATLAS_AGENT_HASH_REF_OWNER_SCOPES, ATLAS_BUFFER_EVENT_TYPES, ATLAS_CALLER_MODES, ATLAS_CODE_GRANULARITIES, ATLAS_EDIT_OPERATIONS, ATLAS_FETCH_REF_SEARCH_MODES, ATLAS_INDEX_REFRESH_MODES, ATLAS_MEMORY_AGENT_FEEDBACK_VERDICTS, ATLAS_MEMORY_DOMAINS, ATLAS_MEMORY_SPECIFIC_DOMAINS, ATLAS_OVERVIEW_LEVELS, ATLAS_RELATIONSHIP_KINDS, ATLAS_RUNTIME_OUTPUT_MODES, ATLAS_RUNTIME_STREAMS, ATLAS_SEARCH_ENTITIES, ATLAS_SEARCH_SCOPES, ATLAS_STRUCTURE_EDGE_KINDS, ATLAS_TASK_TYPES, ATLAS_TREE_REF_TYPES, ATLAS_USAGE_SCOPES, ATLAS_WIRE_FORMATS, ATLAS_WORKFLOW_ON_ERROR_MODES, ATLAS_WORKFLOW_TRACE_LEVELS } from "./atlas-params.js";
import { COMPACT_RELATIONSHIP_PROJECTION } from "./atlas-presentation.js";
// ATLAS v2 tool action schema definitions (pure data).
//
// The raw, undecorated ATLAS action surface. Per the catalog contract this
// holds pure data only. The merge with generated descriptor schemas
// (atlasDescriptorSchemaForAction), the surfacing filters, and the assembled
// ATLAS_TOOL_DEFS / SURFACED_ATLAS_TOOL_DEFS live in the integrations
// tool-descriptors module, which imports ATLAS_TOOL_DEFS_RAW from here.

import {
  INTERNAL_ATLAS_ACTIONS,
  INTERNAL_ATLAS_SURFACE_ACTIONS,
  INTERNAL_ATLAS_SURFACE_ACTION_SET,
  INTERNAL_TOOL_FAMILY,
} from "./internal-tools.js";
import { SYMBOL_GET_BATCH_POLICY } from "./symbol-get-batch.js";

// Agents read and send the short session handle; the canonical 64-hex form
// stays valid for internal callers and stored results.
const ATLAS_SYMBOL_ID_PATTERN = "^(?:s[1-9][0-9]{0,5}|[0-9a-f]{64}:[0-9]+)$";
// One vocabulary for selecting source on every agent-facing Atlas tool. The
// per-action execution fields stay accepted and off the surface;
// unified-selectors folds these onto them.
const NAMES_DESCRIPTION = "Class, method, function, and variable names.";
const SYMBOLS_DESCRIPTION = "Search directly by atlas symbol.";
const NAMES_FILE_DESCRIPTION = "Add a filepath when searching for names when available.";
const namesParameter = (maxItems) => ({ type: "array", minItems: 1, maxItems, items: { type: "string", minLength: 1 }, description: NAMES_DESCRIPTION });
const symbolsParameter = (maxItems) => ({ type: "array", minItems: 1, maxItems, items: { type: "string", minLength: 1 }, description: SYMBOLS_DESCRIPTION });

export const ATLAS_CODE_WINDOW_DEFAULT_POLICY = Object.freeze({
  maxWindowLines: 800,
  maxWindowTokens: 8000,
});

export const ATLAS_CODE_WINDOW_SAFETY_MAXIMUMS = Object.freeze({
  maxWindowLines: 20_000,
  maxWindowTokens: 200_000,
});

export function normalizeAtlasCodeWindowPolicy(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    maxWindowLines: boundedInteger(
      source.maxWindowLines,
      1,
      ATLAS_CODE_WINDOW_SAFETY_MAXIMUMS.maxWindowLines,
      ATLAS_CODE_WINDOW_DEFAULT_POLICY.maxWindowLines,
    ),
    maxWindowTokens: boundedInteger(
      source.maxWindowTokens,
      1,
      ATLAS_CODE_WINDOW_SAFETY_MAXIMUMS.maxWindowTokens,
      ATLAS_CODE_WINDOW_DEFAULT_POLICY.maxWindowTokens,
    ),
  };
}

function boundedInteger(value, minimum, maximum, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, parsed));
}

// Gateway tools that carry an Atlas action in args.action. The embedded host
// also routes "internal"; planner triage also unwraps "workflow".
export const ATLAS_GATEWAY_FAMILIES = Object.freeze(["query", "code", "repo", "agent"]);

const QUERY_GATEWAY_ACTIONS = Object.freeze([
  "symbol.search",
  "symbol.get",
  "symbol.card",
  "symbol.overview",
  "symbol.callers",
  "tree.branch",
  "tree.expand",
  "edit.plan",
  "code.survey",
  "code.structure",
  "review.delta",
  "review.analyze",
  "review.risk",
  "memory.surface",
  "memory.get",
]);

const CODE_GATEWAY_ACTIONS = Object.freeze([
  "code.skeleton",
  "code.lens",
  "code.window",
  "edit.plan",
  "code.survey",
  "code.structure",
]);

const REPO_GATEWAY_ACTIONS = Object.freeze([
  "action.search",
  "manual",
]);

const AGENT_GATEWAY_ACTIONS = Object.freeze([
  "memory.store",
  "memory.feedback",
]);

// Actions listed under more than one gateway. Every other action belongs to
// exactly one; the parity suite checks the lists against this table.
export const ATLAS_MULTI_GATEWAY_ACTIONS = Object.freeze({
  "edit.plan": Object.freeze(["query", "code", INTERNAL_TOOL_FAMILY]),
  "code.survey": Object.freeze(["query", "code"]),
  "code.structure": Object.freeze(["query", "code"]),
});

// The routed actions of each gateway tool, in agent-visible enum order. The
// dispatcher routes and validates against the same lists.
export const ATLAS_GATEWAY_ACTIONS = Object.freeze({
  query: QUERY_GATEWAY_ACTIONS,
  code: CODE_GATEWAY_ACTIONS,
  repo: REPO_GATEWAY_ACTIONS,
  agent: AGENT_GATEWAY_ACTIONS,
  [INTERNAL_TOOL_FAMILY]: INTERNAL_ATLAS_ACTIONS,
});

export { INTERNAL_ATLAS_ACTIONS, INTERNAL_ATLAS_SURFACE_ACTIONS, INTERNAL_ATLAS_SURFACE_ACTION_SET };

export const ATLAS_TOOL_DEFS_RAW = Object.freeze({
  "query": {
    type: "function",
    name: "atlas_query",
    description: "Dispatch one selected symbol, tree, code, review, or memory retrieval action, using the remaining fields as that action's arguments.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: QUERY_GATEWAY_ACTIONS, description: "Retrieval action to execute." },
      },
      required: ["action"],
      additionalProperties: true,
    },
  },
  "code": {
    type: "function",
    name: "atlas_code",
    description: "Dispatch one selected code outline, excerpt, survey, structure, window, or edit-planning action, using the remaining fields as that action's arguments.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: CODE_GATEWAY_ACTIONS, description: "Code inspection or planning action to execute." },
      },
      required: ["action"],
      additionalProperties: true,
    },
  },
  "repo": {
    type: "function",
    name: "atlas_repo",
    description: "Dispatch repository capability discovery by search or compact manual lookup, using the remaining fields as the selected action's arguments.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: REPO_GATEWAY_ACTIONS, description: "Repository discovery action to execute." },
      },
      required: ["action"],
      additionalProperties: true,
    },
  },
  "agent": {
    type: "function",
    name: "atlas_agent",
    description: "Dispatch one selected repository-memory storage or feedback action, using the remaining fields as that action's arguments.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: AGENT_GATEWAY_ACTIONS, description: "Repository-memory action to execute." },
      },
      required: ["action"],
      additionalProperties: true,
    },
  },
  [INTERNAL_TOOL_FAMILY]: {
    type: "function",
    name: "atlas_internal",
    description: "Trusted runtime dispatcher for bookkeeping, prefetch, lifecycle, policy, runtime, and database inventory actions.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: INTERNAL_ATLAS_ACTIONS, description: "Internal action to route through this gateway." },
      },
      required: ["action"],
      additionalProperties: true,
    },
  },
  "action.search": {
    type: "function",
    name: "atlas_action_search",
    description: "Search indexed capability metadata by query and namespace. Returns matching action names and compact summaries.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search terms such as symbol, memory, policy, risk, or raw window." },
        namespace: { type: "string", description: "Optional namespace filter such as repo, symbol, code, memory, policy, or agent." },
        limit: { type: "integer", description: "Maximum actions to return." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "manual": {
    type: "function",
    name: "atlas_manual",
    description: "Return compact capability documentation filtered by query or explicit action names, with optional JSON schemas.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filter manual entries by search terms." },
        actions: { type: "array", items: { type: "string" }, description: "Explicit action names to include." },
        limit: { type: "integer", description: "Maximum manual entries to return." },
        includeSchemas: { type: "boolean", description: "Include full JSON schemas. Defaults to compact parameter summaries." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "workflow": {
    type: "function",
    name: "atlas_workflow",
    description: "Workflow. Execute multiple native ATLAS v2 actions and data transforms in one call with $0/$stepId references, budget handling, and optional trace output.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional repository identifier shared across workflow steps." },
        steps: {
          type: "array",
          description: "Ordered workflow steps. Use action for ATLAS actions or fn for camelCase action aliases/data transforms.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional step id for later references like $search.items[0].symbol_id." },
              fn: { type: "string", description: "CamelCase ATLAS function alias or transform name such as dataPick." },
              action: { type: "string", description: "Canonical ATLAS action name such as symbol.search or code.skeleton." },
              args: { type: "object", description: "Step arguments. Exact string refs like $0.items[0].symbolId are resolved before execution." },
              maxResponseTokens: { type: "integer", description: "Optional per-step response token cap." },
            },
            additionalProperties: false,
          },
        },
        budget: {
          type: "object",
          properties: {
            maxTotalTokens: { type: "integer" },
            maxSteps: { type: "integer" },
            maxDurationMs: { type: "integer" },
          },
          additionalProperties: false,
        },
        onError: { type: "string", enum: [...ATLAS_WORKFLOW_ON_ERROR_MODES], description: "Whether to continue after a failed step. Defaults to continue." },
        defaultMaxResponseTokens: { type: "integer", description: "Default response cap for steps without maxResponseTokens." },
        onlyFinalResult: { type: "boolean", description: "Strip intermediate results from the returned payload." },
        trace: {
          type: "object",
          properties: {
            level: { type: "string", enum: [...ATLAS_WORKFLOW_TRACE_LEVELS] },
            includeResolvedArgs: { type: "boolean" },
            maxPreviewTokens: { type: "integer" },
          },
          additionalProperties: false,
        },
        dryRun: { type: "boolean", description: "Validate steps and references without executing." },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  "info": {
    type: "function",
    name: "atlas_info",
    description: "Diagnostics. Return native ATLAS v2 runtime, repository, storage, view freshness, ledger, and optional policy details.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional stable repository identifier." },
        includePolicy: { type: "boolean", description: "Include the effective native ATLAS v2 policy." },
        includeCounts: { type: "boolean", description: "Include small ledger row-count diagnostics when a ledger is open." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "traverse_ref": {
    type: "function",
    name: "atlas_traverse_ref",
    description: "Read omitted stored content using issued traversal_ref values. Returns visible evidence or inspect-only search matches, plus an opaque continuation when content remains.",
    parameters: {
      type: "object",
      properties: {
        traversal_ref: { type: ["string", "array"], items: { type: "string" }, description: "One issued opaque capability or independently needed capabilities together. Copy exactly." },
        traversal_refs: { type: "array", items: { type: "string" }, description: "Compatibility batch spelling for traversal_ref.", internalOnly: true },
        ref: { type: ["string", "array"], items: { type: "string" }, description: "Legacy fetch_ref input alias.", internalOnly: true },
        refs: { type: "array", items: { type: "string" }, description: "Legacy fetch_ref batch alias.", internalOnly: true },
        hashes: { type: "array", items: { type: "string" }, description: "Legacy hash alias.", internalOnly: true },
        offset: { type: "integer", description: "Leave unset: the capability already owns its offset." },
        limit: { type: "integer", description: "Characters per ref, not source lines. Omit for normal traversal; response budgets still apply." },
        search: { type: "string", description: "Optional case-insensitive search within missing stored-ref text. Auto mode tries a literal match first, then regex/OR syntax when no literal match exists." },
        search_mode: { type: "string", enum: [...ATLAS_FETCH_REF_SEARCH_MODES], description: "Search interpretation. Default: auto." },
        reaccessAuthorization: { type: "string", description: "One-use recovery token from a covered-source response. Requires one scalar string traversal_ref." },
      },
      required: ["traversal_ref"],
      additionalProperties: false,
    },
  },
  "fetch_ref": {
    type: "function",
    name: "atlas_fetch_ref",
    description: "Compatibility traversal for unseen stored #ref content. Batch every independently needed ref and use paging, slicing, or focused search for omitted spans. When the input is an issued traversal identity, a successful non-empty offset page promotes that same identity to evidence and returns a different opaque continuation only when more content remains. Search pages are inspect-only and non-citable; use their parent ref to create or cite a validated source-coordinate slice.",
    parameters: {
      type: "object",
      properties: {
        ref: { type: ["string", "array"], items: { type: "string" }, description: "One hash ref alias such as #a3f9, or every independently needed alias as one array batch." },
        refs: { type: "array", items: { type: "string" }, description: "Compatibility alias for a batch of hash refs.", internalOnly: true },
        hashes: { type: "array", items: { type: "string" }, description: "Alias for refs.", internalOnly: true },
        offset: { type: "integer", description: "Character offset for paged materialized refs; for search mode, matched-row offset. Default: 0." },
        limit: { type: "integer", description: "Characters per ref, not source lines. Omit for normal traversal. Default: 8000 outside researcher delivery; compatibility max: 60000. Researcher delivery uses up to 32000 text characters for one ref; multi-ref calls share 32000 with at most 8000 per ref and 24 unique refs." },
        search: { type: "string", description: "Optional case-insensitive search within materialized ref text. Auto mode tries a literal match first, then regex/OR syntax when no literal match exists. The result contains matching numbered lines." },
        search_mode: { type: "string", enum: [...ATLAS_FETCH_REF_SEARCH_MODES], description: "Search interpretation. Default: auto (literal first, then regex when the query contains regex syntax)." },
        reaccessAuthorization: { type: "string", description: "One-use attempt-scoped authorization returned with a covered source response. Valid only when ref is one scalar string; arrays require separate calls because the authorization permits exactly one stored ref to be delivered once more." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "create_ref": {
    type: "function",
    name: "atlas_create_ref",
    description: "Citation storage. Store inline text, a materialized ref slice, or a batch of chunks and receive evidence_ref identities for the already-visible chunks. The optional note remains attached to the stored ref.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, description: "Inline authored or assembled content to store, up to 60000 characters. Existing stored material can be selected with source_ref." },
        source_ref: { type: "string", description: "Existing materialized ref alias such as #a3f9 for a server-side slice. Combine with lines or offset and limit." },
        lines: { type: "string", description: "1-based line range within source_ref payload, e.g. \"120-180\"." },
        offset: { type: "integer", description: "Character offset within source_ref payload. Default 0." },
        limit: { type: "integer", description: "Maximum characters to take from source_ref payload." },
        note: { type: "string", description: "Optional 'what is this' (max 300 chars). Surfaces inside the stub and stays sticky through handoffs." },
        object_type: { type: "string", description: "Optional object type label for the stub. Default agent.chunk." },
        owner_scope: { type: "string", enum: [...ATLAS_AGENT_HASH_REF_OWNER_SCOPES], description: "Visibility scope. Default work_item so the evidence identity can be handed to later agents in the work item." },
        chunks: {
          type: "array",
          description: "Batch form: mint several chunks in one call (max 24) with per-item errors. Each item takes the same fields as the single form.",
          items: {
            type: "object",
            properties: {
              text: { type: "string", minLength: 1 },
              source_ref: { type: "string" },
              lines: { type: "string" },
              offset: { type: "integer" },
              limit: { type: "integer" },
              note: { type: "string" },
              object_type: { type: "string" },
              owner_scope: { type: "string", enum: [...ATLAS_AGENT_HASH_REF_OWNER_SCOPES] },
            },
            oneOf: [
              { required: ["text"] },
              { required: ["source_ref"] },
            ],
            additionalProperties: false,
          },
          minItems: 1,
        },
      },
      required: [],
      oneOf: [
        { required: ["text"] },
        { required: ["source_ref"] },
        { required: ["chunks"] },
      ],
      additionalProperties: false,
    },
  },
  "repo.register": {
    type: "function",
    name: "atlas_repo_register",
    description: "Lifecycle. Register the current repository with ATLAS v2, creating the ledger and an empty main view when needed.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional stable repository identifier." },
        repoRoot: { type: "string", description: "Absolute repository root override." },
        branch: { type: "string", description: "Baseline ledger branch. Defaults to the configured merge target." },
        buildEmptyView: { type: "boolean", description: "Create an empty main view on cold repositories. Defaults to true." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "repo.status": {
    type: "function",
    name: "atlas_repo_status",
    description: "Bookkeeping/version anchor. Fetch ATLAS repository status and latest ledger version identifiers; this does not count as meaningful ATLAS retrieval by itself.",
    parameters: {
      type: "object",
      properties: {
        detail: { type: "string", description: "Detail level: minimal, standard, or full." },
        surfaceMemories: { type: "boolean", description: "Surface relevant memories when enabled in ATLAS." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "index.refresh": {
    type: "function",
    name: "atlas_index_refresh",
    description: "Lifecycle. Refresh the ATLAS v2 ledger and materialized view for the repository, either fully or for a bounded list of paths.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: [...ATLAS_INDEX_REFRESH_MODES], description: "Refresh mode. smart chooses incremental when paths are supplied, otherwise full." },
        paths: { type: "array", items: { type: "string" }, description: "Canonical repo-relative paths for incremental refresh." },
        branch: { type: "string", description: "Ledger branch to refresh. Defaults to the configured merge target." },
        wait: { type: "boolean", description: "Reserved for async schedulers; embedded v2 currently returns the warm result." },
        async: { type: "boolean", description: "Request async operation semantics. Embedded v2 records the request but currently completes synchronously." },
        includeDiagnostics: { type: "boolean", description: "Include phase timings and bounded progress events in the response." },
        operationId: { type: "string", description: "Optional caller-provided operation id for progress correlation." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "repo.overview": {
    type: "function",
    name: "atlas_repo_overview",
    description: "Discovery overview. Fetch token-efficient ATLAS repository summaries, indexed coverage, directory summaries, and hotspots.",
    parameters: {
      type: "object",
      properties: {
        level: { type: "string", enum: [...ATLAS_OVERVIEW_LEVELS], description: "Detail level: stats, directories, hotspots, graph, or full." },
        includeHotspots: { type: "boolean", description: "Include hotspot analysis when supported." },
        directories: { type: "array", items: { type: "string" }, description: "Relative directories to focus on." },
        maxDirectories: { type: "integer", description: "Maximum directories to include." },
        maxExportsPerDirectory: { type: "integer", description: "Maximum exports to include per directory." },
        ifNoneMatch: { type: "string", description: "Optional ETag for conditional fetch.", internalOnly: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "repo.quality": {
    type: "function",
    name: "atlas_repo_quality",
    description: "Diagnostics. Inspect ATLAS v2 index quality: view freshness, edge resolution, parser health, embeddings, and feedback gaps.",
    parameters: {
      type: "object",
      properties: {
        probeTreeSitter: { type: "boolean", description: "Probe native parser availability for observed supported languages." },
        feedbackLimit: { type: "integer", description: "Maximum feedback aggregates to inspect for quality hints." },
        halfLifeDays: { type: "number", description: "Optional recency decay half-life in days for feedback weights." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "buffer.push": {
    type: "function",
    name: "atlas_buffer_push",
    description: "Live editor overlay. Push an unsaved buffer into ATLAS v2 retrieval without writing it to disk.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Canonical repository-relative path for the buffer." },
        content: { type: "string", description: "Full buffer contents." },
        sessionId: { type: "string", description: "Optional editor/session namespace.", internalOnly: true },
        version: { type: "integer", description: "Optional editor buffer version." },
        eventType: { type: "string", enum: [...ATLAS_BUFFER_EVENT_TYPES], description: "Editor event that produced this buffer update." },
        language: { type: "string", description: "Editor language id, when available." },
        dirty: { type: "boolean", description: "Whether the editor buffer has unsaved changes." },
        timestamp: { type: "string", description: "Editor event timestamp. Defaults to receipt time." },
        cursor: {
          type: "object",
          properties: {
            line: { type: "integer" },
            column: { type: "integer" },
          },
          additionalProperties: false,
        },
        selections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              startLine: { type: "integer" },
              startColumn: { type: "integer" },
              endLine: { type: "integer" },
              endColumn: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["filePath", "content"],
      additionalProperties: false,
    },
  },
  "buffer.checkpoint": {
    type: "function",
    name: "atlas_buffer_checkpoint",
    description: "Live editor overlay. Clear an ATLAS v2 buffer overlay after it has been saved, or optionally write it to disk.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Canonical repository-relative path for the buffer." },
        sessionId: { type: "string", description: "Optional editor/session namespace.", internalOnly: true },
        writeToDisk: { type: "boolean", description: "Write overlay contents to disk before clearing." },
        clear: { type: "boolean", description: "Clear the overlay even when disk contents differ." },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  "buffer.status": {
    type: "function",
    name: "atlas_buffer_status",
    description: "Live editor overlay. Inspect active ATLAS v2 unsaved buffers for the repository.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional canonical repository-relative path filter." },
        sessionId: { type: "string", description: "Optional editor/session namespace.", internalOnly: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "symbol.search": {
    type: "function",
    name: "atlas_symbol_search",
    description: "Locate unknown declarations. Returns ranked symbol names, file locations, and handles for focused reads, without implementation bodies.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "One unresolved symbol, concept, or code fragment. Code punctuation uses a case-insensitive literal source match; multiword concepts require all significant words on a source line." },
        limit: { type: "integer", description: "Maximum number of results to return." },
        semantic: { type: "boolean", description: "Enable semantic reranking when supported." },
        vectorCandidateLimit: { type: "integer", minimum: 1, maximum: 1000, description: "Experimental exact ANN candidate delivery depth.", internalOnly: true },
        filterDeclarationFiles: { type: "boolean", description: "Experimental declaration-file path-prior control.", internalOnly: true },
        filterToolingPaths: { type: "boolean", description: "Experimental tooling/test/generated/legacy path-prior control.", internalOnly: true },
        genericSymbolFrequencyThreshold: { type: "integer", minimum: 2, maximum: 100, description: "Experimental repeated-name candidate ranking threshold.", internalOnly: true },
        hierarchicalFileLimit: { type: "integer", minimum: 1, maximum: 40, description: "Experimental number of files admitted before final symbol interleaving.", internalOnly: true },
        withinFileSymbolRerank: { type: "boolean", description: "Experimental within-file symbol reranking that preserves file slots.", internalOnly: true },
        fileLexicalOverlapWeight: { type: "number", minimum: 0, maximum: 1, description: "Experimental native lexical file-score overlap weight.", internalOnly: true },
        vectorEvidenceWeight: { type: "number", minimum: 1, maximum: 4, description: "Reciprocal-rank votes cast by one vector hit in native fusion.", internalOnly: true },
        monorepoPackagePriors: { type: "boolean", description: "Experimental generic monorepo package/path priors.", internalOnly: true },
        semanticQueryNormalization: { type: "boolean", description: "Experimental normalized secondary semantic query.", internalOnly: true },
        scope: { type: "string", enum: [...ATLAS_SEARCH_SCOPES], description: "Search symbol names, symbol-body identifier tokens, or both. Default either." },
        entities: {
          type: "array",
          items: { type: "string", enum: [...ATLAS_SEARCH_ENTITIES] },
          description: "Entity families to include. Default symbols; feedback is returned in a separate entities list.",
          internalOnly: true,
        },
        sessionId: { type: "string", description: "Live-buffer overlay namespace supplied by the runtime.", internalOnly: true },
        taskText: { type: "string", description: "Auxiliary task-ranking context supplied by orchestration.", internalOnly: true },
        taskType: { type: "string", enum: [...ATLAS_TASK_TYPES], description: "Task classification supplied by orchestration.", internalOnly: true },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  "symbol.card": {
    type: "function",
    name: "atlas_symbol_card",
    description: "Compact relationship summary for an identified symbol or batch. Bounded output includes the target signature/source excerpt, source location, true caller/callee counts, and capped neighbour addresses. Submit every symbol needed for the same decision as one batch.",
    parameters: {
      type: "object",
      properties: {
        symbolId: {
          type: ["string", "array"],
          pattern: ATLAS_SYMBOL_ID_PATTERN,
          items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN },
          description: "One exact opaque ATLAS symbol ID or an array of IDs for a batch.",
        },
        symbolRef: {
          type: ["object", "array"],
          description: "One concrete symbol-name lookup or an array of lookups for a batch, each with optional file and kind constraints.",
          properties: {
            name: { type: "string", description: "Symbol name to resolve." },
            file: { type: "string", description: "Optional repository-relative file path containing the symbol." },
            kind: { type: "string", description: "Optional symbol kind hint." },
            exportedOnly: { type: "boolean", description: "Prefer exported symbols only when possible." },
          },
          required: ["name"],
          additionalProperties: false,
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Symbol name to resolve." },
              file: { type: "string", description: "Optional repository-relative file path containing the symbol." },
              kind: { type: "string", description: "Optional symbol kind hint." },
              exportedOnly: { type: "boolean", description: "Prefer exported symbols only when possible." },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        symbolIds: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Compatibility alias for a batch of symbol IDs.", internalOnly: true },
        symbolRefs: {
          type: "array",
          description: "Compatibility alias for a batch of symbol-name lookups.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Symbol name to resolve." },
              file: { type: "string", description: "Optional repository-relative file path containing the symbol." },
              kind: { type: "string", description: "Optional symbol kind hint." },
              exportedOnly: { type: "boolean", description: "Prefer exported symbols only when possible." },
            },
            required: ["name"],
            additionalProperties: true,
          },
          internalOnly: true,
        },
        ifNoneMatch: { type: "string", description: "Optional ETag for conditional fetch (single-card form only).", internalOnly: true },
        minCallConfidence: { type: "number", description: "Minimum call-confidence threshold.", internalOnly: true },
        includeResolutionMetadata: { type: "boolean", description: "Include ATLAS resolution metadata.", internalOnly: true },
        sessionId: { type: "string", description: "Live-buffer overlay namespace supplied by the runtime.", internalOnly: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "slice.build": {
    type: "function",
    name: "atlas_slice_build",
    description: "Task scoping. Build a bounded ATLAS slice for a task or known entry symbols before escalating into code evidence. TaskText-only requests use semantic entry discovery when embeddings are active and lexical entry discovery otherwise; provide entrySymbols or editedFiles for tighter precision.",
    parameters: {
      type: "object",
      properties: {
        taskText: { type: "string", description: "Natural-language task description." },
        semantic: { type: "boolean", description: "Enable semantic/vector entry discovery when configured. Defaults on for taskText when semantic dispatch is enabled." },
        taskType: { type: "string", enum: [...ATLAS_TASK_TYPES], description: "Optional task type for feedback-aware ranking." },
        entrySymbols: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Exact opaque ATLAS symbol IDs returned by indexed results." },
        editedFiles: { type: "array", items: { type: "string" }, description: "Relative edited file paths." },
        stackTrace: { type: "string", description: "Optional stack trace for debugging context." },
        failingTestPath: { type: "string", description: "Optional failing test path." },
        cardDetail: { type: "string", description: "ATLAS card detail level.", internalOnly: true },
        knownCardEtags: { type: "object", additionalProperties: { type: "string" }, description: "Optional map of symbolId to card ETag already held by the runtime; matching cards return lightweight refs.", internalOnly: true },
        ifNoneMatch: { type: "string", description: "Optional slice ETag for conditional fetch; matching slices return notModified metadata only.", internalOnly: true },
        wireFormat: { type: "string", enum: [...ATLAS_WIRE_FORMATS], description: "Response wire format selected by the runtime.", internalOnly: true },
        wireFormatVersion: { type: "integer", minimum: 1, maximum: 3, description: "Wire format version.", internalOnly: true },
        minConfidence: { type: "number", description: "Minimum slice expansion confidence.", internalOnly: true },
        minCallConfidence: { type: "number", description: "Minimum call-edge confidence.", internalOnly: true },
        includeResolutionMetadata: { type: "boolean", description: "Include internal resolution metadata.", internalOnly: true },
        maxCards: { type: "integer", description: "Budget: maximum cards." },
        maxTokens: { type: "integer", description: "Budget: maximum estimated tokens." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "slice.refresh": {
    type: "function",
    name: "atlas_slice_refresh",
    description: "Task scoping. Refresh an existing ATLAS slice incrementally when you already have a sliceHandle and knownVersion.",
    parameters: {
      type: "object",
      properties: {
        sliceHandle: { type: "string", description: "ATLAS slice handle." },
        knownVersion: { type: "string", description: "Known slice version." },
      },
      required: ["sliceHandle", "knownVersion"],
      additionalProperties: false,
    },
  },
  "slice.spillover.get": {
    type: "function",
    name: "atlas_slice_spillover_get",
    description: "Task scoping overflow. Fetch overflow symbols only when a truncated slice or delta returned a spilloverHandle.",
    parameters: {
      type: "object",
      properties: {
        spilloverHandle: { type: "string", description: "Spillover handle returned by a truncated slice." },
        cursor: { type: "string", description: "Optional pagination cursor." },
        pageSize: { type: "integer", description: "Page size from 1 to 100." },
      },
      required: ["spilloverHandle"],
      additionalProperties: false,
    },
  },
  "symbol.callers": {
    type: "function",
    name: "atlas_symbol_callers",
    description: "Find who calls or references a known symbol: one hop of symbols grouped by file with their symbols and names, without bodies or call-site lines. Re-export edges are excluded; dynamic or unresolved relationships may be absent.",
    parameters: {
      type: "object",
      properties: {
        symbols: symbolsParameter(1),
        symbolId: { internalOnly: true, type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Target symbol whose callers or references to list." },
        mode: { type: "string", enum: [...ATLAS_CALLER_MODES], description: "caller (default) lists direct calls; reference lists non-call references; all lists both." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum returned type/file/symbol entries; default 20." },
        offset: { type: "integer", minimum: 0, maximum: 100000, description: "Entry offset within the current index generation." },
        minConfidence: { type: "number", minimum: 0, maximum: 100, description: "Legacy minimum resolved-edge confidence, 0..1 or 0..100.", internalOnly: true },
        projection: { type: "string", enum: [COMPACT_RELATIONSHIP_PROJECTION], description: "Issued compact response projection selected by the runtime.", internalOnly: true },
        indexVersion: { type: "string", description: "Expected index generation for a continued page.", internalOnly: true },
      },
      required: [],
      anyOf: [
        { required: ["symbols"] },
        { required: ["symbolId"] },
      ],
      additionalProperties: false,
    },
  },
  "symbol.get": {
    type: "function",
    name: "atlas_symbol_get",
    description: "Read exact symbol bodies by names or by symbols. Names resolve directly without a prior lookup. Oversized bodies return a bounded page and traversal_ref; errors remain per item.",
    parameters: {
      type: "object",
      properties: {
        names: namesParameter(SYMBOL_GET_BATCH_POLICY.maxItems),
        symbols: symbolsParameter(SYMBOL_GET_BATCH_POLICY.maxItems),
        items: {
          internalOnly: true,
          type: "array", minItems: 1, maxItems: SYMBOL_GET_BATCH_POLICY.maxItems,
          description: "Independent exact selectors, each with symbolId or symbolRef{name,file?,kind?}. Use items alone as the selector mode.",
          items: { type: "object", properties: {
            symbolId: {type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN},
            symbolRef: {type: "object", properties: {name: {type: "string"}, file: {type: "string"}, kind: {type: "string"}, exportedOnly: {type: "boolean"}}, required: ["name"], additionalProperties: false},
            file: {type: "string"}, identifiersToFind: {type: "array", items: {type: "string"}, maxItems: 50},
            maxTokens: {type: "integer", minimum: 1, maximum: SYMBOL_GET_BATCH_POLICY.maxTokensPerSymbol},
          }, anyOf: [{required: ["symbolId"]}, {required: ["symbolRef"]}], additionalProperties: false},
        },
        symbolId: { internalOnly: true, type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Exact symbol ID returned by Atlas." },
        symbolRef: {
          internalOnly: true,
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, description: "A name is the declared name of a function, method, class, interface, type or constant, either bare (`run`) or with its owner (`Router.run`, `Router::run`)." },
            file: { type: "string", minLength: 1, description: "Optional exact repository-relative path." },
            kind: { type: "string", minLength: 1, description: "Optional exact indexed symbol kind." },
            exportedOnly: { type: "boolean", description: "Restrict exact matches to exported/public symbols." },
          },
          required: ["name"],
          additionalProperties: false,
          description: "Exact symbol reference used when no symbol ID is needed.",
        },
        file: { type: "string", minLength: 1, description: NAMES_FILE_DESCRIPTION },
        identifiersToFind: {
          internalOnly: true,
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string", minLength: 1 },
          description: "Optional exact identifiers whose in-body coverage should be reported.",
        },
        maxTokens: { internalOnly: true, type: "integer", minimum: 1, maximum: SYMBOL_GET_BATCH_POLICY.maxTokensPerSymbol, description: "Tokens per symbol; default and maximum 8000." },
      },
      anyOf: [
        { required: ["names"] },
        { required: ["symbols"] },
        { required: ["items"] },
        { required: ["symbolId"] },
        { required: ["symbolRef"] },
      ],
      additionalProperties: false,
    },
  },
  "symbol.overview": {
    type: "function",
    name: "atlas_symbol_overview",
    description: "Concrete call and reference sites for an identified symbol when its relationships are the missing fact, with relationship kinds, confidence, and locations.",
    parameters: {
      type: "object",
      properties: {
        symbolId: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Opaque ATLAS symbol ID whose usages should be listed." },
        kind: { type: "array", items: { type: "string", enum: [...ATLAS_RELATIONSHIP_KINDS] }, description: "Optional edge kinds to include." },
        limit: { type: "integer", description: "Maximum usage sites to return." },
        minConfidence: { type: "number", description: "Minimum edge confidence, either 0..1 or 0..100." },
      },
      required: ["symbolId"],
      additionalProperties: false,
    },
  },
  "tree.overview": {
    type: "function",
    name: "atlas_tree_overview",
    description: "Top-level code tree orientation. Returns the root page of the ATLAS containment tree plus the compressed-tree labeled area map.",
    parameters: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Exact ATLAS tree node id, such as root, dir:src, file:src/run.ts, or a symbol node id." },
        path: { type: "string", description: "Canonical repo-relative file or directory path to focus." },
        symbolId: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Stable ATLAS symbol ID/ref. Duplicated blobs may return multiple tree locations; pass path to disambiguate." },
        refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES], description: "Direct leaf ref lookup type." },
        refId: { type: "string", description: "Cluster/process id for ref lookup." },
        maxDepth: { type: "integer", description: "Descendant depth from focused node(s). Default 1, max 8." },
        limit: { type: "integer", description: "Maximum nodes to return. Default 100, max 500." },
        offset: { type: "integer", description: "Page offset into the focused subtree." },
        includeAggregates: { type: "boolean", description: "Include aggregate counts/raw metrics on each node. Default true." },
        includeTerms: { type: "boolean", description: "Include generated search terms on each node. Default false." },
        includeRefs: { type: "boolean", description: "Include direct cluster/process refs on returned nodes. Default false." },
        includeLatestRun: { type: "boolean", description: "Include latest tree-derived build run metadata. Default true." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "tree.branch": {
    type: "function",
    name: "atlas_tree_branch",
    description: "Containment-tree exploration for a path, node, symbol, cluster, or process. Returns paged descendants with paths, aggregate counts, and compressed-tree area labels.",
    parameters: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Exact ATLAS tree node id, such as root, dir:src, file:src/run.ts, or a symbol node id." },
        path: { type: "string", description: "Canonical repo-relative file or directory path to focus." },
        symbolId: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Stable ATLAS symbol ID/ref. Duplicated blobs may return multiple tree locations; pass path to disambiguate." },
        refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES], description: "Direct leaf ref lookup type." },
        refId: { type: "string", description: "Cluster/process id for ref lookup." },
        maxDepth: { type: "integer", description: "Descendant depth from focused node(s). Default 1, max 8." },
        limit: { type: "integer", description: "Maximum nodes to return. Optional: when omitted, ATLAS chooses 100-250 from indexed repository size. Max 500." },
        offset: { type: "integer", description: "Page offset into the focused subtree." },
        includeAggregates: { type: "boolean", description: "Include aggregate counts/raw metrics on each node. Default true." },
        includeTerms: { type: "boolean", description: "Include generated search terms on each node. Default false.", internalOnly: true },
        includeRefs: { type: "boolean", description: "Include direct cluster/process refs on returned nodes. Default false.", internalOnly: true },
        includeLatestRun: { type: "boolean", description: "Include latest tree-derived build run metadata. Default true.", internalOnly: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "tree.scope": {
    type: "function",
    name: "atlas_tree_scope",
    description: "Ranked task-scope discovery. Returns the ten highest-ranked candidate files inline and stores additional ranked pages in traversal_ref.",
    parameters: {
      type: "object",
      properties: {
        taskText: { type: "string", description: "Natural-language task, bug, or planning text to score against projected tree terms." },
        taskType: { type: "string", enum: [...ATLAS_TASK_TYPES], description: "Optional task type for test/scope hints." },
        paths: { type: "array", items: { type: "string" }, description: "Repo-relative file or directory seeds." },
        editedFiles: { type: "array", items: { type: "string" }, description: "Known or proposed repo-relative file scope seeds." },
        path: { type: "string", description: "Single repo-relative file or directory seed." },
        symbolIds: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Opaque ATLAS symbol IDs to use as exact seeds." },
        symbolId: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Single opaque ATLAS symbol ID seed." },
        nodeIds: { type: "array", items: { type: "string" }, description: "Exact tree node ids from tree.overview." },
        refs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES] },
              refId: { type: "string" },
            },
            required: ["refType", "refId"],
            additionalProperties: false,
          },
          description: "Cluster/process refs as weak seeds; broad refs are rejected and reported.",
        },
        refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES], description: "Single ref type." },
        refId: { type: "string", description: "Single cluster/process ref id." },
        maxFiles: { type: "integer", description: "Maximum candidate files returned. Default 40, max 500." },
        maxBranches: { type: "integer", description: "Maximum accepted containment branches. Default 12." },
        branchFileCap: { type: "integer", description: "Maximum files under one accepted branch before it is treated as broad. Default 40." },
        refMatchLimit: { type: "integer", description: "Maximum ref matches to score before treating the ref as broad. Default 50." },
        siblingNumericFamilyCap: { type: "integer", minimum: 1, maximum: 500, description: "Optional per-family cap for incrementing sibling filenames such as module_000.ts and module_001.ts. Omit to disable; exact seeds remain eligible." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "tree.expand": {
    type: "function",
    name: "atlas_tree_expand",
    description: "Breadth expansion around validated file, symbol, node, cluster, or process seeds. Returns surrounding branches, sibling files, tests, entrypoints, and deterministic scope and risk metrics.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: ["string", "array"], items: { type: "string" }, description: "One repo-relative file or directory seed or an array of seeds." },
        editedFiles: { type: "array", items: { type: "string" }, description: "Compatibility alias for path seeds.", internalOnly: true },
        path: { type: "string", description: "Compatibility alias for one paths entry.", internalOnly: true },
        symbolIds: { type: ["string", "array"], pattern: ATLAS_SYMBOL_ID_PATTERN, items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "One opaque ATLAS symbol ID or an array of IDs to use as exact seeds." },
        symbolId: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Compatibility alias for one symbolIds entry.", internalOnly: true },
        nodeIds: { type: ["string", "array"], items: { type: "string" }, description: "One exact indexed tree node ID or an array of node IDs." },
        refs: {
          type: ["object", "array"],
          properties: {
            refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES] },
            refId: { type: "string" },
          },
          required: ["refType", "refId"],
          additionalProperties: false,
          items: {
            type: "object",
            properties: {
              refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES] },
              refId: { type: "string" },
            },
            required: ["refType", "refId"],
            additionalProperties: false,
          },
          description: "One cluster or process ref or an array of refs to use as weak seeds; broad matches are reported separately.",
        },
        refType: { type: "string", enum: [...ATLAS_TREE_REF_TYPES], description: "Compatibility ref selector.", internalOnly: true },
        refId: { type: "string", description: "Compatibility ref selector.", internalOnly: true },
        maxFiles: { type: "integer", description: "Maximum candidate files returned. Default 40, max 500." },
        maxBranches: { type: "integer", description: "Maximum accepted containment branches. Default 12.", internalOnly: true },
        branchFileCap: { type: "integer", description: "Maximum files under one accepted branch before it is treated as broad. Default 40.", internalOnly: true },
        refMatchLimit: { type: "integer", description: "Maximum ref matches to score before treating the ref as broad. Default 50.", internalOnly: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "edit.plan": {
    type: "function",
    name: "atlas_edit_plan",
    description: "Preview-only edit planning. Produce symbol/file-scoped edit candidates with preconditions before using scoped write tools.",
    parameters: {
      type: "object",
      properties: {
        taskText: { type: "string", description: "Natural-language edit intent." },
        targetSymbols: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Opaque ATLAS symbol IDs to scope the plan." },
        targetFiles: { type: "array", items: { type: "string" }, description: "Repository-relative files to scope the plan." },
        search: { type: "string", description: "Text/pattern the planned edit expects to find." },
        replace: { type: "string", description: "Replacement text for replace plans." },
        operation: { type: "string", enum: [...ATLAS_EDIT_OPERATIONS], description: "Planned operation type." },
        maxEdits: { type: "integer", minimum: 1, maximum: 500, description: "Maximum preview edits to return." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "code.skeleton": {
    type: "function",
    name: "atlas_code_skeleton",
    description: "Map declarations in a known file without bodies or control flow. Returns names, ranges, signatures, symbol handles, and completeness counts. Includes class members and exports, but excludes local functions. If truncated, narrow with names or exportedOnly.",
    parameters: {
      type: "object",
      properties: {
        // Off the agent surface 2026-11-20: every logged call selected by file.
        // Surface it again with the short symbol handles, not the 64-hex canonical ID.
        symbolId: { internalOnly: true, type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Opaque ATLAS symbol ID selecting its containing file. Use names to focus declarations." },
        file: { type: "string", description: "Repository-relative file path to inspect." },
        exportedOnly: { type: "boolean", description: "Prefer exported symbols only when possible." },
        maxLines: { internalOnly: true, type: "integer", description: "Maximum declaration rows. Default 200; minimum 1, maximum 5000." },
        maxTokens: { internalOnly: true, type: "integer", description: "Approximate rendered map token budget. Default 4000; minimum 1, maximum 200000." },
        names: namesParameter(50),
        identifiersToFind: { internalOnly: true, type: "array", items: { type: "string" }, description: "Optional exact names to focus the outline." },
        ifNoneMatch: { type: "string", description: "Conditional-fetch ETag supplied by the runtime.", internalOnly: true },
        sessionId: { type: "string", description: "Live-buffer overlay namespace supplied by the runtime.", internalOnly: true },
        surveyGap: { internalOnly: true, type: "string", minLength: 3, description: "Ignored legacy input retained for compatibility." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "code.survey": {
    type: "function",
    name: "atlas_code_survey",
    description: "Locate relevant declarations across known paths when the exact target is unclear. Returns a ranked multi-file symbol preview and call map.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: ["string", "array"], items: { type: "string" }, description: "Repository-relative directory prefix or file path — one string or an array of them, e.g. \"src/billing\" or [\"lib/a.js\", \"lib/b.js\"]. Resolves up to 64 indexed files." },
        names: namesParameter(16),
        symbols: { internalOnly: true, type: "array", items: { type: "string" }, description: "Optional declaration names to focus the survey." },
        maxFiles: { type: "integer", minimum: 1, maximum: 64, description: "Optional. Cap on files surveyed. Default 64, minimum 1, maximum 64." },
        sessionId: { type: "string", description: "Optional session namespace shared with related code retrieval calls.", internalOnly: true },
      },
      required: ["paths"],
      additionalProperties: false,
    },
  },
  "code.structure": {
    type: "function",
    name: "atlas_code_structure",
    description: "Inspect known paths without source bodies. Returns files, declarations, imports, and selected relationship edges. Select the needed edgeKinds.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: ["string", "array"], items: { type: "string" }, description: "Repository-relative directory prefix or file path, e.g. \"src/routes\" or [\"lib/a.ts\", \"lib/b.ts\"]. Resolves up to 128 indexed files." },
        edgeKinds: { type: "array", items: { type: "string", enum: [...ATLAS_STRUCTURE_EDGE_KINDS] }, description: "Relationships to include; defaults to imports." },
        maxFiles: { type: "integer", description: "Optional cap on resolved indexed files. Default 64, max 128." },
        includeSymbols: { type: "boolean", description: "Include per-file symbol summaries. Default true." },
        includeEdges: { type: "boolean", description: "Include exact internal/inbound/outbound edge rows. Default true." },
      },
      required: ["paths"],
      additionalProperties: false,
    },
  },
  "code.db": {
    type: "function",
    name: "atlas_code_db",
    description: "Internal WI/setup DB query inventory. Not routed through agent gateways.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: ["string", "array"], items: { type: "string" }, description: "Repository-relative directory prefix or file path, e.g. \"src/scoring\" or [\"lib/a.ts\", \"lib/b.ts\"]. Resolves up to 128 indexed files." },
        maxFiles: { type: "integer", description: "Optional cap on resolved indexed files. Default 64, max 128." },
      },
      required: ["paths"],
      additionalProperties: false,
    },
  },
  "code.lens": {
    type: "function",
    name: "atlas_code_lens",
    description: "Locate names\u2019 uses within a known file or symbol. Returns matching locations and enclosing-symbol context; a match inside a declaration of up to 60 lines also returns that declaration\u2019s full source. Results may include string/comment occurrences. Submit scattered names together. Give names with either file or symbols.",
    parameters: {
      type: "object",
      properties: {
        names: namesParameter(50),
        symbols: symbolsParameter(1),
        symbolId: { internalOnly: true, type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Symbol handle from an Atlas result; searches within that symbol." },
        file: { type: "string", description: "Repository-relative path of the file to search." },
        identifiersToFind: { internalOnly: true, type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Identifiers to locate together, written as they appear in the source: any variable, function, property or type name, not only declarations. Results may include string/comment occurrences." },
        contextLines: { type: "integer", minimum: 0, maximum: 8, description: "Neighboring lines per match, clamped to 8." },
        ifNoneMatch: { type: "string", description: "Conditional-fetch ETag supplied by the runtime.", internalOnly: true },
        sessionId: { type: "string", description: "Live-buffer overlay namespace supplied by the runtime.", internalOnly: true },
      },
      required: [],
      anyOf: [
        { required: ["names", "file"] },
        { required: ["names", "symbols"] },
        { required: ["identifiersToFind", "symbolId"] },
        { required: ["identifiersToFind", "file"] },
      ],
      additionalProperties: false,
    },
  },
  "code.window": {
    type: "function",
    name: "atlas_code_window",
    description: "Read a coherent source region around known declarations, including intervening control flow. Select by file plus names, or by symbols. Use granularity to select declaration regions, blocks, or a broader anchored file window within the issued limits. It also reads text files outside the symbol index (stylesheets, JSON, Markdown, SQL, configuration): give the file, granularity fileWindow, and text that appears in the wanted region as names.",
    parameters: {
      type: "object",
      properties: {
        names: namesParameter(50),
        symbols: symbolsParameter(1),
        symbolId: { internalOnly: true, type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN, description: "Symbol handle from an Atlas result; reads that symbol." },
        file: { type: "string", description: "Repository-relative path of an existing file. The file need not be indexed source." },
        reason: { type: "string", description: "Why exact source is needed for this known symbol or anchored file region." },
        identifiersToFind: { internalOnly: true, type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Names declared in the selected file; include the names needed together. A name is the declared name of a function, method, class, interface, type or constant, either bare (`run`) or with its owner (`Router.run`, `Router::run`). In a file outside the symbol index, exact text from the wanted region, such as a key, selector or heading." },
        expectedLines: { type: "integer", description: "Desired line count for the requested file-window slice, not the total file length. Symbol and block reads use their definition bounds." },
        // Off the agent surface 2026-11-20: set in 34 of 8,849 logged calls, never by a researcher.
        autoFill: { internalOnly: true, type: "boolean", description: "Default true: keep partially new windows contiguous. False omits already-visible lines." },
        granularity: { type: "string", enum: [...ATLAS_CODE_GRANULARITIES], description: "symbol: named declarations (default); block: enclosing control flow; fileWindow: broader anchored source region." },
        maxTokens: { type: "integer", minimum: 1, maximum: ATLAS_CODE_WINDOW_SAFETY_MAXIMUMS.maxWindowTokens, description: "Inline token cap, clamped to the repository limit shown in the runtime contract." },
        sliceContext: { type: "object", description: "Task-slice accounting context supplied by orchestration.", internalOnly: true },
        sessionId: { type: "string", description: "Live-buffer overlay namespace supplied by the runtime.", internalOnly: true },
      },
      required: [],
      anyOf: [
        { required: ["reason", "symbols"] },
        { required: ["reason", "file", "names"] },
        { required: ["reason", "symbolId"] },
        { required: ["reason", "file", "identifiersToFind"] },
      ],
      additionalProperties: false,
    },
  },
  "context": {
    type: "function",
    name: "atlas_context",
    description: "Task-shaped discovery. Retrieve generated ATLAS context for explain, debug, review, or implement work before broad native reads.",
    parameters: {
      type: "object",
      properties: {
        taskText: { type: "string", description: "Task description for ATLAS context retrieval." },
        taskType: { type: "string", description: "Task type such as debug, review, implement, or explain." },
        contextMode: { type: "string", description: "Context breadth mode: precise or broad." },
        focusSymbols: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Optional opaque ATLAS symbol IDs returned by ATLAS results." },
        focusPaths: { type: "array", items: { type: "string" }, description: "Optional file paths to focus." },
        maxTokens: { type: "integer", description: "Budget: maximum generated context tokens." },
      },
      required: ["taskText"],
      additionalProperties: false,
    },
  },
  "context.summary": {
    type: "function",
    name: "atlas_context_summary",
    description: "Task-shaped summary. Retrieve compact ATLAS context with an answer, evidence list, quality hints, and next action guidance.",
    parameters: {
      type: "object",
      properties: {
        taskText: { type: "string", description: "Task description for ATLAS context retrieval." },
        taskType: { type: "string", description: "Task type such as debug, review, implement, or explain." },
        contextMode: { type: "string", description: "Context breadth mode: precise or broad." },
        focusSymbols: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Optional opaque ATLAS symbol IDs returned by ATLAS results." },
        focusPaths: { type: "array", items: { type: "string" }, description: "Optional file paths to focus." },
        maxTokens: { type: "integer", description: "Budget: maximum generated context tokens." },
        maxEvidence: { type: "integer", description: "Maximum evidence items to include in the compact summary." },
        includeCards: { type: "boolean", description: "Include compact symbol cards beside the summary evidence." },
      },
      required: ["taskText"],
      additionalProperties: false,
    },
  },
  "agent.feedback": {
    type: "function",
    name: "atlas_agent_feedback",
    description: "Record which symbols were useful or missing to improve future ATLAS context quality.",
    parameters: {
      type: "object",
      properties: {
        sliceHandle: { type: "string", description: "Slice handle used during the task." },
        usefulSymbols: { type: "array", items: { type: "string" }, description: "Opaque ATLAS symbol IDs that were helpful. Non-ID placeholders are accepted for diagnostics but do not improve symbol ranking." },
        missingSymbols: { type: "array", items: { type: "string" }, description: "Opaque ATLAS symbol IDs that were missing or needed. Non-ID placeholders are accepted for diagnostics but do not improve symbol ranking." },
        taskType: { type: "string", description: "Task type such as debug, review, implement, or explain." },
        taskText: { type: "string", description: "Short description of the task context." },
        taskTags: { type: "array", items: { type: "string" }, description: "Short outcome/context tags such as role:dev or outcome:succeeded." },
      },
      required: ["sliceHandle"],
      additionalProperties: false,
    },
  },
  "agent.feedback.query": {
    type: "function",
    name: "atlas_agent_feedback_query",
    description: "Query ATLAS feedback aggregates for offline tuning and relevance diagnostics.",
    parameters: {
      type: "object",
      properties: {
        since: { type: "string", description: "Optional ISO timestamp lower bound." },
        limit: { type: "integer", description: "Maximum aggregate rows to return." },
        taskType: { type: "string", description: "Optional task type filter such as debug, review, implement, or explain." },
        halfLifeDays: { type: "number", description: "Optional recency decay half-life in days for weighted aggregates." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "review.delta": {
    type: "function",
    name: "atlas_review_delta",
    description: "Review evidence. Fetch an ATLAS semantic diff and blast-radius delta between two ledger versions.",
    parameters: {
      type: "object",
      properties: {
        fromVersion: { type: "string", description: "Base version ID." },
        toVersion: { type: "string", description: "Head version ID." },
        maxCards: { type: "integer", description: "Budget: maximum cards." },
        maxTokens: { type: "integer", description: "Budget: maximum estimated tokens." },
      },
      required: ["fromVersion", "toVersion"],
      additionalProperties: false,
    },
  },
  "review.analyze": {
    type: "function",
    name: "atlas_review_analyze",
    description: "Review evidence. Run ATLAS PR risk analysis with scored findings, blast-radius evidence, and test recommendations.",
    parameters: {
      type: "object",
      properties: {
        fromVersion: { type: "string", description: "Base version ID." },
        toVersion: { type: "string", description: "Head version ID." },
        riskThreshold: { type: "number", description: "Optional risk threshold (0-100)." },
      },
      required: ["fromVersion", "toVersion"],
      additionalProperties: false,
    },
  },
  "review.risk": {
    type: "function",
    name: "atlas_review_risk",
    description: "Assessor-first review. Fetch ATLAS semantic delta, blast radius, risk findings, and test recommendations in one combined call.",
    parameters: {
      type: "object",
      properties: {
        fromVersion: { type: "string", description: "Base version ID." },
        toVersion: { type: "string", description: "Head version ID." },
        maxCards: { type: "integer", description: "Budget for the semantic delta." },
        maxTokens: { type: "integer", description: "Token budget for the semantic delta." },
        riskThreshold: { type: "number", description: "Optional risk threshold (0-100)." },
      },
      required: ["fromVersion", "toVersion"],
      additionalProperties: false,
    },
  },
  "memory.store": {
    type: "function",
    name: "atlas_memory_store",
    description: "Durable repository memory. Stores one verified, non-obvious lesson linked to exact symbols or files. Titles accept up to 120 characters and content up to 1200 characters.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short memory title, max 120 chars." },
        content: { type: "string", description: "Memory content, max 1200 chars. Capture why the decision/context matters." },
        domains: { type: "array", items: { type: "string", enum: [...ATLAS_MEMORY_SPECIFIC_DOMAINS] }, description: "Domain tags for scoped retrieval. An absent value files the memory under the general category." },
        symbolIds: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Optional linked ATLAS symbol IDs." },
        fileRelPaths: { type: "array", items: { type: "string" }, description: "Optional linked repo-relative files." },
        memoryId: { type: "string", description: "Optional existing memory ID to update." },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  "memory.feedback": {
    type: "function",
    name: "atlas_memory_feedback",
    description: "Evidence-based feedback for one existing memory. Records that the memory was used, stale, wrong, or duplicated, with an optional concise evidence note.",
    parameters: {
      type: "object",
      properties: {
        memoryId: { type: "string", description: "Exact existing memory ID." },
        verdict: { type: "string", enum: [...ATLAS_MEMORY_AGENT_FEEDBACK_VERDICTS], description: "Evidence-backed verdict. Used means the memory materially informed the work; stale, wrong, and duplicate identify a verified defect." },
        detail: { type: "string", description: "Optional short evidence note (one sentence)." },
      },
      required: ["memoryId", "verdict"],
      additionalProperties: false,
    },
  },
  "memory.surface": {
    type: "function",
    name: "atlas_memory_surface",
    description: "Find memory stubs for known paths, symbols, or domains without retrieving memory bodies.",
    parameters: {
      type: "object",
      properties: {
        symbolIds: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Symbols to probe." },
        fileRelPaths: { type: "array", items: { type: "string" }, description: "Files to probe." },
        domains: { type: "array", items: { type: "string", enum: [...ATLAS_MEMORY_DOMAINS] }, description: "Optional strict domain whitelist. General is a distinct domain, not a wildcard; omit this field to disable domain filtering." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "memory.get": {
    type: "function",
    name: "atlas_memory_get",
    description: "Read memory bodies relevant to known paths, symbols, or domains. Verify their claims against current evidence.",
    parameters: {
      type: "object",
      properties: {
        symbolIds: { type: "array", items: { type: "string", pattern: ATLAS_SYMBOL_ID_PATTERN }, description: "Symbols whose attached memories should be fetched." },
        fileRelPaths: { type: "array", items: { type: "string" }, description: "Files whose attached memories should be fetched." },
        domains: { type: "array", items: { type: "string", enum: [...ATLAS_MEMORY_DOMAINS] }, description: "Optional strict domain whitelist. General is a distinct domain, not a wildcard; omit this field to disable domain filtering." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "policy.get": {
    type: "function",
    name: "atlas_policy_get",
    description: "Policy. Fetch native ATLAS v2 policy for the current repository.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional repository identifier; defaults to the current ATLAS repo." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "policy.set": {
    type: "function",
    name: "atlas_policy_set",
    description: "Policy. Patch native ATLAS v2 policy values such as code-window caps, memory enablement, and runtime enablement.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional repository identifier; defaults to the current ATLAS repo." },
        policyPatch: {
          type: "object",
          properties: {
            maxWindowLines: { type: "integer" },
            maxWindowTokens: { type: "integer" },
            requireIdentifiers: { type: "boolean" },
            allowBreakGlass: { type: "boolean" },
            defaultMinCallConfidence: { type: "number" },
            defaultDenyRaw: { type: "boolean" },
            memoryEnabled: { type: "boolean" },
            runtimeEnabled: { type: "boolean" },
            budgetCaps: {
              type: "object",
              properties: {
                maxCards: { type: "integer" },
                maxEstimatedTokens: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      required: ["policyPatch"],
      additionalProperties: false,
    },
  },
  "usage.stats": {
    type: "function",
    name: "atlas_usage_stats",
    description: "Usage. Report eventually consistent native ATLAS v2 action counts, latency, and estimated token savings from the dedicated usage store (normally delayed by at most one flush interval).",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional repository identifier; defaults to the current ATLAS repo." },
        scope: { type: "string", enum: [...ATLAS_USAGE_SCOPES], description: "Stats scope." },
        since: { type: "string", description: "Optional ISO timestamp lower bound." },
        limit: { type: "integer", description: "Maximum history rows." },
        aggregateLimit: { type: "integer", description: "Maximum rows scanned for aggregate totals. Default: 1000." },
        persist: { type: "boolean", description: "Accepted for compatibility; native v2 records events continuously." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  "runtime.execute": {
    type: "function",
    name: "atlas_runtime_execute",
    description: "Runtime. Execute a policy-gated command inside the repository with timeout, output caps, redaction, and optional output artifact storage.",
    parameters: {
      type: "object",
      properties: {
        repoId: { type: "string", description: "Optional repository identifier; policy is scoped by repo." },
        runtime: { type: "string", description: "Runtime family or supported runtime alias to execute." },
        executable: { type: "string", description: "Optional PATH command override. Paths are denied." },
        args: { type: "array", items: { type: "string" }, description: "Arguments passed directly to the executable without a shell." },
        code: { type: "string", description: "Optional code snippet written to a temporary ATLAS artifact file and executed." },
        relativeCwd: { type: "string", description: "Working directory relative to repo root; must not escape the repo." },
        timeoutMs: { type: "integer", description: "Execution timeout in milliseconds." },
        queryTerms: { type: "array", items: { type: "string" }, description: "Terms for intent-mode output excerpts." },
        maxResponseLines: { type: "integer", description: "Maximum lines in summary mode." },
        persistOutput: { type: "boolean", description: "Persist full redacted output for runtime.queryOutput. Defaults true." },
        outputMode: { type: "string", enum: [...ATLAS_RUNTIME_OUTPUT_MODES], description: "Response verbosity. Defaults to minimal." },
      },
      required: ["runtime"],
      additionalProperties: false,
    },
  },
  "runtime.queryOutput": {
    type: "function",
    name: "atlas_runtime_query_output",
    description: "Runtime. Query persisted runtime output artifacts by keyword without re-running the command.",
    parameters: {
      type: "object",
      properties: {
        artifactHandle: { type: "string", description: "Artifact handle from runtime.execute." },
        queryTerms: { type: "array", items: { type: "string" }, description: "Keywords to search for." },
        maxExcerpts: { type: "integer", description: "Maximum excerpt windows to return." },
        contextLines: { type: "integer", description: "Context lines around each match." },
        stream: { type: "string", enum: [...ATLAS_RUNTIME_STREAMS], description: "Output stream to search." },
      },
      required: ["artifactHandle", "queryTerms"],
      additionalProperties: false,
    },
  },
  "scip.ingest": {
    type: "function",
    name: "atlas_scip_ingest",
    description: "SCIP. Ingest a prebuilt .scip index into the native ATLAS v2 ledger and rebuild the materialized view.",
    parameters: {
      type: "object",
      properties: {
        indexPath: { type: "string", description: "Path to the .scip index, absolute or relative to repo root." },
        dryRun: { type: "boolean", description: "Decode and summarize without mutating the ledger." },
        force: { type: "boolean", description: "Force reingest even when this fileset was already consumed." },
        branch: { type: "string", description: "Ledger branch to append path deltas to. Defaults to the active branch." },
      },
      required: ["indexPath"],
      additionalProperties: false,
    },
  },
  "file.read": {
    type: "function",
    name: "atlas_file_read",
    description: "Targeted file retrieval for markdown, configuration, templates, JSON, YAML, and data files. Supports line ranges, text search, and JSON-path selection.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "File path relative to the repository root." },
        maxBytes: { type: "integer", description: "Maximum bytes to read." },
        offset: { type: "integer", description: "0-based starting line number." },
        limit: { type: "integer", description: "Maximum lines to return." },
        search: { type: "string", description: "Case-insensitive regex pattern to search for." },
        searchContext: { type: "integer", description: "Context lines around each search match." },
        jsonPath: { type: "string", description: "Dot-separated path to extract from JSON/YAML files." },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  "file.write": {
    type: "function",
    name: "atlas_file_write",
    description: "Write non-indexed repository files through ATLAS using exactly one write mode.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "File path relative to the repository root." },
        content: { type: "string", description: "Full file content for create/overwrite mode." },
        replaceLines: {
          type: "object",
          description: "Replace a 1-based inclusive line range. Line numbers match the numbered lines read returns.",
          properties: {
            start: { type: "integer", minimum: 1, description: "1-based inclusive start line." },
            end: { type: "integer", minimum: 1, description: "1-based inclusive end line." },
            content: { type: "string", description: "Replacement content." },
          },
          required: ["start", "end", "content"],
          additionalProperties: false,
        },
        replacePattern: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Regex pattern to find." },
            replacement: { type: "string", description: "Replacement text." },
            global: { type: "boolean", description: "Replace all occurrences." },
          },
          required: ["pattern", "replacement"],
          additionalProperties: false,
        },
        jsonPath: { type: "string", description: "Dot-separated path to update in JSON/YAML." },
        jsonValue: { description: "Value to write when jsonPath is used." },
        insertAt: {
          type: "object",
          description: "Insert before a 1-based line; use line_count + 1 to insert after the last line.",
          properties: {
            line: { type: "integer", minimum: 1, description: "1-based line number to insert before." },
            content: { type: "string", description: "Content to insert." },
          },
          required: ["line", "content"],
          additionalProperties: false,
        },
        append: { type: "string", description: "Content to append to the file." },
        createBackup: { type: "boolean", description: "Create a .bak backup before modifying." },
        createIfMissing: { type: "boolean", description: "Create the file if it does not exist." },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
});
