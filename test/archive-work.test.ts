// The archive step before Clear all lets a task go (src/archive-work.ts), run
// for real against throwaway git repos: each repo's head lands at
// refs/archive/<task-id> on its origin and is read back, no branch moves, and
// a dirty tree or a push that fails archives nothing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archiveLine, archiveRef, archiveScript, KEPT_DIRTY, KEPT_UNREADABLE, parseArchive, type ArchiveTarget } from "../src/archive-work.ts";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};
const TASK = "t_1a2b3c4d";
const REF = `refs/archive/${TASK}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
}

/** origin (bare) with master, and the worker's checkout on its branch with `commits` commits of its own. */
function repo(dir: string, name: string, commits = 2) {
  const origin = join(dir, `${name}.git`);
  git(dir, "init", "--quiet", "--bare", "-b", "master", origin);
  const seed = join(dir, `${name}-seed`);
  git(dir, "clone", "--quiet", origin, seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "first");
  git(seed, "push", "--quiet", "origin", "HEAD:master");
  const worker = join(dir, name);
  git(dir, "clone", "--quiet", origin, worker);
  git(worker, "checkout", "--quiet", "-b", "boat/x");
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(worker, `w${i}.txt`), `change ${i}\n`);
    git(worker, "add", ".");
    git(worker, "commit", "--quiet", "-m", `worker change ${i}`);
  }
  return { origin, worker, target: { path: worker, baseBranch: "master", repo: `acme/${name}` } satisfies ArchiveTarget };
}

function run(targets: ArchiveTarget[]) {
  const result = spawnSync("bash", ["-c", archiveScript(targets, TASK)], { env: ENV, encoding: "utf8" });
  return { stdout: result.stdout, exitCode: result.status ?? 1, outcome: parseArchive(result.stdout, result.status ?? 1, targets, TASK) };
}

const remoteRef = (origin: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", REF], { cwd: origin, env: ENV, encoding: "utf8" }).stdout.trim();

test("each repo's head lands at refs/archive/<task-id> on its origin, read back, and no branch moves", () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 3);
  const docs = repo(dir, "docs", 0);
  const masterBefore = git(web.origin, "rev-parse", "master");
  const { outcome } = run([web.target, docs.target]);
  assert.ok(outcome.ok, JSON.stringify(outcome));
  const head = git(web.worker, "rev-parse", "HEAD");
  assert.deepEqual(outcome.repos[0], { path: web.worker, repo: "acme/web", branch: "boat/x", head, commits: 3, ref: REF });
  // The docs checkout had nothing of its own: nothing pushed there.
  assert.deepEqual([outcome.repos[1]!.ref, outcome.repos[1]!.commits], [null, 0]);
  assert.equal(remoteRef(docs.origin), "");
  // The archive is on origin at exactly that commit; master and the branch list are as they were.
  assert.equal(remoteRef(web.origin), head);
  assert.equal(git(web.origin, "rev-parse", "master"), masterBefore);
  assert.equal(git(web.origin, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/master");
  assert.equal(archiveLine(outcome.repos[0]!), `acme/web: 3 commits on boat/x (${head.slice(0, 7)}), archived at ${REF} on origin`);
  // Again at the same head: the archive is already there, which is fine.
  assert.ok(run([web.target]).outcome.ok);
});

test("a dirty or untracked tree archives nothing, in any repo, and is kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  const docs = repo(dir, "docs");
  // A file the worker never added, in the second repo: the first pushes nothing either.
  writeFileSync(join(docs.worker, "forgotten.ts"), "export const x = 1;\n");
  let result = run([web.target, docs.target]);
  assert.match(result.stdout, /^BOAT_ARCHIVE_ERROR 1 dirty$/m);
  assert.deepEqual(result.outcome, { ok: false, reason: KEPT_DIRTY, dirty: true });
  assert.equal(remoteRef(web.origin), "");
  assert.equal(remoteRef(docs.origin), "");
  // An edit that isn't committed counts the same.
  writeFileSync(join(web.worker, "a.txt"), "edited\n");
  result = run([web.target]);
  assert.deepEqual(result.outcome, { ok: false, reason: KEPT_DIRTY, dirty: true });
  assert.equal(remoteRef(web.origin), "");
});

test("the checkout's own hooks don't run, and nothing is forced over an earlier archive", () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  // A pre-push hook that refuses everything (the plugin's push guard does for push projects).
  const hooks = join(web.worker, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\necho refused >&2\nexit 1\n");
  chmodSync(join(hooks, "pre-push"), 0o755);
  writeFileSync(join(web.worker, ".git", "boat-no-push"), "");
  assert.ok(run([web.target]).outcome.ok, "the archive goes past the hook");
  const first = remoteRef(web.origin);
  // The branch is rewritten (not a descendant): the push isn't forced, so the earlier archive stays.
  git(web.worker, "reset", "--quiet", "--hard", "HEAD~1");
  writeFileSync(join(web.worker, "other.txt"), "other\n");
  git(web.worker, "add", ".");
  git(web.worker, "commit", "--quiet", "-m", "rewritten");
  const { outcome } = run([web.target]);
  assert.equal(outcome.ok, false);
  assert.match(!outcome.ok ? outcome.reason : "", /^Not archived: the push to its archive failed/);
  assert.equal(remoteRef(web.origin), first);
});

test("the script's output is read strictly: a failure says which step, without a credential", () => {
  const targets: ArchiveTarget[] = [{ path: "/w/web", baseBranch: "main", repo: "acme/web" }, { path: "/w/docs", baseBranch: "main", repo: "acme/docs" }];
  const sha = "a".repeat(40);
  const push = parseArchive(
    "BOAT_ARCHIVED 0 " + sha + " boat/x 2\nBOAT_ARCHIVE_ERROR 1 push\nBOAT_ARCHIVE_DETAIL fatal: unable to access 'https://x-access-token:ghs_abcdefghijklmnop@github.com/acme/docs.git/': 403\n",
    3, targets, TASK,
  );
  assert.equal(push.ok, false);
  const reason = !push.ok ? push.reason : "";
  assert.match(reason, /^Not archived in acme\/docs: the push to its archive failed/);
  assert.doesNotMatch(reason, /ghs_abcdefghijklmnop|x-access-token/);
  assert.match(reason, /It was kept\.$/);
  assert.equal((parseArchive("BOAT_ARCHIVE_ERROR 0 verify\n", 3, targets, TASK) as { reason: string }).reason.includes("couldn't be read back"), true);
  // No DONE, a missing line, a second line for one repo, or a non-zero exit: nothing usable.
  const ok0 = `BOAT_ARCHIVED 0 ${sha} boat/x 2\n`;
  const none1 = `BOAT_ARCHIVE_NONE 1 ${sha} boat/y\n`;
  assert.deepEqual(parseArchive(ok0 + none1, 0, targets, TASK), { ok: false, reason: KEPT_UNREADABLE });
  assert.deepEqual(parseArchive(ok0 + "BOAT_ARCHIVE_DONE\n", 0, targets, TASK), { ok: false, reason: KEPT_UNREADABLE });
  assert.deepEqual(parseArchive(ok0 + ok0 + none1 + "BOAT_ARCHIVE_DONE\n", 0, targets, TASK), { ok: false, reason: KEPT_UNREADABLE });
  assert.deepEqual(parseArchive(ok0 + none1 + "BOAT_ARCHIVE_DONE\n", 1, targets, TASK), { ok: false, reason: KEPT_UNREADABLE });
  const good = parseArchive(ok0 + none1 + "BOAT_ARCHIVE_DONE\n", 0, targets, TASK);
  assert.ok(good.ok);
  assert.deepEqual(good.repos.map((r) => [r.repo, r.ref, r.commits]), [["acme/web", REF, 2], ["acme/docs", null, 0]]);
});

test("the archive ref is only ever made from the plugin's own task ids, never a branch", () => {
  assert.equal(archiveRef(TASK), REF);
  for (const bad of ["main", "t_x;rm -rf /", "../heads/main", "t_a b", ""]) assert.throws(() => archiveRef(bad), /Not a task id/);
  const script = archiveScript([{ path: "/w/web", baseBranch: "main", repo: "acme/web" }], TASK);
  assert.match(script, /git push --no-verify --quiet origin "\$HEAD_0:refs\/archive\/t_1a2b3c4d"/);
  assert.doesNotMatch(script, /refs\/heads|--force|\s-f\s|\+refs/);
  assert.match(script, /git ls-remote origin/);
});
