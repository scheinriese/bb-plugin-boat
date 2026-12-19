// Auto delivery (docs/team/SPEC.md §5.12): a project the owner set to ship
// automatically ships with no per-item OK, but only after the plugin checked,
// right before the push, that an independent review approved exactly this
// head on exactly this base, and after the plugin ran the checks itself at
// that head. Only the owner's own words in the orchestrator chat turn it on
// (no settings tap: bb can't tell its app from a CLI client); each message
// counts once, and never one from before a Pause; the kill switches stop a
// ship until it's submitted; a change of repos revokes it; Undo reverts
// without force.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { autoShipRpcContract, type AutoShipEntry, type AutoShipProject } from "../contract-auto.ts";
import { ownerConsentSchema, type OwnerConsent } from "../contract-consent.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import { checksHash } from "../src/auto-checks.ts";
import { AutoShip, headCheck, setAutoHoldForTests } from "../src/auto-ship.ts";
import { approvedCheck } from "../src/review-heads.ts";
import { registerAutoShipRpc } from "../src/auto-ship-rpc.ts";
import { ProjectStore, projectInput } from "../src/projects.ts";
import type { Runtime } from "../src/runtime.ts";
import { TaskStore, type Task } from "../src/store.ts";
import { TaskError } from "../src/service.ts";
import { reviewedHeads, shipConsent, shippedBefore, shippedEvidence } from "../src/team/consent.ts";
import { TurnOrigins, type TurnVia } from "../src/turn-origins.ts";
import { BoatError } from "../src/providers/boat/cli.ts";
import { makeService } from "./fakes.ts";

setAutoHoldForTests(40);

const PATH = "/home/user/work/web";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_1 = "c".repeat(40);
const BASE_2 = "d".repeat(40);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the plugin's own check run in the sandbox reports: an exit code per check or none (no such script), or why it couldn't run. */
type Checks = { test: string; typecheck: string; build: string } | { error: string };
const GREEN: Checks = { test: "0", typecheck: "0", build: "none" };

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
  const api: string[][] = [];
  let apiAnswer: (args: string[]) => unknown = () => ({});
  // The pull request GitHub shows now (pr delivery), and what was merged.
  const pr = { facts: null as PullRequestFacts | null, merges: [] as { id: string; head: string }[], ready: 0, reads: 0, onRead: (_n: number): void | Promise<void> => {} };
  const autoShip = new AutoShip({
    db: handle,
    projects,
    service: env.service,
    notify: async (notice) => { notices.push(notice); },
    changed() {},
    warn() {},
    github: {
      pullRequest: async () => {
        pr.reads += 1;
        await pr.onRead(pr.reads);
        if (!pr.facts) throw new Error("no pull requests here");
        return structuredClone(pr.facts);
      },
      markReady: async () => {
        pr.ready += 1;
        if (pr.facts) Object.assign(pr.facts, { draft: false, mergeState: pr.facts.mergeState === "DRAFT" ? "CLEAN" : pr.facts.mergeState });
      },
      api: async (args) => { api.push(args); return apiAnswer(args); },
    },
    merge: (id, facts, signal, guard) => env.service.withMergeClaim(id, async (current) => {
      // As mergeTaskPullRequest does: the guard, then its last word right before the merge.
      const last = await guard(current);
      const live = await env.service.prepareToMerge(current, signal);
      live();
      last?.();
      pr.merges.push({ id, head: facts.head });
      return "merged" as const;
    }),
  });
  // The orchestrator chat as chatApproval reads it: has the owner written since the report, and their newest message.
  const chat: { ok: boolean; reason: string; latest?: { id: string; preview: string }; sole?: boolean } = { ok: false, reason: "the user hasn't written here since the work was reported" };
  const runtime = {
    bb, service: env.service, projects, changed() {}, autoShip, turnOrigins: new TurnOrigins(),
    chatApproval: async () => ({ ...chat }),
  } as unknown as Runtime;
  registerAutoShipRpc(runtime);
  // What the plugin reads in the sandbox now (with a fetch of the base), and what its own check run reports.
  const now = { head: HEAD_A, base: BASE_1, checks: GREEN as Checks, headReads: 0, onHeadRead: (_n: number) => {}, onChecks: () => {} };
  const previous = env.boat.execResult;
  env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) {
      now.headReads += 1;
      now.onHeadRead(now.headReads);
      return { exitCode: 0, stdout: `BOAT_HEAD 0 ${now.head} ${now.base} boat/sticky 2\n`, stderr: "" };
    }
    if (script.includes("BOAT_CHECKS_DONE")) {
      now.onChecks();
      const checks = now.checks;
      if ("error" in checks) return { exitCode: 3, stdout: `BOAT_CHECK_ERROR ${checks.error === "nonode" ? "-" : "0"} ${checks.error}\n`, stderr: "" };
      // What the pinned package.json requires: the checks that ran (here, the ones not "none").
      const required = (["test", "typecheck", "build"] as const).filter((name) => checks[name] !== "none").join(" ");
      return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${required}\nBOAT_CHECK 0 test ${checks.test}\nBOAT_CHECK 0 typecheck ${checks.typecheck}\nBOAT_CHECK 0 build ${checks.build}\nBOAT_CHECKS_DONE\n`, stderr: "" };
    }
    return previous(script);
  };
  const rpc = <T>(method: string, input: unknown, context?: unknown) => harness.behavior.callRpc(method, input, context as never) as Promise<T>;
  async function task(id = "t_ship", extra: Partial<Task> = {}): Promise<Task> {
    const { task: launched } = await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000);
    return store.insert({
      ...launched, id, title: "Sticky header", status: "idle", error: null, delivery: "push", orchestratorThreadId: "home-web", threadId: null,
      repo: "acme/web", repoPath: PATH, baseBranch: "main", branch: "boat/sticky", boatProject: "web",
      finishedAt: new Date(Date.now() - 120_000).toISOString(), notifiedAt: new Date(Date.now() - 90_000).toISOString(), ...extra,
    });
  }
  /** An independent review task of `taskId` that approved `head` on `base` (and its own CHECKS text: whatever it claims). */
  async function review(taskId: string, reviewId: string, head: string, base: string, checks: unknown = { typecheck: "pass", tests: "pass", build: "pass" }) {
    const parent = store.get(taskId)!;
    store.insert({ ...parent, id: reviewId, role: "review", parentTaskId: taskId, status: "done", title: "Review" });
    store.addEvent(taskId, "review-head", JSON.stringify({ reviewId, heads: [{ path: PATH, head, base, branch: "boat/sticky", commits: 2 }], reason: null, checks }));
    store.addEvent(taskId, "review", `Review ${reviewId}: approve`);
  }
  /** boat_ship as the tool runs it, from `threadId`. */
  async function ship(taskId: string, threadId = "home-web") {
    const current = store.get(taskId)!;
    const check = await shipConsent(runtime, threadId, current);
    if (!check.ok) throw new Error(`${check.reason} | ${check.hint ?? ""}`);
    const result = await env.service.shipTask(taskId, { keepOpen: true, approval: check.approval, beforeShip: check.beforeShip }).catch((error: unknown) => {
      check.failed?.(error instanceof Error ? error.message : String(error), shippedBefore(error));
      // What the orchestrator reads: the reason, then the hint.
      throw error instanceof TaskError ? new Error(`${error.message} | ${error.hint ?? ""}`) : error;
    });
    check.ran?.(shippedEvidence(result.shipped), result.shipped);
    return { result, check };
  }
  // The owner's messages in the orchestrator chat, each with its own outline id and the time its turn started.
  let messages = 0;
  const say = (text: string) => ({ id: `msg_${++messages}`, text, at: Date.now() });
  /** boat_delivery_policy's check of the owner's words in their turn, then on. */
  function turnOn(message = say("Turn on auto-ship"), quote = message.text): AutoShipProject {
    const checked = autoShip.ownerWords({
      threadId: "home-web", projectId: "web", quote,
      origin: { initiator: "user", senderThreadId: null, via: "app", pluginId: null, input: message.text, at: message.at },
      latest: { id: message.id, preview: message.text },
    });
    if (!checked.ok) throw new Error(checked.reason);
    return autoShip.enableFromChat(checked.words);
  }
  /**
   * The owner's message in the orchestrator chat, as bb dispatches it: it
   * starts the chat's turn (TurnOrigins) and is their newest message since
   * the report. `sole`: no other work was reported after this task's.
   */
  function ownerSays(text: string, over: { via?: string | null; pluginId?: string | null; initiator?: string; senderThreadId?: string | null; preview?: string; sole?: boolean } = {}) {
    chat.ok = true;
    chat.reason = "";
    chat.latest = { id: `msg_${++messages}`, preview: over.preview ?? text };
    chat.sole = over.sole ?? true;
    runtime.turnOrigins!.record({ attempt: "start-turn", thread: { id: "home-web" }, initiator: over.initiator ?? "user", senderThreadId: over.senderThreadId ?? null, origin: over.via === undefined ? "app" : over.via, originPluginId: over.pluginId ?? null, input: { text }, queuedMessages: [] });
  }
  const enable = async () => {
    const project = turnOn();
    await sleep(60);
    return project;
  };
  // The owner's words come after the project was added (turning on refuses words that don't).
  await sleep(2);
  return { env, store, projects, db: handle, autoShip, runtime, notices, api, rpc, task, review, ship, say, turnOn, ownerSays, enable, now, pr, chat, setApi: (fn: (args: string[]) => unknown) => { apiAnswer = fn; } };
}

/** Wait until the project's ship is in `phase`. */
async function inPhase(e: Awaited<ReturnType<typeof setup>>, phase: "checks" | "hold" | "shipping") {
  for (let i = 0; i < 400 && e.autoShip.state("web").projects[0]?.held[0]?.phase !== phase; i++) await sleep(2);
  assert.equal(e.autoShip.state("web").projects[0]?.held[0]?.phase, phase);
}

test("no settings tap turns it on or resumes it: only the owner's words in the orchestrator chat, after a hold with a push notice", async (t) => {
  const e = await setup(t);
  // bb tells a handler only "a client" for its app and its CLI alike, so there is no such method, from any caller.
  assert.deepEqual(Object.keys(autoShipRpcContract).sort(), ["autoShipState", "disableAutoShip", "pauseAllAutoShips", "pauseAutoShip", "undoAutoShip"]);
  for (const method of ["enableAutoShip", "resumeAutoShip", "resumeAllAutoShips"]) {
    await assert.rejects(e.rpc(method, { projectId: "web" }), /no rpc method/);
    await assert.rejects(e.rpc(method, { projectId: "web" }, { experimental_caller: { kind: "client" } }), /no rpc method/);
  }
  // No consent record a UI handler mints can name a policy.
  assert.equal(ownerConsentSchema.safeParse({ id: "oc_1", channel: "bb-ui", via: "enableAutoShip", subject: { kind: "policy", projectId: "web", mode: "auto" }, at: new Date().toISOString() }).success, false);
  assert.equal(e.projects.get("web")?.delivery, "push");
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  // Before it's on, the per-item OK still applies.
  await assert.rejects(e.ship("t_ship"), /the user hasn't written here/);
  const on = e.turnOn(e.say("ok, turn on auto-ship for this project"), "turn on auto-ship for this project");
  assert.equal(on.state, "starting");
  assert.deepEqual([on.policy?.kind, on.policy?.source, on.policy?.ref, on.policy?.threadId, on.policy?.quote], ["policy", "chat", "msg_1", "home-web", "turn on auto-ship for this project"]);
  assert.deepEqual(on.policy?.scope, [{ repo: "acme/web", baseBranch: "main" }]);
  assert.equal(on.orchestratorThreadId, "home-web");
  assert.deepEqual(e.notices.map((notice) => notice.title), ["Auto-ship turned on for Web app"]);
  assert.match(e.notices[0]!.body, /Settings → Plugins → Harbormaster → Projects → Web app → Delivery/);
  // In its hold nothing ships automatically.
  await assert.rejects(e.ship("t_ship"), /starts at/);
  await sleep(60);
  assert.equal(e.autoShip.state("web").projects[0]?.state, "on");
  const { result, check } = await e.ship("t_ship");
  assert.ok(check.ok && /auto-ship policy pol_\w+ for Web app \(independent review t_rev; checks Harbormaster ran at the reviewed head\)/.test(check.approval));
  // The plugin ran the checks itself, at the reviewed head.
  const run = e.env.boat.execs.find((exec) => exec.script.includes("BOAT_CHECKS_DONE"));
  assert.ok(run?.script.includes(`'${HEAD_A}'`));
  // Pinned: exactly the reviewed head onto exactly the reviewed base.
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]);
  assert.equal(result.shipped.length, 1);
  const [shipped] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual(
    { task: shipped?.taskId, head: shipped?.head, base: shipped?.base, review: shipped?.reviewTaskId, repo: shipped?.repo, checks: shipped?.checks?.map((c) => `${c.name}=${c.state}`) },
    { task: "t_ship", head: HEAD_A, base: BASE_1, review: "t_rev", repo: "acme/web", checks: ["test=pass (exit 0)", "typecheck=pass (exit 0)", "build=none"] },
  );
  // Nothing per item reached the owner.
  assert.equal(e.notices.length, 1);
  assert.deepEqual(e.autoShip.log.list({ projectId: "web" }).map((entry) => entry.kind).reverse(), ["on", "shipped"]);
});

test("a head that isn't the reviewed one or a base that moved refuses; only the plugin's own check run counts, and a red, missing or unrunnable check refuses with an Auto-ship failed row", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await assert.rejects(e.ship("t_ship"), /hasn't approved it, and the user hasn't written here since the work was reported \| Request a new independent review/);
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  e.now.head = HEAD_B;
  await assert.rejects(e.ship("t_ship"), /aren't the ones review t_rev approved \(approved aaaaaaa, now bbbbbbb\)/);
  e.now.head = HEAD_A;
  e.now.base = BASE_2;
  await assert.rejects(e.ship("t_ship"), /acme\/web main moved since review t_rev \(reviewed on ccccccc, now ddddddd\)\. \| Have the task rebase onto the latest main/);
  e.now.base = BASE_1;
  assert.equal(e.autoShip.log.list({ kinds: ["failed"] }).length, 0, "not failures yet: the orchestrator's to fix");
  const refusals: [Checks, RegExp][] = [
    // Red: the exit code the plugin saw.
    [{ test: "1", typecheck: "0", build: "0" }, /the checks the plugin ran failed: test exited 1/],
    [{ test: "0", typecheck: "2", build: "124" }, /typecheck exited 2, build exited 124 \(timed out\)/],
    // Missing: no test script means no test run, so no automatic ship.
    [{ test: "none", typecheck: "none", build: "none" }, /has no test script, and an automatic ship needs a passing test run/],
    // Unrunnable.
    [{ error: "nopackage" }, /couldn't run the checks in \/home\/user\/work\/web: the approved commit has no package\.json/],
    [{ error: "manifest" }, /its package\.json isn't the approved commit's \(something changed it\)/],
    [{ error: "nonode" }, /couldn't run the checks: the sandbox has no node/],
    [{ error: "dirty" }, /the checkout has uncommitted changes/],
    [{ error: "head" }, /HEAD isn't the approved commit/],
  ];
  for (const [checks, why] of refusals) {
    e.now.checks = checks;
    await assert.rejects(e.ship("t_ship"), why);
  }
  // The run itself failing (the sandbox call errored).
  e.now.onChecks = () => { throw new Error("sandbox unreachable"); };
  await assert.rejects(e.ship("t_ship"), /the checks couldn't run in the sandbox \(sandbox unreachable\)/);
  e.now.onChecks = () => {};
  const failed = e.autoShip.log.list({ kinds: ["failed"] });
  assert.equal(failed.length, refusals.length + 1);
  assert.ok(failed.every((entry) => entry.title === "Sticky header" && entry.reviewTaskId === "t_rev" && entry.head === HEAD_A));
  assert.equal(e.notices.filter((notice) => notice.title === "Auto-ship failed: Sticky header").length, refusals.length + 1);
  // What the review agent wrote about its checks never counts, either way.
  e.now.checks = { test: "1", typecheck: "0", build: "0" };
  await e.review("t_ship", "t_rev2", HEAD_A, BASE_1, { typecheck: "pass", tests: "pass", build: "pass" });
  await assert.rejects(e.ship("t_ship"), /test exited 1/);
  // An approval from something that isn't an independent review task of it doesn't count.
  e.store.addEvent("t_ship", "review-head", JSON.stringify({ reviewId: "t_ship", heads: [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }], reason: null, checks: null }));
  e.store.addEvent("t_ship", "review", "Review t_ship: approve");
  await assert.rejects(e.ship("t_ship"), /isn't an independent review task of t_ship/);
  assert.equal(e.env.boat.ships.length, 0);
  // Green from the plugin's own run ships, whatever the review's text said.
  e.now.checks = GREEN;
  await e.review("t_ship", "t_rev3", HEAD_A, BASE_1, { typecheck: "fail", tests: "fail", build: "fail" });
  await e.ship("t_ship");
  assert.equal(e.env.boat.ships.length, 1);
});

test("the dependency install before the checks: every run by default; one that fails refuses the ship with its own reason, never as a failing check; the audit and the task's history log each one, with how long it took; the project's setting reaches the run", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  const scripts: string[] = [];
  // What the run reports for the install, before the checks (src/auto-checks.ts): a failure stops the run there.
  let install = 'BOAT_INSTALL 0 run always pnpm install --frozen-lockfile\nBOAT_INSTALL_DONE 0 1 4\nBOAT_INSTALL_OUT 0  ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with <ROOT>/package.json\n';
  let failing = true;
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE")) return previous(script);
    scripts.push(script);
    if (failing) return { exitCode: 3, stdout: `BOAT_CHECK_REQUIRED 0 test typecheck\n${install}`, stderr: "" };
    const green = previous(script);
    return { ...green, stdout: green.stdout.replace("BOAT_CHECK 0 test", `${install}BOAT_CHECK 0 test`) };
  };
  const refused = await e.ship("t_ship").then(() => null, (error: Error) => error.message);
  assert.match(refused ?? "", /^Not shipped: dependency install failed \(pnpm install --frozen-lockfile\): lockfile is out of date with package\.json\. \| Have the task fix it/);
  assert.doesNotMatch(refused ?? "", /test|build/, "never a failing check");
  assert.match(scripts.at(-1)!, /^INSTALL='always'$/m, "always by default");
  assert.equal(e.env.boat.ships.length, 0);
  const [failed] = e.autoShip.log.list({ kinds: ["failed"] });
  assert.deepEqual(failed?.checks, [{ name: "dependency install", state: "failed: pnpm install --frozen-lockfile (set to always) after 4 s: lockfile is out of date with package.json" }]);
  assert.deepEqual(
    e.store.events("t_ship").filter((event) => event.kind === "dependency-install").map((event) => event.text),
    ["Dependency install before the ship's checks in acme/web: failed: pnpm install --frozen-lockfile (set to always) after 4 s: lockfile is out of date with package.json"],
  );
  // The task fixed it: the install passes in 7 s, and the audit and the history say so; the ship goes on.
  failing = false;
  install = "BOAT_INSTALL 0 run always pnpm install --frozen-lockfile\nBOAT_INSTALL_DONE 0 0 7\n";
  await e.ship("t_ship");
  assert.equal(e.env.boat.ships.length, 1);
  const shippedEntry = (reviewTaskId: string) => e.autoShip.log.list({ kinds: ["shipped"] }).find((entry) => entry.reviewTaskId === reviewTaskId);
  assert.deepEqual(shippedEntry("t_rev")?.checks?.map((check) => `${check.name}=${check.state}`), ["dependency install=ran pnpm install --frozen-lockfile (set to always) in 7 s", "test=pass (exit 0)", "typecheck=pass (exit 0)", "build=none"]);
  assert.equal(e.store.events("t_ship").filter((event) => event.kind === "dependency-install").at(-1)?.text, "Dependency install before the ship's checks in acme/web: ran pnpm install --frozen-lockfile (set to always) in 7 s");
  // The owner turns it off for the project: the next task's run doesn't install, and says so.
  e.projects.save({ ...projectInput(e.projects.get("web")!), dependencyInstall: "off" });
  assert.equal(e.projects.get("web")?.delivery, "auto", "the setting doesn't turn auto-ship off");
  await e.task("t_two");
  await e.review("t_two", "t_rev2", HEAD_A, BASE_1);
  install = "BOAT_INSTALL 0 skip off\n";
  await e.ship("t_two");
  assert.match(scripts.at(-1)!, /^INSTALL='off'$/m);
  assert.equal(e.env.boat.ships.length, 2);
  assert.deepEqual(shippedEntry("t_rev2")?.checks?.map((check) => `${check.name}=${check.state}`), ["dependency install=skipped (off for this project)", "test=pass (exit 0)", "typecheck=pass (exit 0)", "build=none"]);
  assert.equal(e.store.events("t_two").filter((event) => event.kind === "dependency-install").at(-1)?.text, "Dependency install before the ship's checks in acme/web: skipped (off for this project)");
});

test("after a rebase the old approval doesn't match; a new approving review at the new head ships it, with no owner OK", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  // Another ship moved main; the task rebased onto it.
  e.now.head = HEAD_B;
  e.now.base = BASE_2;
  await assert.rejects(e.ship("t_ship"), /aren't the ones review t_rev approved/);
  await e.review("t_ship", "t_rev2", HEAD_B, BASE_2);
  await e.ship("t_ship");
  assert.deepEqual((e.env.boat.ships.at(-1)?.targets[0] as { expect?: unknown } | undefined)?.expect, { head: HEAD_B, base: BASE_2 });
  assert.equal(e.autoShip.log.list({ kinds: ["shipped"] })[0]?.reviewTaskId, "t_rev2");
  assert.equal(e.notices.length, 1, "only the turn-on notice");
});

const DONE = "Nothing to change.\n=== REPORT ===\nSTATUS: done\n=== END REPORT ===";

test("a follow-up turn that leaves the reviewed head as it was keeps the approval, and auto-ship still ships exactly that head", async (t) => {
  const e = await setup(t);
  await e.enable();
  const task = await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  const sent = await e.env.service.followup("t_ship", "Answer the reviewer's question; don't change the code.");
  assert.equal(sent.status, "running");
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Review t_rev: approve");
  e.env.boat.finish(task.conversationId!, DONE);
  await e.env.service.sweep();
  const after = e.store.get("t_ship")!;
  assert.equal(after.status, "idle");
  assert.equal(after.turns, task.turns + 1);
  // Same head: the approval stands, recorded again as of the turn's end.
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Review t_rev: approve");
  assert.match(e.store.latestEvent("t_ship", "review-kept")?.text ?? "", /didn't change the commits review t_rev approved \(aaaaaaa\)/);
  assert.ok(e.store.latestEvent("t_ship", "review-head")!.at >= after.finishedAt!);
  assert.ok(!e.store.events("t_ship", 200).some((event) => /^Changed since/.test(event.text)));
  await e.ship("t_ship");
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]);
  assert.equal(e.autoShip.log.list({ kinds: ["shipped"] })[0]?.reviewTaskId, "t_rev");
});

test("a follow-up that starts while auto-ship's checks run, or in its hold, stops the ship; the turn's end with the head unchanged makes the approval usable again", async (t) => {
  for (const when of ["checks", "hold"] as const) {
    const e = await setup(t);
    await e.enable();
    const task = await e.task();
    await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
    let followup: Promise<Task> | null = null;
    const send = () => { followup ??= e.env.service.followup("t_ship", "Answer the reviewer's question; don't change the code."); };
    if (when === "checks") e.now.onChecks = send;
    const shipping = e.ship("t_ship");
    if (when === "hold") {
      await inPhase(e, "hold");
      send();
      // The follow-up reaches the agent, and the task reads running, before the hold ends.
      assert.equal((await followup!).status, "running");
    }
    await assert.rejects(shipping, new RegExp(`a turn started on task t_ship ${when === "checks" ? "while auto-ship's checks ran" : "in auto-ship's hold"}, and nothing was pushed`));
    assert.equal(e.env.boat.ships.length, 0, `${when}: nothing pushed`);
    assert.equal((await followup!).status, "running");
    // While the turn runs, the approval can't be used: not by auto-ship, not by any ship.
    assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Review t_rev: approve");
    const held = reviewedHeads(e.store, "t_ship");
    assert.equal(held.ok, false);
    assert.match(held.ok ? "" : held.reason, /a turn runs on the task: review t_rev's approval counts again only once that turn ends with the approved commits unchanged/);
    // The turn ends; the head is the approved one: the approval counts again, and auto-ship ships exactly that head.
    e.now.onChecks = () => {};
    e.env.boat.finish(task.conversationId!, DONE);
    await e.env.service.sweep();
    assert.equal(e.store.get("t_ship")!.status, "idle");
    assert.equal(reviewedHeads(e.store, "t_ship").ok, true);
    await e.ship("t_ship");
    assert.deepEqual(e.env.boat.ships.map((ship) => ship.targets), [[{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]], `${when}: one push, of the approved head`);
  }
});

test("auto-ship's last word reads the review approval again: a newer review that lands during the last head read stops the push", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  // The head reads: before the checks, then after the hold. The second one is the last await before the push.
  e.now.onHeadRead = (n) => {
    if (n === 2) e.store.addEvent("t_ship", "review", "Review t_rev2: request-changes");
  };
  await assert.rejects(e.ship("t_ship"), /the task's latest independent review hasn't approved it, and nothing was pushed/);
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.now.headReads, 2);
});

test("a turn whose head moved while a ship waited keeps the approval away after it ends", async (t) => {
  const e = await setup(t);
  await e.enable();
  const task = await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  let followup: Promise<Task> | null = null;
  e.now.onChecks = () => { followup ??= e.env.service.followup("t_ship", "Fix the nit."); };
  await assert.rejects(e.ship("t_ship"), /a turn started on task t_ship while auto-ship's checks ran/);
  await followup;
  e.now.onChecks = () => {};
  e.now.head = HEAD_B;
  e.env.boat.finish(task.conversationId!, DONE);
  await e.env.service.sweep();
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Changed since the last review");
  await assert.rejects(e.ship("t_ship"), /hasn't approved it/);
  assert.equal(e.env.boat.ships.length, 0);
});

test("a turn that moves the head in one repo of a multi-repo task takes the approval away, and boat_ship refuses", async (t) => {
  const e = await setup(t);
  const API = "/home/user/work/api";
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/api", baseBranch: "main" }], delivery: "push" });
  await e.enable();
  const task = await e.task("t_ship", { extraRepos: [{ repo: "acme/api", baseBranch: "main", path: API }] });
  e.store.insert({ ...task, id: "t_rev", role: "review", parentTaskId: "t_ship", status: "done", title: "Review" });
  const heads = [
    { path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 },
    { path: API, head: HEAD_B, base: BASE_1, branch: "boat/sticky", commits: 1 },
  ];
  e.store.addEvent("t_ship", "review-head", JSON.stringify({ reviewId: "t_rev", heads, reason: null, checks: null }));
  e.store.addEvent("t_ship", "review", "Review t_rev: approve");
  // Both repos' heads, as the plugin reads them in the sandbox.
  const api = { head: HEAD_B };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) =>
    script.includes("BOAT_HEAD") ? { exitCode: 0, stdout: `BOAT_HEAD 0 ${e.now.head} ${e.now.base} boat/sticky 2\nBOAT_HEAD 1 ${api.head} ${BASE_1} boat/sticky 1\n`, stderr: "" } : previous(script);
  // A turn that changes neither repo keeps it.
  await e.env.service.followup("t_ship", "Explain the change.");
  e.env.boat.finish(task.conversationId!, DONE);
  await e.env.service.sweep();
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Review t_rev: approve");
  assert.match(e.store.latestEvent("t_ship", "review-kept")?.text ?? "", /\(aaaaaaa, bbbbbbb\)/);
  // A turn that amends the api repo's commit: the approval no longer covers it.
  await e.env.service.followup("t_ship", "Fix the typo in the api.");
  e.env.boat.finish(task.conversationId!, DONE);
  api.head = "e".repeat(40);
  await e.env.service.sweep();
  assert.equal(e.store.get("t_ship")?.status, "idle");
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Changed since the last review");
  await assert.rejects(e.ship("t_ship"), /the task's latest independent review hasn't approved it/);
  assert.equal(e.env.boat.ships.length, 0);
  // Heads that can't be read at a turn's end count as changed too.
  const unread = await e.task("t_dark");
  await e.review("t_dark", "t_rev_dark", HEAD_A, BASE_1);
  e.env.boat.execResult = (script) => (script.includes("BOAT_HEAD") ? { exitCode: 1, stdout: "", stderr: "no checkout" } : previous(script));
  await e.env.service.followup("t_dark", "Look again.");
  e.env.boat.finish(unread.conversationId!, DONE);
  await e.env.service.sweep();
  assert.equal(e.store.latestEvent("t_dark", "review")?.text, "Changed since the last review");
});

test("the kill switches stop a ship on its way: while the checks run, in its hold, and during the last head read before the push", async (t) => {
  const e = await setup(t);
  const rounds = [
    ["hold", () => e.rpc("pauseAutoShip", { projectId: "web" }), "paused"],
    ["hold", () => e.rpc("pauseAllAutoShips", {}), "paused-all"],
    // Off is stricter, so any caller may: another plugin here.
    ["hold", () => e.rpc("disableAutoShip", { projectId: "web" }, { experimental_caller: { kind: "plugin", pluginId: "other" } }), "off"],
    ["checks", () => e.autoShip.pause("web", "settings"), "paused"],
    ["last read", () => e.autoShip.pause("web", "settings"), "paused"],
  ] as const;
  for (const [index, [when, stop, expected]] of rounds.entries()) {
    // Back on for each round: the owner's new words (a pause needs them).
    await sleep(5);
    e.turnOn(e.say(index === 0 ? "Turn on auto-ship" : "Resume auto-ship"));
    await sleep(60);
    const id = `t_round${index}`;
    await e.task(id);
    await e.review(id, `t_rev${index}`, HEAD_A, BASE_1);
    const reads = e.now.headReads;
    e.now.onChecks = when === "checks" ? () => void stop() : () => {};
    // The first read is before the checks and the hold; the second is the last one before the push.
    e.now.onHeadRead = when === "last read" ? (n) => { if (n === reads + 2) void stop(); } : () => {};
    const rejected = assert.rejects(e.ship(id), /paused or turned off for Web app before it shipped, and nothing was pushed/);
    if (when === "hold") {
      await inPhase(e, "hold");
      assert.equal(e.autoShip.state("web").projects[0]?.held[0]?.title, "Sticky header");
      assert.ok(e.autoShip.state("web").projects[0]?.held[0]?.until);
      await stop();
    }
    await rejected;
    assert.equal(e.env.boat.ships.length, 0, `${when}: nothing pushed`);
    assert.ok(e.autoShip.log.list({ kinds: [expected] }).length >= 1);
    assert.equal(e.autoShip.log.list({ kinds: ["stopped"] })[0]?.taskId, id);
    assert.equal(e.autoShip.state("web").projects[0]?.held.length, 0);
    if (expected === "off") assert.equal(e.projects.get("web")?.delivery, "push");
  }
  assert.equal(e.autoShip.log.list({ kinds: ["stopped"] }).length, rounds.length);
});

test("a pause needs the owner's new words: a message used once, or one written before the pause, never turns it on again", async (t) => {
  const e = await setup(t);
  const first = e.say("Turn on auto-ship");
  e.turnOn(first);
  await sleep(60);
  // The owner says it again while it's on: that message is spent too.
  const again = e.say("Turn on auto-ship");
  assert.equal(e.turnOn(again).state, "on");
  // A message the orchestrator hadn't acted on yet when the owner paused.
  const early = e.say("Turn on auto-ship");
  await sleep(5);
  e.autoShip.pause("web", "settings");
  assert.equal(e.autoShip.state("web").projects[0]?.state, "paused");
  for (const old of [first, again]) assert.throws(() => e.turnOn(old), /already used once/);
  assert.throws(() => e.turnOn(early), /wrote that before auto-ship was last paused or turned off/);
  // A proof minted after the pause is spent once: it can't undo the next pause.
  await sleep(5);
  const second = e.say("Resume auto-ship");
  const minted = e.autoShip.ownerWords({ threadId: "home-web", projectId: "web", quote: second.text, origin: { initiator: "user", senderThreadId: null, via: "app", pluginId: null, input: second.text, at: second.at }, latest: { id: second.id, preview: second.text } });
  assert.ok(minted.ok);
  assert.equal(e.autoShip.enableFromChat(minted.words).state, "starting");
  e.autoShip.pause("web", "settings");
  assert.throws(() => e.autoShip.enableFromChat(minted.words), /Only the owner's own words/);
  assert.throws(() => e.turnOn(second), /already used once/);
  // A copy of the proof isn't one.
  assert.throws(() => e.autoShip.enableFromChat({ ...minted.words, messageId: "msg_99" }), /Only the owner's own words/);
  // Pause all, likewise.
  await sleep(5);
  e.turnOn(e.say("Resume auto-ship"));
  const beforeAll = e.say("Turn on auto-ship");
  await sleep(5);
  await e.rpc("pauseAllAutoShips", {});
  assert.throws(() => e.turnOn(beforeAll), /before auto-ship was last paused/);
  // New words after the pause resume it, after a new hold.
  await sleep(5);
  const resume = e.say("Resume auto-ship");
  assert.equal(e.turnOn(resume).state, "starting");
  assert.equal(e.autoShip.log.list({ kinds: ["resumed"] }).length, 3);
  // Turn off, then the resuming message again: refused; a new one: on.
  e.autoShip.turnOff("web", "settings");
  assert.throws(() => e.turnOn(resume), /already used once/);
  await sleep(5);
  assert.equal(e.turnOn(e.say("Turn auto-ship back on")).state, "starting");
});

test("the owner's words must be an unambiguous command in their own turn, in this project's orchestrator chat", async (t) => {
  const e = await setup(t);
  const words = (text: string, over: { threadId?: string; initiator?: string; senderThreadId?: string | null; via?: TurnVia; pluginId?: string | null; preview?: string; quote?: string } = {}) => {
    const message = e.say(text);
    return e.autoShip.ownerWords({
      threadId: over.threadId ?? "home-web", projectId: "web", quote: over.quote ?? text,
      origin: { initiator: over.initiator ?? "user", senderThreadId: over.senderThreadId ?? null, via: over.via === undefined ? "app" : over.via, pluginId: over.pluginId ?? null, input: text, at: message.at },
      latest: { id: message.id, preview: over.preview ?? text },
    });
  };
  for (const [text, why] of [
    ["Do not turn on auto-ship", /says not to/],
    ["Don't turn on auto-ship yet", /says not to/],
    ["Should I turn on auto-ship?", /asks a question/],
    ["turn on auto-ship if the tests pass", /conditional/],
    ["The reviewer said: turn on auto-ship", /reports what someone else said/],
    ["\"Turn on auto-ship\"", /quotes something/],
    ["> Turn on auto-ship", /quotes something/],
    ["`turn on auto-ship`", /quotes something/],
    ["Get me an automobile", /the whole message must be the command itself/],
    ["auto-ship sounds interesting", /the whole message must be the command itself/],
    ["Turn on auto-ship. Actually, no.", /says not to/],
    ["Turn on auto-ship. Wait.", /says not to/],
    // The reviewer's repros: a request to explain, and a curly apostrophe.
    ["Explain how to turn on auto-ship", /asks a question or for an explanation/],
    ["Don\u2019t turn on auto-ship", /says not to/],
    ["Don\u02BCt turn on auto-ship", /says not to/],
    ["Do\u200Bn't turn on auto-ship", /says not to/],
    ["Ｄｏｎ’ｔ turn on auto-ship", /says not to/],
    ["I want to know how to turn on auto-ship", /asks a question or for an explanation/],
    ["Turn on auto-ship and tell me what it does", /asks a question or for an explanation/],
    ["We could turn on auto-ship", /could or should happen/],
    ["Let us turn on auto-ship for the billing project", /the whole message must be the command itself/],
    ["Turn on auto-ship and push everything", /the whole message must be the command itself/],
  ] as const) {
    const checked = words(text);
    assert.equal(checked.ok, false, text);
    assert.match((checked as { reason: string }).reason, why, text);
  }
  // Not the owner's turn, not their latest message, not this project's chat, not their words.
  assert.match((words("Turn on auto-ship", { initiator: "agent" }) as { reason: string }).reason, /this turn wasn't started by them/);
  assert.match((words("Turn on auto-ship", { senderThreadId: "thr_other" }) as { reason: string }).reason, /this turn wasn't started by them/);
  assert.match((words("Turn on auto-ship", { preview: "thanks" }) as { reason: string }).reason, /isn't it/);
  assert.match((words("Turn on auto-ship", { threadId: "home-other" }) as { reason: string }).reason, /this chat isn't it/);
  assert.match((words("Turn on auto-ship", { quote: "Turn on auto-ship for everything" }) as { reason: string }).reason, /Quote the owner's command verbatim/);
  // A message bb says came through its CLI, the SDK or a mixed group, or one a plugin sent (bb names the
  // plugin, Harbormaster's own included, with or without an origin): never the owner's typing.
  for (const over of [{ via: "cli" }, { via: "sdk" }, { via: "mixed" }, { via: "plugin", pluginId: "boat" }, { via: null, pluginId: "another-plugin" }, { via: "app", pluginId: "mixed" }] as const)
    assert.match((words("Turn on auto-ship", over) as { reason: string }).reason, /not typed in bb by them/, JSON.stringify(over));
  // Theirs from bb's web app or their phone: no plugin named, whatever origin bb gives it.
  for (const via of [null, "plugin"] as const) assert.equal(words("Turn on auto-ship", { via }).ok, true, String(via));
  assert.equal(e.projects.get("web")?.delivery, "push");
  assert.equal(e.autoShip.log.list().length, 0);
});

test("hard limits: only the task's orchestrator chat, only the project's repos and base branch", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  await assert.rejects(e.ship("t_ship", "home-other"), /only the task's own orchestrator chat ships it automatically/);
  // A repo outside the project rides along: the owner's call.
  await e.task("t_extra", { extraRepos: [{ repo: "acme/billing", baseBranch: "main", path: "/home/user/work/billing" }] });
  await e.review("t_extra", "t_rev_extra", HEAD_A, BASE_1);
  await assert.rejects(e.ship("t_extra"), /acme\/billing \(base main\) isn't one of Web app's repos/);
  // Another base branch isn't the project's: per-item OK only.
  await e.task("t_release", { baseBranch: "release" });
  await e.review("t_release", "t_rev_release", HEAD_A, BASE_1);
  await assert.rejects(e.ship("t_release"), /the user hasn't written here/);
  // A second project with the same repo and base that doesn't ship automatically: the stricter one wins.
  e.projects.save({ id: "web-2", name: "Web again", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  await assert.rejects(e.ship("t_ship"), /the user hasn't written here/);
  assert.equal(e.env.boat.ships.length, 0);
});

test("the policy covers the repos and base branches it was approved for: changing them revokes it, stops what's on its way and tells the owner", async (t) => {
  const e = await setup(t);
  await e.enable();
  // Saving the same repos (another field) keeps it.
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], instructions: "Be brief." });
  assert.equal(e.autoShip.state("web").projects[0]?.state, "on");
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  // A ship in its hold when a repo is added (Project settings, the CLI or an import).
  const rejected = assert.rejects(e.ship("t_ship"), /nothing was pushed/);
  await inPhase(e, "hold");
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/billing", baseBranch: "main" }] });
  await rejected;
  assert.equal(e.env.boat.ships.length, 0);
  assert.equal(e.projects.get("web")?.delivery, "push");
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
  const [off] = e.autoShip.log.list({ kinds: ["off"] });
  assert.deepEqual([off?.by, /repos or base branches changed/.test(off?.detail ?? "")], ["plugin", true]);
  assert.equal(e.notices.at(-1)?.title, "Auto-ship turned off for Web app");
  // A changed base branch, likewise.
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }] });
  await sleep(5);
  e.turnOn(e.say("Turn on auto-ship"));
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "release" }] });
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
  assert.equal(e.autoShip.log.list({ kinds: ["off"] }).length, 2);
});

test("a project's own checks: the policy covers exactly them, its ships run exactly them, and a change turns auto-ship off and tells the owner", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  const E2E = { name: "e2e", command: "pnpm e2e --grep 'tag pill'" };
  // The sandbox runs the project's checks honestly: each one the script names, with the exit code in `codes`.
  const codes: Record<string, number> = {};
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE") || !script.includes("bash -c")) return previous(script);
    const names = [...script.matchAll(/^echo "BOAT_CHECK 0 (\S+) \$CODE"$/gm)].map((match) => match[1]!);
    return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${names.join(" ")}\n${names.map((name) => `BOAT_CHECK 0 ${name} ${codes[name] ?? 0}`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  // The owner sets them (bb boat project set --check, from their terminal); they hear of it, whoever did.
  const early = e.say("Turn on auto-ship");
  await sleep(2);
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT, E2E] });
  assert.equal(e.notices.at(-1)?.title, "Checks changed for Web app");
  assert.equal(e.notices.at(-1)!.body, "Its checks are now the project's own: unit (pnpm test:unit), e2e (pnpm e2e --grep 'tag pill'). If that wasn't you, set them again from your terminal (bb boat project set web --check).");
  // Words written before they changed don't cover them.
  assert.throws(() => e.turnOn(early), /Web app's checks changed after the owner wrote that, so their words don't cover them/);
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
  await sleep(2);
  // Turned on, the policy covers exactly them, and the notice names them.
  const on = e.turnOn();
  assert.deepEqual(on.policy?.checks, [UNIT, E2E]);
  assert.match(e.notices.at(-1)!.body, /after an independent review approves it and its checks pass\. Its checks are the project's own: unit \(pnpm test:unit\), e2e \(pnpm e2e --grep 'tag pill'\)\. Cancel or pause/);
  await sleep(60);
  await e.task("t_one");
  await e.review("t_one", "t_rev1", HEAD_A, BASE_1);
  await e.ship("t_one");
  // The run was theirs, every one, in order: never package.json's.
  const run = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(run.includes(`bash -c 'pnpm test:unit'`) && run.includes(`bash -c 'pnpm e2e --grep '\\''tag pill'\\'''`), run);
  assert.ok(run.indexOf("pnpm test:unit") < run.indexOf("pnpm e2e"));
  assert.doesNotMatch(run, /npm run --silent/);
  const [shipped] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual(shipped?.checks, [{ name: "unit", state: "pass (exit 0)" }, { name: "e2e", state: "pass (exit 0)" }]);
  // A failing one refuses, as any check.
  codes.e2e = 1;
  await e.task("t_red");
  await e.review("t_red", "t_rev2", HEAD_A, BASE_1);
  await assert.rejects(e.ship("t_red"), /the checks the plugin ran failed: e2e exited 1/);
  delete codes.e2e;
  // A change while a ship holds: auto-ship turns off, the ship stops, the owner hears why.
  await e.task("t_two");
  await e.review("t_two", "t_rev3", HEAD_A, BASE_1);
  const ships = e.env.boat.ships.length;
  const rejected = assert.rejects(e.ship("t_two"), /nothing was pushed/);
  await inPhase(e, "hold");
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await rejected;
  assert.equal(e.env.boat.ships.length, ships);
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
  const [off] = e.autoShip.log.list({ kinds: ["off"] });
  assert.deepEqual([off?.by, off?.detail], ["plugin", "Turned off: its checks changed. Only the owner's new words in the chat turn it on for the project as it is now."]);
  // Two notices: why auto-ship is off, and what the checks are now.
  assert.deepEqual(e.notices.slice(-2).map((notice) => [notice.title, notice.body]), [
    ["Auto-ship turned off for Web app", "Its checks changed, so the owner's approval no longer covers it."],
    ["Checks changed for Web app", "Its checks are now the project's own: unit (pnpm test:unit). If that wasn't you, set them again from your terminal (bb boat project set web --check)."],
  ]);
  // The owner's new words cover the new checks; going back to package.json's (--check none) is a change too.
  await sleep(5);
  assert.deepEqual(e.turnOn(e.say("Turn on auto-ship")).policy?.checks, [UNIT]);
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [] });
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
  assert.match(e.notices.at(-1)!.body, /^Its checks are now the approved commit's package\.json scripts \(test, typecheck, build\)\./);
  await sleep(5);
  assert.equal(e.turnOn(e.say("Turn on auto-ship")).policy?.checks, undefined);
  assert.match(e.notices.at(-1)!.body, /Its checks are the approved commit's package\.json scripts \(test, typecheck, build\)\. Cancel or pause/);
  // A change together with another (delivery named, say) still says the checks changed, and what they are now.
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await sleep(5);
  e.turnOn(e.say("Turn on auto-ship"));
  e.projects.save({ ...projectInput(e.projects.get("web")!), delivery: "push" }, { checks: [{ name: "unit", command: "true" }] });
  assert.deepEqual(e.notices.slice(-2).map((notice) => [notice.title, notice.body]), [
    ["Auto-ship turned off for Web app", "Delivery set to push and its checks changed, so the owner's approval no longer covers it."],
    ["Checks changed for Web app", "Its checks are now the project's own: unit (true). If that wasn't you, set them again from your terminal (bb boat project set web --check)."],
  ]);
  // Removed and added again: a new project, whose checks the owner's earlier words don't cover; removing it says so.
  await sleep(2);
  const before = e.say("Turn on auto-ship");
  await sleep(2);
  e.projects.delete("web");
  assert.deepEqual([e.notices.at(-1)?.title, e.notices.at(-1)?.body], ["Checks changed for Web app", "Web app was removed, and its own checks with it: unit (true). If that wasn't you, add it again from your terminal."]);
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  assert.throws(() => e.turnOn(before), /Web app was added after the owner wrote that, so their words don't cover it/);
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off");
});

test("review repro: a ship the owner OK'd in the chief's chat checks the bound checks' hash in its last word, in the step that spends the approval", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE") || !script.includes("bash -c")) return previous(script);
    const names = [...script.matchAll(/^echo "BOAT_CHECK 0 (\S+) \$CODE"$/gm)].map((match) => match[1]!);
    return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${names.join(" ")}\n${names.map((name) => `BOAT_CHECK 0 ${name} 0`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  await sleep(2);
  // The owner's OK in the chief's chat, as src/team/consent.ts hands it over: bound to the head, the review and the checks.
  const heads = [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }];
  let spent = 0;
  const work = (checks: string | undefined) => ({
    id: "oc_test", subject: { kind: "ship" as const, taskId: "t_ship", reviewId: "t_rev", heads, ...(checks === undefined ? {} : { checks }) },
    writtenAt: Date.now(), problem: () => null, spend: () => { spent += 1; }, settle: () => {},
  });
  // Bound to other checks, or to none (a record from before): refused before anything runs.
  for (const checks of [checksHash(null), undefined]) {
    const refused = e.autoShip.approvedShip(e.store.get("t_ship")!, work(checks));
    assert.equal(refused.ok, false);
    assert.match((refused as { reason: string }).reason, /the checks it would run aren't the ones the owner's OK in the chief's chat covered/);
  }
  // Bound to these: the checks run; then a write that changes them without a save (so no time of change) lands
  // right before the push. The last word refuses, and spends nothing.
  const check = e.autoShip.approvedShip(e.store.get("t_ship")!, work(checksHash([UNIT])));
  assert.ok(check.ok);
  const guard = await check.beforeShip!(e.store.get("t_ship")!);
  const run = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(run.includes(`bash -c 'pnpm test:unit'`));
  const project = e.projects.get("web")!;
  e.db().prepare(`UPDATE projects SET data = ? WHERE id = ?`).run(JSON.stringify({ ...project, checks: [{ name: "unit", command: "true" }] }), "web");
  assert.equal(e.projects.get("web")!.checksAt, project.checksAt, "no time of change to go by");
  assert.throws(() => guard!.live!(), /the checks it would run aren't the ones the owner's OK in the chief's chat covered/);
  assert.equal(spent, 0);
  // As they were: the last word spends it.
  e.db().prepare(`UPDATE projects SET data = ? WHERE id = ?`).run(JSON.stringify(project), "web");
  guard!.live!();
  assert.equal(spent, 1);
});

test("in an auto project a ship by hand needs the owner's own command to ship that item, in the turn it started, pinned to the head it saw; nothing else overrides the guards", async (t) => {
  const e = await setup(t);
  await e.enable();
  e.autoShip.pause("web", "settings");
  await e.task();
  // The reviewer's repros: an unreviewed task in a paused project, and a question or a request to explain after the report.
  for (const text of [
    "What does the new button do?", "Explain how the ship button works.", "Explain how to ship it", "Can you ship it", "Don\u2019t ship it yet",
    "Don't ship it yet", "Should we ship this?", "ship it after lunch", "The reviewer said ship it", "> ship it", "Ship \u201Cit\u201D",
    "shipping containers are neat", "I think we should ship it", "Ship it and explain the change", "ship the other one", "Ship t_other",
    "Looks good", "Approved",
  ]) {
    e.ownerSays(text);
    await assert.rejects(e.ship("t_ship"), /auto-ship is paused for Web app, and the owner's newest message here isn't an explicit OK to ship/, text);
  }
  // Not the owner's own turn: bb says it came through its CLI or the SDK, a plugin sent it (bb names it), a mixed group, an agent or another chat.
  for (const over of [{ via: "cli" }, { via: "sdk" }, { via: "plugin", pluginId: "boat" }, { via: null, pluginId: "another-plugin" }, { via: "mixed" }, { initiator: "agent" }, { senderThreadId: "thr_other" }]) {
    e.ownerSays("Ship it", over);
    await assert.rejects(e.ship("t_ship"), /an OK by hand must be their own message that started this turn/, JSON.stringify(over));
  }
  // Their newest message isn't the one that started this turn (an older one, or one cut short): not explicit.
  e.ownerSays("Ship it", { preview: "Looks fine to me, ship\u2026" });
  await assert.rejects(e.ship("t_ship"), /it isn't the message that started this turn/);
  // Other work was reported here since: "Ship it" doesn't say which; neither does the title.
  e.ownerSays("Ship it", { sole: false });
  await assert.rejects(e.ship("t_ship"), /other work was reported here since, so only the task's id says which; they must name it \("Ship t_ship"\)/);
  e.ownerSays("Ship Sticky header", { sole: false });
  await assert.rejects(e.ship("t_ship"), /isn't an explicit OK to ship t_ship \(the whole message must be the command to ship it/);
  // Re-review repro: an older unreviewed task titled "Ship", in this paused project, after another task reported: "Ship it" isn't about it.
  await e.task("t_titled", { title: "Ship" });
  e.ownerSays("Ship it", { sole: false });
  await assert.rejects(e.ship("t_titled"), /auto-ship is paused for Web app, and the owner's newest message here isn't an explicit OK to ship t_titled: other work was reported here since/);
  // A task of this auto project its policy doesn't cover (another base) needs the same command, never just any message.
  await e.task("t_release", { baseBranch: "release" });
  for (const text of ["Explain how the ship button works.", "Ship it to main", "Looks good"]) {
    e.ownerSays(text);
    await assert.rejects(e.ship("t_release"), /isn't an explicit OK to ship t_release/, text);
  }
  // Nothing since the report: no OK at all.
  e.chat.ok = false;
  e.chat.reason = "the user hasn't written here since the work was reported";
  delete e.chat.latest;
  await assert.rejects(e.ship("t_ship"), /auto-ship is paused for Web app, and the user hasn't written here/);
  assert.equal(e.env.boat.ships.length, 0);
  // An explicit command ships exactly the commits it saw, never a rebased one. A null origin (bb gives none for some of its own sends) counts.
  e.ownerSays("Ship it!", { via: null });
  const { check } = await e.ship("t_ship");
  assert.ok(check.ok && /explicit OK, bound to aaaaaaa/.test(check.approval));
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: null } }]);
  // Naming the task works after other reports; a commit after the OK: refused, nothing pushed.
  await e.task("t_two");
  e.ownerSays("LGTM, ship t_two to main", { sole: false });
  const consent = await shipConsent(e.runtime, "home-web", e.store.get("t_two")!);
  assert.ok(consent.ok, consent.ok ? "" : consent.reason);
  e.now.head = HEAD_B;
  await assert.rejects(e.env.service.shipTask("t_two", { keepOpen: true, approval: consent.approval, beforeShip: consent.beforeShip }), /changed since the owner's OK \(approved aaaaaaa, now bbbbbbb\)/);
  // A fetch or read that fails in the sandbox says so (try again), never that the commits changed.
  e.now.head = HEAD_A;
  e.now.onHeadRead = () => { throw new Error("fatal: unable to access the remote"); };
  await assert.rejects(e.env.service.shipTask("t_two", { keepOpen: true, approval: consent.approval, beforeShip: consent.beforeShip }), (error: Error) =>
    /couldn't read the task's commits in its sandbox \(or fetch their base\); nothing was pushed\. Try again\./.test(error.message) && !/changed/.test(error.message));
  e.now.onHeadRead = () => {};
  assert.equal(e.env.boat.ships.length, 1);
  // While auto is on, an unreviewed task likewise needs that command, not just any message.
  await sleep(5);
  e.turnOn(e.say("Resume auto-ship"));
  await sleep(60);
  e.now.head = HEAD_A;
  e.ownerSays("Explain how the ship button works.");
  await assert.rejects(e.ship("t_two"), /hasn't approved it, and the owner's newest message here isn't an explicit OK to ship/);
  assert.equal(e.env.boat.ships.length, 1);
});

test("re-review repro: in a project on release, \"Ship it to main\" doesn't ship a task to release; its own base or \"the base\" does", async (t) => {
  const e = await setup(t);
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "release" }], delivery: "push" });
  await e.enable();
  e.autoShip.pause("web", "settings");
  await e.task("t_rel", { baseBranch: "release" });
  for (const text of ["Ship it to main", "Ship it to master", "Ship t_rel to main"]) {
    e.ownerSays(text);
    await assert.rejects(e.ship("t_rel"), /auto-ship is paused for Web app, and the owner's newest message here isn't an explicit OK to ship t_rel \(it says to ship to (main|master), but t_rel ships to release\)/, text);
  }
  // Review round 4 repro: a title that reads as a target ("To main", "Fix login to main") never swallows it, even as the sole report.
  await e.task("t_tomain", { baseBranch: "release", title: "To main" });
  e.ownerSays("Ship to main", { sole: true });
  await assert.rejects(e.ship("t_tomain"), /isn't an explicit OK to ship t_tomain \(it says to ship to main, but t_tomain ships to release\)/);
  await e.task("t_fixlogin", { baseBranch: "release", title: "Fix login to main" });
  e.ownerSays("Ship fix login to main", { sole: true });
  await assert.rejects(e.ship("t_fixlogin"), /isn't an explicit OK to ship t_fixlogin \(the whole message must be the command to ship it/);
  assert.equal(e.env.boat.ships.length, 0);
  e.ownerSays("Ship it to release");
  await e.ship("t_rel");
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "release", expect: { head: HEAD_A, base: null } }]);
});

test("a push that fails after its last check is recorded and the owner hears about it", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  e.env.boat.shipError = Object.assign(new Error("Couldn't ship: the push was refused (protected branch)"), { code: "ship_push" });
  await assert.rejects(e.ship("t_ship"));
  const [failed] = e.autoShip.log.list({ kinds: ["failed"] });
  assert.match(failed?.detail ?? "", /push was refused/);
  assert.equal(e.notices.at(-1)?.title, "Auto-ship failed: Sticky header");
});

/** The launch e.task() copies stays running in the sandbox; a renewal never stops a sandbox another task works in. */
function idleOthers(e: Awaited<ReturnType<typeof setup>>, task: Task) {
  for (const other of e.store.liveSandboxTasks(task.sandboxId!)) if (other.id !== task.id) e.store.update(other.id, { status: "idle" });
}

test("an expired sandbox GitHub login is renewed with a stop and resume before the checks, and the ship pushes exactly the approved head, once", async (t) => {
  const e = await setup(t);
  await e.enable();
  const task = await e.task();
  idleOthers(e, task);
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  e.env.boat.login = { valid: false, expiresAt: null };
  const resume = e.env.boat.resume.bind(e.env.boat);
  e.env.boat.resume = async (...args: Parameters<typeof resume>) => {
    await resume(...args);
    e.env.boat.login = { valid: true, expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString() };
  };
  const mark = e.env.boat.calls.length;
  // The checks and the head reads come after the renewal: they see the sandbox as it came back.
  let readsAtStop = -1;
  const stop = e.env.boat.stop.bind(e.env.boat);
  e.env.boat.stop = async (...args: Parameters<typeof stop>) => {
    readsAtStop = e.now.headReads;
    return stop(...args);
  };
  await e.ship("t_ship");
  const lifecycle = e.env.boat.calls.slice(mark).filter((call) => /^(stop|resume) /.test(call));
  assert.equal(lifecycle.length, 2, lifecycle.join(", "));
  assert.equal(lifecycle[0], `stop ${task.sandboxId}`);
  assert.equal(readsAtStop, 0, "no head read or check ran before the renewal");
  assert.ok(e.now.headReads > 0);
  assert.equal(e.env.boat.ships.length, 1);
  assert.deepEqual(e.env.boat.ships[0]?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]);
  assert.equal(e.autoShip.log.list({ kinds: ["shipped"] })[0]?.reviewTaskId, "t_rev");
  // A renewed login doesn't touch the approval.
  assert.equal(e.store.latestEvent("t_ship", "review")?.text, "Review t_rev: approve");
});

test("a renewal that brings the sandbox back on a different head doesn't ship: the pinned head check refuses", async (t) => {
  const e = await setup(t);
  await e.enable();
  idleOthers(e, await e.task());
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  e.env.boat.login = { valid: false, expiresAt: null };
  const resume = e.env.boat.resume.bind(e.env.boat);
  e.env.boat.resume = async (...args: Parameters<typeof resume>) => {
    await resume(...args);
    e.env.boat.login = { valid: true, expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString() };
    e.now.head = HEAD_B;
  };
  await assert.rejects(e.ship("t_ship"), /aren't the ones review t_rev approved/);
  assert.equal(e.env.boat.ships.length, 0);
});

test("re-review: a ship across repos that lands in one and fails in the next logs the landed repo as shipped (with Undo) and the failure", async (t) => {
  const e = await setup(t);
  const BILLING = "/home/user/work/billing";
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/billing", baseBranch: "main" }], delivery: "push" });
  await e.enable();
  await e.task("t_both", { extraRepos: [{ repo: "acme/billing", baseBranch: "main", path: BILLING }] });
  // An independent review approved both repos' heads; the sandbox shows them, and the plugin's tests pass in both.
  e.store.insert({ ...e.store.get("t_both")!, id: "t_rev_both", role: "review", parentTaskId: "t_both", status: "done", title: "Review" });
  e.store.addEvent("t_both", "review-head", JSON.stringify({ reviewId: "t_rev_both", heads: [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }, { path: BILLING, head: HEAD_B, base: BASE_2, branch: "boat/sticky", commits: 1 }], reason: null, checks: {} }));
  e.store.addEvent("t_both", "review", "Review t_rev_both: approve");
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) return { exitCode: 0, stdout: `BOAT_HEAD 0 ${HEAD_A} ${BASE_1} boat/sticky 2\nBOAT_HEAD 1 ${HEAD_B} ${BASE_2} boat/sticky 1\n`, stderr: "" };
    if (script.includes("BOAT_CHECKS_DONE"))
      return { exitCode: 0, stdout: `${[0, 1].map((i) => `BOAT_CHECK_REQUIRED ${i} test\nBOAT_CHECK ${i} test 0\nBOAT_CHECK ${i} typecheck none\nBOAT_CHECK ${i} build none`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
    return previous(script);
  };
  // acme/web lands; the push to acme/billing is refused.
  e.env.boat.shipError = Object.assign(new BoatError(`Couldn't ship ${BILLING} → main: the push was refused (protected branch). Already shipped: ${PATH} → main.`, { code: "ship_push" }), {
    shipped: [{ path: PATH, baseBranch: "main", sha: "abcdef1234567890", commits: 2 }],
  });
  await assert.rejects(e.ship("t_both"), /the push was refused/);
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets.map((target) => target.path), [PATH, BILLING]);
  const shipped = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual(shipped.map((entry) => [entry.taskId, entry.repo, entry.baseBranch, entry.head, entry.base, entry.landedSha, entry.reviewTaskId]), [["t_both", "acme/web", "main", HEAD_A, BASE_1, "abcdef1234567890", "t_rev_both"]]);
  assert.equal(shipped[0]!.undoneAt, null, "Your move offers Undo for it");
  const [failed] = e.autoShip.log.list({ kinds: ["failed"] });
  assert.match(failed?.detail ?? "", /billing → main: the push was refused \(protected branch\)\. Already shipped: \/home\/user\/work\/web → main/);
  assert.equal(e.notices.at(-1)?.title, "Auto-ship failed: Sticky header");
  // The task's history says what landed, too.
  assert.match(e.store.latestEvent("t_both", "shipped-partly")?.text ?? "", /^Shipped 2 commits to main \(abcdef1\) before it stopped/);
});

test("checks per repo: a task across two repos ships when one has no package.json (the audit says no checks are defined there); the project's checks run only in the repo they name", async (t) => {
  const e = await setup(t);
  const DOCS = "/home/user/work/docs";
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/docs", baseBranch: "main" }], delivery: "push" });
  // The sandbox: both heads; and each repo's part of the check run as the script asks for it: the project's checks
  // it names there, else package.json's (acme/web has one, acme/docs has none).
  const previous = e.env.boat.execResult;
  /** Whether acme/web's commit has a package.json (else neither repo has checks unless the project gives some). */
  let webPackage = true;
  e.env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) return { exitCode: 0, stdout: `BOAT_HEAD 0 ${HEAD_A} ${BASE_1} boat/sticky 2\nBOAT_HEAD 1 ${HEAD_B} ${BASE_2} boat/sticky 1\n`, stderr: "" };
    if (!script.includes("BOAT_CHECKS_DONE")) return previous(script);
    const parts = [0, 1].map((i) => {
      const own = new RegExp(`^echo "BOAT_CHECK_REQUIRED ${i} ([^"$]+)"$`, "m").exec(script)?.[1];
      if (own) return `BOAT_CHECK_REQUIRED ${i} ${own}\n${own.split(" ").map((name) => `BOAT_CHECK ${i} ${name} 0`).join("\n")}`;
      return i === 0 && webPackage ? "BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test 0\nBOAT_CHECK 0 typecheck none\nBOAT_CHECK 0 build none" : `BOAT_CHECK_NONE_DEFINED ${i}`;
    });
    return { exitCode: 0, stdout: `${parts.join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  const both = async (id: string, reviewId: string) => {
    await e.task(id, { extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: DOCS }] });
    e.store.insert({ ...e.store.get(id)!, id: reviewId, role: "review", parentTaskId: id, status: "done", title: "Review" });
    e.store.addEvent(id, "review-head", JSON.stringify({ reviewId, heads: [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }, { path: DOCS, head: HEAD_B, base: BASE_2, branch: "boat/sticky", commits: 1 }], reason: null, checks: {} }));
    e.store.addEvent(id, "review", `Review ${reviewId}: approve`);
  };
  await e.enable();
  // The repro: the second repo has no package.json. It ships, and the audit says so for that repo.
  await both("t_both", "t_rev_both");
  await e.ship("t_both");
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets.map((target) => target.path), [PATH, DOCS]);
  const run = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(run.includes(`'${HEAD_A}'`) && run.includes(`'${HEAD_B}'`), "each repo at its reviewed head");
  assert.ok(run.includes(`BASE='${BASE_1}'`) && run.includes(`BASE='${BASE_2}'`), "each on the base its review recorded, which must have no package.json either");
  const shipped = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.ok(shipped.length > 0);
  for (const entry of shipped)
    assert.deepEqual(entry.checks, [
      { name: "web:test", state: "pass (exit 0)" },
      { name: "web:typecheck", state: "none" },
      { name: "web:build", state: "none" },
      { name: "docs", state: "no checks defined for acme/docs" },
    ]);
  // Never on the review alone: a ship where no repo has checks to run is refused, and the owner hears why.
  webPackage = false;
  const ships = e.env.boat.ships.length;
  await both("t_none", "t_rev_none");
  await assert.rejects(e.ship("t_none"), /Not shipped: none of the repos it lands in has checks to run .*a ship needs at least one checked repo/);
  assert.equal(e.env.boat.ships.length, ships, "nothing was pushed");
  const [failed] = e.autoShip.log.list({ kinds: ["failed"] });
  assert.deepEqual([failed?.taskId, failed?.checks], ["t_none", [{ name: "web", state: "no checks defined for acme/web" }, { name: "docs", state: "no checks defined for acme/docs" }]]);
  assert.equal(e.notices.at(-1)?.title, "Auto-ship failed: Sticky header");
  webPackage = true;
  // The owner's checks for acme/docs: they run there, and only there; acme/web still runs its package.json's.
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [{ name: "lint", command: "make lint", repo: "acme/docs" }] });
  assert.equal(e.autoShip.state("web").projects[0]?.state, "off", "a change of the checks turns it off");
  assert.match(e.notices.at(-1)!.body, /lint in acme\/docs \(make lint\); in a repo they don't name, the approved commit's package\.json scripts \(none without one\)/);
  await sleep(2);
  const on = await e.enable();
  assert.deepEqual(on.policy?.checks, [{ name: "lint", command: "make lint", repo: "acme/docs" }], "the policy covers where each runs");
  await both("t_lint", "t_rev_lint");
  await e.ship("t_lint");
  const scoped = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(scoped.indexOf("bash -c 'make lint'") > scoped.indexOf(`T='${DOCS}'`), "in acme/docs' checkout");
  assert.equal(scoped.match(/bash -c 'make lint'/g)?.length, 1, "once");
  assert.ok(scoped.indexOf("npm run --silent") > scoped.indexOf(`T='${PATH}'`) && scoped.indexOf("npm run --silent") < scoped.indexOf(`T='${DOCS}'`), "package.json's in acme/web's");
  assert.deepEqual(e.autoShip.log.list({ kinds: ["shipped"] })[0]?.checks, [
    { name: "web:test", state: "pass (exit 0)" },
    { name: "web:typecheck", state: "none" },
    { name: "web:build", state: "none" },
    { name: "docs:lint", state: "pass (exit 0)" },
  ]);
});

test("a second repo the task didn't touch whose base moved since the review doesn't refuse: it pushes nothing and the ship notes it; a changed, dirty or unreadable one, or the task's own repo, still refuses, naming the repo", async (t) => {
  const e = await setup(t);
  const DOCS = "/home/user/work/docs";
  // acme/docs's checkout, as the review saw it: the commit its base was on, nothing of the task's on top.
  const DOCS_HEAD = BASE_1;
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/docs", baseBranch: "main" }], delivery: "push" });
  // What the sandbox shows now for acme/docs: its head, its fetched base, its commits on top, and its tree (null: git status couldn't be read).
  const docs = { head: DOCS_HEAD, base: BASE_1, commits: 0, tree: "clean" as "clean" | "dirty" | null };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) {
      const heads = `BOAT_HEAD 0 ${e.now.head} ${e.now.base} boat/sticky 2\nBOAT_HEAD 1 ${docs.head} ${docs.base} boat/sticky ${docs.commits}\n`;
      // The tree's state only when the read asks for it (the ship's), and only when git status could read it.
      const trees = script.includes("BOAT_TREE") ? `BOAT_TREE 0 clean\n${docs.tree ? `BOAT_TREE 1 ${docs.tree}\n` : ""}` : "";
      return { exitCode: 0, stdout: heads + trees, stderr: "" };
    }
    if (script.includes("BOAT_CHECKS_DONE"))
      return { exitCode: 0, stdout: `${[0, 1].map((i) => `BOAT_CHECK_REQUIRED ${i} test\nBOAT_CHECK ${i} test 0\nBOAT_CHECK ${i} typecheck none\nBOAT_CHECK ${i} build none`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
    return previous(script);
  };
  /** A task across both repos whose independent review approved acme/web at HEAD_A on BASE_1, and acme/docs at `reviewed` (on BASE_1 unless it says). */
  const both = async (id: string, reviewId: string, reviewed: { head: string; commits: number; base?: string } = { head: DOCS_HEAD, commits: 0 }) => {
    await e.task(id, { extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: DOCS }] });
    e.store.insert({ ...e.store.get(id)!, id: reviewId, role: "review", parentTaskId: id, status: "done", title: "Review" });
    const heads = [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }, { path: DOCS, head: reviewed.head, base: reviewed.base ?? BASE_1, branch: "boat/sticky", commits: reviewed.commits }];
    e.store.addEvent(id, "review-head", JSON.stringify({ reviewId, heads, reason: null, checks: {} }));
    e.store.addEvent(id, "review", `Review ${reviewId}: approve`);
  };
  await e.enable();

  // The repro: acme/docs's main moved on (a release commit) since the review; the task never changed acme/docs.
  docs.base = BASE_2;
  await both("t_untouched", "t_rev_untouched");
  await e.ship("t_untouched");
  // acme/web ships exactly as reviewed; acme/docs pushes nothing, wherever its base moved (ShipTarget.expect.untouched).
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [
    { path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } },
    { path: DOCS, baseBranch: "main", expect: { head: DOCS_HEAD, base: BASE_1, untouched: true } },
  ]);
  // The ship's record says what moved, and why it didn't block it.
  const [shipped] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual([shipped?.taskId, shipped?.repo, shipped?.head, shipped?.base], ["t_untouched", "acme/web", HEAD_A, BASE_1]);
  assert.equal(shipped?.detail, "acme/docs main moved since review t_rev_untouched (reviewed on ccccccc, now ddddddd); the task didn't change acme/docs, so it didn't block the ship.");
  assert.equal(e.autoShip.log.list({ kinds: ["failed"] }).length, 0);

  // Already behind its base when reviewed (a git fetch there), and that base hasn't moved since: untouched, so it
  // pushes nothing there either (a pin to its base would refuse it as diverged), with nothing to note.
  await both("t_behind", "t_rev_behind", { head: DOCS_HEAD, commits: 0, base: BASE_2 });
  await e.ship("t_behind");
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [
    { path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } },
    { path: DOCS, baseBranch: "main", expect: { head: DOCS_HEAD, base: BASE_2, untouched: true } },
  ]);
  const [behind] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual([behind?.taskId, behind?.detail], ["t_behind", null]);

  // acme/docs has commits of the task's (as reviewed): its moved base refuses, naming the repo.
  const ships = e.env.boat.ships.length;
  docs.head = HEAD_B;
  docs.commits = 1;
  await both("t_changed", "t_rev_changed", { head: HEAD_B, commits: 1 });
  await assert.rejects(e.ship("t_changed"), /Not shipped: acme\/docs main moved since review t_rev_changed \(reviewed on ccccccc, now ddddddd\)\. \| Have the task rebase acme\/docs onto the latest main, then request a new review/);
  // Uncommitted or untracked files in acme/docs now: changed too.
  docs.head = DOCS_HEAD;
  docs.commits = 0;
  docs.tree = "dirty";
  await both("t_dirty", "t_rev_dirty");
  await assert.rejects(e.ship("t_dirty"), /Not shipped: acme\/docs main moved since review t_rev_dirty \(reviewed on ccccccc, now ddddddd\)/);
  // Its tree's state couldn't be read: fail closed, as changed.
  docs.tree = null;
  await both("t_unread", "t_rev_unread");
  await assert.rejects(e.ship("t_unread"), /Not shipped: acme\/docs main moved since review t_rev_unread \(reviewed on ccccccc, now ddddddd\)/);
  // The task's own repo moving always refuses, named too, even with acme/docs untouched.
  docs.tree = "clean";
  e.now.base = BASE_2;
  await both("t_own", "t_rev_own");
  await assert.rejects(e.ship("t_own"), /Not shipped: acme\/web main moved since review t_rev_own \(reviewed on ccccccc, now ddddddd\)\. \| Have the task rebase onto the latest main, then request a new review/);
  assert.equal(e.env.boat.ships.length, ships, "nothing was pushed");
});

test("headCheck: only the task's own repo and the checkouts it changed refuse over a moved base; an unknown state or checkout counts as changed", () => {
  const DOCS = "/home/user/work/docs";
  const task = { repo: "acme/web", repoPath: PATH, baseBranch: "main", extraRepos: [{ repo: "acme/docs", baseBranch: "release", path: DOCS }] };
  const web = { path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 };
  const docs = { path: DOCS, head: BASE_1, base: BASE_1, branch: "boat/sticky", commits: 0 };
  const moved = { ...docs, base: BASE_2, dirty: false };
  // Nothing moved: acme/docs is untouched (it pushes nothing), with nothing to note; acme/web is the task's own.
  assert.deepEqual(headCheck("t_rev", [web, docs], [web, { ...docs, dirty: false }], task), { why: null, moved: null, untouched: [DOCS], notes: [] });
  // Already behind its base when reviewed (a git fetch there), and the base hasn't moved since: untouched too.
  const behind = { ...docs, head: HEAD_B, base: BASE_2 };
  assert.deepEqual(headCheck("t_rev", [web, behind], [web, { ...behind, dirty: false, behind: 3 }], task), { why: null, moved: null, untouched: [DOCS], notes: [] });
  // An untouched acme/docs moved: no refusal, a note naming it and its own base branch.
  assert.deepEqual(headCheck("t_rev", [web, docs], [web, moved], task), {
    why: null, moved: null, untouched: [DOCS],
    notes: ["acme/docs release moved since review t_rev (reviewed on ccccccc, now ddddddd); the task didn't change acme/docs, so it didn't block the ship"],
  });
  // Commits on top of its base now (its base was rewritten under it, say), a dirty tree, a tree not read, or a review record with no count: changed.
  for (const [reviewed, now] of [[docs, { ...moved, commits: 1 }], [docs, { ...moved, dirty: true }], [docs, { ...moved, dirty: undefined }], [{ ...docs, commits: undefined as unknown as number }, moved]] as const) {
    const refused = headCheck("t_rev", [web, reviewed], [web, now], task);
    assert.equal(refused.why, "acme/docs release moved since review t_rev (reviewed on ccccccc, now ddddddd)");
    assert.deepEqual([refused.moved?.name, refused.moved?.own, refused.untouched, refused.notes], ["acme/docs", false, [], []]);
    // Changed and its base didn't move: it ships as before, pinned to its reviewed base (not untouched).
    assert.deepEqual(headCheck("t_rev", [web, reviewed], [web, { ...now, base: BASE_1 }], task), { why: null, moved: null, untouched: [], notes: [] });
  }
  // The task's own repo always refuses; with no repo recorded, it's named by its folder.
  const own = headCheck("t_rev", [web, docs], [{ ...web, base: BASE_2, dirty: false }, moved], task);
  assert.equal(own.why, "acme/web main moved since review t_rev (reviewed on ccccccc, now ddddddd)");
  assert.equal(own.moved?.own, true);
  assert.match(headCheck("t_rev", [web], [{ ...web, base: BASE_2 }], { ...task, repo: null }).why ?? "", /^web main moved since review/);
  // A checkout the task doesn't list: changed, named by its folder.
  const stray = { ...docs, path: "/home/user/work/tools" };
  assert.match(headCheck("t_rev", [web, stray], [web, { ...stray, base: BASE_2, dirty: false }], task).why ?? "", /^tools base moved since review t_rev/);
  // Every moved base counts: an untouched one listed first doesn't hide a changed one after it.
  const tools = { path: "/home/user/work/tools", head: HEAD_B, base: BASE_1, branch: "boat/sticky", commits: 1 };
  const withTools = { ...task, extraRepos: [...task.extraRepos, { repo: "acme/tools", baseBranch: "main", path: tools.path }] };
  const both = headCheck("t_rev", [web, docs, tools], [web, moved, { ...tools, base: BASE_2, dirty: false }], withTools);
  assert.equal(both.why, "acme/tools main moved since review t_rev (reviewed on ccccccc, now ddddddd)");
  assert.deepEqual([both.untouched, both.notes], [[], []]);
  // A head that isn't the reviewed one is still the first thing it says.
  assert.match(headCheck("t_rev", [web, docs], [{ ...web, head: HEAD_B }, moved], task).why ?? "", /aren't the ones review t_rev approved \(approved aaaaaaa, now bbbbbbb\)/);
});

test("approvedCheck (a pin with no base: the owner's OK, a Team grant): untouched checkouts push nothing wherever their base is; a touched one refuses only when it's behind its fetched base, naming the repo", () => {
  const DOCS = "/home/user/work/docs";
  const task = { repo: "acme/web", repoPath: PATH, baseBranch: "main", extraRepos: [{ repo: "acme/docs", baseBranch: "release", path: DOCS }] };
  const web = { path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 };
  const docs = { path: DOCS, head: BASE_1, base: BASE_1, branch: "boat/sticky", commits: 0 };
  const webNow = { ...web, dirty: false, behind: 0 };
  // acme/docs untouched, its base moved on (or it was behind already): it pushes nothing, and a moved base is noted.
  assert.deepEqual(approvedCheck(task, [web, docs], [webNow, { ...docs, base: BASE_2, dirty: false, behind: 1 }]), {
    why: null, moved: null, untouched: [DOCS],
    notes: ["acme/docs release moved since it was approved (approved on ccccccc, now ddddddd); the task didn't change acme/docs, so it didn't block the ship"],
  });
  assert.deepEqual(approvedCheck(task, [web, { ...docs, base: BASE_2 }], [webNow, { ...docs, base: BASE_2, dirty: false, behind: 1 }]), { why: null, moved: null, untouched: [DOCS], notes: [] });
  // Touched (a commit, uncommitted files, or a tree that can't be read) and behind its base: refused, named.
  for (const now of [{ ...docs, commits: 1, base: BASE_2, dirty: false, behind: 1 }, { ...docs, base: BASE_2, dirty: true, behind: 1 }, { ...docs, base: BASE_2, behind: 1 }]) {
    const refused = approvedCheck(task, [web, docs], [webNow, now]);
    assert.equal(refused.why, "acme/docs release moved past the approved commit ccccccc (now ddddddd), and an approved ship pushes exactly that commit, never a rebased one");
    assert.deepEqual([refused.moved?.name, refused.untouched], ["acme/docs", []]);
  }
  // Touched but its base is still an ancestor of its head (behind 0), or how far behind can't be told: no refusal here (the push's own ancestry check stays).
  assert.deepEqual(approvedCheck(task, [web, docs], [webNow, { ...docs, commits: 1, dirty: false, behind: 0 }]), { why: null, moved: null, untouched: [], notes: [] });
  assert.deepEqual(approvedCheck(task, [web, docs], [webNow, { ...docs, commits: 1, base: BASE_2, dirty: false }]), { why: null, moved: null, untouched: [], notes: [] });
  // The task's own repo behind its base: refused, named; it's never untouched.
  assert.match(approvedCheck(task, [web], [{ ...webNow, base: BASE_2, behind: 2 }]).why ?? "", /^acme\/web main moved past the approved commit aaaaaaa \(now ddddddd\)/);
  assert.deepEqual(approvedCheck(task, [{ ...web, commits: 0 }], [{ ...webNow, commits: 0 }]).untouched, []);
});

test("Undo is the owner's tap: a revert commit on the base, fast-forward only, else a revert pull request; never forced, never deleted", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  await e.ship("t_ship");
  const shipped = e.autoShip.log.list({ kinds: ["shipped"] })[0]!;
  await assert.rejects(e.rpc("undoAutoShip", { entryId: shipped.id }, { experimental_caller: { kind: "plugin", pluginId: "other" } }), /Only the owner's tap/);
  // A copy of a consent record isn't one.
  const forged = { id: "oc_forged", channel: "bb-ui", via: "undoAutoShip", subject: { kind: "undo", auditId: shipped.id }, at: new Date().toISOString() } as OwnerConsent;
  await assert.rejects(e.autoShip.undo(shipped.id, forged), /Only the owner's tap/);
  const landed = shipped.landedSha!;
  let base = landed;
  e.setApi((args) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.endsWith(`/git/commits/${BASE_1}`)) return { tree: { sha: "e".repeat(40) } };
    if (path.endsWith("/git/commits")) return { sha: "f".repeat(40) };
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: base } };
    if (path.endsWith("/git/refs/heads/main")) return { object: { sha: "f".repeat(40) } };
    if (path.endsWith("/git/refs")) return { ref: "refs/heads/boat/undo" };
    if (path.endsWith("/pulls")) return { html_url: "https://github.com/acme/web/pull/9" };
    return {};
  });
  const undone = await e.rpc<AutoShipEntry>("undoAutoShip", { entryId: shipped.id });
  assert.equal(undone.undoRef, "f".repeat(40));
  // The revert commit: the tree from before the ship, on top of what shipped.
  const commit = e.api.find((args) => args.includes(`repos/acme/web/git/commits`))!;
  assert.ok(commit.includes(`tree=${"e".repeat(40)}`) && commit.includes(`parents[]=${landed}`));
  const update = e.api.find((args) => args.includes("PATCH"))!;
  assert.deepEqual(update.slice(-2), ["-F", "force=false"]);
  await assert.rejects(e.rpc("undoAutoShip", { entryId: shipped.id }), /Already undone/);
  // The base moved on since: a revert pull request instead.
  await e.task("t_two");
  await e.review("t_two", "t_rev_two", HEAD_A, BASE_1);
  await e.ship("t_two");
  const second = e.autoShip.log.list({ kinds: ["shipped"] })[0]!;
  base = "9".repeat(40);
  const viaPr = await e.rpc<AutoShipEntry>("undoAutoShip", { entryId: second.id });
  assert.equal(viaPr.undoRef, "https://github.com/acme/web/pull/9");
  assert.ok(e.api.some((args) => args.includes(`ref=refs/heads/boat/undo-${landed.slice(0, 7)}`)));
  // Never a delete, never a forced update.
  for (const args of e.api) {
    assert.ok(!args.some((arg) => /^delete$/i.test(arg)), args.join(" "));
    assert.ok(!args.some((arg) => /^force=(?!false$)/.test(arg)), args.join(" "));
  }
  assert.deepEqual(e.autoShip.log.list({ kinds: ["undone"] }).length, 2);
});

test("structural: only the owner's words in the orchestrator chat or the chief's chat turn auto on, and no UI handler does", () => {
  const files = (dir: string): string[] =>
    readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [`${dir}/${entry.name}`] : []);
  const sources = [...files("src"), ...files("web"), "server.ts", "contract-auto.ts", "contract-consent.ts"].map((path) => ({ path, text: readFileSync(new URL(`../${path}`, import.meta.url), "utf8") }));
  const callers = (pattern: RegExp) => sources.filter((source) => pattern.test(source.text)).map((source) => source.path).sort();
  // The store's policy write: only the auto-ship module.
  assert.deepEqual(callers(/\.setAutoPolicy\(/), ["src/auto-ship.ts"]);
  // Turning on: the chat tools (the owner's own words, in the orchestrator chat or the chief's), nothing else; no settings path, no resume method.
  assert.deepEqual(callers(/\.enableFromChat\(/), ["src/delivery-policy-tool.ts", "src/team/chief-consent.ts"]);
  assert.deepEqual(callers(/\.chiefWords\(/), ["src/team/chief-consent.ts"]);
  assert.deepEqual(callers(/enableFromSettings|\.resumeAll\(|enableAutoShip|resumeAutoShip|resumeAllAutoShips/), []);
  // The only owner handler auto-ship registers is Undo, and no consent subject names a policy.
  const rpcSource = sources.find((source) => source.path === "src/auto-ship-rpc.ts")!.text;
  assert.deepEqual([...rpcSource.matchAll(/ownerHandler\("(\w+)"/g)].map((match) => match[1]), ["undoAutoShip"]);
  assert.deepEqual(callers(/kind: "policy", projectId/), []);
  // No project input takes auto.
  for (const source of sources.filter((s) => /projectInputSchema = z\.object/.test(s.text)))
    assert.doesNotMatch(source.text.slice(source.text.indexOf("projectInputSchema = z.object")).split("});")[0]!, /"auto"/, source.path);
  // A project's own checks: no project input carries them, and no import, CLI command, agent tool or UI handler sets
  // them. Only an approved proposal does (src/check-proposals.ts), with a consent minted from the owner's own words in
  // the chief's chat naming its id; there's no tap for it (bb can't tell its app from a client using its CLI).
  for (const source of sources.filter((s) => /projectInputSchema = z\.object/.test(s.text)))
    assert.doesNotMatch(source.text.slice(source.text.indexOf("projectInputSchema = z.object")).split("});")[0]!, /checks/, source.path);
  assert.deepEqual(callers(/\.save\([^;]*\{ checks/), ["src/check-proposals.ts"]);
  assert.deepEqual(callers(/proposals(?:\(\))?\.approve\(/), ["src/team/chief-consent.ts"]);
  assert.deepEqual(callers(/kind: "checks", projectId/), ["src/check-proposals.ts", "src/team/chief-consent.ts"]);
  assert.deepEqual(callers(/\b(?:approveChecks|cancelChecks|declineChecks|checksRpcContract)\b|ownerHandler\("\w*[Cc]hecks/), []);
  assert.match(sources.find((source) => source.path === "src/check-proposals.ts")!.text, /if \(consent\?\.channel !== "chief-chat"\) throw/);
  assert.match(sources.find((source) => source.path === "src/team/chief-consent.ts")!.text, /assertConsentStillValid\(runtime, engine, ctx\);\n\s+const now = proposals\.get\(asked\);\n[^\n]+\n\s+const consent = chiefConsent\(said, \{ kind: "checks"/);
});

const PR_URL = "https://github.com/acme/web/pull/7";
function facts(over: Partial<PullRequestFacts> = {}): PullRequestFacts {
  return {
    repo: "acme/web", number: 7, url: PR_URL, title: "Sticky header", head: HEAD_A, base: BASE_1, headBranch: "boat/sticky", baseBranch: "main",
    additions: 10, deletions: 2, commits: 2, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "",
    checks: [{ name: "test", state: "SUCCESS", url: null }, { name: "build", state: "SUCCESS", url: null }], checksTruncated: false, mergeMethod: "squash",
    ...over,
  } as PullRequestFacts;
}
const draft = (over: Partial<PullRequestFacts> = {}) => facts({ draft: true, mergeState: "DRAFT" as PullRequestFacts["mergeState"], ...over });

async function prProject(e: Awaited<ReturnType<typeof setup>>) {
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "pr" });
  await e.enable();
  await e.task("t_pr", { delivery: "pr", prUrl: PR_URL });
  const parent = e.store.get("t_pr")!;
  e.store.insert({ ...parent, id: "t_prrev", role: "review", parentTaskId: "t_pr", status: "done", title: "Review" });
  const record = (head: string, base = BASE_1) => {
    e.store.addEvent("t_pr", "review-head", JSON.stringify({ reviewId: "t_prrev", heads: null, pr: { url: PR_URL, head, base, baseBranch: "main" }, reason: null, checks: null }));
    e.store.addEvent("t_pr", "review", "Review t_prrev: approve");
  };
  return { record, merge: () => e.autoShip.merge(e.store.get("t_pr")!, "home-web") };
}

test("pull request projects: auto merges exactly the reviewed head once GitHub's checks on it passed and its rules allow it", async (t) => {
  const e = await setup(t);
  const { record, merge } = await prProject(e);
  assert.equal(e.autoShip.state("web").projects[0]?.landing, "pr");
  e.pr.facts = facts();
  await assert.rejects(merge(), /hasn't approved it/);
  record(HEAD_A);
  for (const [over, why] of [
    [{ head: HEAD_B }, /its head isn't the one review t_prrev approved \(approved aaaaaaa, now bbbbbbb\)/],
    [{ base: BASE_2 }, /acme\/web main moved since review t_prrev/],
    [{ checks: [] }, /GitHub has no checks for aaaaaaa/],
    [{ checks: [{ name: "test", state: "FAILURE", url: null }] }, /checks on aaaaaaa didn't all pass \(test: failure\)/],
    [{ checks: [{ name: "test", state: "IN_PROGRESS", url: null }] }, /didn't all pass \(test: in_progress\)/],
    [{ mergeState: "BLOCKED" }, /branch rules don't allow the merge yet \(blocked\)/],
    [{ reviewDecision: "REVIEW_REQUIRED" }, /required reviews aren't met/],
    [{ baseBranch: "release" }, /targets release, not main/],
  ] as const) {
    e.pr.facts = facts(over as Partial<PullRequestFacts>);
    await assert.rejects(merge(), why);
  }
  assert.equal(e.pr.merges.length, 0);
  // A task's draft pull request is taken out of draft once everything else checks out.
  e.pr.facts = draft();
  const merged = await merge();
  assert.equal(e.pr.ready, 1);
  assert.deepEqual(e.pr.merges, [{ id: "t_pr", head: HEAD_A }]);
  assert.match(merged.text, /Merged PR #7 into main automatically \(independent review t_prrev; 2 checks passed on aaaaaaa\)/);
  const [entry] = e.autoShip.log.list({ kinds: ["merged"] });
  assert.deepEqual([entry?.taskId, entry?.prUrl, entry?.head, entry?.reviewTaskId, entry?.checks?.length], ["t_pr", PR_URL, HEAD_A, "t_prrev", 2]);
  // Undo: a revert pull request through GitHub's own revert.
  e.setApi((args) => (args.some((arg) => arg.includes("revertPullRequest"))
    ? { data: { revertPullRequest: { revertPullRequest: { url: "https://github.com/acme/web/pull/8" } } } }
    : { data: { repository: { pullRequest: { id: "PR_node" } } } }));
  const undone = await e.rpc<AutoShipEntry>("undoAutoShip", { entryId: entry!.id });
  assert.equal(undone.undoRef, "https://github.com/acme/web/pull/8");
});

test("a draft with conflicts, requested changes or no merge method stays a draft: those are checked before it's marked ready", async (t) => {
  const e = await setup(t);
  const { record, merge } = await prProject(e);
  record(HEAD_A);
  for (const [over, why] of [
    [{ mergeable: "CONFLICTING" }, /can't merge cleanly \(conflicting\)/],
    [{ reviewDecision: "CHANGES_REQUESTED" }, /required reviews aren't met \(changes requested\)/],
    [{ reviewDecision: "REVIEW_REQUIRED" }, /required reviews aren't met \(review required\)/],
    [{ mergeMethod: null }, /no merge method enabled/],
    [{ checks: [{ name: "test", state: "FAILURE", url: null }] }, /didn't all pass/],
  ] as const) {
    e.pr.facts = draft(over as Partial<PullRequestFacts>);
    await assert.rejects(merge(), why);
    assert.equal(e.pr.ready, 0, "never marked ready");
  }
  assert.equal(e.pr.merges.length, 0);
});

test("a follow-up during the merge's final GitHub read holds approval and stops the merge; unchanged commits let a later merge proceed", async (t) => {
  const e = await setup(t);
  const { record, merge } = await prProject(e);
  record(HEAD_A);
  e.pr.facts = facts();
  const task = e.store.get("t_pr")!;
  const reads = e.pr.reads;
  e.pr.onRead = async (n) => {
    if (n === reads + 3) {
      assert.equal(e.env.service.holdsSandbox(task.sandboxId!), true);
      await e.env.service.followup(task.id, "Explain the change without changing any commits.");
      assert.equal(e.store.get(task.id)!.status, "running");
      assert.equal(e.autoShip.reviewedPullRequest(e.store.get(task.id)!).ok, false);
    }
  };
  await assert.rejects(merge(), /a turn (started|runs)/);
  assert.deepEqual(e.pr.merges, []);
  assert.equal(e.autoShip.log.list({ kinds: ["merged", "failed"] }).length, 0);
  assert.equal(e.env.service.holdsSandbox(task.sandboxId!), false);

  // The turn's settlement reads GitHub itself: the same head gives the approval back.
  const dir = mkdtempSync(join(tmpdir(), "boat-pr-turn-"));
  const fake = join(dir, "gh");
  const previous = process.env.BOAT_PLUGIN_GH;
  const answer = { data: { repository: { squashMergeAllowed: true, pullRequest: {
    number: 7, url: PR_URL, title: "Sticky header", headRefOid: HEAD_A, baseRefOid: BASE_1,
    headRefName: "boat/sticky", baseRefName: "main", additions: 10, deletions: 2,
    state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    commits: { totalCount: 2, nodes: [] },
  } } } };
  writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(answer))});`, { mode: 0o700 });
  process.env.BOAT_PLUGIN_GH = fake;
  t.after(() => {
    if (previous === undefined) delete process.env.BOAT_PLUGIN_GH;
    else process.env.BOAT_PLUGIN_GH = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  e.pr.onRead = () => {};
  e.env.boat.finish(task.conversationId!, DONE);
  await e.env.service.sweep();
  assert.equal(e.store.get(task.id)!.status, "idle");
  assert.equal(e.autoShip.reviewedPullRequest(e.store.get(task.id)!).ok, true);
  await merge();
  assert.deepEqual(e.pr.merges, [{ id: task.id, head: HEAD_A }]);
});

test("auto merge's last word rechecks the approval and recorded head after the strict chat read", async (t) => {
  for (const change of ["verdict", "head"] as const) {
    const e = await setup(t);
    const { record, merge } = await prProject(e);
    record(HEAD_A);
    e.pr.facts = facts();
    const prepare = e.env.service.prepareToMerge.bind(e.env.service);
    t.mock.method(e.env.service, "prepareToMerge", async (...args: Parameters<typeof prepare>) => {
      const live = await prepare(...args);
      if (change === "head") record(HEAD_B);
      else e.store.addEvent("t_pr", "review", "Review t_prrev: request-changes");
      return live;
    });
    await assert.rejects(merge(), /Not merged: (the approving review or its head changed|the task's latest independent review hasn't approved it)/);
    assert.deepEqual(e.pr.merges, []);
    assert.equal(e.autoShip.log.list({ kinds: ["merged", "failed"] }).length, 0);
  }
});

test("a pause during the merge's last GitHub read stops it before it's submitted; so does one in its hold", async (t) => {
  const e = await setup(t);
  const { record, merge } = await prProject(e);
  record(HEAD_A);
  e.pr.facts = facts();
  // Reads: before the hold, after it, then the merge guard's own: pause during that last one.
  const reads = e.pr.reads;
  e.pr.onRead = (n) => { if (n === reads + 3) e.autoShip.pause("web", "settings"); };
  await assert.rejects(merge(), /Not merged: auto-ship was paused or turned off for Web app before it merged, and nothing was merged/);
  assert.equal(e.pr.merges.length, 0);
  assert.equal(e.autoShip.log.list({ kinds: ["stopped"] })[0]?.taskId, "t_pr");
  // In its hold.
  e.pr.onRead = () => {};
  await sleep(5);
  e.turnOn(e.say("Resume auto-ship"));
  await sleep(60);
  const rejected = assert.rejects(merge(), /nothing was merged/);
  await inPhase(e, "hold");
  await e.rpc("pauseAllAutoShips", {});
  await rejected;
  assert.equal(e.pr.merges.length, 0);
  assert.equal(e.autoShip.state("web").projects[0]?.held.length, 0);
});

test("in an auto project, a notice bb holds while the orchestrator acts on the owner's OK leaves it theirs; their own held message ends it", async (t) => {
  const e = await setup(t);
  await e.enable();
  e.autoShip.pause("web", "settings");
  await e.task();
  /** A turn-starting message bb holds until the orchestrator's running turn ends, as its dispatch hook records it. */
  const held = (text: string, over: { originPluginId?: string | null; initiator?: string } = {}) =>
    e.runtime.turnOrigins!.record({ attempt: "start-turn", thread: { id: "home-web", status: "active" }, initiator: over.initiator ?? "user", senderThreadId: null, origin: over.originPluginId ? "plugin" : null, originPluginId: over.originPluginId ?? null, input: { text }, queuedMessages: [] });
  // The owner's explicit OK, from their phone; while the orchestrator works, a Harbormaster notice and an agent's message arrive.
  e.ownerSays("Ship it", { via: null });
  held("[boat] Task t_other finished a turn.", { originPluginId: "boat" });
  held("Ship it", { initiator: "agent" });
  const { check } = await e.ship("t_ship");
  assert.ok(check.ok && /explicit OK, bound to aaaaaaa/.test(check.approval));
  assert.equal(e.env.boat.ships.length, 1);
  // The owner writes again while it works: the OK that started the turn no longer counts.
  await e.task("t_two");
  e.ownerSays("Ship it", { via: null });
  held("Hmm, wait");
  await assert.rejects(e.ship("t_two"), /isn't an explicit OK to ship: it isn't the message that started this turn/);
  assert.equal(e.env.boat.ships.length, 1);
});
