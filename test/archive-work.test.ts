// The archive step before Clear all lets a task go (src/archive-work.ts), run
// for real against throwaway git repos: a blobless checkout's every local
// ref, HEAD and stash entry lands in a private git bundle on this machine
// (never on origin), which restores on top of a fresh clone; origin is
// fetched first, never trusted from the cached tracking refs; and anything
// that goes wrong (a dirty tree, no origin, no access, a copy that doesn't
// match) archives nothing and says why in fixed words.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ARCHIVE_FAILURES,
  archiveLine,
  archiveStillCurrent,
  archiveTask,
  archiveTaskId,
  bundleScript,
  fingerprintOf,
  inventoryText,
  KEPT_DIRTY,
  parseBundles,
  safeGitName,
  shownArchive,
  type ArchiveExec,
  type ArchiveTarget,
} from "../src/archive-work.ts";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};
const TASK = "t_1a2b3c4d";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
}
const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(objectname) %(refname)").split("\n").filter((line) => line && !line.includes(" refs/remotes/")).sort();

/**
 * origin (bare, blobless clones allowed) with master; the worker's blobless
 * checkout on boat/x with `commits` commits of its own.
 */
function repo(dir: string, name: string, commits = 2) {
  const origin = join(dir, `${name}.git`);
  git(dir, "init", "--quiet", "--bare", "-b", "master", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  const seed = join(dir, `${name}-seed`);
  git(dir, "init", "--quiet", "-b", "master", seed);
  git(seed, "remote", "add", "origin", origin);
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(seed, `s${i}.txt`), `seed ${i}\n`.repeat(50));
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", `seed ${i}`);
  }
  git(seed, "push", "--quiet", "origin", "HEAD:master");
  const worker = join(dir, name);
  git(dir, "clone", "--quiet", "--filter=blob:none", `file://${origin}`, worker);
  git(worker, "checkout", "--quiet", "-b", "boat/x");
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(worker, `w${i}.txt`), `change ${i}\n`.repeat(200));
    git(worker, "add", ".");
    git(worker, "commit", "--quiet", "-m", `worker change ${i}`);
  }
  return { origin, worker, seed, target: { path: worker, repo: `acme/${name}` } satisfies ArchiveTarget };
}

/** The "sandbox": bash on this machine, with its own HOME (where the bundle is staged), and `env` on top. */
function sandbox(dir: string, env: Record<string, string> = {}): { home: string; exec: ArchiveExec; scripts: string[] } {
  const home = join(dir, "sandbox-home");
  mkdirSync(home, { recursive: true });
  const scripts: string[] = [];
  return {
    home,
    scripts,
    exec: async (script) => {
      scripts.push(script);
      const result = spawnSync("bash", ["-c", script], { env: { ...ENV, HOME: home, ...env }, encoding: "utf8", maxBuffer: 64 << 20 });
      return { stdout: result.stdout, exitCode: result.status };
    },
  };
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

test("every local ref, HEAD and stash entry of a blobless checkout lands in a private bundle here, which restores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 3);
  // A light tag and an annotated one on its own commits, a second branch, and two stash entries.
  git(web.worker, "tag", "light", "HEAD~1");
  git(web.worker, "tag", "-a", "-m", "release", "v1");
  git(web.worker, "branch", "boat/side", "HEAD~2");
  writeFileSync(join(web.worker, "w0.txt"), "stashed once\n");
  git(web.worker, "stash", "--quiet");
  writeFileSync(join(web.worker, "loose.txt"), "stashed untracked\n");
  git(web.worker, "stash", "push", "--quiet", "--include-untracked");
  const before = refs(web.worker);
  const originBefore = git(web.origin, "for-each-ref");
  const archives = join(dir, "archives");
  const box = sandbox(dir);
  const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: archives, chunkBytes: 1000, now: () => new Date("2026-12-01T10:00:00Z") });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  const [archived] = outcome.repos;
  assert.ok(archived?.bundle);
  // Copied in chunks (more than one), checked, and kept with mode 0600 in a 0700 folder of its own.
  assert.ok(box.scripts.filter((script) => script.includes("BOAT_CHUNK ")).length > 1);
  assert.equal(archived.bundle.file, join(archives, TASK, "2026-12-01T10-00-00-000Z-0.bundle"));
  assert.equal(statSync(archived.bundle.file).mode & 0o777, 0o600);
  assert.equal(statSync(join(archives, TASK)).mode & 0o777, 0o700);
  assert.equal(sha256(archived.bundle.file), archived.bundle.sha256);
  assert.equal(statSync(archived.bundle.file).size, archived.bundle.bytes);
  assert.deepEqual(readdirSync(join(archives, TASK)).sort(), ["2026-12-01T10-00-00-000Z-0.bundle", "2026-12-01T10-00-00-000Z.restore.json"], "no .part left");
  // The restore file beside it: every ref exactly, the bundle's place and sum, mode 0600.
  assert.equal(archived.restore, join(archives, TASK, "2026-12-01T10-00-00-000Z.restore.json"));
  assert.equal(statSync(archived.restore).mode & 0o777, 0o600);
  const restoreData = JSON.parse(readFileSync(archived.restore, "utf8"));
  assert.deepEqual(restoreData.repos[0].refs, archived.refs);
  assert.deepEqual([restoreData.taskId, restoreData.repos[0].branch, restoreData.repos[0].bundle.sha256], [TASK, "boat/x", archived.bundle.sha256]);
  // Every ref, as the checkout has it; master is on origin, the rest in the bundle.
  const head = git(web.worker, "rev-parse", "HEAD");
  const where = Object.fromEntries(archived.refs.map((ref) => [ref.name, `${ref.where} ${ref.sha}`]));
  assert.equal(where["refs/boat-archive/head"], `bundle ${head}`);
  assert.equal(where["refs/heads/boat/x"], `bundle ${head}`);
  assert.equal(where["refs/heads/boat/side"], `bundle ${git(web.worker, "rev-parse", "boat/side")}`);
  assert.equal(where["refs/heads/master"], `origin ${git(web.origin, "rev-parse", "master")}`);
  assert.equal(where["refs/tags/light"], `bundle ${git(web.worker, "rev-parse", "light")}`);
  assert.equal(where["refs/tags/v1"], `bundle ${git(web.worker, "rev-parse", "v1")}`);
  assert.equal(where["refs/stash"], `bundle ${git(web.worker, "rev-parse", "stash@{0}")}`);
  assert.equal(where["refs/boat-archive/stash/0"], `bundle ${git(web.worker, "rev-parse", "stash@{0}")}`);
  assert.equal(where["refs/boat-archive/stash/1"], `bundle ${git(web.worker, "rev-parse", "stash@{1}")}`);
  assert.equal(archived.refs.length, 9);
  assert.equal(archived.fingerprint, fingerprintOf(archived.refs));
  assert.deepEqual([archived.branch, archived.head, archived.repo], ["boat/x", head, "acme/web"]);
  // Nothing in the checkout, or on origin, changed; the sandbox's staging copy is gone.
  assert.deepEqual(refs(web.worker), before);
  assert.equal(git(web.origin, "for-each-ref"), originBefore);
  assert.equal(existsSync(join(box.home, ".boat-archive", TASK)), false);
  // A fresh clone of origin plus the bundle has it all back, file contents included.
  const restore = join(dir, "restore");
  git(dir, "clone", "--quiet", web.origin, restore);
  git(restore, "fetch", "--quiet", archived.bundle.file, "refs/*:refs/restored/*");
  assert.equal(git(restore, "rev-parse", "refs/restored/heads/boat/x"), head);
  assert.equal(git(restore, "show", "refs/restored/heads/boat/x:w2.txt"), "change 2\n".repeat(200).trim());
  assert.equal(git(restore, "show", "refs/restored/boat-archive/stash/1:w0.txt"), "stashed once");
  assert.equal(git(restore, "show", "refs/restored/boat-archive/stash/0^3:loose.txt"), "stashed untracked");
  assert.equal(git(restore, "cat-file", "-t", "refs/restored/tags/v1"), "tag");
  assert.match(archiveLine(archived), /^acme\/web: boat\/x at [0-9a-f]{7}, 8 refs in a git bundle on this machine \(sha256 [0-9a-f]{12}…\), 1 ref on origin$/);
  // Still the same work: the read before the let-go agrees.
  assert.equal(await archiveStillCurrent([web.target], box.exec, outcome.repos), "same");
});

test("origin is fetched first: a cached origin/master that claims the work shipped is never believed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 2);
  // The tracking ref says master has the branch's commits; origin doesn't.
  git(web.worker, "update-ref", "refs/remotes/origin/master", "HEAD");
  git(web.worker, "checkout", "--quiet", "-B", "master", "HEAD");
  git(web.worker, "branch", "--quiet", "-D", "boat/x");
  const box = sandbox(dir);
  const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives") });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  const head = git(web.worker, "rev-parse", "HEAD");
  assert.deepEqual(outcome.repos[0]!.refs.find((ref) => ref.name === "refs/heads/master"), { name: "refs/heads/master", sha: head, where: "bundle" });
  assert.ok(outcome.repos[0]!.bundle);
  // And a branch that origin really has needs no bundle at all.
  git(web.seed, "fetch", "--quiet", web.worker, "master:pushed");
  git(web.seed, "push", "--quiet", "origin", "pushed:master");
  const again = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives-2") });
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(again.repos[0]!.bundle, null);
  assert.deepEqual(again.repos[0]!.refs.map((ref) => ref.where), ["origin", "origin"]);
  assert.deepEqual(readdirSync(join(dir, "archives-2", TASK)).filter((f) => !f.endsWith(".restore.json")), [], "no bundle when origin has it all, only the restore file");
  assert.deepEqual(JSON.parse(readFileSync(again.repos[0]!.restore, "utf8")).repos[0].refs, again.repos[0]!.refs);
  assert.match(archiveLine(again.repos[0]!), /^acme\/web: master at [0-9a-f]{7}, nothing origin doesn't have \(2 refs on origin\)$/);
});

test("a dirty tree, no origin, or an origin it can't reach archives nothing, in fixed words with no URL or token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  const docs = repo(dir, "docs");
  const archives = join(dir, "archives");
  const box = sandbox(dir);
  // A file the worker never added, in the second repo: the first archives nothing either.
  writeFileSync(join(docs.worker, "forgotten.ts"), "export const x = 1;\n");
  assert.deepEqual(await archiveTask({ taskId: TASK, targets: [web.target, docs.target], exec: box.exec, dir: archives }), { ok: false, code: "uncommitted-changes", reason: KEPT_DIRTY });
  git(docs.worker, "stash", "--quiet", "--include-untracked");
  // An origin with a token in its URL that can't be reached.
  git(web.worker, "remote", "set-url", "origin", "https://x-access-token:FAKE-TOKEN-VALUE@127.0.0.1:1/acme/web.git");
  const unreachable = await archiveTask({ taskId: TASK, targets: [web.target, docs.target], exec: box.exec, dir: archives });
  assert.deepEqual(unreachable, { ok: false, code: "no-access-to-origin", reason: ARCHIVE_FAILURES["no-access-to-origin"] });
  // No origin at all.
  git(web.worker, "remote", "remove", "origin");
  assert.deepEqual(await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: archives }), { ok: false, code: "no-origin", reason: ARCHIVE_FAILURES["no-origin"] });
  assert.equal(existsSync(archives), false);
  assert.equal(existsSync(join(box.home, ".boat-archive", TASK)), false);
  // Nowhere to keep it: nothing runs in the sandbox.
  const ran = box.scripts.length;
  assert.deepEqual(await archiveTask({ taskId: TASK, targets: [docs.target], exec: box.exec, dir: null }), { ok: false, code: "no-archive-storage", reason: ARCHIVE_FAILURES["no-archive-storage"] });
  assert.equal(box.scripts.length, ran);
  // Every card line is fixed: no URL, address, path or token can get in.
  for (const line of Object.values(ARCHIVE_FAILURES)) assert.doesNotMatch(line, /https?:|@|\/|token|fatal/i);
});

test("a copy that doesn't match, a bundle too large, or a ref list that doesn't add up keeps the task, with nothing left behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  const box = sandbox(dir);
  const archives = join(dir, "archives");
  const run = (exec: ArchiveExec, extra: { maxBytes?: number } = {}) => archiveTask({ taskId: TASK, targets: [web.target], exec, dir: archives, chunkBytes: 600, ...extra });
  // One byte of one chunk changed on the way out: the SHA-256 doesn't match.
  const flipped: ArchiveExec = async (script, timeout) => {
    const out = await box.exec(script, timeout);
    if (!script.includes("skip=1 ")) return out;
    return { ...out, stdout: out.stdout.replace(/^BOAT_CHUNK (.)/m, (_, c: string) => `BOAT_CHUNK ${c === "A" ? "B" : "A"}`) };
  };
  assert.deepEqual(await run(flipped), { ok: false, code: "archive-verification-failed", reason: ARCHIVE_FAILURES["archive-verification-failed"] });
  // A chunk cut short.
  const short: ArchiveExec = async (script, timeout) => {
    const out = await box.exec(script, timeout);
    return script.includes("skip=1 ") ? { ...out, stdout: out.stdout.replace(/^BOAT_CHUNK ..../m, "BOAT_CHUNK ") } : out;
  };
  assert.deepEqual(await run(short), { ok: false, code: "archive-copy-failed", reason: ARCHIVE_FAILURES["archive-copy-failed"] });
  // A ref the sandbox listed at another commit than the one it read.
  const forged: ArchiveExec = async (script, timeout) => {
    const out = await box.exec(script, timeout);
    return { ...out, stdout: out.stdout.replace(/^(BOAT_ITEM 0 bundle )([0-9a-f]{40})( refs\/heads\/boat\/x)$/m, (_, a: string, _sha: string, c: string) => `${a}${"e".repeat(40)}${c}`) };
  };
  assert.deepEqual(await run(forged), { ok: false, code: "archive-verification-failed", reason: ARCHIVE_FAILURES["archive-verification-failed"] });
  // Bigger than the cap.
  assert.deepEqual(await run(box.exec, { maxBytes: 10 }), { ok: false, code: "archive-too-large", reason: ARCHIVE_FAILURES["archive-too-large"] });
  // A copy here that isn't a bundle of these refs, though its bytes match: list-heads says so.
  const lying = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: archives, git: async () => ({ code: 0, stdout: `${"f".repeat(40)} refs/heads/boat/x\n` }) });
  assert.deepEqual(lying, { ok: false, code: "archive-verification-failed", reason: ARCHIVE_FAILURES["archive-verification-failed"] });
  // Nothing half-copied stays, here or in the sandbox.
  assert.deepEqual(existsSync(join(archives, TASK)) ? readdirSync(join(archives, TASK)) : [], []);
  assert.equal(existsSync(join(box.home, ".boat-archive", TASK)), false);
  // And with nothing in the way, it archives.
  assert.ok((await run(box.exec)).ok);
});

test("the read before the let-go sees a commit, a stash, a tag, a dirty tree or a missing checkout since the archive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  const box = sandbox(dir);
  const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives") });
  assert.ok(outcome.ok);
  const now = () => archiveStillCurrent([web.target], box.exec, outcome.repos);
  assert.equal(await now(), "same");
  writeFileSync(join(web.worker, "late.txt"), "late\n");
  assert.equal(await now(), "uncommitted-changes");
  git(web.worker, "stash", "--quiet", "--include-untracked");
  assert.equal(await now(), "changed", "a stash since");
  git(web.worker, "stash", "drop", "--quiet");
  assert.equal(await now(), "same");
  git(web.worker, "tag", "later");
  assert.equal(await now(), "changed", "a tag since");
  git(web.worker, "tag", "-d", "later");
  git(web.worker, "commit", "--quiet", "--allow-empty", "-m", "later");
  assert.equal(await now(), "changed", "a commit since");
  git(web.worker, "reset", "--quiet", "--hard", "HEAD~1");
  // Fetching origin again doesn't count: remote-tracking refs aren't the work.
  git(web.worker, "update-ref", "refs/remotes/origin/other", "HEAD");
  assert.equal(await now(), "same");
  assert.equal(await archiveStillCurrent([{ ...web.target, path: join(dir, "gone") }], box.exec, [{ ...outcome.repos[0]!, path: join(dir, "gone") }]), "no-checkout");
  assert.equal(await archiveStillCurrent([web.target], async () => { throw new Error("socket closed"); }, outcome.repos), "sandbox-unreachable");
  assert.equal(await archiveStillCurrent([web.target], box.exec, []), "changed", "a checkout that wasn't archived");
});

/** A git on PATH that fails every call naming `failOn` (one of the submodule checks' own), and runs the real one otherwise. */
function failingGit(dir: string, failOn: string): Record<string, string> {
  const bin = join(dir, `bin-${failOn.replace(/\W/g, "")}`);
  mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${JSON.stringify(failOn)} ] && exit 1; done\nexec ${JSON.stringify(real)} "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

test("a clean checkout whose submodule has a commit origin doesn't is skipped, in fixed words, with nothing archived", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 1);
  const lib = repo(dir, "lib", 0);
  // The reviewer's case: a submodule, a commit in it that's on no origin, and the parent's commit recording it; the parent is clean.
  git(web.worker, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", `file://${lib.origin}`, "lib");
  writeFileSync(join(web.worker, "lib", "only-here.txt"), "the only copy\n");
  git(join(web.worker, "lib"), "add", ".");
  git(join(web.worker, "lib"), "commit", "--quiet", "-m", "unpushed");
  git(web.worker, "add", "lib", ".gitmodules");
  git(web.worker, "commit", "--quiet", "-m", "record the submodule");
  assert.equal(git(web.worker, "status", "--porcelain", "--ignore-submodules=none"), "", "the parent is clean");
  const archives = join(dir, "archives");
  const box = sandbox(dir);
  const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: archives });
  assert.deepEqual(outcome, { ok: false, code: "has-submodule", reason: "It has a submodule, so it was skipped. Let it go by hand." });
  assert.equal(existsSync(archives), false, "nothing archived");
  assert.equal(existsSync(join(box.home, ".boat-archive", TASK)), false);
  // A second repo of the task with the submodule skips the whole task too.
  const docs = repo(dir, "docs", 1);
  const both = await archiveTask({ taskId: TASK, targets: [docs.target, web.target], exec: box.exec, dir: archives });
  assert.equal(both.ok ? "ok" : both.code, "has-submodule");
});

test("a submodule only in the index, or only in commits origin doesn't have, is found too; one on origin's history isn't new", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const box = sandbox(dir);
  // A gitlink in the index, with no .gitmodules and nothing initialized.
  const web = repo(dir, "web", 1);
  git(web.worker, "update-index", "--add", "--cacheinfo", `160000,${git(web.worker, "rev-parse", "HEAD")},vendor/x`);
  git(web.worker, "commit", "--quiet", "-m", "a gitlink");
  const indexed = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "a") });
  assert.equal(indexed.ok ? "ok" : indexed.code, "has-submodule");
  // One added and removed again in unpushed commits: nothing in the tree or the index now, but it's in the work.
  git(web.worker, "rm", "--quiet", "--cached", "vendor/x");
  git(web.worker, "commit", "--quiet", "-m", "drop it again");
  assert.equal(git(web.worker, "ls-files", "--stage").includes("160000"), false);
  const history = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "b") });
  assert.equal(history.ok ? "ok" : history.code, "has-submodule");
  // Once origin has those commits, the work has no submodule of its own: archived.
  git(web.worker, "push", "--quiet", "origin", "HEAD:refs/heads/shipped");
  const shipped = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "c") });
  assert.ok(shipped.ok, JSON.stringify(shipped));
});

test("a submodule check that fails skips the task, at the archive and at the read before the let-go", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 1);
  for (const failOn of ["--stage", "--raw", "--git-common-dir"]) {
    const box = sandbox(dir, failingGit(dir, failOn));
    const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives") });
    assert.deepEqual(outcome, { ok: false, code: "submodule-check-failed", reason: "Its repos couldn't be checked for submodules, so it was skipped. Let it go by hand." }, failOn);
  }
  assert.equal(existsSync(join(dir, "archives")), false, "nothing archived");
  // Archived fine, then the read before the let-go can't check: skipped.
  const fine = await archiveTask({ taskId: TASK, targets: [web.target], exec: sandbox(dir).exec, dir: join(dir, "archives") });
  assert.ok(fine.ok, JSON.stringify(fine));
  assert.equal(await archiveStillCurrent([web.target], sandbox(dir).exec, fine.repos), "same");
  for (const failOn of ["--stage", "--raw"])
    assert.equal(await archiveStillCurrent([web.target], sandbox(dir, failingGit(dir, failOn)).exec, fine.repos), "submodule-check-failed", failOn);
  // And a submodule added since (committed, so the tree is clean): skipped too.
  const lib = repo(dir, "lib", 0);
  git(web.worker, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", `file://${lib.origin}`, "lib");
  git(web.worker, "commit", "--quiet", "-m", "a submodule since");
  assert.equal(await archiveStillCurrent([web.target], sandbox(dir).exec, fine.repos), "has-submodule");
});

test("names git gave are shown without emails, links or tokens, capped; the restore file keeps them exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web", 1);
  // An email in the branch (a GitHub noreply address) and a host with a path in a tag: git allows both in a ref name.
  const branch = "fix/1234+octo@users.noreply.github.com-typo";
  const tag = "release-github.com/acme/web";
  git(web.worker, "checkout", "--quiet", "-b", branch);
  git(web.worker, "branch", "--quiet", "-D", "boat/x");
  git(web.worker, "tag", tag);
  const box = sandbox(dir);
  const outcome = await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives") });
  assert.ok(outcome.ok, JSON.stringify(outcome));
  const [archived] = outcome.repos;
  // As archived (in memory, the bundle and the restore file): exact.
  assert.equal(archived!.branch, branch);
  assert.ok(archived!.refs.some((ref) => ref.name === `refs/tags/${tag}`));
  const restored = JSON.parse(readFileSync(archived!.restore, "utf8"));
  assert.equal(restored.repos[0].branch, branch);
  assert.deepEqual(restored.repos[0].refs.map((ref: { name: string }) => ref.name).sort(), archived!.refs.map((ref) => ref.name).sort());
  assert.equal(statSync(archived!.restore).mode & 0o777, 0o600);
  // As shown (the history and log line, the manifest's fields): hidden.
  const line = archiveLine(archived!);
  assert.match(line, /^acme\/web: fix\/\[email\] at [0-9a-f]{7}, /);
  const shown = shownArchive(archived!);
  assert.equal(shown.branch, "fix/[email]");
  assert.ok(shown.refs.some((ref) => ref.name === "refs/tags/[link]"), JSON.stringify(shown.refs));
  assert.doesNotMatch(`${line} ${JSON.stringify(shown)}`, /@|noreply|github\.com|octo/);
  // The rules, one by one: the plugin's credential rules, emails, links, other @ parts, control characters, length.
  assert.equal(safeGitName("boat/ghp_FAKEFAKEFAKE"), "boat/ghp_***");
  assert.equal(safeGitName("https://x-access-token:abc123@github.com/acme/web.git"), "[link]");
  assert.equal(safeGitName("acme/web"), "acme/web");
  assert.equal(safeGitName("feature/x-access-token@ghe"), "feature/[hidden]");
  assert.equal(safeGitName("docs/www.example.com/page"), "docs/[link]");
  assert.equal(safeGitName("v1.2.3"), "v1.2.3");
  assert.equal(safeGitName("a\u0007b"), "a?b");
  assert.equal(safeGitName("x".repeat(300)), `${"x".repeat(99)}…`);
  assert.equal(safeGitName("x".repeat(300)).length, 100);
});

test("the checkout's own hooks don't run, and a failure line never carries git's own words", async () => {
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-"));
  const web = repo(dir, "web");
  const hooks = join(web.worker, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  const ran = join(dir, "hook-ran");
  writeFileSync(join(hooks, "reference-transaction"), `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(join(hooks, "reference-transaction"), 0o755);
  // Origin moved on, so the fetch updates a ref (the hook's moment).
  writeFileSync(join(web.seed, "s9.txt"), "more\n");
  git(web.seed, "add", ".");
  git(web.seed, "commit", "--quiet", "-m", "more");
  git(web.seed, "push", "--quiet", "origin", "HEAD:master");
  const box = sandbox(dir);
  assert.ok((await archiveTask({ taskId: TASK, targets: [web.target], exec: box.exec, dir: join(dir, "archives") })).ok);
  assert.equal(existsSync(ran), false);
  // Strict reading: an error line is a fixed code whatever follows it; no DONE, a missing or doubled line, or a non-zero exit is unreadable.
  const targets: ArchiveTarget[] = [{ path: "/w/web", repo: "acme/web" }];
  assert.deepEqual(parseBundles("BOAT_ARCHIVE_ERROR 0 access\nfatal: unable to access 'https://x-access-token:FAKE@github.com/acme/web.git/'\n", 3, targets), { ok: false, code: "no-access-to-origin" });
  assert.deepEqual(parseBundles("BOAT_ARCHIVE_ERROR 0 weird\n", 3, targets), { ok: false, code: "work-unreadable" });
  const sha = "a".repeat(40);
  const items = [{ name: "refs/heads/master", sha, where: "origin" as const }];
  const plain = `BOAT_ITEM 0 origin ${sha} refs/heads/master\nBOAT_NOBUNDLE 0 ${fingerprintOf(items)} none master\n`;
  assert.deepEqual(parseBundles(plain, 0, targets), { ok: false, code: "work-unreadable" });
  assert.deepEqual(parseBundles(`${plain}BOAT_ARCHIVE_DONE\n`, 1, targets), { ok: false, code: "work-unreadable" });
  assert.deepEqual(parseBundles(`${plain}${plain}BOAT_ARCHIVE_DONE\n`, 0, targets), { ok: false, code: "work-unreadable" });
  assert.deepEqual(parseBundles(`${plain.replace(fingerprintOf(items), "0".repeat(64))}BOAT_ARCHIVE_DONE\n`, 0, targets), { ok: false, code: "archive-verification-failed" });
  const good = parseBundles(`${plain}BOAT_ARCHIVE_DONE\n`, 0, targets);
  assert.ok(good.ok);
  assert.deepEqual(good.repos[0], { path: "/w/web", repo: "acme/web", branch: "master", head: null, fingerprint: fingerprintOf(items), refs: items, bundle: null });
  // The fingerprint's text is the sandbox's: HEAD, refs sorted byte-wise, then stash entries in order.
  assert.equal(
    inventoryText([{ name: "refs/boat-archive/stash/1", sha: "c" }, { name: "refs/tags/b", sha: "b" }, { name: "refs/heads/Z", sha: "a" }, { name: "refs/boat-archive/head", sha: "h" }, { name: "refs/boat-archive/stash/0", sha: "d" }]),
    "HEAD h\na refs/heads/Z\nb refs/tags/b\nstash 0 d\nstash 1 c\n",
  );
});

test("only the plugin's own task ids reach a script, and nothing is ever pushed", () => {
  assert.equal(archiveTaskId(TASK), TASK);
  for (const bad of ["main", "t_x;rm -rf /", "../t_1", "t_a b", ""]) assert.throws(() => archiveTaskId(bad), /Not a task id/);
  const script = bundleScript([{ path: "/w/web", repo: "acme/web" }], TASK);
  assert.doesNotMatch(script, /git push|ls-remote|--force/);
  assert.match(script, /git fetch --quiet --prune --no-tags --no-recurse-submodules origin '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'/);
  assert.match(script, /bundle create "\$W\/work\.bundle" --all/);
  assert.match(script, /bundle verify/);
});
