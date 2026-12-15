// Which jobs import files from which source work item. A job payload's
// pending and applied cross-WI file syncs (`_cross_wi_file_syncs`,
// `_cross_wi_file_syncs_applied`) name a source directly
// (`source_work_item_id`) or through `required_provenance`. Sending a source
// back looks up its importers here (markCrossWiImportsFromSentBackSource)
// instead of reading every job payload.
//
// Triggers on jobs keep the table current for every writer, this process's or
// another's. A row may name a job that no longer imports from the source:
// readers decide from the payload itself, so the table only narrows the
// search. Additive and unversioned like agent_tool_groups: the installer runs
// on every open and the host schema version is unchanged, so mixed-version
// fleet readers (Bossy's schema gate) keep managing instances. A trigger that
// is missing (a jobs table rebuild drops them) is recreated and the table is
// rebuilt from the payloads.

export const CROSS_WI_IMPORT_SOURCES_TABLE = "job_cross_wi_import_sources";
const SYNC_KEYS = ["_cross_wi_file_syncs", "_cross_wi_file_syncs_applied"];
const TRIGGERS = {
  insert: "posse_cross_wi_import_sources_insert",
  update: "posse_cross_wi_import_sources_update",
};

// The (job id, source id) pairs of one payload. `from` names the row source
// (empty in a trigger); json_each over invalid JSON is an error, so a payload
// that is not valid JSON is read as an empty object.
function sourcePairs({ id, payload, from = "" }) {
  const json = `CASE WHEN json_valid(${payload}) THEN ${payload} ELSE '{}' END`;
  const arrayAt = (key) => `json_type(${json}, '$.${key}') = 'array'`;
  return SYNC_KEYS.flatMap((key) => [
    `SELECT ${id} AS job_id, json_extract(e.value, '$.source_work_item_id') AS source
       FROM ${from} json_each(${json}, '$.${key}') e
       WHERE ${arrayAt(key)} AND e.type = 'object'`,
    `SELECT ${id} AS job_id, json_extract(d.value, '$.source_work_item_id') AS source
       FROM ${from} json_each(${json}, '$.${key}') e, json_each(e.value, '$.required_provenance') d
       WHERE ${arrayAt(key)} AND e.type = 'object'
         AND json_type(e.value, '$.required_provenance') = 'array' AND d.type = 'object'`,
  ]).join("\n     UNION\n     ");
}

function insertPairs(pairs) {
  return `INSERT OR IGNORE INTO ${CROSS_WI_IMPORT_SOURCES_TABLE} (source_work_item_id, job_id)
    SELECT CAST(source AS INTEGER), job_id FROM (${pairs}) WHERE CAST(source AS INTEGER) > 0;`;
}

const mentionsSyncs = (payload) => `COALESCE(instr(${payload}, '_cross_wi_file_syncs'), 0) > 0`;

export function installCrossWiImportSources(db) {
  const present = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE (type = 'table' AND name = ?) OR (type = 'trigger' AND name IN (?, ?))`)
    .all(CROSS_WI_IMPORT_SOURCES_TABLE, TRIGGERS.insert, TRIGGERS.update).map((row) => row.name));
  const complete = present.size === 3;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${CROSS_WI_IMPORT_SOURCES_TABLE} (
      source_work_item_id INTEGER NOT NULL,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      PRIMARY KEY (source_work_item_id, job_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_${CROSS_WI_IMPORT_SOURCES_TABLE}_job ON ${CROSS_WI_IMPORT_SOURCES_TABLE}(job_id);
    CREATE TRIGGER IF NOT EXISTS ${TRIGGERS.insert} AFTER INSERT ON jobs
      WHEN ${mentionsSyncs("NEW.payload_json")}
    BEGIN
      ${insertPairs(sourcePairs({ id: "NEW.id", payload: "NEW.payload_json" }))}
    END;
    CREATE TRIGGER IF NOT EXISTS ${TRIGGERS.update} AFTER UPDATE OF payload_json ON jobs
      WHEN ${mentionsSyncs("OLD.payload_json")} OR ${mentionsSyncs("NEW.payload_json")}
    BEGIN
      DELETE FROM ${CROSS_WI_IMPORT_SOURCES_TABLE} WHERE job_id = OLD.id;
      ${insertPairs(sourcePairs({ id: "NEW.id", payload: "NEW.payload_json" }))}
    END;
  `);
  if (complete) return false;
  db.exec(`
    DELETE FROM ${CROSS_WI_IMPORT_SOURCES_TABLE};
    ${insertPairs(sourcePairs({ id: "j.id", payload: "j.payload_json", from: `(SELECT id, payload_json FROM jobs WHERE ${mentionsSyncs("payload_json")}) j,` }))}
  `);
  return true;
}
