import { unfinishedTestOwners } from "./job-test-scope.js";
import fs from "node:fs";
import nodePath from "node:path";
import { effectiveGatePolicy } from "../../../catalog/approval-policies.js";
import { protectedMutablePathReason, isSensitiveEnvRepoPath } from "../../runtime/functions/protected-paths.js";
import { nestedRepositoryFolder } from "../../../shared/scope/functions/nested-repository.js";
import { SETTING_KEYS } from "../../../catalog/settings.js";
import { EVENT_TYPES, EVENT_ACTORS } from "../../../catalog/event.js";
import { classifyAutoApprovableScopeRequest, isTestDirectoryPath, isTestCollateralPath } from "../../../shared/policies/functions/scope-auto-approval.js";
import { acquireAdditionalJobWritePaths, additionalJobWritePathsHolder, recordFileLaneWait } from "./file-locks.js";
import { SCOPE_OWNERSHIP_DEFERRED } from "../../../catalog/scope-requests.js";
import {
  dependentSiblingScopeApproval,
  plannedCreateOwners,
  plannedCreateNotice,
  LIVE_SCOPE_WAIT_TIMEOUT_MS,
  LIVE_SCOPE_WAIT_MAX_EXEMPTION_MS,
  scopeRequestBatchEntries,
} from "./scope-expansion.js";
import { DEV_ROLE_JOB_TYPES, AWAITING_ANSWER_GATE_JOB_STATUSES } from "../../../catalog/job.js";

// Queue-store owns the transaction and status transitions. It supplies those
// operations to this scope state machine so gate cancellation and attempt-start
// hooks can call back into it without a static module cycle.
export function createScopeExpansionOperations({
  createJob,
  decrementAttemptCount,
  forceUpdateJobStatus,
  getAllDependencies,
  getJob,
  getQueueWakeGeneration,
  getSetting,
  listJobsByWorkItem,
  logEvent,
  now,
  runInTransaction,
  setJobError,
  updateJobPayload,
  updateJobStatus,
  waitForQueueStateChangeAfter,
  terminalJobStatuses,
}) {
  const TERMINAL_JOB_STATUS_SET = terminalJobStatuses;

  const SCOPE_REQUEST_REVIEW_TYPE = "file_scope_approval";

  function normalizeRequestedScopePath(value) {
    const raw = String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!raw || raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) return null;
    const parts = [];
    for (const part of raw.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") return null;
      parts.push(part);
    }
    return parts.length > 0 ? parts.join("/") : null;
  }

  function parseJobPayloadObject(job) {
    try {
      const parsed = JSON.parse(job?.payload_json || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function jobPayloadAlreadyAuthorizesScopePath(payload, requestedPath, requestedAccess) {
    const requested = normalizeRequestedScopePath(requestedPath);
    if (!requested) return false;
    const createPaths = Array.isArray(payload?.files_to_create) ? payload.files_to_create : [];
    const authorizedPaths = requestedAccess === "create"
      ? createPaths
      : [
          ...(Array.isArray(payload?.files_to_modify) ? payload.files_to_modify : []),
          ...createPaths,
        ];
    return authorizedPaths.some((value) => normalizeRequestedScopePath(value) === requested);
  }

  function scopeGateQuestionText(job, request) {
    const entries = scopeRequestBatchEntries(request);
    const action = request?.live_wait === true ? "continue" : "retry";
    return [
      `Allow job #${job.id} to ${action} with this scope?`,
      ...entries.map((entry) => {
        // Keep the complete rationale and edit preview in scope_request for
        // the detail view, not in the question's always-visible body.
        const reason = String(entry.reason || "").split(/\r?\n/)[0].trim();
        const summary = reason.length > 160 ? `${reason.slice(0, 159)}…` : reason;
        return `${entry.access}: ${entry.path}${summary ? ` — ${summary}` : ""}${plannedCreateNotice([entry])}`;
      }),
      ...entries.filter((entry) => entry.held_by?.work_item_id).map((entry) => (
        `${entry.held_by.path || entry.path} is held by WI#${entry.held_by.work_item_id}: if approved, job #${job.id} stops and requeues without spending an attempt, and takes the path at its next lease once WI#${entry.held_by.work_item_id} releases it.`
      )),
    ].join("\n");
  }

  // The other work item holding a requested path while this job runs, as
  // recorded on the request entry so the gate can say so before an answer.
  function foreignHolderForEntry(job, path) {
    try {
      const holder = additionalJobWritePathsHolder(job.id, [path]);
      return holder?.work_item_id && Number(holder.work_item_id) !== Number(job.work_item_id)
        ? { work_item_id: holder.work_item_id, ...(holder.job_id ? { job_id: holder.job_id } : {}), path: holder.path || path }
        : null;
    } catch {
      return null; // The note is advisory; the decision re-checks ownership.
    }
  }

  // Another work item owns an approved path while the job holds its live
  // lease. Ownership moves only at lease time (the scheduler's cross-WI
  // release or reviewed transfer), so the approval is recorded with its
  // ownership deferred: the live waiter stops the agent, and the attempt-end
  // settle requeues the job without an attempt charge to take the path there.
  function liveOwnershipDeferral(job, pending, ownership) {
    const holder = ownership?.holder;
    if (ownership?.code !== "scope_write_lock_blocked" || !holder?.work_item_id) return null;
    if (Number(holder.work_item_id) === Number(job.work_item_id)) return null;
    if (pending?.live_wait !== true || pending.execution_settled === true || job.status !== "running") return null;
    return {
      work_item_id: holder.work_item_id,
      job_id: holder.job_id || null,
      path: holder.path || pending.path || null,
      message: String(ownership.message || "").slice(0, 500),
      deferred_at: now(),
    };
  }

  function ownershipDeferredResult(job, request) {
    const owner = request.ownership_deferred || {};
    const paths = scopeRequestBatchEntries(request).map((entry) => entry.path);
    return {
      ok: false,
      approved: false,
      live: true,
      paused: true,
      code: SCOPE_OWNERSHIP_DEFERRED,
      request_id: request.id || null,
      path: owner.path || request.path || null,
      holder_work_item_id: owner.work_item_id ?? null,
      holder_job_id: owner.job_id ?? null,
      message: `Writable scope for ${paths.join(", ") || "the requested path"} was approved, but ${owner.path || "a requested path"} is held by WI#${owner.work_item_id}. Stop editing now and end this attempt as BLOCKED, naming WI#${owner.work_item_id}; your work is preserved and job #${job.id} requeues without spending an attempt to take the path when it can.`,
    };
  }

  // The requeued job now waits on the holder's work-item lock. Record it like
  // a lease-time lane wait so the work-item wait graph sees the edge at once.
  function recordDeferredOwnershipWait(job, request) {
    const owner = request.ownership_deferred;
    if (!owner?.work_item_id || !owner.path) return;
    try {
      recordFileLaneWait({
        waiter_job_id: job.id,
        waiter_work_item_id: job.work_item_id,
        holder_type: "work_item",
        holder_job_id: owner.job_id || null,
        holder_work_item_id: owner.work_item_id,
        path: owner.path,
        lock_kind: "file",
        wait_state: { reason: SCOPE_OWNERSHIP_DEFERRED, approval_job_id: request.approval_job_id || null },
      });
    } catch { /* the scheduler records the same wait when the lease is refused */ }
  }

  function scopeRequestDeniedError(request = {}) {
    const entries = scopeRequestBatchEntries(request);
    if (entries.length === 1) {
      const [entry] = entries;
      return `Out-of-scope ${entry.operation || request.operation || "write"} denied for ${entry.path}.`;
    }
    const paths = entries.map((entry) => entry.path);
    return `Out-of-scope writes denied for ${paths.join(", ") || "the requested paths"}.`;
  }

  function scopeRequestResult({ request, humanJobId = null, reused = false } = {}) {
    const batchSize = scopeRequestBatchEntries(request || {}).length;
    return {
      ok: false,
      code: "scope_approval_pending",
      paused: request?.live_wait !== true,
      waiting: true,
      request_id: request?.id || null,
      approval_job_id: humanJobId,
      path: request?.path || null,
      access: request?.access || null,
      operation: request?.operation || null,
      live: request?.live_wait === true,
      reused,
      message: request?.live_wait === true
        ? `The current file operation is waiting for a human to approve or deny writable scope for ${request?.path || "the requested path"}${batchSize > 1 ? ` (+${batchSize - 1} batched path(s))` : ""}; the active agent session will continue after the decision.`
        : `The current job is paused until a human approves or denies writable scope for ${request?.path || "the requested path"}${batchSize > 1 ? ` (+${batchSize - 1} batched path(s))` : ""}.`,
    };
  }

  /**
   * Persist one exact-path scope expansion. Legacy callers park the active job;
   * live-wait callers leave its lease and provider session active while the
   * internal request_scope tool waits for a human decision.
   *
   */
  function requestJobScopeExpansion({
    jobId,
    workItemId = null,
    attemptId = null,
    agentCallId = null,
    path,
    access,
    operation,
    reason = "",
    source = "internal_tool",
    liveWait = false,
    workspaceCwd = null,
  } = {}) {
    const normalizedJobId = Number(jobId);
    const normalizedPath = normalizeRequestedScopePath(path);
    const normalizedAccess = String(access || "").trim().toLowerCase();
    const normalizedOperation = String(operation || "").trim().toLowerCase();
    if (!Number.isInteger(normalizedJobId) || normalizedJobId <= 0) {
      return { ok: false, code: "scope_request_unavailable", paused: false, message: "No active job context is available for a scope request." };
    }
    if (!normalizedPath) {
      return { ok: false, code: "invalid_scope_path", paused: false, message: "Scope requests require one repository-relative file path." };
    }
    if (protectedMutablePathReason(normalizedPath) || isSensitiveEnvRepoPath(normalizedPath)) {
      return { ok: false, approved: false, code: "scope_path_protected", message: `Protected path: ${normalizedPath}` };
    }
    const otherRepository = workspaceCwd ? nestedRepositoryFolder(workspaceCwd, normalizedPath) : null;
    if (otherRepository) {
      return {
        ok: false, approved: false, code: "scope_path_other_repository",
        message: `${normalizedPath} is in ${otherRepository}, a separate git repository this job cannot commit to. Leave it unchanged; a task in that repository makes its changes.`,
      };
    }
    if (!new Set(["modify", "create"]).has(normalizedAccess)) {
      return { ok: false, code: "invalid_scope_access", paused: false, message: "Scope request access must be modify or create." };
    }
    if (!new Set(["write_file", "edit_file"]).has(normalizedOperation)) {
      return { ok: false, code: "invalid_scope_operation", paused: false, message: "Scope request operation must be write_file or edit_file." };
    }

    const result = runInTransaction(() => {
      const current = getJob(normalizedJobId);
      if (!current) {
        return { ok: false, code: "scope_request_job_missing", paused: false, message: `Job #${normalizedJobId} no longer exists.` };
      }
      if (workItemId != null && Number(workItemId) !== Number(current.work_item_id)) {
        return { ok: false, code: "scope_request_context_mismatch", paused: false, message: "The scope request does not belong to the active work item." };
      }
      const payload = parseJobPayloadObject(current);
      let pending = payload._pending_scope_request && typeof payload._pending_scope_request === "object"
        ? payload._pending_scope_request
        : null;
      // An approval whose ownership waits for the next lease stops this
      // attempt: no further write may proceed without the deferred path.
      if (pending?.decision === "approved" && pending.ownership_deferred && current.status === "running") {
        return ownershipDeferredResult(current, pending);
      }
      // A decision that arrived after the live hold expired has no waiter
      // left to consume it, and a retained decided request would bounce every
      // later request with scope_request_decided until the attempt ends.
      // Consume it here as the waiter would (ownership for an approval, the
      // record dropped either way), then handle this request afresh. Before
      // the hold expires the waiter owns it; a parked job's settle path owns
      // it once the job is no longer running.
      if (pending?.decision && pending.hold_expired === true && current.status === "running") {
        if (pending.decision === "approved") {
          const ownership = acquireAdditionalJobWritePaths(current.id, scopeRequestBatchEntries(pending).map((entry) => entry.path));
          if (!ownership.ok) return ownership;
        }
        delete payload._pending_scope_request;
        updateJobPayload(current.id, JSON.stringify(payload));
        pending = null;
      }
      // The durable job payload is the authority. A reconnected MCP process or
      // an overlapping embedded runtime can retain stale local predicates after
      // a prior approval and ask again for the same exact path. Return a grant
      // receipt so the caller refreshes its local predicate instead of creating
      // a duplicate human gate for authority the job already owns.
      if (jobPayloadAlreadyAuthorizesScopePath(payload, normalizedPath, normalizedAccess)) {
        // A same-path retry consumes an approval that arrived after its live
        // hold expired: no waiter is left to consume it, and a retained
        // decided request bounces every other path with scope_request_decided
        // until the attempt ends. Consume it as the waiter would. Before the
        // hold expires the waiter still owns it; a parked job's settle path
        // owns it once the job is no longer running.
        const pendingEntries = pending ? scopeRequestBatchEntries(pending) : [];
        if (
          pending?.decision === "approved"
          && pending.hold_expired === true
          && current.status === "running"
          && pendingEntries.some((entry) => entry.path === normalizedPath)
        ) {
          const ownership = acquireAdditionalJobWritePaths(current.id, pendingEntries.map((entry) => entry.path));
          if (!ownership.ok) return ownership;
          const consumedPayload = { ...payload };
          delete consumedPayload._pending_scope_request;
          updateJobPayload(current.id, JSON.stringify(consumedPayload));
        }
        return {
          ok: true,
          code: "scope_already_authorized",
          paused: false,
          approved: true,
          path: normalizedPath,
          access: normalizedAccess,
          operation: normalizedOperation,
          reason: "durable_job_scope",
          message: `Writable scope is already authorized for ${normalizedPath}. Retry the ${normalizedOperation} now.`,
        };
      }
      if (pending) {
        const pendingEntries = scopeRequestBatchEntries(pending);
        if (pendingEntries.some((entry) =>
          entry.path === normalizedPath
          && entry.access === normalizedAccess
          && entry.operation === normalizedOperation)) {
          return scopeRequestResult({ request: pending, humanJobId: pending.approval_job_id || null, reused: true });
        }
      }
      if (!pending && current.status !== "running") {
        return {
          ok: false,
          code: "scope_request_job_inactive",
          paused: false,
          message: `Job #${normalizedJobId} cannot request scope while its status is ${current.status}.`,
        };
      }

      // Ignore rules control discovery, not exact-path write authority. An
      // authorized creation is persisted by the scoped commit transaction.
      // Mechanical path classes are granted without a human gate: the payload
      // scope is widened durably here, and the caller's live predicates are
      // widened by the tool handler so the retried write succeeds within the
      // same attempt instead of costing a pause → gate → re-run cycle.
      let autoApprovalEnabled = true;
      try {
        const policy = effectiveGatePolicy("file_scope_approval", getSetting);
        autoApprovalEnabled = ["ask", "auto:approve"].includes(policy)
          && String(getSetting(SETTING_KEYS.SCOPE_AUTO_APPROVAL) ?? "true") !== "false";
      } catch { /* default on */ }
      // Requiring test writes already authorizes their scope. Materialize the
      // exact path through the normal grant/ownership path; an expansion policy
      // must not ask again for work the job explicitly requires.
      const testPath = isTestCollateralPath(normalizedPath);
      const foreignOwner = testPath ? unfinishedTestOwners(current, payload).get(normalizedPath) : null;
      if (foreignOwner) return { ok: false, approved: false, paused: false, code: "scope_write_lock_blocked",
        message: `Test belongs to unfinished job #${foreignOwner}. Continue only your own work; do not retry this path until its owner finishes.` };
      const existingTest = normalizedAccess !== "create" || !workspaceCwd
        || (workspaceCwd && fs.existsSync(nodePath.resolve(workspaceCwd, normalizedPath)));
      const jobs = listJobsByWorkItem(current.work_item_id);
      const creators = normalizedAccess === "create" ? plannedCreateOwners(current, normalizedPath, jobs) : [];
      const planned = creators.length ? { planned_creators: creators } : {};
      const siblingTestClaim = testPath && jobs.some((sibling) => {
        if (sibling.id === current.id || ["canceled", "failed"].includes(sibling.status)) return false;
        const scope = parseJobPayloadObject(sibling);
        return [...(scope.files_to_modify || []), ...(scope.files_to_create || [])].includes(normalizedPath);
      });
      const plannedTestWrite = !existingTest && !siblingTestClaim && payload.write_tests === true
        && DEV_ROLE_JOB_TYPES.has(current.job_type) && (payload.task_mode || "code") === "code"
        && isTestDirectoryPath(normalizedPath);
      const autoClass = plannedTestWrite ? { reason: "planned_test_write" } : autoApprovalEnabled && !(testPath && (existingTest || siblingTestClaim))
        ? dependentSiblingScopeApproval(current, normalizedPath, normalizedAccess,
          jobs, getAllDependencies()) || classifyAutoApprovableScopeRequest({
          path: normalizedPath,
          jobType: current.job_type,
          createRoots: payload.create_roots,
        })
        : null;
      if (autoClass) {
        const ownership = acquireAdditionalJobWritePaths(current.id, [normalizedPath]);
        if (!ownership.ok) return ownership;
        const field = normalizedAccess === "modify" ? "files_to_modify" : "files_to_create";
        const nextPayload = { ...payload };
        nextPayload[field] = [...new Set([
          ...(Array.isArray(nextPayload[field]) ? nextPayload[field] : []),
          normalizedPath,
        ])];
        nextPayload._scope_auto_approvals = [
          ...(Array.isArray(nextPayload._scope_auto_approvals) ? nextPayload._scope_auto_approvals : []),
          {
            path: normalizedPath,
            access: normalizedAccess,
            operation: normalizedOperation,
            reason: autoClass.reason,
            ...(autoClass.sibling_job_ids ? { sibling_job_ids: autoClass.sibling_job_ids } : {}),
            approved_at: now(),
          },
        ].slice(-20);
        updateJobPayload(current.id, JSON.stringify(nextPayload));
        logEvent({
          work_item_id: current.work_item_id,
          job_id: current.id,
          attempt_id: Number(attemptId) || null,
          event_type: EVENT_TYPES.JOB_SCOPE_REQUEST_APPROVED,
          actor_type: EVENT_ACTORS.SYSTEM,
          message: `Auto-approved ${normalizedAccess} scope (${autoClass.reason}): ${normalizedPath}`,
          event_json: JSON.stringify({
            path: normalizedPath,
            access: normalizedAccess,
            operation: normalizedOperation,
            auto: true,
            unattended: true, source: "routine_scope_policy",
            reason: autoClass.reason,
            ...(autoClass.sibling_job_ids ? { sibling_job_ids: autoClass.sibling_job_ids } : {}),
          }),
        });
        return {
          ok: true,
          code: "scope_auto_approved",
          created_files: [],
          paused: false,
          approved: true,
          auto: true,
          path: normalizedPath,
          access: normalizedAccess,
          operation: normalizedOperation,
          reason: autoClass.reason,
          ...planned,
          message: `Scope auto-approved (${autoClass.reason}) for ${normalizedPath}. Retry the ${normalizedOperation} now.`
            + plannedCreateNotice([{ path: normalizedPath, ...planned }]),
        };
      }

      if (pending) {
        // A recorded decision freezes the request contents. The gate job can
        // still be parked open while the answer is being applied, so gateOpen
        // alone is not sufficient: appending a new path onto a decided request
        // would let the consuming waiter grant a path the human never saw.
        // Mirror abandonJobScopeExpansionRequest's scope_request_decided guard.
        if (pending.decision) {
          return {
            ok: false,
            approved: false,
            code: "scope_request_decided",
            paused: false,
            live: pending.live_wait === true,
            waiting: false,
            request_id: pending.id || null,
            path: pending.path || null,
            message: `Job #${normalizedJobId} has a prior scope request that was already ${pending.decision}; that decision is still being applied. Retry this ${normalizedOperation} shortly to open a fresh request.`,
          };
        }
        // Batch a further out-of-scope path onto the open gate instead of
        // bouncing it: the paused provider call can surface several missing
        // paths while it unwinds, and each bounced path would cost another
        // full pause → gate → answer → re-run cycle on the next attempt.
        const gateJob = pending.approval_job_id ? getJob(pending.approval_job_id) : null;
        const gateOpen = !!gateJob
          && gateJob.job_type === "human_input"
          && AWAITING_ANSWER_GATE_JOB_STATUSES.includes(gateJob.status);
        if (!gateOpen) {
          return {
            ok: false,
            code: "scope_approval_already_pending",
            paused: pending.live_wait !== true,
            live: pending.live_wait === true,
            waiting: false,
            request_id: pending.id || null,
            path: pending.path || null,
            message: pending.live_wait === true
              ? `Job #${normalizedJobId} has a prior live scope request for ${pending.path || "another path"}, but its approval gate is no longer open. The active operation cannot wait on that gate and should return before retrying.`
              : `Job #${normalizedJobId} is already paused for a scope decision on ${pending.path || "another path"}.`,
          };
        }
        const heldBy = foreignHolderForEntry(current, normalizedPath);
        const entry = {
          path: normalizedPath,
          access: normalizedAccess,
          operation: normalizedOperation,
          reason: String(reason || "").trim(),
          ...planned,
          ...(heldBy ? { held_by: heldBy } : {}),
        };
        const batch = [...scopeRequestBatchEntries(pending), entry];
        const updatedPending = { ...pending, batch };
        updateJobPayload(current.id, JSON.stringify({
          ...payload,
          _pending_scope_request: updatedPending,
        }));
        const gatePayload = parseJobPayloadObject(gateJob);
        updateJobPayload(gateJob.id, JSON.stringify({
          ...gatePayload,
          scope_request: updatedPending,
          questions: [scopeGateQuestionText(current, updatedPending)],
        }));
        logEvent({
          work_item_id: current.work_item_id,
          job_id: current.id,
          attempt_id: Number(attemptId) || null,
          event_type: EVENT_TYPES.JOB_SCOPE_REQUESTED,
          actor_type: EVENT_ACTORS.WORKER,
          message: `Added ${normalizedAccess} scope request to pending approval batch: ${normalizedPath}`,
          event_json: JSON.stringify({ request: updatedPending, approval_job_id: gateJob.id, appended: entry }),
        });
        return {
          ok: false,
          code: "scope_approval_batched",
          paused: pending.live_wait !== true,
          live: pending.live_wait === true,
          waiting: true,
          request_id: pending.id || null,
          approval_job_id: gateJob.id,
          path: normalizedPath,
          access: normalizedAccess,
          operation: normalizedOperation,
          batched_paths: batch.map((batched) => batched.path),
          message: `Added ${normalizedPath} to the pending scope approval batch (${batch.length} paths). One human decision covers the whole batch.`,
        };
      }

      const requestId = `job-${normalizedJobId}-scope-${Date.now()}`;
      const request = {
        id: requestId,
        path: normalizedPath,
        access: normalizedAccess,
        operation: normalizedOperation,
        reason: String(reason || "").trim(),
        source: String(source || "internal_tool").slice(0, 80),
        requested_at: now(),
        attempt_id: Number(attemptId) || null,
        agent_call_id: Number(agentCallId) || null,
        live_wait: liveWait === true,
        workspace_cwd: workspaceCwd,
      };
      const heldBy = foreignHolderForEntry(current, normalizedPath);
      request.batch = [{
        path: normalizedPath,
        access: normalizedAccess,
        operation: normalizedOperation,
        reason: request.reason,
        ...planned,
        ...(heldBy ? { held_by: heldBy } : {}),
      }];
      const humanJob = createJob({
        work_item_id: current.work_item_id,
        job_type: "human_input",
        title: `Approve scope: ${normalizedPath}`.slice(0, 180),
        parent_job_id: current.id,
        priority: "high",
        model_tier: "cheap",
        payload_json: JSON.stringify({
          original_job_id: current.id,
          review_type: SCOPE_REQUEST_REVIEW_TYPE,
          scope_request: request,
          questions: [scopeGateQuestionText(current, request)],
          context: source === "deterministic_mcp_write_boundary"
            ? "A write needs additional scope. Open details for the full reason and proposed edit."
            : "The agent requested additional scope. Open details for the full reason and proposed edit.",
        }),
      });
      request.approval_job_id = humanJob.id;
      updateJobPayload(current.id, JSON.stringify({
        ...payload,
        _pending_scope_request: request,
        ...(request.live_wait ? { _environment_setup_live: {
          approval_job_id: humanJob.id, attempt_id: request.attempt_id,
          requested_at: request.requested_at,
          deadline_at: new Date(Date.now() + LIVE_SCOPE_WAIT_MAX_EXEMPTION_MS).toISOString(),
        } } : {}),
      }));
      if (request.live_wait !== true) {
        const parked = updateJobStatus(current.id, "waiting_on_human", {
          expectedStatuses: ["running"],
          force: true,
        });
        if (parked) {
          decrementAttemptCount(current.id);
        }
      }
      logEvent({
        work_item_id: current.work_item_id,
        job_id: current.id,
        attempt_id: Number(attemptId) || null,
        event_type: EVENT_TYPES.JOB_SCOPE_REQUESTED,
        actor_type: EVENT_ACTORS.WORKER,
        message: request.live_wait === true
          ? `Waiting in the active agent session for ${normalizedAccess} scope approval: ${normalizedPath}`
          : `Paused for ${normalizedAccess} scope approval: ${normalizedPath}`,
        event_json: JSON.stringify({ request, approval_job_id: humanJob.id, live_wait: request.live_wait === true }),
      });
      return scopeRequestResult({ request, humanJobId: humanJob.id });
    });
    // A create grant writes nothing: the agent creates the file with its
    // first content, so no empty file is committed on its behalf.
    if (result?.code === "scope_auto_approved" && result.access === "create") {
      result.created_files = [];
      result.message = `${result.message} The file does not exist yet; create it with edit_file (empty find, full content as replace).`;
    }
    return result;
  }

  function abandonJobScopeExpansionRequest({
    jobId,
    requestId = null,
    attemptId = null,
    code = "scope_wait_aborted",
    message = "The active scope wait was abandoned.",
    cancelGate = true,
    // force: abandon even when the pending request belongs to a different
    // attempt. Attempt-end cleanup must use this — its attempt is dead, and
    // an early bounce here would leave an open gate asking about a dead
    // attempt while the stale pending keeps watchdog/stall exemptions alive.
    // The decided guard below still applies: a recorded decision is never
    // silently discarded.
    force = false,
  } = {}) {
    return runInTransaction(() => {
      const original = getJob(Number(jobId));
      if (!original) return { ok: false, code: "scope_request_job_missing" };
      const payload = parseJobPayloadObject(original);
      const pending = payload._pending_scope_request;
      if (!pending || (requestId && pending.id !== String(requestId))) {
        return { ok: false, code: "scope_request_stale", job: original };
      }
      if (!force && attemptId && pending.attempt_id && Number(pending.attempt_id) !== Number(attemptId)) {
        return { ok: false, code: "scope_request_attempt_mismatch", job: original, request: pending };
      }
      if (pending.decision) {
        return { ok: false, code: "scope_request_decided", job: original, request: pending };
      }

      const abandoned = {
        ...pending,
        abandoned: true,
        abandoned_at: now(),
        abandon_code: String(code || "scope_wait_aborted"),
        abandon_message: String(message || "The active scope wait was abandoned.").slice(0, 500),
      };
      const nextPayload = {
        ...payload,
        _scope_request_abandonments: [
          ...(Array.isArray(payload._scope_request_abandonments) ? payload._scope_request_abandonments : []),
          abandoned,
        ].slice(-20),
      };
      delete nextPayload._pending_scope_request;
      updateJobPayload(original.id, JSON.stringify(nextPayload));

      const gate = pending.approval_job_id ? getJob(pending.approval_job_id) : null;
      if (cancelGate && gate && !TERMINAL_JOB_STATUS_SET.has(gate.status)) {
        forceUpdateJobStatus(gate.id, "canceled", { expectedStatuses: [gate.status] });
      }
      logEvent({
        work_item_id: original.work_item_id,
        job_id: original.id,
        event_type: EVENT_TYPES.JOB_SCOPE_REQUEST_ABANDONED,
        actor_type: EVENT_ACTORS.SYSTEM,
        message: abandoned.abandon_message,
        event_json: JSON.stringify({
          request_id: pending.id || null,
          approval_job_id: pending.approval_job_id || null,
          code: abandoned.abandon_code,
        }),
      });
      return {
        ok: true,
        code: abandoned.abandon_code,
        job: getJob(original.id),
        request: abandoned,
      };
    });
  }

  function abandonScopeRequestForCanceledGate(gateJob) {
    const gatePayload = parseJobPayloadObject(gateJob);
    if (gatePayload.review_type !== SCOPE_REQUEST_REVIEW_TYPE) return false;
    const result = abandonJobScopeExpansionRequest({
      jobId: gatePayload.original_job_id,
      requestId: gatePayload.scope_request?.id || null,
      code: "scope_gate_canceled",
      message: `Scope approval gate #${gateJob.id} was canceled; the pending live scope request was abandoned.`,
      cancelGate: false,
    });
    return result.ok === true;
  }

  /** Resolve a human answer for a request created by requestJobScopeExpansion. */
  function resolveJobScopeExpansion({ approvalJobId, approved, answer = "", actorType = EVENT_ACTORS.HUMAN } = {}) {
    const humanJob = getJob(Number(approvalJobId));
    const humanPayload = parseJobPayloadObject(humanJob);
    if (!humanJob || humanPayload.review_type !== SCOPE_REQUEST_REVIEW_TYPE) {
      return { ok: false, code: "scope_request_gate_missing" };
    }
    const resolved = runInTransaction(() => {
      const original = getJob(Number(humanPayload.original_job_id));
      if (!original) return { ok: false, code: "scope_request_job_missing" };
      const payload = parseJobPayloadObject(original);
      const pending = payload._pending_scope_request;
      const request = humanPayload.scope_request;
      if (!request || !pending || request.id !== pending.id) {
        return { ok: false, code: "scope_request_stale", job: original, request: request || null };
      }

      const nextPayload = { ...payload };
      const decision = approved === true ? "approved" : "rejected";
      nextPayload._pending_scope_request = {
        ...pending,
        decision,
        decided_at: now(),
        answer: String(answer || "").slice(0, 300),
      };
      if (approved === true) {
        // The pending request from the original job is authoritative for the
        // batch contents: appends update it in the same transaction as the
        // gate payload, and it reflects every path the answer covers.
        const entries = scopeRequestBatchEntries(pending);
        let ownershipDeferred = null;
        if (pending.workspace_cwd && original.status !== "succeeded") {
          const ownership = acquireAdditionalJobWritePaths(original.id, entries.map((entry) => entry.path));
          if (!ownership.ok) {
            ownershipDeferred = liveOwnershipDeferral(original, pending, ownership);
            if (!ownershipDeferred) return ownership;
          }
        }
        nextPayload._pending_scope_request.created_files = [];
        if (ownershipDeferred) nextPayload._pending_scope_request.ownership_deferred = ownershipDeferred;
        nextPayload._scope_grants = [...(payload._scope_grants || []).filter((grant) => grant.approval_job_id !== humanJob.id),
          { approval_job_id: humanJob.id, paths: entries.map((entry) => entry.path), used: false,
            unused_recorded: original.status === "succeeded" }];
        for (const entry of entries) {
          const field = entry.access === "modify" ? "files_to_modify" : "files_to_create";
          nextPayload[field] = [...new Set([
            ...(Array.isArray(nextPayload[field]) ? nextPayload[field] : []),
            entry.path,
          ])];
        }
        const liveActive = pending.live_wait === true && original.status === "running";
        const executionSettled = pending.execution_settled === true || (pending.live_wait === true && !liveActive);
        if (executionSettled) delete nextPayload._pending_scope_request;
        updateJobPayload(original.id, JSON.stringify(nextPayload));
        let requeued = false;
        if (executionSettled && original.status === "waiting_on_human") {
          requeued = updateJobStatus(original.id, "queued", { expectedStatuses: ["waiting_on_human"], force: true });
        } else if (
          executionSettled
          && original.status === "failed"
          && Number(original.attempt_count || 0) < Math.max(1, Number(original.max_attempts || 3))
        ) {
          requeued = updateJobStatus(original.id, "queued", { expectedStatuses: ["failed"], force: true });
          if (requeued) setJobError(original.id, null);
        }
        if (original.status === "succeeded") logEvent({
          work_item_id: original.work_item_id, job_id: original.id,
          event_type: EVENT_TYPES.JOB_SCOPE_GRANT_UNUSED, actor_type: actorType,
          message: `Scope grant from gate #${humanJob.id} arrived after job completion and was not used.`,
          event_json: JSON.stringify({ approval_job_id: humanJob.id, paths: entries.map((entry) => entry.path) }),
        });
        logEvent({
          work_item_id: original.work_item_id,
          job_id: original.id,
          event_type: EVENT_TYPES.JOB_SCOPE_REQUEST_APPROVED,
          actor_type: actorType,
          message: `Approved scope for ${entries.map((entry) => entry.path).join(", ")}${ownershipDeferred
            ? `; ${ownershipDeferred.path} is held by WI#${ownershipDeferred.work_item_id}, so job #${original.id} requeues to take it at its next lease`
            : ""}`,
          event_json: JSON.stringify({ request, approval_job_id: humanJob.id, answer: String(answer || "").slice(0, 300),
            ...(ownershipDeferred ? { ownership_deferred: ownershipDeferred } : {}) }),
        });
        return {
          ok: true,
          approved: true,
          live: liveActive,
          ...(ownershipDeferred ? { ownership_deferred: ownershipDeferred } : {}),
          requeued,
          remains_failed: original.status === "failed" && !requeued,
          job: getJob(original.id),
          request: pending,
          created_files: [],
        };
      }

      nextPayload._scope_request_denials = [
        ...(Array.isArray(nextPayload._scope_request_denials) ? nextPayload._scope_request_denials : []),
        { ...pending, denied_at: now(), answer: String(answer || "").slice(0, 300) },
      ].slice(-20);
      const error = scopeRequestDeniedError(pending);
      const liveActive = pending.live_wait === true && original.status === "running";
      const executionSettled = pending.execution_settled === true || (pending.live_wait === true && !liveActive);
      if (executionSettled) delete nextPayload._pending_scope_request;
      updateJobPayload(original.id, JSON.stringify(nextPayload));
      let finalized = false;
      if (executionSettled && original.status === "waiting_on_human") {
        setJobError(original.id, error);
        finalized = updateJobStatus(original.id, "failed", {
          expectedStatuses: ["waiting_on_human"],
          force: true,
        });
      }
      logEvent({
        work_item_id: original.work_item_id,
        job_id: original.id,
        event_type: EVENT_TYPES.JOB_SCOPE_REQUEST_REJECTED,
        actor_type: actorType,
        message: error,
        event_json: JSON.stringify({ request, approval_job_id: humanJob.id, answer: String(answer || "").slice(0, 300) }),
      });
      return {
        ok: true,
        approved: false,
        live: liveActive,
        finalized,
        settled: executionSettled,
        job: getJob(original.id),
        request: pending,
        error,
      };
    });
    return resolved;
  }

  /**
   * Wait for a human decision without ending the provider call, then consume the
   * decision atomically. Polling is intentional: deterministic MCP runs in a
   * child process, so in-memory queue wake listeners cannot observe the answer.
   * @param {{jobId?: number|string, requestId?: string, attemptId?: number|null,
   * signal?: AbortSignal|null, pollMs?: number, timeoutMs?: number|null,
   * useQueueWake?: boolean}} [options]
   */
  async function awaitJobScopeExpansionDecision({
    jobId,
    requestId,
    attemptId = null,
    signal = null,
    pollMs = 200,
    timeoutMs = LIVE_SCOPE_WAIT_TIMEOUT_MS,
    useQueueWake = true,
  } = {}) {
    const normalizedJobId = Number(jobId);
    const normalizedRequestId = String(requestId || "");
    const delayMs = Math.max(25, Math.min(2000, Number(pollMs) || 200));
    const deadline = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Date.now() + Number(timeoutMs)
      : null;
    const stopResult = (code, message) => ({
      ok: false,
      approved: false,
      live: true,
      paused: false,
      code,
      message,
    });

    const abandon = (code, message) => {
      const result = abandonJobScopeExpansionRequest({
        jobId: normalizedJobId,
        requestId: normalizedRequestId,
        attemptId,
        code,
        message,
      });
      if (result?.code === "scope_request_decided") return null;
      return stopResult(code, message);
    };

    while (true) {
      // Capture the wake generation before the read so an approval racing this
      // probe is observed by waitForQueueStateChangeAfter instead of sleeping
      // past it. The probe itself is deliberately read-only: no BEGIN IMMEDIATE
      // lock is taken on undecided polling iterations.
      const wakeGeneration = useQueueWake ? getQueueWakeGeneration() : null;
      const job = getJob(normalizedJobId);
      if (!job) {
        return stopResult("scope_request_job_missing", `Job #${normalizedJobId} no longer exists.`);
      }
      const payload = parseJobPayloadObject(job);
      const pending = payload._pending_scope_request;
      if (!pending || pending.id !== normalizedRequestId) {
        return stopResult("scope_request_stale", "The scope request is no longer active.");
      }

      const decision = pending.decision ? runInTransaction(() => {
        const freshJob = getJob(normalizedJobId);
        const freshPayload = parseJobPayloadObject(freshJob);
        const freshPending = freshPayload._pending_scope_request;
        if (!freshPending || freshPending.id !== normalizedRequestId) {
          return stopResult("scope_request_stale", "The scope request is no longer active.");
        }
        if (!freshPending.decision) return null;
        // A superseded waiter must never consume a decision recorded for the
        // rebound live attempt. Exit terminally here: falling through with null
        // would reach the rebind block, whose "decided" branch continues and
        // spins this waiter (decision tx refuses, rebind says decided) until
        // timeout.
        const decisionWaiterAttempt = Number(attemptId);
        const decisionBoundAttempt = Number(freshPending.attempt_id);
        if (
          Number.isFinite(decisionWaiterAttempt)
          && Number.isFinite(decisionBoundAttempt)
          && decisionWaiterAttempt < decisionBoundAttempt
        ) {
          return stopResult(
            "scope_request_attempt_mismatch",
            "The scope request belongs to a newer job attempt.",
          );
        }

        const entries = scopeRequestBatchEntries(freshPending);
        if (freshPending.decision === "approved") {
          // A deferred-ownership approval stays pending: the attempt-end
          // settle consumes it and requeues the job to take the path.
          if (freshPending.ownership_deferred) return ownershipDeferredResult(freshJob, freshPending);
          const ownership = acquireAdditionalJobWritePaths(freshJob.id, entries.map((entry) => entry.path));
          if (!ownership.ok) {
            const ownershipDeferred = liveOwnershipDeferral(freshJob, freshPending, ownership);
            if (!ownershipDeferred) return ownership;
            freshPayload._pending_scope_request = { ...freshPending, ownership_deferred: ownershipDeferred };
            updateJobPayload(freshJob.id, JSON.stringify(freshPayload));
            return ownershipDeferredResult(freshJob, freshPayload._pending_scope_request);
          }
        }
        delete freshPayload._pending_scope_request;
        updateJobPayload(freshJob.id, JSON.stringify(freshPayload));
        if (freshPending.decision === "approved") {
          return {
            ok: true,
            approved: true,
            live: true,
            paused: false,
            code: "scope_approved_live",
            created_files: freshPending.created_files || [],
            path: freshPending.path || null,
            access: freshPending.access || null,
            operation: freshPending.operation || null,
            batch: entries,
            message: `Writable scope approved for ${entries.map((entry) => entry.path).join(", ")}${freshPending.created_files?.length ? "; created files now exist and are committed" : ""}; continuing the active agent session.` + plannedCreateNotice(entries),
          };
        }
        return {
          ok: false,
          approved: false,
          live: true,
          paused: false,
          code: "scope_request_denied",
          path: freshPending.path || null,
          access: freshPending.access || null,
          operation: freshPending.operation || null,
          batch: entries,
          message: scopeRequestDeniedError(freshPending),
        };
      }) : null;
      if (decision) return decision;

      if (pending.attempt_id && attemptId && Number(pending.attempt_id) !== Number(attemptId)) {
        const rebound = runInTransaction(() => {
          const freshJob = getJob(normalizedJobId);
          const freshPayload = parseJobPayloadObject(freshJob);
          const freshPending = freshPayload._pending_scope_request;
          if (!freshPending || freshPending.id !== normalizedRequestId) return "stale";
          if (freshPending.decision) return "decided";
          const waiterAttemptId = Number(attemptId);
          const pendingAttemptId = Number(freshPending.attempt_id);
          if (!Number.isFinite(waiterAttemptId) || waiterAttemptId < pendingAttemptId) {
            return "superseded";
          }
          // Equal attempt ids mean a concurrent duplicate waiter already
          // rebound the request to this waiter's own attempt — keep polling.
          if (waiterAttemptId === pendingAttemptId) return "rebound";
          const gate = freshPending.approval_job_id ? getJob(freshPending.approval_job_id) : null;
          const gateOpen = !!gate
            && gate.job_type === "human_input"
            && AWAITING_ANSWER_GATE_JOB_STATUSES.includes(gate.status);
          if (!gateOpen) return "gate_closed";
          freshPayload._pending_scope_request = {
            ...freshPending,
            attempt_id: Number(attemptId) || null,
            execution_settled: false,
            rebound_at: now(),
          };
          updateJobPayload(freshJob.id, JSON.stringify(freshPayload));
          return "rebound";
        });
        if (rebound === "rebound" || rebound === "decided") continue;
        if (rebound === "stale") {
          return stopResult("scope_request_stale", "The scope request is no longer active.");
        }
        if (rebound === "superseded") {
          return stopResult(
            "scope_request_attempt_mismatch",
            "The scope request belongs to a newer job attempt.",
          );
        }

        // Re-read before cleanup: a decision or newer waiter may have won after
        // the failed rebind. Never let this stale waiter cancel an open gate.
        const freshJob = getJob(normalizedJobId);
        if (!freshJob) {
          return stopResult("scope_request_job_missing", `Job #${normalizedJobId} no longer exists.`);
        }
        const freshPending = parseJobPayloadObject(freshJob)._pending_scope_request;
        if (freshPending?.id === normalizedRequestId && freshPending.decision) continue;
        // A vanished or replaced request is stale, not an attempt mismatch —
        // the gate checks below would otherwise be derived from a request this
        // waiter never owned.
        if (freshPending?.id !== normalizedRequestId) {
          return stopResult("scope_request_stale", "The scope request is no longer active.");
        }
        if (Number(attemptId) === Number(freshPending.attempt_id)) continue;
        if (
          !Number.isFinite(Number(attemptId))
          || Number(attemptId) < Number(freshPending.attempt_id)
        ) {
          return stopResult(
            "scope_request_attempt_mismatch",
            "The scope request belongs to a newer job attempt.",
          );
        }
        const gate = freshPending.approval_job_id ? getJob(freshPending.approval_job_id) : null;
        const gateOpen = !!gate
          && gate.job_type === "human_input"
          && AWAITING_ANSWER_GATE_JOB_STATUSES.includes(gate.status);
        if (gateOpen) {
          // The rebind saw the gate closed but it is open at this re-read —
          // a torn read; retry the rebind rather than stopping a live waiter.
          continue;
        }
        abandonJobScopeExpansionRequest({
          jobId: normalizedJobId,
          requestId: normalizedRequestId,
          code: "scope_request_attempt_mismatch",
          message: "The scope request belonged to an older attempt and its approval gate is closed.",
        });
        return stopResult(
          "scope_request_attempt_mismatch",
          "The scope request belongs to a different job attempt and its approval gate is no longer open.",
        );
      }

      if (signal?.aborted) {
        const stopped = abandon(
          "scope_wait_aborted",
          "The active scope wait was aborted before a human decision arrived.",
        );
        if (stopped) return stopped;
        continue;
      }
      if (deadline != null && Date.now() >= deadline) {
        // Timing out must not destroy a review in progress: the operator may
        // be seconds from answering, and abandoning here force-canceled the
        // gate so the answer landed scope_request_stale. Return control to the
        // caller but leave the request and gate intact — a later decision is
        // consumed by the attempt-end settle path (requeue-with-grant), and
        // the watchdog exemption ages out via the pending's requested_at, so
        // nothing leaks if no answer ever comes.
        const expired = runInTransaction(() => {
          const fresh = getJob(normalizedJobId);
          const data = parseJobPayloadObject(fresh);
          if (data._pending_scope_request?.id !== normalizedRequestId || data._pending_scope_request.decision) return false;
          data._pending_scope_request.hold_expired = true;
          updateJobPayload(fresh.id, JSON.stringify(data));
          return true;
        });
        if (!expired) continue;
        return { ok: false, approved: false, live: true, paused: true, code: "scope_approval_pending",
          message: "Awaiting scope approval. End this attempt as BLOCKED; the open gate will resume the job without spending an attempt." };
      }

      const remainingMs = deadline == null ? delayMs : Math.max(1, deadline - Date.now());
      if (useQueueWake) {
        await waitForQueueStateChangeAfter(wakeGeneration, {
          signal,
          timeoutMs: Math.min(2000, remainingMs),
        });
      } else {
        await new Promise((resolve) => {
          let timer = null;
          const finish = () => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener?.("abort", finish);
            resolve();
          };
          timer = setTimeout(finish, Math.min(delayMs, remainingMs));
          signal?.addEventListener?.("abort", finish, { once: true });
        });
      }
    }
  }

  /**
   * Mark the provider attempt that triggered a scope request as fully stopped.
   * A fast human answer may arrive while the old provider process is still
   * unwinding; only this boundary is allowed to requeue/fail the original job.
   */
  function settleJobScopeExpansionAttempt({ jobId, attemptId = null, parkLiveRequest = false } = {}) {
    return runInTransaction(() => {
      const original = getJob(Number(jobId));
      if (!original) return { ok: false, code: "scope_request_job_missing" };
      const payload = parseJobPayloadObject(original);
      const pending = payload._pending_scope_request;
      if (!pending) return { ok: false, code: "scope_request_not_pending", job: original };
      const normalizedAttemptId = Number(attemptId) || null;
      if (pending.attempt_id && normalizedAttemptId && Number(pending.attempt_id) !== normalizedAttemptId) {
        return { ok: false, code: "scope_request_attempt_mismatch", job: original, request: pending };
      }

      const nextPayload = { ...payload };
      const settled = { ...pending, execution_settled: true, settled_at: now() };
      if (parkLiveRequest && pending.live_wait === true && original.status === "running") {
        const gate = getJob(Number(pending.approval_job_id));
        if (!pending.decision && (!gate || !AWAITING_ANSWER_GATE_JOB_STATUSES.includes(gate.status))) {
          return { ok: false, code: "scope_request_gate_closed", job: original };
        }
        settled.live_wait = false;
        if (updateJobStatus(original.id, "waiting_on_human", { expectedStatuses: ["running"], force: true })) {
          decrementAttemptCount(original.id);
        }
        if (!pending.decision) {
          updateJobPayload(gate.id, JSON.stringify({
            ...parseJobPayloadObject(gate),
            scope_request: settled,
            questions: [scopeGateQuestionText(original, settled)],
          }));
        }
      }
      if (settled.decision === "approved") {
        delete nextPayload._pending_scope_request;
        updateJobPayload(original.id, JSON.stringify(nextPayload));
        const requeued = updateJobStatus(original.id, "queued", { expectedStatuses: ["waiting_on_human"], force: true });
        if (requeued && settled.ownership_deferred) recordDeferredOwnershipWait(getJob(original.id), settled);
        return { ok: true, decision: "approved", finalized: true, job: getJob(original.id), request: settled };
      }
      if (settled.decision === "rejected") {
        delete nextPayload._pending_scope_request;
        updateJobPayload(original.id, JSON.stringify(nextPayload));
        const error = scopeRequestDeniedError(settled);
        setJobError(original.id, error);
        updateJobStatus(original.id, "failed", { expectedStatuses: ["waiting_on_human"], force: true });
        return { ok: true, decision: "rejected", finalized: true, job: getJob(original.id), request: settled, error };
      }
      nextPayload._pending_scope_request = settled;
      updateJobPayload(original.id, JSON.stringify(nextPayload));
      return { ok: true, decision: null, finalized: false, job: getJob(original.id), request: settled };
    });
  }

  return {
    requestJobScopeExpansion,
    abandonJobScopeExpansionRequest,
    abandonScopeRequestForCanceledGate,
    resolveJobScopeExpansion,
    awaitJobScopeExpansionDecision,
    settleJobScopeExpansionAttempt,
    parseJobPayloadObject,
  };
}
