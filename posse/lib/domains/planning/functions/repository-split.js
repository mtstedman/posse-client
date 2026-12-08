// lib/domains/planning/functions/repository-split.js
//
// Each dev job works in exactly one repository: the main repository or one
// sub-repository nested in the project (git/functions/sub-repositories.js).
// A planner task whose scope spans repositories is split here, one piece per
// repository, instead of being sent back to the planner: a bounce costs a
// whole planner turn, the split costs nothing. Sub-repository pieces run first
// and the main repository's piece depends on them, because the main
// repository is the one that consumes its sub-repositories.

import path from "node:path";

import { MAIN_REPOSITORY } from "../../../catalog/sub-repository.js";
import { normalizeRepositoryPath, repositoryForPath } from "../../git/functions/sub-repositories.js";
import { translateDependenciesForSplit } from "./task-splitting.js";

export const REPOSITORY_SCOPE_FIELDS = Object.freeze(["files_to_modify", "files_to_create", "files_to_delete", "create_roots"]);
// Job types whose scope writes repository files.
const REPOSITORY_WRITING_JOB_TYPES = new Set(["dev", "artificer"]);

function repositoryLabel(repository) {
  return repository === MAIN_REPOSITORY ? "the main repository" : `the ${repository} repository`;
}

// Scope entries grouped by repository, in first-seen order per field. An
// absolute entry (an artifact output root) stays with the main repository.
function scopeByRepository(task, subRepositories) {
  const byRepository = new Map();
  for (const field of REPOSITORY_SCOPE_FIELDS) {
    for (const value of Array.isArray(task[field]) ? task[field] : []) {
      if (typeof value !== "string" || !value.trim()) continue;
      const repository = path.isAbsolute(value) ? MAIN_REPOSITORY : repositoryForPath(subRepositories, value);
      if (!byRepository.has(repository)) byRepository.set(repository, {});
      const scope = byRepository.get(repository);
      (scope[field] ||= []).push(value);
    }
  }
  return byRepository;
}

function splitPiece(task, repository, scope, otherRepositories) {
  const piece = { ...task, repository, _repository_split_done: true };
  for (const field of REPOSITORY_SCOPE_FIELDS) {
    if (field in task || scope[field]) piece[field] = scope[field] || [];
  }
  piece.title = `${task.title} [${repository === MAIN_REPOSITORY ? "main repository" : repository}]`.slice(0, 120);
  piece.task_spec = [
    task.task_spec || task.instructions || "",
    `Repository split: this task's files span more than one repository and each dev job works in one. This part changes only files in ${repositoryLabel(repository)}; the part for ${otherRepositories.map(repositoryLabel).join(" and ")} is a separate task.`,
  ].filter(Boolean).join("\n\n");
  return piece;
}

/**
 * A project-relative path as its dev job sees it inside `repository`, or null
 * when the path is not in that repository. The repository's own folder is its
 * root ("."). Absolute paths (artifact roots) are returned unchanged.
 *
 * @param {string} repository
 * @param {string} value
 */
export function repositoryRelativePath(repository, value) {
  if (typeof value !== "string" || !value.trim()) return null;
  if (!repository || path.isAbsolute(value)) return value;
  const normalized = normalizeRepositoryPath(value);
  if (normalized === repository) return ".";
  return normalized.startsWith(`${repository}/`) ? normalized.slice(repository.length + 1) : null;
}

/**
 * The scope fields a sub-repository task's payload carries: relative to its
 * repository, where its dev job's tools, commit, and assessment run. Locks
 * map them back to project paths (shared/scope/functions/repository-scope.js).
 * A main-repository task's fields are returned as they are.
 *
 * @param {object} task
 */
export function repositoryPayloadScope(task) {
  const repository = normalizeRepositoryPath(task?.repository);
  const scope = {};
  for (const field of [...REPOSITORY_SCOPE_FIELDS, "must_modify"]) {
    if (!Array.isArray(task?.[field])) continue;
    scope[field] = repository
      ? task[field].map((value) => repositoryRelativePath(repository, value)).filter((value) => value !== null)
      : task[field];
  }
  return scope;
}

/**
 * The planner's tests_to_run for a sub-repository task, relative to its
 * repository. A planner may name them from the project ("lib/test/a.test.js")
 * or from the repository ("test/a.test.js"); a path into another repository
 * cannot run there and is dropped.
 *
 * @param {string} repository
 * @param {string[]} tests
 * @param {Array<{ path: string }>} subRepositories
 */
export function repositoryRelativeTests(repository, tests, subRepositories) {
  if (!repository || !Array.isArray(tests)) return tests;
  return tests.flatMap((value) => {
    const relative = repositoryRelativePath(repository, value);
    if (relative !== null && relative !== ".") return [relative];
    return repositoryForPath(subRepositories, value) === MAIN_REPOSITORY && !path.isAbsolute(String(value)) ? [value] : [];
  });
}

/**
 * A sub-repository task's spec with the line its dev job needs: where it
 * runs and what its paths are relative to. A main-repository task's spec is
 * returned as it is, so it carries no extra text.
 *
 * @param {string} repository
 * @param {string} taskSpec
 */
export function withRepositoryNote(repository, taskSpec) {
  const normalized = normalizeRepositoryPath(repository);
  if (!normalized) return taskSpec;
  const note = `Repository: this task works in the ${normalized} sub-repository. Your workspace is that repository's root, so its file paths, tests, and commands are relative to it; files outside it are not part of this task.`;
  return [taskSpec, note].filter(Boolean).join("\n\n");
}

/**
 * The planner's note on the project's sub-repositories, or "" when it has
 * none, so projects without them carry no extra prompt text.
 *
 * @param {Array<{ path: string }>} subRepositories
 */
export function subRepositoryPlannerNote(subRepositories) {
  if (!Array.isArray(subRepositories) || subRepositories.length === 0) return "";
  return [
    "SUB-REPOSITORIES (separate git repositories inside this project):",
    `  ${subRepositories.map((repository) => repository.path).join(", ")}`,
    "  Each dev task changes files in one repository only. Give work that spans repositories one task per repository,",
    "  and make a main-repository task depend on the sub-repository tasks whose changes it uses.",
    "  A sub-repository task's dev job runs at that repository's root: write its test_command to run from there.",
    "",
  ].join("\n");
}

/**
 * The repository route for one planner task, or null when it needs none (no
 * sub-repositories, no repository-writing scope, or scope only in the main
 * repository). A task wholly inside one sub-repository is returned as
 * `normalizedTask` with its `repository` set; a task spanning repositories is
 * returned as `splitTasks` (sub-repositories in path order, then the main
 * repository) with `finalIndex`, the piece that dependents of the original
 * task now wait on.
 *
 * @param {object} task
 * @param {number} index
 * @param {Array<{ path: string }>} subRepositories
 * @param {{ jobType?: string }} [options]
 */
export function routeTaskByRepository(task, index, subRepositories, { jobType = task?.job_type } = {}) {
  if (!task || task._repository_split_done || !Array.isArray(subRepositories) || subRepositories.length === 0) return null;
  if (!REPOSITORY_WRITING_JOB_TYPES.has(jobType)) return null;
  const byRepository = scopeByRepository(task, subRepositories);
  const repositories = [...byRepository.keys()].sort((left, right) => {
    if (left === MAIN_REPOSITORY) return 1;
    if (right === MAIN_REPOSITORY) return -1;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  if (repositories.length === 0) return null;
  if (repositories.length === 1) {
    const [repository] = repositories;
    if (repository === MAIN_REPOSITORY) return null;
    return {
      normalizedTask: { ...task, repository, _repository_split_done: true },
      reason: `scope lies in the ${repository} sub-repository; its dev job works there`,
    };
  }
  const originalDependencies = translateDependenciesForSplit(task.depends_on_index, index, repositories.length);
  const splitTasks = repositories.map((repository, offset) => {
    const piece = splitPiece(task, repository, byRepository.get(repository), repositories.filter((other) => other !== repository));
    const earlierPieces = Array.from({ length: offset }, (_, earlier) => index + earlier);
    piece.depends_on_index = [...new Set([...originalDependencies, ...earlierPieces])];
    return piece;
  });
  return {
    splitTasks,
    finalIndex: index + splitTasks.length - 1,
    reason: `split by repository (${repositories.map((repository) => repository || "main").join(", ")}); each dev job works in one repository`,
  };
}
