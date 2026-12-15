import { collectSubRepositoryPushes, pushSubRepositories } from "./sub-repository-push.js";
import { partialLandings } from "./sub-repository-merge.js";
// lib/domains/git/functions/workflow-push.js
// Push-offer gate and push execution workflow helpers.

import { getWorkItem, listWorkItems, logEvent, withMergeLock } from "../../queue/functions/index.js";
import { landedSquashCommit, markerTargetHead, readMergeInProgressMarkerState } from "./merge-interrupted-squash.js";
import { mergeEvidenceRecorded } from "./landed-merge-settlement.js";
import {
  cancelOpenPushOfferGateForTarget,
  cancelOpenPushOfferGates,
  markOpenPushOfferGatePushed,
  upsertPushOfferGate,
  subRepositoryPushTargets,
  evidencePendingLine,
  evidenceIncompleteLine,
  partialLandingLine,
  pushWarningIdentities,
  settlementPendingLine,
} from "../../queue/functions/push-offer.js";
import { C } from "../../../shared/format/functions/colors.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { runHook } from "./hooks.js";
import { debtCheckLabel } from "./merge-target-debt-store.js";
import { adminGitExec } from "./admin-git-exec.js";
import { gitPushWithGitHubCliFallback } from "./git-push-auth.js";
import { gitExec as nativeGitExec, resolvePushBranch } from "./utils.js";
import { GIT_MERGE_TIMEOUT_MS } from "./workflow-git-utils.js";
import { resolveSharedTrunkConfigRuntime } from "./shared-trunk-config.js";
import { SETTING_KEYS, SHARED_TRUNK_DEFAULTS } from "../../../catalog/settings.js";
import { MERGE_TARGET_COMPARISON_OUTCOMES } from "../../../catalog/verification.js";
import { getAccountRepoSetting } from "../../settings/functions/account-settings.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { SESSION_PUBLISH_MODES } from "../../../catalog/session-sync.js";
import { getLivePairingState } from "../../pairing/functions/state.js";

// Merged without verification: unavailable on the target too, or waived
// while unverified. The push offer reports these as unverified, not as debt.
const UNVERIFIED_DEBT_OUTCOMES = new Set([
  MERGE_TARGET_COMPARISON_OUTCOMES.TARGET_UNAVAILABLE,
  MERGE_TARGET_COMPARISON_OUTCOMES.UNVERIFIED,
  MERGE_TARGET_COMPARISON_OUTCOMES.TIMED_OUT,
]);

/**
 * Warnings for merge evidence still unpublished. A main-repository entry
 * warns while its commit is among `unpushedCommits`; a nested repository's
 * entry while its commit is among that repository's unpublished commits
 * (`subRepositoryUnpushed`, by path), and a legacy one recorded at the main
 * merge commit while that commit is.
 * @param {any[]} items
 * @param {Set<string>} [unpushedCommits]
 * @param {any[]} [unresolvedGates]
 * @param {{ subRepositoryUnpushed?: Map<string, Set<string>> }} [options]
 */
export function pushEvidenceWarnings(items, unpushedCommits = new Set(), unresolvedGates = [], { subRepositoryUnpushed = new Map() } = {}) {
  const warnings = [];
  const seen = new Set();
  const unpublished = (debt) => unpushedCommits.has(debt.commit)
    || (!!debt.repository && !!subRepositoryUnpushed.get(debt.repository)?.has(debt.commit));
  for (const wi of items || []) {
    let metadata = {};
    try { metadata = JSON.parse(wi.metadata_json || "{}"); } catch { /* legacy metadata */ }
    for (const debt of Array.isArray(metadata?.target_debt) ? metadata.target_debt : []) {
      // A later merge whose candidate passed the same check cleared it.
      if (debt.resolved_by || !unpublished(debt)) continue;
      const key = `${debt.commit}\0${debt.repository || ""}\0${debt.main_check ? "main" : ""}\0${debt.command}\0${debt.failure_fingerprint || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // A nested repository's check names its repository.
      const command = debtCheckLabel(debt);
      if (UNVERIFIED_DEBT_OUTCOMES.has(debt.outcome)) {
        warnings.push({ kind: "unverified", work_item_id: wi.id, commit: debt.commit, command,
          ...(debt.repository ? { repository: debt.repository } : {}),
          ...(debt.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.TIMED_OUT ? { reason: "timed_out" } : {}) });
        continue;
      }
      warnings.push({ kind: "target_debt", work_item_id: wi.id, commit: debt.commit,
        command, ...(debt.repository ? { repository: debt.repository } : {}), blocked_work_item_ids: debt.blocked_work_item_ids || [],
        ...(debt.waived_by_gate ? { waived_by_gate: debt.waived_by_gate } : {}) });
    }
  }
  for (const gate of unresolvedGates || []) {
    const key = `unverified\0${gate.work_item_id}\0${gate.command}`;
    if (seen.has(key)) continue;
    seen.add(key);
    warnings.push({ kind: "unverified", work_item_id: gate.work_item_id, command: gate.command });
  }
  return warnings;
}

// Open recovery gates whose candidate stayed unverified against a target
// commit in the range being pushed, on the branch being pushed. A failed read
// is reported to `onError` (the warnings are then incomplete) and gives none.
export function openUnverifiedMergeGates({ unpushedCommits = new Set(), pushBranch = null, onError = null } = {}) {
  try {
    const rows = getDb().prepare(`
      SELECT work_item_id, payload_json FROM jobs
      WHERE job_type = 'human_input' AND status IN ('queued', 'waiting_on_human')
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.merge_failure_recovery.integration_gate') IS NOT NULL
    `).all();
    return rows.flatMap((row) => {
      const recovery = JSON.parse(row.payload_json)?.merge_failure_recovery;
      const gate = recovery?.integration_gate;
      if (!unpushedCommits.has(gate?.target_head)) return [];
      if (pushBranch && recovery?.target_branch && recovery.target_branch !== pushBranch) return [];
      return (gate?.results || [])
        .filter((result) => result?.target_debt_classification?.outcome === MERGE_TARGET_COMPARISON_OUTCOMES.UNVERIFIED)
        .map((result) => ({ work_item_id: row.work_item_id, command: result.test?.name || result.test?.id || "check" }));
    });
  } catch (error) {
    onError?.(error);
    return [];
  }
}

export function createPushWorkflowHelpers(context, { auditWorktreeState, askSingleKeyYesNo }) {
  const {
    projectDir, currentTargetBranch, runGitWorkflowTaskOffMainThread, nonInteractive, askFn, nativeParity,
    gitExec = nativeGitExec,
    resolveSharedTrunkConfigRuntime: resolveSharedTrunkRuntime = resolveSharedTrunkConfigRuntime,
  } = context;

  // A live session this process hosts, set to push merged work unasked.
  function sessionDeploysAutomatically() {
    try {
      const session = getLivePairingState();
      return session?.role === "host" && session.phase === "active"
        && session.deploy_mode === SESSION_PUBLISH_MODES.AUTO;
    } catch { return false; }
  }

  function workItemForBranch(branchName) {
    const branch = String(branchName || "").trim();
    if (!branch) return null;
    return listWorkItems().find((wi) => String(wi?.branch_name || "").trim() === branch) || null;
  }

  const subRepositoryGit = (args, cwd, options = {}) => gitExec(args, cwd, { ...options, nativeParity });

  function collectPushOfferState(mergedCount) {
    const subRepositories = collectSubRepositoryPushes(projectDir, subRepositoryGit);
    // Nested evidence warns for nested commits not yet pushed, whether or not
    // the main repository has anything to push.
    const subRepositoryUnpushed = new Map(subRepositories.filter((repository) => Array.isArray(repository.unpublished))
      .map((repository) => [repository.path, new Set(repository.unpublished)]));
    // A landed nested commit whose evidence could not be recorded holds its
    // repository's push back (collectSubRepositoryPushes); say why.
    const pendingEvidence = subRepositories.flatMap((repository) => (repository.evidencePending || []).map((pending) => ({
      kind: "evidence_pending", work_item_id: pending.work_item_id, commit: pending.commit, repository: repository.path,
      command: `merge evidence in ${repository.path}`, error: pending.error })));
    // A library that landed without its work item's main commit carries
    // main checks not yet recorded anywhere (dc381d3 follow-up F5).
    // Evidence that could not be read never stands in silently for its
    // warnings: the offer says what is missing, and an approval given without
    // them does not cover the warnings once they can be read (7f7a234 review F3).
    const incomplete = [];
    const unreadable = (what, error) => {
      if (incomplete.some((warning) => warning.command === what)) return;
      incomplete.push({ kind: "evidence_incomplete", command: what, error: String(error?.message || error).split("\n")[0] });
    };
    let landings = new Map();
    try { landings = partialLandings(); } catch (error) { unreadable("the landings waiting for their main commit", error); }
    const partial = subRepositories.flatMap((repository) => (landings.get(repository.path) || [])
      .filter((landing) => subRepositoryUnpushed.get(repository.path)?.has(landing.commit))
      .map((landing) => ({ kind: "partial_landing", work_item_id: landing.work_item_id, commit: landing.commit,
        repository: repository.path, command: `main checks against ${repository.path}`, failed: landing.failed })));
    // A merge whose commit landed while its evidence is still to be recorded
    // (its settlement failed, or its process stopped) has only its marker:
    // its checks' results are nowhere else yet (7f7a234 follow-up F1).
    // The commit is found on the marker's target branch, whatever branch the
    // checkout holds (d1958e7 review F1). `unpushedCommits` null: the range
    // could not be read, and a landed commit is taken as unpublished.
    const unsettledMerge = (unpushedCommits) => {
      if (unpushedCommits && unpushedCommits.size === 0) return [];
      const markerGit = (args, cwd) => String(gitExec(args, cwd, { nativeParity }) || "").trim();
      try {
        const found = readMergeInProgressMarkerState(markerGit, projectDir);
        if (found.state === "absent") return [];
        if (found.state === "unreadable") throw new Error(found.error);
        const landed = landedSquashCommit(markerGit, projectDir, found.marker,
          markerTargetHead(markerGit, projectDir, found.marker).head);
        if (!landed || (unpushedCommits && !unpushedCommits.has(landed))) return [];
        const wiId = Number(found.marker.wi_id);
        const workItem = Number.isSafeInteger(wiId) && wiId > 0 ? getWorkItem(wiId) : null;
        if (workItem && mergeEvidenceRecorded(workItem, landed)) return [];
        return [{ kind: "settlement_pending", work_item_id: workItem ? wiId : null, commit: landed, command: "merge evidence" }];
      } catch (error) {
        unreadable("the interrupted merge's record", error);
        return [];
      }
    };
    const evidenceWarnings = (unpushedCommits = new Set(), gates = []) => {
      const unsettled = unsettledMerge(unpushedCommits);
      let debts = [];
      try {
        debts = pushEvidenceWarnings(listWorkItems(), unpushedCommits || new Set(), gates, { subRepositoryUnpushed });
      } catch (error) { unreadable("the work items' merge evidence", error); }
      return [...incomplete, ...unsettled, ...pendingEvidence, ...partial, ...debts];
    };
    const targetBranch = currentTargetBranch();
    const branch = gitExec(["rev-parse", "--abbrev-ref", "HEAD"], projectDir, { nativeParity }).trim();
    const remotes = (() => {
      try {
        // Enumerate remotes via a statically read-only config query: bare
        // `git remote` fails closed to the git:mutate route under the
        // encoder's argv policy, which read-route workflow workers (e.g.
        // the off-main-thread collectPushOfferState task) cannot use.
        return [...new Set(
          gitExec(["config", "--get-regexp", "^remote\\..*\\.url$"], projectDir, { nativeParity })
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => line.split(/\s/, 1)[0].replace(/^remote\./, "").replace(/\.url$/, ""))
            .filter(Boolean),
        )];
      } catch {
        // `git config --get-regexp` exits 1 when no remotes are configured.
        return [];
      }
    })();
    const branchRemote = (() => {
      try {
        return gitExec(["config", "--get", `branch.${branch}.remote`], projectDir, { nativeParity }).trim();
      } catch {
        return "";
      }
    })();
    const pushRemote = remotes.includes(branchRemote)
      ? branchRemote
      : (remotes[0] || "");
    const hasRemote = pushRemote.length > 0;
    if (!hasRemote) return { hasRemote: false, branch, remotes, targetBranch, mergedCount, subRepositories, pushWarnings: evidenceWarnings() };

    const pushBranchInfo = resolvePushBranch(projectDir, targetBranch, { currentBranch: branch, remote: pushRemote });
    if (!pushBranchInfo.branch) {
      return { hasRemote: true, branch, remotes, targetBranch, mergedCount, pushBranchInfo, subRepositories, pushWarnings: evidenceWarnings() };
    }

    const pushBranch = pushBranchInfo.branch;
    const pushHeadHash = (() => {
      try {
        return gitExec(["rev-parse", pushBranch], projectDir, { nativeParity }).trim() || null;
      } catch {
        return null;
      }
    })();
    const pushBranchWorkItem = workItemForBranch(pushBranch);
    const pushBranchRemote = (() => {
      try {
        return gitExec(["config", "--get", `branch.${pushBranch}.remote`], projectDir, { nativeParity }).trim();
      } catch {
        return "";
      }
    })();
    const effectiveRemote = remotes.includes(pushBranchRemote) ? pushBranchRemote : pushRemote;

    let workingTreeStatus = "";
    try {
      workingTreeStatus = gitExec(["status", "--porcelain"], projectDir, { timeoutMs: 5000, nativeParity }).trim();
    } catch {
      workingTreeStatus = "";
    }

    // Commits on the push branch that the remote tracking ref doesn't have.
    // This — not "did this wrap-up pass merge anything" — is what warrants a
    // push offer: mid-run auto-merges land before the wrap-up counts them, so
    // gating on the pass-local merge count strands merged work unpushed.
    // null = no upstream ref yet (never pushed) or git error; callers fall
    // back to the merge-count gate in that case.
    let aheadCount = null;
    // null when it cannot be read: an empty range would read as nothing to
    // warn about (d1958e7 review F2).
    let unpushedCommits = new Set();
    try {
      const upstreamRef = `${effectiveRemote}/${pushBranch}`;
      gitExec(["rev-parse", "--verify", "--quiet", upstreamRef], projectDir, { nativeParity });
      const counted = gitExec(["rev-list", "--count", `${upstreamRef}..${pushBranch}`], projectDir, { timeoutMs: 5000, nativeParity }).trim();
      const parsed = Number.parseInt(counted, 10);
      aheadCount = Number.isFinite(parsed) ? parsed : null;
      unpushedCommits = new Set(gitExec(["rev-list", `${upstreamRef}..${pushBranch}`], projectDir,
        { timeoutMs: 5000, nativeParity }).split(/\r?\n/).filter(Boolean));
    } catch {
      aheadCount = null;
      try {
        // No tracking ref, or a range that failed: every local commit may
        // still be unpublished.
        unpushedCommits = new Set(gitExec(["rev-list", pushBranch], projectDir,
          { timeoutMs: 5000, nativeParity }).split(/\r?\n/).filter(Boolean));
      } catch (error) {
        unpushedCommits = null;
        unreadable("the commits not yet pushed", error);
      }
    }

    const pushWarnings = evidenceWarnings(unpushedCommits, unpushedCommits ? openUnverifiedMergeGates({ unpushedCommits, pushBranch,
      onError: (error) => unreadable("the open merge recovery gates", error) }) : []);

    const dirtyItems = auditWorktreeState();
    const unmergedWIs = dirtyItems
      .filter(d => d.issues.some(i => i.type === "unmerged"))
      .map((item) => ({
        wiId: item.wiId,
        title: item.title,
        branchName: item.branchName,
        message: item.issues.find(i => i.type === "unmerged")?.message || "",
      }));
    return {
      hasRemote: true,
      subRepositories,
      branch,
      remotes,
      targetBranch,
      mergedCount,
      pushBranchInfo,
      pushBranch,
      pushHeadHash,
      pushBranchWorkItem: pushBranchWorkItem ? {
        wiId: pushBranchWorkItem.id,
        title: pushBranchWorkItem.title,
        mergeState: pushBranchWorkItem.merge_state,
      } : null,
      effectiveRemote,
      workingTreeStatus,
      unmergedWIs,
      aheadCount,
      pushWarnings,
    };
  }

  function collectPushOfferStateAsync(mergedCount, workerOptions = {}) {
    return runGitWorkflowTaskOffMainThread("collectPushOfferState", { mergedCount }, workerOptions);
  }

  let sharedTrunkRoutingProblemLogged = false;
  async function isEnrolledSharedTrunkPair(remote, branch) {
    // Once a target is configured for shared-trunk publication, a failed
    // runtime probe must not reopen the legacy direct-push path around the
    // publication journal. Suppress the offer and let the coordinator report
    // the actionable configuration or native-contract failure.
    let config;
    try {
      config = await resolveSharedTrunkRuntime(projectDir, {
        nativeCapabilityPreflight: async ({ projectDir: root }) => {
          const { getSharedTrunkNativeCapabilities } = await import("./shared-trunk-native.js");
          return getSharedTrunkNativeCapabilities(root);
        },
      });
    } catch (err) {
      if (!sharedTrunkRoutingProblemLogged) {
        sharedTrunkRoutingProblemLogged = true;
        try {
          logEvent({
            event_type: EVENT_TYPES.SHARED_TRUNK_SYNC_UNAVAILABLE,
            actor_type: EVENT_ACTORS.SYSTEM,
            message: `Shared-trunk push routing is unavailable: ${err?.message || err}`,
            event_json: JSON.stringify({ error: err?.message || String(err), error_code: err?.code || null, push_routing: true }),
          });
        } catch { /* routing must not depend on telemetry */ }
      }
      return isConfiguredSharedTrunkPushTarget(remote, branch);
    }
    if (!config.enabled || String(branch || "") !== config.branch) return false;
    if (String(remote || "") === config.remote) return true;
    // A differently named remote for the same URL is the same trunk: match
    // by URL as the configured check does, failing closed on an unreadable
    // one, so the publication journal is not bypassed by a plain push.
    return isConfiguredSharedTrunkPushTarget(remote, branch);
  }

  async function refreshPushOfferGate(mergedCount = 0, { createdBy = "post_merge_closeout" } = {}) {
    const state = await collectPushOfferStateAsync(mergedCount);
    if (state?.effectiveRemote && state?.pushBranch
      && await isEnrolledSharedTrunkPair(state.effectiveRemote, state.pushBranch)) {
      cancelOpenPushOfferGateForTarget(
        state.effectiveRemote,
        state.pushBranch,
        "shared_trunk_publishes_automatically",
      );
      return { ok: false, reason: "shared_trunk_automatic_publication", state };
    }
    const aheadCount = Number.isFinite(state?.aheadCount) ? state.aheadCount : 0;
    if (!state?.hasRemote || !state?.pushBranch || state.pushBranchWorkItem
      || (Number(mergedCount) <= 0 && aheadCount <= 0 && !state.subRepositories?.some(repository => repository.ahead > 0))) {
      cancelOpenPushOfferGates("post_merge_state_has_no_push_offer");
      return { ok: false, reason: "nothing_to_push", state };
    }
    return { ...upsertPushOfferGate(state, { createdBy }), state };
  }

  function isConfiguredSharedTrunkPushTarget(remote, branch) {
    const read = (key) => getAccountRepoSetting(key, projectDir);
    const enabledValue = read(SETTING_KEYS.SHARED_TRUNK_ENABLED);
    const normalizedEnabled = String(enabledValue ?? "").trim().toLowerCase();
    const enabled = !normalizedEnabled
      ? SHARED_TRUNK_DEFAULTS.enabled
      : ["false", "0", "no", "off"].includes(normalizedEnabled)
        ? false
        : true;
    if (!enabled) return false;
    const configuredBranch = String(read(SETTING_KEYS.SHARED_TRUNK_BRANCH) ?? SHARED_TRUNK_DEFAULTS.branch).trim();
    if (String(branch || "") !== configuredBranch) return false;
    const configuredRemote = String(read(SETTING_KEYS.SHARED_TRUNK_REMOTE) ?? SHARED_TRUNK_DEFAULTS.remote).trim();
    if (String(remote || "") === configuredRemote) return true;
    try {
      const requestedUrl = gitExec(["remote", "get-url", String(remote || "")], projectDir, { timeoutMs: 5_000, nativeParity }).trim();
      const configuredUrl = gitExec(["remote", "get-url", configuredRemote], projectDir, { timeoutMs: 5_000, nativeParity }).trim();
      return !!requestedUrl && requestedUrl === configuredUrl;
    } catch {
      // The configured branch is enrolled. An unresolved remote identity must
      // not become a plain push around the publication journal.
      return true;
    }
  }

  // This is also the shared-trunk publication gate. Keep marker validation and
  // the repository hook in one implementation so automatic CAS publication
  // cannot be weaker than an operator-initiated push.
  function validatePushCandidate({ pushBranch }) {
    try {
      const markerCheck = gitExec([
        "grep",
        "-l",
        // grep.patternType=fixed in the user's config would otherwise make
        // these anchored patterns literal strings that never match.
        "--basic-regexp",
        // The separator line alone is not evidence: "=======" is also a
        // seven-character setext/RST heading underline, and a real conflict
        // always carries the opening and closing markers.
        "-e",
        "^<<<<<<<",
        "-e",
        "^>>>>>>>",
        "HEAD",
        "--",
        ".",
        ":(exclude).posse/**",
      ], projectDir, { timeoutMs: 10000, nativeParity }).trim();
      if (markerCheck) {
        return {
          ok: false,
          reason: "conflict_markers",
          files: markerCheck.split("\n").filter(Boolean).map((file) => file.replace(/^HEAD:/, "")),
        };
      }
    } catch (err) {
      // git grep exits 1 when no matches are found. Every other error fails
      // closed, including native route/capability failures.
      if (err?.status !== 1) {
        return {
          ok: false,
          reason: "marker_check_failed",
          output: String(err?.message || err).split("\n")[0],
        };
      }
    }

    const gate = runHook("pre_push_gate", { cwd: projectDir, targetBranch: pushBranch, nativeParity });
    if (!gate.ok) return { ok: false, reason: "gate_failed", output: gate.output || "" };
    return { ok: true };
  }

  function validatePushCandidateAsync({ pushBranch }, workerOptions = {}) {
    return runGitWorkflowTaskOffMainThread("validatePushCandidate", { pushBranch }, workerOptions);
  }

  // `sharedTrunkChecked` says the caller already settled the shared-trunk
  // question on the main thread (executePushAsync does, before offloading).
  // The check reads account settings, which a worker thread may not touch:
  // the bridge's push from the phone died on exactly that read.
  // `expectedWarnings`: the identities of the warnings the operator approved
  // (pushWarningIdentities). The push re-reads them first, and a change, an
  // omitted warning that came back included, needs a fresh decision.
  function executePush({ effectiveRemote, pushBranch, mergedCount = 0, expectedHead = null, sharedTrunkChecked = false, subRepositoriesOnly = false, expectedSubRepositories = null, expectedWarnings = null }) {
    if (Array.isArray(expectedWarnings)) {
      let current;
      try {
        current = pushWarningIdentities(collectPushOfferState(mergedCount).pushWarnings);
      } catch (error) {
        return { ok: false, reason: "push_state_unverifiable", output: `The push warnings could not be read again: ${String(error?.message || error).split("\n")[0]}` };
      }
      if (JSON.stringify(current) !== JSON.stringify([...expectedWarnings].sort())) {
        return { ok: false, reason: "stale_offer", output: "The push warnings changed after approval; review them before pushing" };
      }
    }
    const verifySubRepositories = (repositories) => {
      const targets = subRepositoryPushTargets({ subRepositories: repositories });
      if (expectedSubRepositories && JSON.stringify(targets) !== JSON.stringify(expectedSubRepositories)) {
        throw new Error("A sub-repository push target changed after approval; refresh the offer");
      }
    };
    if (subRepositoriesOnly) {
      try {
        const pushed = pushSubRepositories({ git: subRepositoryGit, gitExec, projectDir, nativeParity, verify: verifySubRepositories });
        return pushed.some(repository => repository.ahead > 0) ? { ok: true } : { ok: false, reason: "nothing_to_push" };
      } catch (error) {
        return { ok: false, reason: "push_failed", output: error.message };
      }
    }
    const pushBranchWorkItem = workItemForBranch(pushBranch);
    if (pushBranchWorkItem) {
      return {
        ok: false,
        reason: "work_item_push_target",
        wiId: pushBranchWorkItem.id,
        pushBranch,
      };
    }
    if (sharedTrunkChecked !== true && isConfiguredSharedTrunkPushTarget(effectiveRemote, pushBranch)) {
      return {
        ok: false,
        reason: "shared_trunk_automatic_publication",
        effectiveRemote,
        pushBranch,
      };
    }

    // Hooks inspect and verify the current checkout. It must represent the
    // authorized target, and that target must not advance while hooks run.
    // Pin the eventual refspec too: another process can still move a branch
    // after the last check, without taking Posse's merge lock.
    const readCommit = (ref) => gitExec(["rev-parse", "--verify", `${ref}^{commit}`], projectDir, { nativeParity }).trim();
    let candidate;
    try {
      candidate = readCommit(`refs/heads/${pushBranch}`);
      if (expectedHead && candidate !== expectedHead) {
        return { ok: false, reason: "stale_offer", output: "The push target changed after approval; refresh the offer before pushing" };
      }
      if (readCommit("HEAD") !== candidate) {
        return { ok: false, reason: "push_state_unverifiable", output: `Check out ${pushBranch} before pushing so validation checks the published commit` };
      }
    } catch (err) {
      return { ok: false, reason: "push_state_unverifiable", output: String(err?.message || err) };
    }
    const validation = validatePushCandidate({ pushBranch });
    if (!validation.ok) return validation;

    try {
      if (readCommit(`refs/heads/${pushBranch}`) !== candidate || readCommit("HEAD") !== candidate) {
        return { ok: false, reason: "stale_offer", output: "The push target or validation checkout changed during verification; refresh the offer before pushing" };
      }
      pushSubRepositories({ git: subRepositoryGit, gitExec, projectDir, candidate,
        remote: effectiveRemote, branch: pushBranch, nativeParity, verify: verifySubRepositories });
      gitPushWithGitHubCliFallback(["push", effectiveRemote, `${candidate}:refs/heads/${pushBranch}`], projectDir, {
        remote: effectiveRemote,
        gitExecFn: gitExec,
        // The normal attempt remains on the native Git route. The one-shot gh
        // credential helper is an operator fallback and requires direct Git so
        // the helper process can participate in Git's credential protocol.
        fallbackGitExecFn: adminGitExec,
        gitOptions: { timeoutMs: GIT_MERGE_TIMEOUT_MS, nativeParity },
      });
      logEvent({
        event_type: EVENT_TYPES.GIT_PUSHED,
        actor_type: EVENT_ACTORS.HUMAN,
        message: `Pushed ${pushBranch} to ${effectiveRemote}${mergedCount > 0 ? ` after merging ${mergedCount} WI(s) in this action` : ""}`,
      });
      return { ok: true, effectiveRemote, pushBranch };
    } catch (pushErr) {
      const stderr = pushErr.stderr ? pushErr.stderr.toString().trim() : pushErr.message;
      return { ok: false, reason: "push_failed", output: stderr || String(pushErr?.message || pushErr) };
    }
  }

  async function executePushAsync(args = {}, workerOptions = {}) {
    if (args?.effectiveRemote && args?.pushBranch
      && await isEnrolledSharedTrunkPair(args.effectiveRemote, args.pushBranch)) {
      cancelOpenPushOfferGateForTarget(
        args.effectiveRemote,
        args.pushBranch,
        "shared_trunk_publishes_automatically",
      );
      return { ok: false, reason: "shared_trunk_automatic_publication" };
    }
    // The enrollment check above is the shared-trunk decision; the worker
    // must not repeat it, since it cannot read account settings.
    return runGitWorkflowTaskOffMainThread("executePush", { ...args, sharedTrunkChecked: true }, workerOptions);
  }

  // The commits a deploy would publish and, when asked, their combined diff:
  // everything merged since the last push, as one change.
  function printDeployRange(state, { showDiff = false } = {}) {
    const upstream = `${state.effectiveRemote}/${state.pushBranch}`;
    let base = null;
    try {
      base = gitExec(["rev-parse", "--verify", "--quiet", upstream], projectDir, { nativeParity }).trim() || null;
    } catch { base = null; }
    if (!base) {
      console.log(`  ${C.dim}${upstream} does not exist yet: this is the first push of ${state.pushBranch}.${C.reset}`);
      return;
    }
    const show = (args, limit) => {
      let text = "";
      try { text = gitExec(args, projectDir, { timeoutMs: 15000, nativeParity, trim: false }); } catch { return; }
      const lines = String(text || "").replace(/\s+$/u, "").split("\n").filter((line) => line.length > 0 || limit == null);
      for (const line of limit == null ? lines : lines.slice(0, limit)) console.log(`    ${line}`);
      if (limit != null && lines.length > limit) console.log(`    ${C.dim}... and ${lines.length - limit} more${C.reset}`);
    };
    show(["log", "--oneline", "--no-decorate", `${base}..${state.pushBranch}`], 20);
    console.log("");
    show(["diff", "--stat", `${base}..${state.pushBranch}`], showDiff ? null : 40);
    if (showDiff) {
      console.log("");
      show(["diff", "--no-color", `${base}..${state.pushBranch}`], null);
    } else {
      console.log(`  ${C.dim}Full diff: posse deploy --diff${C.reset}`);
    }
  }

  // Wrap-up asks once, at the terminal, when merged work can be pushed. The
  // push-offer gate is recorded first (the phone's gate, and what unlocks
  // `posse deploy` and the run screen's deploy key), so a run nobody can
  // answer still leaves the work ready. A session on auto deploy publishes
  // merged work itself and is not asked.
  async function offerPush(mergedCount) {
    let refreshed;
    try {
      refreshed = await refreshPushOfferGate(mergedCount, { createdBy: "run_wrapup" });
    } catch (err) {
      console.log(`  ${C.dim}Deploy check skipped: ${err?.message || String(err)}${C.reset}`);
      console.log("");
      return;
    }
    const state = refreshed?.state;
    if (refreshed?.ok === true && process.stdin.isTTY && !nonInteractive) {
      if (!sessionDeploysAutomatically()) {
        await runDeploy();
        return;
      }
      console.log(`  ${C.dim}Auto deploy is on: the session pushes ${state.pushBranch} to ${state.effectiveRemote || "origin"} as merged work lands.${C.reset}`);
    } else if ((refreshed?.ok === true || refreshed?.reason === "previously_declined") && state?.pushBranch) {
      const ahead = Number.isFinite(state.aheadCount) && state.aheadCount > 0 ? `${state.aheadCount} commit(s)` : "Merged work";
      console.log(`  ${ahead} on ${state.pushBranch} ready to deploy to ${state.effectiveRemote || "origin"}: ${C.cyan}posse deploy${C.reset}${C.dim} (review first: posse deploy --diff)${C.reset}`);
    }
    printSubRepositoryPushes(state);
    console.log("");
  }

  function printPushWarnings(state, pushBranch) {
    for (const warning of Array.isArray(state?.pushWarnings) ? state.pushWarnings : []) {
      if (warning.kind === "evidence_pending") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 ${evidencePendingLine(warning)}${C.reset}`);
      } else if (warning.kind === "partial_landing") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 ${partialLandingLine(warning)}${C.reset}`);
      } else if (warning.kind === "settlement_pending") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 ${settlementPendingLine(warning, pushBranch)}${C.reset}`);
      } else if (warning.kind === "evidence_incomplete") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 ${evidenceIncompleteLine(warning)}${C.reset}`);
      } else if (warning.kind === "target_debt") {
        console.log(`  ${C.red}${C.bold}\u26a0 ${warning.repository || pushBranch} is red: WI#${warning.work_item_id} introduced ${warning.command} failure at ${String(warning.commit).slice(0, 7)}.${C.reset}`);
      } else if (warning.kind === "unverified" && warning.reason === "timed_out") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 Merge check timed out for WI#${warning.work_item_id}${warning.commit ? ` at ${String(warning.commit).slice(0, 7)}` : ""} (treated as a flake, unverified): ${warning.command}.${C.reset}`);
      } else if (warning.kind === "unverified") {
        console.log(`  ${C.yellow}${C.bold}\u26a0 Merge verification remains unverified for WI#${warning.work_item_id}${warning.commit ? ` at ${String(warning.commit).slice(0, 7)}` : ""}: ${warning.command}.${C.reset}`);
      }
    }
  }

  function printSubRepositoryPushes(state) {
    for (const repository of state?.subRepositories || []) {
      if (!repository.remote) {
        if (repository.landedHere) console.log(`  ${C.dim}${repository.path} has no push target.${C.reset}`);
      }
      else if (repository.ahead > 0) console.log(`  ${repository.path}: ${repository.ahead} commit(s) on ${repository.branch} to push to ${repository.remote}/${repository.upstreamBranch}`);
    }
  }

  /**
   * `posse deploy`: show what merged work is waiting to be pushed, optionally
   * its combined diff, and push it on the operator's say-so.
   *
   * @param {{ showDiff?: boolean, assumeYes?: boolean }} [options]
   * @returns {Promise<{ pushed: boolean, reason?: string }>}
   */
  async function runDeploy({ showDiff = false, assumeYes = false } = {}) {
    const mergedCount = 0;
    let state;
    try {
      state = await collectPushOfferStateAsync(mergedCount);
    } catch (err) {
      console.log(`  ${C.yellow}Deploy check failed: ${err?.message || String(err)}${C.reset}`);
      console.log("");
      return { pushed: false, reason: "state_unavailable" };
    }

    printSubRepositoryPushes(state);
    const pendingSubRepositories = (state?.subRepositories || []).filter(repository => repository.ahead > 0);
    if (showDiff) {
      for (const repository of pendingSubRepositories) {
        const args = repository.upstream
          ? ["diff", "--no-color", repository.upstream, repository.head]
          : ["show", "--no-color", repository.head];
        console.log(`  ${repository.path}`);
        console.log(await context.gitExecAsync(args, repository.cwd));
      }
    }
    if ((!state?.hasRemote || state.aheadCount === 0) && pendingSubRepositories.length) {
      printPushWarnings(state, state?.pushBranch || state?.targetBranch || currentTargetBranch());
      if (!assumeYes) {
        if (!process.stdin.isTTY || nonInteractive) return { pushed: false, reason: "confirmation_required" };
        const answer = await askSingleKeyYesNo("Push these sub-repositories? [y/N] ", { fallbackAsk: askFn });
        if (!["y", "yes"].includes(answer.toLowerCase())) return { pushed: false, reason: "declined" };
      }
      const outcome = await withMergeLock(() => executePushAsync({ subRepositoriesOnly: true, expectedSubRepositories: subRepositoryPushTargets(state),
        expectedWarnings: pushWarningIdentities(state.pushWarnings) }), {
        ownerId: `merge-${process.pid}-terminal-git-push`,
      });
      if (outcome.result?.output) console.log(`  ${C.red}${outcome.result.output}${C.reset}`);
      return { pushed: outcome.acquired && outcome.result.ok, reason: outcome.acquired ? outcome.result.reason : "merge_in_progress" };
    }

    // A nested repository held back for its evidence offers nothing to push.
    // When nothing else is offered, say why instead of "no remote" or
    // "nothing to deploy" (dc381d3 follow-up F7).
    const held = (state?.pushWarnings || []).filter((warning) => warning.kind === "evidence_pending");
    if (held.length && (!state?.hasRemote || state.aheadCount === 0)) {
      console.log("");
      for (const warning of held) console.log(`  ${C.yellow}${C.bold}\u26a0 ${evidencePendingLine(warning)}${C.reset}`);
      console.log("");
      return { pushed: false, reason: "evidence_pending" };
    }

    if (!state?.hasRemote) {
      console.log(`\n  ${C.dim}No remote is configured; nothing to deploy to.${C.reset}\n`);
      return { pushed: false, reason: "no_remote" };
    }

    if (state.effectiveRemote && state.pushBranch
      && await isEnrolledSharedTrunkPair(state.effectiveRemote, state.pushBranch)) {
      cancelOpenPushOfferGateForTarget(
        state.effectiveRemote,
        state.pushBranch,
        "shared_trunk_publishes_automatically",
      );
      console.log(`\n  ${C.dim}${state.pushBranch} is a shared trunk: merged work is published automatically.${C.reset}\n`);
      return { pushed: false, reason: "shared_trunk_automatic_publication" };
    }

    const targetBranch = state.targetBranch || currentTargetBranch();
    const pushBranchInfo = state.pushBranchInfo || {};
    if (!pushBranchInfo.branch) {
      console.log(`\n  ${C.yellow}Configured target branch ${C.cyan}${targetBranch}${C.yellow} is not a local branch.${C.reset}`);
      console.log(`  ${C.dim}Create/check out the target branch or update Posse admin setting target_branch before pushing.${C.reset}`);
      console.log("");
      return { pushed: false, reason: "no_push_branch" };
    }

    // The offer is warranted by unpushed commits on the push branch, not just
    // by merges performed in this wrap-up pass: WIs auto-merged mid-run land
    // before the wrap-up counts them and would otherwise strand unpushed.
    const aheadCount = Number.isFinite(state.aheadCount) ? state.aheadCount : 0;
    if (aheadCount <= 0 && state.aheadCount !== null) {
      console.log(`\n  ${C.dim}Nothing to deploy: ${state.pushBranch} has no commits ${state.effectiveRemote} lacks.${C.reset}\n`);
      return { pushed: false, reason: "nothing_to_push" };
    }

    const pushBranch = state.pushBranch;
    const effectiveRemote = state.effectiveRemote;
    if (state.pushBranchWorkItem) {
      const wiId = state.pushBranchWorkItem.wiId ?? state.pushBranchWorkItem.wi_id ?? "?";
      console.log(`\n  ${C.red}${C.bold}\u2717 Refusing to push work-item branch ${C.cyan}${pushBranch}${C.reset}${C.red}.${C.reset}`);
      console.log(`  ${C.yellow}WI#${wiId} must be merged into ${targetBranch} before any remote push.${C.reset}`);
      console.log(`  ${C.dim}Set Repo -> git & merge -> target_branch if trunk was detected incorrectly, then run posse merge/review.${C.reset}`);
      console.log("");
      return { pushed: false, reason: "work_item_push_target" };
    }
    console.log(`\n  ${C.bold}${state.aheadCount === null ? "Unpublished commits" : `${aheadCount} unpushed commit(s)`} on ${C.cyan}${pushBranch}${C.reset}${C.bold} to deploy to ${effectiveRemote}${C.reset}`);
    printDeployRange(state, { showDiff });
    if (pushBranchInfo.fallback) {
      console.log(`  ${C.yellow}Configured target branch ${C.cyan}${pushBranchInfo.missingBranch}${C.yellow} is not a local branch; using ${C.cyan}${pushBranch}${C.yellow} for push.${C.reset}`);
    }

    printPushWarnings(state, pushBranch);

    const workingTreeStatus = String(state.workingTreeStatus || "").trim();
    if (workingTreeStatus) {
      const statusLines = workingTreeStatus.split("\n");
      console.log(`\n  ${C.red}${C.bold}\u26a0 Working tree has ${statusLines.length} uncommitted change(s):${C.reset}`);
      for (const line of statusLines.slice(0, 8)) {
        console.log(`    ${C.dim}${line}${C.reset}`);
      }
      if (statusLines.length > 8) {
        console.log(`    ${C.dim}... and ${statusLines.length - 8} more${C.reset}`);
      }
      console.log(`\n  ${C.yellow}These changes are NOT included in the merge commits.${C.reset}`);
      console.log(`  ${C.yellow}Pushing now will only push the merged work, not these uncommitted files.${C.reset}`);
    }

    const unmergedWIs = Array.isArray(state.unmergedWIs) ? state.unmergedWIs : [];
    if (unmergedWIs.length > 0) {
      console.log(`\n  ${C.yellow}${C.bold}\u26a0 ${unmergedWIs.length} branch(es) with commits NOT in this push:${C.reset}`);
      for (const item of unmergedWIs) {
        console.log(`    ${C.cyan}WI#${item.wiId}${C.reset} ${(item.title || "").slice(0, 50)} \u2014 ${item.message}`);
      }
      console.log(`  ${C.dim}Use 'posse review' or 'posse merge' to include them.${C.reset}`);
    }

    // Keep the gate current with what is shown; pushing below closes it.
    try {
      upsertPushOfferGate(state, { createdBy: "deploy_command" });
    } catch { /* the gate is a convenience; the push does not depend on it */ }

    if (!assumeYes) {
      if (!process.stdin.isTTY || nonInteractive) {
        console.log(`\n  ${C.dim}Not pushed. Run ${C.reset}${C.cyan}posse deploy --yes${C.reset}${C.dim} to push without a prompt.${C.reset}\n`);
        return { pushed: false, reason: "confirmation_required" };
      }
      const answer = await askSingleKeyYesNo(`\n  Push ${pushBranch} to ${effectiveRemote}? [y/N] `, { fallbackAsk: askFn });
      if (answer.toLowerCase() !== "y" && answer.toLowerCase() !== "yes") {
        console.log(`  ${C.dim}Not pushed. The work stays ready: posse deploy${C.reset}`);
        console.log("");
        return { pushed: false, reason: "declined" };
      }
    }

    console.log(`  ${C.dim}Pushing ${pushBranch} to ${effectiveRemote}...${C.reset}`);
    const pushOutcome = await withMergeLock(async () => {
      const result = await executePushAsync({ effectiveRemote, pushBranch, mergedCount, expectedHead: state.pushHeadHash,
        expectedSubRepositories: subRepositoryPushTargets(state), expectedWarnings: pushWarningIdentities(state.pushWarnings) }).catch((err) => ({
        ok: false,
        reason: "push_failed",
        output: err?.message || String(err),
      }));
      if (result.ok) {
        try {
          markOpenPushOfferGatePushed({ remote: effectiveRemote, branch: pushBranch, via: "terminal" });
        } catch { /* gate close is best-effort; supersede covers stragglers */ }
      }
      return result;
    }, {
      ownerId: `merge-${process.pid}-terminal-git-push`,
    });
    const pushed = pushOutcome.acquired
      ? pushOutcome.result
      : { ok: false, reason: "merge_in_progress", output: "A merge or push is already in progress" };
    if (pushed.ok) {
      console.log(`  ${C.green}\u2713 Pushed to ${effectiveRemote}${C.reset}`);
    } else if (pushed.reason === "work_item_push_target") {
      console.log(`  ${C.red}\u2717 Refusing to push work-item branch ${pushBranch}; merge WI#${pushed.wiId ?? "?"} into ${targetBranch} first.${C.reset}`);
    } else if (pushed.reason === "conflict_markers") {
      const files = Array.isArray(pushed.files) ? pushed.files : [];
      console.log(`  ${C.red}\u2717 Conflict markers found in ${files.length} file(s) — refusing to push:${C.reset}`);
      for (const f of files.slice(0, 5)) {
        console.log(`    ${C.dim}${f}${C.reset}`);
      }
      if (files.length > 5) console.log(`    ${C.dim}... and ${files.length - 5} more${C.reset}`);
      console.log(`  ${C.dim}Resolve conflicts first, then push manually: git push${C.reset}`);
    } else if (pushed.reason === "gate_failed") {
      const output = String(pushed.output || "");
      console.log(`  ${C.red}\u2717 ${output.split("\n")[0] || "Pre-push gate failed"}${C.reset}`);
      const extra = output.split("\n").slice(1, 8);
      for (const line of extra) {
        console.log(`  ${C.dim}${line}${C.reset}`);
      }
      console.log(`  ${C.dim}Push skipped until the gate passes.${C.reset}`);
    } else {
      const output = String(pushed.output || "unknown error");
      console.log(`  ${C.red}\u2717 Push failed: ${output.split("\n")[0]}${C.reset}`);
    }

    console.log("");
    return { pushed: pushed.ok === true, reason: pushed.ok ? undefined : pushed.reason || "push_failed" };
  }

  /**
   * Startup cleanup: enforce target-branch cleanliness, then run shared worktree GC.
   * The worker-owned GC path is the source of truth for preserving dirty state
   * before cleaning startup worktrees.
   */

  return {
    collectPushOfferState,
    collectPushOfferStateAsync,
    refreshPushOfferGate,
    runDeploy,
    executePush,
    executePushAsync,
    validatePushCandidate,
    validatePushCandidateAsync,
    offerPush,
  };
}
