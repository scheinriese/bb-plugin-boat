export const START_QUEUE_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS start_queue (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, input TEXT NOT NULL, digest TEXT NOT NULL, parent_generation TEXT, reserved_task_id TEXT NOT NULL, task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message TEXT NOT NULL, resets_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS start_queue_state ON start_queue(state, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS start_queue_pending_digest ON start_queue(digest) WHERE state IN ('waiting','dispatching')`,
];

// Appended after the existing migration list; never insert into that list.
export const SCOPED_START_QUEUE_MIGRATIONS = [
  `ALTER TABLE start_queue ADD COLUMN claude_paid_consent TEXT`,
];

// Appended after every other migration (src/store.ts); never insert into it.
// A start that may be a waiting request's work ties it here until the owner
// chooses; the tasks they kept it queued despite are remembered.
export const SAME_WORK_START_QUEUE_MIGRATIONS = [
  `ALTER TABLE start_queue ADD COLUMN linked_task_id TEXT`,
  `ALTER TABLE start_queue ADD COLUMN kept_task_ids TEXT`,
];
