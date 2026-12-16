// The open-assignment cap counts real Team work only: Harbormaster task
// mirrors (a_native…) and notifications never take a requester's slot, and a
// refusal names what holds the cap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryStore } from "./fakes.ts";
import { OPEN_ASSIGNMENT_CAP, TeamEngine } from "../src/team/engine.ts";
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
