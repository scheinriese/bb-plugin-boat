import { strictTeamSpawn } from "./team-spawn.ts";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import {
  createTeamRuntime,
  detectWorkbench,
  isWorkbenchProvider,
} from "../src/team/runtime.ts";
import { registerTools } from "../src/tools.ts";
import { buildCli } from "../src/cli.ts";
import { fidelityHandlers } from "../src/rpc-fidelity.ts";
import type { Runtime } from "../src/runtime.ts";
import { askSchema, boundText, optionLabel, type Ask, type TeamState } from "../contract-team.ts";
import {
  projectLeadInstructions,
  CONSENT,
  GOAL_LINE,
} from "../src/team/instructions.ts";
import {
  teamTime,
  teamDue,
  answerSurface,
  receiptState,
} from "../lib/team-copy.ts";
import { tapAnswer, tapConfirm, trayRpc } from "./owner-tap.ts";
import { setEffectHoldForTests } from "../src/team/engine.ts";
// The 30-second hold before a guarded ship or merge, shortened for tests.
setEffectHoldForTests(25);

function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  const sent: { threadId: string; input: { text: string }[] }[] = [];
  harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {
      "sidebar.threadListProvider": { value: "builtin", revision: 1 },
    },
  }));
  harness.sdk.stub(
    "threads.spawn",
    strictTeamSpawn(async () => ({
      thread: { id: "home-chief" },
    })),
  );
  harness.sdk.stub("threads.send", async (input) => {
    sent.push(input as never);
    return { delivery: "sent" };
  });
  harness.sdk.stub("threads.get", async ({ threadId }) =>
    makeThreadResponse({
      id: threadId,
      projectId: threadId === "home-chief" ? "proj_personal" : "proj_web",
    }),
  );
  const runtime = {
    bb,
    service: env.service,
    changed() {},
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  return { ...env, bb, harness, runtime, team, sent, db: env.store.team.db() };
}
const isError = (result: unknown) =>
  typeof result === "object" &&
  result !== null &&
  (result as { isError?: boolean }).isError === true;

test("optionless decisions and bad records cannot break enable, Team state, sidebar or other work", async (t) => {
  const e = setup(t);
  const empty = e.store.addDecision({
    question: "What should happen next?",
    recommendation: "",
    options: [],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  const recommended = e.store.addDecision({
    question: "Which route should we choose?",
    recommendation: "Take the coastal route",
    options: [],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  let state = (await e.harness.behavior.callRpc(
    "teamState",
    null,
  )) as TeamState;
  assert.equal(
    state.asks.find((a) => a.legacyDecisionId === empty.id)?.options[0].label,
    "Answer in your own words",
  );
  assert.equal(
    state.asks.find((a) => a.legacyDecisionId === recommended.id)?.options[0]
      .label,
    "Take the coastal route",
  );
  e.store.addDecision({
    question: "q".repeat(13000),
    recommendation: "A",
    options: ["A"],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  // Simulate damaged source data and an invalid persisted Team row independently.
  e.store.addDecision({
    question: "Malformed choice",
    recommendation: "A",
    options: ["x".repeat(200)],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  e.db
    .prepare(
      "INSERT INTO tasks(id,title,brief,role,status,provider,created_at,updated_at) VALUES('t_bad','Bad date','Brief','implement','running','codex','bad date','bad date')",
    )
    .run();
  e.db
    .prepare(
      "INSERT INTO team_records(kind,id,revision,body) VALUES('ask','broken',0,'{}')",
    )
    .run();
  await e.team.prepare();
  await e.team.prepare();
  state = (await e.harness.behavior.callRpc("teamState", null)) as TeamState;
  assert.ok(
    state.incidents.some((i) => i.title.includes("could not be shown")),
  );
  assert.ok(state.asks.some((a) => a.legacyDecisionId === empty.id));
  assert.ok(e.team.engine.sidebar());
  // Full native mirroring is never part of a Workbench poll.
  e.team.prepare = async () => {
    throw new Error("Sidebar must not prepare");
  };
  assert.ok(
    (await fidelityHandlers(e.runtime).sidebarState({ version: 1 })).team,
  );
});

test("adopted Harbormaster decisions read as concise asks with their full question; asks cut by 0.3.0 are repaired while open", async (t) => {
  const e = setup(t);
  e.store.addOrchestrator("lead-chat", { id: "web", name: "Web app" });
  const stale = (title: string) =>
    `"${title}" hasn't shipped, and boat deletes its stopped sandbox in about 4 days. Ship it, or let it go?`;
  const task =
    "Fix the checkout total rounding and check every pricing layout on staging";
  const d = e.store.addDecision({
    question: stale(task),
    recommendation: "Wake its preview to look once more, then ship it or close it.",
    options: ["Ship it", "Let it go"],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const state = (await e.harness.behavior.callRpc("teamState", null)) as TeamState;
  const ask = state.asks.find((a) => a.legacyDecisionId === d.id)!;
  assert.equal(ask.title, `Ship: ${task}`, "a concise title, never cut mid-word");
  assert.equal(ask.unblocks, "boat deletes its stopped sandbox in about 4 days");
  assert.equal(ask.context, stale(task), "the full question is stored");
  assert.deepEqual(ask.options.map((o) => o.label), ["Ship it", "Let it go"]);
  assert.ok(ask.options.every((o) => !o.recommended), "a recommendation that names no option marks none");
  assert.equal(
    state.members.find((m) => m.id === ask.memberId)?.name,
    "Web app lead",
  );
  assert.equal(e.store.decision(d.id)?.question, stale(task), "the native decision is untouched");
  askSchema.parse(ask);

  // Asks adopted by 0.3.0: cut at 80 characters, with the generic placeholder.
  const legacy = (title: string, context: string | null) => {
    const decision = e.store.addDecision({
      question: stale(title),
      recommendation: "Ship it",
      options: ["Ship it", "Let it go"],
      taskIds: [],
      orchestratorThreadId: "lead-chat",
      context,
    });
    return e.team.engine.createAsk({
      memberId: ask.memberId,
      threadId: "lead-chat",
      title: stale(title).slice(0, 80),
      verb: "Decide",
      unblocks: "Continuing the project work",
      context: context ?? stale(title),
      options: ["Ship it", "Let it go"].map((label, i) => ({
        id: String(i),
        label,
        effect: `${stale(title)}\n${label}`,
        tier: "confirm",
        recommended: false,
      })),
      secondary: "Not now",
      confirmLabel: "Apply this project decision",
      legacyDecisionId: decision.id,
    });
  };
  const context = "Checking the checkout fix on staging before the sandbox expires.";
  const cut = legacy("Fix the checkout total rounding on every pricing layout", context);
  assert.match(cut.title, / bo$/, "the old row ends mid-word");
  const busy = legacy("Fix the docs search index on every page", null);
  const confirming = tapAnswer(e.team.engine, {
    askId: busy.id,
    revision: busy.revision,
    option: "0",
    text: "",
    surface: "tray",
  }).ask;
  assert.equal(confirming.state, "confirming");
  await e.team.prepare();
  const repaired = e.team.engine.store.get("ask", cut.id);
  assert.equal(
    repaired.title,
    "Ship or let go: Fix the checkout total rounding on every pricing layout",
  );
  assert.equal(repaired.unblocks, context.replace(/\.$/, ""));
  assert.equal(
    repaired.context,
    `${stale("Fix the checkout total rounding on every pricing layout")}\n\n${context}`,
  );
  assert.equal(repaired.revision, cut.revision + 1);
  assert.deepEqual(
    repaired.options,
    cut.options.map((o) => ({ ...o, recommended: o.label === "Ship it" })),
    "options and effects are unchanged; the orchestrator's recommendation is marked",
  );
  assert.equal(repaired.recommendedBecause, "", "a bare recommendation gives no reason");
  assert.equal(repaired.state, "open");
  askSchema.parse(repaired);
  assert.deepEqual(
    e.team.engine.store.get("ask", busy.id),
    confirming,
    "an ask mid-confirmation is never rewritten",
  );
  assert.equal(
    tapAnswer(e.team.engine, {
      askId: cut.id,
      revision: cut.revision,
      option: "0",
      text: "",
      surface: "tray",
    }).message,
    "This ask changed; check it again",
    "a tap on the old wording is stale",
  );
  await e.team.prepare();
  assert.equal(
    e.team.engine.store.get("ask", cut.id).revision,
    repaired.revision,
    "the repair runs once",
  );

  // The answer goes back to the lead with its own question, not the tray title.
  const chosen = tapAnswer(e.team.engine, {
    askId: ask.id,
    revision: ask.revision,
    option: "0",
    text: "",
    surface: "tray",
  }).ask;
  const { confirmToken } = e.team.engine.openConfirm(ask.id, chosen.revision);
  tapConfirm(e.team.engine, ask.id, chosen.revision, confirmToken);
  await e.team.prepare();
  await e.team.settle();
  const relay = e.sent.find((m) => m.input[0].text.includes(ask.id))!;
  assert.ok(relay.input[0].text.includes(`Question: ${JSON.stringify(stale(task))}`));
  assert.match(relay.input[0].text, /Answer: "Ship it"/);
  assert.equal(e.store.decision(d.id)?.answer, "Ship it");
});

test("a decision's long option stays whole: on its button, in its confirm and in the answer the lead gets", async (t) => {
  const e = setup(t);
  e.store.addOrchestrator("lead-chat", { id: "web", name: "Web app" });
  const long =
    "Run the Safari check with WebKit in Iris's sandbox, attach screenshots of every breakpoint and post them to the release thread";
  assert.ok(long.length > 100);
  const d = e.store.addDecision({
    question: "Where should the Safari check run?",
    recommendation: `${long}: the release is tomorrow`,
    options: [long, "Wait for the build Mac"],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  // An ask 0.3.0 adopted with the option cut at 100 characters, still open.
  const cutDecision = e.store.addDecision({
    question: "Which layout?",
    recommendation: "",
    options: [long, "One table"],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const members = e.team.engine.store.list("member");
  const lead = members.find((m) => m.homeThreadId === "lead-chat")!;
  const old = e.team.engine.store.list("ask").find((a) => a.legacyDecisionId === cutDecision.id)!;
  const cut = e.team.engine.putAsk(old, {
    options: old.options.map((o) => ({ ...o, fullLabel: null, label: o.id === "0" ? boundText(long, 100) : o.label })),
  });
  assert.equal(optionLabel(cut.options[0]), boundText(long, 100), "as 0.3.0 left it");
  await e.team.prepare();
  const repaired = e.team.engine.store.get("ask", cut.id);
  assert.equal(optionLabel(repaired.options[0]), long, "the whole option is back");
  assert.ok(repaired.options[0].label.length <= 100, "0.3.0 still reads its copy");

  const ask = e.team.engine.store.list("ask").find((a) => a.legacyDecisionId === d.id)!;
  assert.equal(optionLabel(ask.options[0]), long);
  assert.ok(ask.options[0].label.length <= 100);
  assert.equal(ask.options[0].recommended, true);
  assert.equal(ask.recommendedBecause, "the release is tomorrow");
  askSchema.parse(ask);
  assert.ok(ask.options[0].effect.endsWith(`\n${long}`), "the confirm restates the whole option");
  assert.equal(lead.id, ask.memberId);
  const chosen = tapAnswer(e.team.engine, { askId: ask.id, revision: ask.revision, option: "0", text: "", surface: "tray" }).ask;
  const { confirmToken } = e.team.engine.openConfirm(ask.id, chosen.revision);
  tapConfirm(e.team.engine, ask.id, chosen.revision, confirmToken);
  await e.team.prepare();
  await e.team.settle();
  const relay = e.sent.find((m) => m.input[0].text.includes(ask.id))!;
  assert.ok(relay.input[0].text.includes(`Answer: ${JSON.stringify(long)}`), "the lead gets the whole option");
  assert.equal(e.store.decision(d.id)?.answer, long, "and so does the decision");
});

test("Team decision answers are durably queued once and relayed with provenance; uncertain sends are visible", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const d = e.store.addDecision({
    question: "Choose a direction",
    recommendation: "North",
    options: ["North"],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.team.prepare();
  const ask = e.team.engine.store
    .list("ask")
    .find((a) => a.legacyDecisionId === d.id)!;
  const pending = (await trayRpc((method: string, input: unknown) => e.harness.behavior.callRpc(method, input), e.team)("answerAsk", {
    askId: ask.id,
    revision: ask.revision,
    option: "0",
    text: "Go north",
    surface: "today",
  })) as { ask: Ask };
  const token = (await e.harness.behavior.callRpc("openAskConfirm", {
    askId: ask.id,
    revision: pending.ask.revision,
  })) as { confirmToken: string };
  await trayRpc((method: string, input: unknown) => e.harness.behavior.callRpc(method, input), e.team)("confirmAsk", {
    askId: ask.id,
    revision: pending.ask.revision,
    confirmToken: token.confirmToken,
  });
  assert.equal(e.store.decision(d.id)?.answer, "Go north");
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].threadId, "lead-chat");
  assert.match(e.sent[0].input[0].text, /Go north/);
  // Through the tray's UI handlers: the relay says so, in plain words.
  assert.match(e.sent[0].input[0].text, /Provenance: Confirmed in bb/);
  assert.doesNotMatch(e.sent[0].input[0].text, /unverified/);
  assert.ok(e.sent[0].input[0].text.includes(CONSENT));
  await e.team.settle();
  assert.equal(e.sent.length, 1);
  const second = e.store.addDecision({
    question: "Choose again",
    recommendation: "South",
    options: [],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.team.prepare();
  const k = e.team.engine.store
    .list("ask")
    .find((a) => a.legacyDecisionId === second.id)!;
  const chosen = e.team.engine.answer(
    {
      askId: k.id,
      revision: k.revision,
      option: "0",
      text: "South please",
      surface: "tool",
    },
    "typed reply",
  ).ask;
  const ct = e.team.engine.openConfirm(chosen.id, chosen.revision);
  tapConfirm(e.team.engine, chosen.id, chosen.revision, ct.confirmToken);
  e.harness.sdk.stub("threads.send", async () => {
    throw new Error("connection lost");
  });
  await e.team.settle();
  const receipt = e.team.engine.store
    .list("receipt")
    .find((r) => r.text.includes("South please"));
  assert.equal(receipt?.state, "uncertain");
  assert.match(receipt!.text, /Provenance: Typed reply, confirmed in bb\./);
  assert.ok(e.team.engine.store.list("incident").length);
});

test("native needs-you, resolve and CLI withdraw keep working with Team on and off", async (t) => {
  const e = setup(t);
  registerTools(e.runtime);
  e.bb.cli.register(buildCli(e.runtime));
  for (const enabled of [true, false]) {
    await e.harness.behavior.callRpc("teamSave", { enabled });
    const result = await e.harness.callAgentTool(
      "boat_needs_you",
      { question: "Which route should we take?", recommendation: "North" },
      { threadId: "lead-chat" },
    );
    assert.ok(!isError(result));
    const d = e.store.decisions({ statuses: ["open"] })[0];
    await e.team.prepare();
    const ask = e.team.engine.store
      .list("ask")
      .find((a) => a.legacyDecisionId === d.id);
    if (ask) {
      const pending = tapAnswer(e.team.engine, {
        askId: ask.id,
        revision: ask.revision,
        option: "0",
        text: "",
        surface: "today",
      }).ask;
      e.team.engine.openConfirm(pending.id, pending.revision);
    }
    const resolved = await e.harness.callAgentTool(
      "boat_resolve",
      { decision_id: d.id, answer: "North" },
      { threadId: "lead-chat" },
    );
    assert.ok(!isError(resolved));
    assert.equal(e.store.decision(d.id)?.status, "answered");
    if (ask) {
      assert.equal(e.team.engine.store.get("ask", ask.id).state, "superseded");
      assert.equal(
        (
          e.db
            .prepare(
              "SELECT count(*) AS n FROM team_confirm_tokens WHERE ask_id=?",
            )
            .get(ask.id) as { n: number }
        ).n,
        0,
      );
    }
    const withdraw = e.store.addDecision({
      question: "No longer needed?",
      recommendation: "Cancel",
      options: [],
      taskIds: [],
      orchestratorThreadId: "lead-chat",
    });
    await e.team.prepare();
    const cli = await e.harness.runCli([
      "decision",
      "resolve",
      withdraw.id,
      "--withdrawn",
      "--json",
    ]);
    assert.equal(cli.exitCode, 0);
    assert.equal(e.store.decision(withdraw.id)?.status, "withdrawn");
    const mirrored = e.team.engine.store
      .list("ask")
      .find((a) => a.legacyDecisionId === withdraw.id);
    if (mirrored) assert.equal(mirrored.state, "superseded");
  }
});

test("800-task steady-state mirroring lists each kind once, writes no unchanged tasks and costs less than the first sync", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const insert = e.db.prepare(
    "INSERT INTO tasks(id,title,brief,role,status,provider,created_at,updated_at) VALUES(?,?,?,'implement','running','codex','2026-11-26T08:00:00Z','2026-11-26T08:00:00Z')",
  );
  for (let i = 0; i < 800; i++) insert.run(`t_perf${i}`, `Task ${i}`, "Brief");
  // The first sync writes a projection for each task; the steady state only reads them.
  const firstStart = performance.now();
  await e.team.prepare();
  const first = performance.now() - firstStart;
  const events = e.db
    .prepare("SELECT count(*) AS n FROM team_events")
    .get() as { n: number };
  const calls = new Map<string, number>();
  const list = e.team.engine.store.list.bind(e.team.engine.store);
  e.team.engine.store.list = (kind) => {
    calls.set(kind, (calls.get(kind) ?? 0) + 1);
    return list(kind);
  };
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    calls.clear();
    const start = performance.now();
    await e.team.prepare();
    samples.push(performance.now() - start);
    assert.equal(calls.get("member"), 1);
    assert.equal(calls.get("assignment"), 1);
    assert.equal(calls.get("ask"), 1);
  }
  t.diagnostic(
    `800 tasks, first sync ${first.toFixed(1)} ms, steady-state ms: ${samples.map((n) => n.toFixed(1)).join(", ")}`,
  );
  // An order, not a wall-clock budget (machines and their load differ): the
  // reads above are what bounds the steady state, and its best run costs less
  // than the sync that wrote all 800 projections.
  assert.ok(
    Math.min(...samples) < first,
    `Steady-state took ${Math.min(...samples).toFixed(1)} ms, the first sync ${first.toFixed(1)} ms`,
  );
  assert.equal(
    (
      e.db.prepare("SELECT count(*) AS n FROM team_events").get() as {
        n: number;
      }
    ).n,
    events.n,
  );
  e.db
    .prepare(
      "UPDATE tasks SET updated_at='2026-11-26T09:00:00Z' WHERE id='t_perf0'",
    )
    .run();
  await e.team.prepare();
  assert.equal(
    (
      e.db.prepare("SELECT count(*) AS n FROM team_events").get() as {
        n: number;
      }
    ).n,
    events.n + 1,
  );
});

test("typed answers require a current user initiator, no sender, the right thread and a quote in the latest message", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  e.store.addOrchestrator("lead-chat", { id: "web", name: "Web" });
  e.store.addOrchestrator("other-chat", { id: "docs", name: "Docs" });
  e.harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: `proj_${threadId}`,
  }));
  e.team.engine.syncLead({
    threadId: "lead-chat",
    projectId: "web",
    bbProjectId: "proj_web",
    projectName: "Web",
  });
  e.team.engine.syncLead({
    threadId: "other-chat",
    projectId: "docs",
    bbProjectId: "proj_docs",
    projectName: "Docs",
  });
  const chief = e.team.engine.chief()!;
  const k = e.team.engine.createAsk({
    memberId: chief.id,
    threadId: "lead-chat",
    title: "Continue the work?",
    verb: "Decide",
    unblocks: "Continuing",
    options: [
      { id: "yes", label: "Continue", effect: "Continue", tier: "contained" },
    ],
    secondary: "Not now",
  });
  let latest = "Yes, continue";
  e.harness.sdk.stub("threads.conversationOutline", async () => ({
    items: [{ preview: "An earlier yes" }, { preview: latest }],
  }));
  const args = {
    askId: k.id,
    revision: k.revision,
    option: "yes",
    text: "Yes",
    quote: "Yes, continue",
  };
  const dispatch = (
    threadId: string,
    initiator: "user" | "agent" | "mixed" = "user",
    senderThreadId: string | null = null,
  ) =>
    e.team.dispatch(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: threadId }),
        initiator,
        senderThreadId,
        input: { text: "Yes, continue", blocks: [] },
      }),
    );
  for (const [thread, initiator, sender] of [
    ["lead-chat", "agent", null],
    ["lead-chat", "mixed", null],
    ["lead-chat", "user", "remote-thread"],
    ["other-chat", "user", null],
  ] as const) {
    dispatch(thread, initiator, sender);
    assert.ok(
      isError(
        await e.harness.callAgentTool("team_answer_card", args, {
          threadId: thread,
        }),
      ),
    );
    assert.equal(e.team.engine.store.get("ask", k.id).state, "open");
  }
  await assert.rejects(() =>
    e.harness.callAgentTool(
      "team_answer_card",
      { ...args, quote: undefined },
      { threadId: "lead-chat" },
    ),
  );
  dispatch("lead-chat");
  assert.ok(
    isError(
      await e.harness.callAgentTool(
        "team_answer_card",
        { ...args, quote: "Not in the message" },
        { threadId: "lead-chat" },
      ),
    ),
  );
  latest = "Unrelated new message";
  assert.ok(
    isError(
      await e.harness.callAgentTool("team_answer_card", args, {
        threadId: "lead-chat",
      }),
    ),
  );
  latest = "Yes, continue";
  dispatch("home-chief");
  assert.ok(
    !isError(
      await e.harness.callAgentTool("team_answer_card", args, {
        threadId: "home-chief",
      }),
    ),
  );
  assert.equal(
    e.team.engine.store.get("ask", k.id).answer?.provenance,
    "typed reply",
  );
});

test("Workbench selection checks the plugin id, not unrelated preferences or a partial match", () => {
  // bb stores pluginId/registrationId; Workbench's plugin id is workbench-sidebar.
  assert.ok(isWorkbenchProvider("workbench-sidebar/thread-list"));
  assert.ok(isWorkbenchProvider("workbench-sidebar"));
  assert.ok(isWorkbenchProvider("workbench"));
  assert.ok(isWorkbenchProvider("workbench:threads"));
  assert.ok(isWorkbenchProvider("workbench/threads"));
  for (const input of [
    "not-workbench",
    "other/workbench",
    "workbench-copy/threads",
    "workbench-copy:threads",
    "builtin",
    "thread-list/thread-list",
    "__automatic__",
    "workbench-sidebar-copy/thread-list",
    null,
    { theme: "workbench" },
  ])
    assert.equal(isWorkbenchProvider(input), false);
});

test("the native nav count steps aside whenever Workbench draws the thread list, including bb's automatic default", async () => {
  const host = (value: unknown, plugins: unknown) => {
    const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
    harness.sdk.stub("system.uiPreferences.list", async () =>
      value === "fail"
        ? Promise.reject(new Error("unavailable"))
        : {
            preferences:
              value === undefined
                ? {}
                : { "sidebar.threadListProvider": { value, revision: 1 } },
          },
    );
    harness.sdk.stub("plugins.list", async () =>
      plugins === "fail"
        ? Promise.reject(new Error("unavailable"))
        : { plugins },
    );
    return bb as unknown as Parameters<typeof detectWorkbench>[0];
  };
  const workbench = (enabled: boolean) => [
    { id: "boat", enabled: true, app: { hasApp: true } },
    { id: "workbench-sidebar", enabled, app: { hasApp: true } },
  ];
  // An explicit choice decides, whatever is installed.
  assert.equal(await detectWorkbench(host("workbench-sidebar/thread-list", [])), true);
  assert.equal(await detectWorkbench(host("thread-list/thread-list", workbench(true))), false);
  // bb's default: the first installed thread list, so an enabled Workbench is the list.
  assert.equal(await detectWorkbench(host("__automatic__", workbench(true))), true);
  assert.equal(await detectWorkbench(host(undefined, workbench(true))), true);
  assert.equal(await detectWorkbench(host("__automatic__", workbench(false))), false);
  assert.equal(await detectWorkbench(host("__automatic__", [])), false);
  // A cold start with unreadable plugin state keeps the native count rather than hiding the only one.
  assert.equal(await detectWorkbench(host("__automatic__", "fail")), false);
  assert.equal(await detectWorkbench(host("fail", workbench(true))), true);
  // After a successful read, a failed one keeps the owner it observed.
  assert.equal(await detectWorkbench(host("__automatic__", "fail"), true), true);
  assert.equal(await detectWorkbench(host("fail", workbench(true)), false), false);
  assert.equal(await detectWorkbench(host("fail", []), true), true);
  // A read that succeeds always decides, whatever was seen before.
  assert.equal(await detectWorkbench(host("__automatic__", []), true), false);
  assert.equal(await detectWorkbench(host("__automatic__", workbench(true)), false), true);
  // The runtime passes back only owners from reads that all succeeded.
  const observed = async (value: unknown, plugins: unknown, last: boolean | null) => {
    const seen: boolean[] = [];
    const owner = await detectWorkbench(host(value, plugins), last, (w) => seen.push(w));
    return { owner, seen };
  };
  assert.deepEqual(await observed("__automatic__", workbench(true), null), { owner: true, seen: [true] });
  assert.deepEqual(await observed("thread-list/thread-list", "fail", true), { owner: false, seen: [false] });
  assert.deepEqual(await observed("__automatic__", [], true), { owner: false, seen: [false] });
  assert.deepEqual(await observed("__automatic__", "fail", true), { owner: true, seen: [] });
  assert.deepEqual(await observed("fail", workbench(true), null), { owner: true, seen: [] });
  assert.deepEqual(await observed("fail", [], false), { owner: false, seen: [] });
});

test("a transient plugin-list failure keeps Workbench as the count owner instead of doubling the count", async (t) => {
  const e = setup(t);
  let preferences: "automatic" | "fail" = "automatic";
  let plugins: "workbench" | "none" | "fail" = "workbench";
  e.harness.sdk.stub("system.uiPreferences.list", async () => {
    if (preferences === "fail") throw new Error("unavailable");
    return {
      preferences: {
        "sidebar.threadListProvider": { value: "__automatic__", revision: 1 },
      },
    };
  });
  e.harness.sdk.stub("plugins.list", async () => {
    if (plugins === "fail") throw new Error("unavailable");
    return {
      plugins:
        plugins === "workbench"
          ? [{ id: "workbench-sidebar", enabled: true, app: { hasApp: true } }]
          : [],
    };
  });
  const owner = async () =>
    ((await e.harness.behavior.callRpc("teamState", null)) as TeamState)
      .workbench;
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  assert.equal(e.team.workbench, true);
  assert.equal(await owner(), true, "Workbench's tile owns the count");
  plugins = "fail";
  await e.team.prepare();
  assert.equal(e.team.workbench, true, "a failed plugin list keeps Workbench");
  assert.equal(await owner(), true, "so the native badge stays hidden");
  preferences = "fail";
  plugins = "none";
  await e.team.prepare();
  assert.equal(e.team.workbench, true, "an unreadable preference keeps it too");
  preferences = "automatic";
  await e.team.prepare();
  assert.equal(e.team.workbench, false, "a successful read hands the count back");
  plugins = "fail";
  await e.team.prepare();
  assert.equal(e.team.workbench, false, "and that owner survives a failure too");
});

test("a cold start with no successful read keeps the native count", async (t) => {
  const e = setup(t);
  e.harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {
      "sidebar.threadListProvider": { value: "__automatic__", revision: 1 },
    },
  }));
  e.harness.sdk.stub("plugins.list", async () => {
    throw new Error("unavailable");
  });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  assert.equal(e.team.workbench, false);
});

test("idle reports cannot escape the event listener, including after disabling Team", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const a = e.team.engine.assign(
    {
      assignee: e.team.engine.chief()!.id,
      mode: "consult",
      title: "Check",
      brief: "Check",
      doneWhen: "",
      parentId: null,
      dedupeKey: null,
      wallHours: 12,
    },
    "user",
    "home-chief",
  );
  e.team.engine.start(a.id, a.assignee);
  const report = `=== RESULT ===\nASSIGNMENT: ${a.id}\nSTATUS: done\nSUMMARY: Checked\nDELIVERED: Answer\nEVIDENCE: Probe passed\nFILES: none\nOPEN QUESTIONS: none\n=== END RESULT ===`;
  e.team.engine.report = () => {
    throw new Error("Open ask prevents reporting");
  };
  const result = await e.harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: "home-chief" }),
    lastAssistantText: report,
  });
  assert.deepEqual(result.errors, []);
  assert.ok(e.team.engine.store.list("incident").length);
  await e.harness.behavior.callRpc("teamSave", { enabled: false });
  const disabled = await e.harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: "home-chief" }),
    lastAssistantText: report,
  });
  assert.deepEqual(disabled.errors, []);
});

test("copy uses 24-hour times and human labels; oversized instructions fall back with consent", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const chief = e.team.engine.chief()!;
  assert.match(teamTime("2026-11-26T16:05:00"), /^16:05$/);
  assert.ok(!teamDue("2026-11-26T16:05:00").includes("PM"));
  assert.equal(answerSurface("tray"), "the ask tray");
  assert.equal(receiptState.accepted, "Delivered to bb");
  const instructions = projectLeadInstructions({
    member: chief,
    chief,
    project: null,
    tasksBeforeAsking: 0,
    goal: true,
    rules: "## Always include\n" + "x".repeat(351),
  });
  assert.ok(instructions.length <= 4046);
  assert.ok(instructions.includes(CONSENT));
  assert.ok(instructions.includes(GOAL_LINE));
});

test("sidebar DTO is versioned, capped and reports real truncation without losing the chief or global count", async (t) => {
  const { teamSidebarSchema, TEAM_SIDEBAR_LIMITS } = await import(
    "../contract-team.ts"
  );
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const chief = e.team.engine.chief()!;
  for (let i = 0; i < 202; i++)
    for (const kind of ["specialist", "project-lead"] as const)
      e.team.engine.store.put("member", {
        ...chief,
        id: `m_${kind}${i}`,
        name: "Member",
        kind,
        homeThreadId: `home-${kind}${i}`,
      });
  const base = e.team.engine.assign(
    {
      assignee: chief.id,
      mode: "consult",
      title: "Check",
      brief: "Check",
      doneWhen: "",
      parentId: null,
      dedupeKey: null,
      wallHours: 12,
    },
    "user",
    "home-chief",
  );
  for (let i = 0; i < 101; i++)
    e.team.engine.store.put("assignment", {
      ...base,
      id: `a_background${i}`,
      rootId: `a_background${i}`,
      threadId: `background-${i}`,
    });
  e.team.engine.createAsk({
    memberId: chief.id,
    title: "Choose a route",
    verb: "Decide",
    unblocks: "Moving forward",
    options: [{ id: "a", label: "A", effect: "Choose A", tier: "contained" }],
    secondary: "Not now",
  });
  const dto = teamSidebarSchema.parse(e.team.engine.sidebar());
  assert.equal(dto.version, 1);
  assert.equal(dto.lead?.memberId, chief.id);
  assert.equal(dto.members.length, TEAM_SIDEBAR_LIMITS.members);
  assert.equal(dto.projects.length, TEAM_SIDEBAR_LIMITS.projects);
  assert.equal(dto.hideFromSections.length, TEAM_SIDEBAR_LIMITS.hidden);
  assert.equal(
    dto.lead?.backgroundThreadIds.length,
    TEAM_SIDEBAR_LIMITS.backgroundThreads,
  );
  assert.equal(dto.truncated, true);
  assert.equal(dto.yourMove.count, 1);
  assert.ok(!teamSidebarSchema.safeParse({ ...dto, version: 2 }).success);
  assert.ok(
    !teamSidebarSchema.safeParse({
      ...dto,
      members: [...dto.members, dto.members[0]],
    }).success,
  );
});

test("empty free-text decisions require a real answer and preserve it in the relay", async (t) => {
  const e = setup(t);
  const d = e.store.addDecision({
    question: "What should happen?",
    recommendation: "",
    options: [],
    taskIds: [],
    orchestratorThreadId: "lead-chat",
  });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const ask = e.team.engine.store.list("ask")[0];
  assert.equal(ask.options[0].id, "free-text");
  await assert.rejects(
    () =>
      trayRpc((method: string, input: unknown) => e.harness.behavior.callRpc(method, input), e.team)("answerAsk", {
        askId: ask.id,
        revision: ask.revision,
        option: "free-text",
        text: "",
        surface: "today",
      }),
    /Write an answer/,
  );
  const choice = (await trayRpc((method: string, input: unknown) => e.harness.behavior.callRpc(method, input), e.team)("answerAsk", {
    askId: ask.id,
    revision: ask.revision,
    option: "free-text",
    text: "Take a break",
    surface: "today",
  })) as { ask: Ask };
  const ct = e.team.engine.openConfirm(ask.id, choice.ask.revision);
  await trayRpc((method: string, input: unknown) => e.harness.behavior.callRpc(method, input), e.team)("confirmAsk", {
    askId: ask.id,
    revision: choice.ask.revision,
    confirmToken: ct.confirmToken,
  });
  assert.equal(e.store.decision(d.id)?.answer, "Take a break");
  assert.match(e.sent[0].input[0].text, /Take a break/);
});

test("live history migration keeps eight real decisions counted, groups 49 old reviews and exposes only current project leads in their bb projects", async (t) => {
  const e = setup(t);
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  const chief = e.team.engine.chief()!;
  // Upgrade an install without a cutoff. The first home event predates this deployment.
  e.team.engine.saveMember(chief, {
    projectId: "personal",
    createdAt: "2026-11-20T00:00:00Z",
  });
  e.db
    .prepare(
      "UPDATE team_events SET at='2026-11-26T08:00:00Z' WHERE kind='home-moved'",
    )
    .run();
  e.db.prepare("DELETE FROM team_settings WHERE id='enabledAt'").run();
  const threadProjects = new Map<string, string>();
  const oldMembers = new Map<string, string>();
  for (const [projectId, name, count, bbProjectId] of [
    ["portfolio", "Portfolio", 5, "proj_portfolio"],
    ["boat-plugin", "Boat plugin", 2, "proj_boat"],
  ] as const) {
    for (let i = 0; i < count; i++) {
      const threadId = `${projectId}-${i}`;
      e.store.addOrchestrator(threadId, { id: projectId, name });
      e.db
        .prepare("UPDATE orchestrators SET created_at=? WHERE thread_id=?")
        .run(`2026-11-25T0${i}:00:00Z`, threadId);
      threadProjects.set(threadId, bbProjectId);
      let lead = e.team.engine.syncLead({
        threadId,
        projectId,
        projectName: name,
        bbProjectId,
      });
      lead = e.team.engine.saveMember(lead, { projectId }); // the old slug/BB-id bug
      oldMembers.set(threadId, lead.id);
    }
  }
  e.store.addOrchestrator("release-operator");
  const operator = e.team.engine.syncLead({
    threadId: "release-operator",
    projectId: null,
    bbProjectId: "proj_personal",
    projectName: "Release operator",
  });
  e.harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: threadProjects.get(threadId),
    archivedAt: threadId === "portfolio-4" ? 1 : null,
    deletedAt: threadId === "portfolio-1" ? 1 : null,
  }));
  const base = e.team.engine.assign(
    {
      assignee: oldMembers.get("portfolio-0")!,
      mode: "consult",
      title: "Open work",
      brief: "Keep following up",
      doneWhen: "",
      parentId: null,
      dedupeKey: null,
      wallHours: 12,
    },
    "user",
    "home-chief",
  );
  const taskInsert = e.db.prepare(
    "INSERT INTO tasks(id,title,brief,role,status,provider,created_at,updated_at,ready_at,delivery,pr_url,thread_id,orchestrator_thread_id,boat_project) VALUES(?,?,?,'implement',?,'codex',?,?,?,?,?,?,?,?)",
  );
  for (let i = 0; i < 365; i++) {
    const oldReady = i < 49;
    const running = i === 364;
    const id = `t_history${i}`;
    taskInsert.run(
      id,
      `Historical work ${i}`,
      "Brief",
      oldReady ? "idle" : running ? "running" : "done",
      "2026-11-24T00:00:00Z",
      "2026-11-25T00:00:00Z",
      oldReady ? "2026-11-25T12:00:00Z" : null,
      "pr",
      "https://github.com/acme/web/pull/1",
      `task-chat-${i}`,
      "portfolio-0",
      "portfolio",
    );
    const nativeId = `a_nativehistory${i}`;
    e.team.engine.store.put("assignment", {
      ...base,
      id: nativeId,
      rootId: nativeId,
      taskIds: [id],
      status: oldReady ? "needs-user" : running ? "running" : "closed",
      outcome: oldReady || running ? null : "partial",
      updatedAt: "2026-11-25T00:00:00Z",
    });
    if (oldReady)
      e.team.engine.createAsk({
        memberId: base.assignee,
        assignmentId: nativeId,
        taskId: id,
        threadId: `task-chat-${i}`,
        title: "Review historical work",
        verb: "Review",
        unblocks: "Shipping",
        secondary: "Send back",
        options: [
          {
            id: "merge",
            label: "Merge",
            effect: "Merge the pull request",
            tier: "confirm",
          },
        ],
      });
  }
  for (let i = 0; i < 8; i++) {
    const decision = e.store.addDecision({
      question: `Real open question ${i}`,
      recommendation: "Continue",
      options: ["Continue"],
      taskIds: [],
      orchestratorThreadId: "portfolio-0",
    });
    e.team.engine.createAsk({
      memberId: base.assignee,
      legacyDecisionId: decision.id,
      threadId: "portfolio-0",
      title: decision.question,
      verb: "Decide",
      unblocks: "Continuing",
      secondary: "Not now",
      options: [
        { id: "0", label: "Continue", effect: "Continue", tier: "confirm" },
      ],
    });
  }
  e.db.prepare("UPDATE decisions SET created_at='2026-11-25T00:00:00Z'").run();
  assert.equal(e.team.engine.sidebar()?.yourMove.count, 57);
  const staleReview = e.team.engine.store
    .list("ask")
    .find((a) => a.taskId === "t_history0")!;
  const confirming = tapAnswer(e.team.engine, {
    askId: staleReview.id,
    revision: staleReview.revision,
    option: "merge",
    text: "",
    surface: "today",
  }).ask;
  // A token persisted by an older Team build cannot authorize a merge.
  const token = "historical-team-token";
  const { createHash } = await import("node:crypto");
  e.db.prepare("INSERT INTO team_confirm_tokens VALUES(?,?,?,?)").run(
    confirming.id, confirming.revision,
    createHash("sha256").update(token).digest("hex"), "2026-11-26T08:02:00.000Z",
  );
  await e.team.prepare();
  const state = e.team.engine.state();
  const dto = e.team.engine.sidebar()!;
  assert.equal(state.enabledAt, "2026-11-26T08:00:00.000Z");
  assert.equal(state.beforeTeam.length, 49);
  assert.equal(state.beforeTeam[0].threadId, "task-chat-0");
  assert.equal(dto.yourMove.count, 8);
  assert.throws(
    () => tapConfirm(e.team.engine, confirming.id, confirming.revision, token),
    /merge confirmation/,
  );
  assert.equal(state.asks.filter((a) => a.state === "superseded").length, 49);
  assert.equal(state.assignments.length, 2); // one real assignment plus one open native task
  assert.ok(!state.assignments.some((a) => a.status === "needs-user"));
  assert.equal(
    state.members.filter((m) => m.kind === "project-lead").length,
    2,
  );
  assert.equal(
    state.members.find((m) => m.kind === "lead")?.projectId,
    "proj_personal",
  );
  assert.deepEqual(
    dto.projects
      .map((p) => [p.orchestratorProjectId, p.bbProjectId, p.leadThreadId])
      .sort(),
    [
      ["boat-plugin", "proj_boat", "boat-plugin-1"],
      ["portfolio", "proj_portfolio", "portfolio-3"],
    ],
  );
  assert.deepEqual(
    dto.members
      .map((m) => [m.threadId, m.bbProjectId, m.orchestratorProjectId])
      .sort(),
    [
      ["boat-plugin-1", "proj_boat", "boat-plugin"],
      ["portfolio-3", "proj_portfolio", "portfolio"],
    ],
  );
  for (const thread of [
    "portfolio-0",
    "portfolio-4",
    "boat-plugin-0",
    "release-operator",
  ]) {
    assert.equal(e.team.engine.memberForThread(thread), undefined);
    assert.equal(e.team.configure(thread, {}, 4096), null);
  }
  assert.equal(
    e.team.engine.store.get("member", operator.id).status,
    "archived",
  );
  assert.equal(
    e.team.engine.store.get("assignment", base.id).assignee,
    oldMembers.get("portfolio-3"),
  );
  assert.ok(
    state.asks
      .filter((a) => a.legacyDecisionId)
      .every((a) => a.memberId === oldMembers.get("portfolio-3")),
  );
  assert.equal(e.store.orchestrators().length, 8); // native registrations are untouched
  const directory = await e.harness.callAgentTool(
    "team_directory",
    {},
    { threadId: "home-chief" },
  );
  assert.ok(!JSON.stringify(directory).includes('"status":"archived"'));
  const eventCount = () =>
    (
      e.db.prepare("SELECT count(*) AS n FROM team_events").get() as {
        n: number;
      }
    ).n;
  const settled = eventCount();
  await e.team.prepare();
  assert.equal(eventCount(), settled);
  // The original cutoff survives a reload and an explicit off/on.
  const secondHost = createFakePluginHost({ pluginId: "boat" });
  t.after(() => secondHost.harness.lifecycle.dispose());
  secondHost.harness.sdk.stub("system.uiPreferences.list", async () => ({
    preferences: {},
  }));
  secondHost.harness.sdk.stub("threads.get", async ({ threadId }) => ({
    id: threadId,
    projectId: threadProjects.get(threadId),
    archivedAt: threadId === "portfolio-4" ? 1 : null,
  }));
  const reloaded = createTeamRuntime({ ...e.runtime, bb: secondHost.bb });
  await reloaded.prepare();
  assert.equal(reloaded.engine.state().enabledAt, state.enabledAt);
  assert.equal(reloaded.engine.sidebar()?.yourMove.count, 8);
  await secondHost.harness.behavior.callRpc("teamSave", { enabled: false });
  await secondHost.harness.behavior.callRpc("teamSave", { enabled: true });
  assert.equal(reloaded.engine.state().enabledAt, state.enabledAt);
  // A newly ready task counts, even if the task itself predates Team.
  e.store.update("t_history364", {
    status: "idle",
    readyAt: new Date().toISOString(),
    prUrl: "https://github.com/acme/web/pull/2",
  });
  await reloaded.prepare();
  assert.equal(reloaded.engine.sidebar()?.yourMove.count, 9);
  // Resuming an old ready task removes it from the group and restores its projection.
  e.store.update("t_history0", { readyAt: null, status: "running" });
  await reloaded.prepare();
  assert.equal(reloaded.engine.state().beforeTeam.length, 48);
  assert.equal(
    reloaded.engine.store.get("assignment", "a_nativehistory0").hiddenFromTeam,
    false,
  );
  assert.equal(
    reloaded.engine.store.get("assignment", "a_nativehistory0").status,
    "running",
  );
  assert.equal(reloaded.engine.sidebar()?.yourMove.count, 9);
  threadProjects.set("portfolio-3", "proj_portfolio_moved");
  await reloaded.prepare();
  assert.equal(
    reloaded.engine
      .sidebar()
      ?.projects.find((p) => p.orchestratorProjectId === "portfolio")
      ?.bbProjectId,
    "proj_portfolio_moved",
  );
  e.store.update("t_history49", { updatedAt: new Date().toISOString() });
  await reloaded.prepare();
  assert.equal(
    reloaded.engine.store.get("assignment", "a_nativehistory49").hiddenFromTeam,
    false,
  );
  assert.equal(
    reloaded.engine.store.get("assignment", "a_nativehistory49").status,
    "closed",
  );
});
