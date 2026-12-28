import { createHash } from "node:crypto";
import { LEGACY_REQUIREMENT_CONTRACT_VERSION, STRICT_ENV_REQUIREMENT_CONTRACT_VERSION, REQUIREMENT_CONTRACT_VERSION, REQUIREMENT_SOURCE_FIELDS, REQUIREMENT_STATES } from "../../../catalog/requirements.js";
import { pruneBlockedFileRequirements } from "../../runtime/functions/blocked-file-requirements.js";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Numbered-list markers are formatting, not independent requirements. Keep
// original text in the immutable contract even when its projection is compact.
const markerOnly = text => /^(?:[-*+]\s*)?(?:\d+[.)]|\[[ xX]\]|[-*+])$/.test(text.trim());
function requirementsFor(original, { legacy = false, legacyHiddenIgnores = false, literalMentions = true } = {}) {
  const requirements = [];
  for (const [field, value] of Object.entries(original)) {
    const entries = Array.isArray(value) ? value : String(value).split(/\r?\n|(?<=[.!?;])\s+/);
    for (const entry of entries) {
      let text = String(entry).trim();
      if (!legacy && field !== "must_modify") {
        if (markerOnly(text)) continue;
        text = text.replace(/^(?:[-*+]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s+)?/, "");
      }
      if (!text) continue;
      const omissions = pruneBlockedFileRequirements({ [field]: ["success_criteria", "must_modify"].includes(field) ? [text] : text }, { literalMentions }).omissions;
      let paths = [...new Set(omissions.flatMap(item => item.paths))];
      // Version 1 originally treated ignore configuration as hidden. Validate
      // that historical projection without applying it to new contracts.
      if (legacyHiddenIgnores) {
        const tokens = (text.match(/[\w.@*?+-]+(?:[\\/][\w.@*?+-]+)*/g) || [])
          .map(token => token.replace(/[.]+$/, "").replace(/\\/g, "/").replace(/^\.\//, ""));
        paths = [...new Set(tokens.filter(file => paths.includes(file) || file.toLowerCase().split("/").includes(".gitignore")))];
      }
      requirements.push({ id: digest([field, text]), field, text, state: paths.length ? REQUIREMENT_STATES.CONSTRAINED : REQUIREMENT_STATES.OPEN, blocked_paths: paths });
    }
  }
  return requirements;
}

/** Local immutable evidence of the assigned intent, before policy projection. */
export function captureRequirementContract(payload = {}) {
  const original = Object.fromEntries(REQUIREMENT_SOURCE_FIELDS.filter(field => payload[field] != null)
    .map(field => [field, structuredClone(payload[field])]));
  return { schema_version: REQUIREMENT_CONTRACT_VERSION, digest: digest(original), original, requirements: requirementsFor(original) };
}

export function requirementContracts(payload = {}) {
  return (Array.isArray(payload._requirement_contracts) ? payload._requirement_contracts : []).filter(contract => {
    if (!contract?.original || contract.digest !== digest(contract.original)) return false;
    const expected = captureRequirementContract(contract.original);
    if (JSON.stringify(expected.original) !== JSON.stringify(contract.original)) return false;
    const actual = JSON.stringify(contract.requirements);
    if (contract.schema_version === REQUIREMENT_CONTRACT_VERSION) return actual === JSON.stringify(expected.requirements);
    const legacy = contract.schema_version === LEGACY_REQUIREMENT_CONTRACT_VERSION;
    if (!legacy && contract.schema_version !== STRICT_ENV_REQUIREMENT_CONTRACT_VERSION) return false;
    // Versions 1 and 2 constrained even literal mentions of protected files.
    return actual === JSON.stringify(requirementsFor(contract.original, { legacy, literalMentions: false }))
      || legacy && actual === JSON.stringify(requirementsFor(contract.original, { legacy, legacyHiddenIgnores: true, literalMentions: false }));
  });
}

export function inheritRequirementContracts(payload = {}) {
  const contracts = requirementContracts(payload);
  return contracts.length ? { _requirement_contracts: structuredClone(contracts) } : {};
}

export function compileRequirementContracts(task, parent = {}) {
  const contracts = [...requirementContracts(parent), captureRequirementContract(task)];
  return [...new Map(contracts.map(contract => [contract.digest, contract])).values()];
}

export function renderRequirementContracts(payload = {}) {
  const contracts = requirementContracts(payload);
  if (!contracts.length) return "";
  return ["ORIGINAL REQUIREMENT EVIDENCE (local, immutable; not additional tool authority):",
    "Policy-constrained requirements remain unresolved unless their behavior is established through permitted evidence or explicitly waived. Protected paths must not be read or changed. A safe equivalent may establish behavior; omission from executable instructions is not completion. Inherited requirements may span sibling tasks: evaluate only the assigned scope and report remaining work separately.",
    JSON.stringify(contracts.map(({ digest, requirements }) => ({ digest, requirements }))),
  ].join("\n");
}

const REPEATED_REQUIREMENT_EVIDENCE = "ORIGINAL REQUIREMENT EVIDENCE: identical to the block under that heading earlier in this prompt, shown once. Every requirement listed there still applies here.";

/**
 * Local evidence appended after a composed prompt renders the contracts the
 * composition already carries. The appended copy collapses to a pointer only
 * when the composed prompt holds that exact block; any difference keeps both.
 */
export function withoutRepeatedRequirementContracts(composed, appended, payload = {}) {
  const block = renderRequirementContracts(payload);
  const text = String(appended || "");
  if (!block || !String(composed || "").includes(block) || !text.includes(block)) return appended;
  return text.replace(block, () => REPEATED_REQUIREMENT_EVIDENCE);
}
