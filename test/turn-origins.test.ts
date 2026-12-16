// Who started a chat's turn, and when its message was written
// (src/turn-origins.ts): bb's dispatch hook, read so a message queued before
// a Pause is still older than the Pause, and a message bb says came through
// its CLI or SDK is never the owner's typing. Also which report a bare
// "ship it" can be about (soleReport).
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { soleReport } from "../src/runtime.ts";
import { TurnOrigins, notOwnersTurn } from "../src/turn-origins.ts";

const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const dispatch = (over: Parameters<typeof makeMessageDispatchHookContext>[0]) =>
  makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: "home-web" }, initiator: "user", senderThreadId: null, origin: "app", input: { text: "Resume auto-ship" }, ...over });

test("a drained queue keeps when its messages were written: the earliest of a group, never the dispatch time", () => {
  const origins = new TurnOrigins();
  // Inline: written now.
  origins.record(dispatch({}), NOW);
  assert.equal(origins.get("home-web")?.at, NOW);
  // Queued a minute ago, dispatched now.
  origins.record(dispatch({ queuedMessages: [{ createdAt: NOW - 60_000 }] }), NOW);
  assert.equal(origins.get("home-web")?.at, NOW - 60_000);
  // A group: the earliest contributing message.
  origins.record(dispatch({ queuedMessages: [{ createdAt: NOW - 5_000 }, { createdAt: NOW - 90_000 }, { createdAt: NOW - 1_000 }] }), NOW);
  assert.equal(origins.get("home-web")?.at, NOW - 90_000);
  // createdAt in seconds reads as the same moment.
  origins.record(dispatch({ queuedMessages: [{ createdAt: (NOW - 30_000) / 1000 }] }), NOW);
  assert.equal(origins.get("home-web")?.at, NOW - 30_000);
  // A join-turn attempt doesn't replace the turn's origin.
  origins.record(dispatch({ attempt: "join-turn", queuedMessages: [{ createdAt: NOW }] }), NOW);
  assert.equal(origins.get("home-web")?.at, NOW - 30_000);
});

test("only a user's own turn typed in bb's app (or with no origin on record) counts as theirs", () => {
  const origins = new TurnOrigins();
  const check = (over: Parameters<typeof makeMessageDispatchHookContext>[0]) => {
    origins.record(dispatch(over), NOW);
    return notOwnersTurn(origins.get("home-web"));
  };
  assert.equal(check({ origin: "app" }), null);
  // No origin: bb gives none for some of its own sends; allowed, a dependency on bb's provenance (SECURITY.md).
  assert.equal(check({ origin: null }), null);
  assert.match(check({ origin: "cli" }) ?? "", /through its CLI, not typed in bb by them/);
  assert.match(check({ origin: "sdk" }) ?? "", /through its SDK/);
  assert.match(check({ origin: "plugin" }) ?? "", /through a plugin/);
  assert.match(check({ origin: "mixed" }) ?? "", /from a mix of sources/);
  assert.match(check({ initiator: "agent" }) ?? "", /wasn't started by them/);
  assert.match(check({ initiator: "mixed" }) ?? "", /wasn't started by them/);
  assert.match(check({ senderThreadId: "thr_other" }) ?? "", /wasn't started by them/);
  assert.match(check({ senderThreadId: "mixed" }) ?? "", /wasn't started by them/);
  assert.match(notOwnersTurn(undefined) ?? "", /wasn't started by them/);
});

test("a bare \"ship it\" is about this task only when its report is the last work reported", () => {
  const user = (text: string) => text;
  const report = "[boat] Task t_one finished a turn.";
  assert.equal(soleReport([user("Make it sticky"), report, user("Ship it")], 1), true);
  // A watchdog notice after it doesn't change that.
  assert.equal(soleReport([report, "[boat] Watchdog: t_two stopped", user("Ship it")], 0), true);
  // Another task reported since, or any other [boat] message: ambiguous.
  assert.equal(soleReport([report, "[boat] Task t_two finished a turn.", user("Ship it")], 0), false);
  assert.equal(soleReport([report, "[boat] Couldn't ship t_two", user("Ship it")], 0), false);
  // A batch report names several tasks.
  assert.equal(soleReport(["[boat] 3 tasks finished a turn: t_one, t_two, t_three", user("Ship it")], 0), false);
  assert.equal(soleReport([], 0), false);
});

test("a message joining a running turn marks it joined, from anyone; a new turn starts clean", () => {
  const origins = new TurnOrigins();
  // A join with no turn on record changes nothing.
  origins.record(dispatch({ attempt: "join-turn" }), NOW);
  assert.equal(origins.get("home-web"), undefined);
  origins.record(dispatch({ input: { text: "Ship t_ab12cd34" } }), NOW);
  const started = origins.get("home-web")!;
  assert.equal(started.joined, undefined);
  // A steer, the owner's own or an agent's: the latest message is no longer the one that started the turn.
  origins.record(dispatch({ attempt: "join-turn", initiator: "agent", origin: "plugin", input: { text: "Ship t_ab12cd34" } }), NOW + 1_000);
  const joined = origins.get("home-web")!;
  assert.notEqual(joined, started, "a new record, so a reader holding the old one can tell");
  assert.deepEqual({ ...joined, joined: undefined }, { ...started, joined: undefined }, "who started it and what they wrote stay as they were");
  assert.equal(joined.joined, true);
  origins.record(dispatch({ input: { text: "Ship t_ef56ab78" } }), NOW + 2_000);
  assert.equal(origins.get("home-web")?.joined, undefined);
});
