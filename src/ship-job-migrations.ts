// Ships on their way (src/ship-jobs.ts), appended after auto delivery's; never insert into the list.
export const SHIP_JOB_MIGRATIONS = [
  // One row per task while its ship runs: a row left at the plugin's start is a ship a restart cut off.
  `CREATE TABLE IF NOT EXISTS ship_jobs (task_id TEXT PRIMARY KEY, data TEXT NOT NULL, started_at TEXT NOT NULL)`,
  // How long a ship with checks took last, per repo and base branch: the "about N min" a new one says.
  `CREATE TABLE IF NOT EXISTS ship_times (key TEXT PRIMARY KEY, ms INTEGER NOT NULL, at TEXT NOT NULL)`,
];
