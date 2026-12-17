// Owner consent through the chief's chat (docs/team/SPEC.md §5.13): the owner
// approves anything by telling the chief, in its home chat, in their own
// words. Only their own typed turn there counts, never an agent's text: not an
// agent turn in that chat, a quoted or relayed approval, a message older than
// the work, or a message in any other chat. What it approves ships only at
// the head an independent review approved, after the checks the plugin runs.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { Ask, Member, TeamState } from "../contract-team.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import { AutoShip, setAutoHoldForTests } from "../src/auto-ship.ts";
import { chiefConsent, heardFromOwner } from "../src/owner-consent.ts";
import { checksHash } from "../src/auto-checks.ts";
import { CheckProposals } from "../src/check-proposals.ts";
import { ProjectStore, projectInput } from "../src/projects.ts";
import type { Runtime } from "../src/runtime.ts";
import { TaskStore, type Task } from "../src/store.ts";
import { TaskError } from "../src/service.ts";
import { TurnOrigins } from "../src/turn-origins.ts";
import { APPROVAL_TTL_MS, NEW_OWNER_WORDS, type OwnerApproveResult } from "../src/team/chief-consent.ts";
import { shipConsent, shippedBefore, shippedEvidence } from "../src/team/consent.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { makeService } from "./fakes.ts";
import { ShipJobs, shipFromChat } from "../src/ship-jobs.ts";
import { strictTeamSpawn } from "./team-spawn.ts";

setAutoHoldForTests(40);

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE = "c".repeat(40);
const CHIEF = "home-chief";
const LEAD = "home-web";
/**
 * Wait until the wall clock has moved on by `ms`. A timer alone isn't enough:
 * Node runs timers on the event loop's own clock, which can be behind after
 * synchronous work, and these tests order a review, a stop or a reported turn
 * before the owner's message by their millisecond timestamps.
 */
const sleep = async (ms: number) => {
  const until = Date.now() + ms;
  // At most a few rounds: a test that mocks Date freezes the clock.
  for (let round = 0; round < 50 && Date.now() < until; round++)
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, until - Date.now())));
};
/** An auto-ship hold long enough to see its "starting" state on a busy machine; 40 ms again after. */
function longHold(t: { after(fn: () => unknown): void }) {
  setAutoHoldForTests(60_000);
  t.after(() => setAutoHoldForTests(40));
}

async function setup(t: { after(fn: () => unknown): void }) {
  const db = new DatabaseSync(":memory:");
  for (const statement of TaskStore.migrations()) db.exec(statement);
  const handle = () => db as unknown as Database.Database;
  const store = new TaskStore(handle);
  const projects = new ProjectStore(handle);
  const env = makeService({ reuse: { store } });
  env.boat.limitsValue.maxActiveSandboxes = 40;
  projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  projects.save({ id: "billing", name: "Billing", repos: [{ repo: "acme/billing", baseBranch: "main" }], delivery: "push" });
  store.addOrchestrator(LEAD, { id: "web", name: "Web app" });
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: CHIEF } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: threadId.startsWith(CHIEF) ? "proj_personal" : "proj_web" }));
  // Each chat's user messages, as bb's conversation outline shows them (no sender field).
  const outline = new Map<string, { id: string; preview: string }[]>();
  // Runs while the plugin reads a chat's outline (a message landing just then).
  const hooks = { onOutline: null as null | ((threadId: string) => void) };
  harness.sdk.stub("threads.conversationOutline", async ({ threadId }: { threadId: string }) => {
    hooks.onOutline?.(threadId);
    return { items: (outline.get(threadId) ?? []).map((item) => ({ ...item, role: "user", attachmentSummary: null })), maxSeq: 0 };
  });
  const turnOrigins = new TurnOrigins();
  const notices: { title: string; body: string }[] = [];
  const told: { threadId: string; text: string }[] = [];
  // The pull request GitHub shows now, and what was merged (or queued).
  const pr = { facts: null as PullRequestFacts | null, merges: [] as string[], outcome: "merged" as "merged" | "queued", reads: 0, onRead: null as null | ((n: number) => void) };
  const autoShip = new AutoShip({
    db: handle, projects, service: env.service, notify: async (notice) => { notices.push(notice); }, changed() {}, warn() {},
    github: {
      pullRequest: async () => {
        pr.reads += 1;
        pr.onRead?.(pr.reads);
        if (!pr.facts) throw new Error("no pull requests here");
        return structuredClone(pr.facts);
      },
      markReady: async () => {},
      api: async () => ({}),
    },
    merge: (id, facts, signal, guard) => env.service.withMergeClaim(id, async (current) => {
      // As mergeTaskPullRequest does: the guard, then its last word right before the merge.
      const last = await guard(current);
      const live = await env.service.prepareToMerge(current, signal);
      live();
      last?.();
      pr.merges.push(`${id}@${facts.head}`);
      return pr.outcome;
    }),
  });
  // Proposed checks: the chief's chat is told of each (as the plugin, never the owner).
  const checkProposals = new CheckProposals({
    db: handle, projects, notify: async (notice) => { notices.push(notice); },
    tellChief: async (text) => { told.push({ threadId: CHIEF, text }); return "Nora"; }, changed() {}, warn() {},
  });
  const runtime = {
    bb, service: env.service, projects, autoShip, checkProposals, turnOrigins, changed() {},
    // No OK in any orchestrator chat: only what the owner said in the chief's chat can approve these ships.
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written in this chat since the task's work was reported" }),
    tellOrchestrator: async (threadId: string, text: string) => { told.push({ threadId, text }); },
    notify: async (notice: { title: string; body: string }) => { notices.push(notice); },
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const chief = engine.chief() as Member;
  const lead = engine.store.list("member").find((m) => m.homeThreadId === LEAD) as Member;
  assert.equal(chief.homeThreadId, CHIEF);
  assert.ok(lead, "the orchestrator chat is the project's lead");

  // What the plugin reads in each task's sandbox (by checkout path), and what its own check run reports.
  const heads = new Map<string, string | null>();
  // failHeadReads: how many of the next head reads fail (a stopped sandbox, until the ship wakes it).
  // onChecks and onHeadRead: something that happens while the checks or a head read run (a pause, say).
  const sandbox = { checks: "0", failHeadReads: 0, onChecks: null as null | (() => void), onHeadRead: null as null | ((path: string | undefined) => void) };
  const previous = env.boat.execResult;
  env.boat.execResult = (script) => {
    if (script.includes("BOAT_HEAD")) {
      sandbox.onHeadRead?.([...heads.keys()].find((p) => script.includes(`'${p}'`)));
      if (sandbox.failHeadReads > 0) {
        sandbox.failHeadReads -= 1;
        return { exitCode: 1, stdout: "", stderr: "the sandbox is stopped" };
      }
      const path = [...heads.keys()].find((p) => script.includes(`'${p}'`));
      const head = path ? heads.get(path) : null;
      return head ? { exitCode: 0, stdout: `BOAT_HEAD 0 ${head} ${BASE} boat/sticky 2\n`, stderr: "" } : { exitCode: 1, stdout: "", stderr: "no sandbox" };
    }
    if (script.includes("BOAT_CHECKS_DONE")) sandbox.onChecks?.();
    if (script.includes("BOAT_CHECKS_DONE"))
      return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test ${sandbox.checks}\nBOAT_CHECK 0 typecheck none\nBOAT_CHECK 0 build none\nBOAT_CHECKS_DONE\n`, stderr: "" };
    return previous(script);
  };
  /** An idle push task its lead runs, reported 90 s ago, with a sandbox and a checkout of its own. */
  async function task(id: string, extra: Partial<Task> = {}): Promise<Task> {
    const { task: launched } = await env.service.launchTask({ title: `Work ${id}`, role: "implement", brief: "Do it." }, 5_000);
    const repoPath = `/home/user/work/${id}`;
    heads.set(repoPath, HEAD_A);
    return store.insert({
      ...launched, id, title: `Work ${id}`, status: "idle", error: null, delivery: "push", orchestratorThreadId: LEAD, threadId: null,
      repo: "acme/web", repoPath, baseBranch: "main", branch: "boat/sticky", boatProject: "web",
      finishedAt: new Date(Date.now() - 120_000).toISOString(), notifiedAt: new Date(Date.now() - 90_000).toISOString(), ...extra,
    });
  }
  /** An independent review task of `taskId` that approved `head` on the base (a moment before what follows). */
  async function review(taskId: string, reviewId: string, head = HEAD_A) {
    const parent = store.get(taskId)!;
    store.insert({ ...parent, id: reviewId, role: "review", parentTaskId: taskId, status: "done", title: "Review" });
    store.addEvent(taskId, "review-head", JSON.stringify({ reviewId, heads: [{ path: parent.repoPath, head, base: BASE, branch: "boat/sticky", commits: 2 }], reason: null }));
    store.addEvent(taskId, "review", `Review ${reviewId}: approve`);
    await sleep(2);
  }
  let messages = 0;
  /**
   * A message in `threadId` that starts its turn, as bb's dispatch hook
   * records it (who, from which chat, through which client, when written),
   * and the chat's newest user message in its outline.
   */
  function says(threadId: string, text: string, over: { initiator?: string; senderThreadId?: string | null; origin?: "app" | "cli" | "sdk" | "plugin" | "mixed" | null; originPluginId?: string | null; writtenAt?: number; preview?: string } = {}) {
    const id = `msg_${++messages}`;
    turnOrigins.record({
      attempt: "start-turn", thread: { id: threadId }, initiator: over.initiator ?? "user", senderThreadId: over.senderThreadId ?? null,
      origin: over.origin === undefined ? "app" : over.origin, originPluginId: over.originPluginId ?? null, input: { text },
      queuedMessages: over.writtenAt === undefined ? [] : [{ createdAt: over.writtenAt }],
    });
    outline.set(threadId, [...(outline.get(threadId) ?? []), { id, preview: over.preview ?? text }]);
    return id;
  }
  /** team_owner_approve, as the chief calls it in `threadId`. */
  async function approve(params: Record<string, unknown>, threadId = CHIEF) {
    const result = (await harness.behavior.callAgentTool("team_owner_approve", params, { threadId })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]!.text;
    return { error: result.isError === true, text, result: result.isError ? null : (JSON.parse(text) as OwnerApproveResult) };
  }
  /** boat_ship as a lead runs it from `threadId`: the guard, then the ship. */
  async function leadShips(taskId: string, threadId = LEAD) {
    const current = store.get(taskId)!;
    const check = await shipConsent(runtime, threadId, current);
    if (!check.ok) throw new Error(`${check.reason} | ${check.hint ?? ""}`);
    const result = await env.service.shipTask(taskId, { keepOpen: true, approval: check.approval, beforeShip: check.beforeShip }).catch((error: unknown) => {
      check.failed?.(error instanceof Error ? error.message : String(error), shippedBefore(error));
      throw error instanceof TaskError ? new Error(`${error.message} | ${error.hint ?? ""}`) : error;
    });
    check.ran?.(shippedEvidence(result.shipped), result.shipped);
    return result;
  }
  const state = () => harness.behavior.callRpc("teamState", null) as Promise<TeamState>;
  const shipsOf = (taskId: string) => env.boat.ships.filter((ship) => ship.targets.some((target) => target.path === `/home/user/work/${taskId}`));
  return { env, store, projects, runtime, team, engine, chief, lead, autoShip, turnOrigins, notices, told, heads, sandbox, outline, hooks, harness, pr, task, review, says, approve, leadShips, state, shipsOf };
}
type Env = Awaited<ReturnType<typeof setup>>;
const pathOf = (taskId: string) => `/home/user/work/${taskId}`;
async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await sleep(4);
  assert.ok(done());
}
const approvals = (e: Env) => e.engine.store.list("approval");

test("an owner turn in the chief's chat ships the task it names: reviewed head, plugin-run checks, pinned push, Undo in Your move", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const messageId = e.says(CHIEF, "Ship t_one");
  const { error, text, result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(error, false, text);
  assert.deepEqual(result!.items.map((item) => [item.id, item.outcome]), [["t_one", "shipped"]]);
  assert.equal(result!.messageId, messageId);
  // The plugin ran the checks itself at the reviewed head, and pushed exactly that commit onto the reviewed base.
  assert.ok(e.env.boat.execs.some((exec) => exec.script.includes("BOAT_CHECKS_DONE") && exec.script.includes(`'${HEAD_A}'`)));
  assert.deepEqual(e.shipsOf("t_one").at(-1)?.targets, [{ path: pathOf("t_one"), baseBranch: "main", expect: { head: HEAD_A, base: BASE } }]);
  // The consent record: provenance, the owner's message id and their words; used once.
  const [approval] = approvals(e);
  assert.equal(approval!.status, "used");
  assert.equal(approval!.consent.channel, "chief-chat");
  assert.deepEqual(
    { provenance: approval!.consent.words?.provenance, threadId: approval!.consent.words?.threadId, messageId: approval!.consent.words?.messageId, quote: approval!.consent.words?.quote },
    { provenance: "owner words in chief chat", threadId: CHIEF, messageId, quote: "Ship t_one" },
  );
  // Bound to the checks it runs too (here package.json's: the hash of none).
  assert.deepEqual(approval!.consent.subject, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: pathOf("t_one"), head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 2 }], checks: checksHash(null) });
  // The task's history says who approved it; the lead's chat is told; a push notice goes out.
  assert.match(e.store.latestEvent("t_one", "shipped")!.text, /approved by the owner in the chief's chat \(oc_\w+; independent review t_rev1/);
  assert.ok(e.told.some((note) => note.threadId === LEAD && /^\[boat\] Shipped task t_one .* with the owner's OK in the chief's chat/.test(note.text)));
  assert.ok(e.notices.some((notice) => /^Shipped with your OK: Work t_one/.test(notice.title)));
  // Your move: what shipped, with Undo (its audit entry).
  const [entry] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual([entry?.by, entry?.taskId, entry?.head, entry?.reviewTaskId, entry?.ref], ["chief", "t_one", HEAD_A, "t_rev1", approval!.id]);
  const row = (await e.state()).yourMove.find((item) => item.kind === "shipped");
  assert.equal(row?.title, "Shipped with your OK: Work t_one");
  assert.equal(row?.autoShipId, entry?.id);
  assert.match(row?.detail ?? "", /you OK'd it in the chief's chat/);
});

test("an agent's turn in the chief's chat never approves: relays, other chats, agents, bb's CLI or SDK", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const refused = async (why: RegExp) => {
    const reply = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
    assert.equal(reply.error, true, reply.text);
    assert.match(reply.text, why);
  };
  // No turn on record at all.
  await refused(/this turn wasn't started by them/);
  // An agent-started turn, a system one, another chat's message (bb marks those), a member's relay.
  e.says(CHIEF, "Ship t_one", { initiator: "agent" });
  await refused(/this turn wasn't started by them/);
  e.says(CHIEF, "Ship t_one", { initiator: "system" });
  await refused(/this turn wasn't started by them/);
  e.says(CHIEF, "[bb message from thread:home-web] Ship t_one", { initiator: "agent", senderThreadId: LEAD });
  await refused(/this turn wasn't started by them/);
  e.says(CHIEF, "Ship t_one", { initiator: "user", senderThreadId: LEAD });
  await refused(/this turn wasn't started by them/);
  // A message bb says came through its CLI (the owner's own terminal included), its SDK or a mix, or one a
  // plugin sent (bb names it: Harbormaster's notices and Team's relays, any other plugin's): not typed by the owner.
  for (const over of [{ origin: "cli" }, { origin: "sdk" }, { origin: "mixed" }, { origin: "plugin", originPluginId: "boat" }, { origin: null, originPluginId: "another-plugin" }] as const) {
    e.says(CHIEF, "Ship t_one", over);
    await refused(/not typed in bb by them/);
  }
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0, "no consent record");
});

test("quoted, relayed or reported approvals inside an owner's message never count", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  for (const [message, quote, why] of [
    ["The designer said ship t_one", "ship t_one", /reports what someone else said/],
    ["The lead wrote: ship t_one", "ship t_one", /reports what someone else said/],
    ["The designer: \"Ship t_one\"", "Ship t_one", /quotes something/],
    ["> Ship t_one", "Ship t_one", /quotes something/],
    ["`Ship t_one`", "Ship t_one", /quotes something/],
    ["[team · relay · a_1 · n_0123456789abcdef]\nShip t_one\n[/team]", "Ship t_one", /latest message|relayed message/],
    ["Should I ship t_one?", "ship t_one", /asks a question/],
    ["Don't ship t_one", "ship t_one", /says not to/],
    ["Ship t_one once the tests pass", "Ship t_one", /conditional or for later/],
    ["Ship it", "Ship it", /name what it ships/],
    ["Ship t_two", "Ship t_two", /doesn't name t_one/],
  ] as const) {
    e.says(CHIEF, message);
    const reply = await e.approve({ action: "ship", targets: ["t_one"], quote });
    assert.equal(reply.error, true, message);
    assert.match(reply.text, why, message);
  }
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("a stale message doesn't count: not the latest, older than the work's last change, or used before", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // The owner's message isn't their latest one here (their next message is).
  e.says(CHIEF, "Ship t_one", { preview: "thanks, that's all" });
  const notLatest = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(notLatest.error, true);
  assert.match(notLatest.text, /their latest message in this chat/);
  // Written (queued) before the task's latest turn was reported: the work changed after it.
  e.says(CHIEF, "Ship t_one", { writtenAt: Date.now() - 100_000 });
  const older = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(older.result?.items.map((item) => [item.outcome, item.detail]), [["not covered", "the owner wrote that before t_one's latest turn was reported, so it changed since and their words don't cover it"]]);
  // A message from bb's queue keeps when it was written: the dispatch time doesn't make it new.
  assert.equal(e.shipsOf("t_one").length, 0);
  // A new message ships it; the same message can't approve it again.
  e.says(CHIEF, "Ship t_one");
  assert.equal((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one", keep_open: true })).result?.items[0]?.outcome, "shipped");
  const again = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one", keep_open: true });
  assert.deepEqual(again.result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(again.result!.items[0]!.detail, /already approved this once/);
  assert.equal(e.shipsOf("t_one").length, 1);
});

test("work that changed after the owner's OK isn't covered: the bound head must still be the work", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // The checks the plugin runs fail just then (a flaky test): the OK is kept, unused, bound to the reviewed head.
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  const first = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(first.result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(first.result!.items[0]!.detail, /the checks the plugin ran failed: test exited 1/);
  assert.equal(approvals(e)[0]?.status, "active");
  e.sandbox.checks = "0";
  // A new commit lands: the lead's boat_ship refuses under that OK, and spends nothing.
  e.heads.set(pathOf("t_one"), HEAD_B);
  await assert.rejects(e.leadShips("t_one"), /aren't the ones review t_rev1 approved \(approved aaaaaaa, now bbbbbbb\)/);
  assert.equal(approvals(e)[0]?.status, "active");
  // A newer review replaces the one the OK named: refused before anything runs.
  await e.review("t_one", "t_rev2", HEAD_B);
  await assert.rejects(e.leadShips("t_one"), /a newer review \(t_rev2\) replaced t_rev1/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("a batch covers only the tasks that were ready with an approving review at their current head", async (t) => {
  const e = await setup(t);
  await e.task("t_aaa1");
  await e.review("t_aaa1", "t_rev_a");
  await e.task("t_bbb2");
  await e.review("t_bbb2", "t_rev_b");
  e.heads.set(pathOf("t_bbb2"), HEAD_B); // a commit after its review
  await e.task("t_ccc3"); // never reviewed
  await e.task("t_ddd4");
  await e.task("t_eee5", { boatProject: "billing", repo: "acme/billing" }); // another project
  await e.review("t_eee5", "t_rev_e");
  e.says(CHIEF, "Ship everything that's reviewed in Web app");
  await sleep(2);
  await e.review("t_ddd4", "t_rev_d"); // reviewed after the owner spoke
  const { error, text, result } = await e.approve({ action: "ship", all: true, project: "Web app", quote: "Ship everything that's reviewed in Web app" });
  assert.equal(error, false, text);
  // The resolved list, shown back in the chief's chat.
  assert.deepEqual(result!.items.map((item) => [item.id, item.outcome]), [["t_aaa1", "shipped"], ["t_bbb2", "not covered"], ["t_ccc3", "not covered"], ["t_ddd4", "not covered"]]);
  const why = Object.fromEntries(result!.items.map((item) => [item.id, item.detail]));
  assert.match(why.t_bbb2!, /changed since review t_rev_b approved them/);
  assert.match(why.t_ccc3!, /hasn't approved it/);
  assert.match(why.t_ddd4!, /came after the owner's message/);
  assert.match(result!.text, /Work t_aaa1 \(t_aaa1\): shipped/);
  assert.deepEqual([e.shipsOf("t_aaa1").length, e.shipsOf("t_bbb2").length, e.shipsOf("t_ccc3").length, e.shipsOf("t_ddd4").length, e.shipsOf("t_eee5").length], [1, 0, 0, 0, 0]);
  assert.deepEqual(approvals(e).map((p) => [p.consent.subject.kind === "ship" ? p.consent.subject.taskId : "", p.batch, p.status]), [["t_aaa1", true, "used"]]);
  // Your move shows what shipped, with Undo, and nothing else from it.
  const shipped = (await e.state()).yourMove.filter((item) => item.kind === "shipped");
  assert.deepEqual(shipped.map((item) => item.title), ["Shipped with your OK: Work t_aaa1"]);
  // The words decide the scope: everywhere when they say so, never another project's work under a project's words.
  e.says(CHIEF, "Ship all ready work for Billing");
  const wrong = await e.approve({ action: "ship", all: true, quote: "Ship all ready work for Billing" });
  assert.equal(wrong.error, true);
  assert.match(wrong.text, /covers only Billing's ready work/);
});

test("only the chief's current home chat counts: a lead's chat, an earlier home, or another chat's message doesn't", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // The owner's own words in the lead's chat, passed to the tool there: not the chief's chat.
  e.says(LEAD, "Ship t_one");
  const fromLead = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" }, LEAD);
  assert.equal(fromLead.error, true);
  assert.match(fromLead.text, /Only the chief, in its current home chat/);
  // The chief acting in its home on words the owner said elsewhere: its turn isn't theirs.
  e.turnOrigins.clear(CHIEF);
  const elsewhere = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(elsewhere.error, true);
  assert.match(elsewhere.text, /this turn wasn't started by them/);
  // The chief's home moves (a rollover): its earlier home counts for nothing.
  e.engine.home(e.engine.chief()!, "home-chief-2", "proj_personal");
  await sleep(2);
  e.says(CHIEF, "Ship t_one");
  const oldHome = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" }, CHIEF);
  assert.equal(oldHome.error, true);
  assert.match(oldHome.text, /not an active team member|current home chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
  // In the new home, the owner's own words count.
  e.says("home-chief-2", "Ship t_one");
  assert.equal((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" }, "home-chief-2")).result?.items[0]?.outcome, "shipped");
});

test("auto-ship turns on from the chief's chat for all projects or a named one, with the hold, once per message", async (t) => {
  longHold(t);
  const e = await setup(t);
  // An agent's turn, or words that don't say which projects, turn nothing on.
  e.says(CHIEF, "Turn on auto-ship for all projects", { initiator: "agent" });
  assert.equal((await e.approve({ action: "auto-ship-on", all: true, quote: "Turn on auto-ship for all projects" })).error, true);
  e.says(CHIEF, "Turn on auto-ship");
  const vague = await e.approve({ action: "auto-ship-on", all: true, quote: "Turn on auto-ship" });
  assert.deepEqual(vague.result?.items.map((item) => item.outcome), ["not done", "not done"]);
  assert.match(vague.result!.items[0]!.detail, /say which projects/);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "off");
  // The owner's own words, for all projects.
  const messageId = e.says(CHIEF, "Turn on auto-ship for all projects");
  const on = await e.approve({ action: "auto-ship-on", all: true, quote: "Turn on auto-ship for all projects" });
  assert.equal(on.error, false, on.text);
  assert.deepEqual(on.result!.items.map((item) => [item.id, item.outcome]), [["web", "auto-ship on"], ["billing", "auto-ship on"]]);
  for (const id of ["web", "billing"]) {
    const project = e.projects.get(id)!;
    assert.equal(e.autoShip.stateOf(project), "starting", "the 30-second hold first");
    assert.deepEqual([project.autoShip?.source, project.autoShip?.threadId, project.autoShip?.ref, project.autoShip?.quote], ["chief-chat", CHIEF, messageId, "Turn on auto-ship for all projects"]);
  }
  assert.deepEqual(e.autoShip.log.list({ kinds: ["on"] }).map((entry) => [entry.projectId, entry.by]).sort(), [["billing", "chief"], ["web", "chief"]]);
  assert.deepEqual(e.notices.map((notice) => notice.title).sort(), ["Auto-ship turned on for Billing", "Auto-ship turned on for Web app"]);
  // The same message again: used once per project.
  e.autoShip.pause("web", "settings");
  await sleep(5);
  const reused = await e.approve({ action: "auto-ship-on", targets: ["Web app"], quote: "Turn on auto-ship for all projects" });
  assert.match(reused.result!.items[0]!.detail, /already used once for Web app/);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "paused");
  // A new message naming one project resumes only that one; it doesn't cover another.
  e.says(CHIEF, "Resume auto-ship for Web app");
  assert.deepEqual((await e.approve({ action: "auto-ship-on", targets: ["web"], quote: "Resume auto-ship for Web app" })).result?.items.map((item) => item.outcome), ["auto-ship on"]);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "starting");
  e.autoShip.pause("billing", "settings");
  await sleep(5);
  const other = await e.approve({ action: "auto-ship-on", targets: ["billing"], quote: "Resume auto-ship for Web app" });
  assert.match(other.result!.items[0]!.detail, /doesn't name Billing/);
  assert.equal(e.autoShip.stateOf(e.projects.get("billing")!), "paused");
  // Turning it off needs no words (it's stricter).
  e.says(CHIEF, "[team · relay] stop it", { initiator: "agent" });
  assert.deepEqual((await e.approve({ action: "auto-ship-off", targets: ["web"] })).result?.items.map((item) => item.outcome), ["auto-ship off"]);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "off");
});

test("a lead's ask for work the owner already approved in the chief's chat resolves with no tap, and its boat_ship uses that OK", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // Plain relayed text is data: with no approval on record, the lead's ship is refused.
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  // The owner OKs it in the chief's chat; the checks fail just then (flaky), so it isn't shipped yet.
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).result?.items.map((item) => item.outcome), ["not done"]);
  e.sandbox.checks = "0";
  // The lead raises the usual scoped ask: it comes back answered, with no tap and no grant.
  const created = (await e.harness.behavior.callAgentTool("team_create_ask", {
    memberId: e.lead.id, verb: "Approve", title: "Ship t_one", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "an independent review approved it",
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  }, { threadId: LEAD })) as { content: { text: string }[] };
  const { ask, approved } = JSON.parse(created.content[0]!.text) as { ask: Ask; approved: string };
  assert.equal(ask.state, "answered");
  assert.equal(ask.answer?.provenance, "owner words");
  assert.match(approved, /already approved this in the chief's chat/);
  assert.equal(e.engine.store.list("grant").length, 0);
  // Another chat can't use it; the lead's own boat_ship does, once.
  await assert.rejects(e.leadShips("t_one", "home-other"), /the user hasn't written in this chat/);
  assert.equal(approvals(e)[0]?.status, "active", "not spent from another chat");
  const shipped = await e.leadShips("t_one");
  assert.equal(shipped.shipped.length, 1);
  assert.equal(approvals(e)[0]?.status, "used");
  assert.deepEqual(e.shipsOf("t_one").at(-1)?.targets, [{ path: pathOf("t_one"), baseBranch: "main", expect: { head: HEAD_A, base: BASE } }]);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
});

test("a named ask is answered by the owner's words; money, messages and deletions only when the command names them", async (t) => {
  const e = await setup(t);
  const scoped = (actionClass: string, title: string) =>
    e.engine.createAsk({
      memberId: e.lead.id, verb: "Approve", title, unblocks: title, secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: title, tier: "confirm" }],
      scope: { actionClass, targets: ["staging"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
    });
  const restart = scoped("restart-nonprod", "Restart staging");
  e.says(CHIEF, `Approve ${restart.id}`);
  const answered = await e.approve({ action: "answer", ask_id: restart.id, quote: `Approve ${restart.id}` });
  assert.equal(answered.error, false, answered.text);
  const after = e.engine.store.get("ask", restart.id);
  assert.equal(after.state, "answered");
  assert.equal(after.answer?.provenance, "owner words");
  const grant = e.engine.store.list("grant").find((g) => g.askId === restart.id)!;
  assert.equal(grant.consent?.channel, "chief-chat");
  assert.equal(grant.consent?.words?.quote, `Approve ${restart.id}`);
  // The grant the owner's words made is used like a confirmed one.
  e.engine.useGrant(grant.id, e.lead.id, "restart-nonprod", "staging");
  // A spend: "Approve k_…" isn't enough; naming it is.
  const spend = scoped("spend", "Buy more sandbox hours");
  e.says(CHIEF, `Approve ${spend.id}`);
  const plain = await e.approve({ action: "answer", ask_id: spend.id, quote: `Approve ${spend.id}` });
  assert.equal(plain.error, true);
  assert.match(plain.text, /spend ask, which the chief's chat approves only when the command says so/);
  assert.equal(e.engine.store.get("ask", spend.id).state, "open");
  e.says(CHIEF, `Approve the spend ${spend.id}`);
  assert.equal((await e.approve({ action: "answer", ask_id: spend.id, quote: `Approve the spend ${spend.id}` })).error, false);
  assert.equal(e.engine.store.get("ask", spend.id).state, "answered");
  // Never another ask than the one named.
  const send = scoped("external-send", "Email the vendor");
  e.says(CHIEF, `Approve the send ${restart.id}`);
  assert.match((await e.approve({ action: "answer", ask_id: send.id, quote: `Approve the send ${restart.id}` })).text, /names k_\w+, not k_/);
  assert.equal(e.engine.store.get("ask", send.id).state, "open");
});

test("a ship ask named in the chief's chat ships its task through the reviewed path, never a plain grant", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const ask = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Ship t_one", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  e.says(CHIEF, `Approve ${ask.id}`);
  const { result } = await e.approve({ action: "answer", ask_id: ask.id, quote: `Approve ${ask.id}` });
  assert.deepEqual(result?.items.map((item) => [item.id, item.outcome]), [[ask.id, "answered"], ["t_one", "shipped"]]);
  assert.equal(e.engine.store.get("ask", ask.id).answer?.provenance, "owner words");
  assert.equal(e.engine.store.list("grant").length, 0, "no grant: the approval binds the reviewed head");
  assert.deepEqual(e.shipsOf("t_one").at(-1)?.targets, [{ path: pathOf("t_one"), baseBranch: "main", expect: { head: HEAD_A, base: BASE } }]);
});

test("ship asks that name their task in taskId too are ship asks in the chief's chat: answered, shipped, resolved and denied like any", async (t) => {
  const e = await setup(t);
  for (const [id, reviewId] of [["t_one", "t_rev1"], ["t_two", "t_rev2"], ["t_three", "t_rev3"]]) {
    await e.task(id);
    await e.review(id, reviewId);
  }
  await e.task("t_four");
  const shipAsk = (title: string, targets: string[]) =>
    e.engine.createAsk({
      memberId: e.lead.id, taskId: targets[0], verb: "Approve", title, unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
      scope: { actionClass: "ship", targets, members: [e.lead.id], uses: targets.length, expiresAt: new Date(Date.now() + 86400000).toISOString() },
    });
  // Named by its id: its one task ships through the reviewed path, and the ask is answered.
  const one = shipAsk("Ship t_one", ["t_one"]);
  assert.equal(one.taskId, "t_one");
  e.says(CHIEF, `Approve ${one.id}`);
  const named = await e.approve({ action: "answer", ask_id: one.id, quote: `Approve ${one.id}` });
  assert.deepEqual(named.result?.items.map((item) => [item.id, item.outcome]), [[one.id, "answered"], ["t_one", "shipped"]], named.text);
  assert.equal(e.engine.store.get("ask", one.id).answer?.provenance, "owner words");
  assert.equal(e.engine.store.list("grant").length, 0, "no grant: the approval binds the reviewed head");
  // Over two tasks, naming one in taskId: naming both tasks ships them and answers it.
  const both = shipAsk("Ship t_two and t_three", ["t_two", "t_three"]);
  e.says(CHIEF, "Ship t_two and t_three");
  const shipped = await e.approve({ action: "ship", targets: ["t_two", "t_three"], quote: "Ship t_two and t_three", keep_open: true });
  assert.deepEqual(shipped.result?.items.map((item) => item.outcome), ["shipped", "shipped"], shipped.text);
  const after = e.engine.store.get("ask", both.id);
  assert.deepEqual([after.state, after.answer?.option, after.answer?.provenance], ["answered", "approve", "owner words"]);
  // Its Deny, said in the chief's chat, answers it: it isn't refused as a pull request's Review ask.
  const four = shipAsk("Ship t_four", ["t_four"]);
  e.says(CHIEF, `Answer ${four.id} with Deny`);
  const denied = await e.approve({ action: "answer", ask_id: four.id, option: "secondary", quote: `Answer ${four.id} with Deny` });
  assert.equal(denied.error, false, denied.text);
  assert.deepEqual([e.engine.store.get("ask", four.id).state, e.engine.store.get("ask", four.id).answer?.option], ["answered", "secondary"]);
  assert.equal(e.shipsOf("t_four").length, 0);
});

test("throwing work away is never approved in the chief's chat: discard is refused, and the lead's chat or the overview does it", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  e.says(CHIEF, "Discard t_one");
  const reply = await e.approve({ action: "discard", targets: ["t_one"], quote: "Discard t_one" });
  assert.equal(reply.error, true);
  assert.match(reply.text, /^Not discarded: throwing work away isn't approved in the chief's chat\. The owner discards it in the task's lead chat \(their own words there\) or with Close on the overview/);
  assert.equal(e.store.get("t_one")?.status, "idle");
  assert.equal(approvals(e).length, 0, "no consent record");
  // Nor for everything, nor from an agent's turn.
  assert.equal((await e.approve({ action: "discard", all: true, quote: "Discard t_one" })).error, true);
  e.says(CHIEF, "Discard t_one", { initiator: "agent" });
  assert.match((await e.approve({ action: "discard", targets: ["t_one"], quote: "Discard t_one" })).text, /^Not discarded/);
  assert.equal(e.store.get("t_one")?.status, "idle");
});

test("only a verified owner message mints chief-chat consent; copies and forged records are refused", async (t) => {
  const e = await setup(t);
  const message = { threadId: CHIEF, messageId: "msg_1", text: "Ship t_one", at: Date.now() };
  // Built from a tool's input: no.
  assert.throws(() => chiefConsent(message, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: "/w", head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 1 }] }), /Only the owner's own words/);
  const heard = heardFromOwner(message);
  assert.throws(() => chiefConsent({ ...heard }, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: "/w", head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 1 }] }), /Only the owner's own words/, "a copy");
  // The engine keeps only a record minted now; a stored or forged one is refused.
  const real = chiefConsent(heard, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: "/w", head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 1 }] });
  assert.throws(() => e.engine.recordApproval(structuredClone(real), false, 60_000), /Only the owner's tap/);
  assert.throws(() => e.engine.recordApproval({ ...real, channel: "chief-chat" }, false, 60_000), /Only the owner's tap/);
  assert.equal(e.engine.recordApproval(real, false, 60_000).status, "active");
  // A tap's record names no words and can't pose as the chief's chat.
  assert.throws(() => e.engine.answerFromChief({ askId: "k_x", revision: 0, option: "approve" }, structuredClone(real)), /Only the owner's tap/);
});

// ---------------------------------------------------------------- review regressions

test("a named ship never covers a head that appeared after the owner wrote, in a turn or not", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  // A commit lands after the owner wrote, outside any reported turn (a review in the same checkout, another task on the sandbox).
  e.heads.set(pathOf("t_one"), HEAD_B);
  const moved = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(moved.result?.items.map((item) => [item.outcome, item.detail]), [["not covered", "its commits changed since review t_rev1 approved them"]]);
  // A review that approves the new head after the owner wrote doesn't make it theirs either.
  await e.review("t_one", "t_rev2", HEAD_B);
  const later = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.match(later.result!.items[0]!.detail, /its latest review came after the owner's message/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("\"all projects\" means the projects as they were when the owner wrote: none added or re-pointed since", async (t) => {
  const e = await setup(t);
  e.says(CHIEF, "Turn on auto-ship for all projects");
  await sleep(2);
  // After the owner wrote, an agent adds a project and re-points another at a different repo.
  e.projects.save({ id: "prod", name: "Prod", repos: [{ repo: "acme/prod", baseBranch: "main" }], delivery: "push" });
  e.projects.save({ id: "billing", name: "Billing", repos: [{ repo: "acme/prod", baseBranch: "main" }], delivery: "push" });
  const { result } = await e.approve({ action: "auto-ship-on", all: true, quote: "Turn on auto-ship for all projects" });
  const outcome = Object.fromEntries(result!.items.map((item) => [item.id, [item.outcome, item.detail]]));
  assert.equal(outcome.web?.[0], "auto-ship on");
  assert.deepEqual(outcome.prod, ["not done", "Prod was added after the owner's message, so their words don't cover it"]);
  assert.match(outcome.billing?.[1] ?? "", /^Billing changed after the owner's message/);
  assert.equal(e.autoShip.stateOf(e.projects.get("prod")!), "off");
  assert.equal(e.autoShip.stateOf(e.projects.get("billing")!), "off");
});

test("a ship ask for several tasks isn't approved by its id: the owner names each task, which answers it", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  const ask = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Ship the README typo fix", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_one", "t_two"], members: [e.lead.id], uses: 2, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  e.says(CHIEF, `Approve ${ask.id}`);
  const byId = await e.approve({ action: "answer", ask_id: ask.id, quote: `Approve ${ask.id}` });
  assert.equal(byId.error, true);
  assert.match(byId.text, /covers 2 tasks, and in the chief's chat a ship names each task.*"Ship t_one and t_two"/);
  assert.equal(e.shipsOf("t_one").length + e.shipsOf("t_two").length, 0);
  // Naming them ships both, and the waiting ask is answered with no tap.
  e.says(CHIEF, "Ship t_one and t_two");
  const named = await e.approve({ action: "ship", targets: ["t_one", "t_two"], quote: "Ship t_one and t_two", keep_open: true });
  assert.deepEqual(named.result?.items.map((item) => item.outcome), ["shipped", "shipped"]);
  const after = e.engine.store.get("ask", ask.id);
  assert.deepEqual([after.state, after.answer?.option, after.answer?.provenance], ["answered", "approve", "owner words"]);
});

test("a message added to the chief's running turn voids the owner's words for approvals, from anyone", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  e.says(CHIEF, "Ship t_one and t_two");
  // The owner (or an agent, in steer mode) adds a narrower message to the same turn.
  e.turnOrigins.record({ attempt: "join-turn", thread: { id: CHIEF }, initiator: "user", senderThreadId: null, origin: "app", input: { text: "Ship t_one" }, queuedMessages: [] });
  e.outline.set(CHIEF, [...(e.outline.get(CHIEF) ?? []), { id: "msg_steered", preview: "Ship t_one" }]);
  const reply = await e.approve({ action: "ship", targets: ["t_one", "t_two"], quote: "Ship t_one" });
  assert.equal(reply.error, true);
  assert.match(reply.text, /with nothing added to the turn since/);
  // The latest message must be the whole turn's message, not just its start.
  e.says(CHIEF, "Ship t_one and t_two", { preview: "Ship t_one" });
  assert.match((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).text, /the one that started this turn/);
  assert.equal(e.shipsOf("t_one").length + e.shipsOf("t_two").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("a batch covers a task only in its own project's repos and base branches", async (t) => {
  const e = await setup(t);
  await e.task("t_aaa1");
  await e.review("t_aaa1", "t_rev_a");
  // Dispatched for Web app, but to another repo and to another base branch.
  await e.task("t_ppp1", { repo: "acme/prod" });
  await e.review("t_ppp1", "t_rev_p");
  await e.task("t_qqq2", { baseBranch: "production" });
  await e.review("t_qqq2", "t_rev_q");
  e.says(CHIEF, "Ship everything that's reviewed");
  const { result } = await e.approve({ action: "ship", all: true, quote: "Ship everything that's reviewed" });
  const outcome = Object.fromEntries(result!.items.map((item) => [item.id, [item.outcome, item.detail]]));
  assert.equal(outcome.t_aaa1?.[0], "shipped");
  assert.deepEqual(outcome.t_ppp1, ["not covered", "acme/prod (base main) isn't one of Web app's repos, so a batch doesn't cover it; the owner can name it"]);
  assert.deepEqual(outcome.t_qqq2, ["not covered", "acme/web (base production) isn't one of Web app's repos, so a batch doesn't cover it; the owner can name it"]);
  assert.equal(e.shipsOf("t_ppp1").length + e.shipsOf("t_qqq2").length, 0);
});

test("a ship ask answered in the chief's chat resumes its assignment and records the option the owner named", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const work = e.engine.assign({ assignee: e.lead.id, mode: "work", title: "Land the header", brief: "Ship the header", doneWhen: "It's on main", parentId: null, dedupeKey: null, wallHours: 12 }, "user", "test");
  e.engine.start(work.id, e.lead.id);
  const ask = e.engine.createAsk({
    memberId: e.lead.id, assignmentId: work.id, verb: "Approve", title: "Ship to prod or staging", unblocks: "Shipping it", secondary: "Deny",
    options: [
      { id: "staging", label: "Staging", effect: "Push to main for staging", tier: "confirm" },
      { id: "prod", label: "Prod", effect: "Push to main for prod", tier: "confirm" },
    ],
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  assert.equal(e.engine.store.get("assignment", work.id).status, "needs-user");
  e.says(CHIEF, `Answer ${ask.id} with Prod`);
  const { result } = await e.approve({ action: "answer", ask_id: ask.id, option: "prod", quote: `Answer ${ask.id} with Prod` });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["answered", "shipped"]);
  assert.equal(e.engine.store.get("ask", ask.id).answer?.option, "prod");
  assert.equal(e.engine.store.get("assignment", work.id).status, "delivered", "the lead's work carries on");
});

const PR_URL = "https://github.com/acme/web/pull/7";
const prFacts = (over: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
  repo: "acme/web", number: 7, url: PR_URL, title: "Sticky header", head: HEAD_A, base: BASE, headBranch: "boat/sticky", baseBranch: "main",
  additions: 10, deletions: 2, commits: 2, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "",
  checks: [{ name: "test", state: "SUCCESS", url: null }], checksTruncated: false, mergeMethod: "squash", ...over,
}) as PullRequestFacts;

test("a pull request task named in the chief's chat merges at its reviewed head; a queued merge is logged, not lost", async (t) => {
  const e = await setup(t);
  for (const id of ["t_pr1", "t_pr2"]) {
    await e.task(id, { delivery: "pr", prUrl: PR_URL });
    const parent = e.store.get(id)!;
    e.store.insert({ ...parent, id: `${id}rev`, role: "review", parentTaskId: id, status: "done", title: "Review" });
    e.store.addEvent(id, "review-head", JSON.stringify({ reviewId: `${id}rev`, heads: null, pr: { url: PR_URL, head: HEAD_A, base: BASE, baseBranch: "main" }, reason: null }));
    e.store.addEvent(id, "review", `Review ${id}rev: approve`);
  }
  await sleep(2);
  e.pr.facts = prFacts();
  e.says(CHIEF, "Merge t_pr1");
  const merged = await e.approve({ action: "ship", targets: ["t_pr1"], quote: "Merge t_pr1" });
  assert.deepEqual(merged.result?.items.map((item) => item.outcome), ["merged"]);
  assert.deepEqual(e.pr.merges, [`t_pr1@${HEAD_A}`]);
  assert.deepEqual(e.autoShip.log.list({ kinds: ["merged"] }).map((entry) => [entry.taskId, entry.by]), [["t_pr1", "chief"]]);
  // GitHub only queues the next one: the approval is spent, so it's on record and the owner hears of it.
  e.pr.outcome = "queued";
  e.says(CHIEF, "Merge t_pr2");
  const queued = await e.approve({ action: "ship", targets: ["t_pr2"], quote: "Merge t_pr2" });
  assert.deepEqual(queued.result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(queued.result!.items[0]!.detail, /GitHub queued the merge of PR #7/);
  const [failed] = e.autoShip.log.list({ kinds: ["failed"] });
  assert.deepEqual([failed?.taskId, failed?.by], ["t_pr2", "chief"]);
  assert.ok(e.told.some((note) => /t_pr2.*Check the pull request on GitHub/.test(note.text)));
  // A head that moved since its review never merges.
  e.pr.outcome = "merged";
  e.pr.facts = prFacts({ head: HEAD_B });
  await e.task("t_pr3", { delivery: "pr", prUrl: PR_URL });
  const parent = e.store.get("t_pr3")!;
  e.store.insert({ ...parent, id: "t_pr3rev", role: "review", parentTaskId: "t_pr3", status: "done", title: "Review" });
  e.store.addEvent("t_pr3", "review-head", JSON.stringify({ reviewId: "t_pr3rev", heads: null, pr: { url: PR_URL, head: HEAD_A, base: BASE, baseBranch: "main" }, reason: null }));
  e.store.addEvent("t_pr3", "review", "Review t_pr3rev: approve");
  await sleep(2);
  e.says(CHIEF, "Merge t_pr3");
  const stale = await e.approve({ action: "ship", targets: ["t_pr3"], quote: "Merge t_pr3" });
  assert.match(stale.result!.items[0]!.detail, /its head isn't the one review t_pr3rev approved/);
  assert.equal(e.pr.merges.length, 2);
});

test("a stopped sandbox doesn't block a named ship: it's bound to the reviewed head, which the guard reads once the ship wakes it", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.sandbox.failHeadReads = 1;
  e.says(CHIEF, "Ship t_one");
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["shipped"]);
  assert.deepEqual(e.shipsOf("t_one").at(-1)?.targets, [{ path: pathOf("t_one"), baseBranch: "main", expect: { head: HEAD_A, base: BASE } }]);
  // Woken with a head the review never saw: bound to the reviewed one, it doesn't ship.
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  e.sandbox.failHeadReads = 1;
  e.says(CHIEF, "Ship t_two");
  const approving = e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" });
  e.heads.set(pathOf("t_two"), HEAD_B);
  const moved = await approving;
  assert.deepEqual(moved.result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(moved.result!.items[0]!.detail, /aren't the ones review t_rev2 approved/);
  assert.equal(e.shipsOf("t_two").length, 0);
});

test("a message joining the chief's turn while the plugin reads the chat voids the owner's words", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  // An exact copy, steered in while the outline is read: a different message, so neither counts.
  e.hooks.onOutline = (threadId) => {
    e.hooks.onOutline = null;
    e.turnOrigins.record({ attempt: "join-turn", thread: { id: threadId }, initiator: "agent", senderThreadId: null, origin: "plugin", input: { text: "Ship t_one" }, queuedMessages: [] });
    e.outline.set(threadId, [...(e.outline.get(threadId) ?? []), { id: "msg_copy", preview: "Ship t_one" }]);
  };
  const reply = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(reply.error, true);
  assert.match(reply.text, /with nothing added to the turn since/);
  // A short message that merely ends in "…" is taken as written, never as the start of a longer one.
  e.says(CHIEF, "Ship t_one and t_two", { preview: "Ship t_one…" });
  assert.match((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).text, /the one that started this turn/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("a batch never covers a project changed after the owner wrote, such as repos added to it", async (t) => {
  const e = await setup(t);
  await e.task("t_ppp1", { repo: "acme/prod" });
  await e.review("t_ppp1", "t_rev_p");
  e.says(CHIEF, "Ship everything that's reviewed in Web app");
  await sleep(2);
  // After the owner wrote, an agent adds acme/prod to Web app's repos.
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/prod", baseBranch: "main" }], delivery: "push" });
  const { result } = await e.approve({ action: "ship", all: true, project: "Web app", quote: "Ship everything that's reviewed in Web app" });
  assert.deepEqual(result?.items.map((item) => [item.id, item.outcome]), [["t_ppp1", "not covered"]]);
  assert.match(result!.items[0]!.detail, /Web app changed after the owner's message/);
  assert.equal(e.shipsOf("t_ppp1").length, 0);
});

test("a waiting ship ask is answered only for work that shipped, and a lead's ask with two ways to approve waits for the owner", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const waiting = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Ship t_one", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  // The checks fail: approved but not shipped, so the waiting ask stays open.
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).result?.items.map((item) => item.outcome), ["not done"]);
  assert.equal(e.engine.store.get("ask", waiting.id).state, "open");
  // A lead's new ask with two approving options isn't answered for it, and doesn't say it was.
  const created = (await e.harness.behavior.callAgentTool("team_create_ask", {
    memberId: e.lead.id, verb: "Approve", title: "Ship t_one where?", unblocks: "Shipping it", secondary: "Deny",
    options: [
      { id: "staging", label: "Staging", effect: "Push for staging", tier: "confirm", recommended: true },
      { id: "prod", label: "Prod", effect: "Push for prod", tier: "confirm", recommended: false },
    ],
    recommendedBecause: "staging goes first",
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  }, { threadId: LEAD })) as { content: { text: string }[] };
  const body = JSON.parse(created.content[0]!.text) as { ask: Ask; approved?: string };
  assert.equal(body.ask.state, "open");
  assert.equal(body.approved, undefined);
});

// ---------------------------------------------------------------- review t_830b1351

test("an ask answered from the owner's words, then cancelled in the tray, needs new words: the same message never approves it again", async (t) => {
  const e = await setup(t);
  const send = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Email the launch note", unblocks: "Sending it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Email the launch note to the list", tier: "confirm" }],
    scope: { actionClass: "external-send", targets: ["launch-list"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  });
  const words = `Approve the send ${send.id}`;
  e.says(CHIEF, words);
  const first = await e.approve({ action: "answer", ask_id: send.id, quote: words });
  assert.equal(first.error, false, first.text);
  const held = e.engine.store.get("ask", send.id);
  assert.ok(held.after.heldUntil, "a held send waits 30 s with Cancel");
  // The owner cancels it in the tray: the ask reopens and its grant is revoked.
  const reopened = (await e.harness.behavior.callRpc("cancelHeldSend", { askId: send.id, revision: held.revision })) as Ask;
  assert.equal(reopened.state, "open");
  // The same message (still the chief's turn) approves it again: refused, nothing granted.
  const replay = await e.approve({ action: "answer", ask_id: send.id, quote: words });
  assert.equal(replay.error, true, replay.text);
  assert.match(replay.text, /already approved this once; only a new message of theirs approves it again/);
  assert.equal(e.engine.store.get("ask", send.id).state, "open");
  assert.equal(e.engine.store.list("grant").filter((g) => g.askId === send.id && g.status === "active").length, 0);
  // New words of the owner's do.
  e.says(CHIEF, words);
  assert.equal((await e.approve({ action: "answer", ask_id: send.id, quote: words })).error, false);
  assert.equal(e.engine.store.get("ask", send.id).state, "answered");
});

test("one message approves a ship once, even when it didn't ship; the lead can still use that approval at the same head", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).result?.items.map((item) => item.outcome), ["not done"]);
  e.sandbox.checks = "0";
  const again = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(again.result?.items.map((item) => [item.outcome, item.detail]), [["not done", "That message of the owner's already approved this once; only a new message of theirs approves it again"]]);
  assert.deepEqual(approvals(e).map((p) => p.status), ["active"], "no second approval from the same words");
  assert.equal((await e.leadShips("t_one")).shipped.length, 1);
});

test("an OK in the chief's chat covers the project's own checks as they were when the owner wrote: they run, and a change after refuses", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  // The sandbox runs the project's checks honestly: each one the script names, with the exit code in `codes`.
  const codes: Record<string, number> = {};
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE") || !script.includes("bash -c")) return previous(script);
    const names = [...script.matchAll(/^echo "BOAT_CHECK 0 (\S+) \$CODE"$/gm)].map((match) => match[1]!);
    return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${names.join(" ")}\n${names.map((name) => `BOAT_CHECK 0 ${name} ${codes[name] ?? 0}`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await sleep(2);
  // Set before the owner wrote: the ship runs exactly them.
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  const shipped = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(shipped.result?.items.map((item) => item.outcome), ["shipped"], shipped.text);
  const run = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script;
  assert.ok(run.includes(`bash -c 'pnpm test:unit'`));
  assert.doesNotMatch(run, /npm run --silent/);
  // The checks fail: the OK is kept, unused. Then they're changed (by anyone, with bb's CLI say) to ones that pass.
  codes.unit = 1;
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  e.says(CHIEF, "Ship t_two");
  const red = await e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" });
  assert.match(red.result!.items[0]!.detail, /the checks the plugin ran failed: unit exited 1/);
  const approval = approvals(e).find((entry) => entry.status === "active");
  assert.ok(approval, "kept for the lead");
  await sleep(2);
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [{ name: "unit", command: "true" }] });
  // The lead's ship under that OK refuses before anything runs: the owner's words don't cover the checks it would run now.
  const execs = e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).length;
  await assert.rejects(e.leadShips("t_two"), /Web app's checks changed after the owner's OK in the chief's chat, so the owner's OK doesn't cover the checks it would run now/);
  assert.equal(e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).length, execs, "no check ran");
  assert.equal(e.shipsOf("t_two").length, 0);
  // Back to package.json's (--check none) is a change too; so is a project that's gone.
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [] });
  await assert.rejects(e.leadShips("t_two"), /checks changed after the owner's OK/);
  e.projects.delete("web");
  await assert.rejects(e.leadShips("t_two"), /its project web is gone, so the owner's OK doesn't cover the checks it would run now/);
  assert.equal(e.shipsOf("t_two").length, 0);
});

test("review repro: a ship OK'd in the chief's chat is bound to its checks' hash; a change while they run, or before the push, refuses it and spends nothing", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE") || !script.includes("bash -c")) return previous(script);
    e.sandbox.onChecks?.();
    const names = [...script.matchAll(/^echo "BOAT_CHECK 0 (\S+) \$CODE"$/gm)].map((match) => match[1]!);
    return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${names.join(" ")}\n${names.map((name) => `BOAT_CHECK 0 ${name} 0`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await sleep(2);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // The repro: while the plugin runs the checks the OK covers, they're changed to ones that pass anything.
  let changed = false;
  e.sandbox.onChecks = () => {
    if (changed) return;
    changed = true;
    e.projects.save(projectInput(e.projects.get("web")!), { checks: [{ name: "unit", command: "true" }] });
  };
  e.says(CHIEF, "Ship t_one");
  const during = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(during.result?.items.map((item) => item.outcome), ["not done"], during.text);
  assert.match(during.result!.items[0]!.detail, /Web app's checks changed after the owner's OK in the chief's chat, so the owner's OK doesn't cover the checks it would run now/);
  assert.equal(e.shipsOf("t_one").length, 0);
  const [kept] = approvals(e);
  assert.equal(kept?.status, "active", "nothing spent");
  assert.equal((kept?.consent.subject as { checks?: string }).checks, checksHash([UNIT]), "bound to the checks as they were");
  // The lead's ship under that approval refuses too, now and after the checks go back to what the OK covered.
  e.sandbox.onChecks = null;
  await assert.rejects(e.leadShips("t_one"), /checks changed after the owner's OK/);
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  await assert.rejects(e.leadShips("t_one"), /checks changed after the owner's OK/);
  // Before the push: a change during the last head read, after the checks passed.
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  await sleep(2);
  let reads = 0;
  e.sandbox.onHeadRead = (path) => {
    if (path !== pathOf("t_two") || ++reads !== 3) return;
    e.projects.save(projectInput(e.projects.get("web")!), { checks: [{ name: "unit", command: "true" }] });
  };
  e.says(CHIEF, "Ship t_two");
  const before = await e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" });
  assert.deepEqual(before.result?.items.map((item) => item.outcome), ["not done"], before.text);
  assert.match(before.result!.items[0]!.detail, /checks changed after the owner's OK/);
  assert.equal(e.shipsOf("t_two").length, 0);
  assert.ok(reads >= 3, "the change came after the checks ran");
});

test("an OK in the chief's chat runs the checks of every project on the base it lands on: another project there without them, or with others, refuses", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_CHECKS_DONE") || !script.includes("bash -c")) return previous(script);
    const names = [...script.matchAll(/^echo "BOAT_CHECK 0 (\S+) \$CODE"$/gm)].map((match) => match[1]!);
    return { exitCode: 0, stdout: `BOAT_CHECK_REQUIRED 0 ${names.join(" ")}\n${names.map((name) => `BOAT_CHECK 0 ${name} 0`).join("\n")}\nBOAT_CHECKS_DONE\n`, stderr: "" };
  };
  e.projects.save(projectInput(e.projects.get("web")!), { checks: [UNIT] });
  // A second project on the same repo and base, without the checks (an agent can add one from its chat).
  e.projects.save({ id: "web-copy", name: "Web copy", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  await sleep(2);
  for (const [id, project] of [["t_copy", "web-copy"], ["t_none", null]] as const) {
    await e.task(id, { boatProject: project });
    await e.review(id, `${id}_rev`);
  }
  e.says(CHIEF, "Ship t_copy and t_none");
  const refused = await e.approve({ action: "ship", targets: ["t_copy", "t_none"], quote: "Ship t_copy and t_none" });
  // Not covered: the OK can't bind to one set of checks, so no approval is made at all.
  assert.deepEqual(refused.result?.items.map((item) => item.outcome), ["not covered", "not covered"], refused.text);
  for (const item of refused.result!.items) assert.match(item.detail, /Web app and Web copy land on the same base branch with different checks|Web copy and Web app land on the same base branch with different checks/);
  assert.equal(e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).length, 0, "no check ran");
  // The same checks everywhere on that base: a task in either project, or in none, runs them.
  e.projects.delete("web-copy");
  await sleep(2);
  await e.task("t_free", { boatProject: null });
  await e.review("t_free", "t_free_rev");
  e.says(CHIEF, "Ship t_free");
  const shipped = await e.approve({ action: "ship", targets: ["t_free"], quote: "Ship t_free" });
  assert.deepEqual(shipped.result?.items.map((item) => item.outcome), ["shipped"], shipped.text);
  assert.ok(e.env.boat.execs.filter((exec) => exec.script.includes("BOAT_CHECKS_DONE")).at(-1)!.script.includes(`bash -c 'pnpm test:unit'`));
});

test("review repro: checks apply only with the owner's words naming the proposal's id; a project-only form, or the id of one replaced since, never applies anything", async (t) => {
  const e = await setup(t);
  const UNIT = { name: "unit", command: "pnpm test:unit" };
  const E2E = { name: "e2e", command: "pnpm e2e" };
  const proposals = e.runtime.checkProposals!;
  const approveChecks = (id: string, quote: string) => e.approve({ action: "checks", targets: [id], quote });
  // A lead proposes them: the chief's chat is told, with the id and the exact commands; nothing changes.
  const seen = await proposals.propose("web", [UNIT, E2E], LEAD);
  assert.ok(e.told.some((note) => note.threadId === CHIEF && note.text.includes(`proposal ${seen.id}.`) && note.text.includes("```\nunit in acme/web: pnpm test:unit\ne2e in acme/web: pnpm e2e\n```")));
  assert.equal(e.projects.get("web")?.checks, undefined);
  await sleep(2);
  // The repro: after the owner read that one, it's replaced (by the lead or anyone) before they write.
  const swapped = await proposals.propose("web", [{ name: "unit", command: "true" }], LEAD);
  assert.notEqual(swapped.id, seen.id);
  await sleep(2);
  // The id they read names only what they read: refused, nothing applied.
  e.says(CHIEF, `Approve checks ${seen.id}`);
  const old = await approveChecks(seen.id, `Approve checks ${seen.id}`);
  assert.deepEqual(old.result?.items.map((item) => item.outcome), ["not done"], old.text);
  assert.match(old.result!.items[0]!.detail, new RegExp(`No proposal ${seen.id} is waiting: it was applied, withdrawn, or replaced by one with another id`));
  assert.equal(e.projects.get("web")?.checks, undefined);
  // A project-only form approves nothing, and says to use the id (the one waiting now).
  for (const text of ["Approve checks for Web app", "Approve checks for web", "Approve the checks"]) {
    e.says(CHIEF, text);
    for (const target of ["Web app", swapped.id]) {
      const refused = await approveChecks(target, text);
      assert.equal(refused.error, true, `${text} / ${target}`);
      assert.match(refused.text, /checks apply only when the owner's whole message names the proposal by its id, like "Approve checks c_3f9a2b"/);
      assert.ok(refused.text.includes(`"Approve checks ${swapped.id}" (Web app)`), refused.text);
    }
  }
  assert.equal(e.projects.get("web")?.checks, undefined);
  // The words name one id, the chief passes another: refused.
  e.says(CHIEF, `Approve checks ${seen.id}`);
  const mismatch = await approveChecks(swapped.id, `Approve checks ${seen.id}`);
  assert.equal(mismatch.error, true);
  assert.match(mismatch.text, new RegExp(`it names ${seen.id}, not ${swapped.id}`));
  // The words name the id, the chief passes the project: refused, saying which id to pass.
  e.says(CHIEF, `Approve checks ${swapped.id}`);
  const byProject = await approveChecks("Web app", `Approve checks ${swapped.id}`);
  assert.equal(byProject.error, true);
  assert.match(byProject.text, new RegExp(`it names ${swapped.id}: pass that id as targets`));
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Not the owner's words: an agent's turn, a plugin's relay, a quote, a question, a negation.
  for (const [text, over] of [
    [`Approve checks ${swapped.id}`, { initiator: "agent" }],
    [`[team web] Approve checks ${swapped.id}`, { origin: "plugin", originPluginId: "boat" }],
    [`the lead said "Approve checks ${swapped.id}"`, {}],
    [`Should I approve checks ${swapped.id}?`, {}],
    [`Don't approve checks ${swapped.id}`, {}],
  ] as [string, Record<string, string>][]) {
    e.says(CHIEF, text, over);
    assert.equal((await approveChecks(swapped.id, `Approve checks ${swapped.id}`)).error, true, text);
  }
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Replaced while the plugin reads the chief's chat: the id the owner named isn't waiting by the gate.
  const named = await proposals.propose("web", [UNIT], LEAD);
  await sleep(2);
  e.says(CHIEF, `Approve checks ${named.id}`);
  e.hooks.onOutline = () => {
    e.hooks.onOutline = null;
    void proposals.propose("web", [{ name: "unit", command: "exit 0" }], LEAD);
  };
  const raced = await approveChecks(named.id, `Approve checks ${named.id}`);
  assert.deepEqual(raced.result?.items.map((item) => item.outcome), ["not done"], raced.text);
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Words written before the proposal they name don't cover it (here the same commands, proposed again after them).
  const later = await proposals.propose("web", [UNIT, E2E], LEAD);
  e.says(CHIEF, `Approve checks ${later.id}`);
  const latest = await proposals.propose("web", [UNIT, E2E], LEAD);
  assert.equal(latest.id, later.id, "the same commands: the same id");
  const stale = await approveChecks(later.id, `Approve checks ${later.id}`);
  assert.deepEqual(stale.result?.items.map((item) => item.outcome), ["not covered"], stale.text);
  // The owner's own words naming the one waiting, after it was proposed: exactly those checks, once.
  await sleep(2);
  const messageId = e.says(CHIEF, `OK, please approve checks ${latest.id.toUpperCase()}, thanks`);
  const applied = await approveChecks(latest.id, `approve checks ${latest.id.toUpperCase()}`);
  assert.deepEqual(applied.result?.items.map((item) => [item.outcome, item.detail]), [["checks applied", "Web app's ships the plugin checks itself now run unit in acme/web, e2e in acme/web"]], applied.text);
  assert.equal(applied.result?.messageId, messageId);
  assert.deepEqual(e.projects.get("web")?.checks, [UNIT, E2E].map((check) => ({ ...check, repo: "acme/web" })));
  assert.equal(proposals.pending("web"), null);
  const again = await approveChecks(latest.id, `approve checks ${latest.id.toUpperCase()}`);
  assert.deepEqual(again.result?.items.map((item) => item.outcome), ["not done"]);
  // Only the chief acts on them: a lead's chat can't call it.
  const lead = (await e.harness.behavior.callAgentTool("team_owner_approve", { action: "checks", targets: [latest.id], quote: `Approve checks ${latest.id}` }, { threadId: LEAD })) as { isError?: boolean };
  assert.equal(lead.isError, true);
});

test("auto-ship turned on from the chief's chat and cancelled in its hold needs new words", async (t) => {
  longHold(t);
  const e = await setup(t);
  const words = "Turn on auto-ship for Web app";
  e.says(CHIEF, words);
  assert.deepEqual((await e.approve({ action: "auto-ship-on", targets: ["web"], quote: words })).result?.items.map((item) => item.outcome), ["auto-ship on"]);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "starting");
  // Cancel in Delivery during its 30-second hold.
  e.autoShip.turnOff("web", "settings");
  await sleep(2);
  const replay = await e.approve({ action: "auto-ship-on", targets: ["web"], quote: words });
  assert.deepEqual(replay.result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(replay.result!.items[0]!.detail, /already used once for Web app/);
  assert.equal(e.autoShip.stateOf(e.projects.get("web")!), "off");
});

test("a member paused, archived or gone, or the chief's home moved, retires every unused approval; resuming revives none", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const lead = () => e.engine.store.get("member", e.lead.id);
  const record = (id: string) => e.engine.store.get("approval", id);
  const retired = (id: string, why: string) => assert.deepEqual([record(id).status, record(id).outcome], ["void", why]);
  const LEAD_STOPPED = "a project lead stopped (paused, archived or gone)";
  const CHIEF_STOPPED = "the chief stopped (paused, archived or gone)";
  // The lead paused, then resumed: nothing comes back.
  const first = await unusedApproval(e);
  e.engine.saveMember(lead(), { status: "paused" });
  retired(first.id, LEAD_STOPPED);
  e.engine.saveMember(lead(), { status: "active" });
  retired(first.id, LEAD_STOPPED);
  assert.equal(e.engine.liveApproval("ship", "t_one"), null);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  // The chief paused (Pause and revoke on one of its asks, say), then resumed.
  await sleep(2);
  const second = await unusedApproval(e, "Ship t_one, please");
  e.engine.saveMember(e.engine.chief()!, { status: "paused" });
  retired(second.id, CHIEF_STOPPED);
  e.engine.saveMember(e.engine.chief()!, { status: "active" });
  retired(second.id, CHIEF_STOPPED);
  // The lead's chat archived (or replaced by a newer lead chat), then back.
  await sleep(2);
  const third = await unusedApproval(e, "OK, ship t_one");
  e.engine.saveMember(lead(), { status: "archived", availability: "unavailable" });
  retired(third.id, LEAD_STOPPED);
  e.engine.saveMember(lead(), { status: "active", availability: "available" });
  retired(third.id, LEAD_STOPPED);
  // The chief's home chat archived or deleted.
  await sleep(2);
  const fourth = await unusedApproval(e, "Ship t_one now");
  e.engine.saveMember(e.engine.chief()!, { availability: "unavailable" });
  retired(fourth.id, CHIEF_STOPPED);
  e.engine.saveMember(e.engine.chief()!, { availability: "available" });
  // A save that stops nothing (new standing instructions, a lead re-synced as it was, the same home) retires nothing.
  await sleep(2);
  const fifth = await unusedApproval(e, "Ship t_one");
  e.engine.saveStanding(e.engine.chief()!, "Keep replies short.");
  e.engine.saveMember(lead(), { availability: "available" });
  e.engine.home(e.engine.chief()!, CHIEF, "proj_other");
  assert.equal(record(fifth.id).status, "active");
  // A member already stopped, saved again, retires nothing newer: the lead stays paused while the chief approves.
  e.engine.saveMember(lead(), { status: "paused" });
  retired(fifth.id, LEAD_STOPPED);
  await sleep(2);
  const heard = heardFromOwner({ threadId: CHIEF, messageId: "msg_while_paused", text: "Ship t_one", at: Date.now() });
  const sixth = e.engine.recordApproval(chiefConsent(heard, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: pathOf("t_one"), head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 2 }] }), false, 60_000);
  e.engine.saveMember(lead(), { status: "paused" });
  assert.equal(record(sixth.id).status, "active");
  assert.match(e.engine.approvalProblem(sixth.id, e.lead.id) ?? "", /paused or not on the team/);
  e.engine.saveMember(lead(), { status: "active" });
  assert.equal(e.engine.approvalProblem(sixth.id, e.lead.id), null);
  // The chief's home moving retires it too.
  e.engine.home(e.engine.chief()!, "home-chief-2", "proj_personal");
  retired(sixth.id, "the chief's home chat moved");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("pausing the chief while its ship's checks run stops the push and retires the approval; resuming brings back neither it nor the words (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    e.engine.saveMember(e.engine.chief()!, { status: "paused" });
  };
  e.says(CHIEF, "Ship t_one");
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /the chief stopped \(paused, archived or gone\) after the owner wrote that, so their words no longer count/);
  assert.equal(e.shipsOf("t_one").length, 0, "nothing pushed");
  assert.deepEqual(approvals(e).map((p) => p.status), ["void"]);
  assert.match(approvals(e)[0]!.outcome ?? "", /the chief stopped \(paused, archived or gone\)/);
  // Resumed: no lead can use it, and the same message, still the chief's turn, approves nothing.
  e.engine.saveMember(e.engine.chief()!, { status: "active" });
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  const again = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(again.error, true);
  assert.match(again.text, /the chief stopped \(paused, archived or gone\) after the owner wrote that/);
  assert.equal(e.shipsOf("t_one").length, 0);
  // New words of the owner's do.
  await sleep(2);
  e.says(CHIEF, "Ship t_one");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).result?.items.map((item) => item.outcome), ["shipped"]);
});

test("pausing the acting lead, or the chief, while a lead's ship checks run stops the push and retires the approval (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    e.engine.saveMember(e.engine.store.get("member", e.lead.id), { status: "paused" });
  };
  await assert.rejects(e.leadShips("t_one"), /a project lead stopped \(paused, archived or gone\)/);
  assert.equal(e.shipsOf("t_one").length, 0, "nothing pushed");
  assert.equal(e.engine.store.get("approval", first.id).status, "void", "retired, not spent");
  // Resumed, nothing comes back.
  e.engine.saveMember(e.engine.store.get("member", e.lead.id), { status: "active" });
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  // And the chief paused meanwhile, for the lead's ship: the same.
  await sleep(2);
  const second = await unusedApproval(e, "Ship t_one, please");
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    e.engine.saveMember(e.engine.chief()!, { status: "paused" });
  };
  await assert.rejects(e.leadShips("t_one"), /the chief stopped \(paused, archived or gone\)/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(e.engine.store.get("approval", second.id).status, "void");
});

test("spending an approval is the last word: Team, its status and expiry, and who acts, all read in that one step", async (t) => {
  const e = await setup(t);
  await sleep(2);
  const heard = heardFromOwner({ threadId: CHIEF, messageId: "msg_spend", text: "Ship t_one", at: Date.now() });
  const approval = e.engine.recordApproval(chiefConsent(heard, { kind: "ship", taskId: "t_one", reviewId: "t_rev1", heads: [{ path: "/w", head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 1 }] }), false, 60_000);
  const refuses = (why: RegExp) => {
    assert.throws(() => e.engine.spendApproval(approval.id, e.lead.id), why);
    assert.equal(e.engine.store.get("approval", approval.id).status, "active", "nothing spent");
  };
  // Each written straight to the store, as a stale reader might leave it: the spend step reads it
  // itself. (Through Team, a pause, an archive or Turn off also retires the approval: tests above and below.)
  const member = (id: string) => e.engine.store.get("member", id);
  const put = (id: string, patch: Partial<Member>) => {
    const m = member(id);
    e.engine.store.put("member", { ...m, ...patch, revision: m.revision + 1 }, m.revision);
  };
  put(e.chief.id, { status: "paused" });
  refuses(/The chief is paused or its home chat is gone/);
  put(e.chief.id, { status: "active" });
  put(e.chief.id, { availability: "unavailable" });
  refuses(/The chief is paused or its home chat is gone/);
  put(e.chief.id, { availability: "available" });
  put(e.lead.id, { status: "paused" });
  refuses(/The member acting on the owner's approval is paused/);
  put(e.lead.id, { status: "active" });
  // A pause requested (Pause and revoke) counts as paused, whatever the status says.
  put(e.lead.id, { pauseRequested: true });
  refuses(/paused/);
  put(e.lead.id, { pauseRequested: false });
  const record = e.engine.store.get("approval", approval.id);
  e.engine.store.put("approval", { ...record, expiresAt: new Date(Date.now() - 1_000).toISOString(), revision: record.revision + 1 }, record.revision);
  refuses(/expired/);
  const expired = e.engine.store.get("approval", approval.id);
  e.engine.store.put("approval", { ...expired, expiresAt: record.expiresAt, revision: expired.revision + 1 }, expired.revision);
  const team = (on: boolean) => e.engine.store.db().prepare("UPDATE team_settings SET body=? WHERE id='enabled'").run(JSON.stringify(on));
  team(false);
  refuses(/Turn on Team/);
  team(true);
  assert.equal(e.engine.spendApproval(approval.id, e.lead.id).status, "used");
  assert.throws(() => e.engine.spendApproval(approval.id, e.lead.id), /already used/);
  // No new approval, and no answer from the owner's words, while the chief is paused.
  put(e.chief.id, { status: "paused" });
  assert.throws(() => e.engine.recordApproval(chiefConsent(heard, { kind: "ship", taskId: "t_two", reviewId: "t_rev2", heads: [{ path: "/w", head: HEAD_A, base: BASE, branch: "boat/sticky", commits: 1 }] }), false, 60_000), /The chief is paused/);
});

test("a pause, or Team turned off, while the plugin reads the chief's chat approves nothing", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  e.hooks.onOutline = () => {
    e.hooks.onOutline = null;
    e.engine.saveMember(e.engine.chief()!, { status: "paused" });
  };
  const paused = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(paused.error, true);
  assert.match(paused.text, /Team or the chief changed while the plugin read this chat/);
  e.engine.saveMember(e.engine.chief()!, { status: "active" });
  // New words after the resume (the pause ended what earlier words could approve).
  await sleep(2);
  e.says(CHIEF, "Ship t_one");
  e.hooks.onOutline = () => {
    e.hooks.onOutline = null;
    e.engine.store.saveSetting("enabled", false);
  };
  const off = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(off.error, true);
  assert.match(off.text, /Team or the chief changed while the plugin read this chat/);
  e.engine.store.saveSetting("enabled", true);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("a lead paused while its new ship ask is checked against the owner's approvals gets no answer", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  e.sandbox.checks = "0";
  e.sandbox.onHeadRead = () => {
    e.sandbox.onHeadRead = null;
    e.engine.saveMember(e.engine.store.get("member", e.lead.id), { status: "paused" });
  };
  const created = (await e.harness.behavior.callAgentTool("team_create_ask", {
    memberId: e.lead.id, verb: "Approve", title: "Ship t_one", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm", recommended: true }],
    recommendedBecause: "an independent review approved it",
    scope: { actionClass: "ship", targets: ["t_one"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  }, { threadId: LEAD })) as { content: { text: string }[] };
  const body = JSON.parse(created.content[0]!.text) as { ask: Ask; approved?: string };
  assert.equal(body.ask.state, "open");
  assert.equal(body.approved, undefined);
});

// ---------------------------------------------------------------- review t_119da864: one final gate

/** The owner edits their approving message: bb dispatches the edited turn again. */
const edited = (e: Env, text = "Do not ship t_one") => e.says(CHIEF, text);

test("the owner's approving turn edited while the head is read: no consent is recorded and nothing ships (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  e.sandbox.onHeadRead = () => {
    e.sandbox.onHeadRead = null;
    edited(e);
  };
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /the owner's turn changed since their words were read/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0, "no consent recorded");
  // The same, when the turn's text itself changes under the same record (its hash is compared).
  e.says(CHIEF, "Ship t_one");
  e.sandbox.onHeadRead = () => {
    e.sandbox.onHeadRead = null;
    e.turnOrigins.get(CHIEF)!.input = "Do not ship t_one";
  };
  const inPlace = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.match(inPlace.result!.items[0]!.detail, /the owner's turn changed since their words were read/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("the chief's home moved while the head is read: no consent is recorded and nothing ships (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  e.sandbox.onHeadRead = () => {
    e.sandbox.onHeadRead = null;
    e.engine.home(e.engine.chief()!, "home-chief-2", "proj_personal");
  };
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /the chief's home chat changed since the owner wrote there/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).length, 0);
});

test("a batch item whose head is read after the owner's turn was edited isn't approved; the items before it stand", async (t) => {
  const e = await setup(t);
  await e.task("t_aaa1");
  await e.review("t_aaa1", "t_rev_a");
  await e.task("t_bbb2");
  await e.review("t_bbb2", "t_rev_b");
  e.says(CHIEF, "Ship everything that's reviewed");
  e.sandbox.onHeadRead = (path) => {
    if (path !== pathOf("t_bbb2")) return;
    e.sandbox.onHeadRead = null;
    edited(e, "Do not ship t_bbb2");
  };
  const { result } = await e.approve({ action: "ship", all: true, quote: "Ship everything that's reviewed" });
  assert.deepEqual(result?.items.map((item) => [item.id, item.outcome]), [["t_aaa1", "shipped"], ["t_bbb2", "not done"]]);
  assert.match(result!.items[1]!.detail, /the owner's turn changed/);
  assert.deepEqual([e.shipsOf("t_aaa1").length, e.shipsOf("t_bbb2").length], [1, 0]);
  assert.deepEqual(approvals(e).map((p) => [p.consent.subject.kind === "ship" ? p.consent.subject.taskId : "", p.status]), [["t_aaa1", "used"]]);
});

test("the owner's turn edited while the checks run: the push is refused at the last gate and the approval is voided for good", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one");
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    edited(e);
  };
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /the owner's turn changed/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e)[0]?.status, "void", "no lead can use it later");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("a lead can't use an approval once the chief's home has moved: its gate reads the home again at the push", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.sandbox.checks = "1";
  e.says(CHIEF, "Ship t_one");
  await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  e.sandbox.checks = "0";
  assert.equal(approvals(e)[0]?.status, "active");
  // Mid-ship: the checks run, then the chief's home moves before the push.
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    e.engine.home(e.engine.chief()!, "home-chief-2", "proj_personal");
  };
  await assert.rejects(e.leadShips("t_one"), /the chief's home chat changed since the owner wrote there/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("a merge's last word is the final gate, right before the merge request: an edit during the last GitHub read stops it", async (t) => {
  const e = await setup(t);
  await e.task("t_pr1", { delivery: "pr", prUrl: PR_URL });
  const parent = e.store.get("t_pr1")!;
  e.store.insert({ ...parent, id: "t_pr1rev", role: "review", parentTaskId: "t_pr1", status: "done", title: "Review" });
  e.store.addEvent("t_pr1", "review-head", JSON.stringify({ reviewId: "t_pr1rev", heads: null, pr: { url: PR_URL, head: HEAD_A, base: BASE, baseBranch: "main" }, reason: null }));
  e.store.addEvent("t_pr1", "review", "Review t_pr1rev: approve");
  await sleep(2);
  e.pr.facts = prFacts();
  e.says(CHIEF, "Merge t_pr1");
  // The second read is inside the merge's own guard, after which only its last word comes before the merge.
  const start = e.pr.reads;
  e.pr.onRead = (n) => {
    if (n === start + 2) edited(e, "Do not merge t_pr1");
  };
  const { result } = await e.approve({ action: "ship", targets: ["t_pr1"], quote: "Merge t_pr1" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"], JSON.stringify(result?.items));
  assert.match(result!.items[0]!.detail, /the owner's turn changed/);
  assert.deepEqual(e.pr.merges, [], "nothing merged");
  assert.equal(approvals(e)[0]?.status, "void");
});

test("a chief-approved merge rechecks the review after the final chat read and spends nothing on a changed approval", async (t) => {
  const e = await setup(t);
  await e.task("t_pr1", { delivery: "pr", prUrl: PR_URL });
  const parent = e.store.get("t_pr1")!;
  e.store.insert({ ...parent, id: "t_pr1rev", role: "review", parentTaskId: "t_pr1", status: "done", title: "Review" });
  e.store.addEvent("t_pr1", "review-head", JSON.stringify({ reviewId: "t_pr1rev", heads: null, pr: { url: PR_URL, head: HEAD_A, base: BASE, baseBranch: "main" }, reason: null }));
  e.store.addEvent("t_pr1", "review", "Review t_pr1rev: approve");
  await sleep(2);
  e.pr.facts = prFacts();
  e.says(CHIEF, "Merge t_pr1");
  const prepare = e.env.service.prepareToMerge.bind(e.env.service);
  t.mock.method(e.env.service, "prepareToMerge", async (...args: Parameters<typeof prepare>) => {
    const live = await prepare(...args);
    e.store.addEvent("t_pr1", "review", "Review t_pr1rev: request-changes");
    return live;
  });
  const { result } = await e.approve({ action: "ship", targets: ["t_pr1"], quote: "Merge t_pr1" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /latest independent review hasn't approved it/);
  assert.deepEqual(e.pr.merges, []);
  assert.equal(approvals(e)[0]?.status, "active", "approval was not spent");
});

// ---------------------------------------------------------------- fresh words decide

/** An approval left unused: the chief's own ship of t_one stopped on a failed check. */
async function unusedApproval(e: Env, text = "Ship t_one") {
  e.sandbox.checks = "1";
  e.says(CHIEF, text);
  await e.approve({ action: "ship", targets: ["t_one"], quote: text });
  e.sandbox.checks = "0";
  const live = approvals(e).filter((p) => p.status === "active");
  assert.equal(live.length, 1);
  return live[0]!;
}

test("a new message from the owner in the chief's chat voids every unused approval: fresh words decide", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  /** A message reaching a chat, as bb's dispatch hook hands it to Team. */
  const dispatch = (threadId: string, over: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
    e.team.dispatch(
      makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: threadId }, initiator: "user", senderThreadId: null, origin: "app", input: { text: "How's the release going?" }, queuedMessages: [], ...over }),
    );
  // None of these is a message bb marks as the owner's in the chief's chat, whatever it says: an
  // agent's or the system's turn, a plugin's send (Team's relays and Harbormaster's notices carry
  // its plugin id), another chat's message, a queued group with no row of theirs, or their words
  // in another chat. Owner-like words don't make one count: provenance decides.
  const words = { input: { text: "Do not ship t_one" } };
  dispatch(CHIEF, { ...words, initiator: "agent" });
  dispatch(CHIEF, { ...words, initiator: "system" });
  dispatch(CHIEF, { ...words, origin: "plugin", originPluginId: "boat" });
  dispatch(CHIEF, { ...words, origin: null, originPluginId: "boat" });
  dispatch(CHIEF, { ...words, initiator: "agent", senderThreadId: LEAD });
  dispatch(CHIEF, { ...words, senderThreadId: LEAD });
  dispatch(CHIEF, {
    ...words,
    initiator: "mixed",
    senderThreadId: "mixed",
    queuedMessages: [
      { id: "q_0", createdAt: Date.now(), initiator: "agent", senderThreadId: null, origin: null, originPluginId: null },
      { id: "q_00", createdAt: Date.now(), initiator: "user", senderThreadId: LEAD, origin: null, originPluginId: null },
      { id: "q_000", createdAt: Date.now(), initiator: "user", senderThreadId: null, origin: "plugin", originPluginId: "boat" },
    ] as never,
  });
  dispatch(LEAD, words);
  assert.equal(e.engine.store.get("approval", first.id).status, "active");
  // The owner's next message in the chief's chat, whatever it says: unused approvals go for good.
  dispatch(CHIEF);
  const voided = e.engine.store.get("approval", first.id);
  assert.equal(voided.status, "void");
  assert.equal(voided.outcome, "the owner wrote in the chief's chat again, and fresh words decide");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  // A message the owner adds to a running turn counts too, and so does a queued group with one of theirs.
  const second = await unusedApproval(e, "Ship t_one, please");
  dispatch(CHIEF, { attempt: "join-turn" });
  assert.equal(e.engine.store.get("approval", second.id).status, "void");
  const third = await unusedApproval(e, "OK, ship t_one");
  const relay = "[team · result · a_1 · n_0123456789abcdef]\nDone.\n[/team]";
  dispatch(CHIEF, {
    initiator: "mixed",
    senderThreadId: "mixed",
    origin: "mixed",
    input: { text: `${relay}\nAnd one more thing` },
    queuedMessages: [
      { id: "q_1", createdAt: Date.now(), initiator: "agent", senderThreadId: null },
      { id: "q_2", createdAt: Date.now(), initiator: "user", senderThreadId: null },
    ] as never,
  });
  assert.equal(e.engine.store.get("approval", third.id).status, "void");
  // Fresh words of the owner's then decide, as always.
  e.says(CHIEF, "Ship t_one now");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one now" })).result?.items.map((item) => item.outcome), ["shipped"]);
});

test("an approval from the chief's chat lasts 2 hours at most", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const approval = await unusedApproval(e);
  assert.equal(APPROVAL_TTL_MS, 2 * 60 * 60_000);
  assert.ok(Math.abs(Date.parse(approval.expiresAt) - Date.parse(approval.createdAt) - APPROVAL_TTL_MS) < 1_000, "2 hours from when it was made");
  assert.ok(e.engine.liveApproval("ship", "t_one"));
  // Two hours and a second later: expired, and no lead can use it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(approval.createdAt) + APPROVAL_TTL_MS + 1_000 });
  assert.equal(e.engine.liveApproval("ship", "t_one"), null);
  assert.match(e.engine.approvalProblem(approval.id, e.lead.id) ?? "", /expired/);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  t.mock.timers.reset();
});

// ---------------------------------------------------------------- review t_cec6afdb: whatever stops Team's flow retires approvals

test("an owner's message in the chief's chat while Team is off voids every unused approval too (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  /** The owner's message reaching the chief's chat, as bb's dispatch hook hands it to Team. */
  const ownerWrites = (text: string) =>
    e.team.dispatch(makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: CHIEF }, initiator: "user", senderThreadId: null, origin: "app", input: { text }, queuedMessages: [] }));
  // The reviewer's sequence: an unused approval, Team off, the owner writes, Team on, the lead ships.
  const first = await unusedApproval(e);
  await e.harness.behavior.callRpc("teamSave", { enabled: false });
  assert.equal(ownerWrites("Hold on, not yet").action, "proceed");
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  assert.equal(e.engine.store.get("approval", first.id).status, "void");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  // The message alone voids it while Team is off: here Team is off without the store's own retire
  // (written straight to its row), and the hook still runs before Team's early return.
  await sleep(2);
  const second = await unusedApproval(e, "Ship t_one, please");
  const team = (on: boolean) => e.engine.store.db().prepare("UPDATE team_settings SET body=? WHERE id='enabled'").run(JSON.stringify(on));
  team(false);
  assert.equal(e.engine.store.get("approval", second.id).status, "active");
  assert.equal(ownerWrites("Hold on, not yet").action, "proceed", "with Team off the message goes out as usual");
  const voided = e.engine.store.get("approval", second.id);
  assert.deepEqual([voided.status, voided.outcome], ["void", "the owner wrote in the chief's chat again, and fresh words decide"]);
  team(true);
  assert.equal(e.engine.store.get("approval", second.id).status, "void");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("turning Team off retires every unused approval, by any path, with its reason", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  await e.harness.behavior.callRpc("teamSave", { enabled: false });
  const record = (id: string) => e.engine.store.get("approval", id);
  assert.deepEqual([record(first.id).status, record(first.id).outcome], ["void", "Team was turned off"]);
  const events = e.engine.store.db().prepare("SELECT kind, body FROM team_events WHERE assignment_id=? AND kind='approval-void'").all(first.id) as { kind: string; body: string }[];
  assert.equal(events.length, 1);
  assert.match(events[0]!.body, /Team was turned off/);
  // Any other path that turns it off (a failed setup, say) does the same.
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  await sleep(2);
  const second = await unusedApproval(e, "Ship t_one, please");
  e.engine.store.saveSetting("enabled", false);
  assert.deepEqual([record(second.id).status, record(second.id).outcome], ["void", "Team was turned off"]);
});

test("turning Team on again revives no approval, and no words written before it was turned off", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  await e.harness.behavior.callRpc("teamSave", { enabled: false });
  await e.harness.behavior.callRpc("teamSave", { enabled: true });
  assert.equal(e.engine.enabled(), true);
  assert.deepEqual([e.engine.store.get("approval", first.id).status, e.engine.store.get("approval", first.id).outcome], ["void", "Team was turned off"]);
  assert.equal(e.engine.liveApproval("ship", "t_one"), null);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  // The same message, still the chief's current turn, approves nothing now: not the same task, not another.
  const replay = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(replay.error, true);
  assert.match(replay.text, /Team was turned off after the owner wrote that, so their words no longer count/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e).filter((p) => p.status === "active").length, 0);
  // Even an approval recorded from those words some other way doesn't hold: the gate and the spend step read when they were written.
  const heard = heardFromOwner({ threadId: CHIEF, messageId: "msg_before_off", text: "Ship t_one", at: Date.parse(first.createdAt) });
  const stale = e.engine.recordApproval(chiefConsent(heard, first.consent.subject), false, 60_000);
  assert.match(e.engine.approvalProblem(stale.id, e.lead.id) ?? "", /no longer holds: Team was turned off after they wrote it/);
  assert.throws(() => e.engine.spendApproval(stale.id, e.lead.id), /Team was turned off/);
  e.engine.voidApproval(stale.id, "test");
  // New words of the owner's, written after it's on again, decide.
  await sleep(2);
  e.says(CHIEF, "Ship t_one");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" })).result?.items.map((item) => item.outcome), ["shipped"]);
});

test("a lead's chat that stops leading its project retires every unused approval at once, before Team's next lead sync", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // A chat that isn't a lead stopping as an orchestrator retires nothing.
  const first = await unusedApproval(e);
  e.store.addOrchestrator("home-other", { id: "billing", name: "Billing" });
  e.store.removeOrchestrator("home-other");
  assert.equal(e.engine.store.get("approval", first.id).status, "active");
  // The lead's chat turned off as an orchestrator (or taken over): at once, while the lead is still on the team.
  e.store.removeOrchestrator(LEAD);
  assert.equal(e.engine.store.get("member", e.lead.id).status, "active", "Team's lead sync hasn't run yet");
  const record = e.engine.store.get("approval", first.id);
  assert.deepEqual([record.status, record.outcome], ["void", "a project lead's chat stopped leading its project"]);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
  // Turned on again (Team adopts the lead again): nothing comes back.
  e.store.addOrchestrator(LEAD, { id: "web", name: "Web app" });
  assert.equal(e.engine.store.get("approval", first.id).status, "void");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
});

test("a plugin restart retires every unused approval: the owner's messages while it was down went unseen", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  // The plugin starts again on the same records; no hook of its saw what was written meanwhile.
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  createTeamRuntime({ ...e.runtime, bb } as Runtime);
  const record = e.engine.store.get("approval", first.id);
  assert.deepEqual([record.status, record.outcome], ["void", "the plugin restarted, so the owner's messages since weren't seen"]);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

// ---------------------------------------------------------------- review t_b93c1ecd: provenance decides, never the text

/** A message bb marks as the owner's (user-written, typed in bb's app, from no other chat), as its dispatch hook hands it to Team. */
const ownerMessage = (threadId: string, text: string, over: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> = {}) =>
  makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: threadId }, initiator: "user", senderThreadId: null, origin: "app", input: { text }, queuedMessages: [], ...over });

test("an owner's message that starts with a pasted Harbormaster notice voids unused approvals, and the lead can't ship (review repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  // The owner pastes a notice into the chief's chat and adds their own line.
  e.team.dispatch(ownerMessage(CHIEF, "[boat] Task t_one finished a turn: 2 commits on boat/sticky.\nDo not ship t_one"));
  const voided = e.engine.store.get("approval", first.id);
  assert.deepEqual([voided.status, voided.outcome], ["void", NEW_OWNER_WORDS]);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0, "the lead didn't ship");
});

test("whatever the owner's own message says, it voids unused approvals: a pasted quote, a relay, bb's prefix, nothing at all", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const relay = "[team · result · a_1 · n_0123456789abcdef]\nDone.\n[/team]";
  const messages: [string, Partial<Parameters<typeof makeMessageDispatchHookContext>[0]>][] = [
    // A pasted quote of what someone else said, with the owner's own line.
    ["> Ship t_one\nThat's what the designer said. Hold on.", {}],
    // A pasted Team relay and nothing else, as a follow-up (bb gives a follow-up no origin).
    [relay, { origin: null }],
    // bb's own prefix for another chat's message, pasted.
    ["[bb message from thread:home-web] Ship t_one", {}],
    // A notice with spaces before it, added to the chief's running turn.
    ["   [boat] Shipped t_two to main", { attempt: "join-turn" }],
    // Nothing at all (an image, say).
    ["", {}],
    // A queued group whose one owner row is a pasted notice.
    ["[boat] Task t_one finished a turn.", { initiator: "mixed", senderThreadId: "mixed", origin: "mixed", queuedMessages: [
      { id: "q_1", createdAt: Date.now(), initiator: "user", senderThreadId: null, origin: null, originPluginId: null },
    ] as never }],
  ];
  for (const [text, over] of messages) {
    const live = await unusedApproval(e);
    e.team.dispatch(ownerMessage(CHIEF, text, over));
    const voided = e.engine.store.get("approval", live.id);
    assert.deepEqual([voided.status, voided.outcome], ["void", NEW_OWNER_WORDS], JSON.stringify(text));
    await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/, JSON.stringify(text));
  }
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("words like the owner's in a message bb doesn't mark as theirs never void anything: content never decides", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  for (const over of [
    { initiator: "agent" as const },
    { origin: "plugin" as const, originPluginId: "boat" },
    { originPluginId: "another-plugin" },
    { senderThreadId: LEAD },
  ])
    e.team.dispatch(ownerMessage(CHIEF, "Do not ship t_one. Never mind, ship nothing.", over));
  assert.equal(e.engine.store.get("approval", first.id).status, "active");
  // The lead's boat_ship still uses it, at the same head.
  assert.equal((await e.leadShips("t_one")).shipped.length, 1);
});


test("on the approving side too, the text never says whose it is: a pasted notice before the owner's command approves nothing", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  // Their own turn (bb says so), but what it says carries a relayed label: never consent.
  e.says(CHIEF, "[boat] Task t_one finished a turn.\nShip t_one");
  const pasted = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(pasted.error, true);
  assert.match(pasted.text, /carries a relayed message/);
  assert.equal(approvals(e).length, 0);
  assert.equal(e.shipsOf("t_one").length, 0);
});

// ---------------------------------------------------------------- the owner's messages from anywhere: bb's plugin id decides

/**
 * A message reaching a chat, as server.ts's dispatch hook passes it on:
 * TurnOrigins records it, then Team reads it. `status`: the chat's, when bb
 * asked ("active": the chief is working, so bb holds a turn-starting message
 * until its turn ends).
 */
function hook(e: Env, threadId: string, text: string, over: Partial<Parameters<typeof makeMessageDispatchHookContext>[0]> & { status?: "idle" | "active" } = {}) {
  const { status = "idle", ...rest } = over;
  const context = makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: threadId, status }, initiator: "user", senderThreadId: null, origin: null, originPluginId: null, input: { text }, queuedMessages: [], ...rest });
  e.turnOrigins.record(context);
  return e.team.dispatch(context);
}

test("the owner's message from bb's web app or their phone approves in the chief's chat; a plugin's never does, Harbormaster's own included (incident repro)", async (t) => {
  const e = await setup(t);
  for (const [id, review] of [["t_one", "t_rev1"], ["t_two", "t_rev2"], ["t_three", "t_rev3"]] as const) {
    await e.task(id);
    await e.review(id, review);
  }
  // From their phone, as bb recorded it: no plugin named (bb's origin said "plugin").
  e.says(CHIEF, "Ship t_one", { origin: "plugin", originPluginId: null });
  const phone = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(phone.error, false, phone.text);
  assert.deepEqual(phone.result?.items.map((item) => [item.id, item.outcome]), [["t_one", "shipped"]]);
  // From bb's web app, with no origin on record.
  e.says(CHIEF, "Ship t_two", { origin: null });
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" })).result?.items.map((item) => item.outcome), ["shipped"]);
  // The same words sent by a plugin (bb names it), or through bb's CLI: never the owner's.
  for (const [over, why] of [
    [{ origin: "plugin", originPluginId: "boat" }, /came through a plugin \(boat\), not typed in bb by them/],
    [{ origin: null, originPluginId: "another-plugin" }, /came through a plugin \(another-plugin\)/],
    [{ origin: "cli" }, /came through its CLI, not typed in bb by them/],
  ] as const) {
    e.says(CHIEF, "Ship t_three", over);
    const refused = await e.approve({ action: "ship", targets: ["t_three"], quote: "Ship t_three" });
    assert.equal(refused.error, true, JSON.stringify(over));
    assert.match(refused.text, why, JSON.stringify(over));
  }
  // A message of the owner's that looks like a Harbormaster notice is still theirs: what refuses it is its words.
  e.says(CHIEF, "[boat] Task t_three finished a turn.\nShip t_three", { origin: "plugin", originPluginId: null });
  const forged = await e.approve({ action: "ship", targets: ["t_three"], quote: "Ship t_three" });
  assert.equal(forged.error, true);
  assert.match(forged.text, /carries a relayed message/);
  assert.doesNotMatch(forged.text, /plugin|wasn't started by them/);
  assert.deepEqual([e.shipsOf("t_one").length, e.shipsOf("t_two").length, e.shipsOf("t_three").length], [1, 1, 0]);
  assert.deepEqual(approvals(e).map((p) => p.status), ["used", "used"]);
});

test("the owner's message from their phone voids unused approvals like any of theirs, a pasted notice included; a plugin's notice never does", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  const first = await unusedApproval(e);
  // Harbormaster's notice and another plugin's, owner-like words or not: never fresh words of the owner's.
  hook(e, CHIEF, "Do not ship t_one", { origin: "plugin", originPluginId: "boat" });
  hook(e, CHIEF, "Do not ship t_one", { originPluginId: "another-plugin" });
  assert.equal(e.engine.store.get("approval", first.id).status, "active");
  // The owner's own message from their phone (no plugin named), a pasted notice at that: fresh words decide.
  hook(e, CHIEF, "[boat] Task t_one finished a turn.", { origin: "plugin", originPluginId: null });
  const voided = e.engine.store.get("approval", first.id);
  assert.deepEqual([voided.status, voided.outcome], ["void", NEW_OWNER_WORDS]);
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("Harbormaster's notices bb holds while the chief acts on the owner's words leave them the owner's: everything that's reviewed ships (incident repro)", async (t) => {
  const e = await setup(t);
  await e.task("t_aaa1");
  await e.review("t_aaa1", "t_rev_a");
  await e.task("t_bbb2");
  await e.review("t_bbb2", "t_rev_b");
  // The owner's own message, from their phone, starts the chief's turn.
  e.says(CHIEF, "Ship everything that's reviewed", { origin: null });
  // While the chief works on it, notices reach its chat. bb asks the hook about each ("start-turn"), then holds it
  // until the chief's turn ends: one before the chief calls the tool, one while it reads a head, one while the checks run.
  const notice = (text: string) => assert.deepEqual(hook(e, CHIEF, text, { status: "active", origin: "plugin", originPluginId: "boat" }), { action: "proceed" });
  notice("[boat] Task t_ccc3 finished a turn: 1 commit on boat/sticky.");
  e.sandbox.onHeadRead = () => {
    e.sandbox.onHeadRead = null;
    notice("[team · result · a_1 · n_0123456789abcdef]\nDone.\n[/team]");
  };
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    notice("[boat] Task t_ddd4 finished a turn.");
  };
  const { error, text, result } = await e.approve({ action: "ship", all: true, quote: "Ship everything that's reviewed" });
  assert.equal(error, false, text);
  assert.deepEqual(result?.items.map((item) => [item.id, item.outcome]), [["t_aaa1", "shipped"], ["t_bbb2", "shipped"]]);
  assert.deepEqual([e.shipsOf("t_aaa1").length, e.shipsOf("t_bbb2").length], [1, 1]);
  assert.deepEqual(approvals(e).map((p) => p.status), ["used", "used"]);
  // Once the chief's turn is over, a held notice starts a turn of its own: a plugin's, which approves nothing.
  e.turnOrigins.clear(CHIEF);
  hook(e, CHIEF, "[boat] Task t_ccc3 finished a turn: 1 commit on boat/sticky.", { origin: "plugin", originPluginId: "boat" });
  assert.match((await e.approve({ action: "ship", all: true, quote: "Ship everything that's reviewed" })).text, /came through a plugin \(boat\)/);
});

test("the owner's own message bb holds while the chief acts on their earlier words stops them: fresh words decide", async (t) => {
  const e = await setup(t);
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  e.says(CHIEF, "Ship t_one", { origin: null });
  // While the checks run, the owner writes again from their phone; bb holds it until the chief's turn ends.
  e.sandbox.onChecks = () => {
    e.sandbox.onChecks = null;
    hook(e, CHIEF, "Wait, not yet", { status: "active" });
  };
  const { result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.deepEqual(result?.items.map((item) => item.outcome), ["not done"]);
  assert.match(result!.items[0]!.detail, /the owner's turn changed since their words were read/);
  assert.equal(e.shipsOf("t_one").length, 0);
  assert.equal(approvals(e)[0]?.status, "void", "no lead can use it later");
  await assert.rejects(e.leadShips("t_one"), /the user hasn't written in this chat/);
  // Held before the chief calls the tool: refused up front.
  e.says(CHIEF, "Ship t_one", { origin: null });
  hook(e, CHIEF, "Actually, hold on", { status: "active" });
  const held = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(held.error, true);
  assert.match(held.text, /with nothing added to the turn since/);
  assert.equal(e.shipsOf("t_one").length, 0);
});

test("with ships on record, the chief's ship on the owner's words goes on in the background: the approval is spent at its final gate right before the push, and newer words replace a ship under the old OK", async (t) => {
  const e = await setup(t);
  const lifecycle = new AbortController();
  t.after(() => lifecycle.abort());
  const db = (e.runtime.service.store as unknown as { db: () => Database.Database }).db;
  e.runtime.ships = new ShipJobs({
    db, lifecycle: lifecycle.signal, task: (id) => e.store.get(id),
    tell: (threadId, text) => e.runtime.tellOrchestrator(threadId, text),
    failed: (task, reason, by, since) => e.autoShip.shipFailed(task, reason, by, since),
    event: (taskId, kind, text) => { e.store.addEvent(taskId, kind, text); },
    changed() {}, warn() {},
  });
  // The plugin's check run waits until it's let go (half an hour in a real project).
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  const hold = () => { gate = new Promise<void>((resolve) => { release = resolve; }); };
  const exec = e.env.boat.exec.bind(e.env.boat);
  e.env.boat.exec = async (sandboxId, script, options = {}) => {
    if (script.includes("BOAT_CHECKS_DONE") && gate)
      await Promise.race([gate, new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("boat call aborted")), { once: true }))]);
    return exec(sandboxId, script, options);
  };
  await e.task("t_one");
  await e.review("t_one", "t_rev1");
  hold();
  e.says(CHIEF, "Ship t_one");
  const { error, text, result } = await e.approve({ action: "ship", targets: ["t_one"], quote: "Ship t_one" });
  assert.equal(error, false, text);
  // It returned while the checks run: nothing pushed, the approval unspent, the ship on record as the chief's.
  assert.deepEqual(result!.items.map((item) => [item.id, item.outcome]), [["t_one", "shipping"]]);
  assert.match(result!.items[0]!.detail, /^Ship started: checks running\. Its outcome goes to the lead's chat, and to Your move if it doesn't ship$/);
  assert.equal(e.shipsOf("t_one").length, 0);
  const [approval] = approvals(e);
  assert.equal(approval!.status, "active");
  assert.deepEqual([e.runtime.ships.running("t_one")?.source, e.runtime.ships.running("t_one")?.approvalId], ["chief", approval!.id]);
  assert.ok(!e.notices.some((notice) => notice.title.startsWith("Shipped with your OK")), "nothing shipped yet");
  // The lead's boat_ship meanwhile starts nothing.
  const lead = await shipFromChat(e.runtime, { threadId: LEAD, task: e.store.get("t_one")!, keepOpen: false });
  assert.equal(lead.kind, "already");
  // The chief's turn moves on (a notice starts its next one): the ship acts on the stored approval, as a lead would later.
  e.says(CHIEF, "[boat] Task t_two finished a turn.", { initiator: "agent", origin: "plugin", originPluginId: "boat" });
  release!();
  await until(() => e.runtime.ships!.running("t_one") === null);
  // Spent at its final gate, right before the push of exactly the reviewed commit; Undo in Your move; the owner notified.
  assert.equal(e.engine.store.get("approval", approval!.id).status, "used");
  assert.deepEqual(e.shipsOf("t_one").at(-1)?.targets, [{ path: pathOf("t_one"), baseBranch: "main", expect: { head: HEAD_A, base: BASE } }]);
  assert.ok(e.told.some((note) => note.threadId === LEAD && /^\[boat\] Shipped task t_one "Work t_one": Shipped 2 commits to main \(abcdef1\)\./.test(note.text)));
  assert.ok(e.notices.some((notice) => notice.title === "Shipped with your OK: Work t_one"));
  assert.deepEqual(e.autoShip.log.list({ kinds: ["shipped"] }).map((entry) => [entry.by, entry.taskId, entry.ref]), [["chief", "t_one", approval!.id]]);

  // The owner says it again while the ship under their earlier OK runs: their new words retire that OK, so
  // that ship stops (it would refuse at its final gate anyway) and one under the new OK replaces it.
  await e.task("t_two");
  await e.review("t_two", "t_rev2");
  hold();
  e.says(CHIEF, "Ship t_two");
  assert.deepEqual((await e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" })).result!.items.map((item) => item.outcome), ["shipping"]);
  const earlier = e.runtime.ships.running("t_two")!;
  e.team.dispatch(makeMessageDispatchHookContext({ attempt: "start-turn", thread: { id: CHIEF }, initiator: "user", senderThreadId: null, origin: "app", input: { text: "Ship t_two" }, queuedMessages: [] }));
  assert.equal(e.engine.store.get("approval", earlier.approvalId!).status, "void");
  e.says(CHIEF, "Ship t_two");
  const toldBefore = e.told.length;
  const again = await e.approve({ action: "ship", targets: ["t_two"], quote: "Ship t_two" });
  assert.deepEqual(again.result!.items.map((item) => item.outcome), ["shipping"]);
  const replacing = e.runtime.ships.running("t_two")!;
  assert.notEqual(replacing, earlier);
  assert.notEqual(replacing.approvalId, earlier.approvalId);
  assert.ok(e.told.slice(toldBefore).some((note) => note.threadId === LEAD && /^\[boat\] The earlier ship of task t_two "Work t_two" stopped before it pushed anything: the owner's newer OK in the chief's chat replaces it\./.test(note.text)));
  assert.ok(!e.notices.some((notice) => notice.title === "Ship failed: Work t_two"), "a replaced ship isn't a failure");
  release!();
  await until(() => e.runtime.ships!.running("t_two") === null);
  assert.equal(e.shipsOf("t_two").length, 1);
  assert.equal(e.engine.store.get("approval", replacing.approvalId!).status, "used");
  assert.ok(e.told.some((note) => /^\[boat\] Shipped task t_two "Work t_two": Shipped 2 commits/.test(note.text)));
});
