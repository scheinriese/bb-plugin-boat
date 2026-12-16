// The open-assignment cap counts real Team work only: Harbormaster task
// mirrors (a_native…) and notifications never take a requester's slot, and a
// refusal names what holds the cap. A mirror belongs to the member whose chat
// runs its task, and a task shipped since its last turn stops being open work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService, memoryStore } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { OPEN_ASSIGNMENT_CAP, TeamEngine } from "../src/team/engine.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import type { Runtime } from "../src/runtime.ts";
import type { Task } from "../src/store.ts";
import { assignmentInputSchema, type Assignment } from "../contract-team.ts";

function setup() {
  const store = memoryStore();
  let now = new Date("2026-12-16T09:00:00Z");
  const engine = new TeamEngine(store.team, () => {}, () => now);
  const chief = engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  return { engine, chief, lead, clock: (at: string) => void (now = new Date(at)) };
}

const work = (assignee: string, title: string, mode: "work" | "consult" | "notify" = "work") =>
  assignmentInputSchema.parse({ assignee, mode, title, brief: `Brief: ${title}`, doneWhen: mode === "work" ? "Tests pass" : "" });

/** A Harbormaster task's mirror as builds before this fix stored it: on the chief. */
function legacyMirror(engine: TeamEngine, base: Assignment, i: number, status: Assignment["status"]) {
  const id = `a_nativeweb${i}`;
  return engine.store.put("assignment", { ...base, id, rootId: id, taskIds: [`t_web${i}`], status, outcome: null });
}

test("Harbormaster task mirrors never take the chief's slots", () => {
  const { engine, chief, lead } = setup();
  const first = engine.assign(work(lead.id, "Checkout rounding"), chief.id, "home-chief");
  // The incident: 18 of 19 open "chief" assignments were mirrors of a lead's
  // cloud tasks, answered (needs-user) or waiting, none closed.
  for (let i = 0; i < 18; i++) legacyMirror(engine, first, i, i % 2 ? "needs-user" : "waiting");
  assert.equal(engine.store.list("assignment").filter((a) => a.requester === chief.id && a.status !== "closed").length, 19);
  for (let i = 1; i < OPEN_ASSIGNMENT_CAP; i++) engine.assign(work(lead.id, `Real work ${i}`), chief.id, "home-chief");
  // 16 real ones: the cap is reached by real work only.
  assert.throws(() => engine.assign(work(lead.id, "One too many"), chief.id, "home-chief"), /^Error: policy: too many open assignments: 16 open/);
});

test("a notification is never refused by the cap and never counts toward it", () => {
  const { engine, chief, lead } = setup();
  const real = Array.from({ length: OPEN_ASSIGNMENT_CAP }, (_, i) => engine.assign(work(lead.id, `Real work ${i}`), chief.id, "home-chief"));
  assert.throws(() => engine.assign(work(lead.id, "Consult too"), chief.id, "home-chief"), /too many open assignments/);
  assert.throws(() => engine.assign(work(lead.id, "Consult too", "consult"), chief.id, "home-chief"), /too many open assignments/);
  // At the cap, notifications still go out, as many as needed.
  const notes = Array.from({ length: 3 }, (_, i) => engine.assign(work(lead.id, `Heads up ${i}`, "notify"), chief.id, "home-chief"));
  assert.ok(notes.every((n) => n.mode === "notify" && n.status === "queued"));
  // Queued notifications hold no slot: closing one real piece of work frees exactly one.
  engine.start(real[0].id, lead.id);
  engine.report(real[0].id, lead.id, { status: "done", summary: "Fixed", delivered: "PR", evidence: "CI green" });
  engine.assign(work(lead.id, "Next real work"), chief.id, "home-chief");
  assert.throws(() => engine.assign(work(lead.id, "And another"), chief.id, "home-chief"), /too many open assignments/);
});

test("the cap's refusal names what holds it: counts by status and the oldest titles", () => {
  const { engine, chief, lead, clock } = setup();
  const real: Assignment[] = [];
  for (let i = 0; i < OPEN_ASSIGNMENT_CAP; i++) {
    clock(`2026-12-16T09:${String(i).padStart(2, "0")}:00Z`);
    real.push(engine.assign(work(lead.id, `Work item ${i}`), chief.id, "home-chief"));
  }
  for (const a of real.slice(0, 3)) engine.start(a.id, lead.id);
  engine.wait(real[0].id, lead.id, "Waiting for CI", "2026-12-31T09:00:00Z");
  // A mirror and a notification never show among what holds the cap.
  legacyMirror(engine, real[0], 0, "needs-user");
  engine.assign(work(lead.id, "Heads up", "notify"), chief.id, "home-chief");
  let message = "";
  try {
    engine.assign(work(lead.id, "One too many"), chief.id, "home-chief");
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /^policy: too many open assignments: 16 open, the limit is 16 \(13 queued, 2 running, 1 waiting\)\./);
  assert.match(
    message,
    new RegExp(`Oldest: ${real[0].id} "Work item 0" \\(waiting, assigned 2026-12-16\\); ${real[1].id} "Work item 1" \\(running, assigned 2026-12-16\\); ${real[2].id} "Work item 2" \\(running, assigned 2026-12-16\\)\\.`),
  );
  assert.ok(!message.includes("Work item 3"), "only the oldest few");
  assert.ok(!message.includes("a_native") && !message.includes("Heads up"));
  assert.match(message, /team_report/);
});

function taskRecord(template: Task, overrides: Partial<Task>): Task {
  const at = "2026-12-15T10:00:00.000Z";
  return { ...template, error: null, prUrl: null, unshipped: null, updatedAt: at, finishedAt: at, ...overrides };
}

async function teamWithTasks(t: { after(fn: () => unknown): void }) {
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
  const members = team.engine.store.list("member");
  const chief = members.find((m) => m.kind === "lead")!;
  const lead = members.find((m) => m.homeThreadId === "home-web")!;
  const launched = (await env.service.launchTask({ title: "Template", role: "implement", brief: "Do it." }, 5_000)).task;
  env.store.update(launched.id, { status: "cancelled" });
  // Ready after Team was turned on, so it isn't hidden as work from before Team.
  const readyAt = new Date(Date.now() + 60_000).toISOString();
  return { env, harness, team, chief, lead, launched, readyAt };
}

test("a task's mirror belongs to the member whose chat runs it, and lead work never fills the chief's cap", async (t) => {
  const { env, harness, team, chief, lead, launched, readyAt } = await teamWithTasks(t);
  for (let i = 0; i < 18; i++)
    env.store.insert(taskRecord(launched, { id: `t_web${i}`, title: `Web task ${i}`, status: "idle", readyAt, orchestratorThreadId: "home-web", threadId: `chat-web-${i}` }));
  env.store.insert(taskRecord(launched, { id: "t_mine", title: "Chief's own task", status: "running", orchestratorThreadId: "home-chief", threadId: "chat-mine" }));
  env.store.insert(taskRecord(launched, { id: "t_loose", title: "No orchestrator", status: "running", orchestratorThreadId: null, threadId: "chat-loose" }));
  // An older build stored this one on the chief: the next sync moves it.
  env.store.insert(taskRecord(launched, { id: "t_legacy", title: "Legacy mirror", status: "idle", readyAt, orchestratorThreadId: "home-web", threadId: "chat-legacy" }));
  const seed = team.engine.assign(work(lead.id, "Seed"), "user", "home-chief");
  team.engine.store.put("assignment", { ...seed, id: "a_nativelegacy", rootId: "a_nativelegacy", requester: chief.id, taskIds: ["t_legacy"], status: "needs-user" });
  await team.prepare();
  const mirror = (taskId: string) => team.engine.store.list("assignment").find((a) => a.id.startsWith("a_native") && a.taskIds.includes(taskId))!;
  for (let i = 0; i < 18; i++) {
    assert.equal(mirror(`t_web${i}`).requester, lead.id, `t_web${i}`);
    assert.equal(mirror(`t_web${i}`).assignee, lead.id);
    assert.equal(mirror(`t_web${i}`).status, "needs-user");
  }
  assert.equal(mirror("t_legacy").requester, lead.id);
  assert.equal(mirror("t_mine").requester, chief.id);
  assert.equal(mirror("t_loose").requester, chief.id);
  // The chief's open work lists only what it asked for, not a lead's cloud tasks.
  const instructions = team.configure("home-chief", {}, 4096)?.instructions ?? "";
  assert.ok(!instructions.includes("Web task 0") && !instructions.includes("Legacy mirror"));
  // The chief assigns and notifies as usual.
  for (const mode of ["work", "notify"] as const) {
    const result = await harness.callAgentTool("team_assign", { assignee: lead.id, mode, title: `Budget ran out (${mode})`, brief: "The Actions budget ran out", doneWhen: mode === "work" ? "Builds run again" : "" }, { threadId: "home-chief" });
    assert.ok(typeof result !== "string" && !result.isError, JSON.stringify(result));
  }
});

test("a task shipped since its last turn clears its mirror from open work; the task and a new turn are untouched", async (t) => {
  const { env, team, lead, launched, readyAt } = await teamWithTasks(t);
  env.store.insert(taskRecord(launched, { id: "t_ship", title: "Sticky header", status: "idle", readyAt, delivery: "push", baseBranch: "main", orchestratorThreadId: "home-web", threadId: "chat-ship" }));
  env.store.insert(taskRecord(launched, { id: "t_part", title: "Partly shipped", status: "idle", readyAt, delivery: "push", baseBranch: "main", orchestratorThreadId: "home-web", threadId: "chat-part" }));
  await team.prepare();
  const mirror = (taskId: string) => team.engine.store.list("assignment").find((a) => a.id.startsWith("a_native") && a.taskIds.includes(taskId))!;
  assert.equal(mirror("t_ship").status, "needs-user");
  // The owner's Ship: the commits land and the task stays open (kept).
  env.store.addEvent("t_ship", "shipped", "Shipped 2 commits to main (abc1234); approved by the user");
  env.store.update("t_ship", { unshipped: 0 });
  env.store.addEvent("t_part", "shipped-partly", "Shipped 1 commit to main (def5678) before it stopped; the rest is still unshipped");
  env.store.update("t_part", { unshipped: 1 });
  await team.prepare();
  const shipped = mirror("t_ship");
  assert.equal(shipped.status, "closed");
  assert.equal(shipped.outcome, "done");
  assert.equal(shipped.result?.summary, "Shipped");
  assert.match(shipped.result?.evidence ?? "", /abc1234/);
  assert.equal(shipped.assignee, lead.id);
  assert.equal(env.store.get("t_ship")?.status, "idle", "the task itself isn't closed");
  assert.equal(mirror("t_part").status, "needs-user", "a partial ship is still open work");
  // A new turn is new work: the mirror opens again.
  env.store.update("t_ship", { status: "running", readyAt: null });
  await team.prepare();
  assert.equal(mirror("t_ship").status, "running");
  assert.equal(mirror("t_ship").outcome, null);
});
