// lib/domains/research/functions/oneshot-policy.js
//
// Shared deterministic eligibility policy for one-shot dev routing. Every
// surface that can originate a one-shot (explicit --oneshot/#oneshot intake,
// heuristic and low-blast classification, fuzzy tracked-file resolution,
// preflight scope resolution, and createOneshotDevJob as the final defense)
// consults this module so the rules cannot drift between origins.
//
// A one-shot is only eligible when:
//   - the work item mode is build (report/image WIs keep their planner path),
//   - the requested output resolves to repository output (explicit artifact or
//     question-only outputs keep their normal path),
//   - ordinary requests carry no risk signals; a separate dense-contract gate
//     may admit a bounded one-file high-risk request at elevated effort,
//   - exactly one safe, tracked, non-configuration target file is in scope.

import path from "path";

import { isHighRiskPath } from "../../handoff/functions/helpers/file-request.js";
import { ONESHOT_ROUTE_WHOLE_TASK } from "../../../catalog/research-routing.js";

// ── request risk signals ────────────────────────────────────────────────────
// COMPLEX/AMBIGUOUS/BROAD send the request back to research; RENAME/FORMAT are
// trivial-but-unsafe sweeps that return to planning instead.
export const ONESHOT_COMPLEX_SIGNAL_RE = /\b(?:race|concurren\w*|security|auth|authorization|authentication|lock|locking|deadlock|transaction|migration|corruption|data\s+loss|permission|credential|secret|encryption|oauth|session)\b/i;
export const ONESHOT_AMBIGUOUS_SIGNAL_RE = /\b(?:investigate|figure\s+out\s+why|diagnose|debug\s+why|root\s+cause|trace\s+why|why\s+(?:is|does|did)|flaky|intermittent)\b/i;
export const ONESHOT_BROAD_SCOPE_SIGNAL_RE = /(?:\b(?:all|every|each)\s+(?:applications?|callers?|components?|endpoints?|files?|modules?|occurrences?|packages?|pages?|projects?|references?|repositories?|repos?|routes?|screens?|services?|usages?|views?|workspaces?)\b|\b(?:across|throughout)\s+(?:the\s+)?(?:application|app|codebase|project|repository|repo|system|workspace)\b|\b(?:entire|whole)\s+(?:application|app|codebase|project|repository|repo|system|workspace)\b)/i;
export const ONESHOT_LOW_BLAST_SCOPE_RE = /\b(?:single[-\s]?file|one[-\s]?file|scop(?:e|ed)\s+to|(?:keep|limit(?:ed)?)[^.\n]{0,100}\bfile|(?:modify|edit|change|touch)\s+only|do\s+not\s+change|don't\s+change|without\s+changing|no\s+(?:runtime\s+)?behaviou?r|smallest\s+change)\b/i;
export const ONESHOT_RENAME_SIGNAL_RE = /\b(?:rename|renaming)\b/i;
export const ONESHOT_FORMAT_SWEEP_SIGNAL_RE = /\bformatting\b/i;
export const ONESHOT_EXTERNAL_VERIFICATION_SIGNAL_RE = /(?:\b(?:run|execute|verify|check|pass)\b[\s\S]{0,80}\b(?:browser|playwright|cypress|selenium|puppeteer|visual\s+regression|end[-\s]?to[-\s]?end|e2e|lint(?:er|ing)?|eslint)\b|\b(?:browser|playwright|cypress|selenium|puppeteer|visual\s+regression|end[-\s]?to[-\s]?end|e2e|lint(?:er|ing)?|eslint)\b[\s\S]{0,80}\b(?:test|suite|check|verify|pass|run)\b)/i;
export const ONESHOT_MULTI_OUTPUT_SIGNAL_RE = /(?:\b(?:build|create|implement|scaffold)\b[^.\n]{0,120}\b(?:project|library|package|application|service|cli)\b|\b(?:including|plus|along\s+with)\b[^.\n]{0,160}\b(?:tests?|test\s+suite|cli|package|documentation)\b|\b(?:implementation|source|package|cli)\b[^.\n]{0,100}\band\s+(?:unit\s+|integration\s+)?tests?\b)/i;
const SCOPED_CONTRACT_ACTION_RE = /\b(?:change|complete|correct|fix|implement|repair|replace|restore|update)\b/i;
const SCOPED_CONTRACT_RESEARCH_RE = /\b(?:analy[sz]e|audit|debug\s+(?:why|issue|problem|failure|error|crash|bug)|diagnose|discover|explain|find|inspect|investigate|review|root\s+cause|trace|understand)\b/i;
const SCOPED_CONTRACT_SIGNAL_RE = /\b(?:allows?|converts?|discards?|emits?|exactly|must|preserves?|rejects?|renders?|requires?|resolves?|returns?|throws?|when|while|without)\b/gi;
const SCOPED_CONTRACT_DIRECT_SIGNALS = new Set([
  "broad_scope_signal",
  "complex_signal",
  "formatting_requested",
]);

const REPO_OUTPUT_MODES = new Set(["", "auto", "repo"]);
const NON_CODE_INTENTS = new Set(["image", "report", "question", "analysis"]);

// ── one-shot-specific risky target paths ────────────────────────────────────
// isHighRiskPath() covers lockfiles, package manifests, docker/CI basics.
// One-shots additionally refuse language manifests, build configuration,
// CI configuration, dependency files, and tool config (`*.config.*`), because
// a machine-derived single-file edit to any of these has outsized blast radius.
const ONESHOT_CONFIG_RISK_BASENAMES = new Set([
  "build.gradle",
  "build.gradle.kts",
  "build.sbt",
  "build.xml",
  "cargo.toml",
  "cmakelists.txt",
  "codemagic.yaml",
  "composer.json",
  "constraints.txt",
  "go.mod",
  "go.sum",
  "gnumakefile",
  "justfile",
  "makefile",
  "meson.build",
  "mix.exs",
  "netlify.toml",
  "package.swift",
  "pom.xml",
  "project.clj",
  "pyproject.toml",
  "rakefile",
  "requirements.txt",
  "rust-toolchain.toml",
  "sconstruct",
  "setup.cfg",
  "setup.py",
  "settings.gradle",
  "settings.gradle.kts",
  ".babelrc",
  ".drone.yml",
  ".tool-versions",
  ".travis.yml",
]);

const ONESHOT_CONFIG_RISK_DIR_PREFIXES = ["ci/", ".buildkite/", ".husky/"];

const ONESHOT_CONFIG_RISK_BASENAME_RES = [
  /^requirements[-.][a-z0-9_.-]*\.txt$/i, // requirements-dev.txt, requirements.prod.txt
  /^[^/]+\.config\.[a-z0-9]+$/i,          // vite.config.ts, jest.config.cjs, next.config.mjs
  /^\.env(?:\.[a-z0-9_.-]+)?$/i,          // .env, .env.production
  /^\.(?:eslintrc|prettierrc|stylelintrc|babelrc)(?:\.[a-z0-9]+)?$/i,
  /^[^/]+\.(?:csproj|sln|vcxproj|gemspec|tf|tfvars|nuspec)$/i,
];

// Directory segments that are too generic to count as evidence that a request
// is really about a specific candidate file.
const GENERIC_PATH_EVIDENCE_TOKENS = new Set([
  "app",
  "apps",
  "asset",
  "assets",
  "class",
  "classes",
  "common",
  "component",
  "components",
  "core",
  "doc",
  "docs",
  "file",
  "files",
  "function",
  "functions",
  "helper",
  "helpers",
  "index",
  "internal",
  "lib",
  "libs",
  "main",
  "module",
  "modules",
  "package",
  "packages",
  "pkg",
  "public",
  "script",
  "scripts",
  "shared",
  "source",
  "sources",
  "spec",
  "specs",
  "src",
  "test",
  "tests",
  "tool",
  "tools",
  "util",
  "utils",
]);

const PATH_MATCH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "without",
  "from",
  "into",
  "onto",
  "this",
  "that",
  "these",
  "those",
  "fix",
  "fixed",
  "update",
  "updated",
  "change",
  "changed",
  "make",
  "set",
  "remove",
  "delete",
  "add",
  "bump",
  "correct",
  "adjust",
  "polish",
  "copy",
  "edit",
  "copyedit",
  "typo",
  "spelling",
  "comment",
  "comments",
  "doc",
  "docs",
  "documentation",
  "whitespace",
  "only",
  "single",
  "file",
  "one",
  "keep",
]);

export function normalizeCandidatePath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

// An absent seed becomes a mandatory output. Only bind a direct create
// instruction and its list of paths. Ambiguous locations stay with ordinary
// scope discovery instead of turning a basename into a root-level write.
export function explicitOneshotCreatePaths(requestText) {
  const text = String(requestText || "").replace(/\\/g, "/");
  const paths = new Set();
  const instruction = /(?:(?:^|[.!?;:\n]|#oneshot)\s*(?:(?:can|could|would|will)\s+you\s+)?|\b(?:and|then|also|please|must)\s+)create\b(?:\s+(?:a|the))?(?:\s+new)?(?:\s+files?\b(?:\s+named)?)?:?\s+/gi;
  const target = /(?:([`"'])([^\n`"']+)\1|([\w./-]+))(?=$|\.(?=\s|$)|[\s,;:!?])/y;
  const separator = /(?:\s*,\s*(?:and\s+)?|\s+and\s+)/iy;
  for (const match of text.matchAll(instruction)) {
    const list = [];
    let end = match.index + match[0].length;
    target.lastIndex = end;
    for (let item = target.exec(text); item; item = target.exec(text)) {
      const file = normalizeCandidatePath(item[2] || item[3].replace(/\.$/, ""));
      if (!file.includes(".")) break;
      list.push(file);
      end = target.lastIndex;
      separator.lastIndex = end;
      if (!separator.test(text)) break;
      target.lastIndex = separator.lastIndex;
    }
    // An unquoted target consumes its trailing period. A location qualifier
    // in the next sentence cannot change this instruction's destination.
    if (text[end - 1] !== "." && /^\s+(?:in|inside|under|within)\b/i.test(text.slice(end))) continue;
    for (const file of list) paths.add(file);
  }
  return paths;
}

function singularizeToken(token) {
  const value = String(token || "").toLowerCase();
  if (value.length > 4 && value.endsWith("ies")) return `${value.slice(0, -3)}y`;
  if (value.length > 4 && value.endsWith("s")) return value.slice(0, -1);
  return value;
}

export function tokenizeForPathMatch(value, { keepStopwords = false } = {}) {
  const expanded = String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  const tokens = expanded
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3)
    .filter((token) => keepStopwords || !PATH_MATCH_STOPWORDS.has(token));
  const out = new Set();
  for (const token of tokens) {
    out.add(token);
    out.add(singularizeToken(token));
  }
  return out;
}

export function basenameStem(filePath) {
  const base = path.posix.basename(normalizeCandidatePath(filePath));
  if (!base) return "";
  if (base.startsWith(".") && base.indexOf(".", 1) === -1) return base.slice(1);
  return base.replace(/\.[^.]+$/, "");
}

export function pathTokenSets(filePath) {
  const normalized = normalizeCandidatePath(filePath);
  const stem = basenameStem(normalized);
  const basenameTokens = tokenizeForPathMatch(stem || path.posix.basename(normalized), { keepStopwords: true });
  const fullPathTokens = tokenizeForPathMatch(normalized, { keepStopwords: true });
  return { basenameTokens, fullPathTokens };
}

function intersection(left, right) {
  const out = [];
  for (const value of left) {
    if (right.has(value)) out.push(value);
  }
  return out;
}

function normalizedHintSource(value) {
  return String(value || "").trim().toLowerCase();
}

function oneshotSignalMatches(text) {
  const value = String(text || "");
  const signals = [];
  if (ONESHOT_COMPLEX_SIGNAL_RE.test(value)) signals.push("complex_signal");
  if (ONESHOT_AMBIGUOUS_SIGNAL_RE.test(value)) signals.push("ambiguity_signal");
  if (ONESHOT_BROAD_SCOPE_SIGNAL_RE.test(value) && !ONESHOT_LOW_BLAST_SCOPE_RE.test(value)) {
    signals.push("broad_scope_signal");
  }
  if (ONESHOT_RENAME_SIGNAL_RE.test(value)) signals.push("rename_requested");
  if (ONESHOT_FORMAT_SWEEP_SIGNAL_RE.test(value)) signals.push("formatting_requested");
  if (ONESHOT_EXTERNAL_VERIFICATION_SIGNAL_RE.test(value)) signals.push("external_verification_signal");
  if (ONESHOT_MULTI_OUTPUT_SIGNAL_RE.test(value)) signals.push("multi_output_signal");
  return signals;
}

/**
 * Deterministic request-level eligibility for one-shot routing.
 *
 * Returns { ok } when eligible, otherwise { ok: false, reason, reclassify }
 * where reclassify is "research" for complexity/ambiguity/broad-scope signals
 * (the request deserves the ordinary research path) and "plan" for trivial-
 * but-unsafe requests (wrong mode, non-repo output, rename/formatting sweeps)
 * which should return to planning instead of skipping research entirely.
 */
export function evaluateOneshotRequestEligibility({ text = "", mode = null, intakeHints = null } = {}) {
  const lowerMode = String(mode || "").trim().toLowerCase();
  if (lowerMode && lowerMode !== "build") {
    return { ok: false, reason: `mode_${lowerMode}`, reclassify: "plan" };
  }

  const hints = intakeHints && typeof intakeHints === "object" ? intakeHints : {};
  const outputMode = String(hints.output_mode || "").trim().toLowerCase();
  const outputModeExplicit = normalizedHintSource(hints.output_mode_source) === "explicit"
    || normalizedHintSource(hints.desired_outputs_source) === "explicit";
  if (outputModeExplicit && outputMode && !REPO_OUTPUT_MODES.has(outputMode)) {
    return { ok: false, reason: `output_${outputMode}`, reclassify: "plan" };
  }
  const desiredOutputs = Array.isArray(hints.desired_outputs)
    ? hints.desired_outputs.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean)
    : [];
  if (outputModeExplicit && desiredOutputs.length > 0 && !desiredOutputs.includes("repo")) {
    return { ok: false, reason: "output_not_repo", reclassify: "plan" };
  }
  const intent = String(hints.intent_type || "").trim().toLowerCase();
  if (normalizedHintSource(hints.intent_type_source) === "explicit" && NON_CODE_INTENTS.has(intent)) {
    return { ok: false, reason: `intent_${intent}`, reclassify: "plan" };
  }

  const signals = oneshotSignalMatches(text);
  if (signals.length > 0) {
    const reclassify = signals.some((signal) => signal.endsWith("_signal")) ? "research" : "plan";
    return { ok: false, reason: signals[0], reclassify, signals };
  }

  return { ok: true, reason: "eligible", reclassify: null };
}

/**
 * An explicit one-shot is the user's decision that one developer owns the
 * whole task, so the text risk signals that demote an inferred one-shot do
 * not apply; they are reported as overridden. Structural incompatibility
 * (a non-build mode, a non-repository output, a non-code intent) still wins.
 */
export function evaluateExplicitOneshotEligibility({ text = "", mode = null, intakeHints = null } = {}) {
  const ordinary = evaluateOneshotRequestEligibility({ text, mode, intakeHints });
  if (ordinary.ok) return { ok: true, reason: ONESHOT_ROUTE_WHOLE_TASK, overridden_signals: [] };
  if (Array.isArray(ordinary.signals) && ordinary.signals.length > 0) {
    return { ok: true, reason: ONESHOT_ROUTE_WHOLE_TASK, overridden_signals: ordinary.signals };
  }
  return ordinary;
}

/**
 * Allows a narrow direct-development path for dense single-file contracts:
 * ordinarily eligible requests do not need a preflight to rediscover their
 * explicit scope, and semantic false positives such as formatting *behavior*
 * or an overloaded "component" scope term may use the same path. A bounded
 * high-risk contract may also skip the planner, but is marked for high
 * developer/assessor effort. Ambiguous, sparse, and multi-file work never
 * qualifies.
 */
export function evaluateScopedContractDirectEligibility({
  text = "",
  mode = null,
  intakeHints = null,
  candidateFiles = [],
} = {}) {
  const value = String(text || "").trim();
  const candidates = [...new Set(
    (Array.isArray(candidateFiles) ? candidateFiles : [])
      .map(normalizeCandidatePath)
      .filter(Boolean),
  )];
  if (String(mode || "").trim().toLowerCase() !== "build") {
    return { ok: false, reason: "mode_not_build" };
  }
  if (candidates.length !== 1) return { ok: false, reason: `candidate_count_${candidates.length}` };
  if (value.length < 240 || value.length > 1800) return { ok: false, reason: "contract_length" };
  if (!SCOPED_CONTRACT_ACTION_RE.test(value)) return { ok: false, reason: "missing_implementation_action" };
  if (SCOPED_CONTRACT_RESEARCH_RE.test(value) || ONESHOT_AMBIGUOUS_SIGNAL_RE.test(value)) {
    return { ok: false, reason: "research_or_ambiguity_signal" };
  }
  const ordinary = evaluateOneshotRequestEligibility({ text: value, mode, intakeHints });
  const overriddenSignals = ordinary.ok ? [] : ordinary.signals;
  if (!ordinary.ok) {
    if (!Array.isArray(overriddenSignals) || overriddenSignals.length === 0) {
      return { ok: false, reason: ordinary.reason };
    }
    if (!overriddenSignals.every((signal) => SCOPED_CONTRACT_DIRECT_SIGNALS.has(signal))) {
      return { ok: false, reason: "nonsemantic_risk_signal", signals: overriddenSignals };
    }
  }
  const contractSignals = value.match(SCOPED_CONTRACT_SIGNAL_RE) || [];
  if (contractSignals.length < 4) {
    return { ok: false, reason: "sparse_behavioral_contract", contract_signal_count: contractSignals.length };
  }
  return {
    ok: true,
    reason: "scoped_behavioral_contract",
    candidate_files: candidates,
    contract_signal_count: contractSignals.length,
    high_risk: overriddenSignals.includes("complex_signal"),
    overridden_signals: overriddenSignals,
  };
}

/**
 * Target-path risk for one-shot edits. Returns null when the path is safe,
 * "high_risk_path" for the shared file-request policy, and
 * "oneshot_config_risk_path" for the stricter one-shot-only configuration
 * surface (language manifests, build files, CI config, `*.config.*`, env
 * files, infra definitions).
 */
export function oneshotTargetRisk(filePath) {
  const normalized = normalizeCandidatePath(filePath).toLowerCase();
  if (!normalized) return "high_risk_path";
  if (isHighRiskPath(normalized)) return "high_risk_path";
  const basename = path.posix.basename(normalized);
  if (ONESHOT_CONFIG_RISK_BASENAMES.has(basename)) return "oneshot_config_risk_path";
  if (ONESHOT_CONFIG_RISK_BASENAME_RES.some((re) => re.test(basename))) return "oneshot_config_risk_path";
  if (ONESHOT_CONFIG_RISK_DIR_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return "oneshot_config_risk_path";
  }
  return null;
}

export function isOneshotRiskyTargetPath(filePath) {
  return oneshotTargetRisk(filePath) != null;
}

/**
 * Corroboration between a request text and a candidate file. Passes only on
 * an exact (normalized) path mention or on meaningful basename/stem token
 * evidence; directory-only matches such as src, lib, docs, or test never
 * count.
 */
export function oneshotPathCorroboration(requestText, candidatePath) {
  const normalizedPath = normalizeCandidatePath(candidatePath).toLowerCase();
  const normalizedText = String(requestText || "").replace(/\\/g, "/").toLowerCase();
  if (normalizedPath && normalizedText.includes(normalizedPath)) {
    return { ok: true, matched_via: "exact_path", matched_tokens: [normalizedPath] };
  }
  const basename = path.posix.basename(normalizedPath);
  if (basename && normalizedText.includes(basename)) {
    return { ok: true, matched_via: "basename_mention", matched_tokens: [basename] };
  }

  const requestTokens = tokenizeForPathMatch(requestText);
  const { basenameTokens } = pathTokenSets(candidatePath);
  const matched = intersection(requestTokens, basenameTokens)
    .filter((token) => !GENERIC_PATH_EVIDENCE_TOKENS.has(token));
  return {
    ok: matched.length > 0,
    matched_via: matched.length > 0 ? "basename_tokens" : null,
    matched_tokens: matched,
    request_token_count: requestTokens.size,
  };
}
