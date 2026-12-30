import { resolveCliTierSetting } from "../model-catalog-validate.js";
import { PROVIDER_CAPABILITIES } from "../../../../catalog/provider-capabilities.js";
// lib/domains/providers/functions/codex/model-config.js

import { selectCliModel, getProviderTierDefaults } from "../model-catalog.js";
import { getMaxTurnsForProvider } from "../shared/turns.js";
import { getPreferredCodexAuthMode } from "./auth.js";
import { readModelSetting } from "./settings.js";

export const capabilities = PROVIDER_CAPABILITIES["codex"];

export const MODEL_TIERS = {
  cheap: {
    model: getProviderTierDefaults("codex").cheap.model,
    label: "$ CHEAP",
    color: "dim",
  },
  standard: {
    model: getProviderTierDefaults("codex").standard.model,
    label: "STANDARD",
    color: "cyan",
  },
  strong: {
    model: getProviderTierDefaults("codex").strong.model,
    label: "STRONG",
    color: "magenta",
  },
};

export function getModelOverride() {
  return readModelSetting("codex_model") || null;
}

export function getModelTierConfig(tier = "standard", authMode = getPreferredCodexAuthMode()) {
  const key = tier in MODEL_TIERS ? tier : "standard";
  const base = MODEL_TIERS[key];
  return {
    ...base,
    model: resolveCliTierSetting("codex", key, readModelSetting(`codex_model_${key}`), { authMode }),
  };
}

export function normalizeModelForAuthMode(modelName, authMode, tier = "standard") {
  const model = String(modelName || "").trim();
  if (!model) return modelName;
  if (!["login", "oauth", "auto"].includes(authMode)) return model;
  return selectCliModel("codex", tier, model, { authMode }).model || model;
}

// The tier was resolved with the dispatch auth mode. Never apply picker
// membership a second time to an explicit job model or provider override.
export function resolveExecutionModelName(modelName) {
  return modelName;
}

export function __testNormalizeModelForAuthMode(modelName, authMode) {
  return normalizeModelForAuthMode(modelName, authMode);
}

export function getMaxTurns(role, modelTier = "standard", complexity = null, filesToModifyCount = null, deepthink = false) {
  return getMaxTurnsForProvider("codex", { role, modelTier, complexity, filesToModifyCount, deepthink });
}
