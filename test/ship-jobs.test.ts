// boat_ship returns at once for a ship whose guard runs the checks first
// (src/ship-jobs.ts): the checks, the hold and the push go on in the
// background on the same path, and the outcome is posted to the task's
// orchestrator chat (and, when it didn't ship, to Your move with a push
// notice). Another ship of a task that's already shipping starts nothing, and
// a ship a plugin restart cut off is reported ("interrupted, ship again")
// instead of leaving the chat waiting.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { AutoShip, setAutoHoldForTests } from "../src/auto-ship.ts";
import { buildCli } from "../src/cli.ts";
import { ProjectStore, projectInput } from "../src/projects.ts";
import { BoatError } from "../src/providers/boat/cli.ts";
import { registerShipRpc } from "../src/rpc.ts";
import { registerAutoShipRpc } from "../src/auto-ship-rpc.ts";
import { collectYourMove } from "../src/team/your-move.ts";
import { yourMoveAction } from "../web/team-asks-logic.ts";
import type { AutoShipEntry } from "../contract-auto.ts";
import type { Runtime } from "../src/runtime.ts";
import { ShipJobs, setShipHeartbeatForTests, startedText } from "../src/ship-jobs.ts";
import { TaskStore, type Task } from "../src/store.ts";
import { readAutoShips } from "../src/team/your-move-sources.ts";
import { registerTools } from "../src/tools.ts";
import { TurnOrigins } from "../src/turn-origins.ts";
import plugin from "../server.ts";
import { createTestHost, makeService } from "./fakes.ts";

setAutoHoldForTests(40);

const fakeBoat = fileURLToPath(new URL("../src/providers/boat/fixtures/fake-boat.mjs", import.meta.url));

const PATH = "/work/web";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_1 = "c".repeat(40);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await sleep(4);
  assert.ok(done(), what);
}

async function setup(t: { after(fn: () => unknown): void }) {
  const db = new DatabaseSync(":memory:");
  for (const statement of TaskStore.migrations()) db.exec(statement);
  const handle = () => db as unknown as Database.Database;
  const store = new TaskStore(handle);
  const projects = new ProjectStore(handle);
  const env = makeService({ reuse: { store } });
  env.boat.limitsValue.maxActiveSandboxes = 20;
  projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  const notices: { title: string; body: string; threadId?: string }[] = [];
  // GitHub's API as Undo calls it: every call, and what it answers.
  const github = { calls: [] as string[][], answer: (_args: string[]): unknown => ({}) };
  /** Auto delivery as one run of the plugin has it (its own flights; the audit and projects are the database's). */
  const autoShipFor = () =>
    new AutoShip({
      db: handle, projects, service: env.service, notify: async (notice) => { notices.push(notice); }, changed() {}, warn() {},
      github: { pullRequest: async () => { throw new Error("none"); }, markReady: async () => {}, api: async (args) => { github.calls.push(args); return github.answer(args); } },
      merge: async () => "merged",
    });
  const autoShip = autoShipFor();
  // What the plugin posts into chats ([boat] messages).
  const told: { threadId: string; text: string }[] = [];
  /** The plugin's ship registry, as one run of the plugin has it (its own lifetime, and its clock: `ahead` ms ahead of now). */
  const jobsFor = (lifecycle: AbortSignal, clock = { ahead: 0 }) =>
    new ShipJobs({
      db: handle, lifecycle, task: (id) => store.get(id), now: () => Date.now() + clock.ahead,
      tell: async (threadId, text) => { told.push({ threadId, text }); },
      failed: (task, reason, by, since) => autoShip.shipFailed(task, reason, by, since),
      event: (taskId, kind, text) => { store.addEvent(taskId, kind, text); },
      changed() {}, warn() {},
    });
  const lifecycle = new AbortController();
  const runtime = {
    bb, service: env.service, projects, changed() {}, autoShip, turnOrigins: new TurnOrigins(), ships: jobsFor(lifecycle.signal),
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here since the work was reported" }),
    tellOrchestrator: async (threadId: string, text: string) => { told.push({ threadId, text }); },
  } as unknown as Runtime;
  registerTools(runtime);
  registerShipRpc(runtime);
  registerAutoShipRpc(runtime);
  bb.cli.register(buildCli(runtime));
  // What the plugin reads in the sandbox now, and its own check run: held at `gate` until it opens.
  const now = { head: HEAD_A, base: BASE_1, checks: "0", checkRuns: 0, gate: null as Promise<void> | null };
  env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) return { exitCode: 0, stdout: `BOAT_HEAD 0 ${now.head} ${now.base} boat/sticky 2\n`, stderr: "" };
    if (script.includes("BOAT_CHECKS_DONE"))
      return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test ${now.checks}\nBOAT_CHECK 0 typecheck none\nBOAT_CHECK 0 build none\nBOAT_CHECKS_DONE\n`, stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const exec = env.boat.exec.bind(env.boat);
  env.boat.exec = async (sandboxId, script, options = {}) => {
    if (script.includes("BOAT_CHECKS_DONE")) {
      now.checkRuns += 1;
      // Like boat: a call runs until it answers or its signal aborts it.
      if (now.gate)
        await Promise.race([
          now.gate,
          new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new BoatError("boat call aborted", { code: "aborted" })), { once: true })),
        ]);
    }
    return exec(sandboxId, script, options);
  };
  let opened: (() => void) | null = null;
  /** Hold the next check runs until open(). */
  const hold = () => { now.gate = new Promise<void>((resolve) => { opened = resolve; }); };
  const open = () => { now.gate = null; opened?.(); };
  async function task(id = "t_ship", extra: Partial<Task> = {}): Promise<Task> {
    const { task: launched } = await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000);
    return store.insert({
      ...launched, id, title: "Sticky header", status: "idle", error: null, delivery: "push", orchestratorThreadId: "home-web", threadId: null,
      repo: "acme/web", repoPath: PATH, baseBranch: "main", branch: "boat/sticky", boatProject: "web",
      finishedAt: new Date(Date.now() - 120_000).toISOString(), notifiedAt: new Date(Date.now() - 90_000).toISOString(), ...extra,
    });
  }
  /** An independent review task of `taskId` that approved `head` on `base`. */
  function review(taskId: string, reviewId: string, head = HEAD_A, base = BASE_1) {
    const parent = store.get(taskId)!;
    store.insert({ ...parent, id: reviewId, role: "review", parentTaskId: taskId, status: "done", title: "Review" });
    store.addEvent(taskId, "review-head", JSON.stringify({ reviewId, heads: [{ path: PATH, head, base, branch: "boat/sticky", commits: 2 }], reason: null }));
    store.addEvent(taskId, "review", `Review ${reviewId}: approve`);
  }
  /** Auto-ship on for the project, by the owner's own words in its orchestrator chat, past its hold. */
  async function autoOn() {
    const message = { id: "msg_on", text: "Turn on auto-ship", at: Date.now() };
    const checked = autoShip.ownerWords({
      threadId: "home-web", projectId: "web", quote: message.text,
      origin: { initiator: "user", senderThreadId: null, via: "app", pluginId: null, input: message.text, at: message.at },
      latest: { id: message.id, preview: message.text },
    });
    if (!checked.ok) throw new Error(checked.reason);
    autoShip.enableFromChat(checked.words);
    await sleep(60);
  }
  const text = (result: unknown) => (typeof result === "string" ? result : (result as { content: { text: string }[] }).content.map((part) => part.text).join("\n"));
  /** boat_ship, as the orchestrator calls it. */
  const tool = async (taskId: string, threadId = "home-web") => text(await harness.behavior.callAgentTool("boat_ship", { task_id: taskId, keep_open: true }, { threadId }));
  const jobRows = () => (db.prepare("SELECT task_id FROM ship_jobs").all() as { task_id: string }[]).map((row) => row.task_id);
  // The owner's words come after the project was added.
  await sleep(2);
  return { env, db, store, autoShip, autoShipFor, runtime, notices, told, jobsFor, lifecycle, harness, now, hold, open, task, review, autoOn, tool, jobRows, github };
}

test("boat_ship returns at once while the checks run in the background; the ship is posted to the orchestrator chat, with Undo in Your move", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  const reply = await e.tool("t_ship");
  assert.equal(reply, startedText({ checks: true }));
  assert.match(reply, /^Ship started: checks running, you'll be told the outcome\./);
  // It returned while the checks still run: nothing pushed yet, and the ship is on record.
  await until("the checks started", () => e.now.checkRuns === 1);
  assert.equal(e.env.boat.ships.length, 0);
  assert.deepEqual(e.jobRows(), ["t_ship"]);
  assert.equal(e.runtime.ships!.running("t_ship")?.background, true);
  assert.equal(e.told.length, 0);
  e.open();
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  // Exactly the reviewed commit went out, as a ship by hand would have sent it.
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]);
  assert.equal(e.told.length, 1);
  assert.equal(e.told[0]!.threadId, "home-web");
  assert.match(e.told[0]!.text, /^\[boat\] Shipped task t_ship "Sticky header": Shipped 2 commits to main \(abcdef1\)\. /);
  // Your move has it with Undo (the auto-ship audit's own entry), and no failure.
  assert.deepEqual(readAutoShips(e.runtime).map((entry) => [entry.kind, entry.taskId]), [["shipped", "t_ship"]]);
  assert.match(e.store.latestEvent("t_ship", "shipped")?.text ?? "", /automatically under the owner's auto-ship policy/);
  assert.deepEqual(e.notices.map((notice) => notice.title), ["Auto-ship turned on for Web app"]);
  assert.deepEqual(e.jobRows(), []);
  // The next ship of this repo says how long the last one took.
  assert.equal(e.runtime.ships!.estimate({ repo: "acme/web", baseBranch: "main" })! > 0, true);
  await e.task("t_two");
  e.review("t_two", "t_rev2");
  e.db.prepare("UPDATE ship_times SET ms = ?").run(33 * 60_000);
  assert.match(await e.tool("t_two"), /^Ship started: checks running \(about 33 min\), you'll be told the outcome\./);
  await until("the second ship ended", () => e.runtime.ships!.running("t_two") === null);
});

test("a second ship of a task that's already shipping starts nothing: boat_ship, the CLI and the owner's Ship click say so", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 1);
  const started = e.runtime.ships!.running("t_ship")!.startedAt;
  const hhmm = started.slice(11, 16);
  const again = await e.tool("t_ship");
  assert.match(again, new RegExp(`^Already shipping, started ${hhmm} UTC, less than a minute ago\\. You'll be told the outcome`));
  const cli = await e.harness.runCli(["task", "ship", "t_ship", "--json"], { threadId: "home-web" });
  assert.equal(cli.exitCode, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { alreadyShipping: true, taskId: "t_ship", startedAt: started, message: again });
  // The owner's Ship click opens no second confirmation either.
  await assert.rejects(e.harness.behavior.callRpc("requestShip", { id: "t_ship" }), /Already shipping, started/);
  assert.equal(e.harness.inspection.pendingInteractions.length, 0);
  // One check run, one push.
  e.open();
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  assert.equal(e.now.checkRuns, 1);
  assert.equal(e.env.boat.ships.length, 1);
  assert.equal(e.told.filter((entry) => entry.text.startsWith("[boat] Shipped task t_ship")).length, 1);
});

test("a ship refused in the background is posted to the orchestrator chat and to Your move once, with the auto-ship failure notice", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  // Its checks fail: the guard logs that failure itself, and nothing logs it twice.
  await e.task();
  e.review("t_ship", "t_rev");
  e.now.checks = "1";
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.told.length, 1);
  assert.match(e.told[0]!.text, /^\[boat\] Not shipped: task t_ship "Sticky header": .*test.* Have the task fix it \(a follow-up\)/);
  assert.equal(e.told[0]!.threadId, "home-web");
  const failed = readAutoShips(e.runtime).filter((entry) => entry.kind === "failed" && entry.taskId === "t_ship");
  assert.equal(failed.length, 1);
  assert.deepEqual(e.notices.map((notice) => notice.title), ["Auto-ship turned on for Web app", "Auto-ship failed: Sticky header"]);
  assert.match(e.store.latestEvent("t_ship", "ship-failed")?.text ?? "", /^Not shipped: /);
  assert.deepEqual(e.jobRows(), []);

  // A refusal the guard doesn't log itself (the commits changed after the review): one row and one notice too.
  await e.task("t_two");
  e.review("t_two", "t_rev2");
  e.now.checks = "0";
  e.hold();
  assert.match(await e.tool("t_two"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 2);
  e.now.head = HEAD_B;
  e.open();
  await until("the ship ended", () => e.runtime.ships!.running("t_two") === null);
  assert.equal(e.env.boat.ships.length, 0);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Not shipped: task t_two "Sticky header": the task's commits aren't the ones review t_rev2 approved \(approved aaaaaaa, now bbbbbbb\)\. Request a new independent review/);
  const second = readAutoShips(e.runtime).filter((entry) => entry.kind === "failed" && entry.taskId === "t_two");
  assert.equal(second.length, 1);
  assert.match(second[0]!.detail ?? "", /^Not shipped: the task's commits aren't the ones review t_rev2 approved/);
  assert.equal(e.notices.filter((notice) => notice.title === "Auto-ship failed: Sticky header").length, 2);
});

test("what refuses a ship at once still refuses at once: no review, another chat, or a task still working", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  assert.match(await e.tool("t_ship"), /^Not shipped: the task's latest independent review hasn't approved it, /);
  e.review("t_ship", "t_rev");
  assert.match(await e.tool("t_ship", "thr_other"), /^Not shipped: only the task's own orchestrator chat ships it automatically/);
  e.store.update("t_ship", { status: "running" });
  assert.match(await e.tool("t_ship"), /^Task t_ship is still working\./);
  assert.equal(e.runtime.ships!.running("t_ship"), null);
  assert.deepEqual(e.jobRows(), []);
  assert.equal(e.now.checkRuns, 0);
  assert.equal(e.told.length, 0);
});

test("a plugin restart mid-ship reports it interrupted, ship again, instead of leaving the chat waiting", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 1);
  // The plugin unloads while the checks run: the ship stops, says nothing on its way out, and stays on record.
  e.lifecycle.abort();
  await until("the ship stopped", () => e.runtime.ships!.running("t_ship") === null);
  await sleep(20);
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.told.length, 0);
  assert.deepEqual(e.jobRows(), ["t_ship"]);
  // The next start reports it where its outcome would have gone, and in Your move, once its record stopped
  // beating (until then it could still be finishing in a reload's other half).
  const next = new AbortController();
  t.after(() => next.abort());
  const clock = { ahead: 0 };
  const after = e.jobsFor(next.signal, clock);
  assert.equal(await after.recover(), 0);
  assert.deepEqual(e.jobRows(), ["t_ship"]);
  clock.ahead = 5 * 60_000;
  assert.equal(await after.recover(), 1);
  assert.deepEqual(e.told, [{ threadId: "home-web", text: `[boat] Ship of task t_ship "Sticky header" was interrupted: Harbormaster restarted before it pushed anything. Ship again.` }]);
  const failed = readAutoShips(e.runtime).filter((entry) => entry.kind === "failed");
  assert.deepEqual(failed.map((entry) => [entry.taskId, entry.by, entry.detail]), [["t_ship", "plugin", "Ship of task t_ship \"Sticky header\" was interrupted: Harbormaster restarted before it pushed anything. Ship again."]]);
  assert.deepEqual(e.notices.map((notice) => notice.title).at(-1), "Auto-ship failed: Sticky header");
  assert.match(e.store.latestEvent("t_ship", "ship-interrupted")?.text ?? "", /interrupted/);
  assert.deepEqual(e.jobRows(), []);
  assert.equal(await after.recover(), 0, "reported once");
  // Shipping again works: a ship by its new run, and its success settles the failure in Your move.
  e.open();
  (e.runtime as { ships: ShipJobs }).ships = after;
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the ship ended", () => after.running("t_ship") === null);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Shipped task t_ship "Sticky header": Shipped 2 commits to main/);
  assert.deepEqual(readAutoShips(e.runtime).map((entry) => entry.kind), ["shipped"]);
});

test("a restart while a ship was pushing says some of it may have landed; one by the owner's own OK is a plain ship failure", async (t) => {
  const e = await setup(t);
  await e.task();
  const job = (over: Record<string, unknown>) =>
    JSON.stringify({ taskId: "t_ship", title: "Sticky header", threadId: "home-web", source: "auto", background: true, phase: "pushing", baseBranch: "main", startedAt: new Date().toISOString(), ...over });
  e.db.prepare("INSERT INTO ship_jobs (task_id, data, started_at) VALUES (?, ?, ?)").run("t_ship", job({}), new Date().toISOString());
  const next = new AbortController();
  t.after(() => next.abort());
  assert.equal(await e.jobsFor(next.signal).recover(), 1);
  assert.equal(e.told.at(-1)!.text, `[boat] Ship of task t_ship "Sticky header" was interrupted: Harbormaster restarted while it was pushing to main, so some of it may have landed. Check main, then ship again.`);
  // The owner's own Ship click, cut off before its push: in the chat its confirmation was in.
  await e.task("t_two");
  e.db.prepare("INSERT INTO ship_jobs (task_id, data, started_at) VALUES (?, ?, ?)").run("t_two", job({ taskId: "t_two", source: "owner", background: false, phase: "checking", threadId: "thr_task" }), new Date().toISOString());
  assert.equal(await e.jobsFor(next.signal).recover(), 1);
  assert.deepEqual(e.told.at(-1), { threadId: "thr_task", text: `[boat] Ship of task t_two "Sticky header" was interrupted: Harbormaster restarted before it pushed anything. Ship again.` });
  const failed = readAutoShips(e.runtime).find((entry) => entry.taskId === "t_two");
  assert.equal(failed?.by, "chat");
  assert.equal(e.notices.at(-1)?.title, "Ship failed: Sticky header");
  // Shipped by hand afterwards (no auto-ship audit entry): its history settles the row in Your move.
  await sleep(5);
  e.store.addEvent("t_two", "shipped", "Shipped 2 commits to main (abcdef1); approved by the user in the in-thread confirmation");
  assert.equal(readAutoShips(e.runtime).find((entry) => entry.taskId === "t_two"), undefined);
  assert.ok(readAutoShips(e.runtime).find((entry) => entry.taskId === "t_ship"), "another task's failure stays");
});

test("a ship on the owner's own OK in chat (no checks) goes to the background too: it returns at once, is on record until it ends, and its outcome is posted", async (t) => {
  const e = await setup(t);
  await e.task();
  // A project that ships after approval: the owner wrote here since the report.
  (e.runtime as { chatApproval: unknown }).chatApproval = async () => ({ ok: true, reason: "" });
  // The push waits (a sandbox waking, say) until it's let go.
  const before = e.env.boat.ship.bind(e.env.boat);
  let release!: () => void;
  const pushing = new Promise<void>((resolve) => { release = resolve; });
  let seen: string[] | null = null;
  e.env.boat.ship = async (...args: Parameters<typeof before>) => {
    seen = e.jobRows();
    await pushing;
    return before(...args);
  };
  const reply = await e.tool("t_ship");
  assert.equal(reply, "Ship started, you'll be told the outcome. A [boat] message in this chat brings it: don't poll, and don't ship it again meanwhile.");
  await until("it pushes", () => seen !== null);
  assert.deepEqual(seen, ["t_ship"], "recorded while it pushes");
  assert.equal(e.runtime.ships!.running("t_ship")?.phase, "pushing");
  assert.equal(e.runtime.ships!.running("t_ship")?.source, "chat");
  // Another ship of it meanwhile starts nothing, from the CLI too.
  assert.match(await e.tool("t_ship"), /^Already shipping, started /);
  const cli = await e.harness.runCli(["task", "ship", "t_ship"], { threadId: "home-web" });
  assert.match(cli.stdout, /^Already shipping, started /);
  release();
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  assert.equal(e.env.boat.ships.length, 1);
  assert.deepEqual(e.jobRows(), []);
  assert.equal(e.told.length, 1);
  assert.match(e.told[0]!.text, /^\[boat\] Shipped task t_ship "Sticky header": Shipped 2 commits to main \(abcdef1\)\. /);
  assert.match(e.store.latestEvent("t_ship", "shipped")?.text ?? "", /approved by the user in chat/);
  // A refusal its own guard makes right before the push (here: the push itself fails) is posted, with Your move.
  await e.task("t_two");
  e.env.boat.ship = before;
  e.env.boat.shipError = new BoatError("Couldn't ship acme/web → main: the push was refused (protected branch).", { code: "ship_push" });
  assert.match(await e.tool("t_two"), /^Ship started, /);
  await until("the second ship ended", () => e.runtime.ships!.running("t_two") === null);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Not shipped: task t_two "Sticky header": Couldn't ship acme\/web → main: the push was refused \(protected branch\)\./);
  const failed = readAutoShips(e.runtime).find((entry) => entry.taskId === "t_two");
  assert.deepEqual([failed?.kind, failed?.by], ["failed", "chat"]);
  assert.equal(e.notices.at(-1)?.title, "Ship failed: Sticky header");
});

test("the plugin reports a ship its last run left unfinished when it starts, in that ship's chat and in Your move", async (t) => {
  process.env.FAKE_BOAT_STATE = join(mkdtempSync(join(tmpdir(), "boat-ship-jobs-")), "state.json");
  const { bb, harness } = await createTestHost({ pluginId: "boat", settings: { boatPath: fakeBoat, evidenceUploader: "" } });
  t.after(() => harness.lifecycle.dispose());
  const sent: { threadId: string; text: string }[] = [];
  harness.sdk.stub("threads.send", async (args: { threadId: string; input: { text: string }[] }) => {
    sent.push({ threadId: args.threadId, text: args.input.map((part) => part.text).join("") });
    return { ok: true, delivery: "sent" };
  });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "proj_web", environmentId: null, deletedAt: null, archivedAt: null }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_1" }));
  // What the last run left: a task, and its ship on record, cut off in its checks.
  const db = bb.storage.database();
  bb.storage.migrate(db, TaskStore.migrations());
  const store = new TaskStore(() => db);
  const { task } = await makeService({ reuse: { store } }).service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000);
  store.update(task.id, { status: "idle", delivery: "push", orchestratorThreadId: "thr_orch", repo: "acme/web", baseBranch: "main", boatProject: "web" });
  const startedAt = new Date().toISOString();
  db.prepare("INSERT INTO ship_jobs (task_id, data, started_at) VALUES (?, ?, ?)").run(
    task.id,
    JSON.stringify({ taskId: task.id, title: "Sticky header", threadId: "thr_orch", source: "auto", background: true, phase: "checking", baseBranch: "main", startedAt }),
    startedAt,
  );
  await plugin(bb);
  const told = `[boat] Ship of task ${task.id} "Sticky header" was interrupted: Harbormaster restarted before it pushed anything. Ship again.`;
  await until("the leftover ship was reported", () => sent.some((entry) => entry.text === told));
  assert.deepEqual(sent.filter((entry) => entry.text.includes("was interrupted")), [{ threadId: "thr_orch", text: told }]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM ship_jobs").get() as { n: number }).n, 0);
  const failed = db.prepare("SELECT data FROM auto_ship_log WHERE kind = 'failed'").all() as { data: string }[];
  assert.deepEqual(failed.map((row) => (JSON.parse(row.data) as { taskId: string; by: string }).taskId), [task.id]);
});

test("a background ship stops before its push when the task is closed or auto-ship is paused meanwhile; a Pause isn't a failure to report", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 1);
  // The work is thrown away while the checks run: no turn waits on the ship to stop it, so the ship checks itself.
  e.store.update("t_ship", { status: "cancelled" });
  e.open();
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.told.at(-1)!.text, `[boat] Not shipped: task t_ship "Sticky header": task t_ship was cancelled while its checks ran, and nothing was pushed.`);

  // Paused while the checks run: the agent hears why; the owner, who paused it, gets no failure.
  await e.task("t_two");
  e.review("t_two", "t_rev2");
  e.hold();
  assert.match(await e.tool("t_two"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 2);
  const failuresBefore = e.notices.filter((notice) => notice.title.startsWith("Auto-ship failed")).length;
  e.autoShip.pause("web", "settings");
  await until("the ship ended", () => e.runtime.ships!.running("t_two") === null);
  assert.equal(e.env.boat.ships.length, 0);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Not shipped: task t_two "Sticky header": auto-ship was paused or turned off for Web app before it shipped, and nothing was pushed\. Tell the owner/);
  assert.equal(e.notices.filter((notice) => notice.title.startsWith("Auto-ship failed")).length, failuresBefore);
  assert.equal(readAutoShips(e.runtime).find((entry) => entry.taskId === "t_two"), undefined);
  assert.deepEqual(e.autoShip.log.list({ kinds: ["stopped"] }).map((entry) => entry.taskId), ["t_two"]);
});

test("a restart after the push landed says it shipped; a partial ship across repos says what landed", async (t) => {
  const e = await setup(t);
  await e.task();
  const startedAt = new Date(Date.now() - 1_000).toISOString();
  e.db.prepare("INSERT INTO ship_jobs (task_id, data, started_at) VALUES (?, ?, ?)").run(
    "t_ship",
    JSON.stringify({ taskId: "t_ship", title: "Sticky header", threadId: "home-web", source: "auto", background: true, phase: "pushing", baseBranch: "main", startedAt }),
    startedAt,
  );
  e.store.addEvent("t_ship", "shipped", "Shipped 2 commits to main (abcdef1); approved automatically under the owner's auto-ship policy");
  const next = new AbortController();
  t.after(() => next.abort());
  const store = e.store;
  const after = new ShipJobs({
    db: () => e.db as unknown as Database.Database, lifecycle: next.signal, task: (id) => store.get(id),
    tell: async (threadId, text) => { e.told.push({ threadId, text }); },
    failed: (task, reason, by, since) => e.autoShip.shipFailed(task, reason, by, since),
    event: (taskId, kind, text) => { store.addEvent(taskId, kind, text); },
    shipped: (taskId, since) => {
      const shipped = store.latestEvent(taskId, "shipped");
      return shipped !== null && Date.parse(shipped.at) >= Date.parse(since) ? shipped.text : null;
    },
    changed() {}, warn() {},
  });
  assert.equal(await after.recover(), 1);
  assert.equal(e.told.at(-1)!.text, `[boat] Shipped task t_ship "Sticky header" before Harbormaster restarted: Shipped 2 commits to main (abcdef1).`);
  assert.deepEqual(readAutoShips(e.runtime), []);

  // Two repos: the first lands, the second's push is refused.
  await e.autoOn();
  (e.runtime as { ships: ShipJobs }).ships = after;
  await e.task("t_two");
  e.review("t_two", "t_rev2");
  e.env.boat.shipError = Object.assign(new BoatError("Couldn't ship acme/billing → main: the push was refused (protected branch).", { code: "ship_push" }), {
    shipped: [{ path: PATH, baseBranch: "main", sha: "abcdef1234567890", commits: 2 }],
  });
  assert.match(await e.tool("t_two"), /^Ship started/);
  await until("the ship ended", () => after.running("t_two") === null);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Shipped part of task t_two "Sticky header" \(2 commits to main \(abcdef1\)\), then it stopped: Couldn't ship acme\/billing → main: the push was refused \(protected branch\)\./);
  // Your move: the landed repo with Undo, and the failure (logged by the guard, once).
  assert.deepEqual(readAutoShips(e.runtime).map((entry) => [entry.kind, entry.taskId]), [["failed", "t_two"], ["shipped", "t_two"]]);
});

test("a ship under the owner's own OK shows in Your move as shipped with their OK: its sha, where they OK'd it, and an Undo that reverts to the base it went onto", async (t) => {
  const e = await setup(t);
  await e.task();
  // A project that ships after approval: the owner wrote here since the report. The ship script says the base it went onto.
  (e.runtime as { chatApproval: unknown }).chatApproval = async () => ({ ok: true, reason: "" });
  e.env.boat.shipBase = BASE_1;
  assert.match(await e.tool("t_ship"), /^Ship started, /);
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  const [entry] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual(
    [entry?.by, entry?.taskId, entry?.repo, entry?.baseBranch, entry?.head, entry?.landedSha, entry?.base, entry?.detail],
    ["chat", "t_ship", "acme/web", "main", "abcdef1234567890", "abcdef1234567890", BASE_1, "you OK'd it in its chat"],
  );
  // Your move: "Shipped with your OK", never "automatically", with the sha and Undo.
  const rows = collectYourMove({ members: [], asks: [], autoShips: readAutoShips(e.runtime) });
  assert.deepEqual(rows.map((row) => [row.kind, row.title, row.detail]), [["shipped", "Shipped with your OK: Sticky header", "Pushed abcdef1 to main; you OK'd it in its chat"]]);
  assert.deepEqual(yourMoveAction(rows[0]!), { kind: "undo", autoShipId: entry!.id, projectId: "web" });
  // The owner's Undo: a revert commit with the tree from before the ship, on top of what landed, fast-forward only.
  e.github.answer = (args) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.endsWith(`/git/commits/${BASE_1}`)) return { tree: { sha: "e".repeat(40) } };
    if (path.endsWith("/git/commits")) return { sha: "f".repeat(40) };
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: "abcdef1234567890" } };
    if (path.endsWith("/git/refs/heads/main")) return { object: { sha: "f".repeat(40) } };
    return {};
  };
  const undone = (await e.harness.behavior.callRpc("undoAutoShip", { entryId: entry!.id })) as AutoShipEntry;
  assert.equal(undone.undoRef, "f".repeat(40));
  const revert = e.github.calls.find((args) => args.includes("repos/acme/web/git/commits"))!;
  assert.ok(revert.includes(`tree=${"e".repeat(40)}`) && revert.includes("parents[]=abcdef1234567890"));
  assert.deepEqual(e.github.calls.find((args) => args.includes("PATCH"))!.slice(-2), ["-F", "force=false"]);
  assert.deepEqual(readAutoShips(e.runtime), [], "undone: off Your move");

  // A ship whose base the script didn't say: shown with its sha, but no Undo (there's nothing to revert to).
  await e.task("t_two");
  // It failed once before (a restart cut it off, say): that row waits in Your move until it ships.
  e.autoShip.shipFailed(e.store.get("t_two")!, "Ship of task t_two was interrupted. Ship again.", "chat", new Date(Date.now() - 1_000).toISOString());
  assert.deepEqual(readAutoShips(e.runtime).map((row) => [row.kind, row.taskId]), [["failed", "t_two"]]);
  await sleep(2);
  e.env.boat.shipBase = null;
  assert.match(await e.tool("t_two"), /^Ship started, /);
  await until("the second ship ended", () => e.runtime.ships!.running("t_two") === null);
  const second = collectYourMove({ members: [], asks: [], autoShips: readAutoShips(e.runtime) }).find((row) => row.taskId === "t_two")!;
  assert.equal(second.title, "Shipped with your OK: Sticky header");
  assert.equal(second.autoShipId, null);
  assert.equal(yourMoveAction(second)?.kind === "undo", false);
  // Its ship settles that earlier failure.
  assert.deepEqual(readAutoShips(e.runtime).map((row) => [row.kind, row.taskId]), [["shipped", "t_two"]]);
});

test("the owner's Ship click shows in Your move the same way once it lands", async (t) => {
  const e = await setup(t);
  await e.task();
  e.env.boat.shipBase = BASE_1;
  const snapshot = e.env.boat.execResult;
  e.env.boat.execResult = (script) =>
    script.includes("BOAT_SHIP_SNAPSHOT") ? { exitCode: 0, stdout: `BOAT_SHIP_SNAPSHOT 0 ${HEAD_A} ${BASE_1} boat/sticky 2\n`, stderr: "" } : snapshot(script);
  const request = (await e.harness.behavior.callRpc("requestShip", { id: "t_ship", keepOpen: true })) as { requestId: string };
  for (let i = 0; i < 200 && e.harness.inspection.pendingInteractions.length === 0; i++) await sleep(4);
  e.harness.behavior.submitInteraction(e.harness.inspection.pendingInteractions[0]!.id, { requestId: request.requestId, choice: "ship", note: "" });
  await until("it shipped", () => e.autoShip.log.list({ kinds: ["shipped"] }).length === 1);
  const rows = collectYourMove({ members: [], asks: [], autoShips: readAutoShips(e.runtime) });
  assert.deepEqual(rows.map((row) => [row.title, row.detail]), [["Shipped with your OK: Sticky header", "Pushed abcdef1 to main; you confirmed Ship in its chat"]]);
  assert.equal(yourMoveAction(rows[0]!)?.kind, "undo");
});

test("in the startup window a new ship can't take over a record the last run left: one still beating refuses it, a stale one is reported interrupted first, once", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 1);
  const recordOf = () => e.db.prepare("SELECT instance, data FROM ship_jobs WHERE task_id = ?").get("t_ship") as { instance: string; data: string } | undefined;
  const before = recordOf()!;
  // The plugin restarts mid-ship: the last run's record stays, its last heartbeat a moment ago.
  e.lifecycle.abort();
  await until("the ship stopped", () => e.runtime.ships!.running("t_ship") === null);
  const next = new AbortController();
  t.after(() => next.abort());
  const clock = { ahead: 0 };
  const after = e.jobsFor(next.signal, clock);
  (e.runtime as { ships: ShipJobs }).ships = after;
  // Right after the start, before its recovery ran: the new run's registry is empty, but the record isn't.
  // A new ship (the tool, the CLI, the owner's Ship click) is refused and the record is left as it was.
  const refused = await e.tool("t_ship");
  assert.match(refused, /^Not shipped: a ship of this task, started \d\d:\d\d UTC, is still on record from another run of Harbormaster \(a reload or restart\): .* Try again shortly\.$/);
  assert.match((await e.harness.runCli(["task", "ship", "t_ship"], { threadId: "home-web" })).stdout, /^Not shipped: a ship of this task/);
  await assert.rejects(e.harness.behavior.callRpc("requestShip", { id: "t_ship" }), /still on record from another run/);
  assert.deepEqual(recordOf(), before);
  assert.equal(e.now.checkRuns, 1);
  assert.equal(after.running("t_ship"), null);
  assert.equal(await after.recover(), 0);
  assert.equal(e.told.length, 0);
  // Once the record stopped beating, the next ship recovers it first (reported interrupted, once), then claims the task.
  clock.ahead = 5 * 60_000;
  e.open();
  assert.match(await e.tool("t_ship"), /^Ship started/);
  const interrupted = `[boat] Ship of task t_ship "Sticky header" was interrupted: Harbormaster restarted before it pushed anything. Ship again.`;
  await until("the leftover was reported", () => e.told.some((entry) => entry.text === interrupted));
  assert.notEqual(recordOf()?.instance, before.instance);
  assert.equal(await after.recover(), 0, "nothing left to report twice");
  await until("the new ship ended", () => after.running("t_ship") === null);
  assert.deepEqual(e.told.map((entry) => entry.text.slice(0, 40)), [interrupted.slice(0, 40), `[boat] Shipped task t_ship "Sticky header": Shipp`.slice(0, 40)]);
  assert.deepEqual(e.jobRows(), []);
  assert.equal(e.env.boat.ships.length, 1);
});

test("two runs of the plugin at once (a reload's two halves) never both start a ship of the same task", async (t) => {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  // The first run is shipping it, and still beating.
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the checks started", () => e.now.checkRuns === 1);
  const first = e.runtime.ships!;
  const other = new AbortController();
  t.after(() => other.abort());
  const second = e.jobsFor(other.signal);
  // The second run's claim fails at the database: the task's one record is the first run's.
  const claim = second.begin(e.store.get("t_ship")!, { source: "chat", background: true, threadId: "home-web" });
  assert.ok("busy" in claim);
  assert.match(claim.busy.text, /still on record from another run/);
  assert.equal(second.running("t_ship"), null);
  assert.equal(await second.recover(), 0, "a record another run still beats for isn't a leftover");
  assert.deepEqual(e.jobRows(), ["t_ship"]);
  // When the first run's ship ends, its record goes, and the second run can ship the task.
  e.open();
  await until("the first ship ended", () => first.running("t_ship") === null);
  assert.deepEqual(e.jobRows(), []);
  const again = second.begin(e.store.get("t_ship")!, { source: "chat", background: true, threadId: "home-web" });
  assert.ok("job" in again);
  second.end(again.job);
  assert.deepEqual(e.jobRows(), []);
  assert.equal(e.told.filter((entry) => entry.text.includes("interrupted")).length, 0);
});

/**
 * Review repro: two runs of the plugin, the first one alive and shipping, its record taken over by the second
 * (to which it looks stale: its heartbeat late past the takeover threshold). Each run has its own registry and
 * its own auto delivery (flights), as two runs do; the database is shared.
 */
async function takeover(t: { after(fn: () => unknown): void }) {
  const e = await setup(t);
  await e.autoOn();
  await e.task();
  e.review("t_ship", "t_rev");
  e.hold();
  const first = e.runtime.ships!;
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the first run's checks started", () => e.now.checkRuns === 1);
  // The second run, to which the first run's record is long stale.
  const other = new AbortController();
  t.after(() => other.abort());
  const second = e.jobsFor(other.signal, { ahead: 5 * 60_000 });
  Object.assign(e.runtime, { ships: second, autoShip: e.autoShipFor() });
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the second run's checks started", () => e.now.checkRuns === 2);
  assert.notEqual(second.running("t_ship"), null);
  return { e, first, second };
}

const LOST_TOLD = `[boat] The ship of task t_ship "Sticky header" stopped before it pushed anything: it lost its ship lock to another run of Harbormaster (a reload or restart), which took the task over.`;

test("review repro: a live ship whose record another run took over can't pass its final gate: only one ship reaches pushing", async (t) => {
  // The first run's heartbeat never comes in time (10 s apart): only the final gate can stop it.
  const { e, first, second } = await takeover(t);
  const pushingSeen: string[] = [];
  const push = e.env.boat.ship.bind(e.env.boat);
  e.env.boat.ship = async (...args: Parameters<typeof push>) => {
    pushingSeen.push((e.db.prepare("SELECT instance FROM ship_jobs WHERE task_id = ?").get("t_ship") as { instance: string }).instance);
    return push(...args);
  };
  e.open();
  await until("both ships ended", () => first.running("t_ship") === null && second.running("t_ship") === null);
  // One push, by the run that holds the record; the other refused at its last word, with nothing pushed or logged as shipped.
  assert.equal(e.env.boat.ships.length, 1);
  assert.equal(pushingSeen.length, 1);
  assert.ok(e.told.some((entry) => entry.text === LOST_TOLD), JSON.stringify(e.told));
  assert.match(e.store.latestEvent("t_ship", "ship-lock-lost")?.text ?? "", /lost its ship lock/);
  assert.equal(e.told.filter((entry) => entry.text.startsWith("[boat] Shipped task t_ship")).length, 1);
  assert.equal(e.autoShip.log.list({ kinds: ["shipped"] }).length, 1);
  assert.deepEqual(e.jobRows(), []);
});

test("review repro: a live run whose heartbeat finds its record taken over stops its ship at once, before its push", async (t) => {
  setShipHeartbeatForTests(20);
  t.after(() => setShipHeartbeatForTests(10_000));
  const { e, first, second } = await takeover(t);
  // The first run's next heartbeat updates no row: it stops its ship while the checks still run.
  await until("the first ship stopped", () => first.running("t_ship") === null);
  assert.equal(e.env.boat.ships.length, 0);
  assert.ok(e.told.some((entry) => entry.text === LOST_TOLD));
  assert.notEqual(second.running("t_ship"), null, "the run that took it over still ships it");
  e.open();
  await until("the second ship ended", () => second.running("t_ship") === null);
  assert.equal(e.env.boat.ships.length, 1);
  assert.equal(e.told.filter((entry) => entry.text.startsWith("[boat] Shipped task t_ship")).length, 1);
});

test("the ship's own last word comes before its guard's: with the lock lost, no consent is spent; held, the record moves to pushing first", async (t) => {
  const e = await setup(t);
  const task = await e.task();
  const first = e.runtime.ships!;
  const claimed = first.begin(task, { source: "chief", background: true, threadId: "home-web" });
  assert.ok("job" in claimed);
  const other = new AbortController();
  t.after(() => other.abort());
  const second = e.jobsFor(other.signal, { ahead: 5 * 60_000 });
  const taken = second.begin(task, { source: "chief", background: true, threadId: "home-web" });
  assert.ok("job" in taken, "the second run took the stale record over");
  const phase = () => (JSON.parse((e.db.prepare("SELECT data FROM ship_jobs WHERE task_id = ?").get("t_ship") as { data: string }).data) as { phase: string }).phase;
  // The guard's last word is where consent is spent (an approval, a grant's use).
  const spends: string[] = [];
  const guard = (who: string, refuse = false) => async () => ({ live: () => { if (refuse) throw new Error("Not shipped: refused at the gate"); spends.push(who); } });
  const lost = await first.wrapBeforeShip(claimed.job, guard("first"))(task);
  assert.throws(() => lost.live(), /Not shipped: it lost its ship lock to another run of Harbormaster .*nothing was pushed/);
  assert.deepEqual(spends, []);
  assert.equal(phase(), "checking", "the other run's record is untouched");
  // The run that holds it: a guard that refuses moves the record back; one that passes spends after the move.
  const refused = await second.wrapBeforeShip(taken.job, guard("second", true))(task);
  assert.throws(() => refused.live(), /refused at the gate/);
  assert.equal(phase(), "checking");
  const held = await second.wrapBeforeShip(taken.job, guard("second"))(task);
  held.live();
  assert.deepEqual(spends, ["second"]);
  assert.equal(phase(), "pushing");
  first.end(claimed.job);
  second.end(taken.job);
  assert.deepEqual(e.jobRows(), []);
});

test("per-repo checks run inside the background job, before its final gate: a check scoped to its repo runs there, then the record moves to pushing", async (t) => {
  const e = await setup(t);
  const DOCS = "/work/docs";
  const HEAD_DOCS = "d".repeat(40);
  const BASE_DOCS = "e".repeat(40);
  // Two repos; the owner's own check runs in acme/docs only, package.json's in acme/web.
  e.runtime.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/docs", baseBranch: "main" }], delivery: "push" });
  e.runtime.projects.save(projectInput(e.runtime.projects.get("web")!), { checks: [{ name: "lint", command: "make lint", repo: "acme/docs" }] });
  e.env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) return { exitCode: 0, stdout: `BOAT_HEAD 0 ${HEAD_A} ${BASE_1} boat/sticky 2\nBOAT_HEAD 1 ${HEAD_DOCS} ${BASE_DOCS} boat/sticky 1\n`, stderr: "" };
    if (!script.includes("BOAT_CHECKS_DONE")) return { exitCode: 0, stdout: "", stderr: "" };
    const parts = [0, 1].map((i) => {
      const own = new RegExp(`^echo "BOAT_CHECK_REQUIRED ${i} ([^"$]+)"$`, "m").exec(script)?.[1];
      if (own) return `BOAT_CHECK_REQUIRED ${i} ${own}\n${own.split(" ").map((name) => `BOAT_CHECK ${i} ${name} 0`).join("\n")}`;
      return `BOAT_CHECK_REQUIRED ${i} test\nBOAT_CHECK ${i} test 0\nBOAT_CHECK ${i} typecheck none\nBOAT_CHECK ${i} build none`;
    });
    return { exitCode: 0, stdout: `${parts.join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  await sleep(2);
  await e.autoOn();
  await e.task("t_ship", { extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: DOCS }] });
  e.store.insert({ ...e.store.get("t_ship")!, id: "t_rev", role: "review", parentTaskId: "t_ship", status: "done", title: "Review" });
  e.store.addEvent("t_ship", "review-head", JSON.stringify({ reviewId: "t_rev", heads: [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }, { path: DOCS, head: HEAD_DOCS, base: BASE_DOCS, branch: "boat/sticky", commits: 1 }], reason: null }));
  e.store.addEvent("t_ship", "review", "Review t_rev: approve");
  // The record's phase when the push starts.
  const push = e.env.boat.ship.bind(e.env.boat);
  let phaseAtPush: string | null = null;
  e.env.boat.ship = async (...args: Parameters<typeof push>) => {
    phaseAtPush = (JSON.parse((e.db.prepare("SELECT data FROM ship_jobs WHERE task_id = ?").get("t_ship") as { data: string }).data) as { phase: string }).phase;
    return push(...args);
  };
  e.hold();
  assert.match(await e.tool("t_ship"), /^Ship started: checks running/);
  await until("the checks started", () => e.now.checkRuns === 1);
  // The call returned; the checks run in the background job, before anything is pushed.
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.runtime.ships!.running("t_ship")?.phase, "checking");
  e.open();
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  // The check run it waited on: the owner's check in acme/docs' checkout, each repo at its reviewed head.
  const run = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(run.indexOf("bash -c 'make lint'") > run.indexOf(`T='${DOCS}'`), "the owner's check, in acme/docs' checkout");
  assert.ok(run.includes(`'${HEAD_A}'`) && run.includes(`'${HEAD_DOCS}'`), "each repo at its reviewed head");
  // Only then the final gate: the record moved to pushing, and exactly the reviewed commits went out.
  assert.equal(phaseAtPush, "pushing");
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets.map((target) => target.path), [PATH, DOCS]);
  assert.match(e.told.at(-1)!.text, /^\[boat\] Shipped task t_ship "Sticky header": Shipped 2 commits to main/);
  assert.deepEqual(e.autoShip.log.list({ kinds: ["shipped"] })[0]?.checks, [
    { name: "web:test", state: "pass (exit 0)" },
    { name: "web:typecheck", state: "none" },
    { name: "web:build", state: "none" },
    { name: "docs:lint", state: "pass (exit 0)" },
  ]);
});

test("the owner's OK in the task's chat ships past an untouched second repo whose base moved: it pushes nothing there, and Your move notes it", async (t) => {
  const e = await setup(t);
  const DOCS = "/home/user/work/docs";
  const DOCS_BASE = "e".repeat(40);
  const RELEASED = "f".repeat(40);
  // An auto project, but no approving review: only the owner's explicit OK in the chat counts (pinned to the heads it saw).
  await e.autoOn();
  await e.task("t_ship", { extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: DOCS }] });
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_HEAD")) return { exitCode: 0, stdout: "", stderr: "" };
    // The OK binds to the heads read then; the ship's own read fetches (acme/docs's main has a release commit since) and reads each tree.
    const ship = script.includes("BOAT_TREE");
    const lines = [
      `BOAT_HEAD 0 ${HEAD_A} ${BASE_1} boat/sticky 2`,
      `BOAT_HEAD 1 ${DOCS_BASE} ${ship ? RELEASED : DOCS_BASE} boat/sticky 0`,
      ...(ship ? ["BOAT_BEHIND 0 0", "BOAT_TREE 0 clean", "BOAT_BEHIND 1 1", "BOAT_TREE 1 clean"] : []),
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  };
  // The owner's own "Ship it", the message that started this turn, with nothing else reported since.
  e.runtime.turnOrigins!.record({ attempt: "start-turn", thread: { id: "home-web" }, initiator: "user", senderThreadId: null, origin: "app", originPluginId: null, input: { text: "Ship it" }, queuedMessages: [] });
  (e.runtime as { chatApproval: unknown }).chatApproval = async () => ({ ok: true, reason: "", latest: { id: "msg_ship", preview: "Ship it" }, sole: true });
  e.env.boat.shipBase = BASE_1;
  assert.match(await e.tool("t_ship"), /^Ship started/);
  await until("the ship ended", () => e.runtime.ships!.running("t_ship") === null);
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [
    { path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: null } },
    { path: DOCS, baseBranch: "main", expect: { head: DOCS_BASE, base: null, untouched: true } },
  ]);
  const note = "acme/docs main moved since it was approved (approved on eeeeeee, now fffffff); the task didn't change acme/docs, so it didn't block the ship.";
  const [entry] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual([entry?.by, entry?.repo, entry?.detail], ["chat", "acme/web", `you OK'd it in its chat. ${note}`]);
  const rows = collectYourMove({ members: [], asks: [], autoShips: readAutoShips(e.runtime) });
  assert.deepEqual(rows.map((row) => [row.title, row.detail]), [["Shipped with your OK: Sticky header", `Pushed abcdef1 to main; you OK'd it in its chat. ${note}`]]);
});
