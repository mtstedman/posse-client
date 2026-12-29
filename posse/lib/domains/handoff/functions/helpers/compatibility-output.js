import { pruneBlockedFileRequirements } from "../../../runtime/functions/blocked-file-requirements.js";
import { existingJobDependencyId } from "../../../planning/functions/existing-job-dependencies.js";
import { AGENT_HANDOFF_PLANNER_REPORT_METADATA_KEYS, AGENT_HANDOFF_PROFILES, AGENT_HANDOFF_CLAIM_CITATION_FIELDS } from "../../../../catalog/handoff.js";
import { researcherPacketToStructuredOutput } from "./researcher-output.js";
import { renderReport } from "./report-rendering.js";

export function plannerPromoteMappings(handoff) {
  const destinations = [...new Set([
    ...(handoff.report?.scope?.files_to_modify || []),
    ...(handoff.report?.scope?.files_to_create || []),
  ].map((value) => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean))];
  return destinations.map((dest) => ({
    pattern: dest.split("/").filter(Boolean).at(-1) || "",
    dest,
  }));
}


function isGroundedCompatibilityEvidence(evidence) {
  return ["Tool Result", "Full Tool Call"].includes(evidence?.provenance?.kind);
}

function evidenceRefs(report) {
  const lanes = { proof: [], support: [], decoy: [] };
  // A ref can hold several files, so a ranged selector keeps its source path.
  const selector = (item) => ({
    ref: item.ref,
    ...(item.lines && item.selector !== item.ref ? {
      ...(item.path ? { path: item.path } : {}),
      lines: {
        start: item.lines.start,
        count: item.lines.end - item.lines.start + 1,
      },
    } : {}),
  });
  for (const claim of report.claims || []) {
    const detail = claim[1] || {};
    for (const item of AGENT_HANDOFF_CLAIM_CITATION_FIELDS.flatMap((lane) => detail[lane] || [])) {
      const lane = item?.selector_kind === "path" || item?.path
        ? "support"
        : (isGroundedCompatibilityEvidence(item) ? "proof" : "support");
      lanes[lane].push(selector(item));
    }
    for (const [item, reason] of detail.decoy || []) lanes.decoy.push({
      ...selector(item),
      why: reason,
    });
  }
  for (const lane of Object.keys(lanes)) {
    const seen = new Set();
    lanes[lane] = lanes[lane].filter((entry) => {
      const key = JSON.stringify([entry.ref, entry.path || null, entry.lines || null]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return lanes;
}

const claimLines = (report) => [...new Set(
  (report?.claims || [])
    .map((claim) => [claim?.[0], claim?.[1]?.prose].filter(Boolean).join(" — ").trim())
    .filter(Boolean),
)];
const constraintLines = (report) => [...new Set(
  (report?.constraints || []).map((constraint) => String(constraint || "").trim()).filter(Boolean),
)];

const GUIDELINE_LINE = /^\[guideline (\d+)\] ([\s\S]+)$/;
const CONTRACT_LINE = /^\[shared contract ([a-z][a-z0-9-]*)\] ([\s\S]+)$/;
const CONTRACT_OWNER = /^owner task: (.+)$/;
const CONTRACT_SCOPE_NOTE = /^(?:\[shared contract [a-z][a-z0-9-]*\] |For all shared contracts: )Ownership coordinates the interface;/;
// A line naming a policy-blocked file stays in the task's specification,
// where it is pruned and recorded as a constrained requirement.
const namesBlockedFile = (line) => pruneBlockedFileRequirements({ task_spec: line }).omissions.length > 0;

/** Background every developer task of the plan was given alike. */
function sharedPlanClaims(handoffs = []) {
  const developers = handoffs.filter((handoff) => handoff?.target?.role === "dev");
  if (developers.length < 2) return new Set();
  return new Set(claimLines(developers[0].report)
    .filter((line) => developers.every((handoff) => claimLines(handoff.report).includes(line)))
    .filter((line) => !namesBlockedFile(line)));
}

/**
 * The plan's shared layer as one developer task sees it: the background all
 * tasks share, the common guidelines that bind this task and the interfaces it
 * owns or uses, each listed once by its plan ID. The task's specification
 * keeps only its own assignment, which is the list the job is held to.
 */
export function planContextLayer(handoff, sharedClaims = new Set()) {
  const none = { lines: new Set(), text: "" };
  if (handoff?.target?.role !== "dev") return none;
  const lines = new Set();
  const background = claimLines(handoff.report).filter((line) => sharedClaims.has(line));
  const guidelines = [];
  const contracts = new Map();
  for (const line of constraintLines(handoff.report)) {
    if (namesBlockedFile(line)) continue;
    const guideline = GUIDELINE_LINE.exec(line);
    if (guideline) {
      guidelines.push(`[G${guideline[1]}] ${guideline[2]}`);
      lines.add(line);
      continue;
    }
    if (CONTRACT_SCOPE_NOTE.test(line)) { lines.add(line); continue; }
    const contract = CONTRACT_LINE.exec(line);
    if (!contract) continue;
    const entry = contracts.get(contract[1]) || { owner: null, declarations: [] };
    const owner = CONTRACT_OWNER.exec(contract[2]);
    if (owner) entry.owner = owner[1];
    else entry.declarations.push(contract[2]);
    contracts.set(contract[1], entry);
    lines.add(line);
  }
  for (const line of background) lines.add(line);
  if (!lines.size) return none;
  const interfaces = [...contracts].flatMap(([id, { owner, declarations }]) => [
    `[${id}] ${owner === handoff.id ? "this job implements it" : `implemented by task ${owner}; this job uses it as declared`}`,
    ...declarations.map((declaration) => `    ${declaration}`),
  ]);
  const text = [
    "PLAN CONTEXT (shared across this plan's jobs and listed by plan ID; background and boundaries for the work. This job's assignment is its own task.)",
    ...(background.length ? ["Background:", ...background.map((line) => `- ${line}`)] : []),
    ...(guidelines.length ? ["Guidelines that bind this job:", ...guidelines] : []),
    ...(interfaces.length ? ["Interfaces between jobs (an interface's names, paths, signatures and shapes are used exactly; it gives no right to edit another job's files):", ...interfaces] : []),
  ].join("\n");
  return { lines, text };
}

function plannerTaskSpec(handoff, layer = null) {
  const report = handoff.report || {};
  const sections = [];
  const summary = String(report.summary || handoff.intent || "").trim();
  if (summary) sections.push(summary);
  const claims = claimLines(report).filter((line) => !layer?.lines.has(line));
  if (claims.length > 0) {
    sections.push(`Material context:\n${claims.map((claim) => `- ${claim}`).join("\n")}`);
  }
  const constraints = constraintLines(report).filter((line) => !layer?.lines.has(line));
  if (constraints.length > 0) {
    sections.push(`Constraints:\n${constraints.map((constraint) => `- ${constraint}`).join("\n")}`);
  }
  return sections.join("\n\n") || String(handoff.intent || "").trim();
}


function boundedWords(value, maxWords = 30) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

function renderCompletionCompatibilityOutput(packet) {
  const completion = packet.completion || {};
  const status = String(completion.status || "COMPLETE").toUpperCase();
  const artificer = packet.profile === AGENT_HANDOFF_PROFILES.ARTIFICER_RESULT;
  const label = artificer ? "ARTIFICER RESULT" : "DEV RESULT";
  const summary = status === "VERIFIED_NO_CHANGE"
    ? "The requested end state already exists."
    : status === "PARTIAL"
      ? "Available assigned work was completed."
      : status === "BLOCKED"
        ? "Assigned work could not be completed."
        : artificer
          ? "All assigned deliverables were produced."
          : "All assigned work was completed.";
  let notes = "none";
  if (completion.verification_unavailable) {
    notes = `VERIFICATION_UNAVAILABLE: ${completion.verification_unavailable}`;
  } else if (completion.evidence_gap) {
    notes = `EVIDENCE_GAP: ${completion.evidence_gap}`;
  } else if (status === "VERIFIED_NO_CHANGE") {
    notes = completion.no_change_rationale;
  } else if (status === "PARTIAL") {
    notes = `Remaining: ${(completion.remaining_work || []).join("; ")}`;
  } else if (status === "BLOCKED") {
    notes = completion.blocker;
  }
  const result = `--- ${label} START ---\nstatus: ${status}\nsummary: ${summary}\nnotes: ${boundedWords(notes)}\n--- ${label} END ---`;
  const fileRequests = Array.isArray(completion.file_requests) ? completion.file_requests : [];
  if (fileRequests.length === 0) return result;
  const requestBlock = [
    "FILE_REQUEST:",
    ...fileRequests.map((request) => `- ${request.path} — ${request.reason}`),
    "FILE_REQUEST_END",
  ].join("\n");
  return `${requestBlock}\n${result}`;
}

export function plannerCompatibilityTasks(packet) {
  const indexes = new Map(packet.handoffs.map((handoff, index) => [handoff.id, index]));
  const sharedClaims = sharedPlanClaims(packet.handoffs);
  return packet.handoffs.map((handoff) => {
    const existingDependencies = handoff.depends_on.map(existingJobDependencyId).filter(id => id != null);
    const layer = planContextLayer(handoff, sharedClaims);
    const taskSpec = plannerTaskSpec(handoff, layer);
    const refs = evidenceRefs(handoff.report);
    const metadata = Object.fromEntries(
      AGENT_HANDOFF_PLANNER_REPORT_METADATA_KEYS
        .filter((key) => handoff.report[key] != null)
        .map((key) => [key, handoff.report[key]]),
    );
    const sharedContracts = handoff.report.constraints.flatMap((line) => {
      const match = /^\[shared contract ([a-z][a-z0-9-]*)\] owner task: (.+)$/.exec(line);
      return match ? [{ id: match[1], owner_task_id: match[2] }] : [];
    });
    const task = {
        _plan_task_id: handoff.id,
        ...(sharedContracts.length ? { _shared_contracts: sharedContracts } : {}),
        ...(layer.text ? { _shared_plan_context: layer.text } : {}),
        title: handoff.intent,
        task_spec: taskSpec,
        success_criteria: handoff.report.success_criteria.length ? handoff.report.success_criteria : [handoff.intent],
        depends_on_index: handoff.depends_on.filter(id => indexes.has(id)).map(id => indexes.get(id)),
        ...(existingDependencies.length ? { depends_on_job_ids: existingDependencies } : {}),
        task_mode: handoff.report.scope.task_mode || "code",
        files_to_modify: handoff.report.scope.files_to_modify || [],
        files_to_create: handoff.report.scope.files_to_create || [],
        files_to_delete: handoff.report.scope.files_to_delete || [],
        create_roots: handoff.report.scope.create_roots || [],
        ...(handoff.report.scope.output_root ? { output_root: handoff.report.scope.output_root } : {}),
        ...metadata,
        job_type: handoff.target.role === "artificer" ? "artificer" : handoff.target.role,
        ...(handoff.target.role === "human_input" ? { questions: handoff.report.questions } : {}),
        dev_brief: {
          source: "hash_ref_store",
          summary: handoff.report.summary,
          key_files: [...new Set([...(handoff.report.scope.key_files || []), ...(handoff.report.scope.files_to_modify || [])])],
          related_files: handoff.report.scope.related_files || [],
          planner_file_priorities: (handoff.report.scope.files_to_modify || []).map((path, index) => ({ path, rank: index + 1 })),
          ...refs,
        },
    };
    if (handoff.target.kind === "system" && handoff.target.role === "promote") {
      task.mappings = plannerPromoteMappings(handoff);
    }
    return task;
  });
}


export function renderAgentHandoffCompatibilityOutput(packet) {
  if (packet.completion && [AGENT_HANDOFF_PROFILES.DEV_RESULT, AGENT_HANDOFF_PROFILES.ARTIFICER_RESULT].includes(packet.profile)) {
    return renderCompletionCompatibilityOutput(packet);
  }
  if (packet.profile === AGENT_HANDOFF_PROFILES.PLANNER_PLAN) {
    const tasks = plannerCompatibilityTasks(packet);
    return `\`\`\`json\n${JSON.stringify(tasks, null, 2)}\n\`\`\``;
  }
  const first = packet.handoffs[0];
  const report = renderReport(first.report, {
    claimCode: packet.profile === AGENT_HANDOFF_PROFILES.RESEARCHER_REPORT,
  });
  if (packet.profile === AGENT_HANDOFF_PROFILES.ASSESSOR_VERDICT) {
    const reasons = [...new Set(
      [first.report.summary, ...first.report.claims.map((claim) => [claim[0], claim[1]?.prose].filter(Boolean).join(" — "))]
        .map((reason) => String(reason || "").trim())
        .filter(Boolean),
    )];
    const repair = String(first.report.payload?.repair || "").trim();
    const spawnJobs = packet.outcome === "fail" && repair
      ? [{
          job_type: "fix",
          title: "Fix assessed defect",
          payload: { instructions: repair },
        }]
      : [];
    return `\`\`\`json\n${JSON.stringify({
      verdict: packet.outcome,
      confidence: packet.confidence,
      reasons,
      spawn_jobs: spawnJobs,
      human_questions: first.report.questions,
      suggestions: [],
    }, null, 2)}\n\`\`\``;
  }
  if (packet.profile === AGENT_HANDOFF_PROFILES.DEV_RESULT) return `--- DEV RESULT START ---\n${report}\n--- DEV RESULT END ---`;
  if (packet.profile === AGENT_HANDOFF_PROFILES.ARTIFICER_RESULT) return `--- ARTIFICER RESULT START ---\n${report}\n--- ARTIFICER RESULT END ---`;
  if (packet.profile === AGENT_HANDOFF_PROFILES.RESEARCHER_PIPELINE) {
    return `\`\`\`json\n${JSON.stringify(researcherPacketToStructuredOutput(packet), null, 2)}\n\`\`\``;
  }
  return report;
}

