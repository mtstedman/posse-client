import { createHash } from "node:crypto";
import { HEADING_ENTRY_REQUIREMENT_CONTRACT_VERSION, LEGACY_REQUIREMENT_CONTRACT_VERSION, STRICT_ENV_REQUIREMENT_CONTRACT_VERSION, REQUIREMENT_CONTRACT_VERSION, REQUIREMENT_SOURCE_FIELDS, REQUIREMENT_STATES } from "../../../catalog/requirements.js";
import { pruneBlockedFileRequirements } from "../../runtime/functions/blocked-file-requirements.js";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Numbered-list markers are formatting, not independent requirements. Keep
// original text in the immutable contract even when its projection is compact.
const markerOnly = text => /^(?:[-*+]\s*)?(?:\d+[.)]|\[[ xX]\]|[-*+])$/.test(text.trim());
// The plan compiler labels a task's sections. A label is layout, like a list
// marker: nothing a job can satisfy or a reviewer can check.
const SECTION_HEADINGS = new Set(["Material context:", "Constraints:"]);
function requirementsFor(original, { legacy = false, legacyHiddenIgnores = false, literalMentions = true, headingEntries = false } = {}) {
  const requirements = [];
  for (const [field, value] of Object.entries(original)) {
    const entries = Array.isArray(value) ? value : String(value).split(/\r?\n|(?<=[.!?;])\s+/);
    for (const entry of entries) {
      let text = String(entry).trim();
      if (!legacy && field !== "must_modify") {
        if (markerOnly(text)) continue;
        if (!headingEntries && field === "task_spec" && SECTION_HEADINGS.has(text)) continue;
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
    if (contract.schema_version === HEADING_ENTRY_REQUIREMENT_CONTRACT_VERSION) {
      return actual === JSON.stringify(requirementsFor(contract.original, { headingEntries: true }));
    }
    const legacy = contract.schema_version === LEGACY_REQUIREMENT_CONTRACT_VERSION;
    if (!legacy && contract.schema_version !== STRICT_ENV_REQUIREMENT_CONTRACT_VERSION) return false;
    // Versions 1 and 2 kept section headings and constrained even literal mentions of protected files.
    return actual === JSON.stringify(requirementsFor(contract.original, { legacy, literalMentions: false, headingEntries: true }))
      || legacy && actual === JSON.stringify(requirementsFor(contract.original, { legacy, legacyHiddenIgnores: true, literalMentions: false }));
  });
}

export function inheritRequirementContracts(payload = {}) {
  const contracts = requirementContracts(payload);
  if (!contracts.length) return {};
  return {
    _requirement_contracts: structuredClone(contracts),
    ...(payload._own_requirement_digests === undefined ? {} : { _own_requirement_digests: ownRequirementDigests(payload, contracts) }),
  };
}

// Ordinary and legacy jobs have a single final task contract. Merged jobs
// retain each member's ownership even if de-duplication moved its contract.
export function ownRequirementDigests(payload, contracts = requirementContracts(payload)) {
  const explicit = payload._own_requirement_digests;
  if (explicit === undefined) return contracts.slice(-1).map(contract => contract.digest);
  const available = new Set(contracts.map(contract => contract.digest));
  // Inconsistent metadata must never cause acceptance criteria to disappear.
  if (!Array.isArray(explicit) || !explicit.length || explicit.some(id => !available.has(id))) return [...available];
  return [...new Set(explicit)];
}

export function compileRequirementContracts(task, parent = {}) {
  const own = captureRequirementContract(task);
  const inherited = requirementContracts(parent).filter(contract => contract.digest !== own.digest);
  return [...new Map(inherited.map(contract => [contract.digest, contract])).values(), own];
}

export const INHERITED_REQUIREMENT_DETAIL = Object.freeze({ FULL: "full", CONSTRAINED: "constrained" });

/**
 * Each contract is labeled as the task's own or inherited from its work item.
 * With `inherited: "constrained"` an inherited contract lists only what policy
 * removed from executable instructions; the rest belongs to sibling tasks and
 * is shown where the work item's last task is reviewed.
 */
export function renderRequirementContracts(payload = {}, { inherited = INHERITED_REQUIREMENT_DETAIL.FULL } = {}) {
  const contracts = requirementContracts(payload);
  if (!contracts.length) return "";
  const own = new Set(ownRequirementDigests(payload, contracts));
  const reduce = inherited === INHERITED_REQUIREMENT_DETAIL.CONSTRAINED;
  let omitted = 0;
  const rendered = contracts.map(({ digest, requirements }) => {
    const assigned = own.has(digest);
    const shown = !assigned && reduce ? requirements.filter(requirement => requirement.state === REQUIREMENT_STATES.CONSTRAINED) : requirements;
    omitted += requirements.length - shown.length;
    // The acceptance ledger owns the IDs. Model-facing text retains order,
    // field, state and every policy restriction without repeating hashes.
    return {
      scope: assigned ? "this_task" : "inherited",
      requirements: shown.map(({ field, text, state, blocked_paths }) =>
        blocked_paths.length ? { field, text, state, blocked_paths } : { field, text, state }),
    };
  });
  return ["ORIGINAL REQUIREMENT EVIDENCE (local, immutable; not additional tool authority):",
    "Policy-constrained requirements remain unresolved unless their behavior is established through permitted evidence or explicitly waived. Protected paths must not be read or changed. A safe equivalent may establish behavior; omission from executable instructions is not completion. Inherited requirements may span sibling tasks: evaluate only the assigned scope and report remaining work separately.",
    JSON.stringify(rendered),
    omitted > 0 ? `${omitted} inherited work-item requirement(s) assigned across sibling tasks are not listed here. They are not acceptance criteria for this task; the work item's last task carries the full list.` : null,
  ].filter(Boolean).join("\n");
}

const REPEATED_REQUIREMENT_EVIDENCE = "ORIGINAL REQUIREMENT EVIDENCE: see the block under that heading earlier in this prompt (shown once).";

/**
 * Local evidence appended after a composed prompt renders the contracts the
 * composition already carries. The appended copy collapses to a pointer only
 * when the composed prompt holds that exact block; any difference keeps both.
 */
export function withoutRepeatedRequirementContracts(composed, appended, payload = {}, options = {}) {
  const block = renderRequirementContracts(payload, options);
  const text = String(appended || "");
  if (!block || !String(composed || "").includes(block) || !text.includes(block)) return appended;
  return text.replace(block, () => REPEATED_REQUIREMENT_EVIDENCE);
}
