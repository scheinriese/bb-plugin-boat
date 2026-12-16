// A review-based recommendation follows the review, every time Team syncs:
// a later approval adds it to an open Review ask, a newer verdict or new
// commits take it away, and it never points to a head the task no longer
// has. A ship ask whose work changed after it was raised loses its asker's
// recommendation on the card.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { HEAD_A, HEAD_B, insertShipTask } from "./ship-heads.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { SHIP_ACTION } from "../src/team/consent.ts";
import { currentApproval, mergeRecommendation, staleRecommendations, type ReviewFacts } from "../src/team/review-recommendation.ts";
import { askRecommendation, trayModel } from "../web/team-asks-logic.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Ask, Member, TeamState } from "../contract-team.ts";

const DAY = 86_400_000;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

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
  const lead = team.engine.store.list("member").find((m) => m.homeThreadId === "home-web") as Member;
  return { env, team, engine: team.engine, lead, harness };
}

/** What BoatService records when an independent review approves a pull request at `head`. */
function approve(env: ReturnType<typeof makeService>, taskId: string, reviewId: string, head: string | null) {
  env.store.addEvent(taskId, "review-head", JSON.stringify({
    reviewId, heads: null, reason: head ? null : "its pull request changed while the review ran", checks: [],
    pr: head ? { url: "https://github.com/acme/web/pull/7", head, base: "c".repeat(40), baseBranch: "main" } : null,
  }));
  env.store.addEvent(taskId, "review", `Review ${reviewId}: approve`);
}

test("a Review ask's Merge recommendation follows the review: added on approval, gone after new commits or a newer verdict", async (t) => {
  const e = await setup(t);
  // A pull request task ready after Team was turned on, not reviewed yet.
  const { task } = await e.env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000);
  e.env.store.insert({
    ...task, id: "t_pr", status: "idle", error: null, delivery: "pr", prUrl: "https://github.com/acme/web/pull/7", baseBranch: "main",
    orchestratorThreadId: "home-web", threadId: "chat-pr", finishedAt: later(-120_000), readyAt: later(1000),
  });
  const merge = async () => {
    await e.team.prepare();
    const ask = e.engine.store.list("ask").find((a) => a.taskId === "t_pr" && a.verb === "Review")!;
    return { ask, option: ask.options.find((o) => o.id === "merge")! };
  };
  let { ask, option } = await merge();
  assert.equal(option.recommended, false, "no review yet: nothing recommended");
  assert.equal(ask.recommendedBecause, "");

  // The review approves later, with nothing else about the task changing: the open ask picks it up.
  approve(e.env, "t_pr", "t_rev1", HEAD_A);
  ({ ask, option } = await merge());
  assert.equal(option.recommended, true, "a later approval adds the recommendation");
  assert.equal(ask.recommendedBecause, `its independent review approved this head (${HEAD_A.slice(0, 7)})`);
  assert.equal(ask.state, "open");

  // New commits: a turn after the approval moves the head (no "Changed since" needed to notice).
  e.env.store.update("t_pr", { finishedAt: later(5_000) });
  ({ ask, option } = await merge());
  assert.equal(option.recommended, false, "new commits after the approval remove the recommendation");
  assert.equal(ask.recommendedBecause, "");

  // A new review approves the new head: recommended again, naming that head.
  await new Promise((r) => setTimeout(r, 10));
  e.env.store.update("t_pr", { finishedAt: later(-1000) });
  approve(e.env, "t_pr", "t_rev2", HEAD_B);
  ({ ask, option } = await merge());
  assert.equal(option.recommended, true);
  assert.match(ask.recommendedBecause, new RegExp(HEAD_B.slice(0, 7)));

  // A newer verdict that isn't an approval takes it away.
  e.env.store.addEvent("t_pr", "review", "Review t_rev3: request-changes");
  ({ ask, option } = await merge());
  assert.equal(option.recommended, false, "a newer verdict removes the recommendation");

  // An approval whose head changed while it ran recorded no head: nothing to recommend.
  approve(e.env, "t_pr", "t_rev4", null);
  ({ ask, option } = await merge());
  assert.equal(option.recommended, false, "no approved head, no recommendation");
  // One Review ask all along, still open.
  assert.equal(e.engine.store.list("ask").filter((a) => a.taskId === "t_pr" && a.verb === "Review").length, 1);
});

test("an approval is current only while its recorded head is the task's head", () => {
  const recorded = (reviewId: string, extra: Record<string, unknown>) => ({
    text: JSON.stringify({ reviewId, reason: null, checks: [], ...extra }),
    at: "2026-12-16T10:00:00.000Z",
  });
  const facts: ReviewFacts = {
    review: { text: "Review t_r1: approve", at: "2026-12-16T10:00:01.000Z" },
    recorded: recorded("t_r1", { heads: null, pr: { head: HEAD_A } }),
    status: "idle",
    finishedAt: "2026-12-16T09:00:00.000Z",
  };
  assert.deepEqual(currentApproval(facts), { reviewId: "t_r1", head: HEAD_A, short: HEAD_A.slice(0, 7) });
  // A push task's review records each repo's head.
  assert.equal(
    currentApproval({ ...facts, recorded: recorded("t_r1", { heads: [{ path: "/w/web", head: HEAD_B }] }) })?.head,
    `/w/web@${HEAD_B}`,
  );
  for (const [why, changed] of [
    ["another review's record", { recorded: recorded("t_r0", { pr: { head: HEAD_A } }) }],
    ["no head recorded", { recorded: recorded("t_r1", { heads: null, pr: null }) }],
    ["a turn since", { finishedAt: "2026-12-16T11:00:00.000Z" }],
    ["a turn running", { status: "running" as const }],
    ["changed since the review", { review: { text: "Changed since the last review", at: "2026-12-16T11:00:00.000Z" } }],
    ["a review running", { review: { text: "Review t_r2 started (claude · deep)", at: "2026-12-16T11:00:00.000Z" } }],
    ["not approved", { review: { text: "Review t_r1: request-changes", at: "2026-12-16T10:00:01.000Z" } }],
  ] as const) {
    assert.equal(currentApproval({ ...facts, ...changed } as ReviewFacts), null, why);
    assert.deepEqual(mergeRecommendation({ ...facts, ...changed } as ReviewFacts), { recommended: false, because: "" }, why);
  }
});

test("a ship ask whose work changed after it was raised shows no recommendation", async (t) => {
  const e = await setup(t);
  const task = await insertShipTask(e.env, "t_ship", "home-web", "Sticky header");
  const tool = async (input: unknown) =>
    ((await e.harness.behavior.callAgentTool("team_create_ask", input, { threadId: "home-web" })) as { content: { text: string }[] }).content[0].text;
  const ask = (JSON.parse(await tool({
    memberId: e.lead.id, verb: "Approve", title: "Ship the sticky header", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it",
    scope: { actionClass: SHIP_ACTION, targets: [task.id], members: [e.lead.id], uses: 1, expiresAt: later(DAY) },
  })) as { ask: Ask }).ask;
  const read = () => e.harness.behavior.callRpc("teamState", null) as Promise<TeamState>;
  let state = await read();
  assert.deepEqual(state.staleRecommendations, []);
  assert.equal(askRecommendation(ask, state.members, state.staleRecommendations)?.because, "its review approved it");
  // A follow-up turn runs on the task: its commits are moving.
  e.env.store.update(task.id, { status: "running" });
  state = await read();
  assert.deepEqual(state.staleRecommendations, [ask.id]);
  assert.equal(askRecommendation(ask, state.members, state.staleRecommendations), null);
  // It finished with new commits: still not what the asker recommended.
  e.env.store.update(task.id, { status: "idle", finishedAt: later(5_000) });
  state = await read();
  assert.deepEqual(state.staleRecommendations, [ask.id]);
  const model = trayModel(state, Date.now())!;
  assert.ok(model.rows.some((a) => a.id === ask.id), "the ask still shows");
  assert.equal(model.recommended, null, "but the folded line names no recommendation for it");
  // The rule itself: only open or confirming ship asks, by their tasks.
  assert.deepEqual(staleRecommendations([ask], () => ({ status: "idle", finishedAt: later(-DAY) })), []);
  assert.deepEqual(staleRecommendations([{ ...ask, state: "answered" }], () => ({ status: "running", finishedAt: null })), []);
});
