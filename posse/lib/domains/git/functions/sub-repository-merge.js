import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { POINTER_SUB_REPOSITORY_KINDS } from "../../../catalog/sub-repository.js";
import { filterPosseRuntimePaths } from "../../runtime/functions/ignore.js";
import { parseJobPayload } from "../../queue/functions/payload.js";
import { getDb } from "../../../shared/storage/functions/index.js";
import { mergeCandidateRegisteredTests, runRegisteredTestsForMergeCandidate } from "../../../shared/tools/functions/toolkit/registered-tests.js";
import { appendRequiredMergeTypechecks, runDeclaredMergeCandidateChecks, withTemporaryMergeCandidateCheckout } from "./merge-candidate-checks.js";
import { boundMergeGateEvidence, mergeCheckFailureSummary } from "./merge-failure-diagnostics.js";
import { gitNameList, gitProjectPrefix, topLiteralPathspec } from "./project-paths.js";
import { isSubRepositoryCheckout, listSubRepositories } from "./sub-repositories.js";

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

function recordMergeJournal(wiId, entries) {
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
  }).immediate();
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
        const targetPointer = pointerAt(git, projectDir, targetBranch, relative);
        const sourcePointer = pointerAt(git, projectDir, branch, relative);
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
      landed: !!landed, commit: landed ? targetHead : null, landedCommit: landed ? prior.commit : null, files: landed ? prior.files : [] });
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

function withDetachedWorktree(git, primary, checkout, commit, use) {
  git(["worktree", "add", "--detach", checkout, commit], primary);
  try { return use(); }
  finally { git(["worktree", "remove", "--force", checkout], primary); }
}

export function prepareSubRepositorySquashes({ git, entries, branch, jobs, wiId, deadlineMs, checkCollisions, run }) {
  for (const entry of entries) {
    if (!entry.active || entry.landed) continue;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "posse-sub-repository-merge-"));
    const checkout = path.join(root, "candidate");
    try {
      withDetachedWorktree(git, entry.primary, checkout, entry.targetHead, () => {
        checkCollisions?.(entry.primary, entry.branchHead);
        try {
          if (entry.resumeFrom) git(["cherry-pick", "--no-commit", `${entry.resumeFrom}..${entry.branchHead}`], checkout);
          else git(["merge", "--squash", entry.branchHead], checkout);
        } catch (error) {
          // A content conflict depends only on the two heads: the caller
          // records it so the same merge is not attempted again unchanged.
          const files = gitNameList(git, checkout, ["diff", "--name-only", "--diff-filter=U"]);
          if (files.length) error.subRepositoryConflict = { path: entry.path, files: files.map(file => `${entry.path}/${file}`) };
          throw error;
        }
        const files = gitNameList(git, checkout, ["diff", "--cached", "--name-only"]);
        const blocked = filterPosseRuntimePaths(gitNameList(git, checkout, ["ls-files"]));
        if (blocked.length) throw new Error(`Candidate tracks reserved paths: ${blocked.join(", ")}`);
        const tree = git(["write-tree"], checkout);
        const repositoryJobs = jobs.filter(job => parseJobPayload(job).repository === entry.path);
        const indexed = !!testRunner.sync("status", entry.primary);
        const registered = indexed ? { tests: [] } : mergeCandidateRegisteredTests({ cwd: entry.primary, workItemId: wiId, scopeFiles: files, repository: entry.path });
        const checks = withTemporaryMergeCandidateCheckout({
          cwd: checkout, git, dependencySources: [entry.primary, entry.mount],
        }, candidate => {
          const options = { cwd: entry.primary, jobs: repositoryJobs, git, candidate, indexed, scopeFiles: files, deadlineMs, run };
          if (!registered.tests.length) return runDeclaredMergeCandidateChecks(options);
          const results = runRegisteredTestsForMergeCandidate({
            cwd: candidate.checkout, workItemId: wiId, scopeFiles: files, selection: registered,
            beforeEachTest: candidate.reset, deadlineMs, actor: { role: "assessor_handoff", workItemId: wiId },
          });
          return appendRequiredMergeTypechecks(results, options);
        });
        entry.files = files;
        // No declared command, registered test or typecheck applies: nothing to verify.
        if (checks && !checks.ok) {
          const failure = checks.results.find(result => !result.ok);
          const error = new Error(`Sub-repository ${entry.path} failed ${failure?.test?.name || "merge verification"}: ${mergeCheckFailureSummary(failure)}`);
          error.code = "POSSE_MERGE_CANDIDATE_TEST_FAILED";
          error.integrationGate = boundMergeGateEvidence({ ...checks, candidate_tree: tree, target_head: entry.targetHead });
          throw error;
        }
        entry.commit = files.length ? git(["commit-tree", tree, "-p", entry.targetHead,
          "-m", `Squash merge ${branch} into ${entry.target}`], entry.primary) : entry.targetHead;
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

export function stageSubRepositoryPointers(git, cwd, entries) {
  for (const entry of entries) {
    if (!entry.active || !entry.pointer) continue;
    const stages = git(["ls-files", "--stage", "--full-name", "--", topLiteralPathspec(entry.relative)], cwd).split("\n").filter(Boolean);
    if (!stages.length || stages.some(stage => !stage.startsWith("160000 "))) {
      throw new Error(`Main merge would replace the gitlink at ${entry.path}`);
    }
    git(["update-index", "--cacheinfo", `160000,${entry.commit},${entry.relative}`], git(["rev-parse", "--show-toplevel"], cwd));
  }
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

export function landSubRepositorySquashes({ git, entries, branch, wiId, withWorktreeLock }) {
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
  recordMergeJournal(wiId, journal);
  for (const [index, entry] of active.entries()) {
    withWorktreeLock(entry.primary, entry.primary, () => {
      verify(entry);
      if (entry.landed) return;
      if (entry.commit !== entry.targetHead) git(["merge", "--ff-only", entry.commit], entry.primary);
      entry.landed = true;
      journal[index].landed = true;
      recordMergeJournal(wiId, [journal[index]]);
    });
  }
}
