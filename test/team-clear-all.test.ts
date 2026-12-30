// Clear all in the tray's Cleanup group (src/team/cleanup.ts): the owner's
// one tap, after one confirm, lets go of every "Ship or let go" card in it.
// Each task's work is archived and verified first; a card whose archive
// fails, whose tree is dirty, or that changed meanwhile stays and says why;
// due cards and anything outside Cleanup are left alone; Undo stops what
// isn't let go yet; and no agent tool, CLI command or other plugin can start it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { insertShipTask } from "./ship-heads.ts";
import { ownerTap, trayRpc } from "./owner-tap.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { KEPT_CHANGED, type ArchiveManifestEntry } from "../src/team/cleanup.ts";
import { KEPT_DIRTY, type ArchiveOutcome } from "../src/archive-work.ts";
import { NOT_OWNER } from "../src/owner-consent.ts";
import { answerSource } from "../contract-consent.ts";
import { clearAllAsks, clearAllKept, clearAllQuestion, trayModel } from "../web/team-asks-logic.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, TeamState } from "../contract-team.ts";

const DAY = 86_400_000;
const sha = (id: string) => (id.replace(/[^0-9a-f]/g, "") + "f".repeat(40)).slice(0, 40);
type Answer = "ok" | "dirty" | "push-fails";

async function setup(t: { after(fn: () => unknown): void }, options: { undoMs?: number; concurrency?: number; archive?: (taskId: string, real: (id: string) => Promise<ArchiveOutcome>) => Promise<ArchiveOutcome> } = {}) {
  const env = makeService();
  env.boat.limitsValue.maxActiveSandboxes = 20;
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  harness.sdk.stub("threads.conversationOutline", async () => ({ items: [], maxSeq: 0 }));
  const runtime = {
    bb, service: env.service, changed() {},
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here" }),
    notify: async () => {},
  } as unknown as Runtime;
  const real = (id: string) => env.service.archiveWork(id);
  const team = createTeamRuntime(runtime, {
    pullRequestStates: async () => new Map(),
    cleanup: {
      undoMs: options.undoMs ?? 40,
      ...(options.concurrency ? { concurrency: options.concurrency } : {}),
      ...(options.archive ? { archive: (id: string) => options.archive!(id, real) } : {}),
    },
  });
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const rpc = <T>(method: string, input: unknown, caller?: { kind: "plugin"; pluginId: string }) =>
    harness.behavior.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<T>;

  // The sandbox answers the archive script as each task's `answers` says; `order` records archives and closes.
  const answers = new Map<string, Answer>();
  const order: string[] = [];
  const previous = env.boat.execResult;
  env.boat.execResult = (script) => {
    const id = script.match(/refs\/archive\/(t_[\w-]+)/)?.[1];
    if (!id || !script.includes("BOAT_ARCHIVE_DONE")) return previous(script);
    order.push(`archive:${id}`);
    const answer = answers.get(id) ?? "ok";
    if (answer === "dirty") return { exitCode: 3, stdout: "BOAT_ARCHIVE_ERROR 0 dirty\n", stderr: "" };
    if (answer === "push-fails") return { exitCode: 3, stdout: "BOAT_ARCHIVE_ERROR 0 push\nBOAT_ARCHIVE_DETAIL remote: Permission to acme/web.git denied.\n", stderr: "" };
    return { exitCode: 0, stdout: `BOAT_ARCHIVED 0 ${sha(id)} boat/sticky-header 3\nBOAT_ARCHIVE_DONE\n`, stderr: "" };
  };
  const close = env.service.closeTask.bind(env.service);
  env.service.closeTask = (async (id: string, opts: Parameters<typeof close>[1]) => {
    order.push(`close:${id}`);
    return close(id, opts);
  }) as typeof env.service.closeTask;

  /** A push task whose sandbox stopped 11 days ago with unshipped work: Harbormaster warns, Team adopts it into Cleanup. */
  async function stale(...ids: string[]) {
    for (const id of ids) {
      await insertShipTask(env, id, "home-web", `Work ${id}`);
      env.store.update(id, { turns: 1, unshipped: 3, repo: "acme/web" });
      env.boat.sandboxes.set(`bx_${id}`, {
        id: `bx_${id}`, name: `bx_${id}`, state: "stopped", health: "ok", url: null, desktopUrl: null, environment: "base",
        createdAt: new Date(Date.now() - 12 * DAY).toISOString(), archiveAfter: null, stoppedAt: new Date(Date.now() - 11 * DAY).toISOString(),
        setupStatus: null, error: null, machineType: null,
      });
    }
    (env.service as unknown as { lastRetentionCheck: number }).lastRetentionCheck = 0;
    await env.service.sweep();
    await rpc<TeamState>("teamState", null);
  }
  const state = () => rpc<TeamState>("teamState", null);
  const askFor = (taskId: string) => {
    const decision = env.store.decisions({ limit: 1000 }).find((d) => d.taskIds.includes(taskId) && /boat deletes its stopped sandbox/.test(d.question))!;
    return engine.store.list("ask").find((a) => a.legacyDecisionId === decision.id)!;
  };
  /** What the tray's Cleanup group shows now, and what its Clear all would send. */
  async function cleanupGroup() {
    const s = await state();
    const cleanup = trayModel(s, Date.parse(s.now))?.cleanup ?? [];
    return { state: s, cleanup, clearable: clearAllAsks(cleanup, s) };
  }
  /** The owner's Let all go, through the tray's handler, its tap proven by the tray's message in Nora's chat. */
  const tray = trayRpc(rpc, team);
  const clearAll = (asks: readonly Pick<Ask, "id" | "revision">[], caller?: { kind: "plugin"; pluginId: string }) =>
    (caller ? rpc : tray)<{ jobId: string; count: number; skipped: number; undoUntil: string }>("confirmClearAll", { items: asks.map((a) => ({ askId: a.id, revision: a.revision })) }, caller);
  const status = (id: string) => env.store.get(id)!.status;
  return { env, harness, team, engine, rpc, answers, order, stale, state, askFor, cleanupGroup, clearAll, status };
}

test("the owner's tap clears every Cleanup card, each archived and verified before it's let go", async (t) => {
  const e = await setup(t, { undoMs: 600 });
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  const { cleanup, clearable } = await e.cleanupGroup();
  assert.equal(cleanup.length, 3, "all three are in Cleanup");
  assert.equal(clearable.length, 3);
  assert.equal(clearAllQuestion(3), "Let go of 3 old items? Their work is archived first, so nothing is lost.");
  const started = await e.clearAll(clearable);
  assert.deepEqual([started.count, started.skipped], [3, 0]);
  assert.deepEqual((await e.state()).cleanup.busy.sort(), clearable.map((a) => a.id).sort());
  // The archives run at once, two at a time; nothing is let go inside the Undo window.
  for (let i = 0; i < 200 && e.order.filter((o) => o.startsWith("archive:")).length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(Date.now() < Date.parse(started.undoUntil), "still inside the Undo window");
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["idle", "idle", "idle"]);
  await e.team.cleanup.settled();
  for (const id of ["t_0000000a", "t_0000000b", "t_0000000c"]) {
    assert.equal(e.status(id), "cancelled", id);
    assert.ok(e.order.indexOf(`archive:${id}`) >= 0 && e.order.indexOf(`archive:${id}`) < e.order.indexOf(`close:${id}`), `${id}: archived before it was let go`);
    // Answered with the owner's consent: their tap, on the confirm, for this card's Let it go. Not retired.
    const ask = e.askFor(id);
    assert.equal(ask.state, "answered");
    assert.equal(ask.options.find((o) => o.id === ask.answer!.option)?.label, "Let it go");
    assert.deepEqual([ask.answer!.provenance, ask.answer!.consent?.channel, ask.answer!.consent?.via], ["owner tap", "bb-ui", "confirmClearAll"]);
    assert.equal(answerSource(ask.answer), "Confirmed in bb");
    const decision = e.env.store.decision(ask.legacyDecisionId!)!;
    assert.deepEqual([decision.status, decision.answer], ["answered", "Let it go"]);
    // Its sandbox goes, as Close on the overview does it.
    assert.equal(e.env.boat.sandboxes.has(`bx_${id}`), false);
  }
  const after = await e.cleanupGroup();
  assert.deepEqual([after.cleanup.length, after.state.cleanup.busy.length, after.state.cleanup.kept.length], [0, 0, 0]);
});

test("an archive that fails keeps its card, says why, and the others are let go", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  e.answers.set("t_0000000b", "push-fails");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["cancelled", "idle", "cancelled"]);
  const kept = e.askFor("t_0000000b");
  assert.equal(kept.state, "open", "never discarded unarchived");
  assert.equal(e.env.store.decision(kept.legacyDecisionId!)!.status, "open");
  assert.ok(!e.order.includes("close:t_0000000b"));
  // The card says why, and stays in Cleanup.
  const { state, cleanup } = await e.cleanupGroup();
  assert.deepEqual(cleanup.map((a) => a.id), [kept.id]);
  assert.match(clearAllKept(kept, state) ?? "", /^Not archived: the push to its archive failed \(remote: Permission to acme\/web\.git denied\.\)\. It was kept\.$/);
  // Its failed archive isn't in the manifest.
  assert.deepEqual(e.team.cleanup.manifest().map((m) => m.taskId).sort(), ["t_0000000a", "t_0000000c"]);
});

test("a dirty tree is kept: nothing is pushed and nothing is let go", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000d");
  e.answers.set("t_0000000d", "dirty");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  await e.team.cleanup.settled();
  assert.deepEqual([e.status("t_0000000a"), e.status("t_0000000d")], ["cancelled", "idle"]);
  const dirty = e.askFor("t_0000000d");
  assert.equal(dirty.state, "open");
  assert.equal(clearAllKept(dirty, await e.state()), KEPT_DIRTY);
  assert.equal(e.env.store.latestEvent("t_0000000d", "archived"), null);
  assert.ok(e.env.boat.sandboxes.has("bx_t_0000000d"), "its sandbox stays, with the work");
  // Tried again later, once it's clean: the earlier note goes and it's let go.
  e.answers.set("t_0000000d", "ok");
  await e.clearAll([e.askFor("t_0000000d")]);
  await e.team.cleanup.settled();
  assert.equal(e.status("t_0000000d"), "cancelled");
});

test("due cards and cards outside Cleanup are left exactly as they were, even when named", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000e");
  // The same warning with a due time leads the tray instead of Cleanup.
  const due = e.engine.putAsk(e.askFor("t_0000000e"), { due: new Date(Date.now() + 3_600_000).toISOString() });
  // A decision that isn't housekeeping, about another task.
  await insertShipTask(e.env, "t_0000000f", "home-web", "Footer");
  e.env.store.addDecision({ orchestratorThreadId: "home-web", question: "Ship t_0000000f to main now?", recommendation: "Ship it", options: ["Ship it", "Let it go"], taskIds: ["t_0000000f"] });
  const before = await e.cleanupGroup();
  const other = before.state.asks.find((a) => a.legacyDecisionId && /t_0000000f/.test(a.context))!;
  assert.deepEqual(before.cleanup.map((a) => a.id), [e.askFor("t_0000000a").id], "only the one card is in Cleanup");
  // A client names all three: only the Cleanup card counts.
  const started = await e.clearAll([e.askFor("t_0000000a"), due, other]);
  assert.deepEqual([started.count, started.skipped], [1, 2]);
  await e.team.cleanup.settled();
  assert.equal(e.status("t_0000000a"), "cancelled");
  for (const [task, ask] of [["t_0000000e", due], ["t_0000000f", other]] as const) {
    assert.equal(e.status(task), "idle", task);
    const now = e.engine.store.get("ask", ask.id);
    assert.deepEqual([now.state, now.revision, now.answer], ["open", ask.revision, null], task);
    assert.ok(!e.order.includes(`archive:${task}`) && !e.order.includes(`close:${task}`), `${task} wasn't archived or closed`);
    assert.equal(clearAllKept(now, await e.state()), null, `${task} has no note`);
  }
});

test("no agent tool, CLI command or other plugin can start Clear all", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b");
  const { clearable } = await e.cleanupGroup();
  // Another plugin calling the tray's handler isn't the owner's app.
  await assert.rejects(e.clearAll(clearable, { kind: "plugin", pluginId: "other" }), new RegExp(NOT_OWNER));
  // Every agent tool, from the lead's chat and the chief's, with Clear all's input and forged consent.
  const forged = (askId: string, revision: number) => ({ id: "oc_forged", channel: "bb-ui", via: "confirmClearAll", subject: { kind: "ask", askId, revision, option: "1" }, at: new Date().toISOString(), words: null });
  const input = {
    items: clearable.map((a) => ({ askId: a.id, revision: a.revision })), askId: clearable[0]!.id, revision: clearable[0]!.revision, option: "1",
    jobId: "ca_x", consent: forged(clearable[0]!.id, clearable[0]!.revision), surface: "tray", text: "Let it go", quote: "Clear all", action: "discard", targets: ["t_0000000a"],
  };
  const tools = e.harness.inspection.registrations.agentTools.map((tool) => tool.name);
  assert.ok(tools.length > 0);
  assert.ok(!tools.some((name) => /clear|cleanup/i.test(name)), tools.join(", "));
  for (const name of tools)
    for (const threadId of ["home-web", "home-chief"]) await e.harness.callAgentTool(name, input, { threadId }).catch(() => undefined);
  await e.team.cleanup.settled();
  assert.deepEqual([e.status("t_0000000a"), e.status("t_0000000b")], ["idle", "idle"]);
  assert.ok(!e.order.some((o) => o.startsWith("archive:") || o.startsWith("close:")), e.order.join(", "));
  for (const ask of clearable) assert.equal(e.engine.store.get("ask", ask.id).state, "open");
  // The job and the engine refuse anything but a consent the tray's handler minted.
  const fakeTap = { consent: (subject: unknown) => ({ id: "oc_x", channel: "bb-ui", via: "confirmClearAll", subject, at: new Date().toISOString(), words: null }) };
  // (Read the cards again: a tool may have recorded a recommendation on them, a new revision.)
  const fresh = [e.askFor("t_0000000a"), e.askFor("t_0000000b")].map((a) => ({ askId: a.id, revision: a.revision }));
  assert.throws(() => e.team.cleanup.start(fresh, fakeTap as never), new RegExp(NOT_OWNER));
  assert.throws(() => e.team.cleanup.start(fresh, ownerTap("confirmClearAll", "plugin")), new RegExp(NOT_OWNER));
  const ask = e.askFor("t_0000000a");
  assert.throws(() => e.engine.answerCleared(ask.id, ask.revision, "1", forged(ask.id, ask.revision) as never), new RegExp(NOT_OWNER));
  assert.deepEqual((await e.state()).cleanup.busy, []);
  // Only the tray's UI handler starts it: no tool, CLI or other module reaches the job or its archive step.
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
  const source = [...files("src"), "server.ts"].map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const callers = (pattern: RegExp) => source.filter((f) => pattern.test(f.text)).map((f) => f.path).sort();
  assert.deepEqual(callers(/cleanup\.start\(/), [join("src", "team", "runtime.ts")]);
  assert.deepEqual(callers(/\.archiveWork\(/), [join("src", "team", "cleanup.ts")]);
  assert.deepEqual(callers(/\.answerCleared\(/), [join("src", "team", "cleanup.ts")]);
  // Its handler is registered in one place, with the tray's other owner handlers.
  assert.deepEqual(callers(/confirmClearAll:/), [join("src", "team", "runtime.ts")]);
  assert.deepEqual(callers(/confirmClearAll/).filter((path) => !path.startsWith(join("src", "team"))), [], "no CLI or tool module names it");
  const team = source.find((f) => f.path === join("src", "team", "runtime.ts"))!.text;
  const handlers = team.slice(team.indexOf("registerOwnerRpc(bb, teamRpcContract"), team.indexOf("function tool<"));
  assert.match(handlers, /confirmClearAll: async \(input, owner\) => \{\s*refusePlugins\(owner\);[\s\S]*gestures\.take\(input\.gesture[\s\S]*cleanup\.start\(input\.items, tap\)/);
  assert.doesNotMatch(team.slice(team.indexOf("function tool<")), /cleanup\.start\(/);
});

test("Undo within the window keeps every card; nothing is let go", async (t) => {
  const e = await setup(t, { undoMs: 2_000 });
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  const { clearable } = await e.cleanupGroup();
  const started = await e.clearAll(clearable);
  const undone = await e.rpc<{ stopped: number }>("undoClearAll", { jobId: started.jobId });
  assert.equal(undone.stopped, 3);
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["idle", "idle", "idle"]);
  assert.ok(!e.order.some((o) => o.startsWith("close:")));
  for (const ask of clearable) {
    const now = e.engine.store.get("ask", ask.id);
    assert.deepEqual([now.state, now.revision], ["open", ask.revision]);
    assert.equal(e.env.store.decision(now.legacyDecisionId!)!.status, "open");
  }
  const { state, cleanup } = await e.cleanupGroup();
  assert.equal(cleanup.length, 3);
  assert.deepEqual([state.cleanup.kept, state.cleanup.busy], [[], []], "kept on the owner's word: no note");
  // A second Undo has nothing left to stop.
  assert.equal((await e.rpc<{ stopped: number }>("undoClearAll", { jobId: started.jobId })).stopped, 0);
});

test("Undo stops the cards not let go yet; one already let go stays let go, and archives stay", async (t) => {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const e = await setup(t, {
    undoMs: 0,
    concurrency: 1,
    // The first card's archive goes through at once; the second waits until the test lets it.
    archive: async (id, real) => {
      if (id !== "t_0000000a") await gate;
      return real(id);
    },
  });
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  // In this order (the tray sends newest first; the job keeps the order it's given).
  const started = await e.clearAll(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.askFor));
  for (let i = 0; i < 200 && e.status("t_0000000a") !== "cancelled"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(e.status("t_0000000a"), "cancelled", `${e.order.join(", ")} ${e.harness.inspection.logEntries.map((l) => l.message).join(" | ")}`);
  const undone = await e.rpc<{ stopped: number }>("undoClearAll", { jobId: started.jobId });
  assert.equal(undone.stopped, 2);
  open();
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["cancelled", "idle", "idle"]);
  // The card in flight finished its archive (harmless, and recorded); the queued one never started.
  assert.deepEqual(e.team.cleanup.manifest().map((m) => m.taskId), ["t_0000000a", "t_0000000b"]);
  assert.ok(!e.order.includes("archive:t_0000000c"));
  assert.equal(e.askFor("t_0000000b").state, "open");
});

test("a card the owner answers while Clear all archives it is kept as they answered it", async (t) => {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const e = await setup(t, { undoMs: 0, archive: async (id, real) => (await gate, real(id)) });
  await e.stale("t_0000000a");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  // Meanwhile the owner taps Ship it on the card itself.
  const ask = e.askFor("t_0000000a");
  await e.rpc("answerAsk", { askId: ask.id, revision: ask.revision, option: "0", surface: "tray" });
  open();
  await e.team.cleanup.settled();
  assert.equal(e.status("t_0000000a"), "idle");
  const now = e.engine.store.get("ask", ask.id);
  assert.equal(now.state, "confirming", "their Ship it waits for its confirm");
  assert.equal(clearAllKept(now, await e.state()), KEPT_CHANGED);
});

test("the manifest, the task's history and the plugin log say what was cleared and where each archive lives", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b");
  const { clearable } = await e.cleanupGroup();
  const started = await e.clearAll(clearable);
  await e.team.cleanup.settled();
  const manifest = e.team.cleanup.manifest();
  assert.equal(manifest.length, 2);
  for (const id of ["t_0000000a", "t_0000000b"]) {
    const entry = manifest.find((m) => m.taskId === id)!;
    const expected: Omit<ArchiveManifestEntry, "verifiedAt"> = {
      jobId: started.jobId, taskId: id, title: `Work ${id}`, repo: "acme/web", path: "/home/user/work/web",
      branch: "boat/sticky-header", head: sha(id), commits: 3, ref: `refs/archive/${id}`, remote: "origin",
    };
    const { verifiedAt, ...rest } = entry;
    assert.deepEqual(rest, expected);
    assert.ok(Number.isFinite(Date.parse(verifiedAt)));
    // The task's history: the archive, then what Clear all did, with the consent and where it lives.
    assert.equal(e.env.store.latestEvent(id, "archived")?.text, `Archived before Clear all: acme/web: 3 commits on boat/sticky-header (${sha(id).slice(0, 7)}), archived at refs/archive/${id} on origin. Verified on origin.`);
    assert.match(e.env.store.latestEvent(id, "cleared")?.text ?? "", new RegExp(`^Let go with Clear all, the owner's tap in bb \\(confirmClearAll oc_\\w+\\)\\. Its work is archived: acme/web: .* archived at refs/archive/${id} on origin\\.$`));
    const logs = e.harness.inspection.logEntries.map((l) => l.message);
    assert.ok(logs.some((m) => m.startsWith(`Clear all archived ${id}: acme/web`) && m.includes(`refs/archive/${id}`)), logs.join("\n"));
    assert.ok(logs.some((m) => m.startsWith(`Clear all let go of ${id}.`)));
  }
  // No remote URL, token or email anywhere in it.
  assert.doesNotMatch(JSON.stringify(manifest), /:\/\/|token|@/i);
});
