import { PROVIDER_LABELS } from "./provider.js";
// Shared validation of structured question vocabulary and conditional choices.
import { WORK_ITEM_QUESTION_CHOICE_IDS } from "./tools/interaction.js";
import { MERGE_FAILURE_RECOVERY_REVIEW_TYPE, mergeFailureRecoveryChoices } from "./human-input.js";
import { QUESTION_CHOICE_DANGERS } from "./agent-conversation.js";
import { readonlyMap } from "./readonly-collections.js";

const [NORMAL, CAUTION, DESTRUCTIVE] = QUESTION_CHOICE_DANGERS;

// The danger every surface shows for a choice: destructive choices discard
// work or a work item, cautionary ones turn work back or away. Any choice not
// listed (including retry:<provider>) is normal.
export const QUESTION_CHOICE_DANGER_BY_ID = readonlyMap([
  ...["fail", "revert", "abandon", "waive_tests"].map((id) => [id, DESTRUCTIVE]),
  ...["reject", "skip", "replan", "cancel", "decline", "rebuild"].map((id) => [id, CAUTION]),
]);

export function questionChoiceDanger(choiceId) {
  return QUESTION_CHOICE_DANGER_BY_ID.get(String(choiceId || "")) || NORMAL;
}

// Review kinds may persist an ordered subset of their vocabulary (a gate
// narrowed to the actions that can still apply); their order never changes.
const CHOICE_SET_POLICIES = Object.freeze({
  assessment_evidence_missing: Object.freeze({ orderedSubset: true }),
  stall_exhausted_recovery: Object.freeze({ orderedSubset: true }),
  failure_threshold_exhausted: Object.freeze({ orderedSubset: true }),
  fix_chain_exhausted: Object.freeze({ orderedSubset: true }),

  assessment_review: Object.freeze({ orderedSubset: true }),
  assessment_transport_recovery: Object.freeze({ orderedSubset: true }),
  assessment_retry_limit: Object.freeze({ orderedSubset: true }),
  unexecuted_replan_recovery: Object.freeze({ orderedSubset: true }),
  blocked_recovery: Object.freeze({ orderedSubset: true }),
  pipeline_head_recovery: Object.freeze({ orderedSubset: true }),
  dead_letter_recovery: Object.freeze({ orderedSubset: true }),
  work_item_failure_disposition: Object.freeze({ orderedSubset: true }),
  cross_wi_upstream_disposition: Object.freeze({ orderedSubset: true }),
  [MERGE_FAILURE_RECOVERY_REVIEW_TYPE]: Object.freeze({ optional: Object.freeze(["waive_tests"]) }),
});

export function questionChoiceId(entry) {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return "";
  return String(entry.choice_id ?? entry.value ?? entry.id ?? "").trim();
}

export function validQuestionChoiceEntries(kind, entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 32) return false;
  const ids = entries.map(questionChoiceId);
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return false;
  if (kind === "one_shot_file_scope") {
    return ids.length >= 3 && ids.at(-2) === "plan" && ids.at(-1) === "cancel"
      && ids.slice(0, -2).every((id) => /^candidate:sha256:[0-9a-f]{64}$/.test(id));
  }
  const allowed = WORK_ITEM_QUESTION_CHOICE_IDS[kind] || [];
  const policy = CHOICE_SET_POLICIES[kind];
  if (policy?.orderedSubset || policy?.optional) {
    let previous = -1;
    const ordered = ids.every((id) => {
      const index = allowed.indexOf(id);
      if (index <= previous) return false;
      previous = index;
      return true;
    });
    return ordered && (policy.orderedSubset
      || allowed.every((id) => policy.optional.includes(id) || ids.includes(id)));
  }
  return ids.length === allowed.length && ids.every((id, index) => id === allowed[index]);
}

// Validate saved vocabulary before narrowing eligibility; malformed choices
// must not become valid merely by dropping unknown entries. Keep label data.
export function gateQuestionChoiceEntries(kind, payload) {
  const entries = payload?.choices;
  const restore = payload?.provider_reinstatement;
  if (kind === "blocked_recovery" && restore?.provider && Array.isArray(entries)) {
    return entries.map(entry => entry === "retry"
      ? { choice_id: entry, label: `Reinstate ${PROVIDER_LABELS[restore.provider] || restore.provider} and retry assessment`,
          consequence: "Resume verification of the saved work. Provider checks and quota pauses still apply." }
      : entry);
  }
  if (["dead_letter_recovery", "stall_exhausted_recovery"].includes(kind) && Array.isArray(entries)) {
    // A plain retry keeps the job's routing policy. Only retry:<provider>
    // requests a specific provider. Preserve the saved order and action IDs.
    return entries.map(entry => {
      if (entry === "retry") return { choice_id: entry, label: "Retry using job routing",
        consequence: "Use the job's provider settings and normal fallback rules." };
      if (typeof entry === "string" && entry.startsWith("retry:")) {
        if (restore?.provider && entry === `retry:${restore.provider}`) {
          return { choice_id: entry, label: `Reinstate ${PROVIDER_LABELS[restore.provider] || restore.provider} and retry`,
            consequence: "Enable this provider for this run and retry the job. Provider checks and quota pauses still apply." };
        }
        return { choice_id: entry, consequence: "Request this provider for the replacement job." };
      }
      return entry;
    });
  }
  if (kind !== MERGE_FAILURE_RECOVERY_REVIEW_TYPE) return entries;
  if (Array.isArray(entries) && entries.length && !validQuestionChoiceEntries(kind, entries)) return entries;
  const eligible = mergeFailureRecoveryChoices({
    integrationGate: payload?.merge_failure_recovery?.integration_gate,
    choices: Array.isArray(entries) ? entries.map(questionChoiceId) : null,
  });
  return Array.isArray(entries) && entries.length
    ? entries.filter((entry) => eligible.includes(questionChoiceId(entry))) : eligible;
}
