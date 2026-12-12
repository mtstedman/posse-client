import fs from "node:fs";
import path from "node:path";
import { AUTOMATION_OWNER_ENTRY } from "./paths.js";
import {
  AUTOMATION_OWNER_ENV_DROP_KEYS,
  AUTOMATION_OWNER_ENV_DROP_PREFIXES,
  AUTOMATION_OWNER_LAUNCH,
} from "../../../catalog/custom-tools.js";

let processBuild = null;

// Newest modification time of the client's own source. Two processes at the same version and commit can
// still run different code when the checkout has uncommitted edits; this tells them apart, so an idle
// owner started before an edit is replaced instead of silently serving the old code.
function sourceStamp(entry) {
  let newest = 0, seen = 0;
  const walk = directory => {
    let items = [];
    try { items = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (seen > 20000) return;
      const file = path.join(directory, item.name);
      if (item.isDirectory()) { if (item.name !== "node_modules" && !item.name.startsWith(".")) walk(file); }
      else if (item.isFile() && file.endsWith(".js")) { seen++; try { newest = Math.max(newest, fs.statSync(file).mtimeMs); } catch { /* A file that vanished mid-walk changes nothing. */ } }
    }
  };
  walk(path.resolve(path.dirname(entry), "../../.."));
  return newest ? Math.round(newest) : null;
}

// Build identity of the code this process runs (or would spawn) as the
// per-user automation owner. The owner reports the identity it started with,
// a client compares it with its own. The code part is computed once per
// process; the native part is the issued binary versions the installation
// currently selects, so a client that sees a newer selection (after a
// refresh) replaces an idle owner still on the binaries it started with.
// Provenance and selections are imported lazily so the supervisor's small
// module graph stays unchanged.
export async function automationBuildIdentity() {
  const code = await automationCodeIdentity();
  let native = null;
  try {
    const { nativeArtifactSelectionsSync } = await import("../../../shared/native/functions/artifact-selection.js");
    native = nativeArtifactSelectionsSync();
  } catch {}
  return Object.freeze({ ...code, native });
}

function automationCodeIdentity() {
  processBuild ||= (async () => {
    let provenance = {};
    try {
      const { resolveClientProvenance } = await import("../../runtime/functions/client-provenance.js");
      provenance = resolveClientProvenance() || {};
    } catch {}
    let entry = AUTOMATION_OWNER_ENTRY;
    try { entry = fs.realpathSync(entry); } catch {}
    return Object.freeze({
      package_version: provenance.package_version || null,
      commit: provenance.client_commit || null,
      entry,
      source: sourceStamp(entry),
    });
  })();
  return processBuild;
}

export function sameAutomationBuild(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  // Owners that predate the source stamp or the native selection report
  // none; they are compared on the older fields alone.
  const fields = left.source != null && right.source != null ? ["package_version", "commit", "entry", "source"] : ["package_version", "commit", "entry"];
  if (!fields.every(field => (left[field] ?? null) === (right[field] ?? null))) return false;
  return left.native == null || right.native == null || nativeKey(left.native) === nativeKey(right.native);
}

function nativeKey(native) {
  if (!native || typeof native !== "object") return "";
  return Object.keys(native).sort().map(name => `${name}@${native[name]}`).join(",");
}

export function automationOwnerLaunch(env = process.env) {
  const value = String(env.POSSE_AUTOMATION_LAUNCH || "");
  return value === AUTOMATION_OWNER_LAUNCH.AD_HOC || value === AUTOMATION_OWNER_LAUNCH.SERVICE
    ? value
    : AUTOMATION_OWNER_LAUNCH.FOREGROUND;
}

// What a client does with a ready owner. Owners that predate build identity
// are treated as mismatched ad-hoc owners unless a Posse service definition
// is installed: such an owner may be the service's, and a service manager
// does not restart an owner that exited cleanly. Service-managed and foreground
// owners are never replaced from a client; an owner labelled "service" while
// no Posse service definition is installed was started by a client that
// predates the ad-hoc marker and counts as ad hoc. A busy owner is left to
// finish.
// A live owner of another build is replaced at most once per client process
// (liveReplacementAttempted) so two concurrently running builds cannot trade
// the single per-user owner back and forth; an owner whose entry file is gone
// is stale and always replaced.
export function automationOwnerDecision(health, build, { entryExists = true, liveReplacementAttempted = false, serviceInstalled = true } = {}) {
  const owner = health?.build;
  if (!owner || typeof owner !== "object") {
    return serviceInstalled !== false ? { action: "keep", reason: "legacy_service_owner" } : { action: "replace", reason: "legacy_owner" };
  }
  if (sameAutomationBuild(owner, build)) return { action: "use", reason: "same_build" };
  if (health.launch === AUTOMATION_OWNER_LAUNCH.SERVICE && serviceInstalled !== false) return { action: "keep", reason: "service_managed" };
  if (health.launch !== AUTOMATION_OWNER_LAUNCH.AD_HOC && health.launch !== AUTOMATION_OWNER_LAUNCH.SERVICE) {
    return { action: "keep", reason: "not_ad_hoc" };
  }
  if (Number(health.active_runs) > 0) return { action: "keep", reason: "owner_busy" };
  if (entryExists === false) return { action: "replace", reason: "stale_owner" };
  if (liveReplacementAttempted) return { action: "keep", reason: "replacement_already_attempted" };
  return { action: "replace", reason: "build_mismatch", consumesReplacement: true };
}

// Environment for an ad-hoc supervisor/owner: the caller's environment minus
// per-run/per-project state, with the automation data directory pinned so the
// owner resolves the same socket and database as the caller. idleExitSeconds,
// given for a private data directory, becomes the owner's idle exit unless
// the caller set POSSE_AUTOMATION_IDLE_EXIT_SECONDS itself.
export function automationOwnerEnv(env = process.env, { dataDir, platform = process.platform, idleExitSeconds = null } = {}) {
  const pinned = new Set(["POSSE_AUTOMATION_DATA_DIR", ...AUTOMATION_OWNER_ENV_DROP_KEYS]);
  const result = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    const name = platform === "win32" ? key.toUpperCase() : key;
    if (pinned.has(name) || AUTOMATION_OWNER_ENV_DROP_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    result[key] = value;
  }
  if (dataDir) {
    result.POSSE_AUTOMATION_DATA_DIR = dataDir;
    if (platform !== "win32") result.PWD = dataDir;
  }
  if (idleExitSeconds) {
    const keys = Object.keys(result).filter(key => (platform === "win32" ? key.toUpperCase() : key) === "POSSE_AUTOMATION_IDLE_EXIT_SECONDS");
    if (!keys.some(key => String(result[key]).trim())) {
      for (const key of keys) delete result[key];
      result.POSSE_AUTOMATION_IDLE_EXIT_SECONDS = String(idleExitSeconds);
    }
  }
  return result;
}
