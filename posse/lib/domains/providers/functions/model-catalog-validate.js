// lib/provider/model-catalog-validate.js
//
// Stale-model detection and runtime fallback. A user-configured model
// (`{provider}_model_{tier}` / `{provider}_image_model`) that is missing from
// or deprecated in the merged catalog is WARNED about and — depending on
// model_catalog_enforcement — silently substituted with the provider tier
// default at execution time. The user's setting is never rewritten and jobs
// can retry a rejected model when another candidate is available.
//
// Enforcement modes (model_catalog_enforcement):
//   warn_and_fallback (default) — warn; deprecated/missing models resolve to
//                                 the tier default at runtime.
//   warn_only                   — warn but keep sending the configured model.
//   off                         — no validation, no fallback.

import { getPreferredCodexAuthMode } from "./codex/auth.js";
import { modelRetryPriceGuard } from "../../billing/functions/pricing.js";
import { CLI_MODEL_FAMILIES } from "../../../catalog/provider-model-defaults.js";
import { cliModelCatalog, cliModelTarget, hasCustomClaudeEndpoint } from "../classes/CliModelCatalog.js";
import {
  MODEL_SETTING_DEFS,
  usesCliModelCatalog,
  selectCliModel,
  getMergedTextModels,
  getDefaultImageModel,
  getDefaultTierModel,
  getModelCatalogStatus,
} from "./model-catalog.js";
import { getRemoteProviderCatalog } from "./model-catalog-store.js";
import { getAccountSetting } from "../../settings/functions/account-settings.js";
import { MODEL_CATALOG_ENFORCEMENT_VALUES } from "../../../catalog/settings.js";

export { MODEL_CATALOG_ENFORCEMENT_VALUES };

let _lastWarnings = [];
const _warnedOnce = new Set();
let _emitRuntimeWarnings = true;

export function configureModelCatalogRuntimeWarnings({ enabled = true } = {}) {
  _emitRuntimeWarnings = enabled !== false;
}

function getEnforcementMode() {
  try {
    const raw = String(getAccountSetting("model_catalog_enforcement") || "").trim().toLowerCase();
    if (MODEL_CATALOG_ENFORCEMENT_VALUES.includes(raw)) return raw;
  } catch {
    // Settings DB unavailable (tests/early bootstrap) — use the default.
  }
  return "warn_and_fallback";
}

function readConfiguredModel(key) {
  try {
    return String(getAccountSetting(key) || "").trim();
  } catch {
    return "";
  }
}

function warnOnce(key, configured, status, message) {
  if (!_emitRuntimeWarnings) return;
  const dedupeKey = `${key}:${configured}:${status}`;
  if (_warnedOnce.has(dedupeKey)) return;
  _warnedOnce.add(dedupeKey);
  try {
    console.error(`[model-catalog] ${message}`);
  } catch {
    // best-effort
  }
}

// Other providers still require a cached Remote catalog for validation.
// Against builtin-only data, "missing" is meaningless — the builtin lists are
// exactly what goes stale, and flagging user-typed day-0 models against them
// would produce false fallbacks.
function hasRemoteCatalogFor(provider) {
  try {
    return getRemoteProviderCatalog(provider) != null;
  } catch {
    return false;
  }
}

function classifyConfiguredModel(def, configured, mode, authMode) {
  const kind = def.kind === "image" ? "image" : "text";
  let reason, successor, fallback;
  if (kind === "text" && usesCliModelCatalog(def.provider)) {
    if (def.provider === "codex") authMode ??= getPreferredCodexAuthMode();
    const choice = selectCliModel(def.provider, def.tier, configured, { authMode });
    if (!choice.reason) return null;
    ({ reason, successor, model: fallback } = choice);
  } else {
    if (!hasRemoteCatalogFor(def.provider)) return null;
    const status = getModelCatalogStatus(def.provider, configured, { kind });
    if (status.known && !status.deprecated) return null;
    reason = status.deprecated ? "deprecated" : "missing";
    successor = status.successor;
    fallback = kind === "image" ? getDefaultImageModel(def.provider) : getDefaultTierModel(def.provider, def.tier);
  }
  return {
    key: def.key,
    provider: def.provider,
    tier: def.tier || null,
    kind,
    configured,
    status: reason,
    successor: successor || null,
    fallback: mode === "warn_and_fallback" ? fallback || null : null,
  };
}

/**
 * Validate every configured model setting against the merged catalog.
 * Returns the warning list (also cached for getModelCatalogWarnings) without
 * mutating any settings.
 */
export function validateConfiguredModels() {
  const mode = getEnforcementMode();
  if (mode === "off") {
    _lastWarnings = [];
    return _lastWarnings;
  }
  const warnings = [];
  for (const def of MODEL_SETTING_DEFS) {
    const configured = readConfiguredModel(def.key);
    if (!configured) continue;
    const warning = classifyConfiguredModel(def, configured, mode);
    if (warning && warning.status !== "alias") warnings.push(warning);
  }
  _lastWarnings = warnings;
  return warnings;
}

/** Last computed warning list (empty until validateConfiguredModels runs). */
export function getModelCatalogWarnings() {
  return _lastWarnings;
}

/** Human-readable warning line for boot panel / logs. */
export function describeModelCatalogWarning(warning) {
  const scope = warning.kind === "image"
    ? `${warning.provider} image model`
    : `${warning.provider} ${warning.tier} model`;
  const reason = warning.status === "deprecated" ? "is deprecated" : "is not in the model catalog";
  const action = warning.fallback && warning.fallback !== warning.configured
    ? ` → falling back to ${warning.fallback}`
    : "";
  const successor = warning.successor ? ` (suggested: ${warning.successor})` : "";
  return `${scope} "${warning.configured}" ${reason}${action}${successor}`;
}

function resolveEffective({ provider, kind, tier, candidate, warn = true, authMode = null }) {
  const configured = String(candidate || "").trim();
  const unchanged = { model: configured, fellBack: false, reason: null };
  if (!configured) return unchanged;
  if (!usesCliModelCatalog(provider) && !hasRemoteCatalogFor(provider)) return unchanged;
  const mode = getEnforcementMode();
  if (mode === "off") return unchanged;
  const key = kind === "image" ? `${provider}_image_model` : `${provider}_model_${tier}`;
  const warning = classifyConfiguredModel({ provider, tier, key, kind }, configured, mode, authMode);
  if (!warning) return unchanged;
  const { status: reason, fallback } = warning;
  if (reason === "alias") return { ...unchanged, model: fallback || configured };
  if (warn) warnOnce(key, configured, reason, describeModelCatalogWarning(warning));
  if (!fallback || fallback === configured) return { ...unchanged, reason };
  if (kind !== "text" || !usesCliModelCatalog(provider)) {
    const status = getModelCatalogStatus(provider, fallback, { kind });
    if (!status.known || status.deprecated) return { ...unchanged, reason };
  }
  return { model: fallback, fellBack: true, reason };
}

// Only this attempt excludes the rejected target. A missing entitlement,
// typo or stale picker must never change another job's routing.
export function resolveCliModelRetry(provider, tier, attemptedModel) {
  if (!attemptedModel || (provider === "claude" && hasCustomClaudeEndpoint())) return null;
  const authMode = provider === "codex" ? getPreferredCodexAuthMode() : null;
  const { snapshot } = cliModelCatalog.get(provider, authMode, true);
  const target = id => cliModelTarget(provider, snapshot, id.toLowerCase());
  const equivalent = id => provider === "claude" ? id.replace(/-\d{8}(?=\[1m\]$|$)/, "") : id;
  const attempted = target(attemptedModel);
  const base = attempted.replace(/\[1m\]$/, "");
  const family = Object.values(CLI_MODEL_FAMILIES).find(pattern => pattern.test(base));
  const affordable = modelRetryPriceGuard(provider, attempted);
  const models = getMergedTextModels(provider, { authMode });
  const preferred = getDefaultTierModel(provider, tier, { authMode });
  const candidates = new Set([base, preferred, ...models]);
  for (const id of candidates) {
    if (!models.includes(id)) continue;
    const next = target(id);
    if (equivalent(next) === equivalent(attempted) || next.endsWith("[1m]") || !family?.test(next)) continue;
    if (affordable(next)) return id;
  }
  return null;
}

export function resolveCliTierSetting(provider, tier, stored, { warn = true, authMode = null } = {}) {
  if (provider === "codex") authMode ??= getPreferredCodexAuthMode();
  if (stored) return resolveEffectiveTierModel(provider, tier, stored, { warn, authMode }).model;
  return getDefaultTierModel(provider, tier, { authMode });
}

/**
 * Resolve the model actually sent to the provider for a tier, substituting
 * the tier default when the candidate is stale (per enforcement mode).
 */
export function resolveEffectiveTierModel(provider, tier, candidate, { warn = true, authMode = null } = {}) {
  const providerKey = String(provider || "").trim().toLowerCase();
  const tierKey = String(tier || "standard").trim().toLowerCase();
  return resolveEffective({
    provider: providerKey,
    kind: "text",
    tier: tierKey,
    candidate,
    warn, authMode,
  });
}

/** Image-model counterpart of resolveEffectiveTierModel. */
export function resolveEffectiveImageModel(provider, candidate) {
  const providerKey = String(provider || "").trim().toLowerCase();
  return resolveEffective({
    provider: providerKey,
    kind: "image",
    tier: null,
    candidate,
  });
}

export function __resetModelCatalogValidationForTests() {
  _lastWarnings = [];
  _warnedOnce.clear();
  _emitRuntimeWarnings = true;
}
