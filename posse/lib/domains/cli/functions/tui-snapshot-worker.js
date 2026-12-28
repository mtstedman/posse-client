import { parentPort, workerData } from "node:worker_threads";
import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";

function post(message) {
  try { parentPort?.postMessage(message); } catch { /* worker is already closing */ }
}

function errorPayload(err) {
  return {
    name: err?.name || "Error",
    message: err?.message || String(err || "TUI snapshot worker failed"),
    stack: err?.stack || null,
  };
}

async function buildPipelineData({ projectDir = null, dbPath = null } = {}) {
  const { setRuntimePathOverrides } = await import("../../runtime/functions/paths.js");
  setRuntimePathOverrides({ projectDir, dbPath });
  const { listWorkItems, listJobsByWorkItem, getHumanGate } = await import("../../queue/functions/index.js");
  const { getArtifacts } = await import("../../queue/functions/artifacts.js");
  const { parseJobPayload } = await import("../../queue/functions/payload.js");
  const { BACKGROUND_JOB_TYPES } = await import("../../../catalog/job.js");
  const { humanGateStateAllowsAnswer } = await import("../../../catalog/human-input.js");
  const { pairingPeerPipelineRows, pairingSessionSummary } = await import("../../pairing/functions/work-items.js");

  const active = listWorkItems(["queued", "planning", "running", "waiting_on_human", "complete", "failed"]);
  // Waiting work needs an operator action. Keep it ahead of history and keep
  // every active item visible even when there are more than twenty old runs.
  const pending = active.filter((wi) => !["complete", "failed"].includes(wi.status));
  pending.sort((a, b) => Number(b.status === "waiting_on_human") - Number(a.status === "waiting_on_human") || b.id - a.id);
  const history = active.filter((wi) => ["complete", "failed"].includes(wi.status)).reverse();
  const localRows = [...pending, ...history.slice(0, Math.max(0, 20 - pending.length))].map((wi) => {
    // The pipeline is agent work only — background maintenance (atlas_warm)
    // never appears here even when it is scoped to this work item.
    const jobs = listJobsByWorkItem(wi.id)
      .filter((job) => !BACKGROUND_JOB_TYPES.has(job.job_type));
    jobs.sort((a, b) => a.id - b.id);

    const enriched = jobs.map((job) => {
      const handoff = [];
      if (job.job_type === "research" && job.status === "succeeded") {
        const summaries = getArtifacts(job.id, "summary");
        if (summaries.length > 0) {
          const text = summaries[summaries.length - 1].content_long || "";
          const lineCount = text.split("\n").filter((line) => line.trim()).length;
          handoff.push(`\u2192 planner: ${lineCount} lines, ${(text.length / 1024).toFixed(1)}KB`);
        }
      } else if (job.job_type === "plan" && job.status === "succeeded") {
        const spawned = jobs.filter((item) => item.parent_job_id === job.id);
        const devCount = spawned.filter((item) => item.job_type === "dev").length;
        const otherCount = spawned.length - devCount;
        const parts = [];
        if (devCount > 0) parts.push(`${devCount} dev`);
        if (otherCount > 0) parts.push(`${otherCount} other`);
        handoff.push(`\u2192 spawned: ${parts.join(", ") || "0 tasks"}`);
      } else if (job.job_type === "delegate" && job.status === "succeeded") {
        const delegated = jobs.filter((item) => item.provider && item.provider !== "claude" && DEV_ROLE_JOB_TYPES.has(item.job_type));
        if (delegated.length > 0) {
          const providers = [...new Set(delegated.map((item) => item.provider))];
          handoff.push(`\u2192 assigned: ${providers.join(", ")}`);
        }
      } else if (DEV_ROLE_JOB_TYPES.has(job.job_type) && job.status === "succeeded") {
        const payload = parseJobPayload(job);
        const files = [...(payload.files_to_modify || []), ...(payload.files_to_create || [])];
        if (files.length > 0) {
          handoff.push(`\u2192 files: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}`);
        }
        if (job.assessor_verdict && job.assessor_verdict !== "not_assessed") {
          handoff.push(`\u2192 assessor: ${job.assessor_verdict}`);
        }
      } else if (job.job_type === "human_input") {
        const gate = getHumanGate(job.id);
        if (gate && humanGateStateAllowsAnswer(gate.gate_state) && gate.resolution_error) {
          handoff.push(`Answer not applied: ${gate.resolution_error}`);
        }
        const answers = getArtifacts(job.id, "response");
        if (answers.length > 0) {
          const answer = (answers[answers.length - 1].content_long || "").split("\n")[0].slice(0, 60);
          handoff.push(`\u2192 answer: ${answer}`);
        }
      }

      return { ...job, handoff };
    });

    return { id: wi.id, title: wi.title, status: wi.status, jobs: enriched };
  });
  const session = pairingSessionSummary();
  return [
    ...(session
      ? [{ session_summary: true, ...session, participants: await sessionParticipants(), ...(await sessionHostView()) }]
      : []),
    ...localRows,
    ...pairingPeerPipelineRows(),
  ];
}

// The session roster for the run screen's session dashboard: the same rows the
// session console's control panel shows. Advisory; the dashboard renders
// without it.
async function sessionParticipants() {
  try {
    const { readSessionRoster } = await import("../../pairing/functions/session-roster-source.js");
    const { schedulerLockHolderLive } = await import("../../pairing/functions/monitor-ownership.js");
    return readSessionRoster({ schedulerRunning: schedulerLockHolderLive(process.kill.bind(process)) });
  } catch {
    return null;
  }
}

// What only the host's session pane shows: the pairing code to hand out and
// how merge and deploy run. Kept out of the session summary the bridge sends on.
async function sessionHostView() {
  try {
    const { readSessionInviteCode } = await import("../../pairing/functions/session-invite.js");
    const { getLivePairingState } = await import("../../pairing/functions/state.js");
    const state = getLivePairingState();
    if (state?.role !== "host") return {};
    return {
      invite_code: readSessionInviteCode(state),
      publish: {
        merge_mode: state.merge_mode === "auto" ? "auto" : "ask",
        deploy_mode: state.deploy_mode === "auto" ? "auto" : "ask",
        auto_paused_reason: state.auto_paused_reason || null,
      },
    };
  } catch {
    return {};
  }
}

async function buildToolData({ projectDir = null, dbPath = null } = {}) {
  const { setRuntimePathOverrides } = await import("../../runtime/functions/paths.js");
  setRuntimePathOverrides({ projectDir, dbPath });
  const { registeredToolCatalogSnapshot } = await import("./run-display-tools.js");
  const { displayFileLocks } = await import("../../queue/functions/file-contention.js");
  const {
    getRecentToolInvocations,
    getToolInvocationCountsByJob,
  } = await import("../../observability/functions/observations.js");

  return {
    catalog: registeredToolCatalogSnapshot(),
    jobs: getToolInvocationCountsByJob({ limit: 20 }),
    recent: getRecentToolInvocations({ limit: 40, includeUnscoped: false, currentRunOnly: true }),
    activeLocks: displayFileLocks(),
  };
}

async function buildSystemNoticeData({ projectDir = null, dbPath = null } = {}) {
  const { setRuntimePathOverrides } = await import("../../runtime/functions/paths.js");
  setRuntimePathOverrides({ projectDir, dbPath });
  const { getRecentToolSystemNotices } = await import("../../observability/functions/observations.js");
  return getRecentToolSystemNotices({ limit: 20 });
}

async function main(task) {
  const { args = {} } = workerData || {};
  if (task === "pipeline") return buildPipelineData(args);
  if (task === "tools") return buildToolData(args);
  if (task === "notices") return buildSystemNoticeData(args);
  throw new Error(`Unknown TUI snapshot task: ${task}`);
}

parentPort.on("message", ({ id, task }) => {
  main(task)
    .then((result) => post({ id, type: "result", result }))
    .catch((err) => post({ id, type: "error", error: errorPayload(err) }));
});
