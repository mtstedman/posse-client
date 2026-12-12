// @ts-check

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { BINARY_NAMES } from "../../../catalog/binary.js";
import {
  defaultNativeBinRoot,
  nativeArtifactVersionRoot,
  validNativeArtifactVersion,
} from "./artifact-layout.js";

const SELECTION_FILE = ".issued-version";
const MAX_SELECTION_BYTES = 128;

/** @param {{ binRoot?: string, name: string }} args */
export function nativeArtifactSelectionPath({
  binRoot = defaultNativeBinRoot(),
  name,
}) {
  const versionRoot = nativeArtifactVersionRoot({ binRoot, name, version: "selection" });
  return versionRoot ? path.join(path.dirname(versionRoot), SELECTION_FILE) : null;
}

/**
 * Read the last server-issued version activated at an installation boundary.
 * The marker mtime is also the boundary for a subsequently rebuilt flat
 * development binary: only a build newer than the marker remains an override.
 * @param {{ binRoot?: string, name: string }} args
 */
export function readNativeArtifactSelectionSync({
  binRoot = defaultNativeBinRoot(),
  name,
}) {
  const selectionPath = nativeArtifactSelectionPath({ binRoot, name });
  if (!selectionPath) return null;
  let descriptor = null;
  try {
    // Read and stat one open inode so an atomic replacement by a concurrent
    // refresher cannot pair the new version with the old marker boundary.
    descriptor = fs.openSync(selectionPath, "r");
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SELECTION_BYTES) return null;
    const version = validNativeArtifactVersion(fs.readFileSync(descriptor, "utf8"));
    if (!version) return null;
    return Object.freeze({ version, selectedAtMs: stat.mtimeMs, path: selectionPath });
  } catch {
    return null;
  } finally {
    if (descriptor != null) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

/**
 * The issued version each binary's marker selects, for the binaries that have
 * one, in catalog order.
 * @param {{ binRoot?: string, names?: readonly string[] }} [args]
 * @returns {Record<string, string>}
 */
export function nativeArtifactSelectionsSync({
  binRoot = process.env.POSSE_NATIVE_BIN_ROOT || defaultNativeBinRoot(),
  names = BINARY_NAMES,
} = {}) {
  /** @type {Record<string, string>} */
  const selections = {};
  for (const name of names) {
    const selection = readNativeArtifactSelectionSync({ binRoot, name });
    if (selection) selections[name] = selection.version;
  }
  return selections;
}

/**
 * Atomically remember a verified server-issued artifact for future processes.
 * @param {{ binRoot?: string, name: string, version: string }} args
 */
export async function recordNativeArtifactSelection({
  binRoot = defaultNativeBinRoot(),
  name,
  version,
}) {
  const normalizedVersion = validNativeArtifactVersion(version);
  const selectionPath = nativeArtifactSelectionPath({ binRoot, name });
  if (!normalizedVersion || !selectionPath) {
    throw new TypeError("A valid native artifact name and version are required");
  }
  const directory = path.dirname(selectionPath);
  const temporaryPath = `${selectionPath}.${randomUUID()}.part`;
  await fsp.mkdir(directory, { recursive: true });
  try {
    const handle = await fsp.open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${normalizedVersion}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temporaryPath, selectionPath);
    await syncDirectory(directory);
  } finally {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
  }
  return readNativeArtifactSelectionSync({ binRoot, name });
}

async function syncDirectory(directory) {
  let handle = null;
  try {
    handle = await fsp.open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is unavailable on Windows; the marker itself was synced.
  } finally {
    await handle?.close().catch(() => {});
  }
}
