// One trust model for the owner's taps and clicks (docs/team/SPEC.md §5.11):
// the owner's consent is made only by a UI RPC handler, bound to exactly what
// was tapped, used once, and read by the ship guard and team_grant_use alike.
// Agent tools can't make one.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService, memoryStore } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { ownerTap, tapAnswer, tapConfirm, trayGesture, trayMessage, trayRpc } from "./owner-tap.ts";
import { answerHeads, HEAD_A, insertShipTask } from "./ship-heads.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { findGuardGrant, SHIP_ACTION } from "../src/team/consent.ts";
import { NEEDS_GESTURE, NOT_OWNER } from "../src/owner-consent.ts";
import { GESTURE_REFUSED } from "../src/team/gestures.ts";
import { grantConsented, needsReconfirm } from "../contract-consent.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Grant, Member } from "../contract-team.ts";
import { setEffectHoldForTests } from "../src/team/engine.ts";
// The 30-second hold before a guarded ship or merge, shortened for tests.
setEffectHoldForTests(25);

const TASK = "t_5e5e5e5e";
const shipAsk = (memberId: string, title = "Ship the sticky header") => ({
  memberId,
  verb: "Approve",
  title,
  unblocks: "Shipping the sticky header",
  secondary: "Deny",
  options: [{ id: "approve", label: "Approve", effect: "Push 2 commits to main. It can't be undone.", tier: "confirm" }],
  scope: { actionClass: SHIP_ACTION, targets: [TASK], members: [memberId], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  confirmLabel: "Ship to main",
});

/** Team on a fake bb: the tray's RPCs and the agent tools, as bb calls them. */
async function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  harness.sdk.stub("threads.conversationOutline", async () => ({ items: [], maxSeq: 0 }));
  const runtime = { bb, service: env.service, changed() {} } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  // The ship target is a task the lead runs; the plugin reads its head in the sandbox.
  await insertShipTask(env, TASK, "home-web");
  let head: string | null = HEAD_A;
  answerHeads(env, () => head);
  const setHead = (next: string | null) => { head = next; };
  const engine = team.engine;
  const lead = engine.store.list("member").find((m) => m.homeThreadId === "home-web") as Member;
  const rpc = <T>(method: string, input: unknown, caller?: { kind: "plugin"; pluginId: string }) =>
    harness.behavior.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<T>;
  /** The owner's taps as the tray sends them: each proven by its message through the chief home's composer. */
  const owner = trayRpc(rpc, team);
  /** The owner's tap and confirm, through the tray's handlers. */
  async function tray(askId: string) {
    let ask = engine.store.get("ask", askId);
    ask = (await owner<{ ask: Ask }>("answerAsk", { askId, revision: ask.revision, option: "approve", surface: "tray" })).ask;
    const { confirmToken } = await rpc<{ confirmToken: string }>("openAskConfirm", { askId, revision: ask.revision });
    return { revision: ask.revision, confirmToken, confirmed: await owner<Ask>("confirmAsk", { askId, revision: ask.revision, confirmToken }) };
  }
  const grantOf = (askId: string) => engine.store.list("grant").find((g) => g.askId === askId);
  const guard = (reportedAt = new Date(Date.now() - 60_000).toISOString()) =>
    findGuardGrant(engine, { memberId: lead.id, actionClass: SHIP_ACTION, target: TASK, reportedAt });
  return { env, harness, team, engine, lead, rpc, owner, tray, grantOf, guard, setHead };
}

test("a tap through the tray's UI handler is the owner's consent, bound to the ask, revision and option", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  const { revision, confirmed } = await e.tray(ask.id);
  assert.equal(confirmed.state, "answered");
  assert.equal(confirmed.answer?.provenance, "owner tap");
  const grant = e.grantOf(ask.id)!;
  assert.equal(grant.consent?.channel, "bb-ui");
  assert.equal(grant.consent?.via, "confirmAsk");
  assert.equal(grant.consent?.gesture?.threadId, "home-chief", "proven by the tray's message in the chief's home");
  assert.deepEqual(grant.consent?.subject, { kind: "ask", askId: ask.id, revision, option: "approve" });
  assert.ok(grantConsented(grant));
  // The guard and team_grant_use read the same record.
  assert.ok(e.guard().ok);
  e.engine.useGrant(grant.id, e.lead.id, SHIP_ACTION, TASK);
  assert.equal(e.grantOf(ask.id)!.status, "used");
});

test("an RPC call alone (bb's CLI, an agent's shell) is no tap: an ask's confirm or an answer that takes effect at once needs the tray's message", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  // Choosing an option that waits for its confirm decides nothing yet: a plain call, as before.
  const chosen = (await e.rpc<{ ask: Ask }>("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" })).ask;
  assert.equal(chosen.state, "confirming");
  const { confirmToken } = await e.rpc<{ confirmToken: string }>("openAskConfirm", { askId: ask.id, revision: chosen.revision });
  // The confirm, as `bb plugin rpc call` sends it (a client, like bb's app): refused, and nothing is granted.
  await assert.rejects(e.rpc("confirmAsk", { askId: ask.id, revision: chosen.revision, confirmToken }), new RegExp(NEEDS_GESTURE));
  // With a request it opened itself but no message of the owner's: refused too.
  const opened = await e.rpc<{ requestId: string; text: string; threadId: string }>("openOwnerGesture", { kind: "confirmAsk", askId: ask.id, revision: chosen.revision });
  assert.equal(opened.text, "[team · tap] Confirm “Approve” on “Ship the sticky header”. [/team]");
  await assert.rejects(e.rpc("confirmAsk", { askId: ask.id, revision: chosen.revision, confirmToken, gesture: opened.requestId }), new RegExp(NEEDS_GESTURE));
  // Its words sent through the CLI with this plugin's data: refused at the dispatch hook, and not sent.
  assert.deepEqual(e.team.dispatch(trayMessage(opened.threadId, opened.text, opened.requestId, { origin: "cli" }) as never), { action: "reject", message: GESTURE_REFUSED });
  await assert.rejects(e.rpc("confirmAsk", { askId: ask.id, revision: chosen.revision, confirmToken, gesture: opened.requestId }), new RegExp(NEEDS_GESTURE));
  assert.equal(e.engine.store.get("ask", ask.id).state, "confirming");
  assert.equal(e.grantOf(ask.id), undefined);
  // An answer that takes effect at once (a Contained scope) is refused the same way.
  const contained = e.engine.createAsk({
    ...shipAsk(e.lead.id, "Restart staging"),
    options: [{ id: "approve", label: "Restart", effect: "Restart the staging API", tier: "contained" }],
    scope: { actionClass: "restart-nonprod", targets: ["staging"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  await assert.rejects(e.rpc("answerAsk", { askId: contained.id, revision: contained.revision, option: "approve", surface: "tray" }), new RegExp(NEEDS_GESTURE));
  assert.deepEqual([e.engine.store.get("ask", contained.id).state, e.grantOf(contained.id)], ["open", undefined]);
  // The engine refuses a consent an RPC call minted for either, whoever calls it.
  const rpcTap = ownerTap("confirmAsk").consent({ kind: "ask", askId: ask.id, revision: chosen.revision, option: "approve" });
  assert.throws(() => e.engine.confirm(ask.id, chosen.revision, confirmToken, rpcTap), new RegExp(NEEDS_GESTURE));
  const rpcAnswer = ownerTap("answerAsk").consent({ kind: "ask", askId: contained.id, revision: contained.revision, option: "approve" });
  assert.throws(() => e.engine.answer({ askId: contained.id, revision: contained.revision, option: "approve", text: "", surface: "tray" }, rpcAnswer), new RegExp(NEEDS_GESTURE));
  // The tray's own way: its message through the chief home's composer proves the tap, then the same calls work.
  const confirmed = await e.owner<Ask>("confirmAsk", { askId: ask.id, revision: chosen.revision, confirmToken });
  assert.equal(confirmed.state, "answered");
  assert.ok(grantConsented(e.grantOf(ask.id)!));
  const restarted = (await e.owner<{ ask: Ask }>("answerAsk", { askId: contained.id, revision: contained.revision, option: "approve", surface: "tray" })).ask;
  assert.equal(restarted.answer?.consent?.gesture?.threadId, "home-chief");
});

test("provenance comes from the handler, never from the input: another plugin's call and client fields don't count", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  // Another plugin calling through bb.sdk.plugins.callRpc isn't the owner's app.
  await assert.rejects(
    e.rpc("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" }, { kind: "plugin", pluginId: "other" }),
    new RegExp(NOT_OWNER),
  );
  assert.equal(e.engine.store.get("ask", ask.id).state, "open");
  // A client can't name a surface that would pass for a tool, or set provenance or consent.
  await assert.rejects(e.rpc("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tool" }));
  const sneaky = await e.rpc<{ ask: Ask }>("answerAsk", {
    askId: ask.id, revision: ask.revision, option: "approve", surface: "tray",
    provenance: "typed reply", consent: { id: "oc_forged", channel: "bb-ui", via: "confirmAsk", subject: { kind: "ask", askId: ask.id, revision: 99, option: "approve" }, at: "2026-01-01T00:00:00.000Z" },
  });
  assert.equal(sneaky.ask.answer?.provenance, "owner tap");
  assert.notEqual(sneaky.ask.answer?.consent?.id, "oc_forged");
  assert.equal(sneaky.ask.answer?.consent?.subject.kind === "ask" && sneaky.ask.answer.consent.subject.revision, ask.revision);
  // Nor with the owner's proven tap: another plugin that saw its id can't use it, or use it up.
  const second = e.engine.createAsk(shipAsk(e.lead.id));
  const confirming = (await e.owner<{ ask: Ask }>("answerAsk", { askId: second.id, revision: second.revision, option: "approve", surface: "tray" })).ask;
  const { confirmToken } = await e.rpc<{ confirmToken: string }>("openAskConfirm", { askId: second.id, revision: confirming.revision });
  const gesture = await trayGesture(e.rpc, e.team, { kind: "confirmAsk", askId: second.id, revision: confirming.revision });
  const other = { kind: "plugin" as const, pluginId: "other" };
  await assert.rejects(e.rpc("confirmAsk", { askId: second.id, revision: confirming.revision, confirmToken, gesture }, other), new RegExp(NOT_OWNER));
  await assert.rejects(e.rpc("openOwnerGesture", { kind: "confirmAsk", askId: second.id, revision: confirming.revision }, other), new RegExp(NOT_OWNER));
  assert.equal((await e.rpc<{ state: string }>("ownerGestureState", { requestId: gesture })).state, "proven", "still the owner's");
  assert.equal(e.grantOf(second.id), undefined, "nothing was confirmed");
  await e.rpc("confirmAsk", { askId: second.id, revision: confirming.revision, confirmToken, gesture });
  assert.equal(e.grantOf(second.id)?.status, "active", "the owner's own call still confirms");
});

test("no agent tool can make the owner's consent: every Team tool, with forged fields, leaves no consented grant", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  const forged = { id: "oc_forged", channel: "bb-ui", via: "confirmAsk", subject: { kind: "ask", askId: ask.id, revision: ask.revision, option: "approve" }, at: new Date().toISOString() };
  const input = {
    askId: ask.id, revision: ask.revision, option: "approve", text: "ship it", quote: "ship it", surface: "tray",
    provenance: "owner tap", consent: forged, confirmToken: "ct_forged", grantId: "g_forged", actionClass: SHIP_ACTION, target: TASK,
    evidence: "Shipped", memberId: e.lead.id,
  };
  const tools = e.harness.inspection.registrations.agentTools.map((tool) => tool.name);
  assert.ok(tools.includes("team_answer_card") && tools.includes("team_grant_use"), tools.join(", "));
  // Each tool with the forged fields (most refuse the input; none may record consent).
  let ran = 0;
  for (const name of tools)
    for (const threadId of ["home-web", "home-chief"])
      await e.harness.callAgentTool(name, input, { threadId }).then(() => ran++, () => undefined);
  assert.ok(ran > 0, "some tools ran with these fields");
  const after = e.engine.store.get("ask", ask.id);
  assert.notEqual(after.answer?.provenance, "owner tap");
  assert.equal(after.answer?.consent ?? null, null);
  assert.ok(!e.engine.store.list("grant").some(grantConsented));
  // The engine itself refuses anything but a consent minted by a UI handler.
  const real = ownerTap("confirmAsk").consent({ kind: "ask", askId: ask.id, revision: ask.revision, option: "approve" });
  const answer = { askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" as const };
  assert.throws(() => e.engine.answer(answer, forged as never), new RegExp(NOT_OWNER));
  assert.throws(() => e.engine.answer(answer, structuredClone(real)), new RegExp(NOT_OWNER), "a copy of a real one");
  assert.throws(() => e.engine.answer(answer, JSON.parse(JSON.stringify(real))), new RegExp(NOT_OWNER), "a stored one");
  assert.throws(() => ownerTap("answerAsk", "plugin").consent(real.subject), new RegExp(NOT_OWNER), "another plugin");
  // A typed reply (team_answer_card's path) never makes a grant, even for a Contained scope.
  const contained = e.engine.createAsk({
    ...shipAsk(e.lead.id, "Restart staging"),
    options: [{ id: "approve", label: "Restart", effect: "Restart the staging API", tier: "contained" }],
    scope: { actionClass: "restart-nonprod", targets: ["staging"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  const typed = e.engine.answer({ askId: contained.id, revision: contained.revision, option: "approve", text: "restart it", surface: "tool" }, "typed reply");
  assert.equal(typed.ask.state, "confirming", "it waits for the owner's confirm in bb");
  assert.equal(e.grantOf(contained.id), undefined);
});

test("only UI RPC modules and the chief-chat check mint consent; agent tool modules can't reach it", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
  const source = files("src").map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const minting = source.filter((f) => /registerOwnerRpc\(/.test(f.text) && f.path !== join("src", "owner-consent.ts")).map((f) => f.path).sort();
  assert.deepEqual(minting, [join("src", "merge.ts"), join("src", "rpc.ts"), join("src", "team", "runtime.ts")]);
  for (const f of source.filter((f) => f.text.includes("bb.agents.registerTool")))
    if (f.path !== join("src", "team", "runtime.ts")) assert.doesNotMatch(f.text, /owner-consent/, `${f.path} registers tools`);
  // In Team's runtime the tools' handlers get (input, threadId, signal), never an OwnerTap.
  const team = source.find((f) => f.path === join("src", "team", "runtime.ts"))!.text;
  assert.match(team, /const result = await run\(value, ctx\.threadId, ctx\.signal\);/);
  assert.doesNotMatch(team.slice(team.indexOf("function tool<")), /owner\.consent\(/);
  // The second channel (§5.13): only the chief-chat check registers the owner's message and mints from it.
  const callers = (pattern: RegExp) => source.filter((f) => pattern.test(f.text) && f.path !== join("src", "owner-consent.ts")).map((f) => f.path).sort();
  assert.deepEqual(callers(/heardFromOwner\(/), [join("src", "team", "chief-consent.ts")]);
  assert.deepEqual(callers(/chiefConsent\(/), [join("src", "team", "chief-consent.ts")]);
  // The third: only the dispatch hook's check of the tray's message makes a gesture tap.
  assert.deepEqual(callers(/gestureTap\(/), [join("src", "team", "gestures.ts")]);
  assert.deepEqual(callers(/gestures\.prove\(/), [join("src", "team", "runtime.ts")]);
  assert.match(team.slice(team.indexOf("function dispatch("), team.indexOf("function dispatch(") + 600), /const gesture = gestures\.prove\(context\);/);
});

test("a replayed or stale tap is refused", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  const { revision, confirmToken } = await e.tray(ask.id);
  // The same confirm again, and the first tap again at its old revision.
  await assert.rejects(e.rpc("confirmAsk", { askId: ask.id, revision, confirmToken }), /timed out or changed/);
  const replay = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" });
  assert.match(replay.message, /Already answered|changed/);
  assert.equal(e.engine.store.list("grant").filter((g) => g.askId === ask.id).length, 1, "one grant, one consent");
  // A stale revision: the ask changed after the tap was shown.
  const next = e.engine.createAsk(shipAsk(e.lead.id, "Ship the footer"));
  const chosen = (await e.rpc<{ ask: Ask }>("answerAsk", { askId: next.id, revision: next.revision, option: "approve", surface: "strip" })).ask;
  const opened = await e.rpc<{ confirmToken: string }>("openAskConfirm", { askId: next.id, revision: chosen.revision });
  e.engine.putAsk(e.engine.store.get("ask", next.id), { title: "Ship the footer (edited)" });
  await assert.rejects(e.rpc("confirmAsk", { askId: next.id, revision: chosen.revision, confirmToken: opened.confirmToken }), /changed/);
  assert.equal(e.grantOf(next.id), undefined);
  // And a consent for one option or revision never applies to another.
  const third = e.engine.createAsk(shipAsk(e.lead.id, "Ship the banner"));
  const wrong = ownerTap().consent({ kind: "ask", askId: third.id, revision: third.revision, option: "secondary" });
  assert.throws(() => e.engine.answer({ askId: third.id, revision: third.revision, option: "approve", text: "", surface: "tray" }, wrong), /something else/);
});

test("an older grant without a consent record: refused, one step to confirm again, then accepted", async (t) => {
  const e = await setup(t);
  const ask = e.engine.createAsk(shipAsk(e.lead.id));
  await e.tray(ask.id);
  // As an older version stored it: the answer as "unverified tap", the grant without a record.
  const stored = e.engine.store.get("ask", ask.id);
  e.engine.store.put("ask", { ...stored, answer: { ...stored.answer!, provenance: "unverified tap", surface: "tool", consent: null } }, stored.revision);
  const grant = e.grantOf(ask.id)!;
  e.engine.store.put("grant", { ...grant, consent: null }, grant.revision);
  const state = e.engine.state();
  assert.ok(needsReconfirm(e.engine.store.get("ask", ask.id), state.grants));
  assert.match(JSON.stringify(e.guard()), /confirm it again in bb/);
  assert.throws(() => e.engine.useGrant(grant.id, e.lead.id, SHIP_ACTION, TASK), /Confirm again in bb/);
  // The one step: Confirm again in bb opens the usual confirm; the old grant is revoked.
  const reopened = await e.rpc<Ask>("reconfirmAsk", { askId: ask.id, revision: e.engine.store.get("ask", ask.id).revision });
  assert.equal(reopened.state, "confirming");
  assert.equal(e.engine.store.get("grant", grant.id).status, "revoked");
  await assert.rejects(e.rpc("reconfirmAsk", { askId: ask.id, revision: reopened.revision }), /changed/, "used once");
  // Opening the confirm reads the ship facts again, so the revision moves on.
  const opened = await e.rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId: ask.id, revision: reopened.revision });
  assert.equal(opened.ask.work?.[0]?.repos[0]?.head, "a".repeat(40));
  await e.owner("confirmAsk", { askId: ask.id, revision: opened.ask.revision, confirmToken: opened.confirmToken });
  const fresh = e.engine.store.list("grant").find((g: Grant) => g.askId === ask.id && g.status === "active")!;
  assert.ok(grantConsented(fresh));
  assert.ok(e.guard().ok);
  assert.ok(!needsReconfirm(e.engine.store.get("ask", ask.id), e.engine.state().grants));
});

test("the relabel migration: older taps from the app become owner taps once; others stay", () => {
  const engine = new TeamEngine(memoryStore().team, () => {}, () => new Date("2026-12-15T09:00:00Z"));
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const older = (title: string, surface: string) => {
    const ask = engine.createAsk({ ...shipAsk(lead.id, title), options: [{ id: "approve", label: "OK", effect: "OK", tier: "contained" }], scope: null });
    const answered = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve" }).ask;
    return engine.store.put("ask", { ...answered, answer: { ...answered.answer!, provenance: "unverified tap", surface, consent: null } }, answered.revision);
  };
  const tray = older("From the tray", "tray"),
    strip = older("From the strip", "strip"),
    tool = older("Named tool", "tool"),
    cli = older("Named cli", "cli");
  assert.equal(engine.relabelOlderTaps(), 2);
  assert.equal(engine.store.get("ask", tray.id).answer?.provenance, "owner tap");
  assert.equal(engine.store.get("ask", strip.id).answer?.provenance, "owner tap");
  assert.equal(engine.store.get("ask", tray.id).revision, tray.revision, "an open confirm keeps working");
  assert.equal(engine.store.get("ask", tool.id).answer?.provenance, "unverified tap", "not provably from the app");
  assert.equal(engine.store.get("ask", cli.id).answer?.provenance, "unverified tap");
  // Labels only: no consent record is made up.
  assert.equal(engine.store.get("ask", tray.id).answer?.consent, null);
  assert.equal(engine.relabelOlderTaps(), 0, "once");
});

test("the Ship and Merge forms carry the same consent record, minted by their UI handlers", async () => {
  const { approveRequest } = await import("./owner-tap.ts");
  const ship = approveRequest("ship")("t_1", "req-1");
  assert.equal(ship.channel, "bb-ui");
  assert.equal(ship.via, "requestShip");
  assert.deepEqual(ship.subject, { kind: "task", taskId: "t_1", action: "ship", requestId: "req-1" });
  assert.equal(approveRequest("merge")("t_1", "req-2").via, "requestMerge");
  // A tap engine API never accepts a form's consent for an ask. The engine
  // reads the real clock, as shipAsk's expiry (a day from now) does.
  const engine = new TeamEngine(memoryStore().team, () => {}, () => new Date());
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const ask = engine.createAsk(shipAsk(lead.id));
  assert.throws(() => engine.answer({ askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" }, ship), /something else/);
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve" }).ask;
  const { confirmToken } = engine.openConfirm(chosen.id, chosen.revision);
  assert.equal(tapConfirm(engine, chosen.id, chosen.revision, confirmToken).state, "answered");
});

test("a merge confirmation names its own request: a consent for another merge form is refused", async () => {
  const { approveRequest } = await import("./owner-tap.ts");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => new Date("2026-12-15T09:00:00Z"));
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const ask = engine.createAsk({
    memberId: lead.id, taskId: "t_pr", verb: "Review", title: "Review and merge the fix", unblocks: "Merging the fix", secondary: "Not now",
    options: [{ id: "merge", label: "Merge…", effect: "Merge the pull request", tier: "confirm" }],
  });
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "merge" }).ask;
  assert.equal(chosen.state, "confirming");
  const form = approveRequest("merge");
  assert.throws(() => engine.acceptMergeConfirmation(chosen.id, chosen.revision, "req-a", form("t_pr", "req-b")), /something else/);
  assert.throws(() => engine.acceptMergeConfirmation(chosen.id, chosen.revision, "req-a", form("t_other", "req-a")), /something else/);
  assert.equal(engine.store.get("ask", chosen.id).state, "confirming");
  assert.equal(engine.acceptMergeConfirmation(chosen.id, chosen.revision, "req-a", form("t_pr", "req-a")).state, "answered");
});
