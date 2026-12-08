PRAGMA foreign_keys = ON;

-- Schema version sentinel. Bumped when host-schema changes ship.
-- Existing installs that read a lower value should run HOST_MIGRATIONS
-- from lib/domains/atlas/functions/v2/contracts/ddl/host-migrations/index.js to
-- upgrade in place. Fresh installs created from this file pick up the
-- end-state directly.
--   1 = pre-ATLAS-v2 schema (implicit; older DBs return 0 by default).
--   7 = + bridge change tracking for read-only stream cursors.
--   8 = + durable human-gate and assessment lifecycle state.
--  10 = + durable bridge command idempotency results.
--  11 = + disabled waiting-lane preparation contracts and durable state.
--  12 = + durable shared-trunk merge journal and advisory claim mirrors.
--  13 = + durable live pairing-session journal.
--  14 = + canonical parentage for child provider calls.
--  15 = + web-research child provider-call parentage.
--  16 = + pending shared-session enrollment phase.
--  17 = + session identity, policy, scope, and provenance state.
--  18 = + authoritative cross-instance work-item delegation journal.
--  19 = + investigating research and claim-review agent-call child kinds.
--  20 = + Team submission approval policy and publication mode state.
-- 21 = terminal abandoned shared-trunk merge operations
-- 22 = interrupted agent-call terminal state
PRAGMA user_version = 27;

CREATE TABLE IF NOT EXISTS bridge_command_results (
  command_id TEXT PRIMARY KEY,
  command_name TEXT NOT NULL,
  args_json TEXT NOT NULL CHECK (json_valid(args_json)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','completed')),
  ack_json TEXT CHECK (ack_json IS NULL OR json_valid(ack_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bridge_command_results_state_updated
  ON bridge_command_results(state, updated_at);

CREATE TABLE IF NOT EXISTS work_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id TEXT UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued','planning','planned','running','blocked','waiting_on_human','waiting_on_review','complete','failed','canceled')
  ),
  source TEXT,
  requested_by TEXT,
  mode TEXT NOT NULL DEFAULT 'build' CHECK (mode IN ('build','image','report')),
  governance_tier TEXT NOT NULL DEFAULT 'mvp' CHECK (governance_tier IN ('prototype', 'mvp', 'production')),
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  session_recycle TEXT CHECK (session_recycle IN ('on','off') OR session_recycle IS NULL),
  research_skipped INTEGER NOT NULL DEFAULT 0,
  research_skip_reason TEXT,
  branch_name TEXT,
  merge_base_hash TEXT,
  merge_state TEXT CHECK (merge_state IN ('pending_review', 'merge_authorized', 'merged', 'merge_failed') OR merge_state IS NULL),
  plan_approval_state TEXT NOT NULL DEFAULT 'not_required' CHECK (
    plan_approval_state IN ('not_required', 'pending', 'approved', 'rejected')
  ),
  plan_rejection_feedback TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  bridge_change_seq INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_work_items_status_priority
  ON work_items(status, priority, created_at);

CREATE INDEX IF NOT EXISTS idx_work_items_created_at
  ON work_items(created_at);

CREATE INDEX IF NOT EXISTS idx_work_items_status_created
  ON work_items(status, created_at);

CREATE INDEX IF NOT EXISTS idx_work_items_updated_id
  ON work_items(updated_at, id);

CREATE INDEX IF NOT EXISTS idx_work_items_bridge_change_seq
  ON work_items(bridge_change_seq);

CREATE TABLE IF NOT EXISTS work_item_repositories (
  work_item_id INTEGER NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  source_commit TEXT,
  target_branch TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  merge_state TEXT NOT NULL CHECK (merge_state IN ('prepared', 'merged')),
  merged_commit TEXT NOT NULL,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (work_item_id, repository, branch_name)
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  parent_job_id INTEGER,

  job_type TEXT NOT NULL CHECK (
    job_type IN ('research','plan','delegate','dev','assess','fix','summarize','human_input','artificer','promote','preflight','atlas_warm','waiting_lane_prepare')
  ),

  title TEXT NOT NULL,

  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'leased',
      'running',
      'awaiting_assessment',
      'blocked',
      'waiting_on_human',
      'waiting_on_review',
      'succeeded',
      'failed',
      'dead_letter',
      'canceled'
    )
  ),

  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),

  planner_complexity_score INTEGER,
  planner_risk_score INTEGER,
  planner_context_score INTEGER,
  planner_failure_cost_score INTEGER,

  model_tier TEXT DEFAULT 'standard' CHECK (model_tier IN ('cheap','standard','strong') OR model_tier IS NULL),
  model_name TEXT,
  provider TEXT,
  reasoning_effort TEXT DEFAULT 'medium' CHECK (reasoning_effort IN ('low','medium','high') OR reasoning_effort IS NULL),
  token_budget_input INTEGER,
  token_budget_output INTEGER,
  context_budget_chars INTEGER,

  max_attempts INTEGER NOT NULL DEFAULT 3,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  assessment_state TEXT NOT NULL DEFAULT 'not_started' CHECK (
    assessment_state IN (
      'not_started','implementation_complete','assessment_pending',
      'assessment_passed','assessment_failed','assessment_needs_human',
      'assessment_unavailable','assessment_waived'
    )
  ),
  assessment_attempt_count INTEGER NOT NULL DEFAULT 0,
  assessment_max_attempts INTEGER NOT NULL DEFAULT 3,
  assessment_last_error TEXT,
  assessment_completed_at TEXT,
  state_version INTEGER NOT NULL DEFAULT 0,
  human_escalation_count INTEGER NOT NULL DEFAULT 0,

  lease_owner TEXT,
  lease_token TEXT UNIQUE,
  lease_expires_at TEXT,

  ready_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  finished_at TEXT,

  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  context_text TEXT,
  skills TEXT,
  last_error TEXT,

  assessor_verdict TEXT NOT NULL DEFAULT 'not_assessed' CHECK (
    assessor_verdict IN ('pass','fail','blocked','needs_replan','needs_review','not_assessed')
  ),
  assessor_confidence TEXT CHECK (assessor_confidence IN ('low','medium','high')),

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  bridge_change_seq INTEGER NOT NULL DEFAULT 0,

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_runnable
  ON jobs(status, ready_at, priority, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_work_item
  ON jobs(work_item_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_work_item_created
  ON jobs(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_job_type_status
  ON jobs(job_type, status, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_status_updated
  ON jobs(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_jobs_updated_id
  ON jobs(updated_at, id);

CREATE INDEX IF NOT EXISTS idx_jobs_bridge_change_seq
  ON jobs(bridge_change_seq);

CREATE INDEX IF NOT EXISTS idx_jobs_lease
  ON jobs(lease_expires_at, status);

CREATE INDEX IF NOT EXISTS idx_jobs_lease_owner
  ON jobs(lease_owner, status);

CREATE INDEX IF NOT EXISTS idx_jobs_parent_job
  ON jobs(parent_job_id);

CREATE TABLE IF NOT EXISTS work_item_delegations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  originator_instance_id TEXT NOT NULL,
  origin_work_item_id INTEGER NOT NULL,
  origin_job_id INTEGER NOT NULL,
  executor_instance_id TEXT,
  local_work_item_id INTEGER,
  local_job_id INTEGER,
  offer_key TEXT NOT NULL UNIQUE CHECK (length(offer_key) = 64),
  packet_oid TEXT,
  claim_oid TEXT,
  job_type TEXT NOT NULL,
  provider TEXT,
  compute_owner TEXT CHECK (compute_owner IS NULL OR compute_owner IN ('host','member')),
  state TEXT NOT NULL CHECK (
    state IN ('offered','claimed','imported','running','merged','failed','recalled')
  ),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_work_item_delegations_session_state
  ON work_item_delegations(session_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_work_item_delegations_origin
  ON work_item_delegations(originator_instance_id, origin_work_item_id);
CREATE INDEX IF NOT EXISTS idx_work_item_delegations_local
  ON work_item_delegations(local_work_item_id, local_job_id);

CREATE TABLE IF NOT EXISTS waiting_lane_preparations (
  work_item_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'requested' CHECK (
    state IN ('requested','preparing_git','waiting_atlas','ready','stale','activating','active','poisoned','retired')
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  demand_reason TEXT NOT NULL CHECK (demand_reason IN ('research','planner','dev','operator')),
  target_branch TEXT NOT NULL,
  worktree_root TEXT,
  project_cwd TEXT,
  ownership_record_id TEXT,
  desired_git_oid TEXT,
  desired_atlas_seq INTEGER CHECK (desired_atlas_seq IS NULL OR desired_atlas_seq >= 0),
  desired_atlas_layer_revision INTEGER CHECK (
    desired_atlas_layer_revision IS NULL OR desired_atlas_layer_revision >= 0
  ),
  desired_atlas_layer_row_count INTEGER CHECK (
    desired_atlas_layer_row_count IS NULL OR desired_atlas_layer_row_count >= 0
  ),
  desired_view_fingerprint TEXT,
  applied_git_oid TEXT,
  applied_atlas_seq INTEGER CHECK (applied_atlas_seq IS NULL OR applied_atlas_seq >= 0),
  applied_atlas_layer_revision INTEGER CHECK (
    applied_atlas_layer_revision IS NULL OR applied_atlas_layer_revision >= 0
  ),
  applied_atlas_layer_row_count INTEGER CHECK (
    applied_atlas_layer_row_count IS NULL OR applied_atlas_layer_row_count >= 0
  ),
  applied_view_fingerprint TEXT,
  git_job_id INTEGER,
  atlas_job_id INTEGER,
  successor_needed INTEGER NOT NULL DEFAULT 0 CHECK (successor_needed IN (0, 1)),
  hot_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hot_paths_json)),
  poisoned_reason TEXT,
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  activated_at TEXT,
  retired_at TEXT,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (git_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (atlas_job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_waiting_lane_state_updated
  ON waiting_lane_preparations(state, updated_at);

CREATE INDEX IF NOT EXISTS idx_waiting_lane_demand
  ON waiting_lane_preparations(target_branch, state, updated_at);

CREATE INDEX IF NOT EXISTS idx_waiting_lane_git_job
  ON waiting_lane_preparations(git_job_id);

CREATE INDEX IF NOT EXISTS idx_waiting_lane_atlas_job
  ON waiting_lane_preparations(atlas_job_id);

CREATE TABLE IF NOT EXISTS human_gates (
  gate_job_id INTEGER PRIMARY KEY,
  gate_kind TEXT NOT NULL,
  contract_version INTEGER NOT NULL DEFAULT 1,
  original_job_id INTEGER,
  generation INTEGER NOT NULL DEFAULT 1,
  gate_state TEXT NOT NULL DEFAULT 'open'
    CHECK (gate_state IN ('open','resolving','resolved','superseded')),
  expected_original_status TEXT,
  allowed_source_states_json TEXT NOT NULL CHECK (json_valid(allowed_source_states_json)),
  allowed_actions_json TEXT NOT NULL CHECK (json_valid(allowed_actions_json)),
  resolution_action TEXT,
  resolution_payload_json TEXT
    CHECK (resolution_payload_json IS NULL OR json_valid(resolution_payload_json)),
  idempotency_key TEXT UNIQUE,
  resolver_lease_token TEXT,
  resolution_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at TEXT,
  FOREIGN KEY (gate_job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (original_job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_human_gates_one_active
  ON human_gates(original_job_id, gate_kind)
  WHERE original_job_id IS NOT NULL
    AND gate_state IN ('open','resolving');

CREATE INDEX IF NOT EXISTS idx_human_gates_state
  ON human_gates(gate_state, updated_at);

CREATE INDEX IF NOT EXISTS idx_human_gates_original
  ON human_gates(original_job_id, generation);

CREATE TABLE IF NOT EXISTS human_gate_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gate_job_id INTEGER NOT NULL,
  operation_key TEXT NOT NULL UNIQUE,
  operation_type TEXT NOT NULL,
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','running','completed','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT,
  FOREIGN KEY (gate_job_id) REFERENCES human_gates(gate_job_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_human_gate_outbox_pending
  ON human_gate_outbox(state, created_at);

CREATE TABLE IF NOT EXISTS file_materializations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  work_item_id INTEGER,
  generation INTEGER NOT NULL DEFAULT 1,
  path TEXT NOT NULL,
  operation_key TEXT NOT NULL UNIQUE,
  created_parent_dirs_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(created_parent_dirs_json)),
  materialized_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  UNIQUE (job_id, generation, path)
);

CREATE INDEX IF NOT EXISTS idx_file_materializations_job
  ON file_materializations(job_id, generation);

CREATE TABLE IF NOT EXISTS bridge_change_sequence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO bridge_change_sequence (id, seq) VALUES (1, 0);

CREATE TRIGGER IF NOT EXISTS posse_bridge_change_work_items_insert
AFTER INSERT ON work_items
FOR EACH ROW
BEGIN
  UPDATE bridge_change_sequence SET seq = seq + 1 WHERE id = 1;
  UPDATE work_items
  SET bridge_change_seq = (SELECT seq FROM bridge_change_sequence WHERE id = 1)
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS posse_bridge_change_work_items_update
AFTER UPDATE ON work_items
FOR EACH ROW
WHEN NEW.bridge_change_seq <= OLD.bridge_change_seq
BEGIN
  UPDATE bridge_change_sequence SET seq = seq + 1 WHERE id = 1;
  UPDATE work_items
  SET bridge_change_seq = (SELECT seq FROM bridge_change_sequence WHERE id = 1)
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS posse_bridge_change_jobs_insert
AFTER INSERT ON jobs
FOR EACH ROW
BEGIN
  UPDATE bridge_change_sequence SET seq = seq + 1 WHERE id = 1;
  UPDATE jobs
  SET bridge_change_seq = (SELECT seq FROM bridge_change_sequence WHERE id = 1)
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS posse_bridge_change_jobs_update
AFTER UPDATE ON jobs
FOR EACH ROW
WHEN NEW.bridge_change_seq <= OLD.bridge_change_seq
BEGIN
  UPDATE bridge_change_sequence SET seq = seq + 1 WHERE id = 1;
  UPDATE jobs
  SET bridge_change_seq = (SELECT seq FROM bridge_change_sequence WHERE id = 1)
  WHERE id = NEW.id;
END;


CREATE TABLE IF NOT EXISTS job_dependencies (
  job_id INTEGER NOT NULL,
  depends_on_job_id INTEGER NOT NULL,
  dependency_kind TEXT NOT NULL DEFAULT 'hard' CHECK (dependency_kind IN ('hard','soft')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (job_id, depends_on_job_id),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_job_id) REFERENCES jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_job_deps_depends_on
  ON job_dependencies(depends_on_job_id);

CREATE INDEX IF NOT EXISTS idx_job_deps_job_kind
  ON job_dependencies(job_id, dependency_kind);


CREATE TABLE IF NOT EXISTS job_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  attempt_number INTEGER NOT NULL,
  attempt_kind TEXT NOT NULL DEFAULT 'implementation' CHECK (
    attempt_kind IN ('implementation','assessment','human')
  ),
  worker_type TEXT NOT NULL CHECK (worker_type IN ('researcher','planner','delegator','dev','assessor','system','human','artificer','preflight')),
  model_name TEXT,
  reasoning_effort TEXT CHECK (reasoning_effort IN ('low','medium','high')),

  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  duration_ms INTEGER,

  status TEXT NOT NULL DEFAULT 'running' CHECK (
    status IN ('running','succeeded','failed','interrupted','blocked','canceled')
  ),

  prompt_chars INTEGER,
  output_chars INTEGER,
  estimated_input_tokens INTEGER,
  estimated_output_tokens INTEGER,

  prompt_artifact_id INTEGER,
  output_artifact_id INTEGER,

  error_text TEXT,
  notes TEXT,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  commit_hash TEXT,
  commit_base_hash TEXT,
  session_id INTEGER,
  session_lease_token TEXT,
  session_hop_count INTEGER,

  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES job_sessions(id) ON DELETE SET NULL,
  UNIQUE (job_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_job_attempts_job
  ON job_attempts(job_id, started_at);

CREATE INDEX IF NOT EXISTS idx_job_attempts_status
  ON job_attempts(status, started_at);


CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,

  artifact_type TEXT NOT NULL CHECK (
    artifact_type IN ('prompt','response','task_spec','review','summary','diff','log','human_answer','report','nudge','plan_primary','plan_redteam','plan_synthesis','web_fetch_cache','other')
  ),

  storage_kind TEXT NOT NULL DEFAULT 'inline' CHECK (
    storage_kind IN ('inline','file_path','url')
  ),

  mime_type TEXT,
  file_path TEXT,
  url TEXT,

  content_long TEXT,
  content_json TEXT CHECK (content_json IS NULL OR json_valid(content_json)),
  sha256 TEXT,
  byte_size INTEGER,

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_job
  ON artifacts(job_id, artifact_type, created_at);

CREATE INDEX IF NOT EXISTS idx_artifacts_attempt
  ON artifacts(attempt_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_work_item
  ON artifacts(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_artifacts_sha256
  ON artifacts(sha256);


CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,

  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (
    actor_type IN ('system','scheduler','planner','researcher','dev','assessor','human','worker','delegator','artificer','preflight','atlas')
  ),
  actor_id TEXT,

  message TEXT,
  event_json TEXT CHECK (event_json IS NULL OR json_valid(event_json)),

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  -- Telemetry export claim (lib/shared/telemetry/functions/db-tail.js).
  export_state TEXT NOT NULL DEFAULT 'pending',
  export_claim_token TEXT,
  export_claimed_at TEXT,
  export_run_id TEXT,

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_events_job_created
  ON events(job_id, created_at);

CREATE INDEX IF NOT EXISTS idx_events_work_item_created
  ON events(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_events_type_created
  ON events(event_type, created_at);

CREATE INDEX IF NOT EXISTS idx_events_created_at
  ON events(created_at);

CREATE INDEX IF NOT EXISTS idx_events_work_item_type
  ON events(work_item_id, event_type);

CREATE TABLE IF NOT EXISTS session_lanes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER NOT NULL,
  lane TEXT NOT NULL,
  provider TEXT NOT NULL,
  skill_key TEXT NOT NULL DEFAULT '',
  contract_fingerprint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','invalidated','expired','failed')),
  reset_generation INTEGER NOT NULL DEFAULT 0,
  lock_reason TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  invalidated_at TEXT,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_lanes_lookup
  ON session_lanes(work_item_id, lane, skill_key, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_session_lanes_unique_active
  ON session_lanes(work_item_id, lane, skill_key)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS job_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lane_id INTEGER NOT NULL,
  work_item_id INTEGER NOT NULL,
  lane TEXT NOT NULL,
  provider TEXT NOT NULL,
  skill_key TEXT NOT NULL DEFAULT '',
  handle TEXT NOT NULL,
  parent_job_id INTEGER,
  hop_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','invalidated','failed')),
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT,
  leased_by INTEGER,
  lease_token TEXT,
  lease_expires_at TEXT,
  last_agent_call_id INTEGER,
  FOREIGN KEY (lane_id) REFERENCES session_lanes(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (leased_by) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (last_agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_job_sessions_lookup
  ON job_sessions(work_item_id, lane, provider, skill_key, status);

CREATE INDEX IF NOT EXISTS idx_job_sessions_lane_status
  ON job_sessions(lane_id, status, last_used_at);

CREATE INDEX IF NOT EXISTS idx_job_sessions_lease
  ON job_sessions(leased_by, lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_job_sessions_status_lease
  ON job_sessions(status, lease_expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_job_sessions_unique_active
  ON job_sessions(lane_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS session_recycle_savings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  work_item_id INTEGER NOT NULL,
  lane_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  skill_key TEXT NOT NULL DEFAULT '',
  hop_count INTEGER NOT NULL,
  tokens_resume INTEGER NOT NULL,
  tokens_fresh_estimate INTEGER NOT NULL,
  tokens_saved INTEGER NOT NULL,
  estimate_method TEXT NOT NULL DEFAULT 'unknown',
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (lane_id) REFERENCES session_lanes(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES job_sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_recycle_savings_work_item
  ON session_recycle_savings(work_item_id, recorded_at);

CREATE INDEX IF NOT EXISTS idx_session_recycle_savings_provider
  ON session_recycle_savings(provider, role, recorded_at);

CREATE TABLE IF NOT EXISTS scheduler_locks (
  lock_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json))
);

CREATE INDEX IF NOT EXISTS idx_scheduler_locks_expires_at
  ON scheduler_locks(expires_at);

CREATE TABLE IF NOT EXISTS work_item_file_locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  lock_kind TEXT NOT NULL CHECK (lock_kind IN ('file','root')),
  source_job_id INTEGER,
  acquired_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  released_at TEXT,
  release_reason TEXT,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (source_job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_wi_file_locks_active_path
  ON work_item_file_locks(path, lock_kind, released_at);

CREATE INDEX IF NOT EXISTS idx_wi_file_locks_wi_active
  ON work_item_file_locks(work_item_id, released_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wi_file_locks_unique_active
  ON work_item_file_locks(work_item_id, path, lock_kind)
  WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS job_file_locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  work_item_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  lock_kind TEXT NOT NULL CHECK (lock_kind IN ('file','root')),
  acquired_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  released_at TEXT,
  release_reason TEXT,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),

  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_job_file_locks_active_path
  ON job_file_locks(path, lock_kind, released_at);

CREATE INDEX IF NOT EXISTS idx_job_file_locks_job_active
  ON job_file_locks(job_id, released_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_job_file_locks_unique_active
  ON job_file_locks(job_id, path, lock_kind)
  WHERE released_at IS NULL;


CREATE TABLE IF NOT EXISTS agent_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,
  parent_agent_call_id INTEGER,
  child_kind TEXT CHECK (child_kind IS NULL OR child_kind IN ('citation','research','web_research','research_claim_review','final_review')),

  role TEXT NOT NULL,
  model_tier TEXT NOT NULL,
  model_name TEXT,
  activity TEXT,

  prompt_chars INTEGER,
  output_chars INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_output_tokens INTEGER,
  cached_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,

  max_turns_configured INTEGER,
  turn_limit_mode TEXT,
  turns_used INTEGER,
  max_output_tokens_configured INTEGER,
  output_truncated INTEGER NOT NULL DEFAULT 0 CHECK (output_truncated IN (0,1)),
  output_limit_reason TEXT,

  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  duration_ms INTEGER,

  exit_code INTEGER,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','timeout','interrupted')),
  error_text TEXT,

  provider TEXT DEFAULT 'claude',
  prior_session_handle TEXT,
  session_handle TEXT,
  atlas_method TEXT,
  atlas_prefetch_status TEXT,
  skills TEXT,
  cost_estimate_usd REAL,
  provider_usage_status TEXT,
  billing_precision TEXT,
  pricing_basis TEXT,
  exact_billable_input_tokens REAL,
  long_context_tier_input_tokens INTEGER,
  provider_request_duration_ms INTEGER,
  usage_segment_count INTEGER,
  tool_call_count INTEGER,
  originator_instance_id TEXT,
  executor_instance_id TEXT,
  reasoning_effort TEXT DEFAULT 'medium',
  extended_thinking INTEGER NOT NULL DEFAULT 0 CHECK (extended_thinking IN (0,1)),

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL,
  FOREIGN KEY (parent_agent_call_id) REFERENCES agent_calls(id) ON DELETE CASCADE,
  CHECK (
    (parent_agent_call_id IS NULL AND child_kind IS NULL)
    OR (parent_agent_call_id IS NOT NULL AND child_kind IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_agent_calls_job
  ON agent_calls(job_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_calls_role
  ON agent_calls(role, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_calls_work_item
  ON agent_calls(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_calls_atlas_prefetch
  ON agent_calls(role, atlas_prefetch_status);

CREATE INDEX IF NOT EXISTS idx_agent_calls_parent
  ON agent_calls(parent_agent_call_id, created_at);

-- Serves the provider usage summary read, whose predicate is written exactly
-- as LOWER(TRIM(provider)) = ? AND created_at >= ?.
CREATE INDEX IF NOT EXISTS idx_agent_calls_provider_created
  ON agent_calls(LOWER(TRIM(provider)), created_at);

CREATE TABLE IF NOT EXISTS provider_usage_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_call_id INTEGER NOT NULL,
  request_ordinal INTEGER NOT NULL CHECK (request_ordinal > 0),
  provider TEXT NOT NULL,
  model_name TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  request_context_input_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  usage_source TEXT NOT NULL CHECK (usage_source IN ('live','rollout_recovered','aggregate_only')),
  precision TEXT NOT NULL CHECK (precision IN ('exact','recovered_exact','aggregate_only','incomplete')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE CASCADE,
  UNIQUE (agent_call_id, request_ordinal)
);

CREATE TABLE IF NOT EXISTS context_budget_checkpoints (
  agent_call_id INTEGER PRIMARY KEY,
  attempt_id INTEGER NOT NULL,
  provider_session_id TEXT NOT NULL,
  sequence_id INTEGER NOT NULL CHECK (sequence_id > 0),
  provider TEXT NOT NULL,
  model_name TEXT NOT NULL,
  request_context_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens_since_request INTEGER NOT NULL DEFAULT 0,
  precision TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_reaccess_authorizations (
  token_hash TEXT PRIMARY KEY,
  work_item_id INTEGER,
  job_id INTEGER NOT NULL,
  attempt_id INTEGER NOT NULL,
  agent_call_id INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL,
  coverage_observation_id INTEGER,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  consumed_at TEXT,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE CASCADE,
  FOREIGN KEY (coverage_observation_id) REFERENCES job_observations(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS agent_handoff_packets (
  agent_call_id INTEGER PRIMARY KEY,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,
  role TEXT NOT NULL,
  profile TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('staged','committed','rejected')),
  materialized_packet_json TEXT NOT NULL CHECK (json_valid(materialized_packet_json)),
  packet_digest TEXT NOT NULL CHECK (length(packet_digest) = 64),
  evidence_chars INTEGER NOT NULL DEFAULT 0,
  stage_count INTEGER NOT NULL DEFAULT 1,
  continuation_prose_chars INTEGER NOT NULL DEFAULT 0,
  rejection_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  committed_at TEXT,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_handoff_packets_job
  ON agent_handoff_packets(job_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_handoff_packets_status
  ON agent_handoff_packets(status, created_at);

CREATE TABLE IF NOT EXISTS agent_interactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,
  agent_call_id INTEGER,
  parent_id INTEGER,

  direction TEXT NOT NULL CHECK (direction IN ('user_to_agent','agent_to_user','system_to_agent')),
  kind TEXT NOT NULL CHECK (kind IN ('nudge','question','answer','activity','status_request','scope_request','approval')),
  blocking_policy TEXT NOT NULL DEFAULT 'none' CHECK (blocking_policy IN ('none','checkpoint','wait')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','applied','answered','canceled','expired','superseded')),
  source TEXT,
  author TEXT,
  body TEXT,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  ack_state TEXT NOT NULL DEFAULT 'pending' CHECK (ack_state IN ('pending','acknowledged','not_applicable')),
  ack_decision TEXT CHECK (ack_decision IS NULL OR ack_decision IN ('accepted','rejected','deferred')),
  ack_reason TEXT,
  acknowledged_at TEXT,

  first_applied_at TEXT,
  last_applied_at TEXT,
  answered_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL,
  FOREIGN KEY (parent_id) REFERENCES agent_interactions(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_interactions_job_status
  ON agent_interactions(job_id, status, blocking_policy);

CREATE INDEX IF NOT EXISTS idx_agent_interactions_work_item_created
  ON agent_interactions(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_interactions_agent_call_created
  ON agent_interactions(agent_call_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_interactions_parent
  ON agent_interactions(parent_id);

CREATE INDEX IF NOT EXISTS idx_agent_interactions_kind_status
  ON agent_interactions(kind, status, created_at);

-- Serves the operator action lookup, whose predicate is written exactly as
-- kind IN ('approval', 'nudge') AND json_extract(metadata_json, '$.work_item_action.action_id') = ?.
CREATE INDEX IF NOT EXISTS idx_agent_interactions_action_id
  ON agent_interactions(json_extract(metadata_json, '$.work_item_action.action_id'))
  WHERE kind IN ('approval', 'nudge');

CREATE TABLE IF NOT EXISTS agent_interaction_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  interaction_id INTEGER NOT NULL,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,
  agent_call_id INTEGER,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  result TEXT NOT NULL DEFAULT 'included' CHECK (result IN ('included','skipped','expired')),
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),

  FOREIGN KEY (interaction_id) REFERENCES agent_interactions(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL,
  UNIQUE(interaction_id, attempt_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_interaction_applications_attempt
  ON agent_interaction_applications(attempt_id, applied_at);

CREATE INDEX IF NOT EXISTS idx_agent_interaction_applications_interaction
  ON agent_interaction_applications(interaction_id, applied_at);


-- Hash-store citation substrate. The orchestrator owns only alias minting in
-- hash_ref_aliases; payload/descriptor data lives in the owning object table.
CREATE TABLE IF NOT EXISTS hash_ref_aliases (
  ref TEXT PRIMARY KEY,
  width INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_hash_ref_aliases_width
  ON hash_ref_aliases(width, created_at);

CREATE TABLE IF NOT EXISTS work_item_hash_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER NOT NULL,
  job_id INTEGER,
  attempt_id INTEGER,
  agent_call_id INTEGER,
  ref TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  object_type TEXT NOT NULL DEFAULT 'text',
  source TEXT,
  entry_kind TEXT NOT NULL DEFAULT 'materialized' CHECK (entry_kind IN ('materialized','descriptor')),
  payload_text TEXT,
  descriptor_json TEXT CHECK (descriptor_json IS NULL OR json_valid(descriptor_json)),
  fingerprint_json TEXT CHECK (fingerprint_json IS NULL OR json_valid(fingerprint_json)),
  note TEXT,
  size_chars INTEGER NOT NULL DEFAULT 0,
  version_id TEXT,
  recomputable INTEGER NOT NULL DEFAULT 0 CHECK (recomputable IN (0, 1)),
  degraded INTEGER NOT NULL DEFAULT 0 CHECK (degraded IN (0, 1)),
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL,
  FOREIGN KEY (ref) REFERENCES hash_ref_aliases(ref) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_work_item_hash_refs_ref
  ON work_item_hash_refs(ref);

CREATE INDEX IF NOT EXISTS idx_work_item_hash_refs_content
  ON work_item_hash_refs(work_item_id, content_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_item_hash_refs_owner_content_unique
  ON work_item_hash_refs(work_item_id, content_hash);

CREATE TABLE IF NOT EXISTS job_hash_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER NOT NULL,
  job_id INTEGER NOT NULL,
  attempt_id INTEGER,
  agent_call_id INTEGER,
  ref TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  object_type TEXT NOT NULL DEFAULT 'text',
  source TEXT,
  entry_kind TEXT NOT NULL DEFAULT 'materialized' CHECK (entry_kind IN ('materialized','descriptor')),
  payload_text TEXT,
  descriptor_json TEXT CHECK (descriptor_json IS NULL OR json_valid(descriptor_json)),
  fingerprint_json TEXT CHECK (fingerprint_json IS NULL OR json_valid(fingerprint_json)),
  note TEXT,
  size_chars INTEGER NOT NULL DEFAULT 0,
  version_id TEXT,
  recomputable INTEGER NOT NULL DEFAULT 0 CHECK (recomputable IN (0, 1)),
  degraded INTEGER NOT NULL DEFAULT 0 CHECK (degraded IN (0, 1)),
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL,
  FOREIGN KEY (ref) REFERENCES hash_ref_aliases(ref) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_job_hash_refs_ref
  ON job_hash_refs(ref);

CREATE INDEX IF NOT EXISTS idx_job_hash_refs_content
  ON job_hash_refs(job_id, content_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_job_hash_refs_owner_content_unique
  ON job_hash_refs(job_id, content_hash);

CREATE TABLE IF NOT EXISTS agent_run_hash_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER NOT NULL,
  agent_call_id INTEGER,
  ref TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  object_type TEXT NOT NULL DEFAULT 'text',
  source TEXT,
  entry_kind TEXT NOT NULL DEFAULT 'materialized' CHECK (entry_kind IN ('materialized','descriptor')),
  payload_text TEXT,
  descriptor_json TEXT CHECK (descriptor_json IS NULL OR json_valid(descriptor_json)),
  fingerprint_json TEXT CHECK (fingerprint_json IS NULL OR json_valid(fingerprint_json)),
  note TEXT,
  size_chars INTEGER NOT NULL DEFAULT 0,
  version_id TEXT,
  recomputable INTEGER NOT NULL DEFAULT 0 CHECK (recomputable IN (0, 1)),
  degraded INTEGER NOT NULL DEFAULT 0 CHECK (degraded IN (0, 1)),
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_call_id) REFERENCES agent_calls(id) ON DELETE SET NULL,
  FOREIGN KEY (ref) REFERENCES hash_ref_aliases(ref) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_run_hash_refs_ref
  ON agent_run_hash_refs(ref);

CREATE INDEX IF NOT EXISTS idx_agent_run_hash_refs_content
  ON agent_run_hash_refs(attempt_id, content_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_run_hash_refs_owner_content_unique
  ON agent_run_hash_refs(attempt_id, content_hash);


-- ═════════════════════════════════════════════════════════════════════════════
-- RUN INSIGHTS — Kaizen feedback loop (cross-run learning)
-- ═════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS run_insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,

  insight_type TEXT NOT NULL CHECK (
    insight_type IN ('decision','pattern','failure','human_override','scope_issue','performance','information_request')
  ),

  summary TEXT NOT NULL,
  detail TEXT,
  insight_kind TEXT,         -- risk|convention|dependency|test_coupling|user_preference|architecture
  action TEXT,               -- compact reusable guidance distilled from evidence
  confidence TEXT,           -- low|medium|high
  source TEXT,               -- human|kaizen|loopback|test_failure|postmortem
  evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence)),             -- JSON array of historical facts behind the insight
  expires_at TEXT,
  memory_type TEXT,          -- lesson|pattern|enforcement when promoted to durable memory
  promotion_status TEXT,     -- pending|rejected|shadow|promoted|failed|duplicate
  promotion_reason TEXT,
  promoted_memory_id TEXT,
  rejection_reason TEXT,
  file_paths TEXT CHECK (file_paths IS NULL OR json_valid(file_paths)),          -- JSON array of affected file paths (for scope-based retrieval)

  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_run_insights_type
  ON run_insights(insight_type, created_at);

CREATE INDEX IF NOT EXISTS idx_run_insights_work_item
  ON run_insights(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_run_insights_promotion_status
  ON run_insights(promotion_status)
  WHERE promotion_status IN ('promoted', 'duplicate');

CREATE INDEX IF NOT EXISTS idx_run_insights_promoted_memory_id
  ON run_insights(promoted_memory_id)
  WHERE promoted_memory_id IS NOT NULL AND trim(promoted_memory_id) != '';


-- Project-wide denormalized context snapshot for startup/admin views
CREATE TABLE IF NOT EXISTS project_context (
  project_key TEXT PRIMARY KEY,
  current_status_summary TEXT,
  blocked_summary TEXT,
  pending_merge_summary TEXT,
  dirty_snapshot_summary TEXT,
  recent_human_summary TEXT,
  recent_failure_summary TEXT,
  startup_digest_path TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);


-- Provider pricing table for cost attribution. Keyed by (provider, model_name)
-- with per-million-token rates in USD. Seed via lib/domains/billing/functions/pricing.js defaults on
-- first lookup; editable by operator via admin/CLI.
CREATE TABLE IF NOT EXISTS provider_pricing (
  provider TEXT NOT NULL,
  model_name TEXT NOT NULL,
  model_tier TEXT,
  input_per_million_usd REAL NOT NULL,
  output_per_million_usd REAL NOT NULL,
  note TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (provider, model_name)
);


-- Deterministic per-job observations for post-mortem debugging
CREATE TABLE IF NOT EXISTS job_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER,
  attempt_id INTEGER,
  observation_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),

  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES job_attempts(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_job_observations_job
  ON job_observations(job_id, created_at);

CREATE INDEX IF NOT EXISTS idx_job_observations_work_item
  ON job_observations(work_item_id, created_at);

CREATE INDEX IF NOT EXISTS idx_job_observations_attempt_type
  ON job_observations(attempt_id, observation_type, id);


-- DB-backed Posse test suites registered through deterministic MCP tools.
-- Test source is private runtime metadata; generated runners execute from a
-- temporary directory and are deleted after each run.
CREATE TABLE IF NOT EXISTS posse_test_suites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  explanation TEXT NOT NULL DEFAULT '',
  created_by_role TEXT,
  created_by_job_id INTEGER,
  created_by_work_item_id INTEGER,
  metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (created_by_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_work_item_id) REFERENCES work_items(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS posse_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  suite_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL CHECK (language IN ('javascript','python')),
  function_name TEXT,
  source TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  target_files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(target_files_json)),
  target_symbols_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(target_symbols_json)),
  target_imports_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(target_imports_json)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  last_run_json TEXT CHECK (last_run_json IS NULL OR json_valid(last_run_json)),
  created_by_role TEXT,
  created_by_job_id INTEGER,
  created_by_work_item_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (suite_id) REFERENCES posse_test_suites(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_work_item_id) REFERENCES work_items(id) ON DELETE SET NULL,
  UNIQUE (suite_id, slug)
);

CREATE TABLE IF NOT EXISTS posse_test_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  suite_id INTEGER NOT NULL,
  test_id INTEGER,
  ok INTEGER NOT NULL CHECK (ok IN (0,1)),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_by_role TEXT,
  created_by_job_id INTEGER,
  created_by_work_item_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (suite_id) REFERENCES posse_test_suites(id) ON DELETE CASCADE,
  FOREIGN KEY (test_id) REFERENCES posse_tests(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_work_item_id) REFERENCES work_items(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_posse_tests_suite_status
  ON posse_tests(suite_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_posse_test_runs_suite
  ON posse_test_runs(suite_id, created_at);

CREATE INDEX IF NOT EXISTS idx_posse_test_runs_test
  ON posse_test_runs(test_id, created_at);


-- Durable journal for the local-candidate -> shared-remote publication gap.
-- `merge_state` remains the user-facing WI lifecycle; these rows record the
-- external Git operation until remote ancestry has been confirmed.
CREATE TABLE IF NOT EXISTS shared_trunk_merge_operations (
  operation_id TEXT PRIMARY KEY,
  work_item_id INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('final','iterative')),
  purpose_key TEXT NOT NULL,
  source_branch TEXT NOT NULL,
  source_sha TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  remote TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  expected_remote_sha TEXT NOT NULL,
  candidate_sha TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('intent','candidate','publish_unknown','deferred','published','abandoned')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE,
  UNIQUE (work_item_id, purpose, purpose_key)
);

CREATE INDEX IF NOT EXISTS idx_shared_trunk_merge_operations_phase
  ON shared_trunk_merge_operations(phase, updated_at);

CREATE INDEX IF NOT EXISTS idx_shared_trunk_merge_operations_work_item
  ON shared_trunk_merge_operations(work_item_id, purpose, updated_at);

-- Posse-to-Posse pairing journal. The short-lived relay credential is kept
-- only while the session is live so interrupted unpair operations can recover.
CREATE TABLE IF NOT EXISTS pairing_sessions (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('host','member')),
  remote_session_id TEXT,
  relay_token TEXT,
  remote_name TEXT NOT NULL,
  remote_url TEXT NOT NULL,
  shared_branch TEXT NOT NULL,
  original_branch TEXT NOT NULL,
  original_head TEXT NOT NULL,
  original_settings_json TEXT NOT NULL CHECK (json_valid(original_settings_json)),
  added_remote_name TEXT,
  added_remote_url TEXT,
  instance_id TEXT,
  scope_set_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope_set_json)),
  compute_policy TEXT NOT NULL DEFAULT 'each-member',
  compute_owner TEXT CHECK (compute_owner IS NULL OR compute_owner IN ('host','member')),
  integration_policy TEXT NOT NULL DEFAULT 'side-trunk',
  enrollment_open INTEGER NOT NULL DEFAULT 1 CHECK (enrollment_open IN (0,1)),
  baseline_oid TEXT,
  origin_remote_name TEXT,
  origin_remote_url TEXT,
  temporary_repository TEXT,
  close_action TEXT NOT NULL DEFAULT 'integrate',
  original_ssh_command TEXT,
  credential_directory TEXT,
  submission_approval_enabled INTEGER NOT NULL DEFAULT 0 CHECK (submission_approval_enabled IN (0,1)),
  submission_approval_revision INTEGER NOT NULL DEFAULT 0 CHECK (submission_approval_revision >= 0),
  team_publication_mode TEXT NOT NULL DEFAULT 'direct' CHECK (team_publication_mode IN ('direct','github-pr')),
  team_publication_revision INTEGER NOT NULL DEFAULT 0 CHECK (team_publication_revision >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('enrolling','pending','active','leaving','restore_blocked','left')),
  process_pid INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pairing_sessions_one_live
  ON pairing_sessions((1))
  WHERE phase IN ('enrolling','pending','active','leaving','restore_blocked');
CREATE INDEX IF NOT EXISTS idx_pairing_sessions_updated
  ON pairing_sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS shared_trunk_peer_claims (
  claim_key TEXT PRIMARY KEY,
  ref_name TEXT NOT NULL,
  object_oid TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  work_item_id INTEGER,
  job_id INTEGER,
  path TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('file','root')),
  lifecycle_kind TEXT NOT NULL CHECK (lifecycle_kind = 'hard'),
  expires_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_trunk_peer_claims_expires
  ON shared_trunk_peer_claims(expires_at);
CREATE INDEX IF NOT EXISTS idx_shared_trunk_peer_claims_path
  ON shared_trunk_peer_claims(path, scope_kind);

CREATE TABLE IF NOT EXISTS shared_trunk_local_claims (
  claim_key TEXT PRIMARY KEY,
  object_oid TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  work_item_id INTEGER,
  job_id INTEGER,
  path TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('file','root')),
  lifecycle_kind TEXT NOT NULL CHECK (lifecycle_kind = 'hard'),
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_trunk_local_claims_expires
  ON shared_trunk_local_claims(expires_at);
CREATE INDEX IF NOT EXISTS idx_shared_trunk_local_claims_path
  ON shared_trunk_local_claims(path, scope_kind);

CREATE TABLE IF NOT EXISTS shared_trunk_claim_deferrals (
  job_id INTEGER NOT NULL,
  work_item_id INTEGER,
  claim_key TEXT NOT NULL,
  claim_identity TEXT NOT NULL,
  first_deferred_at TEXT NOT NULL,
  last_deferred_at TEXT NOT NULL,
  hardened_at TEXT,
  PRIMARY KEY (job_id, claim_key),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_shared_trunk_claim_deferrals_work_item
  ON shared_trunk_claim_deferrals(work_item_id);

-- Opt-in "project database" access tool: per-repo connection + granular grants
-- for the developer's OWN application DB (sqlite/postgres/mysql). Single row.
-- The password is stored here by deliberate operator choice; it is scrubbed
-- from observations/telemetry/logs and never rendered in the settings UI.
CREATE TABLE IF NOT EXISTS project_db_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  db_type TEXT CHECK (db_type IS NULL OR db_type IN ('sqlite', 'postgres', 'mysql')),
  host TEXT,
  port INTEGER,
  database TEXT,
  username TEXT,
  password TEXT,
  permissions TEXT NOT NULL DEFAULT '',
  permissions_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Durable receipts for statements a job ran against the project database.
-- Bound to job and attempt; the planner's direct completion of database-only
-- work and its retry reconciliation gate on these, not on telemetry.
CREATE TABLE IF NOT EXISTS project_db_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER,
  job_id INTEGER NOT NULL,
  attempt_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('write', 'read')),
  verb TEXT NOT NULL,
  tables_json TEXT NOT NULL DEFAULT '[]',
  affected_rows INTEGER,
  statement TEXT NOT NULL,
  db_type TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_project_db_receipts_job
  ON project_db_receipts(job_id, attempt_id, id);

-- Opt-in provider-call admission budgets.

CREATE TABLE IF NOT EXISTS work_item_budgets (
  work_item_id INTEGER PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  limit_usd REAL,
  reservation_usd REAL,
  deadline_at INTEGER,
  paused_reason TEXT,
  audit_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS budget_reservations (
  id TEXT PRIMARY KEY,
  work_item_id INTEGER NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  agent_call_id INTEGER REFERENCES agent_calls(id) ON DELETE SET NULL,
  attempt_id INTEGER REFERENCES job_attempts(id) ON DELETE SET NULL,
  owner_pid INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  role TEXT,
  reserved_usd REAL,
  cost_usd REAL,
  state TEXT NOT NULL CHECK (state IN ('reserved','settled','unknown')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  reconciliation_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_reservations_work_item ON budget_reservations(work_item_id, state);

-- Durable snapshot of a job's closed conversation tool groups
-- (posse.agent_conversation.v1). Job closeout writes them before the
-- job_observations tail prune reclaims the job's rows. Additive and
-- unversioned (installed on every open by agent-tool-groups-schema.js) so
-- mixed-version fleet readers keep their schema gate.
CREATE TABLE IF NOT EXISTS agent_tool_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id INTEGER REFERENCES work_items(id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt_id INTEGER,
  agent_call_id INTEGER,
  parent_agent_call_id INTEGER,
  partition_key TEXT NOT NULL,
  group_seq INTEGER NOT NULL CHECK (group_seq >= 0),
  closed_by TEXT NOT NULL CHECK (closed_by IN ('agent_message','gate','call_end','job_end')),
  closing_entry_id TEXT,
  closed_at TEXT NOT NULL,
  first_observation_id INTEGER,
  last_observation_id INTEGER,
  first_at TEXT,
  last_at TEXT,
  call_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  digest_json TEXT NOT NULL CHECK (json_valid(digest_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (job_id, partition_key, group_seq)
);
CREATE INDEX IF NOT EXISTS idx_agent_tool_groups_work_item
  ON agent_tool_groups(work_item_id, closed_at);
