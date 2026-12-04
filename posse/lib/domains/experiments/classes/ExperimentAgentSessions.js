// One experiment role turn as a Posse agent session: the role gets a
// workspace holding only the files it may see, a gate minted for its own
// experiment agent role (Remote decides the tools and signs the grant), and
// reads those files itself for as long as the turn lasts.
import { McpServerConfig } from "../../../shared/tools/classes/McpServerConfig.js";
import { EXPERIMENT_AGENT_SESSION as S, EXPERIMENT_RUNNER_AGENT_ROLES } from "../../../catalog/experiment-roles.js";
import { openExperimentAgentSession, closeExperimentAgentSession, pruneExperimentAgentSessions, experimentAgentSessionsRoot } from "../functions/agent-sessions.js";

export class ExperimentAgentSessions {
  constructor({ mint = (role, options) => McpServerConfig.mintAgentGate(role, options), open = openExperimentAgentSession, close = closeExperimentAgentSession, prune = pruneExperimentAgentSessions, root = experimentAgentSessionsRoot } = {}) {
    // Constructing this touches nothing: other processes may hold live sessions.
    this.mint = mint; this.open = open; this.close = close; this.root = root; this.prune = prune;
  }
  roleFor(runnerRole) { return EXPERIMENT_RUNNER_AGENT_ROLES[runnerRole] || null; }
  // Runs `turn` with the session, or throws an error marked `sessionUnavailable`
  // when the session could not be set up; the turn itself was then not started.
  async run({ runId, runnerRole, providerName, files }, turn) {
    const role = this.roleFor(runnerRole);
    const unavailable = error => Object.assign(error instanceof Error ? error : new Error(String(error)), { sessionUnavailable: true });
    if (!role) throw unavailable(new Error(`No experiment agent role for ${runnerRole}`));
    let session, gate, attached = false;
    try {
      try {
        // Workspaces a stopped owner left behind are removed once they are too old to be in use.
        this.prune();
        session = this.open({ runId, role, files });
        // The gate's tool server starts in the sessions root, which outlives every session; the workspace is
        // bound by the attachment below and checked against the session record at the tool boundary.
        gate = await this.mint(role, { providerName, agentRuntimeCwd: this.root(), key: `experiment-session:${session.id}`, disableAtlas: true });
        gate.attachJob({ role, providerName, cwd: session.cwd, experimentSessionId: session.id, allowWrite: false, allowShell: false, allowTests: false, atlasAvailable: false, maxTurns: S.maxTurns });
        attached = true;
      } catch (error) { throw unavailable(error); }
      return await turn({ id: session.id, role, cwd: session.cwd, gate, maxTurns: S.maxTurns, wallTimeoutMs: S.wallSeconds * 1000 });
    } finally {
      try { if (attached) gate.detachJob({ reason: "experiment_session_closed" }); } catch { /* The gate is disposed next. */ }
      try { await gate?.dispose?.(); } catch { /* A disposed gate holds nothing. */ }
      if (session) this.close(session.id);
    }
  }
}
