import { renderRequirementContracts } from "../../planning/functions/requirement-contract.js";
import { AutomationOwnerClient } from "../../automation/classes/AutomationOwnerClient.js";
import { repositoryID } from "../../automation/functions/paths.js";
import { RemotePromptClient } from "./RemotePromptClient.js";
import { getPromptBundleVersion, loadRemotePromptBundle } from "../functions/prompt-bundle.js";
import { buildRemoteCompileRequest } from "../functions/request.js";
import { renderLocalEnrichment } from "../functions/render-enrichment.js";
import { renderAutoExpandedDevBriefEvidence, stageAutoExpandedDevBriefEvidence } from "../../handoff/functions/helpers/hash-ref-packet.js";
import { getPosseRemoteTimeoutMs, getPosseRemoteUrl } from "../functions/mode.js";
import { getSetting } from "../../queue/functions/settings.js";
import { getWorkItem } from "../../queue/functions/index.js";
import { atlasMemoryEnabled } from "../../../shared/policies/functions/memory-mode.js";
import { recordObservation } from "../../observability/functions/observations.js";
import { log } from "../../../shared/telemetry/functions/logging/logger.js";
import { estimateTokensFromChars, resolveContextCompactionConfig } from "../../settings/functions/context-compaction.js";
import { deriveRemoteToolSurfaceNarrowing, normalizeRemoteIssuedPolicy } from "../../../shared/tools/functions/issued-tool-policy.js";
import { resolveResearchBudgetVisibility, resolveResearchSynthesisMaxPhysicalCalls } from "../../integrations/functions/deterministic-mcp/gate-settings.js";
import { buildResearchWorkBudgetUpfrontText } from "../../integrations/functions/deterministic-mcp/research-synthesis.js";

const DEFAULT_LOCAL_ENRICHMENT_ENABLED = false;

function joinPromptParts(parts = []) {
  return parts
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function withoutRemoteMemoryContract(value) {
  if (typeof value !== "string" || !value) return value;
  return value
    .replace(
      /\n={20,}\nMEMORY CURATION\n={20,}\n[\s\S]*?(?=\n={20,}\nROLE BOUNDARIES)/u,
      "",
    )
    .replace(
      /\n\s*"memories"\s*:\s*\[[\s\S]*?\n\s*"planner_file_priorities"\s*:/u,
      '\n  "planner_file_priorities":',
    )
    .replace(
      /\n {2}- memories: REQUIRED array[\s\S]*?(?=\n {2}- planner_file_priorities:)/u,
      "",
    );
}

function withoutRemoteMemoryContractFields(response) {
  if (!response || typeof response !== "object") return response;
  const out = { ...response };
  for (const field of ["system_prompt", "stable_context", "user_prompt", "final_prompt"]) {
    if (typeof out[field] === "string") out[field] = withoutRemoteMemoryContract(out[field]);
  }
  return out;
}

function resolveFallbackReadBudget(policyFallbackReads, existingFallbackReads, existingSource = null) {
  const localParsed = Number(existingFallbackReads);
  const hasLocal = Number.isFinite(localParsed);
  const localBudget = hasLocal ? Math.max(0, Math.floor(localParsed)) : null;
  // The remote role policy carries a per-role default. The local harness
  // escalates the assessor's allowance deliberately (model tier, scope size,
  // retry step); clamping that to the remote default made every escalation
  // a no-op, so an explicit harness budget stands as issued.
  if (localBudget != null && existingSource === "harness") return localBudget;
  const remoteParsed = Number(policyFallbackReads);
  if (!Number.isFinite(remoteParsed)) return localBudget;
  const remoteBudget = Math.max(0, Math.floor(remoteParsed));
  return localBudget == null ? remoteBudget : Math.min(localBudget, remoteBudget);
}

export class RemoteComposer {
  constructor({
    client = null,
    clientOptions = {},
    automationClient = null,
    renderEnrichment = renderLocalEnrichment,
    reloadPromptBundle = loadRemotePromptBundle,
    readSetting = getSetting,
    readWorkItem = getWorkItem,
    now = () => Date.now(),
    warn = log.warn,
    enableLocalEnrichment = DEFAULT_LOCAL_ENRICHMENT_ENABLED,
  } = {}) {
    this.client = client || new RemotePromptClient({
      baseUrl: getPosseRemoteUrl(),
      timeoutMs: getPosseRemoteTimeoutMs(),
      maxRetries: 0,
      ...clientOptions,
    });
    this.automationClient = automationClient || new AutomationOwnerClient({ timeoutMs: 250 });
    this.renderEnrichment = renderEnrichment;
    this.reloadPromptBundle = typeof reloadPromptBundle === "function" ? reloadPromptBundle : loadRemotePromptBundle;
    this.readSetting = typeof readSetting === "function" ? readSetting : getSetting;
    this.readWorkItem = typeof readWorkItem === "function" ? readWorkItem : getWorkItem;
    this.now = now;
    this.warn = typeof warn === "function" ? warn : () => {};
    this.enableLocalEnrichment = enableLocalEnrichment === true;
  }

  async composePrompt(packet, instructions, {
    providerName = null,
    projectDir = null,
    maxPromptChars = null,
    maxContextChars = null,
  } = {}) {
    (localPolicyCeiling(packet?.tool_policy));
    // Worker-owned root, not packet.cwd (which may be a worktree) or task capabilities.
    // Gate creation runs concurrently and performs the same owner-scoped check.
    const customToolsAvailable = !!projectDir
      && String(providerName || "").toLowerCase().replaceAll("_", "-") !== "posse-local"
      && await this.automationClient.hasAvailableTools({
        scope: "repository", repo_id: repositoryID(projectDir), role: packet?.recipient,
      });
    const request = buildRemoteCompileRequest(packet, instructions, {
      providerName,
      maxPromptChars,
      maxContextChars,
      includeFinalPrompt: true,
      customToolsAvailable: customToolsAvailable === true,
    });
    const started = this.now();
    const compiledResponse = await this.client.compile(request);
    const authorityIssuance = typeof this.client.consumeCompileIssuance === "function"
      ? this.client.consumeCompileIssuance(compiledResponse)
      : null;
    const response = atlasMemoryEnabled() && request?.options?.memory_mode !== "off"
      ? compiledResponse : withoutRemoteMemoryContractFields(compiledResponse);
    const latencyMs = Math.max(0, this.now() - started);
    const promptVersion = normalizePromptVersion(response?.prompt_version);
    let bundlePromptVersion = getPromptBundleVersion();
    let promptVersionSkew = promptVersionSkewMetadata(bundlePromptVersion, promptVersion);
    if (promptVersionSkew) {
      const previousBundlePromptVersion = bundlePromptVersion;
      const reloadedBundle = await this.reloadPromptBundle({ client: this.client, force: true });
      bundlePromptVersion = normalizePromptVersion(reloadedBundle?.prompt_version) || getPromptBundleVersion();
      promptVersionSkew = promptVersionSkewMetadata(bundlePromptVersion, promptVersion);
      if (promptVersionSkew) {
        packet.remote_prompt_version_skew = promptVersionSkew;
        this.warn("posse-remote", "Remote prompt compile version differs from active prompt bundle after reload", {
          previousBundlePromptVersion,
          bundlePromptVersion,
          compilePromptVersion: promptVersion,
          role: packet?.recipient || null,
          jobId: packet?.job_id || null,
          wiId: packet?.work_item_id || null,
        });
        const err = new Error("Remote prompt compile version differs from active prompt bundle after reload");
        err.code = "POSSE_REMOTE_PROMPT_VERSION_SKEW";
        err.skew = promptVersionSkew;
        throw err;
      }
      packet.remote_prompt_bundle_reloaded = {
        previous_prompt_version: previousBundlePromptVersion,
        prompt_version: bundlePromptVersion,
      };
      this.warn("posse-remote", "Reloaded active prompt bundle after remote prompt compile version changed", {
        previousBundlePromptVersion,
        bundlePromptVersion,
        compilePromptVersion: promptVersion,
        role: packet?.recipient || null,
        jobId: packet?.job_id || null,
        wiId: packet?.work_item_id || null,
      });
    }
    applyRemoteIssuanceToPacket(packet, response, { authorityIssuance });
    const systemPrompt = String(response?.system_prompt || "").trim() || null;
    const stableContext = String(response?.stable_context || "").trim() || null;
    const remoteUserPrompt = String(response?.user_prompt || "").trim() || null;
    let skeleton = response?.final_prompt || joinPromptParts([
      systemPrompt,
      stableContext,
      remoteUserPrompt,
    ]);
    if (!skeleton) throw new Error("remote prompt compile returned an empty prompt");
    const localPolicyOverlay = renderLocalPolicyOverlay(packet, {
      localPolicy: packet?.tool_policy,
    });
    // The enrichment cwd is the local file-read sandbox root. It must come
    // from the local packet, never the remote response — a compromised remote
    // could otherwise point cwd at an arbitrary directory and have its files
    // inlined into the provider prompt.
    const reviewing = packet.recipient === "assessor" && packet.agent_coordination?.final_review_v1 === true;
    const enrichment = this.enableLocalEnrichment && !reviewing
      ? this.renderEnrichment(response?.handoff, {
        cwd: packet?.cwd || process.cwd(),
      })
      : "";
    const promptCap = Number(maxPromptChars);
    const researchCoverage = packet?.recipient === "planner"
      ? packet?._raw_payload?.research_evidence?.completion_coverage : null;
    const inheritedResearch = packet?.recipient === "planner" ? joinPromptParts([
      Array.isArray(researchCoverage) && researchCoverage.length > 0
        ? `RESEARCH COMPLETION COVERAGE (claim indexes refer to rendered evidence labels):\n${JSON.stringify(researchCoverage)}` : "",
    ]) : "";
    const originalRequirements = renderRequirementContracts({
      _requirement_contracts: packet?._local_requirement_contracts,
      _own_requirement_digests: packet?._local_own_requirement_digests,
    }, packet?._local_requirement_render || {});
    const followUpEvidence = packet?.recipient === "planner" ? packet?._local_followup_context : null;
    const basePrompt = joinPromptParts([skeleton, localPolicyOverlay, enrichment, inheritedResearch, originalRequirements, followUpEvidence]);
    const evidenceBudget = Number.isFinite(promptCap) && promptCap > 0
      ? Math.max(0, Math.min(32000, promptCap - basePrompt.length - 2))
      : undefined;
    const localDevBriefEvidence = renderAutoExpandedDevBriefEvidence(reviewing ? null : packet?.hash_ref_packet, {
      maxChars: evidenceBudget,
    });
    packet.dev_brief_evidence_dropped = localDevBriefEvidence.dropped;
    if (localDevBriefEvidence.text) {
      stageAutoExpandedDevBriefEvidence(packet, localDevBriefEvidence);
    }
    const prompt = joinPromptParts([basePrompt, localDevBriefEvidence.text]);
    const userPrompt = joinPromptParts([
      remoteUserPrompt || skeleton,
      localPolicyOverlay,
      enrichment,
      inheritedResearch,
      originalRequirements,
      followUpEvidence,
      localDevBriefEvidence.text,
    ]);
    if (Number.isFinite(promptCap) && promptCap > 0 && prompt.length > promptCap) {
      const err = new Error(`remote prompt exceeded max prompt chars (${prompt.length} > ${promptCap})`);
      err.code = "POSSE_PROMPT_TOO_LARGE";
      err.promptChars = prompt.length;
      err.maxPromptChars = promptCap;
      throw err;
    }
    // Sizes of the parts Node appends after the Remote skeleton. Remote's own
    // sections arrive sized in metadata.sections; these complete the ledger.
    const localSections = Object.entries({
      local_policy_overlay: localPolicyOverlay,
      enrichment,
      inherited_research: inheritedResearch,
      original_requirements: originalRequirements,
      followup_evidence: followUpEvidence,
      dev_brief_evidence: localDevBriefEvidence.text,
    }).map(([key, text]) => ({ key, chars: String(text || "").length })).filter((section) => section.chars > 0);
    const composed = {
      prompt,
      systemPrompt,
      localSections,
      stableContext,
      userPrompt,
      enrichment: enrichment || null,
      localDevBriefEvidence: localDevBriefEvidence.text || null,
      source: "remote",
      request,
      response,
      issuance: packet?.remote_issuance || null,
      latencyMs,
      localEnrichmentEnabled: this.enableLocalEnrichment,
      metadata: {
        ...(response?.metadata || {}),
        prompt_version: promptVersion,
        ...(bundlePromptVersion ? { bundle_prompt_version: bundlePromptVersion } : {}),
        ...(promptVersionSkew ? { prompt_version_skew: promptVersionSkew } : {}),
        local_enrichment_enabled: this.enableLocalEnrichment,
        local_dev_brief_evidence_chars: localDevBriefEvidence.text.length,
        local_dev_brief_evidence_refs: localDevBriefEvidence.expansions.length,
        latency_ms: latencyMs,
      },
    };
    recordPromptSectionAccounting(packet, composed, {
      readSetting: this.readSetting,
      readWorkItem: this.readWorkItem,
    });
    return composed;
  }
}

function sectionLabel(section, index) {
  if (!section || typeof section !== "object") return `section_${index + 1}`;
  return String(
    section.label
    || section.name
    || section.id
    || section.key
    || section.type
    || `section_${index + 1}`,
  );
}

function sectionCharCount(section) {
  if (!section || typeof section !== "object") return 0;
  const candidates = [
    section.char_count,
    section.charCount,
    section.chars,
    section.length,
    section.size_chars,
    section.sizeChars,
  ];
  for (const candidate of candidates) {
    const numeric = Number(candidate);
    if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  }
  const tokenCount = Number(section.token_count ?? section.tokenCount ?? section.tokens);
  return Number.isFinite(tokenCount) && tokenCount > 0 ? Math.floor(tokenCount * 4) : 0;
}

function promptSectionsForPnl(composed) {
  const metadataSections = Array.isArray(composed?.metadata?.sections) ? composed.metadata.sections : [];
  if (metadataSections.length > 0) {
    return metadataSections.map((section, index) => ({
      label: sectionLabel(section, index),
      chars: sectionCharCount(section),
    }));
  }
  return [
    { label: "system_prompt", chars: composed?.systemPrompt?.length || 0 },
    { label: "stable_context", chars: composed?.stableContext?.length || 0 },
    { label: "user_prompt", chars: composed?.userPrompt?.length || 0 },
    { label: "local_enrichment", chars: composed?.enrichment?.length || 0 },
  ];
}

function isPinnedExactSection(label) {
  return /(?:^|[^a-z0-9])(system|role|contract|policy|tool|scope|current[_ -]?task|operator|nudge|approval)(?:$|[^a-z0-9])/i
    .test(String(label || ""));
}

function recordRollingContextShadowPnl(packet, composed, { readSetting = getSetting, readWorkItem = getWorkItem } = {}) {
  const config = resolveContextCompactionConfig({
    readSetting,
    readWorkItem,
    workItemId: packet?.work_item_id ?? null,
  });
  if (config.mode === "off") return;
  const candidateMinTokens = Math.max(1000, Math.min(8000, Math.floor(config.triggerInputTokens / 4)));
  const sections = promptSectionsForPnl(composed)
    .map((section) => ({
      ...section,
      tokens: estimateTokensFromChars(section.chars),
      pinned_exact: isPinnedExactSection(section.label),
    }))
    .filter((section) => section.tokens > 0);
  const candidates = sections.filter((section) => !section.pinned_exact && section.tokens >= candidateMinTokens);
  if (candidates.length === 0) return;
  const sourceTokens = candidates.reduce((sum, section) => sum + section.tokens, 0);
  const targetTokens = Math.min(
    config.recentTargetTokens,
    Math.max(1000, Math.ceil(sourceTokens * 0.25)),
  );
  const grossSavedTokens = Math.max(0, sourceTokens - targetTokens);
  if (grossSavedTokens <= 0) return;
  const summarizerCostTokens = sourceTokens + targetTokens;
  const paybackCalls = Math.ceil(summarizerCostTokens / grossSavedTokens);
  recordObservation({
    work_item_id: packet?.work_item_id ?? null,
    job_id: packet?.job_id ?? null,
    observation_type: "context.rollup.shadow_pnl",
    summary: `Context rollup shadow P&L: ~${grossSavedTokens} gross token(s) saved, payback ${paybackCalls} call(s)`,
    detail: {
      mode: config.mode,
      estimate_method: "chars_div4_section_shadow",
      total_prompt_chars: composed?.prompt?.length || 0,
      source_tokens: sourceTokens,
      target_tokens: targetTokens,
      gross_saved_tokens: grossSavedTokens,
      summarizer_cost_tokens: summarizerCostTokens,
      payback_calls: paybackCalls,
      candidate_min_tokens: candidateMinTokens,
      thresholds: {
        pressure_input_tokens: config.triggerInputTokens,
        recent_target_tokens: config.recentTargetTokens,
      },
      config_source: config.source || null,
      candidate_sections: candidates.map((section) => ({
        label: section.label,
        chars: section.chars,
        tokens: section.tokens,
      })),
      pinned_exact_sections: sections
        .filter((section) => section.pinned_exact)
        .map((section) => ({ label: section.label, chars: section.chars, tokens: section.tokens })),
    },
  });
}

// Operator-facing accounting of what the compiled prompt cost per section.
// Telemetry only — nothing here is rendered into the agent prompt.
function recordPromptSectionAccounting(packet, composed, { readSetting = getSetting, readWorkItem = getWorkItem } = {}) {
  try {
    const metadata = composed?.metadata || {};
    const droppedCount = Array.isArray(metadata.sections_dropped) ? metadata.sections_dropped.length : 0;
    recordObservation({
      work_item_id: packet?.work_item_id ?? null,
      job_id: packet?.job_id ?? null,
      observation_type: "prompt.section.accounting",
      summary: `Prompt compiled: ${composed.prompt.length} chars`
        + (droppedCount > 0 ? `, ${droppedCount} section(s) dropped` : "")
        + (packet?.atlas_render_meta?.trim_level > 0 ? `, atlas trim level ${packet.atlas_render_meta.trim_level}` : ""),
      detail: {
        total_chars: composed.prompt.length,
        system_prompt_chars: composed.systemPrompt?.length || 0,
        stable_context_chars: composed.stableContext?.length || 0,
        user_prompt_chars: composed.userPrompt?.length || 0,
        enrichment_chars: composed.enrichment?.length || 0,
        recipient: packet?.recipient || packet?.job_type || null,
        prompt_version: metadata.prompt_version || null,
        local_sections: Array.isArray(composed.localSections) ? composed.localSections : [],
        sections: Array.isArray(metadata.sections) ? metadata.sections : null,
        sections_dropped: Array.isArray(metadata.sections_dropped) ? metadata.sections_dropped : [],
        atlas_render: packet?.atlas_render_meta || null,
      },
    });
    recordRollingContextShadowPnl(packet, composed, { readSetting, readWorkItem });
  } catch { /* accounting must never break compose */ }
}

function applyRemoteIssuanceToPacket(packet, response, { authorityIssuance = null } = {}) {
  if (!packet || !response) return;
  const issuance = authorityIssuance || response.issuance || null;
  const localPolicy = localPolicyCeiling(packet.tool_policy);
  const issued = normalizeRemoteIssuedPolicy(issuance, {
    expectedRole: packet.recipient || packet.job_type,
  });
  const localHandoffEnabled = packet?.agent_coordination?.agent_handoff_v1 === true;
  const handoffEnabled = issued.valid
    && localHandoffEnabled
    && issued.coordination?.agentHandoffV1 === true;
  const compactHandoffEnabled = handoffEnabled
    && issued.coordination?.agentHandoffCompactV1 === true;
  const compactHandoffV2Enabled = compactHandoffEnabled
    && issued.coordination?.agentHandoffCompactV2 === true;
  const compactHandoffV3Enabled = compactHandoffV2Enabled
    && issued.coordination?.agentHandoffCompactV3 === true;
  const localSubAgentEnabled = packet?.agent_coordination?.sub_agent_v1 === true;
  const subAgentEnabled = issued.valid
    && handoffEnabled
    && localSubAgentEnabled
    && issued.coordination?.subAgentV1 === true;
  const subAgentNextInputEnabled = subAgentEnabled
    && issued.coordination?.subAgentNextInputV1 === true;
  const localDispatchAgentEnabled = packet?.agent_coordination?.dispatch_agent_v1 === true;
  const dispatchAgentEnabled = issued.valid
    && localDispatchAgentEnabled
    && issued.coordination?.dispatchAgentV1 === true;
  const localWebResearchHandoffEnabled = packet?.agent_coordination?.web_research_handoff_v1 === true;
  const webResearchHandoffEnabled = issued.valid
    && localWebResearchHandoffEnabled
    && issued.coordination?.webResearchHandoffV1 === true;
  const localFinalReviewEnabled = packet?.agent_coordination?.final_review_v1 === true;
  const finalReviewEnabled = issued.valid
    && handoffEnabled
    && localFinalReviewEnabled
    && issued.coordination?.finalReviewV1 === true;
  const effectiveToolSurface = issued.toolSurface.filter(
    (name) => (name !== "tools.agent_handoff" || handoffEnabled)
      && (name !== "tools.sub_agent" || subAgentEnabled)
      && (name !== "tools.dispatch_agent" || dispatchAgentEnabled)
      && (name !== "tools.web_research_handoff" || webResearchHandoffEnabled)
      && (name !== "tools.final_review" || finalReviewEnabled),
  );
  const projectedIssuance = {
    ...(issuance && typeof issuance === "object" ? issuance : {}),
    source: issued.valid ? "posse-remote" : "invalid",
    role: issued.role,
    provider: issued.provider,
    tool_policy: { ...issued.toolPolicy },
    tool_surface: effectiveToolSurface.slice(),
    web_access: { ...issued.webAccess },
    project_db_capability: issued.projectDbCapability,
    atlas: {
      ...(issuance?.atlas && typeof issuance.atlas === "object" ? issuance.atlas : {}),
      available: issued.toolAllowlist.atlas.length > 0,
      agent_surface: issued.toolAllowlist.atlas.map((name) => `atlas.${name}`),
      internal_surface: [],
    },
    coordination: {
      agent_handoff_v1: handoffEnabled,
      agent_handoff_compact_v1: compactHandoffEnabled,
      agent_handoff_compact_v2: compactHandoffV2Enabled,
      agent_handoff_compact_v3: compactHandoffV3Enabled,
      sub_agent_v1: subAgentEnabled,
      sub_agent_next_input_v1: subAgentNextInputEnabled,
      dispatch_agent_v1: dispatchAgentEnabled,
      research_investigation_v1: packet?.agent_coordination?.research_investigation_v1 === true && issued.coordination?.researchInvestigationV1 === true,
      web_research_handoff_v1: webResearchHandoffEnabled,
      final_review_v1: finalReviewEnabled,
      status: "experimental",
    },
  };
  packet.remote_issuance = deriveRemoteToolSurfaceNarrowing(
    authorityIssuance,
    projectedIssuance,
    { expectedRole: packet.recipient || packet.job_type },
  ) || projectedIssuance;
  packet.remote_tool_surface = effectiveToolSurface.slice();
  packet.agent_coordination = {
    ...(packet.agent_coordination || {}),
    agent_handoff_v1: handoffEnabled,
    agent_handoff_compact_v1: compactHandoffEnabled,
    agent_handoff_compact_v2: compactHandoffV2Enabled,
    agent_handoff_compact_v3: compactHandoffV3Enabled,
    sub_agent_v1: subAgentEnabled,
    sub_agent_next_input_v1: subAgentNextInputEnabled,
    dispatch_agent_v1: dispatchAgentEnabled,
    web_research_handoff_v1: webResearchHandoffEnabled,
    final_review_v1: finalReviewEnabled,
    remote_acknowledged: issued.coordination?.agentHandoffV1 === true,
    compact_remote_acknowledged: issued.coordination?.agentHandoffCompactV1 === true,
    compact_v2_remote_acknowledged: issued.coordination?.agentHandoffCompactV2 === true,
    compact_v3_remote_acknowledged: issued.coordination?.agentHandoffCompactV3 === true,
    sub_agent_remote_acknowledged: issued.coordination?.subAgentV1 === true,
    sub_agent_next_input_remote_acknowledged: issued.coordination?.subAgentNextInputV1 === true,
    dispatch_agent_remote_acknowledged: issued.coordination?.dispatchAgentV1 === true,
    web_research_handoff_remote_acknowledged: issued.coordination?.webResearchHandoffV1 === true,
    final_review_remote_acknowledged: issued.coordination?.finalReviewV1 === true,
  };
  const policy = issued.toolPolicy;
  packet.tool_policy = {
    allow_read: clampPolicyGrant(policy.allow_read, localPolicy, "allow_read"),
    allow_write: clampPolicyGrant(policy.allow_write, localPolicy, "allow_write"),
    allow_shell: clampPolicyGrant(policy.allow_shell, localPolicy, "allow_shell"),
    allow_tests: clampPolicyGrant(policy.allow_tests, localPolicy, "allow_tests"),
  };
  if (issued.valid) {
    packet.budgets = {
      ...(packet.budgets || {}),
      fallback_reads_remaining: resolveFallbackReadBudget(
        policy.fallback_reads,
        packet.budgets?.fallback_reads_remaining,
        packet.budgets?.fallback_reads_source || null,
      ),
    };
  }
  if (packet.atlas) {
    packet.atlas.remoteAgentSurface = issued.toolAllowlist.atlas.map((name) => `atlas.${name}`);
    packet.atlas.remotePrefetchSurface = Array.isArray(issuance?.atlas?.prefetch_surface)
      ? issuance.atlas.prefetch_surface.filter((entry) => !issued.toolSurface.includes(entry)).slice()
      : [];
    packet.atlas.remoteInternalSurface = [];
  }
}

function normalizePromptVersion(value) {
  const text = String(value || "").trim();
  return text || null;
}

function promptVersionSkewMetadata(bundlePromptVersion, compilePromptVersion) {
  if (!bundlePromptVersion || !compilePromptVersion || bundlePromptVersion === compilePromptVersion) return null;
  return {
    bundle_prompt_version: bundlePromptVersion,
    compile_prompt_version: compilePromptVersion,
  };
}

function localPolicyCeiling(policy) {
  if (!policy || typeof policy !== "object") return null;
  return policy;
}

function shouldRenderAssessorReadOnlyShell(packet, localPolicy) {
  return String(packet?.recipient || packet?.job_type || "").toLowerCase() === "assessor"
    && localPolicy?.allow_shell === true
    && localPolicy?.allow_write === false;
}

function renderLocalPolicyOverlay(packet, { localPolicy = null } = {}) {
  const policy = localPolicy || packet?.tool_policy;
  const role = String(packet?.recipient || packet?.job_type || "").trim().toLowerCase();
  const sections = [];
  if (shouldRenderAssessorReadOnlyShell(packet, policy)) {
    sections.push([
      "LOCAL EXECUTION POLICY NOTE:",
      "- The issued read-only shell is allowed for inspection and verification commands only.",
      "- Use the issued scoped-check tool for lint/typecheck, including PHP syntax checks; do not run php -l or php --syntax-check through the shell.",
      "- Assessors have no write permission. The shell must not modify files.",
    ].join("\n"));
  }
  // research_budget_visibility=always: the researcher learns its retrieval
  // budget before its first call instead of six calls from the end. Research
  // children carry their own budget line in the prompt their parent builds.
  if (["researcher", "research"].includes(role) && resolveResearchBudgetVisibility() === "always") {
    sections.push(buildResearchWorkBudgetUpfrontText({ limit: resolveResearchSynthesisMaxPhysicalCalls() }));
  }
  if (policy?.allow_tests === false && ["dev", "assessor"].includes(role)) {
    sections.push([
      "LOCAL TEST EXECUTION POLICY:",
      "- Test execution is not issued for this attempt. Do not invoke a test command, test runner, scoped-check tool, or shell-based test route.",
      "- Do not spend turns requesting test permission or retrying an unavailable test route.",
      role === "dev"
        ? "- Complete finished product work as COMPLETE and use verification_unavailable to report the exact unrun check; unavailable tests alone must not degrade the result to PARTIAL or BLOCKED."
        : "- Assess the available code and deterministic evidence. Missing test authority alone is not a defect. Optional checks do not block otherwise proven work; explicitly required verification with no authorized route is blocked testing. Report the exact check and missing capability through the issued review schema, without a code-fix request or retry.",
    ].join("\n"));
  }
  return sections.join("\n\n");
}

function clampPolicyGrant(remoteGrant, localPolicy, key) {
  if (!remoteGrant) return false;
  if (!localPolicy || localPolicy[key] == null) return true;
  return !!localPolicy[key];
}

let defaultComposer = null;

export function getDefaultRemoteComposer() {
  if (!defaultComposer) defaultComposer = new RemoteComposer();
  return defaultComposer;
}

export function resetDefaultRemoteComposerForTest() {
  defaultComposer = null;
}
