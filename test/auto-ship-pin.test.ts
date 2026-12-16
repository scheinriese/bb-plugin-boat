// Auto delivery's building blocks (docs/team/SPEC.md §5.12): an approving
// review records the checks it ran with the head it saw, and a pinned ship
// pushes exactly the reviewed head onto exactly the reviewed base, or nothing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeEvidencePrompt, parseChecks } from "../src/briefs.ts";
import { parseShipOutput, shipScript } from "../src/sandbox-repos.ts";
import { headsScript, sameHeadsAndBase } from "../src/review-heads.ts";
import type { OrchestratorProject } from "../src/projects.ts";
import { makeService } from "./fakes.ts";
import { HEAD_A, headsOutput } from "./ship-heads.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
function commit(cwd: string, name: string, content: string, message: string): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", ".");
  git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}
function repos() {
  const dir = mkdtempSync(join(tmpdir(), "boat-pin-"));
  const origin = join(dir, "origin.git");
  git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  const base = join(dir, "base");
  git(dir, "clone", "--quiet", origin, base);
  commit(base, "README.md", "one\n", "first");
  git(base, "push", "--quiet", "origin", "HEAD:main");
  const worker = join(dir, "worker");
  git(dir, "clone", "--quiet", origin, worker);
  git(worker, "checkout", "--quiet", "-b", "boat/x");
  return { origin, base, worker };
}
const run = (script: string) => spawnSync("bash", ["-c", script], { env: ENV, encoding: "utf8" }).stdout;

test("a review's CHECKS line: what it ran, by name; the review brief asks for it", () => {
  assert.deepEqual(parseChecks("VERDICT: approve\nCHECKS: typecheck=pass tests=PASS build=none\n"), { typecheck: "pass", tests: "pass", build: "none" });
  assert.deepEqual(parseChecks("CHECKS: tests=fail"), { typecheck: null, tests: "fail", build: null });
  assert.equal(parseChecks("VERDICT: approve\nTESTS: all green"), null);
  // The last line wins (a quoted example earlier doesn't count).
  assert.equal(parseChecks("CHECKS: tests=pass\n…\nCHECKS: tests=fail")?.tests, "fail");
  const brief = composeEvidencePrompt("review", "Upload it.");
  assert.match(brief, /^CHECKS: typecheck=<pass\|fail\|none> tests=<pass\|fail\|none> build=<pass\|fail\|none>$/m);
});

test("a pinned ship pushes exactly the reviewed head onto the reviewed base, never forced", () => {
  const { origin, base, worker } = repos();
  const head = commit(worker, "a.txt", "a\n", "Add a");
  const baseSha = git(worker, "rev-parse", "origin/main");
  const script = shipScript([{ path: worker, baseBranch: "main", expect: { head, base: baseSha } }]);
  assert.doesNotMatch(script, /--force|\s-f\s|\+HEAD|--delete|:refs\/heads\/[^\s'"]*\s*$/m);
  // The heads read with fetch sees the base GitHub has now.
  assert.match(headsScript([{ path: worker, baseBranch: "main" }], { fetch: true }), /git fetch --quiet origin 'main'/);
  // The base moved on after the review: nothing is pushed.
  commit(base, "b.txt", "b\n", "Another ship");
  git(base, "push", "--quiet", "origin", "HEAD:main");
  const moved = run(script);
  const parsed = parseShipOutput(moved, [{ path: worker, baseBranch: "main" }]);
  assert.equal(parsed.failure?.reason, "moved");
  assert.equal(parsed.shipped.length, 0);
  assert.notEqual(git(origin, "rev-parse", "main"), head);
  // Rebased and reviewed again at the new base: it ships exactly that head.
  git(worker, "rebase", "--quiet", "origin/main");
  const rebased = git(worker, "rev-parse", "HEAD");
  const out = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: rebased, base: git(worker, "rev-parse", "origin/main") } }]));
  assert.match(out, /BOAT_SHIP_DONE/);
  assert.equal(git(origin, "rev-parse", "main"), rebased);
  // A head that isn't the reviewed one: nothing is pushed.
  commit(worker, "c.txt", "c\n", "Unreviewed");
  const stale = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: rebased, base: git(worker, "rev-parse", "origin/main") } }]));
  assert.equal(parseShipOutput(stale, [{ path: worker, baseBranch: "main" }]).failure?.reason, "moved");
  assert.equal(git(origin, "rev-parse", "main"), rebased);
});

test("strict heads: the same commits on the same branch and the same base", () => {
  const one = { path: "/w", head: "a".repeat(40), base: "c".repeat(40), branch: "boat/x", commits: 1 };
  assert.equal(sameHeadsAndBase([one], [{ ...one }]), true);
  assert.equal(sameHeadsAndBase([one], [{ ...one, base: "d".repeat(40) }]), false);
  assert.equal(sameHeadsAndBase([one], [{ ...one, head: "b".repeat(40) }]), false);
});

const STOREFRONT: OrchestratorProject = {
  id: "storefront", name: "Storefront", repos: [{ repo: "acme/storefront", baseBranch: "master" }], environment: "storefront", snapshot: null,
  protocolPath: null, workerMode: "boat", delivery: "push", source: "boat", protectedBranches: [], instructions: "", bbProjectId: null,
};
const REPORT = "Done.\n=== REPORT ===\nSTATUS: done\nPR: none\nBRANCH: boat/x\nSUMMARY: Sticky header.\nTESTS: ok\nOPEN QUESTIONS: none\n=== END REPORT ===";

test("an approving review records the checks it ran with the head it saw", async () => {
  const env = makeService();
  env.boat.limitsValue.maxActiveSandboxes = 10;
  const previous = env.boat.execResult;
  env.boat.execResult = (script) => (script.includes("BOAT_HEAD") ? { exitCode: 0, stdout: headsOutput(HEAD_A), stderr: "" } : previous(script));
  const { task } = await env.service.launchTask({ title: "Sticky header", role: "implement", brief: "Do it.", repo: "acme/storefront", orchestratorThreadId: "thr_orch", project: STOREFRONT }, 5_000);
  env.boat.finish(task.conversationId!, REPORT);
  await env.service.sweep();
  const { task: review } = await env.service.launchTask(await env.service.reviewInput(task.id), 5_000);
  env.boat.finish(review.conversationId!, "Looks good.\n=== REVIEW ===\nVERDICT: approve\nTESTS: npm test\nCHECKS: typecheck=pass tests=pass build=pass\n=== END REVIEW ===");
  await env.service.sweep();
  const recorded = JSON.parse(env.store.latestEvent(task.id, "review-head")!.text) as { reviewId: string; heads: { head: string }[]; checks: unknown };
  assert.equal(recorded.reviewId, review.id);
  assert.equal(recorded.heads[0]?.head, HEAD_A);
  assert.deepEqual(recorded.checks, { typecheck: "pass", tests: "pass", build: "pass" });
});
