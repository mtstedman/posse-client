import fs from "node:fs";
import path from "node:path";

export function realpathExistingPrefix(absPath, _seen = new Set()) {
  let current = path.resolve(absPath);
  const missingParts = [];

  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return path.resolve(absPath);
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(absPath);
      missingParts.unshift(path.basename(current));
      current = parent;
      continue;
    }

    // existsSync() returns false for a dangling symlink, which used to make the
    // link look like an ordinary missing path. Resolve the link target even
    // when it does not exist so containment checks see where a later write
    // would actually land.
    if (stat.isSymbolicLink()) {
      if (_seen.has(current)) return path.resolve(absPath);
      _seen.add(current);
      let target;
      try {
        target = path.resolve(path.dirname(current), fs.readlinkSync(current));
      } catch {
        return path.resolve(absPath);
      }
      const resolvedTarget = realpathExistingPrefix(target, _seen);
      return missingParts.length > 0
        ? path.join(resolvedTarget, ...missingParts)
        : resolvedTarget;
    }
    break;
  }

  let realCurrent;
  try {
    realCurrent = fs.realpathSync.native(current);
  } catch {
    realCurrent = path.resolve(current);
  }
  return missingParts.length > 0 ? path.join(realCurrent, ...missingParts) : realCurrent;
}

function comparablePath(value, { followSymlinks = true } = {}) {
  const resolved = path.resolve(value);
  return followSymlinks ? realpathExistingPrefix(resolved) : resolved;
}

export function isInsideRoot(targetPath, rootPath, {
  allowEqual = true,
  followSymlinks = true,
} = {}) {
  if (!targetPath || !rootPath) return false;
  const root = comparablePath(rootPath, { followSymlinks });
  const target = comparablePath(targetPath, { followSymlinks });
  const relative = path.relative(root, target);
  if (!relative) return allowEqual;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function isPathInside(rootPath, candidatePath, options = {}) {
  return isInsideRoot(candidatePath, rootPath, options);
}

export function resolvePathWithin(rootPath, targetPath, options = {}) {
  if (!rootPath || !targetPath) return null;
  const resolved = path.resolve(rootPath, targetPath);
  return isInsideRoot(resolved, rootPath, options) ? resolved : null;
}

// The first symlink on the way from `rootPath` to `targetPath` that leads
// outside the root: its text is absolute, or it resolves beyond the root.
// Returns that link's path relative to the root, or null. Every job runs in
// its own Git worktree, where such a link leads to the same outside place or
// dangles, tools refuse to go through it, and Git cannot stage a path beyond
// it. Agent-facing surfaces treat the link and everything behind it as absent.
export function outsideLinkOnPath(rootPath, targetPath) {
  if (!rootPath || !targetPath) return null;
  const root = path.resolve(rootPath);
  const relative = path.relative(root, path.resolve(root, targetPath));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  let realRoot = null;
  let cursor = root;
  for (const segment of relative.split(path.sep)) {
    cursor = path.join(cursor, segment);
    let stat;
    try { stat = fs.lstatSync(cursor); } catch { return null; }
    if (!stat.isSymbolicLink()) continue;
    let text;
    try { text = fs.readlinkSync(cursor); } catch { return null; }
    realRoot ??= realpathExistingPrefix(root);
    if (path.isAbsolute(text) || !isInsideRoot(realpathExistingPrefix(cursor), realRoot, { followSymlinks: false })) {
      return path.relative(root, cursor);
    }
  }
  return null;
}
