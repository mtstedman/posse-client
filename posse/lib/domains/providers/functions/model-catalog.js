import { cliModelCatalog, hasCustomClaudeEndpoint, isCodexApiMode } from "../classes/CliModelCatalog.js";
import { CLI_MODEL_FAMILIES, RETIRED_CLI_MODELS, CODEX_OAUTH_REPLACEMENTS, MODEL_TIER_DEFAULTS, DEFAULT_TIER_MODEL_FALLBACK, TEXT_MODEL_CHOICES_INTERNAL, IMAGE_MODEL_CHOICES_INTERNAL, IMAGE_MODEL_NATIVE_FORMATS, TIER_LABELS } from "../../../catalog/provider-model-defaults.js";
export { CODEX_OAUTH_SUPPORTED_MODELS, CODEX_VALIDATION_KNOWN_MODELS } from "../../../catalog/provider-model-defaults.js";
// lib/provider/model-catalog.js
//
// Provider-specific model defaults and selectable model options. Pure enum
// data (provider identifiers, tier names, labels) lives in `lib/catalog/`
// and is re-exported here for backward compatibility; the tier-to-model
// defaults and helpers below stay co-located with the routing logic that
// uses them.
//
// Text models and image models are intentionally split to prevent cross-use.

import { PROVIDER_OPTIONS, PROVIDER_LABELS } from "../../../catalog/provider.js";
import { PROVIDER_CAPABILITIES } from "../../../catalog/provider-capabilities.js";
import { LOCAL_MODEL_IDS } from "../../../catalog/local-model.js";
import { MODEL_TIERS } from "../../../catalog/model.js";
import { getRemoteProviderCatalog } from "./model-catalog-store.js";

export { PROVIDER_OPTIONS, PROVIDER_LABELS, MODEL_TIERS };



export function getProviderTierDefaults(provider) {
  const key = String(provider || "").trim().toLowerCase();
  return MODEL_TIER_DEFAULTS[key] || {};
}

export function getDefaultTierModel(provider, tier, options = {}) {
  const providerKey = String(provider || "").trim().toLowerCase();
  const tierKey = String(tier || "standard").trim().toLowerCase();
  if (usesCliModelCatalog(providerKey)) return selectCliModel(providerKey, tierKey, null, options).model;
  // Remote catalog tier defaults win over the builtin mapping, but only when
  // the referenced model actually exists in the merged catalog. A remote
  // default of null means "provider default" — same as the builtin null.
  const remote = getRemoteProviderCatalog(providerKey);
  if (remote && tierKey in remote.tierDefaults) {
    const remoteDefault = remote.tierDefaults[tierKey];
    if (remoteDefault != null && getKnownTextModels(providerKey).has(remoteDefault)) {
      return remoteDefault;
    }
  }
  const providerDefaults = getProviderTierDefaults(providerKey);
  const direct = providerDefaults?.[tierKey]?.model;
  if (direct != null && String(direct).trim() !== "") return direct;
  return DEFAULT_TIER_MODEL_FALLBACK?.[providerKey]?.[tierKey] || null;
}




/** Native output formats of an image model, or null when the model is unknown. */
export function imageModelNativeFormats(model) {
  const id = String(model || "").trim().toLowerCase();
  if (!id) return null;
  return IMAGE_MODEL_NATIVE_FORMATS.find((entry) => id.startsWith(entry.prefix))?.formats || null;
}

export function getDefaultImageProvider() {
  return Object.keys(IMAGE_MODEL_CHOICES_INTERNAL)[0] || "openai";
}

export function getDefaultImageModel(provider = null) {
  const key = String(provider || getDefaultImageProvider()).trim().toLowerCase();
  const models = IMAGE_MODEL_CHOICES_INTERNAL[key] || [];
  if (models.length > 0) return models[0];
  // No builtin image models for this provider — fall back to the remote
  // catalog before the hardcoded last resort.
  const remoteModels = getMergedImageModels(key);
  if (remoteModels.length > 0) return remoteModels[0];
  return key === "grok" ? "grok-imagine-image-quality" : "gpt-image-1.5";
}

export function normalizeGrokImageModelName(model = null) {
  const raw = String(model || "").trim().toLowerCase();
  if (!raw) return getDefaultImageModel("grok");
  const suffixFixed = raw.replace(
    /^(grok-imagine-image(?:-(?:quality(?:-(?:latest|\d{8}))?|pro|\d{4}-\d{2}-\d{2}))?)(?:-image)+$/,
    "$1",
  );
  if (getKnownImageModels("grok").has(suffixFixed)) return suffixFixed;
  return getDefaultImageModel("grok");
}

function asOption(value) {
  return Object.freeze({ value, label: value });
}

function buildModelOptionList(models, { includeDefault = false, defaultLabel = "(default: tier model)" } = {}) {
  const list = [];
  if (includeDefault) list.push({ value: "", label: defaultLabel });
  for (const model of models || []) list.push(asOption(model));
  return Object.freeze(list);
}

// Full catalog inventory, including IDs retained for history and validation.
export const TEXT_MODEL_CHOICES_BY_PROVIDER = Object.freeze(
  Object.fromEntries(
    Object.entries(TEXT_MODEL_CHOICES_INTERNAL).map(([provider, models]) => [provider, [...models, ...Object.keys(RETIRED_CLI_MODELS[provider] || {})]])
  )
);

export const IMAGE_MODEL_CHOICES_BY_PROVIDER = Object.freeze(
  Object.fromEntries(
    Object.entries(IMAGE_MODEL_CHOICES_INTERNAL).map(([provider, models]) => [provider, [...models]])
  )
);

export const TEXT_MODEL_OPTIONS_BY_PROVIDER = Object.freeze(
  Object.fromEntries(
    Object.entries(TEXT_MODEL_CHOICES_INTERNAL).map(([provider, models]) => [
      provider,
      buildModelOptionList(models, { includeDefault: true }),
    ])
  )
);

export const IMAGE_MODEL_OPTIONS_BY_PROVIDER = Object.freeze(
  Object.fromEntries(
    Object.entries(IMAGE_MODEL_CHOICES_INTERNAL).map(([provider, models]) => [
      provider,
      buildModelOptionList(models, { includeDefault: false }),
    ])
  )
);

export const IMAGE_PROVIDER_OPTIONS = Object.freeze(
  Object.keys(IMAGE_MODEL_CHOICES_INTERNAL).map((provider) => Object.freeze({ value: provider, label: provider }))
);


function buildTextModelSettingDefs() {
  const defs = [];
  for (const provider of PROVIDER_OPTIONS) {
    // Local models have no strength tiers: one selected model per kind of
    // work serves every tier (Admin: Local models).
    if (PROVIDER_CAPABILITIES[provider]?.localGeneration) continue;
    for (const tier of MODEL_TIERS) {
      defs.push(Object.freeze({
        provider,
        key: `${provider}_model_${tier}`,
        label: `${PROVIDER_LABELS[provider]} ${tier} model`,
        description: `${TIER_LABELS[tier][0].toUpperCase()}${TIER_LABELS[tier].slice(1)} tier model for ${PROVIDER_LABELS[provider]}`,
        tier,
      }));
    }
  }
  return defs;
}

function buildImageModelSettingDefs() {
  const defs = [];
  for (const provider of Object.keys(IMAGE_MODEL_CHOICES_INTERNAL)) {
    defs.push(Object.freeze({
      provider,
      key: `${provider}_image_model`,
      label: `${PROVIDER_LABELS[provider]} image model`,
      description: `Image model for ${PROVIDER_LABELS[provider]} artifacts`,
      kind: "image",
    }));
  }
  return defs;
}

export const MODEL_SETTING_DEFS = Object.freeze([
  ...buildTextModelSettingDefs(),
  ...buildImageModelSettingDefs(),
]);



// ─── Merged catalog (builtin ∪ remote) ──────────────────────────────────────
//
// The builtin lists above are the offline baseline; the remote catalog cache
// (model-catalog-store.js) overlays them when posse-remote has been reached.
// Merge semantics:
//   - Builtin order is preserved; remote-only models append after.
//   - A remote entry matching a builtin id controls its deprecated flag.
//   - getMerged* exclude deprecated models (selection lists); getKnown* include
//     them plus aliases (membership checks for validation).

function remoteModelsForProvider(provider, kind) {
  const remote = getRemoteProviderCatalog(provider);
  if (!remote) return [];
  const models = (kind === "image" ? remote.imageModels : remote.textModels) || [];
  // Local execution requires an installed, client-supported profile. Older
  // remote catalogs must not restore suspended models or aliases.
  if (String(provider).trim().toLowerCase() === "posse-local" && kind === "text") {
    return models.filter(model => LOCAL_MODEL_IDS.includes(model.id)).map(model => ({
      ...model, aliases: (model.aliases || []).filter(alias => LOCAL_MODEL_IDS.includes(alias)),
    }));
  }
  if (String(provider).trim().toLowerCase() === "posse-local") {
    const shipped = IMAGE_MODEL_CHOICES_INTERNAL["posse-local"] || [];
    return models.filter(model => shipped.includes(model.id)).map(model => ({ ...model, aliases: [] }));
  }
  return models;
}

function builtinModelsForProvider(provider, kind) {
  const source = kind === "image" ? IMAGE_MODEL_CHOICES_INTERNAL : TEXT_MODEL_CHOICES_INTERNAL;
  return source[String(provider || "").trim().toLowerCase()] || [];
}

function mergedModelList(provider, kind) {
  const key = String(provider || "").trim().toLowerCase();
  const builtin = builtinModelsForProvider(key, kind);
  const remoteModels = remoteModelsForProvider(key, kind);
  const remoteById = new Map(remoteModels.map((model) => [model.id, model]));
  const retired = kind === "text" ? RETIRED_CLI_MODELS[key] : null;
  const merged = [];
  const seen = new Set();
  for (const id of builtin) {
    const normalized = id.toLowerCase();
    seen.add(normalized);
    const remote = remoteById.get(normalized);
    if (remote?.deprecated) continue;
    merged.push(id);
  }
  for (const model of remoteModels) {
    if (model.deprecated || seen.has(model.id) || (retired && Object.hasOwn(retired, model.id))) continue;
    seen.add(model.id);
    merged.push(model.id);
  }
  return merged;
}

function knownModelSet(provider, kind) {
  const key = String(provider || "").trim().toLowerCase();
  const builtin = kind === "text" ? TEXT_MODEL_CHOICES_BY_PROVIDER[key] || [] : builtinModelsForProvider(key, kind);
  const known = new Set(builtin.map((id) => id.toLowerCase()));
  for (const model of remoteModelsForProvider(key, kind)) {
    known.add(model.id);
    for (const alias of model.aliases) known.add(alias);
  }
  return known;
}

export function usesCliModelCatalog(provider) {
  return provider === "codex" || provider === "claude";
}

function isCodexLogin(provider, authMode) {
  return provider === "codex" && !isCodexApiMode(authMode);
}

/** Prefer the installed CLI's account inventory over generic API catalogs. */
export function getMergedTextModels(provider, { authMode = null } = {}) {
  const key = String(provider || "").trim().toLowerCase();
  if (!usesCliModelCatalog(key)) return mergedModelList(key, "text");
  return selectableCliModels(key, authMode, cliModelCatalog.get(key, authMode));
}

function selectableCliModels(key, authMode, { snapshot }) {
  const models = snapshot ? Array.from(snapshot.targets.keys()) : mergedModelList(key, "text");
  if (snapshot || !isCodexLogin(key, authMode)) return models;
  return models.filter(id => !Object.hasOwn(CODEX_OAUTH_REPLACEMENTS, id));
}

// A picker is not an exhaustive inventory for a custom endpoint. Offline
// builtins also cannot disprove an operator-supplied model identifier.
function acceptsCustomCliModel(provider, requested, authMode) {
  if (!usesCliModelCatalog(provider) || !/^[a-z0-9][a-z0-9._:/@[\]-]{0,511}$/i.test(requested)) return false;
  if (provider === "claude" && hasCustomClaudeEndpoint()) return true;
  if (requested.includes("/") || requested.includes(":")) return true;
  if (isCodexLogin(provider, authMode) && Object.hasOwn(CODEX_OAUTH_REPLACEMENTS, requested.toLowerCase())) return false;
  if (knownModelSet(provider, "text").has(requested.toLowerCase())) return false;
  return !cliModelCatalog.get(provider, authMode).snapshot &&
    (isCodexApiMode(authMode) || !getRemoteProviderCatalog(provider));
}

// A dated Claude release and its unique undated spelling denote one model.
function datedEquivalent(provider, requested, models) {
  if (provider !== "claude" || !requested.startsWith("claude-")) return null;
  const matches = models.filter(id => id !== requested && id.replace(/-\d{8}$/, "") === requested);
  return matches.length === 1 ? matches[0] : null;
}

// Check each candidate against the same list used by admin. A replacement or
// tier default can itself have disappeared since the last Posse release.
export function selectCliModel(provider, tier, candidate, { authMode = null } = {}) {
  const requested = String(candidate || "").trim().toLowerCase();
  const state = cliModelCatalog.get(provider, authMode);
  const { snapshot } = state;
  const models = selectableCliModels(provider, authMode, state);
  const remote = getRemoteProviderCatalog(provider);
  const entry = remote?.textModels.find(row => row.id === requested || row.aliases.includes(requested));
  if (requested && acceptsCustomCliModel(provider, candidate, authMode)) {
    return { model: candidate, reason: null, successor: null };
  }
  if (models.includes(requested) || (!snapshot && entry && models.includes(entry.id))) {
    return { model: requested, reason: null, successor: null };
  }
  const dated = datedEquivalent(provider, requested, models);
  if (dated) return { model: dated, reason: "alias", successor: dated };
  const replacements = isCodexLogin(provider, authMode) ? CODEX_OAUTH_REPLACEMENTS : RETIRED_CLI_MODELS[provider];
  const replacement = Object.hasOwn(replacements, requested) ? replacements[requested] : null;
  const successor = entry?.successor || replacement;
  const reason = replacement || entry?.deprecated ? "deprecated" : "missing";
  const defaults = [successor, replacement, remote?.tierDefaults[tier], MODEL_TIER_DEFAULTS[provider]?.[tier]?.model];
  const preferred = defaults.find(id => models.includes(id));
  if (preferred) return { model: preferred, reason, successor };
  const tierById = new Map(remote?.textModels.map(row => [row.id, row.tier]));
  const matches = (id, level) => {
    const target = snapshot?.targets.get(id) || id;
    return tierById.get(target) ? tierById.get(target) === level : CLI_MODEL_FAMILIES[level]?.test(target);
  };
  const model = models.find(id => matches(id, tier)) || models.find(id => matches(id, "standard"))
    || models.find(id => matches(id, "cheap")) || models[0] || null;
  return { model, reason, successor };
}

/** Selectable (non-deprecated) image model ids. */
export function getMergedImageModels(provider) {
  return mergedModelList(provider, "image");
}

/** All known text model ids (lowercase) including deprecated entries and aliases. */
export function getKnownTextModels(provider) {
  const known = knownModelSet(provider, "text");
  if (usesCliModelCatalog(provider)) for (const id of getMergedTextModels(provider)) known.add(id);
  return known;
}

/** All known image model ids (lowercase) including deprecated entries and aliases. */
export function getKnownImageModels(provider) {
  return knownModelSet(provider, "image");
}

/**
 * Catalog status for a configured model value.
 * @returns {{ known: boolean, deprecated: boolean, successor: string|null }}
 */
export function getModelCatalogStatus(provider, modelId, { kind = "text" } = {}) {
  const normalized = String(modelId || "").trim().toLowerCase();
  if (!normalized) return { known: true, deprecated: false, successor: null };
  if (kind === "text" && usesCliModelCatalog(provider)) {
    const { snapshot } = cliModelCatalog.get(provider);
    if (snapshot?.targets.has(normalized)) return { known: true, deprecated: false, successor: null };
  }
  const known = knownModelSet(provider, kind);
  if (!known.has(normalized)) return { known: false, deprecated: false, successor: null };
  const retired = kind === "text" && RETIRED_CLI_MODELS[String(provider).trim().toLowerCase()];
  const successor = retired && Object.hasOwn(retired, normalized) ? retired[normalized] : null;
  const remote = remoteModelsForProvider(provider, kind).find(
    (model) => model.id === normalized || model.aliases.includes(normalized),
  );
  return {
    known: true,
    deprecated: Boolean(successor) || remote?.deprecated === true,
    successor: remote?.successor || successor,
  };
}

function annotatedCurrentValueOption(provider, kind, currentValue) {
  const normalized = String(currentValue || "").trim();
  if (!normalized) return null;
  const status = getModelCatalogStatus(provider, normalized, { kind });
  // Only deprecated (catalog-known) values stay selectable with a note.
  // Unknown strings keep the pre-catalog behavior: dropdowns treat them as
  // unset, and runtime validation warns separately.
  if (!status.known || !status.deprecated) return null;
  return Object.freeze({ value: normalized, label: `${normalized} (deprecated)` });
}

/**
 * Option list for text model dropdowns, built from the merged catalog. The
 * CLI pickers expose only usable models, even for stale stored settings.
 */
export function getTextModelOptions(provider, { authMode = null, includeDefault = true, defaultLabel = "(default: tier model)", currentValue = null } = {}) {
  const options = [...buildModelOptionList(getMergedTextModels(provider, { authMode }), { includeDefault, defaultLabel })];
  if (usesCliModelCatalog(provider)) return Object.freeze(options);
  const annotated = annotatedCurrentValueOption(provider, "text", currentValue);
  if (annotated && !options.some((option) => option.value === annotated.value)) options.push(annotated);
  return Object.freeze(options);
}

/** Option list for image model dropdowns, built from the merged catalog. */
export function getImageModelOptions(provider, {
  currentValue = null,
  includeDefault = false,
  defaultLabel = "(default: provider image model)",
} = {}) {
  const options = [...buildModelOptionList(getMergedImageModels(provider), {
    includeDefault,
    defaultLabel,
  })];
  const annotated = annotatedCurrentValueOption(provider, "image", currentValue);
  if (annotated && !options.some((option) => option.value === annotated.value)) options.push(annotated);
  return Object.freeze(options);
}
