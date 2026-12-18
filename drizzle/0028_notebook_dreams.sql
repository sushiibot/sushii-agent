CREATE TABLE memory_candidates (
  guild_id TEXT NOT NULL,
  thread_id TEXT PRIMARY KEY NOT NULL,
  first_message TEXT NOT NULL,
  last_message TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  next_attempt INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE memory_undo (
  id TEXT PRIMARY KEY NOT NULL,
  guild_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  notice_id TEXT NOT NULL,
  title TEXT NOT NULL,
  previous TEXT,
  saved_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX memory_candidates_due ON memory_candidates(next_attempt);
