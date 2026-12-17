import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createMergeInteractions } from "../src/merge-interaction.ts";
import { mergeTaskPullRequest } from "../src/merge.ts";
import type { Task } from "../src/store.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import { makeService } from "./fakes.ts";
import { approveRequest } from "./owner-tap.ts";

export const factsFixture = (): PullRequestFacts => ({ repo: "demo/storefront", number: 482, url: "https://github.com/demo/storefront/pull/482", title: "Cart drawer",
  head: "1".repeat(40), base: "2".repeat(40), headBranch: "boat/cart", baseBranch: "main", additions: 214, deletions: 61, commits: 6,
  state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "APPROVED", checks: [{ name: "148 tests pass", state: "SUCCESS", url: null }], checksTruncated: false, mergeMethod: "merge" });
function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  let task = { id: "t_cart", title: "Cart drawer", status: "idle", role: "implement", delivery: "pr", repo: "demo/storefront", prUrl: "https://github.com/demo/storefront/pull/482",
    branch: "boat/cart", baseBranch: "main", turns: 1, threadId: "thr_task", sandboxId: "bx_fake", readyAt: "2026-11-07T00:00:00Z" } as Task;
  let facts = factsFixture();
  let review = "Review t_review: approve";
  let merged = 0;
  let wait: Promise<void> | null = null;
  let before: (() => void) | null = null;
  let beforeLast: (() => void) | null = null;
  const events: { kind: string; text: string }[] = [];
  const controller = createMergeInteractions({ getTask: () => task, latestReview: () => review,
    facts: async () => { if (wait) await wait; return structuredClone(facts); },
    requestInput: (request, options) => bb.ui.requestInput(request, options),
    merge: async (_id, _facts, _signal, guard) => { before?.(); const last = await guard(task); beforeLast?.(); last?.(); merged++; },
    record: (_id, kind, text) => { events.push({ kind, text }); }, report: async () => {}, changed: () => {},
  });
  return { controller, harness, events, get merged() { return merged; },
    get task() { return task; }, set task(t: Task) { task = t; }, get facts() { return facts; }, set facts(f: PullRequestFacts) { facts = f; },
    set review(value: string) { review = value; }, set wait(value: Promise<void>) { wait = value; }, set before(value: () => void) { before = value; },
    set beforeLast(value: () => void) { beforeLast = value; },
    async pending() { await new Promise<void>((resolve) => setImmediate(resolve)); return harness.inspection.pendingInteractions[0]!; },
    async answer(value: unknown) { const pending = await this.pending(); harness.behavior.submitInteraction(pending.id, value as never); await controller.settled(); },
  };
}
test("merge RPC controller returns promptly, deduplicates and cancels without merging", async (t) => {
  const f = fixture(); t.after(() => f.harness.lifecycle.dispose());
  let release!: () => void; f.wait = new Promise((resolve) => { release = resolve; });
  const request = f.controller.request({ id: "t_cart", from: "page" }, approveRequest("merge"));
  assert.equal(request.pending, true); assert.equal(request.threadId, "thr_task");
  assert.deepEqual(f.controller.request({ id: "t_cart" }, approveRequest("merge")), { ...request, duplicate: true });
  assert.equal(f.merged, 0); release();
  const pending = await f.pending(); assert.equal(pending.rendererId, "merge-pull-request");
  f.harness.behavior.cancelInteraction(pending.id); await f.controller.settled();
  assert.equal(f.merged, 0); assert.equal(f.events.at(-1)?.kind, "merge-cancelled");
});

test("the shared merge path strictly reads the chat after its guard, then checks the turn before spending or submitting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boat-merge-guard-"));
  const fake = join(dir, "gh");
  const log = join(dir, "merges");
  const previous = process.env.BOAT_PLUGIN_GH;
  const facts = factsFixture();
  const answer = { data: { repository: { mergeCommitAllowed: true, pullRequest: {
    number: facts.number, url: facts.url, title: facts.title, headRefOid: facts.head, baseRefOid: facts.base,
    headRefName: facts.headBranch, baseRefName: facts.baseBranch, additions: 1, deletions: 0,
    state: "MERGED", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    commits: { totalCount: 1, nodes: [] },
  } } } };
  writeFileSync(log, "");
  writeFileSync(fake, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv[2]==='pr')fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n');else process.stdout.write(${JSON.stringify(JSON.stringify(answer))});`, { mode: 0o700 });
  process.env.BOAT_PLUGIN_GH = fake;
  t.after(() => {
    if (previous === undefined) delete process.env.BOAT_PLUGIN_GH;
    else process.env.BOAT_PLUGIN_GH = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  for (const change of ["unreadable", "missing", "active", "archived", "queued", "background", "turn-ended"] as const) {
    const env = makeService({ chat: true });
    const { task } = await env.service.launchTask({ title: "Cart", role: "implement", brief: "Do it." }, 5_000);
    await env.service.sweep();
    const threadId = env.store.get(task.id)!.threadId!;
    env.chat.finish(threadId, "Done.");
    await env.service.sweep();
    env.store.update(task.id, { delivery: "pr", repo: facts.repo, prUrl: facts.url, branch: facts.headBranch, baseBranch: facts.baseBranch });
    const state = env.chat.state.bind(env.chat);
    const before = readFileSync(log, "utf8");
    let spent = 0;
    const runtime = { service: env.service, changed() {} };
    await assert.rejects(mergeTaskPullRequest(runtime, task.id, facts, undefined, async (current) => {
      // The final GitHub read has finished: a chat read must still happen after this guard.
      env.chat.state = async () => {
        if (change === "unreadable") throw new Error("bb unavailable");
        if (change === "missing") return null;
        const idle = (await state(threadId))!;
        if (change === "turn-ended") {
          env.store.update(task.id, { turns: current.turns + 1, promptId: "next-turn", status: "idle" });
          return idle;
        }
        return { ...idle, ...(change === "active" ? { status: "active" as const } : {}), archived: change === "archived", queued: change === "queued" ? 1 : 0, backgroundAgents: change === "background" ? 1 : 0 };
      };
      return () => { spent++; };
    }), /Not merged:/, change);
    assert.equal(spent, 0, `${change}: approval unspent`);
    assert.equal(readFileSync(log, "utf8"), before, `${change}: no merge request`);
    assert.equal(env.service.holdsSandbox(task.sandboxId!), false, `${change}: claim released`);
    env.chat.state = state;
    env.chat.finish(threadId, "Done.");
    await env.service.sweep();
    // A closed chat may have closed its task; a new request is allowed once reopened.
    env.store.update(task.id, { status: "idle" });
    const outcome = await mergeTaskPullRequest(runtime, task.id, facts, undefined, async () => () => { spent++; });
    assert.equal(outcome, "merged", `${change}: later idle reading can merge`);
    assert.equal(spent, 1);
    const submitted = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    assert.deepEqual(submitted, ["pr", "merge", String(facts.number), "--repo", facts.repo, "--merge", "--match-head-commit", facts.head]);
  }
});
test("duplicates only reuse the same Team approval binding; incompatible requests invalidate the old form", async (t) => {
  for (const [originalKey, nextKey] of [[null, "ask-a:1"], ["ask-a:1", null], ["ask-a:1", "ask-b:1"], ["ask-a:1", "ask-a:2"]]) {
    const f = fixture(); t.after(() => f.harness.lifecycle.dispose());
    let approved = 0;
    const observer = (approvalKey: string | null) => approvalKey === null ? undefined : ({
      approvalKey, guard() {}, approved() { approved++; }, finished() {},
    });
    const request = f.controller.request({ id: "t_cart" }, approveRequest("merge"), observer(originalKey));
    await f.pending();
    assert.equal(f.controller.request({ id: "t_cart" }, approveRequest("merge"), observer(originalKey)).duplicate, true);
    assert.throws(() => f.controller.request({ id: "t_cart" }, approveRequest("merge"), observer(nextKey)), /fresh confirmation/);
    assert.throws(() => f.controller.request({ id: "t_cart" }, approveRequest("merge"), observer(originalKey)), /fresh confirmation/, "the original key cannot revive the invalidated form");
    await f.answer({ requestId: request.requestId, choice: "merge", note: "" });
    assert.equal(f.merged, 0);
    assert.equal(approved, 0);
    assert.equal(f.events.at(-1)?.kind, "merge-request-failed");
    const fresh = f.controller.request({ id: "t_cart" }, approveRequest("merge"), observer(nextKey));
    assert.equal(fresh.duplicate, false);
    assert.notEqual(fresh.requestId, request.requestId);
    await f.answer({ requestId: fresh.requestId, choice: "merge", note: "" });
    assert.equal(f.merged, 1);
    assert.equal(approved, nextKey === null ? 0 : 1);
  }
});
test("an incompatible request during the final GitHub read invalidates approval before merging", async (t) => {
  const f = fixture(); t.after(() => f.harness.lifecycle.dispose());
  const request = f.controller.request({ id: "t_cart" }, approveRequest("merge"));
  const pending = await f.pending();
  let release!: () => void;
  f.wait = new Promise((resolve) => { release = resolve; });
  let checking = false;
  f.before = () => { checking = true; };
  f.harness.behavior.submitInteraction(pending.id, { requestId: request.requestId, choice: "merge", note: "" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(checking, true);
  assert.throws(() => f.controller.request({ id: "t_cart" }, approveRequest("merge"), {
    approvalKey: "ask-a:1", guard() {}, approved() { assert.fail("unbound observer cannot approve"); }, finished() {},
  }), /fresh confirmation/);
  release();
  await f.controller.settled();
  assert.equal(f.merged, 0);
  assert.equal(f.events.at(-1)?.kind, "merge-request-failed");
});
test("the overview merge rechecks approval after the service's final chat read, before Team spends it", async (t) => {
  for (const change of ["review", "turn", "cancel"] as const) {
    const f = fixture(); t.after(() => f.harness.lifecycle.dispose());
    let spent = 0;
    const request = f.controller.request({ id: "t_cart" }, approveRequest("merge"), {
      approvalKey: "ask-a:1", guard() {}, approved() { spent++; }, finished() {},
    });
    f.beforeLast = () => {
      if (change === "review") f.review = "Changed since the last review";
      if (change === "turn") f.task = { ...f.task, turns: f.task.turns + 1 };
      if (change === "cancel") f.controller.dispose();
    };
    await f.answer({ requestId: request.requestId, choice: "merge", note: "" });
    assert.equal(f.merged, 0, change);
    assert.equal(spent, 0, change);
  }
});

test("only matching explicit merge choice grants approval, notes never do", async (t) => {
  for (const kind of ["merge", "not-yet", "note-only", "stale-id"]) {
    const f = fixture(); t.after(() => f.harness.lifecycle.dispose()); const request = f.controller.request({ id: "t_cart" }, approveRequest("merge"));
    await f.answer(kind === "note-only" ? { note: "merge approved" } : { requestId: kind === "stale-id" ? "old" : request.requestId, choice: kind === "not-yet" ? "not-yet" : "merge", note: "merge approved" });
    assert.equal(f.merged, kind === "merge" ? 1 : 0, kind);
  }
});
test("task, HEAD, base, branches, reviews and checks changed after confirmation fail closed", async (t) => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    (f) => { f.task = { ...f.task, turns: 2 }; }, (f) => { f.task = { ...f.task, sandboxId: "bx_other" }; },
    (f) => { f.facts = { ...f.facts, head: "3".repeat(40) }; }, (f) => { f.facts = { ...f.facts, base: "4".repeat(40) }; },
    (f) => { f.facts = { ...f.facts, baseBranch: "release" }; }, (f) => { f.review = "new local review"; },
    (f) => { f.facts = { ...f.facts, reviewDecision: "CHANGES_REQUESTED" }; }, (f) => { f.facts = { ...f.facts, checks: [{ name: "Tests", state: "FAILURE", url: null }] }; },
  ];
  for (const change of cases) {
    const f = fixture(); t.after(() => f.harness.lifecycle.dispose()); const request = f.controller.request({ id: "t_cart" }, approveRequest("merge"));
    await f.pending(); f.before = () => change(f);
    await f.answer({ requestId: request.requestId, choice: "merge", note: "" });
    assert.equal(f.merged, 0); assert.equal(f.events.at(-1)?.kind, "merge-request-failed");
  }
});
test("blocked/draft/unknown/truncated checks cannot even open a confirmation", async (t) => {
  for (const patch of [{ draft: true }, { state: "MERGED" }, { mergeState: "BLOCKED" }, { mergeable: "UNKNOWN" }, { checksTruncated: true }, { mergeMethod: null }, { checks: [{ name: "Tests", state: "IN_PROGRESS", url: null }] }]) {
    const f = fixture(); t.after(() => f.harness.lifecycle.dispose()); f.facts = { ...f.facts, ...patch } as PullRequestFacts;
    f.controller.request({ id: "t_cart" }, approveRequest("merge")); await f.controller.settled(); assert.equal(f.harness.inspection.pendingInteractions.length, 0); assert.equal(f.merged, 0);
  }
});
test("reload cancels pending merge, and later requests fail", async (t) => {
  const f = fixture(); t.after(() => f.harness.lifecycle.dispose()); f.controller.request({ id: "t_cart" }, approveRequest("merge")); await f.pending();
  f.controller.dispose(); await f.controller.settled(); assert.equal(f.merged, 0); assert.throws(() => f.controller.request({ id: "t_cart" }, approveRequest("merge")), /reloads/);
});
test("real service merge claim retains sandbox, rejects running work, releases on failure", async () => {
  const env = makeService();
  const { task } = await env.service.launchTask({ title: "Cart", role: "implement", brief: "Demo", repo: "demo/storefront" }, 5_000);
  env.boat.finish(task.conversationId!, "Done"); await env.service.sweep();
  env.store.update(task.id, { status: "idle", delivery: "pr", prUrl: "https://github.com/demo/storefront/pull/482" });
  await assert.rejects(() => env.service.withMergeClaim(task.id, async (current) => { assert.equal(env.service.holdsSandbox(current.sandboxId!), true); throw new Error("demo failure"); }), /demo failure/);
  assert.equal(env.service.holdsSandbox(task.sandboxId!), false); assert.equal(env.store.get(task.id)?.status, "idle");
  env.store.update(task.id, { status: "running" }); await assert.rejects(() => env.service.withMergeClaim(task.id, async () => {}), /ready before merging/);
  assert.ok(!env.boat.calls.some((call) => call.startsWith("delete ")));
});
