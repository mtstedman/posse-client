import { ATLAS_POST_MERGE_ORDER } from "../../../catalog/atlas.js";
import { parseJobPayload } from "./payload.js";

// Callers supply eligible jobs only. Reorder each destination's own slots
// without moving unrelated jobs or creating a dependency on replay success.
// A replay's branch is the WI source, not the branch it will update.
export function orderReadyAtlasWarms(jobs) {
  if (jobs.length < 2) return jobs;
  const groups = new Map();
  for (const [index, job] of jobs.entries()) {
    if (job.job_type !== "atlas_warm") continue;
    const payload = parseJobPayload(job);
    const rank = ATLAS_POST_MERGE_ORDER.indexOf(payload.purpose);
    if (rank < 0) continue;
    const branch = payload.purpose === "main-merge"
      ? payload.onto_branch || payload.target_branch
      : payload.target_branch || payload.branch;
    const key = JSON.stringify([payload._atlas_repository || "", branch || "main"]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ index, job, rank });
  }
  let ordered = jobs;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.rank - b.rank);
    if (ordered === jobs) ordered = [...jobs];
    group.forEach(({ index }, i) => { ordered[index] = sorted[i].job; });
  }
  return ordered;
}
