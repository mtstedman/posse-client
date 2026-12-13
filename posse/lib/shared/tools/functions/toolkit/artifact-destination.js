import { firstMissingAncestor, removeEmptyDirectories } from "../../../platform/functions/transactional-directories.js";
import { protectedMutablePathReason, relativePathFromCwd } from "../../../../domains/runtime/functions/protected-paths.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { toDisplayPath } from "../../../format/functions/display-paths.js";
import { isSensitiveEnvFileOrTargetPath, safePath } from "./path-policy.js";

// The destination rule download_file and write_file share: create scope, plus
// the edit grant to replace an existing file, never .env or protected paths.
export function prepareDestination(cwd, displayPath, key, { scopePredicates, writeGuard }) {
  let absolute;
  try {
    absolute = safePath(cwd, displayPath, scopePredicates);
  } catch (error) {
    return { error: `${key} blocked - ${error?.message || error}` };
  }
  if (isSensitiveEnvFileOrTargetPath(absolute)) return { error: `${key} blocked - .env files cannot be written` };
  const protectedReason = protectedMutablePathReason(relativePathFromCwd(cwd, absolute));
  if (protectedReason) return { error: `${key} blocked - ${displayPath} is protected: ${protectedReason}` };
  let existing = null;
  try {
    existing = fs.lstatSync(absolute);
  } catch {
    existing = null;
  }
  if (existing && !existing.isFile() && !existing.isSymbolicLink()) {
    return { error: `${key} blocked - ${displayPath} exists and is not a file` };
  }
  if (!scopePredicates?.canCreate?.(absolute) || (existing && !scopePredicates?.canEdit?.(absolute))) {
    return { error: `${key} blocked - ${displayPath} is outside the allowed creation scope` };
  }
  const guardError = writeGuard(absolute, displayPath);
  if (guardError) return { error: String(guardError).replace(/^Error:\s*/, "") };
  return { absolute, display: toDisplayPath(cwd, absolute) };
}

// Write every output to a temp file beside it, then rename them all into
// place. On failure nothing new is left: temps are removed, an output already
// renamed in this call is removed, and directories this call created go too.
export function writeOutputsAtomically(outputs) {
  const staged = [];
  const landed = [];
  try {
    for (const output of outputs) {
      const directory = path.dirname(output.absolute);
      const createdRoot = firstMissingAncestor(directory);
      fs.mkdirSync(directory, { recursive: true });
      const temp = path.join(directory, `.${path.basename(output.absolute)}.${process.pid}.${crypto.randomUUID()}.part`);
      staged.push({ ...output, directory, createdRoot, temp });
      fs.writeFileSync(temp, output.bytes, { flag: "wx" });
    }
    for (const entry of staged) {
      fs.renameSync(entry.temp, entry.absolute);
      landed.push(entry);
    }
  } catch (error) {
    for (const entry of staged) {
      try { fs.rmSync(entry.temp, { force: true }); } catch { /* best effort */ }
    }
    for (const entry of landed) {
      try { fs.rmSync(entry.absolute, { force: true }); } catch { /* best effort */ }
    }
    for (const entry of [...staged].reverse()) removeEmptyDirectories(entry.directory, entry.createdRoot);
    throw error;
  }
}
