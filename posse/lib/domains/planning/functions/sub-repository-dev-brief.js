import fs from "node:fs";
import { mainViewPath } from "../../atlas/functions/v2/runtime-paths.js";
import { openViewDbReadOnly } from "../../atlas/functions/v2/view-database.js";
import { surfaceHashRefForContext } from "../../queue/functions/hash-refs.js";
import { normalizeHashRefHandoffPacket } from "../../handoff/functions/helpers/hash-ref-packet.js";

export function readSubRepositoryDevBrief({ projectDir, commit, files }) {
  const viewPath = mainViewPath(projectDir);
  if (!commit || !fs.existsSync(viewPath)) return null;
  let db;
  try {
    db = openViewDbReadOnly(viewPath);
    return db.transaction(() => {
      if (db.prepare("SELECT value FROM meta WHERE key = 'git_oid'").get()?.value !== commit) return null;
      const indexedFile = db.prepare("SELECT content_hash FROM path_to_blob WHERE repo_rel_path = ?");
      const symbols = db.prepare(`
        SELECT kind, COALESCE(qualified_name, name) AS name, range_start_line AS line
        FROM symbols WHERE repo_rel_path = ? ORDER BY range_start, global_id LIMIT 6
      `);
      const indexed = [...new Set(files)].slice(0, 12)
        .filter(file => indexedFile.get(file)).map(file => ({ path: file, symbols: symbols.all(file) }));
      if (!indexed.length) return null;
      return { brief: { source: "atlas", key_files: indexed.map(file => file.path) }, indexed };
    })();
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function storeSubRepositoryDevBriefEvidence({ job, repository, commit, indexed }) {
  try {
    // This ref contains index metadata only. Source windows go through the
    // tool owner, which records custody when a developer actually reads them.
    const payloadText = JSON.stringify({ repository, commit, files: indexed });
    const result = surfaceHashRefForContext({ work_item_id: job.work_item_id, job_id: job.id }, {
      payloadText,
      objectType: "atlas.dev_brief",
      source: "plan_compiler",
      note: "Indexed files and symbols in the sub-repository task scope",
      sizeChars: payloadText.length,
      recomputable: false,
    }, { ownerScope: "job" });
    if (!result?.ok || !result.entry?.ref) return null;
    return normalizeHashRefHandoffPacket({
      source: "atlas",
      destination: "handoff",
      support: [{ ref: result.entry.ref, why: "Indexed symbols in the sub-repository task scope" }],
    }).packet;
  } catch {
    return null;
  }
}
