// Auto delivery (docs/team/SPEC.md §5.12): a project the owner set to ship
// automatically ships with no per-item OK, but only after the plugin checked,
// right before the push, that an independent review approved exactly this
// head on exactly this base with passing checks. The owner's switch is the
// only way on; the kill switches stop a ship in its hold; Undo reverts
// without force.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { AutoShipEntry, AutoShipProject } from "../contract-auto.ts";
import type { OwnerConsent } from "../contract-consent.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import { AutoShip, setAutoHoldForTests } from "../src/auto-ship.ts";
import { registerAutoShipRpc } from "../src/auto-ship-rpc.ts";
import { ProjectStore } from "../src/projects.ts";
import type { Runtime } from "../src/runtime.ts";
import { TaskStore, type Task } from "../src/store.ts";
import { TaskError } from "../src/service.ts";
import { shipConsent, shippedEvidence } from "../src/team/consent.ts";
import { makeService } from "./fakes.ts";

setAutoHoldForTests(40);

const PATH = "/home/user/work/web";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_1 = "c".repeat(40);
const BASE_2 = "d".repeat(40);
const PASSING = { typecheck: "pass", tests: "pass", build: "pass" };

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
  const pr: { facts: PullRequestFacts | null; merges: { id: string; head: string }[]; ready: number } = { facts: null, merges: [], ready: 0 };
  const autoShip = new AutoShip({
    db: handle,
    projects,
    service: env.service,
    notify: async (notice) => { notices.push(notice); },
    changed() {},
    warn() {},
    github: {
      pullRequest: async () => {
        if (!pr.facts) throw new Error("no pull requests here");
        return structuredClone(pr.facts);
      },
      markReady: async () => {
        pr.ready += 1;
        if (pr.facts) pr.facts.draft = false;
      },
      api: async (args) => { api.push(args); return apiAnswer(args); },
    },
    merge: async (id, facts, _signal, guard) => {
      await guard(store.get(id)!);
      pr.merges.push({ id, head: facts.head });
      return "merged";
    },
  });
  const runtime = {
    bb, service: env.service, projects, changed() {}, autoShip,
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here since the work was reported" }),
  } as unknown as Runtime;
  registerAutoShipRpc(runtime);
  // What the plugin reads in the sandbox now (with a fetch of the base).
  const now = { head: HEAD_A, base: BASE_1 };
  const previous = env.boat.execResult;
  env.boat.execResult = (script) =>
    script.includes("BOAT_HEAD") ? { exitCode: 0, stdout: `BOAT_HEAD 0 ${now.head} ${now.base} boat/sticky 2\n`, stderr: "" } : previous(script);
  const rpc = <T>(method: string, input: unknown, context?: unknown) => harness.behavior.callRpc(method, input, context as never) as Promise<T>;
  async function task(id = "t_ship", extra: Partial<Task> = {}): Promise<Task> {
    const { task: launched } = await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it." }, 5_000);
    return store.insert({
      ...launched, id, title: "Sticky header", status: "idle", error: null, delivery: "push", orchestratorThreadId: "home-web", threadId: null,
      repo: "acme/web", repoPath: PATH, baseBranch: "main", branch: "boat/sticky", boatProject: "web",
      finishedAt: new Date(Date.now() - 120_000).toISOString(), notifiedAt: new Date(Date.now() - 90_000).toISOString(), ...extra,
    });
  }
  /** An independent review task of `taskId` that approved `head` on `base` with these checks. */
  async function review(taskId: string, reviewId: string, head: string, base: string, checks: unknown = PASSING) {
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
      check.failed?.(error instanceof Error ? error.message : String(error));
      // What the orchestrator reads: the reason, then the hint.
      throw error instanceof TaskError ? new Error(`${error.message} | ${error.hint ?? ""}`) : error;
    });
    check.ran?.(shippedEvidence(result.shipped), result.shipped);
    return { result, check };
  }
  const enable = async () => {
    const project = await rpc<AutoShipProject>("enableAutoShip", { projectId: "web" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    return project;
  };
  return { env, store, projects, autoShip, runtime, notices, api, rpc, task, review, ship, enable, now, pr, setApi: (fn: (args: string[]) => unknown) => { apiAnswer = fn; } };
}

test("only the owner's tap turns it on: a hold with a push notice, then it ships with no per-item OK", async (t) => {
  const e = await setup(t);
  // Another plugin can't; neither can saveProject (its input has no auto).
  await assert.rejects(e.rpc("enableAutoShip", { projectId: "web" }, { experimental_caller: { kind: "plugin", pluginId: "other" } }), /Only the owner's tap in bb/);
  assert.equal(e.projects.get("web")?.delivery, "push");
  await e.task();
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  // Before it's on, the per-item OK still applies.
  await assert.rejects(e.ship("t_ship"), /the user hasn't written here/);
  const on = await e.rpc<AutoShipProject>("enableAutoShip", { projectId: "web" });
  assert.equal(on.state, "starting");
  assert.equal(on.policy?.kind, "policy");
  assert.equal(on.policy?.source, "settings");
  assert.match(on.policy!.ref, /^oc_/);
  assert.deepEqual(e.notices.map((notice) => notice.title), ["Auto-ship turned on for Web app"]);
  assert.match(e.notices[0]!.body, /Settings → Plugins → Harbormaster → Projects → Web app → Delivery/);
  // In its hold nothing ships automatically.
  await assert.rejects(e.ship("t_ship"), /starts at/);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(e.autoShip.state("web").projects[0]?.state, "on");
  const { result, check } = await e.ship("t_ship");
  assert.ok(check.ok && /auto-ship policy pol_\w+ for Web app \(independent review t_rev; typecheck pass, tests pass, build pass\)/.test(check.approval));
  // Pinned: exactly the reviewed head onto exactly the reviewed base.
  assert.deepEqual(e.env.boat.ships.at(-1)?.targets, [{ path: PATH, baseBranch: "main", expect: { head: HEAD_A, base: BASE_1 } }]);
  assert.equal(result.shipped.length, 1);
  const [shipped] = e.autoShip.log.list({ kinds: ["shipped"] });
  assert.deepEqual(
    { task: shipped?.taskId, head: shipped?.head, base: shipped?.base, review: shipped?.reviewTaskId, repo: shipped?.repo, checks: shipped?.checks?.map((c) => `${c.name}=${c.state}`) },
    { task: "t_ship", head: HEAD_A, base: BASE_1, review: "t_rev", repo: "acme/web", checks: ["typecheck=pass", "tests=pass", "build=pass"] },
  );
  assert.ok(shipped?.at);
  // Nothing per item reached the owner.
  assert.equal(e.notices.length, 1);
  assert.deepEqual(e.autoShip.log.list({ projectId: "web" }).map((entry) => entry.kind).reverse(), ["on", "shipped"]);
});

test("a head that isn't the reviewed one, a base that moved, and red or missing checks all refuse", async (t) => {
  const e = await setup(t);
  await e.enable();
  await e.task();
  await assert.rejects(e.ship("t_ship"), /hasn't approved it \| Request a new independent review/);
  await e.review("t_ship", "t_rev", HEAD_A, BASE_1);
  e.now.head = HEAD_B;
  await assert.rejects(e.ship("t_ship"), /aren't the ones review t_rev approved \(approved aaaaaaa, now bbbbbbb\)/);
  e.now.head = HEAD_A;
  e.now.base = BASE_2;
  await assert.rejects(e.ship("t_ship"), /main moved since review t_rev \(reviewed on ccccccc, now ddddddd\)\. \| Have the task rebase onto the latest main/);
  e.now.base = BASE_1;
  await e.review("t_ship", "t_rev2", HEAD_A, BASE_1, { typecheck: "pass", tests: "fail", build: "pass" });
  await assert.rejects(e.ship("t_ship"), /checks didn't pass \(tests=fail\)/);
  await e.review("t_ship", "t_rev3", HEAD_A, BASE_1, null);
  await assert.rejects(e.ship("t_ship"), /recorded no typecheck, test and build run/);
  await e.review("t_ship", "t_rev4", HEAD_A, BASE_1, { typecheck: "pass", tests: null, build: "pass" });
  await assert.rejects(e.ship("t_ship"), /recorded no typecheck, test and build run/);
  // An approval from something that isn't an independent review task of it doesn't count.
  e.store.addEvent("t_ship", "review-head", JSON.stringify({ reviewId: "t_ship", heads: [{ path: PATH, head: HEAD_A, base: BASE_1, branch: "boat/sticky", commits: 2 }], reason: null, checks: PASSING }));
  e.store.addEvent("t_ship", "review", "Review t_ship: approve");
  await assert.rejects(e.ship("t_ship"), /isn't an independent review task of t_ship/);
  assert.equal(e.env.boat.ships.length, 0);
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

test("the kill switches stop a ship waiting in its hold, instantly; turning it off works for anyone", async (t) => {
  const e = await setup(t);
  await e.enable();
  for (const [stop, expected] of [
    [() => e.rpc("pauseAutoShip", { projectId: "web" }), "paused"],
    [() => e.rpc("pauseAllAutoShips", {}), "paused-all"],
    [() => e.rpc("disableAutoShip", { projectId: "web" }, { experimental_caller: { kind: "plugin", pluginId: "other" } }), "off"],
  ] as const) {
    await e.task(`t_${expected.replace("-", "")}`);
    await e.review(`t_${expected.replace("-", "")}`, `t_rev_${expected.replace("-", "")}`, HEAD_A, BASE_1);
    const shipping = e.ship(`t_${expected.replace("-", "")}`);
    const rejected = assert.rejects(shipping, /paused or turned off for Web app during the 0-second hold, and nothing was pushed/);
    for (let i = 0; i < 100 && e.autoShip.state("web").projects[0]?.held.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(e.autoShip.state("web").projects[0]?.held[0]?.title, "Sticky header");
    await stop();
    await rejected;
    assert.equal(e.env.boat.ships.length, 0);
    assert.ok(e.autoShip.log.list({ kinds: [expected] }).length === 1);
    assert.equal(e.autoShip.log.list({ kinds: ["stopped"] })[0]?.taskId, `t_${expected.replace("-", "")}`);
    // Off: back to per-item OKs, and the delivery it had.
    if (expected === "off") assert.equal(e.projects.get("web")?.delivery, "push");
    // Back on for the next round: only the owner's taps.
    await assert.rejects(e.rpc("resumeAllAutoShips", {}, { experimental_caller: { kind: "plugin", pluginId: "other" } }), /Only the owner's tap/);
    await assert.rejects(e.rpc("resumeAutoShip", { projectId: "web" }, { experimental_caller: { kind: "plugin", pluginId: "other" } }), /Only the owner's tap/);
    await e.rpc("resumeAllAutoShips", {});
    await e.rpc("resumeAutoShip", { projectId: "web" });
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  assert.equal(e.autoShip.state("web").projects[0]?.state, "on");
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

test("a push that fails after the checks passed is recorded and the owner hears about it", async (t) => {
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

test("structural: only the owner's channels can turn auto on", () => {
  const files = (dir: string): string[] =>
    readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [`${dir}/${entry.name}`] : []);
  const sources = [...files("src"), ...files("web"), "server.ts"].map((path) => ({ path, text: readFileSync(new URL(`../${path}`, import.meta.url), "utf8") }));
  const callers = (pattern: RegExp) => sources.filter((source) => pattern.test(source.text)).map((source) => source.path).sort();
  // The store's policy write: only the auto-ship module.
  assert.deepEqual(callers(/\.setAutoPolicy\(/), ["src/auto-ship.ts"]);
  // Turning on: the settings handler (an owner tap) and the chat tool (the owner's own words), nothing else.
  assert.deepEqual(callers(/\.enableFromSettings\(|\.resume\(projectId|\.resumeAll\(/), ["src/auto-ship-rpc.ts"]);
  assert.deepEqual(callers(/\.enableFromChat\(/), ["src/delivery-policy-tool.ts"]);
  // No project input takes auto.
  for (const source of sources.filter((s) => /projectInputSchema = z\.object/.test(s.text)))
    assert.doesNotMatch(source.text.slice(source.text.indexOf("projectInputSchema = z.object")).split("});")[0]!, /"auto"/, source.path);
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

test("pull request projects: auto merges exactly the reviewed head once GitHub's checks on it passed and its rules allow it", async (t) => {
  const e = await setup(t);
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "pr" });
  await e.enable();
  assert.equal(e.autoShip.state("web").projects[0]?.landing, "pr");
  await e.task("t_pr", { delivery: "pr", prUrl: PR_URL });
  const parent = e.store.get("t_pr")!;
  e.store.insert({ ...parent, id: "t_prrev", role: "review", parentTaskId: "t_pr", status: "done", title: "Review" });
  const record = (head: string, base = BASE_1) => {
    e.store.addEvent("t_pr", "review-head", JSON.stringify({ reviewId: "t_prrev", heads: null, pr: { url: PR_URL, head, base, baseBranch: "main" }, reason: null, checks: null }));
    e.store.addEvent("t_pr", "review", "Review t_prrev: approve");
  };
  const merge = () => e.autoShip.merge(e.store.get("t_pr")!, "home-web");
  e.pr.facts = facts();
  await assert.rejects(merge(), /hasn't approved it/);
  record(HEAD_A);
  for (const [over, why] of [
    [{ head: HEAD_B }, /its head isn't the one review t_prrev approved \(approved aaaaaaa, now bbbbbbb\)/],
    [{ base: BASE_2 }, /main moved since review t_prrev/],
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
  e.pr.facts = facts({ draft: true });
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
