import { providerPauseClearTracker } from "../classes/ProviderPauseClearTracker.js";
import { getAtlasIntegrationConfig } from "../../integrations/functions/atlas.js";
import { NATIVE_API_PROVIDERS, PROVIDER_RUN_DEAD_ERROR_CODE, UNUSABLE_PROVIDER_FAILURE_CLASSES } from "../../../catalog/provider.js";
import { readModelSetting as readDbSetting } from "./shared/setting-read.js";
// lib/provider/provider.js — Provider router
//
// Selects the right LLM provider (claude, anthropic, openai, codex, grok, copilot) per role based on
// global account settings. Re-exports the unified interface so callers
// don't need to know which backend is active.
//
// Multi-provider: settings support comma-separated lists (e.g. "claude,openai").
// Execution treats the configured list as an equal-weight pool.

import { getConfiguredImageProviders } from "../../artifacts/functions/index.js";
import { getAtlasProviderSupport } from "../../integrations/functions/atlas.js";
import { setSetting } from "../../settings/functions/repository-settings.js";
import { assertTestContext } from "../../runtime/functions/test-context.js";
import { classifyProviderError, isPosseRaisedError } from "./shared/api-resilience.js";
import { PROVIDER_QUOTA_SCOPES } from "../../../catalog/provider.js";
import { isProviderQuotaBackoff } from "./shared/quota-reset.js";
import { providerPauseSettingKey, readProviderPauseRecord, writeProviderPause } from "./provider-pause-state.js";
import { providerRegistry, optionalProvidersMissingModule, reloadOptionalProvider } from "../classes/registry-singleton.js";
import { providerRuntimeState } from "../classes/runtime-state-singleton.js";
import { verifyProviderDispatchCapabilitiesSync } from "../../../shared/native/functions/engagement-client.js";
export { primeProviderDispatchCapabilities } from "../../../shared/native/functions/engagement-client.js";
import { getDefaultTierModel, PROVIDER_OPTIONS } from "./model-catalog.js";
import { isProviderEnabledByCatalog } from "./model-catalog-store.js";
import { resolveEffectiveTierModel } from "./model-catalog-validate.js";
import { DELEGATION_PROVIDER_ROLE_NAMES, PROVIDER_ROLE_NAMES, providerRoleForJobType } from "./roles.js";

const PERSISTED_RATE_LIMIT_MIN_SECONDS = 60;

// ─── Provider Modules ─────────────────────────────────────────────────────
//
// `providerRegistry` is constructed in the class tree
// (lib/domains/providers/classes/registry-singleton.js) and re-exported here so
// existing call sites don't have to track the move.

export { providerRegistry };

function canonicalProviderName(providerName) {
  return providerRegistry.canonicalName(providerName);
}

export function isProviderEnabledForAccount(providerName) {
  const canonicalName = canonicalProviderName(providerName);
  if (isProviderEnabledByCatalog(canonicalName)) return true;
  if (canonicalName !== "posse-local" || !providerRegistry.has(canonicalName)) return false;
  const provider = providerRegistry.get(canonicalName);
  try {
    return provider?.isLocalGenerationEnabled?.() === true;
  } catch {
    return false;
  }
}

/**
 * Returns a fresh Set of canonical provider names whose modules declare
 * `capabilities.images = true`. Computed live so providers loaded after
 * this module's eager import (codex/openai/grok dynamic imports below)
 * are included.
 */
export function getImageCapableProviders() {
  const result = new Set();
  for (const name of providerRegistry.providers.keys()) {
    const provider = providerRegistry.get(name);
    if (provider?.hasCapability?.("images")) result.add(name);
  }
  return result;
}

export function isImageCapableProvider(providerName) {
  const canonicalName = canonicalProviderName(providerName);
  const provider = providerRegistry.get(canonicalName);
  return Boolean(provider?.hasCapability?.("images"));
}

export function getSessionResumeCapableProviders() {
  const result = new Set();
  for (const name of providerRegistry.providers.keys()) {
    const provider = providerRegistry.get(name);
    if (provider?.hasCapability?.("sessionResume")) result.add(name);
  }
  return result;
}

export function isSessionResumeCapableProvider(providerName) {
  const canonicalName = canonicalProviderName(providerName);
  const provider = providerRegistry.get(canonicalName);
  return Boolean(provider?.hasCapability?.("sessionResume"));
}

export function getProviderAtlasSupport(providerName, {
  config = getAtlasIntegrationConfig(),
} = {}) {
  const canonicalName = canonicalProviderName(providerName || "claude");
  return getAtlasProviderSupport(canonicalName, { config });
}

export function providerSupportsAtlas(providerName, opts = {}) {
  return getProviderAtlasSupport(providerName, opts).supported;
}

export function getProviderAtlasMap({ config = getAtlasIntegrationConfig() } = {}) {
  const providers = PROVIDER_OPTIONS;
  return Object.fromEntries(providers.map((providerName) => [
    providerName,
    getProviderAtlasSupport(providerName, { config }),
  ]));
}

/** Resolve a provider module by name. */
function resolveProviderModule(providerName = "claude") {
  const canonicalName = canonicalProviderName(providerName || "claude");
  const provider = providerRegistry.get(canonicalName);
  if (provider) return provider;
  const loadErr = providerRegistry.getLoadError(canonicalName);
  const reason = loadErr
    ? loadErr.message?.split("\n")[0] || String(loadErr)
    : `provider module "${canonicalName}" not loaded`;
  const err = new Error(`Provider "${providerName}" is unavailable: ${reason}`);
  err.code = "PROVIDER_MODULE_UNAVAILABLE";
  err.provider = canonicalName;
  throw err;
}

// ─── Provider Resolution ────────────────────────────────────────────────────

// Parse provider config — first value in comma-separated list is the default
function parseProviderList(value) {
  if (!value) return ["claude"];
  const providers = value
    .split(",")
    .map((s) => canonicalProviderName(s))
    .filter(Boolean);
  return providers.length > 0 ? providers : ["claude"];
}


function persistedRateLimitSettingKey(providerName) {
  return providerPauseSettingKey(canonicalProviderName(providerName));
}

// The persisted pause (see provider-pause-state.js). `clearedAtMs` names an
// operator's clear of an earlier pause.
function readPersistedRateLimitState(providerName, { nowMs = Date.now() } = {}) {
  const record = readProviderPauseRecord(canonicalProviderName(providerName), { nowMs });
  if (!record) return null;
  const clearedAtMs = record.clear?.clearedAtMs ?? null;
  if (!record.pause) return { blocked: false, retryInSec: 0, reason: "", persisted: true, clearedAtMs };
  return {
    blocked: true,
    retryInSec: Math.ceil((record.pause.untilMs - nowMs) / 1000),
    reason: record.pause.reason,
    persisted: true,
    clearedAtMs,
  };
}

function applyOperatorPauseClear(mod, providerName, persisted) {
  providerPauseClearTracker.apply(canonicalProviderName(providerName), persisted?.clearedAtMs, () => {
    if (typeof mod.tripRateLimit === "function") mod.tripRateLimit(0);
  });
}

function persistRateLimitState(providerName, backoffSec, reason = "") {
  const canonicalName = canonicalProviderName(providerName);
  const sec = Math.max(0, Number(backoffSec) || 0);
  const key = persistedRateLimitSettingKey(canonicalName);
  if (sec <= 0) {
    try { setSetting(key, null); } catch {}
    return;
  }
  if (sec < PERSISTED_RATE_LIMIT_MIN_SECONDS) return;

  const nowMs = Date.now();
  const untilMs = nowMs + sec * 1000;
  const current = readPersistedRateLimitState(canonicalName, { nowMs });
  if (current?.blocked && nowMs + current.retryInSec * 1000 >= untilMs) return;

  try {
    writeProviderPause(canonicalName, { untilMs, reason, nowMs });
  } catch {
    // Account settings can be unavailable in isolated provider tests.
  }
}

function getRoleProviderList(role = "dev") {
  const configured = readDbSetting(`provider_${role}`) || null;
  return parseProviderList(configured);
}

function getExplicitConfiguredProviderSet() {
  const configured = new Set();
  for (const role of PROVIDER_ROLE_NAMES) {
    const value = readDbSetting(`provider_${role}`) || null;
    if (!value) continue;
    for (const provider of parseProviderList(value)) configured.add(provider);
  }

  return configured;
}

function getEffectiveUsageProviderSet() {
  const providers = new Set(getExplicitConfiguredProviderSet());
  for (const role of PROVIDER_ROLE_NAMES) {
    providers.add(getProviderName(role));
  }
  for (const provider of getConfiguredImageProviders()) {
    providers.add(provider);
  }
  return providers;
}

/**
 * Get the provider module for a given role (or explicit provider name).
 * If providerName is given, use it directly. Otherwise resolve from saved settings.
 * Returns the provider module object, which exports callProvider,
 * extractJson, escalateTier, MODEL_TIERS, and provider lifecycle helpers.
 */
export function getProvider(role = "dev", providerName = null) {
  const name = providerName || selectProviderName(role);
  const canonicalName = canonicalProviderName(name || "claude");

  const provider = providerRegistry.get(canonicalName);
  if (provider) return provider;

  const loadErr = providerRegistry.getLoadError(canonicalName);
  const reason = loadErr
    ? loadErr.message?.split("\n")[0] || String(loadErr)
    : `provider "${canonicalName}" is not loaded`;
  throw new Error(`Provider "${name}" selected for role "${role}" but not loaded: ${reason}`);
}

/**
 * Get the default provider name string for a given role.
 * Returns the first provider in the comma-separated list.
 */
export function getProviderName(role = "dev") {
  return getRoleProviderList(role)[0] || "claude";
}

export function selectProviderName(role = "dev") {
  const configured = getRoleProviderList(role);
  if (configured.length <= 1) return configured[0] || "claude";
  const ready = configured.filter((providerName) => isProviderReady(providerName).ready);
  const readinessPool = ready.length > 0 ? ready : configured;
  const available = readinessPool.filter((providerName) => {
    try {
      return !getProviderRateLimitState(providerName).blocked;
    } catch {
      return true;
    }
  });
  const pool = available.length > 0 ? available : readinessPool;
  const cursorKey = `role:${role}`;
  const cursor = providerRegistry.cursorNext(cursorKey);
  const selected = pool[cursor % pool.length] || pool[0] || "claude";
  return selected;
}

export function nextProviderSelectionCursor(key) {
  return providerRegistry.cursorNext(key);
}

/**
 * Get all available providers for a given role.
 * Returns the full comma-separated list (or global override as a single-element list).
 * Used by plan-time provider assignment to know which providers it can pick.
 */
export function getAvailableProviders(role = "dev") {
  return getRoleProviderList(role);
}

// Roles whose providers run text agents. The artificer's provider can be an
// image-only one, so it never lends a provider to another role.
const CAPACITY_FALLBACK_SOURCE_ROLES = Object.freeze(PROVIDER_ROLE_NAMES.filter((role) => role !== "artificer"));

/**
 * Providers a role may borrow when every provider configured for it is paused
 * for a usage limit or out of capacity. Only providers the operator already
 * configured for another agent role qualify, and only while they are ready
 * with credentials; the role's own providers are not repeated. Setting
 * provider_capacity_fallback=off keeps each role inside its own list.
 *
 * @param {string} [role]
 * @returns {string[]}
 */
export function getCapacityFallbackProviders(role = "dev") {
  if (String(readDbSetting("provider_capacity_fallback") || "on").trim().toLowerCase() === "off") return [];
  const own = new Set(getRoleProviderList(role).map((name) => canonicalProviderName(name)));
  const borrowed = [];
  for (const sourceRole of CAPACITY_FALLBACK_SOURCE_ROLES) {
    for (const provider of getRoleProviderList(sourceRole)) {
      const canonical = canonicalProviderName(provider);
      if (own.has(canonical) || borrowed.includes(provider)) continue;
      let selectable = false;
      try { selectable = isProviderSelectable(provider); } catch { selectable = false; }
      if (selectable) borrowed.push(provider);
    }
  }
  return borrowed;
}

/**
 * Check whether a role has multiple providers configured.
 * When true, plan-time provider assignment runs for that role's jobs.
 */
export function isMultiProvider(role = "dev") {
  return getAvailableProviders(role).length > 1;
}

/**
 * Check whether ANY role has multiple providers, meaning delegation is useful.
 */
export function needsDelegation() {
  return DELEGATION_PROVIDER_ROLE_NAMES.some((role) => getAvailableProviders(role).length > 1);
}

/**
 * Build a summary of available providers per role for plan-time assignment.
 * Returns an object like { dev: ["claude","openai"], assessor: ["claude"] }.
 */
export function getProviderMap() {
  const map = {};
  for (const role of DELEGATION_PROVIDER_ROLE_NAMES) {
    map[role] = getAvailableProviders(role);
  }
  return map;
}

/**
 * Get model tier info for a specific provider+tier combination.
 * Returns { model, label, ... } from that provider's MODEL_TIERS.
 */
export function getProviderTierInfo(providerName, tier) {
  const mod = resolveProviderModule(providerName);
  if (typeof mod.getModelTierConfig === "function") {
    return mod.getModelTierConfig(tier);
  }
  return mod.MODEL_TIERS[tier] || mod.MODEL_TIERS.standard;
}

// ─── Tier → Model Name ──────────────────────────────────────────────────────

/**
 * Resolve a model tier to its concrete model identifier.
 * Provider-aware: pass providerName ("claude", "openai"), role ("dev", "assessor"),
 * or jobType ("research", "fix") to auto-resolve the provider via saved settings.
 * Falls back to the default provider (claude) when none is given.
 */
export function tierModelName(tier, { providerName, role, jobType } = {}) {
  let name = providerName;
  if (!name) {
    const resolvedRole = role || providerRoleForJobType(jobType) || "dev";
    name = getProviderName(resolvedRole);
  }
  const providerKey = canonicalProviderName(name);
  const tierConfig = getProviderTierInfo(providerKey, tier);
  const candidate = tierConfig.model || getDefaultTierModel(providerKey, tier);
  // Stale-model guard: a configured model that vanished from the merged
  // catalog warns and resolves to the tier default (per enforcement mode)
  // instead of failing at the provider API.
  return resolveEffectiveTierModel(providerKey, tier, candidate).model;
}

// ─── Provider Readiness ─────────────────────────────────────────────────────

// Node raises ERR_MODULE_NOT_FOUND when a provider's import graph can't be
// resolved. The message names the unresolved specifier — e.g. "Cannot find
// package 'some-package' imported from ...". Report the actual missing
// specifier so a damaged Node installation has an actionable diagnostic.
function missingModuleSpecifier(loadErr) {
  const match = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(loadErr?.message || "");
  return match ? match[1] : null;
}

// Translate a provider module's load error into an actionable reason. For
// ERR_MODULE_NOT_FOUND we name the actual missing dependency.
function providerLoadErrorReason(canonicalName, loadErr) {
  if (!loadErr) return `provider module "${canonicalName}" not loaded`;
  if (loadErr.code !== "ERR_MODULE_NOT_FOUND") {
    return loadErr.message?.split("\n")[0] || String(loadErr);
  }
  const missing = missingModuleSpecifier(loadErr);
  if (missing) {
    return `${canonicalName} provider dependency "${missing}" not installed (run npm install)`;
  }
  return `${canonicalName} provider dependencies not available (run npm install)`;
}

// ─── Provider Dependency Self-Heal ──────────────────────────────────────────

/**
 * Optional providers that failed to LOAD at boot because of a missing module
 * (ERR_MODULE_NOT_FOUND) — the one provider-load failure that a dependency
 * install can recover. The boot dependency check is dryRun and cannot repair
 * an incomplete Node installation by itself.
 *
 * @returns {string[]} canonical provider names
 */
export function getProvidersNeedingDependencyRepair() {
  return optionalProvidersMissingModule();
}

/**
 * Self-heal optional providers whose missing module is install-recoverable: run
 * a (caller-supplied) scoped node dependency install, then re-import each
 * affected provider in-process so its chip flips ✗ → ✓ with no restart. The
 * install runner is injected so this stays decoupled from the dependency-sync
 * worker (and is trivially mockable in tests). Always best-effort: a failed
 * install or a still-broken re-import is reported, never thrown.
 *
 * @param {{
 *   runNodeDependencySync?: (opts: { signal?: AbortSignal|null, onProgress?: ((message: string) => void)|null, forceNodeInstall?: boolean }) => Promise<any>,
 *   onProgress?: ((message: string) => void) | null,
 *   signal?: AbortSignal | null,
 * }} [input]
 * @returns {Promise<{ attempted: boolean, missing: string[], repaired: string[], stillBroken: string[], install: any }>}
 */
export async function repairMissingProviderDependencies({
  runNodeDependencySync,
  onProgress = null,
  signal = null,
} = {}) {
  const firstErrLine = (value) => String(value?.message || value || "").split("\n")[0];
  const missing = getProvidersNeedingDependencyRepair();
  if (missing.length === 0) {
    return { attempted: false, missing: [], repaired: [], stillBroken: [], install: null };
  }
  if (typeof runNodeDependencySync !== "function") {
    return { attempted: false, missing, repaired: [], stillBroken: missing, install: null };
  }
  onProgress?.(`repairing provider dependencies: ${missing.join(", ")}`);
  let install = null;
  try {
    // The provider load error itself proves the tree is incomplete. Force a
    // manifest-backed install even when top-level package probes and the manifest
    // stamp otherwise look healthy.
    install = await runNodeDependencySync({ signal, onProgress, forceNodeInstall: true });
  } catch (err) {
    return { attempted: true, missing, repaired: [], stillBroken: missing, install: { ok: false, error: firstErrLine(err) } };
  }
  if (signal?.aborted) {
    return { attempted: true, missing, repaired: [], stillBroken: missing, install };
  }
  const repaired = [];
  const stillBroken = [];
  for (const name of missing) {
    // eslint-disable-next-line no-await-in-loop -- re-imports are cheap and serialized to keep registry writes ordered
    const ok = await reloadOptionalProvider(name);
    (ok ? repaired : stillBroken).push(name);
  }
  return { attempted: true, missing, repaired, stillBroken, install };
}

/**
 * Check whether a provider is operationally ready (module loaded + credentials present).
 * Use this during plan validation to reject jobs early rather than failing at execution time.
 *
 * @param {string} providerName - "claude" | "anthropic" | "openai" | "codex" | "grok"
 * @param {string} [capability] - Optional capability check: "images" to verify image generation readiness
 * @returns {{ ready: boolean, reason: string|null }}
 */
export function isProviderReady(providerName, capability = null) {
  const canonicalName = canonicalProviderName(providerName);
  const dead = getProviderRunFailure(canonicalName);
  if (dead) return { ready: false, reason: `dead for this run (${dead.reason})` };
  // A provider that generates images on this machine answers for itself: it
  // has no credentials, and needs neither a text model nor the text opt-in.
  if (capability === "images" && providerRegistry.has(canonicalName)) {
    const local = providerRegistry.get(canonicalName);
    if (typeof local?.isImageReady === "function") {
      try { return local.isImageReady() || { ready: false, reason: "local image generation is unavailable" }; }
      catch (error) { return { ready: false, reason: String(error?.message || error) }; }
    }
  }
  if (!isProviderEnabledForAccount(canonicalName)) {
    return { ready: false, reason: `provider "${canonicalName}" is disabled by the model catalog` };
  }
  if (!providerRegistry.has(canonicalName)) {
    const loadErr = providerRegistry.getLoadError(canonicalName);
    return { ready: false, reason: providerLoadErrorReason(canonicalName, loadErr) };
  }
  if (NATIVE_API_PROVIDERS.includes(canonicalName)) {
    try {
      verifyProviderDispatchCapabilitiesSync(canonicalName);
    } catch (error) {
      return { ready: false, reason: String(error?.message || error) };
    }
  }
  if (capability === "images" && !isImageCapableProvider(canonicalName)) {
    return { ready: false, reason: `provider "${providerName}" does not support image generation` };
  }
  if (canonicalName === "claude") {
    const ready = providerRegistry.get("claude")?.isReady?.();
    return ready || { ready: false, reason: "claude provider not loaded" };
  }

  // Module loaded — now check credentials. Providers self-declare the env
  // vars they need via getCredentialEnvVars(); codex/claude expose richer
  // checks via isReady() and hasCredentials() because their auth flows are
  // not purely env-var-driven.
  const providerModule = providerRegistry.get(canonicalName);
  const envVars = typeof providerModule?.getCredentialEnvVars === "function"
    ? providerModule.getCredentialEnvVars()
    : [];
  for (const envVar of envVars) {
    if (!process.env[envVar]) {
      return { ready: false, reason: `${envVar} not set` };
    }
  }

  if (canonicalName === "codex") {
    const ready = providerModule?.isReady?.();
    if (ready && !ready.ready) return ready;
    if (typeof providerModule?.hasCredentials === "function" && !providerModule.hasCredentials()) {
      return { ready: false, reason: "Codex OAuth credentials not found (~/.codex/auth.json). API keys require codex_auth_mode=api." };
    }
  } else {
    if (typeof providerModule?.isReady === "function") {
      const ready = providerModule.isReady();
      if (ready && !ready.ready) return ready;
    }
    if (typeof providerModule?.hasCredentials === "function" && !providerModule.hasCredentials()) {
      return { ready: false, reason: `${canonicalName} credentials not found` };
    }
  }

  return { ready: true, reason: null };
}

export function isProviderSelectable(providerName) {
  const canonicalName = canonicalProviderName(providerName);
  if (!isProviderEnabledForAccount(canonicalName)) return false;
  if (canonicalName === "claude") return isProviderReady("claude", null).ready;
  if (!providerRegistry.has(canonicalName)) return false;

  const mod = providerRegistry.get(canonicalName);
  if (typeof mod.hasCredentials === "function") {
    const ready = typeof mod.isReady === "function" ? mod.isReady() : { ready: true };
    return !!mod.hasCredentials() && !!ready.ready;
  }

  return isProviderReady(canonicalName, null).ready;
}

function _inferLimitTokens(usedTokens, observedPct) {
  const pct = Number(observedPct);
  const used = Number(usedTokens);
  if (!Number.isFinite(used) || used < 0) return null;
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return null;
  const inferred = Math.ceil(used / (pct / 100));
  return Number.isFinite(inferred) && inferred > 0 ? Math.max(used, inferred) : null;
}

export function inferProviderWindowLimit(providerName, windowKey, observedPct, opts = {}) {
  const mod = resolveProviderModule(providerName);
  if (typeof mod.getUsageSummary !== "function") return null;
  const summary = mod.getUsageSummary(opts);
  const window = summary?.windows?.find((entry) => entry.key === windowKey);
  if (!window) return null;
  const limitTokens = _inferLimitTokens(window.usedTokens, observedPct);
  if (limitTokens == null) return null;
  return {
    provider: summary.provider,
    windowKey,
    observedPct: Number(observedPct),
    usedTokens: window.usedTokens || 0,
    limitTokens,
    remainingTokens: Math.max(0, limitTokens - (window.usedTokens || 0)),
    resetAt: window.resetAt || null,
  };
}

// ─── Boot-time Health Check ─────────────────────────────────────────────────

/**
 * Returns an array of { provider, status, detail } objects describing
 * the readiness of each configured provider. Call during scheduler boot.
 */
export function getProviderHealth() {
  const results = [];
  const imageProviders = [...new Set(getConfiguredImageProviders().map((name) => canonicalProviderName(name)).filter(Boolean))];
  const configuredProviders = new Set(
    PROVIDER_ROLE_NAMES
      .flatMap((role) => getAvailableProviders(role))
      .map((name) => canonicalProviderName(name))
      .filter(Boolean),
  );

  const healthRow = (providerName, { capability = null, suffix = "" } = {}) => {
    const canonical = canonicalProviderName(providerName);
    const ready = isProviderReady(canonical, capability);
    const loaded = providerRegistry.has(canonical);
    const status = getProviderRunFailure(canonical) ? "dead" : ready.ready
      ? "available"
      : (!capability && (canonical === "openai" || canonical === "anthropic") && loaded ? "loaded (no credentials)" : "unavailable");
    return {
      provider: suffix ? `${canonical}-${suffix}` : canonical,
      status,
      detail: ready.ready ? null : ready.reason,
    };
  };

  for (const providerName of PROVIDER_OPTIONS) {
    if (configuredProviders.has(providerName)) results.push(healthRow(providerName));
  }
  for (const providerName of imageProviders) {
    results.push(healthRow(providerName, { capability: "images", suffix: "images" }));
  }

  return results;
}

// ─── Provider-Aware Rate Limit / Backoff ───────────────────────────────────

/**
 * Parse a provider error and return the recommended backoff in seconds.
 * Delegates to the provider module's parseErrorBackoff() if available,
 * otherwise falls back to conservative defaults.
 *
 * @param {string} providerName - "claude" | "openai" | etc.
 * @param {Error} err - The error from the provider call.
 * @returns {{ backoffSec: number, isRateLimit: boolean, source: string }}
 */
export function getProviderBackoff(providerName, err) {
  const mod = resolveProviderModule(providerName);
  if (mod.parseErrorBackoff) {
    const result = mod.parseErrorBackoff(err);
    if (
      result?.isRateLimit &&
      typeof mod.tripRateLimit === "function"
    ) {
      mod.tripRateLimit(result.backoffSec, result.source);
    }
    if (result?.isRateLimit) {
      persistRateLimitState(providerName, result.backoffSec, result.source);
    }
    return result;
  }
  // Fallback for providers without parseErrorBackoff
  const result = classifyProviderError(err, { defaultBackoffSec: 15 });
  if (result?.isRateLimit) {
    persistRateLimitState(providerName, result.backoffSec, result.source);
  }
  return result;
}

/**
 * Pause a provider for this process and, for pauses of a minute or more,
 * across runs (the persisted `<provider>_rate_limit_state` setting). Paused
 * providers are skipped by fallback selection and preflight-rejected by the
 * provider client, so other jobs wait or fall back instead of each failing.
 * A pause only ever extends; a shorter request leaves a longer pause intact.
 */
export function pauseProvider(providerName, backoffSec, reason = "") {
  const mod = resolveProviderModule(providerName);
  if (typeof mod.tripRateLimit === "function") mod.tripRateLimit(backoffSec, reason);
  persistRateLimitState(providerName, backoffSec, reason);
}

/**
 * Pause a provider as soon as one of its calls reports an account-wide
 * subscription quota (session/usage/rate limit), before any runtime fallback
 * runs. Model-scoped and billing quotas are left to attempt failure handling.
 * @returns {object|null} The quota classification when the provider was paused.
 */
export function pauseProviderForQuota(providerName, err) {
  const mod = resolveProviderModule(providerName);
  const result = typeof mod.parseErrorBackoff === "function"
    ? mod.parseErrorBackoff(err)
    : classifyProviderError(err, { defaultBackoffSec: 15 });
  if (!isProviderQuotaBackoff(result) || result.quota?.scope !== PROVIDER_QUOTA_SCOPES.ACCOUNT) return null;
  pauseProvider(providerName, result.backoffSec, result.source);
  return result;
}

// Unlike a timed account pause, this latch cannot expire or be cleared by a
// successful concurrent call. All workers share it until a new run starts.
export function markProviderDeadForRun(providerName, err) {
  if (!providerName || isPosseRaisedError(err)) return false;
  const classification = String(err?.classification || "");
  const backoff = classifyProviderError(err);
  if (backoff.quota?.scope === PROVIDER_QUOTA_SCOPES.MODEL) return false;
  const status = Number(err?.status || err?.statusCode || err?.response?.status || 0);
  const unusable = UNUSABLE_PROVIDER_FAILURE_CLASSES.includes(classification)
    || (!classification && [401, 403].includes(status));
  const capped = isProviderQuotaBackoff(backoff) || classification === "rate_limit" || status === 429;
  if (!unusable && !capped) return false;
  return providerRuntimeState.markDeadForRun(canonicalProviderName(providerName), unusable ? classification || "authentication" : backoff.source);
}

export function getProviderRunFailure(providerName) {
  return providerRuntimeState.getRunFailure(canonicalProviderName(providerName));
}

// A delayed answer must never clear a later failure or a different provider.
// Account settings, credential checks and timed quota pauses still apply.
export function reinstateProviderForRun(providerName, failureId) {
  return providerRuntimeState.reinstate(canonicalProviderName(providerName), failureId);
}

export function providerRecoveryForRun(providerName) {
  if (!providerName) return null;
  const provider = canonicalProviderName(providerName);
  const failure = getProviderRunFailure(provider);
  return failure && UNUSABLE_PROVIDER_FAILURE_CLASSES.includes(failure.reason)
    ? { provider, failure_id: failure.id } : null;
}

export function resetProviderRunFailures() {
  providerRuntimeState.resetRunFailures();
}

export function assertProviderAvailableForRun(providerName) {
  const dead = getProviderRunFailure(providerName);
  if (dead) throw Object.assign(new Error(`${providerName} is disabled for this run (${dead.reason})`), {
    code: PROVIDER_RUN_DEAD_ERROR_CODE, classification: "provider_unavailable", provider: providerName,
  });
}

/**
 * Check if a provider is currently rate-limited (global state).
 * @param {string} providerName
 * @returns {{ blocked: boolean, retryInSec: number, reason: string, dead?: boolean }}
 */
export function getProviderRateLimitState(providerName) {
  const dead = getProviderRunFailure(providerName);
  if (dead) return { blocked: true, dead: true, retryInSec: 0, reason: dead.reason };
  const mod = resolveProviderModule(providerName);
  const persisted = readPersistedRateLimitState(providerName);
  // An operator cleared the pause, possibly from another process: release
  // the copy this process holds in memory.
  applyOperatorPauseClear(mod, providerName, persisted);
  if (mod.getRateLimitState) {
    const runtime = mod.getRateLimitState();
    if (persisted?.blocked && (!runtime?.blocked || persisted.retryInSec > (runtime.retryInSec || 0))) {
      return persisted;
    }
    return runtime;
  }
  if (persisted?.blocked) return persisted;
  return { blocked: false, retryInSec: 0, reason: "" };
}

// getProviderUsage / getProviderUsageAsync diverge on purpose: the sync twin
// reads the cached summary only (safe on render/boot paths), while the async
// twin prefers a network refresh before falling back to the cache. Collapsing
// them would either add network calls to sync paths or lose the refresh.
export function getProviderUsage(providerName, opts = {}) {
  const mod = resolveProviderModule(providerName);
  if (typeof mod.getUsageSummary === "function") {
    return mod.getUsageSummary(opts);
  }
  return null;
}

export async function getProviderUsageAsync(providerName, opts = {}) {
  const mod = resolveProviderModule(providerName);
  if (typeof mod.refreshUsageSummary === "function") {
    return await mod.refreshUsageSummary(opts);
  }
  if (typeof mod.getUsageSummary === "function") {
    return mod.getUsageSummary(opts);
  }
  return null;
}

export function getProviderCapacityState(providerName, opts = {}) {
  const readiness = isProviderReady(providerName, opts.capability || null);
  if (!readiness.ready) {
    return { blocked: true, reason: readiness.reason || "provider unavailable", source: "readiness", retryInSec: 0 };
  }

  const rateLimit = getProviderRateLimitState(providerName);
  if (rateLimit.blocked) {
    return {
      blocked: true,
      reason: rateLimit.reason || `${providerName} rate-limited`,
      source: "rate_limit",
      retryInSec: rateLimit.retryInSec || 0,
    };
  }

  const usage = getProviderUsage(providerName, opts);
  const exhaustedWindow = usage?.windows?.find((window) => window.limitTokens != null && (window.remainingTokens || 0) <= 0);
  if (exhaustedWindow) {
    const resetAt = exhaustedWindow.resetAt || null;
    return {
      blocked: true,
      reason: `${exhaustedWindow.label} token cap exhausted${resetAt ? ` until ${resetAt}` : ""}`,
      source: "usage_limit",
      retryInSec: resetAt ? Math.max(0, Math.ceil((Date.parse(resetAt) - (opts.nowMs || Date.now())) / 1000)) : 0,
    };
  }

  return { blocked: false, reason: "", source: "available", retryInSec: 0 };
}

// getConfiguredProviderUsage / *Async diverge on purpose: serial cached reads
// vs parallel refreshing fan-out — the fan-out shape is the semantics.
export function getConfiguredProviderUsage(opts = {}) {
  if (opts.primeAuth) {
    primeProviderUsageAuth({
      cwd: opts.cwd || null,
      timeoutMs: opts.primeAuthTimeoutMs,
      force: opts.forcePrimeAuth,
    });
  }
  const configuredProviders = getEffectiveUsageProviderSet();
  const summaries = [];

  for (const providerName of configuredProviders) {
    try {
      const summary = getProviderUsage(providerName, opts);
      if (summary) summaries.push(summary);
    } catch (err) {
      opts.onError?.(providerName, err);
    }
  }

  return summaries;
}

export async function getConfiguredProviderUsageAsync(opts = {}) {
  if (opts.primeAuth) {
    await primeProviderUsageAuthAsync({
      cwd: opts.cwd || null,
      timeoutMs: opts.primeAuthTimeoutMs,
      force: opts.forcePrimeAuth,
      preferInteractive: !!opts.preferInteractiveAuth,
      interactiveBackend: opts.interactiveBackend || null,
    });
  }
  const configuredProviders = getEffectiveUsageProviderSet();
  const results = await Promise.all([...configuredProviders].map(async (providerName) => {
    try {
      return await getProviderUsageAsync(providerName, opts);
    } catch (err) {
      opts.onError?.(providerName, err);
      return null;
    }
  }));

  return results.filter(Boolean);
}

// Shared result shape for cached and asynchronous native auth warmup.
function alreadyPrimedResult() {
  return {
    attempted: false,
    ok: true,
    skipped: "already-primed",
    providers: [],
  };
}

function finalizePrimeAuthResults(providerResults) {
  const attemptedResults = providerResults.filter((entry) => entry.attempted);
  const allOk = attemptedResults.every((entry) => entry.ok);
  providerRuntimeState.markUsageAuthPrimed(attemptedResults.length === 0 || allOk);
  return {
    attempted: attemptedResults.length > 0,
    ok: allOk,
    skipped: attemptedResults.length === 0 ? "no-auth-refresh-required" : null,
    providers: providerResults,
  };
}

export function primeProviderUsageAuth() {
  // Provider dispatch is asynchronous; synchronous usage reads do not prime auth.
  return { attempted: false, ok: false, skipped: "async-native-required", providers: [] };
}

export async function primeProviderUsageAuthAsync({
  cwd = null,
  force = false,
  timeoutMs = 20_000,
} = {}) {
  if (providerRuntimeState.isUsageAuthPrimed() && !force) return alreadyPrimedResult();

  const configuredProviders = getEffectiveUsageProviderSet();
  const providerResults = [];
  const claudeProvider = providerRegistry.get("claude");
  if (configuredProviders.has("claude")) {
    if (typeof claudeProvider?.warmOauthSessionAsync === "function") {
      providerResults.push({
        provider: "claude",
        ...(await claudeProvider.warmOauthSessionAsync({
          cwd,
          timeoutMs,
        }) || { attempted: false, ok: false, skipped: "unknown" }),
      });
    }
  }

  return finalizePrimeAuthResults(providerResults);
}

export function __testResetProviderUsageAuthPrime() {
  assertTestContext("__testResetProviderUsageAuthPrime");
  providerRuntimeState.resetUsageAuthPrime();
}
