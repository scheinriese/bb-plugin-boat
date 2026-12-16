// Auto delivery in Your move (docs/team/SPEC.md §5.12): a project that ships
// automatically raises no Ship or Merge rows; each automatic ship shows as
// "Shipped automatically: <title>" with Undo (not counted as waiting), and a
// failure is the one per-item thing that waits on the owner.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import type { TeamState } from "../contract-team.ts";
import { AutoShipLog } from "../src/auto-ship.ts";
import { collectYourMove, type YourMoveTask } from "../src/team/your-move.ts";
import { readAutoShips } from "../src/team/your-move-sources.ts";
import { TaskStore } from "../src/store.ts";
import { yourMoveAction, yourMoveCount } from "../web/team-asks-logic.ts";

const task = (over: Partial<YourMoveTask>): YourMoveTask => ({
  id: "t_one", title: "Sticky header", role: "implement", threadId: "thr_task", orchestratorThreadId: "home-web", projectId: "web",
  prUrl: null, baseBranch: "main", ready: true, canShip: true, needsYou: false, label: "Ready", reason: null, broken: false, error: null,
  at: "2026-12-16T10:00:00.000Z", ...over,
});

test("no Ship or Merge row while the project ships automatically; the per-item rows come back when it doesn't", () => {
  const rows = collectYourMove({
    members: [], asks: [],
    tasks: [
      task({ id: "t_auto", autoShips: true }),
      task({ id: "t_pr", autoShips: true, canShip: false, prUrl: "https://github.com/acme/web/pull/7" }),
      task({ id: "t_manual", autoShips: false }),
    ],
  });
  assert.deepEqual(rows.map((row) => row.key), ["ship:t_manual"]);
});

test("Shipped automatically: one row each with Undo and its project; a failure waits on the owner", () => {
  const rows = collectYourMove({
    members: [], asks: [],
    autoShips: [
      { id: "as_1", kind: "shipped", projectId: "web", taskId: "t_one", title: "Sticky header", at: "2026-12-16T10:00:00.000Z", baseBranch: "main", head: "a".repeat(40), prUrl: null, reviewTaskId: "t_rev", detail: null, orchestratorThreadId: "home-web" },
      { id: "as_2", kind: "merged", projectId: "web", taskId: "t_two", title: "Footer links", at: "2026-12-16T09:00:00.000Z", baseBranch: "main", head: "b".repeat(40), prUrl: "https://github.com/acme/web/pull/7", reviewTaskId: "t_rev2", detail: null, orchestratorThreadId: "home-web" },
      { id: "as_3", kind: "failed", projectId: "web", taskId: "t_three", title: "Cart drawer", at: "2026-12-16T08:00:00.000Z", baseBranch: "main", head: null, prUrl: null, reviewTaskId: "t_rev3", detail: "Couldn't ship: the push was refused", orchestratorThreadId: "home-web" },
    ],
  });
  assert.deepEqual(rows.map((row) => [row.kind, row.title, row.detail]), [
    ["shipped", "Shipped automatically: Sticky header", "Pushed aaaaaaa to main after independent review t_rev"],
    ["shipped", "Shipped automatically: Footer links", "Merged PR #7 into main after independent review t_rev2"],
    ["blocker", "Auto-ship failed: Cart drawer", "Couldn't ship: the push was refused"],
  ]);
  assert.deepEqual([rows[0]!.autoShipId, rows[0]!.projectId], ["as_1", "web"]);
  assert.deepEqual(yourMoveAction(rows[0]!), { kind: "undo", autoShipId: "as_1", projectId: "web" });
  assert.deepEqual(yourMoveAction(rows[2]!), { kind: "open-thread", threadId: "home-web" });
  // Only the failure waits on the owner.
  assert.equal(yourMoveCount({ enabled: true, yourMove: rows } as TeamState), 1);
});

test("the rows come from the audit: the last day's ships not undone, and failures not followed by a ship", () => {
  const db = new DatabaseSync(":memory:");
  for (const statement of TaskStore.migrations()) db.exec(statement);
  const handle = () => db as unknown as Database.Database;
  const log = new AutoShipLog(handle);
  const store = new TaskStore(handle);
  const failed = log.add({ projectId: "web", kind: "failed", by: "plugin", taskId: "t_one", title: "Sticky header", detail: "refused" });
  const shipped = log.add({ projectId: "web", kind: "shipped", by: "plugin", taskId: "t_one", title: "Sticky header", baseBranch: "main" });
  const undone = log.add({ projectId: "web", kind: "shipped", by: "plugin", taskId: "t_two", title: "Footer" });
  log.undone(undone.id, "f".repeat(40));
  const alone = log.add({ projectId: "web", kind: "failed", by: "plugin", taskId: "t_three", title: "Cart" });
  const old = log.add({ projectId: "web", kind: "shipped", by: "plugin", taskId: "t_four", title: "Old" });
  db.prepare("UPDATE auto_ship_log SET data = json_set(data, '$.at', ?) WHERE id = ?").run("2026-01-01T00:00:00.000Z", old.id);
  const runtime = { service: { store }, autoShip: { log } } as never;
  assert.deepEqual(readAutoShips(runtime).map((entry) => entry.id).sort(), [alone.id, shipped.id].sort());
  assert.ok(failed.id);
});

test("review round 4: a partial ship's landed repo, logged in the same millisecond as its failure, doesn't hide the failure", () => {
  const db = new DatabaseSync(":memory:");
  for (const statement of TaskStore.migrations()) db.exec(statement);
  const handle = () => db as unknown as Database.Database;
  const log = new AutoShipLog(handle);
  const store = new TaskStore(handle);
  const runtime = { service: { store }, autoShip: { log } } as never;
  const at = new Date(Date.now() - 60_000).toISOString();
  const tie = (id: string) => db.prepare("UPDATE auto_ship_log SET data = json_set(data, '$.at', ?), created_at = ? WHERE id = ?").run(at, at, id);
  // What failed() logs: the landed repo first, then the failure, with the same timestamp.
  const landed = log.add({ projectId: "web", kind: "shipped", by: "plugin", taskId: "t_both", title: "Two repos", repo: "acme/web", baseBranch: "main" });
  const failure = log.add({ projectId: "web", kind: "failed", by: "plugin", taskId: "t_both", title: "Two repos", detail: "Couldn't ship acme/billing" });
  tie(landed.id);
  tie(failure.id);
  assert.deepEqual(readAutoShips(runtime).map((entry) => [entry.id, entry.kind]), [[failure.id, "failed"], [landed.id, "shipped"]]);
  // A ship of the same task logged after the failure settles it, even in the same millisecond.
  const retried = log.add({ projectId: "web", kind: "shipped", by: "plugin", taskId: "t_both", title: "Two repos", repo: "acme/billing", baseBranch: "main" });
  tie(retried.id);
  assert.deepEqual(readAutoShips(runtime).map((entry) => entry.id), [retried.id, landed.id]);
});
