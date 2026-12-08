// lib/shared/scope/functions/nested-repository.js
//
// A path under a workspace that lies inside another git repository: some
// folder between them holds `.git`. Git cannot stage such a path from the
// workspace, so a job's write there would be lost with the job's commit;
// planning gives that work to a job in that repository instead
// (planning/functions/repository-split.js). Only the file system is read, so
// per-path checks can afford it.

import fs from "node:fs";
import path from "node:path";

/**
 * The workspace-relative folder of the repository nested in `root` that
 * holds `relPath`, or null. The folder's own entry is not inside it: "lib"
 * names the workspace's gitlink, "lib/a.js" the nested repository's file.
 *
 * @param {string} root
 * @param {string} relPath  relative to `root`, slash or platform separators
 * @param {{ stopAt?: ((folder: string) => boolean) | null }} [options]
 *   a folder at which the walk ends without a match (runtime folders)
 * @returns {string | null}
 */
export function nestedRepositoryFolder(root, relPath, { stopAt = null } = {}) {
  const text = String(relPath || "");
  if (!text || path.isAbsolute(text)) return null;
  const parts = text.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".");
  if (parts.length < 2 || parts.includes("..")) return null;
  for (let depth = 1; depth < parts.length; depth++) {
    const folder = parts.slice(0, depth);
    if (stopAt?.(folder.join("/"))) return null;
    const absolute = path.join(root, ...folder);
    let stat;
    try { stat = fs.lstatSync(absolute); } catch { return null; }
    if (!stat.isDirectory()) return null;
    try {
      fs.lstatSync(path.join(absolute, ".git"));
      return folder.join("/");
    } catch { /* not a repository; look deeper */ }
  }
  return null;
}
