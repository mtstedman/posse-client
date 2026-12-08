import { WORK_ITEM_QUESTION_CHOICE_IDS } from "../../../catalog/native-tools.js";
import { createJob, updateJobStatus } from "./index.js";

// Caller holds the queue transaction and has checked for an existing gate.
export function createJobVerdictGate(job, note) {
  const gate = createJob({ work_item_id: job.work_item_id, job_type: "human_input", parent_job_id: job.id,
    title: `Operator review: ${job.title}`, payload_json: JSON.stringify({ original_job_id: job.id,
      review_type: "assessment_review", question_kind: "assessment_review",
      questions: ["Should this work pass or fail?"], context: [note],
      choices: WORK_ITEM_QUESTION_CHOICE_IDS.assessment_review,
    }),
  });
  updateJobStatus(job.id, "waiting_on_review");
  updateJobStatus(gate.id, "waiting_on_human");
  return gate;
}
