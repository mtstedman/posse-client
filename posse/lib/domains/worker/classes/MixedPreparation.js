import { getJob, getWorkItem } from "../../queue/functions/index.js";
import { getAttempts, isLeaseValid } from "../../queue/functions/attempts.js";
import { planFileSha256 } from "../../verification/functions/plan-anchor.js";
import { draftIdentity, mixedDraftPlan, prepareMixedDraft } from "../functions/mixed-preparation.js";
import { recordRunDiagnostic } from "../../../shared/telemetry/functions/run-diagnostics.js";

// A speculative result is never a job, attempt, checkpoint, or receipt. Only
// this scheduler can issue and redeem it. Losing the session loses the draft.
export class MixedPreparation {
  constructor(worker, { now = Date.now, report = recordRunDiagnostic } = {}) {
    this.worker = worker;
    this.now = now;
    this.report = report;
    this.started = new Set();
    this.active = null;
    this.ready = null;
    this.disabled = false;
  }

  note(state, plan) {
    try {
      this.report("scheduler.mixed_preparation", { state, job_id: plan.id, work_item_id: plan.wi,
        elapsed_ms: this.now() - plan.start, files: plan.files.length });
    } catch { /* Diagnostics cannot affect dispatch. */ }
  }

  current(plan) {
    const job = getJob(plan.id);
    const wi = getWorkItem(plan.wi);
    return !this.disabled && this.now() < plan.expires && job?.status === "queued"
      && job.state_version === plan.version && job.attempt_count === 0 && draftIdentity(job) === plan.identity
      && wi && !["failed", "canceled", "complete"].includes(wi.status);
  }

  offer(waits, order) {
    if (this.disabled) return;
    try {
      if (this.ready && !this.ready.lease && !this.current(this.ready)) this.ready = null;
      if (this.ready && this.now() >= this.ready.expires) this.ready = null;
      if (this.active) {
        if (!this.current(this.active.plan) || !waits.some(row => row.job_id === this.active.plan.id)) this.cancel();
        return;
      }
      if (this.ready) return;
      for (const wait of waits) {
        if (this.started.has(wait.job_id)) continue;
        const job = getJob(wait.job_id);
        const plan = mixedDraftPlan(job, wait, order);
        if (!plan || getAttempts(job.id).length) continue;
        plan.start = this.now();
        plan.expires = plan.start + 10 * 60_000;
        if (!this.current(plan)) continue;
        this.started.add(plan.id);
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 90_000);
        timer.unref();
        const current = () => !abort.signal.aborted && this.current(plan);
        this.note("started", plan);
        const done = prepareMixedDraft(this.worker, job, plan, abort.signal, current)
          .then(files => {
            if (files && current()) {
              this.ready = { ...plan, draft: files };
              this.note("ready", plan);
            } else this.note("discarded", plan);
          }).catch(error => {
            if (error instanceof RangeError) this.disabled = true;
            this.note(this.disabled ? "disabled" : "discarded", plan);
          }).finally(() => {
            clearTimeout(timer);
            this.active = null;
          });
        this.active = { abort, plan, done };
        return;
      }
    } catch {
      this.close();
    }
  }

  cancel() {
    this.active?.abort.abort();
  }

  admit(candidate, lease) {
    if (this.active?.plan.id === candidate.id) this.cancel();
    const plan = this.ready;
    if (!plan || plan.id !== candidate.id) return;
    if (plan.lease || !lease || candidate.state_version !== plan.version || candidate.attempt_count !== 0
      || draftIdentity(candidate) !== plan.identity
      || this.now() >= plan.expires) this.ready = null;
    else plan.lease = lease;
  }

  // Called before the normal handoff creates placeholders. No bytes are
  // applied automatically, including when the shared file changed in transit.
  take(job, cwd, attemptId) {
    const plan = this.ready;
    if (!plan || job.id !== plan.id) return null;
    this.ready = null;
    try {
      if (!plan.lease || plan.lease !== job._leaseToken || !isLeaseValid(job.id, plan.lease)
        || this.now() >= plan.expires || draftIdentity(getJob(job.id)) !== plan.identity) return null;
      const attempts = getAttempts(job.id);
      if (attempts.length !== 1 || attempts[0].id !== attemptId || attempts[0].status !== "running") return null;
      if (plan.files.some(file => planFileSha256(cwd, file) !== null)) return null;
      const hash = planFileSha256(cwd, plan.shared);
      if (!hash) return null;
      this.note(hash === plan.pin ? "offered" : "reconcile", plan);
      return plan.draft;
    } catch {
      this.close();
      return null;
    }
  }

  async drain() {
    this.close();
    await this.active?.done;
  }

  close() {
    this.disabled = true;
    this.ready = null;
    this.cancel();
  }
}
