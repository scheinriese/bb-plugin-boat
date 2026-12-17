import assert from "node:assert/strict";
import { test } from "node:test";
import { workMatch, type StartedWork } from "../src/start-queue-match.ts";
import type { QueuedInput } from "../src/start-queue-store.ts";

const project = { id: "p_web", name: "Web", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/api", baseBranch: "trunk" }], environment: null, snapshot: null, protocolPath: null, workerMode: "boat" as const, delivery: "pr" as const, protectedBranches: [], instructions: "", source: "boat" as const, bbProjectId: null };
const request: QueuedInput = { title: "Checkout + cart", role: "implement", brief: "Build the checkout page.\nKeep the cart layout.", orchestratorThreadId: "thr_lead", project };
const task: StartedWork = { id: "t_codex01", title: "Checkout+Cart", role: "implement", brief: "Build the checkout page. Keep the cart layout.", repo: "acme/web", branch: "boat/codex01-checkout-cart", baseBranch: "main", parentTaskId: null, orchestratorThreadId: "thr_lead", prUrl: null, provider: "codex" };

test("the same title and brief for the same repository, base and parent is the same work, whatever runs it", () => {
  assert.equal(workMatch(request, null, task), "same");
  assert.equal(workMatch({ ...request, provider: "claude", model: "claude-opus-5-5", tier: "build", reason: "Usage", sandbox: "new" }, null, task), "same");
  assert.equal(workMatch({ ...request, repo: "https://github.com/ACME/web.git" }, null, task), "same");
});

test("a request for another repository, base branch, parent or PR is never matched", () => {
  assert.equal(workMatch({ ...request, repo: "acme/api" }, null, task), null);
  assert.equal(workMatch({ ...request, baseBranch: "release" }, null, task), null);
  assert.equal(workMatch({ ...request, parentTaskId: "t_parent" }, { repo: "acme/web", baseBranch: "main" }, task), null);
  assert.equal(workMatch({ ...request, pr: "https://github.com/acme/web/pull/2" }, null, { ...task, prUrl: "https://github.com/acme/web/pull/3" }), null);
  assert.equal(workMatch({ ...request, project: null }, null, task), null);
});

test("only the title, or the brief under another title for an outside start, may be the same work", () => {
  assert.equal(workMatch(request, null, { ...task, brief: "Something else entirely." }), "similar");
  assert.equal(workMatch(request, null, { ...task, title: "Checkout page on Codex" }), null);
  assert.equal(workMatch(request, null, { ...task, title: "Checkout page on Codex" }, true), "similar");
  assert.equal(workMatch(request, null, { ...task, role: "custom" }), "similar");
  assert.equal(workMatch({ ...request, branch: "feature/checkout" }, null, task), "similar");
  assert.equal(workMatch(request, null, { ...task, sandboxSystem: "macos" }), "similar");
  assert.equal(workMatch(request, null, { ...task, title: "Other work", brief: "Other brief." }, true), null);
});

test("a child request resolves its repository and base branch from its parent", () => {
  const child = { ...request, project: null, parentTaskId: "t_parent" };
  assert.equal(workMatch(child, { repo: "acme/web", baseBranch: "main" }, { ...task, parentTaskId: "t_parent" }), "same");
  assert.equal(workMatch(child, { repo: "acme/web", baseBranch: "develop" }, { ...task, parentTaskId: "t_parent" }), null);
});
