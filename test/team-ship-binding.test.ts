// A Team ship grant's use ships exactly the head that was approved: the head
// the plugin read when the owner confirmed (one task, one use), or the head
// the task's latest approving independent review recorded (a standing grant).
// A mismatch refuses before anything is spent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { answerHeads, HEAD_A, HEAD_B, headsOutput, insertShipTask } from "./ship-heads.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { shipConsent, SHIP_ACTION } from "../src/team/consent.ts";
import type { OrchestratorProject } from "../src/projects.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Grant, Member } from "../contract-team.ts";
import { setEffectHoldForTests } from "../src/team/engine.ts";
import { trayRpc } from "./owner-tap.ts";
// The 30-second hold before a guarded ship or merge, shortened for tests.
setEffectHoldForTests(25);

const PATH = "/home/user/work/web";

async function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  // No typed OK in the chat: only a grant can approve these ships.
  const notices: { title: string; body: string; threadId: string }[] = [];
  const runtime = {
    bb, service: env.service, changed() {},
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here" }),
    notify: async (notice: { title: string; body: string; threadId: string }) => { notices.push(notice); },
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
  const create = async (targets: string[], uses: number) => {
    const result = (await harness.behavior.callAgentTool("team_create_ask", {
      memberId: lead.id, verb: "Approve", title: "Ship the web fixes", unblocks: "Shipping the web fixes", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
      scope: { actionClass: SHIP_ACTION, targets, members: [lead.id], uses, expiresAt: new Date(Date.now() + 86400000).toISOString() },
      confirmLabel: "Ship to main",
    }, { threadId: "home-web" })) as { content: { text: string }[] };
    const text = result.content[0].text;
    if (!text.startsWith("{")) throw new Error(text);
    return (JSON.parse(text) as { ask: Ask }).ask;
  };
  /** The owner's tap and confirm through the tray's handlers; returns the shown facts. */
  async function tray(askId: string) {
    let ask = engine.store.get("ask", askId);
    ask = (await rpc<{ ask: Ask }>("answerAsk", { askId, revision: ask.revision, option: "approve", surface: "tray" })).ask;
    const opened = await rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId, revision: ask.revision });
    await rpc<Ask>("confirmAsk", { askId, revision: opened.ask.revision, confirmToken: opened.confirmToken });
    return opened.ask;
  }
  const grantOf = (askId: string) => engine.store.list("grant").find((g: Grant) => g.askId === askId)!;
  /** The ship guard as boat_ship runs it: check, then beforeShip, then its last word right before the push (where the use is spent). */
  async function ship(taskId: string) {
    const task = env.store.get(taskId)!;
    const consent = await shipConsent(runtime, "home-web", task);
    if (!consent.ok) throw new Error(consent.reason);
    const checked = await consent.beforeShip!(env.store.get(taskId)!);
    checked?.live?.();
    return checked ? { pin: checked.pin } : checked;
  }
  return { env, engine, lead, rpc, create, tray, grantOf, ship, notices, runtime, setHead: (next: string | null) => { head = next; } };
}

test("one task, one use: the confirm shows plugin-read facts, and the use must ship that head", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  const ask = await e.create(["t_sticky"], 1);
  const shown = await e.tray(ask.id);
  // The confirm's facts come from Harbormaster and the sandbox, not the agent's text.
  assert.deepEqual(shown.work?.map((w) => ({ ...w, readAt: "" })), [{
    taskId: "t_sticky", title: "Sticky header", baseBranch: "main", source: "sandbox", readAt: "",
    repos: [{ path: PATH, head: HEAD_A, base: "c".repeat(40), branch: "boat/sticky-header", commits: 2 }],
  }]);
  const grant = e.grantOf(ask.id);
  assert.equal(grant.work?.[0]?.repos[0]?.head, HEAD_A, "the grant keeps the head the owner confirmed");
  // A new commit (any change, even made outside a turn): refused, nothing spent.
  e.setHead(HEAD_B);
  await assert.rejects(e.ship("t_sticky"), /commits aren't the ones the owner confirmed \(approved aaaaaaa, now bbbbbbb\)\. The grant's use wasn't spent/);
  assert.equal(e.grantOf(ask.id).usesLeft, 1);
  // The sandbox can't be read: refused, nothing spent.
  e.setHead(null);
  await assert.rejects(e.ship("t_sticky"), /couldn't read the task's commits.*wasn't spent/);
  assert.equal(e.grantOf(ask.id).usesLeft, 1);
  // The approved head: the use is spent right before the push, pinned to that head.
  e.setHead(HEAD_A);
  assert.deepEqual(await e.ship("t_sticky"), { pin: [{ path: PATH, head: HEAD_A, base: null }] });
  assert.equal(e.grantOf(ask.id).usesLeft, 0);
});

test("a grant's use pushes exactly the approved commit: one made after the last check never ships under it", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  // A sandbox the fake knows, so the ship reaches the push.
  e.env.store.update("t_sticky", { sandboxId: [...e.env.boat.sandboxes.keys()][0]! });
  const ask = await e.create(["t_sticky"], 1);
  await e.tray(ask.id);
  const consent = await shipConsent(e.runtime, "home-web", e.env.store.get("t_sticky")!);
  assert.ok(consent.ok);
  // Commit B lands right after the guard's last read of A: the push is still pinned to A.
  const guard = consent.beforeShip!;
  const result = await e.env.service.shipTask("t_sticky", {
    keepOpen: true, approval: consent.approval,
    beforeShip: async (task) => {
      const checked = await guard(task);
      e.setHead(HEAD_B);
      return checked;
    },
  });
  assert.equal(result.shipped.length, 1);
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: null } }]);
  assert.equal(e.grantOf(ask.id).usesLeft, 0);
  // (The ship script then refuses B and pushes nothing: test/auto-ship-pin.test.ts.)
});

test("a confirm whose head changes while it's open is refused and shows the new head", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web");
  const ask = await e.create(["t_sticky"], 1);
  let current = (await e.rpc<{ ask: Ask }>("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" })).ask;
  assert.equal(current.work?.[0]?.repos[0]?.head, HEAD_A);
  const opened = await e.rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId: ask.id, revision: current.revision });
  e.setHead(HEAD_B);
  await assert.rejects(e.rpc("confirmAsk", { askId: ask.id, revision: opened.ask.revision, confirmToken: opened.confirmToken }), /commits changed while this confirm was open/);
  assert.equal(e.engine.store.list("grant").length, 0, "no grant from the stale confirm");
  current = e.engine.store.get("ask", ask.id);
  assert.equal(current.work?.[0]?.repos[0]?.head, HEAD_B, "the confirm now shows the new head");
  const again = await e.rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId: ask.id, revision: current.revision });
  await e.rpc("confirmAsk", { askId: ask.id, revision: again.ask.revision, confirmToken: again.confirmToken });
  assert.equal(e.grantOf(ask.id).work?.[0]?.repos[0]?.head, HEAD_B);
});

test("a standing grant binds each use to the head the task's latest approving review recorded", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_one", "home-web", "Sticky header");
  await insertShipTask(e.env, "t_two", "home-web", "Footer links");
  const reviewed = (taskId: string, reviewId: string, head: string) => {
    e.env.store.addEvent(taskId, "review-head", JSON.stringify({ reviewId, heads: [{ path: PATH, head, base: "c".repeat(40), branch: "boat/sticky-header", commits: 2 }], reason: null }));
    e.env.store.addEvent(taskId, "review", `Review ${reviewId}: approve`);
  };
  reviewed("t_one", "t_rev1", HEAD_A);
  const ask = await e.create(["t_one", "t_two"], 2);
  const shown = await e.tray(ask.id);
  // The confirm shows each task's title, base and reviewed head, or that it has none yet.
  assert.deepEqual(shown.work?.map((w) => [w.title, w.baseBranch, w.source, w.repos.map((r) => r.head)]), [
    ["Sticky header", "main", "review", [HEAD_A]],
    ["Footer links", "main", "review", []],
  ]);
  // No approving review yet: refused, nothing spent.
  await assert.rejects(e.ship("t_two"), /latest independent review hasn't approved it/);
  assert.equal(e.grantOf(ask.id).usesLeft, 2);
  // The reviewed head ships, pinned to it.
  assert.deepEqual(await e.ship("t_one"), { pin: [{ path: PATH, head: HEAD_A, base: null }] });
  assert.equal(e.grantOf(ask.id).usesLeft, 1);
  // A review approved head A, but the sandbox has moved on: refused, nothing spent.
  reviewed("t_two", "t_rev2", HEAD_A);
  e.setHead(HEAD_B);
  await assert.rejects(e.ship("t_two"), /aren't the ones its approving review t_rev2 recorded \(approved aaaaaaa, now bbbbbbb\)/);
  assert.equal(e.grantOf(ask.id).usesLeft, 1);
  // Changed since the review: the latest review isn't an approval any more.
  e.env.store.addEvent("t_two", "review", "Changed since the last review");
  await assert.rejects(e.ship("t_two"), /hasn't approved it/);
  // A new review approves the new head: the same grant covers it.
  reviewed("t_two", "t_rev3", HEAD_B);
  await e.ship("t_two");
  assert.equal(e.grantOf(ask.id).usesLeft, 0);
});

test("a ship ask names only tasks its member runs from its home chat", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_mine", "home-web");
  await insertShipTask(e.env, "t_other", "home-api");
  await assert.rejects(e.create(["t_other"], 1), /names tasks you run from your home chat, and t_other isn't one/);
  await assert.rejects(e.create(["t_missing"], 1), /t_missing isn't one/);
  assert.ok(await e.create(["t_mine"], 1));
});

const STOREFRONT: OrchestratorProject = {
  id: "storefront", name: "Storefront", repos: [{ repo: "acme/storefront", baseBranch: "master" }], environment: "storefront", snapshot: null,
  protocolPath: null, workerMode: "boat", delivery: "push", source: "boat", protectedBranches: [], instructions: "", bbProjectId: null,
};
const REPORT = "Done.\n=== REPORT ===\nSTATUS: done\nPR: none\nBRANCH: boat/x\nSUMMARY: Sticky header.\nTESTS: ok\nOPEN QUESTIONS: none\n=== END REPORT ===";

test("an approving review records the head it saw, only when it didn't move while it ran", async () => {
  for (const [moved, expected] of [[false, HEAD_A], [true, null]] as const) {
    const env = makeService();
    env.boat.limitsValue.maxActiveSandboxes = 10;
    let head = HEAD_A;
    const previous = env.boat.execResult;
    env.boat.execResult = (script) => (script.includes("BOAT_HEAD") ? { exitCode: 0, stdout: headsOutput(head), stderr: "" } : previous(script));
    const { task } = await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it.", repo: "acme/storefront", orchestratorThreadId: "thr_orch", project: STOREFRONT }, 5_000);
    env.boat.finish(task.conversationId!, REPORT);
    await env.service.sweep();
    const { task: review } = await env.service.launchTask(await env.service.reviewInput(task.id), 5_000);
    assert.equal(review.sandboxId, task.sandboxId, "push work is reviewed in its own sandbox");
    assert.ok(env.store.latestEvent(review.id, "review-head-start"), "read before the reviewer started");
    if (moved) head = HEAD_B;
    env.boat.finish(review.conversationId!, "Looks good.\n=== REPORT ===\nVERDICT: approve\n=== END REPORT ===");
    await env.service.sweep();
    const recorded = JSON.parse(env.store.latestEvent(task.id, "review-head")!.text) as { reviewId: string; heads: { head: string }[] | null; reason: string | null };
    assert.equal(recorded.reviewId, review.id);
    assert.equal(recorded.heads?.[0]?.head ?? null, expected);
    if (moved) assert.match(recorded.reason!, /changed while the review ran/);
  }
});

/** Wait until `check` holds (the ship runs in the background meanwhile). */
async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "timed out");
}

test("a ship under a grant waits 30 s with Cancel in the tray and a push notice; Cancel spends nothing", async (t) => {
  const e = await setup(t);
  setEffectHoldForTests(2_000);
  t.after(() => setEffectHoldForTests(25));
  await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  const ask = await e.create(["t_sticky"], 1);
  await e.tray(ask.id);
  const shipping = e.ship("t_sticky");
  shipping.catch(() => undefined);
  await until(() => !!e.engine.store.get("ask", ask.id).after.heldUntil);
  assert.deepEqual(e.notices, [{ title: "Shipping in 2 s: Sticky header", body: "2 commits to main under your Team approval. Cancel it in the tray.", threadId: "home-web" }]);
  // The owner's Cancel, through the tray's handler, before the use is claimed.
  const held = e.engine.store.get("ask", ask.id);
  const reopened = await e.rpc<Ask>("cancelHeldSend", { askId: ask.id, revision: held.revision });
  assert.equal(reopened.state, "open");
  await assert.rejects(shipping, /the owner cancelled it in the tray\. The grant's use wasn't spent/);
  const grant = e.grantOf(ask.id);
  assert.equal(grant.usesLeft, 1, "nothing spent");
  assert.equal(grant.status, "revoked");
});

test("a ship's hold ends: the head is read again, then the use is spent", async (t) => {
  const e = await setup(t);
  setEffectHoldForTests(300);
  t.after(() => setEffectHoldForTests(25));
  await insertShipTask(e.env, "t_sticky", "home-web");
  const ask = await e.create(["t_sticky"], 1);
  await e.tray(ask.id);
  // A commit made during the hold is refused, and the hold ends.
  const moved = e.ship("t_sticky");
  moved.catch(() => undefined);
  await until(() => !!e.engine.store.get("ask", ask.id).after.heldUntil);
  e.setHead(HEAD_B);
  await assert.rejects(moved, /changed during the hold \(approved aaaaaaa, now bbbbbbb\)\. The grant's use wasn't spent/);
  assert.equal(e.engine.store.get("ask", ask.id).after.heldUntil, null);
  assert.equal(e.grantOf(ask.id).usesLeft, 1);
  e.setHead(HEAD_A);
  await e.ship("t_sticky");
  assert.equal(e.grantOf(ask.id).usesLeft, 0);
  assert.equal(e.engine.store.get("ask", ask.id).after.heldUntil, null, "the claim clears the hold");
  // Too late to cancel once the use is claimed.
  await assert.rejects(e.rpc("cancelHeldSend", { askId: ask.id, revision: e.engine.store.get("ask", ask.id).revision }), /already started or changed/);
});

test("a standing grant's last word reads the review approval again: one a newer review replaced during the hold spends nothing", async (t) => {
  const e = await setup(t);
  setEffectHoldForTests(300);
  t.after(() => setEffectHoldForTests(25));
  await insertShipTask(e.env, "t_one", "home-web", "Sticky header");
  await insertShipTask(e.env, "t_two", "home-web", "Footer links");
  e.env.store.addEvent("t_one", "review-head", JSON.stringify({ reviewId: "t_rev1", heads: [{ path: PATH, head: HEAD_A, base: "c".repeat(40), branch: "boat/sticky-header", commits: 2 }], reason: null }));
  e.env.store.addEvent("t_one", "review", "Review t_rev1: approve");
  const ask = await e.create(["t_one", "t_two"], 2);
  await e.tray(ask.id);
  const shipping = e.ship("t_one");
  shipping.catch(() => undefined);
  await until(() => !!e.engine.store.get("ask", ask.id).after.heldUntil);
  // During the hold, with the same head: a newer review asks for changes.
  e.env.store.addEvent("t_one", "review", "Review t_rev2: request-changes");
  await assert.rejects(shipping, /the task's latest independent review hasn't approved it\. The grant's use wasn't spent/);
  assert.equal(e.grantOf(ask.id).usesLeft, 2);
});

test("a ship or merge hold left from before a reload ends; a held send's stays", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_sticky", "home-web");
  const ask = await e.create(["t_sticky"], 1);
  await e.tray(ask.id);
  e.engine.holdEffect(ask.id);
  const send = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Send the launch note", unblocks: "Sending it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Send it", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
    scope: { actionClass: "external-send", targets: ["launch-note"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  e.engine.store.put("ask", { ...send, state: "answered", after: { ...send.after, heldUntil: new Date(Date.now() + 30_000).toISOString() } }, send.revision);
  e.engine.endOrphanedHolds();
  assert.equal(e.engine.store.get("ask", ask.id).after.heldUntil, null);
  assert.ok(e.engine.store.get("ask", send.id).after.heldUntil, "a held send's hold outlives a reload by design");
});

test("a grant's ship across two repos: an untouched second repo pushes nothing, whether its base moved (noted) or it was behind it already; one the task touched that's behind its base refuses, naming the repo", async (t) => {
  const e = await setup(t);
  e.env.boat.limitsValue.maxActiveSandboxes = 10;
  const DOCS = "/home/user/work/docs";
  const BASE = "c".repeat(40);
  const MOVED = "d".repeat(40);
  const DOCS_HEAD = "e".repeat(40);
  // acme/docs as the sandbox shows it now: its head, fetched base, commits on top, base commits it lacks, and tree
  // (null: git status couldn't be read). acme/web stays at its approved head on its base.
  const docs = { head: DOCS_HEAD, base: MOVED, commits: 0, behind: 1, tree: "clean" as "clean" | "dirty" | null };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_HEAD")) return previous(script);
    // The ship's reads fetch and ask for each tree; the confirm's don't.
    const tree = script.includes("BOAT_TREE");
    const lines = [
      `BOAT_HEAD 0 ${HEAD_A} ${BASE} boat/sticky-header 2`,
      `BOAT_HEAD 1 ${docs.head} ${docs.base} boat/sticky-header ${docs.commits}`,
      ...(tree ? ["BOAT_BEHIND 0 0", "BOAT_TREE 0 clean", `BOAT_BEHIND 1 ${docs.behind}`, ...(docs.tree ? [`BOAT_TREE 1 ${docs.tree}`] : [])] : []),
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  };
  /** A task across acme/web and acme/docs whose approving review recorded acme/docs at `reviewed`. */
  const task = async (id: string, reviewed: { head: string; base: string; commits: number }) => {
    await insertShipTask(e.env, id, "home-web", `Work ${id}`);
    e.env.store.update(id, { extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: DOCS }] });
    const heads = [{ path: PATH, head: HEAD_A, base: BASE, branch: "boat/sticky-header", commits: 2 }, { path: DOCS, ...reviewed, branch: "boat/sticky-header" }];
    e.env.store.addEvent(id, "review-head", JSON.stringify({ reviewId: `${id}_rev`, heads, reason: null }));
    e.env.store.addEvent(id, "review", `Review ${id}_rev: approve`);
  };
  await task("t_untouched", { head: DOCS_HEAD, base: BASE, commits: 0 });
  await task("t_touched", { head: HEAD_B, base: BASE, commits: 1 });
  await task("t_behind", { head: DOCS_HEAD, base: MOVED, commits: 0 });
  const ask = await e.create(["t_untouched", "t_touched", "t_behind"], 2);
  await e.tray(ask.id);
  /** boat_ship's guard, then the ship's record of it (as src/ship-jobs.ts calls ran once it shipped). */
  const ship = async (taskId: string) => {
    const consent = await shipConsent(e.runtime, "home-web", e.env.store.get(taskId)!);
    assert.ok(consent.ok, consent.ok ? "" : consent.reason);
    const checked = await consent.beforeShip!(e.env.store.get(taskId)!);
    checked?.live?.();
    consent.ran?.("Shipped 2 commits to main (abcdef1)");
    return { pin: checked ? checked.pin : undefined, note: consent.shipNote?.() ?? null };
  };
  const receipts = () => (e.engine.store.db().prepare("SELECT body FROM team_events WHERE assignment_id=? AND kind='effect-reported'").all(ask.id) as { body: string }[]).map((row) => (JSON.parse(row.body) as { evidence: string }).evidence);

  // The repro: acme/docs's main moved on since the review (a release commit); the task never changed acme/docs.
  // It ships: acme/web pinned to its approved head, acme/docs pushing nothing; the ship's record says what moved.
  const note = "acme/docs main moved since it was approved (approved on ccccccc, now ddddddd); the task didn't change acme/docs, so it didn't block the ship.";
  assert.deepEqual(await ship("t_untouched"), {
    pin: [{ path: PATH, head: HEAD_A, base: null }, { path: DOCS, head: DOCS_HEAD, base: null, untouched: true }],
    note,
  });
  assert.deepEqual(receipts(), [`Shipped 2 commits to main (abcdef1). ${note}`]);
  assert.equal(e.grantOf(ask.id).usesLeft, 1);

  // acme/docs has a commit of the task's, and main moved past it: refused, naming the repo; nothing spent.
  docs.head = HEAD_B;
  docs.commits = 1;
  const touched = /Not shipped: acme\/docs main moved past the approved commit bbbbbbb \(now ddddddd\), and an approved ship pushes exactly that commit, never a rebased one\. The grant's use wasn't spent/;
  await assert.rejects(ship("t_touched"), (error: Error & { hint?: string }) => {
    assert.match(error.message, touched);
    assert.equal(error.hint, "Have the task rebase acme/docs onto the latest main, then get the new head approved.");
    return true;
  });
  // No commit of its own, but uncommitted files there now, or a tree that can't be read: touched too.
  docs.head = DOCS_HEAD;
  docs.commits = 0;
  for (const tree of ["dirty", null] as const) {
    docs.tree = tree;
    await assert.rejects(ship("t_untouched"), /Not shipped: acme\/docs main moved past the approved commit eeeeeee \(now ddddddd\)/);
  }
  docs.tree = "clean";
  assert.equal(e.grantOf(ask.id).usesLeft, 1, "nothing spent");

  // Already behind its base when reviewed (a git fetch there), and that base hasn't moved since: untouched, so it ships, with nothing to note.
  assert.deepEqual(await ship("t_behind"), {
    pin: [{ path: PATH, head: HEAD_A, base: null }, { path: DOCS, head: DOCS_HEAD, base: null, untouched: true }],
    note: null,
  });
  assert.equal(e.grantOf(ask.id).usesLeft, 0);
});
