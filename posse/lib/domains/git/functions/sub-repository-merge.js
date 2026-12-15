import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { POINTER_SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { filterPosseRuntimePaths } from "../../runtime/functions/ignore.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { getWorkItem, logEvent, updateWorkItemMetadata } from "../../queue/functions/index.js";
import { EVENT_ACTORS, EVENT_TYPES } from "../../../catalog/event.js";
import { compactMergeGateOutcome, recordCompactMergeGateOutcome } from "./merge-gate-outcome-record.js";
import { mergeGateOutcomeFromResults } from "./merge-check-blocking.js";
import { runDeclaredMergeCandidateChecks, withTemporaryMergeCandidateCheckout } from "./merge-candidate-checks.js";
import { boundMergeGateEvidence, mergeCheckFailureSummary } from "./merge-failure-diagnostics.js";
import { stampMergeGateDecision } from "./merge-check-blocking.js";
import { gitNameList, gitProjectPrefix, topLiteralPathspec } from "./project-paths.js";
import { isSubRepositoryCheckout, listSubRepositories } from "./sub-repositories.js";
import { runCommitHook } from "./squash-commit-hooks.js";
import { landOnCheckedOutBranch, treeChanges } from "./target-checkout-move.js";

function optionalGit(git, args, cwd) {
  try { return git(args, cwd); }
  catch (error) {
    if ([1, 128].includes(error.status)) return null;
    throw error;
  }
}

function isAncestor(git, cwd, ancestor, descendant) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

// A squash that never landed is unreachable, and Git may prune it: a commit
// the repository does not have is in no history there. Asking whether it is
// an ancestor would fail (not exit 1) and hold the repository for good.
function hasCommit(git, cwd, commit) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], cwd);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}


function pointerAt(git, cwd, revision, relative) {
  const entry = git(["ls-tree", "--full-tree", revision, "--", topLiteralPathspec(relative)], cwd);
  return /^160000 commit ([0-9a-f]+)\t/u.exec(entry)?.[1] || null;
}

export function subRepositoryMergeJournal(wiId) {
  if (wiId == null) return [];
  return getDb().prepare(`
    SELECT repository AS path, branch_name AS branch, source_commit AS source,
      target_branch AS target, merged_commit AS mergedCommit, merge_state = 'merged' AS landed, changed_files_json
    FROM work_item_repositories WHERE work_item_id = ?
  `).all(wiId).map(row => ({ ...row, commit: row.mergedCommit, files: JSON.parse(row.changed_files_json) }));
}

// Work-item metadata holding each landing round's nested gate results,
// compact, by repository: a retry after a repository landed restores them as
// evidence without running its checks again.
const SUB_REPOSITORY_GATE_RESULTS_KEY = "sub_repository_gate_results";

function compactNestedResult(result) {
  return {
    ok: result?.ok === true,
    status: result?.status ?? null,
    ...(result?.advisory === true ? { advisory: true } : {}),
    test: { name: String(result?.test?.name || result?.test?.id || "") },
    ...Object.fromEntries(["failure_kind", "signal", "cwd_relative", "repository", "commit", "target_branch", "exit_code"]
      .filter((key) => result?.[key] != null).map((key) => [key, result[key]])),
  };
}

function writeNestedGateResults(wiId, entries, mainRecord = null, mainPending = false) {
  const row = getWorkItem(wiId);
  if (!row) return;
  let metadata;
  try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { metadata = {}; }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) metadata = {};
  const journal = metadata[SUB_REPOSITORY_GATE_RESULTS_KEY] && typeof metadata[SUB_REPOSITORY_GATE_RESULTS_KEY] === "object"
    ? { ...metadata[SUB_REPOSITORY_GATE_RESULTS_KEY] } : {};
  for (const entry of entries) {
    journal[entry.path] = { commit: entry.commit, source: entry.branchHead || null,
      results: (entry.gateResults || []).map(compactNestedResult),
      // The main repository's own results, when it makes no commit of its
      // own: recorded against this repository's commit as main checks. When
      // a main commit is to follow, they wait for it (`main_pending`), and a
      // push offer says so while it has not landed (dc381d3 follow-up F5).
      ...(mainRecord && (mainPending || !entry.pointer) ? { main_check: mainRecord, ...(mainPending ? { main_pending: true, target: entry.target } : {}) } : {}) };
  }
  updateWorkItemMetadata(wiId, { ...metadata, [SUB_REPOSITORY_GATE_RESULTS_KEY]: journal });
}

/** The journaled gate results of the round that landed `commit` in `repository`. */
export function journaledNestedGateResults(wiId, repository, commit) {
  if (wiId == null || !commit) return [];
  const round = readGateResultsJournal(wiId).journal[repository];
  if (!round || round.commit !== commit || !Array.isArray(round.results)) return [];
  return round.results.map((result) => ({ ...result, repository, commit, restored: true }));
}

// A work item's metadata and its landing rounds. A failed read throws: taken
// as "no journal" it let a landing transaction commit with no evidence (7f7a234
// review F5). Metadata that does not parse is a journal with no rounds.
function readGateResultsJournal(wiId) {
  const row = getWorkItem(wiId);
  let metadata;
  try { metadata = JSON.parse(row?.metadata_json || "{}"); } catch { metadata = {}; }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) metadata = {};
  const journal = metadata[SUB_REPOSITORY_GATE_RESULTS_KEY];
  return { metadata, journal: journal && typeof journal === "object" ? journal : {} };
}

/** Whether `older` is an ancestor of `newer` in the repository at `cwd`; a failed check is not. */
function ancestorIn(git, cwd, older, newer) {
  try {
    git(["merge-base", "--is-ancestor", older, newer], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Record a landed repository's journaled gate results as evidence, once per
 * landed commit: at that repository's own commit and target branch, in the
 * transaction that journals it landed. A retry finds the round marked
 * `recorded` and records nothing again; a round landed by a process that died
 * before this ran is recorded by the next attempt. A pass resolves only debt
 * at that repository's ancestors of the commit it passed at.
 */
function recordLandedGateEvidence(wiId, entry, commit, git) {
  const { journal } = readGateResultsJournal(wiId);
  const round = journal[entry.path];
  if (!round || round.commit !== commit || round.recorded || !Array.isArray(round.results)) return;
  const results = round.results.map((result) => ({ ...result, repository: entry.path, commit, target_branch: entry.target }));
  const isAncestor = (older, newer) => ancestorIn(git, entry.primary, older, newer);
  recordCompactMergeGateOutcome({ wiId, mergeHash: commit, targetBranch: entry.target,
    record: compactMergeGateOutcome(mergeGateOutcomeFromResults(results)), strict: true, mainCommitted: false, isAncestor });
  // A merge that changed only nested repositories makes no main commit: the
  // main checks that ran with this commit mounted are evidence of it, a
  // waived failure or a check that could not run included (dc381d3 review F6).
  const main = round.main_check;
  if (main && !round.main_pending && ((main.failures || []).length || (main.passed || []).length)) {
    const against = (item) => ({ ...item, repository: entry.path, commit, target_branch: entry.target, main_check: true });
    recordCompactMergeGateOutcome({ wiId, mergeHash: commit, targetBranch: entry.target, strict: true, mainCommitted: false, isAncestor,
      record: { waived_by_gate: main.waived_by_gate ?? null, failures: (main.failures || []).map(against), passed: (main.passed || []).map(against) } });
  }
  // The records above wrote target_debt: read the metadata again before marking the round.
  const current = readGateResultsJournal(wiId);
  updateWorkItemMetadata(wiId, { ...current.metadata, [SUB_REPOSITORY_GATE_RESULTS_KEY]: {
    ...current.journal, [entry.path]: { ...current.journal[entry.path], recorded: true } } });
}

/**
 * A nested repository's entries of an interrupted merge's compact record
 * (`record`, from its marker) that no landing recorded. A client before
 * dc381d36d kept them only in the marker, recording them after the main
 * commit; one from dc381d36d on recorded them as each repository landed
 * (its journal round `recorded`). Each repository's entries are recorded
 * once, at their own commit and target branch, resolving only debt at that
 * repository's ancestors; its round is then marked recorded. Strict: called
 * inside the settlement's transaction, so a failure rolls it back.
 */
export function recordUnjournaledNestedEvidence(wiId, record, { projectDir, git, targetBranch = null }) {
  const nested = (entry) => !!entry?.repository && /^[0-9a-f]{40}$/i.test(String(entry?.commit || ""));
  const failures = (record?.failures || []).filter(nested);
  const passed = (record?.passed || []).filter(nested);
  const byRound = new Map();
  for (const [kind, entries] of [["failures", failures], ["passed", passed]]) {
    for (const entry of entries) {
      const key = `${entry.repository}\0${entry.commit}`;
      if (!byRound.has(key)) byRound.set(key, { repository: entry.repository, commit: entry.commit, target: entry.target_branch || targetBranch, failures: [], passed: [] });
      byRound.get(key)[kind].push(entry);
    }
  }
  let recorded = 0;
  for (const round of byRound.values()) {
    const { journal } = readGateResultsJournal(wiId);
    const prior = journal[round.repository];
    if (prior?.recorded && prior.commit === round.commit) continue;
    const primary = path.join(projectDir, round.repository);
    recordCompactMergeGateOutcome({ wiId, mergeHash: round.commit, targetBranch: round.target, strict: true, mainCommitted: false,
      record: { waived_by_gate: record.waived_by_gate ?? null, failures: round.failures, passed: round.passed },
      isAncestor: (older, newer) => ancestorIn(git, primary, older, newer) });
    const current = readGateResultsJournal(wiId);
    const was = current.journal[round.repository];
    updateWorkItemMetadata(wiId, { ...current.metadata, [SUB_REPOSITORY_GATE_RESULTS_KEY]: { ...current.journal,
      [round.repository]: was?.commit === round.commit ? { ...was, recorded: true }
        : { commit: round.commit, source: null, results: [], recorded: true } } });
    recorded += round.failures.length + round.passed.length;
  }
  return recorded;
}

function recordMergeJournal(wiId, entries, { gateResults = [], landedEvidence = null, mainRecord = null, mainPending = false } = {}) {
  const db = getDb();
  const save = db.prepare(`
    INSERT INTO work_item_repositories
      (work_item_id, repository, branch_name, source_commit, target_branch, merge_base, merge_state, merged_commit, changed_files_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_item_id, repository, branch_name) DO UPDATE SET
      source_commit = excluded.source_commit, target_branch = excluded.target_branch,
      merge_base = excluded.merge_base, merge_state = excluded.merge_state,
      merged_commit = excluded.merged_commit, changed_files_json = excluded.changed_files_json
  `);
  db.transaction(() => {
    for (const entry of entries) {
      save.run(wiId, entry.path, entry.branch, entry.source, entry.target, entry.base,
        entry.landed ? "merged" : "prepared", entry.commit, JSON.stringify(entry.files));
    }
    if (gateResults.length > 0) writeNestedGateResults(wiId, gateResults, mainRecord, mainPending);
    if (landedEvidence) recordLandedGateEvidence(wiId, landedEvidence.entry, landedEvidence.commit, landedEvidence.git);
  }).immediate();
}

/**
 * Journal rows of `repository` still `prepared` whose squash is in its
 * history: a landing whose transaction failed after the fast-forward (the
 * journal and its evidence commit together, after Git moved). Each is marked
 * landed and its journaled evidence recorded, in one transaction per row. A
 * row that still cannot be recorded is `pending`; one whose commit Git says
 * is not there (exit 1) never landed and is left alone. A lookup that gets
 * no answer, or a journal that cannot be read, is `pending` too: taken as
 * "never landed" it let a later landing offer the commit with no warning
 * (dc381d3 follow-up F3).
 * @returns {{ reconciled: string[], pending: Array<{ work_item_id: number, commit: string, error: string }> }}
 */
export function reconcileLandedSubRepositoryRows(repository, { primary, git }) {
  const result = { reconciled: [], pending: [] };
  let rows = [];
  try {
    rows = getDb().prepare(`
      SELECT work_item_id, repository, branch_name, source_commit, target_branch, merge_base, merged_commit, changed_files_json
      FROM work_item_repositories WHERE repository = ? AND merge_state = 'prepared' AND merged_commit IS NOT NULL
    `).all(repository);
  } catch (error) {
    result.pending.push({ work_item_id: null, commit: null, error: `the landing journal could not be read: ${String(error?.message || error).split("\n")[0]}` });
    return result;
  }
  // Each commit is asked about once per collection, however many rows name
  // it (dc381d3 follow-up review: fifty rows on one squash made fifty
  // lookups). Only for this collection: a clone that later fetches the
  // history it lacked answers again (7f7a234 review). A lookup that got no
  // answer is not kept.
  let head = null;
  const answers = new Map();
  for (const row of rows) {
    if (!/^[0-9a-f]{40}$/i.test(String(row.merged_commit || ""))) continue;
    let landed = false;
    try {
      head ||= String(git(["rev-parse", "HEAD"], primary) || "").trim();
      if (!answers.has(row.merged_commit)) {
        answers.set(row.merged_commit, hasCommit(git, primary, row.merged_commit) && isAncestor(git, primary, row.merged_commit, head));
      }
      landed = answers.get(row.merged_commit);
    } catch (error) {
      result.pending.push({ work_item_id: Number(row.work_item_id), commit: row.merged_commit,
        error: `whether it landed could not be checked: ${String(error?.message || error).split("\n")[0]}` });
      continue;
    }
    if (!landed) continue;
    let files = [];
    try { files = JSON.parse(row.changed_files_json || "[]"); } catch { files = []; }
    const journalEntry = { path: row.repository, branch: row.branch_name, source: row.source_commit, target: row.target_branch,
      base: row.merge_base, commit: row.merged_commit, landed: true, files };
    try {
      recordMergeJournal(row.work_item_id, [journalEntry], { landedEvidence: { entry: { path: row.repository, target: row.target_branch, primary },
        commit: row.merged_commit, git } });
      result.reconciled.push(row.merged_commit);
    } catch (error) {
      result.pending.push({ work_item_id: Number(row.work_item_id), commit: row.merged_commit, error: String(error?.message || error).split("\n")[0] });
    }
  }
  return result;
}

/**
 * A work item's main commit landed and recorded its main checks: its nested
 * rounds no longer wait for it, and no longer carry those results, which a
 * later replay of the round would record a second time at the library.
 *
 * `record` is the compact gate outcome of the attempt whose main commit
 * landed: the merge's own, or its marker's in an interrupted merge's
 * settlement. Each main check it passed is also recorded, as a main check
 * against the library, at the revision of each pending library its checks
 * mounted (`record.mounted`): the result and the revision it is evidence of,
 * not a journaled round's from an earlier attempt (7f7a234 review F1). It
 * resolves the library's main-check debt at that revision's ancestors, which
 * a pass at the main commit never matched (dc381d3 follow-up F6). A record
 * naming no mounts records nothing at the library. A failure stays at the
 * main commit only. `strict` (inside a settlement's transaction) lets a
 * failed record throw.
 */
export function settleMainPendingRounds(wiId, { record = null, projectDir = null, git = null, strict = false } = {}) {
  const { journal } = readGateResultsJournal(wiId);
  const pending = Object.keys(journal).filter((repository) => journal[repository]?.main_pending);
  if (!pending.length) return;
  const passed = (record?.passed || []).filter((item) => item?.command && !item.repository);
  const mounted = new Map((Array.isArray(record?.mounted) ? record.mounted : []).map((entry) => [entry?.path, entry?.commit]));
  for (const repository of pending) {
    const tested = mounted.get(repository);
    if (!passed.length || !projectDir || !git || !/^[0-9a-f]{40}$/iu.test(String(tested || ""))) continue;
    const primary = path.join(projectDir, repository);
    const target = journal[repository].target || null;
    recordCompactMergeGateOutcome({ wiId, mergeHash: tested, targetBranch: target, strict, mainCommitted: false,
      isAncestor: (older, newer) => ancestorIn(git, primary, older, newer),
      record: { waived_by_gate: null, failures: [],
        passed: passed.map((item) => ({ ...item, repository, commit: tested, target_branch: target, main_check: true })) } });
  }
  // The records above wrote target_debt: read the metadata again.
  const current = readGateResultsJournal(wiId);
  const settled = { ...current.journal };
  for (const repository of pending) {
    const { main_pending: _settled, main_check: _recorded, target: _target, ...round } = settled[repository];
    settled[repository] = round;
  }
  updateWorkItemMetadata(wiId, { ...current.metadata, [SUB_REPOSITORY_GATE_RESULTS_KEY]: settled });
}

/**
 * Landed squashes whose work item's main commit has not landed, or landed
 * without its evidence settling yet, where a main check that ran with them
 * did not pass: those results are recorded only with that commit's
 * settlement, which clears the round's pending flag. The work item's merge
 * state is not consulted: a merge whose settlement failed is marked merged
 * while its evidence is still owed (7f7a234 review F2). Each names the commit and the main checks that did not
 * pass. One read for every repository, by repository path (7f7a234 review:
 * one scan per nested repository).
 * @returns {Map<string, Array<{ work_item_id: number, commit: string, failed: string[] }>>}
 */
export function partialLandings() {
  const rows = getDb().prepare(`SELECT id, metadata_json FROM work_items WHERE metadata_json LIKE '%"main_pending":true%'`).all();
  const byRepository = new Map();
  for (const row of rows) {
    let journal = null;
    try { journal = JSON.parse(row.metadata_json || "{}")?.[SUB_REPOSITORY_GATE_RESULTS_KEY] || null; } catch { journal = null; }
    for (const [repository, round] of Object.entries(journal && typeof journal === "object" ? journal : {})) {
      if (!round?.main_pending || !/^[0-9a-f]{40}$/iu.test(String(round.commit || ""))) continue;
      const failed = [...new Set((round.main_check?.failures || []).map((failure) => failure?.command).filter(Boolean))];
      if (!failed.length) continue;
      if (!byRepository.has(repository)) byRepository.set(repository, []);
      byRepository.get(repository).push({ work_item_id: Number(row.id), commit: round.commit, failed });
    }
  }
  return byRepository;
}

/**
 * Close a landed record once its branch is deleted. The row stays, so the push
 * offer still knows the commit is Posse's, but under a name no live branch
 * has: a later branch of the same name starts a new record.
 */
export function archiveSubRepositoryMerge(wiId, repository, branch) {
  getDb().prepare(`
    UPDATE OR REPLACE work_item_repositories SET branch_name = 'merged:' || merged_commit
    WHERE work_item_id = ? AND repository = ? AND branch_name = ? AND merge_state = 'merged'
  `).run(wiId, repository, branch);
}

/** The newest commits Posse landed in one sub-repository, across work items. */
export function landedSubRepositoryCommits(repository, limit = 50) {
  return getDb().prepare(`
    SELECT merged_commit FROM work_item_repositories
    WHERE repository = ? AND merge_state = 'merged' ORDER BY rowid DESC LIMIT ?
  `).all(repository, limit).map(row => row.merged_commit);
}

function assertCleanPrimary(git, primary, repository) {
  for (const state of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
    if (fs.existsSync(path.resolve(primary, git(["rev-parse", "--git-path", state], primary)))) {
      throw new Error(`Sub-repository ${repository} has a Git operation in progress (${state})`);
    }
  }
  if (git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], primary)) {
    throw Object.assign(new Error(`Sub-repository ${repository} has uncommitted changes in its primary checkout`), { dirty: true });
  }
}

export function inspectSubRepositoryMerge({ git, projectDir, sourceWorktree, branch, targetBranch, wiId, jobs }) {
  const repositories = listSubRepositories(projectDir, git);
  const journal = subRepositoryMergeJournal(wiId).filter(entry => entry.branch === branch);
  const required = new Set([...jobs.map(job => parseJobPayload(job).repository), ...journal.map(entry => entry.path)].filter(Boolean));
  const entries = [];
  const prefix = gitProjectPrefix(git, projectDir);
  for (const repository of repositories) {
    const primary = path.join(projectDir, repository.path);
    if (!isSubRepositoryCheckout(projectDir, repository.path)) continue;
    required.delete(repository.path);
    const branchHead = optionalGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], primary);
    const prior = journal.find(entry => entry.path === repository.path);
    const targetHead = git(["rev-parse", "HEAD"], primary);
    const target = git(["branch", "--show-current"], primary);
    const priorCommit = prior && optionalGit(git, ["rev-parse", "--verify", "--quiet", `${prior.commit}^{commit}`], primary);
    const priorLanded = priorCommit && target === prior.target && isAncestor(git, primary, priorCommit, targetHead);
    if (prior?.landed && !priorLanded) throw new Error(`Sub-repository ${repository.path} no longer contains its previously landed commit ${prior.commit}`);
    // Work added to the branch after its squash landed is a new round: only
    // the commits past the landed source are applied to the target.
    const resumeFrom = priorLanded && branchHead && prior.source && prior.source !== branchHead
      && isAncestor(git, primary, prior.source, branchHead) ? prior.source : null;
    const landed = priorLanded && !resumeFrom;
    const active = landed || (branchHead && !isAncestor(git, primary, branchHead, targetHead));
    const relative = `${prefix}${repository.path}`;
    const pointer = POINTER_SUB_REPOSITORY_KINDS.has(repository.kind);
    const mount = sourceWorktree && path.join(sourceWorktree, relative);
    if (active) {
      if (!target || target === branch) throw new Error(`Sub-repository ${repository.path} needs its target branch checked out`);
      if (landed && branchHead && prior.source !== branchHead) {
        throw new Error(`Sub-repository ${repository.path} work-item branch moved after its squash landed`);
      }
      assertCleanPrimary(git, primary, repository.path);
      if (mount && fs.existsSync(path.join(mount, ".git"))
        && git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], mount)) {
        throw Object.assign(new Error(`Sub-repository ${repository.path} work-item checkout has uncommitted changes`), { dirty: true });
      }
      if (pointer) {
        const targetPointer = pointerAt(git, projectDir, `refs/heads/${targetBranch}`, relative);
        const sourcePointer = pointerAt(git, projectDir, `refs/heads/${branch}`, relative);
        if (!targetPointer || !sourcePointer) throw new Error(`Sub-repository ${repository.path} must be a gitlink in both merge branches`);
        if (!isAncestor(git, primary, targetPointer, targetHead)) {
          throw new Error(`Sub-repository ${repository.path} target branch ${target} does not contain the main target's gitlink ${targetPointer}`);
        }
        if (!landed && !isAncestor(git, primary, sourcePointer, branchHead)
          && !isAncestor(git, primary, sourcePointer, targetHead)) {
          throw new Error(`Sub-repository ${repository.path} merge branches do not contain the source gitlink ${sourcePointer}`);
        }
      }
    }
    entries.push({ ...repository, primary, relative, pointer, active: !!active, target, targetHead, branchHead, mount, resumeFrom,
      landed: !!landed, commit: landed ? targetHead : null, landedCommit: landed ? prior.commit : null, files: landed ? prior.files : [],
      // Landed by an earlier attempt: what its gate recorded is this merge's
      // evidence too, and its checks are not run again.
      ...(landed ? { gateResults: journaledNestedGateResults(wiId, repository.path, prior.commit) } : {}) });
  }
  if (required.size) throw new Error(`Missing sub-repository checkout: ${[...required].join(", ")}`);
  return entries;
}

/** The heads a sub-repository merge outcome depends on, per repository with work. */
export function subRepositoryMergeHeads(entries) {
  return entries.filter(entry => entry.active)
    .map(entry => ({ path: entry.path, branch_head: entry.branchHead || null, target_head: entry.targetHead }));
}

/** Whether every recorded sub-repository still has the heads a failed merge saw. */
export function subRepositoryMergeHeadsUnchanged(git, projectDir, branch, recorded) {
  return (Array.isArray(recorded) ? recorded : []).every((entry) => {
    try {
      const primary = path.join(projectDir, entry.path);
      return isSubRepositoryCheckout(projectDir, entry.path)
        && (optionalGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], primary) || null) === (entry.branch_head || null)
        && git(["rev-parse", "HEAD"], primary) === entry.target_head;
    } catch {
      return false;
    }
  });
}

const SUB_REPOSITORY_PREPARED_KEY = "sub_repository_prepared";

/**
 * The library squash an earlier attempt prepared for the same inputs: same
 * tree, on the same target head, with the same subject, and still in the
 * object store. `commit-tree` stamps the time, so squashing again makes a
 * new commit, a new gitlink and a new main tree, and a main-check waiver
 * given for the first never covered the retry (dc381d3 review F5). Reusing
 * the prepared commit keeps the candidate the one reviewed.
 */
function reusablePreparedCommit(git, wiId, entry, tree, subject) {
  if (wiId == null) return null;
  let prior;
  try { prior = JSON.parse(getWorkItem(wiId)?.metadata_json || "{}")?.[SUB_REPOSITORY_PREPARED_KEY]?.[entry.path]; } catch { return null; }
  if (!prior || prior.tree !== tree || prior.parent !== entry.targetHead || !/^[0-9a-f]{40}$/i.test(String(prior.commit || ""))) return null;
  try {
    const [found = "", parents = "", ...message] = String(git(["log", "-1", "--format=%T%n%P%n%s", prior.commit], entry.primary) || "").split("\n");
    return found.trim() === tree && parents.trim() === entry.targetHead && message.join("\n").trim() === subject ? prior.commit : null;
  } catch {
    return null;
  }
}

function notePreparedCommit(wiId, entry, tree) {
  if (wiId == null) return;
  const row = getWorkItem(wiId);
  if (!row) return;
  let metadata;
  try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { metadata = {}; }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) metadata = {};
  const prepared = metadata[SUB_REPOSITORY_PREPARED_KEY] && typeof metadata[SUB_REPOSITORY_PREPARED_KEY] === "object"
    ? metadata[SUB_REPOSITORY_PREPARED_KEY] : {};
  const current = prepared[entry.path];
  if (current?.commit === entry.commit && current.tree === tree && current.parent === entry.targetHead) return;
  updateWorkItemMetadata(wiId, { ...metadata, [SUB_REPOSITORY_PREPARED_KEY]: { ...prepared,
    [entry.path]: { commit: entry.commit, tree, parent: entry.targetHead } } });
}

function withDetachedWorktree(git, primary, checkout, commit, use) {
  git(["worktree", "add", "--detach", checkout, commit], primary);
  try { return use(); }
  finally { git(["worktree", "remove", "--force", checkout], primary); }
}

export function prepareSubRepositorySquashes({ git, entries, branch, jobs, wiId, deadlineMs, checkCollisions, run }) {
  for (const entry of entries) {
    if (!entry.active || entry.landed) continue;
    entry.gateResults = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "posse-sub-repository-merge-"));
    const checkout = path.join(root, "candidate");
    try {
      withDetachedWorktree(git, entry.primary, checkout, entry.targetHead, () => {
        try {
          if (entry.resumeFrom) git(["cherry-pick", "--no-commit", `${entry.resumeFrom}..${entry.branchHead}`], checkout);
          else git(["merge", "--squash", entry.branchHead], checkout);
        } catch (error) {
          // A content conflict depends only on the two heads: the caller
          // records it so the same merge is not attempted again unchanged.
          const files = gitNameList(git, checkout, ["diff", "--name-only", "--diff-filter=U", "--ignore-submodules=none"]);
          if (files.length) error.subRepositoryConflict = { path: entry.path, files: files.map(file => `${entry.path}/${file}`) };
          throw error;
        }
        const blocked = filterPosseRuntimePaths(gitNameList(git, checkout, ["ls-files"]));
        if (blocked.length) throw new Error(`Candidate tracks reserved paths: ${blocked.join(", ")}`);
        const tree = git(["write-tree"], checkout);
        // Whether there is anything to land is the two trees' to say: a diff
        // can be set not to mention gitlinks, and a library whose only change
        // was one was recorded as landed without it (a19aa6899 review D12).
        const files = [...treeChanges(git, checkout, git(["rev-parse", `${entry.targetHead}^{tree}`], checkout), tree).keys()];
        checkCollisions?.(entry.primary, entry.targetHead, tree);
        const repositoryJobs = jobs.filter(job => parseJobPayload(job).repository === entry.path);
        const ran = withTemporaryMergeCandidateCheckout({
          cwd: checkout, git, dependencySources: [entry.primary, entry.mount],
        }, candidate => {
          const options = { cwd: entry.primary, jobs: repositoryJobs, git, candidate, deadlineMs, run };
          return runDeclaredMergeCandidateChecks(options);
        });
        // Each result names its repository, so the same command here and in
        // the main repository stays two checks in the merge evidence.
        const checks = ran && { ...ran, results: (ran.results || []).map(result => ({ ...result, repository: entry.path })) };
        entry.files = files;
        // No declared command, registered test or typecheck applies: nothing to verify.
        if (checks && !checks.ok) {
          const failure = checks.results.find(result => !result.ok);
          const error = new Error(`Sub-repository ${entry.path} failed ${failure?.test?.name || "merge verification"}: ${mergeCheckFailureSummary(failure)}`);
          error.code = "POSSE_MERGE_CANDIDATE_TEST_FAILED";
          error.integrationGate = boundMergeGateEvidence(stampMergeGateDecision({ ...checks, candidate_tree: tree, target_head: entry.targetHead }));
          throw error;
        }
        // Nothing here blocked, but what ran (a pass, a check that could not
        // run, timed out or was killed) is evidence of this merge: the main
        // gate records it with its own results instead of running it again.
        const subject = `Squash merge ${branch} into ${entry.target}`;
        entry.commit = files.length
          ? reusablePreparedCommit(git, wiId, entry, tree, subject) || git(["commit-tree", tree, "-p", entry.targetHead, "-m", subject], entry.primary)
          : entry.targetHead;
        if (files.length) notePreparedCommit(wiId, entry, tree);
        // Each result belongs to the commit it verified, in its repository:
        // it is recorded, warned about and resolved there, whether or not the
        // main repository commits (merge-gate-outcome-record.js).
        entry.gateResults = (checks?.results || []).map((result) => ({ ...result, commit: entry.commit, target_branch: entry.target }));
      });
    } catch (error) {
      error.message = `Sub-repository ${entry.path}: ${error.message}`;
      throw error;
    } finally {
      fs.rmdirSync(root);
    }
  }
}

export function assertSubRepositoryPathsPreserved(git, cwd, entries, revision = null) {
  for (const entry of entries) {
    const pathspec = topLiteralPathspec(entry.relative);
    const tracked = revision
      ? git(["ls-tree", "--full-tree", "-r", revision, "--", pathspec], cwd)
      : git(["ls-files", "--stage", "--full-name", "--", pathspec], cwd);
    if (entry.pointer ? !/^160000 [^\n]+$/u.test(tracked) : !!tracked) {
      throw new Error(`Main merge would replace the nested checkout at ${entry.path}`);
    }
    if (!revision || entry.pointer) continue;
    // A file or symlink at an ancestor can also replace an ignored or
    // untracked nested checkout, even when its own path has no tree entry.
    const components = entry.relative.split("/");
    for (let count = 1; count < components.length; count += 1) {
      const ancestor = components.slice(0, count).join("/");
      const record = git(["ls-tree", "--full-tree", revision, "--", topLiteralPathspec(ancestor)], cwd);
      if (record && !record.startsWith("040000 tree ")) {
        throw new Error(`Main merge would replace an ancestor of the nested checkout at ${entry.path}`);
      }
    }
  }
}

/**
 * What a candidate gate tested in each nested checkout the main tree does not
 * record: the tree mounted there and that repository's target head, by path.
 * A gitlink's commit is part of the main tree already. A waiver binds to
 * these too (merge-test-waiver.js), so a retry whose library changed needs a
 * fresh decision. Trees, not commits: a retry squashes the same library tree
 * into a new commit.
 */
export function mountedSubRepositoryInputs(git, entries) {
  return entries.filter((entry) => !entry.pointer).map((entry) => {
    const commit = entry.active ? entry.commit : entry.targetHead;
    return { path: entry.path, tree: commit ? git(["rev-parse", `${commit}^{tree}`], entry.primary) : null, target_head: entry.targetHead || null };
  }).sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

export function mountSubRepositoryCandidates(git, entries, { checkout, revision, isCandidate }) {
  const mounted = [];
  const unmount = () => {
    for (const { entry, folder } of mounted.slice().reverse()) git(["worktree", "remove", "--force", folder], entry.primary);
  };
  try {
    for (const entry of entries) {
      const folder = path.join(checkout, entry.path);
      const commit = entry.pointer ? pointerAt(git, checkout, revision, entry.relative)
        : isCandidate && entry.active ? entry.commit : entry.targetHead;
      if (!commit) continue;
      fs.mkdirSync(path.dirname(folder), { recursive: true });
      git(["worktree", "add", "--detach", folder, commit], entry.primary);
      mounted.push({ entry, folder });
      for (const directory of ["node_modules", "vendor"]) {
        const source = [entry.mount, entry.primary].filter(Boolean).map(owner => path.join(owner, directory))
          .find(candidate => fs.existsSync(candidate));
        const destination = path.join(folder, directory);
        if (source && !fs.existsSync(destination)) {
          fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir");
        }
      }
    }
    return unmount;
  } catch (error) {
    unmount();
    throw error;
  }
}

// The verified squash on the library's own target branch, that ref exactly,
// and on record as landed only once the ref holds it (a19aa6899 review D2).
function landVerifiedCommit(git, entry, branch, wiId) {
  let landed;
  try {
    landed = landOnCheckedOutBranch(git, entry.primary, { branch: entry.target, parent: entry.targetHead, commit: entry.commit,
      message: `merge ${branch}: Fast-forward` });
    if (!isAncestor(git, entry.primary, entry.commit, `refs/heads/${entry.target}`)) {
      throw new Error(`${entry.target} no longer holds the squash ${entry.commit.slice(0, 12)} just merged into it`);
    }
  } catch (error) {
    error.message = `Sub-repository ${entry.path}: ${error.message}`;
    throw error;
  }
  if (landed.left) {
    logEvent({ work_item_id: wiId ?? null, event_type: EVENT_TYPES.GIT_MERGE, actor_type: EVENT_ACTORS.SYSTEM,
      message: `Merged ${branch} into ${entry.target} of ${entry.path}, but its checkout left ${entry.target} meanwhile: ${landed.left}`,
      event_json: JSON.stringify({ branch, repository: entry.path, target: entry.target, merge_hash: entry.commit, error: landed.left }) });
  }
  // As the fast-forward merge ran it; Git ignores how that hook ends.
  try { runCommitHook(git, entry.primary, "post-merge", ["0"]); } catch { /* the merge stands */ }
}

/**
 * Land each verified nested squash, journaling the gate results first and
 * each landing with its evidence. `mainEvidence` is the main repository's
 * compact gate outcome. When the main repository makes no commit of its own
 * it is journaled with each landing ignored clone and recorded against that
 * commit as main checks (a gitlink's change always makes a main commit).
 * When a main commit is to follow (`mainCommitPending`), it is journaled as
 * pending: the main commit records it, and until then a push offer of the
 * landed library says its main checks are not recorded.
 */
export function landSubRepositorySquashes({ git, entries, branch, wiId, withWorktreeLock, mainEvidence = null, mainCommitPending = false, checkCollisions = null }) {
  const active = entries.filter(entry => entry.active);
  if (!active.length) return;
  const journal = active.map(entry => ({ path: entry.path, branch, source: entry.branchHead, target: entry.target, base: entry.targetHead, commit: entry.landedCommit || entry.commit, landed: entry.landed, files: entry.files || [] }));
  const verify = entry => {
    assertCleanPrimary(git, entry.primary, entry.path);
    if (git(["branch", "--show-current"], entry.primary) !== entry.target
      || git(["rev-parse", "HEAD"], entry.primary) !== entry.targetHead
      || (entry.branchHead && git(["rev-parse", `refs/heads/${branch}`], entry.primary) !== entry.branchHead)) {
      throw new Error(`Sub-repository ${entry.path} moved during merge verification; retry the merge`);
    }
  };
  active.forEach(verify);
  // The gate results are journaled with the commits before anything lands.
  const mainOnly = (items) => (items || []).filter((item) => !item?.repository);
  const mainRecord = mainEvidence ? { waived_by_gate: mainEvidence.waived_by_gate ?? null,
    failures: mainOnly(mainEvidence.failures), passed: mainOnly(mainEvidence.passed) } : null;
  // A main commit to follow records its own results; the landings wait for
  // it only when there are results to wait for.
  const pendingRecord = mainRecord && (mainRecord.failures.length || mainRecord.passed.length) ? mainRecord : null;
  recordMergeJournal(wiId, journal, { gateResults: active.filter((entry) => !entry.landed),
    mainRecord: mainCommitPending ? pendingRecord : mainRecord, mainPending: mainCommitPending });
  for (const [index, entry] of active.entries()) {
    withWorktreeLock(entry.primary, entry.primary, () => {
      verify(entry);
      if (!entry.landed) {
        if (entry.commit !== entry.targetHead) {
          checkCollisions?.(entry.primary, entry.targetHead, entry.commit);
          landVerifiedCommit(git, entry, branch, wiId);
        }
        entry.landed = true;
        journal[index].landed = true;
      }
      // The landed row and its evidence commit together: a library that
      // landed warns at push even if the main commit then fails.
      recordMergeJournal(wiId, [journal[index]], { landedEvidence: { entry, commit: journal[index].commit, git } });
    });
  }
}
