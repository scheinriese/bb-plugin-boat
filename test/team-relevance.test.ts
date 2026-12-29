// The relevance re-check (src/team/relevance.ts): asks and adopted
// Harbormaster decisions that wait on the owner although what they ask about
// no longer needs them retire, with a plain reason. Only the question goes:
// nothing is answered, approved, shipped or let go, no grant is used or made,
// and the task stays as it was. GitHub is asked in batches, at most once every
// two minutes per pull request, and a lookup that fails keeps the card.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { answerHeads, HEAD_A, insertShipTask } from "./ship-heads.ts";
import { tapAnswer, tapConfirm } from "./owner-tap.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { SHIP_ACTION } from "../src/team/consent.ts";
import { RETIRED_EXPIRED } from "../src/team/stale-asks.ts";
import {
  decisionPullRequests,
  RECHECK_MS,
  supersededAsks,
  RETIRED_SANDBOX_DELETED,
  RETIRED_SUPERSEDED,
  RETIRED_TASK_CANCELLED,
  RETIRED_TASK_CLOSED,
  RETIRED_TASK_SHIPPED,
  REOPEN_RECHECK_MS,
  REOPEN_WATCH_MS,
  retiredPullRequests,
} from "../src/team/relevance.ts";
import type { PullRequestState } from "../src/github.ts";
import { trayModel } from "../web/team-asks-logic.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Member, TeamState } from "../contract-team.ts";

const DAY = 86_400_000;
const later = () => new Date(Date.now() + DAY).toISOString();

async function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  env.boat.limitsValue.maxActiveSandboxes = 20;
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
  // GitHub, as the tests say it stands: every lookup is recorded; `fail` makes the next ones fail.
  const github = { states: new Map<string, PullRequestState>(), calls: [] as string[][], fail: false };
  const team = createTeamRuntime(runtime, {
    pullRequestStates: async (urls) => {
      github.calls.push([...urls]);
      if (github.fail) throw new Error("gh: HTTP 502");
      return new Map(urls.flatMap((url) => (github.states.has(url) ? [[url, github.states.get(url)!] as const] : [])));
    },
  });
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const lead = engine.store.list("member").find((m) => m.homeThreadId === "home-web") as Member;
  answerHeads(env, () => HEAD_A);
  const rpc = <T>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>;
  /** What Today and the tray draw, after GitHub's answers (if any were asked) came back. */
  const shown = async () => {
    await rpc<TeamState>("teamState", null);
    await team.relevance.pending();
    const state = await rpc<TeamState>("teamState", null);
    return {
      state,
      yourMove: state.yourMove.flatMap((row) => (row.askId ? [row.askId] : [])),
      rows: state.yourMove.map((row) => row.key),
      tray: (trayModel(state, Date.parse(state.now))?.rows ?? []).map((a) => a.id),
    };
  };
  /** A ship ask the lead raises through its tool. */
  const shipAsk = async (targets: string[], due: string | null = null) => {
    const result = (await harness.behavior.callAgentTool("team_create_ask", {
      memberId: lead.id, verb: "Approve", title: "Ship the web fixes", unblocks: "Shipping the web fixes", secondary: "Deny", due,
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
      scope: { actionClass: SHIP_ACTION, targets, members: [lead.id], uses: 1, expiresAt: later() },
      confirmLabel: "Ship to main",
    }, { threadId: "home-web" })) as { content: { text: string }[] };
    return (JSON.parse(result.content[0].text) as { ask: Ask }).ask;
  };
  /** A pull request task the lead runs, ready for review. */
  const prTask = async (id: string, number: number, title = "Footer links") => {
    const { task } = await env.service.launchTask({ title, role: "implement", brief: "Do it." }, 5_000);
    return env.store.insert({
      ...task, id, title, status: "idle", error: null, delivery: "pr", prUrl: `https://github.com/acme/web/pull/${number}`,
      orchestratorThreadId: "home-web", threadId: null, repo: "acme/web", baseBranch: "main", readyAt: new Date().toISOString(),
      finishedAt: new Date(Date.now() - 60_000).toISOString(), notifiedAt: new Date(Date.now() - 30_000).toISOString(), turns: 1,
    });
  };
  /** A Harbormaster decision from the lead's chat (boat_needs_you), adopted by Team on its next prepare. */
  const decision = (input: { question: string; shortLabel?: string; taskIds?: string[]; context?: string }) =>
    env.store.addDecision({
      orchestratorThreadId: "home-web", question: input.question, recommendation: "Merge it: the review approved it",
      options: ["Merge", "Wait"], taskIds: input.taskIds ?? [], shortLabel: input.shortLabel, context: input.context,
    });
  const adopted = (decisionId: string) => engine.store.list("ask").find((a) => a.legacyDecisionId === decisionId)!;
  const retiredEvents = (askId: string) =>
    (engine.store.db().prepare("SELECT body FROM team_events WHERE assignment_id=? AND kind='retired'").all(askId) as { body: string }[]).map(
      (r) => JSON.parse(r.body) as { reason: string; cause?: string; supersededBy?: string; grants: string[] },
    );
  /** Nothing was granted, used or answered by retiring. */
  const nothingGranted = () => assert.deepEqual(engine.store.list("grant").filter((g) => g.status === "active" || g.status === "used"), []);
  /** Team's clock, `ms` ahead from here on (the GitHub throttle reads it). */
  const advance = (t: { after(fn: () => unknown): void }, ms: number) => {
    const clock = engine as { now: () => Date };
    const before = clock.now;
    clock.now = () => new Date(Date.now() + ms);
    t.after(() => (clock.now = before));
  };
  return { env, team, engine, lead, rpc, shown, shipAsk, prTask, decision, adopted, retiredEvents, github, nothingGranted, advance };
}

test("a Review ask retires once its pull request merged on GitHub; the task stays as it was", async (t) => {
  const e = await setup(t);
  await e.prTask("t_pr", 7);
  let shown = await e.shown();
  const review = shown.state.asks.find((a) => a.taskId === "t_pr" && a.verb === "Review")!;
  assert.equal(review.state, "open");
  assert.ok(shown.yourMove.includes(review.id));
  assert.deepEqual(e.github.calls, [["https://github.com/acme/web/pull/7"]], "GitHub is asked, once");
  // It merges on GitHub, not through Harbormaster: only GitHub knows.
  e.github.states.set("https://github.com/acme/web/pull/7", "MERGED");
  e.team.relevance.refresh(); // within two minutes of the last lookup: not asked again
  assert.equal(e.github.calls.length, 1);
  // Two minutes later the next render asks again, and the next pass retires it.
  e.advance(t, RECHECK_MS + 1_000);
  shown = await e.shown();
  const after = shown.state.asks.find((a) => a.id === review.id)!;
  assert.deepEqual([after.state, after.closedReason], ["retired", "PR #7 was merged, so this no longer needs you."]);
  assert.ok(!shown.yourMove.includes(review.id) && !shown.tray.includes(review.id));
  assert.ok(!shown.rows.includes("merge:t_pr"), "and its task doesn't come back as a Merge row");
  assert.equal(e.retiredEvents(review.id)[0]?.cause, "relevance");
  // Only the question went: the task is still idle and ready, nothing merged or closed by Harbormaster.
  const task = e.env.store.get("t_pr")!;
  assert.deepEqual([task.status, task.readyAt !== null], ["idle", true]);
  assert.equal(e.env.store.latestEvent("t_pr", "merged"), null);
  e.nothingGranted();
});

test("a Review ask retires once its pull request was closed without merging", async (t) => {
  const e = await setup(t);
  await e.prTask("t_closed", 8);
  e.github.states.set("https://github.com/acme/web/pull/8", "CLOSED");
  const shown = await e.shown();
  const review = shown.state.asks.find((a) => a.taskId === "t_closed")!;
  assert.deepEqual([review.state, review.closedReason], ["retired", "PR #8 was closed without merging, so this no longer needs you."]);
  assert.ok(!shown.yourMove.includes(review.id));
  assert.equal(e.env.store.get("t_closed")!.status, "idle", "the task is left alone");
});

test("a failed GitHub lookup keeps the card, and waits two minutes to ask again", async (t) => {
  const e = await setup(t);
  await e.prTask("t_flaky", 9);
  e.github.fail = true;
  e.github.states.set("https://github.com/acme/web/pull/9", "MERGED");
  let shown = await e.shown();
  const review = shown.state.asks.find((a) => a.taskId === "t_flaky")!;
  assert.equal(review.state, "open", "nothing known: the card stays");
  assert.ok(shown.yourMove.includes(review.id) && shown.tray.includes(review.id));
  shown = await e.shown();
  assert.equal(e.github.calls.length, 1, "not asked again within two minutes");
  // GitHub answers again later: the card retires.
  e.github.fail = false;
  e.advance(t, RECHECK_MS + 1_000);
  shown = await e.shown();
  assert.equal(e.github.calls.length, 2);
  assert.equal(shown.state.asks.find((a) => a.id === review.id)!.state, "retired");
});

test("lookups are batched: one call for every pull request the cards name", async (t) => {
  const e = await setup(t);
  for (let n = 20; n < 25; n++) await e.prTask(`t_batch${n}`, n, `Task ${n}`);
  await e.shown();
  assert.equal(e.github.calls.length, 1);
  assert.equal(e.github.calls[0].length, 5);
});

test("an adopted decision retires once its task shipped, was cancelled or was closed", async (t) => {
  const e = await setup(t);
  for (const id of ["t_ship", "t_cancel", "t_close", "t_open"]) await insertShipTask(e.env, id, "home-web", `Task ${id}`);
  const ids = Object.fromEntries(
    ["t_ship", "t_cancel", "t_close", "t_open"].map((id) => [id, e.decision({ question: `Ship ${id} to main now?`, shortLabel: `Ship ${id}`, taskIds: [id] }).id]),
  );
  await e.shown();
  for (const id of Object.values(ids)) assert.equal(e.adopted(id).state, "open");
  e.env.store.addEvent("t_ship", "shipped", "Shipped 2 commits to main (aaaaaaa)");
  e.env.store.update("t_cancel", { status: "cancelled" });
  e.env.store.update("t_close", { status: "done" });
  const { yourMove } = await e.shown();
  for (const [task, reason] of [["t_ship", RETIRED_TASK_SHIPPED], ["t_cancel", RETIRED_TASK_CANCELLED], ["t_close", RETIRED_TASK_CLOSED]] as const) {
    const ask = e.adopted(ids[task]);
    assert.deepEqual([ask.state, ask.closedReason, ask.answer], ["retired", reason, null], task);
    assert.ok(!yourMove.includes(ask.id), `${task} left Your move`);
    // The native decision goes too, unanswered; the task's history keeps it with the reason.
    const native = e.env.store.decision(ids[task])!;
    assert.deepEqual([native.status, native.answer], ["withdrawn", null], task);
    assert.equal(e.env.store.latestEvent(task, "decision-withdrawn")?.text, `Ship ${task} to main now?`);
  }
  assert.equal(e.adopted(ids.t_open).state, "open", "work still to ship keeps its decision");
  assert.equal(e.env.store.decision(ids.t_open)!.status, "open");
  e.nothingGranted();
});

test("Ship or let go retires once boat deleted the stopped sandbox; nothing is let go", async (t) => {
  const e = await setup(t);
  const task = await insertShipTask(e.env, "t_stale", "home-web", "Video pipeline cleanup");
  e.env.store.update(task.id, { turns: 1, unshipped: 3 });
  // A sandbox stopped 11 days ago: boat deletes it in about 3 days, so Harbormaster warns.
  e.env.boat.sandboxes.set("bx_t_stale", {
    id: "bx_t_stale", name: "bx_t_stale", state: "stopped", health: "ok", url: null, desktopUrl: null, environment: "base",
    createdAt: new Date(Date.now() - 12 * DAY).toISOString(), archiveAfter: null, stoppedAt: new Date(Date.now() - 11 * DAY).toISOString(),
    setupStatus: null, error: null, machineType: null,
  });
  await e.env.service.sweep();
  const warning = e.env.store.decisions({ statuses: ["open"] }).find((d) => d.taskIds.includes("t_stale"))!;
  assert.match(warning.question, /hasn't shipped, and boat deletes its stopped sandbox/);
  let shown = await e.shown();
  const ask = e.adopted(warning.id);
  assert.equal(ask.state, "open");
  assert.ok(shown.state.yourMove.find((row) => row.askId === ask.id)?.housekeeping, "it's housekeeping");
  // boat deletes it. The next retention check sees it gone (a real 404, not a failed list).
  e.env.boat.sandboxes.delete("bx_t_stale");
  (e.env.service as unknown as { lastRetentionCheck: number }).lastRetentionCheck = 0;
  await e.env.service.sweep();
  assert.match(e.env.store.latestEvent("t_stale", "sandbox-gone")?.text ?? "", /bx_t_stale$/);
  shown = await e.shown();
  const after = e.adopted(warning.id);
  assert.deepEqual([after.state, after.closedReason], ["retired", RETIRED_SANDBOX_DELETED]);
  assert.ok(!shown.yourMove.includes(after.id));
  assert.equal(e.env.store.decision(warning.id)!.status, "withdrawn");
  // Nothing was let go: the task is open with its work, as it was.
  const kept = e.env.store.get("t_stale")!;
  assert.deepEqual([kept.status, kept.unshipped], ["idle", 3]);
});

test("a newer ask about the same work replaces the older one: the ship ask raised again with a due time", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_06", "home-web", "Ship to Video pipeline master");
  await insertShipTask(e.env, "t_07", "home-web", "Other work");
  const older = await e.shipAsk(["t_06"]);
  const other = await e.shipAsk(["t_06", "t_07"]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const newer = await e.shipAsk(["t_06"], new Date(Date.now() + 6 * 3_600_000).toISOString());
  const { state, yourMove, tray } = await e.shown();
  const byId = new Map(state.asks.map((a) => [a.id, a]));
  assert.deepEqual([byId.get(older.id)!.state, byId.get(older.id)!.closedReason], ["retired", RETIRED_SUPERSEDED]);
  assert.doesNotMatch(RETIRED_SUPERSEDED, /k_/, "the card never shows an id");
  assert.equal(e.retiredEvents(older.id)[0]?.supersededBy, newer.id, "the ledger says which ask replaced it");
  assert.equal(byId.get(newer.id)!.state, "open");
  assert.equal(byId.get(other.id)!.state, "open", "a standing ask over two tasks asks something else");
  assert.ok(!yourMove.includes(older.id) && yourMove.includes(newer.id));
  assert.equal(tray[0], newer.id, "the due ask leads the tray");
  e.nothingGranted();
});

test("an approval whose scope (and grant) expired retires and can never be confirmed into use", async (t) => {
  const e = await setup(t);
  const send = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Send the release notes", unblocks: "Sending the notes", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Send them", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
    scope: { actionClass: "external-send", targets: ["newsletter"], members: [e.lead.id], uses: 1, expiresAt: later() },
  });
  const chosen = tapAnswer(e.engine, { askId: send.id, revision: send.revision, option: "approve" }).ask;
  tapConfirm(e.engine, chosen.id, chosen.revision, e.engine.openConfirm(chosen.id, chosen.revision).confirmToken);
  // An older approval to confirm again (no consent record), whose grant then runs out.
  const grant = e.engine.store.list("grant").find((g) => g.askId === send.id)!;
  const expired = new Date(Date.now() - 60_000).toISOString();
  e.engine.store.put("grant", { ...grant, consent: null, expiresAt: expired }, grant.revision);
  const answered = e.engine.store.get("ask", send.id);
  e.engine.store.put("ask", { ...answered, scope: { ...answered.scope!, expiresAt: expired }, after: { ...answered.after, heldUntil: null } }, answered.revision);
  const { tray } = await e.shown();
  const after = e.engine.store.get("ask", send.id);
  assert.deepEqual([after.state, after.closedReason, after.answer], ["retired", RETIRED_EXPIRED, null]);
  assert.ok(!tray.includes(send.id));
  assert.equal(e.engine.store.get("grant", grant.id).status, "revoked");
  await assert.rejects(e.rpc("reconfirmAsk", { askId: send.id, revision: after.revision }));
});

test("a retired approval can't be approved afterwards: every path refuses and it stays not approved", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_a", "home-web", "Checkout fix");
  const older = await e.shipAsk(["t_a"]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await e.shipAsk(["t_a"]);
  await e.shown();
  const retired = e.engine.store.get("ask", older.id);
  assert.equal(retired.state, "retired");
  // A stale card's tap: refused with the reason, nothing recorded.
  const tapped = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: older.id, revision: older.revision, option: "approve", surface: "tray" });
  assert.equal(tapped.ask.state, "retired");
  assert.equal(tapped.message, RETIRED_SUPERSEDED);
  const again = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: older.id, revision: retired.revision, option: "approve", surface: "tray" });
  assert.equal(again.ask.state, "retired");
  assert.equal(again.message, RETIRED_SUPERSEDED);
  // No confirm opens, none applies, none restarts.
  await assert.rejects(e.rpc("openAskConfirm", { askId: older.id, revision: retired.revision }));
  await assert.rejects(e.rpc("confirmAsk", { askId: older.id, revision: retired.revision, confirmToken: "x".repeat(32) }));
  await assert.rejects(e.rpc("reconfirmAsk", { askId: older.id, revision: retired.revision }));
  assert.equal(tapAnswer(e.engine, { askId: older.id, revision: retired.revision, option: "approve" }).ask.state, "retired", "a tap straight on the engine too");
  const final = e.engine.store.get("ask", older.id);
  assert.deepEqual([final.state, final.answer], ["retired", null], "not approved");
  assert.equal(e.engine.store.list("grant").filter((g) => g.askId === older.id).length, 0, "no grant, ever");
});

test("a legacy “Merge PR” decision for a merged pull request retires", async (t) => {
  const e = await setup(t);
  // Tasks from before Team, done: their pull requests merged through Harbormaster (one) and on GitHub (the other).
  await e.prTask("t_103", 103, "Gallery thumbnails");
  await e.prTask("t_104", 104, "Upload retries");
  e.env.store.addEvent("t_103", "merged", "Merged PR #103 into main; approved HEAD aaaaaaa");
  e.env.store.update("t_103", { status: "done", readyAt: null });
  e.github.states.set("https://github.com/acme/web/pull/104", "MERGED");
  e.github.states.set("https://github.com/acme/web/pull/105", "OPEN");
  const merged = e.decision({ question: "Merge PR #103 into main?", shortLabel: "Merge PR #103" });
  const onGithub = e.decision({ question: "Merge https://github.com/acme/web/pull/104 now?", shortLabel: "Merge PR #104" });
  const open = e.decision({ question: "Merge PR #105 into main?", shortLabel: "Merge PR #105", context: "https://github.com/acme/web/pull/105" });
  const { yourMove } = await e.shown();
  for (const [id, number] of [[merged.id, 103], [onGithub.id, 104]] as const) {
    const ask = e.adopted(id);
    assert.deepEqual([ask.state, ask.closedReason], ["retired", `PR #${number} was merged, so this no longer needs you.`]);
    assert.ok(!yourMove.includes(ask.id));
    assert.equal(e.env.store.decision(id)!.status, "withdrawn");
  }
  assert.equal(e.adopted(open.id).state, "open", "an open pull request keeps its decision");
  e.nothingGranted();
});

test("a ready pull request task with no ask leaves Your move once its pull request merged, and lists under Recently retired", async (t) => {
  const e = await setup(t);
  // Ready before Team was on: no Review ask, only Your move's Merge row.
  const enabledAt = e.engine.store.setting<string>("enabledAt", "");
  await e.prTask("t_old", 117, "Thumbnail cache");
  e.env.store.update("t_old", { readyAt: new Date(Date.parse(enabledAt) - DAY).toISOString() });
  e.github.states.set("https://github.com/acme/web/pull/117", "MERGED");
  const { state, rows } = await e.shown();
  assert.ok(!state.asks.some((a) => a.taskId === "t_old"), "no ask to close");
  assert.ok(!rows.includes("merge:t_old"), "the Merge row is gone");
  assert.deepEqual(
    state.retiredRows.map((row) => [row.key, row.reason]),
    [["merge:t_old", "PR #117 was merged, so this no longer needs you."]],
  );
  assert.equal(e.env.store.get("t_old")!.status, "idle", "the task is left as it was");
  // Ready again later, with a new pull request: a new question.
  e.env.store.update("t_old", { readyAt: new Date(Date.now() + 1_000).toISOString(), prUrl: "https://github.com/acme/web/pull/118" });
  e.github.states.set("https://github.com/acme/web/pull/118", "OPEN");
  const next = await e.shown();
  const asked = new Set(next.state.asks.filter((a) => a.taskId === "t_old" && a.state === "open").map((a) => a.id));
  assert.ok(next.state.yourMove.some((row) => row.key === "merge:t_old" || (row.askId !== null && asked.has(row.askId))), "it asks again");
});

test("pull request references: links, and #numbers only where a task or the project's one repo says which", () => {
  const known = ["https://github.com/acme/web/pull/112", "https://github.com/acme/docs/pull/112", "https://github.com/acme/web/pull/7"];
  assert.deepEqual(decisionPullRequests({ question: "Merge PR #7?", context: null, shortLabel: null }, known, null), ["https://github.com/acme/web/pull/7"]);
  // Two repos have a #112: neither is guessed; a link says which.
  assert.deepEqual(decisionPullRequests({ question: "Merge PR #112?", context: null, shortLabel: null }, known, null), []);
  assert.deepEqual(
    decisionPullRequests({ question: "Merge it?", context: "https://github.com/acme/docs/pull/112", shortLabel: null }, known, null),
    ["https://github.com/acme/docs/pull/112"],
  );
  // Nothing known: the project's only repo.
  assert.deepEqual(decisionPullRequests({ question: "Merge #40 and #41?", context: null, shortLabel: null }, [], "acme/web"), [
    "https://github.com/acme/web/pull/40",
    "https://github.com/acme/web/pull/41",
  ]);
  assert.deepEqual(decisionPullRequests({ question: "Merge #40?", context: null, shortLabel: null }, [], null), []);
  assert.equal(retiredPullRequests([{ url: known[0], state: "MERGED" }, { url: known[2], state: "CLOSED" }]), "PR #112 was merged, and PR #7 was closed without merging, so this no longer needs you.");
});

test("only an open ask replaces an open ask about exactly the same work, from the same chat", () => {
  const ask = (id: string, state: Ask["state"], heldUntil: string | null = null) =>
    ({ id, state, legacyDecisionId: null, after: { ranAt: null, revocable: false, heldUntil, undoUntil: null, failure: null } }) as unknown as Ask;
  const subject = (tasks: string[]) => ({ kind: "Approve:ship", tasks, prs: [], retention: false });
  const entry = (a: Ask, at: string, tasks = ["t_1"], thread: string | null = "home-web") => ({ ask: a, subject: subject(tasks), at, thread });
  const older = entry(ask("k_old", "open"), "2026-11-26T09:00:00Z");
  assert.deepEqual([...supersededAsks([older, entry(ask("k_new", "open"), "2026-11-26T10:00:00Z")])], [["k_old", "k_new"]]);
  // A newer one mid-confirm waits: cancelled, it's open again and replaces the older then.
  assert.equal(supersededAsks([older, entry(ask("k_new", "confirming"), "2026-11-26T10:00:00Z")]).size, 0);
  // An older one mid-confirm, or held, finishes first.
  assert.equal(supersededAsks([entry(ask("k_old", "confirming"), "2026-11-26T09:00:00Z"), entry(ask("k_new", "open"), "2026-11-26T10:00:00Z")]).size, 0);
  assert.equal(supersededAsks([entry(ask("k_old", "open", "2026-11-26T09:00:30Z"), "2026-11-26T09:00:00Z"), entry(ask("k_new", "open"), "2026-11-26T10:00:00Z")]).size, 0);
  // Other work, another chat, or the same moment: nothing replaced.
  assert.equal(supersededAsks([older, entry(ask("k_new", "open"), "2026-11-26T10:00:00Z", ["t_1", "t_2"])]).size, 0);
  assert.equal(supersededAsks([older, entry(ask("k_new", "open"), "2026-11-26T10:00:00Z", ["t_1"], "home-docs")]).size, 0);
  assert.equal(supersededAsks([older, entry(ask("k_new", "open"), "2026-11-26T09:00:00Z")]).size, 0);
  // A chat that isn't known (on either side) never replaces, nor is replaced.
  const unknown = (id: string, at: string) => entry(ask(id, "open"), at, ["t_1"], null);
  assert.equal(supersededAsks([unknown("k_old", "2026-11-26T09:00:00Z"), unknown("k_new", "2026-11-26T10:00:00Z")]).size, 0);
  assert.equal(supersededAsks([older, unknown("k_new", "2026-11-26T10:00:00Z")]).size, 0);
  assert.equal(supersededAsks([unknown("k_old", "2026-11-26T09:00:00Z"), entry(ask("k_new", "open"), "2026-11-26T10:00:00Z")]).size, 0);
});

test("asks in different chats about the same work are both kept; in the same chat the newer replaces the older (createRelevance.pass)", async (t) => {
  const e = await setup(t);
  await insertShipTask(e.env, "t_06", "home-web", "Ship to Video pipeline master");
  const ship = (threadId: string, title: string) =>
    e.engine.createAsk({
      memberId: e.lead.id, threadId, verb: "Approve", title, unblocks: "Shipping the video pipeline", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to master. It can't be undone.", tier: "confirm", recommended: true }], recommendedBecause: "the review approved it",
      scope: { actionClass: SHIP_ACTION, targets: ["t_06"], members: [e.lead.id], uses: 1, expiresAt: later() },
      confirmLabel: "Ship to master",
    });
  const inLead = ship("home-web", "Ship the video pipeline");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const inTask = ship("chat-t_06", "Ship the video pipeline from its chat");
  // Same verb, same task, two chats: neither replaces the other.
  assert.deepEqual(e.team.relevance.pass(), []);
  assert.deepEqual([e.engine.store.get("ask", inLead.id).state, e.engine.store.get("ask", inTask.id).state], ["open", "open"]);
  // A newer one in the lead's chat replaces the older one there; the task chat's stays.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = ship("home-web", "Ship the video pipeline tonight");
  assert.deepEqual(e.team.relevance.pass().map((a) => [a.id, a.state, a.closedReason]), [[inLead.id, "retired", RETIRED_SUPERSEDED]]);
  assert.equal(e.retiredEvents(inLead.id)[0]?.supersededBy, again.id);
  assert.deepEqual([e.engine.store.get("ask", inTask.id).state, e.engine.store.get("ask", again.id).state], ["open", "open"]);
  e.nothingGranted();
});

test("a pull request reopened after its Review ask retired as closed raises a fresh ask; the old one stays retired and refuses", async (t) => {
  const e = await setup(t);
  await e.prTask("t_re", 30, "Search filters");
  const url = "https://github.com/acme/web/pull/30";
  e.github.states.set(url, "CLOSED");
  let shown = await e.shown();
  const old = shown.state.asks.find((a) => a.taskId === "t_re" && a.verb === "Review")!;
  assert.deepEqual([old.state, old.closedReason], ["retired", "PR #30 was closed without merging, so this no longer needs you."]);
  assert.ok(!shown.yourMove.includes(old.id) && !shown.rows.includes("merge:t_re"));
  // Reopened on GitHub. Within REOPEN_RECHECK_MS nobody asks again: still nothing shows.
  e.github.states.set(url, "OPEN");
  const asked = () => e.github.calls.filter((call) => call.includes(url)).length;
  const before = asked();
  e.advance(t, RECHECK_MS + 1_000);
  shown = await e.shown();
  assert.equal(asked(), before, "a closed one is asked about less often");
  assert.ok(!shown.state.asks.some((a) => a.taskId === "t_re" && a.state === "open"));
  // Past the interval: GitHub says open, and the task needs the owner again.
  e.advance(t, REOPEN_RECHECK_MS + 1_000);
  shown = await e.shown();
  assert.equal(asked(), before + 1, "in the same batched lookup");
  const fresh = shown.state.asks.find((a) => a.taskId === "t_re" && a.verb === "Review" && a.state === "open")!;
  assert.ok(fresh && fresh.id !== old.id, "a fresh Review ask");
  assert.ok(shown.yourMove.includes(fresh.id));
  // The retired one stays retired: no answer, no confirm, nothing approved.
  const retired = e.engine.store.get("ask", old.id);
  assert.deepEqual([retired.state, retired.answer], ["retired", null]);
  const tapped = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: old.id, revision: retired.revision, option: retired.options[0].id, surface: "tray" });
  assert.equal(tapped.ask.state, "retired");
  await assert.rejects(e.rpc("openAskConfirm", { askId: old.id, revision: retired.revision }));
  await assert.rejects(e.rpc("confirmAsk", { askId: old.id, revision: retired.revision, confirmToken: "x".repeat(32) }));
  assert.deepEqual([e.engine.store.get("ask", old.id).state, e.engine.store.get("ask", old.id).answer], ["retired", null]);
  // Watching it stops once it reopened; one fresh ask, not one per render.
  const lookups = asked();
  e.advance(t, REOPEN_RECHECK_MS * 2);
  shown = await e.shown();
  assert.equal(shown.state.asks.filter((a) => a.taskId === "t_re" && a.state === "open").length, 1);
  assert.ok(asked() <= lookups + 1, "only the fresh ask's own check");
  e.nothingGranted();
});

test("a Merge row retired as closed comes back when its pull request reopens; watching stops after 30 days", async (t) => {
  const e = await setup(t);
  // Ready before Team was on: no ask, only Your move's Merge row.
  const enabledAt = e.engine.store.setting<string>("enabledAt", "");
  const readyAt = new Date(Date.parse(enabledAt) - DAY).toISOString();
  for (const [id, n] of [["t_row", 31], ["t_late", 32]] as const) {
    await e.prTask(id, n, `Task ${n}`);
    e.env.store.update(id, { readyAt });
  }
  e.github.states.set("https://github.com/acme/web/pull/31", "CLOSED");
  e.github.states.set("https://github.com/acme/web/pull/32", "CLOSED");
  let shown = await e.shown();
  assert.ok(!shown.rows.includes("merge:t_row") && !shown.rows.includes("merge:t_late"));
  assert.deepEqual(shown.state.retiredRows.map((r) => r.key).sort(), ["merge:t_late", "merge:t_row"]);
  // #31 reopens: after the interval its row is back, and it leaves Recently retired.
  e.github.states.set("https://github.com/acme/web/pull/31", "OPEN");
  e.advance(t, REOPEN_RECHECK_MS + 1_000);
  shown = await e.shown();
  assert.ok(shown.rows.includes("merge:t_row"));
  assert.deepEqual(shown.state.retiredRows.map((r) => r.key), ["merge:t_late"]);
  // #32 stays closed for a month: then Team stops asking about it.
  const late = () => e.github.calls.filter((call) => call.includes("https://github.com/acme/web/pull/32")).length;
  e.advance(t, REOPEN_WATCH_MS + 1_000);
  await e.shown();
  const stopped = late();
  e.github.states.set("https://github.com/acme/web/pull/32", "OPEN");
  e.advance(t, REOPEN_WATCH_MS + REOPEN_RECHECK_MS * 3);
  shown = await e.shown();
  assert.equal(late(), stopped, "no more lookups after 30 days");
  assert.ok(!shown.rows.includes("merge:t_late"));
});
