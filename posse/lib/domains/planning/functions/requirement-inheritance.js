import { DEV_ROLE_JOB_TYPES } from "../../../catalog/job.js";
import { getDependents } from "../../queue/functions/dependencies.js";
import { getJob } from "../../queue/functions/index.js";
import { INHERITED_REQUIREMENT_DETAIL } from "./requirement-contract.js";

/**
 * How much of the inherited work-item contract a developer job and its
 * reviewer are shown. A job that another developer job of the same work item
 * still builds on sees only policy-constrained inherited requirements; a job
 * nothing builds on is the place the whole work item is judged and sees all.
 * Any doubt resolves to the full list.
 *
 * @param {{ id?: number, work_item_id?: number | null, job_type?: string } | null | undefined} job
 */
export function inheritedRequirementDetail(job) {
  try {
    if (!Number.isInteger(job?.id) || !DEV_ROLE_JOB_TYPES.has(job.job_type)) return INHERITED_REQUIREMENT_DETAIL.FULL;
    const builtOn = getDependents(job.id).some((edge) => {
      if (edge.dependency_kind !== "hard" || edge.job_status === "canceled") return false;
      const dependent = getJob(edge.job_id);
      return dependent && dependent.work_item_id === job.work_item_id && DEV_ROLE_JOB_TYPES.has(dependent.job_type);
    });
    return builtOn ? INHERITED_REQUIREMENT_DETAIL.CONSTRAINED : INHERITED_REQUIREMENT_DETAIL.FULL;
  } catch {
    return INHERITED_REQUIREMENT_DETAIL.FULL;
  }
}

/** Renderer options for a job's requirement contracts. */
export const requirementRenderOptions = (job) => ({ inherited: inheritedRequirementDetail(job) });
