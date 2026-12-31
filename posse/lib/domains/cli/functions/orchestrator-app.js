import { REMOTE_ACCESS_COMMANDS, sessionArgumentsForServe } from "../../../catalog/pairing-command.js";
import { followUpMetadataFromArgs } from "./follow-up-options.js";
import { roleExecutionForBudget } from "../../settings/functions/repository-settings.js";
import { commandInitializesProject, isPosseProjectInitialized, uninitializedProjectMessage } from "./project-init-state.js";
import { sessionJoinRequest } from "../../pairing/functions/join-folder.js";
import { applyPairingGitEnvironment } from "../../pairing/functions/git-environment.js";
import { collectSessionView, formatSessionViewLines } from "../../pairing/functions/session-view.js";
import { installCliWarningFilter } from "./warnings.js";
import { flushCliOutput } from "./local-output.js";
import { GIT_MUTATE_ROUTE, GIT_READ_ROUTE } from "../../../catalog/binary.js";
import { INTAKE_RESPONSE_SHAPE_CHOICES } from "../../../catalog/intake.js";

installCliWarningFilter();

// orchestrator.js v4 — SQLite-backed job queue orchestrator
//
// Commands:
//   add <description>   Add a work item
//   queue               Show work items
//   plan                Research + plan queued items into jobs
//   run                 Execute pending jobs
//   go                  plan + run in one shot
//   status              Show job status
//   serve               Pair phone/web clients to this clone's control bridge
//   pair                Collaborate across clones through a shared Git side trunk
//   health              Show failure/stuck-job health signals
//   dashboard           Visual job board
//   review              Final report + approve/reject
//   gate answer ...     Resolve a parked human gate by job ID
//   update              Pull latest Posse client + refresh dependencies
//   inject <desc>       Quick-add a work item (also works mid-run)
//   image <prompt>      Generate an image directly (skips research/plan)
//   admin               Stats, session history, and settings management
//     admin worktrees   List recovered dirty-worktree snapshots with age
//     admin provider-pause [list|clear <provider|all>]  View/clear persisted provider pauses
//   purge               Delete all posse/* branches + worktrees (asks first)
//   clear               Reset everything
//   events [jobId]      Show event log
//   timeline <wiId>     Full execution chain for a work item (jobs, attempts, verdicts)
//   sessions [wiId]     Show session-recycling lanes and savings
//   cost [wiId]         Per-WI cost attribution; manage pricing overrides
//   replay <callId>     Build a compressed replay packet for an agent call
//   fanout              Research fanout quality/readiness report
//   plan review/approve/reject <wiId>  Review a plan before execution (with --approve-plan)
//   audit [jobId|wiId]  Show recent handoff/provider audit trail
//   codex-models        Validate/list codex model compatibility
//   local-models        List signed local model bundles
//   windows-events      Probe Windows System/Application crash events into the run dir
//
// Flags:
//   --auto-approve      Dev skips tool permission prompts
//   --auto-merge        Merge completed WI branches at end-of-run
//   --no-auto-merge     Disable auto-merge for this run, even if enabled in settings
//   --approve-plan      After planning, pause for human review before dev/fix run
//   --auto-approve-plan Disable plan-approval gates for this run
//   --deepthink         Raise planner/research turn budget for this work item
//   --deepthink-budget  Set planner/research budget: low, normal, high, xhigh
//   --input-contexts    Comma list of resources/inputs dirs (name, index, or 'all')
//   --files             Optional comma list of hinted files
//   --constraints       Optional comma list of intake constraints
//   --red-team-plan     Run primary planner -> red-team planner -> synthesis planner before writing
//   --iterate-red-team  Persist red-team planning across --iterate follow-up rounds
//   --stall-timeout N   Seconds before killing stalled process (default: 600)
//
// No SDK. No API key. Just `claude` on your PATH.

import fs from "fs";
import os from "os";
import path from "path";
import { getDb, closeDb } from "../../../shared/storage/functions/index.js";
import { flushEventsNow } from "../../queue/functions/events.js";
import { spawnSync } from "child_process";
import { editorCommandLabel, parseEditorCommand, resolveEditorCommand } from "./editor.js";
import { initArtifactRootsAsync, ensureArtifactDirs, wiScopeId, getResolvedImageProtocol, artifactsDir, pruneEmptyArtifactDirsAsync } from "../../artifacts/functions/index.js";
import { createWorkItem, getWorkItem, listWorkItems, updateWorkItemStatus, setMergeState, markWorkItemMergeFailed, holdForCurrentMergeVerificationReview, listJobs, listJobsByWorkItem, getWorkItemJobStats, createJob, getEvents, logEvent, getDependencies, getSetting, setSetting, listSettings, getLiveSchedulerBlockMessage } from "../../queue/functions/index.js";
import { withMergeLock } from "../../queue/functions/locks.js";
import { noteGoWindow, ownerLaunchRevoked } from "../../pairing/functions/session-owner-launch.js";
import { pairingSessionLive, sharedRunEligible, sharedRunTerminalAttached } from "../../pairing/functions/shared-run.js";
import { LOCK_HOLDING_JOB_STATUSES } from "../../queue/functions/common.js";
import { shouldIncludeWorkItemInApprovalQueue } from "../../queue/functions/reviewable.js";
import { jobIsBackgroundAtlasWarm, jobLabel, reviewVisibleJobs } from "../../ui/functions/display/helpers/job-status.js";
import { modelTierColor, statusColor, statusIcon } from "../../ui/functions/display/status-palette.js";
import { computeJobProgressStats } from "../../ui/functions/display/helpers/job-status.js";
import "../../ui/functions/display/helpers/brand.js";
import { readPairingPeerSnapshot } from "../../pairing/functions/work-items.js";
import { C } from "../../../shared/format/functions/colors.js";
import { configureRunTelemetry } from "../../../shared/telemetry/functions/run-telemetry.js";
import { getDefaultTierModel } from "../../providers/functions/model-catalog.js";
import { configureModelCatalogRuntimeWarnings } from "../../providers/functions/model-catalog-validate.js";
import { NO_IMAGE_PROVIDERS_AVAILABLE, resolveImageExecutionProvider } from "../../providers/functions/execution-routing.js";
import { providerRoleForJobType } from "../../providers/functions/roles.js";
import { commandResumesInterruptedPairing, getCommandBootstrapPolicy, isHelpCommand, normalizeCommandName, shouldRefreshContextAfterCommand } from "./command-bootstrap-policy.js";
import { dispatchCommand } from "./dispatch.js";
import { BOOT_GIT_PROBE_TIMEOUT_MS, createGitReadiness } from "./git-readiness.js";
import { printCommandUsage, printCommandHelp, printGlobalHelp } from "./command-help.js";
import { getCommandPositionalArgs, hasArgFlag, hasIntakeHintFlags, parseAutoMerge, parseConcurrency, parseScopeMode, parseFlagValue, parseIntakeHintsFromArgv, parseModeFlagFromArgv, parseResearchBudgetFromArgv, parseSessionRecycleFlagFromArgv, parseStallTimeout, parseTierFlagFromArgv, parseWorkItemIdsFlagFromArgv, rejectUnknownFlags, resolveResearchBudgetForDeepthink } from "./flags.js";
import { defaultOutputModeForMode, normalizeIterativeWorkflowModeChoice } from "../../intake/functions/choices.js";
import { assertInputContextSelection, mergeSuspectedDirsWithInputContexts } from "../../intake/functions/input-contexts.js";
import { inferWiMode, resolveWorkItemMode } from "../../intake/functions/mode-inference.js";
import { researchBudgetMetadata } from "../../research/functions/payload.js";
import { buildRuntimeEnv } from "../../runtime/functions/paths.js";
import { formatClientProvenance, resolveClientProvenance } from "../../runtime/functions/client-provenance.js";
import { clearColdIndex as clearColdIndexImpl } from "./cold-index.js";
import { createReviewSession as createReviewSessionImpl, createRunSessionDeps as createRunSessionDepsImpl } from "./session-factories.js";
import { drainPostMergeAtlasWarmJobs } from "./post-merge-closeout.js";
import { operationalRunJobs } from "./run-session.js";
import { planQueuedWorkItemsUnlessStartupBlocked, selectQueuedWorkItemsToPlan } from "./queued-work-item-planning.js";
import { recordStartupDirtyTreeBlock } from "../../git/functions/startup-dirty-tree-block.js";
import { resolveStartupDirtyTreeBlock } from "./startup-dirty-tree-prompt.js";
import { classifyResearchForRouting as classifyResearchForRoutingImpl, createInitialResearchOrPlanJob as createInitialResearchOrPlanJobImpl } from "../../research/functions/intake-routing.js";
import { applyIterativeWorkflowProfile as applyIterativeWorkflowProfileImpl, shouldUseRedTeamPlanForWorkItem as shouldUseRedTeamPlanForWorkItemImpl, persistIterativeRedTeamPlanIfRequested as persistIterativeRedTeamPlanIfRequestedImpl, processIterativeWrapUp as processIterativeWrapUpImpl } from "../../planning/functions/orchestration.js";
import { ITERATIVE_WORKFLOW_PROFILES, getIterativeWorkflowProfile, parseWorkItemMetadata, isIterativeWorkItemActive, shouldAutoApproveIterativeWorkItem, hasMergedHistory } from "../../planning/functions/state.js";
import { ensurePosseRuntimeIgnoresAsync, stagePosseRuntimeGitignoreForInitialCommit } from "../../runtime/functions/ignore.js";
import "../../git/functions/hooks.js";
import { formatPendingRecoveryStartupNotice, refreshProjectContextAsync } from "../../project/functions/context.js";
import { ensureProjectMapAsync, ensureProjectMapRebuildHookAsync } from "../../project/functions/map.js";
import "../../research/functions/routing.js";
import "../../research/functions/fanout.js";
import { closeLog, log } from "../../../shared/telemetry/functions/logging/logger.js";
import { closeObservationLog } from "../../observability/functions/observations.js";
import { closePromptLog } from "../../../shared/telemetry/functions/logging/prompt-log.js";
import { loadRemotePromptBundle } from "../../remote/functions/prompt-bundle.js";
import "../../git/functions/policy.js";
import { adminDeleteBranchPreservingTip, adminGitExec, adminGitExecAsync, adminPreserveDirtyWorktreeSnapshot, adminWorktreePath, adminWorktreeRoot, findAdminLegacyWorktree } from "../../git/functions/admin-git.js";
import { resolveTargetBranchForAdmin } from "../../git/functions/target-branch.js";
import { mergeFailureDiagnostics } from "../../git/functions/merge-failure-diagnostics.js";
import { hasExplicitOneshotIntent, normalizeIntakeHints, rebaseIntakeHintsForMode } from "../../intake/functions/hints.js";
import "../../planning/functions/suggestions.js";
import { approvePlan, rejectPlan, respawnAfterRejection, findPendingGate, setPlanApprovalOverrideForRun } from "../../planning/functions/plan-approval.js";
import "../../planning/functions/red-team-plan.js";
import { getResearchBudget, isResearchBudgetDeep, maxResearchBudget } from "../../../shared/policies/functions/role-utils.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { ask, askMultiline, askSelectorChoice } from "./input-prompts.js";
import { confirmManualMerge, parseMergeCommandArgs } from "./merge-command.js";
import { nativeBinaries } from "../../../shared/tools/classes/BinaryManager.js";
import { daemonSupervisor } from "../../../shared/tools/classes/daemon/index.js";
import { persistentMcpOwner } from "../../../shared/tools/classes/PersistentMcpOwner.js";

// ─── Config ──────────────────────────────────────────────────────────────────

const NON_INTERACTIVE = process.argv.includes("--non-interactive") ||
  process.argv.includes("--yes") ||
  process.argv.includes("-y");
const AUTO_APPROVE = process.argv.includes("--auto-approve") || NON_INTERACTIVE;
if (process.argv.includes("--approve-plan")) {
  setPlanApprovalOverrideForRun(true);
} else if (process.argv.includes("--auto-approve-plan") || NON_INTERACTIVE) {
  setPlanApprovalOverrideForRun(false);
}
const NO_TUI = process.argv.includes("--no-tui");
const DRY_RUN = process.argv.includes("--dry-run");
const ITERATE_FLAG = process.argv.includes("--iterate");
const RED_TEAM_PLAN = process.argv.includes("--red-team-plan");
const ITERATE_RED_TEAM_PLAN = process.argv.includes("--iterate-red-team") ||
  process.argv.includes("--red-team-iterate") ||
  process.argv.includes("--redteam-iterate");
const PROJECT_DIR = process.cwd();
const COMMAND = process.argv[2] && !String(process.argv[2]).startsWith("--")
  ? process.argv[2].toLowerCase()
  : undefined;
Object.assign(process.env, buildRuntimeEnv(PROJECT_DIR, PROJECT_DIR, process.env));

export function clearColdIndex(projectDir = PROJECT_DIR) {
  return clearColdIndexImpl(projectDir);
}

let _autoMergeConfig = null;
let _autoMergeSettingAnnounced = false;

function getAutoMergeConfig() {
  if (!_autoMergeConfig) _autoMergeConfig = parseAutoMerge();
  return _autoMergeConfig;
}

function maybeAnnounceAutoMergeSetting() {
  const AUTO_MERGE_CONFIG = getAutoMergeConfig();
  if (AUTO_MERGE_CONFIG.source !== "setting" || _autoMergeSettingAnnounced) return;
  _autoMergeSettingAnnounced = true;
  console.log(`\n  ${C.yellow}Auto-merge is enabled by admin setting auto_merge_completed=true.${C.reset}`);
  console.log(`  ${C.dim}Completed WI branches will be merged during wrap-up unless that setting is disabled.${C.reset}\n`);
}

const {
  offerGitHubSetup,
  ensureGitRepositoryInitialized,
  assertGitRepositoryExists,
  ensureGitReady,
  ensureRepoSetupConfirmed,
} = createGitReadiness({
  projectDir: PROJECT_DIR,
  command: COMMAND,
  nonInteractive: NON_INTERACTIVE || process.argv.includes("--json"),
  dryRun: DRY_RUN,
  ask,
});

let _gitWorkflowHelpersPromise = null;
let _adminGitWorkflowHelpersPromise = null;
let _maintenanceCommandsPromise = null;
let _statusCommandsPromise = null;
let _providerModulePromise = null;
let _atlasModulePromise = null;
let _displayModulePromise = null;
let _workerModulePromise = null;
let _schedulerModulePromise = null;
let _runSessionModulePromise = null;
let _reviewSessionModulePromise = null;
let _adminTuiModulePromise = null;
let _adminSettingsModulePromise = null;
let _adminCatalogModulePromise = null;
let _adminContractCommandModulePromise = null;
let _adminProviderPauseModulePromise = null;
let _providerCliInitModulePromise = null;
let _auditCommandModulePromise = null;
let _reportCommandsModulePromise = null;
let _memoryCommandsModulePromise = null;
let _doctorCommandModulePromise = null;
let _updateCommandModulePromise = null;
let _adminWorktreesModulePromise = null;
let _serveCommandModulePromise = null;
let _diagnosticCommandsModulePromise = null;
let _localModelsCommandModulePromise = null;
let _nativeBinariesCommandModulePromise = null;
let _gateCommandModulePromise = null;
let _pairingPreflightCommandModulePromise = null;
let _sharedTrunkCommandModulePromise = null;
let _pairCommandModulePromise = null;
let _concurrency = null;
let _stallTimeout = undefined;

// This synchronous CLI callback reads local branch metadata through the
// operator adapter. A native pulse warmed at startup can expire while the
// operator waits; sync native dispatch cannot await its refresh. Actual native
// workflow operations still establish their own route authorization.
function getTargetBranch() {
  return resolveTargetBranchForAdmin(PROJECT_DIR);
}

function getAdminTargetBranch() {
  return resolveTargetBranchForAdmin(PROJECT_DIR);
}

async function loadProviderModule() {
  _providerModulePromise ||= import("../../providers/functions/provider.js");
  return _providerModulePromise;
}

async function loadProviderCliInitModule() {
  _providerCliInitModulePromise ||= import("../../providers/functions/provider-cli-init.js");
  return _providerCliInitModulePromise;
}

async function loadAuditCommandModule() {
  _auditCommandModulePromise ||= import("./audit-command.js");
  return _auditCommandModulePromise;
}

async function loadReportCommandsModule() {
  _reportCommandsModulePromise ||= import("./report-commands.js");
  return _reportCommandsModulePromise;
}

async function loadMemoryCommandsModule() {
  _memoryCommandsModulePromise ||= import("./memory-commands.js");
  return _memoryCommandsModulePromise;
}

async function loadDoctorCommandModule() {
  _doctorCommandModulePromise ||= import("./doctor-command.js");
  return _doctorCommandModulePromise;
}

async function loadUpdateCommandModule() {
  _updateCommandModulePromise ||= import("./update-command.js");
  return _updateCommandModulePromise;
}

async function loadAdminWorktreesModule() {
  _adminWorktreesModulePromise ||= import("./admin-worktrees.js");
  return _adminWorktreesModulePromise;
}

async function loadAdminContractCommandModule() {
  _adminContractCommandModulePromise ||= import("./admin-contract-command.js");
  return _adminContractCommandModulePromise;
}

async function loadAdminProviderPauseModule() {
  _adminProviderPauseModulePromise ||= import("./admin-provider-pause.js");
  return _adminProviderPauseModulePromise;
}

async function loadServeCommandModule() {
  _serveCommandModulePromise ||= import("./commands/serve.js");
  return _serveCommandModulePromise;
}

async function loadDiagnosticCommandsModule() {
  _diagnosticCommandsModulePromise ||= import("./diagnostic-commands.js");
  return _diagnosticCommandsModulePromise;
}

async function loadLocalModelsCommandModule() {
  _localModelsCommandModulePromise ||= import("./local-models-command.js");
  return _localModelsCommandModulePromise;
}

async function loadNativeBinariesCommandModule() {
  _nativeBinariesCommandModulePromise ||= import("./native-binaries-command.js");
  return _nativeBinariesCommandModulePromise;
}

async function loadGateCommandModule() {
  _gateCommandModulePromise ||= import("./gate-command.js");
  return _gateCommandModulePromise;
}

async function loadPairingPreflightCommandModule() {
  _pairingPreflightCommandModulePromise ||= import("./pairing-preflight-command.js");
  return _pairingPreflightCommandModulePromise;
}

async function loadSharedTrunkCommandModule() {
  _sharedTrunkCommandModulePromise ||= import("./shared-trunk-command.js");
  return _sharedTrunkCommandModulePromise;
}

async function loadPairCommandModule() {
  _pairCommandModulePromise ||= import("../../pairing/functions/pair-command.js");
  return _pairCommandModulePromise;
}

async function loadAtlasModule() {
  _atlasModulePromise ||= import("../../integrations/functions/atlas.js");
  return _atlasModulePromise;
}

async function getGitWorkflowHelpers() {
  if (!_gitWorkflowHelpersPromise) {
    _gitWorkflowHelpersPromise = (async () => {
      const { createGitWorkflowHelpers } = await import("../../git/functions/workflows.js");
      return createGitWorkflowHelpers({
        projectDir: PROJECT_DIR,
        getTargetBranch,
        autoMerge: getAutoMergeConfig().enabled,
        nonInteractive: NON_INTERACTIVE,
        askFn: ask,
        isIterativeWorkItemActive,
        shouldAutoApproveIterativeWorkItem,
      });
    })();
  }
  return _gitWorkflowHelpersPromise;
}

async function getAdminGitWorkflowHelpers() {
  if (!_adminGitWorkflowHelpersPromise) {
    _adminGitWorkflowHelpersPromise = (async () => {
      const { createGitWorkflowHelpers } = await import("../../git/functions/workflows.js");
      return createGitWorkflowHelpers({
        projectDir: PROJECT_DIR,
        getTargetBranch: getAdminTargetBranch,
        autoMerge: getAutoMergeConfig().enabled,
        nonInteractive: NON_INTERACTIVE,
        askFn: ask,
        gitExecFn: adminGitExec,
        gitExecAsyncFn: adminGitExecAsync,
        // `merge` already holds the repo-scoped merge lock and refuses while a
        // scheduler is live. Avoid deriving the agent worktree lock through a
        // native daemon on this operator-only lane.
        withWorktreeLockFn: (_wtPath, _projectDir, fn) => fn(),
        worktreePathFn: adminWorktreePath,
        findLegacyWorktreeFn: findAdminLegacyWorktree,
        worktreeRootFn: adminWorktreeRoot,
        deleteBranchPreservingTipFn: adminDeleteBranchPreservingTip,
        preserveDirtyWorktreeSnapshotFn: adminPreserveDirtyWorktreeSnapshot,
        allowSnapshottedWorktreeRemoval: true,
        isIterativeWorkItemActive,
        shouldAutoApproveIterativeWorkItem,
      });
    })();
  }
  return _adminGitWorkflowHelpersPromise;
}

async function getMaintenanceCommands() {
  if (!_maintenanceCommandsPromise) {
    _maintenanceCommandsPromise = (async () => {
      const [
        { createMaintenanceCommands },
        helpers,
        { getAtlasIntegrationConfig },
      ] = await Promise.all([
        import("./maintenance-commands.js"),
        getAdminGitWorkflowHelpers(),
        loadAtlasModule(),
      ]);
      return createMaintenanceCommands({
        projectDir: PROJECT_DIR,
        getTargetBranch: getAdminTargetBranch,
        C,
        ask,
        getAtlasIntegrationConfig,
        cleanupWiBranch: helpers.cleanupWiBranch,
        gitBranchExists: helpers.gitBranchExists,
        gitWorktreePathsForBranch: helpers.gitWorktreePathsForBranch,
        gitWorktreeRemove: helpers.gitWorktreeRemove,
      });
    })();
  }
  return _maintenanceCommandsPromise;
}

async function getStatusCommands() {
  if (!_statusCommandsPromise) {
    _statusCommandsPromise = (async () => {
      const { createStatusCommands } = await import("./status-command.js");
      return createStatusCommands({
        targetBranch: getAdminTargetBranch(),
        C,
      });
    })();
  }
  return _statusCommandsPromise;
}

function getConcurrency() {
  if (_concurrency == null) _concurrency = parseConcurrency();
  return _concurrency;
}

function getStallTimeout() {
  if (_stallTimeout === undefined) _stallTimeout = parseStallTimeout();
  return _stallTimeout;
}

async function loadDisplayModule() {
  _displayModulePromise ||= import("../../ui/classes/display/Display.js");
  return _displayModulePromise;
}

async function loadWorkerModule() {
  _workerModulePromise ||= import("../../worker/classes/Worker.js");
  return _workerModulePromise;
}

async function loadSchedulerModule() {
  _schedulerModulePromise ||= import("../../scheduler/classes/Scheduler.js");
  return _schedulerModulePromise;
}

async function loadRunSessionModule() {
  _runSessionModulePromise ||= import("../classes/RunSession.js");
  return _runSessionModulePromise;
}

async function loadReviewSessionModule() {
  _reviewSessionModulePromise ||= import("../classes/ReviewSession.js");
  return _reviewSessionModulePromise;
}

function tierModelName(tier, { providerName = null, role = null, jobType = null } = {}) {
  const tierKey = String(tier || "standard").trim().toLowerCase() || "standard";
  let provider = String(providerName || "").trim().toLowerCase();
  if (!provider) {
    const resolvedRole = role || providerRoleForJobType(jobType) || "dev";
    if (resolvedRole && resolvedRole !== "human" && resolvedRole !== "promote") {
      try {
        provider = String(getSetting(`provider_${resolvedRole}`) || "")
          .split(",")
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean)[0] || "";
      } catch {
        provider = "";
      }
    }
  }
  provider ||= "claude";
  try {
    const override = String(getSetting(`${provider}_model_${tierKey}`) || "").trim();
    if (override) return override;
  } catch {
    // DB may be unavailable in isolated CLI tests.
  }
  return getDefaultTierModel(provider, tierKey) || "sonnet";
}

function configureRuntimeEnv(projectDir) {
  Object.assign(process.env, buildRuntimeEnv(projectDir, projectDir, process.env));
}

// ─── Init ────────────────────────────────────────────────────────────────────

function createStartupReadiness({ enabled = false } = {}) {
  const interactive = enabled && !!process.stdout?.isTTY;
  if (!interactive) {
    return {
      step: async (_label, task) => task(),
      finish: () => {},
    };
  }
  const frames = ["|", "/", "-", "\\"];
  let frame = 0;
  let rendered = false;
  let timer = null;
  const steps = new Map();
  const firstLine = (value) => String(value || "").trim().split(/\r?\n/)[0] || "unknown";
  const iconFor = (step = {}) => {
    if (step.status === "ok") return `${C.green}✓${C.reset}`;
    if (step.status === "failed") return `${C.red}X${C.reset}`;
    return `${C.cyan}${frames[frame % frames.length]}${C.reset}`;
  };
  const render = ({ final = false } = {}) => {
    if (steps.size === 0 && !rendered) return;
    const parts = [...steps.entries()].map(([label, step]) => {
      const elapsed = Math.max(0, Math.round((Date.now() - step.startedAt) / 1000));
      const detail = step.status === "running"
        ? ` ${C.dim}${elapsed}s${C.reset}`
        : step.status === "failed"
          ? ` ${C.dim}${firstLine(step.error)}${C.reset}`
          : "";
      return `${iconFor(step)} ${label}${detail}`;
    });
    const text = final && !parts.some((part) => part.includes(`${C.red}X${C.reset}`))
      ? `${C.green}✓${C.reset} ready`
      : parts.join(`${C.dim} · ${C.reset}`);
    process.stdout.write(`\r  ${C.dim}Startup:${C.reset} ${text}\x1b[K`);
    rendered = true;
    if (!final) frame++;
  };
  const ensureTimer = () => {
    if (timer) return;
    timer = setInterval(() => render(), 120);
    timer.unref?.();
  };
  return {
    step: async (label, task) => {
      steps.set(label, { status: "running", startedAt: Date.now() });
      ensureTimer();
      render();
      await new Promise((resolve) => setImmediate(resolve));
      try {
        const result = await task();
        steps.set(label, {
          ...(steps.get(label) || {}),
          status: "ok",
          finishedAt: Date.now(),
        });
        render();
        return result;
      } catch (err) {
        steps.set(label, {
          ...(steps.get(label) || {}),
          status: "failed",
          error: err?.message || err,
          finishedAt: Date.now(),
        });
        render({ final: true });
        throw err;
      }
    },
    finish: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (rendered) {
        render({ final: true });
        process.stdout.write("\n");
      }
    },
  };
}

async function init({ requireWritableArtifacts = true, allowGitInit = false, refreshStartupContext = false, showReadiness = false, ensureNativeGit = false, refreshNativeGit = false } = {}) {
  configureRuntimeEnv(PROJECT_DIR);
  applyPairingGitEnvironment();
  const readiness = createStartupReadiness({ enabled: showReadiness });
  let startupContext = null;
  try {
    if (ensureNativeGit) {
      await readiness.step("Native Git", async () => {
        // The orchestrator owns one live remote heartbeat for the whole app.
        // Start it before artifact resolution or any key-gated native work;
        // children only pull derived pulse grants from their parent.
        await nativeBinaries.startHeartbeat();
        const result = await nativeBinaries.ensureAvailable("git", { refresh: refreshNativeGit });
        if (!result?.available) {
          throw new Error(`posse-git unavailable (${result?.reason || "unknown"})`);
        }
        // Authentication is a startup prerequisite for every key-gated Git
        // call. Warm both route grants on the live handle before readiness or
        // command dispatch so sync compatibility helpers never race a cold
        // heartbeat cache (git:read alone cannot authorize create/mutate work).
        await nativeBinaries.binary("git").ensureNativeAuth([GIT_READ_ROUTE, GIT_MUTATE_ROUTE]);
        const active = await nativeBinaries.ensureActive("git");
        if (!active?.active) {
          throw new Error(`posse-git inactive (${active?.reason || "unknown"})`);
        }
        return active;
      });
    }
    // admin init writes no artifacts but initializes Git before the database,
    // so a folder whose Git setup fails is not left looking initialized.
    if (requireWritableArtifacts || allowGitInit) {
      await readiness.step("Git repository", () => allowGitInit
        ? ensureGitRepositoryInitialized({ verbose: !showReadiness })
        : assertGitRepositoryExists());
    }
    // Ensure the DB connection works — schema is bootstrapped by db.js. This is
    // still sync inside better-sqlite3, so render the readiness label first.
    await readiness.step("Database", async () => getDb());
    if (requireWritableArtifacts) {
      await readiness.step("Artifact roots", () => initArtifactRootsAsync(PROJECT_DIR));
      const tasks = [
        readiness.step("Artifact cleanup", () => pruneEmptyArtifactDirsAsync(PROJECT_DIR)),
        readiness.step("Runtime ignores", async () => {
          const result = await ensurePosseRuntimeIgnoresAsync(PROJECT_DIR);
          result.gitignoreInitialCommit = await stagePosseRuntimeGitignoreForInitialCommit(PROJECT_DIR, {
            git: (args, cwd) => adminGitExecAsync(args, cwd, {
              timeoutMs: BOOT_GIT_PROBE_TIMEOUT_MS,
              maxBuffer: 1024 * 1024,
            }),
          });
          return result;
        }),
        readiness.step("Project map", () => ensureProjectMapAsync(PROJECT_DIR, {
          gitExecAsyncFn: adminGitExecAsync,
        })),
        readiness.step("Project map hook", () => ensureProjectMapRebuildHookAsync({
          cwd: PROJECT_DIR,
          gitExecAsyncFn: adminGitExecAsync,
        })),
      ];
      // The startup-context digest is only consumed at the start of long-running
      // commands (run/go/review/merge). Skipping it for cheap intake commands
      // (add/inject/ask/plan/...) saves several seconds of git shellouts per call.
      if (refreshStartupContext) {
        tasks.push(readiness.step("Project context", async () => {
          startupContext = await refreshProjectContextAsync(PROJECT_DIR, { writeDigest: true });
          return startupContext;
        }));
      }
      await Promise.all(tasks);
      if (startupContext?.pendingRecoveries?.length
        && !NON_INTERACTIVE
        && !process.argv.includes("--json")
        && process.stdout?.isTTY) {
        process.stdout.write(formatPendingRecoveryStartupNotice(startupContext.pendingRecoveries));
      }
    }
  } finally {
    readiness.finish();
  }
}

// ─── WI Mode Inference ─────────────────────────────────────────────────────

/**
 * Infer WI mode from description text. Conservative: explicit flag wins,
 * ambiguous defaults to null (caller falls back to "build").
 */

// Thin wrappers around iterative/orchestration.js + research/intake-routing.js
// so the CLI dispatch sites keep their existing call shapes and the
// argv-derived RED_TEAM_PLAN / ITERATE_RED_TEAM_PLAN flags are bound
// once here instead of leaking into the extracted modules.
function applyIterativeWorkflowProfile(intakeHints, workflowMode, defaultMode = "build") {
  return applyIterativeWorkflowProfileImpl(intakeHints, workflowMode, defaultMode);
}

function shouldUseRedTeamPlanForWorkItem(wi) {
  return shouldUseRedTeamPlanForWorkItemImpl(wi, { redTeamPlan: RED_TEAM_PLAN, iterateRedTeam: ITERATE_RED_TEAM_PLAN });
}



function persistIterativeRedTeamPlanIfRequested(wi) {
  return persistIterativeRedTeamPlanIfRequestedImpl(wi, { redTeamPlan: RED_TEAM_PLAN, iterateRedTeam: ITERATE_RED_TEAM_PLAN });
}

function classifyResearchForRouting(args = {}) {
  return classifyResearchForRoutingImpl({ projectDir: PROJECT_DIR, ...args });
}

function createInitialResearchOrPlanJob(workItem, opts = {}) {
  return createInitialResearchOrPlanJobImpl(workItem, { projectDir: PROJECT_DIR, ...opts });
}



async function processIterativeWrapUp(opts = {}) {
  const helpers = await getGitWorkflowHelpers();
  return processIterativeWrapUpImpl({
    ...opts,
    projectDir: PROJECT_DIR,
    redTeamPlan: RED_TEAM_PLAN,
    iterateRedTeam: ITERATE_RED_TEAM_PLAN,
    mergeIterativePassToTarget: helpers.mergeIterativePassToTarget,
  });
}

function isReviewableWorkItem(wi) {
  const jobs = wi?.id ? listJobsByWorkItem(wi.id) : [];
  return shouldIncludeWorkItemInApprovalQueue(wi, jobs, {
    iterativeActive: isIterativeWorkItemActive(wi),
    hasMergedEvent: wi?.id ? hasMergedHistory(wi.id) : false,
  });
}

function normalizeResponseShapeChoice(value, fallback = "auto") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return { value: fallback, explicit: false };
  const normalized = INTAKE_RESPONSE_SHAPE_CHOICES.find((choice) => choice.value === raw
    || choice.aliases.includes(raw)
    || choice.normalizationAliases?.includes(raw))?.value || raw;
  return { value: normalized, explicit: normalized !== "auto" };
}

async function promptForResponseShapeChoice(defaultOutputMode = "auto") {
  const value = await askSelectorChoice("  Response shape?", INTAKE_RESPONSE_SHAPE_CHOICES, {
    defaultValue: defaultOutputMode || "auto",
    fallbackAsk: (prompt) => ask(prompt),
  });
  return normalizeResponseShapeChoice(value, defaultOutputMode);
}

function normalizeThinkingBudgetChoice(value, defaultDeepthink = false) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) {
    return { deepthink: !!defaultDeepthink, oneshot: false };
  }
  if (["a", "auto", "normal", "n"].includes(raw)) return { deepthink: false, oneshot: false };
  if (["d", "deepthink", "deep", "think", "thinking", "y", "yes"].includes(raw)) {
    return { deepthink: true, oneshot: false };
  }
  if (["o", "oneshot", "one-shot", "one_shot", "1shot"].includes(raw)) {
    return { deepthink: false, oneshot: true };
  }
  return { deepthink: !!defaultDeepthink, oneshot: false };
}

async function promptForThinkingBudgetChoice(defaultDeepthink = false) {
  const value = await askSelectorChoice("  Thinking budget?", [
    { value: "auto", label: "Auto" },
    { value: "deepthink", label: "Deepthink" },
    { value: "oneshot", label: "One-shot" },
  ], {
    defaultValue: "auto",
    fallbackAsk: (prompt) => ask(prompt),
  });
  return normalizeThinkingBudgetChoice(value || "auto", defaultDeepthink);
}

function normalizeSuggestedFilePath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function normalizeOneshotFileHintChoice(answer, suggestions) {
  const raw = String(answer || "").trim();
  if (!raw) return "";
  const selected = [];
  for (const part of raw.split(",").map((item) => item.trim()).filter(Boolean)) {
    const index = Number.parseInt(part.replace(/^#/, ""), 10);
    if (Number.isInteger(index) && index >= 1 && index <= suggestions.length) {
      selected.push(suggestions[index - 1].file);
    } else {
      selected.push(part);
    }
  }
  return selected.map(normalizeSuggestedFilePath).filter(Boolean).join(",");
}

async function promptForOneshotFileHint() {
  const answer = await ask(`  One-shot file hint? path/comma list [none]: `);
  return normalizeOneshotFileHintChoice(answer, []);
}

async function promptForIterativeWorkflowMode() {
  const answer = (await ask(`  Iterative workflow mode? [b]ugfix / [d]esign(ux) / [r]efactor / [a]udit / [i]terate [bugfix]: `))
    .trim()
    .toLowerCase();
  const mode = normalizeIterativeWorkflowModeChoice(answer, "bugfix");
  return Object.prototype.hasOwnProperty.call(ITERATIVE_WORKFLOW_PROFILES, mode) ? mode : "bugfix";
}

async function promptForScopedAdd(description, defaultMode = "build", defaultDeepthink = false, workflowMode = null) {
  const baseHints = parseIntakeHintsFromArgv(description, defaultMode);

  if (workflowMode) {
    const profile = getIterativeWorkflowProfile(workflowMode);
    let deepthink = defaultDeepthink || !!profile.deepthink;
    if (!defaultDeepthink && !profile.deepthink) {
      deepthink = (await promptForThinkingBudgetChoice(false)).deepthink;
    }
    return {
      intakeHints: applyIterativeWorkflowProfile(normalizeIntakeHints({
        intent_type: profile.intent_type,
        intent_type_source: "explicit",
        deliverable_type: profile.deliverable_type,
        deliverable_type_source: "explicit",
        output_mode: profile.output_mode,
        output_mode_source: "explicit",
        desired_outputs_source: "explicit",
        suspected_files: baseHints.suspected_files,
        suspected_dirs: baseHints.suspected_dirs,
        subtasks: profile.subtasks,
        constraints: [...profile.constraints, ...(baseHints.constraints || [])],
      }, { requestText: description, fallbackMode: defaultMode }), workflowMode, defaultMode),
      deepthink,
    };
  }

  const defaultOutputMode = baseHints.output_mode || defaultOutputModeForMode(defaultMode);
  const responseShape = await promptForResponseShapeChoice(defaultOutputMode);
  const budgetChoice = await promptForThinkingBudgetChoice(defaultDeepthink);
  let suspectedFiles = baseHints.suspected_files;
  if (budgetChoice.oneshot && (!Array.isArray(suspectedFiles) || suspectedFiles.length === 0)) {
    const fileHint = await promptForOneshotFileHint(description);
    if (fileHint) suspectedFiles = fileHint;
  }
  return {
    intakeHints: normalizeIntakeHints({
      ...baseHints,
      intent_type: budgetChoice.oneshot ? "oneshot" : baseHints.intent_type,
      intent_type_source: budgetChoice.oneshot ? "explicit" : baseHints.intent_type_source,
      output_mode: responseShape.value || defaultOutputMode,
      output_mode_source: responseShape.explicit ? "explicit" : baseHints.output_mode_source,
      desired_outputs: responseShape.explicit ? responseShape.value : baseHints.desired_outputs,
      desired_outputs_source: responseShape.explicit ? "explicit" : baseHints.desired_outputs_source,
      suspected_files: suspectedFiles,
    }, { requestText: description, fallbackMode: defaultMode }),
    deepthink: budgetChoice.deepthink,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: add
// ═════════════════════════════════════════════════════════════════════════════

function promptViaEditor(header) {
  const tmp = path.join(os.tmpdir(), `posse-add-${Date.now()}-${process.pid}.md`);
  const MARK = "#~ ";
  const seed = [
    `${MARK}${header}`,
    MARK.trimEnd(),
    `${MARK}Write below. Lines starting with "${MARK.trim()}" are stripped.`,
    `${MARK}Save and close the editor when finished. Leave empty to cancel.`,
    "",
    "",
  ].join("\n");
  fs.writeFileSync(tmp, seed, "utf8");

  const editorValue = resolveEditorCommand();
  const { cmd, args } = parseEditorCommand(editorValue);
  try {
    let result;
    if (process.platform === "win32") {
      // cmd.exe needs each argument individually quoted. Node's `shell: true`
      // joins array args without quoting, so build the command string ourselves.
      const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
      const full = [q(cmd), ...args.map(q), q(tmp)].join(" ");
      result = spawnSync(full, { stdio: "inherit", shell: true });
    } else {
      result = spawnSync(cmd, [...args, tmp], { stdio: "inherit" });
    }
    if (result.error) {
      console.log(`  ${C.red}Failed to launch editor (${editorValue}): ${result.error.message}${C.reset}`);
      return "";
    }
    const raw = fs.readFileSync(tmp, "utf8");
    return raw
      .split(/\r?\n/)
      .filter((line) => !line.startsWith(MARK) && line.trimEnd() !== MARK.trimEnd())
      .join("\n")
      .trim();
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
}

async function cmdAdd() {
  const rawArgs = process.argv.slice(3);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printCommandUsage("add");
    return;
  }

  const descArgs = getCommandPositionalArgs(rawArgs);
  let description = descArgs.join(" ").trim();

  if (!description) {
    if (process.stdin.isTTY) {
      console.log(`\n  ${C.bold}Describe what you want built:${C.reset}  ${C.dim}(opening ${editorCommandLabel(resolveEditorCommand())}…)${C.reset}`);
      description = promptViaEditor("posse add — describe what you want built");
    } else {
      description = await askMultiline(`\n  ${C.bold}Describe what you want built:${C.reset}`);
    }
  }

  if (!description) {
    console.log(`  ${C.dim}Nothing entered.${C.reset}`);
    return;
  }

  if (!/[\p{L}\p{N}]/u.test(description)) {
    console.log(`  ${C.red}Describe the work with words or digits. For staging files, use git add .${C.reset}`);
    return;
  }

  // Task priority selection is temporarily hidden from intake UX.
  // Keep a fixed "medium" semantic, mapped to the queue's canonical "normal".
  const priority = "normal";

  // Use first line as title, full text as description
  const title = description.split("\n")[0].slice(0, 100);

  const explicitMode = parseModeFlagFromArgv();
  // Provisional mode for the guided prompts; the final mode is resolved once
  // the user's explicit hint choices (artifact output, image intent) are known.
  const provisionalMode = explicitMode || inferWiMode(description) || "build";
  const tier = parseTierFlagFromArgv() || "mvp";
  const parsedResearchBudget = parseResearchBudgetFromArgv();
  const defaultDeepthink = isResearchBudgetDeep(parsedResearchBudget.budget);
  const workflowMode = ITERATE_FLAG ? await promptForIterativeWorkflowMode() : null;
  const requestedRedTeamPlan = RED_TEAM_PLAN || (workflowMode ? ITERATE_RED_TEAM_PLAN : false);
  const workflowRedTeamPlan = workflowMode ? requestedRedTeamPlan : false;
  const guidedScope = process.argv.includes("--guided") || (!hasExplicitOneshotIntent(description) && !hasIntakeHintFlags())
    ? await promptForScopedAdd(description, provisionalMode, defaultDeepthink, workflowMode)
    : { intakeHints: parseIntakeHintsFromArgv(description, provisionalMode), deepthink: defaultDeepthink || !!workflowMode };
  const resolvedMode = workflowMode
    ? { mode: provisionalMode, source: explicitMode ? "explicit" : "inferred" }
    : resolveWorkItemMode({ explicitMode, description, intakeHints: guidedScope.intakeHints });
  const mode = resolvedMode.mode;
  const modeSource = resolvedMode.source;
  const modeHints = mode === provisionalMode
    ? guidedScope.intakeHints
    : rebaseIntakeHintsForMode(guidedScope.intakeHints, { requestText: description, fallbackMode: mode });
  const intakeHints = workflowMode
    ? applyIterativeWorkflowProfile(modeHints, workflowMode, mode)
    : modeHints;
  const deepthink = workflowMode ? true : !!guidedScope.deepthink;
  const deepthinkBudget = resolveResearchBudgetForDeepthink(deepthink, parsedResearchBudget);
  const sessionRecycle = parseSessionRecycleFlagFromArgv();
  const iterationProfile = workflowMode ? getIterativeWorkflowProfile(workflowMode) : null;
  const followUp = followUpMetadataFromArgs();
  const item = createWorkItem(title, description, priority, {
    mode,
    mode_source: modeSource,
    governance_tier: tier,
    session_recycle: sessionRecycle,
    metadata: researchBudgetMetadata({
      ...followUp,
      research_budget_explicit: parsedResearchBudget.explicit,
      intake_hints: intakeHints,
      ...(requestedRedTeamPlan ? { red_team_plan: true } : {}),
      workflow_mode: workflowMode,
      iterate: !!workflowMode,
      iteration: workflowMode ? {
        active: true,
        auto_approve: true,
        pass_count: 0,
        max_passes: iterationProfile.max_passes,
        red_team_plan: workflowRedTeamPlan,
        awaiting_research_job_id: null,
        awaiting_plan_job_id: null,
        stop_reason: null,
      } : undefined,
    }, deepthinkBudget),
  });

  // Pre-create artifact directories — available for all modes.
  // The researcher/planner will decide the actual task_mode, but having
  // the dirs ready means they can reference them immediately.
  const dirs = ensureArtifactDirs(wiScopeId(item.id), "content", PROJECT_DIR);

  const tierTag = tier !== "mvp" ? ` ${C.yellow}[${tier}]${C.reset}` : "";
  const modeTag = mode !== "build" ? ` ${C.cyan}[${mode}]${C.reset}` : "";
  const workflowTag = workflowMode ? ` ${C.blue}[iterate:${workflowMode}]${C.reset}` : "";
  const redTeamTag = requestedRedTeamPlan ? ` ${C.magenta}[red-team-plan]${C.reset}` : "";
  const deepthinkTag = isResearchBudgetDeep(deepthinkBudget) ? ` ${C.magenta}[budget:${deepthinkBudget}]${C.reset}` : "";
  const recycleTag = sessionRecycle === "on" ? ` ${C.green}[session-recycle]${C.reset}` : sessionRecycle === "off" ? ` ${C.dim}[no-session-recycle]${C.reset}` : "";
  console.log(`\n  ${C.green}Added WI#${item.id}${C.reset}${modeTag}${tierTag}${workflowTag}${redTeamTag}${deepthinkTag}${recycleTag}`);
  console.log(`  ${C.dim}${title.slice(0, 70)}${description.length > 70 ? "..." : ""}${C.reset}`);
  if (intakeHints.suspected_files.length > 0 || intakeHints.suspected_dirs.length > 0 || intakeHints.subtasks.length > 0) {
    console.log(`  ${C.dim}Hints: intent=${intakeHints.intent_type}, output=${intakeHints.output_mode}, files=${intakeHints.suspected_files.length}, dirs=${intakeHints.suspected_dirs.length}, subtasks=${intakeHints.subtasks.length}${C.reset}`);
  }
  if (dirs.artifactRoot) {
    const relArtifact = path.relative(PROJECT_DIR, dirs.artifactRoot).replace(/\\/g, "/");
    console.log(`  ${C.dim}Artifacts: ${relArtifact}${C.reset}`);
  }

  await offerGitHubSetup({ localOnly: true });
  const queued = listWorkItems("queued");
  console.log(`\n  Queue: ${queued.length} item(s) waiting to be planned`);
  console.log(`  ${C.dim}Run 'go' to plan and run it, or 'add' more items first${C.reset}\n`);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: inject
// ═════════════════════════════════════════════════════════════════════════════

async function cmdInject() {
  const descArgs = getCommandPositionalArgs(process.argv.slice(3));
  const description = descArgs.join(" ").trim();

  if (!description) {
    console.log(`\n  Usage: inject "description of what you want added"`);
    console.log(`  ${C.dim}Creates a work item with research+plan jobs (works mid-run too).${C.reset}\n`);
    process.exitCode = 2;
    return;
  }

  const title = description.split("\n")[0].slice(0, 100);
  const explicitMode = parseModeFlagFromArgv();
  const provisionalMode = explicitMode || inferWiMode(description) || "build";
  const workflowMode = ITERATE_FLAG ? await promptForIterativeWorkflowMode() : null;
  const requestedRedTeamPlan = RED_TEAM_PLAN || (workflowMode ? ITERATE_RED_TEAM_PLAN : false);
  const workflowRedTeamPlan = workflowMode ? requestedRedTeamPlan : false;
  const flagHints = parseIntakeHintsFromArgv(description, provisionalMode);
  const resolvedMode = workflowMode
    ? { mode: provisionalMode, source: explicitMode ? "explicit" : "inferred" }
    : resolveWorkItemMode({ explicitMode, description, intakeHints: flagHints });
  const mode = resolvedMode.mode;
  const modeSource = resolvedMode.source;
  const intakeHintsBase = mode === provisionalMode
    ? flagHints
    : rebaseIntakeHintsForMode(flagHints, { requestText: description, fallbackMode: mode });
  const intakeHints = workflowMode
    ? applyIterativeWorkflowProfile(intakeHintsBase, workflowMode, mode)
    : intakeHintsBase;
  const parsedResearchBudget = parseResearchBudgetFromArgv();
  const deepthinkBudget = workflowMode
    ? maxResearchBudget(parsedResearchBudget.budget, "high")
    : parsedResearchBudget.budget;
  const sessionRecycle = parseSessionRecycleFlagFromArgv();
  const iterationProfile = workflowMode ? getIterativeWorkflowProfile(workflowMode) : null;
  const followUp = followUpMetadataFromArgs();
  const item = createWorkItem(title, description, "normal", {
    source: "inject",
    mode,
    mode_source: modeSource,
    session_recycle: sessionRecycle,
    metadata: researchBudgetMetadata({
      ...followUp,
      research_budget_explicit: parsedResearchBudget.explicit,
      intake_hints: intakeHints,
      ...(requestedRedTeamPlan ? { red_team_plan: true } : {}),
      workflow_mode: workflowMode,
      iterate: !!workflowMode,
      iteration: workflowMode ? {
        active: true,
        auto_approve: true,
        pass_count: 0,
        max_passes: iterationProfile.max_passes,
        red_team_plan: workflowRedTeamPlan,
        awaiting_research_job_id: null,
        awaiting_plan_job_id: null,
        stop_reason: null,
      } : undefined,
    }, deepthinkBudget),
  });
  updateWorkItemStatus(item.id, "planning");
  const initialJob = createInitialResearchOrPlanJob(item, {
    deepthinkBudget,
    deepthinkBudgetExplicit: parsedResearchBudget.explicit,
    source: "inject",
    redTeamPlan: shouldUseRedTeamPlanForWorkItem(item),
    routing: classifyResearchForRouting({ workItem: item, intakeHints, mode, source: "inject", live: true }),
  });

  const workflowTag = workflowMode ? ` ${C.blue}[iterate:${workflowMode}]${C.reset}` : "";
  const redTeamTag = shouldUseRedTeamPlanForWorkItem(item) ? ` ${C.magenta}[red-team-plan]${C.reset}` : "";
  const recycleTag = sessionRecycle === "on" ? ` ${C.green}[session-recycle]${C.reset}` : sessionRecycle === "off" ? ` ${C.dim}[no-session-recycle]${C.reset}` : "";
  console.log(`\n  ${C.green}Injected WI#${item.id}${C.reset}${workflowTag}${redTeamTag}${recycleTag} — ${title.slice(0, 50)}`);
  if (initialJob.kind === "plan") {
    console.log(`  ${C.dim}Skipped research; created plan job #${initialJob.job.id}. The scheduler will pick this up automatically.${C.reset}\n`);
  } else if (initialJob.kind === "preflight") {
    console.log(`  ${C.dim}Created preflight job #${initialJob.job.id}. The scheduler will route research automatically.${C.reset}\n`);
  } else if (initialJob.kind === "dev") {
    console.log(`  ${C.dim}Created one-shot dev job #${initialJob.job.id}. The scheduler will pick this up automatically.${C.reset}\n`);
  } else {
    console.log(`  ${C.dim}Created research job #${initialJob.job.id}. The scheduler will pick this up automatically.${C.reset}\n`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: ask — Research-only question (no dev tasks)
// ═════════════════════════════════════════════════════════════════════════════

function cmdAsk() {
  const descArgs = getCommandPositionalArgs(process.argv.slice(3));
  const question = descArgs.join(" ").trim();

  if (!question) {
    console.log(`\n  Usage: ask "your question about the codebase"`);
    console.log(`  ${C.dim}Creates a research-only work item (no dev tasks).${C.reset}\n`);
    process.exitCode = 2;
    return;
  }

  const title = question.split("\n")[0].slice(0, 100);
  const parsedResearchBudget = parseResearchBudgetFromArgv();
  const deepthinkBudget = parsedResearchBudget.budget;
  const inputSelection = parseFlagValue("--input-contexts") || parseFlagValue("--contexts");
  const mergedDirs = mergeSuspectedDirsWithInputContexts(
    parseFlagValue("--dirs"),
    inputSelection,
    PROJECT_DIR,
  );
  assertInputContextSelection(mergedDirs, inputSelection);
  const intakeHints = normalizeIntakeHints({
    intent_type: "question",
    intent_type_source: "explicit",
    deliverable_type: "answer",
    deliverable_type_source: "explicit",
    output_mode: "question_only",
    output_mode_source: "explicit",
    desired_outputs_source: "explicit",
    suspected_files: parseFlagValue("--files"),
    suspected_dirs: mergedDirs.merged,
    subtasks: parseFlagValue("--subtasks"),
    constraints: parseFlagValue("--constraints"),
  }, { requestText: question, fallbackMode: "build" });
  const followUp = followUpMetadataFromArgs();
  const item = createWorkItem(title, question, "normal", {
    source: "ask",
    mode_source: "explicit",
    metadata: researchBudgetMetadata({
      ...followUp,
      mode: "question",
      intake_hints: intakeHints,
      research_budget_explicit: parsedResearchBudget.explicit,
    }, deepthinkBudget),
  });
  updateWorkItemStatus(item.id, "planning");
  const routing = classifyResearchForRouting({ workItem: item, intakeHints, mode: "question", source: "ask", live: true });
  const initialJob = createInitialResearchOrPlanJob(item, {
    deepthinkBudget,
    deepthinkBudgetExplicit: parsedResearchBudget.explicit,
    source: "ask",
    routing,
  });
  const jobLabel = initialJob.kind === "research_fanout" ? "fanout synthesis" : initialJob.kind;

  console.log(`\n  ${C.cyan}Ask WI#${item.id}${C.reset} — ${jobLabel} job #${initialJob.job.id}`);
  console.log(`  ${C.dim}The scheduler will research this automatically.${C.reset}\n`);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: image — Direct image generation (skips research/plan pipeline)
// ═════════════════════════════════════════════════════════════════════════════

async function cmdImage() {
  const descArgs = getCommandPositionalArgs(process.argv.slice(3));
  const prompt = descArgs.join(" ").trim();

  if (!prompt) {
    console.log(`\n  Usage: image "description of the image to generate"`);
    console.log(`  ${C.dim}Generates an image directly — no research or planning step.${C.reset}\n`);
    process.exitCode = 2;
    return;
  }

  // Read protocol for provider routing; check readiness before creating the
  // work item so an unready provider does not leave a stale queued WI behind.
  const imageRoute = resolveImageExecutionProvider({ needs_image_generation: true });
  if (!imageRoute.readiness.ready) {
    console.log(`\n  ${C.red}${NO_IMAGE_PROVIDERS_AVAILABLE}${C.reset}\n`);
    process.exitCode = 1;
    return;
  }
  const provider = imageRoute.provider;

  const title = prompt.split("\n")[0].slice(0, 100);
  const item = createWorkItem(title, prompt, "normal", {
    source: "image",
    mode: "image",
    mode_source: "explicit",
  });

  // Pre-create artifact directories
  const dirs = ensureArtifactDirs(wiScopeId(item.id), "image", PROJECT_DIR);
  const outputRoot = artifactsDir(wiScopeId(item.id), PROJECT_DIR).replace(/\\/g, "/");

  updateWorkItemStatus(item.id, "running");

  // Emit a single artificer job — no research, no plan
  const imageJob = createJob({
    work_item_id: item.id,
    job_type: "artificer",
    title: `Generate: ${title.slice(0, 70)}`,
    priority: "normal",
    ...roleExecutionForBudget("artificer"),
    provider,
    payload_json: JSON.stringify({
      task_spec: [
        `Generate an image based on this description:`,
        ``,
        prompt,
        ``,
        `Use the generate_image tool to create the image.`,
        `Save it to: image.png (your working directory is the output folder).`,
        `Use quality "high" for best results.`,
        ``,
        `Example tool call:`,
        `  generate_image({ "prompt": "a beautiful mermaid in the ocean", "filename": "image.png", "quality": "high", "size": "1024x1024" })`,
      ].join("\n"),
      task_mode: "image",
      needs_image_generation: true,
      output_root: outputRoot,
      create_roots: [outputRoot],
      files_to_modify: [],
      files_to_create: [],
      success_criteria: ["Image file exists in output directory", "Image is a valid PNG/JPG/WebP"],
    }),
  });

  console.log(`\n  ${C.magenta}Image WI#${item.id}${C.reset} — job #${imageJob.id}`);
  console.log(`  ${C.dim}Prompt: ${prompt.slice(0, 70)}${prompt.length > 70 ? "..." : ""}${C.reset}`);
  console.log(`  ${C.dim}Output: ${path.relative(PROJECT_DIR, dirs.artifactRoot).replace(/\\/g, "/")}${C.reset}`);
  console.log(`  ${C.dim}The scheduler will run the artificer job through the configured role provider; generate_image will use ${provider} at tool-call time.${C.reset}\n`);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: queue
// ═════════════════════════════════════════════════════════════════════════════

function cmdQueue() {
  const all = listWorkItems();
  // In a session the others' queues are part of the picture.
  let session = null;
  try {
    session = collectSessionView();
  } catch { /* no pairing state: the local queue is the whole queue */ }
  const printSession = () => {
    if (!session) return;
    console.log(`  ${C.bold}Session${C.reset}`);
    for (const line of formatSessionViewLines(session)) console.log(`    ${line}`);
    console.log();
  };

  if (all.length === 0) {
    console.log(`\n  Queue is empty. Use 'add' to add work items.\n`);
    printSession();
    return;
  }

  const byStatus = {};
  for (const wi of all) {
    if (!byStatus[wi.status]) byStatus[wi.status] = [];
    byStatus[wi.status].push(wi);
  }

  console.log(`\n  ${C.bold}Work Items${C.reset}\n`);

  const statusOrder = ["queued", "planning", "planned", "running", "blocked", "waiting_on_human", "waiting_on_review", "complete", "failed", "canceled"];

  for (const status of statusOrder) {
    const items = byStatus[status];
    if (!items || items.length === 0) continue;

    console.log(`  ${statusColor(status, C)}${C.bold}${status.toUpperCase()} (${items.length}):${C.reset}`);
    for (const wi of items) {
      const jobStats = getWorkItemJobStats(wi.id);
      const totalJobs = jobStats.reduce((s, r) => s + r.count, 0);
      const succeeded = jobStats.filter((r) => r.status === "succeeded").reduce((s, r) => s + r.count, 0);
      const prio = wi.priority === "high" ? ` ${C.red}HIGH${C.reset}` :
                   wi.priority === "urgent" ? ` ${C.red}${C.bold}URGENT${C.reset}` :
                   wi.priority === "low" ? ` ${C.dim}low${C.reset}` : "";
      console.log(`    ${C.bold}[WI#${wi.id}]${C.reset} ${wi.title.slice(0, 55)}${prio} ${C.dim}(${succeeded}/${totalJobs} jobs)${C.reset}`);
    }
    console.log();
  }
  printSession();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: plan — Create research + plan jobs for queued work items
// ═════════════════════════════════════════════════════════════════════════════

function _parseWiArg(raw) {
  if (!raw) return null;
  // Same strict form as `merge`: "12abc" or "12,13" must not act on WI 12.
  if (!/^(?:wi[:#-]?)?\d+$/i.test(String(raw))) return null;
  const n = Number.parseInt(String(raw).replace(/^wi[:#-]?/i, ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function _extractFlag(args, name, hasValue = false) {
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i] || "");
    if (arg === name) return hasValue ? (args[i + 1] || null) : true;
    if (hasValue && arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return hasValue ? null : false;
}

function cmdPlanReview(wiId) {
  const wi = getWorkItem(wiId);
  if (!wi) { console.log(`\n  ${C.red}No WI#${wiId}${C.reset}\n`); process.exitCode = 2; return; }
  const gate = findPendingGate(wiId);
  console.log(`\n  ${C.bold}Plan review for WI#${wi.id}${C.reset}  ${wi.title}`);
  console.log(`  ${C.dim}Status:${C.reset} ${wi.status}  ${C.dim}Approval:${C.reset} ${wi.plan_approval_state || "not_required"}`);
  if (wi.plan_rejection_feedback) {
    console.log(`  ${C.dim}Prior rejection feedback:${C.reset} ${wi.plan_rejection_feedback}`);
  }
  const jobs = listJobsByWorkItem(wiId);
  console.log(`\n  ${C.bold}Planned jobs (${jobs.length})${C.reset}`);
  for (const job of jobs) {
    const blocked = gate && getDependencies(job.id).some((d) => d.depends_on_job_id === gate.id);
    const marker = blocked ? `${C.yellow}gated${C.reset}` : C.dim + job.status + C.reset;
    console.log(`  ${C.cyan}#${String(job.id).padEnd(4)}${C.reset} ${job.job_type.padEnd(10)} ${marker.padEnd(18)} ${String(job.title).slice(0, 80)}`);
  }
  if (gate) {
    console.log(`\n  ${C.yellow}Gate job${C.reset}: #${gate.id} (${gate.status})`);
    console.log(`  Approve:  ${C.cyan}posse plan approve ${wi.id}${C.reset}`);
    console.log(`  Reject:   ${C.cyan}posse plan reject ${wi.id} [--feedback "…"] [--replan]${C.reset}`);
  } else if ((wi.plan_approval_state || "not_required") === "pending") {
    console.log(`\n  ${C.yellow}Warning:${C.reset} WI flagged pending but no gate job found.`);
  } else {
    console.log(`\n  ${C.dim}No pending gate.${C.reset}`);
  }
  console.log();
}

function cmdPlanApprove(wiId) {
  const result = approvePlan(wiId, { actor: "operator" });
  if (!result.ok) {
    console.log(`\n  ${C.red}Approve failed:${C.reset} ${result.reason}\n`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n  ${C.green}Plan approved${C.reset} — gate job #${result.gateJobId} succeeded; downstream jobs unblocked.\n`);
}

function cmdPlanReject(wiId, rest) {
  const feedback = _extractFlag(rest, "--feedback", true);
  const shouldReplan = !!_extractFlag(rest, "--replan");
  const result = rejectPlan(wiId, { feedback, actor: "operator" });
  if (!result.ok) {
    console.log(`\n  ${C.red}Reject failed:${C.reset} ${result.reason}\n`);
    process.exitCode = 1;
    return;
  }
  const rejectedArtifactNote = result.rejectedArtifactIds?.length
    ? `; ${result.rejectedArtifactIds.length} artifact(s) marked rejected`
    : "";
  console.log(`\n  ${C.yellow}Plan rejected${C.reset} — gate job #${result.gateJobId} canceled; ${result.canceledCount} downstream job(s) canceled${rejectedArtifactNote}.`);
  if (shouldReplan) {
    const r = respawnAfterRejection(wiId, { feedback, rejectedArtifactIds: result.rejectedArtifactIds });
    if (r.ok) {
      updateWorkItemStatus(wiId, "planning");
      console.log(`  ${C.cyan}Replan queued:${C.reset} research job #${r.researchJobId} spawned${feedback ? " with prior feedback attached" : ""}.`);
    } else {
      console.log(`  ${C.red}Replan failed:${C.reset} ${r.reason}`);
      process.exitCode = 1;
    }
  } else {
    console.log(`  ${C.dim}Re-run with${C.reset} ${C.cyan}posse plan reject ${wiId} --replan${C.reset} ${C.dim}to spawn a fresh plan.${C.reset}`);
  }
  console.log();
}

// A queued work item that already has unfinished work (a review rejection
// requeued its jobs) is run, not planned again; say so instead of silently
// leaving it out.
function reportQueuedWorkItemsWithWork(skipped = []) {
  for (const { workItem, openJobIds, status } of skipped) {
    const jobs = openJobIds.slice(0, 5).map((id) => `#${id}`).join(", ");
    const more = openJobIds.length > 5 ? ` and ${openJobIds.length - 5} more` : "";
    const now = status && status !== "queued" ? `; now ${status}` : "";
    console.log(`  ${C.dim}WI#${workItem.id} already has unfinished job(s) ${jobs}${more}; not planning it again${now}.${C.reset}`);
  }
}

async function cmdPlan() {
  // Subcommand dispatch: `posse plan review|approve|reject <wi-id> [flags]`.
  // Otherwise, default behavior — queue research jobs for any queued WIs.
  const sub = String(process.argv[3] || "").trim().toLowerCase();
  if (["review", "approve", "reject"].includes(sub)) {
    const wiId = _parseWiArg(process.argv[4]);
    if (!wiId) {
      console.log(`\n  Usage: posse plan ${sub} <wi-id>${sub === "reject" ? " [--feedback \"…\"] [--replan]" : ""}\n`);
      process.exitCode = 2;
      return;
    }
    if (sub === "review")  return cmdPlanReview(wiId);
    if (sub === "approve") return cmdPlanApprove(wiId);
    if (sub === "reject")  return cmdPlanReject(wiId, process.argv.slice(5));
  }

  const { toPlan: queued, skipped: queuedWithWork } = selectQueuedWorkItemsToPlan();
  reportQueuedWorkItemsWithWork(queuedWithWork);

  if (queued.length === 0) {
    console.log(queuedWithWork.length > 0
      ? `\n  No queued item needs a plan.\n`
      : `\n  No items in queue. Use 'add' first.\n`);
    return;
  }

  console.log(`\n  ${C.bold}Planning ${queued.length} work item(s):${C.reset}`);
  for (const wi of queued) {
    console.log(`    ${C.bold}[WI#${wi.id}]${C.reset} ${wi.title.slice(0, 60)}`);
  }
  console.log();

  // Create research jobs — the researcher spawns the plan job when it finishes
  for (const wi of queued) {
    const effectiveWi = persistIterativeRedTeamPlanIfRequested(wi);
    updateWorkItemStatus(effectiveWi.id, "planning");
    const deepthinkBudget = getResearchBudget(effectiveWi);
    const metadata = parseWorkItemMetadata(effectiveWi);
    const initialJob = createInitialResearchOrPlanJob(effectiveWi, {
      deepthinkBudget,
      deepthinkBudgetExplicit: metadata.research_budget_explicit === true,
      source: "plan",
      redTeamPlan: shouldUseRedTeamPlanForWorkItem(effectiveWi),
      routing: classifyResearchForRouting({ workItem: effectiveWi, source: "plan", live: true }),
    });

    console.log(`  ${C.cyan}WI#${effectiveWi.id}:${C.reset} ${initialJob.kind} job #${initialJob.job.id}`);
  }

  console.log(`\n  ${C.dim}Jobs queued. Run 'run' to start execution, or 'go' next time for one-shot.${C.reset}\n`);
}

// ═════════════════════════════════════════════════════════════════════════════
// SESSION DEPS — build the bundle that session-factories.js consumes
// ═════════════════════════════════════════════════════════════════════════════

function sessionBootDeps() {
  return {
    projectDir: PROJECT_DIR,
    NO_TUI,
    nonInteractive: NON_INTERACTIVE,
    AUTO_APPROVE,
    scopeMode: parseScopeMode(),
    DRY_RUN,
    RUN_WORK_ITEM_IDS: parseWorkItemIdsFlagFromArgv(),
    ask,
    log,
    cmdDashboard,
    getResolvedImageProtocol,
    getConcurrency,
    getStallTimeout,
    getAutoMergeConfig,
    maybeAnnounceAutoMergeSetting,
    ensureRepoSetupConfirmed,
    ensureGitReady,
    getTargetBranch,
    isReviewableWorkItem,
    classifyResearchForRouting,
    createInitialResearchOrPlanJob,
    shouldUseRedTeamPlanForWorkItem,
    processIterativeWrapUp,
    loadDisplayModule,
    loadSchedulerModule,
    loadWorkerModule,
    loadProviderModule,
    loadRunSessionModule,
    loadReviewSessionModule,
    loadAtlasModule,
    getGitWorkflowHelpers,
  };
}



async function createReviewSession() {
  return createReviewSessionImpl(sessionBootDeps());
}

async function createRunSessionDeps() {
  return createRunSessionDepsImpl(sessionBootDeps());
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: run — Start the scheduler + worker loop
// ═════════════════════════════════════════════════════════════════════════════


let coldIndexClearedForCliProcess = false;

function clearColdIndexFromCliFlagOnce() {
  if (!hasArgFlag("--cold-index")) return null;
  if (coldIndexClearedForCliProcess) return null;
  const result = clearColdIndex();
  coldIndexClearedForCliProcess = true;
  return result;
}

async function cmdRun() {
  clearColdIndexFromCliFlagOnce();
  const readiness = createStartupReadiness({ enabled: !!process.stdout?.isTTY });
  let sessionDeps;
  try {
    sessionDeps = await readiness.step("Run modules", () => createRunSessionDeps());
  } finally {
    readiness.finish();
  }
  const { RunSession, ...deps } = sessionDeps;
  return new RunSession(deps).run();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: go — plan + run in one shot
// ═════════════════════════════════════════════════════════════════════════════

async function cmdGo() {
  clearColdIndexFromCliFlagOnce();
  console.log(`\n  ${C.dim}Client: ${formatClientProvenance(resolveClientProvenance())}${C.reset}`);
  // Only queued work items without unfinished work get a new plan; one that
  // already has work (WI 170: requeued dev job 2176) is refreshed and run.
  const { toPlan: queued, skipped: queuedWithWork } = selectQueuedWorkItemsToPlan();
  reportQueuedWorkItemsWithWork(queuedWithWork);
  // Jobs parked on a person (a question, an approval) are work too: the run
  // screen is where they are answered, so `go` opens it rather than saying
  // there is nothing to do.
  const activeJobs = operationalRunJobs(listJobs(["queued", ...LOCK_HOLDING_JOB_STATUSES]));

  // In a live session `go` opens the session screen even with nothing queued:
  // a shared run stays open for work added or routed later. The run does its
  // own start-of-run merge and deploy-offer refresh.
  if (queued.length === 0 && activeJobs.length === 0 && sharedRunEligible({
    scoped: parseWorkItemIdsFlagFromArgv().length > 0, nonInteractive: NON_INTERACTIVE, dryRun: DRY_RUN,
    terminal: sharedRunTerminalAttached(),
  }) && pairingSessionLive()) {
    if (refuseIfSchedulerLive("go")) return;
    await cmdRun();
    return;
  }

  if (queued.length === 0 && activeJobs.length === 0) {
    const iterateResult = await processIterativeWrapUp({ reason: "go start" });
    if (iterateResult.rerun) {
      await cmdRun();
      return;
    }
    if (refuseIfSchedulerLive("go")) return;
    const helpers = await getGitWorkflowHelpers();
    const mergeOutcome = await withMergeLock(() => helpers.autoMergeCompletedWorkItems({ reason: "go start", mergeLockAlreadyHeld: true }));
    if (!mergeOutcome.acquired) {
      console.log(`\n  ${C.red}go refused:${C.reset} another merge is already in progress; retry when it finishes.\n`);
      noteGoWindow("reason", "go refused: another merge is already in progress", { projectDir: PROJECT_DIR });
      process.exitCode = 1;
      return;
    }
    const autoMergedNow = mergeOutcome.result;
    // Mirror of RunSession's wrap-up refresh: a boot-time supersede must
    // never destroy the deploy gate without re-offering from current state.
    try {
      await helpers.refreshPushOfferGate(autoMergedNow, { createdBy: "run_wrapup" });
    } catch { /* the deploy offer is best-effort */ }
    // Nothing to plan/run — but if there are reviewable work items, go to review
    const reviewable = listWorkItems(["complete"]).filter(isReviewableWorkItem);
    if (reviewable.length > 0) {
      console.log(`\n  ${C.bold}No active jobs — ${reviewable.length} work item(s) ready for review.${C.reset}\n`);
      await cmdReview();
      return;
    }
    if (autoMergedNow > 0) {
      await drainPostMergeAtlasWarmJobs({ projectDir: PROJECT_DIR });
      await helpers.offerPush(autoMergedNow);
      return;
    }
    await offerGitHubSetup({ localOnly: true });
    console.log(`\n  Nothing to do. Use 'add' to queue work items.\n`);
    noteGoWindow("reason", "nothing to do: no queued work items or active jobs", { projectDir: PROJECT_DIR });
    return;
  }

  // If queued items exist, create research+plan jobs — but only when the
  // run's startup dirty-tree guard will let it boot, so a blocked run leaves
  // the queue untouched.
  const planning = await planQueuedWorkItemsUnlessStartupBlocked(queued, {
    checkStartupDirtyTree: async () => {
      const helpers = await getGitWorkflowHelpers();
      const result = await helpers.checkStartupDirtyTreeAsync({ reason: "run start" });
      return resolveStartupDirtyTreeBlock(result, {
        projectDir: PROJECT_DIR,
        guardStartupDirtyTree: helpers.guardStartupDirtyTreeInWorker,
        nonInteractive: NON_INTERACTIVE,
      });
    },
    plan: (toPlan) => {
      console.log(`\n${C.bold}  Pipeline — ${toPlan.length} work item(s)${C.reset}\n`);
      for (const wi of toPlan) {
        console.log(`    ${C.bold}[WI#${wi.id}]${C.reset} ${wi.title.slice(0, 60)}`);
      }

      for (const wi of toPlan) {
        const effectiveWi = persistIterativeRedTeamPlanIfRequested(wi);
        updateWorkItemStatus(effectiveWi.id, "planning");
        const deepthinkBudget = getResearchBudget(effectiveWi);
        const metadata = parseWorkItemMetadata(effectiveWi);
        createInitialResearchOrPlanJob(effectiveWi, {
          deepthinkBudget,
          deepthinkBudgetExplicit: metadata.research_budget_explicit === true,
          source: "go",
          redTeamPlan: shouldUseRedTeamPlanForWorkItem(effectiveWi),
          routing: classifyResearchForRouting({ workItem: effectiveWi, source: "go", live: true }),
        });
      }
    },
  });
  if (planning.blocked) {
    recordStartupDirtyTreeBlock(planning.blocked, { reason: "run start", logEvent, log });
    console.log(`\n  ${C.yellow}Run blocked: ${planning.blocked.message}${C.reset}\n`);
    noteGoWindow("reason", `run blocked: ${planning.blocked.message}`, { projectDir: PROJECT_DIR });
    process.exitCode = planning.blocked.userExited ? 0 : 2;
    return;
  }

  // Now run everything
  await cmdRun();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: status
// ═════════════════════════════════════════════════════════════════════════════

async function cmdStatus() {
  return (await getStatusCommands()).status(process.argv.slice(3));
}

async function cmdHealth() {
  return (await getStatusCommands()).health();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: dashboard
// ═════════════════════════════════════════════════════════════════════════════

function cmdDashboard(highlightJobId = null, { workItemIds = [] } = {}) {
  const scopedIds = new Set(
    (Array.isArray(workItemIds) ? workItemIds : [])
      .map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  const inScope = (workItemId) => scopedIds.size === 0 || scopedIds.has(Number(workItemId));
  const workItems = listWorkItems().filter((wi) => inScope(wi.id));
  const allJobs = listJobs().filter((job) => inScope(job.work_item_id));
  // Read-only peer work is useful context in every view, including a scoped
  // one, so surface it regardless of the local work-item scope filter.
  const peerSnapshot = readPairingPeerSnapshot();
  const peersWithWork = (peerSnapshot?.peers || []).filter((peer) => (
    peer.work_items.length > 0 || peer.jobs.length > 0
  ));

  if (allJobs.length === 0 && peersWithWork.length === 0) {
    console.log(`\n  ${C.dim}No jobs. Use 'plan' or 'go' to create jobs.${C.reset}\n`);
    return;
  }

  const visibleJobs = reviewVisibleJobs(allJobs);
  const backgroundJobs = allJobs.filter(jobIsBackgroundAtlasWarm);
  const { total, failed, resolved, fraction } = computeJobProgressStats(visibleJobs);
  const blocked = visibleJobs.filter((j) => j.status === "blocked").length;

  // Progress bar
  const barWidth = 40;
  const filled = Math.round(fraction * barWidth);
  const bar = `${"#".repeat(filled)}${".".repeat(barWidth - filled)}`;

  console.log(`\n${C.dim}+${"---".repeat(21)}+${C.reset}`);
  if (allJobs.length > 0) {
    console.log(`${C.dim}|${C.reset} ${C.bold}Progress${C.reset}  ${C.green}${bar}${C.reset}  ${resolved}/${total} ${C.dim}(${failed} failed, ${blocked} blocked)${C.reset}`);
    console.log(`${C.dim}+${"---".repeat(21)}+${C.reset}`);
  }

  // Group jobs by work item
  const byWi = {};
  for (const j of visibleJobs) {
    const key = j.work_item_id;
    if (!byWi[key]) byWi[key] = [];
    byWi[key].push(j);
  }

  for (const [wiId, jobs] of Object.entries(byWi)) {
    const wi = workItems.find((w) => w.id === parseInt(wiId));
    const wiLabel = wi ? wi.title.slice(0, 45) : `WI#${wiId}`;
    const wiProgress = computeJobProgressStats(jobs);
    console.log(`${C.dim}|${C.reset} ${C.blue}${C.bold}WI#${wiId}${C.reset} ${wiLabel} ${C.dim}(${wiProgress.resolved}/${jobs.length})${C.reset}`);

    for (const j of jobs) {
      const isActive = j.id === highlightJobId;
      const icon = statusIcon(j.status, { kind: "job", colors: C });
      const effectiveModel = j.model_name || tierModelName(j.model_tier, {
        providerName: j.provider,
        jobType: j.job_type,
      });
      const tier = ` ${modelTierColor(j.model_tier, C)}[${effectiveModel}]${C.reset}`;
      const arrow = isActive ? ` ${C.yellow}${C.bold}<< ACTIVE${C.reset}` : "";
      console.log(`${C.dim}|${C.reset}   ${icon} #${j.id}${C.reset} ${j.job_type}: ${jobLabel(j.job_type, j.title).slice(0, 40)}${tier}${arrow}`);
    }
  }

  if (backgroundJobs.length > 0) {
    const background = computeJobProgressStats(backgroundJobs);
    const unfinished = background.total - background.resolved;
    const details = [];
    if (unfinished > 0) details.push(`${unfinished} still finishing`);
    if (background.failed > 0) details.push(`${background.failed} failed`);
    console.log(`${C.dim}|${C.reset} ${C.cyan}Context background${C.reset} ${C.dim}${background.resolved}/${background.total} done${details.length > 0 ? `, ${details.join(", ")}` : ""}${C.reset}`);
  }

  if (peersWithWork.length > 0) {
    console.log(`${C.dim}|${C.reset} ${C.magenta}${C.bold}Remote paired work · read-only${C.reset} ${C.dim}(never scheduled locally)${C.reset}`);
    for (const peer of peersWithWork) {
      for (const wi of peer.work_items) {
        console.log(`${C.dim}|${C.reset}   ${C.magenta}[${peer.label}]${C.reset} ${C.blue}WI#${wi.id}${C.reset} ${wi.status}: ${wi.title.slice(0, 45)}`);
      }
      for (const job of peer.jobs) {
        const wi = job.work_item_id ? ` WI#${job.work_item_id}` : "";
        console.log(`${C.dim}|${C.reset}     ${C.dim}job #${job.id}${wi} ${job.job_type}/${job.status}:${C.reset} ${job.title.slice(0, 38)}`);
      }
    }
  }

  console.log(`${C.dim}+${"---".repeat(21)}+${C.reset}\n`);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: review
// ═════════════════════════════════════════════════════════════════════════════

async function cmdReview() {
  if (refuseIfSchedulerLive("review")) return;
  return (await createReviewSession()).cmdReview();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: events
// ═════════════════════════════════════════════════════════════════════════════

async function cmdTimeline() {
  const { runTimelineCommand } = await loadReportCommandsModule();
  return runTimelineCommand(process.argv.slice(3));
}

async function cmdCost() {
  const { runCostCommand } = await loadReportCommandsModule();
  return runCostCommand(process.argv.slice(3));
}

async function cmdFanout() {
  const { runFanoutCommand } = await loadReportCommandsModule();
  return runFanoutCommand(process.argv.slice(3));
}

async function cmdSessions() {
  const { runSessionsCommand } = await loadReportCommandsModule();
  return runSessionsCommand(process.argv.slice(3));
}

function cmdEvents() {
  const args = process.argv.slice(3);
  const sessionOnly = args.includes("--session");
  const jobArg = args.find((arg) => !String(arg).startsWith("--"));
  let jobId = null;
  if (jobArg != null) {
    const normalizedJobArg = String(jobArg).trim();
    if (!/^\d+$/.test(normalizedJobArg)) {
      console.error(`events expects an optional numeric job id, got: ${jobArg}`);
      process.exitCode = 2;
      return;
    }
    jobId = Number.parseInt(normalizedJobArg, 10);
  }
  let events = jobId ? getEvents(jobId, 50) : getEvents(null, 50);
  if (sessionOnly) {
    events = events.filter((ev) => String(ev.event_type || "").startsWith("session_"));
  }

  if (events.length === 0) {
    console.log(`\n  No${sessionOnly ? " session" : ""} events${jobId ? ` for job #${jobId}` : ""}.\n`);
    return;
  }

  console.log(`\n  ${C.bold}${sessionOnly ? "Session Event Log" : "Event Log"}${C.reset} ${jobId ? `(job #${jobId})` : "(recent)"}\n`);

  // Reverse to show oldest first
  for (const ev of events.reverse()) {
    const time = ev.created_at.split("T")[1]?.slice(0, 8) || "";
    const jobRef = ev.job_id ? `#${ev.job_id}` : "";
    const wiRef = ev.work_item_id ? `WI#${ev.work_item_id}` : "";
    const ref = [wiRef, jobRef].filter(Boolean).join("/");
    console.log(`  ${C.dim}${time}${C.reset} ${C.cyan}${ev.event_type}${C.reset} ${ref ? `${C.dim}${ref}${C.reset} ` : ""}${ev.message || ""}`);
  }
  console.log();
}

async function cmdAudit() {
  const { runAuditCommand } = await loadAuditCommandModule();
  return runAuditCommand(process.argv.slice(3), {
    projectDir: PROJECT_DIR,
    targetBranch: getAdminTargetBranch(),
  });
}

async function cmdClear() {
  return (await getMaintenanceCommands()).clear();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: merge — Merge a completed WI branch into target branch
// ═════════════════════════════════════════════════════════════════════════════

function refuseIfSchedulerLive(commandName) {
  const message = getLiveSchedulerBlockMessage("main");
  if (!message) return false;
  console.log(`\n  ${C.red}${commandName} refused:${C.reset} ${message}\n`);
  noteGoWindow("reason", `${commandName} refused: ${message}`, { projectDir: PROJECT_DIR });
  process.exitCode = 1;
  return true;
}

async function cmdMerge() {
  const { wiArg: rawWiArg, assumeYes } = parseMergeCommandArgs(process.argv);
  const targetBranch = getAdminTargetBranch();
  const helpers = await getAdminGitWorkflowHelpers();

  if (!rawWiArg) {
    // Show all mergeable work items
    const mergeable = listWorkItems(["complete"]).filter(wi => wi.branch_name);
    if (mergeable.length === 0) {
      console.log(`\n  No completed work items with branches to merge.\n`);
      return;
    }

    console.log(`\n  ${C.bold}Mergeable Work Items:${C.reset}\n`);
    for (const wi of mergeable) {
      const jobs = listJobsByWorkItem(wi.id);
      const succeeded = jobs.filter(j => j.status === "succeeded").length;
      console.log(`  ${C.green}\u2713${C.reset} ${C.bold}WI#${wi.id}${C.reset} ${wi.title.slice(0, 50)}`);
      console.log(`    ${C.dim}Branch: ${wi.branch_name}  Jobs: ${succeeded}/${jobs.length}${C.reset}`);
    }
    console.log(`\n  ${C.dim}Usage: merge <wi_id> [--yes]${C.reset}\n`);
    return;
  }

  if (!/^(?:wi[:#-]?)?\d+$/i.test(rawWiArg)) {
    console.log(`\n  ${C.red}Invalid work item id:${C.reset} ${rawWiArg}\n  ${C.dim}Usage: merge <wi_id>${C.reset}\n`);
    process.exitCode = 2;
    return;
  }

  if (refuseIfSchedulerLive("merge")) return;

  const wiIdArg = Number.parseInt(rawWiArg.replace(/^wi[:#-]?/i, ""), 10);
  const wi = getWorkItem(wiIdArg);
  if (!wi) {
    console.log(`\n  ${C.red}Work item #${wiIdArg} not found.${C.reset}\n`);
    process.exitCode = 2;
    return;
  }
  if (wi.merge_state === "merged") {
    console.log(`\n  ${C.yellow}WI#${wiIdArg} is already marked merged.${C.reset}\n`);
    process.exitCode = 1;
    return;
  }
  if (!wi.branch_name) {
    console.log(`\n  ${C.yellow}WI#${wiIdArg} has no branch to merge.${C.reset}\n`);
    process.exitCode = 2;
    return;
  }
  if (wi.status !== "complete") {
    console.log(`\n  ${C.yellow}WI#${wiIdArg} is ${wi.status}; only complete work items can be merged.${C.reset}`);
    console.log(`  ${C.dim}Run review/status first, or let the scheduler finish the work item.${C.reset}\n`);
    process.exitCode = 1;
    return;
  }

  // `merge` is an operator/admin command (Bossy calls this path directly),
  // not an agent dispatch. Keep it on the direct Git workflow so MCP/native
  // daemon heartbeat readiness cannot block approval or merge execution.
  const confirmed = await confirmManualMerge({
    wi,
    targetBranch,
    jobs: listJobsByWorkItem(wi.id),
    assumeYes,
    gitDiffStat: (base, branch) => helpers.gitDiffStat(base, branch, PROJECT_DIR),
    ask,
    C,
  });
  if (!confirmed.ok) {
    if (confirmed.exitCode) process.exitCode = confirmed.exitCode;
    return;
  }

  const mergeOutcome = await withMergeLock(async () => {
    const lockedWi = getWorkItem(wi.id);
    if (!lockedWi) {
      return { ok: false, reason: "no_such_wi", message: "Work item no longer exists" };
    }
    if (lockedWi.merge_state === "merged") {
      return { ok: true, alreadyMerged: true, branchName: lockedWi.branch_name || wi.branch_name };
    }
    if (!lockedWi.branch_name) {
      markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics({ reason: "branch_missing", message: "Work-item branch is no longer available" }, { targetBranch }));
      return { ok: false, reason: "branch_missing", message: "Work-item branch is no longer available" };
    }
    // The operator confirmed the merge prompt above — honor it past a
    // recorded deterministic conflict, matching ReviewSession's approve paths.
    const result = await helpers.gitMergeToTargetAsync(lockedWi.branch_name, PROJECT_DIR, {
      wiId: wi.id,
      retryDeterministicConflict: true,
      mergeLockAlreadyHeld: true,
    });
    if (result.ok) setMergeState(wi.id, "merged");
    else if (result.reviewStale) {
      // The merge review covered an earlier branch commit. Nothing failed:
      // ask for review of the current commit, as the auto-merge pass does.
      const reviewHold = holdForCurrentMergeVerificationReview(wi.id, result.branchHead);
      if (reviewHold) return { ...result, reviewHold, branchName: lockedWi.branch_name };
      markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics(result, { targetBranch }));
    } else if (!result.deferred) markWorkItemMergeFailed(wi.id, mergeFailureDiagnostics(result, { targetBranch }));
    return { ...result, branchName: lockedWi.branch_name };
  });
  if (!mergeOutcome.acquired) {
    console.log(`\n  ${C.red}merge refused:${C.reset} another merge is already in progress; retry when it finishes.\n`);
    process.exitCode = 1;
    return;
  }
  const result = mergeOutcome.result;
  let mergedOrPreviouslyMerged = false;
  if (result.alreadyMerged) {
    const mergedWi = getWorkItem(wi.id) || wi;
    const cleanupOk = helpers.cleanupWiBranch(mergedWi);
    mergedOrPreviouslyMerged = true;
    console.log(`\n  ${C.green}\u2713 Already merged${C.reset}${cleanupOk ? "" : ` ${C.yellow}(branch cleanup failed)${C.reset}`}\n`);
  } else if (result.ok) {
    // Record the merge
    const mergeHash = result.mergeHash || "(unknown)";
    const mergedBranch = result.branchName || wi.branch_name;
    logEvent({
      work_item_id: wi.id,
      event_type: EVENT_TYPES.WORK_ITEM_MERGED,
      actor_type: EVENT_ACTORS.HUMAN,
      message: `Merged ${mergedBranch} into ${targetBranch} at ${mergeHash}`,
      event_json: JSON.stringify({ branch: mergedBranch, merge_hash: mergeHash, target_branch: targetBranch }),
    });

    // Clean up worktree + branch
    const cleanupOk = helpers.cleanupWiBranch(getWorkItem(wi.id) || wi, { expectedWork: result.mergedWork || null });
    mergedOrPreviouslyMerged = true;

    console.log(`\n  ${C.green}\u2713 ${result.message}${C.reset} (${mergeHash.slice(0, 8)})`);
    console.log(cleanupOk
      ? `  ${C.dim}Branch and worktree cleaned up.${C.reset}\n`
      : `  ${C.yellow}Branch cleanup failed; branch metadata was kept for retry.${C.reset}\n`);
  } else if (result.reviewHold) {
    console.log(`\n  ${C.yellow}! ${result.message}${C.reset}`);
    console.log(`  ${C.dim}Nothing was merged. The merge waits for review of the current commit${result.reviewHold.gate_job_id ? ` (gate #${result.reviewHold.gate_job_id})` : ""}.${C.reset}\n`);
    process.exitCode = 2;
  } else if (result.deferred) {
    console.log(`\n  ${C.yellow}! ${result.message}${C.reset}`);
    // Only an upstream deferral names blockers; other reasons (acceptance,
    // dependency install, shared trunk) carry their own next step in the message.
    console.log(result.blockers?.length
      ? `  ${C.dim}Merge the upstream work item first, then retry this merge.${C.reset}\n`
      : "");
    // Nothing merged: needs operator action, like the other refusals above.
    process.exitCode = 2;
  } else {
    console.log(`\n  ${C.red}\u2717 ${result.message}${C.reset}`);
    // A parked conflict's message names the files and the next action.
    if (!result.deterministicConflict) console.log(`  ${C.dim}Resolve conflicts manually, then run: git merge --continue${C.reset}`);
    console.log("");
    process.exitCode = 1;
  }

  if (mergedOrPreviouslyMerged) {
    const atlasCloseout = await drainPostMergeAtlasWarmJobs({
      projectDir: PROJECT_DIR,
      onStatus: (message) => console.log(`  ${C.dim}${message}${C.reset}`),
    });
    if (atlasCloseout.remaining > 0) {
      console.log(`  ${C.yellow}${atlasCloseout.remaining} post-merge ATLAS job(s) remain queued for the next scheduler run.${C.reset}`);
    }
    try {
      await helpers.refreshPushOfferGate(1, { createdBy: "manual_merge" });
    } catch (err) {
      console.log(`  ${C.yellow}Push offer refresh failed: ${err?.message || err}${C.reset}`);
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: deploy — Push merged work to the remote
// ═════════════════════════════════════════════════════════════════════════════

// Merged work waits here until the operator asks for it: wrap-up names the
// command instead of prompting after every work item.
async function cmdDeploy() {
  const rest = process.argv.slice(3);
  const helpers = await getGitWorkflowHelpers();
  const result = await helpers.runDeploy({
    showDiff: rest.includes("--diff"),
    assumeYes: rest.includes("--yes") || rest.includes("-y"),
  });
  if (!result.pushed && !["declined", "nothing_to_push", "confirmation_required", "shared_trunk_automatic_publication", "no_remote"].includes(result.reason)) {
    process.exitCode = 1;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: prune — Clean up orphaned worktrees
// ═════════════════════════════════════════════════════════════════════════════

async function cmdPrune() {
  return (await getMaintenanceCommands()).prune(process.argv);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: purge — Delete all unmerged posse branches + worktrees, reset DB
// ═════════════════════════════════════════════════════════════════════════════

async function cmdPurge() {
  return (await getMaintenanceCommands()).purge();
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: cleanup — Triage leftover posse artifacts
// ═════════════════════════════════════════════════════════════════════════════

async function cmdCleanup() {
  return (await getMaintenanceCommands()).cleanup(process.argv);
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: calls — Agent call performance stats
// ═════════════════════════════════════════════════════════════════════════════

async function cmdCalls() {
  const { cmdCalls: cmdCallsImpl } = await loadDiagnosticCommandsModule();
  return cmdCallsImpl({ tierModelName });
}

async function cmdPrompts() {
  const { cmdPrompts: cmdPromptsImpl } = await loadDiagnosticCommandsModule();
  return cmdPromptsImpl();
}

async function cmdReplay() {
  const { cmdReplay: cmdReplayImpl } = await loadDiagnosticCommandsModule();
  return cmdReplayImpl();
}

async function cmdUsage() {
  const { cmdUsage: cmdUsageImpl } = await loadDiagnosticCommandsModule();
  return cmdUsageImpl({ projectDir: PROJECT_DIR, loadProviderModule });
}

async function cmdAtlasSmoke() {
  const { cmdAtlasSmoke: cmdAtlasSmokeImpl } = await loadDiagnosticCommandsModule();
  return cmdAtlasSmokeImpl({ projectDir: PROJECT_DIR });
}

async function cmdSharedTrunkSmoke() {
  const { cmdSharedTrunkSmoke: cmdSharedTrunkSmokeImpl } = await loadDiagnosticCommandsModule();
  return cmdSharedTrunkSmokeImpl();
}

async function cmdSharedTrunk() {
  const { runSharedTrunkCommand } = await loadSharedTrunkCommandModule();
  return runSharedTrunkCommand(process.argv.slice(3), { projectDir: PROJECT_DIR });
}

async function cmdPairingPreflight() {
  const { cmdPairingPreflight: cmdPairingPreflightImpl } = await loadPairingPreflightCommandModule();
  return cmdPairingPreflightImpl({ projectDir: PROJECT_DIR });
}

async function cmdPair() {
  return cmdServe();
}

async function cmdSession() {
  return cmdServe();
}

async function cmdUnpair() {
  const { runUnpairCommand } = await loadPairCommandModule();
  return runUnpairCommand(process.argv.slice(3), { projectDir: PROJECT_DIR, C });
}

async function cmdAtlas() {
  const { cmdAtlas: cmdAtlasImpl } = await loadDiagnosticCommandsModule();
  return cmdAtlasImpl({ projectDir: PROJECT_DIR });
}

async function cmdAtlasV2() {
  const { cmdAtlasV2: cmdAtlasV2Impl } = await loadDiagnosticCommandsModule();
  return cmdAtlasV2Impl({ projectDir: PROJECT_DIR });
}

async function cmdCodexModels() {
  const { cmdCodexModels: cmdCodexModelsImpl } = await loadDiagnosticCommandsModule();
  return cmdCodexModelsImpl({ projectDir: PROJECT_DIR });
}

async function cmdLocalModels() {
  const { runLocalModelsCommand } = await loadLocalModelsCommandModule();
  return runLocalModelsCommand(process.argv.slice(3));
}

async function cmdMcpStatus() {
  const { cmdMcpStatus: cmdMcpStatusImpl } = await loadDiagnosticCommandsModule();
  return cmdMcpStatusImpl({ projectDir: PROJECT_DIR, loadAtlasModule });
}

async function cmdWindowsEvents() {
  const { cmdWindowsEvents: cmdWindowsEventsImpl } = await loadDiagnosticCommandsModule();
  return cmdWindowsEventsImpl();
}

async function cmdAdminWorktrees() {
  const { cmdAdminWorktrees: cmdAdminWorktreesImpl } = await loadAdminWorktreesModule();
  return cmdAdminWorktreesImpl(PROJECT_DIR);
}

async function cmdDoctor() {
  const { cmdDoctor: cmdDoctorImpl } = await loadDoctorCommandModule();
  return cmdDoctorImpl({ projectDir: PROJECT_DIR });
}

async function cmdUpdate() {
  const { cmdUpdate: cmdUpdateImpl } = await loadUpdateCommandModule();
  return cmdUpdateImpl({ projectDir: PROJECT_DIR });
}

async function maybeWarnPosseUpdateAvailable(commandPolicy) {
  const commandName = commandPolicy?.name || "";
  if (!commandPolicy?.known || ["help", "run", "go", "update"].includes(commandName) || process.argv.includes("--json")) return;
  try {
    const {
      checkPosseUpdateAvailabilityCached,
      formatPosseUpdateAvailableWarning,
    } = await loadUpdateCommandModule();
    const check = await checkPosseUpdateAvailabilityCached();
    if (!check?.available) return;
    console.warn(`\n  ${C.yellow}${formatPosseUpdateAvailableWarning(check)}${C.reset}\n`);
  } catch {
    // Update checks are advisory only; boot should never fail because the
    // network, git remote, or install checkout is unavailable.
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// COMMAND: admin — Admin dashboard for stats, reports, and settings
// ═════════════════════════════════════════════════════════════════════════════

async function cmdAdmin() {
  const { ensureRemoteCatalogLoaded } = await import("../../providers/functions/model-catalog-store.js");
  await ensureRemoteCatalogLoaded();
  const adminArgs = getCommandPositionalArgs(process.argv.slice(3));
  const adminAction = adminArgs[0]?.toLowerCase();
  const adminArg1 = adminArgs[1];
  const adminArg2 = adminArgs[2];

  if (hasArgFlag("--json")) {
    const { runAdminJsonCommand } = await loadAdminContractCommandModule();
    const jsonOptions = { projectDir: PROJECT_DIR };
    if (hasArgFlag("--stdin-value")) {
      jsonOptions.stdinValueFD = 0;
    }
    if (adminAction === "settings" && adminArg1?.toLowerCase() === "set") {
      runAdminJsonCommand("set", adminArgs.slice(2), jsonOptions);
    } else {
      runAdminJsonCommand(adminAction, adminArgs.slice(1), jsonOptions);
    }
    return;
  }

  _adminTuiModulePromise ||= import("../../ui/classes/admin/AdminTUI.js");
  _adminSettingsModulePromise ||= import("../../ui/classes/admin/settings-controller.js");
  _adminCatalogModulePromise ||= import("../../settings/functions/admin-catalog.js");
  const [
    { AdminTUI },
    { validateAdminSettingValue },
    { HIDDEN_SETTING_KEYS },
  ] = await Promise.all([
    _adminTuiModulePromise,
    _adminSettingsModulePromise,
    _adminCatalogModulePromise,
  ]);
  const ensureAdminPromptBundle = async () => {
    await loadRemotePromptBundle();
  };
  const printAdminUsage = () => {
    console.log("\n  Usage: posse admin [init|snapshot|worktrees|memory|provider-pause|settings|list|get <key>|set <key> <value>|clear <key>|tui]\n");
  };
  const setAdminSettingFromArgs = (key, value, usageLabel = "admin set", extraArgs = []) => {
    if (!key || typeof value === "undefined") {
      console.log(`\n  Usage: posse ${usageLabel} <setting_key> <value>\n`);
      process.exitCode = 2;
      return;
    }
    if (extraArgs.length > 0) {
      console.log(`\n  ${C.red}Unexpected extra argument:${C.reset} ${extraArgs[0]}`);
      console.log(`  Usage: posse ${usageLabel} <setting_key> <value>\n`);
      process.exitCode = 2;
      return;
    }
    const validated = validateAdminSettingValue(key, value);
    if (!validated.ok) {
      console.log(`\n  ${C.red}Invalid setting:${C.reset} ${validated.error}\n`);
      process.exitCode = 2;
      return;
    }
    const storageKey = validated.storageKey || key;
    setSetting(storageKey, validated.value, { projectDir: PROJECT_DIR });
    const displayValue = HIDDEN_SETTING_KEYS.has(storageKey) ? "[hidden]" : validated.value;
    console.log(`Updated ${storageKey}=${displayValue}`);
  };

  const renderProviderCliInitEntry = (entry) => {
    const name = String(entry.provider || "provider").padEnd(6);
    if (entry.status === "updated" || entry.status === "would_update") {
      const verb = entry.status === "would_update" ? "would set" : "set";
      console.log(`  ${C.green}${name}${C.reset} ${verb} ${entry.settingKey}=${entry.selected}`);
      return;
    }
    if (entry.status === "kept") {
      const source = entry.current ? entry.current : entry.selected;
      console.log(`  ${C.green}${name}${C.reset} ready ${C.dim}${source}${C.reset}`);
      return;
    }
    console.log(`  ${C.yellow}${name}${C.reset} not found ${C.dim}${entry.reason || "no executable candidate found"}${C.reset}`);
  };

  if (adminAction === "init") {
    const dryRun = hasArgFlag("--dry-run");
    const force = hasArgFlag("--force");
    const nonInteractive = hasArgFlag("--non-interactive") || !process.stdout?.isTTY;
    const providerClisOnly = hasArgFlag("--provider-clis-only");

    console.log(`\n${C.bold}Posse admin init${C.reset}`);
    if (providerClisOnly) {
      console.log(`  ${C.dim}Provider CLI detection only; repository setup skipped.${C.reset}`);
    } else if (nonInteractive) {
      console.log(`  ${C.dim}Non-interactive mode: prompt-free repo repair only.${C.reset}`);
    }
    if (!providerClisOnly) {
      const repoReady = await ensureRepoSetupConfirmed();
      if (!repoReady) {
        process.exitCode = 2;
        return;
      }
    }

    const { initializeProviderCliSettings } = await loadProviderCliInitModule();
    const report = initializeProviderCliSettings({ force, dryRun });
    console.log(`\n${C.bold}Provider CLIs${C.reset}`);
    for (const entry of report.entries) renderProviderCliInitEntry(entry);
    console.log("");
    return;
  }
  if (adminAction === "settings") {
    const settingsAction = adminArg1?.toLowerCase();
    if (settingsAction === "set") {
      setAdminSettingFromArgs(adminArg2, adminArgs[3], "admin settings set", adminArgs.slice(4));
      return;
    }
    if (settingsAction) {
      console.log(`\n  ${C.red}Unknown admin settings action:${C.reset} ${adminArg1}`);
      console.log("  Usage: posse admin settings [set <setting_key> <value>]\n");
      process.exitCode = 2;
      return;
    }
    await ensureAdminPromptBundle();
    const admin = new AdminTUI({ projectDir: PROJECT_DIR });
    console.log(admin.renderSettingsSnapshot());
    return;
  }

  if (adminAction === "get") {
    if (!adminArg1) {
      console.log("\n  Usage: posse admin get <setting_key>\n");
      process.exitCode = 2;
      return;
    }
    const key = String(adminArg1 || "").trim();
    if (HIDDEN_SETTING_KEYS.has(key)) {
      console.log(`\n  ${C.red}Hidden setting:${C.reset} ${key} is not available through admin get.\n`);
      process.exitCode = 2;
      return;
    }
    const value = getSetting(key, { projectDir: PROJECT_DIR });
    console.log(value == null ? `${key} is not set` : `${key}=${value}`);
    return;
  }

  if (adminAction === "set") {
    setAdminSettingFromArgs(adminArg1, adminArg2, "admin set", adminArgs.slice(3));
    return;
  }

  if (adminAction === "clear" || adminAction === "unset") {
    if (!adminArg1 || adminArgs.length !== 2) {
      console.log("\n  Usage: posse admin clear <setting_key>\n");
      process.exitCode = 2;
      return;
    }
    const { runAdminHumanClearCommand } = await loadAdminContractCommandModule();
    runAdminHumanClearCommand(adminArg1, { projectDir: PROJECT_DIR });
    return;
  }

  if (adminAction === "list") {
    const rows = listSettings({ projectDir: PROJECT_DIR }).filter((row) => !HIDDEN_SETTING_KEYS.has(row.setting_key));
    if (rows.length === 0) {
      console.log("No admin settings stored in DB");
      return;
    }
    for (const row of rows) {
      console.log(`${row.setting_key}=${row.setting_value}`);
    }
    return;
  }

  if (adminAction === "snapshot") {
    await ensureAdminPromptBundle();
    const admin = new AdminTUI({ projectDir: PROJECT_DIR });
    console.log(admin.renderSnapshot({ reason: "snapshot requested" }));
    return;
  }

  if (adminAction === "worktrees") {
    await cmdAdminWorktrees();
    return;
  }

  if (adminAction === "provider-pause" || adminAction === "provider-pauses") {
    const { runProviderPauseAdminCommand } = await loadAdminProviderPauseModule();
    if (!runProviderPauseAdminCommand(adminArgs.slice(1), { C })) process.exitCode = 2;
    return;
  }

  if (adminAction === "memory") {
    const { runMemoryAdminCommand } = await loadMemoryCommandsModule();
    const ok = await runMemoryAdminCommand(adminArgs.slice(1), { cwd: PROJECT_DIR, C });
    if (!ok) process.exitCode = 2;
    return;
  }

  if (adminAction && adminAction !== "tui") {
    printAdminUsage();
    process.exitCode = 2;
    return;
  }

  if (NO_TUI) {
    await ensureAdminPromptBundle();
    const admin = new AdminTUI({ projectDir: PROJECT_DIR });
    console.log(admin.renderSnapshot({ reason: "--no-tui was requested" }));
    return;
  }
  await ensureAdminPromptBundle();
  const admin = new AdminTUI({ projectDir: PROJECT_DIR });
  try {
    await admin.run();
  } catch (err) {
    console.log(admin.renderSnapshot({ reason: `interactive admin failed to start: ${err.message}` }));
  }
}

async function cmdServe() {
  const { runServeCommand } = await loadServeCommandModule();
  return runServeCommand(process.argv.slice(3), { projectDir: PROJECT_DIR, C });
}

async function cmdJobVerdict() {
  const { runJobVerdictCommand } = await import("./job-verdict-command.js");
  const result = await runJobVerdictCommand(process.argv.slice(3), { projectDir: PROJECT_DIR });
  if (result.ok) console.log(`Job verdict ${result.pending ? "reserved for the live run" : "applied"}.`);
  else {
    console.error(result.message || result.reason || "Could not apply the job verdict.");
    process.exitCode = result.exitCode || 1;
  }
  return result;
}

async function cmdGate() {
  const { runGateCommand } = await loadGateCommandModule();
  const result = await runGateCommand(process.argv.slice(3), { projectDir: PROJECT_DIR });
  if (result.ok && result.subcommand === "show") {
    console.log(`\n${result.lines.join("\n")}\n`);
    return result;
  }
  if (result.ok) {
    const wiLabel = result.work_item_id ? ` for WI#${result.work_item_id}` : "";
    if (result.pending) {
      console.log(`\n  ${C.cyan}Gate job #${result.job_id}${wiLabel}: ${result.message || "answer reserved for the active run."}${C.reset}\n`);
      return result;
    }
    const feedbackLabel = result.feedback ? " with feedback" : "";
    const answerLabel = result.answer_text != null ? "your answer" : result.action;
    console.log(`\n  ${C.green}Resolved gate job #${result.job_id}${wiLabel} with ${answerLabel}${feedbackLabel}.${C.reset}\n`);
    if (result.queued_without_run?.length > 0) {
      const queued = result.queued_without_run.map((id) => `#${id}`).join(", ");
      console.log(`  ${C.yellow}No Posse run is active: queued ${queued}${wiLabel} — run \`posse go\` to continue.${C.reset}\n`);
    }
    return result;
  }
  if (result.reason === "usage") {
    printCommandUsage("gate");
  } else if (result.reason === "answer_required") {
    console.error(`\n  ${C.red}Gate job #${result.job_id} has no choices; it takes a free-text answer.${C.reset}`);
    console.error(`  ${C.dim}posse gate answer ${result.job_id} --text "your answer"   (posse gate show ${result.job_id} prints the question)${C.reset}\n`);
  } else if (result.reason === "invalid_action") {
    const choices = result.choices?.length ? result.choices.join(", ") : "none";
    console.error(`\n  ${C.red}Action is not valid for gate job #${result.job_id}.${C.reset}`);
    console.error(`  ${C.dim}Allowed actions: ${choices}${C.reset}\n`);
  } else {
    console.error(`\n  ${C.red}Could not resolve gate${result.job_id ? ` job #${result.job_id}` : ""}: ${result.message || result.reason}.${C.reset}\n`);
  }
  process.exitCode = result.exitCode || 1;
  return result;
}

// ═════════════════════════════════════════════════════════════════════════════
// MAIN
// ═════════════════════════════════════════════════════════════════════════════

// Per-command --help, intercepted in main() before init/dispatch so that
// `posse <command> --help` prints usage instead of executing the command
// (previously `posse run --help` booted the scheduler).
function helpFlagRequested() {
  const args = process.argv.slice(3);
  return args.includes("--help") || args.includes("-h");
}

export async function main() {
  const command = normalizeCommandName((!COMMAND && ITERATE_FLAG) ? "add" : COMMAND);
  if (rejectUnknownFlags()) return;
  try {
    parseScopeMode();
    parseWorkItemIdsFlagFromArgv();
    // Before `posse add` prompts for a description a bad value would discard.
    parseModeFlagFromArgv();
    parseTierFlagFromArgv();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const baseCommandPolicy = getCommandBootstrapPolicy(command);
  let pairSubcommand = "";
  if (REMOTE_ACCESS_COMMANDS.includes(command)) {
    const pairArgs = sessionArgumentsForServe(process.argv.slice(3));
    for (let index = 0; index < pairArgs.length; index += 1) {
      const arg = String(pairArgs[index] || "");
      if (["--remote", "--branch", "--merge-mode", "--deploy-mode"].includes(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      pairSubcommand = arg.toLowerCase();
      break;
    }
    // A GIT_SSH_COMMAND inherited from the launching environment outranks the
    // per-session core.sshCommand in git's own precedence, so it silently
    // replaces the session's deploy key and every session git operation (the
    // branch probe, shared-trunk sync, and publish) fails "Repository not
    // found". Posse drives session SSH through core.sshCommand alone, so an
    // inherited GIT_SSH_COMMAND is never wanted; drop it for the whole session
    // process before any git runs. A session clone that needs a custom SSH
    // program still gets it through the repository's core.sshCommand.
    if (process.env.GIT_SSH_COMMAND != null) {
      delete process.env.GIT_SSH_COMMAND;
    }
  }
  const commandPolicy = REMOTE_ACCESS_COMMANDS.includes(command)
    ? { ...baseCommandPolicy, requiresNativeGit:
      !["", "host", "leave", "close", "status", "admit", "members", "pending", "kick", "lease", "invite", "scope", "policy", "hold", "resume", "auto"].includes(pairSubcommand) }
    : baseCommandPolicy;
  const informationalOnly = commandPolicy.readOnly === true || helpFlagRequested();
  // Report and polling commands may write the dated operational log, but they
  // do not own a scheduler lifecycle and must not create logs/runs sessions.
  configureRunTelemetry({ enabled: !informationalOnly });
  configureModelCatalogRuntimeWarnings({ enabled: !informationalOnly });
  if (!isHelpCommand(command) && commandPolicy.known && helpFlagRequested()) {
    await printCommandHelp(command, { projectDir: PROJECT_DIR, cmdDoctor, cmdUpdate });
    return;
  }
  if (isHelpCommand(command)) {
    await printGlobalHelp(PROJECT_DIR);
    return;
  }
  if (!commandPolicy.known) {
    await dispatchResolvedCommand(command);
    return;
  }
  const commandArgs = process.argv.slice(3);
  const initializesProject = commandInitializesProject(command, getCommandPositionalArgs(commandArgs), commandArgs);
  // A join bootstraps its database here; the pairing domain then creates an
  // empty Git checkout and fetches the host's history after admission.
  if (!initializesProject && !sessionJoinRequest()
      && !isPosseProjectInitialized(PROJECT_DIR)) {
    // Refusing must not leave runtime state behind: exit teardown would
    // otherwise open a .posse/logs/runs telemetry directory here.
    configureRunTelemetry({ enabled: false });
    console.error(`\n${C.red}${uninitializedProjectMessage(PROJECT_DIR)}${C.reset}\n`);
    noteGoWindow("reason", uninitializedProjectMessage(PROJECT_DIR), { projectDir: PROJECT_DIR });
    process.exitCode = 1;
    return;
  }
  const runBootPanelOwnsReadiness = commandPolicy.name === "run" || commandPolicy.name === "go";
  await init({
    requireWritableArtifacts: commandPolicy.requiresWritableArtifacts,
    allowGitInit: initializesProject,
    refreshStartupContext: commandPolicy.refreshContextAfter,
    showReadiness: !runBootPanelOwnsReadiness
      && (commandPolicy.requiresProvider || commandPolicy.requiresNativeGit || commandPolicy.refreshContextAfter),
    // Only provider/scheduler dispatch owns native-daemon readiness. Read-only
    // and operator/admin commands (including Bossy status + merge) must remain
    // usable when agent MCP/native heartbeat infrastructure is unavailable.
    ensureNativeGit: commandPolicy.requiresProvider || commandPolicy.requiresNativeGit,
    // Any command that cannot proceed without Git must reconcile the exact
    // issued artifact before minting route grants. Otherwise a release move
    // can reject the staged handle before run boot reaches its broader native
    // artifact refresh, and maintenance commands never reach one at all.
    refreshNativeGit: commandPolicy.requiresNativeGit,
  });
  // The session console gave up on the window this go runs in and started its
  // own: stop here, with the reason on screen, rather than run a second one.
  const launchRevoked = ownerLaunchRevoked();
  if (launchRevoked) {
    console.error(`\n  ${C.yellow}posse go is not starting in this window:${C.reset} ${launchRevoked}. Close this window.\n`);
    noteGoWindow("reason", launchRevoked, { projectDir: PROJECT_DIR });
    process.exitCode = 1;
    return;
  }
  // A killed pairing host cannot integrate through the credential-free relay.
  // The next invocation in the owning clone that would start new work resumes
  // its durable close/publish journal first. Reads, reports, and operator
  // configuration skip recovery: a poll in a clone whose session owner stopped
  // (or whose relay heartbeat lapsed) must not close the session underneath
  // the operator, and must not be refused while a deliberate close drains.
  if (!isHelpCommand(command) && commandResumesInterruptedPairing(command, pairSubcommand)) {
    const { recoverInterruptedPairing } = await loadPairCommandModule();
    const recovery = await recoverInterruptedPairing(PROJECT_DIR, { C });
    // Session commands that resolve a ready integration, or refuse to start
    // with their own explanation of it, would only repeat this warning. A
    // recovery that failed still reports its cause.
    const sessionReportsPending = recovery.reported === true
      || (recovery.code === "pairing_integration_required"
        && REMOTE_ACCESS_COMMANDS.includes(command)
        && (["", "host", "join", "integrate", "abandon-integration"].includes(pairSubcommand)
          || /^[a-z0-9]{5}-[a-z0-9]{5}$/u.test(pairSubcommand)
          || pairSubcommand.startsWith("posse://")));
    if (recovery.attempted && !recovery.ok) {
      if (!sessionReportsPending) {
        console.error(`  ${C.yellow}Pairing recovery remains pending:${C.reset} ${recovery.message}`);
      }
      if (!commandPolicy.readOnly && ![...REMOTE_ACCESS_COMMANDS, "unpair"].includes(commandPolicy.name)) {
        throw Object.assign(new Error("Resolve the pending pairing recovery before starting new work"), {
          code: recovery.code || "pairing_recovery_pending",
        });
      }
    }
  }
  // For a go the session console opened in its own window: startup is through,
  // so an exit from here on is the run's own and is never rerun in the console.
  noteGoWindow("booted", "1", { projectDir: PROJECT_DIR });
  await maybeWarnPosseUpdateAvailable(commandPolicy);

  if (isHelpCommand(command)) {
    await printGlobalHelp(PROJECT_DIR);
    return;
  }

  return dispatchResolvedCommand(command);
}

async function dispatchResolvedCommand(command) {
  const cmdNativeBinaries = async () => (await loadNativeBinariesCommandModule()).cmdNativeBinaries();
  const { handled, result } = await dispatchCommand(command, {
    add: cmdAdd,
    queue: cmdQueue,
    plan: cmdPlan,
    run: cmdRun,
    go: cmdGo,
    status: cmdStatus,
    serve: cmdServe,
    health: cmdHealth,
    dashboard: cmdDashboard,
    doctor: cmdDoctor,
    update: cmdUpdate,
    review: cmdReview,
    budget: async () => {
      const { runBudgetCommand } = await import("./budget-command.js");
      const result = runBudgetCommand(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      return result;
    },
    acceptance: async () => {
      const { runAcceptanceCommand } = await import("./acceptance-command.js");
      const result = runAcceptanceCommand(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      return result;
    },
    gate: cmdGate,
    job: cmdJobVerdict,
    inject: cmdInject,
    ask: cmdAsk,
    image: cmdImage,
    events: cmdEvents,
    timeline: cmdTimeline,
    sessions: cmdSessions,
    cost: cmdCost,
    fanout: cmdFanout,
    audit: cmdAudit,
    calls: cmdCalls,
    prompts: cmdPrompts,
    replay: cmdReplay,
    usage: cmdUsage,
    "atlas-smoke": cmdAtlasSmoke,
    "shared-trunk-smoke": cmdSharedTrunkSmoke,
    "shared-trunk": cmdSharedTrunk,
    "pairing-preflight": cmdPairingPreflight,
    "shared-trunk-preflight": cmdPairingPreflight,
    pair: cmdPair,
    session: cmdSession,
    unpair: cmdUnpair,
    atlas: cmdAtlas,
    "atlas-v2": cmdAtlasV2,
    "mcp-status": cmdMcpStatus,
    "codex-models": cmdCodexModels,
    "local-models": cmdLocalModels,
    "native-binaries": cmdNativeBinaries,
    "windows-events": cmdWindowsEvents,
    admin: cmdAdmin,
    merge: cmdMerge,
    deploy: cmdDeploy,
    prune: cmdPrune,
    purge: cmdPurge,
    cleanup: cmdCleanup,
    clear: cmdClear,
  });
  if (!handled) {
    console.log(`\n  Unknown command: ${command}\n  Run with no arguments for help.\n`);
    process.exitCode = 2;
  }

  if (handled && shouldRefreshContextAfterCommand(command)) {
    await refreshProjectContextAsync(PROJECT_DIR, { writeDigest: true });
  }
  return result;
}

export function runOrchestratorCli() {
  let fatal = false;
  return main()
    .catch((err) => {
      fatal = true;
      console.error(`\n${C.red}Fatal: ${err.message}${C.reset}`);
      noteGoWindow("reason", `Fatal: ${err.message}`, { projectDir: PROJECT_DIR });
      process.exitCode = 1;
    })
    .finally(async () => {
      try { await daemonSupervisor.shutdownAll(); } catch { /* teardown is best effort */ }
      try { await persistentMcpOwner.close({ force: true }); } catch { /* teardown is best effort */ }
      try { await nativeBinaries.disposeAll(); } catch { /* teardown is best effort */ }
      flushEventsNow();
      closeLog();
      closeObservationLog();
      closePromptLog();
      closeDb();
      // A slow pipe can still have pending writes after the next event-loop turn.
      try { await flushCliOutput(); } catch { /* CliCrashRecorder handles stream errors and detached readers. */ }
      // Non-unref'd resources — a backgrounded ATLAS boot-warm worker thread
      // whose MessagePort pins the event loop, daemon threads, lingering
      // sockets — can outlive teardown and leave a zombie process. For
      // `posse serve` the zombie also keeps the bridge port bound, so the
      // next serve (any repo) finds it busy while the old process ignores
      // Ctrl-C. Teardown was awaited and all logs flushed above, so exit
      // explicitly on every path, mirroring RunSession's clean-exit and the
      // old fatal-only guard here.
      setImmediate(() => process.exit(process.exitCode ?? (fatal ? 1 : 0)));
    });
}
