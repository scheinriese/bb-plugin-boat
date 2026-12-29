// Most urgent first, in the tray and in Today's Your move (docs/team/SPEC.md
// §5.9): what's due, soonest first, with reviewed work ready to ship; then
// decisions; housekeeping in a folded Cleanup group; and whatever has waited
// over a week with no due time in a folded Older group. A due ask is never
// left for Show all. All names are fictional.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryStore } from "./fakes.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { collectYourMove, type YourMoveSources } from "../src/team/your-move.ts";
import { recentlyRetired, sortAsks, trayModel, TRAY_VISIBLE, yourMoveSections, housekeepingAsks } from "../web/team-asks-logic.ts";
import type { Ask, TeamState } from "../contract-team.ts";

const NOW = "2026-11-26T09:00:00.000Z";
const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
const hoursFromNow = (hours: number) => new Date(Date.parse(NOW) + hours * 3_600_000).toISOString();
const RETENTION = '"Video pipeline cleanup" hasn\'t shipped, and boat deletes its stopped sandbox in about 3 days. Ship it, or let it go?';

function team() {
  let now = new Date(NOW);
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  const chief = engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  /** An ask created `age` days before NOW. */
  const ask = (title: string, age: number, fields: Record<string, unknown> = {}) => {
    now = new Date(daysAgo(age));
    const created = engine.createAsk({
      memberId: lead.id, threadId: "home-web", verb: "Decide", title, unblocks: "Finishing the web work",
      options: [{ id: "a", label: "Go ahead", effect: "Go ahead", tier: "contained" }, { id: "b", label: "Wait", effect: "Wait", tier: "contained" }],
      secondary: "Not now", ...fields,
    });
    now = new Date(NOW);
    return created;
  };
  const state = (sources: Partial<YourMoveSources> = {}, retiredRows: TeamState["retiredRows"] = []): TeamState => {
    const base = { members: engine.store.list("member"), asks: engine.store.list("ask"), assignments: engine.store.list("assignment") };
    return engine.state(false, collectYourMove({ ...base, ...sources }), [], [], [], retiredRows);
  };
  return { engine, chief, lead, ask, state };
}
const now = Date.parse(NOW);
const titles = (asks: readonly Ask[]) => asks.map((a) => a.title);

test("due items sort first, soonest first, and the compact tray shows every one of them", () => {
  const t = team();
  for (let i = 0; i < 5; i++) t.ask(`Decide item ${i + 1}`, 0.5 - i * 0.01);
  t.ask("Due tonight", 0.01, { due: hoursFromNow(10) });
  t.ask("Due in an hour", 0.02, { due: hoursFromNow(1) });
  t.ask("Overdue since yesterday", 3, { due: daysAgo(1) });
  t.ask("Due tomorrow", 0.03, { due: hoursFromNow(24) });
  const state = t.state();
  const tray = trayModel(state, now)!;
  // More than TRAY_VISIBLE due asks: all of them show, none goes behind Show all.
  assert.ok(TRAY_VISIBLE < 4);
  assert.deepEqual(titles(tray.rows), ["Overdue since yesterday", "Due in an hour", "Due tonight", "Due tomorrow"]);
  assert.equal(tray.more, 5);
  // Fewer due asks than the tray holds: they lead, the rest fills up to three.
  const few = team();
  for (let i = 0; i < 5; i++) few.ask(`Decide item ${i + 1}`, 0.5 - i * 0.01);
  few.ask("Due in an hour", 0, { due: hoursFromNow(1) });
  const small = trayModel(few.state(), now)!;
  assert.equal(small.rows[0].title, "Due in an hour", "the newest ask, due, comes before older ones");
  assert.equal(small.rows.length, TRAY_VISIBLE);
  // Today, the same: the due ones head the list.
  const sections = yourMoveSections(state, now);
  assert.deepEqual(sections.first.map((r) => r.title), ["Overdue since yesterday", "Due in an hour", "Due tonight", "Due tomorrow"]);
  assert.deepEqual(sections.groups.flatMap((g) => g.rows.map((r) => r.title)).length, 5);
});

test("a due ask put off with Not now waits its turn; it isn't forced into the tray", () => {
  const t = team();
  for (let i = 0; i < 4; i++) t.ask(`Decide item ${i + 1}`, 0.5 - i * 0.01);
  const put = t.ask("Due tonight", 0, { due: hoursFromNow(10) });
  t.engine.store.put("ask", { ...put, deferredUntil: hoursFromNow(2) }, put.revision);
  const tray = trayModel(t.state(), now)!;
  assert.ok(!titles(tray.rows).includes("Due tonight"));
});

test("reviewed work ready to ship comes before decisions; decisions before housekeeping", () => {
  const t = team();
  t.ask("Pricing headline?", 0.1);
  const ship = t.ask("Ship the checkout fix", 0.2, {
    verb: "Approve",
    options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
    secondary: "Deny",
    scope: { actionClass: "ship", targets: ["t_checkout"], members: [t.lead.id], uses: 1, expiresAt: hoursFromNow(24) },
    confirmLabel: "Ship to main",
  });
  t.ask(RETENTION.slice(0, 120), 0.05, { context: RETENTION, legacyDecisionId: "d_retention", title: "Ship or let go: Video pipeline cleanup" });
  const state = t.state({
    tasks: [
      {
        id: "t_ready", title: "Footer links", role: "implement", threadId: "chat-t_ready", orchestratorThreadId: "home-web", projectId: "web",
        prUrl: "https://github.com/acme/web/pull/7", baseBranch: "main", ready: true, canShip: false, needsYou: false, label: "Ready", reason: null,
        broken: false, error: null, at: daysAgo(0.3),
      },
    ],
  });
  const sections = yourMoveSections(state, now);
  assert.deepEqual(sections.first.map((r) => r.key), [`ask:${ship.id}`, "merge:t_ready"]);
  assert.deepEqual(sections.groups.flatMap((g) => g.rows.map((r) => r.title)), ["Pricing headline?"]);
  assert.deepEqual(sections.cleanup.map((r) => r.title), ["Ship or let go: Video pipeline cleanup"]);
  // The tray: ship first, then the decision; the warning in Cleanup, never in the rows.
  const tray = trayModel(state, now)!;
  assert.deepEqual(titles(tray.rows), ["Ship the checkout fix", "Pricing headline?"]);
  assert.deepEqual(titles(tray.cleanup), ["Ship or let go: Video pipeline cleanup"]);
  assert.equal(tray.waiting, 3, "it still counts");
});

test("housekeeping goes to Cleanup: a retention decision not yet adopted too", () => {
  const t = team();
  t.ask("Pricing headline?", 0.1);
  const state = t.state({
    decisions: [
      { id: "d_keep", orchestratorThreadId: "home-web", question: RETENTION, shortLabel: null, taskIds: ["t_video"], askedByTaskId: null, createdAt: daysAgo(0.2) },
    ],
  });
  const sections = yourMoveSections(state, now);
  assert.deepEqual(sections.cleanup.map((r) => [r.kind, r.housekeeping]), [["decision", true]]);
  assert.ok(!sections.first.some((r) => r.housekeeping) && !sections.groups.some((g) => g.rows.some((r) => r.housekeeping)));
  assert.equal(housekeepingAsks(state).size, 0, "no ask to fold in the tray");
});

test("over a week old with no due time goes to Older; with a due time it stays on top", () => {
  const t = team();
  t.ask("Fresh question", 0.1);
  t.ask("Old question", 9);
  t.ask("Old but due", 10, { due: hoursFromNow(4) });
  const state = t.state();
  const sections = yourMoveSections(state, now);
  assert.deepEqual(sections.first.map((r) => r.title), ["Old but due"]);
  assert.deepEqual(sections.groups.flatMap((g) => g.rows.map((r) => r.title)), ["Fresh question"]);
  assert.deepEqual(sections.older.map((r) => r.title), ["Old question"]);
  // The tray keeps the old one last, after fresher asks.
  assert.deepEqual(titles(sortAsks(state.asks, now)), ["Old but due", "Fresh question", "Old question"]);
});

test("Recently retired lists the last week's retirements, newest first, with each one's reason", () => {
  const t = team();
  const merged = t.ask("Review and merge the footer links", 1);
  const gone = t.ask("Ship or let go: Old prototype", 12);
  const retire = (ask: Ask, reason: string, at: string) => {
    const current = t.engine.store.get("ask", ask.id);
    t.engine.store.put("ask", { ...current, state: "retired", closedReason: reason, updatedAt: at }, current.revision);
  };
  retire(merged, "PR #7 was merged, so this no longer needs you.", daysAgo(0.5));
  retire(gone, "Its sandbox was deleted, so there's nothing left to ship or let go.", daysAgo(8));
  const state = t.state({}, [
    {
      key: "merge:t_old", taskId: "t_old", title: "Thumbnail cache", reason: "PR #117 was closed without merging, so this no longer needs you.",
      at: daysAgo(0.1), since: daysAgo(20), threadId: "chat-t_old", prUrl: "https://github.com/acme/web/pull/117",
    },
  ]);
  assert.deepEqual(
    recentlyRetired(state, now).map((r) => [r.title, r.reason]),
    [
      ["Thumbnail cache", "PR #117 was closed without merging, so this no longer needs you."],
      ["Review and merge the footer links", "PR #7 was merged, so this no longer needs you."],
    ],
    "the one retired eight days ago has dropped off",
  );
  // Retired asks are out of the tray and Your move.
  assert.equal(trayModel(state, now), null);
  assert.deepEqual(state.yourMove, []);
});
