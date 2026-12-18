CREATE TABLE local_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  origin_surface TEXT NOT NULL,
  origin_conversation_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  thread_id TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_local_tasks_status ON local_tasks (status);
