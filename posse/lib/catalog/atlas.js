import { readonlySet } from "./readonly-collections.js";
// ATLAS-domain catalogue.
//
// Phase names, transport choices, vector backends, role order, server defaults,
// and the provider→transport map. Set forms are derived so the value list
// cannot drift from the validator.

// Preserve the established bound on qualified-identifier ambiguity details.
export const ATLAS_IDENTIFIER_BEARER_LIMIT = 12;

// Older model output may still use this action spelling. Runtime only offers
// the replacement when that action is already issued to the session.
export const ATLAS_HISTORICAL_ACTION_ALIASES = Object.freeze({
  "code.get": "symbol.get",
});

// Every session role reads code.structure through the compact projection.
// These roles keep the projection's own smaller inline page; every other role
// gets the wider bound below.
export const ATLAS_COMPACT_STRUCTURE_SMALL_PAGE_ROLES = Object.freeze(["researcher"]);
export const ATLAS_COMPACT_STRUCTURE_MAX_CHARS = 12_000;

// A post-commit WI refresh indexes the commit's bytes; paths a sibling job
// sharing the WI worktree dirties during the refresh are re-read from the
// commit in a follow-up pass. Bound those passes so a checkout that keeps
// changing still fails instead of looping.
export const ATLAS_WI_REFRESH_MAX_SOURCE_PASSES = 3;

// Budget for the vector bridge (query encode + read-only vector index open +
// nearest) that adds semantic candidates to tree.scope, including the
// planner's first tree.scope prefetch, and to the symbol.search scope beam.
// Past it the read runs lexical-only and records the fallback token below,
// so a slow index open cannot stall the call.
export const ATLAS_VECTOR_BRIDGE_DEADLINE_MS = 3_000;
export const ATLAS_VECTOR_BRIDGE_DEADLINE_FALLBACK = "vector_deadline";

// The worker's normal freshness retry window is three 2.5-second waits.
// A pending main warm may keep a fresh job out of the lease pool only for
// this bounded interval; the worker remains the authoritative readiness gate.
export const ATLAS_FRESHNESS_PRELEASE_FENCE_MS = 3 * 2500;

export const ATLAS_PATH_RECOVERY_POLICY = Object.freeze({
  indexedPathLimit: 5000,
  candidateLimit: 3,
  maxSuggestionDistance: 0.55,
  maxFilenameCorrectionDistance: 0.2,
  minCorrectionMargin: 0.2,
});

// ATLAS v2 has labeled options for the admin UI; the value-only Set is derived.
//
// `v2` is a deprecated alias for `on` — kept in the validator (and visible
// in the admin dropdown with the deprecation label) so existing DB rows keep
// loading. `normalizeAtlasV2Mode` collapses both to the canonical `on` at the
// boundary, so downstream code only sees `on`. Pick one for new docs/configs:
// `on`.
export const ATLAS_V2_MODE_VALUES = Object.freeze([
  Object.freeze({ value: "off", label: "off (disabled)" }),
  Object.freeze({ value: "shadow", label: "shadow (deprecated alias for on)" }),
  Object.freeze({ value: "preferred", label: "preferred (deprecated alias for on)" }),
  Object.freeze({ value: "on", label: "on (v2 authoritative)" }),
  Object.freeze({ value: "v2", label: "v2 (deprecated alias for on)" }),
  Object.freeze({ value: "required", label: "required (v2 fail-closed)" }),
]);
export const VALID_ATLAS_V2_MODES = readonlySet(
  ATLAS_V2_MODE_VALUES.map((entry) => (entry && typeof entry === "object" ? entry.value : entry)),
);

export const ATLAS_PHASE_VALUES = Object.freeze(["research", "planning", "assessment", "dev"]);
export const VALID_ATLAS_PHASES = readonlySet(ATLAS_PHASE_VALUES);

export const ATLAS_TRANSPORT_VALUES = Object.freeze(["v2"]);
export const VALID_ATLAS_TRANSPORTS = readonlySet(ATLAS_TRANSPORT_VALUES);

export const ATLAS_BOOT_REINDEX_POLICY_VALUES = Object.freeze(["always", "missing", "smart"]);
export const VALID_ATLAS_BOOT_REINDEX_POLICIES = readonlySet(ATLAS_BOOT_REINDEX_POLICY_VALUES);

export const ATLAS_SCIP_RESTAGE_POLICY_VALUES = Object.freeze(["never", "missing", "smart", "always"]);
export const VALID_ATLAS_SCIP_RESTAGE_POLICIES = readonlySet(ATLAS_SCIP_RESTAGE_POLICY_VALUES);
export const ATLAS_SCIP_MAX_AGE_HOURS_DEFAULT = 24;
// Warm purposes that publish a main-branch generation.
export const ATLAS_MAIN_GENERATION_PURPOSES = Object.freeze(["main-incremental", "main-full", "main-merge"]);
// Replay before parsing the merge diff. Fresh SCIP can then join the
// already queued incremental pass instead of scheduling a second intake.
export const ATLAS_POST_MERGE_ORDER = Object.freeze(["main-merge", "scip-restage", "main-incremental"]);
// Warm purposes that stage and ingest repository SCIP. WI warms are hot-view
// materialization only; repo-level SCIP belongs to main-branch warms.
export const ATLAS_SCIP_WARM_PURPOSES = ATLAS_MAIN_GENERATION_PURPOSES;

export const ATLAS_AUTO_FEEDBACK_VALUES = Object.freeze(["off", "dry-run", "write"]);
export const VALID_ATLAS_AUTO_FEEDBACK_MODES = readonlySet(ATLAS_AUTO_FEEDBACK_VALUES);

// Match the native tree compressor when max_seeds is omitted.
export const ATLAS_TREE_COMPRESSION_DEFAULT_MAX_SEEDS = 80;
export const ATLAS_TREE_COMPRESSION_MODE_VALUES = Object.freeze(["off", "deterministic", "ml"]);
export const VALID_ATLAS_TREE_COMPRESSION_MODES = readonlySet(ATLAS_TREE_COMPRESSION_MODE_VALUES);

// Historical raw values that mean "v2 is OFF". Kept for the mode normalizer
// so older persisted/settings values degrade predictably.
export const ATLAS_V2_FLAG_OFF_VALUES = readonlySet(["0", "false", "no", "off", "legacy"]);

// Historical/raw truthy values that collapse to the canonical `on` mode.
// Authority-mode normalization handles the deprecated shadow/preferred aliases
// and the fail-closed required mode separately.
export const ATLAS_V2_FLAG_ON_VALUES = readonlySet(["1", "true", "yes", "on", "v2"]);

// ATLAS SCIP mode is an admin/DB-backed setting. `on` consumes staged `.scip`
// files and attempts to stage one first when an indexer command is configured
// or auto-detected.
export const ATLAS_SCIP_MODE_VALUES = Object.freeze(["off", "on", "on-demand", "both"]);
export const VALID_ATLAS_SCIP_MODES = readonlySet(ATLAS_SCIP_MODE_VALUES);

// Languages with centrally managed SCIP indexer entries. This list feeds both
// the admin selector and the stager's auto-detection filter.
export const ATLAS_SCIP_LANGUAGE_OPTIONS = Object.freeze([
  Object.freeze({ value: "typescript", label: "TypeScript / JavaScript / TSX" }),
  Object.freeze({ value: "python", label: "Python" }),
  Object.freeze({ value: "php", label: "PHP" }),
  Object.freeze({ value: "go", label: "Go" }),
  Object.freeze({ value: "rust", label: "Rust" }),
  // scip-clang ships Linux/macOS binaries only; on Windows the indexer must
  // be provided manually (WSL, or atlas_scip_index_command override). The
  // option still lists everywhere so the setting round-trips identically to
  // the Rust candidate table (atlas_core scip_indexer_candidates).
  Object.freeze({ value: "clang", label: "C / C++ (scip-clang)" }),
]);
export const ATLAS_SCIP_LANGUAGE_VALUES = Object.freeze(ATLAS_SCIP_LANGUAGE_OPTIONS.map((entry) => entry.value));
export const ATLAS_SCIP_DEFAULT_LANGUAGE_VALUES = Object.freeze(["typescript", "python"]);
export const VALID_ATLAS_SCIP_LANGUAGES = readonlySet(ATLAS_SCIP_LANGUAGE_VALUES);

// Installation-level runners made available to the deterministic test tool
// for every selected language. Python is provisioned by Posse because pytest
// is not part of CPython; the other runners ship with their selected host
// language toolchains. Repository manifests may add isolated dependencies,
// but source detection must never create another copy of these base runners.
export const ATLAS_LANGUAGE_TEST_TOOLCHAINS = Object.freeze({
  typescript: Object.freeze({
    probe: Object.freeze(["node", "--version"]),
    runner: "node --test",
    hint: "install Node.js so `node --test` can run",
  }),
  python: Object.freeze({
    probe: Object.freeze(["python", "-m", "pytest", "--version"]),
    runner: "python -m pytest",
    managed: true,
    hint: "run `posse doctor` to install the shared Python + pytest test toolchain",
  }),
  php: Object.freeze({
    probe: Object.freeze(["php", "--version"]),
    runner: "php tests",
    hint: "install PHP so repository tests (phpunit/composer test) can run",
  }),
  go: Object.freeze({
    probe: Object.freeze(["go", "version"]),
    runner: "go test",
    hint: "install Go (https://go.dev/dl) so `go test` can run",
  }),
  rust: Object.freeze({
    probe: Object.freeze(["cargo", "--version"]),
    runner: "cargo test",
    hint: "install Rust via rustup (https://rustup.rs) so `cargo test` can run",
  }),
  clang: Object.freeze({
    probe: Object.freeze(["c++", "--version"]),
    runner: "C/C++ repository tests",
    hint: "install a C++ compiler so C/C++ repository tests can run",
  }),
});

export const ATLAS_SOURCE_LANGUAGE_ORDER = Object.freeze([
  "ts", "js", "py", "php", "go", "rs", "java", "kt", "cs", "c", "cpp", "sh",
]);

export const ATLAS_STORAGE_CONTRACT_VERSION = 1;
export const ATLAS_LEDGER_ENSURE_METHOD = "ledger-ensure";
export const ATLAS_LEDGER_WRITE_METHOD = "ledger-write";
export const ATLAS_VIEW_BUILD_METHOD = "view-build";
export const ATLAS_VIEW_APPLY_METHOD = "view-apply";
export const ATLAS_VIEW_TREE_REFRESH_METHOD = "view-tree-refresh";
export const ATLAS_VIEW_TREE_COMPRESSION_METHOD = "view-tree-compression";
export const ATLAS_VIEW_CLONE_METHOD = "view-clone";
export const ATLAS_VIEW_PATCH_META_METHOD = "view-patch-meta";
export const ATLAS_STORAGE_CACHE_STATS_METHOD = "storage-cache-stats";
export const ATLAS_STORAGE_CACHE_INVALIDATE_METHOD = "storage-cache-invalidate";

// Boot progress event: the boot pass finished its ledger intake, merged the
// main view at its canonical path, and published its generation when the
// source proof allowed it. Only the embedding tail remains.
export const ATLAS_BOOT_VIEWS_READY_EVENT = "atlas.boot.views_ready";

// Recorded (as embeddings_skipped_reason / on-demand fill reason) when an
// agent-facing pass skipped its vector writes because another pass held the
// repository's embedding store.
export const ATLAS_EMBEDDING_STORE_BUSY_REASON = "embedding_store_busy";
// Thrown by a background atlas_warm that found the embedding store held (by
// the boot pass's embedding tail, typically). The warm releases its slot and
// requeues itself after this delay, with no attempt penalty and no cap.
export const ATLAS_EMBEDDING_STORE_BUSY_CODE = "ATLAS_EMBEDDING_STORE_BUSY";
export const ATLAS_WARM_EMBEDDING_STORE_BUSY_REQUEUE_DELAY_MS = 20_000;

// Operator reasons for `posse admin memory flag` and the memory.feedback
// verdict each records. A reason with no verdict here flags the memory stale.
export const MEMORY_FLAG_REASON_VERDICTS = Object.freeze({
  contradicted: "wrong",
  wrong: "wrong",
  duplicate: "duplicate",
});
export const MEMORY_FLAG_REASONS = Object.freeze([
  ...Object.keys(MEMORY_FLAG_REASON_VERDICTS),
  "anchors_missing",
  "manual",
]);

export const ATLAS_ROLE_ORDER = Object.freeze([
  "researcher",
  "planner",
  "assessor",
  "dev",
  "artificer",
]);

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3939;
export const DEFAULT_SERVER_NAME = "atlas-v2";

// Canonical ATLAS embedding model identities. Jina remains the production
// default; CodeRank is staged for a future explicit model selector and must
// not be activated merely because its runtime method is available.
export const ATLAS_JINA_MODEL = Object.freeze({
  label: "Jina v2 code (ONNX)",
  provider: "jina-v2-code",
  indexModel: "local-onnx",
  modelName: "jinaai/jina-embeddings-v2-base-code",
  modelId: "jina-v2-code",
  mlModelId: "jina-code-embeddings",
  mlModelDirectory: "jina-code-embeddings",
  mlProfileId: "jina-code-embeddings-v1",
  artifactTask: "embedding",
  artifactPublisher: "jina",
  artifactRelease: "v2-base-code-q8",
  artifactArchiveFormat: "tar+zstd",
  dim: 768,
  dtype: "q8",
});

export const ATLAS_CODERANK_MODEL = Object.freeze({
  label: "CodeRankEmbed int8 (ONNX)",
  provider: "nomic-ai/CodeRankEmbed",
  indexModel: "local-onnx",
  modelName: "nomic-ai/CodeRankEmbed",
  modelId: "coderank-embed-int8",
  mlModelId: "coderank-embed-int8",
  mlModelDirectory: "coderank-embed-int8",
  mlProfileId: "coderank-embed-v1",
  artifactTask: "embedding",
  artifactPublisher: "nomic",
  artifactRelease: "coderank-embed-int8-v1",
  artifactArchiveFormat: "tar+zstd",
  dim: 768,
  dtype: "int8",
});

// Only models that are fully wired through the native artifact/runtime path
// belong in this selector. CodeRank remains staged above until that contract is
// complete; adding it here will automatically expose it in admin settings.
export const ATLAS_EMBEDDING_MODEL_OPTIONS = Object.freeze([
  Object.freeze({ value: ATLAS_JINA_MODEL.modelId, label: ATLAS_JINA_MODEL.label }),
  Object.freeze({ value: ATLAS_CODERANK_MODEL.modelId, label: ATLAS_CODERANK_MODEL.label }),
]);
export const VALID_ATLAS_EMBEDDING_MODEL_IDS = readonlySet(
  ATLAS_EMBEDDING_MODEL_OPTIONS.map((entry) => entry.value),
);
export const DEFAULT_ATLAS_EMBEDDING_MODEL_ID = ATLAS_JINA_MODEL.modelId;

export function normalizeAtlasEmbeddingModelId(value) {
  const modelId = String(value || "").trim().toLowerCase();
  return VALID_ATLAS_EMBEDDING_MODEL_IDS.has(modelId)
    ? modelId
    : DEFAULT_ATLAS_EMBEDDING_MODEL_ID;
}

export function atlasEmbeddingModelForId(value) {
  const modelId = normalizeAtlasEmbeddingModelId(value);
  return modelId === ATLAS_CODERANK_MODEL.modelId
    ? ATLAS_CODERANK_MODEL
    : ATLAS_JINA_MODEL;
}

export const DEFAULT_ATLAS_EMBEDDING_PROVIDER = ATLAS_JINA_MODEL.provider;

// Provider → how that provider consumes ATLAS.
//   transport: "mcp"      — exposed through the Posse MCP gateway
//   transport: "embedded" — exposed through in-process function-tool wrappers
export const PROVIDER_ATLAS_SUPPORT = Object.freeze({
  claude: Object.freeze({
    transport: "mcp",
    rationale: "Claude consumes ATLAS through the Posse MCP gateway.",
  }),
  anthropic: Object.freeze({
    transport: "embedded",
    rationale: "The Anthropic API uses in-process function tools, so ATLAS is exposed through embedded tool wrappers.",
  }),
  openai: Object.freeze({
    transport: "embedded",
    rationale: "OpenAI uses in-process function tools, so ATLAS should be exposed through embedded tool wrappers.",
  }),
  grok: Object.freeze({
    transport: "embedded",
    rationale: "Grok uses in-process function tools, so ATLAS should be exposed through embedded tool wrappers.",
  }),
  codex: Object.freeze({
    transport: "mcp",
    rationale: "Codex consumes ATLAS through Posse MCP gateway config overrides.",
  }),
});
