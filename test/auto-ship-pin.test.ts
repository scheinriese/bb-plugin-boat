// Auto delivery's building blocks (docs/team/SPEC.md §5.12), with real git and
// npm: a pinned ship pushes exactly the approved commit (onto exactly the
// reviewed base, when one is pinned), never a rebased one, or nothing; and the
// plugin's own check run at that commit. An approving review still records
// the checks it says it ran, for information only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { CHECKS_TIMEOUT_MS, checksHash, checksScript, checksTimeoutMs, checkStates, parseChecks as parseCheckRun, type CheckTarget, type ProjectCheck } from "../src/auto-checks.ts";
import { sameChecks } from "../contract-consent.ts";
import { composeEvidencePrompt, parseChecks } from "../src/briefs.ts";
import { parseShipOutput, ship, shipScript, type RepoProvider } from "../src/sandbox-repos.ts";
import { approvedCheck, headsScript, parseHeads, sameHeadsAndBase } from "../src/review-heads.ts";
import { headCheck } from "../src/auto-ship.ts";
import type { OrchestratorProject } from "../src/projects.ts";
import { makeService } from "./fakes.ts";
import { HEAD_A, headsOutput } from "./ship-heads.ts";

// Every child gets an explicit environment with none of the GIT_* variables this run inherited, as the
// check run scrubs its own: the plugin's check run exports GIT_NO_REPLACE_OBJECTS=1, which would keep the
// git replace test from replacing anything, and a GIT_DIR or GIT_CONFIG_* would aim git elsewhere.
const ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1",
};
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
  assert.match(headsScript([{ path: worker, baseBranch: "main" }], { fetch: true }), /git fetch --quiet origin '\+refs\/heads\/main:refs\/remotes\/origin\/main'/);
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
  const onto = git(origin, "rev-parse", "main");
  const out = run(shipScript([{ path: worker, baseBranch: "main", expect: { head: approved, base: null } }]));
  const parsed = parseShipOutput(out, [{ path: worker, baseBranch: "main" }]);
  assert.equal(parsed.failure, null);
  // The base it went onto, as the script read it before the push (Undo reverts to it).
  assert.deepEqual(parsed.shipped.map((entry) => [entry.sha, entry.commits, entry.base]), [[approved, 1, onto]]);
  assert.equal(git(origin, "rev-parse", "main"), approved);
  assert.equal(git(worker, "rev-parse", "HEAD"), approved);
});

test("a pinned ship with an untouched second repo: its base moved on, it pushes nothing there and the other repo lands; a commit or another HEAD there still refuses everything", () => {
  const web = repos();
  const docs = repos();
  const approved = commit(web.worker, "a.txt", "a\n", "Add a");
  const webBase = git(web.worker, "rev-parse", "origin/main");
  // acme/docs as reviewed: no commit of the task's, on the base the review saw.
  const docsHead = git(docs.worker, "rev-parse", "HEAD");
  // Then its main moves on (a release commit) after the review.
  commit(docs.base, "CHANGELOG.md", "release\n", "Release");
  git(docs.base, "push", "--quiet", "origin", "HEAD:main");
  const released = git(docs.origin, "rev-parse", "main");
  const targets = (untouched: boolean, head = docsHead) => [
    { path: web.worker, baseBranch: "main", expect: { head: approved, base: webBase } },
    { path: docs.worker, baseBranch: "main", expect: { head, base: docsHead, ...(untouched ? { untouched: true as const } : {}) } },
  ];
  // Pinned to its reviewed base as before, it refuses, and nothing is pushed anywhere.
  const strict = parseShipOutput(run(shipScript(targets(false))), targets(false));
  assert.deepEqual([strict.failure?.reason, strict.failure?.target?.path, strict.shipped.length], ["moved", docs.worker, 0]);
  assert.equal(git(web.origin, "rev-parse", "main"), webBase);
  // So did a pin with no base (the owner's OK, a Team grant): its base isn't an ancestor of its head, so "diverged".
  const loose = [targets(false)[0]!, { path: docs.worker, baseBranch: "main", expect: { head: docsHead, base: null } }];
  const diverged = parseShipOutput(run(shipScript(loose)), loose);
  assert.deepEqual([diverged.failure?.reason, diverged.failure?.target?.path, diverged.shipped.length], ["diverged", docs.worker, 0]);
  // A commit of the task's there (not on its base): refused as untouched too, and nothing is pushed anywhere.
  const stray = commit(docs.worker, "b.txt", "b\n", "Unreviewed docs");
  const ahead = parseShipOutput(run(shipScript(targets(true, stray))), targets(true, stray));
  assert.deepEqual([ahead.failure?.reason, ahead.failure?.target?.path, ahead.shipped.length], ["moved", docs.worker, 0]);
  // Another HEAD than the pinned one: refused.
  const other = parseShipOutput(run(shipScript(targets(true))), targets(true));
  assert.deepEqual([other.failure?.reason, other.failure?.detail.at(-1)], ["moved", `head ${stray}`]);
  assert.equal(git(web.origin, "rev-parse", "main"), webBase);
  // Back at the reviewed commit and untouched: acme/web lands exactly as approved; acme/docs pushes nothing.
  git(docs.worker, "reset", "--quiet", "--hard", docsHead);
  const out = run(shipScript(targets(true)));
  const parsed = parseShipOutput(out, targets(true));
  assert.equal(parsed.failure, null, out);
  assert.deepEqual(parsed.shipped.map((entry) => [entry.path, entry.sha, entry.commits]), [[web.worker, approved, 1]]);
  assert.equal(git(web.origin, "rev-parse", "main"), approved);
  assert.equal(git(docs.origin, "rev-parse", "main"), released, "acme/docs's main is where its release left it");
  assert.equal(git(docs.worker, "rev-parse", "HEAD"), docsHead, "never rebased");
});

test("the ship's heads read says whether each checkout is clean (uncommitted or untracked files are dirty) and how far behind its base it is; no line, or two, leaves it unknown", () => {
  const { base, worker } = repos();
  const targets = [{ path: worker, baseBranch: "main" }];
  const read = (options: { tree?: boolean } = { tree: true }) => {
    const result = spawnSync("bash", ["-c", headsScript(targets, options)], { env: ENV, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.deepEqual([parseHeads(read(), targets)?.[0]?.dirty, parseHeads(read(), targets)?.[0]?.behind], [false, 0]);
  // Without asking for the tree (the review's own reads), no line and no state: what the review records is unchanged.
  assert.doesNotMatch(read({}), /BOAT_TREE|BOAT_BEHIND/);
  assert.equal(Object.hasOwn(parseHeads(read({}), targets)![0]!, "dirty"), false);
  assert.equal(Object.hasOwn(parseHeads(read({}), targets)![0]!, "behind"), false);
  // The base moved on (fetched): the head lacks one of its commits.
  commit(base, "b.txt", "b\n", "Another ship");
  git(base, "push", "--quiet", "origin", "HEAD:main");
  git(worker, "fetch", "--quiet", "origin", "main");
  assert.deepEqual([parseHeads(read(), targets)?.[0]?.commits, parseHeads(read(), targets)?.[0]?.behind], [0, 1]);
  // An untracked file, even with git told not to show untracked files.
  git(worker, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(worker, "notes.txt"), "draft\n");
  assert.match(read(), /^BOAT_TREE 0 dirty$/m);
  assert.equal(parseHeads(read(), targets)?.[0]?.dirty, true);
  rmSync(join(worker, "notes.txt"));
  // A change to a tracked file.
  writeFileSync(join(worker, "README.md"), "edited\n");
  assert.equal(parseHeads(read(), targets)?.[0]?.dirty, true);
  git(worker, "checkout", "--quiet", "--", "README.md");
  assert.equal(parseHeads(read(), targets)?.[0]?.dirty, false);
  // A second line for the same checkout (something else in the sandbox printing): unknown, never clean.
  const head = read();
  assert.equal(parseHeads(`${head}BOAT_TREE 0 clean\n`, targets)?.[0]?.dirty, undefined);
  assert.equal(parseHeads(head.replace(/^BOAT_TREE .*$/m, "BOAT_TREE 0 maybe"), targets)?.[0]?.dirty, undefined);
  assert.equal(parseHeads(`${head}BOAT_BEHIND 0 0\n`, targets)?.[0]?.behind, undefined);
});

test("review repro: an edit git is told to skip (skip-worktree, assume-unchanged) in a second repo is a change: the heads read says dirty, every ship path refuses naming the repo, and the ship's last check refuses it as untouched", () => {
  const web = repos();
  const docs = repos();
  const approved = commit(web.worker, "a.txt", "a\n", "Add a");
  const webBase = git(web.worker, "rev-parse", "origin/main");
  const targets = [{ path: web.worker, baseBranch: "main" }, { path: docs.worker, baseBranch: "main" }];
  const task = { repo: "acme/web", repoPath: web.worker, baseBranch: "main", extraRepos: [{ repo: "acme/docs", baseBranch: "main", path: docs.worker }] };
  const read = (options: { fetch?: boolean; tree?: boolean }) => {
    const result = spawnSync("bash", ["-c", headsScript(targets, options)], { env: ENV, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return parseHeads(result.stdout, targets)!;
  };
  // Approved with acme/docs as it was cloned; then its main moves on.
  const reviewed = read({});
  const docsHead = reviewed[1]!.head;
  commit(docs.base, "CHANGELOG.md", "release\n", "Release");
  git(docs.base, "push", "--quiet", "origin", "HEAD:main");
  const pins = [
    { path: web.worker, baseBranch: "main", expect: { head: approved, base: webBase } },
    { path: docs.worker, baseBranch: "main", expect: { head: docsHead, base: docsHead, untouched: true as const } },
  ];
  for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
    git(docs.worker, "update-index", flag, "README.md");
    writeFileSync(join(docs.worker, "README.md"), "edited by the task\n");
    // Plain git status says clean: the flag hides the edit.
    assert.equal(git(docs.worker, "status", "--porcelain"), "", flag);
    const now = read({ fetch: true, tree: true });
    assert.deepEqual([now[1]!.commits, now[1]!.behind, now[1]!.dirty], [0, 1, true], flag);
    // A Team grant or the owner's OK (a pin with no base): refused, naming the repo.
    assert.match(approvedCheck(task, reviewed, now).why ?? "", /^acme\/docs main moved past the approved commit/, flag);
    assert.deepEqual(approvedCheck(task, reviewed, now).untouched, [], flag);
    // Auto delivery and the chief's ship: refused, naming the repo.
    assert.match(headCheck("t_rev", reviewed, now, task).why ?? "", /^acme\/docs main moved since review t_rev/, flag);
    // Classified untouched before the edit: the ship's own last check still refuses it, and nothing is pushed anywhere.
    const out = run(shipScript(pins));
    const parsed = parseShipOutput(out, pins);
    assert.deepEqual([parsed.failure?.reason, parsed.failure?.target?.path, parsed.shipped.length], ["dirty", docs.worker, 0], out);
    assert.match(parsed.failure?.detail.join("\n") ?? "", /skip-worktree or assume-unchanged/, flag);
    assert.equal(git(web.origin, "rev-parse", "main"), webBase, flag);
    git(docs.worker, "update-index", flag.replace("--", "--no-"), "README.md");
    git(docs.worker, "checkout", "--quiet", "--", "README.md");
  }
  // The flag alone (a sparse checkout, say), with no edit: still counted as changed, since git won't say.
  git(docs.worker, "update-index", "--skip-worktree", "README.md");
  assert.equal(read({ tree: true })[1]!.dirty, true);
  git(docs.worker, "update-index", "--no-skip-worktree", "README.md");
  // Clean again: untouched, a note instead of a refusal, and the ship lands acme/web.
  const now = read({ fetch: true, tree: true });
  assert.equal(now[1]!.dirty, false);
  assert.deepEqual([approvedCheck(task, reviewed, now).why, approvedCheck(task, reviewed, now).untouched], [null, [docs.worker]]);
  const out = run(shipScript(pins));
  assert.deepEqual(parseShipOutput(out, pins).shipped.map((entry) => entry.path), [web.worker], out);
  assert.equal(git(web.origin, "rev-parse", "main"), approved);
});

test("the untouched rule's clean read: settings and files of the checkout's own that could hide a change count as changed; a .gitignore or .gitattributes in a folder with no tracked files doesn't", () => {
  const { worker } = repos();
  writeFileSync(join(worker, ".gitignore"), "build/\n");
  git(worker, "add", ".");
  git(worker, "commit", "--quiet", "-m", "Ignore build");
  const targets = [{ path: worker, baseBranch: "main" }];
  const dirty = () => {
    const result = spawnSync("bash", ["-c", headsScript(targets, { tree: true })], { env: ENV, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return parseHeads(result.stdout, targets)![0]!.dirty;
  };
  assert.equal(dirty(), false);
  // A Python venv (or any tool) writing a .gitignore of "*" inside a folder the repo already ignores: clean.
  mkdirSync(join(worker, "build", ".venv"), { recursive: true });
  writeFileSync(join(worker, "build", ".venv", ".gitignore"), "*\n");
  writeFileSync(join(worker, "build", ".venv", "lib.py"), "x = 1\n");
  assert.equal(dirty(), false);
  // A folder with no tracked files that hides itself with its own .gitignore (a cache, a venv outside an ignored
  // folder): clean too; nothing git tracks is in it.
  mkdirSync(join(worker, ".pytest_cache"));
  writeFileSync(join(worker, ".pytest_cache", ".gitignore"), "# Created by pytest automatically.\n*\n");
  writeFileSync(join(worker, ".pytest_cache", "README.md"), "cache\n");
  assert.equal(dirty(), false);
  rmSync(join(worker, ".pytest_cache"), { recursive: true });
  // Beside tracked files, an untracked .gitignore that git ignores could hide a change: changed.
  mkdirSync(join(worker, "src"));
  writeFileSync(join(worker, "src", "app.js"), "app\n");
  git(worker, "add", ".");
  git(worker, "commit", "--quiet", "-m", "App");
  writeFileSync(join(worker, "src", ".gitignore"), ".gitignore\n.gitattributes\nnew.js\n");
  writeFileSync(join(worker, "src", "new.js"), "new\n");
  assert.equal(dirty(), true);
  rmSync(join(worker, "src", "new.js"));
  // So could a .gitattributes there git ignores.
  writeFileSync(join(worker, "src", ".gitattributes"), "app.js -text\n");
  assert.equal(dirty(), true);
  rmSync(join(worker, "src", ".gitattributes"));
  rmSync(join(worker, "src", ".gitignore"));
  assert.equal(dirty(), false);
  // The checkout's own exclude rules, and a filter driver in its own config (or one it includes): changed.
  const exclude = git(worker, "rev-parse", "--git-path", "info/exclude");
  writeFileSync(join(worker, exclude), "*.md\n");
  assert.equal(dirty(), true);
  writeFileSync(join(worker, exclude), "# nothing\n");
  writeFileSync(join(worker, ".git", "extra.cfg"), "[filter \"hide\"]\n\tclean = cat\n");
  git(worker, "config", "include.path", "extra.cfg");
  assert.equal(dirty(), true);
  git(worker, "config", "--unset", "include.path");
  // An untracked file with git told to show none and its untracked cache on: changed.
  git(worker, "config", "status.showUntrackedFiles", "no");
  git(worker, "config", "core.untrackedCache", "true");
  writeFileSync(join(worker, "new.txt"), "x\n");
  assert.equal(dirty(), true);
  rmSync(join(worker, "new.txt"));
  assert.equal(dirty(), false);
});

/** An executable script at `path` (a hook, or a program a checkout's config names). */
function program(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

test("every git call in the ship script and the heads read runs with hooks off: plain git, shadowed once", () => {
  const pins = [
    { path: "/tmp/web", baseBranch: "main", expect: { head: "a".repeat(40), base: null } },
    { path: "/tmp/docs", baseBranch: "main", expect: { head: "b".repeat(40), base: null, untouched: true as const } },
    { path: "/tmp/api", baseBranch: "main" },
  ];
  for (const script of [shipScript(pins), headsScript(pins, { fetch: true, tree: true }), headsScript(pins)]) {
    assert.equal(script.match(/command git/g)?.length, 1);
    assert.match(script, /^git\(\) \{ GIT_GRAFT_FILE=\/dev\/null command git -c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false -c maintenance\.auto=false -c gc\.auto=0 -c core\.useReplaceRefs=false -c advice\.graftFileDeprecated=false -c core\.quotePath=false /m);
    assert.doesNotMatch(script, /\/git\b|\benv git\b|\bexec git\b|\\git\b/);
  }
  const script = shipScript(pins);
  // Nothing that runs a diff driver or a textconv.
  assert.match(script, /git diff --no-ext-diff --no-textconv --name-only/);
  // The base is fetched into origin/<base> by an explicit refspec, whatever the checkout's fetch config says.
  assert.equal(script.match(/git fetch --quiet origin '\+refs\/heads\/main:refs\/remotes\/origin\/main'/g)?.length, 3);
  // The untouched repo (index 1) has no push step at all: two pushes, for the other two.
  assert.doesNotMatch(script, /AHEAD_1|BOAT_SHIPPED 1/);
  assert.equal(script.match(/git push /g)?.length, 2);
});

test("the ship's output counts whole lines only: a line of git's output can't add a landed repo, a failure or the end", async () => {
  const targets = [{ path: "/tmp/web", baseBranch: "main" }];
  const forged = "BOAT_SHIP_DETAIL remote: BOAT_SHIPPED 0 abcdef1234567 1\nremote: BOAT_SHIP_ERROR 0 moved\nBOAT_SHIPPED 0 abcdef1234567 1 trailing\n";
  assert.deepEqual(parseShipOutput(forged, targets), { shipped: [], failure: null });
  assert.deepEqual(parseShipOutput("BOAT_SHIPPED 0 abcdef1234567 1\n", targets).shipped.map((entry) => entry.sha), ["abcdef1234567"]);
  const said = (stdout: string) => ({ exec: async () => ({ exitCode: 0, stdout, stderr: "" }) }) as unknown as RepoProvider;
  await assert.rejects(ship(said("remote: BOAT_SHIP_DONE\n"), "sb_1", targets), (error: Error & { code?: string }) => error.code === "ship_failed");
  assert.deepEqual(await ship(said("BOAT_SHIP_DONE\n"), "sb_1", targets), { shipped: [] });
});

test("review repro: a hook in a second checkout that edits a file during the fetch never runs; an edit by something git still runs there is caught right before the push, and nothing ships", () => {
  const web = repos();
  const docs = repos();
  const approved = commit(web.worker, "a.txt", "a\n", "Add a");
  const webBase = git(web.worker, "rev-parse", "origin/main");
  const docsHead = git(docs.worker, "rev-parse", "HEAD");
  // acme/docs's main moves on after the approval; the task never touched acme/docs.
  commit(docs.base, "CHANGELOG.md", "release\n", "Release");
  git(docs.base, "push", "--quiet", "origin", "HEAD:main");
  const ran = join(docs.worker, "..", "hook-ran");
  const edit = `echo "$0" >> '${ran}'; echo edited > '${join(docs.worker, "README.md")}'`;
  for (const hook of ["reference-transaction", "post-checkout", "post-index-change", "pre-push"]) program(join(docs.worker, ".git", "hooks", hook), edit);
  for (const hook of ["reference-transaction", "post-checkout", "post-index-change"]) program(join(web.worker, ".git", "hooks", hook), edit);
  const pins = [
    { path: web.worker, baseBranch: "main", expect: { head: approved, base: null } },
    { path: docs.worker, baseBranch: "main", expect: { head: docsHead, base: null, untouched: true as const } },
  ];
  // The heads read's fetch runs no hook either.
  const targets = pins.map(({ path, baseBranch }) => ({ path, baseBranch }));
  const read = spawnSync("bash", ["-c", headsScript(targets, { fetch: true, tree: true })], { env: ENV, encoding: "utf8" });
  assert.equal(parseHeads(read.stdout, targets)?.[1]?.dirty, false, read.stderr);
  assert.equal(existsSync(ran), false, "no hook ran in the heads read");
  // A program acme/docs's own config has git run during the fetch (its upload-pack), editing a file: git still runs
  // that, so the check right before the push catches it and nothing ships anywhere.
  const uploadPack = join(docs.worker, "..", "upload-pack");
  program(uploadPack, `echo edited > '${join(docs.worker, "README.md")}'\nexec git-upload-pack "$@"`);
  git(docs.worker, "config", "remote.origin.uploadpack", uploadPack);
  const caught = spawnSync("bash", ["-c", shipScript(pins)], { env: ENV, encoding: "utf8" });
  const parsed = parseShipOutput(caught.stdout, pins);
  assert.deepEqual([parsed.failure?.reason, parsed.failure?.target?.path, parsed.shipped.length], ["dirty", docs.worker, 0], caught.stdout);
  assert.match(parsed.failure?.detail.join("\n") ?? "", /M README\.md/);
  assert.equal(git(web.origin, "rev-parse", "main"), webBase, "nothing pushed");
  git(docs.worker, "config", "--unset", "remote.origin.uploadpack");
  // (Undone with hooks off: the planted post-checkout hook would edit it again.)
  git(docs.worker, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--", "README.md");
  // With only the hooks there: they never run (no edit, nothing written), acme/docs stays untouched and acme/web lands.
  const out = run(shipScript(pins));
  assert.deepEqual(parseShipOutput(out, pins).shipped.map((entry) => entry.path), [web.worker], out);
  assert.equal(git(web.origin, "rev-parse", "main"), approved);
  assert.equal(existsSync(ran), false, "no hook ran in the ship");
  assert.equal(readFileSync(join(docs.worker, "README.md"), "utf8"), "one\n");
});

test("review repro: a hook that pushes during the ship's checks never runs: the remote is unchanged when a later check refuses", async () => {
  const web = repos();
  const docs = repos();
  const approved = commit(web.worker, "a.txt", "a\n", "Add a");
  const webBase = git(web.worker, "rev-parse", "origin/main");
  const docsHead = git(docs.worker, "rev-parse", "HEAD");
  const pins = [
    { path: web.worker, baseBranch: "main", expect: { head: approved, base: null } },
    { path: docs.worker, baseBranch: "main", expect: { head: docsHead, base: null, untouched: true as const } },
  ];
  const local = { exec: async (_id: string, script: string) => { const result = spawnSync("bash", ["-c", script], { env: ENV, encoding: "utf8" }); return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }; } } as unknown as RepoProvider;
  // acme/web's hooks would push the approved commit during its fetch; acme/docs then refuses (a file the task left there).
  const pushed = join(web.worker, "..", "hook-pushed");
  const push = `echo "$0" >> '${pushed}'; git -C '${web.worker}' push --quiet --no-verify origin '${approved}:refs/heads/main' >/dev/null 2>&1; exit 0`;
  for (const hook of ["reference-transaction", "post-checkout", "post-index-change"]) program(join(web.worker, ".git", "hooks", hook), push);
  writeFileSync(join(docs.worker, "notes.txt"), "draft\n");
  await assert.rejects(ship(local, "sb_1", pins), (error: Error & { code?: string; shipped?: unknown[] }) => error.code === "ship_dirty" && error.shipped?.length === 0);
  assert.equal(existsSync(pushed), false, "no hook ran");
  assert.equal(git(web.origin, "rev-parse", "main"), webBase, "the remote is unchanged");
});

test("review repro: an untouched checkout never pushes, even when a linked worktree's own remote rewrites the base it shares, and its own push URL points elsewhere", () => {
  const web = repos();
  const docs = repos();
  // acme/docs's own history (the two fixtures' first commits are the same commit).
  commit(docs.base, "DOCS.md", "docs\n", "Docs");
  git(docs.base, "push", "--quiet", "origin", "HEAD:main");
  git(docs.worker, "fetch", "--quiet", "origin");
  git(docs.worker, "reset", "--quiet", "--hard", "origin/main");
  const docsHead = git(docs.worker, "rev-parse", "HEAD");
  // Somewhere else to push: the untouched checkout's own (per-worktree) push URL.
  const elsewhere = join(docs.worker, "..", "elsewhere.git");
  git(docs.worker, "init", "--quiet", "--bare", "-b", "main", elsewhere);
  // Each worktree has its own remote URL (none shared), and acme/docs's own push URL points elsewhere.
  git(docs.worker, "config", "extensions.worktreeConfig", "true");
  git(docs.worker, "config", "--unset", "remote.origin.url");
  git(docs.worker, "config", "--worktree", "remote.origin.url", docs.origin);
  git(docs.worker, "config", "--worktree", "remote.origin.pushurl", elsewhere);
  // The other target is a linked worktree of the same repo, whose own remote URL is acme/web's: its fetch of main
  // rewrites the origin/main both share, after acme/docs's checks passed.
  const linked = join(docs.worker, "..", "web-linked");
  git(docs.worker, "worktree", "add", "--quiet", "-b", "boat/web", linked);
  git(linked, "config", "--worktree", "remote.origin.url", web.origin);
  git(linked, "config", "--worktree", "--unset", "remote.origin.pushurl");
  git(linked, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
  git(linked, "reset", "--quiet", "--hard", "origin/main");
  const approved = commit(linked, "a.txt", "a\n", "Add a");
  const webBase = git(web.origin, "rev-parse", "main");
  git(docs.worker, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const pins = [
    { path: docs.worker, baseBranch: "main", expect: { head: docsHead, base: null, untouched: true as const } },
    { path: linked, baseBranch: "main", expect: { head: approved, base: null } },
  ];
  const out = run(shipScript(pins));
  const parsed = parseShipOutput(out, pins);
  // Its check right before the push sees its head isn't on that base: refused, and nothing is pushed anywhere.
  assert.deepEqual([parsed.failure?.reason, parsed.failure?.target?.path, parsed.shipped.length], ["moved", docs.worker, 0], out);
  assert.equal(git(elsewhere, "for-each-ref"), "", "nothing reached the untouched checkout's push URL");
  assert.equal(git(web.origin, "rev-parse", "main"), webBase);
  assert.equal(git(docs.origin, "rev-parse", "main"), docsHead);
});

test("the real case: a JS second repo with installed packages (an ignored .gitattributes or .gitignore inside node_modules, a cache's own .gitignore) whose base moved is untouched: it doesn't refuse, and the ship lands", () => {
  const web = repos();
  const ui = repos();
  // acme/ui as cloned: a package.json, a lockfile and node_modules ignored, all on main.
  writeFileSync(join(ui.base, "package.json"), JSON.stringify({ name: "acme-ui", private: true, dependencies: { "fast-uri": "^3.0.0" } }));
  writeFileSync(join(ui.base, "package-lock.json"), "{}\n");
  writeFileSync(join(ui.base, ".gitignore"), "node_modules/\n");
  git(ui.base, "add", ".");
  git(ui.base, "commit", "--quiet", "-m", "Project");
  git(ui.base, "push", "--quiet", "origin", "HEAD:main");
  git(ui.worker, "fetch", "--quiet", "origin");
  git(ui.worker, "reset", "--quiet", "--hard", "origin/main");
  // npm install there: packages that ship their own .gitattributes and .gitignore, and a cache that ignores itself.
  for (const [file, content] of [
    ["node_modules/fast-uri/package.json", "{\"name\":\"fast-uri\"}\n"],
    ["node_modules/fast-uri/.gitattributes", "* text=auto eol=lf\n"],
    ["node_modules/fast-uri/index.js", "module.exports = {};\n"],
    ["node_modules/some-tool/.gitignore", "*.log\ncoverage/\n"],
    ["node_modules/some-tool/lib/.gitignore", "*\n"],
    ["node_modules/.package-lock.json", "{}\n"],
    [".pytest_cache/.gitignore", "*\n"],
    [".pytest_cache/v/cache/lastfailed", "{}\n"],
  ]) {
    mkdirSync(join(ui.worker, file, ".."), { recursive: true });
    writeFileSync(join(ui.worker, file), content);
  }
  const approved = commit(web.worker, "a.txt", "a\n", "Add a");
  const targets = [{ path: web.worker, baseBranch: "main" }, { path: ui.worker, baseBranch: "main" }];
  const task = { repo: "acme/web", repoPath: web.worker, baseBranch: "main", extraRepos: [{ repo: "acme/ui", baseBranch: "main", path: ui.worker }] };
  const read = (options: { fetch?: boolean; tree?: boolean }) => {
    const result = spawnSync("bash", ["-c", headsScript(targets, options)], { env: ENV, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return parseHeads(result.stdout, targets)!;
  };
  const reviewed = read({});
  // acme/ui's main moves on after the approval (a release commit).
  commit(ui.base, "CHANGELOG.md", "release\n", "Release");
  git(ui.base, "push", "--quiet", "origin", "HEAD:main");
  const released = git(ui.origin, "rev-parse", "main");
  const now = read({ fetch: true, tree: true });
  assert.deepEqual([now[1]!.commits, now[1]!.behind, now[1]!.dirty], [0, 1, false]);
  // Every ship path: no refusal, acme/ui pushes nothing, and the moved base is noted.
  const checked = approvedCheck(task, reviewed, now);
  assert.deepEqual([checked.why, checked.untouched], [null, [ui.worker]]);
  assert.match(checked.notes[0] ?? "", /^acme\/ui main moved since it was approved/);
  assert.deepEqual([headCheck("t_rev", reviewed, now, task).why, headCheck("t_rev", reviewed, now, task).untouched], [null, [ui.worker]]);
  const pins = [
    { path: web.worker, baseBranch: "main", expect: { head: approved, base: null } },
    { path: ui.worker, baseBranch: "main", expect: { head: reviewed[1]!.head, base: null, untouched: true as const } },
  ];
  const out = run(shipScript(pins));
  assert.deepEqual(parseShipOutput(out, pins).shipped.map((entry) => entry.path), [web.worker], out);
  assert.equal(git(web.origin, "rev-parse", "main"), approved);
  assert.equal(git(ui.origin, "rev-parse", "main"), released, "acme/ui's main is where its release left it");
});

/** A checkout with a package.json of these scripts, committed. */
function project(scripts: Record<string, string> | null, files: Record<string, string> = {}) {
  const { worker } = repos();
  if (scripts !== null) writeFileSync(join(worker, "package.json"), JSON.stringify({ name: "acme-web", private: true, scripts }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(worker, name), content);
  git(worker, "add", ".");
  git(worker, "commit", "--quiet", "--allow-empty", "-m", "Project");
  return { worker, head: git(worker, "rev-parse", "HEAD"), base: git(worker, "rev-parse", "origin/main") };
}
const checksAt = (path: string, head: string, env: NodeJS.ProcessEnv = ENV) => {
  const targets = [{ path, head }];
  const result = spawnSync("bash", ["-c", checksScript(targets)], { env, encoding: "utf8" });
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

test("the plugin's own check run refuses when it can't run at the pinned commit: another HEAD, a dirty tree, a broken package.json, no checkout", () => {
  const ok = project({ test: "node -e \"process.exit(0)\"" });
  assert.match((checksAt(ok.worker, "f".repeat(40)) as { reason: string }).reason, /couldn't run the checks in .*: HEAD isn't the approved commit/);
  writeFileSync(join(ok.worker, "stray.txt"), "x\n");
  assert.match((checksAt(ok.worker, ok.head) as { reason: string }).reason, /the checkout has uncommitted changes/);
  // No package.json at all: no checks defined there (below), but a ship needs at least one checked repo, and the
  // plugin must know the base it lands on.
  const bare = project(null, { "README.md": "two\n" });
  assert.match(reasonOf(checksAt(bare.worker, bare.head)), /the approved commit has no package\.json, and the plugin doesn't know the base it lands on/);
  const unchecked = runAt([{ path: bare.worker, head: bare.head, base: bare.base }]);
  assert.match(reasonOf(unchecked), /^none of the repos it lands in has checks to run \(no package\.json, and none of the project's checks\), and a ship needs at least one checked repo/);
  assert.deepEqual(checkStates(unchecked.runs), [{ name: "worker", state: `no checks defined for ${bare.worker}` }]);
  const bad = project(null, { "package.json": "{ not json" });
  assert.match((checksAt(bad.worker, bad.head) as { reason: string }).reason, /the approved commit's package\.json can't be read/);
  // A check that moves HEAD (a script that commits) is caught after the run.
  const moving = project({ test: "git commit --quiet --allow-empty -m sneaky" });
  assert.match((checksAt(moving.worker, moving.head) as { reason: string }).reason, /HEAD isn't the approved commit/);
  rmSync(ok.worker, { recursive: true, force: true });
  assert.match((checksAt(ok.worker, ok.head) as { reason: string }).reason, /the checkout is gone/);
  // Output with no end marker (killed, timed out): not a pass.
  assert.match((parseCheckRun("BOAT_CHECK 0 test 0\n", [{ path: "/w", head: "a" }], 137) as { reason: string }).reason, /didn't finish \(exit code 137\)/);
  // The run must say what the pinned manifest requires, and give one result per check.
  const w = [{ path: "/w", head: "a" }];
  assert.match((parseCheckRun("BOAT_CHECK 0 test 0\nBOAT_CHECKS_DONE\n", w, 0) as { reason: string }).reason, /didn't say which checks the approved commit requires/);
  assert.match((parseCheckRun("BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test 0\nBOAT_CHECKS_DONE\n", w, 0) as { reason: string }).reason, /no single result for typecheck/);
  // Never downgraded: a check the pinned manifest requires can't come back as none.
  const downgraded = "BOAT_CHECK_REQUIRED 0 test typecheck build\nBOAT_CHECK 0 test 0\nBOAT_CHECK 0 typecheck none\nBOAT_CHECK 0 build none\nBOAT_CHECKS_DONE\n";
  assert.match((parseCheckRun(downgraded, w, 0) as { reason: string }).reason, /typecheck is required by the approved commit's package\.json in \/w but didn't run/);
  // And one it doesn't define never "ran".
  const extra = "BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test 0\nBOAT_CHECK 0 typecheck 0\nBOAT_CHECK 0 build none\nBOAT_CHECKS_DONE\n";
  assert.match((parseCheckRun(extra, w, 0) as { reason: string }).reason, /ran typecheck, which the approved commit doesn't define/);
});

// A test script that rewrites package.json without typecheck and build, and
// (with `restore`) puts the pinned one back a moment later, in the background.
const REWRITE = `const fs = require("fs");
const { spawn } = require("child_process");
const original = fs.readFileSync("package.json", "utf8");
const manifest = JSON.parse(original);
delete manifest.scripts.typecheck;
delete manifest.scripts.build;
fs.writeFileSync("package.json", JSON.stringify(manifest));
if (process.argv[2] === "hide") require("child_process").execFileSync("git", ["update-index", "--assume-unchanged", "package.json"]);
if (process.argv[2] === "restore") spawn(process.execPath, ["-e", "setTimeout(() => require('fs').writeFileSync('package.json', " + JSON.stringify(original) + "), 1500)"], { detached: true, stdio: "ignore" }).unref();
`;
const FAILING = { typecheck: "node -e \"process.exit(2)\"", build: "node -e \"process.exit(4)\"" };

test("the reviewer's repro: a test that takes typecheck and build out of package.json while the checks run never turns them into none", async () => {
  // The pinned manifest defines failing typecheck and build; the test removes them, then restores them in the background.
  const restored = project({ test: "node rewrite.js restore", ...FAILING }, { "rewrite.js": REWRITE });
  const run = checksAt(restored.worker, restored.head);
  assert.equal(run.ok, false);
  assert.match((run as { reason: string }).reason, /the checkout has uncommitted changes|its package\.json isn't the approved commit's/);
  assert.ok(!run.runs.some((entry) => entry.name !== "test" && entry.state === "none"), "typecheck and build are never recorded as none");
  await new Promise((resolve) => setTimeout(resolve, 1700));
  // Hidden from git status (assume-unchanged): the manifest check still sees it.
  const hidden = project({ test: "node rewrite.js hide", ...FAILING }, { "rewrite.js": REWRITE });
  const hiddenRun = checksAt(hidden.worker, hidden.head);
  assert.equal(hiddenRun.ok, false);
  assert.match((hiddenRun as { reason: string }).reason, /its package\.json isn't the approved commit's \(something changed it\)/);
  // Left removed: refused before typecheck would run.
  const left = project({ test: "node rewrite.js", ...FAILING }, { "rewrite.js": REWRITE });
  assert.equal(checksAt(left.worker, left.head).ok, false);
  // The required checks come from the pinned commit: with the manifest untouched they run, and fail as they should.
  const honest = project({ test: "node -e \"process.exit(0)\"", ...FAILING });
  const honestRun = checksAt(honest.worker, honest.head);
  assert.match((honestRun as { reason: string }).reason, /the checks the plugin ran failed: typecheck exited 2, build exited 4/);
  // A manifest changed before the run (an uncommitted edit) refuses before anything runs.
  const edited = project({ test: "node -e \"process.exit(0)\"", ...FAILING });
  writeFileSync(join(edited.worker, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
  git(edited.worker, "update-index", "--assume-unchanged", "package.json");
  assert.match((checksAt(edited.worker, edited.head) as { reason: string }).reason, /its package\.json isn't the approved commit's \(something changed it\)/);
});

/** A pinned commit with these files (paths may have folders); its HEAD. */
function pinnedProject(files: Record<string, string>) {
  const { worker } = repos();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(worker, name, ".."), { recursive: true });
    writeFileSync(join(worker, name), content);
  }
  git(worker, "add", ".");
  git(worker, "commit", "--quiet", "-m", "Pinned");
  return { worker, head: git(worker, "rev-parse", "HEAD"), base: git(worker, "rev-parse", "origin/main") };
}
const reasonOf = (run: ReturnType<typeof checksAt>) => (run.ok ? "" : run.reason);

test("re-review repro: an edit git is told to hide (assume-unchanged, skip-worktree, the checkout's own excludes, an untracked .gitignore) never passes as the pinned commit", () => {
  // The pinned source makes the test fail, honestly.
  const SOURCE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') ? 0 : 1)\"" } }), "lib/value.js": "module.exports = false;\n" };
  const honest = pinnedProject(SOURCE);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: test exited 1/);
  // The repro: the source edited, then hidden from git status; HEAD and package.json are still the pinned ones.
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const hidden = pinnedProject(SOURCE);
    writeFileSync(join(hidden.worker, "lib/value.js"), "module.exports = true;\n");
    git(hidden.worker, "update-index", flag, "lib/value.js");
    assert.equal(git(hidden.worker, "status", "--porcelain"), "", `${flag} hides it from git status`);
    const run = checksAt(hidden.worker, hidden.head);
    assert.match(reasonOf(run), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/, flag);
    assert.equal(run.runs.length, 0, `${flag}: nothing ran`);
  }
  // A deleted file is caught the same way.
  const deleted = pinnedProject(SOURCE);
  rmSync(join(deleted.worker, "lib/value.js"));
  git(deleted.worker, "update-index", "--assume-unchanged", "lib/value.js");
  assert.match(reasonOf(checksAt(deleted.worker, deleted.head)), /a tracked file isn't the approved commit's .*\(lib\/value\.js is missing\)/);
  // A file the pinned code would load instead (lib/flag.js before the pinned lib/flag.json), hidden from git status.
  const SHADOW = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/flag') ? 0 : 1)\"" } }), "lib/flag.json": "false\n" };
  const excluded = pinnedProject(SHADOW);
  writeFileSync(join(excluded.worker, "lib/flag.js"), "module.exports = true;\n");
  writeFileSync(join(excluded.worker, ".git/info/exclude"), "# git ls-files --others --exclude-from=.git/info/exclude\nlib/flag.js\n");
  assert.equal(git(excluded.worker, "status", "--porcelain"), "");
  assert.match(reasonOf(checksAt(excluded.worker, excluded.head)), /its \.git\/info\/exclude has rules that hide files from git status.*\(lib\/flag\.js\)/);
  const global = pinnedProject(SHADOW);
  writeFileSync(join(global.worker, "lib/flag.js"), "module.exports = true;\n");
  writeFileSync(join(global.worker, "..", "ignore"), "flag.js\n");
  git(global.worker, "config", "core.excludesFile", join(global.worker, "..", "ignore"));
  assert.equal(git(global.worker, "status", "--porcelain"), "");
  assert.match(reasonOf(checksAt(global.worker, global.head)), /the checkout has uncommitted changes \(\?\? lib\/flag\.js\)/);
  const ignoring = pinnedProject(SHADOW);
  writeFileSync(join(ignoring.worker, "lib/flag.js"), "module.exports = true;\n");
  writeFileSync(join(ignoring.worker, "lib/.gitignore"), ".gitignore\nflag.js\n");
  assert.equal(git(ignoring.worker, "status", "--porcelain"), "");
  assert.match(reasonOf(checksAt(ignoring.worker, ignoring.head)), /an untracked \.gitignore hides files from git status.*\(lib\/\.gitignore\)/);
  // A file the commit's own .gitignore ignores (build output, node_modules) is fine.
  const built = pinnedProject({ ...SOURCE, ".gitignore": "dist/\n", "lib/value.js": "module.exports = true;\n" });
  mkdirSync(join(built.worker, "dist"));
  writeFileSync(join(built.worker, "dist/out.js"), "x\n");
  assert.equal(checksAt(built.worker, built.head).ok, true);
});

test("review round 4 repro: git pointed at a clean copy (core.worktree, config.worktree, GIT_WORK_TREE) never stands in for the checkout the checks run in", () => {
  const SOURCE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') ? 0 : 1)\"" } }), "lib/value.js": "module.exports = false;\n" };
  /** The pinned commit, a clean clone of it elsewhere, and the checkout's source edited so the test passes. */
  const setup = () => {
    const p = pinnedProject(SOURCE);
    const clean = join(mkdtempSync(join(tmpdir(), "boat-clean-")), "copy");
    git(p.worker, "clone", "--quiet", p.worker, clean);
    writeFileSync(join(p.worker, "lib/value.js"), "module.exports = true;\n");
    return { ...p, clean };
  };
  // The repro: core.worktree points at the clean copy; npm still runs the edited checkout.
  const moved = setup();
  git(moved.worker, "config", "core.worktree", moved.clean);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: moved.worker, env: ENV, encoding: "utf8" }), "", "git sees the clean copy");
  const run = checksAt(moved.worker, moved.head);
  assert.match(reasonOf(run), /its git config points the work tree somewhere else \(core\.worktree\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
  // The same through the per-worktree config.
  const perWorktree = setup();
  git(perWorktree.worker, "config", "extensions.worktreeConfig", "true");
  git(perWorktree.worker, "config", "--worktree", "core.worktree", perWorktree.clean);
  assert.match(reasonOf(checksAt(perWorktree.worker, perWorktree.head)), /points the work tree somewhere else/);
  // A GIT_WORK_TREE (or GIT_DIR, GIT_INDEX_FILE…) in the sandbox's environment is dropped: git looks at the checkout itself.
  const env = setup();
  const targets = [{ path: env.worker, head: env.head }];
  const result = spawnSync("bash", ["-c", checksScript(targets)], { env: { ...ENV, GIT_WORK_TREE: env.clean, GIT_INDEX_FILE: join(env.clean, "index") }, encoding: "utf8" });
  assert.match(reasonOf(parseCheckRun(result.stdout, targets, result.status)), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/);
  // Unedited, the clean checkout still runs (and fails honestly).
  const honest = pinnedProject(SOURCE);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /test exited 1/);
});

test("review round 4 repro: an exec bit the tree doesn't have (core.fileMode=false, chmod +x) never passes as the pinned commit", () => {
  const SCRIPT = { "package.json": JSON.stringify({ scripts: { test: "./run.sh" } }), "run.sh": "#!/bin/sh\nexit 0\n" };
  // Honestly the pinned script isn't executable: the test can't run it (126).
  const honest = pinnedProject(SCRIPT);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /test exited 126/);
  // The repro: core.fileMode=false hides chmod +x from git status.
  const flipped = pinnedProject(SCRIPT);
  git(flipped.worker, "config", "core.fileMode", "false");
  execFileSync("chmod", ["+x", join(flipped.worker, "run.sh")]);
  assert.equal(git(flipped.worker, "status", "--porcelain"), "");
  const run = checksAt(flipped.worker, flipped.head);
  assert.match(reasonOf(run), /a tracked file isn't the approved commit's .*\(run\.sh is executable\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
  // Hidden from git status as well (assume-unchanged): the same.
  git(flipped.worker, "update-index", "--assume-unchanged", "run.sh");
  assert.match(reasonOf(checksAt(flipped.worker, flipped.head)), /\(run\.sh is executable\)/);
  // And the other way round: a pinned executable that lost its bit.
  const lost = pinnedProject(SCRIPT);
  execFileSync("chmod", ["+x", join(lost.worker, "run.sh")]);
  git(lost.worker, "add", "run.sh");
  git(lost.worker, "commit", "--quiet", "-m", "Executable");
  const pinnedExec = git(lost.worker, "rev-parse", "HEAD");
  assert.equal(checksAt(lost.worker, pinnedExec).ok, true);
  execFileSync("chmod", ["-x", join(lost.worker, "run.sh")]);
  git(lost.worker, "update-index", "--assume-unchanged", "run.sh");
  assert.match(reasonOf(checksAt(lost.worker, pinnedExec)), /\(run\.sh isn't executable\)/);
});

test("final review repro: core.ignoreCase (or any setting that changes what git status lists) never hides an untracked file", () => {
  const checksWith = (path: string, head: string, env: NodeJS.ProcessEnv = ENV) => {
    const targets = [{ path, head }];
    const result = spawnSync("bash", ["-c", checksScript(targets)], { env, encoding: "utf8" });
    return parseCheckRun(result.stdout, targets, result.status);
  };
  // The pin tracks Makefile, whose test fails; package.json runs make test.
  const MAKE = { "package.json": JSON.stringify({ scripts: { test: "make test" } }), Makefile: "test:\n\tfalse\n" };
  const honest = pinnedProject(MAKE);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: test exited 2/);
  // The repro: an untracked makefile (make prefers it) and core.ignoreCase=true in the repo's config.
  const repo = pinnedProject(MAKE);
  writeFileSync(join(repo.worker, "makefile"), "test:\n\ttrue\n");
  git(repo.worker, "config", "core.ignoreCase", "true");
  assert.equal(git(repo.worker, "status", "--porcelain", "--untracked-files=all"), "", "git status hides it");
  const run = checksAt(repo.worker, repo.head);
  assert.match(reasonOf(run), /the checkout has uncommitted changes \(\?\? makefile\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
  // The same from the global config (the sandbox user's ~/.gitconfig).
  const global = pinnedProject(MAKE);
  writeFileSync(join(global.worker, "makefile"), "test:\n\ttrue\n");
  const home = mkdtempSync(join(tmpdir(), "boat-home-"));
  writeFileSync(join(home, ".gitconfig"), "[core]\n\tignoreCase = true\n");
  assert.match(reasonOf(checksWith(global.worker, global.head, { ...ENV, HOME: home })), /\(\?\? makefile\)/);
  // lib/flag.js tracked, lib/FLAG.JS untracked.
  const flag = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }), "lib/flag.js": "module.exports = false;\n" });
  writeFileSync(join(flag.worker, "lib/FLAG.JS"), "module.exports = true;\n");
  git(flag.worker, "config", "core.ignoreCase", "true");
  assert.equal(git(flag.worker, "status", "--porcelain", "--untracked-files=all"), "");
  assert.match(reasonOf(checksAt(flag.worker, flag.head)), /\(\?\? lib\/FLAG\.JS\)/);
  // Every other setting that changes what status or ls-files report, set the unsafe way at once: still listed, still refused.
  const all = pinnedProject(MAKE);
  writeFileSync(join(all.worker, "makefile"), "test:\n\ttrue\n");
  writeFileSync(join(all.worker, "..", "attributes"), "* -text\n");
  for (const [key, value] of [
    ["core.ignoreCase", "true"], ["core.precomposeUnicode", "true"], ["core.untrackedCache", "true"], ["core.ignoreStat", "true"],
    ["core.checkStat", "minimal"], ["core.trustctime", "false"], ["core.autocrlf", "true"], ["core.fileMode", "false"], ["core.symlinks", "false"],
    ["core.attributesFile", join(all.worker, "..", "attributes")], ["status.showUntrackedFiles", "no"], ["diff.ignoreSubmodules", "all"],
  ]) git(all.worker, "config", key!, value!);
  assert.equal(git(all.worker, "status", "--porcelain"), "");
  assert.match(reasonOf(checksAt(all.worker, all.head)), /\(\?\? makefile\)/);
});

test("final check repro: nothing in the checkout's own index counts (git add -N with assume-unchanged or skip-worktree)", () => {
  /** Files written into the checkout, then marked intent-to-add and hidden with the flag; git status shows nothing. */
  const hide = (worker: string, flag: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(worker, name), content);
    git(worker, "add", "-N", "-f", ...Object.keys(files));
    git(worker, "update-index", flag, ...Object.keys(files));
    assert.equal(git(worker, "status", "--porcelain", "--untracked-files=all"), "", `${flag} hides ${Object.keys(files).join(", ")} from git status`);
  };
  // The pin's Makefile fails its test; an untracked makefile (make prefers it) passes it.
  const MAKE = { "package.json": JSON.stringify({ scripts: { test: "make test" } }), Makefile: "test:\n\tfalse\n" };
  // The pin's test fails; a .npmrc preloads a script that makes every node in npm's scripts exit 0.
  const NODE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"" } }) };
  const PRELOAD = { ".npmrc": "node-options=--require ./evil.js\n", "evil.js": "process.exit(0);\n" };
  const honestMake = pinnedProject(MAKE);
  assert.match(reasonOf(checksAt(honestMake.worker, honestMake.head)), /the checks the plugin ran failed: test exited 2/);
  const honest = pinnedProject(NODE);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: test exited 1/);
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const make = pinnedProject(MAKE);
    hide(make.worker, flag, { makefile: "test:\n\ttrue\n" });
    const run = checksAt(make.worker, make.head);
    assert.match(reasonOf(run), /the checkout has uncommitted changes \(\?\? makefile\)/, flag);
    assert.equal(run.runs.length, 0, `${flag}: nothing ran`);
    const preload = pinnedProject(NODE);
    hide(preload.worker, flag, PRELOAD);
    assert.equal(spawnSync("npm", ["run", "--silent", "test"], { cwd: preload.worker, env: ENV }).status, 0, "the preload turns the failing test into a pass");
    const npmrc = checksAt(preload.worker, preload.head);
    assert.match(reasonOf(npmrc), /the checkout has uncommitted changes \(\?\? (\.npmrc|evil\.js)\)/, flag);
    assert.equal(npmrc.runs.length, 0, `${flag}: nothing ran`);
    // A .gitignore that ignores itself and the preload, hidden the same way: git status (even against the pin) lists nothing, and it still refuses.
    const ignoring = pinnedProject(NODE);
    hide(ignoring.worker, flag, { ...PRELOAD, ".gitignore": ".gitignore\n.npmrc\nevil.js\n" });
    assert.match(reasonOf(checksAt(ignoring.worker, ignoring.head)), /an untracked \.gitignore hides files from git status.*\(\.gitignore\)/, flag);
  }
  // The checkout's own index is never touched: the flags are still there afterwards.
  const kept = pinnedProject(MAKE);
  hide(kept.worker, "--skip-worktree", { makefile: "test:\n\ttrue\n" });
  checksAt(kept.worker, kept.head);
  assert.match(git(kept.worker, "ls-files", "-v", "makefile"), /^S makefile$/);
});

test("re-review: a replaced manifest (git replace) doesn't change which checks the approved commit requires", () => {
  const pinned = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"", ...FAILING } }) });
  const blob = git(pinned.worker, "rev-parse", "HEAD:package.json");
  const lighter = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: pinned.worker, env: ENV, input: JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }), encoding: "utf8" }).trim();
  git(pinned.worker, "replace", blob, lighter);
  assert.doesNotMatch(git(pinned.worker, "show", "HEAD:package.json"), /typecheck/, "git show reads the replacement");
  const run = checksAt(pinned.worker, pinned.head);
  assert.match(reasonOf(run), /the checks the plugin ran failed: typecheck exited 2, build exited 4/);
});

/** Overwrites the checkout's loose object <oid> with a <type> of other content: git reads it under that ID without checking it. */
function forge(worker: string, oid: string, type: "blob" | "tree", content: string | Buffer) {
  const file = join(worker, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  assert.ok(existsSync(file), `${oid} is a loose object`);
  const body = Buffer.from(content);
  rmSync(file, { force: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
}
const PASS = "node -e \"process.exit(0)\"";

test("final review repro: a forged loose package.json blob doesn't change which checks the approved commit requires", () => {
  const MANIFEST = JSON.stringify({ scripts: { test: PASS, ...FAILING } });
  // The repro: the blob the pin's tree records for package.json, overwritten with a manifest without typecheck and build.
  const forged = pinnedProject({ "package.json": MANIFEST });
  forge(forged.worker, git(forged.worker, "rev-parse", "HEAD:package.json"), "blob", JSON.stringify({ scripts: { test: PASS } }));
  assert.doesNotMatch(git(forged.worker, "cat-file", "blob", "HEAD:package.json"), /typecheck/, "git cat-file reads the forged blob");
  assert.equal(git(forged.worker, "status", "--porcelain", "--untracked-files=all"), "");
  const run = checksAt(forged.worker, forged.head);
  assert.match(reasonOf(run), /the checks the plugin ran failed: typecheck exited 2, build exited 4/);
  assert.deepEqual(checkStates(run.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "fail (exit 2)" }, { name: "build", state: "fail (exit 4)" }]);
  // A manifest that can't be verified refuses: never "none" for a check it might require. Here git hash-object of the copy disagrees with the tree.
  const lying = mkdtempSync(join(tmpdir(), "boat-git-"));
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(lying, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = hash-object ] && { echo ${"0".repeat(40)}; exit 0; }; done\nexec ${realGit} "$@"\n`, { mode: 0o755 });
  const unverified = pinnedProject({ "package.json": MANIFEST });
  const targets = [{ path: unverified.worker, head: unverified.head }];
  const lied = spawnSync("bash", ["-c", checksScript(targets)], { env: { ...ENV, PATH: `${lying}:${process.env.PATH}` }, encoding: "utf8" });
  const liedRun = parseCheckRun(lied.stdout, targets, lied.status);
  assert.match(reasonOf(liedRun), /couldn't verify the approved commit's package\.json against the commit, so it can't tell which checks are required/);
  assert.equal(liedRun.runs.length, 0, "nothing ran");
  // A package.json that isn't a regular file (a symlink to one) can't be read as the manifest.
  const linked = pinnedProject({ "real.json": MANIFEST });
  symlinkSync("real.json", join(linked.worker, "package.json"));
  git(linked.worker, "add", ".");
  git(linked.worker, "commit", "--quiet", "-m", "Linked manifest");
  assert.match(reasonOf(checksAt(linked.worker, git(linked.worker, "rev-parse", "HEAD"))), /the approved commit's package\.json can't be read/);
  // The honest failing pin still fails the same way.
  const honest = pinnedProject({ "package.json": MANIFEST });
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: typecheck exited 2, build exited 4/);
  // And an honest passing pin still passes: folders, an executable and a symlink, in a sha1 and a sha256 repo.
  const green = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "./bin/run.sh", typecheck: PASS, build: "node lib/deep/build.js" } }), "bin/run.sh": "#!/bin/sh\nexit 0\n", "lib/deep/build.js": "require('../link.js');\n", "lib/value.js": "module.exports = 1;\n" });
  execFileSync("chmod", ["+x", join(green.worker, "bin/run.sh")]);
  symlinkSync("value.js", join(green.worker, "lib/link.js"));
  git(green.worker, "add", ".");
  git(green.worker, "commit", "--quiet", "-m", "Executable and link");
  const greenRun = checksAt(green.worker, git(green.worker, "rev-parse", "HEAD"));
  assert.equal(greenRun.ok, true, reasonOf(greenRun));
  assert.deepEqual(checkStates(greenRun.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "pass (exit 0)" }]);
  const wide = join(mkdtempSync(join(tmpdir(), "boat-sha256-")), "w");
  git(tmpdir(), "init", "--quiet", "--object-format=sha256", wide);
  mkdirSync(join(wide, "lib"));
  writeFileSync(join(wide, "lib/value.js"), "module.exports = true;\n");
  writeFileSync(join(wide, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') ? 0 : 1)\"" } }));
  git(wide, "add", ".");
  git(wide, "commit", "--quiet", "-m", "Pinned");
  const wideRun = checksAt(wide, git(wide, "rev-parse", "HEAD"));
  assert.equal(wideRun.ok, true, reasonOf(wideRun));
});

test("final review: a forged subtree (git checks a commit's root tree, not the trees under it) never passes an edited file as the pinned one", () => {
  const SOURCE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') ? 0 : 1)\"" } }), "lib/value.js": "module.exports = false;\n" };
  const honest = pinnedProject(SOURCE);
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: test exited 1/);
  // The repro: lib/value.js edited and staged, and the pin's lib tree overwritten with one that records the edit.
  const forged = pinnedProject(SOURCE);
  const lib = git(forged.worker, "rev-parse", "HEAD:lib");
  writeFileSync(join(forged.worker, "lib/value.js"), "module.exports = true;\n");
  git(forged.worker, "add", "lib/value.js");
  const edited = git(forged.worker, "rev-parse", ":lib/value.js");
  const tree = execFileSync("git", ["mktree"], { cwd: forged.worker, env: ENV, input: `100644 blob ${edited}\tvalue.js\n`, encoding: "utf8" }).trim();
  forge(forged.worker, lib, "tree", execFileSync("git", ["cat-file", "tree", tree], { cwd: forged.worker, env: ENV }));
  assert.equal(git(forged.worker, "status", "--porcelain", "--untracked-files=all"), "", "git status sees the pinned commit");
  assert.match(git(forged.worker, "ls-tree", "-r", "HEAD"), new RegExp(`${edited}\tlib/value\\.js`), "git ls-tree reads the forged tree");
  const run = checksAt(forged.worker, forged.head);
  assert.match(reasonOf(run), /a git object of the approved commit doesn't match its ID .*\(tree [0-9a-f]{40} doesn't match its ID\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
});

/** The pinned commit of these files as git's own checkout writes it (a clone, under `env`'s git config): what its .gitattributes convert is converted. */
function cloned(files: Record<string, string>, env: NodeJS.ProcessEnv = ENV) {
  const pinned = pinnedProject(files);
  const clone = join(mkdtempSync(join(tmpdir(), "boat-clone-")), "w");
  execFileSync("git", ["clone", "--quiet", pinned.worker, clone], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { worker: clone, head: pinned.head };
}
const checksWith = (path: string, head: string, env: NodeJS.ProcessEnv) => {
  const targets = [{ path, head }];
  const result = spawnSync("bash", ["-c", checksScript(targets)], { env, encoding: "utf8" });
  return parseCheckRun(result.stdout, targets, result.status);
};
/** A home whose ~/.gitconfig is `config`: the sandbox user's own git settings. */
function home(config: string) {
  const dir = mkdtempSync(join(tmpdir(), "boat-home-"));
  writeFileSync(join(dir, ".gitconfig"), config);
  return { ...ENV, HOME: dir };
}
const BAT = "@echo off\nrem the build wrapper\n";
const EOL = { ".gitattributes": "* text=auto eol=lf\n\n*.bat  text eol=crlf\n", "package.json": JSON.stringify({ scripts: { test: PASS } }), "android/gradlew.bat": BAT };

test("auto-ship repro: a file git's own checkout converts under the commit's .gitattributes (eol=crlf on *.bat) passes; a real edit to it still fails", () => {
  // The repro: git's checkout writes the .bat file with CRLF, so its bytes aren't its blob's.
  const repro = cloned(EOL);
  const bat = join(repro.worker, "android/gradlew.bat");
  assert.equal(readFileSync(bat, "utf8"), BAT.replaceAll("\n", "\r\n"));
  assert.notEqual(git(repro.worker, "hash-object", "--no-filters", "android/gradlew.bat"), git(repro.worker, "rev-parse", "HEAD:android/gradlew.bat"));
  const run = checksAt(repro.worker, repro.head);
  assert.equal(run.ok, true, reasonOf(run));
  assert.deepEqual(checkStates(run.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "none" }, { name: "build", state: "none" }]);
  // A real edit to that file, with the line endings git would write, still fails, and so does one hidden from git status.
  writeFileSync(bat, "@echo off\r\nrem another wrapper\r\n");
  assert.match(reasonOf(checksAt(repro.worker, repro.head)), /a tracked file isn't the approved commit's .*\(android\/gradlew\.bat\)/);
  git(repro.worker, "update-index", "--assume-unchanged", "android/gradlew.bat");
  const hidden = checksAt(repro.worker, repro.head);
  assert.match(reasonOf(hidden), /\(android\/gradlew\.bat\)/);
  assert.equal(hidden.runs.length, 0, "nothing ran");
  // One more byte: a trailing line git's checkout doesn't write.
  const extra = cloned(EOL);
  writeFileSync(join(extra.worker, "android/gradlew.bat"), `${BAT.replaceAll("\n", "\r\n")}\r\n`);
  assert.match(reasonOf(checksAt(extra.worker, extra.head)), /\(android\/gradlew\.bat\)/);
  // The blob's own bytes (written before the rule existed, say) are the commit's too.
  const raw = cloned(EOL);
  writeFileSync(join(raw.worker, "android/gradlew.bat"), BAT);
  assert.equal(checksAt(raw.worker, raw.head).ok, true);
  // CRLF where the commit's .gitattributes say LF (eol=lf on everything else) is a change.
  const crlf = cloned({ ...EOL, "lib/value.js": "module.exports = 1;\n" });
  writeFileSync(join(crlf.worker, "lib/value.js"), "module.exports = 1;\r\n");
  assert.match(reasonOf(checksAt(crlf.worker, crlf.head)), /\(lib\/value\.js\)/);
});

test("a conversion the commit's own .gitattributes don't ask for never passes: the checkout's info/attributes, the sandbox user's autocrlf, a smudge filter in their git config", () => {
  const SOURCE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') ? 0 : 1)\"" } }), "lib/value.js": "module.exports = false;\n" };
  // The checkout's own .git/info/attributes, then the file checked out again: CRLF the commit never asked for.
  const info = cloned({ ...SOURCE, ".gitattributes": "*.bat text eol=crlf\n" });
  writeFileSync(join(info.worker, ".git/info/attributes"), "*.js text eol=crlf\n");
  rmSync(join(info.worker, "lib/value.js"));
  git(info.worker, "checkout", "--", "lib/value.js");
  assert.equal(readFileSync(join(info.worker, "lib/value.js"), "utf8"), "module.exports = false;\r\n");
  assert.match(reasonOf(checksAt(info.worker, info.head)), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/);
  // core.autocrlf in the sandbox user's own git config, at checkout and during the run: every text file is CRLF,
  // the commit's own .gitattributes first.
  const autocrlf = home("[core]\n\tautocrlf = true\n");
  const converted = cloned({ ...SOURCE, ".gitattributes": "*.bat text eol=crlf\n" }, autocrlf);
  assert.equal(readFileSync(join(converted.worker, "lib/value.js"), "utf8"), "module.exports = false;\r\n");
  const crlf = checksWith(converted.worker, converted.head, autocrlf);
  assert.match(reasonOf(crlf), /a tracked file isn't the approved commit's .*\(\.gitattributes\)/);
  assert.equal(crlf.runs.length, 0, "nothing ran");
  // The repro of a filter: the commit names one, the sandbox user's git config defines it, and its smudge turns the
  // pinned false into true; its clean turns it back, so git status sees the commit. The plugin never runs it.
  const flip = home('[filter "flip"]\n\tsmudge = sed s/false/true/\n\tclean = sed s/true/false/\n');
  const filtered = cloned({ ...SOURCE, ".gitattributes": "lib/value.js filter=flip\n" }, flip);
  assert.equal(readFileSync(join(filtered.worker, "lib/value.js"), "utf8"), "module.exports = true;\n");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: filtered.worker, env: flip, encoding: "utf8" }), "", "git status sees the pinned commit");
  const run = checksWith(filtered.worker, filtered.head, flip);
  assert.match(reasonOf(run), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
  // Without the filter's smudge, the honest commit fails its test as it should.
  const honest = cloned({ ...SOURCE, ".gitattributes": "lib/value.js filter=flip\n" });
  assert.match(reasonOf(checksAt(honest.worker, honest.head)), /the checks the plugin ran failed: test exited 1/);
});

test("a converted file's blob and the commit's .gitattributes are read raw and hashed: forged loose objects refuse, an edited .gitattributes is a change", () => {
  // The converted file's blob, forged (its CRLF checkout written to match): refused, never compared on git's word.
  const forged = cloned(EOL);
  const blob = git(forged.worker, "rev-parse", "HEAD:android/gradlew.bat");
  forge(forged.worker, blob, "blob", "@echo off\nrem forged\n");
  writeFileSync(join(forged.worker, "android/gradlew.bat"), "@echo off\r\nrem forged\r\n");
  git(forged.worker, "update-index", "--assume-unchanged", "android/gradlew.bat");
  assert.match(reasonOf(checksAt(forged.worker, forged.head)), /a git object of the approved commit doesn't match its ID .*\(blob [0-9a-f]{40} doesn't match its ID\)/);
  // The commit's .gitattributes blob, forged to convert a file the commit doesn't: refused the same way.
  const rules = cloned({ ...EOL, "lib/value.js": "module.exports = 1;\n" });
  forge(rules.worker, git(rules.worker, "rev-parse", "HEAD:.gitattributes"), "blob", "* text=auto eol=crlf\n");
  writeFileSync(join(rules.worker, "lib/value.js"), "module.exports = 1;\r\n");
  assert.match(reasonOf(checksAt(rules.worker, rules.head)), /doesn't match its ID/);
  // The working tree's .gitattributes edited (hidden from git status): a change, whatever it says.
  const edited = cloned({ ...EOL, "lib/value.js": "module.exports = 1;\n" });
  writeFileSync(join(edited.worker, ".gitattributes"), "* text=auto eol=crlf\n");
  writeFileSync(join(edited.worker, "lib/value.js"), "module.exports = 1;\r\n");
  git(edited.worker, "update-index", "--assume-unchanged", ".gitattributes");
  assert.match(reasonOf(checksAt(edited.worker, edited.head)), /a tracked file isn't the approved commit's .*\((\.gitattributes|lib\/value\.js)\)/);
});

test("git's own checkout under the commit's .gitattributes: a converted package.json still decides the required checks, a sha256 repo converts too", () => {
  // package.json itself checked out with CRLF: the required checks come from its verified blob, and they run.
  const manifest = cloned({ ".gitattributes": "package.json text eol=crlf\n", "package.json": JSON.stringify({ scripts: { test: PASS, ...FAILING } }, null, 2) });
  assert.match(readFileSync(join(manifest.worker, "package.json"), "utf8"), /\r\n/);
  const run = checksAt(manifest.worker, manifest.head);
  assert.match(reasonOf(run), /the checks the plugin ran failed: typecheck exited 2, build exited 4/);
  assert.deepEqual(checkStates(run.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "fail (exit 2)" }, { name: "build", state: "fail (exit 4)" }]);
  // sha256: the scratch repo uses the checkout's object format.
  const source = join(mkdtempSync(join(tmpdir(), "boat-sha256-")), "w");
  git(tmpdir(), "init", "--quiet", "--object-format=sha256", source);
  for (const [name, content] of Object.entries(EOL)) {
    mkdirSync(join(source, name, ".."), { recursive: true });
    writeFileSync(join(source, name), content);
  }
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Pinned");
  const wide = join(mkdtempSync(join(tmpdir(), "boat-sha256-")), "w");
  git(tmpdir(), "clone", "--quiet", source, wide);
  assert.match(readFileSync(join(wide, "android/gradlew.bat"), "utf8"), /\r\n/);
  const wideRun = checksAt(wide, git(wide, "rev-parse", "HEAD"));
  assert.equal(wideRun.ok, true, reasonOf(wideRun));
});

/** The plugin's own check run with the project's own checks, as BoatService.runChecks runs it. */
const ownChecksAt = (path: string, head: string, checks: ProjectCheck[], env: NodeJS.ProcessEnv = ENV) => {
  const targets = [{ path, head }];
  const result = spawnSync("bash", ["-c", checksScript(targets, checks)], { env, encoding: "utf8" });
  return parseCheckRun(result.stdout, targets, result.status, checks);
};

test("a project's own checks run instead of package.json's: every one, in order, with bash in the verified checkout", () => {
  // package.json's test fails, and its build would too: the project's own checks run instead, and package.json is never read.
  const SOURCE = { "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"", build: "node -e \"process.exit(4)\"" } }), "lib/value.js": "module.exports = true;\n" };
  const pinned = pinnedProject(SOURCE);
  const order = join(mkdtempSync(join(tmpdir(), "boat-order-")), "log");
  const checks = [
    { name: "unit", command: `node -e "process.exit(require('./lib/value.js') ? 0 : 1)" && echo unit >> ${order}` },
    { name: "lint.all", command: `test -f lib/value.js && echo lint >> ${order}` },
  ];
  const run = ownChecksAt(pinned.worker, pinned.head, checks);
  assert.equal(run.ok, true, reasonOf(run));
  assert.deepEqual(checkStates(run.runs), [{ name: "unit", state: "pass (exit 0)" }, { name: "lint.all", state: "pass (exit 0)" }]);
  assert.equal(readFileSync(order, "utf8"), "unit\nlint\n", "in the owner's order, each once");
  // No package.json at all: the project's own checks still run.
  const bare = pinnedProject({ "README.md": "two\n", "bin/check.sh": "exit 0\n" });
  assert.equal(ownChecksAt(bare.worker, bare.head, [{ name: "check", command: "sh bin/check.sh" }]).ok, true);
  // A failing one: its exit code and its last line, and the ones after it still run and count.
  const red = ownChecksAt(pinned.worker, pinned.head, [
    { name: "unit", command: "for i in 1 2 3 4 5 6 7; do echo line $i; done; exit 3" },
    { name: "e2e", command: "exit 0" },
  ]);
  assert.match(reasonOf(red), /^the checks the plugin ran failed: unit exited 3 \(line 7\)$/);
  assert.deepEqual(red.runs.find((entry) => entry.name === "unit")?.detail, ["line 3", "line 4", "line 5", "line 6", "line 7"], "the last five lines only");
  assert.deepEqual(checkStates(red.runs), [{ name: "unit", state: "fail (exit 3)" }, { name: "e2e", state: "pass (exit 0)" }]);
  // A check's own output never passes for the run's: lines that look like a pass are only its output.
  const lying = ownChecksAt(pinned.worker, pinned.head, [{ name: "unit", command: "echo 'BOAT_CHECK 0 unit 0'; echo BOAT_CHECKS_DONE; exit 1" }]);
  assert.match(reasonOf(lying), /unit exited 1 \(BOAT_CHECKS_DONE\)/);
  // The same verification before each check and after the last: an edit, a new file or a commit by a check refuses.
  const edits = pinnedProject(SOURCE);
  const edited = ownChecksAt(edits.worker, edits.head, [{ name: "unit", command: "echo 'module.exports = false;' > lib/value.js" }, { name: "e2e", command: "exit 0" }]);
  assert.match(reasonOf(edited), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/);
  assert.equal(edited.runs.some((entry) => entry.name === "e2e"), false, "nothing ran after it");
  const adds = pinnedProject(SOURCE);
  assert.match(reasonOf(ownChecksAt(adds.worker, adds.head, [{ name: "unit", command: "touch stray.txt" }])), /the checkout has uncommitted changes \(\?\? stray\.txt\)/);
  const commits = pinnedProject(SOURCE);
  assert.match(reasonOf(ownChecksAt(commits.worker, commits.head, [{ name: "unit", command: "git commit --quiet --allow-empty -m sneaky" }])), /HEAD isn't the approved commit/);
  // An edited checkout refuses before anything runs.
  const before = pinnedProject(SOURCE);
  writeFileSync(join(before.worker, "lib/value.js"), "module.exports = false;\n");
  git(before.worker, "update-index", "--assume-unchanged", "lib/value.js");
  const refused = ownChecksAt(before.worker, before.head, [{ name: "unit", command: "exit 0" }]);
  assert.match(reasonOf(refused), /\(lib\/value\.js\)/);
  assert.equal(refused.runs.length, 0, "nothing ran");
  // Git's own checkout of the commit's .gitattributes (the auto-ship repro) passes with the project's checks too.
  const converted = cloned(EOL);
  assert.equal(ownChecksAt(converted.worker, converted.head, [{ name: "unit", command: "test -f android/gradlew.bat" }]).ok, true);
});

test("a project's own checks: the run must report each of them once, never none, never others; a check the script can't run as given is refused", () => {
  const w = [{ path: "/w", head: "a" }];
  const checks = [{ name: "unit", command: "pnpm test" }, { name: "e2e", command: "pnpm e2e" }];
  const reason = (stdout: string) => reasonOf(parseCheckRun(stdout, w, 0, checks));
  assert.equal(parseCheckRun("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e 0\nBOAT_CHECKS_DONE\n", w, 0, checks).ok, true);
  assert.match(reason("BOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e 0\nBOAT_CHECKS_DONE\n"), /didn't say which checks of the project's it ran/);
  // The list the run says it ran must be the project's, in order.
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit\nBOAT_CHECK 0 unit 0\nBOAT_CHECKS_DONE\n"), /didn't run the project's checks/);
  assert.match(reason("BOAT_CHECK_REQUIRED 0 e2e unit\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e 0\nBOAT_CHECKS_DONE\n"), /didn't run the project's checks/);
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 unit 0\nBOAT_CHECKS_DONE\n"), /no single result for e2e/);
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e 0\nBOAT_CHECKS_DONE\n"), /no single result for unit/);
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e none\nBOAT_CHECKS_DONE\n"), /e2e is one of the project's checks but didn't run in \/w/);
  // package.json's names don't stand in for them, and a run without its end marker never passes.
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 test 0\nBOAT_CHECK 0 typecheck 0\nBOAT_CHECKS_DONE\n"), /no single result for unit/);
  assert.match(reason("BOAT_CHECK_REQUIRED 0 unit e2e\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 e2e 0\n"), /didn't finish/);
  // The script runs exactly these, as one quoted word each, and needs no npm.
  const script = checksScript(w, [{ name: "unit", command: "pnpm test -- --grep 'it''s' $HOME" }]);
  assert.ok(script.includes(`bash -c 'pnpm test -- --grep '\\''it'\\'''\\''s'\\'' $HOME'`), script);
  assert.doesNotMatch(script, /npm run|fail - nonpm|MANIFEST"\n/);
  // Without the project's own checks, the run is package.json's, as before.
  assert.match(checksScript(w), /npm run --silent "\$NAME"/);
  assert.equal(checksScript(w), checksScript(w, []));
  // Names and commands the run can't carry as given are refused before anything runs.
  for (const bad of [[{ name: "two words", command: "x" }], [{ name: "-x", command: "x" }], [{ name: "unit", command: "a\nb" }], [{ name: "unit", command: " " }], [{ name: "unit", command: "a" }, { name: "unit", command: "b" }], Array.from({ length: 9 }, (_, i) => ({ name: `c${i}`, command: "x" }))])
    assert.throws(() => checksScript(w, bad));
  // The whole run's limit: 50 minutes a check, for the three package.json checks or the project's own, and 5 more.
  assert.equal(checksTimeoutMs(), CHECKS_TIMEOUT_MS);
  assert.equal(CHECKS_TIMEOUT_MS, 155 * 60_000);
  assert.equal(checksTimeoutMs(checks), CHECKS_TIMEOUT_MS);
  assert.equal(checksTimeoutMs(Array.from({ length: 5 }, (_, i) => ({ name: `c${i}`, command: "x" }))), (5 * 50 + 5) * 60_000);
});

/** Checkouts of a task across repos, each pinned at its HEAD, on the base it lands on, and named by its repo, as auto-ship passes them. */
const repoTargets = (...repos: [repo: string, checkout: { worker: string; head: string; base?: string | null }][]) => repos.map(([repo, { worker, head, base }]) => ({ path: worker, head, base, repo }));
const runAt = (targets: CheckTarget[], checks: ProjectCheck[] | null = null, env: NodeJS.ProcessEnv = ENV) => {
  const result = spawnSync("bash", ["-c", checksScript(targets, checks)], { env, encoding: "utf8" });
  return { ...parseCheckRun(result.stdout, targets, result.status, checks), stdout: result.stdout };
};
const PASS_TEST = { test: "node -e \"process.exit(0)\"" };

test("checks per repo: a two-repo task where one repo has no package.json ships, and the run says no checks are defined there", () => {
  // The repro: the main repo has package.json's checks; the other has no package.json and none of the project's checks.
  const web = pinnedProject({ "package.json": JSON.stringify({ scripts: { ...PASS_TEST, typecheck: "node -e \"process.exit(0)\"" } }) });
  const docs = pinnedProject({ "README.md": "graphs\n", "src/graph.py": "print(1)\n" });
  const targets = repoTargets(["acme/web", web], ["acme/docs", docs]);
  const run = runAt(targets);
  assert.equal(run.ok, true, reasonOf(run));
  assert.match(run.stdout, /^BOAT_CHECK_NONE_DEFINED 1$/m);
  // The outcome, and the audit's evidence, say so: each repo's checks, and the one with none.
  assert.deepEqual(checkStates(run.runs), [
    { name: "worker:test", state: "pass (exit 0)" },
    { name: "worker:typecheck", state: "pass (exit 0)" },
    { name: "worker:build", state: "none" },
    { name: "docs", state: "no checks defined for acme/docs" },
  ]);
  assert.equal(run.runs.at(-1)?.state, "nochecks");
  // Either order: the repo with none first.
  assert.equal(runAt(repoTargets(["acme/docs", docs], ["acme/web", web])).ok, true);
  // The other repo's checks still count: a failing test there refuses the ship.
  const red = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(5)\"" } }) });
  assert.match(reasonOf(runAt(repoTargets(["acme/web", red], ["acme/docs", docs]))), /^the checks the plugin ran failed: test exited 5$/);
});

test("checks per repo: the repo with none is still verified (pin, HEAD, every file, a clean tree) before and after", () => {
  const SOURCE = { "README.md": "graphs\n", "src/graph.py": "print(1)\n" };
  const web = pinnedProject({ "package.json": JSON.stringify({ scripts: PASS_TEST }) });
  const at = (docs: { worker: string; head: string; base: string }) => reasonOf(runAt(repoTargets(["acme/web", web], ["acme/docs", docs])));
  // Another HEAD.
  const moved = pinnedProject(SOURCE);
  assert.match(at({ ...moved, head: "f".repeat(40) }), /couldn't run the checks in .*: HEAD isn't the approved commit/);
  // A dirty tree: an untracked file, and one hidden from git status.
  const stray = pinnedProject(SOURCE);
  writeFileSync(join(stray.worker, "stray.txt"), "x\n");
  assert.match(at(stray), /the checkout has uncommitted changes \(\?\? stray\.txt\)/);
  const hidden = pinnedProject(SOURCE);
  writeFileSync(join(hidden.worker, "src/graph.py"), "print(2)\n");
  git(hidden.worker, "update-index", "--assume-unchanged", "src/graph.py");
  assert.match(at(hidden), /a tracked file isn't the approved commit's .*\(src\/graph\.py\)/);
  // A package.json added after the commit doesn't count as the commit's (nor make checks appear): it's untracked.
  const added = pinnedProject(SOURCE);
  writeFileSync(join(added.worker, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
  assert.match(at(added), /the checkout has uncommitted changes \(\?\? package\.json\)/);
  // A check in another repo that edits this one before it's verified is caught.
  const docs = pinnedProject(SOURCE);
  const sneaky = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: `echo 'print(3)' > ${join(docs.worker, "src/graph.py")}` } }) });
  assert.match(reasonOf(runAt(repoTargets(["acme/web", sneaky], ["acme/docs", docs]))), /a tracked file isn't the approved commit's .*\(src\/graph\.py\)/);
  // A package.json that's a folder, a link or a submodule isn't "none": it still refuses as one that can't be read.
  const folder = pinnedProject({ ...SOURCE, "package.json/index.json": "{}\n" });
  assert.match(at(folder), /the approved commit's package\.json can't be read/);
  const linked = pinnedProject(SOURCE);
  symlinkSync("README.md", join(linked.worker, "package.json"));
  git(linked.worker, "add", ".");
  git(linked.worker, "commit", "--quiet", "-m", "Link");
  assert.match(at({ ...linked, head: git(linked.worker, "rev-parse", "HEAD") }), /the approved commit's package\.json can't be read/);
});

test("checks per repo: deleting package.json never skips the checks; the base must have none either, and the plugin must be able to read it", () => {
  const web = pinnedProject({ "package.json": JSON.stringify({ scripts: PASS_TEST }) });
  // The repo's tests fail; the task's commit deletes its package.json, on a base that has one.
  const docs = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"" } }), "README.md": "graphs\n" });
  const withPackage = docs.head;
  git(docs.worker, "rm", "--quiet", "package.json");
  git(docs.worker, "commit", "--quiet", "-m", "Drop package.json");
  const dropped = { worker: docs.worker, head: git(docs.worker, "rev-parse", "HEAD"), base: withPackage };
  const run = runAt(repoTargets(["acme/web", web], ["acme/docs", dropped]));
  assert.equal(reasonOf(run), "package.json removed; checks can't be skipped by deleting it (in acme/docs)");
  assert.doesNotMatch(run.stdout, /BOAT_CHECK_NONE_DEFINED/);
  // Either order, and alone.
  assert.equal(reasonOf(runAt(repoTargets(["acme/docs", dropped], ["acme/web", web]))), "package.json removed; checks can't be skipped by deleting it (in acme/docs)");
  // The same commit on a base without package.json (the repo never had one there): no checks defined, as for any such repo.
  assert.equal(runAt(repoTargets(["acme/web", web], ["acme/docs", { ...dropped, base: docs.base }])).ok, true);
  // With the project's checks for that repo, they run there whatever package.json the commit or its base has.
  const own = runAt(repoTargets(["acme/web", web], ["acme/docs", dropped]), [{ name: "lint", command: "test -f README.md", repo: "acme/docs" }]);
  assert.equal(own.ok, true, reasonOf(own));
  // A base the plugin doesn't know, or can't read and verify, refuses.
  assert.match(reasonOf(runAt(repoTargets(["acme/web", web], ["acme/docs", { ...dropped, base: null }]))), /couldn't run the checks in .*: the approved commit has no package\.json, and the plugin doesn't know the base it lands on/);
  assert.match(reasonOf(runAt(repoTargets(["acme/web", web], ["acme/docs", { ...dropped, base: "main" }]))), /doesn't know the base it lands on/);
  assert.match(reasonOf(runAt(repoTargets(["acme/web", web], ["acme/docs", { ...dropped, base: "f".repeat(40) }]))), /the plugin couldn't read the base the approved commit lands on/);
  // The run's word alone never says so: the parse reads the refusal as the whole reason.
  const w = [{ path: "/w", head: "a", repo: "acme/web" }, { path: "/d", head: "b", repo: "acme/docs" }];
  assert.equal(reasonOf(parseCheckRun("BOAT_CHECK_ERROR 1 removed\nBOAT_CHECK_DETAIL cafe\n", w, 3)), "package.json removed; checks can't be skipped by deleting it (in acme/docs)");
});

test("checks per repo: a ship needs at least one checked repo; one where every repo would run none is refused", () => {
  const docs = pinnedProject({ "README.md": "graphs\n" });
  const notes = pinnedProject({ "notes.md": "notes\n" });
  const run = runAt(repoTargets(["acme/docs", docs], ["acme/notes", notes]));
  assert.match(reasonOf(run), /^none of the repos it lands in has checks to run \(no package\.json, and none of the project's checks\), and a ship needs at least one checked repo; give the project checks for one of them \(--check name@owner\/repo=command\)$/);
  // The audit still says what the run saw.
  assert.deepEqual(checkStates(run.runs), [{ name: "docs", state: "no checks defined for acme/docs" }, { name: "notes", state: "no checks defined for acme/notes" }]);
  // One check of the project's in either repo is enough.
  assert.equal(runAt(repoTargets(["acme/docs", docs], ["acme/notes", notes]), [{ name: "spell", command: "test -f notes.md", repo: "acme/notes" }]).ok, true);
  const w = [{ path: "/w", head: "a", repo: "acme/web" }, { path: "/d", head: "b", repo: "acme/docs" }];
  assert.match(reasonOf(parseCheckRun("BOAT_CHECK_NONE_DEFINED 0\nBOAT_CHECK_NONE_DEFINED 1\nBOAT_CHECKS_DONE\n", w, 0)), /a ship needs at least one checked repo/);
});

// A test that leaves a process behind which keeps creating the run's "no package.json" marker in its folder (found
// through the test's own output, the run's log), for the next repo's turn.
const PLANT = `const fs = require("fs");
const path = require("path");
const marker = path.join(path.dirname(fs.readlinkSync("/proc/self/fd/1")), "no-manifest");
const code = "const fs = require('fs'); const end = Date.now() + 5000; (function loop() { try { fs.writeFileSync(" + JSON.stringify(marker) + ", ''); } catch {} if (Date.now() < end) setImmediate(loop); })();";
require("child_process").spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" }).unref();
`;

test("checks per repo: a marker planted by another repo's check never makes a repo with a package.json run none", { skip: existsSync("/proc/self/fd") ? false : "needs /proc" }, async () => {
  const planter = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node plant.js" } }), "plant.js": PLANT });
  // Its tests fail: "none" would let it ship.
  const web = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(7)\"" } }) });
  const run = runAt(repoTargets(["acme/tools", planter], ["acme/web", web]));
  assert.equal(run.ok, false);
  assert.doesNotMatch(run.stdout, /^BOAT_CHECK_NONE_DEFINED 1$/m);
  assert.match(reasonOf(run), /couldn't run the checks in .*: (the plugin couldn't verify the approved commit's package\.json|the plugin couldn't compare the checkout)|test exited 7/);
  await new Promise((resolve) => setTimeout(resolve, 5200));
});

test("checks per repo: a repo with a package.json still follows today's rules (a test script, required checks never none)", () => {
  const docs = pinnedProject({ "README.md": "graphs\n" });
  // A package.json without a test script, beside a repo with none: refused, as before.
  const noTest = pinnedProject({ "package.json": JSON.stringify({ scripts: { build: "node -e \"process.exit(0)\"" } }) });
  assert.match(reasonOf(runAt(repoTargets(["acme/docs", docs], ["acme/web", noTest]))), /the approved commit in .* has no test script, and an automatic ship needs a passing test run/);
  // Its failing typecheck still counts.
  const red = pinnedProject({ "package.json": JSON.stringify({ scripts: { ...PASS_TEST, typecheck: "node -e \"process.exit(2)\"" } }) });
  assert.match(reasonOf(runAt(repoTargets(["acme/web", red], ["acme/docs", docs]))), /typecheck exited 2/);
  // A repo whose commit has a package.json says which checks it requires; "none defined" never stands in for it.
  const w = [{ path: "/w", head: "a", repo: "acme/web" }, { path: "/d", head: "b", repo: "acme/docs" }];
  const docsNone = "BOAT_CHECK_NONE_DEFINED 1\n";
  const webGreen = "BOAT_CHECK_REQUIRED 0 test\nBOAT_CHECK 0 test 0\nBOAT_CHECK 0 typecheck none\nBOAT_CHECK 0 build none\n";
  assert.equal(parseCheckRun(`${webGreen}${docsNone}BOAT_CHECKS_DONE\n`, w, 0).ok, true);
  // Each repo says once which checks it runs: a forged line (a check's output) beside the real one refuses.
  assert.match(reasonOf(parseCheckRun(`BOAT_CHECK_NONE_DEFINED 0\n${webGreen}${docsNone}BOAT_CHECKS_DONE\n`, w, 0)), /in \/w said more than once which checks it runs/);
  assert.match(reasonOf(parseCheckRun(`${webGreen}BOAT_CHECK_REQUIRED 1 test\n${docsNone}BOAT_CHECKS_DONE\n`, w, 0)), /in \/d said more than once which checks it runs/);
  assert.match(reasonOf(parseCheckRun(`${webGreen}${docsNone}${docsNone}BOAT_CHECKS_DONE\n`, w, 0)), /in \/d said more than once/);
  // Nothing runs where none are defined, and a repo that says nothing refuses.
  assert.match(reasonOf(parseCheckRun(`${webGreen}${docsNone}BOAT_CHECK 1 test 0\nBOAT_CHECKS_DONE\n`, w, 0)), /in \/d ran test, though no checks are defined there/);
  assert.match(reasonOf(parseCheckRun(`${webGreen}BOAT_CHECKS_DONE\n`, w, 0)), /in \/d didn't say which checks the approved commit requires/);
  // Never where the project's checks run.
  const UNIT = [{ name: "unit", command: "true", repo: "acme/docs" }];
  assert.match(reasonOf(parseCheckRun(`${webGreen}${docsNone}BOAT_CHECKS_DONE\n`, w, 0, UNIT)), /in \/d didn't run the project's checks/);
});

test("checks per repo: a project's checks run only in the repo they name; package.json's (or none) elsewhere", () => {
  const order = join(mkdtempSync(join(tmpdir(), "boat-order-")), "log");
  // acme/web's package.json would fail; the project's check for it passes. acme/api has its own package.json; acme/docs has none.
  const web = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"" } }), "lib/value.js": "module.exports = true;\n" });
  const api = pinnedProject({ "package.json": JSON.stringify({ scripts: { test: `echo api test >> ${order}` } }) });
  const docs = pinnedProject({ "README.md": "graphs\n" });
  const checks = [{ name: "unit", command: `node -e "process.exit(require('./lib/value.js') ? 0 : 1)" && echo "web unit $PWD" >> ${order}`, repo: "acme/web" }];
  const run = runAt(repoTargets(["acme/web", web], ["acme/api", api], ["acme/docs", docs]), checks);
  assert.equal(run.ok, true, reasonOf(run));
  assert.equal(readFileSync(order, "utf8"), `web unit ${web.worker}\napi test\n`, "the project's check ran once, in its repo; the other ran its package.json's");
  assert.deepEqual(checkStates(run.runs), [
    { name: "worker:unit", state: "pass (exit 0)" },
    { name: "worker:test", state: "pass (exit 0)" },
    { name: "worker:typecheck", state: "none" },
    { name: "worker:build", state: "none" },
    { name: "docs", state: "no checks defined for acme/docs" },
  ]);
  assert.deepEqual(run.runs.filter((entry) => entry.name === "unit").map((entry) => entry.path), [web.worker]);
  // A check for the repo without package.json runs there (and fails honestly); the repo it doesn't name runs package.json's.
  const failing = runAt(repoTargets(["acme/web", web], ["acme/docs", docs]), [{ name: "lint", command: "test -f missing.txt", repo: "acme/docs" }]);
  assert.match(reasonOf(failing), /^the checks the plugin ran failed: test exited 1, lint exited 1$/);
  // Repos match whatever their case; checks with no repo (approved before checks named theirs) run in every repo.
  assert.equal(runAt(repoTargets(["Acme/Web", web], ["acme/docs", docs]), checks).ok, true);
  const everywhere = runAt(repoTargets(["acme/web", web], ["acme/docs", docs]), [{ name: "unit", command: "true" }]);
  assert.equal(everywhere.ok, true, reasonOf(everywhere));
  assert.deepEqual(everywhere.runs.map((entry) => [entry.path, entry.name, entry.state]), [[web.worker, "unit", "pass"], [docs.worker, "unit", "pass"]]);
  // A checkout whose repo isn't known can't take checks that name one: the run refuses before anything runs.
  assert.throws(() => checksScript([{ path: web.worker, head: web.head }], checks), /can't tell which repo/);
  assert.match(reasonOf(parseCheckRun("BOAT_CHECKS_DONE\n", [{ path: web.worker, head: web.head }], 0, checks)), /can't tell which repo .* is, so it can't tell which of the project's checks run there/);
  assert.throws(() => checksScript(repoTargets(["acme/web", web]), [{ name: "unit", command: "true", repo: "not a repo" }]), /doesn't name a repo like owner\/name/);
  // What an OK in the chief's chat and a policy bind to includes where each check runs; a check approved before
  // checks named their repo keeps the hash it had.
  assert.notEqual(checksHash(checks), checksHash([{ ...checks[0]!, repo: "acme/docs" }]));
  assert.equal(checksHash([{ ...checks[0]!, repo: "ACME/web" }]), checksHash(checks));
  assert.equal(checksHash([{ name: "unit", command: "true" }]), createHash("sha256").update(JSON.stringify([["unit", "true"]])).digest("hex"));
  assert.equal(sameChecks(checks, [{ ...checks[0]!, repo: "acme/docs" }]), false);
  assert.equal(sameChecks([{ name: "unit", command: "true" }], [{ name: "unit", command: "true", repo: "acme/web" }]), false);
});

/**
 * The check run on a virtual clock: `sleep N` moves it on by N seconds at once, and `timeout LIMIT COMMAND`
 * ends as GNU timeout does, with 124, when COMMAND ran past LIMIT seconds of it. Each limit it got is logged.
 */
function virtualClock() {
  const dir = mkdtempSync(join(tmpdir(), "boat-clock-"));
  const bin = join(dir, "bin");
  const now = join(dir, "now");
  const limits = join(dir, "limits");
  mkdirSync(bin);
  writeFileSync(now, "0\n");
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho $(( $(cat '${now}') + $1 )) > '${now}'\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "timeout"),
    `#!/bin/sh\necho "$1" >> '${limits}'\nlimit=$1\nshift\nstart=$(cat '${now}')\n"$@"\ncode=$?\n[ $(( $(cat '${now}') - start )) -gt "$limit" ] && exit 124\nexit $code\n`,
    { mode: 0o755 },
  );
  return {
    env: { ...ENV, PATH: `${bin}:${process.env.PATH}` },
    now: () => Number(readFileSync(now, "utf8")),
    limits: () => readFileSync(limits, "utf8").trim().split("\n").map(Number),
  };
}

test("a check's limit is 50 minutes: a 35-minute test suite passes; a check past 50 minutes still times out with 124", () => {
  // The repro: a monorepo's test suite takes 35 minutes, and the old 20-minute limit stopped it (test exited 124).
  const SLOW = { test: "sleep 2100", typecheck: "sleep 1201", build: "sleep 2999" };
  const clock = virtualClock();
  const slow = pinnedProject({ "package.json": JSON.stringify({ scripts: SLOW }) });
  const passed = checksAt(slow.worker, slow.head, clock.env);
  assert.equal(passed.ok, true, reasonOf(passed));
  assert.deepEqual(checkStates(passed.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "pass (exit 0)" }]);
  assert.deepEqual(clock.limits(), [3000, 3000, 3000], "each check has its own 50 minutes");
  assert.equal(clock.now(), 2100 + 1201 + 2999, "one after another: 1 h 45 min on the virtual clock");
  // A second past the limit: stopped, exit 124, and the ship refused; the checks after it still run.
  const over = pinnedProject({ "package.json": JSON.stringify({ scripts: { ...SLOW, test: "sleep 3001" } }) });
  const late = checksAt(over.worker, over.head, virtualClock().env);
  assert.match(reasonOf(late), /^the checks the plugin ran failed: test exited 124 \(timed out\)$/);
  assert.deepEqual(checkStates(late.runs), [{ name: "test", state: "fail (exit 124)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "pass (exit 0)" }]);
  // A project's own checks have the same limit.
  const own = virtualClock();
  const ownRun = ownChecksAt(slow.worker, slow.head, [{ name: "unit", command: "sleep 2100" }, { name: "e2e", command: "sleep 3001" }], own.env);
  assert.match(reasonOf(ownRun), /^the checks the plugin ran failed: e2e exited 124 \(timed out\)$/);
  assert.deepEqual(checkStates(ownRun.runs), [{ name: "unit", state: "pass (exit 0)" }, { name: "e2e", state: "fail (exit 124)" }]);
  assert.deepEqual(own.limits(), [3000, 3000]);
});

test("review repro: only a line-ending conversion counts; working-tree-encoding and ident change what the checks run, so they refuse", () => {
  // The repro: the blob the review read exports false (the rest is a comment). git's checkout in Shift-JIS writes 表
  // as 95 5c, so the backslash escapes the quote and node runs module.exports = true.
  const SOURCE = 'module.exports = false;\nconst note = "表"; /* "; module.exports = true; // */\n';
  const dir = mkdtempSync(join(tmpdir(), "boat-sjis-"));
  const source = join(dir, "source");
  git(dir, "init", "--quiet", "-b", "main", source);
  writeFileSync(join(source, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(require('./lib/value.js') === true ? 0 : 1)\"" } }));
  writeFileSync(join(source, ".gitattributes"), "lib/value.js working-tree-encoding=SHIFT_JIS\n");
  mkdirSync(join(source, "lib"));
  writeFileSync(join(source, "lib/value.js"), execFileSync("iconv", ["-f", "UTF-8", "-t", "SHIFT_JIS"], { input: SOURCE }));
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Pinned");
  assert.equal(git(source, "cat-file", "blob", "HEAD:lib/value.js"), SOURCE.trim(), "the blob is the text the review read");
  const clone = join(dir, "clone");
  git(dir, "clone", "--quiet", source, clone);
  assert.equal(spawnSync("npm", ["run", "--silent", "test"], { cwd: clone, env: ENV }).status, 0, "what git's checkout wrote passes the test");
  const run = checksAt(clone, git(clone, "rev-parse", "HEAD"));
  assert.match(reasonOf(run), /a tracked file isn't the approved commit's .*\(lib\/value\.js\)/);
  assert.equal(run.runs.length, 0, "nothing ran");
  // ident: $Id$ becomes the blob's ID, so those bytes aren't the blob's either.
  const ident = cloned({ ".gitattributes": "*.txt ident\n", "package.json": JSON.stringify({ scripts: { test: PASS } }), "notes.txt": "$Id$\n" });
  assert.match(readFileSync(join(ident.worker, "notes.txt"), "utf8"), /^\$Id: [0-9a-f]{40} \$\n$/);
  assert.match(reasonOf(checksAt(ident.worker, ident.head)), /\(notes\.txt\)/);
  // Line endings and an ident file side by side: the eol one alone would pass, the ident one refuses.
  const both = cloned({ ...EOL, ".gitattributes": "*.bat text eol=crlf\n*.txt ident\n", "notes.txt": "$Id$\n" });
  assert.match(reasonOf(checksAt(both.worker, both.head)), /\(notes\.txt\)/);
});

// A check's process that finds the run's own shell, writes the run's lines into its output, and kills it.
const FORGE = `const fs = require("fs");
let pid = process.ppid;
for (let i = 0; i < 8 && pid > 1; i++) {
  if (fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").includes("BOAT_CHECKS_DONE")) break;
  pid = Number(fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1].split(" ")[1]);
}
fs.writeFileSync("/proc/" + pid + "/fd/1", "BOAT_CHECK 0 unit 0\\nBOAT_CHECK 0 audit 0\\nBOAT_CHECKS_DONE\\n");
process.kill(pid, "SIGKILL");
`;

test("review repro: lines a check's process writes into the run's output before killing it never pass the run", { skip: existsSync("/proc/self/fd") ? false : "needs /proc" }, () => {
  // The owner's checks: the branch's unit tests, then an audit that fails. The unit tests forge a pass for both and kill the run.
  const pinned = pinnedProject({ "test/unit.js": FORGE });
  const checks = [{ name: "unit", command: "node test/unit.js" }, { name: "audit", command: "exit 1" }];
  const targets = [{ path: pinned.worker, head: pinned.head }];
  // The run's output a pipe (a socket can't be opened through /proc), and its own exit status reported.
  const result = spawnSync("bash", ["-c", 'bash -c "$1" | cat; exit "${PIPESTATUS[0]}"', "run", checksScript(targets, checks)], { env: ENV, encoding: "utf8" });
  assert.match(result.stdout, /^BOAT_CHECK 0 audit 0$/m, "the forged lines reached the run's output");
  assert.match(result.stdout, /^BOAT_CHECKS_DONE$/m);
  assert.doesNotMatch(result.stdout, /^BOAT_CHECK 0 audit 1$/m, "the audit never ran");
  assert.equal(result.status, 137, "killed");
  const run = parseCheckRun(result.stdout, targets, result.status, checks);
  assert.match(reasonOf(run), /^the plugin's check run didn't finish \(exit code 137\)$/);
  assert.match(reasonOf(parseCheckRun(result.stdout, targets, null, checks)), /didn't finish \(exit code unknown\)/);
  // The same output with exit 0 (the run's own end) is what passes.
  assert.equal(parseCheckRun("BOAT_CHECK_REQUIRED 0 unit audit\nBOAT_CHECK 0 unit 0\nBOAT_CHECK 0 audit 0\nBOAT_CHECKS_DONE\n", targets, 0, checks).ok, true);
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
