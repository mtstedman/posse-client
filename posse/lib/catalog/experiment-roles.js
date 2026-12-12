// @ts-check
// Posse agent roles of the experiment runtime. The ids are registered in
// posse-remote's role catalog (rust/catalog/roles/experiment), which owns
// their capability ceiling: file reads in the attached workspace and nothing
// else. Role ids use hyphens; the native grant verifier rejects underscores.
export const EXPERIMENT_AGENT_ROLES = Object.freeze({
  IDEA: "experiment-idea",
  WRITER: "experiment-writer",
  ASSESSOR: "experiment-assessor",
  DIAGNOSTIC: "experiment-diagnostic",
  PROCTOR: "experiment-proctor",
  SETUP: "experiment-setup",
  CORPUS_PREP: "experiment-corpus-prep",
  INTEGRATION: "experiment-integration",
});

/** @type {readonly string[]} */
export const EXPERIMENT_AGENT_ROLE_VALUES = Object.freeze(Object.values(EXPERIMENT_AGENT_ROLES));

// The runner's own role labels (setup.models keys and prompt labels) and the
// agent role each one runs as.
export const EXPERIMENT_RUNNER_AGENT_ROLES = Object.freeze({
  idea: EXPERIMENT_AGENT_ROLES.IDEA,
  coordinator: EXPERIMENT_AGENT_ROLES.IDEA,
  writer: EXPERIMENT_AGENT_ROLES.WRITER,
  assessor: EXPERIMENT_AGENT_ROLES.ASSESSOR,
  diagnostic: EXPERIMENT_AGENT_ROLES.DIAGNOSTIC,
  proctor: EXPERIMENT_AGENT_ROLES.PROCTOR,
});

// The local ceiling mirrors Remote's: Node may narrow this, never widen it. No experiment role has an
// operator live channel to acknowledge, and none reads git history: the roles Posse runs read a prepared
// snapshot that is no repository. (Remote also grants git history to experiment-integration, which Posse
// does not run as an agent.)
export const EXPERIMENT_AGENT_READ_TOOLS = Object.freeze([
  "read", "search", "inspect_file",
]);

export function isExperimentAgentRole(value) {
  return EXPERIMENT_AGENT_ROLE_VALUES.includes(String(value || "").trim().toLowerCase());
}

// One role turn reads a workspace the experiment owner prepared for it. The
// record beside the workspace is the persisted authority the tool boundary
// checks, as the Job row is for pipeline agents.
export const EXPERIMENT_AGENT_SESSION = Object.freeze({
  schema: "posse.experiment.agent-session.v1",
  directory: "experiment-agent-sessions",
  record: "session.json",
  workspace: "workspace",
  idPattern: "^[a-z0-9][a-z0-9-]{7,63}$",
  states: Object.freeze({ OPEN: "open", CLOSED: "closed" }),
  maxTurns: 40,
  // The whole turn, tool calls included. The tool gateway's lease lasts as long, so it must be set.
  wallSeconds: 1200,
  // A session directory older than this has no live turn: one model call is abandoned long before.
  staleSeconds: 6 * 3600,
  maxFiles: 400,
  maxBytes: 16 * 1024 * 1024,
});
