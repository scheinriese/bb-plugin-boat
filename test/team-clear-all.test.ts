// Clear all in the tray's Cleanup group (src/team/cleanup.ts): the owner's
// one tap, after one confirm, lets go of every "Ship or let go" card in it.
// Each task's work is archived and verified first; a card whose archive
// fails, whose tree is dirty, or that changed meanwhile stays and says why;
// due cards and anything outside Cleanup are left alone; Undo stops what
// isn't let go yet; and no agent tool, CLI command or other plugin can start it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { insertShipTask } from "./ship-heads.ts";
import { ownerTap } from "./owner-tap.ts";
import { archiveSandbox } from "./archive-sandbox.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { CLEAR_ALL_BATCH, KEPT_CHANGED, type ArchiveManifestEntry } from "../src/team/cleanup.ts";
import { ARCHIVE_FAILURES, KEPT_DIRTY, fingerprintOf } from "../src/archive-work.ts";
import { NOT_OWNER } from "../src/owner-consent.ts";
import { answerSource } from "../contract-consent.ts";
import { clearAllAsks, clearAllKept, clearAllQuestion, trayModel } from "../web/team-asks-logic.ts";
import type { ArchivedWork, ArchiveSandbox as SandboxRef } from "../src/service.ts";
import type { ArchivedRepo } from "../src/archive-work.ts";
import type { Runtime } from "../src/runtime.ts";
import { CLEAR_ALL_MAX, teamRpcContract, type Ask, type TeamState } from "../contract-team.ts";

const DAY = 86_400_000;

async function setup(
  t: { after(fn: () => unknown): void },
  options: {
    undoMs?: number;
    concurrency?: number;
    archiveDir?: string | null;
    archive?: (taskId: string, real: (id: string) => Promise<ArchivedWork>) => Promise<ArchivedWork>;
    stillArchived?: (taskId: string, archived: { sandbox: SandboxRef; repos: readonly ArchivedRepo[] }, real: (id: string, archived: { sandbox: SandboxRef; repos: readonly ArchivedRepo[] }) => Promise<string>) => Promise<string>;
    /** The branch the checkouts are on, and a tag on its commit (test/archive-sandbox.ts). */
    names?: { branch?: string; tag?: string };
  } = {},
) {
  const archives = options.archiveDir === undefined ? join(mkdtempSync(join(tmpdir(), "boat-clear-all-")), "archives") : options.archiveDir;
  const env = makeService({ archiveDir: archives });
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
  const realStill = (id: string, archived: { sandbox: SandboxRef; repos: readonly ArchivedRepo[] }) => env.service.stillArchived(id, archived);
  const team = createTeamRuntime(runtime, {
    pullRequestStates: async () => new Map(),
    cleanup: {
      undoMs: options.undoMs ?? 40,
      ...(options.concurrency ? { concurrency: options.concurrency } : {}),
      ...(options.archive ? { archive: (id: string) => options.archive!(id, real) } : {}),
      ...(options.stillArchived ? { stillArchived: (id: string, archived: { sandbox: SandboxRef; repos: readonly ArchivedRepo[] }) => options.stillArchived!(id, archived, realStill) as never } : {}),
    },
  });
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const rpc = <T>(method: string, input: unknown, caller?: { kind: "plugin"; pluginId: string }) =>
    harness.behavior.callRpc(method, input, caller ? { experimental_caller: caller } : undefined) as Promise<T>;
  // Each task's sandbox answers the archive scripts (test/archive-sandbox.ts); `order` records archives, reads and closes.
  const sandbox = archiveSandbox(options.names);
  const order = sandbox.order;
  const previous = env.boat.execResult;
  env.boat.execResult = (script, sandboxId) => sandbox.exec(script, (sandboxId ?? "").replace(/^bx_/, "")) ?? previous(script, sandboxId);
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
  const items = (asks: readonly Pick<Ask, "id" | "revision">[]) => asks.map((a) => ({ askId: a.id, revision: a.revision }));
  /** The owner's Let all go, through the tray's handler (or another plugin's call, with `caller`). */
  const clearAll = (asks: readonly Pick<Ask, "id" | "revision">[], caller?: { kind: "plugin"; pluginId: string }) =>
    rpc<{ jobId: string; count: number; skipped: number; undoUntil: string }>("confirmClearAll", { items: items(asks) }, caller);
  const status = (id: string) => env.store.get(id)!.status;
  return { env, harness, team, engine, rpc, sandbox, archives, order, stale, state, askFor, cleanupGroup, clearAll, items, status };
}

test("the owner's tap clears every Cleanup card, each archived, checked and read again before it's let go", async (t) => {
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
  for (let i = 0; i < 400 && e.order.filter((o) => o.startsWith("archive:")).length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(Date.now() < Date.parse(started.undoUntil), "still inside the Undo window");
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["idle", "idle", "idle"]);
  await e.team.cleanup.settled();
  for (const id of ["t_0000000a", "t_0000000b", "t_0000000c"]) {
    assert.equal(e.status(id), "cancelled", id);
    const [archived, read, closed] = [`archive:${id}`, `read:${id}`, `close:${id}`].map((step) => e.order.indexOf(step));
    assert.ok(archived >= 0 && archived < read && read < closed, `${id}: archived, then read again, then let go (${e.order.join(", ")})`);
    // Answered with the owner's consent: their tap, for this card's Let it go. Not retired.
    const ask = e.askFor(id);
    assert.equal(ask.state, "answered");
    assert.equal(ask.options.find((o) => o.id === ask.answer!.option)?.label, "Let it go");
    assert.deepEqual([ask.answer!.provenance, ask.answer!.consent?.channel, ask.answer!.consent?.via], ["owner tap", "bb-ui", "confirmClearAll"]);
    assert.equal(answerSource(ask.answer), "Confirmed in bb");
    // It ran: Harbormaster closed the task, so the receipt says so.
    assert.ok(ask.after.ranAt && Number.isFinite(Date.parse(ask.after.ranAt)), "ranAt is set");
    assert.equal(ask.after.ranBy, "harbormaster");
    const decision = e.env.store.decision(ask.legacyDecisionId!)!;
    assert.deepEqual([decision.status, decision.answer], ["answered", "Let it go"]);
    // Its sandbox goes, as Close on the overview does it.
    assert.equal(e.env.boat.sandboxes.has(`bx_${id}`), false);
  }
  const after = await e.cleanupGroup();
  assert.deepEqual([after.cleanup.length, after.state.cleanup.busy.length, after.state.cleanup.kept.length], [0, 0, 0]);
});

test("an archive that fails keeps its card, says why in fixed words, and the others are let go", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  e.sandbox.answers.set("t_0000000b", "access");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["cancelled", "idle", "cancelled"]);
  const kept = e.askFor("t_0000000b");
  assert.equal(kept.state, "open", "never discarded unarchived");
  assert.equal(e.env.store.decision(kept.legacyDecisionId!)!.status, "open");
  assert.ok(!e.order.includes("close:t_0000000b"));
  // The card says why, and stays in Cleanup: fixed words, never git's (its URL, its token).
  const { state, cleanup } = await e.cleanupGroup();
  assert.deepEqual(cleanup.map((a) => a.id), [kept.id]);
  assert.equal(clearAllKept(kept, state), ARCHIVE_FAILURES["no-access-to-origin"]);
  // Its failed archive isn't in the manifest; nothing persisted or logged carries the URL or the token.
  assert.deepEqual(e.team.cleanup.manifest().map((m) => m.taskId).sort(), ["t_0000000a", "t_0000000c"]);
  const logs = e.harness.inspection.logEntries.map((l) => l.message).join("\n");
  assert.match(logs, /Clear all kept t_0000000b: no-access-to-origin/);
  const persisted = [logs, JSON.stringify(state), JSON.stringify(e.team.cleanup.manifest()), JSON.stringify(e.env.store.events("t_0000000b")), e.env.warnings.join("\n")].join("\n");
  assert.doesNotMatch(persisted, /FAKE-TOKEN-VALUE|x-access-token|https:\/\/|fatal:/);
});

test("a dirty tree is kept: nothing is archived and nothing is let go", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000d");
  e.sandbox.answers.set("t_0000000d", "dirty");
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
  e.sandbox.answers.set("t_0000000d", "ok");
  await e.clearAll([e.askFor("t_0000000d")]);
  await e.team.cleanup.settled();
  assert.equal(e.status("t_0000000d"), "cancelled");
});

test("a task with a submodule is skipped with its label, and so is one Harbormaster can't check; neither is archived or let go", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  // b's checkout has a submodule (a clean parent whose submodule commit isn't pushed); c's check fails.
  e.sandbox.answers.set("t_0000000b", "submodule");
  e.sandbox.answers.set("t_0000000c", "subcheck");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["cancelled", "idle", "idle"]);
  const state = await e.state();
  assert.equal(clearAllKept(e.askFor("t_0000000b"), state), "It has a submodule, so it was skipped. Let it go by hand.");
  assert.equal(clearAllKept(e.askFor("t_0000000c"), state), "Its repos couldn't be checked for submodules, so it was skipped. Let it go by hand.");
  for (const id of ["t_0000000b", "t_0000000c"]) {
    assert.deepEqual([e.askFor(id).state, e.askFor(id).answer], ["open", null], "still in Cleanup, unanswered");
    assert.equal(e.env.store.latestEvent(id, "archived"), null);
    assert.ok(e.env.boat.sandboxes.has(`bx_${id}`), "its sandbox stays, with the work");
    assert.ok(!e.order.includes(`close:${id}`));
  }
  assert.deepEqual(e.team.cleanup.manifest().map((m) => m.taskId), ["t_0000000a"]);
  // The log counts them as skipped, with the fixed code.
  const logs = e.harness.inspection.logEntries.map((l) => l.message);
  assert.ok(logs.includes("Clear all skipped t_0000000b: has-submodule"), logs.join("\n"));
  assert.ok(logs.includes("Clear all skipped t_0000000c: submodule-check-failed"), logs.join("\n"));
  assert.ok(logs.includes("Clear all finished for 3 cards: 1 let go, 0 kept, 2 skipped (has-submodule 1, submodule-check-failed 1)"), logs.join("\n"));
});

test("a submodule that turns up during the Undo window, or a check that fails then, keeps the card when it's read again", async (t) => {
  const e = await setup(t, { undoMs: 400 });
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  const { clearable } = await e.cleanupGroup();
  const started = await e.clearAll(clearable);
  for (let i = 0; i < 400 && e.order.filter((o) => o.startsWith("archive:")).length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(Date.now() < Date.parse(started.undoUntil), "archived, still inside the Undo window");
  e.sandbox.reads.set("t_0000000b", "submodule");
  e.sandbox.reads.set("t_0000000c", "subcheck");
  await e.team.cleanup.settled();
  assert.deepEqual(["t_0000000a", "t_0000000b", "t_0000000c"].map(e.status), ["cancelled", "idle", "idle"]);
  for (const id of ["t_0000000b", "t_0000000c"]) {
    assert.ok(e.order.includes(`read:${id}`) && !e.order.includes(`close:${id}`), e.order.join(", "));
    assert.equal(e.askFor(id).state, "open");
  }
  const state = await e.state();
  assert.equal(clearAllKept(e.askFor("t_0000000b"), state), ARCHIVE_FAILURES["has-submodule"]);
  assert.equal(clearAllKept(e.askFor("t_0000000c"), state), ARCHIVE_FAILURES["submodule-check-failed"]);
  const logs = e.harness.inspection.logEntries.map((l) => l.message);
  assert.ok(logs.includes("Clear all finished for 3 cards: 1 let go, 0 kept, 2 skipped (has-submodule 1, submodule-check-failed 1)"), logs.join("\n"));
});

test("right before the let-go the work is read again: anything new is archived again; a dirty tree or another sandbox keeps the card", async (t) => {
  const e = await setup(t, { undoMs: 400 });
  await e.stale("t_0000000a", "t_0000000b", "t_0000000c");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  for (let i = 0; i < 400 && e.order.filter((o) => o.startsWith("archive:")).length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  // Inside the Undo window: a stash in one, an edit in another, and the third's sandbox is a new one under the same id.
  e.sandbox.stash("t_0000000a");
  e.sandbox.dirty("t_0000000b");
  const box = e.env.boat.sandboxes.get("bx_t_0000000c")!;
  e.env.boat.sandboxes.set("bx_t_0000000c", { ...box, createdAt: new Date().toISOString() });
  await e.team.cleanup.settled();
  // The stash is archived too, before the task goes.
  assert.equal(e.status("t_0000000a"), "cancelled");
  const steps = e.order.filter((o) => o.endsWith(":t_0000000a"));
  assert.deepEqual(steps, ["archive:t_0000000a", "read:t_0000000a", "archive:t_0000000a", "read:t_0000000a", "close:t_0000000a"]);
  const entries = e.team.cleanup.manifest().filter((m) => m.taskId === "t_0000000a");
  assert.equal(entries.length, 2);
  assert.ok(entries[1]!.refs.some((ref) => ref.name === "refs/boat-archive/stash/0" && ref.where === "bundle"), "the second archive has the stash");
  assert.equal(entries[1]!.fingerprint, fingerprintOf(e.sandbox.refs("t_0000000a")));
  assert.match(e.env.store.latestEvent("t_0000000a", "archived")?.text ?? "", /^Archived again, as it changed, before Clear all: /);
  // The edit and the new sandbox keep theirs, in fixed words.
  const now = await e.state();
  assert.deepEqual([e.status("t_0000000b"), e.status("t_0000000c")], ["idle", "idle"]);
  assert.equal(clearAllKept(e.askFor("t_0000000b"), now), KEPT_DIRTY);
  assert.equal(clearAllKept(e.askFor("t_0000000c"), now), ARCHIVE_FAILURES["sandbox-changed"]);
  assert.ok(!e.order.includes("close:t_0000000b") && !e.order.includes("close:t_0000000c"));
  assert.deepEqual([e.askFor("t_0000000b").state, e.askFor("t_0000000c").state], ["open", "open"]);
});

test("with nowhere to keep archives, or a close that fails, every card is kept and says why", async (t) => {
  const none = await setup(t, { archiveDir: null });
  await none.stale("t_0000000a");
  await none.clearAll((await none.cleanupGroup()).clearable);
  await none.team.cleanup.settled();
  assert.equal(none.status("t_0000000a"), "idle");
  assert.equal(clearAllKept(none.askFor("t_0000000a"), await none.state()), ARCHIVE_FAILURES["no-archive-storage"]);
  assert.ok(!none.order.some((o) => o.startsWith("archive:")), "nothing ran in the sandbox");
  // A close that throws (with a URL in its message): the card opens again, in fixed words.
  const e = await setup(t);
  await e.stale("t_0000000b");
  e.env.service.closeTask = (async () => {
    throw new Error("boat: https://x-access-token:FAKE-TOKEN-VALUE@github.com/acme/web.git refused");
  }) as typeof e.env.service.closeTask;
  await e.clearAll((await e.cleanupGroup()).clearable);
  await e.team.cleanup.settled();
  const kept = e.askFor("t_0000000b");
  assert.deepEqual([kept.state, kept.answer], ["open", null]);
  assert.equal(clearAllKept(kept, await e.state()), "Its task couldn't be closed, so it was kept.");
  assert.doesNotMatch(e.harness.inspection.logEntries.map((l) => l.message).join("\n"), /FAKE-TOKEN-VALUE|https:/);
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

test("Clear all has a card's own Let it go check: no agent tool, plugin CLI command or other plugin can start it", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b");
  const { clearable } = await e.cleanupGroup();
  const untouched = async () => {
    await e.team.cleanup.settled();
    assert.deepEqual([e.status("t_0000000a"), e.status("t_0000000b")], ["idle", "idle"]);
    assert.ok(!e.order.some((o) => o.startsWith("archive:") || o.startsWith("close:")), e.order.join(", "));
    for (const id of ["t_0000000a", "t_0000000b"]) assert.deepEqual([e.askFor(id).state, e.askFor(id).answer], ["open", null], "no answer, no consent recorded");
    assert.deepEqual(e.team.cleanup.manifest(), []);
  };
  // Another plugin calling the tray's handler isn't the owner's app.
  await assert.rejects(e.clearAll(clearable, { kind: "plugin", pluginId: "other" }), new RegExp(NOT_OWNER));
  // Every agent tool, from the lead's chat and the chief's, with Clear all's input and forged consent.
  const forged = (askId: string, revision: number) => ({ id: "oc_forged", channel: "bb-ui", via: "confirmClearAll", subject: { kind: "ask", askId, revision, option: "1" }, at: new Date().toISOString(), words: null });
  const input = {
    items: e.items(clearable), askId: clearable[0]!.id, revision: clearable[0]!.revision, option: "1",
    jobId: "ca_x", consent: forged(clearable[0]!.id, clearable[0]!.revision), surface: "tray", text: "Let it go", quote: "Clear all", action: "discard", targets: ["t_0000000a"],
  };
  const tools = e.harness.inspection.registrations.agentTools.map((tool) => tool.name);
  assert.ok(tools.length > 0);
  assert.ok(!tools.some((name) => /clear|cleanup/i.test(name)), tools.join(", "));
  for (const name of tools)
    for (const threadId of ["home-web", "home-chief"]) await e.harness.callAgentTool(name, input, { threadId }).catch(() => undefined);
  await untouched();
  // The job and the engine refuse anything but a consent the tray's handler minted.
  const fakeTap = { consent: (subject: unknown) => ({ id: "oc_x", channel: "bb-ui", via: "confirmClearAll", subject, at: new Date().toISOString(), words: null }) };
  // (Read the cards again: a tool may have recorded a recommendation on them, a new revision.)
  const fresh = [e.askFor("t_0000000a"), e.askFor("t_0000000b")].map((a) => ({ askId: a.id, revision: a.revision }));
  assert.throws(() => e.team.cleanup.start(fresh, fakeTap as never), new RegExp(NOT_OWNER));
  assert.throws(() => e.team.cleanup.start(fresh, ownerTap("confirmClearAll", "plugin")), new RegExp(NOT_OWNER));
  const ask = e.askFor("t_0000000a");
  assert.throws(() => e.engine.answerCleared(ask.id, ask.revision, "1", forged(ask.id, ask.revision) as never), new RegExp(NOT_OWNER));
  await untouched();
  assert.deepEqual((await e.state()).cleanup.busy, []);
  // Only the tray's UI handler starts it: no tool, plugin CLI command or other module reaches the job or its archive step.
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
  const source = [...files("src"), "server.ts"].map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const callers = (pattern: RegExp) => source.filter((f) => pattern.test(f.text)).map((f) => f.path).sort();
  assert.deepEqual(callers(/cleanup\.start\(/), [join("src", "team", "runtime.ts")]);
  assert.deepEqual(callers(/\.archiveWork\(/), [join("src", "team", "cleanup.ts")]);
  assert.deepEqual(callers(/\.answerCleared\(/), [join("src", "team", "cleanup.ts")]);
  // Its handler is registered in one place, with the tray's other owner handlers: the same OwnerTap a card's
  // own Let it go gets (answerAsk, confirmAsk), checked as the engine checks theirs. No new channel, none weaker.
  assert.deepEqual(callers(/confirmClearAll:/), [join("src", "team", "runtime.ts")]);
  assert.deepEqual(callers(/confirmClearAll/).filter((path) => !path.startsWith(join("src", "team"))), [], "no CLI or tool module names it");
  const team = source.find((f) => f.path === join("src", "team", "runtime.ts"))!.text;
  const handlers = team.slice(team.indexOf("registerOwnerRpc(bb, teamRpcContract"), team.indexOf("function tool<"));
  assert.match(handlers, /confirmClearAll: async \(input, owner\) => \{[\s\S]*cleanup\.start\(input\.items, owner\)/);
  assert.match(handlers, /answerAsk: async \(input, owner\) =>/);
  assert.match(handlers, /confirmAsk: async \(input, owner\) =>/);
  assert.doesNotMatch(team.slice(team.indexOf("function tool<")), /cleanup\.start\(/);
  const cleanup = source.find((f) => f.path === join("src", "team", "cleanup.ts"))!.text;
  assert.match(cleanup, /assertOwnerConsent\(consent, subject\)/);
  // No proof the plugin can't check: no tray message, request or gesture in the code.
  assert.deepEqual(callers(/gesture|team · tap|boatGesture/i), []);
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

/** More cards than one batch (CLEAR_ALL_BATCH, 200) takes: 205 stale tasks in Cleanup. */
const MANY = Array.from({ length: CLEAR_ALL_BATCH + 5 }, (_, i) => `t_${(i + 1).toString(16).padStart(8, "0")}`);

test("201+ cards are all handled under one confirm, one job and one Undo window; a failure in one batch keeps only its own card", async (t) => {
  const e = await setup(t, { undoMs: 300 });
  e.env.boat.limitsValue.maxActiveSandboxes = MANY.length * 2;
  await e.stale(...MANY);
  const { cleanup, clearable } = await e.cleanupGroup();
  assert.equal(cleanup.length, MANY.length, "all of them are in Cleanup");
  assert.equal(clearable.length, MANY.length, "the tray sends the whole group");
  const taskOf = new Map(MANY.map((id) => [e.askFor(id).id, id]));
  const ids = clearable.map((a) => taskOf.get(a.id)!);
  // One card in the first batch can't be verified; two in the second are dirty or have a submodule.
  const [first, second, third] = [ids[3]!, ids[CLEAR_ALL_BATCH + 1]!, ids[CLEAR_ALL_BATCH + 3]!];
  e.sandbox.answers.set(first, "verify");
  e.sandbox.answers.set(second, "dirty");
  e.sandbox.answers.set(third, "submodule");
  const closedAt = new Map<string, number>();
  const close = e.env.service.closeTask.bind(e.env.service);
  e.env.service.closeTask = (async (id: string, opts: Parameters<typeof close>[1]) => {
    closedAt.set(id, Date.now());
    return close(id, opts);
  }) as typeof e.env.service.closeTask;
  // One call, one job, one Undo window for all of them.
  const started = await e.clearAll(clearable);
  assert.deepEqual([started.count, started.skipped], [MANY.length, 0]);
  assert.equal((await e.state()).cleanup.busy.length, MANY.length, "every card is being worked on, in every batch");
  await e.team.cleanup.settled();
  const failed = new Set([first, second, third]);
  for (const id of ids) {
    if (failed.has(id)) continue;
    assert.equal(e.status(id), "cancelled", id);
    const archived = e.order.indexOf(`archive:${id}`);
    assert.ok(archived >= 0 && archived < e.order.indexOf(`close:${id}`), `${id}: let go only after its own archive`);
    assert.ok(closedAt.get(id)! >= Date.parse(started.undoUntil), `${id}: not let go inside the Undo window`);
  }
  // The second batch starts after the first: its first archive comes after the first batch's last.
  const firstBatchArchives = ids.slice(0, CLEAR_ALL_BATCH).map((id) => e.order.indexOf(`archive:${id}`));
  assert.ok(Math.max(...firstBatchArchives) < e.order.indexOf(`archive:${ids[CLEAR_ALL_BATCH]!}`));
  // The failed ones stay, each with its own reason, in its own batch.
  const state = await e.state();
  for (const [id, reason] of [[first, ARCHIVE_FAILURES["archive-verification-failed"]], [second, KEPT_DIRTY], [third, ARCHIVE_FAILURES["has-submodule"]]] as const) {
    assert.equal(e.status(id), "idle", id);
    assert.equal(clearAllKept(e.askFor(id), state), reason, id);
    assert.ok(!closedAt.has(id), `${id} isn't let go`);
    assert.ok(e.env.boat.sandboxes.has(`bx_${id}`), `${id}: its sandbox stays, with the work`);
  }
  assert.equal(e.team.cleanup.manifest().length, MANY.length - 3, "one manifest entry per archived card, across both batches");
  assert.deepEqual(state.cleanup.busy, []);
  assert.deepEqual(state.cleanup.kept.map((k) => k.askId).sort(), [first, second, third].map((id) => e.askFor(id).id).sort());
  // One start line and one summary for the whole job.
  const logs = e.harness.inspection.logEntries.map((l) => l.message);
  const starts = logs.filter((l) => l.startsWith("Clear all started"));
  assert.equal(starts.length, 1, logs.join("\n"));
  assert.match(starts[0]!, new RegExp(`^Clear all started for ${MANY.length} cards in 2 batches: ${ids[0]}, .* and 5 more$`));
  assert.deepEqual(
    logs.filter((l) => l.startsWith("Clear all finished")),
    [`Clear all finished for ${MANY.length} cards: ${MANY.length - 3} let go, 2 kept (archive-verification-failed 1, uncommitted-changes 1), 1 skipped (has-submodule 1)`],
  );
});

test("201+ cards: one Undo inside the window keeps every card in every batch; the later batch isn't even archived", async (t) => {
  const e = await setup(t, { undoMs: 5_000 });
  e.env.boat.limitsValue.maxActiveSandboxes = MANY.length * 2;
  await e.stale(...MANY);
  const { clearable } = await e.cleanupGroup();
  assert.equal(clearable.length, MANY.length);
  const taskOf = new Map(MANY.map((id) => [e.askFor(id).id, id]));
  const ids = clearable.map((a) => taskOf.get(a.id)!);
  const started = await e.clearAll(clearable);
  assert.equal(started.count, MANY.length);
  const undone = await e.rpc<{ stopped: number }>("undoClearAll", { jobId: started.jobId });
  assert.equal(undone.stopped, MANY.length, "Undo stops all of them, in every batch");
  await e.team.cleanup.settled();
  assert.ok(Date.now() < Date.parse(started.undoUntil), "settled inside the Undo window: Undo doesn't wait for it");
  assert.ok(MANY.every((id) => e.status(id) === "idle"));
  assert.ok(!e.order.some((o) => o.startsWith("close:")));
  assert.ok(ids.slice(CLEAR_ALL_BATCH).every((id) => !e.order.includes(`archive:${id}`)), "the second batch never started");
  const { state, cleanup } = await e.cleanupGroup();
  assert.equal(cleanup.length, MANY.length);
  assert.deepEqual([state.cleanup.kept, state.cleanup.busy], [[], []]);
  const logs = e.harness.inspection.logEntries.map((l) => l.message);
  assert.deepEqual(logs.filter((l) => l.startsWith("Clear all undone")), [`Clear all undone: ${MANY.length} cards kept`]);
  assert.deepEqual(logs.filter((l) => l.startsWith("Clear all finished")), [`Clear all finished for ${MANY.length} cards: 0 let go, 0 kept, 0 skipped, ${MANY.length} stopped by Undo`]);
});

test("one Clear all takes up to CLEAR_ALL_MAX cards; the tray sends no more than that", () => {
  const item = (i: number) => ({ askId: `ask_${i}`, revision: 1 });
  const schema = teamRpcContract.confirmClearAll.input;
  assert.ok(schema.safeParse({ items: Array.from({ length: CLEAR_ALL_BATCH + 1 }, (_, i) => item(i)) }).success, "more than one batch");
  assert.ok(schema.safeParse({ items: Array.from({ length: CLEAR_ALL_MAX }, (_, i) => item(i)) }).success);
  assert.ok(!schema.safeParse({ items: Array.from({ length: CLEAR_ALL_MAX + 1 }, (_, i) => item(i)) }).success);
  const asks = Array.from({ length: CLEAR_ALL_MAX + 3 }, (_, i) => ({ id: `ask_${i}`, state: "open", due: null, legacyDecisionId: `d_${i}` }) as unknown as Ask);
  const sent = clearAllAsks(asks, { cleanup: { kept: [], busy: [] } });
  assert.equal(sent.length, CLEAR_ALL_MAX, "the rest stay for the next Clear all");
  assert.equal(sent[0]!.id, "ask_0");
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

test("the manifest, the task's history and the plugin log say what was cleared and where each bundle lives", async (t) => {
  const e = await setup(t);
  await e.stale("t_0000000a", "t_0000000b");
  const { clearable } = await e.cleanupGroup();
  const started = await e.clearAll(clearable);
  await e.team.cleanup.settled();
  const manifest = e.team.cleanup.manifest();
  assert.equal(manifest.length, 2);
  for (const id of ["t_0000000a", "t_0000000b"]) {
    const entry = manifest.find((m) => m.taskId === id)!;
    const refs = e.sandbox.refs(id);
    const { verifiedAt, bundle, restore, ...rest } = entry;
    const expected: Omit<ArchiveManifestEntry, "verifiedAt" | "bundle" | "restore"> = {
      jobId: started.jobId, taskId: id, title: `Work ${id}`, repo: "acme/web", path: "/home/user/work/web",
      branch: "boat/sticky-header", head: e.sandbox.head, sandboxId: `bx_${id}`, fingerprint: fingerprintOf(refs), refs,
    };
    assert.deepEqual(rest, expected);
    assert.ok(Number.isFinite(Date.parse(verifiedAt)));
    // The bundle: in the plugin's data folder (its archives), only the owner's to read, with the SHA-256 the manifest records.
    assert.ok(bundle && bundle.file.startsWith(join(e.archives!, id)) && existsSync(bundle.file), JSON.stringify(bundle));
    assert.equal(createHash("sha256").update(readFileSync(bundle.file)).digest("hex"), bundle.sha256);
    assert.equal(statSync(bundle.file).size, bundle.bytes);
    assert.equal(statSync(bundle.file).mode & 0o777, 0o600);
    // Beside it, the restore file: the exact refs, only the owner's to read.
    assert.ok(restore.startsWith(join(e.archives!, id)) && restore.endsWith(".restore.json"), restore);
    assert.equal(statSync(restore).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(restore, "utf8")).repos[0].refs, refs);
    // The task's history: the archive, then what Clear all did, with the consent and where it lives.
    assert.equal(
      e.env.store.latestEvent(id, "archived")?.text,
      `Archived before Clear all: acme/web: boat/sticky-header at ${e.sandbox.head.slice(0, 7)}, 2 refs in a git bundle on this machine (sha256 ${bundle.sha256.slice(0, 12)}…). Each bundle checked on this machine (its SHA-256 and its refs).`,
    );
    assert.match(e.env.store.latestEvent(id, "cleared")?.text ?? "", /^Let go with Clear all, the owner's tap in bb \(confirmClearAll oc_\w+\)\. Its work is archived: acme\/web: .* in a git bundle on this machine .*\.$/);
    const logs = e.harness.inspection.logEntries.map((l) => l.message);
    assert.ok(logs.some((m) => m.startsWith(`Clear all archived ${id}: acme/web`) && m.includes("git bundle")), logs.join("\n"));
    assert.ok(logs.some((m) => m.startsWith(`Clear all let go of ${id}.`)));
  }
  // Nothing was pushed anywhere, and no remote URL, token or email is in it.
  assert.ok(!e.env.boat.execs.some((x) => /git push|ls-remote/.test(x.script)));
  assert.doesNotMatch(JSON.stringify(manifest), /:\/\/|token|@/i);
});

test("names git gave (a branch with an email, a tag with a link) are hidden in the manifest, history and log; the restore file keeps them exactly", async (t) => {
  // A GitHub noreply address and a host with a path: git allows both in ref names (a `scheme://` it refuses).
  const branch = "fix/1234+octo@users.noreply.github.com-typo";
  const tag = "release-github.com/acme/web";
  const e = await setup(t, { names: { branch, tag } });
  await e.stale("t_0000000a");
  const { clearable } = await e.cleanupGroup();
  await e.clearAll(clearable);
  await e.team.cleanup.settled();
  assert.equal(e.status("t_0000000a"), "cancelled", "archived and let go");
  const [entry] = e.team.cleanup.manifest();
  assert.equal(entry!.branch, "fix/[email]");
  assert.deepEqual(entry!.refs.map((ref) => ref.name), ["refs/heads/fix/[email]", "refs/tags/[link]", "refs/boat-archive/head"]);
  assert.equal(entry!.head, e.sandbox.head, "commits stay exact");
  // Nowhere shown or logged: the manifest, the task's history, the ask's events, the plugin log.
  const shown = [
    JSON.stringify(e.team.cleanup.manifest()),
    JSON.stringify(e.env.store.events("t_0000000a", 500)),
    JSON.stringify((e.engine.store as unknown as { db(): { prepare(sql: string): { all(...args: unknown[]): unknown[] } } }).db().prepare("SELECT kind, body FROM team_events").all()),
    e.harness.inspection.logEntries.map((l) => l.message).join("\n"),
  ];
  for (const text of shown) {
    assert.doesNotMatch(text, /@|noreply|github\.com|octo/i, text.slice(0, 400));
    assert.ok(text.length > 0);
  }
  assert.match(e.env.store.latestEvent("t_0000000a", "archived")?.text ?? "", /^Archived before Clear all: acme\/web: fix\/\[email\] at [0-9a-f]{7}, 3 refs in a git bundle on this machine/);
  // The exact names: only in the restore file (mode 0600) and the bundle, both in the plugin's data folder.
  assert.equal(statSync(entry!.restore).mode & 0o777, 0o600);
  const restored = JSON.parse(readFileSync(entry!.restore, "utf8")) as { repos: { branch: string; refs: { name: string }[] }[] };
  assert.equal(restored.repos[0]!.branch, branch);
  assert.deepEqual(restored.repos[0]!.refs.map((ref) => ref.name), [`refs/heads/${branch}`, `refs/tags/${tag}`, "refs/boat-archive/head"]);
});
