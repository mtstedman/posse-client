import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_CATALOG_LIMITS as limits, TEXT_MODEL_CHOICES_INTERNAL } from "../../../catalog/provider-model-defaults.js";
import { MAX_MODELS_PER_PROVIDER, normalizeModelId } from "../functions/model-catalog-normalize.js";

function readJson(file, maxBytes = limits.maxBytes) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > maxBytes) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function claudeCatalogPath(root) {
  const dir = path.join(root, "cache", "model-catalog");
  const account = readJson(process.env.CLAUDE_CONFIG_DIR
    ? path.join(root, ".claude.json") : path.join(root, "..", ".claude.json"), limits.maxAccountBytes);
  const org = account?.oauthAccount?.organizationUuid;
  if (!org) return null;
  const names = fs.readdirSync(dir).filter(name => name.startsWith(org + "-") && name.endsWith("-cc.json"));
  return names.length === 1 ? path.join(dir, names[0]) : null;
}

// Keep only selectable IDs and the concrete model each alias calls. Never
// retain the CLI's account settings, model instructions or prompt templates.
function parseSnapshot(provider, raw, now) {
  const codex = provider === "codex";
  const fetched = codex ? Date.parse(raw?.fetched_at) : raw?.fetchedAt;
  if (!Number.isFinite(fetched) || fetched > now + 60000 || now - fetched > limits.maxAgeMs) return null;
  const config = raw?.catalog?.surface === "cc" ? raw.catalog.config : null;
  const rows = codex ? raw?.models : config?.models;
  if (!Array.isArray(rows) || rows.length > MAX_MODELS_PER_PROVIDER) return null;

  const targets = new Map();
  const longContext = new Set();
  for (const row of rows) {
    if (row?.disabled || row?.deprecated) continue;
    if (codex ? row?.visibility !== "list" : !["main", "overflow"].includes(row?.section)) continue;
    const value = codex ? row.slug : row.id;
    const id = typeof value === "string" && normalizeModelId(value);
    if (!id) continue;
    targets.set(id, id);
    if (!codex && row.runtime?.max_input_tokens >= 1000000) longContext.add(id);
  }
  if (!targets.size) return null;
  if (!codex) {
    for (const [name, entry] of Object.entries(config.provider_alias_targets || {}).slice(0, MAX_MODELS_PER_PROVIDER)) {
      const id = normalizeModelId(entry?.default);
      if (normalizeModelId(name) === name && targets.has(id)) targets.set(name, id);
    }
    if (targets.has("opus") && targets.has("sonnet")) targets.set("opusplan", targets.get("opus"));
    if (targets.has("opus")) targets.set("best", targets.get("opus"));
    for (const name of TEXT_MODEL_CHOICES_INTERNAL.claude) {
      if (!name.endsWith("[1m]")) continue;
      const id = targets.get(name.slice(0, -4));
      if (longContext.has(id)) targets.set(name, id + "[1m]");
    }
  }
  return { targets };
}

// Even without a snapshot, known Claude aliases and long-context variants
// should not spend the one retry on the same underlying model.
export function cliModelTarget(provider, snapshot, id) {
  if (snapshot?.targets.has(id)) return snapshot.targets.get(id);
  if (provider !== "claude") return id;
  const base = id.replace(/\[1m\]$/, "");
  const suffix = id.slice(base.length);
  if (base.startsWith("claude-") || !TEXT_MODEL_CHOICES_INTERNAL.claude.includes(base)) return id;
  const family = ["best", "opusplan"].includes(base) ? "opus" : base;
  const target = TEXT_MODEL_CHOICES_INTERNAL.claude.find(name => name.startsWith(`claude-${family}-`));
  return target ? target + suffix : id;
}

export function hasCustomClaudeEndpoint() {
  return Boolean(process.env.ANTHROPIC_BASE_URL || process.env.CLAUDE_CODE_USE_BEDROCK ||
    process.env.CLAUDE_CODE_USE_VERTEX || process.env.CLAUDE_CODE_USE_FOUNDRY);
}

function catalogRoot(provider) {
  const home = process.env.POSSE_CLI_CATALOG_HOME || os.homedir();
  if (provider === "codex") return process.env.CODEX_HOME || path.join(home, ".codex");
  if (hasCustomClaudeEndpoint()) return null;
  return process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
}

export function isCodexApiMode(authMode) {
  return ["api", "api_key", "apikey"].includes(authMode);
}

export class CliModelCatalog {
  entries = new Map();

  get(provider, authMode, refresh = false) {
    const api = provider === "codex" && isCodexApiMode(authMode);
    const key = api ? "codex-api" : provider;
    const root = api ? null : catalogRoot(provider);
    const now = Date.now();
    const previous = this.entries.get(key);
    if (!refresh && previous && previous.root === root && previous.until > now) return previous;

    let file = null;
    let snapshot = null;
    try {
      if (root) file = provider === "codex" ? path.join(root, "models_cache.json") : claudeCatalogPath(root);
      if (file) snapshot = parseSnapshot(provider, readJson(file), now);
    } catch {
      // Missing, unreadable or changing CLI caches fall back to Remote/builtins.
    }
    const entry = { root, snapshot, until: now + limits.checkIntervalMs };
    this.entries.set(key, entry);
    return entry;
  }
}

export const cliModelCatalog = new CliModelCatalog();
