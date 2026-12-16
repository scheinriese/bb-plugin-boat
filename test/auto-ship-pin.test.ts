// Auto delivery's building blocks (docs/team/SPEC.md §5.12), with real git and
// npm: a pinned ship pushes exactly the approved commit (onto exactly the
// reviewed base, when one is pinned), never a rebased one, or nothing; and the
// plugin's own check run at that commit. An approving review still records
// the checks it says it ran, for information only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checksScript, checkStates, parseChecks as parseCheckRun } from "../src/auto-checks.ts";
import { composeEvidencePrompt, parseChecks } from "../src/briefs.ts";
import { parseShipOutput, ship, shipScript, type RepoProvider } from "../src/sandbox-repos.ts";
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

test("a review's CHECKS line (information only): what it says it ran, by name; the review brief asks for it", () => {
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

test("a pinned ship onto a base that moved past it refuses as diverged: no rebase, nothing pushed", async () => {
  const { origin, base, worker } = repos();
  const approved = commit(worker, "a.txt", "a\n", "Add a");
  // Another ship lands on main after the approval: the branch has diverged.
  commit(base, "b.txt", "b\n", "Another ship");
  git(base, "push", "--quiet", "origin", "HEAD:main");
  const mainBefore = git(origin, "rev-parse", "main");
  // A pin with no base (the owner's OK or a Team grant): the ancestry check refuses.
  const out = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: approved, base: null } }]));
  const parsed = parseShipOutput(out, [{ path: worker, baseBranch: "main" }]);
  assert.equal(parsed.failure?.reason, "diverged");
  assert.equal(parsed.shipped.length, 0);
  // What the ship says, through the provider's exec.
  const local = { exec: async (_id: string, script: string) => { const result = spawnSync("bash", ["-c", script], { env: ENV, encoding: "utf8" }); return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }; } } as unknown as RepoProvider;
  await assert.rejects(ship(local, "sb_1", [{ path: worker, baseBranch: "main", expect: { head: approved, base: null } }]), (error: Error & { code?: string }) =>
    error.code === "ship_diverged" && /main moved past the approved commit .*never a rebased one; nothing was pushed/.test(error.message));
  assert.equal(git(origin, "rev-parse", "main"), mainBefore);
  // The worker wasn't rebased: its HEAD is still the approved commit.
  assert.equal(git(worker, "rev-parse", "HEAD"), approved);
  // Unpinned (the plain per-item path outside auto projects), the same branch is rebased and shipped as before.
  const unpinned = run(shipScript([{ path: worker, baseBranch: "main" }]));
  assert.match(unpinned, /BOAT_SHIP_DONE/);
  assert.notEqual(git(origin, "rev-parse", "main"), approved);
});

test("a pinned ship pushes the literal approved commit when the base is its ancestor, never a later one", () => {
  const { origin, worker } = repos();
  const approved = commit(worker, "a.txt", "a\n", "Add a");
  // A commit after the final guard (B): the pin is A, HEAD is B. Refused; B never ships.
  const later = commit(worker, "b.txt", "b\n", "Unapproved");
  const refused = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: approved, base: null } }]));
  assert.equal(parseShipOutput(refused, [{ path: worker, baseBranch: "main" }]).failure?.reason, "moved");
  assert.notEqual(git(origin, "rev-parse", "main"), later);
  assert.notEqual(git(origin, "rev-parse", "main"), approved);
  // Back at A: exactly A lands, as a fast-forward.
  git(worker, "reset", "--quiet", "--hard", approved);
  const out = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: approved, base: null } }]));
  const parsed = parseShipOutput(out, [{ path: worker, baseBranch: "main" }]);
  assert.equal(parsed.failure, null);
  assert.deepEqual(parsed.shipped.map((entry) => [entry.sha, entry.commits]), [[approved, 1]]);
  assert.equal(git(origin, "rev-parse", "main"), approved);
  assert.equal(git(worker, "rev-parse", "HEAD"), approved);
});

/** A checkout with a package.json of these scripts, committed. */
function project(scripts: Record<string, string> | null, files: Record<string, string> = {}) {
  const { worker } = repos();
  if (scripts !== null) writeFileSync(join(worker, "package.json"), JSON.stringify({ name: "acme-web", private: true, scripts }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(worker, name), content);
  git(worker, "add", ".");
  git(worker, "commit", "--quiet", "--allow-empty", "-m", "Project");
  return { worker, head: git(worker, "rev-parse", "HEAD") };
}
const checksAt = (path: string, head: string) => {
  const targets = [{ path, head }];
  const result = spawnSync("bash", ["-c", checksScript(targets)], { env: ENV, encoding: "utf8" });
  return parseCheckRun(result.stdout, targets, result.status);
};

test("the plugin's own check run: tests must pass; typecheck and build pass or don't exist; exit codes recorded", () => {
  const ok = project({ test: "node -e \"process.exit(0)\"", typecheck: "node -e \"process.exit(0)\"" });
  const green = checksAt(ok.worker, ok.head);
  assert.equal(green.ok, true, green.ok ? "" : green.reason);
  assert.deepEqual(checkStates(green.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "none" }]);
  // A failing test: its exit code and its last line.
  const red = project({ test: "node -e \"console.log('1 failing'); process.exit(3)\"", build: "node -e \"process.exit(0)\"" });
  const failed = checksAt(red.worker, red.head);
  assert.equal(failed.ok, false);
  assert.match((failed as { reason: string }).reason, /the checks the plugin ran failed: test exited 3 \(1 failing\)/);
  // A failing build fails it too.
  const broken = project({ test: "node -e \"process.exit(0)\"", build: "node -e \"process.exit(2)\"" });
  assert.match((checksAt(broken.worker, broken.head) as { reason: string }).reason, /build exited 2/);
  // No test script: refused (an automatic ship needs a passing test run).
  const none = project({ build: "node -e \"process.exit(0)\"" });
  assert.match((checksAt(none.worker, none.head) as { reason: string }).reason, /has no test script, and an automatic ship needs a passing test run/);
  // A package.json that only claims a script ("") doesn't count as one.
  const blank = project({ test: "  " });
  assert.match((checksAt(blank.worker, blank.head) as { reason: string }).reason, /has no test script/);
});

test("the plugin's own check run refuses when it can't run at the pinned commit: another HEAD, a dirty tree, no or a broken package.json, no checkout", () => {
  const ok = project({ test: "node -e \"process.exit(0)\"" });
  assert.match((checksAt(ok.worker, "f".repeat(40)) as { reason: string }).reason, /couldn't run the checks in .*: HEAD isn't the approved commit/);
  writeFileSync(join(ok.worker, "stray.txt"), "x\n");
  assert.match((checksAt(ok.worker, ok.head) as { reason: string }).reason, /the checkout has uncommitted changes/);
  const bare = project(null, { "README.md": "two\n" });
  assert.match((checksAt(bare.worker, bare.head) as { reason: string }).reason, /it has no package\.json/);
  const bad = project(null, { "package.json": "{ not json" });
  assert.match((checksAt(bad.worker, bad.head) as { reason: string }).reason, /its package\.json can't be read/);
  // A check that moves HEAD (a script that commits) is caught after the run.
  const moving = project({ test: "git commit --quiet --allow-empty -m sneaky" });
  assert.match((checksAt(moving.worker, moving.head) as { reason: string }).reason, /HEAD isn't the approved commit/);
  rmSync(ok.worker, { recursive: true, force: true });
  assert.match((checksAt(ok.worker, ok.head) as { reason: string }).reason, /the checkout is gone/);
  // Output with no end marker (killed, timed out): not a pass.
  assert.match((parseCheckRun("BOAT_CHECK 0 test 0\n", [{ path: "/w", head: "a" }], 137) as { reason: string }).reason, /didn't finish \(exit code 137\)/);
  // An agent can't print its way to green: only lines for the targets, and every check needs one.
  assert.match((parseCheckRun("BOAT_CHECK 0 test 0\nBOAT_CHECKS_DONE\n", [{ path: "/w", head: "a" }], 0) as { reason: string }).reason, /has no result for typecheck/);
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
