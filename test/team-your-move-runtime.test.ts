// Your move through the real runtime: Harbormaster's store across two
// projects feeds teamState and the sidebar's count, reading only. Nothing an
// agent can call reaches Ship, Merge or an answer.
import { strictTeamSpawn } from "./team-spawn.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { createTeamRuntime, TEAM_TOOLS } from "../src/team/runtime.ts";
import { registerTools, TOOL_NAMES } from "../src/tools.ts";
import { holdDecision } from "../src/decision-answers.ts";
import { tapAnswer, tapConfirm } from "./owner-tap.ts";
import { showsReceipt } from "../web/team-asks-logic.ts";
import { readFileSync } from "node:fs";
import {
  buildChecks,
  parseAccount,
  parseEnvironments,
  parsePlan,
  parseProfiles,
  type BoatFacts,
} from "../src/providers/boat/setup.ts";
import type { JsonRecord } from "../src/providers/boat/cli.ts";
import {
  SETUP_REFRESH_MS,
  setupBlockers,
  setupRefresher,
  YOUR_MOVE_REUSE_MS,
  yourMoveReader,
} from "../src/team/your-move-sources.ts";
import type { Runtime } from "../src/runtime.ts";
import type { SetupStatus } from "../src/providers/boat/setup.ts";
import type { TeamState } from "../contract-team.ts";

test("teamState's Your move reads every project's ready work, decisions and sign-in blockers once; the sidebar counts the same rows", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: threadId === "home-chief" ? "proj_personal" : `proj_${threadId}`,
  }));
  let setup: SetupStatus | null = null;
  const runtime = {
    bb,
    service: env.service,
    changed() {},
    setup: { last: () => setup },
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  const before = new Date(Date.now() - 3_600_000).toISOString();

  // A pull request that was ready before Team was on: no Team ask covers it.
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  env.store.addOrchestrator("home-docs", { id: "docs", name: "Docs site" });
  const launch = async (title: string, orchestratorThreadId: string, repo: string) => {
    const { task } = await env.service.launchTask(
      { title, role: "implement", brief: title, repo, orchestratorThreadId },
      5000,
    );
    env.boat.finish(task.conversationId!, "Tests passed");
    await env.service.sweep();
    return task;
  };
  const merge = await launch("Improve checkout validation", "home-web", "acme/web");
  env.store.update(merge.id, {
    status: "idle",
    readyAt: before,
    delivery: "pr",
    prUrl: "https://github.com/acme/web/pull/126",
    threadId: "chat-merge",
    baseBranch: "main",
  });
  await harness.behavior.callRpc("teamSave", { enabled: true, name: "Nora" });
  await team.prepare();
  for (const [threadId, projectId, projectName] of [
    ["home-web", "web", "Web app"],
    ["home-docs", "docs", "Docs site"],
  ])
    team.engine.syncLead({
      threadId,
      projectId,
      bbProjectId: `proj_${threadId}`,
      projectName,
    });

  // Ready to ship (push), stopped on an expired sign-in, and a project
  // decision the mirror adopts into a Team ask.
  const ship = await launch("Update the getting started guide", "home-docs", "acme/docs");
  env.store.update(ship.id, {
    status: "idle",
    readyAt: new Date().toISOString(),
    delivery: "push",
    unshipped: 2,
    threadId: "chat-ship",
    baseBranch: "main",
  });
  const expired = await launch("Check the docs links", "home-docs", "acme/docs");
  env.store.update(expired.id, {
    status: "failed",
    error: "OAuth token has expired. Please run /login",
    threadId: "chat-links",
  });
  const asked = await launch("Fix the docs search index", "home-docs", "acme/docs");
  const decision = env.store.addDecision({
    orchestratorThreadId: "home-docs",
    question: "Rebuild the docs search index tonight?",
    recommendation: "Rebuild tonight",
    options: [{ label: "Rebuild tonight" }, { label: "Wait for the release" }],
    taskIds: [asked.id],
    askedByTaskId: asked.id,
  });
  setup = {
    ok: false,
    checkedAt: new Date().toISOString(),
    summary: "Sign in to boat.dev",
    checks: [
      {
        id: "signed-in",
        label: "Signed in to boat.dev",
        state: "missing",
        required: true,
        detail: "Your boat.dev sign-in expired.",
      },
      {
        id: "docker",
        label: "Docker",
        state: "missing",
        required: false,
        detail: "Not a sign-in.",
      },
    ],
  } as unknown as SetupStatus;

  const state = (await harness.behavior.callRpc("teamState", null)) as TeamState;
  const rows = state.yourMove.map((r) => `${r.kind} ${r.asker} ${r.project ?? "-"}: ${r.title}`);
  const adopted = team.engine.store
    .list("ask")
    .find((a) => a.legacyDecisionId === decision.id)!;
  assert.ok(adopted, "the mirror adopted the decision");
  assert.equal(rows[0], "blocker Harbormaster -: Sign in to boat.dev");
  assert.deepEqual(rows.slice(1, 4).sort(), [
    `ask Docs site lead Docs site: ${adopted.title}`,
    "blocker Docs site lead Docs site: Sign-in expired: Check the docs links",
    "ship Docs site lead Docs site: Update the getting started guide",
  ]);
  assert.equal(rows[4], "merge Web app lead Web app: Improve checkout validation");
  // One row per thing: the decision is its ask, its task has no row of its own.
  assert.equal(rows.filter((r) => r.includes("docs search")).length, 1);
  assert.ok(!state.yourMove.some((r) => r.decisionId === decision.id));
  assert.ok(!state.yourMove.some((r) => r.taskId === asked.id && r.kind !== "ask"));
  assert.deepEqual(
    state.yourMove.map((r) => r.kind).sort(),
    ["ask", "blocker", "blocker", "merge", "ship"],
  );
  assert.deepEqual(
    [...new Set(state.yourMove.map((r) => r.project).filter(Boolean))].sort(),
    ["Docs site", "Web app"],
  );
  // The chief's group first, then the project leads by name.
  const chief = team.engine.chief()!;
  assert.equal(state.yourMove[0].leadId, chief.id);
  assert.deepEqual(
    [...new Set(state.yourMove.map((r) => r.leadId))].map(
      (id) => team.engine.store.get("member", id!).name,
    ),
    ["Nora", "Docs site lead", "Web app lead"],
  );
  const docs = state.yourMove.slice(1, 4).map((r) => Date.parse(r.at));
  assert.deepEqual(docs, [...docs].sort((a, b) => b - a), "newest first");
  // The sidebar's Nora tile counts the same rows.
  assert.equal(team.sidebar()!.yourMove.count, state.yourMove.length);
  // Reading Your move changed nothing: no confirmation opened, nothing shipped
  // or merged, the ask is still open.
  assert.equal(harness.inspection.pendingInteractions.length, 0);
  assert.equal(env.store.get(ship.id)?.status, "idle");
  assert.equal(env.store.get(ship.id)?.unshipped, 2);
  assert.equal(env.store.get(merge.id)?.status, "idle");
  assert.equal(team.engine.store.get("ask", adopted.id).state, "open");
  // A sign-in that comes back takes its row away.
  setup = { ...setup!, checks: [] };
  const after = (await harness.behavior.callRpc("teamState", null)) as TeamState;
  assert.equal(after.yourMove.length, state.yourMove.length - 1);
  assert.equal(team.sidebar()!.yourMove.count, after.yourMove.length);
  // A Harbormaster read that fails leaves Team's own asks, never an error.
  const publicStatus = env.service.publicStatus;
  env.service.publicStatus = () => {
    throw new Error("The database is busy");
  };
  const asksOnly = (await harness.behavior.callRpc("teamState", null)) as TeamState;
  assert.deepEqual(
    asksOnly.yourMove.map((r) => r.key),
    [`ask:${adopted.id}`],
  );
  assert.equal(team.sidebar()!.yourMove.count, 1);
  env.service.publicStatus = publicStatus;
});

test("the sidebar's poll reuses Your move until a change, the store, the setup reading or the clock moves on", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: threadId === "home-chief" ? "proj_personal" : `proj_${threadId}`,
  }));
  let setup: SetupStatus | null = null;
  let generation = 0;
  const runtime = {
    bb,
    service: env.service,
    // As in server.ts: every change counts.
    changed() {
      generation++;
    },
    generation: () => generation,
    setup: { last: () => setup },
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true, name: "Nora" });
  await team.prepare();
  const { task } = await env.service.launchTask(
    { title: "Improve checkout validation", role: "implement", brief: "Fix it", repo: "acme/web", orchestratorThreadId: "home-web" },
    5000,
  );
  const task_id = task.id;
  env.boat.finish(task.conversationId!, "Tests passed");
  await env.service.sweep();
  env.store.update(task.id, {
    status: "idle",
    readyAt: new Date().toISOString(),
    delivery: "pr",
    prUrl: "https://github.com/acme/web/pull/126",
    threadId: "chat-merge",
  });
  // Count the expensive part: a public status per open task.
  let reads = 0;
  const publicStatus = env.service.publicStatus.bind(env.service);
  env.service.publicStatus = (...args) => {
    reads++;
    return publicStatus(...args);
  };
  const count = () => team.sidebar()!.yourMove.count;
  assert.ok(count() >= 1);
  const first = reads;
  assert.ok(first > 0);
  // The next polls, with nothing changed, read nothing again.
  for (let i = 0; i < 3; i++) count();
  assert.equal(reads, first);
  // A store change reads again: the pull request merged elsewhere, its row
  // goes; back to ready, it comes back.
  const before = count();
  env.store.update(task.id, { status: "done" });
  assert.equal(count(), before - 1);
  const second = reads;
  env.store.update(task.id, { status: "idle" });
  assert.equal(count(), before);
  const third = reads;
  assert.ok(third > second);
  // A change held only in memory (no store write: here the task's status
  // reads "needs you", as after Check again) reads again once it's announced.
  const live = reads;
  const quiet = env.service.publicStatus;
  env.service.publicStatus = (task, context) =>
    task.id === task_id
      ? { ...quiet(task, context), status: "needs-you", label: "Logins left behind", needsYou: true, reason: "Check again." }
      : quiet(task, context);
  count();
  assert.equal(reads, live, "nothing announced yet: the reading is reused");
  runtime.changed();
  count();
  assert.ok(reads > live, "announced: read again");
  env.service.publicStatus = quiet;
  runtime.changed();
  count();
  // So does a new setup reading, even one that says the same.
  setup = { ok: true, checkedAt: new Date().toISOString(), checks: [] } as unknown as SetupStatus;
  count();
  assert.ok(reads > third);

  // The reading is reused at most YOUR_MOVE_REUSE_MS, and a failed read
  // (Team's own asks only) is never kept.
  let clock = 0;
  const read = yourMoveReader(runtime, team.engine, () => clock);
  read();
  const cached = reads;
  clock = YOUR_MOVE_REUSE_MS - 1;
  read();
  assert.equal(reads, cached);
  clock = YOUR_MOVE_REUSE_MS;
  read();
  assert.ok(reads > cached);
  env.service.publicStatus = () => {
    throw new Error("The database is busy");
  };
  clock *= 2;
  assert.ok(!read().some((r) => r.kind === "merge"));
  env.service.publicStatus = publicStatus;
  assert.ok(read().some((r) => r.kind === "merge"));
});

test("opening Today refreshes the sign-in rows at most once a minute, without the nav badge", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  const reading = (...missing: string[]) =>
    ({
      ok: missing.length === 0,
      checkedAt: new Date().toISOString(),
      checks: missing.map((id) => ({ id, label: id, state: "missing", required: true, detail: `Sign in to ${id}.` })),
    }) as unknown as SetupStatus;
  // bb last showed a missing boat.dev sign-in; it's been fixed since.
  let last: SetupStatus | null = reading("signed-in");
  let next = reading();
  let reads = 0;
  let changes = 0;
  const runtime = {
    bb,
    service: env.service,
    changed() {
      changes++;
    },
    setup: {
      last: () => last,
      // Reading boat takes a moment: the page never waits for it.
      status: async () => {
        reads++;
        await new Promise((r) => setImmediate(r));
        last = next;
        return last;
      },
    },
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  await harness.behavior.callRpc("teamSave", { enabled: true, name: "Nora" });
  const signIns = (state: TeamState) =>
    state.yourMove.filter((r) => r.key.startsWith("blocker:setup:")).map((r) => r.key);
  /** Today's read, and whether the refresh after it told the page to read again. */
  const today = async () => {
    const state = (await harness.behavior.callRpc("teamState", null)) as TeamState;
    const before = changes;
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    return { state, told: changes - before };
  };
  // Opening Today shows the last reading and refreshes it; the sign-in fixed
  // elsewhere tells the page to read again, and then it's gone.
  let read = await today();
  assert.deepEqual(signIns(read.state), ["blocker:setup:signed-in"]);
  assert.equal(reads, 1);
  assert.equal(read.told, 1);
  read = await today();
  assert.deepEqual(signIns(read.state), []);
  assert.equal(read.told, 0);
  assert.equal(team.sidebar()!.yourMove.count, 0);
  // Within the minute, reading Today again doesn't read setup again.
  next = reading("github");
  await today();
  assert.equal(reads, 1);

  // After a minute, a new sign-in shows; a reading that changes no sign-in
  // row doesn't make the page read again.
  let clock = 0;
  let told = 0;
  const refresh = setupRefresher(runtime, () => told++, () => clock);
  await refresh();
  assert.deepEqual([reads, told], [2, 1]);
  assert.equal(refresh(), null);
  clock = SETUP_REFRESH_MS;
  await refresh();
  assert.deepEqual([reads, told], [3, 1]);
  assert.deepEqual(signIns((await harness.behavior.callRpc("teamState", null)) as TeamState), ["blocker:setup:github"]);
});

test("a coding agent row says what's wrong: connect one, or let the environment pass the logins; never a sign-in that isn't needed", () => {
  const fixture = (name: string) =>
    JSON.parse(
      readFileSync(new URL(`../src/providers/boat/fixtures/boat-json/${name}`, import.meta.url), "utf8"),
    ) as JsonRecord;
  const account = parseAccount(fixture("status-signed-in.json"));
  const [base] = parseEnvironments(fixture("env-list.json"));
  const facts = (overrides: Partial<BoatFacts>): BoatFacts => ({
    at: Date.now(),
    cli: { found: true, version: "1.0.89" },
    account,
    plan: parsePlan(fixture("limits-standard.json"), account.plan),
    planError: null,
    environments: [base!],
    environmentsError: null,
    profiles: parseProfiles(fixture("ai-profiles.json")),
    profilesError: null,
    ...overrides,
  });
  const rows = (f: BoatFacts) =>
    setupBlockers({
      ok: false,
      checkedAt: "2026-11-26T14:25:00.000Z",
      checks: buildChecks(f, {
        settings: { agents: "auto", environment: "", connectNeeded: false, ghNeeded: false },
        connect: { state: "off", fix: "Run `bb connect on`." },
        repoAccess: null,
        gh: null,
      }),
    } as unknown as SetupStatus).map((b) => b.title);
  const signIn = /sign in to a coding agent/i;
  // Nothing connected: connect one.
  assert.deepEqual(
    rows(facts({ profiles: [{ id: "prof_default", name: "default", isDefault: true, personal: true, connected: [] }] })),
    ["Connect Claude or ChatGPT on boat.dev"],
  );
  // Connected, but the environment hides agent logins ("Safe for third
  // parties"): no agent sign-in is needed, so no such row.
  const hidden = rows(
    facts({ environments: [{ ...base!, safeForThirdParties: true, passAgentsCredentials: false }] }),
  );
  assert.ok(!hidden.some((t) => signIn.test(t)), hidden.join(" | "));
  assert.ok(!hidden.some((t) => /agent/i.test(t)), hidden.join(" | "));
  // If setup ever reports it missing for that cause, the row says so.
  const viaEnvironment = setupBlockers({
    ok: false,
    checkedAt: "2026-11-26T14:25:00.000Z",
    checks: [
      {
        id: "agents",
        label: "Coding agents",
        state: "missing",
        required: true,
        detail: "Claude is connected in boat.dev, but your boat environment hides agent logins from sandboxes.",
        fix: { text: "Turn on agent logins for it.", url: "https://boat.dev/dashboard?tab=environment" },
      },
    ],
  } as unknown as SetupStatus);
  assert.deepEqual(viaEnvironment.map((b) => b.title), [
    "Turn on agent logins in your boat.dev environment",
  ]);
  // Everything signed in: nothing waits on the owner.
  assert.deepEqual(rows(facts({})), []);
});

test("an agent can't reach Your move's actions: no new tool, and answers need a user-started turn", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  const runtime = {
    bb,
    service: env.service,
    changed() {},
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  await harness.behavior.callRpc("teamSave", { enabled: true, name: "Nora" });
  await team.prepare();
  // The Team's agent tools are the same twelve; none ships, merges or confirms.
  assert.deepEqual(
    harness.registrations.agentTools.map((tool) => tool.name).sort(),
    [...TEAM_TOOLS].sort(),
  );
  assert.ok(
    !harness.registrations.agentTools.some((tool) =>
      /move|ship|merge|confirm/i.test(tool.name),
    ),
  );
  const chief = team.engine.chief()!;
  const ask = team.engine.createAsk({
    memberId: chief.id,
    threadId: "home-chief",
    verb: "Approve",
    title: "Send the release notes",
    unblocks: "Sending the release notes",
    options: [
      {
        id: "send",
        label: "Approve",
        effect: "Send the notes. They can't be unsent.",
        tier: "confirm",
      },
    ],
    secondary: "Deny",
  });
  // A turn an agent started can't answer it, even naming it exactly.
  team.dispatch({
    thread: { id: "home-chief" },
    attempt: "start-turn",
    initiator: "agent",
    input: { text: "Approve" },
  } as unknown as Parameters<typeof team.dispatch>[0]);
  const answer = await harness.callAgentTool(
    "team_answer_card",
    {
      askId: ask.id,
      revision: ask.revision,
      option: "send",
      text: "Approve",
      quote: "Approve",
    },
    { threadId: "home-chief" },
  );
  assert.ok(typeof answer !== "string" && answer.isError);
  assert.match(JSON.stringify(answer), /user-started turn/);
  assert.equal(team.engine.store.get("ask", ask.id).state, "open");
  // The Team list an agent reads (team_board) carries no confirm token.
  const board = await harness.callAgentTool("team_board", {}, {
    threadId: "home-chief",
  });
  assert.ok(!JSON.stringify(board).includes("confirmToken"));
});

test("no agent path answers a decision row: no tool takes the owner's choice, and none reaches the lead", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  const sent: unknown[] = [];
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async (input) => {
    sent.push(input);
    return { delivery: "sent" };
  });
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  const runtime = { bb, service: env.service, changed() {} } as unknown as Runtime;
  runtime.team = createTeamRuntime(runtime);
  registerTools(runtime);
  const decision = env.store.addDecision({
    orchestratorThreadId: "home-web",
    question: "Which pricing headline should ship?",
    recommendation: "Short headline",
    options: ["Short headline", "Name every plan"],
    taskIds: [],
  });
  // Every agent tool is one Harbormaster or Team already had.
  const tools = harness.registrations.agentTools;
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...TOOL_NAMES, ...TEAM_TOOLS].sort(),
  );
  // None takes your choice: the two that name a decision are boat_resolve
  // (the lead closing its own question once you answered) and
  // team_create_ask (asking you about it as a Team ask). No accept anywhere.
  const fields = (tool: (typeof tools)[number]) =>
    Object.keys(
      (tool.inputSchema as { properties?: object } | undefined)?.properties ?? {},
    );
  assert.deepEqual(
    tools
      .filter((tool) => fields(tool).some((f) => /decision/i.test(f)))
      .map((tool) => tool.name)
      .sort(),
    ["boat_resolve", "team_create_ask"],
  );
  assert.ok(!tools.some((tool) => fields(tool).includes("accept")));
  // Team's answer tool can't take it: a decision isn't an ask.
  const viaTeam = await harness.callAgentTool(
    "team_answer_card",
    {
      askId: decision.id,
      revision: 1,
      option: "0",
      text: "Short headline",
      quote: "Short headline",
    },
    { threadId: "home-web" },
  );
  assert.ok(typeof viaTeam !== "string" && viaTeam.isError);
  // Still open, and nothing reached the lead's chat.
  assert.equal(env.store.decision(decision.id)?.status, "open");
  assert.equal(sent.length, 0);
});

test("the Team mirror never relays a second answer while one is being delivered", async (t) => {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  const sent: string[] = [];
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })),
  );
  harness.sdk.stub("threads.send", async (input) => {
    sent.push(JSON.stringify(input));
    return { delivery: "sent" };
  });
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: threadId === "home-chief" ? "proj_personal" : `proj_${threadId}`,
  }));
  const runtime = { bb, service: env.service, changed() {} } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  await harness.behavior.callRpc("teamSave", { enabled: true, name: "Nora" });
  const decision = env.store.addDecision({
    orchestratorThreadId: "home-web",
    question: "Which pricing headline should ship?",
    recommendation: "Short headline",
    options: ["Short headline", "Name every plan"],
    taskIds: [],
  });
  await team.prepare();
  const ask = team.engine.store.list("ask").find((a) => a.legacyDecisionId === decision.id)!;
  // The owner confirms the adopted ask on Today while the tray's answer is
  // being delivered (answerDecision holds the decision).
  const chosen = tapAnswer(team.engine, { askId: ask.id, revision: ask.revision, option: "0", text: "", surface: "today" }).ask;
  const token = team.engine.openConfirm(chosen.id, chosen.revision);
  tapConfirm(team.engine, chosen.id, chosen.revision, token.confirmToken);
  const release = holdDecision(decision.id)!;
  sent.length = 0;
  await team.settle();
  assert.ok(!sent.some((s) => s.includes("Which pricing headline")), "nothing relayed while held");
  assert.equal(env.store.decision(decision.id)?.status, "open");
  // The tray's answer lands; the next sync relays nothing more.
  env.store.resolveDecision(decision.id, "answered", "Go with your recommendation: Short headline");
  release();
  await team.settle();
  assert.ok(!sent.some((s) => s.includes("Which pricing headline")));
  // Today's answer never reached the lead, so it shows no receipt: the ask is
  // replaced, never "answered", and the ledger says why.
  const after = team.engine.store.list("ask").find((a) => a.id === ask.id)!;
  assert.equal(after.state, "superseded");
  assert.equal(showsReceipt(after, Date.now()), false);
  assert.ok(!team.engine.store.list("receipt").some((r) => r.id === `r_decision_${ask.id}`));
  const events = team.engine.store.db().prepare("SELECT kind, body FROM team_events WHERE assignment_id=?").all(ask.id) as { kind: string; body: string }[];
  assert.ok(events.some((e) => e.kind === "answer-not-sent" && JSON.parse(e.body).decisionId === decision.id), JSON.stringify(events));
  const free = holdDecision(decision.id);
  assert.ok(free, "let go");
  free();
});
