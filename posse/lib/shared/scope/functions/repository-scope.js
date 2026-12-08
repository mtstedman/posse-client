// lib/shared/scope/functions/repository-scope.js
//
// A dev job that works in a sub-repository (payload.repository, see
// planning/functions/repository-split.js) carries its scope relative to that
// repository, because its tools, commit, and assessment run there. Locks are
// shared by every job of every work item, so they compare project-relative
// paths: a sub-repository job's "a.js" is the project's "lib/a.js", never the
// main repository's "a.js".

const UNKNOWN_SCOPE_ROOT = "*";

function slashPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

/**
 * The project-relative folder of the repository a payload's job works in,
 * with a trailing slash, or "" for the main repository.
 *
 * @param {object | null | undefined} payload
 */
export function repositoryPathPrefix(payload) {
  const repository = slashPath(payload?.repository);
  if (!repository || repository.startsWith("/") || /^[A-Za-z]:\//.test(repository)
    || repository.split("/").some((part) => part === ".." || part === ".")) return "";
  return `${repository}/`;
}

/**
 * A repository-relative path as a project-relative one. The unknown-scope
 * root "*" and absolute paths are left as they are.
 *
 * @param {string} prefix  from repositoryPathPrefix
 * @param {string} value
 */
export function projectPathFromRepository(prefix, value) {
  if (!prefix || typeof value !== "string") return value;
  const normalized = slashPath(value);
  if (!normalized || normalized === UNKNOWN_SCOPE_ROOT || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return value;
  return `${prefix}${normalized}`;
}

/**
 * A `{ files, roots }` style lock scope with every path made project-relative.
 *
 * @template {{ files?: string[], roots?: string[], createRoots?: string[] }} T
 * @param {object | null | undefined} payload
 * @param {T} scope
 * @returns {T}
 */
export function projectLockScope(payload, scope) {
  const prefix = repositoryPathPrefix(payload);
  if (!prefix || !scope) return scope;
  const map = (values) => (Array.isArray(values) ? values.map((value) => projectPathFromRepository(prefix, value)) : values);
  return {
    ...scope,
    ...(scope.files ? { files: map(scope.files) } : {}),
    ...(scope.roots ? { roots: map(scope.roots) } : {}),
    ...(scope.createRoots ? { createRoots: map(scope.createRoots) } : {}),
  };
}
