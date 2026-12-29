export const LEGACY_REQUIREMENT_CONTRACT_VERSION = 1;
export const STRICT_ENV_REQUIREMENT_CONTRACT_VERSION = 2;
// Version 3 also listed the compiler's own section headings as requirements.
export const HEADING_ENTRY_REQUIREMENT_CONTRACT_VERSION = 3;
export const REQUIREMENT_CONTRACT_VERSION = 4;
export const REQUIREMENT_SOURCE_FIELDS = Object.freeze(["task_spec", "instructions", "success_criteria", "must_modify"]);
export const REQUIREMENT_STATES = Object.freeze({ OPEN: "unresolved", CONSTRAINED: "policy_constrained", SATISFIED: "satisfied", WAIVED: "waived" });
