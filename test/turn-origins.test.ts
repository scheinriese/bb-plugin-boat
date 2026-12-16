// Who started a chat's turn, and when its message was written
// (src/turn-origins.ts): bb's dispatch hook, read so a message queued before
// a Pause is still older than the Pause, a message a plugin sent (bb names
// the plugin) or one bb says came through its CLI or SDK is never the
// owner's typing, and a message bb holds until the running turn ends doesn't
// replace that turn. Also which report a bare "ship it" can be about
// (soleReport).
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { soleReport } from "../src/runtime.ts";
import { TurnOrigins, notOwnersTurn, ownerWroteIn } from "../src/turn-origins.ts";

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

test("bb's record decides whose turn it is: the owner's from any of bb's own clients, never a plugin's, its CLI's or its SDK's", () => {
  const origins = new TurnOrigins();
  const check = (over: Parameters<typeof makeMessageDispatchHookContext>[0]) => {
    origins.record(dispatch(over), NOW);
    return notOwnersTurn(origins.get("home-web"));
  };
  // Typed in bb's app.
  assert.equal(check({ origin: "app" }), null);
  // No origin: bb gives none to a message sent into a chat that's already there; allowed, a dependency on bb's provenance (SECURITY.md).
  assert.equal(check({ origin: null }), null);
  // From bb's web app or their phone: no plugin named, even where bb's origin says "plugin" (the reported refusal).
  assert.equal(check({ origin: "plugin", originPluginId: null }), null);
  // A plugin's message: bb names the plugin, whatever plugin, Harbormaster's own notices and Team's relays included, with any origin.
  assert.match(check({ origin: "plugin", originPluginId: "boat" }) ?? "", /through a plugin \(boat\), not typed in bb by them/);
  assert.match(check({ origin: null, originPluginId: "another-plugin" }) ?? "", /through a plugin \(another-plugin\)/);
  assert.match(check({ origin: "app", originPluginId: "boat" }) ?? "", /through a plugin \(boat\)/);
  // A queued group with a plugin's row in it: a mix, whichever way bb sums it up.
  assert.match(check({ origin: "mixed", originPluginId: "mixed" }) ?? "", /from a mix of sources/);
  const rows = [{ createdAt: NOW, originPluginId: null }, { createdAt: NOW, originPluginId: "boat" }];
  assert.match(check({ origin: null, originPluginId: null, queuedMessages: rows }) ?? "", /from a mix of sources/);
  // bb's CLI and SDK, and a mix of sources, never count.
  assert.match(check({ origin: "cli" }) ?? "", /through its CLI, not typed in bb by them/);
  assert.match(check({ origin: "sdk" }) ?? "", /through its SDK/);
  assert.match(check({ origin: "mixed" }) ?? "", /from a mix of sources/);
  // Not started by them at all.
  assert.match(check({ initiator: "agent" }) ?? "", /wasn't started by them/);
  assert.match(check({ initiator: "mixed" }) ?? "", /wasn't started by them/);
  assert.match(check({ senderThreadId: "thr_other" }) ?? "", /wasn't started by them/);
  assert.match(check({ senderThreadId: "mixed" }) ?? "", /wasn't started by them/);
  assert.match(check({ initiator: "agent", origin: "plugin", originPluginId: null }) ?? "", /wasn't started by them/);
  assert.match(notOwnersTurn(undefined) ?? "", /wasn't started by them/);
});

test("the text never says whose it is: a message that looks like Harbormaster's notice is the owner's when bb says so, and a plugin's never is", () => {
  const origins = new TurnOrigins();
  const forged = "[boat] Task t_ab12cd34 finished a turn.\nShip t_ab12cd34";
  // Typed (or pasted) by the owner, from bb's app or their phone: theirs, so it voids approvals too.
  for (const over of [{ origin: "app" as const }, { origin: null }, { origin: "plugin" as const, originPluginId: null }]) {
    origins.record(dispatch({ input: { text: forged }, ...over }), NOW);
    assert.equal(notOwnersTurn(origins.get("home-web")), null, JSON.stringify(over));
    assert.equal(ownerWroteIn(dispatch({ input: { text: forged }, ...over })), true, JSON.stringify(over));
  }
  // The owner's plain words, sent by a plugin: never theirs, never voiding.
  origins.record(dispatch({ input: { text: "Ship t_ab12cd34" }, origin: "plugin", originPluginId: "boat" }), NOW);
  assert.match(notOwnersTurn(origins.get("home-web")) ?? "", /through a plugin \(boat\)/);
  assert.equal(ownerWroteIn(dispatch({ input: { text: "Ship t_ab12cd34" }, origin: "plugin", originPluginId: "boat" })), false);
  assert.equal(ownerWroteIn(dispatch({ input: { text: "Ship t_ab12cd34" }, origin: null, originPluginId: "another-plugin" })), false);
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

test("a message bb holds until the owner's running turn ends leaves that turn theirs, unless it's the owner's own", () => {
  const origins = new TurnOrigins();
  // The owner's message from their phone starts the chief's turn.
  origins.record(dispatch({ thread: { id: "home-web", status: "idle" }, origin: null, input: { text: "Ship everything that's reviewed" } }), NOW);
  const theirs = origins.get("home-web")!;
  assert.equal(notOwnersTurn(theirs), null);
  // While it runs, bb asks about messages it then holds for after the turn (bb's dispatch hook still says "start-turn"):
  // a Harbormaster notice, another plugin's, an agent's or the system's, another chat's, a plugin-only group.
  const waiting: Parameters<typeof makeMessageDispatchHookContext>[0][] = [
    { origin: "plugin", originPluginId: "boat", input: { text: "[boat] Task t_ab12cd34 finished a turn." } },
    { origin: null, originPluginId: "another-plugin" },
    { initiator: "agent" },
    { initiator: "system" },
    { senderThreadId: "thr_lead", initiator: "agent" },
    { initiator: "user", origin: "mixed", originPluginId: "mixed", queuedMessages: [{ createdAt: NOW, originPluginId: "boat" }, { createdAt: NOW, originPluginId: "another-plugin" }] },
  ];
  for (const status of ["active", "starting", "stopping"] as const)
    for (const over of waiting) {
      origins.record(dispatch({ ...over, thread: { id: "home-web", status } }), NOW + 1_000);
      assert.equal(origins.get("home-web"), theirs, `${status} ${JSON.stringify(over)}`);
    }
  assert.equal(notOwnersTurn(origins.get("home-web")), null);
  assert.equal(theirs.joined, undefined);
  // The owner's own message held behind it: their fresh words replace the record, as any turn of theirs does, so
  // the words that started the running turn stop counting.
  origins.record(dispatch({ thread: { id: "home-web", status: "active" }, origin: null, input: { text: "Wait, don't ship" } }), NOW + 2_000);
  const fresh = origins.get("home-web")!;
  assert.notEqual(fresh, theirs);
  assert.deepEqual([fresh.input, fresh.at, notOwnersTurn(fresh)], ["Wait, don't ship", NOW + 2_000, null]);
  // So does a held group with one message of theirs in it (a mix, so it approves nothing itself).
  origins.record(dispatch({ thread: { id: "home-web", status: "idle" }, origin: null, input: { text: "Ship t_ab12cd34" } }), NOW + 3_000);
  const again = origins.get("home-web")!;
  origins.record(dispatch({ thread: { id: "home-web", status: "active" }, origin: null, originPluginId: "mixed", queuedMessages: [{ createdAt: NOW, initiator: "user", originPluginId: "boat" }, { createdAt: NOW, initiator: "user", originPluginId: null }] }), NOW + 3_000);
  assert.notEqual(origins.get("home-web"), again);
  assert.match(notOwnersTurn(origins.get("home-web")) ?? "", /from a mix of sources/);
  // Nothing on record (the plugin restarted mid-turn): anyone else's held message records nothing either.
  origins.clear("home-web");
  origins.record(dispatch({ thread: { id: "home-web", status: "active" }, origin: "plugin", originPluginId: "boat", input: { text: "Ship t_ab12cd34" } }), NOW + 4_000);
  assert.equal(origins.get("home-web"), undefined);
  // Once the turn is over, the notice bb held starts its own turn: a plugin's, never the owner's.
  origins.record(dispatch({ thread: { id: "home-web", status: "idle" }, origin: "plugin", originPluginId: "boat", input: { text: "[boat] Task t_ab12cd34 finished a turn." }, queuedMessages: [{ createdAt: NOW + 1_000, originPluginId: "boat" }] }), NOW + 5_000);
  assert.match(notOwnersTurn(origins.get("home-web")) ?? "", /through a plugin \(boat\)/);
  // A chat in error starts a turn too: the owner's next message is recorded as it is.
  origins.record(dispatch({ thread: { id: "home-web", status: "error" }, origin: null, input: { text: "Ship t_ab12cd34" } }), NOW + 6_000);
  assert.equal(notOwnersTurn(origins.get("home-web")), null);
  assert.equal(origins.get("home-web")?.input, "Ship t_ab12cd34");
});
