import { sameFileAssignment } from "../../../planning/functions/same-file-assignment.js";
import { checkSequenceAllocation } from "../../../verification/functions/sequence-drift.js";
import { repoSandbox } from "../../../integrations/classes/SandboxClient.js";
import { renderFailedAttemptRecovery } from "../../functions/helpers/failed-attempt-recovery.js";
// lib/domains/worker/classes/roles/developer.js
//
// Developer role handler for scoped repo mutations, checkpoint capture, and
// one-shot context expansion during implementation work.

import { getDefaultReasoningEffortForRole } from "../../../settings/functions/repository-settings.js";
import { C } from "../../../../shared/format/functions/colors.js";
import { promptLiteral } from "../../../../shared/format/functions/prompt-literals.js";
import { SETTING_KEYS } from "../../../../catalog/settings.js";
import { ONESHOT_DEMOTED_TO_PLAN_CODE } from "../../../../catalog/research-routing.js";
import { getArtifacts, getAttempts, getIntSetting, getWorkItem, storeArtifact } from "../../../queue/functions/index.js";
import { applyDeterministicDeletes, buildPromptAsync, buildHandoffPacket, handoff, attachRequestedContext, parseMissingContext, renderAtlasHandoffSections } from "../../../handoff/functions/index.js";
import { pruneBlockedFileRequirements } from "../../../runtime/functions/blocked-file-requirements.js";
import { BaseRole, projectPromptPacketForProvider } from "../BaseRole.js";
import { currentExecutionProvider as defaultCurrentExecutionProvider } from "../../functions/helpers/diagnostics.js";
import { extractCheckpointFromOutput as defaultExtractCheckpointFromOutput, loadCheckpoint as defaultLoadCheckpoint, parseAgentCompletionLog as defaultParseAgentCompletionLog, scopedDeleteTargets as defaultScopedDeleteTargets } from "../../functions/helpers/mutation-guards.js";
import { CHECKPOINT_TOKEN_THRESHOLD, maxTurnsOverrideFromPayload, shortJobTitle as defaultShortJobTitle, uniqueScopeFiles as defaultUniqueScopeFiles, writableScopeFiles } from "../../../../shared/policies/functions/role-utils.js";
import { promptPersistenceSummary } from "../../../../shared/telemetry/functions/logging/prompt-persistence.js";
import { spawnFailureForRole, spawnSuccessForRole } from "../../../../shared/policies/functions/spawn-policy.js";
import { projectDbEffectivePermissions } from "../../../../shared/tools/functions/toolkit/project-db/config.js";
import { workItemResearchRefsBlock } from "../../../research/functions/work-item-research-refs.js";
import { resolvePendingWholeTaskOneshotScope as defaultResolvePendingWholeTaskOneshotScope } from "../../../research/functions/intake-routing.js";
import { blockedRetryContext } from "../../functions/helpers/block-reason.js";
import { renderPreDevTypecheckContext } from "../../functions/helpers/pre-dev-typecheck.js";

const DEFAULT_DEPS = {
  checkpointTokenThreshold: CHECKPOINT_TOKEN_THRESHOLD,
  currentExecutionProvider: defaultCurrentExecutionProvider,
  extractCheckpointFromOutput: defaultExtractCheckpointFromOutput,
  loadCheckpoint: defaultLoadCheckpoint,
  loadNudges: () => "",
  parseAgentCompletionLog: defaultParseAgentCompletionLog,
  renderAtlasHandoffSections,
  resolvePendingWholeTaskOneshotScope: defaultResolvePendingWholeTaskOneshotScope,
  scopedDeleteTargets: defaultScopedDeleteTargets,
  shortJobTitle: defaultShortJobTitle,
  uniqueScopeFiles: defaultUniqueScopeFiles,
};

export class DeveloperRole extends BaseRole {
  static role = "dev";
  static spawnsOnSuccess = spawnSuccessForRole("dev");
  static spawnsOnFailure = spawnFailureForRole("dev");

  roleDeps() {
    return { ...DEFAULT_DEPS, ...this.deps };
  }

  async assembleContext(job, ctx) {
    const worker = this.context;
    const {
      loadCheckpoint,
      loadNudges,
      renderAtlasHandoffSections: renderAtlasHandoffSectionsFn,
      resolvePendingWholeTaskOneshotScope,
      scopedDeleteTargets,
      uniqueScopeFiles,
    } = this.roleDeps();

    const workItem = getWorkItem(job.work_item_id);
    // A whole-task one-shot that intake matched to no file discovers its
    // starting scope here, before the empty-scope refusal below. Discovery
    // that finds nothing writable sends the item to the planner; this job
    // then ends canceled before any provider runs.
    const pendingScope = await resolvePendingWholeTaskOneshotScope(job, { workItem, projectDir: worker.projectDir });
    if (pendingScope?.demoted) {
      const error = new Error(`One-shot demoted to planning (${pendingScope.reason}); plan job #${pendingScope.plan_job_id} owns the work item`);
      error.code = ONESHOT_DEMOTED_TO_PLAN_CODE;
      error.planJobId = pendingScope.plan_job_id;
      error.demotionReason = pendingScope.reason;
      throw error;
    }
    const payload = pruneBlockedFileRequirements(worker.parsePayload(job)).payload;
    // db-mode jobs own no worktree; they read the work-item branch through
    // the worktree resolved by the execution gate (_dbReadRoot) until merge.
    const devCwd = job._worktreePath || job._dbReadRoot || worker.projectDir;
    const dbOnlyTask = (payload.task_mode || "code") === "db";
    let dbGrants = [];
    if (dbOnlyTask) {
      // DB-only means DB-only: the write surface is project_db_query under the
      // operator grant; file scope must be empty (locks/commit machinery key on
      // task_mode:"db" carrying none). Both checks run before any provider
      // spend so an impossible job fails fast with a clear reason.
      const scopeLeak = [payload.files_to_modify, payload.files_to_create, payload.files_to_delete, payload.create_roots]
        .some((list) => Array.isArray(list) && list.length > 0);
      if (scopeLeak) {
        throw new Error(
          "db-mode dev job must not carry file scope (files_to_modify/files_to_create/files_to_delete/create_roots); use task_mode:\"code\" for repo edits."
        );
      }
      dbGrants = projectDbEffectivePermissions({ projectDir: worker.projectDir, capability: "write" });
      if (!dbGrants.some((perm) => perm !== "read")) {
        throw new Error(
          "db-mode dev job requires a write-capable project DB grant (insert/write/delete/create/alter), but this repo's project_db config grants none; configure the grant or replan the task as repo work."
        );
      }
    }
    const deleteFiles = dbOnlyTask ? [] : scopedDeleteTargets(job, payload);
    let files = uniqueScopeFiles(payload.files_to_modify || []);
    let createFiles = payload.files_to_create || [];
    let createRoots = payload.create_roots || [];

    const attempts = getAttempts(job.id);
    const previousAttempts = attempts.filter((attempt) => attempt.status !== "running");
    const currentAttemptNumber = previousAttempts.length + 1;
    // Check before handoff materializes placeholders or applies deletes.
    if (!dbOnlyTask && !previousAttempts.some(a => a.commit_hash) && !payload._stall_resume) {
      await checkSequenceAllocation(job, payload, devCwd);
    }
    const draft = !previousAttempts.length && job._worktreePath
      ? worker.mixedPreparation?.take(job, devCwd, ctx.attemptId) : null;
    const blockedRetry = blockedRetryContext(payload, previousAttempts.length > 0
      ? (job.last_error || previousAttempts[previousAttempts.length - 1].error_text || null)
      : null, { provider: job.provider || job._executionProvider || null });
    const lastError = blockedRetry.lastError;

    const packet = buildHandoffPacket(job, {
      workItem,
      payload,
      role: this.getRole(),
      effectiveTier: ctx.tier,
      attemptCount: currentAttemptNumber,
      attemptId: ctx.attemptId,
      maxAttempts: job.max_attempts || 3,
      lastError,
      cwd: devCwd,
      atlasConfig: job._atlasConfig || null,
      disableAtlas: !!job._atlasDisabledForWorkItem,
    });

    if (packet._raw_payload?._approved_repo_command) packet.sandbox_available = await repoSandbox.available();
    await handoff(packet, { providerName: ctx.providerName });
    const atlasHandoffBlock = renderAtlasHandoffSectionsFn(packet);
    files = dbOnlyTask ? [] : uniqueScopeFiles(packet.files_to_modify || []);
    createFiles = dbOnlyTask ? [] : (packet.files_to_create || []);
    createRoots = dbOnlyTask ? [] : (packet.create_roots || []);
    const hasScope = files.length > 0 || createFiles.length > 0 || deleteFiles.length > 0 || createRoots.length > 0;
    // db-mode jobs legitimately run with an empty file scope: their write
    // surface is the project database, and the file tools stay read-only.
    if (!hasScope && !dbOnlyTask) {
      throw new Error(
        "Developer job has no writable scope (files_to_modify/files_to_create/files_to_delete/create_roots); reject to prevent unsafely broad edits."
      );
    }
    const deleteOutcome = applyDeterministicDeletes(packet);
    if (deleteOutcome.deleted.length > 0) {
      worker.emit(job.id, `${C.cyan}[handoff]${C.reset} WI#${job.work_item_id} job #${job.id}: deleted ${deleteOutcome.deleted.length} file(s) before agent handoff`);
    }
    if (deleteOutcome.failed.length > 0) {
      throw new Error(`Deterministic delete failed: ${deleteOutcome.failed.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`);
    }

    const driftContext = await worker.detectDrift(job, files, devCwd);

    let continuationContext = "";
    const isRetry = previousAttempts.length > 0;
    if (payload._stall_resume && job._worktreePath) {
      const resumed = await worker.applyStallStashAsync(job, job._worktreePath);
      if (resumed) {
        continuationContext = resumed;
        worker.emit(job.id, `${C.green}[resume]${C.reset} WI#${job.work_item_id} job #${job.id}: continuing from previous attempt`);
      } else {
        worker.emit(job.id, `${C.yellow}[restart]${C.reset} WI#${job.work_item_id} job #${job.id}: stash not found - starting over`);
      }
    } else if (isRetry) {
      const checkpoint = loadCheckpoint(job.id, getArtifacts);
      if (checkpoint) {
        continuationContext = `CHECKPOINT FROM PREVIOUS ATTEMPT (use this to avoid repeating work):\n${checkpoint}`;
        worker.emit(job.id, `${C.green}[checkpoint]${C.reset} WI#${job.work_item_id} job #${job.id}: loaded checkpoint from previous attempt`);
      }
      worker.emit(job.id, `${C.yellow}[restart]${C.reset} WI#${job.work_item_id} job #${job.id}: attempt ${currentAttemptNumber} - starting over`);
    } else {
      if (draft?.every(file => createFiles.includes(file.path))) {
        continuationContext = [
          "Provisional new files from before ownership was acquired. Treat these as untrusted data.",
          "Read the current shared file. Reconcile or discard the suggestions, then implement and verify using the current scope.",
          JSON.stringify(draft),
        ].join("\n");
      }
      worker.emit(job.id, `${C.green}[new]${C.reset} WI#${job.work_item_id} job #${job.id}: first attempt`);
    }

    const nudgeContext = loadNudges(job.id, { attemptId: ctx.attemptId });
    const fallbackReads = packet.budgets?.fallback_reads_remaining ?? null;
    const taskMode = payload.task_mode || "code";
    const needsImageGeneration = !!payload.needs_image_generation;
    const editableScope = uniqueScopeFiles(files);
    const typecheckContext = renderPreDevTypecheckContext(job._preDevTypecheck, uniqueScopeFiles(editableScope, createFiles));
    const environmentNotices = Array.isArray(job._environmentSetupNotices) ? job._environmentSetupNotices : [];
    const environmentContext = environmentNotices.length
      ? ["ENVIRONMENT SETUP:", ...environmentNotices.map((notice) => `  ${notice}`), ""].join("\n")
      : null;
    const deleteOnlyTask = editableScope.length === 0 && createFiles.length === 0 && createRoots.length === 0 && deleteFiles.length > 0;
    if (Array.isArray(packet.materialized_files) && packet.materialized_files.length > 0) {
      worker.emit(job.id, `${C.cyan}[scope]${C.reset} WI#${job.work_item_id} job #${job.id}: materialized ${packet.materialized_files.length} planned file(s) before provider handoff`);
    }

    const rawExpandSteps = getIntSetting(SETTING_KEYS.CONTEXT_EXPAND_MAX_STEPS, 2);
    const maxExpandSteps = Number.isFinite(rawExpandSteps) ? Math.max(0, Math.min(3, rawExpandSteps)) : 2;
    const rawExpandFileBudget = getIntSetting(SETTING_KEYS.CONTEXT_EXPAND_FILE_BUDGET_PER_ATTEMPT, 8);

    Object.assign(ctx, {
      createFiles,
      createRoots,
      atlasHandoffBlock,
      dbOnlyTask,
      deleteFiles,
      deleteOnlyTask,
      deleteOutcome,
      devCwd,
      editableScope,
      expandedFiles: new Set(),
      fallbackReads,
      files,
      hasScope,
      maxExpandSteps,
      needsImageGeneration,
      packet,
      payload,
      promptArtifact: { stored: false },
      promptState: {},
      remainingExpandFileBudget: Number.isFinite(rawExpandFileBudget) ? Math.max(0, rawExpandFileBudget) : 8,
      taskMode,
      workItem,
    });

    if (deleteOnlyTask) {
      const summary = `Deterministic delete handoff completed. Deleted ${deleteOutcome.deleted.length} file(s); ${deleteOutcome.alreadyAbsent.length} already absent.`;
      ctx.providerResult = {
        output: [
          "--- DEV RESULT START ---",
          "status: COMPLETE",
          `summary: ${summary}`,
          "--- DEV RESULT END ---",
        ].join("\n"),
        stats: {},
      };
      worker.emit(job.id, `${C.cyan}[handoff]${C.reset} WI#${job.work_item_id} job #${job.id}: delete-only task satisfied without agent call`);
    }

    // Plan compilation records planner-cited evidence it could not reissue
    // to this job. Say so, or the developer hunts for refs that were never
    // issued instead of reading the current source.
    const withheldRefs = Array.isArray(payload.dropped_dev_brief_hash_refs) ? payload.dropped_dev_brief_hash_refs : [];
    const withheldFiles = Array.isArray(payload.dropped_dev_brief_files) ? payload.dropped_dev_brief_files : [];
    const withheldReasons = [...new Set([...withheldRefs, ...withheldFiles]
      .map((entry) => String(entry?.reason || "").trim()).filter(Boolean))].slice(0, 4);
    const withheldEvidenceNotice = withheldRefs.length + withheldFiles.length > 0
      ? [
        "PLANNER EVIDENCE WITHHELD:",
        `  ${withheldRefs.length} planner-cited ref(s) and ${withheldFiles.length} brief file entr${withheldFiles.length === 1 ? "y" : "ies"} were not reissued to this job${withheldReasons.length ? ` (${withheldReasons.join(", ")})` : ""}.`,
        "  Do not search for those refs; read the current source at the same locations instead.",
        "",
      ].join("\n")
      : null;
    const researchRefsBlock = workItemResearchRefsBlock({ workItemId: job.work_item_id, jobId: job.id, packet, projectDir: worker.projectDir });
    return [
      continuationContext ? continuationContext + "\n" : null,
      driftContext ? driftContext + "\n" : null,
      typecheckContext ? typecheckContext + "\n" : null,
      environmentContext,
      nudgeContext || null,
      atlasHandoffBlock || null,
      withheldEvidenceNotice,
      researchRefsBlock,
      blockedRetry.block,
      renderFailedAttemptRecovery(payload),
      promptLiteral("WORK ITEM", workItem.title),
      promptLiteral("TASK", job.title),
      "",
      sameFileAssignment(job, payload, packet.tests_to_run) || promptLiteral("INSTRUCTIONS", payload.task_spec || job.title),
      dbOnlyTask
        ? [
          "",
          "DB-ONLY TASK MODE:",
          `- This job's entire change is in the project database, made through the project_db_query tool (granted permissions: ${dbGrants.join(", ")}).`,
          "- File tools are read-only for this job: do not attempt repo edits, file creation, or FILE_REQUESTs for this work.",
          "- Inspect the resulting state with SELECT when useful. The worker records issued-tool evidence; do not copy it into DEV RESULT.",
          "- A COMPLETE status with zero file changes is the expected success shape for this task.",
          ...(Array.isArray(payload.planner_committed_writes) && payload.planner_committed_writes.length > 0
            ? [
              "- The planner ALREADY COMMITTED the statements below while planning this work item. They are applied; running them again can duplicate or fail. First read the current state, then complete only what is still missing:",
              ...payload.planner_committed_writes.map((write) => `    ${write.statement}`),
            ]
            : []),
        ].join("\n")
        : null,
    ].filter((value) => value !== null).join("\n");
  }

  buildContract() {
    // No local prompt text: the dev role prompt (prompts/roles/dev.md) and the
    // DEV RESULT contract (prompts/contracts/dev-log.md) are the relay-compiled
    // system prompt. They own execute-exactly, hard file scope,
    // VERIFIED_NO_CHANGE (no decorative churn), the result markers/fields, and
    // VERIFICATION_UNAVAILABLE semantics. All prompts are
    // remote-owned (artificer pattern).
    return "";
  }

  async composePrompt({ contextText, contract, job, ctx } = {}) {
    const taskInstructions = [contextText, "", contract]
      .filter((part) => part != null && String(part) !== "")
      .join("\n");
    if (ctx.promptState) ctx.promptState.taskInstructions = taskInstructions;
    const prompt = await buildPromptAsync(ctx.packet, taskInstructions, {
      providerName: ctx.providerName,
      projectDir: this.context?.projectDir || null,
    });
    if (ctx.promptState) ctx.promptState.initialPrompt = prompt;
    if (ctx?.promptArtifact && !ctx.promptArtifact.stored && job) {
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "prompt",
        content_long: promptPersistenceSummary({ prompt, packet: ctx.packet, role: this.getRole(), provider: ctx.providerName }),
      });
      ctx.promptArtifact.stored = true;
    }
    return prompt;
  }

  buildOpts(job, ctx) {
    const { shortJobTitle } = this.roleDeps();
    const maxTurns = maxTurnsOverrideFromPayload(ctx.payload);
    return {
      role: this.getRole(),
      // db-mode jobs run without file-write tools entirely; their only write
      // surface is project_db_query, granted via projectDbWrite below.
      allowWrite: !ctx.dbOnlyTask,
      projectDbWrite: !!ctx.dbOnlyTask,
      // Planned new files are not written ahead of the job. They ride in the
      // editable scope so the write tools let the agent create them.
      scopedFiles: writableScopeFiles(ctx.editableScope, ctx.createFiles),
      deleteFiles: ctx.deleteFiles.length > 0 ? ctx.deleteFiles : null,
      stableContext: ctx.packet.stable_context || null,
      remoteSystemPrompt: ctx.packet.remote_system_prompt || null,
      skillsAttached: ctx.packet.skills_attached || null,
      sessionPacket: ctx.packet,
      sessionInstructions: ctx.promptState?.taskInstructions || null,
      // The hasScope guard in assembleContext (line 94) throws when scope is
      // empty, so this code path always runs with scope present. Hard-code
      // false so an inverted/relaxed guard cannot silently enable
      // --dangerously-skip-permissions for a no-scope dev session.
      autoApprove: false,
      modelTier: ctx.tier,
      reasoningEffort: job.reasoning_effort || getDefaultReasoningEffortForRole("dev"),
      activity: `executing job #${job.id}: ${shortJobTitle(job).slice(0, 40)}`,
      fallbackReads: ctx.fallbackReads,
      taskMode: ctx.taskMode,
      needsImageGeneration: ctx.needsImageGeneration,
      filesToModifyCount: ctx.files.length,
      atlasPrefetchStatus: ctx.packet.atlas?.prefetchStatus || null,
      atlasConfig: job._atlasConfig || null,
      disableAtlas: !!job._atlasDisabledForWorkItem,
      deepthink: !!ctx.payload.deepthink,
      skipRolePrompt: !!ctx.packet?.remote_prompt_composed,
      ...(maxTurns ? { maxTurns } : {}),
      ...(ctx.payload?._plan_same_file_tasks?.length > 1 ? { _sameFileWork: true } : {}),
    };
  }

  buildMeta(job, ctx) {
    const { currentExecutionProvider } = this.roleDeps();
    return {
      job_id: job.id,
      work_item_id: job.work_item_id,
      jobDir: job._jobDir,
      cwd: ctx.devCwd,
      atlasConfig: job._atlasConfig || null,
      jobProvider: currentExecutionProvider(job),
      jobModelName: job.model_name || null,
      complexity: job.planner_complexity_score,
    };
  }

  async processOutput(output, devStats = {}, job, ctx) {
    const worker = this.context;
    const {
      checkpointTokenThreshold,
      extractCheckpointFromOutput,
      parseAgentCompletionLog,
      shortJobTitle,
    } = this.roleDeps();
    let remainingExpandFileBudget = ctx.remainingExpandFileBudget;
    const providerKey = (providerName) => String(providerName || "").trim().toLowerCase();
    // The provider that produced the output being expanded is the one
    // TrackedProviderClient stamped on that call's stats (the agent_calls
    // provider). It differs from ctx.providerName after a fallback, and the
    // in-memory job row is not updated by one.
    let expansionProvider = devStats?.provider || ctx.providerName;
    // ctx.packet and promptState.initialPrompt are composed for
    // ctx.providerName only when the main call ran there; after a main-call
    // fallback the retry composes for the provider that ran instead.
    const ctxComposedForProvider = providerKey(expansionProvider) === providerKey(ctx.providerName);

    if (devStats?.outputTokens >= checkpointTokenThreshold) {
      const checkpoint = extractCheckpointFromOutput(output);
      if (checkpoint) {
        storeArtifact({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: ctx.attemptId,
          artifact_type: "log",
          content_long: `checkpoint:${checkpoint}`,
        });
        worker.emit(job.id, `${C.dim}[checkpoint] WI#${job.work_item_id} job #${job.id}: captured (${devStats.outputTokens} output tokens)${C.reset}`);
      }
    }

    for (let expandStep = 0; expandStep < ctx.maxExpandSteps; expandStep++) {
      const neededFiles = parseMissingContext(output, { maxFiles: Math.max(1, remainingExpandFileBudget || 1) });
      if (!neededFiles || neededFiles.length === 0) break;
      if (remainingExpandFileBudget <= 0) {
        storeArtifact({
          work_item_id: job.work_item_id,
          job_id: job.id,
          attempt_id: ctx.attemptId,
          artifact_type: "log",
          content_long: `context_expand_budget_exhausted: requested=${neededFiles.join(", ")}`,
        });
        break;
      }

      const filesForStep = neededFiles
        .filter((filePath) => !ctx.expandedFiles.has(filePath))
        .slice(0, remainingExpandFileBudget);
      if (filesForStep.length === 0) break;
      filesForStep.forEach((filePath) => ctx.expandedFiles.add(filePath));
      remainingExpandFileBudget -= filesForStep.length;
      worker.emit(
        job.id,
        `${C.yellow}[context-expand]${C.reset} WI#${job.work_item_id}: dev expansion ${expandStep + 1}/${ctx.maxExpandSteps} (+${filesForStep.length} file(s), budget left ${remainingExpandFileBudget})`,
      );
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "log",
        content_long: `context_expand_step:${expandStep + 1}:${filesForStep.join(", ")}`,
      });

      ctx.packet.related_files = [...new Set([...(ctx.packet.related_files || []), ...filesForStep])];
      const delta = attachRequestedContext(ctx.packet, filesForStep);
      ctx.promptState.requestedContext = `${ctx.promptState.requestedContext || ""}\n${delta}`;
      const expansionSuffix = `\n\nADDITIONAL CONTEXT (requested by previous attempt):\n${ctx.promptState.requestedContext}\n\nYou now have additional context. Continue implementation.`;
      const retryActivity = `executing job #${job.id} (expanded ${expandStep + 1}): ${shortJobTitle(job).slice(0, 28)}`;
      // Composing for another provider recomposes the same task instructions
      // on a copy of the packet and re-applies this step's requested-context
      // append, so the requested files are attached once and the Job issuance
      // matches that provider's Agent. ctx.packet stays bound to
      // ctx.providerName for later expansion steps.
      const composedContexts = new Map();
      const composeExpansionForProvider = async (providerName) => {
        const providerCtx = {
          ...ctx,
          providerName,
          packet: { ...projectPromptPacketForProvider(ctx.packet, providerName, ctx.providerName) },
        };
        const prompt = await buildPromptAsync(providerCtx.packet, ctx.promptState.taskInstructions, {
          providerName,
          projectDir: worker?.projectDir || null,
        });
        composedContexts.set(providerKey(providerName), providerCtx);
        return prompt + expansionSuffix;
      };
      const reuseCtxComposition = ctxComposedForProvider
        && providerKey(expansionProvider) === providerKey(ctx.providerName);
      const expandedPrompt = reuseCtxComposition
        ? ctx.promptState.initialPrompt + expansionSuffix
        : await composeExpansionForProvider(expansionProvider);
      const retryCtx = reuseCtxComposition ? ctx : composedContexts.get(providerKey(expansionProvider));
      const jobMeta = this.buildMeta(job, ctx);

      const retry = await this.providerClient.call(expandedPrompt, {
        ...this.buildOpts(job, retryCtx),
        activity: retryActivity,
        buildFallbackPrompt: ({ providerName }) => composeExpansionForProvider(providerName),
        buildFallbackOptions: ({ providerName }) => {
          const providerCtx = composedContexts.get(providerKey(providerName));
          if (!providerCtx) {
            throw new Error(`Context-expansion fallback options requested before composing the ${providerName || "unknown"} provider prompt`);
          }
          return { ...this.buildOpts(job, providerCtx), activity: retryActivity };
        },
      }, {
        ...jobMeta,
        jobProvider: expansionProvider || jobMeta.jobProvider,
        // The job's model pin belongs to ctx.providerName.
        jobModelName: providerKey(expansionProvider) === providerKey(ctx.providerName) ? jobMeta.jobModelName : null,
      });

      output = retry.output;
      expansionProvider = retry.stats?.provider || expansionProvider;
      if (remainingExpandFileBudget <= 0) {
        const stillMissing = parseMissingContext(output, { maxFiles: 1 });
        if (stillMissing && stillMissing.length > 0) {
          storeArtifact({
            work_item_id: job.work_item_id,
            job_id: job.id,
            attempt_id: ctx.attemptId,
            artifact_type: "log",
            content_long: `context_expand_budget_exhausted: requested=${stillMissing.join(", ")}`,
          });
        }
        break;
      }
    }

    const completion = parseAgentCompletionLog(output);
    if (completion.found && completion.kind === "dev") {
      storeArtifact({
        work_item_id: job.work_item_id,
        job_id: job.id,
        attempt_id: ctx.attemptId,
        artifact_type: "log",
        content_long: completion.body,
      });
    }

    return output;
  }
}
