import fs from "node:fs";
import path from "node:path";

import { isInsideRoot, outsideLinkOnPath, realpathExistingPrefix } from "../../../../domains/runtime/functions/fs-safety.js";
import {
  isSensitiveEnvFileOrTargetPath,
  isSensitiveEnvFilePath,
} from "../../../../domains/runtime/functions/sensitive-paths.js";
import {
  normalizeDisplaySlashes,
  toDisplayPath,
} from "../../../format/functions/display-paths.js";
import { MutationPolicy, splitShellSubcommands as policySplitShellSubcommands } from "../../../scope/classes/MutationPolicy.js";
import { agentHiddenReadablePathReason } from "../../../scope/functions/agent-hidden-paths.js";
import { primaryCheckoutAlias } from "../../../scope/functions/primary-checkout-alias.js";
import { primaryCheckoutFor } from "../../../../domains/verification/functions/prerequisite-adapters.js";
import { LINKED_DEPENDENCY_READ_DIRS } from "../../../../catalog/verification-policy.js";

const PRIVATE_WORKSPACE_DOT_DIRS = new Set([".git", ".claude", ".codex", ".posse-worktrees", ".posse-test-suites"]);
const PRIVATE_POSSE_ROOTS = new Set(["agent-loaders", "db", "logs", "mcp", "research-state", "atlas"]);
export const DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES = 5 * 1024 * 1024;

export function safePath(cwd, filePath, scopePredicates = null) {
  let resolved = path.resolve(cwd, filePath);
  const realCwd = realpathExistingPrefix(cwd);
  let realResolved = realpathExistingPrefix(resolved);
  let withinCwd = isInsideRoot(realResolved, realCwd, { followSymlinks: false });
  if (!withinCwd && !scopePredicates?.isWithinScopeRoot(realResolved)) {
    // A job in a linked worktree that names `<primary checkout>/x` means the
    // same repo path in its own checkout, never the primary's stale copy.
    const alias = primaryCheckoutAlias(cwd, filePath);
    if (alias) {
      resolved = alias.aliased;
      realResolved = realpathExistingPrefix(resolved);
      withinCwd = isInsideRoot(realResolved, realCwd, { followSymlinks: false });
    }
    if (!withinCwd) {
      const checkoutPath = checkoutReadRootPath(filePath, resolved, realResolved, scopePredicates);
      if (checkoutPath) return checkoutPath;
      // A link that leads out of the checkout is not part of it: the path
      // behind it reads as absent, not as a boundary to reason about.
      // Dependency links Posse makes itself keep their boundary wording:
      // the agent can read through them and must learn it cannot write.
      const dependencyPath = path.relative(cwd, resolved).split(path.sep).some((part) => LINKED_DEPENDENCY_READ_DIRS.has(part));
      if (!dependencyPath && outsideLinkOnPath(cwd, resolved)) throw new Error(`Path does not exist: ${filePath}`);
      throw new Error(`Path escapes working directory: ${filePath}. Readable roots: ${readableRootsText(cwd, scopePredicates)}`);
    }
  }
  if (withinCwd && isPrivateWorkspacePath(realCwd, realResolved)) {
    throw new Error(`Access to private workspace metadata is blocked: ${filePath}`);
  }
  return resolved;
}

/**
 * A mutation is judged where it lands (sweep 5 decision E1): the scope and
 * protected-path checks see the symlink-resolved target of a lexical path, not
 * its spelling. The target is re-expressed under the lexical root that holds
 * it (the cwd, else an external scope root), so root-relative scope entries
 * still match when the root itself is reached through a link.
 * `followFinalLink: false` resolves only the parent, for operations on the
 * entry itself (rename and copy replace a final link rather than write it).
 */
export function realMutationTarget(cwd, absPath, scopePredicates = null, { followFinalLink = true } = {}) {
  const lexical = path.resolve(cwd, absPath);
  const real = followFinalLink
    ? realpathExistingPrefix(lexical)
    : path.join(realpathExistingPrefix(path.dirname(lexical)), path.basename(lexical));
  for (const root of [path.resolve(cwd), ...(scopePredicates?.readableRoots || [])]) {
    const realRoot = realpathExistingPrefix(root);
    if (isInsideRoot(real, realRoot, { followSymlinks: false })) return path.join(root, path.relative(realRoot, real));
  }
  return real;
}

// Only the corresponding dependency tree of this worktree's primary checkout
// may be read through a link. A package-internal link to source, secrets, another
// checkout, or an external store must still pass the normal boundary instead.
export function linkedDependencyReadPath(cwd, filePath) {
  const primary = primaryCheckoutFor(cwd);
  if (!primary) return null;
  const resolved = primaryCheckoutAlias(cwd, filePath)?.aliased || path.resolve(cwd, filePath);
  if (!isInsideRoot(resolved, path.resolve(cwd), { followSymlinks: false })) return null;
  if (isPrivateWorkspacePath(path.resolve(cwd), resolved)) return null;
  const parts = path.relative(cwd, resolved).split(path.sep);
  const index = parts.findIndex((part) => LINKED_DEPENDENCY_READ_DIRS.has(part));
  if (index < 0) return null;
  const dependencyRoot = path.join(primary, ...parts.slice(0, index + 1));
  const realRoot = realpathExistingPrefix(dependencyRoot);
  // Do not turn a primary dependency-root symlink into authority over its target.
  if (realRoot !== path.join(realpathExistingPrefix(primary), ...parts.slice(0, index + 1))) return null;
  const target = realpathExistingPrefix(resolved);
  if (isPrivateWorkspacePath(realpathExistingPrefix(primary), target)) return null;
  if (!isInsideRoot(target, realRoot, { followSymlinks: false })) return null;
  if (target !== realpathExistingPrefix(path.join(primary, ...parts))) return null;
  return resolved;
}

export function safeReadPath(cwd, filePath, scopePredicates = null) {
  try { return safePath(cwd, filePath, scopePredicates); }
  catch (error) {
    const dependency = linkedDependencyReadPath(cwd, filePath);
    if (dependency) return dependency;
    throw error;
  }
}

// A read-only checkout root (an artificer's work item checkout) admits a path
// by both its spelling and its symlink-resolved target. When that root is a
// linked worktree, `<primary checkout>/x` names the same repo path in it.
function checkoutReadRootPath(filePath, resolved, realResolved, scopePredicates) {
  const within = scopePredicates?.isWithinCheckoutReadRoot;
  if (typeof within !== "function") return null;
  if (within(resolved) && within(realResolved)) return resolved;
  for (const root of scopePredicates.checkoutReadRoots || []) {
    const alias = primaryCheckoutAlias(root, filePath);
    if (alias && within(alias.aliased) && within(realpathExistingPrefix(alias.aliased))) return alias.aliased;
  }
  return null;
}

/**
 * List and search results must satisfy the same workspace/read-root boundary
 * as direct reads, including private metadata and symlink targets. A checkout
 * alias cannot authorize results read from a different checkout's actual file.
 */
export function isUnreadablePath(cwd, absPath, scopePredicates = null) {
  try {
    return safeReadPath(cwd, absPath, scopePredicates) !== path.resolve(absPath);
  } catch {
    return true;
  }
}

function readableRootsText(cwd, scopePredicates) {
  const roots = [
    `${path.resolve(cwd)} (working directory)`,
    ...(scopePredicates?.readableRoots || []),
    ...(scopePredicates?.checkoutReadRoots || []).map((root) => `${root} (read-only checkout)`),
  ];
  return [...new Set(roots)].join(", ");
}

function isPrivateWorkspacePath(realCwd, resolvedPath) {
  const rel = normalizeDisplaySlashes(path.relative(realCwd, resolvedPath));
  if (!rel || rel === ".") return false;
  const parts = rel.split("/").filter(Boolean);
  const first = parts[0];
  if (PRIVATE_WORKSPACE_DOT_DIRS.has(first)) return true;
  if (first === ".posse") {
    if (parts[1] === "resources") return false;
    if (!parts[1] || PRIVATE_POSSE_ROOTS.has(parts[1])) return true;
    return true;
  }
  return false;
}

export function agentHiddenPathReasonForAbsolute(cwd, resolvedPath) {
  const rel = normalizeDisplaySlashes(path.relative(cwd, resolvedPath));
  return agentHiddenReadablePathReason(rel);
}

export function agentHiddenPathError(cwd, resolvedPath, displayPath) {
  const reason = agentHiddenPathReasonForAbsolute(cwd, resolvedPath);
  return reason ? `Access to hidden workspace path is blocked: ${displayPath} (${reason}).` : null;
}

/**
 * Resolve one existing regular file through the deterministic read_file path
 * policy. Callers own text decoding and range selection, but must share this
 * gate so handoff evidence cannot read anything read_file itself would reject.
 */
const LONG_LINE_PROBE_BYTES = 1024 * 1024;

function startsWithVeryLongLine(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const probe = Buffer.allocUnsafe(LONG_LINE_PROBE_BYTES);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    return bytesRead === LONG_LINE_PROBE_BYTES && !probe.subarray(0, bytesRead).includes(10);
  } catch {
    return false;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

export function resolveDeterministicReadableFile(cwd, displayPath, scopePredicates = null, {
  maxSizeBytes = DETERMINISTIC_READ_FILE_MAX_SIZE_BYTES,
  safePathImpl = safeReadPath,
} = {}) {
  let filePath;
  try {
    filePath = safePathImpl(cwd, displayPath, scopePredicates);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  const hiddenErr = agentHiddenPathError(cwd, filePath, displayPath);
  if (hiddenErr) return { ok: false, error: hiddenErr };
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: `File not found: ${toDisplayPath(cwd, filePath)}` };
  }
  if (isSensitiveEnvFileOrTargetPath(filePath)) {
    return {
      ok: false,
      error: "Access to .env files is blocked. Use documented config examples or code paths instead.",
    };
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return { ok: false, error: `Could not inspect file: ${err?.message || String(err)}` };
  }
  if (!stat.isFile()) {
    const kind = stat.isDirectory() ? "a directory, not a file" : "not a regular file";
    return { ok: false, error: `Path is ${kind}: ${toDisplayPath(cwd, filePath)}` };
  }
  if (stat.size > maxSizeBytes) {
    return {
      ok: false,
      error: startsWithVeryLongLine(filePath)
        ? `File too large (${(stat.size / 1024 / 1024).toFixed(1)} MB) and its first line is longer than 1 MB (minified or single-line data), so reading by line range cannot split it. Pull out the part you need with rg -o 'PATTERN.{0,200}' FILE.`
        : `File too large (${(stat.size / 1024 / 1024).toFixed(1)} MB). Read a line range of it, for example sed -n '1,200p' FILE.`,
    };
  }
  return { ok: true, path: filePath, stat };
}

export function buildScopePredicates(cwd, scope) {
  return MutationPolicy.fromScopeSpec(scope, { cwd }).toToolkitPredicates();
}

export function splitShellSubcommands(command) {
  return policySplitShellSubcommands(command);
}

export { isSensitiveEnvFileOrTargetPath, isSensitiveEnvFilePath };
