CREATE TABLE active_runs (
  conversation_key TEXT PRIMARY KEY NOT NULL,
  surface TEXT NOT NULL,
  space_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  is_private INTEGER NOT NULL DEFAULT 0,
  privacy_unverified INTEGER NOT NULL DEFAULT 0,
  initiator_json TEXT NOT NULL,
  owner_json TEXT,
  known_users_json TEXT NOT NULL DEFAULT '[]',
  authored_text TEXT NOT NULL DEFAULT '',
  pending_queue_json TEXT NOT NULL DEFAULT '[]',
  delivery_meta_json TEXT NOT NULL,
  status TEXT NOT NULL,
  resume_attempts INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX active_runs_recovery ON active_runs(surface, status, updated_at);
