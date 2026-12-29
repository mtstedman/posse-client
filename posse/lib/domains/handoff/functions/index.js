import { AGENT_COORDINATION_MODE_VALUES } from "../../../catalog/setting-policy.js";
import { requirementRenderOptions } from "../../planning/functions/requirement-inheritance.js";
import { developerTestSelection } from "../../queue/functions/job-test-scope.js";
import { pruneTestHandoff } from "../../verification/functions/test-capability.js";
import { testRunner } from "../../testing/classes/TestRunnerClient.js";
import { pruneBlockedFileRequirements } from "../../runtime/functions/blocked-file-requirements.js";
// Handoff context builder + deterministic context enrichment.
//
// Two entry points:
//
//   buildHandoffPacket(job, opts) → handoff context packet
//     Assembles prompt/scope context from job + queue state.
//     Deterministic. No AI. Provider routing is deliberately out of band.
//
//   handoff({ recipient, data }) → enriched packet
//     Attaches filesystem context to a handoff packet or raw data.
//     Reads files, builds trees. Still deterministic, still no AI.
//
// This packet never selects a provider. AgentDispatcher owns provider routing.
//
// Internal steps (explicit, not magic):
//   1. normalizePayload    — validate, set defaults
//   2. attachEditableFiles — read files_to_modify from disk
//   3. attachRelatedFiles  — read related_files from disk
//   4. attachDirectoryTree — when recipient needs filesystem awareness
//   5. attachSourcePreload — bulk preload for roles without read tools
//   6. applyToolPolicy     — per-recipient permissions + budgets

import { SETTING_KEYS } from "../../../catalog/settings.js";
import { FINAL_REVIEW_DEFAULT_MODE } from "../../../catalog/final-review.js";
import { AGENT_CALL_CHILD_KINDS } from "../../../catalog/agent-call.js";
import { HANDOFF_SOURCE_EXTENSIONS } from "../../../catalog/files.js";
import { HANDOFF_TRAVERSAL_COMPLETION_CHECK_OBSERVATION_TYPE } from "../../../catalog/observation.js";

import fs from "fs";
import path from "path";
import { getAttempts, getAgentCallById, getDependencies, getIntSetting, getJob, getSetting, logEvent } from "../../queue/functions/index.js";
import { HANDOFF_PRELOAD_EDITABLE_FILE_BODIES_VALUES } from "../../settings/functions/catalog.js";
import "../../../shared/format/functions/json.js";
import { getSkillById, isSkillsEnabled, parseSkillIds, validateSkillIds } from "../../../shared/skills/functions/registry.js";
import { ASSESSABLE_JOB_TYPES, MUTATING_JOB_TYPES, DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { attachDiffNarrative, attachDiffNarrativeAsync } from "../../git/functions/diff-narrator.js";
import { buildMergeResolutionEvidenceAsync } from "../../git/functions/attempt-committed-files.js";
import { gitExec, gitExecAsync } from "../../git/functions/utils.js";
import { validateMutableRepoPath } from "../../runtime/functions/protected-paths.js";
import { assertTestContext } from "../../runtime/functions/test-context.js";
import { resolvePathWithin } from "../../../shared/scope/functions/path.js";
import { INDEXABLE_EXTENSIONS as INDEXABLE_EXTENSIONS_FROM_MODULE, buildSmartPreload as buildSmartPreloadFromModule, parseFunctions as parseFunctionsFromModule } from "./helpers/fn-index.js";
import { classifyFileRisk as classifyFileRiskFromModule, isHighRiskPath as isHighRiskPathFromModule, looksLikeConcreteRequestedFile, parseFileRequest as parseFileRequestFromModule, splitFileRequestsByRisk as splitFileRequestsByRiskFromModule } from "./helpers/file-request.js";
import { extractResearcherFiles as extractResearcherFilesFromModule, normalizeResearcherCitationTriage as normalizeResearcherCitationTriageFromModule, normalizeResearcherFilePriorities as normalizeResearcherFilePrioritiesFromModule, normalizeResearcherKeySymbols as normalizeResearcherKeySymbolsFromModule, parseResearcherStructuredOutput as parseResearcherStructuredOutputFromModule, researcherOutputNeedsHuman as researcherOutputNeedsHumanFromModule, sanitizeResearcherStructuredOutput as sanitizeResearcherStructuredOutputFromModule, researcherPacketToStructuredOutput as researcherPacketToStructuredOutputFromModule } from "./helpers/researcher-output.js";
import { detectPendingMergeAsync as detectPendingMergeAsyncFromModule } from "./helpers/merge-state.js";
import { buildMemoryPrefetchNotice as buildMemoryPrefetchNoticeFromModule, buildStep0Context as buildStep0ContextFromModule, loadMemorySurfaceAsync as loadMemorySurfaceAsyncFromModule, memorySurfaceInputKey, loadRelevantInsightsAsync as loadRelevantInsightsAsyncFromModule, loadRelevantInsights as loadRelevantInsightsFromModule } from "./helpers/insights-step0.js";
import { assertHandoffScopePreflight as assertHandoffScopePreflightFromModule, hasWritableScope as hasWritableScopeFromModule, isZeroEditCodeTask as isZeroEditCodeTaskFromModule } from "./helpers/scope-preflight.js";
import { attachAtlasAssessorPrefetch as attachAtlasAssessorPrefetchFromModule, attachAtlasDbPrefetch as attachAtlasDbPrefetchFromModule, attachAtlasPlannerSlice as attachAtlasPlannerSliceFromModule, attachAtlasResearcherPrefetch as attachAtlasResearcherPrefetchFromModule, classifyAtlasPrefetchCoverage as classifyAtlasPrefetchCoverageFromModule, collectAtlasCoveredFiles as collectAtlasCoveredFilesFromModule, renderAtlasHandoffSectionsWithMeta as renderAtlasHandoffSectionsWithMetaFromModule, resolveAtlasHandoffState as resolveAtlasHandoffStateFromModule } from "./helpers/atlas-context.js";
import { materializeRenderedLifecycleCoverage } from "./helpers/lifecycle-prefetch.js";
import { handoffPrefetchObservationContext } from "./helpers/observation-context.js";
import { classifyAtlasFailure } from "../../integrations/functions/atlas-embedded.js";
import { DEFAULT_DEV_MODE, DEFAULT_FIX_DEV_MODE, normalizeDevMode, renderSelectedDevModeContract } from "../../../shared/policies/functions/dev-modes.js";
import { runWithObservationContext, getObservationContext, recordObservation } from "../../observability/functions/observations.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { createWorkspaceSkipDirs } from "../../runtime/functions/workspace-skip.js";
import { getAtlasHandoffPrefetchTimeoutMs, getFixScopeHandoffGuardMode } from "../../settings/functions/tunables.js";
import { issueHandoffTraversalRefsForCurrentCall, packetToContextString as packetToContextStringFromModule, packetToDynamicContextString as packetToDynamicContextStringFromModule } from "./helpers/context-render.js";
import { expandHashRefHandoffPacketForDevBrief } from "./helpers/hash-ref-packet.js";
import { DEFAULT_TRAVERSAL_COMPLETION_MAX_CHARS, buildTraversalCompletionCheck as buildTraversalCompletionCheckFromModule } from "./helpers/traversal-completeness.js";
import { attachCreatableFiles as attachCreatableFilesFromModule, attachDirectoryTree as attachDirectoryTreeFromModule, attachEditableFiles as attachEditableFilesFromModule, attachRelatedFiles as attachRelatedFilesFromModule, attachSourcePreload as attachSourcePreloadFromModule, collectSourceFiles as collectSourceFilesFromModule, directoryTree as directoryTreeFromModule, readFile as readFileFromModule } from "./helpers/file-attach.js";
import { materializeWritingScope as materializeWritingScopeFromModule } from "./helpers/file-materialization.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { getDefaultRemoteComposer } from "../../remote/classes/RemoteComposer.js";
import { getPosseRemoteMode, getPosseRemoteTimeoutMs } from "../../remote/functions/mode.js";
import { providerRoleForJobType } from "../../providers/functions/roles.js";

const SLOW_HANDOFF_STEP_MS = 1000;
const HANDOFF_TIMEOUT_GRACE_MS = 2000;

function positiveIntFromEnv(names = [], fallback = null) {
  for (const name of names) {
    const value = process.env?.[name];
    const parsed = Number.parseInt(String(value || "").trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function atlasHandoffPrefetchTimeoutMs() {
  return getAtlasHandoffPrefetchTimeoutMs();
}

function remoteCompileHandoffTimeoutMs() {
  const configured = positiveIntFromEnv(["POSSE_HANDOFF_REMOTE_COMPILE_TIMEOUT_MS"], null);
  if (configured) return configured;
  return Math.max(1000, getPosseRemoteTimeoutMs() + HANDOFF_TIMEOUT_GRACE_MS);
}

async function timeHandoffStep(packet, label, fn, {
  warnMs = SLOW_HANDOFF_STEP_MS,
  timeoutMs = null,
  timeoutGraceMs = 0,
} = {}) {
  const startedAt = Date.now();
  let timer = null;
  let graceTimer = null;
  try {
    const runPromise = Promise.resolve().then(fn);
    const timeout = Number(timeoutMs);
    if (Number.isFinite(timeout) && timeout > 0) {
      const settledPromise = runPromise.then(
        (value) => ({ status: "fulfilled", value }),
        (error) => ({ status: "rejected", error }),
      );
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          const err = new Error(`Handoff step ${label} timed out after ${timeout}ms.`);
          err.code = "HANDOFF_STEP_TIMEOUT";
          err.step = label;
          err.timeoutMs = timeout;
          resolve({ status: "timeout", error: err });
        }, timeout);
        timer.unref?.();
      });
      const first = await Promise.race([settledPromise, timeoutPromise]);
      if (first.status === "fulfilled") return first.value;
      if (first.status === "rejected") throw first.error;

      const grace = Number(timeoutGraceMs);
      if (Number.isFinite(grace) && grace > 0) {
        const gracePromise = new Promise((resolve) => {
          graceTimer = setTimeout(() => resolve({ status: "grace_expired" }), grace);
          graceTimer.unref?.();
        });
        const late = await Promise.race([settledPromise, gracePromise]);
        if (late.status === "fulfilled") return late.value;
        if (late.status === "rejected") throw late.error;
      }
      throw first.error;
    }
    return await runPromise;
  } finally {
    if (timer) clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    const durationMs = Date.now() - startedAt;
    if (durationMs >= warnMs) {
      log.warn("handoff", "Handoff step was slow", {
        role: packet?.recipient || null,
        label,
        durationMs,
        job_id: packet?.job_id ?? packet?.jobId ?? null,
        work_item_id: packet?.work_item_id ?? packet?.workItemId ?? null,
      });
    }
  }
}

export const __testTimeHandoffStep = timeHandoffStep;

function formatHandoffStepFailure(err) {
  const message = err?.message || String(err || "unknown handoff failure");
  return String(message).split(/\r?\n/)[0].slice(0, 300);
}

function copyAtlasPrefetchFields(target, source) {
  for (const key of [
    "atlas_assessment_baseline",
    "atlas_db_context",
    "atlas_nearby_guides",
    "atlas_research_context",
    "atlas_slice_candidates",
    "atlas_slice_context",
    "atlas_slice_prefetch_attempted",
  ]) {
    if (Object.prototype.hasOwnProperty.call(source, key)) target[key] = source[key];
    else delete target[key];
  }
}

// ─── Config ──────────────────────────────────────────────────────────────────

const SKIP_DIRS = createWorkspaceSkipDirs();

const SOURCE_EXTENSIONS = HANDOFF_SOURCE_EXTENSIONS;

const DEFAULT_MAX_PROMPT_CHARS = 600000;
const MAX_FILE_SIZE = 150000;
const MAX_PRELOAD_TOTAL = 80000;
const MAX_SMART_PRELOAD_SIZE = 200000;
const MAX_RELATED_FILES_TOTAL = 400000;
const MAX_ATLAS_FALLBACK_FILES = 12;

function _normalizeFixScopePath(value = "") {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function _looksLikeFixScopePath(value = "") {
  const normalized = _normalizeFixScopePath(value);
  if (!normalized || /\s/.test(normalized)) return false;
  if (!looksLikeConcreteRequestedFile(normalized)) return false;
  if (validateMutableRepoPath(normalized, "fix_scope") != null) return false;
  return true;
}

function _collectFixScopeCandidates(text = "") {
  const source = String(text || "");
  const candidates = new Set();
  for (const match of source.matchAll(/`([^`\r\n]+)`/g)) {
    const value = _normalizeFixScopePath(match[1]);
    if (_looksLikeFixScopePath(value)) candidates.add(value);
  }
  for (const match of source.matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\b/g)) {
    const value = _normalizeFixScopePath(match[1]);
    if (_looksLikeFixScopePath(value)) candidates.add(value);
  }
  return [...candidates];
}

function _looksLikeReadOnlyCopySourceMention(source, candidate) {
  const haystack = String(source || "").toLowerCase();
  const needle = String(candidate || "").toLowerCase();
  if (!haystack || !needle) return false;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    const before = haystack.slice(Math.max(0, index - 60), index);
    if (/\b(?:copy|copies|copied|originals?|source)\s+(?:of|from)\s+[`"']?\s*$/.test(before)) return true;
    if (/\bfrom\s+[`"']?\s*$/.test(before)) return true;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return false;
}

function _extractFixInstructionEditTargets(text = "") {
  // A failed command is execution evidence, not an instruction to edit its
  // runner. Otherwise generic "repair the change" prose near a receipt
  // acquires the shared runner's write lane for every unrelated feature.
  const source = String(text || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*(?:Command|Working directory):[^\r\n]*$/gm, "")
    // Stack frames and compact failure summaries are evidence, not edit
    // instructions. Keep explicit prose such as "Fix src/a.js:12" intact.
    .replace(/^\s*(?:at |test at |File ")[^\r\n]*$/gm, "")
    .replace(/^[ \t]*- [^\r\n]*\([^\r\n)]*:\d+(?::\d+)?\):[^\r\n]*$/gm, "")
    .replace(/^[ \t]*(?:\w*Error(?: \[[^\]]+\])?:|PASS:|FAIL:|[✖✔])[^\r\n]*$/gm, "");
  if (!source.trim()) return [];
  const lowerSource = source.toLowerCase();
  const targets = [];
  const editWord = String.raw`(?:add|update|modify|edit|fix|implement|adjust|change|patch|repair|replace|overwrite|guard|harden)`;
  const deleteWord = String.raw`(?:delete|remove|rollback|revert|restore|drop|prune)`;
  const createWord = String.raw`(?:create|new file|write|generate|missing|does not exist)`;

  for (const candidate of _collectFixScopeCandidates(source)) {
    if (_looksLikeReadOnlyCopySourceMention(source, candidate)) continue;
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wrapped = `[ \\t"'\\x60]*${escaped}[ \\t"'\\x60]*`;
    const editBeforeRe = new RegExp(`${editWord}(?:[ \\t]+(?:the[ \\t]+file|file|target|module|tests?[ \\t]+in|validation[ \\t]+in))?[ \\t]+${wrapped}`, "i");
    const editAfterRe = new RegExp(`${wrapped}[^\\r\\n]{0,120}\\b${editWord}(?:ed|ing)?\\b`, "i");
    let inferredEdit = editBeforeRe.test(source) || editAfterRe.test(source);
    if (!inferredEdit) {
      const idx = lowerSource.indexOf(candidate.toLowerCase());
      if (idx >= 0) {
        // An edit verb on a neighboring line must not grant this path. In
        // particular generic repair prose can precede an unrelated receipt.
        const lineStart = lowerSource.lastIndexOf("\n", idx) + 1;
        const nextLine = lowerSource.indexOf("\n", idx);
        const context = lowerSource.slice(Math.max(lineStart, idx - 90), Math.min(nextLine < 0 ? lowerSource.length : nextLine, idx + candidate.length + 90));
        const mentionsCreateOnly = new RegExp(`\\b${createWord}\\b`, "i").test(context);
        const mentionsDeleteOnly = new RegExp(`\\b${deleteWord}\\b`, "i").test(context);
        const mentionsEdit = new RegExp(`\\b${editWord}\\b`, "i").test(context);
        inferredEdit = mentionsEdit && !mentionsCreateOnly && !mentionsDeleteOnly;
      }
    }
    if (inferredEdit) targets.push(candidate);
  }

  return [...new Set(targets)];
}

export function applyFixScopeHandoffGuard(packet) {
  if (!packet || packet.job_type !== "fix") return [];
  const mode = getFixScopeHandoffGuardMode();
  if (mode === "off") return [];
  const rawPayload = packet._raw_payload || {};
  if (!packet._raw_payload) packet._raw_payload = rawPayload;
  // Coordinated contract repairs already split authority between producer and
  // consumer. References to the other party are evidence, never new grants.
  if (rawPayload._contract_owner_repair || rawPayload._contract_owner_repair_request || rawPayload._contract_consumer_repair) return [];
  const instructionText = [
    rawPayload.fix_instructions,
    rawPayload.instructions,
    packet.fix_instructions,
    packet.instructions,
  ].map((value) => String(value || "").trim()).filter(Boolean).join("\n\n");
  if (!instructionText || !packet.cwd) return [];

  const existing = new Set([
    ...(Array.isArray(packet.files_to_modify) ? packet.files_to_modify : []),
    ...(Array.isArray(packet.files_to_create) ? packet.files_to_create : []),
    ...(Array.isArray(packet.files_to_delete) ? packet.files_to_delete : []),
  ].map(_normalizeFixScopePath).filter(Boolean));
  // Files the packet itself carries as read-only references are evidence the
  // instructions may cite next to an edit verb ("update a.js to match b.js").
  // A mention never turns one into write scope; widening to it needs an
  // explicit files_to_modify entry or a scope request.
  const references = new Set([
    packet.related_files,
    packet.dev_brief?.key_files,
    packet.dev_brief?.related_files,
    rawPayload.related_files,
    rawPayload.dev_brief?.key_files,
    rawPayload.dev_brief?.related_files,
  ].flatMap((list) => (Array.isArray(list) ? list : []))
    .map((entry) => _normalizeFixScopePath(typeof entry === "string" ? entry : entry?.path))
    .filter(Boolean));
  const inferred = [];
  for (const candidate of _extractFixInstructionEditTargets(instructionText)) {
    if (existing.has(candidate) || references.has(candidate)) continue;
    const fullPath = resolvePathWithin(packet.cwd, candidate, { allowEqual: false });
    if (!fullPath) continue;
    try {
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    } catch {
      continue;
    }
    inferred.push(candidate);
  }
  if (inferred.length === 0) return [];

  const uniqueInferred = [...new Set(inferred)];
  if (mode === "enforce") {
    packet.fix_scope_guard_blocked = uniqueInferred;
    recordObservation({
      work_item_id: packet.work_item_id || null,
      job_id: packet.job_id || null,
      observation_type: "handoff.fix_scope_guard_blocked",
      summary: `Blocked ${uniqueInferred.length} inferred fix instruction target(s) from broadening files_to_modify`,
      detail: { files_to_modify_blocked: uniqueInferred, mode },
    });
    throw new Error(
      `Fix handoff scope guard blocked inferred write-scope expansion: ${uniqueInferred.join(", ")}. ` +
      `Add the file(s) to files_to_modify explicitly or set fix_scope_handoff_guard=warn.`,
    );
  }

  const added = [];
  for (const candidate of uniqueInferred) {
    packet.files_to_modify.push(candidate);
    packet._raw_payload.files_to_modify = [...(packet._raw_payload.files_to_modify || []), candidate];
    existing.add(candidate);
    added.push(candidate);
  }
  if (added.length > 0) {
    packet.files_to_modify = [...new Set(packet.files_to_modify.map(_normalizeFixScopePath).filter(Boolean))];
    packet._raw_payload.files_to_modify = packet.files_to_modify;
    packet.fix_scope_guard_added = added;
    try {
      log.warn(
        "handoff",
        `WARN fix_scope_handoff_guard=warn WIDENED WRITE SCOPE: added ${added.length} path(s) inferred from fix_instructions to files_to_modify: ${added.join(", ")}`,
        {
          wiId: packet.work_item_id || null,
          jobId: packet.job_id || null,
          files_to_modify_added: added,
          mode,
        },
      );
    } catch {
      // File logging is best effort only.
    }
    recordObservation({
      work_item_id: packet.work_item_id || null,
      job_id: packet.job_id || null,
      observation_type: "handoff.fix_scope_guard",
      summary: `Fix scope guard (warn mode) widened write scope: added ${added.length} fix instruction target(s) to files_to_modify`,
      detail: { files_to_modify_added: added, mode },
    });
  }
  return added;
}

function _positiveIntegerSetting(key, fallback) {
  const parsed = Number.parseInt(String(getSetting(key) || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function _maxFileSize() {
  return _positiveIntegerSetting("handoff_max_file_bytes", MAX_FILE_SIZE);
}

function _maxPreloadTotal() {
  return _positiveIntegerSetting(SETTING_KEYS.HANDOFF_MAX_PRELOAD_TOTAL_BYTES, MAX_PRELOAD_TOTAL);
}

function _maxRelatedFilesTotal() {
  return _positiveIntegerSetting("handoff_max_related_files_total_bytes", MAX_RELATED_FILES_TOTAL);
}

function _maxPromptChars() {
  return _positiveIntegerSetting("handoff_max_prompt_chars", DEFAULT_MAX_PROMPT_CHARS);
}

function _maxContextChars() {
  const explicit = getIntSetting(SETTING_KEYS.HANDOFF_MAX_CONTEXT_CHARS, NaN);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const promptCap = _maxPromptChars();
  if (Number.isFinite(promptCap) && promptCap > 0) {
    return Math.max(20000, Math.floor(promptCap * 0.65));
  }
  return 120000;
}

function _editableFilePreloadMode() {
  const raw = String(getSetting(SETTING_KEYS.HANDOFF_PRELOAD_EDITABLE_FILE_BODIES) || "off").trim().toLowerCase();
  return new Set(HANDOFF_PRELOAD_EDITABLE_FILE_BODIES_VALUES).has(raw) ? raw : "off";
}

// ─── Tool Policies (per-recipient) ──────────────────────────────────────────

// Tool policies per recipient. Controls context assembly decisions:
//   allow_read=false  → preload source files for single-call/no-read roles
//   allow_read=true   → skip bulk source preload (agent has read tools at runtime)
// Must match actual runtime tool grants in the Claude and OpenAI providers.
const TOOL_POLICIES = {
  researcher: { allow_read: true,  allow_write: false, allow_shell: false, allow_tests: false, fallback_reads: 0 },  // Gateway owns the Atlas read_file or non-Atlas chain protocol.
  planner:    { allow_read: true,  allow_write: false, allow_shell: false, allow_tests: false, fallback_reads: 0 },  // read-only deterministic tools
  assessor:   { allow_read: true,  allow_write: false, allow_shell: true,  allow_tests: true,  fallback_reads: 4 },  // has verification/test tools and read-only Bash
  dev:        { allow_read: true,  allow_write: true,  allow_shell: true,  allow_tests: true,  fallback_reads: 3 },
  artificer:  { allow_read: true,  allow_write: true,  allow_shell: true,  allow_tests: false, fallback_reads: 0 },  // writes to output_root, bash for transforms
};

function _sanitizePayloadForRecipient(recipient, payload = {}) {
  if (!payload || typeof payload !== "object") return payload;
  let sanitized = Object.fromEntries(Object.entries(payload).filter(([key]) => !key.startsWith("_plan_")));
  const internalPolicyKeys = [
    "_assess_model_tier",
    "_assess_model_name",
    "_assess_reasoning_effort",
    "_assess_pass_confidence_floor",
    "_execution_policy",
  ];
  if (internalPolicyKeys.some((key) => Object.prototype.hasOwnProperty.call(sanitized, key))) {
    sanitized = { ...sanitized };
    for (const key of internalPolicyKeys) delete sanitized[key];
  }
  if (recipient === "dev" && sanitized?.needs_image_generation) {
    sanitized = { ...sanitized, needs_image_generation: false };
  }
  if (recipient !== "dev" && sanitized?.dev_brief) {
    sanitized = { ...sanitized };
    delete sanitized.dev_brief;
  }
  if (recipient !== "dev" && sanitized?.hash_ref_packet) {
    sanitized = { ...sanitized };
    delete sanitized.hash_ref_packet;
  }
  delete sanitized._blocked_file_requirements;
  delete sanitized._requirement_contracts;
  delete sanitized._own_requirement_digests;
  return pruneBlockedFileRequirements(sanitized).payload;
}

function _resolveFallbackReadBudget(recipient, baseFallbackReads, hints = {}) {
  if (hints.allow_fallback_reads != null) return hints.allow_fallback_reads;
  const settingKey = `${recipient}_fallback_reads`;
  const raw = getSetting(settingKey);
  if (raw == null || raw === "") return baseFallbackReads;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return baseFallbackReads;
  return Math.max(0, parsed);
}

function _firstAtlasPrefetchErrorLine(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (!text) continue;
    return text.split(/\r?\n/)[0].slice(0, 300);
  }
  return null;
}

export function shouldAtlasPrefetchUseDeterministicFallback(failureReason) {
  const text = String(failureReason || "").toLowerCase();
  if (!text) return true;
  // A malformed prefetch request is a caller/tool-contract problem, not proof
  // that the ATLAS backend is down. Keep tools available so the model can make
  // a valid targeted retrieval instead of being forced into fallback-only mode.
  if (text.includes("bad parameter")) return false;
  return true;
}

export function hasWritableScope(scope = {}) {
  return hasWritableScopeFromModule(scope);
}

export function isZeroEditCodeTask(scope = {}) {
  return isZeroEditCodeTaskFromModule(scope);
}

export function assertHandoffScopePreflight(packet) {
  return assertHandoffScopePreflightFromModule(packet);
}

export async function materializeWritingScope(packet) {
  return materializeWritingScopeFromModule(packet);
}

export function sanitizePendingMergeConflicts(cwd, conflicts = []) {
  const safe = [];
  const invalid = [];
  for (const rawConflict of Array.isArray(conflicts) ? conflicts : []) {
    const conflict = String(rawConflict || "").replace(/\\/g, "/").trim();
    if (!conflict) continue;
    if (path.isAbsolute(conflict) || /^[A-Za-z]:\//.test(conflict)) {
      invalid.push(conflict);
      continue;
    }
    const fullPath = resolvePathWithin(cwd, conflict, { allowEqual: false });
    if (!fullPath) {
      invalid.push(conflict);
      continue;
    }
    safe.push(conflict);
  }
  return { safe, invalid };
}

// ─── Risk classification (deterministic from job_type) ───────────────────────

const MUTATING_TYPES = MUTATING_JOB_TYPES;
const ASSESSABLE_TYPES = ASSESSABLE_JOB_TYPES;

// ─── Internal: file reading ──────────────────────────────────────────────────

/**
 * Detect a pending merge in a worktree (from rebase-on-lease that hit conflicts).
 * Returns { targetHash, mergeMsg, conflicts } or null when no merge is pending.
 * Uses git plumbing directly — works for both main repos and linked worktrees.
 */
export async function detectPendingMergeAsync(cwd) {
  return detectPendingMergeAsyncFromModule(cwd);
}

function _readFile(relPath, cwd, opts = {}) {
  return readFileFromModule(relPath, cwd, {
    fs,
    resolvePathWithin,
    maxFileSize: opts.maxFileSize || _maxFileSize(),
  });
}

// --- Function Index Parser ---------------------------------------------------
// Delegated to helper module; keep local wrappers for stable test/consumer exports.

const INDEXABLE_EXTENSIONS = INDEXABLE_EXTENSIONS_FROM_MODULE;

function _parseFunctions(raw) {
  return parseFunctionsFromModule(raw);
}

function _buildSmartPreload(raw, taskSpec) {
  return buildSmartPreloadFromModule(raw, taskSpec);
}

export function buildSmartPreload(raw, taskSpec) {
  return _buildSmartPreload(raw, taskSpec);
}

function _directoryTree(dir, maxDepth = 2) {
  return directoryTreeFromModule(dir, {
    fs,
    path,
    skipDirs: SKIP_DIRS,
    maxDepth,
  });
}

function _collectSourceFiles(dir) {
  return collectSourceFilesFromModule(dir, {
    fs,
    path,
    skipDirs: SKIP_DIRS,
    sourceExtensions: SOURCE_EXTENSIONS,
    maxPreloadTotal: _maxPreloadTotal(),
    maxFileSize: _maxFileSize(),
  });
}

// ─── Internal: enrichment steps ──────────────────────────────────────────────

function _attachEditableFiles(packet) {
  return attachEditableFilesFromModule(packet, {
    fs,
    path,
    resolvePathWithin,
    indexableExtensions: INDEXABLE_EXTENSIONS,
    maxSmartPreloadSize: MAX_SMART_PRELOAD_SIZE,
    maxFileSize: _maxFileSize(),
    buildSmartPreload: _buildSmartPreload,
    readFile: _readFile,
    preloadMode: _editableFilePreloadMode(),
    forcePreload: !!packet.pending_merge,
  });
}
function _attachCreatableFiles(packet) {
  return attachCreatableFilesFromModule(packet, {
    readFile: _readFile,
  });
}
export function applyDeterministicDeletes(packet) {
  const cwd = packet?.cwd || process.cwd();
  const targets = Array.isArray(packet?.files_to_delete) ? packet.files_to_delete : [];
  const deleted = [];
  const alreadyAbsent = [];
  const failed = [];

  for (const relPath of targets) {
    const normalized = String(relPath || "").replace(/\\/g, "/").trim();
    if (!normalized) continue;
    const protectedErr = validateMutableRepoPath(normalized, "files_to_delete");
    if (protectedErr) {
      failed.push({ path: normalized, reason: protectedErr });
      continue;
    }
    const fullPath = resolvePathWithin(cwd, normalized, { allowEqual: false });
    if (!fullPath) {
      failed.push({ path: normalized, reason: "outside project scope" });
      continue;
    }
    try {
      if (!fs.existsSync(fullPath)) {
        alreadyAbsent.push(normalized);
        continue;
      }
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        failed.push({ path: normalized, reason: "not a file" });
        continue;
      }
      fs.unlinkSync(fullPath);
      deleted.push(normalized);
    } catch (err) {
      failed.push({ path: normalized, reason: err?.message || String(err) });
    }
  }

  packet.deleted_files_applied = deleted;
  packet.deleted_files_absent = alreadyAbsent;
  packet.delete_failures = failed;
  return { deleted, alreadyAbsent, failed };
}

function _attachRelatedFiles(packet) {
  return attachRelatedFilesFromModule(packet, {
    readFile: _readFile,
    maxRelatedFilesTotal: _maxRelatedFilesTotal(),
  });
}

export function attachRequestedContext(packet, paths) {
  // An explicit follow-up read is different from speculative prefetch. Reuse
  // the bounded file attachment path without rebuilding the original handoff.
  const editable = new Set([...(packet.files_to_modify || []), ...(packet.files_to_create || [])]);
  const requested = [...new Set(paths)];
  const writable = { cwd: packet.cwd, files_to_modify: [], related_files: requested.filter(p => editable.has(p)) };
  _attachRelatedFiles(writable);
  const delta = {
    cwd: packet.cwd, context_hints: packet.context_hints,
    files_to_modify: requested.filter(p => editable.has(p)),
    editable_files: writable.related_files_content,
    editable_file_metadata: Object.fromEntries(Object.keys(writable.related_files_content).map(p => [p, { exists: true, contentPreloaded: true, preloadKind: "full" }])),
    related_files: requested.filter(p => !editable.has(p)),
  };
  attachRelatedFilesFromModule(delta, {
    readFile: _readFile,
    maxRelatedFilesTotal: Math.max(0, _maxRelatedFilesTotal() - writable.related_files_total_bytes),
  });
  delta.related_files_dropped = [...writable.related_files_dropped, ...delta.related_files_dropped];
  Object.assign(packet.editable_files ||= {}, delta.editable_files);
  Object.assign(packet.editable_file_metadata ||= {}, delta.editable_file_metadata);
  Object.assign(packet.related_files_content ||= {}, delta.related_files_content);
  return packetToDynamicContextStringFromModule(delta);
}
function _attachDirectoryTree(packet) {
  return attachDirectoryTreeFromModule(packet, {
    directoryTree: _directoryTree,
  });
}
function _attachSourcePreload(packet) {
  return attachSourcePreloadFromModule(packet, {
    collectSourceFiles: _collectSourceFiles,
    readFile: _readFile,
  });
}

function _fallbackTaskSpec(packet) {
  const payload = packet?._raw_payload || {};
  return [
    payload.task_spec,
    payload.instructions,
    packet?.title,
    packet?.project_context,
  ].map((value) => String(value || "").trim()).filter(Boolean).join("\n\n").slice(0, 2000);
}

function _collectAtlasFallbackCandidateFiles(packet) {
  const candidates = [];
  const push = (value) => {
    const normalized = String(value || "").replace(/\\/g, "/").trim();
    if (normalized) candidates.push(normalized);
  };

  // NOTE: files_to_modify are intentionally NOT collected here. Editable targets
  // are owned by the editable-file subsystem (attachEditableFiles), which honors
  // the configured preload mode (off/small/always) and emits smart_preloads. Pulling
  // them into the ATLAS fallback would bypass that mode and leak full bodies even
  // when editable preload is disabled.
  for (const file of packet?.atlas_slice_candidates?.filePaths || []) push(file);
  for (const card of packet?.atlas_slice_candidates?.cards || []) push(card?.file);
  for (const file of packet?.atlas_slice_context?.filePaths || []) push(file);
  for (const card of packet?.atlas_slice_context?.cards || []) push(card?.file);
  for (const file of packet?.related_files || []) push(file);

  return [...new Set(candidates)].slice(0, MAX_ATLAS_FALLBACK_FILES);
}

function _attachAtlasFallbackSmartContext(packet) {
  if (!packet?.cwd) return;
  const taskSpec = _fallbackTaskSpec(packet);
  const files = {};
  const dropped = [];
  for (const relPath of _collectAtlasFallbackCandidateFiles(packet)) {
    if (
      packet.editable_files?.[relPath] ||
      packet.smart_preloads?.[relPath] ||
      packet.related_files_content?.[relPath] ||
      packet.source_files?.[relPath]
    ) {
      continue;
    }
    const fullPath = resolvePathWithin(packet.cwd, relPath, { allowEqual: false });
    if (!fullPath) {
      dropped.push({ path: relPath, reason: "outside_project_scope" });
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        dropped.push({ path: relPath, reason: "not_a_file" });
        continue;
      }
      if (INDEXABLE_EXTENSIONS.has(ext) && taskSpec && stat.size > 0) {
        const smartRead = _readFile(relPath, packet.cwd, { maxFileSize: MAX_SMART_PRELOAD_SIZE });
        if (smartRead?.exists && smartRead.content) {
          const smart = _buildSmartPreload(smartRead.content, taskSpec);
          if (smart) {
            files[relPath] = { mode: "smart", smart };
            continue;
          }
        }
      }
    } catch {
      // Fall through to the normal guarded reader so we still get a reason.
    }
    const result = _readFile(relPath, packet.cwd);
    if (result?.exists && result.content) {
      files[relPath] = { mode: "full", content: result.content };
    } else if (result?.truncated) {
      dropped.push({ path: relPath, reason: "file_too_large" });
    } else if (result?.binary) {
      dropped.push({ path: relPath, reason: "binary" });
    } else if (result?.empty) {
      dropped.push({ path: relPath, reason: "empty" });
    } else {
      dropped.push({ path: relPath, reason: "missing_or_unreadable" });
    }
  }

  packet.atlas_fallback_context = {
    ok: Object.keys(files).length > 0,
    files,
    dropped,
    candidateFiles: _collectAtlasFallbackCandidateFiles(packet),
  };
}
function _resolveAtlasHandoffState(recipient, packet, { providerName = null } = {}) {
  return resolveAtlasHandoffStateFromModule(recipient, packet, { providerName });
}

// Test-only seam: the real planner-slice prefetch requires a warm ATLAS index
// for the handoff cwd, which hermetic test runners don't have. Tests that
// exercise the ATLAS-active handoff wiring (fallback gating, tree suppression,
// pruning-section rendering) stub the prefetch here with a deterministic
// success/failure shape instead of depending on developer-machine index state.
let _atlasPlannerSlicePrefetchOverride = null;

export function __testSetAtlasPlannerSlicePrefetch(fn = null) {
  assertTestContext("__testSetAtlasPlannerSlicePrefetch");
  _atlasPlannerSlicePrefetchOverride = typeof fn === "function" ? fn : null;
}

async function _attachAtlasPlannerSlice(packet) {
  if (_atlasPlannerSlicePrefetchOverride) return _atlasPlannerSlicePrefetchOverride(packet);
  return attachAtlasPlannerSliceFromModule(packet);
}

async function _attachAtlasAssessorPrefetch(packet) {
  return attachAtlasAssessorPrefetchFromModule(packet);
}

async function _attachAtlasResearcherPrefetch(packet) {
  return attachAtlasResearcherPrefetchFromModule(packet);
}

async function _attachAtlasDbPrefetch(packet) {
  return attachAtlasDbPrefetchFromModule(packet);
}

function _atlasHandoffPrefetchAllowed(packet) {
  const values = [
    packet?.context_hints?.allow_atlas_handoff_prefetch,
    packet?.context_hints?.allowAtlasHandoffPrefetch,
    packet?._raw_payload?.allow_atlas_handoff_prefetch,
    packet?._raw_payload?.allowAtlasHandoffPrefetch,
  ];
  const explicit = values.find((value) => value !== undefined && value !== null);
  if (explicit !== undefined) {
    const payloadAllowed = typeof explicit === "string"
      ? !["0", "false", "no", "off"].includes(explicit.trim().toLowerCase())
      : explicit !== false && explicit !== 0;
    if (!payloadAllowed) {
      return { allowed: false, reason: "allow_atlas_handoff_prefetch=false", source: "payload" };
    }
  }
  const settingMode = String(getSetting(SETTING_KEYS.ATLAS_HANDOFF_PREFETCH) || "on").trim().toLowerCase();
  if (settingMode === "off") {
    return { allowed: false, reason: "atlas_handoff_prefetch=off", source: "setting" };
  }
  return { allowed: true, reason: null, source: null };
}

function _applyToolPolicy(recipient, packet, { readSetting = getSetting, reviewerChildIdentity = null } = {}) {
  const base = TOOL_POLICIES[recipient] || TOOL_POLICIES.dev;
  const hints = packet.context_hints || {};

  packet.tool_policy = {
    allow_read: base.allow_read,
    allow_write: base.allow_write,
    allow_shell: base.allow_shell,
    allow_tests: base.allow_tests,
  };

  packet.budgets = {
    fallback_reads_remaining: _resolveFallbackReadBudget(recipient, base.fallback_reads, hints),
    // A budget the harness set explicitly (tier bonus, scope raise, retry
    // step) is a deliberate escalation; a role default is only a default.
    // The remote composer clamps role defaults, never harness escalations.
    fallback_reads_source: hints.allow_fallback_reads != null ? "harness" : "role_default",
  };

  const coordinationMode = String(readSetting(SETTING_KEYS.AGENT_COORDINATION_MODE) || "handoff")
    .trim()
    .toLowerCase();
  const handoffEnabled = coordinationMode === "handoff" || coordinationMode === "subagents";
  const subAgentEnabled = coordinationMode === "subagents"
    && ["researcher", "dev", "artificer"].includes(recipient)
    && packet.job_type !== "fix";
  const dispatchAgentEnabled = coordinationMode === "subagents"
    && ["researcher", "planner"].includes(recipient);
  // The dev/fix close-out review gates the terminal handoff, so it needs the
  // handoff protocol and a writing developer.
  const finalReviewEnabled = handoffEnabled
    && recipient === "dev"
    && base.allow_write === true
    && String(readSetting(SETTING_KEYS.FINAL_REVIEW_MODE) || FINAL_REVIEW_DEFAULT_MODE).trim().toLowerCase() !== "off";
  const parentCallId = Number(reviewerChildIdentity?.parentAgentCallId);
  const parentCall = reviewerChildIdentity?.kind === AGENT_CALL_CHILD_KINDS.FINAL_REVIEW
    && Number.isSafeInteger(parentCallId) && parentCallId > 0
    ? getAgentCallById(parentCallId) : null;
  const trustedFinalReviewer = handoffEnabled && recipient === "assessor"
    && DEV_ROLE_JOB_TYPES.has(packet.job_type)
    && parentCall && ["dev", "fix"].includes(parentCall.role)
    && Number(parentCall.job_id) === Number(packet.job_id)
    && Number(parentCall.work_item_id) === Number(packet.work_item_id);
  if (handoffEnabled && reviewerChildIdentity && !trustedFinalReviewer) {
    throw new Error("final-review child identity does not match its parent call");
  }
  packet.agent_coordination = {
    mode: AGENT_COORDINATION_MODE_VALUES.includes(coordinationMode) ? coordinationMode : "off",
    agent_handoff_v1: handoffEnabled,
    agent_handoff_compact_v1: handoffEnabled,
    agent_handoff_compact_v2: handoffEnabled,
    agent_handoff_compact_v3: handoffEnabled,
    sub_agent_v1: subAgentEnabled,
    dispatch_agent_v1: dispatchAgentEnabled,
    web_research_handoff_v1: false,
    final_review_v1: finalReviewEnabled || !!trustedFinalReviewer,
    status: "experimental",
    source: "repo_setting_snapshot",
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// buildHandoffPacket — assembles prompt/scope context from job + queue state
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Build the handoff context packet for a job.
 *
 * @param {object} job — the job row from the database
 * @param {object} opts
 * @param {object}   opts.workItem       — the parent work item
 * @param {object}   opts.payload        — parsed job payload
 * @param {string}   opts.role           — resolved role ("researcher", "dev", etc.)
 * @param {string}   opts.effectiveTier  — model tier after escalation
 * @param {number}   opts.attemptCount   — current attempt number
 * @param {number}   opts.maxAttempts    — max attempts before dead-letter
 * @param {string}   opts.lastError      — error from previous attempt (if any)
 * @param {string}   opts.cwd            — working directory (worktree or project)
 * @param {string[]} opts.relatedFiles   — key_files from researcher
 * @param {string}   opts.projectContext — research summary
 * @param {string}   opts.mode           — "build" | "question"
 *
 * @returns {object} The handoff context packet — flat, no nesting:
 *
 *   ── Identity ──
 *   recipient            "researcher" | "planner" | "dev" | "assessor"
 *   job_type             "research" | "plan" | "dev" | "fix" | "assess" | ...
 *   work_item_id         number
 *   job_id               number
 *   title                string
 *   mode                 "build" | "question"
 *
 *   ── Model ──
 *   model_tier           "cheap" | "standard" | "strong"
 *   reasoning_effort     "low" | "medium" | "high"
 *
 *   ── Attempt ──
 *   attempt.count        number (1-based)
 *   attempt.max          number
 *   attempt.last_error   string | null
 *   attempt.escalated    boolean (tier was bumped from base)
 *   attempt_id           durable queue attempt identity when available
 *
 *   ── Scope ──
 *   cwd                  string
 *   files_to_modify      string[]   — existing files the bot may edit
 *   files_to_create      string[]   — exact new files the bot may create
 *   files_to_delete      string[]   — exact existing files the system should delete
 *   create_roots         string[]   — directories where new files may be created
 *   related_files        string[]
 *   success_criteria     string[]
 *   test_command         string | null
 *
 *   ── Risk (deterministic from job_type) ──
 *   risk.mutating        boolean
 *   risk.assessable      boolean
 *
 *   ── Tool policy ──
 *   tool_policy          { allow_read, allow_write, allow_shell, allow_tests }
 *   budgets              { fallback_reads_remaining }
 *
 *   ── Context (filled by handoff enrichment) ──
 *   editable_files       { path: content | null }
 *   creatable_files      { path: { exists, content } }
 *   deleted_files_applied string[]
 *   deleted_files_absent  string[]
 *   delete_failures       { path, reason }[]
 *   related_files_content { path: content }
 *   directory_tree       string | null
 *   source_files         { path: content }
 *   dropped_files        string[]
 *   project_context      string
 *
 *   ── Prompt (assembled last) ──
 *   prompt               string — the fully assembled prompt for the provider
 */
export function buildHandoffPacket(job, opts) {
  const {
    workItem,
    payload = {},
    role,
    effectiveTier,
    attemptCount = 1,
    maxAttempts = 3,
    lastError = null,
    cwd,
    relatedFiles = [],
    projectContext = "",
    mode = "build",
  } = opts;
  const { selection, deferred } = role === "dev" ? developerTestSelection(job, payload) : { selection: payload, deferred: [] };
  const sanitizedPayload = _sanitizePayloadForRecipient(role, pruneTestHandoff(selection, cwd, { jobId: job.id }));
  const contextHints = opts.context_hints || opts.contextHints || {};
  const atlasDisabled = !!(
    opts.disableAtlas ||
    opts.disable_atlas ||
    sanitizedPayload.disableAtlas ||
    sanitizedPayload.disable_atlas ||
    contextHints.disableAtlas ||
    contextHints.disable_atlas
  );
  const resolvedRole = role;
  const sourceProviderRole = providerRoleForJobType(job.job_type);
  const recipientProviderRole = providerRoleForJobType(resolvedRole);
  const usesJobExecutionContext = sourceProviderRole === recipientProviderRole;
  const sourceModelTier = usesJobExecutionContext ? (job.model_tier || "standard") : null;
  const resolvedModelTier = effectiveTier || sourceModelTier || "standard";
  const devMode = normalizeDevMode(
    sanitizedPayload.dev_mode,
    { fallback: job.job_type === "fix" ? DEFAULT_FIX_DEV_MODE : DEFAULT_DEV_MODE },
  );

  return {
    _local_requirement_contracts: payload._requirement_contracts,
    _local_own_requirement_digests: payload._own_requirement_digests,
    // Planners see every inherited requirement; a developer job and its
    // reviewer see what requirementRenderOptions resolves for that job.
    _local_requirement_render: ["dev", "fix", "assessor"].includes(String(resolvedRole || "")) ? requirementRenderOptions(job) : {},
    // ── Identity ──
    recipient: resolvedRole,
    job_type: job.job_type,
    work_item_id: job.work_item_id,
    job_id: job.id,
    title: job.title,
    mode,

    // ── Model ──
    model_tier: resolvedModelTier,
    model_name: opts.modelName || (usesJobExecutionContext
      ? (job?._executionModelName || job?.model_name || null)
      : null),
    reasoning_effort: opts.reasoningEffort || (usesJobExecutionContext
      ? (job.reasoning_effort || "medium")
      : "medium"),
    dev_mode: devMode,
    dev_mode_contract: renderSelectedDevModeContract(devMode),
    planner_complexity_score: _normalizePlannerScore(job.planner_complexity_score ?? sanitizedPayload.planner_complexity_score ?? sanitizedPayload.complexity),
    planner_risk_score: _normalizePlannerScore(job.planner_risk_score ?? sanitizedPayload.planner_risk_score ?? sanitizedPayload.risk),

    // ── Governance ──
    governance_tier: workItem?.governance_tier || "mvp",

    // ── Attempt ──
    attempt: {
      count: attemptCount,
      max: maxAttempts,
      last_error: lastError,
      escalated: sourceModelTier != null && resolvedModelTier !== sourceModelTier,
    },
    ...(opts.attemptId != null ? { attempt_id: opts.attemptId } : {}),

    // ── Scope ──
    cwd: cwd || process.cwd(),
    files_to_modify: sanitizedPayload.files_to_modify || [],
    files_to_create: sanitizedPayload.files_to_create || [],
    files_to_delete: sanitizedPayload.files_to_delete || [],
    create_roots: sanitizedPayload.create_roots || [],
    protected_scope_omissions: Array.isArray(sanitizedPayload.protected_scope_omissions)
      ? sanitizedPayload.protected_scope_omissions
      : [],
    related_files: relatedFiles,
    success_criteria: Array.isArray(sanitizedPayload.success_criteria) ? sanitizedPayload.success_criteria : sanitizedPayload.success_criteria ? [sanitizedPayload.success_criteria] : [],
    shared_plan_context: typeof sanitizedPayload._shared_plan_context === "string" ? sanitizedPayload._shared_plan_context : null,
    test_command: sanitizedPayload.test_command || null,
    tests_to_run: Array.isArray(sanitizedPayload.tests_to_run) ? sanitizedPayload.tests_to_run : [],
    write_tests: sanitizedPayload.write_tests === true,
    skills: parseSkillIds(job.skills || sanitizedPayload.skills),
    requested_skills: parseSkillIds(job.skills || sanitizedPayload.skills),
    dev_brief: sanitizedPayload.dev_brief && typeof sanitizedPayload.dev_brief === "object"
      ? sanitizedPayload.dev_brief
      : null,
    hash_ref_packet: sanitizedPayload.hash_ref_packet && typeof sanitizedPayload.hash_ref_packet === "object"
      ? sanitizedPayload.hash_ref_packet
      : sanitizedPayload.dev_brief?.hash_ref_packet && typeof sanitizedPayload.dev_brief.hash_ref_packet === "object"
        ? sanitizedPayload.dev_brief.hash_ref_packet
        : null,
    cross_wi_deletions_applied: (Array.isArray(sanitizedPayload._cross_wi_file_syncs_applied)
      ? sanitizedPayload._cross_wi_file_syncs_applied
      : [])
      .flatMap((entry) => entry?.transfer_id && Array.isArray(entry.deleted_paths)
        ? entry.deleted_paths.map((path) => ({ ...entry, path, change_kind: "delete", reconciled_fields: entry.reconciled_fields_by_path?.[path] || [] }))
        : [entry])
      .filter((entry) => entry?.change_kind === "delete" && entry?.path)
      .map((entry) => ({
        path: entry.path,
        source_work_item_id: entry.source_work_item_id ?? null,
        reconciled_fields: Array.isArray(entry.reconciled_fields) ? entry.reconciled_fields : [],
      })),

    // ── Risk (deterministic) ──
    risk: {
      mutating: MUTATING_TYPES.has(job.job_type),
      assessable: ASSESSABLE_TYPES.has(job.job_type),
    },

    // ── Tool policy + budgets (set by handoff) ──
    tool_policy: null,
    budgets: null,

    // ── Context (filled by handoff) ──
    editable_files: {},
    smart_preloads: {},   // relPath → { imports, matched, toc, totalLines }
    creatable_files: {},
    related_files_content: {},
    directory_tree: null,
    source_files: {},
    dropped_files: [],
    project_context: projectContext,
    atlas: null,
    atlas_config: opts.atlasConfig || opts.atlas_config || null,
    atlas_disabled: atlasDisabled,
    atlas_disabled_reason: opts.disableAtlasReason || opts.disable_atlas_reason || sanitizedPayload.disableAtlasReason || sanitizedPayload.disable_atlas_reason || contextHints.disableAtlasReason || contextHints.disable_atlas_reason || null,
    _raw_payload: sanitizedPayload, // for smart preload task_spec matching

    // ── Prompt (filled by remote compiler) ──
    prompt: null,
    context_render_max_chars: _maxContextChars(),

    // ── Step 0: silent historical context ──
    step0_context: [_buildStep0Context(resolvedRole, sanitizedPayload), ...deferred].filter(Boolean).join("\n") || null,

    // ── Kaizen: cross-run insights ──
    run_insights: _loadRelevantInsights(resolvedRole, sanitizedPayload),
    memory_surface: { symbols: [], files: [] },
    traversal_completion_check: null,

    // ── Passthrough for worker ──
    context_hints: contextHints,
    prior_artifacts: {},
  };
}

// Compatibility export for callers migrating from the old, misleading name.
// Routing behavior must never be added back to this packet builder.
export const buildRoutingPacket = buildHandoffPacket;

/**
 * Load relevant insights from past runs for injection into agent context.
 * Researcher and dev roles get file-scoped insights; planner gets recent insights.
 */
function _loadRelevantInsights(role, payload) {
  return loadRelevantInsightsFromModule(role, payload);
}

async function _loadRelevantInsightsAsync(role, payload, opts = {}) {
  return loadRelevantInsightsAsyncFromModule(role, payload, opts);
}

async function _loadMemorySurfaceAsync(role, payload, opts = {}) {
  return loadMemorySurfaceAsyncFromModule(role, payload, opts);
}

/**
 * Build Step 0 context: silent pre-flight history compilation.
 * Returns a string (or null) summarizing what recently happened to the files
 * this agent is about to work on. Injected into the prompt so the agent starts
 * informed without having to ask.
 */
function _buildStep0Context(role, payload) {
  return buildStep0ContextFromModule(role, payload);
}

function _applyMemoryPrefetchNotice(packet) {
  const notice = buildMemoryPrefetchNoticeFromModule(packet?.memory_surface || []);
  packet.memory_prefetch_context = notice || null;
  if (!notice) return;
  packet.step0_context = [packet.step0_context, notice].filter(Boolean).join("\n");
}

function _logSurfacedInsights(packet, role, telemetry = null) {
  const insights = Array.isArray(packet?.run_insights) ? packet.run_insights : [];
  const memorySurface = packet?.memory_surface || {};
  const memoryAnchorCount = (Array.isArray(memorySurface.symbols) ? memorySurface.symbols.length : 0)
    + (Array.isArray(memorySurface.files) ? memorySurface.files.length : 0);
  const staleDropped = Number(telemetry?.stale_dropped || 0);
  if (insights.length === 0 && staleDropped === 0 && memoryAnchorCount === 0) return;
  try {
    logEvent({
      work_item_id: packet.work_item_id || null,
      job_id: packet.job_id || null,
      event_type: EVENT_TYPES.KAIZEN_INSIGHTS_SURFACED,
      actor_type: EVENT_ACTORS.SYSTEM,
      message: `Surfaced ${memoryAnchorCount} memory-bearing anchor(s) and ${insights.length} insight item(s) for ${role}${staleDropped > 0 ? ` (${staleDropped} stale dropped)` : ""}`,
      event_json: JSON.stringify({
        role,
        review_visible: true,
        telemetry: telemetry || null,
        memory_surface: memorySurface,
        insights: insights.map((item) => ({
          id: item.id || null,
          memory_id: item.memory_id || item.promoted_memory_id || null,
          type: item.insight_type || null,
          kind: item.insight_kind || null,
          confidence: item.confidence || null,
          source: item.source || null,
          summary: item.summary || null,
          action: item.action || null,
          why_surface: item.why_surface || null,
          stale: !!item.stale,
        })).slice(0, 12),
      }),
    });
  } catch {
    // Insight observability should never make handoff fail.
  }
}

function _normalizePlannerScore(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function _skillRoleForPacket(packet) {
  const role = String(packet?.recipient || "").trim().toLowerCase();
  if (role === "fix" || packet?.job_type === "fix") return "dev";
  return role;
}

function _skillBudgetChars() {
  return _maxContextChars();
}

function _logSkillEvent(packet, eventType, message, eventJson = {}) {
  if ([EVENT_TYPES.SKILL_ATTACHED, EVENT_TYPES.SKILL_SKIPPED_DISABLED].includes(eventType)) {
    log.debug("handoff", message, { ...eventJson, job_id: packet.job_id || null });
    return;
  }
  try {
    logEvent({
      work_item_id: packet.work_item_id || null,
      job_id: packet.job_id || null,
      event_type: eventType,
      actor_type: EVENT_ACTORS.SYSTEM,
      message,
      event_json: JSON.stringify(eventJson),
    });
  } catch {
    // Skill observability must not make handoff fail.
  }
}

function _take(array, limit = 25) {
  return Array.isArray(array) ? array.slice(0, limit) : [];
}

function _logHandoffWarning(packet, eventType, message, eventJson = {}) {
  const ctx = getObservationContext() || {};
  const detail = {
    severity: "warn",
    role: packet?.recipient || null,
    job_type: packet?.job_type || null,
    max_file_bytes: _maxFileSize(),
    max_related_files_total_bytes: _maxRelatedFilesTotal(),
    ...eventJson,
  };
  try {
    logEvent({
      work_item_id: packet?.work_item_id || null,
      job_id: packet?.job_id || null,
      attempt_id: ctx.attempt_id ?? null,
      event_type: eventType,
      actor_type: EVENT_ACTORS.SYSTEM,
      message,
      event_json: JSON.stringify(detail),
    });
  } catch {
    // Handoff observability must not make prompt assembly fail.
  }
  try {
    log.warn("handoff", message, {
      wiId: packet?.work_item_id || null,
      jobId: packet?.job_id || null,
      ...detail,
    });
  } catch {
    // File logging is best effort only.
  }
}

function _emitHandoffDropTelemetry(packet) {
  if (!packet || packet._handoff_drop_telemetry_logged) return;
  const editableDropped = _take(packet.dropped_files);
  const relatedDropped = _take(packet.related_files_dropped);
  const atlasFallbackDropped = _take(packet.atlas_fallback_context?.dropped);
  const totalDropped = (packet.dropped_files || []).length
    + (packet.related_files_dropped || []).length
    + (packet.atlas_fallback_context?.dropped || []).length;
  if (totalDropped <= 0) return;
  packet._handoff_drop_telemetry_logged = true;
  _logHandoffWarning(
    packet,
    EVENT_TYPES.PACKET_FILES_DROPPED,
    `WARN handoff dropped ${totalDropped} file attachment(s) before prompt render`,
    {
      total_dropped: totalDropped,
      editable_dropped: editableDropped,
      related_dropped: relatedDropped,
      atlas_fallback_dropped: atlasFallbackDropped,
      related_files_total_bytes: packet.related_files_total_bytes || 0,
      related_files_attach_order: _take(packet.related_files_attach_order),
    },
  );
}

function _renderSkillStableSection(skill) {
  return [
    `=== SKILL: ${skill.id}${skill.name ? ` (${skill.name})` : ""} ===`,
    skill.body || "",
  ].join("\n").trim();
}

function _attachSkills(packet) {
  if (packet._skills_processed) return;
  packet._skills_processed = true;
  const requested = parseSkillIds(packet.skills || packet.requested_skills || packet._raw_payload?.skills);
  packet.requested_skills = requested;
  packet.skills = requested;
  packet.skill_sections = [];
  packet.skills_attached = [];
  packet.skills_skipped = { invalid: [], disabled: [], truncated: [] };
  if (requested.length === 0) return;

  const role = _skillRoleForPacket(packet);
  const validation = validateSkillIds(requested, role);
  for (const id of validation.invalid) {
    packet.skills_skipped.invalid.push(id);
    _logSkillEvent(packet, EVENT_TYPES.SKILL_SKIPPED_UNKNOWN, `Skipped unknown skill ${id}`, { skill_id: id, role });
  }
  for (const id of validation.disabled) {
    packet.skills_skipped.disabled.push(id);
    _logSkillEvent(packet, EVENT_TYPES.SKILL_SKIPPED_DISABLED, `Skipped disabled skill ${id}`, { skill_id: id, role });
  }
  if (!isSkillsEnabled()) return;

  const budget = _skillBudgetChars();
  let used = 0;
  for (let idx = 0; idx < validation.valid.length; idx++) {
    const id = validation.valid[idx];
    const manifest = getSkillById(id);
    if (!manifest) continue;
    const rendered = _renderSkillStableSection(manifest);
    const nextChars = used + (used > 0 ? 2 : 0) + rendered.length;
    if (budget > 0 && nextChars > budget) {
      const dropped = validation.valid.slice(idx);
      packet.skills_skipped.truncated.push(...dropped);
      _logSkillEvent(packet, EVENT_TYPES.SKILL_TRUNCATED, `Dropped ${dropped.length} skill(s) over handoff context budget`, {
        role,
        budget_chars: budget,
        used_chars: used,
        dropped,
      });
      break;
    }
    packet.skill_sections.push({
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      when_to_use: manifest.when_to_use,
      body: manifest.body,
    });
    packet.skills_attached.push(manifest.id);
    used = nextChars;
    _logSkillEvent(packet, EVENT_TYPES.SKILL_ATTACHED, `Attached skill ${manifest.id}`, {
      skill_id: manifest.id,
      role,
      chars: rendered.length,
    });
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// handoff — enrich a handoff context packet with filesystem context
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Enrich a handoff context packet (or raw data) with deterministic filesystem context.
 * Accepts either a packet from buildHandoffPacket or a raw { recipient, data } call.
 *
 * @param {object} input — either a handoff packet (has .recipient) or { recipient, data }
 * @returns {object} The same packet, enriched in-place
 */
export async function handoff(input, { providerName = null, reviewerChildIdentity = null } = {}) {
  // Accept both styles: handoff(packet) or handoff({ recipient, data })
  let packet;
  if (input.recipient && input.job_type) {
    // Already a handoff context packet
    packet = input;
    packet.files_to_modify = Array.isArray(packet.files_to_modify) ? packet.files_to_modify : [];
    packet.files_to_create = Array.isArray(packet.files_to_create) ? packet.files_to_create : [];
    packet.files_to_delete = Array.isArray(packet.files_to_delete) ? packet.files_to_delete : [];
    packet.create_roots = Array.isArray(packet.create_roots) ? packet.create_roots : [];
    packet.related_files = Array.isArray(packet.related_files) ? packet.related_files : [];
    packet.success_criteria = Array.isArray(packet.success_criteria) ? packet.success_criteria : packet.success_criteria ? [packet.success_criteria] : [];
    packet.skills = parseSkillIds(packet.skills || packet.requested_skills || packet._raw_payload?.skills);
    packet.requested_skills = parseSkillIds(packet.requested_skills || packet.skills);
    packet.skill_sections = Array.isArray(packet.skill_sections) ? packet.skill_sections : [];
    packet.skills_attached = Array.isArray(packet.skills_attached) ? packet.skills_attached : [];
    packet.editable_files = packet.editable_files || {};
    packet.creatable_files = packet.creatable_files || {};
    packet.deleted_files_applied = Array.isArray(packet.deleted_files_applied) ? packet.deleted_files_applied : [];
    packet.deleted_files_absent = Array.isArray(packet.deleted_files_absent) ? packet.deleted_files_absent : [];
    packet.delete_failures = Array.isArray(packet.delete_failures) ? packet.delete_failures : [];
    packet.related_files_content = packet.related_files_content || {};
    packet.source_files = packet.source_files || {};
    packet.dropped_files = Array.isArray(packet.dropped_files) ? packet.dropped_files : [];
    packet.atlas = packet.atlas || null;
    packet.atlas_db_context = packet.atlas_db_context || null;
    packet.atlas_research_context = packet.atlas_research_context || null;
    packet.atlas_slice_context = packet.atlas_slice_context || null;
    packet.atlas_slice_candidates = packet.atlas_slice_candidates || null;
    packet.atlas_fallback_context = packet.atlas_fallback_context || null;
    packet.context_hints = packet.context_hints || {};
    packet.atlas_disabled = !!(
      packet.atlas_disabled ||
      packet.disableAtlas ||
      packet.disable_atlas ||
      packet.context_hints.disableAtlas ||
      packet.context_hints.disable_atlas ||
      packet._raw_payload?.disableAtlas ||
      packet._raw_payload?.disable_atlas
    );
    packet.atlas_disabled_reason = packet.atlas_disabled_reason || packet.disableAtlasReason || packet.disable_atlas_reason || packet.context_hints.disableAtlasReason || packet.context_hints.disable_atlas_reason || packet._raw_payload?.disableAtlasReason || packet._raw_payload?.disable_atlas_reason || null;
    packet.prior_artifacts = packet.prior_artifacts || {};
    packet.run_insights = Array.isArray(packet.run_insights) ? packet.run_insights : [];
    packet.pending_merge = packet.pending_merge || null;
    packet.traversal_completion_check = packet.traversal_completion_check || null;
    packet.dev_brief = packet.dev_brief || packet._raw_payload?.dev_brief || null;
    packet.hash_ref_packet = packet.hash_ref_packet || packet._raw_payload?.hash_ref_packet || packet.dev_brief?.hash_ref_packet || null;
  } else if (input.recipient && input.data) {
    // Legacy style: { recipient, data }
    packet = {
      recipient: input.recipient,
      job_type: input.data.job_type || input.recipient,
      work_item_id: input.data.work_item_id || null,
      job_id: input.data.job_id || null,
      title: input.data.title || "",
      mode: input.data.mode || "build",
      model_tier: input.data.model_tier || "standard",
      reasoning_effort: input.data.reasoning_effort || "medium",
      planner_complexity_score: _normalizePlannerScore(input.data.planner_complexity_score ?? input.data.complexity),
      planner_risk_score: _normalizePlannerScore(input.data.planner_risk_score ?? input.data.risk),
      attempt: input.data.attempt || { count: 1, max: 3, last_error: null, escalated: false },
      cwd: input.data.cwd || process.cwd(),
      files_to_modify: input.data.files_to_modify || [],
      files_to_create: input.data.files_to_create || [],
      files_to_delete: input.data.files_to_delete || [],
      create_roots: input.data.create_roots || [],
      protected_scope_omissions: Array.isArray(input.data.protected_scope_omissions)
        ? input.data.protected_scope_omissions
        : [],
      related_files: input.data.related_files || [],
      success_criteria: Array.isArray(input.data.success_criteria) ? input.data.success_criteria : input.data.success_criteria ? [input.data.success_criteria] : [],
      test_command: input.data.test_command || null,
      tests_to_run: Array.isArray(input.data.tests_to_run) ? input.data.tests_to_run : [],
      write_tests: input.data.write_tests === true,
      skills: parseSkillIds(input.data.skills || input.data.requested_skills),
      requested_skills: parseSkillIds(input.data.skills || input.data.requested_skills),
      dev_brief: input.data.dev_brief && typeof input.data.dev_brief === "object"
        ? input.data.dev_brief
        : null,
      hash_ref_packet: input.data.hash_ref_packet && typeof input.data.hash_ref_packet === "object"
        ? input.data.hash_ref_packet
        : input.data.dev_brief?.hash_ref_packet && typeof input.data.dev_brief.hash_ref_packet === "object"
          ? input.data.dev_brief.hash_ref_packet
          : null,
      risk: { mutating: false, assessable: false },
      tool_policy: null,
      budgets: null,
      editable_files: {},
      creatable_files: {},
      deleted_files_applied: [],
      deleted_files_absent: [],
      delete_failures: [],
      related_files_content: {},
      directory_tree: null,
      source_files: {},
      dropped_files: [],
      atlas: null,
      atlas_config: input.data.atlasConfig || input.data.atlas_config || null,
      atlas_db_context: null,
      atlas_research_context: null,
      atlas_slice_context: null,
      atlas_slice_candidates: null,
      atlas_fallback_context: null,
      atlas_disabled: !!(
        input.data.disableAtlas ||
        input.data.disable_atlas ||
        input.data.context_hints?.disableAtlas ||
        input.data.context_hints?.disable_atlas
      ),
      atlas_disabled_reason: input.data.disableAtlasReason || input.data.disable_atlas_reason || input.data.context_hints?.disableAtlasReason || input.data.context_hints?.disable_atlas_reason || null,
      governance_tier: input.data.governance_tier || "mvp",
      step0_context: null,
      run_insights: [],
      traversal_completion_check: null,
      project_context: input.data.project_context || "",
      prompt: null,
      context_hints: input.data.context_hints || {},
      prior_artifacts: input.data.prior_artifacts || {},
      _raw_payload: input.data,
    };
  } else {
    throw new Error("handoff: expected a handoff context packet or { recipient, data }");
  }

  // Raw handoffs and saved packets must use the same executable requirements
  // as freshly compiled plans.
  Object.assign(packet, pruneBlockedFileRequirements(packet).payload);
  packet._local_requirement_contracts ??= packet._raw_payload?._requirement_contracts;
  packet._local_own_requirement_digests ??= packet._raw_payload?._own_requirement_digests;
  packet._raw_payload = _sanitizePayloadForRecipient(packet.recipient, packet._raw_payload || {});

  // Normalize identity once so every phase timer and observation sees the
  // same durable keys regardless of which caller-style constructed the packet.
  packet.job_id ??= packet.jobId
    ?? packet._raw_payload?.job_id
    ?? packet._raw_payload?.jobId
    ?? null;
  packet.work_item_id ??= packet.workItemId
    ?? packet._raw_payload?.work_item_id
    ?? packet._raw_payload?.workItemId
    ?? null;

  const recipient = packet.recipient;
  if (packet.cwd) await testRunner.warm(packet.cwd);
  const runnableTests = pruneTestHandoff(packet, packet.cwd, { jobId: packet.job_id });
  if (runnableTests !== packet) {
    packet.test_command = runnableTests.test_command;
    packet.tests_to_run = runnableTests.tests_to_run;
    packet._pruned_tests = runnableTests._pruned_tests;
    packet._raw_payload = { ...packet._raw_payload, test_command: packet.test_command,
      tests_to_run: packet.tests_to_run, _pruned_tests: packet._pruned_tests };
  }

  // Fix jobs often originate from assessor instructions that name the actual
  // file to repair. Make that named file writable before the zero-scope
  // preflight and before editable-file context is attached.
  await timeHandoffStep(packet, "fix.scope_guard", () => applyFixScopeHandoffGuard(packet));

  // Step 0.5: Detect pending merge (rebase-on-lease left conflicts for the dev).
  // Expand files_to_modify with conflicted paths so the full merge is editable,
  // and surface the state in a dedicated packet field. Cap only body preloading
  // so large merges stay scoped without trying to inline every conflict marker.
  //
  // Run this BEFORE the zero-scope preflight so a task that appears to have
  // no writable scope but is actually meant to complete a pending merge is
  // not spuriously rejected.
  const CONFLICT_EXPANSION_CAP = 50;
  if (packet.cwd && recipient === "dev") {
    const pending = await detectPendingMergeAsync(packet.cwd);
    if (pending) {
      const { safe: conflicts, invalid: invalidConflicts } = sanitizePendingMergeConflicts(packet.cwd, pending.conflicts);
      packet.pending_merge = {
        ...pending,
        conflicts,
        invalid_conflicts: invalidConflicts,
        invalid_conflict_count: invalidConflicts.length,
      };
      const existingFiles = Array.isArray(packet.files_to_modify) ? packet.files_to_modify : [];
      const existing = new Set(existingFiles.map((p) => String(p).replace(/\\/g, "/")));
      const preloadAllowlist = new Set(existingFiles.map((p) => String(p).replace(/\\/g, "/")));
      const preloadedConflicts = [];
      const unpreloadedConflicts = [];
      let added = 0;
      for (const conflict of conflicts) {
        if (!existing.has(conflict)) {
          packet.files_to_modify.push(conflict);
          existing.add(conflict);
          added++;
        }
        if (preloadedConflicts.length < CONFLICT_EXPANSION_CAP) {
          preloadedConflicts.push(conflict);
          preloadAllowlist.add(conflict);
        } else {
          unpreloadedConflicts.push(conflict);
        }
      }
      packet.pending_merge.total_conflict_count = conflicts.length;
      packet.pending_merge.expanded_count = added;
      packet.pending_merge.preloaded_conflicts = preloadedConflicts;
      packet.pending_merge.preloaded_conflict_count = preloadedConflicts.length;
      packet.pending_merge.unpreloaded_conflicts = unpreloadedConflicts;
      packet.pending_merge.unpreloaded_conflict_count = unpreloadedConflicts.length;
      if (unpreloadedConflicts.length > 0) {
        packet.pending_merge.truncated = true;
        packet.editable_file_preload_allowlist = [...preloadAllowlist];
      }
    }
  }

  const materializeResult = await timeHandoffStep(packet, "scope.materialize", () => materializeWritingScope(packet));
  if (Array.isArray(materializeResult?.convertedToModify) && materializeResult.convertedToModify.length > 0) {
    try {
      recordObservation({
        work_item_id: packet.work_item_id ?? null,
        job_id: packet.job_id ?? null,
        attempt_id: getObservationContext()?.attempt_id ?? null,
        observation_type: "handoff.create_target_converted",
        summary: `Reclassified ${materializeResult.convertedToModify.length} tracked creation target(s) as modify scope`,
        detail: { paths: materializeResult.convertedToModify.slice(0, 20) },
      });
    } catch { /* observation logging is best-effort */ }
  }
  await timeHandoffStep(packet, "scope.preflight", () => assertHandoffScopePreflight(packet));

  // Step 1: ATLAS attachment + required-mode fail-closed checks. Resolve this
  // before local preloads so ATLAS prefetch and smart/editable prefetch stay
  // mutually exclusive. Pending merge handoffs are the exception because ATLAS
  // cannot see uncommitted conflict markers; those force local context.
  packet.atlas = await timeHandoffStep(packet, "atlas.resolve", () => (
    _resolveAtlasHandoffState(recipient, packet, { providerName })
  ));
  if (packet.atlas?.providerFallback) {
    try {
      recordObservation({
        work_item_id: packet.work_item_id ?? null,
        job_id: packet.job_id ?? null,
        attempt_id: getObservationContext()?.attempt_id ?? null,
        observation_type: "atlas.provider_fallback",
        summary: `ATLAS required mode used standard non-ATLAS context for ${packet.atlas.provider}`,
        detail: {
          kind: "atlas_provider_fallback",
          provider: packet.atlas.provider,
          role: recipient,
          fallback: "standard_non_atlas_expanded",
          context_adapter: "expanded_plaintext",
          reason: packet.atlas.unavailableReason || "provider_non_atlas_fallback",
        },
      });
    } catch {
      // Optional telemetry must not block the deterministic fallback handoff.
    }
  }
  if (packet.atlas?.failClosed) {
    const reason = packet.atlas.requiredFailureReason || "unavailable";
    const err = new Error(`ATLAS required mode blocked handoff for ${recipient} (${reason}).`);
    err.code = "ATLAS_REQUIRED_BLOCKED";
    err.atlas = packet.atlas;
    throw err;
  }
  const atlasPrefetchActive = !!packet.atlas?.active;

  // Step 2: Editable file contents (existing files to modify)
  if (packet.files_to_modify.length > 0 && packet.cwd) {
    await timeHandoffStep(packet, "files.editable", () => _attachEditableFiles(packet));
  }

  // Step 2b: Creatable file metadata (new files to create)
  if (packet.files_to_create.length > 0 && packet.cwd) {
    await timeHandoffStep(packet, "files.creatable", () => _attachCreatableFiles(packet));
  }

  // Step 3: Related file contents. ATLAS-active handoffs keep related files as
  // route/slice hints only; exact local content is attached only if ATLAS falls
  // back, so agents see one prefetch signal rather than two competing ones.
  if (packet.related_files.length > 0 && packet.cwd && !atlasPrefetchActive) {
    await timeHandoffStep(packet, "files.related", () => _attachRelatedFiles(packet));
  }

  // Plan 4: Wrap prefetch in an observation context so tool.atlas.prefetch rows
  // carry the work_item_id/job_id of the call they precede. Without this the
  // prefetch observations get whatever parent scope was active, often null,
  // making it impossible to join them back to the agent_call they support.
  // If a parent context already exists (worker.js wraps most handoff calls),
  // inherit its attempt_id but override ids with the packet's for accuracy.
  const parentCtx = getObservationContext() || {};
  const prefetchCtx = handoffPrefetchObservationContext(packet, parentCtx);
  let atlasPrefetchStepError = null;
  const atlasPrefetchPacket = { ...packet };
  const atlasHandoffPrefetchPolicy = _atlasHandoffPrefetchAllowed(packet);
  // The assessor's slice/prefetch never feeds the memory lookup (only the
  // planner/researcher/dev slice does), so its lookup can overlap the ATLAS
  // prefetch instead of queueing behind it. The result is reused only when the
  // lookup's inputs are unchanged once the prefetch finishes.
  let earlyMemorySurface = null;
  if (recipient === "assessor" && atlasHandoffPrefetchPolicy.allowed && !packet.atlas_disabled) {
    try {
      const earlyKey = memorySurfaceInputKey(packet);
      const earlyKaizenTelemetry = {};
      const promise = runWithObservationContext(prefetchCtx,
        () => _loadMemorySurfaceAsync(recipient, packet, { cwd: packet.cwd || process.cwd(), telemetry: earlyKaizenTelemetry }))
        .catch(() => null);
      earlyMemorySurface = { key: earlyKey, promise, telemetry: earlyKaizenTelemetry };
    } catch {
      earlyMemorySurface = null;
    }
  }
  if (atlasHandoffPrefetchPolicy.allowed) {
    await timeHandoffStep(packet, "atlas.prefetch", () => runWithObservationContext(prefetchCtx, async () => {
      await Promise.all([
        _attachAtlasPlannerSlice(atlasPrefetchPacket),
        _attachAtlasAssessorPrefetch(atlasPrefetchPacket),
        _attachAtlasDbPrefetch(atlasPrefetchPacket),
      ]);
      // Researcher context selection depends on the tree/survey result: the
      // focused policy chooses one primary lane instead of preloading both.
      await _attachAtlasResearcherPrefetch(atlasPrefetchPacket);
    }), {
      timeoutMs: atlasHandoffPrefetchTimeoutMs(),
      timeoutGraceMs: HANDOFF_TIMEOUT_GRACE_MS,
    }).catch((err) => {
      atlasPrefetchStepError = err;
    });
  } else if (packet.atlas?.active) {
    packet.atlas.prefetchOptOut = true;
    packet.atlas.prefetchOptOutReason = atlasHandoffPrefetchPolicy.reason;
    try {
      recordObservation({
        work_item_id: packet.work_item_id ?? null,
        job_id: packet.job_id ?? null,
        attempt_id: parentCtx.attempt_id ?? null,
        observation_type: "atlas.prefetch.skipped",
        summary: atlasHandoffPrefetchPolicy.source === "setting"
          ? "ATLAS handoff prefetch skipped by account setting (no-preload mode)"
          : "ATLAS handoff prefetch skipped by explicit packet opt-out",
        detail: {
          kind: "atlas_prefetch_skipped",
          origin: "handoff",
          reason: atlasHandoffPrefetchPolicy.reason,
          source: atlasHandoffPrefetchPolicy.source,
        },
      });
    } catch {
      // Optional telemetry must not block a cold-context handoff.
    }
  }

  if (!atlasPrefetchStepError) {
    copyAtlasPrefetchFields(packet, atlasPrefetchPacket);
  } else if (packet.atlas?.active) {
    copyAtlasPrefetchFields(packet, {});
    const timeoutDetail = formatHandoffStepFailure(atlasPrefetchStepError);
    if ((recipient === "planner" || recipient === "dev" || recipient === "researcher") && !packet.atlas_slice_context) {
      packet.atlas_slice_context = { ok: false, error: timeoutDetail };
    }
    if (recipient === "researcher" && !packet.atlas_research_context) {
      packet.atlas_research_context = { ok: false, error: timeoutDetail };
    }
    if (recipient === "assessor" && !packet.atlas_assessment_baseline) {
      packet.atlas_assessment_baseline = { ok: false, error: timeoutDetail };
    }
  }

  // If ATLAS was advertised as active but its prefetch failed, and the mode is a
  // fallback-eligible one (anything but "required"), fall back to preload/tree
  // so the agent still has context. Without this, researcher/planner prompts
  // end up with neither ATLAS data nor preload — the worst of both worlds.
  const sliceError = packet.atlas_slice_context?.ok === false ? packet.atlas_slice_context.error : null;
  const baselineError = packet.atlas_assessment_baseline?.ok === false ? packet.atlas_assessment_baseline.error : null;
  const researchError = packet.atlas_research_context?.ok === false ? packet.atlas_research_context.error : null;
  const atlasPrefetchFailed = !!(sliceError || baselineError || researchError);

  // Required mode: prefetch failure = hard fail. Otherwise the agent gets a
  // failure notice with no fallback context, which is strictly worse than the
  // upfront capability check that already throws above.
  if (atlasPrefetchFailed && packet.atlas?.active && packet.atlas?.fallback === "fail") {
    const parts = [];
    if (baselineError) parts.push(`assessment: ${baselineError}`);
    if (researchError) parts.push(`research: ${researchError}`);
    if (sliceError) parts.push(`slice: ${sliceError}`);
    const err = new Error(`ATLAS required mode: prefetch failed (${parts.join("; ") || "unknown"}).`);
    err.code = "ATLAS_REQUIRED_BLOCKED";
    err.atlas = packet.atlas;
    err.prefetch = { assessment: baselineError, slice: sliceError };
    throw err;
  }

  const fallbackDetail = atlasPrefetchFailed
    ? _firstAtlasPrefetchErrorLine(sliceError, baselineError, researchError)
    : null;
  const fallbackReason = atlasPrefetchFailed ? classifyAtlasFailure(fallbackDetail) : null;
  const atlasFallbackActive = !!packet.atlas?.active
    && atlasPrefetchFailed
    && packet.atlas?.fallback !== "fail"
    && shouldAtlasPrefetchUseDeterministicFallback(fallbackReason);
  if (atlasPrefetchFailed && packet.atlas?.active && packet.atlas?.fallback !== "fail") {
    packet.atlas.prefetchFailureReason = fallbackReason;
    packet.atlas.prefetchFailureDetail = fallbackDetail;
  }
  if (atlasFallbackActive) {
    packet.atlas.prefetchFailed = true;
    // Editable files were attached earlier with ATLAS treated as active, which
    // suppresses their smart preload in favor of ATLAS retrieval. Now that the
    // prefetch has failed and we are falling back to deterministic tools, re-run
    // the editable attach so files_to_modify honor the configured preload mode
    // (smart_preloads for indexable bodies, "not preloaded" markers when off).
    if (packet.files_to_modify.length > 0 && packet.cwd) {
      _attachEditableFiles(packet);
    }
    // Replace the failed prefetch blocks with a single notice so the rendered
    // prompt doesn't carry both ATLAS "active" framing AND failure text AND
    // preload context — the agent should see one clear fallback signal.
    packet.atlas.fallbackNotice = `ATLAS prefetch failed (${fallbackReason}). Do not call ATLAS tools for this handoff; continue with the normal deterministic file/search/edit tools and any preload context.`;
    try {
      recordObservation({
        work_item_id: packet.work_item_id ?? null,
        job_id: packet.job_id ?? null,
        attempt_id: parentCtx.attempt_id ?? null,
        observation_type: "tool.atlas.prefetch",
        summary: `ATLAS prefetch fallback: ${fallbackReason} -> deterministic tools`,
        detail: {
          kind: "atlas",
          origin: "prefetch",
          ok: false,
          fallback: "deterministic_tools",
          failure_classification: fallbackReason,
          error: fallbackDetail,
        },
      });
    } catch {
      // Handoff fallback must not be blocked by optional telemetry writes.
    }
    _attachAtlasFallbackSmartContext(packet);
    packet.atlas_research_context = null;
    packet.atlas_assessment_baseline = null;
    packet.atlas_db_context = null;
    packet.atlas_slice_context = null;
  } else if (atlasPrefetchFailed && packet.atlas?.active && packet.atlas?.fallback !== "fail") {
    try {
      recordObservation({
        work_item_id: packet.work_item_id ?? null,
        job_id: packet.job_id ?? null,
        attempt_id: parentCtx.attempt_id ?? null,
        observation_type: "tool.atlas.prefetch",
        summary: `ATLAS prefetch warning: ${fallbackReason}; ATLAS tools remain enabled`,
        detail: {
          kind: "atlas",
          origin: "prefetch",
          ok: false,
          fallback: null,
          failure_classification: fallbackReason,
          error: fallbackDetail,
        },
      });
    } catch {
      // Optional telemetry only.
    }
  }
  const atlasContextUsable = !!packet.atlas?.active && !atlasFallbackActive;

  // Report delivery only. Context usefulness is not a handoff/schema verdict.
  if (packet.atlas) {
    const sliceAttempted = (recipient === "planner" || recipient === "dev" || recipient === "researcher") && packet.atlas.active
      && (packet.atlas_slice_prefetch_attempted === true || !!packet.atlas_slice_context);
    const researchAttempted = recipient === "researcher" && packet.atlas.active
      && !!packet.atlas_research_context;
    const baselineAttempted = recipient === "assessor" && packet.atlas.active
      && !!packet.atlas_assessment_baseline;
    const anyAttempted = sliceAttempted || baselineAttempted || researchAttempted;
    let status;
    if (!anyAttempted) {
      status = "skipped";
    } else if (!atlasPrefetchFailed) {
      status = "ok";
    } else if (researchAttempted) {
      status = researchError
        ? "failed"
        : (sliceError ? "partial" : "ok");
    } else if (sliceAttempted && baselineAttempted && sliceError && baselineError) {
      status = "failed";
    } else if (sliceAttempted && !baselineAttempted) {
      status = sliceError
        ? "failed"
        : "ok";
    } else if (baselineAttempted && !sliceAttempted) {
      status = baselineError
        ? "failed"
        : "ok";
    } else {
      // One of two prefetches failed; classify as partial.
      status = "partial";
    }
    packet.atlas.prefetchStatus = status;
    packet.atlas.prefetchDeliveryStatus = status;
    packet.atlas.prefetchCoverageStatus = classifyAtlasPrefetchCoverageFromModule(packet, recipient);
  }

  // Step 4: Directory tree
  // When ATLAS is active for researcher/planner, tree discovery is redundant.
  const wantsTree = packet.context_hints?.include_tree === true
    || ((recipient === "researcher" || recipient === "planner") && !atlasContextUsable);
  if (wantsTree && packet.cwd) {
    await timeHandoffStep(packet, "files.tree", () => _attachDirectoryTree(packet));
  }

  // Step 5: Bulk source preload only for roles without runtime read tools.
  // Researcher/planner now have deterministic read fallback, so prefer tree +
  // targeted ATLAS/smart context and let tools pull exact missing files.
  const recipientPolicy = TOOL_POLICIES[recipient] || TOOL_POLICIES.dev;
  if ((recipient === "researcher" || recipient === "planner") && packet.cwd && !atlasContextUsable && !recipientPolicy.allow_read) {
    await timeHandoffStep(packet, "files.source_preload", () => _attachSourcePreload(packet));
  }

  // Step 6: Probe ATLAS memory presence after ATLAS/preload adds file context.
  // Memory bodies are not prefetched; agents can call memory.get for exact
  // anchors they are about to rely on.
  const kaizenTelemetry = {};
  packet.run_insights = await timeHandoffStep(packet, "insights.load", () => runWithObservationContext(prefetchCtx,
    () => _loadRelevantInsightsAsync(recipient, packet, { cwd: packet.cwd || process.cwd(), telemetry: kaizenTelemetry })));
  const reuseEarlySurface = earlyMemorySurface && earlyMemorySurface.key === memorySurfaceInputKey(packet);
  packet.memory_surface = await timeHandoffStep(packet, "memory.surface", async () => {
    // Memory lives in the ATLAS engine. With ATLAS off for this job the lookup
    // can only wait out its timeout against an index that is not serving.
    if (packet.atlas_disabled) return { symbols: [], files: [] };
    if (reuseEarlySurface) {
      const early = await earlyMemorySurface.promise;
      if (early) {
        Object.assign(kaizenTelemetry, earlyMemorySurface.telemetry);
        return early;
      }
    }
    return runWithObservationContext(prefetchCtx,
      () => _loadMemorySurfaceAsync(recipient, packet, { cwd: packet.cwd || process.cwd(), telemetry: kaizenTelemetry }));
  });
  await timeHandoffStep(packet, "insights.memory_prefetch_notice", () => _applyMemoryPrefetchNotice(packet));
  await timeHandoffStep(packet, "insights.log", () => _logSurfacedInsights(packet, recipient, kaizenTelemetry));

  // Step 7: Tool policy + budgets
  await timeHandoffStep(packet, "skills.attach", () => _attachSkills(packet));
  await timeHandoffStep(packet, "traversal_completion.resolve", () => _applyTraversalCompletionCheck(packet));
  await timeHandoffStep(packet, "hash_refs.proof_expand", () => _expandHashRefProofs(packet));
  await timeHandoffStep(packet, "tool_policy.apply", () => _applyToolPolicy(recipient, packet, { reviewerChildIdentity }));
  await timeHandoffStep(packet, "drop_telemetry.emit", () => _emitHandoffDropTelemetry(packet));

  return packet;
}

function _expandHashRefProofs(packet) {
  if (!packet || !(packet.recipient === "dev" || packet.job_type === "fix")) return null;
  const sourcePacket = packet.hash_ref_packet || packet.dev_brief?.hash_ref_packet || null;
  if (!sourcePacket) return null;
  // Developer evidence is pull-on-demand. Expanding proof bodies here paid to
  // load and carry content that the mandatory remote compiler strips again.
  packet.hash_ref_packet = sourcePacket;
  return { packet: sourcePacket, dropped: [], skipped: "pull_on_demand" };
}

function _applyTraversalCompletionCheck(packet) {
  const mode = getSetting(SETTING_KEYS.RESEARCH_TRAVERSAL_COMPLETION_CHECK) || "off";
  const maxChars = getIntSetting(
    SETTING_KEYS.RESEARCH_TRAVERSAL_COMPLETION_MAX_CHARS,
    DEFAULT_TRAVERSAL_COMPLETION_MAX_CHARS,
  );
  const check = buildTraversalCompletionCheckFromModule(packet, { mode, maxChars });
  packet.traversal_completion_check = check;
  if (check.mode === "off") return check;

  try {
    const ctx = getObservationContext() || {};
    const status = check.attach ? "attached" : (check.shadow ? "shadowed" : "skipped");
    const terms = check.matched_terms.length > 0 ? check.matched_terms.join(",") : "none";
    const lanes = check.matched_lanes.length > 0 ? check.matched_lanes.join(",") : "none";
    recordObservation({
      work_item_id: packet.work_item_id ?? ctx.work_item_id ?? null,
      job_id: packet.job_id ?? ctx.job_id ?? null,
      attempt_id: ctx.attempt_id ?? null,
      observation_type: HANDOFF_TRAVERSAL_COMPLETION_CHECK_OBSERVATION_TYPE,
      summary: `Traversal completion check ${status} (${check.mode}; lanes=${lanes}; terms=${terms})`,
      detail: {
        kind: "handoff_traversal_completion_check",
        mode: check.mode,
        status,
        triggered: check.triggered,
        matched_terms: check.matched_terms,
        matched_lanes: check.matched_lanes,
        requirement_ids: check.requirements.map((entry) => entry.id),
        requirement_digests: check.requirements.map((entry) => entry.digest),
        // Preserve the task-authored obligation text for the owner-side final
        // window. IDs alone are not actionable after the provider has carried
        // a large source context for several turns, and the text already lives
        // in the durable job description and compiled prompt.
        requirements: check.requirements.map((entry) => ({
          id: entry.id,
          text: entry.text,
          digest: entry.digest,
        })),
        requirement_facets: check.requirements
          .filter((entry) => Array.isArray(entry.facets) && entry.facets.length > 0)
          .map((entry) => ({ id: entry.id, facets: entry.facets })),
        requirements_digest: check.requirements_digest,
        misconfigured: check.misconfigured,
        rendered_chars: check.rendered_chars,
        max_chars: check.max_chars,
        task_text_chars: check.task_text_chars,
        recipient: packet.recipient || null,
        job_type: packet.job_type || null,
        atlas_prefetch_status: packet.atlas?.prefetchStatus || null,
        atlas_prefetch_delivery_status: packet.atlas?.prefetchDeliveryStatus || null,
        atlas_prefetch_coverage_status: packet.atlas?.prefetchCoverageStatus || null,
      },
    });
  } catch {
    // Optional telemetry only; handoff rendering must not fail on observation IO.
  }

  return check;
}

// Keep ordinary application changes deterministic and model-visible. The old
// 50K all-or-nothing boundary omitted WI #97's 74.8K three-file diff, then made
// the assessor spend its source-read allowance reconstructing evidence the
// harness already held. 128K is still bounded (large generated/vendor patches
// stay on the paged per-file path) while fitting comfortably inside the
// assessment diagnostic context target.
const ASSESSMENT_INLINE_DIFF_MAX_BYTES = 128_000;
const ASSESSMENT_DEPENDENCY_DIFF_MAX_BYTES = 24_000;
const ASSESSMENT_DEPENDENCY_MAX_JOBS = 4;
const ASSESSMENT_DEPENDENCY_MAX_FILES = 32;

function normalizeAssessmentDiffPath(value) {
  const raw = String(value || "").trim();
  if (!raw || raw === "/dev/null") return "";
  const unprefixed = raw.startsWith("b/") ? raw.slice(2) : raw;
  return unprefixed.replace(/\\/g, "/");
}

// Git C-quotes a path in diff headers and name listings when it holds
// non-ASCII bytes (default core.quotePath), '"', '\' or control characters:
// "b/caf\303\251.js". Decode the escaped bytes back to the UTF-8 name.
const GIT_QUOTED_PATH_ESCAPES = Object.freeze({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 });

function gitOutputPath(value) {
  const raw = String(value || "").trim();
  if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) return normalizeAssessmentDiffPath(raw);
  const chars = [...raw.slice(1, -1)];
  const bytes = [];
  for (let index = 0; index < chars.length; index += 1) {
    const octal = chars.slice(index + 1, index + 4).join("");
    if (chars[index] !== "\\") {
      bytes.push(...Buffer.from(chars[index], "utf8"));
    } else if (/^[0-3][0-7]{2}$/.test(octal)) {
      bytes.push(Number.parseInt(octal, 8));
      index += 3;
    } else if (Object.hasOwn(GIT_QUOTED_PATH_ESCAPES, chars[index + 1])) {
      bytes.push(GIT_QUOTED_PATH_ESCAPES[chars[index + 1]]);
      index += 1;
    } else {
      return normalizeAssessmentDiffPath(raw);
    }
  }
  return normalizeAssessmentDiffPath(Buffer.from(bytes).toString("utf8"));
}

function mergeAssessmentSourceRanges(ranges = []) {
  const byIdentity = new Map();
  for (const range of ranges) {
    const sourcePath = normalizeAssessmentDiffPath(range?.path);
    const start = Number(range?.start_line);
    const end = Number(range?.end_line);
    if (!sourcePath || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) continue;
    const sourceVersion = String(range?.source_version || "").trim() || null;
    const origin = String(range?.origin || "assessment_inline_diff").trim() || "assessment_inline_diff";
    const dependencyJobId = Number(range?.dependency_job_id) || null;
    const key = JSON.stringify([sourcePath, sourceVersion, origin, dependencyJobId]);
    const entry = byIdentity.get(key) || {
      path: sourcePath,
      source_version: sourceVersion,
      origin,
      ...(dependencyJobId ? { dependency_job_id: dependencyJobId } : {}),
      ranges: [],
    };
    entry.ranges.push({ start, end });
    byIdentity.set(key, entry);
  }
  return [...byIdentity.values()].flatMap((entry) => {
    const sorted = entry.ranges.sort((left, right) => left.start - right.start || left.end - right.end);
    const merged = [];
    for (const range of sorted) {
      const previous = merged.at(-1);
      if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    }
    return merged.map((range) => ({
      path: entry.path,
      start_line: range.start,
      end_line: range.end,
      source_version: entry.source_version,
      origin: entry.origin,
      ...(entry.dependency_job_id ? { dependency_job_id: entry.dependency_job_id } : {}),
    }));
  });
}

export function assessmentInlineDiffSourceRanges(rawDiff, {
  sourceVersion = null,
  origin = "assessment_inline_diff",
  dependencyJobId = null,
} = {}) {
  const ranges = [];
  let currentPath = "";
  for (const line of String(rawDiff || "").split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      currentPath = gitOutputPath(line.slice(4));
      continue;
    }
    if (!currentPath) continue;
    const hunk = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] == null ? 1 : Number(hunk[2]);
    if (!Number.isInteger(start) || !Number.isInteger(count) || start < 1 || count < 1) continue;
    ranges.push({
      path: currentPath,
      start_line: start,
      end_line: start + count - 1,
      source_version: String(sourceVersion || "").trim() || null,
      origin,
      ...(Number(dependencyJobId) > 0 ? { dependency_job_id: Number(dependencyJobId) } : {}),
    });
  }
  return mergeAssessmentSourceRanges(ranges);
}

function assessmentDiffRange(assessmentContext) {
  const head = String(assessmentContext?.commit_hash || "").trim();
  const base = String(assessmentContext?.commit_base_hash || "").trim();
  if (!head) return "";
  return base ? `${base}..${head}` : `${head}^!`;
}

function applyAssessmentInlineDiff(assessmentContext, rawDiff, { stat = "", failed = false } = {}) {
  const diff = String(rawDiff || "").trim();
  const bytes = Buffer.byteLength(diff, "utf8");
  delete assessmentContext.scoped_git_diff;
  delete assessmentContext.scoped_git_diff_source_ranges;
  assessmentContext.scoped_git_diff_bytes = bytes || null;
  assessmentContext.scoped_git_diff_stat = String(stat || "").trim() || null;
  if (failed) {
    assessmentContext.scoped_git_diff_status = "prefetch_failed";
  } else if (diff && bytes <= ASSESSMENT_INLINE_DIFF_MAX_BYTES) {
    assessmentContext.scoped_git_diff = diff;
    assessmentContext.scoped_git_diff_status = "complete";
    assessmentContext.scoped_git_diff_source_ranges = assessmentInlineDiffSourceRanges(diff, {
      sourceVersion: assessmentContext.commit_hash || assessmentContext.branch_net_diff_head || null,
    });
  } else if (diff || bytes > ASSESSMENT_INLINE_DIFF_MAX_BYTES) {
    assessmentContext.scoped_git_diff_status = "over_inline_cap";
  } else {
    assessmentContext.scoped_git_diff_status = "empty";
  }
  return assessmentContext;
}

function assessmentDependencyAttempts(assessmentContext) {
  const taskMode = String(assessmentContext?.task_mode || "code").trim().toLowerCase();
  if (taskMode !== "code") return [];
  const jobId = Number(assessmentContext?.job_id);
  if (!Number.isInteger(jobId) || jobId <= 0) return [];
  let currentJob;
  let dependencies;
  try {
    currentJob = getJob(jobId);
    dependencies = getDependencies(jobId)
      .filter((dependency) => dependency.dep_status === "succeeded")
      .slice(0, ASSESSMENT_DEPENDENCY_MAX_JOBS);
  } catch {
    return [];
  }
  const candidates = [];
  for (const dependency of dependencies) {
    let dependencyJob;
    let attempt;
    try {
      dependencyJob = getJob(dependency.depends_on_job_id);
      if (!dependencyJob
        || dependencyJob.work_item_id !== currentJob?.work_item_id
        || !ASSESSABLE_JOB_TYPES.has(dependencyJob.job_type)) continue;
      attempt = getAttempts(dependencyJob.id)
        .filter((entry) => entry.status === "succeeded" && String(entry.commit_hash || "").trim())
        .sort((left, right) => Number(right.attempt_number || 0) - Number(left.attempt_number || 0))[0];
    } catch {
      continue;
    }
    if (!attempt) continue;
    candidates.push({
      dependency_kind: dependency.dependency_kind,
      job: dependencyJob,
      attempt,
    });
  }
  return candidates;
}

function dependencyDiffRange(attempt) {
  const head = String(attempt?.commit_hash || "").trim();
  const base = String(attempt?.commit_base_hash || "").trim();
  if (!head) return "";
  return base ? `${base}..${head}` : `${head}^!`;
}

function assessmentDependencyPathList(raw = "") {
  return [...new Set(String(raw || "")
    .split(/\r?\n/)
    .map(gitOutputPath)
    .filter(Boolean))]
    .slice(0, ASSESSMENT_DEPENDENCY_MAX_FILES);
}

function dependencyContextEntry(candidate, {
  diff = "",
  stat = "",
  paths = [],
  currentChanges = "",
  currentHead = "",
  inlineBudgetBytes = ASSESSMENT_DEPENDENCY_DIFF_MAX_BYTES,
  failed = false,
} = {}) {
  const bytes = Buffer.byteLength(String(diff || ""), "utf8");
  const withinInlineBudget = bytes <= Math.max(0, Number(inlineBudgetBytes) || 0);
  const currentChangedPaths = new Set(assessmentDependencyPathList(currentChanges));
  const sourceRanges = failed || !withinInlineBudget
    ? []
    : assessmentInlineDiffSourceRanges(diff, {
        sourceVersion: currentHead || candidate.attempt.commit_hash,
        origin: "assessment_dependency_diff",
        dependencyJobId: candidate.job.id,
      }).filter((range) => !currentChangedPaths.has(range.path));
  return {
    job_id: candidate.job.id,
    title: candidate.job.title,
    dependency_kind: candidate.dependency_kind,
    commit_hash: candidate.attempt.commit_hash,
    commit_base_hash: candidate.attempt.commit_base_hash || null,
    files: paths,
    stat: String(stat || "").trim() || null,
    diff: !failed && diff && withinInlineBudget ? String(diff).trim() : null,
    status: failed
      ? "prefetch_failed"
      : !withinInlineBudget ? "over_inline_cap" : "complete",
    bytes,
    source_ranges: sourceRanges,
  };
}

function attachAssessmentDependencyDiffs(assessmentContext, cwd) {
  const currentHead = String(assessmentContext?.commit_hash || assessmentContext?.branch_net_diff_head || "").trim();
  const entries = [];
  let remainingInlineBytes = ASSESSMENT_DEPENDENCY_DIFF_MAX_BYTES;
  for (const candidate of assessmentDependencyAttempts(assessmentContext)) {
    const range = dependencyDiffRange(candidate.attempt);
    if (!range) continue;
    try {
      const paths = assessmentDependencyPathList(gitExec(["diff", "--relative", "--name-only", range], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 2,
      }));
      if (paths.length === 0) continue;
      const diff = gitExec(["diff", "--relative", "--unified=6", range, "--", ...paths], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 8,
      });
      const stat = gitExec(["diff", "--relative", "--stat", "--summary", range, "--", ...paths], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 2,
      });
      const currentChanges = currentHead
        ? gitExec(["diff", "--relative", "--name-only", `${candidate.attempt.commit_hash}..${currentHead}`, "--", ...paths], cwd, {
            timeoutMs: 15000,
            maxBuffer: 1024 * 1024 * 2,
          })
        : paths.join("\n");
      const entry = dependencyContextEntry(candidate, {
        diff,
        stat,
        paths,
        currentChanges,
        currentHead,
        inlineBudgetBytes: remainingInlineBytes,
      });
      entries.push(entry);
      if (entry.diff) remainingInlineBytes = Math.max(0, remainingInlineBytes - entry.bytes);
    } catch {
      entries.push(dependencyContextEntry(candidate, { failed: true }));
    }
  }
  assessmentContext.dependency_git_diffs = entries;
  assessmentContext.dependency_git_diff_source_ranges = mergeAssessmentSourceRanges(
    entries.flatMap((entry) => entry.source_ranges || []),
  );
}

async function attachAssessmentDependencyDiffsAsync(assessmentContext, cwd) {
  const currentHead = String(assessmentContext?.commit_hash || assessmentContext?.branch_net_diff_head || "").trim();
  const entries = [];
  let remainingInlineBytes = ASSESSMENT_DEPENDENCY_DIFF_MAX_BYTES;
  for (const candidate of assessmentDependencyAttempts(assessmentContext)) {
    const range = dependencyDiffRange(candidate.attempt);
    if (!range) continue;
    try {
      const rawPaths = await gitExecAsync(["diff", "--relative", "--name-only", range], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 2,
      });
      const paths = assessmentDependencyPathList(rawPaths);
      if (paths.length === 0) continue;
      const [diff, stat, currentChanges] = await Promise.all([
        gitExecAsync(["diff", "--relative", "--unified=6", range, "--", ...paths], cwd, {
          timeoutMs: 15000,
          maxBuffer: 1024 * 1024 * 8,
        }),
        gitExecAsync(["diff", "--relative", "--stat", "--summary", range, "--", ...paths], cwd, {
          timeoutMs: 15000,
          maxBuffer: 1024 * 1024 * 2,
        }),
        currentHead
          ? gitExecAsync(["diff", "--relative", "--name-only", `${candidate.attempt.commit_hash}..${currentHead}`, "--", ...paths], cwd, {
              timeoutMs: 15000,
              maxBuffer: 1024 * 1024 * 2,
            })
          : Promise.resolve(paths.join("\n")),
      ]);
      const entry = dependencyContextEntry(candidate, {
        diff,
        stat,
        paths,
        currentChanges,
        currentHead,
        inlineBudgetBytes: remainingInlineBytes,
      });
      entries.push(entry);
      if (entry.diff) remainingInlineBytes = Math.max(0, remainingInlineBytes - entry.bytes);
    } catch {
      entries.push(dependencyContextEntry(candidate, { failed: true }));
    }
  }
  assessmentContext.dependency_git_diffs = entries;
  assessmentContext.dependency_git_diff_source_ranges = mergeAssessmentSourceRanges(
    entries.flatMap((entry) => entry.source_ranges || []),
  );
}

export function __testApplyAssessmentInlineDiff(assessmentContext, rawDiff, options = {}) {
  return applyAssessmentInlineDiff(assessmentContext, rawDiff, options);
}

export function __testAssessmentDiffRange(assessmentContext) {
  return assessmentDiffRange(assessmentContext);
}

function branchAssessmentDiffContext(assessmentContext, branchNetDiff) {
  const knownBytes = Number(assessmentContext.branch_net_diff_bytes);
  const overCap = assessmentContext.branch_net_diff_truncated === true
    || (Number.isFinite(knownBytes) && knownBytes > ASSESSMENT_INLINE_DIFF_MAX_BYTES);
  applyAssessmentInlineDiff(assessmentContext, overCap ? "" : branchNetDiff, {
    stat: assessmentContext.branch_net_diff_stat || "",
  });
  if (overCap) {
    assessmentContext.scoped_git_diff_bytes = knownBytes || null;
    assessmentContext.scoped_git_diff_status = "over_inline_cap";
  }
  assessmentContext.scoped_diff_narrative = [
    `BRANCH NET DIFF: zero-commit attempt found existing committed WI branch changes vs ${assessmentContext.branch_net_diff_target || "target"}.`,
    Array.isArray(assessmentContext.branch_net_diff_files) && assessmentContext.branch_net_diff_files.length > 0
      ? `Files: ${assessmentContext.branch_net_diff_files.join(", ")}`
      : null,
  ].filter(Boolean).join("\n");
  return assessmentContext;
}

export function attachAssessmentDiffContext(assessmentContext = null, cwd = null) {
  if (!assessmentContext || typeof assessmentContext !== "object" || !cwd) return assessmentContext;
  const branchNetDiff = String(assessmentContext.branch_net_diff || "").trim();
  if (branchNetDiff || assessmentContext.branch_net_diff_truncated === true) {
    branchAssessmentDiffContext(assessmentContext, branchNetDiff);
    attachAssessmentDependencyDiffs(assessmentContext, cwd);
    return assessmentContext;
  }
  const diffRange = assessmentDiffRange(assessmentContext);
  const scopedPaths = [...new Set([
    ...(Array.isArray(assessmentContext.files_committed) ? assessmentContext.files_committed : []),
    ...(Array.isArray(assessmentContext.files_reverted) ? assessmentContext.files_reverted : []),
  ].filter(Boolean).map((value) => String(value).replace(/\\/g, "/")))];
  if (!diffRange || scopedPaths.length === 0) {
    attachAssessmentDependencyDiffs(assessmentContext, cwd);
    return assessmentContext;
  }
  try {
    const diffArgs = ["diff", "--relative", "--unified=6", diffRange, "--", ...scopedPaths];
    const statArgs = ["diff", "--relative", "--stat", "--summary", diffRange, "--", ...scopedPaths];
    const diff = gitExec(diffArgs, cwd, {
      timeoutMs: 15000,
      maxBuffer: 1024 * 1024 * 8,
    });
    const stat = gitExec(statArgs, cwd, { timeoutMs: 15000, maxBuffer: 1024 * 1024 * 2 });
    applyAssessmentInlineDiff(assessmentContext, diff, { stat });
  } catch {
    applyAssessmentInlineDiff(assessmentContext, "", { failed: true });
  }
  attachAssessmentDependencyDiffs(assessmentContext, cwd);
  attachDiffNarrative(assessmentContext, cwd);
  return assessmentContext;
}

export async function attachAssessmentDiffContextAsync(assessmentContext = null, cwd = null, { projectDir = null } = {}) {
  if (!assessmentContext || typeof assessmentContext !== "object" || !cwd) return assessmentContext;
  const branchNetDiff = String(assessmentContext.branch_net_diff || "").trim();
  if (branchNetDiff || assessmentContext.branch_net_diff_truncated === true) {
    branchAssessmentDiffContext(assessmentContext, branchNetDiff);
    await attachAssessmentDependencyDiffsAsync(assessmentContext, cwd);
    return assessmentContext;
  }
  const diffRange = assessmentDiffRange(assessmentContext);
  const scopedPaths = [...new Set([
    ...(Array.isArray(assessmentContext.files_committed) ? assessmentContext.files_committed : []),
    ...(Array.isArray(assessmentContext.files_reverted) ? assessmentContext.files_reverted : []),
  ].filter(Boolean).map((value) => String(value).replace(/\\/g, "/")))];
  if (!diffRange || scopedPaths.length === 0) {
    await attachAssessmentDependencyDiffsAsync(assessmentContext, cwd);
    return assessmentContext;
  }
  try {
    const [stdout, stat] = await Promise.all([
      gitExecAsync(["diff", "--relative", "--unified=6", diffRange, "--", ...scopedPaths], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 8,
      }),
      gitExecAsync(["diff", "--relative", "--stat", "--summary", diffRange, "--", ...scopedPaths], cwd, {
        timeoutMs: 15000,
        maxBuffer: 1024 * 1024 * 2,
      }),
    ]);
    applyAssessmentInlineDiff(assessmentContext, stdout, { stat });
  } catch {
    applyAssessmentInlineDiff(assessmentContext, "", { failed: true });
  }
  await attachAssessmentDependencyDiffsAsync(assessmentContext, cwd);
  await attachDiffNarrativeAsync(assessmentContext, cwd);
  await attachMergeResolutionEvidenceAsync(assessmentContext, cwd, projectDir);
  return assessmentContext;
}

// The primary diff and narrative are against the work-item side of a target
// merge; show the committed files the target also changed against the target
// side too, so a resolution that drops the target's hunk is visible to the
// assessor. Ranges without a target merge return no evidence.
async function attachMergeResolutionEvidenceAsync(assessmentContext, cwd, projectDir = null) {
  const files = Array.isArray(assessmentContext.files_committed) ? assessmentContext.files_committed : [];
  if (files.length === 0 || !assessmentContext.commit_base_hash) return;
  try {
    const evidence = await buildMergeResolutionEvidenceAsync({
      cwd,
      commitHash: assessmentContext.commit_hash,
      baseHash: assessmentContext.commit_base_hash,
      files,
      projectDir,
    });
    if (!evidence) return;
    assessmentContext.merge_resolution_evidence = evidence.text;
    assessmentContext.merge_resolution_missing_target_lines = evidence.missingLineCount;
  } catch {
    const resolutionFiles = Array.isArray(assessmentContext.merge_resolution_files) ? assessmentContext.merge_resolution_files : [];
    if (resolutionFiles.length > 0) {
      assessmentContext.merge_resolution_evidence = `TARGET MERGE RESOLUTION evidence unavailable (git failed) for ${JSON.stringify(resolutionFiles)}; verify these files against the target branch's version before passing.`;
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// packetToContextString — format the file context as a prompt section
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Build a prompt-ready context string from packet fields.
 * The packet is the source of truth — this just formats it for the model.
 */
export function renderAtlasHandoffSections(packet) {
  const meta = renderAtlasHandoffSectionsWithMetaFromModule(packet);
  if (packet && typeof packet === "object") {
    // Stashed for the prompt-section accounting observation (operator-facing
    // telemetry only; never rendered into the agent prompt).
    packet.atlas_render_meta = {
      char_count: meta.charCount,
      original_length: meta.originalLength,
      trim_level: meta.trimLevel,
      truncated: meta.truncated,
      cap: meta.cap,
    };
  }
  return meta.text;
}

export function collectAtlasCoveredFiles(packet) {
  return collectAtlasCoveredFilesFromModule(packet);
}

export function packetToContextString(packet) {
  return packetToContextStringFromModule(packet);
}

export function packetToDynamicContextString(packet) {
  return packetToDynamicContextStringFromModule(packet);
}

export async function buildPromptAsync(packet, instructions, opts = {}) {
  return await composePromptRemoteAware(packet, instructions, opts);
}

export async function composePromptRemoteAware(packet, instructions, opts = {}) {
  const mode = getPosseRemoteMode();
  if (!packet) {
    const err = new Error("Remote prompt composition requires a handoff context packet");
    err.code = "POSSE_REMOTE_REQUIRED";
    throw err;
  }

  const providerName = String(opts.providerName || "").trim().toLowerCase();
  if (!providerName) {
    const err = new Error("Remote prompt composition requires a provider selected by the AgentDispatcher");
    err.code = "POSSE_AGENT_PROVIDER_ROUTE_REQUIRED";
    throw err;
  }
  const composer = await timeHandoffStep(packet, "prompt.remote_composer_init", () => opts.composer || getDefaultRemoteComposer());
  const remoteOpts = {
    providerName,
    projectDir: opts.projectDir || null,
    maxPromptChars: Number(opts.maxPromptChars) > 0 ? Number(opts.maxPromptChars) : _maxPromptChars(),
    maxContextChars: Number(opts.maxContextChars) > 0 ? Number(opts.maxContextChars) : _maxContextChars(),
  };

  if (packet.recipient === "planner") {
    const research = packet._raw_payload?.research_evidence;
    if (research) packet.hash_ref_packet = issueHandoffTraversalRefsForCurrentCall(packet, {
      source: "atlas", ...research,
    });
  }
  if (packet.recipient === "dev" || packet.job_type === "fix") {
    const issuedHashRefPacket = issueHandoffTraversalRefsForCurrentCall(
      packet,
      packet.hash_ref_packet || packet.dev_brief?.hash_ref_packet,
    );
    if (issuedHashRefPacket) {
      const observation = getObservationContext() || {};
      const expanded = expandHashRefHandoffPacketForDevBrief(issuedHashRefPacket, {
        context: {
          work_item_id: packet.work_item_id ?? observation.work_item_id ?? null,
          job_id: packet.job_id ?? observation.job_id ?? null,
          attempt_id: observation.attempt_id ?? packet.attempt_id ?? null,
          agent_call_id: observation.agent_call_id ?? packet.agent_call_id ?? null,
          cwd: packet.cwd,
        },
      });
      packet.hash_ref_packet = expanded.packet || issuedHashRefPacket;
    }
  }

  try {
    const remote = await timeHandoffStep(packet, "prompt.remote_compile", () => composer.composePrompt(packet, instructions, remoteOpts), {
      timeoutMs: remoteCompileHandoffTimeoutMs(),
    });
    try {
      materializeRenderedLifecycleCoverage(packet, { deliveredPrompt: remote.prompt });
    } catch {
      // Coverage accounting must never make prompt composition fail.
    }
    packet.prompt = remote.userPrompt || remote.prompt;
    packet.remote_full_prompt = remote.prompt || null;
    packet.remote_prompt_composed = true;
    packet.remote_prompt_metadata = remote.metadata || null;
    packet.remote_prompt_response = remote.response || null;
    packet.remote_system_prompt = remote.systemPrompt || null;
    packet.remote_stable_context = remote.stableContext || remote.response?.stable_context || null;
    packet.remote_issuance = remote.issuance || remote.response?.issuance || packet.remote_issuance || null;
    packet.remote_tool_surface = Array.isArray(packet.remote_issuance?.tool_surface)
      ? packet.remote_issuance.tool_surface.slice()
      : (Array.isArray(remote.response?.issuance?.tool_surface) ? remote.response.issuance.tool_surface.slice() : packet.remote_tool_surface || []);
    packet.stable_context = remote.stableContext || null;
    packet.posse_remote = {
      mode,
      source: "remote",
      ok: true,
      latency_ms: remote.latencyMs,
      metadata: remote.metadata || null,
    };
    return remote.userPrompt || remote.prompt;
  } catch (err) {
    packet.posse_remote = {
      mode,
      source: "remote_required",
      ok: false,
      error: err?.message || String(err),
    };
    const requiredErr = new Error(`Posse remote prompt compiler required but unavailable: ${err?.message || String(err)}`);
    requiredErr.code = "POSSE_REMOTE_REQUIRED";
    requiredErr.cause = err;
    throw requiredErr;
  }
}

export function buildResumeHandoff({
  packet = null,
  instructions = "",
  priorSession = null,
  role = null,
} = {}) {
  const dynamicContext = packet?.prompt_dynamic_context || (packet ? packetToDynamicContextString(packet) : "");
  const parts = [
    "SESSION RESUME DELTA",
    [
      `Resuming provider session${priorSession?.id ? ` #${priorSession.id}` : ""}`,
      priorSession?.hop_count != null ? `at hop ${priorSession.hop_count}.` : ".",
      "The base role prompt, contracts, skill guidance, and prior turn context remain in session memory.",
    ].join(" "),
    "Continue obeying all original role, file-scope, tool, status, and output-format requirements.",
    role ? `ROLE: ${role}` : null,
    packet?.job_id ? `JOB: #${packet.job_id}` : null,
    priorSession?.parent_job_id ? `PRIOR JOB: #${priorSession.parent_job_id}` : null,
    "",
    "NEW TURN INSTRUCTIONS:",
    String(instructions || "").trim() || "(none)",
    dynamicContext ? `\nNEW OR CHANGED CONTEXT:\n${dynamicContext}` : null,
  ].filter((part) => part != null && String(part) !== "");

  const resumePrompt = parts.join("\n\n");
  if (packet) {
    packet.resumed_from = {
      session_id: priorSession?.id ?? null,
      hop_count: priorSession?.hop_count ?? null,
    };
    packet.resume_prompt = resumePrompt;
  }
  return resumePrompt;
}

// ═════════════════════════════════════════════════════════════════════════════
// Post-call helpers
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Parse a MISSING_CONTEXT response from dev output.
 * Returns array of file paths or null.
 */
export function parseMissingContext(output, { maxFiles = 5 } = {}) {
  const match = output.match(/MISSING_CONTEXT[:\s]*\n?([\s\S]*?)(?:---|$)/i);
  if (!match) return null;

  const neededFiles = [];
  const addCandidate = (raw) => {
    const token = String(raw || "")
      .trim()
      .replace(/^["'`]+|["'`,.;:]+$/g, "");
    if (token && looksLikeConcreteRequestedFile(token)) neededFiles.push(token);
  };
  // Lines can list several paths ("src/a.js, src/b.js"); keep every token that
  // passes the path validation rather than only the first.
  const addLineCandidates = (raw) => {
    const text = String(raw || "").trim();
    const quoted = text.match(/^(?:"([^"]+)"|`([^`]+)`)$/);
    if (quoted) {
      addCandidate(quoted[1] || quoted[2]);
      return;
    }
    for (const token of text.split(/[\s,]+/)) addCandidate(token);
  };

  for (const line of match[1].split(/\r?\n/)) {
    const bullet = line.match(/^\s*(?:[-*]|\u2022)\s+(.+)$/);
    if (bullet) addLineCandidates(bullet[1]);
  }

  const compact = match[1].trim();
  if (compact && !compact.includes("\n") && !/^(?:[-*]|•)\s/.test(compact)) {
    addLineCandidates(compact);
  }
  try {
    const parsed = JSON.parse(match[1]);
    if (Array.isArray(parsed.needed_files)) {
      for (const filePath of parsed.needed_files) addCandidate(filePath);
    }
  } catch { /* not JSON */ }

  const cap = Math.max(1, Number.parseInt(String(maxFiles || 5), 10) || 5);
  return neededFiles.length > 0 ? [...new Set(neededFiles)].slice(0, cap) : null;
}

// ═════════════════════════════════════════════════════════════════════════════
// File-request parsing + risk classification

export function classifyFileRisk(filePath) {
  return classifyFileRiskFromModule(filePath);
}

export function isHighRiskPath(filePath) {
  return isHighRiskPathFromModule(filePath);
}

export function parseFileRequest(output) {
  return parseFileRequestFromModule(output);
}

export function splitFileRequestsByRisk(requests) {
  return splitFileRequestsByRiskFromModule(requests);
}

export function parseResearcherStructuredOutput(output) {
  return parseResearcherStructuredOutputFromModule(output);
}

export function researcherOutputNeedsHuman(output) {
  return researcherOutputNeedsHumanFromModule(output);
}

export function extractResearcherFiles(artifacts) {
  return extractResearcherFilesFromModule(artifacts);
}

export function normalizeResearcherKeySymbols(parsed, maxItems = 24) {
  return normalizeResearcherKeySymbolsFromModule(parsed, maxItems);
}

export function normalizeResearcherFilePriorities(parsed) {
  return normalizeResearcherFilePrioritiesFromModule(parsed);
}

export function normalizeResearcherCitationTriage(parsed, opts = {}) {
  return normalizeResearcherCitationTriageFromModule(parsed, opts);
}

export function sanitizeResearcherStructuredOutput(output) {
  return sanitizeResearcherStructuredOutputFromModule(output);
}

export function researcherPacketToStructuredOutput(packet) {
  return researcherPacketToStructuredOutputFromModule(packet);
}

export { getAgentHandoffRecord, getLatestCommittedAgentHandoffPacket } from "./agent-handoff-records.js";

export {
  bindAutoExpandedDevBriefEvidenceToAgentCall,
  expandHashRefHandoffPacketForDevBrief,
  expandHashRefHandoffPacketProofs,
  normalizeHashRefHandoffPacket,
  reissueHashRefHandoffPacket,
  renderAutoExpandedDevBriefEvidence,
  renderHashRefHandoffPacket,
  stageAutoExpandedDevBriefEvidence,
} from "./helpers/hash-ref-packet.js";

// ─── Test-only exports ──────────────────────────────────────────────────────
export { _parseFunctions, _buildSmartPreload, _applyToolPolicy as __testApplyToolPolicy };
