// Every Team ask is attached to a chat, so it shows in that chat's strip
// (on the phone too): the asking member's home unless the ask names one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService, memoryStore } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Member } from "../contract-team.ts";
import { tapAnswer, tapConfirm } from "./owner-tap.ts";

function setup() {
  const store = memoryStore();
  const engine = new TeamEngine(store.team, () => {}, () => new Date("2026-12-15T09:00:00Z"));
  const chief = engine.home(engine.enable(), "home-chief");
  const web = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const docs = engine.syncLead({ threadId: "home-docs", projectId: "docs", bbProjectId: "proj_docs", projectName: "Docs" });
  return { engine, chief, web, docs };
}

function grantAsk(engine: TeamEngine, member: Member, patch: Record<string, unknown> = {}): Ask {
  return engine.createAsk({
    memberId: member.id,
    verb: "Approve",
    title: "Let the video pipeline publish drafts",
    unblocks: "Publishing drafts without asking each time",
    secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Publish drafts for a week", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
    // Five days after the engine's now, whichever clock it reads: never past, never beyond the 7-day cap.
    scope: { actionClass: "external-send", targets: ["video-drafts"], members: [member.id], uses: 3, expiresAt: new Date(engine.now().getTime() + 5 * 86_400_000).toISOString() },
    ...patch,
  });
}

test("every ask is attached to a chat: the member's home by default, refused when there's none", () => {
  const { engine, web, chief } = setup();
  assert.equal(grantAsk(engine, web).threadId, "home-web");
  assert.equal(grantAsk(engine, web, { title: "Publish from the task chat", threadId: "task-chat" }).threadId, "task-chat");
  // The engine's own asks attach to their member too (here: the chief's tray).
  const sweep = engine.createAsk({ memberId: chief.id, verb: "Decide", title: "Keep going?", unblocks: "Continuing", secondary: "Not now", options: [{ id: "go", label: "Continue", effect: "Continue", tier: "contained" }] });
  assert.equal(sweep.threadId, "home-chief");
  const homeless = engine.saveMember(engine.store.get("member", web.id), { homeThreadId: null });
  assert.throws(() => grantAsk(engine, homeless, { title: "Publish without a chat" }), /can't be shown in any chat/);
});

test("the backfill attaches waiting asks without a chat once, and is idempotent", () => {
  const { engine, web, docs } = setup();
  const detach = (ask: Ask) => engine.store.put("ask", { ...ask, threadId: null }, ask.revision);
  const waiting = detach(grantAsk(engine, web));
  const answered = detach(tapAnswer(engine, { askId: grantAsk(engine, web, { title: "Answered before" }).id, revision: 0, option: "secondary", text: "", surface: "tray" }).ask);
  assert.equal(answered.state, "answered");
  // The docs lead lost its home for now: its ask waits for a later run.
  const docsAsk = detach(grantAsk(engine, docs, { title: "Publish the docs drafts", scope: { actionClass: "external-send", targets: ["docs-drafts"], members: [docs.id], uses: 1, expiresAt: new Date(engine.now().getTime() + 86_400_000).toISOString() } }));
  const docsHome = engine.saveMember(engine.store.get("member", docs.id), { homeThreadId: null });
  assert.equal(engine.attachAskThreads(), 1);
  assert.equal(engine.store.get("ask", waiting.id).threadId, "home-web");
  assert.equal(engine.store.get("ask", answered.id).threadId, null);
  assert.equal(engine.store.get("ask", docsAsk.id).threadId, null);
  assert.equal(engine.store.setting("migrated:askThreads", false), false);
  // Again: nothing changes for what's attached; the rest attaches once it can.
  const revision = engine.store.get("ask", waiting.id).revision;
  assert.equal(engine.attachAskThreads(), 0);
  engine.saveMember(docsHome, { homeThreadId: "home-docs" });
  assert.equal(engine.attachAskThreads(), 1);
  assert.equal(engine.store.get("ask", docsAsk.id).threadId, "home-docs");
  assert.equal(engine.store.setting("migrated:askThreads", false), true);
  // Done: later runs touch nothing.
  assert.equal(engine.attachAskThreads(), 0);
  assert.equal(engine.store.get("ask", waiting.id).revision, revision);
});

test("the backfill leaves a confirm the owner has open alone and attaches it on a later run", () => {
  const { engine, web } = setup();
  const ask = grantAsk(engine, web);
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" }).ask;
  const confirming = engine.store.put("ask", { ...chosen, threadId: null }, chosen.revision);
  const { confirmToken } = engine.openConfirm(confirming.id, confirming.revision);
  assert.equal(engine.attachAskThreads(), 0);
  assert.equal(engine.store.setting("migrated:askThreads", false), false, "it runs again later");
  // The open confirm still works: the backfill didn't change its revision.
  assert.equal(tapConfirm(engine, confirming.id, confirming.revision, confirmToken).state, "answered");
});

test("Team runs the backfill when it prepares, so an old ask shows in its lead's strip", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  const runtime = { bb, service: env.service, changed() {} } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const lead = team.engine.store.list("member").find((m) => m.homeThreadId === "home-web")!;
  // An ask from before every ask had a chat, as an older version stored it.
  const created = grantAsk(team.engine, lead);
  team.engine.store.put("ask", { ...created, threadId: null }, created.revision);
  team.engine.store.saveSetting("migrated:askThreads", false);
  await team.prepare();
  assert.equal(team.engine.store.get("ask", created.id).threadId, "home-web");
  assert.equal(team.engine.store.setting("migrated:askThreads", false), true);
});

test("an ask shows only in its member's chats: its home, its open work, its live task chats", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  const runtime = { bb, service: env.service, changed() {} } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  env.store.addOrchestrator("home-api", { id: "api", name: "API" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const members = team.engine.store.list("member");
  const web = members.find((m) => m.homeThreadId === "home-web")!;
  // The web lead's live task chat, and a finished one.
  const task = (await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000)).task;
  env.store.insert({ ...task, id: "t_live", status: "idle", threadId: "chat-web-task", orchestratorThreadId: "home-web", error: null });
  env.store.insert({ ...task, id: "t_done", status: "done", threadId: "chat-web-old", orchestratorThreadId: "home-web", error: null });
  const ask = (threadId: string | null, memberId = web.id) => ({
    memberId, threadId, verb: "Approve", title: "Ship the sticky header", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
  });
  const call = async (input: unknown, threadId: string) => {
    const result = (await harness.behavior.callAgentTool("team_create_ask", input, { threadId })) as { content: { text: string }[] };
    return result.content[0].text;
  };
  for (const ok of ["home-web", "chat-web-task"])
    assert.equal((JSON.parse(await call(ask(ok), "home-web")) as { ask: Ask }).ask.threadId, ok, ok);
  for (const other of ["home-api", "home-chief", "chat-web-old", "chat-somewhere"])
    assert.match(await call(ask(other), "home-web"), /home chat or a chat you own work in/, other);
  // The chief asking for the lead: the lead's chats, never the chief's own.
  assert.equal((JSON.parse(await call(ask("chat-web-task"), "home-chief")) as { ask: Ask }).ask.threadId, "chat-web-task");
  assert.match(await call(ask("home-chief"), "home-chief"), /that lead's home chat or a chat it owns work in/);
});
