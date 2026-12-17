// Rollback safety for the append-only migration list, on the SDK's fake host:
// a database migrated by this version still accepts the previous version's
// list (its prefix), and upgrading again applies nothing twice. This does not
// exercise a real bb host's storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { AUTO_SHIP_MIGRATIONS, TaskStore } from "../src/store.ts";
import { TEAM_MIGRATIONS } from "../src/team/store.ts";
import { SHIP_JOB_MIGRATIONS } from "../src/ship-job-migrations.ts";
import { SAME_WORK_START_QUEUE_MIGRATIONS } from "../src/start-queue-migrations.ts";

test("new migrations are appended after Team's, so the previous version's list still runs against a migrated database", () => {
  const { bb } = createFakePluginHost({ pluginId: "boat" });
  const db = bb.storage.database();
  const all = TaskStore.migrations();
  // 0.3.0's list ended with Team's statements; auto delivery's come after them, then ships on their way, then same-work queue links.
  const sameWork = all.length - SAME_WORK_START_QUEUE_MIGRATIONS.length;
  assert.deepEqual(all.slice(sameWork), SAME_WORK_START_QUEUE_MIGRATIONS, "same-work queue links add statements only at the end");
  const jobs = sameWork - SHIP_JOB_MIGRATIONS.length;
  assert.deepEqual(all.slice(jobs, sameWork), SHIP_JOB_MIGRATIONS, "ships on their way keep their place");
  const previous = jobs - AUTO_SHIP_MIGRATIONS.length;
  assert.deepEqual(all.slice(previous, jobs), AUTO_SHIP_MIGRATIONS, "auto delivery's statements keep their place");
  assert.deepEqual(all.slice(previous - TEAM_MIGRATIONS.length, previous), TEAM_MIGRATIONS, "Team's statements keep their place");
  bb.storage.migrate(db, all);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'team_%' OR name LIKE 'auto_ship_%' OR name LIKE 'ship_%') ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  assert.deepEqual(tables, ["auto_ship_log", "auto_ship_state", "ship_jobs", "ship_times", "team_confirm_tokens", "team_events", "team_records", "team_settings"]);
  const columns = (db.prepare("SELECT name FROM pragma_table_info('start_queue')").all() as { name: string }[]).map((c) => c.name);
  assert.ok(columns.includes("linked_task_id") && columns.includes("kept_task_ids"));
  // The previous versions against this database, then this one again: nothing runs twice.
  bb.storage.migrate(db, all.slice(0, sameWork));
  bb.storage.migrate(db, all.slice(0, jobs));
  bb.storage.migrate(db, all.slice(0, previous));
  bb.storage.migrate(db, all.slice(0, previous - TEAM_MIGRATIONS.length));
  bb.storage.migrate(db, all);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM _bb_migrations").get() as { n: number }).n, all.length);
});
