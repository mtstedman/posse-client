// One long-lived CLI session per experiment role and run. The runner's own tools (its lookups and the role's
// final decisions) are served on the role's gate as caller-owned MCP tools, fixed for the session; the
// provider thread is resumed for every later decision, so each decision appends only what is new and the
// provider reuses the whole thread before it from cache. A final tool ends the role's turn.
//
// Context is bounded by restarting, not by provider compaction: a new thread starts from the runner's
// bounded state (the same packet a single decision sends) when the accepted source changes, when the
// largest request of the last turn passed SESSION_RESTART_TOKENS, when the gate nears the end of its
// grant, or when the provider refuses to resume. A compacted thread would hold summaries of source the
// role must quote exactly, and compaction costs the same cache miss as a restart.
import { callAgentProvider } from "../../agents/functions/provider-route.js";
import { EXPERIMENT_AGENT_SESSION as S } from "../../../catalog/experiment-roles.js";
import { openExperimentAgentSession, refreshExperimentAgentSession, closeExperimentAgentSession, pruneExperimentAgentSessions, experimentAgentSessionsRoot } from "../functions/agent-sessions.js";
import { SESSION_RESTART_TOKENS, SESSION_GATE_SECONDS, SESSION_TURN_SECONDS, SESSION_TOOL_SECONDS, threadMemory } from "../functions/role-sessions.js";

const unavailable = error => Object.assign(error instanceof Error ? error : new Error(String(error)), { sessionUnavailable: true });
const refusedResume = error => error?.sessionExpired === true || error?.code === "provider_incompatible";

export class ExperimentRoleSessions {
  constructor(base, { call = callAgentProvider, now = Date.now, open = openExperimentAgentSession, refresh = refreshExperimentAgentSession, close = closeExperimentAgentSession,
    prune = pruneExperimentAgentSessions, root = experimentAgentSessionsRoot, restartTokens = SESSION_RESTART_TOKENS, gateSeconds = SESSION_GATE_SECONDS } = {}) {
    this.base = base; this.call = call; this.now = now; this.open = open; this.refresh = refresh; this.close = close; this.prune = prune; this.root = root;
    this.restartTokens = restartTokens; this.gateSeconds = gateSeconds; this.live = new Map(); this.claimed = new Set(); this.dispatches = 0;
  }
  roleFor(runnerRole) { return this.base.roleFor(runnerRole); }
  /**
   * One decision of `runnerRole`. `opening()` is the whole state for a new thread; `update(memory, changed)`
   * is what a resumed thread has not seen yet. `handler` serves the caller tools for this decision only.
   * Throws an error marked `sessionUnavailable` when no session could be set up (nothing was sent then).
   */
  async turn({ runId, runnerRole, providerName, key, files, readsSource, callerTools, handler, opening, update, systemPrompt, modelName, reasoningEffort, images = [], signal, sent = () => {}, onUsageSegment }) {
    const id = `${runId}:${runnerRole}`;
    // One turn per role at a time, claimed before anything is awaited. A second decision of the role (a draft
    // built ahead during a measurement) goes out as a single request instead, and this session stays on: it
    // never starts a second session that would replace or dispose this one.
    if (this.claimed.has(id)) throw Object.assign(unavailable(new Error(`The ${runnerRole} session is already in a turn.`)), { busy: true });
    this.claimed.add(id);
    try { return await this.claimedTurn(id, { runId, runnerRole, providerName, key, files, readsSource, callerTools, handler, opening, update, systemPrompt, modelName, reasoningEffort, images, signal, sent, onUsageSegment }); }
    finally { this.claimed.delete(id); }
  }
  async claimedTurn(id, { runId, runnerRole, providerName, key, files, readsSource, callerTools, handler, opening, update, systemPrompt, modelName, reasoningEffort, images, signal, sent, onUsageSegment }) {
    const signature = JSON.stringify([providerName, readsSource, callerTools]);
    let session = this.live.get(id), changed = [], restart = null;
    if (session) restart = session.key !== key ? "source_changed" : session.signature !== signature ? "tools_changed"
      : session.largest >= this.restartTokens ? "size" : this.now() - session.minted >= this.gateSeconds * 1000 ? "grant_age" : null;
    if (restart) { await this.end(id, session); session = null; }
    if (!session) session = await this.begin(id, { runId, runnerRole, providerName, key, files, readsSource, callerTools, signature });
    else {
      try { changed = this.refresh(session.workspace, files, { empty: !readsSource }); }
      catch (error) { await this.end(id, session); throw unavailable(error); }
    }
    let release = () => {};
    const dispatch = async (resume) => {
      const prompt = resume ? update(session.memory, changed) : opening(session.memory = threadMemory());
      sent({ prompt, resumed: resume });
      // A handler is served per dispatch: the gate refuses calls to one whose turn a final tool ended.
      // Each dispatch, and each provider thread, is named for the handler: the provider's call ids restart with
      // every dispatch, and a thread started again has seen none of the earlier calls.
      if (!resume) session.thread = `${session.workspace}:${++this.dispatches}`;
      const named = { dispatch: `${session.workspace}:${++this.dispatches}`, thread: session.thread };
      release(); release = session.gate.serveCallerTools((name, args, context) => handler(name, args, { ...context, ...named }));
      return this.call(providerName, prompt, { session: { role: session.role, gate: session.gate, cwd: session.cwd, maxTurns: S.maxTurns, wallTimeoutMs: SESSION_TURN_SECONDS * 1000 },
        providerSession: resume ? { handle: session.handle } : null, systemPrompt, modelName, reasoningEffort, signal, ...(onUsageSegment ? { onUsageSegment } : {}), ...(images.length ? { inputImages: images } : {}) });
    };
    let result, resumed = !!session.handle;
    try {
      try { result = await dispatch(resumed); }
      catch (error) {
        if (!resumed || !refusedResume(error) || signal?.aborted) throw error;
        // The provider no longer holds the thread: start it again from the whole state, on the same gate.
        session.handle = null; resumed = false; restart = "resume_refused";
        result = await dispatch(false);
      }
    } catch (error) { release(); await this.end(id, session); throw error; }
    release();
    session.handle = result?.stats?.sessionHandle || null; session.turns++;
    session.largest = Number(result?.stats?.maxSingleTurnInputTokens) || 0;
    return { output: result?.output ?? "", stats: result?.stats || {}, terminalCall: result?.terminalCall || null, resumed, restart, changed };
  }
  /** The largest request of the role's live thread, for estimating a turn whose usage was lost. */
  threadTokens(runId, runnerRole) { return this.live.get(`${runId}:${runnerRole}`)?.largest || 0; }
  async begin(id, { runId, runnerRole, providerName, key, files, readsSource, callerTools, signature }) {
    const role = this.roleFor(runnerRole);
    if (!role) throw unavailable(new Error(`No experiment agent role for ${runnerRole}`));
    let workspace = null, gate = null;
    try {
      this.prune();
      workspace = this.open({ runId, role, files, empty: !readsSource });
      gate = await this.base.mint(role, { providerName, agentRuntimeCwd: this.root(), key: `experiment-role-session:${workspace.id}`, disableAtlas: true,
        callerTools, callerToolTimeoutMs: SESSION_TOOL_SECONDS * 1000, ...(readsSource ? {} : { localTools: [] }) });
      // A gate without caller tools (a client or Remote that does not issue them yet) cannot run this route.
      if (typeof gate?.serveCallerTools !== "function") throw new Error("This gate does not serve caller-owned tools.");
      gate.attachJob({ role, providerName, cwd: workspace.cwd, experimentSessionId: workspace.id, allowWrite: false, allowShell: false, allowTests: false, atlasAvailable: false, maxTurns: S.maxTurns });
    } catch (error) {
      try { await gate?.dispose?.(); } catch { /* Nothing was attached. */ }
      if (workspace) this.close(workspace.id);
      throw unavailable(error);
    }
    const session = { role, gate, workspace: workspace.id, cwd: workspace.cwd, key, signature, handle: null, minted: this.now(), largest: 0, turns: 0, memory: null };
    this.live.set(id, session);
    return session;
  }
  // Ends `session`, or the role's live session. Only the session ending leaves the live map.
  async end(id, session = this.live.get(id)) {
    if (!session) return;
    if (this.live.get(id) === session) this.live.delete(id);
    try { session.gate.detachJob({ reason: "experiment_role_session_closed" }); } catch { /* The gate is disposed next. */ }
    try { await session.gate.dispose?.(); } catch { /* A disposed gate holds nothing. */ }
    this.close(session.workspace);
  }
  async closeRun(runId) { for (const id of [...this.live.keys()].filter(id => id.startsWith(`${runId}:`))) await this.end(id); }
  async closeAll() { for (const id of [...this.live.keys()]) await this.end(id); }
}
