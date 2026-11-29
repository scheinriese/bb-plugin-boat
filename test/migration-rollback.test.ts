// Rollback safety for the append-only migration list, on the SDK's fake host:
// a database migrated by this version still accepts the previous version's
// list (its prefix), and upgrading again applies nothing twice. This does not
// exercise a real bb host's storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { TaskStore } from "../src/store.ts";
import { TEAM_MIGRATIONS } from "../src/team/store.ts";

test("Team's migrations are appended last, so the previous version's list still runs against a migrated database", () => {
  const { bb } = createFakePluginHost({ pluginId: "boat" });
  const db = bb.storage.database();
  const all = TaskStore.migrations();
  assert.deepEqual(all.slice(-TEAM_MIGRATIONS.length), TEAM_MIGRATIONS, "Team adds statements only at the end");
  bb.storage.migrate(db, all);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'team_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  assert.deepEqual(tables, ["team_confirm_tokens", "team_events", "team_records", "team_settings"]);
  bb.storage.migrate(db, all.slice(0, all.length - TEAM_MIGRATIONS.length));
  bb.storage.migrate(db, all);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM _bb_migrations").get() as { n: number }).n, all.length);
});
