import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { MERGE_CHECK_FAILURE_KINDS } from "../../../catalog/verification.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { isProtectedMutablePath, isSensitiveEnvRepoPath, normalizeRepoRelativePath } from "../../runtime/functions/protected-paths.js";
import { resolveRepositoryVerificationPlan } from "../../verification/functions/verification-plan.js";
import { validatePlannerTestCommandForRepository } from "../../verification/functions/planner-test-command.js";

const list = value => Array.isArray(value) ? value.filter(item => typeof item === "string" && item.trim()) : [];

export function missingObligation(name, reason) {
  return { test: { name }, ok: false, required_at_merge: true, status: "unavailable",
    failure_kind: MERGE_CHECK_FAILURE_KINDS.MISSING_RUNNER, failure: { message: reason }, note: reason };
}

// Keep task declarations separate from discovery. A file with no registered
// cases may be a helper, but cannot discharge an explicit test obligation.
export function mergeObligations(jobs, checkout) {
  const files = new Set(), owners = new Map(), ids = new Set(), commands = new Set(), gaps = [];
  const essential = new Set();
  const frozen = [];
  let accepted = false;
  for (const job of jobs || []) {
    if (!DEV_ROLE_JOB_TYPES.has(job.job_type)) continue;
    const payload = parseJobPayload(job);
    const delivered = job.status === "succeeded";
    if (!delivered && !payload._merge_requirements) continue;
    if (delivered) {
      accepted = true;
      for (const path of [...list(payload.files_to_create), ...list(payload.files_to_modify)]) {
        const file = normalizeRepoRelativePath(path);
        if (!owners.has(file)) owners.set(file, new Set());
        if (job.id) owners.get(file).add(job.id);
      }
      if (payload._task_ab_test_command && payload.test_command) commands.add(payload.test_command);
    }
    const original = payload._merge_requirements;
    for (const path of [...list(original?.files), ...list(delivered && payload.tests_to_run)]) {
      const file = normalizeRepoRelativePath(path);
      if (!file || /^(?:[a-z]:|\/|-)|[\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)/i.test(file) || isProtectedMutablePath(file, { allowRuntimeResources: false }) || isSensitiveEnvRepoPath(file)) {
        gaps.push(missingObligation("Invalid declared test path", "Review the original test selection."));
      } else files.add(file);
    }
    for (const id of [...list(original?.ids), ...list(delivered && payload.verification_check_ids)]) ids.add(id.trim().toLowerCase());
    for (const check of original?.canonical || []) frozen.push(check);
  }
  if (accepted || ids.size || frozen.length) {
    const registry = resolveRepositoryVerificationPlan({ projectDir: checkout,
      validateCommand: command => validatePlannerTestCommandForRepository(command, checkout) });
    const checks = registry?.source === "repository_config" ? registry.checks : [];
    if (registry?.source === "repository_config" && registry.status === "invalid_plan") {
      gaps.push(missingObligation("posse.verification.json", registry.reason));
    }
    const selected = new Set(ids);
    for (const check of checks) {
      if (check.required && check.stage === "canonical" && check.intent === "test") selected.add(check.id);
    }
    for (const original of frozen) {
      if (!checks.some(check => check.id === original.id && check.command === original.command && check.intent === "test")) {
        gaps.push(missingObligation(original.id, "The committed acceptance check changed since planning. Reconcile its original coverage."));
      } else selected.add(original.id);
    }
    // The registry is already topologically sorted.
    for (const check of [...checks].reverse()) {
      if (selected.has(check.id)) for (const dependency of check.depends_on) selected.add(dependency);
    }
    for (const check of checks) {
      if (!selected.delete(check.id)) continue;
      commands.add(check.command);
      essential.add(check.command);
    }
    for (const id of selected) gaps.push(missingObligation(id, "Selected repository check is unavailable on the candidate."));
  }
  return { files, owners, commands, essential, gaps };
}
