// A task's sandbox as Clear all's archive scripts see it (src/archive-work.ts),
// for runtime tests: each task's checkout has a branch, HEAD and (once
// `stash` is called) a stash entry. The bundle it hands out is a real git
// bundle of those refs, made once here, so the checks on this machine
// (SHA-256, git bundle list-heads) run for real.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintOf, type ArchivedRef } from "../src/archive-work.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

const made = new Map<string, { bytes: Buffer; head: string; stash: string }>();
/**
 * One real bundle: refs/heads/<branch> (boat/sticky-header), refs/boat-archive/head,
 * refs/stash and refs/boat-archive/stash/0, and refs/tags/<tag> when there is one.
 */
function bundle(branch: string, tag: string | null) {
  const key = `${branch}\0${tag ?? ""}`;
  const known = made.get(key);
  if (known) return known;
  const dir = mkdtempSync(join(tmpdir(), "boat-archive-sandbox-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: ENV, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", branch);
  writeFileSync(join(dir, "a.txt"), "work\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "work");
  if (tag) git("tag", tag);
  writeFileSync(join(dir, "a.txt"), "stashed\n");
  git("stash", "--quiet");
  const head = git("rev-parse", "HEAD");
  const stash = git("rev-parse", "refs/stash");
  git("update-ref", "refs/boat-archive/head", head);
  git("update-ref", "refs/boat-archive/stash/0", stash);
  git("bundle", "create", "--quiet", join(dir, "work.bundle"), `refs/heads/${branch}`, ...(tag ? [`refs/tags/${tag}`] : []), "refs/boat-archive/head", "refs/stash", "refs/boat-archive/stash/0");
  const result = { bytes: readFileSync(join(dir, "work.bundle")), head, stash };
  made.set(key, result);
  return result;
}

/** What a checkout answers with: its archive (ok), or the step it fails at (the bundle script's codes). */
export type SandboxAnswer = "ok" | "dirty" | "access" | "origin" | "verify" | "submodule" | "subcheck";
/** What the read before the let-go finds in a checkout besides its refs: a submodule now, or a check that fails. */
export type SandboxRead = "submodule" | "subcheck";

export interface ArchiveSandbox {
  /** Each task's answer to the bundle script (default ok). */
  answers: Map<string, SandboxAnswer>;
  /** What happened, in order: archive:<task> per bundle script, read:<task> per read before the let-go. */
  order: string[];
  /** A stash entry in the task's checkout since: its refs (and fingerprint) change. */
  stash(taskId: string): void;
  /** A tree that isn't clean any more, for the read before the let-go. */
  dirty(taskId: string): void;
  /** What the read before the let-go finds besides the refs (a submodule since, or a check that fails). */
  reads: Map<string, SandboxRead>;
  /** The checkout's refs now. */
  refs(taskId: string): ArchivedRef[];
  head: string;
  /** Answer a script the archive step sends in this task's sandbox; null: not one of its scripts. */
  exec(script: string, taskId: string): { exitCode: number; stdout: string; stderr: string } | null;
}

/** `names`: the branch the checkouts are on (boat/sticky-header), and a tag on its commit (none). */
export function archiveSandbox(names: { branch?: string; tag?: string } = {}): ArchiveSandbox {
  const branch = names.branch ?? "boat/sticky-header";
  const tag = names.tag ?? null;
  const real = bundle(branch, tag);
  const stashed = new Set<string>();
  const dirty = new Set<string>();
  const answers = new Map<string, SandboxAnswer>();
  const reads = new Map<string, SandboxRead>();
  const order: string[] = [];
  const refs = (taskId: string): ArchivedRef[] => [
    { name: `refs/heads/${branch}`, sha: real.head, where: "bundle" },
    ...(tag ? [{ name: `refs/tags/${tag}`, sha: real.head, where: "bundle" as const }] : []),
    ...(stashed.has(taskId) ? [{ name: "refs/stash", sha: real.stash, where: "bundle" as const }] : []),
    { name: "refs/boat-archive/head", sha: real.head, where: "bundle" },
    ...(stashed.has(taskId) ? [{ name: "refs/boat-archive/stash/0", sha: real.stash, where: "bundle" as const }] : []),
  ];
  const sum = createHash("sha256").update(real.bytes).digest("hex");
  const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  return {
    answers,
    reads,
    order,
    head: real.head,
    refs,
    stash: (taskId) => void stashed.add(taskId),
    dirty: (taskId) => void dirty.add(taskId),
    exec(script, task) {
      if (script.includes("BOAT_ARCHIVE_DONE")) {
        order.push(`archive:${task}`);
        const answer = answers.get(task) ?? "ok";
        // git's own words (a URL with a token in it) on stderr, as a real failure prints them: never read.
        if (answer !== "ok") return { exitCode: 3, stdout: `BOAT_ARCHIVE_ERROR 0 ${answer}\n`, stderr: "fatal: unable to access 'https://x-access-token:FAKE-TOKEN-VALUE@github.com/acme/web.git/': 403\n" };
        const items = refs(task);
        const lines = items.map((ref) => `BOAT_ITEM 0 bundle ${ref.sha} ${ref.name}`).join("\n");
        return ok(`${lines}\nBOAT_BUNDLE 0 ${sum} ${real.bytes.length} ${fingerprintOf(items)} ${real.head} ${branch}\nBOAT_ARCHIVE_DONE\n`);
      }
      const chunk = /dd if="\$F" bs=(\d+) skip=(\d+)/.exec(script);
      if (chunk) {
        const size = Number(chunk[1]);
        const from = Number(chunk[2]) * size;
        return ok(`BOAT_CHUNK ${real.bytes.subarray(from, from + size).toString("base64")}\nBOAT_CHUNK_END\n`);
      }
      if (script.includes("BOAT_ARCHIVE_DROPPED")) return ok("BOAT_ARCHIVE_DROPPED\n");
      if (script.includes("BOAT_INVENTORY_DONE")) {
        order.push(`read:${task}`);
        return ok(`BOAT_INVENTORY 0 ${reads.get(task) ?? (dirty.has(task) ? "dirty" : "clean")} ${fingerprintOf(refs(task))}\nBOAT_INVENTORY_DONE\n`);
      }
      return null;
    },
  };
}
