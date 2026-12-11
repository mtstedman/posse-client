// Provider prompt caches reuse only the unchanged leading part of a request,
// and every role decision is a fresh request carrying the role's whole state.
// So a role's state is laid out from what changes least to what changes most:
// what is fixed for the run first, then what changes with an acceptance, a
// measurement or a new brief, then the source a role gathers (it grows by
// appending), and last what every lookup turn rewrites. Only the order of the
// top-level fields changes; their names and values are untouched.
import { EXPERIMENT_DIAGNOSTIC_ROLE as DIAGNOSTIC } from "../../../catalog/experiments.js";

// Fixed for the run: plan, contract, rules.
const RUN = ["plan", "corpus", "relics", "objective", "acceptance", "skills", "edit_rule", "payload_api", "review_rule", "diagnosis_rule", "lookup_rule"];
// Change when a candidate is accepted.
const ACCEPTED = ["inventory", "source_overview", "run_reference"];
// Change with every staged or measured candidate, diagnosis and triage.
const MEASURED = ["findings", "results", "decision_tables", "diagnosis", "group_scores", "miss_breakdown", "measured", "previous_diagnosis",
  "queue", "graveyard", "declined_after_rebase", "built_ahead", "evidence_views", "identical_output", "pressure"];
// Grown by appending within one decision; what it holds stays ahead of every per-turn field.
const GATHERED = ["requested_source"];
// Grow with the gathered source, or appear once and then stay.
const BESIDE_SOURCE = ["image_reuse_rule", "inspected_images", "source_held"];
// Rewritten by every lookup turn.
const TURN = ["omitted_source_reads", "source_reuse", "last_source_batch", "metadata_truncated", "last_action", "recent_reads", "omitted_reads",
  "source_lookups_remaining", "notes", "retained_image_request", "retained_preview", "inspection_error", "patch_error",
  "batching_nudge", "source_pressure", "source_nudge", "source_limit"];
// Everything else belongs to the decision at hand (the brief, its targets, the
// candidate, a repair or rebase) and sits between the measured state and the
// gathered source.
const DECIDED = null;
const tiers = groups => ({ decision: groups.indexOf(DECIDED), ranks: new Map(groups.flatMap((keys, tier) => (keys || []).map(key => [key, tier]))) });
const DEFAULT = tiers([RUN, ACCEPTED, MEASURED, DECIDED, GATHERED, BESIDE_SOURCE, TURN]);
// A reviewed candidate is staged, which adds an iteration to the findings, so
// the assessor's findings differ at its next review even when the brief (a
// further round of the same idea, or another sweep value) does not.
const ASSESSOR = tiers([RUN, ACCEPTED, MEASURED.filter(key => key !== "findings"), DECIDED, ["findings"], GATHERED, BESIDE_SOURCE, TURN]);
const ORDERS = { idea: DEFAULT, writer: DEFAULT, assessor: ASSESSOR, [DIAGNOSTIC]: DEFAULT, proctor: DEFAULT };

/** The same fields and values, in prompt-cache order for `role`. Fields of equal standing keep their order. */
export function cacheOrderedContext(role, context) {
  const { decision, ranks } = ORDERS[role] || DEFAULT;
  const rank = key => ranks.get(key) ?? decision;
  const keys = Object.keys(context).map((key, index) => ({ key, index, tier: rank(key) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index);
  return Object.fromEntries(keys.map(({ key }) => [key, context[key]]));
}
