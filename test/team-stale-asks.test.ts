// Approvals that wait on the owner although no answer could make a usable
// grant (an older repo-wide ship ask, an expired scope, a scope whose members
// are all paused or gone) are retired with a plain reason: they leave Your
// move and the tray, and their confirm never opens. Nothing is widened: no
// target is mapped onto a task, and per-task grants work as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { answerHeads, HEAD_A, insertShipTask } from "./ship-heads.ts";
import { tapAnswer, tapConfirm, trayRpc } from "./owner-tap.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { SHIP_ACTION } from "../src/team/consent.ts";
import { deliveryOf, RETIRED_CLOSED, RETIRED_EXPIRED, RETIRED_MEMBER, RETIRED_MERGED, RETIRED_PAUSED, RETIRED_REPO_WIDE, RETIRED_SHIPPED, staleAskReason } from "../src/team/stale-asks.ts";
import type { Task } from "../src/store.ts";
import { trayModel } from "../web/team-asks-logic.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Grant, Member, TeamState } from "../contract-team.ts";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

async function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  const runtime = {
    bb, service: env.service, changed() {},
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here" }),
    notify: async () => {},
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const lead = engine.store.list("member").find((m) => m.homeThreadId === "home-web") as Member;
  let head: string | null = HEAD_A;
  answerHeads(env, () => head);
  const rpc = trayRpc(<T>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>, team);
  /** A lead from an older project chat that's no longer on the team (fictional). */
  const retiredLead = engine.store.put("member", {
    ...lead, id: "m_retired", name: "Old web lead", homeThreadId: "home-old", orchestratorProjectId: "old-web",
    status: "archived", availability: "unavailable", revision: 0,
  });
  /** An ask as it was stored before today's rules: written straight to Team's store. */
  const stored = (input: { memberId: string; title: string; actionClass: string; targets: string[]; expiresAt: string; uses?: number; state?: Ask["state"] }) =>
    engine.store.put("ask", {
      id: `k_${input.title.toLowerCase().replace(/[^a-z]+/g, "")}`.slice(0, 18),
      memberId: input.memberId, assignmentId: null, threadId: "home-chief", verb: "Approve",
      title: input.title, unblocks: "Shipping the work", context: "", due: null,
      options: [
        { id: "approve", label: "Approve", fullLabel: null, effect: "Push to main. It can't be undone.", tier: "confirm", recommended: false, action: "answer" },
        { id: "secondary", label: "Deny", fullLabel: null, effect: "Deny", tier: "contained", recommended: false, action: "deny" },
      ],
      secondary: "Deny",
      scope: { actionClass: input.actionClass, targets: input.targets, members: [input.memberId], expiresAt: input.expiresAt, uses: input.uses ?? 1 },
      confirmLabel: "Grant it", fullConfirmLabel: null, legacyDecisionId: null, taskId: null, tier: "confirm", state: input.state ?? "open",
      answer: null, closedReason: null, chiefRecommends: null, recommendedBecause: "", work: null,
      after: { ranAt: null, revocable: false, heldUntil: null, undoUntil: null, failure: null },
      deferredUntil: null, revision: 0, createdAt: ago(15), updatedAt: ago(15),
    });
  /** A ship ask the lead raises today, through its tool (task ids only). */
  const create = async (targets: string[], uses: number) => {
    const result = (await harness.behavior.callAgentTool("team_create_ask", {
      memberId: lead.id, verb: "Approve", title: "Ship the web fixes", unblocks: "Shipping the web fixes", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
      scope: { actionClass: SHIP_ACTION, targets, members: [lead.id], uses, expiresAt: new Date(Date.now() + DAY).toISOString() },
      confirmLabel: "Ship to main",
    }, { threadId: "home-web" })) as { content: { text: string }[] };
    return (JSON.parse(result.content[0].text) as { ask: Ask }).ask;
  };
  /** The owner's tap and confirm through the tray's handlers. */
  async function tray(askId: string) {
    let ask = engine.store.get("ask", askId);
    ask = (await rpc<{ ask: Ask }>("answerAsk", { askId, revision: ask.revision, option: "approve", surface: "tray" })).ask;
    const opened = await rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId, revision: ask.revision });
    await rpc<Ask>("confirmAsk", { askId, revision: opened.ask.revision, confirmToken: opened.confirmToken });
    return opened.ask;
  }
  /** What Today and the tray draw. */
  const shown = async () => {
    const state = await rpc<TeamState>("teamState", null);
    return {
      state,
      yourMove: state.yourMove.flatMap((row) => (row.askId ? [row.askId] : [])),
      tray: (trayModel(state, Date.parse(state.now))?.rows ?? []).map((a) => a.id),
    };
  };
  const retiredEvents = (askId: string) =>
    (engine.store.db().prepare("SELECT body FROM team_events WHERE assignment_id=? AND kind='retired'").all(askId) as { body: string }[]).map((r) => JSON.parse(r.body) as { reason: string; grants: string[] });
  return { env, engine, lead, retiredLead, rpc, stored, create, tray, shown, retiredEvents, setHead: (next: string | null) => { head = next; } };
}

test("older approvals that can't be used leave Your move and the tray with a plain reason", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  await insertShipTask(e.env, "t_footer", "home-web", "Footer links");
  // Fictional stand-ins for the stale asks a tray showed: free-text scopes,
  // a retired lead, two of them expired, one an older repo:branch ship grant.
  const production = e.stored({ memberId: e.retiredLead.id, title: "Ship the teaser fix to production", actionClass: "ship-production", targets: ["acme/web:master"], expiresAt: ago(14) });
  const branches = e.stored({ memberId: e.retiredLead.id, title: "Push the light mode branches", actionClass: "push-work-branch", targets: ["github:acme/web#feature/light-*"], expiresAt: ago(13) });
  const repoWide = e.stored({ memberId: e.retiredLead.id, title: "Let the lead ship to master", actionClass: SHIP_ACTION, targets: ["acme/web:master"], expiresAt: new Date(Date.now() + 6 * DAY).toISOString(), uses: 10 });
  // Today's asks, which stay: one task, one use; a standing grant; another class.
  const perItem = await e.create(["t_sticky"], 1);
  const standing = await e.create(["t_sticky", "t_footer"], 2);
  const send = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Send the release notes", unblocks: "Sending the notes", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Send them", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
    scope: { actionClass: "external-send", targets: ["newsletter"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
  });

  const { state, yourMove, tray } = await e.shown();
  const byId = new Map(state.asks.map((a) => [a.id, a]));
  for (const [ask, reason] of [[production, RETIRED_EXPIRED], [branches, RETIRED_EXPIRED], [repoWide, RETIRED_REPO_WIDE]] as const) {
    assert.equal(byId.get(ask.id)?.state, "retired", ask.title);
    assert.equal(byId.get(ask.id)?.closedReason, reason, ask.title);
    assert.ok(!yourMove.includes(ask.id), `${ask.title} isn't in Your move`);
    assert.ok(!tray.includes(ask.id), `${ask.title} isn't in the tray`);
    assert.deepEqual(e.retiredEvents(ask.id).map((event) => event.reason), [reason]);
  }
  for (const ask of [perItem, standing, send]) {
    assert.equal(byId.get(ask.id)?.state, "open", ask.title);
    assert.ok(yourMove.includes(ask.id), `${ask.title} is still in Your move`);
  }
  assert.equal(e.engine.store.list("grant").length, 0, "retiring grants nothing");

  // Per-task grants are unchanged: the confirm reads the facts, the grant is per task id.
  const one = await e.tray(perItem.id);
  assert.deepEqual(one.work?.map((w) => [w.taskId, w.source, w.repos.map((r) => r.head)]), [["t_sticky", "sandbox", [HEAD_A]]]);
  const two = await e.tray(standing.id);
  assert.deepEqual(two.work?.map((w) => [w.taskId, w.source]), [["t_sticky", "review"], ["t_footer", "review"]]);
  assert.deepEqual(
    e.engine.store.list("grant").map((g: Grant) => [g.askId, g.targets, g.usesLeft, g.status]),
    [[perItem.id, ["t_sticky"], 1, "active"], [standing.id, ["t_sticky", "t_footer"], 2, "active"]],
  );
  // Another pass changes nothing.
  await e.shown();
  assert.deepEqual(e.retiredEvents(repoWide.id).length, 1);
  assert.equal(e.engine.store.get("ask", perItem.id).state, "answered");
});

test("an expired ask of an inactive member is retired, not confirmable", async (t) => {
  const e = await setup(t);
  const expired = e.stored({ memberId: e.retiredLead.id, title: "Ship the teaser fix to production", actionClass: "ship-production", targets: ["acme/web:master"], expiresAt: ago(14) });
  // The owner taps it before Team settles (an open card from before the update).
  const chosen = tapAnswer(e.engine, { askId: expired.id, revision: expired.revision, option: "approve" }).ask;
  assert.equal(chosen.state, "confirming");
  // The confirm doesn't open: the ask is retired with its reason, and nothing is granted.
  await assert.rejects(e.rpc("openAskConfirm", { askId: expired.id, revision: chosen.revision }), { message: RETIRED_EXPIRED });
  const after = e.engine.store.get("ask", expired.id);
  assert.equal(after.state, "retired");
  assert.equal(after.closedReason, RETIRED_EXPIRED);
  // The choice its confirm held is gone with it: never approved.
  assert.equal(after.answer, null);
  assert.equal(e.engine.store.list("grant").length, 0);
  assert.throws(() => e.engine.openConfirm(expired.id, after.revision), /changed/);
  const { yourMove, tray } = await e.shown();
  assert.ok(!yourMove.includes(expired.id) && !tray.includes(expired.id));
});

test("a scope whose members are all paused or gone is retired; a still-valid one isn't", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_old", "home-old", "Old work");
  const later = new Date(Date.now() + 3 * DAY).toISOString();
  // A retired lead's ship ask for a real task: nothing can ship under it.
  const orphan = e.stored({ memberId: e.retiredLead.id, title: "Ship the old work", actionClass: SHIP_ACTION, targets: ["t_old"], expiresAt: later });
  // A paused member's approval (Team settings or Pause and revoke).
  const paused = e.engine.store.put("member", { ...e.lead, id: "m_paused", name: "Docs", kind: "specialist", homeThreadId: "home-docs", orchestratorProjectId: null, status: "paused", pauseRequested: true, revision: 0 });
  const pausedAsk = e.stored({ memberId: paused.id, title: "Publish the docs", actionClass: "external-send", targets: ["docs-site"], expiresAt: later });
  // A member that isn't in Team at all.
  const gone = e.stored({ memberId: "m_missing", title: "Send the invoice", actionClass: "external-send", targets: ["billing"], expiresAt: later });
  await e.shown();
  assert.equal(e.engine.store.get("ask", orphan.id).closedReason, RETIRED_MEMBER);
  assert.equal(e.engine.store.get("ask", pausedAsk.id).closedReason, RETIRED_PAUSED);
  assert.equal(e.engine.store.get("ask", gone.id).closedReason, RETIRED_MEMBER);
  assert.equal(e.engine.store.list("grant").length, 0);
});

test("a confirmed but unusable approval loses its grant when it's retired", async (t) => {
  const e = await setup(t);
  const later = new Date(Date.now() + 3 * DAY).toISOString();
  // An older approval to confirm again: answered, its grant without a consent record.
  const send = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Send the release notes", unblocks: "Sending the notes", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Send them", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
    scope: { actionClass: "external-send", targets: ["newsletter"], members: [e.lead.id], uses: 1, expiresAt: later },
  });
  const chosen = tapAnswer(e.engine, { askId: send.id, revision: send.revision, option: "approve" }).ask;
  tapConfirm(e.engine, chosen.id, chosen.revision, e.engine.openConfirm(chosen.id, chosen.revision).confirmToken);
  const grant = e.engine.store.list("grant").find((g) => g.askId === send.id)!;
  e.engine.store.put("grant", { ...grant, consent: null, notBefore: ago(1) }, grant.revision);
  const answered = e.engine.store.get("ask", send.id);
  e.engine.store.put("ask", { ...answered, after: { ...answered.after, heldUntil: null } }, answered.revision);
  assert.ok((await e.shown()).tray.includes(send.id), "it waits in the tray as Confirm again in bb");
  // Its scope runs out: the tray drops it, and the grant can't be confirmed into use later.
  const current = e.engine.store.get("ask", send.id);
  e.engine.store.put("ask", { ...current, scope: { ...current.scope!, expiresAt: ago(1) } }, current.revision);
  const { tray } = await e.shown();
  assert.ok(!tray.includes(send.id));
  const after = e.engine.store.get("ask", send.id);
  assert.equal(after.state, "retired");
  // Fail closed: it reads as never approved, and nothing can approve it now.
  assert.equal(after.answer, null);
  assert.equal(after.closedReason, RETIRED_EXPIRED);
  assert.equal(after.after.revocable, false);
  const revoked = e.engine.store.get("grant", grant.id);
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.usesLeft, 1, "it spent nothing");
  assert.deepEqual(e.retiredEvents(send.id)[0]?.grants, [grant.id]);
  assert.throws(() => e.engine.useGrant(grant.id, e.lead.id, "external-send", "newsletter"), /No active grant/);
});

test("an older repo-wide ship ask tapped before Team settled answers with its reason, never a confirm", async (t) => {
  const e = await setup(t);
  const repoWide = e.stored({ memberId: e.lead.id, title: "Let the lead ship to master", actionClass: SHIP_ACTION, targets: ["acme/web:master"], expiresAt: new Date(Date.now() + 6 * DAY).toISOString(), uses: 10 });
  const answered = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: repoWide.id, revision: repoWide.revision, option: "approve", surface: "today" });
  assert.equal(answered.ask.state, "retired");
  assert.equal(answered.message, RETIRED_REPO_WIDE);
  assert.doesNotMatch(answered.message, /has no task/);
  assert.equal(e.engine.store.list("grant").length, 0);
  // A stale card tapping it again gets the same plain reason.
  const again = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: repoWide.id, revision: repoWide.revision, option: "approve", surface: "today" });
  assert.equal(again.message, RETIRED_REPO_WIDE);
});

test("a ship confirm whose commits can't be read stays a confirm and says why", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  const ask = await e.create(["t_sticky"], 1);
  e.setHead(null);
  const answered = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" });
  assert.equal(answered.ask.state, "confirming");
  assert.equal(answered.ask.work, null);
  assert.match(answered.message, /Couldn't read the commits of "Sticky header" in its sandbox/);
  await assert.rejects(e.rpc("openAskConfirm", { askId: ask.id, revision: answered.ask.revision }), /Couldn't read the commits/);
  // Not retired, not reopened as if the tap did nothing: still the confirm the owner tapped into.
  const still = e.engine.store.get("ask", ask.id);
  assert.equal(still.state, "confirming");
  assert.equal(still.closedReason, null);
  // Try again once the sandbox is back: the facts are read and the confirm opens.
  e.setHead(HEAD_A);
  const opened = await e.rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId: ask.id, revision: still.revision });
  assert.equal(opened.ask.work?.[0]?.repos[0]?.head, HEAD_A);
  await e.rpc("confirmAsk", { askId: ask.id, revision: opened.ask.revision, confirmToken: opened.confirmToken });
  assert.equal(e.engine.store.list("grant").length, 1);
});

test("staleAskReason only reads scoped asks that wait on the owner", () => {
  const now = Date.now();
  const active = { status: "active" as const, pauseRequested: false };
  const ask = {
    id: "k_1", memberId: "m_1", taskId: null, state: "open", after: { heldUntil: null },
    scope: { actionClass: SHIP_ACTION, targets: ["t_1"], members: ["m_1"], expiresAt: new Date(now + DAY).toISOString(), uses: 1 },
  } as unknown as Ask;
  const facts = { task: (id: string) => id === "t_1", member: () => active, grants: [], now };
  assert.equal(staleAskReason(ask, facts), null);
  // One unknown target is enough: the ship guard never maps it onto a task.
  assert.equal(staleAskReason({ ...ask, scope: { ...ask.scope!, targets: ["t_1", "acme/web:main"] } }, facts), RETIRED_REPO_WIDE);
  // Other classes keep free-text targets: only expiry and members count for them.
  assert.equal(staleAskReason({ ...ask, scope: { ...ask.scope!, actionClass: "external-send", targets: ["newsletter"] } }, facts), null);
  assert.equal(staleAskReason({ ...ask, scope: { ...ask.scope!, expiresAt: "not a time" } }, facts), RETIRED_EXPIRED);
  assert.equal(staleAskReason(ask, { ...facts, member: () => ({ ...active, pauseRequested: true }) }), RETIRED_PAUSED);
  // Closed, unscoped or held asks are left alone.
  for (const other of [
    { ...ask, state: "answered" },
    { ...ask, state: "superseded" },
    { ...ask, scope: null },
    { ...ask, state: "verifying", after: { heldUntil: new Date(now).toISOString() } },
  ] as Ask[])
    assert.equal(staleAskReason(other, { ...facts, member: () => undefined }), null);
});

test("a ship ask whose tasks already shipped leaves Your move with a plain reason; work still to ship keeps it", async (t) => {
  const e = await setup(t);
  e.env.boat.limitsValue.maxActiveSandboxes = 10;
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  await insertShipTask(e.env, "t_footer", "home-web", "Footer links");
  await insertShipTask(e.env, "t_banner", "home-web", "Banner");
  await insertShipTask(e.env, "t_menu", "home-web", "Menu");
  const shipped = await e.create(["t_sticky"], 1);
  const standing = await e.create(["t_sticky", "t_footer"], 2);
  const onBase = await e.create(["t_banner"], 1);
  const closed = await e.create(["t_menu"], 1);
  assert.ok((await e.shown()).yourMove.includes(shipped.id), "it waits while there's work to ship");
  // t_sticky ships another way (the overview's Ship, auto-ship, the chief's chat); t_banner's
  // last turn left nothing off the base (its head is already there); t_menu is closed unshipped.
  e.env.store.addEvent("t_sticky", "shipped", "Shipped 2 commits to main (aaaaaaa); approved by the user in chat");
  e.env.store.update("t_banner", { turns: 1, unshipped: 0 });
  e.env.store.update("t_menu", { status: "cancelled", turns: 1, unshipped: 2 });
  const { state, yourMove, tray } = await e.shown();
  const byId = new Map(state.asks.map((a) => [a.id, a]));
  for (const [ask, reason] of [[shipped, RETIRED_SHIPPED], [onBase, RETIRED_SHIPPED], [closed, RETIRED_CLOSED]] as const) {
    assert.equal(byId.get(ask.id)?.state, "retired", ask.id);
    assert.equal(byId.get(ask.id)?.closedReason, reason, ask.id);
    assert.ok(!yourMove.includes(ask.id) && !tray.includes(ask.id), `${ask.id} left Your move and the tray`);
    assert.deepEqual(e.retiredEvents(ask.id).map((event) => event.reason), [reason]);
  }
  // A standing ask with a task still to ship stays, and nothing is granted by retiring.
  assert.equal(byId.get(standing.id)?.state, "open");
  assert.ok(yourMove.includes(standing.id));
  assert.equal(e.engine.store.list("grant").length, 0);
  // A new turn on the shipped task is new work: an ask for it waits again.
  e.env.store.update("t_sticky", { status: "idle", finishedAt: new Date(Date.now() + 1_000).toISOString(), unshipped: 1 });
  const next = await e.create(["t_sticky"], 1);
  assert.ok((await e.shown()).yourMove.includes(next.id));
});

test("a pull request's Review ask closes with a plain reason once its task merged", async (t) => {
  const e = await setup(t);
  const { task } = await e.env.service.launchTask({ title: "Footer links", role: "implement", brief: "Do it." }, 5_000);
  e.env.store.insert({
    ...task, id: "t_pr", title: "Footer links", status: "idle", error: null, delivery: "pr", prUrl: "https://github.com/acme/web/pull/7",
    orchestratorThreadId: "home-web", threadId: null, repo: "acme/web", baseBranch: "main", readyAt: new Date().toISOString(),
    finishedAt: ago(0.001), notifiedAt: ago(0.0005),
  });
  const review = (await e.shown()).state.asks.find((a) => a.taskId === "t_pr");
  assert.deepEqual([review?.verb, review?.state], ["Review", "open"]);
  // It merges (Harbormaster's Merge, auto-ship or the chief's chat): the merge is recorded and the task is done.
  e.env.store.addEvent("t_pr", "merged", "Merged PR #7 into main; approved HEAD aaaaaaa");
  e.env.store.update("t_pr", { status: "done", readyAt: null });
  const { state, yourMove } = await e.shown();
  const after = state.asks.find((a) => a.id === review!.id)!;
  assert.deepEqual([after.state, after.closedReason], ["retired", RETIRED_MERGED]);
  assert.ok(!yourMove.includes(after.id));
});

test("deliveryOf reads only what Harbormaster recorded: a ship since the last turn, nothing left off the base, a merge", () => {
  const events = new Map<string, string>();
  const finishedAt = ago(0.01);
  const service = {
    store: { latestEvent: (id: string, kind: string) => (events.has(`${id}:${kind}`) ? { taskId: id, kind, text: "", at: events.get(`${id}:${kind}`)! } : null) },
    // As BoatService has it: shipped after its last turn ended, and not running now.
    shippedSinceLastTurn: (task: Task) => task.finishedAt !== null && task.status !== "running" && task.status !== "starting" && (events.get(`${task.id}:shipped`) ?? "") >= task.finishedAt,
  } as unknown as Parameters<typeof deliveryOf>[0];
  const task = (over: Partial<Task>) => ({ id: "t_1", role: "implement", status: "idle", delivery: "push", turns: 1, unshipped: 2, finishedAt, ...over }) as Task;
  assert.equal(deliveryOf(service, null), null);
  assert.equal(deliveryOf(service, task({})), null, "work still to ship");
  assert.equal(deliveryOf(service, task({ unshipped: null })), null, "not checked: never a guess");
  assert.equal(deliveryOf(service, task({ unshipped: 0 })), "shipped", "nothing left off the base");
  assert.equal(deliveryOf(service, task({ unshipped: 0, turns: 0 })), null, "no turn yet");
  assert.equal(deliveryOf(service, task({ role: "review" })), null);
  events.set("t_1:shipped", new Date().toISOString());
  assert.equal(deliveryOf(service, task({})), "shipped", "shipped since its last turn");
  assert.equal(deliveryOf(service, task({ status: "running" })), null, "a running turn may make new commits");
  assert.equal(deliveryOf(service, task({ finishedAt: new Date(Date.now() + 60_000).toISOString() })), null, "a newer turn since the ship");
  events.clear();
  assert.equal(deliveryOf(service, task({ status: "cancelled" })), "closed");
  assert.equal(deliveryOf(service, task({ status: "done", unshipped: 0 })), "shipped");
  // Pull requests: merged, or closed without.
  assert.equal(deliveryOf(service, task({ delivery: "pr", status: "done" })), "closed");
  assert.equal(deliveryOf(service, task({ delivery: "pr" })), null);
  events.set("t_1:merged", new Date().toISOString());
  assert.equal(deliveryOf(service, task({ delivery: "pr", status: "done" })), "shipped");
  assert.equal(deliveryOf(service, task({ delivery: "pr" })), "shipped");
});

test("staleAskReason: a ship scope retires only when every task it names shipped or closed", () => {
  const now = Date.now();
  const active = { status: "active" as const, pauseRequested: false };
  const ask = {
    id: "k_1", memberId: "m_1", taskId: null, state: "open", after: { heldUntil: null },
    scope: { actionClass: SHIP_ACTION, targets: ["t_1", "t_2"], members: ["m_1"], expiresAt: new Date(now + DAY).toISOString(), uses: 2 },
  } as unknown as Ask;
  const states: Record<string, "shipped" | "closed" | null> = { t_1: "shipped", t_2: null };
  const facts = { task: () => true, member: () => active, grants: [], now, delivered: (id: string) => states[id] ?? null };
  assert.equal(staleAskReason(ask, facts), null, "t_2 still has work to ship");
  states.t_2 = "shipped";
  assert.equal(staleAskReason(ask, facts), RETIRED_SHIPPED);
  states.t_2 = "closed";
  assert.equal(staleAskReason(ask, facts), RETIRED_CLOSED);
  // Other classes, a merge (Review) ask, a held ship and an answered ask are left alone.
  assert.equal(staleAskReason({ ...ask, scope: { ...ask.scope!, actionClass: "external-send" } }, facts), null);
  // A pull request's Review ask has no ship scope: its own task decides (mirror.ts).
  assert.equal(staleAskReason({ ...ask, taskId: "t_1", scope: null }, facts), null);
  // A ship ask that also names one of its tasks in taskId goes by all of them, like any ship ask.
  assert.equal(staleAskReason({ ...ask, taskId: "t_1" }, facts), RETIRED_CLOSED);
  states.t_2 = null;
  assert.equal(staleAskReason({ ...ask, taskId: "t_1" }, facts), null, "t_2 still has work to ship, whatever taskId names");
  states.t_2 = "closed";
  assert.equal(staleAskReason({ ...ask, after: { heldUntil: new Date(now).toISOString() } } as Ask, facts), null);
  assert.equal(staleAskReason({ ...ask, state: "answered" }, facts), null);
  // Without the fact (older callers), nothing changes.
  assert.equal(staleAskReason(ask, { task: () => true, member: () => active, grants: [], now }), null);
});
