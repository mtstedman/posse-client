// @ts-check
// One experiment role turn reads a workspace its run prepared: the files the
// role may see and nothing else. The record written beside the workspace is
// the persisted authority the agent tool boundary checks, as the Job row is
// for pipeline agents: the attachment names a session, the path comes from
// the record.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAccountSettingsPathForDisplay } from "../../settings/functions/account-settings.js";
import { EXPERIMENT_AGENT_SESSION as S, isExperimentAgentRole } from "../../../catalog/experiment-roles.js";

const ID = new RegExp(S.idPattern);

// The root is the same for every process of this user, whatever data directory an owner was started with:
// the agent tool server that checks a session is a different process from the owner that opened it, and it
// does not inherit the owner's environment. POSSE_EXPERIMENT_AGENT_SESSIONS_DIR is for tests only.
export function experimentAgentSessionsRoot() {
  const configured = String(process.env.POSSE_EXPERIMENT_AGENT_SESSIONS_DIR || "").trim();
  return configured ? path.resolve(configured) : path.join(path.dirname(getAccountSettingsPathForDisplay()), S.directory);
}

function sessionDirectory(id) {
  if (typeof id !== "string" || !ID.test(id)) throw new Error("Invalid experiment agent session id");
  return path.join(experimentAgentSessionsRoot(), id);
}

function relativeFile(name) {
  const parts = String(name || "").split("/");
  if (!name || path.isAbsolute(name) || parts.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) throw new Error(`Invalid session file path: ${name}`);
  return parts;
}

/**
 * Create the workspace and its record. `files` maps relative paths to text.
 * @param {{ runId: string, role: string, files: Record<string, string> }} options
 */
export function openExperimentAgentSession({ runId, role, files }) {
  if (!isExperimentAgentRole(role)) throw new Error("An experiment agent session needs an experiment agent role");
  const entries = Object.entries(files || {});
  if (!entries.length || entries.length > S.maxFiles) throw new Error("An experiment agent session needs 1 to " + S.maxFiles + " files");
  let bytes = 0;
  for (const [, content] of entries) {
    if (typeof content !== "string") throw new Error("Session files are text");
    bytes += Buffer.byteLength(content);
  }
  if (bytes > S.maxBytes) throw new Error("Experiment agent session files exceed the size limit");
  const id = crypto.randomUUID();
  const directory = sessionDirectory(id), workspace = path.join(directory, S.workspace);
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  for (const [name, content] of entries) {
    const file = path.join(workspace, ...relativeFile(name));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o400 });
  }
  const record = { schema: S.schema, id, run_id: String(runId), role, state: S.states.OPEN, workspace: fs.realpathSync(workspace), opened_at: new Date().toISOString() };
  fs.writeFileSync(path.join(directory, S.record), JSON.stringify(record) + "\n", { mode: 0o600 });
  return { id, cwd: record.workspace };
}

/** The record of a session, or null when there is none or it is unreadable. */
export function readExperimentAgentSession(id) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(sessionDirectory(id), S.record), "utf8"));
    return record?.schema === S.schema && record.id === id ? record : null;
  } catch {
    return null;
  }
}

/** Close a session: the record goes first, so the workspace is never readable without one. */
export function closeExperimentAgentSession(id) {
  let directory;
  try { directory = sessionDirectory(id); } catch { return false; }
  fs.rmSync(path.join(directory, S.record), { force: true });
  fs.rmSync(directory, { recursive: true, force: true });
  return true;
}

/**
 * Remove session directories too old to have a live turn. Any process may hold an open session, so nothing
 * younger is touched. The root itself stays: gates are minted against it.
 */
export function pruneExperimentAgentSessions(now = Date.now()) {
  const root = experimentAgentSessionsRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(root)) {
    if (!ID.test(name)) continue;
    try { if (now - fs.statSync(path.join(root, name)).mtimeMs > S.staleSeconds * 1000) fs.rmSync(path.join(root, name), { recursive: true, force: true }); }
    catch { /* Another process removed it first. */ }
  }
  return root;
}
